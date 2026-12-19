package com.charles.bento.voice

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.KeyboardReturn
import androidx.compose.material.icons.automirrored.rounded.PlaylistAdd
import androidx.compose.material.icons.automirrored.rounded.Send
import androidx.compose.material.icons.automirrored.rounded.Shortcut
import androidx.compose.material.icons.automirrored.rounded.Undo
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.ContentPaste
import androidx.compose.material.icons.rounded.Edit
import androidx.compose.material.icons.rounded.Mic
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalAccessibilityManager
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.delay

/** Keep the primary action centred on the original mic, even if the app swaps its mic for Send. */
internal data class MicAnchor(
    val x: Int, val y: Int, val left: Int, val top: Int, val right: Int, val bottom: Int, val docked: Boolean,
) {
    fun layout(actions: List<MicAction>, step: Int, pad: Int): ControlLayout? {
        if (actions.isEmpty()) return null
        val short = step + 2 * pad
        val long = step * actions.size + 2 * pad
        val radius = short / 2
        // While recording, put Cancel above the mic and the paper plane below it.
        if (!docked && actions == listeningActions && short <= right - left &&
            y - radius - step >= top && y - radius - step + long <= bottom
        ) {
            return ControlLayout((x - radius).coerceIn(left, right - short), y - radius - step,
                short, long, vertical = true, actions = listOf(MicAction.CANCEL) + actions.dropLast(1))
        }
        val roomX = maxOf(x - left, right - x)
        val roomY = maxOf(y - top, bottom - y)
        // Grow along a tablet's edge, or along the keyboard toolbar when docked.
        val vertical = when {
            !docked && roomY >= long - radius -> true
            roomX >= long - radius -> false
            roomY >= long - radius -> true
            else -> roomY > roomX
        }
        val reverse = if (vertical) y - top > bottom - y else x - left > right - x
        val width = if (vertical) short else long
        val height = if (vertical) long else short
        if (width > right - left || height > bottom - top) return null
        val startX = x - if (reverse && !vertical) width - radius else radius
        val startY = y - if (reverse && vertical) height - radius else radius
        return ControlLayout(startX.coerceIn(left, right - width), startY.coerceIn(top, bottom - height),
            width, height, vertical, if (reverse) actions.asReversed() else actions)
    }
}

internal data class ControlLayout(
    val x: Int, val y: Int, val width: Int, val height: Int, val vertical: Boolean, val actions: List<MicAction>,
)

internal enum class MicAction { FINISH, FINISH_AND_SUBMIT, CANCEL, WAIT, INSERT, DICTATE, SUBMIT, EDIT, UNDO, DISMISS }

private val listeningActions = listOf(MicAction.FINISH, MicAction.FINISH_AND_SUBMIT, MicAction.CANCEL)

internal fun micActions(state: DictationState): List<MicAction> = when (state) {
    is DictationState.Listening -> listeningActions
    is DictationState.Processing -> listOf(MicAction.WAIT)
    is DictationState.Failed -> if (state.pendingInsert != null) listOf(MicAction.INSERT, MicAction.DISMISS) else emptyList()
    is DictationState.Done -> buildList {
        add(MicAction.DICTATE)
        if (state.submit != null) add(MicAction.SUBMIT)
        if (state.canEdit) add(MicAction.EDIT)
        if (state.undo != null) add(MicAction.UNDO)
        add(MicAction.DISMISS)
    }
    else -> emptyList()
}

@Composable
internal fun DismissResult(done: DictationState.Done, dismiss: () -> Unit) {
    val timeout = LocalAccessibilityManager.current?.calculateRecommendedTimeoutMillis(
        originalTimeoutMillis = 8_000, containsIcons = true, containsControls = true,
    ) ?: 8_000L
    LaunchedEffect(done) {
        delay(timeout)
        dismiss()
    }
}

@Composable
internal fun SubmitButton(action: TextInserter.SubmitAction, onClick: () -> Unit) {
    val icon = when (action.kind) {
        TextInserter.SubmitKind.ENTER -> Icons.AutoMirrored.Rounded.KeyboardReturn
        TextInserter.SubmitKind.SEND -> Icons.AutoMirrored.Rounded.Send
        TextInserter.SubmitKind.QUEUE -> Icons.AutoMirrored.Rounded.PlaylistAdd
        TextInserter.SubmitKind.STEER -> Icons.AutoMirrored.Rounded.Shortcut
    }
    ActionButton(icon, action.kind.label, onClick)
}

@Composable
private fun ActionButton(icon: ImageVector, label: String, onClick: () -> Unit) {
    IconButton(onClick) {
        Box(Modifier.size(40.dp).clip(CircleShape).background(MaterialTheme.colorScheme.primaryContainer),
            contentAlignment = Alignment.Center) {
            Icon(icon, label, tint = MaterialTheme.colorScheme.onPrimaryContainer)
        }
    }
}

@Composable
internal fun DictationControls(state: DictationState, layout: ControlLayout, onAction: (MicAction) -> Unit) {
    val buttons: @Composable () -> Unit = {
        for (action in layout.actions) {
            val tap = { onAction(action) }
            when (action) {
                MicAction.FINISH -> StopButton((state as DictationState.Listening).level, tap)
                MicAction.FINISH_AND_SUBMIT -> ActionButton(Icons.AutoMirrored.Rounded.Send, "Accept and submit", tap)
                MicAction.INSERT -> ActionButton(Icons.Rounded.ContentPaste, "Insert into highlighted field", tap)
                MicAction.CANCEL -> IconButton(tap) { Icon(Icons.Rounded.Close, "Cancel") }
                MicAction.WAIT -> Box(Modifier.size(48.dp), contentAlignment = Alignment.Center) {
                    CircularProgressIndicator(Modifier.size(24.dp), strokeWidth = 2.dp)
                }
                MicAction.DICTATE -> IconButton(tap) {
                    Box(Modifier.size(40.dp).clip(CircleShape).background(MaterialTheme.colorScheme.primary),
                        contentAlignment = Alignment.Center) {
                        Icon(Icons.Rounded.Mic, "Dictate again", tint = MaterialTheme.colorScheme.onPrimary)
                    }
                }
                MicAction.SUBMIT -> SubmitButton(requireNotNull((state as DictationState.Done).submit), tap)
                MicAction.EDIT -> IconButton(tap) { Icon(Icons.Rounded.Edit, "Edit by voice") }
                MicAction.UNDO -> IconButton(tap) { Icon(Icons.AutoMirrored.Rounded.Undo, "Undo") }
                MicAction.DISMISS -> IconButton(tap) { Icon(Icons.Rounded.Close, "Dismiss") }
            }
        }
    }
    Surface(
        shape = CircleShape,
        color = MaterialTheme.colorScheme.surfaceContainerHigh,
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.65f)),
        tonalElevation = 6.dp,
    ) {
        // The anchor and the expansion direction are physical screen coordinates.
        CompositionLocalProvider(LocalLayoutDirection provides LayoutDirection.Ltr) {
            if (layout.vertical) Column(Modifier.padding(4.dp)) { buttons() }
            else Row(Modifier.padding(4.dp)) { buttons() }
        }
    }
}
