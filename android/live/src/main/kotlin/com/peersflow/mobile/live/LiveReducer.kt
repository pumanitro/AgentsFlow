package com.peersflow.mobile.live

import com.peersflow.mobile.wire.AudioLevels
import com.peersflow.mobile.wire.AudioRoute
import com.peersflow.mobile.wire.LiveError
import com.peersflow.mobile.wire.LivePhase
import com.peersflow.mobile.wire.LiveUiState
import com.peersflow.mobile.wire.LiveVoiceEvent

internal enum class Stage { IDLE, CONNECTING, RUNNING, ENDED, ERROR }

/** A request Claude is working on. */
internal data class BrainWork(val delegationId: String?, val sinceMs: Long)

/** Everything the talk screen is derived from. */
internal data class LiveModel(
    val stage: Stage = Stage.IDLE,
    val muted: Boolean = false,
    val sessionId: String? = null,
    val startedAtMs: Long? = null,
    val route: AudioRoute = AudioRoute.SPEAKER,
    val micLevel: Float = 0f,
    val speech: SpeechMeter = SpeechMeter(),
    val speakerHeardAt: Long? = null,
    val assistantSpeaking: Boolean = false,
    val userCaption: String = "",
    val assistantCaption: String = "",
    val brain: BrainWork? = null,
    val detail: String? = null,
    val error: LiveError? = null,
)

internal sealed interface LiveInput {
    data object Start : LiveInput
    data class SessionCreated(val id: String) : LiveInput
    data class Connected(val now: Long) : LiveInput

    /** The voice link dropped and a new one is being made: captions, mute and the start time stay. */
    data object Reconnecting : LiveInput
    data class Levels(val levels: AudioLevels, val now: Long) : LiveInput
    data class Route(val route: AudioRoute) : LiveInput
    data class Muted(val muted: Boolean) : LiveInput
    data class Server(val event: LiveVoiceEvent, val now: Long) : LiveInput

    /** The conversation is over; [line] says why when the user did not end it. */
    data class Ended(val line: LiveError?) : LiveInput
    data class Failed(val error: LiveError) : LiveInput
}

/** Pure: (state, what happened) to the next state, and state to what the screen shows. */
internal object LiveReducer {
    const val CAPTION_MAX = 240

    fun reduce(m: LiveModel, i: LiveInput): LiveModel = when (i) {
        LiveInput.Start -> LiveModel(stage = Stage.CONNECTING)
        is LiveInput.SessionCreated -> m.copy(sessionId = i.id)
        is LiveInput.Connected -> m.copy(stage = Stage.RUNNING, startedAtMs = m.startedAtMs ?: i.now)
        LiveInput.Reconnecting -> quiet(m).copy(stage = Stage.CONNECTING, sessionId = null)
        is LiveInput.Levels -> levels(m, i)
        is LiveInput.Route -> m.copy(route = i.route)
        is LiveInput.Muted ->
            if (i.muted) m.copy(muted = true, micLevel = 0f, speech = SpeechMeter()) else m.copy(muted = false)
        is LiveInput.Server -> server(m, i.event, i.now)
        is LiveInput.Ended -> quiet(m).copy(stage = Stage.ENDED, error = i.line)
        is LiveInput.Failed -> quiet(m).copy(stage = Stage.ERROR, error = i.error)
    }

    fun ui(m: LiveModel): LiveUiState = LiveUiState(
        phase = phase(m),
        muted = m.muted,
        userCaption = m.userCaption,
        assistantCaption = m.assistantCaption,
        workingDetail = m.detail,
        workingSinceMs = m.brain?.sinceMs,
        micLevel = m.micLevel,
        error = m.error,
        sessionId = m.sessionId,
        startedAtMs = m.startedAtMs,
        route = m.route,
        reconnecting = m.stage == Stage.CONNECTING && m.startedAtMs != null,
    )

    /** Who has the floor. LISA first: her voice can reach the microphone level, not the other way round. */
    fun phase(m: LiveModel): LivePhase = when (m.stage) {
        Stage.IDLE -> LivePhase.IDLE
        Stage.CONNECTING -> LivePhase.CONNECTING
        Stage.ENDED -> LivePhase.ENDED
        Stage.ERROR -> LivePhase.ERROR
        Stage.RUNNING -> when {
            m.assistantSpeaking -> LivePhase.ASSISTANT_SPEAKING
            m.speech.speaking -> LivePhase.USER_SPEAKING
            m.brain != null -> LivePhase.WORKING
            else -> LivePhase.LISTENING
        }
    }

    private fun levels(m: LiveModel, i: LiveInput.Levels): LiveModel {
        val speech = if (m.muted) SpeechMeter() else m.speech.hear(i.levels.mic, i.now, working = m.brain != null)
        // LISA's channel carries no room noise, so a fixed loudness is enough there.
        val speakerAt = if (SpeechMeter.db(i.levels.speaker) >= SpeechMeter.LISA_SPEECH_DB) i.now else m.speakerHeardAt
        return m.copy(
            micLevel = if (m.muted) 0f else SpeechMeter.bar(i.levels.mic),
            speech = speech,
            speakerHeardAt = speakerAt,
            assistantSpeaking = speakerAt != null && i.now - speakerAt < SpeechMeter.HOLD_MS,
        )
    }

    private fun server(m: LiveModel, e: LiveVoiceEvent, now: Long): LiveModel = when (e) {
        is LiveVoiceEvent.State -> when (e.state) {
            "working" -> if (m.brain == null) m.copy(brain = BrainWork(null, now), detail = null) else m
            "ready" -> m.copy(brain = null, detail = if (m.brain != null) null else m.detail)
            else -> m
        }
        is LiveVoiceEvent.Caption -> when (e.speaker) {
            "user" -> m.copy(userCaption = tail(m.userCaption, e.delta))
            "assistant" -> m.copy(assistantCaption = tail(m.assistantCaption, e.delta))
            else -> m
        }
        is LiveVoiceEvent.Brain -> brain(m, e, now)
        is LiveVoiceEvent.Closed -> m
    }

    private fun brain(m: LiveModel, e: LiveVoiceEvent.Brain, now: Long): LiveModel {
        val since = now - e.elapsedMs.coerceAtLeast(0)
        return when (e.phase) {
            "started" -> m.copy(brain = BrainWork(e.delegationId, since), detail = null)
            "progress" -> m.copy(brain = BrainWork(e.delegationId, since), detail = e.text ?: m.detail)
            // The long task runs on by itself on the Mac: its title stays on screen, Claude is free again.
            "task" -> m.copy(detail = e.text)
            // An interrupted request reports its end after or before the next one starts; only the current one counts.
            "done", "failed" ->
                if (m.brain != null && (m.brain.delegationId ?: e.delegationId) == e.delegationId) m.copy(brain = null, detail = null) else m
            else -> m
        }
    }

    private fun quiet(m: LiveModel) =
        m.copy(micLevel = 0f, speech = SpeechMeter(), speakerHeardAt = null, assistantSpeaking = false, brain = null, detail = null)

    /** Appends and keeps the last [CAPTION_MAX] characters, never half of a surrogate pair. */
    private fun tail(old: String, delta: String): String {
        // A new sentence can arrive without its leading space.
        val gap = if (old.isNotEmpty() && old.last() in ".?!…" && delta.firstOrNull()?.isUpperCase() == true) " " else ""
        val t = (old + gap + delta).takeLast(CAPTION_MAX)
        return if (t.isNotEmpty() && t[0].isLowSurrogate()) t.drop(1) else t
    }
}
