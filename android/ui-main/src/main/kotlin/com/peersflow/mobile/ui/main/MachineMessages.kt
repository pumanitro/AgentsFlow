package com.peersflow.mobile.ui.main

import com.peersflow.mobile.wire.MachineInfo
import com.peersflow.mobile.wire.MachineTypes
import com.peersflow.mobile.wire.MessageEntry
import com.peersflow.mobile.wire.MessageKinds
import com.peersflow.mobile.wire.WireJson
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/** What a text that arrived as the user's really is. */
internal sealed interface Classified {
    data class Human(val text: String) : Classified
    data class Machine(val items: List<MachineInfo>) : Classified
    data object Drop : Classified
}

/**
 * Tells a message a person wrote from one a machine wrote into the chat. Phone-side twin of
 * `electron/mobile/machine-messages.ts`: messages cached earlier, or sent by a Mac that was not
 * restarted yet, still carry the raw markup. Both sides answer the cases of
 * `electron/mobile/fixtures/machine-messages.json`.
 */
internal object MachineMessages {
    const val IDLE_SUMMARY = "is idle"
    private const val SUMMARY_MAX = 140
    const val BODY_MAX = 6000

    // Spelled out because \s covers Unicode spaces on Android but not on the JVM the tests run on.
    private const val WS = "[\\s\\p{Z}\\uFEFF]"
    private const val ENVELOPE = "Another Claude session sent a message:"
    private val ENVELOPE_ENDS = listOf("\n\nThis came from another Claude session", "\n\nThat \"other Claude session\"")

    private val REMINDER = Regex("<system-reminder\\b[^>]*>[\\s\\S]*?</system-reminder>")
    private val BLOCK = Regex("<(teammate-message|agent-message|cross-session-message)\\b([^>]*)>([\\s\\S]*?)</\\1>")
    private val BARE_BLOCK = Regex("^<(cross-session-message|agent-message)\\b([^>]*)>([\\s\\S]*?)(?:</\\1>|\\z)")
    private val ATTR = Regex("([\\w-]+)=\"([^\"]*)\"")
    private val OUTPUT_START = Regex("^<(bash-stdout|bash-stderr|local-command-stdout|local-command-stderr)>")
    private val OUTPUT = Regex("<(bash-stdout|bash-stderr|local-command-stdout|local-command-stderr)>([\\s\\S]*?)</\\1>")
    private val PASTED = Regex("<pasted_content\\b[^>]*>([\\s\\S]*?)</pasted_content>")
    private val COMMAND_MESSAGE = Regex("<command-message>[\\s\\S]*?</command-message>")
    private val COMMAND_NAME = Regex("<command-name>([\\s\\S]*?)</command-name>")
    private val COMMAND_ARGS = Regex("<command-args>([\\s\\S]*?)</command-args>")
    private val SPOKEN_AT = Regex("$WS*\\n$WS*spokenAt:$WS*\\S+$WS*\\z")
    private val BLANK_LINE = Regex("\\n$WS*\\n")
    private val MARKS = Regex("[*`#]")
    private val SPACES = Regex("$WS+")
    private val TICKS = Regex("`{3,}")
    // A code span or block (kept as it is), or a `<` that Markdown would take for a tag and drop. Web links stay links.
    private val CODE_OR_TAG = Regex("(`+)[\\s\\S]*?\\1|<(?=[A-Za-z/!?])(?!https?://)")
    private val ENTITY = Regex("&(lt|gt|quot|#39|apos|amp);")
    private val ENTITIES = mapOf("lt" to "<", "gt" to ">", "quot" to "\"", "#39" to "'", "apos" to "'", "amp" to "&")

    fun classify(raw: String): Classified {
        val t = raw.replace("\r\n", "\n").replace(REMINDER, "").trim()
        return when {
            t.isEmpty() -> Classified.Drop
            t.startsWith("<observed_from_primary_session") || t.startsWith("<local-command-caveat") -> Classified.Drop
            t.startsWith("This session is being continued from a previous conversation") ||
                t.startsWith("<artifact-content-authored-by-others") ->
                machine(item(MachineTypes.COMPACT, "Earlier messages were summarised to save space"))
            t.startsWith("[Request interrupted by user") -> machine(item(MachineTypes.INTERRUPT, "You stopped the agent"))
            t.startsWith(ENVELOPE) -> envelope(t.removePrefix(ENVELOPE))
            t.startsWith("<task-notification>") -> machine(item(MachineTypes.TASK, decode(taskNoticeText(t).orEmpty()), body = decode(tag(t, "result"))))
            t.startsWith("<cross-session-message") || t.startsWith("<agent-message") -> {
                val m = BARE_BLOCK.find(t)
                if (m == null) human(t) else machine(block(m).copy(type = MachineTypes.PEER))
            }
            t.startsWith("<bash-input>") -> machine(
                item(
                    MachineTypes.COMMAND,
                    oneLine(decode("! " + tag(t, "bash-input"))),
                    body = decode(listOf(tag(t, "bash-stdout"), tag(t, "bash-stderr")).filter { it.isNotEmpty() }.joinToString("\n")),
                ),
            )
            OUTPUT_START.containsMatchIn(t) -> {
                val out = OUTPUT.findAll(t).map { it.groupValues[2].trim() }.filter { it.isNotEmpty() }.joinToString("\n")
                if (out.isEmpty()) Classified.Drop else machine(item(MachineTypes.COMMAND, "Command output", body = decode(out)))
            }
            else -> human(t)
        }
    }

    /** The opened text as Markdown: a command's output keeps its lines, everything else is Markdown already. */
    fun bodyMarkdown(info: MachineInfo): String {
        val body = info.body.orEmpty()
        if (info.type != MachineTypes.COMMAND) return body.replace(CODE_OR_TAG) { if (it.value == "<") "\\<" else it.value }
        val fence = "`".repeat((TICKS.findAll(body).maxOfOrNull { it.value.length } ?: 2) + 1)
        return "$fence\n$body\n$fence"
    }

    /** True when the opened text starts with the summary, so showing both would say it twice. */
    fun bodyRepeatsSummary(info: MachineInfo): Boolean {
        val body = info.body ?: return false
        return info.summary.isNotEmpty() && oneLine(body, Int.MAX_VALUE).startsWith(info.summary.removeSuffix("…").trimEnd())
    }

    fun summaryOf(s: String): String = oneLine(firstParagraph(s))

    private fun machine(vararg items: MachineInfo) = Classified.Machine(items.toList())

    private fun human(t: String): Classified {
        val text = readable(t.replace(PASTED) { it.groupValues[1].trim() }).trim()
        return if (text.isEmpty()) Classified.Drop else Classified.Human(text)
    }

    private fun envelope(message: String): Classified {
        val rest = ENVELOPE_ENDS.fold(message) { s, end -> s.substringBefore(end) }
        val blocks = BLOCK.findAll(rest).map { block(it) }.toList()
        if (blocks.isNotEmpty()) return Classified.Machine(blocks)
        val text = decode(rest.trim())
        return machine(item(MachineTypes.TEAMMATE, summaryOf(text).ifEmpty { "Message from another agent" }, body = text))
    }

    private fun block(m: MatchResult): MachineInfo {
        val (tagName, attrText, inner) = m.destructured
        val attrs = ATTR.findAll(attrText).associate { it.groupValues[1] to it.groupValues[2] }
        val from = listOf("teammate_id", "from-name", "from").firstNotNullOfOrNull { attrs[it]?.ifEmpty { null } }
        val given = decode(attrs["summary"].orEmpty())
        val body = inner.trim()
        val type = if (tagName == "cross-session-message") MachineTypes.PEER else MachineTypes.TEAMMATE
        val json = if (body.startsWith("{")) runCatching { WireJson.parseToJsonElement(body) as? JsonObject }.getOrNull() else null
        val jsonType = json?.string("type")
        if (json == null || jsonType == null) {
            val text = decode(body)
            return item(type, oneLine(given.ifEmpty { firstParagraph(text) }).ifEmpty { "sent a message" }, from, text)
        }
        if (jsonType == "idle_notification") {
            val text = decode(json.firstOf("result", "failureReason"))
            val summary = given.ifEmpty { decode(json.firstOf("summary")) }.ifEmpty { summaryOf(text) }.ifEmpty { IDLE_SUMMARY }
            val failed = json.string("idleReason") == "failed"
            return item(MachineTypes.IDLE, oneLine(if (failed) "failed: $summary" else summary), from, text)
        }
        val text = decode(json.firstOf("content", "reason", "feedback"))
        return item(type, oneLine(given.ifEmpty { summaryOf(text) }.ifEmpty { jsonType.replace('_', ' ') }), from, text)
    }

    private fun item(type: String, summary: String, from: String? = null, body: String = ""): MachineInfo {
        val keep = body.isNotEmpty() && oneLine(body, Int.MAX_VALUE) != summary
        return MachineInfo(type, from, summary, if (keep) cut(body, BODY_MAX) else null)
    }

    private fun readable(text: String): String {
        if ("<command-name>" !in text) return text
        val name = tag(text, "command-name")
        val args = tag(text, "command-args").replace(SPOKEN_AT, "").trim()
        val rest = COMMAND_MESSAGE.replace(text, "").let { cutFirst(it, COMMAND_NAME) }.let { cutFirst(it, COMMAND_ARGS) }.trim()
        val head = listOf(if (name.isEmpty() || name.startsWith("/")) name else "/$name", args).filter { it.isNotEmpty() }.joinToString(" ")
        return listOf(head, rest).filter { it.isNotEmpty() }.joinToString("\n")
    }

    private fun cutFirst(text: String, what: Regex): String = what.find(text)?.let { text.removeRange(it.range) } ?: text

    private fun firstParagraph(s: String): String = s.trim().split(BLANK_LINE, limit = 2).first()

    private fun oneLine(s: String, max: Int = SUMMARY_MAX): String = cut(s.replace(MARKS, "").replace(SPACES, " ").trim(), max)

    private fun cut(s: String, max: Int): String =
        if (s.length <= max) s else s.take(max - 1).let { if (it.last().isHighSurrogate()) it.dropLast(1) else it } + "…"

    /** One pass, so `&amp;lt;` becomes `&lt;` and not `<`. Machine texts only: what a person typed stays. */
    private fun decode(s: String): String = s.replace(ENTITY) { ENTITIES.getValue(it.groupValues[1]) }

    private fun JsonObject.string(key: String): String? = (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.content

    private fun JsonObject.firstOf(vararg keys: String): String = keys.firstNotNullOfOrNull { k -> string(k)?.ifEmpty { null } }.orEmpty()
}

private fun tag(text: String, name: String): String =
    Regex("<$name>([\\s\\S]*?)</$name>").find(text)?.groupValues?.get(1)?.trim().orEmpty()

/** The one-line text of a raw `<task-notification>`; null for any other text. */
internal fun taskNoticeText(text: String): String? {
    val t = text.trim()
    if (!t.startsWith("<task-notification>")) return null
    val summary = tag(t, "summary").ifEmpty { "Background task update" }
    val status = tag(t, "status")
    return if (status.isNotEmpty() && !summary.contains(status, ignoreCase = true)) "$summary · $status" else summary
}

/** One machine message as the chat shows it. [truncated]: the Mac holds more text than the phone. */
internal data class MachineLine(val id: String, val info: MachineInfo, val at: String, val truncated: Boolean = false)

/** One row of the chat: a real message, or a run of neighbouring machine messages. */
internal sealed interface ChatItem {
    val key: String
    data class Message(val entry: MessageEntry) : ChatItem { override val key get() = entry.id }
    data class MachineGroup(override val key: String, val lines: List<MachineLine>) : ChatItem
}

/** Lays out the visible entries: neighbouring machine messages share one row, markup-only entries disappear. */
internal fun chatItems(visible: List<MessageEntry>): List<ChatItem> {
    val out = ArrayList<ChatItem>(visible.size)
    val run = ArrayList<MachineLine>()
    fun closeRun() {
        if (run.isNotEmpty()) out += machineGroup(run.toList())
        run.clear()
    }
    for (entry in visible) {
        val classified = when (entry.kind) {
            MessageKinds.USER -> MachineMessages.classify(entry.text)
            MessageKinds.MACHINE, MessageKinds.NOTICE -> Classified.Machine(machineInfos(entry))
            else -> Classified.Human(entry.text)
        }
        when (classified) {
            Classified.Drop -> Unit
            is Classified.Machine -> run += machineLines(entry, classified.items)
            is Classified.Human -> {
                closeRun()
                out += ChatItem.Message(if (classified.text == entry.text) entry else entry.copy(text = classified.text))
            }
        }
    }
    closeRun()
    return out
}

internal fun machineGroup(lines: List<MachineLine>) = ChatItem.MachineGroup("mg_" + lines.first().id, lines)

internal fun machineLines(entry: MessageEntry, infos: List<MachineInfo> = machineInfos(entry)): List<MachineLine> =
    infos.mapIndexed { i, info ->
        val cut = entry.truncated || (info.body?.length ?: 0) >= MachineMessages.BODY_MAX
        MachineLine(if (i == 0) entry.id else "${entry.id}.$i", info, entry.at, cut)
    }

/** Details of a `machine` or `notice` entry; an entry without them (an older Mac build) is read from its text. */
private fun machineInfos(entry: MessageEntry): List<MachineInfo> {
    entry.machine?.let { return listOf(it) }
    (MachineMessages.classify(entry.text) as? Classified.Machine)?.let { return it.items }
    if (entry.kind == MessageKinds.NOTICE) return listOf(MachineInfo(MachineTypes.TASK, summary = entry.text))
    val summary = MachineMessages.summaryOf(entry.text)
    return listOf(MachineInfo(MachineTypes.TEAMMATE, summary = summary, body = entry.text.takeIf { it.trim() != summary }))
}

/** Keeps the last layout: the chat screen redraws far more often than its messages change. */
internal object ChatItemsCache {
    private class Laid(val visible: List<MessageEntry>, val items: List<ChatItem>)
    @Volatile private var last: Laid? = null

    fun of(visible: List<MessageEntry>): List<ChatItem> {
        last?.let { if (it.visible == visible) return it.items }
        return chatItems(visible).also { last = Laid(visible, it) }
    }
}
