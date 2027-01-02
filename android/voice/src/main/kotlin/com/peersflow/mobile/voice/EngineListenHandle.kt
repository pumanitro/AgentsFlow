package com.peersflow.mobile.voice

import com.peersflow.mobile.wire.AudioSource
import com.peersflow.mobile.wire.ListenHandle
import com.peersflow.mobile.wire.SttConfig
import com.peersflow.mobile.wire.SttProvider
import com.peersflow.mobile.wire.SttResult
import com.peersflow.mobile.wire.SttSession
import com.peersflow.mobile.wire.VoiceHooks
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.withContext
import kotlinx.coroutines.Job
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.launch

/**
 * One listening turn. Keeps its own copy of every captured frame so a failed live session can be redone on the
 * file provider. The on-device recognizer captures the mic itself, so the source is not collected for it.
 * [onCloudRefused] is told when the turn failed because the cloud refuses the account, not this recording.
 */
internal class EngineListenHandle(
    private val config: SttConfig,
    private val source: AudioSource,
    private val onPartial: (String) -> Unit,
    primary: SttProvider?,
    private val fallback: SttProvider?,
    private val scope: CoroutineScope,
    private val log: VoiceLog,
    private val onCloudRefused: () -> Unit = {},
) : ListenHandle {
    private val end = MutableSharedFlow<Unit>(replay = 1, extraBufferCapacity = 1)
    override val endOfSpeech: Flow<Unit> = end
    private val captured = ArrayList<ShortArray>()
    private val vad = Vad(config.sampleRate)
    @Volatile private var provider: SttProvider? = primary
    @Volatile private var session: SttSession? = null
    @Volatile private var failure: Throwable? = null
    @Volatile private var micFailed = false
    @Volatile private var partialJob: Job? = null
    @Volatile private var overJob: Job? = null
    private val micLock = Any()
    private var micHeld = false
    private var over = false
    // ATOMIC + NonCancellable start: a finish() straight after listen() still gets a session to finish.
    private val pump: Job = scope.launch(start = CoroutineStart.ATOMIC) { run(primary) }

    private suspend fun run(primary: SttProvider?) {
        if (primary == null) {
            failure = IllegalStateException("no speech-to-text provider available")
            brokeOff()
            return
        }
        val ok = withContext(NonCancellable) {
            if (primary.id == "on-device") holdMic()
            try {
                attach(primary, primary.start(config))
                true
            } catch (e: Exception) {
                switchToFallback(e)
            }
        }
        if (!ok) {
            brokeOff()
            return
        }
        if (provider?.id == "on-device") return
        try {
            source.frames().collect { frame ->
                synchronized(captured) { captured += frame }
                if (!config.keepListening && vad.push(frame) == VadEvent.SpeechEnd) end.tryEmit(Unit)
                feed(frame)
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            micFailed = true
            log.log("audio source failed: ${e.javaClass.simpleName}: ${e.message}")
            brokeOff()
        }
    }

    /** Nothing records any more: a turn that waits for the user's tap must not look as if it still listened. */
    private fun brokeOff() {
        if (config.keepListening) end.tryEmit(Unit)
    }

    /** The recognizer records by itself, so "Hi Lisa" must let go of the microphone here; [AudioCaptureSource] does it for the cloud. */
    private fun holdMic() {
        val hook = VoiceHooks.holdMic ?: return
        hook(true)
        val late = synchronized(micLock) { micHeld = !over; over }
        if (late) hook(false)
    }

    private fun releaseMic() {
        val held = synchronized(micLock) { over = true; micHeld.also { micHeld = false } }
        if (held) VoiceHooks.holdMic?.invoke(false)
    }

    private fun attach(p: SttProvider, s: SttSession) {
        provider = p
        session = s
        partialJob?.cancel()
        partialJob = scope.launch {
            s.partial.collect { if (it.isNotEmpty()) onPartial(it) }
        }
        overJob?.cancel()
        overJob = scope.launch { s.brokeOff.collect { brokeOff() } }
    }

    private suspend fun feed(frame: ShortArray) {
        val s = session ?: return
        try {
            s.feed(frame)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            if (!switchToFallback(e)) brokeOff()
        }
    }

    /** Moves to the file provider and replays every captured frame. Returns false when there is nowhere to go. */
    private suspend fun switchToFallback(cause: Exception): Boolean {
        val fb = fallback
        val from = provider
        session?.cancel()
        session = null
        if (fb == null || fb === from || (cause !is SttUnavailable && cause !is SttDropped)) {
            failure = cause
            return false
        }
        log.log("${from?.id} failed (${cause.message}); falling back to ${fb.id}")
        val frames = synchronized(captured) {
            if (cause is SttDropped) cause.buffered + captured.drop(cause.buffered.size) else captured.toList()
        }
        return try {
            val s = fb.start(config)
            attach(fb, s)
            for (f in frames) s.feed(f)
            true
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            failure = e
            session = null
            false
        }
    }

    override suspend fun finish(): SttResult {
        pump.cancelAndJoin()
        return try {
            transcribe()
        } catch (e: CancellationException) {
            throw e
        } catch (e: NoSound) {
            session?.cancel()
            throw e
        } catch (e: Exception) {
            log.log("listening failed on ${provider?.id}: ${e.javaClass.simpleName}: ${Redact.text(e.message)}")
            val status = (e as? SttUnavailable)?.status
            if (status in ACCOUNT_REFUSED) onCloudRefused()
            throw SttUnavailable(sentence(e), status).apply { initCause(e) }
        } finally {
            releaseMic()
            partialJob?.cancel()
            overJob?.cancel()
        }
    }

    private suspend fun transcribe(): SttResult {
        val s = session ?: throw (failure ?: IllegalStateException("speech-to-text not started"))
        if (provider?.id != "on-device") noSoundReason()?.let { throw NoSound(it) }
        return try {
            s.finish()
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            if (!switchToFallback(e)) throw e
            (session ?: throw e).finish()
        }
    }

    /** Why there is nothing to transcribe, in the user's words. OpenAI calls such a recording a corrupted file. */
    private fun noSoundReason(): String? {
        val frames = synchronized(captured) { captured.toList() }
        val ms = frames.sumOf { it.size.toLong() } * 1000 / config.sampleRate
        return when {
            ms < MIN_MS && micFailed -> "The microphone did not start. Close other apps that record, then try again."
            ms < MIN_MS -> "That was too short. Tap the mic and talk, or hold it while you talk."
            frames.all { f -> f.all { it == 0.toShort() } } -> "The microphone gave no sound. Another app may be using it."
            else -> null
        }
    }

    /** The screen shows this text as it is, so nothing technical may pass: no codes, class names or server bodies. */
    private fun sentence(e: Exception): String {
        val refusal = e as? SttUnavailable
        val status = refusal?.status
        return refusal?.userMessage ?: when {
            status in ACCOUNT_REFUSED ->
                "Cloud speech is not available right now (${reason(refusal) ?: "no reason given"}). " +
                    "Tap the mic again to use the phone's own recognition."
            status == 400 ->
                "Cloud speech could not use the recording${reason(refusal)?.let { " ($it)" }.orEmpty()}. Tap the mic to try again."
            status != null -> "Cloud speech has a problem right now. Try again in a moment."
            else -> "Speech recognition did not work this time. Tap the mic to try again."
        }
    }

    /** The cloud's own words, short enough for the screen; null when they are not words but markup or data. */
    private fun reason(e: SttUnavailable?): String? {
        val text = e?.reason?.trim()?.trimEnd('.')?.takeIf { it.isNotEmpty() && it.none { c -> c in "{}<>" } } ?: return null
        return if (text.length <= MAX_REASON) text else text.take(MAX_REASON - 1).trimEnd() + "…"
    }

    private class NoSound(message: String) : Exception(message)

    override fun cancel() {
        pump.cancel()
        session?.cancel()
        releaseMic()
        partialJob?.cancel()
        overJob?.cancel()
    }

    private companion object {
        /** OpenAI refuses files under 0.1 s, and no word fits in less than this. */
        const val MIN_MS = 200L

        /** Wrong key, not allowed, no credit: every further try would fail the same way. */
        val ACCOUNT_REFUSED = setOf(401, 403, 429)
        const val MAX_REASON = 120
    }
}
