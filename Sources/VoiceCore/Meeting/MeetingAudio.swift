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

import AVFoundation
import Foundation

/// Where the mixed stream goes, and the frame count chunk boundaries are cut at.
///
/// Counting and target selection happen in one critical section, so a switch
/// lands exactly between two buffers: everything before the returned frame went
/// to the old session, everything after goes to the new one. That exactness is
/// what lets a rotation hand off without losing or doubling a word.
public final class MeetingStreamRouter: @unchecked Sendable {
    private let lock = NSLock()
    private var target: (@Sendable (Data) -> Void)?
    private var frames: Int64 = 0

    public init() {}

    /// Called on the audio write queue for every mixed buffer.
    public func deliver(_ pcm: Data) {
        lock.lock()
        frames += Int64(pcm.count / 2)
        let target = self.target
        lock.unlock()
        target?(pcm)
    }

    /// Points the stream somewhere else and returns the boundary frame.
    @discardableResult
    public func attach(_ target: (@Sendable (Data) -> Void)?) -> Int64 {
        lock.lock()
        defer { lock.unlock() }
        self.target = target
        return frames
    }

    public var framesDelivered: Int64 {
        lock.lock(); defer { lock.unlock() }
        return frames
    }
}

/// Keeps the mic out of the meeting stream while the user dictates. Read on the
/// audio queue, flipped from the main actor.
public final class MeetingMuteSwitch: @unchecked Sendable {
    private let lock = NSLock()
    private var muted = false

    public init() {}

    public var isMuted: Bool {
        get { lock.lock(); defer { lock.unlock() }; return muted }
        set { lock.lock(); muted = newValue; lock.unlock() }
    }
}

/// One sample-aligned audio packet from capture.
/// When `system` is non-nil, `mic` and `system` carry the same number of 16kHz
/// mono Int16 samples; `mic` is already dictation-muted and echo-gated.
/// When `system` is nil, `mic` is the sole mono stream (mic-only recording).
public struct MeetingAudioFrame: Sendable {
    public let mic: Data
    public let system: Data?

    public init(mic: Data, system: Data? = nil) {
        self.mic = mic
        self.system = system
    }
}

/// Thread-safe handoff between capture start and relay attachment.
/// Buffers the tiny handful of frames that can arrive between `engine.start()`
/// and attaching the channel routers once `source.start` reports whether system
/// audio is active, then drains them strictly in order before flipping to
/// direct forwarding so no newer frame can overtake an older buffered frame.
public final class MeetingFrameHub: @unchecked Sendable {
    private enum State {
        case buffering
        case draining
        case attached
    }

    private let lock = NSLock()
    private var state: State = .buffering
    private var micRouter: MeetingStreamRouter?
    private var systemRouter: MeetingStreamRouter?
    private var pending: [MeetingAudioFrame] = []

    public init() {}

    public func deliver(_ frame: MeetingAudioFrame) {
        lock.lock()
        if state != .attached {
            pending.append(frame)
            lock.unlock()
            return
        }
        let mic = micRouter
        let system = systemRouter
        lock.unlock()
        Self.forward(frame, mic: mic, system: system)
    }

    public func attach(mic: MeetingStreamRouter?, system: MeetingStreamRouter?) {
        lock.lock()
        micRouter = mic
        systemRouter = system
        state = .draining
        while true {
            if pending.isEmpty {
                state = .attached
                lock.unlock()
                return
            }
            let batch = pending
            pending = []
            lock.unlock()
            for frame in batch {
                Self.forward(frame, mic: mic, system: system)
            }
            lock.lock()
        }
    }

    private static func forward(_ frame: MeetingAudioFrame, mic: MeetingStreamRouter?, system: MeetingStreamRouter?) {
        mic?.deliver(frame.mic)
        if let sys = frame.system { system?.deliver(sys) }
    }
}

/// Keeps the far side out of the mic track when a call plays through speakers.
///
/// Ported from Cue's EchoGate: tracks the 280ms envelope of system audio and
/// learns the median mic-to-system bleed ratio over ~12s of far-side speech.
/// With headphones the ratio stays near zero and nothing is gated; through
/// speakers, mic frames no louder than 3x that ratio (capped so near-end
/// double-talk cannot poison calibration or mute the user) are silenced.
public final class MeetingEchoGate: @unchecked Sendable {
    public static let frameSamples = 320 // 20ms at 16kHz
    private static let recentSysMax = 14 // ~280ms acoustic delay window
    private static let ratiosMax = 600   // ~12s of far-side speech
    private static let warmupCount = 25  // 0.5s initial loudspeaker guard
    private static let activeSysFloor: Float = 150
    /// Acoustic bleed from speakers never exceeds this fraction of system RMS;
    /// louder mic frames are near-end speech (double-talk) and must not train
    /// the echo ratio.
    private static let maxBleedRatio: Float = 0.6
    private static let maxGateFactor: Float = 0.85

    private var recentSys: [Float] = []
    private var recentSysHead = 0
    private var ratios: [Float] = []
    private var ratiosHead = 0
    private var observations = 0
    public private(set) var ratio: Float = 0
    private var lastWasEcho = false

    public init() {
        recentSys.reserveCapacity(Self.recentSysMax * 2)
        ratios.reserveCapacity(Self.ratiosMax * 2)
    }

    /// Evaluates one 20ms frame's RMS pair and updates the adaptive echo ratio.
    public func isEcho(micRMS: Float, sysRMS: Float) -> Bool {
        pushSys(sysRMS)
        let env = maxRecentSys()
        guard env >= Self.activeSysFloor else {
            lastWasEcho = false
            return false
        }
        let observedRatio = micRMS / env
        // Only learn from plausible bleed/silence frames; near-end double-talk
        // (mic louder than 0.6x system envelope) must never bias the echo model.
        if observedRatio <= Self.maxBleedRatio {
            pushRatio(observedRatio)
            observations += 1
            let count = ratios.count - ratiosHead
            if count >= Self.warmupCount, observations % 5 == 0 {
                ratio = Self.median(ratios[ratiosHead...])
            }
        }
        let count = ratios.count - ratiosHead
        let echo: Bool
        if count < Self.warmupCount {
            echo = micRMS < env * Self.maxBleedRatio
        } else {
            let factor = min(max(ratio * 3.0, 0.02), Self.maxGateFactor)
            echo = micRMS < env * factor
        }
        lastWasEcho = echo
        return echo
    }

    /// Feeds system audio while the mic is muted (dictation), updating the
    /// acoustic delay envelope without biasing the echo ratio toward zero.
    public func observeMutedSystem(_ system: [Int16]) {
        var offset = 0
        while offset + Self.frameSamples <= system.count {
            pushSys(Self.rms(system, start: offset, count: Self.frameSamples))
            offset += Self.frameSamples
        }
    }

    /// Zeroes echo frames in `mic` in place against sample-aligned `system`.
    public func filter(mic: inout [Int16], system: [Int16]) {
        let count = min(mic.count, system.count)
        guard count > 0 else { return }
        var offset = 0
        while offset + Self.frameSamples <= count {
            let mRMS = Self.rms(mic, start: offset, count: Self.frameSamples)
            let sRMS = Self.rms(system, start: offset, count: Self.frameSamples)
            if isEcho(micRMS: mRMS, sysRMS: sRMS) {
                for index in offset..<(offset + Self.frameSamples) { mic[index] = 0 }
            }
            offset += Self.frameSamples
        }
        let rem = count - offset
        if rem > 0 {
            let echo: Bool
            if rem >= 80 {
                echo = isEcho(micRMS: Self.rms(mic, start: offset, count: rem),
                              sysRMS: Self.rms(system, start: offset, count: rem))
            } else {
                echo = lastWasEcho
            }
            if echo {
                for index in offset..<count { mic[index] = 0 }
            }
        }
    }

    private func pushSys(_ value: Float) {
        recentSys.append(value)
        if recentSys.count - recentSysHead > Self.recentSysMax {
            recentSysHead += 1
            if recentSysHead >= Self.recentSysMax * 2 {
                recentSys.removeFirst(recentSysHead)
                recentSysHead = 0
            }
        }
    }

    private func maxRecentSys() -> Float {
        var best: Float = 0
        for index in recentSysHead..<recentSys.count {
            if recentSys[index] > best { best = recentSys[index] }
        }
        return best
    }

    private func pushRatio(_ value: Float) {
        ratios.append(value)
        if ratios.count - ratiosHead > Self.ratiosMax {
            ratiosHead += 1
            if ratiosHead >= Self.ratiosMax * 2 {
                ratios.removeFirst(ratiosHead)
                ratiosHead = 0
            }
        }
    }

    private static func rms(_ samples: [Int16], start: Int, count: Int) -> Float {
        guard count > 0 else { return 0 }
        var sum: Float = 0
        for index in start..<(start + count) {
            let v = Float(samples[index])
            sum += v * v
        }
        return (sum / Float(count)).squareRoot()
    }

    private static func median(_ slice: ArraySlice<Float>) -> Float {
        let sorted = slice.sorted()
        guard !sorted.isEmpty else { return 0 }
        let mid = sorted.count / 2
        return sorted.count % 2 == 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) * 0.5
    }
}

/// Aligns the mic with system audio, driven by the mic's clock: each mic buffer
/// pulls exactly as many system samples, so the system CAF stays sample-aligned
/// with the mic CAF and both channels stream cleanly to their own sessions.
final class MeetingMixer: @unchecked Sendable {
    private let fifo: SampleFIFO?
    private let systemWriter: CAFWriter?
    private let mute: MeetingMuteSwitch
    private let deliver: @Sendable (MeetingAudioFrame) -> Void
    private let echoGate = MeetingEchoGate()
    private let format = AVAudioFormat(
        commonFormat: .pcmFormatInt16, sampleRate: MeetingAudio.sampleRate, channels: 1, interleaved: true
    )!
    private let lock = NSLock()
    private var frames: Int64 = 0
    private var muteStart: Int64?
    private var ranges: [MeetingFrameRange] = []
    private var systemLevel: Float = 0

    init(fifo: SampleFIFO?, systemWriter: CAFWriter?, mute: MeetingMuteSwitch,
         deliver: @escaping @Sendable (MeetingAudioFrame) -> Void) {
        self.fifo = fifo
        self.systemWriter = systemWriter
        self.mute = mute
        self.deliver = deliver
    }

    /// The capture engine's pcm sink: runs on its write queue, after the mic
    /// buffer is already on disk. Must not block.
    func ingest(mic: Data) {
        let count = mic.count / 2
        guard count > 0 else { return }
        var micSamples = [Int16](repeating: 0, count: count)
        let muted = mute.isMuted
        if !muted {
            micSamples.withUnsafeMutableBytes { _ = mic.copyBytes(to: $0) }
        }
        lock.lock()
        if muted, muteStart == nil { muteStart = frames }
        if !muted, let start = muteStart {
            ranges.append(MeetingFrameRange(start: start, end: frames))
            muteStart = nil
        }
        lock.unlock()

        var systemData: Data?
        if let fifo {
            let system = fifo.pull(count)
            writeSystem(system)
            var sumSquares: Float = 0
            for index in 0..<count {
                let sample = system[index]
                sumSquares += Float(sample) * Float(sample)
            }
            let rms = (sumSquares / Float(count)).squareRoot() / 32_768
            lock.lock(); systemLevel = AudioLevelCurve.level(fromRMS: rms); lock.unlock()
            if muted {
                echoGate.observeMutedSystem(system)
            } else {
                echoGate.filter(mic: &micSamples, system: system)
            }
            systemData = system.withUnsafeBufferPointer { Data(buffer: $0) }
        }

        lock.lock(); frames += Int64(count); lock.unlock()
        let micData = micSamples.withUnsafeBufferPointer { Data(buffer: $0) }
        deliver(MeetingAudioFrame(mic: micData, system: systemData))
    }

    private func writeSystem(_ samples: [Int16]) {
        guard let systemWriter,
              let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(samples.count)),
              let channel = buffer.int16ChannelData
        else { return }
        samples.withUnsafeBufferPointer { channel[0].update(from: $0.baseAddress!, count: samples.count) }
        buffer.frameLength = AVAudioFrameCount(samples.count)
        try? systemWriter.write(buffer)
    }

    var latestSystemLevel: Float {
        lock.lock(); defer { lock.unlock() }
        return systemLevel
    }

    var mutedRanges: [MeetingFrameRange] {
        lock.lock(); defer { lock.unlock() }
        if let start = muteStart { return ranges + [MeetingFrameRange(start: start, end: frames)] }
        return ranges
    }

    /// Called after the engine has stopped delivering. Closes the system file.
    func finish() -> (frames: Int64, mutedRanges: [MeetingFrameRange]) {
        let ranges = mutedRanges
        lock.lock()
        let total = frames
        lock.unlock()
        systemWriter?.close()
        return (frames: total, mutedRanges: ranges)
    }
}

/// What the recorder needs from a capture backend. The real one is mic + system
/// audio; probes substitute a file played back at real time.
public protocol MeetingAudioSource: AnyObject {
    /// 0…1, roughly 10Hz, on an arbitrary queue.
    var onLevel: ((Float) -> Void)? { get set }
    /// The capture died and could not recover itself. Audio up to here is kept.
    var onDied: ((String) -> Void)? { get set }
    /// Starts writing the part's files and delivering 16kHz mono Int16 frames to
    /// `deliver`. Returns whether system audio is captured alongside the mic.
    func start(folder: URL, part: MeetingPart, mute: MeetingMuteSwitch,
               deliver: @escaping @Sendable (MeetingAudioFrame) -> Void) throws -> Bool
    /// Stops, drains, and closes the part's files.
    func stop() async -> (frames: Int64, mutedRanges: [MeetingFrameRange])
}

/// The real capture: Bento's crash-safe mic recorder, plus a system audio tap
/// when one is wanted and the OS supports it.
///
/// The mic gets its own `AudioCaptureEngine`, separate from the warm pool
/// dictation draws from, so dictating mid-meeting opens a second engine on the
/// same input rather than stealing this one.
public final class MeetingCapture: MeetingAudioSource {
    public var onLevel: ((Float) -> Void)?
    public var onDied: ((String) -> Void)?

    private let captureSystemAudio: Bool
    private var engine: AudioCaptureEngine?
    private var mixer: MeetingMixer?
    private var tap: AnyObject?

    public init(captureSystemAudio: Bool) {
        self.captureSystemAudio = captureSystemAudio
    }

    public func start(folder: URL, part: MeetingPart, mute: MeetingMuteSwitch,
                      deliver: @escaping @Sendable (MeetingAudioFrame) -> Void) throws -> Bool {
        let format = AVAudioFormat(
            commonFormat: .pcmFormatInt16, sampleRate: MeetingAudio.sampleRate, channels: 1, interleaved: true
        )!
        var fifo: SampleFIFO?
        if captureSystemAudio, #available(macOS 14.2, *) {
            let candidate = SampleFIFO()
            let tap = SystemAudioTap(fifo: candidate)
            do {
                try tap.start()
                self.tap = tap
                fifo = candidate
            } catch {
                // A meeting with only the mic is still a meeting. Say so in the
                // log; the part records hasSystemAudio = false for the notes.
                Log.audio.error("system audio unavailable, recording the mic only: \(String(describing: error), privacy: .public)")
            }
        }
        let systemWriter = fifo == nil
            ? nil
            : try? CAFWriter(url: folder.appendingPathComponent(part.systemFileName), format: format)
        let mixer = MeetingMixer(fifo: systemWriter == nil ? nil : fifo, systemWriter: systemWriter,
                                 mute: mute, deliver: deliver)
        let engine = AudioCaptureEngine()
        engine.onLevel = { [weak self, weak mixer] level in
            self?.onLevel?(max(level, mixer?.latestSystemLevel ?? 0))
        }
        engine.onDeviceChange = { message in
            Log.audio.info("meeting mic: \(message, privacy: .public)")
        }
        engine.onEngineDied = { [weak self] message in self?.onDied?(message) }
        engine.onWriteFailure = { [weak self] in self?.onDied?("Disk problem") }
        do {
            try engine.start(writingTo: folder.appendingPathComponent(part.micFileName),
                             pcmSink: { [mixer] pcm in mixer.ingest(mic: pcm) })
        } catch {
            stopTap()
            throw error
        }
        self.engine = engine
        self.mixer = mixer
        return systemWriter != nil
    }

    public func stop() async -> (frames: Int64, mutedRanges: [MeetingFrameRange]) {
        let engine = self.engine
        self.engine = nil
        _ = await engine?.stop()
        stopTap()
        let result = mixer?.finish() ?? (frames: 0, mutedRanges: [])
        mixer = nil
        return result
    }

    private func stopTap() {
        if #available(macOS 14.2, *), let tap = tap as? SystemAudioTap {
            tap.stop()
        }
        tap = nil
    }
}

/// Reads recorded audio back for the batch path: either one channel of a
/// dual-stream recording or the legacy mono mix, for any frame range of a part.
public enum MeetingAudioExtractor {
    public enum ExtractError: Error {
        case missingAudio
    }

    /// Reads samples for `range`:
    /// - `channel == nil`: legacy mono mix (mic with muted ranges silenced + system).
    /// - `channel == .them`: system CAF only.
    /// - `channel == .me`: mic CAF (muted ranges silenced) echo-gated against system CAF.
    /// Shorter files — a crash mid-part — are padded so the two stay aligned.
    public static func samples(folder: URL, part: MeetingPart, range: MeetingFrameRange,
                               channel: MeetingChannel? = nil) throws -> [Int16] {
        let count = Int(max(0, range.end - range.start))
        let systemURL = folder.appendingPathComponent(part.systemFileName)

        if channel == .them {
            guard FileManager.default.fileExists(atPath: systemURL.path) else { throw ExtractError.missingAudio }
            return try read(systemURL, range: range, count: count)
        }

        let micURL = folder.appendingPathComponent(part.micFileName)
        guard FileManager.default.fileExists(atPath: micURL.path) else { throw ExtractError.missingAudio }
        var mic = try read(micURL, range: range, count: count)
        silenceMuted(&mic, range: range, mutedRanges: part.mutedRanges)

        if channel == .me {
            if part.hasSystemAudio, FileManager.default.fileExists(atPath: systemURL.path) {
                let gate = MeetingEchoGate()
                // Warm up the echo ratio on up to 12 seconds preceding `range.start`
                // so mid-meeting batch recovery matches live headphone/speaker calibration.
                let warmupFrames = MeetingAudio.frames(12)
                let warmupStart = max(0, range.start - warmupFrames)
                if warmupStart < range.start {
                    let warmRange = MeetingFrameRange(start: warmupStart, end: range.start)
                    let warmCount = Int(warmRange.end - warmRange.start)
                    var warmMic = try read(micURL, range: warmRange, count: warmCount)
                    let warmSys = try read(systemURL, range: warmRange, count: warmCount)
                    applyEchoGate(gate, mic: &warmMic, system: warmSys, range: warmRange, mutedRanges: part.mutedRanges)
                }
                let system = try read(systemURL, range: range, count: count)
                applyEchoGate(gate, mic: &mic, system: system, range: range, mutedRanges: part.mutedRanges)
            }
            return mic
        }

        if part.hasSystemAudio, FileManager.default.fileExists(atPath: systemURL.path) {
            let system = try read(systemURL, range: range, count: count)
            for index in 0..<count {
                mic[index] = Int16(clamping: Int32(mic[index]) + Int32(system[index]))
            }
        }
        return mic
    }

    private static func silenceMuted(_ samples: inout [Int16], range: MeetingFrameRange, mutedRanges: [MeetingFrameRange]) {
        for muted in mutedRanges {
            let lower = max(muted.start, range.start) - range.start
            let upper = min(muted.end, range.end) - range.start
            if lower < upper {
                for index in Int(lower)..<Int(upper) { samples[index] = 0 }
            }
        }
    }

    /// Runs `gate` across `range`, passing muted sub-spans to `observeMutedSystem`
    /// so muted dictation stretches do not pull the speaker echo ratio to zero.
    private static func applyEchoGate(_ gate: MeetingEchoGate, mic: inout [Int16], system: [Int16],
                                      range: MeetingFrameRange, mutedRanges: [MeetingFrameRange]) {
        let count = min(mic.count, system.count)
        guard count > 0 else { return }
        let relevant = mutedRanges
            .compactMap { muted -> Range<Int>? in
                let lower = Int(max(muted.start, range.start) - range.start)
                let upper = Int(min(muted.end, range.end) - range.start)
                return lower < upper ? lower..<upper : nil
            }
            .sorted { $0.lowerBound < $1.lowerBound }
        if relevant.isEmpty {
            gate.filter(mic: &mic, system: system)
            return
        }
        var cursor = 0
        for muted in relevant {
            let start = max(cursor, muted.lowerBound)
            if start > cursor {
                var slice = Array(mic[cursor..<start])
                gate.filter(mic: &slice, system: Array(system[cursor..<start]))
                mic.replaceSubrange(cursor..<start, with: slice)
            }
            let end = min(count, max(start, muted.upperBound))
            if end > start {
                for index in start..<end { mic[index] = 0 }
                gate.observeMutedSystem(Array(system[start..<end]))
            }
            cursor = end
        }
        if cursor < count {
            var slice = Array(mic[cursor..<count])
            gate.filter(mic: &slice, system: Array(system[cursor..<count]))
            mic.replaceSubrange(cursor..<count, with: slice)
        }
    }

    /// Splits a single-channel span into speech-active islands separated by at
    /// least `minSilenceSeconds` of quiet audio, then caps any long island via
    /// `windows`. Keeps batch recovery timestamps aligned with real turns while
    /// matching the peak amplitude gate (`> 120`) so quiet speech is never dropped.
    public static func speechIslands(
        samples: [Int16],
        minSilenceSeconds: Double = 4.0,
        padSeconds: Double = 0.3,
        maxSeconds: Double = 300,
        peakThreshold: Int16 = 120
    ) -> [Range<Int>] {
        let total = samples.count
        guard total > 0 else { return [] }
        let frameSize = MeetingEchoGate.frameSamples // 20ms
        let frameCount = (total + frameSize - 1) / frameSize
        let negThreshold = -Int32(peakThreshold)
        let posThreshold = Int32(peakThreshold)
        var active = [Bool](repeating: false, count: frameCount)
        for f in 0..<frameCount {
            let start = f * frameSize
            let end = min(total, start + frameSize)
            for i in start..<end {
                let v = Int32(samples[i])
                if v > posThreshold || v < negThreshold {
                    active[f] = true
                    break
                }
            }
        }
        let minSilenceFrames = max(1, Int((minSilenceSeconds * MeetingAudio.sampleRate / Double(frameSize)).rounded()))
        let padFrames = max(0, Int((padSeconds * MeetingAudio.sampleRate / Double(frameSize)).rounded()))

        var rawIslands: [Range<Int>] = []
        var islandStart: Int?
        var lastActive = 0
        var silenceRun = 0
        for f in 0..<frameCount {
            if active[f] {
                if islandStart == nil { islandStart = f }
                lastActive = f
                silenceRun = 0
            } else if islandStart != nil {
                silenceRun += 1
                if silenceRun >= minSilenceFrames {
                    let lo = max(0, (islandStart! - padFrames) * frameSize)
                    let hi = min(total, (lastActive + 1 + padFrames) * frameSize)
                    rawIslands.append(lo..<hi)
                    islandStart = nil
                    silenceRun = 0
                }
            }
        }
        if let start = islandStart {
            let lo = max(0, (start - padFrames) * frameSize)
            let hi = min(total, (lastActive + 1 + padFrames) * frameSize)
            rawIslands.append(lo..<hi)
        }
        guard !rawIslands.isEmpty else { return [] }

        // Merge any islands whose padded edges overlap or touch.
        var merged: [Range<Int>] = []
        for island in rawIslands {
            if let last = merged.last, island.lowerBound <= last.upperBound {
                merged[merged.count - 1] = last.lowerBound..<max(last.upperBound, island.upperBound)
            } else {
                merged.append(island)
            }
        }

        // Respect maxSeconds per upload window for long continuous monologues.
        var out: [Range<Int>] = []
        for island in merged {
            let slice = Array(samples[island])
            for sub in windows(sampleCount: slice.count, samples: slice, maxSeconds: maxSeconds) {
                out.append((island.lowerBound + sub.lowerBound)..<(island.lowerBound + sub.upperBound))
            }
        }
        return out
    }

    private static func read(_ url: URL, range: MeetingFrameRange, count: Int) throws -> [Int16] {
        var out = [Int16]()
        out.reserveCapacity(count)
        let file = try AVAudioFile(forReading: url, commonFormat: .pcmFormatInt16, interleaved: true)
        if range.start < file.length {
            file.framePosition = range.start
            let end = min(range.end, file.length)
            guard let buffer = AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: 65_536) else {
                throw ExtractError.missingAudio
            }
            // Bounded by framePosition, never by read() throwing at EOF — the
            // Int16 client format can raise a spurious error there (FLACEncoder).
            while file.framePosition < end {
                let want = AVAudioFrameCount(min(Int64(buffer.frameCapacity), end - file.framePosition))
                try file.read(into: buffer, frameCount: want)
                guard buffer.frameLength > 0, let channel = buffer.int16ChannelData else { break }
                out.append(contentsOf: UnsafeBufferPointer(start: channel[0], count: Int(buffer.frameLength)))
            }
        }
        if out.count < count { out.append(contentsOf: repeatElement(0, count: count - out.count)) }
        if out.count > count { out.removeLast(out.count - count) }
        return out
    }

    /// Splits a long stretch into uploads of at most about `maxSeconds`, moving
    /// each cut to the quietest 200ms nearby so it falls between words.
    public static func windows(sampleCount: Int, samples: [Int16], maxSeconds: Double = 300,
                               searchSeconds: Double = 15) -> [Range<Int>] {
        let maxFrames = Int(maxSeconds * MeetingAudio.sampleRate)
        guard sampleCount > maxFrames, maxFrames > 0 else { return [0..<sampleCount] }
        let pieces = Int((Double(sampleCount) / Double(maxFrames)).rounded(.up))
        let search = Int(searchSeconds * MeetingAudio.sampleRate)
        let probe = Int(0.2 * MeetingAudio.sampleRate)
        let step = Int(0.05 * MeetingAudio.sampleRate)
        var cuts: [Int] = []
        for piece in 1..<pieces {
            let ideal = sampleCount * piece / pieces
            var best = ideal
            var bestEnergy = Double.infinity
            var position = max(0, ideal - search)
            let limit = min(sampleCount - probe, ideal + search)
            while position <= limit {
                var energy: Double = 0
                for index in position..<(position + probe) {
                    let value = Double(samples[index])
                    energy += value * value
                }
                if energy < bestEnergy {
                    bestEnergy = energy
                    best = position + probe / 2
                }
                position += step
            }
            if let last = cuts.last, best <= last { best = min(sampleCount - 1, last + step) }
            cuts.append(best)
        }
        var ranges: [Range<Int>] = []
        var lower = 0
        for cut in cuts where cut > lower {
            ranges.append(lower..<cut)
            lower = cut
        }
        ranges.append(lower..<sampleCount)
        return ranges
    }

    /// Writes samples as a CAF the FLAC encoder can read.
    public static func writeCAF(_ samples: ArraySlice<Int16>, to url: URL) throws {
        let format = AVAudioFormat(
            commonFormat: .pcmFormatInt16, sampleRate: MeetingAudio.sampleRate, channels: 1, interleaved: true
        )!
        let writer = try CAFWriter(url: url, format: format)
        defer { writer.close() }
        var offset = samples.startIndex
        while offset < samples.endIndex {
            let take = min(65_536, samples.endIndex - offset)
            guard let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(take)),
                  let channel = buffer.int16ChannelData else { throw ExtractError.missingAudio }
            samples[offset..<(offset + take)].withUnsafeBufferPointer {
                channel[0].update(from: $0.baseAddress!, count: take)
            }
            buffer.frameLength = AVAudioFrameCount(take)
            try writer.write(buffer)
            offset += take
        }
    }
}
