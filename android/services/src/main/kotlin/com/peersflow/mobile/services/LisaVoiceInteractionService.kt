package com.peersflow.mobile.services

import android.os.Bundle
import android.service.voice.VoiceInteractionService
import android.util.Log
import com.peersflow.mobile.wire.VoiceHooks

/** Registers Peers Flow as a digital-assistant app (Samsung side-button long press, ASSIST gesture, wake word). */
class LisaVoiceInteractionService : VoiceInteractionService() {

    override fun onReady() {
        super.onReady()
        instance = this
        VoiceHooks.showAssistant = ::show
        Log.i(TAG, "voice interaction service ready")
        try {
            VoiceHooks.syncWake?.invoke(this)
        } catch (e: RuntimeException) { // a refused service start must not take the assistant down
            Log.w(TAG, "wake word sync failed", e)
        }
    }

    override fun onShutdown() {
        instance = null
        super.onShutdown()
    }

    override fun onDestroy() {
        if (instance === this) instance = null
        super.onDestroy()
    }

    companion object {
        private const val TAG = "PeersFlowAssist"

        @Volatile private var instance: LisaVoiceInteractionService? = null

        /** Opens the voice screen through the system assistant session (allowed from the background). False when this app is not the active assistant. */
        fun show(source: String): Boolean {
            val service = instance ?: return false
            return try {
                service.showSession(Bundle().apply { putString(HiLisaActivity.EXTRA_SOURCE, source) }, 0)
                true
            } catch (e: RuntimeException) {
                Log.w(TAG, "showSession refused", e)
                false
            }
        }
    }
}
