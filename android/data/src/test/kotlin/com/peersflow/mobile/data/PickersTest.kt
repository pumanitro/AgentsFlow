package com.peersflow.mobile.data

import com.peersflow.mobile.data.repos.ConversationRepositoryImpl
import com.peersflow.mobile.wire.ApiResult
import com.peersflow.mobile.wire.ConnectionState
import com.peersflow.mobile.wire.ModelCatalog
import com.peersflow.mobile.wire.ModelOption
import com.peersflow.mobile.wire.OutboxKind
import com.peersflow.mobile.wire.SendResult
import com.peersflow.mobile.wire.SkillSummary
import com.peersflow.mobile.wire.SpawnConversationResponse
import com.peersflow.mobile.wire.VoicePrefs
import com.peersflow.mobile.wire.fakes.FakeEventStream
import com.peersflow.mobile.wire.fakes.FakeServerStatus
import com.peersflow.mobile.wire.fakes.InMemorySessionStore
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class PickersTest {
    private val outboxDao = MemOutboxDao()
    private val daos = memDaos(outboxDao)
    private val api = ScriptedApiClient()
    private val outbox = OutboxImpl(outboxDao, api)
    private var now = 1_000_000L

    private fun repo(scope: CoroutineScope, state: ConnectionState = ConnectionState.ONLINE) =
        ConversationRepositoryImpl(daos, api, FakeEventStream(), InMemorySessionStore(), outbox, FakeServerStatus(state), scope, clock = { now })

    private val err = ApiResult.Err("not_found", "no", status = 404)
    private val two = listOf(ModelOption("", "Default"), ModelOption("opus", "Opus"))
    private fun skill(n: String) = SkillSummary(n, "/$n")

    @Test fun modelsMacAnswerWinsIsCachedAndNotRefetchedWithin10Min() = runTest(UnconfinedTestDispatcher()) {
        val r = repo(backgroundScope)
        api.modelsScript += ApiResult.Ok(two)
        assertEquals(two, r.models())
        now += 9 * 60_000L
        assertEquals(two, r.models())
        assertEquals(1, api.modelsCalls)
        assertTrue((daos.kv as MemKvDao).rows["models"]!!.contains("opus"))
        now += 2 * 60_000L
        api.modelsScript += err
        assertEquals(two, r.models())            // stale memory beats fallback
        assertEquals(2, api.modelsCalls)
    }

    @Test fun modelsErrorFallsBackToKvThenCatalog() = runTest(UnconfinedTestDispatcher()) {
        api.modelsScript += err
        assertEquals(ModelCatalog.FALLBACK, repo(backgroundScope).models())
        api.modelsScript += ApiResult.Ok(two)
        repo(backgroundScope).models()
        api.modelsScript += err
        assertEquals(two, repo(backgroundScope).models())   // fresh instance reads kv
        api.modelsScript += ApiResult.Ok(emptyList())
        assertEquals(two, repo(backgroundScope).models())   // empty answer is not a list
    }

    @Test fun skillsCachedPerPeerForceRefetchesErrorKeepsCache() = runTest(UnconfinedTestDispatcher()) {
        val r = repo(backgroundScope)
        api.skillsScript += ApiResult.Ok(listOf(skill("a")))
        api.skillsScript += ApiResult.Ok(listOf(skill("b")))
        assertEquals(listOf(skill("a")), r.skills("p1"))
        assertEquals(listOf(skill("b")), r.skills("p2"))
        assertEquals(listOf(skill("a")), r.skills("p1"))
        assertEquals(listOf("p1", "p2"), api.skillsCalls)
        api.skillsScript += ApiResult.Ok(listOf(skill("c")))
        assertEquals(listOf(skill("c")), r.skills("p1", force = true))
        api.skillsScript += err
        assertEquals(listOf(skill("c")), r.skills("p1", force = true))
        now += 6 * 60_000L
        api.skillsScript += ApiResult.Ok(emptyList())
        assertEquals(emptyList<SkillSummary>(), r.skills("p2"))    // an empty answer is real
        assertEquals(emptyList<SkillSummary>(), r.skills("p2"))
        assertEquals(listOf("p1", "p2", "p1", "p1", "p2"), api.skillsCalls)
    }

    @Test fun skillsKvSurvivesNewInstanceAndUnknownIsEmpty() = runTest(UnconfinedTestDispatcher()) {
        api.skillsScript += ApiResult.Ok(listOf(skill("a")))
        repo(backgroundScope).skills("p1")
        api.skillsScript += ApiResult.Err("transport", "down", transport = true)
        assertEquals(listOf(skill("a")), repo(backgroundScope).skills("p1"))
        api.skillsScript += err
        assertEquals(emptyList<SkillSummary>(), repo(backgroundScope).skills("p9"))
    }

    @Test fun startChatSendsModelBlankIsNullAndReturnsId() = runTest(UnconfinedTestDispatcher()) {
        val r = repo(backgroundScope)
        api.spawnScript += ApiResult.Ok(SpawnConversationResponse("c-opus"))
        assertEquals(SendResult.Sent(null, "c-opus"), r.startChat("p1", "hi", "chat", null, "phone", "opus"))
        assertEquals("opus", api.spawnRequests.last().model)
        r.startChat("p1", "hi", "chat", null, "phone", " ")
        assertNull(api.spawnRequests.last().model)
        val five = r.startChat("p1", "hi", "chat", null, "phone")
        assertNull(api.spawnRequests.last().model)
        assertEquals(SendResult.Sent(null, "new-3"), five)
        assertEquals("new-3", r.lastSpawnedId.value)
    }

    @Test fun startChatOfflineIsQueued() = runTest(UnconfinedTestDispatcher()) {
        val res = repo(backgroundScope, ConnectionState.MAC_OFF).startChat("p1", "hi", "chat", null, "phone", "opus")
        assertTrue(res is SendResult.Queued)
        assertEquals(OutboxKind.SPAWN, outbox.items.first().single().kind)
        assertTrue(api.spawnRequests.isEmpty())
    }

    @Test fun storedPrefsRoundTripsChatModel() {
        val p = VoicePrefs(voicePeerId = "x", liveStt = false, chatModel = "sonnet")
        assertEquals(p, SessionStoreImpl.StoredPrefs.of(p).toPrefs())
    }
}
