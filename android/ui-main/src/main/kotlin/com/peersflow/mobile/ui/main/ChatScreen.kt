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
import com.peersflow.mobile.wire.ConvStates
import com.peersflow.mobile.wire.DeliveryStage
import com.peersflow.mobile.wire.SendOps
import kotlinx.coroutines.launch
import java.util.Locale
import androidx.compose.material.icons.filled.Stop
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.outlined.Replay
import androidx.compose.foundation.layout.size

@Composable
fun ChatScreen(
    vm: ChatViewModel,
    onBack: () -> Unit,
    onNewChat: (peerId: String?, model: String?) -> Unit = { _, _ -> },
    onOpenChat: (conversationId: String) -> Unit = {},
) {
    val state by vm.state.collectAsStateWithLifecycle()
    LaunchedEffect(state.openChat) {
        state.openChat?.let { vm.consumeOpenChat(); onOpenChat(it) }
    }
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
                onLeave = vm::leave,
                onPickImages = vm::cancelConfirm,
                onAddImages = vm::addImages,
                onRemoveImage = vm::removeImage,
                onImageError = vm::imageError,
                onDismissRecordingError = vm::dismissRecordingError,
            ),
            onStop = vm::stop,
            onDone = vm::done,
            onReopen = vm::reopen,
            onLoadOlder = vm::loadOlder,
            onToggleThinking = vm::toggleThinking,
            onToggleTool = vm::toggleTool,
            onFork = vm::fork,
            onToastDismissed = vm::dismissToast,
            onRetryDelivery = vm::retryDelivery,
            onDeleteDelivery = vm::deleteDelivery,
            onStartNewChat = vm::startNewChat,
            // A chat keeps its agent and model for life: another pick means a new chat, preset to this one.
            onNewChat = { onNewChat(vm.state.value.detail?.summary?.peerId, vm.state.value.detail?.summary?.model) },
            onPickModel = vm::changeModel,
        ),
    )
}

internal class ChatActions(
    val composer: ComposerActions,
    val onStop: () -> Unit,
    val onDone: () -> Unit,
    val onReopen: () -> Unit,
    val onLoadOlder: () -> Unit,
    val onToggleThinking: () -> Unit,
    val onToggleTool: (String) -> Unit,
    val onFork: () -> Unit,
    val onToastDismissed: () -> Unit,
    val onRetryDelivery: (String) -> Unit = {},
    val onDeleteDelivery: (String) -> Unit = {},
    /** A message this stopped chat could not take becomes the first one of a new chat. */
    val onStartNewChat: (String) -> Unit = {},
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
    ShowScreenNotes(snackbar)
    LaunchedEffect(state.toast?.id) {
        val t = state.toast ?: return@LaunchedEffect
        // A reason from the Mac is a full sentence: give it time to be read.
        snackbar.showSnackbar(t.message, duration = if (t.message.length > 40) SnackbarDuration.Long else SnackbarDuration.Short)
        actions.onToastDismissed()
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
                Composer(state.composerState, actions.composer, focus, info = {
                    // Not known yet is not "Default".
                    if (state.detail != null || state.modelOverride != null) {
                        ToolChip(state.modelLabel, "chat_model_chip", onClick = { modelSheet = true }, clickLabel = stringResource(R.string.model_pick))
                    }
                })
            }
        },
    ) { padding ->
        Column(Modifier.padding(padding).fillMaxSize()) {
            // The banner says what to do next; once a first message is on its way the message says the rest.
            if (state.detail?.summary?.pendingFork == true && state.deliveries.all { it.stage == DeliveryStage.FAILED }) {
                ForkBanner(state.originalTitle.orEmpty())
            }
            when (state.notice) {
                ChatNotice.COPYING -> BusyStrip(R.string.fork_working)
                ChatNotice.STARTING_CHAT -> BusyStrip(R.string.chat_starting_new)
                null -> Unit
            }
            MessageList(state, actions, Modifier.weight(1f))
        }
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
                    when (what) { "done" -> actions.onDone(); "reopen" -> actions.onReopen(); else -> actions.onStop() }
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
                            stringResource(stateWordRes(state.state, state.pinned, s?.pendingFork == true)), color = stateWordColor(state.state, state.pinned),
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
            if (state.detail != null) when (state.topAction) {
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
                        text = { Text(stringResource(R.string.fork_chat), color = UiColors.onBg) },
                        onClick = { menu = false; actions.onFork() },
                        modifier = row.testTag("chat_menu_fork"),
                    )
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
    // Fewer than the messages: runs of machine messages share a row, markup-only ones have none.
    val drawn = ChatItemsCache.of(visible)
    val list = rememberLazyListState()
    val scope = rememberCoroutineScope()
    val starting = drawn.isEmpty() && state.state == ConvStates.STARTING
    // The first message's own bubble already says that the agent is starting: not twice.
    val rows = ChatRows(older = state.hasOlder, note = drawn.isEmpty() && state.deliveries.isEmpty() && (starting || state.emptyKnown),
        transcript = drawn.size, deliveries = state.deliveries.size)
    // follow = the user is parked at the bottom; only a finished user scroll changes it
    var follow by remember { mutableStateOf(true) }
    var unseen by remember { mutableStateOf(false) }
    var lastId by remember { mutableStateOf<String?>(null) }
    var knownSends by remember { mutableStateOf(emptySet<String>()) }
    // The first row's message when "Load earlier" was tapped: reading goes on from there.
    var readingFrom by remember { mutableStateOf<String?>(null) }

    LaunchedEffect(list.isScrollInProgress) {
        if (!list.isScrollInProgress) {
            val info = list.layoutInfo
            follow = atBottom(info.visibleItemsInfo.lastOrNull()?.index ?: -1, info.totalItemsCount)
            if (follow) unseen = false
        }
    }
    val newest = newestId(drawn)
    LaunchedEffect(newest) {
        if (newest == null || newest == lastId) return@LaunchedEffect
        val first = lastId == null
        lastId = newest
        if (first || follow) list.scrollToItem(rows.end) else unseen = true
    }
    LaunchedEffect(state.deliveries.map { it.clientId to it.stage }) {
        val ids = state.deliveries.map { it.clientId }.toSet()
        val added = !knownSends.containsAll(ids)
        knownSends = ids
        // A new send always shows; a change of its status only follows a reader who is at the bottom.
        if (added || (follow && ids.isNotEmpty())) {
            follow = true
            unseen = false
            list.scrollToItem(rows.end)
        }
    }
    LaunchedEffect(drawn.firstOrNull()?.key) {
        val row = readingFrom?.let { rowOf(drawn, it) } ?: -1
        readingFrom = null
        if (row > 0) list.scrollToItem(rows.firstTranscript + row)
    }

    Box(modifier.fillMaxSize()) {
        LazyColumn(state = list, modifier = Modifier.fillMaxSize().testTag("chat_messages")) {
            if (rows.older) {
                item(key = "older") {
                    Box(Modifier.fillMaxWidth().padding(8.dp), contentAlignment = Alignment.Center) {
                        if (state.loadingOlder) {
                            CircularProgressIndicator(color = UiColors.primary, modifier = Modifier.padding(8.dp))
                        } else {
                            OutlinedButton(onClick = { readingFrom = drawn.firstOrNull()?.newestId(); actions.onLoadOlder() }, modifier = Modifier.heightIn(min = 48.dp)) {
                                Text(stringResource(R.string.chat_load_earlier), color = UiColors.onBg)
                            }
                        }
                    }
                }
            }
            if (rows.note) {
                item(key = "empty") {
                    if (starting) StartingLine(state.detail?.summary?.peerName.orEmpty()) else {
                        Text(stringResource(R.string.chat_empty), color = UiColors.muted, textAlign = TextAlign.Center,
                            modifier = Modifier.fillMaxWidth().padding(32.dp))
                    }
                }
            }
            transcriptItems(visible, state.expandedTools, actions.onToggleTool)
            items(state.deliveries, key = { "delivery_" + it.clientId }) { d ->
                DeliveryBubble(d, state.detail?.summary?.peerName.orEmpty(), onRetry = { actions.onRetryDelivery(d.clientId) },
                    onDelete = { actions.onDeleteDelivery(d.clientId) }, onStartNewChat = { actions.onStartNewChat(d.clientId) })
            }
            item(key = "end") { Spacer(Modifier.height(8.dp)) }
        }
        if (unseen) {
            Button(
                onClick = {
                    unseen = false
                    follow = true
                    scope.launch { list.scrollToItem(rows.end) }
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
                recording = RecordingState.Listening("check the bu")).composerState,
            PreviewData.noActions,
            FocusRequester(),
        )
    }
}


/** An empty chat whose agent the Mac is still starting. */
@Composable
private fun StartingLine(agentName: String) {
    Row(
        Modifier.fillMaxWidth().testTag("chat_starting").padding(horizontal = 24.dp, vertical = 32.dp),
        horizontalArrangement = Arrangement.Center, verticalAlignment = Alignment.CenterVertically,
    ) {
        CircularProgressIndicator(color = UiColors.info, strokeWidth = 2.dp, modifier = Modifier.size(20.dp))
        Spacer(Modifier.width(12.dp))
        Text(stringResource(R.string.chat_starting, agentName.ifBlank { stringResource(R.string.delivery_agent_unknown) }),
            color = UiColors.onBg, fontSize = 15.sp, modifier = Modifier.weight(1f, fill = false))
    }
}

/** The rows of the chat list, top to bottom: older button, note of an empty chat, transcript, deliveries, end spacer. */
internal data class ChatRows(val older: Boolean, val note: Boolean, val transcript: Int, val deliveries: Int) {
    val firstTranscript: Int get() = (if (older) 1 else 0) + (if (note) 1 else 0)
    /** Index of the end spacer, the last row drawn. */
    val end: Int get() = firstTranscript + transcript + deliveries
}

internal fun atBottom(lastVisibleIndex: Int, totalRows: Int): Boolean = lastVisibleIndex >= totalRows - 1

/** Id of the newest message a row shows: it changes when a machine message joins the run, though the row stays. */
private fun ChatItem.newestId(): String = when (this) {
    is ChatItem.Message -> entry.id
    is ChatItem.MachineGroup -> lines.last().id
}

internal fun newestId(items: List<ChatItem>): String? = items.lastOrNull()?.newestId()

/** Index of the row that shows message [id], alone or inside a folded run; -1 when none does. */
internal fun rowOf(items: List<ChatItem>, id: String): Int = items.indexOfFirst { item ->
    when (item) {
        is ChatItem.Message -> item.entry.id == id
        is ChatItem.MachineGroup -> item.lines.any { it.id == id }
    }
}

private fun newChatSample(stage: DeliveryStage) = ChatUiState(
    detail = PreviewData.idleChatState.detail!!.let { d ->
        d.copy(summary = d.summary.copy(peerName = "LISA", title = "Say hello from the phone", state = ConvStates.STARTING), job = null)
    },
    deliveries = listOf(sampleDelivery(stage, SendOps.SPAWN, starting = true)),
)

@Preview(name = "empty chat while the agent starts", widthDp = 360, heightDp = 640)
@Composable
private fun ChatStartingPreview() = UiMainTheme {
    ChatContent(newChatSample(DeliveryStage.RECEIVED), {}, PreviewData.noChatActions)
}

@Preview(name = "copy not started", widthDp = 360, heightDp = 640)
@Composable
private fun ChatForkBannerPreview() = UiMainTheme {
    ChatContent(
        PreviewData.idleChatState.let { st ->
            st.copy(originalTitle = "Android home screen",
                detail = st.detail!!.copy(summary = st.detail.summary.copy(title = "V2 · Android home screen", pendingFork = true)))
        },
        {}, PreviewData.noChatActions,
    )
}

@Preview(name = "chat that does not run any more, large text", widthDp = 360, heightDp = 640, fontScale = 1.3f)
@Composable
private fun ChatNotRunningPreview() = UiMainTheme {
    ChatContent(
        PreviewData.idleChatState.copy(notice = ChatNotice.COPYING,
            deliveries = listOf(sampleDelivery(DeliveryStage.FAILED, error = "The chat is not running", notRunning = true))),
        {}, PreviewData.noChatActions,
    )
}
