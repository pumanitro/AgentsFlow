package com.peersflow.mobile.ui.main

import androidx.annotation.StringRes
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.CallSplit
import androidx.compose.material.icons.automirrored.outlined.Chat
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.ExperimentalComposeUiApi
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.testTagsAsResourceId
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.peersflow.mobile.wire.ConversationSummary

/** A copy the Mac has not started yet: says whose copy it is and what starts it. */
@Composable
internal fun ForkBanner(originalTitle: String) = Strip(Modifier.testTag("chat_fork_banner"), stringResource(R.string.fork_banner, originalTitle)) {
    Icon(Icons.AutoMirrored.Outlined.CallSplit, null, tint = UiColors.info, modifier = Modifier.size(20.dp))
}

/** "The Mac is on it": shown for the second or so a copy or a new chat takes. */
@Composable
internal fun BusyStrip(@StringRes text: Int) =
    Strip(Modifier.testTag("busy_strip").semantics { liveRegion = LiveRegionMode.Polite }, stringResource(text)) {
        CircularProgressIndicator(color = UiColors.info, strokeWidth = 2.dp, modifier = Modifier.size(20.dp))
    }

@Composable
private fun Strip(modifier: Modifier, text: String, icon: @Composable () -> Unit) {
    Row(
        modifier.fillMaxWidth().background(UiColors.surfaceVariant).heightIn(min = 48.dp).padding(horizontal = 16.dp, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        icon()
        Spacer(Modifier.width(12.dp))
        Text(text, color = UiColors.onBg, fontSize = 15.sp, lineHeight = 20.sp, modifier = Modifier.weight(1f))
    }
}

/** Long press on a chat in the Home list. */
@OptIn(ExperimentalMaterial3Api::class, ExperimentalComposeUiApi::class)
@Composable
internal fun ConvMenuSheet(c: ConversationSummary, onOpen: () -> Unit, onFork: () -> Unit, onDismiss: () -> Unit) {
    ModalBottomSheet(
        onDismissRequest = onDismiss,
        sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
        containerColor = UiColors.surface,
        contentColor = UiColors.onBg,
        // The sheet is its own window: export the row tags there too.
        modifier = Modifier.semantics { testTagsAsResourceId = true },
    ) {
        ConvMenuBody(c, onOpen, onFork)
    }
}

@Composable
private fun ConvMenuBody(c: ConversationSummary, onOpen: () -> Unit, onFork: () -> Unit) {
    Column(Modifier.testTag("conv_menu").verticalScroll(rememberScrollState()).navigationBarsPadding().padding(bottom = 12.dp)) {
        Column(Modifier.fillMaxWidth().padding(start = 20.dp, end = 20.dp, bottom = 12.dp)) {
            Text(c.title.ifBlank { c.id }, color = UiColors.onBg, fontSize = 16.sp, lineHeight = 22.sp, fontWeight = FontWeight.Bold,
                maxLines = 2, overflow = TextOverflow.Ellipsis)
            if (c.peerName.isNotBlank()) {
                Text(c.peerName, color = UiColors.muted, fontSize = 13.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
        }
        MenuRow(R.string.conv_menu_open, null, Icons.AutoMirrored.Outlined.Chat, "conv_menu_open", onOpen)
        MenuRow(R.string.fork_chat, R.string.fork_chat_note, Icons.AutoMirrored.Outlined.CallSplit, "conv_menu_fork", onFork)
    }
}

/** Same row as the agent, model and link sheets: outlined, 8 dp apart. */
@Composable
private fun MenuRow(@StringRes label: Int, @StringRes note: Int?, icon: ImageVector, tag: String, onClick: () -> Unit) {
    val shape = RoundedCornerShape(12.dp)
    Row(
        Modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp, vertical = 4.dp)
            .heightIn(min = 52.dp)
            .clip(shape)
            .border(1.5.dp, UiColors.outline, shape)
            .testTag(tag)
            .clickable(role = Role.Button, onClick = onClick)
            .padding(horizontal = 14.dp, vertical = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(icon, null, tint = UiColors.onBg)
        Spacer(Modifier.width(12.dp))
        Column(Modifier.weight(1f)) {
            Text(stringResource(label), color = UiColors.onBg, fontSize = 16.sp, fontWeight = FontWeight.Medium)
            if (note != null) Text(stringResource(note), color = UiColors.muted, fontSize = 13.sp, lineHeight = 18.sp)
        }
    }
}

private val sampleChat = ConversationSummary(
    id = "c1", peerId = "p1", peerName = "LISA", title = "Plan the trip to Kraków and book the train", state = "idle",
    createdAt = "2026-12-28T09:00:00Z", updatedAt = "2026-12-28T09:00:00Z",
)

@Preview(name = "long press on Home", widthDp = 360)
@Composable
private fun ConvMenuPreview() = UiMainTheme {
    Column(Modifier.background(UiColors.surface).padding(top = 24.dp)) { ConvMenuBody(sampleChat, {}, {}) }
}

@Preview(name = "banner and progress", widthDp = 360)
@Composable
private fun ForkStripsPreview() = UiMainTheme {
    Column(Modifier.background(UiColors.bg), verticalArrangement = Arrangement.spacedBy(16.dp)) {
        ForkBanner(sampleChat.title)
        BusyStrip(R.string.fork_working)
        BusyStrip(R.string.chat_starting_new)
    }
}
