package com.peersflow.mobile.live

import com.peersflow.mobile.wire.LiveError
import com.peersflow.mobile.wire.LivePhase
import com.peersflow.mobile.wire.LiveUiState
import com.peersflow.mobile.wire.Palette
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class LiveViewTest {
    private fun error(code: String, canFallback: Boolean = true) =
        LiveUiState(LivePhase.ERROR, error = LiveError(code, "why $code", canFallback))

    @Test fun `each state has its colour and always a label`() {
        assertEquals(Palette.OK, LiveView.band(LiveUiState(LivePhase.LISTENING)).fill)
        assertEquals(Palette.INFO, LiveView.band(LiveUiState(LivePhase.ASSISTANT_SPEAKING)).fill)
        assertEquals(Palette.WARN, LiveView.band(LiveUiState(LivePhase.WORKING)).fill)
        assertEquals(Palette.ERR, LiveView.band(error("provider")).fill)
        val muted = LiveView.band(LiveUiState(LivePhase.LISTENING, muted = true))
        assertEquals(Palette.ERR, muted.fill)
        assertEquals(R.string.live_muted, muted.label)
    }

    @Test fun `muted is still visible while LISA speaks`() =
        assertEquals(R.string.live_hint_muted, LiveView.hint(LiveUiState(LivePhase.ASSISTANT_SPEAKING, muted = true)).id)

    @Test fun `talking while Claude works still names the work, and never as a separate task`() {
        val busy = LiveUiState(LivePhase.USER_SPEAKING, workingSinceMs = 1_000)
        assertEquals(R.string.live_hint_working, LiveView.hint(busy).id)
        assertEquals(Hint(null, "Bash: sleep 15"), LiveView.hint(busy.copy(workingDetail = "Bash: sleep 15")))
        assertEquals(Hint(R.string.live_hint_task, "Tidy up"), LiveView.hint(LiveUiState(LivePhase.LISTENING, workingDetail = "Tidy up")))
    }

    @Test fun `seconds only while working`() {
        assertEquals(12, LiveView.workingSeconds(LiveUiState(LivePhase.WORKING, workingSinceMs = 1_000), 13_900))
        assertEquals(0, LiveView.workingSeconds(LiveUiState(LivePhase.WORKING, workingSinceMs = 1_000), 500))
        assertNull(LiveView.workingSeconds(LiveUiState(LivePhase.LISTENING, workingSinceMs = 1_000), 13_900))
    }

    @Test fun `one action per ending`() {
        assertEquals(EndAction.CLASSIC, LiveView.endAction(error("provider"), hasClassic = true))
        assertEquals(EndAction.CLOSE, LiveView.endAction(error("provider"), hasClassic = false))
        assertEquals(EndAction.CLOSE, LiveView.endAction(error("provider", canFallback = false), hasClassic = true))
        assertEquals(EndAction.AGAIN, LiveView.endAction(LiveUiState(LivePhase.ENDED, error = LiveErrors.ofClosed("silence").line), hasClassic = true))
    }

    @Test fun `the four causes hand over by themselves after 1500 ms`() = runTest {
        for (code in listOf("no_key", "no_credits", "budget", "mac_offline")) {
            val opened = mutableListOf<String>()
            val ui = MutableStateFlow(LiveUiState(LivePhase.CONNECTING))
            val job = launch { LiveView.watchFallback(ui) { opened += it.message } }
            runCurrent()
            ui.value = error(code)
            runCurrent()
            advanceTimeBy(1_499)
            assertEquals(emptyList<String>(), opened)
            advanceTimeBy(2)
            assertEquals(listOf("why $code"), opened)
            job.cancel()
        }
    }

    @Test fun `other causes wait for the user, and a new start cancels the hand-over`() = runTest {
        val opened = mutableListOf<String>()
        val ui = MutableStateFlow(error("provider"))
        val job = launch { LiveView.watchFallback(ui) { opened += it.code } }
        advanceTimeBy(10_000)
        ui.value = error("budget")
        advanceTimeBy(1_000)
        ui.value = LiveUiState(LivePhase.CONNECTING)
        advanceTimeBy(10_000)
        assertEquals(emptyList<String>(), opened)
        job.cancel()
    }
}
