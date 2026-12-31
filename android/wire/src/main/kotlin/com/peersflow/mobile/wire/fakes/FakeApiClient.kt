package com.peersflow.mobile.wire.fakes

import com.peersflow.mobile.wire.AnswerRequest
import com.peersflow.mobile.wire.ApiResult
import com.peersflow.mobile.wire.AppRelease
import com.peersflow.mobile.wire.AppTicketResponse
import com.peersflow.mobile.wire.ConnectionState
import com.peersflow.mobile.wire.ConversationDetail
import com.peersflow.mobile.wire.ConversationSummary
import com.peersflow.mobile.wire.FeedItem
import com.peersflow.mobile.wire.ForkRequest
import com.peersflow.mobile.wire.ForkResponse
import com.peersflow.mobile.wire.LiveCloseResponse
import com.peersflow.mobile.wire.LiveSessionCreateRequest
import com.peersflow.mobile.wire.LiveSessionCreateResponse
import com.peersflow.mobile.wire.LiveSessionStatus
import com.peersflow.mobile.wire.LiveTextRequest
import com.peersflow.mobile.wire.LiveVoiceConfig
import com.peersflow.mobile.wire.MeResponse
import com.peersflow.mobile.wire.DeviceInfo
import com.peersflow.mobile.wire.MessageEntry
import com.peersflow.mobile.wire.MessagesPage
import com.peersflow.mobile.wire.ModelCatalog
import com.peersflow.mobile.wire.ModelOption
import com.peersflow.mobile.wire.SkillSummary
import com.peersflow.mobile.wire.MobileNotification
import com.peersflow.mobile.wire.PairRequest
import com.peersflow.mobile.wire.PairResponse
import com.peersflow.mobile.wire.PeerSummary
import com.peersflow.mobile.wire.ReplyRequest
import com.peersflow.mobile.wire.ReplyResponse
import com.peersflow.mobile.wire.Scopes
import com.peersflow.mobile.wire.ServerHealth
import com.peersflow.mobile.wire.SpawnConversationRequest
import com.peersflow.mobile.wire.SpawnConversationResponse
import com.peersflow.mobile.wire.VocabularyResponse

/**
 * In-memory [com.peersflow.mobile.wire.ApiClient]. Tests mutate the public lists; [nextError] makes the next call fail once.
 * `pair` succeeds only for code [TEST_CODE] and returns token [TEST_TOKEN].
 */
class FakeApiClient(
    val peers: MutableList<PeerSummary> = mutableListOf(),
    val summaries: MutableList<ConversationSummary> = mutableListOf(),
    val details: MutableMap<String, ConversationDetail> = mutableMapOf(),
    val messages: MutableMap<String, MutableList<MessageEntry>> = mutableMapOf(),
    val feed: MutableList<FeedItem> = mutableListOf(),
    val notifications: MutableList<MobileNotification> = mutableListOf(),
    val vocabulary: MutableList<String> = mutableListOf(),
) : com.peersflow.mobile.wire.ApiClient {

    var nextError: ApiResult.Err? = null
    var health: ServerHealth = ServerHealth(hostname = "fake-mac", appVersion = "0.0.0", now = "1970-01-01T00:00:00Z")
    var probeState: ConnectionState = ConnectionState.ONLINE

    /** Every request body the fake received, newest last, so tests can assert what was sent. */
    val replies = mutableListOf<Pair<String, ReplyRequest>>()
    val answers = mutableListOf<Pair<String, AnswerRequest>>()
    val spawns = mutableListOf<SpawnConversationRequest>()
    val actions = mutableListOf<Pair<String, String>>()   // (action, conversationId): stop / done / reopen / dismiss

    private fun <T> answer(value: () -> T): ApiResult<T> {
        val err = nextError
        if (err != null) {
            nextError = null
            return err
        }
        return ApiResult.Ok(value())
    }

    override suspend fun pair(baseUrl: String, req: PairRequest): ApiResult<PairResponse> {
        val err = nextError
        if (err != null) {
            nextError = null
            return err
        }
        if (req.code != TEST_CODE) return ApiResult.Err("unauthorized", "pairing code rejected", 401)
        return ApiResult.Ok(
            PairResponse(
                token = TEST_TOKEN, deviceId = "fake-device", scopes = listOf(Scopes.VIEW, Scopes.TALK),
                serverName = health.hostname,
            ),
        )
    }

    override suspend fun ping(): ApiResult<Unit> = answer { }

    override suspend fun me(): ApiResult<MeResponse> = answer {
        MeResponse(
            device = DeviceInfo("fake-device", "Fake phone", listOf(Scopes.VIEW, Scopes.TALK), health.now, health.now),
            server = health,
        )
    }

    override suspend fun health(): ApiResult<ServerHealth> = answer { health }

    override suspend fun peers(): ApiResult<List<PeerSummary>> = answer { peers.toList() }

    val modelList: MutableList<ModelOption> = ModelCatalog.FALLBACK.toMutableList()
    val skillsByPeer: MutableMap<String, List<SkillSummary>> = mutableMapOf()
    override suspend fun models(): ApiResult<List<ModelOption>> = answer { modelList.toList() }
    override suspend fun skills(peerId: String): ApiResult<List<SkillSummary>> = answer { skillsByPeer[peerId].orEmpty() }

    override suspend fun conversations(filter: String?, peerId: String?): ApiResult<List<ConversationSummary>> = answer {
        summaries.filter { peerId == null || it.peerId == peerId }
    }

    override suspend fun conversation(id: String): ApiResult<ConversationDetail> {
        val detail = details[id] ?: summaries.firstOrNull { it.id == id }?.let { ConversationDetail(it) }
        if (detail == null && nextError == null) return ApiResult.Err("not_found", "no conversation $id", 404)
        return answer { detail!! }
    }

    override suspend fun messages(id: String, before: Long?, limit: Int): ApiResult<MessagesPage> = answer {
        val all = messages[id].orEmpty()
        val endIdx = before?.toInt()?.coerceIn(0, all.size) ?: all.size
        val startIdx = (endIdx - limit).coerceAtLeast(0)
        MessagesPage(all.subList(startIdx, endIdx).toList(), hasMore = startIdx > 0, cursor = startIdx.toLong(), end = all.size.toLong())
    }

    override suspend fun reply(id: String, req: ReplyRequest): ApiResult<ReplyResponse> = answer {
        replies += id to req
        ReplyResponse(ok = true, via = "open-chat")
    }

    override suspend fun answer(id: String, req: AnswerRequest): ApiResult<ReplyResponse> = answer {
        answers += id to req
        ReplyResponse(ok = true, via = "open-chat")
    }

    override suspend fun stop(id: String): ApiResult<Unit> = answer { actions += "stop" to id }

    override suspend fun setModel(id: String, model: String): ApiResult<Unit> = answer { actions += "model:$model" to id }

    override suspend fun done(id: String): ApiResult<Unit> = answer { actions += "done" to id }

    override suspend fun reopen(id: String): ApiResult<Unit> = answer { actions += "reopen" to id }

    override suspend fun spawn(req: SpawnConversationRequest): ApiResult<SpawnConversationResponse> = answer {
        spawns += req
        SpawnConversationResponse(conversationId = "fake-${spawns.size}")
    }

    override suspend fun outcomes(afterSeq: Long): ApiResult<List<FeedItem>> = answer { feed.filter { it.seq > afterSeq } }

    override suspend fun vocabulary(): ApiResult<VocabularyResponse> = answer { VocabularyResponse(vocabulary.toList(), health.now) }

    override suspend fun notifications(): ApiResult<List<MobileNotification>> = answer { notifications.toList() }

    override suspend fun dismissNotification(id: String): ApiResult<Unit> = answer {
        notifications.removeAll { it.id == id }
        actions += "dismiss" to id
    }

    /** Live conversation: what [liveConfig] answers, and every call received (session ids are "live-1", "live-2", ...). */
    var liveConfig: LiveVoiceConfig = LiveVoiceConfig(
        available = true, provider = "openai-gpt-live", model = "fake-live", voice = "fake", brainModel = "fake-brain",
        maxSessionSec = 1800, silenceCloseSec = 120,
    )
    var liveAnswerSdp: String = "fake-answer"
    val liveCreates = mutableListOf<LiveSessionCreateRequest>()
    val liveCloses = mutableListOf<Pair<String, String>>()   // (session id, reason)
    val liveTexts = mutableListOf<Pair<String, LiveTextRequest>>()

    override suspend fun liveConfig(): ApiResult<LiveVoiceConfig> = answer { liveConfig }

    override suspend fun liveCreate(req: LiveSessionCreateRequest): ApiResult<LiveSessionCreateResponse> = answer {
        liveCreates += req
        LiveSessionCreateResponse(
            id = "live-${liveCreates.size}", sdp = liveAnswerSdp,
            provider = liveConfig.provider, dataChannelLabel = liveConfig.dataChannelLabel,
        )
    }

    override suspend fun liveClose(id: String, reason: String): ApiResult<LiveCloseResponse> = answer {
        liveCloses += id to reason
        LiveCloseResponse(ok = true)
    }

    override suspend fun liveText(id: String, req: LiveTextRequest): ApiResult<Unit> = answer { liveTexts += id to req }

    /** Live status: scripted per session id, else [liveStatusDefault], else a "ready" status. Every call is recorded. */
    val liveStatusAnswers = mutableMapOf<String, ApiResult<LiveSessionStatus>>()
    var liveStatusDefault: ApiResult<LiveSessionStatus>? = null
    val liveStatusCalls = mutableListOf<String>()

    override suspend fun liveStatus(id: String): ApiResult<LiveSessionStatus> {
        liveStatusCalls += id
        return liveStatusAnswers[id] ?: liveStatusDefault ?: answer { LiveSessionStatus(id = id, state = "ready") }
    }

    /** Fork and app update: what they answer, and every fork asked for as (conversation id, request). */
    val forks = mutableListOf<Pair<String, ForkRequest>>()
    var forkResponse: ForkResponse = ForkResponse(conversationId = "fake-fork", title = "Fake fork")
    var release: AppRelease = AppRelease()
    var ticket: AppTicketResponse = AppTicketResponse(url = "http://fake-mac/api/v1/app/download/fake")

    override suspend fun fork(id: String, req: ForkRequest): ApiResult<ForkResponse> = answer {
        forks += id to req
        forkResponse
    }

    override suspend fun appLatest(): ApiResult<AppRelease> = answer { release }

    override suspend fun appTicket(): ApiResult<AppTicketResponse> = answer { ticket }

    override suspend fun probe(): ConnectionState = probeState

    companion object {
        const val TEST_CODE = "TEST-CODE"
        const val TEST_TOKEN = "t-test"
    }
}
