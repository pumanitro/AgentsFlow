package com.peersflow.mobile.live

import com.peersflow.mobile.wire.ApiResult
import com.peersflow.mobile.wire.LiveError

/** Turns the Mac's machine codes and local failures into one plain line each. */
internal object LiveErrors {
    val MIC_DENIED = LiveError("mic_denied", "The microphone is blocked for Peers Flow. Allow it in the phone's settings.", canFallback = true)
    val MAC_OFFLINE = LiveError("mac_offline", "Your Mac cannot be reached.", canFallback = true)
    val CREATE_TIMEOUT = LiveError("timeout", "The Mac took too long to start the conversation.", canFallback = true)
    val CONNECT_TIMEOUT = LiveError("timeout", "The voice service did not answer.", canFallback = true)
    val DROPPED = LiveError("provider", "The voice connection was lost.", canFallback = true)
    val MIC_FAILED = LiveError("mic_denied", "The microphone could not be opened. Another app may be using it.", canFallback = true)
    val MAC_SILENT = LiveError("timeout", "Your Mac stopped answering, so the conversation was ended.", canFallback = true)
    val INTERNAL = LiveError("internal", "The conversation could not start on this phone.", canFallback = true)

    private val UNPAIRED = LiveError("provider", "This phone was unpaired.", canFallback = false)
    private val PAUSED = LiveError("provider", "Mobile access is paused on the Mac.", canFallback = false)
    private val VIEW_ONLY = LiveError("provider", "This phone is view-only now.", canFallback = false)
    private val NO_KEY = LiveError("no_key", "The Mac has no OpenAI key for live conversation.", canFallback = true)
    private val NO_CREDITS = LiveError("no_credits", "The OpenAI account is out of credit.", canFallback = true)
    private val BUDGET = LiveError("budget", "Today's live conversation budget is used up.", canFallback = true)
    private val DISABLED = LiveError("provider", "Live conversation is switched off on the Mac.", canFallback = true)
    private val NO_AGENT = LiveError("provider", "The Mac has no agent for voice conversations.", canFallback = true)
    private val UNSUPPORTED = LiveError("provider", "Peers Flow on the Mac does not support live conversation yet.", canFallback = true)

    /** Causes that hand over to the classic flow by themselves. */
    val AUTO_FALLBACK = setOf("no_key", "no_credits", "budget", "mac_offline")

    /** The Mac's `closed` reasons that mean the line broke, not that anybody ended the conversation. */
    fun isDrop(reason: String): Boolean = reason in setOf("connection_lost", "remote_hangup", "close_requested", "unknown")

    /** Worth another try while reconnecting: the network may need a moment. */
    val RETRY = setOf(DROPPED, MAC_OFFLINE, CREATE_TIMEOUT, CONNECT_TIMEOUT)

    /** The code of a voice link that broke, or of one that could not be made. */
    fun ofTransport(reason: String?, otherwise: LiveError): LiveError = if (reason == "mic_failed") MIC_FAILED else otherwise

    /** The `reason` of an unavailable [com.peersflow.mobile.wire.LiveVoiceConfig]. */
    fun ofConfig(reason: String?): LiveError = when (reason) {
        "no_key" -> NO_KEY
        "budget" -> BUDGET
        else -> DISABLED
    }

    fun ofApi(e: ApiResult.Err): LiveError = when {
        // `http_5xx` is a page of the tunnel, not an answer of the Mac app, which sends its own codes.
        e.transport || e.code.startsWith("http_5") -> MAC_OFFLINE
        e.message.startsWith("live:") -> ofCode(e.message)
        e.code == "paused" -> PAUSED
        e.status == 401 -> UNPAIRED
        e.status == 403 -> VIEW_ONLY
        e.status == 404 && e.message.contains("voice peer") -> NO_AGENT
        e.status == 404 || e.code == "unsupported" -> UNSUPPORTED
        else -> LiveError("provider", "The Mac could not start the conversation (${e.code}).", canFallback = true)
    }

    /** `live:<code>[:<more>]`, as sent by the start call, an `error` state or a `closed` reason. */
    fun ofCode(raw: String): LiveError {
        val parts = raw.removePrefix("live:").split(':')
        return when (parts[0]) {
            "no_key" -> NO_KEY
            "no_credits" -> NO_CREDITS
            "budget" -> BUDGET
            "disabled" -> if (parts.getOrNull(1) == "no_voice_peer") NO_AGENT else DISABLED
            "closed" -> ofClosed(parts.drop(1).joinToString(":")).line
            else -> {   // `provider`, and codes this version does not know
                val code = parts.last()
                if (code == "credit_balance_exhausted" || code == "insufficient_quota") return NO_CREDITS
                val known = parts[0] == "provider"
                val why = (if (known) parts.drop(1) else parts).filter { it.isNotBlank() && it != "0" }.joinToString(" ")
                LiveError("provider", (if (known) "The voice service refused the conversation" else "The live conversation could not go on") + (if (why.isEmpty()) "." else " ($why)."), canFallback = true)
            }
        }
    }

    /** [normal]: the conversation simply ran out, nothing broke. */
    data class ClosedLine(val normal: Boolean, val line: LiveError)

    val CLOSED_ON_MAC = ClosedLine(true, LiveError("provider", "The conversation was closed on the Mac.", canFallback = false))

    /** The `reason` of a `closed` event. */
    fun ofClosed(reason: String): ClosedLine = when (reason.substringBefore(':')) {
        "revoked" -> ClosedLine(false, UNPAIRED)
        "paused" -> ClosedLine(false, PAUSED)
        "scope" -> ClosedLine(false, VIEW_ONLY)
        "silence" -> ClosedLine(true, LiveError("timeout", "It was quiet for a while, so the conversation was closed.", canFallback = false))
        "max_duration", "expired" -> ClosedLine(true, LiveError("timeout", "The time limit for one conversation was reached.", canFallback = false))
        "user", "close_requested" -> ClosedLine(true, LiveError("provider", "The conversation was closed.", canFallback = false))
        "replaced" -> ClosedLine(true, LiveError("provider", "A newer conversation took over.", canFallback = false))
        "stopped" -> ClosedLine(false, LiveError("mac_offline", "Peers Flow was closed on the Mac.", canFallback = true))
        "content" -> ClosedLine(false, LiveError("provider", "The voice service stopped the conversation because of its content rules.", canFallback = true))
        else -> ClosedLine(false, if (reason.startsWith("live:")) ofCode(reason) else DROPPED)
    }
}
