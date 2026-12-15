import BentoCore
import Foundation

/// Pin both meeting channels, retries and notes to the same route for this launch.
/// The opt-in lives outside the runtime file so losing the file cannot send a
/// meeting to the dictation account.
public struct MeetingRoute: Sendable {
    public let dedicated: Bool
    public let runtime: VertexRuntimeConfig.State

    public init() {
        self.init(dedicated: UserDefaults.standard.bool(forKey: "meetingVertexEnabled"),
                  url: AppPaths.configDir.appendingPathComponent("meeting-runtime.json"))
    }

    init(dedicated: Bool, url: URL, shared: @autoclosure () -> VertexRuntimeConfig.State = VertexRuntimeConfig.state()) {
        self.dedicated = dedicated
        guard dedicated else {
            runtime = shared()
            return
        }
        let state = VertexRuntimeConfig.state(at: url, required: true)
        if let config = state.config, !config.isDirect {
            runtime = .invalid("Meetings require a direct Vertex helper")
        } else {
            runtime = state
        }
    }

    /// Only the shared route follows dictation's choice of engine and legacy endpoint.
    public var supportsLive: Bool {
        switch runtime {
        case .configured(let vertex): return vertex.isDirect
        case .notConfigured: return true
        case .invalid: return false
        }
    }

    public func liveConnection() -> (key: String, endpoint: URL, model: String)? {
        guard supportsLive else { return nil }
        if !dedicated, SettingsStore().transcriptionEngine.helperModel != nil { return nil }
        if let vertex = runtime.config {
            return (vertex.bifrostKey, vertex.liveEndpoint, "gemini-3.5-transcribe-live-preview")
        }
        guard !SettingsStore().usesLegacyTranscribeEndpoint, let key = APIKeyStore.loadAPIKey(),
              let endpoint = URL(string: WebSocketTransport.endpoint) else { return nil }
        return (key, endpoint, "gemini-transcribe-live-1")
    }

    func models(for vertex: VertexRuntimeConfig) -> GeminiConfig {
        guard dedicated else { return SettingsStore().geminiConfig }
        return GeminiConfig(endpoint: vertex.bifrostBaseURL, transcribeModel: vertex.model)
    }

    public var services: MeetingServices {
        switch runtime {
        case .configured(let vertex) where vertex.isDirect:
            let models = GeminiMeetingModels(client: GeminiClient(apiKey: { vertex.bifrostKey }), vertex: vertex) {
                self.models(for: vertex)
            }
            return MeetingServices(batch: models, text: models)
        case .configured(let config):
            // The verbatim gateway only returns raw transcripts.
            return MeetingServices(batch: VertexTranscriptionService(config: config), text: nil)
        case .invalid:
            return MeetingServices(batch: nil, text: nil)
        case .notConfigured:
            let models = GeminiMeetingModels(client: GeminiClient(apiKey: { APIKeyStore.loadAPIKey() }))
            return MeetingServices(batch: models, text: models)
        }
    }
}
