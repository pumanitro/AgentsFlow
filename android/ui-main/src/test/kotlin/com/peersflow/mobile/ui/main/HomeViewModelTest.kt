package com.peersflow.mobile.ui.main

import app.cash.turbine.test
import com.peersflow.mobile.wire.ConnectionState
import com.peersflow.mobile.wire.DeliveryStage
import com.peersflow.mobile.wire.FlushReport
import com.peersflow.mobile.wire.ForkResult
import com.peersflow.mobile.wire.OutboxItem
import com.peersflow.mobile.wire.OutboxKind
import com.peersflow.mobile.wire.SendOps
import com.peersflow.mobile.wire.fakes.FakeServerStatus
import com.peersflow.mobile.wire.fakes.InMemoryConversationRepository
import com.peersflow.mobile.wire.fakes.InMemoryOutbox
import com.peersflow.mobile.wire.fakes.InMemoryOutcomesRepository
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class HomeViewModelTest {
    private val dispatcher = StandardTestDispatcher()

    @Before fun setUp() = Dispatchers.setMain(dispatcher)

    @After fun tearDown() = Dispatchers.resetMain()

    private fun TestScope.vm(
        repo: InMemoryConversationRepository,
        status: FakeServerStatus = FakeServerStatus(),
        flush: MutableStateFlow<FlushReport?> = MutableStateFlow(null),
    ): HomeViewModel = HomeViewModel(repo, status, InMemoryOutbox(), InMemoryOutcomesRepository(), flush).also { advanceUntilIdle() }

    @Test fun workingFilterShowsWorkingAndStartingRowsAndCountsHaveThreeKeys() = runTest(dispatcher) {
        val repo = InMemoryConversationRepository(
            listOf(peer("p1"), peer("p2")),
            listOf(
                conv("a", state = "blocked"),
                conv("b", state = "working"),
                conv("c", peerId = "p2"),
                conv("d", state = "done"),
                conv("e", pinned = false),
                conv("f", state = "starting"),
            ),
        )
        val vm = vm(repo)
        vm.setFilter(HomeFilter.WORKING)
        advanceUntilIdle()
        val s = vm.state.value
        assertEquals(HomeFilter.WORKING, s.filter)
        val ids = s.sections.flatMap { sec -> sec.rows.map { it.summary.id } }
        assertEquals(listOf("b", "f"), ids)
        assertEquals(setOf(HomeFilter.ALL, HomeFilter.WORKING, HomeFilter.DONE), s.counts.keys)
        assertEquals(mapOf(HomeFilter.ALL to 6, HomeFilter.WORKING to 2, HomeFilter.DONE to 2), s.counts)
    }

    @Test fun delegatedRowsNestUnderTheirParentAndUnknownPeersGoToOther() = runTest(dispatcher) {
        val repo = InMemoryConversationRepository(
            listOf(peer("p1"), peer("p2")),
            listOf(
                conv("parent"),
                conv("child", peerId = "p2", delegatedBy = "parent"),
                conv("grandchild", delegatedBy = "child"),
                conv("orphan", delegatedBy = "missing"),
                conv("stray", peerId = "ghost"),
            ),
        )
        val s = vm(repo).state.value
        val p1 = s.sections.first { it.peer.id == "p1" }
        val parentRow = p1.rows.first { it.summary.id == "parent" }
        assertEquals(listOf("child", "grandchild"), parentRow.children.map { it.id })
        assertEquals(listOf("parent", "orphan"), p1.rows.map { it.summary.id })
        // p2's only conversation is nested, so p2 has no section of its own
        assertFalse(s.sections.any { it.peer.id == "p2" })
        assertEquals("Other", s.sections.last().peer.name)
        assertEquals(listOf("stray"), s.sections.last().rows.map { it.summary.id })
    }

    @Test fun macOffGreysTheListAndTheChatShowsTheQueuedMessage() = runTest(dispatcher) {
        val status = FakeServerStatus(ConnectionState.MAC_OFF)
        status.lastSeenAt.value = 1_000L
        val base = InMemoryConversationRepository(listOf(peer("p1")), listOf(conv("a")))
        val home = vm(base, status)
        assertTrue(home.state.value.greyed)
        assertEquals(ConnectionState.MAC_OFF, home.state.value.connection)
        assertEquals(1_000L, home.state.value.lastSeenAt)

        val repo = ScriptedRepo(base).apply { sendResult = com.peersflow.mobile.wire.SendResult.Queued("ob1") }
        val chat = ChatViewModel("a", repo, status, com.peersflow.mobile.wire.fakes.FakeVoiceEngine(),
            com.peersflow.mobile.wire.fakes.AlwaysAllowGate, com.peersflow.mobile.wire.fakes.SilentAudioSource())
        advanceUntilIdle()
        assertTrue(chat.state.value.greyed)
        chat.setComposer("hello")
        chat.send()
        advanceUntilIdle()
        base.deliveryList.value = listOf(delivery(base.clientIds.single(), DeliveryStage.QUEUED, conversationId = "a"))
        advanceUntilIdle()
        assertEquals(DeliveryStage.QUEUED, chat.state.value.deliveries.single().stage)
        assertNull(chat.state.value.toast)
        assertEquals("", chat.state.value.composer)
    }

    @Test fun flushReportShowsMacIsBackBannerOnceThenClears() = runTest(dispatcher) {
        val flush = MutableStateFlow<FlushReport?>(null)
        val vm = vm(InMemoryConversationRepository(listOf(peer("p1")), listOf(conv("a"))), flush = flush)
        vm.state.test {
            assertNull(awaitItem().banner)
            flush.value = FlushReport(sent = 2, duplicates = 0, failed = 0, stoppedOnTransport = false)
            runCurrent()
            assertEquals("Mac is back · 2 tasks started", awaitItem().banner)
            advanceTimeBy(6_001)
            assertNull(awaitItem().banner)
            // a report with nothing sent shows nothing
            flush.value = FlushReport(sent = 0, duplicates = 1, failed = 0, stoppedOnTransport = false)
            advanceUntilIdle()
            expectNoEvents()
            cancelAndIgnoreRemainingEvents()
        }
    }

    @Test fun refreshFailureSetsErrorText() = runTest(dispatcher) {
        val base = InMemoryConversationRepository()
        val repo = object : com.peersflow.mobile.wire.ConversationRepository by base {
            override suspend fun refresh(): Boolean = false
        }
        val vm = HomeViewModel(repo, FakeServerStatus(), InMemoryOutbox(), InMemoryOutcomesRepository())
        advanceUntilIdle()
        assertEquals(HomeViewModel.REFRESH_FAILED, vm.state.value.error)
        assertFalse(vm.state.value.refreshing)
    }

    @Test fun forkShowsProgressThenOpensTheCopy() = runTest(dispatcher) {
        val base = InMemoryConversationRepository(listOf(peer("p1")), listOf(conv("a")))
        base.forkResult = ForkResult.Forked("copy1", "V2", false)
        val repo = ScriptedRepo(base).apply { hold = CompletableDeferred() }
        val vm = HomeViewModel(repo, FakeServerStatus(), InMemoryOutbox(), InMemoryOutcomesRepository()).also { advanceUntilIdle() }
        vm.fork("a")
        vm.fork("a")
        runCurrent()
        assertTrue(vm.state.value.forking)
        repo.hold!!.complete(Unit)
        advanceUntilIdle()
        assertFalse(vm.state.value.forking)
        assertEquals("copy1", vm.state.value.openChat)
        assertEquals(listOf(Triple("fork", "a", "")), base.commands)
        vm.consumeOpenChat()
        advanceUntilIdle()
        assertNull(vm.state.value.openChat)
    }

    @Test fun forkFailureShowsTheMacsSentence() = runTest(dispatcher) {
        val base = InMemoryConversationRepository(listOf(peer("p1")), listOf(conv("a")))
        base.forkResult = ForkResult.Failed("Only chats on this Mac can be forked")
        val vm = vm(base)
        vm.fork("a")
        advanceUntilIdle()
        assertEquals("Only chats on this Mac can be forked", vm.state.value.forkError)
        assertFalse(vm.state.value.forking)
        vm.dismissForkError()
        advanceUntilIdle()
        assertNull(vm.state.value.forkError)
    }

    /** A new chat that has no row of its own yet would vanish when its screen is left. */
    @Test fun homeKeepsNewChatsThatHaveNoRowYet() = runTest(dispatcher) {
        val base = InMemoryConversationRepository(listOf(peer("p1")), listOf(conv("a")))
        val outbox = InMemoryOutbox()
        outbox.enqueue(OutboxItem("queued", OutboxKind.SPAWN, null, "p1", "later", "phone", createdAt = 1))
        base.deliveryList.value = listOf(
            delivery("failed", DeliveryStage.FAILED, SendOps.SPAWN, null, "p1", error = "no"),
            delivery("orphan", DeliveryStage.FAILED, SendOps.SPAWN, "gone", "p1", error = "no"),
            delivery("queued", DeliveryStage.QUEUED, SendOps.SPAWN, null, "p1"),      // the outbox card has it
            delivery("open", DeliveryStage.RECEIVED, SendOps.SPAWN, "a", "p1"),       // its chat shows it
            delivery("reply", DeliveryStage.FAILED, conversationId = "a"),
        )
        val vm = HomeViewModel(base, FakeServerStatus(), outbox, InMemoryOutcomesRepository()).also { advanceUntilIdle() }
        assertEquals(listOf("failed", "orphan"), vm.state.value.sends.map { it.clientId })
        vm.retryDelivery("failed")
        vm.deleteDelivery("orphan")
        advanceUntilIdle()
        assertEquals(listOf("retry" to "failed", "dismiss" to "orphan"), base.commands.map { it.first to it.second })
    }

    /** The queued sentence of New chat: shown by the screen underneath, once, not by a system toast. */
    @Test fun aNoteLeftForTheNextScreenIsShownOnce() = runTest(dispatcher) {
        ScreenNote.leave(R.string.delivery_queued)
        val shown = mutableListOf<Int>()
        val first = launch { ScreenNote.collect { shown += it } }
        advanceUntilIdle()
        first.cancel()
        val second = launch { ScreenNote.collect { shown += it } }
        advanceUntilIdle()
        assertEquals(listOf(R.string.delivery_queued), shown)
        ScreenNote.leave(R.string.delivery_queued)
        advanceUntilIdle()
        assertEquals(2, shown.size)
        second.cancel()
    }
}
