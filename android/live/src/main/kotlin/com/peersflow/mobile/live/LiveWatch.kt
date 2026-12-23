package com.peersflow.mobile.live

import com.peersflow.mobile.wire.ApiResult
import com.peersflow.mobile.wire.LiveSessionStatus

/** What one status check says about the conversation. */
internal sealed interface Verdict {
    data object Alive : Verdict

    /** The Mac said for certain that the conversation is over. */
    data class Gone(val end: LiveErrors.ClosedLine) : Verdict

    /** Nobody answered for the Mac app: it may be restarting, or the network is down. */
    data object Silent : Verdict

    /** The Mac cannot be asked at all. */
    data object Unsupported : Verdict
}

/**
 * The status check that runs beside a conversation. The audio goes straight from the phone to the paid provider, and a
 * lost `closed` event would leave it running, so the phone asks for itself.
 */
internal object LiveWatch {
    /** Pace while the event stream is up and the last check was answered, and pace otherwise. */
    const val STATUS_SLOW_MS = 20_000L
    const val STATUS_FAST_MS = 5_000L

    /** A change of the event stream is followed by an extra check after this long: a reconnect can hide a restart. */
    const val STATUS_SETTLE_MS = 1_000L

    /** One check may take this long; after that it counts as unanswered. */
    const val STATUS_MS = 4_000L

    /** This long without any answer ends the conversation. */
    const val MAC_SILENT_MS = 60_000L

    /** The event stream is asked to reconnect at most this often. */
    const val KICK_EVERY_MS = 15_000L

    /**
     * [result] null = timed out. Only the Mac app's own error codes are definite: a tunnel in front of a dead Mac app
     * also sends 404 and 502 pages, which arrive as `http_404` and `http_502`.
     */
    fun judge(result: ApiResult<LiveSessionStatus>?): Verdict = when (result) {
        null -> Verdict.Silent
        is ApiResult.Ok -> if (result.value.state == "closed" || result.value.state == "error") gone(LiveErrors.CLOSED_ON_MAC) else Verdict.Alive
        is ApiResult.Err -> when {
            result.transport -> Verdict.Silent
            result.code == "unsupported" -> Verdict.Unsupported
            result.code == "not_found" && result.status == 404 -> gone(LiveErrors.CLOSED_ON_MAC)
            result.code == "unauthorized" -> gone(LiveErrors.ofClosed("revoked"))
            result.code == "forbidden" -> gone(LiveErrors.ofClosed("scope"))
            result.code == "paused" -> gone(LiveErrors.ofClosed("paused"))
            result.code == "unavailable" && result.message.startsWith("live:") ->
                gone(LiveErrors.ClosedLine(false, LiveErrors.ofCode(result.message)))
            else -> Verdict.Silent
        }
    }

    private fun gone(end: LiveErrors.ClosedLine) = Verdict.Gone(end)
}
