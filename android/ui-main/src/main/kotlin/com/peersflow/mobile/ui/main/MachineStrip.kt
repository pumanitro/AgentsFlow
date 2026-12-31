package com.peersflow.mobile.ui.main

import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.relocation.BringIntoViewRequester
import androidx.compose.foundation.relocation.bringIntoViewRequester
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.ExpandLess
import androidx.compose.material.icons.outlined.ExpandMore
import androidx.compose.material.icons.outlined.Hub
import androidx.compose.material.icons.outlined.NotificationsNone
import androidx.compose.material.icons.outlined.Terminal
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalInspectionMode
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.peersflow.mobile.wire.MachineInfo
import com.peersflow.mobile.wire.MachineTypes

private val AGENT_TYPES = setOf(MachineTypes.TEAMMATE, MachineTypes.IDLE, MachineTypes.PEER)
private val SHAPE = RoundedCornerShape(8.dp)

/** An opened row starts with this many newest lines, so a run of hundreds cannot stall the chat. */
private const val LINES_SHOWN = 40

/**
 * Messages that machines wrote into the chat: one quiet line, or one row for a run of them.
 * Tapping the row lists its lines in place; tapping a line opens its full text.
 */
@Composable
internal fun MachineStrip(group: ChatItem.MachineGroup, modifier: Modifier = Modifier) =
    MachineStrip(group, modifier, startOpen = false, startOpenLines = emptyList())

@Composable
private fun MachineStrip(group: ChatItem.MachineGroup, modifier: Modifier, startOpen: Boolean, startOpenLines: List<String>) {
    var open by rememberSaveable(group.key) { mutableStateOf(startOpen) }
    // Held here, not in the line: a text being read stays open when the next update joins the row.
    var openLines by rememberSaveable(group.key) { mutableStateOf(ArrayList(startOpenLines)) }
    var shown by rememberSaveable(group.key) { mutableIntStateOf(LINES_SHOWN) }
    val lines = group.lines
    fun toggle(line: MachineLine) {
        val opening = line.id !in openLines
        openLines = ArrayList(if (opening) openLines + line.id else openLines - line.id)
        if (lines.size == 1) open = opening
    }

    val outer = modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 4.dp)
    if (lines.size == 1) {
        val line = lines.first()
        MachineLineRow(line, expanded = line.id in openLines, onToggle = { toggle(line) }, modifier = Modifier.testTag("machine_group_${line.id}").then(outer), outlined = true)
        return
    }
    var opened by remember { mutableIntStateOf(0) }
    Column(Modifier.revealAfter(opened).then(outer).clip(SHAPE).border(1.5.dp, UiColors.outline, SHAPE)) {
        GroupHeader(group, open) { if (!open) opened++; open = !open }
        if (open) {
            val hidden = (lines.size - shown).coerceAtLeast(0)
            if (hidden > 0) {
                HorizontalDivider(color = UiColors.outline)
                TextButton(onClick = { shown += LINES_SHOWN }, modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp)) {
                    val n = hidden.coerceAtMost(LINES_SHOWN)
                    Text(pluralStringResource(R.plurals.machine_show_earlier, n, n), color = UiColors.secondary, fontSize = 13.sp)
                }
            }
            lines.drop(hidden).forEach { line ->
                key(line.id) {
                    HorizontalDivider(color = UiColors.outline)
                    MachineLineRow(line, expanded = line.id in openLines, onToggle = { toggle(line) })
                }
            }
        }
    }
}

/**
 * After a tap opened this row ([taps] counts them): scrolls the list just far enough to show it. A row that already fits
 * does not move; one taller than the list starts at its top. Rows opened earlier that scroll back in stay put.
 */
@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun Modifier.revealAfter(taps: Int): Modifier {
    val requester = remember { BringIntoViewRequester() }
    val size = remember { intArrayOf(0, 0) }
    // Includes the list's end space, so a reader who was at the bottom still counts as being there.
    val below = with(LocalDensity.current) { 8.dp.toPx() }
    LaunchedEffect(taps) {
        if (taps == 0) return@LaunchedEffect
        withFrameNanos { }   // the opened text has its height only after this frame's layout
        requester.bringIntoView(Rect(0f, 0f, size[0].toFloat(), size[1] + below))
    }
    return bringIntoViewRequester(requester).onSizeChanged { size[0] = it.width; size[1] = it.height }
}

@Composable
private fun GroupHeader(group: ChatItem.MachineGroup, open: Boolean, onToggle: () -> Unit) {
    val lines = group.lines
    val types = lines.map { it.info.type }
    val (icon, words) = when {
        types.all { it in AGENT_TYPES } -> Icons.Outlined.Hub to R.plurals.machine_agent_updates
        types.all { it == MachineTypes.TASK } -> Icons.Outlined.NotificationsNone to R.plurals.machine_task_updates
        types.all { it == MachineTypes.COMMAND } -> Icons.Outlined.Terminal to R.plurals.machine_command_outputs
        else -> Icons.Outlined.NotificationsNone to R.plurals.machine_updates
    }
    Row(
        Modifier
            .fillMaxWidth()
            .testTag("machine_group_${lines.first().id}")
            .clickable(onClickLabel = toggleLabel(open), role = Role.Button, onClick = onToggle)
            .heightIn(min = 48.dp)
            .padding(horizontal = 10.dp, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        KindIcon(icon)
        Column(Modifier.weight(1f)) {
            Text(
                pluralStringResource(words, lines.size, lines.size),
                color = UiColors.onBg,
                fontSize = 12.sp,
                fontWeight = FontWeight.SemiBold,
            )
            if (!open) {
                Text(lineText(lines.last().info), color = UiColors.muted, fontSize = 13.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
        }
        Chevron(open)
    }
}

/** [outlined]: the line stands alone in the chat, so it draws its own border when it can be tapped. */
@Composable
private fun MachineLineRow(line: MachineLine, expanded: Boolean, onToggle: () -> Unit, modifier: Modifier = Modifier, outlined: Boolean = false) {
    val info = line.info
    val hasBody = !info.body.isNullOrBlank()
    var clipped by remember(line.id) { mutableStateOf(false) }
    // A summary too long for two lines opens too, even when there is no further text behind it.
    val canOpen = hasBody || clipped || expanded || line.truncated
    var opened by remember(line.id) { mutableIntStateOf(0) }
    fun tapped() {
        if (!expanded) opened++
        onToggle()
    }
    val border = if (outlined && canOpen) Modifier.clip(SHAPE).border(1.5.dp, UiColors.outline, SHAPE) else Modifier
    Column(Modifier.revealAfter(opened).then(modifier).then(border)) {
        Row(
            Modifier
                .fillMaxWidth()
                .testTag("machine_line_${line.id}")
                .then(if (canOpen) Modifier.clickable(onClickLabel = toggleLabel(expanded), role = Role.Button, onClick = ::tapped) else Modifier)
                .heightIn(min = 48.dp)
                .padding(horizontal = 10.dp, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            KindIcon(kindIcon(info.type))
            Text(
                lineText(info, whoOnly = expanded && hasBody && MachineMessages.bodyRepeatsSummary(info)),
                color = UiColors.muted,
                fontSize = 13.sp,
                maxLines = if (expanded) Int.MAX_VALUE else 2,
                overflow = TextOverflow.Ellipsis,
                onTextLayout = { if (!expanded) clipped = it.hasVisualOverflow },
                modifier = Modifier.weight(1f),
            )
            if (canOpen) Chevron(expanded)
        }
        if (expanded && (hasBody || line.truncated)) MachineBody(line, hasBody, onFold = onToggle)
    }
}

@Composable
private fun MachineBody(line: MachineLine, hasBody: Boolean, onFold: () -> Unit) {
    Column(Modifier.fillMaxWidth().testTag("machine_body_${line.id}").padding(horizontal = 10.dp)) {
        if (hasBody) {
            val markdown = remember(line.info) { MachineMessages.bodyMarkdown(line.info) }
            if (LocalInspectionMode.current) Text(markdown, color = UiColors.onBg, fontSize = 15.sp) else MarkdownText(markdown)
        }
        if (line.truncated) {
            Text(
                stringResource(R.string.chat_more_on_desktop),
                color = UiColors.muted,
                fontSize = 12.sp,
                modifier = Modifier.padding(top = 8.dp),
            )
        }
        TextButton(onClick = onFold, modifier = Modifier.align(Alignment.End).heightIn(min = 48.dp)) {
            Text(stringResource(R.string.machine_show_less), color = UiColors.secondary, fontSize = 13.sp)
        }
    }
}

@Composable
private fun KindIcon(icon: ImageVector) {
    Icon(icon, null, tint = UiColors.muted, modifier = Modifier.size(16.dp))
    Spacer(Modifier.width(8.dp))
}

@Composable
private fun Chevron(open: Boolean) {
    Spacer(Modifier.width(8.dp))
    Icon(if (open) Icons.Outlined.ExpandLess else Icons.Outlined.ExpandMore, null, tint = UiColors.muted, modifier = Modifier.size(18.dp))
}

@Composable
private fun toggleLabel(open: Boolean): String = stringResource(if (open) R.string.machine_show_less else R.string.machine_show_more)

private fun kindIcon(type: String): ImageVector = when (type) {
    in AGENT_TYPES -> Icons.Outlined.Hub
    MachineTypes.COMMAND -> Icons.Outlined.Terminal
    else -> Icons.Outlined.NotificationsNone
}

/** "who · what" in plain words. */
@Composable
private fun lineText(info: MachineInfo, whoOnly: Boolean = false): AnnotatedString {
    val stepDone = info.type == MachineTypes.IDLE && info.summary == MachineMessages.IDLE_SUMMARY
    val who = when (info.type) {
        MachineTypes.TASK -> stringResource(R.string.machine_task)
        MachineTypes.COMMAND -> stringResource(R.string.machine_command)
        MachineTypes.COMPACT -> stringResource(R.string.machine_compact)
        MachineTypes.INTERRUPT -> stringResource(R.string.machine_interrupt)
        // An agent without a name is known only by a technical address, which says nothing to a reader.
        else -> info.from?.takeIf { it.isNotBlank() && '/' !in it } ?: stringResource(R.string.machine_another_agent)
    }
    val what = when {
        whoOnly || info.type == MachineTypes.COMPACT || info.type == MachineTypes.INTERRUPT -> ""
        stepDone -> stringResource(R.string.machine_step_done)
        info.type == MachineTypes.COMMAND -> if (info.summary.startsWith("! ")) info.summary.drop(2) else ""
        else -> info.summary
    }
    return buildAnnotatedString {
        withStyle(SpanStyle(color = UiColors.onBg, fontWeight = FontWeight.SemiBold)) { append(who) }
        if (what.isNotEmpty()) append(if (stepDone) " $what" else " · $what")
    }
}

private const val AT = "2026-12-24T07:31:53Z"
private val sampleLines = listOf(
    MachineLine("s1", MachineInfo(MachineTypes.IDLE, "wp-03", MachineMessages.IDLE_SUMMARY), AT),
    MachineLine("s2", MachineInfo(MachineTypes.TEAMMATE, "wp-14", "Starting my run now."), AT),
    MachineLine("s3", MachineInfo(MachineTypes.PEER, "Atlas loop speed", "The database is back. You can start again.", "The database is back.\n\nNothing else changed."), AT),
    MachineLine("s4", MachineInfo(MachineTypes.IDLE, "wp-17", "failed: The build stopped: out of disk space.", "The build stopped: out of disk space."), AT),
    MachineLine(
        "s5",
        MachineInfo(
            MachineTypes.IDLE, "wp-26",
            "Package B is ready to install, the smoke run ended well, and the loop's own test calls stay inside its 12 workers.",
            "Package B is ready to install, the smoke run ended well, and the loop's own test calls stay inside its 12 workers.\n\nOne check is left for tomorrow.",
        ),
        AT, truncated = true,
    ),
)

@Composable
private fun StripPreview(lines: List<MachineLine>, open: Boolean = false, openLines: List<String> = emptyList()) = UiMainTheme {
    Surface(color = UiColors.bg) {
        MachineStrip(machineGroup(lines), Modifier, startOpen = open, startOpenLines = openLines)
    }
}

@Preview(widthDp = 360)
@Composable
private fun MachineSingleLinePreview() = StripPreview(sampleLines.takeLast(1))

@Preview(widthDp = 360)
@Composable
private fun MachineSingleLineNoBodyPreview() = StripPreview(sampleLines.take(1))

@Preview(widthDp = 360)
@Composable
private fun MachineFoldedGroupPreview() = StripPreview(sampleLines)

@Preview(widthDp = 360)
@Composable
private fun MachineOpenGroupPreview() = StripPreview(sampleLines, open = true, openLines = listOf("s5"))

@Preview(widthDp = 360, fontScale = 1.3f)
@Composable
private fun MachineOpenGroupLargeTextPreview() = StripPreview(sampleLines, open = true, openLines = listOf("s5"))
