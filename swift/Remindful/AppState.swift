import SwiftUI
import UserNotifications
import WidgetKit

@MainActor
@Observable
final class AppState {
    static let shared = AppState()

    var user: User?
    var friends: [Friend] = []
    var inbox: [InboxItem] = []
    var error: String?
    var isLoading = true

    /// Favourites first, then the others.
    var accepted: [Friend] { friends.filter(\.isAccepted).sorted { $0.isFavorite && !$1.isFavorite } }
    var incoming: [Friend] { friends.filter { !$0.isAccepted && !$0.outgoing } }
    var outgoing: [Friend] { friends.filter { !$0.isAccepted && $0.outgoing } }

    /// Device token waiting for the user to be signed in.
    private var pendingDeviceToken: String?
    /// Last APNs token registered, so sign-out can tell the API to stop pushing to it.
    private var deviceToken: String?

    func start() async {
        defer { isLoading = false }
        guard await API.shared.token != nil else { return }
        do { user = try await API.shared.me(); await afterSignIn() }
        catch { await API.shared.setToken(nil) }
    }

    func signedIn(_ u: User) async {
        user = u
        await afterSignIn()
    }

    private func afterSignIn() async {
        await requestPushPermission()
        if let t = pendingDeviceToken { await register(deviceToken: t) }
        await refresh()
    }

    func refresh() async {
        guard user?.username != nil else { return }
        do {
            async let f = API.shared.friends()
            async let i = API.shared.inbox()
            (friends, inbox) = try await (f, i)
            syncWidget()
        } catch { self.error = error.localizedDescription }
    }

    // MARK: Favourites & widget

    func toggleFavorite(_ f: Friend) async {
        let on = !f.isFavorite
        if let i = friends.firstIndex(of: f) { friends[i].favorite = on; syncWidget() }
        await run { try await API.shared.setFavorite(f, on) }
    }

    func rename(_ f: Friend, to nickname: String?) async {
        let v = nickname?.trimmingCharacters(in: .whitespacesAndNewlines)
        let clean = (v?.isEmpty ?? true) ? nil : v
        if let i = friends.firstIndex(of: f) { friends[i].nickname = clean; syncWidget() }
        await run { try await API.shared.setNickname(f, clean) }
    }

    /// Hands the favourites to the widget, and reloads it only if they changed.
    private func syncWidget() {
        let favs = friends.filter { $0.isAccepted && $0.isFavorite }.map { FavoriteFriend(id: $0.id, name: $0.displayName) }
        let changed = favs != WidgetStore.favorites
        WidgetStore.save(favorites: favs)
        if changed { WidgetCenter.shared.reloadTimelines(ofKind: WidgetStore.kind) }
    }

    func run(_ work: () async throws -> Void) async {
        do { try await work(); await refresh() } catch { self.error = error.localizedDescription }
    }

    func signOut() async {
        if user != nil { await API.shared.signOut(deviceToken: deviceToken) } else { await API.shared.setToken(nil) }
        user = nil; friends = []; inbox = []
        WidgetStore.clear()
        WidgetCenter.shared.reloadTimelines(ofKind: WidgetStore.kind)
    }

    // MARK: Push

    func requestPushPermission() async {
        let granted = (try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge])) ?? false
        if granted { UIApplication.shared.registerForRemoteNotifications() }
    }

    func register(deviceToken: String) async {
        self.deviceToken = deviceToken
        guard user != nil else { pendingDeviceToken = deviceToken; return }
        // Debug builds from Xcode get sandbox tokens; TestFlight / App Store builds get production tokens.
        #if DEBUG
        let environment = "sandbox"
        #else
        let environment = "production"
        #endif
        do { try await API.shared.registerDevice(token: deviceToken, environment: environment); pendingDeviceToken = nil }
        catch { self.error = String(localized: "Notifications : \(error.localizedDescription)") }
    }
}
