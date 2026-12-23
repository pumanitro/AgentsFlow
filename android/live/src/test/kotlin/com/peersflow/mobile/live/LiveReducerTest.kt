package com.peersflow.mobile.live

import com.peersflow.mobile.wire.AudioLevels
import com.peersflow.mobile.wire.LivePhase
import com.peersflow.mobile.wire.LiveVoiceEvent
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Test

class LiveReducerTest {
    private val running = listOf(LiveInput.Start, LiveInput.SessionCreated("s"), LiveInput.Connected(1_000)).fold(LiveModel(), LiveReducer::reduce)

    private fun LiveModel.on(vararg i: LiveInput) = i.fold(this, LiveReducer::reduce)
    private fun phase(m: LiveModel) = LiveReducer.ui(m).phase
    private fun levels(mic: Float, speaker: Float, now: Long) = LiveInput.Levels(AudioLevels(mic, speaker), now)
    private fun brain(phase: String, id: String = "d1", text: String? = null, elapsed: Long = 0, now: Long = 5_000) =
        LiveInput.Server(LiveVoiceEvent.Brain(phase, id, elapsed, text, null), now)
    private fun state(s: String, now: Long = 5_000) = LiveInput.Server(LiveVoiceEvent.State(s, null), now)
    private fun caption(speaker: String, delta: String) = LiveInput.Server(LiveVoiceEvent.Caption(speaker, delta, 0, 0), 0)

    @Test fun `connecting until both sides are connected`() {
        assertEquals(LivePhase.IDLE, phase(LiveModel()))
        assertEquals(LivePhase.CONNECTING, phase(LiveModel().on(LiveInput.Start, LiveInput.SessionCreated("s"))))
        assertEquals(LivePhase.LISTENING, phase(running))
        assertEquals(1_000L, LiveReducer.ui(running).startedAtMs)
    }

    /** Plays [mic] (linear level per 200 ms sample) from [from] on, and lists the phase after each sample. */
    private fun play(m: LiveModel, from: Long, mic: List<Float>): Pair<LiveModel, List<LivePhase>> {
        var x = m
        val phases = mic.mapIndexed { n, l -> x = x.on(levels(l, 0f, from + n * 200L)); phase(x) }
        return x to phases
    }
    private fun List<Float>.times(n: Int) = List(n) { this }.flatten()
    private fun hush(ms: Int) = List(ms / 200) { 0.003f }        // about -50 dBFS
    private fun talk(ms: Int) = listOf(0.15f, 0.25f, 0.12f, 0.02f, 0.2f).times(20).take(ms / 200)
    private fun noise(ms: Int, l: Float = 0.1f) = listOf(l, l * 0.8f, l * 1.2f, l * 0.9f).times(100).take(ms / 200)   // about -20 dBFS

    @Test fun `speech in a quiet room shows after the onset and goes after the hold time`() {
        val (quiet, before) = play(running, 0, hush(3_000))
        assertEquals(setOf(LivePhase.LISTENING), before.toSet())
        val (m, during) = play(quiet, 3_000, talk(4_000))
        assertEquals(listOf(LivePhase.LISTENING, LivePhase.LISTENING), during.take(2))
        assertEquals(setOf(LivePhase.USER_SPEAKING), during.drop(2).toSet())
        val (_, after) = play(m, 7_000, hush(1_000))
        assertEquals(LivePhase.USER_SPEAKING, after.first())
        assertEquals(LivePhase.LISTENING, after.last())
    }

    @Test fun `quiet sounds in a quiet room are not speech`() {
        val (quiet, _) = play(running, 0, hush(3_000))
        assertEquals(setOf(LivePhase.LISTENING), play(quiet, 3_000, noise(3_000, 0.012f)).second.toSet())
    }

    @Test fun `steady noise is not speech, from the start of the call`() {
        for (l in listOf(0.03f, 0.1f, 0.4f)) assertEquals("$l", setOf(LivePhase.LISTENING), play(running, 0, noise(20_000, l)).second.toSet())
    }

    @Test fun `noise that starts later is learned within the noise window`() {
        val (quiet, _) = play(running, 0, hush(5_000))
        val phases = play(quiet, 5_000, noise(20_000)).second
        val settled = ((SpeechMeter.NOISE_WINDOW_MS + SpeechMeter.HOLD_MS) / 200).toInt()
        assertEquals(setOf(LivePhase.LISTENING), phases.drop(settled).toSet())
    }

    @Test fun `speech over noise still counts`() {
        val (loud, _) = play(running, 0, noise(8_000, 0.04f))
        val over = listOf(0.3f, 0.4f, 0.25f, 0.05f, 0.3f).times(6)
        assertEquals(setOf(LivePhase.USER_SPEAKING), play(loud, 8_000, over).second.drop(2).toSet())
    }

    @Test fun `a long monologue does not become its own noise floor`() {
        val (quiet, _) = play(running, 0, hush(1_000))
        assertEquals(setOf(LivePhase.USER_SPEAKING), play(quiet, 1_000, talk(20_000)).second.drop(2).toSet())
    }

    @Test fun `a bang is not speech`() {
        for (busy in listOf(false, true)) {
            val (quiet, _) = play(if (busy) running.on(brain("started")) else running, 0, hush(3_000))
            val phases = play(quiet, 3_000, listOf(1f, 0.1f) + hush(2_000)).second
            assertEquals(setOf(if (busy) LivePhase.WORKING else LivePhase.LISTENING), phases.toSet())
        }
    }

    @Test fun `Working stays visible in a noisy room`() {
        val (loud, _) = play(running, 0, noise(5_000))
        assertEquals(setOf(LivePhase.WORKING), play(loud.on(brain("started")), 5_000, noise(20_000)).second.toSet())
    }

    @Test fun `noise that starts while Claude works hides Working only briefly, once`() {
        val (quiet, _) = play(running, 0, hush(5_000))
        val phases = play(quiet.on(brain("started")), 5_000, noise(20_000)).second
        val hidden = phases.count { it == LivePhase.USER_SPEAKING }
        assertEquals((SpeechMeter.WORKING_SPEECH_MS / 200).toInt(), hidden)
        assertEquals(setOf(LivePhase.WORKING), phases.drop(phases.lastIndexOf(LivePhase.USER_SPEAKING) + 1).toSet())
    }

    @Test fun `clear speech replaces Working for a moment, then Working returns although it goes on`() {
        val (quiet, _) = play(running, 0, hush(3_000))
        val phases = play(quiet.on(brain("started")), 3_000, talk(8_000)).second
        assertEquals(LivePhase.WORKING, phases.first())
        assertEquals((SpeechMeter.WORKING_SPEECH_MS / 200).toInt(), phases.count { it == LivePhase.USER_SPEAKING })
        assertEquals(LivePhase.WORKING, phases.last())
    }

    @Test fun `a microphone that has not started yet does not count as a quiet room`() {
        val (m, _) = play(running, 0, List(10) { 0f })
        assertEquals(setOf(LivePhase.LISTENING), play(m, 2_000, noise(6_000)).second.toSet())
        val muted = play(running, 0, noise(5_000)).first.on(LiveInput.Muted(true))
        val back = play(muted, 5_000, List(10) { 0f }).first.on(LiveInput.Muted(false))
        assertEquals(setOf(LivePhase.LISTENING), play(back, 7_000, noise(6_000)).second.toSet())
    }

    @Test fun `the meter bar follows loudness`() {
        assertEquals(0f, SpeechMeter.bar(0f))
        assertEquals(0f, SpeechMeter.bar(0.003f))
        assertEquals(1f, SpeechMeter.bar(1f))
    }

    @Test fun `LISA wins over the microphone, and over work`() {
        val talking = play(running, 0, hush(1_000) + talk(2_000)).first
        assertEquals(LivePhase.USER_SPEAKING, phase(talking))
        assertEquals(LivePhase.ASSISTANT_SPEAKING, phase(talking.on(levels(0.2f, 0.5f, 3_000))))
        val busy = running.on(brain("started"))
        assertEquals(LivePhase.WORKING, phase(busy))
        val lisa = busy.on(levels(0f, 0.5f, 6_000))
        assertEquals(LivePhase.ASSISTANT_SPEAKING, phase(lisa))
        assertEquals(LivePhase.WORKING, phase(lisa.on(levels(0f, 0f, 6_000 + SpeechMeter.HOLD_MS))))
    }

    @Test fun `mute empties the meter and drops the floor at once`() {
        val m = running.on(levels(0.8f, 0f, 2_000), LiveInput.Muted(true))
        assertEquals(LivePhase.LISTENING, phase(m))
        assertEquals(0f, LiveReducer.ui(m).micLevel)
        assertEquals(0f, LiveReducer.ui(m.on(levels(0.8f, 0f, 2_100))).micLevel)
        assertFalse(m.on(LiveInput.Muted(false)).muted)
    }

    @Test fun `work shows its detail and when it started`() {
        val m = running.on(brain("started", elapsed = 0, now = 5_000), brain("progress", text = "Reading the calendar", elapsed = 2_000, now = 7_000))
        assertEquals("Reading the calendar", LiveReducer.ui(m).workingDetail)
        assertEquals(5_000L, LiveReducer.ui(m).workingSinceMs)
        val done = m.on(brain("done"))
        assertEquals(LivePhase.LISTENING, phase(done))
        assertNull(LiveReducer.ui(done).workingDetail)
        assertNull(LiveReducer.ui(done).workingSinceMs)
    }

    @Test fun `the late end of an interrupted request does not end the new one`() {
        val m = running.on(brain("started", "d1"), brain("started", "d2"), brain("done", "d1"))
        assertEquals(LivePhase.WORKING, phase(m))
        assertEquals(LivePhase.LISTENING, phase(m.on(brain("failed", "d2"))))
    }

    @Test fun `the working and ready states alone are enough`() {
        val m = running.on(state("working", 9_000))
        assertEquals(LivePhase.WORKING, phase(m))
        assertEquals(9_000L, LiveReducer.ui(m).workingSinceMs)
        assertEquals(LivePhase.LISTENING, phase(m.on(state("ready"))))
    }

    @Test fun `a long task stays named after Claude is free`() {
        val m = running.on(brain("started"), brain("done"), state("ready"), brain("task", text = "Tidy the inbox"), state("ready"))
        assertEquals(LivePhase.LISTENING, phase(m))
        assertEquals("Tidy the inbox", LiveReducer.ui(m).workingDetail)
    }

    @Test fun `captions grow side by side and keep the newest 240 characters`() {
        val m = running.on(caption("user", "What is"), caption("assistant", "Let me"), caption("user", " next?"))
        assertEquals("What is next?", m.userCaption)
        assertEquals("Let me", m.assistantCaption)
        val long = m.on(caption("user", "x".repeat(300)), caption("user", " end"))
        assertEquals(LiveReducer.CAPTION_MAX, long.userCaption.length)
        assertEquals(true, long.userCaption.endsWith("x end"))
    }

    @Test fun `a caption never starts with half an emoji`() {
        val m = running.on(caption("user", "\uD83D\uDE00" + "x".repeat(LiveReducer.CAPTION_MAX - 1)))
        assertEquals("x".repeat(LiveReducer.CAPTION_MAX - 1), m.userCaption)
    }

    @Test fun `sentences are kept apart, numbers and links are not split`() {
        assertEquals("Done. Next one", running.on(caption("assistant", "Done."), caption("assistant", "Next one")).assistantCaption)
        assertEquals("3.5", running.on(caption("assistant", "3."), caption("assistant", "5")).assistantCaption)
    }

    @Test fun `the end is quiet and keeps the captions, a new start is clean`() {
        val m = running.on(caption("user", "Bye"), levels(0.5f, 0.5f, 2_000), brain("started"), LiveInput.Failed(LiveErrors.DROPPED))
        val ui = LiveReducer.ui(m)
        assertEquals(LivePhase.ERROR, ui.phase)
        assertEquals("Bye", ui.userCaption)
        assertEquals(0f, ui.micLevel)
        assertNull(ui.workingSinceMs)
        assertEquals(LiveModel(stage = Stage.CONNECTING), m.on(LiveInput.Muted(true), LiveInput.Start))
    }
}
