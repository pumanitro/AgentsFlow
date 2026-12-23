package com.peersflow.mobile.voice.live

import android.media.AudioDeviceInfo
import com.peersflow.mobile.wire.AudioRoute
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class RoutePolicyTest {
    private val earpiece = RouteDevice(1, AudioDeviceInfo.TYPE_BUILTIN_EARPIECE)
    private val speaker = RouteDevice(2, AudioDeviceInfo.TYPE_BUILTIN_SPEAKER)
    private val wired = RouteDevice(3, AudioDeviceInfo.TYPE_WIRED_HEADSET)
    private val usb = RouteDevice(4, AudioDeviceInfo.TYPE_USB_HEADSET)
    private val sco = RouteDevice(5, AudioDeviceInfo.TYPE_BLUETOOTH_SCO, "Galaxy Buds3")
    private val ble = RouteDevice(6, AudioDeviceInfo.TYPE_BLE_HEADSET, "Galaxy Buds3")
    private val watch = RouteDevice(7, AudioDeviceInfo.TYPE_BLUETOOTH_SCO, "Galaxy Watch7 (AB12)")

    @Test fun bluetoothThenWiredThenSpeaker() =
        assertEquals(listOf(sco, wired, speaker), RoutePolicy.ranked(listOf(earpiece, speaker, wired, sco)))

    @Test fun wiredBeatsSpeaker() = assertEquals(usb, RoutePolicy.ranked(listOf(speaker, usb)).first())

    @Test fun bluetoothLeHeadsetCounts() = assertEquals(ble, RoutePolicy.ranked(listOf(wired, ble)).first())

    @Test fun plainPhoneUsesTheLoudspeaker() = assertEquals(listOf(speaker), RoutePolicy.ranked(listOf(earpiece, speaker)))

    @Test fun earpieceIsNeverPickedEvenAlone() = assertEquals(emptyList<RouteDevice>(), RoutePolicy.ranked(listOf(earpiece)))

    @Test fun watchIsNotAHeadset() = assertEquals(listOf(speaker), RoutePolicy.ranked(listOf(watch, speaker)))

    @Test fun unknownTypesAreIgnored() {
        assertEquals(emptyList<RouteDevice>(), RoutePolicy.ranked(listOf(RouteDevice(9, AudioDeviceInfo.TYPE_HDMI))))
        assertNull(RoutePolicy.routeOf(AudioDeviceInfo.TYPE_HDMI))
    }

    @Test fun routeNames() {
        assertEquals(AudioRoute.EARPIECE, RoutePolicy.routeOf(earpiece.type))
        assertEquals(AudioRoute.SPEAKER, RoutePolicy.routeOf(speaker.type))
        assertEquals(AudioRoute.WIRED, RoutePolicy.routeOf(wired.type))
        assertEquals(AudioRoute.BLUETOOTH, RoutePolicy.routeOf(sco.type))
    }
}
