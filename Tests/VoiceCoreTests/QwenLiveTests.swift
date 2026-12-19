import Foundation
import Testing
@testable import VoiceCore

@Suite struct QwenLiveTests {
    private func frame(_ wire: QwenLiveProtocol, _ event: String, id: Int = 0, text: String = "", final: Bool = false) throws -> Data {
        try JSONSerialization.data(withJSONObject: [
            "header": ["event": event, "task_id": wire.taskID],
            "payload": ["output": ["sentence": ["sentence_id": id, "sentence_end": final, "text": text]]]
        ])
    }

    @Test func validWorkspaceAndLiteralKey() throws {
        #expect(QwenLive(workspace: "llm-example", envFile: nil).endpoint?.host == "llm-example.ap-southeast-1.maas.aliyuncs.com")
        for workspace in ["", "example.org/", "bad#host", "user@host", "x?"] {
            #expect(QwenLive(workspace: workspace, envFile: nil).endpoint == nil)
        }
        #expect(QwenLive.key(in: "OTHER=value\nexport DASHSCOPE_API_KEY='test-value' # comment") == "test-value")
        #expect(QwenLive.key(in: "# DASHSCOPE_API_KEY=ignored") == nil)
    }

    @Test func requestsEnglishWithVocabularyAndEndsSameTask() throws {
        let wire = QwenLiveProtocol()
        let start = try wire.command(start: true, vocabulary: ["Bento", "Bento"])
        let end = try wire.command(start: false)
        #expect(start.contains(wire.taskID) && end.contains(wire.taskID))
        #expect(start.contains("run-task") && end.contains("finish-task"))
        let root = try #require(JSONSerialization.jsonObject(with: Data(start.utf8)) as? [String: Any])
        let payload = try #require(root["payload"] as? [String: Any])
        let params = try #require(payload["parameters"] as? [String: Any])
        #expect(params["language_hints"] as? [String] == ["en"])
        #expect(params["vocabulary"] as? [String: Int] == ["Bento": 4])
        #expect(params["intermediate_result_enabled"] as? Bool == true)
        #expect(payload["model"] as? String == QwenLive.model)
    }

    @Test func onlyFinishedTaskReleasesFinalSentences() throws {
        var wire = QwenLiveProtocol()
        let started = try frame(wire, "task-started")
        let draft = try frame(wire, "result-generated", text: "Draft")
        let first = try frame(wire, "result-generated", text: "First.", final: true)
        let next = try frame(wire, "result-generated", id: 1, text: "Next")
        let last = try frame(wire, "result-generated", id: 1, text: "Last.", final: true)
        let end = try frame(wire, "task-finished")
        #expect(wire.decode(started) == .setupComplete)
        #expect(wire.decode(draft) == .partial("Draft"))
        #expect(wire.decode(first) == .partial("First."))
        #expect(wire.decode(first) == .partial("First."))
        #expect(wire.decode(next) == .partial("First. Next"))
        #expect(wire.decode(last) == .partial("First. Last."))
        #expect(wire.decode(end) == .final("First. Last."))
    }

    @Test func partialOnlyOrFailedTaskFallsBack() throws {
        var wire = QwenLiveProtocol()
        let draft = try frame(wire, "result-generated", text: "Draft")
        let end = try frame(wire, "task-finished")
        let failed = try frame(wire, "task-failed")
        #expect(wire.decode(draft) == .partial("Draft"))
        #expect(wire.decode(end) == .failed("no final transcript"))
        let first = try frame(wire, "result-generated", text: "First", final: true)
        let next = try frame(wire, "result-generated", id: 1, text: "Unconfirmed tail")
        _ = wire.decode(first)
        _ = wire.decode(next)
        #expect(wire.decode(end) == .failed("no final transcript"))
        #expect(wire.decode(failed) == .failed("Qwen task failed"))
        #expect(wire.decode(Data()) == .failed("invalid Qwen response"))
    }

    @Test(.enabled(if: ProcessInfo.processInfo.environment["BENTO_QWEN_PROBE_PCM"] != nil))
    func liveProbe() async throws {
        let path = try #require(ProcessInfo.processInfo.environment["BENTO_QWEN_PROBE_PCM"])
        let pcm = try Data(contentsOf: URL(fileURLWithPath: path))
        let config = try #require(QwenLive.configuration())
        let session = try #require(config.session(vocabulary: ["Bento", "Safari"]))
        let live = LiveTranscriber(session: session, modelID: QwenLive.model, replacementRules: { [] },
                                   stats: LiveStats(defaults: UserDefaults(suiteName: UUID().uuidString)!))
        let stream = Task { () -> Int in
            var count = 0
            for await _ in live.partials { count += 1 }
            return count
        }
        let begin = Task { try await live.begin() }
        for start in stride(from: 0, to: pcm.count, by: 3200) {
            live.enqueue(pcm.subdata(in: start..<min(start + 3200, pcm.count)))
            try await Task.sleep(nanoseconds: 100_000_000)
        }
        try await begin.value
        let output = await live.finish(deadline: 6, framesWritten: Int64(pcm.count / 2))
        let count = await stream.value
        #expect(count > 0)
        #expect(output?.modelID == QwenLive.model)
        if let result = output {
            print("Qwen probe: \(count) updates, \(result.rawTranscript.count) final characters")
            if let target = ProcessInfo.processInfo.environment["BENTO_QWEN_EXPECT"] {
                #expect(result.rawTranscript.localizedCaseInsensitiveContains(target))
            }
        }
    }
}
