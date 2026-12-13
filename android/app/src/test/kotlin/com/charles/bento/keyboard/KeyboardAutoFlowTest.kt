package com.charles.bento.keyboard

import android.text.InputType
import kotlin.test.Test
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class KeyboardAutoFlowTest {
    @Test fun autoStartsOnFreshSwitchOverTextField() {
        assertTrue(
            KeyboardAutoFlow.shouldAutoStart(
                restarting = false,
                inputType = InputType.TYPE_CLASS_TEXT,
                autoStartEnabled = true,
                suppressed = false,
                dictationBusy = false,
                hasMicPermission = true,
                pipelineAvailable = true,
            ),
        )
    }

    @Test fun skipsAutoStartOnRestartPasswordBusyOrMissingSetup() {
        val text = InputType.TYPE_CLASS_TEXT
        assertFalse(KeyboardAutoFlow.shouldAutoStart(true, text, true, false, false, true, true))
        assertFalse(KeyboardAutoFlow.shouldAutoStart(false, text or InputType.TYPE_TEXT_VARIATION_PASSWORD, true, false, false, true, true))
        assertFalse(KeyboardAutoFlow.shouldAutoStart(false, InputType.TYPE_CLASS_NUMBER, true, false, false, true, true))
        assertFalse(KeyboardAutoFlow.shouldAutoStart(false, text, false, false, false, true, true))
        assertFalse(KeyboardAutoFlow.shouldAutoStart(false, text, true, true, false, true, true))
        assertFalse(KeyboardAutoFlow.shouldAutoStart(false, text, true, false, true, true, true))
        assertFalse(KeyboardAutoFlow.shouldAutoStart(false, text, true, false, false, false, true))
        assertFalse(KeyboardAutoFlow.shouldAutoStart(false, text, true, false, false, true, false))
    }

    @Test fun autoReturnRespectsSettingManualStayAndVisibility() {
        assertTrue(KeyboardAutoFlow.shouldAutoReturn(autoReturnEnabled = true, stayedManually = false, inputViewShown = true))
        assertFalse(KeyboardAutoFlow.shouldAutoReturn(autoReturnEnabled = false, stayedManually = false, inputViewShown = true))
        assertFalse(KeyboardAutoFlow.shouldAutoReturn(autoReturnEnabled = true, stayedManually = true, inputViewShown = true))
        assertFalse(KeyboardAutoFlow.shouldAutoReturn(autoReturnEnabled = true, stayedManually = false, inputViewShown = false))
    }
}
