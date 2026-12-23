package com.peersflow.mobile.live

import com.peersflow.mobile.wire.ApiResult
import com.peersflow.mobile.wire.LiveSessionStatus
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class LiveWatchTest {
    private fun ok(state: String) = LiveWatch.judge(ApiResult.Ok(LiveSessionStatus("live-1", state)))
    private fun err(code: String, status: Int, message: String = "x") = LiveWatch.judge(ApiResult.Err(code, message, status))
    private fun line(v: Verdict) = (v as Verdict.Gone).end.line.message

    @Test fun `a running conversation is alive, also while it closes`() {
        for (s in listOf("connecting", "ready", "working", "closing", "something_new")) assertEquals(s, Verdict.Alive, ok(s))
    }

    @Test fun `closed, error and not_found are a normal end`() {
        for (v in listOf(ok("closed"), ok("error"), err("not_found", 404))) {
            assertEquals("The conversation was closed on the Mac.", line(v))
            assertTrue((v as Verdict.Gone).end.normal)
        }
    }

    @Test fun `lost access is definite`() {
        assertEquals("This phone was unpaired.", line(err("unauthorized", 401)))
        assertEquals("This phone was unpaired.", line(err("unauthorized", 0, "not paired")))   // unpaired on the phone itself
        assertEquals("This phone is view-only now.", line(err("forbidden", 403)))
        assertEquals("Mobile access is paused on the Mac.", line(err("paused", 503)))
        assertFalse((err("paused", 503) as Verdict.Gone).end.normal)
    }

    @Test fun `the Mac's live codes are definite, other unavailability is not`() {
        val gone = err("unavailable", 503, "live:no_credits") as Verdict.Gone
        assertEquals("no_credits", gone.end.line.code)
        assertFalse(gone.end.normal)
        assertEquals(Verdict.Silent, err("unavailable", 503, "starting"))
    }

    @Test fun `no answer from the Mac app itself`() {
        assertEquals(Verdict.Silent, LiveWatch.judge(null))
        assertEquals(Verdict.Silent, LiveWatch.judge(ApiResult.Err("transport", "reset", 0, transport = true)))
        for ((code, status) in listOf("decode" to 200, "http_502" to 502, "http_404" to 404, "http_401" to 401, "internal" to 500, "rate_limited" to 429)) {
            assertEquals(code, Verdict.Silent, err(code, status))
        }
    }

    @Test fun `unsupported`() = assertEquals(Verdict.Unsupported, err("unsupported", 0))
}
