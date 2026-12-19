package com.charles.bento.voice

import com.charles.bento.settings.DictationStyle
import com.charles.bento.voice.TextInserter.SubmitAction
import com.charles.bento.voice.TextInserter.SubmitKind
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class DictationControlsTest {
    @Test fun localStyleOnlyChangesTheInsertion() {
        val words = "I'll Meet Åse. See You There."
        assertEquals(words, DictationStyle.ORIGINAL.format(words))
        assertEquals("i'll meet åse. see you there.", DictationStyle.LOWERCASE.format(words))
        val casual = DictationStyle.CASUAL.format(words)
        assertEquals("i'll meet åse. see you there", casual)
        val edit = TextInserter.plan(casual, "Hi Jo", "Hi Jo", false, 5, 5) { error("ordinary field") }
        assertEquals("Hi Jo i'll meet åse. see you there", edit.updated)
    }

    @Test fun casualKeepsLinksAndExpressivePunctuation() {
        fun casual(s: String) = DictationStyle.CASUAL.format(s)
        assertEquals("see https://example.com/AbC?K=ZoE", casual("See https://example.com/AbC?K=ZoE."))
        assertEquals("ok?\nyes!", casual("OK?\nYes!"))
        assertEquals("really?", casual("Really?"))
        assertEquals("well...", casual("Well..."))
        assertEquals(".", casual("."))
        assertEquals("", casual(""))
    }

    @Test fun whatsAppWithoutALabelStillChecksWhetherMessageIsReal() {
        for (pkg in listOf("com.whatsapp", "com.whatsapp.w4b")) {
            assertTrue(TextInserter.isPlaceholder("Message", -1, emptyList(), pkg))
            assertTrue(TextInserter.isPlaceholder("message ", 0, emptyList(), pkg))
            assertTrue(TextInserter.isPlaceholder("\u200eMessage\u200e", -1, emptyList(), pkg))
            assertFalse(TextInserter.isPlaceholder("Message", 7, emptyList(), pkg))
            assertFalse(TextInserter.isPlaceholder("Message Jack", -1, emptyList(), pkg))
            val empty = TextInserter.plan("Hello", "", "Message", false, -1, -1) { TextInserter.CursorAnswer.NotOffered }
            assertEquals(TextInserter.Edit("", 0, 0, "Hello", 5), empty)
            val real = TextInserter.plan("Hello", "", "Message", false, -1, -1) { TextInserter.CursorAnswer.Took }
            assertEquals("Message Hello", real.updated)
        }
        assertFalse(TextInserter.isPlaceholder("Message", -1, emptyList(), "com.example"))
    }

    @Test fun noSubmissionDuringRecordingOrBeforeAnEditorConfirmsTheText() {
        val listening = DictationState.Listening(0f, "Hello", null, true, 10L)
        assertEquals(listOf(MicAction.FINISH, MicAction.CANCEL), micActions(listening))
        assertEquals(micActions(listening), micActions(listening.copy(editing = true)))
        assertEquals(listOf(MicAction.WAIT), micActions(DictationState.Processing("Hello")))
        val done = DictationState.Done("Hello", undo = {}, canEdit = true)
        assertEquals(listOf(MicAction.DICTATE, MicAction.EDIT, MicAction.UNDO, MicAction.DISMISS), micActions(done))
        val confirmed = done.copy(submit = SubmitAction(SubmitKind.ENTER) { error("rendering must not submit") })
        assertEquals(listOf(MicAction.DICTATE, MicAction.SUBMIT, MicAction.EDIT, MicAction.UNDO, MicAction.DISMISS), micActions(confirmed))
        assertTrue(micActions(DictationState.Failed("Error", true)).isEmpty())
    }

    @Test fun submitRechecksTheEditorAndNeverChangesActionOrFiresTwice() {
        var taps = 0
        var available: SubmitKind? = null
        fun offer() = SubmitAction.offer { available?.let { SubmitAction(it) { taps++; true } } }
        assertNull(offer())
        available = SubmitKind.ENTER
        val moved = assertNotNull(offer())
        available = null
        assertFalse(moved.perform())
        available = SubmitKind.ENTER
        val changed = assertNotNull(offer())
        available = SubmitKind.SEND
        assertFalse(changed.perform())
        assertEquals(0, taps)
        val send = assertNotNull(offer())
        assertTrue(send.perform())
        assertFalse(send.perform())
        assertEquals(1, taps)
    }

    @Test fun t3KeepsTheOriginalComposerActionEvenWhenTheTurnEnds() {
        assertEquals(listOf("Send", "Queue", "Steer"), TextInserter.T3_ACTIONS.map { it.label })
        var kind = SubmitKind.STEER
        val taps = mutableListOf<SubmitKind>()
        fun offer() = assertNotNull(SubmitAction.offer { SubmitAction(kind) { taps.add(kind) } })
        val steer = offer()
        kind = SubmitKind.SEND
        assertFalse(steer.perform())
        for (action in TextInserter.T3_ACTIONS) {
            kind = action
            val button = offer()
            assertTrue(button.perform())
            assertFalse(button.perform())
        }
        assertEquals(TextInserter.T3_ACTIONS, taps)
    }

    @Test fun t3OnlyUsesButtonsBesideOrImmediatelyBelowTheEditor() {
        // Pixel offsets from the editor's lower right corner at 2x density.
        assertTrue(TextInserter.isT3ButtonPosition(360, -44, 88, 88, 2f))
        assertTrue(TextInserter.isT3ButtonPosition(-62, 52, 124, 88, 2f))
        assertFalse(TextInserter.isT3ButtonPosition(360, -220, 88, 88, 2f))
        assertFalse(TextInserter.isT3ButtonPosition(360, 300, 88, 88, 2f))
        assertFalse(TextInserter.isT3ButtonPosition(1000, -44, 88, 88, 2f))
        assertFalse(TextInserter.isT3ButtonPosition(360, -44, 400, 88, 2f))
    }

    @Test fun floatingControlsGrowUpOrDownAlongTheSameEdge() {
        val tablet = MicAnchor(1158, 640, 0, 24, 1200, 780, docked = false)
        assertEquals(ControlLayout(1130, 564, 56, 104, vertical = true, reverse = true), tablet.layout(2, 48, 4))
        assertEquals(ControlLayout(1130, 420, 56, 248, vertical = true, reverse = true), tablet.layout(5, 48, 4))
        val left = tablet.copy(x = 42, y = 80)
        assertEquals(ControlLayout(14, 52, 56, 248, vertical = true, reverse = false), left.layout(5, 48, 4))
    }

    @Test fun theFirstButtonStaysUnderTheFingerAcrossStages() {
        for (docked in listOf(true, false)) {
            for (x in listOf(38, 360, 680)) for (y in listOf(64, 450, 784)) {
                val anchor = MicAnchor(x, y, 0, 24, 720, 840, docked)
                for (count in 1..5) {
                    val bar = assertNotNull(anchor.layout(count, 48, 4))
                    val first = if (bar.reverse) count - 1 else 0
                    assertEquals(x, bar.x + 28 + if (bar.vertical) 0 else 48 * first)
                    assertEquals(y, bar.y + 28 + if (bar.vertical) 48 * first else 0)
                    assertTrue(bar.x >= 0 && bar.y >= 24 && bar.x + bar.width <= 720 && bar.y + bar.height <= 840)
                }
            }
        }
    }

    @Test fun dockedAndLandscapeControlsOpenInwardsAndStayInTheirPane() {
        val dock = MicAnchor(358, 525, 0, 24, 390, 850, docked = true)
        assertEquals(ControlLayout(138, 497, 248, 56, vertical = false, reverse = true), dock.layout(5, 48, 4))
        val pane = MicAnchor(720, 100, 700, 30, 1100, 220, docked = false)
        assertEquals(ControlLayout(700, 72, 248, 56, vertical = false, reverse = false), pane.layout(5, 48, 4))
        assertNull(pane.copy(right = 850).layout(5, 48, 4))
    }
}
