import AppIntents
import SwiftUI
import WidgetKit

struct FavoritesEntry: TimelineEntry {
    let date: Date
    let signedIn: Bool
    let favorites: [FavoriteFriend]
    let statuses: [String: SendStatus]
}

struct FavoritesProvider: TimelineProvider {
    func placeholder(in context: Context) -> FavoritesEntry {
        FavoritesEntry(date: .now, signedIn: true, favorites: FavoriteFriend.samples, statuses: [:])
    }

    func getSnapshot(in context: Context, completion: @escaping (FavoritesEntry) -> Void) {
        if context.isPreview && WidgetStore.favorites.isEmpty { completion(placeholder(in: context)); return }
        completion(entry(at: .now))
    }

    func getTimeline(in context: Context, completion: @escaping (Timeline<FavoritesEntry>) -> Void) {
        nonisolated(unsafe) let completion = completion
        Task {
            await refreshFavoritesIfStale()
            let now = Date.now
            let first = entry(at: now)
            // One more entry when the next "Envoyé ✓" / "⏳" expires, so the widget goes back to normal on its own.
            var entries = [first]
            if let next = first.statuses.values.map(\.expiresAt).min() {
                entries.append(entry(at: next.addingTimeInterval(1)))
            }
            completion(Timeline(entries: entries, policy: .after(now.addingTimeInterval(60 * 60))))
        }
    }

    private func entry(at date: Date) -> FavoritesEntry {
        FavoritesEntry(date: date, signedIn: Keychain.read("session") != nil,
                       favorites: WidgetStore.favorites,
                       statuses: WidgetStore.statuses.filter { $0.value.expiresAt > date })
    }

    /// The app keeps the list up to date; the widget only asks the API when the app hasn't for a while.
    private func refreshFavoritesIfStale() async {
        guard Keychain.read("session") != nil else { return }
        if let at = WidgetStore.favoritesUpdatedAt, at > .now.addingTimeInterval(-30 * 60) { return }
        guard let friends = try? await API.shared.friends() else { return }
        WidgetStore.save(favorites: friends.filter { $0.isAccepted && $0.isFavorite }
            .map { FavoriteFriend(id: $0.id, name: $0.displayName) })
    }
}

struct FavoritesWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: WidgetStore.kind, provider: FavoritesProvider()) { entry in
            FavoritesWidgetView(entry: entry)
                .containerBackground(for: .widget) { Color(.systemBackground) }
        }
        .configurationDisplayName("Favoris")
        .description("Touche un ami pour lui dire que tu penses à lui, sans ouvrir l'app.")
        .supportedFamilies([.systemSmall, .systemMedium, .systemLarge])
    }
}

// MARK: - Views

struct FavoritesWidgetView: View {
    let entry: FavoritesEntry
    @Environment(\.widgetFamily) private var family

    private var capacity: Int {
        switch family {
        case .systemLarge: 8
        default: 4
        }
    }
    private var columns: Int { family == .systemSmall ? 2 : 4 }

    var body: some View {
        if !entry.signedIn {
            message("Connecte-toi dans Remindful", systemImage: "person.crop.circle")
        } else if entry.favorites.isEmpty {
            message("Ajoute des favoris ⭐ dans l'app", systemImage: "star")
        } else {
            VStack(alignment: .leading, spacing: family == .systemSmall ? 6 : 10) {
                if family != .systemSmall {
                    Label("Penser à…", systemImage: "bubble.left.and.text.bubble.right")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.secondary)
                }
                Grid(horizontalSpacing: 8, verticalSpacing: family == .systemSmall ? 6 : 12) {
                    ForEach(rows, id: \.self) { row in
                        GridRow {
                            ForEach(row) { f in FriendButton(friend: f, status: entry.statuses[f.id], compact: family == .systemSmall) }
                        }
                    }
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
    }

    private var rows: [[FavoriteFriend]] {
        let shown = Array(entry.favorites.prefix(capacity))
        return stride(from: 0, to: shown.count, by: columns).map { Array(shown[$0..<min($0 + columns, shown.count)]) }
    }

    private func message(_ text: String, systemImage: String) -> some View {
        VStack(spacing: 8) {
            Image(systemName: systemImage).font(.title2).widgetAccentable()
            Text(text).font(.caption).multilineTextAlignment(.center).foregroundStyle(.secondary)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

struct FriendButton: View {
    let friend: FavoriteFriend
    let status: SendStatus?
    let compact: Bool

    var body: some View {
        Button(intent: SendThoughtIntent(friendId: friend.id)) {
            VStack(spacing: 4) {
                ZStack {
                    Circle().fill(friend.color.gradient)
                        .widgetAccentable()
                    Group {
                        switch status?.kind {
                        case .sent: Image(systemName: "checkmark")
                        case .cooldown: Image(systemName: "hourglass")
                        case .failed: Image(systemName: "exclamationmark")
                        case nil: Text(friend.initial)
                        }
                    }
                    .font(.system(compact ? .title3 : .title2, design: .rounded).weight(.bold))
                    .foregroundStyle(.white)
                    .contentTransition(.symbolEffect(.replace))
                }
                .frame(width: compact ? 42 : 50, height: compact ? 42 : 50)
                Text(label).font(.caption2.weight(.medium)).lineLimit(1).minimumScaleFactor(0.8)
                    .foregroundStyle(status == nil ? .primary : .secondary)
            }
            .frame(maxWidth: .infinity)
        }
        .buttonStyle(.plain)
        .accessibilityLabel(Text("Penser à \(friend.name)"))
    }

    private var label: String {
        switch status?.kind {
        case .sent: "Envoyé"
        case .cooldown: "Patiente"
        case .failed: "Réessaie"
        case nil: friend.name
        }
    }
}

extension FavoriteFriend {
    var initial: String { name.first.map { String($0).uppercased() } ?? "?" }

    /// A stable colour per friend, so each one is easy to spot.
    var color: Color {
        let hue = Double(id.unicodeScalars.reduce(0) { ($0 &* 31 &+ Int($1.value)) & 0xFFFF } % 360) / 360
        return Color(hue: hue, saturation: 0.55, brightness: 0.85)
    }

    static let samples = [
        FavoriteFriend(id: "1", name: "Maman"), FavoriteFriend(id: "2", name: "Léa"),
        FavoriteFriend(id: "3", name: "Hugo"), FavoriteFriend(id: "4", name: "Sam"),
    ]
}

#Preview(as: .systemMedium) {
    FavoritesWidget()
} timeline: {
    FavoritesEntry(date: .now, signedIn: true, favorites: FavoriteFriend.samples, statuses: [:])
    FavoritesEntry(date: .now, signedIn: true, favorites: FavoriteFriend.samples,
                   statuses: ["2": SendStatus(kind: .sent, at: .now)])
}
