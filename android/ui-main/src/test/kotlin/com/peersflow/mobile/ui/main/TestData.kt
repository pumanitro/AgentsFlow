package com.peersflow.mobile.ui.main

import com.peersflow.mobile.wire.ConversationRepository
import com.peersflow.mobile.wire.ConversationSummary
import com.peersflow.mobile.wire.Delivery
import com.peersflow.mobile.wire.DeliveryStage
import com.peersflow.mobile.wire.PeerSummary
import com.peersflow.mobile.wire.SendOps
import com.peersflow.mobile.wire.SendResult
import com.peersflow.mobile.wire.fakes.InMemoryConversationRepository

internal fun conv(
    id: String,
    peerId: String = "p1",
    state: String = "idle",
    pinned: Boolean = true,
    delegatedBy: String? = null,
) = ConversationSummary(
    id = id, peerId = peerId, peerName = peerId, title = "Title $id", state = state,
    pinned = pinned, createdAt = "2026-10-28T10:00:00Z", updatedAt = "2026-10-28T10:00:00Z", delegatedBy = delegatedBy,
)

internal fun delivery(
    clientId: String,
    stage: DeliveryStage = DeliveryStage.SENDING,
    op: String = SendOps.REPLY,
    conversationId: String? = "c1",
    peerId: String? = null,
    text: String = "hello",
    starting: Boolean = false,
    error: String? = null,
    notRunning: Boolean = false,
    imageCount: Int = 0,
) = Delivery(clientId, op, conversationId, peerId, text, "phone", stage, starting, error, notRunning, createdAt = 1, imageCount = imageCount)

internal fun peer(id: String) = PeerSummary(id = id, name = "Peer $id", path = "/tmp/$id")

/** Wraps the `:wire` in-memory repo so a test can script what each command answers. */
internal class ScriptedRepo(
    val base: InMemoryConversationRepository = InMemoryConversationRepository(),
) : ConversationRepository by base {
    var sendResult: SendResult = SendResult.Sent(null)
    val sends = mutableListOf<Triple<String, String, String>>() // id, text, source
    val sentImages = mutableListOf<List<com.peersflow.mobile.wire.ImageAttachment>>()
    val starts = mutableListOf<Pair<String, String>>() // peerId, prompt

    override suspend fun send(id: String, text: String, source: String, images: List<com.peersflow.mobile.wire.ImageAttachment>): SendResult {
        sends += Triple(id, text, source)
        return sendResult
    }

    /** Set to keep a send, a start or a fork waiting until the test completes it, like a slow Mac. */
    var hold: kotlinx.coroutines.CompletableDeferred<Unit>? = null
    /** Calls that ran to their end (a cancelled one does not). */
    var finished = 0

    // The overloads with a clientId are the ones the screens call; `by base` would bypass the recording.
    override suspend fun send(id: String, text: String, source: String, images: List<com.peersflow.mobile.wire.ImageAttachment>, clientId: String): SendResult {
        base.clientIds += clientId
        sentImages += images
        sends += Triple(id, text, source)
        hold?.await()
        finished++
        return sendResult
    }

    override suspend fun startChat(peerId: String, prompt: String, kind: String, spokenAt: String?, source: String, model: String?, clientId: String): SendResult {
        base.clientIds += clientId
        val r = startChat(peerId, prompt, kind, spokenAt, source, model)
        hold?.await()
        finished++
        return r
    }

    override suspend fun startChat(peerId: String, prompt: String, kind: String, spokenAt: String?, source: String, model: String?, clientId: String?, images: List<com.peersflow.mobile.wire.ImageAttachment>): SendResult {
        base.startedImages += images
        return startChat(peerId, prompt, kind, spokenAt, source, model, clientId!!)
    }

    var retryResult: SendResult = SendResult.Sent(null)
    override suspend fun retryDelivery(clientId: String): SendResult {
        base.retryDelivery(clientId)
        hold?.await()
        return retryResult
    }

    override suspend fun fork(id: String): com.peersflow.mobile.wire.ForkResult {
        hold?.await()
        return base.fork(id)
    }

    override suspend fun startChat(peerId: String, prompt: String, kind: String, spokenAt: String?, source: String): SendResult {
        starts += peerId to prompt
        return SendResult.Sent(null)
    }

    var modelResult: SendResult = SendResult.Sent(null)
    val modelSets = mutableListOf<Pair<String, String>>() // id, model
    override suspend fun setModel(id: String, model: String): SendResult {
        modelSets += id to model
        return modelResult
    }

    var startResult: SendResult = SendResult.Sent(null)
    /** Every 6-argument start: peerId, prompt, kind, source, model. */
    val modelStarts = mutableListOf<List<String?>>()

    // `by base` would forward this overload straight to base and skip the recording above.
    override suspend fun startChat(peerId: String, prompt: String, kind: String, spokenAt: String?, source: String, model: String?): SendResult {
        modelStarts += listOf(peerId, prompt, kind, source, model)
        base.startedModels += model
        return startResult
    }
}

internal fun photo(id: String) = ComposerImage(id, com.peersflow.mobile.wire.ImageAttachment("image/jpeg", "data-$id"))
