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
import androidx.glance.text.FontWeight
import androidx.glance.text.Text
import androidx.glance.text.TextDecoration
import androidx.glance.text.TextStyle
import androidx.glance.unit.ColorProvider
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

// MARK: Reading library (full-page editorial reading shelf with synced progress)

class ReadingWidget : GlanceAppWidget() {
    override val sizeMode = SizeMode.Exact

    override suspend fun provideGlance(context: Context, id: GlanceId) {
        val graph = context.graph
        val appWidgetId = GlanceAppWidgetManager(context).getAppWidgetId(id)
        provideContent {
            val docs by graph.reading.docs.collectAsState()
            val configs by graph.widgetConfigs.changes.collectAsState()
            val view = remember(configs) { graph.widgetConfigs.readingView(appWidgetId) }
            val list = remember(docs, configs) { graph.widgetData.reading(view, 30) }
            GlanceTheme { ReadingContent(context, appWidgetId, list) }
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
private fun ReadingContent(context: Context, appWidgetId: Int, list: ReadingList) {
    val size = LocalSize.current
    val tall = size.height >= 280.dp
    val switchView = WidgetConfigActivity.intent(context, appWidgetId, WidgetConfigActivity.KIND_READING)
    val openLibrary = actionStartActivity(open(context, MainActivity.ACTION_OPEN_LIBRARY))

    WidgetSurface(onClick = openLibrary) {
        Header(
            title = list.title,
            menu = true,
            subtitle = list.items.size.takeIf { it > 0 }?.toString(),
            onTitle = actionStartActivity(switchView),
            buttons = listOf(
                R.drawable.ic_w_sync to actionRunCallback<SyncReadingWidgetAction>(),
                R.drawable.ic_w_add to actionStartActivity(open(context, MainActivity.ACTION_ADD_READING)),
            ),
        )
        if (list.items.isEmpty()) {
            Box(
                GlanceModifier.fillMaxSize().clickable(actionStartActivity(open(context, MainActivity.ACTION_ADD_READING))),
                contentAlignment = Alignment.Center,
            ) {
                Column(horizontalAlignment = Alignment.CenterHorizontally) {
                    Image(
                        ImageProvider(R.drawable.ic_w_book),
                        "Reading library",
                        GlanceModifier.size(30.dp),
                        colorFilter = ColorFilter.tint(GlanceTheme.colors.onSurfaceVariant),
                    )
                    Spacer(GlanceModifier.height(8.dp))
                    Text(
                        "Your reading shelf is clear",
                        style = TextStyle(color = GlanceTheme.colors.onSurface, fontWeight = FontWeight.Medium, fontSize = 15.sp),
                    )
                    Spacer(GlanceModifier.height(2.dp))
                    Text(
                        "Tap to add an article or sync from Bento",
                        style = TextStyle(color = GlanceTheme.colors.onSurfaceVariant, fontSize = 12.sp),
                    )
                }
            }
            return@WidgetSurface
        }

        val hero = if (tall) list.items.firstOrNull { it.inProgress } ?: list.items.firstOrNull() else null
        val rest = if (hero != null) list.items.drop(1) else list.items

        if (hero != null) {
            ReadingHeroCard(context, hero)
            if (rest.isNotEmpty()) Spacer(GlanceModifier.height(10.dp))
        }

        if (rest.isNotEmpty()) {
            LazyColumn(GlanceModifier.fillMaxSize()) {
                items(rest, itemId = { it.id.hashCode().toLong() }) { item ->
                    ReadingRowCard(context, item, showExcerpt = tall)
                }
            }
        }
    }
}

@Composable
private fun ReadingHeroCard(context: Context, item: ReadingCard) {
    val openItem = actionStartActivity(open(context, MainActivity.ACTION_OPEN_READING, item.id))
    Column(
        GlanceModifier
            .fillMaxWidth()
            .cornerRadius(18.dp)
            .background(GlanceTheme.colors.primaryContainer)
            .padding(horizontal = 14.dp, vertical = 12.dp)
            .clickable(openItem),
    ) {
        Row(GlanceModifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            Text(
                if (item.inProgress) "CONTINUE READING" else "UP NEXT",
                maxLines = 1,
                style = TextStyle(
                    color = GlanceTheme.colors.primary,
                    fontWeight = FontWeight.Bold,
                    fontSize = 11.sp,
                ),
            )
            Spacer(GlanceModifier.width(8.dp))
            val meta = listOfNotNull(
                item.kindLabel,
                item.source.takeIf { it.isNotBlank() },
            ).joinToString(" · ")
            Text(
                meta,
                maxLines = 1,
                modifier = GlanceModifier.defaultWeight(),
                style = TextStyle(color = GlanceTheme.colors.onPrimaryContainer, fontSize = 11.sp),
            )
            Text(
                if (item.inProgress) "${item.remainingMinutes}m left" else "${item.minutes} min",
                maxLines = 1,
                style = TextStyle(color = GlanceTheme.colors.primary, fontWeight = FontWeight.Medium, fontSize = 11.sp),
            )
        }
        Spacer(GlanceModifier.height(5.dp))
        Text(
            item.title,
            maxLines = 2,
            style = TextStyle(
                color = GlanceTheme.colors.onPrimaryContainer,
                fontWeight = FontWeight.Bold,
                fontSize = 16.sp,
            ),
        )
        val sub = item.author?.takeIf { it.isNotBlank() } ?: item.excerpt.takeIf { it.isNotBlank() }
        if (sub != null) {
            Spacer(GlanceModifier.height(3.dp))
            Text(
                sub,
                maxLines = 2,
                style = TextStyle(color = GlanceTheme.colors.onPrimaryContainer, fontSize = 12.sp),
            )
        }
        if (item.progressPercent > 0) {
            Spacer(GlanceModifier.height(9.dp))
            Row(GlanceModifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                Box(GlanceModifier.defaultWeight()) {
                    WidgetProgressBar(item.progressPercent)
                }
                Spacer(GlanceModifier.width(8.dp))
                Text(
                    "${item.progressPercent}%",
                    maxLines = 1,
                    style = TextStyle(
                        color = GlanceTheme.colors.onPrimaryContainer,
                        fontWeight = FontWeight.Medium,
                        fontSize = 11.sp,
                    ),
                )
            }
        }
    }
}

@Composable
private fun ReadingRowCard(context: Context, item: ReadingCard, showExcerpt: Boolean) {
    val openItem = actionStartActivity(open(context, MainActivity.ACTION_OPEN_READING, item.id))
    Column(GlanceModifier.fillMaxWidth().padding(bottom = 7.dp)) {
        Column(
            GlanceModifier
                .fillMaxWidth()
                .cornerRadius(14.dp)
                .background(GlanceTheme.colors.secondaryContainer)
                .padding(horizontal = 12.dp, vertical = 10.dp)
                .clickable(openItem),
        ) {
            Row(GlanceModifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                val meta = listOfNotNull(
                    item.kindLabel,
                    item.source.takeIf { it.isNotBlank() },
                    if (item.inProgress) "${item.remainingMinutes}m left · ${item.progressPercent}%" else "${item.minutes} min",
                ).joinToString("  ·  ")
                Text(
                    meta,
                    maxLines = 1,
                    modifier = GlanceModifier.defaultWeight(),
                    style = TextStyle(color = GlanceTheme.colors.onSurfaceVariant, fontSize = 11.sp),
                )
                Spacer(GlanceModifier.width(6.dp))
                Image(
                    ImageProvider(if (item.saved) R.drawable.ic_w_bookmark_filled else R.drawable.ic_w_bookmark),
                    if (item.saved) "Saved" else "Save",
                    GlanceModifier.size(18.dp).clickable(
                        actionRunCallback<ToggleReadingSavedAction>(actionParametersOf(readingIdKey to item.id)),
                    ),
                    colorFilter = ColorFilter.tint(if (item.saved) GlanceTheme.colors.primary else GlanceTheme.colors.onSurfaceVariant),
                )
            }
            Spacer(GlanceModifier.height(3.dp))
            Text(
                item.title,
                maxLines = 2,
                style = TextStyle(
                    color = if (item.read) GlanceTheme.colors.onSurfaceVariant else GlanceTheme.colors.onSecondaryContainer,
                    fontWeight = FontWeight.Medium,
                    fontSize = 14.sp,
                ),
            )
            if (showExcerpt && item.excerpt.isNotBlank()) {
                Spacer(GlanceModifier.height(2.dp))
                Text(
                    item.excerpt,
                    maxLines = 2,
                    style = TextStyle(color = GlanceTheme.colors.onSurfaceVariant, fontSize = 12.sp),
                )
            }
            if (item.progressPercent > 0 && !item.read) {
                Spacer(GlanceModifier.height(7.dp))
                WidgetProgressBar(item.progressPercent)
            }
        }
    }
}

/** Crisp progress bar built from Glance segments (no bitmap needed). */
@Composable
private fun WidgetProgressBar(percent: Int) {
    val filled = (percent.coerceIn(0, 100) / 10).coerceIn(if (percent > 0) 1 else 0, 10)
    Row(
        GlanceModifier.fillMaxWidth().height(4.dp).cornerRadius(2.dp).background(GlanceTheme.colors.surfaceVariant),
    ) {
        for (i in 0 until 10) {
            Box(
                GlanceModifier
                    .defaultWeight()
                    .height(4.dp)
                    .background(if (i < filled) GlanceTheme.colors.primary else GlanceTheme.colors.surfaceVariant),
            ) {}
        }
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
