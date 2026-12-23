package com.peersflow.mobile.voice.live

import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.currentTime
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.webrtc.PeerConnection.IceConnectionState
import org.webrtc.PeerConnection.PeerConnectionState

@OptIn(ExperimentalCoroutinesApi::class)
class LinkWatchTest {
    private val lost = mutableListOf<String>()
    private var ups = 0
    private val grace = LinkWatch.LINK_GRACE_MS

    private fun TestScope.watch(): LinkWatch = LinkWatch(this, {}, { ups++ }, { lost += it })

    private fun TestScope.liveCall(): LinkWatch = watch().apply {
        onIce(IceConnectionState.CHECKING)
        onIce(IceConnectionState.CONNECTED)
        onConnection(PeerConnectionState.CONNECTED)
        onIce(IceConnectionState.COMPLETED)
    }

    private fun TestScope.pass(ms: Long) {
        advanceTimeBy(ms)
        runCurrent()
    }

    @Test fun firstConnectFailureIsImmediate() = runTest {
        watch().onIce(IceConnectionState.FAILED)
        assertEquals(listOf("ice_failed"), lost)
    }

    @Test fun failedHandshakeOnFirstConnectIsImmediate() = runTest {
        val watch = watch()
        watch.onIce(IceConnectionState.CONNECTED)
        watch.onConnection(PeerConnectionState.FAILED)
        assertEquals(1, ups)
        assertEquals(listOf("connection_failed"), lost)
    }

    @Test fun interruptionEndsTheCallExactlyAfterTheGrace() = runTest {
        liveCall().onIce(IceConnectionState.DISCONNECTED)
        pass(grace - 1)
        assertTrue(lost.isEmpty())
        pass(1)
        assertEquals(listOf("ice_failed"), lost)
    }

    @Test fun recoveryInTimeKeepsTheCall() = runTest {
        val watch = liveCall()
        watch.onIce(IceConnectionState.DISCONNECTED)
        pass(grace - 1)
        watch.onIce(IceConnectionState.CONNECTED)
        pass(grace * 3)
        assertTrue(lost.isEmpty())
    }

    @Test fun reportedFailureOfALiveCallCanStillRecover() = runTest {
        val watch = liveCall()
        watch.onIce(IceConnectionState.FAILED)
        watch.onConnection(PeerConnectionState.FAILED)
        pass(4_000)
        watch.onIce(IceConnectionState.CONNECTED)
        watch.onConnection(PeerConnectionState.CONNECTED)
        pass(grace * 3)
        assertTrue(lost.isEmpty())
    }

    @Test fun laterBadNewsDoesNotExtendTheWait() = runTest {
        val watch = liveCall()
        watch.onIce(IceConnectionState.DISCONNECTED)
        pass(6_000)
        watch.onIce(IceConnectionState.FAILED)
        watch.onConnection(PeerConnectionState.FAILED)
        watch.onIce(IceConnectionState.CHECKING)
        pass(grace - 6_000)
        assertEquals(listOf("ice_failed"), lost)
    }

    @Test fun iceAloneRecoveringIsNotEnough() = runTest {
        val watch = liveCall()
        watch.onConnection(PeerConnectionState.FAILED)
        watch.onIce(IceConnectionState.CONNECTED)
        pass(grace)
        assertEquals(listOf("connection_failed"), lost)
    }

    @Test fun eachInterruptionGetsItsOwnGrace() = runTest {
        val watch = liveCall()
        repeat(2) {
            watch.onIce(IceConnectionState.DISCONNECTED)
            pass(grace - 1)
            watch.onIce(IceConnectionState.CONNECTED)
            pass(1)
        }
        assertTrue(lost.isEmpty())
    }

    @Test fun newPathWithoutAnyAnswerEndsTheCall() = runTest {
        val watch = liveCall()
        watch.onTraffic("wifi", 100)
        watch.onTraffic("wifi", 200)
        watch.onTraffic("mobile", 200)
        pass(grace - 1)
        watch.onTraffic("mobile", 200)
        assertTrue(lost.isEmpty())
        pass(1)
        assertEquals(listOf("path_silent"), lost)
    }

    @Test fun newPathThatCarriesDataKeepsTheCall() = runTest {
        val watch = liveCall()
        watch.onTraffic("wifi", 100)
        watch.onTraffic("wifi", 200)
        watch.onTraffic("mobile", 200)
        pass(2_000)
        watch.onTraffic("mobile", 0) // the old path is dropped from the total
        watch.onTraffic("mobile", 50)
        pass(grace * 3)
        assertTrue(lost.isEmpty())
    }

    @Test fun silentServerIsNotMissedOnANewPath() = runTest {
        val watch = liveCall()
        watch.onTraffic("wifi", 0)
        watch.onTraffic("mobile", 0) // nothing was ever received
        watch.onTraffic("mobile", 10)
        repeat(LinkWatch.RECENT_REPORTS + 1) { watch.onTraffic("mobile", 10) }
        watch.onTraffic("wifi", 10) // silent for a while already
        pass(grace * 3)
        assertTrue(lost.isEmpty())
    }

    @Test fun silenceOnAnUnchangedPathIsFine() = runTest {
        val watch = liveCall()
        watch.onTraffic("wifi", 100)
        repeat(500) { watch.onTraffic("wifi", 100) }
        pass(grace * 3)
        assertTrue(lost.isEmpty())
    }

    @Test fun reportsInTheOtherOrderAreNotAnInterruption() = runTest {
        val watch = watch()
        watch.onConnection(PeerConnectionState.CONNECTED)
        pass(grace * 3)
        assertTrue(lost.isEmpty())
    }

    @Test fun gatheringEndsOnceTheListStopsGrowing() = runTest {
        val candidates = MutableStateFlow(0)
        launch {
            delay(50); candidates.value = 1
            delay(100); candidates.value = 2
        }
        assertTrue(awaitGathered(candidates))
        assertEquals(150 + GATHER_QUIET_MS, currentTime)
    }

    @Test fun gatheringIsCappedWithoutCandidates() = runTest {
        assertFalse(awaitGathered(MutableStateFlow(0)))
        assertEquals(GATHER_CAP_MS, currentTime)
    }
}
