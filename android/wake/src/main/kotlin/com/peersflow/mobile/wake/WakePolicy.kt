package com.peersflow.mobile.wake

import com.peersflow.mobile.wire.WakeStatus

/** Everything that decides whether the phone may listen for "Hi Lisa" right now. */
data class WakeInputs(
    /** The user's switch (`wakeWord`), and whether this phone belongs to a Mac at all. */
    val enabled: Boolean,
    val paired: Boolean,
    val micGranted: Boolean,
    /** Peers Flow is the phone's assistant app. Without that Android does not let a heard phrase open the screen. */
    val assistant: Boolean,
    /** `wakeOnBattery`: the user agreed to listening on battery. */
    val onBattery: Boolean,
    val plugged: Boolean,
    val headset: Boolean,
    val inConversation: Boolean = false,
    val inCall: Boolean = false,
    /** Something else records: another app, or the classic Hi LISA screen. */
    val micBusy: Boolean = false,
    /** The phrase was just heard and the voice screen is opening. */
    val handingOver: Boolean = false,
)

object WakePolicy {
    /** [WakeStatus.LISTENING] is the only answer that opens the microphone. */
    fun decide(i: WakeInputs): WakeStatus = when {
        !i.enabled || !i.paired -> WakeStatus.OFF
        !i.micGranted -> WakeStatus.NEEDS_MIC
        !i.assistant -> WakeStatus.NEEDS_ASSISTANT
        !(i.plugged || i.headset || i.onBattery) -> WakeStatus.WAITING_FOR_POWER
        i.inConversation || i.inCall || i.micBusy || i.handingOver -> WakeStatus.PAUSED
        else -> WakeStatus.LISTENING
    }

    /** The service stays while the answer can change by itself (charger, end of a call); otherwise it goes away. */
    fun needsService(status: WakeStatus): Boolean = when (status) {
        WakeStatus.LISTENING, WakeStatus.WAITING_FOR_POWER, WakeStatus.PAUSED -> true
        WakeStatus.OFF, WakeStatus.NEEDS_MIC, WakeStatus.NEEDS_ASSISTANT -> false
    }

    /** What to tell the user: never "listening" while the microphone is not really open, never less while it is. */
    fun shown(decided: WakeStatus, micOpen: Boolean): WakeStatus = when {
        micOpen -> WakeStatus.LISTENING
        decided == WakeStatus.LISTENING -> WakeStatus.PAUSED
        else -> decided
    }
}
