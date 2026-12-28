// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import Foundation

enum ADEError: LocalizedError {
    case invite, address, invalidFrame, changed, storage, disconnected, busy, invalidPrompt, uncertain, revoked
    case rejected(String)
    var errorDescription: String? {
        switch self {
        case .invite: return "配对链接无效或已失效，请从电脑重新扫码。"
        case .address: return "连接地址不在允许范围内。"
        case .invalidFrame: return "无法核验电脑响应，请重新连接。"
        case .changed: return "任务或审核节点已变化，请刷新后核对。"
        case .storage: return "无法读写系统钥匙串，未保存连接。"
        case .disconnected: return "连接中断，请检查网络或电脑上的手机连接设置。"
        case .busy: return "上一项操作仍在处理中。"
        case .invalidPrompt: return "请输入 1 到 24,000 个字符。"
        case .uncertain: return "结果暂时未知，已保留请求编号。请先核对回执和会话，勿重复发送。"
        case .revoked: return "电脑已撤销授权，请重新配对。"
        case let .rejected(message): return String(message.prefix(500))
        }
    }
}

extension Data {
    var ade64: String {
        base64EncodedString().replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    }
    init(ade64 text: String) throws {
        guard (1...5000).contains(text.utf8.count), text.utf8.allSatisfy({
            (65...90).contains($0) || (97...122).contains($0) || (48...57).contains($0) || $0 == 95 || $0 == 45
        }) else { throw ADEError.invite }
        let base = text.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        guard let bytes = Data(base64Encoded: base + String(repeating: "=", count: (4 - base.count % 4) % 4)),
              bytes.ade64 == text else { throw ADEError.invite }
        self = bytes
    }
}

struct ADEHost: Codable, Identifiable, Equatable {
    let id: String
    let name: String
    let secret: String
    let endpoints: [String]

    static func invite(_ text: String) throws -> ADEHost {
        let prefix = "mymate://pair#"
        let raw = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard raw.hasPrefix(prefix) else { throw ADEError.invite }
        let bytes = try Data(ade64: String(raw.dropFirst(prefix.count)))
        struct Version: Decodable { let v: Int }
        guard try JSONDecoder().decode(Version.self, from: bytes).v == 1 else { throw ADEError.invite }
        return try JSONDecoder().decode(ADEHost.self, from: bytes).validated()
    }

    func validated() throws -> ADEHost {
        guard UUID(uuidString: id)?.uuidString.lowercased() == id,
              try Data(ade64: secret).count == 32, !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              name.utf16.count <= 80, (1...12).contains(endpoints.count) else { throw ADEError.invite }
        for endpoint in endpoints { _ = try Self.endpoint(endpoint) }
        return self
    }

    static func endpoint(_ raw: String) throws -> URL {
        guard raw.utf8.count <= 400, !raw.contains("\\"), !raw.contains("%"),
              let parts = URLComponents(string: raw), let url = parts.url, let host = parts.host, !host.isEmpty,
              parts.user == nil, parts.password == nil, parts.query == nil, parts.fragment == nil,
              parts.port == nil || (1...65535).contains(parts.port ?? 0) else { throw ADEError.address }
        let direct = parts.path == "/ade/connect"
        if parts.scheme == "wss", direct || parts.path.range(of: "^/ade/[0-9a-f]{64}/connect$", options: .regularExpression) != nil {
            return url
        }
        let octets = host.split(separator: ".").compactMap { UInt8($0) }
        guard direct, parts.scheme == "ws", parts.port != nil, octets.count == 4,
              octets.map({ String($0) }).joined(separator: ".") == host,
              octets[0] == 10 || octets[0] == 127 ||
              (octets[0] == 192 && octets[1] == 168) || (octets[0] == 172 && (16...31).contains(octets[1])) ||
              (octets[0] == 100 && (64...127).contains(octets[1])) else { throw ADEError.address }
        return url
    }
}

struct Overview: Decodable {
    struct Project: Decodable, Identifiable { let id: String; let name: String }
    struct Agent: Decodable, Identifiable { let id: String; let available: Bool }
    let version: String
    let agents: [Agent]
    let workspaces: [Project]
    let sessions: [Conversation]
}

struct Conversation: Identifiable, Decodable {
    let session_id, title, provider, status: String
    let revision: Int
    let archived: Bool?
    let observation, mode, team_phase, stream_cursor, workspace_id: String?
    let events: [Entry]?
    let team: Team?
    var id: String { session_id }
    var waiting: Bool { team?.phase == "awaiting_review" || team_phase == "awaiting_review" }
    var active: Bool { status == "running" || status == "reviewing" }
    var statusLabel: String {
        let value = team?.phase ?? team_phase ?? status
        return ["idle":"就绪", "failed":"失败", "running":"执行中", "interrupted":"已中断",
                "reviewing":"验收中", "awaiting_review":"待审核", "ready":"待接收", "paused":"已暂停",
                "blocked":"受阻", "testing":"测试中", "accepted":"已接收", "needs_fix":"需返工"][value] ?? value
    }
    struct Entry: Decodable, Identifiable {
        let sequence: Int
        let kind, text: String
        let incomplete: Bool?
        var id: Int { sequence }
    }
    struct Team: Decodable {
        let phase: String
        let round: Int
        let reviewId: String?
        let steps: [Step]
    }
    struct Step: Identifiable, Decodable {
        let id, title, status: String
        let round: Int
        let preview: String?
        let summary: String?
        var result: String { preview ?? summary ?? "" }
    }
}

struct SessionResult: Decodable { let session: Conversation?; let unchanged: Bool? }
struct Receipt: Decodable { let accepted: Bool; let session_id: String?; let deleted: Bool? }
struct Pending: Codable, Equatable {
    let host: String
    let session: String
    let request: String
}

struct Review: Equatable {
    let session: String
    let node: String
    let revision: Int
    let title: String
    init?(_ conversation: Conversation) {
        guard let team = conversation.team, team.phase == "awaiting_review",
              let step = team.steps.first(where: { $0.id == team.reviewId && $0.round == team.round }) else { return nil }
        session = conversation.id; node = step.id; title = step.title; revision = conversation.revision
    }

    func command(current: Conversation, changes: String?) throws -> [String: Any] {
        guard self == Review(current) else { throw ADEError.changed }
        var body: [String: Any] = ["id":session, "revision":revision, "action":"team",
                                   "operation":changes == nil ? "approve_step" : "return_step", "node_id":node]
        if let feedback = changes {
            guard !feedback.trimmingCharacters(in:.whitespacesAndNewlines).isEmpty, feedback.utf16.count <= 8000 else {
                throw ADEError.rejected("请填写 1 到 8,000 字的修改意见。")
            }
            body["prompt"] = feedback
        }
        return body
    }
}
