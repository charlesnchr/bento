import AVFoundation
import Testing
@testable import VoiceCore

@Suite struct MicrophoneChoiceTests {
    private let airPods = AudioDeviceID(114), dji = AudioDeviceID(109)
    private let choice = AudioInputDevices.Choice(uid: "dji:input", name: "DJI")

    @Test func thePickedMicrophoneWinsOverTheMacsInput() {
        let id = AudioInputDevices.recordingID(choice: choice, connected: { $0 == "dji:input" ? dji : nil }, macInput: { airPods })
        #expect(id == dji)
    }

    @Test func aMissingPickFallsBackToTheMacsInput() {
        #expect(AudioInputDevices.recordingID(choice: choice, connected: { _ in nil }, macInput: { airPods }) == airPods)
        #expect(AudioInputDevices.recordingID(choice: choice, connected: { _ in nil }, macInput: { nil }) == nil)
    }

    @Test func withoutAPickBentoFollowsTheMac() {
        #expect(AudioInputDevices.recordingID(choice: nil, connected: { _ in dji }, macInput: { airPods }) == airPods)
    }

    @Test func thePickIsRememberedAndCleared() throws {
        let suite = "bento-microphone-choice-tests"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        #expect(AudioInputDevices.choice(in: defaults) == nil)
        AudioInputDevices.choose(choice, in: defaults)
        #expect(AudioInputDevices.choice(in: defaults) == choice)
        AudioInputDevices.choose(nil, in: defaults)
        #expect(AudioInputDevices.choice(in: defaults) == nil)
    }
}

@Suite struct LiveMicrophoneTests {
    /// A call streams many short buffers; none of the speech may go missing between them.
    @Test func shortChunksConvertWithoutLosingAudio() throws {
        let source = try #require(AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 48_000, channels: 1, interleaved: false))
        let target = try #require(AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16_000, channels: 1, interleaved: true))
        let converter = try #require(AVAudioConverter(from: source, to: target))
        converter.primeMethod = .none
        var bytes = 0
        for _ in 0..<50 {
            let buffer = try #require(AVAudioPCMBuffer(pcmFormat: source, frameCapacity: 960))
            buffer.frameLength = 960
            bytes += LiveMicrophone.convert(buffer, with: converter, to: target)?.count ?? 0
        }
        // One second, less what the resampler still holds.
        #expect(bytes / 2 > 15_800 && bytes / 2 <= 16_000)
    }
}
