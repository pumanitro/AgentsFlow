package com.peersflow.mobile.voice

import com.peersflow.mobile.wire.AudioSource
import com.peersflow.mobile.wire.SttConfig
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

/**
 * Regression (2026-12-28): a tap on the mic posted a WAV without sound, and OpenAI's raw 400 JSON was shown in red.
 * The server here answers such a file the way OpenAI does.
 */
class NeverSentRecordingTest {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    private lateinit var server: MockWebServer

    @Before
    fun setUp() {
        server = MockWebServer()
        server.start()
    }

    @After
    fun tearDown() {
        scope.cancel()
        server.shutdown()
    }

    /** Plays [pcm], then fails like a refused microphone when [refused]. [played] completes once everything was handed over. */
    private class Mic(private val pcm: ShortArray, private val refused: Boolean = false) : AudioSource {
        override val sampleRate = 24000
        val played = CompletableDeferred<Unit>()
        override fun frames(): Flow<ShortArray> = flow {
            for (f in TestAudio.frames(pcm)) emit(f)
            played.complete(Unit)
            if (refused) error("recording refused")
        }
    }

    private fun refuseAsOpenAi() = server.enqueue(
        MockResponse().setResponseCode(400).setBody(
            """{ "error": { "message": "Audio file might be corrupted or unsupported", "type": "invalid_request_error", "param": "file", "code": "invalid_value" } }""",
        ),
    )

    private suspend fun record(mic: Mic): Result<String> {
        val file = OpenAiFileStt({ "test-key" }, OkHttpClient(), baseUrl = server.url("/").toString().trimEnd('/'))
        val handle = VoiceEngineImpl(null, file, null, null, null, { null }, { true }, scope).listen(SttConfig(), mic) {}
        withTimeout(5000) { mic.played.await() }
        return runCatching { handle.finish().text }
    }

    private suspend fun outcome(mic: Mic): String {
        refuseAsOpenAi()
        val message = record(mic).exceptionOrNull()?.message
        return "${server.requestCount} requests: $message"
    }

    @Test
    fun anEmptyRecordingIsNotSent() = runBlocking {
        assertEquals("0 requests: That was too short. Tap the mic and talk, or hold it while you talk.", outcome(Mic(ShortArray(0))))
    }

    @Test
    fun a60MsRecordingIsNotSent() = runBlocking {
        assertEquals("0 requests: That was too short. Tap the mic and talk, or hold it while you talk.", outcome(Mic(TestAudio.tone(60))))
    }

    @Test
    fun aRefusedMicrophoneIsNotSent() = runBlocking {
        assertEquals(
            "0 requests: The microphone did not start. Close other apps that record, then try again.",
            outcome(Mic(ShortArray(0), refused = true)),
        )
    }

    @Test
    fun anAllSilentSecondIsNotSent() = runBlocking {
        assertEquals("0 requests: The microphone gave no sound. Another app may be using it.", outcome(Mic(TestAudio.silence(1000))))
    }

    @Test
    fun aSecondWithSoundIsSentOnce() = runBlocking {
        server.enqueue(MockResponse().setBody("""{"text":"hej"}"""))
        assertEquals("hej", record(Mic(TestAudio.tone(1000))).getOrThrow())
        assertEquals(1, server.requestCount)
    }

    @Test
    fun aRefusedRecordingIsExplainedWithoutJson() = runBlocking {
        refuseAsOpenAi()
        val message = record(Mic(TestAudio.tone(1000))).exceptionOrNull()!!.message!!
        assertFalse(message, message.contains("{") || message.contains("\"error\""))
        assertTrue(message, message.contains("Audio file might be corrupted or unsupported"))
    }
}
