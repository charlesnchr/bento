import BentoCore
import CryptoKit
import Foundation
import Testing
@testable import VoiceCore

/// In-memory fake of `bento-meetings` exercising `MeetingSyncRunner` end to end without sockets.
private final class FakeMeetingsServer: MeetingSyncTransport, @unchecked Sendable {
    struct StoredFile {
        var data: Data
        var sha256: String
    }

    struct Partial {
        var data: Data
        var totalSize: UInt64
        var sha256: String
    }

    private let lock = NSLock()
    let expectedToken: String
    var maxChunkBytes: Int
    var files: [String: [String: StoredFile]] = [:]
    var partials: [String: [String: Partial]] = [:]
    var requests: [String] = []
    var seenDeviceHeaders: [String] = []
    /// Optional hook to inject a 409 conflict once at a specific chunk offset.
    var forceConflictOnce: (folder: String, name: String, serverOffset: UInt64)?
    /// Optional hook to reject specific `(folder, name)` uploads with a permanent status code (e.g. 413).
    var rejectFiles: [String: Int] = [:]

    init(token: String = "test-token-0123456789abcdef", maxChunkBytes: Int = 4096) {
        self.expectedToken = token
        self.maxChunkBytes = maxChunkBytes
    }

    private func withLock<T>(_ body: () -> T) -> T {
        lock.lock()
        defer { lock.unlock() }
        return body()
    }

    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        withLock { handle(request) }
    }

    private func handle(_ request: URLRequest) -> (Data, HTTPURLResponse) {
        let url = request.url!
        let method = request.httpMethod ?? "GET"
        let path = url.path.replacingOccurrences(of: "/v1/dictations/", with: "/v1/meetings/")
        requests.append("\(method) \(url.path)")
        if let dev = request.value(forHTTPHeaderField: "X-Device") {
            seenDeviceHeaders.append(dev)
        }

        func respond(_ status: Int, _ obj: Any) -> (Data, HTTPURLResponse) {
            let data = (try? JSONSerialization.data(withJSONObject: obj)) ?? Data()
            let resp = HTTPURLResponse(url: url, statusCode: status, httpVersion: "HTTP/1.1", headerFields: nil)!
            return (data, resp)
        }

        if method == "GET", path == "/v1/health" {
            return respond(200, [
                "ok": true,
                "service": "bento-meetings",
                "version": "0.1.0",
                "max_chunk_bytes": maxChunkBytes,
            ])
        }

        guard request.value(forHTTPHeaderField: "Authorization") == "Bearer \(expectedToken)" else {
            return respond(401, ["error": "unauthorized"])
        }

        if method == "GET", path == "/v1/meetings" {
            return respond(200, ["meetings": []])
        }

        let parts = path.split(separator: "/").map(String.init)
        // /v1/meetings/{folder}
        if method == "GET", parts.count == 3, parts[0] == "v1", parts[1] == "meetings" {
            let folder = parts[2]
            let fMap = files[folder] ?? [:]
            let pMap = partials[folder] ?? [:]
            if fMap.isEmpty && pMap.isEmpty {
                return respond(404, ["error": "not found"])
            }
            let filesJSON = fMap.mapValues { ["size": $0.data.count, "sha256": $0.sha256] as [String: Any] }
            let partialsJSON = pMap.mapValues {
                ["received_bytes": $0.data.count, "total_size": $0.totalSize, "sha256": $0.sha256] as [String: Any]
            }
            return respond(200, ["folder": folder, "files": filesJSON, "partials": partialsJSON])
        }

        // /v1/meetings/{folder}/files/{name}
        if method == "PUT", parts.count == 5, parts[0] == "v1", parts[1] == "meetings", parts[3] == "files" {
            let folder = parts[2], name = parts[4]
            if let code = rejectFiles["\(folder)/\(name)"] {
                return respond(code, ["error": "rejected with \(code)"])
            }
            let body = request.httpBody ?? Data()
            let expected = request.value(forHTTPHeaderField: "X-Content-SHA256") ?? ""
            let actual = SHA256.hash(data: body).map { String(format: "%02x", $0) }.joined()
            guard actual == expected else { return respond(400, ["error": "sha256 mismatch"]) }
            files[folder, default: [:]][name] = StoredFile(data: body, sha256: actual)
            partials[folder]?[name] = nil
            return respond(200, ["complete": true, "received_bytes": body.count, "total_size": body.count, "sha256": actual])
        }

        // /v1/meetings/{folder}/files/{name}/chunks
        if method == "PUT", parts.count == 6, parts[0] == "v1", parts[1] == "meetings", parts[3] == "files", parts[5] == "chunks" {
            let folder = parts[2], name = parts[4]
            if let code = rejectFiles["\(folder)/\(name)"] {
                return respond(code, ["error": "rejected with \(code)"])
            }
            let comps = URLComponents(url: url, resolvingAgainstBaseURL: false)
            let query = Dictionary(uniqueKeysWithValues: (comps?.queryItems ?? []).map { ($0.name, $0.value ?? "") })
            guard let offset = UInt64(query["offset"] ?? ""),
                  let total = UInt64(query["total"] ?? ""),
                  let sha256 = query["sha256"] else {
                return respond(400, ["error": "missing query params"])
            }
            let body = request.httpBody ?? Data()
            if let chunkHash = request.value(forHTTPHeaderField: "X-Chunk-SHA256") {
                let actualChunk = SHA256.hash(data: body).map { String(format: "%02x", $0) }.joined()
                guard actualChunk == chunkHash else { return respond(400, ["error": "chunk hash mismatch"]) }
            }
            if let conflict = forceConflictOnce, conflict.folder == folder, conflict.name == name {
                forceConflictOnce = nil
                if var p = partials[folder]?[name] {
                    p.data = p.data.prefix(Int(conflict.serverOffset))
                    partials[folder]?[name] = p
                }
                return respond(409, ["error": "offset mismatch", "received_bytes": conflict.serverOffset])
            }
            if offset == 0 {
                partials[folder, default: [:]][name] = Partial(data: body, totalSize: total, sha256: sha256)
            } else {
                guard var p = partials[folder]?[name],
                      p.totalSize == total, p.sha256 == sha256, UInt64(p.data.count) == offset else {
                    let received = UInt64(partials[folder]?[name]?.data.count ?? 0)
                    return respond(409, ["error": "offset mismatch", "received_bytes": received])
                }
                p.data.append(body)
                partials[folder]?[name] = p
            }
            let current = partials[folder]![name]!
            if UInt64(current.data.count) == total {
                let actual = SHA256.hash(data: current.data).map { String(format: "%02x", $0) }.joined()
                guard actual == sha256 else {
                    partials[folder]?[name] = nil
                    return respond(400, ["error": "assembled sha256 mismatch"])
                }
                files[folder, default: [:]][name] = StoredFile(data: current.data, sha256: actual)
                partials[folder]?[name] = nil
                return respond(200, ["complete": true, "received_bytes": total, "total_size": total, "sha256": actual])
            }
            return respond(200, ["complete": false, "received_bytes": current.data.count, "total_size": total, "sha256": sha256])
        }

        return respond(404, ["error": "not found"])
    }
}

@Suite struct MeetingSyncTests {
    private func makeSandbox(_ name: String) throws -> URL {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("bento-meeting-sync-\(name)-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }

    private func writeMeeting(
        root: URL,
        folderName: String,
        startedAt: Date = Date(timeIntervalSince1970: 1_760_000_000),
        status: MeetingMeta.Status = .complete,
        title: String? = "Design review",
        audioFiles: [String: Data] = [:]
    ) throws -> URL {
        let folder = root.appendingPathComponent(folderName, isDirectory: true)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        var meta = MeetingMeta(id: UUID(), startedAt: startedAt)
        meta.status = status
        meta.endedAt = startedAt.addingTimeInterval(1800)
        meta.title = title
        let doc = MeetingDocument(folder: folder, meta: meta, transcript: MeetingTranscript())
        let snapshot = try MeetingStore.snapshot(doc)
        try snapshot.transcript.write(to: MeetingStore.transcriptURL(in: folder), options: .atomic)
        try snapshot.meta.write(to: MeetingStore.metaURL(in: folder), options: .atomic)
        try snapshot.notes.write(to: MeetingStore.notesURL(in: folder), options: .atomic)
        for (name, data) in audioFiles {
            try data.write(to: folder.appendingPathComponent(name), options: .atomic)
        }
        return folder
    }

    @Test func scannerValidatesAndOrdersFiles() throws {
        let sandbox = try makeSandbox("scanner")
        defer { try? FileManager.default.removeItem(at: sandbox) }

        #expect(MeetingSyncScanner.isValidFolderName("20261205-143000-1A2B3C4D"))
        #expect(!MeetingSyncScanner.isValidFolderName(".hidden"))
        #expect(!MeetingSyncScanner.isValidFolderName("a..b"))

        #expect(MeetingSyncScanner.isUploadableFile("meeting.json"))
        #expect(MeetingSyncScanner.isUploadableFile("transcript.json"))
        #expect(MeetingSyncScanner.isUploadableFile("notes.md"))
        #expect(MeetingSyncScanner.isUploadableFile("part-1-mic.caf"))
        #expect(MeetingSyncScanner.isUploadableFile("part-2-system.caf"))
        #expect(!MeetingSyncScanner.isUploadableFile("batch-1-0.caf"))
        #expect(!MeetingSyncScanner.isUploadableFile(".DS_Store"))

        #expect(MeetingSyncScanner.asciiHeaderValue("Charles\u{2019}s MacBook Pro") == "Charles's MacBook Pro")

        let folder = try writeMeeting(
            root: sandbox,
            folderName: "20261205-143000-1A2B3C4D",
            audioFiles: [
                "part-1-system.caf": Data([1, 2, 3]),
                "part-1-mic.caf": Data([4, 5, 6]),
                "batch-1-0.caf": Data([7, 8, 9]),
            ]
        )
        let names = MeetingSyncScanner.uploadableFiles(in: folder).map(\.name)
        #expect(names == ["meeting.json", "transcript.json", "notes.md", "part-1-mic.caf", "part-1-system.caf"])
    }

    @Test func uploadsCompleteMeetingsOnlyAndSkipsUnchangedOnNextPass() async throws {
        let sandbox = try makeSandbox("basic")
        defer { try? FileManager.default.removeItem(at: sandbox) }
        let meetingsRoot = sandbox.appendingPathComponent("meetings", isDirectory: true)
        let stateURL = sandbox.appendingPathComponent("state.json")

        let folderName = "20261205-143000-1A2B3C4D"
        let micBytes = Data(repeating: 0x42, count: 1024)
        _ = try writeMeeting(root: meetingsRoot, folderName: folderName, status: .complete, audioFiles: ["part-1-mic.caf": micBytes])
        _ = try writeMeeting(root: meetingsRoot, folderName: "20261205-150000-99999999", status: .recording)

        let server = FakeMeetingsServer(maxChunkBytes: 4096)
        let runner = MeetingSyncRunner(
            meetingsRoot: meetingsRoot,
            stateURL: stateURL,
            transport: server,
            device: "Charles\u{2019}s MacBook",
            preferredChunkBytes: 4096
        )
        let baseURL = URL(string: "https://meetings.example.com")!

        let first = await runner.sync(baseURL: baseURL, token: server.expectedToken, verifyServer: true)
        #expect(first == .synced(uploadedFiles: 4))
        #expect(server.files[folderName]?.keys.sorted() == ["meeting.json", "notes.md", "part-1-mic.caf", "transcript.json"])
        #expect(server.files["20261205-150000-99999999"] == nil)
        #expect(server.seenDeviceHeaders.allSatisfy { $0 == "Charles's MacBook" })
        #expect(runner.pendingMeetingCount(forServerKey: baseURL.absoluteString) == 0)

        // Second routine pass makes zero network calls because state cache marks everything uploaded.
        let before = server.requests.count
        let second = await runner.sync(baseURL: baseURL, token: server.expectedToken, verifyServer: false)
        #expect(second == .synced(uploadedFiles: 0))
        #expect(server.requests.count == before)

        // Editing notes.md (e.g. rename) uploads only the changed file, skipping audio.
        let notesURL = meetingsRoot.appendingPathComponent(folderName).appendingPathComponent("notes.md")
        try Data("# Renamed meeting\n".utf8).write(to: notesURL, options: .atomic)
        let third = await runner.sync(baseURL: baseURL, token: server.expectedToken, verifyServer: false)
        #expect(third == .synced(uploadedFiles: 1))
        #expect(server.files[folderName]?["notes.md"]?.data == Data("# Renamed meeting\n".utf8))
    }

    @Test func chunkedUploadResumesFromPartialAndRecoversFromConflict() async throws {
        let sandbox = try makeSandbox("chunked")
        defer { try? FileManager.default.removeItem(at: sandbox) }
        let meetingsRoot = sandbox.appendingPathComponent("meetings", isDirectory: true)
        let stateURL = sandbox.appendingPathComponent("state.json")

        let folderName = "20261205-160000-ABCDEF12"
        let audio = Data((0..<10_000).map { UInt8(($0 * 17) % 251) })
        let audioHash = SHA256.hash(data: audio).map { String(format: "%02x", $0) }.joined()
        _ = try writeMeeting(root: meetingsRoot, folderName: folderName, status: .complete, audioFiles: ["part-1-mic.caf": audio])

        let server = FakeMeetingsServer(maxChunkBytes: 3000)
        // Pre-seed a partial upload of the first 3000 bytes to test resuming from offset 3000.
        server.partials[folderName] = [
            "part-1-mic.caf": .init(data: audio.prefix(3000), totalSize: UInt64(audio.count), sha256: audioHash),
        ]
        // Force one 409 conflict on the next chunk, telling client server has 3000 bytes.
        server.forceConflictOnce = (folder: folderName, name: "part-1-mic.caf", serverOffset: 3000)

        let runner = MeetingSyncRunner(meetingsRoot: meetingsRoot, stateURL: stateURL, transport: server, device: "TestMac", preferredChunkBytes: 3000)
        let baseURL = URL(string: "https://meetings.example.com")!
        let outcome = await runner.sync(baseURL: baseURL, token: server.expectedToken, verifyServer: true)

        #expect(outcome == .synced(uploadedFiles: 4))
        #expect(server.files[folderName]?["part-1-mic.caf"]?.data == audio)
        #expect(server.partials[folderName]?["part-1-mic.caf"] == nil)
    }

    @Test func fullLengthUncommittedPartialRestartsFromZeroAndCommits() async throws {
        let sandbox = try makeSandbox("stranded-partial")
        defer { try? FileManager.default.removeItem(at: sandbox) }
        let meetingsRoot = sandbox.appendingPathComponent("meetings", isDirectory: true)
        let stateURL = sandbox.appendingPathComponent("state.json")

        let folderName = "20261205-161500-DEADBEEF"
        let audio = Data((0..<8_000).map { UInt8(($0 * 13) % 251) })
        let audioHash = SHA256.hash(data: audio).map { String(format: "%02x", $0) }.joined()
        _ = try writeMeeting(root: meetingsRoot, folderName: folderName, status: .complete, audioFiles: ["part-1-mic.caf": audio])

        let server = FakeMeetingsServer(maxChunkBytes: 3000)
        // Simulate a server advertising an uncommitted partial whose received_bytes == total_size.
        server.partials[folderName] = [
            "part-1-mic.caf": .init(data: audio, totalSize: UInt64(audio.count), sha256: audioHash),
        ]

        let runner = MeetingSyncRunner(meetingsRoot: meetingsRoot, stateURL: stateURL, transport: server, device: "TestMac", preferredChunkBytes: 3000)
        let outcome = await runner.sync(baseURL: URL(string: "https://meetings.example.com")!, token: server.expectedToken, verifyServer: true)

        #expect(outcome == .synced(uploadedFiles: 4))
        #expect(server.files[folderName]?["part-1-mic.caf"]?.data == audio)
    }

    @Test func permanentRejectionOnOneFileDoesNotBlockLaterMeetings() async throws {
        let sandbox = try makeSandbox("partial-failure")
        defer { try? FileManager.default.removeItem(at: sandbox) }
        let meetingsRoot = sandbox.appendingPathComponent("meetings", isDirectory: true)
        let stateURL = sandbox.appendingPathComponent("state.json")

        let newer = "20261205-170000-22222222"
        let older = "20261205-160000-11111111"
        _ = try writeMeeting(
            root: meetingsRoot,
            folderName: newer,
            startedAt: Date(timeIntervalSince1970: 1_760_005_000),
            audioFiles: ["part-1-mic.caf": Data(repeating: 1, count: 500)]
        )
        _ = try writeMeeting(
            root: meetingsRoot,
            folderName: older,
            startedAt: Date(timeIntervalSince1970: 1_760_000_000),
            audioFiles: ["part-1-mic.caf": Data(repeating: 2, count: 500)]
        )

        let server = FakeMeetingsServer(maxChunkBytes: 4096)
        server.rejectFiles["\(newer)/part-1-mic.caf"] = 413

        let runner = MeetingSyncRunner(meetingsRoot: meetingsRoot, stateURL: stateURL, transport: server, device: "TestMac", preferredChunkBytes: 4096)
        let baseURL = URL(string: "https://meetings.example.com")!
        let outcome = await runner.sync(baseURL: baseURL, token: server.expectedToken, verifyServer: true)

        guard case .partialFailure(let uploaded, let rejected, _) = outcome else {
            Issue.record("expected partialFailure, got \(outcome)")
            return
        }
        #expect(uploaded == 7)
        #expect(rejected == 1)
        #expect(server.files[older]?.keys.sorted() == ["meeting.json", "notes.md", "part-1-mic.caf", "transcript.json"])
        #expect(runner.pendingMeetingCount(forServerKey: baseURL.absoluteString) == 0)
    }

    @Test func rejectsBadTokenAsUnauthorized() async throws {
        let sandbox = try makeSandbox("auth")
        defer { try? FileManager.default.removeItem(at: sandbox) }
        let meetingsRoot = sandbox.appendingPathComponent("meetings", isDirectory: true)
        let stateURL = sandbox.appendingPathComponent("state.json")
        try FileManager.default.createDirectory(at: meetingsRoot, withIntermediateDirectories: true)

        let server = FakeMeetingsServer(token: "right-token-0123456789")
        let runner = MeetingSyncRunner(meetingsRoot: meetingsRoot, stateURL: stateURL, transport: server, device: "TestMac")
        let outcome = await runner.sync(baseURL: URL(string: "https://meetings.example.com")!, token: "wrong-token-0123456789", verifyServer: true)
        #expect(outcome == .unauthorized)
    }
}

@Test func dictationRetentionWaitsForBothFiles() async throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    let folder = root.appendingPathComponent("session")
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: root) }
    let server = FakeMeetingsServer()
    let base = URL(string: "https://example.org")!
    let runner = MeetingSyncRunner(transport: server, preferredChunkBytes: 1024)
    let policy = RetentionPolicy(audioRetentionDays: 30, archiveServer: base.absoluteString)
    let audio = FileLayout.audioCAF(in: folder)
    try Data(repeating: 7, count: 4300).write(to: audio)
    var meta = SessionMeta(id: UUID(), startedAt: Date(timeIntervalSince1970: 100), status: .recording)
    meta.write(to: folder)
    let active = try await DictationArchive.sync(root: root, server: base, token: server.expectedToken, runner: runner)
    #expect(active == 0)
    meta.status = .inserted
    meta.rawTranscript = "Example"
    meta.write(to: folder)
    server.rejectFiles["mac-\(meta.id.uuidString)/meta.json"] = 413
    await #expect(throws: (any Error).self) {
        try await DictationArchive.sync(root: root, server: base, token: server.expectedToken, runner: runner)
    }
    policy.purgeExpiredAudio(recordingsRoot: root)
    #expect(FileManager.default.fileExists(atPath: audio.path))
    server.rejectFiles = [:]
    _ = try await DictationArchive.sync(root: root, server: base, token: server.expectedToken, runner: runner)
    #expect(server.requests.contains { $0.hasPrefix("PUT /v1/dictations/") })
    #expect(!DictationArchive.confirmed(folder, server: "https://elsewhere.example"))
    let count = server.requests.count
    _ = try await DictationArchive.sync(root: root, server: base, token: server.expectedToken, runner: runner)
    #expect(server.requests.count == count)
    policy.purgeExpiredAudio(recordingsRoot: root)
    #expect(!FileManager.default.fileExists(atPath: audio.path))
}
