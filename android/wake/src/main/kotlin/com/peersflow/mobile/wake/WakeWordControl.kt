package com.peersflow.mobile.wake

import android.Manifest
import android.app.role.RoleManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.media.AudioManager
import android.os.SystemClock
import android.util.Log
import androidx.core.content.ContextCompat
import com.peersflow.mobile.wire.VoiceHooks
import com.peersflow.mobile.wire.WakeStatus

/** The one place that reads the phone's state for [WakePolicy], and starts or stops [WakeWordService] to match. */
object WakeWordControl {
    private const val TAG = "PeersFlowWake"

    /** Longest time the voice screen gets to take the microphone after the phrase was heard. */
    internal const val HANDOVER_MS = 5_000L

    @Volatile private var handoverUntil = 0L

    /** Call after any change of the switches, permissions or the assistant role. Safe to call at any time. */
    fun sync(ctx: Context) {
        val app = ctx.applicationContext
        if (WakePolicy.needsService(decide(app))) {
            try {
                // Not startForegroundService: that one crashes the app when Android then refuses the microphone type.
                app.startService(Intent(app, WakeWordService::class.java))
            } catch (e: RuntimeException) { // refused from the background; the next sync tries again
                Log.w(TAG, "service start refused: ${e.javaClass.simpleName}")
            }
        } else {
            WakeHost.detector?.stop()
            app.stopService(Intent(app, WakeWordService::class.java))
        }
    }

    /** For Settings and the tile. LISTENING exactly while the microphone is open. */
    fun status(ctx: Context): WakeStatus {
        val app = ctx.applicationContext
        val decided = decide(app)
        // Asked while a screen of ours is visible, the best moment to start a service that Android refused earlier
        // or that was not needed until the microphone permission arrived.
        if (WakePolicy.needsService(decided) && !WakeWordService.alive) sync(app)
        return WakePolicy.shown(decided, WakeHost.detector?.running?.value == true)
    }

    internal fun decide(app: Context): WakeStatus = WakePolicy.decide(inputs(app))

    internal fun beginHandover() {
        handoverUntil = SystemClock.elapsedRealtime() + HANDOVER_MS
    }

    internal fun setEnabled(ctx: Context, on: Boolean) {
        val session = WakeHost.session ?: return
        session.updatePrefs { it.copy(wakeWord = on) }
        sync(ctx)
    }

    private fun inputs(app: Context): WakeInputs {
        val session = WakeHost.session
        val prefs = session?.prefs?.value
        val audio = app.getSystemService(AudioManager::class.java)
        return WakeInputs(
            enabled = prefs?.wakeWord == true && WakeHost.detector != null,
            paired = session?.session?.value != null,
            micGranted = ContextCompat.checkSelfPermission(app, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED,
            assistant = app.getSystemService(RoleManager::class.java)?.isRoleHeld(RoleManager.ROLE_ASSISTANT) == true,
            onBattery = prefs?.wakeOnBattery == true,
            plugged = PowerState.plugged(app),
            headset = PowerState.headset(app),
            inConversation = VoiceHooks.live?.active?.value == true,
            inCall = audio != null && audio.mode != AudioManager.MODE_NORMAL, // ringing, phone call or internet call
            micBusy = audio?.activeRecordingConfigurations.orEmpty().any {
                it.clientAudioSessionId != MicWakeAudioSource.lastSession && it.clientAudioSource != SOURCE_HOTWORD
            },
            handingOver = SystemClock.elapsedRealtime() < handoverUntil,
        )
    }

    /** MediaRecorder.AudioSource.HOTWORD (hidden): another assistant's always-on listener does not count as "in use". */
    private const val SOURCE_HOTWORD = 1999
}
