package com.peersflow.mobile.ui.main

internal sealed interface MdBlock {
    data class Text(val markdown: String) : MdBlock
    data class Table(val header: List<String>, val rows: List<List<String>>) : MdBlock
}

internal sealed interface Inline {
    data class Plain(val text: String, val bold: Boolean = false, val italic: Boolean = false, val code: Boolean = false) : Inline
    data class Link(val label: String, val url: String) : Inline
}

/**
 * The part of Markdown the chat draws itself: tables, and the text inside their cells.
 * Everything else stays Markdown and goes to Markwon. Pure Kotlin, so plain JVM tests cover it.
 */
internal object Markdown {

    /** GFM pipe tables split out, in order. Markdown without a table comes back unchanged as one [MdBlock.Text]. */
    fun blocks(markdown: String): List<MdBlock> {
        if ('|' !in markdown) return listOf(MdBlock.Text(markdown))
        val lines = markdown.split("\n")
        val code = codeLines(lines)
        val out = mutableListOf<MdBlock>()
        val text = mutableListOf<String>()
        fun flushText() {
            val kept = text.dropWhile { it.isBlank() }.dropLastWhile { it.isBlank() }
            if (kept.isNotEmpty()) out += MdBlock.Text(kept.joinToString("\n"))
            text.clear()
        }
        var i = 0
        while (i < lines.size) {
            val header = if (code[i]) null else tableHeader(lines, i)
            if (header == null) {
                text += lines[i++]
                continue
            }
            flushText()
            i += 2
            val rows = mutableListOf<List<String>>()
            while (i < lines.size && !code[i] && '|' in lines[i]) {
                val cells = splitRow(lines[i++])
                rows += List(header.size) { cells.getOrElse(it) { "" } }
            }
            out += MdBlock.Table(header, rows)
        }
        if (out.isEmpty()) return listOf(MdBlock.Text(markdown))
        flushText()
        return out
    }

    /** Bare http(s) addresses become `<url>`; code, links, autolinks and HTML tags are left alone. */
    fun autolink(markdown: String): String {
        if (!markdown.contains("http://", ignoreCase = true) && !markdown.contains("https://", ignoreCase = true)) return markdown
        val lines = markdown.split("\n")
        val code = codeLines(lines)
        val out = mutableListOf<String>()
        var i = 0
        while (i < lines.size) {
            val from = i
            while (i < lines.size && code[i] == code[from]) i++
            val part = lines.subList(from, i).joinToString("\n")
            out += if (code[from]) part else linkify(part)
        }
        return out.joinToString("\n")
    }

    fun inline(cell: String): List<Inline> {
        val out = mutableListOf<Inline>()
        parseInline(cell, bold = false, italic = false, out)
        return out
    }

    /** The cell as plain text; a link reads as its url, or `label (url)` when they differ. */
    fun plain(cell: String): String = inline(cell).joinToString("") {
        when (it) {
            is Inline.Plain -> it.text
            is Inline.Link -> if (it.label == it.url) it.url else "${it.label} (${it.url})"
        }
    }

    /** Cells joined by tabs; a line break or tab inside a cell becomes a space, so the row stays one row. */
    fun rowAsText(cells: List<String>): String = cells.joinToString("\t") { plain(it).replace(BREAKS, " ") }

    fun tableAsText(t: MdBlock.Table): String = (listOf(t.header) + t.rows).joinToString("\n") { rowAsText(it) }

    // ---- lines ----

    private val BREAKS = Regex("[\\t\\r\\n]+")
    private val FENCE_OPEN = Regex("^\\s*(?:(?:[-*+>]|\\d+[.)])\\s+)*(`{3,}(?=[^`]*$)|~{3,})")
    private val FENCE_CLOSE = Regex("^[\\s>]*(`{3,}|~{3,})\\s*$")
    private val LIST_ITEM = Regex("^\\s*(?:[-*+]|\\d+[.)])\\s")
    private val DELIMITER_CELL = Regex(":?-+:?")

    /** True for every line that belongs to a fenced or an indented code block. */
    private fun codeLines(lines: List<String>): BooleanArray {
        val code = BooleanArray(lines.size)
        var fence: String? = null
        var inList = false
        var afterBlank = true
        var indented = false
        lines.forEachIndexed { i, line ->
            val open = fence
            if (open != null) {
                code[i] = true
                val close = FENCE_CLOSE.find(line)?.groupValues?.get(1)
                if (close != null && close[0] == open[0] && close.length >= open.length) fence = null
                afterBlank = false
                return@forEachIndexed
            }
            if (line.isBlank()) {
                afterBlank = true
                return@forEachIndexed
            }
            fence = FENCE_OPEN.find(line)?.groupValues?.get(1)
            val indent = line.takeWhile { it == ' ' || it == '\t' }.fold(0) { n, c -> if (c == '\t') n + 4 else n + 1 }
            // Inside a list the same indentation is ordinary text of the item.
            if (LIST_ITEM.containsMatchIn(line) && (indent < 4 || inList)) inList = true
            else if (indent < 2 && afterBlank) inList = false
            indented = indent >= 4 && !inList && (afterBlank || indented)
            code[i] = fence != null || indented
            afterBlank = false
        }
        return code
    }

    /** The header cells when line [i] is a header row and the line under it is its delimiter row. */
    private fun tableHeader(lines: List<String>, i: Int): List<String>? {
        val head = lines[i]
        val rule = lines.getOrNull(i + 1) ?: return null
        if ('|' !in head || '|' !in rule || head.trimStart().startsWith(">")) return null
        val delimiters = splitRow(rule)
        if (!delimiters.all { DELIMITER_CELL.matches(it) }) return null
        return splitRow(head).takeIf { it.size == delimiters.size }
    }

    private fun splitRow(line: String): List<String> {
        val s = line.trim()
        val cells = mutableListOf<String>()
        val cell = StringBuilder()
        var i = if (s.startsWith("|")) 1 else 0
        var closed = false
        while (i < s.length) {
            closed = false
            when {
                s[i] == '\\' && i + 1 < s.length -> {
                    if (s[i + 1] != '|') cell.append('\\')
                    cell.append(s[++i])
                }
                s[i] == '|' -> {
                    cells += cell.toString().trim()
                    cell.clear()
                    closed = true
                }
                else -> cell.append(s[i])
            }
            i++
        }
        if (!closed) cells += cell.toString().trim()
        return cells
    }

    // ---- inline pieces ----

    private const val PUNCTUATION = "!\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~"
    private const val URL_STOP = "<>\"`|\\\u201C\u201D\u201E\u00AB\u00BB"
    private val TAG = Regex("<[A-Za-z/!][^<>\\n]*>")
    private val AUTOLINK = Regex("<([A-Za-z][A-Za-z0-9+.-]{1,31}:[^<>\\s]*)>")
    private val LINE_BREAK = Regex("<br\\s*/?>", RegexOption.IGNORE_CASE)
    private val FORMAT_TAG = Regex("</?(?:a|b|i|u|s|em|strong|code|kbd|sub|sup|span|small|p|div)(?:\\s[^<>]*)?/?>", RegexOption.IGNORE_CASE)
    private val ENTITIES = mapOf("&amp;" to "&", "&lt;" to "<", "&gt;" to ">", "&quot;" to "\"", "&#39;" to "'", "&nbsp;" to "\u00A0")

    private class LinkSource(val label: String, val url: String, val end: Int)

    private fun linkify(s: String): String {
        val out = StringBuilder()
        var i = 0
        while (i < s.length) {
            val url = bareUrlEnd(s, i)
            if (url > 0) {
                out.append('<').append(s, i, url).append('>')
                i = url
            } else {
                val end = atomEnd(s, i)
                out.append(s, i, end)
                i = end
            }
        }
        return out.toString()
    }

    /** End of the piece at [i] that must not be cut or looked into (escape, code, link, tag); else one character. */
    private fun atomEnd(s: String, i: Int): Int = when (s[i]) {
        '\\' -> if (i + 1 < s.length && s[i + 1] in PUNCTUATION) i + 2 else i + 1
        '`' -> codeSpanEnd(s, i).takeIf { it > 0 } ?: runEnd(s, i)
        '[' -> linkAt(s, i)?.end ?: (i + 1)
        '<' -> TAG.matchAt(s, i)?.let { it.range.last + 1 } ?: (i + 1)
        else -> bareUrlEnd(s, i).takeIf { it > 0 } ?: (i + 1)
    }

    private fun runEnd(s: String, i: Int): Int {
        var e = i
        while (e < s.length && s[e] == s[i]) e++
        return e
    }

    /** A code span closes with a run of as many backticks as opened it, before the next blank line. */
    private fun codeSpanEnd(s: String, i: Int): Int {
        val open = runEnd(s, i)
        var j = open
        while (j < s.length) {
            when (s[j]) {
                '`' -> {
                    val e = runEnd(s, j)
                    if (e - j == open - i) return e
                    j = e
                }
                '\n' -> {
                    j++
                    var k = j
                    while (k < s.length && s[k] != '\n' && s[k].isWhitespace()) k++
                    if (k < s.length && s[k] == '\n') return -1
                }
                else -> j++
            }
        }
        return -1
    }

    /** End of the bare address starting at [i], without the punctuation of the sentence around it; -1 when none. */
    private fun bareUrlEnd(s: String, i: Int): Int {
        if (s[i] != 'h' && s[i] != 'H') return -1
        val scheme = when {
            s.startsWith("https://", i, ignoreCase = true) -> 8
            s.startsWith("http://", i, ignoreCase = true) -> 7
            else -> return -1
        }
        if (i > 0 && s[i - 1].isLetterOrDigit()) return -1
        val start = i + scheme
        var end = start
        while (end < s.length && !s[end].isWhitespace() && s[end] !in URL_STOP && !s.startsWith("**", end)) end++
        while (end > start) {
            val drop = when (val c = s[end - 1]) {
                '.', ',', ';', ':', '!', '?', '\'', '*' -> true
                ')' -> unbalanced(s, i, end, '(', ')')
                ']' -> unbalanced(s, i, end, '[', ']')
                '_', '~' -> i > 0 && s[i - 1] == c
                else -> false
            }
            if (!drop) break
            end--
        }
        return if (end > start) end else -1
    }

    private fun unbalanced(s: String, from: Int, to: Int, open: Char, close: Char): Boolean {
        var depth = 0
        for (k in from until to) if (s[k] == open) depth++ else if (s[k] == close) depth--
        return depth < 0
    }

    /** `[label](url "title")` starting at [i], which holds the `[`. */
    private fun linkAt(s: String, i: Int): LinkSource? {
        var depth = 0
        var j = i
        while (j < s.length) {
            when (s[j]) {
                '\\' -> j++
                '`' -> codeSpanEnd(s, j).let { if (it > 0) j = it - 1 }
                '[' -> depth++
                ']' -> if (--depth == 0) break
            }
            j++
        }
        if (j + 1 >= s.length || s[j + 1] != '(') return null
        val label = s.substring(i + 1, j)
        var k = skipSpace(s, j + 2)
        val url: String
        if (k < s.length && s[k] == '<') {
            val close = s.indexOf('>', k)
            if (close < 0) return null
            url = s.substring(k + 1, close)
            k = close + 1
        } else {
            val from = k
            var parens = 0
            while (k < s.length && !s[k].isWhitespace()) {
                if (s[k] == '(') parens++
                if (s[k] == ')' && parens-- == 0) break
                k++
            }
            url = s.substring(from, k)
        }
        k = skipSpace(s, k)
        if (k < s.length && (s[k] == '"' || s[k] == '\'')) {
            val close = s.indexOf(s[k], k + 1)
            if (close < 0) return null
            k = skipSpace(s, close + 1)
        }
        if (url.isBlank() || k >= s.length || s[k] != ')') return null
        return LinkSource(label, url, k + 1)
    }

    private fun skipSpace(s: String, from: Int): Int {
        var k = from
        while (k < s.length && s[k].isWhitespace()) k++
        return k
    }

    private fun parseInline(s: String, bold: Boolean, italic: Boolean, out: MutableList<Inline>) {
        val text = StringBuilder()
        fun flush() {
            if (text.isNotEmpty()) out += Inline.Plain(text.toString(), bold, italic)
            text.clear()
        }
        fun link(label: String, url: String) {
            flush()
            out += Inline.Link(label.ifBlank { url }, url)
        }
        var i = 0
        while (i < s.length) {
            val c = s[i]
            val end = atomEnd(s, i)
            when {
                c == '\\' && end == i + 2 -> text.append(s[i + 1])
                c == '`' && codeSpanEnd(s, i) > 0 -> {
                    flush()
                    val ticks = runEnd(s, i) - i
                    val body = s.substring(i + ticks, end - ticks).replace('\n', ' ')
                    val padded = body.length > 2 && body.startsWith(" ") && body.endsWith(" ") && body.isNotBlank()
                    out += Inline.Plain(if (padded) body.substring(1, body.length - 1) else body, bold, italic, code = true)
                }
                c == '!' && i + 1 < s.length && s[i + 1] == '[' && linkAt(s, i + 1) != null -> Unit // drawn as its link next
                c == '[' && end > i + 1 -> linkAt(s, i)?.let { link(labelText(it.label), it.url) }
                c == '<' && end > i + 1 -> {
                    val tag = s.substring(i, end)
                    val url = AUTOLINK.matchEntire(tag)?.groupValues?.get(1)
                    when {
                        url != null -> link(url, url)
                        LINE_BREAK.matches(tag) -> text.append('\n')
                        FORMAT_TAG.matches(tag) -> Unit
                        else -> text.append(tag)
                    }
                }
                end > i + 1 && (c == 'h' || c == 'H') -> s.substring(i, end).let { link(it, it) }
                c == '&' -> {
                    val entity = ENTITIES.entries.firstOrNull { s.startsWith(it.key, i) }
                    text.append(entity?.value ?: "&")
                    i += (entity?.key?.length ?: 1)
                    continue
                }
                c == '*' || c == '_' -> {
                    val open = runEnd(s, i)
                    val marks = open - i
                    val close = if (marks <= 3) closingMarks(s, i, open) else -1
                    if (close > 0) {
                        flush()
                        parseInline(s.substring(open, close), bold || marks >= 2, italic || marks != 2, out)
                        i = close + marks
                    } else {
                        text.append(s, i, open)
                        i = open
                    }
                    continue
                }
                else -> text.append(s, i, end)
            }
            i = end
        }
        flush()
    }

    private fun labelText(label: String): String =
        inline(label).joinToString("") { if (it is Inline.Link) it.label else (it as Inline.Plain).text }

    /** Where the emphasis opened by the marks in [from, open) closes, or -1 when they are ordinary characters. */
    private fun closingMarks(s: String, from: Int, open: Int): Int {
        val mark = s[from]
        val n = open - from
        if (open >= s.length || s[open].isWhitespace()) return -1
        if (mark == '_' && from > 0 && s[from - 1].isLetterOrDigit()) return -1
        var fallback = -1
        var j = open
        while (j < s.length) {
            if (s[j] != mark) {
                j = atomEnd(s, j)
                continue
            }
            val e = runEnd(s, j)
            val closes = !s[j - 1].isWhitespace() && (mark == '*' || e == s.length || !s[e].isLetterOrDigit())
            if (closes && e - j == n) return j
            // `**a *b***`: the inner mark closes first, the last two belong to this one.
            if (closes && e - j == 3 && n < 3 && fallback < 0) fallback = e - n
            j = e
        }
        return fallback
    }
}
