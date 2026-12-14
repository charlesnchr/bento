package com.charles.bento.widget

import com.charles.bento.AppGraph
import com.charles.bento.core.todo.TodoListView
import com.charles.bento.core.todo.TodoRow
import com.charles.bento.core.todo.TodoStore
import com.charles.bento.core.todo.due
import com.charles.bento.core.todo.isCompleted
import com.charles.bento.core.todo.name
import com.charles.bento.core.todo.priority
import com.charles.bento.core.todo.project
import com.charles.bento.core.todo.title
import com.charles.bento.ui.todo.SnapshotRepo

/** The widgets' view of the stores (snapshots: no engine-thread hop needed to read). */
class AppWidgetData(private val graph: AppGraph) : WidgetData {
    private var notesSource: WidgetNotes? = null

    /** Notes come from the notes module once it's wired. */
    interface WidgetNotes {
        fun notes(limit: Int): List<NoteCard>
        fun note(id: String): NoteCard?
        suspend fun toggleChecklistItem(noteId: String, line: Int)
    }

    fun attachNotes(n: WidgetNotes) { notesSource = n }

    override fun notes(limit: Int) = notesSource?.notes(limit).orEmpty()
    override fun note(id: String) = notesSource?.note(id)
    override suspend fun toggleChecklistItem(noteId: String, line: Int) { notesSource?.toggleChecklistItem(noteId, line) }

    override fun tasks(view: String, limit: Int): TaskList {
        val todo = graph.todo
        val store = TodoStore(SnapshotRepo(todo.docs.value))
        val dates = todo.dates()
        val v = WidgetConfigs.resolve(view, store.projects.map { it.id })
        val tasks = store.rows(v, false, dates).filterIsInstance<TodoRow.Task>().map { it.doc }.take(limit)
        val overdue = tasks.count { t -> t.due?.let(dates::isOverdue) == true }
        return TaskList(store.title(v), tasks.map { t ->
            TaskCard(
                id = t.id, title = t.title, due = t.due?.let(dates::label),
                overdue = t.due?.let(dates::isOverdue) == true, priority = t.priority,
                project = if (v is TodoListView.Project) null else t.project?.let { pid -> store.projects.firstOrNull { it.id == pid }?.name },
                completed = t.isCompleted,
            )
        }, overdue)
    }

    override suspend fun toggleTask(id: String) {
        graph.todo.perform { toggleComplete(listOf(id)) }
    }

    override fun reading(view: String, limit: Int): ReadingList {
        val rv = com.charles.bento.core.reading.ReadingView.fromId(view)
        val items = graph.reading.items(rv)
        val inProgress = items.count { it.inProgress }
        return ReadingList(
            title = rv.label,
            items = items.take(limit).map { item ->
                ReadingCard(
                    id = item.id,
                    title = item.title,
                    author = item.author,
                    source = item.source,
                    kindLabel = item.kindLabel,
                    isBook = item.kind == com.charles.bento.core.reading.ReadingItemKind.EBOOK,
                    excerpt = item.excerpt,
                    minutes = item.minutes,
                    remainingMinutes = item.remainingMinutes,
                    progressPercent = item.progressPercent,
                    inProgress = item.inProgress,
                    saved = item.saved,
                    read = item.read,
                )
            },
            inProgressCount = inProgress,
        )
    }

    override suspend fun toggleReadingSaved(id: String) {
        graph.reading.toggleSaved(id)
    }
}
