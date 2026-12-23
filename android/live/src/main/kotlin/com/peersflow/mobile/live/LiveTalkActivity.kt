package com.peersflow.mobile.live

import android.Manifest
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.media.AudioManager
import android.os.Bundle
import android.util.Log
import android.view.WindowManager
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Box
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.getValue
import androidx.compose.ui.ExperimentalComposeUiApi
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.testTagsAsResourceId
import androidx.core.content.ContextCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.lifecycleScope
import androidx.lifecycle.repeatOnLifecycle
import com.peersflow.mobile.wire.LivePhase
import com.peersflow.mobile.wire.LiveUiState
import com.peersflow.mobile.wire.LiveVoiceController
import com.peersflow.mobile.wire.Palette
import com.peersflow.mobile.wire.VoiceHooks
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull

/**
 * The window onto the live conversation, also over the lock screen. It starts one when none is running; closing it
 * (Back, a tap outside) leaves the conversation running, only End stops it.
 */
class LiveTalkActivity : ComponentActivity() {

    companion object {
        const val EXTRA_SOURCE = "source"

        /** Text to send once connected (E2E harness: the emulator has no mic). */
        const val EXTRA_TYPED = "typed"

        private const val STATE_ASKING = "asking"
        private const val MIC_RELEASE_MS = 2_500L

        fun intent(ctx: Context, source: String): Intent =
            Intent(ctx, LiveTalkActivity::class.java).putExtra(EXTRA_SOURCE, source)
    }

    /** What this screen adds to the controller's state: it owns the permission question. */
    private enum class Gate { WAITING, OPEN, MIC_DENIED }

    private val gate = MutableStateFlow(Gate.WAITING)
    private var asking = false
    private var handedOver = false

    private val micPermission = registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        asking = false
        if (granted) talk() else gate.value = Gate.MIC_DENIED
    }

    @OptIn(ExperimentalComposeUiApi::class)
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setShowWhenLocked(true)
        setTurnScreenOn(true)
        volumeControlStream = AudioManager.STREAM_VOICE_CALL
        // The translucent theme predates edge-to-edge: without this flag the system paints black bars over the dimmed screen.
        window.addFlags(WindowManager.LayoutParams.FLAG_DRAWS_SYSTEM_BAR_BACKGROUNDS)
        val bars = SystemBarStyle.dark(android.graphics.Color.TRANSPARENT)
        enableEdgeToEdge(statusBarStyle = bars, navigationBarStyle = bars)
        val live = VoiceHooks.live
        if (live == null) {
            openClassic(null)
            return
        }
        val shown = combine(live.ui, gate, ::gated)
        val actions = LiveActions(
            hide = ::finish,
            mute = live::setMuted,
            end = { live.end("user"); finish() },
            classic = { lifecycleScope.launch { fallback(live, shownNow(live).error?.message) } },
            again = ::begin,
        )
        setContent {
            val ui by shown.collectAsStateWithLifecycle(shownNow(live))
            MaterialTheme(colorScheme = Colors) {
                Box(Modifier.semantics { testTagsAsResourceId = true }) {
                    LiveOverlay(ui, hasClassic = VoiceHooks.classicIntent != null, actions)
                }
            }
        }
        lifecycleScope.launch {
            // Only while the user can read it; opening a screen from the background is refused anyway.
            repeatOnLifecycle(Lifecycle.State.RESUMED) {
                launch { LiveView.watchFallback(shown) { fallback(live, it.message) } }
                launch {
                    shown.first { it.phase == LivePhase.ENDED && it.error == null }   // ended from the notification
                    finish()
                }
            }
        }
        when {
            savedInstanceState == null -> begin()
            savedInstanceState.getBoolean(STATE_ASKING) -> asking = true   // the answer comes to micPermission
            live.ui.value.phase == LivePhase.IDLE -> begin()               // the process was restarted
            else -> gate.value = Gate.OPEN
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        begin()
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        outState.putBoolean(STATE_ASKING, asking)
    }

    /** Joins the running conversation or starts one, asking for the microphone first when it is needed. */
    private fun begin() {
        val live = VoiceHooks.live ?: return
        val typed = intent.getStringExtra(EXTRA_TYPED)
        when {
            typed != null || micAllowed() -> talk()
            isRunning(live) -> gate.value = Gate.OPEN
            !asking -> {
                gate.value = Gate.WAITING
                asking = true
                micPermission.launch(Manifest.permission.RECORD_AUDIO)
            }
        }
    }

    private fun talk() {
        val live = VoiceHooks.live ?: return
        live.start(intent.getStringExtra(EXTRA_SOURCE) ?: "assist")
        gate.value = Gate.OPEN
        intent.getStringExtra(EXTRA_TYPED)?.let {
            intent.removeExtra(EXTRA_TYPED)   // sent once, also after a rotation or "Talk again"
            live.sendTyped(it)
        }
    }

    private suspend fun fallback(live: LiveVoiceController, notice: String?) {
        // The classic flow records with the same microphone, which is let go a moment after the voice link is closed.
        withTimeoutOrNull(MIC_RELEASE_MS) {
            live.active.first { !it }
            val audio = getSystemService(AudioManager::class.java)
            while (audio.activeRecordingConfigurations.isNotEmpty()) delay(100)
        }
        openClassic(notice)
    }

    private fun openClassic(notice: String?) {
        if (handedOver) return
        handedOver = true
        val source = intent.getStringExtra(EXTRA_SOURCE) ?: "assist"
        VoiceHooks.classicIntent?.let { startActivity(it(this, source, notice)) }
            ?: Log.w(LiveVoiceControllerImpl.TAG, "no classic flow to fall back to")
        finish()
    }

    private fun shownNow(live: LiveVoiceController) = gated(live.ui.value, gate.value)

    private fun gated(ui: LiveUiState, g: Gate): LiveUiState = when (g) {
        Gate.WAITING -> LiveUiState(LivePhase.CONNECTING)   // never the end of the previous conversation
        Gate.MIC_DENIED -> LiveUiState(LivePhase.ERROR, error = LiveErrors.MIC_DENIED)
        Gate.OPEN -> ui
    }

    private fun isRunning(live: LiveVoiceController) =
        live.ui.value.phase.let { it != LivePhase.IDLE && it != LivePhase.ENDED && it != LivePhase.ERROR }

    private fun micAllowed() =
        ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
}

private val Colors = darkColorScheme(
    primary = Color(Palette.PRIMARY),
    onPrimary = Color(Palette.BG),
    background = Color(Palette.BG),
    onBackground = Color(Palette.ON_BG),
    surface = Color(Palette.SURFACE),
    onSurface = Color(Palette.ON_BG),
    surfaceVariant = Color(Palette.SURFACE_VARIANT),
    onSurfaceVariant = Color(Palette.MUTED),
    outline = Color(Palette.OUTLINE),
    error = Color(Palette.ERR),
)
