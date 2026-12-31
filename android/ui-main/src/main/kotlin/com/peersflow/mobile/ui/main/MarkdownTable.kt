package com.peersflow.mobile.ui.main

import android.view.ViewConfiguration
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.indication
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.PressInteraction
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.material3.ripple
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.onClick
import androidx.compose.ui.semantics.onLongClick
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

private const val URL_TAG = "url"
private const val FIT_COLUMNS = 3
private val CELL_PAD_H = 10.dp
private val CELL_PAD_V = 8.dp

/** A Markdown table as a grid of real text. Up to three columns share the width; a wider table scrolls inside its frame. */
@Composable
internal fun MarkdownTable(table: MdBlock.Table, onMenu: (LinkMenuTarget) -> Unit, modifier: Modifier = Modifier) {
    val shape = RoundedCornerShape(6.dp)
    val rows = remember(table) { (listOf(table.header) + table.rows).map { cells -> cells.map { CellContent(it) } } }
    BoxWithConstraints(modifier.fillMaxWidth().clip(shape).border(1.dp, UiColors.outline, shape).testTag("md_table")) {
        val available = maxWidth
        val charWidth = with(LocalDensity.current) { 8.5.sp.toDp() }
        val widths = remember(rows, available, charWidth) { columnWidths(rows, available, charWidth) }
        Column(if (table.header.size > FIT_COLUMNS) Modifier.horizontalScroll(rememberScrollState()) else Modifier) {
            rows.forEachIndexed { r, cells ->
                Row(Modifier.height(IntrinsicSize.Min)) {
                    cells.forEachIndexed { c, cell ->
                        TableCell(
                            cell,
                            row = r,
                            col = c,
                            onLongPress = {
                                val source = if (r == 0) table.header else table.rows[r - 1]
                                onMenu(LinkMenuTarget(cell.links.firstOrNull(), Markdown.plain(source[c]), Markdown.rowAsText(source), Markdown.tableAsText(table)))
                            },
                            modifier = Modifier.width(widths[c]).fillMaxHeight(),
                        )
                    }
                }
            }
        }
    }
}

/** A parsed cell: its styled text, its links, and how many characters it wants on a line. */
private class CellContent(source: String) {
    private val parts = Markdown.inline(source)
    val text: AnnotatedString = cellText(parts)
    val links: List<String> = parts.filterIsInstance<Inline.Link>().map { it.url }

    /** The link a tap anywhere in the cell opens: the cell holds that link and nothing else. */
    val onlyLink: String? = links.singleOrNull()?.takeIf { parts.all { it is Inline.Link || (it as Inline.Plain).text.isBlank() } }
    val longestLine: Int = text.text.lineSequence().maxOf { it.length }

    /** Addresses may break anywhere, so only ordinary words ask for room. */
    val longestWord: Int = parts.filterIsInstance<Inline.Plain>().flatMap { it.text.split(' ', '\n') }.maxOfOrNull { it.length } ?: 0
}

private fun cellText(parts: List<Inline>): AnnotatedString = buildAnnotatedString {
    for (p in parts) when (p) {
        is Inline.Plain -> withStyle(
            SpanStyle(
                fontWeight = if (p.bold) FontWeight.Bold else null,
                fontStyle = if (p.italic) FontStyle.Italic else null,
                fontFamily = if (p.code) FontFamily.Monospace else null,
                background = if (p.code) UiColors.surfaceVariant else Color.Unspecified,
            ),
        ) { append(p.text) }
        is Inline.Link -> {
            pushStringAnnotation(URL_TAG, p.url)
            withStyle(SpanStyle(color = UiColors.secondary, textDecoration = TextDecoration.Underline)) { append(p.label) }
            pop()
        }
    }
}

private fun columnWidths(rows: List<List<CellContent>>, available: Dp, charWidth: Dp): List<Dp> {
    val columns = rows.first().indices
    val pad = CELL_PAD_H * 2
    fun width(chars: Int, max: Int) = maxOf(48.dp, charWidth * chars.coerceAtMost(max) + pad).value
    val natural = columns.map { c -> width(rows.maxOf { it[c].longestLine }, 24) }
    // Past three columns the table may be wider than the bubble: every column gets the room it wants.
    val min = if (columns.count() > FIT_COLUMNS) natural else columns.map { c -> width(rows.maxOf { it[c].longestWord }, 14) }
    if (columns.count() > FIT_COLUMNS && natural.sum() > available.value) return natural.map { it.dp }
    return tableColumnWidths(min, natural, available.value).map { it.dp }
}

/** Shares [available] between columns: wishes first, then what the longest words need, then an even squeeze. Sums to [available]. */
internal fun tableColumnWidths(min: List<Float>, natural: List<Float>, available: Float): List<Float> {
    val wish = natural.sum()
    val need = min.sum()
    return when {
        wish <= available -> natural.map { it * available / wish }
        need < available -> min.indices.map { min[it] + (available - need) * (natural[it] - min[it]) / (wish - need) }
        else -> min.map { it * available / need }
    }
}

@Composable
private fun TableCell(cell: CellContent, row: Int, col: Int, onLongPress: () -> Unit, modifier: Modifier = Modifier) {
    val context = LocalContext.current
    val haptics = LocalHapticFeedback.current
    val scope = rememberCoroutineScope()
    val interactions = remember { MutableInteractionSource() }
    val layout = remember { mutableStateOf<TextLayoutResult?>(null) }
    val longPress by rememberUpdatedState(onLongPress)
    val openLabel = stringResource(R.string.md_open_link)
    val header = row == 0
    Box(
        modifier
            .background(if (header) UiColors.surfaceVariant else UiColors.surface)
            .drawBehind {
                val line = 1.dp.toPx()
                val half = line / 2
                if (col > 0) drawLine(UiColors.outline, Offset(half, 0f), Offset(half, size.height), line)
                if (row > 0) drawLine(UiColors.outline, Offset(0f, half), Offset(size.width, half), line)
            }
            .testTag("md_cell_${row}_$col")
            .semantics(mergeDescendants = true) {
                if (header) heading()
                cell.links.firstOrNull()?.let { url -> onClick(openLabel) { openLink(context, url); true } }
                onLongClick { longPress(); true }
            }
            .indication(interactions, ripple())
            .pointerInput(cell) {
                detectTapGestures(
                    onPress = { at ->
                        // Shown only once the finger rests, so scrolling the chat does not flash cells.
                        val press = PressInteraction.Press(at)
                        val shown = scope.launch {
                            delay(ViewConfiguration.getTapTimeout().toLong())
                            interactions.emit(press)
                        }
                        tryAwaitRelease()
                        shown.cancel()
                        scope.launch { interactions.emit(PressInteraction.Release(press)) }
                    },
                    onLongPress = {
                        haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                        longPress()
                    },
                    onTap = { at ->
                        val inText = Offset(at.x - CELL_PAD_H.toPx(), at.y - CELL_PAD_V.toPx())
                        (cell.onlyLink ?: layout.value?.let { linkAt(cell.text, it, inText) })?.let { openLink(context, it) }
                    },
                )
            }
            .heightIn(min = 48.dp)
            .padding(horizontal = CELL_PAD_H, vertical = CELL_PAD_V),
        contentAlignment = Alignment.TopStart,
    ) {
        Text(
            cell.text,
            color = UiColors.onBg,
            fontSize = 15.sp,
            fontWeight = if (header) FontWeight.SemiBold else FontWeight.Normal,
            onTextLayout = { layout.value = it },
        )
    }
}

/** The link drawn under [at], if the finger is on its letters. */
private fun linkAt(text: AnnotatedString, layout: TextLayoutResult, at: Offset): String? {
    val near = layout.getOffsetForPosition(at)
    val char = listOf(near, near - 1).firstOrNull { it in text.indices && layout.getBoundingBox(it).contains(at) } ?: return null
    return text.getStringAnnotations(URL_TAG, char, char + 1).firstOrNull()?.item
}

private const val SAMPLE = """| What | Link |
|---|---|
| **The game** (public) | https://example.org/artifact/Awig5xs768i48h7YHJhpX7 |
| **Monster preview with training mode** (private to your account) | https://example.org/artifact/QnqiXT67y6KyhEeyh2oKoE |"""

private const val WIDE_SAMPLE = """| Peer | State | Last run | Result | Notes |
|---|---|---|---|---|
| LISA | done | 28 Dec, 09:02 | 1,771 passed, 20 skipped | [report](https://example.org/r) and `npm test` |
| Atlas | working | 28 Dec, 08:40 | | *still running* |"""

@Composable
private fun TablePreview(markdown: String) = UiMainTheme {
    Box(Modifier.background(UiColors.surface).padding(12.dp)) {
        MarkdownTable(Markdown.blocks(Markdown.autolink(markdown)).filterIsInstance<MdBlock.Table>().first(), {})
    }
}

@Preview(widthDp = 330)
@Preview(widthDp = 330, fontScale = 1.3f)
@Composable
private fun TwoColumnTablePreview() = TablePreview(SAMPLE)

@Preview(widthDp = 330)
@Composable
private fun FiveColumnTablePreview() = TablePreview(WIDE_SAMPLE)

@Preview(widthDp = 330, heightDp = 480)
@Composable
private fun TextTableTextPreview() = UiMainTheme {
    Box(Modifier.background(UiColors.surface).padding(12.dp)) {
        MarkdownText("**All 78 new monsters are in the game.** More at https://example.org/notes.\n\n$SAMPLE\n\n- **See all monsters:** title screen\n- **Train:** open the preview")
    }
}
