package com.peersflow.mobile.wake

import android.app.Activity
import android.content.Intent
import android.os.ParcelFileDescriptor
import android.os.SystemClock
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.peersflow.mobile.wire.Session
import com.peersflow.mobile.wire.SessionStore
import com.peersflow.mobile.wire.VoiceHooks
import com.peersflow.mobile.wire.VoicePrefs
import com.peersflow.mobile.wire.WakeHit
import com.peersflow.mobile.wire.WakeStatus
import com.peersflow.mobile.wire.WakeWordDetector
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

class BlankAssistActivity : Activity()

/** The real service, real microphone and real battery events; only the preferences are in memory. */
@RunWith(AndroidJUnit4::class)
class WakeWordServiceTest {
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val context = instrumentation.targetContext
    private val store = MemoryStore()
    private var activity: Activity? = null

    @Before fun setUp() {
        shell("pm grant ${context.packageName} android.permission.RECORD_AUDIO")
        shell("cmd role add-role-holder android.app.role.ASSISTANT ${context.packageName}")
        plugIn(true)
        // A visible screen, as in Settings: Android gives a hidden app no microphone.
        activity = instrumentation.startActivitySync(
            Intent(context, BlankAssistActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
        )
    }

    @After fun tearDown() {
        store.updatePrefs { it.copy(wakeWord = false) }
        WakeWordControl.sync(context)
        VoiceHooks.showAssistant = null
        shell("dumpsys battery reset")
        activity?.finish()
    }

    @Test fun microphoneFollowsTheChargerAndTheSwitch() {
        val detector = SherpaWakeWordDetector(context)
        WakeHost.set(store, detector)
        WakeWordControl.sync(context)
        await("listening on the charger") { status() == WakeStatus.LISTENING && detector.running.value }

        plugIn(false)
        await("waiting on battery") { status() == WakeStatus.WAITING_FOR_POWER }
        assertFalse("microphone still open on battery", detector.running.value)
        SystemClock.sleep(3_000)
        assertFalse("microphone reopened on battery", detector.running.value)
        assertTrue(WakeWordService.alive)

        store.updatePrefs { it.copy(wakeOnBattery = true) }
        WakeWordControl.sync(context)
        await("listening on battery after opting in") { status() == WakeStatus.LISTENING }

        store.updatePrefs { it.copy(wakeOnBattery = false) }
        WakeWordControl.sync(context)
        await("waiting again") { status() == WakeStatus.WAITING_FOR_POWER }

        plugIn(true)
        await("listening again on the charger") { status() == WakeStatus.LISTENING }

        WakeWordControl.setEnabled(context, false) // what the tile does
        await("off") { status() == WakeStatus.OFF && !WakeWordService.alive }
        assertFalse(detector.running.value)
    }

    @Test fun aHeardPhraseLetsGoOfTheMicrophoneThenOpensTheAssistant() {
        val detector = FakeDetector()
        WakeHost.set(store, detector)
        val opened = mutableListOf<Pair<String, Boolean>>()
        VoiceHooks.showAssistant = { source -> opened += source to detector.running.value; true }
        WakeWordControl.sync(context)
        await("listening") { status() == WakeStatus.LISTENING }

        detector.detections.tryEmit(WakeHit("HI_LISA", 0))
        await("assistant opened") { opened.isNotEmpty() }
        assertEquals(listOf("wake" to false), opened)
        assertEquals(WakeStatus.PAUSED, status())
        await("listening again when nothing took the microphone") { status() == WakeStatus.LISTENING }
    }

    private fun status() = WakeWordControl.status(context)

    private fun plugIn(on: Boolean) = shell(if (on) "dumpsys battery set ac 1" else "dumpsys battery unplug")

    private fun await(what: String, condition: () -> Boolean) {
        val until = SystemClock.elapsedRealtime() + 90_000 // generous: the emulator shares a busy machine
        while (!condition()) {
            if (SystemClock.elapsedRealtime() > until) throw AssertionError("$what: not reached, status ${status()}")
            SystemClock.sleep(100)
        }
    }

    private fun shell(command: String) {
        ParcelFileDescriptor.AutoCloseInputStream(instrumentation.uiAutomation.executeShellCommand(command)).use { it.readBytes() }
    }

    private class FakeDetector : WakeWordDetector {
        override val detections = MutableSharedFlow<WakeHit>(extraBufferCapacity = 1)
        override val running = MutableStateFlow(false)
        override fun start() { running.value = true }
        override fun stop() { running.value = false }
    }

    private class MemoryStore : SessionStore {
        override val session = MutableStateFlow<Session?>(Session("http://127.0.0.1", "test", "test", emptyList(), "test", null, 0))
        override val prefs = MutableStateFlow(VoicePrefs(wakeOnBattery = false))
        override fun save(session: Session) { this.session.value = session }
        override fun clear() { session.value = null }
        override fun updatePrefs(f: (VoicePrefs) -> VoicePrefs) { prefs.value = f(prefs.value) }
        override fun lastSeq() = 0L
        override fun setLastSeq(seq: Long) = Unit
        override fun lastSeenAt(): Long? = null
        override fun setLastSeenAt(ms: Long) = Unit
    }
}
