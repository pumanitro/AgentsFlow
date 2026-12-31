package com.peersflow.mobile.ui.main

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class MarkdownTest {
    private val game = "https://claude.ai/artifact/Awig5xs768i48h7YHJhpX7"
    private val preview = "https://claude.ai/artifact/QnqiXT67y6KyhEeyh2oKoE"
    private val table = """
        | What | Link |
        |---|---|
        | **The game** (public) | $game |
        | **Monster preview with training mode** (private to your account) | $preview |
    """.trimIndent()

    private fun same(md: String) = assertEquals(md, Markdown.autolink(md))
    private fun links(cell: String) = Markdown.inline(cell).filterIsInstance<Inline.Link>()

    // ---- blocks ----

    @Test fun screenshotTableBecomesOneTableWithLinks() {
        val t = Markdown.blocks(Markdown.autolink(table)).single() as MdBlock.Table
        assertEquals(listOf("What", "Link"), t.header)
        assertEquals(2, t.rows.size)
        assertEquals(listOf(Inline.Link(game, game)), Markdown.inline(t.rows[0][1]))
        assertEquals(listOf(Inline.Link(preview, preview)), Markdown.inline(t.rows[1][1]))
        assertEquals(
            listOf(Inline.Plain("The game", bold = true), Inline.Plain(" (public)")),
            Markdown.inline(t.rows[0][0]),
        )
    }

    @Test fun textTableTextKeepsOrder() {
        assertEquals(
            listOf(
                MdBlock.Text("Before."),
                MdBlock.Table(listOf("a", "b"), listOf(listOf("1", "2"))),
                MdBlock.Text("Between"),
                MdBlock.Table(listOf("c", "d"), listOf(listOf("3", "4"))),
                MdBlock.Text("- after\n- end"),
            ),
            Markdown.blocks("Before.\n\n| a | b |\n|---|---|\n| 1 | 2 |\nBetween\n\nc | d\n:-- | --:\n3 | 4\n\n- after\n- end"),
        )
    }

    @Test fun tableDirectlyUnderTextLine() {
        assertEquals(
            listOf(MdBlock.Text("Links:"), MdBlock.Table(listOf("a", "b"), emptyList())),
            Markdown.blocks("Links:\n| a | b |\n| :-: | --- |"),
        )
    }

    @Test fun markdownWithoutTableIsUnchanged() {
        for (md in listOf("", "\n\nhi  \n", "a | b\n\nc | d", "Title\n---\ntext", "a | b\n---\nc", "| a | b |\n|---|\n| 1 |")) {
            assertEquals(listOf(MdBlock.Text(md)), Markdown.blocks(md))
        }
    }

    @Test fun tableInsideCodeFenceStaysText() {
        for (md in listOf("```\n$table\n```", "~~~md\n$table\n~~~", "````\n```\n$table\n````", "```\n$table", "1. x\n\n    ```\n$table\n    ```")) {
            assertEquals(listOf(MdBlock.Text(md)), Markdown.blocks(md))
        }
        assertTrue(Markdown.blocks("```\ncode\n```\n$table").last() is MdBlock.Table)
    }

    @Test fun escapedPipeIsLiteral() {
        val t = Markdown.blocks("| a | b |\n|---|---|\n| x \\| y | `p \\| q` |").single() as MdBlock.Table
        assertEquals(listOf("x | y", "`p | q`"), t.rows[0])
    }

    @Test fun raggedRowsPadAndCut() {
        val t = Markdown.blocks("| a | b |\n|---|---|\n| 1 |\n| 1 | 2 | 3 |\n| | 2 |").single() as MdBlock.Table
        assertEquals(listOf(listOf("1", ""), listOf("1", "2"), listOf("", "2")), t.rows)
    }

    @Test fun windowsLineEndings() {
        assertEquals(
            listOf(MdBlock.Table(listOf("a", "b"), listOf(listOf("1", "2")))),
            Markdown.blocks("| a | b |\r\n|---|---|\r\n| 1 | 2 |\r\n"),
        )
    }

    // ---- autolink ----

    @Test fun autolinkBareAddress() {
        assertEquals("<https://example.org/a>", Markdown.autolink("https://example.org/a"))
        assertEquals("go to <http://example.org/a?b=1&c=2#d> now", Markdown.autolink("go to http://example.org/a?b=1&c=2#d now"))
        assertEquals("a <https://x.org>\nb <https://y.org>", Markdown.autolink("a https://x.org\nb https://y.org"))
    }

    @Test fun autolinkLeavesTrailingPunctuationOut() {
        for (p in listOf(".", ",", ";", ":", "!", "?", ")", ").", "...")) {
            assertEquals("see <https://example.org/a>$p", Markdown.autolink("see https://example.org/a$p"))
        }
        assertEquals("(<https://example.org/a>)", Markdown.autolink("(https://example.org/a)"))
        assertEquals("<https://en.wikipedia.org/wiki/Lisa_(name)>", Markdown.autolink("https://en.wikipedia.org/wiki/Lisa_(name)"))
        assertEquals("(<https://en.wikipedia.org/wiki/Lisa_(name)>).", Markdown.autolink("(https://en.wikipedia.org/wiki/Lisa_(name))."))
        assertEquals("**<https://example.org/a>**: x", Markdown.autolink("**https://example.org/a**: x"))
        assertEquals("|<https://example.org/a>|b|", Markdown.autolink("|https://example.org/a|b|"))
    }

    @Test fun autolinkLeavesCodeAlone() {
        same("run `curl https://example.org/a` now")
        same("``a ` https://example.org/a``")
        same("```\nhttps://example.org/a\n```")
        same("~~~\nhttps://example.org/a\n~~~")
        same("```\nhttps://example.org/a")
        same("Text:\n\n    https://example.org/a")
        assertEquals("a ` b <https://example.org/a>", Markdown.autolink("a ` b https://example.org/a"))
        assertEquals("```\nx\n```\n<https://example.org/a>", Markdown.autolink("```\nx\n```\nhttps://example.org/a"))
        assertEquals("- item\n\n    <https://example.org/a>", Markdown.autolink("- item\n\n    https://example.org/a"))
    }

    @Test fun autolinkLeavesExistingLinksAlone() {
        same("[x](https://example.org/a)")
        same("[x](https://example.org/a_(b) \"title\")")
        same("[https://example.org/a](https://example.org/a)")
        same("![pic](https://example.org/a.png)")
        same("[![pic](https://example.org/a.png)](https://example.org)")
        same("<https://example.org/a>")
        same("<a href=\"https://example.org/a\">x</a>")
        assertEquals("[ ] <https://example.org/a>", Markdown.autolink("[ ] https://example.org/a"))
        same(Markdown.autolink(table))
    }

    @Test fun autolinkWithoutAddressIsUnchanged() {
        same("")
        same("plain text, `code`, 1 < 2 and https:// alone\n")
    }

    // ---- inline ----

    @Test fun inlineStyles() {
        assertEquals(
            listOf(
                Inline.Plain("a "), Inline.Plain("b", bold = true), Inline.Plain(" "), Inline.Plain("c", italic = true),
                Inline.Plain(" "), Inline.Plain("d*e*", code = true), Inline.Plain(" f"),
            ),
            Markdown.inline("a **b** *c* `d*e*` f"),
        )
        assertEquals(listOf(Inline.Plain("x", bold = true), Inline.Plain("y", bold = true, italic = true)), Markdown.inline("**x*y***"))
        assertEquals(listOf(Inline.Plain("both", bold = true, italic = true)), Markdown.inline("***both***"))
        assertEquals(listOf(Inline.Plain("run", bold = true, code = true)), Markdown.inline("**`run`**"))
        assertEquals(listOf(Inline.Plain("snake_case_name, 2 * 3 * 4, a ` b")), Markdown.inline("snake_case_name, 2 * 3 * 4, a ` b"))
        assertEquals(listOf(Inline.Plain("a\nb")), Markdown.inline("a<br>b"))
        assertEquals(listOf(Inline.Plain("*a* & b")), Markdown.inline("\\*a\\* &amp; b"))
        assertEquals(emptyList<Inline>(), Markdown.inline(""))
    }

    @Test fun inlineLinks() {
        val url = "https://example.org/a_(b)"
        assertEquals(listOf(Inline.Link("the docs", url)), Markdown.inline("[the **docs**]($url)"))
        assertEquals(listOf(Inline.Link("docs", url)), Markdown.inline("**[docs]($url \"title\")**"))
        assertEquals(listOf(Inline.Link(url, url)), Markdown.inline("<$url>"))
        assertEquals(listOf(Inline.Plain("see "), Inline.Link(url, url), Inline.Plain(".")), Markdown.inline("see $url."))
        assertEquals(listOf("https://a.org", "https://b.org"), links("https://a.org, <https://b.org>").map { it.url })
        assertEquals(emptyList<Inline.Link>(), links("`https://a.org`"))
    }

    // ---- text for the clipboard ----

    @Test fun plainText() {
        assertEquals("The game (public)", Markdown.plain("**The game** (public)"))
        assertEquals(game, Markdown.plain("<$game>"))
        assertEquals(game, Markdown.plain(game))
        assertEquals("docs (https://example.org/a)", Markdown.plain("[docs](https://example.org/a)"))
        assertEquals("run npm i", Markdown.plain("run `npm i`"))
    }

    @Test fun tableText() {
        val t = Markdown.blocks(Markdown.autolink(table)).single() as MdBlock.Table
        assertEquals(
            "What\tLink\n" +
                "The game (public)\thttps://claude.ai/artifact/Awig5xs768i48h7YHJhpX7\n" +
                "Monster preview with training mode (private to your account)\thttps://claude.ai/artifact/QnqiXT67y6KyhEeyh2oKoE",
            Markdown.tableAsText(t),
        )
        // A line break or tab inside a cell must not split the row.
        assertEquals("a b\tc", Markdown.rowAsText(listOf("a<br>b", "c")))
    }

    // ---- column widths ----

    @Test fun columnsFillTheBubbleAndNeverPassIt() {
        assertEquals(listOf(100f, 200f), tableColumnWidths(listOf(50f, 50f), listOf(50f, 100f), 300f))
        assertEquals(listOf(50f, 250f), tableColumnWidths(listOf(50f, 100f), listOf(50f, 900f), 300f))
        val squeezed = tableColumnWidths(listOf(200f, 200f, 200f), listOf(300f, 300f, 300f), 300f)
        assertEquals(listOf(100f, 100f, 100f), squeezed)
    }
}
