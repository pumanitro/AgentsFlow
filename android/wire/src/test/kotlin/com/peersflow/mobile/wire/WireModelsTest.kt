package com.peersflow.mobile.wire

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class WireModelsTest {
    private val summaryBase = """"id":"c1","peerId":"p1","peerName":"A","title":"t","state":"working","createdAt":"x","updatedAt":"y""""

    @Test
    fun modelsResponseDecodes() {
        val r = WireJson.decodeFromString(ModelsResponse.serializer(), """{"models":[{"id":"","label":"Default"},{"id":"opus","label":"Opus","extra":1}],"other":true}""")
        assertEquals(listOf(ModelOption("", "Default"), ModelOption("opus", "Opus")), r.models)
    }

    @Test
    fun skillsResponseDecodesWithDefaults() {
        val r = WireJson.decodeFromString(SkillsResponse.serializer(), """{"skills":[{"name":"x","invocation":"/x","unknown":"k"},{"name":"y","invocation":"/y","description":"d","kind":"command","scope":"project"}]}""")
        assertEquals(SkillSummary("x", "/x", "", "skill", "user"), r.skills[0])
        assertEquals(SkillSummary("y", "/y", "d", "command", "project"), r.skills[1])
    }

    @Test
    fun summaryDecodesWithAndWithoutModel() {
        assertNull(WireJson.decodeFromString(ConversationSummary.serializer(), "{$summaryBase}").model)
        assertEquals("opus", WireJson.decodeFromString(ConversationSummary.serializer(), """{$summaryBase,"model":"opus"}""").model)
    }

    @Test
    fun summaryDecodesWithAndWithoutForkFields() {
        val old = WireJson.decodeFromString(ConversationSummary.serializer(), "{$summaryBase}")
        assertNull(old.forkOf)
        assertFalse(old.pendingFork)
        val copy = WireJson.decodeFromString(ConversationSummary.serializer(), """{$summaryBase,"forkOf":"c0","pendingFork":true}""")
        assertEquals("c0", copy.forkOf)
        assertTrue(copy.pendingFork)
    }

    @Test
    fun messageEntryDecodesWithAndWithoutMachine() {
        val base = """"id":"u1:0","kind":"machine","at":"x","text":"wp-1: done""""
        assertNull(WireJson.decodeFromString(MessageEntry.serializer(), "{$base}").machine)
        val full = WireJson.decodeFromString(MessageEntry.serializer(), """{$base,"machine":{"type":"teammate","from":"wp-1","summary":"done","body":"All done.","extra":1}}""")
        assertEquals(MessageKinds.MACHINE, full.kind)
        assertEquals(MachineInfo(MachineTypes.TEAMMATE, "wp-1", "done", "All done."), full.machine)
        val bare = WireJson.decodeFromString(MessageEntry.serializer(), """{$base,"machine":{"type":"interrupt"}}""")
        assertEquals(MachineInfo(MachineTypes.INTERRUPT), bare.machine)
    }

    @Test
    fun appReleaseIsNewerOnlyWhenAvailableAndHigher() {
        val r = AppRelease(available = true, versionCode = 12)
        assertTrue(r.isNewerThan(11))
        assertFalse(r.isNewerThan(12))
        assertFalse(r.isNewerThan(13))
        assertFalse(r.copy(available = false).isNewerThan(11))
    }

    @Test
    fun defaultAgentResolve() {
        val a = PeerSummary("a", "Atlas", "/a"); val l = PeerSummary("l", "lisa", "/l"); val b = PeerSummary("b", "B", "/b")
        assertEquals(a, DefaultAgent.resolve(listOf(a, l, b), "a"))
        assertEquals(l, DefaultAgent.resolve(listOf(a, l, b), "zzz"))
        assertEquals(l, DefaultAgent.resolve(listOf(a, l, b), null))
        assertEquals(a, DefaultAgent.resolve(listOf(a, b), null))
        assertNull(DefaultAgent.resolve(emptyList(), "a"))
    }

    @Test
    fun modelCatalogLabel() {
        val m = ModelCatalog.FALLBACK
        assertEquals("Opus", ModelCatalog.label(m, "opus"))
        assertEquals("custom-x", ModelCatalog.label(m, "custom-x"))
        assertEquals("Default", ModelCatalog.label(m, null))
        assertEquals("Default", ModelCatalog.label(emptyList(), ""))
    }

    @Test
    fun liveSessionStatusDecodes() {
        val full = WireJson.decodeFromString(LiveSessionStatus.serializer(), """{"id":"live_1","state":"working","startedAt":"t","usageSec":61.7,"brainBusy":true,"tasks":[{"conversationId":"c1","title":"Trip"}],"extra":1}""")
        assertEquals(LiveSessionStatus("live_1", "working", "t", 62, true, listOf(LiveTaskRef("c1", "Trip"))), full)
        assertEquals(LiveSessionStatus("live_1", "ready"), WireJson.decodeFromString(LiveSessionStatus.serializer(), """{"id":"live_1","state":"ready","usageSec":null}"""))
    }
}
