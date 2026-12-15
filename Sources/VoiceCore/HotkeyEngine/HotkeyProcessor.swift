// Copyright 2026 Google LLC
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     https://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

import Foundation

/// The pure hotkey grammar:
///
///   hold ≥ 0.3s            → push-to-talk: key-up finalizes
///   single tap             → hands-free after the double-tap window
///   tap, press and hold    → push-to-talk: second key-up finalizes
///   Esc                    → cancel
///   other key < 1s held    → accidental chord, silent abort
///
/// Recording ALWAYS starts on the first key-down (`.begin`) so no audio is ever
/// lost while the grammar disambiguates. Between the taps of a double-tap the
/// session keeps recording.
///
/// Pure and clock-free: callers pass monotonic timestamps; timers are returned as
/// effects and fed back in as `.doubleTapTimeout`. Exhaustively unit-tested.
public struct HotkeyProcessor {
    public enum Event: Equatable, Sendable {
        case hotkeyDown
        case hotkeyUp
        case escDown
        case otherKeyDown
        /// Space pressed while the hotkey is physically held — the timing-free
        /// hands-free gesture ("hold, tap Space, let go").
        case spaceLock
        /// The double-tap window expired (fed back by the timer the caller armed).
        case doubleTapTimeout
    }

    public struct Effects: Equatable, Sendable {
        public var intents: [HotkeyIntent] = []
        /// Arm the double-tap timer to fire after this many seconds (nil = leave as-is).
        public var armTimer: TimeInterval?
        public var disarmTimer = false
    }

    public enum Phase: Equatable, Sendable {
        case idle
        /// Key physically down, classification pending (hold vs tap).
        case pressed(downAt: TimeInterval, sessionStartAt: TimeInterval)
        /// First short tap released; waiting for a possible second tap. Still recording.
        case pendingSecondTap(releasedAt: TimeInterval, sessionStartAt: TimeInterval, singleTap: Bool)
        /// Second press of tap-hold. Its release always ends the recording.
        case pushToTalk(sessionStartAt: TimeInterval)
        /// Hands-free.
        case locked
    }

    public private(set) var phase: Phase = .idle

    // Stopping finalizes immediately. Remember the gesture separately so a
    // single tap never delays transcription or leaves a phantom session.
    private var stopDown: TimeInterval?
    private var sendDown: TimeInterval?

    mutating func interruptStopGesture() {
        stopDown = nil
        sendDown = nil
    }

    /// Snap back to idle after the coordinator REFUSES a begin (secure field,
    /// busy) — otherwise a Space-lock on the phantom session strands the grammar
    /// in .locked and silently eats the next dictation attempt.
    public mutating func reset() {
        interruptStopGesture()
        phase = .idle
        swallowNextUp = false
    }
    /// When off, a short tap hints immediately and never arms the double-tap
    /// window — for users who find tap-tap colliding with quick holds.
    /// Default OFF since dogfood: firm taps routinely exceed the hold threshold,
    /// misreading tap-tap as hold→finalize. Space-while-holding replaced it.
    public var doubleTapLockEnabled = false
    /// The fork's default. Legacy hold/double-tap behaviour remains available
    /// when disabled, without changing existing persisted doubleTapLock values.
    public var singleTapHandsFreeEnabled = true
    /// True while the hotkey is physically down (the Space-lock gesture window).
    public var isKeyHeld: Bool {
        if case .pressed = phase { return true }
        if case .pushToTalk = phase { return true }
        return false
    }
    /// True whenever a dictation session is in flight from the hotkey's perspective —
    /// the event tap uses this to decide whether to intercept Esc.
    public var isSessionActive: Bool { phase != .idle }
    /// When set, the next key-up of the hotkey belongs to an already-classified press
    /// (lock stop, cancel, abort) and must be swallowed without effects.
    private var swallowNextUp = false

    public init() {}

    public mutating func handle(_ event: Event, at now: TimeInterval) -> Effects {
        var fx = Effects()
        switch (phase, event) {

        // MARK: idle
        case (.idle, .hotkeyDown):
            if let stopDown, !swallowNextUp, now - stopDown <= HotkeyTuning.sendWindow {
                self.stopDown = nil
                sendDown = now
                break
            }
            interruptStopGesture()
            phase = .pressed(downAt: now, sessionStartAt: now)
            swallowNextUp = false
            fx.intents = [.begin]

        case (.idle, .hotkeyUp):
            if let sendDown {
                self.sendDown = nil
                if now - sendDown < HotkeyTuning.holdThreshold {
                    fx.intents = [.sendAfterInsert]
                }
            }
            // Residual up from a press we already classified (lock stop, cancel…).
            swallowNextUp = false

        case (.idle, .escDown), (.idle, .otherKeyDown):
            interruptStopGesture()
        case (.idle, _):
            break

        // MARK: pressed (key down, disambiguating)
        case (.pressed(let downAt, let startAt), .hotkeyUp):
            if swallowNextUp {
                swallowNextUp = false
                break
            }
            if now - downAt >= HotkeyTuning.holdThreshold {
                phase = .idle
                fx.intents = [.finalize]
            } else if singleTapHandsFreeEnabled || doubleTapLockEnabled {
                phase = .pendingSecondTap(releasedAt: now, sessionStartAt: startAt, singleTap: singleTapHandsFreeEnabled)
                fx.armTimer = HotkeyTuning.doubleTapWindow
            } else {
                phase = .idle
                fx.intents = [.shortTapHint]
            }

        case (.pressed, .escDown):
            phase = .idle
            swallowNextUp = true
            fx.intents = [.cancel]

        case (.pressed(_, let startAt), .otherKeyDown):
            if now - startAt < HotkeyTuning.interruptionWindow {
                phase = .idle
                swallowNextUp = true
                fx.intents = [.abortAccidental]
            }
            // After the window: user is deliberately chording/typing mid-hold — keep going.

        case (.pressed, .spaceLock):
            // Hold + tap Space = hands-free, no timing window. The fn release that
            // follows belongs to this gesture and must not finalize.
            phase = .locked
            swallowNextUp = true
            fx.intents = [.lockIn]

        case (.pressed, .hotkeyDown), (.pressed, .doubleTapTimeout):
            break

        // MARK: pendingSecondTap (short tap released, still recording)
        case (.pendingSecondTap(let releasedAt, let startAt, let singleTap), .hotkeyDown):
            fx.disarmTimer = true
            if !singleTap {
                phase = .locked
                swallowNextUp = true
                fx.intents = [.lockIn]
            } else if now - releasedAt <= HotkeyTuning.doubleTapWindow {
                phase = .pushToTalk(sessionStartAt: startAt)
            } else {
                // A delayed timer must not turn a late stop into a double-tap.
                stopDown = now
                phase = .idle
                swallowNextUp = true
                fx.intents = [.finalize]
            }

        case (.pendingSecondTap(_, _, let singleTap), .doubleTapTimeout):
            phase = singleTap ? .locked : .idle
            fx.intents = singleTap ? [.lockIn] : [.shortTapHint]

        case (.pendingSecondTap, .escDown):
            phase = .idle
            fx.intents = [.cancel]
            fx.disarmTimer = true

        case (.pendingSecondTap(_, let startAt, let singleTap), .otherKeyDown):
            phase = singleTap ? .locked : .idle
            fx.disarmTimer = true
            fx.intents = singleTap ? [.lockIn]
                : [now - startAt < HotkeyTuning.interruptionWindow ? .abortAccidental : .cancel]

        case (.pendingSecondTap, .hotkeyUp):
            swallowNextUp = false

        case (.pendingSecondTap, .spaceLock):
            break // key not held — Space types normally

        // MARK: second press → push-to-talk
        case (.pushToTalk, .hotkeyUp):
            phase = .idle
            fx.intents = [.finalize]

        case (.pushToTalk, .escDown):
            phase = .idle
            swallowNextUp = true
            fx.intents = [.cancel]

        case (.pushToTalk, .spaceLock):
            phase = .locked
            swallowNextUp = true
            fx.intents = [.lockIn]

        case (.pushToTalk, .hotkeyDown), (.pushToTalk, .doubleTapTimeout), (.pushToTalk, .otherKeyDown):
            break

        // MARK: locked (hands-free)
        case (.locked, .hotkeyDown):
            stopDown = now
            phase = .idle
            swallowNextUp = true
            fx.intents = [.finalize]

        case (.locked, .escDown):
            phase = .idle
            fx.intents = [.cancel]

        case (.locked, .hotkeyUp):
            swallowNextUp = false

        case (.locked, .otherKeyDown), (.locked, .doubleTapTimeout), (.locked, .spaceLock):
            break
        }
        return fx
    }
}
