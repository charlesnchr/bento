package com.charles.bento.ui.settings

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

class SettingsPageTest {
    private fun results(query: String) = SettingsPage.entries.filter { it.matches(query) }

    @Test fun everyPageIsReachableByTitle() {
        assertEquals(SettingsPage.entries.toList(), results("   "))
        SettingsPage.entries.forEach { page ->
            assertTrue(page in results(page.title))
        }
        assertTrue(results("no such setting").isEmpty())
    }

    @Test fun findsControlsByTheirFamiliarNames() {
        assertEquals(listOf(SettingsPage.Mic), results("Gboard"))
        assertEquals(listOf(SettingsPage.Style), results("  casual   WHATSAPP  "))
        assertEquals(listOf(SettingsPage.Shortcuts), results("Volume down"))
        assertEquals(listOf(SettingsPage.Wake), results("Pennyworth"))
        assertEquals(listOf(SettingsPage.Dictation), results("Gemini cleanup"))
        assertEquals(listOf(SettingsPage.Dictation), results("archive recordings"))
        assertEquals(listOf(SettingsPage.Permissions), results("background"))
        assertEquals(listOf(SettingsPage.Updates), results("version"))
    }

    @Test fun bothPerAppOptionsAreDiscoverable() {
        assertEquals(listOf(SettingsPage.Mic, SettingsPage.Style), results("T3 Code"))
        assertEquals(listOf(SettingsPage.Mic, SettingsPage.Style), results("per app"))
        assertEquals(listOf(SettingsPage.Style), results("per-app lowercase"))
        assertEquals(listOf(SettingsPage.Style), results("case"))
    }
}
