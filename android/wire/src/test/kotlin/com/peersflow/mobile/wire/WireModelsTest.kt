package com.peersflow.mobile.wire

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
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
