package com.peersflow.mobile.wake

import com.peersflow.mobile.wire.SessionStore
import com.peersflow.mobile.wire.WakeWordDetector

/**
 * What the components Android itself creates here (service, tile) and [WakeWordControl] need from `:app`: the prefs
 * (`wakeWord`, `wakeOnBattery`) and the detector. Set by AppGraph.init before any of them runs.
 */
object WakeHost {
    @Volatile var session: SessionStore? = null
        private set
    @Volatile var detector: WakeWordDetector? = null
        private set

    fun set(session: SessionStore, detector: WakeWordDetector) {
        this.session = session
        this.detector = detector
    }
}
