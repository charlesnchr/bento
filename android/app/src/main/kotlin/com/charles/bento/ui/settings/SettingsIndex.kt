package com.charles.bento.ui.settings

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.ArrowBack
import androidx.compose.material.icons.automirrored.rounded.KeyboardArrowRight
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.navigation.NavController
import com.charles.bento.BuildConfig
import com.charles.bento.graph
import com.charles.bento.ui.BentoSearch

@Composable
fun SettingsScreen(modifier: Modifier, nav: NavController, start: SettingsPage?) {
    var chosen by rememberSaveable(start) { mutableStateOf(start) }
    var query by rememberSaveable { mutableStateOf("") }
    val scroll = rememberScrollState()
    val focus = LocalFocusManager.current
    val colors = MaterialTheme.colorScheme
    BoxWithConstraints(modifier.fillMaxSize().statusBarsPadding().imePadding()) {
        // Measure the space left after the app rail, including in split screen.
        val split = maxWidth >= 696.dp
        val detail = chosen ?: SettingsPage.Mic.takeIf { split }
        val showIndex = split || detail == null
        val compact = split && maxHeight < 880.dp && query.isBlank()
        fun back() {
            when {
                !showIndex && start == null -> chosen = null
                showIndex && query.isNotEmpty() -> { query = ""; focus.clearFocus() }
                else -> nav.popBackStack()
            }
        }
        BackHandler(enabled = (!showIndex && start == null) || (showIndex && query.isNotEmpty())) { back() }
        Row(Modifier.fillMaxSize()) {
            if (showIndex) {
                Column(if (split) Modifier.width(304.dp) else Modifier.weight(1f)) {
                    Title("Settings", onBack = ::back)
                    BentoSearch(query, "Search settings", { query = it }, Modifier.padding(horizontal = 16.dp))
                    val pages = remember(query) { SettingsPage.entries.filter { it.matches(query) } }
                    LaunchedEffect(query) { if (query.isNotEmpty()) scroll.scrollTo(0) }
                    Column(Modifier.verticalScroll(scroll).padding(top = 6.dp, bottom = 16.dp)) {
                        if (pages.isEmpty()) Text("No settings found", Modifier.padding(24.dp), color = colors.onSurfaceVariant)
                        pages.groupBy { it.group }.forEach { (name, group) ->
                            SectionHeading(name, Modifier.padding(start = 20.dp, top = 12.dp, bottom = 4.dp))
                            group.forEach { page ->
                                IndexItem(page, selected = detail == page, split = split, compact = compact) {
                                    focus.clearFocus()
                                    chosen = page
                                }
                            }
                        }
                    }
                }
            }
            if (split) VerticalDivider(color = colors.outlineVariant.copy(alpha = 0.55f))
            if (detail != null) {
                Column(Modifier.weight(1f), horizontalAlignment = Alignment.CenterHorizontally) {
                    Column(Modifier.widthIn(max = 680.dp).fillMaxWidth()) {
                        Title(detail.title, if (split) null else ::back)
                        key(detail) {
                            Column(Modifier.verticalScroll(rememberScrollState())
                                .padding(bottom = 24.dp)) {
                                SettingsContent(detail, nav)
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun Title(text: String, onBack: (() -> Unit)?) {
    Row(Modifier.fillMaxWidth().heightIn(min = 68.dp).padding(start = if (onBack == null) 24.dp else 4.dp, end = 16.dp),
        verticalAlignment = Alignment.CenterVertically) {
        if (onBack != null) IconButton(onClick = onBack) { Icon(Icons.AutoMirrored.Rounded.ArrowBack, "Back") }
        Text(text, Modifier.semantics { heading() }, style = MaterialTheme.typography.headlineSmall)
    }
}

@Composable
private fun IndexItem(page: SettingsPage, selected: Boolean, split: Boolean, compact: Boolean, onClick: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    val icon = when (page) {
        SettingsPage.Mic -> Icons.Rounded.Mic
        SettingsPage.Style -> Icons.Rounded.TextFields
        SettingsPage.Dictation -> Icons.Rounded.GraphicEq
        SettingsPage.Shortcuts -> Icons.Rounded.Keyboard
        SettingsPage.Hermes -> Icons.Rounded.AutoAwesome
        SettingsPage.Wake -> Icons.Rounded.RecordVoiceOver
        SettingsPage.Sync -> Icons.Rounded.Sync
        SettingsPage.WirelessAdb -> Icons.Rounded.DeveloperMode
        SettingsPage.Appearance -> Icons.Rounded.Palette
        SettingsPage.Permissions -> Icons.Rounded.AdminPanelSettings
        SettingsPage.Updates -> Icons.Rounded.SystemUpdate
    }
    val accent = when (page) {
        SettingsPage.Mic, SettingsPage.Style, SettingsPage.Dictation, SettingsPage.Shortcuts -> colors.primary
        SettingsPage.Hermes, SettingsPage.Wake -> colors.tertiary
        else -> colors.secondary
    }
    val summary = if (compact) null else pageSummary(page)
    Row(Modifier.fillMaxWidth().padding(horizontal = 10.dp).clip(RoundedCornerShape(16.dp))
        .then(if (selected) Modifier.background(colors.primary.copy(alpha = 0.10f)) else Modifier)
        .selectable(selected, onClick = onClick).heightIn(min = if (compact) 48.dp else 56.dp)
        .padding(horizontal = 10.dp, vertical = if (compact) 5.dp else 6.dp),
        verticalAlignment = Alignment.CenterVertically) {
        Box(Modifier.size(36.dp).background(accent.copy(alpha = 0.11f), RoundedCornerShape(12.dp)),
            contentAlignment = Alignment.Center) {
            Icon(icon, null, tint = accent, modifier = Modifier.size(21.dp))
        }
        Column(Modifier.weight(1f).padding(start = 13.dp, end = 4.dp)) {
            Text(page.title, style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold)
            if (summary != null) Text(summary, style = MaterialTheme.typography.bodySmall, color = colors.onSurfaceVariant,
                maxLines = 2, overflow = TextOverflow.Ellipsis)
        }
        if (!split) Icon(Icons.AutoMirrored.Rounded.KeyboardArrowRight, null, tint = colors.outline, modifier = Modifier.size(20.dp))
    }
}

@Composable
private fun pageSummary(page: SettingsPage): String {
    val prefs = LocalContext.current.graph.prefs
    return when (page) {
        SettingsPage.Style -> {
            val style by prefs.dictationStyle.flow.collectAsStateWithLifecycle()
            val apps by prefs.styleOverrides.flow.collectAsStateWithLifecycle()
            if (apps.isEmpty()) "${style.label} · Change by app"
            else "${style.label} · ${apps.size} ${if (apps.size == 1) "app" else "apps"}"
        }
        SettingsPage.Sync -> {
            val name by prefs.pairedWith.flow.collectAsStateWithLifecycle()
            name.ifBlank { page.summary }
        }
        SettingsPage.WirelessAdb -> {
            val auto by prefs.adbWifiAuto.flow.collectAsStateWithLifecycle()
            val known by prefs.adbWifiKnown.flow.collectAsStateWithLifecycle()
            val trustedCount = known.values.count { it.trust == com.charles.bento.adb.WifiTrust.TRUSTED }
            if (!auto) "Off"
            else if (trustedCount == 0) "On · no trusted Wi-Fi"
            else "On · $trustedCount trusted"
        }
        SettingsPage.Appearance -> {
            val theme by prefs.theme.flow.collectAsStateWithLifecycle()
            "${themeName(theme)} · Notes layout"
        }
        SettingsPage.Updates -> "Bento ${BuildConfig.VERSION_NAME}"
        else -> page.summary
    }
}
