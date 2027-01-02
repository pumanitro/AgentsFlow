package com.peersflow.mobile.services

import com.peersflow.mobile.wire.ConnectionState
import com.peersflow.mobile.wire.ConversationRepository
import com.peersflow.mobile.wire.AudioSource
import com.peersflow.mobile.wire.ConversationSummary
import com.peersflow.mobile.wire.ListenHandle
import com.peersflow.mobile.wire.PeerSummary
import com.peersflow.mobile.wire.SendResult
import com.peersflow.mobile.wire.Session
import com.peersflow.mobile.wire.SttConfig
import com.peersflow.mobile.wire.SttResult
import com.peersflow.mobile.wire.TtsHandle
import com.peersflow.mobile.wire.VoiceEngine
import com.peersflow.mobile.wire.VoicePrefs
import com.peersflow.mobile.wire.fakes.FakeServerStatus
import com.peersflow.mobile.wire.fakes.FakeVoiceEngine
import com.peersflow.mobile.wire.fakes.InMemoryConversationRepository
import com.peersflow.mobile.wire.fakes.InMemorySessionStore
import com.peersflow.mobile.ui.main.ComposerImage
import com.peersflow.mobile.ui.main.RecordingState
import com.peersflow.mobile.wire.fakes.SilentAudioSource
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.launch
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

/** Records the arguments the in-memory fake drops (kind, spokenAt, source); answers [result]. */
private class RecordingRepository(
    val inner: InMemoryConversationRepository,
    var result: SendResult = SendResult.Sent("fake"),
) : ConversationRepository by inner {
    data class StartChat(val peerId: String, val prompt: String, val kind: String, val spokenAt: String?, val source: String, val model: String? = null)
    data class Send(val id: String, val text: String, val source: String)

    val starts = mutableListOf<StartChat>()
    val sends = mutableListOf<Send>()
    val images = mutableListOf<List<com.peersflow.mobile.wire.ImageAttachment>>()

    override suspend fun startChat(peerId: String, prompt: String, kind: String, spokenAt: String?, source: String, model: String?, clientId: String?, images: List<com.peersflow.mobile.wire.ImageAttachment>): SendResult {
        this.images += images
        return startChat(peerId, prompt, kind, spokenAt, source, model)
    }

    override suspend fun startChat(peerId: String, prompt: String, kind: String, spokenAt: String?, source: String): SendResult {
        starts += StartChat(peerId, prompt, kind, spokenAt, source)
        return result
    }

    // `by inner` would forward the 6-argument overload straight to inner, bypassing the record above.
    override suspend fun startChat(peerId: String, prompt: String, kind: String, spokenAt: String?, source: String, model: String?): SendResult {
        starts += StartChat(peerId, prompt, kind, spokenAt, source, model)
        return result
    }

    override suspend fun send(id: String, text: String, source: String, images: List<com.peersflow.mobile.wire.ImageAttachment>): SendResult {
        this.images += images
        sends += Send(id, text, source)
        return result
    }
}

/** A microphone the test speaks into: [say] shows words, [pause] ends the utterance. Reads the audio source like the real engine. */
private class ScriptedVoice(private val scope: CoroutineScope) : VoiceEngine {
    override val vocabulary = MutableStateFlow<List<String>>(emptyList())
    var transcript = ""
    var provider = "openai-live"
    var turns = 0
    var openHandles = 0
    var failure: String? = null

    /** Android's view of the microphone; [giveUp] ends the recording without telling the overlay, as the phone's recogniser does. */
    var recording = false
    private var partial: (String) -> Unit = {}
    private var end = MutableSharedFlow<Unit>(replay = 1)

    override fun listen(config: SttConfig, source: AudioSource, onPartial: (String) -> Unit): ListenHandle {
        turns++
        transcript = ""
        openHandles++
        recording = true
        partial = onPartial
        end = MutableSharedFlow(replay = 1)
        val mine = end
        val pump = scope.launch { source.frames().collect {} }
        var open = true
        fun release() { if (open) { open = false; openHandles--; recording = false; pump.cancel() } }
        return object : ListenHandle {
            override val endOfSpeech = mine
            override suspend fun finish(): SttResult { release(); failure?.let { throw IllegalStateException(it) }; return SttResult(transcript, "pl", provider, 0) }
            override fun cancel() = release()
        }
    }

    fun say(text: String) { transcript = text; partial(text) }
    fun giveUp(error: String? = null) { recording = false; failure = error }
    fun pause() { end.tryEmit(Unit) }

    override suspend fun speak(text: String, cacheKey: String?): TtsHandle = throw UnsupportedOperationException()
}

/** 20 ms frames forever: quiet, or loud while [loud]. */
private class RoomAudio(var loud: Boolean = false) : AudioSource {
    override val sampleRate = 24_000
    override fun frames(): Flow<ShortArray> = flow {
        while (true) {
            emit(ShortArray(sampleRate / 50) { if (loud) 8_000 else 0 })
            delay(20)
        }
    }
}

@OptIn(ExperimentalCoroutinesApi::class)
class HiLisaViewModelTest {
    private val dispatcher = StandardTestDispatcher()
    private val lisa = PeerSummary("peer-lisa", "LISA", "/Users/x/lisa")
    private val other = PeerSummary("peer-other", "Atlas", "/Users/x/atlas")
    private val paired = Session("http://10.0.2.2:47821", "tok", "dev1", listOf("all"), "iMac", null, 0L)

    private lateinit var inner: InMemoryConversationRepository
    private lateinit var repo: RecordingRepository

    @Before fun setUp() {
        Dispatchers.setMain(dispatcher)
        inner = InMemoryConversationRepository(initialPeers = listOf(other, lisa))
        repo = RecordingRepository(inner)
    }

    @After fun tearDown() {
        VoiceTurn.speaking.value = false
        VoiceTurn.micOpen.value = false
        Dispatchers.resetMain()
    }

    private val opened = mutableListOf<HiLisaViewModel>()

    /** Closes every overlay at the end: one that still listens would keep the virtual clock running for ever. */
    private fun vmTest(body: suspend TestScope.() -> Unit) = runTest(dispatcher) {
        try { body() } finally { opened.forEach { it.cancelAndClose() } }
    }

    private fun vm(session: InMemorySessionStore = InMemorySessionStore(paired)) =
        HiLisaViewModel(repo, session, FakeVoiceEngine(), FakeServerStatus(ConnectionState.ONLINE), SilentAudioSource(), clock = { 1_761_652_800_000L }).also { opened += it }

    private fun summary(id: String, kind: String, state: String) = ConversationSummary(
        id = id, peerId = lisa.id, peerName = "LISA", title = "Voice chat $id", state = state, chatKind = kind,
        createdAt = "2026-10-28T08:00:00Z", updatedAt = "2026-10-28T08:0${id.length % 10}:00Z",
    )

    @Test fun listensConfirmsAndStartsAVoiceChatAfterTheCountdown() = vmTest {
        val vm = vm()
        vm.start("tile")
        runCurrent()
        assertTrue(vm.state.value.phase is Phase.Listening)
        vm.tapToStop()
        runCurrent()
        assertEquals(Phase.Confirm("fake transcript", 2, Target.NewChat(lisa.id, "LISA")), vm.state.value.phase)
        advanceTimeBy(1_000); runCurrent()
        assertEquals(1, (vm.state.value.phase as Phase.Confirm).secondsLeft)
        assertTrue(repo.starts.isEmpty())
        advanceTimeBy(1_100); runCurrent()
        val call = repo.starts.single()
        assertEquals(lisa.id, call.peerId)
        assertEquals("fake transcript", call.prompt)
        assertEquals("voice", call.kind)
        assertEquals("voice", call.source)
        assertNotNull(call.spokenAt)
        assertEquals("LISA is on it · new chat", (vm.state.value.phase as Phase.Done).message)
        advanceTimeBy(1_600); runCurrent()
        assertTrue(vm.state.value.closeRequested)
    }

    @Test fun cancelDuringConfirmGoesToTypingAndSendsNothing() = vmTest {
        val vm = vm()
        vm.start()
        runCurrent()
        vm.tapToStop()
        runCurrent()
        assertTrue(vm.state.value.phase is Phase.Confirm)
        vm.cancel()
        advanceTimeBy(10_000); runCurrent()
        assertEquals(Phase.Typing("fake transcript"), vm.state.value.phase)
        assertTrue(repo.starts.isEmpty())
        assertTrue(repo.sends.isEmpty())
    }

    @Test fun continueRoutesToTheLiveVoiceChat() = vmTest {
        inner.summaryList.value = listOf(
            summary("c-chat", "chat", "working"),
            summary("c-done", "voice", "done"),
            summary("c-voice", "voice", "working"),
        )
        val vm = vm()
        vm.start()
        runCurrent()
        assertTrue(vm.state.value.canContinue)
        vm.setTarget(Target.Continue("c-voice", "Voice chat c-voice"))
        vm.tapToStop()
        runCurrent()
        vm.send()
        runCurrent()
        assertEquals(listOf(RecordingRepository.Send("c-voice", "fake transcript", "voice")), repo.sends)
        assertTrue(repo.starts.isEmpty())
    }

    @Test fun noLiveVoiceChatMeansNoContinue() = vmTest {
        inner.summaryList.value = listOf(summary("c-done", "voice", "done"), summary("c-chat", "chat", "working"))
        val vm = vm()
        vm.start()
        runCurrent()
        assertEquals(false, vm.state.value.canContinue)
    }

    @Test fun queuedSendSaysSaved() = vmTest {
        repo.result = SendResult.Queued("ob-1")
        val vm = vm()
        vm.start(typed = "remind me at five")
        runCurrent()
        assertEquals(Phase.Typing("remind me at five"), vm.state.value.phase)
        vm.send("remind me at five")
        runCurrent()
        val done = vm.state.value.phase as Phase.Done
        assertEquals("Saved — it will start when the Mac is back", done.message)
        assertEquals("remind me at five", repo.starts.single().prompt)
    }

    @Test fun failedSendStaysOpen() = vmTest {
        repo.result = SendResult.Failed("boom")
        val vm = vm()
        vm.start(typed = "x")
        runCurrent()
        vm.send("x")
        advanceTimeBy(5_000); runCurrent()
        assertTrue(vm.state.value.phase is Phase.Done)
        assertEquals(false, vm.state.value.closeRequested)
        vm.retry()
        assertEquals(Phase.Typing("x"), vm.state.value.phase)
    }

    @Test fun unpairedPhoneShowsAnError() = vmTest {
        val vm = vm(InMemorySessionStore(null))
        vm.start()
        runCurrent()
        assertEquals(Phase.Error("Pair the phone first"), vm.state.value.phase)
    }

    @Test fun noPeersShowsAnError() = vmTest {
        inner.peerList.value = emptyList()
        val vm = vm()
        vm.start()
        runCurrent()
        assertEquals(Phase.Error("No peers yet"), vm.state.value.phase)
    }

    @Test fun micDeniedOpensTypedMode() = vmTest {
        val vm = vm()
        vm.start(micAllowed = false)
        runCurrent()
        assertEquals(Phase.Typing(""), vm.state.value.phase)
        assertNotNull(vm.state.value.notice)
    }

    @Test fun defaultTargetIsLisa() = vmTest {
        val vm = vm()
        vm.start(typed = "x")
        runCurrent()
        assertEquals(Target.NewChat(lisa.id, "LISA"), vm.state.value.target)
        assertEquals(listOf(other, lisa), vm.state.value.peers)
    }

    @Test fun settingsVoicePeerWins() = vmTest {
        val vm = vm(InMemorySessionStore(paired, VoicePrefs(voicePeerId = other.id)))
        vm.start(typed = "x")
        runCurrent()
        assertEquals(Target.NewChat(other.id, "Atlas"), vm.state.value.target)
    }

    @Test fun pickPeerChangesTargetAndDoneMessageButNotTheSavedDefault() = vmTest {
        val store = InMemorySessionStore(paired)
        val vm = vm(store)
        vm.start(typed = "ship it")
        runCurrent()
        vm.pickPeer(other.id)
        assertEquals(Target.NewChat(other.id, "Atlas"), vm.state.value.target)
        vm.send("ship it")
        runCurrent()
        assertEquals(other.id, repo.starts.single().peerId)
        assertEquals("Atlas is on it · new chat", (vm.state.value.phase as Phase.Done).message)
        assertEquals(null, store.prefs.value.voicePeerId)
    }

    @Test fun pickPeerReplacesContinueTarget() = vmTest {
        inner.summaryList.value = listOf(summary("c-voice", "voice", "working"))
        val vm = vm()
        vm.start(typed = "x")
        runCurrent()
        vm.toggleContinue()
        assertTrue(vm.state.value.target is Target.Continue)
        vm.pickPeer(other.id)
        assertEquals(Target.NewChat(other.id, "Atlas"), vm.state.value.target)
    }

    @Test fun pickPeerDuringCountdownCancelsIt() = vmTest {
        val vm = vm()
        vm.start()
        runCurrent()
        vm.tapToStop()
        runCurrent()
        assertTrue(vm.state.value.phase is Phase.Confirm)
        vm.pickPeer(other.id)
        advanceTimeBy(10_000); runCurrent()
        assertEquals(Phase.Typing("fake transcript"), vm.state.value.phase)
        assertTrue(repo.starts.isEmpty())
    }

    @Test fun pickModelDuringCountdownCancelsItAndSavesChatModel() = vmTest {
        val store = InMemorySessionStore(paired)
        val vm = vm(store)
        vm.start()
        runCurrent()
        vm.tapToStop()
        runCurrent()
        vm.pickModel("opus")
        advanceTimeBy(10_000); runCurrent()
        assertEquals(Phase.Typing("fake transcript"), vm.state.value.phase)
        assertTrue(repo.starts.isEmpty())
        assertEquals("opus", vm.state.value.model)
        assertEquals("opus", store.prefs.value.chatModel)
    }

    @Test fun sendPassesModelAndVoiceKind() = vmTest {
        val vm = vm(InMemorySessionStore(paired, VoicePrefs(chatModel = "sonnet")))
        vm.start(typed = "x")
        runCurrent()
        assertEquals("sonnet", vm.state.value.model)
        vm.send("x")
        runCurrent()
        val call = repo.starts.single()
        assertEquals("sonnet", call.model)
        assertEquals("voice", call.kind)
    }

    @Test fun defaultModelSendsNull() = vmTest {
        val vm = vm()
        vm.start(typed = "x")
        runCurrent()
        vm.send("x")
        runCurrent()
        assertEquals(null, repo.starts.single().model)
    }

    @Test fun continueTargetSendsWithoutModel() = vmTest {
        inner.summaryList.value = listOf(summary("c-voice", "voice", "working"))
        val vm = vm()
        vm.start(typed = "x")
        runCurrent()
        vm.pickModel("opus")
        vm.toggleContinue()
        vm.send("x")
        runCurrent()
        assertEquals(listOf(RecordingRepository.Send("c-voice", "x", "voice")), repo.sends)
        assertTrue(repo.starts.isEmpty())
    }

    // ---- the conversation loop after a spoken send ----

    private fun loopVm(voice: VoiceEngine, audio: AudioSource = SilentAudioSource(), connection: ConnectionState = ConnectionState.ONLINE, micOpen: () -> Boolean = { true }) =
        HiLisaViewModel(repo, InMemorySessionStore(paired), voice, FakeServerStatus(connection), audio, clock = { 1_761_652_800_000L }, micOpen = micOpen).also { opened += it }

    private fun TestScope.sayAndSend(voice: ScriptedVoice, text: String) {
        voice.say(text)
        voice.pause()
        runCurrent()
        advanceTimeBy(2_000); runCurrent()
    }

    /** Runs one spoken message that creates chat "c-new" and waits until the microphone is open again. */
    private fun TestScope.openLoop(vm: HiLisaViewModel, voice: ScriptedVoice) {
        repo.result = SendResult.Sent(null, "c-new")
        vm.start("side-button")
        runCurrent()
        sayAndSend(voice, "first")
        advanceTimeBy(1_500); runCurrent()
    }

    @Test fun spokenSendListensAgainForTheSameChat() = vmTest {
        val voice = ScriptedVoice(backgroundScope)
        val vm = loopVm(voice)
        openLoop(vm, voice)
        assertEquals("first", repo.starts.single().prompt)
        assertEquals(Phase.Listening(""), vm.state.value.phase)
        assertTrue(vm.state.value.followUp)
        assertEquals(false, vm.state.value.closeRequested)
        assertEquals(2, voice.turns)
        assertEquals(Target.Continue("c-new", "first"), vm.state.value.target)

        // A list that does not know the new chat yet, or shows another live one, does not move the target.
        inner.summaryList.value = listOf(summary("c-other", "voice", "working"))
        runCurrent()
        assertEquals("c-new", (vm.state.value.target as Target.Continue).conversationId)

        sayAndSend(voice, "second")
        assertEquals(listOf(RecordingRepository.Send("c-new", "second", "voice")), repo.sends)
        assertEquals(1, repo.starts.size)
        advanceTimeBy(1_500); runCurrent()
        assertEquals(3, voice.turns)
        vm.cancelAndClose()
    }

    @Test fun eightSecondsWithoutSpeechCloseTheLoop() = vmTest {
        val voice = ScriptedVoice(backgroundScope)
        val vm = loopVm(voice)
        openLoop(vm, voice)
        advanceTimeBy(7_900); runCurrent()
        assertEquals(false, vm.state.value.closeRequested)
        assertTrue(VoiceTurn.micOpen.value)
        advanceTimeBy(200); runCurrent()
        assertTrue(vm.state.value.closeRequested)
        assertEquals(0, voice.openHandles)
        assertEquals(false, VoiceTurn.micOpen.value)
        assertTrue(repo.sends.isEmpty())
    }

    @Test fun firstListenNeverClosesOnSilence() = vmTest {
        val voice = ScriptedVoice(backgroundScope)
        val vm = loopVm(voice)
        vm.start()
        advanceTimeBy(60_000); runCurrent()
        assertEquals(Phase.Listening(""), vm.state.value.phase)
        assertEquals(false, vm.state.value.closeRequested)
        vm.cancel()
    }

    @Test fun talkingWithoutLiveWordsKeepsTheLoopOpen() = vmTest {
        val voice = ScriptedVoice(backgroundScope)
        val room = RoomAudio()
        val vm = loopVm(voice, room)
        openLoop(vm, voice)
        advanceTimeBy(6_000)
        room.loud = true
        advanceTimeBy(6_000)
        room.loud = false
        advanceTimeBy(7_000); runCurrent()
        assertEquals(false, vm.state.value.closeRequested)
        advanceTimeBy(1_600); runCurrent()
        assertTrue(vm.state.value.closeRequested)
    }

    @Test fun wordsFollowedByAPauseAreSentEvenWithoutAnEndOfSpeechSignal() = vmTest {
        val voice = ScriptedVoice(backgroundScope)
        val vm = loopVm(voice)
        openLoop(vm, voice)
        voice.say("and tomorrow")
        advanceTimeBy(3_000); runCurrent()
        assertEquals("and tomorrow", (vm.state.value.phase as Phase.Confirm).text)
        vm.cancel()
    }

    @Test fun noiseInTheLoopListensAgainThenGivesUp() = vmTest {
        val voice = ScriptedVoice(backgroundScope)
        val vm = loopVm(voice)
        openLoop(vm, voice)
        voice.transcript = ""
        repeat(2) {
            voice.pause(); runCurrent()
            assertEquals(Phase.Listening(""), vm.state.value.phase)
            assertEquals(false, vm.state.value.closeRequested)
        }
        voice.pause(); runCurrent()
        assertTrue(vm.state.value.closeRequested)
    }

    @Test fun typedSendClosesEvenWhenTheChatIsKnown() = vmTest {
        repo.result = SendResult.Sent(null, "c-new")
        val voice = ScriptedVoice(backgroundScope)
        val vm = loopVm(voice)
        vm.start(typed = "x")
        runCurrent()
        vm.send("x")
        advanceTimeBy(1_400); runCurrent()
        assertEquals(false, vm.state.value.closeRequested)
        advanceTimeBy(200); runCurrent()
        assertTrue(vm.state.value.closeRequested)
        assertEquals(0, voice.turns)
        assertEquals(false, vm.state.value.followUp)
    }

    @Test fun spokenSendSavedForLaterCloses() = vmTest {
        repo.result = SendResult.Queued("ob-1")
        val voice = ScriptedVoice(backgroundScope)
        val vm = loopVm(voice)
        vm.start()
        runCurrent()
        sayAndSend(voice, "later")
        advanceTimeBy(1_600); runCurrent()
        assertTrue(vm.state.value.closeRequested)
        assertEquals(1, voice.turns)
    }

    @Test fun microphoneDoesNotReopenInTheBackground() = vmTest {
        repo.result = SendResult.Sent(null, "c-new")
        val voice = ScriptedVoice(backgroundScope)
        val vm = loopVm(voice)
        vm.start()
        runCurrent()
        sayAndSend(voice, "first")
        vm.onHidden()
        advanceTimeBy(1_600); runCurrent()
        assertEquals(1, voice.turns)
        assertTrue(vm.state.value.closeRequested)
    }

    @Test fun microphoneWaitsUntilAConclusionHasBeenReadOut() = vmTest {
        val voice = ScriptedVoice(backgroundScope)
        val vm = loopVm(voice)
        VoiceTurn.speaking.value = true
        openLoop(vm, voice)
        advanceTimeBy(5_000); runCurrent()
        assertEquals(1, voice.turns)
        VoiceTurn.speaking.value = false
        runCurrent()
        assertEquals(2, voice.turns)
        vm.cancelAndClose()
    }

    @Test fun aNewStartGoesBackToANewChat() = vmTest {
        val voice = ScriptedVoice(backgroundScope)
        val vm = loopVm(voice)
        openLoop(vm, voice)
        vm.start("tile")
        runCurrent()
        assertEquals(Target.NewChat(lisa.id, "LISA"), vm.state.value.target)
        assertEquals(false, vm.state.value.followUp)
        advanceTimeBy(20_000); runCurrent()
        assertEquals(false, vm.state.value.closeRequested)
        vm.cancel()
    }

    @Test fun phoneRecognitionWhileOnlineSaysCloudSpeechIsOff() = vmTest {
        for ((connection, provider, expected) in listOf(
            Triple(ConnectionState.ONLINE, "on-device", HiLisaViewModel.CLOUD_SPEECH_OFF),
            Triple(ConnectionState.MAC_OFF, "on-device", null),
            Triple(ConnectionState.ONLINE, "openai-file", null),
        )) {
            val voice = ScriptedVoice(backgroundScope).also { it.provider = provider }
            val vm = loopVm(voice, connection = connection)
            vm.start()
            runCurrent()
            voice.say("hello")
            voice.pause()
            runCurrent()
            assertTrue(vm.state.value.phase is Phase.Confirm)
            assertEquals(expected, vm.state.value.notice)
            vm.cancel()
        }
    }

    @Test fun noticeFromTheLiveScreenIsShownOnce() = vmTest {
        val vm = vm()
        vm.start("side-button", notice = "No speech key on the Mac")
        runCurrent()
        assertEquals("No speech key on the Mac", vm.state.value.notice)
        vm.start("side-button")
        runCurrent()
        assertEquals(null, vm.state.value.notice)
    }

    // ---- the card is honest about the microphone ----

    private fun listening(vm: HiLisaViewModel) = vm.state.value.phase is Phase.Listening && vm.state.value.mic == Mic.OPEN

    @Test fun saysListeningOnlyOnceTheMicrophoneIsOpen() = vmTest {
        val voice = ScriptedVoice(backgroundScope)
        var open = false
        val vm = loopVm(voice, micOpen = { open })
        vm.start()
        advanceTimeBy(2_000); runCurrent()
        assertEquals(Mic.OPENING, vm.state.value.mic)
        open = true
        advanceTimeBy(300); runCurrent()
        assertTrue(listening(vm))
        vm.cancel()
    }

    @Test fun recogniserGivingUpEarlyListensAgainThenSaysItStopped() = vmTest {
        val voice = ScriptedVoice(backgroundScope)
        val vm = loopVm(voice, micOpen = { voice.recording })
        vm.start()
        advanceTimeBy(5_000); runCurrent()
        assertTrue(listening(vm))
        voice.giveUp()
        advanceTimeBy(1_100); runCurrent()
        assertEquals(2, voice.turns)   // still within 8 s of silence
        assertTrue(listening(vm))
        advanceTimeBy(5_000)
        voice.giveUp()
        advanceTimeBy(1_100); runCurrent()
        assertEquals(Phase.Stopped(HiLisaViewModel.NOTHING_HEARD), vm.state.value.phase)
        assertEquals(2, voice.turns)
        assertEquals(false, VoiceTurn.micOpen.value)
        assertEquals(false, vm.state.value.closeRequested)

        vm.talkAgain()
        advanceTimeBy(300); runCurrent()
        assertTrue(listening(vm))
        assertEquals(3, voice.turns)
        vm.cancel()
    }

    @Test fun recogniserErrorIsRetriedThenShown() = vmTest {
        val voice = ScriptedVoice(backgroundScope)
        val vm = loopVm(voice, micOpen = { voice.recording })
        vm.start()
        repeat(3) {
            advanceTimeBy(300); runCurrent()
            assertTrue(listening(vm))
            voice.giveUp("NETWORK")
            advanceTimeBy(800); runCurrent()
        }
        assertEquals(Phase.Stopped(HiLisaViewModel.RECOGNITION_FAILED), vm.state.value.phase)
        assertEquals(3, voice.turns)
        assertEquals(0, voice.openHandles)
    }

    @Test fun recogniserThatNeverOpensTheMicrophoneEndsInAClearLine() = vmTest {
        val voice = ScriptedVoice(backgroundScope).also { it.failure = "LANGUAGE_UNAVAILABLE" }
        val vm = loopVm(voice, micOpen = { false })
        vm.start()
        advanceTimeBy(20_000); runCurrent()
        assertEquals(Phase.Stopped(HiLisaViewModel.RECOGNITION_FAILED), vm.state.value.phase)
        assertEquals(false, VoiceTurn.micOpen.value)
    }

    @Test fun recogniserEndingAfterWordsSendsThem() = vmTest {
        val voice = ScriptedVoice(backgroundScope)
        val vm = loopVm(voice, micOpen = { voice.recording })
        vm.start()
        advanceTimeBy(1_000)
        voice.say("remind me at five")
        voice.giveUp()
        advanceTimeBy(1_100); runCurrent()
        assertEquals("remind me at five", (vm.state.value.phase as Phase.Confirm).text)
        vm.cancel()
    }

    @Test fun recogniserErrorAfterWordsKeepsTheWords() = vmTest {
        val voice = ScriptedVoice(backgroundScope)
        val vm = loopVm(voice, micOpen = { voice.recording })
        vm.start()
        advanceTimeBy(1_000)
        voice.say("remind me")
        voice.giveUp("NETWORK")
        advanceTimeBy(1_100); runCurrent()
        assertEquals(Phase.Typing("remind me"), vm.state.value.phase)
    }

    @Test fun eightSecondsStillCloseTheLoopWhenTheRecogniserGivesUpInBetween() = vmTest {
        val voice = ScriptedVoice(backgroundScope)
        val vm = loopVm(voice, micOpen = { voice.recording })
        openLoop(vm, voice)
        advanceTimeBy(5_000)
        voice.giveUp()
        advanceTimeBy(1_100); runCurrent()
        assertEquals(3, voice.turns)
        assertTrue(vm.state.value.followUp)
        assertEquals(false, vm.state.value.closeRequested)
        advanceTimeBy(2_300); runCurrent()
        assertTrue(vm.state.value.closeRequested)
        assertEquals(0, voice.openHandles)
    }

    @Test fun recogniserErrorsInTheLoopAreShownNotHidden() = vmTest {
        val voice = ScriptedVoice(backgroundScope)
        val vm = loopVm(voice, micOpen = { voice.recording })
        openLoop(vm, voice)
        repeat(3) {
            advanceTimeBy(300); runCurrent()
            voice.giveUp("NETWORK")
            advanceTimeBy(800); runCurrent()
        }
        assertEquals(Phase.Stopped(HiLisaViewModel.RECOGNITION_FAILED), vm.state.value.phase)
        assertEquals("c-new", (vm.state.value.target as Target.Continue).conversationId)
        assertEquals(false, vm.state.value.closeRequested)
    }

    // ---- the typed card has the shared composer ----

    private val photo = ComposerImage("a", com.peersflow.mobile.wire.ImageAttachment("image/jpeg", "AAAA"))

    @Test fun typedCardSendsPhotosAndKeepsThemWhenItFails() = vmTest {
        repo.result = SendResult.Failed("boom")
        val vm = vm()
        vm.start(typed = "")
        runCurrent()
        assertEquals(listOf(lisa.id), inner.skillRequests)   // the "/" list
        vm.addImages(listOf(photo))
        vm.sendTyped()
        runCurrent()
        vm.retry()
        assertEquals(listOf(photo), vm.state.value.composerState.attachments)
        repo.result = SendResult.Sent("fake")
        vm.sendTyped()
        runCurrent()
        assertEquals(listOf(listOf(photo.attachment), listOf(photo.attachment)), repo.images)
        assertTrue(vm.state.value.attachments.isEmpty())
    }

    @Test fun typedCardDictatesUntilStoppedAndOnlySendSends() = vmTest {
        val vm = vm()
        vm.start(typed = "please")
        runCurrent()
        vm.startDictation()
        advanceTimeBy(30 * 60_000L)
        assertTrue(vm.state.value.recording is RecordingState.Listening)
        vm.stopDictation()
        runCurrent()
        assertEquals(Phase.Typing("please fake transcript"), vm.state.value.phase)
        assertTrue(repo.starts.isEmpty())
        vm.startDictation()
        vm.cancelAndClose()
        assertEquals(RecordingState.Idle, vm.state.value.recording)
        assertEquals(false, VoiceTurn.micOpen.value)
    }
}
