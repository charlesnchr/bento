package com.charles.bento.voice

import android.graphics.Rect
import android.view.accessibility.AccessibilityNodeInfo
import android.view.accessibility.AccessibilityWindowInfo
import kotlin.math.abs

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
    ) {
        val width: Int get() = right - left
        val height: Int get() = bottom - top
        val centerX: Int get() = (left + right) / 2
        val centerY: Int get() = (top + bottom) / 2
    }

    data class MatchIndex(val fieldIndex: Int, val micIndex: Int)

    data class ComposerMatch(
        val field: AccessibilityNodeInfo,
        val fieldBounds: Rect,
        val mic: Rect,
    )

    /** Walks [appWindow] once and returns a composer text field + inline dictation mic if present. */
    fun findInWindow(appWindow: AccessibilityWindowInfo, winBounds: Rect, density: Float): ComposerMatch? {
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
                        text = n.text?.toString(),
                        hint = n.hintText?.toString(),
                        className = n.className?.toString(),
                        visible = n.isVisibleToUser,
                        clickable = n.isClickable,
                        editable = n.isEditable,
                        password = n.isPassword,
                        inputType = n.inputType,
                        enabled = n.isEnabled,
                    ),
                )
            }
            for (i in 0 until n.childCount) n.getChild(i)?.let(queue::addLast)
        }
        val hit = findComposerMatch(nodes, winBounds.left, winBounds.top, winBounds.right, winBounds.bottom, density)
        if (hit == null) {
            // Diagnostic trace (metadata only, never user text) to catch apps whose composer mic uses an unexpected label.
            val sampleField = nodes.firstOrNull { it.visible && it.enabled && it.editable && !it.password }
            if (sampleField != null) {
                val rowSlack = (36f * density).toInt()
                val siblings = nodes.filter {
                    it.visible && !it.editable && it.index != sampleField.index &&
                        it.centerY in (sampleField.top - rowSlack)..(sampleField.bottom + rowSlack) &&
                        it.width in (16f * density).toInt()..(80f * density).toInt()
                }.take(8).joinToString(" | ") {
                    "id=${it.viewId?.substringAfter(":id/", it.viewId)} desc=${it.desc} clk=${it.clickable} [${it.left},${it.top}-${it.right},${it.bottom}]"
                }
                android.util.Log.d("BentoA11y", "composer without mic match: field=[${sampleField.left},${sampleField.top}-${sampleField.right},${sampleField.bottom}] siblings={$siblings}")
            }
            return null
        }
        val fieldNode = refs[hit.fieldIndex]
        val fieldBox = nodes[hit.fieldIndex]
        val micBox = nodes[hit.micIndex]
        return ComposerMatch(
            field = fieldNode,
            fieldBounds = Rect(fieldBox.left, fieldBox.top, fieldBox.right, fieldBox.bottom),
            mic = Rect(micBox.left, micBox.top, micBox.right, micBox.bottom),
        )
    }

    /** Pure selection logic (tested on the JVM without Android views). */
    fun findComposerMatch(
        nodes: List<AppNode>,
        winLeft: Int,
        winTop: Int,
        winRight: Int,
        winBottom: Int,
        density: Float,
    ): MatchIndex? {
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

        val fields = nodes.filter { n ->
            n.visible && n.enabled && n.editable && !n.password &&
                isDictatableInputType(n.inputType) &&
                n.width >= minFieldW && n.height in minFieldH..maxFieldH &&
                n.left >= winLeft - edgeSlack && n.right <= winRight + edgeSlack &&
                n.top >= winTop - edgeSlack && n.bottom <= winBottom + edgeSlack
        }
        if (fields.isEmpty()) return null

        val mics = nodes.filter { n ->
            n.visible && n.enabled && !n.editable &&
                n.width in minMicPx..maxMicPx && n.height in minMicPx..maxMicPx &&
                n.left >= winLeft - edgeSlack && n.right <= winRight + edgeSlack &&
                n.top >= winTop - edgeSlack && n.bottom <= winBottom + edgeSlack &&
                !isExcluded(n.viewId, n.desc, n.text) &&
                (descMatches(n.desc) || descMatches(n.text) || idMatches(n.viewId))
        }
        if (mics.isEmpty()) return null

        var best: MatchIndex? = null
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
                    (score == bestScore && mic.centerY > nodes[best.micIndex].centerY)) {
                    best = MatchIndex(field.index, mic.index)
                    bestScore = score
                }
            }
        }
        return best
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
