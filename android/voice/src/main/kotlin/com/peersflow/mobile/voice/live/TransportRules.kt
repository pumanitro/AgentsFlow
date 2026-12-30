package com.peersflow.mobile.voice.live

import com.peersflow.mobile.wire.AudioLevels
import com.peersflow.mobile.wire.TransportState
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/** The parts of the live transport that need neither WebRTC nor Android. */
internal object TransportRules {
    private val EVENT_TYPE = Regex("[a-z_.]{1,64}")

    /** `Closed` is final; `Failed` can only become `Closed`; `Connected` never falls back to `Connecting`. */
    fun next(current: TransportState, wanted: TransportState): TransportState = when (current) {
        TransportState.Closed -> current
        is TransportState.Failed -> if (wanted == TransportState.Closed) wanted else current
        TransportState.Connected -> if (wanted == TransportState.Connecting) current else wanted
        TransportState.New, TransportState.Connecting -> wanted
    }

    /** The `type` of a data-channel message, safe to log. Anything unexpected becomes a fixed word, never content. */
    fun eventType(message: String): String {
        val type = runCatching { ((Json.parseToJsonElement(message) as? JsonObject)?.get("type") as? JsonPrimitive)?.content }
            .getOrNull() ?: return "unparsed"
        return if (EVENT_TYPE.matches(type)) type else "other"
    }

    /** Linear 0..1 levels out of a `getStats` report given as (stats type, members) pairs. [volume]: what the far voice is played at. */
    fun levels(stats: Iterable<Pair<String, Map<String, Any?>>>, muted: Boolean, volume: Float = 1f): AudioLevels {
        var mic = 0f
        var speaker = 0f
        for ((type, members) in stats) {
            if (members["kind"] != "audio") continue
            val level = (members["audioLevel"] as? Number)?.toFloat()?.takeIf { it.isFinite() }?.coerceIn(0f, 1f) ?: continue
            when (type) {
                "media-source" -> mic = maxOf(mic, level)
                "inbound-rtp" -> speaker = maxOf(speaker, level)
            }
        }
        return AudioLevels(mic = if (muted) 0f else mic, speaker = (speaker / volume).coerceAtMost(1f))
    }

    /** The path the phone sends on and the bytes received on all paths, out of a `getStats` report given as id to (stats type, members). */
    fun path(stats: Map<String, Pair<String, Map<String, Any?>>>): Pair<String, Long>? {
        val id = stats.values.firstNotNullOfOrNull { (type, members) ->
            if (type == "transport") members["selectedCandidatePairId"] as? String else null
        } ?: return null
        val bytes = stats.values.sumOf { (type, members) ->
            if (type == "candidate-pair") (members["bytesReceived"] as? Number)?.toLong() ?: 0L else 0L
        }
        return id to bytes
    }

    /** WebRTC rejects a description whose last line has no line break. */
    fun normaliseSdp(sdp: String): String = if (sdp.endsWith("\n")) sdp else sdp + "\r\n"

    fun candidateCount(sdp: String): Int = sdp.lineSequence().count { it.startsWith("a=candidate:") }
}
