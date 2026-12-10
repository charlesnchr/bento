import AVFoundation
import Foundation
import Testing
@testable import VoiceCore

@Suite struct MeetingDualStreamTests {

    // MARK: - Echo gate

    @Test func echoGatePassesCleanHeadphoneSpeech() {
        let gate = MeetingEchoGate()
        // Calibrate 30 frames of far-side speech with near-silent mic (headphones).
        for _ in 0..<30 {
            _ = gate.isEcho(micRMS: 5, sysRMS: 2000)
        }
        #expect(gate.ratio < 0.01)
        // Local user speaks softly while far-side plays: must NOT be gated.
        #expect(!gate.isEcho(micRMS: 600, sysRMS: 2000))
    }

    @Test func echoGateSuppressesSpeakerBleedAndPassesNearEndVoice() {
        let gate = MeetingEchoGate()
        // Initial 0.5s guard suppresses typical speaker bleed (< 0.6 * sys) immediately.
        #expect(gate.isEcho(micRMS: 500, sysRMS: 2000))
        // Calibrate ~1s of speaker bleed at ~25% of system level.
        for _ in 0..<40 {
            #expect(gate.isEcho(micRMS: 500, sysRMS: 2000))
        }
        #expect(gate.ratio > 0.2 && gate.ratio < 0.3)
        // Bleed stays gated; loud near-end voice breaks through (> 3x bleed).
        #expect(gate.isEcho(micRMS: 600, sysRMS: 2000))
        #expect(!gate.isEcho(micRMS: 2400, sysRMS: 2000))
        // After the 14-frame (~280ms) acoustic delay window clears, quiet far-side never gates mic.
        for _ in 0..<14 { _ = gate.isEcho(micRMS: 100, sysRMS: 20) }
        #expect(!gate.isEcho(micRMS: 100, sysRMS: 20))
    }

    @Test func echoGateDoubleTalkDoesNotPoisonCalibration() {
        let gate = MeetingEchoGate()
        // Simultaneous speech (mic louder than system) must not train an impossible echo ratio.
        for _ in 0..<40 {
            #expect(!gate.isEcho(micRMS: 2400, sysRMS: 2000))
        }
        #expect(gate.ratio == 0)
        // Near-end speech continues to pass cleanly.
        #expect(!gate.isEcho(micRMS: 2400, sysRMS: 2000))
    }

    @Test func frameHubPreservesStrictOrderAcrossDrainAndAttach() {
        let hub = MeetingFrameHub()
        let micRouter = MeetingStreamRouter()
        let sysRouter = MeetingStreamRouter()
        var micSeen: [Int16] = []
        var sysSeen: [Int16] = []
        let lock = NSLock()

        micRouter.attach { data in
            let sample = data.withUnsafeBytes { $0.load(as: Int16.self) }
            lock.lock(); micSeen.append(sample); lock.unlock()
        }
        sysRouter.attach { data in
            let sample = data.withUnsafeBytes { $0.load(as: Int16.self) }
            lock.lock(); sysSeen.append(sample); lock.unlock()
        }

        func frame(_ value: Int16) -> MeetingAudioFrame {
            var v = value
            let d = Data(bytes: &v, count: 2)
            return MeetingAudioFrame(mic: d, system: d)
        }

        for i: Int16 in 1...5 { hub.deliver(frame(i)) }
        hub.attach(mic: micRouter, system: sysRouter)
        for i: Int16 in 6...10 { hub.deliver(frame(i)) }

        #expect(micSeen == Array(1...10))
        #expect(sysSeen == Array(1...10))
    }

    @Test func echoGateMutedSystemObservationDoesNotPoisonRatio() {
        let gate = MeetingEchoGate()
        for _ in 0..<35 {
            _ = gate.isEcho(micRMS: 400, sysRMS: 2000)
        }
        let before = gate.ratio
        let loudSystem = [Int16](repeating: 2000, count: MeetingEchoGate.frameSamples * 40)
        gate.observeMutedSystem(loudSystem)
        #expect(gate.ratio == before)
    }

    @Test func echoGateFilterZeroesOnlyEchoFrames() {
        let gate = MeetingEchoGate()
        let frame = MeetingEchoGate.frameSamples
        var mic = [Int16](repeating: 400, count: frame * 2)
        // Frame 0: loud system -> bleed is gated. Frame 1: loud near-end -> kept.
        for i in frame..<(frame * 2) { mic[i] = 3000 }
        let system = [Int16](repeating: 2000, count: frame * 2)
        gate.filter(mic: &mic, system: system)
        #expect(mic[0..<frame].allSatisfy { $0 == 0 })
        #expect(mic[frame..<(frame * 2)].allSatisfy { $0 == 3000 })
    }

    // MARK: - Audio extraction and speech islands

    @Test func speechIslandsSplitOnLongSilenceAndPreserveOffsets() {
        let sr = Int(MeetingAudio.sampleRate)
        // 1s silence, 1s speech at t=1s, 3s silence, 1s speech at t=5s, 1s silence.
        var samples = [Int16](repeating: 0, count: sr * 7)
        for i in sr..<(sr * 2) { samples[i] = 2000 }
        for i in (sr * 5)..<(sr * 6) { samples[i] = 2000 }

        let islands = MeetingAudioExtractor.speechIslands(samples: samples, minSilenceSeconds: 2.0, padSeconds: 0.2)
        #expect(islands.count == 2)
        #expect(abs(MeetingAudio.seconds(Int64(islands[0].lowerBound)) - 0.8) < 0.05)
        #expect(abs(MeetingAudio.seconds(Int64(islands[1].lowerBound)) - 4.8) < 0.05)
    }

    @Test func speechIslandsReturnsEmptyForSilence() {
        let silent = [Int16](repeating: 0, count: Int(MeetingAudio.sampleRate) * 4)
        #expect(MeetingAudioExtractor.speechIslands(samples: silent).isEmpty)
    }

    @Test func speechIslandsPreservesQuietSpeechAbovePeakThreshold() {
        let sr = Int(MeetingAudio.sampleRate)
        // Quiet clip with peak 160 (~RMS 113 < old 120 RMS threshold) must still produce an island.
        var samples = [Int16](repeating: 0, count: sr * 2)
        for i in sr..<(sr + 320) where i % 2 == 0 { samples[i] = 160 }
        let islands = MeetingAudioExtractor.speechIslands(samples: samples)
        #expect(islands.count == 1)
    }

    @Test func extractorReadsSeparateChannelsAndAppliesEchoGateToMe() throws {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent("bento-dual-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: folder) }

        var part = MeetingPart(index: 1, startedAt: Date())
        part.hasSystemAudio = true
        let sr = Int(MeetingAudio.sampleRate)
        part.frames = Int64(sr * 2)

        // Second 0: system talks (2000) with speaker bleed on mic (400).
        // Second 1: system quiet (0), user talks on mic (3000).
        let micSamples = [Int16](repeating: 400, count: sr) + [Int16](repeating: 3000, count: sr)
        let sysSamples = [Int16](repeating: 2000, count: sr) + [Int16](repeating: 0, count: sr)
        try MeetingAudioExtractor.writeCAF(micSamples[...], to: folder.appendingPathComponent(part.micFileName))
        try MeetingAudioExtractor.writeCAF(sysSamples[...], to: folder.appendingPathComponent(part.systemFileName))

        let fullRange = MeetingFrameRange(start: 0, end: Int64(sr * 2))
        let me = try MeetingAudioExtractor.samples(folder: folder, part: part, range: fullRange, channel: .me)
        let them = try MeetingAudioExtractor.samples(folder: folder, part: part, range: fullRange, channel: .them)
        let mono = try MeetingAudioExtractor.samples(folder: folder, part: part, range: fullRange, channel: nil)

        // `me` suppressed the first second's speaker bleed and kept the second second's speech.
        #expect(me[0..<sr].allSatisfy { $0 == 0 })
        #expect(me[sr..<(sr * 2)].allSatisfy { $0 == 3000 })
        // `them` contains only system audio.
        #expect(them[0..<sr].allSatisfy { $0 == 2000 })
        #expect(them[sr..<(sr * 2)].allSatisfy { $0 == 0 })
        // Legacy mono still sums both.
        #expect(mono[0] == 2400)
        #expect(mono[sr] == 3000)
    }

    // MARK: - Model interleaving and backwards compatibility

    @Test func legacyJSONWithoutChannelDecodesAsSingleStream() throws {
        let legacyChunkJSON = #"{"attempts":0,"endFrame":16000,"index":1,"part":1,"startFrame":0,"status":"complete"}"#
        let legacySegmentJSON = #"{"chunk":1,"fromBatch":false,"id":1,"receivedAt":"2026-10-11T10:00:00Z","start":1.5,"text":"Hello everyone."}"#
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .iso8601
        let chunk = try decoder.decode(MeetingChunk.self, from: Data(legacyChunkJSON.utf8))
        let segment = try decoder.decode(MeetingSegment.self, from: Data(legacySegmentJSON.utf8))
        #expect(chunk.channel == nil)
        #expect(segment.channel == nil)
    }

    @Test func dualStreamDocumentInterleavesChronologicallyAndLabelsSpeakers() {
        let now = Date()
        var meta = MeetingMeta(id: UUID(), startedAt: now)
        meta.parts = [MeetingPart(index: 1, startedAt: now)]
        meta.chunks = [
            MeetingChunk(index: 1, part: 1, startFrame: 0, status: .streaming, channel: .me),
            MeetingChunk(index: 2, part: 1, startFrame: 0, status: .streaming, channel: .them),
        ]
        var transcript = MeetingTranscript()
        transcript.blocks = [
            MeetingBlock(chunk: 1, firstSegment: 1, lastSegment: 1, start: 2.0, text: "Can you hear me?", cleaned: true, channel: .me),
            MeetingBlock(chunk: 2, firstSegment: 2, lastSegment: 2, start: 5.0, text: "Loud and clear.", cleaned: true, channel: .them),
            MeetingBlock(chunk: 1, firstSegment: 3, lastSegment: 3, start: 10.0, text: "I will send the deck Friday.", cleaned: true, channel: .me),
        ]
        transcript.segments = [
            MeetingSegment(id: 1, chunk: 1, start: 2.0, text: "can you hear me", fromBatch: false, receivedAt: now, channel: .me),
            MeetingSegment(id: 2, chunk: 2, start: 5.0, text: "loud and clear", fromBatch: false, receivedAt: now, channel: .them),
            MeetingSegment(id: 3, chunk: 1, start: 10.0, text: "i will send the deck friday", fromBatch: false, receivedAt: now, channel: .me),
            MeetingSegment(id: 4, chunk: 2, start: 15.0, text: "sounds good thanks", fromBatch: false, receivedAt: now, channel: .them),
        ]
        let doc = MeetingDocument(folder: URL(fileURLWithPath: "/tmp"), meta: meta, transcript: transcript)

        #expect(doc.isDualStream)
        let paragraphs = doc.paragraphs
        #expect(paragraphs.count == 4)
        #expect(paragraphs.map(\.channel) == [.me, .them, .me, .them])
        #expect(paragraphs.map(\.text) == [
            "Can you hear me?",
            "Loud and clear.",
            "I will send the deck Friday.",
            "sounds good thanks",
        ])
        #expect(doc.plainTranscript.contains("Me: Can you hear me?"))
        #expect(doc.plainTranscript.contains("Others: Loud and clear."))
        #expect(doc.markdown.contains("**[0:02] Me:** Can you hear me?"))
        #expect(doc.markdown.contains("**[0:05] Others:** Loud and clear."))
    }

    // MARK: - Turn cleanup prompt and planner

    @Test func turnCleanupParserValidatesEachTurnIndependently() {
        let turns = [
            (speaker: "Me", text: "um so I will ship the release on friday"),
            (speaker: "Others", text: "yeah sounds great let us also update the docs"),
        ]
        let response = """
        [1] Me: I will ship the release on Friday.

        [2] Others: Sounds great, let's also update the docs.
        """
        let parsed = MeetingPrompts.parseTurnCleanup(turns: turns, response: response)
        #expect(parsed == [
            "I will ship the release on Friday.",
            "Sounds great, let's also update the docs.",
        ])
    }

    @Test func turnCleanupParserReturnsNilWhenMarkersMissing() {
        let turns = [(speaker: "Me", text: "hello there"), (speaker: "Others", text: "hi back")]
        #expect(MeetingPrompts.parseTurnCleanup(turns: turns, response: "Just plain text without markers.") == nil)
    }

    @Test func cleanupPlannerInterleavesTurnsAndHoldsBackAcrossAwaitingBatch() {
        let t0 = Date(timeIntervalSince1970: 1_000)
        let now = t0.addingTimeInterval(100)
        var meta = MeetingMeta(id: UUID(), startedAt: t0)
        var part = MeetingPart(index: 1, startedAt: t0)
        part.hasSystemAudio = true
        meta.parts = [part]
        var c1 = MeetingChunk(index: 1, part: 1, startFrame: 0, status: .streaming, channel: .me)
        var c2 = MeetingChunk(index: 2, part: 1, startFrame: 0, status: .streaming, channel: .them)
        // A dropped system chunk starting at 20s holds back later segments until batched.
        var c3 = MeetingChunk(index: 3, part: 1, startFrame: MeetingAudio.frames(20), status: .awaitingBatch, channel: .them)
        c3.endFrame = MeetingAudio.frames(30)
        c1.endFrame = nil
        c2.endFrame = MeetingAudio.frames(20)
        meta.chunks = [c1, c2, c3]

        var transcript = MeetingTranscript()
        transcript.segments = [
            MeetingSegment(id: 1, chunk: 1, start: 2.0, text: "First I say something.", fromBatch: false, receivedAt: t0, channel: .me),
            MeetingSegment(id: 2, chunk: 2, start: 6.0, text: "Then they reply.", fromBatch: false, receivedAt: t0, channel: .them),
            MeetingSegment(id: 3, chunk: 1, start: 12.0, text: "Then I answer back.", fromBatch: false, receivedAt: t0, channel: .me),
            MeetingSegment(id: 4, chunk: 1, start: 25.0, text: "This is past the missing gap.", fromBatch: false, receivedAt: t0, channel: .me),
        ]
        let doc = MeetingDocument(folder: URL(fileURLWithPath: "/tmp"), meta: meta, transcript: transcript)

        let batch = MeetingCleanupPlanner.next(in: doc, now: now, force: false, minWords: 5, maxWait: 10)
        #expect(batch != nil)
        #expect(batch?.turns.count == 3)
        #expect(batch?.turns.map(\.channel) == [.me, .them, .me])
        // Segment 4 (t=25s) was held back behind the awaitingBatch chunk at t=20s.
        let plannedIDs = batch?.turns.flatMap { $0.segments.map(\.id) } ?? []
        #expect(plannedIDs == [1, 2, 3])
    }

    // MARK: - Recorder dual-stream end-to-end

    @MainActor
    @Test func recorderRunsTwoIndependentLiveSessionsWhenSystemAudioIsActive() async throws {
        let source = FakeAudioSource(hasSystemAudio: true)
        var transports: [FakeLiveTransport] = []
        let recorder = MeetingRecorder(
            services: MeetingServices(batch: nil, text: nil, vocabulary: { [] }, spellings: { [] },
                                      replacementRules: { [] }, summaryEnabled: { false }),
            makeAudioSource: { source },
            makeLiveSession: {
                let transport = FakeLiveTransport()
                transports.append(transport)
                return MeetingLiveSession(transport: transport, setupFrame: Data("{}".utf8))
            }
        )

        try recorder.start()
        #expect(recorder.systemAudioActive)
        #expect(transports.count == 2)
        // Wait for both sessions to finish setup handshake.
        for _ in 0..<40 where recorder.connection != .live {
            try await Task.sleep(nanoseconds: 25_000_000)
        }
        #expect(recorder.connection == .live)

        // Deliver aligned dual-stream audio frames.
        let pcm = Data(count: 3200)
        source.emit(MeetingAudioFrame(mic: pcm, system: pcm))

        // Emit one utterance on Me (transport 0) at 1s and one on Others (transport 1) at 3s.
        transports[0].pushServerFrame(#"{"voiceActivity":{"voiceActivityType":"ACTIVITY_START","audioOffset":"1.0s"}}"#)
        transports[0].pushServerFrame(#"{"serverContent":{"interimInputTranscription":{"text":"Hello"}}}"#)
        try await Task.sleep(nanoseconds: 50_000_000)
        #expect(recorder.interims[.me] == "Hello")
        transports[0].pushServerFrame(#"{"serverContent":{"inputTranscription":{"text":"Hello team."}},"voiceActivity":{"voiceActivityType":"ACTIVITY_END","audioOffset":"2.0s"}}"#)

        transports[1].pushServerFrame(#"{"voiceActivity":{"voiceActivityType":"ACTIVITY_START","audioOffset":"3.0s"}}"#)
        transports[1].pushServerFrame(#"{"serverContent":{"inputTranscription":{"text":"Hi Charles."}},"voiceActivity":{"voiceActivityType":"ACTIVITY_END","audioOffset":"4.0s"}}"#)

        try await Task.sleep(nanoseconds: 100_000_000)
        let processor = await recorder.stop()
        #expect(processor != nil)
        let folder = processor?.document.folder
        defer { if let folder { try? FileManager.default.removeItem(at: folder) } }

        let segments = processor?.document.transcript.segments ?? []
        #expect(segments.count == 2)
        #expect(segments.map(\.channel) == [.me, .them])
        #expect(segments.map(\.text) == ["Hello team.", "Hi Charles."])
        #expect(recorder.interims.isEmpty)
    }

    @MainActor
    @Test func recorderUsesSingleMonoSessionWhenSystemAudioIsUnavailable() async throws {
        let source = FakeAudioSource(hasSystemAudio: false)
        var transports: [FakeLiveTransport] = []
        let recorder = MeetingRecorder(
            services: MeetingServices(batch: nil, text: nil, vocabulary: { [] }, spellings: { [] },
                                      replacementRules: { [] }, summaryEnabled: { false }),
            makeAudioSource: { source },
            makeLiveSession: {
                let transport = FakeLiveTransport()
                transports.append(transport)
                return MeetingLiveSession(transport: transport, setupFrame: Data("{}".utf8))
            }
        )

        try recorder.start()
        #expect(!recorder.systemAudioActive)
        #expect(transports.count == 1)
        for _ in 0..<40 where recorder.connection != .live {
            try await Task.sleep(nanoseconds: 25_000_000)
        }
        #expect(recorder.connection == .live)

        transports[0].pushServerFrame(#"{"serverContent":{"inputTranscription":{"text":"Room audio only."}}}"#)
        try await Task.sleep(nanoseconds: 80_000_000)

        let processor = await recorder.stop()
        let folder = processor?.document.folder
        defer { if let folder { try? FileManager.default.removeItem(at: folder) } }

        #expect(processor?.document.isDualStream == false)
        #expect(processor?.document.transcript.segments.first?.channel == nil)
        #expect(processor?.document.transcript.segments.first?.text == "Room audio only.")
    }

    @MainActor
    @Test func processorMultiTurnCleanupProducesPerTurnChannelBlocks() async throws {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent("bento-proc-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: folder) }

        let t0 = Date(timeIntervalSince1970: 2_000)
        var meta = MeetingMeta(id: UUID(), startedAt: t0)
        var part = MeetingPart(index: 1, startedAt: t0)
        part.hasSystemAudio = true
        part.frames = MeetingAudio.frames(20)
        part.ended = true
        meta.parts = [part]
        var c1 = MeetingChunk(index: 1, part: 1, startFrame: 0, status: .complete, channel: .me)
        c1.endFrame = part.frames
        var c2 = MeetingChunk(index: 2, part: 1, startFrame: 0, status: .complete, channel: .them)
        c2.endFrame = part.frames
        meta.chunks = [c1, c2]

        var transcript = MeetingTranscript()
        transcript.segments = [
            MeetingSegment(id: 1, chunk: 1, start: 1.0, text: "um can we move the launch to tuesday", fromBatch: false, receivedAt: t0, channel: .me),
            MeetingSegment(id: 2, chunk: 2, start: 4.0, text: "uh yes tuesday works for everyone", fromBatch: false, receivedAt: t0, channel: .them),
            MeetingSegment(id: 3, chunk: 1, start: 8.0, text: "great I will send the invite", fromBatch: false, receivedAt: t0, channel: .me),
        ]
        transcript.nextSegmentID = 4

        let fakeText = FakeTextGenerator(response: """
        [1] Me: Can we move the launch to Tuesday?

        [2] Others: Yes, Tuesday works for everyone.

        [3] Me: Great, I will send the invite.
        """)
        let processor = MeetingProcessor(
            document: MeetingDocument(folder: folder, meta: meta, transcript: transcript),
            services: MeetingServices(batch: nil, text: fakeText, vocabulary: { [] }, spellings: { [] },
                                      replacementRules: { [] }, summaryEnabled: { false })
        )
        await processor.finish()

        let blocks = processor.document.transcript.blocks
        #expect(blocks.count == 3)
        #expect(blocks.allSatisfy { $0.cleaned })
        #expect(blocks.map(\.channel) == [.me, .them, .me])
        #expect(blocks.map(\.text) == [
            "Can we move the launch to Tuesday?",
            "Yes, Tuesday works for everyone.",
            "Great, I will send the invite.",
        ])
        #expect(processor.document.paragraphs.map(\.channel) == [.me, .them, .me])
    }

    @Test func turnCleanupParserIgnoresBracketNumbersInsideProse() {
        let turns = [
            (speaker: "Me", text: "see reference 1 in the paper and check item 2"),
            (speaker: "Others", text: "understood we will review both"),
        ]
        let response = """
        [1] Me: See reference
        [1] in the paper and check item 2.

        [2] Others: Understood, we will review both.
        """
        let parsed = MeetingPrompts.parseTurnCleanup(turns: turns, response: response)
        #expect(parsed?.count == 2)
        #expect(parsed?[0]?.contains("[1] in the paper") == true)
        #expect(parsed?[1] == "Understood, we will review both.")
    }

    @Test func cleanupPlannerUsesSettlingTurnOnOtherChannelAsOrderingBoundary() {
        let t0 = Date(timeIntervalSince1970: 1_000)
        let now = t0.addingTimeInterval(20)
        var meta = MeetingMeta(id: UUID(), startedAt: t0)
        meta.parts = [MeetingPart(index: 1, startedAt: t0)]
        // Chunk 1 (Me) is settled; Chunk 2 (Others) is still streaming with a fresh segment at t=5s.
        var c1 = MeetingChunk(index: 1, part: 1, startFrame: 0, status: .complete, channel: .me)
        c1.endFrame = MeetingAudio.frames(15)
        let c2 = MeetingChunk(index: 2, part: 1, startFrame: 0, status: .streaming, channel: .them)
        meta.chunks = [c1, c2]

        var transcript = MeetingTranscript()
        transcript.segments = [
            MeetingSegment(id: 1, chunk: 1, start: 2.0, text: "First statement.", fromBatch: false, receivedAt: t0, channel: .me),
            MeetingSegment(id: 2, chunk: 2, start: 5.0, text: "Fresh reply.", fromBatch: false, receivedAt: now.addingTimeInterval(-1), channel: .them),
            MeetingSegment(id: 3, chunk: 1, start: 8.0, text: "Follow up after reply.", fromBatch: false, receivedAt: t0, channel: .me),
        ]
        let doc = MeetingDocument(folder: URL(fileURLWithPath: "/tmp"), meta: meta, transcript: transcript)

        // Segment 3 (t=8s) must not merge with Segment 1 (t=2s) across held Segment 2 (t=5s).
        let batch = MeetingCleanupPlanner.next(in: doc, now: now, force: false, minWords: 1, maxWait: 5, settleSeconds: 5)
        let plannedIDs = batch?.turns.flatMap { $0.segments.map(\.id) } ?? []
        #expect(plannedIDs == [1])
    }

    @Test func dualStreamParagraphsSplitPendingRunAcrossInterveningCleanedBlock() {
        let now = Date()
        var meta = MeetingMeta(id: UUID(), startedAt: now)
        meta.parts = [MeetingPart(index: 1, startedAt: now)]
        meta.chunks = [
            MeetingChunk(index: 1, part: 1, startFrame: 0, status: .streaming, channel: .me),
            MeetingChunk(index: 2, part: 1, startFrame: 0, status: .streaming, channel: .them),
        ]
        var transcript = MeetingTranscript()
        // Others@5s is already cleaned; Me@2s and Me@8s are still pending.
        transcript.blocks = [
            MeetingBlock(chunk: 2, firstSegment: 2, lastSegment: 2, start: 5.0, text: "Middle reply.", cleaned: true, channel: .them),
        ]
        transcript.segments = [
            MeetingSegment(id: 1, chunk: 1, start: 2.0, text: "Before reply.", fromBatch: false, receivedAt: now, channel: .me),
            MeetingSegment(id: 2, chunk: 2, start: 5.0, text: "middle reply", fromBatch: false, receivedAt: now, channel: .them),
            MeetingSegment(id: 3, chunk: 1, start: 8.0, text: "After reply.", fromBatch: false, receivedAt: now, channel: .me),
        ]
        let doc = MeetingDocument(folder: URL(fileURLWithPath: "/tmp"), meta: meta, transcript: transcript)
        let paragraphs = doc.paragraphs
        #expect(paragraphs.map(\.text) == ["Before reply.", "Middle reply.", "After reply."])
        #expect(paragraphs.map(\.channel) == [.me, .them, .me])
    }

    @MainActor
    @Test func retryPreservesAndRecleansEarlierRawBlockBeforeLaterCleanedBlock() async throws {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent("bento-retry-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: folder) }

        let t0 = Date(timeIntervalSince1970: 3_000)
        var meta = MeetingMeta(id: UUID(), startedAt: t0)
        var part = MeetingPart(index: 1, startedAt: t0)
        part.hasSystemAudio = true
        part.frames = MeetingAudio.frames(20)
        part.ended = true
        meta.parts = [part]
        meta.status = .complete
        var c1 = MeetingChunk(index: 1, part: 1, startFrame: 0, status: .complete, channel: .me)
        c1.endFrame = part.frames
        var c2 = MeetingChunk(index: 2, part: 1, startFrame: 0, status: .complete, channel: .them)
        c2.endFrame = part.frames
        meta.chunks = [c1, c2]

        var transcript = MeetingTranscript()
        transcript.segments = [
            MeetingSegment(id: 1, chunk: 1, start: 1.0, text: "first raw turn", fromBatch: false, receivedAt: t0, channel: .me),
            MeetingSegment(id: 2, chunk: 2, start: 4.0, text: "second cleaned turn", fromBatch: false, receivedAt: t0, channel: .them),
            MeetingSegment(id: 3, chunk: 1, start: 8.0, text: "third cleaned turn", fromBatch: false, receivedAt: t0, channel: .me),
        ]
        transcript.nextSegmentID = 4
        // Chunk 1 has an uncleaned block at seg 1 and a cleaned block at seg 3.
        transcript.blocks = [
            MeetingBlock(chunk: 1, firstSegment: 1, lastSegment: 1, start: 1.0, text: "first raw turn", cleaned: false, channel: .me),
            MeetingBlock(chunk: 2, firstSegment: 2, lastSegment: 2, start: 4.0, text: "Second cleaned turn.", cleaned: true, channel: .them),
            MeetingBlock(chunk: 1, firstSegment: 3, lastSegment: 3, start: 8.0, text: "Third cleaned turn.", cleaned: true, channel: .me),
        ]

        let fakeText = FakeTextGenerator(response: """
        [1] Me: First raw turn.

        [2] Me: Third cleaned turn.
        """)
        let processor = MeetingProcessor(
            document: MeetingDocument(folder: folder, meta: meta, transcript: transcript),
            services: MeetingServices(batch: nil, text: fakeText, vocabulary: { [] }, spellings: { [] },
                                      replacementRules: { [] }, summaryEnabled: { false })
        )
        #expect(processor.canRetry)
        await processor.retry()

        // Neither segment 1 nor segment 3 was dropped; all three turns are present and cleaned.
        let texts = processor.document.paragraphs.map(\.text)
        #expect(texts == ["First raw turn.", "Second cleaned turn.", "Third cleaned turn."])
        #expect(processor.document.transcript.blocks.allSatisfy { $0.cleaned })
    }

    @MainActor
    @Test func multiTurnCleanupRejectionFallsBackToRawWithoutLooping() async throws {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent("bento-reject-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: folder) }

        let t0 = Date(timeIntervalSince1970: 4_000)
        var meta = MeetingMeta(id: UUID(), startedAt: t0)
        var part = MeetingPart(index: 1, startedAt: t0)
        part.hasSystemAudio = true
        part.frames = MeetingAudio.frames(20)
        part.ended = true
        meta.parts = [part]
        var c1 = MeetingChunk(index: 1, part: 1, startFrame: 0, status: .complete, channel: .me)
        c1.endFrame = part.frames
        var c2 = MeetingChunk(index: 2, part: 1, startFrame: 0, status: .complete, channel: .them)
        c2.endFrame = part.frames
        meta.chunks = [c1, c2]

        var transcript = MeetingTranscript()
        transcript.segments = [
            MeetingSegment(id: 1, chunk: 1, start: 1.0, text: "hello there", fromBatch: false, receivedAt: t0, channel: .me),
            MeetingSegment(id: 2, chunk: 2, start: 4.0, text: "hi back", fromBatch: false, receivedAt: t0, channel: .them),
        ]
        transcript.nextSegmentID = 3

        // Unparseable model reply: must fall back to raw blocks in 1 call (no infinite retry).
        let fakeText = FakeTextGenerator(response: "Sure, here is a summary with no markers.")
        let processor = MeetingProcessor(
            document: MeetingDocument(folder: folder, meta: meta, transcript: transcript),
            services: MeetingServices(batch: nil, text: fakeText, vocabulary: { [] }, spellings: { [] },
                                      replacementRules: { [] }, summaryEnabled: { false })
        )
        processor.pump()
        try await Task.sleep(nanoseconds: 100_000_000)

        #expect(processor.document.meta.usage.textCalls == 1)
        #expect(processor.document.transcript.blocks.count == 2)
        #expect(processor.document.transcript.blocks.allSatisfy { !$0.cleaned })
        #expect(processor.document.paragraphs.map(\.text) == ["hello there", "hi back"])
    }
}

// MARK: - Test fakes

private struct FakeTextGenerator: MeetingTextGenerating {
    let response: String
    func generate(prompt: String, json: Bool, deadline: TimeInterval) async throws -> String {
        response
    }
}

private enum FakeTransportError: Error {
    case closed
}

private final class FakeAudioSource: MeetingAudioSource, @unchecked Sendable {
    var onLevel: ((Float) -> Void)?
    var onDied: ((String) -> Void)?
    private let hasSystemAudio: Bool
    private var deliver: (@Sendable (MeetingAudioFrame) -> Void)?
    private var frames: Int64 = 0

    init(hasSystemAudio: Bool) {
        self.hasSystemAudio = hasSystemAudio
    }

    func start(folder: URL, part: MeetingPart, mute: MeetingMuteSwitch,
               deliver: @escaping @Sendable (MeetingAudioFrame) -> Void) throws -> Bool {
        self.deliver = deliver
        return hasSystemAudio
    }

    func emit(_ frame: MeetingAudioFrame) {
        frames += Int64(frame.mic.count / 2)
        deliver?(frame)
    }

    func stop() async -> (frames: Int64, mutedRanges: [MeetingFrameRange]) {
        deliver = nil
        return (frames: frames, mutedRanges: [])
    }
}

private final class FakeLiveTransport: LiveTransport, @unchecked Sendable {
    private let stream: AsyncStream<Data>
    private let continuation: AsyncStream<Data>.Continuation
    private var iterator: AsyncStream<Data>.AsyncIterator?
    private let lock = NSLock()
    private var closed = false

    init() {
        (stream, continuation) = AsyncStream<Data>.makeStream(bufferingPolicy: .unbounded)
    }

    func connect() async throws {
        continuation.yield(Data(#"{"setupComplete":{}}"#.utf8))
    }

    func send(_ frame: Data) async throws {
        // Respond cleanly to audioStreamEnd so MeetingLiveSession.finish() settles fast.
        if let text = String(data: frame, encoding: .utf8), text.contains("audioStreamEnd") {
            continuation.yield(Data(#"{"voiceActivity":{"voiceActivityType":"ACTIVITY_END","audioOffset":"0.0s"}}"#.utf8))
        }
    }

    func receive() async throws -> Data {
        if iterator == nil { iterator = stream.makeAsyncIterator() }
        guard let next = await iterator?.next() else {
            throw FakeTransportError.closed
        }
        return next
    }

    func pushServerFrame(_ json: String) {
        continuation.yield(Data(json.utf8))
    }

    func close() {
        lock.lock()
        let wasClosed = closed
        closed = true
        lock.unlock()
        if !wasClosed { continuation.finish() }
    }
}
