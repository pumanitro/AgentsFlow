package com.peersflow.mobile.voice

import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import com.peersflow.mobile.wire.SttConfig
import com.peersflow.mobile.wire.SttProvider
import com.peersflow.mobile.wire.SttResult
import com.peersflow.mobile.wire.SttSession
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout

/**
 * Offline fallback: Android's SpeechRecognizer (on-device when available). It captures the mic itself, so
 * [SttSession.feed] is ignored. Recognizer errors become [SttUnavailable].
 */
class OnDeviceStt(private val ctx: Context) : SttProvider {
    override val id: String = "on-device"

    override suspend fun start(config: SttConfig): SttSession = withContext(Dispatchers.Main) {
        // The phone's standard recognizer first (Google speech services: free, no key, good Polish, uses the
        // network when it has it). The offline-only recognizer is the last resort: on Samsung it often has no
        // Polish model downloaded and fails with LANGUAGE_UNAVAILABLE — the "Could not transcribe" of 2026-11-02.
        val recognizer = if (SpeechRecognizer.isRecognitionAvailable(ctx)) {
            SpeechRecognizer.createSpeechRecognizer(ctx)
        } else if (SpeechRecognizer.isOnDeviceRecognitionAvailable(ctx)) {
            SpeechRecognizer.createOnDeviceSpeechRecognizer(ctx)
        } else {
            throw noRecognizer()
        }
        val intent = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH)
            .putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
            .putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true)
            .putExtra(RecognizerIntent.EXTRA_LANGUAGE, locale(config.languages.firstOrNull() ?: "pl"))
            .putExtra(RecognizerIntent.EXTRA_LANGUAGE_PREFERENCE, locale(config.languages.firstOrNull() ?: "pl"))
            .putExtra(RecognizerIntent.EXTRA_PREFER_OFFLINE, false)
        val session = Session(recognizer, intent, config.keepListening)
        recognizer.setRecognitionListener(session)
        recognizer.startListening(intent)
        session
    }

    private fun locale(lang: String): String = when (lang.lowercase()) {
        "pl" -> "pl-PL"
        "en" -> "en-US"
        else -> lang
    }

    /**
     * The recognizer ends by itself at every pause. With [keepListening] it is started again each time and the pieces are
     * joined ([Pieces]), until [finish].
     */
    private class Session(private val recognizer: SpeechRecognizer, private val intent: Intent, private val keepListening: Boolean) :
        SttSession, RecognitionListener {
        private val main = android.os.Handler(android.os.Looper.getMainLooper())
        private val pieces = Pieces()
        private val over = MutableSharedFlow<Unit>(replay = 1)
        override val brokeOff: Flow<Unit> = over
        // Main thread only.
        private var finishing = false
        private var listening = true
        private var turnAt = System.currentTimeMillis()

        private val startedAt = System.currentTimeMillis()
        private val _partial = MutableStateFlow("")
        override val partial: StateFlow<String> = _partial
        private val result = CompletableDeferred<String>()

        override suspend fun feed(pcm16: ShortArray) {}

        override suspend fun finish(): SttResult {
            withContext(Dispatchers.Main) {
                finishing = true
                if (!result.isCompleted) {
                    // Between two turns there is nothing to wait for.
                    if (listening) recognizer.stopListening() else result.complete(pieces.text())
                }
            }
            val text = try {
                withTimeout(10_000) { result.await() }
            } catch (_: TimeoutCancellationException) {
                throw SttUnavailable("on-device recognizer timeout").apply {
                    userMessage = "The phone's speech recognition did not answer. Tap the mic to try again."
                }
            } finally {
                withContext(Dispatchers.Main) { recognizer.destroy() }
            }
            return SttResult(text.trim(), null, "on-device", System.currentTimeMillis() - startedAt)
        }

        override fun cancel() {
            result.completeExceptionally(SttUnavailable("cancelled"))
            main.post {
                finishing = true
                recognizer.cancel()
                recognizer.destroy()
            }
        }

        private fun first(bundle: Bundle?): String? =
            bundle?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)?.firstOrNull()

        override fun onResults(results: Bundle?) {
            pieces.close(first(results))
            _partial.value = pieces.text()
            if (keepListening && !finishing) again() else result.complete(pieces.text())
        }

        override fun onPartialResults(partialResults: Bundle?) {
            first(partialResults)?.let { pieces.open(it); _partial.value = pieces.text() }
        }

        override fun onError(error: Int) {
            pieces.close(null)
            when {
                keepListening && !finishing && pieces.goOn(error, System.currentTimeMillis() - turnAt) -> again()
                keepListening && pieces.text().isNotEmpty() -> result.complete(pieces.text())   // never lose what was said before
                else -> result.completeExceptionally(onDeviceFailure(error))
            }
            if (result.isCompleted) over.tryEmit(Unit)
        }

        private fun again() {
            listening = false
            main.postDelayed({
                if (finishing || result.isCompleted) return@postDelayed
                listening = true
                turnAt = System.currentTimeMillis()
                recognizer.startListening(intent)
            }, AGAIN_MS)
        }

        override fun onReadyForSpeech(params: Bundle?) {}
        override fun onBeginningOfSpeech() {}
        override fun onRmsChanged(rmsdB: Float) {}
        override fun onBufferReceived(buffer: ByteArray?) {}
        override fun onEndOfSpeech() {}
        override fun onEvent(eventType: Int, params: Bundle?) {}
    }

    private companion object {
        const val AGAIN_MS = 60L   // starting again inside the callback answers ERROR_RECOGNIZER_BUSY on some phones
    }
}

/** The text of one long recording that the recognizer delivers in pieces. */
internal class Pieces {
    private val done = ArrayList<String>()
    private var current = ""
    private var quickErrors = 0

    fun open(text: String) { current = text; quickErrors = 0 }

    /** The piece is over; [final] null = the recognizer gave none, so its last guess counts. */
    fun close(final: String?) {
        (final ?: current).trim().takeIf { it.isNotEmpty() }?.let { done += it }
        current = ""
    }

    fun text(): String = (done + current.trim()).filter { it.isNotEmpty() }.joinToString(" ")

    /** Silence is not an error here. Anything else is tried again only while it does not fail at once over and over. */
    fun goOn(error: Int, turnMs: Long): Boolean {
        if (error == SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS) return false
        quickErrors = if (turnMs < QUICK_MS) quickErrors + 1 else 0
        return quickErrors < MAX_QUICK && (error in SILENCE || error in PASSING)
    }

    private companion object {
        val SILENCE = setOf(SpeechRecognizer.ERROR_NO_MATCH, SpeechRecognizer.ERROR_SPEECH_TIMEOUT)
        val PASSING = setOf(SpeechRecognizer.ERROR_RECOGNIZER_BUSY, SpeechRecognizer.ERROR_CLIENT, SpeechRecognizer.ERROR_NETWORK_TIMEOUT)
        const val QUICK_MS = 1_000L
        const val MAX_QUICK = 5
    }
}
