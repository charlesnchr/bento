package com.charles.bento.ui.voice

import android.Manifest
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.ExpandLess
import androidx.compose.material.icons.rounded.ExpandMore
import androidx.compose.material.icons.rounded.Groups
import androidx.compose.material.icons.rounded.Mic
import androidx.compose.material.icons.rounded.MicNone
import androidx.compose.material.icons.rounded.RadioButtonUnchecked
import androidx.compose.material.icons.rounded.Stop
import androidx.compose.material.icons.rounded.TextFields
import androidx.compose.material3.Button
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilledIconButton
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.VerticalDivider
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.LifecycleResumeEffect
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.navigation.NavController
import com.charles.bento.graph
import com.charles.bento.ui.BentoHeader
import com.charles.bento.ui.FilterOption
import com.charles.bento.ui.FilterStrip
import com.charles.bento.ui.LiveTranscript
import com.charles.bento.ui.MeetingRoute
import com.charles.bento.ui.SettingsRoute
import com.charles.bento.ui.settings.RestrictedSettings
import com.charles.bento.ui.settings.SettingsPage
import com.charles.bento.ui.settings.Setup
import com.charles.bento.ui.settings.scanPairingCode
import com.charles.bento.voice.DictationState
import com.charles.bento.voice.DictationTarget
import com.charles.bento.voice.FieldContext

/** Summary of a meeting for the list (from the meeting store). */
data class MeetingRow(val id: String, val title: String, val subtitle: String, val recording: Boolean)

/** Summary of a dictation for the history list. */
data class HistoryRow(val id: String, val text: String, val subtitle: String, val failed: Boolean)

/** What the Voice tab lists; wired to the meeting and history stores. */
interface VoiceLists {
    val meetings: kotlinx.coroutines.flow.StateFlow<List<MeetingRow>>
    val history: kotlinx.coroutines.flow.StateFlow<List<HistoryRow>>
    val recordingMeeting: kotlinx.coroutines.flow.StateFlow<String?>
    /** False when it can't start (no key, no microphone permission). */
    fun startMeeting(): Boolean
    fun stopMeeting()
    fun retry(historyId: String)
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun VoiceScreen(modifier: Modifier, nav: NavController) {
    val context = LocalContext.current
    val graph = context.graph
    var tick by remember { mutableIntStateOf(0) }
    LifecycleResumeEffect(Unit) { tick++; onPauseOrDispose { } }
    val lists = graph.voiceLists
    val meetings by lists.meetings.collectAsStateWithLifecycle()
    val history by lists.history.collectAsStateWithLifecycle()
    val recording by lists.recordingMeeting.collectAsStateWithLifecycle()
    var openWhenStarted by remember { mutableStateOf(false) }
    androidx.compose.runtime.LaunchedEffect(recording) {
        if (openWhenStarted && recording != null) { openWhenStarted = false; nav.navigate(MeetingRoute(recording!!)) }
    }

    var showMeetings by rememberSaveable { mutableStateOf(false) }
    val controls: LazyListScope.() -> Unit = {
        item { SetupCard(tick) }
        item {
            FlowRow(Modifier.fillMaxWidth().padding(horizontal = 10.dp), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                TextButton(onClick = { nav.navigate(SettingsRoute(SettingsPage.Mic)) }) {
                    Icon(Icons.Rounded.MicNone, null, Modifier.size(18.dp))
                    Text("Mic button", Modifier.padding(start = 6.dp))
                }
                TextButton(onClick = { nav.navigate(SettingsRoute(SettingsPage.Style)) }) {
                    Icon(Icons.Rounded.TextFields, null, Modifier.size(18.dp))
                    Text("Output style", Modifier.padding(start = 6.dp))
                }
            }
        }
        item { TryIt() }
        item {
            MeetingCard(recording != null, onToggle = {
                if (recording != null) lists.stopMeeting() else if (lists.startMeeting()) openWhenStarted = true
            }, onOpen = { recording?.let { nav.navigate(MeetingRoute(it)) } })
        }
    }
    val recent: LazyListScope.() -> Unit = {
        item {
            FilterStrip {
                FilterOption("Recent dictations", !showMeetings) { showMeetings = false }
                FilterOption("Meetings", showMeetings) { showMeetings = true }
            }
        }
        if (showMeetings) {
            if (meetings.isEmpty()) item { HistoryHint("Recorded meetings will appear here.") }
            items(meetings, key = { "m" + it.id }) { m ->
                ListRow(m.title, m.subtitle, Icons.Rounded.Groups) { nav.navigate(MeetingRoute(m.id)) }
            }
        } else {
            if (history.isEmpty()) item { HistoryHint("Your dictations will appear here. Tap one to copy it.") }
            items(history, key = { "h" + it.id }) { h ->
                ListRow(h.text, h.subtitle, Icons.Rounded.Mic, error = h.failed) {
                    if (h.failed) lists.retry(h.id) else copy(context, h.text)
                }
            }
        }
    }
    Column(modifier.fillMaxSize().imePadding()) {
        BentoHeader("Voice", nav)
        BoxWithConstraints(Modifier.fillMaxSize()) {
            val padding = PaddingValues(bottom = 24.dp)
            if (maxWidth >= 760.dp) {
                Row(Modifier.fillMaxSize()) {
                    LazyColumn(Modifier.weight(0.46f), contentPadding = padding, content = controls)
                    VerticalDivider(color = MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.55f))
                    LazyColumn(Modifier.weight(0.54f), contentPadding = padding, content = recent)
                }
            } else {
                LazyColumn(Modifier.fillMaxSize(), contentPadding = padding) {
                    controls()
                    recent()
                }
            }
        }
    }
}

private fun copy(context: android.content.Context, text: String) {
    context.getSystemService(android.content.ClipboardManager::class.java)
        ?.setPrimaryClip(android.content.ClipData.newPlainText("Dictation", text))
}

@Composable
private fun SetupCard(tick: Int) {
    val context = LocalContext.current
    val graph = context.graph
    val mic = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) {}
    val secrets by graph.secrets.version.collectAsStateWithLifecycle()
    val server by graph.prefs.server.flow.collectAsStateWithLifecycle()
    var pairing by remember { mutableStateOf<com.charles.bento.settings.Pairing?>(null) }
    pairing?.let { p -> com.charles.bento.ui.settings.PairingDialog(p) { pairing = null } }
    var editKey by remember { mutableStateOf(false) }
    if (editKey) com.charles.bento.ui.settings.GeminiKeyDialog { editKey = false }
    val a11yOn = remember(tick) { Setup.accessibilityEnabled(context) }
    // the accessibility guide: the step shown (null: closed), and which screen Bento sent the user to
    var guide by rememberSaveable { mutableStateOf<AccessibilityGuide.Step?>(null) }
    var opened by rememberSaveable { mutableStateOf<String?>(null) }
    var retry by rememberSaveable { mutableStateOf(false) }
    var offeredAfterDirect by rememberSaveable { mutableStateOf(false) }
    val needsGuide = remember(tick) { RestrictedSettings.likely(context) }
    androidx.compose.runtime.LaunchedEffect(tick) {
        if (a11yOn) { guide = null; retry = false }
        // back from Settings
        val o = opened ?: return@LaunchedEffect
        opened = null
        when {
            a11yOn -> {}
            o == DIRECT -> if (AccessibilityGuide.offerAfterDirect(android.os.Build.VERSION.SDK_INT, offeredAfterDirect)) {
                // probably greyed out, and tapping it showed the notice: App info is next (once; the row still goes straight there)
                offeredAfterDirect = true
                guide = AccessibilityGuide.Step.AllowInAppInfo
                retry = false
            }
            else -> AccessibilityGuide.Step.valueOf(o).let { guide = AccessibilityGuide.afterReturn(it); retry = it == AccessibilityGuide.Step.TurnOn }
        }
    }
    guide?.takeIf { !a11yOn }?.let { step ->
        AccessibilityGuideDialog(
            step, retry,
            onSelect = { guide = it; retry = false },
            onOpen = {
                opened = it.name
                if (it == AccessibilityGuide.Step.AllowInAppInfo) Setup.openAppInfo(context) else Setup.openAccessibilityList(context)
            },
            onDismiss = { guide = null },
        )
    }
    val steps = remember(tick, secrets, server, needsGuide) {
        listOf(
            Step("Pair with your Mac", "Sync notes, tasks and your dictionary", server.isNotBlank() && graph.secrets.syncToken != null) {
                scanPairingCode(context) { p -> pairing = p }
            },
            Step("Gemini API key", "Comes with the pairing code, or tap to paste one", graph.secrets.geminiKey != null) { editKey = true },
            Step("Microphone", "Allow Bento to listen when you ask it to", Setup.hasMic(context)) { mic.launch(Manifest.permission.RECORD_AUDIO) },
            Step("Dictate in any app", AccessibilityGuide.summary(a11yOn, needsGuide), a11yOn) {
                if (needsGuide) { guide = AccessibilityGuide.Step.SeeNotice; retry = false } else { opened = DIRECT; Setup.openAccessibility(context) }
            },
            Step("Keep it running", "Allow background activity (ColorOS)", Setup.ignoringBatteryOptimizations(context)) { Setup.requestBatteryExemption(context) },
        )
    }
    val remaining = steps.filterNot { it.done }
    if (remaining.isEmpty()) return
    var expanded by rememberSaveable { mutableStateOf(!Setup.hasMic(context) || graph.secrets.geminiKey == null) }
    Surface(Modifier.padding(horizontal = 16.dp, vertical = 6.dp).fillMaxWidth(),
        shape = RoundedCornerShape(20.dp), color = MaterialTheme.colorScheme.primaryContainer) {
        Column {
            Row(Modifier.fillMaxWidth().clickable { expanded = !expanded }.heightIn(min = 56.dp).padding(horizontal = 18.dp),
                verticalAlignment = Alignment.CenterVertically) {
                Text("Finish setup", Modifier.weight(1f), style = MaterialTheme.typography.titleMedium)
                Text("${remaining.size} left", style = MaterialTheme.typography.labelLarge)
                Icon(if (expanded) Icons.Rounded.ExpandLess else Icons.Rounded.ExpandMore,
                    if (expanded) "Collapse" else "Expand", Modifier.padding(start = 8.dp))
            }
            if (expanded) remaining.forEach { s ->
                Row(
                    Modifier.fillMaxWidth().clickable(onClick = s.action)
                        .padding(horizontal = 20.dp, vertical = 10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Icon(Icons.Rounded.RadioButtonUnchecked, null, tint = MaterialTheme.colorScheme.onPrimaryContainer)
                    Spacer(Modifier.width(14.dp))
                    Column(Modifier.weight(1f)) {
                        Text(s.title, style = MaterialTheme.typography.bodyLarge, color = MaterialTheme.colorScheme.onPrimaryContainer)
                        Text(s.detail, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onPrimaryContainer.copy(alpha = 0.75f))
                    }
                }
            }
        }
    }
}

/** [SetupCard]'s marker for "sent straight to Accessibility, without the guide". */
private const val DIRECT = "direct"

private class Step(val title: String, val detail: String, val done: Boolean, val action: () -> Unit)

/** A field inside Bento to try dictation (and voice edits) without leaving the app. */
@Composable
private fun TryIt() {
    val graph = LocalContext.current.graph
    val state by graph.dictation.state.collectAsStateWithLifecycle()
    var value by rememberSaveable(stateSaver = TextFieldValue.Saver) { mutableStateOf(TextFieldValue("")) }
    val listening = state is DictationState.Listening
    Column(Modifier.padding(horizontal = 16.dp, vertical = 8.dp)) {
        OutlinedTextField(
            value = value, onValueChange = { value = it },
            modifier = Modifier.fillMaxWidth(),
            minLines = 2, maxLines = 6, shape = RoundedCornerShape(18.dp),
            placeholder = { Text("Tap the mic to start") },
            trailingIcon = {
                FilledIconButton(modifier = Modifier.padding(end = 6.dp), onClick = {
                    if (listening) graph.dictation.stop()
                    else graph.dictation.start(
                        DictationTarget.Editor(
                            commit = { text ->
                                val v = value
                                val before = v.text.substring(0, v.selection.start)
                                val ins = com.charles.bento.voice.TextInserter.spaced(text, before, v.text.substring(v.selection.end))
                                val t = before + ins + v.text.substring(v.selection.end)
                                value = TextFieldValue(t, TextRange(before.length + ins.length))
                            },
                            context = FieldContext(appLabel = "Bento", hint = "A test note", textBefore = value.text),
                        ),
                        handsFree = true,
                    )
                }) { Icon(if (listening) Icons.Rounded.Stop else Icons.Rounded.Mic, "Dictate") }
            },
        )
        val transcript = when (val s = state) {
            is DictationState.Listening -> s.partial.ifBlank { "Listening…" }
            is DictationState.Processing -> "Transcribing…"
            is DictationState.Failed -> s.message
            else -> null
        }
        if (transcript != null) LiveTranscript(
            transcript, Modifier.padding(start = 16.dp, end = 16.dp, top = 4.dp), maxHeight = 96.dp,
            style = MaterialTheme.typography.bodySmall,
            color = if (state is DictationState.Failed) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurfaceVariant,
        )
    }
}

@Composable
private fun MeetingCard(recording: Boolean, onToggle: () -> Unit, onOpen: () -> Unit) {
    Surface(
        Modifier.padding(horizontal = 16.dp, vertical = 8.dp).fillMaxWidth().clickable(enabled = recording, onClick = onOpen),
        shape = RoundedCornerShape(20.dp), color = MaterialTheme.colorScheme.surfaceContainer,
    ) {
        Row(Modifier.padding(18.dp), verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text(if (recording) "Recording a meeting" else "Meeting notes", style = MaterialTheme.typography.titleMedium)
                Text(
                    if (recording) "Tap to see the live transcript" else "Save a summary and action items to Notes.",
                    style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            Spacer(Modifier.width(12.dp))
            Button(onClick = onToggle) { Text(if (recording) "Stop" else "Record") }
        }
    }
}

@Composable
private fun HistoryHint(text: String) {
    Text(text, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant,
         modifier = Modifier.padding(start = 24.dp, top = 16.dp, bottom = 4.dp))
}

@Composable
private fun ListRow(title: String, subtitle: String, icon: androidx.compose.ui.graphics.vector.ImageVector, error: Boolean = false, onClick: () -> Unit) {
    Row(Modifier.fillMaxWidth().clickable(onClick = onClick).padding(horizontal = 20.dp, vertical = 12.dp), verticalAlignment = Alignment.CenterVertically) {
        Box(Modifier.size(36.dp), contentAlignment = Alignment.Center) {
            Surface(shape = CircleShape, color = if (error) MaterialTheme.colorScheme.errorContainer else MaterialTheme.colorScheme.secondaryContainer,
                    modifier = Modifier.size(36.dp)) {}
            Icon(icon, null, Modifier.size(18.dp), tint = if (error) MaterialTheme.colorScheme.onErrorContainer else MaterialTheme.colorScheme.onSecondaryContainer)
        }
        Spacer(Modifier.width(14.dp))
        Column(Modifier.weight(1f)) {
            Text(title, maxLines = 2, overflow = TextOverflow.Ellipsis, style = MaterialTheme.typography.bodyLarge)
            Text(subtitle, maxLines = 1, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
    }
}
