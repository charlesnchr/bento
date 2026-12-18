package com.charles.bento.settings

/** The app's mic policy only applies while the software keyboard is closed. */
enum class AppMic(val label: String) {
    AUTO("Dock or float"),
    FLOAT("Float"),
    DOCK("Dock only"),
    OFF("Off");

    companion object {
        fun initial(enabled: Boolean, placement: String, dock: Boolean): AppMic = when {
            !enabled || placement == Prefs.PLACEMENT_OFF -> OFF
            placement == Prefs.PLACEMENT_FLOATING -> FLOAT
            dock -> AUTO
            else -> OFF
        }

        // Gemini's launcher can open the composer in the Google app.
        val initialOverrides = mapOf(
            "com.google.android.apps.bard" to OFF,
            "com.google.android.googlequicksearchbox" to OFF,
        )
    }
}
