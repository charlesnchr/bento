package com.charles.bento.voice

import android.text.InputType
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class KeyboardMicFinderTest {
    private val d = 3f // xxhdpi (1080x2400 phone, keyboard 1500..2400)

    private fun box(
        left: Int, top: Int, right: Int, bottom: Int,
        viewId: String? = null, desc: String? = null,
        visible: Boolean = true, clickable: Boolean = true,
    ) = KeyboardMicFinder.NodeBox(left, top, right, bottom, viewId, desc, visible, clickable)

    @Test fun findsGboardHeaderVoiceKey() {
        val nodes = listOf(
            // outer keyboard container (too big)
            box(0, 1500, 1080, 2400, viewId = "com.google.android.inputmethod.latin:id/keyboard_holder", clickable = false),
            // toolbar settings button
            box(760, 1510, 900, 1650, viewId = "com.google.android.inputmethod.latin:id/key_pos_header_settings", desc = "Voice typing settings"),
            // actual Gboard voice typing key in the top-right toolbar
            box(930, 1510, 1068, 1648, viewId = "com.google.android.inputmethod.latin:id/key_pos_header_voice", desc = "Voice typing"),
        )
        val hit = KeyboardMicFinder.findMicBox(nodes, 0, 1500, 1080, 2400, d)
        assertEquals(930, hit?.left)
        assertEquals(1510, hit?.top)
        assertEquals(1068, hit?.right)
    }

    @Test fun matchesLocalizedDanishLabelEvenWithoutKnownViewId() {
        val nodes = listOf(
            box(940, 1512, 1066, 1638, viewId = "com.google.android.inputmethod.latin:id/0_resource_name_obfuscated", desc = "Brug indtaling"),
        )
        val hit = KeyboardMicFinder.findMicBox(nodes, 0, 1500, 1080, 2400, d)
        assertEquals(940, hit?.left)
    }

    @Test fun skipsInvisibleOrExcludedOrOutOfBoundsNodes() {
        val nodes = listOf(
            box(930, 1510, 1068, 1648, desc = "Voice typing", visible = false),
            box(930, 1510, 1068, 1648, desc = "Close voice typing"),
            box(930, 1200, 1068, 1338, desc = "Voice typing"), // above the keyboard
            box(0, 1500, 1080, 1650, desc = "Voice typing"), // whole toolbar width
        )
        assertNull(KeyboardMicFinder.findMicBox(nodes, 0, 1500, 1080, 2400, d))
    }

    @Test fun prefersClickableKeyOverNonClickableIconInside() {
        val nodes = listOf(
            box(950, 1530, 1046, 1626, viewId = "com.google.android.inputmethod.latin:id/icon", desc = "Voice typing", clickable = false),
            box(930, 1510, 1068, 1648, viewId = "com.google.android.inputmethod.latin:id/key_pos_header_voice", desc = "Voice typing", clickable = true),
        )
        val hit = KeyboardMicFinder.findMicBox(nodes, 0, 1500, 1080, 2400, d)
        assertEquals(930, hit?.left)
        assertEquals(1068, hit?.right)
    }

    @Test fun dictatableInputTypeMatchesTextAndSkipsPasswordsAndNumbers() {
        assertTrue(isDictatableInputType(0))
        assertTrue(isDictatableInputType(InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_MULTI_LINE))
        assertFalse(isDictatableInputType(InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD))
        assertFalse(isDictatableInputType(InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_WEB_PASSWORD))
        assertFalse(isDictatableInputType(InputType.TYPE_CLASS_NUMBER))
        assertFalse(isDictatableInputType(InputType.TYPE_CLASS_PHONE))
    }
}
