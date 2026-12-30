package com.peersflow.mobile.live

import androidx.annotation.StringRes
import com.peersflow.mobile.wire.AudioRoute
import com.peersflow.mobile.wire.LiveError
import com.peersflow.mobile.wire.LivePhase
import com.peersflow.mobile.wire.LiveUiState
import com.peersflow.mobile.wire.Palette
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map

/** What the screen shows for a [LiveUiState], decided without Android so it can be tested. */
internal data class Band(@StringRes val label: Int, val fill: Long, val ink: Long)

/** The line under the band; [text] wins over [id], and goes into it when both are set. */
internal data class Hint(@StringRes val id: Int?, val text: String? = null)

internal fun LivePhase.isTalking() =
    this == LivePhase.LISTENING || this == LivePhase.USER_SPEAKING || this == LivePhase.ASSISTANT_SPEAKING || this == LivePhase.WORKING

internal enum class EndAction { CLASSIC, AGAIN, CLOSE }

internal object LiveView {
    /** How long the cause stays readable before the classic flow opens by itself. */
    const val AUTO_FALLBACK_MS = 1_500L

    fun band(ui: LiveUiState): Band = when (ui.phase) {
        LivePhase.IDLE, LivePhase.CONNECTING -> neutral(if (ui.reconnecting) R.string.live_reconnecting else R.string.live_connecting)
        LivePhase.ENDED -> neutral(R.string.live_ended)
        LivePhase.ERROR -> solid(R.string.live_failed, Palette.ERR)
        LivePhase.ASSISTANT_SPEAKING -> solid(R.string.live_speaking, Palette.INFO)
        LivePhase.WORKING -> solid(R.string.live_working, Palette.WARN)
        LivePhase.LISTENING -> if (ui.muted) solid(R.string.live_muted, Palette.ERR) else solid(R.string.live_listening, Palette.OK)
        LivePhase.USER_SPEAKING -> solid(R.string.live_hearing_you, Palette.OK)
    }

    fun hint(ui: LiveUiState): Hint = when (ui.phase) {
        LivePhase.IDLE, LivePhase.CONNECTING -> Hint(if (ui.reconnecting) R.string.live_hint_reconnecting else R.string.live_hint_connecting)
        LivePhase.WORKING -> working(ui)
        else -> when {
            ui.muted -> Hint(R.string.live_hint_muted)
            ui.phase == LivePhase.ASSISTANT_SPEAKING -> Hint(R.string.live_hint_interrupt)
            ui.workingSinceMs != null -> working(ui)   // the user talks while Claude is busy: both stay visible
            ui.workingDetail != null -> Hint(R.string.live_hint_task, ui.workingDetail)
            else -> Hint(R.string.live_hint_open)
        }
    }

    private fun working(ui: LiveUiState) = ui.workingDetail?.let { Hint(null, it) } ?: Hint(R.string.live_hint_working)

    fun workingSeconds(ui: LiveUiState, nowMs: Long): Int? =
        if (ui.phase == LivePhase.WORKING) ui.workingSinceMs?.let { ((nowMs - it).coerceAtLeast(0) / 1000).toInt() } else null

    /** The user can no longer be heard and did not choose that: it has to be audible, the phone is often in a pocket. */
    fun isBreak(before: LiveUiState, now: LiveUiState) =
        before.phase.isTalking() && (now.reconnecting || isOver(now) && now.error != null) || before.reconnecting && isOver(now) && now.error != null

    fun isOver(ui: LiveUiState) = ui.phase == LivePhase.ERROR || ui.phase == LivePhase.ENDED

    /** The single action of a conversation that is over. */
    fun endAction(ui: LiveUiState, hasClassic: Boolean): EndAction = when {
        ui.error?.canFallback == true && hasClassic -> EndAction.CLASSIC
        ui.phase == LivePhase.ENDED && ui.error?.code == "timeout" -> EndAction.AGAIN
        else -> EndAction.CLOSE
    }

    @StringRes
    fun route(r: AudioRoute): Int = when (r) {
        AudioRoute.SPEAKER -> R.string.live_route_speaker
        AudioRoute.EARPIECE -> R.string.live_route_earpiece
        AudioRoute.WIRED -> R.string.live_route_wired
        AudioRoute.BLUETOOTH -> R.string.live_route_bluetooth
    }

    fun autoFallback(ui: LiveUiState): LiveError? =
        ui.error?.takeIf { ui.phase == LivePhase.ERROR && it.canFallback && it.code in LiveErrors.AUTO_FALLBACK }

    /** Calls [open] once a cause that hands over by itself has been on screen for [AUTO_FALLBACK_MS]. */
    suspend fun watchFallback(ui: Flow<LiveUiState>, open: suspend (LiveError) -> Unit) {
        ui.map(::autoFallback).distinctUntilChanged().collectLatest { cause ->
            if (cause != null) {
                delay(AUTO_FALLBACK_MS)
                open(cause)
            }
        }
    }

    private fun solid(label: Int, fill: Long) = Band(label, fill, ink = Palette.BG)
    private fun neutral(label: Int) = Band(label, Palette.SURFACE_VARIANT, ink = Palette.ON_BG)
}
