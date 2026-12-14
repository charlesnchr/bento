package com.charles.bento.core.reading

import com.charles.bento.core.fielddoc.FieldDoc
import com.charles.bento.core.fielddoc.FieldDocCollectionSync
import com.charles.bento.core.fielddoc.FieldDocRepository
import com.charles.bento.core.json.JSONValue
import kotlin.math.roundToInt

/**
 * The `reading` collection: articles, ebooks, papers and feed items synced across devices
 * as field-clock documents (`{"type": "item", "fields": {…}, "clocks": {…}}`), so reading
 * progress and position merge cleanly per field without overwriting bookmarks or archive state.
 *
 * Full document text lives in `reading-content` (`GET /v1/c/reading-content/{contentId}`),
 * fetched lazily and cached locally on the device (or inline via `content` for short items).
 */
const val READING_COLLECTION = "reading"
const val READING_CONTENT_COLLECTION = "reading-content"
const val READING_WORDS_PER_MINUTE = 220

object ReadingKind {
    const val ITEM = "item"
}

object ReadingItemKind {
    const val ARTICLE = "article"
    const val EBOOK = "ebook"
    const val PAPER = "paper"
    const val FEED = "feed"
}

enum class ReadingView(val id: String, val label: String) {
    QUEUE("queue", "Reading"),
    SAVED("saved", "Saved"),
    EBOOKS("ebooks", "Books"),
    ARTICLES("articles", "Articles"),
    ALL("all", "Library"),
    ARCHIVE("archive", "Archive");

    companion object {
        fun fromId(id: String?): ReadingView = entries.firstOrNull { it.id == id } ?: QUEUE
    }
}

val FieldDoc.isReadingItem: Boolean get() = !deleted && type == ReadingKind.ITEM

val FieldDoc.readingTitle: String get() = fields["title"]?.string ?: ""
val FieldDoc.readingAuthor: String? get() = fields["author"]?.string?.takeIf { it.isNotBlank() }
val FieldDoc.readingSource: String get() = fields["source"]?.string ?: ""
val FieldDoc.readingItemKind: String get() = fields["kind"]?.string ?: ReadingItemKind.ARTICLE
val FieldDoc.readingUrl: String? get() = fields["url"]?.string?.takeIf { it.isNotBlank() }
val FieldDoc.readingExcerpt: String get() = fields["excerpt"]?.string ?: ""
val FieldDoc.readingTags: List<String>
    get() = (fields["tags"] as? JSONValue.Arr)?.items?.mapNotNull { it.string?.takeIf(String::isNotBlank) }.orEmpty()
val FieldDoc.readingWordCount: Int get() = (fields["wordCount"]?.int64 ?: 0L).toInt().coerceAtLeast(0)
val FieldDoc.readingMinutes: Int get() = (fields["minutes"]?.int64 ?: 1L).toInt().coerceAtLeast(1)
val FieldDoc.readingProgress: Double get() = (fields["progress"]?.double ?: 0.0).coerceIn(0.0, 1.0)
val FieldDoc.readingPosition: Int get() = (fields["position"]?.int64 ?: 0L).toInt().coerceAtLeast(0)
val FieldDoc.readingCharOffset: Int get() = (fields["charOffset"]?.int64 ?: 0L).toInt().coerceAtLeast(0)
val FieldDoc.readingSaved: Boolean get() = fields["saved"]?.bool ?: false
val FieldDoc.readingRead: Boolean get() = fields["read"]?.bool ?: false
val FieldDoc.readingArchived: Boolean get() = fields["archived"]?.bool ?: false
val FieldDoc.readingPublishedAt: Long get() = fields["publishedAt"]?.int64 ?: createdAt
val FieldDoc.readingLastReadAt: Long? get() = fields["lastReadAt"]?.int64
val FieldDoc.readingContentId: String? get() = fields["contentId"]?.string?.takeIf { it.isNotBlank() }
val FieldDoc.readingInlineContent: String? get() = fields["content"]?.string?.takeIf { it.isNotBlank() }

fun FieldDoc.setReadingTitle(v: String, at: Long? = null) = set("title", JSONValue.Str(v), at)
fun FieldDoc.setReadingAuthor(v: String?, at: Long? = null) = set("author", v?.let(JSONValue::Str) ?: JSONValue.Null, at)
fun FieldDoc.setReadingSource(v: String, at: Long? = null) = set("source", JSONValue.Str(v), at)
fun FieldDoc.setReadingItemKind(v: String, at: Long? = null) = set("kind", JSONValue.Str(v), at)
fun FieldDoc.setReadingUrl(v: String?, at: Long? = null) = set("url", v?.let(JSONValue::Str) ?: JSONValue.Null, at)
fun FieldDoc.setReadingExcerpt(v: String, at: Long? = null) = set("excerpt", JSONValue.Str(v), at)
fun FieldDoc.setReadingTags(v: List<String>, at: Long? = null) = set("tags", JSONValue.Arr(v.map(JSONValue::Str)), at)
fun FieldDoc.setReadingWordCount(v: Int, at: Long? = null) = set("wordCount", JSONValue.Number(v.coerceAtLeast(0).toDouble()), at)
fun FieldDoc.setReadingMinutes(v: Int, at: Long? = null) = set("minutes", JSONValue.Number(v.coerceAtLeast(1).toDouble()), at)
fun FieldDoc.setReadingProgress(v: Double, at: Long? = null) = set("progress", JSONValue.Number(v.coerceIn(0.0, 1.0)), at)
fun FieldDoc.setReadingPosition(v: Int, at: Long? = null) = set("position", JSONValue.Number(v.coerceAtLeast(0).toDouble()), at)
fun FieldDoc.setReadingCharOffset(v: Int, at: Long? = null) = set("charOffset", JSONValue.Number(v.coerceAtLeast(0).toDouble()), at)
fun FieldDoc.setReadingSaved(v: Boolean, at: Long? = null) = set("saved", JSONValue.Bool(v), at)
fun FieldDoc.setReadingRead(v: Boolean, at: Long? = null) = set("read", JSONValue.Bool(v), at)
fun FieldDoc.setReadingArchived(v: Boolean, at: Long? = null) = set("archived", JSONValue.Bool(v), at)
fun FieldDoc.setReadingPublishedAt(v: Long, at: Long? = null) = set("publishedAt", JSONValue.Number(v.toDouble()), at)
fun FieldDoc.setReadingLastReadAt(v: Long?, at: Long? = null) =
    set("lastReadAt", v?.let { JSONValue.Number(it.toDouble()) } ?: JSONValue.Null, at)
fun FieldDoc.setReadingContentId(v: String?, at: Long? = null) = set("contentId", v?.let(JSONValue::Str) ?: JSONValue.Null, at)
fun FieldDoc.setReadingInlineContent(v: String?, at: Long? = null) = set("content", v?.let(JSONValue::Str) ?: JSONValue.Null, at)

fun FieldDoc.Companion.newReadingItem(
    title: String,
    source: String = "",
    author: String? = null,
    kind: String = ReadingItemKind.ARTICLE,
    url: String? = null,
    excerpt: String = "",
    tags: List<String> = emptyList(),
    wordCount: Int = 0,
    minutes: Int = 1,
    contentId: String? = null,
    inlineContent: String? = null,
    saved: Boolean = false,
    publishedAt: Long? = null,
    id: String = java.util.UUID.randomUUID().toString().uppercase(),
    now: Long = FieldDoc.now(),
): FieldDoc {
    val d = FieldDoc(type = ReadingKind.ITEM, id = id, createdAt = now)
    d.setReadingTitle(title.ifBlank { "Untitled" }, now)
    d.setReadingAuthor(author, now)
    d.setReadingSource(source, now)
    d.setReadingItemKind(kind, now)
    d.setReadingUrl(url, now)
    d.setReadingExcerpt(excerpt, now)
    d.setReadingTags(tags, now)
    d.setReadingWordCount(wordCount, now)
    d.setReadingMinutes(minutes, now)
    d.setReadingProgress(0.0, now)
    d.setReadingPosition(0, now)
    d.setReadingSaved(saved, now)
    d.setReadingRead(false, now)
    d.setReadingArchived(false, now)
    d.setReadingPublishedAt(publishedAt ?: now, now)
    d.setReadingLastReadAt(null, now)
    d.setReadingContentId(contentId, now)
    if (!inlineContent.isNullOrBlank()) d.setReadingInlineContent(inlineContent, now)
    d.updatedAt = now
    return d
}

/** A reading item as the library, reader and widget see it. */
data class ReadingItem(
    val id: String,
    val title: String,
    val author: String?,
    val source: String,
    val kind: String,
    val url: String?,
    val excerpt: String,
    val tags: List<String>,
    val wordCount: Int,
    val minutes: Int,
    val progress: Double,
    val position: Int,
    val charOffset: Int = 0,
    val saved: Boolean,
    val read: Boolean,
    val archived: Boolean,
    val publishedAt: Long,
    val lastReadAt: Long?,
    val contentId: String?,
    val inlineContent: String?,
    val createdAt: Long,
    val updatedAt: Long,
) {
    val inProgress: Boolean get() = !read && !archived && progress in 0.01..0.97
    val progressPercent: Int get() = (progress.coerceIn(0.0, 1.0) * 100.0).roundToInt()
    val remainingMinutes: Int
        get() = if (read || progress >= 0.98) 0
        else maxOf(1, (minutes * (1.0 - progress.coerceIn(0.0, 1.0))).roundToInt())

    val kindLabel: String
        get() = when (kind) {
            ReadingItemKind.EBOOK -> "Book"
            ReadingItemKind.PAPER -> "Paper"
            ReadingItemKind.FEED -> "Feed"
            else -> "Article"
        }

    val effectiveContentId: String get() = contentId ?: id

    companion object {
        fun of(d: FieldDoc) = ReadingItem(
            id = d.id,
            title = d.readingTitle.ifBlank { "Untitled" },
            author = d.readingAuthor,
            source = d.readingSource,
            kind = d.readingItemKind,
            url = d.readingUrl,
            excerpt = d.readingExcerpt,
            tags = d.readingTags,
            wordCount = d.readingWordCount,
            minutes = d.readingMinutes,
            progress = d.readingProgress,
            position = d.readingPosition,
            charOffset = d.readingCharOffset,
            saved = d.readingSaved,
            read = d.readingRead,
            archived = d.readingArchived,
            publishedAt = d.readingPublishedAt,
            lastReadAt = d.readingLastReadAt,
            contentId = d.readingContentId,
            inlineContent = d.readingInlineContent,
            createdAt = d.createdAt,
            updatedAt = d.updatedAt,
        )
    }
}

sealed interface ReadingBlock {
    data class Heading(val text: String, val level: Int) : ReadingBlock
    data class Quote(val text: String) : ReadingBlock
    data class Bullet(val text: String) : ReadingBlock
    data class Paragraph(val text: String) : ReadingBlock
}

object ReadingFormat {
    /** Deterministic word count and reading time at 220 wpm (minimum 1 minute). */
    fun estimateStats(content: String): Pair<Int, Int> {
        val words = content.trim().split(Regex("\\s+")).count { it.isNotEmpty() }
        val minutes = maxOf(1, (words.toDouble() / READING_WORDS_PER_MINUTE).roundToInt())
        return words to minutes
    }

    fun makeExcerpt(content: String, maxChars: Int = 200): String {
        val blocks = parseBlocks(content)
        val first = blocks.firstOrNull { it is ReadingBlock.Paragraph && it.text.length >= 25 }
            ?: blocks.firstOrNull { it is ReadingBlock.Paragraph }
            ?: blocks.firstOrNull()
        val raw = when (first) {
            is ReadingBlock.Paragraph -> first.text
            is ReadingBlock.Quote -> first.text
            is ReadingBlock.Bullet -> first.text
            is ReadingBlock.Heading -> first.text
            null -> ""
        }.replace(Regex("\\s+"), " ").trim()
        return if (raw.length > maxChars) raw.take(maxChars - 1).trimEnd() + "…" else raw
    }

    /** Splits markdown/plain prose into display blocks whose indices anchor synced reading position. */
    fun parseBlocks(content: String): List<ReadingBlock> {
        val out = ArrayList<ReadingBlock>()
        val para = StringBuilder()
        fun flushPara() {
            val s = para.toString().trim()
            para.clear()
            if (s.isNotEmpty()) out.add(ReadingBlock.Paragraph(s))
        }
        for (rawLine in content.replace("\r\n", "\n").split('\n')) {
            val line = rawLine.trim()
            if (line.isEmpty()) {
                flushPara()
                continue
            }
            val heading = Regex("^(#{1,4})\\s+(.+)$").matchEntire(line)
            if (heading != null) {
                flushPara()
                out.add(ReadingBlock.Heading(heading.groupValues[2].trim(), heading.groupValues[1].length))
                continue
            }
            if (line.startsWith("> ")) {
                flushPara()
                out.add(ReadingBlock.Quote(line.removePrefix("> ").trim()))
                continue
            }
            if (line.startsWith("- ") || line.startsWith("* ") || line.startsWith("• ")) {
                flushPara()
                out.add(ReadingBlock.Bullet(line.drop(2).trim()))
                continue
            }
            if (para.isNotEmpty()) para.append(' ')
            para.append(line)
        }
        flushPara()
        return out
    }

    /** Filters by [view] and optional search [query], ranking active in-progress items first. */
    fun filterAndSort(items: List<ReadingItem>, view: ReadingView, query: String = ""): List<ReadingItem> {
        val q = query.trim().lowercase()
        val filtered = items.filter { item ->
            val inView = when (view) {
                ReadingView.QUEUE -> !item.archived && (!item.read || item.inProgress)
                ReadingView.SAVED -> !item.archived && item.saved
                ReadingView.EBOOKS -> !item.archived && item.kind == ReadingItemKind.EBOOK
                ReadingView.ARTICLES -> !item.archived && item.kind != ReadingItemKind.EBOOK
                ReadingView.ALL -> !item.archived
                ReadingView.ARCHIVE -> item.archived
            }
            if (!inView) return@filter false
            if (q.isEmpty()) true
            else item.title.lowercase().contains(q) ||
                item.source.lowercase().contains(q) ||
                (item.author?.lowercase()?.contains(q) == true) ||
                item.excerpt.lowercase().contains(q) ||
                item.tags.any { it.lowercase().contains(q) }
        }
        return filtered.sortedWith(
            compareBy<ReadingItem>(
                {
                    when {
                        it.inProgress -> 0
                        !it.read && it.saved -> 1
                        !it.read -> 2
                        else -> 3
                    }
                },
                { -(if (it.inProgress || it.read) (it.lastReadAt ?: it.updatedAt) else it.publishedAt) },
                { -it.createdAt },
            ),
        )
    }
}

fun readingLabel(d: FieldDoc): String = FieldDocCollectionSync.shortLabel(d.readingTitle)

fun readingCollectionSync(repo: FieldDocRepository): FieldDocCollectionSync =
    FieldDocCollectionSync(READING_COLLECTION, repo, ::readingLabel)

/** One rendered page inside an inline e-reader surface (e.g. the home-screen Reading widget). */
data class ReadingPage(
    val index: Int,
    val total: Int,
    val startOffset: Int,
    val endOffset: Int,
    val startBlock: Int,
    val blocks: List<ReadingBlock>,
) {
    val progress: Double
        get() = if (total <= 1) 1.0 else (index.toDouble() / (total - 1).toDouble()).coerceIn(0.0, 1.0)

    val displayPercent: Int
        get() = if (total <= 1) 100 else (((index + 1).toDouble() / total.toDouble()) * 100.0).roundToInt().coerceIn(1, 100)
}

/**
 * Line-aware pagination for widget reading. Estimates how many wrapped lines fit inside a
 * widget of `(widthDp, heightDp)` at `fontSp`, splits overlong paragraphs at sentence or word
 * boundaries, and preserves exact character offsets so resizing or changing font size keeps
 * the reader on the same sentence.
 */
object ReadingPagination {
    data class LayoutBudget(val charsPerLine: Int, val maxLines: Float)

    fun budgetFor(
        widthDp: Float,
        heightDp: Float,
        fontSp: Int,
        horizMarginDp: Float = 36f,
        chromeHeightDp: Float = 122f,
        serif: Boolean = true,
    ): LayoutBudget {
        val sp = fontSp.coerceIn(10, 36)
        val bodyWidth = (widthDp - horizMarginDp).coerceAtLeast(130f)
        val bodyHeight = (heightDp - chromeHeightDp).coerceAtLeast(90f)
        // Calibrated against Android TextView (Noto Serif ~0.49em / 1.34em, Roboto ~0.46em / 1.29em).
        val charEm = if (serif) 0.49f else 0.46f
        val lineHeightEm = if (serif) 1.34f else 1.29f
        val charsPerLine = (bodyWidth / (sp * charEm)).toInt().coerceIn(22, 110)
        val lineHeightDp = sp * lineHeightEm
        val maxLines = ((bodyHeight / lineHeightDp) * 0.92f).coerceAtLeast(4f)
        return LayoutBudget(charsPerLine, maxLines)
    }

    fun paginate(
        blocks: List<ReadingBlock>,
        widthDp: Float,
        heightDp: Float,
        fontSp: Int,
        firstPageHeaderLines: Float = 0f,
    ): List<ReadingPage> {
        val b = budgetFor(widthDp, heightDp, fontSp)
        return paginate(blocks, b.charsPerLine, b.maxLines, firstPageHeaderLines)
    }

    fun paginate(
        blocks: List<ReadingBlock>,
        charsPerLine: Int,
        maxLines: Float,
        firstPageHeaderLines: Float = 0f,
    ): List<ReadingPage> {
        if (blocks.isEmpty()) {
            return listOf(ReadingPage(0, 1, 0, 0, 0, emptyList()))
        }
        val safeCpl = charsPerLine.coerceAtLeast(18)
        val safeMaxLines = maxLines.coerceAtLeast(3f)
        val paraGap = 0.48f

        data class DraftPage(val startOffset: Int, var endOffset: Int, val startBlock: Int, val blocks: MutableList<ReadingBlock>)

        val pages = ArrayList<DraftPage>()
        var curBlocks = ArrayList<ReadingBlock>()
        var curLines = firstPageHeaderLines.coerceIn(0f, (safeMaxLines - 3f).coerceAtLeast(0f))
        var pageStartOffset = 0
        var pageStartBlock = 0
        var globalOffset = 0

        fun flush(endOffset: Int) {
            if (curBlocks.isEmpty()) return
            pages.add(DraftPage(pageStartOffset, endOffset, pageStartBlock, curBlocks))
            curBlocks = ArrayList()
            curLines = 0f
        }

        fun blockText(b: ReadingBlock): String = when (b) {
            is ReadingBlock.Heading -> b.text
            is ReadingBlock.Quote -> b.text
            is ReadingBlock.Bullet -> b.text
            is ReadingBlock.Paragraph -> b.text
        }

        fun rebuildBlock(template: ReadingBlock, text: String): ReadingBlock = when (template) {
            is ReadingBlock.Heading -> ReadingBlock.Heading(text, template.level)
            is ReadingBlock.Quote -> ReadingBlock.Quote(text)
            is ReadingBlock.Bullet -> ReadingBlock.Bullet(text)
            is ReadingBlock.Paragraph -> ReadingBlock.Paragraph(text)
        }

        fun blockCost(b: ReadingBlock, text: String): Float = when (b) {
            is ReadingBlock.Heading -> wrappedLines(text, (safeCpl * 0.86f).toInt().coerceAtLeast(14)) * 1.25f + 0.65f
            is ReadingBlock.Quote -> wrappedLines(text, (safeCpl - 4).coerceAtLeast(14)) + paraGap
            is ReadingBlock.Bullet -> wrappedLines("• $text", safeCpl) + 0.35f
            is ReadingBlock.Paragraph -> wrappedLines(text, safeCpl) + paraGap
        }

        for ((blockIdx, block) in blocks.withIndex()) {
            val fullText = blockText(block)
            var remaining = fullText
            var pieceOffset = globalOffset

            while (remaining.isNotEmpty()) {
                val cost = blockCost(block, remaining)
                if (curBlocks.isEmpty()) {
                    pageStartOffset = pieceOffset
                    pageStartBlock = blockIdx
                }
                if (curLines + cost <= safeMaxLines) {
                    curBlocks.add(rebuildBlock(block, remaining))
                    curLines += cost
                    pieceOffset += remaining.length
                    remaining = ""
                    break
                }
                // Headings should stay with the start of the following text when possible.
                if (block is ReadingBlock.Heading && curBlocks.isNotEmpty()) {
                    flush(pieceOffset)
                    continue
                }
                val availLines = safeMaxLines - curLines - paraGap
                // Turn the page cleanly only when nearly full or too little room remains for a readable slice.
                if (curBlocks.isNotEmpty() && (availLines < 2.2f || curLines >= safeMaxLines * 0.90f)) {
                    flush(pieceOffset)
                    continue
                }
                val targetLines = availLines.coerceAtLeast(2f).toInt()
                val effCpl = when (block) {
                    is ReadingBlock.Quote -> (safeCpl - 4).coerceAtLeast(14)
                    is ReadingBlock.Heading -> (safeCpl * 0.86f).toInt().coerceAtLeast(14)
                    else -> safeCpl
                }
                val splitAt = takeForLines(remaining, effCpl, targetLines)
                if (splitAt <= 0 || splitAt >= remaining.length) {
                    // Couldn't split smaller: put it on its own page and move on.
                    if (curBlocks.isNotEmpty()) {
                        flush(pieceOffset)
                        pageStartOffset = pieceOffset
                        pageStartBlock = blockIdx
                    }
                    curBlocks.add(rebuildBlock(block, remaining))
                    pieceOffset += remaining.length
                    flush(pieceOffset)
                    remaining = ""
                    break
                }
                val head = remaining.substring(0, splitAt).trimEnd()
                val tail = remaining.substring(splitAt).trimStart()
                val consumed = remaining.length - tail.length
                if (head.isNotEmpty()) {
                    curBlocks.add(rebuildBlock(block, head))
                }
                pieceOffset += consumed
                flush(pieceOffset)
                remaining = tail
            }
            globalOffset += fullText.length + 1
        }
        flush(globalOffset)

        val total = pages.size
        return pages.mapIndexed { idx, p ->
            ReadingPage(
                index = idx,
                total = total,
                startOffset = p.startOffset,
                endOffset = p.endOffset,
                startBlock = p.startBlock,
                blocks = p.blocks,
            )
        }
    }

    /** Resolves which page to display from synced `(charOffset, position, progress)`. */
    fun pageIndexFor(pages: List<ReadingPage>, charOffset: Int, position: Int, progress: Double): Int {
        if (pages.size <= 1) return 0
        if (charOffset > 0) {
            val hit = pages.indexOfLast { it.startOffset <= charOffset }
            if (hit >= 0) return hit
        }
        if (position > 0) {
            val hit = pages.indexOfLast { it.startBlock <= position }
            if (hit >= 0) return hit
        }
        if (progress > 0.01) {
            return ((pages.size - 1) * progress.coerceIn(0.0, 1.0)).roundToInt().coerceIn(0, pages.lastIndex)
        }
        return 0
    }

    /** Counts wrapped lines by word boundaries. */
    fun wrappedLines(text: String, charsPerLine: Int): Int {
        if (text.isEmpty()) return 0
        val cpl = charsPerLine.coerceAtLeast(10)
        var lines = 1
        var col = 0
        var i = 0
        val n = text.length
        while (i < n) {
            while (i < n && text[i] == ' ') i++
            if (i >= n) break
            var end = i
            while (end < n && text[end] != ' ') end++
            val wordLen = end - i
            if (col == 0) {
                if (wordLen > cpl) {
                    lines += (wordLen - 1) / cpl
                    col = ((wordLen - 1) % cpl) + 1
                } else {
                    col = wordLen
                }
            } else if (col + 1 + wordLen <= cpl) {
                col += 1 + wordLen
            } else {
                lines++
                if (wordLen > cpl) {
                    lines += (wordLen - 1) / cpl
                    col = ((wordLen - 1) % cpl) + 1
                } else {
                    col = wordLen
                }
            }
            i = end
        }
        return lines
    }

    /** Finds a clean sentence or word split point fitting within [maxLines] lines. */
    private fun takeForLines(text: String, charsPerLine: Int, maxLines: Int): Int {
        val cpl = charsPerLine.coerceAtLeast(10)
        val limit = maxLines.coerceAtLeast(1)
        var lines = 1
        var col = 0
        var i = 0
        var lastWordEnd = 0
        var lastSentenceEnd = 0
        val n = text.length
        while (i < n) {
            while (i < n && text[i] == ' ') i++
            if (i >= n) break
            var end = i
            while (end < n && text[end] != ' ') end++
            val wordLen = end - i
            var nextLines = lines
            var nextCol = col
            if (nextCol == 0) {
                if (wordLen > cpl) {
                    nextLines += (wordLen - 1) / cpl
                    nextCol = ((wordLen - 1) % cpl) + 1
                } else {
                    nextCol = wordLen
                }
            } else if (nextCol + 1 + wordLen <= cpl) {
                nextCol += 1 + wordLen
            } else {
                nextLines++
                if (wordLen > cpl) {
                    nextLines += (wordLen - 1) / cpl
                    nextCol = ((wordLen - 1) % cpl) + 1
                } else {
                    nextCol = wordLen
                }
            }
            if (nextLines > limit) break
            lines = nextLines
            col = nextCol
            lastWordEnd = end
            val lastChar = text[end - 1]
            if (lastChar == '.' || lastChar == '!' || lastChar == '?' || lastChar == '”' || lastChar == '"') {
                lastSentenceEnd = end
            }
            i = end
        }
        if (lastWordEnd == 0) return minOf(n, cpl * limit)
        // Prefer a sentence break if it uses at least 60% of the available space.
        return if (lastSentenceEnd >= (lastWordEnd * 0.6f).toInt()) lastSentenceEnd else lastWordEnd
    }
}
