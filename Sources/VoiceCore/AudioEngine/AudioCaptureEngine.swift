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
import Accelerate
import CoreAudio
import Foundation

/// The crash-safe recorder.
///
/// Invariants (docs/design/product-reliability.md — never-lose-words):
///  - CAF/LPCM written incrementally from the first buffer; a `kill -9` at any
///    moment leaves a playable file (CAF needs no header finalization).
///  - Device policy: record on the system default input, and open only that
///    device (see MicrophoneStream): the output, and whatever is playing on it,
///    is none of our business. Mid-session device changes are handled by
///    rebuild + gap marker (Wispr behavior).
///  - Zero frames captured is a detectable error state, never an empty transcript.
public final class AudioCaptureEngine: AudioCapturing {
    public var onLevel: ((Float) -> Void)?
    public var onDeviceChange: ((String) -> Void)?
    public var onWriteFailure: (() -> Void)?
    public var onEngineDied: ((String) -> Void)?

    /// Set once per session in `start`, read only on the write queue. Never
    /// reassigned mid-session — see the note on `AudioCapturing.start`.
    private var pcmSink: (@Sendable (Data) -> Void)?
    private let targetFormat = AVAudioFormat(
        commonFormat: .pcmFormatInt16, sampleRate: 16_000, channels: 1, interleaved: true
    )!

    private var stream: MicrophoneStream?
    /// The stream was opened ahead of the key press, NOT started — no audio
    /// flows and no mic indicator until start().
    private var isPrewarmed = false
    /// Parked while stop() waits for the HAL's in-flight buffer to land.
    private var tailWaiter: CheckedContinuation<Void, Never>?
    private var writer: CAFWriter?
    /// The default input at session start — used to DETECT changes, never to pin.
    private var sessionDevice: AudioDeviceID?
    private var routeListener: AudioObjectPropertyListenerBlock?
    private var routeDevice: AudioDeviceID?
    private var stallTimer: DispatchSourceTimer?

    private let queue = DispatchQueue(label: "com.charles.bento.voice.audio.write", qos: .userInitiated)
    private let stateLock = NSLock()
    private var framesWritten: Int64 = 0
    private var stopped = false
    /// stop() has begun: buffers still land, but nothing may be rebuilt.
    private var stopping = false
    private var startedAt: Date?
    private var gapMarkers: [Double] = []
    /// Circuit breaker: a config-change storm must never eat a session
    /// (the M2 field bug: rebuild → notification → rebuild, zero frames captured).
    private var rebuildCount = 0
    private let maxRebuildsPerSession = 5
    /// F22: sustained write failures (disk full) surface instead of silently
    /// eating audio while the level meter keeps dancing.
    private var consecutiveWriteFailures = 0
    private var writeFailureReported = false

    // Level metering (throttled to ~30Hz)
    private var levelAccumulator: Float = 0
    private var levelSampleCount = 0
    private var peakLevel: Float = 0
    /// The authoritative peak: computed on the WRITE queue from the converted
    /// buffer, which is 16kHz mono Int16 by construction. No hardware change, no
    /// voice-processing format, and no aggregate device can ever blind it — which
    /// is what makes the tap-path metering failure survivable rather than fatal.
    private var writtenPeakLevel: Float = 0
    private var meteringDidRun = false
    private var meteringBlindReported = false
    private var writtenPeakDidRun = false
    /// Phase 0 instrumentation: the stream's start() returning is NOT when audio starts
    /// flowing. The gap between them is where the first words go, and on a
    /// Bluetooth route it is a different order of magnitude than on the built-in
    /// mic — which is why any watchdog built on it must be per-transport.
    private var startedClock: DispatchTime?
    private var firstBufferLogged = false

    public init() {}

    /// Release an unused prepared graph before another mode needs exclusive audio I/O.
    /// Never call this on an active recording.
    public func discardPrewarm() {
        guard isPrewarmed else { return }
        tearDownStream()
    }

    // MARK: - Lifecycle

    /// Open the microphone during idle so the key press only pays for starting
    /// it. Safe to call repeatedly; cheap when already warm.
    /// Returns whether a prepared stream is ready.
    @discardableResult
    public func prewarm() -> Bool {
        guard !isPrewarmed else { return true }
        do {
            try openStream(reason: "prewarm", start: false)
            isPrewarmed = true
            return true
        } catch {
            // Prewarm is an optimization, never a failure mode — the session's
            // own start() will build fresh and report any real problem.
            Log.audio.info("prewarm skipped: \(String(describing: error), privacy: .public)")
            tearDownStream()
            return false
        }
    }

    public func start(writingTo url: URL, pcmSink pcmSink0: (@Sendable (Data) -> Void)?) throws {
        let startClock = DispatchTime.now()
        defer {
            let ms = Double(DispatchTime.now().uptimeNanoseconds - startClock.uptimeNanoseconds) / 1_000_000
            // Engine-start cost is the gap where speech can be lost — never a
            // mystery: Bluetooth routes cost far more than the built-in mic.
            Log.audio.info("capture start: \(ms, format: .fixed(precision: 1))ms on \(AudioInputDevices.currentDefaultName() ?? "unknown", privacy: .public)")
        }
        stateLock.lock()
        pcmSink = pcmSink0
        framesWritten = 0
        stopped = false
        stopping = false
        gapMarkers = []
        startedAt = Date()
        peakLevel = 0
        writtenPeakLevel = 0
        meteringDidRun = false
        writtenPeakDidRun = false
        firstBufferLogged = false
        stateLock.unlock()
        startedClock = startClock

        writer = try CAFWriter(url: url, format: targetFormat)
        sessionDevice = AudioDeviceQuery.defaultInputDevice()
        rebuildCount = 0
        // Reuse the prepared stream unless the input moved under us.
        if isPrewarmed, let stream, stream.device == sessionDevice,
           MicrophoneStream.sampleRate(of: stream.device) == stream.format.sampleRate {
            isPrewarmed = false
            do {
                try stream.start()
                Log.audio.info("AudioCaptureEngine: microphone running (warm start)")
                watchRoute()
                return
            } catch {
                Log.audio.info("warm start failed — reopening: \(String(describing: error), privacy: .public)")
                tearDownStream()
            }
        }
        try openStream(reason: "start", start: true)
        watchRoute()
    }

    public func stop() async -> AudioCaptureResult {
        let alreadyStopped = withStateLock { stopped }

        if !alreadyStopped {
            // From here on a route change must not reopen the microphone.
            withStateLock { stopping = true }
            // Buffers arrive ~100ms at a time and the HAL runs behind the voice,
            // so stopping right here cuts the tail of the user's last word
            // (never-lose-words). Wait for one more buffer to LAND: a signal, not
            // a sleep, capped so a dead device can never stall finalize.
            let running = queue.sync { () -> Bool in
                unwatchRoute()
                return stream != nil
            }
            if running {
                let before = withStateLock { framesWritten }
                await awaitTailBuffer(timeoutSeconds: 0.16)
                let recovered = withStateLock { framesWritten } - before
                if recovered > 0 {
                    Log.audio.info("tail drained: +\(Double(recovered) / self.targetFormat.sampleRate * 1000, format: .fixed(precision: 0))ms of speech that used to be discarded")
                }
            }
            // Stopping hands over the last, partial buffer.
            queue.sync { tearDownStream() }
            // Barrier on the write queue so every queued buffer lands before close.
            queue.sync {}
            // Only NOW refuse further buffers: setting this before the barrier is
            // what made the barrier a no-op for the tail it was meant to save.
            withStateLock { stopped = true; pcmSink = nil }
            writer?.close()
        }

        let (frames, gaps, peak, writtenPeak, metered, written) = withStateLock {
            (framesWritten, gapMarkers, peakLevel, writtenPeakLevel, meteringDidRun, writtenPeakDidRun)
        }
        // Migration evidence: gate on the tap peak, log both, flip only when real
        // sessions say they agree. The 16kHz resample drops everything above 8kHz
        // so they should track closely — but "should" is not how you move a
        // threshold that discards recordings.
        if metered, written {
            Log.audio.info("peak tap=\(peak, format: .fixed(precision: 3)) written=\(writtenPeak, format: .fixed(precision: 3)) delta=\(writtenPeak - peak, format: .fixed(precision: 3))")
        }
        // Tap metering blind (a format we could not read) but audio on disk: the
        // written peak IS the measurement. Only with neither is loudness unknown.
        let effectivePeak = metered ? peak : writtenPeak
        return AudioCaptureResult(
            framesWritten: frames,
            durationSeconds: Double(frames) / targetFormat.sampleRate,
            gapMarkers: gaps,
            peakLevel: effectivePeak,
            writtenPeakLevel: writtenPeak,
            peakIsTrustworthy: metered || written
        )
    }

    /// Resolves when the next buffer is written, or when the cap expires —
    /// whichever comes first. Never resumes twice: the continuation is cleared
    /// under the lock before it is resumed.
    private func awaitTailBuffer(timeoutSeconds: Double) async {
        await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
            stateLock.lock()
            guard !stopped, tailWaiter == nil else {
                stateLock.unlock()
                continuation.resume()
                return
            }
            tailWaiter = continuation
            stateLock.unlock()
            let timeoutGuard = { [weak self] in self?.resumeTailWaiter() }
            DispatchQueue.global(qos: .userInitiated).asyncAfter(deadline: .now() + timeoutSeconds) {
                timeoutGuard()
            }
        }
    }

    /// NSLock cannot be locked across a suspension point; every async caller
    /// goes through this synchronous critical section instead.
    private func withStateLock<T>(_ body: () -> T) -> T {
        stateLock.lock()
        defer { stateLock.unlock() }
        return body()
    }

    private func resumeTailWaiter() {
        stateLock.lock()
        let waiter = tailWaiter
        tailWaiter = nil
        stateLock.unlock()
        waiter?.resume()
    }

    // MARK: - Microphone plumbing

    /// On the caller's thread before a session's route is watched, on `queue`
    /// after that.
    private func openStream(reason: String, start shouldStart: Bool) throws {
        let t0 = DispatchTime.now()
        func ms(_ from: DispatchTime) -> Double {
            Double(DispatchTime.now().uptimeNanoseconds - from.uptimeNanoseconds) / 1_000_000
        }
        tearDownStream()

        // Logged before the HAL work, not only after it: an open that never
        // returns then shows up in `log show` as a start with no matching finish.
        Log.audio.info("AudioCaptureEngine: opening the microphone (\(reason, privacy: .public))")
        guard let device = AudioDeviceQuery.defaultInputDevice(),
              let rate = MicrophoneStream.sampleRate(of: device) else { throw CaptureError.noInputDevice }
        guard let source = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: rate, channels: 1, interleaved: false),
              let converter = AVAudioConverter(from: source, to: targetFormat)
        else { throw CaptureError.converterUnavailable }
        do {
            // The converter travels with its stream: a buffer still queued when
            // the microphone is reopened at another rate must not meet the new one.
            let stream = try MicrophoneStream(device: device) { [weak self] buffer in
                self?.ingest(buffer, converter: converter)
            }
            guard stream.format == source else { throw MicrophoneStream.StreamError.unreadableFormat }
            if shouldStart { try stream.start() }
            self.stream = stream
        } catch {
            throw CaptureError.engineStart(String(describing: error))
        }
        Log.audio.info("AudioCaptureEngine: microphone \(shouldStart ? "running" : "prepared", privacy: .public) in \(ms(t0), format: .fixed(precision: 1))ms (\(reason, privacy: .public); \(Int(rate))Hz, device=\(device))")
    }

    private func tearDownStream() {
        // A stop() parked on the tail must never outlive the stream.
        resumeTailWaiter()
        stream?.stop()
        stream = nil
        isPrewarmed = false
    }

    // MARK: - Route changes

    private static let defaultInputAddress = AudioObjectPropertyAddress(
        mSelector: kAudioHardwarePropertyDefaultInputDevice,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain
    )
    private static let deviceAddresses: [AudioObjectPropertyAddress] = [
        AudioObjectPropertyAddress(mSelector: kAudioDevicePropertyDeviceIsAlive,
                                   mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain),
        AudioObjectPropertyAddress(mSelector: kAudioDevicePropertyStreamFormat,
                                   mScope: kAudioDevicePropertyScopeInput, mElement: kAudioObjectPropertyElementMain),
    ]

    /// The HAL says when the default input or its format moves. The timer is
    /// for what it does not say: IO that just stops arriving.
    private func watchRoute() {
        queue.async { [weak self] in
            guard let self, !self.withStateLock({ self.stopping }), self.routeListener == nil else { return }
            let listener: AudioObjectPropertyListenerBlock = { [weak self] _, _ in self?.checkRoute() }
            self.routeListener = listener
            var address = Self.defaultInputAddress
            AudioObjectAddPropertyListenerBlock(AudioObjectID(kAudioObjectSystemObject), &address, self.queue, listener)
            self.watchDevice(self.stream?.device)
            let timer = DispatchSource.makeTimerSource(queue: self.queue)
            timer.schedule(deadline: .now() + 1, repeating: 1, leeway: .milliseconds(100))
            timer.setEventHandler { [weak self] in self?.checkRoute() }
            timer.resume()
            self.stallTimer = timer
            // Whatever moved between opening the microphone and listening.
            self.checkRoute()
        }
    }

    /// On `queue`.
    private func watchDevice(_ device: AudioDeviceID?) {
        guard let routeListener, device != routeDevice else { return }
        for var address in Self.deviceAddresses {
            if let routeDevice { AudioObjectRemovePropertyListenerBlock(routeDevice, &address, queue, routeListener) }
            if let device { AudioObjectAddPropertyListenerBlock(device, &address, queue, routeListener) }
        }
        routeDevice = device
    }

    /// On `queue`.
    private func unwatchRoute() {
        stallTimer?.cancel()
        stallTimer = nil
        watchDevice(nil)
        if let routeListener {
            var address = Self.defaultInputAddress
            AudioObjectRemovePropertyListenerBlock(AudioObjectID(kAudioObjectSystemObject), &address, queue, routeListener)
        }
        routeListener = nil
    }

    /// On `queue`.
    private func checkRoute() {
        let (ending, frames) = withStateLock { (stopping, framesWritten) }
        guard !ending, let stream else { return }
        let current = AudioDeviceQuery.defaultInputDevice().flatMap { device in
            MicrophoneStream.sampleRate(of: device).map { (device: device, rate: $0) }
        }
        let action = MicrophoneRoute.action(open: (stream.device, stream.format.sampleRate),
                                            current: current, idle: stream.idleTime)
        guard action != .keep else { return }

        rebuildCount += 1
        guard rebuildCount <= maxRebuildsPerSession else {
            Log.audio.error("AudioCaptureEngine: rebuild circuit breaker tripped (\(self.rebuildCount)) — leaving the microphone closed; captured audio is preserved")
            tearDownStream()
            onEngineDied?("Mic kept reconnecting")
            return
        }
        switch action {
        case .keep:
            return
        case .deviceChanged:
            // Mic switched mid-recording (AirPods connected/died): mark the seam,
            // continue on the new default, keep appending to the same CAF.
            let seam = Double(frames) / targetFormat.sampleRate
            sessionDevice = current?.device
            withStateLock { gapMarkers.append(seam) }
            onDeviceChange?("Mic changed — kept recording")
            Log.audio.warning("AudioCaptureEngine: input device changed at \(seam, format: .fixed(precision: 2))s — continuing on new default")
        case .formatChanged:
            Log.audio.info("AudioCaptureEngine: format changed on the same device — reopening")
        case .stalled:
            Log.audio.warning("AudioCaptureEngine: nothing from the microphone for \(stream.idleTime, format: .fixed(precision: 1))s — reopening")
        }
        do {
            try openStream(reason: "route-change", start: true)
            watchDevice(self.stream?.device)
        } catch {
            Log.audio.error("AudioCaptureEngine: reopening failed: \(error)")
            onEngineDied?("Mic disconnected")
        }
    }

    // MARK: - Buffer path (IO queue → write queue)

    /// The one place a converted buffer becomes wire bytes.
    ///
    /// It is a named function rather than two lines at the call site because the
    /// live path's safety check is arithmetic on its output: a stream may only be
    /// promoted to the real transcript when the bytes the socket accepted equal
    /// `framesWritten * 2`. If that identity is wrong, a truncated transcript is
    /// indistinguishable from a complete one, gets written to `rawTranscript`,
    /// and under "Never keep audio" the recording is deleted behind it. So the
    /// arithmetic gets a test, not a comment.
    ///
    /// Returns nil rather than empty `Data` when the buffer is not Int16 — an
    /// empty chunk is a legitimate value that would silently satisfy the check.
    static func pcmBytes(from buffer: AVAudioPCMBuffer) -> Data? {
        guard let channel = buffer.int16ChannelData else { return nil }
        // targetFormat is mono and interleaved, so channel 0 is the whole thing
        // in one contiguous block, and 2 is sizeof(Int16).
        return Data(bytes: channel[0], count: Int(buffer.frameLength) * 2)
    }

    private func ingest(_ buffer: AVAudioPCMBuffer, converter: AVAudioConverter) {
        logFirstBufferIfNeeded(buffer)
        meterLevel(of: buffer)
        queue.async { [weak self] in
            guard let self, let writer = self.writer else { return }
            self.stateLock.lock()
            let isStopped = self.stopped
            self.stateLock.unlock()
            guard !isStopped else { return }

            let ratio = self.targetFormat.sampleRate / buffer.format.sampleRate
            let capacity = AVAudioFrameCount(Double(buffer.frameLength) * ratio) + 64
            guard let out = AVAudioPCMBuffer(pcmFormat: self.targetFormat, frameCapacity: capacity) else { return }

            var fed = false
            var error: NSError?
            converter.convert(to: out, error: &error) { _, status in
                if fed {
                    status.pointee = .noDataNow
                    return nil
                }
                fed = true
                status.pointee = .haveData
                return buffer
            }
            if let error {
                Log.audio.error("AudioCaptureEngine: convert failed: \(error)")
                return
            }
            guard out.frameLength > 0 else { return }
            self.recordWrittenPeak(out)
            do {
                try writer.write(out)
                self.stateLock.lock()
                self.framesWritten += Int64(out.frameLength)
                self.consecutiveWriteFailures = 0
                self.stateLock.unlock()
                // A stop() waiting on the tail can finish now — this buffer is
                // the audio that used to be thrown away.
                self.resumeTailWaiter()
                // Strictly last, and never under stateLock. Ahead of the waiter it
                // would add the sink's cost to every finalize; inside the lock it
                // deadlocks the moment the sink touches anything that takes it.
                // `out` is interleaved mono Int16, so channel 0 is one contiguous
                // block and frameLength * 2 is the exact byte count.
                if let sink = self.pcmSink, let bytes = Self.pcmBytes(from: out) {
                    sink(bytes)
                }
            } catch {
                Log.audio.error("AudioCaptureEngine: CAF write failed: \(error)")
                self.stateLock.lock()
                self.consecutiveWriteFailures += 1
                let shouldReport = self.consecutiveWriteFailures >= 15 && !self.writeFailureReported
                if shouldReport { self.writeFailureReported = true }
                self.stateLock.unlock()
                if shouldReport {
                    self.onWriteFailure?() // ~0.3s of sustained failure (F22)
                }
            }
        }
    }

    /// Drives the waveform, and (for now) the peak the coordinator gates on.
    ///
    /// This used to read `floatChannelData?[0]` and SILENTLY RETURN for anything
    /// else. Since `peakLevel` fed the discard gate, any format that wasn't
    /// Float32 — voice processing above all — would have left the peak at 0 and
    /// destroyed every recording as "silence". It now reads Int16 too and, when
    /// it genuinely cannot read a buffer, says so exactly once instead of
    /// pretending the room was quiet.
    private func meterLevel(of buffer: AVAudioPCMBuffer) {
        guard buffer.frameLength > 0, let rms = Self.meanSquareRoot(of: buffer) else {
            reportMeteringBlind(buffer)
            return
        }
        levelAccumulator += rms
        levelSampleCount += 1
        // Compressive curve: quiet speech lands mid-range instead of hugging the
        // floor, loud speech saturates gracefully — the bars feel ALIVE.
        let averageRMS = levelAccumulator / Float(levelSampleCount)
        let level = AudioLevelCurve.level(fromRMS: averageRMS)
        levelAccumulator = 0
        levelSampleCount = 0
        stateLock.lock()
        peakLevel = max(peakLevel, level)
        meteringDidRun = true
        stateLock.unlock()
        onLevel?(level)
    }

    /// RMS of channel 0, whatever the sample format. Returns nil only when the
    /// buffer exposes neither Float32 nor Int16 channel data.
    static func meanSquareRoot(of buffer: AVAudioPCMBuffer) -> Float? {
        let count = vDSP_Length(buffer.frameLength)
        var rms: Float = 0
        if let floats = buffer.floatChannelData?[0] {
            vDSP_rmsqv(floats, 1, &rms, count)
            return rms
        }
        if let ints = buffer.int16ChannelData?[0] {
            var scratch = [Float](repeating: 0, count: Int(buffer.frameLength))
            vDSP_vflt16(ints, 1, &scratch, 1, count)
            var scale = Float(1.0 / 32_768.0)
            vDSP_vsmul(scratch, 1, &scale, &scratch, 1, count)
            vDSP_rmsqv(scratch, 1, &rms, count)
            return rms
        }
        return nil
    }

    private func reportMeteringBlind(_ buffer: AVAudioPCMBuffer) {
        stateLock.lock()
        let shouldLog = !meteringBlindReported
        meteringBlindReported = true
        stateLock.unlock()
        guard shouldLog else { return }
        Log.audio.error("level metering blind: unreadable buffer format \(buffer.format, privacy: .public) — falling back to the written-peak measurement")
    }

    /// The peak that cannot be blinded: `out` is always `targetFormat`.
    private func recordWrittenPeak(_ out: AVAudioPCMBuffer) {
        guard out.frameLength > 0, let rms = Self.meanSquareRoot(of: out) else { return }
        let level = AudioLevelCurve.level(fromRMS: rms)
        stateLock.lock()
        writtenPeakLevel = max(writtenPeakLevel, level)
        writtenPeakDidRun = true
        stateLock.unlock()
    }

    /// Phase 0: the number that actually matters for capture latency, and the one
    /// any voice-processing watchdog must be calibrated against.
    private func logFirstBufferIfNeeded(_ buffer: AVAudioPCMBuffer) {
        stateLock.lock()
        let shouldLog = !firstBufferLogged
        firstBufferLogged = true
        stateLock.unlock()
        guard shouldLog, let startedClock else { return }
        let ms = Double(DispatchTime.now().uptimeNanoseconds - startedClock.uptimeNanoseconds) / 1_000_000
        let format = buffer.format, frames = buffer.frameLength
        // The names are HAL reads, which do not belong on the IO queue.
        queue.async {
            Log.audio.info("first buffer: \(ms, format: .fixed(precision: 1))ms after start on \(AudioInputDevices.currentDefaultName() ?? "unknown", privacy: .public) [\(AudioDeviceQuery.transportDescription(), privacy: .public)] — tap \(Int(format.sampleRate))Hz/\(format.channelCount)ch/\(format.commonFormat.rawValue)\(format.isInterleaved ? "/interleaved" : ""), \(frames) frames")
        }
    }

    public enum CaptureError: Error, Equatable {
        case noInputDevice
        case converterUnavailable
        case engineStart(String)
    }
}

// MARK: - CoreAudio device helpers

enum AudioDeviceQuery {
    static func defaultInputDevice() -> AudioDeviceID? {
        var address = AudioObjectPropertyAddress(
            mSelector: kAudioHardwarePropertyDefaultInputDevice,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        var deviceID = AudioDeviceID(0)
        var size = UInt32(MemoryLayout<AudioDeviceID>.size)
        let status = AudioObjectGetPropertyData(
            AudioObjectID(kAudioObjectSystemObject), &address, 0, nil, &size, &deviceID
        )
        return (status == noErr && deviceID != 0) ? deviceID : nil
    }

    /// How the default input is attached — built-in, Bluetooth, USB, aggregate.
    /// Logged because it is the single biggest predictor of capture-start latency
    /// (a Bluetooth HFP renegotiation is an order of magnitude slower than the
    /// built-in mic), so any deadline built on first-buffer timing must be a
    /// function of this, never a constant.
    static func transportDescription() -> String {
        guard let device = defaultInputDevice() else { return "no-device" }
        var address = AudioObjectPropertyAddress(
            mSelector: kAudioDevicePropertyTransportType,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        var transport: UInt32 = 0
        var size = UInt32(MemoryLayout<UInt32>.size)
        guard AudioObjectGetPropertyData(device, &address, 0, nil, &size, &transport) == noErr else {
            return "unknown"
        }
        switch transport {
        case kAudioDeviceTransportTypeBuiltIn: return "built-in"
        case kAudioDeviceTransportTypeBluetooth: return "bluetooth"
        case kAudioDeviceTransportTypeBluetoothLE: return "bluetooth-le"
        case kAudioDeviceTransportTypeUSB: return "usb"
        case kAudioDeviceTransportTypeAggregate: return "aggregate"
        case kAudioDeviceTransportTypeVirtual: return "virtual"
        case kAudioDeviceTransportTypeContinuityCaptureWired,
             kAudioDeviceTransportTypeContinuityCaptureWireless: return "continuity"
        case kAudioDeviceTransportTypeDisplayPort, kAudioDeviceTransportTypeHDMI: return "display"
        case kAudioDeviceTransportTypeThunderbolt: return "thunderbolt"
        case kAudioDeviceTransportTypeAirPlay: return "airplay"
        default: return "other"
        }
    }
}
