package com.peersflow.mobile.live

import com.peersflow.mobile.wire.ApiResult
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class LiveErrorsTest {
    private fun http(message: String, status: Int = 503, code: String = "unavailable") = LiveErrors.ofApi(ApiResult.Err(code, message, status))

    @Test fun `the Mac's codes`() {
        assertEquals("no_key", http("live:no_key").code)
        assertEquals("no_credits", http("live:no_credits").code)
        assertEquals("budget", http("live:budget").code)
        assertEquals("Live conversation is switched off on the Mac.", http("live:disabled").message)
        assertEquals("The Mac has no agent for voice conversations.", http("live:disabled:no_voice_peer").message)
        val refused = http("live:provider:429:rate_limit_exceeded")
        assertEquals("provider", refused.code)
        assertEquals("The voice service refused the conversation (429 rate_limit_exceeded).", refused.message)
        assertEquals("The voice service refused the conversation (append_failed).", http("live:provider:0:append_failed").message)
    }

    @Test fun `codes match by prefix and unknown ones still get a line and the classic button`() {
        assertEquals("Live conversation is switched off on the Mac.", http("live:disabled:something_new").message)
        assertEquals("budget", http("live:budget:daily").code)
        assertEquals("This phone was unpaired.", LiveErrors.ofClosed("revoked:by_owner").line.message)
        val unknown = http("live:moon_phase:7")
        assertEquals("The live conversation could not go on (moon_phase 7).", unknown.message)
        assertTrue(unknown.canFallback)
        for (r in listOf("unknown", "remote_hangup", "something_new", "")) {
            assertEquals("The voice connection was lost.", LiveErrors.ofClosed(r).line.message)
            assertTrue(LiveErrors.ofClosed(r).line.canFallback)
        }
    }

    @Test fun `missing credit is recognised by the provider code too`() {
        assertEquals("no_credits", http("live:provider:429:insufficient_quota").code)
        assertEquals("no_credits", http("live:provider:0:credit_balance_exhausted").code)
    }

    @Test fun `no HTTP answer means the Mac is offline`() {
        val e = LiveErrors.ofApi(ApiResult.Err("transport", "timeout", 0, transport = true))
        assertEquals("mac_offline", e.code)
        assertTrue(e.canFallback)
    }

    @Test fun `lost access says so and offers no fallback that would fail as well`() {
        for ((reason, line) in listOf(
            "revoked" to "This phone was unpaired.",
            "paused" to "Mobile access is paused on the Mac.",
            "scope" to "This phone is view-only now.",
        )) {
            assertEquals(line, LiveErrors.ofClosed(reason).line.message)
            assertEquals(line, http("live:closed:$reason").message)
            assertFalse(LiveErrors.ofClosed(reason).line.canFallback)
            assertFalse(LiveErrors.ofClosed(reason).normal)
        }
        assertEquals("This phone was unpaired.", http("no", 401, "unauthorized").message)
        assertEquals("This phone is view-only now.", http("no", 403, "forbidden").message)
        assertEquals("Mobile access is paused on the Mac.", http("paused", 503, "paused").message)
    }

    @Test fun `an older Mac without the routes`() =
        assertEquals("Peers Flow on the Mac does not support live conversation yet.", http("no such route", 404, "not_found").message)

    @Test fun `running out of time is a normal end`() {
        for (r in listOf("silence", "max_duration", "expired")) assertTrue(r, LiveErrors.ofClosed(r).normal)
        assertFalse(LiveErrors.ofClosed("connection_lost").normal)
        assertEquals("no_credits", LiveErrors.ofClosed("live:no_credits").line.code)
    }
}
