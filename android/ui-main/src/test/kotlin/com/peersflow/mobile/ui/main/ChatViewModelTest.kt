package com.peersflow.mobile.ui.main

import androidx.lifecycle.viewModelScope
import com.peersflow.mobile.wire.ConnectionState
import com.peersflow.mobile.wire.ConversationDetail
import com.peersflow.mobile.wire.ConversationRepository
import com.peersflow.mobile.wire.DeliveryStage
import com.peersflow.mobile.wire.ForkResult
import com.peersflow.mobile.wire.JobSlice
import com.peersflow.mobile.wire.MachineInfo
import com.peersflow.mobile.wire.MessageEntry
import com.peersflow.mobile.wire.MessageKinds
import com.peersflow.mobile.wire.SendOps
import com.peersflow.mobile.wire.SendResult
import com.peersflow.mobile.wire.Sources
import com.peersflow.mobile.wire.fakes.AlwaysAllowGate
import com.peersflow.mobile.wire.fakes.FakeServerStatus
import com.peersflow.mobile.wire.fakes.FakeVoiceEngine
import com.peersflow.mobile.wire.fakes.InMemoryConversationRepository
import com.peersflow.mobile.wire.fakes.SilentAudioSource
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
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
class ChatViewModelTest {
    private val dispatcher = StandardTestDispatcher()

    @Before fun setUp() = Dispatchers.setMain(dispatcher)

    @After fun tearDown() = Dispatchers.resetMain()

    private fun repo(): ScriptedRepo {
        val base = InMemoryConversationRepository(listOf(peer("p1")), listOf(conv("c1", state = "working")))
        base.details.value = mapOf("c1" to ConversationDetail(conv("c1", state = "working"), JobSlice(state = "working")))
        return ScriptedRepo(base)
    }

    private fun TestScope.chat(repo: ScriptedRepo, voice: FakeVoiceEngine = FakeVoiceEngine()): ChatViewModel =
        ChatViewModel("c1", repo, FakeServerStatus(), voice, AlwaysAllowGate, SilentAudioSource()).also { advanceUntilIdle() }

    @Test fun stateWordCoversEveryRowOfTheStatesTable() {
        assertEquals(R.string.state_working, stateWordRes("working", true))
        assertEquals(R.string.state_waiting, stateWordRes("blocked", true))
        assertEquals(R.string.state_starting, stateWordRes("starting", true))
        assertEquals(R.string.state_done, stateWordRes("done", true))
        assertEquals(R.string.state_failed, stateWordRes("failed", true))
        assertEquals(R.string.state_idle, stateWordRes("idle", true))
        assertEquals(R.string.state_history, stateWordRes("working", false))
    }

    @Test fun topActionIsStopWhileRunningElseDoneElseReopen() {
        fun st(state: String, pinned: Boolean) = ChatUiState(detail = ConversationDetail(conv("c1", state = state, pinned = pinned), JobSlice(state = state)))
        assertEquals(TopAction.STOP, st("working", true).topAction)
        assertEquals(TopAction.STOP, st("blocked", true).topAction)
        assertEquals(TopAction.STOP, st("starting", true).topAction)
        assertEquals(TopAction.DONE, st("idle", true).topAction)
        assertEquals(TopAction.REOPEN, st("done", false).topAction)
    }

    @Test fun holdToTalkConfirmsThenSendsAsVoiceAfterCountdown() = runTest(dispatcher) {
        val repo = repo()
        val vm = chat(repo)
        vm.startListening()
        assertTrue(vm.state.value.recording is RecordingState.Listening)
        vm.stopListening()
        runCurrent()
        assertEquals(RecordingState.Confirm("fake transcript", 3), vm.state.value.recording)
        advanceTimeBy(1_001)
        assertEquals(RecordingState.Confirm("fake transcript", 2), vm.state.value.recording)
        assertTrue(repo.sends.isEmpty())
        advanceTimeBy(2_100)
        advanceUntilIdle()
        assertEquals(listOf(Triple("c1", "fake transcript", Sources.VOICE)), repo.sends)
        assertEquals(RecordingState.Idle, vm.state.value.recording)
    }

    @Test fun cancelConfirmMovesTextIntoComposerAndSendsNothing() = runTest(dispatcher) {
        val repo = repo()
        val vm = chat(repo)
        vm.startListening()
        vm.stopListening()
        runCurrent()
        advanceTimeBy(500)
        vm.cancelConfirm()
        advanceUntilIdle()
        assertTrue(repo.sends.isEmpty())
        assertEquals("fake transcript", vm.state.value.composer)
        assertEquals(RecordingState.Idle, vm.state.value.recording)
    }

    @Test fun recordingErrorStaysSixSecondsOrUntilTapped() = runTest(dispatcher) {
        val vm = ChatViewModel("c1", repo(), FakeServerStatus(), FakeVoiceEngine(), AlwaysAllowGate, SilentAudioSource(),
            hasMicPermission = { false })
        advanceUntilIdle()
        vm.startListening()
        assertEquals(RecordingState.Error("Microphone permission needed"), vm.state.value.recording)
        advanceTimeBy(5_900)
        assertEquals(RecordingState.Error("Microphone permission needed"), vm.state.value.recording)
        advanceTimeBy(200)
        assertEquals(RecordingState.Idle, vm.state.value.recording)
        vm.startListening()
        vm.dismissRecordingError()   // a tap
        assertEquals(RecordingState.Idle, vm.state.value.recording)
    }

    private fun ScriptedRepo.show(vararg d: com.peersflow.mobile.wire.Delivery) { base.deliveryList.value = d.toList() }

    @Test fun chatShowsItsOwnDeliveriesAlsoInANewViewModel() = runTest(dispatcher) {
        val repo = repo()
        val mine = delivery("k1", DeliveryStage.RECEIVED)
        repo.show(mine, delivery("k2", conversationId = "other"), delivery("k3", op = SendOps.SPAWN, conversationId = null))
        assertEquals(listOf(mine), chat(repo).state.value.deliveries)
        assertEquals(listOf(mine), chat(repo).state.value.deliveries)
        repo.show()
        assertEquals(emptyList<Any>(), chat(repo).state.value.deliveries)
    }

    @Test fun sendPassesAClientIdAndClearsTheComposerAtOnce() = runTest(dispatcher) {
        val repo = repo().apply { hold = CompletableDeferred() }
        val vm = chat(repo)
        vm.setComposer(" go ")
        vm.send()
        runCurrent()
        assertEquals("", vm.state.value.composer)
        assertEquals(listOf(Triple("c1", "go", Sources.PHONE)), repo.sends)
        assertEquals(1, repo.base.clientIds.size)
        repo.hold!!.complete(Unit)
        advanceUntilIdle()
        assertNull(vm.state.value.toast)   // the bubble says it, not a pop-up
    }

    @Test fun leavingTheChatDoesNotAbortARunningSend() = runTest(dispatcher) {
        val repo = repo().apply { hold = CompletableDeferred() }
        val vm = chat(repo)
        vm.setComposer("go")
        vm.send()
        runCurrent()
        vm.viewModelScope.cancel()
        repo.hold!!.complete(Unit)
        advanceUntilIdle()
        assertEquals(1, repo.finished)
    }

    @Test fun aRefusalWithoutADeliveryGivesTheTextBack() = runTest(dispatcher) {
        val repo = repo().apply { sendResult = SendResult.Failed("Too long") }
        val vm = chat(repo)
        vm.setComposer("go")
        vm.send()
        advanceUntilIdle()
        assertEquals("go", vm.state.value.composer)
        assertEquals("Too long", vm.state.value.toast?.message)
    }

    @Test fun aFailedDeliveryStaysInItsBubbleWithoutAToast() = runTest(dispatcher) {
        val repo = repo().apply { sendResult = SendResult.Failed("busy"); hold = CompletableDeferred() }
        val vm = chat(repo)
        vm.setComposer("go")
        vm.send()
        runCurrent()
        repo.show(delivery(repo.base.clientIds.single(), DeliveryStage.FAILED, text = "go", error = "busy"))
        repo.hold!!.complete(Unit)
        advanceUntilIdle()
        assertEquals("", vm.state.value.composer)
        assertNull(vm.state.value.toast)
    }

    @Test fun retryAndDeleteGoToTheRepository() = runTest(dispatcher) {
        val repo = repo()
        repo.show(delivery("k1", DeliveryStage.FAILED, error = "busy"))
        val vm = chat(repo)
        vm.retryDelivery("k1")
        vm.deleteDelivery("k1")
        advanceUntilIdle()
        assertEquals(listOf("retry" to "k1", "dismiss" to "k1"), repo.base.commands.map { it.first to it.second })
    }

    @Test fun aRetryAlreadyOnItsWayOrQueuedSaysNothingExtra() = runTest(dispatcher) {
        for (res in listOf(SendResult.Duplicate, SendResult.Queued("k1"))) {
            val repo = repo().apply { retryResult = res }
            repo.show(delivery("k1", DeliveryStage.FAILED, error = "busy"))
            val vm = chat(repo)
            vm.retryDelivery("k1")
            advanceUntilIdle()
            assertNull(vm.state.value.toast)
            assertEquals("", vm.state.value.composer)
        }
    }

    @Test fun aRetryThatCannotRunSaysWhy() = runTest(dispatcher) {
        val repo = repo().apply { retryResult = SendResult.Failed("The photos are no longer available. Send the message again.") }
        val failed = delivery("k1", DeliveryStage.FAILED, error = "busy")
        repo.show(failed)
        val vm = chat(repo)
        vm.retryDelivery("k1")
        advanceUntilIdle()
        assertEquals("The photos are no longer available. Send the message again.", vm.state.value.toast?.message)
    }

    @Test fun startNewChatOpensItAsSoonAsTheMacNamesItAndDropsTheFailedOne() = runTest(dispatcher) {
        val repo = repo().apply { hold = CompletableDeferred() }
        val failed = delivery("k1", DeliveryStage.FAILED, text = "please continue", notRunning = true)
        repo.show(failed)
        val vm = chat(repo)
        vm.startNewChat("k1")
        vm.startNewChat("k1")   // a second tap starts nothing
        runCurrent()
        assertEquals(listOf(listOf<String?>("p1", "please continue", "chat", Sources.PHONE, null)), repo.modelStarts)
        assertEquals(ChatNotice.STARTING_CHAT, vm.state.value.notice)
        val newId = repo.base.clientIds.single()
        repo.show(failed, delivery(newId, DeliveryStage.RECEIVED, op = SendOps.SPAWN, conversationId = "c9"))
        runCurrent()
        assertEquals("c9", vm.state.value.openChat)
        assertNull(vm.state.value.notice)
        assertTrue(Triple("dismiss", "k1", "") in repo.base.commands)
        vm.consumeOpenChat()
        repo.hold!!.complete(Unit)
        advanceUntilIdle()
        assertNull(vm.state.value.openChat)   // once
    }

    @Test fun startNewChatFailureKeepsTheMessageAndSaysWhy() = runTest(dispatcher) {
        val repo = repo().apply { startResult = SendResult.Failed("No such folder") }
        repo.show(delivery("k1", DeliveryStage.FAILED, notRunning = true))
        val vm = chat(repo)
        vm.startNewChat("k1")
        advanceUntilIdle()
        assertEquals("No such folder", vm.state.value.toast?.message)
        assertNull(vm.state.value.notice)
        assertNull(vm.state.value.openChat)
        assertFalse(Triple("dismiss", "k1", "") in repo.base.commands)
    }

    @Test fun forkShowsProgressThenOpensTheCopyOnce() = runTest(dispatcher) {
        val repo = repo().apply { hold = CompletableDeferred(); base.forkResult = ForkResult.Forked("copy1", "V2 · Title c1", false) }
        val vm = chat(repo)
        vm.fork()
        vm.fork()
        runCurrent()
        assertEquals(ChatNotice.COPYING, vm.state.value.notice)
        assertNull(vm.state.value.openChat)
        repo.hold!!.complete(Unit)
        advanceUntilIdle()
        assertEquals("copy1", vm.state.value.openChat)
        assertNull(vm.state.value.notice)
        assertEquals(listOf(Triple("fork", "c1", "")), repo.base.commands)
        vm.consumeOpenChat()
        assertNull(vm.state.value.openChat)
    }

    @Test fun forkFailureIsAToast() = runTest(dispatcher) {
        val repo = repo().apply { base.forkResult = ForkResult.Failed("Forking is not available for Codex chats") }
        val vm = chat(repo)
        vm.fork()
        advanceUntilIdle()
        assertEquals("Forking is not available for Codex chats", vm.state.value.toast?.message)
        assertNull(vm.state.value.openChat)
        assertNull(vm.state.value.notice)
    }

    @Test fun aCopyNamesItsOriginal() = runTest(dispatcher) {
        val copy = conv("c1").copy(title = "V2 · Fix the parser", forkOf = "src", pendingFork = true)
        val base = InMemoryConversationRepository(listOf(peer("p1")), listOf(copy, conv("src").copy(title = "Fix the parser")))
        val vm = chat(ScriptedRepo(base))
        assertEquals("Fix the parser", vm.state.value.originalTitle)
        base.summaryList.value = listOf(copy)   // the original is gone: the copy's own title without its number
        advanceUntilIdle()
        assertEquals("Fix the parser", vm.state.value.originalTitle)
        assertEquals(R.string.state_copy_not_started, stateWordRes("idle", true, pendingFork = true))
        assertEquals(R.string.state_history, stateWordRes("idle", false, pendingFork = true))
    }

    // ---- the first moments of a chat ----

    /** What the Mac's database does for a chat it has not loaded yet: no detail, nothing in the list. */
    private class UnreadRepo(val base: ScriptedRepo) : ConversationRepository by base {
        val detailFlow = MutableStateFlow<ConversationDetail?>(null)
        val messageFlow = MutableSharedFlow<List<MessageEntry>>(replay = 1)
        override fun detail(id: String): Flow<ConversationDetail?> = detailFlow
        override fun messages(id: String): Flow<List<MessageEntry>> = messageFlow
    }

    private fun unread(summaries: List<com.peersflow.mobile.wire.ConversationSummary> = emptyList()) =
        UnreadRepo(ScriptedRepo(InMemoryConversationRepository(listOf(peer("p1")), summaries)))

    private fun open(repo: ConversationRepository, id: String = "c1", status: FakeServerStatus = FakeServerStatus()) =
        ChatViewModel(id, repo, status, FakeVoiceEngine(), AlwaysAllowGate, SilentAudioSource())

    @Test fun aHandedOverChatIsCompleteOnItsFirstFrameAndStaysSo() = runTest(dispatcher) {
        val sent = delivery("k1", DeliveryStage.RECEIVED, SendOps.SPAWN, "n1", "p1", text = "Say hello\nfrom the phone")
        ChatHandoff.put(ChatHandoff("n1", sent, "LISA", "opus"))
        val repo = unread()
        repo.base.base.deliveryList.value = listOf(sent)
        val vm = open(repo, "n1")
        fun check() = with(vm.state.value) {
            assertEquals(listOf(sent), deliveries)
            assertEquals("LISA", detail?.summary?.peerName)
            assertEquals("Say hello", detail?.summary?.title)
            assertEquals("Opus", modelLabel)
            assertEquals("starting", this.state)
            assertFalse(emptyKnown)
        }
        check()                 // before anything was read
        runCurrent()
        check()                 // the database has no detail yet: that must not wipe it
        repo.messageFlow.emit(emptyList())
        runCurrent()
        check()
        repo.detailFlow.value = ConversationDetail(conv("n1", state = "working"))
        runCurrent()
        assertEquals("Title n1", vm.state.value.detail?.summary?.title)
        assertNull(open(unread(), "n1").state.value.detail)   // handed over once
    }

    @Test fun emptyIsSaidOnlyWhenDetailsAndMessagesWereRead() = runTest(dispatcher) {
        val repo = unread()
        val vm = open(repo)
        fun waited(): Boolean { advanceTimeBy(5_000); runCurrent(); return vm.state.value.emptyKnown }
        assertFalse(vm.state.value.emptyKnown)
        assertFalse(waited())
        repo.detailFlow.value = ConversationDetail(conv("c1"))
        assertFalse(waited())                    // messages not read
        repo.messageFlow.emit(emptyList())
        runCurrent()
        assertFalse(vm.state.value.emptyKnown)   // the Mac's own page follows the stored one
        assertTrue(waited())
    }

    @Test fun emptyIsSaidWhenTheMacIsAwayAndNothingIsStored() = runTest(dispatcher) {
        val repo = unread()
        repo.messageFlow.emit(emptyList())
        val vm = open(repo, status = FakeServerStatus(ConnectionState.MAC_OFF))
        advanceUntilIdle()
        assertTrue(vm.state.value.emptyKnown)
    }

    @Test fun titleAndModelComeFromTheListUntilTheDetailIsRead() = runTest(dispatcher) {
        val vm = open(unread(listOf(conv("c1").copy(model = "opus"))))
        advanceUntilIdle()
        assertEquals("Title c1", vm.state.value.detail?.summary?.title)
        assertEquals("Opus", vm.state.value.modelLabel)
    }

    @Test fun startNewChatHandsTheMessageOver() = runTest(dispatcher) {
        val repo = repo().apply { startResult = SendResult.Sent(null, "n2") }
        repo.show(delivery("k1", DeliveryStage.FAILED, text = "please continue", notRunning = true))
        val vm = chat(repo)
        vm.startNewChat("k1")
        advanceUntilIdle()
        val h = ChatHandoff.take("n2")!!
        assertEquals("please continue", h.delivery.text)
        assertEquals("n2", h.delivery.conversationId)
        assertEquals(DeliveryStage.DELIVERED, h.delivery.stage)
        assertEquals("p1", h.agentName)
    }

    // ---- scroll targets are counted in the rows the list draws, not in messages ----

    private fun user(id: String, text: String = "hi") = MessageEntry(id, MessageKinds.USER, "2026-10-28T10:00:01Z", text)
    private fun machine(id: String) = MessageEntry(id, MessageKinds.MACHINE, "2026-10-28T10:00:02Z", "x", machine = MachineInfo("teammate", "wp-1", "step $id"))

    @Test fun scrollTargetWithMachineRunAtTheEndIsTheLastRowDrawn() {
        val items = chatItems(listOf(user("u1"), user("u2")) + (1..40).map { machine("m$it") })
        assertEquals(3, items.size)
        // older button, 3 transcript rows, 1 delivery, end spacer
        val rows = ChatRows(older = true, note = false, transcript = items.size, deliveries = 1)
        assertEquals(1, rows.firstTranscript)
        assertEquals(5, rows.end)
        assertEquals("m40", newestId(items))
        assertEquals("m41", newestId(chatItems(listOf(user("u1"), user("u2")) + (1..41).map { machine("m$it") })))
    }

    @Test fun markupOnlyMessagesAreNoNews() {
        val before = chatItems(listOf(user("u1")))
        val after = chatItems(listOf(user("u1"), user("r1", "<system-reminder>x</system-reminder>")))
        assertEquals("u1", newestId(before))
        assertEquals(newestId(before), newestId(after))
        assertNull(newestId(emptyList()))
    }

    @Test fun emptyChatScrollTargets() {
        assertEquals(0, ChatRows(older = false, note = false, transcript = 0, deliveries = 0).end)
        assertEquals(2, ChatRows(older = false, note = true, transcript = 0, deliveries = 1).end)
    }

    @Test fun bottomIsTheLastRowDrawn() {
        assertTrue(atBottom(lastVisibleIndex = 5, totalRows = 6))
        assertFalse(atBottom(lastVisibleIndex = 4, totalRows = 6))
        assertTrue(atBottom(lastVisibleIndex = -1, totalRows = 0))
    }

    @Test fun rowOfFindsAMessageAlsoInsideAFoldedRun() {
        val items = chatItems(listOf(user("u1"), machine("m1"), machine("m2"), user("u2")))
        assertEquals(1, rowOf(items, "m2"))
        assertEquals(2, rowOf(items, "u2"))
        assertEquals(-1, rowOf(items, "gone"))
    }

    @Test fun toolResultsFoldUntilExpanded() = runTest(dispatcher) {
        val repo = repo()
        repo.base.messageMap.value = mapOf(
            "c1" to listOf(
                MessageEntry("m2", MessageKinds.TOOL_USE, "2026-10-28T10:00:02Z", "ls", toolUseId = "t1"),
                MessageEntry("m1", MessageKinds.USER, "2026-10-28T10:00:01Z", "hi", source = Sources.PHONE),
                MessageEntry("m3", MessageKinds.TOOL_RESULT, "2026-10-28T10:00:03Z", "a b c", toolUseId = "t1"),
                MessageEntry("m4", MessageKinds.THINKING, "2026-10-28T10:00:04Z", "hmm"),
            ),
        )
        val vm = chat(repo)
        assertEquals(listOf("m1", "m2", "m3", "m4"), vm.state.value.messages.map { it.id })
        assertEquals(listOf("m1", "m2"), vm.state.value.visibleMessages.map { it.id })
        vm.toggleTool("m2")
        vm.toggleThinking()
        assertEquals(listOf("m1", "m2", "m3", "m4"), vm.state.value.visibleMessages.map { it.id })
    }

    @Test fun modelLabelComesFromSummaryAndAgentSkillsAreFetched() = runTest(dispatcher) {
        val repo = repo()
        repo.base.details.value = repo.base.details.value.mapValues { (_, d) -> d.copy(summary = d.summary.copy(model = "opus")) }
        val vm = chat(repo)
        assertEquals("Opus", vm.state.value.modelLabel)
        assertEquals(listOf("p1"), repo.base.skillRequests.distinct())
    }

    @Test fun defaultModelLabelWhenSummaryHasNone() = runTest(dispatcher) {
        assertEquals("Default", chat(repo()).state.value.modelLabel)
    }

    @Test fun changeModelSwitchesLabelAtOnceAndToastsOnSuccess() = runTest(dispatcher) {
        val repo = repo()
        val vm = chat(repo)
        vm.changeModel("sonnet")
        assertEquals("Sonnet", vm.state.value.modelLabel)
        advanceUntilIdle()
        assertEquals(listOf("c1" to "sonnet"), repo.modelSets)
        assertEquals("Switched to Sonnet", vm.state.value.toast?.message)
        assertEquals("sonnet", vm.state.value.modelId)
        vm.changeModel("sonnet")   // same pick: nothing sent
        advanceUntilIdle()
        assertEquals(1, repo.modelSets.size)
    }

    @Test fun changeModelRevertsLabelAndShowsTheErrorOnFailure() = runTest(dispatcher) {
        val repo = repo().apply { modelResult = SendResult.Failed("the chat is not running", notRunning = true) }
        val vm = chat(repo)
        vm.changeModel("opus")
        advanceUntilIdle()
        assertEquals("Default", vm.state.value.modelLabel)
        assertEquals("the chat is not running", vm.state.value.toast?.message)
    }

    // ---- the microphone stops only when the user stops it ----

    @Test fun neitherAPauseNorTimeEndsARecording() = runTest(dispatcher) {
        val repo = repo()
        val voice = FakeVoiceEngine()
        val vm = chat(repo, voice)
        vm.startListening()
        voice.pause()
        advanceTimeBy(30 * 60_000L)
        assertTrue(vm.state.value.recording is RecordingState.Listening)
        assertTrue(repo.sends.isEmpty())
        vm.stopListening()
        advanceUntilIdle()
        assertEquals(listOf(Triple("c1", "fake transcript", Sources.VOICE)), repo.sends)
        assertEquals(1, voice.turns)
    }

    @Test fun aRecordingThatBreaksOffKeepsTheWordsAndSendsNothing() = runTest(dispatcher) {
        for (how in listOf("engine", "left the app")) {
            val repo = repo()
            val voice = FakeVoiceEngine()
            val vm = chat(repo, voice)
            vm.startListening()
            runCurrent()
            if (how == "engine") voice.breakOff() else vm.leave()
            advanceUntilIdle()
            assertEquals(how, "fake transcript", vm.state.value.composer)
            assertEquals(how, RecordingState.Idle, vm.state.value.recording)
            assertTrue(how, repo.sends.isEmpty())
        }
    }

    @Test fun aSpokenMessageTakesTheTypedTextAndThePhotosAlong() = runTest(dispatcher) {
        val repo = repo()
        val vm = chat(repo)
        vm.setComposer("look:")
        vm.addImages(listOf(photo("a")))
        vm.startListening()
        vm.stopListening()
        advanceUntilIdle()
        assertEquals(listOf(Triple("c1", "look: fake transcript", Sources.VOICE)), repo.sends)
        assertEquals(listOf(listOf(photo("a").attachment)), repo.sentImages)
        assertEquals("", vm.state.value.composer)
        assertTrue(vm.state.value.attachments.isEmpty())
    }

    @Test fun sendWhileRecordingSendsWhatWasSaidAtOnce() = runTest(dispatcher) {
        val repo = repo()
        val vm = chat(repo)
        vm.startListening()
        vm.send()
        runCurrent()
        assertEquals("fake transcript", repo.sends.single().second)
    }

    @Test fun aMessageWithPhotosCanMoveToANewChat() = runTest(dispatcher) {
        val repo = repo()
        repo.show(delivery("k1", DeliveryStage.FAILED, text = "look", notRunning = true, imageCount = 1))
        val vm = chat(repo)
        vm.startNewChat("k1")      // the photos are gone: nothing may be dropped silently
        advanceUntilIdle()
        assertTrue(repo.modelStarts.isEmpty())
        repo.base.heldImages["k1"] = listOf(photo("a").attachment)
        vm.startNewChat("k1")
        advanceUntilIdle()
        assertEquals(listOf(listOf(photo("a").attachment)), repo.base.startedImages)
    }
}
