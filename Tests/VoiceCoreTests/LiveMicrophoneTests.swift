import AVFoundation
import Testing
@testable import VoiceCore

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
