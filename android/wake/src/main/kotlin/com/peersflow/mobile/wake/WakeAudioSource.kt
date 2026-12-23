package com.peersflow.mobile.wake

import android.annotation.SuppressLint
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder

/** 16 kHz mono sound for the detector. The microphone in the app, a WAV file in tests. */
interface WakeAudioSource {
    fun open()

    /** Fills [frame], waiting for the sound to arrive. False when there is no more. */
    fun read(frame: ShortArray): Boolean
    fun close()

    companion object {
        const val SAMPLE_RATE = 16000
        const val FRAME = SAMPLE_RATE / 10
    }
}

/** The microphone, tuned by the phone for speech recognition. Needs RECORD_AUDIO. */
class MicWakeAudioSource : WakeAudioSource {
    private var record: AudioRecord? = null

    @SuppressLint("MissingPermission")
    override fun open() {
        val min = AudioRecord.getMinBufferSize(
            WakeAudioSource.SAMPLE_RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT,
        )
        check(min > 0) { "16 kHz recording not supported" }
        val r = AudioRecord(
            MediaRecorder.AudioSource.VOICE_RECOGNITION, WakeAudioSource.SAMPLE_RATE, AudioFormat.CHANNEL_IN_MONO,
            AudioFormat.ENCODING_PCM_16BIT, maxOf(min, WakeAudioSource.SAMPLE_RATE * 2), // 1 s, so a busy phone loses nothing
        )
        record = r
        check(r.state == AudioRecord.STATE_INITIALIZED) { "recorder not initialised" }
        lastSession = r.audioSessionId // before recording starts: WakeWordControl must recognise it from the first callback
        r.startRecording()
        check(r.recordingState == AudioRecord.RECORDSTATE_RECORDING) { "recording refused" }
    }

    override fun read(frame: ShortArray): Boolean {
        val r = record ?: return false
        var got = 0
        while (got < frame.size) {
            val n = r.read(frame, got, frame.size - got)
            check(n > 0) { "read failed ($n)" }
            got += n
        }
        return true
    }

    override fun close() {
        val r = record ?: return
        record = null
        runCatching { r.stop() }
        r.release()
    }

    companion object {
        /** Kept after closing, because Android may still list the old recording for a moment. */
        @Volatile var lastSession: Int = NO_SESSION
            private set
        private const val NO_SESSION = -1
    }
}
