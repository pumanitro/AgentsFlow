package com.peersflow.mobile.services

import kotlinx.coroutines.flow.MutableStateFlow

/** Who has the floor in the classic flow, so the microphone never records LISA's own voice and sends it as a message. */
internal object VoiceTurn {
    /** The Hi LISA overlay records; conclusions wait. */
    val micOpen = MutableStateFlow(false)

    /** A conclusion is being read aloud; the microphone does not reopen by itself. */
    val speaking = MutableStateFlow(false)
}
