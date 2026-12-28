// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import AVFoundation
import SwiftUI
import VisionKit

struct QRScanner: View {
    let finish: (String?) -> Void
    @State private var ready = false
    @State private var reason = ""
    var body: some View {
        ZStack {
            Color.black
            if ready {
                LiveScanner(received:finish) { ready = false; reason = "摄像头暂时不可用，请改用粘贴配对链接。" }
            } else if !reason.isEmpty {
                Text(reason).foregroundStyle(.white).padding()
            } else {
                ProgressView().tint(.white)
            }
            VStack {
                Spacer()
                Button("取消扫描") { finish(nil) }.buttonStyle(.borderedProminent).padding(.bottom,52)
            }
        }
        .task {
            guard DataScannerViewController.isSupported, await AVCaptureDevice.requestAccess(for:.video),
                  DataScannerViewController.isAvailable else {
                reason = "无法访问摄像头。请在系统设置中允许访问，或粘贴配对链接。"
                return
            }
            ready = true
        }
    }
}

private struct LiveScanner: UIViewControllerRepresentable {
    let received: (String?) -> Void
    let unavailable: () -> Void
    func makeCoordinator() -> Coordinator { Coordinator(owner:self) }
    func makeUIViewController(context:Context) -> DataScannerViewController {
        let scanner = DataScannerViewController(recognizedDataTypes:[.barcode(symbologies:[.qr])],
                                                qualityLevel:.balanced, recognizesMultipleItems:false,
                                                isHighFrameRateTrackingEnabled:false, isHighlightingEnabled:true)
        scanner.delegate = context.coordinator
        DispatchQueue.main.async {
            do { try scanner.startScanning() } catch { unavailable() }
        }
        return scanner
    }
    func updateUIViewController(_ controller: DataScannerViewController, context: Context) {}
    static func dismantleUIViewController(_ controller: DataScannerViewController, coordinator: Coordinator) {
        controller.stopScanning()
    }
    @MainActor final class Coordinator: NSObject, DataScannerViewControllerDelegate {
        let owner: LiveScanner
        var finished = false
        init(owner: LiveScanner) { self.owner = owner }
        func dataScanner(_ scanner: DataScannerViewController, didAdd items: [RecognizedItem], allItems: [RecognizedItem]) {
            for item in items {
                guard !finished, case .barcode(let code) = item, let value = code.payloadStringValue,
                      value.hasPrefix("mymate://pair#") else { continue }
                finished = true
                scanner.stopScanning()
                owner.received(value)
            }
        }
        func dataScanner(_ scanner:DataScannerViewController, becameUnavailableWithError error: DataScannerViewController.ScanningUnavailable) {
            if !finished { owner.unavailable() }
        }
    }
}
