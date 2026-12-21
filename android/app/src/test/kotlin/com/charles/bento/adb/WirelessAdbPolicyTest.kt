package com.charles.bento.adb

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class WirelessAdbPolicyTest {
    @Test fun normalizesSsidsAndBssids() {
        assertEquals("MeshRouter_5G_Test", WirelessAdbPolicy.normalizeSsid("\"MeshRouter_5G_Test\""))
        assertEquals("HomeWifi", WirelessAdbPolicy.normalizeSsid("  HomeWifi  "))
        assertNull(WirelessAdbPolicy.normalizeSsid("<unknown ssid>"))
        assertNull(WirelessAdbPolicy.normalizeSsid("\"<unknown ssid>\""))
        assertNull(WirelessAdbPolicy.normalizeSsid("0x"))
        assertNull(WirelessAdbPolicy.normalizeSsid("   "))

        assertEquals("02:aa:bb:cc:dd:ee", WirelessAdbPolicy.normalizeBssid("02:AA:BB:CC:DD:EE"))
        assertNull(WirelessAdbPolicy.normalizeBssid("02:00:00:00:00:00"))
        assertNull(WirelessAdbPolicy.normalizeBssid("<none>"))
    }

    @Test fun remembersNetworksWithoutAutoTrustingAndAccumulatesMeshBssids() {
        var known = emptyMap<String, KnownWifi>()
        known = WirelessAdbPolicy.rememberNetwork(known, "\"HomeWifi\"", "02:AA:BB:CC:DD:02", 100L)
        assertEquals(WifiTrust.UNTRUSTED, known["HomeWifi"]?.trust)
        assertEquals(setOf("02:aa:bb:cc:dd:02"), known["HomeWifi"]?.bssids)

        known = WirelessAdbPolicy.setTrust(known, "HomeWifi", WifiTrust.TRUSTED, 200L)
        known = WirelessAdbPolicy.rememberNetwork(known, "HomeWifi", "02:aa:bb:cc:dd:03", 300L)
        assertEquals(WifiTrust.TRUSTED, known["HomeWifi"]?.trust)
        assertEquals(setOf("02:aa:bb:cc:dd:02", "02:aa:bb:cc:dd:03"), known["HomeWifi"]?.bssids)
        assertEquals(300L, known["HomeWifi"]?.lastSeenMs)
    }

    @Test fun decidesCorrectlyAcrossAllWifiStates() {
        val known = mapOf(
            "HomeWifi" to KnownWifi("HomeWifi", WifiTrust.TRUSTED, 1L),
            "CafeWiFi" to KnownWifi("CafeWiFi", WifiTrust.UNTRUSTED, 2L),
        )

        assertEquals(
            DesiredAdbState.LEAVE_ALONE,
            WirelessAdbPolicy.decide(false, WifiSnapshot.Connected("HomeWifi", null), known, true),
        )
        assertEquals(
            DesiredAdbState.ENABLE,
            WirelessAdbPolicy.decide(true, WifiSnapshot.Connected("HomeWifi", "aa:bb"), known, true),
        )
        assertEquals(
            DesiredAdbState.DISABLE,
            WirelessAdbPolicy.decide(true, WifiSnapshot.Connected("CafeWiFi", "cc:dd"), known, true),
        )
        assertEquals(
            DesiredAdbState.DISABLE,
            WirelessAdbPolicy.decide(true, WifiSnapshot.Connected("BrandNewHotel", null), known, true),
        )
        assertEquals(
            DesiredAdbState.DISABLE,
            WirelessAdbPolicy.decide(true, WifiSnapshot.Disconnected, known, disableOffWifi = true),
        )
        assertEquals(
            DesiredAdbState.LEAVE_ALONE,
            WirelessAdbPolicy.decide(true, WifiSnapshot.Disconnected, known, disableOffWifi = false),
        )
        assertEquals(
            DesiredAdbState.LEAVE_ALONE,
            WirelessAdbPolicy.decide(true, WifiSnapshot.UnknownSsid, known, disableOffWifi = true),
        )
    }

    @Test fun reenableGuardPersistsMutedApAcrossSwitchesAndRecoversFromLaterDrops() {
        val guard = ReenableGuard(rejectWindowMs = 10_000L, retryCooldownMs = 30_000L)
        assertTrue(guard.canEnable("HomeWifi", "aa:11", 1_000L))
        guard.recordEnableAttempt("HomeWifi", "aa:11", 1_000L)
        // Dropped 2 seconds later -> user cancelled Android's BSSID prompt -> mute permanently.
        assertTrue(guard.onObservedDisabled("HomeWifi", "aa:11", 3_000L))
        assertTrue(guard.isMuted("HomeWifi", "aa:11"))
        assertFalse(guard.canEnable("HomeWifi", "aa:11", 60_000L))

        // Disconnecting and switching Wi-Fi multiple times must NOT unmute aa:11.
        guard.onWifiChanged(WifiSnapshot.Disconnected)
        guard.onWifiChanged(WifiSnapshot.Connected("OtherWifi", "bb:99"))
        guard.onWifiChanged(WifiSnapshot.Disconnected)
        guard.onWifiChanged(WifiSnapshot.Connected("HomeWifi", "aa:11"))
        assertTrue(guard.isMuted("HomeWifi", "aa:11"))
        assertFalse(guard.canEnable("HomeWifi", "aa:11", 120_000L))

        // Persisted muted keys survive process restart / reboot.
        val restarted = ReenableGuard(initialMuted = guard.mutedKeys, rejectWindowMs = 10_000L, retryCooldownMs = 30_000L)
        assertTrue(restarted.isMuted("HomeWifi", "aa:11"))
        assertFalse(restarted.canEnable("HomeWifi", "aa:11", 200_000L))

        // Another AP on the same trusted SSID still works, and recovers from later OEM idle drops.
        assertTrue(restarted.canEnable("HomeWifi", "aa:22", 200_000L))
        restarted.recordEnableAttempt("HomeWifi", "aa:22", 200_000L)
        assertFalse(restarted.onObservedDisabled("HomeWifi", "aa:22", 260_000L))
        assertFalse(restarted.isMuted("HomeWifi", "aa:22"))
        assertTrue(restarted.canEnable("HomeWifi", "aa:22", 260_000L))

        // Manual external enable (user allowed it in Developer Options) unmutes aa:11.
        assertTrue(restarted.onObservedEnabled("HomeWifi", "aa:11"))
        assertFalse(restarted.isMuted("HomeWifi", "aa:11"))
        assertTrue(restarted.canEnable("HomeWifi", "aa:11", 300_000L))
    }

    @Test fun roundTripsKnownNetworksWithSpecialCharacters() {
        val original = mapOf(
            "Home | 5G, \"fast\"" to KnownWifi(
                ssid = "Home | 5G, \"fast\"",
                trust = WifiTrust.TRUSTED,
                lastSeenMs = 1797800000000L,
                bssids = setOf("02:aa:bb:cc:dd:01", "02:aa:bb:cc:dd:02"),
            ),
            "Café Nord" to KnownWifi(
                ssid = "Café Nord",
                trust = WifiTrust.UNTRUSTED,
                lastSeenMs = 1797800001000L,
            ),
        )
        val decoded = WirelessAdbPolicy.decodeKnown(WirelessAdbPolicy.encodeKnown(original))
        assertEquals(original, decoded)
    }
}
