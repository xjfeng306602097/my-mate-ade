// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import Foundation
import XCTest
@testable import ADECore

final class ConnectionTests: XCTestCase {
    func testInvitation() throws {
        let secret = Data(repeating: 7, count: 32).ade64
        let sample: [String: Any] = ["v":1, "secret":secret, "name":"测试主机", "id":UUID().uuidString.lowercased(),
                                     "endpoints":["ws://192.168.0.1:6386/ade/connect"]]
        let invite = "mymate://pair#" + (try JSONSerialization.data(withJSONObject: sample)).ade64
        XCTAssertEqual(try ADEHost.invite(invite).name, "测试主机")
        XCTAssertThrowsError(try ADEHost.invite("https://localhost/#" + invite))
        XCTAssertThrowsError(try ADEHost.invite(invite + "=== "))
        XCTAssertThrowsError(try ADEHost(nameOnly: "").validated())
        XCTAssertEqual(Channel.digest("abc"),"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad")
    }

    func testEndpointPolicy() throws {
        for address in ["wss://example.invalid/ade/connect", "wss://example.invalid/ade/" + String(repeating:"a",count:64) + "/connect",
                        "ws://10.0.0.1:6386/ade/connect", "ws://100.64.0.2:1234/ade/connect"] {
            XCTAssertNoThrow(try ADEHost.endpoint(address))
        }
        for address in ["ws://example.invalid/ade/connect", "ws://8.8.8.8:44/ade/connect", "ws://172.32.0.1:6386/ade/connect",
                        "wss://user:password@example.invalid/ade/connect", "wss://example.invalid/ade/connect?x=1",
                        "ws://127.1:8080/ade/connect", "ws://127.0.0.1/ade/connect", "file:///ade/connect",
                        "wss://example.invalid/ade/%2e%2e/connect", "wss://example.invalid/ade/connect#x"] {
            XCTAssertThrowsError(try ADEHost.endpoint(address))
        }
    }

    func testReviewRevisionAndNode() throws {
        func sample(_ revision: Int, _ node: String) throws -> Conversation {
            let json = """
            {"session_id":"s", "title":"review","provider":"codex","revision":\(revision),"status":"idle",
             "team":{"phase":"awaiting_review","round":2,"reviewId":"\(node)",
             "steps":[{"id":"a","title":"current","status":"completed","round":2,"summary":"ok"}]}}
            """
            return try JSONDecoder().decode(Conversation.self, from: Data(json.utf8))
        }
        let current = try sample(2,"a")
        let goal = try XCTUnwrap(Review(current))
        XCTAssertNil(Review(try sample(2,"b")))
        XCTAssertThrowsError(try goal.command(current: sample(3,"a"), changes:nil))
        XCTAssertThrowsError(try goal.command(current: current, changes:" "))
        XCTAssertEqual(try goal.command(current: current, changes:"再测一次")["operation"] as? String, "return_step")
        XCTAssertEqual(try goal.command(current: current, changes:nil)["revision"] as? Int, 2)
    }

    @MainActor func testProjectModes() async {
        XCTAssertEqual(Client.mode("codex",nil), "default")
        XCTAssertEqual(Client.mode("codex","project"), "read-only")
        XCTAssertEqual(Client.mode("claude","project"), "plan")
        XCTAssertEqual(Client.mode("gemini",""), "default")
    }

    // Run using node scripts/test-ios-link.mjs. Only that script can supply
    // the ephemeral localhost invitation. This test never uses stored hosts.
    @MainActor func testHostContract() async throws {
        guard let raw = ProcessInfo.processInfo.environment["ADE_TEST_LOCAL_INVITE"] else {
            throw XCTSkip("Run the paired contract with npm run ios:contract")
        }
        let invitation = try ADEHost.invite(raw)
        @MainActor func makeTransport(_ endpoint: String) throws -> Transport {
            guard try ADEHost.endpoint(endpoint).host == "127.0.0.1" else { throw ADEError.address }
            #if os(Linux)
            return try LinuxFrames(endpoint:endpoint)
            #else
            return try WebSocket(endpoint:endpoint)
            #endif
        }
        func open(_ host: ADEHost) throws -> PhoneSession {
            XCTAssertEqual(host.endpoints.count,1)
            return try PhoneSession(makeTransport(XCTUnwrap(host.endpoints.first)))
        }
        let first = try open(invitation)
        let device = try await first.handshake(invitation, enroll:true)
        XCTAssertNotEqual(device.id, invitation.id)
        let overview: Overview = try await first.request("overview")
        let awaiting = try XCTUnwrap(overview.sessions.first { $0.waiting })
        let before: SessionResult = try await first.request("session.get", ["id":awaiting.id])
        let session = try XCTUnwrap(before.session)
        let review = try XCTUnwrap(Review(session))
        let request = UUID().uuidString.lowercased()
        var command = try review.command(current: session, changes: nil)
        command["request_id"] = request
        let result: SessionResult = try await first.request("session.command", command)
        XCTAssertNotNil(result.session)
        first.disconnect()
        let next = try open(device)
        defer { next.disconnect() }
        let restored = try await next.handshake(device, enroll:false)
        XCTAssertEqual(restored.id, device.id)
        let receipt: Receipt = try await next.request("session.receipt", ["id":session.id,"request_id":request])
        XCTAssertTrue(receipt.accepted)
        let create = UUID().uuidString.lowercased()
        let new: SessionResult = try await next.request("session.create", [
            "request_id":create, "provider":"codex","mode":Client.mode("codex",nil),"prompt":"Native iOS · 你好"])
        let created = try XCTUnwrap(new.session)
        let sent: Receipt = try await next.request("session.receipt", ["id":"","request_id":create])
        XCTAssertEqual(sent.session_id,created.id)
        var received = false
        for _ in 0..<30 {
            let reply: SessionResult = try await next.request("session.get", ["id":created.id,"tail_turns":3, "if_stream":""])
            if reply.session?.events?.contains(where: { $0.text == "Hello iOS · 你好" }) == true { received=true; break }
            try await Task.sleep(nanoseconds: 100_000_000)
        }
        XCTAssertTrue(received,"Native reply missing")
        next.disconnect()

        let store = MemoryStore()
        store.saved.hosts = [device]
        let socket = try Lossy(makeTransport(XCTUnwrap(device.endpoints.first)))
        let client = Client(store:store,transport:{ _ in socket })
        await client.connect(to:device)
        XCTAssertTrue(client.online)
        let project = try XCTUnwrap(client.board?.workspaces.first?.id)
        socket.dropNext = true
        await client.send("Lost receipt · 中文",agent:"codex",project:project)
        XCTAssertFalse(client.online)
        XCTAssertNotNil(client.pending)
        XCTAssertEqual(store.saved.pending.count,1)

        // Cold start, with no in-memory task ID and only the pending request.
        let reboot = Client(store:store,transport:makeTransport)
        await reboot.connect(to:device)
        XCTAssertTrue(reboot.online)
        XCTAssertNil(reboot.pending)
        let recovered = try XCTUnwrap(reboot.selected)
        XCTAssertEqual(recovered.workspace_id,project)
        XCTAssertNotEqual(recovered.id,created.id)
        XCTAssertEqual(recovered.mode,"read-only")
        reboot.foreground(false)
        XCTAssertFalse(reboot.online)
        reboot.foreground(true)
        await reboot.refresh(force:true)
        XCTAssertEqual(reboot.selected?.id,recovered.id)
        XCTAssertTrue(reboot.online)
        reboot.select(nil)
        let lockDuringRevoke = ProcessInfo.processInfo.environment["ADE_TEST_LOCK_DURING_REVOKE"] == "1"
        store.blockRemoval = lockDuringRevoke
        await reboot.send("Test device revocation",agent:"codex")
        XCTAssertFalse(reboot.online)
        XCTAssertNil(reboot.device)
        XCTAssertNil(reboot.selected)
        XCTAssertTrue(reboot.hosts.isEmpty)
        if lockDuringRevoke {
            XCTAssertFalse(store.saved.hosts.isEmpty)
            XCTAssertTrue(reboot.message?.contains("钥匙串") == true)
            reboot.foreground(false)
            store.blockRemoval = false
            reboot.foreground(true)
            XCTAssertTrue(reboot.hosts.isEmpty)
            XCTAssertFalse(reboot.online)
        }
        XCTAssertTrue(store.saved.pending.isEmpty)
        XCTAssertTrue(store.saved.hosts.isEmpty)
        XCTAssertEqual(reboot.message,ADEError.revoked.localizedDescription)
    }
}

private final class MemoryStore: DeviceStore {
    var saved = SavedDevices()
    var blockRemoval = false
    func load() throws -> SavedDevices { saved }
    func commit(_ devices: SavedDevices) throws {
        if blockRemoval && devices.hosts.isEmpty { throw ADEError.storage }
        saved = devices
    }
}

@MainActor private final class Lossy: Transport {
    private let socket: Transport
    var dropNext = false
    init(_ socket: Transport) { self.socket = socket }
    func send(_ frame:Frame) async throws { try await socket.send(frame) }
    func receive() async throws -> Frame {
        let frame = try await socket.receive()
        if dropNext { close(); throw ADEError.disconnected }
        return frame
    }
    func close() { socket.close() }
}

private extension ADEHost {
    init(nameOnly: String) {
        self.init(id:UUID().uuidString.lowercased(), name:nameOnly,
                  secret:Data(repeating: 1,count:32).ade64, endpoints:["wss://example.invalid/ade/connect"])
    }
}
