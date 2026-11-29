import CryptoKit
import Foundation
import Network
import Testing
@testable import BentoCore

private final class StubFieldRepo: FieldDocRepository {
    var docs: [String: FieldDoc] = [:]
    func doc(_ id: String) -> FieldDoc? { docs[id] }
    func save(_ doc: FieldDoc, remote: Bool) { docs[doc.id] = doc }
    var allDocs: [FieldDoc] { Array(docs.values) }
}

/// Loopback HTTP + WebSocket stub that can stall `/v1/health` or the initial `snapshot` frame
/// to simulate a half-open connection left behind by sleep or a silent drop.
private final class StallingSyncStub: @unchecked Sendable {
    private let queue = DispatchQueue(label: "test.stalling-sync-stub")
    private let lock = NSLock()
    private let listener: NWListener
    private let stallSnapshots: Int
    private let stallHealth: Int
    private let snapshotDelayMs: Int
    private var connections: [NWConnection] = []
    private var _wsAttempts = 0
    private var _healthAttempts = 0

    private(set) var port: UInt16 = 0

    var wsAttempts: Int { lock.withLock { _wsAttempts } }
    var healthAttempts: Int { lock.withLock { _healthAttempts } }

    init(stallSnapshots: Int = 0, stallHealth: Int = 0, snapshotDelayMs: Int = 0) throws {
        self.stallSnapshots = stallSnapshots
        self.stallHealth = stallHealth
        self.snapshotDelayMs = snapshotDelayMs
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
        guard boundPort != 0 else { throw NSError(domain: "StallingSyncStub", code: 1) }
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
            let attempt = lock.withLock { _healthAttempts += 1; return _healthAttempts }
            if attempt <= stallHealth { return }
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
                let sendSnapshot = {
                    let payload = Data(#"{"type":"snapshot","notes":[],"seq":1}"#.utf8)
                    var frame = Data([0x81, UInt8(payload.count)])
                    frame.append(payload)
                    conn.send(content: frame, completion: .contentProcessed { _ in })
                }
                if self.snapshotDelayMs > 0 {
                    self.queue.asyncAfter(deadline: .now() + .milliseconds(self.snapshotDelayMs), execute: sendSnapshot)
                } else {
                    sendSnapshot()
                }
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

private func makeTokenFile() throws -> URL {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("bento-sync-token-\(UUID().uuidString)")
    try Data("test-token-0123456789".utf8).write(to: url)
    return url
}

private let testProfile = FieldSyncProfile(
    collection: "todos",
    userAgent: "Bento-Todo-Test/1",
    logCategory: "todo.sync.test",
    noun: ("task", "tasks"),
    label: { $0.id }
)

@Suite(.serialized) @MainActor struct FieldSyncClientRecoveryTests {
    @Test func helloTimeoutRecoversFromStalledSnapshot() async throws {
        let stub = try StallingSyncStub(stallSnapshots: 1)
        let tokenURL = try makeTokenFile()
        let client = FieldSyncClient(engine: FieldSyncEngine(repo: StubFieldRepo()), profile: testProfile)
        client.helloTimeout = 0.25
        defer {
            client.stop()
            stub.stop()
            try? FileManager.default.removeItem(at: tokenURL)
        }
        client.configure(SyncServerSettings(enabled: true, server: "http://127.0.0.1:\(stub.port)", tokenFile: tokenURL.path))
        let connected = await waitUntil(timeout: 5) { client.status.state == .connected }
        #expect(connected)
        #expect(stub.wsAttempts >= 2)
    }

    @Test func wakeRecoversFromStalledConnecting() async throws {
        let stub = try StallingSyncStub(stallSnapshots: 1)
        let tokenURL = try makeTokenFile()
        let client = FieldSyncClient(engine: FieldSyncEngine(repo: StubFieldRepo()), profile: testProfile)
        client.helloTimeout = 60
        defer {
            client.stop()
            stub.stop()
            try? FileManager.default.removeItem(at: tokenURL)
        }
        client.configure(SyncServerSettings(enabled: true, server: "http://127.0.0.1:\(stub.port)", tokenFile: tokenURL.path))
        let stalled = await waitUntil(timeout: 5) { stub.wsAttempts == 1 && client.status.state == .connecting }
        #expect(stalled)
        client.handleWake()
        let connected = await waitUntil(timeout: 5) { client.status.state == .connected }
        #expect(connected)
        #expect(stub.wsAttempts >= 2)
    }

    @Test func pathChangeRecoversFromStalledConnecting() async throws {
        let stub = try StallingSyncStub(stallSnapshots: 1)
        let tokenURL = try makeTokenFile()
        let client = FieldSyncClient(engine: FieldSyncEngine(repo: StubFieldRepo()), profile: testProfile)
        client.helloTimeout = 60
        defer {
            client.stop()
            stub.stop()
            try? FileManager.default.removeItem(at: tokenURL)
        }
        client.configure(SyncServerSettings(enabled: true, server: "http://127.0.0.1:\(stub.port)", tokenFile: tokenURL.path))
        let stalled = await waitUntil(timeout: 5) { stub.wsAttempts == 1 && client.status.state == .connecting }
        #expect(stalled)
        client.pathChanged(false)
        client.pathChanged(true)
        let connected = await waitUntil(timeout: 5) { client.status.state == .connected }
        #expect(connected)
        #expect(stub.wsAttempts >= 2)
    }

    @Test func slowSnapshotSucceedsOnScaledDeadline() async throws {
        let stub = try StallingSyncStub(stallSnapshots: 0, snapshotDelayMs: 380)
        let tokenURL = try makeTokenFile()
        let client = FieldSyncClient(engine: FieldSyncEngine(repo: StubFieldRepo()), profile: testProfile)
        client.helloTimeout = 0.25
        client.maxHelloTimeout = 2.0
        defer {
            client.stop()
            stub.stop()
            try? FileManager.default.removeItem(at: tokenURL)
        }
        client.configure(SyncServerSettings(enabled: true, server: "http://127.0.0.1:\(stub.port)", tokenFile: tokenURL.path))
        let connected = await waitUntil(timeout: 6) { client.status.state == .connected }
        #expect(connected)
        #expect(stub.wsAttempts >= 2)
    }

    @Test func restAckWithStaleVersionDoesNotClearNewerInflight() {
        let repo = StubFieldRepo()
        var doc = FieldDoc(id: "t1", type: "task", createdAt: 100, updatedAt: 100)
        doc.dirty = true
        repo.save(doc, remote: false)
        let engine = FieldSyncEngine(repo: repo)
        engine.markSent(doc)
        engine.reset()
        doc.updatedAt = 200
        doc.dirty = true
        repo.save(doc, remote: false)
        engine.markSent(doc)
        // Late REST ack for version 100 must not pop or mark version 200 clean.
        engine.ack(id: "t1", seq: 1, accepted: true, version: 100)
        #expect(repo.doc("t1")?.dirty == true)
        #expect(engine.inflight["t1"] == [200])
    }

    @Test func wakeRecoversFromStalledHealthCheck() async throws {
        let stub = try StallingSyncStub(stallSnapshots: 0, stallHealth: 1)
        let tokenURL = try makeTokenFile()
        let client = FieldSyncClient(engine: FieldSyncEngine(repo: StubFieldRepo()), profile: testProfile)
        client.helloTimeout = 60
        defer {
            client.stop()
            stub.stop()
            try? FileManager.default.removeItem(at: tokenURL)
        }
        client.configure(SyncServerSettings(enabled: true, server: "http://127.0.0.1:\(stub.port)", tokenFile: tokenURL.path))
        let stalled = await waitUntil(timeout: 5) { stub.healthAttempts == 1 && client.status.state == .connecting }
        #expect(stalled)
        client.handleWake()
        let connected = await waitUntil(timeout: 5) { client.status.state == .connected }
        #expect(connected)
        #expect(stub.healthAttempts == 2)
        #expect(stub.wsAttempts == 1)
    }

    @Test func cancelSentReleasesOnlyTheFailedRestVersion() {
        let repo = StubFieldRepo()
        var doc = FieldDoc(id: "t1", type: "task", createdAt: 100, updatedAt: 100)
        doc.dirty = true
        repo.save(doc, remote: false)
        let engine = FieldSyncEngine(repo: repo)
        engine.markSent(doc) // REST v100
        doc.updatedAt = 200
        repo.save(doc, remote: false)
        engine.markSent(doc) // WS v200
        engine.cancelSent(id: "t1", version: 100)
        #expect(engine.inflight["t1"] == [200])
        engine.cancelSent(id: "t1", version: 200)
        #expect(engine.inflight["t1"] == nil)
        #expect(engine.docsToSend().map(\.id) == ["t1"])
    }
}
