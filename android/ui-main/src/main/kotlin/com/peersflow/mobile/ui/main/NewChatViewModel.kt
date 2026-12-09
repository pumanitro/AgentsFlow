package com.peersflow.mobile.ui.main

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.peersflow.mobile.wire.ActionGate
import com.peersflow.mobile.wire.AudioSource
import com.peersflow.mobile.wire.ConnectionState
import com.peersflow.mobile.wire.ConversationRepository
import com.peersflow.mobile.wire.DefaultAgent
import com.peersflow.mobile.wire.ListenHandle
import com.peersflow.mobile.wire.ModelCatalog
import com.peersflow.mobile.wire.ModelOption
import com.peersflow.mobile.wire.PeerSummary
import com.peersflow.mobile.wire.SendResult
import com.peersflow.mobile.wire.ServerStatusRepository
import com.peersflow.mobile.wire.SessionStore
import com.peersflow.mobile.wire.Sources
import com.peersflow.mobile.wire.SttConfig
import com.peersflow.mobile.wire.VoiceEngine
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

/** Where the draft screen goes after a send: into the new chat, or back with a short note. */
sealed interface NewChatExit {
    data class OpenChat(val conversationId: String) : NewChatExit
    data class Back(val message: String) : NewChatExit
}

data class NewChatUiState(
    val peers: List<PeerSummary> = emptyList(),
    val peerId: String? = null,
    val models: List<ModelOption> = ModelCatalog.FALLBACK,
    /** Model alias for the new chat; "" = the Mac's default. */
    val model: String = "",
    val text: String = "",
    val recording: RecordingState = RecordingState.Idle,
    val connection: ConnectionState = ConnectionState.ONLINE,
    val sending: Boolean = false,
    val toast: Toast? = null,
    val exit: NewChatExit? = null,
    val skills: List<com.peersflow.mobile.wire.SkillSummary> = emptyList(),
) {
    val peer: PeerSummary? get() = peers.firstOrNull { it.id == peerId }
    val agentName: String get() = peer?.name.orEmpty()
    val modelLabel: String get() = ModelCatalog.label(models, model)
    val canSend: Boolean get() = text.isNotBlank() && peerId != null && !sending
}

/** Draft of a new chat: agent (LISA by default), model and the first message. */
class NewChatViewModel(
    private val repo: ConversationRepository,
    private val status: ServerStatusRepository,
    private val session: SessionStore,
    private val voice: VoiceEngine,
    private val gate: ActionGate,
    private val source: AudioSource,
    private val initialPeerId: String? = null,
    private val initialModel: String? = null,
    private val hasMicPermission: () -> Boolean = { true },
) : ViewModel() {

    private val _state = MutableStateFlow(
        NewChatUiState(model = initialModel ?: session.prefs.value.chatModel, connection = status.state.value),
    )
    val state: StateFlow<NewChatUiState> = _state.asStateFlow()

    /** The user picked an agent on this screen: later peer-list updates must not move it. */
    private var picked = false
    private var listenHandle: ListenHandle? = null
    private var endOfSpeechJob: Job? = null
    private var errorJob: Job? = null
    private var toastSeq = 0L

    init {
        viewModelScope.launch {
            repo.peers().collect { peers ->
                _state.update { it.copy(peers = peers) }
                val current = _state.value.peerId
                if (picked && peers.any { it.id == current }) return@collect
                if (!picked && current != null && peers.any { it.id == current }) return@collect
                val chosen = peers.firstOrNull { it.id == initialPeerId }
                    ?: DefaultAgent.resolve(peers, session.prefs.value.voicePeerId)
                setPeer(chosen?.id)
            }
        }
        viewModelScope.launch {
            val list = runCatching { repo.models() }.getOrNull().orEmpty()
            if (list.isNotEmpty()) _state.update { it.copy(models = list) }
        }
        viewModelScope.launch { status.state.collect { c -> _state.update { it.copy(connection = c) } } }
    }

    override fun onCleared() {
        listenHandle?.cancel()
    }

    private fun setPeer(peerId: String?) {
        if (peerId == _state.value.peerId && _state.value.skills.isNotEmpty()) return
        _state.update { it.copy(peerId = peerId, skills = emptyList()) }
        if (peerId != null) viewModelScope.launch {
            val list = runCatching { repo.skills(peerId) }.getOrNull().orEmpty()
            _state.update { if (it.peerId == peerId) it.copy(skills = list) else it }
        }
    }


    // ---- pickers ----

    /** Agent for this chat only; the default stays as it is. */
    fun pickAgent(peerId: String) {
        picked = true
        setPeer(peerId)
    }

    /** Model for this chat, remembered as the preselection of the next new chat. */
    fun pickModel(id: String) {
        _state.update { it.copy(model = id) }
        session.updatePrefs { it.copy(chatModel = id) }
    }

    fun setText(text: String) = _state.update { it.copy(text = text) }

    fun dismissToast() = _state.update { it.copy(toast = null) }

    fun consumeExit() = _state.update { it.copy(exit = null) }

    // ---- send ----

    fun send() {
        val st = _state.value
        val text = st.text.trim()
        if (text.isEmpty() || st.sending) return
        val peerId = st.peerId ?: run { toast("Pick an agent first"); return }
        val model = st.model.ifEmpty { null }
        viewModelScope.launch {
            if (!gate.confirm("Start a new chat")) return@launch
            _state.update { it.copy(sending = true) }
            val r = try {
                repo.startChat(peerId, text, "chat", null, Sources.PHONE, model)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                SendResult.Failed(e.message ?: "Something went wrong")
            }
            _state.update { it.copy(sending = false) }
            when (r) {
                is SendResult.Sent -> {
                    val id = r.conversationId
                    _state.update { it.copy(exit = if (id != null) NewChatExit.OpenChat(id) else NewChatExit.Back(STARTED)) }
                }
                SendResult.Duplicate -> _state.update { it.copy(exit = NewChatExit.Back(STARTED)) }
                is SendResult.Queued -> _state.update { it.copy(exit = NewChatExit.Back(QUEUED)) }
                is SendResult.Failed -> toast(r.message.ifBlank { "Could not start the chat" })
            }
        }
    }

    // ---- dictation: hold the mic, the words are appended, nothing is sent ----

    fun startListening() {
        if (listenHandle != null) return
        if (!hasMicPermission()) {
            showRecordingError("Microphone permission needed")
            return
        }
        errorJob?.cancel()
        _state.update { it.copy(recording = RecordingState.Listening("")) }
        val handle = try {
            voice.listen(SttConfig(keywords = voice.vocabulary.value), source) { partial ->
                _state.update { s -> if (s.recording is RecordingState.Listening) s.copy(recording = RecordingState.Listening(partial)) else s }
            }
        } catch (e: Exception) {
            showRecordingError(e.message ?: "Could not start the microphone")
            return
        }
        listenHandle = handle
        endOfSpeechJob = viewModelScope.launch {
            runCatching { handle.endOfSpeech.first() }.onSuccess { stopListening() }
        }
    }

    fun stopListening() {
        val handle = listenHandle ?: return
        listenHandle = null
        endOfSpeechJob?.cancel()
        endOfSpeechJob = null
        viewModelScope.launch {
            val result = try {
                handle.finish()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                showRecordingError(e.message ?: "Could not understand the recording")
                return@launch
            }
            val words = result.text.trim()
            if (words.isEmpty()) {
                showRecordingError("Did not catch that — try again")
                return@launch
            }
            _state.update { s ->
                val merged = if (s.text.isBlank()) words else s.text.trimEnd() + " " + words
                s.copy(recording = RecordingState.Idle, text = merged)
            }
        }
    }

    fun cancelListening() {
        val handle = listenHandle ?: return
        listenHandle = null
        endOfSpeechJob?.cancel()
        handle.cancel()
        _state.update { it.copy(recording = RecordingState.Idle) }
    }

    private fun showRecordingError(msg: String) {
        errorJob?.cancel()
        _state.update { it.copy(recording = RecordingState.Error(msg)) }
        errorJob = viewModelScope.launch {
            delay(3_000)
            _state.update { if (it.recording is RecordingState.Error) it.copy(recording = RecordingState.Idle) else it }
        }
    }

    private fun toast(message: String) = _state.update { it.copy(toast = Toast(message, null, ++toastSeq)) }

    companion object {
        const val STARTED = "Chat started"
        const val QUEUED = "Saved — it starts when the Mac is back (on the default model)"
    }
}
