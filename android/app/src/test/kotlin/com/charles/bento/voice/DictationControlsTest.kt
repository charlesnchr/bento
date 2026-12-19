package com.charles.bento.voice

import com.charles.bento.settings.DictationStyle
import com.charles.bento.voice.TextInserter.SubmitAction
import com.charles.bento.voice.TextInserter.SubmitKind
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNotEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

class DictationControlsTest {
    @Test fun t3SidebarCanKeepFocusButCannotTakeItDuringDictation() {
        fun allowed(pkg: String = TextInserter.T3_CODE, sameWindow: Boolean = true,
                    visible: Boolean = false, editable: Boolean = false, sameControl: Boolean = false) =
            TextInserter.canKeepT3Focus(pkg, sameWindow, visible, editable, sameControl)

        assertTrue(allowed())
        assertTrue(allowed(visible = true, sameControl = true))
        assertFalse(allowed(visible = true, sameControl = true, editable = true))
        assertFalse(allowed(visible = true, sameControl = true, sameWindow = false))
        assertFalse(allowed(visible = true))
        assertFalse(allowed(editable = true))
        assertFalse(allowed(sameWindow = false))
        assertFalse(allowed(pkg = "another.app"))
    }

    @Test fun restoredEditorMustStillMatchTheDraftAtTheTap() {
        val draft = TextInserter.Snapshot("hello", 5, 5)
        val guard = TextInserter.SubmitGuard(draft)
        assertNull(guard.check(draft.copy()))
        assertEquals(TextInserter.SubmitBlock.FIELD_UNAVAILABLE, guard.check(null))
        assertEquals(TextInserter.SubmitBlock.FIELD_UNAVAILABLE, TextInserter.SubmitGuard(null).check(draft))
        assertEquals(TextInserter.SubmitBlock.DRAFT_CHANGED, guard.check(draft.copy(text = "other")))
        assertEquals(TextInserter.SubmitBlock.DRAFT_CHANGED, guard.check(draft.copy(selStart = 1)))
    }

    @Test fun recoveringWordsOnlyOffersAnExplicitInsertionOrDismissal() {
        val failed = DictationState.Failed("Copied", canRetry = false, pendingInsert = "the final transcript")
        assertEquals(listOf(MicAction.INSERT, MicAction.DISMISS), micActions(failed))
        assertTrue(micActions(failed.copy(pendingInsert = null)).isEmpty())
    }

    @Test fun suggestionChangesAreNotDraftEditsButTypedSuggestionsAre() {
        val empty = TextInserter.Snapshot.draft(null, false, -1, -1)
        val suggestion = "Try again?\u2002Space to use"
        assertEquals(empty, TextInserter.Snapshot.draft("Ask anything", true, -1, -1))
        assertEquals(empty, TextInserter.Snapshot.draft(suggestion, true, 0, 0))
        assertEquals(empty, TextInserter.Snapshot.draft("", false, 0, 0))
        assertNotEquals(empty, TextInserter.Snapshot.draft(suggestion, false, 0, 0))
        assertNotEquals(TextInserter.Snapshot.draft("Hi", false, 2, 2), TextInserter.Snapshot.draft("Hi", false, 0, 2))
    }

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

    @Test fun separateFinishAndSubmitChoiceOnlyWhileListening() {
        val listening = DictationState.Listening(0f, "Hello", null, true, 10L)
        assertEquals(listOf(MicAction.FINISH, MicAction.FINISH_AND_SUBMIT, MicAction.CANCEL), micActions(listening))
        assertEquals(micActions(listening), micActions(listening.copy(editing = true)))
        assertEquals(listOf(MicAction.WAIT), micActions(DictationState.Processing("Hello")))
        val done = DictationState.Done("Hello", undo = {}, canEdit = true)
        assertEquals(listOf(MicAction.DICTATE, MicAction.EDIT, MicAction.UNDO, MicAction.DISMISS), micActions(done))
        val confirmed = done.copy(submit = SubmitAction(SubmitKind.ENTER) { error("rendering must not submit") })
        assertEquals(listOf(MicAction.DICTATE, MicAction.SUBMIT, MicAction.EDIT, MicAction.UNDO, MicAction.DISMISS), micActions(confirmed))
        assertTrue(micActions(DictationState.Failed("Error", true)).isEmpty())
    }

    @Test fun tickKeepsTheDraftForReviewAndPlaneSubmitsOnce() {
        var taps = 0
        val send = SubmitAction.offer { SubmitAction(SubmitKind.SEND) { taps++; true } }
        val done = DictationState.Done("Hello", undo = {}, canEdit = true, submit = send)
        assertEquals(done, done.afterInsertion(submitNow = false) { error("unexpected failure") })
        assertEquals(0, taps)
        assertEquals(DictationState.Idle, done.afterInsertion(submitNow = true) { error("unexpected failure") })
        assertEquals(1, taps)
        assertFalse(assertNotNull(send).perform())
        assertEquals(1, taps)
    }

    @Test fun missingOrFailedSubmissionLeavesEditAndUndoWithoutRetrying() {
        var attempts = 0
        var failures = 0
        val done = DictationState.Done("Hello", undo = {}, canEdit = true)
        val refused = SubmitAction(SubmitKind.ENTER) { attempts++; false }
        for (action in listOf(null, refused)) {
            val result = done.copy(submit = action).afterInsertion(submitNow = true) { failures++ }
            assertEquals(done, result)
        }
        assertEquals(1, attempts)
        assertEquals(2, failures)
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

    private val listening = micActions(DictationState.Listening(0f, "", null, true, 1L))
    private val result = listOf(MicAction.DICTATE, MicAction.SUBMIT, MicAction.EDIT, MicAction.UNDO, MicAction.DISMISS)

    @Test fun floatingPlaneSitsImmediatelyBelowTheTickOnEitherEdge() {
        val tablet = MicAnchor(1158, 640, 0, 24, 1200, 780, docked = false)
        val order = listOf(MicAction.CANCEL, MicAction.FINISH, MicAction.FINISH_AND_SUBMIT)
        for (x in listOf(42, 1158)) for (y in listOf(100, 400, 640, 704)) {
            assertEquals(ControlLayout(x - 28, y - 76, 56, 152, true, order),
                tablet.copy(x = x, y = y).layout(listening, 48, 4))
        }
        assertEquals(ControlLayout(1130, 420, 56, 248, true, result.reversed()), tablet.layout(result, 48, 4))
    }

    @Test fun nearTheKeyboardOrTopEdgeControlsGrowIntoFreeSpace() {
        val low = MicAnchor(358, 490, 0, 24, 390, 525, docked = false)
        assertEquals(ControlLayout(330, 366, 56, 152, true, listening.reversed()), low.layout(listening, 48, 4))
        assertEquals(ControlLayout(330, 32, 56, 152, true, listening), low.copy(y = 60).layout(listening, 48, 4))
    }

    @Test fun primaryButtonStaysUnderTheFingerAcrossStages() {
        for (docked in listOf(true, false)) {
            for (x in listOf(38, 360, 680)) for (y in listOf(64, 450, 784)) {
                val anchor = MicAnchor(x, y, 0, 24, 720, 840, docked)
                for (actions in listOf(listening, listOf(MicAction.WAIT), result.take(3), result.take(4), result)) {
                    val bar = assertNotNull(anchor.layout(actions, 48, 4))
                    val primary = bar.actions.indexOf(actions.first())
                    assertEquals(x, bar.x + 28 + if (bar.vertical) 0 else 48 * primary)
                    assertEquals(y, bar.y + 28 + if (bar.vertical) 48 * primary else 0)
                    assertTrue(bar.x >= 0 && bar.y >= 24 && bar.x + bar.width <= 720 && bar.y + bar.height <= 840)
                }
            }
        }
    }

    @Test fun dockedAndLandscapeControlsOpenInwardsAndStayInTheirPane() {
        val dock = MicAnchor(358, 525, 0, 24, 390, 850, docked = true)
        assertEquals(ControlLayout(234, 497, 152, 56, false, listening.reversed()), dock.layout(listening, 48, 4))
        assertEquals(ControlLayout(138, 497, 248, 56, false, result.reversed()), dock.layout(result, 48, 4))
        val pane = MicAnchor(720, 100, 700, 30, 1100, 220, docked = false)
        assertEquals(ControlLayout(700, 72, 248, 56, false, result), pane.layout(result, 48, 4))
        assertNull(pane.copy(right = 850).layout(result, 48, 4))
    }
}
