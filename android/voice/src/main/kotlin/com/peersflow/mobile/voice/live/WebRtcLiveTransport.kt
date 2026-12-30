package com.peersflow.mobile.voice.live

import android.os.SystemClock
import com.peersflow.mobile.voice.VoiceLog
import com.peersflow.mobile.wire.AudioLevels
import com.peersflow.mobile.wire.AudioRoute
import com.peersflow.mobile.wire.LiveVoiceTransport
import com.peersflow.mobile.wire.TransportState
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.cancel
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import org.webrtc.AudioSource
import org.webrtc.AudioTrack
import org.webrtc.CandidatePairChangeEvent
import org.webrtc.DataChannel
import org.webrtc.IceCandidate
import org.webrtc.MediaConstraints
import org.webrtc.MediaStream
import org.webrtc.PeerConnection
import org.webrtc.SdpObserver
import org.webrtc.SessionDescription

/**
 * One conversation over WebRTC. The gateway carries the offer and the answer; sound then flows directly.
 *
 * All WebRTC objects are touched only on the engine's thread. WebRTC calls back on threads of its own, where objects
 * must not be disposed, so callbacks only change flows or post to the engine. [close] returns at once and the teardown
 * follows on the engine's thread. `Failed` reasons are short codes, never text from the wire.
 */
internal class WebRtcLiveTransport(
    private val engine: WebRtcEngine,
    private val router: CommsAudioRouter,
    private val dataChannelLabel: String,
    private val log: VoiceLog,
) : LiveVoiceTransport {
    private val _state = MutableStateFlow<TransportState>(TransportState.New)
    override val state: StateFlow<TransportState> = _state
    private val _levels = MutableStateFlow(AudioLevels())
    override val levels: StateFlow<AudioLevels> = _levels
    override val route: StateFlow<AudioRoute> = router.route

    private val scope = CoroutineScope(SupervisorJob() + engine.dispatcher)
    private val candidates = MutableStateFlow(0)
    private val onAudioError: (String) -> Unit = ::fail
    @Volatile private var muted = false
    @Volatile private var cut = false

    // Engine thread only.
    private var released = false
    private var polling = false
    private val link = LinkWatch(scope, log::log, ::onLinkUp, ::fail)
    private var peer: PeerConnection? = null
    private var channel: DataChannel? = null
    private var source: AudioSource? = null
    private var track: AudioTrack? = null
    private var cutAt = 0L

    override suspend fun createOffer(): String = step("offer_failed") {
        check(_state.value == TransportState.New) { "transport already used" }
        move(TransportState.Connecting)
        val pc = openPeer()
        val offer = pc.awaitOffer()
        ensureOpen()
        pc.awaitSet { setLocalDescription(it, offer) }
        val complete = awaitGathered(candidates)
        ensureOpen()
        val sdp = checkNotNull(pc.localDescription) { "no local description" }.description
        log.log("live offer ready chars=${sdp.length} candidates=${TransportRules.candidateCount(sdp)} gathered=$complete")
        sdp
    }

    override suspend fun acceptAnswer(sdp: String) = step("answer_rejected") {
        ensureOpen()
        val pc = checkNotNull(peer) { "acceptAnswer before createOffer" }
        // Applying the answer opens the microphone and the speaker, so call audio has to be in place first.
        engine.onAudioError = onAudioError
        router.start()
        pc.awaitSet {
            setRemoteDescription(it, SessionDescription(SessionDescription.Type.ANSWER, TransportRules.normaliseSdp(sdp)))
        }
        log.log("live answer applied chars=${sdp.length}")
    }

    override fun setMuted(muted: Boolean) {
        this.muted = muted
        if (muted) _levels.value = _levels.value.copy(mic = 0f)
        scope.launch { track?.setEnabled(!this@WebRtcLiveTransport.muted) }
    }

    override fun setSpeakerCut(cut: Boolean) {
        this.cut = cut
        scope.launch {
            val volume = if (this@WebRtcLiveTransport.cut) CUT_VOLUME else 1.0
            peer?.receivers?.forEach { (it.track() as? AudioTrack)?.setVolume(volume) }
            cutAt = SystemClock.elapsedRealtime()
            log.log("live speaker cut=${this@WebRtcLiveTransport.cut}")
        }
    }

    override fun close() {
        move(TransportState.Closed)
        engine.handler.post(::release)
    }

    private fun openPeer(): PeerConnection {
        val factory = engine.factory
        val config = PeerConnection.RTCConfiguration(emptyList()).apply {
            sdpSemantics = PeerConnection.SdpSemantics.UNIFIED_PLAN
            bundlePolicy = PeerConnection.BundlePolicy.MAXBUNDLE
            // Keeps listing new addresses, so that leaving Wi-Fi can move the call to mobile data without a new offer.
            continualGatheringPolicy = PeerConnection.ContinualGatheringPolicy.GATHER_CONTINUALLY
        }
        val pc = checkNotNull(factory.createPeerConnection(config, peerObserver)) { "no peer connection" }
        peer = pc
        val audio = factory.createAudioSource(
            MediaConstraints().apply {
                mandatory += MediaConstraints.KeyValuePair("googEchoCancellation", "true")
                mandatory += MediaConstraints.KeyValuePair("googNoiseSuppression", "true")
                mandatory += MediaConstraints.KeyValuePair("googAutoGainControl", "true")
            },
        )
        source = audio
        val mic = factory.createAudioTrack("mic", audio)
        track = mic
        mic.setEnabled(!muted)
        pc.addTrack(mic, listOf("live"))
        val events = pc.createDataChannel(dataChannelLabel, DataChannel.Init())
        channel = events
        events.registerObserver(ChannelLogger(events))
        return pc
    }

    /**
     * Runs [block] on the engine's thread; anything that goes wrong ends the transport with [code]. It runs in this
     * transport's scope so that a [close] in the middle releases the caller instead of leaving it waiting.
     */
    private suspend fun <T> step(code: String, block: suspend () -> T): T = try {
        scope.async { guarded(code, block) }.await()
    } catch (e: CancellationException) {
        currentCoroutineContext().ensureActive() // the caller itself was cancelled
        throw IllegalStateException("closed", e)
    }

    private suspend fun <T> guarded(code: String, block: suspend () -> T): T =
        try {
            block()
        } catch (e: CancellationException) {
            throw e
        } catch (e: Throwable) { // the native library failing to load is an Error, not an Exception
            if (_state.value == TransportState.Closed) throw IllegalStateException("closed", e)
            log.log("live step failed code=$code cause=${e.javaClass.simpleName}")
            fail(code)
            throw IllegalStateException(code, e)
        }

    private fun ensureOpen() {
        val now = _state.value
        check(now == TransportState.Connecting || now == TransportState.Connected) { "transport is no longer open" }
    }

    private fun move(wanted: TransportState) = _state.update { TransportRules.next(it, wanted) }

    private fun fail(reason: String) {
        val before = _state.value
        if (before == TransportState.Closed || before is TransportState.Failed) return
        move(TransportState.Failed(reason))
        log.log("live transport failure reason=$reason before=${before.javaClass.simpleName}")
        engine.handler.post(::release)
    }

    private fun onLinkUp() {
        move(TransportState.Connected)
        scope.launch { pollLevels() }
    }

    private suspend fun pollLevels() {
        if (polling) return
        polling = true
        var n = 0
        while (scope.isActive) {
            val forLink = n++ % LINK_EVERY == 0
            peer?.getStats { report ->
                val stats = report.statsMap.mapValues { (_, entry) -> entry.type to entry.members }
                // The report measures her voice after the volume, and for a moment after a change it is a mix of both.
                val settling = SystemClock.elapsedRealtime() - cutAt < VOLUME_SETTLE_MS
                val measured = TransportRules.levels(stats.values, muted, if (cut) CUT_VOLUME.toFloat() else 1f)
                val now = if (settling) measured.copy(speaker = _levels.value.speaker) else measured
                if (_state.value == TransportState.Connected) _levels.value = now
                if (forLink) TransportRules.path(stats)?.let { (id, bytes) -> scope.launch { link.onTraffic(id, bytes) } }
            }
            delay(LEVELS_EVERY_MS)
        }
    }

    private fun release() {
        if (released) return
        released = true
        scope.cancel()
        if (engine.onAudioError === onAudioError) engine.onAudioError = null
        quietly { channel?.unregisterObserver() }
        quietly { channel?.dispose() }
        quietly { peer?.dispose() } // closes it first
        quietly { track?.dispose() }
        quietly { source?.dispose() }
        channel = null
        peer = null
        track = null
        source = null
        router.stop()
        _levels.value = AudioLevels()
        log.log("live transport released")
    }

    private inline fun quietly(step: () -> Unit) {
        runCatching(step).onFailure { log.log("live release step failed ${it.javaClass.simpleName}") }
    }

    private val peerObserver = object : PeerConnection.Observer {
        override fun onIceConnectionChange(state: PeerConnection.IceConnectionState) {
            log.log("live ice=$state")
            scope.launch { link.onIce(state) }
        }
        override fun onConnectionChange(state: PeerConnection.PeerConnectionState) {
            scope.launch { link.onConnection(state) }
        }
        override fun onIceGatheringChange(state: PeerConnection.IceGatheringState?) = Unit
        override fun onSelectedCandidatePairChanged(event: CandidatePairChangeEvent) =
            log.log("live path=${event.local.adapterType}") // the kind of network only, never an address
        override fun onSignalingChange(state: PeerConnection.SignalingState?) = Unit
        override fun onIceConnectionReceivingChange(receiving: Boolean) = Unit
        override fun onIceCandidate(candidate: IceCandidate?) = candidates.update { it + 1 }
        override fun onIceCandidatesRemoved(candidates: Array<out IceCandidate>?) = Unit
        override fun onAddStream(stream: MediaStream?) = Unit
        override fun onRemoveStream(stream: MediaStream?) = Unit
        override fun onDataChannel(channel: DataChannel?) = Unit
        override fun onRenegotiationNeeded() = Unit
    }

    /** Logs the first message of every type. Captions reach the app through the gateway, not through here. */
    private inner class ChannelLogger(private val channel: DataChannel) : DataChannel.Observer {
        private val seen = mutableSetOf<String>()

        override fun onBufferedAmountChange(previousAmount: Long) = Unit
        override fun onStateChange() = log.log("live data channel=${channel.state()}")
        override fun onMessage(buffer: DataChannel.Buffer) {
            val type = if (buffer.binary) {
                "binary"
            } else {
                val bytes = ByteArray(buffer.data.remaining())
                buffer.data.get(bytes)
                TransportRules.eventType(String(bytes, Charsets.UTF_8))
            }
            if (seen.add(type)) log.log("live event type=$type")
        }
    }

    private companion object {
        const val LEVELS_EVERY_MS = 50L

        /** [LinkWatch] counts reports and expects five a second. */
        const val LINK_EVERY = 4

        /** -40 dB: not heard, but still enough to measure when she pauses. */
        const val CUT_VOLUME = 0.01
        const val VOLUME_SETTLE_MS = 200L
    }
}

private suspend fun PeerConnection.awaitOffer(): SessionDescription {
    val done = CompletableDeferred<SessionDescription>()
    createOffer(
        object : SdpResult() {
            override fun onCreateSuccess(description: SessionDescription) { done.complete(description) }
            override fun onCreateFailure(error: String?) { done.completeExceptionally(IllegalStateException("create offer failed")) }
        },
        MediaConstraints(),
    )
    return done.await()
}

private suspend fun PeerConnection.awaitSet(apply: PeerConnection.(SdpObserver) -> Unit) {
    val done = CompletableDeferred<Unit>()
    apply(
        object : SdpResult() {
            override fun onSetSuccess() { done.complete(Unit) }
            override fun onSetFailure(error: String?) { done.completeExceptionally(IllegalStateException("description refused")) }
        },
    )
    done.await()
}

private open class SdpResult : SdpObserver {
    override fun onCreateSuccess(description: SessionDescription) = Unit
    override fun onCreateFailure(error: String?) = Unit
    override fun onSetSuccess() = Unit
    override fun onSetFailure(error: String?) = Unit
}
