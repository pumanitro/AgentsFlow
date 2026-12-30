package com.peersflow.mobile.live

import android.util.Log
import com.peersflow.mobile.wire.ApiClient
import com.peersflow.mobile.wire.ApiResult
import com.peersflow.mobile.wire.ConnectionState
import com.peersflow.mobile.wire.EventStream
import com.peersflow.mobile.wire.LiveError
import com.peersflow.mobile.wire.LiveSessionCreateRequest
import com.peersflow.mobile.wire.LiveSessionCreateResponse
import com.peersflow.mobile.wire.LiveTextRequest
import com.peersflow.mobile.wire.LiveUiState
import com.peersflow.mobile.wire.LiveVoiceController
import com.peersflow.mobile.wire.LiveVoiceEvent
import com.peersflow.mobile.wire.LiveVoiceTransport
import com.peersflow.mobile.wire.LiveVoiceTransportFactory
import com.peersflow.mobile.wire.ServerEvent
import com.peersflow.mobile.wire.SessionStore
import com.peersflow.mobile.wire.TransportState
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.cancelChildren
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.drop
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import java.util.UUID

/**
 * The one live conversation of this process. The screen may come and go; only [end], the Mac or a lost connection stop it.
 *
 * A voice link that breaks is replaced by itself, up to [RETRIES] times in a row; the Mac continues the same conversation.
 * While the Mac cannot be reached at all, the phone waits for the network, up to [OFFLINE_MS].
 * [active] stays true until the microphone is really released, so the wake word can take it over safely.
 */
class LiveVoiceControllerImpl(
    private val api: ApiClient,
    private val events: EventStream,
    private val session: SessionStore,
    private val transports: LiveVoiceTransportFactory,
    private val scope: CoroutineScope,
    private val service: LiveServiceControl,
    private val clock: () -> Long = System::currentTimeMillis,
) : LiveVoiceController {

    /** One conversation from [start] to its end. All fields are guarded by [lock]. */
    private class Run(val source: String) {
        var job: Job? = null
        var transport: LiveVoiceTransport? = null
        var sessionId: String? = null
        var connected = false
        val typed = mutableListOf<String>()
        val bargeIn = BargeIn()

        /** When the current voice link came up; null before the first one. */
        var upAt: Long? = null
        var retries = 0

        /** When the link that is being replaced broke. */
        var brokeAt = 0L

        /** Whether the Mac answered during this try. Without an answer nothing was started, so the try costs nothing. */
        var reached = false

        /** Completed when the Mac reports that the line broke. A new one for every link. */
        var dropped = CompletableDeferred<String>()

        /** Events that arrive before the start call has answered with the session id. */
        val early = mutableListOf<ServerEvent.VoiceLive>()
    }

    /** [detail]: what exactly broke, for the Mac's log. */
    private class Failure(val error: LiveError, val detail: String? = null) : Exception(error.code)

    private val lock = Any()
    private var model = LiveModel()
    private var current: Run? = null
    private var closing: Job? = null

    private val _ui = MutableStateFlow(LiveUiState())
    private val _active = MutableStateFlow(false)
    override val ui: StateFlow<LiveUiState> = _ui.asStateFlow()
    override val active: StateFlow<Boolean> = _active.asStateFlow()

    override fun start(source: String) {
        synchronized(lock) {
            if (current != null) return
            val run = Run(source).also { current = it }
            val previous = closing
            apply(LiveInput.Start)
            _active.value = true
            service.start()   // now, while the screen that called us is visible: Android refuses the microphone later
            run.job = scope.launch {
                previous?.join()
                converse(run)
            }
        }
    }

    override fun setMuted(muted: Boolean) {
        val transport = synchronized(lock) {
            val run = current ?: return
            apply(LiveInput.Muted(muted))
            run.transport
        }
        transport?.setMuted(muted)
    }

    override fun end(reason: String) {
        val run = synchronized(lock) { current } ?: return
        finish(run, LiveInput.Ended(null), tellMac = reason, macFirst = true)
    }

    override fun sendTyped(text: String) {
        if (text.isBlank()) return
        val id = synchronized(lock) {
            val run = current ?: return
            if (!run.connected) {
                run.typed += text
                return
            }
            run.sessionId ?: return
        }
        postTyped(id, text)
    }

    // ---- one conversation ----

    private suspend fun converse(run: Run) {
        try {
            while (true) {
                delay(try { talk(run) } catch (e: Failure) { hangUpToRetry(run, e) ?: throw e })
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Failure) {
            fail(run, e.error, e.detail)
        } catch (e: SecurityException) {
            fail(run, LiveErrors.MIC_DENIED)
        } catch (e: Exception) {
            Log.w(TAG, "conversation failed: ${e.javaClass.simpleName}")
            fail(run, LiveErrors.ofTransport(e.message, LiveErrors.INTERNAL))
        }
    }

    /** One voice link, from the offer until it breaks. */
    private suspend fun talk(run: Run): Nothing = coroutineScope {
        launch(start = CoroutineStart.UNDISPATCHED) {
            events.events.collect { if (it is ServerEvent.VoiceLive) onServer(run, it) }
        }
        launch { keepEventsOpen() }
        val transport = connect(run)
        launch { watchMac(run) }
        launch { transport.route.collect { applyFor(run, LiveInput.Route(it)) } }
        launch {
            // Sampled, not collected: a level that stays the same sends no update, but its duration matters.
            while (true) {
                val levels = transport.levels.value
                applyFor(run, LiveInput.Levels(if (run.bargeIn.cut) levels.copy(speaker = 0f) else levels, clock()))
                delay(SAMPLE_MS)
            }
        }
        launch {
            var cut = false
            while (true) {
                val now = synchronized(lock) { run.bargeIn.hear(transport.levels.value, clock()) }
                if (now != cut) transport.setSpeakerCut(now)
                cut = now
                delay(BargeIn.SAMPLE_MS)
            }
        }
        val byMac = synchronized(lock) { run.dropped }
        launch { throw Failure(LiveErrors.DROPPED, byMac.await()) }
        lost(transport.state.first { it.isDown() })
    }

    /** Lets go of a broken link so that the next one can be made. The pause before that, or null when this conversation is over for good. */
    private fun hangUpToRetry(run: Run, e: Failure): Long? {
        synchronized(lock) {
            if (current !== run) throw CancellationException("ended")
            val up = run.upAt ?: return null              // it never worked: that is a failed start, not a dropped line
            if (e.error !in LiveErrors.RETRY) return null
            if (run.connected) {
                run.brokeAt = clock()
                if (clock() - up >= STABLE_MS) run.retries = 0
            }
            val offline = !run.reached && e.error == LiveErrors.MAC_OFFLINE
            if (if (offline) clock() - run.brokeAt >= OFFLINE_MS else run.retries >= RETRIES) return null
            if (!offline) run.retries++
            Log.w(TAG, "voice link dropped (${e.detail ?: e.error.code}), ${if (offline) "no network" else "try ${run.retries}"}")
            run.reached = false
            run.transport?.close()
            run.sessionId?.let { id -> scope.launch { api.liveClose(id, e.told()) } }
            run.transport = null
            run.sessionId = null
            run.connected = false
            run.early.clear()
            run.bargeIn.reset()
            run.dropped = CompletableDeferred()
            apply(LiveInput.Reconnecting)
            return if (offline) OFFLINE_RETRY_MS else RETRY_DELAY_MS * (run.retries - 1)   // the first try at once
        }
    }

    private fun Failure.told() = listOfNotNull(error.code, detail).joinToString(":").take(REASON_MAX)

    /** Returns once both sides can hear each other. */
    private suspend fun connect(run: Run): LiveVoiceTransport {
        val config = when (val r = withTimeoutOrNull(CONFIG_MS) { api.liveConfig() }) {
            null -> throw Failure(LiveErrors.MAC_OFFLINE)
            is ApiResult.Err -> throw Failure(LiveErrors.ofApi(r))
            is ApiResult.Ok -> r.value
        }
        run.reached = true
        if (!config.available) throw Failure(LiveErrors.ofConfig(config.reason))

        val transport = transports.create(config.dataChannelLabel)
        val adopted = synchronized(lock) {
            (current === run).also {
                if (it) {
                    run.transport = transport
                    transport.setMuted(model.muted)
                }
            }
        }
        if (!adopted) {
            transport.close()
            throw CancellationException("ended while connecting")
        }
        val offer = withTimeoutOrNull(OFFER_MS) { transport.createOffer() } ?: throw Failure(LiveErrors.INTERNAL)
        val created = create(
            LiveSessionCreateRequest(
                sdp = offer, clientId = UUID.randomUUID().toString(), source = if (run.upAt == null) run.source else RECONNECT, peerId = session.prefs.value.voicePeerId,
            ),
        )
        adopt(run, created.id)
        currentCoroutineContext().ensureActive()   // an early `closed` event may just have ended this run
        transport.acceptAnswer(created.sdp)
        val state = withTimeoutOrNull(CONNECT_MS) { transport.state.first { it == TransportState.Connected || it.isDown() } }
        when {
            state == null -> throw Failure(LiveErrors.CONNECT_TIMEOUT)
            state.isDown() -> lost(state)
        }
        val typed = synchronized(lock) {
            if (current === run) {
                run.connected = true
                run.upAt = clock()
                apply(LiveInput.Connected(clock()))
            }
            run.typed.toList().also { run.typed.clear() }
        }
        typed.forEach { postTyped(created.id, it) }
        return transport
    }

    private suspend fun lost(state: TransportState): Nothing {
        delay(REASON_WAIT_MS)   // the Mac's `closed` event, which names the cause, may be right behind
        val reason = (state as? TransportState.Failed)?.reason
        throw Failure(LiveErrors.ofTransport(reason, LiveErrors.DROPPED), reason)
    }

    /**
     * The start call outlives this conversation: a session the Mac opened after we gave up would keep listening and
     * keep costing money, so it is closed as soon as its id arrives.
     */
    private suspend fun create(req: LiveSessionCreateRequest): LiveSessionCreateResponse {
        val call = scope.async { api.liveCreate(req) }
        var answered = false
        try {
            val r = withTimeoutOrNull(CREATE_MS) { call.await() } ?: throw Failure(LiveErrors.CREATE_TIMEOUT)
            answered = true
            return when (r) {
                is ApiResult.Err -> throw Failure(LiveErrors.ofApi(r))
                is ApiResult.Ok -> r.value
            }
        } finally {
            if (!answered) scope.launch { (call.await() as? ApiResult.Ok)?.let { api.liveClose(it.value.id, "abandoned") } }
        }
    }

    private fun adopt(run: Run, id: String) {
        val early = synchronized(lock) {
            if (current !== run) {
                scope.launch { api.liveClose(id, "abandoned") }
                throw CancellationException("ended while connecting")
            }
            run.sessionId = id
            apply(LiveInput.SessionCreated(id))
            run.early.toList().also { run.early.clear() }
        }
        early.forEach { onServer(run, it) }
    }

    /** With "stay connected" off the app stops the event stream when its last screen closes; captions need it. */
    private suspend fun keepEventsOpen() {
        events.start()
        events.kick("live")
        while (true) {
            delay(EVENTS_CHECK_MS)
            events.start()
        }
    }

    /** Asks the Mac now and then whether it still runs this conversation, see [LiveWatch]. Runs until the end of [run]. */
    private suspend fun watchMac(run: Run) = coroutineScope {
        val id = synchronized(lock) { run.sessionId } ?: return@coroutineScope
        val now = Channel<Unit>(Channel.CONFLATED)
        launch(start = CoroutineStart.UNDISPATCHED) {
            events.state.drop(1).collectLatest {
                delay(LiveWatch.STATUS_SETTLE_MS)
                now.send(Unit)
            }
        }
        val online = { events.state.value == ConnectionState.ONLINE }
        var silence: Job? = null      // ends the conversation unless an answer comes first
        var kicked: Job? = null       // runs for as long as no further kick is allowed
        var wait = if (online()) LiveWatch.STATUS_SLOW_MS else LiveWatch.STATUS_FAST_MS
        while (true) {
            // Going offline in the middle of a long wait is no problem: the change itself brings the next check forward.
            withTimeoutOrNull(wait) { now.receive() }
            if (silence == null) silence = launch {
                delay(LiveWatch.MAC_SILENT_MS)
                finish(run, LiveInput.Failed(LiveErrors.MAC_SILENT), tellMac = "unreachable")
            }
            val result = withTimeoutOrNull(LiveWatch.STATUS_MS) { api.liveStatus(id) }
            when (val verdict = LiveWatch.judge(result)) {
                Verdict.Alive -> {
                    silence.cancel()
                    silence = null
                    if (!online() && kicked?.isActive != true) {
                        events.kick("live")
                        kicked = launch { delay(LiveWatch.KICK_EVERY_MS) }
                    }
                    wait = if (online()) LiveWatch.STATUS_SLOW_MS else LiveWatch.STATUS_FAST_MS
                }
                // A check that timed out has already used up most of the pause before the next one.
                Verdict.Silent -> wait = LiveWatch.STATUS_FAST_MS - (if (result == null) LiveWatch.STATUS_MS else 0)
                Verdict.Unsupported -> break
                is Verdict.Gone -> {
                    closedByMac(run, verdict.end)
                    break
                }
            }
        }
        coroutineContext.cancelChildren()
    }

    /** The Mac has ended this conversation, so it is not told again. */
    private fun closedByMac(run: Run, end: LiveErrors.ClosedLine) =
        finish(run, if (end.normal) LiveInput.Ended(end.line) else LiveInput.Failed(end.line), tellMac = null)

    private fun onServer(run: Run, e: ServerEvent.VoiceLive) {
        synchronized(lock) {
            if (current !== run) return
            val id = run.sessionId
            if (id == null) {
                if (run.early.size < EARLY_MAX) run.early += e
                return
            }
            if (e.sessionId != id) return
            (e.event as? LiveVoiceEvent.Caption)?.let { if (it.speaker == "user") run.bargeIn.words(it.delta) }
        }
        val event = e.event
        when {
            // The Mac closes its side by itself after an error, but it may have no line to the provider: only our hang-up is sure.
            event is LiveVoiceEvent.State && event.state == "error" ->
                finish(run, LiveInput.Failed(LiveErrors.ofCode(event.detail ?: "live:provider")), tellMac = null)
            event is LiveVoiceEvent.Closed ->
                if (synchronized(lock) { run.connected } && LiveErrors.isDrop(event.reason)) run.dropped.complete("mac_${event.reason}")
                else closedByMac(run, LiveErrors.ofClosed(event.reason))
            else -> applyFor(run, LiveInput.Server(event, clock()))
        }
    }

    private fun postTyped(id: String, text: String) {
        scope.launch {
            val r = api.liveText(id, LiveTextRequest(text, UUID.randomUUID().toString()))
            if (r is ApiResult.Err) Log.w(TAG, "typed text not accepted: ${r.code} ${r.status}")
        }
    }

    // ---- the end ----

    private fun fail(run: Run, error: LiveError, detail: String? = null) = finish(run, LiveInput.Failed(error), tellMac = Failure(error, detail).told())

    /**
     * Ends [run] once. The screen changes and the microphone goes silent at once. The voice link is cut before this
     * returns, because audio runs from the phone straight to the paid provider; only with [macFirst] (the user's own
     * End) does the Mac get up to [CLOSE_MS] to close the session properly first.
     */
    private fun finish(run: Run, last: LiveInput, tellMac: String?, macFirst: Boolean = false) {
        synchronized(lock) {
            if (current !== run) return
            current = null
            apply(last)
            if (last is LiveInput.Failed) Log.w(TAG, "conversation ended: ${last.error.code}")
            val transport = run.transport
            val id = run.sessionId
            transport?.setMuted(true)
            if (!macFirst) transport?.close()
            closing = scope.launch {
                try {
                    if (id != null && tellMac != null) withTimeoutOrNull(CLOSE_MS) { api.liveClose(id, tellMac) }
                } finally {
                    if (macFirst) transport?.close()
                    synchronized(lock) {
                        if (current == null) {
                            _active.value = false
                            service.stop()
                        }
                    }
                }
            }
            run.job?.cancel()
        }
    }

    private fun applyFor(run: Run, input: LiveInput) = synchronized(lock) { if (current === run) apply(input) }

    /** Call with [lock] held. */
    private fun apply(input: LiveInput) {
        model = LiveReducer.reduce(model, input)
        _ui.value = LiveReducer.ui(model)
    }

    private fun TransportState.isDown() = this is TransportState.Failed || this == TransportState.Closed

    internal companion object {
        const val TAG = "PeersFlowLive"
        const val CONFIG_MS = 8_000L
        const val OFFER_MS = 8_000L
        const val CREATE_MS = 20_000L
        const val CONNECT_MS = 10_000L
        const val CLOSE_MS = 2_000L
        const val REASON_WAIT_MS = 1_500L
        const val SAMPLE_MS = 200L          // the pace at which the transport measures
        const val EVENTS_CHECK_MS = 5_000L
        const val EARLY_MAX = 100

        /** Tries in a row to replace a dropped link; one that held for [STABLE_MS] starts the count again. */
        const val RETRIES = 4
        const val RETRY_DELAY_MS = 2_000L
        const val STABLE_MS = 30_000L

        /** How long, and how often, a dropped conversation looks for the Mac while nothing answers. */
        const val OFFLINE_MS = 180_000L
        const val OFFLINE_RETRY_MS = 3_000L
        const val REASON_MAX = 60

        /** Tells the Mac that this session continues the last one. */
        const val RECONNECT = "reconnect"
    }
}
