package com.peersflow.mobile.services

import android.content.Context
import android.media.AudioManager
import com.peersflow.mobile.wire.VoiceHooks
import com.peersflow.mobile.wire.WakeStatus

/**
 * Whether something other than the wake word records right now. The phone's own recogniser runs in another app and ends
 * without telling us, so the overlay asks Android instead of assuming that its microphone is still open.
 */
internal class MicProbe(ctx: Context) : () -> Boolean {
    private val app = ctx.applicationContext
    private val audio = app.getSystemService(AudioManager::class.java)

    override fun invoke(): Boolean {
        val recorders = audio?.activeRecordingConfigurations.orEmpty().count { it.clientAudioSource != SOURCE_HOTWORD }
        // Only the wake word can be the one that is not ours to count; it reports LISTENING exactly while it records.
        return recorders > 1 || (recorders == 1 && VoiceHooks.wakeStatus?.invoke(app) != WakeStatus.LISTENING)
    }

    private companion object {
        const val SOURCE_HOTWORD = 1999   // MediaRecorder.AudioSource.HOTWORD (hidden): another assistant's always-on listener
    }
}
