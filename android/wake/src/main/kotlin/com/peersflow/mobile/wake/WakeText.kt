package com.peersflow.mobile.wake

import com.peersflow.mobile.wire.WakeStatus

/** Words for each status, shared by the tile and the notification. */
internal object WakeText {
    /** Tile name. It carries the state itself: some phones (Samsung) show no second line on a tile. */
    fun label(status: WakeStatus): Int = when (status) {
        WakeStatus.LISTENING -> R.string.wake_label_listening
        WakeStatus.OFF -> R.string.wake_label_off
        WakeStatus.WAITING_FOR_POWER -> R.string.wake_label_waiting
        WakeStatus.PAUSED -> R.string.wake_label_paused
        WakeStatus.NEEDS_MIC, WakeStatus.NEEDS_ASSISTANT -> R.string.wake_label_setup
    }

    /** Second line of the tile. */
    fun short(status: WakeStatus): Int = when (status) {
        WakeStatus.LISTENING -> R.string.wake_short_listening
        WakeStatus.OFF -> R.string.wake_short_off
        WakeStatus.WAITING_FOR_POWER -> R.string.wake_short_waiting
        WakeStatus.PAUSED -> R.string.wake_short_paused
        WakeStatus.NEEDS_MIC -> R.string.wake_short_needs_mic
        WakeStatus.NEEDS_ASSISTANT -> R.string.wake_short_needs_assistant
    }

    fun detail(status: WakeStatus): Int = when (status) {
        WakeStatus.LISTENING -> R.string.wake_detail_listening
        WakeStatus.OFF -> R.string.wake_detail_off
        WakeStatus.WAITING_FOR_POWER -> R.string.wake_detail_waiting
        WakeStatus.PAUSED -> R.string.wake_detail_paused
        WakeStatus.NEEDS_MIC -> R.string.wake_detail_needs_mic
        WakeStatus.NEEDS_ASSISTANT -> R.string.wake_detail_needs_assistant
    }
}
