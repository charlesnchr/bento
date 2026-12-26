import AVFoundation
import Foundation
import VoiceCore

/// Separate from crash-safe dictation. Live conversation audio is ephemeral, never inserted or saved.
/// Shared by both voice calls: Azure GPT-Live wants 24 kHz input, Gemini Live 16 kHz; both reply at 24 kHz.
@MainActor
final class AzureLiveAudio {
    private var engine: AVAudioEngine?
    private var player: AVAudioPlayerNode?
    private let format = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 24000, channels: 1, interleaved: false)!
    private let inputRate: Double
    private let maxQueuedFrames: Int
    private let realTimeOutput: Bool
    private var pendingFrames = 0
    private var generation = UUID()
    private var playback = UUID()
    private var configurationObserver: NSObjectProtocol?
    private var lastEndMS: Double?
    private var microphone: LiveMicrophone?
    private var restarts = 0
    private static let maxRestarts = 10
    var onFailure: ((String) -> Void)?

    /// Azure paces its reply at real time, so 3 s queued means a stall. Gemini sends
    /// replies faster than real time and needs room to queue a whole answer, pauses included.
    init(inputRate: Double = 24000, maxQueuedSeconds: Double = 3, realTimeOutput: Bool = true) {
        self.inputRate = inputRate
        self.maxQueuedFrames = Int(24000 * maxQueuedSeconds)
        self.realTimeOutput = realTimeOutput
    }

    func start(sink: @escaping @Sendable (Data) -> Void) throws {
        let token = UUID(); generation = token
        restarts = 0
        do {
            // The microphone first: recording from headphones' own microphone
            // changes their output format, and the player should meet the new one.
            microphone = try LiveMicrophone(rate: inputRate, onAudio: sink) { [weak self] reason in
                Task { @MainActor in
                    guard let self, self.generation == token else { return }
                    self.onFailure?(reason)
                }
            }
            // Playback only. Touching `inputNode` would tie the microphone and the
            // output into one device and force Bluetooth headphones into call mode.
            // Headphone trial: VoiceProcessingIO failed on the current USB route.
            // Do not silently claim speaker echo cancellation or change system devices.
            let engine = AVAudioEngine()
            let player = AVAudioPlayerNode()
            self.engine = engine
            self.player = player
            engine.attach(player)
            configurationObserver = NotificationCenter.default.addObserver(
                forName: .AVAudioEngineConfigurationChange, object: engine, queue: .main
            ) { [weak self] _ in
                Task { @MainActor in
                    guard let self, self.generation == token else { return }
                    self.outputChanged()
                }
            }
            try startPlayback()
        } catch {
            stop()
            throw error
        }
    }

    private func startPlayback() throws {
        guard let engine, let player else { return }
        // Network 24 kHz belongs on the player, not the USB I/O bus.
        engine.connect(engine.mainMixerNode, to: engine.outputNode, format: engine.outputNode.inputFormat(forBus: 0))
        engine.connect(player, to: engine.mainMixerNode, format: format)
        engine.prepare()
        do { try engine.start() }
        catch { throw NSError(domain: "AzureLiveAudio", code: 2, userInfo: [NSLocalizedDescriptionKey:
            "Audio graph start failed: " + error.localizedDescription]) }
        player.play()
    }

    /// The engine stops itself when the output's format or device moves, as it
    /// does when headphones enter call mode. The call carries on: playback starts
    /// again on the new format, without what was queued.
    private func outputChanged() {
        guard let engine, let player, !engine.isRunning else { return }
        restarts += 1
        guard restarts <= Self.maxRestarts else {
            onFailure?("Audio device kept changing. Start a new voice session."); return
        }
        playback = UUID()
        player.stop()
        pendingFrames = 0
        lastEndMS = nil
        do { try startPlayback() }
        catch { onFailure?("Audio device changed. Start a new voice session.") }
    }

    func play(_ pcm: Data, startMS: Double? = nil, endMS: Double? = nil) {
        guard let player, let engine, engine.isRunning, !pcm.isEmpty, pcm.count % 2 == 0 else { return }
        // Azure paces output at real time, so a network stall's backlog never drains on its own.
        // Past 500 ms queued (hardware output latency included), add no more silence.
        let backlogged = pendingFrames >= 12000
        var gap = 0.0
        if let startMS, let endMS {
            guard startMS.isFinite, endMS.isFinite, startMS >= 0, endMS >= startMS, endMS - startMS <= 3000 else {
                onFailure?("Invalid voice audio range."); return
            }
            // Some deployments provide a timeline with omitted silence; others send PCM only.
            if pendingFrames > 0, !backlogged, let lastEndMS { gap = min(1000, max(0, startMS - lastEndMS)) }
            lastEndMS = endMS
        } else {
            guard startMS == nil, endMS == nil else { onFailure?("Invalid voice audio range."); return }
            // Untimed chunks are already paced by Azure. Never invent a server timeline.
            lastEndMS = nil
        }
        // Quiet stretches arrive as exact-zero chunks; pauses still play once caught up.
        if realTimeOutput, backlogged, !pcm.contains(where: { $0 != 0 }) { return }
        let silentFrames = Int(gap * 24)
        let frames = pcm.count / 2 + silentFrames
        // An overloaded connection must stop, not accumulate seconds of stale speech.
        guard pendingFrames + frames <= maxQueuedFrames,
              let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(frames)),
              let channel = buffer.floatChannelData?[0] else {
            onFailure?("Voice playback fell behind. Start a new session."); return
        }
        pcm.withUnsafeBytes { raw in
            for index in 0..<silentFrames { channel[index] = 0 }
            for index in 0..<pcm.count / 2 {
                channel[index + silentFrames] = Float(Int16(littleEndian: raw.loadUnaligned(fromByteOffset: index * 2, as: Int16.self))) / 32768
            }
        }
        buffer.frameLength = AVAudioFrameCount(frames)
        pendingFrames += frames
        let token = generation, queue = playback
        player.scheduleBuffer(buffer, completionCallbackType: .dataPlayedBack) { [weak self] _ in
            Task { @MainActor in
                guard let self, self.generation == token, self.playback == queue else { return }
                self.pendingFrames = max(0, self.pendingFrames - frames)
            }
        }
    }

    /// Drops queued speech when the user talks over the reply. The microphone keeps running.
    func flush() {
        guard let player, engine?.isRunning == true else { return }
        playback = UUID()
        player.stop(); player.play()
        pendingFrames = 0
        lastEndMS = nil
    }

    func stop() {
        generation = UUID()
        microphone?.stop(); microphone = nil
        if let configurationObserver { NotificationCenter.default.removeObserver(configurationObserver) }
        configurationObserver = nil
        player?.stop(); player = nil
        engine?.stop(); engine.map(AudioEngineRetirement.retire); engine = nil
        pendingFrames = 0
        lastEndMS = nil
    }
}

/// A call's audio as the Gemini controller uses it, so tests can stand in for the engine.
@MainActor
protocol LiveCallAudio: AnyObject {
    var onFailure: ((String) -> Void)? { get set }
    func start(sink: @escaping @Sendable (Data) -> Void) throws
    func play(_ pcm: Data, startMS: Double?, endMS: Double?)
    func flush()
    func stop()
}

extension AzureLiveAudio: LiveCallAudio {}
