package com.peersflow.mobile.data

import com.peersflow.mobile.wire.AnswerRequest
import com.peersflow.mobile.wire.ApiClient
import com.peersflow.mobile.wire.ApiResult
import com.peersflow.mobile.wire.ReplyRequest
import com.peersflow.mobile.wire.ReplyResponse
import com.peersflow.mobile.wire.SpawnConversationRequest
import com.peersflow.mobile.wire.SpawnConversationResponse
import com.peersflow.mobile.wire.fakes.FakeApiClient

/**
 * Delegates to [FakeApiClient] but lets a test script the next answers of reply / answer / spawn, and records
 * every write call in order (successful or not) in [calls].
 */
class ScriptedApiClient(val base: FakeApiClient = FakeApiClient()) : ApiClient by base {
    val replyScript = ArrayDeque<ApiResult<ReplyResponse>>()
    val answerScript = ArrayDeque<ApiResult<ReplyResponse>>()
    val spawnScript = ArrayDeque<ApiResult<SpawnConversationResponse>>()

    /** ("reply" | "answer" | "spawn", clientId, text) in call order. */
    val calls = mutableListOf<Triple<String, String, String>>()
    val spawnRequests = mutableListOf<SpawnConversationRequest>()
    val modelsScript = ArrayDeque<ApiResult<List<com.peersflow.mobile.wire.ModelOption>>>()
    val skillsScript = ArrayDeque<ApiResult<List<com.peersflow.mobile.wire.SkillSummary>>>()
    var modelsCalls = 0
    /** Peer ids skills() was asked for, in call order. */
    val skillsCalls = mutableListOf<String>()

    /** Runs while a reply / spawn is "on the wire" (recorded, not answered yet): suspend in it, or emit live events. */
    var onReply: suspend (ReplyRequest) -> Unit = {}
    var onSpawn: suspend (SpawnConversationRequest) -> Unit = {}
    val replyRequests = mutableListOf<ReplyRequest>()
    /** (conversation id, before) of every page asked for. */
    val pageCalls = mutableListOf<Pair<String, Long?>>()

    /** Runs while a page is on the wire; suspend in it for a slow network. */
    var onPage: suspend (Long?) -> Unit = {}
    /** Answers of the next pages: an error, or null for the base fake's page. */
    val pageErrors = ArrayDeque<ApiResult.Err?>()

    override suspend fun messages(id: String, before: Long?, limit: Int): ApiResult<com.peersflow.mobile.wire.MessagesPage> {
        pageCalls += id to before
        onPage(before)
        pageErrors.removeFirstOrNull()?.let { if (it != null) return it }
        return base.messages(id, before, limit)
    }

    /** Scripted answer if any, else the base fake's list. */
    override suspend fun models(): ApiResult<List<com.peersflow.mobile.wire.ModelOption>> {
        modelsCalls++
        return modelsScript.removeFirstOrNull() ?: base.models()
    }

    override suspend fun skills(peerId: String): ApiResult<List<com.peersflow.mobile.wire.SkillSummary>> {
        skillsCalls += peerId
        return skillsScript.removeFirstOrNull() ?: base.skills(peerId)
    }

    override suspend fun reply(id: String, req: ReplyRequest): ApiResult<ReplyResponse> {
        calls += Triple("reply", req.clientId, req.text)
        replyRequests += req
        onReply(req)
        return replyScript.removeFirstOrNull() ?: ApiResult.Ok(ReplyResponse(ok = true, via = "open-chat"))
    }

    override suspend fun answer(id: String, req: AnswerRequest): ApiResult<ReplyResponse> {
        calls += Triple("answer", req.clientId, req.text)
        return answerScript.removeFirstOrNull() ?: ApiResult.Ok(ReplyResponse(ok = true, via = "open-chat"))
    }

    override suspend fun spawn(req: SpawnConversationRequest): ApiResult<SpawnConversationResponse> {
        calls += Triple("spawn", req.clientId, req.prompt)
        spawnRequests += req
        onSpawn(req)
        return spawnScript.removeFirstOrNull() ?: ApiResult.Ok(SpawnConversationResponse("new-${spawnRequests.size}"))
    }
}
