import Foundation

/// A receipt refers to both files on one particular server. Fast scans use file
/// attributes. Before deleting anything, retention checks the actual bytes too.
public enum DictationArchive {
    private static let key = "dictationArchiveDestination"
    public static var destination: String? {
        get { UserDefaults.standard.string(forKey: key) }
        set { UserDefaults.standard.set(newValue, forKey: key) }
    }

    private struct Receipt: Codable {
        let server: String
        let stamps: [String: Date]
        let files: [String: String]
    }

    private static func receiptURL(_ folder: URL) -> URL {
        folder.appendingPathComponent(".archive.json")
    }

    private static func files(_ folder: URL) -> [URL] {
        [FileLayout.audioCAF(in: folder), FileLayout.audioFLAC(in: folder), FileLayout.metaJSON(in: folder)]
            .filter { FileManager.default.fileExists(atPath: $0.path) }
    }

    private static func stamps(_ urls: [URL]) throws -> [String: Date] {
        var result: [String: Date] = [:]
        for url in urls {
            let info = try url.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey, .contentModificationDateKey])
            guard info.isRegularFile == true, info.isSymbolicLink != true, let date = info.contentModificationDate
            else { throw URLError(.cannotOpenFile) }
            result[url.lastPathComponent] = date
        }
        return result
    }

    public static func confirmed(_ folder: URL, server: String, verify: Bool = false) -> Bool {
        guard let data = try? Data(contentsOf: receiptURL(folder)),
              let receipt = try? JSONDecoder().decode(Receipt.self, from: data),
              receipt.server == server else { return false }
        let urls = files(folder)
        guard urls.count > 1, (try? stamps(urls)) == receipt.stamps else { return false }
        return !verify || urls.allSatisfy { url in
            guard let hash = try? MeetingSyncScanner.sha256Hex(of: url) else { return false }
            return receipt.files[url.lastPathComponent] == hash
        }
    }

    public static func sync(root: URL = FileLayout.recordingsRoot, server: URL, token: String,
                            runner: MeetingSyncRunner = MeetingSyncRunner(transport: URLSessionMeetingSyncTransport(
                                userAgent: "Bento-Dictations/1", allowRedirects: false)),
                            progress: @Sendable (Int, Int) -> Void = { _, _ in }) async throws -> Int {
        if !FileManager.default.fileExists(atPath: root.path) { return 0 }
        let folders = try FileManager.default.contentsOfDirectory(at: root, includingPropertiesForKeys: [.isSymbolicLinkKey])
            .filter { folder in
                guard folder.hasDirectoryPath, (try? folder.resourceValues(forKeys: [.isSymbolicLinkKey]))?.isSymbolicLink == false,
                      files(folder).count > 1, let meta = SessionMeta.read(from: folder) else { return false }
                return ![.recording, .recorded, .transcribing].contains(meta.status)
            }.sorted { $0.lastPathComponent < $1.lastPathComponent }
        let route = "v1/dictations"
        var failed = 0
        for (index, folder) in folders.enumerated() {
            try Task.checkCancellation()
            if confirmed(folder, server: server.absoluteString) { continue }
            progress(index - failed, folders.count)
            guard let meta = SessionMeta.read(from: folder),
                  ![.recording, .recorded, .transcribing].contains(meta.status) else { continue }
            let id = "mac-" + meta.id.uuidString
            do {
                let urls = files(folder)
                let before = try stamps(urls)
                var remote = try await runner.fetchFolderState(baseURL: server, token: token, folder: id, route: route)
                var hashes: [String: String] = [:]
                for url in urls {
                    let name = url.lastPathComponent
                    let hash = try MeetingSyncScanner.sha256Hex(of: url)
                    hashes[name] = hash
                    if remote.files[name]?.sha256 == hash { continue }
                    let size = try url.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? 0
                    guard size > 0 else { throw MeetingSyncError.permanent(400, "Empty recording") }
                    let file = LocalMeetingFile(name: name, url: url, size: UInt64(size), mtimeMs: 0)
                    let partial = remote.partials[name]
                    _ = try await runner.uploadChunkedFile(
                        baseURL: server, token: token, folder: id, file: file, sha256: hash,
                        initialOffset: partial?.sha256 == hash ? partial?.receivedBytes ?? 0 : 0,
                        chunkBytes: runner.preferredChunkBytes, route: route)
                }
                remote = try await runner.fetchFolderState(baseURL: server, token: token, folder: id, route: route)
                guard remote.folder == id, hashes.allSatisfy({ remote.files[$0.key]?.sha256 == $0.value }),
                      try stamps(files(folder)) == before else { throw URLError(.cannotDecodeContentData) }
                let receipt = Receipt(server: server.absoluteString, stamps: before, files: hashes)
                try JSONEncoder().encode(receipt).write(to: receiptURL(folder), options: .atomic)
            } catch MeetingSyncError.permanent {
                failed += 1
            }
        }
        guard failed == 0 else { throw MeetingSyncError.invalidResponse("Some files were rejected") }
        return folders.count
    }
}
