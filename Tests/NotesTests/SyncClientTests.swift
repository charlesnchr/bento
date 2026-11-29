import CryptoKit
import Foundation
import Network
import Testing
@testable import Notes

/// Loopback HTTP + WebSocket stub that can drop snapshots, reject upgrades, hold puts, or simulate rollbacks.
private final class NotesStallingSyncStub: @unchecked Sendable {
    private let queue = DispatchQueue(label: "test.notes-stalling-sync-stub")
    private let lock = NSLock()
    private let listener: NWListener
    private let stallSnapshots: Int
    private let rejectWsProvider: (@Sendable () -> Bool)?
    private let pollBody: String
    private let pollBodyProvider: (@Sendable (Int) -> String)?
    private let holdPollOnFetch: Int
    private let holdPoll: DispatchSemaphore?
    private let pollHoldProvider: (@Sendable (Int) -> (DispatchSemaphore, DispatchSemaphore)?)?
    private let putEntered: DispatchSemaphore?
    private let holdPut: DispatchSemaphore?
    private let putBody: String
    private let wsSnapshotPayload: String
    private let wsSnapshotWithSinceProvider: (@Sendable (Int, Int64) -> String)?
    private let wsUpgradedOnAttempt: Int
    private let wsUpgraded: DispatchSemaphore?
    private let holdWsSnapshotOnAttempt: Int
    private let holdWsSnapshot: DispatchSemaphore?
    private let wsPutReceived: DispatchSemaphore?
    private let wsAckPayload: String?
    private var connections: [NWConnection] = []
    private var _wsAttempts = 0
    private var _pollFetches = 0
    private var _restPuts = 0
    private var _wsPuts = 0

    private(set) var port: UInt16 = 0
    var wsAttempts: Int { lock.withLock { _wsAttempts } }
    var pollFetches: Int { lock.withLock { _pollFetches } }
    var restPuts: Int { lock.withLock { _restPuts } }
    var wsPuts: Int { lock.withLock { _wsPuts } }

    init(
        stallSnapshots: Int,
        rejectWsProvider: (@Sendable () -> Bool)? = nil,
        pollBody: String = #"{"notes":[],"seq":1}"#,
        pollBodyProvider: (@Sendable (Int) -> String)? = nil,
        holdPollOnFetch: Int = 0,
        holdPoll: DispatchSemaphore? = nil,
        pollHoldProvider: (@Sendable (Int) -> (DispatchSemaphore, DispatchSemaphore)?)? = nil,
        putEntered: DispatchSemaphore? = nil,
        holdPut: DispatchSemaphore? = nil,
        putBody: String = #"{"accepted":true}"#,
        wsSnapshotPayload: String = #"{"type":"snapshot","notes":[],"seq":1}"#,
        wsSnapshotWithSinceProvider: (@Sendable (Int, Int64) -> String)? = nil,
        wsUpgradedOnAttempt: Int = 1,
        wsUpgraded: DispatchSemaphore? = nil,
        holdWsSnapshotOnAttempt: Int = 0,
        holdWsSnapshot: DispatchSemaphore? = nil,
        wsPutReceived: DispatchSemaphore? = nil,
        wsAckPayload: String? = nil
    ) throws {
        self.stallSnapshots = stallSnapshots
        self.rejectWsProvider = rejectWsProvider
        self.pollBody = pollBody
        self.pollBodyProvider = pollBodyProvider
        self.holdPollOnFetch = holdPollOnFetch
        self.holdPoll = holdPoll
        self.pollHoldProvider = pollHoldProvider
        self.putEntered = putEntered
        self.holdPut = holdPut
        self.putBody = putBody
        self.wsSnapshotPayload = wsSnapshotPayload
        self.wsSnapshotWithSinceProvider = wsSnapshotWithSinceProvider
        self.wsUpgradedOnAttempt = wsUpgradedOnAttempt
        self.wsUpgraded = wsUpgraded
        self.holdWsSnapshotOnAttempt = holdWsSnapshotOnAttempt
        self.holdWsSnapshot = holdWsSnapshot
        self.wsPutReceived = wsPutReceived
        self.wsAckPayload = wsAckPayload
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
        if reqLine.hasPrefix("GET /v1/notes") {
            let fetchNum = lock.withLock { _pollFetches += 1; return _pollFetches }
            let body = Data((pollBodyProvider?(fetchNum) ?? pollBody).utf8)
            let holdPair = pollHoldProvider?(fetchNum)
            let hold = holdPair?.1 ?? (fetchNum == holdPollOnFetch ? holdPoll : nil)
            holdPair?.0.signal()
            DispatchQueue.global().async {
                _ = hold?.wait(timeout: .now() + 10)
                let resp = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: \(body.count)\r\nConnection: close\r\n\r\n"
                conn.send(content: Data(resp.utf8) + body, completion: .contentProcessed { _ in conn.cancel() })
            }
            return
        }
        if reqLine.hasPrefix("PUT /v1/notes/") {
            lock.withLock { _restPuts += 1 }
            putEntered?.signal()
            let hold = holdPut
            let replyBody = Data(putBody.utf8)
            DispatchQueue.global().async {
                _ = hold?.wait(timeout: .now() + 10)
                let resp = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: \(replyBody.count)\r\nConnection: close\r\n\r\n"
                conn.send(content: Data(resp.utf8) + replyBody, completion: .contentProcessed { _ in conn.cancel() })
            }
            return
        }
        var wsKey: String?
        for line in lines.dropFirst() {
            if line.lowercased().hasPrefix("sec-websocket-key:") {
                wsKey = line.split(separator: ":", maxSplits: 1).last?.trimmingCharacters(in: .whitespaces)
            }
        }
        guard let wsKey else { conn.cancel(); return }
        if rejectWsProvider?() == true {
            let body = Data("blocked".utf8)
            let resp = "HTTP/1.1 403 Forbidden\r\nContent-Length: \(body.count)\r\nConnection: close\r\n\r\n"
            conn.send(content: Data(resp.utf8) + body, completion: .contentProcessed { _ in conn.cancel() })
            return
        }
        let digest = Insecure.SHA1.hash(data: Data((wsKey + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").utf8))
        let accept = Data(digest).base64EncodedString()
        let upgrade = "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: \(accept)\r\n\r\n"
        let attempt = lock.withLock { _wsAttempts += 1; return _wsAttempts }
        conn.send(content: Data(upgrade.utf8), completion: .contentProcessed { [weak self] err in
            guard let self, err == nil else { conn.cancel(); return }
            if self.wsSnapshotWithSinceProvider != nil {
                self.readWsFrames(conn, buffer: Data(), attempt: attempt, snapshotSent: false)
                return
            }
            if attempt == self.wsUpgradedOnAttempt { self.wsUpgraded?.signal() }
            if attempt > self.stallSnapshots {
                let sendSnap = { [weak self] in
                    guard let self else { return }
                    self.sendWsText(conn, self.wsSnapshotPayload)
                }
                if attempt == self.holdWsSnapshotOnAttempt, let sem = self.holdWsSnapshot {
                    DispatchQueue.global().async {
                        _ = sem.wait(timeout: .now() + 10)
                        sendSnap()
                    }
                } else {
                    sendSnap()
                }
            }
            self.readWsFrames(conn, buffer: Data(), attempt: attempt, snapshotSent: true)
        })
    }

    private func sendWsText(_ conn: NWConnection, _ text: String) {
        let payload = Data(text.utf8)
        var frame = Data([0x81])
        if payload.count < 126 {
            frame.append(UInt8(payload.count))
        } else {
            frame.append(126)
            frame.append(UInt8((payload.count >> 8) & 0xff))
            frame.append(UInt8(payload.count & 0xff))
        }
        frame.append(payload)
        conn.send(content: frame, completion: .contentProcessed { _ in })
    }

    private func readWsFrames(_ conn: NWConnection, buffer: Data, attempt: Int, snapshotSent: Bool) {
        conn.receive(minimumIncompleteLength: 1, maximumLength: 16 * 1024) { [weak self] data, _, isComplete, err in
            guard let self, err == nil else { conn.cancel(); return }
            var buf = buffer
            var sentSnap = snapshotSent
            if let data { buf.append(data) }
            while buf.count >= 2 {
                let opcode = buf[0] & 0x0f
                let masked = (buf[1] & 0x80) != 0
                var len = Int(buf[1] & 0x7f)
                var headerLen = 2
                if len == 126 {
                    guard buf.count >= 4 else { break }
                    len = (Int(buf[2]) << 8) | Int(buf[3])
                    headerLen = 4
                } else if len == 127 {
                    guard buf.count >= 10 else { break }
                    len = 0
                    for i in 2..<10 { len = (len << 8) | Int(buf[i]) }
                    headerLen = 10
                }
                let maskLen = masked ? 4 : 0
                let total = headerLen + maskLen + len
                guard buf.count >= total else { break }
                var payload = Data(buf[(headerLen + maskLen)..<total])
                if masked {
                    let mask = Array(buf[headerLen..<(headerLen + 4)])
                    for i in 0..<payload.count { payload[i] ^= mask[i % 4] }
                }
                buf.removeFirst(total)
                if opcode == 0x1, let text = String(data: payload, encoding: .utf8) {
                    if !sentSnap, let provider = self.wsSnapshotWithSinceProvider,
                       let obj = try? JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any],
                       obj["type"] as? String == "hello" {
                        sentSnap = true
                        let since = (obj["since"] as? NSNumber)?.int64Value ?? 0
                        if attempt == self.wsUpgradedOnAttempt { self.wsUpgraded?.signal() }
                        let snap = provider(attempt, since)
                        if attempt == self.holdWsSnapshotOnAttempt, let sem = self.holdWsSnapshot {
                            DispatchQueue.global().async {
                                _ = sem.wait(timeout: .now() + 10)
                                self.sendWsText(conn, snap)
                            }
                        } else {
                            self.sendWsText(conn, snap)
                        }
                    } else if text.contains("\"type\":\"put\"") {
                        self.lock.withLock { self._wsPuts += 1 }
                        self.wsPutReceived?.signal()
                        if let ack = self.wsAckPayload { self.sendWsText(conn, ack) }
                    }
                }
            }
            if isComplete { conn.cancel(); return }
            self.readWsFrames(conn, buffer: buf, attempt: attempt, snapshotSent: sentSnap)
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

    @Test func confirmedServerRollbackInvalidatesPreRestoreRestPut() async throws {
        final class Flag: @unchecked Sendable {
            private let lock = NSLock()
            private var value = false
            func get() -> Bool { lock.withLock { value } }
            func set(_ v: Bool) { lock.withLock { value = v } }
        }
        let allowWs = Flag()
        let putEntered = DispatchSemaphore(value: 0)
        let releasePreRestorePut = DispatchSemaphore(value: 0)
        let secondWsUpgraded = DispatchSemaphore(value: 0)
        let releaseSecondWsSnapshot = DispatchSemaphore(value: 0)
        let wsPutReceived = DispatchSemaphore(value: 0)
        let stub = try NotesStallingSyncStub(
            stallSnapshots: 0,
            rejectWsProvider: { !allowWs.get() },
            pollBody: #"{"notes":[],"seq":10}"#,
            putEntered: putEntered,
            holdPut: releasePreRestorePut,
            putBody: #"{"accepted":true,"note":{"id":"n1","body":"local-edit","created_at":1,"updated_at":200,"deleted":false,"device":"MacA","seq":11}}"#,
            wsSnapshotPayload: #"{"type":"snapshot","notes":[],"seq":5}"#,
            wsUpgradedOnAttempt: 2,
            wsUpgraded: secondWsUpgraded,
            holdWsSnapshotOnAttempt: 2,
            holdWsSnapshot: releaseSecondWsSnapshot,
            wsPutReceived: wsPutReceived,
            wsAckPayload: #"{"type":"ack","id":"n1","seq":6,"accepted":true}"#
        )
        let tokenURL = try makeNotesTokenFile()
        let repo = MemoryRepo()
        repo.save(remote("n1", "base", updated: 100, seq: 10))
        repo.lastSeq = 10
        let engine = SyncEngine(repo: repo)
        let client = SyncClient(engine: engine)
        defer {
            releasePreRestorePut.signal()
            releaseSecondWsSnapshot.signal()
            client.stop()
            stub.stop()
            try? FileManager.default.removeItem(at: tokenURL)
        }

        client.configure(SyncSettings(enabled: true, server: "http://127.0.0.1:\(stub.port)", tokenFile: tokenURL.path))
        let polling = await waitUntil(timeout: 15) {
            client.status.state == .polling && stub.pollFetches >= 1 && client.status.lastSync != nil
        }
        #expect(polling)

        var edited = repo.notes["n1"]!
        edited.body = "local-edit"; edited.updatedAt = 200; edited.dirty = true
        repo.save(edited)
        client.localChange()
        let gotPut = await Task.detached { putEntered.wait(timeout: .now() + 5) == .success }.value
        #expect(gotPut)

        // WebSocket attempt 1 reports a confirmed server rollback to seq 5 and reconnects for since=0 (attempt 2).
        allowWs.set(true)
        client.syncNow()
        let gotSecondWs = await Task.detached { secondWsUpgraded.wait(timeout: .now() + 10) == .success }.value
        #expect(gotSecondWs)

        // Release the pre-restore REST PUT 200 reply before the since=0 snapshot arrives: it must be discarded.
        releasePreRestorePut.signal()
        try? await Task.sleep(for: .milliseconds(300))
        #expect(repo.notes["n1"]?.dirty == true)
        #expect(repo.lastSeq == 0)

        // Deliver the empty since=0 snapshot from the restored server: n1 must still be resent over WS.
        releaseSecondWsSnapshot.signal()
        let resent = await Task.detached { wsPutReceived.wait(timeout: .now() + 10) == .success }.value
        #expect(resent)
        let synced = await waitUntil(timeout: 10) {
            client.status.state == .connected && repo.notes["n1"]?.dirty == false && repo.lastSeq == 6
        }
        #expect(synced)
    }

    @Test func rollbackClearsDeferredUpdatesSoRejectedAckAppliesRestoredWinner() {
        let repo = MemoryRepo()
        let engine = SyncEngine(repo: repo)
        engine.device = "MacA"
        var base = remote("n1", "base", updated: 50, seq: 10)
        base.device = "MacB"
        base.remoteOrigin = "other"
        base.remoteHeads = ["other": SyncHead(at: 50, hash: NoteText.hash("base"))]
        engine.applyRemote(base)

        var localEdit = repo.notes["n1"]!
        localEdit.body = "local100"; localEdit.updatedAt = 100; localEdit.dirty = true
        repo.save(localEdit)
        engine.markSent(localEdit)

        var preRestore11 = remote("n1", "pre-restore-11", updated: 150, seq: 11)
        preRestore11.device = "MacB"
        preRestore11.remoteOrigin = "other"
        preRestore11.remoteHeads = ["other": SyncHead(at: 150, hash: NoteText.hash("pre-restore-11"))]
        engine.applyRemote(preRestore11)
        #expect(engine.highWaterSeq == 11)

        // Confirmed rollback to seq 5 must clear deferred updates, cursor, and in-flight state.
        #expect(engine.applySnapshot([], seq: 5))
        #expect(repo.lastSeq == 0)
        #expect(!engine.hasInflight)

        // Resync from 0 on restored server (seq 5), resend n1, and get a rejected ack with winner at seq 6.
        #expect(!engine.applySnapshot([], seq: 5))
        let resent = repo.notes["n1"]!
        engine.markSent(resent)
        engine.ack(id: "n1", seq: 6, accepted: false, version: resent.updatedAt)
        var winner6 = remote("n1", "restored-winner-6", updated: 200, seq: 6)
        winner6.device = "MacC"
        winner6.remoteOrigin = "third"
        winner6.remoteHeads = ["third": SyncHead(at: 200, hash: NoteText.hash("restored-winner-6"))]
        engine.applyRemote(winner6)
        #expect(repo.notes["n1"]?.body == "restored-winner-6")
        #expect(repo.notes["n1"]?.seq == 6)
        #expect(repo.lastSeq == 6)
    }

    @Test func restoreWithReusedSeqAppliesDeletion() {
        let repo = MemoryRepo()
        let engine = SyncEngine(repo: repo)
        engine.device = "MacA"
        // Client has clean live note at seq 9 and cursor at 10.
        engine.applyRemote(remote("n1", "live", updated: 100, seq: 9))
        engine.applyRemote(remote("n2", "other", updated: 110, seq: 10))
        #expect(repo.lastSeq == 10)
        #expect(repo.notes["n1"]?.deleted == false)

        // Restored server reuses seq 9 for n1's deletion: rollback triggers resync from 0.
        #expect(engine.applySnapshot([], seq: 9))
        #expect(repo.lastSeq == 0)

        // During the since=0 snapshot, saving an earlier note (seq 1) must not commit lastSeq off 0
        // before the full snapshot finishes, so a crash/relaunch mid-snapshot stays in restore mode.
        let firstNote = remote("n-first", "first", updated: 150, seq: 1)
        var tombstone = remote("n1", "", updated: 200, seq: 9)
        tombstone.deleted = true
        var lastSeqAfterFirstNote: Int64?
        let relaunched1 = SyncEngine(repo: repo)
        relaunched1.device = "MacA"
        relaunched1.onRemoteChange = { note, _ in
            if note.id == "n-first" { lastSeqAfterFirstNote = repo.lastSeq }
        }
        #expect(!relaunched1.applySnapshot([firstNote, tombstone], seq: 9))
        #expect(lastSeqAfterFirstNote == 0)
        #expect(repo.notes["n-first"]?.seq == 1)
        #expect(repo.notes["n1"]?.deleted == true)
        #expect(repo.notes["n1"]?.seq == 9)
        #expect(repo.lastSeq == 9)

        // Also simulate an interrupted restore where firstNote was already saved while lastSeq stayed 0.
        let repo2 = MemoryRepo()
        let e2 = SyncEngine(repo: repo2)
        e2.device = "MacA"
        e2.applyRemote(remote("n1", "live", updated: 100, seq: 9))
        e2.applyRemote(remote("n2", "other", updated: 110, seq: 10))
        #expect(e2.applySnapshot([], seq: 9))
        repo2.save(firstNote)
        #expect(repo2.lastSeq == 0)
        let relaunched2 = SyncEngine(repo: repo2)
        relaunched2.device = "MacA"
        #expect(!relaunched2.applySnapshot([firstNote, tombstone], seq: 9))
        #expect(repo2.notes["n1"]?.deleted == true)
        #expect(repo2.notes["n1"]?.seq == 9)
        #expect(repo2.lastSeq == 9)
    }

    @Test func restoredServerAtOldSeqAfterPreRestorePutReplyStillTriggersRollback() async throws {
        final class Flag: @unchecked Sendable {
            private let lock = NSLock()
            private var value = false
            func get() -> Bool { lock.withLock { value } }
            func set(_ v: Bool) { lock.withLock { value = v } }
        }
        let allowWs = Flag()
        let putEntered = DispatchSemaphore(value: 0)
        let releasePreRestorePut = DispatchSemaphore(value: 0)
        let firstWsUpgraded = DispatchSemaphore(value: 0)
        let releaseFirstWsSnapshot = DispatchSemaphore(value: 0)
        let wsPutReceived = DispatchSemaphore(value: 0)
        let stub = try NotesStallingSyncStub(
            stallSnapshots: 0,
            rejectWsProvider: { !allowWs.get() },
            pollBody: #"{"notes":[],"seq":10}"#,
            putEntered: putEntered,
            holdPut: releasePreRestorePut,
            putBody: #"{"accepted":true,"note":{"id":"n1","body":"lost-on-restore","created_at":2,"updated_at":200,"deleted":false,"device":"MacA","seq":11}}"#,
            wsSnapshotPayload: #"{"type":"snapshot","notes":[],"seq":10}"#,
            wsUpgradedOnAttempt: 1,
            wsUpgraded: firstWsUpgraded,
            holdWsSnapshotOnAttempt: 1,
            holdWsSnapshot: releaseFirstWsSnapshot,
            wsPutReceived: wsPutReceived,
            wsAckPayload: #"{"type":"ack","id":"n1","seq":11,"accepted":true}"#
        )
        let tokenURL = try makeNotesTokenFile()
        let repo = MemoryRepo()
        repo.save(remote("n0", "kept", updated: 100, seq: 10))
        repo.lastSeq = 10
        let client = SyncClient(engine: SyncEngine(repo: repo))
        defer {
            releasePreRestorePut.signal()
            releaseFirstWsSnapshot.signal()
            client.stop()
            stub.stop()
            try? FileManager.default.removeItem(at: tokenURL)
        }

        client.configure(SyncSettings(enabled: true, server: "http://127.0.0.1:\(stub.port)", tokenFile: tokenURL.path))
        let polling = await waitUntil(timeout: 15) {
            client.status.state == .polling && stub.pollFetches >= 1 && client.status.lastSync != nil
        }
        #expect(polling)

        repo.save(local("n1", "lost-on-restore", updated: 200, dirty: true))
        client.localChange()
        let gotPut = await Task.detached { putEntered.wait(timeout: .now() + 5) == .success }.value
        #expect(gotPut)

        allowWs.set(true)
        client.syncNow()
        let gotFirstWs = await Task.detached { firstWsUpgraded.wait(timeout: .now() + 10) == .success }.value
        #expect(gotFirstWs)

        // Release the pre-restore REST PUT 200 reply FIRST so n1 becomes clean at seq 11.
        releasePreRestorePut.signal()
        let acked = await waitUntil(timeout: 10) {
            repo.lastSeq == 11 && repo.notes["n1"]?.dirty == false
        }
        #expect(acked)

        // Release the restored server's seq 10 snapshot: client must revalidate, detect rollback, and resend n1.
        releaseFirstWsSnapshot.signal()
        let resent = await Task.detached { wsPutReceived.wait(timeout: .now() + 15) == .success }.value
        #expect(resent)
        let synced = await waitUntil(timeout: 10) {
            client.status.state == .connected && repo.notes["n1"]?.dirty == false && stub.wsAttempts >= 3
        }
        #expect(synced)
    }

    @Test func revalidationPreservesOriginalSinceSoIntermediateRemoteNoteIsNotSkipped() async throws {
        final class Flag: @unchecked Sendable {
            private let lock = NSLock()
            private var value = false
            func get() -> Bool { lock.withLock { value } }
            func set(_ v: Bool) { lock.withLock { value = v } }
        }
        let allowWs = Flag()
        let firstWsUpgraded = DispatchSemaphore(value: 0)
        let releaseFirstWsSnapshot = DispatchSemaphore(value: 0)
        let holdSecondPoll = DispatchSemaphore(value: 0)
        let stub = try NotesStallingSyncStub(
            stallSnapshots: 0,
            rejectWsProvider: { !allowWs.get() },
            pollBody: #"{"notes":[],"seq":10}"#,
            holdPollOnFetch: 2,
            holdPoll: holdSecondPoll,
            putBody: #"{"accepted":false,"note":{"id":"note-B","body":"winner-B-12","created_at":2,"updated_at":300,"deleted":false,"device":"Other","seq":12}}"#,
            wsSnapshotWithSinceProvider: { attempt, since in
                if attempt == 1 {
                    return #"{"type":"snapshot","notes":[{"id":"note-A","body":"remote-A-11","created_at":3,"updated_at":250,"deleted":false,"device":"Other","seq":11}],"seq":11}"#
                } else if since <= 10 {
                    return #"{"type":"snapshot","notes":[{"id":"note-A","body":"remote-A-11","created_at":3,"updated_at":250,"deleted":false,"device":"Other","seq":11},{"id":"note-B","body":"winner-B-12","created_at":2,"updated_at":300,"deleted":false,"device":"Other","seq":12}],"seq":12}"#
                } else {
                    return #"{"type":"snapshot","notes":[],"seq":12}"#
                }
            },
            wsUpgradedOnAttempt: 1,
            wsUpgraded: firstWsUpgraded,
            holdWsSnapshotOnAttempt: 1,
            holdWsSnapshot: releaseFirstWsSnapshot
        )
        let tokenURL = try makeNotesTokenFile()
        let repo = MemoryRepo()
        repo.save(remote("n0", "base", updated: 100, seq: 10))
        repo.lastSeq = 10
        let client = SyncClient(engine: SyncEngine(repo: repo))
        defer {
            holdSecondPoll.signal()
            releaseFirstWsSnapshot.signal()
            client.stop()
            stub.stop()
            try? FileManager.default.removeItem(at: tokenURL)
        }

        client.configure(SyncSettings(enabled: true, server: "http://127.0.0.1:\(stub.port)", tokenFile: tokenURL.path))
        let polling = await waitUntil(timeout: 15) {
            client.status.state == .polling && stub.pollFetches >= 1 && client.status.lastSync != nil
        }
        #expect(polling)

        allowWs.set(true)
        client.syncNow()
        let gotFirstWs = await Task.detached { firstWsUpgraded.wait(timeout: .now() + 10) == .success }.value
        #expect(gotFirstWs)

        repo.save(local("note-B", "local-B", updated: 150, dirty: true))
        client.localChange()
        let gotWinner = await waitUntil(timeout: 10) {
            repo.notes["note-B"]?.body == "winner-B-12" && repo.notes["note-B"]?.seq == 12
        }
        #expect(gotWinner)
        #expect(repo.lastSeq == 10)

        releaseFirstWsSnapshot.signal()
        let connected = await waitUntil(timeout: 10) {
            client.status.state == .connected && repo.notes["note-A"]?.body == "remote-A-11"
        }
        #expect(connected)
        #expect(repo.notes["note-A"]?.body == "remote-A-11")
        #expect(repo.notes["note-A"]?.seq == 11)
        #expect(repo.notes["note-B"]?.body == "winner-B-12")
        #expect(repo.lastSeq == 12)
    }

    @Test func wsTakeoverPreservesPendingPollSinceWhileRestRetryIsHeld() async throws {
        final class Flag: @unchecked Sendable {
            private let lock = NSLock()
            private var value = false
            func get() -> Bool { lock.withLock { value } }
            func set(_ v: Bool) { lock.withLock { value = v } }
        }
        let allowWs = Flag()
        let poll2Entered = DispatchSemaphore(value: 0)
        let releasePoll2 = DispatchSemaphore(value: 0)
        let poll3Entered = DispatchSemaphore(value: 0)
        let holdPoll3 = DispatchSemaphore(value: 0)
        let stub = try NotesStallingSyncStub(
            stallSnapshots: 0,
            rejectWsProvider: { !allowWs.get() },
            pollBodyProvider: { fetchNum in
                switch fetchNum {
                case 1, 2: return #"{"notes":[],"seq":10}"#
                default: return #"{"notes":[],"seq":11}"#
                }
            },
            pollHoldProvider: { fetchNum in
                switch fetchNum {
                case 2: return (poll2Entered, releasePoll2)
                case 3: return (poll3Entered, holdPoll3)
                default: return nil
                }
            },
            putBody: #"{"accepted":true,"note":{"id":"note-B","body":"local-B","created_at":2,"updated_at":150,"deleted":false,"device":"MacA","seq":11}}"#,
            wsSnapshotWithSinceProvider: { _, since in
                if since <= 10 {
                    return #"{"type":"snapshot","notes":[{"id":"note-A","body":"remote-A-10","created_at":3,"updated_at":250,"deleted":false,"device":"Other","seq":10}],"seq":11}"#
                } else {
                    return #"{"type":"snapshot","notes":[],"seq":11}"#
                }
            }
        )
        let tokenURL = try makeNotesTokenFile()
        let repo = MemoryRepo()
        repo.save(remote("n0", "base", updated: 100, seq: 10))
        repo.lastSeq = 10
        let client = SyncClient(engine: SyncEngine(repo: repo))
        defer {
            releasePoll2.signal()
            holdPoll3.signal()
            client.stop()
            stub.stop()
            try? FileManager.default.removeItem(at: tokenURL)
        }

        client.configure(SyncSettings(enabled: true, server: "http://127.0.0.1:\(stub.port)", tokenFile: tokenURL.path))
        let polling = await waitUntil(timeout: 15) {
            client.status.state == .polling && stub.pollFetches >= 1 && client.status.lastSync != nil
        }
        #expect(polling)

        client.syncNow()
        let gotPoll2 = await Task.detached { poll2Entered.wait(timeout: .now() + 5) == .success }.value
        #expect(gotPoll2)

        repo.save(local("note-B", "local-B", updated: 150, dirty: true))
        client.localChange()
        let acked = await waitUntil(timeout: 10) {
            repo.lastSeq == 11 && repo.notes["note-B"]?.dirty == false
        }
        #expect(acked)

        // Release poll #2 (seq 10 < 11): records pendingSince=10 and starts REST retry #3 (held).
        releasePoll2.signal()
        let gotPoll3 = await Task.detached { poll3Entered.wait(timeout: .now() + 5) == .success }.value
        #expect(gotPoll3)

        // While REST retry #3 is held, Sync Now opens a WebSocket that wins takeover using pendingSince=10.
        allowWs.set(true)
        client.syncNow()
        let connected = await waitUntil(timeout: 10) { client.status.state == .connected }
        #expect(connected)
        #expect(repo.notes["note-A"]?.body == "remote-A-10")
        #expect(repo.lastSeq == 11)
    }

    @Test func wsTakeoverBeforeHeldPollReturnsDoesNotSkipNoteBehindUnorderedPutGap() async throws {
        final class Flag: @unchecked Sendable {
            private let lock = NSLock()
            private var value = false
            func get() -> Bool { lock.withLock { value } }
            func set(_ v: Bool) { lock.withLock { value = v } }
        }
        let allowWs = Flag()
        let poll2Entered = DispatchSemaphore(value: 0)
        let holdPoll2 = DispatchSemaphore(value: 0)
        let stub = try NotesStallingSyncStub(
            stallSnapshots: 0,
            rejectWsProvider: { !allowWs.get() },
            pollBodyProvider: { fetchNum in
                if fetchNum == 1 { return #"{"notes":[],"seq":10}"# }
                return #"{"notes":[{"id":"note-A","body":"remote-A-11","created_at":3,"updated_at":250,"deleted":false,"device":"Other","seq":11}],"seq":11}"#
            },
            pollHoldProvider: { fetchNum in
                fetchNum == 2 ? (poll2Entered, holdPoll2) : nil
            },
            putBody: #"{"accepted":false,"note":{"id":"note-B","body":"winner-B-12","created_at":2,"updated_at":300,"deleted":false,"device":"Other","seq":12}}"#,
            wsSnapshotWithSinceProvider: { _, since in
                if since <= 10 {
                    return #"{"type":"snapshot","notes":[{"id":"note-A","body":"remote-A-11","created_at":3,"updated_at":250,"deleted":false,"device":"Other","seq":11},{"id":"note-B","body":"winner-B-12","created_at":2,"updated_at":300,"deleted":false,"device":"Other","seq":12}],"seq":12}"#
                } else {
                    return #"{"type":"snapshot","notes":[],"seq":12}"#
                }
            }
        )
        let tokenURL = try makeNotesTokenFile()
        let repo = MemoryRepo()
        repo.save(remote("n0", "base", updated: 100, seq: 10))
        repo.lastSeq = 10
        let client = SyncClient(engine: SyncEngine(repo: repo))
        defer {
            holdPoll2.signal()
            client.stop()
            stub.stop()
            try? FileManager.default.removeItem(at: tokenURL)
        }

        client.configure(SyncSettings(enabled: true, server: "http://127.0.0.1:\(stub.port)", tokenFile: tokenURL.path))
        let polling = await waitUntil(timeout: 15) {
            client.status.state == .polling && stub.pollFetches >= 1 && client.status.lastSync != nil
        }
        #expect(polling)

        // Hold poll #2 (since=10) while a rejected REST PUT applies winner B@12.
        client.syncNow()
        let gotPoll2 = await Task.detached { poll2Entered.wait(timeout: .now() + 5) == .success }.value
        #expect(gotPoll2)

        repo.save(local("note-B", "local-B", updated: 150, dirty: true))
        client.localChange()
        let gotWinner = await waitUntil(timeout: 10) {
            repo.notes["note-B"]?.body == "winner-B-12" && repo.notes["note-B"]?.seq == 12
        }
        #expect(gotWinner)
        #expect(repo.lastSeq == 10)

        // Before poll #2 ever returns, a replacement WebSocket wins takeover and sends since=10.
        allowWs.set(true)
        client.syncNow()
        let connected = await waitUntil(timeout: 10) { client.status.state == .connected }
        #expect(connected)
        #expect(repo.notes["note-A"]?.body == "remote-A-11")
        #expect(repo.notes["note-A"]?.seq == 11)
        #expect(repo.notes["note-B"]?.body == "winner-B-12")
        #expect(repo.lastSeq == 12)
    }

    @Test func deferredUnorderedPutWinnerReplayDoesNotSkipUnseenNote() async throws {
        // Case 1 (ack replay + WS takeover before held poll returns)
        final class Flag: @unchecked Sendable {
            private let lock = NSLock()
            private var value = false
            func get() -> Bool { lock.withLock { value } }
            func set(_ v: Bool) { lock.withLock { value = v } }
        }
        let allowWs = Flag()
        let poll2Entered = DispatchSemaphore(value: 0)
        let holdPoll2 = DispatchSemaphore(value: 0)
        let stub = try NotesStallingSyncStub(
            stallSnapshots: 0,
            rejectWsProvider: { !allowWs.get() },
            pollBody: #"{"notes":[],"seq":10}"#,
            pollHoldProvider: { fetchNum in fetchNum == 2 ? (poll2Entered, holdPoll2) : nil },
            wsSnapshotWithSinceProvider: { _, since in
                if since <= 10 {
                    return #"{"type":"snapshot","notes":[{"id":"note-A","body":"remote-A-11","created_at":3,"updated_at":250,"deleted":false,"device":"Other","seq":11}],"seq":13}"#
                } else {
                    return #"{"type":"snapshot","notes":[],"seq":13}"#
                }
            }
        )
        let tokenURL = try makeNotesTokenFile()
        let repo = MemoryRepo()
        let engine = SyncEngine(repo: repo)
        var baseB = remote("note-B", "base", updated: 50, seq: 10)
        baseB.device = "Other"
        baseB.remoteOrigin = "other-install"
        baseB.remoteHeads = ["other-install": SyncHead(at: 50, hash: NoteText.hash("base"))]
        engine.applyRemote(baseB)
        let client = SyncClient(engine: engine)
        defer {
            holdPoll2.signal()
            client.stop()
            stub.stop()
            try? FileManager.default.removeItem(at: tokenURL)
        }

        client.configure(SyncSettings(enabled: true, server: "http://127.0.0.1:\(stub.port)", tokenFile: tokenURL.path))
        let polling = await waitUntil(timeout: 15) {
            client.status.state == .polling && stub.pollFetches >= 1 && client.status.lastSync != nil
        }
        #expect(polling)

        client.syncNow()
        let gotPoll2 = await Task.detached { poll2Entered.wait(timeout: .now() + 5) == .success }.value
        #expect(gotPoll2)

        var v1 = repo.notes["note-B"]!; v1.body = "edit1"; v1.updatedAt = 100; v1.dirty = true
        repo.save(v1); engine.markSent(v1)
        var v2 = repo.notes["note-B"]!; v2.body = "edit2"; v2.updatedAt = 200; v2.dirty = true
        repo.save(v2); engine.markSent(v2)

        engine.ack(id: "note-B", seq: 13, accepted: false, version: 100)
        var winner13 = remote("note-B", "other-13", updated: 300, seq: 13)
        winner13.device = "Other"; winner13.remoteOrigin = "other-install"
        winner13.remoteHeads = ["other-install": SyncHead(at: 300, hash: NoteText.hash("other-13"))]
        engine.applyRemote(winner13, ordered: false)
        #expect(repo.lastSeq == 10)

        engine.ack(id: "note-B", seq: 12, accepted: true, version: 200)
        #expect(repo.lastSeq == 10)
        #expect(engine.highWaterSeq == 13)

        // Outcome 1 (no restore): WS takes over with since=10 and fetches unseen note-A@11.
        allowWs.set(true)
        client.syncNow()
        let connected = await waitUntil(timeout: 10) { client.status.state == .connected }
        #expect(connected)
        #expect(repo.notes["note-A"]?.body == "remote-A-11")
        #expect(repo.notes["note-A"]?.seq == 11)
        #expect(repo.lastSeq == 13)

        // Outcome 2 (server restored to seq 10 after B@13 replay, including across relaunch):
        // detects rollback (10 < 13) and resends B.
        let repoR = MemoryRepo()
        let engineR = SyncEngine(repo: repoR)
        engineR.device = "MacA"
        engineR.applyRemote(baseB)
        var r1 = repoR.notes["note-B"]!; r1.body = "edit1"; r1.updatedAt = 100; r1.dirty = true
        repoR.save(r1); engineR.markSent(r1)
        var r2 = repoR.notes["note-B"]!; r2.body = "edit2"; r2.updatedAt = 200; r2.dirty = true
        repoR.save(r2); engineR.markSent(r2)
        engineR.ack(id: "note-B", seq: 13, accepted: false, version: 100)
        engineR.applyRemote(winner13, ordered: false)
        engineR.ack(id: "note-B", seq: 12, accepted: true, version: 200)
        #expect(repoR.lastSeq == 10)
        #expect(engineR.highWaterSeq == 13)
        // Fresh engine instance simulating app relaunch (confirmedSeq == nil, falls back to persisted note seqs).
        let relaunched = SyncEngine(repo: repoR)
        relaunched.device = "MacA"
        #expect(relaunched.highWaterSeq == 13)
        #expect(relaunched.applySnapshot([], seq: 10))
        #expect(repoR.lastSeq == 0)
        #expect(repoR.notes["note-B"]?.dirty == true)
        #expect(!relaunched.applySnapshot([], seq: 10))
        #expect(relaunched.notesToSend().contains(where: { $0.id == "note-B" }))

        // Case 2 (putFailed replay)
        let repo2 = MemoryRepo()
        let engine2 = SyncEngine(repo: repo2)
        engine2.device = "MacA"
        engine2.applyRemote(baseB)
        var p1 = repo2.notes["note-B"]!; p1.body = "edit1"; p1.updatedAt = 100; p1.dirty = true
        repo2.save(p1); engine2.markSent(p1)
        var p2 = repo2.notes["note-B"]!; p2.body = "edit2"; p2.updatedAt = 200; p2.dirty = true
        repo2.save(p2); engine2.markSent(p2)
        engine2.ack(id: "note-B", seq: 12, accepted: false, version: 100)
        var winner12 = remote("note-B", "other-12", updated: 250, seq: 12)
        winner12.device = "Other"; winner12.remoteOrigin = "other-install"
        winner12.remoteHeads = ["other-install": SyncHead(at: 250, hash: NoteText.hash("other-12"))]
        engine2.applyRemote(winner12, ordered: false)
        engine2.putFailed(id: "note-B", version: 200)
        #expect(repo2.lastSeq == 10)
        #expect(engine2.highWaterSeq == 12)
    }

    @Test func zeroBaselineSnapshotRevalidatesAfterConcurrentRestPutAck() async throws {
        final class Flag: @unchecked Sendable {
            private let lock = NSLock()
            private var value = false
            func get() -> Bool { lock.withLock { value } }
            func set(_ v: Bool) { lock.withLock { value = v } }
        }
        let allowWs = Flag()
        let firstWsUpgraded = DispatchSemaphore(value: 0)
        let releaseFirstWsSnapshot = DispatchSemaphore(value: 0)
        let holdSecondPoll = DispatchSemaphore(value: 0)
        let stub = try NotesStallingSyncStub(
            stallSnapshots: 0,
            rejectWsProvider: { !allowWs.get() },
            pollBody: #"{"notes":[],"seq":0}"#,
            holdPollOnFetch: 2,
            holdPoll: holdSecondPoll,
            putBody: #"{"accepted":true,"note":{"id":"note-B","body":"local-B","created_at":2,"updated_at":150,"deleted":false,"device":"MacA","seq":2}}"#,
            wsSnapshotWithSinceProvider: { attempt, since in
                if attempt == 1 {
                    return #"{"type":"snapshot","notes":[{"id":"note-A","body":"remote-A-1","created_at":3,"updated_at":100,"deleted":false,"device":"Other","seq":1}],"seq":1}"#
                } else if since == 0 {
                    return #"{"type":"snapshot","notes":[{"id":"note-A","body":"remote-A-1","created_at":3,"updated_at":100,"deleted":false,"device":"Other","seq":1},{"id":"note-B","body":"local-B","created_at":2,"updated_at":150,"deleted":false,"device":"MacA","seq":2}],"seq":2}"#
                } else {
                    return #"{"type":"snapshot","notes":[],"seq":2}"#
                }
            },
            wsUpgradedOnAttempt: 1,
            wsUpgraded: firstWsUpgraded,
            holdWsSnapshotOnAttempt: 1,
            holdWsSnapshot: releaseFirstWsSnapshot
        )
        let tokenURL = try makeNotesTokenFile()
        let repo = MemoryRepo()
        let engine = SyncEngine(repo: repo)
        engine.device = "MacA"
        var resets = 0
        engine.onServerReset = { resets += 1 }
        let client = SyncClient(engine: engine)
        defer {
            holdSecondPoll.signal()
            releaseFirstWsSnapshot.signal()
            client.stop()
            stub.stop()
            try? FileManager.default.removeItem(at: tokenURL)
        }

        // Empty initial poll at seq 0 enters Polling with lastSeq == 0 and highWaterSeq == 0.
        client.configure(SyncSettings(enabled: true, server: "http://127.0.0.1:\(stub.port)", tokenFile: tokenURL.path))
        let polling = await waitUntil(timeout: 15) {
            client.status.state == .polling && stub.pollFetches >= 1 && client.status.lastSync != nil
        }
        #expect(polling)
        #expect(repo.lastSeq == 0)
        #expect(engine.highWaterSeq == 0)

        // Start WS probe at baseline 0 and hold its snapshot at seq 1 (carrying note-A@1).
        allowWs.set(true)
        client.syncNow()
        let gotFirstWs = await Task.detached { firstWsUpgraded.wait(timeout: .now() + 10) == .success }.value
        #expect(gotFirstWs)

        // Concurrent REST PUT for note-B is accepted at seq 2: highWaterSeq becomes 2 while lastSeq stays 0.
        repo.save(local("note-B", "local-B", updated: 150, dirty: true))
        client.localChange()
        let putAcked = await waitUntil(timeout: 10) {
            stub.restPuts == 1 && engine.highWaterSeq == 2 && repo.notes["note-B"]?.dirty == false
        }
        #expect(putAcked)
        #expect(repo.lastSeq == 0)

        // Release the older snapshot at seq 1: must revalidate from baseline 0 (not fire a false rollback),
        // fetch unseen note-A@1, keep note-B clean, and not send note-B again.
        releaseFirstWsSnapshot.signal()
        let connected = await waitUntil(timeout: 10) {
            client.status.state == .connected && repo.notes["note-A"]?.body == "remote-A-1"
        }
        #expect(connected)
        #expect(resets == 0)
        #expect(repo.notes["note-A"]?.seq == 1)
        #expect(repo.notes["note-B"]?.dirty == false)
        #expect(repo.lastSeq == 2)
        #expect(stub.restPuts == 1)
        #expect(stub.wsPuts == 0)
    }
}
