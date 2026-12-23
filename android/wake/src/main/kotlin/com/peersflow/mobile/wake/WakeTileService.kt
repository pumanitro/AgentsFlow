package com.peersflow.mobile.wake

import android.graphics.drawable.Icon
import android.service.quicksettings.Tile
import android.service.quicksettings.TileService
import com.peersflow.mobile.wire.WakeStatus
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch

/**
 * The visible switch. Lit exactly while the microphone is open; a tap turns "Hi Lisa" off or on. Turning it off works on
 * the lock screen, turning it on asks to unlock first.
 */
class WakeTileService : TileService() {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private var refresh: Job? = null

    override fun onStartListening() {
        super.onStartListening()
        refresh?.cancel()
        refresh = scope.launch {
            while (isActive) { // only while the panel is open
                show()
                delay(REFRESH_MS)
            }
        }
    }

    override fun onStopListening() {
        refresh?.cancel()
        super.onStopListening()
    }

    override fun onDestroy() {
        scope.cancel()
        super.onDestroy()
    }

    override fun onClick() {
        super.onClick()
        val prefs = WakeHost.session?.prefs?.value ?: return
        if (prefs.wakeWord) {
            turn(false)
        } else if (isLocked) {
            unlockAndRun { turn(true) }
        } else {
            turn(true)
        }
    }

    private fun turn(on: Boolean) {
        WakeWordControl.setEnabled(this, on)
        show()
    }

    private fun show() {
        val tile = qsTile ?: return
        val paired = WakeHost.session?.session?.value != null
        val status = WakeWordControl.status(this)
        val listening = status == WakeStatus.LISTENING
        tile.state = when {
            !paired -> Tile.STATE_UNAVAILABLE
            listening -> Tile.STATE_ACTIVE
            else -> Tile.STATE_INACTIVE
        }
        tile.label = getString(WakeText.label(status))
        tile.subtitle = getString(if (paired) WakeText.short(status) else R.string.wake_short_not_paired)
        tile.stateDescription = getString(if (paired) WakeText.detail(status) else R.string.wake_detail_not_paired)
        tile.icon = Icon.createWithResource(this, if (listening) R.drawable.wake_mic else R.drawable.wake_mic_off)
        tile.updateTile()
    }

    private companion object {
        const val REFRESH_MS = 700L
    }
}
