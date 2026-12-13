package com.charles.bento.keyboard

import android.inputmethodservice.InputMethodService
import android.os.Handler
import android.os.Looper
import android.text.InputType
import android.view.KeyEvent
import android.view.View
import android.view.inputmethod.EditorInfo
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.platform.ComposeView
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.charles.bento.graph
import com.charles.bento.ui.ComposeWindowOwner
import com.charles.bento.ui.settings.Setup
import com.charles.bento.ui.theme.BentoTheme
import com.charles.bento.voice.DictationState
import com.charles.bento.voice.DictationTarget
import com.charles.bento.voice.FieldContext
import com.charles.bento.voice.TextInserter

/**
 * The Bento keyboard: voice first (a big mic, the live transcript, punctuation, ⌫, ⏎),
 * with a compact QWERTY for quick fixes and one tap back to the previous keyboard.
 * By default, switching to Bento starts listening immediately and returns to the previous
 * keyboard once text is inserted or cancelled, so dictating from Gboard takes a single switch.
 */
class BentoKeyboardService : InputMethodService() {
    private val owner = ComposeWindowOwner()
    private val mainHandler = Handler(Looper.getMainLooper())
    private var returnRunnable: Runnable? = null
    private var editor by mutableStateOf<EditorInfo?>(null)
    /** Set when the user stays on Bento to type or voice-edit, so auto-return won't yank them back. */
    private var stayedManually = false
    /** Prevents an auto-start loop when Bento is the only keyboard and switchToPreviousInputMethod fails. */
    private var suppressAutoStart = false

    override fun onCreateInputView(): View {
        window.window?.decorView?.let(owner::attach)
        return ComposeView(this).apply {
            owner.attach(this)
            setContent {
                val theme by graph.prefs.theme.flow.collectAsStateWithLifecycle()
                val state by graph.dictation.state.collectAsStateWithLifecycle()
                BentoTheme(theme) {
                    KeyboardUi(
                        state = state,
                        editor = editor,
                        modeName = graph.voiceModes().firstOrNull { it.first == graph.prefs.activeMode.value }?.second,
                        hasModes = graph.voiceModes().isNotEmpty(),
                        actions = actions,
                    )
                }
            }
        }
    }

    override fun onStartInputView(info: EditorInfo, restarting: Boolean) {
        super.onStartInputView(info, restarting)
        cancelPendingReturn()
        editor = info
        owner.resume()
        if (!restarting) stayedManually = false
        val g = graph
        if (KeyboardAutoFlow.shouldAutoStart(
                restarting = restarting,
                inputType = info.inputType,
                autoStartEnabled = g.prefs.keyboardAutoStart.value,
                suppressed = suppressAutoStart,
                dictationBusy = g.dictation.isBusy,
                hasMicPermission = Setup.hasMic(this),
                pipelineAvailable = g.voicePipeline.unavailableReason() == null,
            )
        ) {
            g.dictation.start(target(), handsFree = true)
        }
    }

    override fun onFinishInputView(finishingInput: Boolean) {
        cancelPendingReturn()
        // leaving the field ends a dictation into it (the text still lands if it can)
        if (graph.dictation.state.value is DictationState.Listening) graph.dictation.stop()
        if (finishingInput) suppressAutoStart = false
        owner.pause()
        super.onFinishInputView(finishingInput)
    }

    override fun onDestroy() {
        cancelPendingReturn()
        owner.destroy()
        super.onDestroy()
    }

    private fun cancelPendingReturn() {
        returnRunnable?.let(mainHandler::removeCallbacks)
        returnRunnable = null
    }

    private fun scheduleAutoReturn() {
        cancelPendingReturn()
        val r = Runnable {
            returnRunnable = null
            returnToPreviousKeyboard()
        }
        returnRunnable = r
        mainHandler.postDelayed(r, AUTO_RETURN_DELAY_MS)
    }

    private fun returnToPreviousKeyboard() {
        if (!isInputViewShown) return
        val switched = runCatching { switchToPreviousInputMethod() }.getOrDefault(false)
        if (!switched) suppressAutoStart = true
    }

    override fun onEvaluateFullscreenMode() = false

    /** Shown even with a hardware keyboard attached: the mic is the point. */
    override fun onEvaluateInputViewShown(): Boolean {
        super.onEvaluateInputViewShown()
        return true
    }

    private val actions = object : KeyboardActions {
        override fun mic(handsFree: Boolean) {
            cancelPendingReturn()
            val d = graph.dictation
            when (d.state.value) {
                is DictationState.Listening -> d.stop()
                is DictationState.Processing -> {}
                else -> d.start(target(), handsFree)
            }
        }

        override fun micRelease() {
            if ((graph.dictation.state.value as? DictationState.Listening)?.handsFree == false) graph.dictation.stop()
        }

        override fun cancel() {
            cancelPendingReturn()
            graph.dictation.cancel()
            if (KeyboardAutoFlow.shouldAutoReturn(graph.prefs.keyboardAutoReturn.value, stayedManually, isInputViewShown)) {
                returnToPreviousKeyboard()
            }
        }

        override fun edit() {
            stayedManually = true
            cancelPendingReturn()
            graph.dictation.startEdit()
        }

        override fun stay() {
            stayedManually = true
            cancelPendingReturn()
        }

        override fun cycleMode() = graph.dictation.cycleMode()

        override fun type(text: String) {
            cancelPendingReturn()
            val ic = currentInputConnection ?: return
            ic.commitText(text, 1)
        }

        override fun punctuation(p: String) {
            cancelPendingReturn()
            val ic = currentInputConnection ?: return
            // "word ," → "word,": no space before closing punctuation
            val before = ic.getTextBeforeCursor(1, 0)?.toString().orEmpty()
            if (p in CLOSING && before == " ") ic.deleteSurroundingText(1, 0)
            ic.commitText(if (p in CLOSING) "$p " else p, 1)
        }

        override fun backspace(word: Boolean) {
            cancelPendingReturn()
            val ic = currentInputConnection ?: return
            val selected = ic.getSelectedText(0)
            if (!selected.isNullOrEmpty()) { ic.commitText("", 1); return }
            if (word) {
                val before = ic.getTextBeforeCursor(64, 0)?.toString().orEmpty()
                val trimmed = before.trimEnd()
                val cut = before.length - (trimmed.lastIndexOfAny(charArrayOf(' ', '\n')) + 1)
                ic.deleteSurroundingText(maxOf(1, cut), 0)
            } else {
                sendDownUpKeyEvents(KeyEvent.KEYCODE_DEL)
            }
        }

        override fun enter() {
            val info = editor
            val action = info?.imeOptions?.and(EditorInfo.IME_MASK_ACTION) ?: EditorInfo.IME_ACTION_NONE
            val noEnterAction = info?.imeOptions?.and(EditorInfo.IME_FLAG_NO_ENTER_ACTION) != 0
            val multiLine = info?.inputType?.and(InputType.TYPE_TEXT_FLAG_MULTI_LINE) != 0
            if (!multiLine && !noEnterAction && action != EditorInfo.IME_ACTION_NONE && action != EditorInfo.IME_ACTION_UNSPECIFIED) {
                currentInputConnection?.performEditorAction(action)
            } else {
                sendDownUpKeyEvents(KeyEvent.KEYCODE_ENTER)
            }
        }

        override fun switchKeyboard() {
            if (!switchToPreviousInputMethod()) {
                getSystemService(android.view.inputmethod.InputMethodManager::class.java).showInputMethodPicker()
            }
        }

        override fun pickKeyboard() {
            getSystemService(android.view.inputmethod.InputMethodManager::class.java).showInputMethodPicker()
        }
    }

    private fun target(): DictationTarget.Keyboard {
        val info = editor
        val ic = currentInputConnection
        val ctx = FieldContext(
            appPackage = info?.packageName,
            appLabel = info?.packageName?.let { pkg ->
                runCatching { packageManager.getApplicationLabel(packageManager.getApplicationInfo(pkg, 0)).toString() }.getOrNull()
            },
            hint = info?.hintText?.toString(),
            textBefore = ic?.getTextBeforeCursor(400, 0)?.toString(),
            singleLine = info?.inputType?.and(InputType.TYPE_TEXT_FLAG_MULTI_LINE) == 0,
        )
        val field = info?.let { it.packageName to it.fieldId }
        return DictationTarget.Keyboard(
            commit = { text ->
                val c = currentInputConnection
                if (c == null || editor?.let { it.packageName to it.fieldId } != field) {
                    // another field has the keyboard now (or none): don't type there, keep the text
                    getSystemService(android.content.ClipboardManager::class.java)
                        ?.setPrimaryClip(android.content.ClipData.newPlainText("Bento dictation", text))
                    android.widget.Toast.makeText(this, "Dictation copied to the clipboard", android.widget.Toast.LENGTH_SHORT).show()
                } else {
                    val before = c.getTextBeforeCursor(64, 0)?.toString().orEmpty()
                    val after = c.getTextAfterCursor(1, 0)?.toString().orEmpty()
                    c.commitText(TextInserter.spaced(text, before, after), 1)
                    if (KeyboardAutoFlow.shouldAutoReturn(graph.prefs.keyboardAutoReturn.value, stayedManually, isInputViewShown)) {
                        scheduleAutoReturn()
                    }
                }
            },
            replaceLast = { old, new ->
                val c = currentInputConnection
                val before = c?.getTextBeforeCursor(old.length + 2, 0)?.toString().orEmpty()
                val at = before.lastIndexOf(old)
                if (c == null || at < 0) false else {
                    c.beginBatchEdit()
                    c.deleteSurroundingText(before.length - at, 0)
                    c.commitText(new + before.substring(at + old.length), 1)
                    c.endBatchEdit()
                    true
                }
            },
            context = ctx,
        )
    }

    companion object {
        private const val CLOSING = ",.?!:;"
        private const val AUTO_RETURN_DELAY_MS = 120L
    }
}

interface KeyboardActions {
    fun mic(handsFree: Boolean)
    fun micRelease()
    fun cancel()
    fun edit()
    fun stay()
    fun cycleMode()
    fun type(text: String)
    fun punctuation(p: String)
    fun backspace(word: Boolean)
    fun enter()
    fun switchKeyboard()
    fun pickKeyboard()
}
