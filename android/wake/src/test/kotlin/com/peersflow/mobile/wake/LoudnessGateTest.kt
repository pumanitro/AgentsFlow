package com.peersflow.mobile.wake

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class LoudnessGateTest {
    /** A square wave: its RMS is its height. */
    private fun frame(height: Int) = ShortArray(1600) { (if (it % 2 == 0) height else -height).toShort() }

    @Test fun silenceIsNeverDecoded() {
        val gate = LoudnessGate()
        assertEquals(0, (1..600).sumOf { gate.accept(frame(40)).size })
    }

    @Test fun theStartOfThePhraseIsKept() {
        val gate = LoudnessGate()
        repeat(50) { gate.accept(frame(40)) }
        assertEquals(LoudnessGate.PREROLL_FRAMES + 1, gate.accept(frame(1000)).size)
        assertEquals(1, gate.accept(frame(1000)).size)
    }

    @Test fun staysOpenThroughAPauseThenCloses() {
        val gate = LoudnessGate()
        gate.accept(frame(1000))
        val after = (1..30).count { gate.accept(frame(40)).isNotEmpty() }
        assertEquals(LoudnessGate.HANG_FRAMES - 1, after)
    }

    @Test fun quietSpeechIsLiftedAndLoudSpeechIsNot() {
        val quiet = LoudnessGate().accept(frame(500)).single()
        assertEquals(2500 / 32768f, quiet[0], 0.001f)
        val loud = LoudnessGate().accept(frame(20000)).single()
        assertEquals(20000 / 32768f, loud[0], 0.001f)
    }

    @Test fun theLiftIsLimited() {
        val faint = LoudnessGate().accept(frame(100)).single()
        assertEquals(100 * LoudnessGate.MAX_GAIN / 32768f, faint[0], 0.001f)
        assertTrue(faint.all { it in -1f..1f })
    }
}
