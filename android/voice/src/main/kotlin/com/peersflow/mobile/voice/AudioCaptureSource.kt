package com.peersflow.mobile.voice

import android.annotation.SuppressLint
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import android.media.audiofx.AcousticEchoCanceler
import android.media.audiofx.AudioEffect
import android.media.audiofx.NoiseSuppressor
import com.peersflow.mobile.wire.AudioSource
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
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
    @SuppressLint("MissingPermission")
    override fun frames(): Flow<ShortArray> = flow {
        val minBuffer = AudioRecord.getMinBufferSize(sampleRate, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)
        check(minBuffer > 0) { "AudioRecord does not support $sampleRate Hz mono PCM16" }
        val record = AudioRecord(
            MediaRecorder.AudioSource.VOICE_COMMUNICATION, sampleRate, AudioFormat.CHANNEL_IN_MONO,
            AudioFormat.ENCODING_PCM_16BIT, minBuffer * 4,
        )
        val frameSize = sampleRate / 50
        var effects = emptyList<AudioEffect>()
        try {
            check(record.state == AudioRecord.STATE_INITIALIZED) { "AudioRecord failed to initialise" }
            effects = attachEffects(record.audioSessionId)
            record.startRecording()
            while (currentCoroutineContext().isActive) {
                val frame = ShortArray(frameSize)
                var got = 0
                while (got < frameSize) {
                    val n = record.read(frame, got, frameSize - got)
                    if (n < 0) error("AudioRecord.read failed: $n")
                    got += n
                }
                emit(frame)
            }
        } finally {
            runCatching { record.stop() }
            effects.forEach { runCatching { it.release() } }
            record.release()
        }
    }.flowOn(Dispatchers.IO)

    /** Best effort: a phone without an effect, or one that refuses it, still records. */
    private fun attachEffects(session: Int): List<AudioEffect> = listOfNotNull(
        runCatching { if (AcousticEchoCanceler.isAvailable()) AcousticEchoCanceler.create(session) else null }.getOrNull(),
        runCatching { if (NoiseSuppressor.isAvailable()) NoiseSuppressor.create(session) else null }.getOrNull(),
    ).onEach { effect -> runCatching { effect.enabled = true } }
}
