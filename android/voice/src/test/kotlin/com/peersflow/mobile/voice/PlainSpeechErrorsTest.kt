package com.peersflow.mobile.voice

import android.speech.SpeechRecognizer
import com.peersflow.mobile.wire.SttConfig
import com.peersflow.mobile.wire.SttProvider
import com.peersflow.mobile.wire.SttResult
import com.peersflow.mobile.wire.SttSession
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.SocketPolicy
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.CopyOnWriteArrayList

/** The composer shows the message of a failed turn as it is, so every one must be a sentence for the user. */
class PlainSpeechErrorsTest {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    private val logged = CopyOnWriteArrayList<String>()

    @After
    fun tearDown() = scope.cancel()

    private class Broken(override val id: String, val atStart: Boolean = false, val error: () -> Exception) : SttProvider {
        @Volatile var fed = 0
        override suspend fun start(config: SttConfig): SttSession {
            if (atStart) throw error()
            return object : SttSession {
                override val partial: StateFlow<String> = MutableStateFlow("")
                override suspend fun feed(pcm16: ShortArray) { fed++ }
                override suspend fun finish(): SttResult = throw error()
                override fun cancel() {}
            }
        }
    }

    private fun engine(cloud: SttProvider?, phone: SttProvider?) =
        VoiceEngineImpl(null, cloud, phone, null, null, { null }, { cloud != null }, scope, log = VoiceLog { logged += it })

    private suspend fun phoneError(p: SttProvider): String =
        runCatching { engine(null, p).listen(SttConfig(), TestAudio.ListSource(emptyList())) {}.finish() }.exceptionOrNull()!!.message!!

    private suspend fun cloudError(p: SttProvider): String {
        val h = engine(p, null).listen(SttConfig(), TestAudio.ListSource(TestAudio.frames(TestAudio.tone(1000)))) {}
        delay(200)
        return runCatching { withTimeout(5000) { h.finish() } }.exceptionOrNull()!!.message!!
    }

    private fun assertPlain(m: String) {
        assertTrue("not a sentence: $m", m.first().isUpperCase() && m.endsWith("."))
        assertTrue(
            "technical: $m",
            !Regex("[{}<>\"_]|[A-Z]{3,}|Exception|\\b\\w+\\.\\w+\\b|\\b\\d{3}\\b|recognizer|socket|HTTP").containsMatchIn(m),
        )
    }

    @Test
    fun everyRecogniserCodeIsASentenceAndTheCodeStaysInTheLog() = runBlocking {
        val expected = mapOf(
            SpeechRecognizer.ERROR_NO_MATCH to "No words were heard. Tap the mic and talk a little louder.",
            SpeechRecognizer.ERROR_SPEECH_TIMEOUT to "No words were heard. Tap the mic and talk a little louder.",
            SpeechRecognizer.ERROR_AUDIO to "The microphone is busy. Close other apps that record, then try again.",
            SpeechRecognizer.ERROR_RECOGNIZER_BUSY to "The microphone is busy. Close other apps that record, then try again.",
            SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS to
                "Speech recognition may not use the microphone. Allow it in the phone's settings, then try again.",
            SpeechRecognizer.ERROR_NETWORK to "Speech recognition has no connection. Check the internet, then try again.",
            SpeechRecognizer.ERROR_NETWORK_TIMEOUT to "Speech recognition has no connection. Check the internet, then try again.",
            SpeechRecognizer.ERROR_LANGUAGE_NOT_SUPPORTED to
                "The phone cannot recognise this language yet. Add it in the phone's speech settings, then try again.",
            SpeechRecognizer.ERROR_LANGUAGE_UNAVAILABLE to
                "The phone cannot recognise this language yet. Add it in the phone's speech settings, then try again.",
            SpeechRecognizer.ERROR_TOO_MANY_REQUESTS to "Speech recognition was used too often. Wait a minute, then try again.",
        )
        for ((code, sentence) in expected) assertEquals("code $code", sentence, phoneError(Broken("on-device") { onDeviceFailure(code) }))
        for (code in (1..15) + 99) {
            logged.clear()
            assertPlain(phoneError(Broken("on-device") { onDeviceFailure(code) }))
            assertTrue("code $code in the log: $logged", logged.any { it.contains(onDeviceErrorName(code)) })
        }
    }

    @Test
    fun anyOtherExceptionBecomesASentence() = runBlocking {
        val odd = listOf<() -> Exception>(
            { SecurityException("Neither user 10321 nor current process has android.permission.RECORD_AUDIO") },
            { NullPointerException() },
            { SttUnavailable("on-device recognizer timeout") },
            { SttDropped(emptyList(), "live dropped: socket closed by server: 1011") },
        )
        for (e in odd) for (atStart in listOf(true, false)) {
            assertPlain(phoneError(Broken("on-device", atStart, e)))
            assertPlain(cloudError(Broken("openai-file", atStart, e)))
        }
        assertPlain(runCatching { engine(null, null).listen(SttConfig(), TestAudio.ListSource(emptyList())) {}.finish() }.exceptionOrNull()!!.message!!)
    }

    @Test
    fun noCloudAnswerReachesTheScreenRaw() = runBlocking {
        val server = MockWebServer()
        server.start()
        try {
            val client = OkHttpClient.Builder().retryOnConnectionFailure(false).build()
            fun file() = OpenAiFileStt({ "test-key" }, client, baseUrl = server.url("/").toString().trimEnd('/'))
            val answers = listOf(
                MockResponse().setResponseCode(502).setBody("<html><body>Bad gateway</body></html>"),
                MockResponse().setResponseCode(500).setBody("""{"error":{"message":"The server had an error"}}"""),
                MockResponse().setResponseCode(400).setBody("""{"error":{"message":"bad: {\"detail\":\"x\"}"}}"""),
                MockResponse().setResponseCode(429).setBody("""{"error":{"message":"{\"detail\":\"x\"}"}}"""),
                MockResponse().setBody("<html>login</html>"),
                MockResponse().setSocketPolicy(SocketPolicy.DISCONNECT_AFTER_REQUEST),
            )
            for (a in answers) {
                server.enqueue(a)
                assertPlain(cloudError(file()))
            }
        } finally {
            server.shutdown()
        }
    }
}
