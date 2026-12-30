package com.peersflow.mobile.voice.live

import com.peersflow.mobile.wire.AudioLevels
import com.peersflow.mobile.wire.TransportState
import org.junit.Assert.assertEquals
import org.junit.Test

class TransportRulesTest {
    private val failed = TransportState.Failed("ice_failed")

    @Test fun closedIsFinal() {
        assertEquals(TransportState.Closed, TransportRules.next(TransportState.Closed, TransportState.Connected))
        assertEquals(TransportState.Closed, TransportRules.next(TransportState.Closed, failed))
    }

    @Test fun firstFailureStaysUntilClosed() {
        assertEquals(failed, TransportRules.next(failed, TransportState.Connected))
        assertEquals(failed, TransportRules.next(failed, TransportState.Failed("connection_failed")))
        assertEquals(TransportState.Closed, TransportRules.next(failed, TransportState.Closed))
    }

    @Test fun connectedCanFailButNotGoBack() {
        assertEquals(TransportState.Connected, TransportRules.next(TransportState.Connected, TransportState.Connecting))
        assertEquals(failed, TransportRules.next(TransportState.Connected, failed))
    }

    @Test fun eventTypeNeverLeaksContent() {
        assertEquals("session.started", TransportRules.eventType("""{"type":"session.started","session":{"id":"x"}}"""))
        assertEquals("other", TransportRules.eventType("""{"type":"Call me at 555 123"}"""))
        assertEquals("unparsed", TransportRules.eventType("""{"delta":"secret words"}"""))
        assertEquals("unparsed", TransportRules.eventType("secret words"))
        assertEquals("unparsed", TransportRules.eventType("[1]"))
        assertEquals("unparsed", TransportRules.eventType("""{"type":{"a":1}}"""))
    }

    @Test fun levelsComeFromTheRightStats() {
        val stats = listOf(
            "media-source" to mapOf<String, Any?>("kind" to "audio", "audioLevel" to 0.25),
            "inbound-rtp" to mapOf<String, Any?>("kind" to "audio", "audioLevel" to 0.5),
            "outbound-rtp" to mapOf<String, Any?>("kind" to "audio", "audioLevel" to 0.9),
            "media-source" to mapOf<String, Any?>("kind" to "video"),
        )
        assertEquals(AudioLevels(0.25f, 0.5f), TransportRules.levels(stats, muted = false))
        assertEquals(AudioLevels(0f, 0.5f), TransportRules.levels(stats, muted = true))
        assertEquals(AudioLevels(0.25f, 1f), TransportRules.levels(stats, muted = false, volume = 0.01f))
    }

    @Test fun levelsStayInRange() {
        val stats = listOf(
            "media-source" to mapOf<String, Any?>("kind" to "audio", "audioLevel" to 1.7),
            "inbound-rtp" to mapOf<String, Any?>("kind" to "audio", "audioLevel" to Double.NaN),
        )
        assertEquals(AudioLevels(1f, 0f), TransportRules.levels(stats, muted = false))
        assertEquals(AudioLevels(), TransportRules.levels(emptyList(), muted = false))
    }

    @Test fun pathIsTheSelectedPairWithTheBytesOfAllPairs() {
        val stats = mapOf<String, Pair<String, Map<String, Any?>>>(
            "T1" to ("transport" to mapOf("selectedCandidatePairId" to "P2")),
            "P1" to ("candidate-pair" to mapOf("bytesReceived" to java.math.BigInteger("9"))),
            "P2" to ("candidate-pair" to mapOf("bytesReceived" to java.math.BigInteger("1234"))),
        )
        assertEquals("P2" to 1243L, TransportRules.path(stats))
        assertEquals(null, TransportRules.path(stats - "T1"))
    }

    @Test fun sdpAlwaysEndsWithALineBreak() {
        assertEquals("v=0\r\n", TransportRules.normaliseSdp("v=0"))
        assertEquals("v=0\r\n", TransportRules.normaliseSdp("v=0\r\n"))
    }

    @Test fun candidatesAreCounted() =
        assertEquals(2, TransportRules.candidateCount("v=0\r\na=candidate:1 1 udp\r\na=candidate:2 1 tcp\r\na=end-of-candidates\r\n"))
}
