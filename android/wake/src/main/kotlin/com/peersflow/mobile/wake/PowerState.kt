package com.peersflow.mobile.wake

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.media.AudioDeviceCallback
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.os.BatteryManager
import android.os.Handler
import android.os.Looper
import androidx.core.content.ContextCompat

/** Charger and headset, read once ([plugged], [headset]) or watched ([start]). */
class PowerState(private val ctx: Context, private val onChange: () -> Unit) {

    private val audio = ctx.getSystemService(AudioManager::class.java)
    private val handler = Handler(Looper.getMainLooper())

    private val power = object : BroadcastReceiver() {
        override fun onReceive(c: Context, intent: Intent) {
            // The event itself says it. The stored battery state can still hold the old value at this moment,
            // and then the phone would go on listening on battery.
            val now = when (intent.action) {
                Intent.ACTION_POWER_CONNECTED -> true
                Intent.ACTION_POWER_DISCONNECTED -> false
                else -> pluggedIn(intent)
            }
            if (now != watched) {
                watched = now
                onChange()
            }
        }
    }

    private val devices = object : AudioDeviceCallback() {
        override fun onAudioDevicesAdded(added: Array<out AudioDeviceInfo>?) = onChange()
        override fun onAudioDevicesRemoved(removed: Array<out AudioDeviceInfo>?) = onChange()
    }

    fun start() {
        watched = plugged(ctx)
        ContextCompat.registerReceiver(
            ctx, power,
            IntentFilter(Intent.ACTION_POWER_CONNECTED).apply {
                addAction(Intent.ACTION_POWER_DISCONNECTED)
                addAction(Intent.ACTION_BATTERY_CHANGED)
            },
            ContextCompat.RECEIVER_NOT_EXPORTED,
        )
        audio?.registerAudioDeviceCallback(devices, handler)
    }

    fun stop() {
        runCatching { ctx.unregisterReceiver(power) }
        audio?.unregisterAudioDeviceCallback(devices)
        watched = null
    }

    companion object {
        /** Last value from the broadcasts while a [PowerState] is watching; null otherwise. */
        @Volatile private var watched: Boolean? = null

        /** "On the charger", also when the phone holds the battery at 80 % and draws nothing. */
        fun plugged(ctx: Context): Boolean = watched
            ?: ctx.registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED))?.let(::pluggedIn) ?: false

        fun headset(ctx: Context): Boolean {
            val outputs = ctx.getSystemService(AudioManager::class.java)?.getDevices(AudioManager.GET_DEVICES_OUTPUTS)
            return isHeadset(outputs.orEmpty().map { it.type }.toSet())
        }

        /**
         * A Bluetooth device counts only when it both plays music and takes calls. A smartwatch takes calls and is
         * connected all day; it must not make the phone listen on battery.
         */
        internal fun isHeadset(types: Set<Int>): Boolean =
            types.any { it in HEADSETS } ||
                (AudioDeviceInfo.TYPE_BLUETOOTH_A2DP in types && AudioDeviceInfo.TYPE_BLUETOOTH_SCO in types)

        private val HEADSETS = setOf(
            AudioDeviceInfo.TYPE_WIRED_HEADSET, AudioDeviceInfo.TYPE_WIRED_HEADPHONES, AudioDeviceInfo.TYPE_USB_HEADSET,
            AudioDeviceInfo.TYPE_BLE_HEADSET, AudioDeviceInfo.TYPE_HEARING_AID,
        )

        private fun pluggedIn(battery: Intent): Boolean = battery.getIntExtra(BatteryManager.EXTRA_PLUGGED, 0) != 0
    }
}
