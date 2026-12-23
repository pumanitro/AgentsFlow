package com.peersflow.mobile.services

import android.content.Context
import android.content.Intent
import com.peersflow.mobile.wire.VoiceHooks

/** Which voice screen an entry point opens: the live conversation when it is switched on, else the classic Hi LISA overlay. */
object VoiceEntry {
    fun intent(ctx: Context, source: String): Intent =
        liveIntent(ctx, source) ?: HiLisaActivity.intent(ctx, source)

    /** Null when "Conversation mode" is off or the live screen is not wired. */
    internal fun liveIntent(ctx: Context, source: String): Intent? {
        if (!ServicesHost.isReady || !ServicesHost.deps.session.prefs.value.liveConversation) return null
        return VoiceHooks.liveIntent?.invoke(ctx, source)
    }
}
