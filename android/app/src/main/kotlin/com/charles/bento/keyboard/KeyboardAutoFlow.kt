package com.charles.bento.keyboard

import com.charles.bento.voice.isDictatableInputType

/**
 * Pure decision rules for the Bento keyboard's switch-to-talk flow:
 * auto-start recording as soon as the user switches to Bento over a dictatable field,
 * and auto-return to the previous keyboard (e.g. Gboard) once text is inserted or cancelled.
 */
object KeyboardAutoFlow {
    fun shouldAutoStart(
        restarting: Boolean,
        inputType: Int,
        autoStartEnabled: Boolean,
        suppressed: Boolean,
        dictationBusy: Boolean,
        hasMicPermission: Boolean,
        pipelineAvailable: Boolean,
    ): Boolean = !restarting &&
        autoStartEnabled &&
        !suppressed &&
        !dictationBusy &&
        hasMicPermission &&
        pipelineAvailable &&
        isDictatableInputType(inputType)

    fun shouldAutoReturn(
        autoReturnEnabled: Boolean,
        stayedManually: Boolean,
        inputViewShown: Boolean,
    ): Boolean = autoReturnEnabled && !stayedManually && inputViewShown
}
