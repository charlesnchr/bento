import AVFoundation
import CoreAudio
import Foundation

/// One microphone, opened on its own: a HAL IOProc on the input device and
/// nothing on any output.
///
/// This is not AVAudioEngine because on macOS its input node runs on a private
/// aggregate of the default input AND the default output. With Bluetooth
/// headphones as the output that aggregate asked them for their call format,
/// even when the microphone was another device: music fell from 44.1kHz stereo
/// to 16kHz mono and its stream was restarted about every 220ms for as long as
/// the recording ran (measured on macOS 27.2, OPPO Enco Clip2 playing, DJI Mic
/// Mini recording). Opened alone, the same microphone leaves the headphones'
/// music stream untouched.
///
/// Recording from the headphones' own microphone still puts them in call mode.
/// That is Bluetooth's hands-free profile, not something an app can avoid.
///
/// Creating the stream does no I/O and shows no microphone indicator; only
/// `start()` does.
final class MicrophoneStream {
    enum StreamError: Error, Equatable {
        case unreadableFormat
        case ioProc(OSStatus)
        case start(OSStatus)
    }

    let device: AudioDeviceID
    /// Mono Float32 at the device's own rate.
    let format: AVAudioFormat

    private let ioQueue = DispatchQueue(label: "com.charles.bento.voice.audio.mic-io", qos: .userInitiated)
    private let chunker: MonoChunker
    private let onBuffer: (AVAudioPCMBuffer) -> Void
    private var procID: AudioDeviceIOProcID?
    private let lock = NSLock()
    private var lastIOTime: TimeInterval = 0

    /// `onBuffer` runs on the stream's IO queue, once per `chunk` seconds.
    init(device: AudioDeviceID, chunk: TimeInterval = 0.1, onBuffer: @escaping (AVAudioPCMBuffer) -> Void) throws {
        guard let rate = Self.sampleRate(of: device),
              let format = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: rate, channels: 1, interleaved: false)
        else { throw StreamError.unreadableFormat }
        self.device = device
        self.format = format
        self.onBuffer = onBuffer
        chunker = MonoChunker(format: format, seconds: chunk)

        var proc: AudioDeviceIOProcID?
        let status = AudioDeviceCreateIOProcIDWithBlock(&proc, device, ioQueue) { [weak self] _, input, _, _, _ in
            self?.receive(input)
        }
        guard status == noErr, let proc else { throw StreamError.ioProc(status) }
        procID = proc
    }

    // Not stop(): the last reference can go away on `ioQueue`, which must not wait for itself.
    deinit { _ = close() }

    func start() throws {
        // The stall clock starts here, so a device that never delivers counts.
        lock.withLock { lastIOTime = Self.now() }
        let status = AudioDeviceStart(device, procID)
        guard status == noErr else { throw StreamError.start(status) }
    }

    /// Stops the device and hands over whatever was still short of a full
    /// buffer. Never call it from `onBuffer`: it waits for the IO queue.
    func stop() {
        guard close() else { return }
        ioQueue.sync {
            if let rest = chunker.flush() { onBuffer(rest) }
        }
    }

    private func close() -> Bool {
        guard let procID else { return false }
        self.procID = nil
        AudioDeviceStop(device, procID)
        AudioDeviceDestroyIOProcID(device, procID)
        return true
    }

    /// Seconds since the device last delivered, or since `start()`.
    var idleTime: TimeInterval { Self.now() - lock.withLock { lastIOTime } }

    /// On `ioQueue`.
    private func receive(_ input: UnsafePointer<AudioBufferList>) {
        lock.withLock { lastIOTime = Self.now() }
        chunker.append(input, emit: onBuffer)
    }

    private static func now() -> TimeInterval {
        TimeInterval(DispatchTime.now().uptimeNanoseconds) / 1_000_000_000
    }

    /// The rate the device's IOProc delivers at, or nil when it has no input or
    /// does not hand over the HAL's usual Float32.
    static func sampleRate(of device: AudioDeviceID) -> Double? {
        var address = AudioObjectPropertyAddress(
            mSelector: kAudioDevicePropertyStreamFormat,
            mScope: kAudioDevicePropertyScopeInput,
            mElement: kAudioObjectPropertyElementMain
        )
        var format = AudioStreamBasicDescription()
        var size = UInt32(MemoryLayout<AudioStreamBasicDescription>.size)
        guard AudioObjectGetPropertyData(device, &address, 0, nil, &size, &format) == noErr,
              format.mFormatID == kAudioFormatLinearPCM,
              format.mFormatFlags & kAudioFormatFlagIsFloat != 0,
              format.mBitsPerChannel == 32,
              format.mSampleRate > 0, format.mChannelsPerFrame > 0
        else { return nil }
        return format.mSampleRate
    }
}

/// Gathers the HAL's ~10ms slices into ~100ms mono buffers, the size the meter,
/// the live-transcription socket and the noise estimator were tuned on. A voice
/// call asks for shorter ones.
///
/// It keeps the first channel, as the AVAudioConverter did when it was given
/// the device's full channel count without `downmix`.
final class MonoChunker {
    private let format: AVAudioFormat
    private let chunkFrames: Int
    private var samples: [Float] = []

    init(format: AVAudioFormat, seconds: TimeInterval = 0.1) {
        self.format = format
        chunkFrames = max(1, Int(format.sampleRate * seconds))
        samples.reserveCapacity(chunkFrames * 2)
    }

    func append(_ input: UnsafePointer<AudioBufferList>, emit: (AVAudioPCMBuffer) -> Void) {
        let buffers = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: input))
        guard let first = buffers.first, let data = first.mData, first.mNumberChannels > 0 else { return }
        let stride = Int(first.mNumberChannels)
        let frames = Int(first.mDataByteSize) / (MemoryLayout<Float>.size * stride)
        let source = data.assumingMemoryBound(to: Float.self)
        if stride == 1 {
            samples.append(contentsOf: UnsafeBufferPointer(start: source, count: frames))
        } else {
            for frame in 0..<frames { samples.append(source[frame * stride]) }
        }
        while samples.count >= chunkFrames, let chunk = take(chunkFrames) { emit(chunk) }
    }

    /// The remainder, however short.
    func flush() -> AVAudioPCMBuffer? { take(samples.count) }

    private func take(_ count: Int) -> AVAudioPCMBuffer? {
        guard count > 0, let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(count)),
              let target = buffer.floatChannelData?[0] else { return nil }
        samples.withUnsafeBufferPointer { target.update(from: $0.baseAddress!, count: count) }
        buffer.frameLength = AVAudioFrameCount(count)
        samples.removeFirst(count)
        return buffer
    }
}

/// What a running recording should do when the HAL moves or goes quiet. Pure,
/// so the rules are tested without a device.
enum MicrophoneRoute {
    enum Action: Equatable {
        case keep
        /// The microphone to record from is another device now.
        case deviceChanged
        /// Same device, different sample rate.
        case formatChanged
        /// Nothing has arrived for `stallAfter`.
        case stalled
    }

    /// A Bluetooth microphone can take over a second to deliver its first
    /// buffer, so this has to be well clear of that.
    static let stallAfter: TimeInterval = 3

    /// `current` is the microphone to record from and its rate; nil while there is none or
    /// it is mid-change. That is waited out, up to the stall limit: a dying
    /// device often goes a moment before its replacement takes over.
    static func action(open: (device: AudioDeviceID, rate: Double),
                       current: (device: AudioDeviceID, rate: Double)?,
                       idle: TimeInterval) -> Action {
        if let current {
            if current.device != open.device { return .deviceChanged }
            if current.rate != open.rate { return .formatChanged }
        }
        return idle > stallAfter ? .stalled : .keep
    }
}
