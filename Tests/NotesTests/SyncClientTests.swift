import CryptoKit
import Foundation
import Network
import Testing
@testable import Notes

/// Loopback HTTP + WebSocket stub that drops the initial `snapshot` on the first N upgrades.
private final class NotesStallingSyncStub: @unchecked Sendable {
    private let queue = DispatchQueue(label: "test.notes-stalling-sync-stub")
    private let lock = NSLock()
    private let listener: NWListener
    private let stallSnapshots: Int
    private var connections: [NWConnection] = []
    private var _wsAttempts = 0

    private(set) var port: UInt16 = 0
    var wsAttempts: Int { lock.withLock { _wsAttempts } }

    init(stallSnapshots: Int) throws {
        self.stallSnapshots = stallSnapshots
        let params = NWParameters.tcp
        params.requiredLocalEndpoint = NWEndpoint.hostPort(host: .ipv4(.loopback), port: .any)
        listener = try NWListener(using: params)
        let ready = DispatchSemaphore(value: 0)
        var boundPort: UInt16 = 0
        var startError: Error?
        listener.stateUpdateHandler = { [weak listener] state in
            switch state {
            case .ready:
                boundPort = listener?.port?.rawValue ?? 0
                ready.signal()
            case .failed(let err):
                startError = err
                ready.signal()
            default:
                break
            }
        }
        listener.newConnectionHandler = { [weak self] conn in
            self?.accept(conn)
        }
        listener.start(queue: queue)
        ready.wait()
        if let startError { throw startError }
        guard boundPort != 0 else { throw NSError(domain: "NotesStallingSyncStub", code: 1) }
        port = boundPort
    }

    func stop() {
        listener.cancel()
        let active = lock.withLock {
            let copy = connections
            connections.removeAll()
            return copy
        }
        for c in active { c.cancel() }
    }

    private func accept(_ conn: NWConnection) {
        lock.withLock { connections.append(conn) }
        conn.start(queue: queue)
        readHTTPHeaders(conn, buffer: Data())
    }

    private func readHTTPHeaders(_ conn: NWConnection, buffer: Data) {
        conn.receive(minimumIncompleteLength: 1, maximumLength: 16 * 1024) { [weak self] data, _, isComplete, err in
            guard let self, err == nil else { conn.cancel(); return }
            var buf = buffer
            if let data { buf.append(data) }
            if let range = buf.range(of: Data("\r\n\r\n".utf8)) {
                let headerText = String(decoding: buf[..<range.lowerBound], as: UTF8.self)
                self.handleRequest(conn, headers: headerText)
                return
            }
            if isComplete { conn.cancel(); return }
            self.readHTTPHeaders(conn, buffer: buf)
        }
    }

    private func handleRequest(_ conn: NWConnection, headers: String) {
        let lines = headers.components(separatedBy: "\r\n")
        let reqLine = lines.first ?? ""
        if reqLine.hasPrefix("GET /v1/health") {
            let body = Data(#"{"ok":true,"collections":true,"seq":1}"#.utf8)
            let resp = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: \(body.count)\r\nConnection: close\r\n\r\n"
            conn.send(content: Data(resp.utf8) + body, completion: .contentProcessed { _ in conn.cancel() })
            return
        }
        var wsKey: String?
        for line in lines.dropFirst() {
            if line.lowercased().hasPrefix("sec-websocket-key:") {
                wsKey = line.split(separator: ":", maxSplits: 1).last?.trimmingCharacters(in: .whitespaces)
            }
        }
        guard let wsKey else { conn.cancel(); return }
        let digest = Insecure.SHA1.hash(data: Data((wsKey + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").utf8))
        let accept = Data(digest).base64EncodedString()
        let upgrade = "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: \(accept)\r\n\r\n"
        let attempt = lock.withLock { _wsAttempts += 1; return _wsAttempts }
        conn.send(content: Data(upgrade.utf8), completion: .contentProcessed { [weak self] err in
            guard let self, err == nil else { conn.cancel(); return }
            if attempt > self.stallSnapshots {
                let payload = Data(#"{"type":"snapshot","notes":[],"seq":1}"#.utf8)
                var frame = Data([0x81, UInt8(payload.count)])
                frame.append(payload)
                conn.send(content: frame, completion: .contentProcessed { _ in })
            }
            self.drain(conn)
        })
    }

    private func drain(_ conn: NWConnection) {
        conn.receive(minimumIncompleteLength: 1, maximumLength: 4096) { [weak self] _, _, isComplete, err in
            if isComplete || err != nil { conn.cancel(); return }
            self?.drain(conn)
        }
    }
}

@MainActor
private func waitUntil(timeout: TimeInterval = 5, _ condition: @MainActor () -> Bool) async -> Bool {
    let deadline = Date().addingTimeInterval(timeout)
    while Date() < deadline {
        if condition() { return true }
        try? await Task.sleep(for: .milliseconds(25))
    }
    return condition()
}

private func makeNotesTokenFile() throws -> URL {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("bento-notes-sync-token-\(UUID().uuidString)")
    try Data("test-token-0123456789".utf8).write(to: url)
    return url
}

@Suite(.serialized) @MainActor struct NotesSyncClientRecoveryTests {
    @Test func helloTimeoutRecoversFromStalledSnapshot() async throws {
        let stub = try NotesStallingSyncStub(stallSnapshots: 1)
        let tokenURL = try makeNotesTokenFile()
        let client = SyncClient(engine: SyncEngine(repo: MemoryRepo()))
        client.helloTimeout = 0.25
        defer {
            client.stop()
            stub.stop()
            try? FileManager.default.removeItem(at: tokenURL)
        }
        client.configure(SyncSettings(enabled: true, server: "http://127.0.0.1:\(stub.port)", tokenFile: tokenURL.path))
        let connected = await waitUntil(timeout: 5) { client.status.state == .connected }
        #expect(connected)
        #expect(stub.wsAttempts >= 2)
    }

    @Test func wakeRecoversFromStalledConnecting() async throws {
        let stub = try NotesStallingSyncStub(stallSnapshots: 1)
        let tokenURL = try makeNotesTokenFile()
        let client = SyncClient(engine: SyncEngine(repo: MemoryRepo()))
        client.helloTimeout = 60
        defer {
            client.stop()
            stub.stop()
            try? FileManager.default.removeItem(at: tokenURL)
        }
        client.configure(SyncSettings(enabled: true, server: "http://127.0.0.1:\(stub.port)", tokenFile: tokenURL.path))
        let stalled = await waitUntil(timeout: 5) { stub.wsAttempts == 1 && client.status.state == .connecting }
        #expect(stalled)
        client.handleWake()
        let connected = await waitUntil(timeout: 5) { client.status.state == .connected }
        #expect(connected)
        #expect(stub.wsAttempts >= 2)
    }

    @Test func pathChangeRecoversFromStalledConnecting() async throws {
        let stub = try NotesStallingSyncStub(stallSnapshots: 1)
        let tokenURL = try makeNotesTokenFile()
        let client = SyncClient(engine: SyncEngine(repo: MemoryRepo()))
        client.helloTimeout = 60
        defer {
            client.stop()
            stub.stop()
            try? FileManager.default.removeItem(at: tokenURL)
        }
        client.configure(SyncSettings(enabled: true, server: "http://127.0.0.1:\(stub.port)", tokenFile: tokenURL.path))
        let stalled = await waitUntil(timeout: 5) { stub.wsAttempts == 1 && client.status.state == .connecting }
        #expect(stalled)
        client.pathChanged(false)
        client.pathChanged(true)
        let connected = await waitUntil(timeout: 5) { client.status.state == .connected }
        #expect(connected)
        #expect(stub.wsAttempts >= 2)
    }

    @Test func restAckWithStaleVersionDoesNotClearNewerInflight() {
        let repo = MemoryRepo()
        repo.save(local("n1", "v1", updated: 100, dirty: true))
        let engine = SyncEngine(repo: repo)
        engine.markSent(repo.notes["n1"]!)
        engine.reset()
        repo.save(local("n1", "v2", updated: 200, dirty: true))
        engine.markSent(repo.notes["n1"]!)
        engine.ack(id: "n1", seq: 1, accepted: true, version: 100)
        #expect(repo.notes["n1"]?.dirty == true)
        #expect(engine.hasInflight)
    }

    @Test func lateRestRejectionDoesNotRollBackOrDropNewerWebSocketUpdate() {
        let repo = MemoryRepo()
        repo.save(local("n1", "v100", updated: 100, dirty: true))
        let engine = SyncEngine(repo: repo)
        engine.device = "MacA"
        engine.markSent(repo.notes["n1"]!) // REST PUT v100 in flight
        // WebSocket connects, sends v200, and acks it at seq 2 before REST v100 returns.
        repo.save(local("n1", "v200", updated: 200, dirty: true))
        engine.markSent(repo.notes["n1"]!)
        engine.ack(id: "n1", seq: 2, accepted: true, version: 200)
        #expect(repo.notes["n1"]?.body == "v200")
        #expect(repo.notes["n1"]?.dirty == false)
        // A newer remote update v300 (seq 3, with heads) arrives over WebSocket while REST v100 is still in flight.
        var r300 = remote("n1", "v300", updated: 300, seq: 3)
        r300.device = "MacB"
        r300.remoteOrigin = "other-install"
        r300.remoteHeads = ["other-install": SyncHead(at: 300, hash: NoteText.hash("v300"))]
        engine.applyRemote(r300)
        // Delayed REST PUT v100 returns rejected with older stored winner v150 (seq 1).
        engine.ack(id: "n1", seq: 1, accepted: false, version: 100)
        #expect(engine.applyRemote(remote("n1", "v150", updated: 150, seq: 1)) == .unchanged)
        #expect(repo.notes["n1"]?.body == "v300")
        #expect(repo.notes["n1"]?.seq == 3)
        #expect(repo.notes["n1"]?.dirty == false)
        #expect(!engine.hasInflight)
    }

    @Test func cancelSentDrainsDeferredUpdateWhenNoteIsCleanOrBlocked() {
        // Case 1: clean note after WS acked v200 while REST v100 was still in flight.
        let repo = MemoryRepo()
        let engine = SyncEngine(repo: repo)
        engine.device = "MacA"
        var base = remote("n1", "base", updated: 50, seq: 1)
        base.device = "MacB"
        base.remoteOrigin = "other-install"
        base.remoteHeads = ["other-install": SyncHead(at: 50, hash: NoteText.hash("base"))]
        engine.applyRemote(base)

        var v100 = repo.notes["n1"]!
        v100.body = "v100"; v100.updatedAt = 100; v100.dirty = true
        repo.save(v100)
        engine.markSent(v100) // REST PUT v100 in flight

        var v200 = repo.notes["n1"]!
        v200.body = "v200"; v200.updatedAt = 200; v200.dirty = true
        repo.save(v200)
        engine.markSent(v200) // WS PUT v200
        engine.ack(id: "n1", seq: 2, accepted: true, version: 200)
        #expect(repo.notes["n1"]?.syncHeads != nil)

        var r300 = remote("n1", "v300", updated: 300, seq: 3)
        r300.device = "MacB"
        r300.remoteOrigin = "other-install"
        r300.remoteHeads = ["other-install": SyncHead(at: 300, hash: NoteText.hash("v300"))]
        engine.applyRemote(r300) // must defer behind REST v100
        #expect(repo.notes["n1"]?.body == "v200")
        #expect(repo.lastSeq < 3)

        engine.cancelSent(id: "n1", version: 100)
        #expect(repo.notes["n1"]?.body == "v300")
        #expect(repo.notes["n1"]?.seq == 3)
        #expect(repo.lastSeq == 3)
        #expect(!engine.hasInflight)

        // Case 2: dirty note whose current version is blocked (unsendable) while REST v100 fails.
        let repo2 = MemoryRepo()
        let engine2 = SyncEngine(repo: repo2)
        engine2.device = "MacA"
        engine2.applyRemote(base)
        var b100 = repo2.notes["n1"]!
        b100.body = "v100"; b100.updatedAt = 100; b100.dirty = true
        repo2.save(b100)
        engine2.markSent(b100) // REST PUT v100 in flight
        var b200 = repo2.notes["n1"]!
        b200.body = "v200-oversized"; b200.updatedAt = 200; b200.dirty = true
        repo2.save(b200)
        engine2.markUnsendable(b200)
        engine2.applyRemote(r300) // must defer behind REST v100
        #expect(repo2.notes["n1"]?.body == "v200-oversized")
        #expect(repo2.lastSeq < 3)

        engine2.cancelSent(id: "n1", version: 100)
        #expect(repo2.lastSeq == 3)
        #expect(!engine2.hasInflight)
    }
}
