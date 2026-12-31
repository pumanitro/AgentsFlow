package com.peersflow.mobile.ui.main

import androidx.annotation.StringRes
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.peersflow.mobile.wire.ActionGate
import com.peersflow.mobile.wire.AudioSource
import com.peersflow.mobile.wire.ConnectionState
import com.peersflow.mobile.wire.ConversationRepository
import com.peersflow.mobile.wire.DefaultAgent
import com.peersflow.mobile.wire.Delivery
import com.peersflow.mobile.wire.DeliveryStage
import com.peersflow.mobile.wire.ListenHandle
import com.peersflow.mobile.wire.ModelCatalog
import com.peersflow.mobile.wire.ModelOption
import com.peersflow.mobile.wire.PeerSummary
import com.peersflow.mobile.wire.SendOps
import com.peersflow.mobile.wire.SendResult
import com.peersflow.mobile.wire.ServerStatusRepository
import com.peersflow.mobile.wire.SessionStore
import com.peersflow.mobile.wire.Sources
import com.peersflow.mobile.wire.SttConfig
import com.peersflow.mobile.wire.VoiceEngine
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.firstOrNull
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import java.util.UUID

/** Where the draft screen goes after a send: into the new chat, or back with a short note (a string resource). */
sealed interface NewChatExit {
    data class OpenChat(val conversationId: String) : NewChatExit
    data class Back(@StringRes val message: Int) : NewChatExit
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
    /** The first message on its way, or what stopped it. */
    val delivery: Delivery? = null,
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

    /** One send of this draft; a retry is a new attempt with the same id. */
    private class Attempt(val clientId: String, val peerId: String, val text: String, val model: String?)
    private var attempt: Attempt? = null
    private var left = false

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
        viewModelScope.launch {
            repo.deliveries().collect { all ->
                val now = attempt ?: return@collect
                show(all.firstOrNull { it.clientId == now.clientId } ?: return@collect)
            }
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
            // An edited draft replaces the message that failed.
            attempt?.let { repo.dismissDelivery(it.clientId) }
            val next = Attempt(UUID.randomUUID().toString(), peerId, text, model)
            run(next) { start(next) }
        }
    }

    /** The same message again, with the same id, so the Mac never starts it twice. */
    fun retry() {
        val last = attempt ?: return
        if (_state.value.sending) return
        val next = Attempt(last.clientId, last.peerId, last.text, last.model)
        viewModelScope.launch {
            val known = repo.deliveries().firstOrNull().orEmpty().any { it.clientId == next.clientId }
            run(next) { if (known) repo.retryDelivery(next.clientId) else start(next) }
        }
    }

    /** Drops the failed message together with its text, unless the text was edited since. */
    fun deleteDelivery() {
        val last = attempt ?: return
        attempt = null
        _state.update { it.copy(delivery = null, sending = false, text = if (it.text.trim() == last.text) "" else it.text) }
        viewModelScope.launch { repo.dismissDelivery(last.clientId) }
    }

    private suspend fun start(a: Attempt) = repo.startChat(a.peerId, a.text, "chat", null, Sources.PHONE, a.model, a.clientId)

    private suspend fun run(a: Attempt, call: suspend () -> SendResult) {
        attempt = a
        // Shown before the repository says anything, so the tap answers at once.
        val first = Delivery(a.clientId, SendOps.SPAWN, null, a.peerId, a.text, Sources.PHONE, DeliveryStage.SENDING, createdAt = System.currentTimeMillis())
        _state.update { it.copy(delivery = first, sending = true, text = if (it.text.trim() == a.text) "" else it.text) }
        val r = try {
            // Runs to its end even when the screen is left: the chat opens while the start is still running.
            withContext(NonCancellable) { call() }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            SendResult.Failed(e.message ?: "Something went wrong")
        }
        if (attempt !== a) return
        when (r) {
            is SendResult.Sent -> opened(r.conversationId)
            // Already on its way (or already there): its delivery goes on telling, nothing is claimed here.
            SendResult.Duplicate -> repo.deliveries().firstOrNull()?.firstOrNull { it.clientId == a.clientId }?.let { show(it) } ?: opened(null)
            // The queue does not keep the model that was picked.
            is SendResult.Queued -> leave(NewChatExit.Back(if (a.model == null) R.string.delivery_queued else R.string.newchat_queued_default_model))
            is SendResult.Failed -> show((_state.value.delivery ?: first).copy(stage = DeliveryStage.FAILED, error = r.message))
        }
    }

    private fun opened(id: String?) {
        val chat = id ?: _state.value.delivery?.conversationId
        leave(if (chat != null) NewChatExit.OpenChat(chat) else NewChatExit.Back(R.string.newchat_started))
    }

    private fun show(d: Delivery) {
        val failed = d.stage == DeliveryStage.FAILED
        _state.update { s ->
            // Nothing is lost: the text of a failed message is back in the composer, ready to edit.
            s.copy(delivery = d, sending = !failed, text = if (failed && s.sending) s.text.ifBlank { d.text } else s.text)
        }
        // The Mac names the chat within a second; a start that failed has no chat worth opening.
        if (!failed) d.conversationId?.let { leave(NewChatExit.OpenChat(it)) }
    }

    private fun leave(exit: NewChatExit) {
        if (left) return
        left = true
        val sent = _state.value.delivery
        if (exit is NewChatExit.OpenChat && sent != null) {
            val agent = _state.value.peers.firstOrNull { it.id == sent.peerId }?.name.orEmpty()
            ChatHandoff.put(ChatHandoff(exit.conversationId, sent.copy(conversationId = exit.conversationId), agent, attempt?.model))
        }
        _state.update { it.copy(exit = exit) }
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
            withTimeoutOrNull(MAX_LISTEN_MS) { handle.endOfSpeech.firstOrNull() ?: awaitCancellation() }
            stopListening()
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
            delay(RECORDING_ERROR_MS)
            dismissRecordingError()
        }
    }

    fun dismissRecordingError() = _state.update { if (it.recording is RecordingState.Error) it.copy(recording = RecordingState.Idle) else it }

    private fun toast(message: String) = _state.update { it.copy(toast = Toast(message, ++toastSeq)) }

    companion object {
        private const val MAX_LISTEN_MS = 120_000L   // a tapped microphone must not stay open for good
    }
}
