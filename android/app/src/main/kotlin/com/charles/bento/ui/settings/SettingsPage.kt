package com.charles.bento.ui.settings

import androidx.annotation.Keep

/** Order here is the order of the settings index on both small and large screens. */
@Keep // Navigation resolves enum route arguments by their original class and entry names.
enum class SettingsPage(val group: String, val title: String, val summary: String, private val keywords: String) {
    Mic("Voice input", "Mic button", "Floating mic, docking and size",
        "microphone bubble position placement keyboard gboard overlay accessibility auto dock float per app t3 code whatsapp"),
    Style("Voice input", "Output style", "Default and per app",
        "formatting lowercase capital letters casual as dictated punctuation full stop whatsapp t3 code"),
    Dictation("Voice input", "Dictation", "Transcription, cleanup and dictionary",
        "gemini qwen dashscope alibaba api key live transcript clean up model tone match names spelling custom instructions modes profiles audio recordings archive backup automatic upload retention sync"),
    Shortcuts("Voice input", "Keyboard & shortcuts", "Hold to talk, widgets and feedback",
        "bento keyboard switch return auto start listening key volume down up snap tile quick settings home screen icons sounds haptics vibration"),
    Hermes("Assistant", "Hermes", "Server, chat and voice calls",
        "connect connection scan qr code api key token messages typed direct main thread standby pause gemini engine microphone tap talk"),
    Wake("Assistant", "Wake word", "Pennyworth and the voice panel",
        "listen sensitivity battery saver microphone quick settings tile hands free overlay over apps"),
    Sync("General", "Sync & pairing", "Connect to your Mac",
        "device name phone tablet pair scan qr code server token notes tasks dictionary"),
    WirelessAdb("General", "Wireless debugging", "Auto-toggle ADB by Wi-Fi network",
        "adb wireless debugging wifi wi-fi trusted networks port tailscale developer"),
    Appearance("General", "Appearance", "Theme and notes layout",
        "light dark system standard graphite paper colour color grid list"),
    Permissions("General", "Permissions", "Accessibility and background activity",
        "microphone mic app info notifications battery restricted settings service"),
    Updates("General", "Updates", "Version and automatic checks",
        "install check daily download github about licenses licences");

    private val terms = "$title $summary $keywords".lowercase().split(Regex("[ ,]+")).toSet()

    fun matches(query: String): Boolean {
        val words = query.trim().lowercase().split(Regex("[\\s-]+"))
        // Match completed words exactly, but allow a partial search for the word being typed.
        return terms.containsAll(words.dropLast(1)) && terms.any { words.last() in it }
    }
}
