package com.peersflow.mobile.data.logic

import com.peersflow.mobile.wire.Delivery
import com.peersflow.mobile.wire.DeliveryStage
import com.peersflow.mobile.wire.ImageAttachment
import com.peersflow.mobile.wire.MessageEntry
import com.peersflow.mobile.wire.MessageKinds
import com.peersflow.mobile.wire.OutboxItem
import com.peersflow.mobile.wire.OutboxKind
import com.peersflow.mobile.wire.SendOps
import com.peersflow.mobile.wire.SendStages
import com.peersflow.mobile.wire.ServerEvent

/** Everything needed to send a message again; the item's id is the clientId. */
data class SendRequest(val item: OutboxItem, val model: String? = null, val images: List<ImageAttachment> = emptyList())

/**
 * A [Delivery] plus what the screens do not need. [answered]: the HTTP answer is in, so live events no longer count.
 * [landed]: its chat already shows the text. [deliveredAt]: when it first became DELIVERED.
 */
data class InFlight(
    val delivery: Delivery,
    val request: SendRequest? = null,
    val answered: Boolean = false,
    val landed: Boolean = false,
    val deliveredAt: Long? = null,
)

/**
 * The life of a send, as pure functions over the in-flight list: SENDING → RECEIVED → DELIVERED | FAILED, then gone
 * once the chat shows it. Stages never go backwards; only the HTTP answer may correct a final stage a live event set.
 */
object Deliveries {
    /** A delivered message its chat never shows (a slash command, a chat that is not open) goes after this long. */
    const val KEEP_DELIVERED_MS = 2 * 60 * 1000L

    fun add(list: List<InFlight>, delivery: Delivery, request: SendRequest? = null): List<InFlight> =
        remove(list, delivery.clientId) + InFlight(delivery, request)

    /** A live `send.progress` event. */
    fun progress(list: List<InFlight>, e: ServerEvent.SendProgress, now: Long): List<InFlight> = edit(list, e.clientId) { f ->
        val d = f.delivery
        if (f.answered || d.stage == DeliveryStage.DELIVERED || d.stage == DeliveryStage.FAILED) return@edit f
        when (e.stage) {
            SendStages.RECEIVED -> f.copy(delivery = d.copy(stage = DeliveryStage.RECEIVED))
            SendStages.STARTING ->
                f.copy(delivery = d.copy(starting = true, conversationId = if (e.op == SendOps.SPAWN) e.conversationId ?: d.conversationId else d.conversationId))
            SendStages.DELIVERED -> f.toDelivered(e.conversationId, now)
            SendStages.FAILED -> f.toFailed(e.error, notRunning = false)
            else -> f
        }
    }

    /** The HTTP answer: delivered (a duplicate counts too). */
    fun delivered(list: List<InFlight>, clientId: String, conversationId: String?, now: Long): List<InFlight> =
        edit(list, clientId) { it.toDelivered(conversationId, now)?.copy(answered = true) }

    /** The HTTP answer: refused. */
    fun failed(list: List<InFlight>, clientId: String, error: String?, notRunning: Boolean): List<InFlight> =
        edit(list, clientId) { it.toFailed(error, notRunning).copy(answered = true) }

    /** FAILED → SENDING, open for live events again; any other stage is left alone. */
    fun retry(list: List<InFlight>, clientId: String): List<InFlight> = edit(list, clientId) { f ->
        if (f.delivery.stage != DeliveryStage.FAILED) f
        else f.copy(delivery = f.delivery.copy(stage = DeliveryStage.SENDING, starting = false, error = null, notRunning = false), answered = false)
    }

    fun remove(list: List<InFlight>, clientId: String): List<InFlight> = list.filterNot { it.delivery.clientId == clientId }

    /**
     * New [entries] of a chat arrived. The chat often shows a message before the slow HTTP answer is back, so a match
     * on an undelivered one is only remembered: it goes as soon as it is DELIVERED.
     */
    fun landed(list: List<InFlight>, conversationId: String, entries: List<MessageEntry>): List<InFlight> = list.mapNotNull { f ->
        when {
            f.delivery.conversationId != conversationId || entries.none { shows(it, f.delivery) } -> f
            f.delivery.stage == DeliveryStage.DELIVERED -> null
            else -> f.copy(landed = true)
        }
    }

    fun expire(list: List<InFlight>, now: Long): List<InFlight> = list.filterNot { it.deliveredAt != null && now - it.deliveredAt >= KEEP_DELIVERED_MS }

    /** What the screens see: the in-flight ones plus every outbox item that is not in flight, oldest first. */
    fun merge(list: List<InFlight>, outbox: List<OutboxItem>): List<Delivery> {
        val ids = list.mapTo(HashSet()) { it.delivery.clientId }
        return (list.map { it.delivery } + outbox.filterNot { it.id in ids }.map(::queued)).sortedBy { it.createdAt }
    }

    fun of(r: SendRequest): Delivery = with(r.item) {
        Delivery(id, op(kind), conversationId, peerId, text, source, DeliveryStage.SENDING, createdAt = createdAt, imageCount = r.images.size)
    }

    private fun queued(i: OutboxItem) = Delivery(
        i.id, op(i.kind), i.conversationId, i.peerId, i.text, i.source,
        stage = if (i.needsDecision) DeliveryStage.FAILED else DeliveryStage.QUEUED,
        error = if (i.needsDecision) i.lastError else null, createdAt = i.createdAt,
    )

    private fun op(kind: OutboxKind) = when (kind) {
        OutboxKind.REPLY -> SendOps.REPLY
        OutboxKind.ANSWER -> SendOps.ANSWER
        OutboxKind.SPAWN -> SendOps.SPAWN
    }

    private fun shows(e: MessageEntry, d: Delivery): Boolean {
        if (e.kind != MessageKinds.USER) return false
        val shown = squash(e.text)
        val sent = squash(d.text)
        // Every text contains the empty one, so a photo without words may only match on its marker.
        return (sent.isNotEmpty() && sent in shown) || (d.imageCount > 0 && shown.startsWith("[Image #1]"))
    }

    private fun squash(s: String) = s.trim().replace(WHITESPACE, " ")
    private val WHITESPACE = Regex("\\s+")

    /** Null = its chat shows it already, nothing left to track. */
    private fun InFlight.toDelivered(conversationId: String?, now: Long): InFlight? =
        if (landed) null
        else copy(
            delivery = delivery.copy(stage = DeliveryStage.DELIVERED, starting = false, error = null, notRunning = false,
                conversationId = conversationId ?: delivery.conversationId),
            deliveredAt = deliveredAt ?: now,
        )

    private fun InFlight.toFailed(error: String?, notRunning: Boolean) = copy(
        delivery = delivery.copy(stage = DeliveryStage.FAILED, starting = false, error = error, notRunning = notRunning), deliveredAt = null,
    )

    private inline fun edit(list: List<InFlight>, clientId: String, f: (InFlight) -> InFlight?): List<InFlight> =
        list.mapNotNull { if (it.delivery.clientId == clientId) f(it) else it }
}
