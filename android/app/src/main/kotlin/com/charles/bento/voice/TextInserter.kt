package com.charles.bento.voice

import android.content.ClipData
import android.content.ClipDescription
import android.content.ClipboardManager
import android.content.Context
import android.graphics.Rect
import android.os.Bundle
import android.os.PersistableBundle
import android.text.InputType
import android.view.accessibility.AccessibilityNodeInfo
import android.view.accessibility.AccessibilityNodeInfo.AccessibilityAction
import kotlinx.coroutines.delay

/**
 * Puts dictated text into a text field of another app through its accessibility node,
 * where the cursor is, replacing a selection like typing would.
 *
 * Setting the field's text (ACTION_SET_TEXT) keeps the clipboard untouched and works in
 * native and Compose fields; fields that refuse it (some web views) get a paste, with
 * the clipboard restored right after.
 */
class TextInserter(
    private val context: Context,
    private val node: AccessibilityNodeInfo,
    val split: Split? = null,
) {
    /** Keep the actual editors, never resolve a replacement by screen position or package. */
    class Split(val side: ComposerPane, val other: AccessibilityNodeInfo)

    internal fun targets(editor: AccessibilityNodeInfo) = editor == node && editor.windowId == windowId

    private var before: Snapshot? = null
    private var expected: String? = null
    private var insertedAt = 0
    private val pkg = node.packageName?.toString()
    private val windowId = node.windowId

    internal data class Snapshot(val text: String, val selStart: Int, val selEnd: Int) {
        companion object {
            // T3's “Space to use” suggestion is an Android hint. It can arrive or reflow
            // while the empty editor's reported selection changes between -1 and 0.
            fun draft(text: CharSequence?, showingHint: Boolean, start: Int, end: Int): Snapshot =
                if (showingHint || text.isNullOrEmpty()) Snapshot("", 0, 0) else Snapshot(text.toString(), start, end)
        }
    }

    /** What's before the cursor, for the cleanup model's context and spacing. */
    fun textBeforeCursor(max: Int = 400): String? {
        node.refresh()
        val text = currentText() ?: return null
        val start = node.textSelectionStart.takeIf { it in 0..text.length } ?: text.length
        return text.substring(maxOf(0, start - max), start)
    }

    /** True when it went in. */
    suspend fun insert(dictated: String): Boolean {
        if (dictated.isEmpty()) return true
        if (!refreshDestination()) return false
        // the selection is read before asking the field anything, which may move the cursor
        val start0 = node.textSelectionStart
        val end0 = node.textSelectionEnd
        val edit = plan(dictated, read = currentText() ?: "", shown = node.text?.toString().orEmpty(), showingHint = node.isShowingHintText,
                        selStart = start0, selEnd = end0) { cursorAfter(it, start0, end0) }
        val (text, start, end, updated, caret) = edit
        val insertion = updated.substring(start, caret)
        before = Snapshot(text, start, end)
        insertedAt = start + insertion.indexOf(dictated)
        expected = updated

        val canSet = node.actionList.any { it.id == AccessibilityNodeInfo.ACTION_SET_TEXT }
        if (canSet) {
            if (trySetText(text, updated, caret)) return true
            log("set text didn't stick on first try (${node.className}, focused=${node.isFocused})")
        }
        // Unfocused in-app composers (React Native, some Compose/WebViews) may ignore ACTION_SET_TEXT
        // or ACTION_PASTE until the field receives input focus; focus once and retry.
        if (!node.isFocused && focusField()) {
            delay(90)
            if (!refreshDestination()) return false
            if (node.actionList.any { it.id == AccessibilityNodeInfo.ACTION_SET_TEXT } &&
                trySetText(text, updated, caret)
            ) {
                return true
            }
        }
        if (!refreshDestination()) return false
        val pasted = paste(insertion)
        if (pasted) delay(150) // allow asynchronous editors to confirm the insertion
        log("paste ${if (pasted) "worked" else "failed"}; set text ${if (canSet) "offered" else "not offered"}")
        return pasted
    }

    private suspend fun trySetText(beforeText: String, updated: String, caret: Int): Boolean {
        val args = Bundle().apply { putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, updated) }
        val ok = node.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args)
        if (!ok) return false
        // Compose and some views apply it on the next frame: look again before deciding
        delay(150)
        setSelection(caret, caret)
        return verify(beforeText, updated)
    }

    private fun focusField(): Boolean {
        if (node.performAction(AccessibilityNodeInfo.ACTION_FOCUS)) return true
        return node.performAction(AccessibilityNodeInfo.ACTION_CLICK)
    }

    /** Asks for a cursor at the end of [shown] (see [plan]), and puts the cursor back if it moved. */
    private fun cursorAfter(shown: String, start: Int, end: Int): CursorAnswer {
        if (node.actionList.none { it.id == AccessibilityNodeInfo.ACTION_SET_SELECTION }) return CursorAnswer.NotOffered
        val asked = android.os.SystemClock.uptimeMillis()
        // two places: a field refuses the selection it already has, but real text can't have both
        val slow = { android.os.SystemClock.uptimeMillis() - asked >= PROMPT_ANSWER_MS }
        for (at in listOf(shown.length, shown.length - 1).distinct()) {
            if (setSelection(at, at)) {
                // back where it was; an unknown cursor at the end, where the insertion goes
                if (start >= 0 && end >= 0) setSelection(start, end) else setSelection(shown.length, shown.length)
                return CursorAnswer.Took
            }
            // performAction is also false when Android gives up waiting on a busy app (after seconds)
            if (slow()) return CursorAnswer.NoAnswer
        }
        return CursorAnswer.Refused
    }

    /** Puts the field back as it was before the last insertion. */
    fun undo(): Boolean {
        val s = before ?: return false
        if (!refreshDestination() || node.text?.toString() != expected) return false
        val args = Bundle().apply { putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, s.text) }
        val ok = node.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args)
        if (ok) setSelection(s.selStart, s.selEnd)
        before = null
        return ok
    }

    /** Replaces the text inserted last (voice edits) with `replacement`. */
    suspend fun replaceLast(previous: String, replacement: String): Boolean {
        if (!refreshDestination()) return false
        // The same words may occur twice. Use the inserted range even if the caret has moved.
        val text = node.text?.toString()?.takeIf { it == expected && !node.isShowingHintText } ?: return false
        if (!text.startsWith(previous, insertedAt)) return false
        val updated = text.replaceRange(insertedAt, insertedAt + previous.length, replacement)
        val args = Bundle().apply { putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, updated) }
        if (!node.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args)) return false
        expected = updated
        delay(150)
        val end = insertedAt + replacement.length
        setSelection(end, end)
        return node.refresh() && node.text?.toString() == updated
    }

    private fun refreshDestination(): Boolean =
        if (split != null || pkg == T3_CODE) activeEditorRoot() != null else node.refresh()

    private val isT3Composer get() = pkg == T3_CODE &&
        (node.isMultiLine || node.inputType and InputType.TYPE_TEXT_FLAG_MULTI_LINE != 0)

    private fun activeEditorRoot(): AccessibilityNodeInfo? {
        if (!node.refresh() || node.windowId != windowId || node.packageName?.toString() != pkg ||
            !node.isVisibleToUser || !node.isEditable || !node.isEnabled || node.isPassword ||
            !isDictatableInputType(node.inputType)
        ) return null
        val root = node.window?.takeIf { it.isActive }?.root ?: return null
        if (split != null) {
            val peer = split.other
            if (!peer.refresh() || !peer.isVisibleToUser || !peer.isEditable || peer.windowId != windowId ||
                peer.packageName?.toString() != pkg || peer == node
            ) return null
            val here = Rect().also(node::getBoundsInScreen)
            val there = Rect().also(peer::getBoundsInScreen)
            if (here.isEmpty || there.isEmpty) return null
            val inOrder = if (split.side == ComposerPane.LEFT) here.right < there.left else there.right < here.left
            if (!inOrder) return null
        }
        val focus = root.findFocus(AccessibilityNodeInfo.FOCUS_INPUT) ?: return root
        if (focus == node) return root
        // After a sidebar switch T3 can leave input focus on a hidden, non-editable view.
        // Keep using the original visible composer, never the view holding focus.
        if (!isT3Composer || !focus.refresh() || focus.isPassword) return null
        return root.takeIf {
            isHiddenT3Control(focus.packageName?.toString(), focus.windowId == windowId,
                focus.isVisibleToUser, focus.isEditable)
        }
    }

    internal enum class SubmitBlock { FIELD_UNAVAILABLE, DRAFT_CHANGED }

    /** A tap authorises this draft and selection only. Final transcription may take seconds. */
    internal fun submitGuard(): () -> SubmitBlock? {
        fun snapshot(): Snapshot? {
            activeEditorRoot() ?: return null
            return Snapshot.draft(node.text, node.isShowingHintText, node.textSelectionStart, node.textSelectionEnd)
        }
        val original = snapshot()
        return {
            val current = snapshot()
            when {
                original == null || current == null -> SubmitBlock.FIELD_UNAVAILABLE
                current != original -> SubmitBlock.DRAFT_CHANGED
                else -> null
            }
        }
    }

    suspend fun submitAction(afterAccept: Boolean = false): SubmitAction? {
        // Text can appear before Send is enabled (T3 animates its toolbar for 220 ms).
        // Retry discovery only. A click is never retried.
        val retries = when {
            afterAccept -> 3
            pkg == T3_CODE -> 1
            else -> 0
        }
        repeat(retries) {
            offerSubmit(afterAccept)?.let { return it }
            delay(150)
        }
        return offerSubmit(afterAccept)
    }

    /** Only offer an action the original editor exposes after reading back the complete draft. */
    private fun offerSubmit(afterAccept: Boolean): SubmitAction? {
        val draft = expected ?: return null
        return SubmitAction.offer {
            val root = activeEditorRoot() ?: return@offer null
            if (node.isShowingHintText || node.text?.toString() != draft || draft.isBlank() || expected != draft) return@offer null
            if (isT3Composer) {
                return@offer t3Submit(root)
            }
            val send = whatsAppSend(root)
            when {
                send != null -> SubmitAction(SubmitKind.SEND) { send.performAction(AccessibilityNodeInfo.ACTION_CLICK) }
                afterAccept && isWhatsAppEntry -> null // Enter would add a newline while Send is loading
                node.isFocused && node.actionList.any { it.id == AccessibilityAction.ACTION_IME_ENTER.id } ->
                    SubmitAction(SubmitKind.ENTER) { node.performAction(AccessibilityAction.ACTION_IME_ENTER.id) }
                else -> null
            }
        }
    }

    // T3 Code only submits Return from a physical keyboard. Its React Native button has
    // no resource ID. It sits at the right of the editor or just below an expanded draft.
    private fun t3Submit(root: AccessibilityNodeInfo): SubmitAction? {
        val field = Rect().also(node::getBoundsInScreen)
        if (field.isEmpty) return null
        // Both panes can expose Send on the same row, even within the distance limit.
        val nextEditor = split?.takeIf { it.side == ComposerPane.LEFT }?.other?.let {
            Rect().also(it::getBoundsInScreen).left
        }
        val density = context.resources.displayMetrics.density
        return T3_ACTIONS.flatMap { kind ->
            root.findAccessibilityNodeInfosByText(kind.label).mapNotNull { button ->
                if (button.windowId != windowId || button.packageName?.toString() != T3_CODE ||
                    button.contentDescription?.toString() != kind.label || !button.isVisibleToUser ||
                    !button.isEnabled || !button.isClickable || button.isEditable
                ) return@mapNotNull null
                val bounds = Rect().also(button::getBoundsInScreen)
                if (bounds.centerX() <= field.centerX()) return@mapNotNull null
                if (nextEditor != null && bounds.right > nextEditor) return@mapNotNull null
                val dx = bounds.centerX() - field.right
                val dy = bounds.centerY() - field.bottom
                if (!isT3ButtonPosition(dx, dy, bounds.width(), bounds.height(), density)) return@mapNotNull null
                SubmitAction(kind) {
                    button.refresh() && button.contentDescription?.toString() == kind.label &&
                        button.isEnabled && button.isVisibleToUser && button.performAction(AccessibilityNodeInfo.ACTION_CLICK)
                }
            }
        }.singleOrNull()
    }

    // WhatsApp's multiline editor normally treats Enter as a newline. Only its own conversation
    // composer has this pair of IDs.
    private val isWhatsAppEntry get() = pkg in WHATSAPP && node.viewIdResourceName == "$pkg:id/entry"

    private fun whatsAppSend(root: AccessibilityNodeInfo): AccessibilityNodeInfo? {
        if (!isWhatsAppEntry) return null
        if (root.findAccessibilityNodeInfosByViewId("$pkg:id/entry").singleOrNull { it.isVisibleToUser } != node) return null
        return root.findAccessibilityNodeInfosByViewId("$pkg:id/send").singleOrNull {
            it.windowId == windowId && it.packageName?.toString() == pkg && it.isVisibleToUser && it.isEnabled && it.isClickable
        }
    }

    private fun currentText(): String? {
        if (node.isShowingHintText) return ""
        val text = node.text?.toString() ?: return null
        val selection = maxOf(node.textSelectionStart, node.textSelectionEnd)
        if (text.isBlank() || selection > 0) return text // the cheap checks first: labeledBy is a lookup in the other app
        val labels = listOfNotNull(node.hintText, node.contentDescription, runCatching { node.labeledBy?.text }.getOrNull())
        return if (isPlaceholder(text, selection, labels, pkg)) "" else text
    }

    private fun setSelection(start: Int, end: Int): Boolean {
        val args = Bundle().apply {
            putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_START_INT, start)
            putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_END_INT, end)
        }
        return node.performAction(AccessibilityNodeInfo.ACTION_SET_SELECTION, args)
    }

    /** False only when the field still holds exactly what it held before (the action did nothing). */
    private fun verify(before: String, expected: String): Boolean {
        node.refresh()
        // The speaker may actually have said the placeholder, e.g. “Message”.
        if (!node.isShowingHintText && node.text?.toString() == expected) return true
        val now = currentText() ?: return true // can't read it back: trust the action
        return now != before
    }

    private fun paste(insertion: String): Boolean {
        if (node.actionList.none { it.id == AccessibilityNodeInfo.ACTION_PASTE }) return false
        val cm = context.getSystemService(ClipboardManager::class.java) ?: return false
        val previous = runCatching { cm.primaryClip }.getOrNull()
        val clip = ClipData.newPlainText("Bento dictation", insertion).apply {
            // keep it out of clipboard history and the "copied" preview
            description.extras = PersistableBundle().apply { putBoolean(ClipDescription.EXTRA_IS_SENSITIVE, true) }
        }
        cm.setPrimaryClip(clip)
        val ok = node.performAction(AccessibilityAction.ACTION_PASTE.id)
        node.refresh()
        // put back what was there; when Android didn't let Bento read it, the dictation stays (clearing wouldn't bring it back)
        if (previous != null) android.os.Handler(android.os.Looper.getMainLooper()).postDelayed({ runCatching { cm.setPrimaryClip(previous) } }, 400)
        return ok
    }

    private fun log(m: String) = android.util.Log.i("BentoInsert", m)

    /** How a field answered a request for a cursor at the end of the text it shows. */
    enum class CursorAnswer { NotOffered, Took, Refused, NoAnswer }

    /** One insertion: the text before it (what Undo restores) and its selection, the text after it, the caret. */
    data class Edit(val before: String, val start: Int, val end: Int, val updated: String, val caret: Int)

    enum class SubmitKind(val label: String) { ENTER("Enter"), SEND("Send"), QUEUE("Queue"), STEER("Steer") }
    class SubmitAction(val kind: SubmitKind, val perform: () -> Boolean) {
        companion object {
            /** Re-read on tap. Never redirect an old button to a new action or try a second time. */
            fun offer(resolve: () -> SubmitAction?): SubmitAction? {
                val kind = resolve()?.kind ?: return null
                var used = false
                return SubmitAction(kind) {
                    if (used) false else {
                        used = true
                        resolve()?.takeIf { it.kind == kind }?.perform() == true
                    }
                }
            }
        }
    }

    companion object {
        private val WHATSAPP = setOf("com.whatsapp", "com.whatsapp.w4b")
        internal const val T3_CODE = "com.t3tools.t3code"
        internal fun isHiddenT3Control(pkg: String?, sameWindow: Boolean, visible: Boolean, editable: Boolean) =
            pkg == T3_CODE && sameWindow && !visible && !editable

        // Keep destructive actions (Restart) and menu choices out of the overlay.
        internal val T3_ACTIONS = listOf(SubmitKind.SEND, SubmitKind.QUEUE, SubmitKind.STEER)

        // Centre relative to the editor's bottom right. T3 uses 44 dp buttons (62 dp when large).
        internal fun isT3ButtonPosition(dx: Int, dy: Int, width: Int, height: Int, density: Float): Boolean =
            dx / density in -64f..360f && dy / density in -48f..64f &&
                width / density in 24f..80f && height / density in 24f..64f

        /** A refusal slower than this may be Android timing out on a busy app, not the field saying no. */
        const val PROMPT_ANSWER_MS = 1_000L

        /**
         * What a dictation does to a field. `read` is the field's text as Bento judged it ("" when
         * it reads as its placeholder), `shown` what the field reports. A field read as its
         * placeholder may hold text typed to match the hint after all, and replacing its text
         * would lose that, so it counts as empty only on evidence: it doesn't offer to set a
         * selection (TextView, Compose and Chromium offer that only over non-empty text), or it
         * promptly refuses a cursor at both the end of `shown` and one before it (nothing is
         * behind it). One it takes, or a slow answer, keeps `shown` as typed text: the old
         * "Message " prefix at worst, never lost text.
         */
        fun plan(dictated: String, read: String, shown: String, showingHint: Boolean, selStart: Int, selEnd: Int,
                 askCursorAfter: (String) -> CursorAnswer): Edit {
            val empty = setOf(CursorAnswer.NotOffered, CursorAnswer.Refused)
            val text = if (read.isEmpty() && shown.isNotEmpty() && !showingHint && askCursorAfter(shown) !in empty) shown else read
            var start = selStart
            var end = selEnd
            if (start !in 0..text.length || end !in 0..text.length) { start = text.length; end = text.length }
            if (start > end) start = end.also { end = start }
            val insertion = spaced(dictated, text.substring(0, start), text.substring(end))
            return Edit(text, start, end, text.substring(0, start) + insertion + text.substring(end), start + insertion.length)
        }

        /**
         * An empty field reporting its placeholder ("Message") as its text without saying
         * so (WhatsApp, some web and custom views): the text is the hint, the description or
         * the label's text, and the cursor sits at the start, where it is in an empty field.
         * Kept, it was inserted before every dictation and sent as text before the cursor.
         * `selection`: the far end of the selection (selected text is real). Typed text that
         * matches the hint with the cursor moved to its start reads the same: [plan] asks
         * the field before taking it as empty.
         */
        fun isPlaceholder(text: String, selection: Int, labels: List<CharSequence>, pkg: String? = null): Boolean {
            if (text.isBlank() || selection > 0) return false
            // Some WhatsApp versions expose just the painted prompt, with no separate hint or label.
            // This is only a candidate. plan() still checks for selectable, genuinely typed text.
            val shown = text.trim()
            if (pkg in WHATSAPP && shown.trim('\u200e', '\u200f').trim().equals("Message", ignoreCase = true)) return true
            return labels.any { it.toString().trim() == shown }
        }

        /**
         * A space before the text when it follows a word, and none after an opening
         * bracket or at a line start; a space after when a word follows directly.
         */
        fun spaced(text: String, before: String, after: String): String {
            var out = text
            val prev = before.lastOrNull()
            if (prev != null && !prev.isWhitespace() && prev !in "([{\"'“‘/@#" && out.firstOrNull()?.let { it.isLetterOrDigit() || it in "([{\"“" } == true) {
                out = " $out"
            }
            val next = after.firstOrNull()
            if (next != null && next.isLetterOrDigit() && out.lastOrNull()?.isWhitespace() == false) out = "$out "
            return out
        }
    }
}
