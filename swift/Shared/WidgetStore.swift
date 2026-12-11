import Foundation

enum AppGroup {
    /// Shared by the app and the widget: Keychain access group and UserDefaults suite.
    static let id = "group.xyz.togido.remindfulapp"
    static var defaults: UserDefaults { UserDefaults(suiteName: id) ?? .standard }
}

/// A favourite friend as the widget shows it.
struct FavoriteFriend: Codable, Hashable, Identifiable, Sendable {
    let id: String
    let name: String
}

/// What happened the last time a thought was sent to someone from the widget.
struct SendStatus: Codable, Sendable {
    enum Kind: String, Codable, Sendable { case sent, cooldown, failed }
    let kind: Kind
    let at: Date

    /// How long the widget shows it. A thought can only be sent every 10 minutes per friend.
    var expiresAt: Date { at.addingTimeInterval(kind == .failed ? 60 : 10 * 60) }
}

/// Small cache in the App Group, written by the app and the widget.
enum WidgetStore {
    static let kind = "FavoritesWidget"
    private static let favoritesKey = "widget.favorites"
    private static let updatedKey = "widget.favoritesUpdatedAt"
    private static let statusKey = "widget.status"

    static var favorites: [FavoriteFriend] {
        guard let d = AppGroup.defaults.data(forKey: favoritesKey) else { return [] }
        return (try? JSONDecoder().decode([FavoriteFriend].self, from: d)) ?? []
    }
    static var favoritesUpdatedAt: Date? { AppGroup.defaults.object(forKey: updatedKey) as? Date }

    static func save(favorites: [FavoriteFriend]) {
        AppGroup.defaults.set(try? JSONEncoder().encode(favorites), forKey: favoritesKey)
        AppGroup.defaults.set(Date(), forKey: updatedKey)
    }

    /// Statuses that are still worth showing.
    static var statuses: [String: SendStatus] {
        guard let d = AppGroup.defaults.data(forKey: statusKey),
              let all = try? JSONDecoder().decode([String: SendStatus].self, from: d) else { return [:] }
        return all.filter { $0.value.expiresAt > Date() }
    }

    static func record(_ kind: SendStatus.Kind, for friendId: String) {
        var all = statuses
        all[friendId] = SendStatus(kind: kind, at: Date())
        AppGroup.defaults.set(try? JSONEncoder().encode(all), forKey: statusKey)
    }

    static func clear() {
        for k in [favoritesKey, updatedKey, statusKey] { AppGroup.defaults.removeObject(forKey: k) }
    }
}
