import AppKit
import BentoCore
import CryptoKit
import Foundation
import Network
import os
import SystemConfiguration

/// `meetings` section of `~/.config/bento/config.json`.
/// Mirrors `notes.sync` and `todo.sync`, with its own default token file so the
/// meetings upload server can live on a separate host (e.g. a homelab).
public struct MeetingsSettings: Codable, Equatable {
    public var sync: SyncServerSettings

    public init(sync: SyncServerSettings = SyncServerSettings(tokenFile: MeetingsSettings.defaultTokenFile)) {
        self.sync = sync
    }

    /// `~/.config/bento/meetings-token`; isolated instances (`BENTO_HOME`) look
    /// inside their own config directory instead.
    public static var defaultTokenFile: String {
        if let home = ProcessInfo.processInfo.environment["BENTO_HOME"], !home.isEmpty {
            return (home as NSString).appendingPathComponent("config/meetings-token")
        }
        return "~/.config/bento/meetings-token"
    }
}

/// Observable upload status for Settings → Meetings → Sync.
@MainActor
public final class MeetingSyncStatus: ObservableObject {
    public enum State: Equatable, Sendable {
        case disabled
        case noServer
        case noToken
        case idle
        case syncing(uploaded: Int, total: Int, currentFile: String?)
        case synced
        case partialFailure(rejected: Int, reason: String)
        case offline(String)
        case unauthorized
    }

    @Published public var state: State = .disabled
    @Published public var pending: Int = 0
    @Published public var lastSync: Date?
    @Published public var lastError: String?

    public init() {}

    public var summary: String {
        switch state {
        case .disabled:
            return "Upload off"
        case .noServer:
            return "No server configured"
        case .noToken:
            return "No token file"
        case .idle:
            return pending > 0 ? "\(pending) meeting\(pending == 1 ? "" : "s") pending" : "Ready"
        case .syncing(let uploaded, let total, let currentFile):
            if total > 0 {
                let filePart = currentFile.map { " (\($0))" } ?? ""
                return "Uploading \(min(uploaded + 1, total))/\(total)\(filePart)…"
            }
            return "Checking server…"
        case .synced:
            return pending > 0 ? "\(pending) meeting\(pending == 1 ? "" : "s") pending" : "Up to date"
        case .partialFailure(let rejected, _):
            return "\(rejected) file\(rejected == 1 ? "" : "s") could not upload"
        case .offline(let reason):
            return pending > 0
                ? "Offline · \(pending) meeting\(pending == 1 ? "" : "s") pending"
                : "Offline (\(reason))"
        case .unauthorized:
            return "Token rejected"
        }
    }

    public var symbol: String {
        switch state {
        case .disabled, .noServer, .offline:
            return "icloud.slash"
        case .noToken, .unauthorized, .partialFailure:
            return "exclamationmark.icloud"
        case .syncing:
            return "icloud.and.arrow.up"
        case .idle, .synced:
            return pending > 0 ? "icloud.and.arrow.up" : "checkmark.icloud"
        }
    }

    public var isHealthy: Bool {
        switch state {
        case .idle, .syncing, .synced:
            return true
        case .disabled, .noServer, .noToken, .partialFailure, .offline, .unauthorized:
            return false
        }
    }
}

// MARK: - Transport & wire types

public protocol MeetingSyncTransport: Sendable {
    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse)
}

private final class NoArchiveRedirects: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

public final class URLSessionMeetingSyncTransport: MeetingSyncTransport, @unchecked Sendable {
    private let session: URLSession

    public init(userAgent: String = "Bento-Meetings/1", allowRedirects: Bool = true) {
        let config = URLSessionConfiguration.default
        config.waitsForConnectivity = false
        config.timeoutIntervalForRequest = 120
        config.timeoutIntervalForResource = 600
        config.httpAdditionalHeaders = ["User-Agent": userAgent]
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        self.session = URLSession(configuration: config, delegate: allowRedirects ? nil : NoArchiveRedirects(), delegateQueue: nil)
    }

    public func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let (data, response) = try await session.data(for: request)
        guard let http = response as? HTTPURLResponse else {
            throw URLError(.badServerResponse)
        }
        return (data, http)
    }
}

struct MeetingHealthResponse: Decodable, Sendable {
    let ok: Bool
    let service: String?
    let maxChunkBytes: Int?

    enum CodingKeys: String, CodingKey {
        case ok, service
        case maxChunkBytes = "max_chunk_bytes"
    }
}

struct RemoteFileEntry: Decodable, Equatable, Sendable {
    let size: UInt64
    let sha256: String
}

struct RemotePartialEntry: Decodable, Equatable, Sendable {
    let receivedBytes: UInt64
    let totalSize: UInt64
    let sha256: String

    enum CodingKeys: String, CodingKey {
        case receivedBytes = "received_bytes"
        case totalSize = "total_size"
        case sha256
    }
}

struct RemoteFolderState: Decodable, Equatable, Sendable {
    let folder: String
    let files: [String: RemoteFileEntry]
    let partials: [String: RemotePartialEntry]
}

struct UploadChunkResponse: Decodable, Sendable {
    let complete: Bool
    let receivedBytes: UInt64

    enum CodingKeys: String, CodingKey {
        case complete
        case receivedBytes = "received_bytes"
    }
}

struct ServerErrorResponse: Decodable, Sendable {
    let error: String?
    let receivedBytes: UInt64?

    enum CodingKeys: String, CodingKey {
        case error
        case receivedBytes = "received_bytes"
    }
}

// MARK: - Local file scanning & persistent state

public struct LocalMeetingFile: Equatable, Sendable {
    public let name: String
    public let url: URL
    public let size: UInt64
    public let mtimeMs: Int64
}

public enum MeetingSyncScanner {
    private static let textOrder = ["meeting.json", "transcript.json", "notes.md"]
    private static let audioExtensions: Set<String> = ["caf", "wav", "flac", "m4a"]

    /// Matches `bento-meetings`' folder validation: `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$` without `..`.
    public static func isValidFolderName(_ name: String) -> Bool {
        guard !name.isEmpty, name.utf8.count <= 128, !name.contains("..") else { return false }
        let bytes = Array(name.utf8)
        guard isASCIIAlphaNum(bytes[0]) else { return false }
        return bytes.allSatisfy { isASCIIAlphaNum($0) || $0 == 0x2D || $0 == 0x5F || $0 == 0x2E }
    }

    /// Matches `bento-meetings`' allowed file names.
    public static func isUploadableFile(_ name: String) -> Bool {
        if textOrder.contains(name) { return true }
        guard name.hasPrefix("part-") else { return false }
        let rest = name.dropFirst("part-".count)
        guard let dash = rest.firstIndex(of: "-") else { return false }
        let digits = rest[..<dash]
        guard (1...4).contains(digits.count), digits.first != "0",
              digits.utf8.allSatisfy({ $0 >= 0x30 && $0 <= 0x39 }) else {
            return false
        }
        let suffix = rest[rest.index(after: dash)...]
        guard let dot = suffix.firstIndex(of: ".") else { return false }
        let channel = suffix[..<dot]
        let ext = suffix[suffix.index(after: dot)...]
        return (channel == "mic" || channel == "system") && audioExtensions.contains(String(ext))
    }

    private static func isASCIIAlphaNum(_ b: UInt8) -> Bool {
        (b >= 0x30 && b <= 0x39) || (b >= 0x41 && b <= 0x5A) || (b >= 0x61 && b <= 0x7A)
    }

    /// Returns uploadable files in `folder`: small JSON/Markdown artifacts first, then audio files.
    public static func uploadableFiles(in folder: URL) -> [LocalMeetingFile] {
        let fm = FileManager.default
        guard let urls = try? fm.contentsOfDirectory(at: folder, includingPropertiesForKeys: [.isRegularFileKey, .fileSizeKey, .contentModificationDateKey]) else {
            return []
        }
        var found: [LocalMeetingFile] = []
        for url in urls {
            let name = url.lastPathComponent
            guard isUploadableFile(name) else { continue }
            guard let values = try? url.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey, .contentModificationDateKey]),
                  values.isRegularFile == true,
                  let fileSize = values.fileSize, fileSize >= 0 else {
                continue
            }
            let mtime = Int64(((values.contentModificationDate?.timeIntervalSince1970 ?? 0) * 1000).rounded())
            found.append(LocalMeetingFile(name: name, url: url, size: UInt64(fileSize), mtimeMs: mtime))
        }
        return found.sorted { lhs, rhs in
            let li = textOrder.firstIndex(of: lhs.name)
            let ri = textOrder.firstIndex(of: rhs.name)
            switch (li, ri) {
            case let (a?, b?): return a < b
            case (_?, nil): return true
            case (nil, _?): return false
            case (nil, nil): return lhs.name < rhs.name
            }
        }
    }

    /// Lists completed meeting folders under `root`, newest first.
    public static func completeMeetings(root: URL = MeetingStore.root) -> [(folder: URL, meta: MeetingMeta)] {
        let folders = (try? FileManager.default.contentsOfDirectory(at: root, includingPropertiesForKeys: nil)) ?? []
        return folders
            .filter { $0.hasDirectoryPath && isValidFolderName($0.lastPathComponent) }
            .compactMap { folder -> (folder: URL, meta: MeetingMeta)? in
                guard let meta = MeetingStore.loadMeta(folder: folder), meta.status == .complete else { return nil }
                return (folder: folder, meta: meta)
            }
            .sorted { $0.meta.startedAt > $1.meta.startedAt }
    }

    /// Streaming SHA-256 of a file on disk (256 KiB buffer, never loads large recordings into RAM).
    public static func sha256Hex(of url: URL) throws -> String {
        let handle = try FileHandle(forReadingFrom: url)
        defer { try? handle.close() }
        var hasher = SHA256()
        while true {
            guard let chunk = try handle.read(upToCount: 256 * 1024), !chunk.isEmpty else { break }
            hasher.update(data: chunk)
        }
        return hasher.finalize().map { String(format: "%02x", $0) }.joined()
    }

    static func sha256Hex(_ data: Data) -> String {
        SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    }

    /// Normalizes a device name to printable HTTP-header ASCII so macOS smart apostrophes
    /// (e.g. `Charles’s MacBook Pro`) are preserved cleanly by HTTP servers.
    public static func asciiHeaderValue(_ raw: String) -> String {
        let mapped = raw
            .replacingOccurrences(of: "\u{2018}", with: "'")
            .replacingOccurrences(of: "\u{2019}", with: "'")
            .replacingOccurrences(of: "\u{201C}", with: "\"")
            .replacingOccurrences(of: "\u{201D}", with: "\"")
            .replacingOccurrences(of: "\u{2013}", with: "-")
            .replacingOccurrences(of: "\u{2014}", with: "-")
            .folding(options: .diacriticInsensitive, locale: Locale(identifier: "en_US_POSIX"))
        let ascii = String(mapped.unicodeScalars.filter { $0.value >= 0x20 && $0.value <= 0x7E })
            .trimmingCharacters(in: .whitespacesAndNewlines)
        return String(ascii.prefix(128))
    }
}

struct MeetingSyncState: Codable, Equatable, Sendable {
    struct CachedHash: Codable, Equatable, Sendable {
        var size: UInt64
        var mtimeMs: Int64
        var sha256: String
    }

    struct UploadedFile: Codable, Equatable, Sendable {
        var size: UInt64
        var sha256: String
    }

    struct RejectedFile: Codable, Equatable, Sendable {
        var size: UInt64
        var sha256: String
        var reason: String
    }

    var version: Int = 1
    /// `"<folder>/<name>"` -> cached SHA-256 for `(size, mtimeMs)`.
    var hashes: [String: CachedHash] = [:]
    /// `serverKey -> folder -> fileName -> UploadedFile`.
    var uploaded: [String: [String: [String: UploadedFile]]] = [:]
    /// `serverKey -> folder -> fileName -> RejectedFile` for permanent 4xx rejections.
    var rejected: [String: [String: [String: RejectedFile]]] = [:]

    enum CodingKeys: String, CodingKey {
        case version, hashes, uploaded, rejected
    }

    init() {}

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        version = try c.decodeIfPresent(Int.self, forKey: .version) ?? 1
        hashes = try c.decodeIfPresent([String: CachedHash].self, forKey: .hashes) ?? [:]
        uploaded = try c.decodeIfPresent([String: [String: [String: UploadedFile]]].self, forKey: .uploaded) ?? [:]
        rejected = try c.decodeIfPresent([String: [String: [String: RejectedFile]]].self, forKey: .rejected) ?? [:]
    }

    static func load(from url: URL) -> MeetingSyncState {
        guard let data = try? Data(contentsOf: url),
              let state = try? JSONDecoder().decode(MeetingSyncState.self, from: data) else {
            return MeetingSyncState()
        }
        return state
    }

    func save(to url: URL) {
        let dir = url.deletingLastPathComponent()
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        guard let data = try? encoder.encode(self) else { return }
        try? data.write(to: url, options: .atomic)
    }

    mutating func sha256(for folder: String, file: LocalMeetingFile) throws -> String {
        let key = "\(folder)/\(file.name)"
        if let cached = hashes[key], cached.size == file.size, cached.mtimeMs == file.mtimeMs {
            return cached.sha256
        }
        let digest = try MeetingSyncScanner.sha256Hex(of: file.url)
        hashes[key] = CachedHash(size: file.size, mtimeMs: file.mtimeMs, sha256: digest)
        return digest
    }

    func isLocallyMarkedUploaded(serverKey: String, folder: String, file: LocalMeetingFile) -> Bool {
        let key = "\(folder)/\(file.name)"
        guard let cached = hashes[key], cached.size == file.size, cached.mtimeMs == file.mtimeMs,
              let done = uploaded[serverKey]?[folder]?[file.name] else {
            return false
        }
        return done.size == file.size && done.sha256 == cached.sha256
    }

    func isLocallyMarkedRejected(serverKey: String, folder: String, file: LocalMeetingFile) -> RejectedFile? {
        let key = "\(folder)/\(file.name)"
        guard let cached = hashes[key], cached.size == file.size, cached.mtimeMs == file.mtimeMs,
              let rej = rejected[serverKey]?[folder]?[file.name],
              rej.size == file.size && rej.sha256 == cached.sha256 else {
            return nil
        }
        return rej
    }

    mutating func markUploaded(serverKey: String, folder: String, name: String, size: UInt64, sha256: String) {
        var byFolder = uploaded[serverKey] ?? [:]
        var byFile = byFolder[folder] ?? [:]
        byFile[name] = UploadedFile(size: size, sha256: sha256)
        byFolder[folder] = byFile
        uploaded[serverKey] = byFolder
        clearRejected(serverKey: serverKey, folder: folder, name: name)
    }

    mutating func markRejected(serverKey: String, folder: String, name: String, size: UInt64, sha256: String, reason: String) {
        var byFolder = rejected[serverKey] ?? [:]
        var byFile = byFolder[folder] ?? [:]
        byFile[name] = RejectedFile(size: size, sha256: sha256, reason: reason)
        byFolder[folder] = byFile
        rejected[serverKey] = byFolder
    }

    mutating func clearRejected(serverKey: String, folder: String, name: String) {
        guard var byFolder = rejected[serverKey], var byFile = byFolder[folder] else { return }
        byFile.removeValue(forKey: name)
        if byFile.isEmpty { byFolder.removeValue(forKey: folder) } else { byFolder[folder] = byFile }
        if byFolder.isEmpty { rejected.removeValue(forKey: serverKey) } else { rejected[serverKey] = byFolder }
    }

    func rejectedCount(serverKey: String) -> (count: Int, lastReason: String?) {
        var count = 0
        var lastReason: String?
        for (_, byFile) in rejected[serverKey] ?? [:] {
            for (_, entry) in byFile {
                count += 1
                lastReason = entry.reason
            }
        }
        return (count, lastReason)
    }

    mutating func prune(keepingFilesByFolder validFiles: [String: Set<String>]) {
        hashes = hashes.filter { key, _ in
            guard let slash = key.firstIndex(of: "/") else { return false }
            let folder = String(key[..<slash])
            let name = String(key[key.index(after: slash)...])
            return validFiles[folder]?.contains(name) == true
        }
        for server in Array(uploaded.keys) {
            var filtered: [String: [String: UploadedFile]] = [:]
            for (folder, byFile) in uploaded[server] ?? [:] {
                guard let keep = validFiles[folder] else { continue }
                let remaining = byFile.filter { keep.contains($0.key) }
                if !remaining.isEmpty { filtered[folder] = remaining }
            }
            if filtered.isEmpty { uploaded.removeValue(forKey: server) } else { uploaded[server] = filtered }
        }
        for server in Array(rejected.keys) {
            var filtered: [String: [String: RejectedFile]] = [:]
            for (folder, byFile) in rejected[server] ?? [:] {
                guard let keep = validFiles[folder] else { continue }
                let remaining = byFile.filter { keep.contains($0.key) }
                if !remaining.isEmpty { filtered[folder] = remaining }
            }
            if filtered.isEmpty { rejected.removeValue(forKey: server) } else { rejected[server] = filtered }
        }
    }
}

// MARK: - Upload runner

public struct MeetingSyncProgress: Equatable, Sendable {
    public let uploadedFiles: Int
    public let totalFiles: Int
    public let currentFile: String?
}

public enum MeetingSyncOutcome: Equatable, Sendable {
    case synced(uploadedFiles: Int)
    case partialFailure(uploadedFiles: Int, rejectedFiles: Int, message: String)
    case unauthorized
    case cancelled
    case failed(message: String, pendingMeetings: Int)
}

enum MeetingSyncError: Error {
    case unauthorized
    case permanent(Int, String)
    case http(Int, String)
    case invalidResponse(String)
}

/// Stateless worker that executes one upload pass against `bento-meetings`.
public struct MeetingSyncRunner: Sendable {
    public static let defaultChunkBytes: Int = 8 * 1024 * 1024

    public let meetingsRoot: URL
    public let stateURL: URL
    public let transport: any MeetingSyncTransport
    public let device: String
    public let preferredChunkBytes: Int

    public init(
        meetingsRoot: URL = MeetingStore.root,
        stateURL: URL = FileLayout.appSupportRoot.appendingPathComponent("meeting-sync-state.json"),
        transport: any MeetingSyncTransport = URLSessionMeetingSyncTransport(),
        device: String = MeetingSyncRunner.defaultDeviceName(),
        preferredChunkBytes: Int = MeetingSyncRunner.defaultChunkBytes
    ) {
        self.meetingsRoot = meetingsRoot
        self.stateURL = stateURL
        self.transport = transport
        self.device = MeetingSyncScanner.asciiHeaderValue(device)
        self.preferredChunkBytes = max(1024, preferredChunkBytes)
    }

    public static func defaultDeviceName() -> String {
        var name = (SCDynamicStoreCopyComputerName(nil, nil) as String?) ?? ProcessInfo.processInfo.hostName
        if ProcessInfo.processInfo.environment["BENTO_DEV"] != nil,
           let home = ProcessInfo.processInfo.environment["BENTO_HOME"] {
            name += " (dev \((home as NSString).lastPathComponent))"
        }
        return MeetingSyncScanner.asciiHeaderValue(name)
    }

    public func pendingMeetingCount(forServerKey serverKey: String) -> Int {
        let state = MeetingSyncState.load(from: stateURL)
        return MeetingSyncScanner.completeMeetings(root: meetingsRoot).reduce(0) { count, entry in
            let folder = entry.folder.lastPathComponent
            let files = MeetingSyncScanner.uploadableFiles(in: entry.folder)
            let needsUpload = files.contains { file in
                !state.isLocallyMarkedUploaded(serverKey: serverKey, folder: folder, file: file)
                    && state.isLocallyMarkedRejected(serverKey: serverKey, folder: folder, file: file) == nil
            }
            return count + (needsUpload ? 1 : 0)
        }
    }

    public func sync(
        baseURL: URL,
        token: String,
        verifyServer: Bool,
        onProgress: @escaping @Sendable (MeetingSyncProgress) -> Void = { _ in }
    ) async -> MeetingSyncOutcome {
        let serverKey = baseURL.absoluteString.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        let meetings = MeetingSyncScanner.completeMeetings(root: meetingsRoot)
        let scanned: [(folder: String, files: [LocalMeetingFile])] = meetings.map { entry in
            (folder: entry.folder.lastPathComponent, files: MeetingSyncScanner.uploadableFiles(in: entry.folder))
        }
        var state = MeetingSyncState.load(from: stateURL)
        let validFiles = Dictionary(uniqueKeysWithValues: scanned.map { ($0.folder, Set($0.files.map(\.name))) })
        state.prune(keepingFilesByFolder: validFiles)

        struct WorkItem {
            let folder: String
            let files: [LocalMeetingFile]
        }

        let work: [WorkItem] = scanned.compactMap { entry in
            let folder = entry.folder
            let files = entry.files
            guard !files.isEmpty else { return nil }
            if !verifyServer {
                let hasPending = files.contains { file in
                    !state.isLocallyMarkedUploaded(serverKey: serverKey, folder: folder, file: file)
                        && state.isLocallyMarkedRejected(serverKey: serverKey, folder: folder, file: file) == nil
                }
                if !hasPending { return nil }
            }
            return WorkItem(folder: folder, files: files)
        }

        if work.isEmpty && !verifyServer {
            state.save(to: stateURL)
            let rejected = state.rejectedCount(serverKey: serverKey)
            if rejected.count > 0 {
                return .partialFailure(
                    uploadedFiles: 0,
                    rejectedFiles: rejected.count,
                    message: rejected.lastReason ?? "Server rejected \(rejected.count) file(s)"
                )
            }
            return .synced(uploadedFiles: 0)
        }

        let totalFiles = work.reduce(0) { $0 + $1.files.count }
        var doneFiles = 0
        var uploadedFiles = 0
        var remainingMeetings = work.count
        onProgress(MeetingSyncProgress(uploadedFiles: 0, totalFiles: totalFiles, currentFile: nil))

        do {
            let chunkBytes = try await fetchChunkLimit(baseURL: baseURL)

            if work.isEmpty {
                // Verify token even when there are no meetings to upload yet.
                try await verifyAuth(baseURL: baseURL, token: token)
                state.save(to: stateURL)
                return .synced(uploadedFiles: 0)
            }

            for item in work {
                try Task.checkCancellation()
                let remote = try await fetchFolderState(baseURL: baseURL, token: token, folder: item.folder)

                for file in item.files {
                    try Task.checkCancellation()
                    if !verifyServer, state.isLocallyMarkedRejected(serverKey: serverKey, folder: item.folder, file: file) != nil {
                        doneFiles += 1
                        continue
                    }
                    let fileHash = try state.sha256(for: item.folder, file: file)
                    if let existing = remote.files[file.name],
                       existing.size == file.size,
                       existing.sha256 == fileHash {
                        state.markUploaded(serverKey: serverKey, folder: item.folder, name: file.name, size: file.size, sha256: fileHash)
                        doneFiles += 1
                        continue
                    }

                    onProgress(MeetingSyncProgress(uploadedFiles: doneFiles, totalFiles: totalFiles, currentFile: file.name))
                    do {
                        let uploadedSize: UInt64
                        let uploadedHash: String
                        if file.size <= UInt64(chunkBytes) {
                            let res = try await uploadWholeFile(
                                baseURL: baseURL,
                                token: token,
                                folder: item.folder,
                                file: file
                            )
                            uploadedSize = res.size
                            uploadedHash = res.sha256
                        } else {
                            let resumeOffset: UInt64
                            if let partial = remote.partials[file.name],
                               partial.totalSize == file.size,
                               partial.sha256 == fileHash,
                               partial.receivedBytes > 0,
                               partial.receivedBytes < file.size {
                                resumeOffset = partial.receivedBytes
                            } else {
                                resumeOffset = 0
                            }
                            let res = try await uploadChunkedFile(
                                baseURL: baseURL,
                                token: token,
                                folder: item.folder,
                                file: file,
                                sha256: fileHash,
                                initialOffset: resumeOffset,
                                chunkBytes: chunkBytes
                            )
                            uploadedSize = res.size
                            uploadedHash = res.sha256
                        }
                        state.hashes["\(item.folder)/\(file.name)"] = MeetingSyncState.CachedHash(
                            size: uploadedSize,
                            mtimeMs: file.mtimeMs,
                            sha256: uploadedHash
                        )
                        state.markUploaded(serverKey: serverKey, folder: item.folder, name: file.name, size: uploadedSize, sha256: uploadedHash)
                        state.save(to: stateURL)
                        uploadedFiles += 1
                        doneFiles += 1
                    } catch MeetingSyncError.permanent(let code, let msg) {
                        let reason = msg.isEmpty ? "HTTP \(code) on \(file.name)" : "HTTP \(code) on \(file.name): \(msg)"
                        state.markRejected(
                            serverKey: serverKey,
                            folder: item.folder,
                            name: file.name,
                            size: file.size,
                            sha256: fileHash,
                            reason: reason
                        )
                        state.save(to: stateURL)
                        doneFiles += 1
                    }
                }
                remainingMeetings -= 1
            }

            state.save(to: stateURL)
            let rejected = state.rejectedCount(serverKey: serverKey)
            if rejected.count > 0 {
                return .partialFailure(
                    uploadedFiles: uploadedFiles,
                    rejectedFiles: rejected.count,
                    message: rejected.lastReason ?? "Server rejected \(rejected.count) file(s)"
                )
            }
            return .synced(uploadedFiles: uploadedFiles)
        } catch is CancellationError {
            state.save(to: stateURL)
            return .cancelled
        } catch MeetingSyncError.unauthorized {
            state.save(to: stateURL)
            return .unauthorized
        } catch MeetingSyncError.permanent(let code, let message) {
            state.save(to: stateURL)
            let detail = message.isEmpty ? "HTTP \(code)" : "HTTP \(code): \(message)"
            return .failed(message: detail, pendingMeetings: max(1, remainingMeetings))
        } catch MeetingSyncError.http(let code, let message) {
            state.save(to: stateURL)
            let detail = message.isEmpty ? "HTTP \(code)" : "HTTP \(code): \(message)"
            return .failed(message: detail, pendingMeetings: max(1, remainingMeetings))
        } catch MeetingSyncError.invalidResponse(let message) {
            state.save(to: stateURL)
            return .failed(message: message, pendingMeetings: max(1, remainingMeetings))
        } catch {
            state.save(to: stateURL)
            return .failed(message: error.localizedDescription, pendingMeetings: max(1, remainingMeetings))
        }
    }

    private func classifyHTTPError(_ status: Int, _ data: Data) -> MeetingSyncError {
        let msg = parseError(data)
        if status == 401 { return .unauthorized }
        if (400..<500).contains(status), status != 408, status != 409, status != 429 {
            return .permanent(status, msg)
        }
        return .http(status, msg)
    }

    private func fetchChunkLimit(baseURL: URL) async throws -> Int {
        var req = URLRequest(url: baseURL.appendingPathComponent("v1/health"))
        req.httpMethod = "GET"
        let (data, http) = try await transport.send(req)
        guard http.statusCode == 200 else {
            throw MeetingSyncError.http(http.statusCode, parseError(data))
        }
        guard let health = try? JSONDecoder().decode(MeetingHealthResponse.self, from: data), health.ok else {
            throw MeetingSyncError.invalidResponse("Server did not return a valid meetings health response")
        }
        if let service = health.service, service != "bento-meetings" {
            throw MeetingSyncError.invalidResponse("Unexpected server service: \(service)")
        }
        let serverMax = health.maxChunkBytes ?? preferredChunkBytes
        return max(1024, min(preferredChunkBytes, serverMax))
    }

    private func verifyAuth(baseURL: URL, token: String) async throws {
        var req = URLRequest(url: baseURL.appendingPathComponent("v1/meetings"))
        req.httpMethod = "GET"
        req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        let (data, http) = try await transport.send(req)
        if http.statusCode == 401 { throw MeetingSyncError.unauthorized }
        guard http.statusCode == 200 else {
            throw MeetingSyncError.http(http.statusCode, parseError(data))
        }
    }

    func fetchFolderState(baseURL: URL, token: String, folder: String, route: String = "v1/meetings") async throws -> RemoteFolderState {
        let url = baseURL.appendingPathComponent(route).appendingPathComponent(folder)
        var req = URLRequest(url: url)
        req.httpMethod = "GET"
        req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        let (data, http) = try await transport.send(req)
        if http.statusCode == 401 { throw MeetingSyncError.unauthorized }
        if http.statusCode == 404 {
            return RemoteFolderState(folder: folder, files: [:], partials: [:])
        }
        guard http.statusCode == 200 else {
            throw MeetingSyncError.http(http.statusCode, parseError(data))
        }
        guard let decoded = try? JSONDecoder().decode(RemoteFolderState.self, from: data) else {
            throw MeetingSyncError.invalidResponse("Unreadable server response for \(folder)")
        }
        return decoded
    }

    private func uploadWholeFile(
        baseURL: URL,
        token: String,
        folder: String,
        file: LocalMeetingFile
    ) async throws -> (size: UInt64, sha256: String) {
        let data = try Data(contentsOf: file.url)
        let sha256 = MeetingSyncScanner.sha256Hex(data)
        let url = baseURL
            .appendingPathComponent("v1/meetings")
            .appendingPathComponent(folder)
            .appendingPathComponent("files")
            .appendingPathComponent(file.name)
        var req = URLRequest(url: url)
        req.httpMethod = "PUT"
        req.httpBody = data
        req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        req.setValue("application/octet-stream", forHTTPHeaderField: "Content-Type")
        req.setValue(sha256, forHTTPHeaderField: "X-Content-SHA256")
        if !device.isEmpty { req.setValue(device, forHTTPHeaderField: "X-Device") }
        let (respData, http) = try await transport.send(req)
        guard http.statusCode == 200 else {
            throw classifyHTTPError(http.statusCode, respData)
        }
        guard let parsed = try? JSONDecoder().decode(UploadChunkResponse.self, from: respData), parsed.complete else {
            throw MeetingSyncError.invalidResponse("Server did not confirm commit for \(file.name)")
        }
        return (size: UInt64(data.count), sha256: sha256)
    }

    func uploadChunkedFile(
        baseURL: URL,
        token: String,
        folder: String,
        file: LocalMeetingFile,
        sha256: String,
        initialOffset: UInt64,
        chunkBytes: Int,
        route: String = "v1/meetings"
    ) async throws -> (size: UInt64, sha256: String) {
        var totalSize = file.size
        var expectedHash = sha256
        var offset = initialOffset < totalSize ? initialOffset : 0
        var conflicts = 0
        var committed = false

        while offset < totalSize {
            try Task.checkCancellation()
            let chunk: Data = try {
                let handle = try FileHandle(forReadingFrom: file.url)
                defer { try? handle.close() }
                try handle.seek(toOffset: offset)
                let remaining = Int(min(UInt64(chunkBytes), totalSize - offset))
                guard let data = try handle.read(upToCount: remaining), !data.isEmpty else {
                    throw MeetingSyncError.invalidResponse("Unexpected EOF reading \(file.name)")
                }
                return data
            }()
            let chunkHash = MeetingSyncScanner.sha256Hex(chunk)
            let pathURL = baseURL
                .appendingPathComponent(route)
                .appendingPathComponent(folder)
                .appendingPathComponent("files")
                .appendingPathComponent(file.name)
                .appendingPathComponent("chunks")
            guard var components = URLComponents(url: pathURL, resolvingAgainstBaseURL: false) else {
                throw MeetingSyncError.invalidResponse("Invalid chunk URL")
            }
            components.queryItems = [
                URLQueryItem(name: "offset", value: String(offset)),
                URLQueryItem(name: "total", value: String(totalSize)),
                URLQueryItem(name: "sha256", value: expectedHash),
            ]
            guard let url = components.url else {
                throw MeetingSyncError.invalidResponse("Invalid chunk URL")
            }

            var req = URLRequest(url: url)
            req.httpMethod = "PUT"
            req.httpBody = chunk
            req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
            req.setValue("application/octet-stream", forHTTPHeaderField: "Content-Type")
            req.setValue(chunkHash, forHTTPHeaderField: "X-Chunk-SHA256")
            if !device.isEmpty { req.setValue(device, forHTTPHeaderField: "X-Device") }
            let (respData, http) = try await transport.send(req)

            if http.statusCode == 409 {
                conflicts += 1
                guard conflicts <= 3,
                      let err = try? JSONDecoder().decode(ServerErrorResponse.self, from: respData),
                      let serverOffset = err.receivedBytes else {
                    throw MeetingSyncError.permanent(409, parseError(respData))
                }
                offset = serverOffset < totalSize ? serverOffset : 0
                if offset == 0 {
                    // Refresh size and digest from disk in case the file changed or cached hash was stale.
                    if let attrs = try? FileManager.default.attributesOfItem(atPath: file.url.path),
                       let freshSize = (attrs[.size] as? NSNumber)?.uint64Value {
                        totalSize = freshSize
                    }
                    expectedHash = try MeetingSyncScanner.sha256Hex(of: file.url)
                }
                continue
            }
            guard http.statusCode == 200 else {
                throw classifyHTTPError(http.statusCode, respData)
            }
            guard let parsed = try? JSONDecoder().decode(UploadChunkResponse.self, from: respData) else {
                throw MeetingSyncError.invalidResponse("Unreadable chunk response for \(file.name)")
            }
            guard parsed.receivedBytes == offset + UInt64(chunk.count),
                  parsed.complete == (parsed.receivedBytes == totalSize) else {
                throw MeetingSyncError.invalidResponse("Invalid upload offset")
            }
            offset = parsed.receivedBytes
            if parsed.complete {
                committed = true
                break
            }
        }
        guard committed else {
            throw MeetingSyncError.invalidResponse("Server did not confirm commit for \(file.name)")
        }
        return (size: totalSize, sha256: expectedHash)
    }

    private func parseError(_ data: Data) -> String {
        if let err = try? JSONDecoder().decode(ServerErrorResponse.self, from: data),
           let msg = err.error, !msg.isEmpty {
            return msg
        }
        return String(data: data.prefix(200), encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    }
}

// MARK: - App coordinator

/// Coordinates automatic one-way uploads of completed meetings to `bento-meetings`.
/// Configured via the `meetings.sync` section of `~/.config/bento/config.json`.
@MainActor
public final class MeetingSync {
    public let status = MeetingSyncStatus()

    private let runner: MeetingSyncRunner
    private let log = Logger(subsystem: Log.subsystem, category: "voice.meetings.sync")
    private var settings = SyncServerSettings(tokenFile: MeetingsSettings.defaultTokenFile)
    private var running = false
    /// Active detached worker; replaced only after cancelling the old one and awaiting its exit.
    private var activeWorker: Task<Void, Never>?
    /// Monotonic generation guard: stale progress or completion callbacks from cancelled passes are ignored.
    private var generation: UInt64 = 0
    private var debounceWork: DispatchWorkItem?
    private var retryWork: DispatchWorkItem?
    private var retryNeedsVerify = false
    private var backoff: TimeInterval = 5
    private var needsFollowUp = false
    private var followUpVerify = false
    private var observers: [NSObjectProtocol] = []
    private var wakeObserver: NSObjectProtocol?
    private var pathMonitor: NWPathMonitor?
    private var pathInitialized = false

    public init(runner: MeetingSyncRunner = MeetingSyncRunner()) {
        self.runner = runner
    }

    public var isRunning: Bool { running }

    public static var configuredSync: SyncServerSettings {
        ConfigStore.shared.section("meetings", default: MeetingsSettings()).sync
    }

    public func start() {
        guard !running else { return }
        running = true
        observers.append(ConfigStore.shared.observe("meetings") { [weak self] in
            MainActor.assumeIsolated { self?.configure(verifyServer: true) }
        })
        observers.append(NotificationCenter.default.addObserver(forName: .gtMeetingsDidChange, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.scheduleSync(delay: 2.0, verifyServer: false) }
        })
        wakeObserver = NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.didWakeNotification, object: nil, queue: .main
        ) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self, self.running, self.settings.enabled else { return }
                self.backoff = 5
                self.scheduleSync(delay: 2.0, verifyServer: self.retryNeedsVerify)
            }
        }
        startNetworkMonitor()
        configure(verifyServer: true)
    }

    public func stop() {
        guard running else { return }
        running = false
        cancelWork()
        observers.forEach { NotificationCenter.default.removeObserver($0) }
        observers = []
        if let wakeObserver { NSWorkspace.shared.notificationCenter.removeObserver(wakeObserver) }
        wakeObserver = nil
        pathMonitor?.cancel()
        pathMonitor = nil
        pathInitialized = false
        status.state = .disabled
        status.pending = 0
        status.lastError = nil
    }

    /// Manual trigger from Settings → Meetings → Sync Now: re-reads token and verifies every
    /// completed meeting against the server.
    public func syncNow() {
        guard running else { return }
        backoff = 5
        configure(verifyServer: true, forceTrigger: true)
    }

    private func startNetworkMonitor() {
        let monitor = NWPathMonitor()
        monitor.pathUpdateHandler = { [weak self] path in
            DispatchQueue.main.async {
                MainActor.assumeIsolated {
                    guard let self, self.running else { return }
                    if !self.pathInitialized {
                        self.pathInitialized = true
                        return
                    }
                    if path.status == .satisfied, self.settings.enabled {
                        self.backoff = 5
                        self.scheduleSync(delay: 1.0, verifyServer: self.retryNeedsVerify)
                    }
                }
            }
        }
        monitor.start(queue: DispatchQueue(label: "com.charles.bento.meetings.sync.net", qos: .utility))
        pathMonitor = monitor
    }

    private func configure(verifyServer: Bool, forceTrigger: Bool = false) {
        let fresh = Self.configuredSync
        let changed = fresh != settings
        settings = fresh

        guard running, fresh.enabled else {
            cancelWork()
            status.state = .disabled
            status.pending = 0
            status.lastError = nil
            return
        }
        guard fresh.hasServer, let baseURL = fresh.baseURL else {
            cancelWork()
            status.state = .noServer
            status.lastError = nil
            return
        }
        if SyncServerSettings.isBlocked(serverHost: baseURL.host) {
            cancelWork()
            status.state = .disabled
            status.lastError = nil
            return
        }
        guard fresh.loadToken() != nil else {
            cancelWork()
            status.state = .noToken
            status.lastError = "Token file \(fresh.tokenFile) is missing or empty"
            return
        }

        let serverKey = baseURL.absoluteString.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        status.pending = runner.pendingMeetingCount(forServerKey: serverKey)
        if changed {
            backoff = 5
            cancelWork()
            status.state = .idle
            status.lastError = nil
        }
        if changed || forceTrigger || status.state == .disabled || status.state == .noServer || status.state == .noToken {
            triggerSync(verifyServer: verifyServer)
        }
    }

    private func scheduleSync(delay: TimeInterval, verifyServer: Bool) {
        guard running, settings.enabled else { return }
        if status.state == .unauthorized, !verifyServer { return }
        debounceWork?.cancel()
        let item = DispatchWorkItem { [weak self] in
            MainActor.assumeIsolated {
                guard let self else { return }
                self.debounceWork = nil
                self.triggerSync(verifyServer: verifyServer)
            }
        }
        debounceWork = item
        DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: item)
    }

    private func triggerSync(verifyServer: Bool) {
        guard running, settings.enabled, let baseURL = settings.baseURL else { return }
        guard !SyncServerSettings.isBlocked(serverHost: baseURL.host) else { return }
        guard let token = settings.loadToken() else {
            status.state = .noToken
            status.lastError = "Token file \(settings.tokenFile) is missing or empty"
            return
        }

        let effectiveVerify = verifyServer || retryNeedsVerify

        if let worker = activeWorker, !worker.isCancelled {
            needsFollowUp = true
            followUpVerify = followUpVerify || effectiveVerify
            return
        }

        retryWork?.cancel()
        retryWork = nil
        generation &+= 1
        let passGen = generation
        let previous = activeWorker
        let runner = self.runner
        let serverKey = baseURL.absoluteString.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        status.pending = runner.pendingMeetingCount(forServerKey: serverKey)
        status.state = .syncing(uploaded: 0, total: 0, currentFile: nil)

        activeWorker = Task.detached(priority: .utility) { [weak self] in
            // Serialize against any cancelled prior worker so state files and server chunks never race.
            await previous?.value
            guard !Task.isCancelled else { return }
            let outcome = await runner.sync(baseURL: baseURL, token: token, verifyServer: effectiveVerify) { progress in
                Task { @MainActor [weak self] in
                    guard let self, self.generation == passGen else { return }
                    self.status.state = .syncing(
                        uploaded: progress.uploadedFiles,
                        total: progress.totalFiles,
                        currentFile: progress.currentFile
                    )
                }
            }
            await MainActor.run { [weak self] in
                guard let self, self.generation == passGen else { return }
                self.finishPass(outcome: outcome, serverKey: serverKey, verified: effectiveVerify)
            }
        }
    }

    private func finishPass(outcome: MeetingSyncOutcome, serverKey: String, verified: Bool) {
        activeWorker = nil
        guard running, settings.enabled else { return }

        status.pending = runner.pendingMeetingCount(forServerKey: serverKey)
        switch outcome {
        case .synced(let uploadedFiles):
            backoff = 5
            retryNeedsVerify = false
            status.state = .synced
            status.lastSync = Date()
            status.lastError = nil
            if uploadedFiles > 0 {
                log.info("uploaded \(uploadedFiles) meeting file(s) to \(serverKey, privacy: .public)")
            }
        case .partialFailure(let uploadedFiles, let rejectedFiles, let message):
            backoff = 5
            retryNeedsVerify = false
            status.state = .partialFailure(rejected: rejectedFiles, reason: message)
            status.lastSync = Date()
            status.lastError = message
            log.error("meeting sync uploaded \(uploadedFiles) file(s), \(rejectedFiles) permanently rejected: \(message, privacy: .public)")
        case .unauthorized:
            retryNeedsVerify = false
            status.state = .unauthorized
            status.lastError = "Server rejected the token in \(settings.tokenFile)"
            log.error("meeting sync unauthorized by \(serverKey, privacy: .public)")
            needsFollowUp = false
            followUpVerify = false
            return
        case .cancelled:
            return
        case .failed(let message, let pendingMeetings):
            retryNeedsVerify = retryNeedsVerify || verified
            status.pending = max(status.pending, pendingMeetings)
            status.state = .offline(message)
            status.lastError = message
            log.info("meeting sync deferred: \(message, privacy: .public)")
            scheduleRetry()
        }

        if needsFollowUp {
            let verify = followUpVerify
            needsFollowUp = false
            followUpVerify = false
            triggerSync(verifyServer: verify)
        }
    }

    private func scheduleRetry() {
        retryWork?.cancel()
        let delay = backoff
        backoff = min(300, backoff * 2)
        let item = DispatchWorkItem { [weak self] in
            MainActor.assumeIsolated {
                guard let self else { return }
                self.retryWork = nil
                self.triggerSync(verifyServer: self.retryNeedsVerify)
            }
        }
        retryWork = item
        DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: item)
    }

    private func cancelWork() {
        generation &+= 1
        debounceWork?.cancel()
        debounceWork = nil
        retryWork?.cancel()
        retryWork = nil
        retryNeedsVerify = false
        activeWorker?.cancel()
        needsFollowUp = false
        followUpVerify = false
    }
}
