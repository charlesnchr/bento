package com.charles.bento.voice

import android.accessibilityservice.AccessibilityService
import android.content.pm.PackageManager
import android.graphics.Rect
import android.media.AudioManager
import android.os.SystemClock
import android.provider.Settings
import android.view.KeyEvent
import android.view.WindowManager
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo
import android.view.accessibility.AccessibilityWindowInfo
import com.charles.bento.graph
import com.charles.bento.settings.AppMic
import com.charles.bento.settings.Prefs
import kotlinx.coroutines.Job
import kotlinx.coroutines.MainScope
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.launch

/**
 * System-wide dictation without switching keyboards (like Wispr Flow and Whisperian on
 * Android): a mic appears over a keyboard or beside an editable field, holding
 * Volume Down talks into that field, and the text is inserted where the cursor is.
 *
 * Uses the selected editor for insertion and the cleanup model's context.
 */
class BentoAccessibilityService : AccessibilityService() {
    private val scope = MainScope()
    private lateinit var overlay: DictationOverlay
    private val _field = MutableStateFlow<FocusedField?>(null)
    /** The text field dictation would go into right now, with the keyboard's top edge. */
    val field: StateFlow<FocusedField?> = _field.asStateFlow()
    private val _keyboardTop = MutableStateFlow<Int?>(null)
    /** The top edge of the keyboard on screen, any keyboard over any field (null when none is up): the wake panel stays above it. */
    val keyboardTop: StateFlow<Int?> = _keyboardTop.asStateFlow()
    private var refreshJob: Job? = null
    private var settleJob: Job? = null
    private var doneDismissJob: Job? = null
    private var lastKeyboardTop: Int? = null
    private var holdJob: Job? = null
    private var holdStarted = false
    private var holdDownAt = 0L
    /** Apps where the bubble was swiped away (until another app's field is focused). */
    private var hiddenIn: String? = null
    /** Package of the field last dictated into, whether a keyboard was up, and when the Done banner appeared. */
    private var dictatedPkg: String? = null
    private var dictatedWithKeyboard = false
    private var doneShownAt = 0L
    private var donePkg: String? = null

    data class FocusedField(
        val node: AccessibilityNodeInfo,
        val pkg: String,
        val appLabel: String?,
        val hint: String?,
        val singleLine: Boolean,
        val keyboardTop: Int?,
        val screen: Rect,
        val keyboardBottom: Int? = null,
        val keyboardMic: Rect? = null,
        val fieldBounds: Rect? = null,
        val isAppComposer: Boolean = false,
    )

    override fun onServiceConnected() {
        instance = this
        val g = graph
        overlay = DictationOverlay(this, g.prefs, g.dictation, onHide = { hiddenIn = _field.value?.pkg; refreshSoon(0) })
        g.wake.accessibilityChanged()
        scope.launch {
            combine(g.prefs.appMic.flow, g.prefs.appMicOverrides.flow, g.prefs.bubbleEnabled.flow,
                g.prefs.bubblePlacement.flow, g.prefs.bubbleSize.flow) { _, _, _, _, _ -> Unit }
                .collect { refreshSoon(0) }
        }
        scope.launch {
            combine(_field, g.prefs.bubbleEnabled.flow, g.prefs.bubblePlacement.flow, g.dictation.state) { f, enabled, placement, state ->
                val mode = when {
                    f?.isAppComposer == true -> if (f.keyboardMic == null) Prefs.PLACEMENT_FLOATING else Prefs.PLACEMENT_KEYBOARD_MIC
                    !enabled -> Prefs.PLACEMENT_OFF
                    else -> placement
                }
                val showFor = when {
                    mode == Prefs.PLACEMENT_OFF -> null
                    mode == Prefs.PLACEMENT_FLOATING && f?.isAppComposer != true && f?.pkg == hiddenIn -> null
                    mode == Prefs.PLACEMENT_KEYBOARD_MIC && f?.keyboardMic == null -> null
                    else -> f
                }
                Triple(showFor, Pair(f, mode), state)
            }.collect { (showFor, fieldAndMode, state) ->
                if (state is DictationState.Done && g.dictation.intoOtherApp) {
                    if (doneShownAt == 0L) {
                        doneShownAt = SystemClock.uptimeMillis()
                        donePkg = dictatedPkg ?: fieldAndMode.first?.pkg
                    }
                } else {
                    doneShownAt = 0L
                    donePkg = null
                    doneDismissJob?.cancel()
                    doneDismissJob = null
                }
                overlay.update(showFor, fieldAndMode.first, state, fieldAndMode.second)
            }
        }
    }

    /** The last editable node a focus or caret event came from (some apps put input focus on a wrapper). */
    private var lastEditable: AccessibilityNodeInfo? = null

    override fun onAccessibilityEvent(event: AccessibilityEvent) {
        if (event.eventType == AccessibilityEvent.TYPE_VIEW_FOCUSED || event.eventType == AccessibilityEvent.TYPE_VIEW_TEXT_SELECTION_CHANGED) {
            event.source?.takeIf { it.isEditable }?.let { lastEditable = it }
        }
        if (event.eventType == AccessibilityEvent.TYPE_VIEW_CLICKED &&
            graph.dictation.intoOtherApp && graph.dictation.state.value is DictationState.Done
        ) {
            val evPkg = event.packageName?.toString()
            if (evPkg != null && evPkg != packageName) {
                graph.dictation.dismiss()
            }
        }
        when (event.eventType) {
            AccessibilityEvent.TYPE_VIEW_FOCUSED, AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED,
            AccessibilityEvent.TYPE_WINDOWS_CHANGED, AccessibilityEvent.TYPE_VIEW_TEXT_SELECTION_CHANGED -> refreshSoon(60)
            AccessibilityEvent.TYPE_VIEW_CLICKED -> refreshSoon(if (event.packageName?.toString() != _field.value?.pkg) 110 else 60)
            AccessibilityEvent.TYPE_WINDOW_CONTENT_CHANGED -> {
                if (lastKeyboardTop == null && wantAppComposerMic() &&
                    event.packageName?.toString() != packageName &&
                    refreshJob?.isActive != true
                ) {
                    refreshSoon(160)
                }
            }
        }
    }

    private fun refreshSoon(delayMs: Long) {
        refreshJob?.cancel()
        refreshJob = scope.launch {
            delay(delayMs)
            val prevTop = lastKeyboardTop
            val f = currentField()
            _field.value = f
            val kbTop = f?.keyboardTop ?: effectiveImeTop()
            _keyboardTop.value = kbTop
            lastKeyboardTop = kbTop
            dismissDoneIfMovedOn(f, kbTop)
            // When the keyboard just slid up or moved, re-sample once its slide-in animation settles so the docked mic lands pixel-exact.
            if (kbTop != null && kbTop != prevTop) {
                settleJob?.cancel()
                settleJob = scope.launch {
                    delay(260)
                    val settled = currentField()
                    _field.value = settled
                    val settledTop = settled?.keyboardTop ?: effectiveImeTop()
                    _keyboardTop.value = settledTop
                    lastKeyboardTop = settledTop
                    dismissDoneIfMovedOn(settled, settledTop)
                }
            } else if (kbTop == null) {
                settleJob?.cancel()
            }
        }
    }

    private fun dismissDoneIfMovedOn(f: FocusedField?, kbTop: Int?) {
        val dictation = graph.dictation
        if (!dictation.intoOtherApp || dictation.state.value !is DictationState.Done) return
        val activePkg = f?.pkg ?: activeAppPackage()
        val switchedApp = activePkg != null && donePkg != null && activePkg != donePkg
        if (switchedApp) {
            dictation.dismiss()
            return
        }
        val stillPresent = if (dictatedWithKeyboard) kbTop != null else f != null
        if (stillPresent) {
            doneDismissJob?.cancel()
            doneDismissJob = null
            return
        }
        val elapsed = if (doneShownAt > 0L) SystemClock.uptimeMillis() - doneShownAt else DONE_DISMISS_GRACE_MS
        if (elapsed >= DONE_DISMISS_GRACE_MS) {
            dictation.dismiss()
        } else {
            val remaining = DONE_DISMISS_GRACE_MS - elapsed
            doneDismissJob?.cancel()
            doneDismissJob = scope.launch {
                delay(remaining)
                val nowField = currentField()
                val nowKbTop = nowField?.keyboardTop ?: effectiveImeTop()
                dismissDoneIfMovedOn(nowField, nowKbTop)
            }
        }
    }

    private fun activeAppPackage(): String? =
        windows.firstOrNull { it.type == AccessibilityWindowInfo.TYPE_APPLICATION && it.isActive }
            ?.let { runCatching { it.root?.packageName?.toString() }.getOrNull() }

    private fun imeWindowAndBounds(): Pair<AccessibilityWindowInfo, Rect>? {
        for (w in windows) {
            if (w.type != AccessibilityWindowInfo.TYPE_INPUT_METHOD) continue
            val r = Rect().also(w::getBoundsInScreen)
            if (!r.isEmpty) return w to r
        }
        return null
    }

    private fun looksInflatedKeyboard(keyboard: Rect, density: Float): Boolean {
        val displayH = runCatching { getSystemService(WindowManager::class.java).currentWindowMetrics.bounds.height() }.getOrNull()
            ?: resources.displayMetrics.heightPixels
        return keyboard.top <= (48f * density).toInt() && keyboard.height() > (displayH * 0.65f).toInt()
    }

    private fun effectiveImeTop(): Int? {
        val (ime, raw) = imeWindowAndBounds() ?: return null
        val density = resources.displayMetrics.density
        return if (looksInflatedKeyboard(raw, density)) {
            KeyboardMicFinder.inspectWindow(ime, raw, density, findMic = false).keyboard.top
        } else {
            raw.top
        }
    }

    private fun wantAppComposerMic(): Boolean =
        graph.prefs.appMic.value != AppMic.OFF || graph.prefs.appMicOverrides.value.values.any { it != AppMic.OFF }

    private fun currentField(): FocusedField? {
        val imeAndBounds = imeWindowAndBounds()
        if (imeAndBounds == null) {
            return if (wantAppComposerMic()) currentAppComposerField() else null
        }
        if (usingBentoKeyboard()) return null // the Bento keyboard has its own mic
        val focus = findFocus(AccessibilityNodeInfo.FOCUS_INPUT)
        val node = focus?.takeIf { it.isEditable } ?: focus?.let(::focusedEditableIn)
            ?: lastEditable?.takeIf { it.refresh() && it.isFocused && it.isEditable }
            ?: searchFocusedEditable()
        if (node == null) { trace("no focused text field"); return null }
        if (!node.isEditable || node.isPassword || !isDictatableInputType(node.inputType)) { trace("not a dictatable field (${node.className} editable=${node.isEditable} type=${node.inputType} pkg=${node.packageName} focused=${node.isFocused})"); return null }
        val pkg = node.packageName?.toString() ?: return null
        if (pkg == packageName) return null // Bento's own editors have their own mic
        if (hiddenIn != null && hiddenIn != pkg) hiddenIn = null
        val (ime, rawKeyboard) = imeAndBounds
        val density = resources.displayMetrics.density
        val wantMic = graph.prefs.bubbleEnabled.value && graph.prefs.bubblePlacement.value == Prefs.PLACEMENT_KEYBOARD_MIC
        val inspection = if (wantMic || looksInflatedKeyboard(rawKeyboard, density)) {
            KeyboardMicFinder.inspectWindow(ime, rawKeyboard, density, findMic = wantMic)
        } else {
            KeyboardMicFinder.WindowInspection(rawKeyboard, null)
        }
        val keyboard = inspection.keyboard
        val screen = Rect().also { r ->
            val appWin = runCatching { node.window }.getOrNull()
                ?: windows.firstOrNull { it.type == AccessibilityWindowInfo.TYPE_APPLICATION && it.isActive }
                ?: windows.firstOrNull { it.isActive }
            appWin?.getBoundsInScreen(r)
        }
        val fieldBounds = Rect().also(node::getBoundsInScreen).takeUnless { it.isEmpty }
        return FocusedField(node, pkg, appLabel(pkg), node.hintText?.toString(), node.isMultiLine.not(), keyboard.top, screen, keyboard.bottom, inspection.mic, fieldBounds)
    }

    /** Finds a visible editor in the active app while the keyboard is closed. */
    private fun currentAppComposerField(): FocusedField? {
        val appWin = windows.firstOrNull { it.type == AccessibilityWindowInfo.TYPE_APPLICATION && it.isActive }
            ?: return null
        val rootPkg = runCatching { appWin.root?.packageName?.toString() }.getOrNull() ?: return null
        if (rootPkg == packageName || rootPkg in COMPOSER_EXCLUDED_PACKAGES) return null
        val mode = graph.prefs.micFor(rootPkg)
        if (mode == AppMic.OFF) return null
        val winBounds = Rect().also(appWin::getBoundsInScreen)
        if (winBounds.isEmpty) return null
        val density = resources.displayMetrics.density
        val match = AppComposerFinder.findInWindow(appWin, winBounds, density, mode) ?: return null
        if (match.field.packageName?.toString()?.let { it != rootPkg } == true) return null
        val pkg = rootPkg
        if (hiddenIn != null && hiddenIn != pkg) hiddenIn = null
        return FocusedField(
            node = match.field,
            pkg = pkg,
            appLabel = appLabel(pkg),
            hint = match.field.hintText?.toString(),
            singleLine = match.field.isMultiLine.not(),
            keyboardTop = null,
            screen = winBounds,
            keyboardBottom = null,
            keyboardMic = match.mic,
            fieldBounds = match.fieldBounds,
            isAppComposer = true,
        )
    }

    /** The focused editable node anywhere in the apps' windows (bounded walk). */
    private fun searchFocusedEditable(): AccessibilityNodeInfo? {
        val roots = windows.filter { it.type == AccessibilityWindowInfo.TYPE_APPLICATION }.mapNotNull { it.root }
        for (root in roots) {
            val queue = ArrayDeque<AccessibilityNodeInfo>().apply { add(root) }
            var seen = 0
            while (queue.isNotEmpty() && seen < 1_500) {
                val n = queue.removeFirst()
                seen++
                if (n.isEditable && n.isFocused) return n
                for (i in 0 until n.childCount) n.getChild(i)?.let(queue::addLast)
            }
        }
        return null
    }

    /** A focused editable node inside `root` (a few levels down). */
    private fun focusedEditableIn(root: AccessibilityNodeInfo, depth: Int = 0): AccessibilityNodeInfo? {
        if (depth > 4) return null
        for (i in 0 until root.childCount) {
            val c = root.getChild(i) ?: continue
            if (c.isEditable && c.isFocused) return c
            focusedEditableIn(c, depth + 1)?.let { return it }
        }
        return null
    }

    private fun trace(message: String) = android.util.Log.d("BentoA11y", message)

    fun usingBentoKeyboard(): Boolean =
        Settings.Secure.getString(contentResolver, Settings.Secure.DEFAULT_INPUT_METHOD)?.startsWith("$packageName/") == true

    private fun appLabel(pkg: String): String? = runCatching {
        packageManager.getApplicationLabel(packageManager.getApplicationInfo(pkg, PackageManager.GET_META_DATA)).toString()
    }.getOrNull()

    /** Starts a dictation into the focused field (bubble tap, held key). */
    fun dictateIntoField(handsFree: Boolean): Boolean {
        val shown = _field.value
        val f = if (shown?.isAppComposer == true) {
            // A tap may race an app switch or focus change during the event debounce.
            currentField()?.takeIf { it.pkg == shown.pkg && it.node == shown.node } ?: return false
        } else shown ?: currentField() ?: return false
        dictatedPkg = f.pkg
        dictatedWithKeyboard = f.keyboardTop != null
        val inserter = TextInserter(this, f.node)
        val ctx = FieldContext(appPackage = f.pkg, appLabel = f.appLabel, hint = f.hint,
                               textBefore = inserter.textBeforeCursor(), singleLine = f.singleLine)
        return graph.dictation.start(DictationTarget.Field(inserter, ctx), handsFree)
    }

    // MARK: Hold-to-talk on a hardware key

    override fun onKeyEvent(event: KeyEvent): Boolean {
        val prefs = graph.prefs
        val learning = keyLearner
        if (learning != null && event.action == KeyEvent.ACTION_DOWN) {
            keyLearner = null
            learning(event.keyCode)
            return true
        }
        if (!prefs.volumeHold.value || event.keyCode != prefs.holdKey.value) return false
        val dictation = graph.dictation
        val active = dictation.state.value is DictationState.Listening
        // Only over a text field (or to stop a dictation): elsewhere the key does what it always does.
        if (_field.value == null && !active && !holdStarted) return false
        when (event.action) {
            KeyEvent.ACTION_DOWN -> {
                if (event.repeatCount > 0) return true
                if (active && !holdStarted) { dictation.stop(); return true } // a press ends a tap-started dictation
                holdDownAt = SystemClock.uptimeMillis()
                holdStarted = false
                holdJob?.cancel()
                holdJob = scope.launch {
                    delay(prefs.holdMillis.value.toLong())
                    holdStarted = dictateIntoField(handsFree = false)
                    if (holdStarted) overlay.hapticStart()
                }
                return true
            }
            KeyEvent.ACTION_UP -> {
                holdJob?.cancel()
                if (holdStarted) {
                    holdStarted = false
                    dictation.stop()
                } else if (SystemClock.uptimeMillis() - holdDownAt < prefs.holdMillis.value) {
                    // A short press: the volume change the user expected.
                    val am = getSystemService(AudioManager::class.java)
                    val dir = if (event.keyCode == KeyEvent.KEYCODE_VOLUME_UP) AudioManager.ADJUST_RAISE else AudioManager.ADJUST_LOWER
                    if (event.keyCode == KeyEvent.KEYCODE_VOLUME_UP || event.keyCode == KeyEvent.KEYCODE_VOLUME_DOWN) {
                        am.adjustSuggestedStreamVolume(dir, AudioManager.USE_DEFAULT_STREAM_TYPE, AudioManager.FLAG_SHOW_UI)
                    }
                }
                return true
            }
        }
        return false
    }

    /** Debug builds feed hardware-like key events here (see DebugKeyReceiver). */
    fun debugKey(event: KeyEvent) = onKeyEvent(event)

    override fun onInterrupt() {}

    override fun onDestroy() {
        instance = null
        // the wake word's panel may have been one of this service's overlays
        graph.wake.accessibilityChanged()
        if (::overlay.isInitialized) overlay.destroy()
        scope.cancel()
        super.onDestroy()
    }

    companion object {
        private const val DONE_DISMISS_GRACE_MS = 250L

        private val COMPOSER_EXCLUDED_PACKAGES = setOf(
            "com.android.systemui",
            "com.android.launcher",
            "com.android.launcher3",
            "com.google.android.apps.nexuslauncher",
            "com.coloros.assistantscreen",
        )

        @Volatile var instance: BentoAccessibilityService? = null
            private set

        /** Settings → "Use another key": the next key pressed anywhere becomes the hold key. */
        @Volatile var keyLearner: ((Int) -> Unit)? = null

        val isRunning: Boolean get() = instance != null
    }
}
