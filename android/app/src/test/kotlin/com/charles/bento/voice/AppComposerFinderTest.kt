package com.charles.bento.voice

import android.text.InputType
import com.charles.bento.settings.AppMic
import com.charles.bento.settings.Prefs
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

class AppComposerFinderTest {
    private val d = 2.625f // 420dpi 1080x2354 phone (OPPO Find X9 Pro)

    private fun node(
        index: Int,
        left: Int,
        top: Int,
        right: Int,
        bottom: Int,
        viewId: String? = null,
        desc: String? = null,
        text: String? = null,
        hint: String? = null,
        className: String? = "android.view.View",
        visible: Boolean = true,
        clickable: Boolean = true,
        editable: Boolean = false,
        password: Boolean = false,
        inputType: Int = if (editable) InputType.TYPE_CLASS_TEXT else 0,
        enabled: Boolean = true,
    ) = AppComposerFinder.AppNode(
        index, left, top, right, bottom, viewId, desc, text, hint, className,
        visible, clickable, editable, password, inputType, enabled,
    )

    private fun find(nodes: List<AppComposerFinder.AppNode>, mode: AppMic = AppMic.AUTO) =
        AppComposerFinder.findComposerMatch(nodes, 0, 0, 1080, 2354, d, mode)

    @Test fun migratesKeyboardChoicesOnce() {
        assertEquals(AppMic.AUTO, AppMic.initial(true, Prefs.PLACEMENT_KEYBOARD_MIC, true))
        assertEquals(AppMic.OFF, AppMic.initial(true, Prefs.PLACEMENT_KEYBOARD_MIC, false))
        assertEquals(AppMic.FLOAT, AppMic.initial(true, Prefs.PLACEMENT_FLOATING, true))
        assertEquals(AppMic.OFF, AppMic.initial(false, Prefs.PLACEMENT_KEYBOARD_MIC, true))
        assertEquals(AppMic.OFF, AppMic.initial(true, Prefs.PLACEMENT_OFF, true))
    }

    @Test fun floatsOnASingleEditorWithoutAMicOrKeyboard() {
        val editor = node(0, 40, 200, 1040, 2000, editable = true)
        assertEquals(AppComposerFinder.MatchIndex(0, null), find(listOf(editor)))
        assertNull(find(listOf(editor), AppMic.DOCK))
        assertNull(find(listOf(editor), AppMic.OFF))
        assertNull(find(listOf(editor.copy(visible = false))))
        assertNull(find(listOf(editor.copy(enabled = false))))
        assertNull(find(listOf(editor.copy(password = true))))
        assertNull(find(listOf(editor.copy(inputType = InputType.TYPE_CLASS_NUMBER))))
        assertNull(find(listOf(editor.copy(top = 2400, bottom = 2500))))
    }

    @Test fun onlyFloatsOnAnUnambiguousField() {
        val first = node(0, 40, 200, 1040, 300, editable = true)
        val second = node(1, 40, 500, 1040, 600, editable = true)
        assertNull(find(listOf(first, second)))
        assertEquals(AppComposerFinder.MatchIndex(1, null), find(listOf(first, second.copy(focused = true))))
        assertNull(find(listOf(first, second.copy(focused = true, password = true))))
    }

    @Test fun findsT3CodeComposerMic() {
        val nodes = listOf(
            node(0, 40, 2130, 1040, 2260, clickable = false), // composer pill container
            node(1, 56, 2146, 152, 2242, desc = "Add attachment"),
            node(2, 160, 2146, 680, 2242, hint = "Ask anything", editable = true, className = "android.widget.EditText"),
            node(3, 700, 2146, 810, 2242, desc = "Model selector"),
            node(4, 822, 2146, 922, 2242, desc = "Voice input"),
            node(5, 932, 2146, 1028, 2242, desc = "Send"),
        )
        val hit = AppComposerFinder.findComposerMatch(nodes, 0, 0, 1080, 2354, d)
        assertEquals(AppComposerFinder.MatchIndex(fieldIndex = 2, micIndex = 4), hit)
        assertEquals(hit, find(nodes))
        assertEquals(AppComposerFinder.MatchIndex(2, null), find(nodes, AppMic.FLOAT))
        assertNull(find(nodes, AppMic.OFF))
    }

    private val left = node(3, 308, 1184, 947, 1228, editable = true).copy(multiline = true)
    private val right = node(1, 1380, 1184, 1766, 1228, editable = true).copy(multiline = true)
    private val leftMic = node(2, 1024, 1178, 1082, 1236, desc = "Voice input")
    private val rightMic = node(0, 1856, 1178, 1914, 1236, desc = "Voice input")
    private fun split(vararg nodes: AppComposerFinder.AppNode, t3: Boolean = true) =
        AppComposerFinder.findSplit(nodes.toList(), 0, 0, 2000, 1280, 1.6f, t3)

    @Test fun splitUsesPhysicalOrderEvenWithFocusAndUnequalPaneWidths() {
        assertEquals(3 to 1, split(rightMic, right, leftMic, left))
        assertEquals(3 to 1, split(right.copy(focused = true), left))
        assertEquals(3 to 1, split(left.copy(top = 1000, bottom = 1110), right))
        assertNull(split(left))
    }

    @Test fun splitRequiresTwoSeparateSafeEditorsNearTheBottom() {
        for (invalid in listOf(
            right.copy(enabled = false), right.copy(password = true), right.copy(visible = false),
            right.copy(inputType = InputType.TYPE_CLASS_NUMBER), right.copy(left = 810),
            right.copy(top = 100, bottom = 152), right.copy(top = 900, bottom = 975),
        )) assertNull(split(left, invalid))
        assertNull(split(left, right, node(5, 100, 160, 700, 240, editable = true)))
        assertNull(split(left.copy(multiline = false), right.copy(multiline = false)))
    }

    @Test fun unrelatedFormsAndAudioRecordersDoNotGetSplitControls() {
        assertNull(split(left, right, t3 = false))
        assertNull(split(left, right, rightMic, t3 = false))
        assertNull(split(left, right, leftMic, rightMic.copy(desc = "Voice message"), t3 = false))
        assertEquals(3 to 1, split(left, right, leftMic, rightMic, t3 = false))
    }

    @Test fun findsChatGptDictateMicAndSkipsVoiceModeButton() {
        val nodes = listOf(
            node(0, 80, 2120, 1000, 2260, clickable = false),
            node(1, 100, 2140, 196, 2240, desc = "Attach"),
            node(2, 204, 2140, 720, 2240, hint = "Ask ChatGPT", editable = true),
            node(3, 740, 2140, 845, 2240, desc = "Dictate"),
            node(4, 860, 2136, 980, 2248, desc = "Start voice mode"),
        )
        val hit = AppComposerFinder.findComposerMatch(nodes, 0, 0, 1080, 2354, d)
        assertEquals(AppComposerFinder.MatchIndex(fieldIndex = 2, micIndex = 3), hit)
    }

    @Test fun findsClaudeDictateMicAndSkipsVoiceModeButton() {
        val nodes = listOf(
            node(0, 48, 1960, 1032, 2100, clickable = false),
            node(1, 64, 1982, 160, 2078, desc = "Add"),
            node(2, 176, 1982, 760, 2078, hint = "Ask Claude", editable = true),
            node(3, 780, 1982, 885, 2078, desc = "Voice input"),
            node(4, 900, 1978, 1012, 2082, desc = "Voice chat"),
        )
        val hit = AppComposerFinder.findComposerMatch(nodes, 0, 0, 1080, 2354, d)
        assertEquals(AppComposerFinder.MatchIndex(fieldIndex = 2, micIndex = 3), hit)
    }

    @Test fun skipsWhatsAppVoiceMessageRecorder() {
        val nodes = listOf(
            node(0, 32, 2140, 880, 2250, hint = "Message", editable = true),
            node(1, 900, 2140, 1040, 2250, desc = "Voice message"),
        )
        assertNull(AppComposerFinder.findComposerMatch(nodes, 0, 0, 1080, 2354, d))
    }

    @Test fun skipsUnalignedOrPasswordOrHiddenComposers() {
        val nodes = listOf(
            node(0, 100, 2140, 720, 2240, editable = true, password = true),
            node(1, 740, 2140, 845, 2240, desc = "Dictate"),
            // non-password editable far above the mic
            node(2, 100, 300, 720, 400, editable = true),
            // invisible composer
            node(3, 100, 2140, 720, 2240, editable = true, visible = false),
        )
        assertNull(AppComposerFinder.findComposerMatch(nodes, 0, 0, 1080, 2354, d))
    }
}
