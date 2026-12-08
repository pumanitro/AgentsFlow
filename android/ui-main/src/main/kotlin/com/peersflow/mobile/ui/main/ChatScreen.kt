package com.peersflow.mobile.ui.main

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.ui.ExperimentalComposeUiApi
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.testTagsAsResourceId
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.MoreVert
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Checkbox
import androidx.compose.material3.CheckboxDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarDuration
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.SnackbarResult
import androidx.compose.material3.Text
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import kotlinx.coroutines.launch
import java.util.Locale
import androidx.compose.material.icons.filled.Stop
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.outlined.Replay
import androidx.compose.ui.draw.alpha
import androidx.compose.foundation.layout.size

@Composable
fun ChatScreen(vm: ChatViewModel, onBack: () -> Unit, onNewChat: (peerId: String?, model: String?) -> Unit = { _, _ -> }) {
    val state by vm.state.collectAsStateWithLifecycle()
    ChatContent(
        state = state,
        onBack = onBack,
        actions = ChatActions(
            composer = ComposerActions(
                onText = vm::setComposer,
                onSend = vm::send,
                onMicDown = vm::startListening,
                onMicUp = vm::stopListening,
                onMicCancel = vm::cancelListening,
                onCancelConfirm = vm::cancelConfirm,
                onEditConfirm = vm::editConfirm,
                onStop = vm::stop,
                onDone = vm::done,
                onReopen = vm::reopen,
                onAddImages = vm::addImages,
                onRemoveImage = vm::removeImage,
                onImageError = vm::imageError,
            ),
            onLoadOlder = vm::loadOlder,
            onToggleThinking = vm::toggleThinking,
            onToggleTool = vm::toggleTool,
            onToastAction = vm::onToastAction,
            onToastDismissed = vm::dismissToast,
            onRetryPending = vm::retryPending,
            onDeletePending = vm::deletePending,
            // A chat keeps its agent and model for life: another pick means a new chat, preset to this one.
            onNewChat = { onNewChat(vm.state.value.detail?.summary?.peerId, vm.state.value.detail?.summary?.model) },
            onPickModel = vm::changeModel,
        ),
    )
}

internal class ChatActions(
    val composer: ComposerActions,
    val onLoadOlder: () -> Unit,
    val onToggleThinking: () -> Unit,
    val onToggleTool: (String) -> Unit,
    val onToastAction: () -> Unit,
    val onToastDismissed: () -> Unit,
    val onRetryPending: (String) -> Unit = {},
    val onDeletePending: (String) -> Unit = {},
    /** Menu "New chat with <agent>": opens New chat preset to this chat's agent and model. */
    val onNewChat: () -> Unit = {},
    /** Model chip pick: switch this chat's model ("" = Default). */
    val onPickModel: (String) -> Unit = {},
)

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun ChatContent(state: ChatUiState, onBack: () -> Unit, actions: ChatActions) {
    val snackbar = remember { SnackbarHostState() }
    val focus = remember { FocusRequester() }
    var modelSheet by remember { mutableStateOf(false) }
    if (modelSheet) {
        ModelSheet(state.models, state.modelId, stringResource(R.string.model_sheet_note_chat),
            onPick = { id -> modelSheet = false; actions.onPickModel(id) }, onDismiss = { modelSheet = false })
    }
    LaunchedEffect(state.toast?.id) {
        val t = state.toast ?: return@LaunchedEffect
        val r = snackbar.showSnackbar(
            t.message,
            actionLabel = t.actionLabel,
            duration = if (t.actionLabel != null) SnackbarDuration.Long else SnackbarDuration.Short,
        )
        if (r == SnackbarResult.ActionPerformed) actions.onToastAction() else actions.onToastDismissed()
    }

    Scaffold(
        containerColor = UiColors.bg,
        topBar = {
            Column {
                ChatTopBar(state, onBack, actions)
                HorizontalDivider(color = UiColors.outline, thickness = 1.dp)
            }
        },
        snackbarHost = { SnackbarHost(snackbar) },
        bottomBar = {
            Column {
                HorizontalDivider(color = UiColors.outline, thickness = 1.dp)
                Composer(state, actions.composer, focus, info = {
                    ToolChip(state.modelLabel, "chat_model_chip", onClick = { modelSheet = true },
                        clickLabel = stringResource(R.string.model_pick))
                })
            }
        },
    ) { padding ->
        MessageList(state, actions, Modifier.padding(padding))
    }
}

@OptIn(ExperimentalMaterial3Api::class, ExperimentalComposeUiApi::class)
@Composable
private fun ChatTopBar(state: ChatUiState, onBack: () -> Unit, actions: ChatActions) {
    var menu by remember { mutableStateOf(false) }
    var confirm by remember { mutableStateOf<String?>(null) }   // "done" | "reopen" | "stop" — every one asks first
    confirm?.let { what ->
        androidx.compose.material3.AlertDialog(
            onDismissRequest = { confirm = null },
            containerColor = UiColors.surface,
            title = { Text(when (what) { "done" -> "Mark this chat done?"; "reopen" -> "Reopen this chat?"; else -> "Stop this chat?" }, color = UiColors.onBg) },
            text = { Text(when (what) { "done" -> "It moves to History on the Mac and the phone."; "reopen" -> "It goes back to the pinned list."; else -> "The agent stops working on it now." }, color = UiColors.muted) },
            confirmButton = {
                androidx.compose.material3.TextButton(onClick = {
                    when (what) { "done" -> actions.composer.onDone(); "reopen" -> actions.composer.onReopen(); else -> actions.composer.onStop() }
                    confirm = null
                }) { Text(when (what) { "done" -> "Mark done"; "reopen" -> "Reopen"; else -> "Stop" }, color = if (what == "stop") UiColors.err else UiColors.primary, fontWeight = FontWeight.Bold) }
            },
            dismissButton = { androidx.compose.material3.TextButton(onClick = { confirm = null }) { Text("Cancel", color = UiColors.onBg) } },
        )
    }
    val s = state.detail?.summary
    val agent = s?.peerName.orEmpty()
    // Two lines need ~40 sp plus padding; large font scales grow the bar instead of clipping the dot.
    val barHeight = maxOf(64.dp, with(LocalDensity.current) { 40.sp.toDp() } + 20.dp)
    TopAppBar(
        expandedHeight = barHeight,
        colors = TopAppBarDefaults.topAppBarColors(containerColor = UiColors.bg, titleContentColor = UiColors.onBg),
        navigationIcon = {
            IconButton(onClick = onBack) {
                Icon(Icons.AutoMirrored.Filled.ArrowBack, stringResource(R.string.chat_back), tint = UiColors.onBg)
            }
        },
        title = {
            Column {
                // Facts, not choices: dot · agent · state word. The agent is plain text — it never changes.
                if (agent.isNotBlank()) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        val dot = dotStyle(state.state, state.pinned)
                        StatusDot(dot.color, dot.pulse, Modifier.testTag("chat_state_dot"), size = 8.dp)
                        Spacer(Modifier.width(6.dp))
                        Text(
                            agent, color = UiColors.onBg, fontSize = 13.sp, lineHeight = 18.sp, fontWeight = FontWeight.Bold,
                            maxLines = 1, overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.weight(1f, fill = false).testTag("chat_agent"),
                        )
                        Text(" · ", color = UiColors.muted, fontSize = 12.sp, lineHeight = 18.sp)
                        Text(
                            stringResource(stateWordRes(state.state, state.pinned)), color = stateWordColor(state.state, state.pinned),
                            fontSize = 12.sp, lineHeight = 18.sp, fontWeight = FontWeight.Medium, maxLines = 1, softWrap = false,
                            modifier = Modifier.testTag("chat_state"),
                        )
                    }
                }
                Text(
                    s?.title ?: "", fontSize = 16.sp, lineHeight = 22.sp, fontWeight = FontWeight.SemiBold, maxLines = 1,
                    overflow = TextOverflow.Ellipsis, modifier = Modifier.testTag("chat_title"),
                )
            }
        },
        actions = {
            when (state.topAction) {
                TopAction.STOP -> IconButton(onClick = { confirm = "stop" }, modifier = Modifier.testTag("chat_stop")) {
                    Icon(Icons.Filled.Stop, stringResource(R.string.chat_stop), tint = UiColors.err)
                }
                TopAction.DONE -> IconButton(onClick = { confirm = "done" }, modifier = Modifier.testTag("chat_done")) {
                    Icon(Icons.Filled.Check, stringResource(R.string.chat_mark_done), tint = UiColors.ok)
                }
                TopAction.REOPEN -> IconButton(onClick = { confirm = "reopen" }, modifier = Modifier.testTag("chat_done")) {
                    Icon(Icons.Outlined.Replay, stringResource(R.string.chat_reopen), tint = UiColors.onBg)
                }
            }
            Box {
                IconButton(onClick = { menu = true }, modifier = Modifier.testTag("chat_more")) {
                    Icon(Icons.Filled.MoreVert, stringResource(R.string.chat_more), tint = UiColors.onBg)
                }
                DropdownMenu(
                    expanded = menu, onDismissRequest = { menu = false },
                    containerColor = UiColors.surface, border = BorderStroke(1.5.dp, UiColors.outline),
                    // The menu is its own window: export the row tags there too.
                    modifier = Modifier.semantics { testTagsAsResourceId = true },
                ) {
                    val row = Modifier.heightIn(min = 48.dp)
                    DropdownMenuItem(
                        text = { Text(stringResource(R.string.chat_show_thinking), color = UiColors.onBg) },
                        trailingIcon = {
                            Checkbox(state.showThinking, onCheckedChange = null,
                                colors = CheckboxDefaults.colors(checkedColor = UiColors.primary, uncheckedColor = UiColors.outline))
                        },
                        onClick = { actions.onToggleThinking(); menu = false },
                        modifier = row.testTag("chat_menu_thinking"),
                    )
                    if (agent.isNotBlank()) {
                        DropdownMenuItem(
                            text = { Text(stringResource(R.string.chat_new_with, agent), color = UiColors.onBg) },
                            onClick = { menu = false; actions.onNewChat() },
                            modifier = row.testTag("chat_menu_new_chat"),
                        )
                    }
                    DropdownMenuItem(
                        text = { Text(stringResource(if (state.pinned) R.string.chat_mark_done else R.string.chat_reopen), color = UiColors.onBg) },
                        onClick = { confirm = if (state.pinned) "done" else "reopen"; menu = false },
                        modifier = row.testTag("chat_menu_done"),
                    )
                    if (state.isLive) {
                        DropdownMenuItem(
                            text = { Text(stringResource(R.string.chat_stop), color = UiColors.err) },
                            onClick = { confirm = "stop"; menu = false },
                            modifier = row.testTag("chat_menu_stop"),
                        )
                    }
                }
            }
        },
    )
}

@Composable
private fun MessageList(state: ChatUiState, actions: ChatActions, modifier: Modifier) {
    val visible = state.visibleMessages
    val list = rememberLazyListState()
    val scope = rememberCoroutineScope()
    val hasHeader = state.hasOlder
    val total = visible.size + if (hasHeader) 1 else 0
    // follow = the user is parked at the bottom; only a finished user scroll changes it
    var follow by remember { mutableStateOf(true) }
    var unseen by remember { mutableStateOf(false) }
    var lastId by remember { mutableStateOf<String?>(null) }

    LaunchedEffect(list.isScrollInProgress) {
        if (!list.isScrollInProgress) {
            val info = list.layoutInfo
            val lastVisible = info.visibleItemsInfo.lastOrNull()?.index ?: -1
            follow = info.totalItemsCount == 0 || lastVisible >= info.totalItemsCount - 1
            if (follow) unseen = false
        }
    }
    LaunchedEffect(visible.lastOrNull()?.id) {
        val newest = visible.lastOrNull()?.id ?: return@LaunchedEffect
        if (newest == lastId) return@LaunchedEffect
        val first = lastId == null
        lastId = newest
        if (first || follow) list.scrollToItem(total) else unseen = true
    }
    LaunchedEffect(state.pending.size) { if (state.pending.isNotEmpty()) list.animateScrollToItem(total + state.pending.size) }

    Box(modifier.fillMaxSize()) {
        LazyColumn(state = list, modifier = Modifier.fillMaxSize().testTag("chat_messages")) {
            if (hasHeader) {
                item(key = "older") {
                    Box(Modifier.fillMaxWidth().padding(8.dp), contentAlignment = Alignment.Center) {
                        if (state.loadingOlder) {
                            CircularProgressIndicator(color = UiColors.primary, modifier = Modifier.padding(8.dp))
                        } else {
                            OutlinedButton(onClick = actions.onLoadOlder, modifier = Modifier.heightIn(min = 48.dp)) {
                                Text(stringResource(R.string.chat_load_earlier), color = UiColors.onBg)
                            }
                        }
                    }
                }
            }
            if (visible.isEmpty()) {
                item(key = "empty") {
                    Text(stringResource(R.string.chat_empty), color = UiColors.muted, textAlign = TextAlign.Center,
                        modifier = Modifier.fillMaxWidth().padding(32.dp))
                }
            }
            items(visible, key = { it.id }) { e ->
                MessageRow(e, toolExpanded = e.id in state.expandedTools, onToggleTool = { actions.onToggleTool(e.id) })
            }
            items(state.pending, key = { "pending_" + it.id }) { p ->
                PendingBubble(p, onRetry = { actions.onRetryPending(p.id) }, onDelete = { actions.onDeletePending(p.id) })
            }
            item(key = "end") { Spacer(Modifier.height(8.dp)) }
        }
        if (unseen) {
            Button(
                onClick = {
                    unseen = false
                    follow = true
                    scope.launch { list.animateScrollToItem((total).coerceAtLeast(0)) }
                },
                colors = ButtonDefaults.buttonColors(containerColor = UiColors.info, contentColor = UiColors.bg),
                modifier = Modifier.align(Alignment.BottomCenter).padding(bottom = 12.dp).heightIn(min = 48.dp),
            ) { Text(stringResource(R.string.chat_new_messages), fontWeight = FontWeight.SemiBold) }
        }
    }
}

@Preview(widthDp = 360, heightDp = 760)
@Composable
private fun ChatPreview() = UiMainTheme {
    Box(Modifier.background(UiColors.bg)) {
        ChatContent(PreviewData.chatState, {}, PreviewData.noChatActions)
    }
}

@Preview(widthDp = 360, heightDp = 760)
@Composable
private fun ChatIdlePreview() = UiMainTheme {
    Box(Modifier.background(UiColors.bg)) {
        ChatContent(PreviewData.idleChatState, {}, PreviewData.noChatActions)
    }
}

@Preview(widthDp = 360, heightDp = 300)
@Composable
private fun ChatOfflinePreview() = UiMainTheme {
    Column(Modifier.background(UiColors.bg), verticalArrangement = Arrangement.Bottom) {
        Composer(
            PreviewData.chatState.copy(connection = com.peersflow.mobile.wire.ConnectionState.MAC_OFF,
                recording = RecordingState.Listening("check the bu")),
            PreviewData.noActions,
            FocusRequester(),
        )
    }
}


/** A message just sent from the phone: right-aligned like the user's bubbles, with its delivery status underneath. */
@Composable
private fun PendingBubble(p: PendingMsg, onRetry: () -> Unit, onDelete: () -> Unit) {
    Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 4.dp), horizontalAlignment = Alignment.End) {
        Text(
            listOfNotNull(p.images.size.takeIf { it > 0 }?.let { if (it == 1) "📷 1 photo" else "📷 $it photos" }, p.text.ifBlank { null })
                .joinToString("\n"), color = UiColors.onBg, fontSize = 15.sp,
            modifier = Modifier.background(UiColors.surfaceVariant, androidx.compose.foundation.shape.RoundedCornerShape(14.dp))
                .padding(horizontal = 14.dp, vertical = 10.dp).alpha(if (p.status == PendingMsg.Status.SENDING) 0.7f else 1f),
        )
        Row(Modifier.padding(top = 4.dp), verticalAlignment = Alignment.CenterVertically) {
            when (p.status) {
                PendingMsg.Status.SENDING -> {
                    CircularProgressIndicator(color = UiColors.muted, strokeWidth = 2.dp, modifier = Modifier.size(12.dp))
                    Spacer(Modifier.width(6.dp)); Text("Sending…", color = UiColors.muted, fontSize = 12.sp)
                }
                PendingMsg.Status.SENT -> Text("✓ Sent — waiting for the reply", color = UiColors.ok, fontSize = 12.sp)
                PendingMsg.Status.QUEUED -> {
                    Text("⏳ Mac offline — sends when it is back", color = UiColors.warn, fontSize = 12.sp)
                }
                PendingMsg.Status.FAILED -> {
                    Text("✕ Not sent" + (p.error?.let { ": $it" } ?: ""), color = UiColors.err, fontSize = 12.sp, maxLines = 2, modifier = Modifier.weight(1f, fill = false))
                    androidx.compose.material3.TextButton(onClick = onRetry) { Text("Retry", color = UiColors.primary) }
                    androidx.compose.material3.TextButton(onClick = onDelete) { Text("Delete", color = UiColors.err) }
                }
            }
        }
    }
}
