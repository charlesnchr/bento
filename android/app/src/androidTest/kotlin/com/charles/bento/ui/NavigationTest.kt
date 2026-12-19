package com.charles.bento.ui

import android.content.res.Configuration
import androidx.compose.foundation.layout.widthIn
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.unit.dp
import androidx.navigation.compose.NavHost
import androidx.navigation.compose.composable
import androidx.navigation.compose.rememberNavController
import androidx.navigation.toRoute
import com.charles.bento.ui.settings.SettingsScreen
import com.charles.bento.ui.theme.BentoTheme
import org.junit.Rule
import org.junit.Test

class NavigationTest {
    @get:Rule val ui = createComposeRule()

    // Exercise the real navigation controls without starting a call or modifying user preferences.
    private fun start(width: Int) {
        ui.setContent {
            val configuration = Configuration(LocalConfiguration.current).apply { screenWidthDp = width }
            CompositionLocalProvider(LocalConfiguration provides configuration) {
                BentoTheme("paper") {
                    val nav = rememberNavController()
                    var tab by remember { mutableStateOf(Tab.Notes) }
                    NavHost(nav, startDestination = HomeRoute) {
                        composable<HomeRoute> {
                            BentoFrame(tab, onTab = { tab = it }, onSettings = { nav.navigate(SettingsRoute()) }) {
                                BentoHeader(tab.label, nav)
                            }
                        }
                        composable<SettingsRoute> {
                            SettingsScreen(Modifier.widthIn(max = 400.dp), nav, it.toRoute<SettingsRoute>().page)
                        }
                    }
                }
            }
        }
    }

    @Test fun phoneKeepsTheSearchAndReturnsToTheSameTab() {
        start(390)
        ui.onNodeWithText("Voice").performClick()
        ui.onNodeWithContentDescription("Settings").performClick()
        ui.onNodeWithText("Search settings").performTextInput("lowercase")
        ui.onNodeWithText("Mic button").assertDoesNotExist()
        ui.onNodeWithText("Output style").performScrollTo().performClick()
        ui.onNodeWithText("Default style").assertIsDisplayed()
        ui.onNodeWithContentDescription("Back").performClick()
        ui.onNodeWithText("lowercase").assertIsDisplayed()
        ui.onNodeWithContentDescription("Clear search").performClick()
        ui.onNodeWithContentDescription("Back").performClick()
        ui.onNode(hasText("Voice") and hasClickAction()).assertIsSelected()
    }

    @Test fun railProvidesOneSettingsActionForEveryTab() {
        start(800)
        ui.onNodeWithContentDescription("Settings").assertDoesNotExist()
        for (tab in Tab.entries) {
            val destination = ui.onNode(hasText(tab.label) and hasClickAction())
            destination.performScrollTo().performClick()
            destination.assertIsSelected()
            ui.onNodeWithText("Settings").assertIsDisplayed()
        }
        ui.onNodeWithText("Settings").performClick()
        ui.onNodeWithText("Search settings").assertIsDisplayed()
    }
}
