package com.peersflow.mobile.live

import com.peersflow.mobile.wire.AudioLevels

/**
 * Takes LISA's voice off the speaker as soon as the user speaks. The voice service also stops by itself, but only after
 * one to three seconds, and it may start to talk into the user's words. Pure; feed it one sample every [SAMPLE_MS].
 *
 * Her voice comes back when the user has been quiet for a moment and she has finished what she was saying meanwhile, so
 * nobody hears the tail of an answer they have just stopped. "Mhm" is no interruption: after it she goes on at once.
 *
 * What the microphone picks up of her own voice must not silence her. So the user has to be clearly louder than what is
 * left after echo cancelling, and when no words follow, the sound was not speech and the bar is raised for this call.
 */
internal class BargeIn {
    var cut = false
        private set

    private val recent = ArrayDeque<Pair<Long, Float>>()
    private var loudFrom: Long? = null
    private var loudAt: Long? = null
    private var speakerAt: Long? = null
    private var cutAt = 0L
    private var gapMs = 0L                       // her longest pause since the cut
    private var heard: StringBuilder? = null     // the user's words since the cut, null while there are none
    private var extraDb = 0f

    /** [levels]: her voice as it arrives, also while it is cut. Returns [cut]. */
    fun hear(levels: AudioLevels, now: Long): Boolean {
        val mic = SpeechMeter.db(levels.mic)
        val speaker = SpeechMeter.db(levels.speaker)
        while (recent.isNotEmpty() && now - recent.first().first >= SpeechMeter.NOISE_WINDOW_MS) recent.removeFirst()
        // Exact silence is a quiet room to noise filters that close completely, but not before the microphone has started.
        if (mic > Float.NEGATIVE_INFINITY || recent.isNotEmpty()) recent.addLast(now to mic)
        val floor = recent.minOfOrNull { it.second } ?: Float.NEGATIVE_INFINITY
        // While she is silenced there is no echo, so her level no longer counts.
        val echo = if (cut) Float.NEGATIVE_INFINITY else speaker - ECHO_DB
        val loud = mic >= maxOf(SpeechMeter.USER_SPEECH_DB, floor + SpeechMeter.SPEECH_MARGIN_DB, echo) + extraDb
        if (loud) {
            if (loudFrom == null || now - (loudAt ?: now) > ONSET_GAP_MS && !talking(now)) loudFrom = now
            loudAt = now
        }
        if (speaker >= SpeechMeter.LISA_SPEECH_DB) speakerAt = now
        else gapMs = maxOf(gapMs, now - maxOf(speakerAt ?: 0, cutAt))

        if (!cut) {
            if (loud && now - loudFrom!! >= ONSET_MS) {
                cut = true
                cutAt = now
                gapMs = 0
                heard = null
            }
        } else if (over(now)) {
            cut = false
            loudFrom = null
        }
        return cut
    }

    /** Words of the user, as the Mac passes them on. */
    fun words(delta: String) {
        if (cut) heard = (heard ?: StringBuilder()).append(delta)
    }

    fun reset() {
        cut = false
        loudFrom = null
        loudAt = null
        speakerAt = null
        recent.clear()
    }

    private fun talking(now: Long) = loudAt?.let { now - it < QUIET_MS } ?: false

    private fun over(now: Long): Boolean {
        val quiet = now - (loudAt ?: 0)
        val said = heard?.toString()
        return when {
            quiet < QUIET_MS -> false
            // No words came of it: a cough, a door, or her own echo.
            said == null -> (now - cutAt >= WORDS_MS).also { if (it) extraDb = minOf(extraDb + RAISE_DB, RAISE_MAX_DB) }
            isListening(said) -> true
            // After "stop" the next sentence of the old answer must not be heard either.
            else -> gapMs >= (if (isStop(said)) STOP_GAP_MS else GAP_MS) || quiet >= TAIL_MS
        }
    }

    private fun isListening(said: String): Boolean {
        val w = WORD.findAll(said.lowercase()).map { it.value }.toList()
        return w.isNotEmpty() && w.all { it in LISTENING }
    }

    private fun isStop(said: String) = WORD.findAll(said.lowercase()).any { it.value in STOP }

    companion object {
        const val SAMPLE_MS = 50L

        /** Sound this long is speech; short words such as "stop" last about 300 ms. */
        const val ONSET_MS = 100L
        const val ONSET_GAP_MS = 150L

        /** How far below her own voice its echo is at least, once the phone has cancelled it. An estimate. */
        const val ECHO_DB = 20f

        /** Quiet after the user's last sound before she may be heard again. */
        const val QUIET_MS = 700L

        /** A pause of hers this long is the end of a sentence. */
        const val GAP_MS = 250L

        /** After "stop" a pause between two sentences is not enough. */
        const val STOP_GAP_MS = 1_000L

        /** The user's words reach the phone within this time. */
        const val WORDS_MS = 2_500L

        /** In any case her voice is back after this much quiet. */
        const val TAIL_MS = 8_000L
        const val RAISE_DB = 6f
        const val RAISE_MAX_DB = 18f

        private val WORD = Regex("""[\p{L}\p{N}]+""")
        private val STOP = setOf("stop", "przestań", "przerwij", "cicho", "cisza", "wystarczy", "zamilknij", "czekaj", "poczekaj", "wait", "quiet", "enough")
        private val LISTENING = setOf("aha", "mhm", "mm", "hmm", "yhm", "uhm", "no", "dobra", "okej", "ok", "okay", "tak", "jasne", "yes", "yeah", "right", "uh", "huh")
    }
}
