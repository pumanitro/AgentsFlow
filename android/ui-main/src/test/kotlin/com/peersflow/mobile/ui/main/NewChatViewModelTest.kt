package com.peersflow.mobile.ui.main

import com.peersflow.mobile.wire.PeerSummary
import com.peersflow.mobile.wire.SendResult
import com.peersflow.mobile.wire.Sources
import com.peersflow.mobile.wire.VoicePrefs
import com.peersflow.mobile.wire.fakes.AlwaysAllowGate
import com.peersflow.mobile.wire.fakes.FakeServerStatus
import com.peersflow.mobile.wire.fakes.FakeVoiceEngine
import com.peersflow.mobile.wire.fakes.InMemoryConversationRepository
import com.peersflow.mobile.wire.fakes.InMemorySessionStore
import com.peersflow.mobile.wire.fakes.SilentAudioSource
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import org.junit.After
import org.junit.Assert.assertEquals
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
        assertEquals(emptyList<String>(), r.base.skillRequests)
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

    @Test fun sentWithoutIdOrDuplicateGoesBackWithChatStarted() = runTest(dispatcher) {
        for (res in listOf(SendResult.Sent("x"), SendResult.Duplicate)) {
            val r = repo().apply { startResult = res }
            val vm = draft(r)
            vm.setText("go")
            vm.send()
            advanceUntilIdle()
            assertEquals(NewChatExit.Back(NewChatViewModel.STARTED), vm.state.value.exit)
        }
    }

    @Test fun queuedGoesBackSayingTheModelIsLost() = runTest(dispatcher) {
        val r = repo().apply { startResult = SendResult.Queued("o1") }
        val vm = draft(r)
        vm.setText("go")
        vm.send()
        advanceUntilIdle()
        assertEquals(NewChatExit.Back("Saved — it starts when the Mac is back (on the default model)"), vm.state.value.exit)
    }

    @Test fun failedKeepsTextAndShowsMessage() = runTest(dispatcher) {
        val r = repo().apply { startResult = SendResult.Failed("Mac said no") }
        val vm = draft(r)
        vm.setText("go")
        vm.send()
        advanceUntilIdle()
        assertEquals("Mac said no", vm.state.value.toast?.message)
        assertEquals("go", vm.state.value.text)
        assertNull(vm.state.value.exit)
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
}
