package com.charles.bento.voice

import android.graphics.Rect
import android.view.accessibility.AccessibilityNodeInfo
import android.view.accessibility.AccessibilityWindowInfo
import com.charles.bento.settings.AppMic
import kotlin.math.abs

enum class ComposerPane { LEFT, RIGHT }

/**
 * Locates an in-app chat/prompt composer text field and its inline dictation microphone button
 * inside the active [AccessibilityWindowInfo.TYPE_APPLICATION] window when no software keyboard
 * is open (e.g. ChatGPT, Claude, T3 Code, search bars and messaging composers).
 *
 * Carefully excludes live voice-conversation buttons (Voice Mode / Live / Audio Call) and
 * audio voice-note recorders ("Voice message") so native voice features stay untouched.
 */
object AppComposerFinder {
    private const val MAX_NODES = 1_200

    data class AppNode(
        val index: Int,
        val left: Int,
        val top: Int,
        val right: Int,
        val bottom: Int,
        val viewId: String?,
        val desc: String?,
        val text: String?,
        val hint: String?,
        val className: String?,
        val visible: Boolean,
        val clickable: Boolean,
        val editable: Boolean,
        val password: Boolean,
        val inputType: Int,
        val enabled: Boolean,
        val focused: Boolean = false,
        val multiline: Boolean = false,
    ) {
        val width: Int get() = right - left
        val height: Int get() = bottom - top
        val centerX: Int get() = (left + right) / 2
        val centerY: Int get() = (top + bottom) / 2
    }

    data class MatchIndex(val fieldIndex: Int, val micIndex: Int?)

    data class ComposerMatch(
        val field: AccessibilityNodeInfo,
        val fieldBounds: Rect,
        val mic: Rect?,
        val rightPane: ComposerMatch? = null,
    )

    /** Walks [appWindow] once and selects a text field and optional mic in the same snapshot. */
    fun findInWindow(appWindow: AccessibilityWindowInfo, winBounds: Rect, density: Float, mode: AppMic): ComposerMatch? {
        val root = runCatching { appWindow.root }.getOrNull() ?: return null
        val refs = ArrayList<AccessibilityNodeInfo>(128)
        val nodes = ArrayList<AppNode>(128)
        val queue = ArrayDeque<AccessibilityNodeInfo>().apply { add(root) }
        var seen = 0
        while (queue.isNotEmpty() && seen < MAX_NODES) {
            val n = queue.removeFirst()
            seen++
            val bounds = Rect().also(n::getBoundsInScreen)
            if (!bounds.isEmpty) {
                val idx = refs.size
                refs.add(n)
                nodes.add(
                    AppNode(
                        index = idx,
                        left = bounds.left,
                        top = bounds.top,
                        right = bounds.right,
                        bottom = bounds.bottom,
                        viewId = n.viewIdResourceName,
                        desc = n.contentDescription?.toString(),
                        text = if (n.isEditable || mode == AppMic.FLOAT) null else n.text?.toString(),
                        hint = n.hintText?.toString(),
                        className = n.className?.toString(),
                        visible = n.isVisibleToUser,
                        clickable = n.isClickable,
                        editable = n.isEditable,
                        password = n.isPassword,
                        inputType = n.inputType,
                        enabled = n.isEnabled,
                        focused = n.isFocused,
                        multiline = n.isMultiLine || n.inputType and android.text.InputType.TYPE_TEXT_FLAG_MULTI_LINE != 0,
                    ),
                )
            }
            for (i in 0 until n.childCount) n.getChild(i)?.let(queue::addLast)
        }
        fun match(index: Int, micIndex: Int? = null, rightPane: ComposerMatch? = null): ComposerMatch {
            val field = nodes[index]
            val mic = micIndex?.let(nodes::get)
            return ComposerMatch(refs[index], Rect(field.left, field.top, field.right, field.bottom),
                mic?.let { Rect(it.left, it.top, it.right, it.bottom) }, rightPane)
        }
        if (queue.isEmpty() && (mode == AppMic.FLOAT || mode == AppMic.AUTO)) {
            val split = findSplit(nodes, winBounds.left, winBounds.top, winBounds.right, winBounds.bottom,
                density, root.packageName?.toString() == TextInserter.T3_CODE)
            if (split != null) return match(split.first, rightPane = match(split.second))
        }
        val hit = findComposerMatch(nodes, winBounds.left, winBounds.top, winBounds.right, winBounds.bottom, density, mode)
            ?: return null
        if (seen >= MAX_NODES && queue.isNotEmpty() && hit.micIndex == null && !nodes[hit.fieldIndex].focused) return null
        return match(hit.fieldIndex, hit.micIndex)
    }

    /** Physical order, independent of traversal order, focus and unequal pane widths. */
    internal fun findSplit(
        nodes: List<AppNode>, winLeft: Int, winTop: Int, winRight: Int, winBottom: Int,
        density: Float, t3: Boolean,
    ): Pair<Int, Int>? {
        if (density <= 0 || winRight <= winLeft || winBottom <= winTop) return null
        val editors = nodes.filter {
            it.visible && it.editable && it.width > 0 && it.height > 0 &&
                it.right > winLeft && it.left < winRight && it.bottom > winTop && it.top < winBottom
        }
        if (editors.size != 2) return null
        val (left, right) = editors.sortedBy { it.left }
        if (left.right >= right.left || right.centerX - left.centerX < 200 * density) return null
        val lowerHalf = winTop + (winBottom - winTop) / 2
        if (editors.any { !it.enabled || it.password || !isDictatableInputType(it.inputType) ||
                it.width < 64 * density || it.height < 16 * density || it.height > 240 * density ||
                it.left < winLeft || it.right > winRight || it.bottom !in lowerHalf..winBottom
            }) return null
        // T3's expanded editor ends a toolbar higher than the compact one. Its native mic
        // can also disappear while a turn runs. Ordinary forms need a mic in each pane.
        if (abs(left.bottom - right.bottom) > 96 * density) return null
        if (t3 && left.multiline && right.multiline) return left.index to right.index
        fun hasMic(editor: AppNode, start: Int, end: Int): Boolean {
            val pane = nodes.filter { it.left >= start && it.right <= end }
            return findComposerMatch(pane, start, winTop, end, winBottom, density, AppMic.DOCK)?.fieldIndex == editor.index
        }
        if (!hasMic(left, winLeft, right.left) || !hasMic(right, right.left, winRight)) return null
        return left.index to right.index
    }

    /** Pure selection logic (tested on the JVM without Android views). */
    fun findComposerMatch(
        nodes: List<AppNode>,
        winLeft: Int,
        winTop: Int,
        winRight: Int,
        winBottom: Int,
        density: Float,
        mode: AppMic = AppMic.DOCK,
    ): MatchIndex? {
        if (mode == AppMic.OFF) return null
        val winW = winRight - winLeft
        val winH = winBottom - winTop
        if (winW <= 0 || winH <= 0 || density <= 0f) return null

        val minFieldW = (64f * density).toInt()
        val minFieldH = (22f * density).toInt()
        val maxFieldH = (240f * density).toInt()
        val minMicPx = (18f * density).toInt()
        val maxMicPx = (72f * density).toInt()
        val rowSlackY = (30f * density).toInt()
        val edgeSlack = (6f * density).toInt()

        // A focused editor wins, including when its type rules out dictation.
        // Without focus or an associated mic, never guess between fields.
        val editors = nodes.filter { n ->
            n.visible && n.editable && n.width > 0 && n.height > 0 &&
                n.right > winLeft && n.left < winRight && n.bottom > winTop && n.top < winBottom
        }
        val focused = editors.firstOrNull { it.focused }
        val candidates = if (focused == null) editors else listOf(focused)
        val eligible = candidates.filter { it.enabled && !it.password && isDictatableInputType(it.inputType) }
        val floating = if (mode != AppMic.DOCK && candidates.size == 1) {
            eligible.singleOrNull()?.let { MatchIndex(it.index, null) }
        } else null
        if (mode == AppMic.FLOAT) return floating

        val fields = eligible.filter { n ->
            n.width >= minFieldW && n.height in minFieldH..maxFieldH &&
                n.left >= winLeft - edgeSlack && n.right <= winRight + edgeSlack &&
                n.top >= winTop - edgeSlack && n.bottom <= winBottom + edgeSlack
        }
        if (fields.isEmpty()) return floating

        val mics = nodes.filter { n ->
            n.visible && n.enabled && !n.editable &&
                n.width in minMicPx..maxMicPx && n.height in minMicPx..maxMicPx &&
                n.left >= winLeft - edgeSlack && n.right <= winRight + edgeSlack &&
                n.top >= winTop - edgeSlack && n.bottom <= winBottom + edgeSlack &&
                !isExcluded(n.viewId, n.desc, n.text) &&
                (descMatches(n.desc) || descMatches(n.text) || idMatches(n.viewId))
        }
        if (mics.isEmpty()) return floating

        var best: MatchIndex? = null
        var bestY = Int.MIN_VALUE
        var bestScore = Int.MIN_VALUE
        val bottomBandTop = winTop + (winH * 0.55f).toInt()

        for (field in fields) {
            val rowTop = field.top - rowSlackY
            val rowBottom = field.bottom + rowSlackY
            for (mic in mics) {
                if (mic.index == field.index) continue
                // Must sit in the same horizontal composer band and to the right of the field's start.
                if (mic.centerY !in rowTop..rowBottom) continue
                if (mic.centerX < field.left + (field.width * 0.35f).toInt()) continue

                var score = 0
                val descHit = descMatches(mic.desc) || descMatches(mic.text)
                val idHit = idMatches(mic.viewId)
                if (descHit) score += 200
                if (idHit) score += 140
                if (mic.clickable) score += 80
                if (field.centerY >= bottomBandTop) score += 150
                // Prefer buttons that sit immediately to the right of the input rather than far across a toolbar.
                val gapRight = mic.left - field.right
                if (gapRight in -(12 * density).toInt()..(180 * density).toInt()) score += 60
                // Prefer crisp 32-56dp button targets over tiny 20dp inner glyph ImageViews.
                val minDp = minOf(mic.width, mic.height) / density
                if (minDp in 30f..58f) score += 35
                // Tighter vertical alignment with the composer field wins ties.
                val dyDp = (abs(mic.centerY - field.centerY) / density).toInt()
                score -= dyDp * 2

                if (best == null || score > bestScore ||
                    (score == bestScore && mic.centerY > bestY)) {
                    best = MatchIndex(field.index, mic.index)
                    bestScore = score
                    bestY = mic.centerY
                }
            }
        }
        return best ?: floating
    }

    private val EXCLUDED_PHRASES = listOf(
        // Native live voice conversation / calls (ChatGPT Voice Mode, Claude Voice, Gemini Live, calls)
        "voice mode", "voice chat", "voice call", "audio call", "video call",
        "start live", "go live", "live mode", "conversation mode", "talk live",
        // Audio voice-note messaging (WhatsApp, Telegram, Signal, Messenger)
        "voice message", "voice note", "audio message", "record audio", "hold to record",
        // Unrelated toolbar/composer actions
        "settings", "close", "back", "delete", "remove", "clear", "cancel", "stop",
        "send", "submit", "attach", "camera", "photo", "image", "gallery", "video",
        "emoji", "gif", "sticker", "clipboard", "translate", "theme", "switch",
        "language", "globe", "undo", "redo", "copy", "share", "more", "menu",
        "mute", "unmute", "speaker", "volume", "assistant",
    )

    private val EXCLUDED_ID_TOKENS = setOf(
        "settings", "close", "back", "delete", "clear", "cancel", "stop", "send",
        "attach", "camera", "photo", "image", "video", "emoji", "gif", "sticker",
        "live", "call", "conversation", "voice_mode", "voicemode", "voice_chat",
        "voicechat", "voice_note", "voicenote", "voice_message", "voicemessage",
        "mute", "speaker", "volume",
    )

    private val DESC_PHRASES = listOf(
        "dictat", "voice input", "voice typing", "voice prompt", "voice search",
        "speech to text", "speech-to-text", "talk to type", "use voice", "use microphone",
        "start voice", "start dictation", "transcrib", "microphone",
        "indtaling", "stemme", "spracheingabe", "saisie vocale", "dictado", "spraak", "röst",
    )

    private val DESC_EXACT = setOf(
        "mic", "microphone", "dictate", "dictation", "voice", "speak", "voice input", "dictate message",
    )

    private val ID_TOKENS = setOf(
        "mic", "microphone", "dictate", "dictation", "stt", "transcribe", "voice_input", "voiceinput",
    )

    private fun isExcluded(viewId: String?, desc: String?, text: String?): Boolean {
        val d = desc?.trim()?.lowercase().orEmpty()
        val t = text?.trim()?.lowercase().orEmpty()
        if (d.isNotEmpty() && EXCLUDED_PHRASES.any { d.contains(it) }) return true
        if (t.isNotEmpty() && EXCLUDED_PHRASES.any { t.contains(it) }) return true
        val idPart = viewId?.substringAfter(":id/", viewId)?.lowercase().orEmpty()
        if (idPart.isNotEmpty()) {
            if (EXCLUDED_ID_TOKENS.any { it in idPart && '_' in it }) return true
            val segs = idPart.split('_', '-', '.', '/')
            if (segs.any { it in EXCLUDED_ID_TOKENS }) return true
        }
        return false
    }

    private fun descMatches(raw: String?): Boolean {
        val d = raw?.trim()?.lowercase() ?: return false
        if (d.isEmpty() || d.length > 48) return false
        if (d in DESC_EXACT) return true
        return DESC_PHRASES.any { d.contains(it) }
    }

    private fun idMatches(viewId: String?): Boolean {
        val raw = viewId?.substringAfter(":id/", viewId)?.lowercase() ?: return false
        if (raw.isEmpty()) return false
        if ("voice_input" in raw || "voice_typing" in raw || "voice_dictat" in raw) return true
        val segs = raw.split('_', '-', '.', '/')
        return segs.any { it in ID_TOKENS }
    }
}
