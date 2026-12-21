package com.charles.bento.adb

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class WirelessAdbPolicyTest {
    @Test fun normalizesSsidsAndBssids() {
        assertEquals("AirTies_Air4960_PR3K", WirelessAdbPolicy.normalizeSsid("\"AirTies_Air4960_PR3K\""))
        assertEquals("Radian", WirelessAdbPolicy.normalizeSsid("  Radian  "))
        assertNull(WirelessAdbPolicy.normalizeSsid("<unknown ssid>"))
        assertNull(WirelessAdbPolicy.normalizeSsid("\"<unknown ssid>\""))
        assertNull(WirelessAdbPolicy.normalizeSsid("0x"))
        assertNull(WirelessAdbPolicy.normalizeSsid("   "))

        assertEquals("f4:17:b8:f8:70:df", WirelessAdbPolicy.normalizeBssid("F4:17:B8:F8:70:DF"))
        assertNull(WirelessAdbPolicy.normalizeBssid("02:00:00:00:00:00"))
        assertNull(WirelessAdbPolicy.normalizeBssid("<none>"))
    }

    @Test fun remembersNetworksWithoutAutoTrustingAndAccumulatesMeshBssids() {
        var known = emptyMap<String, KnownWifi>()
        known = WirelessAdbPolicy.rememberNetwork(known, "\"Radian\"", "3C:F7:5D:FB:80:62", 100L)
        assertEquals(WifiTrust.UNTRUSTED, known["Radian"]?.trust)
        assertEquals(setOf("3c:f7:5d:fb:80:62"), known["Radian"]?.bssids)

        known = WirelessAdbPolicy.setTrust(known, "Radian", WifiTrust.TRUSTED, 200L)
        known = WirelessAdbPolicy.rememberNetwork(known, "Radian", "d8:07:b6:c6:79:72", 300L)
        assertEquals(WifiTrust.TRUSTED, known["Radian"]?.trust)
        assertEquals(setOf("3c:f7:5d:fb:80:62", "d8:07:b6:c6:79:72"), known["Radian"]?.bssids)
        assertEquals(300L, known["Radian"]?.lastSeenMs)
    }

    @Test fun decidesCorrectlyAcrossAllWifiStates() {
        val known = mapOf(
            "Radian" to KnownWifi("Radian", WifiTrust.TRUSTED, 1L),
            "CafeWiFi" to KnownWifi("CafeWiFi", WifiTrust.UNTRUSTED, 2L),
        )

        assertEquals(
            DesiredAdbState.LEAVE_ALONE,
            WirelessAdbPolicy.decide(false, WifiSnapshot.Connected("Radian", null), known, true),
        )
        assertEquals(
            DesiredAdbState.ENABLE,
            WirelessAdbPolicy.decide(true, WifiSnapshot.Connected("Radian", "aa:bb"), known, true),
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
        assertTrue(guard.canEnable("Radian", "aa:11", 1_000L))
        guard.recordEnableAttempt("Radian", "aa:11", 1_000L)
        // Dropped 2 seconds later -> user cancelled Android's BSSID prompt -> mute permanently.
        assertTrue(guard.onObservedDisabled("Radian", "aa:11", 3_000L))
        assertTrue(guard.isMuted("Radian", "aa:11"))
        assertFalse(guard.canEnable("Radian", "aa:11", 60_000L))

        // Disconnecting and switching Wi-Fi multiple times must NOT unmute aa:11.
        guard.onWifiChanged(WifiSnapshot.Disconnected)
        guard.onWifiChanged(WifiSnapshot.Connected("OtherWifi", "bb:99"))
        guard.onWifiChanged(WifiSnapshot.Disconnected)
        guard.onWifiChanged(WifiSnapshot.Connected("Radian", "aa:11"))
        assertTrue(guard.isMuted("Radian", "aa:11"))
        assertFalse(guard.canEnable("Radian", "aa:11", 120_000L))

        // Persisted muted keys survive process restart / reboot.
        val restarted = ReenableGuard(initialMuted = guard.mutedKeys, rejectWindowMs = 10_000L, retryCooldownMs = 30_000L)
        assertTrue(restarted.isMuted("Radian", "aa:11"))
        assertFalse(restarted.canEnable("Radian", "aa:11", 200_000L))

        // Another AP on the same trusted SSID still works, and recovers from later OEM idle drops.
        assertTrue(restarted.canEnable("Radian", "aa:22", 200_000L))
        restarted.recordEnableAttempt("Radian", "aa:22", 200_000L)
        assertFalse(restarted.onObservedDisabled("Radian", "aa:22", 260_000L))
        assertFalse(restarted.isMuted("Radian", "aa:22"))
        assertTrue(restarted.canEnable("Radian", "aa:22", 260_000L))

        // Manual external enable (user allowed it in Developer Options) unmutes aa:11.
        assertTrue(restarted.onObservedEnabled("Radian", "aa:11"))
        assertFalse(restarted.isMuted("Radian", "aa:11"))
        assertTrue(restarted.canEnable("Radian", "aa:11", 300_000L))
    }

    @Test fun roundTripsKnownNetworksWithSpecialCharacters() {
        val original = mapOf(
            "Home | 5G, \"fast\"" to KnownWifi(
                ssid = "Home | 5G, \"fast\"",
                trust = WifiTrust.TRUSTED,
                lastSeenMs = 1797800000000L,
                bssids = setOf("3c:f7:5d:fb:80:61", "3c:f7:5d:fb:80:62"),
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
