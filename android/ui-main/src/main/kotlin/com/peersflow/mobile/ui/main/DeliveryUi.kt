package com.peersflow.mobile.ui.main

import androidx.annotation.StringRes
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.outlined.ErrorOutline
import androidx.compose.material.icons.outlined.Schedule
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.peersflow.mobile.wire.Delivery
import com.peersflow.mobile.wire.DeliveryStage
import com.peersflow.mobile.wire.MessageEntry
import com.peersflow.mobile.wire.MessageKinds
import com.peersflow.mobile.wire.SendOps
import com.peersflow.mobile.wire.Sources

internal enum class DeliveryTone { INFO, OK, WARN, ERROR }

/** What a send says about itself: the sentence, how it is marked, and which buttons it offers. */
internal data class DeliveryText(
    @StringRes val res: Int, val arg: String? = null, val tone: DeliveryTone,
    val retry: Boolean = false, val delete: Boolean = false, val startNewChat: Boolean = false,
)

internal fun deliveryText(d: Delivery, agentName: String): DeliveryText {
    val newChat = d.op == SendOps.SPAWN
    return when (d.stage) {
        DeliveryStage.SENDING -> DeliveryText(R.string.delivery_sending, tone = DeliveryTone.INFO)
        DeliveryStage.RECEIVED -> when {
            newChat -> DeliveryText(R.string.delivery_received_new, agentName, DeliveryTone.INFO)
            d.starting -> DeliveryText(R.string.delivery_received_copy, tone = DeliveryTone.INFO)
            else -> DeliveryText(R.string.delivery_received_reply, tone = DeliveryTone.INFO)
        }
        DeliveryStage.DELIVERED ->
            DeliveryText(if (newChat) R.string.delivery_delivered_new else R.string.delivery_delivered_reply, tone = DeliveryTone.OK)
        DeliveryStage.QUEUED -> DeliveryText(R.string.delivery_queued, tone = DeliveryTone.WARN)
        DeliveryStage.FAILED -> {
            val reason = d.error?.trim()?.ifEmpty { null }
            DeliveryText(
                if (reason != null) R.string.delivery_failed else R.string.delivery_failed_no_reason, reason, DeliveryTone.ERROR,
                retry = true, delete = true,
                // A new chat takes text only: offering it for a photo message would drop the photos silently.
                startNewChat = d.notRunning && d.imageCount == 0 && d.text.isNotBlank(),
            )
        }
    }
}

/**
 * A message on its way: the bubble it will have in the chat, and under it where it is now. The same in New chat, in a
 * chat and on Home. [screenTag] adds that screen's own test tags around the shared ones.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun DeliveryBubble(
    d: Delivery,
    agentName: String,
    onRetry: () -> Unit,
    onDelete: () -> Unit,
    modifier: Modifier = Modifier,
    onStartNewChat: () -> Unit = {},
    screenTag: String? = null,
) {
    val t = deliveryText(d, agentName.ifBlank { stringResource(R.string.delivery_agent_unknown) })
    val photos = if (d.imageCount > 0) pluralStringResource(R.plurals.delivery_photos, d.imageCount, d.imageCount) else null
    fun Modifier.screenTagged(part: String) = if (screenTag == null) this else testTag("${screenTag}_$part")
    Column(modifier.fillMaxWidth().testTag("delivery_${d.clientId}"), horizontalAlignment = Alignment.End) {
        MessageRow(MessageEntry(d.clientId, MessageKinds.USER, "", listOfNotNull(photos, d.text.ifBlank { null }).joinToString("\n"), source = d.source))
        Box(Modifier.screenTagged("stage").padding(start = 48.dp, end = 16.dp, top = 2.dp, bottom = 4.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                val color = toneColor(t.tone)
                when (t.tone) {
                    DeliveryTone.INFO -> CircularProgressIndicator(color = color, strokeWidth = 2.dp, modifier = Modifier.size(14.dp))
                    DeliveryTone.OK -> Icon(Icons.Filled.Check, null, tint = color, modifier = Modifier.size(16.dp))
                    DeliveryTone.WARN -> Icon(Icons.Outlined.Schedule, null, tint = color, modifier = Modifier.size(16.dp))
                    DeliveryTone.ERROR -> Icon(Icons.Outlined.ErrorOutline, null, tint = color, modifier = Modifier.size(16.dp))
                }
                Spacer(Modifier.width(8.dp))
                Text(
                    if (t.arg != null) stringResource(t.res, t.arg) else stringResource(t.res),
                    color = if (t.tone == DeliveryTone.INFO) UiColors.onBg else color, fontSize = 13.sp, lineHeight = 18.sp,
                    maxLines = 6, overflow = TextOverflow.Ellipsis,
                    // Read out as it changes: the person has already put the phone down.
                    modifier = Modifier.weight(1f, fill = false).testTag("delivery_stage").semantics { liveRegion = LiveRegionMode.Polite },
                )
            }
        }
        if (t.retry || t.delete || t.startNewChat) {
            FlowRow(
                Modifier.fillMaxWidth().padding(start = 16.dp, end = 8.dp),
                horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End),
            ) {
                if (t.startNewChat) DeliveryButton(R.string.delivery_start_new, UiColors.primary, Modifier.testTag("delivery_start_new"), onStartNewChat)
                if (t.retry) Box(Modifier.screenTagged("retry")) {
                    DeliveryButton(R.string.delivery_retry, UiColors.primary, Modifier.testTag("delivery_retry"), onRetry)
                }
                if (t.delete) DeliveryButton(R.string.delivery_delete, UiColors.err, Modifier.testTag("delivery_delete"), onDelete)
            }
        }
    }
}

@Composable
private fun DeliveryButton(@StringRes label: Int, color: Color, modifier: Modifier, onClick: () -> Unit) {
    TextButton(onClick = onClick, modifier = modifier.heightIn(min = 48.dp)) {
        Text(stringResource(label), color = color, fontSize = 15.sp, fontWeight = FontWeight.SemiBold)
    }
}

private fun toneColor(tone: DeliveryTone): Color = when (tone) {
    DeliveryTone.INFO -> UiColors.info
    DeliveryTone.OK -> UiColors.ok
    DeliveryTone.WARN -> UiColors.warn
    DeliveryTone.ERROR -> UiColors.err
}

/** Local sample for the previews of this package's screens. */
internal fun sampleDelivery(
    stage: DeliveryStage, op: String = SendOps.REPLY, text: String = "Say hello from the phone", starting: Boolean = false,
    error: String? = null, notRunning: Boolean = false, imageCount: Int = 0,
) = Delivery("sample-$stage-$op-$starting-$notRunning", op, "c1", "p1", text, Sources.PHONE, stage, starting, error, notRunning, createdAt = 0, imageCount = imageCount)

@Composable
private fun Samples(vararg d: Delivery) = UiMainTheme {
    Column(Modifier.background(UiColors.bg).padding(vertical = 8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        d.forEach { DeliveryBubble(it, "LISA", {}, {}) }
    }
}

@Preview(name = "new chat, every stage", widthDp = 360)
@Composable
private fun DeliveryNewChatStagesPreview() = Samples(
    sampleDelivery(DeliveryStage.SENDING, SendOps.SPAWN),
    sampleDelivery(DeliveryStage.RECEIVED, SendOps.SPAWN, starting = true),
    sampleDelivery(DeliveryStage.DELIVERED, SendOps.SPAWN),
    sampleDelivery(DeliveryStage.QUEUED, SendOps.SPAWN),
    sampleDelivery(DeliveryStage.FAILED, SendOps.SPAWN, error = "Directory does not exist: /Users/me/projects/old-website"),
)

@Preview(name = "reply, every stage", widthDp = 360)
@Composable
private fun DeliveryReplyStagesPreview() = Samples(
    sampleDelivery(DeliveryStage.SENDING, imageCount = 2),
    sampleDelivery(DeliveryStage.RECEIVED),
    sampleDelivery(DeliveryStage.RECEIVED, starting = true),
    sampleDelivery(DeliveryStage.DELIVERED),
    sampleDelivery(DeliveryStage.QUEUED),
    sampleDelivery(DeliveryStage.FAILED, error = "The chat is not running", notRunning = true),
)

@Preview(name = "large text", widthDp = 360, fontScale = 1.3f)
@Composable
private fun DeliveryLargeTextPreview() = Samples(
    sampleDelivery(DeliveryStage.RECEIVED, SendOps.SPAWN),
    sampleDelivery(DeliveryStage.QUEUED),
    sampleDelivery(DeliveryStage.FAILED, error = "The chat is not running", notRunning = true),
)
