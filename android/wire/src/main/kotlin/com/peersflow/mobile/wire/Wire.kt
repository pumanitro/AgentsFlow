// Wire.kt
package com.peersflow.mobile.wire
import kotlinx.serialization.KSerializer
import kotlinx.serialization.Serializable
import kotlinx.serialization.descriptors.PrimitiveKind
import kotlinx.serialization.descriptors.PrimitiveSerialDescriptor
import kotlinx.serialization.encoding.Decoder
import kotlinx.serialization.encoding.Encoder
import kotlin.math.roundToLong

object ConvStates { const val STARTING = "starting"; const val WORKING = "working"; const val BLOCKED = "blocked"; const val DONE = "done"; const val FAILED = "failed"; const val IDLE = "idle" }
object Scopes { const val VIEW = "view"; const val TALK = "talk"; const val ADMIN = "admin" }
object Sources { const val DESKTOP = "desktop"; const val PHONE = "phone"; const val VOICE = "voice" }
object MessageKinds { const val USER = "user.text"; const val ASSISTANT = "assistant.text"; const val TOOL_USE = "tool_use"; const val TOOL_RESULT = "tool_result"; const val THINKING = "thinking"; const val SUBAGENT = "subagent"; const val NOTICE = "notice"; const val MACHINE = "machine" }
object MachineTypes { const val TEAMMATE = "teammate"; const val IDLE = "idle"; const val PEER = "peer"; const val TASK = "task"; const val COMMAND = "command"; const val COMPACT = "compact"; const val INTERRUPT = "interrupt" }
object SendOps { const val SPAWN = "spawn"; const val REPLY = "reply"; const val ANSWER = "answer" }
object SendStages { const val RECEIVED = "received"; const val STARTING = "starting"; const val DELIVERED = "delivered"; const val FAILED = "failed" }

@Serializable data class PeerSummary(val id: String, val name: String, val path: String, val remote: Boolean = false)
@Serializable data class ConversationSummary(
  val id: String, val peerId: String, val peerName: String, val title: String, val detail: String = "",
  val state: String, val rawState: String = "", val pinned: Boolean = true,
  val provider: String = "claude", val chatKind: String = "chat", val createdAt: String, val unpinnedAt: String? = null,
  val updatedAt: String, val delegatedBy: String? = null, val hasSession: Boolean = false, val host: String? = null,
  val model: String? = null,      // alias the chat was started with; null = the Mac's default model
  val forkOf: String? = null,     // id of the chat this one was copied from, when it is still in the list
  val pendingFork: Boolean = false)   // a copy not yet started on the Mac: it shows the original's messages, its first reply starts it
@Serializable data class QuestionOption(val label: String, val description: String? = null)
@Serializable data class JobQuestion(val id: String, val question: String, val options: List<QuestionOption> = emptyList())
@Serializable data class InFlight(val tasks: Int = 0, val queued: Int = 0, val kinds: List<String> = emptyList())
@Serializable data class TimelineRow(val at: String, val state: String, val detail: String)
@Serializable data class JobSlice(val state: String, val rawState: String = "", val detail: String = "", val tempo: String? = null,
  val needs: String? = null, val suggestedReply: String? = null, val questions: List<JobQuestion> = emptyList(),
  val inFlight: InFlight = InFlight(), val updatedAt: String? = null, val timeline: List<TimelineRow> = emptyList())
@Serializable data class ConversationDetail(val summary: ConversationSummary, val job: JobSlice? = null)
/** A message a machine wrote into the chat; `type` is one of [MachineTypes]. */
@Serializable data class MachineInfo(val type: String, val from: String? = null, val summary: String = "", val body: String? = null)
@Serializable data class MessageEntry(val id: String, val kind: String, val at: String, val text: String,
  val toolName: String? = null, val toolUseId: String? = null, val truncated: Boolean = false, val source: String? = null, val sidechain: Boolean = false,
  val machine: MachineInfo? = null)
@Serializable data class MessagesPage(val entries: List<MessageEntry>, val hasMore: Boolean, val cursor: Long, val end: Long)
@Serializable data class FeedItem(val seq: Long, val kind: String, val conversationId: String, val title: String, val peerName: String, val at: String,
  val spoken: String? = null, val needs: String? = null, val messageId: String? = null,
  val questions: List<JobQuestion> = emptyList(), val suggestedReply: String? = null)   // kind: "outcome"; an older Mac build may still send other kinds, the app ignores them
@Serializable data class Outage(val from: String, val to: String, val clean: Boolean)
@Serializable data class ServerHealth(val ok: Boolean = true, val hostname: String, val appVersion: String, val cliVersion: String = "", val uptimeSec: Long = 0,
  val now: String, val devMode: Boolean = false, val paused: Boolean = false, val load1: Double? = null, val lastOutage: Outage? = null,
  val features: List<String> = emptyList())
@Serializable data class DeviceInfo(val id: String, val name: String, val scopes: List<String>, val createdAt: String, val lastSeenAt: String)
@Serializable data class MeResponse(val device: DeviceInfo, val server: ServerHealth, val voicePeerId: String? = null)
@Serializable data class PairRequest(val code: String, val deviceName: String)
@Serializable data class PairResponse(val token: String, val deviceId: String, val scopes: List<String>, val sttProvider: String? = null, val sttKey: String? = null, val serverName: String)
/** A photo from the composer: JPEG/PNG bytes, base64. The Mac saves it and gives the agent its path. */
@Serializable data class ImageAttachment(val mime: String, val data: String)
@Serializable data class ReplyRequest(val text: String, val source: String, val clientId: String, val images: List<ImageAttachment> = emptyList())
@Serializable data class AnswerRequest(val questionId: String? = null, val text: String, val source: String? = null, val clientId: String)
@Serializable data class ReplyResponse(val ok: Boolean, val via: String? = null, val error: String? = null, val duplicate: Boolean = false)
@Serializable data class SpawnConversationRequest(val peerId: String, val prompt: String, val kind: String, val model: String? = null, val contract: String? = null,
  val clientId: String, val spokenAt: String? = null, val source: String? = null, val images: List<ImageAttachment> = emptyList())
/** What a Mac may offer beyond the first version ([ServerHealth.features]). */
object ServerFeatures { const val SPAWN_IMAGES = "spawn-images" }
@Serializable data class SpawnConversationResponse(val conversationId: String, val duplicate: Boolean = false)
@Serializable data class ForkRequest(val clientId: String)
@Serializable data class ForkResponse(val conversationId: String, val title: String = "", val reused: Boolean = false, val duplicate: Boolean = false)
/** GET /app/latest: the phone app build the Mac offers. */
@Serializable data class AppRelease(val available: Boolean = false, val versionCode: Int = 0, val versionName: String = "", val sizeBytes: Long = 0, val sha256: String = "", val builtAt: String = "")
@Serializable data class AppTicketResponse(val url: String, val expiresAt: String = "")
fun AppRelease.isNewerThan(installedVersionCode: Int): Boolean = available && versionCode > installedVersionCode
@Serializable data class VocabularyResponse(val words: List<String>, val updatedAt: String)
@Serializable data class MobileNotification(val id: String, val level: String, val title: String, val body: String? = null, val createdAt: String, val conversationId: String? = null, val peerName: String? = null)
@Serializable data class ApiErrorBody(val error: String, val code: String)
@Serializable data class PeersResponse(val peers: List<PeerSummary>)
@Serializable data class SummariesResponse(val summaries: List<ConversationSummary>)
@Serializable data class FeedResponse(val items: List<FeedItem>)
@Serializable data class NotificationsResponse(val notifications: List<MobileNotification>)
@Serializable data class OkResponse(val ok: Boolean = true)
@Serializable data class PingResponse(val ok: Boolean = true, val name: String = "", val v: Int = 1)

/** One entry of the model picker; id "" = the Mac's default model. `id` is what `claude --model` takes. */
@Serializable data class ModelOption(val id: String, val label: String)
@Serializable data class ModelsResponse(val models: List<ModelOption> = emptyList())
/** A slash command or skill an agent offers; `invocation` is what goes into the message, e.g. "/smart-commit". */
@Serializable data class SkillSummary(val name: String, val invocation: String, val description: String = "", val kind: String = "skill", val scope: String = "user")
@Serializable data class SkillsResponse(val skills: List<SkillSummary> = emptyList())

// Live conversation: mirrors of the `Live*` types in shared/mobile.ts.
/** GET /voice/live/config. `reason` (only when not available): "no_key" | "disabled" | "budget". */
@Serializable data class LiveVoiceConfig(val available: Boolean, val reason: String? = null, val provider: String = "", val model: String = "", val voice: String = "",
  val brainModel: String = "", val transport: String = "webrtc", val dataChannelLabel: String = "oai-events", val maxSessionSec: Int = 0, val silenceCloseSec: Int = 0)
/** `language`: "pl" | "en" | "auto". */
@Serializable data class LiveSessionCreateRequest(val sdp: String, val clientId: String, val source: String, val peerId: String? = null, val language: String? = null)
@Serializable data class LiveSessionCreateResponse(val id: String, val sdp: String, val provider: String = "", val dataChannelLabel: String = "oai-events")
@Serializable data class LiveCloseResponse(val ok: Boolean = true, @Serializable(with = WholeNumber::class) val usageSec: Long? = null, val costUsd: Double? = null)
@Serializable data class LiveTextRequest(val text: String, val clientId: String)
/** GET /voice/live/sessions/{id}. `state`: "connecting" | "ready" | "working" | "closing" | "closed" | "error". */
@Serializable data class LiveSessionStatus(val id: String, val state: String, val startedAt: String = "",
  @Serializable(with = WholeNumber::class) val usageSec: Long? = null, val brainBusy: Boolean = false, val tasks: List<LiveTaskRef> = emptyList())
@Serializable data class LiveTaskRef(val conversationId: String, val title: String = "")

/** A JSON number the Mac may send with a fraction (it is a TypeScript `number`), read as a rounded Long. */
internal object WholeNumber : KSerializer<Long> {
  override val descriptor = PrimitiveSerialDescriptor("com.peersflow.mobile.wire.WholeNumber", PrimitiveKind.DOUBLE)
  override fun serialize(encoder: Encoder, value: Long) = encoder.encodeLong(value)
  override fun deserialize(decoder: Decoder): Long = decoder.decodeDouble().roundToLong()
}
