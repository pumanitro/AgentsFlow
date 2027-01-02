package com.peersflow.mobile.ui.main

import com.peersflow.mobile.wire.DeliveryStage
import com.peersflow.mobile.wire.SendOps
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class DeliveryUiTest {
    private fun words(stage: DeliveryStage, op: String = SendOps.REPLY, starting: Boolean = false) =
        deliveryText(delivery("k", stage, op, starting = starting), "LISA").also {
            assertFalse(it.retry || it.delete || it.startNewChat)
        }.let { Triple(it.res, it.arg, it.tone) }

    @Test fun sendingReadsTheSameEverywhere() {
        for (op in listOf(SendOps.SPAWN, SendOps.REPLY, SendOps.ANSWER)) {
            assertEquals(Triple(R.string.delivery_sending, null, DeliveryTone.INFO), words(DeliveryStage.SENDING, op))
        }
    }

    @Test fun receivedSaysWhatTheMacDoesNow() {
        val s = DeliveryStage.RECEIVED
        assertEquals(Triple(R.string.delivery_received_new, "LISA", DeliveryTone.INFO), words(s, SendOps.SPAWN))
        assertEquals(Triple(R.string.delivery_received_new, "LISA", DeliveryTone.INFO), words(s, SendOps.SPAWN, starting = true))
        assertEquals(Triple(R.string.delivery_received_reply, null, DeliveryTone.INFO), words(s))
        assertEquals(Triple(R.string.delivery_received_reply, null, DeliveryTone.INFO), words(s, SendOps.ANSWER))
        assertEquals(Triple(R.string.delivery_received_copy, null, DeliveryTone.INFO), words(s, starting = true))
    }

    @Test fun deliveredTellsANewChatFromAReply() {
        val s = DeliveryStage.DELIVERED
        assertEquals(Triple(R.string.delivery_delivered_new, null, DeliveryTone.OK), words(s, SendOps.SPAWN, starting = true))
        assertEquals(Triple(R.string.delivery_delivered_reply, null, DeliveryTone.OK), words(s))
        assertEquals(Triple(R.string.delivery_delivered_reply, null, DeliveryTone.OK), words(s, starting = true))
    }

    @Test fun queuedIsAWarningWithoutButtons() {
        for (op in listOf(SendOps.SPAWN, SendOps.REPLY)) {
            assertEquals(Triple(R.string.delivery_queued, null, DeliveryTone.WARN), words(DeliveryStage.QUEUED, op))
        }
    }

    @Test fun failedGivesTheReasonWithRetryAndDelete() {
        assertEquals(DeliveryText(R.string.delivery_failed, "Directory does not exist", DeliveryTone.ERROR, retry = true, delete = true),
            deliveryText(delivery("k", DeliveryStage.FAILED, SendOps.SPAWN, error = " Directory does not exist\n"), "LISA"))
        assertEquals(DeliveryText(R.string.delivery_failed_no_reason, null, DeliveryTone.ERROR, retry = true, delete = true),
            deliveryText(delivery("k", DeliveryStage.FAILED, error = " "), "LISA"))
    }

    /** A queued message the Mac refused later: the outbox keeps only the error text, so `notRunning` is false. */
    @Test fun aQueuedMessageRefusedLaterReadsWellAndOffersRetryAndDelete() {
        assertEquals(DeliveryText(R.string.delivery_failed, "the chat is not running", DeliveryTone.ERROR, retry = true, delete = true),
            deliveryText(delivery("k", DeliveryStage.FAILED, error = "the chat is not running", notRunning = false), "LISA"))
    }

    @Test fun aChatThatDoesNotRunOffersANewChat() {
        val d = delivery("k", DeliveryStage.FAILED, error = "The chat is not running", notRunning = true)
        val t = deliveryText(d, "LISA")
        assertTrue(t.startNewChat && t.retry && t.delete)
        assertEquals("The chat is not running", t.arg)
        // a new chat cannot take the photos along
        assertTrue(deliveryText(d.copy(imageCount = 1), "LISA").startNewChat)
        assertTrue(deliveryText(d.copy(text = "", imageCount = 1), "LISA").startNewChat)
    }
}
