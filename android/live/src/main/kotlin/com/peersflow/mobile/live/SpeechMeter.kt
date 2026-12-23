package com.peersflow.mobile.live

import kotlin.math.log10

/**
 * Tells the user's speech from the sound of the room: speech stands out from the noise and has pauses, a car or a
 * kitchen does not. Pure; feed it one sample every [LiveVoiceControllerImpl.SAMPLE_MS].
 *
 * The numbers are estimates, to be tuned on the real phone. All audio thresholds of the talk screen are here.
 */
internal data class SpeechMeter(
    /** The last [NOISE_WINDOW_MS] of samples; their quietest one is the noise floor. */
    private val recent: List<Sample> = emptyList(),
    /** First and last loud sample of the current stretch of sound. */
    private val loudFrom: Long? = null,
    private val loudAt: Long? = null,
    val speaking: Boolean = false,
) {
    data class Sample(val at: Long, val db: Float)

    /** [working]: Claude is busy, so only clear speech counts, and only for a moment. */
    fun hear(linear: Float, now: Long, working: Boolean): SpeechMeter {
        val level = db(linear)
        // Exact silence before the first sound means the microphone is not running yet, not that the room is quiet.
        if (level == Float.NEGATIVE_INFINITY && recent.isEmpty()) return this
        val window = recent.filter { now - it.at < NOISE_WINDOW_MS } + Sample(now, level)
        val floor = window.minOf { it.db }
        val margin = if (working) WORKING_MARGIN_DB else SPEECH_MARGIN_DB
        val loud = level >= maxOf(USER_SPEECH_DB, floor + margin)
        val from = if (!loud || (loudAt != null && now - loudAt <= SPEECH_GAP_MS)) loudFrom else now
        val at = if (loud) now else loudAt
        val onset = if (working) WORKING_ONSET_MS else SPEECH_ONSET_MS
        val speaking = from != null && at != null && at - from >= onset && now - at < HOLD_MS &&
            (!working || now - from < onset + WORKING_SPEECH_MS)
        return SpeechMeter(window, from, at, speaking)
    }

    companion object {
        /** Loudness (dBFS) below which nothing counts as speech, however quiet the room is. */
        const val USER_SPEECH_DB = -34f
        const val LISA_SPEECH_DB = -34f

        /** How far speech stands out from the noise floor, normally and while Claude works. */
        const val SPEECH_MARGIN_DB = 10f
        const val WORKING_MARGIN_DB = 14f

        /** The noise floor follows a louder room after this long. Longer than the time between two pauses in speech. */
        const val NOISE_WINDOW_MS = 4_000L

        /** Sound must last this long to be speech; a bang does not. */
        const val SPEECH_ONSET_MS = 400L
        const val WORKING_ONSET_MS = 600L

        /** Loud moments closer together than this belong to the same stretch of speech. */
        const val SPEECH_GAP_MS = 400L

        /** How long a speaker keeps the floor after the last loud moment. */
        const val HOLD_MS = 600L

        /** While Claude works, one stretch of speech replaces "Working" for this long at most. */
        const val WORKING_SPEECH_MS = 2_000L

        /** Loudness at the empty and the full end of the microphone meter. */
        private const val QUIET_DB = -50f
        private const val LOUD_DB = -5f

        /** The transport reports linear amplitude, where normal speech is a few hundredths; ears work in decibels. */
        fun db(linear: Float): Float = if (linear <= 0f) Float.NEGATIVE_INFINITY else 20 * log10(linear)

        fun bar(linear: Float): Float = ((db(linear) - QUIET_DB) / (LOUD_DB - QUIET_DB)).coerceIn(0f, 1f)
    }
}
