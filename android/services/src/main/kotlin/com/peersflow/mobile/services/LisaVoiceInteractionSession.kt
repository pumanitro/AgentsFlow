package com.peersflow.mobile.services

import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.service.voice.VoiceInteractionSession
import android.util.Log

/** The assistant session only hands off to the screen [VoiceEntry] picks; it draws no UI of its own. */
class LisaVoiceInteractionSession(context: Context) : VoiceInteractionSession(context) {

    override fun onShow(args: Bundle?, showFlags: Int) {
        super.onShow(args, showFlags)
        // The system passes no source of ours; [LisaVoiceInteractionService.show] does.
        val source = args?.getString(HiLisaActivity.EXTRA_SOURCE) ?: "side-button"
        try {
            startAssistantActivity(VoiceEntry.intent(context, source).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        } catch (e: RuntimeException) {
            Log.w("PeersFlowAssist", "could not start the voice screen", e)
        }
        hide()
    }


    // onHandleAssist is left at its default (ignored): the overlay does not use screen context.
}
