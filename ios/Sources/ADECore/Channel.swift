// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import Foundation
#if canImport(CryptoKit)
import CryptoKit
#else
import Crypto
#endif

// Interoperable with web/protocol.js. A fresh key and independent send and
// receive counters belong to each WebSocket, including after reconnects.
final class Channel {
    let write, read: SymmetricKey
    private var sent: UInt64 = 0
    private var received: UInt64 = 0

    init(key: P256.KeyAgreement.PrivateKey, peer: String, host: ADEHost) throws {
        let salt = try Data(ade64: host.secret)
        let raw = try Data(ade64: peer)
        guard raw.count == 65, salt.count == 32 else { throw ADEError.invalidFrame }
        let shared = try key.sharedSecretFromKeyAgreement(with: P256.KeyAgreement.PublicKey(x963Representation: raw))
        func derive(_ direction: String) throws -> SymmetricKey {
            let transcript = ["MyMate-ADE/1", host.id, key.publicKey.x963Representation.ade64, peer, direction]
            let info = try JSONSerialization.data(withJSONObject: transcript, options: [.withoutEscapingSlashes])
            return shared.hkdfDerivedSymmetricKey(using: SHA256.self, salt: salt, sharedInfo: info, outputByteCount: 32)
        }
        write = try derive("app")
        read = try derive("host")
    }

    static func digest(_ text: String) -> String {
        SHA256.hash(data: Data(text.utf8)).map { String(format: "%02x", $0) }.joined()
    }
    private static func nonce(_ count: UInt64) throws -> AES.GCM.Nonce {
        guard count < (1 << 32) else { throw ADEError.invalidFrame }
        var number = count.bigEndian
        let bytes = withUnsafeBytes(of: &number) { Data($0) }
        return try AES.GCM.Nonce(data: Data(repeating: 0, count: 4) + bytes)
    }
    func seal(_ message: [String: Any]) throws -> Data {
        let data = try JSONSerialization.data(withJSONObject: message)
        let box = try AES.GCM.seal(data, using: write, nonce: Self.nonce(sent))
        sent += 1
        return box.ciphertext + box.tag
    }
    func open(_ frame: Data) throws -> [String: Any] {
        guard (16...33554432).contains(frame.count) else { throw ADEError.invalidFrame }
        let box = try AES.GCM.SealedBox(nonce: Self.nonce(received), ciphertext: frame.dropLast(16), tag: frame.suffix(16))
        let plain = try AES.GCM.open(box, using: read)
        received += 1
        guard let object = try JSONSerialization.jsonObject(with: plain) as? [String: Any] else { throw ADEError.invalidFrame }
        return object
    }
}

enum Frame {
    case text(String)
    case bytes(Data)
}

@MainActor protocol Transport: AnyObject {
    func send(_ frame: Frame) async throws
    func receive() async throws -> Frame
    func close()
}

@MainActor final class PhoneSession {
    private let socket: Transport
    private var channel: Channel?
    private var sequence = 0
    private var busy = false
    private var closed = false
    init(_ socket: Transport) { self.socket = socket }
    func disconnect() {
        closed = true
        channel = nil
        socket.close()
    }

    private func receive(_ cipher: Channel) async throws -> [String: Any] {
        guard case let .bytes(bytes) = try await socket.receive(), !closed else { throw ADEError.disconnected }
        let value = try cipher.open(bytes)
        if value["type"] as? String == "revoked" { throw ADEError.revoked }
        return value
    }
    private func deadline(seconds: UInt64) -> Task<Void, Never> {
        Task { [weak self] in
            do { try await Task.sleep(nanoseconds: seconds * 1_000_000_000) } catch { return }
            self?.disconnect()
        }
    }

    // Do not redeem the invitation on another route after auth was sent.
    private(set) var redeeming = false
    func handshake(_ host: ADEHost, enroll: Bool) async throws -> ADEHost {
        guard !closed, !busy, channel == nil else { throw ADEError.busy }
        let timeout = deadline(seconds: 12)
        busy = true
        defer { busy = false; timeout.cancel() }
        do {
            _ = try host.validated()
            let key = P256.KeyAgreement.PrivateKey()
            let payload: [String: Any] = ["v":1, "id":host.id, "key":key.publicKey.x963Representation.ade64]
            let data = try JSONSerialization.data(withJSONObject: payload)
            try await socket.send(.text(String(decoding: data, as: UTF8.self)))
            guard case let .text(response) = try await socket.receive(), response.utf8.count <= 500,
                  let hello = try JSONSerialization.jsonObject(with: Data(response.utf8)) as? [String:Any],
                  hello["v"] as? Int == 1, let remote = hello["key"] as? String else { throw ADEError.invalidFrame }
            let cipher = try Channel(key: key, peer: remote, host: host)
            let challenge = try await receive(cipher)
            guard challenge["type"] as? String == "challenge" else { throw ADEError.invalidFrame }
            redeeming = enroll
            try await socket.send(.bytes(cipher.seal(["type":"auth", "platform":"ios"])))
            let ready = try await receive(cipher)
            guard ready["type"] as? String == "ready", let value = ready["host"] as? [String:Any] else { throw ADEError.invalidFrame }
            let saved = try JSONDecoder().decode(ADEHost.self, from: JSONSerialization.data(withJSONObject: value)).validated()
            guard enroll ? saved.id != host.id : saved.id == host.id else { throw ADEError.invalidFrame }
            channel = cipher
            return saved
        } catch { disconnect(); throw error }
    }

    func logout() async {
        if !busy, let cipher = channel, let data = try? cipher.seal(["type":"logout"]) {
            try? await socket.send(.bytes(data))
        }
        disconnect()
    }

    // The foreground client makes one RPC at a time. Notifications interleaved
    // with the response are hints only. Always read official state via RPC.
    func request<T: Decodable>(_ method: String, _ body: [String:Any] = [:]) async throws -> T {
        guard !closed, let cipher = channel else { throw ADEError.disconnected }
        guard !busy else { throw ADEError.busy }
        let timeout = deadline(seconds: 25)
        busy = true
        sequence += 1
        defer { busy = false; timeout.cancel() }
        do {
            let message: [String:Any] = ["type":"rpc","id":sequence,"method":method,"body":body]
            try await socket.send(.bytes(cipher.seal(message)))
            while true {
                let reply = try await receive(cipher)
                let kind = reply["type"] as? String
                if kind == "event" || kind == "pong" { continue }
                guard kind == "result", reply["id"] as? Int == sequence else { throw ADEError.invalidFrame }
                if let error = reply["error"] as? String { throw ADEError.rejected(error) }
                guard let data = reply["data"] else { throw ADEError.invalidFrame }
                return try JSONDecoder().decode(T.self, from: JSONSerialization.data(withJSONObject: data))
            }
        } catch ADEError.rejected(let message) { throw ADEError.rejected(message) }
        catch { disconnect(); throw error }
    }
}
