package com.peersflow.mobile.ui.main

import android.annotation.SuppressLint
import android.text.Spanned
import android.text.style.URLSpan
import android.util.TypedValue
import android.view.GestureDetector
import android.view.HapticFeedbackConstants
import android.view.MotionEvent
import android.view.View
import android.widget.TextView
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import com.peersflow.mobile.wire.Palette
import io.noties.markwon.AbstractMarkwonPlugin
import io.noties.markwon.Markwon
import io.noties.markwon.MarkwonConfiguration
import io.noties.markwon.ext.tables.TablePlugin

/**
 * An agent's answer. Text goes through Markwon in a selectable TextView: long-press selects a
 * word, drag the handles, and the system bar offers Copy / Select all / Share. Tables are drawn
 * as a grid of real text. Links open on a tap and offer [LinkMenu] on a long-press in both.
 */
@Composable
internal fun MarkdownText(markdown: String, modifier: Modifier = Modifier) {
    val ctx = LocalContext.current
    val markwon = remember(ctx) {
        Markwon.builder(ctx)
            // Still needed for a table inside a quote, which Markdown.blocks leaves in the text.
            .usePlugin(TablePlugin.create(ctx))
            .usePlugin(object : AbstractMarkwonPlugin() {
                override fun configureConfiguration(builder: MarkwonConfiguration.Builder) {
                    builder.linkResolver { view, link -> openLink(view.context, link) }
                }
            })
            .build()
    }
    val blocks = remember(markdown) { Markdown.blocks(Markdown.autolink(markdown)) }
    var menu by remember { mutableStateOf<LinkMenuTarget?>(null) }
    Column(modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(12.dp)) {
        blocks.forEach { block ->
            when (block) {
                is MdBlock.Text -> SelectableMarkdown(markwon, block.markdown, onLinkMenu = { menu = LinkMenuTarget(link = it) })
                is MdBlock.Table -> MarkdownTable(block, onMenu = { menu = it })
            }
        }
    }
    menu?.let { LinkMenu(it, onDismiss = { menu = null }) }
}

@Composable
private fun SelectableMarkdown(markwon: Markwon, markdown: String, onLinkMenu: (String) -> Unit) {
    AndroidView(
        factory = { c ->
            TextView(c).apply {
                setTextColor(Palette.ON_BG.toInt())
                setLinkTextColor(Palette.SECONDARY.toInt())
                setHighlightColor(0x665B8DEF)
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 15f)
                setTextIsSelectable(true)
                setOnTouchListener(LinkTouch(this, onLinkMenu))
            }
        },
        update = { tv ->
            if (tv.tag != markdown) { markwon.setMarkdown(tv, markdown); tv.tag = markdown }
        },
        modifier = Modifier.fillMaxWidth(),
    )
}

/**
 * A selectable TextView does not deliver taps to its links. This takes the touches that start on
 * a link (tap opens it, long-press offers the menu) and leaves every other touch to the view.
 */
private class LinkTouch(private val tv: TextView, private val onMenu: (String) -> Unit) : View.OnTouchListener {
    private var pressed: String? = null
    private val gestures = GestureDetector(tv.context, object : GestureDetector.SimpleOnGestureListener() {
        override fun onDown(e: MotionEvent) = true

        override fun onSingleTapUp(e: MotionEvent): Boolean {
            pressed?.let { openLink(tv.context, it) }
            return true
        }

        override fun onLongPress(e: MotionEvent) {
            val url = pressed ?: return
            tv.performHapticFeedback(HapticFeedbackConstants.LONG_PRESS)
            onMenu(url)
        }
    })

    @SuppressLint("ClickableViewAccessibility") // TalkBack reaches links through their ClickableSpan.
    override fun onTouch(v: View, event: MotionEvent): Boolean {
        if (event.actionMasked == MotionEvent.ACTION_DOWN) pressed = tv.linkAt(event.x, event.y)
        if (pressed == null) return false
        gestures.onTouchEvent(event)
        return true
    }
}

/** The address of the link drawn at this point of the view, if the finger is on its letters. */
private fun TextView.linkAt(x: Float, y: Float): String? {
    val layout = layout ?: return null
    val spanned = text as? Spanned ?: return null
    val textX = x - totalPaddingLeft + scrollX
    val textY = y - totalPaddingTop + scrollY
    if (textY < 0 || textY >= layout.height) return null
    val line = layout.getLineForVertical(textY.toInt())
    if (textX < layout.getLineLeft(line) || textX > layout.getLineRight(line)) return null
    // The offset is the nearest gap between letters; step back when the finger is on the letter before it.
    val near = getOffsetForPosition(x, y)
    val char = if (near > layout.getLineStart(line) && layout.getPrimaryHorizontal(near) > textX) near - 1 else near
    return spanned.getSpans(char, char + 1, URLSpan::class.java).firstOrNull()?.url
}
