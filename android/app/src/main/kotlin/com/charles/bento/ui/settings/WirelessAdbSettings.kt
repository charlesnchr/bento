package com.charles.bento.ui.settings

import android.Manifest
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.provider.Settings
import android.widget.Toast
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.Add
import androidx.compose.material.icons.rounded.Check
import androidx.compose.material.icons.rounded.ContentCopy
import androidx.compose.material.icons.rounded.DeveloperMode
import androidx.compose.material.icons.rounded.LocationOn
import androidx.compose.material.icons.rounded.Refresh
import androidx.compose.material.icons.rounded.Security
import androidx.compose.material.icons.rounded.Wifi
import androidx.compose.material.icons.rounded.WifiOff
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.charles.bento.adb.KnownWifi
import com.charles.bento.adb.WifiSnapshot
import com.charles.bento.adb.WifiTrust
import com.charles.bento.graph

@Composable
internal fun WirelessAdbSettings(context: Context, tick: Int) {
    val graph = context.graph
    val prefs = graph.prefs
    val controller = graph.wirelessAdb
    val auto by prefs.adbWifiAuto.flow.collectAsStateWithLifecycle()
    val disableOffWifi by prefs.adbWifiDisableOffWifi.flow.collectAsStateWithLifecycle()
    val known by prefs.adbWifiKnown.flow.collectAsStateWithLifecycle()
    val status by controller.state.collectAsStateWithLifecycle()

    var addingSsid by remember { mutableStateOf(false) }
    var editingNetwork by remember { mutableStateOf<KnownWifi?>(null) }

    val fineLocationLauncher = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) {
        controller.refresh()
    }
    val bgLocationLauncher = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) {
        controller.refresh()
    }

    LaunchedEffect(tick) { controller.refresh() }

    val adbCommand = "adb shell pm grant ${context.packageName} android.permission.WRITE_SECURE_SETTINGS"
    val connectTarget = if (status.adbWifiEnabled && status.tailscaleIp != null && status.discoveredPort != null) {
        "${status.tailscaleIp}:${status.discoveredPort}"
    } else null

    val statusTitle = when {
        status.adbWifiEnabled && status.discoveredPort != null -> "Wireless debugging on · port ${status.discoveredPort}"
        status.adbWifiEnabled -> "Wireless debugging on"
        else -> "Wireless debugging off"
    }
    val statusDetail = listOfNotNull(
        connectTarget?.let { "adb connect $it" },
        status.lastError,
        if (status.suppressedOnCurrentBssid) "Muted on this AP after cancel · tap Apply now to retry" else null,
        status.lastAction.takeIf { status.lastError == null },
    ).joinToString(" · ").ifBlank { null }

    SettingsSection(
        "Automation",
        footer = "Bento turns Wireless Debugging on only when connected to a Wi-Fi you mark as trusted, and turns it off everywhere else so untrusted networks stop prompting.",
    ) {
        SettingsRow(
            title = statusTitle,
            subtitle = statusDetail,
            icon = Icons.Rounded.DeveloperMode,
            iconTint = when {
                status.lastError != null -> MaterialTheme.colorScheme.error
                status.adbWifiEnabled -> MaterialTheme.colorScheme.primary
                else -> MaterialTheme.colorScheme.onSurfaceVariant
            },
            onClick = connectTarget?.let { target ->
                { copyText(context, "adb connect $target", "Copied adb connect command") }
            },
        ) {
            if (connectTarget != null) {
                Icon(Icons.Rounded.ContentCopy, contentDescription = "Copy", tint = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        }
        SwitchRow(
            title = "Manage by Wi-Fi",
            checked = auto,
            subtitle = "Auto-enable on trusted Wi-Fi, disable on untrusted",
        ) { prefs.adbWifiAuto.value = it }
        SwitchRow(
            title = "Disable when leaving Wi-Fi",
            checked = disableOffWifi,
            subtitle = "Turns Wireless Debugging off before joining another network",
            enabled = auto,
        ) { prefs.adbWifiDisableOffWifi.value = it }
        SettingsRow(
            title = "Apply now",
            subtitle = "Re-check Wi-Fi rule and refresh ADB port",
            icon = Icons.Rounded.Refresh,
            onClick = { controller.applyNow(force = true) },
        )
        SettingsRow(
            title = "Developer options",
            subtitle = "Open Android Wireless debugging settings",
            icon = Icons.Rounded.DeveloperMode,
            onClick = {
                runCatching {
                    context.startActivity(Intent(Settings.ACTION_APPLICATION_DEVELOPMENT_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                }.onFailure { Setup.openAppInfo(context) }
            },
        )
    }

    SettingsSection("Current Wi-Fi") {
        when (val wifi = status.wifi) {
            is WifiSnapshot.Connected -> {
                val trusted = known[wifi.ssid]?.trust == WifiTrust.TRUSTED
                SettingsRow(
                    title = wifi.ssid,
                    subtitle = buildString {
                        append(if (trusted) "Trusted" else "Not trusted")
                        wifi.bssid?.let { append(" · AP $it") }
                    },
                    icon = Icons.Rounded.Wifi,
                    iconTint = if (trusted) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurfaceVariant,
                    onClick = {
                        controller.setWifiTrust(wifi.ssid, if (trusted) WifiTrust.UNTRUSTED else WifiTrust.TRUSTED)
                    },
                ) {
                    Text(
                        if (trusted) "Untrust" else "Trust",
                        color = if (trusted) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.primary,
                        style = MaterialTheme.typography.labelLarge,
                    )
                }
            }
            WifiSnapshot.UnknownSsid -> SettingsRow(
                title = "Connected, network name hidden",
                subtitle = "Grant Location (Allow all the time) and keep system Location on so Bento can identify the Wi-Fi SSID",
                icon = Icons.Rounded.LocationOn,
                iconTint = MaterialTheme.colorScheme.error,
                onClick = {
                    if (!status.hasFineLocation) fineLocationLauncher.launch(Manifest.permission.ACCESS_FINE_LOCATION)
                    else if (!status.hasBackgroundLocation) bgLocationLauncher.launch(Manifest.permission.ACCESS_BACKGROUND_LOCATION)
                    else Setup.openAppInfo(context)
                },
            )
            WifiSnapshot.Disconnected -> SettingsRow(
                title = "Not connected to Wi-Fi",
                subtitle = if (auto && disableOffWifi) "Wireless debugging stays off until you join a trusted Wi-Fi" else null,
                icon = Icons.Rounded.WifiOff,
            )
        }
    }

    val trustedList = remember(known) { known.values.filter { it.trust == WifiTrust.TRUSTED }.sortedBy { it.ssid.lowercase() } }
    val untrustedList = remember(known) { known.values.filter { it.trust == WifiTrust.UNTRUSTED }.sortedByDescending { it.lastSeenMs } }

    SettingsSection(
        "Trusted Wi-Fi networks",
        footer = "Android trusts each access point (BSSID) once; on mesh routers, tick \"Always allow on this network\" the first time a node prompts, and Bento handles re-enabling thereafter.",
    ) {
        if (trustedList.isEmpty()) {
            SettingsRow("No trusted networks yet", "Tap Trust on your current Wi-Fi or add one by name")
        } else {
            trustedList.forEach { net ->
                SettingsRow(
                    title = net.ssid,
                    subtitle = apSummary(net),
                    icon = Icons.Rounded.Check,
                    iconTint = MaterialTheme.colorScheme.primary,
                    onClick = { editingNetwork = net },
                )
            }
        }
        SettingsRow(
            title = "Add Wi-Fi network",
            subtitle = "Pre-trust a network by exact SSID",
            icon = Icons.Rounded.Add,
            onClick = { addingSsid = true },
        )
    }

    if (untrustedList.isNotEmpty()) {
        SettingsSection(
            "Remembered untrusted networks",
            footer = "Networks this device has joined that keep Wireless Debugging disabled. Tap any network to trust or forget it.",
        ) {
            untrustedList.forEach { net ->
                SettingsRow(
                    title = net.ssid,
                    subtitle = apSummary(net),
                    icon = Icons.Rounded.WifiOff,
                    onClick = { editingNetwork = net },
                )
            }
        }
    }

    SettingsSection("Required permissions") {
        SettingsRow(
            title = "Write secure settings",
            subtitle = if (status.hasWriteSecureSettings) "Granted · survives reboots and app updates" else "Tap to copy one-time ADB grant command",
            icon = Icons.Rounded.Security,
            iconTint = if (status.hasWriteSecureSettings) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.error,
            onClick = if (status.hasWriteSecureSettings) null else {
                { copyText(context, adbCommand, "Copied pm grant command") }
            },
        ) {
            if (!status.hasWriteSecureSettings) {
                Icon(Icons.Rounded.ContentCopy, contentDescription = "Copy", tint = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        }
        val locSubtitle = when {
            status.hasFineLocation && status.hasBackgroundLocation -> "Always allowed · reads Wi-Fi SSID in the background"
            status.hasFineLocation -> "While in use · tap to allow all the time for background switches"
            else -> "Needed by Android to read the current Wi-Fi SSID"
        }
        SettingsRow(
            title = "Location (Wi-Fi name)",
            subtitle = locSubtitle,
            icon = Icons.Rounded.LocationOn,
            iconTint = if (status.hasFineLocation && status.hasBackgroundLocation) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.error,
            onClick = {
                when {
                    !status.hasFineLocation -> fineLocationLauncher.launch(Manifest.permission.ACCESS_FINE_LOCATION)
                    !status.hasBackgroundLocation -> bgLocationLauncher.launch(Manifest.permission.ACCESS_BACKGROUND_LOCATION)
                    else -> Setup.openAppInfo(context)
                }
            },
        )
    }

    if (addingSsid) {
        var name by remember { mutableStateOf("") }
        AlertDialog(
            onDismissRequest = { addingSsid = false },
            title = { Text("Add trusted Wi-Fi") },
            text = {
                OutlinedTextField(
                    value = name,
                    onValueChange = { name = it },
                    singleLine = true,
                    label = { Text("Wi-Fi SSID") },
                    supportingText = { Text("Case-sensitive exact network name") },
                )
            },
            confirmButton = {
                TextButton(enabled = name.trim().isNotEmpty(), onClick = {
                    controller.setWifiTrust(name.trim(), WifiTrust.TRUSTED)
                    addingSsid = false
                }) { Text("Trust") }
            },
            dismissButton = { TextButton(onClick = { addingSsid = false }) { Text("Cancel") } },
        )
    }

    editingNetwork?.let { net ->
        val isTrusted = net.trust == WifiTrust.TRUSTED
        AlertDialog(
            onDismissRequest = { editingNetwork = null },
            title = { Text(net.ssid) },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text(if (isTrusted) "Currently trusted: Bento enables Wireless Debugging on this Wi-Fi."
                    else "Currently untrusted: Bento disables Wireless Debugging on this Wi-Fi.")
                    if (net.bssids.isNotEmpty()) {
                        Text(
                            "Seen access points: ${net.bssids.sorted().joinToString(", ")}",
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                }
            },
            confirmButton = {
                TextButton(onClick = {
                    controller.setWifiTrust(net.ssid, if (isTrusted) WifiTrust.UNTRUSTED else WifiTrust.TRUSTED)
                    editingNetwork = null
                }) { Text(if (isTrusted) "Move to untrusted" else "Trust network") }
            },
            dismissButton = {
                Row {
                    TextButton(onClick = {
                        controller.forgetWifi(net.ssid)
                        editingNetwork = null
                    }) { Text("Forget", color = MaterialTheme.colorScheme.error) }
                    TextButton(onClick = { editingNetwork = null }) { Text("Cancel") }
                }
            },
        )
    }
}

private fun apSummary(net: KnownWifi): String = when (val n = net.bssids.size) {
    0 -> "Added manually"
    1 -> "1 access point seen"
    else -> "$n access points seen"
}

private fun copyText(context: Context, text: String, toast: String) {
    context.getSystemService(ClipboardManager::class.java)?.setPrimaryClip(ClipData.newPlainText("Bento", text))
    Toast.makeText(context, toast, Toast.LENGTH_SHORT).show()
}
