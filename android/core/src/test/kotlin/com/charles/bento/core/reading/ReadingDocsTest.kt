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
}
