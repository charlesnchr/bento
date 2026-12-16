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
import Testing
@testable import VoiceCore

/// Serialized: `FileLayout.overrideRoot` is process-wide, and each test points
/// it at its own sandbox for the duration of the test.
@MainActor
@Suite(.serialized) final class DictationCoordinatorTests {

    // MARK: Fakes

    final class FakeCapture: AudioCapturing {
        var onLevel: ((Float) -> Void)?
        var onDeviceChange: ((String) -> Void)?
        var onWriteFailure: (() -> Void)?
        var onEngineDied: ((String) -> Void)?
        var startError: Error?
        var result = AudioCaptureResult(framesWritten: 16_000, durationSeconds: 1.0)
        private(set) var started = false
        private(set) var stopCount = 0

        /// Held so tests can assert the coordinator wires (or deliberately does
        /// not wire) a live sink, and can feed synthetic PCM through it.
        private(set) var pcmSink: (@Sendable (Data) -> Void)?

        func start(writingTo url: URL, pcmSink: (@Sendable (Data) -> Void)?) throws {
            if let startError { throw startError }
            self.pcmSink = pcmSink
            started = true
        }
        func stop() async -> AudioCaptureResult {
            stopCount += 1
            return result
        }
    }

    struct FakeTranscription: TranscriptionServicing {
        var result: Result<TranscriptionResult, TranscriptionError> =
            .success(TranscriptionResult(rawTranscript: "raw", cleanedTranscript: "clean", modelID: "test"))
        /// Simulates a slow round-trip so tests can act mid-flight.
        var delayNanos: UInt64 = 0
        func transcribe(audioURL: URL, durationSeconds: Double, context: DictationContext) async throws -> TranscriptionResult {
            if delayNanos > 0 {
                try? await Task.sleep(nanoseconds: delayNanos)
            }
            switch result {
            case .success(let r): return r
            case .failure(let e): throw e
            }
        }
    }

    final class FakeInserter: TextInserting {
        var outcome: InsertionOutcome = .inserted
        private(set) var insertedText: String?
        private(set) var insertedContext: DictationContext?
        func insert(_ text: String, context: DictationContext) async -> InsertionOutcome {
            insertedText = text
            insertedContext = context
            return outcome
        }
    }

    private var capture: FakeCapture!
    private var inserter: FakeInserter!
    private var fakeNow = Date()
    private let sandbox: URL

    init() {
        // Never touch the user's real recordings from tests.
        sandbox = FileManager.default.temporaryDirectory
            .appendingPathComponent("bento-voice-tests-\(UUID().uuidString)", isDirectory: true)
        FileLayout.overrideRoot = sandbox
    }

    deinit {
        FileLayout.overrideRoot = nil
        try? FileManager.default.removeItem(at: sandbox)
    }

    private func makeCoordinator(
        transcription: FakeTranscription = FakeTranscription(),
        noiseHandling: Bool = false,
        secureInput: Bool = false
    ) -> DictationCoordinator {
        capture = FakeCapture()
        inserter = FakeInserter()
        fakeNow = Date()
        let coordinator = DictationCoordinator(
            audioFactory: { [capture] in capture! },
            transcription: transcription,
            insertion: inserter,
            now: { [weak self] in self?.fakeNow ?? Date() },
            // Explicit, never read from UserDefaults: a developer with the
            // experiment switched on must not get different test results.
            noiseHandlingEnabled: { noiseHandling },
            // Never read the host's real secure-input state: it is system-wide,
            // and a stuck loginwindow or Terminal's Secure Keyboard Entry would
            // fail every begin-a-session test for reasons unrelated to the code.
            secureInputActive: { secureInput }
        )
        lastCoordinator = coordinator
        return coordinator
    }

    private var lastCoordinator: DictationCoordinator?

    /// Drain the deferred engine start (begin queues it one main-actor tick out
    /// so the pill can paint before the engine blocks — the latency fix).
    private func pump() async {
        for _ in 0..<8 { await Task.yield() }
    }

    private func settle() async {
        // Drain the finalize Task chain — poll for a terminal state rather than a
        // fixed yield count (which flaked under cold-start scheduling variance).
        for _ in 0..<200 {
            if lastCoordinator?.state.isTerminal ?? true { return }
            await Task.yield()
            try? await Task.sleep(nanoseconds: 2_000_000)
        }
    }

    @MainActor
    final class FakeTarget: DictationSendTarget {
        var pid: pid_t = 42
        var valid = true
        var received: [String] = []
        var returns = 0
        var ready = true
        func hasTextAtCaret(_ text: String) -> Bool { received.append(text); return ready }
        func pressReturn() async { returns += 1 }
        func stop() { valid = false }
    }

    private func stopHandsFree(target: FakeTarget, outcome: InsertionOutcome = .inserted,
                               context: DictationContext = DictationContext(targetPID: 42)) async -> DictationCoordinator {
        let c = makeCoordinator()
        c.makeSendTarget = { target }
        inserter.outcome = outcome
        c.handle(.begin, context: context)
        await pump()
        c.handle(.lockIn)
        c.handle(.finalize)
        return c
    }

    @Test func sendBeforeOrAfterInsert() async {
        for fast in [false, true] {
            let target = FakeTarget()
            let c = await stopHandsFree(target: target)
            if fast { await settle() }
            #expect(target.returns == 0)
            #expect(c.handle(.sendAfterInsert))
            await settle()
            await pump()
            #expect(c.state == .done(.inserted))
            #expect(target.received == ["clean"])
            #expect(target.returns == 1)
            c.handle(.sendAfterInsert)
            await pump()
            #expect(target.returns == 1)
        }
    }

    @Test func sendWaitsForSlowEditorAndPressesReturnOnce() async throws {
        let target = FakeTarget()
        target.ready = false
        let c = await stopHandsFree(target: target)
        c.handle(.sendAfterInsert)
        await settle()
        try await Task.sleep(for: .milliseconds(500))
        #expect(target.returns == 0)
        target.ready = true
        for _ in 0..<30 where target.valid { try await Task.sleep(for: .milliseconds(10)) }
        #expect(target.returns == 1)
        #expect(!target.valid)
    }

    @Test func sendRequiresSuccessfulInsertionInTheSameEditor() async {
        for outcome in [InsertionOutcome.frontmostChanged, .blockedSecureField, .fellBackToClipboard, .inserted] {
            let target = FakeTarget()
            if outcome == .inserted { target.pid = 99 }
            let c = await stopHandsFree(target: target, outcome: outcome)
            c.handle(.sendAfterInsert)
            await settle()
            await pump()
            #expect(target.returns == 0)
            #expect(!target.valid)
        }
    }

    @Test func sendStopsOnActivityAndCancellation() async {
        let target = FakeTarget()
        target.ready = false
        let c = await stopHandsFree(target: target)
        c.handle(.sendAfterInsert)
        await settle()
        await pump()
        #expect(!target.received.isEmpty)
        #expect(target.returns == 0)
        target.valid = false
        target.ready = true
        try? await Task.sleep(nanoseconds: 50_000_000)
        #expect(target.returns == 0)

        let cancelled = FakeTarget()
        let next = await stopHandsFree(target: cancelled)
        next.handle(.sendAfterInsert)
        next.handle(.cancel)
        await pump()
        #expect(cancelled.returns == 0)
        #expect(!cancelled.valid)
    }

    @Test func sendIgnoresOtherDestinations() async {
        for key in [\DictationContext.isAssistant, \.captureToNote, \.useComposer] {
            var context = DictationContext(targetPID: 42)
            context[keyPath: key] = true
            let target = FakeTarget()
            let c = await stopHandsFree(target: target, context: context)
            c.handle(.sendAfterInsert)
            await settle()
            await pump()
            #expect(target.returns == 0)
        }
    }

    // MARK: Tests

    /// Releasing the key mid-word must not clip the ending: capture carries
    /// past key-up while speech is still present, then stops once it's quiet.
    @Test func stillSpeakingAtKeyUpCarriesCapture() async {
        let c = makeCoordinator()
        c.handle(.begin)
        await pump()
        capture.onLevel?(0.6) // mid-word at the moment of release
        await pump()
        c.handle(.finalize)
        await pump()
        #expect(capture.stopCount == 0, "still talking — the mic stays open")
        capture.onLevel?(0.0) // they finish
        await settle()
        #expect(capture.stopCount == 1)
        #expect(c.state == .done(.inserted))
    }

    /// The common case pays nothing: a quiet release stops immediately.
    @Test func quietReleaseStopsImmediately() async {
        let c = makeCoordinator()
        c.handle(.begin)
        await pump()
        capture.onLevel?(0.01)
        await pump()
        c.handle(.finalize)
        await pump()
        #expect(capture.stopCount == 1, "already quiet — no carry-over latency")
    }

    @Test func happyPathInserts() async {
        let c = makeCoordinator()
        c.handle(.begin)
        await pump()
        #expect(c.state == .recording(locked: false))
        #expect(capture.started)

        c.handle(.finalize)
        await settle()
        #expect(c.state == .done(.inserted))
        #expect(inserter.insertedText == "clean")
        #expect(c.lastResult == "clean")
        #expect(c.lastDictation?.text == "clean")
    }

    /// Capture Thought to Note: a supplied context reaches the inserter intact, which
    /// routes the transcript to the note instead of the frontmost app.
    @Test func captureContextReachesTheInserter() async {
        let c = makeCoordinator()
        var context = DictationContext()
        context.captureToNote = true
        #expect(c.handle(.begin, context: context))
        c.handle(.lockIn)
        await pump()
        #expect(c.state == .recording(locked: true))
        c.handle(.finalize)
        await settle()
        #expect(c.state == .done(.inserted))
        #expect(inserter.insertedText == "clean")
        #expect(inserter.insertedContext?.captureToNote == true)
        #expect(c.lastResult == "clean")
        #expect(c.lastDictation == nil)
    }

    @Test func lockInMarksHandsFree() async {
        let c = makeCoordinator()
        c.handle(.begin)
        c.handle(.lockIn) // arrives during warming — latched, applied on engineStarted
        await pump()
        #expect(c.state == .recording(locked: true))
    }

    @Test func zeroFramesOnRealHoldIsNoAudioFailure() async {
        let c = makeCoordinator()
        c.handle(.begin)
        capture.result = AudioCaptureResult(framesWritten: 0, durationSeconds: 0)
        fakeNow += 2.0 // a deliberate 2s hold with zero buffers = engine race (F21)
        c.handle(.finalize)
        await settle()
        #expect(c.state == .failed(.noAudio))
        #expect(inserter.insertedText == nil)
    }

    @Test func zeroFramesOnQuickBlipIsSilent() async {
        let c = makeCoordinator()
        c.handle(.begin)
        capture.result = AudioCaptureResult(framesWritten: 0, durationSeconds: 0)
        c.handle(.finalize) // released almost immediately — first buffer never landed
        await settle()
        #expect(c.state == .done(.silent), "an accidental blip is not a mic failure")
    }

    // Storage policy: what History doesn't show, we don't store.

    @Test func silentSessionDiscardsArtifacts() async {
        let c = makeCoordinator()
        var discarded: UUID?
        c.onSessionDiscard = { discarded = $0 }
        c.handle(.begin)
        capture.result = AudioCaptureResult(framesWritten: 3_000, durationSeconds: 0.19)
        fakeNow += 2.0
        c.handle(.finalize)
        await settle()
        #expect(c.state == .done(.silent))
        #expect(discarded != nil, "micro-clip artifacts must be discarded")
    }

    @Test func shortCancelDiscardsButLongCancelKeeps() async {
        let c = makeCoordinator()
        var discarded: UUID?
        c.onSessionDiscard = { discarded = $0 }
        // Short cancel → discard.
        c.handle(.begin)
        capture.result = AudioCaptureResult(framesWritten: 16_000, durationSeconds: 1.0)
        c.handle(.cancel)
        await pump()
        #expect(discarded != nil, "1s cancel leaves no trace")
        // Long cancel → kept (recoverable from History).
        discarded = nil
        c.handle(.begin)
        capture.result = AudioCaptureResult(framesWritten: 16_000 * 60, durationSeconds: 60)
        c.handle(.cancel)
        await pump()
        #expect(discarded == nil, "a 60s cancelled recording stays recoverable")
    }

    @Test func microClipNeverUploads() async {
        var t = FakeTranscription()
        t.result = .failure(.network("should never be called")) // upload would fail loudly
        let c = makeCoordinator(transcription: t)
        c.handle(.begin)
        capture.result = AudioCaptureResult(framesWritten: 3_000, durationSeconds: 0.19)
        fakeNow += 2.0
        c.handle(.finalize)
        await settle()
        #expect(c.state == .done(.silent), "0.19s can't contain a word — classified locally")
    }

    @Test func engineStartFailureNamesTheMissingMic() async {
        let c = makeCoordinator()
        capture.startError = AudioCaptureEngine.CaptureError.noInputDevice
        var discarded: UUID?
        c.onSessionDiscard = { discarded = $0 }
        c.handle(.begin)
        await pump()
        // Honest taxonomy: no input device ≠ "mic didn't start"; and zero frames
        // means nothing storable — no dead-end Failed row (production pass 2).
        #expect(c.state == .failed(.noMicrophone))
        #expect(discarded != nil)
    }

    @Test func transcriptionAuthFailure() async {
        var t = FakeTranscription()
        t.result = .failure(.auth)
        let c = makeCoordinator(transcription: t)
        c.handle(.begin)
        c.handle(.finalize)
        await settle()
        #expect(c.state == .failed(.auth))
    }

    // Production pass 2 P0: Esc during transcription must honor the keep rule
    // using the PERSISTED duration — capture is gone by then, and reading 0
    // destroyed recordings of any length.

    @Test func escDuringTranscribingKeepsLongRecording() async {
        var t = FakeTranscription()
        t.delayNanos = 2_000_000_000 // still in flight when cancel lands
        let c = makeCoordinator(transcription: t)
        capture.result = AudioCaptureResult(framesWritten: 16_000 * 60, durationSeconds: 60)
        var discarded: UUID?
        c.onSessionDiscard = { discarded = $0 }
        var lastMeta: SessionMeta?
        c.onSessionUpdate = { meta, _ in lastMeta = meta }

        c.handle(.begin)
        c.handle(.finalize)
        await pump()
        #expect(c.state == .transcribing)
        c.handle(.cancel)

        #expect(c.state == .cancelled)
        #expect(discarded == nil, "a 60s recording must survive an in-flight Esc")
        #expect(lastMeta?.status == .cancelled)
        #expect(lastMeta?.audioDurationSeconds == 60)
    }

    @Test func escDuringTranscribingStillDiscardsShortRecording() async {
        var t = FakeTranscription()
        t.delayNanos = 2_000_000_000
        let c = makeCoordinator(transcription: t)
        capture.result = AudioCaptureResult(framesWritten: 16_000 * 3, durationSeconds: 3)
        var discarded: UUID?
        c.onSessionDiscard = { discarded = $0 }

        c.handle(.begin)
        c.handle(.finalize)
        c.handle(.cancel)

        #expect(c.state == .cancelled)
        #expect(discarded != nil, "a 3s deliberate cancel still discards")
    }

    // Production pass 2 P0: a second finalize while in flight must be a pure
    // no-op — it used to stop capture again and clobber meta to failed/no_audio.

    @Test func secondFinalizeWhileInFlightIsIgnored() async {
        var t = FakeTranscription()
        t.delayNanos = 60_000_000
        let c = makeCoordinator(transcription: t)
        var statuses: [SessionMeta.Status] = []
        c.onSessionUpdate = { meta, _ in statuses.append(meta.status) }

        c.handle(.begin)
        c.handle(.finalize)
        await pump()
        #expect(c.state == .transcribing)
        c.handle(.finalize) // pill Stop double-click / second jot://stop
        #expect(c.state == .transcribing)
        await pump()
        #expect(capture.stopCount == 1, "second finalize must not stop capture again")

        await settle()
        #expect(c.state == .done(.inserted))
        #expect(!statuses.contains(.failed), "no false Failed row from the double stop")
    }

    // Production pass 2 P0: a rolled fn+letter chord during a hands-free session
    // must STOP it (the fn press is a stop gesture), never silently destroy it.

    @Test func accidentalChordFinalizesHandsFreeSession() async {
        let c = makeCoordinator()
        c.handle(.begin)
        c.handle(.lockIn)
        await pump()
        #expect(c.state == .recording(locked: true))
        c.handle(.abortAccidental)
        await settle()
        #expect(c.state == .done(.inserted), "chord acts as stop — words land")
    }

    @Test func accidentalChordStillCancelsOwnYoungSession() async {
        let c = makeCoordinator()
        c.handle(.begin)
        await pump()
        #expect(c.state == .recording(locked: false))
        c.handle(.abortAccidental)
        #expect(c.state == .cancelled)
    }

    @Test func accidentalChordIgnoredWhileInFlight() async {
        var t = FakeTranscription()
        t.delayNanos = 60_000_000
        let c = makeCoordinator(transcription: t)
        c.handle(.begin)
        c.handle(.finalize)
        c.handle(.abortAccidental)
        await pump() // capture teardown (tail drain) completes off the main path
        #expect(c.state == .transcribing, "transcript is sacred")
        await settle()
        #expect(c.state == .done(.inserted))
    }

    @Test func cancelStopsCapture() async {
        let c = makeCoordinator()
        c.handle(.begin)
        c.handle(.cancel)
        #expect(c.state == .cancelled, "feedback is immediate, teardown is not")
        await pump()
        #expect(capture.stopCount == 1)
        #expect(inserter.insertedText == nil)
    }

    @Test func shortTapHintSetsCoaching() {
        let c = makeCoordinator()
        c.handle(.begin)
        c.handle(.shortTapHint)
        #expect(c.state == .cancelled)
        #expect(c.coachingHint == "Hold to talk · tap Space while holding for hands-free")
    }

    // Audit #1: a quick tap must never destroy an in-flight session.

    @Test func tapDuringTranscriptionDoesNotCancelIt() async {
        var t = FakeTranscription()
        t.delayNanos = 60_000_000 // 60ms in flight
        let c = makeCoordinator(transcription: t)
        c.handle(.begin)
        c.handle(.finalize)
        // The phantom tap lands while the transcript is in flight:
        c.handle(.begin)        // ignored (session active)
        c.handle(.shortTapHint) // must NOT cancel
        await settle()
        #expect(c.state == .done(.inserted), "the in-flight transcript is sacred")
        #expect(inserter.insertedText == "clean")
    }

    @Test func tapStopsUIStartedHandsFree() async {
        let c = makeCoordinator()
        c.handle(.begin)
        c.handle(.lockIn) // UI-started hands-free (dot/menu)
        await pump()      // engine comes up, latched lock applies
        c.handle(.shortTapHint) // natural quick tap = stop
        await settle()
        #expect(c.state == .done(.inserted), "a tap finalizes hands-free instead of cancelling it")
    }

    @Test func cancelDuringInsertingRejectedCleanly() async {
        let c = makeCoordinator()
        c.handle(.begin)
        c.handle(.finalize)
        await settle()
        #expect(c.state == .done(.inserted))
        // A stray cancel after completion must not corrupt anything (audit #10).
        c.handle(.cancel)
        #expect(c.state == .done(.inserted))
    }

    // Audit #3: permanent API failures are terminal, not retryable-forever.

    @Test func badRequestSurfacesAsItsOwnFailure() async {
        var t = FakeTranscription()
        t.result = .failure(.badRequest("malformed request"))
        let c = makeCoordinator(transcription: t)
        c.handle(.begin)
        c.handle(.finalize)
        await settle()
        // Surfaced as its own failure now — not buried under .validation.
        #expect(c.state == .failed(.badRequest))
    }

    // Silence is judged by audio energy, not duration (F9a vs F9b — dogfood bug).

    @Test func quietLongHoldIsNoSpeechNotFailed() async {
        var t = FakeTranscription()
        t.result = .failure(.emptyTranscript)
        let c = makeCoordinator(transcription: t)
        c.handle(.begin)
        capture.result = AudioCaptureResult(framesWritten: 48_000, durationSeconds: 3.0, peakLevel: 0.01)
        c.handle(.finalize)
        await settle()
        #expect(c.state == .done(.silent), "a quiet 3s hold is 'no speech', never Failed")
    }

    @Test func loudShortUtteranceWithEmptyTranscriptIsAFailure() async {
        // Audit #13: a loud 1s "Hi!" that comes back empty is a dropped transcript.
        var t = FakeTranscription()
        t.result = .failure(.emptyTranscript)
        let c = makeCoordinator(transcription: t)
        c.handle(.begin)
        capture.result = AudioCaptureResult(framesWritten: 16_000, durationSeconds: 1.0, peakLevel: 0.6)
        c.handle(.finalize)
        await settle()
        #expect(c.state == .failed(.validation), "speech energy + no transcript = retryable failure")
    }

    @Test func emptyTranscriptWithSpeechEnergyIsARealFailure() async {
        var t = FakeTranscription()
        t.result = .failure(.emptyTranscript)
        let c = makeCoordinator(transcription: t)
        c.handle(.begin)
        capture.result = AudioCaptureResult(framesWritten: 48_000, durationSeconds: 3.0, peakLevel: 0.5)
        c.handle(.finalize)
        await settle()
        #expect(c.state == .failed(.validation), "speech energy + no transcript = retryable failure")
    }

    @Test func clipboardFallbackOutcome() async {
        let c = makeCoordinator()
        c.handle(.begin)
        inserter.outcome = .fellBackToClipboard
        c.handle(.finalize)
        await settle()
        #expect(c.state == .done(.copiedToClipboard))
    }

    @Test func beginWhileActiveIsIgnored() {
        let c = makeCoordinator()
        c.handle(.begin)
        let stateBefore = c.state
        c.handle(.begin)
        #expect(c.state == stateBefore)
    }

    @Test func newSessionAfterCompletion() async {
        let c = makeCoordinator()
        c.handle(.begin)
        c.handle(.finalize)
        await settle()
        #expect(c.state == .done(.inserted))
        // FakeCapture is reused by the factory; reset its state via a new begin.
        c.handle(.begin)
        await pump()
        #expect(c.state == .recording(locked: false))
    }
}


// MARK: - Noise-aware energy gates

@MainActor
extension DictationCoordinatorTests {

    /// Feed the level stream a room, plus enough separation for the session to
    /// have earned a relative judgement.
    private func hearRoom(_ level: Float, samples: Int = 12, speech: Float? = nil) async {
        for _ in 0..<samples { capture.onLevel?(level) }
        if let speech { capture.onLevel?(speech) }
        await pump()
        capture.onLevel?(level) // the room is what's playing at the moment of release
        await pump()
    }

    /// The guarantee that makes the experiment safe to ship: with the flag off,
    /// a loud room behaves exactly as it does in the shipped build — the trailing
    /// loop reads room tone as speech and keeps the mic open.
    @Test func flagOffBehavesExactlyAsToday() async {
        let c = makeCoordinator(noiseHandling: false)
        c.handle(.begin)
        await pump()
        await hearRoom(0.15, speech: 0.9)
        c.handle(.finalize)
        await pump()
        #expect(capture.stopCount == 0, "today, room tone alone holds the mic open past key-up")
        capture.onLevel?(0.0)
        await settle()
        #expect(capture.stopCount == 1)
    }

    /// The fix: the same room, the same levels, but judged against the room
    /// rather than a constant — so releasing the key in a café stops the mic
    /// instead of burning the full 1.5s cap on babble.
    @Test func noisyRoomTrailingCaptureStopsEarly() async {
        let c = makeCoordinator(noiseHandling: true)
        c.handle(.begin)
        await pump()
        await hearRoom(0.15, speech: 0.9)
        c.handle(.finalize)
        await settle()
        #expect(capture.stopCount == 1, "room tone is not speech once we know what the room sounds like")
    }

    /// The trust gate. A session that never showed speech clearly above the room
    /// has not earned a relative judgement, so we keep today's behaviour and pay
    /// the cap rather than risk clipping a word.
    @Test func noisyRoomWithoutSeparationStillRunsToCap() async {
        let c = makeCoordinator(noiseHandling: true)
        c.handle(.begin)
        await pump()
        await hearRoom(0.15) // no loud speech: separation never reached 12dB
        c.handle(.finalize)
        await pump()
        #expect(capture.stopCount == 0, "without proven separation the energy signal is not trusted")
        capture.onLevel?(0.0)
        await settle()
        #expect(capture.stopCount == 1)
    }

    /// Strictly safer, and unflagged: a quiet absolute peak that nonetheless rose
    /// far above a very quiet room is someone speaking softly, not a dead mic.
    /// This clause may only ever PREVENT a discard.
    @Test func quietSpeechAboveAQuietRoomIsNotDiscarded() async {
        let c = makeCoordinator(noiseHandling: false)
        var discarded: [UUID] = []
        c.onSessionDiscard = { discarded.append($0) }
        capture.result = AudioCaptureResult(
            framesWritten: 16_000, durationSeconds: 1.0, peakLevel: 0.03
        )
        c.handle(.begin)
        await pump()
        for _ in 0..<12 { capture.onLevel?(0.005) }
        capture.onLevel?(0.03)
        await pump()
        capture.onLevel?(0.005)
        await pump()
        c.handle(.finalize)
        await settle()
        #expect(discarded.isEmpty, "24dB above the room is speech, whatever the absolute peak says")
        #expect(c.state == .done(.inserted))
    }

    /// Nothing measured the loudness at all ⇒ upload. A wasted round-trip costs a
    /// fraction of a cent; a discarded session costs the words.
    @Test func unmeasuredPeakIsTreatedAsSpeech() async {
        let c = makeCoordinator(noiseHandling: false)
        var discarded: [UUID] = []
        c.onSessionDiscard = { discarded.append($0) }
        capture.result = AudioCaptureResult(
            framesWritten: 16_000, durationSeconds: 1.0,
            peakLevel: 0, writtenPeakLevel: 0, peakIsTrustworthy: false
        )
        c.handle(.begin)
        await pump()
        c.handle(.finalize)
        await settle()
        #expect(discarded.isEmpty, "unknown loudness must never be read as silence")
        #expect(c.state == .done(.inserted))
    }

    /// An empty transcript in a loud room is not a failure — and the recording is
    /// KEPT, because a high absolute peak means the judgement could be wrong and
    /// Retry has to still exist when it is.
    @Test func emptyTranscriptInLoudRoomIsSilentButKeepsTheRecording() async throws {
        var transcription = FakeTranscription()
        transcription.result = .failure(.emptyTranscript)
        let c = makeCoordinator(transcription: transcription, noiseHandling: true)
        var discarded: [UUID] = []
        var updates: [SessionMeta] = []
        c.onSessionDiscard = { discarded.append($0) }
        c.onSessionUpdate = { meta, _ in updates.append(meta) }
        capture.result = AudioCaptureResult(
            framesWritten: 16_000, durationSeconds: 1.0, peakLevel: 0.5
        )
        c.handle(.begin)
        await pump()
        for _ in 0..<12 { capture.onLevel?(0.4) }
        capture.onLevel?(0.5)
        await pump()
        capture.onLevel?(0.0) // quiet release so no trailing capture
        await pump()
        c.handle(.finalize)
        await settle()
        #expect(c.state == .done(.silent), "the model is right: there was no speech above that room")
        #expect(c.lastSilenceReason == .tooNoisy)
        #expect(discarded.isEmpty, "keep the audio — Retry must remain possible")

        // Asserting the discard did NOT happen is only half the promise. The pill
        // says "saved to History", so the row must actually be REACHABLE: .silent
        // is excluded by HistoryStore's visible filter AND is purge-eligible in
        // RetentionPolicy, so writing it would delete the audio behind a message
        // claiming we kept it.
        let meta = try #require(updates.last, "a row must be written at all")
        #expect(meta.status == .failed, ".silent rows are invisible in History and get purged")
        #expect(meta.errorCode == "tooNoisy")
    }

    /// With the flag off, that same empty transcript stays a real failure — the
    /// experiment is the only thing that changes the classification.
    @Test func emptyTranscriptInLoudRoomStillFailsWithFlagOff() async {
        var transcription = FakeTranscription()
        transcription.result = .failure(.emptyTranscript)
        let c = makeCoordinator(transcription: transcription, noiseHandling: false)
        capture.result = AudioCaptureResult(
            framesWritten: 16_000, durationSeconds: 1.0, peakLevel: 0.5
        )
        c.handle(.begin)
        await pump()
        for _ in 0..<12 { capture.onLevel?(0.4) }
        capture.onLevel?(0.0)
        await pump()
        c.handle(.finalize)
        await settle()
        #expect(c.state != .done(.silent))
    }
}
