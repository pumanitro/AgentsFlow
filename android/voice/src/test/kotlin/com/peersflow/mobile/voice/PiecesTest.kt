package com.peersflow.mobile.voice

import android.speech.SpeechRecognizer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** The phone's own recogniser ends at every pause; one recording is made of many such pieces. */
class PiecesTest {
    @Test fun piecesAreJoinedAndALostFinalKeepsTheLastGuess() {
        val p = Pieces()
        p.open("hello")
        p.close("hello there")
        p.open("second pa")
        assertEquals("hello there second pa", p.text())
        p.close(null)
        p.close("")
        assertEquals("hello there second pa", p.text())
    }

    @Test fun silenceNeverEndsItButAnErrorInALoopDoes() {
        val p = Pieces()
        repeat(200) { assertTrue(p.goOn(SpeechRecognizer.ERROR_NO_MATCH, 5_000)) }
        assertFalse(p.goOn(SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS, 5_000))
        assertFalse((1..10).all { p.goOn(SpeechRecognizer.ERROR_CLIENT, 50) })
    }
}
