package com.peersflow.mobile.glue

import android.app.Activity
import android.app.role.RoleManager
import android.content.Context
import android.content.ContextWrapper
import android.content.Intent
import android.provider.Settings
import android.util.Log

fun Context.findActivity(): Activity? {
    var c: Context? = this
    while (c is ContextWrapper) {
        if (c is Activity) return c
        c = c.baseContext
    }
    return null
}

/**
 * Opens the page where the assistant app is chosen. Android lets no app ask for this role with a question of its own:
 * a role request closes at once without showing anything.
 */
fun requestAssistantRole(ctx: Context) {
    val activity = ctx.findActivity()
    for (action in listOf(Settings.ACTION_VOICE_INPUT_SETTINGS, Settings.ACTION_MANAGE_DEFAULT_APPS_SETTINGS)) {
        val i = Intent(action)
        if (activity == null) i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        try {
            (activity ?: ctx).startActivity(i)
            return
        } catch (e: RuntimeException) {
            Log.w("PeersFlow", "$action not available (${e.javaClass.simpleName})")
        }
    }
}

fun isAssistantRoleHeld(ctx: Context): Boolean {
    val rm = ctx.getSystemService(RoleManager::class.java) ?: return false
    return runCatching { rm.isRoleAvailable(RoleManager.ROLE_ASSISTANT) && rm.isRoleHeld(RoleManager.ROLE_ASSISTANT) }
        .getOrDefault(false)
}
