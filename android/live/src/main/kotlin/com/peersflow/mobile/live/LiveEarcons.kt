package com.peersflow.mobile.live

import android.media.AudioManager
import android.media.ToneGenerator
import android.util.Log
import kotlinx.coroutines.delay

/** Short sounds for a user who is not looking at the phone. */
internal object LiveEarcons {
    private const val VOLUME = 60
    private const val READY_MS = 160

    /** "You can talk now", in the call stream so it follows the headset or loudspeaker of the conversation. */
    suspend fun ready() {
        val tone = try {
            ToneGenerator(AudioManager.STREAM_VOICE_CALL, VOLUME)
        } catch (e: RuntimeException) { // no free audio track: a missing beep must not stop the conversation
            Log.w(LiveVoiceControllerImpl.TAG, "no ready tone: ${e.javaClass.simpleName}")
            return
        }
        try {
            tone.startTone(ToneGenerator.TONE_PROP_BEEP, READY_MS)
            delay(READY_MS + 80L)
        } finally {
            tone.release()
        }
    }
}
