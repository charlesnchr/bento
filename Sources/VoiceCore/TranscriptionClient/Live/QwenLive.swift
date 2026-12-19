import BentoCore
import Foundation

/// Machine-local configuration. Only the workspace label can vary in the URL
/// that receives the credential. Never evaluate the contents of an env file.
public struct QwenLive: Decodable, Sendable {
    public static let model = "qwen-audio-3.1-asr-flash-message"
    let workspace: String
    let envFile: String?

    var endpoint: URL? {
        guard (1...63).contains(workspace.utf8.count),
              workspace.first != "-", workspace.last != "-",
              workspace.utf8.allSatisfy({ (97...122).contains($0) || (48...57).contains($0) || $0 == 45 })
        else { return nil }
        return URL(string: "wss://\(workspace).ap-southeast-1.maas.aliyuncs.com/api-ws/v1/inference")
    }

    public static func configuration() -> Self? {
        let url = AppPaths.configDir.appendingPathComponent("qwen-live.json")
        guard let data = try? Data(contentsOf: url),
              let config = try? JSONDecoder().decode(Self.self, from: data),
              config.endpoint != nil else { return nil }
        return config
    }

    static func key(in text: String) -> String? {
        for line in text.split(whereSeparator: \.isNewline) {
            var entry = line.trimmingCharacters(in: .whitespaces)
            if entry.hasPrefix("export ") { entry.removeFirst(7) }
            guard entry.hasPrefix("DASHSCOPE_API_KEY=") else { continue }
            let value = entry.dropFirst("DASHSCOPE_API_KEY=".count).prefix { !$0.isWhitespace }
                .trimmingCharacters(in: CharacterSet(charactersIn: "\"'"))
            if !value.isEmpty { return value }
        }
        return nil
    }

    private func key() -> String? {
        if let value = ProcessInfo.processInfo.environment["DASHSCOPE_API_KEY"], !value.isEmpty { return value }
        guard let envFile, !envFile.isEmpty,
              let text = try? String(contentsOfFile: (envFile as NSString).expandingTildeInPath, encoding: .utf8)
        else { return nil }
        return Self.key(in: text)
    }

    public func session(vocabulary: [String]) -> LiveTranscriptionSession? {
        guard let endpoint, let key = key() else { return nil }
        return LiveTranscriptionSession(
            transport: WebSocketTransport(apiKey: { key }, endpoint: endpoint, bearer: true),
            setup: LiveSetup(model: Self.model, smart: false, customVocabulary: vocabulary)
        )
    }
}

/// One DashScope task per socket. A sentence boundary is not the end of a
/// dictation. Keep all confirmed sentences until the server acknowledges finish.
struct QwenLiveProtocol: Sendable {
    let taskID = UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased()
    private var hasDraft = false
    private var sentences: [Int: String] = [:]

    func command(start: Bool, vocabulary: [String] = []) throws -> String {
        let header = ["action": start ? "run-task" : "finish-task", "task_id": taskID, "streaming": "duplex"]
        var payload: [String: Any] = ["input": [String: String]()]
        if start {
            var parameters: [String: Any] = ["format": "pcm", "sample_rate": 16000,
                "language_hints": ["en"], "intermediate_result_enabled": true]
            if !vocabulary.isEmpty {
                parameters["vocabulary"] = Dictionary(uniqueKeysWithValues: Set(vocabulary).map { ($0, 4) })
            }
            payload["task_group"] = "audio"
            payload["task"] = "asr"
            payload["function"] = "recognition"
            payload["model"] = QwenLive.model
            payload["parameters"] = parameters
        }
        let data = try JSONSerialization.data(withJSONObject: ["header": header, "payload": payload])
        return String(decoding: data, as: UTF8.self)
    }

    private var transcript: String {
        sentences.keys.sorted().compactMap { sentences[$0] }.joined(separator: " ")
    }

    mutating func decode(_ data: Data) -> LiveEvent? {
        guard let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let header = root["header"] as? [String: Any],
              let event = header["event"] as? String,
              header["task_id"] as? String == taskID else { return .failed("invalid Qwen response") }
        switch event {
        case "task-started": return .setupComplete
        case "task-failed": return .failed("Qwen task failed")
        case "task-finished":
            let result = transcript
            return result.isEmpty || hasDraft ? .failed("no final transcript") : .final(result)
        case "result-generated":
            guard let payload = root["payload"] as? [String: Any],
                  let output = payload["output"] as? [String: Any],
                  let sentence = output["sentence"] as? [String: Any] else { return nil }
            guard let raw = sentence["text"] as? String else { return nil }
            let text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !text.isEmpty else { return nil }
            if sentence["sentence_end"] as? Bool == true {
                guard let id = sentence["sentence_id"] as? Int else { return .failed("missing Qwen sentence ID") }
                hasDraft = false
                sentences[id] = text
                return .partial(transcript)
            }
            hasDraft = true
            return .partial([transcript, text].filter { !$0.isEmpty }.joined(separator: " "))
        default: return nil
        }
    }
}
