package com.peersflow.mobile.data

import com.peersflow.mobile.data.repos.ConversationRepositoryImpl
import com.peersflow.mobile.data.repos.OutcomesRepositoryImpl
import com.peersflow.mobile.data.repos.ServerStatusRepositoryImpl
import com.peersflow.mobile.wire.ApiResult
import com.peersflow.mobile.wire.ConnectionState
import com.peersflow.mobile.wire.ConversationDetail
import com.peersflow.mobile.wire.ConversationSummary
import com.peersflow.mobile.wire.DeliveryStage
import com.peersflow.mobile.wire.FeedItem
import com.peersflow.mobile.wire.ForkRequest
import com.peersflow.mobile.wire.ForkResponse
import com.peersflow.mobile.wire.ForkResult
import com.peersflow.mobile.wire.ImageAttachment
import com.peersflow.mobile.wire.MessageEntry
import com.peersflow.mobile.wire.OutboxKind
import com.peersflow.mobile.wire.ReplyResponse
import com.peersflow.mobile.wire.SendResult
import com.peersflow.mobile.wire.ServerEvent
import com.peersflow.mobile.wire.ServerHealth
import com.peersflow.mobile.wire.ServerStatusRepository
import com.peersflow.mobile.wire.SpawnConversationResponse
import com.peersflow.mobile.wire.fakes.FakeEventStream
import com.peersflow.mobile.wire.fakes.FakeServerStatus
import com.peersflow.mobile.wire.fakes.InMemorySessionStore
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class RepositoriesTest {
    private val outboxDao = MemOutboxDao()
    private val daos = memDaos(outboxDao)
    private val api = ScriptedApiClient()
    private val events = FakeEventStream()
    private val session = InMemorySessionStore()
    private val outbox = OutboxImpl(outboxDao, api)

    private fun conv(id: String, updatedAt: String = "2026-10-28T01:00:00Z") =
        ConversationSummary(id = id, peerId = "p", peerName = "P", title = id, state = "working", createdAt = "2026-10-01T00:00:00Z", updatedAt = updatedAt)

    @Test fun sendWhileMacOffIsQueuedInOutbox() = runTest(UnconfinedTestDispatcher()) {
        val repo = ConversationRepositoryImpl(daos, api, events, session, outbox, FakeServerStatus(ConnectionState.MAC_OFF), backgroundScope)

        val result = repo.send("c1", "ship it", "phone")

        assertTrue(result is SendResult.Queued)
        val item = outbox.items.first().single()
        assertEquals((result as SendResult.Queued).outboxId, item.id)
        assertEquals(OutboxKind.REPLY, item.kind)
        assertEquals("c1", item.conversationId)
        assertEquals("ship it", item.text)
        assertTrue(api.calls.isEmpty())
    }

    @Test fun sendOnlineMapsServerAnswers() = runTest(UnconfinedTestDispatcher()) {
        val repo = ConversationRepositoryImpl(daos, api, events, session, outbox, FakeServerStatus(ConnectionState.ONLINE), backgroundScope)
        api.replyScript += ApiResult.Ok(ReplyResponse(ok = true, via = "open-chat"))
        api.replyScript += ApiResult.Ok(ReplyResponse(ok = true, duplicate = true))
        api.replyScript += ApiResult.Err("conflict", "not running", status = 409)
        api.replyScript += ApiResult.Err("transport", "reset", transport = true)

        assertEquals(SendResult.Sent("open-chat"), repo.send("c1", "1", "phone"))
        assertEquals(SendResult.Duplicate, repo.send("c1", "2", "phone"))
        assertEquals(SendResult.Failed("not running", notRunning = true), repo.send("c1", "3", "phone"))
        assertTrue(repo.send("c1", "4", "phone") is SendResult.Queued)
        assertEquals(listOf("4"), outbox.items.first().map { it.text })
    }

    @Test fun liveEventsLandInDb() = runTest(UnconfinedTestDispatcher()) {
        val repo = ConversationRepositoryImpl(daos, api, events, session, outbox, FakeServerStatus(), backgroundScope)
        repo.start()

        events.emit(ServerEvent.ConversationsUpdated(listOf(conv("a"), conv("b"))))
        events.emit(ServerEvent.ConversationsUpdated(listOf(conv("b", "2026-10-28T02:00:00Z"))))
        events.emit(ServerEvent.MessagesAppended("b", listOf(MessageEntry("m1", "user.text", "2026-10-28T02:00:00Z", "hi")), end = 1234))

        assertEquals(listOf("b"), repo.summaries().first().map { it.id })
        assertEquals(listOf("m1"), repo.messages("b").first().map { it.id })
        assertEquals("1234", (daos.kv as MemKvDao).rows["messagesEnd:b"])
    }

    @Test fun reconnectFlushesOutboxAndReportsIt() = runTest(UnconfinedTestDispatcher()) {
        events.state.value = ConnectionState.MAC_OFF
        val status = ServerStatusRepositoryImpl(events, session, outbox, backgroundScope, clock = { 1_000L })
        val repo = ConversationRepositoryImpl(daos, api, events, session, outbox, status, backgroundScope)
        status.start()

        repo.startChat("p1", "task one", "voice", null, "voice")
        repo.startChat("p1", "task two", "voice", null, "voice")
        assertEquals(2, status.outboxCount.value)

        events.state.value = ConnectionState.ONLINE

        assertEquals(2, status.lastFlush.value?.sent)
        assertEquals(0, status.outboxCount.value)
        assertEquals(listOf("task one", "task two"), api.calls.map { it.third })

        events.emit(ServerEvent.Health(ServerHealth(hostname = "mac", appVersion = "12", now = "x")))
        assertEquals("mac", status.health.value?.hostname)
        assertEquals(1_000L, status.lastSeenAt.value)
    }

    @Test fun outcomesDedupeLiveAndReplay() = runTest(UnconfinedTestDispatcher()) {
        val repo = OutcomesRepositoryImpl(daos, api, events, session, backgroundScope)
        repo.start()
        val item = { seq: Long -> FeedItem(seq, "outcome", "c", "t", "P", "2026-10-28T00:00:00Z") }

        events.emit(ServerEvent.Feed(item(1)))
        api.base.feed += listOf(item(1), item(2), item(3))
        val replayed = repo.replay()

        assertEquals(2, replayed)                     // asked only for seq > 1
        assertEquals(listOf(3L, 2L, 1L), repo.feed().first().map { it.seq })
        assertEquals(3, repo.unseenCount().first())
        assertEquals(3L, repo.latestSeq())
        assertEquals(3L, session.lastSeq())
        repo.markSeen(2)
        assertEquals(1, repo.unseenCount().first())
    }

    // ---- deliveries ----

    private fun TestScope.repo(state: ConnectionState = ConnectionState.ONLINE, status: ServerStatusRepository = FakeServerStatus(state)): ConversationRepositoryImpl {
        var n = 0
        return ConversationRepositoryImpl(daos, api, events, session, outbox, status, backgroundScope,
            clock = { testScheduler.currentTime }, newId = { "gen-${++n}" }).also { it.start() }
    }
    private suspend fun ConversationRepositoryImpl.now() = deliveries().first()
    private suspend fun ConversationRepositoryImpl.reply(text: String, id: String, images: List<ImageAttachment> = emptyList()) = send("c1", text, "phone", images, id)
    private fun userText(id: String, text: String) = MessageEntry(id, "user.text", "2026-12-28T10:00:00Z", text)
    private fun progress(id: String, stage: String, op: String = "reply", conv: String? = null) = ServerEvent.SendProgress(id, op, stage, conv, null)
    private val photo = ImageAttachment("image/jpeg", "AAAA")
    private val conflict = ApiResult.Err("conflict", "the chat is not running", status = 409)
    private val noAnswer = ApiResult.Err("transport", "timeout", transport = true)

    @Test fun trackedSendGoesSendingReceivedDelivered() = runTest(UnconfinedTestDispatcher()) {
        val repo = repo()
        val gate = CompletableDeferred<Unit>()
        api.onReply = { gate.await() }
        val sending = async { repo.reply("ship it", "k1") }

        val d = repo.now().single()
        assertEquals(listOf("k1", "reply", "c1", "ship it", "phone"), listOf(d.clientId, d.op, d.conversationId, d.text, d.source))
        assertEquals(DeliveryStage.SENDING, d.stage)
        events.emit(progress("k1", "received"))
        assertEquals(DeliveryStage.RECEIVED, repo.now().single().stage)
        gate.complete(Unit)
        assertEquals(SendResult.Sent("open-chat"), sending.await())
        assertEquals(DeliveryStage.DELIVERED, repo.now().single().stage)
        assertEquals("k1", api.replyRequests.single().clientId)

        events.emit(ServerEvent.MessagesAppended("c1", listOf(userText("m1", "ship  it")), 10))
        assertTrue(repo.now().isEmpty())
    }

    @Test fun deliveredLeavesAfterTwoMinutesWithoutLanding() = runTest(UnconfinedTestDispatcher()) {
        val repo = repo()
        api.replyScript += ApiResult.Ok(ReplyResponse(ok = true, duplicate = true))
        assertEquals(SendResult.Duplicate, repo.reply("/compact", "k1"))
        assertEquals(DeliveryStage.DELIVERED, repo.now().single().stage)
        advanceTimeBy(119_000)
        assertEquals(1, repo.now().size)
        advanceTimeBy(2_000)
        assertTrue(repo.now().isEmpty())
    }

    /** An old "ok" in a page fetched again is not the "ok" that was just sent. */
    @Test fun aMessageTheChatAlreadyShowedLandsNothing() = runTest(UnconfinedTestDispatcher()) {
        val repo = repo()
        api.base.messages["c1"] = mutableListOf(userText("old", "ok"))
        repo.open("c1")
        repo.reply("ok", "k1")
        repo.open("c1")
        assertEquals(1, repo.now().size)
        api.base.messages["c1"]!! += userText("new", "ok")
        repo.open("c1")
        assertTrue(repo.now().isEmpty())
    }

    @Test fun spawnKnowsItsChatBeforeTheAnswer() = runTest(UnconfinedTestDispatcher()) {
        val repo = repo()
        val gate = CompletableDeferred<Unit>()
        api.onSpawn = { gate.await() }
        val starting = async { repo.startChat("p1", "do it", "chat", null, "phone", "opus", "k1") }
        events.emit(progress("k1", "received", "spawn"))
        events.emit(progress("k1", "starting", "spawn", "c9"))
        val d = repo.now().single()
        assertEquals(listOf<Any?>("spawn", "p1", "c9", true), listOf(d.op, d.peerId, d.conversationId, d.starting))

        api.spawnScript += ApiResult.Ok(SpawnConversationResponse("c9"))
        gate.complete(Unit)
        assertEquals(SendResult.Sent(null, "c9"), starting.await())
        assertEquals(DeliveryStage.DELIVERED, repo.now().single().stage)
        assertEquals("k1" to "opus", api.spawnRequests.single().let { it.clientId to it.model })
    }

    @Test fun refusalsFailAndRetryReusesTheClientId() = runTest(UnconfinedTestDispatcher()) {
        val repo = repo()
        api.replyScript += conflict
        assertEquals(SendResult.Failed("the chat is not running", notRunning = true), repo.reply("hi", "k1"))
        val d = repo.now().single()
        assertEquals(listOf<Any?>(DeliveryStage.FAILED, true, "the chat is not running"), listOf(d.stage, d.notRunning, d.error))

        api.replyScript += ApiResult.Ok(ReplyResponse(ok = false, error = "no capacity"))
        assertEquals(SendResult.Failed("no capacity"), repo.retryDelivery("k1"))
        assertFalse(repo.now().single().notRunning)
        assertEquals(SendResult.Sent("open-chat"), repo.retryDelivery("k1"))
        assertEquals(DeliveryStage.DELIVERED, repo.now().single().stage)
        assertEquals(listOf("k1", "k1", "k1"), api.calls.map { it.second })

        assertEquals(SendResult.Duplicate, repo.retryDelivery("k1"))            // not failed: nothing is sent
        assertTrue(repo.retryDelivery("nobody") is SendResult.Failed)
        assertEquals(3, api.calls.size)

        api.spawnScript += ApiResult.Err("unavailable", "busy", status = 503)
        repo.startChat("p1", "do it", "voice", "t0", "voice", "opus", "s1")
        assertTrue(repo.retryDelivery("s1") is SendResult.Sent)
        assertEquals(api.spawnRequests[0], api.spawnRequests[1])                // same id, model, kind, spokenAt
    }

    @Test fun noAnswerHandsTheMessageToTheOutbox() = runTest(UnconfinedTestDispatcher()) {
        val repo = repo()
        api.replyScript += noAnswer
        assertEquals(SendResult.Queued("k1"), repo.reply("hi", "k1"))
        assertEquals("k1", outbox.items.first().single().id)
        assertEquals(listOf("k1" to DeliveryStage.QUEUED), repo.now().map { it.clientId to it.stage })
        outbox.flush()                                                          // delivered later: it simply disappears
        assertTrue(repo.now().isEmpty())
        assertEquals(listOf("k1", "k1"), api.calls.map { it.second })
    }

    /** Starting a copy outlasted the HTTP timeout: the same message goes again under the same id, by itself. */
    @Test fun timeoutWhileOnlineIsRetriedWithTheSameClientId() = runTest(UnconfinedTestDispatcher()) {
        val status = ServerStatusRepositoryImpl(events, session, outbox, backgroundScope, clock = { 1L }).also { it.start() }
        val repo = repo(status = status)
        api.replyScript += noAnswer
        api.replyScript += ApiResult.Ok(ReplyResponse(ok = true, via = "fork-start", duplicate = true))
        assertEquals(SendResult.Queued("k1"), repo.reply("hi", "k1"))
        assertEquals(listOf("k1", "k1"), api.calls.map { it.second })
        assertTrue(repo.now().isEmpty())
    }

    @Test fun offlineSendIsQueuedUnderItsClientId() = runTest(UnconfinedTestDispatcher()) {
        val repo = repo(ConnectionState.MAC_OFF)
        assertEquals(SendResult.Queued("k1"), repo.reply("one", "k1"))
        assertEquals(SendResult.Queued("k2"), repo.startChat("p1", "two", "chat", null, "phone", null, "k2"))
        assertEquals(listOf("k1", "k2"), repo.now().map { it.clientId })
        assertTrue(repo.now().all { it.stage == DeliveryStage.QUEUED })
        assertTrue(api.calls.isEmpty())
    }

    @Test fun stuckOutboxItemFailsAndRetryFlushesIt() = runTest(UnconfinedTestDispatcher()) {
        val repo = repo()
        api.replyScript += listOf(noAnswer, conflict, conflict)
        repo.reply("hi", "k1")
        outbox.flush()
        assertEquals(DeliveryStage.FAILED to "the chat is not running", repo.now().single().let { it.stage to it.error })
        assertEquals(SendResult.Failed("the chat is not running"), repo.retryDelivery("k1"))
        assertEquals(SendResult.Sent(null), repo.retryDelivery("k1"))
        assertTrue(repo.now().isEmpty())
        assertEquals(setOf("k1"), api.calls.map { it.second }.toSet())
    }

    @Test fun photosAreNeverQueuedAndRetryKeepsThem() = runTest(UnconfinedTestDispatcher()) {
        val status = FakeServerStatus(ConnectionState.MAC_OFF)
        val repo = repo(status = status)
        assertTrue(repo.reply("", "k1", listOf(photo)) is SendResult.Failed)
        assertEquals(DeliveryStage.FAILED to 1, repo.now().single().let { it.stage to it.imageCount })
        status.state.value = ConnectionState.ONLINE
        api.replyScript += noAnswer
        assertTrue(repo.retryDelivery("k1") is SendResult.Failed)
        assertTrue(outbox.items.first().isEmpty())
        assertEquals(SendResult.Sent("open-chat"), repo.retryDelivery("k1"))
        assertEquals(listOf("k1" to listOf(photo), "k1" to listOf(photo)), api.replyRequests.map { it.clientId to it.images })
    }

    @Test fun aNewChatCarriesPhotosOnlyToAMacThatTakesThem() = runTest(UnconfinedTestDispatcher()) {
        val status = FakeServerStatus(ConnectionState.ONLINE)
        val repo = repo(status = status)
        status.health.value = ServerHealth(hostname = "mac", appVersion = "12", now = "x")   // an older Mac app would drop them silently
        val refused = repo.startChat("p1", "look", "chat", null, "phone", "opus", "k1", listOf(photo))
        assertTrue((refused as SendResult.Failed).message.startsWith("Restart Peers Flow on the Mac"))
        assertTrue(api.spawnRequests.isEmpty())
        assertEquals(listOf(photo), repo.deliveryImages("k1"))

        status.health.value = status.health.value!!.copy(features = listOf("spawn-images"))
        assertTrue(repo.retryDelivery("k1") is SendResult.Sent)
        repo.startChat("p1", "look", "voice", null, "voice", null, null, listOf(photo))
        assertEquals(listOf(listOf(photo), listOf(photo)), api.spawnRequests.map { it.images })
        assertEquals("k1", api.spawnRequests[0].clientId)
    }

    @Test fun dismissRemovesBothKinds() = runTest(UnconfinedTestDispatcher()) {
        val repo = repo()
        api.replyScript += listOf(conflict, noAnswer)
        repo.reply("a", "k1")
        repo.reply("b", "k2")
        assertEquals(2, repo.now().size)
        repo.dismissDelivery("k1")
        repo.dismissDelivery("k2")
        assertTrue(repo.now().isEmpty())
        assertTrue(outbox.items.first().isEmpty())
    }

    @Test fun dismissedWhileOnTheWireIsNotQueuedAfterwards() = runTest(UnconfinedTestDispatcher()) {
        val repo = repo()
        api.onReply = { repo.dismissDelivery("k1") }
        api.replyScript += noAnswer
        repo.reply("a", "k1")
        assertTrue(repo.now().isEmpty())
    }

    /** Leaving the chat cancels the screen's coroutine; the message must still reach its end. */
    @Test fun aSendOutlivesTheScreenThatStartedIt() = runTest(UnconfinedTestDispatcher()) {
        val repo = repo()
        val gate = CompletableDeferred<Unit>()
        api.onReply = { gate.await() }
        val screen = launch { repo.reply("hi", "k1") }
        screen.cancel()
        assertEquals(DeliveryStage.SENDING, repo.now().single().stage)
        gate.complete(Unit)
        assertEquals(DeliveryStage.DELIVERED, repo.now().single().stage)
    }

    @Test fun aCrashInsideASendIsAFailedDeliveryNotAnException() = runTest(UnconfinedTestDispatcher()) {
        val repo = repo()
        api.onReply = { error("disk full") }
        assertEquals(SendResult.Failed("disk full"), repo.reply("hi", "k1"))
        assertEquals(DeliveryStage.FAILED to "disk full", repo.now().single().let { it.stage to it.error })
    }

    @Test fun callsWithoutAClientIdRegisterNothing() = runTest(UnconfinedTestDispatcher()) {
        val repo = repo()
        val seen = mutableListOf<Int>()
        backgroundScope.launch { repo.deliveries().collect { seen += it.size } }
        repo.send("c1", "a", "voice")
        repo.send("c1", "a", "voice", listOf(photo))
        repo.startChat("p1", "b", "voice", null, "voice")
        repo.startChat("p1", "b", "voice", null, "voice", "opus")
        assertEquals(listOf("gen-1", "gen-2", "gen-3", "gen-4"), api.calls.map { it.second })
        assertEquals(setOf(0), seen.toSet())
    }

    // ---- fork ----

    @Test fun forkHasFourOutcomes() = runTest(UnconfinedTestDispatcher()) {
        assertEquals(ForkResult.Failed("The Mac is not reachable right now"), repo(ConnectionState.MAC_OFF).fork("c1"))
        assertTrue(api.base.forks.isEmpty())

        val repo = repo()
        api.base.summaries += conv("copy")
        api.base.forkResponse = ForkResponse("copy", "Build (copy)", reused = true)
        assertEquals(ForkResult.Forked("copy", "Build (copy)", reused = true), repo.fork("c1"))
        assertEquals(listOf("c1" to ForkRequest("gen-1")), api.base.forks)
        assertEquals(listOf("copy"), repo.summaries().first().map { it.id })    // the list was refreshed

        api.base.nextError = ApiResult.Err("not_found", "not found", 404)
        assertEquals(ForkResult.Failed("Update Peers Flow on the Mac to fork chats from the phone"), repo.fork("c1"))
        api.base.nextError = ApiResult.Err("not_found", "no such conversation", 404)
        assertEquals(ForkResult.Failed("no such conversation"), repo.fork("c1"))
    }

    private val kv get() = (daos.kv as MemKvDao).rows
    private fun stalePaging() { kv["messagesCursor:c1"] = "777"; kv["messagesHasMore:c1"] = "true"; kv["messagesEnd:c1"] = "9999" }

    /** The live feed starts at the new file's current size, so the copy's first turn only comes with this page. */
    @Test fun forkStartForgetsPagingAndFetchesTheNewestPage() = runTest(UnconfinedTestDispatcher()) {
        val repo = repo()
        stalePaging()
        api.base.messages["c1"] = mutableListOf(userText("m1", "old"), userText("m2", "first turn"))
        api.replyScript += ApiResult.Ok(ReplyResponse(ok = true, via = "fork-start"))
        assertEquals(SendResult.Sent("fork-start"), repo.reply("first turn", "k1"))
        assertEquals(emptySet<String>(), kv.keys.filter { it.startsWith("messages") }.toSet())
        assertTrue(api.pageCalls.isEmpty())
        assertEquals(1, repo.now().size)

        advanceTimeBy(1_600)
        assertEquals(listOf<Pair<String, Long?>>("c1" to null), api.pageCalls)
        assertEquals(listOf("m1", "m2"), repo.messages("c1").first().map { it.id })
        assertEquals("0" to "2", kv["messagesCursor:c1"] to kv["messagesEnd:c1"])
        assertTrue(repo.now().isEmpty())                                        // landed
        advanceTimeBy(60_000)
        assertEquals(1, api.pageCalls.size)
    }

    /** Until the copy's own file exists the Mac answers with the original's messages. */
    @Test fun forkStartAsksAgainWhileThePageBringsNothingNew() = runTest(UnconfinedTestDispatcher()) {
        val repo = repo()
        api.base.messages["c1"] = mutableListOf(userText("m1", "old"))
        repo.open("c1")
        api.replyScript += ApiResult.Ok(ReplyResponse(ok = true, via = "fork-start"))
        repo.reply("first turn", "k1")
        advanceTimeBy(1_600)
        assertEquals(1, repo.now().size)
        api.base.messages["c1"]!! += userText("m2", "first turn")
        advanceTimeBy(3_000)
        assertTrue(repo.now().isEmpty())
        val asked = api.pageCalls.size
        advanceTimeBy(60_000)
        assertEquals(asked, api.pageCalls.size)
    }

    @Test fun anOpenCopyThatStartsElsewhereResetsItsPagingToo() = runTest(UnconfinedTestDispatcher()) {
        val repo = repo()
        val pending = conv("c1").copy(pendingFork = true)
        events.emit(ServerEvent.ConversationUpdated(pending))
        stalePaging()
        events.emit(ServerEvent.ConversationUpdated(conv("c1")))                // not open: nothing to do
        advanceTimeBy(60_000)
        assertEquals("777", kv["messagesCursor:c1"])

        for (start in listOf(ServerEvent.ConversationUpdated(conv("c1")), ServerEvent.ConversationsUpdated(listOf(conv("c1"))), ServerEvent.ConversationDetailEvent(ConversationDetail(conv("c1"))))) {
            events.emit(ServerEvent.ConversationUpdated(pending))
            repo.open("c1")
            stalePaging()
            events.emit(start)
            assertEquals(null, kv["messagesCursor:c1"])
            val before = api.pageCalls.size
            advanceTimeBy(1_600)
            assertEquals(before + 1, api.pageCalls.size)
            advanceTimeBy(60_000)
            repo.close("c1")
        }
        events.emit(ServerEvent.ConversationUpdated(pending))
        stalePaging()
        events.emit(ServerEvent.ConversationUpdated(conv("c1")))                // closed again
        assertEquals("777", kv["messagesCursor:c1"])
    }

    // ---- the first turn of a new chat ----

    private val sameInstant = "2026-12-28T10:00:00Z"
    private val firstTurn = listOf(MessageEntry("z-user", "user.text", sameInstant, "do it"), MessageEntry("a-reply", "assistant.text", sameInstant, "done"))
    private suspend fun ConversationRepositoryImpl.newChat() {
        api.spawnScript += ApiResult.Ok(SpawnConversationResponse("c9"))
        startChat("p1", "do it", "chat", null, "phone", null, "k1")
        open("c9")
    }
    private suspend fun ConversationRepositoryImpl.ids() = messages("c9").first().map { it.id }

    /** An older Mac pushes only what came after the file was found: the reply without its question. */
    @Test fun newChatPushFirstThenPage() = runTest(UnconfinedTestDispatcher()) {
        val repo = repo()
        repo.newChat()
        events.emit(ServerEvent.MessagesAppended("c9", firstTurn.drop(1), 20))
        assertEquals(DeliveryStage.DELIVERED, repo.now().single().stage)
        api.base.messages["c9"] = firstTurn.toMutableList()
        advanceTimeBy(1_600)
        assertEquals(listOf("z-user", "a-reply"), repo.ids())
        assertTrue(repo.now().isEmpty())
        val asked = api.pageCalls.size
        advanceTimeBy(60_000)
        assertEquals(asked, api.pageCalls.size)
        events.emit(ServerEvent.MessagesAppended("c9", listOf(MessageEntry("b-next", "assistant.text", sameInstant, "more")), 30))
        assertEquals(listOf("z-user", "a-reply", "b-next"), repo.ids())
    }

    @Test fun newChatPageFirstThenPush() = runTest(UnconfinedTestDispatcher()) {
        val repo = repo()
        repo.newChat()
        api.base.messages["c9"] = firstTurn.toMutableList()
        advanceTimeBy(1_600)
        assertEquals(listOf("z-user", "a-reply"), repo.ids())
        assertTrue(repo.now().isEmpty())
        events.emit(ServerEvent.MessagesAppended("c9", firstTurn, 20))
        assertEquals(listOf("z-user", "a-reply"), repo.ids())
    }

    @Test fun newChatPushedInFullNeedsNoRefetch() = runTest(UnconfinedTestDispatcher()) {
        val repo = repo()
        repo.newChat()
        events.emit(ServerEvent.MessagesAppended("c9", firstTurn, 20))
        assertTrue(repo.now().isEmpty())
        val asked = api.pageCalls.size
        advanceTimeBy(60_000)
        assertEquals(asked, api.pageCalls.size)
    }

    @Test fun newChatRefetchIsBoundedAndOnlyForAnOpenChat() = runTest(UnconfinedTestDispatcher()) {
        val repo = repo()
        repo.newChat()
        val asked = api.pageCalls.size
        advanceTimeBy(60_000)
        assertEquals(asked + 4, api.pageCalls.size)
        repo.startChat("p1", "other", "chat", null, "phone", null, "k2")
        advanceTimeBy(60_000)
        assertEquals(asked + 4, api.pageCalls.size)
    }

    /** The chat was opened from the list and shows the message before this phone learns the new chat's id. */
    @Test fun aFirstMessageStoredBeforeTheSpawnAnswerLands() = runTest(UnconfinedTestDispatcher()) {
        val repo = repo()
        val gate = CompletableDeferred<Unit>()
        api.onSpawn = { gate.await() }
        val starting = async { repo.newChat() }
        events.emit(ServerEvent.MessagesAppended("c9", firstTurn, 20))
        assertEquals(1, repo.now().size)
        gate.complete(Unit)
        starting.await()
        assertTrue(repo.now().isEmpty())
    }

    // ---- catching up after a drop ----

    private fun m(n: Int) = MessageEntry("m$n", if (n % 10 == 0) "user.text" else "assistant.text", "2026-12-28T10:%02d:%02dZ".format(n / 60, n % 60), "text $n.")
    private fun macHas(upTo: Int) { api.base.messages["c1"] = (1..upTo).map(::m).toMutableList() }
    private val welcome = ServerEvent.Welcome(1, ServerHealth(hostname = "mac", appVersion = "12", now = "x"), "x")
    private suspend fun ConversationRepositoryImpl.numbers() = messages("c1").first().map { it.id.drop(1).toInt() }

    /** The live feed is back before the refetch: its entry is stored, but it is not the end of the hole. */
    @Test fun reconnectFillsTheWholeHoleAndSettlesTheSend() = runTest(UnconfinedTestDispatcher()) {
        val repo = repo()
        macHas(10)
        repo.open("c1")
        repo.reply("text 120.", "k1")
        macHas(130)
        api.pageCalls.clear()
        events.emit(welcome)
        events.emit(ServerEvent.MessagesAppended("c1", listOf(m(130)), 130))
        assertEquals(1, repo.now().size)
        advanceTimeBy(1_000)
        assertEquals((1..130).toList(), repo.numbers())
        assertEquals(listOf<Long?>(null, 80, 30), api.pageCalls.map { it.second })
        assertTrue(repo.now().isEmpty())
    }

    @Test fun aHoleTooWideReplacesTheOlderWindow() = runTest(UnconfinedTestDispatcher()) {
        val repo = repo()
        macHas(10)
        repo.open("c1")
        macHas(400)
        api.pageCalls.clear()
        events.emit(welcome)
        advanceTimeBy(1_000)
        assertEquals(5, api.pageCalls.size)
        assertEquals((151..400).toList(), repo.numbers())       // no 1..10 above a silent gap
        assertTrue(repo.loadOlder("c1"))
        assertEquals((101..400).toList(), repo.numbers())       // "Load earlier" goes on without a gap
        events.emit(welcome)
        advanceTimeBy(10_000)
        assertEquals((101..400).toList(), repo.numbers())
    }

    @Test fun aFlappingSocketCausesNoStorm() = runTest(UnconfinedTestDispatcher()) {
        val repo = repo()
        macHas(10)
        repo.open("c1")
        api.pageCalls.clear()
        repeat(20) { i ->
            macHas(11 + i)
            events.emit(welcome)
            advanceTimeBy(500)
        }
        assertTrue("asked ${api.pageCalls.size} times in 10 s", api.pageCalls.size in 1..3)
        advanceTimeBy(6_000)
        assertEquals((1..30).toList(), repo.numbers())          // the last drop is covered too
        val asked = api.pageCalls.size
        advanceTimeBy(60_000)
        assertEquals(asked, api.pageCalls.size)
    }

    @Test fun aFailedCatchUpIsTriedAgainAndStillKnowsTheHole() = runTest(UnconfinedTestDispatcher()) {
        val repo = repo()
        macHas(10)
        repo.open("c1")
        macHas(130)
        api.pageErrors += listOf(null, noAnswer)                // the second page is lost
        events.emit(welcome)
        events.emit(ServerEvent.MessagesAppended("c1", listOf(m(130)), 130))
        advanceTimeBy(1_000)
        events.emit(welcome)                                    // and the socket drops once more meanwhile
        advanceTimeBy(10_000)
        assertEquals((1..130).toList(), repo.numbers())
    }

    @Test fun aHoleSurvivesTheEndOfTheAppAndIsClosedOnOpen() = runTest(UnconfinedTestDispatcher()) {
        val first = repo()
        macHas(10)
        first.open("c1")
        macHas(130)
        api.pageErrors += List(20) { noAnswer }
        events.emit(welcome)
        events.emit(ServerEvent.MessagesAppended("c1", listOf(m(130)), 130))
        advanceTimeBy(120_000)
        assertEquals((1..10).toList() + 130, first.numbers())
        val gaveUpAfter = 20 - api.pageErrors.size
        assertTrue("tried $gaveUpAfter times", gaveUpAfter in 1..3)

        api.pageErrors.clear()
        val restarted = ConversationRepositoryImpl(daos, api, FakeEventStream(), session, outbox, FakeServerStatus(), backgroundScope)
        restarted.open("c1")
        assertEquals((81..130).toList(), restarted.numbers())
    }

    @Test fun catchingUpKeepsWhatLoadEarlierBrought() = runTest(UnconfinedTestDispatcher()) {
        val repo = repo()
        macHas(200)
        repo.open("c1")
        repo.loadOlder("c1")
        assertEquals("100", kv["messagesCursor:c1"])
        macHas(210)
        events.emit(welcome)
        advanceTimeBy(1_000)
        assertEquals((101..210).toList(), repo.numbers())
        assertEquals("100", kv["messagesCursor:c1"])
    }

    @Test fun comingToTheForegroundCatchesUpOpenChatsOnly() = runTest(UnconfinedTestDispatcher()) {
        val repo = repo()
        macHas(10)
        repo.open("c1")
        macHas(12)
        repo.catchUp()
        advanceTimeBy(1_000)
        assertEquals((1..12).toList(), repo.numbers())
        repo.close("c1")
        api.pageCalls.clear()
        repo.catchUp()
        events.emit(welcome)
        advanceTimeBy(60_000)
        assertTrue(api.pageCalls.isEmpty())
    }

    /** Another transcript (the session was replaced): all the Mac has is fetched, so nothing is missing and nothing is thrown away. */
    @Test fun reachingTheStartOfTheTranscriptKeepsTheCache() = runTest(UnconfinedTestDispatcher()) {
        val repo = repo()
        macHas(10)
        repo.open("c1")
        api.base.messages["c1"] = (20..22).map(::m).toMutableList()
        events.emit(welcome)
        advanceTimeBy(1_000)
        assertEquals((1..10).toList() + (20..22), repo.numbers())
    }

    @Test fun openingShowsTheNewestPageAfterOneRequestWithoutAHole() = runTest(UnconfinedTestDispatcher()) {
        val repo = repo()
        macHas(10)
        repo.open("c1")
        repo.close("c1")
        macHas(130)
        api.pageCalls.clear()
        api.onPage = { before -> if (before != null) awaitCancellation() }     // a second request would never return
        repo.open("c1")
        assertEquals((81..130).toList(), repo.numbers())
        assertEquals(listOf<Long?>(null), api.pageCalls.map { it.second })
        advanceTimeBy(60_000)
        assertEquals(1, api.pageCalls.size)
        api.onPage = {}
        repo.loadOlder("c1")
        assertEquals((31..130).toList(), repo.numbers())
        repo.close("c1")
        repo.open("c1")                                                         // the page meets the cache: all of it stays
        assertEquals((31..130).toList(), repo.numbers())
    }

    @Test fun reconnectShowsTheNewestPageAtOnceAndGivesUpASlowWalk() = runTest(UnconfinedTestDispatcher()) {
        val repo = repo()
        macHas(10)
        repo.open("c1")
        repo.reply("text 120.", "k1")
        macHas(130)
        api.onPage = { before -> if (before == 30L) awaitCancellation() }      // the third page hangs
        events.emit(welcome)
        advanceTimeBy(400)
        assertEquals((1..10).toList() + (31..130), repo.numbers())              // shown while the walk goes on
        assertTrue(repo.now().isEmpty())
        advanceTimeBy(11_000)
        assertEquals((31..130).toList(), repo.numbers())                        // the gap could not be closed: nothing above it
        api.onPage = {}
        repo.loadOlder("c1")
        assertEquals((1..130).toList(), repo.numbers())
    }

    @Test fun aWalkThatKeepsFailingLeavesNoHoleEither() = runTest(UnconfinedTestDispatcher()) {
        val repo = repo()
        macHas(10)
        repo.open("c1")
        macHas(130)
        api.pageCalls.clear()
        api.pageErrors += listOf<ApiResult.Err?>(null) + List(50) { noAnswer }
        events.emit(welcome)
        advanceTimeBy(60_000)
        assertEquals((81..130).toList(), repo.numbers())
        assertTrue("asked ${api.pageCalls.size} times", api.pageCalls.size in 2..12)
    }

    /** The socket drops again during the walk: the next catch-up starts from what is stored now, not from the first drop. */
    @Test fun aDropDuringTheWalkIsCaughtUpNext() = runTest(UnconfinedTestDispatcher()) {
        val repo = repo()
        macHas(10)
        repo.open("c1")
        macHas(130)
        var dropped = false
        api.onPage = { before ->
            if (before == 80L && !dropped) {
                dropped = true
                macHas(200)
                events.emit(welcome)
                events.emit(ServerEvent.MessagesAppended("c1", listOf(m(200)), 200))
            }
        }
        events.emit(welcome)
        advanceTimeBy(20_000)
        assertEquals((1..200).toList(), repo.numbers())
    }
}
