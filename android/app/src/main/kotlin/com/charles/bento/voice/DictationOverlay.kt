package com.charles.bento.voice

import android.content.Context
import android.graphics.PixelFormat
import android.graphics.Rect
import android.os.Build
import android.view.Gravity
import android.view.HapticFeedbackConstants
import android.view.WindowInsets
import android.view.WindowManager
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.Orientation
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.draggable
import androidx.compose.foundation.gestures.rememberDraggableState
import androidx.compose.foundation.gestures.waitForUpOrCancellation
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.Check
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.Edit
import androidx.compose.material.icons.rounded.ErrorOutline
import androidx.compose.material.icons.rounded.Mic
import androidx.compose.material.icons.rounded.Refresh
import androidx.compose.material.icons.automirrored.rounded.Undo
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.scale
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.input.pointer.positionChange
import androidx.compose.ui.platform.ComposeView
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.onClick
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import com.charles.bento.settings.AppMic
import com.charles.bento.settings.Prefs
import com.charles.bento.ui.ComposeWindowOwner
import com.charles.bento.ui.LiveTranscript
import com.charles.bento.ui.linesHeight
import com.charles.bento.ui.settings.SettingsRow
import com.charles.bento.ui.settings.StyleChoices
import com.charles.bento.ui.theme.BentoTheme
import kotlinx.coroutines.delay
import kotlin.math.abs
import kotlin.math.roundToInt

/**
 * The controls expand from the mic that started dictation. The live transcript stays near
 * the field and also carries the controls when there is no mic to anchor them to.
 * These accessibility overlays need no "draw over other apps" permission.
 */
class DictationOverlay(
    private val context: Context,
    private val prefs: Prefs,
    private val dictation: DictationController,
    private val onHide: () -> Unit,
) {
    private val wm = context.getSystemService(WindowManager::class.java)
    private val density: Float get() = context.resources.displayMetrics.density
    private var bubble: Window? = null
    private var bubbleDocked = false
    private var bubbleSplit = false
    private var outline: Window? = null
    private var menu: Window? = null
    private var draggingBubble = false
    private var pill: Window? = null
    private var anchor: MicAnchor? = null
    private var controls: Window? = null
    private var controlLayout by mutableStateOf<ControlLayout?>(null)
    private var field: BentoAccessibilityService.FocusedField? = null
    private var lastBubbleFor: BentoAccessibilityService.FocusedField? = null
    private var lastPlacement: String = Prefs.PLACEMENT_FLOATING
    private var pillState by mutableStateOf<DictationState>(DictationState.Idle)
    private var recoveryField by mutableStateOf<BentoAccessibilityService.FocusedField?>(null)

    private inner class Window(val view: ComposeView, val params: WindowManager.LayoutParams, val owner: ComposeWindowOwner)

    /** `showBubbleFor`: the field to show the mic button for (null hides it); `state`: the dictation. */
    fun update(
        showBubbleFor: BentoAccessibilityService.FocusedField?,
        current: BentoAccessibilityService.FocusedField?,
        state: DictationState,
        placement: String = Prefs.PLACEMENT_FLOATING,
    ) {
        if (showBubbleFor?.pkg != field?.pkg || showBubbleFor?.isAppComposer != true || state !is DictationState.Idle) {
            hideMenu()
        }
        val recovering = state is DictationState.Failed && state.pendingInsert != null
        val inserter = dictation.fieldInserter.takeUnless { state is DictationState.Idle || state is DictationState.Failed && !recovering }
        val side = inserter?.split?.side
        recoveryField = if (recovering) current?.recoveryField(side) else null
        val selected = when {
            recovering -> recoveryField
            side != null -> current?.forTarget(inserter)
            else -> current
        }
        if (inserter == null) {
            anchor = null
        } else if (anchor == null && bubble != null) {
            anchor = micAnchor(side)
        }
        field = current
        lastBubbleFor = showBubbleFor
        lastPlacement = placement
        pillState = state
        syncOutline(if (side != null || recovering) selected?.fieldBounds else null)
        if (recovering && recoveryField == null) hideControls() else syncControls(state)
        val showResultAtMic = state is DictationState.Done && controls != null
        if (state !is DictationState.Idle && dictation.intoOtherApp && !showResultAtMic) {
            showPill(selected, state)
        } else hidePill()
        syncBubble(showBubbleFor, state, placement)
    }

    private fun syncBubble(
        showBubbleFor: BentoAccessibilityService.FocusedField?,
        state: DictationState,
        placement: String,
    ) {
        val busy = state is DictationState.Listening || state is DictationState.Processing
        // Keep the touch target attached until a push-to-talk gesture receives its up event.
        if (holdingMic && state is DictationState.Listening) return
        if (showBubbleFor == null || busy || controls != null) {
            hideBubble()
            return
        }
        val idle = state is DictationState.Idle
        if (placement == Prefs.PLACEMENT_KEYBOARD_MIC && showBubbleFor.keyboardMic != null) {
            // Keep the host mic masked during Done/Failed unless the pill sits over it, so back-to-back dictation works immediately.
            if (!idle && pillOverlaps(showBubbleFor.keyboardMic)) {
                hideBubble()
            } else {
                showDockedMic(showBubbleFor.keyboardMic, showBubbleFor.isAppComposer)
            }
        } else if (placement == Prefs.PLACEMENT_FLOATING && idle) {
            showBubble(showBubbleFor)
        } else {
            hideBubble()
        }
    }

    private fun pillOverlaps(rect: Rect): Boolean {
        val p = pill ?: return false
        val pw = p.view.width.takeIf { it > 0 } ?: p.params.width.takeIf { it > 0 } ?: return false
        val ph = p.view.height.takeIf { it > 0 } ?: px(76)
        val pad = px(4)
        return rectsOverlap(
            p.params.x - pad, p.params.y - pad, p.params.x + pw + pad, p.params.y + ph + pad,
            rect.left, rect.top, rect.right, rect.bottom,
        )
    }

    fun hapticStart() {
        if (prefs.haptics.value) (pill?.view ?: bubble?.view)?.performHapticFeedback(HapticFeedbackConstants.CONFIRM)
    }

    fun destroy() {
        hideMenu()
        lastBubbleFor = null
        hideControls()
        syncOutline(null)
        hideBubble()
        hidePill()
    }

    private fun px(dp: Int) = (dp * density).roundToInt()

    private fun baseParams(gravity: Int) = WindowManager.LayoutParams(
        WindowManager.LayoutParams.WRAP_CONTENT,
        WindowManager.LayoutParams.WRAP_CONTENT,
        WindowManager.LayoutParams.TYPE_ACCESSIBILITY_OVERLAY,
        WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN or
            WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL,
        PixelFormat.TRANSLUCENT,
    ).apply { this.gravity = gravity }

    private fun window(params: WindowManager.LayoutParams, content: @Composable () -> Unit): Window {
        val owner = ComposeWindowOwner()
        val view = ComposeView(context).apply {
            owner.attach(this)
            setContent { BentoTheme(prefs.theme.value) { content() } }
        }
        owner.resume()
        wm.addView(view, params)
        return Window(view, params, owner)
    }

    private fun remove(w: Window?) {
        w ?: return
        runCatching { wm.removeView(w.view) }
        w.owner.destroy()
    }

    // MARK: Bubble

    private fun hideMenu() {
        remove(menu)
        menu = null
    }

    private var holdingMic = false

    private fun startHold() {
        if (field?.isAppComposer == true) {
            configureApp()
        } else {
            holdingMic = dictation.startFromBubble(handsFree = false)
            if (holdingMic) hapticStart()
        }
    }

    private fun endHold() {
        if (holdingMic) {
            holdingMic = false
            dictation.stop()
        }
    }

    private fun configureApp() {
        val f = field?.takeIf { it.isAppComposer } ?: return
        hideMenu()
        if (prefs.haptics.value) bubble?.view?.performHapticFeedback(HapticFeedbackConstants.LONG_PRESS)
        val params = baseParams(Gravity.CENTER).apply {
            width = minOf(px(324), f.screen.width())
        }
        menu = window(params) {
            Surface(shape = RoundedCornerShape(22.dp), tonalElevation = 8.dp) {
                Column(Modifier.verticalScroll(rememberScrollState()).padding(16.dp)) {
                    Text(f.appLabel ?: f.pkg, style = MaterialTheme.typography.titleMedium, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    Text("Output style", Modifier.padding(top = 12.dp), style = MaterialTheme.typography.labelLarge, color = MaterialTheme.colorScheme.primary)
                    StyleChoices(prefs.dictationStyle.value, prefs.styleOverrides.value[f.pkg], allowDefault = true) {
                        prefs.setStyleFor(f.pkg, it)
                        hideMenu()
                    }
                    Text("Mic with keyboard closed", Modifier.padding(top = 8.dp), style = MaterialTheme.typography.labelLarge, color = MaterialTheme.colorScheme.primary)
                    val selected = prefs.appMicOverrides.value[f.pkg]
                    (listOf(null) + AppMic.entries).forEach { mode ->
                        SettingsRow(mode?.label ?: "Use default (${prefs.appMic.value.label})", iconColumn = false, onClick = {
                            prefs.setMicFor(f.pkg, mode)
                            hideMenu()
                        }) {
                            if (selected == mode) Icon(Icons.Rounded.Check, "Selected", tint = MaterialTheme.colorScheme.primary)
                        }
                    }
                    TextButton(onClick = ::hideMenu, modifier = Modifier.align(Alignment.End)) { Text("Cancel") }
                }
            }
        }
    }

    private fun bubblePosition(f: BentoAccessibilityService.FocusedField, width: Int, height: Int): Pair<Int, Int> {
        val left = f.screen.left
        val top = f.screen.top
        val w = f.screen.width().takeIf { it > 0 } ?: context.resources.displayMetrics.widthPixels
        val h = f.screen.height().takeIf { it > 0 } ?: context.resources.displayMetrics.heightPixels
        val minY = top + px(24)
        val maxY = ((f.keyboardTop ?: (top + h - px(32))) - height - px(10)).coerceAtLeast(minY)
        val maxX = (left + w - width).coerceAtLeast(left)
        if (f.isAppComposer) {
            val saved = prefs.getString("voice.position.${f.pkg}")?.split(',')
            val fx = saved?.getOrNull(0)?.toFloatOrNull()
            val fy = saved?.getOrNull(1)?.toFloatOrNull()
            // Keep the saved mic on its edge. A right-hand pair grows towards the left.
            val x = fx?.let { left + (it * w).roundToInt() - (if (it > 0.5f) width - height else 0) } ?: (maxX - px(10))
            val y = fy?.let { top + (it * h).roundToInt() } ?: (top + (h * 0.62f).roundToInt())
            return x.coerceIn(left, maxX) to y.coerceIn(minY, maxY)
        }
        val fx = prefs.bubbleX.value
        val fy = prefs.bubbleY.value
        val x = if (fx < 0) maxX - px(10) else left + (fx * w).roundToInt()
        val y = if (fy < 0) maxY else top + (fy * h).roundToInt()
        return x.coerceIn(left, maxX) to y.coerceIn(minY, maxY)
    }

    private fun showDockedMic(mic: Rect, isAppComposer: Boolean = false) {
        val minTouch = if (isAppComposer) px(36) else 1
        val w = mic.width().coerceAtLeast(minTouch)
        val h = mic.height().coerceAtLeast(minTouch)
        val x = (mic.centerX() - w / 2).coerceAtLeast(0)
        val y = (mic.centerY() - h / 2).coerceAtLeast(0)
        if (bubble != null && !bubbleDocked) hideBubble()
        bubble?.let { b ->
            if (b.params.x != x || b.params.y != y || b.params.width != w || b.params.height != h) {
                b.params.x = x
                b.params.y = y
                b.params.width = w
                b.params.height = h
                runCatching { wm.updateViewLayout(b.view, b.params) }
            }
            return
        }
        val params = baseParams(Gravity.TOP or Gravity.LEFT).apply {
            this.x = x
            this.y = y
            width = w
            height = h
            // exact screen coordinates matching AccessibilityNodeInfo.getBoundsInScreen
            fitInsetsTypes = 0
            layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_ALWAYS
        }
        bubble = window(params) {
            DockedMic(
                onTap = { dictation.startFromBubble(handsFree = true) },
                onHoldStart = ::startHold,
                onHoldEnd = ::endHold,
            )
        }
        bubbleDocked = true
    }

    private fun showBubble(f: BentoAccessibilityService.FocusedField) {
        val split = f.rightPane != null
        if (bubble != null && (bubbleDocked || bubbleSplit != split)) hideBubble()
        if (draggingBubble) return
        val diameter = bubbleDiameter(split)
        val size = px(diameter + 12) // includes the shadow padding
        val (x, y) = bubblePosition(f, if (split) size + px(diameter) else size, size)
        bubble?.let { b ->
            if (b.params.x != x || b.params.y != y) {
                b.params.x = x; b.params.y = y
                runCatching { wm.updateViewLayout(b.view, b.params) }
            }
            return
        }
        val params = baseParams(Gravity.TOP or Gravity.LEFT).apply {
            this.x = x
            this.y = y
            fitInsetsTypes = 0
        }
        var b: Window? = null
        b = window(params) {
            Bubble(
                sizeDp = bubbleDiameter(split),
                split = split,
                onTap = { side -> dictation.startFromBubble(handsFree = true, pane = side) },
                onHoldStart = ::startHold,
                onHoldEnd = ::endHold,
                onDrag = { dx, dy ->
                    val bw = b ?: return@Bubble
                    draggingBubble = true
                    bw.params.x += dx.roundToInt(); bw.params.y += dy.roundToInt()
                    runCatching { wm.updateViewLayout(bw.view, bw.params) }
                },
                onDragEnd = {
                    val bw = b ?: return@Bubble
                    draggingBubble = false
                    val current = field ?: return@Bubble
                    if (current.isAppComposer) {
                        val r = current.screen
                        val inset = if (split && bw.params.x > r.centerX()) px(diameter) else 0
                        val fx = (bw.params.x + inset - r.left) / r.width().toFloat()
                        val fy = (bw.params.y - r.top) / r.height().toFloat()
                        prefs.putString("voice.position.${current.pkg}", "${fx.coerceIn(0f, 1f)},${fy.coerceIn(0f, 1f)}")
                        showBubble(current)
                        return@Bubble
                    }
                    val screen = current.screen.takeUnless { it.isEmpty } ?: wm.currentWindowMetrics.bounds
                    if (bw.params.y > context.resources.displayMetrics.heightPixels - px(90)) {
                        // dropped at the bottom edge: hide it in this app
                        onHide()
                    } else {
                        // snap to the nearer side, remember where
                        val toRight = bw.params.x + size / 2 > screen.centerX()
                        val offset = if (toRight) screen.width() - size - px(10) else px(10)
                        prefs.bubbleX.value = offset / screen.width().toFloat()
                        prefs.bubbleY.value = (bw.params.y - screen.top) / screen.height().toFloat()
                        showBubble(current)
                    }
                },
            )
        }
        bubble = b
        bubbleDocked = false
        bubbleSplit = split
    }

    private fun bubbleDiameter(split: Boolean) =
        if (split) prefs.bubbleSize.value.coerceAtLeast(52) else prefs.bubbleSize.value

    private fun hideBubble() {
        draggingBubble = false
        remove(bubble)
        bubble = null
        bubbleDocked = false
        bubbleSplit = false
    }

    // MARK: Controls at the mic

    private fun micAnchor(side: ComposerPane?): MicAnchor? {
        val b = bubble ?: return null
        val f = field ?: return null
        val diameter = bubbleDiameter(bubbleSplit)
        val size = px(diameter + 12)
        val w = if (bubbleDocked) b.params.width else size
        val h = if (bubbleDocked) b.params.height else size
        val onKeyboard = bubbleDocked && f.keyboardTop != null
        // A full-width keyboard can extend beyond the app's split-screen pane.
        val screen = f.screen.takeUnless { it.isEmpty || onKeyboard } ?: wm.currentWindowMetrics.bounds
        return MicAnchor(
            b.params.x + w / 2 + (if (bubbleSplit && side == ComposerPane.RIGHT) px(diameter) else 0), b.params.y + h / 2,
            screen.left, screen.top + px(16), screen.right,
            if (onKeyboard) f.keyboardBottom ?: screen.bottom else f.keyboardTop ?: screen.bottom - px(16),
            bubbleDocked,
        )
    }

    /** A visual cue only. Never intercept touches intended for the editor. */
    private fun syncOutline(bounds: Rect?) {
        if (bounds == null || bounds.isEmpty) {
            remove(outline)
            outline = null
            return
        }
        val gap = px(4)
        val params = outline?.params ?: baseParams(Gravity.TOP or Gravity.LEFT).apply {
            flags = flags or WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE
            fitInsetsTypes = 0
            if (Build.VERSION.SDK_INT >= 34) setCanPlayMoveAnimation(false)
        }
        val x = bounds.left - gap
        val y = bounds.top - gap
        val width = bounds.width() + 2 * gap
        val height = bounds.height() + 2 * gap
        if (params.x == x && params.y == y && params.width == width && params.height == height) return
        params.x = x
        params.y = y
        params.width = width
        params.height = height
        outline?.let { wm.updateViewLayout(it.view, params); return }
        outline = window(params) {
            Box(Modifier.fillMaxSize().border(2.dp, MaterialTheme.colorScheme.primary.copy(alpha = 0.7f), RoundedCornerShape(14.dp)))
        }
    }

    private fun hideControls() {
        remove(controls)
        controls = null
        controlLayout = null
    }

    private fun syncControls(state: DictationState) {
        // A held finger must keep its original input window through ACTION_UP.
        val a = anchor
        if (a == null || holdingMic && state is DictationState.Listening) {
            if (controls != null) hideControls()
            return
        }
        // Meter and partial updates only redraw the buttons. The window changes once per stage.
        if (controls != null && state is DictationState.Listening && pillStage == state::class) return
        val layout = a.layout(micActions(state), px(48), px(4)) ?: return hideControls()
        if (layout == controlLayout) return
        // Growing upwards or leftwards moves the window origin. Android otherwise slides the
        // resized window from its old origin, briefly pulling the button away from the finger.
        if (Build.VERSION.SDK_INT < 34 && controls?.params?.let { it.x != layout.x || it.y != layout.y } == true) {
            hideControls()
        }
        controlLayout = layout
        val params = controls?.params ?: baseParams(Gravity.TOP or Gravity.LEFT).apply {
            if (Build.VERSION.SDK_INT >= 34) setCanPlayMoveAnimation(false)
            fitInsetsTypes = 0
            layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_ALWAYS
        }
        params.x = layout.x
        params.y = layout.y
        params.width = layout.width
        params.height = layout.height
        controls?.let {
            wm.updateViewLayout(it.view, params)
            return
        }
        controls = window(params) {
            val current = pillState
            val candidate = recoveryField
            val position = controlLayout ?: return@window
            if (current is DictationState.Done) DismissResult(current) {
                if (dictation.state.value === current) dictation.dismiss()
            }
            DictationControls(current, position) { action ->
                val live = dictation.state.value
                if (live is DictationState.Listening && current is DictationState.Listening && live.startedAt == current.startedAt) {
                    when (action) {
                        MicAction.FINISH -> dictation.stop()
                        MicAction.FINISH_AND_SUBMIT -> dictation.stopAndSubmit()
                        MicAction.CANCEL -> dictation.cancel()
                        else -> Unit
                    }
                } else if (current is DictationState.Failed && live === current) {
                    if (action == MicAction.INSERT && candidate != null) {
                        BentoAccessibilityService.instance?.insertHere(current, candidate)
                    } else if (action == MicAction.DISMISS) dictation.dismiss()
                } else if (current is DictationState.Done && live === current) {
                    when (action) {
                        MicAction.DICTATE -> dictation.startFromBubble(handsFree = true, pane = dictation.fieldInserter?.split?.side)
                        MicAction.SUBMIT -> dictation.submit(current)
                        MicAction.EDIT -> dictation.startEdit()
                        MicAction.UNDO -> { current.undo?.invoke(); dictation.dismiss() }
                        MicAction.DISMISS -> dictation.dismiss()
                        else -> Unit
                    }
                }
            }
        }
    }

    // MARK: Pill

    private fun showPill(f: BentoAccessibilityService.FocusedField?, state: DictationState) {
        // the level changes the state ~50 times a second: place it again only when the field or the stage changes
        val fieldChanged = f != null && f !== pillField
        val moved = fieldChanged || state::class != pillStage
        if (fieldChanged) {
            if (f.pkg != pillField?.pkg) pillBounds = null
            pillField = f
        }
        pillStage = state::class
        pill?.let { p ->
            if (moved) placePill(p)
            // a field that grew with the inserted text (a chat's message box) lays out a little later
            if (moved && state is DictationState.Done) {
                p.view.postDelayed({ pill?.takeIf { it === p }?.let(::placePill) }, 100)
                p.view.postDelayed({ pill?.takeIf { it === p }?.let(::placePill) }, 350)
            }
            return
        }
        val params = baseParams(Gravity.TOP or Gravity.LEFT).apply {
            // x/y are screen coordinates (the field's bounds, the keyboard's top): no status bar or cutout offset
            fitInsetsTypes = 0
            layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_ALWAYS
        }
        applyPillLayout(params, estimatedHeight = px(76))
        val p = window(params) { Pill(pillState, dictation, anchored = controlLayout != null, recoveryField = recoveryField) }
        pill = p
        // its height changes with the state (listening, done with Undo and Edit): place it again
        p.view.addOnLayoutChangeListener { v, _, top, _, bottom, _, oldTop, _, oldBottom ->
            if (bottom - top != oldBottom - oldTop) v.post { pill?.takeIf { it.view === v }?.let(::placePill) }
        }
    }

    /** The field the pill is for: kept while dictating, when focus can drop for a moment. */
    private var pillField: BentoAccessibilityService.FocusedField? = null
    /** Last valid screen bounds of [pillField], kept if `node.refresh()` fails after insertion. */
    private var pillBounds: Rect? = null
    private var pillStage: kotlin.reflect.KClass<out DictationState>? = null

    /** Computes and applies the pill's `(x, y, width)` to [params]; returns true if anything changed. */
    private fun applyPillLayout(params: WindowManager.LayoutParams, estimatedHeight: Int): Boolean {
        val f = pillField
        // the display, not the app's window: a resized app ends at the keyboard
        val metrics = runCatching { wm.currentWindowMetrics }.getOrNull()
        val display = metrics?.bounds
        val screenW = display?.width()?.takeIf { it > 0 } ?: context.resources.displayMetrics.widthPixels
        val screenH = display?.height()?.takeIf { it > 0 } ?: context.resources.displayMetrics.heightPixels
        val topInset = runCatching {
            metrics?.windowInsets?.getInsets(WindowInsets.Type.statusBars() or WindowInsets.Type.displayCutout())?.top
        }.getOrNull() ?: 0
        val minTop = maxOf(px(32), topInset + px(8))
        val liveBounds = f?.node?.let { n -> Rect().also { r -> if (n.refresh()) n.getBoundsInScreen(r) } }
            ?.takeIf { isValidFieldBounds(it.left, it.top, it.right, it.bottom, screenW, screenH) }
        val snapshotBounds = f?.fieldBounds
            ?.takeIf { isValidFieldBounds(it.left, it.top, it.right, it.bottom, screenW, screenH) }
        val cachedBounds = pillBounds
            ?.takeIf { isValidFieldBounds(it.left, it.top, it.right, it.bottom, screenW, screenH) }
        val bounds = resolveFieldBounds(live = liveBounds, snapshot = snapshotBounds, cached = cachedBounds)
        if (bounds != null && (liveBounds != null || snapshotBounds != null)) {
            pillBounds = Rect(bounds)
        }
        val appWindow = f?.screen?.takeIf {
            isValidFieldBounds(it.left, it.top, it.right, it.bottom, screenW, screenH)
        }
        val anchorTop = f?.keyboardTop ?: bounds?.top ?: (screenH - px(140))
        val anchorBottom = f?.keyboardBottom ?: bounds?.bottom ?: screenH
        var y = pillTop(
            height = estimatedHeight,
            keyboardTop = anchorTop,
            keyboardBottom = anchorBottom,
            fieldTop = bounds?.top,
            fieldBottom = bounds?.bottom,
            minTop = minTop,
            screenBottom = screenH,
            gap = px(8),
        )
        var horiz = pillHorizontal(
            screenWidth = screenW,
            fieldLeft = bounds?.left,
            fieldRight = bounds?.right,
            maxWidth = px(520),
            minTabletWidth = px(380),
            fieldPad = px(48),
            windowLeft = appWindow?.left ?: 0,
            windowRight = appWindow?.right ?: screenW,
        )
        // Leave the live text near the field. Keep it clear of the buttons even on a narrow phone.
        controlLayout?.let { c ->
            val end = horiz.x + horiz.width
            if (rectsOverlap(horiz.x, y, end, y + estimatedHeight, c.x, c.y, c.x + c.width, c.y + c.height)) {
                val right = c.x + c.width
                when {
                    c.x - horiz.x >= px(240) -> horiz = HorizontalSpan(horiz.x, c.x - horiz.x)
                    end - right >= px(240) -> horiz = HorizontalSpan(right, end - right)
                    c.y - estimatedHeight - px(8) >= minTop -> y = c.y - estimatedHeight - px(8)
                    else -> y = (c.y + c.height + px(8)).coerceAtMost(screenH - estimatedHeight)
                }
            }
        }
        val changed = params.x != horiz.x || params.y != y || params.width != horiz.width
        params.x = horiz.x
        params.y = y
        params.width = horiz.width
        return changed
    }

    /** Clear of the field being filled: above the keyboard, else above the field, else over the keyboard. */
    private fun placePill(p: Window) {
        val height = p.view.height.takeIf { it > 0 } ?: px(76)
        if (applyPillLayout(p.params, height)) {
            runCatching { wm.updateViewLayout(p.view, p.params) }
        }
        if (lastPlacement == Prefs.PLACEMENT_KEYBOARD_MIC) {
            syncBubble(lastBubbleFor, pillState, lastPlacement)
        }
    }

    private fun hidePill() {
        remove(pill)
        pill = null
        pillField = null
        pillBounds = null
        pillStage = null
    }

    data class HorizontalSpan(val x: Int, val width: Int)

    companion object {
        fun isValidFieldBounds(left: Int, top: Int, right: Int, bottom: Int, screenW: Int, screenH: Int): Boolean =
            right > left && bottom > top && right > 0 && left < screenW && bottom > 0 && top < screenH

        fun rectsOverlap(aLeft: Int, aTop: Int, aRight: Int, aBottom: Int, bLeft: Int, bTop: Int, bRight: Int, bBottom: Int): Boolean =
            aLeft < bRight && aRight > bLeft && aTop < bBottom && aBottom > bTop

        fun <T> resolveFieldBounds(live: T?, snapshot: T?, cached: T?): T? =
            live ?: snapshot ?: cached

        /**
         * Horizontal placement and width of the pill window. Phones keep full width (`x = 0`);
         * wider displays (tablets, unfolded foldables) cap the pill to [maxWidth], clamp it to
         * the focused app window `[windowLeft, windowRight]` so split-screen siblings never lose
         * touches, and center it over the focused field.
         */
        fun pillHorizontal(
            screenWidth: Int,
            fieldLeft: Int?,
            fieldRight: Int?,
            maxWidth: Int,
            minTabletWidth: Int,
            fieldPad: Int,
            windowLeft: Int = 0,
            windowRight: Int = screenWidth,
        ): HorizontalSpan {
            if (screenWidth <= 0) return HorizontalSpan(0, WindowManager.LayoutParams.MATCH_PARENT)
            val winLeft = windowLeft.coerceIn(0, screenWidth)
            val winRight = windowRight.coerceIn(winLeft, screenWidth).takeIf { it > winLeft } ?: screenWidth
            val winW = winRight - winLeft
            if (screenWidth <= maxWidth && winLeft == 0 && winRight == screenWidth) {
                return HorizontalSpan(0, screenWidth)
            }
            if (winW <= maxWidth) {
                return HorizontalSpan(winLeft, winW)
            }
            val validField = fieldLeft != null && fieldRight != null && fieldRight > fieldLeft
            val fieldW = if (validField) fieldRight - fieldLeft else null
            val width = if (fieldW != null && fieldW < maxWidth) {
                (fieldW + fieldPad).coerceIn(minTabletWidth.coerceAtMost(maxWidth), maxWidth)
            } else {
                maxWidth
            }.coerceAtMost(winW)
            val x = if (validField) {
                val center = (fieldLeft + fieldRight) / 2
                (center - width / 2).coerceIn(winLeft, winRight - width)
            } else {
                winLeft + (winW - width) / 2
            }
            return HorizontalSpan(x, width)
        }

        /**
         * The pill's top edge (screen pixels) so it never covers the field being filled:
         * just above the keyboard, which is below the field unless the field sits on the
         * keyboard (a chat's message box); then just above the field, or below both the field
         * and the keyboard (a floating keyboard over a tall field); and when neither fits, over
         * the top of the keyboard, where the field is hidden anyway.
         */
        fun pillTop(height: Int, keyboardTop: Int, keyboardBottom: Int, fieldTop: Int?, fieldBottom: Int?, minTop: Int, screenBottom: Int, gap: Int): Int {
            val aboveKeyboard = keyboardTop - gap - height
            if (fieldTop == null || fieldBottom == null) return aboveKeyboard.coerceAtLeast(minTop)
            val overlaps = fieldTop < aboveKeyboard + height + gap && fieldBottom > aboveKeyboard - gap
            if (!overlaps && aboveKeyboard >= minTop) return aboveKeyboard
            val aboveField = fieldTop - gap - height
            if (aboveField >= minTop) return aboveField
            val belowField = maxOf(fieldBottom, keyboardBottom) + gap
            if (belowField + height <= screenBottom) return belowField
            return (keyboardTop + gap).coerceAtMost(screenBottom - height).coerceAtLeast(minTop)
        }
    }
}

@Composable
private fun DockedMic(
    onTap: () -> Unit,
    onHoldStart: () -> Unit,
    onHoldEnd: () -> Unit,
) {
    var pressed by remember { mutableStateOf(false) }
    val scale by animateFloatAsState(if (pressed) 0.88f else 1f, label = "dockedMic")
    BoxWithConstraints(
        Modifier
            .fillMaxSize()
            .pointerInput(Unit) {
                awaitEachGesture {
                    val down = awaitFirstDown()
                    pressed = true
                    try {
                        if (withTimeout(350) { waitForUpOrCancellation() } != null) onTap()
                    } catch (_: androidx.compose.ui.input.pointer.PointerEventTimeoutCancellationException) {
                        onHoldStart()
                        try { waitForUpOrCancellation() } finally { onHoldEnd() }
                    } finally {
                        pressed = false
                    }
                    down.consume()
                }
            },
        contentAlignment = Alignment.Center,
    ) {
        val circleDp = (minOf(maxWidth.value, maxHeight.value) * 0.82f).coerceIn(28f, 44f)
        Box(
            Modifier
                .size(circleDp.dp)
                .scale(scale)
                .clip(CircleShape)
                .background(MaterialTheme.colorScheme.primary),
            contentAlignment = Alignment.Center,
        ) {
            Icon(
                Icons.Rounded.Mic,
                contentDescription = "Dictate with Bento",
                tint = MaterialTheme.colorScheme.onPrimary,
                modifier = Modifier.size((circleDp * 0.56f).dp),
            )
        }
    }
}

@Composable
private fun Bubble(
    sizeDp: Int,
    split: Boolean,
    onTap: (ComposerPane?) -> Unit,
    onHoldStart: () -> Unit,
    onHoldEnd: () -> Unit,
    onDrag: (Float, Float) -> Unit,
    onDragEnd: () -> Unit,
) {
    var pressed by remember { mutableStateOf(false) }
    val scale by animateFloatAsState(if (pressed) 0.9f else 1f, label = "bubble")
    Box(
        Modifier
            .padding(6.dp)
            .size(if (split) (2 * sizeDp).dp else sizeDp.dp, sizeDp.dp)
            .scale(scale)
            .shadow(6.dp, CircleShape)
            .clip(CircleShape)
            .background(MaterialTheme.colorScheme.primary)
            .pointerInput(split) {
                awaitEachGesture {
                    val down = awaitFirstDown()
                    val side = if (!split) null else if (down.position.x < size.width / 2f) ComposerPane.LEFT else ComposerPane.RIGHT
                    pressed = true
                    var dragging = false
                    var holding = false
                    val deadline = down.uptimeMillis + viewConfiguration.longPressTimeoutMillis
                    var elapsed = down.uptimeMillis
                    while (true) {
                        val event = if (dragging || holding) awaitPointerEvent() else {
                            withTimeoutOrNull((deadline - elapsed).coerceAtLeast(1L)) { awaitPointerEvent() }
                        }
                        if (event == null) {
                            holding = true
                            onHoldStart()
                            continue
                        }
                        val change = event.changes.firstOrNull { it.id == down.id } ?: break
                        elapsed = change.uptimeMillis
                        val delta = if (dragging) change.positionChange() else change.position - down.position
                        if (!holding && (dragging || delta.getDistance() > viewConfiguration.touchSlop)) {
                            dragging = true
                            onDrag(delta.x, delta.y)
                            change.consume()
                        }
                        if (!change.pressed) break
                    }
                    pressed = false
                    when {
                        dragging -> onDragEnd()
                        holding -> onHoldEnd()
                        else -> onTap(side)
                    }
                }
            },
        contentAlignment = Alignment.Center,
    ) {
        val tint = MaterialTheme.colorScheme.onPrimary
        if (!split) {
            Icon(Icons.Rounded.Mic, contentDescription = "Dictate", tint = tint, modifier = Modifier.size((sizeDp * 0.48f).dp))
        } else {
            CompositionLocalProvider(LocalLayoutDirection provides LayoutDirection.Ltr) {
                Row {
                    for (side in ComposerPane.entries) {
                        val label = if (side == ComposerPane.LEFT) "Left" else "Right"
                        Column(
                            Modifier.size(sizeDp.dp).clearAndSetSemantics {
                                contentDescription = "Dictate into ${label.lowercase()} pane"
                                onClick { onTap(side); true }
                            },
                            verticalArrangement = Arrangement.Center,
                            horizontalAlignment = Alignment.CenterHorizontally,
                        ) {
                            Icon(Icons.Rounded.Mic, null, tint = tint, modifier = Modifier.size(21.dp))
                            Text(label, style = MaterialTheme.typography.labelSmall, color = tint, maxLines = 1)
                        }
                    }
                }
                Box(Modifier.size(1.dp, (sizeDp * 0.54f).dp).background(tint.copy(alpha = 0.4f)))
            }
        }
    }
}

@Composable
private fun Pill(
    state: DictationState, dictation: DictationController, anchored: Boolean,
    recoveryField: BentoAccessibilityService.FocusedField?,
) {
    val levels = remember { mutableStateListOf<Float>().apply { repeat(36) { add(0f) } } }
    LaunchedEffect(state) {
        (state as? DictationState.Listening)?.let { levels.removeAt(0); levels.add(it.level) }
        if (state is DictationState.Failed) {
            delay(if (state.pendingInsert != null) 15_000L else 7_000L)
            if (dictation.state.value === state) dictation.dismiss()
        }
    }
    (state as? DictationState.Done)?.let { done ->
        DismissResult(done) { if (dictation.state.value === done) dictation.dismiss() }
    }
    val swipeThresholdPx = with(LocalDensity.current) { 48.dp.toPx() }
    val swipeVelocityPx = with(LocalDensity.current) { 300.dp.toPx() }
    var dragTotal by remember(state::class) { mutableFloatStateOf(0f) }
    val swipeable = state is DictationState.Done || state is DictationState.Failed
    Surface(
        Modifier
            .padding(horizontal = 12.dp)
            .fillMaxWidth()
            .then(
                if (swipeable) {
                    Modifier
                        .graphicsLayer {
                            translationX = dragTotal
                            alpha = (1f - abs(dragTotal) / (swipeThresholdPx * 2.5f)).coerceIn(0.35f, 1f)
                        }
                        .draggable(
                            orientation = Orientation.Horizontal,
                            state = rememberDraggableState { delta -> dragTotal += delta },
                            onDragStarted = { dragTotal = 0f },
                            onDragStopped = { velocity ->
                                if (abs(dragTotal) >= swipeThresholdPx || abs(velocity) >= swipeVelocityPx) {
                                    dictation.dismiss()
                                }
                                dragTotal = 0f
                            },
                        )
                } else Modifier,
            ),
        shape = RoundedCornerShape(26.dp),
        color = MaterialTheme.colorScheme.surfaceContainerHigh,
        tonalElevation = 6.dp,
        shadowElevation = 8.dp,
    ) {
        // no size animation: the overlay window would resize every frame
        AnimatedContent(state::class, transitionSpec = { (fadeIn() togetherWith fadeOut()).using(null) }, label = "pill") { _ ->
            when (val s = state) {
                is DictationState.Listening -> Row(Modifier.padding(horizontal = 10.dp, vertical = 8.dp), verticalAlignment = Alignment.CenterVertically) {
                    if (!anchored) IconButton(onClick = { dictation.cancel() }) { Icon(Icons.Rounded.Close, "Cancel") }
                    // fixed height (the overlay window must not resize per word): two whole lines at any font scale
                    val twoLines = linesHeight(MaterialTheme.typography.bodyMedium, 2)
                    Box(Modifier.weight(1f).height(maxOf(44.dp, twoLines)), contentAlignment = Alignment.CenterStart) {
                        if (s.partial.isBlank()) {
                            Waveform(levels, MaterialTheme.colorScheme.primary)
                        } else {
                            LiveTranscript(s.partial, maxHeight = twoLines, style = MaterialTheme.typography.bodyMedium)
                        }
                    }
                    if (s.modeName != null && !s.editing) {
                        TextButton(onClick = { dictation.cycleMode() }) { Text(s.modeName, maxLines = 1) }
                    }
                    if (s.editing) Text("Edit", color = MaterialTheme.colorScheme.primary, modifier = Modifier.padding(end = 4.dp))
                    if (!anchored) StopButton(level = s.level) { dictation.stop() }
                }
                is DictationState.Processing -> Row(Modifier.padding(16.dp), verticalAlignment = Alignment.CenterVertically) {
                    if (!anchored) {
                        CircularProgressIndicator(Modifier.size(20.dp), strokeWidth = 2.dp)
                        Spacer(Modifier.width(12.dp))
                    }
                    LiveTranscript(if (s.editing) "Rewriting…" else s.partial.ifBlank { "Transcribing…" },
                                   Modifier.weight(1f), maxHeight = linesHeight(MaterialTheme.typography.bodyMedium, 2),
                                   style = MaterialTheme.typography.bodyMedium)
                }
                is DictationState.Done -> Row(
                    Modifier
                        .clickable { dictation.dismiss() }
                        .padding(start = 14.dp, end = 6.dp, top = 6.dp, bottom = 6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Icon(Icons.Rounded.Check, null, tint = MaterialTheme.colorScheme.primary)
                    Spacer(Modifier.width(10.dp))
                    Text(s.text, maxLines = 1, overflow = TextOverflow.Ellipsis, style = MaterialTheme.typography.bodyMedium, modifier = Modifier.weight(1f))
                    s.submit?.let { SubmitButton(it) { dictation.submit(s) } }
                    if (s.undo != null) IconButton(onClick = { s.undo.invoke(); dictation.dismiss() }, modifier = Modifier.size(40.dp)) { Icon(Icons.AutoMirrored.Rounded.Undo, "Undo") }
                    if (s.canEdit) IconButton(onClick = { dictation.startEdit() }, modifier = Modifier.size(40.dp)) { Icon(Icons.Rounded.Edit, "Edit by voice") }
                    IconButton(onClick = { dictation.dismiss() }, modifier = Modifier.size(40.dp)) { Icon(Icons.Rounded.Close, "Dismiss") }
                }
                is DictationState.Failed -> Row(Modifier.padding(horizontal = 14.dp, vertical = 6.dp), verticalAlignment = Alignment.CenterVertically) {
                    if (s.pendingInsert != null) {
                        Text(if (recoveryField != null) "Copied to clipboard" else "Copied. Tap a T3 message field.",
                            style = MaterialTheme.typography.bodyMedium, modifier = Modifier.weight(1f))
                        if (recoveryField != null) TextButton(onClick = {
                            BentoAccessibilityService.instance?.insertHere(s, recoveryField)
                        }) { Text("Insert here") }
                    } else {
                        Icon(Icons.Rounded.ErrorOutline, null, tint = MaterialTheme.colorScheme.error)
                        Spacer(Modifier.width(10.dp))
                        Text(s.message, maxLines = 2, overflow = TextOverflow.Ellipsis, style = MaterialTheme.typography.bodyMedium, modifier = Modifier.weight(1f))
                    }
                    if (s.canRetry) IconButton(onClick = { dictation.retry() }) { Icon(Icons.Rounded.Refresh, "Retry") }
                    IconButton(onClick = { dictation.dismiss() }) { Icon(Icons.Rounded.Close, "Dismiss") }
                }
                DictationState.Idle -> Spacer(Modifier.height(1.dp))
            }
        }
    }
}

@Composable
fun Waveform(levels: List<Float>, color: Color, modifier: Modifier = Modifier) {
    Row(modifier.height(32.dp), horizontalArrangement = Arrangement.spacedBy(3.dp), verticalAlignment = Alignment.CenterVertically) {
        levels.forEach { l ->
            Box(Modifier.width(3.dp).height((4 + 28 * l).dp).clip(RoundedCornerShape(2.dp)).background(color.copy(alpha = 0.35f + 0.65f * l)))
        }
    }
}

@Composable
internal fun StopButton(level: Float, onClick: () -> Unit) {
    val ring by animateFloatAsState(1f + level * 0.25f, label = "ring")
    Box(Modifier.size(48.dp).clip(CircleShape).clickable(onClick = onClick), contentAlignment = Alignment.Center) {
        Box(Modifier.size(44.dp).scale(ring).clip(CircleShape).background(MaterialTheme.colorScheme.primary.copy(alpha = 0.18f)))
        Box(
            Modifier.size(38.dp).clip(CircleShape).background(MaterialTheme.colorScheme.primary),
            contentAlignment = Alignment.Center,
        ) { Icon(Icons.Rounded.Check, "Done", tint = MaterialTheme.colorScheme.onPrimary) }
    }
}
