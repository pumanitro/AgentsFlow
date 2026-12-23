package com.peersflow.mobile.voice.live

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import org.webrtc.PeerConnection.IceConnectionState
import org.webrtc.PeerConnection.PeerConnectionState

/**
 * Decides when a broken voice link is really over. A link that never worked fails at once. One that did work gets
 * [LINK_GRACE_MS] to come back: moving from Wi-Fi to mobile data drops the old path before the new one is proven, and
 * WebRTC reports even that as FAILED. After a change of path something must still arrive: a server may accept the
 * phone's new address and keep talking to the dead one, which would be a live-looking call with no sound.
 * Call everything on [scope]'s single thread.
 */
internal class LinkWatch(
    private val scope: CoroutineScope,
    private val log: (String) -> Unit,
    private val onUp: () -> Unit,
    private val onLost: (reason: String) -> Unit,
) {
    private var iceUp = false
    private var connectionFailed = false
    private var established = false
    private var grace: Job? = null
    private var path: String? = null
    private var received = 0L
    private var pathProven = true
    private var quietReports = Int.MAX_VALUE // nothing received yet, so nothing to miss on another path

    fun onIce(state: IceConnectionState) {
        when (state) {
            IceConnectionState.CONNECTED, IceConnectionState.COMPLETED -> {
                iceUp = true
                onUp()
            }
            IceConnectionState.FAILED -> {
                iceUp = false
                if (!established) return onLost("ice_failed")
            }
            IceConnectionState.DISCONNECTED, IceConnectionState.CHECKING -> iceUp = false
            IceConnectionState.NEW, IceConnectionState.CLOSED -> return
        }
        settle()
    }

    /** Covers what ICE does not see: the encryption handshake failing after ICE has connected. */
    fun onConnection(state: PeerConnectionState) {
        when (state) {
            PeerConnectionState.CONNECTED -> {
                // ICE has always connected by now, but its own report may arrive a moment later.
                if (!established) iceUp = true
                established = true
                connectionFailed = false
            }
            PeerConnectionState.FAILED -> {
                if (!established) return onLost("connection_failed")
                connectionFailed = true
            }
            else -> return
        }
        settle()
    }

    /**
     * One report: the path the phone sends on, and how much media and control data (not ICE checks) came in so far on
     * all paths together. The server may well answer on another path than the phone's, and that is a working call.
     */
    fun onTraffic(pathId: String, bytes: Long) {
        if (pathId != path) {
            // A server that was already silent before the change is not missed after it.
            if (path != null && quietReports <= RECENT_REPORTS) pathProven = false
            path = pathId
            received = bytes
        } else if (bytes > received) {
            received = bytes
            quietReports = 0
            pathProven = true
        } else if (quietReports < Int.MAX_VALUE) {
            received = bytes // shrinks when a path is dropped
            quietReports++
        }
        settle()
    }

    private fun settle() {
        if (!established) return
        if (iceUp && !connectionFailed && pathProven) {
            if (grace != null) log("live link recovered")
            grace?.cancel()
            grace = null
        } else if (grace == null) {
            log("live link interrupted, waiting ${LINK_GRACE_MS} ms")
            grace = scope.launch {
                delay(LINK_GRACE_MS)
                onLost(if (!iceUp) "ice_failed" else if (connectionFailed) "connection_failed" else "path_silent")
            }
        }
    }

    companion object {
        const val LINK_GRACE_MS = 10_000L
        const val RECENT_REPORTS = 25 // 5 s at five reports a second
    }
}

/**
 * Waits until the phone has listed its own addresses. With continual gathering WebRTC never says "complete", so the
 * list counts as done when it has not grown for [GATHER_QUIET_MS]. False when [GATHER_CAP_MS] ran out first.
 */
internal suspend fun awaitGathered(candidates: StateFlow<Int>): Boolean = withTimeoutOrNull(GATHER_CAP_MS) {
    var seen = candidates.first { it > 0 }
    while (true) seen = withTimeoutOrNull(GATHER_QUIET_MS) { candidates.first { it != seen } } ?: break
    true
} ?: false

internal const val GATHER_CAP_MS = 3_000L
internal const val GATHER_QUIET_MS = 150L
