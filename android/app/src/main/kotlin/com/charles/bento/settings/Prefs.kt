package com.charles.bento.settings

import android.content.Context
import android.content.SharedPreferences
import android.provider.Settings
import android.os.Build
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow

/**
 * App settings (not secrets: those are in [SecretStore]). Each setting is a [Pref] whose
 * `flow` Compose screens collect and whose `value` services read; writes apply at once
 * everywhere in the process.
 */
class Prefs(context: Context) {
    private val sp: SharedPreferences = context.getSharedPreferences("bento", Context.MODE_PRIVATE)
    private val prefs = mutableMapOf<String, Pref<*>>()

    // Strong reference: SharedPreferences holds listeners weakly.
    private val changeListener = SharedPreferences.OnSharedPreferenceChangeListener { _, key -> key?.let { prefs[it]?.reload() } }

    init {
        sp.registerOnSharedPreferenceChangeListener(changeListener)
        // tuned for the Woodhouse model, replaced by wake.threshold.v2
        if (sp.contains("wake.threshold")) sp.edit().remove("wake.threshold").apply()
        // migrate users who had explicitly disabled the bubble before placement modes existed
        if (!sp.contains("voice.bubblePlacement") && sp.contains("voice.bubble") && !sp.getBoolean("voice.bubble", true)) {
            sp.edit().putString("voice.bubblePlacement", PLACEMENT_OFF).apply()
        }
    }

    // Sync (paired with a Mac's "Pair Android Phone" code)
    val server = string("sync.server", "")
    val pairedWith = string("sync.pairedWith", "")
    val syncEnabled = bool("sync.enabled", true)
    /** The server this phone's documents and sync state belong to (kept when unpairing). */
    val syncedServer = string("sync.syncedServer", "")
    /** Pairing with another server: the documents are dropped at the next launch, before anything opens them. */
    val resetPending = bool("sync.resetPending", false)
    val deviceName = string("sync.deviceName", defaultDeviceName(context))

    // Appearance
    val theme = string("ui.theme", "system") // system | graphite | paper
    val notesGrid = bool("notes.grid", false)
    val todoView = string("todo.view", "today") // inbox | today | upcoming | project:<id> | label:<name>
    val readerFontSize = int("reading.fontSize", 17)
    val readerSerif = bool("reading.serif", true)
    val widgetReaderFontSize = int("reading.widgetFontSize.v2", 15)

    // Dictation
    val liveTranscription = bool("voice.live", true)
    val qwenEnabled = bool("voice.qwen", false)
    /** Cleanup in the target app's tone, with its field and preceding text as context (the Mac's smart cleanup pass). */
    val toneMatching = bool("voice.toneMatching", false)
    val meetingSummary = bool("voice.meetingSummary", true)
    val cleanupModel = string("voice.cleanupModel", "gemini-3.5-flash-lite")
    val language = string("voice.language", "")
    val activeMode = string("voice.mode", "")
    val bubbleEnabled = bool("voice.bubble", true)
    /** With the keyboard open: "keyboard_mic" (docked over Gboard's mic), "floating" (draggable bubble), or "off". */
    val bubblePlacement = string("voice.bubblePlacement", PLACEMENT_KEYBOARD_MIC)
    // Snapshot the old combined setting once. Subsequent keyboard changes must leave app mics alone.
    private val initialMic = AppMic.initial(bubbleEnabled.value, bubblePlacement.value, sp.getBoolean("voice.appMicDocking", true))
    val appMic = Pref("voice.appMic", initialMic, {
        val saved = sp.getString("voice.appMic", null)
        AppMic.entries.firstOrNull { it.name == saved } ?: initialMic
    }) { e, mode -> e.putString("voice.appMic", mode.name) }.also {
        prefs[it.key] = it
        if (!sp.contains(it.key)) it.value = initialMic
    }
    val appMicOverrides = appRules("voice.appMicOverrides", AppMic.entries, AppMic.initialOverrides)

    fun micFor(pkg: String) = appMicOverrides.value[pkg] ?: appMic.value

    fun setMicFor(pkg: String, mode: AppMic?) {
        val rules = appMicOverrides.value
        appMicOverrides.value = if (mode == null) rules - pkg else rules + (pkg to mode)
    }

    val dictationStyle = Pref("voice.style", DictationStyle.ORIGINAL, {
        val saved = sp.getString("voice.style", null)
        DictationStyle.entries.firstOrNull { it.name == saved } ?: DictationStyle.ORIGINAL
    }) { e, style -> e.putString("voice.style", style.name) }.also { prefs[it.key] = it }

    val styleOverrides = appRules("voice.styleOverrides", DictationStyle.entries)

    private fun <T : Enum<T>> appRules(key: String, choices: List<T>, defaults: Map<String, T> = emptyMap()) =
        Pref(key, defaults, {
            sp.getStringSet(key, null)?.mapNotNull { entry ->
                choices.firstOrNull { it.name == entry.substringAfter('=') }?.let { entry.substringBefore('=') to it }
            }?.toMap() ?: defaults
        }) { e, rules -> e.putStringSet(key, rules.map { "${it.key}=${it.value.name}" }.toSet()) }
            .also { prefs[it.key] = it }

    fun styleFor(pkg: String?) = styleOverrides.value[pkg] ?: dictationStyle.value

    fun setStyleFor(pkg: String, style: DictationStyle?) {
        val rules = styleOverrides.value
        styleOverrides.value = if (style == null) rules - pkg else rules + (pkg to style)
    }

    val bubbleSize = int("voice.bubbleSize", 52) // dp
    val bubbleX = float("voice.bubbleX", -1f) // fraction of app window width; -1 = default corner
    val bubbleY = float("voice.bubbleY", -1f)
    /** Bento keyboard: start listening automatically as soon as you switch to it. */
    val keyboardAutoStart = bool("voice.keyboardAutoStart", true)
    /** Bento keyboard: switch back to the previous keyboard (Gboard) once text is inserted or cancelled. */
    val keyboardAutoReturn = bool("voice.keyboardAutoReturn", true)
    val volumeHold = bool("voice.volumeHold", true)
    /** Key held for push-to-talk (KeyEvent keycode); Volume Down by default. */
    val holdKey = int("voice.holdKey", 25)
    val holdMillis = int("voice.holdMillis", 280)
    val haptics = bool("voice.haptics", true)
    val sounds = bool("voice.sounds", true)
    /** Device-only consent, pinned to the paired server. Blank disables automatic uploads. */
    val dictationArchive = string("voice.dictationArchive", "")
    val audioRetentionDays = int("voice.audioRetentionDays", 14)
    /** Note that "Capture thought" appends to (note id; empty = ask). */
    val thoughtNote = string("voice.thoughtNote", "")
    val separateIcons = bool("ui.separateIcons", false)

    // Assistant (Hermes's API server; its token is in SecretStore)
    val hermesUrl = string("hermes.url", "")
    val hermesName = string("hermes.name", "")
    /** The conversation the Assistant tab shows (a Hermes session id; empty = a new chat). */
    val hermesSession = string("hermes.session", "")
    /** Conversations started on this phone, newest first, comma-separated: the history lists these. */
    val hermesConversations = string("hermes.conversations", "")
    /** Where the Assistant tab's conversation was scrolled to when the user left it (ChatScroll). */
    val hermesScroll = string("hermes.scroll", "")
    /** Voice calls: "continuous" (open mic) or "tap" (tap to talk). */
    val hermesTalkMode = string("hermes.talkMode", "continuous")
    /** The model this phone asks Hermes for: its provider's slug and its name (both empty = Hermes's default). */
    val hermesModelProvider = string("hermes.modelProvider", "")
    val hermesModel = string("hermes.model", "")
    /** Reasoning effort for Hermes (HermesChoice.EFFORTS; default "low"; empty = Hermes's default). */
    val hermesEffort = string("hermes.effort", "low")
    /** Conversations a turn from this phone locked to a picked model, comma-separated (HermesChoice.forConversation). */
    val hermesLocked = string("hermes.locked", "")
    /**
     * Seconds with nobody speaking after which a call disconnects from Gemini while Hermes works (0 = never). On the
     * built-in engine (AssistantCall) 20 s is long enough to think of the next request for a task beside the one
     * running, since that call no longer leaves in the middle of one, and one said in standby is heard from its first
     * word; the shared core waits out an open turn and has yet to get the rest.
     */
    val hermesStandbySeconds = int("hermes.standbySeconds", 20)
    /** What runs a voice call: "core", the shared voice core (voice-core/), or "builtin", the Kotlin call it was ported from. */
    val hermesCallEngine = string("hermes.callEngine", "core")
    /**
     * Where a typed message goes: "main", the chat's main thread (Gemini answers or hands it to Hermes as a task,
     * as in a call), or "direct", straight into one Hermes session, one message at a time.
     */
    val hermesChatMode = string("hermes.chatMode", "main")

    // Wake word ("Pennyworth" starts a voice call with Hermes)
    val wakeWord = bool("wake.enabled", false)
    /** Not while battery saver is on or the battery is low. */
    val wakePauseOnSaver = bool("wake.pauseOnSaver", true)
    /** The score that counts as the word, in hundredths. A new key for the Pennyworth model: the Woodhouse value doesn't carry over. */
    val wakeThreshold = int("wake.threshold.v2", 70)
    /** A wake call shows a panel over other apps ([com.charles.bento.voice.WakePanel]), where Android allows it. */
    val wakePanel = bool("wake.panel", true)
    /** Set while the model loads: still set at the next launch means loading it brought Bento down. */
    val wakeLoading = bool("wake.loading", false)

    // Updates
    val autoUpdateCheck = bool("update.auto", true)
    val skippedVersion = string("update.skipped", "")
    /** The version the updater handed to the installer, until it's installed or fails. */
    val installingVersion = string("update.installing", "")

    // Wireless debugging (auto-toggle adb_wifi_enabled by explicitly trusted Wi-Fi SSIDs)
    val adbWifiAuto = bool("adb.wifiAuto", false)
    val adbWifiDisableOffWifi = bool("adb.wifiDisableOffWifi", true)
    val adbWifiKnown = Pref(
        "adb.wifiKnown",
        emptyMap<String, com.charles.bento.adb.KnownWifi>(),
        { com.charles.bento.adb.WirelessAdbPolicy.decodeKnown(sp.getStringSet("adb.wifiKnown", null)) },
    ) { e, map -> e.putStringSet("adb.wifiKnown", com.charles.bento.adb.WirelessAdbPolicy.encodeKnown(map)) }
        .also { prefs[it.key] = it }
    /** Persisted AP keys (`ssid|bssid`) muted after the user cancelled Android's trust prompt on them. */
    val adbWifiMuted = Pref(
        "adb.wifiMuted",
        emptySet<String>(),
        { sp.getStringSet("adb.wifiMuted", null)?.toSet() ?: emptySet() },
    ) { e, set -> e.putStringSet("adb.wifiMuted", set.toSet()) }
        .also { prefs[it.key] = it }

    // Onboarding
    val onboarded = bool("ui.onboarded", false)

    private fun string(key: String, def: String) = Pref(key, def, { sp.getString(key, def) ?: def }) { e, v -> e.putString(key, v) }.also { prefs[key] = it }
    private fun bool(key: String, def: Boolean) = Pref(key, def, { sp.getBoolean(key, def) }) { e, v -> e.putBoolean(key, v) }.also { prefs[key] = it }
    private fun int(key: String, def: Int) = Pref(key, def, { sp.getInt(key, def) }) { e, v -> e.putInt(key, v) }.also { prefs[key] = it }
    private fun float(key: String, def: Float) = Pref(key, def, { sp.getFloat(key, def) }) { e, v -> e.putFloat(key, v) }.also { prefs[key] = it }

    /** Free-form keys (widget configuration, per-note state). */
    fun getString(key: String): String? = sp.getString(key, null)
    fun putString(key: String, value: String?) = sp.edit().apply { if (value == null) remove(key) else putString(key, value) }.apply()

    /** Writes everything set so far to disk now (before the process exits). */
    fun flush() = sp.edit().commit()

    inner class Pref<T>(val key: String, val default: T, private val read: () -> T, private val write: (SharedPreferences.Editor, T) -> Unit) {
        private val state = MutableStateFlow(read())
        val flow: StateFlow<T> = state.asStateFlow()
        var value: T
            get() = state.value
            set(v) {
                state.value = v
                sp.edit().also { write(it, v) }.apply()
            }

        internal fun reload() { state.value = read() }
    }

    companion object {
        const val PLACEMENT_KEYBOARD_MIC = "keyboard_mic"
        const val PLACEMENT_FLOATING = "floating"
        const val PLACEMENT_OFF = "off"

        fun defaultDeviceName(context: Context): String =
            runCatching { Settings.Global.getString(context.contentResolver, Settings.Global.DEVICE_NAME) }.getOrNull()
                ?.takeIf { it.isNotBlank() }
                ?: "${Build.MANUFACTURER.replaceFirstChar(Char::uppercase)} ${Build.MODEL}"
    }
}
