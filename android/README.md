# Bento for Android

Bento for phones and tablets syncs notes and tasks with your Macs through the same
`bento-sync` server. It includes home screen widgets, dictation and meeting notes.
The app uses Kotlin and Jetpack Compose (Glance for the widgets) and runs on Android 12+.

## Finding your way around

Switch between Notes, Tasks, Library, Voice and Hermes at the bottom of the screen.
On wider screens the tabs move to the left, with Settings pinned at the bottom.
On a phone, tap the gear at the top of any main tab.

Try searching Settings for “Gboard”, “lowercase” or “WhatsApp”.
Wide tablets show each page beside the settings list. You can also open **Mic button**
and **Output style** directly from Voice. Back takes you to where you started.

Bento keeps dictation audio for 30 days by default. Settings → Dictation can
[archive existing and future recordings](../docs/DICTATION_ARCHIVE.md) with their transcripts
on your own server using your existing sync credentials. Uploads are opt-in per device.

## Layout

```
android/
  core/   pure Kotlin/JVM, unit tested without a device
    json/       JSONValue (the Mac's opaque meta/fields, Apple-compatible canonical JSON)
    sync/       CollectionSync (an engine as the transport sees it) and SyncConnection
                (WebSocket with reconnect, REST polling fallback, one-shot REST sync)
    notes/      TextMerge, MarkdownParser/Commands, Note, the Notes SyncEngine (heads,
                three-way merge, conflicted copies): a line-by-line port of Sources/Notes
    fielddoc/   field-clock documents and their engine (Todo and voice collections)
    todo/       TodoDoc accessors, queries, quick-add and date parsers, TodoActions
    voicesync/  the `voice` collection: dictionary entries, instructions, modes
    assistant/  the Hermes API client (sessions, streamed turns), the chat transcript, Markdown
                for reading, and live/: voice calls on Gemini Live and typed chats on a Gemini text
                model that hand requests to Hermes (CoreCall and CoreChat host the shared voice
                core; AssistantCall is the Kotlin call it replaces)
    voicecore/  the shared voice core (voice-core/ at the repo's root) in QuickJS
    voice/      Gemini transcription (batch + live), Qwen streaming, cleanup, validation, voice edits,
                history and crash recovery, meetings; wake/: the "Pennyworth" wake word detector
  app/    the Android app
    settings/   Prefs, SecretStore (Android Keystore), Pairing (bento://pair QR links)
    sync/       SyncHub: live while Bento is in use, WorkManager in the background
    voice/      DictationController, AudioCapture, VoiceService (microphone FGS), WakeWord,
                BentoAccessibilityService + DictationOverlay (bubble, held Volume Down,
                text insertion), CaptureActivity + Quick Settings tile
    keyboard/   the voice-first keyboard (InputMethodService)
    assistant/  AssistantController (the main thread: typed chat and calls), the call's audio (echo-cancelled, speaker or headset)
    widget/     Glance widgets: notes, one note, tasks, capture
    update/     self-update from GitHub releases tagged android-v*
    ui/         Compose screens
```

The sync protocol is `docs/SYNC_PROTOCOL.md`. Everything that decides how documents merge
lives in `core` and mirrors the Swift code, so a Mac and the phone merging the same two
versions get the same text; `core`'s tests include vectors generated from the Swift code.

## Build

Needs JDK 17+ and the Android SDK (platform `android-37.2`, build-tools 36+). On a machine
without Android Studio, `~/android-toolchain/env.sh` scopes `JAVA_HOME`, `ANDROID_HOME` and
Gradle to one command (the setup is the `android-cli-toolchain` skill):

```sh
cd android
~/android-toolchain/env.sh gradle :core:test             # unit + sync tests (starts server/target/release/bento-sync when built)
~/android-toolchain/env.sh gradle :app:assembleDebug     # app/build/outputs/apk/debug/app-debug.apk
~/android-toolchain/env.sh adb install -r app/build/outputs/apk/debug/app-debug.apk
```

`./gradlew` works too where Gradle can be downloaded. The core sync tests run against the
real server when it's built (`cd server && cargo build --release`) and are skipped otherwise.
The Gemini end-to-end tests run when `GEMINI_API_KEY` is set.

## Release

```sh
scripts/release-android.sh 0.1.0            # from a clean main that matches origin
scripts/release-android.sh 0.1.0 --dry-run  # build and sign into dist/ only
```

It tests, builds and signs the APK with the keystore in
`~/.config/bento/android-signing.properties` (outside the repo; every release must use the
same key, or phones can't update in place), tags `android-v0.1.0` and uploads
`Bento-0.1.0.apk` to a GitHub release marked not-latest, so the Mac's releases keep the
"Latest" badge and the Homebrew updater is unaffected. Phones find it when Bento opens or
with their daily check, and ask **Update Bento?**.

Updates go through `PackageInstaller` sessions. The first one asks Android to allow installs
from Bento. After that, Bento holds `UPDATE_PACKAGES_WITHOUT_USER_ACTION`, so Android 12+ can
install its own updates without the installer's confirmation screen; Bento then posts "Bento
x.y.z is installed". The update that first brings this permission still asks once, since the
version doing the installing doesn't have it yet. Play Protect still checks every APK, and
for one it hasn't seen before it may offer to scan it or send it to Google, the first install
from a browser or file manager especially. No app code removes that. A Play-distributed build
is known to Play Protect from the start. Android developer verification registers the
developer and package rather than exempting an APK from scanning. Since 30 September 2026 it
covers installs from participating stores in Brazil, Indonesia, Singapore and Thailand; Google
plans to extend it to all apps on certified phones in 2027, after which an unregistered Bento
installs only through Android's advanced install flow or `adb`.

## Setting up a phone

1. Install the APK from the latest `android-v*` release (allow installs from your browser
   or file manager once).
2. On the Mac, open **Bento Settings → Notes → Pair Android Phone…**. On Android, open
   **Settings → Sync & pairing → Scan pairing code**. The code carries the server, the
   sync token and, if you tick it, the Gemini API key.
3. Open **Voice → Finish setup**. Allow microphone access and turn on **Accessibility →
   Bento dictation** for the floating mic and hold to talk. On ColorOS, allow background
   activity to keep sync and dictation running.
   Android 13+ greys out the
   accessibility switch for an APK opened from a browser or file manager ("restricted
   settings"; signing doesn't matter). Tap the greyed entry once and close the notice ("App
   was denied access" on 15+, "Restricted setting" before), then App info → ⋮ → **Allow
   restricted settings**, then turn the switch on. The checklist detects each step and walks
   through it. Updates through Bento keep it (its session install doesn't add the
   restriction, nor does `adb install`); on Android 13/14, opening a newer APK from a file
   manager brings the restriction back.
4. Optional: add the widgets, the **Capture thought** Quick Settings tile, the Bento
   keyboard, or turn on **Separate icons** and point the Snap Key at **Bento Dictate**.

## Dictating into another app

Tap the floating or docked mic to start. Tap the tick to insert and review, the paper plane
to **accept and submit** in one tap, or × to cancel. The tick stays over the mic. The plane
sits below it when there’s room, or beside it when docked.

With the keyboard closed, **Float** and **Dock or float** show a split mic when Bento
recognises two side-by-side chat inputs. Tap **Left** or **Right** to start in that pane.
Bento outlines the selected field and keeps the tick under your thumb. Closing a pane
brings back the single mic.

After the tick, tap the mic to add more, the pencil to edit by voice, the curved arrow to
undo or the app’s submit action to send. The controls close after eight seconds or when
you tap ×.

Enter uses the focused field’s keyboard action. In WhatsApp, Bento can tap the chat’s Send
button. In T3 Code, software Enter adds a line, so Bento uses the composer’s Send, Queue
or Steer button when it recognises the English label. Bento checks the complete draft in
the original field before submitting. If the field changes while transcription finishes,
the paper plane copies the result to the clipboard instead. If Bento can’t confirm the
insertion or find a submit action, check the draft and use the app’s own controls.
Changing the suggestion in an empty T3 Code field doesn’t count as editing the draft.

If T3 Code briefly hides the editor, Bento waits up to 600 ms for the same editor to return.
If Bento loses the field, it copies your dictation and offers **Insert here** for 15 seconds.
Check the highlighted message field, then tap **Insert here** or the clipboard icon at the mic.
This inserts a draft. Sending it requires a separate tap.

Under Settings → Output style, choose a default or pick an app. Lowercase keeps punctuation.
Casual also drops a single final full stop. Both run locally on new dictation with the bubble,
held key or Bento keyboard, even with cleanup off. With the keyboard closed you can also
long-press the mic to change that app’s style.

## Hermes

The Hermes tab talks to Hermes's API server (the gateway's `api_server` platform), the
same one Open WebUI-style clients use: a Hermes conversation is a session, a message to it is
`POST /api/sessions/{id}/chat/stream`, and stopping one closes the stream (Hermes interrupts the
agent) and calls `POST /v1/runs/{run}/stop`. Serve it only on your tailnet: bind
`API_SERVER_HOST` to the machine's Tailscale address, or to loopback behind
`tailscale serve`, never a public interface or tunnel. The phone needs the address and
`API_SERVER_KEY`, kept in the Keystore-backed store. The key rides on every request, so
plain http is accepted only for tailnet, LAN and loopback addresses; anything else must be
https. Enter them under Settings → Hermes, or scan a code made on Hermes's machine (Settings
→ Hermes → Scan Hermes code). Prefer scanning to opening the link: an opened link passes
through Android's activity manager, which can log it, key included.

```sh
scripts/hermes-phone-link    # on the Hermes machine: a QR code (with qrencode) or the link
```

Typed or spoken, the conversation on the tab is a main thread. Gemini answers what it knows
and hands the rest to Hermes as tasks, each in a Hermes session of its own and several at once,
so nothing waits for Hermes: you can type the next message while a task runs. Typed, that is a
chat on `gemini-4-neon` over the Gemini API with the paired key (`CoreChat`, the shared voice
core's `medium: "text"`, see voice-core/README.md); spoken, a call on Gemini Live. Both run the
same logic, so a follow-up continues its task, an answer goes to the task that asked, and
"what's running?" or "cancel the taxi" work either way. In the chat a strip above the composer
shows what's in flight, with a Done chip for the rest; a chip opens the task's live Hermes
conversation and its Cancel button. Hermes's reply joins the chat in full under the task's
name, and Gemini gets a note of it for your questions, so it doesn't repeat it. The send
button is never blocked by a task; while Gemini is writing, the empty field's button stops it.

The main thread isn't a Hermes session: its lines (yours, Gemini's and the tasks' replies) are
kept in the app's files and come back when the app restarts, until New chat. Each task's
session is in the conversation list. Opening a conversation from the list makes that Hermes
session the conversation on screen, and typing there goes straight into it, one message at a
time, as all typed messages did before. Settings → Hermes → Typed messages switches every new
chat back to that ("Straight to Hermes"), which is also what happens without a Gemini key. A
chat and a call are separate main threads: a call continues the conversation on screen but
starts its own tasks, so it doesn't start while a chat's task is running, and after an app
restart a follow-up to an earlier task starts a new one, with the conversation as reference.
Tasks run while Bento is open: leaving it for long lets Android close their connection, which
stops them, as it did a typed message before.

Voice calls run on Gemini Live (`gemini-4-live`) over the Gemini API with the paired key.
The call's logic is the shared voice core (`voice-core/` at the repo's root, the code the web
page at voice.charlesnchr.com runs): the build copies `voice-core/dist/voice-core.js` into the
APK's assets, QuickJS runs it, and `CoreCall` gives it the phone's sockets, microphone, speaker
and Hermes. So a change to how calls behave is made in `voice-core/src`, tried on the web page,
and reaches the phone with the rebuilt bundle. With the core, saying "stop" cuts a reply short,
"goodbye" hangs up, Gemini answers what it knows without Hermes, and a connection lost to the
network resumes the session. Settings → Hermes → Call engine switches back to the Kotlin call
the core was ported from (`AssistantCall`, with the Mac's call setup,
`helper/gemini_live_setup.json`, in phone wording), kept until the core has proved itself.
Either way, Gemini supervises Hermes tasks as sub-agents:
a new request starts a task in a Hermes session of its own, with the user's own transcribed
words for that turn, and several run at once. Tasks are named by what they're about (Gemini's
`label`, or a few of the user's words), never numbered, so Gemini talks about "the Pennyworth
training" rather than "task one". A follow-up (more on the same thing, a correction, an answer
to Hermes's question) passes the task's name as `task` and goes into that task's session, so
Hermes has what it did; a task still working takes it once its current request is done. When
Hermes's reply asks the user something, the task waits for their answer, and a "yes" Gemini
sends without naming a task goes to the task whose question was heard last. The call is
non-blocking, so Bento answers "started" at once and the conversation goes on; Hermes's reply
comes back to the same call when it finishes, at the next pause, and joins the chat. A result
never goes in while the user is speaking, a call of theirs is settling or Gemini owes them a
reply, so it can't push a new request aside. `list_tasks`, `check_task` and `cancel_task` let
Gemini give a short overview of what's in flight, report one task's progress or result, and
cancel one; Bento answers them itself. The call bar shows what's in flight as one line of
chips (running, or waiting for the user's answer), with a Done chip at its end that opens the
finished work; a chip opens the task's live Hermes conversation, its latest step and a Cancel
button. Only what needs the user (an approval) and Hermes's replies go into the chat,
and a reply's label opens its task. Each task's session joins the conversation list; the
call's transcript and the tasks' replies stay in the chat on screen, are what a typed
follow-up there hears as reference, and aren't stored by Hermes. After the call a reply's
label opens its session in a sheet, leaving the chat as it is.
Gemini Live transcribes the user only once they stop speaking, so the audio it hears also
goes to `gemini-transcribe-live-1`, whose running guess shows in a faint bubble while
they talk. Gemini Live's transcript replaces the bubble and is the only one Hermes gets.
A call continues the conversation on screen (Gemini gets a recap, `helper/live_resume.json`),
runs in a microphone foreground service, uses the voice-call microphone with echo
cancellation and plays through a headset or the loudspeaker. Open mic or tap to talk is a
setting; speaking over Gemini interrupts it but cancels no task, End call (also in the
notification) and phone calls end the voice call while leaving already-dispatched Hermes
sessions running while Bento stays alive (their results still land in the chat and session
history; cancel an individual task from its sheet). When only Hermes is
left to wait for, the call leaves Gemini after a quiet spell and comes back when the user
starts talking (by the microphone's level; the words that woke it go to the new session) or
with the first result; results whose session has gone go in as a turn. Hermes's approval prompts offer Allow once, Allow for
this request (Hermes scopes a streamed turn's approvals to its run) and Deny.

## Wake word

Settings → Wake word → **Listen for “Pennyworth”** starts a voice call with Hermes in a new chat
when you say the word, hands-free and with the screen off. The model is LiveKit WakeWord v2
(`pennyworth.onnx` in `app/src/main/assets/wakeword`, trained in the home-assistant repo) on ONNX
Runtime, at a threshold of 0.7 (the Sensitivity slider moves it). The Echo answers to “Woodhouse”,
so the phone has its own word: the model fires on 0.1% of synthetic “Woodhouse” clips. The words
after “Pennyworth” go to Gemini once the call connects, the call is open mic whatever the talk
mode, and it hangs up after 15 s with nothing said and no task running.

Hearing the word buzzes the phone (with Haptics on) and plays the start sound (with Sounds on).
Outside Bento, `WakePanel` shows a card at the bottom of the screen until just after the call ends:
the call's state, what you're saying and the spoken reply, with End and Open. It's a window over
other apps once "Display over other apps" is allowed (Settings → Wake word → Show it on screen asks
for it), else an accessibility overlay when the accessibility service is on, placed above the
keyboard. It never shows while the phone is locked; there, the call's notification carries the
latest words, as the lock screen's settings allow. Android's own Settings hide every app's overlays,
so it doesn't show over them either.

Battery: the main cost is the open microphone itself. While an app records, Android's audio server
keeps the processor awake, so the phone doesn't deep-sleep while it listens (only the system's own
hotword hardware avoids that, and apps can't use it). On top of that the model only runs while
there's sound: `WakeDetector` keeps the room's noise floor and starts the model, with the 2 s
before, when a frame is 6 dB above it, so a quiet room costs a 160 ms read and an RMS. On a desktop
core a model step takes 0.6 ms per 80 ms of audio; the log reports the phone's figure and how much
of the time it ran (`adb logcat -s BentoVoice`, every 30 minutes). It pauses while battery saver is
on or the battery is low (a setting), and lets go of the microphone during calls, dictation and
meetings. The Quick Settings tile and the notification's Turn off switch it off.

It runs in Bento's microphone service, so Android shows the microphone in use. Android starts that
service only while Bento is in the foreground or its accessibility service is on; after a reboot
without the accessibility service, a notification asks to open Bento. Debug builds can feed it a
WAV: `adb push x.wav /sdcard/Android/data/com.charles.bento/files/` and `adb shell am broadcast -a
com.charles.bento.debug.WAKE --es file x.wav -p com.charles.bento`. `core`'s tests check the Kotlin
runtime against LiveKit's Python client on the same audio.


## Qwen for English dictation

Keep the Gemini key for fallback, then open Settings → Dictation → Qwen Flash Message.
Enter the Singapore workspace ID and DashScope key and tap **Use Qwen**. This device
now streams dictation audio and dictionary terms to Alibaba Cloud. The key stays
encrypted on the device. Disable **Use Qwen for English dictation** to switch back
to Gemini without removing the key. The Voice history shows which model transcribed
each recording. Incomplete streams fall back to Gemini uploads. Voice edits, meetings,
calls and optional cleanup still use Gemini.
