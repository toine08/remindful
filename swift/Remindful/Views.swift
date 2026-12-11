import AuthenticationServices
import CryptoKit
import SwiftUI

struct RootView: View {
    @Environment(AppState.self) private var state

    var body: some View {
        @Bindable var state = state
        Group {
            if state.isLoading { ProgressView() }
            else if state.user == nil { SignInView() }
            else if state.user?.username == nil { UsernameView() }
            else { HomeView() }
        }
        .alert("Oups", isPresented: .init(get: { state.error != nil }, set: { if !$0 { state.error = nil } })) {
            Button("OK") { state.error = nil }
        } message: { Text(state.error ?? "") }
    }
}

// MARK: - Sign in

struct SignInView: View {
    @Environment(AppState.self) private var state
    /// Fresh random value per attempt. Apple signs its SHA-256 into the identity token and the API
    /// checks it, so an intercepted token can't be replayed.
    @State private var rawNonce = ""

    var body: some View {
        VStack(spacing: 24) {
            Spacer()
            Text("💭").font(.system(size: 80))
            Text("Remindful").font(.largeTitle.bold())
            Text("Dis à tes proches que tu penses à eux,\nsans avoir besoin de trouver les mots.")
                .multilineTextAlignment(.center).foregroundStyle(.secondary)
            Spacer()
            SignInWithAppleButton(.continue) { req in
                rawNonce = Self.makeNonce()
                req.nonce = Self.sha256(rawNonce)
                req.requestedScopes = [.fullName]
            } onCompletion: { result in
                Task { await handle(result) }
            }
            .signInWithAppleButtonStyle(.black)
            .frame(height: 52)
            .clipShape(.capsule)
        }
        .padding(32)
    }

    private func handle(_ result: Result<ASAuthorization, Error>) async {
        switch result {
        case .failure(let e):
            if (e as? ASAuthorizationError)?.code != .canceled { state.error = e.localizedDescription }
        case .success(let auth):
            guard let cred = auth.credential as? ASAuthorizationAppleIDCredential,
                  let data = cred.identityToken, let jwt = String(data: data, encoding: .utf8) else { return }
            do {
                let user = try await API.shared.signInWithApple(
                    identityToken: jwt, nonce: rawNonce,
                    firstName: cred.fullName?.givenName, lastName: cred.fullName?.familyName)
                await state.signedIn(user)
            } catch { state.error = error.localizedDescription }
        }
    }

    /// 32 random bytes as hex. SystemRandomNumberGenerator is cryptographically secure on Apple platforms.
    private static func makeNonce() -> String {
        var rng = SystemRandomNumberGenerator()
        return (0..<32).map { _ in String(format: "%02x", UInt8.random(in: 0...255, using: &rng)) }.joined()
    }

    private static func sha256(_ s: String) -> String {
        SHA256.hash(data: Data(s.utf8)).map { String(format: "%02x", $0) }.joined()
    }
}

// MARK: - Username

struct UsernameView: View {
    @Environment(AppState.self) private var state
    @State private var username = ""

    private var valid: Bool { username.wholeMatch(of: /[a-z0-9_.]{3,24}/) != nil }

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            Text("Choisis ton pseudo").font(.largeTitle.bold())
            Text("C'est avec lui que tes amis te trouveront.").foregroundStyle(.secondary)
            TextField("pseudo", text: $username)
                .textInputAutocapitalization(.never).autocorrectionDisabled()
                .font(.title2).padding().background(.quaternary, in: .rect(cornerRadius: 16))
                .onChange(of: username) { _, v in username = v.lowercased() }
            Text("3 à 24 caractères : lettres, chiffres, point ou _").font(.footnote).foregroundStyle(.secondary)
            Spacer()
            Button {
                Task { await state.run { state.user = try await API.shared.setUsername(username) } }
            } label: { Text("Continuer").frame(maxWidth: .infinity).padding(.vertical, 8) }
            .buttonStyle(.glassProminent).disabled(!valid)
        }
        .padding(24)
    }
}

// MARK: - Home

struct HomeView: View {
    @Environment(AppState.self) private var state
    @State private var showAdd = false
    @State private var showInbox = false
    @State private var newFriend = ""
    @State private var sentTo: String?

    var body: some View {
        NavigationStack {
            List {
                if !state.incoming.isEmpty {
                    Section("Demandes reçues") {
                        ForEach(state.incoming) { f in
                            HStack {
                                Text(f.displayName)
                                Spacer()
                                Button("Refuser", role: .destructive) { Task { await state.run { try await API.shared.remove(f) } } }
                                    .buttonStyle(.borderless)
                                Button("Accepter") { Task { await state.run { try await API.shared.accept(f) } } }
                                    .buttonStyle(.glassProminent)
                            }
                        }
                    }
                }
                Section("Amis") {
                    if state.accepted.isEmpty {
                        ContentUnavailableView("Pas encore d'amis", systemImage: "person.2",
                                               description: Text("Ajoute quelqu'un avec son pseudo."))
                    }
                    ForEach(state.accepted) { f in
                        Button { think(of: f) } label: {
                            HStack {
                                Text(f.displayName).font(.title3)
                                Spacer()
                                Text(sentTo == f.id ? "Envoyé ✓" : "💭").font(.title2)
                            }
                            .contentShape(.rect)
                        }
                        .buttonStyle(.plain)
                        .swipeActions {
                            Button("Retirer", role: .destructive) { Task { await state.run { try await API.shared.remove(f) } } }
                        }
                    }
                }
                if !state.outgoing.isEmpty {
                    Section("En attente") {
                        ForEach(state.outgoing) { f in
                            Text(f.displayName).foregroundStyle(.secondary)
                                .swipeActions {
                                    Button("Annuler", role: .destructive) { Task { await state.run { try await API.shared.remove(f) } } }
                                }
                        }
                    }
                }
            }
            .navigationTitle("Remindful")
            .refreshable { await state.refresh() }
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Menu {
                        Text("@\(state.user?.username ?? "")")
                        Button("Se déconnecter") { Task { await state.signOut() } }
                        Button("Supprimer mon compte", role: .destructive) {
                            Task { await state.run { try await API.shared.deleteAccount() }; await state.signOut() }
                        }
                    } label: { Image(systemName: "person.crop.circle") }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button { showInbox = true } label: { Image(systemName: "tray") }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button { showAdd = true } label: { Image(systemName: "person.badge.plus") }
                }
            }
            .alert("Ajouter un ami", isPresented: $showAdd) {
                TextField("pseudo", text: $newFriend).textInputAutocapitalization(.never).autocorrectionDisabled()
                Button("Annuler", role: .cancel) { newFriend = "" }
                Button("Envoyer") {
                    let name = newFriend; newFriend = ""
                    Task { await state.run { try await API.shared.requestFriend(username: name) } }
                }
            }
            .sheet(isPresented: $showInbox) { InboxView() }
        }
    }

    private func think(of f: Friend) {
        Task {
            await state.run {
                try await API.shared.think(of: f)
                UINotificationFeedbackGenerator().notificationOccurred(.success)
                sentTo = f.id
            }
            try? await Task.sleep(for: .seconds(2))
            if sentTo == f.id { sentTo = nil }
        }
    }
}

struct InboxView: View {
    @Environment(AppState.self) private var state

    var body: some View {
        NavigationStack {
            List(state.inbox) { item in
                VStack(alignment: .leading, spacing: 4) {
                    Text(text(for: item))
                    Text(item.date, style: .relative).font(.caption).foregroundStyle(.secondary)
                }
            }
            .overlay { if state.inbox.isEmpty { ContentUnavailableView("Rien pour l'instant", systemImage: "tray") } }
            .navigationTitle("Reçus")
            .refreshable { await state.refresh() }
        }
    }

    private func text(for i: InboxItem) -> String {
        switch i.type {
        case "friend_request": "\(i.senderName) veut t'ajouter"
        case "friend_accepted": "\(i.senderName) a accepté ta demande"
        default: i.body.map { "\(i.senderName) : \($0)" } ?? "\(i.senderName) pense à toi 💭"
        }
    }
}
