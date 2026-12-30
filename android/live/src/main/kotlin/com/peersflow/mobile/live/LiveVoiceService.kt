package com.peersflow.mobile.live

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.PowerManager
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.lifecycle.LifecycleService
import androidx.lifecycle.lifecycleScope
import com.peersflow.mobile.wire.LivePhase
import com.peersflow.mobile.wire.LiveVoiceController
import com.peersflow.mobile.wire.VoiceHooks
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch

/** Keeps the microphone and the processor on while a conversation runs with the screen off or another app in front. */
class LiveVoiceService : LifecycleService() {

    companion object {
        private const val ACTION_END = "com.peersflow.mobile.live.END"
        private const val CHANNEL = "live_conversation"
        private const val NOTIFICATION_ID = 41

        /** Longer than any conversation the Mac allows; only a safety net. */
        private const val WAKE_LOCK_MS = 3 * 60 * 60 * 1000L

        fun intent(ctx: Context): Intent = Intent(ctx, LiveVoiceService::class.java)
    }

    private var wakeLock: PowerManager.WakeLock? = null

    override fun onCreate() {
        super.onCreate()
        val live = VoiceHooks.live
        if (!goForeground(live) || live == null) {
            stopSelf()
            return
        }
        wakeLock = getSystemService(PowerManager::class.java)
            ?.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "peersflow:live")
            ?.apply { setReferenceCounted(false); acquire(WAKE_LOCK_MS) }
        lifecycleScope.launch {
            live.active.first { !it }
            stopSelf()
        }
        lifecycleScope.launch {
            var before = live.ui.value
            live.ui.distinctUntilChanged { a, b -> a.phase == b.phase }.collect {
                // The service stops right after the end, and the sound that says so has to outlive it.
                if (before.phase == LivePhase.CONNECTING && it.phase.isTalking()) launch { LiveEarcons.ready() }
                else if (LiveView.isBreak(before, it)) launch(NonCancellable) { LiveEarcons.lost() }
                before = it
            }
        }
        lifecycleScope.launch {
            live.ui.map { statusText(it.phase, it.muted, it.reconnecting) }.distinctUntilChanged().collect {
                getSystemService(NotificationManager::class.java)?.notify(NOTIFICATION_ID, notification(it))
            }
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        super.onStartCommand(intent, flags, startId)
        if (intent?.action == ACTION_END) VoiceHooks.live?.end("notification")
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        wakeLock?.takeIf { it.isHeld }?.release()
        wakeLock = null
        super.onDestroy()
    }

    private fun goForeground(live: LiveVoiceController?): Boolean {
        val state = live?.ui?.value
        return try {
            ServiceCompat.startForeground(
                this, NOTIFICATION_ID, notification(statusText(state?.phase ?: LivePhase.CONNECTING, state?.muted == true, state?.reconnecting == true)),
                ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE,
            )
            true
        } catch (e: RuntimeException) { // SecurityException without the microphone permission, IllegalStateException from the background
            Log.w(LiveVoiceControllerImpl.TAG, "microphone service cannot run: ${e.javaClass.simpleName}")
            false
        }
    }

    private fun statusText(phase: LivePhase, muted: Boolean, reconnecting: Boolean): Int = when {
        reconnecting -> R.string.live_reconnecting
        phase == LivePhase.CONNECTING -> R.string.live_connecting
        muted -> R.string.live_notification_muted
        else -> R.string.live_notification_open
    }

    private fun notification(text: Int): Notification {
        getSystemService(NotificationManager::class.java)?.createNotificationChannel(
            NotificationChannel(CHANNEL, getString(R.string.live_channel), NotificationManager.IMPORTANCE_LOW),
        )
        val open = PendingIntent.getActivity(this, 0, LiveTalkActivity.intent(this, "notification"), PendingIntent.FLAG_IMMUTABLE)
        val end = PendingIntent.getService(this, 1, intent(this).setAction(ACTION_END), PendingIntent.FLAG_IMMUTABLE)
        return NotificationCompat.Builder(this, CHANNEL)
            .setSmallIcon(R.drawable.live_mic)
            .setContentTitle(getString(R.string.live_notification_title))
            .setContentText(getString(text))
            .setContentIntent(open)
            .addAction(R.drawable.live_end, getString(R.string.live_end), end)
            .setCategory(NotificationCompat.CATEGORY_CALL)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
            .setOngoing(true)
            .setSilent(true)
            .build()
    }
}
