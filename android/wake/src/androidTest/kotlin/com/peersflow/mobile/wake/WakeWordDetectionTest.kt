package com.peersflow.mobile.wake

import android.util.Log
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.peersflow.mobile.wire.WakeHit
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith

/** The real engine and model on the device; the sound comes from WAV files instead of the microphone. */
@RunWith(AndroidJUnit4::class)
class WakeWordDetectionTest {
    private val context = InstrumentationRegistry.getInstrumentation().context

    /** 1 s of silence, the clip, 1.5 s of silence, then the end of the sound. */
    private inner class Clip(private val asset: String) : WakeAudioSource {
        private var pcm = ShortArray(0)
        private var at = 0

        override fun open() {
            val wav = context.assets.open(asset).use { it.readBytes() }
            val data = (12 until wav.size - 8).first { String(wav, it, 4, Charsets.US_ASCII) == "data" } + 8
            val clip = ShortArray((wav.size - data) / 2) {
                ((wav[data + 2 * it].toInt() and 0xff) or (wav[data + 2 * it + 1].toInt() shl 8)).toShort()
            }
            pcm = ShortArray(16000) + clip + ShortArray(24000)
            at = 0
        }

        override fun read(frame: ShortArray): Boolean {
            if (at + frame.size > pcm.size) return false
            pcm.copyInto(frame, 0, at, at + frame.size)
            at += frame.size
            return true
        }

        override fun close() = Unit
    }

    private fun hits(asset: String): List<WakeHit> = runBlocking {
        val detector = SherpaWakeWordDetector(context, Clip(asset))
        val heard = mutableListOf<WakeHit>()
        val collector = launch(start = CoroutineStart.UNDISPATCHED) { detector.detections.collect { heard += it } }
        val finished = launch(start = CoroutineStart.UNDISPATCHED) {
            detector.running.first { it }
            detector.running.first { !it }
        }
        val began = System.nanoTime()
        detector.start()
        withTimeout(180_000) { finished.join() } // generous: the emulator shares a busy machine
        Log.i("PeersFlowWake", "$asset: ${heard.size} hit(s), ${(System.nanoTime() - began) / 1_000_000} ms")
        collector.cancel()
        heard
    }

    @Test fun hearsHiLisa() = assertEquals(listOf("HI_LISA"), hits("hi_lisa.wav").map { it.keyword })

    @Test fun hearsHejLisaInAPolishVoice() = assertEquals(listOf("HI_LISA"), hits("hej_lisa_pl.wav").map { it.keyword })

    @Test fun ignoresAnOrdinarySentence() = assertEquals(emptyList<WakeHit>(), hits("control.wav"))
}
