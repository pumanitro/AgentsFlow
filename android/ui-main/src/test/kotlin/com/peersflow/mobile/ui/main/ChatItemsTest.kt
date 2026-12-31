package com.peersflow.mobile.ui.main

import com.peersflow.mobile.wire.MachineInfo
import com.peersflow.mobile.wire.MachineTypes
import com.peersflow.mobile.wire.MessageEntry
import com.peersflow.mobile.wire.MessageKinds
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class ChatItemsTest {
    private val at = "2026-12-24T07:31:53Z"
    private fun e(id: String, kind: String, text: String = "", machine: MachineInfo? = null, truncated: Boolean = false) =
        MessageEntry(id, kind, at, text, machine = machine, truncated = truncated)
    private fun machine(id: String, summary: String = "s $id") =
        e(id, MessageKinds.MACHINE, machine = MachineInfo(MachineTypes.TEAMMATE, "wp-1", summary))
    private fun groups(items: List<ChatItem>) = items.filterIsInstance<ChatItem.MachineGroup>()

    /** The shape on the owner's screenshot, as an older Mac build sends it. */
    private val raw = "Another Claude session sent a message:\n<teammate-message teammate_id=\"wp-26\" color=\"red\">\n" +
        "{\"type\":\"idle_notification\",\"from\":\"wp-26\",\"idleReason\":\"available\",\"result\":\"Ready to install.\\n\\n- **Patch:** done\"}\n" +
        "</teammate-message>\n\nThis came from another Claude session — not typed by your user."

    @Test fun rawAgentReportBecomesAGroupNotAMessage() {
        val g = chatItems(listOf(e("u1", MessageKinds.USER, raw))).single() as ChatItem.MachineGroup
        assertEquals("mg_u1", g.key)
        assertEquals(
            MachineLine("u1", MachineInfo(MachineTypes.IDLE, "wp-26", "Ready to install.", "Ready to install.\n\n- **Patch:** done"), at),
            g.lines.single(),
        )
    }

    @Test fun severalReportsInOneEntryGetTheirOwnIds() {
        val two = "Another Claude session sent a message:\n<agent-message from=\"a\">one</agent-message>\n<agent-message from=\"b\">two</agent-message>"
        assertEquals(listOf("u1", "u1.1"), groups(chatItems(listOf(e("u1", MessageKinds.USER, two)))).single().lines.map { it.id })
    }

    @Test fun neighboursJoin() {
        val g = groups(chatItems(listOf(machine("a"), e("b", MessageKinds.USER, raw)))).single()
        assertEquals("mg_a", g.key)
        assertEquals(listOf("a", "b"), g.lines.map { it.id })
    }

    @Test fun anAnswerBetweenThemSplits() {
        val items = chatItems(listOf(machine("a"), e("b", MessageKinds.ASSISTANT, "ok"), machine("c")))
        assertEquals(listOf("mg_a", "b", "mg_c"), items.map { it.key })
    }

    @Test fun noticeBecomesATaskLine() {
        val g = groups(chatItems(listOf(e("n", MessageKinds.NOTICE, "Agent finished · completed")))).single()
        assertEquals(MachineInfo(MachineTypes.TASK, summary = "Agent finished · completed"), g.lines.single().info)
        val ready = MachineInfo(MachineTypes.TASK, summary = "Done", body = "All 12 links work.")
        assertEquals(ready, groups(chatItems(listOf(e("n", MessageKinds.NOTICE, "Done", ready)))).single().lines.single().info)
    }

    @Test fun droppedEntryDisappearsAndDoesNotSplitItsNeighbours() {
        val dropped = e("d", MessageKinds.USER, "<system-reminder>\nx\n</system-reminder>")
        assertTrue(chatItems(listOf(dropped)).isEmpty())
        assertEquals(listOf("a", "c"), groups(chatItems(listOf(machine("a"), dropped, machine("c")))).single().lines.map { it.id })
    }

    @Test fun userTextLosesOnlyItsMarkup() {
        val m = chatItems(listOf(e("u", MessageKinds.USER, "Check it.\n<system-reminder>x</system-reminder>"))).single() as ChatItem.Message
        assertEquals("Check it.", m.entry.text)
        val other = e("t", MessageKinds.TOOL_USE, "ls")
        assertEquals(ChatItem.Message(other), chatItems(listOf(other)).single())
    }

    @Test fun machineEntryWithoutDetailsStillGivesALine() {
        assertEquals("Something new", groups(chatItems(listOf(e("m", MessageKinds.MACHINE, "Something new")))).single().lines.single().info.summary)
    }

    @Test fun keepsTheSignThatTheTextWasCut() {
        val long = "<agent-message from=\"x\">\n${"word ".repeat(3000)}\n</agent-message>"
        val lines = groups(chatItems(listOf(e("a", MessageKinds.USER, long), e("b", MessageKinds.MACHINE, machine = MachineInfo("peer", "y", "s"), truncated = true), machine("c")))).single().lines
        assertEquals(listOf(true, true, false), lines.map { it.truncated })
    }

    @Test fun keysAreUniqueAndStayWhenNewerMessagesArrive() {
        val list = listOf(e("q", MessageKinds.USER, "hi"), machine("a"), e("b", MessageKinds.USER, raw), e("c", MessageKinds.ASSISTANT, "ok"), machine("d"))
        val keys = chatItems(list).map { it.key }
        assertEquals(keys.size, keys.toSet().size)
        assertEquals(keys, chatItems(list + machine("f")).map { it.key })
    }
}
