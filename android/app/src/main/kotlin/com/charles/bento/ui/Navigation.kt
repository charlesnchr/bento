package com.charles.bento.ui

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.ArrowBack
import androidx.compose.material.icons.outlined.Settings
import androidx.compose.material.icons.rounded.Add
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.Search
import androidx.compose.material3.*
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.navigation.NavController
import com.charles.bento.R

private val useRail: Boolean
    @Composable get() = LocalConfiguration.current.screenWidthDp >= 640

/** A null tab is Settings. The editor and reader routes keep the full window. */
@Composable
internal fun BentoFrame(
    tab: Tab?, onTab: (Tab) -> Unit, onSettings: () -> Unit,
    content: @Composable (Modifier) -> Unit,
) {
    val colors = MaterialTheme.colorScheme
    Surface(Modifier.fillMaxSize()) {
        Row(Modifier.windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Horizontal))) {
            val rail = useRail
            if (rail) {
                val expanded = LocalConfiguration.current.screenWidthDp >= 1080
                Column(
                    Modifier.fillMaxHeight().width(if (expanded) 184.dp else 88.dp)
                        .background(colors.surfaceContainerLow).systemBarsPadding().padding(horizontal = 8.dp, vertical = 12.dp),
                    horizontalAlignment = Alignment.CenterHorizontally,
                ) {
                    if (LocalConfiguration.current.screenHeightDp >= 510) Row(Modifier.height(60.dp), verticalAlignment = Alignment.CenterVertically) {
                        Icon(painterResource(R.drawable.ic_stat_bento), null, Modifier.size(32.dp), tint = colors.primary)
                        if (expanded) Text("Bento", Modifier.padding(start = 10.dp), style = MaterialTheme.typography.titleLarge)
                    }
                    Column(Modifier.weight(1f).verticalScroll(rememberScrollState()).selectableGroup().padding(top = 16.dp),
                        verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        Tab.entries.forEach { item ->
                            Destination(item.label, if (item == tab) item.selectedIcon else item.icon, item == tab,
                                expanded, Modifier.fillMaxWidth()) { onTab(item) }
                        }
                    }
                    Destination("Settings", Icons.Outlined.Settings, tab == null, expanded, Modifier.fillMaxWidth(), onSettings)
                }
                VerticalDivider(color = colors.outlineVariant.copy(alpha = 0.5f))
            }
            Scaffold(
                modifier = Modifier.weight(1f),
                contentWindowInsets = WindowInsets.navigationBars.only(WindowInsetsSides.Bottom),
                bottomBar = {
                    if (!rail && tab != null) {
                        Column(Modifier.background(colors.surface).navigationBarsPadding()) {
                            HorizontalDivider(color = colors.outlineVariant.copy(alpha = 0.55f))
                            Row(Modifier.fillMaxWidth().selectableGroup().padding(horizontal = 6.dp, vertical = 5.dp)) {
                                Tab.entries.forEach { item ->
                                    Destination(item.label, if (item == tab) item.selectedIcon else item.icon, item == tab,
                                        false, Modifier.weight(1f)) { onTab(item) }
                                }
                            }
                        }
                    }
                },
            ) { padding ->
                // The chat composer adds IME padding only for the part above this bar.
                content(Modifier.padding(padding).consumeWindowInsets(padding))
            }
        }
    }
}

@Composable
private fun Destination(
    label: String, icon: ImageVector, active: Boolean, expanded: Boolean, modifier: Modifier, onClick: () -> Unit,
) {
    val colors = MaterialTheme.colorScheme
    val tint = if (active) colors.primary else colors.onSurfaceVariant
    val target = modifier.clip(RoundedCornerShape(16.dp))
        .then(if (active && expanded) Modifier.background(colors.primary.copy(alpha = 0.11f)) else Modifier)
        .selectable(active, role = Role.Tab, onClick = onClick)
    if (expanded) {
        Row(target.heightIn(min = 52.dp).padding(horizontal = 16.dp, vertical = 8.dp), verticalAlignment = Alignment.CenterVertically) {
            Icon(icon, null, tint = tint)
            Text(label, Modifier.padding(start = 14.dp), color = tint, style = MaterialTheme.typography.titleSmall,
                fontWeight = if (active) FontWeight.Bold else FontWeight.Medium)
        }
    } else {
        Column(target.padding(vertical = 5.dp), horizontalAlignment = Alignment.CenterHorizontally) {
            Box(Modifier.width(52.dp).height(30.dp).then(
                if (active) Modifier.background(colors.primary.copy(alpha = 0.12f), RoundedCornerShape(14.dp)) else Modifier
            ), contentAlignment = Alignment.Center) {
                Icon(icon, null, tint = tint, modifier = Modifier.size(23.dp))
            }
            Text(label, color = tint, style = MaterialTheme.typography.labelMedium, maxLines = 1,
                overflow = TextOverflow.Ellipsis, fontWeight = if (active) FontWeight.Bold else FontWeight.Medium)
        }
    }
}

/** Give text a comfortable line length without narrowing the app bar or its actions. */
internal fun Modifier.readableWidth() = fillMaxWidth().wrapContentWidth().widthIn(max = 800.dp).fillMaxWidth()

@Composable
internal fun BentoHeader(
    title: String, nav: NavController, subtitle: String? = null,
    actions: @Composable RowScope.() -> Unit = {},
) {
    Row(Modifier.fillMaxWidth().statusBarsPadding().heightIn(min = 72.dp).padding(start = 20.dp, end = 8.dp),
        verticalAlignment = Alignment.CenterVertically) {
        Column(Modifier.weight(1f).padding(vertical = 8.dp)) {
            Text(title, Modifier.semantics { heading() }, style = MaterialTheme.typography.headlineSmall,
                letterSpacing = (-0.5).sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
            if (subtitle != null) Text(subtitle, style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
        actions()
        if (!useRail) {
            IconButton(onClick = { nav.navigate(SettingsRoute()) }) { Icon(Icons.Outlined.Settings, "Settings") }
        }
    }
}

@Composable
internal fun SearchHeader(query: String, hint: String, onChange: (String) -> Unit, onClose: () -> Unit) {
    BackHandler(onBack = onClose)
    val focus = remember { FocusRequester() }
    Row(Modifier.fillMaxWidth().statusBarsPadding().heightIn(min = 72.dp).padding(start = 4.dp, end = 16.dp),
        verticalAlignment = Alignment.CenterVertically) {
        IconButton(onClick = onClose) { Icon(Icons.AutoMirrored.Rounded.ArrowBack, "Close search") }
        BentoSearch(query, hint, onChange, Modifier.weight(1f).focusRequester(focus))
    }
    LaunchedEffect(Unit) { focus.requestFocus() }
}

@Composable
internal fun BentoSearch(query: String, hint: String, onChange: (String) -> Unit, modifier: Modifier = Modifier) {
    val colors = MaterialTheme.colorScheme
    val focus = LocalFocusManager.current
    BasicTextField(
        value = query, onValueChange = onChange, singleLine = true,
        textStyle = MaterialTheme.typography.bodyLarge.copy(color = colors.onSurface),
        cursorBrush = SolidColor(colors.primary),
        keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search),
        keyboardActions = KeyboardActions(onSearch = { focus.clearFocus() }),
        modifier = modifier.fillMaxWidth().background(colors.surfaceContainerHigh, RoundedCornerShape(16.dp)),
    ) { input ->
        Row(Modifier.heightIn(min = 48.dp).padding(start = 14.dp), verticalAlignment = Alignment.CenterVertically) {
            Icon(Icons.Rounded.Search, null, tint = colors.onSurfaceVariant, modifier = Modifier.size(21.dp))
            Box(Modifier.weight(1f).padding(horizontal = 10.dp, vertical = 8.dp)) {
                if (query.isEmpty()) Text(hint, color = colors.onSurfaceVariant)
                input()
            }
            if (query.isNotEmpty()) IconButton(onClick = { onChange("") }) { Icon(Icons.Rounded.Close, "Clear search") }
        }
    }
}

@Composable
internal fun FilterStrip(content: @Composable RowScope.() -> Unit) {
    Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(horizontal = 16.dp).selectableGroup(),
        horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically, content = content)
}

@Composable
internal fun FilterOption(label: String, selected: Boolean, icon: ImageVector? = null, onClick: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    Box(Modifier.clip(RoundedCornerShape(16.dp)).selectable(selected, role = Role.Tab, onClick = onClick)
        .heightIn(min = 48.dp), contentAlignment = Alignment.Center) {
        val tint = if (selected) colors.onPrimary else colors.onSurfaceVariant
        Row(Modifier.background(if (selected) colors.primary else colors.surfaceContainerHigh, RoundedCornerShape(16.dp))
            .padding(horizontal = 12.dp, vertical = 8.dp), verticalAlignment = Alignment.CenterVertically) {
            if (icon != null) Icon(icon, null, Modifier.padding(end = 6.dp).size(16.dp), tint = tint)
            Text(label, Modifier.widthIn(max = 180.dp), color = tint, style = MaterialTheme.typography.labelLarge,
                maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
    }
}

@Composable
internal fun CreateButton(label: String, onClick: () -> Unit) {
    ExtendedFloatingActionButton(
        modifier = Modifier.semantics { contentDescription = label },
        onClick = onClick, containerColor = MaterialTheme.colorScheme.primary,
        icon = { Icon(Icons.Rounded.Add, null) }, text = { Text(label) },
    )
}

@Composable
internal fun EmptyPage(
    icon: ImageVector, title: String, detail: String, modifier: Modifier = Modifier, action: @Composable () -> Unit = {},
) {
    val colors = MaterialTheme.colorScheme
    Column(modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(horizontal = 32.dp, vertical = 24.dp),
        horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.Center) {
        Box(Modifier.size(80.dp), contentAlignment = Alignment.Center) {
            Box(Modifier.size(60.dp).rotate(-12f).background(colors.tertiary.copy(alpha = 0.2f), RoundedCornerShape(18.dp)))
            Box(Modifier.padding(start = 8.dp, top = 8.dp).size(60.dp).rotate(6f)
                .background(colors.primaryContainer, RoundedCornerShape(18.dp)), contentAlignment = Alignment.Center) {
                Icon(icon, null, Modifier.size(32.dp), tint = colors.onPrimaryContainer)
            }
        }
        Text(title, Modifier.padding(top = 16.dp), style = MaterialTheme.typography.titleLarge, textAlign = TextAlign.Center)
        Text(detail, Modifier.widthIn(max = 340.dp).padding(top = 6.dp, bottom = 14.dp), style = MaterialTheme.typography.bodyMedium,
            color = colors.onSurfaceVariant, textAlign = TextAlign.Center)
        action()
    }
}
