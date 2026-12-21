import AppKit
import Carbon.HIToolbox

/// Arm on the second tap, so ordinary dictation never waits for the gesture.
/// The insertion may already have finished by the time the key comes up.
@MainActor
final class DictationSend {
    private let stoppedAt = ProcessInfo.processInfo.systemUptime
    private var inserted: (String, pid_t)?
    private var target: DictationSendTarget?
    private var task: Task<Void, Never>?

    func arm(makeTarget: () -> DictationSendTarget?) {
        guard target == nil, task == nil else { return }
        let elapsed = ProcessInfo.processInfo.systemUptime - stoppedAt
        guard elapsed <= HotkeyTuning.sendWindow + HotkeyTuning.holdThreshold else {
            Log.insertion.info("Return skipped: second tap arrived too late (\(Int(elapsed * 1000))ms)")
            return
        }
        guard let built = makeTarget() else {
            Log.insertion.info("Return skipped: no focused editor target")
            return
        }
        Log.insertion.info("Return armed (\(Int(elapsed * 1000))ms after stop)")
        target = built
        sendIfReady()
    }

    func didInsert(_ text: String, context: DictationContext) {
        guard let pid = context.targetPID, !context.isAssistant, !context.captureToNote,
              !context.useComposer, context.editingSession == nil,
              !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            cancel()
            return
        }
        inserted = (text, pid)
        sendIfReady()
    }

    func cancel() {
        task?.cancel()
        target?.stop()
        target = nil
        inserted = nil
    }

    private func sendIfReady() {
        guard let (text, pid) = inserted, let target else { return }
        guard target.pid == pid else {
            Log.insertion.info("Return skipped: frontmost pid changed before send")
            cancel()
            return
        }
        self.target = nil
        task = Task { @MainActor in
            defer { target.stop() }
            // Cmd-V being posted is not a receipt. Some editors take a few
            // frames to expose the pasted words at the caret.
            let deadline = ContinuousClock.now + .seconds(1)
            while ContinuousClock.now < deadline {
                guard !Task.isCancelled else { return }
                guard target.valid else {
                    Log.insertion.info("Return skipped: editor activity or focus invalidated send")
                    return
                }
                if target.hasTextAtCaret(text) {
                    if !Task.isCancelled, target.valid, ContinuousClock.now < deadline {
                        await target.pressReturn()
                        Log.insertion.info("Return posted after verified dictation")
                    }
                    return
                }
                try? await Task.sleep(nanoseconds: 30_000_000)
            }
            Log.insertion.info("Return skipped: could not verify dictation at the caret")
        }
    }
}

@MainActor
protocol DictationSendTarget {
    var pid: pid_t { get }
    var valid: Bool { get }
    func hasTextAtCaret(_ text: String) -> Bool
    func pressReturn() async
    func stop()
}

@MainActor
struct FocusedEditor: DictationSendTarget {
    let pid: pid_t
    private let activity: SelectionActivity

    init?() {
        guard !SecureInput.isActive, let app = NSWorkspace.shared.frontmostApplication,
              app.processIdentifier != ProcessInfo.processInfo.processIdentifier else { return nil }
        pid = app.processIdentifier
        activity = SelectionActivity(targetPID: pid)
    }

    var valid: Bool { activity.valid }
    func stop() { activity.stop() }

    func hasTextAtCaret(_ text: String) -> Bool {
        OutputSelection.confirmsDictation(text, targetPID: pid)
    }

    func pressReturn() async {
        // Give web frameworks a beat to commit an AX/paste input event before Enter arrives.
        try? await Task.sleep(nanoseconds: 40_000_000)
        _ = await KeyboardSelection.key(CGKeyCode(kVK_Return), flags: [], permitted: { activity.valid })
    }
}
