package com.peersflow.mobile.live

import com.peersflow.mobile.wire.ApiClient
import com.peersflow.mobile.wire.ApiResult
import com.peersflow.mobile.wire.AudioLevels
import com.peersflow.mobile.wire.ConnectionState
import com.peersflow.mobile.wire.LiveCloseResponse
import com.peersflow.mobile.wire.LivePhase
import com.peersflow.mobile.wire.LiveSessionCreateRequest
import com.peersflow.mobile.wire.LiveSessionCreateResponse
import com.peersflow.mobile.wire.LiveSessionStatus
import com.peersflow.mobile.wire.LiveVoiceEvent
import com.peersflow.mobile.wire.LiveVoiceTransportFactory
import com.peersflow.mobile.wire.ServerEvent
import com.peersflow.mobile.wire.TransportState
import com.peersflow.mobile.wire.VoicePrefs
import com.peersflow.mobile.wire.fakes.FakeApiClient
import com.peersflow.mobile.wire.fakes.FakeEventStream
import com.peersflow.mobile.wire.fakes.FakeLiveVoiceTransport
import com.peersflow.mobile.wire.fakes.InMemorySessionStore
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class LiveVoiceControllerTest {

    /** Holds back or replaces single calls of the shared fake. */
    private class Api(val fake: FakeApiClient = FakeApiClient()) : ApiClient by fake {
        var createError: ApiResult.Err? = null
        var createGate: CompletableDeferred<Unit>? = null
        var closeHangs = false
        val closeAsked = mutableListOf<Pair<String, String>>()

        override suspend fun liveCreate(req: LiveSessionCreateRequest): ApiResult<LiveSessionCreateResponse> {
            createGate?.await()
            return createError ?: fake.liveCreate(req)
        }

        override suspend fun liveClose(id: String, reason: String): ApiResult<LiveCloseResponse> {
            closeAsked += id to reason
            if (closeHangs) awaitCancellation()
            return fake.liveClose(id, reason)
        }

        /** When set, status checks never return. */
        var statusHangs = false
        val statusAt = mutableListOf<Long>()
        var now: () -> Long = { 0 }

        override suspend fun liveStatus(id: String): ApiResult<LiveSessionStatus> {
            statusAt += now()
            val r = fake.liveStatus(id)
            if (statusHangs) awaitCancellation()
            return r
        }

        override suspend fun liveConfig() = fake.liveConfig()
        override suspend fun liveText(id: String, req: com.peersflow.mobile.wire.LiveTextRequest) = fake.liveText(id, req)
    }

    private class Service(val log: MutableList<String>) : LiveServiceControl {
        var on = false
        override fun start() { on = true; log += "on" }
        override fun stop() { on = false; log += "off" }
    }

    private inner class Rig(val test: TestScope, prefs: VoicePrefs = VoicePrefs(voicePeerId = "lisa")) {
        val api = Api().also { it.now = { test.testScheduler.currentTime } }
        val events = FakeEventStream()
        val service = Service(mutableListOf())
        val transports = mutableListOf<FakeLiveVoiceTransport>()
        var prepare: (FakeLiveVoiceTransport) -> Unit = {}
        val live = LiveVoiceControllerImpl(
            api, events, InMemorySessionStore(initialPrefs = prefs),
            LiveVoiceTransportFactory { label -> FakeLiveVoiceTransport(label).also { prepare(it); transports += it } },
            test.backgroundScope, service, clock = { test.testScheduler.currentTime },
        )
        val transport get() = transports.last()
        val ui get() = live.ui.value

        fun start() { live.start("tile"); test.runCurrent() }
        fun event(e: LiveVoiceEvent, id: String = "live-1") {
            assertTrue(events.events.tryEmit(ServerEvent.VoiceLive(id, "now", e)))
            test.runCurrent()
        }
        fun pass(ms: Long) { test.advanceTimeBy(ms); test.runCurrent() }
        fun status(e: ApiResult<LiveSessionStatus>?) { api.fake.liveStatusDefault = e }
        fun assertTalking() { assertEquals(LivePhase.LISTENING, ui.phase); assertEquals(0, transport.closeCount) }
        fun assertReleased() {
            assertFalse(live.active.value)
            assertFalse(service.on)
            transports.forEach { assertEquals(1, it.closeCount) }
        }
    }

    private fun rig(body: suspend TestScope.(Rig) -> Unit) = runTest { body(Rig(this)) }

    // ---- start ----

    @Test fun `start opens the service, swaps the offer for the answer and listens`() = rig { r ->
        r.live.start("tile")
        assertTrue("the service starts before start() returns", r.service.on)
        assertTrue(r.live.active.value)
        assertEquals(LivePhase.CONNECTING, r.ui.phase)
        runCurrent()
        val req = r.api.fake.liveCreates.single()
        assertEquals("fake-offer", req.sdp)
        assertEquals("tile", req.source)
        assertEquals("lisa", req.peerId)
        assertEquals("oai-events", r.transport.dataChannelLabel)
        assertEquals(listOf("fake-answer"), r.transport.answers)
        assertEquals(LivePhase.LISTENING, r.ui.phase)
        assertEquals("live-1", r.ui.sessionId)
        assertTrue(r.events.started)
    }

    @Test fun `a second start joins the running conversation`() = rig { r ->
        r.start(); r.start()
        assertEquals(1, r.transports.size)
    }

    @Test fun `connecting waits for the voice link, at most 10 s`() = rig { r ->
        r.prepare = { it.connectOnAnswer = false }
        r.start()
        advanceTimeBy(9_999)
        assertEquals(LivePhase.CONNECTING, r.ui.phase)
        advanceTimeBy(2)
        runCurrent()
        assertEquals(LivePhase.ERROR, r.ui.phase)
        assertEquals("timeout", r.ui.error?.code)
        assertEquals(listOf("live-1" to "timeout"), r.api.closeAsked)
        r.assertReleased()
    }

    @Test fun `mute chosen while connecting holds`() = rig { r ->
        r.live.start("tile")
        r.live.setMuted(true)
        runCurrent()
        assertTrue(r.transport.muted)
        assertTrue(r.ui.muted)
        r.live.setMuted(false)
        assertFalse(r.transport.muted)
    }

    @Test fun `typed text waits for the connection, then goes out`() = rig { r ->
        r.live.start("e2e")
        r.live.sendTyped("What is next?")
        assertEquals(0, r.api.fake.liveTexts.size)
        runCurrent()
        r.live.sendTyped("And then?")
        runCurrent()
        assertEquals(listOf("What is next?", "And then?"), r.api.fake.liveTexts.map { it.second.text })
        assertEquals("live-1", r.api.fake.liveTexts.first().first)
    }

    // ---- while talking ----

    @Test fun `levels decide who has the floor, sampled also when they stop changing`() = rig { r ->
        r.start()
        r.transport.levels.value = AudioLevels(mic = 0.003f)
        r.pass(1_000)
        r.transport.levels.value = AudioLevels(mic = 0.2f)
        r.pass(800)
        assertEquals(LivePhase.USER_SPEAKING, r.ui.phase)
        r.pass(5_000)   // the same loud level all the time: a noise, not a voice
        assertEquals(LivePhase.LISTENING, r.ui.phase)
        r.transport.levels.value = AudioLevels(speaker = 0.3f)
        r.pass(200)
        assertEquals(LivePhase.ASSISTANT_SPEAKING, r.ui.phase)
        r.transport.levels.value = AudioLevels()
        r.pass(SpeechMeter.HOLD_MS + 200)
        assertEquals(LivePhase.LISTENING, r.ui.phase)
    }

    @Test fun `only this session's events count, including those before the id was known`() = rig { r ->
        r.api.createGate = CompletableDeferred()
        r.start()
        r.event(LiveVoiceEvent.Caption("user", "early", 0, 1))
        r.event(LiveVoiceEvent.Caption("user", "foreign", 0, 1), id = "live-9")
        r.api.createGate!!.complete(Unit)
        runCurrent()
        assertEquals("early", r.ui.userCaption)
        r.event(LiveVoiceEvent.Caption("assistant", "other", 0, 1), id = "live-9")
        r.event(LiveVoiceEvent.Brain("started", "d1", 0, null, null))
        assertEquals("", r.ui.assistantCaption)
        assertEquals(LivePhase.WORKING, r.ui.phase)
    }

    @Test fun `the event stream is reopened when the app lets it go`() = rig { r ->
        r.start()
        r.events.stop()
        advanceTimeBy(5_001)
        assertTrue(r.events.started)
    }

    // ---- end ----

    @Test fun `end tells the Mac, closes the voice link, then turns the service off`() = rig { r ->
        r.start()
        r.live.end()
        assertEquals(LivePhase.ENDED, r.ui.phase)
        assertNull(r.ui.error)
        assertTrue("silent at once", r.transport.muted)
        runCurrent()
        assertEquals(listOf("live-1" to "user"), r.api.closeAsked)
        r.assertReleased()
        assertEquals(listOf("on", "off"), r.service.log)
    }

    @Test fun `a Mac that does not answer the close holds the microphone 2 s at most`() = rig { r ->
        r.api.closeHangs = true
        r.start()
        r.live.end()
        advanceTimeBy(1_999)
        assertTrue(r.live.active.value)
        assertEquals(0, r.transport.closeCount)
        advanceTimeBy(2)
        runCurrent()
        r.assertReleased()
    }

    @Test fun `starting again while the last one closes keeps the service on`() = rig { r ->
        r.api.closeHangs = true
        r.start()
        r.live.end()
        r.start()
        assertEquals(LivePhase.CONNECTING, r.ui.phase)
        advanceTimeBy(2_001)
        runCurrent()
        assertEquals(LivePhase.LISTENING, r.ui.phase)
        assertEquals("live-2", r.ui.sessionId)
        assertTrue(r.live.active.value)
        assertTrue(r.service.on)
        assertEquals(1, r.transports[0].closeCount)
    }

    @Test fun `a session that opens after End is closed on the Mac`() = rig { r ->
        r.api.createGate = CompletableDeferred()
        r.start()
        r.live.end()
        runCurrent()
        r.assertReleased()
        assertEquals(0, r.api.closeAsked.size)
        r.api.createGate!!.complete(Unit)
        runCurrent()
        assertEquals(listOf("live-1" to "abandoned"), r.api.closeAsked)
    }

    @Test fun `a start call without an answer gives up after 20 s and still closes the late session`() = rig { r ->
        r.api.createGate = CompletableDeferred()
        r.start()
        advanceTimeBy(20_001)
        runCurrent()
        assertEquals("timeout", r.ui.error?.code)
        r.assertReleased()
        r.api.createGate!!.complete(Unit)
        runCurrent()
        assertEquals(listOf("live-1" to "abandoned"), r.api.closeAsked)
    }

    @Test fun `closed by the Mac ends with its line and is not closed twice`() = rig { r ->
        r.start()
        r.event(LiveVoiceEvent.Closed("revoked", 12, 0.01))
        assertEquals(LivePhase.ERROR, r.ui.phase)
        assertEquals("This phone was unpaired.", r.ui.error?.message)
        assertEquals(0, r.api.closeAsked.size)
        r.assertReleased()
    }

    @Test fun `closed for silence is a normal end`() = rig { r ->
        r.start()
        r.event(LiveVoiceEvent.Closed("silence", 60, 0.05))
        assertEquals(LivePhase.ENDED, r.ui.phase)
        assertEquals("timeout", r.ui.error?.code)
    }

    @Test fun `an error state ends at once, before the slow closed event`() = rig { r ->
        r.start()
        r.event(LiveVoiceEvent.State("error", "live:no_credits"))
        assertEquals("no_credits", r.ui.error?.code)
        r.event(LiveVoiceEvent.Closed("connection_lost", 1, null))
        assertEquals("no_credits", r.ui.error?.code)
        r.assertReleased()
    }

    @Test fun `out of credit after connecting falls back like a failed start`() {
        for (last in listOf(LiveVoiceEvent.State("error", "live:no_credits"), LiveVoiceEvent.Closed("live:no_credits", null, null))) rig { r ->
            r.start()
            assertEquals(LivePhase.LISTENING, r.ui.phase)
            r.event(last)
            assertEquals(LivePhase.ERROR, r.ui.phase)
            assertEquals("no_credits", LiveView.autoFallback(r.ui)?.code)
        }
    }

    @Test fun `any closed or error event hangs up the voice link at once, without asking the Mac`() {
        val reasons = listOf("silence", "max_duration", "replaced", "stopped", "revoked", "paused", "scope", "close_requested", "expired",
            "content", "remote_hangup", "connection_lost", "unknown", "user", "live:provider:503:busy", "live:no_key", "never_heard_of")
        val events = reasons.map { LiveVoiceEvent.Closed(it, null, null) } + LiveVoiceEvent.State("error", "live:provider:0:timeout")
        for (e in events) rig { r ->
            r.api.closeHangs = true
            r.start()
            r.event(e)
            assertEquals("$e", 1, r.transport.closeCount)
            assertEquals("$e", 0, r.api.closeAsked.size)
            assertTrue("$e", r.ui.error!!.message.isNotBlank())
            r.assertReleased()
        }
    }

    @Test fun `closed before the start call has answered never opens the microphone`() = rig { r ->
        r.api.createGate = CompletableDeferred()
        r.start()
        r.event(LiveVoiceEvent.Closed("live:provider:0:network", null, null))
        r.api.createGate!!.complete(Unit)
        runCurrent()
        assertEquals(LivePhase.ERROR, r.ui.phase)
        assertEquals(emptyList<String>(), r.transport.answers)
        r.assertReleased()
    }

    @Test fun `a failure cuts the link before telling a Mac that may not answer`() = rig { r ->
        r.api.closeHangs = true
        r.prepare = { it.connectOnAnswer = false }
        r.start()
        advanceTimeBy(10_001)
        runCurrent()
        assertEquals(1, r.transport.closeCount)
        assertEquals(listOf("live-1" to "timeout"), r.api.closeAsked)
    }

    @Test fun `a lost voice link ends the conversation`() = rig { r ->
        for (down in listOf(TransportState.Failed("ice"), TransportState.Closed)) {
            r.start()
            r.transport.state.value = down
            advanceTimeBy(1_501)
            runCurrent()
            assertEquals(LivePhase.ERROR, r.ui.phase)
            assertEquals("The voice connection was lost.", r.ui.error?.message)
            assertFalse(r.live.active.value)
        }
        assertEquals(2, r.api.closeAsked.size)
    }

    @Test fun `a microphone that fails later is named`() = rig { r ->
        r.start()
        r.transport.state.value = TransportState.Failed("mic_failed")
        advanceTimeBy(1_501)
        runCurrent()
        assertEquals("mic_denied", r.ui.error?.code)
    }

    @Test fun `the Mac's reason wins over the lost link it causes`() = rig { r ->
        r.start()
        r.transport.state.value = TransportState.Closed
        advanceTimeBy(500)
        r.event(LiveVoiceEvent.Closed("max_duration", 900, 0.75))
        assertEquals(LivePhase.ENDED, r.ui.phase)
        assertEquals("The time limit for one conversation was reached.", r.ui.error?.message)
    }

    // ---- the status check ----

    private val offline = ApiResult.Err("transport", "timeout", 0, transport = true)

    @Test fun `status is asked only while talking, every 20 s when all is well`() = rig { r ->
        r.prepare = { it.connectOnAnswer = false }
        r.start()
        r.pass(9_000)
        assertEquals(0, r.api.statusAt.size)
        r.transport.state.value = TransportState.Connected
        r.pass(60_000)
        assertEquals(listOf(29_000L, 49_000L, 69_000L), r.api.statusAt)
        assertEquals(listOf("live-1", "live-1", "live-1"), r.api.fake.liveStatusCalls)
        r.live.end()
        r.pass(100_000)
        assertEquals(3, r.api.statusAt.size)
    }

    @Test fun `a change of the event stream brings a check, and the pace follows it`() = rig { r ->
        r.start()
        r.pass(3_000)
        r.events.state.value = ConnectionState.APP_DOWN
        r.pass(11_500)
        assertEquals(listOf(4_000L, 9_000L, 14_000L), r.api.statusAt)
        r.events.state.value = ConnectionState.ONLINE   // at 14.5 s
        r.pass(41_000)
        assertEquals(listOf(4_000L, 9_000L, 14_000L, 15_500L, 35_500L, 55_500L), r.api.statusAt)
    }

    @Test fun `a conversation the Mac no longer knows ends at once as a normal end`() {
        val answers = listOf(
            ApiResult.Err("not_found", "no such session", 404),
            ApiResult.Ok(LiveSessionStatus("live-1", "closed")),
            ApiResult.Ok(LiveSessionStatus("live-1", "error")),
        )
        for (a in answers) rig { r ->
            r.start()
            r.status(a)
            r.pass(20_000)
            assertEquals(LivePhase.ENDED, r.ui.phase)
            assertEquals("The conversation was closed on the Mac.", r.ui.error?.message)
            assertEquals(0, r.api.closeAsked.size)
            r.assertReleased()
        }
    }

    @Test fun `lost access ends at once with its own line`() {
        val cases = listOf(
            ApiResult.Err("unauthorized", "unknown or revoked device", 401) to "This phone was unpaired.",
            ApiResult.Err("forbidden", "no", 403) to "This phone is view-only now.",
            ApiResult.Err("paused", "mobile access is paused on the Mac", 503) to "Mobile access is paused on the Mac.",
            ApiResult.Err("unavailable", "live:disabled", 503) to "Live conversation is switched off on the Mac.",
        )
        for ((answer, line) in cases) rig { r ->
            r.start()
            r.status(answer)
            r.pass(20_000)
            assertEquals(LivePhase.ERROR, r.ui.phase)
            assertEquals(line, r.ui.error?.message)
            assertEquals(line, 0, r.api.closeAsked.size)
            r.assertReleased()
        }
    }

    @Test fun `a silent Mac ends the conversation after 60 s, link first`() = rig { r ->
        r.api.closeHangs = true
        r.start()
        r.status(offline)
        r.pass(20_000 + 59_000)
        r.assertTalking()
        assertEquals("one check per 5 s", 12, r.api.statusAt.size)
        r.pass(1_000)
        assertEquals(LivePhase.ERROR, r.ui.phase)
        assertEquals("Your Mac stopped answering, so the conversation was ended.", r.ui.error?.message)
        assertEquals("timeout", r.ui.error?.code)
        assertNull("the user decides about the classic flow", LiveView.autoFallback(r.ui))
        assertEquals(1, r.transport.closeCount)   // although the Mac still has not answered this:
        assertEquals(listOf("live-1" to "unreachable"), r.api.closeAsked)
        r.pass(2_000)
        r.assertReleased()
    }

    @Test fun `one answer resets the silence`() = rig { r ->
        r.start()
        r.status(offline)
        r.pass(20_000 + 50_000)
        r.status(null)
        r.pass(5_000)
        r.status(offline)
        r.pass(20_000 + 50_000)
        r.assertTalking()
        r.pass(10_000)
        assertEquals("timeout", r.ui.error?.code)
    }

    @Test fun `a check that never returns is given up after 4 s and the next one still runs`() = rig { r ->
        r.api.statusHangs = true
        r.start()
        r.pass(31_000)
        assertEquals(listOf(20_000L, 25_000L, 30_000L), r.api.statusAt)
        r.pass(48_999)
        r.assertTalking()
        r.pass(1)
        assertEquals("timeout", r.ui.error?.code)
    }

    @Test fun `answers that are not the Mac app's own do not end it`() {
        for ((code, status) in listOf("http_502" to 502, "http_404" to 404, "internal" to 500, "rate_limited" to 429)) rig { r ->
            r.start()
            r.status(ApiResult.Err(code, "internal error", status))
            r.pass(20_000 + 59_000)
            r.assertTalking()
            r.pass(1_000)
            assertEquals(code, "timeout", r.ui.error?.code)
        }
    }

    @Test fun `an answering Mac with a dead event stream gets a kick, every 15 s at most`() = rig { r ->
        r.start()
        r.events.kicks.clear()   // the one of the start
        r.pass(1_000)
        r.events.state.value = ConnectionState.MAC_OFF
        r.pass(1_000)            // first check at 2 s, then 7, 12, 17 ...
        assertEquals(1, r.events.kicks.size)
        r.pass(14_999)
        assertEquals(1, r.events.kicks.size)
        r.pass(1)
        assertEquals(2, r.events.kicks.size)
    }

    @Test fun `closed event and status check never end it twice`() = rig { r ->
        r.start()
        r.event(LiveVoiceEvent.Closed("silence", 1, null))
        r.pass(100_000)
        assertEquals(0, r.api.statusAt.size)
        r.start()
        r.status(ApiResult.Err("not_found", "no such session", 404))
        r.pass(20_000)
        val ended = r.ui
        r.event(LiveVoiceEvent.Closed("revoked", 1, null), id = "live-2")
        assertEquals(ended, r.ui)
        r.assertReleased()
    }

    @Test fun `a client that cannot ask stops asking and talks on`() = rig { r ->
        r.start()
        r.status(ApiResult.Err("unsupported", "live conversation not available"))
        r.pass(200_000)
        assertEquals(1, r.api.statusAt.size)
        r.assertTalking()
    }

    // ---- failures before the conversation ----

    @Test fun `failures before the voice link is made`() {
        data class Case(val name: String, val code: String, val set: (Rig) -> Unit)
        val cases = listOf(
            Case("no key", "no_key") { it.api.fake.liveConfig = it.api.fake.liveConfig.copy(available = false, reason = "no_key") },
            Case("budget", "budget") { it.api.fake.liveConfig = it.api.fake.liveConfig.copy(available = false, reason = "budget") },
            Case("Mac off", "mac_offline") { it.api.fake.nextError = ApiResult.Err("transport", "x", 0, transport = true) },
            Case("no credit", "no_credits") { it.api.createError = ApiResult.Err("unavailable", "live:no_credits", 503) },
            Case("Mac lost", "mac_offline") { it.api.createError = ApiResult.Err("transport", "x", 0, transport = true) },
            Case("no permission", "mic_denied") { r -> r.prepare = { it.offerError = SecurityException("RECORD_AUDIO") } },
            Case("microphone taken", "mic_denied") { r -> r.prepare = { it.offerError = IllegalStateException("mic_failed") } },
            Case("phone audio", "internal") { r -> r.prepare = { it.offerError = IllegalStateException("adm") } },
        )
        for (c in cases) rig { r ->
            c.set(r)
            r.start()
            assertEquals(c.name, LivePhase.ERROR, r.ui.phase)
            assertEquals(c.name, c.code, r.ui.error?.code)
            assertEquals(c.name, true, r.ui.error?.canFallback)
            assertEquals(c.name, 0, r.api.closeAsked.size)
            r.assertReleased()
        }
    }
}
