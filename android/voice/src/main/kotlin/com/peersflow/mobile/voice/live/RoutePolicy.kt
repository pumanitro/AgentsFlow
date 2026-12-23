package com.peersflow.mobile.voice.live

import android.media.AudioDeviceInfo
import com.peersflow.mobile.wire.AudioRoute

/** One output the system offers for a conversation. [type] is an `AudioDeviceInfo.TYPE_*` value. */
data class RouteDevice(val id: Int, val type: Int, val name: String = "")

/** Which output a live conversation uses: Bluetooth headset, then wired, then loudspeaker. The earpiece is never picked. */
object RoutePolicy {
    /** Usable devices, best first. Empty means "leave the system's choice alone". */
    fun ranked(devices: List<RouteDevice>): List<RouteDevice> = devices
        .filter { rank(it) != null }
        .sortedBy { rank(it) }

    fun routeOf(type: Int): AudioRoute? = when (type) {
        AudioDeviceInfo.TYPE_BLUETOOTH_SCO,
        AudioDeviceInfo.TYPE_BLE_HEADSET,
        AudioDeviceInfo.TYPE_HEARING_AID,
        -> AudioRoute.BLUETOOTH
        AudioDeviceInfo.TYPE_WIRED_HEADSET,
        AudioDeviceInfo.TYPE_WIRED_HEADPHONES,
        AudioDeviceInfo.TYPE_USB_HEADSET,
        -> AudioRoute.WIRED
        AudioDeviceInfo.TYPE_BUILTIN_SPEAKER -> AudioRoute.SPEAKER
        AudioDeviceInfo.TYPE_BUILTIN_EARPIECE -> AudioRoute.EARPIECE
        else -> null
    }

    private fun rank(device: RouteDevice): Int? = when (routeOf(device.type)) {
        // A paired smartwatch is offered as a call device exactly like a headset; only its name gives it away.
        AudioRoute.BLUETOOTH -> if (device.name.contains("watch", ignoreCase = true)) null else 0
        AudioRoute.WIRED -> 1
        AudioRoute.SPEAKER -> 2
        AudioRoute.EARPIECE, null -> null
    }
}
