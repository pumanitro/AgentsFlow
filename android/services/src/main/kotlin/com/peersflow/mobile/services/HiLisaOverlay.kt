package com.peersflow.mobile.services

import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.layout.layout
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.peersflow.mobile.ui.main.Composer
import com.peersflow.mobile.ui.main.ComposerActions
import com.peersflow.mobile.ui.main.ComposerState
import com.peersflow.mobile.wire.ConnectionState
import com.peersflow.mobile.wire.ModelCatalog
import com.peersflow.mobile.wire.Palette
import com.peersflow.mobile.wire.SendResult

private val Bg = Color(Palette.BG)
private val SurfaceC = Color(Palette.SURFACE)
private val SurfaceVar = Color(Palette.SURFACE_VARIANT)
private val Outline = Color(Palette.OUTLINE)
private val OnBg = Color(Palette.ON_BG)
private val Muted = Color(Palette.MUTED)
private val Primary = Color(Palette.PRIMARY)
private val Info = Color(Palette.INFO)
private val Ok = Color(Palette.OK)
private val Warn = Color(Palette.WARN)
private val Err = Color(Palette.ERR)

@Composable
fun HiLisaOverlay(vm: HiLisaViewModel, onClose: () -> Unit) {
    val st by vm.state.collectAsStateWithLifecycle()
    LaunchedEffect(st.closeRequested) { if (st.closeRequested) onClose() }

    Box(
        Modifier
            .fillMaxSize()
            .background(Bg.copy(alpha = 0.85f))
            .clickable(interactionSource = remember { MutableInteractionSource() }, indication = null) {
                val p = st.phase
                if (p is Phase.Error || p is Phase.Done || p is Phase.Stopped || (st.followUp && p is Phase.Listening && p.partial.isEmpty())) onClose()
            },
        contentAlignment = Alignment.BottomCenter,
    ) {
        Surface(
            color = SurfaceC,
            shape = RoundedCornerShape(24.dp),
            border = BorderStroke(1.dp, Outline),
            modifier = Modifier
                .fillMaxWidth()
                .padding(12.dp)
                .navigationBarsPadding()
                .imePadding()
                // swallow taps so they do not reach the dim background
                .clickable(interactionSource = remember { MutableInteractionSource() }, indication = null) {},
        ) {
            Column(Modifier.padding(20.dp), verticalArrangement = Arrangement.spacedBy(14.dp)) {
                val agentName = (st.target as? Target.NewChat)?.peerName
                Header(st.source, agentName)
                if (st.target != null && st.phase !is Phase.Sending && st.phase !is Phase.Done && st.phase !is Phase.Error) {
                    PickerRow(st, vm)
                    st.notice?.let { Text(it, color = Warn, fontSize = 14.sp, modifier = Modifier.testTag("hilisa_notice")) }
                }
                when (val p = st.phase) {
                    is Phase.Listening -> ListeningBody(p.partial, st.mic, st.followUp, onTap = vm::tapToStop)
                    is Phase.Confirm -> ConfirmBody(p, st.canContinue, vm)
                    is Phase.Typing -> TypingBody(p.text, st.composerState, agentName, vm)
                    is Phase.Stopped -> StoppedBody(p.msg, vm)
                    Phase.Sending -> SendingBody()
                    is Phase.Done -> DoneBody(p, vm, onClose)
                    is Phase.Error -> ErrorBody(p.msg, onClose)
                }
                ConnectionLine(st.connection)
            }
        }
    }
}

@Composable
private fun Header(source: String, agentName: String?) {
    Row(verticalAlignment = Alignment.CenterVertically) {
        Text("Hi ${agentName ?: "LISA"}", color = OnBg, fontSize = 22.sp, fontWeight = FontWeight.Bold, modifier = Modifier.weight(1f))
        Text(
            sourceLabel(source),
            color = OnBg,
            fontSize = 13.sp,
            modifier = Modifier
                .border(1.dp, Outline, RoundedCornerShape(50))
                .background(SurfaceVar, RoundedCornerShape(50))
                .padding(horizontal = 10.dp, vertical = 4.dp),
        )
    }
}

/** `to: <agent> v` and `<model> v` chips; the model chip hides while the target is "continue last voice chat". */
@Composable
private fun PickerRow(st: HiLisaUiState, vm: HiLisaViewModel) {
    val target = st.target
    val agentLabel = when (target) {
        is Target.NewChat -> target.peerName
        is Target.Continue -> target.title
        null -> ""
    }
    Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
        Box(Modifier.weight(1f, fill = false)) {
            var open by remember { mutableStateOf(false) }
            Chip("to: $agentLabel \u25BE", "hilisa_agent") { open = true }
            DropdownMenu(expanded = open, onDismissRequest = { open = false }, modifier = Modifier.background(SurfaceC)) {
                st.peers.forEach { peer ->
                    DropdownMenuItem(
                        text = { Text(peer.name, color = OnBg, fontSize = 16.sp) },
                        onClick = { open = false; vm.pickPeer(peer.id) },
                        modifier = Modifier.heightIn(min = 48.dp).testTag("hilisa_agent_option_${peer.id}"),
                    )
                }
            }
        }
        if (target !is Target.Continue) {
            Box {
                var open by remember { mutableStateOf(false) }
                Chip("${ModelCatalog.label(st.models, st.model)} \u25BE", "hilisa_model") { open = true }
                DropdownMenu(expanded = open, onDismissRequest = { open = false }, modifier = Modifier.background(SurfaceC)) {
                    st.models.forEach { m ->
                        DropdownMenuItem(
                            text = { Text(m.label, color = OnBg, fontSize = 16.sp, fontWeight = if (m.id == st.model) FontWeight.Bold else FontWeight.Normal) },
                            onClick = { open = false; vm.pickModel(m.id) },
                            modifier = Modifier.heightIn(min = 48.dp).testTag("hilisa_model_option_${m.id.ifEmpty { "default" }}"),
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun Chip(label: String, tag: String, onClick: () -> Unit) {
    Box(
        Modifier
            .heightIn(min = 48.dp)
            .clickable(onClick = onClick)
            .testTag(tag),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            label,
            color = OnBg,
            fontSize = 15.sp,
            fontWeight = FontWeight.SemiBold,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier
                .border(BorderStroke(1.5.dp, Outline), RoundedCornerShape(50))
                .background(SurfaceVar, RoundedCornerShape(50))
                .padding(horizontal = 14.dp, vertical = 8.dp),
        )
    }
}

private fun sourceLabel(source: String): String = when (source) {
    "tile" -> "Quick tile"
    "side-button" -> "Side button"
    "headset" -> "Headset"
    "assist" -> "Assistant"
    "wake" -> "Hi Lisa"
    "home" -> "Home"
    else -> source
}

@Composable
private fun SpokenText(text: String, placeholder: String = "") {
    Text(
        text.ifEmpty { placeholder },
        color = if (text.isEmpty()) Muted else OnBg,
        fontSize = 20.sp,
        minLines = 3,
        modifier = Modifier.fillMaxWidth().testTag("hilisa_partial"),
    )
}

@Composable
private fun ListeningBody(partial: String, mic: Mic, followUp: Boolean, onTap: () -> Unit) {
    Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(12.dp)) {
        PulsingMic(mic == Mic.OPEN, onTap)
        SpokenText(
            partial,
            when (mic) {
                Mic.OPENING -> "Opening the microphone…"
                Mic.OPEN -> if (followUp) "Listening… anything else?" else "Listening…"
                Mic.CLOSED -> "Reading what you said…"
            },
        )
        Text(if (mic != Mic.OPEN) "" else if (followUp) "stay quiet and this closes" else "tap to finish", color = Muted, fontSize = 14.sp)
    }
}

@Composable
private fun PulsingMic(open: Boolean, onTap: () -> Unit) {
    val dot = if (open) Info else Outline
    val t = rememberInfiniteTransition(label = "mic")
    val pulse by t.animateFloat(0.85f, 1.15f, infiniteRepeatable(tween(700), RepeatMode.Reverse), label = "pulse")
    Box(
        Modifier
            .size(96.dp)
            .semantics { contentDescription = if (open) "Microphone — tap to finish" else "Microphone is not open" }
            .clickable(enabled = open, onClick = onTap),
        contentAlignment = Alignment.Center,
    ) {
        Canvas(Modifier.size(96.dp)) {
            val r = size.minDimension / 2
            if (open) drawCircle(dot.copy(alpha = 0.25f), radius = r * pulse.coerceAtMost(1f))
            drawCircle(dot, radius = r * 0.62f)
            // the microphone glyph
            val w = r * 0.30f
            val h = r * 0.55f
            val cx = center.x
            val top = center.y - h * 0.75f
            drawRoundRect(OnBg, Offset(cx - w / 2, top), Size(w, h), CornerRadius(w / 2))
            val arcW = w * 1.8f
            drawArc(
                OnBg, 0f, 180f, false,
                topLeft = Offset(cx - arcW / 2, top + h * 0.35f),
                size = Size(arcW, h * 0.95f),
                style = Stroke(width = r * 0.06f),
            )
            drawLine(OnBg, Offset(cx, top + h * 0.35f + h * 0.95f), Offset(cx, top + h * 1.55f), strokeWidth = r * 0.06f)
        }
    }
}

@Composable
private fun ConfirmBody(p: Phase.Confirm, canContinue: Boolean, vm: HiLisaViewModel) {
    SpokenText(p.text)
    val targetLine = when (val t = p.target) {
        is Target.NewChat -> "sends to: ${t.peerName} (new chat)"
        is Target.Continue -> "sends to: ${t.title} (continue)"
    }
    Text(targetLine, color = Muted, fontSize = 15.sp)
    if (canContinue) {
        OutlinedButton(onClick = vm::toggleContinue, border = BorderStroke(1.dp, Outline)) {
            Text(if (p.target is Target.Continue) "New chat instead ⇄" else "Continue last voice chat ⇄", color = OnBg)
        }
    }
    Text(
        "sending in ${p.secondsLeft}…",
        color = Primary,
        fontSize = 28.sp,
        fontWeight = FontWeight.Bold,
        modifier = Modifier.fillMaxWidth(),
    )
    Row(horizontalArrangement = Arrangement.spacedBy(8.dp), modifier = Modifier.fillMaxWidth()) {
        OutlinedButton(onClick = vm::cancel, border = BorderStroke(1.dp, Outline), modifier = Modifier.weight(1f).testTag("hilisa_cancel")) {
            Text("Cancel", color = OnBg)
        }
        OutlinedButton(onClick = vm::edit, border = BorderStroke(1.dp, Outline), modifier = Modifier.weight(1f).testTag("hilisa_edit")) {
            Text("Edit", color = OnBg)
        }
        Button(
            onClick = { vm.send() },
            colors = ButtonDefaults.buttonColors(containerColor = Primary, contentColor = Bg),
            modifier = Modifier.weight(1.3f).testTag("hilisa_send"),
        ) { Text("Send now", fontWeight = FontWeight.Bold) }
    }
}

/** The same composer as in a chat: text, photos, camera, microphone, "/" list, Send. */
@Composable
private fun TypingBody(text: String, composer: ComposerState, agentName: String?, vm: HiLisaViewModel) {
    val actions = remember(vm) {
        ComposerActions(
            onText = vm::updateTyping, onSend = vm::sendTyped,
            onMicDown = vm::startDictation, onMicUp = vm::stopDictation, onMicCancel = vm::cancelDictation,
            onCancelConfirm = {}, onEditConfirm = {},   // dictation goes into the text here, there is no countdown
            onLeave = vm::leaveDictation, onPickImages = {}, onAddImages = vm::addImages, onRemoveImage = vm::removeImage,
            onImageError = vm::imageError, onDismissRecordingError = vm::dismissRecordingError,
        )
    }
    Composer(
        composer, actions, remember { FocusRequester() },
        placeholder = "What should ${agentName ?: "LISA"} do?",
        background = Color.Transparent,
        // The composer keeps its own margin; here the card already has one.
        modifier = Modifier.layout { measurable, c ->
            val edge = 12.dp.roundToPx()
            val p = measurable.measure(c.copy(minWidth = 0, maxWidth = c.maxWidth + 2 * edge))
            layout(c.maxWidth, p.height) { p.place(-edge, 0) }
        },
    )
    // Mirror of the current text for automation (uiautomator reads hilisa_partial in every phase).
    Text(
        text,
        color = Color.Transparent,
        fontSize = 1.sp,
        maxLines = 1,
        modifier = Modifier.height(1.dp).testTag("hilisa_partial"),
    )
    OutlinedButton(
        onClick = { vm.cancelAndClose() }, border = BorderStroke(1.dp, Outline),
        modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp).testTag("hilisa_cancel"),
    ) { Text("Cancel", color = OnBg) }
}

/** The microphone is off: says so, with talking again as the one obvious next step. */
@Composable
private fun StoppedBody(msg: String, vm: HiLisaViewModel) {
    Text(msg, color = OnBg, fontSize = 18.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.testTag("hilisa_stopped").semantics { liveRegion = LiveRegionMode.Polite })
    Row(horizontalArrangement = Arrangement.spacedBy(8.dp), modifier = Modifier.fillMaxWidth()) {
        OutlinedButton(
            onClick = { vm.startTyping("") },
            border = BorderStroke(1.dp, Outline),
            modifier = Modifier.weight(1f).heightIn(min = 48.dp).testTag("hilisa_type"),
        ) { Text("Type", color = OnBg) }
        Button(
            onClick = vm::talkAgain,
            colors = ButtonDefaults.buttonColors(containerColor = Primary, contentColor = Bg),
            modifier = Modifier.weight(1.3f).heightIn(min = 48.dp).testTag("hilisa_talk_again"),
        ) { Text("Talk again", fontWeight = FontWeight.Bold) }
    }
}

@Composable
private fun SendingBody() {
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
        CircularProgressIndicator(color = Primary, modifier = Modifier.size(28.dp))
        Text("Sending…", color = OnBg, fontSize = 18.sp)
    }
}

@Composable
private fun DoneBody(p: Phase.Done, vm: HiLisaViewModel, onClose: () -> Unit) {
    val failed = p.result is SendResult.Failed
    val color = when (p.result) {
        is SendResult.Sent, SendResult.Duplicate -> Ok
        is SendResult.Queued -> Warn
        is SendResult.Failed -> Err
    }
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
        Box(Modifier.size(14.dp).background(color, CircleShape))
        Text(p.message, color = OnBg, fontSize = 18.sp, fontWeight = FontWeight.SemiBold)
    }
    if (failed) {
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            OutlinedButton(onClick = onClose, border = BorderStroke(1.dp, Outline)) { Text("Close", color = OnBg) }
            Button(onClick = vm::retry, colors = ButtonDefaults.buttonColors(containerColor = Primary, contentColor = Bg)) { Text("Edit and retry") }
        }
    }
}

@Composable
private fun ErrorBody(msg: String, onClose: () -> Unit) {
    Text(msg, color = Err, fontSize = 18.sp, fontWeight = FontWeight.SemiBold)
    Button(onClick = onClose, colors = ButtonDefaults.buttonColors(containerColor = SurfaceVar, contentColor = OnBg)) { Text("Close") }
}

@Composable
private fun ConnectionLine(state: ConnectionState) {
    val color = when (state) {
        ConnectionState.ONLINE -> Ok
        ConnectionState.APP_DOWN, ConnectionState.MAC_OFF, ConnectionState.PAUSED -> Warn
        ConnectionState.UNAUTHORIZED, ConnectionState.UNPAIRED -> Err
    }
    Spacer(Modifier.height(2.dp))
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        Box(Modifier.size(8.dp).background(color, CircleShape))
        Text(NotificationText.connectionText(state, null, null), color = Muted, fontSize = 13.sp)
    }
}
