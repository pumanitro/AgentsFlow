package com.peersflow.mobile.ui.aux

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.PowerManager
import android.os.SystemClock
import android.provider.Settings
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.CheckCircle
import androidx.compose.material.icons.outlined.RadioButtonUnchecked
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.content.ContextCompat
import com.peersflow.mobile.wire.Palette
import com.peersflow.mobile.wire.WakeStatus

/** Longest time Android takes to refuse without showing its question. */
private const val NO_QUESTION_MS = 500L

/** What the phone itself must allow before "Hi Lisa" works with the screen off. */
data class HiLisaSetup(val mic: Boolean = false, val assistant: Boolean = false, val battery: Boolean = false) {
    enum class Step { MIC, ASSISTANT, BATTERY }

    fun has(step: Step): Boolean = when (step) {
        Step.MIC -> mic
        Step.ASSISTANT -> assistant
        Step.BATTERY -> battery
    }

    /** The step whose button stands out; null when nothing is left. */
    val next: Step? get() = Step.entries.firstOrNull { !has(it) }

    companion object {
        fun read(ctx: Context, assistantHeld: Boolean) = HiLisaSetup(
            mic = ContextCompat.checkSelfPermission(ctx, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED,
            assistant = assistantHeld,
            battery = ctx.getSystemService(PowerManager::class.java)?.isIgnoringBatteryOptimizations(ctx.packageName) == true,
        )
    }
}

/** The checklist: every open step has a button that leads to the exact place on the phone. */
@Composable
internal fun HiLisaSteps(setup: HiLisaSetup, status: WakeStatus, ctx: Context, onAssistant: () -> Unit, onChanged: () -> Unit) {
    val asked = remember { mutableLongStateOf(0L) }
    val mic = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        // Refused for good: Android answers by itself, at once, and only the app's own page can change it. A person who
        // reads the question and says no takes longer, and is left where they are.
        if (!granted && SystemClock.elapsedRealtime() - asked.longValue < NO_QUESTION_MS) {
            launchSettings(ctx, appDetails(ctx))
        }
        onChanged()
    }
    val ready = setup.next == null && status == WakeStatus.LISTENING
    if (ready) {
        Text(stringResource(R.string.setup_ready), color = Color(Palette.ON_BG), fontSize = 15.sp, modifier = Modifier.testTag("setup_ready"))
    }
    Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
        StepRow(setup, HiLisaSetup.Step.MIC, R.string.setup_mic, R.string.setup_mic_why, R.string.setup_allow) {
            asked.longValue = SystemClock.elapsedRealtime()
            mic.launch(Manifest.permission.RECORD_AUDIO)
        }
        StepRow(setup, HiLisaSetup.Step.ASSISTANT, R.string.setup_assistant, R.string.setup_assistant_why, R.string.setup_choose, onAssistant)
        StepRow(setup, HiLisaSetup.Step.BATTERY, R.string.setup_battery, R.string.setup_battery_why, R.string.setup_allow) {
            launchSettings(ctx, askUnrestricted(ctx), Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS), appDetails(ctx))
        }
    }
}

@Composable
private fun StepRow(setup: HiLisaSetup, step: HiLisaSetup.Step, title: Int, why: Int, action: Int, onClick: () -> Unit) {
    val done = setup.has(step)
    val tag = "setup_${step.name.lowercase()}"
    Row(
        Modifier.fillMaxWidth().testTag(if (done) "${tag}_done" else "${tag}_open"),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Icon(
            if (done) Icons.Outlined.CheckCircle else Icons.Outlined.RadioButtonUnchecked,
            contentDescription = stringResource(if (done) R.string.setup_done else R.string.setup_to_do),
            tint = Color(if (done) Palette.OK else Palette.MUTED),
        )
        Column(Modifier.weight(1f)) {
            Text(stringResource(title), color = Color(Palette.ON_BG), fontSize = 15.sp)
            if (!done) Text(stringResource(why), color = Color(Palette.MUTED), fontSize = 12.sp)
        }
        if (done) return@Row
        val size = Modifier.heightIn(min = 48.dp).testTag(tag)
        if (step == setup.next) {
            Button(
                onClick, size,
                colors = ButtonDefaults.buttonColors(containerColor = Color(Palette.PRIMARY), contentColor = Color(Palette.BG)),
            ) { Text(stringResource(action)) }
        } else {
            OutlinedButton(onClick, size) { Text(stringResource(action)) }
        }
    }
}

/** Android's own yes/no question. Play Store rules restrict it; this app is installed from the owner's Mac. */
@SuppressLint("BatteryLife")
private fun askUnrestricted(ctx: Context) =
    Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.fromParts("package", ctx.packageName, null))
