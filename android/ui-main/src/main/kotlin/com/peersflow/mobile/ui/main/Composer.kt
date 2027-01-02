package com.peersflow.mobile.ui.main

import androidx.compose.foundation.clickable
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import com.peersflow.mobile.wire.SkillSummary

import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Image
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.filled.AddPhotoAlternate
import androidx.compose.material.icons.filled.PhotoCamera
import android.app.Activity
import android.content.Context
import android.content.ContextWrapper
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleEventEffect
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.Stop
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalView
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.draw.clip
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.waitForUpOrCancellation
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.wrapContentHeight
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.Send
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.Mic
import androidx.compose.material.icons.filled.Stop
import androidx.compose.material.icons.outlined.Replay
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.IconButtonDefaults
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.interaction.collectIsFocusedAsState
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.scale
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

/** What the message composer shows. Every screen that takes a message fills this one, so none of them can lack a tool. */
data class ComposerState(
    val text: String = "",
    val attachments: List<ComposerImage> = emptyList(),
    val recording: RecordingState = RecordingState.Idle,
    /** The Mac is away: messages wait on the phone. */
    val greyed: Boolean = false,
    /** Slash commands + skills of the agent, for the "/" list. */
    val skills: List<SkillSummary> = emptyList(),
)

/** What the user can do in the composer. No defaults: a screen that forgets one does not compile. */
class ComposerActions(
    val onText: (String) -> Unit,
    val onSend: () -> Unit,
    val onMicDown: () -> Unit,
    val onMicUp: () -> Unit,
    val onMicCancel: () -> Unit,
    val onCancelConfirm: () -> Unit,
    val onEditConfirm: () -> Unit,
    /** The app went to the background while recording. */
    val onLeave: () -> Unit,
    /** The camera or the gallery is about to open: nothing may be sent behind it. */
    val onPickImages: () -> Unit,
    val onAddImages: (List<ComposerImage>) -> Unit,
    val onRemoveImage: (String) -> Unit,
    val onImageError: (String) -> Unit,
    val onDismissRecordingError: () -> Unit,
)

/**
 * The one place to write a message: one rounded box holding the text (full width) and, under it, the tool row —
 * camera and photos on the left, [info] and the mic / send slot on the right. [header] goes above the text.
 */
@Composable
fun Composer(
    state: ComposerState,
    actions: ComposerActions,
    focus: FocusRequester,
    modifier: Modifier = Modifier,
    placeholder: String? = null,
    background: Color = UiColors.bg,
    header: (@Composable () -> Unit)? = null,
    info: (@Composable () -> Unit)? = null,
) {
    // Text set from outside (dictation) puts the cursor at the end; typing keeps it where it is.
    var field by remember { mutableStateOf(TextFieldValue(state.text, TextRange(state.text.length))) }
    val typed = remember { TypedText(state.text) }
    if (typed.setFromOutside(state.text)) {
        if (field.text != state.text) field = TextFieldValue(state.text, TextRange(state.text.length))
    }
    val interaction = remember { MutableInteractionSource() }
    val focused by interaction.collectIsFocusedAsState()
    val boxShape = RoundedCornerShape(20.dp)
    KeepScreenOn(state.recording is RecordingState.Listening)
    val activity = LocalContext.current.activity()
    LifecycleEventEffect(Lifecycle.Event.ON_STOP) {
        // Turning the phone stops the screen for a moment too; that must not end a recording.
        if (activity?.isChangingConfigurations != true) actions.onLeave()
    }
    Column(modifier.fillMaxWidth().background(background).navigationBarsPadding().imePadding()) {
        if (state.greyed) {
            Text(
                stringResource(R.string.chat_mac_off),
                color = UiColors.bg,
                fontSize = 12.sp,
                fontWeight = FontWeight.SemiBold,
                maxLines = 1,
                modifier = Modifier.fillMaxWidth().background(UiColors.warn).padding(horizontal = 16.dp, vertical = 4.dp),
            )
        }
        RecordingLine(state.recording, actions)
        // "/" at the start of the word under the cursor opens the agent's skills, like the desktop menu.
        val slash = slashToken(field)
        if (slash != null && state.skills.isNotEmpty()) {
            SkillList(state.skills, slash.second) { skill ->
                val text = field.text.replaceRange(slash.first, field.selection.start, skill.invocation + " ")
                val cursor = slash.first + skill.invocation.length + 1
                field = TextFieldValue(text, TextRange(cursor))
                typed.report(text)
                actions.onText(text)
            }
        }
        AttachmentStrip(state.attachments, actions.onRemoveImage)
        // While recording Send means: that was all, send it.
        val canSend = state.text.isNotBlank() || state.attachments.isNotEmpty() || state.recording is RecordingState.Listening
        Column(
            Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 8.dp)
                .background(UiColors.surface, boxShape)
                .border(if (focused) 2.dp else 1.5.dp, if (focused) UiColors.primary else UiColors.outline, boxShape)
                .testTag("chat_composer_box"),
        ) {
            header?.invoke()
            BasicTextField(
                value = field,
                onValueChange = { v -> field = v; if (typed.report(v.text)) actions.onText(v.text) },
                maxLines = 8,
                textStyle = TextStyle(color = UiColors.onBg, fontSize = 16.sp, lineHeight = 22.sp),
                cursorBrush = SolidColor(UiColors.primary),
                interactionSource = interaction,
                modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp).focusRequester(focus).testTag("chat_composer"),
                decorationBox = { inner ->
                    Box(Modifier.padding(horizontal = 16.dp, vertical = 12.dp), contentAlignment = Alignment.CenterStart) {
                        if (field.text.isEmpty()) {
                            Text(placeholder ?: stringResource(R.string.chat_placeholder), color = UiColors.subtle, fontSize = 16.sp, lineHeight = 22.sp)
                        }
                        inner()
                    }
                },
            )
            Row(
                Modifier.fillMaxWidth().heightIn(min = 48.dp).padding(horizontal = 4.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                CameraButton(state.attachments.size, actions)
                PhotoButton(state.attachments.size, actions)
                // Takes what is left, so a long model name shortens itself instead of pushing the mic out.
                Box(Modifier.weight(1f).padding(horizontal = 8.dp), contentAlignment = Alignment.CenterEnd) { info?.invoke() }
                // Mic stays in reach while typing (dictate more), Send joins it once there is something to send.
                MicButton(state.recording, actions)
                if (canSend) {
                    Spacer(Modifier.width(4.dp))
                    SendButton(actions.onSend)
                }
            }
        }
    }
}

/** The "/" word under the cursor: its start index and the query after the slash; null when none. */
internal fun slashToken(v: TextFieldValue): Pair<Int, String>? {
    if (!v.selection.collapsed) return null
    val at = v.selection.start
    val before = v.text.substring(0, at)
    val start = before.lastIndexOfAny(charArrayOf(' ', '\n', '\t')) + 1
    val word = before.substring(start)
    if (!word.startsWith("/") || word.length > 40) return null
    return start to word.drop(1)
}

/** Skills matching [query]: name prefix first, then name/description contains. */
internal fun matchSkills(skills: List<SkillSummary>, query: String): List<SkillSummary> {
    val q = query.lowercase()
    if (q.isEmpty()) return skills.sortedBy { it.name.lowercase() }
    val (pre, rest) = skills.partition { it.name.lowercase().startsWith(q) || it.invocation.lowercase().removePrefix("/").startsWith(q) }
    val loose = rest.filter { it.name.lowercase().contains(q) || it.description.lowercase().contains(q) }
    return pre.sortedBy { it.name.lowercase() } + loose
}

/** Pop-up list over the box, one row per skill: invocation bold, its description under it. */
@Composable
private fun SkillList(skills: List<SkillSummary>, query: String, onPick: (SkillSummary) -> Unit) {
    val hits = remember(skills, query) { matchSkills(skills, query) }
    if (hits.isEmpty()) return
    val shape = RoundedCornerShape(16.dp)
    Column(
        Modifier.fillMaxWidth().padding(start = 12.dp, end = 12.dp, top = 8.dp)
            .background(UiColors.surface, shape).border(1.5.dp, UiColors.outline, shape)
            .testTag("chat_skill_list"),
    ) {
        Text(
            stringResource(R.string.chat_skills_header), color = UiColors.muted, fontSize = 12.sp, fontWeight = FontWeight.SemiBold,
            modifier = Modifier.padding(start = 16.dp, end = 16.dp, top = 10.dp, bottom = 4.dp),
        )
        LazyColumn(Modifier.fillMaxWidth().heightIn(max = 264.dp)) {
            items(hits, key = { it.invocation + it.scope }) { sk ->
                Column(
                    Modifier.fillMaxWidth().heightIn(min = 52.dp).clickable { onPick(sk) }
                        .padding(horizontal = 16.dp, vertical = 8.dp).testTag("chat_skill_row"),
                    verticalArrangement = Arrangement.Center,
                ) {
                    Text(sk.invocation, color = UiColors.onBg, fontSize = 15.sp, fontWeight = FontWeight.SemiBold, maxLines = 1,
                        overflow = TextOverflow.Ellipsis)
                    if (sk.description.isNotBlank()) {
                        Text(sk.description, color = UiColors.muted, fontSize = 13.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    }
                }
            }
        }
    }
}

/** Filled orange circle with a dark arrow: the one strong accent in the box. */
@Composable
private fun SendButton(onSend: () -> Unit) {
    val label = stringResource(R.string.chat_send)
    IconButton(onClick = onSend, modifier = Modifier.size(48.dp).testTag("chat_send")) {
        Box(Modifier.size(40.dp).background(UiColors.primary, CircleShape), contentAlignment = Alignment.Center) {
            Icon(Icons.AutoMirrored.Filled.Send, label, tint = UiColors.bg, modifier = Modifier.size(20.dp))
        }
    }
}

/** Takes a photo with the camera app; the shot is downscaled off the main thread like a picked one. */
@Composable
private fun CameraButton(count: Int, actions: ComposerActions) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    // Saved: the camera app may turn the phone or push this screen out of memory before the photo is back.
    var pending by rememberSaveable { mutableStateOf<android.net.Uri?>(null) }
    val shoot = rememberLauncherForActivityResult(ActivityResultContracts.TakePicture()) { ok ->
        val uri = pending ?: return@rememberLauncherForActivityResult
        pending = null
        if (!ok) return@rememberLauncherForActivityResult
        scope.launch {
            val img = withContext(Dispatchers.Default) { runCatching { PhotoEncoder.encode(context, uri) }.getOrNull() }
            if (img == null) actions.onImageError("Could not read the photo") else actions.onAddImages(listOf(img))
            runCatching { context.contentResolver.delete(uri, null, null) }
        }
    }
    fun launchCamera() {
        val dir = java.io.File(context.cacheDir, "camera").apply { mkdirs() }
        val file = java.io.File(dir, "shot-${System.currentTimeMillis()}.jpg")
        val uri = androidx.core.content.FileProvider.getUriForFile(context, context.packageName + ".photos", file)
        pending = uri
        runCatching { shoot.launch(uri) }.onFailure { pending = null; actions.onImageError("No camera app found") }
    }
    // The app declares CAMERA (pairing QR scan), so Android requires it granted before the camera intent.
    val ask = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        if (granted) launchCamera() else actions.onImageError("Camera permission is off")
    }
    IconButton(
        onClick = {
            actions.onPickImages()
            val has = androidx.core.content.ContextCompat.checkSelfPermission(context, android.Manifest.permission.CAMERA) ==
                android.content.pm.PackageManager.PERMISSION_GRANTED
            if (has) launchCamera() else ask.launch(android.Manifest.permission.CAMERA)
        },
        enabled = count < MAX_COMPOSER_IMAGES,
        modifier = Modifier.size(48.dp).testTag("chat_camera"),
        colors = IconButtonDefaults.iconButtonColors(contentColor = UiColors.onBg, disabledContentColor = UiColors.subtle),
    ) { Icon(Icons.Filled.PhotoCamera, stringResource(R.string.chat_take_photo)) }
}

/** Opens the system photo picker; picked photos are downscaled off the main thread. */
@Composable
private fun PhotoButton(count: Int, actions: ComposerActions) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    // The picker caps at the per-message max; the view model trims to what is still free.
    val pick = rememberLauncherForActivityResult(ActivityResultContracts.PickMultipleVisualMedia(MAX_COMPOSER_IMAGES)) { uris ->
        if (uris.isEmpty()) return@rememberLauncherForActivityResult
        scope.launch {
            val picked = withContext(Dispatchers.Default) {
                uris.mapNotNull { u -> runCatching { PhotoEncoder.encode(context, u) }.getOrNull() }
            }
            if (picked.size < uris.size) actions.onImageError("Could not read ${uris.size - picked.size} photo(s)")
            if (picked.isNotEmpty()) actions.onAddImages(picked)
        }
    }
    IconButton(
        onClick = {
            actions.onPickImages()
            pick.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly))
        },
        enabled = count < MAX_COMPOSER_IMAGES,
        modifier = Modifier.size(48.dp).testTag("chat_attach"),
        colors = IconButtonDefaults.iconButtonColors(contentColor = UiColors.onBg, disabledContentColor = UiColors.subtle),
    ) { Icon(Icons.Filled.AddPhotoAlternate, stringResource(R.string.chat_attach_photo)) }
}

/** Thumbnails of the photos that will go with the next message; ✕ drops one. */
@Composable
private fun AttachmentStrip(images: List<ComposerImage>, onRemove: (String) -> Unit) {
    if (images.isEmpty()) return
    Row(
        Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(start = 12.dp, end = 12.dp, top = 8.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        images.forEach { img ->
            Box(Modifier.size(72.dp).testTag("chat_attachment")) {
                val shape = RoundedCornerShape(10.dp)
                val bmp = img.preview
                if (bmp != null) {
                    Image(bmp, null, contentScale = ContentScale.Crop,
                        modifier = Modifier.size(72.dp).clip(shape).border(1.5.dp, UiColors.outline, shape))
                } else {
                    Box(Modifier.size(72.dp).background(UiColors.surfaceVariant, shape).border(1.5.dp, UiColors.outline, shape))
                }
                val removeLabel = stringResource(R.string.chat_remove_photo)
                Box(
                    Modifier.align(Alignment.TopEnd).padding(2.dp).size(24.dp)
                        .background(UiColors.bg, CircleShape).border(1.dp, UiColors.outline, CircleShape)
                        .semantics { contentDescription = removeLabel }
                        .pointerInput(img.id) { detectTapGestures(onTap = { onRemove(img.id) }) },
                    contentAlignment = Alignment.Center,
                ) { Icon(Icons.Filled.Close, null, tint = UiColors.onBg, modifier = Modifier.size(16.dp)) }
            }
        }
    }
}

@Composable
private fun RecordingLine(rec: RecordingState, actions: ComposerActions) {
    when (rec) {
        RecordingState.Idle -> Unit
        is RecordingState.Listening -> Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 6.dp).testTag("chat_listening")) {
            Text(stringResource(R.string.chat_listening), color = UiColors.info, fontSize = 15.sp, lineHeight = 20.sp, fontWeight = FontWeight.SemiBold)
            // The newest words: that is where the speaker is.
            if (rec.partial.isNotBlank()) Text(lastWords(rec.partial), color = UiColors.onBg, fontSize = 15.sp, lineHeight = 20.sp)
        }
        is RecordingState.Writing -> Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 6.dp).testTag("chat_writing")) {
            Text(stringResource(R.string.chat_writing), color = UiColors.info, fontSize = 15.sp, lineHeight = 20.sp, fontWeight = FontWeight.SemiBold)
            if (rec.partial.isNotBlank()) Text(lastWords(rec.partial), color = UiColors.onBg, fontSize = 15.sp, lineHeight = 20.sp)
        }
        is RecordingState.Confirm -> Column(
            Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 6.dp)
                .border(1.5.dp, UiColors.info, androidx.compose.foundation.shape.RoundedCornerShape(10.dp))
                .padding(10.dp),
        ) {
            Text(rec.text, color = UiColors.onBg, fontSize = 15.sp, maxLines = 4, overflow = TextOverflow.Ellipsis)
            Row(Modifier.padding(top = 6.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(stringResource(R.string.chat_sending_in, rec.secondsLeft), color = UiColors.info, fontWeight = FontWeight.SemiBold,
                    fontSize = 13.sp, modifier = Modifier.weight(1f))
                OutlinedButton(onClick = actions.onCancelConfirm, modifier = Modifier.heightIn(min = 48.dp), border = BorderStroke(1.5.dp, UiColors.err)) {
                    Text(stringResource(R.string.chat_cancel), color = UiColors.err)
                }
                OutlinedButton(onClick = actions.onEditConfirm, modifier = Modifier.heightIn(min = 48.dp), border = BorderStroke(1.5.dp, UiColors.outline)) {
                    Text(stringResource(R.string.chat_edit), color = UiColors.onBg)
                }
            }
        }
        is RecordingState.Error -> Text(
            rec.msg,
            color = UiColors.err,
            fontSize = 13.sp,
            lineHeight = 18.sp,
            fontWeight = FontWeight.Medium,
            maxLines = 4,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.fillMaxWidth()
                .clickable(onClickLabel = stringResource(R.string.recording_error_dismiss), onClick = actions.onDismissRecordingError)
                .heightIn(min = 48.dp).wrapContentHeight().padding(horizontal = 16.dp, vertical = 6.dp),
        )
    }
}

/** The end of a long text, cut at a word. */
internal fun lastWords(text: String, max: Int = 120): String {
    val t = text.trim()
    return if (t.length <= max) t else "…" + t.takeLast(max).dropWhile { !it.isWhitespace() }.trimStart()
}

/**
 * The screen's state comes back a moment after each key. On a busy phone it is then older than the field; taking it over
 * would delete the letters typed since. This tells such an echo from a text set by dictation or by sending.
 */
internal class TypedText(private var seen: String) {
    private val waiting = ArrayDeque<String>()

    /** The field now holds [text]; false when that is no news. */
    fun report(text: String): Boolean {
        if (text == (waiting.lastOrNull() ?: seen)) return false
        waiting.addLast(text)
        return true
    }

    /** The state now says [text]. True when it did not come from the field. */
    fun setFromOutside(text: String): Boolean {
        if (text == seen) return false
        seen = text
        val echo = waiting.indexOf(text)
        if (echo < 0) waiting.clear() else repeat(echo + 1) { waiting.removeFirst() }
        return echo < 0
    }
}

private tailrec fun Context.activity(): Activity? = when (this) {
    is Activity -> this
    is ContextWrapper -> baseContext.activity()
    else -> null
}

/** Nobody touches the phone while talking; a dark screen would cut the microphone off. */
@Composable
private fun KeepScreenOn(on: Boolean) {
    val view = LocalView.current
    DisposableEffect(view, on) {
        if (on) view.keepScreenOn = true
        onDispose { if (on) view.keepScreenOn = false }
    }
}

/** A press shorter than this is a tap, not a hold. */
private const val TAP_MS = 400L

internal fun isHold(downMs: Long, upMs: Long): Boolean = upMs - downMs >= TAP_MS

/** Tap, talk as long as you like and tap again; or hold while you talk. Only the user ends a recording. A gesture that slides away drops the recording. */
@Composable
private fun MicButton(rec: RecordingState, actions: ComposerActions) {
    val down by rememberUpdatedState(actions.onMicDown)
    val up by rememberUpdatedState(actions.onMicUp)
    val cancel by rememberUpdatedState(actions.onMicCancel)
    val listening = rec is RecordingState.Listening
    val wasListening by rememberUpdatedState(listening)
    val scale = if (listening) {
        val t = rememberInfiniteTransition(label = "mic")
        val s by t.animateFloat(1f, 1.18f, infiniteRepeatable(tween(600), RepeatMode.Reverse), label = "micScale")
        s
    } else {
        1f
    }
    val label = stringResource(if (listening) R.string.chat_mic_stop else R.string.chat_mic)
    Box(
        Modifier
            .size(48.dp)
            .testTag("chat_mic")
            .semantics { contentDescription = label }
            .pointerInput(Unit) {
                awaitEachGesture {
                    val press = awaitFirstDown().also { it.consume() }
                    val second = wasListening
                    if (!second) down()
                    val lift = waitForUpOrCancellation()?.also { it.consume() }
                    // The finger's own times: on a busy phone our clock would take a tap for a hold and end the recording.
                    val held = lift != null && isHold(press.uptimeMillis, lift.uptimeMillis)
                    when {
                        second -> if (lift != null) up()
                        lift == null -> cancel()
                        held -> up()
                        // a tap: keep listening
                    }
                }
            },
        contentAlignment = Alignment.Center,
    ) {
        Box(
            Modifier.size(40.dp).scale(scale).background(if (listening) UiColors.info else UiColors.surfaceVariant, CircleShape)
                .border(1.5.dp, if (listening) UiColors.info else UiColors.outline, CircleShape),
            contentAlignment = Alignment.Center,
        ) {
            Icon(if (listening) Icons.Filled.Stop else Icons.Filled.Mic, null, tint = if (listening) UiColors.bg else UiColors.onBg, modifier = Modifier.size(22.dp))
        }
    }
}

@Preview(widthDp = 360)
@Composable
private fun ComposerConfirmPreview() = UiMainTheme {
    Composer(
        ComposerState(recording = RecordingState.Confirm("check the build and push", 2)),
        PreviewData.noActions,
        FocusRequester(),
    )
}

@Preview(widthDp = 360)
@Composable
private fun ComposerTypingPreview() = UiMainTheme {
    Composer(
        ComposerState(text = "Blue, and push when green"),
        PreviewData.noActions,
        FocusRequester(),
        info = { Text("Model: Opus", color = UiColors.muted, fontSize = 12.sp) },
    )
}

@Preview(widthDp = 360)
@Composable
private fun ComposerRecordingErrorPreview() = UiMainTheme {
    Composer(
        ComposerState(recording = RecordingState.Error("The microphone did not start. Close other apps that record, then try again.")),
        PreviewData.noActions,
        FocusRequester(),
    )
}
