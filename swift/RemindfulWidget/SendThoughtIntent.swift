import AppIntents
import WidgetKit

/// Runs in the widget when a favourite is tapped: sends the thought without opening the app.
struct SendThoughtIntent: AppIntent {
    static var title: LocalizedStringResource { "Penser à un ami" }
    static var description: IntentDescription { IntentDescription("Envoie « je pense à toi » à un ami favori.") }
    static var isDiscoverable: Bool { false }

    @Parameter(title: "Ami") var friendId: String

    init() {}
    init(friendId: String) { self.friendId = friendId }

    func perform() async throws -> some IntentResult {
        do {
            try await API.shared.think(ofId: friendId)
            WidgetStore.record(.sent, for: friendId)
        } catch APIError.http(429, "cooldown") {
            WidgetStore.record(.cooldown, for: friendId)
        } catch {
            WidgetStore.record(.failed, for: friendId)
        }
        // WidgetKit reloads the widget after this returns, so the new status shows right away.
        return .result()
    }
}
