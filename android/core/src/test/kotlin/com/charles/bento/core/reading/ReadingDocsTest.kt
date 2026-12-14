package com.charles.bento.core.reading

import com.charles.bento.core.fielddoc.FieldDoc
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class ReadingDocsTest {
    @Test fun roundTripsFieldsAndProgress() {
        val doc = FieldDoc.newReadingItem(
            title = "Designing Data-Intensive Applications",
            source = "O'Reilly",
            author = "Martin Kleppmann",
            kind = ReadingItemKind.EBOOK,
            excerpt = "Reliable, scalable, and maintainable systems.",
            tags = listOf("systems", "databases"),
            wordCount = 11_000,
            minutes = 50,
            contentId = "ddia-body",
            saved = true,
            publishedAt = 1_000L,
            now = 2_000L,
        )
        doc.setReadingProgress(0.42, 3_000L)
        doc.setReadingPosition(18, 3_000L)
        doc.setReadingLastReadAt(3_000L, 3_000L)

        val item = ReadingItem.of(doc)
        assertEquals("Designing Data-Intensive Applications", item.title)
        assertEquals("Martin Kleppmann", item.author)
        assertEquals("Book", item.kindLabel)
        assertEquals(42, item.progressPercent)
        assertEquals(18, item.position)
        assertEquals(29, item.remainingMinutes)
        assertTrue(item.inProgress)
        assertEquals("ddia-body", item.effectiveContentId)
    }

    @Test fun filterAndSortPrioritizesInProgressThenSavedThenUnread() {
        fun mk(
            id: String,
            kind: String = ReadingItemKind.ARTICLE,
            progress: Double = 0.0,
            saved: Boolean = false,
            read: Boolean = false,
            archived: Boolean = false,
            pub: Long = 100L,
            lastRead: Long? = null,
        ): ReadingItem {
            val d = FieldDoc.newReadingItem(title = id, kind = kind, saved = saved, publishedAt = pub, id = id, now = pub)
            d.setReadingProgress(progress, pub + 1)
            d.setReadingRead(read, pub + 1)
            d.setReadingArchived(archived, pub + 1)
            d.setReadingLastReadAt(lastRead, pub + 1)
            return ReadingItem.of(d)
        }

        val items = listOf(
            mk("unread-old", pub = 100),
            mk("saved-item", saved = true, pub = 150),
            mk("active-book", kind = ReadingItemKind.EBOOK, progress = 0.35, pub = 50, lastRead = 500),
            mk("active-newer", progress = 0.12, pub = 60, lastRead = 900),
            mk("finished", progress = 1.0, read = true, pub = 400, lastRead = 800),
            mk("archived-item", archived = true, pub = 999),
        )

        val queue = ReadingFormat.filterAndSort(items, ReadingView.QUEUE)
        assertEquals(listOf("active-newer", "active-book", "saved-item", "unread-old"), queue.map { it.id })

        val books = ReadingFormat.filterAndSort(items, ReadingView.EBOOKS)
        assertEquals(listOf("active-book"), books.map { it.id })

        val archive = ReadingFormat.filterAndSort(items, ReadingView.ARCHIVE)
        assertEquals(listOf("archived-item"), archive.map { it.id })
    }

    @Test fun parsesHeadingsQuotesBulletsAndParagraphs() {
        val md = """
            # Chapter One

            First paragraph line one
            continues on line two.

            > A memorable quote.

            - First bullet
            - Second bullet

            ## Next Section

            Closing thought.
        """.trimIndent()
        val blocks = ReadingFormat.parseBlocks(md)
        assertEquals(
            listOf(
                ReadingBlock.Heading("Chapter One", 1),
                ReadingBlock.Paragraph("First paragraph line one continues on line two."),
                ReadingBlock.Quote("A memorable quote."),
                ReadingBlock.Bullet("First bullet"),
                ReadingBlock.Bullet("Second bullet"),
                ReadingBlock.Heading("Next Section", 2),
                ReadingBlock.Paragraph("Closing thought."),
            ),
            blocks,
        )
        val (words, mins) = ReadingFormat.estimateStats(md)
        assertTrue(words > 15)
        assertEquals(1, mins)
        assertFalse(ReadingFormat.makeExcerpt(md).startsWith("#"))
    }

    @Test fun paginatesLongParagraphsAndPreservesPositionAcrossFontChanges() {
        val longPara = (1..40).joinToString(" ") { "Sentence number $it describes a small detail of the House." }
        val blocks = listOf(
            ReadingBlock.Heading("Entry for the Seventh Day", 1),
            ReadingBlock.Paragraph(longPara),
            ReadingBlock.Paragraph("A brief closing note."),
        )
        val pages13 = ReadingPagination.paginate(blocks, widthDp = 320f, heightDp = 420f, fontSp = 13)
        assertTrue(pages13.size >= 2, "Expected multiple pages, got ${pages13.size}")
        // Every page has non-empty content and monotonic offsets
        for (i in pages13.indices) {
            assertTrue(pages13[i].blocks.isNotEmpty())
            assertEquals(i, pages13[i].index)
            assertEquals(pages13.size, pages13[i].total)
            if (i > 0) assertTrue(pages13[i].startOffset > pages13[i - 1].startOffset)
        }

        // Changing font size keeps the reader on the matching character offset
        val midOffset = pages13[1].startOffset + 10
        val pages16 = ReadingPagination.paginate(blocks, widthDp = 320f, heightDp = 420f, fontSp = 16)
        assertTrue(pages16.size >= pages13.size)
        val mappedIdx = ReadingPagination.pageIndexFor(pages16, charOffset = midOffset, position = 0, progress = 0.0)
        assertTrue(pages16[mappedIdx].startOffset <= midOffset)
        assertTrue(mappedIdx == pages16.lastIndex || pages16[mappedIdx + 1].startOffset > midOffset)

        // Folio-style progress-only item (charOffset=0, position=0, progress=0.5) lands in the middle
        val folioIdx = ReadingPagination.pageIndexFor(pages16, charOffset = 0, position = 0, progress = 0.5)
        assertTrue(folioIdx in 1 until pages16.size)
    }

    @Test fun scalesBudgetForHighDpiVirtualCanvasAndReservesFirstPageHeader() {
        val paras = (1..12).map { i ->
            ReadingBlock.Paragraph(
                "Paragraph $i continues the journal with careful observations of the tides, marble statues, " +
                    "and sunlit corridors stretching across the northern halls of the House."
            )
        }
        val b21 = ReadingPagination.budgetFor(widthDp = 538f, heightDp = 991f, fontSp = 21, horizMarginDp = 51f, chromeHeightDp = 182f)
        val b30 = ReadingPagination.budgetFor(widthDp = 538f, heightDp = 991f, fontSp = 30, horizMarginDp = 51f, chromeHeightDp = 182f)
        assertTrue(b30.charsPerLine < b21.charsPerLine, "Larger scaled font should reduce chars/line")
        assertTrue(b30.maxLines < b21.maxLines, "Larger scaled font should reduce lines/page")

        val plain = ReadingPagination.paginate(paras, b21.charsPerLine, b21.maxLines, firstPageHeaderLines = 0f)
        val withHeader = ReadingPagination.paginate(paras, b21.charsPerLine, b21.maxLines, firstPageHeaderLines = 3.8f)
        assertTrue(withHeader.first().endOffset < plain.first().endOffset, "First page header should reserve room on page 0")
    }
}
