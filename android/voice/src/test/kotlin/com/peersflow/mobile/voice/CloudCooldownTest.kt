package com.peersflow.mobile.voice

import com.peersflow.mobile.wire.AudioSource
import com.peersflow.mobile.wire.SttConfig
import com.peersflow.mobile.wire.SttProvider
import com.peersflow.mobile.wire.SttResult
import com.peersflow.mobile.wire.SttSession
import com.peersflow.mobile.wire.VoiceHooks
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.onCompletion
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.SocketPolicy
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.util.concurrent.CopyOnWriteArrayList

/** When the cloud refuses the account (wrong key, no credit), the next turns use the phone's own recogniser for a while. */
class CloudCooldownTest {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    private lateinit var server: MockWebServer
    @Volatile private var now = 1_000_000L

    private val phone = object : SttProvider {
        override val id = "on-device"
        override suspend fun start(config: SttConfig) = object : SttSession {
            override val partial: StateFlow<String> = MutableStateFlow("")
            override suspend fun feed(pcm16: ShortArray) {}
            override suspend fun finish() = SttResult("from the phone", null, "on-device", 0)
            override fun cancel() {}
        }
    }

    @Before
    fun setUp() {
        server = MockWebServer()
        server.start()
    }

    @After
    fun tearDown() {
        VoiceHooks.holdMic = null
        scope.cancel()
        server.shutdown()
    }

    private fun engine(live: SttProvider? = null): VoiceEngineImpl {
        // No silent retry: it would eat the next answer queued on the server.
        val client = OkHttpClient.Builder().retryOnConnectionFailure(false).build()
        val file = OpenAiFileStt({ "test-key" }, client, baseUrl = server.url("/").toString().trimEnd('/'))
        return VoiceEngineImpl(live, file, phone, null, null, { null }, { true }, scope, clock = { now })
    }

    /** One spoken second; the result, or the error the user would read. */
    private suspend fun talk(e: VoiceEngineImpl): Result<SttResult> {
        val played = MutableStateFlow(false)
        val mic = object : AudioSource {
            override val sampleRate = 24000
            override fun frames() = TestAudio.frames(TestAudio.tone(1000)).asFlow().onCompletion { played.value = true }
        }
        val before = server.requestCount
        val handle = e.listen(SttConfig(), mic) {}
        // The phone's recogniser records by itself, so nothing is played for it.
        runCatching { withTimeout(1000) { played.first { it } } }
        return runCatching { handle.finish() }.also { check(server.requestCount - before <= 1) }
    }

    private fun refuse(status: Int, message: String) =
        server.enqueue(MockResponse().setResponseCode(status).setBody("""{"error":{"message":"$message","code":"x"}}"""))

    private fun accept() = server.enqueue(MockResponse().setBody("""{"text":"from the cloud"}"""))

    @Test
    fun noCreditSwitchesToThePhoneUntilTheCoolDownEnds() = runBlocking {
        val e = engine()
        refuse(429, "You exceeded your current quota")
        val error = talk(e).exceptionOrNull()
        assertEquals(
            "Cloud speech is not available right now (You exceeded your current quota). " +
                "Tap the mic again to use the phone's own recognition.",
            error!!.message,
        )
        assertEquals(429, (error as SttUnavailable).status)

        now += VoiceEngineImpl.CLOUD_COOLDOWN_MS - 1
        assertEquals("on-device", talk(e).getOrThrow().provider)
        assertEquals(1, server.requestCount)

        now += 1
        accept()
        assertEquals("openai-file", talk(e).getOrThrow().provider)
        assertEquals(2, server.requestCount)
    }

    @Test
    fun aRefusedKeySwitchesToThePhoneAndIsNeverShown() = runBlocking {
        for (status in listOf(401, 403)) {
            val e = engine()
            refuse(status, "Incorrect API key provided: sk-abc123. " + "Read the guide. ".repeat(20))
            val error = talk(e).exceptionOrNull() as SttUnavailable
            assertEquals(status, error.status)
            assertFalse(error.message, error.message!!.contains("sk-abc"))
            val reason = error.message!!.substringAfter("right now (").substringBeforeLast("). Tap the mic again")
            assertTrue(reason, reason.startsWith("Incorrect API key provided: [redacted]") && reason.length <= 120)
            assertEquals("on-device", talk(e).getOrThrow().provider)
        }
    }

    @Test
    fun liveIsSkippedTooAfterTheFileProviderWasRefused() = runBlocking {
        var liveStarts = 0
        val live = object : SttProvider {
            override val id = "openai-live"
            override suspend fun start(config: SttConfig): SttSession {
                liveStarts++
                throw SttUnavailable("live unavailable")
            }
        }
        val e = engine(live)
        refuse(429, "no credit")
        assertTrue(talk(e).exceptionOrNull()!!.message!!.startsWith("Cloud speech is not available right now (no credit)."))
        assertEquals("on-device", talk(e).getOrThrow().provider)
        assertEquals(1, liveStarts)
    }

    @Test
    fun aBadRecordingOrAServerErrorOrALostConnectionDoesNotStartTheCoolDown() = runBlocking {
        val e = engine()
        refuse(400, "Audio file might be corrupted or unsupported")
        assertEquals(400, (talk(e).exceptionOrNull() as SttUnavailable).status)
        refuse(500, "The server had an error")
        assertEquals(500, (talk(e).exceptionOrNull() as SttUnavailable).status)
        server.enqueue(MockResponse().setSocketPolicy(SocketPolicy.DISCONNECT_AFTER_REQUEST))
        assertEquals(null, (talk(e).exceptionOrNull() as SttUnavailable).status)
        accept()
        assertEquals("openai-file", talk(e).getOrThrow().provider)
    }

    /** "Hi Lisa" must let go of the microphone for the phone's recogniser as well, or it hears nothing. */
    @Test
    fun hiLisaLetsGoOfTheMicrophoneForThePhonesRecogniser() = runBlocking {
        val holds = CopyOnWriteArrayList<Boolean>()
        VoiceHooks.holdMic = { holds += it }
        val offline = VoiceEngineImpl(null, null, phone, null, null, { null }, { false }, scope)
        val handle = offline.listen(SttConfig(), TestAudio.ListSource(emptyList())) {}
        handle.finish()
        handle.cancel()
        assertEquals(listOf(true, false), holds.toList())
    }
}
