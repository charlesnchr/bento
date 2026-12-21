package com.charles.bento.adb

import android.Manifest
import android.annotation.SuppressLint
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.database.ContentObserver
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.net.nsd.NsdManager
import android.net.nsd.NsdServiceInfo
import android.net.wifi.WifiInfo
import android.net.wifi.WifiManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.util.Log
import androidx.core.content.ContextCompat
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.NetworkType
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import com.charles.bento.graph
import com.charles.bento.settings.Prefs
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.drop
import kotlinx.coroutines.launch
import java.net.Inet4Address
import java.net.InetAddress
import java.net.NetworkInterface
import java.util.concurrent.TimeUnit

/**
 * Automatically enables Android Wireless Debugging (`Settings.Global.adb_wifi_enabled`) on
 * explicitly trusted Wi-Fi networks and disables it on untrusted networks or off Wi-Fi, while
 * discovering this device's active TLS ADB port via NsdManager.
 */
class WirelessAdbController(
    private val context: Context,
    private val prefs: Prefs,
    private val scope: CoroutineScope,
) {
    data class State(
        val adbWifiEnabled: Boolean = false,
        val wifi: WifiSnapshot = WifiSnapshot.Disconnected,
        val discoveredPort: Int? = null,
        val tailscaleIp: String? = null,
        val hasWriteSecureSettings: Boolean = false,
        val hasFineLocation: Boolean = false,
        val hasBackgroundLocation: Boolean = false,
        val suppressedOnCurrentBssid: Boolean = false,
        val lastAction: String? = null,
        val lastError: String? = null,
    )

    private val _state = MutableStateFlow(State())
    val state: StateFlow<State> = _state.asStateFlow()

    private val guard = ReenableGuard(initialMuted = prefs.adbWifiMuted.value)
    private val mainHandler = Handler(Looper.getMainLooper())
    private var started = false
    private var disconnectJob: Job? = null
    private var nsdListener: NsdManager.DiscoveryListener? = null
    private var nsdStopJob: Job? = null
    private var currentWifi: WifiSnapshot = WifiSnapshot.Disconnected
    private var lastSelfWriteAtMs: Long = 0L

    private val connectivity: ConnectivityManager by lazy { context.getSystemService(ConnectivityManager::class.java) }
    private val wifiManager: WifiManager by lazy { context.getSystemService(WifiManager::class.java) }
    private val nsd: NsdManager by lazy { context.getSystemService(NsdManager::class.java) }

    private val wifiCallback = object : ConnectivityManager.NetworkCallback(FLAG_INCLUDE_LOCATION_INFO) {
        override fun onAvailable(network: Network) {
            disconnectJob?.cancel()
            disconnectJob = null
            val caps = connectivity.getNetworkCapabilities(network)
            handleWifiUpdate(extractWifi(caps))
        }

        override fun onCapabilitiesChanged(network: Network, networkCapabilities: NetworkCapabilities) {
            disconnectJob?.cancel()
            disconnectJob = null
            handleWifiUpdate(extractWifi(networkCapabilities))
        }

        override fun onLost(network: Network) {
            // Brief grace period avoids bouncing ADB during fast mesh AP handoffs on the same SSID.
            disconnectJob?.cancel()
            disconnectJob = scope.launch {
                delay(DISCONNECT_DEBOUNCE_MS)
                val active = readCurrentWifiSnapshot()
                if (active is WifiSnapshot.Disconnected) {
                    handleWifiUpdate(WifiSnapshot.Disconnected)
                }
            }
        }
    }

    private val adbObserver = object : ContentObserver(mainHandler) {
        override fun onChange(selfChange: Boolean) {
            val now = System.currentTimeMillis()
            val enabled = readAdbWifiEnabled()
            val wifi = currentWifi
            if (wifi is WifiSnapshot.Connected && now - lastSelfWriteAtMs > 1_000L) {
                val mutedChanged = if (!enabled) {
                    guard.onObservedDisabled(wifi.ssid, wifi.bssid, now)
                } else {
                    guard.onObservedEnabled(wifi.ssid, wifi.bssid)
                }
                if (mutedChanged) prefs.adbWifiMuted.value = guard.mutedKeys
            }
            updateState {
                it.copy(
                    adbWifiEnabled = enabled,
                    discoveredPort = if (enabled) it.discoveredPort else null,
                    suppressedOnCurrentBssid = wifi is WifiSnapshot.Connected && guard.isMuted(wifi.ssid, wifi.bssid),
                )
            }
            if (enabled) {
                startPortDiscovery()
            } else {
                stopPortDiscovery()
                // Recover from OEM idle/sleep drops on a trusted Wi-Fi without re-prompting on cancelled APs.
                if (prefs.adbWifiAuto.value && wifi is WifiSnapshot.Connected && now - lastSelfWriteAtMs > 1_000L) {
                    evaluate(force = false, reason = "system turned off")
                }
            }
        }
    }

    fun start() {
        if (started) return
        started = true
        currentWifi = readCurrentWifiSnapshot()
        refreshSnapshotOnly()
        val request = NetworkRequest.Builder().addTransportType(NetworkCapabilities.TRANSPORT_WIFI).build()
        runCatching { connectivity.registerNetworkCallback(request, wifiCallback) }
            .onFailure { Log.w(TAG, "registerNetworkCallback failed", it) }
        runCatching {
            context.contentResolver.registerContentObserver(
                Settings.Global.getUriFor(SETTING_ADB_WIFI_ENABLED),
                false,
                adbObserver,
            )
        }.onFailure { Log.w(TAG, "registerContentObserver failed", it) }

        scope.launch {
            combine(prefs.adbWifiAuto.flow, prefs.adbWifiDisableOffWifi.flow, prefs.adbWifiKnown.flow) { a, d, k ->
                Triple(a, d, k)
            }.drop(1).collect { (auto, _, _) ->
                WirelessAdbWorker.schedule(context, auto)
                if (auto) {
                    evaluate(force = false, reason = "settings changed")
                } else {
                    refreshSnapshotOnly()
                }
            }
        }

        WirelessAdbWorker.schedule(context, prefs.adbWifiAuto.value)
        if (currentWifi is WifiSnapshot.Connected) {
            val c = currentWifi as WifiSnapshot.Connected
            remember(c.ssid, c.bssid)
        }
        evaluate(force = false, reason = "startup")
        if (readAdbWifiEnabled()) startPortDiscovery()
    }

    /** Re-reads permissions, active Wi-Fi, Tailscale IP, and ADB port without changing toggles. */
    fun refresh() {
        currentWifi = readCurrentWifiSnapshot()
        if (currentWifi is WifiSnapshot.Connected) {
            val c = currentWifi as WifiSnapshot.Connected
            remember(c.ssid, c.bssid)
        }
        refreshSnapshotOnly()
        if (readAdbWifiEnabled()) startPortDiscovery()
    }

    fun applyNow(force: Boolean = true) {
        if (force && guard.clearAllMuted()) {
            prefs.adbWifiMuted.value = guard.mutedKeys
        }
        currentWifi = readCurrentWifiSnapshot()
        if (currentWifi is WifiSnapshot.Connected) {
            val c = currentWifi as WifiSnapshot.Connected
            remember(c.ssid, c.bssid)
        }
        evaluate(force = force, reason = if (force) "manual apply" else "check")
        if (readAdbWifiEnabled()) startPortDiscovery()
    }

    fun setWifiTrust(ssid: String, trust: WifiTrust) {
        val clean = WirelessAdbPolicy.normalizeSsid(ssid) ?: return
        prefs.adbWifiKnown.value = WirelessAdbPolicy.setTrust(prefs.adbWifiKnown.value, clean, trust, System.currentTimeMillis())
        if (guard.unmuteSsid(clean)) {
            prefs.adbWifiMuted.value = guard.mutedKeys
        }
        evaluate(force = true, reason = "trust updated")
    }

    fun forgetWifi(ssid: String) {
        val clean = WirelessAdbPolicy.normalizeSsid(ssid)
        if (clean != null && guard.unmuteSsid(clean)) {
            prefs.adbWifiMuted.value = guard.mutedKeys
        }
        prefs.adbWifiKnown.value = WirelessAdbPolicy.forget(prefs.adbWifiKnown.value, ssid)
        evaluate(force = true, reason = "network forgotten")
    }

    private fun handleWifiUpdate(wifi: WifiSnapshot) {
        val changed = wifi != currentWifi
        currentWifi = wifi
        guard.onWifiChanged(wifi)
        if (wifi is WifiSnapshot.Connected) {
            remember(wifi.ssid, wifi.bssid)
        }
        refreshSnapshotOnly()
        if (changed || prefs.adbWifiAuto.value) {
            evaluate(force = false, reason = "wifi change")
        }
    }

    private fun remember(ssid: String, bssid: String?) {
        val prev = prefs.adbWifiKnown.value
        val next = WirelessAdbPolicy.rememberNetwork(prev, ssid, bssid, System.currentTimeMillis())
        if (next != prev) prefs.adbWifiKnown.value = next
    }

    private fun evaluate(force: Boolean, reason: String) {
        val wifi = currentWifi
        val desired = WirelessAdbPolicy.decide(
            autoManage = prefs.adbWifiAuto.value,
            wifi = wifi,
            known = prefs.adbWifiKnown.value,
            disableOffWifi = prefs.adbWifiDisableOffWifi.value,
        )
        val current = readAdbWifiEnabled()
        val now = System.currentTimeMillis()
        when (desired) {
            DesiredAdbState.ENABLE -> {
                if (current) {
                    refreshSnapshotOnly()
                    startPortDiscovery()
                    return
                }
                val connected = wifi as? WifiSnapshot.Connected ?: return
                if (!force && !guard.canEnable(connected.ssid, connected.bssid, now)) {
                    updateState {
                        it.copy(
                            suppressedOnCurrentBssid = guard.isMuted(connected.ssid, connected.bssid),
                            lastAction = "Muted on ${connected.ssid} after cancel",
                        )
                    }
                    return
                }
                guard.recordEnableAttempt(connected.ssid, connected.bssid, now)
                writeAdbWifiEnabled(true, "Enabled on ${connected.ssid} ($reason)")
            }
            DesiredAdbState.DISABLE -> {
                if (!current) {
                    refreshSnapshotOnly()
                    return
                }
                val label = when (wifi) {
                    is WifiSnapshot.Connected -> "Disabled on untrusted Wi-Fi ${wifi.ssid}"
                    else -> "Disabled off Wi-Fi"
                }
                writeAdbWifiEnabled(false, "$label ($reason)")
            }
            DesiredAdbState.LEAVE_ALONE -> refreshSnapshotOnly()
        }
    }

    private fun writeAdbWifiEnabled(enable: Boolean, actionLabel: String) {
        if (!hasWriteSecureSettings(context)) {
            updateState {
                it.copy(
                    hasWriteSecureSettings = false,
                    lastError = "Needs WRITE_SECURE_SETTINGS granted via ADB",
                )
            }
            return
        }
        lastSelfWriteAtMs = System.currentTimeMillis()
        runCatching {
            val ok = Settings.Global.putInt(context.contentResolver, SETTING_ADB_WIFI_ENABLED, if (enable) 1 else 0)
            val actual = readAdbWifiEnabled()
            Log.i(TAG, "$actionLabel -> putInt=$ok actual=$actual")
            updateState {
                it.copy(
                    adbWifiEnabled = actual,
                    discoveredPort = if (actual) it.discoveredPort else null,
                    hasWriteSecureSettings = true,
                    lastAction = actionLabel,
                    lastError = if (!ok) "System refused adb_wifi_enabled write" else null,
                )
            }
            if (actual) startPortDiscovery() else stopPortDiscovery()
        }.onFailure { err ->
            Log.w(TAG, "writeAdbWifiEnabled($enable) failed", err)
            updateState {
                it.copy(
                    hasWriteSecureSettings = hasWriteSecureSettings(context),
                    lastError = err.message ?: err.javaClass.simpleName,
                )
            }
        }
    }

    private fun refreshSnapshotOnly() {
        val enabled = readAdbWifiEnabled()
        val wifi = currentWifi
        val tsIp = findTailscaleIpv4()
        updateState {
            it.copy(
                adbWifiEnabled = enabled,
                wifi = wifi,
                discoveredPort = if (enabled) it.discoveredPort else null,
                tailscaleIp = tsIp,
                hasWriteSecureSettings = hasWriteSecureSettings(context),
                hasFineLocation = hasFineLocation(context),
                hasBackgroundLocation = hasBackgroundLocation(context),
                suppressedOnCurrentBssid = wifi is WifiSnapshot.Connected && guard.isMuted(wifi.ssid, wifi.bssid),
            )
        }
    }

    private fun readAdbWifiEnabled(): Boolean =
        runCatching { Settings.Global.getInt(context.contentResolver, SETTING_ADB_WIFI_ENABLED, 0) == 1 }.getOrDefault(false)

    private fun readCurrentWifiSnapshot(): WifiSnapshot {
        val networks = runCatching { connectivity.allNetworks }.getOrDefault(emptyArray())
        for (net in networks) {
            val caps = runCatching { connectivity.getNetworkCapabilities(net) }.getOrNull() ?: continue
            if (caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)) {
                return extractWifi(caps)
            }
        }
        return WifiSnapshot.Disconnected
    }

    @Suppress("DEPRECATION")
    @SuppressLint("MissingPermission")
    private fun extractWifi(caps: NetworkCapabilities?): WifiSnapshot {
        if (caps == null || !caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)) {
            return WifiSnapshot.Disconnected
        }
        val info = (caps.transportInfo as? WifiInfo) ?: runCatching { wifiManager.connectionInfo }.getOrNull()
        val ssid = WirelessAdbPolicy.normalizeSsid(info?.ssid)
        val bssid = WirelessAdbPolicy.normalizeBssid(info?.bssid)
        return if (ssid != null) WifiSnapshot.Connected(ssid, bssid) else WifiSnapshot.UnknownSsid
    }

    private fun startPortDiscovery() {
        if (!readAdbWifiEnabled()) return
        stopPortDiscovery()
        val localAddresses = localHostAddresses()
        val listener = object : NsdManager.DiscoveryListener {
            override fun onDiscoveryStarted(serviceType: String) = Unit
            override fun onDiscoveryStopped(serviceType: String) = Unit
            override fun onStartDiscoveryFailed(serviceType: String, errorCode: Int) {
                Log.w(TAG, "NSD start failed: $errorCode")
                stopPortDiscovery()
            }

            override fun onStopDiscoveryFailed(serviceType: String, errorCode: Int) = Unit
            override fun onServiceLost(serviceInfo: NsdServiceInfo) = Unit
            override fun onServiceFound(serviceInfo: NsdServiceInfo) {
                resolveAdbService(serviceInfo, localAddresses)
            }
        }
        nsdListener = listener
        runCatching {
            nsd.discoverServices(ADB_TLS_SERVICE_TYPE, NsdManager.PROTOCOL_DNS_SD, listener)
        }.onFailure {
            Log.w(TAG, "discoverServices failed", it)
            nsdListener = null
            return
        }
        nsdStopJob?.cancel()
        nsdStopJob = scope.launch {
            delay(NSD_SCAN_WINDOW_MS)
            stopPortDiscovery()
        }
    }

    private fun stopPortDiscovery() {
        nsdStopJob?.cancel()
        nsdStopJob = null
        val listener = nsdListener ?: return
        nsdListener = null
        runCatching { nsd.stopServiceDiscovery(listener) }
    }

    @Suppress("DEPRECATION")
    private fun resolveAdbService(info: NsdServiceInfo, localAddresses: Set<String>) {
        if (Build.VERSION.SDK_INT >= 34) {
            runCatching {
                nsd.registerServiceInfoCallback(
                    info,
                    { r -> scope.launch(Dispatchers.IO) { r.run() } },
                    object : NsdManager.ServiceInfoCallback {
                        override fun onServiceInfoCallbackRegistrationFailed(errorCode: Int) = Unit
                        override fun onServiceUpdated(resolved: NsdServiceInfo) {
                            acceptResolvedService(resolved, resolved.hostAddresses, localAddresses)
                            runCatching { nsd.unregisterServiceInfoCallback(this) }
                        }
                        override fun onServiceLost() = Unit
                        override fun onServiceInfoCallbackUnregistered() = Unit
                    },
                )
            }
        } else {
            runCatching {
                nsd.resolveService(info, object : NsdManager.ResolveListener {
                    override fun onResolveFailed(serviceInfo: NsdServiceInfo, errorCode: Int) = Unit
                    override fun onServiceResolved(resolved: NsdServiceInfo) {
                        val hosts = listOfNotNull(resolved.host)
                        acceptResolvedService(resolved, hosts, localAddresses)
                    }
                })
            }
        }
    }

    private fun acceptResolvedService(resolved: NsdServiceInfo, hosts: List<InetAddress>, localAddresses: Set<String>) {
        val port = resolved.port
        if (port <= 0) return
        val matchesLocalIp = hosts.any { addr ->
            val host = addr.hostAddress?.substringBefore('%')
            host != null && host in localAddresses
        }
        val modelAttr = resolved.attributes["name"]?.let { String(it, Charsets.UTF_8) }
        val matchesModel = modelAttr != null && modelAttr.equals(Build.MODEL, ignoreCase = true)
        if (!matchesLocalIp && !matchesModel) return
        updateState { it.copy(discoveredPort = port, tailscaleIp = findTailscaleIpv4()) }
    }

    private fun localHostAddresses(): Set<String> = runCatching {
        buildSet {
            val ifaces = NetworkInterface.getNetworkInterfaces() ?: return@buildSet
            for (iface in ifaces) {
                if (!iface.isUp || iface.isLoopback) continue
                for (addr in iface.inetAddresses) {
                    addr.hostAddress?.substringBefore('%')?.let(::add)
                }
            }
        }
    }.getOrDefault(emptySet())

    private fun findTailscaleIpv4(): String? = runCatching {
        val ifaces = NetworkInterface.getNetworkInterfaces() ?: return@runCatching null
        for (iface in ifaces) {
            if (!iface.isUp || iface.isLoopback) continue
            for (addr in iface.inetAddresses) {
                if (addr is Inet4Address) {
                    val bytes = addr.address
                    val b0 = bytes[0].toInt() and 0xFF
                    val b1 = bytes[1].toInt() and 0xFF
                    if (b0 == 100 && b1 in 64..127) return@runCatching addr.hostAddress
                }
            }
        }
        null
    }.getOrNull()

    private fun updateState(transform: (State) -> State) {
        _state.value = transform(_state.value)
    }

    companion object {
        private const val TAG = "BentoWirelessAdb"
        const val SETTING_ADB_WIFI_ENABLED = "adb_wifi_enabled"
        private const val ADB_TLS_SERVICE_TYPE = "_adb-tls-connect._tcp"
        private const val DISCONNECT_DEBOUNCE_MS = 3_000L
        private const val NSD_SCAN_WINDOW_MS = 8_000L

        fun hasWriteSecureSettings(c: Context): Boolean =
            ContextCompat.checkSelfPermission(c, Manifest.permission.WRITE_SECURE_SETTINGS) == PackageManager.PERMISSION_GRANTED

        fun hasFineLocation(c: Context): Boolean =
            ContextCompat.checkSelfPermission(c, Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED

        fun hasBackgroundLocation(c: Context): Boolean =
            ContextCompat.checkSelfPermission(c, Manifest.permission.ACCESS_BACKGROUND_LOCATION) == PackageManager.PERMISSION_GRANTED
    }
}

/** Wakes Bento after boot or app update so Wireless Debugging is restored on trusted Wi-Fi without opening the app. */
class WirelessAdbBootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val g = context.applicationContext.graph
        if (g.prefs.adbWifiAuto.value) {
            g.wirelessAdb.applyNow(force = false)
        }
    }
}

/** Periodic safety net in case OEM power management drops Wireless Debugging while Bento was idle. */
class WirelessAdbWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {
    override suspend fun doWork(): Result {
        val g = applicationContext.graph
        if (g.prefs.adbWifiAuto.value) {
            g.wirelessAdb.applyNow(force = false)
        }
        return Result.success()
    }

    companion object {
        private const val WORK_NAME = "wireless-adb-keepalive"

        fun schedule(context: Context, enabled: Boolean) {
            val work = WorkManager.getInstance(context)
            if (!enabled) {
                work.cancelUniqueWork(WORK_NAME)
                return
            }
            val constraints = Constraints.Builder().setRequiredNetworkType(NetworkType.UNMETERED).build()
            work.enqueueUniquePeriodicWork(
                WORK_NAME,
                ExistingPeriodicWorkPolicy.KEEP,
                PeriodicWorkRequestBuilder<WirelessAdbWorker>(15, TimeUnit.MINUTES)
                    .setConstraints(constraints)
                    .build(),
            )
        }
    }
}
