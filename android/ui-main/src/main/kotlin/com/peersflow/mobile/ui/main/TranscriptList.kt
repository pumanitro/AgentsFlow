package com.peersflow.mobile.ui.main

import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.items
import com.peersflow.mobile.wire.MessageEntry

/** The chat's transcript rows: one per real message, one per run of machine messages (see [chatItems]). */
internal fun LazyListScope.transcriptItems(messages: List<MessageEntry>, expandedTools: Set<String>, onToggleTool: (String) -> Unit) {
    items(ChatItemsCache.of(messages), key = { it.key }) { item ->
        when (item) {
            is ChatItem.Message -> {
                val e = item.entry
                MessageRow(e, toolExpanded = e.id in expandedTools, onToggleTool = { onToggleTool(e.id) })
            }
            is ChatItem.MachineGroup -> MachineStrip(item)
        }
    }
}
