package com.peersflow.mobile.voice

import com.peersflow.mobile.wire.SttConfig
import com.peersflow.mobile.wire.SttResult
import com.peersflow.mobile.wire.SttSession
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.MultipartBody
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.io.IOException

internal class OpenAiFileSttSession(
    private val key: () -> String?,
    private val client: OkHttpClient,
    private val json: Json,
    private val model: String,
    private val baseUrl: String,
    private val config: SttConfig,
    private val log: VoiceLog,
) : SttSession {
    private val frames = ArrayDeque<ShortArray>()
    @Volatile private var cancelled = false
    override val partial: StateFlow<String> = MutableStateFlow("")

    override suspend fun feed(pcm16: ShortArray) {
        synchronized(frames) {
            frames.addLast(pcm16)
        }
    }

    override suspend fun finish(): SttResult {
        if (cancelled) throw SttUnavailable("cancelled")
        val apiKey = key()?.takeIf { it.isNotBlank() } ?: throw SttUnavailable("no OpenAI key")
        // One upload holds 25 MB (under 9 minutes), so a long recording goes in parts.
        val parts = parts(synchronized(frames) { frames.toList() }, PART_SECONDS * config.sampleRate, QUIET_SECONDS * config.sampleRate)
        val done = parts.map { transcribe(apiKey, PcmUtil.concat(it)) }
        return SttResult(done.map { it.text }.filter { it.isNotEmpty() }.joinToString(" "), done.firstNotNullOfOrNull { it.language }, "openai-file", done.sumOf { it.durationMs })
    }

    private suspend fun transcribe(apiKey: String, pcm: ShortArray): SttResult {
        val wav = WavCodec.write(pcm, config.sampleRate)
        val body = MultipartBody.Builder().setType(MultipartBody.FORM)
            .addFormDataPart("model", model)
            .addFormDataPart("file", "speech.wav", wav.toRequestBody("audio/wav".toMediaType()))
            .addFormDataPart("response_format", "json")
        val keywords = SttText.keywords(config.keywords)
        val prompt = config.prompt?.takeIf { it.isNotBlank() } ?: keywords.joinToString(", ").takeIf { it.isNotEmpty() }
        prompt?.let { body.addFormDataPart("prompt", it) }
        keywords.forEach { body.addFormDataPart("keywords[]", it) }
        SttText.languages(config.languages).forEach { body.addFormDataPart("languages[]", it) }
        val request = Request.Builder()
            .url("$baseUrl/v1/audio/transcriptions")
            .header("Authorization", "Bearer $apiKey")
            .post(body.build())
            .build()
        val response = try {
            client.newCall(request).await()
        } catch (e: IOException) {
            throw SttUnavailable("file transcription failed: ${Redact.text(e.message)}").apply {
                userMessage = "No connection to cloud speech. Check the internet, then try again."
            }
        }
        val text = response.use { r ->
            val raw = r.body?.string().orEmpty()
            if (!r.isSuccessful) {
                log.log("openai-file: HTTP ${r.code}: ${Redact.text(raw.take(300))}")
                val why = Redact.text(reason(raw))
                throw SttUnavailable("OpenAI did not accept the recording (${r.code}): $why", r.code).apply { reason = why }
            }
            raw
        }
        val obj = runCatching { json.parseToJsonElement(text).jsonObject }.getOrNull()
            ?: throw SttUnavailable("file transcription returned non-JSON")
        val transcript = (obj["text"] as? JsonPrimitive)?.contentOrNull ?: ""
        val language = ((obj["languages"] as? JsonArray)?.firstOrNull() as? JsonObject)
            ?.let { (it["code"] as? JsonPrimitive)?.contentOrNull }
            ?: (obj["language"] as? JsonPrimitive)?.contentOrNull
        return SttResult(transcript.trim(), language, "openai-file", pcm.size * 1000L / config.sampleRate)
    }

    /** The sentence inside OpenAI's error JSON; the user may read it. */
    private fun reason(raw: String): String = runCatching {
        ((json.parseToJsonElement(raw).jsonObject["error"] as JsonObject)["message"] as JsonPrimitive).contentOrNull
    }.getOrNull()?.take(160) ?: "no reason given"

    override fun cancel() {
        cancelled = true
    }

    companion object {
        const val PART_SECONDS = 240
        const val QUIET_SECONDS = 15

        /** Splits at the quietest frame near the end of each part, so a word is not cut in half. At least one part. */
        fun parts(frames: List<ShortArray>, maxSamples: Int, quietSamples: Int): List<List<ShortArray>> {
            val out = ArrayList<List<ShortArray>>()
            var from = 0
            while (true) {
                var to = from
                var n = 0
                while (to < frames.size && n + frames[to].size <= maxSamples) n += frames[to++].size
                if (to == frames.size) return out.apply { add(frames.subList(from, to)) }
                if (to == from) to++   // one frame longer than a part
                var best = to
                var quiet = Double.MAX_VALUE
                var back = 0
                for (i in to - 1 downTo from + 1) {
                    back += frames[i].size
                    if (back > quietSamples) break
                    val level = Vad.rms(frames[i])
                    if (level < quiet) { quiet = level; best = i }
                }
                out += frames.subList(from, best)
                from = best
            }
        }
    }
}
