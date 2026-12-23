package com.peersflow.mobile.live

import android.content.Context
import android.util.Log

/** Runs [LiveVoiceService] for as long as a conversation lasts. */
class AndroidLiveServiceControl(private val app: Context) : LiveServiceControl {
    /**
     * A plain start, not `startForegroundService`: conversations start from a visible screen, where this is allowed, and
     * the other call crashes the app when the service may not use the microphone or is stopped before it is up.
     */
    override fun start() {
        try {
            app.startService(LiveVoiceService.intent(app))
        } catch (e: IllegalStateException) { // no screen visible: the conversation lasts only while Android lets it
            Log.w(LiveVoiceControllerImpl.TAG, "microphone service refused: ${e.javaClass.simpleName}")
        }
    }

    override fun stop() {
        app.stopService(LiveVoiceService.intent(app))
    }
}
