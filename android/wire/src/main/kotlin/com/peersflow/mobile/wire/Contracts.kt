// Contracts.kt
package com.peersflow.mobile.wire
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.emptyFlow
import kotlinx.coroutines.flow.flowOf

sealed interface ApiResult<out T> {
  data class Ok<T>(val value: T) : ApiResult<T>
  data class Err(val code: String, val message: String, val status: Int = 0, val transport: Boolean = false) : ApiResult<Nothing>  // transport=true ⇒ no HTTP answer at all
}
enum class ConnectionState { UNPAIRED, ONLINE, APP_DOWN, MAC_OFF, PAUSED, UNAUTHORIZED }
data class Session(val baseUrl: String, val token: String, val deviceId: String, val scopes: List<String>, val serverName: String, val sttKey: String?, val pairedAt: Long)
data class VoicePrefs(val voicePeerId: String? = null, val stayConnected: Boolean = true, val biometric: Boolean = false, val speakAlways: Boolean = true,
  val quietFrom: Int? = null, val quietTo: Int? = null, val ttsVoice: String = "marin", val liveStt: Boolean = true,
  val chatModel: String = "",     // model alias last picked for a new chat on this phone; "" = Default
  val liveConversation: Boolean = true, val wakeWord: Boolean = true, val wakeOnBattery: Boolean = true)

interface ApiClient {
  /** Speech key from the Mac (null when none is set there). */
  suspend fun voiceKey(): ApiResult<String?> = ApiResult.Err("unsupported", "voice key not available")
  suspend fun pinned(): ApiResult<PinnedListResponse> = ApiResult.Err("unsupported", "pinned list not available")
  /** Models offered for a new chat (GET /models); the first entry is the Mac's default (id ""). */
  suspend fun models(): ApiResult<List<ModelOption>> = ApiResult.Err("unsupported", "model list not available")
  /** Slash commands and skills of one agent (GET /peers/{id}/skills). */
  suspend fun skills(peerId: String): ApiResult<List<SkillSummary>> = ApiResult.Err("unsupported", "skills not available")
  suspend fun pair(baseUrl: String, req: PairRequest): ApiResult<PairResponse>          // the only call made before a Session exists
  suspend fun ping(): ApiResult<Unit>
  suspend fun me(): ApiResult<MeResponse>
  suspend fun health(): ApiResult<ServerHealth>
  suspend fun peers(): ApiResult<List<PeerSummary>>
  suspend fun conversations(filter: String? = null, peerId: String? = null): ApiResult<List<ConversationSummary>>
  suspend fun conversation(id: String): ApiResult<ConversationDetail>
  suspend fun messages(id: String, before: Long? = null, limit: Int = 50): ApiResult<MessagesPage>
  suspend fun reply(id: String, req: ReplyRequest): ApiResult<ReplyResponse>
  suspend fun answer(id: String, req: AnswerRequest): ApiResult<ReplyResponse>
  suspend fun stop(id: String): ApiResult<Unit>
  /** POST /conversations/{id}/model — switch a running chat's model ("" = Default). */
  suspend fun setModel(id: String, model: String): ApiResult<Unit> = ApiResult.Err("unavailable", "model switching is not supported")
  suspend fun done(id: String): ApiResult<Unit>
  suspend fun reopen(id: String): ApiResult<Unit>
  suspend fun spawn(req: SpawnConversationRequest): ApiResult<SpawnConversationResponse>
  /** Copy a chat (POST /conversations/{id}/fork); the copy starts on the Mac with its first message. */
  suspend fun fork(id: String, req: ForkRequest): ApiResult<ForkResponse> = ApiResult.Err("unsupported", "forking is not supported")
  /** The phone app build the Mac offers (GET /app/latest). */
  suspend fun appLatest(): ApiResult<AppRelease> = ApiResult.Err("unsupported", "app updates not available")
  /** A short-lived download link for that build (POST /app/ticket). */
  suspend fun appTicket(): ApiResult<AppTicketResponse> = ApiResult.Err("unsupported", "app updates not available")
  suspend fun outcomes(afterSeq: Long): ApiResult<List<FeedItem>>
  suspend fun vocabulary(): ApiResult<VocabularyResponse>
  suspend fun notifications(): ApiResult<List<MobileNotification>>
  suspend fun dismissNotification(id: String): ApiResult<Unit>
  /** Whether the Mac can run a live two-way conversation (GET /voice/live/config). */
  suspend fun liveConfig(): ApiResult<LiveVoiceConfig> = ApiResult.Err("unsupported", "live conversation not available")
  /** Swaps the phone's WebRTC offer for the answer (POST /voice/live/sessions). Failure messages start with a `live:*` code. */
  suspend fun liveCreate(req: LiveSessionCreateRequest): ApiResult<LiveSessionCreateResponse> = ApiResult.Err("unsupported", "live conversation not available")
  suspend fun liveClose(id: String, reason: String): ApiResult<LiveCloseResponse> = ApiResult.Err("unsupported", "live conversation not available")
  suspend fun liveText(id: String, req: LiveTextRequest): ApiResult<Unit> = ApiResult.Err("unsupported", "live conversation not available")
  /** Whether the Mac still runs this conversation (GET /voice/live/sessions/{id}). 404 `not_found` = it ended there, or the Mac app was restarted. */
  suspend fun liveStatus(id: String): ApiResult<LiveSessionStatus> = ApiResult.Err("unsupported", "live conversation not available")
  suspend fun probe(): ConnectionState                 // TCP connect to host:port, then GET /ping → ONLINE | APP_DOWN | MAC_OFF | PAUSED | UNAUTHORIZED; no session ⇒ UNPAIRED
}
interface SessionStore {
  val session: StateFlow<Session?>
  val prefs: StateFlow<VoicePrefs>
  fun save(session: Session)
  fun clear()
  fun updatePrefs(f: (VoicePrefs) -> VoicePrefs)
  fun lastSeq(): Long
  fun setLastSeq(seq: Long)
  fun lastSeenAt(): Long?
  fun setLastSeenAt(ms: Long)
}
interface EventStream {
  val events: SharedFlow<ServerEvent>
  val state: StateFlow<ConnectionState>
  fun start()
  fun stop()
  fun kick(reason: String)    // kick = reconnect now (network change, app open, tap)
  fun subscribe(ids: Set<String>)
  fun unsubscribe(ids: Set<String>)
}
enum class OutboxKind { REPLY, ANSWER, SPAWN }
data class OutboxItem(val id: String /* = clientId */, val kind: OutboxKind, val conversationId: String?, val peerId: String?, val text: String,
  val source: String, val chatKind: String = "chat", val spokenAt: String? = null, val createdAt: Long, val attempts: Int = 0, val lastError: String? = null, val needsDecision: Boolean = false)
data class FlushReport(val sent: Int, val duplicates: Int, val failed: Int, val stoppedOnTransport: Boolean)
interface Outbox {
  val items: Flow<List<OutboxItem>>
  suspend fun enqueue(item: OutboxItem)
  suspend fun remove(id: String)
  suspend fun retarget(id: String, peerId: String)  // "start a fresh chat with this text"
  suspend fun flush(): FlushReport                     // single-flight; createdAt order; stops at the first transport error
}
sealed interface SendResult {
  data class Sent(val via: String?, val conversationId: String? = null) : SendResult   // conversationId: set by startChat when the Mac created the chat
  data class Queued(val outboxId: String) : SendResult
  object Duplicate : SendResult
  data class Failed(val message: String, val notRunning: Boolean = false) : SendResult
}
enum class DeliveryStage { SENDING, RECEIVED, DELIVERED, QUEUED, FAILED }
/** One send of this phone that its chat does not show yet. [starting]: the Mac is launching the agent for it. */
data class Delivery(val clientId: String, val op: String, val conversationId: String?, val peerId: String?, val text: String, val source: String,
  val stage: DeliveryStage, val starting: Boolean = false, val error: String? = null, val notRunning: Boolean = false, val createdAt: Long, val imageCount: Int = 0)
sealed interface ForkResult {
  data class Forked(val conversationId: String, val title: String, val reused: Boolean) : ForkResult
  data class Failed(val message: String) : ForkResult
}
interface ConversationRepository {
  /** The desktop pinned list + History; null until first loaded. */
  fun pinnedList(): kotlinx.coroutines.flow.Flow<PinnedListResponse?> = kotlinx.coroutines.flow.flowOf(null)
  fun peers(): Flow<List<PeerSummary>>
  fun summaries(): Flow<List<ConversationSummary>>
  fun detail(id: String): Flow<ConversationDetail?>
  fun messages(id: String): Flow<List<MessageEntry>>
  suspend fun refresh(): Boolean
  suspend fun loadOlder(id: String): Boolean
  fun open(id: String)
  fun close(id: String)          // subscribe/unsubscribe live updates for a chat
  suspend fun send(id: String, text: String, source: String, images: List<ImageAttachment> = emptyList()): SendResult
  suspend fun answer(id: String, questionId: String?, text: String, source: String): SendResult
  suspend fun stop(id: String): SendResult
  /** Switch a running chat's model ("" = Default). Sent on success; Failed carries the Mac's reason. */
  suspend fun setModel(id: String, model: String): SendResult = SendResult.Failed("model switching is not supported")
  suspend fun done(id: String): SendResult
  suspend fun reopen(id: String): SendResult
  suspend fun startChat(peerId: String, prompt: String, kind: String, spokenAt: String?, source: String): SendResult
  /** Models for the picker. Never empty: the Mac's list, else the cached one, else [ModelCatalog.FALLBACK]. */
  suspend fun models(): List<ModelOption> = ModelCatalog.FALLBACK
  /** Skills of one agent, cached per peer; empty when none are known. [force] = ask the Mac again now. */
  suspend fun skills(peerId: String, force: Boolean = false): List<SkillSummary> = emptyList()
  /** [startChat] with the model for the new chat (null or "" = the Mac's default model). */
  suspend fun startChat(peerId: String, prompt: String, kind: String, spokenAt: String?, source: String, model: String?): SendResult =
    startChat(peerId, prompt, kind, spokenAt, source)
  /** Sends the chats do not show yet, oldest first. Only calls that pass a `clientId` appear here. */
  fun deliveries(): Flow<List<Delivery>> = flowOf(emptyList())
  suspend fun send(id: String, text: String, source: String, images: List<ImageAttachment>, clientId: String): SendResult = send(id, text, source, images)
  suspend fun startChat(peerId: String, prompt: String, kind: String, spokenAt: String?, source: String, model: String?, clientId: String): SendResult =
    startChat(peerId, prompt, kind, spokenAt, source, model)
  /** [startChat] with photos in the first message. [clientId] null = not tracked in [deliveries]. */
  suspend fun startChat(peerId: String, prompt: String, kind: String, spokenAt: String?, source: String, model: String?, clientId: String?, images: List<ImageAttachment>): SendResult = when {
    images.isNotEmpty() -> SendResult.Failed("photos are not supported here")
    clientId != null -> startChat(peerId, prompt, kind, spokenAt, source, model, clientId)
    else -> startChat(peerId, prompt, kind, spokenAt, source, model)
  }
  /** The photos of a send in [deliveries]; empty when they are no longer held. */
  fun deliveryImages(clientId: String): List<ImageAttachment> = emptyList()
  suspend fun retryDelivery(clientId: String): SendResult = SendResult.Failed("retry is not supported")   // same clientId again: the Mac de-duplicates
  suspend fun dismissDelivery(clientId: String) {}                                                        // also removes its outbox item
  suspend fun fork(id: String): ForkResult = ForkResult.Failed("forking is not supported")
}
interface OutcomesRepository {
  fun feed(): Flow<List<FeedItem>>
  fun unseenCount(): Flow<Int>
  suspend fun markSeen(uptoSeq: Long)
  suspend fun replay(): Int
  fun latestSeq(): Long
}
interface ServerStatusRepository { val state: StateFlow<ConnectionState>; val health: StateFlow<ServerHealth?>; val lastSeenAt: StateFlow<Long?>; val outboxCount: StateFlow<Int> }
interface ActionGate { suspend fun confirm(reason: String): Boolean }   // biometric; always true when disabled

// voice
data class SttConfig(val languages: List<String> = listOf("pl", "en"), val keywords: List<String> = emptyList(), val sampleRate: Int = 24000, val prompt: String? = null,
  /** Record until told to stop: silence ends nothing, and `endOfSpeech` then only means that recording broke off. */
  val keepListening: Boolean = false)
data class SttResult(val text: String, val language: String?, val provider: String, val durationMs: Long)
interface SttSession {
  val partial: StateFlow<String>
  /** Fires when the session ended by itself and hears nothing more. */
  val brokeOff: Flow<Unit> get() = emptyFlow()
  suspend fun feed(pcm16: ShortArray)
  suspend fun finish(): SttResult
  fun cancel()
}
interface SttProvider { val id: String; suspend fun start(config: SttConfig): SttSession }   // ids: "openai-live" | "openai-file" | "on-device"
interface AudioSource { val sampleRate: Int; fun frames(): Flow<ShortArray> }                 // 20 ms frames, mono PCM16
interface TtsHandle {
  suspend fun await()
  fun stop()
}
interface Tts { val id: String; suspend fun speak(text: String, voice: String?): TtsHandle }  // ids: "openai-realtime" | "on-device"
interface ListenHandle {
  val endOfSpeech: Flow<Unit>
  suspend fun finish(): SttResult
  fun cancel()
}   // endOfSpeech from VAD (1.2 s silence), see SttConfig.keepListening
interface VoiceEngine {
  fun listen(config: SttConfig, source: AudioSource, onPartial: (String) -> Unit): ListenHandle   // live → file fallback (1.5 s connect timeout / mid-utterance drop) → on-device when offline
  suspend fun speak(text: String, cacheKey: String?): TtsHandle                                   // openai → on-device
  val vocabulary: StateFlow<List<String>>
}

// live conversation
enum class LivePhase { IDLE, CONNECTING, LISTENING, USER_SPEAKING, ASSISTANT_SPEAKING, WORKING, ENDED, ERROR }
enum class AudioRoute { SPEAKER, EARPIECE, WIRED, BLUETOOTH }
data class LiveError(val code: String, val message: String, val canFallback: Boolean)   // no_key | no_credits | budget | mac_offline | mic_denied | provider | timeout | internal
data class AudioLevels(val mic: Float = 0f, val speaker: Float = 0f)                    // 0f..1f
data class LiveUiState(val phase: LivePhase = LivePhase.IDLE, val muted: Boolean = false, val userCaption: String = "", val assistantCaption: String = "",
  val workingDetail: String? = null, val workingSinceMs: Long? = null, val micLevel: Float = 0f, val error: LiveError? = null,
  val sessionId: String? = null, val startedAtMs: Long? = null, val route: AudioRoute = AudioRoute.SPEAKER,
  val reconnecting: Boolean = false)                  // CONNECTING again after the voice link dropped
sealed interface TransportState {
  data object New : TransportState
  data object Connecting : TransportState
  data object Connected : TransportState
  data class Failed(val reason: String) : TransportState
  data object Closed : TransportState
}
interface LiveVoiceTransport {                       // one per conversation
  val state: StateFlow<TransportState>
  val levels: StateFlow<AudioLevels>                 // the speaker level is LISA's voice as it arrives, also while it is cut
  val route: StateFlow<AudioRoute>
  suspend fun createOffer(): String                  // audio track + data channel, ICE gathering complete (cap 3 s)
  suspend fun acceptAnswer(sdp: String)
  fun setMuted(muted: Boolean)
  fun setSpeakerCut(cut: Boolean)                    // true: LISA is not heard, the call goes on
  fun close()
}
fun interface LiveVoiceTransportFactory { fun create(dataChannelLabel: String): LiveVoiceTransport }
interface LiveVoiceController {                      // process-wide
  val ui: StateFlow<LiveUiState>
  val active: StateFlow<Boolean>
  fun start(source: String)
  fun setMuted(muted: Boolean)
  fun end(reason: String = "user")
  fun sendTyped(text: String)
}

// wake word
data class WakeHit(val keyword: String, val atMs: Long)
enum class WakeStatus { OFF, LISTENING, WAITING_FOR_POWER, NEEDS_MIC, NEEDS_ASSISTANT, PAUSED }
interface WakeWordDetector {
  val detections: SharedFlow<WakeHit>
  val running: StateFlow<Boolean>
  fun start()
  fun stop()
}

/** Cross-module launch hooks, set once in AppGraph.init. */
object VoiceHooks {
  @Volatile var live: LiveVoiceController? = null
  @Volatile var liveIntent: ((ctx: android.content.Context, source: String) -> android.content.Intent)? = null
  @Volatile var classicIntent: ((ctx: android.content.Context, source: String, notice: String?) -> android.content.Intent)? = null
  @Volatile var showAssistant: ((source: String) -> Boolean)? = null     // false when the app is not the active assistant
  @Volatile var syncWake: ((ctx: android.content.Context) -> Unit)? = null
  @Volatile var holdMic: ((hold: Boolean) -> Unit)? = null               // true: "Hi Lisa" lets go of the microphone (waits for it, not on the main thread); false: it may listen again
  @Volatile var wakeStatus: ((ctx: android.content.Context) -> WakeStatus)? = null
}

/** The phone app's own updates. Implemented in :app, set once in AppGraph.init. */
interface AppUpdater {
  val release: StateFlow<AppRelease?>          // what the Mac offers; null = not asked yet
  val installedVersionCode: Int
  fun refresh()                                // asks the Mac again, at most once a minute
  fun install(ctx: android.content.Context)    // asks for a download link and opens it in the browser
}
object AppHooks { @Volatile var updater: AppUpdater? = null }
