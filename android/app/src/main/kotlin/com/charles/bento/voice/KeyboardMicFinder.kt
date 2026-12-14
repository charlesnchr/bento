package com.charles.bento.voice

import android.graphics.Rect
import android.text.InputType
import android.view.accessibility.AccessibilityNodeInfo
import android.view.accessibility.AccessibilityWindowInfo

/** Text and multi-line fields (and unknown custom/web fields); not numbers, phones, dates or passwords. */
fun isDictatableInputType(inputType: Int): Boolean {
    if (inputType == 0) return true
    // some apps report a text variation without the class bits (Contacts: 0x2060)
    val cls = inputType and InputType.TYPE_MASK_CLASS
    if (cls != InputType.TYPE_CLASS_TEXT && cls != InputType.TYPE_NULL) return false
    val variation = inputType and InputType.TYPE_MASK_VARIATION
    return variation != InputType.TYPE_TEXT_VARIATION_PASSWORD &&
        variation != InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD &&
        variation != InputType.TYPE_TEXT_VARIATION_WEB_PASSWORD
}

/**
 * Locates the active keyboard's own voice-typing / microphone button inside its
 * [AccessibilityWindowInfo.TYPE_INPUT_METHOD] window so Bento can dock directly over it
 * instead of floating over the app.
 */
object KeyboardMicFinder {
    private const val MAX_NODES = 600

    data class Box(val left: Int, val top: Int, val right: Int, val bottom: Int) {
        val width: Int get() = right - left
        val height: Int get() = bottom - top
    }

    data class WindowInspection(val keyboard: Rect, val mic: Rect?)

    data class NodeBox(
        val left: Int,
        val top: Int,
        val right: Int,
        val bottom: Int,
        val viewId: String?,
        val desc: String?,
        val visible: Boolean,
        val clickable: Boolean,
    ) {
        val width: Int get() = right - left
        val height: Int get() = bottom - top
    }

    fun findInWindow(ime: AccessibilityWindowInfo, keyboard: Rect, density: Float): Rect? =
        inspectWindow(ime, keyboard, density, findMic = true).mic

    /**
     * Walks the IME window once to refine oversized/floating keyboard bounds (common on tablets)
     * and optionally locate the keyboard's own microphone button.
     */
    fun inspectWindow(
        ime: AccessibilityWindowInfo,
        keyboard: Rect,
        density: Float,
        findMic: Boolean = true,
    ): WindowInspection {
        val root = runCatching { ime.root }.getOrNull() ?: return WindowInspection(Rect(keyboard), null)
        val collected = ArrayList<NodeBox>(96)
        val queue = ArrayDeque<AccessibilityNodeInfo>().apply { add(root) }
        var seen = 0
        while (queue.isNotEmpty() && seen < MAX_NODES) {
            val n = queue.removeFirst()
            seen++
            val bounds = Rect().also(n::getBoundsInScreen)
            if (!bounds.isEmpty) {
                collected.add(
                    NodeBox(
                        left = bounds.left,
                        top = bounds.top,
                        right = bounds.right,
                        bottom = bounds.bottom,
                        viewId = n.viewIdResourceName,
                        desc = n.contentDescription?.toString(),
                        visible = n.isVisibleToUser,
                        clickable = n.isClickable,
                    ),
                )
            }
            for (i in 0 until n.childCount) n.getChild(i)?.let(queue::addLast)
        }
        val eff = effectiveKeyboardBox(collected, keyboard.left, keyboard.top, keyboard.right, keyboard.bottom, density)
        val effRect = Rect(eff.left, eff.top, eff.right, eff.bottom)
        val hit = if (findMic) {
            findMicBox(collected, keyboard.left, keyboard.top, keyboard.right, keyboard.bottom, density)
        } else null
        return WindowInspection(effRect, hit?.let { Rect(it.left, it.top, it.right, it.bottom) })
    }

    /**
     * Pure keyboard-bounds refinement (tested on the JVM without Android views).
     *
     * Some tablets and floating-keyboard modes report a full-screen [TYPE_INPUT_METHOD]
     * window with transparent space above or below the visible keys. When enough visible
     * clickable keys exist and sit well inside the reported window bounds, tighten the
     * bounds to those keys so mic scoring and pill placement use the real keyboard edges.
     */
    fun effectiveKeyboardBox(
        nodes: List<NodeBox>,
        kbLeft: Int,
        kbTop: Int,
        kbRight: Int,
        kbBottom: Int,
        density: Float,
    ): Box {
        val raw = Box(kbLeft, kbTop, kbRight, kbBottom)
        val kbWidth = kbRight - kbLeft
        val kbHeight = kbBottom - kbTop
        if (kbWidth <= 0 || kbHeight <= 0 || density <= 0f) return raw
        val minKeyPx = (16f * density).toInt()
        val maxKeyHeightPx = (140f * density).toInt()
        val maxKeyWidthPx = (kbWidth * 0.7f).toInt().coerceAtLeast(minKeyPx)
        val slack = (4f * density).toInt()

        var left = Int.MAX_VALUE
        var top = Int.MAX_VALUE
        var right = Int.MIN_VALUE
        var bottom = Int.MIN_VALUE
        var count = 0
        for (n in nodes) {
            if (!n.visible || !n.clickable) continue
            if (n.width !in minKeyPx..maxKeyWidthPx || n.height !in minKeyPx..maxKeyHeightPx) continue
            if (n.left < kbLeft - slack || n.top < kbTop - slack ||
                n.right > kbRight + slack || n.bottom > kbBottom + slack) continue
            if (n.left < left) left = n.left
            if (n.top < top) top = n.top
            if (n.right > right) right = n.right
            if (n.bottom > bottom) bottom = n.bottom
            count++
        }
        if (count < 5) return raw
        val topSlack = (72f * density).toInt()
        val bottomSlack = (96f * density).toInt()
        val topInflated = top - kbTop > topSlack
        val bottomInflated = kbBottom - bottom > bottomSlack
        if (!topInflated && !bottomInflated) return raw
        val pad = (8f * density).toInt()
        return Box(
            left = (left - pad).coerceIn(kbLeft, kbRight),
            top = if (topInflated) (top - pad).coerceIn(kbTop, kbBottom) else kbTop,
            right = (right + pad).coerceIn(kbLeft, kbRight),
            bottom = if (bottomInflated) (bottom + pad).coerceIn(kbTop, kbBottom) else kbBottom,
        )
    }

    /** Pure selection logic (tested on the JVM without Android views). */
    fun findMicBox(
        nodes: List<NodeBox>,
        kbLeft: Int,
        kbTop: Int,
        kbRight: Int,
        kbBottom: Int,
        density: Float,
    ): NodeBox? {
        val kbHeight = kbBottom - kbTop
        if (kbRight <= kbLeft || kbHeight <= 0 || density <= 0f) return null
        val eff = effectiveKeyboardBox(nodes, kbLeft, kbTop, kbRight, kbBottom, density)
        val slack = (4f * density).toInt()
        val minPx = (20f * density).toInt()
        val maxPx = (96f * density).toInt()
        val topStripBottom = eff.top + (eff.height * 0.45f).toInt()

        var best: NodeBox? = null
        var bestScore = Int.MIN_VALUE
        for (node in nodes) {
            if (!node.visible) continue
            if (node.width !in minPx..maxPx || node.height !in minPx..maxPx) continue
            if (node.left < kbLeft - slack || node.top < kbTop - slack ||
                node.right > kbRight + slack || node.bottom > kbBottom + slack) continue
            if (isExcluded(node.viewId, node.desc)) continue

            val idHit = idMatches(node.viewId)
            val descHit = descMatches(node.desc)
            if (!idHit && !descHit) continue

            var score = 0
            if (descHit) score += 200
            if (idHit) score += 150
            if (node.top <= topStripBottom) score += 100
            if (node.clickable) score += 60
            // Prefer the actual key slot (typically 32-64dp) over an inner tiny icon or outer wrapper
            val minDp = minOf(node.width, node.height) / density
            if (minDp in 32f..64f) score += 25

            if (best == null || score > bestScore ||
                (score == bestScore && (node.right > best.right || (node.right == best.right && node.width * node.height < best.width * best.height)))) {
                best = node
                bestScore = score
            }
        }
        return best
    }

    private val EXCLUDED = listOf(
        "settings", "close", "back", "delete", "emoji", "gif", "sticker",
        "clipboard", "translate", "search", "theme", "switch", "language",
        "globe", "space", "enter", "undo", "redo", "proofread", "rewrite",
    )

    private val DESC_PHRASES = listOf(
        "voice typing", "voice input", "use voice", "start voice",
        "talk to type", "speech to text",
        "dictat", "indtaling", "stemme", "spracheingabe",
        "saisie vocale", "dictado", "spraak", "röst",
    )

    private val DESC_EXACT = setOf("voice", "microphone", "mic", "speak")

    private val ID_TOKENS = setOf("voice", "mic", "microphone", "dictate", "dictation")

    private fun isExcluded(viewId: String?, desc: String?): Boolean {
        val idPart = viewId?.substringAfter(":id/", viewId)?.lowercase().orEmpty()
        val d = desc?.trim()?.lowercase().orEmpty()
        if (EXCLUDED.any { tok -> d.contains(tok) }) return true
        val idSegs = idPart.split('_', '-', '.', '/')
        return EXCLUDED.any { tok -> tok in idSegs }
    }

    private fun idMatches(viewId: String?): Boolean {
        val raw = viewId?.substringAfter(":id/", viewId)?.lowercase() ?: return false
        if (raw.isEmpty()) return false
        val segs = raw.split('_', '-', '.', '/')
        return segs.any { it in ID_TOKENS }
    }

    private fun descMatches(desc: String?): Boolean {
        val d = desc?.trim()?.lowercase() ?: return false
        if (d.isEmpty()) return false
        if (d in DESC_EXACT) return true
        return DESC_PHRASES.any { d.contains(it) }
    }
}
