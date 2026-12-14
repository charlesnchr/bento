package com.charles.bento.widget

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

class ReadingWidgetScaleTest {
    @Test fun standardLauncherStaysUnscaled() {
        val scale = widgetDisplayScale(
            widthDp = 377f,
            heightDp = 679f,
            screenWidthDp = 411f,
            screenHeightDp = 897f,
        )
        assertEquals(1f, scale)
    }

    @Test fun colorOsVirtualCanvasScalesUpToCompensateShrink() {
        val scale = widgetDisplayScale(
            widthDp = 538f,
            heightDp = 991f,
            screenWidthDp = 411.4f,
            screenHeightDp = 896.8f,
        )
        assertTrue(scale in 1.38f..1.46f, "Expected ~1.42f compensation for ColorOS 5x9 virtual canvas, got $scale")
    }
}
