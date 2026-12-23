package com.peersflow.mobile.wake

import android.media.AudioDeviceInfo
import com.peersflow.mobile.wire.WakeStatus
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class WakePolicyTest {
    /** Switched on, allowed, on the charger, nothing else going on. */
    private val ready = WakeInputs(
        enabled = true, paired = true, micGranted = true, assistant = true, onBattery = false, plugged = true, headset = false,
    )

    private fun check(expected: WakeStatus, inputs: WakeInputs) = assertEquals(expected, WakePolicy.decide(inputs))

    @Test fun listensOnTheCharger() = check(WakeStatus.LISTENING, ready)

    @Test fun listensOnBatteryWithAHeadset() = check(WakeStatus.LISTENING, ready.copy(plugged = false, headset = true))

    @Test fun neverListensOnBatteryByDefault() = check(WakeStatus.WAITING_FOR_POWER, ready.copy(plugged = false))

    @Test fun listensOnBatteryAfterOptIn() = check(WakeStatus.LISTENING, ready.copy(plugged = false, onBattery = true))

    @Test fun theSwitchBeatsEverything() {
        check(WakeStatus.OFF, ready.copy(enabled = false, onBattery = true, headset = true))
        check(WakeStatus.OFF, ready.copy(enabled = false, micGranted = false))
    }

    @Test fun offUntilPaired() = check(WakeStatus.OFF, ready.copy(paired = false))

    @Test fun namesWhatIsMissing() {
        check(WakeStatus.NEEDS_MIC, ready.copy(micGranted = false))
        check(WakeStatus.NEEDS_ASSISTANT, ready.copy(assistant = false))
        check(WakeStatus.NEEDS_MIC, ready.copy(micGranted = false, assistant = false))
    }

    @Test fun pausesWhileSomebodyElseHasTheMicrophone() {
        check(WakeStatus.PAUSED, ready.copy(inConversation = true))
        check(WakeStatus.PAUSED, ready.copy(inCall = true))
        check(WakeStatus.PAUSED, ready.copy(micBusy = true))
        check(WakeStatus.PAUSED, ready.copy(handingOver = true))
    }

    /** All 2048 combinations: the microphone opens only when every condition of the policy holds. */
    @Test fun listeningImpliesEveryCondition() {
        for (bits in 0 until (1 shl 11)) {
            fun b(n: Int) = bits shr n and 1 == 1
            val i = WakeInputs(b(0), b(1), b(2), b(3), b(4), b(5), b(6), b(7), b(8), b(9), b(10))
            val allowed = i.enabled && i.paired && i.micGranted && i.assistant && (i.plugged || i.headset || i.onBattery) &&
                !i.inConversation && !i.inCall && !i.micBusy && !i.handingOver
            assertEquals("$i", allowed, WakePolicy.decide(i) == WakeStatus.LISTENING)
        }
    }

    @Test fun serviceStaysOnlyWhileTheAnswerCanChangeByItself() {
        val stays = WakeStatus.entries.filter(WakePolicy::needsService).toSet()
        assertEquals(setOf(WakeStatus.LISTENING, WakeStatus.WAITING_FOR_POWER, WakeStatus.PAUSED), stays)
    }

    @Test fun showsListeningExactlyWhileTheMicrophoneIsOpen() {
        for (decided in WakeStatus.entries) {
            assertEquals(WakeStatus.LISTENING, WakePolicy.shown(decided, micOpen = true))
            assertFalse(WakePolicy.shown(decided, micOpen = false) == WakeStatus.LISTENING)
        }
    }

    @Test fun aWatchOrASpeakerIsNotAHeadset() {
        val phone = setOf(AudioDeviceInfo.TYPE_BUILTIN_SPEAKER, AudioDeviceInfo.TYPE_BUILTIN_EARPIECE)
        assertFalse(PowerState.isHeadset(phone))
        assertFalse(PowerState.isHeadset(phone + AudioDeviceInfo.TYPE_BLUETOOTH_SCO))
        assertFalse(PowerState.isHeadset(phone + AudioDeviceInfo.TYPE_BLUETOOTH_A2DP))
        assertTrue(PowerState.isHeadset(phone + AudioDeviceInfo.TYPE_BLUETOOTH_A2DP + AudioDeviceInfo.TYPE_BLUETOOTH_SCO))
        assertTrue(PowerState.isHeadset(phone + AudioDeviceInfo.TYPE_WIRED_HEADSET))
        assertTrue(PowerState.isHeadset(phone + AudioDeviceInfo.TYPE_BLE_HEADSET))
    }
}
