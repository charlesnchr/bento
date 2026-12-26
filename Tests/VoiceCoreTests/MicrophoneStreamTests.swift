import AVFoundation
import Testing
@testable import VoiceCore

@Suite struct MicrophoneRouteTests {
    private let dji = (device: AudioDeviceID(109), rate: 16_000.0)

    @Test func aHealthyMicrophoneIsLeftAlone() {
        #expect(MicrophoneRoute.action(open: dji, current: dji, idle: 0.01) == .keep)
        // A cold Bluetooth microphone is slow, not stalled.
        #expect(MicrophoneRoute.action(open: dji, current: dji, idle: 1.5) == .keep)
    }

    @Test func aNewDefaultInputIsFollowed() {
        #expect(MicrophoneRoute.action(open: dji, current: (120, 16_000), idle: 0) == .deviceChanged)
    }

    @Test func aRateChangeReopensTheSameDevice() {
        #expect(MicrophoneRoute.action(open: dji, current: (109, 48_000), idle: 0) == .formatChanged)
    }

    @Test func aMissingDefaultIsWaitedOutThenGivenUpOn() {
        #expect(MicrophoneRoute.action(open: dji, current: nil, idle: 1) == .keep)
        #expect(MicrophoneRoute.action(open: dji, current: nil, idle: 3.1) == .stalled)
    }

    @Test func silenceFromTheHALIsAStall() {
        #expect(MicrophoneRoute.action(open: dji, current: dji, idle: 3.1) == .stalled)
    }
}

@Suite struct MonoChunkerTests {
    private let format = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 16_000, channels: 1, interleaved: false)!

    private func feed(_ chunker: MonoChunker, _ samples: [Float], channels: UInt32 = 1) -> [[Float]] {
        var samples = samples
        var out: [[Float]] = []
        samples.withUnsafeMutableBytes { raw in
            var list = AudioBufferList(mNumberBuffers: 1, mBuffers: AudioBuffer(
                mNumberChannels: channels, mDataByteSize: UInt32(raw.count), mData: raw.baseAddress))
            chunker.append(&list) { out.append(Self.values($0)) }
        }
        return out
    }

    private static func values(_ buffer: AVAudioPCMBuffer) -> [Float] {
        Array(UnsafeBufferPointer(start: buffer.floatChannelData![0], count: Int(buffer.frameLength)))
    }

    @Test func slicesBecomeTenthOfASecondBuffersAndNothingIsLost() {
        let chunker = MonoChunker(format: format)
        let input = (0..<4_000).map(Float.init)
        var chunks: [[Float]] = []
        for start in stride(from: 0, to: input.count, by: 320) {
            chunks += feed(chunker, Array(input[start..<min(start + 320, input.count)]))
        }
        #expect(chunks.map(\.count) == [1_600, 1_600])
        let rest = chunker.flush().map(Self.values) ?? []
        #expect(chunks.flatMap { $0 } + rest == input)
        #expect(chunker.flush() == nil)
    }

    @Test func aSliceLongerThanABufferIsSplit() {
        let chunker = MonoChunker(format: format)
        #expect(feed(chunker, [Float](repeating: 1, count: 3_300)).map(\.count) == [1_600, 1_600])
        #expect(chunker.flush()?.frameLength == 100)
    }

    @Test func interleavedInputKeepsItsFirstChannel() {
        let chunker = MonoChunker(format: format)
        #expect(feed(chunker, [1, -1, 2, -2, 3, -3], channels: 2).isEmpty)
        #expect(chunker.flush().map(Self.values) == [1, 2, 3])
    }
}
