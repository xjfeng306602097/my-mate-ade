// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import Foundation
#if canImport(Observation)
import Observation
#endif

struct SavedDevices: Codable {
    var hosts: [ADEHost] = []
    var pending: [String:Pending] = [:]
}
protocol DeviceStore {
    func load() throws -> SavedDevices
    func commit(_ devices: SavedDevices) throws
}

#if canImport(Observation)
@Observable
#endif
@MainActor final class Client {
    private let store: DeviceStore
    private let transport: @MainActor (String) throws -> Transport
    private var vault = SavedDevices()
    private var unlocked = false
    private var cleanupPending = false
    private var wire: PhoneSession?
    private var generation = 0
    private var nextTry = Date.distantPast
    private var backoff = 2.0
    private var lastBoard = Date.distantPast
    private var active = true
    private(set) var device: ADEHost?
    private(set) var board: Overview?
    private(set) var selected: Conversation?
    private(set) var working = false
    private(set) var online = false
    private(set) var connecting = false
    private(set) var polling = false
    var message: String?
    var draft = ""
    var hosts: [ADEHost] { vault.hosts }
    var pending: Pending? { device.flatMap { vault.pending[$0.id] } }
    var canAct: Bool { online && !working && pending == nil }
    init(store: DeviceStore, transport: @escaping @MainActor (String) throws -> Transport = { try WebSocket(endpoint:$0) }) {
        self.store = store
        self.transport = transport
        unlock()
    }
    func unlock() {
        if cleanupPending {
            do {
                try store.commit(vault)
                cleanupPending = false
                message = ADEError.revoked.localizedDescription
            } catch {
                message = "电脑已撤销授权。请解锁手机后再试，以移除钥匙串中的旧记录。"
                return
            }
        }
        do {
            vault = try store.load()
            unlocked = true
        } catch { unlocked = false; message = ADEError.storage.localizedDescription }
    }
    private func save(_ change: (inout SavedDevices) -> Void) throws {
        guard unlocked else { throw ADEError.storage }
        var copy = vault
        change(&copy)
        do { try store.commit(copy) } catch { throw ADEError.storage }
        cleanupPending = false
        vault = copy
    }
    func forget(_ host: ADEHost) {
        do {
            try save { value in
                value.hosts.removeAll { $0.id == host.id }
                value.pending[host.id] = nil
            }
            if device?.id == host.id { leave() }
        } catch { message = ADEError.storage.localizedDescription }
    }
    // Honor an authenticated revocation immediately, even if the phone locks
    // and Keychain becomes unavailable during this request.
    private func revoked(_ host: ADEHost) {
        leave()
        vault.hosts.removeAll { $0.id == host.id }
        vault.pending[host.id] = nil
        do {
            try store.commit(vault)
            message = ADEError.revoked.localizedDescription
        } catch {
            cleanupPending = true
            message = "电脑已撤销授权。本机钥匙串暂时无法清理，解锁回到前台后将重试。"
        }
    }
    func leave() {
        pause()
        device = nil; board = nil; selected = nil; message = nil; draft = ""
        nextTry = .distantPast; backoff = 2
    }
    private func pause() {
        generation += 1
        online = false; working = false; connecting = false; polling = false
        wire?.disconnect()
        wire = nil
    }
    func foreground(_ value: Bool) {
        active = value
        if !value { pause() }
        else {
            if !unlocked || cleanupPending { unlock() }
            nextTry = .distantPast
        }
    }
    func connect(to host: ADEHost, enroll: Bool = false) async {
        if !unlocked { unlock() }
        guard unlocked, !connecting, !working, active else { return }
        if device?.id != host.id { leave() } else { pause() }
        let ticket = generation
        connecting = true
        defer { if ticket == generation { connecting = false } }
        for endpoint in host.endpoints {
            guard active, ticket == generation else { return }
            do {
                let link = try PhoneSession(transport(endpoint))
                wire = link
                let saved = try await link.handshake(host, enroll:enroll)
                guard active, ticket == generation else { link.disconnect(); return }
                do {
                    try save { value in
                        value.hosts.removeAll { $0.id == saved.id }
                        value.hosts.insert(saved, at:0)
                    }
                } catch {
                    if enroll { await link.logout() } else { link.disconnect() }
                    if ticket == generation { message = ADEError.storage.localizedDescription }
                    return
                }
                device = saved; online = true; backoff = 2; message = nil
                lastBoard = .distantPast
                connecting = false
                await refresh(force:true)
                return
            } catch {
                guard ticket == generation else { return }
                if case ADEError.revoked = error, !enroll {
                    revoked(host)
                    return
                }
                let consumed = wire?.redeeming == true
                wire?.disconnect()
                wire = nil
                if consumed { message = "配对是否生效尚未确认，请核对电脑的设备列表并重新生成配对码。"; return }
            }
        }
        if ticket == generation {
            message = enroll ? ADEError.invite.localizedDescription : ADEError.disconnected.localizedDescription
            nextTry = Date().addingTimeInterval(backoff)
            backoff = min(60,backoff * 2)
        }
    }
    private func issue(_ error: Error) {
        if case ADEError.rejected(let reason) = error { message = String(reason.prefix(500)); return }
        if case ADEError.storage = error { message = ADEError.storage.localizedDescription; return }
        if case ADEError.revoked = error, let current = device {
            revoked(current)
            return
        }
        pause()
        message = (pending == nil ? ADEError.disconnected : ADEError.uncertain).localizedDescription
        nextTry = Date().addingTimeInterval(2)
    }
    func select(_ row: Conversation?) {
        guard !working else { return }
        selected = row; draft = ""
    }
    func refresh(force: Bool = false) async {
        guard active, !working, !connecting, !polling, let current = device else { return }
        guard online, let link = wire else {
            if force || Date() >= nextTry { await connect(to: current) }
            return
        }
        let ticket = generation
        polling = true
        defer { if ticket == generation { polling = false } }
        do {
            if let pending {
                let result: Receipt = try await link.request("session.receipt", ["id":pending.session,"request_id":pending.request])
                guard ticket == generation else { return }
                if result.deleted == true {
                    try save { $0.pending[current.id] = nil }
                    message = "原会话已删除，未重发操作。请核对电脑上的记录。"
                } else if result.accepted {
                    // A new task has no local ID until its creation is acknowledged.
                    // Restore the original task, without changing a different open thread.
                    if pending.session.isEmpty, selected == nil, let id = result.session_id {
                        let restored: SessionResult = try await link.request("session.get",["id":id,"tail_turns":12])
                        guard ticket == generation else { return }
                        if selected == nil, let detail = restored.session, detail.id == id { selected = detail }
                    }
                    try save { $0.pending[current.id] = nil }
                    draft = ""; message = "电脑已确认收到上一项操作。"
                } else { message = ADEError.uncertain.localizedDescription }
            }
            if force || Date().timeIntervalSince(lastBoard) >= (selected == nil ? 5 : 15) {
                let summary: Overview = try await link.request("overview")
                guard ticket == generation else { return }
                board = summary; lastBoard = Date()
            }
            if let session = selected {
                var query: [String:Any] = ["id":session.id,"tail_turns":12,"if_stream":session.stream_cursor ?? ""]
                if !force && session.events != nil { query["if_revision"] = session.revision }
                let result: SessionResult = try await link.request("session.get",query)
                guard ticket == generation, selected?.id == session.id else { return }
                if let detail = result.session { selected = detail }
            }
        } catch { if ticket == generation { issue(error) } }
    }
    func dismissPending() {
        guard let device, !working, !polling else { return }
        do { try save { $0.pending[device.id] = nil }; message = nil }
        catch { message = ADEError.storage.localizedDescription }
    }
    static func mode(_ provider: String, _ workspace: String?) -> String {
        guard let workspace, !workspace.isEmpty else { return "default" }
        return provider == "codex" ? "read-only" : "plan"
    }
    func send(_ text: String, agent: String? = nil, project: String? = nil) async {
        guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, text.utf16.count <= 24000 else {
            message = ADEError.invalidPrompt.localizedDescription; return
        }
        var body: [String: Any] = ["prompt":text]
        if text.utf16.count > 8000 { body["prompt_sha256"] = Channel.digest(text) }
        if let provider = agent, !provider.isEmpty {
            body["provider"] = provider
            body["mode"] = Self.mode(provider, project)
            if let project, !project.isEmpty { body["workspace_id"] = project }
            await write("session.create",body)
        } else if let session = selected, !session.active, session.team == nil {
            body["action"] = "send"; body["id"] = session.id; body["revision"] = session.revision
            body["mode"] = Self.mode(session.provider, session.workspace_id)
            await write("session.command",body)
        }
    }
    func decide(_ goal: Review, changes: String?) async {
        guard let current = selected else { return }
        do { try await write("session.command",goal.command(current:current, changes:changes)) }
        catch { message = error.localizedDescription }
    }
    private func write(_ method: String, _ payload: [String:Any]) async {
        guard canAct, let current = device, let link = wire else { return }
        let ticket = generation
        working = true
        defer { if ticket == generation { working = false } }
        while polling && ticket == generation {
            do { try await Task.sleep(nanoseconds: 50_000_000) } catch { return }
        }
        guard active, ticket == generation else { return }
        let id = payload["id"] as? String ?? ""
        if !id.isEmpty && (id != selected?.id || payload["revision"] as? Int != selected?.revision) {
            message = ADEError.changed.localizedDescription; return
        }
        let intent = Pending(host:current.id,session:id,request:UUID().uuidString.lowercased())
        var body = payload
        body["request_id"] = intent.request
        do {
            try save { $0.pending[current.id] = intent }
            let result: SessionResult = try await link.request(method,body)
            guard ticket == generation else { return }
            guard let row = result.session, id.isEmpty || row.id == id else { throw ADEError.uncertain }
            try save { $0.pending[current.id] = nil }
            selected = row; draft = ""; message = nil
            lastBoard = .distantPast
        } catch {
            guard ticket == generation else { return }
            if case ADEError.rejected = error {
                do { try save { $0.pending[current.id] = nil } }
                catch { message = ADEError.storage.localizedDescription; return }
            }
            issue(error)
        }
    }
}
