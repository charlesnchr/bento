import Foundation
import Testing
@testable import VoiceCore

@Suite struct MeetingRouteTests {
    private let helper = #"{"transport":"direct","bifrost_base_url":"http://127.0.0.1:8767","bifrost_key":"meeting-secret","project":"p","location":"global","model":"gemini-3.5-transcribe-preview"}"#

    @Test func dedicatedRoutePinsLiveBatchAndNotes() throws {
        let file = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try Data(helper.utf8).write(to: file)
        let route = MeetingRoute(dedicated: true, url: file, shared: .notConfigured)
        try FileManager.default.removeItem(at: file)
        let live = try #require(route.liveConnection())
        #expect(live.endpoint.absoluteString == "ws://127.0.0.1:8767/live")
        #expect(live.key == "meeting-secret")
        #expect(live.model == "gemini-3.5-transcribe-live-preview")
        let config = route.models(for: try #require(route.runtime.config))
        #expect(config.endpoint.absoluteString == "http://127.0.0.1:8767")
        #expect(config.transcribeModel == "gemini-3.5-transcribe-preview")
        #expect(config.cleanupModel == "gemini-3.5-flash-lite")
        #expect(route.services.batch != nil)
        #expect(route.services.text != nil)
    }

    @Test func missingBrokenOrIndirectHelperNeverFallsBackToPersonalKey() throws {
        let file = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: file) }
        for contents in [nil, "{}", helper.replacingOccurrences(of: #""transport":"direct","#, with: "")] {
            if let contents { try Data(contents.utf8).write(to: file) }
            let route = MeetingRoute(dedicated: true, url: file, shared: .notConfigured)
            #expect(route.liveConnection() == nil)
            #expect(route.services.batch == nil)
            #expect(route.services.text == nil)
        }
    }

    @Test func optOutPreservesSharedProvider() throws {
        let file = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try Data(helper.utf8).write(to: file)
        defer { try? FileManager.default.removeItem(at: file) }
        let route = MeetingRoute(dedicated: false, url: file, shared: .notConfigured)
        #expect(route.runtime == .notConfigured)
        #expect(route.supportsLive)
        #expect(route.services.batch != nil)
        let blocked = MeetingRoute(dedicated: false, url: file, shared: .invalid("invalid"))
        #expect(blocked.services.batch == nil)
        #expect(!blocked.supportsLive)
    }
}
