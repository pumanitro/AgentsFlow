package com.peersflow.mobile.ui.main

import com.peersflow.mobile.wire.MachineInfo
import com.peersflow.mobile.wire.MachineTypes
import com.peersflow.mobile.wire.WireJson
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

class MachineMessagesTest {
    /** The same file the Mac's tests read, so the two classifiers cannot drift apart. */
    private fun fixture(): List<JsonObject> {
        val name = "electron/mobile/fixtures/machine-messages.json"
        val file = generateSequence(File("").absoluteFile) { it.parentFile }.map { File(it, name) }.first { it.exists() }
        return WireJson.parseToJsonElement(file.readText()).jsonArray.map { it.jsonObject }
    }

    private fun JsonObject.str(key: String) = getValue(key).jsonPrimitive.content

    private fun expected(e: JsonObject): Classified = when (e.str("kind")) {
        "human" -> Classified.Human(e.str("text"))
        "drop" -> Classified.Drop
        else -> Classified.Machine(e.getValue("items").jsonArray.map { WireJson.decodeFromJsonElement(MachineInfo.serializer(), it) })
    }

    @Test fun answersEveryFixtureCase() {
        val cases = fixture().filter { "meta" !in it }
        assertTrue("only ${cases.size} cases found", cases.size >= 28)
        for (c in cases) {
            assertEquals(c.str("name"), expected(c.getValue("expect").jsonObject), MachineMessages.classify(c.str("input")))
        }
    }

    @Test fun threeBlocksInOneTurnGiveThreeLines() {
        val raw = "Another Claude session sent a message:\n" + (1..3).joinToString("\n\n") {
            "<teammate-message teammate_id=\"a$it\" color=\"red\">\nStep $it is done.\n</teammate-message>"
        }
        val c = MachineMessages.classify(raw) as Classified.Machine
        assertEquals(listOf("a1", "a2", "a3"), c.items.map { it.from })
        assertEquals(listOf("Step 1 is done.", "Step 2 is done.", "Step 3 is done."), c.items.map { it.summary })
    }

    @Test fun plainUserTextIsUntouched() {
        val text = "Is a < b here?\n\n- **bold** stays\n- `code` stays"
        assertEquals(Classified.Human(text), MachineMessages.classify(text))
    }

    @Test fun brokenJsonIsShownAsText() {
        val c = MachineMessages.classify("<agent-message from=\"x\">\n{\"type\":\"idle_notif\n</agent-message>") as Classified.Machine
        assertEquals("{\"type\":\"idle_notif", c.items.single().summary)
    }

    @Test fun longBodyIsCut() {
        val c = MachineMessages.classify("<agent-message from=\"x\">\n${"word ".repeat(3000)}\n</agent-message>") as Classified.Machine
        val body = c.items.single().body!!
        assertEquals(6000, body.length)
        assertTrue(body.endsWith("…"))
    }

    @Test fun entitiesAreDecodedBeforeTheCutAndNoEmojiIsSplit() {
        fun body(text: String) = (MachineMessages.classify("<agent-message from=\"x\">$text</agent-message>") as Classified.Machine).items.single().body
        assertEquals("x".repeat(5996) + "&yy…", body("x".repeat(5996) + "&amp;yyyyy"))
        assertEquals("x".repeat(5998) + "…", body("x".repeat(5998) + "\uD83D\uDE00yy"))
    }

    @Test fun commandOutputKeepsItsLines() {
        val out = MachineInfo(MachineTypes.COMMAND, summary = "! cat x", body = "a\n```\nb")
        assertEquals("````\na\n```\nb\n````", MachineMessages.bodyMarkdown(out))
        assertEquals("**a**", MachineMessages.bodyMarkdown(MachineInfo(MachineTypes.PEER, body = "**a**")))
    }

    @Test fun aTagInTheOpenedTextIsShownNotSwallowed() {
        fun md(body: String) = MachineMessages.bodyMarkdown(MachineInfo(MachineTypes.TEAMMATE, body = body))
        assertEquals("Use the \\<Button> tag, close it with \\</Button>", md("Use the <Button> tag, close it with </Button>"))
        assertEquals("`List<String>` and\n```\n<a>\n```", md("`List<String>` and\n```\n<a>\n```"))
        assertEquals("a < b, see <https://example.org/x>", md("a < b, see <https://example.org/x>"))
    }

    @Test fun knowsWhenTheBodyStartsWithTheSummary() {
        assertTrue(MachineMessages.bodyRepeatsSummary(MachineInfo(MachineTypes.PEER, summary = "All good here,…", body = "**All good** here, and more")))
        assertFalse(MachineMessages.bodyRepeatsSummary(MachineInfo(MachineTypes.PEER, summary = "Fix round 1 done", body = "The fix is in.")))
        assertFalse(MachineMessages.bodyRepeatsSummary(MachineInfo(MachineTypes.PEER, summary = "x")))
    }
}
