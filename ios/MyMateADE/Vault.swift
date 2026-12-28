// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import Foundation
import Security

// A single atomic Keychain update protects both the authenticated device
// credentials and the ids needed to reconcile an interrupted command.
struct Vault: DeviceStore {
    private static var query: [String:Any] {
        [kSecClass as String:kSecClassGenericPassword,
         kSecAttrService as String:"com.mymate.ade.paired",
         kSecAttrAccount as String:"devices-v1",
         kSecAttrSynchronizable as String:false]
    }

    func load() throws -> SavedDevices {
        var parameters = Self.query
        parameters[kSecReturnData as String] = true
        var value: CFTypeRef?
        let result = SecItemCopyMatching(parameters as CFDictionary, &value)
        if result == errSecItemNotFound { return SavedDevices() }
        guard result == errSecSuccess, let bytes = value as? Data else { throw ADEError.storage }
        let vault = try JSONDecoder().decode(SavedDevices.self, from: bytes)
        for host in vault.hosts { _ = try host.validated() }
        return vault
    }
    func commit(_ devices: SavedDevices) throws {
        let parameters = Self.query
        let fields: [String:Any] = [kSecValueData as String: try JSONEncoder().encode(devices),
                                    kSecAttrAccessible as String:kSecAttrAccessibleWhenUnlockedThisDeviceOnly]
        var result = SecItemUpdate(parameters as CFDictionary, fields as CFDictionary)
        if result == errSecItemNotFound {
            result = SecItemAdd(parameters.merging(fields) { _, new in new } as CFDictionary, nil)
        }
        guard result == errSecSuccess else { throw ADEError.storage }
    }
}
