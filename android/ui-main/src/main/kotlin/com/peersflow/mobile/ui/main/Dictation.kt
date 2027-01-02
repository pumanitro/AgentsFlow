package com.peersflow.mobile.ui.main

import com.peersflow.mobile.wire.AudioSource
import com.peersflow.mobile.wire.ListenHandle
import com.peersflow.mobile.wire.SttConfig
import com.peersflow.mobile.wire.VoiceEngine
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.firstOrNull
import kotlinx.coroutines.launch

/**
 * The microphone of the message composer, the same on every screen. It records until the user stops it: neither a pause
 * nor the clock ends it. [show] draws the state; [heard] gets the words together with how the recording ended.
 */
class Dictation(
    private val scope: CoroutineScope,
    private val voice: VoiceEngine,
    private val source: AudioSource,
    private val hasMicPermission: () -> Boolean,
    private val show: (RecordingState) -> Unit,
    private val heard: (String, End) -> Unit,
) {
    /** [SEND]: Send was tapped while recording. [BROKE_OFF]: the recording ended without the user, so nothing may be sent. */
    enum class End { STOPPED, SEND, BROKE_OFF }

    private var handle: ListenHandle? = null
    private var overJob: Job? = null
    private var writeJob: Job? = null
    private var errorJob: Job? = null
    private var partial = ""
    private var end = End.STOPPED

    /** Recording, or turning the recording into text. */
    val active: Boolean get() = handle != null || writeJob?.isActive == true

    fun start() {
        if (active) return
        if (!hasMicPermission()) {
            error("Microphone permission needed")
            return
        }
        errorJob?.cancel()
        partial = ""
        show(RecordingState.Listening(""))
        val h = try {
            voice.listen(SttConfig(keywords = voice.vocabulary.value, keepListening = true), source) { text ->
                partial = text
                if (handle != null) show(RecordingState.Listening(text))
            }
        } catch (e: Exception) {
            error(e.message ?: "Could not start the microphone")
            return
        }
        handle = h
        overJob = scope.launch { if (h.endOfSpeech.firstOrNull() != null) stop(End.BROKE_OFF) }
    }

    fun stop(how: End = End.STOPPED) {
        if (how == End.SEND) end = how   // also while the text is being written
        val h = handle ?: return
        end = how
        handle = null
        show(RecordingState.Writing(partial))
        writeJob = scope.launch {
            var failure: String? = null
            val words = try {
                h.finish().text.trim().also { if (it.isEmpty()) failure = "Did not catch that — try again" }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                failure = e.message ?: "Could not understand the recording"
                partial.trim()   // what was already on screen is kept
            }
            writeJob = null
            show(RecordingState.Idle)
            if (words.isNotEmpty()) heard(words, if (failure == null) end else End.BROKE_OFF)
            failure?.let { error(it) }
        }
        overJob?.cancel()
        overJob = null
    }

    /** The app went to the background, where Android gives the microphone silence: keep the words, send nothing. */
    fun leave() = stop(End.BROKE_OFF)

    /** Drops the recording. */
    fun cancel() {
        if (!active) return
        release()
        show(RecordingState.Idle)
    }

    /** [cancel] for a screen that is gone. */
    fun release() {
        overJob?.cancel()
        writeJob?.cancel()
        writeJob = null
        handle?.cancel()
        handle = null
    }

    private fun error(msg: String) {
        errorJob?.cancel()
        show(RecordingState.Error(msg))
        errorJob = scope.launch {
            delay(RECORDING_ERROR_MS)
            dismissError()
        }
    }

    fun dismissError() {
        errorJob?.cancel()
        if (!active) show(RecordingState.Idle)
    }
}

/** [words] said after [text] was typed. */
fun appendWords(text: String, words: String): String = if (text.isBlank()) words else text.trimEnd() + " " + words

/** How long a recording error stays on screen; a tap closes it sooner. */
internal const val RECORDING_ERROR_MS = 6_000L
