package com.peersflow.mobile.ui.aux

import com.peersflow.mobile.wire.AppRelease
import org.junit.Assert.assertEquals
import org.junit.Test

class UpdateStateTest {
    private fun build(code: Int, available: Boolean = true) = AppRelease(available = available, versionCode = code, versionName = "0.4.0")

    @Test fun onlyANewerBuildIsOffered() {
        assertEquals(UpdateState.READY, updateState(build(12), 11))
        assertEquals(UpdateState.UP_TO_DATE, updateState(build(11), 11))
        assertEquals(UpdateState.UP_TO_DATE, updateState(build(10), 11))
    }

    @Test fun nothingIsClaimedBeforeTheMacAnswersOrWithoutABuild() {
        assertEquals(UpdateState.UNKNOWN, updateState(null, 11))
        assertEquals(UpdateState.UNKNOWN, updateState(build(12, available = false), 11))
    }
}
