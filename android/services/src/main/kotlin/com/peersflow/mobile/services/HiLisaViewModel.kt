package com.peersflow.mobile.services

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.peersflow.mobile.ui.main.ComposerImage
import com.peersflow.mobile.ui.main.ComposerState
import com.peersflow.mobile.ui.main.Dictation
import com.peersflow.mobile.ui.main.MAX_COMPOSER_IMAGES
import com.peersflow.mobile.ui.main.RecordingState
import com.peersflow.mobile.ui.main.TOO_MANY_PHOTOS
import com.peersflow.mobile.ui.main.appendWords
import com.peersflow.mobile.voice.Vad
import com.peersflow.mobile.wire.AudioSource
import com.peersflow.mobile.wire.ConnectionState
import com.peersflow.mobile.wire.ConversationRepository
import com.peersflow.mobile.wire.ConversationSummary
import com.peersflow.mobile.wire.DefaultAgent
import com.peersflow.mobile.wire.ModelCatalog
import com.peersflow.mobile.wire.ModelOption
import com.peersflow.mobile.wire.PeerSummary
import com.peersflow.mobile.wire.ListenHandle
import com.peersflow.mobile.wire.SendResult
import com.peersflow.mobile.wire.ServerStatusRepository
import com.peersflow.mobile.wire.SessionStore
import com.peersflow.mobile.wire.SkillSummary
import com.peersflow.mobile.wire.Sources
import com.peersflow.mobile.wire.SttConfig
import com.peersflow.mobile.wire.VoiceEngine
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.firstOrNull
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.onEach
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import java.time.Instant
import kotlin.math.max

/** Where the dictated text goes. */
sealed interface Target {
    data class NewChat(val peerId: String, val peerName: String) : Target
    data class Continue(val conversationId: String, val title: String) : Target
}

sealed interface Phase {
    data class Listening(val partial: String) : Phase
    data class Confirm(val text: String, val secondsLeft: Int, val target: Target) : Phase
    object Sending : Phase
    data class Done(val result: SendResult, val message: String) : Phase
    data class Typing(val text: String) : Phase

    /** Nothing records any more; [msg] says why and the card offers to talk again. */
    data class Stopped(val msg: String) : Phase
    data class Error(val msg: String) : Phase
}

/** What the microphone does during [Phase.Listening]; only [OPEN] may be shown as listening. */
enum class Mic { OPENING, OPEN, CLOSED }

data class HiLisaUiState(
    val phase: Phase = Phase.Listening(""),
    val target: Target? = null,
    /** A voice chat is still working/blocked/starting, so "continue last voice chat" is offered. */
    val canContinue: Boolean = false,
    val connection: ConnectionState = ConnectionState.UNPAIRED,
    val source: String = "assist",
    /** One line above the current card (mic denied, nothing heard, why this screen opened, cloud speech off, …). */
    val notice: String? = null,
    /** The microphone opened again after a spoken send: the next words go to the same chat, silence closes the overlay. */
    val followUp: Boolean = false,
    val mic: Mic = Mic.OPENING,
    /** The overlay closes itself: a typed send went out, or nothing more was said. */
    val closeRequested: Boolean = false,
    /** Every agent the new chat can go to (agent picker). */
    val peers: List<PeerSummary> = emptyList(),
    /** Models for the new chat (model picker); never empty. */
    val models: List<ModelOption> = ModelCatalog.FALLBACK,
    /** Model alias for the new chat; "" = the Mac's default. */
    val model: String = "",
    /** Photos, microphone and "/" list of the typed card: the shared composer. */
    val attachments: List<ComposerImage> = emptyList(),
    val recording: RecordingState = RecordingState.Idle,
    val skills: List<SkillSummary> = emptyList(),
) {
    val composerState: ComposerState
        get() = ComposerState((phase as? Phase.Typing)?.text.orEmpty(), attachments, recording, greyed = connection != ConnectionState.ONLINE, skills)
}

/**
 * Hi LISA: listen → confirm with a 2-second countdown → send to the voice peer (new chat) or the last live voice chat.
 * After a spoken send it listens again for the same chat and closes after [SILENCE_CLOSE_MS] without speech.
 * A typed send closes the overlay.
 * [clock] and the Main dispatcher (viewModelScope) are swappable in tests.
 */
class HiLisaViewModel(
    private val repo: ConversationRepository,
    private val session: SessionStore,
    private val voice: VoiceEngine,
    private val status: ServerStatusRepository,
    private val source: AudioSource,
    private val clock: () -> Long = System::currentTimeMillis,
    /** Whether the microphone is really recording for this overlay ([MicProbe]). */
    private val micOpen: () -> Boolean = { true },
    private val hasMicPermission: () -> Boolean = { true },
) : ViewModel() {

    private val _state = MutableStateFlow(HiLisaUiState(connection = status.state.value, model = session.prefs.value.chatModel))
    val state: StateFlow<HiLisaUiState> = _state.asStateFlow()

    private var handle: ListenHandle? = null
    private var listenJob: Job? = null
    private var countdownJob: Job? = null
    private var newChatTarget: Target.NewChat? = null
    private var continueTarget: Target.Continue? = null
    private var finishing = false
    private var watchJob: Job? = null

    /** The chat this overlay session talks to since its first spoken send. */
    private var followed: Target.Continue? = null
    private var summaries: List<ConversationSummary> = emptyList()
    private var emptyTurns = 0

    /** Silence since the last voice, carried over when the microphone has to be opened again. */
    private var quietMs = 0L
    private var visible = true

    /** Counts [start] calls, so a send that finishes after a new start does not touch the new session. */
    private var showing = 0

    /** Set from the capture thread while someone speaks; read and cleared by [watchMic]. */
    @Volatile private var heardVoice = false

    init {
        viewModelScope.launch { status.state.collect { s -> _state.update { it.copy(connection = s) } } }
        viewModelScope.launch { repo.peers().collect { list -> _state.update { it.copy(peers = list) } } }
        viewModelScope.launch {
            repo.summaries().collect { list ->
                summaries = list
                refreshContinue()
            }
        }
        viewModelScope.launch {
            _state.map { if (it.phase is Phase.Typing) peerOf(it.target) else null }.distinctUntilChanged().collectLatest { peerId ->
                if (peerId == null) return@collectLatest
                _state.update { it.copy(skills = emptyList()) }
                val list = try { repo.skills(peerId) } catch (e: CancellationException) { throw e } catch (e: Exception) { emptyList() }
                _state.update { it.copy(skills = list) }
            }
        }
    }

    private fun peerOf(target: Target?): String? = when (target) {
        is Target.NewChat -> target.peerId
        is Target.Continue -> summaries.firstOrNull { it.id == target.conversationId }?.peerId
        null -> null
    }

    // ---- the typed card ----

    private val dictation = Dictation(
        viewModelScope, voice, source, hasMicPermission,
        show = { rec ->
            VoiceTurn.micOpen.value = rec is RecordingState.Listening
            _state.update { it.copy(recording = rec) }
        },
        heard = { words, end ->
            updateTyping(appendWords(currentText(), words))
            if (end == Dictation.End.SEND) send()
        },
    )

    fun startDictation() { if (_state.value.phase is Phase.Typing) dictation.start() }

    fun stopDictation() = dictation.stop()

    fun cancelDictation() = dictation.cancel()

    fun leaveDictation() = dictation.leave()

    fun dismissRecordingError() = dictation.dismissError()

    /** Send on the typed card; while recording it means "that was all, send it". */
    fun sendTyped() = if (dictation.active) dictation.stop(Dictation.End.SEND) else send()

    fun addImages(picked: List<ComposerImage>) {
        val all = _state.value.attachments + picked
        _state.update { it.copy(attachments = all.take(MAX_COMPOSER_IMAGES), notice = if (all.size > MAX_COMPOSER_IMAGES) TOO_MANY_PHOTOS else it.notice) }
    }

    fun removeImage(imageId: String) = _state.update { s -> s.copy(attachments = s.attachments.filterNot { it.id == imageId }) }

    fun imageError(message: String) = _state.update { it.copy(notice = message) }

    /** What "continue" means now: the chat this session already talks to, else the last live voice chat. */
    private fun refreshContinue() {
        followed = followed?.let { f -> summaries.firstOrNull { it.id == f.conversationId }?.let { Target.Continue(it.id, it.title) } ?: f }
        val cont = followed ?: latestLiveVoiceChat(summaries)?.let { Target.Continue(it.id, it.title) }
        continueTarget = cont
        _state.update { st ->
            val cur = st.target
            val tgt = when {
                cur !is Target.Continue -> cur
                cont == null -> newChatTarget ?: cur   // the continued chat ended: fall back to a new chat
                cont.conversationId == cur.conversationId -> cont
                else -> cur
            }
            st.copy(canContinue = cont != null, target = tgt)
        }
    }

    /**
     * Begin a show. [typed] skips the microphone (E2E harness, no mic on the emulator);
     * [micAllowed] false (RECORD_AUDIO denied) opens the typed-input mode.
     * [notice] is one line saying why this screen opened (for example, live conversation is not available).
     */
    fun start(sourceLabel: String = _state.value.source, typed: String? = null, micAllowed: Boolean = true, notice: String? = null) {
        showing++
        visible = true
        followed = null
        emptyTurns = 0
        stopListening()
        countdownJob?.cancel()
        _state.update { it.copy(source = sourceLabel, closeRequested = false, followUp = false, mic = Mic.OPENING, notice = notice, attachments = emptyList(), phase = Phase.Listening("")) }
        refreshContinue()
        viewModelScope.launch {
            val models = try { repo.models() } catch (e: CancellationException) { throw e } catch (e: Exception) { emptyList() }
            if (models.isNotEmpty()) _state.update { it.copy(models = models) }
        }
        listenJob = viewModelScope.launch {
            if (session.session.value == null) {
                setPhase(Phase.Error("Pair the phone first"))
                return@launch
            }
            val target = resolvePeer() ?: run {
                setPhase(Phase.Error("No peers yet"))
                return@launch
            }
            newChatTarget = target
            _state.update { it.copy(target = target) }
            when {
                typed != null -> setPhase(Phase.Typing(typed))
                !micAllowed -> {
                    _state.update { it.copy(notice = "Microphone is off — type instead") }
                    setPhase(Phase.Typing(""))
                }
                else -> freshTurn()
            }
        }
    }

    private suspend fun resolvePeer(): Target.NewChat? {
        val peers = repo.peers().first()
        val prefId = session.prefs.value.voicePeerId
        val peer = DefaultAgent.resolve(peers, prefId)
        return when {
            peer != null -> Target.NewChat(peer.id, peer.name)
            prefId != null -> Target.NewChat(prefId, DefaultAgent.NAME)
            else -> null
        }
    }

    private suspend fun listen() {
        VoiceTurn.micOpen.value = true
        val h = try {
            voice.listen(SttConfig(keywords = voice.vocabulary.value), SpeechWatch(source) { heardVoice = true }) { partial ->
                heardVoice = true
                _state.update { st -> if (st.phase is Phase.Listening) st.copy(phase = Phase.Listening(partial)) else st }
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            VoiceTurn.micOpen.value = false
            _state.update { it.copy(notice = "Voice is unavailable — type instead") }
            setPhase(Phase.Typing(""))
            return
        }
        handle = h
        if (h.endOfSpeech.firstOrNull() != null) finish(End.PAUSE)
    }

    /** Opens the microphone. Used for the first turn, after a spoken send, and again when recognition ended without words. */
    private fun openMic() {
        stopListening()
        _state.update { it.copy(mic = Mic.OPENING, phase = Phase.Listening("")) }
        listenJob = viewModelScope.launch { listen() }
        watchJob = viewModelScope.launch { watchMic() }
    }

    /** Keeps the card honest: notices when recording ended by itself, and applies the silence rule after a spoken send. */
    private suspend fun watchMic() {
        var closedMs = 0L
        while (true) {
            delay(TICK_MS)
            val phase = _state.value.phase as? Phase.Listening ?: return
            val voiceNow = heardVoice
            heardVoice = false
            quietMs = if (voiceNow) 0 else quietMs + TICK_MS
            closedMs = if (voiceNow || micOpen()) 0 else closedMs + TICK_MS
            if (closedMs == 0L) _state.update { it.copy(mic = Mic.OPEN) }

            val patience = if (_state.value.mic == Mic.OPEN) MIC_GONE_MS else MIC_START_MS
            if (closedMs >= patience) {
                finish(End.MIC_CLOSED)
                return
            }
            if (!_state.value.followUp) continue
            // The phone's own recogniser may keep recording after the last word, so a pause after words ends the turn here.
            if (phase.partial.isNotBlank() && quietMs >= SPEECH_PAUSE_MS) {
                finish(End.PAUSE)
                return
            }
            if (quietMs >= SILENCE_CLOSE_MS) {
                cancelAndClose()
                return
            }
        }
    }

    /** Why a listening turn ends. */
    private enum class End { TAP, PAUSE, MIC_CLOSED }

    /** Transcribe what was heard, then confirm. */
    private fun finish(end: End) {
        val phase = _state.value.phase as? Phase.Listening ?: return
        if (finishing) return
        val h = handle ?: run {
            if (end == End.MIC_CLOSED) {   // the recogniser never even started
                stopListening()
                nothingHeard(end, RECOGNITION_FAILED)
            }
            return
        }
        finishing = true
        watchJob?.cancel()
        _state.update { it.copy(mic = Mic.CLOSED) }
        val heard = phase.partial
        viewModelScope.launch {
            var reason: String? = null
            var provider: String? = null
            var current = false
            val text = try {
                h.finish().also { provider = it.provider }.text.trim()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                reason = e.message?.take(120)   // shown, so a failure says why instead of a generic line
                null
            } finally {
                current = handle === h
                if (current) {
                    handle = null
                    VoiceTurn.micOpen.value = false
                }
            }
            // Cancelled, hidden or restarted while transcribing: that already decided what is on screen.
            if (!current) return@launch
            finishing = false
            when {
                text == null && end == End.MIC_CLOSED && heard.isBlank() -> nothingHeard(end, RECOGNITION_FAILED)
                text == null -> {
                    _state.update { it.copy(notice = "Could not transcribe" + (reason?.let { r -> " ($r)" } ?: "") + " — edit or type") }
                    setPhase(Phase.Typing(heard))
                }
                text.isEmpty() && (end == End.MIC_CLOSED || (end == End.PAUSE && _state.value.followUp)) -> nothingHeard(end, NOTHING_HEARD)
                text.isEmpty() -> {
                    _state.update { it.copy(notice = "Didn't catch that — type instead") }
                    setPhase(Phase.Typing(""))
                }
                else -> {
                    emptyTurns = 0
                    if (provider == ON_DEVICE && status.state.value == ConnectionState.ONLINE) {
                        _state.update { it.copy(notice = CLOUD_SPEECH_OFF) }
                    }
                    confirm(text)
                }
            }
        }
    }

    /**
     * A turn ended without words. Listen again while the silence is short and it has not happened too often; after that
     * a follow-up closes, and the rest says that it stopped. [why] is that line.
     */
    private fun nothingHeard(end: End, why: String) {
        val silent = quietMs >= SILENCE_CLOSE_MS
        val followUp = _state.value.followUp
        when {
            !silent && visible && ++emptyTurns < MAX_EMPTY_TURNS -> openMic()
            followUp && (silent || end == End.PAUSE) -> cancelAndClose()
            else -> setPhase(Phase.Stopped(why))
        }
    }

    /** From the "stopped listening" card: a fresh turn, same chat and same agent. */
    fun talkAgain() {
        if (_state.value.phase is Phase.Stopped) freshTurn()
    }

    private fun freshTurn() {
        emptyTurns = 0
        quietMs = 0
        openMic()
    }

    fun tapToStop() = finish(End.TAP)

    private fun confirm(text: String) {
        val target = _state.value.target ?: return
        countdownJob?.cancel()
        countdownJob = viewModelScope.launch {
            for (s in COUNTDOWN downTo 1) {
                setPhase(Phase.Confirm(text, s, _state.value.target ?: target))
                delay(1_000)
            }
            countdownJob = null
            send(text)
        }
    }

    /** Cancel: stop listening/countdown and drop to the editable text. */
    fun cancel() {
        val text = currentText()
        countdownJob?.cancel()
        stopListening()
        setPhase(Phase.Typing(text))
    }

    /** Cancel from the typed-input card: give up and close the overlay without sending. */
    fun cancelAndClose() {
        countdownJob?.cancel()
        stopListening()
        _state.update { it.copy(closeRequested = true) }
    }

    /** "Edit" from the confirm card. */
    fun edit() = cancel()

    fun startTyping(text: String) {
        countdownJob?.cancel()
        stopListening()
        setPhase(Phase.Typing(text))
    }

    /** Text field changes while typing. */
    fun updateTyping(text: String) {
        if (_state.value.phase is Phase.Typing) setPhase(Phase.Typing(text))
    }

    fun setTarget(target: Target) {
        _state.update { st ->
            val phase = st.phase
            st.copy(target = target, phase = if (phase is Phase.Confirm) phase.copy(target = target) else phase)
        }
    }

    /**
     * Send the new chat to [peerId] for this overlay session only (the saved default agent is untouched).
     * During the confirm countdown it first cancels it, so nothing is auto-sent to a target the user just changed.
     */
    fun pickPeer(peerId: String) {
        val peer = _state.value.peers.firstOrNull { it.id == peerId } ?: return
        stopCountdown()
        val t = Target.NewChat(peer.id, peer.name)
        newChatTarget = t
        setTarget(t)
    }

    /** Model for the new chat; remembered as this phone's next default ([com.peersflow.mobile.wire.VoicePrefs.chatModel]). */
    fun pickModel(id: String) {
        stopCountdown()
        _state.update { it.copy(model = id) }
        session.updatePrefs { it.copy(chatModel = id) }
    }

    private fun stopCountdown() {
        if (_state.value.phase is Phase.Confirm) cancel()
    }

    /** ⇄ between a new chat and the last live voice chat. */
    fun toggleContinue() {
        val cur = _state.value.target
        val next = if (cur is Target.Continue) newChatTarget else continueTarget
        if (next != null) setTarget(next)
    }

    /** Send now. From Confirm it is a spoken send (then listen again); from Typing it is a typed one (then close). */
    fun send(text: String = currentText()) {
        val body = text.trim()
        val photos = _state.value.attachments
        if (body.isEmpty() && photos.isEmpty()) return
        val target = _state.value.target ?: return
        val spoken = _state.value.phase is Phase.Confirm
        val mine = showing
        countdownJob?.cancel()
        countdownJob = null
        stopListening()
        setPhase(Phase.Sending)
        lastSentText = body
        viewModelScope.launch {
            val result = try {
                when (target) {
                    is Target.NewChat -> repo.startChat(
                        target.peerId, body, "voice", Instant.ofEpochMilli(clock()).toString(), Sources.VOICE,
                        _state.value.model.ifEmpty { null }, null, photos.map { it.attachment },
                    )
                    is Target.Continue -> repo.send(target.conversationId, body, Sources.VOICE, photos.map { it.attachment })
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                SendResult.Failed(e.message ?: "Could not send")
            }
            if (mine != showing) return@launch
            setPhase(Phase.Done(result, doneMessage(result, target)))
            if (result is SendResult.Failed) return@launch   // the photos stay for "Edit and retry"
            _state.update { it.copy(attachments = emptyList()) }
            val chat = if (spoken) chatOf(result, target, body) else null
            if (chat != null) {
                followed = chat
                setTarget(chat)
                refreshContinue()
            }
            delay(AUTO_CLOSE_MS)
            if (chat != null) withTimeoutOrNull(SPEAKING_WAIT_MS) { VoiceTurn.speaking.first { !it } }
            if (mine != showing) return@launch
            if (chat != null && visible) {
                _state.update { it.copy(followUp = true) }
                freshTurn()
            } else _state.update { it.copy(closeRequested = true) }
        }
    }

    /** After a failed send: back to the text. */
    fun retry() = setPhase(Phase.Typing(lastSentText))

    fun onShown() {
        visible = true
    }

    /** The activity went to the background: release the microphone. */
    fun onHidden() {
        visible = false
        val st = _state.value
        val phase = st.phase as? Phase.Listening ?: return
        if (st.followUp && phase.partial.isBlank()) cancelAndClose() else cancel()
    }

    override fun onCleared() {
        stopListening()
        super.onCleared()
    }

    // ---- internals ---------------------------------------------------------------------------------------------

    private var lastSentText: String = ""

    private fun currentText(): String = when (val p = _state.value.phase) {
        is Phase.Listening -> p.partial
        is Phase.Confirm -> p.text
        is Phase.Typing -> p.text
        else -> lastSentText
    }

    /** The chat a delivered message went to; null when it is only saved for later or its chat is unknown. */
    private fun chatOf(result: SendResult, target: Target, body: String): Target.Continue? = when {
        result is SendResult.Queued -> null
        target is Target.Continue -> target
        else -> (result as? SendResult.Sent)?.conversationId?.let { Target.Continue(it, body.take(TITLE_CHARS)) }
    }

    private fun stopListening() {
        dictation.cancel()
        listenJob?.cancel()
        listenJob = null
        watchJob?.cancel()
        watchJob = null
        heardVoice = false
        handle?.cancel()
        handle = null
        finishing = false
        VoiceTurn.micOpen.value = false
    }

    private fun setPhase(p: Phase) = _state.update { it.copy(phase = p) }

    companion object {
        const val COUNTDOWN = 2
        const val AUTO_CLOSE_MS = 1_500L
        const val SILENCE_CLOSE_MS = 8_000L
        const val CLOUD_SPEECH_OFF = "Cloud speech is off. The phone's own recognition was used."
        private const val SPEECH_PAUSE_MS = 2_500L
        private const val SPEAKING_WAIT_MS = 60_000L
        const val NOTHING_HEARD = "I heard nothing, so I stopped listening."
        const val RECOGNITION_FAILED = "The phone's speech recognition stopped, so I can't hear you."
        private const val TICK_MS = 250L
        private const val MIC_GONE_MS = 500L       // recording ended: longer than a hiccup, shorter than anyone keeps talking
        private const val MIC_START_MS = 5_000L    // time for the recogniser to open the microphone at all
        private const val MAX_EMPTY_TURNS = 3
        private const val TITLE_CHARS = 48
        private const val ON_DEVICE = "on-device"
        private val LIVE_STATES = setOf("working", "blocked", "starting")

        fun latestLiveVoiceChat(list: List<ConversationSummary>): ConversationSummary? =
            list.filter { it.chatKind == "voice" && it.state in LIVE_STATES }.maxByOrNull { it.updatedAt }

        fun doneMessage(result: SendResult, target: Target): String = when (result) {
            is SendResult.Sent -> when (target) {
                is Target.NewChat -> "${target.peerName} is on it · new chat"
                is Target.Continue -> "Sent · ${target.title}"
            }
            is SendResult.Queued -> "Saved — it will start when the Mac is back"
            SendResult.Duplicate -> "Already sent"
            is SendResult.Failed -> "Not sent: ${result.message}"
        }
    }
}

/** Passes frames through and calls [onVoice] while someone speaks (same loudness rule as [Vad], short clicks ignored). */
private class SpeechWatch(private val inner: AudioSource, private val onVoice: () -> Unit) : AudioSource {
    override val sampleRate: Int get() = inner.sampleRate

    override fun frames(): Flow<ShortArray> {
        val vad = Vad(sampleRate)
        var loudRun = 0
        return inner.frames().onEach { frame ->
            vad.push(frame)
            val floor = vad.noiseFloor
            val loud = floor != null && frame.isNotEmpty() && Vad.rms(frame) > max(floor * 3, Vad.MIN_THRESHOLD)
            loudRun = if (loud) loudRun + 1 else 0
            if (loudRun >= VOICE_FRAMES) onVoice()
        }
    }

    private companion object {
        const val VOICE_FRAMES = 5   // 100 ms
    }
}
