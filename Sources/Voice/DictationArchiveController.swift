import BentoCore
import Foundation
import VoiceCore

/// Automatic uploads are a per-Mac choice pinned to the paired HTTPS origin.
@MainActor
final class DictationArchiveController: ObservableObject {
    static let shared = DictationArchiveController()
    @Published private(set) var destination = DictationArchive.destination
    @Published private(set) var status = ""
    @Published private(set) var busy = false
    private var work: Task<Void, Never>?
    private var requested = false

    var server: URL? {
        guard let url = PhonePairing.configuredServer()?.baseURL, url.scheme == "https",
              url.host != nil, url.user == nil, url.password == nil, url.query == nil, url.fragment == nil,
              !SyncServerSettings.isBlocked(serverHost: url.host) else { return nil }
        return url
    }

    func setAutomatic(_ enabled: Bool) {
        destination = enabled ? server?.absoluteString : nil
        DictationArchive.destination = destination
        status = ""
        if enabled { sync() } else { work?.cancel() }
    }

    func sync(manual: Bool = false) {
        guard manual || destination != nil else { return }
        if busy { requested = true; return }
        guard let config = PhonePairing.configuredServer(), let url = server,
              config.baseURL == url, destination == nil || destination == url.absoluteString,
              let token = config.loadToken() else {
            status = "Check your sync server and token. If the server changed, turn archiving off and on again."
            return
        }
        busy = true
        status = "Checking recordings…"
        work = Task {
            defer {
                busy = false
                if requested { requested = false; sync() }
            }
            do {
                let count = try await DictationArchive.sync(server: url, token: token) { done, total in
                    Task { @MainActor in
                        if self.busy { self.status = "Archived \(done) of \(total)…" }
                    }
                }
                status = "\(count) recordings archived"
                if destination != nil {
                    Task.detached(priority: .utility) { RetentionPolicy().purgeExpiredAudio() }
                }
            } catch {
                status = Task.isCancelled ? "" : "Upload incomplete. Check your connection and sync server."
            }
        }
    }
}
