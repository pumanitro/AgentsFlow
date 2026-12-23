package com.peersflow.mobile.wake

import kotlin.math.max
import kotlin.math.sqrt

/**
 * Decides which 100 ms frames are worth decoding, so a silent room costs almost nothing, and lifts quiet speech to the
 * level the model knows. tools/tune.py holds the same rules; keep the numbers equal.
 */
class LoudnessGate {
    private val held = ArrayDeque<FloatArray>()
    private var hang = 0
    private var level = OPEN_RMS

    /** Frames to decode now, samples in -1..1; empty while it is quiet. Includes a short run-up before the first loud one. */
    fun accept(pcm: ShortArray): List<FloatArray> {
        val rms = rms(pcm)
        level = max(max(rms, level * LEVEL_DECAY), OPEN_RMS)
        if (rms >= OPEN_RMS) hang = HANG_FRAMES
        val frame = FloatArray(pcm.size) { pcm[it] / 32768f }
        if (hang == 0) {
            held.addLast(frame)
            if (held.size > PREROLL_FRAMES) held.removeFirst()
            return emptyList()
        }
        hang--
        val gain = (TARGET_RMS / level).coerceIn(1f, MAX_GAIN)
        val out = held + frame
        held.clear()
        for (f in out) for (i in f.indices) f[i] = (f[i] * gain).coerceIn(-1f, 1f)
        return out
    }

    companion object {
        const val OPEN_RMS = 90f        // about -51 dBFS
        const val HANG_FRAMES = 12
        const val PREROLL_FRAMES = 5
        const val TARGET_RMS = 2500f
        const val MAX_GAIN = 8f
        const val LEVEL_DECAY = 0.98f

        internal fun rms(pcm: ShortArray): Float {
            if (pcm.isEmpty()) return 0f
            var sum = 0.0
            for (s in pcm) sum += s.toDouble() * s
            return sqrt(sum / pcm.size).toFloat()
        }
    }
}
