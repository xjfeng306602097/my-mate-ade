// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

private final class DirectOnly: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
                    completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

@MainActor final class WebSocket: Transport {
    private let session: URLSession
    private let socket: URLSessionWebSocketTask
    init(endpoint: String) throws {
        var request = URLRequest(url: try ADEHost.endpoint(endpoint), timeoutInterval: 12)
        request.setValue("http://127.0.0.1", forHTTPHeaderField: "Origin")
        let config = URLSessionConfiguration.ephemeral
        config.httpCookieStorage = nil
        config.urlCache = nil
        config.urlCredentialStorage = nil
        session = URLSession(configuration: config, delegate: DirectOnly(), delegateQueue: nil)
        socket = session.webSocketTask(with: request)
        socket.maximumMessageSize = 32 * 1024 * 1024
        socket.resume()
    }
    func send(_ frame: Frame) async throws {
        switch frame {
        case let .text(value): try await socket.send(.string(value))
        case let .bytes(value): try await socket.send(.data(value))
        }
    }
    func receive() async throws -> Frame {
        switch try await socket.receive() {
        case let .string(value): return .text(value)
        case let .data(value): return .bytes(value)
        @unknown default: throw ADEError.invalidFrame
        }
    }
    func close() {
        socket.cancel(with: .normalClosure, reason: nil)
        session.invalidateAndCancel()
    }
}
