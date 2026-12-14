package com.charles.bento.ui.reading

import android.content.Intent
import android.net.Uri
import androidx.compose.foundation.background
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
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.ArrowBack
import androidx.compose.material.icons.automirrored.rounded.OpenInNew
import androidx.compose.material.icons.outlined.BookmarkBorder
import androidx.compose.material.icons.outlined.CheckCircle
import androidx.compose.material.icons.rounded.Bookmark
import androidx.compose.material.icons.rounded.CheckCircle
import androidx.compose.material.icons.rounded.TextDecrease
import androidx.compose.material.icons.rounded.TextIncrease
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableDoubleStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.navigation.NavController
import com.charles.bento.core.reading.ReadingBlock
import com.charles.bento.core.reading.ReadingFormat
import com.charles.bento.core.reading.ReadingItem
import com.charles.bento.core.reading.isReadingItem
import com.charles.bento.graph
import com.charles.bento.ui.theme.SansFlex
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.launch
import kotlin.math.roundToInt

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ReaderScreen(id: String, nav: NavController) {
    val context = LocalContext.current
    val graph = context.graph
    val scope = rememberCoroutineScope()
    val docs by graph.reading.docs.collectAsStateWithLifecycle()
    val item = remember(docs, id) { docs.firstOrNull { it.id == id && it.isReadingItem }?.let(ReadingItem::of) }

    var content by remember(id) { mutableStateOf<String?>(null) }
    var loading by remember(id) { mutableStateOf(true) }
    var error by remember(id) { mutableStateOf<String?>(null) }
    var reloadKey by remember(id) { mutableIntStateOf(0) }

    var fontSp by remember { mutableIntStateOf(graph.prefs.readerFontSize.value) }
    var useSerif by remember { mutableStateOf(graph.prefs.readerSerif.value) }

    LaunchedEffect(item?.id, item?.effectiveContentId, reloadKey) {
        val current = item ?: return@LaunchedEffect
        loading = true
        error = null
        graph.reading.loadContent(current)
            .onSuccess {
                content = it
                loading = false
            }
            .onFailure {
                error = it.message ?: "Couldn't load document"
                loading = false
            }
    }

    val blocks = remember(content) { content?.let(ReadingFormat::parseBlocks).orEmpty() }
    val listState = rememberLazyListState()
    var restored by remember(id) { mutableStateOf(false) }
    var latestPos by remember(id) { mutableIntStateOf(item?.position ?: 0) }
    var latestProg by remember(id) { mutableDoubleStateOf(item?.progress ?: 0.0) }

    // Restore exact synced reading position as soon as blocks are ready.
    LaunchedEffect(blocks, item?.id) {
        if (!restored && blocks.isNotEmpty() && item != null) {
            val target = item.position.coerceIn(0, blocks.size)
            if (target > 0) listState.scrollToItem(target)
            latestPos = target
            latestProg = item.progress
            restored = true
        }
    }

    // Track scroll position and sync back to the server (debounced while reading).
    LaunchedEffect(blocks, restored, item?.id) {
        if (!restored || blocks.isEmpty() || item == null) return@LaunchedEffect
        snapshotFlow {
            val first = listState.firstVisibleItemIndex.coerceIn(0, blocks.size)
            val atEnd = !listState.canScrollForward
            val prog = if (atEnd) 1.0 else (first.toDouble() / blocks.size.toDouble()).coerceIn(0.0, 0.99)
            first to prog
        }.distinctUntilChanged().collectLatest { (pos, prog) ->
            latestPos = pos
            latestProg = prog
            delay(800)
            graph.reading.saveProgress(item.id, pos, prog, charOffset = 0)
        }
    }

    // Flush the exact position immediately on leaving the reader so closing never loses your place.
    DisposableEffect(id) {
        onDispose {
            if (restored) {
                graph.main.launch { graph.reading.saveProgress(id, latestPos, latestProg, charOffset = 0) }
            }
        }
    }

    val pct = (latestProg * 100.0).roundToInt().coerceIn(0, 100)
    val family = if (useSerif) FontFamily.Serif else SansFlex

    Scaffold(
        topBar = {
            Column {
                TopAppBar(
                    navigationIcon = {
                        IconButton(onClick = { nav.popBackStack() }) {
                            Icon(Icons.AutoMirrored.Rounded.ArrowBack, "Back")
                        }
                    },
                    title = {
                        Text(
                            if (pct >= 98) "Finished" else "$pct%",
                            style = MaterialTheme.typography.labelLarge,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    },
                    actions = {
                        IconButton(onClick = {
                            fontSp = (fontSp - 1).coerceAtLeast(14)
                            graph.prefs.readerFontSize.value = fontSp
                        }) { Icon(Icons.Rounded.TextDecrease, "Smaller text") }
                        IconButton(onClick = {
                            fontSp = (fontSp + 1).coerceAtMost(24)
                            graph.prefs.readerFontSize.value = fontSp
                        }) { Icon(Icons.Rounded.TextIncrease, "Larger text") }
                        TextButton(onClick = {
                            useSerif = !useSerif
                            graph.prefs.readerSerif.value = useSerif
                        }) { Text(if (useSerif) "Serif" else "Sans") }
                        if (item != null) {
                            IconButton(onClick = { scope.launch { graph.reading.toggleSaved(item.id) } }) {
                                Icon(
                                    if (item.saved) Icons.Rounded.Bookmark else Icons.Outlined.BookmarkBorder,
                                    "Save",
                                    tint = if (item.saved) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurfaceVariant,
                                )
                            }
                            item.url?.takeIf { it.isNotBlank() }?.let { itemUrl ->
                                IconButton(onClick = {
                                    runCatching {
                                        context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(itemUrl)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                                    }
                                }) { Icon(Icons.AutoMirrored.Rounded.OpenInNew, "Open original") }
                            }
                        }
                    },
                )
                LinearProgressIndicator(
                    progress = { latestProg.toFloat().coerceIn(0f, 1f) },
                    modifier = Modifier.fillMaxWidth().height(3.dp),
                )
            }
        },
    ) { padding ->
        Box(Modifier.fillMaxSize().padding(padding), contentAlignment = Alignment.TopCenter) {
            when {
                item == null -> Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                    Text("Item not found", color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
                loading -> Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                    CircularProgressIndicator()
                }
                error != null -> Box(Modifier.fillMaxSize().padding(32.dp), contentAlignment = Alignment.Center) {
                    Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(12.dp)) {
                        Text(error!!, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.error)
                        Button(onClick = { reloadKey++ }) { Text("Retry") }
                    }
                }
                else -> LazyColumn(
                    state = listState,
                    modifier = Modifier.fillMaxSize().widthIn(max = 680.dp),
                    contentPadding = PaddingValues(horizontal = 22.dp, vertical = 20.dp),
                    verticalArrangement = Arrangement.spacedBy(16.dp),
                ) {
                    item(key = "header") {
                        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                Surface(
                                    shape = RoundedCornerShape(8.dp),
                                    color = MaterialTheme.colorScheme.primaryContainer,
                                ) {
                                    Text(
                                        item.kindLabel,
                                        style = MaterialTheme.typography.labelSmall,
                                        fontWeight = FontWeight.SemiBold,
                                        color = MaterialTheme.colorScheme.onPrimaryContainer,
                                        modifier = Modifier.padding(horizontal = 8.dp, vertical = 3.dp),
                                    )
                                }
                                val meta = listOfNotNull(
                                    item.source.takeIf { it.isNotBlank() },
                                    "${item.minutes} min read",
                                ).joinToString("  ·  ")
                                if (meta.isNotEmpty()) {
                                    Text(meta, style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
                                }
                            }
                            Text(
                                item.title,
                                style = MaterialTheme.typography.headlineSmall.copy(
                                    fontFamily = family,
                                    fontWeight = FontWeight.Bold,
                                    lineHeight = (fontSp + 12).sp,
                                ),
                            )
                            item.author?.takeIf { it.isNotBlank() }?.let { author ->
                                Text(
                                    "By $author",
                                    style = MaterialTheme.typography.bodySmall,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                )
                            }
                            HorizontalDivider(Modifier.padding(top = 6.dp))
                        }
                    }

                    itemsIndexed(blocks, key = { idx, _ -> "b-$idx" }) { _, block ->
                        when (block) {
                            is ReadingBlock.Heading -> Text(
                                block.text,
                                style = MaterialTheme.typography.titleLarge.copy(
                                    fontFamily = family,
                                    fontSize = (if (block.level == 1) fontSp + 5 else fontSp + 3).sp,
                                    lineHeight = (if (block.level == 1) fontSp + 12 else fontSp + 9).sp,
                                    fontWeight = FontWeight.SemiBold,
                                ),
                                modifier = Modifier.padding(top = 10.dp),
                            )
                            is ReadingBlock.Quote -> Row(Modifier.fillMaxWidth().padding(vertical = 2.dp)) {
                                Box(
                                    Modifier
                                        .width(3.dp)
                                        .height(24.dp)
                                        .clip(RoundedCornerShape(2.dp))
                                        .background(MaterialTheme.colorScheme.primary),
                                )
                                Spacer(Modifier.width(12.dp))
                                Text(
                                    block.text,
                                    style = MaterialTheme.typography.bodyLarge.copy(
                                        fontFamily = family,
                                        fontSize = fontSp.sp,
                                        lineHeight = (fontSp * 1.55f).sp,
                                        fontStyle = FontStyle.Italic,
                                    ),
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                )
                            }
                            is ReadingBlock.Bullet -> Row(Modifier.fillMaxWidth()) {
                                Text(
                                    "•",
                                    fontSize = fontSp.sp,
                                    color = MaterialTheme.colorScheme.primary,
                                    modifier = Modifier.padding(end = 10.dp),
                                )
                                Text(
                                    block.text,
                                    style = MaterialTheme.typography.bodyLarge.copy(
                                        fontFamily = family,
                                        fontSize = fontSp.sp,
                                        lineHeight = (fontSp * 1.58f).sp,
                                    ),
                                )
                            }
                            is ReadingBlock.Paragraph -> Text(
                                block.text,
                                style = MaterialTheme.typography.bodyLarge.copy(
                                    fontFamily = family,
                                    fontSize = fontSp.sp,
                                    lineHeight = (fontSp * 1.62f).sp,
                                ),
                            )
                        }
                    }

                    item(key = "footer") {
                        Column(Modifier.fillMaxWidth().padding(top = 16.dp, bottom = 36.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                            HorizontalDivider()
                            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                                OutlinedButton(onClick = { scope.launch { graph.reading.toggleRead(item.id) } }) {
                                    Icon(
                                        if (item.read) Icons.Rounded.CheckCircle else Icons.Outlined.CheckCircle,
                                        contentDescription = null,
                                        modifier = Modifier.size(18.dp),
                                    )
                                    Spacer(Modifier.width(8.dp))
                                    Text(if (item.read) "Finished" else "Mark finished")
                                }
                                TextButton(onClick = { nav.popBackStack() }) { Text("Back to library") }
                            }
                        }
                    }
                }
            }
        }
    }
}
