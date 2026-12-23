package com.peersflow.mobile.wire.fakes

import com.peersflow.mobile.wire.WakeHit
import com.peersflow.mobile.wire.WakeWordDetector
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow

/** [WakeWordDetector] without a microphone: [hit] reports a detection while running and is ignored otherwise. */
class FakeWakeWordDetector : WakeWordDetector {
    override val detections = MutableSharedFlow<WakeHit>(extraBufferCapacity = 16)
    override val running = MutableStateFlow(false)
    var starts = 0
        private set
    var stops = 0
        private set

    override fun start() {
        starts++
        running.value = true
    }

    override fun stop() {
        stops++
        running.value = false
    }

    fun hit(keyword: String = "HI_LISA", atMs: Long = 0L): Boolean =
        running.value && detections.tryEmit(WakeHit(keyword, atMs))
}
