// swift-tools-version: 5.9
// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import PackageDescription

// The signed iOS app and macOS tests use the system CryptoKit framework.
// Other platforms can run the wire protocol contract with Apple's Swift Crypto.
#if os(Linux)
let packages: [Package.Dependency] = [.package(url: "https://github.com/apple/swift-crypto.git", exact: "3.12.3")]
let libraries: [Target.Dependency] = [.product(name: "Crypto", package: "swift-crypto")]
#else
let packages: [Package.Dependency] = []
let libraries: [Target.Dependency] = []
#endif

let package = Package(name: "MyMateADE", platforms: [.iOS(.v17), .macOS(.v14)],
    dependencies: packages,
    targets: [
        .target(name: "ADECore", dependencies: libraries),
        .testTarget(name: "ADECoreTests", dependencies: ["ADECore"])
    ])
