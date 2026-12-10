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

/// Records a meeting: capture, the relay of Live sessions, and the hand-off of
/// everything they produce to a `MeetingProcessor`.
///
/// Independent of `DictationCoordinator` by design. It has its own capture
/// engine and its own sockets, so dictation and the assistant keep working
/// while a meeting records; the only coupling is `setMicMuted`, which keeps a
/// dictation out of the meeting's notes.
///
/// Never-lose-words carries over: audio is on disk before any socket sees it,
/// and every span a Live session did not finish cleanly — a dropped connection,
/// a stalled socket, a crash — is re-transcribed from that audio by the batch
/// path. Live only decides how soon the words appear.
@MainActor
public final class MeetingRecorder: ObservableObject {
    public enum Phase: Equatable, Sendable {
        case idle
        case recording
        case paused
    }

    public enum Connection: Equatable, Sendable {
        case connecting
        case live
        /// Live dropped; audio is being kept and the socket is being reopened.
        case reconnecting
        /// No Live transport is configured: the meeting is transcribed from the
        /// recording a few minutes at a time.
        case unavailable
    }

    public struct Timing: Sendable {
        /// Start looking for a pause to rotate the Live session in…
        public var softRotation: TimeInterval = 480
        /// …and rotate regardless here: the API caps a session at 10 minutes and
        /// the local helper at 590 seconds.
        public var hardRotation: TimeInterval = 555
        /// How long the server must have reported silence before a rotation.
        public var quietBeforeRotation: TimeInterval = 0.6
        /// With no session attached, cut the span for batch this often, so the
        /// notes keep up even when Live is down for a long stretch.
        public var bufferedChunkLimit: TimeInterval = 180
        public var reconnectBackoff: [TimeInterval] = [2, 5, 10, 20, 30, 60]

        public init() {}
    }

    @Published public private(set) var phase: Phase = .idle
    @Published public private(set) var connection: Connection = .unavailable
    @Published public private(set) var level: Float = 0
    /// The newest words heard, final or not, for the widget. Display only.
    @Published public private(set) var latestLine: String = ""
    /// The utterance in progress, cleared when its final lands. Display only.
    @Published public private(set) var interim: String = ""
    /// Per-channel utterances in progress for dual-stream recordings. Display only.
    @Published public private(set) var interims: [MeetingChannel: String] = [:]
    @Published public private(set) var elapsed: TimeInterval = 0
    @Published public private(set) var micMuted = false
    @Published public private(set) var systemAudioActive = false
    @Published public private(set) var processor: MeetingProcessor?

    /// Something worth telling the user (the mic dropped, the meeting paused).
    public var onNotice: ((String) -> Void)?

    private let services: MeetingServices
    private let makeAudioSource: @MainActor () -> MeetingAudioSource
    private let makeLiveSession: (@MainActor () -> MeetingLiveSession?)?
    private let timing: Timing

    /// One attached Live session and what it has said about the audio.
    private final class LiveLink {
        let session: MeetingLiveSession
        let chunk: Int
        let channel: MeetingChannel?
        /// Meeting seconds at the chunk's first frame — the server's offsets are
        /// relative to the audio this session received.
        let chunkStart: Double
        let startedAt = Date()
        var speechActive = false
        var quietSince: Date? = Date()
        var lastActivityStart: Double = 0
        var sawActivityStart = false
        /// Clamps segment starts monotonically within a chunk so `cleanedThrough`
        /// remains an exact prefix watermark even if a server offset jitters back.
        var lastSegmentStart: Double
        var failed = false
        var events: Task<Void, Never>?

        init(session: MeetingLiveSession, chunk: Int, channel: MeetingChannel?, chunkStart: Double) {
            self.session = session
            self.chunk = chunk
            self.channel = channel
            self.chunkStart = chunkStart
            self.lastSegmentStart = chunkStart
        }
    }

    /// Independent Live session relay for one audio channel (`nil` in mono mode,
    /// `.me` and `.them` in dual-stream mode).
    private final class ChannelRelay {
        let channel: MeetingChannel?
        let router = MeetingStreamRouter()
        var currentChunk: Int?
        var active: LiveLink?
        var candidate: MeetingLiveSession?
        var nextConnectAt = Date.distantPast
        var reconnectAttempts = 0
        var goAwayPending = false
        var connection: Connection = .unavailable

        init(channel: MeetingChannel?) {
            self.channel = channel
        }
    }

    private let mute = MeetingMuteSwitch()
    private var relays: [ChannelRelay] = []
    private var audio: MeetingAudioSource?
    private var partIndex = 0
    /// True between a part's successful start and its end, so a part is never
    /// ended twice (a pause racing a mic restart would count its time twice).
    private var partOpen = false
    private var partStartedAt: Date?
    private var previousPartsSeconds: TimeInterval = 0
    /// Bumped whenever a part ends, so a candidate that finishes connecting
    /// afterwards knows it has nothing to attach to.
    private var generation = 0
    private var flushing: [UUID: Task<Void, Never>] = [:]
    private var transitioning = false
    private var ticker: Task<Void, Never>?
    private var lastPartSave = Date.distantPast

    public init(services: MeetingServices,
                makeAudioSource: @escaping @MainActor () -> MeetingAudioSource,
                makeLiveSession: (@MainActor () -> MeetingLiveSession?)?,
                timing: Timing = Timing()) {
        self.services = services
        self.makeAudioSource = makeAudioSource
        self.makeLiveSession = makeLiveSession
        self.timing = timing
    }

    // MARK: - Controls

    public func start() throws {
        guard phase == .idle, !transitioning else { return }
        let id = UUID()
        let now = Date()
        let folder = try MeetingStore.makeFolder(id: id, now: now)
        let processor = MeetingProcessor(
            document: MeetingDocument(folder: folder, meta: MeetingMeta(id: id, startedAt: now), transcript: MeetingTranscript()),
            services: services
        )
        self.processor = processor
        partIndex = 0
        previousPartsSeconds = 0
        latestLine = ""
        elapsed = 0
        do {
            try startPart()
        } catch {
            self.processor = nil
            try? FileManager.default.removeItem(at: folder)
            throw error
        }
        phase = .recording
        startTicking()
        Log.session.info("meeting started (\(id.uuidString.prefix(8), privacy: .public))")
    }

    public func pause() async {
        guard phase == .recording, !transitioning else { return }
        transitioning = true
        phase = .paused
        await endPart()
        processor?.setStatus(.paused)
        transitioning = false
    }

    public func resume() throws {
        guard phase == .paused, !transitioning else { return }
        try startPart()
        phase = .recording
        processor?.setStatus(.recording)
    }

    /// Ends capture and hands the meeting to its processor to finish. Returns
    /// that processor; finishing continues in the background.
    @discardableResult
    public func stop() async -> MeetingProcessor? {
        // A pause or mic restart in progress finishes first; refusing here would
        // strand a meeting the user has already been told is finishing.
        while transitioning { try? await Task.sleep(nanoseconds: 50_000_000) }
        guard phase != .idle, let processor else { return nil }
        transitioning = true
        let wasRecording = phase == .recording
        // Idle at once: capture is ending, and the last utterance's flush is
        // bookkeeping the user should not have to watch a timer for.
        phase = .idle
        ticker?.cancel()
        ticker = nil
        if wasRecording { await endPart() }
        let tasks = Array(flushing.values)
        for task in tasks { await task.value }
        flushing = [:]
        processor.setEndedAt(Date())
        connection = .unavailable
        level = 0
        interim = ""
        interims = [:]
        self.processor = nil
        transitioning = false
        Log.session.info("meeting stopped after \(Int(processor.document.meta.durationSeconds))s of audio")
        Task { await processor.finish() }
        return processor
    }

    public func setMicMuted(_ muted: Bool) {
        mute.isMuted = muted
        micMuted = muted
    }

    /// Quit with a meeting in flight: nothing here can await, so record where
    /// things stand and let launch recovery finish the notes from disk.
    public func prepareForTermination() {
        guard let processor, phase != .idle else { return }
        generation += 1
        for relay in relays {
            if let candidate = relay.candidate { Task { await candidate.abort() } }
            if let active = relay.active { Task { await active.session.abort() } }
        }
        let frames = relays.map(\.router.framesDelivered).max() ?? 0
        processor.updatePart(partIndex) { $0.frames = max($0.frames, frames) }
        processor.setStatus(.interrupted)
        processor.saveSynchronously()
    }

    // MARK: - Parts

    private func startPart() throws {
        guard let processor else { return }
        partIndex += 1
        let part = MeetingPart(index: partIndex, startedAt: Date())
        processor.addPart(part)
        let source = makeAudioSource()
        source.onLevel = { [weak self] level in
            Task { @MainActor [weak self] in self?.level = level }
        }
        source.onDied = { [weak self] message in
            Task { @MainActor [weak self] in self?.captureDied(message) }
        }
        // Hub buffers the handful of frames that can arrive before we know
        // whether system audio started, then drains them atomically into the
        // attached channel router(s) so frame 0 is never lost.
        let hub = MeetingFrameHub()
        let system: Bool
        do {
            system = try source.start(folder: processor.document.folder, part: part, mute: mute,
                                      deliver: { [hub] frame in hub.deliver(frame) })
        } catch {
            processor.updatePart(part.index, save: true) { $0.ended = true }
            throw error
        }
        let partRelays = system
            ? [ChannelRelay(channel: .me), ChannelRelay(channel: .them)]
            : [ChannelRelay(channel: nil)]
        relays = partRelays
        let links: [(ChannelRelay, LiveLink)] = partRelays.compactMap { relay in
            attachFirstSession(on: relay).map { (relay, $0) }
        }
        hub.attach(mic: partRelays[0].router, system: system ? partRelays[1].router : nil)
        refreshConnection()

        audio = source
        partOpen = true
        systemAudioActive = system
        processor.updatePart(part.index, save: true) { $0.hasSystemAudio = system }
        partStartedAt = Date()
        for (relay, link) in links {
            connect(link, on: relay)
        }
    }

    /// The first session of a part attaches before its handshake: the ring
    /// holds the opening seconds, so the start of a meeting needs no batch call.
    private func attachFirstSession(on relay: ChannelRelay) -> LiveLink? {
        guard let processor else { return nil }
        guard let session = makeLiveSession?() else {
            relay.currentChunk = processor.openChunk(part: partIndex, startFrame: relay.router.framesDelivered,
                                                     status: .buffering, channel: relay.channel)
            relay.connection = .unavailable
            return nil
        }
        let start = relay.router.attach { pcm in session.enqueue(pcm) }
        let chunk = processor.openChunk(part: partIndex, startFrame: start, status: .streaming, channel: relay.channel)
        let link = LiveLink(session: session, chunk: chunk, channel: relay.channel,
                            chunkStart: processor.document.meta.meetingSeconds(part: partIndex, frame: start))
        relay.active = link
        relay.currentChunk = chunk
        relay.connection = .connecting
        return link
    }

    private func connect(_ link: LiveLink, on relay: ChannelRelay) {
        listen(to: link, on: relay)
        Task { [weak self] in
            do {
                try await link.session.start()
                guard let self, relay.active === link else { return }
                relay.connection = .live
                relay.reconnectAttempts = 0
                self.refreshConnection()
            } catch {
                self?.linkFailed(link, on: relay, reason: "setup failed: \(error)")
            }
        }
    }

    private func endPart() async {
        guard let processor, partOpen else { return }
        partOpen = false
        generation += 1
        let activeRelays = relays
        for relay in activeRelays {
            if let candidate = relay.candidate {
                relay.candidate = nil
                Task { await candidate.abort() }
            }
        }
        let source = audio
        audio = nil
        // Stop first: the drain delivers the last buffers, and they belong to
        // these chunks and their sessions.
        let result = await source?.stop()
        var maxBoundary: Int64 = 0
        for relay in activeRelays {
            let boundary = relay.router.attach(nil)
            maxBoundary = max(maxBoundary, boundary)
            if let current = relay.currentChunk {
                processor.updateChunk(current) { $0.endFrame = boundary }
                if let link = relay.active {
                    relay.active = nil
                    flush(link)
                } else {
                    processor.updateChunk(current) { $0.status = boundary > $0.startFrame ? .awaitingBatch : .batched }
                }
            }
            relay.currentChunk = nil
            relay.connection = .unavailable
        }
        relays = []
        refreshConnection()
        processor.updatePart(partIndex, save: true) {
            $0.frames = maxBoundary
            $0.mutedRanges = result?.mutedRanges ?? []
            $0.ended = true
        }
        previousPartsSeconds += MeetingAudio.seconds(maxBoundary)
        partStartedAt = nil
        elapsed = previousPartsSeconds
        level = 0
        interim = ""
        interims = [:]
    }

    private func captureDied(_ message: String) {
        guard phase == .recording, !transitioning, audio != nil else { return }
        Log.audio.error("meeting capture died (\(message, privacy: .public)) — restarting")
        onNotice?("\(message) — reconnecting the meeting mic")
        transitioning = true
        Task { [weak self] in
            guard let self else { return }
            await self.endPart()
            self.transitioning = false
            for delay in [1.5, 3.0, 6.0] {
                try? await Task.sleep(nanoseconds: UInt64(delay * 1_000_000_000))
                guard self.phase == .recording else { return }
                do {
                    try self.startPart()
                    return
                } catch {
                    Log.audio.error("meeting mic restart failed: \(String(describing: error), privacy: .public)")
                }
            }
            self.phase = .paused
            self.processor?.setStatus(.paused)
            self.onNotice?("Meeting paused — the microphone is unavailable")
        }
    }

    // MARK: - The Live relay

    private func listen(to link: LiveLink, on relay: ChannelRelay) {
        link.events = Task { [weak self, link, relay] in
            for await event in link.session.events {
                self?.handle(event, from: link, on: relay)
            }
        }
    }

    private func handle(_ event: MeetingLiveEvent, from link: LiveLink, on relay: ChannelRelay) {
        switch event {
        case .interim(let text):
            if link === relay.active {
                let formatted = Self.formatLine(text, channel: relay.channel)
                latestLine = formatted
                if let channel = relay.channel {
                    interims[channel] = text
                    interim = formatted
                } else {
                    interim = text
                }
            }
        case .final(let text):
            let estimatedOffset: Double
            if link.sawActivityStart {
                estimatedOffset = link.chunkStart + link.lastActivityStart
            } else {
                estimatedOffset = processor?.document.meta.meetingSeconds(
                    part: partIndex, frame: relay.router.framesDelivered
                ) ?? link.chunkStart
            }
            let start = max(link.lastSegmentStart, estimatedOffset)
            link.lastSegmentStart = start
            link.sawActivityStart = false
            processor?.appendFinal(chunk: link.chunk, text: text, start: start, channel: relay.channel)
            latestLine = Self.formatLine(text, channel: relay.channel)
            if let channel = relay.channel {
                interims.removeValue(forKey: channel)
                if let other = interims.first {
                    interim = Self.formatLine(other.value, channel: other.key)
                } else {
                    interim = ""
                }
            } else {
                interim = ""
            }
        case .usage(let audioTokens, let textTokens):
            processor?.addUsage(audioTokens: audioTokens, textTokens: textTokens)
        case .activityStart(let offset):
            link.speechActive = true
            link.lastActivityStart = offset
            link.sawActivityStart = true
        case .activityEnd:
            link.speechActive = false
            link.quietSince = Date()
        case .goAway:
            if link === relay.active { relay.goAwayPending = true }
        case .failed(let why):
            linkFailed(link, on: relay, reason: why)
        case .setupComplete:
            break
        }
    }

    private static func formatLine(_ text: String, channel: MeetingChannel?) -> String {
        guard let channel else { return text }
        return "\(channel.displayName): \(text)"
    }

    private func linkFailed(_ link: LiveLink, on relay: ChannelRelay, reason: String) {
        guard !link.failed else { return }
        link.failed = true
        let label = relay.channel?.rawValue ?? "mono"
        Log.transcription.info("meeting live session [\(label, privacy: .public)] failed: \(reason, privacy: .public)")
        guard link === relay.active else { return } // a flushing session: its chunk goes to batch
        relay.active = nil
        relay.router.attach(nil)
        processor?.updateChunk(link.chunk) { $0.status = .buffering }
        relay.connection = .reconnecting
        relay.nextConnectAt = Date().addingTimeInterval(backoff(relay.reconnectAttempts))
        refreshConnection()
    }

    private func backoff(_ attempt: Int) -> TimeInterval {
        timing.reconnectBackoff[min(max(0, attempt), timing.reconnectBackoff.count - 1)]
    }

    /// Opens the next session while the current one keeps streaming; the switch
    /// happens only once it is ready, so a rotation never leaves a hole.
    private func beginHandoff(on relay: ChannelRelay) {
        guard relay.candidate == nil, let session = makeLiveSession?() else { return }
        relay.candidate = session
        let generation = self.generation
        if relay.active == nil {
            relay.connection = .reconnecting
            refreshConnection()
        }
        Task { [weak self] in
            do {
                try await session.start()
            } catch {
                guard let self, self.generation == generation, relay.candidate === session else { return }
                relay.candidate = nil
                relay.reconnectAttempts += 1
                relay.nextConnectAt = Date().addingTimeInterval(self.backoff(relay.reconnectAttempts - 1))
                let label = relay.channel?.rawValue ?? "mono"
                Log.transcription.info("meeting live session [\(label, privacy: .public)] did not open: \(String(describing: error), privacy: .public)")
                return
            }
            guard let self, self.generation == generation, self.phase == .recording, relay.candidate === session else {
                await session.abort()
                return
            }
            relay.candidate = nil
            self.adopt(session, on: relay)
        }
    }

    private func adopt(_ session: MeetingLiveSession, on relay: ChannelRelay) {
        guard let processor else { return }
        let boundary = relay.router.attach { pcm in session.enqueue(pcm) }
        let previous = relay.active
        if let previousChunk = relay.currentChunk {
            processor.updateChunk(previousChunk) { chunk in
                chunk.endFrame = boundary
                if previous == nil {
                    chunk.status = boundary > chunk.startFrame ? .awaitingBatch : .batched
                }
            }
        }
        let chunk = processor.openChunk(part: partIndex, startFrame: boundary, status: .streaming, channel: relay.channel)
        let link = LiveLink(session: session, chunk: chunk, channel: relay.channel,
                            chunkStart: processor.document.meta.meetingSeconds(part: partIndex, frame: boundary))
        relay.active = link
        relay.currentChunk = chunk
        relay.connection = .live
        relay.reconnectAttempts = 0
        relay.goAwayPending = false
        refreshConnection()
        listen(to: link, on: relay)
        if let previous { flush(previous) }
    }

    /// Asks a detached session for its last utterance, then settles its chunk:
    /// clean means its finals stand; anything else sends the span to batch.
    private func flush(_ link: LiveLink) {
        guard let processor else { return }
        let id = UUID()
        let task = Task { [weak self, processor] in
            let clean = await link.session.finish()
            processor.updateChunk(link.chunk) { $0.status = clean && !link.failed ? .complete : .awaitingBatch }
            self?.flushing.removeValue(forKey: id)
        }
        flushing[id] = task
    }

    private func cutBufferedChunk(on relay: ChannelRelay) {
        guard let processor, let current = relay.currentChunk else { return }
        let boundary = relay.router.attach(nil)
        processor.updateChunk(current) { $0.endFrame = boundary; $0.status = .awaitingBatch }
        relay.currentChunk = processor.openChunk(part: partIndex, startFrame: boundary, status: .buffering, channel: relay.channel)
    }

    private func refreshConnection() {
        guard !relays.isEmpty else {
            connection = .unavailable
            return
        }
        if relays.contains(where: { $0.connection == .reconnecting }) {
            connection = .reconnecting
        } else if relays.contains(where: { $0.connection == .connecting }) {
            connection = .connecting
        } else if relays.contains(where: { $0.connection == .live }) {
            connection = .live
        } else {
            connection = .unavailable
        }
    }

    // MARK: - Tick

    private func startTicking() {
        ticker?.cancel()
        ticker = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 500_000_000)
                self?.tick()
            }
        }
    }

    private func tick() {
        guard let processor else { return }
        processor.pump()
        guard phase == .recording, !transitioning else { return }
        let now = Date()
        elapsed = previousPartsSeconds + (partStartedAt.map { now.timeIntervalSince($0) } ?? 0)
        if now.timeIntervalSince(lastPartSave) >= 5 {
            lastPartSave = now
            let frames = relays.map(\.router.framesDelivered).max() ?? 0
            processor.updatePart(partIndex) { $0.frames = frames }
        }
        for relay in relays {
            if let link = relay.active {
                let age = now.timeIntervalSince(link.startedAt)
                let quiet = !link.speechActive
                    && (link.quietSince.map { now.timeIntervalSince($0) >= timing.quietBeforeRotation } ?? true)
                if relay.candidate == nil, now >= relay.nextConnectAt,
                   relay.goAwayPending || age >= timing.hardRotation || (age >= timing.softRotation && quiet) {
                    beginHandoff(on: relay)
                }
            } else if let current = relay.currentChunk, let chunk = processor.chunk(current) {
                if relay.router.framesDelivered - chunk.startFrame >= MeetingAudio.frames(timing.bufferedChunkLimit) {
                    cutBufferedChunk(on: relay)
                }
                if makeLiveSession != nil, relay.candidate == nil, now >= relay.nextConnectAt {
                    beginHandoff(on: relay)
                }
            }
        }
    }
}
