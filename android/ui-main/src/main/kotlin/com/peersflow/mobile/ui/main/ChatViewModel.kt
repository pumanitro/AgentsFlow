package com.peersflow.mobile.ui.main

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.peersflow.mobile.wire.ActionGate
import com.peersflow.mobile.wire.AudioSource
import com.peersflow.mobile.wire.ConnectionState
import com.peersflow.mobile.wire.ConvStates
import com.peersflow.mobile.wire.ConversationDetail
import com.peersflow.mobile.wire.ConversationRepository
import com.peersflow.mobile.wire.ConversationSummary
import com.peersflow.mobile.wire.Delivery
import com.peersflow.mobile.wire.DeliveryStage
import com.peersflow.mobile.wire.ForkResult
import com.peersflow.mobile.wire.ImageAttachment
import com.peersflow.mobile.wire.ListenHandle
import com.peersflow.mobile.wire.MessageEntry
import com.peersflow.mobile.wire.MessageKinds
import com.peersflow.mobile.wire.ModelCatalog
import com.peersflow.mobile.wire.ModelOption
import com.peersflow.mobile.wire.SendOps
import com.peersflow.mobile.wire.SendResult
import com.peersflow.mobile.wire.ServerStatusRepository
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
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.firstOrNull
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import java.util.UUID
import java.util.concurrent.atomic.AtomicReference

sealed interface RecordingState {
    data object Idle : RecordingState
    data class Listening(val partial: String) : RecordingState
    data class Confirm(val text: String, val secondsLeft: Int) : RecordingState
    data class Error(val msg: String) : RecordingState
}

/** A short message under the chat. */
data class Toast(val message: String, val id: Long = 0)

/** The one action the chat's top bar shows beside the menu. */
enum class TopAction { STOP, DONE, REOPEN }

/** A photo picked in the composer: the bytes to upload plus a small preview (an ImageBitmap; null in tests). */
data class ComposerImage(val id: String, val attachment: ImageAttachment, val preview: androidx.compose.ui.graphics.ImageBitmap? = null)

/** Most photos one message may carry (the Mac enforces the same cap). */
const val MAX_COMPOSER_IMAGES = 6

/**
 * What the screen that started a chat knows about it. The chat opens before the Mac's own description of it is stored
 * here, so it begins with this instead of an empty screen. Held for the one chat being opened, taken once.
 */
internal data class ChatHandoff(val conversationId: String, val delivery: Delivery, val agentName: String, val model: String?) {
    fun detail() = ConversationDetail(
        ConversationSummary(
            id = conversationId, peerId = delivery.peerId.orEmpty(), peerName = agentName, title = delivery.text.trim().lineSequence().first().take(80),
            state = ConvStates.STARTING, model = model, createdAt = "", updatedAt = "",
        ),
    )

    companion object {
        private val held = AtomicReference<ChatHandoff?>(null)
        fun put(h: ChatHandoff) = held.set(h)
        fun take(conversationId: String): ChatHandoff? = held.getAndSet(null)?.takeIf { it.conversationId == conversationId }
    }
}

/** Something the Mac is busy with for this chat; the screen says so until it is over. */
enum class ChatNotice { COPYING, STARTING_CHAT }

data class ChatUiState(
    /** This phone's sends that the transcript does not show yet, oldest first. The repository owns them. */
    val deliveries: List<Delivery> = emptyList(),
    val notice: ChatNotice? = null,
    /** Everything was read and the chat holds no message; until then the screen claims nothing. */
    val emptyKnown: Boolean = false,
    /** A chat to open now (a copy, or a new chat started from here); cleared by `consumeOpenChat()`. */
    val openChat: String? = null,
    /** For a copy: the title of the chat it was made from. */
    val originalTitle: String? = null,
    val detail: ConversationDetail? = null,
    val messages: List<MessageEntry> = emptyList(),
    val connection: ConnectionState = ConnectionState.ONLINE,
    val hasOlder: Boolean = false,
    val loadingOlder: Boolean = false,
    val composer: String = "",
    val attachments: List<ComposerImage> = emptyList(),
    val recording: RecordingState = RecordingState.Idle,
    /** A new chat is being sent: the composer offers no second Send. */
    val sending: Boolean = false,
    val toast: Toast? = null,
    val showThinking: Boolean = false,
    /** Ids of `tool_use` entries whose `tool_result` is unfolded. */
    val expandedTools: Set<String> = emptySet(),
    /** Models the Mac offers (never empty: falls back to the built-in list). */
    val models: List<ModelOption> = ModelCatalog.FALLBACK,
    /** A model picked on the phone, shown at once; null ⇒ the Mac's summary is the truth. */
    val modelOverride: String? = null,
    /** Slash commands + skills of this chat's agent, for the composer's "/" list. */
    val skills: List<com.peersflow.mobile.wire.SkillSummary> = emptyList(),
) {
    /** Id of the chat's current model ("" = the Mac's default). */
    val modelId: String get() = modelOverride ?: detail?.summary?.model.orEmpty()
    /** The chat's current model as a label ("Default" when the Mac's default). */
    val modelLabel: String get() = ModelCatalog.label(models, modelId.ifEmpty { null })


    val greyed: Boolean get() = connection != ConnectionState.ONLINE

    val state: String get() = detail?.job?.state ?: detail?.summary?.state ?: ""

    /** working | blocked | starting ⇒ the composer shows Stop; otherwise Done / Reopen. */
    val isLive: Boolean get() = state == ConvStates.WORKING || state == ConvStates.BLOCKED || state == ConvStates.STARTING

    val pinned: Boolean get() = detail?.summary?.pinned ?: true

    /** Stop while the agent runs, else Mark done for a pinned chat, else Reopen. */
    val topAction: TopAction get() = when { isLive -> TopAction.STOP; pinned -> TopAction.DONE; else -> TopAction.REOPEN }

    /** What the list draws: thinking only when switched on, a tool result only when its tool call is unfolded. */
    val visibleMessages: List<MessageEntry>
        get() {
            val toolEntryByUseId = messages.filter { it.kind == MessageKinds.TOOL_USE && it.toolUseId != null }
                .associate { it.toolUseId!! to it.id }
            return messages.filter { m ->
                when (m.kind) {
                    MessageKinds.THINKING -> showThinking
                    MessageKinds.TOOL_RESULT -> toolEntryByUseId[m.toolUseId]?.let { it in expandedTools } ?: false
                    else -> true
                }
            }
        }
}

class ChatViewModel(
    private val id: String,
    private val repo: ConversationRepository,
    private val status: ServerStatusRepository,
    private val voice: VoiceEngine,
    private val gate: ActionGate,
    private val source: AudioSource,
    private val hasMicPermission: () -> Boolean = { true },
    /** Seconds of the "sending in 3…2…1" window after a voice message. */
    private val confirmSeconds: Int = 3,
) : ViewModel() {

    private val _state = MutableStateFlow(
        ChatHandoff.take(id).let { h ->
            ChatUiState(connection = status.state.value, detail = h?.detail(), deliveries = listOfNotNull(h?.delivery))
        },
    )
    val state: StateFlow<ChatUiState> = _state.asStateFlow()

    private var listenHandle: ListenHandle? = null
    private var endOfSpeechJob: Job? = null
    private var countdownJob: Job? = null
    private var errorJob: Job? = null
    private var toastSeq = 0L
    private var olderPossible = true

    private val detailRead = MutableStateFlow(false)
    private val feedRead = MutableStateFlow(false)

    /** "Start a new chat" under way: the new send, and the failed one it replaces. */
    private class Restart(val clientId: String, val replaces: String)
    private var restart: Restart? = null

    init {
        repo.open(id)
        viewModelScope.launch {
            var skillsFor: String? = null
            // A chat opened for the first time has no stored detail yet; its row in the list knows the title and the model.
            combine(repo.detail(id), repo.summaries()) { d, all ->
                if (d != null) detailRead.value = true
                val best = d ?: all.firstOrNull { it.id == id }?.let { ConversationDetail(it) }
                val original = best?.summary?.forkOf?.let { from -> all.firstOrNull { it.id == from }?.title }?.ifBlank { null }
                    ?: best?.summary?.title?.replace(COPY_PREFIX, "")
                best to original
            }.distinctUntilChanged().collect { (d, original) ->
                if (d == null) return@collect   // nothing known yet: keep what was handed over
                _state.update { it.copy(detail = d, originalTitle = original) }
                val peer = d.summary.peerId.ifEmpty { null }
                if (peer != null && peer != skillsFor) {
                    skillsFor = peer
                    launch {
                        val list = runCatching { repo.skills(peer) }.getOrNull().orEmpty()
                        _state.update { it.copy(skills = list) }
                    }
                }
            }
        }
        viewModelScope.launch {
            val list = runCatching { repo.models() }.getOrNull().orEmpty()
            if (list.isNotEmpty()) _state.update { it.copy(models = list) }
        }
        viewModelScope.launch {
            // Read together: a handed-over message stays until the chat's own list can replace it.
            combine(repo.messages(id), repo.deliveries()) { list, all -> list to all }.collect { (list, all) ->
                val sorted = list.sortedBy { it.at }
                _state.update {
                    it.copy(messages = sorted, hasOlder = olderPossible && sorted.isNotEmpty(), deliveries = all.filter { d -> d.conversationId == id })
                }
                feedRead.value = true
                // The Mac names a new chat within a second, long before the call that starts it returns.
                val started = all.firstOrNull { d -> d.clientId == restart?.clientId && d.stage != DeliveryStage.FAILED }
                started?.conversationId?.let { openRestarted(it, started) }
            }
        }
        viewModelScope.launch {
            // Away from the Mac the stored state is all there is. Otherwise its first page follows the detail: give it a moment.
            combine(detailRead, feedRead, status.state) { detail, feed, c -> feed && (detail || c != ConnectionState.ONLINE) }
                .distinctUntilChanged().collectLatest { read ->
                    if (read) delay(EMPTY_AFTER_MS)
                    _state.update { it.copy(emptyKnown = read) }
                }
        }
        viewModelScope.launch { status.state.collect { c -> _state.update { it.copy(connection = c) } } }
    }

    override fun onCleared() {
        listenHandle?.cancel()
        repo.close(id)
    }


    // ---- composer ----

    fun setComposer(text: String) = _state.update { it.copy(composer = text) }

    fun send() {
        val text = _state.value.composer.trim()
        val images = _state.value.attachments
        if (text.isEmpty() && images.isEmpty()) return
        viewModelScope.launch {
            if (!gate.confirm("Send to the chat")) return@launch
            deliver(text, Sources.PHONE, images)
        }
    }

    fun addImages(picked: List<ComposerImage>) = _state.update { s ->
        val room = MAX_COMPOSER_IMAGES - s.attachments.size
        if (picked.size > room) toast("At most $MAX_COMPOSER_IMAGES photos per message")
        s.copy(attachments = s.attachments + picked.take(room.coerceAtLeast(0)))
    }

    fun removeImage(imageId: String) = _state.update { s -> s.copy(attachments = s.attachments.filterNot { it.id == imageId }) }

    fun imageError(message: String) = toast(message)

    // The composer clears at once: the repository shows the message as a delivery until the chat has it.
    private suspend fun deliver(text: String, source: String, images: List<ComposerImage> = emptyList()) {
        val clientId = UUID.randomUUID().toString()
        val sentIds = images.map { it.id }.toSet()
        _state.update { s ->
            s.copy(composer = if (s.composer.trim() == text) "" else s.composer, attachments = s.attachments.filterNot { it.id in sentIds })
        }
        val r = finishing { repo.send(id, text, source, images.map { it.attachment }, clientId) }
        // A failed delivery says so in its own bubble. Refused before it became one: give the message back.
        if (r is SendResult.Failed && deliveryNow(clientId) == null) {
            _state.update { s ->
                s.copy(composer = s.composer.ifBlank { text }, attachments = (images + s.attachments).distinctBy { it.id }.take(MAX_COMPOSER_IMAGES))
            }
            toast(r.message.ifBlank { "Could not send" })
        }
    }

    private suspend fun deliveryNow(clientId: String): Delivery? = repo.deliveries().firstOrNull()?.firstOrNull { it.clientId == clientId }

    fun retryDelivery(clientId: String) {
        viewModelScope.launch {
            val r = finishing { repo.retryDelivery(clientId) }
            // A new failure shows in the bubble; only a retry that could not even run needs its own words.
            if (r is SendResult.Failed && deliveryNow(clientId)?.error != r.message) toast(r.message.ifBlank { "Could not send" })
        }
    }

    fun deleteDelivery(clientId: String) {
        viewModelScope.launch { repo.dismissDelivery(clientId) }
    }

    private fun sendVoice(text: String) {
        viewModelScope.launch { deliver(text, Sources.VOICE) }
    }

    /** The chat does not run any more: send the failed message as the first one of a new chat with the same agent. */
    fun startNewChat(clientId: String) {
        val failed = _state.value.deliveries.firstOrNull { it.clientId == clientId } ?: return
        val peerId = _state.value.detail?.summary?.peerId ?: failed.peerId ?: return
        if (_state.value.notice != null) return
        val mine = Restart(UUID.randomUUID().toString(), replaces = clientId)
        restart = mine
        _state.update { it.copy(notice = ChatNotice.STARTING_CHAT) }
        viewModelScope.launch {
            val r = finishing { repo.startChat(peerId, failed.text, "chat", null, Sources.PHONE, null, mine.clientId) }
            if (restart !== mine) return@launch   // already opened
            if (r is SendResult.Sent && r.conversationId != null) {
                openRestarted(r.conversationId!!, deliveryNow(mine.clientId) ?: Delivery(mine.clientId, SendOps.SPAWN, null, peerId, failed.text,
                    Sources.PHONE, DeliveryStage.DELIVERED, createdAt = System.currentTimeMillis()))
                return@launch
            }
            restart = null
            _state.update { it.copy(notice = null) }
            // The failed message stays with its buttons; two copies of one failure would only confuse.
            repo.dismissDelivery(if (r is SendResult.Failed) mine.clientId else mine.replaces)
            when (r) {
                is SendResult.Sent, SendResult.Duplicate -> toast("Started a new chat")
                is SendResult.Queued -> toast(QUEUED)
                is SendResult.Failed -> toast(r.message.ifBlank { "Could not start a new chat" })
            }
        }
    }

    private fun openRestarted(conversationId: String, sent: Delivery) {
        val done = restart ?: return
        restart = null
        ChatHandoff.put(ChatHandoff(conversationId, sent.copy(conversationId = conversationId), _state.value.detail?.summary?.peerName.orEmpty(), null))
        _state.update { it.copy(notice = null, openChat = conversationId) }
        viewModelScope.launch { repo.dismissDelivery(done.replaces) }
    }

    /** Copies this chat on the Mac and opens the copy. */
    fun fork() {
        if (_state.value.notice != null) return
        _state.update { it.copy(notice = ChatNotice.COPYING) }
        viewModelScope.launch {
            val r = safeFork(repo, id)
            _state.update { it.copy(notice = null, openChat = (r as? ForkResult.Forked)?.conversationId ?: it.openChat) }
            if (r is ForkResult.Failed) toast(r.message)
        }
    }

    fun consumeOpenChat() = _state.update { it.copy(openChat = null) }

    fun dismissToast() = _state.update { it.copy(toast = null) }

    fun stop() = command("Stop the chat", "Stopped") { repo.stop(id) }

    /** Switch this chat's model: the label changes at once and goes back if the Mac says no. */
    fun changeModel(model: String) {
        val before = _state.value.modelOverride
        if (model == _state.value.modelId) return
        _state.update { it.copy(modelOverride = model) }
        viewModelScope.launch {
            when (val r = safe { repo.setModel(id, model) }) {
                is SendResult.Sent, SendResult.Duplicate, is SendResult.Queued ->
                    toast("Switched to ${ModelCatalog.label(_state.value.models, model.ifEmpty { null })}")
                is SendResult.Failed -> {
                    _state.update { it.copy(modelOverride = before) }
                    toast(r.message.ifBlank { "Could not switch the model" })
                }
            }
        }
    }

    fun done() = command("Mark the chat done", "Marked done") { repo.done(id) }

    fun reopen() = command("Reopen the chat", "Reopened") { repo.reopen(id) }

    private fun command(reason: String, okText: String, call: suspend () -> SendResult) {
        viewModelScope.launch {
            if (!gate.confirm(reason)) return@launch
            commandToast(safe { call() }, okText)
        }
    }

    private fun commandToast(r: SendResult, okText: String) = when (r) {
        is SendResult.Sent, SendResult.Duplicate -> toast(okText)
        is SendResult.Queued -> toast(QUEUED)
        is SendResult.Failed -> toast(r.message.ifBlank { "That did not work" })
    }

    // ---- history / view toggles ----

    fun loadOlder() {
        if (_state.value.loadingOlder) return
        viewModelScope.launch {
            _state.update { it.copy(loadingOlder = true) }
            val more = runCatching { repo.loadOlder(id) }.getOrDefault(false)
            olderPossible = more
            _state.update { it.copy(loadingOlder = false, hasOlder = more && it.messages.isNotEmpty()) }
        }
    }

    fun toggleThinking() = _state.update { it.copy(showThinking = !it.showThinking) }

    fun toggleTool(entryId: String) = _state.update {
        it.copy(expandedTools = if (entryId in it.expandedTools) it.expandedTools - entryId else it.expandedTools + entryId)
    }

    // ---- hold-to-talk ----

    fun startListening() {
        if (listenHandle != null || _state.value.recording is RecordingState.Confirm) return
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

    /** Mic released (or the VAD heard the end of speech): transcribe and open the cancel window. */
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
            val text = result.text.trim()
            if (text.isEmpty()) {
                showRecordingError("Did not catch that — try again")
                return@launch
            }
            startCountdown(text)
        }
    }

    /** The gesture was abandoned (finger slid away, screen left): drop the recording without sending. */
    fun cancelListening() {
        val handle = listenHandle ?: return
        listenHandle = null
        endOfSpeechJob?.cancel()
        handle.cancel()
        _state.update { it.copy(recording = RecordingState.Idle) }
    }

    private fun startCountdown(text: String) {
        countdownJob?.cancel()
        countdownJob = viewModelScope.launch {
            for (s in confirmSeconds downTo 1) {
                _state.update { it.copy(recording = RecordingState.Confirm(text, s)) }
                delay(1_000)
            }
            _state.update { it.copy(recording = RecordingState.Idle) }
            sendVoice(text)
        }
    }

    /** Cancel inside the 3 s window: nothing is sent, the words move into the composer. */
    fun cancelConfirm() = moveConfirmToComposer()

    fun editConfirm() = moveConfirmToComposer()

    private fun moveConfirmToComposer() {
        val confirm = _state.value.recording as? RecordingState.Confirm ?: return
        countdownJob?.cancel()
        countdownJob = null
        _state.update { s ->
            val merged = if (s.composer.isBlank()) confirm.text else s.composer.trimEnd() + " " + confirm.text
            s.copy(recording = RecordingState.Idle, composer = merged)
        }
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

    // ---- helpers ----

    private fun toast(message: String) = _state.update { it.copy(toast = Toast(message, ++toastSeq)) }

    /** Runs a send to its end even when the screen is left: the chat opens while the start is still running. */
    private suspend fun finishing(call: suspend () -> SendResult): SendResult = safe { withContext(NonCancellable) { call() } }

    private suspend fun safe(call: suspend () -> SendResult): SendResult = try {
        call()
    } catch (e: CancellationException) {
        throw e
    } catch (e: Exception) {
        SendResult.Failed(e.message ?: "Something went wrong")
    }

    companion object {
        const val QUEUED = "Queued — the Mac is off, it will be sent when it is back"
        private const val EMPTY_AFTER_MS = 1_500L
        private const val MAX_LISTEN_MS = 120_000L   // a tapped microphone must not stay open for good
        /** The Mac numbers its copies: "V2 · Fix the parser". */
        private val COPY_PREFIX = Regex("^V\\d+ · ")
    }
}

/** How long a recording error stays on screen; a tap closes it sooner. */
internal const val RECORDING_ERROR_MS = 6_000L

/** The repository answers with a value; anything thrown on the way becomes one too. */
internal suspend fun safeFork(repo: ConversationRepository, id: String): ForkResult {
    val r = try {
        repo.fork(id)
    } catch (e: CancellationException) {
        throw e
    } catch (e: Exception) {
        ForkResult.Failed(e.message.orEmpty())
    }
    return if (r is ForkResult.Failed && r.message.isBlank()) ForkResult.Failed("Could not copy the chat. Try again.") else r
}
