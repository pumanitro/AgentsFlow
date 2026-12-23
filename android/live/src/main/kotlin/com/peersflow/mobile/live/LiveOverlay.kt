package com.peersflow.mobile.live

import androidx.compose.animation.Crossfade
import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.LocalTextStyle
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.text
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.peersflow.mobile.wire.AudioRoute
import com.peersflow.mobile.wire.LiveUiState
import com.peersflow.mobile.wire.Palette
import kotlinx.coroutines.delay

private val Bg = Color(Palette.BG)
private val SurfaceC = Color(Palette.SURFACE)
private val SurfaceVar = Color(Palette.SURFACE_VARIANT)
private val Outline = Color(Palette.OUTLINE)
private val OnBg = Color(Palette.ON_BG)
private val Muted = Color(Palette.MUTED)
private val Primary = Color(Palette.PRIMARY)
private val Err = Color(Palette.ERR)

private const val FADE_MS = 200
private const val METER_BARS = 24
private const val CAPTION_LINES = 2

internal class LiveActions(
    val hide: () -> Unit,
    val mute: (Boolean) -> Unit,
    val end: () -> Unit,
    val classic: () -> Unit,
    val again: () -> Unit,
)

/** The live conversation card, docked to the bottom like the classic Hi LISA overlay. */
@Composable
internal fun LiveOverlay(ui: LiveUiState, hasClassic: Boolean, actions: LiveActions) {
    Box(
        Modifier
            .fillMaxSize()
            .background(Bg.copy(alpha = 0.85f))
            .clickable(
                interactionSource = remember { MutableInteractionSource() },
                indication = null,
                onClickLabel = stringResource(if (LiveView.isOver(ui)) R.string.live_close else R.string.live_hide_label),
                onClick = actions.hide,
            )
            .safeDrawingPadding(),
        contentAlignment = Alignment.BottomCenter,
    ) {
        Surface(
            color = SurfaceC,
            shape = RoundedCornerShape(24.dp),
            border = BorderStroke(1.dp, Outline),
            modifier = Modifier
                .fillMaxWidth()
                .padding(12.dp)
                // swallow taps so they do not reach the dim background
                .clickable(interactionSource = remember { MutableInteractionSource() }, indication = null) {}
        ) {
            Column(Modifier.padding(20.dp), verticalArrangement = Arrangement.spacedBy(16.dp)) {
                // On a short screen the middle scrolls and the buttons stay in reach.
                Column(
                    Modifier.weight(1f, fill = false).verticalScroll(rememberScrollState()),
                    verticalArrangement = Arrangement.spacedBy(16.dp),
                ) {
                    Header(ui)
                    StateBand(ui)
                    if (LiveView.isOver(ui)) OverBody(ui) else Captions(ui)
                }
                if (LiveView.isOver(ui)) OverAction(LiveView.endAction(ui, hasClassic), actions) else TalkControls(ui.muted, actions)
            }
        }
    }
}

@Composable
private fun Header(ui: LiveUiState) {
    Row(verticalAlignment = Alignment.CenterVertically) {
        Text(
            stringResource(R.string.live_title), color = OnBg, fontSize = 22.sp, fontWeight = FontWeight.Bold,
            modifier = Modifier.weight(1f).semantics { heading() },
        )
        // Takes its place from the start, so the card does not grow when the connection stands.
        if (!LiveView.isOver(ui)) RouteChip(ui.route, visible = ui.startedAtMs != null)
    }
}

@Composable
private fun RouteChip(route: AudioRoute, visible: Boolean) {
    Text(
        stringResource(LiveView.route(route)),
        color = OnBg,
        fontSize = 13.sp,
        modifier = (if (visible) Modifier else Modifier.alpha(0f).clearAndSetSemantics { })
            .border(1.dp, Outline, RoundedCornerShape(50))
            .background(SurfaceVar, RoundedCornerShape(50))
            .padding(horizontal = 10.dp, vertical = 4.dp),
    )
}

/** Who has the floor, and whether the microphone hears anything. */
@Composable
private fun StateBand(ui: LiveUiState) {
    val band = LiveView.band(ui)
    val fill by animateColorAsState(Color(band.fill), tween(FADE_MS), label = "band")
    val ink by animateColorAsState(Color(band.ink), tween(FADE_MS), label = "ink")
    val label = stringResource(band.label)
    Column(
        Modifier.fillMaxWidth().background(fill, RoundedCornerShape(16.dp)).padding(horizontal = 16.dp, vertical = 14.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            // The announced text stays one node; the cross-fade below would show two for a moment.
            Box(
                Modifier.weight(1f).testTag("live_state").semantics(mergeDescendants = true) {
                    liveRegion = LiveRegionMode.Polite
                    text = AnnotatedString(label)
                },
            ) {
                Crossfade(band.label, animationSpec = tween(FADE_MS), label = "state") {
                    Text(stringResource(it), color = ink, fontSize = 22.sp, fontWeight = FontWeight.Bold, modifier = Modifier.clearAndSetSemantics { })
                }
            }
            WorkingSeconds(ui, ink)
        }
        if (!LiveView.isOver(ui)) {
            MicMeter(ui, ink)
            val hint = LiveView.hint(ui)
            Text(
                when {
                    hint.id != null && hint.text != null -> stringResource(hint.id, hint.text)
                    hint.id != null -> stringResource(hint.id)
                    else -> hint.text.orEmpty()
                },
                color = ink, fontSize = 14.sp, maxLines = 1, overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

@Composable
private fun WorkingSeconds(ui: LiveUiState, ink: Color) {
    var now by remember { mutableLongStateOf(System.currentTimeMillis()) }
    LaunchedEffect(ui.phase, ui.workingSinceMs) {
        while (true) {
            now = System.currentTimeMillis()
            if (LiveView.workingSeconds(ui, now) == null) break
            delay(250)
        }
    }
    LiveView.workingSeconds(ui, now)?.let {
        Text(
            stringResource(R.string.live_seconds, it), color = ink, fontSize = 22.sp, fontWeight = FontWeight.Bold,
            style = LocalTextStyle.current.copy(fontFeatureSettings = "tnum"),
        )
    }
}

@Composable
private fun MicMeter(ui: LiveUiState, ink: Color) {
    val level by animateFloatAsState(ui.micLevel.coerceIn(0f, 1f), tween(100), label = "mic")
    Row(
        Modifier.fillMaxWidth().testTag("live_mic_level"),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Icon(painterResource(if (ui.muted) R.drawable.live_mic_off else R.drawable.live_mic), contentDescription = null, tint = ink, modifier = Modifier.size(20.dp))
        Canvas(Modifier.weight(1f).height(12.dp)) {
            val gap = 3.dp.toPx()
            val w = (size.width - gap * (METER_BARS - 1)) / METER_BARS
            for (i in 0 until METER_BARS) {
                val on = !ui.muted && level * METER_BARS > i + 0.5f
                drawRoundRect(ink.copy(alpha = if (on) 1f else 0.22f), Offset(i * (w + gap), 0f), Size(w, size.height), CornerRadius(2.dp.toPx()))
            }
        }
    }
}

@Composable
private fun Captions(ui: LiveUiState) {
    Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
        Caption(R.string.live_you, ui.userCaption, R.string.live_you_empty, "live_caption_user")
        Caption(R.string.live_lisa, ui.assistantCaption, R.string.live_lisa_empty, "live_caption_assistant")
    }
}

/** The newest two lines of what one side said. Two lines are always reserved, so the card does not jump. */
@Composable
private fun Caption(speaker: Int, text: String, empty: Int, tag: String) {
    Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
        Text(stringResource(speaker), color = Muted, fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
        BoxWithConstraints(Modifier.fillMaxWidth()) {
            val style = LocalTextStyle.current.merge(TextStyle(fontSize = 16.sp, lineHeight = 22.sp))
            val measurer = rememberTextMeasurer()
            val width = constraints.maxWidth
            val shown = remember(text, width, style, measurer) {
                val laid = measurer.measure(text, style, constraints = androidx.compose.ui.unit.Constraints(maxWidth = width))
                if (laid.lineCount <= CAPTION_LINES) text else text.substring(laid.getLineStart(laid.lineCount - CAPTION_LINES))
            }
            Text(
                shown.ifEmpty { stringResource(empty) },
                color = if (shown.isEmpty()) Muted else OnBg,
                style = style,
                minLines = CAPTION_LINES,
                maxLines = CAPTION_LINES,
                modifier = Modifier.fillMaxWidth().testTag(tag),
            )
        }
    }
}

@Composable
private fun TalkControls(muted: Boolean, actions: LiveActions) {
    val label = stringResource(if (muted) R.string.live_unmute_label else R.string.live_mute_label)
    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(12.dp)) {
        OutlinedButton(
            onClick = { actions.mute(!muted) },
            colors = ButtonDefaults.outlinedButtonColors(containerColor = if (muted) Err else Color.Transparent, contentColor = if (muted) Bg else OnBg),
            border = BorderStroke(1.dp, if (muted) Err else Outline),
            contentPadding = ButtonPadding,
            modifier = Modifier.weight(1f).heightIn(min = 56.dp).testTag("live_mute").semantics { contentDescription = label },
        ) { ButtonContent(if (muted) R.drawable.live_mic_off else R.drawable.live_mic, if (muted) R.string.live_muted else R.string.live_mute) }
        Button(
            onClick = actions.end,
            colors = ButtonDefaults.buttonColors(containerColor = Primary, contentColor = Bg),
            contentPadding = ButtonPadding,
            modifier = Modifier.weight(1f).heightIn(min = 56.dp).testTag("live_end"),
        ) { ButtonContent(R.drawable.live_end, R.string.live_end) }
    }
}

private val ButtonPadding = PaddingValues(horizontal = 12.dp, vertical = 8.dp)

@Composable
private fun ButtonContent(icon: Int, text: Int) {
    Icon(painterResource(icon), contentDescription = null, modifier = Modifier.size(22.dp))
    Text(stringResource(text), fontSize = 16.sp, fontWeight = FontWeight.Bold, maxLines = 1, modifier = Modifier.padding(start = 8.dp))
}

@Composable
private fun OverBody(ui: LiveUiState) {
    val line = ui.error?.message ?: return
    Text(line, color = OnBg, fontSize = 16.sp, lineHeight = 22.sp, modifier = Modifier.fillMaxWidth().testTag("live_error"))
}

@Composable
private fun OverAction(action: EndAction, actions: LiveActions) {
    val (text, tag, onClick) = when (action) {
        EndAction.CLASSIC -> Triple(R.string.live_use_classic, "live_fallback_classic", actions.classic)
        EndAction.AGAIN -> Triple(R.string.live_again, "live_again", actions.again)
        EndAction.CLOSE -> Triple(R.string.live_close, "live_close", actions.hide)
    }
    Button(
        onClick = onClick,
        colors = ButtonDefaults.buttonColors(containerColor = Primary, contentColor = Bg),
        contentPadding = ButtonPadding,
        modifier = Modifier.fillMaxWidth().heightIn(min = 56.dp).testTag(tag),
    ) { Text(stringResource(text), fontSize = 16.sp, fontWeight = FontWeight.Bold) }
}
