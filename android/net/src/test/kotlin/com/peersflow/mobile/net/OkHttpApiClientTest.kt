package com.peersflow.mobile.net

import com.peersflow.mobile.wire.AnswerRequest
import com.peersflow.mobile.wire.ApiResult
import com.peersflow.mobile.wire.AppRelease
import com.peersflow.mobile.wire.AppTicketResponse
import com.peersflow.mobile.wire.ConnectionState
import com.peersflow.mobile.wire.ForkRequest
import com.peersflow.mobile.wire.ForkResponse
import com.peersflow.mobile.wire.LiveCloseResponse
import com.peersflow.mobile.wire.LiveSessionCreateRequest
import com.peersflow.mobile.wire.LiveSessionCreateResponse
import com.peersflow.mobile.wire.LiveSessionStatus
import com.peersflow.mobile.wire.LiveTextRequest
import com.peersflow.mobile.wire.LiveVoiceConfig
import com.peersflow.mobile.wire.PairRequest
import com.peersflow.mobile.wire.PairResponse
import com.peersflow.mobile.wire.ReplyRequest
import com.peersflow.mobile.wire.ReplyResponse
import com.peersflow.mobile.wire.SpawnConversationRequest
import com.peersflow.mobile.wire.SpawnConversationResponse
import com.peersflow.mobile.wire.WireJson
import com.peersflow.mobile.wire.fakes.InMemorySessionStore
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.SocketPolicy
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.util.concurrent.TimeUnit

class OkHttpApiClientTest {
    private lateinit var server: MockWebServer
    private lateinit var store: InMemorySessionStore
    private lateinit var api: OkHttpApiClient

    @Before
    fun setUp() {
        server = MockWebServer().apply { start() }
        store = InMemorySessionStore(TestData.session(server.url("/").toString()))
        api = OkHttpApiClient(store, TestData.client())
    }

    @After
    fun tearDown() {
        runCatching { server.shutdown() }
    }

    private fun json(code: Int, body: String) =
        MockResponse().setResponseCode(code).setHeader("Content-Type", "application/json").setBody(body)

    @Test
    fun pairPostsJsonWithoutBearerAndDecodesTheResponse() = runBlocking {
        store.clear()
        server.enqueue(json(200, """{"token":"tok","deviceId":"d9","scopes":["view","talk"],"serverName":"mac","extra":1}"""))

        val r = api.pair(server.url("/").toString(), PairRequest("ABCD-EFGH", "Pixel"))

        assertEquals(ApiResult.Ok(PairResponse("tok", "d9", listOf("view", "talk"), serverName = "mac")), r)
        val req = server.takeRequest()
        assertEquals("POST", req.method)
        assertEquals("/api/v1/pair", req.path)
        assertNull(req.getHeader("Authorization"))
        assertEquals("application/json; charset=utf-8", req.getHeader("Content-Type"))
        assertEquals("PeersFlowMobile/0.1 (Android)", req.getHeader("User-Agent"))
        val body = WireJson.parseToJsonElement(req.body.readUtf8()).jsonObject
        assertEquals("ABCD-EFGH", body["code"]!!.jsonPrimitive.content)
        assertEquals("Pixel", body["deviceName"]!!.jsonPrimitive.content)
    }

    @Test
    fun pairErrorBodyMapsToItsCode() = runBlocking {
        server.enqueue(json(404, """{"error":"no such pairing code","code":"not_found"}"""))
        val r = api.pair(server.url("/").toString(), PairRequest("XXXX-XXXX", "Pixel"))
        assertEquals(ApiResult.Err("not_found", "no such pairing code", 404), r)
    }

    @Test
    fun everyAuthedCallSendsTheBearer() = runBlocking {
        server.enqueue(json(200, """{"ok":true,"name":"peersflow-mobile","v":1}"""))
        server.enqueue(json(200, """{"peers":[{"id":"p1","name":"LISA","path":"/x"}]}"""))
        server.enqueue(json(200, """{"summaries":[${TestData.SUMMARY}]}"""))
        server.enqueue(json(200, """{"notifications":[]}"""))
        server.enqueue(json(200, """{"ok":true}"""))
        server.enqueue(json(200, """{"items":[]}"""))

        assertEquals(ApiResult.Ok(Unit), api.ping())
        assertEquals("LISA", (api.peers() as ApiResult.Ok).value.single().name)
        assertEquals("c1", (api.conversations() as ApiResult.Ok).value.single().id)
        assertEquals(ApiResult.Ok(emptyList<Any>()), api.notifications())
        assertEquals(ApiResult.Ok(Unit), api.stop("c1"))
        assertEquals(ApiResult.Ok(emptyList<Any>()), api.outcomes(3))

        val paths = mutableListOf<String>()
        repeat(6) {
            val req = server.takeRequest()
            paths += "${req.method} ${req.path}"
            assertEquals("Bearer t-test", req.getHeader("Authorization"))
            assertEquals("application/json", req.getHeader("Accept"))
        }
        assertEquals(
            listOf(
                "GET /api/v1/ping", "GET /api/v1/peers", "GET /api/v1/conversations", "GET /api/v1/notifications",
                "POST /api/v1/conversations/c1/stop", "GET /api/v1/outcomes?after=3",
            ),
            paths,
        )
    }

    @Test
    fun setModelPostsTheAliasAsJson() = runBlocking {
        server.enqueue(json(200, """{"ok":true}"""))
        server.enqueue(json(409, """{"error":"the chat is not running","code":"conflict"}"""))
        assertEquals(ApiResult.Ok(Unit), api.setModel("c1", "sonnet"))
        assertEquals(ApiResult.Err("conflict", "the chat is not running", 409), api.setModel("c1", ""))
        val a = server.takeRequest()
        assertEquals("POST /api/v1/conversations/c1/model", "${a.method} ${a.path}")
        assertEquals("""{"model":"sonnet"}""", a.body.readUtf8())
        assertEquals("""{"model":""}""", server.takeRequest().body.readUtf8())
    }

    @Test
    fun noSessionMeansUnauthorizedWithoutARequest() = runBlocking {
        store.clear()
        assertEquals(ApiResult.Err("unauthorized", "not paired", 0), api.peers())
        assertEquals(ConnectionState.UNPAIRED, api.probe())
        assertEquals(0, server.requestCount)
    }

    @Test
    fun queryStringsAreBuiltOnlyFromNonNullArguments() = runBlocking {
        repeat(3) { server.enqueue(json(200, """{"summaries":[]}""")) }
        server.enqueue(json(200, """{"entries":[],"hasMore":false,"cursor":0,"end":0}"""))

        api.conversations(filter = "needs", peerId = "p1")
        api.conversations(filter = "done")
        api.conversations()
        api.messages("c 1", before = 1234, limit = 20)

        assertEquals("/api/v1/conversations?filter=needs&peer=p1", server.takeRequest().path)
        assertEquals("/api/v1/conversations?filter=done", server.takeRequest().path)
        assertEquals("/api/v1/conversations", server.takeRequest().path)
        assertEquals("/api/v1/conversations/c%201/messages?before=1234&limit=20", server.takeRequest().path)
    }

    @Test
    fun noHttpAnswerIsATransportError() = runBlocking {
        server.enqueue(MockResponse().setSocketPolicy(SocketPolicy.DISCONNECT_AT_START))
        val r = api.health()
        assertTrue("$r", r is ApiResult.Err && r.transport && r.code == "transport" && r.status == 0)

        server.shutdown()
        val r2 = api.health()
        assertTrue("$r2", r2 is ApiResult.Err && r2.transport)
    }

    @Test
    fun undecodableBodiesMapToHttpStatusOrDecode() = runBlocking {
        server.enqueue(MockResponse().setResponseCode(502).setBody("<html>bad gateway</html>"))
        server.enqueue(json(200, """{"nope":1}"""))

        assertEquals(ApiResult.Err("http_502", "<html>bad gateway</html>", 502), api.health())
        val r = api.health()
        assertTrue("$r", r is ApiResult.Err && r.code == "decode" && r.status == 200 && !r.transport)
    }

    @Test
    fun probeMapsTcpAndPingAnswersToStates() = runBlocking {
        server.enqueue(json(200, """{"ok":true,"name":"peersflow-mobile","v":1}"""))
        assertEquals(ConnectionState.ONLINE, api.probe())

        server.enqueue(json(503, """{"error":"paused from the desktop","code":"paused"}"""))
        assertEquals(ConnectionState.PAUSED, api.probe())

        server.enqueue(json(401, """{"error":"revoked","code":"unauthorized"}"""))
        assertEquals(ConnectionState.UNAUTHORIZED, api.probe())

        server.enqueue(json(500, """{"error":"boom","code":"unavailable"}"""))
        assertEquals(ConnectionState.APP_DOWN, api.probe())
        assertEquals("Bearer t-test", server.takeRequest().getHeader("Authorization"))

        store.save(TestData.session("http://127.0.0.1:${TestData.closedPort()}"))
        assertEquals(ConnectionState.MAC_OFF, api.probe())
    }

    @Test
    fun reachabilityParsesDefaultPorts() {
        assertEquals("10.0.2.2" to 47821, Reachability.hostPort("http://10.0.2.2:47821"))
        assertEquals("mac.tail1234.ts.net" to 443, Reachability.hostPort("https://mac.tail1234.ts.net/"))
        assertEquals("mac" to 80, Reachability.hostPort("http://mac"))
        assertEquals(false, Reachability.tcpOpen("127.0.0.1", TestData.closedPort(), 500))
    }

    @Test
    fun modelsAndSkillsUseTheirPathsBearerAndDecode() = runBlocking {
        server.enqueue(json(200, """{"models":[{"id":"","label":"Default"},{"id":"opus","label":"Opus"}]}"""))
        server.enqueue(json(200, """{"skills":[{"name":"voice-task","invocation":"/voice-task","description":"d","kind":"skill","scope":"project","extra":1}]}"""))

        val models = api.models()
        val skills = api.skills("p 1")

        assertEquals(ApiResult.Ok(listOf(com.peersflow.mobile.wire.ModelOption("", "Default"), com.peersflow.mobile.wire.ModelOption("opus", "Opus"))), models)
        assertEquals(ApiResult.Ok(listOf(com.peersflow.mobile.wire.SkillSummary("voice-task", "/voice-task", "d", "skill", "project"))), skills)
        val r1 = server.takeRequest()
        assertEquals("GET", r1.method)
        assertEquals("/api/v1/models", r1.path)
        assertEquals("Bearer ${TestData.TOKEN}", r1.getHeader("Authorization"))
        val r2 = server.takeRequest()
        assertEquals("/api/v1/peers/p%201/skills", r2.path)
        assertEquals("Bearer ${TestData.TOKEN}", r2.getHeader("Authorization"))
    }

    @Test
    fun olderMacAnswers404ForModelsAndSkills() = runBlocking {
        server.enqueue(json(404, """{"error":"not found","code":"not_found"}"""))
        server.enqueue(json(404, """{"error":"not found","code":"not_found"}"""))

        val m = api.models()
        val s = api.skills("p1")

        assertTrue(m is ApiResult.Err && !m.transport && m.status == 404)
        assertTrue(s is ApiResult.Err && !s.transport && s.status == 404)
    }

    @Test
    fun liveCallsUseTheirPathsBodiesAndDecode() = runBlocking {
        server.enqueue(json(200, """{"available":true,"provider":"openai-gpt-live","model":"m","voice":"v","brainModel":"sonnet","transport":"webrtc","dataChannelLabel":"oai-events","maxSessionSec":1800,"silenceCloseSec":120,"extra":1}"""))
        server.enqueue(json(200, """{"id":"s 1","sdp":"answer","provider":"openai-gpt-live","dataChannelLabel":"oai-events"}"""))
        server.enqueue(json(200, """{"ok":true}"""))
        server.enqueue(json(200, """{"ok":true,"usageSec":61.7,"costUsd":0.05}"""))
        server.enqueue(json(200, """{"ok":true,"usageSec":null,"costUsd":null}"""))

        val config = LiveVoiceConfig(true, null, "openai-gpt-live", "m", "v", "sonnet", "webrtc", "oai-events", 1800, 120)
        assertEquals(ApiResult.Ok(config), api.liveConfig())
        assertEquals(
            ApiResult.Ok(LiveSessionCreateResponse("s 1", "answer", "openai-gpt-live", "oai-events")),
            api.liveCreate(LiveSessionCreateRequest(sdp = "v=0\r\n", clientId = "k1", source = "tile", language = "auto")),
        )
        assertEquals(ApiResult.Ok(Unit), api.liveText("s 1", LiveTextRequest("hej", "k2")))
        assertEquals(ApiResult.Ok(LiveCloseResponse(true, 62, 0.05)), api.liveClose("s 1", "user"))
        assertEquals(ApiResult.Ok(LiveCloseResponse(true, null, null)), api.liveClose("s 1", "user"))

        val reqs = List(4) { server.takeRequest() }
        assertEquals(
            listOf(
                "GET /api/v1/voice/live/config", "POST /api/v1/voice/live/sessions",
                "POST /api/v1/voice/live/sessions/s%201/text", "POST /api/v1/voice/live/sessions/s%201/close",
            ),
            reqs.map { "${it.method} ${it.path}" },
        )
        assertTrue(reqs.all { it.getHeader("Authorization") == "Bearer ${TestData.TOKEN}" })
        assertEquals("""{"sdp":"v=0\r\n","clientId":"k1","source":"tile","language":"auto"}""", reqs[1].body.readUtf8())
        assertEquals("""{"text":"hej","clientId":"k2"}""", reqs[2].body.readUtf8())
        assertEquals("""{"reason":"user"}""", reqs[3].body.readUtf8())
    }

    @Test
    fun liveFailuresKeepTheMachineCodeInTheMessage() = runBlocking {
        server.enqueue(json(200, """{"available":false,"reason":"no_key"}"""))
        server.enqueue(json(503, """{"error":"live:no_credits the OpenAI account is out of credit","code":"unavailable"}"""))
        server.enqueue(json(404, """{"error":"not found","code":"not_found"}"""))

        val config = (api.liveConfig() as ApiResult.Ok).value
        assertEquals(false to "no_key", config.available to config.reason)
        assertEquals(
            ApiResult.Err("unavailable", "live:no_credits the OpenAI account is out of credit", 503),
            api.liveCreate(LiveSessionCreateRequest("v=0", "k1", "home")),
        )
        assertEquals(ApiResult.Err("not_found", "not found", 404), api.liveClose("gone", "user"))
    }

    /** The phone hangs up on the gateway's own "gone" answers only, so they must stay apart from a dead tunnel's pages. */
    @Test
    fun liveStatusTellsTheMacsAnswerFromATunnelError() = runBlocking {
        server.enqueue(json(200, """{"id":"live_1","state":"working","startedAt":"t","usageSec":12.4,"brainBusy":true,"tasks":[]}"""))
        server.enqueue(json(404, """{"error":"not found","code":"not_found"}"""))
        server.enqueue(json(503, """{"error":"mobile access is paused","code":"paused"}"""))
        server.enqueue(json(502, "<html>Bad gateway</html>"))

        assertEquals(ApiResult.Ok(LiveSessionStatus("live_1", "working", "t", 12, true)), api.liveStatus("live_1"))
        assertEquals(ApiResult.Err("not_found", "not found", 404), api.liveStatus("live_1"))
        assertEquals("paused", (api.liveStatus("live_1") as ApiResult.Err).code)
        assertEquals("http_502", (api.liveStatus("live_1") as ApiResult.Err).code)

        val first = server.takeRequest()
        assertEquals("GET /api/v1/voice/live/sessions/live_1", "${first.method} ${first.path}")
        assertEquals("Bearer ${TestData.TOKEN}", first.getHeader("Authorization"))
    }

    @Test
    fun forkPostsTheClientIdAndDecodesTheCopy() = runBlocking {
        server.enqueue(json(200, """{"conversationId":"c2","title":"Build (copy)","reused":true}"""))
        server.enqueue(json(404, """{"error":"not found","code":"not_found"}"""))

        assertEquals(ApiResult.Ok(ForkResponse("c2", "Build (copy)", reused = true)), api.fork("c 1", ForkRequest("k1")))
        assertEquals(ApiResult.Err("not_found", "not found", 404), api.fork("c1", ForkRequest("k2")))

        val req = server.takeRequest()
        assertEquals("POST /api/v1/conversations/c%201/fork", "${req.method} ${req.path}")
        assertEquals("""{"clientId":"k1"}""", req.body.readUtf8())
        assertEquals("Bearer ${TestData.TOKEN}", req.getHeader("Authorization"))
    }

    @Test
    fun appUpdateCalls() = runBlocking {
        server.enqueue(json(200, """{"available":true,"versionCode":12,"versionName":"0.4.0","sizeBytes":9000000000,"sha256":"ab","builtAt":"t"}"""))
        server.enqueue(json(200, """{"url":"https://mac/api/v1/app/download/f00","expiresAt":"t2"}"""))
        server.enqueue(json(404, """{"error":"not found","code":"not_found"}"""))
        server.enqueue(json(404, """{"error":"no build is published","code":"not_found"}"""))

        assertEquals(ApiResult.Ok(AppRelease(true, 12, "0.4.0", 9_000_000_000, "ab", "t")), api.appLatest())
        assertEquals(ApiResult.Ok(AppTicketResponse("https://mac/api/v1/app/download/f00", "t2")), api.appTicket())
        assertEquals(ApiResult.Err("not_found", "not found", 404), api.appLatest())
        assertEquals(ApiResult.Err("not_found", "no build is published", 404), api.appTicket())

        val latest = server.takeRequest()
        assertEquals("GET /api/v1/app/latest", "${latest.method} ${latest.path}")
        val ticket = server.takeRequest()
        assertEquals("POST /api/v1/app/ticket", "${ticket.method} ${ticket.path}")
        assertEquals("{}", ticket.body.readUtf8())
    }

    /** Starting a copy or a new chat can take the Mac 45 s: those calls wait at least 60 s whatever the shared client says. */
    @Test
    fun sendsOutliveAShortReadTimeout() = runBlocking {
        val hasty = OkHttpApiClient(store, TestData.client().newBuilder()
            .readTimeout(300, TimeUnit.MILLISECONDS).callTimeout(400, TimeUnit.MILLISECONDS).build())
        fun late(body: String) = json(200, body).setHeadersDelay(1_200, TimeUnit.MILLISECONDS)

        server.enqueue(late("""{"ok":true,"via":"fork-start"}"""))
        assertEquals(ApiResult.Ok(ReplyResponse(true, "fork-start")), hasty.reply("c1", ReplyRequest("hi", "phone", "k1")))
        server.enqueue(late("""{"ok":true,"via":"fork-start"}"""))
        assertEquals(ApiResult.Ok(ReplyResponse(true, "fork-start")), hasty.answer("c1", AnswerRequest(null, "hi", "phone", "k2")))
        server.enqueue(late("""{"conversationId":"c9"}"""))
        assertEquals(ApiResult.Ok(SpawnConversationResponse("c9")), hasty.spawn(SpawnConversationRequest("p1", "hi", "chat", clientId = "k3")))

        server.enqueue(late("""{"ok":true}"""))
        assertEquals(true, (hasty.ping() as ApiResult.Err).transport)   // every other call keeps the shared limits
    }
}
