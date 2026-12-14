package com.charles.bento.reading

import android.content.Context
import android.text.Html
import com.charles.bento.core.fielddoc.FieldDoc
import com.charles.bento.core.reading.READING_COLLECTION
import com.charles.bento.core.reading.READING_CONTENT_COLLECTION
import com.charles.bento.core.reading.ReadingFormat
import com.charles.bento.core.reading.ReadingItem
import com.charles.bento.core.reading.ReadingItemKind
import com.charles.bento.core.reading.ReadingPage
import com.charles.bento.core.reading.ReadingPagination
import com.charles.bento.core.reading.ReadingView
import com.charles.bento.core.reading.isReadingItem
import com.charles.bento.core.reading.newReadingItem
import com.charles.bento.core.reading.readingArchived
import com.charles.bento.core.reading.readingCharOffset
import com.charles.bento.core.reading.readingPosition
import com.charles.bento.core.reading.readingProgress
import com.charles.bento.core.reading.readingRead
import com.charles.bento.core.reading.readingSaved
import com.charles.bento.core.reading.readingCollectionSync
import com.charles.bento.core.reading.setReadingArchived
import com.charles.bento.core.reading.setReadingCharOffset
import com.charles.bento.core.reading.setReadingLastReadAt
import com.charles.bento.core.reading.setReadingPosition
import com.charles.bento.core.reading.setReadingProgress
import com.charles.bento.core.reading.setReadingRead
import com.charles.bento.core.reading.setReadingSaved
import com.charles.bento.data.FieldDocStore
import com.charles.bento.settings.Prefs
import com.charles.bento.sync.SyncHub
import com.charles.bento.widget.Widgets
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.io.File
import java.net.URI
import java.util.UUID
import java.util.concurrent.TimeUnit
import kotlin.math.abs

/**
 * The Reading module: library items (articles, ebooks, papers, feeds) in `reading.db`,
 * synced live as the `reading` field-doc collection so reading position and progress stay
 * in sync across devices, with full document bodies fetched lazily from `reading-content`
 * and cached locally.
 */
class ReadingModule(
    private val context: Context,
    private val prefs: Prefs,
    private val hub: SyncHub,
    http: OkHttpClient,
    private val engine: CoroutineDispatcher,
) {
    val store = FieldDocStore(context, DB_FILE)
    val sync = readingCollectionSync(store)
    val connection = hub.register(sync)
    val docs: StateFlow<List<FieldDoc>> = store.docs

    private val client = http.newBuilder()
        .readTimeout(20, TimeUnit.SECONDS)
        .callTimeout(25, TimeUnit.SECONDS)
        .build()

    private val cacheDir = File(context.filesDir, CONTENT_DIR).apply { mkdirs() }
    private val json = Json { ignoreUnknownKeys = true }
    private val memContent = object : LinkedHashMap<String, String>(6, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, String>?): Boolean = size > 4
    }
    private data class PageCacheKey(
        val contentId: String,
        val length: Int,
        val charsPerLine: Int,
        val maxLinesTenths: Int,
        val headerLinesTenths: Int,
    )
    private val memPages = object : LinkedHashMap<PageCacheKey, List<ReadingPage>>(6, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<PageCacheKey, List<ReadingPage>>?): Boolean = size > 4
    }

    init {
        store.onChange = { _, remote -> if (remote) Widgets.refresh(context) }
    }

    /** Snapshot query safe from any thread (UI and widgets). */
    fun items(view: ReadingView, query: String = ""): List<ReadingItem> {
        val all = docs.value.filter { it.isReadingItem }.map(ReadingItem::of)
        return ReadingFormat.filterAndSort(all, view, query)
    }

    fun item(id: String): ReadingItem? =
        docs.value.firstOrNull { it.id == id && it.isReadingItem }?.let(ReadingItem::of)

    /** Returns already-cached body text without network I/O (safe inside widget composition). */
    fun cachedContent(item: ReadingItem): String? {
        item.inlineContent?.takeIf { it.isNotBlank() }?.let { return it }
        val cid = item.effectiveContentId
        synchronized(memContent) { memContent[cid] }?.let { return it }
        val file = cacheFile(cid)
        if (!file.isFile || file.length() <= 0L) return null
        return runCatching { file.readText() }.getOrNull()?.also { text ->
            synchronized(memContent) { memContent[cid] = text }
        }
    }

    /** Cached line-aware pagination for inline widget reading (sub-ms on page turns). */
    fun pagesFor(
        item: ReadingItem,
        content: String,
        widthDp: Float,
        heightDp: Float,
        fontSp: Int,
        horizMarginDp: Float = 36f,
        chromeHeightDp: Float = 122f,
        serif: Boolean = true,
        firstPageHeaderLines: Float = 0f,
    ): List<ReadingPage> {
        val budget = ReadingPagination.budgetFor(widthDp, heightDp, fontSp, horizMarginDp, chromeHeightDp, serif)
        val key = PageCacheKey(
            item.effectiveContentId,
            content.length,
            budget.charsPerLine,
            (budget.maxLines * 10f).toInt(),
            (firstPageHeaderLines * 10f).toInt(),
        )
        synchronized(memPages) { memPages[key] }?.let { return it }
        val pages = ReadingPagination.paginate(
            ReadingFormat.parseBlocks(content),
            budget.charsPerLine,
            budget.maxLines,
            firstPageHeaderLines,
        )
        synchronized(memPages) { memPages[key] = pages }
        return pages
    }

    /** Loads the document body from inline content, local cache, or the Bento sync server. */
    suspend fun loadContent(item: ReadingItem): Result<String> = withContext(Dispatchers.IO) {
        cachedContent(item)?.let { return@withContext Result.success(it) }
        val cid = item.effectiveContentId
        val file = cacheFile(cid)
        val ep = hub.endpointNow()
            ?: return@withContext Result.failure(IllegalStateException("Pair with a Bento sync server to download reading content"))
        runCatching {
            val req = Request.Builder()
                .url("${ep.server.trimEnd('/')}/v1/c/$READING_CONTENT_COLLECTION/$cid")
                .header("Authorization", "Bearer ${ep.token}")
                .get()
                .build()
            client.newCall(req).execute().use { resp ->
                if (resp.code == 404) error("Document body not found on server")
                if (!resp.isSuccessful) error("Server returned ${resp.code}")
                val raw = resp.body.string()
                val body = json.parseToJsonElement(raw).jsonObject["doc"]?.jsonObject?.get("body")?.jsonPrimitive?.content
                    ?: error("Unexpected content response")
                cacheDir.mkdirs()
                file.writeText(body)
                synchronized(memContent) { memContent[cid] = body }
                body
            }
        }
    }

    /** Updates synced reading position and progress; auto-marks read near the end. */
    suspend fun saveProgress(id: String, position: Int, progress: Double, charOffset: Int? = null) {
        val clampedPos = position.coerceAtLeast(0)
        val clampedProg = progress.coerceIn(0.0, 1.0)
        val clampedOffset = charOffset?.coerceAtLeast(0)
        withContext(engine) {
            val doc = store.doc(id)?.takeIf { it.isReadingItem } ?: return@withContext
            val posChanged = doc.readingPosition != clampedPos
            val offsetChanged = clampedOffset != null && doc.readingCharOffset != clampedOffset
            val progChanged = abs(doc.readingProgress - clampedProg) >= 0.005
            val reachedEnd = clampedProg >= 0.96 && !doc.readingRead
            if (!posChanged && !offsetChanged && !progChanged && !reachedEnd) return@withContext
            val now = FieldDoc.now()
            doc.setReadingPosition(clampedPos, now)
            if (clampedOffset != null) doc.setReadingCharOffset(clampedOffset, now)
            doc.setReadingProgress(clampedProg, now)
            doc.setReadingLastReadAt(now, now)
            if (reachedEnd) doc.setReadingRead(true, now)
            doc.updatedAt = now
            doc.device = prefs.deviceName.value
            doc.dirty = true
            store.save(doc, remote = false)
            hub.localChange(READING_COLLECTION)
            Widgets.refresh(context)
        }
    }

    suspend fun toggleSaved(id: String) = mutate(id) { doc, now ->
        doc.setReadingSaved(!doc.readingSaved, now)
    }

    suspend fun toggleRead(id: String) = mutate(id) { doc, now ->
        val next = !doc.readingRead
        doc.setReadingRead(next, now)
        if (next && doc.readingProgress < 0.99) doc.setReadingProgress(1.0, now)
        if (!next && doc.readingProgress >= 0.96) {
            doc.setReadingProgress(0.0, now)
            doc.setReadingPosition(0, now)
        }
        doc.setReadingLastReadAt(now, now)
    }

    suspend fun toggleArchived(id: String) = mutate(id) { doc, now ->
        doc.setReadingArchived(!doc.readingArchived, now)
    }

    suspend fun delete(id: String) = withContext(engine) {
        val doc = store.doc(id) ?: return@withContext
        val now = FieldDoc.now()
        doc.deleted = true
        doc.updatedAt = now
        doc.device = prefs.deviceName.value
        doc.dirty = true
        store.save(doc, remote = false)
        hub.localChange(READING_COLLECTION)
        Widgets.refresh(context)
    }

    /** Fetches an article URL, extracts clean prose, uploads content when paired, and saves the reading item. */
    suspend fun addFromUrl(rawUrl: String): Result<ReadingItem> = withContext(Dispatchers.IO) {
        val trimmed = rawUrl.trim()
        val uri = runCatching { URI(trimmed) }.getOrNull()
        val scheme = uri?.scheme?.lowercase()
        if (scheme != "http" && scheme != "https") {
            return@withContext Result.failure(IllegalArgumentException("Enter an http:// or https:// URL"))
        }
        val fetched = runCatching {
            val req = Request.Builder()
                .url(trimmed)
                .header("User-Agent", "BentoReading/1.0")
                .get()
                .build()
            client.newCall(req).execute().use { resp ->
                if (!resp.isSuccessful) error("HTTP ${resp.code}")
                val bytes = resp.body.byteStream().use { stream ->
                    val buf = ByteArray(MAX_FETCH_BYTES)
                    var total = 0
                    while (total < buf.size) {
                        val n = stream.read(buf, total, buf.size - total)
                        if (n <= 0) break
                        total += n
                    }
                    buf.copyOf(total)
                }
                String(bytes, Charsets.UTF_8)
            }
        }.getOrElse { return@withContext Result.failure(it) }

        val extracted = extractHtmlArticle(fetched)
        val source = (uri.host ?: "").removePrefix("www.")
        addText(
            title = extracted.title,
            source = source,
            kind = ReadingItemKind.ARTICLE,
            content = extracted.content,
            url = trimmed,
            author = extracted.author,
            excerptOverride = extracted.excerpt,
        )
    }

    /** Adds an article or ebook directly from text/markdown content. */
    suspend fun addText(
        title: String,
        source: String,
        kind: String,
        content: String,
        url: String? = null,
        author: String? = null,
        excerptOverride: String? = null,
        saved: Boolean = false,
    ): Result<ReadingItem> = withContext(Dispatchers.IO) {
        val cleanContent = content.trim()
        if (cleanContent.isEmpty()) return@withContext Result.failure(IllegalArgumentException("Document content is empty"))
        val id = UUID.randomUUID().toString().uppercase()
        val contentId = "$id-body"
        val (words, minutes) = ReadingFormat.estimateStats(cleanContent)
        val excerpt = excerptOverride?.takeIf { it.isNotBlank() } ?: ReadingFormat.makeExcerpt(cleanContent)

        cacheDir.mkdirs()
        cacheFile(contentId).writeText(cleanContent)

        // Upload body to reading-content if paired (best effort; kept inline fallback if small and upload fails).
        var uploaded = false
        hub.endpointNow()?.let { ep ->
            val now = FieldDoc.now()
            val payload = buildJsonObject {
                put("id", JsonPrimitive(contentId))
                put("collection", JsonPrimitive(READING_CONTENT_COLLECTION))
                put("body", JsonPrimitive(cleanContent))
                put("created_at", JsonPrimitive(now))
                put("updated_at", JsonPrimitive(now))
                put("deleted", JsonPrimitive(false))
                put("device", JsonPrimitive(prefs.deviceName.value))
                put("meta", JsonObject(emptyMap()))
            }.toString()
            val req = Request.Builder()
                .url("${ep.server.trimEnd('/')}/v1/c/$READING_CONTENT_COLLECTION/$contentId")
                .header("Authorization", "Bearer ${ep.token}")
                .put(payload.toRequestBody(JSON_MEDIA))
                .build()
            uploaded = runCatching { client.newCall(req).execute().use { it.isSuccessful } }.getOrDefault(false)
        }

        val inlineFallback = if (!uploaded && cleanContent.length <= 24_000) cleanContent else null
        val item = withContext(engine) {
            val now = FieldDoc.now()
            val doc = FieldDoc.newReadingItem(
                title = title.trim().ifBlank { "Untitled" },
                source = source.trim(),
                author = author?.trim()?.takeIf { it.isNotBlank() },
                kind = kind,
                url = url,
                excerpt = excerpt,
                wordCount = words,
                minutes = minutes,
                contentId = contentId,
                inlineContent = inlineFallback,
                saved = saved,
                id = id,
                now = now,
            )
            doc.device = prefs.deviceName.value
            doc.dirty = true
            store.save(doc, remote = false)
            hub.localChange(READING_COLLECTION)
            Widgets.refresh(context)
            ReadingItem.of(doc)
        }
        Result.success(item)
    }

    private suspend fun mutate(id: String, edit: (FieldDoc, Long) -> Unit) = withContext(engine) {
        val doc = store.doc(id)?.takeIf { it.isReadingItem } ?: return@withContext
        val now = FieldDoc.now()
        edit(doc, now)
        doc.updatedAt = now
        doc.device = prefs.deviceName.value
        doc.dirty = true
        store.save(doc, remote = false)
        hub.localChange(READING_COLLECTION)
        Widgets.refresh(context)
    }

    private fun cacheFile(contentId: String): File {
        val safe = contentId.replace(Regex("[^A-Za-z0-9._:-]"), "_")
        return File(cacheDir, "$safe.txt")
    }

    private data class ExtractedHtml(val title: String, val author: String?, val excerpt: String, val content: String)

    private fun extractHtmlArticle(html: String): ExtractedHtml {
        fun meta(name: String): String? {
            val rx = Regex(
                """<meta[^>]+(?:property|name)\s*=\s*["']${Regex.escape(name)}["'][^>]+content\s*=\s*["']([^"']+)["']""",
                RegexOption.IGNORE_CASE,
            )
            val rxRev = Regex(
                """<meta[^>]+content\s*=\s*["']([^"']+)["'][^>]+(?:property|name)\s*=\s*["']${Regex.escape(name)}["']""",
                RegexOption.IGNORE_CASE,
            )
            val hit = (rx.find(html) ?: rxRev.find(html))?.groupValues?.get(1) ?: return null
            return decodeHtml(hit).trim().takeIf { it.isNotBlank() }
        }
        val titleTag = Regex("<title[^>]*>(.*?)</title>", setOf(RegexOption.IGNORE_CASE, RegexOption.DOT_MATCHES_ALL))
            .find(html)?.groupValues?.get(1)?.let(::decodeHtml)?.replace(Regex("\\s+"), " ")?.trim()
        val title = meta("og:title") ?: titleTag?.takeIf { it.isNotBlank() } ?: "Untitled"
        val author = meta("author") ?: meta("article:author")
        val description = meta("og:description") ?: meta("description")

        var body = Regex("<article[^>]*>(.*?)</article>", setOf(RegexOption.IGNORE_CASE, RegexOption.DOT_MATCHES_ALL))
            .find(html)?.groupValues?.get(1)
            ?: Regex("<main[^>]*>(.*?)</main>", setOf(RegexOption.IGNORE_CASE, RegexOption.DOT_MATCHES_ALL))
                .find(html)?.groupValues?.get(1)
            ?: html

        body = body
            .replace(Regex("<(script|style|noscript|svg|nav|footer|header|aside|form)[^>]*>.*?</\\1>", setOf(RegexOption.IGNORE_CASE, RegexOption.DOT_MATCHES_ALL)), "\n")
            .replace(Regex("<h1[^>]*>(.*?)</h1>", setOf(RegexOption.IGNORE_CASE, RegexOption.DOT_MATCHES_ALL))) { "\n\n# ${stripTags(it.groupValues[1])}\n\n" }
            .replace(Regex("<h[2-4][^>]*>(.*?)</h[2-4]>", setOf(RegexOption.IGNORE_CASE, RegexOption.DOT_MATCHES_ALL))) { "\n\n## ${stripTags(it.groupValues[1])}\n\n" }
            .replace(Regex("<blockquote[^>]*>(.*?)</blockquote>", setOf(RegexOption.IGNORE_CASE, RegexOption.DOT_MATCHES_ALL))) { "\n\n> ${stripTags(it.groupValues[1])}\n\n" }
            .replace(Regex("<li[^>]*>(.*?)</li>", setOf(RegexOption.IGNORE_CASE, RegexOption.DOT_MATCHES_ALL))) { "\n- ${stripTags(it.groupValues[1])}\n" }
            .replace(Regex("</?(p|div|section|br|hr|tr)[^>]*>", RegexOption.IGNORE_CASE), "\n\n")

        val text = decodeHtml(body.replace(Regex("<[^>]+>"), " "))
            .lines()
            .map { it.replace(Regex("[ \\t]+"), " ").trim() }
            .joinToString("\n")
            .replace(Regex("\n{3,}"), "\n\n")
            .trim()

        val excerpt = description ?: ReadingFormat.makeExcerpt(text)
        return ExtractedHtml(title, author, excerpt, text.ifBlank { excerpt })
    }

    private fun stripTags(s: String): String =
        decodeHtml(s.replace(Regex("<[^>]+>"), " ")).replace(Regex("\\s+"), " ").trim()

    private fun decodeHtml(s: String): String =
        runCatching { Html.fromHtml(s, Html.FROM_HTML_MODE_LEGACY).toString() }.getOrDefault(s)

    companion object {
        const val DB_FILE = "reading.db"
        const val CONTENT_DIR = "reading-content"
        private const val MAX_FETCH_BYTES = 2 * 1024 * 1024
        private val JSON_MEDIA = "application/json; charset=utf-8".toMediaType()
    }
}
