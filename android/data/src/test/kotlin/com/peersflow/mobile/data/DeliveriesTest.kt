package com.peersflow.mobile.data

import com.peersflow.mobile.data.logic.Deliveries
import com.peersflow.mobile.data.logic.InFlight
import com.peersflow.mobile.wire.Delivery
import com.peersflow.mobile.wire.DeliveryStage
import com.peersflow.mobile.wire.DeliveryStage.DELIVERED
import com.peersflow.mobile.wire.DeliveryStage.FAILED
import com.peersflow.mobile.wire.DeliveryStage.QUEUED
import com.peersflow.mobile.wire.DeliveryStage.RECEIVED
import com.peersflow.mobile.wire.DeliveryStage.SENDING
import com.peersflow.mobile.wire.MessageEntry
import com.peersflow.mobile.wire.MessageKinds
import com.peersflow.mobile.wire.OutboxItem
import com.peersflow.mobile.wire.OutboxKind
import com.peersflow.mobile.wire.SendOps
import com.peersflow.mobile.wire.SendStages
import com.peersflow.mobile.wire.ServerEvent
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class DeliveriesTest {
    private fun reply(id: String = "k", text: String = "ship it", conv: String? = "c1", photos: Int = 0, at: Long = 1) =
        Delivery(id, SendOps.REPLY, conv, null, text, "phone", SENDING, createdAt = at, imageCount = photos)
    private fun spawn(id: String = "k") = Delivery(id, SendOps.SPAWN, null, "p1", "do it", "phone", SENDING, createdAt = 1)
    private fun list(vararg d: Delivery): List<InFlight> = d.fold(emptyList()) { l, x -> Deliveries.add(l, x) }
    private fun ev(stage: String, id: String = "k", op: String = SendOps.REPLY, conv: String? = null, error: String? = null) =
        ServerEvent.SendProgress(id, op, stage, conv, error)
    private fun List<InFlight>.on(e: ServerEvent.SendProgress, now: Long = 100) = Deliveries.progress(this, e, now)
    private fun List<InFlight>.one(): Delivery = single().delivery
    private fun user(text: String, kind: String = MessageKinds.USER) = MessageEntry("m-$text", kind, "2026-12-28T10:00:00Z", text)

    @Test fun liveStagesMoveForward() {
        var l = list(reply())
        assertEquals(SENDING, l.one().stage)
        l = l.on(ev(SendStages.RECEIVED))
        assertEquals(RECEIVED, l.one().stage)
        l = l.on(ev(SendStages.STARTING))
        assertEquals(RECEIVED, l.one().stage)
        assertTrue(l.one().starting)
        l = l.on(ev(SendStages.DELIVERED))
        assertEquals(DELIVERED, l.one().stage)
        assertFalse(l.one().starting)
    }

    @Test fun startingFillsTheConversationOfASpawnOnly() {
        assertEquals("new", list(spawn()).on(ev(SendStages.STARTING, op = SendOps.SPAWN, conv = "new")).one().conversationId)
        assertEquals("c1", list(reply()).on(ev(SendStages.STARTING, conv = "other")).one().conversationId)
        assertEquals("new", list(spawn()).on(ev(SendStages.DELIVERED, op = SendOps.SPAWN, conv = "new")).one().conversationId)
        val kept = list(spawn()).on(ev(SendStages.STARTING, op = SendOps.SPAWN, conv = "new")).on(ev(SendStages.DELIVERED, op = SendOps.SPAWN))
        assertEquals("new", kept.one().conversationId)
    }

    @Test fun liveFailureCarriesItsError() {
        val d = list(reply()).on(ev(SendStages.STARTING)).on(ev(SendStages.FAILED, error = "no capacity")).one()
        assertEquals(FAILED, d.stage)
        assertEquals("no capacity", d.error)
        assertFalse(d.starting)
    }

    @Test fun neverBackwardsAndUnknownIdsAreIgnored() {
        val delivered = list(reply()).on(ev(SendStages.DELIVERED))
        val failed = list(reply()).on(ev(SendStages.FAILED, error = "x"))
        for (stage in listOf(SendStages.RECEIVED, SendStages.STARTING, SendStages.DELIVERED, SendStages.FAILED)) {
            assertEquals(delivered, delivered.on(ev(stage), now = 999))
            assertEquals(failed, failed.on(ev(stage), now = 999))
        }
        val l = list(reply())
        assertEquals(l, l.on(ev(SendStages.DELIVERED, id = "someone-else")))
        assertEquals(l, l.on(ev("a-stage-of-a-newer-mac")))
    }

    @Test fun theHttpAnswerWinsAndIsFinal() {
        val refused = Deliveries.failed(list(reply()).on(ev(SendStages.DELIVERED)), "k", "not running", notRunning = true)
        assertEquals(FAILED, refused.one().stage)
        assertTrue(refused.one().notRunning)
        assertNull(refused.single().deliveredAt)
        assertEquals(refused, refused.on(ev(SendStages.DELIVERED)))

        val ok = Deliveries.delivered(list(spawn()).on(ev(SendStages.FAILED, error = "x")), "k", "new", now = 5)
        assertEquals(DELIVERED, ok.one().stage)
        assertNull(ok.one().error)
        assertEquals("new", ok.one().conversationId)
        assertEquals(ok, ok.on(ev(SendStages.FAILED, error = "late")))
    }

    @Test fun retryOnlyRestartsAFailedOne() {
        val failed = Deliveries.failed(list(reply()), "k", "not running", notRunning = true)
        val again = Deliveries.retry(failed, "k")
        assertEquals(reply(), again.one())                                      // like new: no error, same id and createdAt
        assertEquals(RECEIVED, again.on(ev(SendStages.RECEIVED)).one().stage)   // the old answer no longer blocks events
        val sending = list(reply())
        assertEquals(sending, Deliveries.retry(sending, "k"))
    }

    @Test fun landsByTextWhateverTheWhitespace() {
        val l = Deliveries.delivered(list(reply(text = " ship\n it ")), "k", null, now = 1)
        assertEquals(emptyList<InFlight>(), Deliveries.landed(l, "c1", listOf(user("please ship   it now"))))
        assertEquals(l, Deliveries.landed(l, "c1", listOf(user("something else"))))
        assertEquals(l, Deliveries.landed(l, "c2", listOf(user("ship it"))))
        assertEquals(l, Deliveries.landed(l, "c1", listOf(user("ship it", MessageKinds.ASSISTANT), user("ship it", MessageKinds.MACHINE))))
    }

    @Test fun photoSendLandsOnTheImageMarker() {
        val l = Deliveries.delivered(list(reply(text = "", photos = 1)), "k", null, now = 1)
        assertEquals(l, Deliveries.landed(l, "c1", listOf(user("an ordinary message"))))   // an empty text is contained in everything
        assertEquals(emptyList<InFlight>(), Deliveries.landed(l, "c1", listOf(user("[Image #1] look\n\nfooter"))))
        val noPhoto = Deliveries.delivered(list(reply()), "k", null, now = 1)
        assertEquals(noPhoto, Deliveries.landed(noPhoto, "c1", listOf(user("[Image #1] look"))))
    }

    /** The chat often shows the message before the slow HTTP answer is back. */
    @Test fun landingBeforeTheAnswerRemovesItOnceDelivered() {
        val early = Deliveries.landed(list(reply()), "c1", listOf(user("ship it")))
        assertEquals(SENDING, early.one().stage)
        assertEquals(emptyList<InFlight>(), Deliveries.delivered(early, "k", null, now = 1))
        assertEquals(emptyList<InFlight>(), early.on(ev(SendStages.DELIVERED)))
    }

    @Test fun deliveredGoesAfterTwoMinutes() {
        val l = Deliveries.delivered(list(reply()).on(ev(SendStages.DELIVERED), now = 1_000), "k", null, now = 60_000)   // counted from the first sign
        assertEquals(l, Deliveries.expire(l, 120_999))
        assertEquals(emptyList<InFlight>(), Deliveries.expire(l, 121_000))
        val open = list(reply("a")) + Deliveries.failed(list(reply("b")), "b", "x", false)
        assertEquals(open, Deliveries.expire(open, Long.MAX_VALUE))
    }

    @Test fun mergesWithTheOutboxOldestFirst() {
        fun item(id: String, at: Long, stuck: Boolean = false, kind: OutboxKind = OutboxKind.REPLY) =
            OutboxItem(id, kind, "c1", null, "t-$id", "phone", createdAt = at, lastError = if (stuck) "gone" else "hiccup", needsDecision = stuck)
        val merged = Deliveries.merge(
            list(reply("b", at = 20)),
            listOf(item("c", 30, stuck = true), item("a", 10, kind = OutboxKind.SPAWN), item("b", 20)),
        )
        assertEquals(listOf("a" to QUEUED, "b" to SENDING, "c" to FAILED), merged.map { it.clientId to it.stage })
        assertEquals(listOf<String?>(null, null, "gone"), merged.map { it.error })
        assertEquals(SendOps.SPAWN, merged.first().op)
        assertEquals(emptyList<DeliveryStage>(), Deliveries.merge(Deliveries.remove(list(reply()), "k"), emptyList()).map { it.stage })
    }
}
