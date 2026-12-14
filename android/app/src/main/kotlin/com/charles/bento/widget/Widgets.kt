package com.charles.bento.widget

import android.content.Context
import android.content.Intent
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.glance.ColorFilter
import androidx.glance.GlanceId
import androidx.glance.GlanceModifier
import androidx.glance.GlanceTheme
import androidx.glance.Image
import androidx.glance.ImageProvider
import androidx.glance.LocalSize
import androidx.glance.action.ActionParameters
import androidx.glance.action.actionParametersOf
import androidx.glance.appwidget.action.actionStartActivity
import androidx.glance.action.clickable
import androidx.glance.appwidget.GlanceAppWidget
import androidx.glance.appwidget.GlanceAppWidgetManager
import androidx.glance.appwidget.GlanceAppWidgetReceiver
import androidx.glance.appwidget.SizeMode
import androidx.glance.appwidget.action.ActionCallback
import androidx.glance.appwidget.action.actionRunCallback
import androidx.glance.appwidget.cornerRadius
import androidx.glance.appwidget.lazy.LazyColumn
import androidx.glance.appwidget.lazy.items
import androidx.glance.appwidget.provideContent
import androidx.glance.background
import androidx.glance.layout.Alignment
import androidx.glance.layout.Box
import androidx.glance.layout.Column
import androidx.glance.layout.Row
import androidx.glance.layout.Spacer
import androidx.glance.layout.fillMaxSize
import androidx.glance.layout.fillMaxWidth
import androidx.glance.layout.height
import androidx.glance.layout.padding
import androidx.glance.layout.size
import androidx.glance.layout.width
import androidx.glance.color.ColorProvider as DayNightColorProvider
import androidx.glance.text.FontFamily
import androidx.glance.text.FontStyle
import androidx.glance.text.FontWeight
import androidx.glance.text.Text
import androidx.glance.text.TextDecoration
import androidx.glance.text.TextStyle
import androidx.glance.unit.ColorProvider
import kotlin.math.roundToInt
import com.charles.bento.MainActivity
import com.charles.bento.R
import com.charles.bento.ShortcutActivity
import com.charles.bento.graph
import com.charles.bento.ui.theme.PriorityColors
import com.charles.bento.voice.CaptureActivity

private val noteIdKey = ActionParameters.Key<String>("noteId")
private val lineKey = ActionParameters.Key<Int>("line")
private val taskIdKey = ActionParameters.Key<String>("taskId")
private val readingIdKey = ActionParameters.Key<String>("readingId")
private val pageDeltaKey = ActionParameters.Key<Int>("pageDelta")
private val widthDpKey = ActionParameters.Key<Float>("widthDp")
private val heightDpKey = ActionParameters.Key<Float>("heightDp")
private val fontDeltaKey = ActionParameters.Key<Int>("fontDelta")

private fun open(context: Context, action: String, id: String? = null) =
    Intent(context, MainActivity::class.java).setAction(action).apply { id?.let { putExtra(MainActivity.EXTRA_ID, it) } }
        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)

private fun capture(context: Context, kind: String, view: String? = null) = CaptureActivity.intent(context, kind, view)

// MARK: Notes (like Google Keep's list widget)

class NotesWidget : GlanceAppWidget() {
    override val sizeMode = SizeMode.Exact

    override suspend fun provideGlance(context: Context, id: GlanceId) {
        val graph = context.graph
        provideContent {
            // collected here, so the widget recomposes when notes change (a session outlives update())
            val all by graph.notes.notes.collectAsState()
            val notes = remember(all) { graph.widgetData.notes(30) }
            GlanceTheme { NotesContent(context, notes) }
        }
    }
}

class NotesWidgetReceiver : GlanceAppWidgetReceiver() {
    override val glanceAppWidget: GlanceAppWidget = NotesWidget()
    override fun onEnabled(context: Context) { super.onEnabled(context); Widgets.scheduleSync(context) }
    override fun onDisabled(context: Context) { super.onDisabled(context); Widgets.scheduleSync(context) }
}

@Composable
private fun NotesContent(context: Context, notes: List<NoteCard>) {
    WidgetSurface {
        Header(
            title = "Notes",
            onTitle = actionStartActivity(open(context, Intent.ACTION_MAIN)),
            buttons = listOf(
                R.drawable.ic_w_mic to actionStartActivity(capture(context, CaptureActivity.KIND_THOUGHT)),
                R.drawable.ic_w_add to actionStartActivity(open(context, MainActivity.ACTION_NEW_NOTE)),
            ),
        )
        if (notes.isEmpty()) {
            Empty("No notes yet")
        } else {
            LazyColumn(GlanceModifier.fillMaxSize()) {
                items(notes, itemId = { it.id.hashCode().toLong() }) { n ->
                    Column(GlanceModifier.fillMaxWidth().padding(bottom = 6.dp)) {
                        Column(
                            GlanceModifier.fillMaxWidth().cornerRadius(14.dp).background(GlanceTheme.colors.secondaryContainer)
                                .padding(horizontal = 12.dp, vertical = 10.dp)
                                .clickable(actionStartActivity(open(context, MainActivity.ACTION_OPEN_NOTE, n.id))),
                        ) {
                            Row(verticalAlignment = Alignment.CenterVertically) {
                                if (n.pinned) {
                                    Image(ImageProvider(R.drawable.ic_w_pin), "Pinned", GlanceModifier.size(14.dp),
                                          colorFilter = ColorFilter.tint(GlanceTheme.colors.primary))
                                    Spacer(GlanceModifier.width(4.dp))
                                }
                                Text(n.title.ifBlank { "Untitled" }, maxLines = 1,
                                     style = TextStyle(color = GlanceTheme.colors.onSecondaryContainer, fontWeight = FontWeight.Medium, fontSize = 14.sp))
                            }
                            if (n.snippet.isNotBlank()) {
                                Text(n.snippet, maxLines = 3, style = TextStyle(color = GlanceTheme.colors.onSurfaceVariant, fontSize = 13.sp))
                            }
                        }
                    }
                }
            }
        }
    }
}

// MARK: One note (with tappable checklists)

class NoteWidget : GlanceAppWidget() {
    override val sizeMode = SizeMode.Exact

    override suspend fun provideGlance(context: Context, id: GlanceId) {
        val graph = context.graph
        val appWidgetId = GlanceAppWidgetManager(context).getAppWidgetId(id)
        provideContent {
            val all by graph.notes.notes.collectAsState()
            val configs by graph.widgetConfigs.changes.collectAsState()
            val note = remember(all, configs) { graph.widgetConfigs.note(appWidgetId)?.let { graph.widgetData.note(it) } }
            GlanceTheme { NoteContent(context, appWidgetId, note) }
        }
    }
}

class NoteWidgetReceiver : GlanceAppWidgetReceiver() {
    override val glanceAppWidget: GlanceAppWidget = NoteWidget()
    override fun onEnabled(context: Context) { super.onEnabled(context); Widgets.scheduleSync(context) }
    override fun onDisabled(context: Context) { super.onDisabled(context); Widgets.scheduleSync(context) }
    override fun onDeleted(context: Context, appWidgetIds: IntArray) {
        super.onDeleted(context, appWidgetIds)
        context.graph.widgetConfigs.forget(appWidgetIds)
    }
}

@Composable
private fun NoteContent(context: Context, appWidgetId: Int, note: NoteCard?) {
    WidgetSurface {
        if (note == null) {
            val pick = WidgetConfigActivity.intent(context, appWidgetId, WidgetConfigActivity.KIND_NOTE)
            Box(GlanceModifier.fillMaxSize().clickable(actionStartActivity(pick)), contentAlignment = Alignment.Center) {
                Text("Tap to choose a note", style = TextStyle(color = GlanceTheme.colors.onSurfaceVariant))
            }
            return@WidgetSurface
        }
        val openNote = actionStartActivity(open(context, MainActivity.ACTION_OPEN_NOTE, note.id))
        Text(note.title.ifBlank { "Untitled" }, maxLines = 2, modifier = GlanceModifier.fillMaxWidth().padding(bottom = 6.dp).clickable(openNote),
             style = TextStyle(color = GlanceTheme.colors.onSurface, fontWeight = FontWeight.Bold, fontSize = 16.sp))
        LazyColumn(GlanceModifier.fillMaxSize()) {
            items(note.lines, itemId = { it.index.toLong() }) { line ->
                when (line) {
                    is NoteLine.Check -> Row(
                        GlanceModifier.fillMaxWidth().padding(vertical = 3.dp)
                            .clickable(actionRunCallback<ToggleChecklistAction>(actionParametersOf(noteIdKey to note.id, lineKey to line.index))),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Image(ImageProvider(if (line.checked) R.drawable.ic_w_box_checked else R.drawable.ic_w_box_unchecked),
                              if (line.checked) "Done" else "To do", GlanceModifier.size(20.dp),
                              colorFilter = ColorFilter.tint(if (line.checked) GlanceTheme.colors.primary else GlanceTheme.colors.onSurfaceVariant))
                        Spacer(GlanceModifier.width(8.dp))
                        Text(line.text, maxLines = 2, style = TextStyle(
                            color = if (line.checked) GlanceTheme.colors.onSurfaceVariant else GlanceTheme.colors.onSurface, fontSize = 14.sp,
                            textDecoration = if (line.checked) TextDecoration.LineThrough else TextDecoration.None,
                        ))
                    }
                    is NoteLine.Bullet -> Text("•  ${line.text}", modifier = GlanceModifier.padding(vertical = 2.dp).clickable(openNote),
                                               style = TextStyle(color = GlanceTheme.colors.onSurface, fontSize = 14.sp))
                    is NoteLine.Text -> Text(line.text, modifier = GlanceModifier.padding(vertical = 2.dp).clickable(openNote),
                                             style = TextStyle(color = GlanceTheme.colors.onSurface, fontSize = if (line.heading) 15.sp else 14.sp,
                                                               fontWeight = if (line.heading) FontWeight.Bold else FontWeight.Normal))
                }
            }
        }
    }
}

class ToggleChecklistAction : ActionCallback {
    override suspend fun onAction(context: Context, glanceId: GlanceId, parameters: ActionParameters) {
        val note = parameters[noteIdKey] ?: return
        val line = parameters[lineKey] ?: return
        context.graph.widgetData.toggleChecklistItem(note, line)
        NoteWidget().update(context, glanceId)
    }
}

// MARK: Tasks (like Todoist's list widget)

class TasksWidget : GlanceAppWidget() {
    override val sizeMode = SizeMode.Exact

    override suspend fun provideGlance(context: Context, id: GlanceId) {
        val graph = context.graph
        val appWidgetId = GlanceAppWidgetManager(context).getAppWidgetId(id)
        provideContent {
            val docs by graph.todo.docs.collectAsState()
            val today by Widgets.today.collectAsState()
            val configs by graph.widgetConfigs.changes.collectAsState()
            val list = remember(docs, configs, today) { graph.widgetData.tasks(graph.widgetConfigs.taskView(appWidgetId), 40) }
            GlanceTheme { TasksContent(context, appWidgetId, graph.widgetConfigs.taskView(appWidgetId), list) }
        }
    }
}

class TasksWidgetReceiver : GlanceAppWidgetReceiver() {
    override val glanceAppWidget: GlanceAppWidget = TasksWidget()
    override fun onEnabled(context: Context) { super.onEnabled(context); Widgets.scheduleSync(context) }
    override fun onDisabled(context: Context) { super.onDisabled(context); Widgets.scheduleSync(context) }
    override fun onDeleted(context: Context, appWidgetIds: IntArray) {
        super.onDeleted(context, appWidgetIds)
        context.graph.widgetConfigs.forget(appWidgetIds)
    }
}

@Composable
private fun TasksContent(context: Context, appWidgetId: Int, view: String, list: TaskList) {
    // the title switches the list (Today, Inbox, Upcoming, a project or label), for this widget only
    val switchList = WidgetConfigActivity.intent(context, appWidgetId, WidgetConfigActivity.KIND_TASKS)
    // everything without an action of its own (a task's text, the header beside the title, the space around
    // and under the tasks) opens Bento on its Tasks tab
    val openTasks = actionStartActivity(open(context, MainActivity.ACTION_OPEN_TODO))
    WidgetSurface(onClick = openTasks) {
        Header(
            title = list.title,
            menu = true,
            subtitle = if (list.overdueCount > 0) "${list.overdueCount} overdue" else list.tasks.count { !it.completed }.takeIf { it > 0 }?.toString(),
            onTitle = actionStartActivity(switchList),
            buttons = listOf(
                // a dictated task goes into the list on show, with its defaults (due today in Today)
                R.drawable.ic_w_mic to actionStartActivity(capture(context, CaptureActivity.KIND_TASK, view)),
                R.drawable.ic_w_add to actionStartActivity(open(context, MainActivity.ACTION_QUICK_ADD)),
            ),
        )
        if (list.tasks.isEmpty()) {
            Empty("All clear")
        } else {
            // as tall as its tasks and no taller: a list swallows taps on its own empty space, so under a
            // short list that space has to belong to the surface
            LazyColumn(GlanceModifier.fillMaxWidth()) {
                items(list.tasks, itemId = { it.id.hashCode().toLong() }) { t ->
                    // a list item doesn't pass taps on to the surface: the row carries the action itself
                    Row(GlanceModifier.fillMaxWidth().padding(vertical = 5.dp).clickable(openTasks), verticalAlignment = Alignment.Top) {
                        val color = PriorityColors[(t.priority - 1).coerceIn(0, 3)]
                        Image(
                            ImageProvider(if (t.completed) R.drawable.ic_w_check else R.drawable.ic_w_circle),
                            if (t.completed) "Completed" else "Complete", GlanceModifier.size(22.dp)
                                .clickable(actionRunCallback<ToggleTaskAction>(actionParametersOf(taskIdKey to t.id))),
                            colorFilter = ColorFilter.tint(ColorProvider(if (t.priority == 4) color.copy(alpha = 0.8f) else color)),
                        )
                        Spacer(GlanceModifier.width(10.dp))
                        Column(GlanceModifier.defaultWeight()) {
                            Text(t.title, maxLines = 2, style = TextStyle(
                                color = if (t.completed) GlanceTheme.colors.onSurfaceVariant else GlanceTheme.colors.onSurface, fontSize = 14.sp,
                                textDecoration = if (t.completed) TextDecoration.LineThrough else TextDecoration.None,
                            ))
                            val meta = listOfNotNull(t.due, t.project).joinToString("  ·  ")
                            if (meta.isNotEmpty()) {
                                Text(meta, maxLines = 1, style = TextStyle(
                                    color = if (t.overdue) ColorProvider(Color(0xFFD1453B)) else GlanceTheme.colors.onSurfaceVariant, fontSize = 12.sp,
                                ))
                            }
                        }
                    }
                }
            }
        }
    }
}

class ToggleTaskAction : ActionCallback {
    override suspend fun onAction(context: Context, glanceId: GlanceId, parameters: ActionParameters) {
        val id = parameters[taskIdKey] ?: return
        context.graph.widgetData.toggleTask(id)
        TasksWidget().update(context, glanceId)
    }
}

// MARK: Reading library (inline e-reader & shelf widget with synced progress)

private object ReadingPalette {
    val paper = DayNightColorProvider(day = Color(0xFFFAF7F2), night = Color(0xFF181614))
    val card = DayNightColorProvider(day = Color(0xFFF1EBE1), night = Color(0xFF231F1C))
    val hero = DayNightColorProvider(day = Color(0xFFEAE0D2), night = Color(0xFF2C2621))
    val pill = DayNightColorProvider(day = Color(0xFFECE5DA), night = Color(0xFF2A2521))
    val ink = DayNightColorProvider(day = Color(0xFF1F1B17), night = Color(0xFFEDE7DD))
    val muted = DayNightColorProvider(day = Color(0xFF6F6559), night = Color(0xFF9E9386))
    val accent = DayNightColorProvider(day = Color(0xFFB4532A), night = Color(0xFFDF885E))
    val onAccent = DayNightColorProvider(day = Color(0xFFFFFBF7), night = Color(0xFF181614))
    val hairline = DayNightColorProvider(day = Color(0xFFE2D9CB), night = Color(0xFF332D27))
}

internal data class WidgetReaderMetrics(
    val scale: Float,
    val effectiveFontSp: Int,
    val horizMarginDp: Float,
    val chromeHeightDp: Float,
    val firstPageHeaderLines: Float,
)

/**
 * Launchers such as ColorOS on dense grids (e.g. 5x9) inflate widgets onto a virtual canvas
 * larger than the physical screen and scale the view down (~0.60x). Detecting that ratio from
 * `LocalSize` vs physical display dp keeps text and tap targets properly sized everywhere.
 */
internal fun widgetDisplayScale(
    widthDp: Float,
    heightDp: Float,
    screenWidthDp: Float,
    screenHeightDp: Float,
): Float {
    if (screenWidthDp <= 0f || screenHeightDp <= 0f) return 1f
    val overW = widthDp / (screenWidthDp * 0.92f)
    val overH = heightDp / (screenHeightDp * 0.78f)
    val raw = maxOf(overW, overH)
    return if (raw > 1.08f) raw.coerceIn(1f, 1.85f) else 1f
}

private fun widgetDisplayScale(context: Context, widthDp: Float, heightDp: Float): Float {
    val dm = context.resources.displayMetrics
    return widgetDisplayScale(widthDp, heightDp, dm.widthPixels / dm.density, dm.heightPixels / dm.density)
}

private fun widgetReaderMetrics(
    context: Context,
    widthDp: Float,
    heightDp: Float,
    logicalFontSp: Int,
): WidgetReaderMetrics {
    val scale = widgetDisplayScale(context, widthDp, heightDp)
    val effFont = (logicalFontSp.coerceIn(11, 22) * scale).roundToInt().coerceIn(11, 36)
    val horizPad = 18f * scale
    // Outer vertical padding (26) + top bar (34+8) + progress (3) + body pad (16) + footer (34+6) = 127dp logical.
    val chrome = 128f * scale
    val showTitleHeader = heightDp / scale >= 340f
    return WidgetReaderMetrics(
        scale = scale,
        effectiveFontSp = effFont,
        horizMarginDp = horizPad * 2f,
        chromeHeightDp = chrome,
        firstPageHeaderLines = if (showTitleHeader) 3.8f else 0f,
    )
}

class ReadingWidget : GlanceAppWidget() {
    override val sizeMode = SizeMode.Exact

    override suspend fun provideGlance(context: Context, id: GlanceId) {
        val graph = context.graph
        val appWidgetId = GlanceAppWidgetManager(context).getAppWidgetId(id)
        // If this widget has an open item whose body isn't cached locally yet, fetch it once before rendering.
        graph.widgetConfigs.openReading(appWidgetId)?.let { openId ->
            graph.reading.item(openId)?.let { item ->
                if (graph.reading.cachedContent(item) == null) {
                    graph.reading.loadContent(item)
                }
            }
        }
        provideContent {
            val docs by graph.reading.docs.collectAsState()
            val configs by graph.widgetConfigs.changes.collectAsState()
            val fontSp by graph.prefs.widgetReaderFontSize.flow.collectAsState()
            val serif by graph.prefs.readerSerif.flow.collectAsState()
            val openId = remember(configs) { graph.widgetConfigs.openReading(appWidgetId) }
            val openItem = remember(docs, openId) { openId?.let { graph.reading.item(it) } }
            val view = remember(configs) { graph.widgetConfigs.readingView(appWidgetId) }
            val list = remember(docs, configs) { graph.widgetData.reading(view, 40) }
            GlanceTheme {
                if (openItem != null) {
                    ReadingInlineReader(context, openItem, fontSp, serif)
                } else {
                    ReadingShelfContent(context, appWidgetId, list)
                }
            }
        }
    }
}

class ReadingWidgetReceiver : GlanceAppWidgetReceiver() {
    override val glanceAppWidget: GlanceAppWidget = ReadingWidget()
    override fun onEnabled(context: Context) { super.onEnabled(context); Widgets.scheduleSync(context) }
    override fun onDisabled(context: Context) { super.onDisabled(context); Widgets.scheduleSync(context) }
    override fun onDeleted(context: Context, appWidgetIds: IntArray) {
        super.onDeleted(context, appWidgetIds)
        context.graph.widgetConfigs.forget(appWidgetIds)
    }
}

@Composable
private fun ReadingInlineReader(
    context: Context,
    item: com.charles.bento.core.reading.ReadingItem,
    fontSp: Int,
    serif: Boolean,
) {
    val size = LocalSize.current
    val widthDp = size.width.value.coerceAtLeast(180f)
    val heightDp = size.height.value.coerceAtLeast(180f)
    val metrics = remember(widthDp, heightDp, fontSp) { widgetReaderMetrics(context, widthDp, heightDp, fontSp) }
    val s = metrics.scale
    val bodyFont = if (serif) FontFamily.Serif else FontFamily.SansSerif
    val content = context.graph.reading.cachedContent(item)
    val pages = remember(item.effectiveContentId, content, widthDp, heightDp, fontSp, serif) {
        content?.let {
            context.graph.reading.pagesFor(
                item = item,
                content = it,
                widthDp = widthDp,
                heightDp = heightDp,
                fontSp = metrics.effectiveFontSp,
                horizMarginDp = metrics.horizMarginDp,
                chromeHeightDp = metrics.chromeHeightDp,
                serif = serif,
                firstPageHeaderLines = metrics.firstPageHeaderLines,
            )
        }
    }
    val pageIndex = remember(pages, item.charOffset, item.position, item.progress) {
        if (pages == null) 0
        else com.charles.bento.core.reading.ReadingPagination.pageIndexFor(pages, item.charOffset, item.position, item.progress)
    }
    val page = pages?.getOrNull(pageIndex)

    val turnNext = actionRunCallback<TurnReadingPageAction>(
        actionParametersOf(readingIdKey to item.id, pageDeltaKey to 1, widthDpKey to widthDp, heightDpKey to heightDp),
    )
    val turnPrev = actionRunCallback<TurnReadingPageAction>(
        actionParametersOf(readingIdKey to item.id, pageDeltaKey to -1, widthDpKey to widthDp, heightDpKey to heightDp),
    )

    Column(
        GlanceModifier
            .fillMaxSize()
            .cornerRadius((24f * s).dp)
            .background(ReadingPalette.paper)
            .padding(horizontal = (18f * s).dp, vertical = (13f * s).dp),
    ) {
        // Quiet editorial top bar
        Row(GlanceModifier.fillMaxWidth().padding(bottom = (8f * s).dp), verticalAlignment = Alignment.CenterVertically) {
            Box(
                GlanceModifier
                    .size((34f * s).dp)
                    .cornerRadius((17f * s).dp)
                    .background(ReadingPalette.pill)
                    .clickable(actionRunCallback<CloseReadingInWidgetAction>()),
                contentAlignment = Alignment.Center,
            ) {
                Image(
                    ImageProvider(R.drawable.ic_w_back),
                    "Back to shelf",
                    GlanceModifier.size((18f * s).dp),
                    colorFilter = ColorFilter.tint(ReadingPalette.ink),
                )
            }
            Spacer(GlanceModifier.width((9f * s).dp))
            val showHeaderBlock = page?.index == 0 && metrics.firstPageHeaderLines > 0f
            val topLabel = if (showHeaderBlock) {
                listOfNotNull(item.kindLabel.uppercase(), item.source.takeIf { it.isNotBlank() }).joinToString("  ·  ")
            } else {
                item.title
            }
            Text(
                topLabel,
                maxLines = 1,
                modifier = GlanceModifier.defaultWeight(),
                style = TextStyle(
                    color = if (showHeaderBlock) ReadingPalette.accent else ReadingPalette.muted,
                    fontWeight = FontWeight.Medium,
                    fontSize = (if (showHeaderBlock) 11f * s else 12.5f * s).sp,
                    fontFamily = FontFamily.SansSerif,
                ),
            )
            Spacer(GlanceModifier.width((6f * s).dp))
            Box(
                GlanceModifier
                    .height((30f * s).dp)
                    .cornerRadius((15f * s).dp)
                    .background(ReadingPalette.pill)
                    .padding(horizontal = (9f * s).dp)
                    .clickable(actionRunCallback<StepWidgetFontAction>(actionParametersOf(fontDeltaKey to -1))),
                contentAlignment = Alignment.Center,
            ) {
                Text(
                    "A-",
                    style = TextStyle(
                        color = ReadingPalette.ink,
                        fontSize = (11.5f * s).sp,
                        fontWeight = FontWeight.Medium,
                        fontFamily = FontFamily.SansSerif,
                    ),
                )
            }
            Spacer(GlanceModifier.width((4f * s).dp))
            Box(
                GlanceModifier
                    .height((30f * s).dp)
                    .cornerRadius((15f * s).dp)
                    .background(ReadingPalette.pill)
                    .padding(horizontal = (9f * s).dp)
                    .clickable(actionRunCallback<StepWidgetFontAction>(actionParametersOf(fontDeltaKey to 1))),
                contentAlignment = Alignment.Center,
            ) {
                Text(
                    "A+",
                    style = TextStyle(
                        color = ReadingPalette.ink,
                        fontSize = (12.5f * s).sp,
                        fontWeight = FontWeight.Medium,
                        fontFamily = FontFamily.SansSerif,
                    ),
                )
            }
            Spacer(GlanceModifier.width((4f * s).dp))
            Box(
                GlanceModifier
                    .size((30f * s).dp)
                    .cornerRadius((15f * s).dp)
                    .clickable(actionStartActivity(open(context, MainActivity.ACTION_OPEN_READING, item.id))),
                contentAlignment = Alignment.Center,
            ) {
                Image(
                    ImageProvider(R.drawable.ic_w_open),
                    "Open in Bento",
                    GlanceModifier.size((16f * s).dp),
                    colorFilter = ColorFilter.tint(ReadingPalette.muted),
                )
            }
        }

        // Smooth 20-segment hairline progress track
        WidgetProgressBar(
            percent = page?.displayPercent ?: item.progressPercent,
            heightDp = (2.2f * s).coerceAtLeast(2f),
            fillColor = ReadingPalette.accent,
            trackColor = ReadingPalette.hairline,
        )

        // Reading body (tapping anywhere turns to the next page, Kindle-style)
        if (page == null) {
            Box(
                GlanceModifier
                    .fillMaxWidth()
                    .defaultWeight()
                    .clickable(actionRunCallback<OpenReadingInWidgetAction>(actionParametersOf(readingIdKey to item.id))),
                contentAlignment = Alignment.Center,
            ) {
                Text(
                    "Tap to download text from Bento",
                    style = TextStyle(color = ReadingPalette.muted, fontSize = (14f * s).sp, fontFamily = bodyFont),
                )
            }
        } else {
            val isLast = page.index >= page.total - 1
            val showTitleHeader = page.index == 0 && metrics.firstPageHeaderLines > 0f
            Column(
                GlanceModifier
                    .fillMaxWidth()
                    .defaultWeight()
                    .padding(top = (10f * s).dp, bottom = (6f * s).dp)
                    .then(if (!isLast) GlanceModifier.clickable(turnNext) else GlanceModifier),
            ) {
                if (showTitleHeader) {
                    Column(GlanceModifier.fillMaxWidth().padding(bottom = (10f * s).dp)) {
                        Text(
                            item.title,
                            maxLines = 2,
                            style = TextStyle(
                                color = ReadingPalette.ink,
                                fontWeight = FontWeight.Bold,
                                fontSize = (metrics.effectiveFontSp + (4f * s).roundToInt()).sp,
                                fontFamily = bodyFont,
                            ),
                        )
                        val byline = listOfNotNull(
                            item.author,
                            item.source.takeIf { it.isNotBlank() && it != item.author },
                            "${item.minutes} min read",
                        ).joinToString("  ·  ")
                        if (byline.isNotBlank()) {
                            Spacer(GlanceModifier.height((3f * s).dp))
                            Text(
                                byline,
                                maxLines = 1,
                                style = TextStyle(
                                    color = ReadingPalette.muted,
                                    fontSize = (11.5f * s).sp,
                                    fontFamily = FontFamily.SansSerif,
                                ),
                            )
                        }
                        Spacer(GlanceModifier.height((8f * s).dp))
                        Box(GlanceModifier.fillMaxWidth().height((1f * s).coerceAtLeast(1f).dp).background(ReadingPalette.hairline)) {}
                    }
                }

                // Glance Columns cap direct children at 10; chunking protects pages with many short paragraphs.
                val groups = if (page.blocks.size > 8) page.blocks.chunked(8) else listOf(page.blocks)
                for (group in groups) {
                    Column(GlanceModifier.fillMaxWidth()) {
                        for (block in group) {
                            ReadingBlockView(block, metrics.effectiveFontSp, s, bodyFont)
                        }
                    }
                }
            }

            // Comfortable bottom pager
            Row(GlanceModifier.fillMaxWidth().padding(top = (6f * s).dp), verticalAlignment = Alignment.CenterVertically) {
                val hasPrev = page.index > 0
                Row(
                    GlanceModifier
                        .height((34f * s).dp)
                        .cornerRadius((17f * s).dp)
                        .background(ReadingPalette.pill)
                        .padding(horizontal = (12f * s).dp)
                        .then(if (hasPrev) GlanceModifier.clickable(turnPrev) else GlanceModifier),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Image(
                        ImageProvider(R.drawable.ic_w_prev),
                        "Previous page",
                        GlanceModifier.size((18f * s).dp),
                        colorFilter = ColorFilter.tint(if (hasPrev) ReadingPalette.ink else ReadingPalette.muted),
                    )
                    Spacer(GlanceModifier.width((2f * s).dp))
                    Text(
                        "Prev",
                        style = TextStyle(
                            color = if (hasPrev) ReadingPalette.ink else ReadingPalette.muted,
                            fontSize = (12.5f * s).sp,
                            fontWeight = FontWeight.Medium,
                            fontFamily = FontFamily.SansSerif,
                        ),
                    )
                }

                Box(
                    GlanceModifier.defaultWeight().clickable(actionRunCallback<SyncReadingWidgetAction>()),
                    contentAlignment = Alignment.Center,
                ) {
                    Text(
                        "${page.index + 1} / ${page.total}  ·  ${page.displayPercent}%",
                        maxLines = 1,
                        style = TextStyle(
                            color = ReadingPalette.muted,
                            fontSize = (12f * s).sp,
                            fontFamily = FontFamily.SansSerif,
                        ),
                    )
                }

                Row(
                    GlanceModifier
                        .height((34f * s).dp)
                        .cornerRadius((17f * s).dp)
                        .background(if (isLast) ReadingPalette.accent else ReadingPalette.pill)
                        .padding(horizontal = (12f * s).dp)
                        .clickable(if (isLast) actionRunCallback<FinishReadingInWidgetAction>(actionParametersOf(readingIdKey to item.id)) else turnNext),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(
                        if (isLast) "Done" else "Next",
                        style = TextStyle(
                            color = if (isLast) ReadingPalette.onAccent else ReadingPalette.ink,
                            fontSize = (12.5f * s).sp,
                            fontWeight = FontWeight.Medium,
                            fontFamily = FontFamily.SansSerif,
                        ),
                    )
                    if (!isLast) {
                        Spacer(GlanceModifier.width((2f * s).dp))
                        Image(
                            ImageProvider(R.drawable.ic_w_next),
                            "Next page",
                            GlanceModifier.size((18f * s).dp),
                            colorFilter = ColorFilter.tint(ReadingPalette.ink),
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun ReadingBlockView(
    block: com.charles.bento.core.reading.ReadingBlock,
    effectiveFontSp: Int,
    scale: Float,
    bodyFont: FontFamily,
) {
    when (block) {
        is com.charles.bento.core.reading.ReadingBlock.Heading -> Text(
            block.text,
            modifier = GlanceModifier.fillMaxWidth().padding(top = (4f * scale).dp, bottom = (6f * scale).dp),
            style = TextStyle(
                color = ReadingPalette.ink,
                fontWeight = FontWeight.Bold,
                fontSize = (effectiveFontSp + (2f * scale).roundToInt()).sp,
                fontFamily = bodyFont,
            ),
        )
        is com.charles.bento.core.reading.ReadingBlock.Quote -> Row(
            GlanceModifier.fillMaxWidth().padding(bottom = (8f * scale).dp),
        ) {
            Box(
                GlanceModifier
                    .width((3f * scale).dp)
                    .height((effectiveFontSp * 1.4f).dp)
                    .cornerRadius((1.5f * scale).dp)
                    .background(ReadingPalette.accent),
            ) {}
            Spacer(GlanceModifier.width((10f * scale).dp))
            Text(
                block.text,
                modifier = GlanceModifier.defaultWeight(),
                style = TextStyle(
                    color = ReadingPalette.muted,
                    fontSize = effectiveFontSp.sp,
                    fontStyle = FontStyle.Italic,
                    fontFamily = bodyFont,
                ),
            )
        }
        is com.charles.bento.core.reading.ReadingBlock.Bullet -> Text(
            "•  ${block.text}",
            modifier = GlanceModifier.fillMaxWidth().padding(start = (6f * scale).dp, bottom = (6f * scale).dp),
            style = TextStyle(
                color = ReadingPalette.ink,
                fontSize = effectiveFontSp.sp,
                fontFamily = bodyFont,
            ),
        )
        is com.charles.bento.core.reading.ReadingBlock.Paragraph -> Text(
            block.text,
            modifier = GlanceModifier.fillMaxWidth().padding(bottom = (9f * scale).dp),
            style = TextStyle(
                color = ReadingPalette.ink,
                fontSize = effectiveFontSp.sp,
                fontFamily = bodyFont,
            ),
        )
    }
}

@Composable
private fun ReadingShelfContent(context: Context, appWidgetId: Int, list: ReadingList) {
    val size = LocalSize.current
    val s = widgetDisplayScale(context, size.width.value.coerceAtLeast(180f), size.height.value.coerceAtLeast(180f))
    val tall = (size.height.value / s) >= 260f
    val switchView = WidgetConfigActivity.intent(context, appWidgetId, WidgetConfigActivity.KIND_READING)

    Column(
        GlanceModifier
            .fillMaxSize()
            .cornerRadius((24f * s).dp)
            .background(ReadingPalette.paper)
            .padding(horizontal = (15f * s).dp, vertical = (13f * s).dp),
    ) {
        // Editorial shelf header
        Row(GlanceModifier.fillMaxWidth().padding(bottom = (10f * s).dp), verticalAlignment = Alignment.CenterVertically) {
            Row(GlanceModifier.defaultWeight().clickable(actionStartActivity(switchView)), verticalAlignment = Alignment.CenterVertically) {
                Text(
                    list.title,
                    maxLines = 1,
                    style = TextStyle(
                        color = ReadingPalette.ink,
                        fontWeight = FontWeight.Bold,
                        fontSize = (18f * s).sp,
                        fontFamily = FontFamily.Serif,
                    ),
                )
                Spacer(GlanceModifier.width((3f * s).dp))
                Image(
                    ImageProvider(R.drawable.ic_w_expand),
                    "Switch shelf",
                    GlanceModifier.size((19f * s).dp),
                    colorFilter = ColorFilter.tint(ReadingPalette.muted),
                )
                if (list.items.isNotEmpty()) {
                    Spacer(GlanceModifier.width((6f * s).dp))
                    Text(
                        "${list.items.size}",
                        maxLines = 1,
                        style = TextStyle(
                            color = ReadingPalette.accent,
                            fontSize = (13f * s).sp,
                            fontWeight = FontWeight.Medium,
                            fontFamily = FontFamily.SansSerif,
                        ),
                    )
                }
            }
            Box(
                GlanceModifier
                    .size((34f * s).dp)
                    .cornerRadius((17f * s).dp)
                    .background(ReadingPalette.pill)
                    .clickable(actionRunCallback<SyncReadingWidgetAction>()),
                contentAlignment = Alignment.Center,
            ) {
                Image(
                    ImageProvider(R.drawable.ic_w_sync),
                    "Sync",
                    GlanceModifier.size((18f * s).dp),
                    colorFilter = ColorFilter.tint(ReadingPalette.ink),
                )
            }
            Spacer(GlanceModifier.width((7f * s).dp))
            Box(
                GlanceModifier
                    .size((34f * s).dp)
                    .cornerRadius((17f * s).dp)
                    .background(ReadingPalette.pill)
                    .clickable(actionStartActivity(open(context, MainActivity.ACTION_ADD_READING))),
                contentAlignment = Alignment.Center,
            ) {
                Image(
                    ImageProvider(R.drawable.ic_w_add),
                    "Add article",
                    GlanceModifier.size((18f * s).dp),
                    colorFilter = ColorFilter.tint(ReadingPalette.ink),
                )
            }
        }

        if (list.items.isEmpty()) {
            Box(
                GlanceModifier.fillMaxSize().clickable(actionStartActivity(open(context, MainActivity.ACTION_ADD_READING))),
                contentAlignment = Alignment.Center,
            ) {
                Column(horizontalAlignment = Alignment.CenterHorizontally) {
                    Image(
                        ImageProvider(R.drawable.ic_w_book),
                        "Reading library",
                        GlanceModifier.size((30f * s).dp),
                        colorFilter = ColorFilter.tint(ReadingPalette.muted),
                    )
                    Spacer(GlanceModifier.height((8f * s).dp))
                    Text(
                        "Your reading shelf is clear",
                        style = TextStyle(
                            color = ReadingPalette.ink,
                            fontWeight = FontWeight.Medium,
                            fontSize = (15f * s).sp,
                            fontFamily = FontFamily.Serif,
                        ),
                    )
                    Spacer(GlanceModifier.height((3f * s).dp))
                    Text(
                        "Tap + to add an article or sync",
                        style = TextStyle(color = ReadingPalette.muted, fontSize = (12.5f * s).sp, fontFamily = FontFamily.SansSerif),
                    )
                }
            }
            return@Column
        }

        val hero = if (tall) list.items.firstOrNull { it.inProgress } else null
        val rest = if (hero != null) list.items.filterNot { it.id == hero.id } else list.items

        if (hero != null) {
            ReadingHeroCard(hero, s)
            if (rest.isNotEmpty()) Spacer(GlanceModifier.height((9f * s).dp))
        }

        if (rest.isNotEmpty()) {
            LazyColumn(GlanceModifier.fillMaxSize()) {
                items(rest, itemId = { it.id.hashCode().toLong() }) { item ->
                    ReadingRowCard(item, showExcerpt = tall, scale = s)
                }
            }
        }
    }
}

@Composable
private fun ReadingHeroCard(item: ReadingCard, scale: Float) {
    val openInline = actionRunCallback<OpenReadingInWidgetAction>(actionParametersOf(readingIdKey to item.id))
    Column(
        GlanceModifier
            .fillMaxWidth()
            .cornerRadius((16f * scale).dp)
            .background(ReadingPalette.hero)
            .padding(horizontal = (14f * scale).dp, vertical = (12f * scale).dp)
            .clickable(openInline),
    ) {
        Row(GlanceModifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            Text(
                "CONTINUE",
                maxLines = 1,
                style = TextStyle(
                    color = ReadingPalette.accent,
                    fontWeight = FontWeight.Bold,
                    fontSize = (10.5f * scale).sp,
                    fontFamily = FontFamily.SansSerif,
                ),
            )
            Spacer(GlanceModifier.width((7f * scale).dp))
            val meta = listOfNotNull(item.kindLabel, item.source.takeIf { it.isNotBlank() }).joinToString(" · ")
            Text(
                meta,
                maxLines = 1,
                modifier = GlanceModifier.defaultWeight(),
                style = TextStyle(color = ReadingPalette.muted, fontSize = (11f * scale).sp, fontFamily = FontFamily.SansSerif),
            )
            Text(
                "${item.remainingMinutes}m left · ${item.progressPercent}%",
                maxLines = 1,
                style = TextStyle(
                    color = ReadingPalette.accent,
                    fontWeight = FontWeight.Medium,
                    fontSize = (11f * scale).sp,
                    fontFamily = FontFamily.SansSerif,
                ),
            )
        }
        Spacer(GlanceModifier.height((5f * scale).dp))
        Text(
            item.title,
            maxLines = 2,
            style = TextStyle(
                color = ReadingPalette.ink,
                fontWeight = FontWeight.Bold,
                fontSize = (16.5f * scale).sp,
                fontFamily = FontFamily.Serif,
            ),
        )
        Spacer(GlanceModifier.height((9f * scale).dp))
        WidgetProgressBar(
            percent = item.progressPercent,
            heightDp = (3f * scale).coerceAtLeast(2.5f),
            fillColor = ReadingPalette.accent,
            trackColor = ReadingPalette.hairline,
        )
    }
}

@Composable
private fun ReadingRowCard(item: ReadingCard, showExcerpt: Boolean, scale: Float) {
    val openInline = actionRunCallback<OpenReadingInWidgetAction>(actionParametersOf(readingIdKey to item.id))
    Column(GlanceModifier.fillMaxWidth().padding(bottom = (7f * scale).dp)) {
        Column(
            GlanceModifier
                .fillMaxWidth()
                .cornerRadius((14f * scale).dp)
                .background(ReadingPalette.card)
                .padding(horizontal = (13f * scale).dp, vertical = (10f * scale).dp)
                .clickable(openInline),
        ) {
            Row(GlanceModifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                val meta = listOfNotNull(
                    item.kindLabel,
                    item.source.takeIf { it.isNotBlank() },
                    if (item.inProgress) "${item.remainingMinutes}m · ${item.progressPercent}%" else "${item.minutes}m",
                ).joinToString(" · ")
                Text(
                    meta,
                    maxLines = 1,
                    modifier = GlanceModifier.defaultWeight(),
                    style = TextStyle(color = ReadingPalette.muted, fontSize = (11f * scale).sp, fontFamily = FontFamily.SansSerif),
                )
                Spacer(GlanceModifier.width((8f * scale).dp))
                Image(
                    ImageProvider(if (item.saved) R.drawable.ic_w_bookmark_filled else R.drawable.ic_w_bookmark),
                    if (item.saved) "Saved" else "Save",
                    GlanceModifier.size((19f * scale).dp).clickable(
                        actionRunCallback<ToggleReadingSavedAction>(actionParametersOf(readingIdKey to item.id)),
                    ),
                    colorFilter = ColorFilter.tint(if (item.saved) ReadingPalette.accent else ReadingPalette.muted),
                )
            }
            Spacer(GlanceModifier.height((3f * scale).dp))
            Text(
                item.title,
                maxLines = 2,
                style = TextStyle(
                    color = if (item.read) ReadingPalette.muted else ReadingPalette.ink,
                    fontWeight = FontWeight.Medium,
                    fontSize = (14.5f * scale).sp,
                    fontFamily = FontFamily.Serif,
                ),
            )
            if (showExcerpt && item.excerpt.isNotBlank()) {
                Spacer(GlanceModifier.height((2f * scale).dp))
                Text(
                    item.excerpt,
                    maxLines = 2,
                    style = TextStyle(color = ReadingPalette.muted, fontSize = (12f * scale).sp, fontFamily = FontFamily.SansSerif),
                )
            }
            if (item.progressPercent > 0 && !item.read) {
                Spacer(GlanceModifier.height((7f * scale).dp))
                WidgetProgressBar(
                    percent = item.progressPercent,
                    heightDp = (2.2f * scale).coerceAtLeast(2f),
                    fillColor = ReadingPalette.accent,
                    trackColor = ReadingPalette.hairline,
                )
            }
        }
    }
}

/** Smooth 20-segment hairline progress bar built within Glance's 10-child Row limit (4 x 5). */
@Composable
private fun WidgetProgressBar(
    percent: Int,
    heightDp: Float = 3f,
    fillColor: ColorProvider = GlanceTheme.colors.primary,
    trackColor: ColorProvider = GlanceTheme.colors.surfaceVariant,
) {
    val filled = (percent.coerceIn(0, 100) / 5).coerceIn(if (percent > 0) 1 else 0, 20)
    val h = heightDp.dp
    Row(
        GlanceModifier.fillMaxWidth().height(h).cornerRadius((heightDp / 2f).dp).background(trackColor),
    ) {
        for (group in 0 until 4) {
            Row(GlanceModifier.defaultWeight().height(h)) {
                for (slot in 0 until 5) {
                    val idx = group * 5 + slot
                    Box(
                        GlanceModifier
                            .defaultWeight()
                            .height(h)
                            .background(if (idx < filled) fillColor else trackColor),
                    ) {}
                }
            }
        }
    }
}

class OpenReadingInWidgetAction : ActionCallback {
    override suspend fun onAction(context: Context, glanceId: GlanceId, parameters: ActionParameters) {
        val id = parameters[readingIdKey] ?: return
        val g = context.graph
        val appWidgetId = GlanceAppWidgetManager(context).getAppWidgetId(glanceId)
        val item = g.reading.item(id) ?: return
        g.reading.loadContent(item)
        g.widgetConfigs.setOpenReading(appWidgetId, id)
        ReadingWidget().update(context, glanceId)
    }
}

class CloseReadingInWidgetAction : ActionCallback {
    override suspend fun onAction(context: Context, glanceId: GlanceId, parameters: ActionParameters) {
        val appWidgetId = GlanceAppWidgetManager(context).getAppWidgetId(glanceId)
        context.graph.widgetConfigs.setOpenReading(appWidgetId, null)
        ReadingWidget().update(context, glanceId)
    }
}

class TurnReadingPageAction : ActionCallback {
    override suspend fun onAction(context: Context, glanceId: GlanceId, parameters: ActionParameters) {
        val id = parameters[readingIdKey] ?: return
        val delta = parameters[pageDeltaKey] ?: return
        val widthDp = parameters[widthDpKey] ?: 320f
        val heightDp = parameters[heightDpKey] ?: 440f
        val g = context.graph
        val item = g.reading.item(id) ?: return
        val content = g.reading.cachedContent(item) ?: g.reading.loadContent(item).getOrNull() ?: return
        val logicalFontSp = g.prefs.widgetReaderFontSize.value
        val serif = g.prefs.readerSerif.value
        val metrics = widgetReaderMetrics(context, widthDp, heightDp, logicalFontSp)
        val pages = g.reading.pagesFor(
            item = item,
            content = content,
            widthDp = widthDp,
            heightDp = heightDp,
            fontSp = metrics.effectiveFontSp,
            horizMarginDp = metrics.horizMarginDp,
            chromeHeightDp = metrics.chromeHeightDp,
            serif = serif,
            firstPageHeaderLines = metrics.firstPageHeaderLines,
        )
        if (pages.isEmpty()) return
        val cur = com.charles.bento.core.reading.ReadingPagination.pageIndexFor(pages, item.charOffset, item.position, item.progress)
        val target = (cur + delta).coerceIn(0, pages.lastIndex)
        val nextPage = pages[target]
        g.reading.saveProgress(id, position = nextPage.startBlock, progress = nextPage.progress, charOffset = nextPage.startOffset)
        ReadingWidget().update(context, glanceId)
    }
}

class FinishReadingInWidgetAction : ActionCallback {
    override suspend fun onAction(context: Context, glanceId: GlanceId, parameters: ActionParameters) {
        val id = parameters[readingIdKey] ?: return
        val g = context.graph
        val appWidgetId = GlanceAppWidgetManager(context).getAppWidgetId(glanceId)
        g.reading.saveProgress(id, position = 0, progress = 1.0, charOffset = 0)
        g.widgetConfigs.setOpenReading(appWidgetId, null)
        ReadingWidget().update(context, glanceId)
    }
}

class StepWidgetFontAction : ActionCallback {
    override suspend fun onAction(context: Context, glanceId: GlanceId, parameters: ActionParameters) {
        val delta = parameters[fontDeltaKey] ?: return
        val prefs = context.graph.prefs
        prefs.widgetReaderFontSize.value = (prefs.widgetReaderFontSize.value + delta).coerceIn(11, 22)
        ReadingWidget().update(context, glanceId)
    }
}

class ToggleReadingSavedAction : ActionCallback {
    override suspend fun onAction(context: Context, glanceId: GlanceId, parameters: ActionParameters) {
        val id = parameters[readingIdKey] ?: return
        context.graph.widgetData.toggleReadingSaved(id)
        ReadingWidget().update(context, glanceId)
    }
}

class SyncReadingWidgetAction : ActionCallback {
    override suspend fun onAction(context: Context, glanceId: GlanceId, parameters: ActionParameters) {
        val g = context.graph
        if (g.sync.paired) {
            g.sync.syncOnce()
            g.sync.syncNow()
        }
        ReadingWidget().update(context, glanceId)
    }
}

// MARK: Capture buttons

class CaptureWidget : GlanceAppWidget() {
    override val sizeMode = SizeMode.Responsive(setOf(androidx.compose.ui.unit.DpSize(60.dp, 60.dp), androidx.compose.ui.unit.DpSize(180.dp, 60.dp)))

    override suspend fun provideGlance(context: Context, id: GlanceId) {
        provideContent { GlanceTheme { CaptureContent(context) } }
    }
}

class CaptureWidgetReceiver : GlanceAppWidgetReceiver() {
    override val glanceAppWidget: GlanceAppWidget = CaptureWidget()
}

@Composable
private fun CaptureContent(context: Context) {
    val wide = LocalSize.current.width >= 170.dp
    val meeting = Intent(context, ShortcutActivity::class.java).setData(android.net.Uri.parse("bento://shortcut/meeting"))
        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    Row(
        GlanceModifier.fillMaxSize().cornerRadius(28.dp).background(GlanceTheme.colors.widgetBackground).padding(6.dp),
        verticalAlignment = Alignment.CenterVertically, horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        CaptureButton(R.drawable.ic_w_mic, "Capture thought", primary = true, actionStartActivity(capture(context, CaptureActivity.KIND_THOUGHT)))
        if (wide) {
            Spacer(GlanceModifier.width(8.dp))
            CaptureButton(R.drawable.ic_w_task, "New task by voice", primary = false, actionStartActivity(capture(context, CaptureActivity.KIND_TASK)))
            Spacer(GlanceModifier.width(8.dp))
            CaptureButton(R.drawable.ic_w_meeting, "Record meeting", primary = false, actionStartActivity(meeting))
        }
    }
}

@Composable
private fun CaptureButton(icon: Int, description: String, primary: Boolean, onClick: androidx.glance.action.Action) {
    Box(
        GlanceModifier.size(48.dp).cornerRadius(24.dp)
            .background(if (primary) GlanceTheme.colors.primary else GlanceTheme.colors.secondaryContainer).clickable(onClick),
        contentAlignment = Alignment.Center,
    ) {
        Image(ImageProvider(icon), description, GlanceModifier.size(24.dp),
              colorFilter = ColorFilter.tint(if (primary) GlanceTheme.colors.onPrimary else GlanceTheme.colors.onSecondaryContainer))
    }
}

// MARK: Hermes call

/** One tap starts a voice call with Hermes in a new chat. */
class HermesCallWidget : GlanceAppWidget() {
    override suspend fun provideGlance(context: Context, id: GlanceId) {
        provideContent { GlanceTheme { HermesCallContent(context) } }
    }
}

class HermesCallWidgetReceiver : GlanceAppWidgetReceiver() {
    override val glanceAppWidget: GlanceAppWidget = HermesCallWidget()
}

@Composable
private fun HermesCallContent(context: Context) {
    Box(
        GlanceModifier.fillMaxSize().cornerRadius(28.dp).background(GlanceTheme.colors.widgetBackground).padding(6.dp),
        contentAlignment = Alignment.Center,
    ) {
        CaptureButton(R.drawable.ic_w_call, "Call Hermes", primary = true, actionStartActivity(open(context, MainActivity.ACTION_NEW_CALL)))
    }
}

// MARK: Shared pieces

@Composable
private fun WidgetSurface(onClick: androidx.glance.action.Action? = null, content: @Composable () -> Unit) {
    val surface = GlanceModifier.fillMaxSize().cornerRadius(24.dp).background(GlanceTheme.colors.widgetBackground).padding(12.dp)
    Column(if (onClick != null) surface.clickable(onClick) else surface) { content() }
}

@Composable
private fun Header(
    title: String, subtitle: String? = null, menu: Boolean = false, onTitle: androidx.glance.action.Action,
    buttons: List<Pair<Int, androidx.glance.action.Action>>,
) {
    Row(GlanceModifier.fillMaxWidth().padding(bottom = 8.dp), verticalAlignment = Alignment.CenterVertically) {
        // a plain title takes taps across its whole side of the header. A menu title is a button the size of
        // its name and arrow, and the rest of that side is left to the surface behind it.
        val side = GlanceModifier.defaultWeight()
        Row(if (menu) side else side.clickable(onTitle), verticalAlignment = Alignment.CenterVertically) {
            val name = @Composable {
                Text(title, maxLines = 1, style = TextStyle(color = GlanceTheme.colors.onSurface, fontWeight = FontWeight.Bold, fontSize = 18.sp))
            }
            if (menu) {
                Row(GlanceModifier.height(36.dp).clickable(onTitle), verticalAlignment = Alignment.CenterVertically) {
                    name()
                    Image(ImageProvider(R.drawable.ic_w_expand), "Switch list", GlanceModifier.size(20.dp),
                          colorFilter = ColorFilter.tint(GlanceTheme.colors.onSurfaceVariant))
                }
            } else {
                name()
            }
            if (subtitle != null) {
                Spacer(GlanceModifier.width(8.dp))
                Text(subtitle, maxLines = 1, style = TextStyle(color = GlanceTheme.colors.primary, fontSize = 13.sp))
            }
        }
        buttons.forEach { (icon, action) ->
            Spacer(GlanceModifier.width(6.dp))
            Box(
                GlanceModifier.size(36.dp).cornerRadius(18.dp).background(GlanceTheme.colors.secondaryContainer).clickable(action),
                contentAlignment = Alignment.Center,
            ) {
                Image(ImageProvider(icon), null, GlanceModifier.size(20.dp), colorFilter = ColorFilter.tint(GlanceTheme.colors.onSecondaryContainer))
            }
        }
    }
}

@Composable
private fun Empty(text: String) {
    Box(GlanceModifier.fillMaxSize().height(60.dp), contentAlignment = Alignment.Center) {
        Text(text, style = TextStyle(color = GlanceTheme.colors.onSurfaceVariant, fontSize = 14.sp))
    }
}
