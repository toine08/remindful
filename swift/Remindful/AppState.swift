import SwiftUI
import UserNotifications

@MainActor
@Observable
final class AppState {
    static let shared = AppState()

    var user: User?
    var friends: [Friend] = []
    var inbox: [InboxItem] = []
    var error: String?
    var isLoading = true

    var accepted: [Friend] { friends.filter(\.isAccepted) }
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
        } catch { self.error = error.localizedDescription }
    }

    func run(_ work: () async throws -> Void) async {
        do { try await work(); await refresh() } catch { self.error = error.localizedDescription }
    }

    func signOut() async {
        if user != nil { await API.shared.signOut(deviceToken: deviceToken) } else { await API.shared.setToken(nil) }
        user = nil; friends = []; inbox = []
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
        catch { self.error = "Notifications : \(error.localizedDescription)" }
    }
}
