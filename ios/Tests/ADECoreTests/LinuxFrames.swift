// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
#if os(Linux)
import Foundation
@testable import ADECore

// Linux Foundation's URLSessionWebSocketTask returns unsupportedURL (-1002).
// Forward raw frames through the project's ws dependency for this test only.
// Swift still performs the complete handshake, encryption and RPC protocol.
@MainActor final class LinuxFrames: Transport {
    let task = Process()
    let input = Pipe(), output = Pipe()
    init(endpoint:String) throws {
        let env = ProcessInfo.processInfo.environment
        guard let node = env["ADE_TEST_NODE"], let script = env["ADE_TEST_BRIDGE"] else { throw ADEError.disconnected }
        task.executableURL = URL(fileURLWithPath:node)
        task.arguments = [script,endpoint]
        task.standardInput = input
        task.standardOutput = output
        try task.run()
    }
    func send(_ frame:Frame) async throws {
        let type: UInt8
        let data: Data
        switch frame {
        case let .text(value): type = 0; data = Data(value.utf8)
        case let .bytes(value): type = 1; data = value
        }
        var length = UInt32(data.count).bigEndian
        var packet = Data([type])
        packet += withUnsafeBytes(of:&length) { Data($0) }
        try input.fileHandleForWriting.write(contentsOf:packet + data)
    }
    func receive() async throws -> Frame {
        let handle = output.fileHandleForReading
        let header = handle.readData(ofLength:5)
        guard header.count == 5 else { throw ADEError.disconnected }
        let count = header.dropFirst().reduce(0) { $0 * 256 + Int($1) }
        guard count <= 33554432 else { throw ADEError.invalidFrame }
        let data = handle.readData(ofLength:count)
        guard data.count == count else { throw ADEError.disconnected }
        return header[0] == 0 ? .text(String(decoding:data,as:UTF8.self)) : .bytes(data)
    }
    func close() {
        try? input.fileHandleForWriting.close()
        if task.isRunning { task.terminate() }
    }
}
#endif
