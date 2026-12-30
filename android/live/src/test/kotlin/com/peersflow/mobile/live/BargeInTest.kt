package com.peersflow.mobile.live

import com.peersflow.mobile.wire.AudioLevels
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class BargeInTest {
    private val quiet = 0.003f       // about -50 dBFS
    private val voice = 0.2f

    /** One call: plays samples and notes when her voice went off and came back. */
    private class Call {
        val b = BargeIn()
        var now = 0L
        val changes = mutableListOf<Pair<Long, Boolean>>()
        fun play(ms: Int, mic: Float, lisa: Float): Call {
            repeat(ms / BargeIn.SAMPLE_MS.toInt()) {
                val before = b.cut
                if (b.hear(AudioLevels(mic, lisa), now) != before) changes += now to b.cut
                now += BargeIn.SAMPLE_MS
            }
            return this
        }
    }
    private fun speaking() = Call().play(3_000, quiet, voice)

    @Test fun `she is silent a tenth of a second after the user begins`() {
        val c = speaking().play(1_000, voice, voice)
        assertEquals(listOf(3_000L + BargeIn.ONSET_MS to true), c.changes)
    }

    @Test fun `after stop the tail of the old answer is never heard`() {
        val c = speaking().play(300, voice, voice)
        c.b.words("Stop.")
        c.play(3_000, quiet, voice)                       // the service needs three seconds to stop
        assertTrue(c.b.cut)
        c.play(500, quiet, 0f).play(1_000, quiet, voice)
        assertTrue("a pause between two sentences does not bring her back", c.b.cut)
        c.play(1_100, quiet, 0f)
        assertFalse("she may speak again once she has really stopped", c.b.cut)
    }

    @Test fun `after other words her next sentence is heard, only the interrupted one is lost`() {
        val c = speaking().play(1_000, voice, voice)
        c.b.words("A co z kablem?")
        c.play(1_000, quiet, voice)
        assertTrue(c.b.cut)
        c.play(300, quiet, 0f)
        assertFalse(c.b.cut)
    }

    @Test fun `mhm does not take her voice away for longer than a moment`() {
        val c = speaking().play(300, voice, voice)
        c.b.words("Mhm")
        c.play(1_500, quiet, voice)
        assertFalse(c.b.cut)
        assertTrue(c.changes[1].first - c.changes[0].first <= 1_000)
    }

    @Test fun `she cannot start while the user is speaking, nor in a short pause`() {
        val c = Call().play(1_000, quiet, 0f).play(1_000, voice, 0f)
        c.b.words("Druga kwestia jest taka, że")
        c.play(600, quiet, voice).play(1_000, voice, voice)
        assertEquals(listOf(true), c.changes.map { it.second })
    }

    @Test fun `her own echo does not silence her`() {
        assertEquals(emptyList<Any>(), Call().play(1_000, quiet, 0f).play(10_000, voice / 12, voice).changes)
    }

    @Test fun `a strong echo silences her a few times at most`() {
        val c = Call().play(1_000, quiet, 0f)
        repeat(600) { c.play(50, if (c.b.cut || it % 10 > 7) quiet else voice / 6, voice) }      // no echo while she is off
        assertTrue("${c.changes}", c.changes.count { it.second } <= 3)
        assertFalse(c.b.cut)
    }

    @Test fun `steady noise and a bang are not speech`() {
        assertEquals(emptyList<Any>(), Call().play(10_000, 0.1f, voice).changes)
        assertEquals(emptyList<Any>(), speaking().play(50, 1f, voice).play(1_000, quiet, voice).changes)
    }

    @Test fun `a muted microphone never silences her`() = assertEquals(emptyList<Any>(), Call().play(5_000, 0f, voice).changes)

    @Test fun `speech after exact silence counts, also after a long one`() {
        val c = Call().play(200, quiet, voice).play(10_000, 0f, voice).play(400, voice, voice)
        assertEquals(listOf(true), c.changes.map { it.second })
    }
}
