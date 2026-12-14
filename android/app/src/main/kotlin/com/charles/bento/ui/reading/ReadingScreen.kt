package com.charles.bento.ui.reading

import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Archive
import androidx.compose.material.icons.outlined.BookmarkBorder
import androidx.compose.material.icons.outlined.CheckCircle
import androidx.compose.material.icons.rounded.Add
import androidx.compose.material.icons.rounded.AutoStories
import androidx.compose.material.icons.rounded.Bookmark
import androidx.compose.material.icons.rounded.CheckCircle
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.Search
import androidx.compose.material.icons.rounded.Settings
import androidx.compose.material.icons.rounded.Sync
import androidx.compose.material.icons.rounded.Unarchive
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilterChip
import androidx.compose.material3.FloatingActionButton
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.navigation.NavController
import com.charles.bento.core.reading.ReadingFormat
import com.charles.bento.core.reading.ReadingItem
import com.charles.bento.core.reading.ReadingItemKind
import com.charles.bento.core.reading.ReadingView
import com.charles.bento.core.reading.isReadingItem
import com.charles.bento.graph
import com.charles.bento.ui.HomeAction
import com.charles.bento.ui.ReaderRoute
import com.charles.bento.ui.SettingsRoute
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ReadingScreen(modifier: Modifier, nav: NavController, action: MutableStateFlow<HomeAction?>) {
    val graph = LocalContext.current.graph
    val scope = rememberCoroutineScope()
    val docs by graph.reading.docs.collectAsStateWithLifecycle()
    var view by rememberSaveable { mutableStateOf(ReadingView.QUEUE) }
    var searching by rememberSaveable { mutableStateOf(false) }
    var query by rememberSaveable { mutableStateOf("") }
    var addDialog by remember { mutableStateOf(false) }
    var initialUrl by remember { mutableStateOf("") }

    val pendingAction by action.collectAsStateWithLifecycle()
    LaunchedEffect(pendingAction) {
        when (val a = pendingAction) {
            is HomeAction.AddReading -> {
                initialUrl = a.url.orEmpty()
                addDialog = true
                action.value = null
            }
            else -> Unit
        }
    }

    val allItems = remember(docs) { docs.filter { it.isReadingItem }.map(ReadingItem::of) }
    val items = remember(allItems, view, query) { ReadingFormat.filterAndSort(allItems, view, query) }

    Scaffold(
        modifier = modifier,
        topBar = {
            TopAppBar(
                title = {
                    if (searching) {
                        OutlinedTextField(
                            value = query,
                            onValueChange = { query = it },
                            placeholder = { Text("Search library") },
                            singleLine = true,
                            modifier = Modifier.fillMaxWidth(),
                        )
                    } else {
                        Column {
                            Text("Reading", style = MaterialTheme.typography.titleLarge)
                            Text(
                                "${items.size} ${if (items.size == 1) "item" else "items"}",
                                style = MaterialTheme.typography.labelMedium,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                        }
                    }
                },
                actions = {
                    IconButton(onClick = {
                        searching = !searching
                        if (!searching) query = ""
                    }) {
                        Icon(if (searching) Icons.Rounded.Close else Icons.Rounded.Search, "Search")
                    }
                    IconButton(onClick = { graph.sync.syncNow() }) {
                        Icon(Icons.Rounded.Sync, "Sync")
                    }
                    IconButton(onClick = { nav.navigate(SettingsRoute) }) {
                        Icon(Icons.Rounded.Settings, "Settings")
                    }
                },
            )
        },
        floatingActionButton = {
            FloatingActionButton(onClick = { initialUrl = ""; addDialog = true }) {
                Icon(Icons.Rounded.Add, "Add article")
            }
        },
    ) { padding ->
        Column(Modifier.fillMaxSize().padding(padding)) {
            Row(
                Modifier
                    .fillMaxWidth()
                    .horizontalScroll(rememberScrollState())
                    .padding(horizontal = 16.dp, vertical = 4.dp),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                ReadingView.entries.forEach { v ->
                    FilterChip(
                        selected = view == v,
                        onClick = { view = v },
                        label = { Text(v.label) },
                    )
                }
            }

            if (items.isEmpty()) {
                Box(Modifier.fillMaxSize().padding(32.dp), contentAlignment = Alignment.Center) {
                    Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(10.dp)) {
                        Icon(
                            Icons.Rounded.AutoStories,
                            contentDescription = null,
                            modifier = Modifier.size(44.dp),
                            tint = MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.6f),
                        )
                        Text(
                            if (query.isNotBlank()) "No matching items" else "Your reading shelf is clear",
                            style = MaterialTheme.typography.titleMedium,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                        Text(
                            "Add an article link, share a page to Bento, or ingest ebooks from the Bento server.",
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                }
            } else {
                LazyColumn(
                    Modifier.fillMaxSize(),
                    contentPadding = PaddingValues(horizontal = 16.dp, vertical = 10.dp),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    items(items, key = { it.id }) { item ->
                        ReadingCard(
                            item = item,
                            onOpen = { nav.navigate(ReaderRoute(item.id)) },
                            onToggleSave = { scope.launch { graph.reading.toggleSaved(item.id) } },
                            onToggleRead = { scope.launch { graph.reading.toggleRead(item.id) } },
                            onToggleArchive = { scope.launch { graph.reading.toggleArchived(item.id) } },
                        )
                    }
                    item { Spacer(Modifier.height(72.dp)) }
                }
            }
        }
    }

    if (addDialog) {
        AddReadingDialog(
            initialUrl = initialUrl,
            onDismiss = { addDialog = false },
            onAdded = { item ->
                addDialog = false
                nav.navigate(ReaderRoute(item.id))
            },
        )
    }
}

@Composable
private fun ReadingCard(
    item: ReadingItem,
    onOpen: () -> Unit,
    onToggleSave: () -> Unit,
    onToggleRead: () -> Unit,
    onToggleArchive: () -> Unit,
) {
    Surface(
        modifier = Modifier.fillMaxWidth().clip(RoundedCornerShape(18.dp)).clickable(onClick = onOpen),
        shape = RoundedCornerShape(18.dp),
        color = if (item.inProgress) MaterialTheme.colorScheme.surfaceContainerHigh else MaterialTheme.colorScheme.surfaceContainer,
        tonalElevation = if (item.inProgress) 3.dp else 1.dp,
    ) {
        Column(Modifier.padding(14.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.fillMaxWidth()) {
                Surface(
                    shape = RoundedCornerShape(8.dp),
                    color = if (item.kind == ReadingItemKind.EBOOK) MaterialTheme.colorScheme.primaryContainer
                    else MaterialTheme.colorScheme.secondaryContainer,
                ) {
                    Text(
                        item.kindLabel,
                        style = MaterialTheme.typography.labelSmall,
                        fontWeight = FontWeight.SemiBold,
                        color = if (item.kind == ReadingItemKind.EBOOK) MaterialTheme.colorScheme.onPrimaryContainer
                        else MaterialTheme.colorScheme.onSecondaryContainer,
                        modifier = Modifier.padding(horizontal = 7.dp, vertical = 2.dp),
                    )
                }
                val meta = listOfNotNull(
                    item.source.takeIf { it.isNotBlank() },
                    if (item.inProgress) "${item.remainingMinutes} min left" else "${item.minutes} min",
                    if (item.inProgress) "${item.progressPercent}%" else null,
                ).joinToString("  ·  ")
                if (meta.isNotEmpty()) {
                    Spacer(Modifier.width(8.dp))
                    Text(
                        meta,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        style = MaterialTheme.typography.labelMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.weight(1f),
                    )
                }
            }
            Spacer(Modifier.height(6.dp))
            Text(
                item.title,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
                style = MaterialTheme.typography.titleMedium,
                fontWeight = FontWeight.SemiBold,
                color = if (item.read) MaterialTheme.colorScheme.onSurfaceVariant else MaterialTheme.colorScheme.onSurface,
            )
            item.author?.takeIf { it.isNotBlank() }?.let { author ->
                Text(
                    author,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    style = MaterialTheme.typography.labelMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier.padding(top = 2.dp),
                )
            }
            if (item.excerpt.isNotBlank()) {
                Text(
                    item.excerpt,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier.padding(top = 4.dp),
                )
            }
            if (item.progress > 0.0) {
                Spacer(Modifier.height(10.dp))
                LinearProgressIndicator(
                    progress = { item.progress.toFloat().coerceIn(0f, 1f) },
                    modifier = Modifier.fillMaxWidth().height(4.dp).clip(RoundedCornerShape(2.dp)),
                )
            }
            Row(
                Modifier.fillMaxWidth().padding(top = 4.dp),
                horizontalArrangement = Arrangement.End,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                IconButton(onClick = onToggleSave, modifier = Modifier.size(36.dp)) {
                    Icon(
                        if (item.saved) Icons.Rounded.Bookmark else Icons.Outlined.BookmarkBorder,
                        contentDescription = if (item.saved) "Unsave" else "Save",
                        tint = if (item.saved) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.size(19.dp),
                    )
                }
                IconButton(onClick = onToggleRead, modifier = Modifier.size(36.dp)) {
                    Icon(
                        if (item.read) Icons.Rounded.CheckCircle else Icons.Outlined.CheckCircle,
                        contentDescription = if (item.read) "Mark unread" else "Mark read",
                        tint = if (item.read) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.size(19.dp),
                    )
                }
                IconButton(onClick = onToggleArchive, modifier = Modifier.size(36.dp)) {
                    Icon(
                        if (item.archived) Icons.Rounded.Unarchive else Icons.Outlined.Archive,
                        contentDescription = if (item.archived) "Unarchive" else "Archive",
                        tint = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.size(19.dp),
                    )
                }
            }
        }
    }
}

@Composable
private fun AddReadingDialog(
    initialUrl: String,
    onDismiss: () -> Unit,
    onAdded: (ReadingItem) -> Unit,
) {
    val graph = LocalContext.current.graph
    val scope = rememberCoroutineScope()
    var url by remember { mutableStateOf(initialUrl) }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }

    AlertDialog(
        onDismissRequest = { if (!busy) onDismiss() },
        title = { Text("Add to reading library") },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                OutlinedTextField(
                    value = url,
                    onValueChange = { url = it; error = null },
                    label = { Text("Article URL") },
                    placeholder = { Text("https://…") },
                    singleLine = true,
                    enabled = !busy,
                    modifier = Modifier.fillMaxWidth(),
                )
                if (error != null) {
                    Text(error!!, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error)
                }
                if (busy) {
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                        CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp)
                        Text("Fetching article…", style = MaterialTheme.typography.bodySmall)
                    }
                }
            }
        },
        confirmButton = {
            TextButton(
                enabled = !busy && url.isNotBlank(),
                onClick = {
                    busy = true
                    error = null
                    scope.launch {
                        graph.reading.addFromUrl(url)
                            .onSuccess(onAdded)
                            .onFailure {
                                error = it.message ?: "Couldn't fetch article"
                                busy = false
                            }
                    }
                },
            ) { Text("Add") }
        },
        dismissButton = {
            TextButton(enabled = !busy, onClick = onDismiss) { Text("Cancel") }
        },
    )
}
