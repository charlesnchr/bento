import AVFoundation
import CoreAudio
import Foundation

/// The microphone of a live voice call: the same device dictation records from,
/// opened on its own (see MicrophoneStream), as Int16 mono at the rate the call
/// wants. Recording starts in `init` and ends with `stop()`.
public final class LiveMicrophone {
    public enum OpenError: LocalizedError {
        case noMicrophone
        case cannotConvert(Int)
        case failed(String)

        public var errorDescription: String? {
            switch self {
            case .noMicrophone: return "No microphone found."
            case .cannotConvert(let kHz): return "Cannot convert microphone audio to \(kHz) kHz."
            case .failed(let reason): return "The microphone did not start: \(reason)"
            }
        }
    }

    private let stream: MicrophoneStream
    private let watch: DispatchSourceTimer

    /// `onAudio` runs on the audio queue. `onLost` runs at most about once a
    /// second, on a background queue, when the microphone changed or went quiet.
    public init(rate: Double, onAudio: @escaping @Sendable (Data) -> Void,
                onLost: @escaping @Sendable (String) -> Void) throws {
        guard let device = AudioInputDevices.recordingID(),
              let deviceRate = MicrophoneStream.sampleRate(of: device) else { throw OpenError.noMicrophone }
        guard let source = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: deviceRate, channels: 1, interleaved: false),
              let target = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: rate, channels: 1, interleaved: true),
              let converter = AVAudioConverter(from: source, to: target)
        else { throw OpenError.cannotConvert(Int(rate / 1000)) }
        converter.primeMethod = .none
        do {
            // Short chunks: in a conversation every one of them is delay.
            stream = try MicrophoneStream(device: device, chunk: 0.02) { buffer in
                if let pcm = Self.convert(buffer, with: converter, to: target) { onAudio(pcm) }
            }
            guard stream.format == source else { throw MicrophoneStream.StreamError.unreadableFormat }
            try stream.start()
        } catch {
            throw OpenError.failed(String(describing: error))
        }
        Log.audio.info("LiveMicrophone: running (\(Int(deviceRate))Hz, device=\(device))")

        watch = DispatchSource.makeTimerSource(queue: DispatchQueue(label: "com.charles.bento.voice.audio.live-mic", qos: .utility))
        watch.schedule(deadline: .now() + 1, repeating: 1, leeway: .milliseconds(100))
        watch.setEventHandler { [stream] in
            let current = AudioInputDevices.recordingID().flatMap { id in
                MicrophoneStream.sampleRate(of: id).map { (device: id, rate: $0) }
            }
            switch MicrophoneRoute.action(open: (stream.device, stream.format.sampleRate), current: current, idle: stream.idleTime) {
            case .keep: break
            case .deviceChanged, .formatChanged: onLost("Audio device changed. Start a new voice session.")
            case .stalled: onLost("The microphone stopped responding. Start a new voice session.")
            }
        }
        watch.resume()
    }

    public func stop() {
        watch.cancel()
        stream.stop()
    }

    deinit { watch.cancel() }

    static func convert(_ buffer: AVAudioPCMBuffer, with converter: AVAudioConverter, to target: AVAudioFormat) -> Data? {
        let capacity = AVAudioFrameCount((Double(buffer.frameLength) * target.sampleRate / buffer.format.sampleRate).rounded(.up)) + 64
        guard let out = AVAudioPCMBuffer(pcmFormat: target, frameCapacity: capacity) else { return nil }
        var supplied = false
        var error: NSError?
        converter.convert(to: out, error: &error) { _, status in
            if supplied { status.pointee = .noDataNow; return nil }
            supplied = true; status.pointee = .haveData; return buffer
        }
        if let error {
            Log.audio.error("LiveMicrophone: convert failed: \(error)")
            return nil
        }
        return out.frameLength > 0 ? AudioCaptureEngine.pcmBytes(from: out) : nil
    }
}
