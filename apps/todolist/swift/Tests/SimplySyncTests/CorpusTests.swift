import Foundation
import XCTest

@testable import SimplySync

// The sections of `vectors.json` beyond identity and sealing: canonical JSON,
// HLC construction and admissibility, and convergence — the tables an engine
// must hold after pulling a fixed set of sealed events. The convergence
// expectations are hand-written in gen-vectors.ts and shared with the
// TypeScript and Kotlin engines, so a failure here means this port broke a sync
// rule. See docs/local-first/native.md.
final class CorpusTests: XCTestCase {
    private func corpus() throws -> [String: Any] {
        let swiftRoot = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        let data = try Data(contentsOf: swiftRoot.appendingPathComponent("verify/vectors.json"))
        return try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
    }

    func testCanonicalJSONMatchesTheCorpus() throws {
        for testCase in try XCTUnwrap(corpus()["canonicalJson"] as? [[String: Any]]) {
            XCTAssertEqual(
                JSONValue.from(testCase["value"]!).canonical(), testCase["expect"] as? String,
                testCase["name"] as? String ?? "")
        }
    }

    func testHLCMatchesTheCorpus() throws {
        let hlc = try XCTUnwrap(corpus()["hlc"] as? [String: Any])
        for testCase in try XCTUnwrap(hlc["make"] as? [[String: Any]]) {
            XCTAssertEqual(
                HLC.make(
                    deviceId: testCase["deviceId"] as! String,
                    millis: (testCase["millis"] as! NSNumber).int64Value,
                    counter: (testCase["counter"] as! NSNumber).intValue),
                testCase["expect"] as? String)
        }
        let now = (hlc["nowMillis"] as! NSNumber).int64Value
        for testCase in try XCTUnwrap(hlc["admissibility"] as? [[String: Any]]) {
            XCTAssertEqual(
                String(describing: HLC.admissibility(testCase["hlc"] as! String, nowMillis: now)),
                testCase["expect"] as? String, testCase["name"] as? String ?? "")
        }
    }

    func testPullingTheConvergenceCorpusLeavesExactlyTheExpectedTables() async throws {
        let convergence = try XCTUnwrap(corpus()["convergence"] as? [String: Any])
        StubRelay.firstPage = try JSONSerialization.data(
            withJSONObject: ["events": convergence["envelopes"]!, "nextCursor": "1"])
        let sessionConfig = URLSessionConfiguration.ephemeral
        sessionConfig.protocolClasses = [StubRelay.self]

        let driver = try SQLite3Driver(path: ":memory:")
        let engine = createSync(SyncEngineDeps(
            makeDriver: { _ in driver }, secureStorage: InMemorySecureStorage(),
            urlSession: URLSession(configuration: sessionConfig)))(
            Schema(["todo": ["id": .id("todo"), "title": .nonEmptyString, "done": .sqliteBoolean]]),
            SyncEngineConfig(
                name: "convergence-vectors",
                transports: [Transport(url: "http://relay.test")],
                externalAppOwner: AppOwner(
                    id: "", recoveryKey: convergence["recoveryKey"] as! String, writeKey: ""),
                syncIntervalMs: 3_600_000))
        await engine.ready
        await engine.sync()
        guard case .synced = engine.getSyncState() else {
            return XCTFail("engine did not reach synced: \(engine.getSyncState())")
        }

        func cell(_ value: SQLiteValue?) -> String {
            switch value {
            case .text(let text)?: return text
            case .integer(let number)?: return String(number)
            default: return String(describing: value)
            }
        }
        let columns = ["id", "title", "done", "isDeleted", "updatedAt"]
        let expect = try XCTUnwrap(convergence["expect"] as? [String: Any])
        XCTAssertEqual(
            try driver.select("select id, title, done, isDeleted, updatedAt from \"todo\" order by id")
                .map { row in columns.map { cell(row[$0]) } },
            try XCTUnwrap(expect["rows"] as? [[String: Any]])
                .map { row in columns.map { "\(row[$0]!)" } })
        XCTAssertEqual(
            try driver.select("select event_id from \"\(Store.deferredTable)\" order by event_id")
                .map { cell($0["event_id"]) },
            expect["deferred"] as? [String])
        engine.setTransports([])
    }
}

/// A relay that serves one fixed page of events, then nothing.
private final class StubRelay: URLProtocol {
    nonisolated(unsafe) static var firstPage = Data()

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}

    override func startLoading() {
        let url = request.url!
        let isEvents = url.path.hasSuffix("/v1/events")
        let after = URLComponents(url: url, resolvingAgainstBaseURL: false)?
            .queryItems?.first { $0.name == "after" }?.value ?? ""
        let body: Data
        if !isEvents {
            body = Data()
        } else if request.httpMethod == "POST" {
            body = Data(#"{"accepted":0,"duplicate":0}"#.utf8)
        } else if after.isEmpty {
            body = StubRelay.firstPage
        } else {
            body = Data(#"{"events":[],"nextCursor":"1"}"#.utf8)
        }
        let response = HTTPURLResponse(
            url: url, statusCode: isEvents ? 200 : 404, httpVersion: nil,
            headerFields: ["Content-Type": "application/json"])!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: body)
        client?.urlProtocolDidFinishLoading(self)
    }
}
