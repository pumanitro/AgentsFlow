package com.peersflow.mobile.ui.main

import androidx.lifecycle.viewModelScope
import com.peersflow.mobile.wire.DeliveryStage
import com.peersflow.mobile.wire.PeerSummary
import com.peersflow.mobile.wire.SendOps
import com.peersflow.mobile.wire.SendResult
import com.peersflow.mobile.wire.Sources
import com.peersflow.mobile.wire.VoicePrefs
import com.peersflow.mobile.wire.fakes.AlwaysAllowGate
import com.peersflow.mobile.wire.fakes.FakeServerStatus
import com.peersflow.mobile.wire.fakes.FakeVoiceEngine
import com.peersflow.mobile.wire.fakes.InMemoryConversationRepository
import com.peersflow.mobile.wire.fakes.InMemorySessionStore
import com.peersflow.mobile.wire.fakes.SilentAudioSource
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.cancel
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
class NewChatViewModelTest {
    private val dispatcher = StandardTestDispatcher()

    @Before fun setUp() = Dispatchers.setMain(dispatcher)

    @After fun tearDown() = Dispatchers.resetMain()

    private val peers = listOf(PeerSummary("p1", "atlas", "/a"), PeerSummary("lisa", "LISA", "/l"), PeerSummary("p3", "bcfc", "/b"))

    private fun repo(): ScriptedRepo = ScriptedRepo(InMemoryConversationRepository(peers, emptyList()))

    private fun TestScope.draft(
        repo: ScriptedRepo,
        session: InMemorySessionStore = InMemorySessionStore(),
        initialPeerId: String? = null,
        initialModel: String? = null,
        voice: FakeVoiceEngine = FakeVoiceEngine(),
    ) = NewChatViewModel(repo, FakeServerStatus(), session, voice, AlwaysAllowGate, SilentAudioSource(),
        initialPeerId = initialPeerId, initialModel = initialModel).also { advanceUntilIdle() }

    @Test fun defaultAgentIsLisa() = runTest(dispatcher) {
        val r = repo()
        val vm = draft(r)
        assertEquals("lisa", vm.state.value.peerId)
        assertEquals("LISA", vm.state.value.agentName)
        assertEquals(listOf("lisa"), r.base.skillRequests)
    }

    @Test fun savedVoicePeerBeatsLisa() = runTest(dispatcher) {
        val vm = draft(repo(), InMemorySessionStore(initialPrefs = VoicePrefs(voicePeerId = "p1")))
        assertEquals("p1", vm.state.value.peerId)
    }

    @Test fun explicitInitialPeerWins() = runTest(dispatcher) {
        val vm = draft(repo(), InMemorySessionStore(initialPrefs = VoicePrefs(voicePeerId = "p1")), initialPeerId = "p3")
        assertEquals("p3", vm.state.value.peerId)
    }

    @Test fun unknownInitialPeerFallsBackToDefault() = runTest(dispatcher) {
        val vm = draft(repo(), initialPeerId = "gone")
        assertEquals("lisa", vm.state.value.peerId)
    }

    @Test fun pickingAnAgentIsNotSaved() = runTest(dispatcher) {
        val r = repo()
        val session = InMemorySessionStore()
        val vm = draft(r, session)
        vm.pickAgent("p3")
        advanceUntilIdle()
        assertEquals("p3", vm.state.value.peerId)
        assertNull(session.prefs.value.voicePeerId)
        // a later peer-list update keeps the pick
        r.base.peerList.value = peers + PeerSummary("p4", "new", "/n")
        advanceUntilIdle()
        assertEquals("p3", vm.state.value.peerId)
    }

    @Test fun modelStartsFromPrefsOrInitialAndPickSavesIt() = runTest(dispatcher) {
        val session = InMemorySessionStore(initialPrefs = VoicePrefs(chatModel = "sonnet"))
        val vm = draft(repo(), session)
        assertEquals("sonnet", vm.state.value.model)
        assertEquals("Sonnet", vm.state.value.modelLabel)
        vm.pickModel("opus")
        assertEquals("opus", vm.state.value.model)
        assertEquals("opus", session.prefs.value.chatModel)
        val vm2 = draft(repo(), session, initialModel = "haiku")
        assertEquals("haiku", vm2.state.value.model)
    }

    @Test fun sendPassesPeerModelKindAndSourceThenOpensTheChat() = runTest(dispatcher) {
        val r = repo().apply { startResult = SendResult.Sent(null, conversationId = "c9") }
        val vm = draft(r)
        vm.pickModel("opus")
        vm.setText("  check the build  ")
        vm.send()
        advanceUntilIdle()
        assertEquals(listOf(listOf<String?>("lisa", "check the build", "chat", Sources.PHONE, "opus")), r.modelStarts)
        assertEquals(NewChatExit.OpenChat("c9"), vm.state.value.exit)
        vm.consumeExit()
        assertNull(vm.state.value.exit)
    }

    @Test fun defaultModelIsSentAsNull() = runTest(dispatcher) {
        val r = repo()
        val vm = draft(r)
        vm.setText("hi")
        vm.send()
        advanceUntilIdle()
        assertEquals(listOf<String?>(null), r.base.startedModels)
    }

    @Test fun blankTextSendsNothing() = runTest(dispatcher) {
        val r = repo()
        val vm = draft(r)
        vm.setText("   ")
        vm.send()
        advanceUntilIdle()
        assertTrue(r.modelStarts.isEmpty())
    }

    private fun TestScope.sending(r: ScriptedRepo, text: String = "go"): NewChatViewModel {
        r.hold = CompletableDeferred()
        return draft(r).also { it.setText(text); it.send(); runCurrent() }
    }

    @Test fun messageAndStageShowBeforeTheMacAnswers() = runTest(dispatcher) {
        val vm = sending(repo(), "  check the build ")
        val d = vm.state.value.delivery!!
        assertEquals(DeliveryStage.SENDING, d.stage)
        assertEquals("check the build", d.text)
        assertEquals("lisa", d.peerId)
        assertTrue(vm.state.value.sending)
        assertNull(vm.state.value.exit)
    }

    @Test fun stagesFollowTheRepositoryAndTheChatOpensWithoutWaitingForTheAnswer() = runTest(dispatcher) {
        val r = repo()
        val vm = sending(r)
        val id = r.base.clientIds.single()
        r.base.deliveryList.value = listOf(delivery("someone-else", DeliveryStage.RECEIVED, SendOps.SPAWN, "c7"),
            delivery(id, DeliveryStage.RECEIVED, SendOps.SPAWN, null))
        runCurrent()
        assertEquals(DeliveryStage.RECEIVED, vm.state.value.delivery?.stage)
        assertNull(vm.state.value.exit)
        r.base.deliveryList.value = listOf(delivery(id, DeliveryStage.RECEIVED, SendOps.SPAWN, "c9", starting = true))
        runCurrent()
        assertEquals(NewChatExit.OpenChat("c9"), vm.state.value.exit)
        vm.consumeExit()
        r.startResult = SendResult.Sent(null, conversationId = "c9")
        r.hold!!.complete(Unit)
        advanceUntilIdle()
        assertNull(vm.state.value.exit)   // once
    }

    @Test fun messageAgentAndModelAreHandedToTheChat() = runTest(dispatcher) {
        val r = repo()
        r.hold = CompletableDeferred()
        val vm = draft(r)
        vm.pickModel("opus")
        vm.setText("hello there")
        vm.send()
        runCurrent()
        val d = delivery(r.base.clientIds.single(), DeliveryStage.RECEIVED, SendOps.SPAWN, "n3", "lisa", text = "hello there")
        r.base.deliveryList.value = listOf(d)
        runCurrent()
        assertEquals(NewChatExit.OpenChat("n3"), vm.state.value.exit)
        assertEquals(ChatHandoff("n3", d, "LISA", "opus"), ChatHandoff.take("n3"))
        assertNull(ChatHandoff.take("n3"))
    }

    @Test fun leavingDoesNotAbortTheStart() = runTest(dispatcher) {
        val r = repo()
        val vm = sending(r)
        vm.viewModelScope.cancel()
        r.hold!!.complete(Unit)
        advanceUntilIdle()
        assertEquals(1, r.finished)
    }

    @Test fun sentWithoutIdOrDuplicateGoesBackWithChatStarted() = runTest(dispatcher) {
        for (res in listOf(SendResult.Sent("x"), SendResult.Duplicate)) {
            val r = repo().apply { startResult = res }
            val vm = draft(r)
            vm.setText("go")
            vm.send()
            advanceUntilIdle()
            assertEquals(NewChatExit.Back(R.string.newchat_started), vm.state.value.exit)
        }
    }

    @Test fun queuedGoesBackWithTheQueuedWordsAndSaysWhenTheModelIsLost() = runTest(dispatcher) {
        for ((model, words) in listOf("" to R.string.delivery_queued, "opus" to R.string.newchat_queued_default_model)) {
            val r = repo().apply { startResult = SendResult.Queued("o1") }
            val vm = draft(r)
            vm.pickModel(model)
            vm.setText("go")
            vm.send()
            advanceUntilIdle()
            assertEquals(NewChatExit.Back(words), vm.state.value.exit)
        }
    }

    @Test fun failureKeepsTheTextAndRetrySendsTheSameMessage() = runTest(dispatcher) {
        val r = repo().apply { startResult = SendResult.Failed("Directory does not exist") }
        val vm = sending(r)
        val id = r.base.clientIds.single()
        r.base.deliveryList.value = listOf(delivery(id, DeliveryStage.FAILED, SendOps.SPAWN, null, text = "go", error = "Directory does not exist"))
        r.hold!!.complete(Unit)
        advanceUntilIdle()
        with(vm.state.value) {
            assertEquals("go", text)
            assertEquals(DeliveryStage.FAILED, delivery?.stage)
            assertEquals("Directory does not exist", delivery?.error)
            assertFalse(sending)
            assertNull(toast)
            assertNull(exit)
        }
        r.retryResult = SendResult.Sent(null, conversationId = "c9")
        r.hold = CompletableDeferred()
        vm.retry()
        runCurrent()
        assertEquals(DeliveryStage.SENDING, vm.state.value.delivery?.stage)
        assertTrue(vm.state.value.sending)
        r.hold!!.complete(Unit)
        advanceUntilIdle()
        assertEquals(listOf(Triple("retry", id, "")), r.base.commands)
        assertEquals(NewChatExit.OpenChat("c9"), vm.state.value.exit)
    }

    /** `Duplicate` from a retry = the message is already on its way: the stage goes on, nothing claims it is done. */
    @Test fun retryThatIsAlreadyOnItsWayKeepsShowingTheStage() = runTest(dispatcher) {
        val r = repo().apply { startResult = SendResult.Failed("no"); retryResult = SendResult.Duplicate }
        val vm = sending(r)
        val id = r.base.clientIds.single()
        r.base.deliveryList.value = listOf(delivery(id, DeliveryStage.FAILED, SendOps.SPAWN, null, text = "go", error = "no"))
        r.hold!!.complete(Unit)
        advanceUntilIdle()
        r.hold = CompletableDeferred()
        vm.retry()
        runCurrent()
        r.base.deliveryList.value = listOf(delivery(id, DeliveryStage.RECEIVED, SendOps.SPAWN, null, text = "go"))
        r.hold!!.complete(Unit)
        advanceUntilIdle()
        assertNull(vm.state.value.exit)
        assertNull(vm.state.value.toast)
        assertEquals(DeliveryStage.RECEIVED, vm.state.value.delivery?.stage)
        r.base.deliveryList.value = listOf(delivery(id, DeliveryStage.RECEIVED, SendOps.SPAWN, "c9", text = "go"))
        advanceUntilIdle()
        assertEquals(NewChatExit.OpenChat("c9"), vm.state.value.exit)
    }

    @Test fun aFailureTheRepositoryDoesNotListIsShownTooAndRetryUsesTheSameId() = runTest(dispatcher) {
        val r = repo().apply { startResult = SendResult.Failed("Mac said no") }
        val vm = draft(r)
        vm.setText("go")
        vm.send()
        advanceUntilIdle()
        assertEquals("Mac said no", vm.state.value.delivery?.error)
        assertEquals("go", vm.state.value.text)
        r.startResult = SendResult.Sent(null, "c9")
        vm.retry()
        advanceUntilIdle()
        assertEquals(1, r.base.clientIds.distinct().size)
        assertEquals(2, r.modelStarts.size)
        assertEquals(NewChatExit.OpenChat("c9"), vm.state.value.exit)
    }

    @Test fun aFailedStartWithAnIdStaysOnTheDraft() = runTest(dispatcher) {
        val r = repo()
        val vm = sending(r)
        r.base.deliveryList.value = listOf(delivery(r.base.clientIds.single(), DeliveryStage.FAILED, SendOps.SPAWN, "c9", text = "go", error = "no"))
        runCurrent()
        assertNull(vm.state.value.exit)
        assertEquals("go", vm.state.value.text)
    }

    @Test fun sendingAnEditedDraftReplacesTheFailedMessage() = runTest(dispatcher) {
        val r = repo().apply { startResult = SendResult.Failed("no") }
        val vm = draft(r)
        vm.setText("go")
        vm.send()
        advanceUntilIdle()
        val first = r.base.clientIds.single()
        vm.setText("go now")
        r.startResult = SendResult.Sent(null, "c9")
        vm.send()
        advanceUntilIdle()
        assertTrue(Triple("dismiss", first, "") in r.base.commands)
        assertEquals(2, r.base.clientIds.distinct().size)
        assertEquals(NewChatExit.OpenChat("c9"), vm.state.value.exit)
    }

    @Test fun deleteDropsTheFailedMessageAndItsDraft() = runTest(dispatcher) {
        val r = repo().apply { startResult = SendResult.Failed("no") }
        val vm = draft(r)
        vm.setText("go")
        vm.send()
        advanceUntilIdle()
        vm.deleteDelivery()
        advanceUntilIdle()
        assertNull(vm.state.value.delivery)
        assertEquals("", vm.state.value.text)
        assertEquals("dismiss", r.base.commands.single().first)
    }

    @Test fun recordingErrorStaysSixSecondsOrUntilTapped() = runTest(dispatcher) {
        val vm = NewChatViewModel(repo(), FakeServerStatus(), InMemorySessionStore(), FakeVoiceEngine(), AlwaysAllowGate, SilentAudioSource(),
            hasMicPermission = { false }).also { advanceUntilIdle() }
        vm.startListening()
        advanceTimeBy(5_900)
        assertTrue(vm.state.value.recording is RecordingState.Error)
        advanceTimeBy(200)
        assertEquals(RecordingState.Idle, vm.state.value.recording)
        vm.startListening()
        vm.dismissRecordingError()
        assertEquals(RecordingState.Idle, vm.state.value.recording)
    }

    @Test fun dictationAppendsAndSendsNothing() = runTest(dispatcher) {
        val r = repo()
        val vm = draft(r)
        vm.setText("please")
        vm.startListening()
        vm.stopListening()
        runCurrent()
        advanceUntilIdle()
        assertEquals("please fake transcript", vm.state.value.text)
        assertEquals(RecordingState.Idle, vm.state.value.recording)
        assertTrue(r.modelStarts.isEmpty())
    }

    // ---- the same composer as in a chat ----

    @Test fun photosGoWithTheFirstMessageAlsoWithoutText() = runTest(dispatcher) {
        for (text in listOf("what is this", "")) {
            val r = repo().apply { startResult = SendResult.Sent(null, "c9") }
            val vm = draft(r)
            vm.setText(text)
            vm.addImages(listOf(photo("a"), photo("b")))
            vm.removeImage("b")
            assertTrue(vm.state.value.canSend)
            vm.send()
            advanceUntilIdle()
            assertEquals(listOf(listOf(photo("a").attachment)), r.base.startedImages)
            assertEquals(text, r.modelStarts.single()[1])
            assertTrue(vm.state.value.attachments.isEmpty())
            assertEquals(1, ChatHandoff.take("c9")?.delivery?.imageCount)
        }
    }

    @Test fun aFailedStartGivesThePhotosBackAndRetryCarriesThem() = runTest(dispatcher) {
        val r = repo().apply { startResult = SendResult.Failed("no") }
        val vm = draft(r)
        vm.addImages(listOf(photo("a")))
        vm.send()
        advanceUntilIdle()
        assertEquals(listOf("a"), vm.state.value.attachments.map { it.id })
        vm.retry()
        advanceUntilIdle()
        assertEquals(2, r.base.startedImages.size)
        assertEquals(listOf("a"), vm.state.value.attachments.map { it.id })
        vm.deleteDelivery()
        advanceUntilIdle()
        assertTrue(vm.state.value.attachments.isEmpty())
    }

    @Test fun atMostSixPhotos() = runTest(dispatcher) {
        val vm = draft(repo())
        vm.addImages((1..7).map { photo("$it") })
        assertEquals(6, vm.state.value.attachments.size)
        assertEquals(TOO_MANY_PHOTOS, vm.state.value.toast?.message)
    }

    @Test fun neitherAPauseNorTimeEndsARecording() = runTest(dispatcher) {
        val voice = FakeVoiceEngine()
        val vm = draft(repo(), voice = voice)
        vm.startListening()
        voice.pause()
        advanceTimeBy(30 * 60_000L)
        assertTrue(vm.state.value.recording is RecordingState.Listening)
        vm.stopListening()
        advanceUntilIdle()
        assertEquals("fake transcript", vm.state.value.text)
    }
}
