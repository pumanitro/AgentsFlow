package com.peersflow.mobile.live

import android.media.AudioManager
import android.media.ToneGenerator
import android.util.Log
import kotlinx.coroutines.delay

/** Short sounds for a user who is not looking at the phone. */
internal object LiveEarcons {
    private const val VOLUME = 60
    private const val READY_MS = 160
    private const val LOST_MS = 400

    /** "You can talk now", in the call stream so it follows the headset or loudspeaker of the conversation. */
    suspend fun ready() = play(ToneGenerator.TONE_PROP_BEEP, READY_MS)

    /** "LISA cannot hear you": the line dropped, or the conversation ended without the user ending it. */
    suspend fun lost() = play(ToneGenerator.TONE_PROP_NACK, LOST_MS)

    private suspend fun play(type: Int, ms: Int) {
        val tone = try {
            ToneGenerator(AudioManager.STREAM_VOICE_CALL, VOLUME)
        } catch (e: RuntimeException) { // no free audio track: a missing beep must not stop the conversation
            Log.w(LiveVoiceControllerImpl.TAG, "no tone: ${e.javaClass.simpleName}")
            return
        }
        try {
            tone.startTone(type, ms)
            delay(ms + 80L)
        } finally {
            tone.release()
        }
    }
}
