package com.charles.bento.ui.settings

import android.Manifest
import android.appwidget.AppWidgetManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.widget.Toast
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.VolumeDown
import androidx.compose.material.icons.rounded.BatteryChargingFull
import androidx.compose.material.icons.rounded.Bolt
import androidx.compose.material.icons.rounded.Check
import androidx.compose.material.icons.rounded.Cloud
import androidx.compose.material.icons.rounded.CloudOff
import androidx.compose.material.icons.rounded.Edit
import androidx.compose.material.icons.rounded.Key
import androidx.compose.material.icons.rounded.Keyboard
import androidx.compose.material.icons.rounded.Mic
import androidx.compose.material.icons.rounded.Notifications
import androidx.compose.material.icons.rounded.QrCodeScanner
import androidx.compose.material.icons.rounded.Refresh
import androidx.compose.material.icons.rounded.SettingsAccessibility
import androidx.compose.material.icons.rounded.SystemUpdate
import androidx.compose.material.icons.rounded.Widgets
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.LifecycleResumeEffect
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.navigation.NavController
import com.charles.bento.BuildConfig
import com.charles.bento.core.sync.SyncState
import com.charles.bento.graph
import com.charles.bento.settings.AppMic
import com.charles.bento.core.voice.live.QwenLive
import com.charles.bento.settings.DictationStyle
import com.charles.bento.settings.Pairing
import com.charles.bento.settings.Prefs
import com.charles.bento.ui.BentoSearch
import com.charles.bento.ui.DictionaryRoute
import com.charles.bento.ui.ModesRoute
import com.charles.bento.ui.theme.colorSchemeFor
import com.charles.bento.update.Updater
import com.charles.bento.voice.BentoAccessibilityService
import com.google.android.gms.common.moduleinstall.ModuleInstall
import com.google.android.gms.common.moduleinstall.ModuleInstallRequest
import com.google.mlkit.vision.barcode.common.Barcode
import com.google.mlkit.vision.codescanner.GmsBarcodeScannerOptions
import com.google.mlkit.vision.codescanner.GmsBarcodeScanning
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

@Composable
internal fun SettingsContent(page: SettingsPage, nav: NavController) {
    val context = LocalContext.current
    var tick by remember { mutableIntStateOf(0) }
    LifecycleResumeEffect(Unit) { tick++; onPauseOrDispose { } }
    when (page) {
        SettingsPage.Mic -> MicSettings(context, tick)
        SettingsPage.Style -> OutputStyleSection(context)
        SettingsPage.Dictation -> DictationSection(context, nav)
        SettingsPage.Shortcuts -> ShortcutSettings(context, tick)
        SettingsPage.Hermes -> HermesSection(context)
        SettingsPage.Wake -> WakeSection(context, tick)
        SettingsPage.Sync -> SyncSection(context)
        SettingsPage.WirelessAdb -> WirelessAdbSettings(context, tick)
        SettingsPage.Appearance -> AppearanceSection(context)
        SettingsPage.Permissions -> SetupSection(context, tick)
        SettingsPage.Updates -> {
            UpdatesSection(context)
            Text(
                "Bento ${BuildConfig.VERSION_NAME} · MIT licensed · Google Sans Flex and Code under the SIL OFL · earcons from Jot (Apache 2.0)",
                style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.padding(22.dp),
            )
        }
    }
}

@Composable
private fun SyncSection(context: Context) {
    val graph = context.graph
    val prefs = graph.prefs
    val server by prefs.server.flow.collectAsStateWithLifecycle()
    val pairedWith by prefs.pairedWith.flow.collectAsStateWithLifecycle()
    val deviceName by prefs.deviceName.flow.collectAsStateWithLifecycle()
    val secretsVersion by graph.secrets.version.collectAsStateWithLifecycle()
    var manual by remember { mutableStateOf(false) }
    var rename by remember { mutableStateOf(false) }
    var pendingPair by remember { mutableStateOf<Pairing?>(null) }
    var unpair by remember { mutableStateOf(false) }
    val paired = server.isNotBlank() && remember(secretsVersion) { graph.secrets.syncToken } != null

    SettingsSection(
        "Mac connection",
        footer = if (paired) null else "On your Mac, open Bento Settings → Notes → Pair Android Phone. Scan the code to sync notes, tasks, your dictionary and instructions.",
    ) {
        if (paired) {
            SettingsRow("Paired with ${pairedWith.ifBlank { "your Mac" }}", server, Icons.Rounded.Cloud, iconTint = MaterialTheme.colorScheme.primary)
            listOf("notes" to "Notes", "todos" to "Tasks", "voice" to "Dictionary").forEach { (col, label) ->
                val status = graph.sync.status(col)?.collectAsStateWithLifecycle()?.value
                if (status != null) {
                    val noun = when (col) { "notes" -> "note"; "todos" -> "task"; else -> "entry" }
                    SettingsRow(label, status.summary(noun) + (status.lastError?.takeIf { status.state != SyncState.Connected }?.let { " · $it" } ?: ""))
                }
            }
            SettingsRow("Sync now", icon = Icons.Rounded.Refresh, onClick = { graph.sync.syncNow() })
            SettingsRow("Device name", deviceName, Icons.Rounded.Edit, onClick = { rename = true })
            SettingsRow("Pair again", "Scan a new code from your Mac", Icons.Rounded.QrCodeScanner, onClick = { scanPairingCode(context) { pendingPair = it } })
            SettingsRow("Unpair", "Notes and tasks stay on this device", Icons.Rounded.CloudOff, onClick = { unpair = true })
        } else {
            SettingsRow("Scan pairing code", "From Bento on your Mac", Icons.Rounded.QrCodeScanner, iconTint = MaterialTheme.colorScheme.primary,
                        onClick = { scanPairingCode(context) { pendingPair = it } })
            SettingsRow("Enter server and token", icon = Icons.Rounded.Key, onClick = { manual = true })
        }
    }

    pendingPair?.let { p -> PairingDialog(p) { pendingPair = null } }
    if (unpair) {
        AlertDialog(
            onDismissRequest = { unpair = false },
            title = { Text("Unpair from ${pairedWith.ifBlank { "your Mac" }}?") },
            text = { Text("Notes and tasks stay on this device but stop syncing until you pair again.") },
            confirmButton = {
                TextButton(onClick = {
                    prefs.server.value = ""
                    prefs.pairedWith.value = ""
                    graph.secrets.syncToken = null
                    unpair = false
                }) { Text("Unpair", color = MaterialTheme.colorScheme.error) }
            },
            dismissButton = { TextButton(onClick = { unpair = false }) { Text("Cancel") } },
        )
    }
    if (manual) {
        var s by remember { mutableStateOf(server) }
        var t by remember { mutableStateOf("") }
        AlertDialog(
            onDismissRequest = { manual = false },
            title = { Text("Sync server") },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    OutlinedTextField(s, { s = it }, label = { Text("Server") }, placeholder = { Text("sync.example.com") }, singleLine = true)
                    OutlinedTextField(t, { t = it }, label = { Text("Token") }, singleLine = true, visualTransformation = PasswordVisualTransformation())
                }
            },
            confirmButton = {
                TextButton(enabled = s.isNotBlank() && t.isNotBlank(), onClick = {
                    pendingPair = Pairing(s.trim(), t.trim(), "", null)
                    manual = false
                }) { Text("Save") }
            },
            dismissButton = { TextButton(onClick = { manual = false }) { Text("Cancel") } },
        )
    }
    if (rename) {
        var n by remember { mutableStateOf(deviceName) }
        AlertDialog(
            onDismissRequest = { rename = false },
            title = { Text("Device name") },
            text = { OutlinedTextField(n, { n = it }, singleLine = true, supportingText = { Text("Shown in conflicted copies on your Macs") }) },
            confirmButton = { TextButton(onClick = { if (n.isNotBlank()) prefs.deviceName.value = n.trim(); rename = false }) { Text("Save") } },
            dismissButton = { TextButton(onClick = { rename = false }) { Text("Cancel") } },
        )
    }
}

/** Google's code scanner: no camera permission, downloaded once by Play services. */
fun scanPairingCode(context: Context, onResult: (Pairing) -> Unit) =
    scanCode(context, Pairing::parse, "That's not a Bento pairing code", onResult)

/** Scans a QR code and hands over what [parse] makes of it; anything else is [notOurs]. */
fun <T : Any> scanCode(context: Context, parse: (String) -> T?, notOurs: String, onResult: (T) -> Unit) {
    val options = GmsBarcodeScannerOptions.Builder().setBarcodeFormats(Barcode.FORMAT_QR_CODE).enableAutoZoom().build()
    val scanner = GmsBarcodeScanning.getClient(context, options)
    ModuleInstall.getClient(context).installModules(ModuleInstallRequest.newBuilder().addApi(scanner).build())
    scanner.startScan()
        .addOnSuccessListener { code ->
            val p = code.rawValue?.let(parse)
            if (p != null) onResult(p) else Toast.makeText(context, notOurs, Toast.LENGTH_LONG).show()
        }
        .addOnFailureListener { Toast.makeText(context, "Scanner unavailable: ${it.message}", Toast.LENGTH_LONG).show() }
}

/** Enter, replace or remove the Gemini API key (Settings, and the Voice tab's checklist). */
@Composable
fun GeminiKeyDialog(onDismiss: () -> Unit) {
    val graph = LocalContext.current.graph
    val secretsVersion by graph.secrets.version.collectAsStateWithLifecycle()
    val hasKey = remember(secretsVersion) { graph.secrets.geminiKey != null }
    var k by remember { mutableStateOf("") }
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("Gemini API key") },
        text = {
            OutlinedTextField(k, { k = it }, singleLine = true, label = { Text(if (hasKey) "Replace key" else "Key") },
                              visualTransformation = PasswordVisualTransformation(),
                              keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password))
        },
        confirmButton = { TextButton(enabled = k.isNotBlank(), onClick = { graph.secrets.geminiKey = k; onDismiss() }) { Text("Save") } },
        dismissButton = {
            Row {
                if (hasKey) TextButton(onClick = { graph.secrets.geminiKey = null; onDismiss() }) { Text("Remove") }
                TextButton(onClick = onDismiss) { Text("Cancel") }
            }
        },
    )
}

@Composable
private fun QwenDialog(existing: QwenLive?, onDismiss: () -> Unit) {
    val graph = LocalContext.current.graph
    var workspace by remember { mutableStateOf(existing?.workspace.orEmpty()) }
    var key by remember { mutableStateOf("") }
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("Qwen Flash Message") },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text("Stream English dictation and dictionary terms to Alibaba Cloud in Singapore. Gemini handles uploads if streaming fails.")
                OutlinedTextField(workspace, { workspace = it.trim() }, singleLine = true, label = { Text("Workspace ID") })
                OutlinedTextField(key, { key = it.trim() }, singleLine = true, label = { Text("DashScope API key") },
                    visualTransformation = PasswordVisualTransformation(),
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password))
            }
        },
        confirmButton = {
            TextButton(enabled = QwenLive.create(workspace, key) != null, onClick = {
                graph.secrets.setQwen(workspace, key)
                graph.prefs.liveTranscription.value = true
                graph.prefs.qwenEnabled.value = true
                onDismiss()
            }) { Text("Use Qwen") }
        },
        dismissButton = {
            Row {
                if (existing != null) TextButton(onClick = {
                    graph.prefs.qwenEnabled.value = false
                    graph.secrets.removeQwen()
                    onDismiss()
                }) { Text("Remove") }
                TextButton(onClick = onDismiss) { Text("Cancel") }
            }
        },
    )
}

@Composable
private fun DictationSection(context: Context, nav: NavController) {
    val graph = context.graph
    val prefs = graph.prefs
    val live by prefs.liveTranscription.flow.collectAsStateWithLifecycle()
    val model by prefs.cleanupModel.flow.collectAsStateWithLifecycle()
    val secretsVersion by graph.secrets.version.collectAsStateWithLifecycle()
    val hasKey = remember(secretsVersion) { graph.secrets.geminiKey != null }
    var editKey by remember { mutableStateOf(false) }
    var editQwen by remember { mutableStateOf(false) }
    val qwen = remember(secretsVersion) { graph.secrets.qwen }
    val useQwen by prefs.qwenEnabled.flow.collectAsStateWithLifecycle()

    SettingsSection("Transcription") {
        SettingsRow("Gemini API key", if (hasKey) "Set" else "Required for dictation, meetings and calls", Icons.Rounded.Key,
            iconTint = if (hasKey) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.error, onClick = { editKey = true })
        SwitchRow("Live transcript", live, "Show words as you speak") { prefs.liveTranscription.value = it }
        SettingsRow("Qwen Flash Message", if (qwen != null) "Singapore · Key set" else "Set up optional English streaming",
            Icons.Rounded.Key, onClick = { editQwen = true })
        if (qwen != null && live) {
            SwitchRow("Use Qwen for English dictation", useQwen, "Gemini handles uploads and voice edits") {
                prefs.qwenEnabled.value = it
            }
        }
    }
    SettingsSection("Vocabulary") {
        SettingsRow("Dictionary", "Names and spelling rules", onClick = { nav.navigate(DictionaryRoute) })
        SettingsRow("Modes", "Switch instructions while dictating", onClick = { nav.navigate(ModesRoute) })
    }
    SettingsSection("Optional cleanup") {
        VoiceSyncedSettings()
        val tone by prefs.toneMatching.flow.collectAsStateWithLifecycle()
        SwitchRow("Match the app’s tone", tone, "Use the app and text before the cursor as context") {
            prefs.toneMatching.value = it
        }
        ChoiceRow("Cleanup model", model, CLEANUP_MODELS) { prefs.cleanupModel.value = it }
    }
    SettingsSection("Recordings") { DictationArchiveSettings() }
    if (editKey) GeminiKeyDialog { editKey = false }
    if (editQwen) QwenDialog(qwen) { editQwen = false }
}

/** The cleanup models (CleanupModels.swift, ported). */
val CLEANUP_MODELS: List<Pair<String, String>> = com.charles.bento.core.voice.gemini.CleanupModels.builtIn.map { it.id to it.name }

@Composable
private fun MicSettings(context: Context, tick: Int) {
    val prefs = context.graph.prefs
    val bubble by prefs.bubbleEnabled.flow.collectAsStateWithLifecycle()
    val placement by prefs.bubblePlacement.flow.collectAsStateWithLifecycle()
    val appMic by prefs.appMic.flow.collectAsStateWithLifecycle()
    val overrides by prefs.appMicOverrides.flow.collectAsStateWithLifecycle()
    val size by prefs.bubbleSize.flow.collectAsStateWithLifecycle()
    val a11y = remember(tick) { Setup.accessibilityEnabled(context) }

    SettingsSection("Placement", footer = "Drag a floating mic to move it. Hold the mic to change the style or placement for that app.") {
        if (!a11y) AccessibilityLink(context)
        ChoiceRow("Keyboard open", if (bubble) placement else Prefs.PLACEMENT_OFF, listOf(
            Prefs.PLACEMENT_KEYBOARD_MIC to "Gboard mic",
            Prefs.PLACEMENT_FLOATING to "Floating",
            Prefs.PLACEMENT_OFF to "Off",
        ), "Choose where Bento appears while you type.") {
            prefs.bubblePlacement.value = it
            prefs.bubbleEnabled.value = it != Prefs.PLACEMENT_OFF
        }
        ChoiceRow("Keyboard closed", appMic, AppMic.entries.map { it to it.label },
            "Dock or float uses the app’s mic when available and floats beside other message fields.") {
            prefs.appMic.value = it
        }
        if ((bubble && placement == Prefs.PLACEMENT_FLOATING) || appMic == AppMic.AUTO || appMic == AppMic.FLOAT ||
            overrides.values.any { it == AppMic.FLOAT || it == AppMic.AUTO }) {
            SliderRow("Bubble size", size.toFloat(), 40f..72f, "$size dp") { prefs.bubbleSize.value = it.toInt() }
        }
    }
    SettingsSection("Per app") {
        AppOverrides(context, "Choose an app", "Override placement when the keyboard is closed",
            overrides.mapValues { it.value.label }) { pkg, dismiss ->
            (listOf(null) + AppMic.entries).forEach { choice ->
                SettingsRow(choice?.label ?: "Use default (${appMic.label})", onClick = {
                    prefs.setMicFor(pkg, choice)
                    dismiss()
                }) {
                    if (choice == overrides[pkg]) Icon(Icons.Rounded.Check, "Selected", tint = MaterialTheme.colorScheme.primary)
                }
            }
        }
    }
}

@Composable
private fun AccessibilityLink(context: Context) {
    SettingsRow("Enable Bento dictation", "Open Android Accessibility", Icons.Rounded.SettingsAccessibility,
        iconTint = MaterialTheme.colorScheme.primary, onClick = { Setup.openAccessibility(context) })
}

@Composable
private fun ShortcutSettings(context: Context, tick: Int) {
    val prefs = context.graph.prefs
    val autoStart by prefs.keyboardAutoStart.flow.collectAsStateWithLifecycle()
    val autoReturn by prefs.keyboardAutoReturn.flow.collectAsStateWithLifecycle()
    val hold by prefs.volumeHold.flow.collectAsStateWithLifecycle()
    val holdKey by prefs.holdKey.flow.collectAsStateWithLifecycle()
    val holdMs by prefs.holdMillis.flow.collectAsStateWithLifecycle()
    val haptics by prefs.haptics.flow.collectAsStateWithLifecycle()
    val sounds by prefs.sounds.flow.collectAsStateWithLifecycle()
    val icons by prefs.separateIcons.flow.collectAsStateWithLifecycle()
    val a11y = remember(tick) { Setup.accessibilityEnabled(context) }
    var learning by remember { mutableStateOf(false) }
    if (learning && hold && a11y) {
        LifecycleResumeEffect(Unit) {
            BentoAccessibilityService.keyLearner = { code -> prefs.holdKey.value = code; learning = false }
            onPauseOrDispose { BentoAccessibilityService.keyLearner = null; learning = false }
        }
    }

    SettingsSection("Hold to talk") {
        if (!a11y) AccessibilityLink(context)
        SwitchRow("Hold ${keyName(holdKey)}", hold, "A short press still works as usual",
            Icons.AutoMirrored.Rounded.VolumeDown, enabled = a11y) { prefs.volumeHold.value = it }
        if (hold && a11y) {
            SliderRow("Hold for", holdMs.toFloat(), 150f..700f, "$holdMs ms") { prefs.holdMillis.value = it.toInt() }
            SettingsRow(if (learning) "Press a key now…" else "Use another key",
                if (learning) "Tap to cancel" else null, onClick = { learning = !learning })
        }
    }
    SettingsSection("Bento keyboard") {
        val enabled = remember(tick) { Setup.keyboardEnabled(context) }
        SettingsRow(if (enabled) "Switch keyboard" else "Enable Bento keyboard",
            if (Setup.keyboardSelected(context)) "Bento is in use" else "Dictate without the floating mic",
            Icons.Rounded.Keyboard, onClick = { if (enabled) Setup.pickKeyboard(context) else Setup.openKeyboards(context) })
        SwitchRow("Listen when selected", autoStart) { prefs.keyboardAutoStart.value = it }
        SwitchRow("Return to previous keyboard", autoReturn, "After inserting or cancelling") {
            prefs.keyboardAutoReturn.value = it
        }
    }
    SettingsSection("Feedback") {
        SwitchRow("Haptics", haptics) { prefs.haptics.value = it }
        SwitchRow("Sounds", sounds) { prefs.sounds.value = it }
    }
    SettingsSection("Shortcuts", footer = "For the Snap Key, turn on separate icons and choose Bento Dictate as the app to open.") {
        SettingsRow("Quick Settings tile", "Capture a thought from the lock screen", Icons.Rounded.Bolt,
            onClick = { Setup.requestTile(context) {} })
        SettingsRow("Home screen widgets", "Notes, tasks and capture", Icons.Rounded.Widgets, onClick = { requestWidget(context) })
        SwitchRow("Separate icons", icons, "Add Dictate, Meeting and Quick Add to the app list") {
            prefs.separateIcons.value = it
            setSeparateIcons(context, it)
        }
    }
}

@Composable
private fun OutputStyleSection(context: Context) {
    val prefs = context.graph.prefs
    val default by prefs.dictationStyle.flow.collectAsStateWithLifecycle()
    val overrides by prefs.styleOverrides.flow.collectAsStateWithLifecycle()
    SettingsSection("Default style", footer = "Bento formats text on this device, even with cleanup off. Casual also drops the final full stop.") {
        StyleChoices(default, default, allowDefault = false) { style ->
            if (style != null) prefs.dictationStyle.value = style
        }
    }
    SettingsSection("Per app") {
        AppOverrides(context, "Style for an app", "Choose a different style for WhatsApp or another app",
            overrides.mapValues { it.value.label }) { pkg, dismiss ->
            StyleChoices(default, overrides[pkg], allowDefault = true) {
                prefs.setStyleFor(pkg, it)
                dismiss()
            }
        }
    }
}

@Composable
internal fun StyleChoices(default: DictationStyle, selected: DictationStyle?, allowDefault: Boolean, onSelect: (DictationStyle?) -> Unit) {
    val choices = if (allowDefault) listOf(null) + DictationStyle.entries else DictationStyle.entries
    choices.forEach { style ->
        SettingsRow(style?.label ?: "Use default (${default.label})", style?.format("See you at six."),
            onClick = { onSelect(style) }) {
            if (style == selected) Icon(Icons.Rounded.Check, "Selected", tint = MaterialTheme.colorScheme.primary)
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun AppOverrides(
    context: Context,
    title: String,
    subtitle: String,
    overrides: Map<String, String>,
    choices: @Composable (pkg: String, dismiss: () -> Unit) -> Unit,
) {
    var picking by remember { mutableStateOf(false) }
    var editing by remember { mutableStateOf<Pair<String, String>?>(null) }
    val pm = context.packageManager
    fun label(pkg: String) = when (pkg) {
        "com.google.android.apps.bard" -> "Gemini"
        "com.google.android.googlequicksearchbox" -> "Google (also hosts Gemini)"
        else -> runCatching { pm.getApplicationLabel(pm.getApplicationInfo(pkg, 0)).toString() }.getOrDefault(pkg)
    }

    SettingsRow(title, subtitle, onClick = { picking = true })
    overrides.toSortedMap().forEach { (pkg, value) ->
        val name = remember(pkg) { label(pkg) }
        SettingsRow(name, value, onClick = { editing = pkg to name })
    }
    if (picking) {
        var apps by remember { mutableStateOf<List<Pair<String, String>>?>(null) }
        LaunchedEffect(Unit) {
            apps = withContext(Dispatchers.IO) {
                val launch = Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER)
                pm.queryIntentActivities(launch, 0).map { it.activityInfo.packageName }.distinct()
                    .filter { it != context.packageName }.map { it to label(it) }.sortedBy { it.second.lowercase() }
            }
        }
        ModalBottomSheet(
            onDismissRequest = { picking = false },
            sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
        ) {
            var query by remember { mutableStateOf("") }
            Column(Modifier.fillMaxWidth().fillMaxHeight(0.8f).imePadding().padding(horizontal = 16.dp)) {
                Row(Modifier.fillMaxWidth().padding(bottom = 8.dp), verticalAlignment = Alignment.CenterVertically) {
                    Text("Choose an app", Modifier.weight(1f), style = MaterialTheme.typography.titleLarge)
                    TextButton(onClick = { picking = false }) { Text("Cancel") }
                }
                BentoSearch(query, "Search apps", { query = it })
                val results = remember(apps, query) { apps.orEmpty().filter { it.second.contains(query.trim(), ignoreCase = true) } }
                when {
                    apps == null -> LinearProgressIndicator(Modifier.fillMaxWidth())
                    results.isEmpty() -> Text("No apps found", Modifier.padding(16.dp))
                    else -> LazyColumn(Modifier.weight(1f)) {
                        items(results, key = { it.first }) { app ->
                            SettingsRow(app.second, onClick = { picking = false; editing = app })
                        }
                    }
                }
            }
        }
    }
    editing?.let { (pkg, name) ->
        AlertDialog(
            onDismissRequest = { editing = null },
            title = { Text(name) },
            text = {
                Column(Modifier.verticalScroll(rememberScrollState())) {
                    choices(pkg) { editing = null }
                }
            },
            confirmButton = { TextButton(onClick = { editing = null }) { Text("Cancel") } },
        )
    }
}

fun keyName(code: Int) = when (code) {
    25 -> "Volume Down"
    24 -> "Volume Up"
    else -> android.view.KeyEvent.keyCodeToString(code).removePrefix("KEYCODE_").lowercase().replace('_', ' ').replaceFirstChar(Char::uppercase)
}

fun setSeparateIcons(context: Context, on: Boolean) {
    val pm = context.packageManager
    listOf("DictateLauncher", "MeetingLauncher", "QuickAddLauncher").forEach { alias ->
        pm.setComponentEnabledSetting(
            ComponentName(context.packageName, "com.charles.bento.$alias"),
            if (on) PackageManager.COMPONENT_ENABLED_STATE_ENABLED else PackageManager.COMPONENT_ENABLED_STATE_DISABLED,
            PackageManager.DONT_KILL_APP,
        )
    }
}

private fun requestWidget(context: Context) {
    val awm = AppWidgetManager.getInstance(context)
    val provider = ComponentName(context.packageName, "com.charles.bento.widget.NotesWidgetReceiver")
    if (!awm.isRequestPinAppWidgetSupported || !awm.requestPinAppWidget(provider, null, null)) {
        Toast.makeText(context, "Long-press the home screen → Widgets → Bento", Toast.LENGTH_LONG).show()
    }
}

@Composable
private fun SetupSection(context: Context, tick: Int) {
    val mic = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) {}
    val notifications = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) {}
    val hasMic = remember(tick) { Setup.hasMic(context) }
    val a11y = remember(tick) { Setup.accessibilityEnabled(context) }
    val notif = remember(tick) { Setup.hasNotifications(context) }
    val battery = remember(tick) { Setup.ignoringBatteryOptimizations(context) }
    fun state(ok: Boolean) = if (ok) "On" else "Tap to allow"
    SettingsSection(
        "Android access",
        footer = if (a11y) null else "If the Accessibility switch is greyed out, tap it once and close the notice. Open App info → ⋮ → Allow restricted settings, then return to Accessibility.",
    ) {
        SettingsRow("Microphone", state(hasMic), Icons.Rounded.Mic, onClick = { mic.launch(Manifest.permission.RECORD_AUDIO) })
        SettingsRow("Accessibility service", if (a11y) "On" else "Needed for the mic button and hold to talk", Icons.Rounded.SettingsAccessibility,
                    onClick = { Setup.openAccessibility(context) })
        if (!a11y) SettingsRow("App info", "Allow restricted settings, battery", onClick = { Setup.openAppInfo(context) })
        SettingsRow("Notifications", state(notif), Icons.Rounded.Notifications,
                    onClick = { if (android.os.Build.VERSION.SDK_INT >= 33) notifications.launch(Manifest.permission.POST_NOTIFICATIONS) })
        SettingsRow("Background activity", if (battery) "Allowed" else "Allow sync and dictation in the background", Icons.Rounded.BatteryChargingFull,
                    onClick = { Setup.requestBatteryExemption(context) })
    }
}

internal fun themeName(id: String) = when (id) {
    "graphite" -> "Graphite"
    "paper" -> "Paper"
    else -> "System"
}

@Composable
private fun AppearanceSection(context: Context) {
    val prefs = context.graph.prefs
    val theme by prefs.theme.flow.collectAsStateWithLifecycle()
    val grid by prefs.notesGrid.flow.collectAsStateWithLifecycle()
    val dark = isSystemInDarkTheme()
    SettingsSection("Theme") {
        Column(Modifier.selectableGroup()) {
            listOf("system", "graphite", "paper").forEach { id ->
                val palette = remember(id, dark, context) { colorSchemeFor(id, dark, context) }
                SettingsRow(themeName(id), when (id) {
                    "graphite" -> "Always dark"
                    "paper" -> "Always light"
                    else -> "Follow device colours"
                }, modifier = Modifier.selectable(theme == id, role = Role.RadioButton, onClick = { prefs.theme.value = id })) {
                    Row(Modifier.clip(RoundedCornerShape(10.dp)).background(palette.surface).padding(5.dp),
                        horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                        listOf(palette.primary, palette.secondary, palette.tertiary).forEach { color ->
                            Box(Modifier.size(16.dp).background(color, RoundedCornerShape(6.dp)))
                        }
                    }
                    androidx.compose.material3.RadioButton(theme == id, onClick = null)
                }
            }
        }
    }
    SettingsSection("Notes") {
        SwitchRow("Grid layout", grid, "Show notes side by side") { prefs.notesGrid.value = it }
    }
}

@Composable
private fun UpdatesSection(context: Context) {
    val graph = context.graph
    val state by graph.updater.state.collectAsStateWithLifecycle()
    val auto by graph.prefs.autoUpdateCheck.flow.collectAsStateWithLifecycle()
    val scope = rememberCoroutineScope()
    SettingsSection("App version") {
        when (val s = state) {
            is Updater.State.Available -> SettingsRow("Install Bento ${s.release.version}", "Downloads from GitHub and restarts Bento",
                                                      Icons.Rounded.SystemUpdate, iconTint = MaterialTheme.colorScheme.primary,
                                                      onClick = { graph.main.launch { graph.updater.install(s.release) } })
            is Updater.State.Downloading -> Column(Modifier.padding(16.dp)) {
                Text("Downloading ${s.release.version}…")
                LinearProgressIndicator(progress = { s.progress }, modifier = Modifier.fillMaxWidth().padding(top = 8.dp))
            }
            is Updater.State.Installing -> SettingsRow("Installing ${s.release.version}…")
            else -> SettingsRow(
                "Check for updates",
                when (s) {
                    Updater.State.Checking -> "Checking…"
                    Updater.State.UpToDate -> "Bento ${BuildConfig.VERSION_NAME} is the latest"
                    is Updater.State.Failed -> s.message
                    else -> "Bento ${BuildConfig.VERSION_NAME}"
                },
                Icons.Rounded.SystemUpdate,
                onClick = { scope.launch { graph.updater.check() } },
            )
        }
        SwitchRow("Check daily", auto) { graph.prefs.autoUpdateCheck.value = it }
    }
}
