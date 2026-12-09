package com.peersflow.mobile.ui.main

import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.input.TextFieldValue
import com.peersflow.mobile.wire.SkillSummary
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class SlashSkillsTest {
    private fun tv(t: String) = TextFieldValue(t, TextRange(t.length))

    @Test fun slashWordUnderCursorIsFound() {
        assertEquals(0 to "", slashToken(tv("/")))
        assertEquals(7 to "pla", slashToken(tv("kup to /pla")))
        assertNull(slashToken(tv("kup to")))
        assertNull(slashToken(tv("a/b")))
    }

    @Test fun prefixMatchesComeFirst() {
        val s = listOf(SkillSummary("transcribe", "/transcribe", "speech to text"), SkillSummary("plan", "/plan", ""), SkillSummary("deploy", "/deploy", "ship the plan"))
        assertEquals(listOf("/plan", "/deploy"), matchSkills(s, "pla").map { it.invocation })
    }
}
