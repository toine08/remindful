import Foundation
import Security

/// Minimal Keychain wrapper for the session token.
/// Items live in the App Group's access group so the widget can send thoughts with the same session.
enum Keychain {
    private static func query(_ key: String) -> [String: Any] {
        [kSecClass as String: kSecClassGenericPassword,
         kSecAttrService as String: "xyz.togido.remindful",
         kSecAttrAccount as String: key]
    }

    static func save(_ key: String, _ value: String) {
        delete(key)
        var q = query(key)
        q[kSecAttrAccessGroup as String] = AppGroup.id
        q[kSecValueData as String] = Data(value.utf8)
        // After first unlock: the widget may run while the phone is locked.
        q[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        SecItemAdd(q as CFDictionary, nil)
    }

    static func read(_ key: String) -> String? {
        if let v = copy(key, group: AppGroup.id) { return v }
        // Builds before the widget saved the token in the app's own group: move it to the shared one.
        guard let legacy = copy(key, group: nil) else { return nil }
        save(key, legacy)
        return legacy
    }

    /// Deletes the item in every access group this target can see.
    static func delete(_ key: String) { SecItemDelete(query(key) as CFDictionary) }

    private static func copy(_ key: String, group: String?) -> String? {
        var q = query(key)
        if let group { q[kSecAttrAccessGroup as String] = group }
        q[kSecReturnData as String] = true
        var out: AnyObject?
        guard SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess, let d = out as? Data else { return nil }
        return String(data: d, encoding: .utf8)
    }
}
