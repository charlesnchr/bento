package com.charles.bento.adb

import java.net.URLDecoder
import java.net.URLEncoder
import java.nio.charset.StandardCharsets

enum class WifiTrust { TRUSTED, UNTRUSTED }

data class KnownWifi(
    val ssid: String,
    val trust: WifiTrust,
    val lastSeenMs: Long,
    val bssids: Set<String> = emptySet(),
)

sealed interface WifiSnapshot {
    data object Disconnected : WifiSnapshot
    data object UnknownSsid : WifiSnapshot
    data class Connected(val ssid: String, val bssid: String?) : WifiSnapshot
}

enum class DesiredAdbState { ENABLE, DISABLE, LEAVE_ALONE }

/** Pure decision and persistence rules for Wi-Fi-scoped Wireless Debugging. */
object WirelessAdbPolicy {
    fun normalizeSsid(raw: String?): String? {
        if (raw == null) return null
        val trimmed = raw.trim().let {
            if (it.length >= 2 && it.startsWith("\"") && it.endsWith("\"")) it.substring(1, it.length - 1) else it
        }.trim()
        if (trimmed.isEmpty()) return null
        if (trimmed.equals("<unknown ssid>", ignoreCase = true) || trimmed == "0x") return null
        return trimmed
    }

    fun normalizeBssid(raw: String?): String? {
        if (raw == null) return null
        val lower = raw.trim().lowercase()
        if (lower.isEmpty() || lower == "02:00:00:00:00:00" || lower == "<none>") return null
        return lower
    }

    /** Records a connected Wi-Fi without ever promoting an unseen or untrusted network to trusted. */
    fun rememberNetwork(
        existing: Map<String, KnownWifi>,
        ssid: String,
        bssid: String?,
        nowMs: Long,
    ): Map<String, KnownWifi> {
        val cleanSsid = normalizeSsid(ssid) ?: return existing
        val cleanBssid = normalizeBssid(bssid)
        val prev = existing[cleanSsid]
        val nextBssids = if (cleanBssid != null) (prev?.bssids.orEmpty() + cleanBssid) else prev?.bssids.orEmpty()
        val updated = KnownWifi(
            ssid = cleanSsid,
            trust = prev?.trust ?: WifiTrust.UNTRUSTED,
            lastSeenMs = maxOf(prev?.lastSeenMs ?: 0L, nowMs),
            bssids = nextBssids,
        )
        return existing + (cleanSsid to updated)
    }

    fun setTrust(
        existing: Map<String, KnownWifi>,
        ssid: String,
        trust: WifiTrust,
        nowMs: Long,
    ): Map<String, KnownWifi> {
        val cleanSsid = normalizeSsid(ssid) ?: return existing
        val prev = existing[cleanSsid]
        val updated = KnownWifi(
            ssid = cleanSsid,
            trust = trust,
            lastSeenMs = maxOf(prev?.lastSeenMs ?: 0L, nowMs),
            bssids = prev?.bssids.orEmpty(),
        )
        return existing + (cleanSsid to updated)
    }

    fun forget(existing: Map<String, KnownWifi>, ssid: String): Map<String, KnownWifi> {
        val cleanSsid = normalizeSsid(ssid) ?: return existing
        return existing - cleanSsid
    }

    fun decide(
        autoManage: Boolean,
        wifi: WifiSnapshot,
        known: Map<String, KnownWifi>,
        disableOffWifi: Boolean,
    ): DesiredAdbState {
        if (!autoManage) return DesiredAdbState.LEAVE_ALONE
        return when (wifi) {
            is WifiSnapshot.Connected -> {
                if (known[wifi.ssid]?.trust == WifiTrust.TRUSTED) DesiredAdbState.ENABLE
                else DesiredAdbState.DISABLE
            }
            WifiSnapshot.Disconnected -> if (disableOffWifi) DesiredAdbState.DISABLE else DesiredAdbState.LEAVE_ALONE
            WifiSnapshot.UnknownSsid -> DesiredAdbState.LEAVE_ALONE
        }
    }

    fun encodeKnown(known: Map<String, KnownWifi>): Set<String> = known.values.map { net ->
        val encodedSsid = URLEncoder.encode(net.ssid, StandardCharsets.UTF_8.name())
        val encodedBssids = net.bssids.sorted().joinToString(",") { URLEncoder.encode(it, StandardCharsets.UTF_8.name()) }
        "$encodedSsid|${net.trust.name}|${net.lastSeenMs}|$encodedBssids"
    }.toSet()

    fun decodeKnown(raw: Set<String>?): Map<String, KnownWifi> {
        if (raw.isNullOrEmpty()) return emptyMap()
        val out = LinkedHashMap<String, KnownWifi>()
        for (entry in raw) {
            val parts = entry.split('|')
            if (parts.size < 3) continue
            val ssid = runCatching { URLDecoder.decode(parts[0], StandardCharsets.UTF_8.name()) }.getOrNull()
                ?.let(::normalizeSsid) ?: continue
            val trust = WifiTrust.entries.firstOrNull { it.name == parts[1] } ?: continue
            val lastSeen = parts[2].toLongOrNull() ?: 0L
            val bssids = parts.getOrNull(3)
                ?.split(',')
                ?.mapNotNull { token ->
                    if (token.isBlank()) null
                    else runCatching { URLDecoder.decode(token, StandardCharsets.UTF_8.name()) }.getOrNull()?.let(::normalizeBssid)
                }
                ?.toSet()
                .orEmpty()
            out[ssid] = KnownWifi(ssid, trust, lastSeen, bssids)
        }
        return out
    }
}

/**
 * Prevents Android's untrusted-BSSID confirmation dialog from re-prompting after the user taps
 * Cancel, persisting muted AP keys across Wi-Fi switches and reboots while still recovering from
 * later sleep/idle drops on accepted APs.
 */
class ReenableGuard(
    initialMuted: Set<String> = emptySet(),
    private val rejectWindowMs: Long = 10_000L,
    private val retryCooldownMs: Long = 30_000L,
) {
    private var lastAttemptKey: String? = null
    private var lastAttemptAtMs: Long = Long.MIN_VALUE
    private val muted = LinkedHashSet<String>(initialMuted)

    val mutedKeys: Set<String> get() = muted.toSet()

    fun keyFor(ssid: String, bssid: String?): String = "$ssid|${bssid.orEmpty()}"

    fun onWifiChanged(wifi: WifiSnapshot) {
        if (wifi is WifiSnapshot.Disconnected) {
            lastAttemptKey = null
        }
    }

    fun canEnable(ssid: String, bssid: String?, nowMs: Long): Boolean {
        val key = keyFor(ssid, bssid)
        if (key in muted) return false
        if (lastAttemptKey == key && nowMs - lastAttemptAtMs < retryCooldownMs) return false
        return true
    }

    fun recordEnableAttempt(ssid: String, bssid: String?, nowMs: Long) {
        lastAttemptKey = keyFor(ssid, bssid)
        lastAttemptAtMs = nowMs
    }

    /**
     * Call when `adb_wifi_enabled` is observed transitioning to 0 while connected to [ssid]/[bssid].
     * Returns true if this AP was newly muted (dropped inside the rejection window).
     */
    fun onObservedDisabled(ssid: String, bssid: String?, nowMs: Long): Boolean {
        val key = keyFor(ssid, bssid)
        if (lastAttemptKey == key && nowMs - lastAttemptAtMs in 0L..rejectWindowMs) {
            return muted.add(key)
        }
        return false
    }

    /** Call when `adb_wifi_enabled` is observed on externally (e.g. user approved it in Developer Options). */
    fun onObservedEnabled(ssid: String, bssid: String?): Boolean = muted.remove(keyFor(ssid, bssid))

    fun unmuteSsid(ssid: String): Boolean {
        val prefix = "$ssid|"
        return muted.removeAll { it.startsWith(prefix) }
    }

    fun isMuted(ssid: String, bssid: String?): Boolean = keyFor(ssid, bssid) in muted

    fun clearAllMuted(): Boolean {
        lastAttemptKey = null
        lastAttemptAtMs = Long.MIN_VALUE
        val changed = muted.isNotEmpty()
        muted.clear()
        return changed
    }
}
