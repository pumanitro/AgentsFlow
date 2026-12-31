package com.peersflow.mobile.voice

import android.annotation.SuppressLint
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import android.media.audiofx.AcousticEchoCanceler
import android.media.audiofx.AudioEffect
import android.media.audiofx.NoiseSuppressor
import com.peersflow.mobile.wire.AudioSource
import com.peersflow.mobile.wire.VoiceHooks
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.flowOn
import kotlinx.coroutines.isActive

/**
 * Microphone capture: mono PCM16 in 20 ms frames on Dispatchers.IO, with the phone's echo canceller and noise
 * suppressor when it has them, so LISA's own voice does not come back as speech.
 * Stops when the collector is cancelled. Needs RECORD_AUDIO.
 */
class AudioCaptureSource(override val sampleRate: Int = 24000) : AudioSource {
    override fun frames(): Flow<ShortArray> = flow {
        VoiceHooks.holdMic?.invoke(true) // "Hi Lisa" listens all the time and must let go first
        var record: AudioRecord? = null
        var effects = emptyList<AudioEffect>()
        try {
            val open = openWithRetry()
            record = open
            effects = attachEffects(open.audioSessionId)
            val frameSize = sampleRate / 50
            while (currentCoroutineContext().isActive) {
                val frame = ShortArray(frameSize)
                var got = 0
                while (got < frameSize) {
                    val n = open.read(frame, got, frameSize - got)
                    if (n < 0) error("AudioRecord.read failed: $n")
                    got += n
                }
                emit(frame)
            }
        } finally {
            record?.let { r -> runCatching { r.stop() } }
            effects.forEach { runCatching { it.release() } }
            record?.release()
            VoiceHooks.holdMic?.invoke(false)
        }
    }.flowOn(Dispatchers.IO)

    /** The recorder before this one may need a moment to close, so a refusal is tried again. */
    private suspend fun openWithRetry(): AudioRecord {
        var last: IllegalStateException? = null
        repeat(OPEN_TRIES) { n ->
            if (n > 0) delay(OPEN_RETRY_MS)
            try {
                return open()
            } catch (e: IllegalStateException) {
                last = e
            }
        }
        throw last ?: IllegalStateException("microphone did not open")
    }

    @SuppressLint("MissingPermission")
    private fun open(): AudioRecord {
        val minBuffer = AudioRecord.getMinBufferSize(sampleRate, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)
        check(minBuffer > 0) { "AudioRecord does not support $sampleRate Hz mono PCM16" }
        val record = AudioRecord(
            MediaRecorder.AudioSource.VOICE_COMMUNICATION, sampleRate, AudioFormat.CHANNEL_IN_MONO,
            AudioFormat.ENCODING_PCM_16BIT, minBuffer * 4,
        )
        try {
            check(record.state == AudioRecord.STATE_INITIALIZED) { "AudioRecord failed to initialise" }
            record.startRecording()
            check(record.recordingState == AudioRecord.RECORDSTATE_RECORDING) { "recording refused" }
            return record
        } catch (e: IllegalStateException) {
            record.release()
            throw e
        }
    }

    /** Best effort: a phone without an effect, or one that refuses it, still records. */
    private fun attachEffects(session: Int): List<AudioEffect> = listOfNotNull(
        runCatching { if (AcousticEchoCanceler.isAvailable()) AcousticEchoCanceler.create(session) else null }.getOrNull(),
        runCatching { if (NoiseSuppressor.isAvailable()) NoiseSuppressor.create(session) else null }.getOrNull(),
    ).onEach { effect -> runCatching { effect.enabled = true } }

    private companion object {
        const val OPEN_TRIES = 4
        const val OPEN_RETRY_MS = 150L
    }
}
