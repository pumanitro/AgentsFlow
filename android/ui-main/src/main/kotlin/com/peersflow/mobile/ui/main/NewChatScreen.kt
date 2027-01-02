package com.peersflow.mobile.ui.main

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.Scaffold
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
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.peersflow.mobile.wire.ConnectionState
import com.peersflow.mobile.wire.DeliveryStage
import com.peersflow.mobile.wire.SendOps

/** "New chat" screen: pick the agent and model, then type the first message. */
@Composable
fun NewChatScreen(vm: NewChatViewModel, onBack: () -> Unit, onOpenChat: (String) -> Unit) {
    val state by vm.state.collectAsStateWithLifecycle()
    LaunchedEffect(state.exit) {
        when (val e = state.exit) {
            is NewChatExit.OpenChat -> { vm.consumeExit(); onOpenChat(e.conversationId) }
            is NewChatExit.Back -> { vm.consumeExit(); ScreenNote.leave(e.message); onBack() }
            null -> Unit
        }
    }
    NewChatContent(
        state, onBack,
        NewChatActions(
            onText = vm::setText, onSend = vm::send, onLeave = vm::leave, onAddImages = vm::addImages, onRemoveImage = vm::removeImage,
            onImageError = vm::imageError, onMicDown = vm::startListening, onMicUp = vm::stopListening,
            onMicCancel = vm::cancelListening, onPickAgent = vm::pickAgent, onPickModel = vm::pickModel,
            onToastDismissed = vm::dismissToast, onRetry = vm::retry, onDelete = vm::deleteDelivery,
            onDismissRecordingError = vm::dismissRecordingError,
        ),
    )
}

internal class NewChatActions(
    val onText: (String) -> Unit = {},
    val onSend: () -> Unit = {},
    val onLeave: () -> Unit = {},
    val onAddImages: (List<ComposerImage>) -> Unit = {},
    val onRemoveImage: (String) -> Unit = {},
    val onImageError: (String) -> Unit = {},
    val onMicDown: () -> Unit = {},
    val onMicUp: () -> Unit = {},
    val onMicCancel: () -> Unit = {},
    val onPickAgent: (String) -> Unit = {},
    val onPickModel: (String) -> Unit = {},
    val onToastDismissed: () -> Unit = {},
    val onRetry: () -> Unit = {},
    val onDelete: () -> Unit = {},
    val onDismissRecordingError: () -> Unit = {},
)

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun NewChatContent(state: NewChatUiState, onBack: () -> Unit, actions: NewChatActions) {
    val snackbar = remember { SnackbarHostState() }
    val focus = remember { FocusRequester() }
    var sheet by remember { mutableStateOf<ToolSheet?>(null) }
    LaunchedEffect(state.toast?.id) {
        val t = state.toast ?: return@LaunchedEffect
        snackbar.showSnackbar(t.message)
        actions.onToastDismissed()
    }
    when (sheet) {
        ToolSheet.MODEL -> ModelSheet(state.models, state.model, stringResource(R.string.model_sheet_note_draft),
            onPick = { id -> sheet = null; actions.onPickModel(id) }, onDismiss = { sheet = null })
        ToolSheet.AGENT -> AgentSheet(state.peers, state.peerId, null,
            onPick = { id -> sheet = null; actions.onPickAgent(id) }, onDismiss = { sheet = null })
        null -> Unit
    }

    val composerState = ComposerState(state.text, state.attachments, state.recording, greyed = state.connection != ConnectionState.ONLINE, skills = state.skills)
    val composerActions = ComposerActions(
        onText = actions.onText, onSend = actions.onSend, onMicDown = actions.onMicDown, onMicUp = actions.onMicUp,
        onMicCancel = actions.onMicCancel, onCancelConfirm = {}, onEditConfirm = {},   // dictation goes into the text here, there is no countdown
        onLeave = actions.onLeave, onPickImages = {}, onAddImages = actions.onAddImages, onRemoveImage = actions.onRemoveImage, onImageError = actions.onImageError,
        onDismissRecordingError = actions.onDismissRecordingError,
    )

    Scaffold(
        modifier = Modifier.testTag("newchat_screen"),
        containerColor = UiColors.bg,
        snackbarHost = { SnackbarHost(snackbar) },
        topBar = {
            Column {
                TopAppBar(
                    colors = TopAppBarDefaults.topAppBarColors(containerColor = UiColors.bg, titleContentColor = UiColors.onBg),
                    navigationIcon = {
                        IconButton(onClick = onBack) {
                            Icon(Icons.AutoMirrored.Filled.ArrowBack, stringResource(R.string.chat_back), tint = UiColors.onBg)
                        }
                    },
                    title = { Text(stringResource(R.string.newchat_title), fontWeight = FontWeight.SemiBold, maxLines = 1) },
                )
                HorizontalDivider(color = UiColors.outline, thickness = 1.dp)
            }
        },
        bottomBar = {
            // While the first message is on its way there is nothing to type here: its chat opens in a moment.
            if (!state.sending) Column {
                HorizontalDivider(color = UiColors.outline, thickness = 1.5.dp)
                Composer(
                    composerState, composerActions, focus,
                    placeholder = stringResource(R.string.newchat_placeholder),
                    // Who gets it goes above the text, as in a mail; the tools below are those of every chat.
                    header = {
                        ToolChip(
                            stringResource(R.string.newchat_agent_chip, state.agentName.ifBlank { "—" }), "newchat_agent_chip",
                            onClick = { sheet = ToolSheet.AGENT },
                            modifier = Modifier.padding(start = 12.dp, end = 12.dp, top = 4.dp),
                            clickLabel = stringResource(R.string.agent_pick),
                        )
                    },
                    info = {
                        ToolChip(state.modelLabel, "chat_model_chip", onClick = { sheet = ToolSheet.MODEL },
                            clickLabel = stringResource(R.string.model_pick))
                    },
                )
            }
        },
    ) { padding ->
        Box(Modifier.fillMaxSize().padding(padding)) {
            val d = state.delivery
            if (d != null) {
                Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).testTag("newchat_progress").padding(vertical = 16.dp)) {
                    DeliveryBubble(d, state.peers.firstOrNull { it.id == d.peerId }?.name.orEmpty(), actions.onRetry, actions.onDelete, screenTag = "newchat")
                }
            } else Text(
                if (state.peers.isEmpty()) stringResource(R.string.newchat_no_agents) else stringResource(R.string.newchat_hint),
                color = UiColors.onBg, fontSize = 15.sp, modifier = Modifier.fillMaxWidth().padding(24.dp),
            )
        }
    }
}

@Preview(widthDp = 360, heightDp = 640)
@Composable
private fun NewChatPreview() = UiMainTheme {
    Box(Modifier.background(UiColors.bg)) {
        NewChatContent(
            NewChatUiState(peers = PreviewData.peers, peerId = "p1", model = "opus", text = ""),
            {}, NewChatActions(),
        )
    }
}

private val draftSample = NewChatUiState(peers = PreviewData.peers, peerId = "p1", model = "opus")

@Preview(name = "the Mac is starting the agent", widthDp = 360, heightDp = 640)
@Composable
private fun NewChatStartingPreview() = UiMainTheme {
    NewChatContent(draftSample.copy(sending = true, delivery = sampleDelivery(DeliveryStage.RECEIVED, SendOps.SPAWN)), {}, NewChatActions())
}

@Preview(name = "the start failed", widthDp = 360, heightDp = 640)
@Composable
private fun NewChatFailedPreview() = UiMainTheme {
    NewChatContent(
        draftSample.copy(
            text = "Say hello from the phone",
            delivery = sampleDelivery(DeliveryStage.FAILED, SendOps.SPAWN, error = "Directory does not exist: /Users/me/projects/old-website"),
        ),
        {}, NewChatActions(),
    )
}
