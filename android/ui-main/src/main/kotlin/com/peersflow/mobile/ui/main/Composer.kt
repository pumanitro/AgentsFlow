package com.peersflow.mobile.ui.main

import android.os.SystemClock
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
import androidx.compose.material.icons.filled.Close
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.draw.clip
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.gestures.detectTapGestures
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

/** Callbacks of the bottom bar, grouped so the screen passes one object. */
internal class ComposerActions(
    val onText: (String) -> Unit,
    val onSend: () -> Unit,
    val onMicDown: () -> Unit,
    val onMicUp: () -> Unit,
    val onMicCancel: () -> Unit,
    val onCancelConfirm: () -> Unit,
    val onEditConfirm: () -> Unit,
    val onStop: () -> Unit,
    val onDone: () -> Unit,
    val onReopen: () -> Unit,
    val onAddImages: (List<ComposerImage>) -> Unit = {},
    val onRemoveImage: (String) -> Unit = {},
    val onImageError: (String) -> Unit = {},
    val onDismissRecordingError: () -> Unit = {},
)

/**
 * The bottom bar: one rounded box holding the text (full width) and, under it, the tool row —
 * photo buttons or [leadingTools] on the left, [info] and the mic / send slot on the right.
 */
@Composable
internal fun Composer(
    state: ChatUiState,
    actions: ComposerActions,
    focus: FocusRequester,
    modifier: Modifier = Modifier,
    showPhoto: Boolean = true,
    placeholder: String? = null,
    leadingTools: (@Composable RowScope.() -> Unit)? = null,
    info: (@Composable () -> Unit)? = null,
) {
    // Text set from outside (dictation) puts the cursor at the end; typing keeps it where it is.
    var field by remember { mutableStateOf(TextFieldValue(state.composer, TextRange(state.composer.length))) }
    var seen by remember { mutableStateOf(state.composer) }
    if (seen != state.composer) {
        seen = state.composer
        if (field.text != state.composer) field = TextFieldValue(state.composer, TextRange(state.composer.length))
    }
    val interaction = remember { MutableInteractionSource() }
    val focused by interaction.collectIsFocusedAsState()
    val boxShape = RoundedCornerShape(20.dp)
    Column(modifier.fillMaxWidth().background(UiColors.bg).navigationBarsPadding().imePadding()) {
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
                actions.onText(text)
            }
        }
        AttachmentStrip(state.attachments, actions.onRemoveImage)
        val canSend = state.composer.isNotBlank() || state.attachments.isNotEmpty()
        Column(
            Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 8.dp)
                .background(UiColors.surface, boxShape)
                .border(if (focused) 2.dp else 1.5.dp, if (focused) UiColors.primary else UiColors.outline, boxShape)
                .testTag("chat_composer_box"),
        ) {
            BasicTextField(
                value = field,
                onValueChange = { v -> field = v; if (v.text != state.composer) actions.onText(v.text) },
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
                if (showPhoto) {
                    CameraButton(state.attachments.size, actions)
                    PhotoButton(state.attachments.size, actions)
                }
                // The chips take all the free width (scrolling sideways if ever too wide); without them a spacer does.
                if (leadingTools != null) {
                    Row(Modifier.weight(1f).horizontalScroll(rememberScrollState()).padding(start = 4.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp)) { leadingTools() }
                } else {
                    Spacer(Modifier.weight(1f))
                }
                info?.invoke()
                Spacer(Modifier.width(8.dp))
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
    var pending by remember { mutableStateOf<android.net.Uri?>(null) }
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
        onClick = { pick.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly)) },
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
        is RecordingState.Listening -> Text(
            rec.partial.ifBlank { stringResource(R.string.chat_listening) },
            color = UiColors.info,
            fontStyle = FontStyle.Italic,
            fontSize = 15.sp,
            maxLines = 3,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 6.dp),
        )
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

/** A press shorter than this is a tap, not a hold. */
private const val TAP_MS = 400L

/** Hold and talk, or tap, talk and tap again (a pause ends it too). A gesture that slides away drops the recording. */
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
    val label = stringResource(R.string.chat_mic)
    Box(
        Modifier
            .size(48.dp)
            .testTag("chat_mic")
            .semantics { contentDescription = label }
            .pointerInput(Unit) {
                detectTapGestures(onPress = {
                    if (wasListening) { // the second tap
                        if (tryAwaitRelease()) up()
                        return@detectTapGestures
                    }
                    val since = SystemClock.uptimeMillis()
                    down()
                    when {
                        !tryAwaitRelease() -> cancel()
                        SystemClock.uptimeMillis() - since >= TAP_MS -> up()
                        // a tap: keep listening
                    }
                })
            },
        contentAlignment = Alignment.Center,
    ) {
        Box(
            Modifier.size(40.dp).scale(scale).background(if (listening) UiColors.info else UiColors.surfaceVariant, CircleShape)
                .border(1.5.dp, if (listening) UiColors.info else UiColors.outline, CircleShape),
            contentAlignment = Alignment.Center,
        ) {
            Icon(Icons.Filled.Mic, null, tint = if (listening) UiColors.bg else UiColors.onBg, modifier = Modifier.size(22.dp))
        }
    }
}

@Preview(widthDp = 360)
@Composable
private fun ComposerConfirmPreview() = UiMainTheme {
    Composer(
        PreviewData.chatState.copy(recording = RecordingState.Confirm("check the build and push", 2)),
        PreviewData.noActions,
        FocusRequester(),
    )
}

@Preview(widthDp = 360)
@Composable
private fun ComposerTypingPreview() = UiMainTheme {
    Composer(
        PreviewData.chatState.copy(composer = "Blue, and push when green"),
        PreviewData.noActions,
        FocusRequester(),
        info = { Text("Model: Opus", color = UiColors.muted, fontSize = 12.sp) },
    )
}

@Preview(widthDp = 360)
@Composable
private fun ComposerRecordingErrorPreview() = UiMainTheme {
    Composer(
        PreviewData.chatState.copy(recording = RecordingState.Error("The microphone did not start. Close other apps that record, then try again.")),
        PreviewData.noActions,
        FocusRequester(),
    )
}
