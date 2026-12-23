package com.peersflow.mobile.wake

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.media.AudioManager
import android.media.AudioRecordingConfiguration
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.VibrationAttributes
import android.os.VibrationEffect
import android.os.VibratorManager
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import com.peersflow.mobile.wire.VoiceHooks
import com.peersflow.mobile.wire.WakeStatus
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.drop
import kotlinx.coroutines.launch

/**
 * Lives while "Hi Lisa" is switched on and could listen. It opens the microphone only while [WakePolicy] says so and
 * closes it the moment that changes: charger pulled, call, conversation, another recorder, switch off.
 */
class WakeWordService : Service() {

    companion object {
        private const val TAG = "PeersFlowWake"
        private const val ACTION_OFF = "com.peersflow.mobile.wake.OFF"
        private const val CHANNEL = "wake_word"
        private const val NOTIFICATION_ID = 42

        /** Catches what Android sends no event for: a lost assistant role, a microphone that failed to open. */
        private const val RECHECK_MS = 30_000L

        @Volatile internal var alive = false
            private set
    }

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val handler = Handler(Looper.getMainLooper())
    private val power by lazy { PowerState(this) { refresh() } }
    private val audio by lazy { getSystemService(AudioManager::class.java) }
    private val onMode = AudioManager.OnModeChangedListener { refresh() }
    private val onRecording = object : AudioManager.AudioRecordingCallback() {
        override fun onRecordingConfigChanged(configs: MutableList<AudioRecordingConfiguration>?) = refresh()
    }
    private var watching = false
    private var shown: WakeStatus? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        val session = WakeHost.session
        val detector = WakeHost.detector
        if (session == null || detector == null || !goForeground()) {
            stopSelf()
            return
        }
        alive = true
        watching = true
        power.start()
        audio?.addOnModeChangedListener(mainExecutor, onMode)
        audio?.registerAudioRecordingCallback(onRecording, handler)
        scope.launch { session.prefs.drop(1).collect { refresh() } }
        scope.launch { session.session.drop(1).collect { refresh() } }
        VoiceHooks.live?.let { live -> scope.launch { live.active.drop(1).collect { refresh() } } }
        scope.launch { detector.running.collect { show() } }
        scope.launch { detector.detections.collect { heard() } }
        scope.launch {
            while (true) {
                delay(RECHECK_MS)
                refresh()
            }
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_OFF) WakeWordControl.setEnabled(this, false)
        refresh()
        return START_NOT_STICKY // Android binds the assistant again after a crash, and that calls WakeWordControl.sync
    }

    override fun onDestroy() {
        alive = false
        WakeHost.detector?.stop()
        if (watching) {
            power.stop()
            audio?.removeOnModeChangedListener(onMode)
            audio?.unregisterAudioRecordingCallback(onRecording)
        }
        scope.cancel()
        super.onDestroy()
    }

    /** Makes the microphone match the policy. Runs on the main thread, after every change. */
    private fun refresh() {
        if (!alive) return
        val detector = WakeHost.detector ?: return
        val status = WakeWordControl.decide(this)
        if (status == WakeStatus.LISTENING) detector.start() else detector.stop()
        if (WakePolicy.needsService(status)) show() else stopSelf()
    }

    private fun heard() {
        // A phrase that was still being decoded when the policy changed must not open anything.
        if (WakeWordControl.decide(this) != WakeStatus.LISTENING) return
        WakeWordControl.beginHandover()
        refresh() // lets go of the microphone before the voice screen asks for it
        buzz()
        open()
        scope.launch {
            delay(WakeWordControl.HANDOVER_MS + 100)
            refresh()
        }
    }

    private fun open() {
        if (VoiceHooks.showAssistant?.invoke("wake") == true) return
        val live = WakeHost.session?.prefs?.value?.liveConversation == true
        val intent = (if (live) VoiceHooks.liveIntent?.invoke(this, "wake") else null)
            ?: VoiceHooks.classicIntent?.invoke(this, "wake", null)
            ?: return
        try {
            startActivity(intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        } catch (e: RuntimeException) {
            Log.w(TAG, "voice screen refused: ${e.javaClass.simpleName}")
        }
    }

    private fun buzz() {
        val vibrator = getSystemService(VibratorManager::class.java)?.defaultVibrator ?: return
        val effect = VibrationEffect.createOneShot(60, VibrationEffect.DEFAULT_AMPLITUDE)
        runCatching {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                vibrator.vibrate(effect, VibrationAttributes.createForUsage(VibrationAttributes.USAGE_COMMUNICATION_REQUEST))
            } else {
                vibrator.vibrate(effect)
            }
        }
    }

    private fun goForeground(): Boolean = try {
        val status = WakeWordControl.decide(this)
        ServiceCompat.startForeground(
            this, NOTIFICATION_ID, notification(status), ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE,
        )
        true
    } catch (e: RuntimeException) { // SecurityException without the permission, IllegalStateException from the background
        Log.w(TAG, "microphone service refused: ${e.javaClass.simpleName}")
        false
    }

    private fun show() {
        val status = WakePolicy.shown(WakeWordControl.decide(this), WakeHost.detector?.running?.value == true)
        if (status == shown) return
        shown = status
        Log.i(TAG, "status $status")
        getSystemService(NotificationManager::class.java)?.notify(NOTIFICATION_ID, notification(status))
    }

    private fun notification(status: WakeStatus): Notification {
        getSystemService(NotificationManager::class.java)?.createNotificationChannel(
            NotificationChannel(CHANNEL, getString(R.string.wake_channel), NotificationManager.IMPORTANCE_LOW),
        )
        val listening = status == WakeStatus.LISTENING
        val off = PendingIntent.getService(
            this, 0, Intent(this, WakeWordService::class.java).setAction(ACTION_OFF), PendingIntent.FLAG_IMMUTABLE,
        )
        val app = packageManager.getLaunchIntentForPackage(packageName)
            ?.let { PendingIntent.getActivity(this, 1, it, PendingIntent.FLAG_IMMUTABLE) }
        return NotificationCompat.Builder(this, CHANNEL)
            .setSmallIcon(if (listening) R.drawable.wake_mic else R.drawable.wake_mic_off)
            .setContentTitle(getString(if (listening) R.string.wake_notification_listening else R.string.wake_notification_idle))
            .setContentText(getString(WakeText.detail(status)))
            .setContentIntent(app)
            .addAction(R.drawable.wake_mic_off, getString(R.string.wake_turn_off), off)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setOngoing(true)
            .setSilent(true)
            .build()
    }
}
