package com.peersflow.mobile.ui.main

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/** A message is written in one place only. A screen with its own text field is how the new chat lost its camera. */
class OneComposerTest {
    @Test fun noOtherScreenHasItsOwnMessageField() {
        val root = generateSequence(File("").absoluteFile) { it.parentFile }.first { File(it, "settings.gradle.kts").exists() }
        val fields = root.listFiles()!!.map { File(it, "src/main/kotlin") }.filter { it.isDirectory }
            .flatMap { dir -> dir.walk().filter { it.extension == "kt" && Regex("""\bTextField\(|[a-z]TextField\(""").containsMatchIn(it.readText()) } }
            .map { it.name }.sorted()
        // Pairing and settings hold an address, a code and a word list, not messages.
        assertEquals(listOf("Composer.kt", "PairingScreen.kt", "SettingsScreen.kt"), fields)
        val composer = File(root, "ui-main/src/main/kotlin/com/peersflow/mobile/ui/main/Composer.kt").readText()
        assertTrue("no switch to hide the photo buttons", "showPhoto" !in composer)
    }

    @Test fun longDictationShowsItsNewestWords() {
        assertEquals("short", lastWords(" short "))
        val long = lastWords((1..100).joinToString(" ") { "word$it" })
        assertTrue(long.startsWith("…word") && long.endsWith("word100") && long.length <= 121)
    }

    @Test fun aTapIsToldFromAHoldByTheTouchNotByTheClock() {
        assertEquals(false, isHold(1_000, 1_120))
        assertEquals(true, isHold(1_000, 1_400))
    }

    @Test fun aLateEchoOfTypingIsNotTakenForANewText() {
        val t = TypedText("")
        listOf("a", "ab", "abc").forEach { assertTrue(t.report(it)) }
        assertEquals(false, t.report("abc"))
        assertEquals(false, t.setFromOutside("a"))      // old news: the field is already at "abc"
        assertEquals(false, t.setFromOutside("abc"))
        assertEquals(true, t.setFromOutside("abc dictated"))
        assertTrue(t.report("abc dictated!"))
        assertEquals(false, t.setFromOutside("abc dictated!"))
        assertEquals(true, t.setFromOutside(""))        // sent
    }
}
