import Foundation

struct User: Codable, Equatable, Sendable {
    let id: String
    var username: String?
    var firstName: String?
    var lastName: String?

    var displayName: String { firstName ?? username ?? "?" }
}

struct Friend: Codable, Identifiable, Hashable, Sendable {
    let friendshipId: String
    let state: String          // "pending" | "accepted"
    let outgoing: Bool         // true if I sent the request
    let id: String
    let username: String?
    let firstName: String?
    let lastName: String?
    var favorite: Bool?
    /// My private name for this friend, if I gave one.
    var nickname: String?

    var displayName: String { nickname ?? firstName ?? username ?? "?" }
    /// Their own name, ignoring my nickname.
    var realName: String { firstName ?? username ?? "?" }
    var isAccepted: Bool { state == "accepted" }
    var isFavorite: Bool { favorite == true }
}

struct InboxItem: Codable, Identifiable, Sendable {
    let id: String
    let type: String
    let body: String?
    let sentAt: Double
    let senderId: String
    let senderUsername: String?
    let senderFirstName: String?
    let senderNickname: String?

    var senderName: String { senderNickname ?? senderFirstName ?? senderUsername ?? "?" }
    var date: Date { Date(timeIntervalSince1970: sentAt / 1000) }
}

enum APIError: LocalizedError {
    case http(Int, String)
    var errorDescription: String? {
        switch self {
        case .http(403, "not_friends"): String(localized: "Vous n'êtes pas encore amis.")
        case .http(429, "cooldown"): String(localized: "Tu viens déjà d'y penser, réessaie dans quelques minutes 🙂")
        case .http(429, _): String(localized: "Doucement 🙂 Réessaie dans une minute.")
        case .http(401, "invalid_code"): String(localized: "Code incorrect ou expiré.")
        case .http(503, "email_unavailable"), .http(502, "email_failed"): String(localized: "Impossible d'envoyer l'e-mail pour le moment.")
        case .http(404, _): String(localized: "Introuvable.")
        case .http(409, _): String(localized: "Ça existe déjà (pseudo pris ou demande déjà envoyée).")
        case .http(_, let msg): String(localized: "Erreur : \(msg)")
        }
    }
}

/// Talks to the Remindful Worker. Base URL comes from Info.plist (RemindfulAPIBaseURL).
actor API {
    static let shared = API()

    private let base = URL(string: Bundle.main.object(forInfoDictionaryKey: "RemindfulAPIBaseURL") as! String)!
    /// Read from the shared Keychain on each call: the app and the widget can sign in or out independently.
    var token: String? { Keychain.read("session") }

    private let decoder: JSONDecoder = {
        let d = JSONDecoder(); d.keyDecodingStrategy = .convertFromSnakeCase; return d
    }()

    func setToken(_ t: String?) {
        if let t { Keychain.save("session", t) } else { Keychain.delete("session") }
    }

    private func send<T: Decodable>(_ method: String, _ path: String, body: [String: Any]? = nil) async throws -> T {
        var req = URLRequest(url: base.appending(path: path))
        req.httpMethod = method
        req.timeoutInterval = 20
        req.setValue("application/json", forHTTPHeaderField: "content-type")
        // The language the app is shown in ("fr" or "en"), so server texts such as the login e-mail match it.
        req.setValue(Bundle.main.preferredLocalizations.first ?? "fr", forHTTPHeaderField: "accept-language")
        if let token = token { req.setValue("Bearer \(token)", forHTTPHeaderField: "authorization") }
        if let body { req.httpBody = try JSONSerialization.data(withJSONObject: body) }
        let (data, res) = try await URLSession.shared.data(for: req)
        let status = (res as? HTTPURLResponse)?.statusCode ?? 0
        guard (200..<300).contains(status) else {
            let msg = (try? JSONSerialization.jsonObject(with: data) as? [String: Any])?["error"] as? String
            throw APIError.http(status, msg ?? "HTTP \(status)")
        }
        if T.self == Empty.self { return Empty() as! T }
        return try decoder.decode(T.self, from: data)
    }
    struct Empty: Decodable {}

    // Auth
    struct AuthResponse: Decodable { let token: String; let user: User }
    func signInWithApple(identityToken: String, nonce: String, firstName: String?, lastName: String?) async throws -> User {
        var body: [String: Any] = ["identityToken": identityToken, "nonce": nonce]
        if let firstName { body["firstName"] = firstName }
        if let lastName { body["lastName"] = lastName }
        let r: AuthResponse = try await send("POST", "auth/apple", body: body)
        setToken(r.token)
        return r.user
    }
    /// Asks the API to e-mail a 6-digit code. Succeeds whether or not an account exists.
    func startEmailLogin(email: String) async throws {
        let _: Empty = try await send("POST", "auth/email/start", body: ["email": email])
    }
    func verifyEmailLogin(email: String, code: String) async throws -> User {
        let r: AuthResponse = try await send("POST", "auth/email/verify", body: ["email": email, "code": code])
        setToken(r.token)
        return r.user
    }
    func me() async throws -> User { try await send("GET", "me") }
    func setUsername(_ u: String) async throws -> User { try await send("PATCH", "me", body: ["username": u]) }
    func deleteAccount() async throws { let _: Empty = try await send("DELETE", "me"); setToken(nil) }
    /// Revokes this device's session on the server and stops pushes to it.
    func signOut(deviceToken: String?) async {
        var body: [String: Any] = [:]
        if let deviceToken { body["deviceToken"] = deviceToken }
        let _: Empty? = try? await send("POST", "auth/logout", body: body)
        setToken(nil)
    }

    // Push
    func registerDevice(token: String, environment: String) async throws {
        let _: Empty = try await send("PUT", "devices", body: ["token": token, "environment": environment])
    }

    // Friends
    func friends() async throws -> [Friend] { try await send("GET", "friends") }
    func requestFriend(username: String) async throws {
        struct R: Decodable { let id: String }
        let _: R = try await send("POST", "friends", body: ["username": username])
    }
    func accept(_ f: Friend) async throws { let _: Empty = try await send("POST", "friends/\(f.friendshipId)/accept") }
    func remove(_ f: Friend) async throws { let _: Empty = try await send("DELETE", "friends/\(f.friendshipId)") }
    func setFavorite(_ f: Friend, _ on: Bool) async throws {
        let _: Empty = try await send("PUT", "friends/\(f.friendshipId)/favorite", body: ["favorite": on])
    }
    /// Sets my private nickname for a friend; nil or "" goes back to their own name.
    func setNickname(_ f: Friend, _ nickname: String?) async throws {
        let _: Empty = try await send("PUT", "friends/\(f.friendshipId)/nickname", body: ["nickname": nickname.map { $0 as Any } ?? NSNull()])
    }

    // Thoughts
    func think(of f: Friend, message: String? = nil) async throws { try await think(ofId: f.id, message: message) }
    func think(ofId id: String, message: String? = nil) async throws {
        struct R: Decodable { let id: String }
        var body: [String: Any] = ["to": id]
        if let message, !message.isEmpty { body["message"] = message }
        let _: R = try await send("POST", "thoughts", body: body)
    }
    func inbox() async throws -> [InboxItem] { try await send("GET", "notifications") }
}
