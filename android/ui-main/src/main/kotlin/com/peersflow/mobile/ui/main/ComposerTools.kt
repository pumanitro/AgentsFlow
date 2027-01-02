package com.peersflow.mobile.ui.main

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.ArrowDropDown
import androidx.compose.material.icons.filled.Check
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.Text
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.ExperimentalComposeUiApi
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.testTagsAsResourceId
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.peersflow.mobile.wire.ModelOption
import com.peersflow.mobile.wire.PeerSummary

/** Which bottom sheet is open over a chat or the new-chat draft. */
internal enum class ToolSheet { MODEL, AGENT }

/** Test-tag suffix of a model id: "" is "default". */
internal fun modelTagId(id: String): String = id.ifEmpty { "default" }

private val chipShape = RoundedCornerShape(50)

/** A 36 dp pill inside a 48 dp touch area, same look as the Hi LISA overlay chips; opens a picker sheet. */
@Composable
internal fun ToolChip(text: String, tag: String, onClick: () -> Unit, modifier: Modifier = Modifier, clickLabel: String? = null) {
    Box(modifier.heightIn(min = 48.dp).testTag(tag).clickable(onClickLabel = clickLabel, onClick = onClick), contentAlignment = Alignment.Center) {
        Row(
            Modifier
                .heightIn(min = 36.dp)
                .background(UiColors.surfaceVariant, chipShape)
                .border(1.5.dp, UiColors.outline, chipShape)
                .padding(start = 12.dp, end = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(text, color = UiColors.onBg, fontSize = 14.sp, fontWeight = FontWeight.Bold, maxLines = 1,
                overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f, fill = false).widthIn(max = 160.dp))
            Icon(Icons.Filled.ArrowDropDown, null, tint = UiColors.onBg, modifier = Modifier.size(18.dp))
        }
    }
}

/** A row of a picker sheet; the selected one gets a bright border, a filled background and a check mark. */
@Composable
private fun PickRow(title: String, subtitle: String?, selected: Boolean, tag: String, onClick: () -> Unit, mono: Boolean = false) {
    val shape = RoundedCornerShape(12.dp)
    Row(
        Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 4.dp).heightIn(min = 52.dp)
            .background(if (selected) UiColors.surfaceVariant else Color.Transparent, shape)
            .border(if (selected) 2.dp else 1.5.dp, if (selected) UiColors.primary else UiColors.outline, shape)
            .testTag(tag).clickable(onClick = onClick).padding(horizontal = 14.dp, vertical = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Column(Modifier.weight(1f)) {
            Text(title, color = UiColors.onBg, fontSize = 16.sp, fontWeight = if (selected) FontWeight.Bold else FontWeight.Medium,
                fontFamily = if (mono) FontFamily.Monospace else FontFamily.Default, maxLines = 1, overflow = TextOverflow.Ellipsis)
            if (!subtitle.isNullOrBlank()) {
                Text(subtitle, color = UiColors.muted, fontSize = 13.sp, maxLines = 2, overflow = TextOverflow.Ellipsis)
            }
        }
        if (selected) {
            Spacer(Modifier.width(8.dp))
            Icon(Icons.Filled.Check, stringResource(R.string.selected), tint = UiColors.primary)
        }
    }
}

@Composable
private fun SheetHeader(title: String, note: String?) {
    Column(Modifier.fillMaxWidth().padding(horizontal = 20.dp, vertical = 4.dp)) {
        Text(title, color = UiColors.onBg, fontSize = 18.sp, fontWeight = FontWeight.Bold)
        if (!note.isNullOrBlank()) {
            Text(note, color = UiColors.onBg, fontSize = 14.sp, modifier = Modifier.padding(top = 6.dp))
        }
        Spacer(Modifier.size(8.dp))
    }
}

@OptIn(ExperimentalMaterial3Api::class, ExperimentalComposeUiApi::class)
@Composable
private fun Sheet(tag: String, onDismiss: () -> Unit, content: @Composable () -> Unit) {
    ModalBottomSheet(
        onDismissRequest = onDismiss,
        sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
        containerColor = UiColors.surface,
        contentColor = UiColors.onBg,
        modifier = Modifier.testTag(tag),
    ) {
        // Sheets are their own window: export the test tags there too so uiautomator sees them.
        Column(Modifier.semantics { testTagsAsResourceId = true }.navigationBarsPadding().padding(bottom = 12.dp)) { content() }
    }
}

@Composable
internal fun ModelSheet(models: List<ModelOption>, selectedId: String, note: String?, onPick: (String) -> Unit, onDismiss: () -> Unit) {
    Sheet("model_sheet", onDismiss) { ModelSheetBody(models, selectedId, note, onPick) }
}

@Composable
private fun ModelSheetBody(models: List<ModelOption>, selectedId: String, note: String?, onPick: (String) -> Unit) {
    SheetHeader(stringResource(R.string.model_sheet_title), note)
    models.forEach { m -> PickRow(m.label, null, m.id == selectedId, "model_option_${modelTagId(m.id)}", { onPick(m.id) }) }
}

@Composable
internal fun AgentSheet(peers: List<PeerSummary>, selectedId: String?, note: String?, onPick: (String) -> Unit, onDismiss: () -> Unit) {
    Sheet("agent_sheet", onDismiss) {
        SheetHeader(stringResource(R.string.agent_sheet_title), note)
        if (peers.isEmpty()) {
            Text(stringResource(R.string.newchat_no_agents), color = UiColors.muted, modifier = Modifier.padding(20.dp))
        }
        LazyColumn {
            items(peers, key = { it.id }) { p ->
                PickRow(p.name, if (p.remote) stringResource(R.string.agent_remote) else p.path, p.id == selectedId,
                    "agent_option_${p.id}", { onPick(p.id) })
            }
        }
    }
}

@Preview(widthDp = 360)
@Composable
private fun ToolChipPreview() = UiMainTheme {
    Column(Modifier.background(UiColors.bg)) {
        Row(Modifier.padding(horizontal = 12.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            ToolChip("to: LISA", "newchat_agent_chip", {})
            ToolChip("Default", "chat_model_chip", {})
        }
        ModelSheetBody(com.peersflow.mobile.wire.ModelCatalog.FALLBACK, "opus", null) {}
    }
}
