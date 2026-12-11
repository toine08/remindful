import AuthenticationServices
import CryptoKit
import SwiftUI

struct RootView: View {
    @Environment(AppState.self) private var state

    var body: some View {
        @Bindable var state = state
        ZStack {
            HaloBackground()
            if state.isLoading { ProgressView().tint(Halo.text) }
            else if state.user == nil { SignInView() }
            else if state.user?.username == nil { UsernameView() }
            else { HomeView() }
        }
        .foregroundStyle(Halo.text)
        .tint(Halo.lilac)
        .preferredColorScheme(.dark)
        .alert("Oups", isPresented: .init(get: { state.error != nil }, set: { if !$0 { state.error = nil } })) {
            Button("OK") { state.error = nil }
        } message: { Text(state.error ?? "") }
    }
}

// MARK: - Shared bits

/// Light capsule on the dark background: the one main action of a screen.
struct HaloPrimaryButtonStyle: ButtonStyle {
    @Environment(\.isEnabled) private var isEnabled

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.halo(17, .semibold))
            .foregroundStyle(Halo.ink)
            .frame(maxWidth: .infinity, minHeight: 54)
            .background(Halo.text, in: .capsule)
            .opacity(isEnabled ? 1 : 0.4)
            .scaleEffect(configuration.isPressed ? 0.97 : 1)
            .animation(.spring(duration: 0.25), value: configuration.isPressed)
    }
}

/// Frosted capsule: secondary actions.
struct HaloGlassLabel: View {
    let title: LocalizedStringKey
    var systemImage: String?

    var body: some View {
        HStack(spacing: 8) {
            if let systemImage { Image(systemName: systemImage) }
            Text(title)
        }
        .font(.halo(17, .semibold))
        .foregroundStyle(Halo.text)
        .frame(maxWidth: .infinity, minHeight: 54)
        .contentShape(.capsule)
        .glassEffect(.regular.interactive(), in: .capsule)
    }
}

struct HaloField: ViewModifier {
    func body(content: Content) -> some View {
        content
            .padding(.horizontal, 18).padding(.vertical, 16)
            .glassEffect(.regular, in: .rect(cornerRadius: 20))
    }
}

struct SectionLabel: View {
    let title: LocalizedStringKey
    init(_ title: LocalizedStringKey) { self.title = title }
    var body: some View {
        Text(title)
            .textCase(.uppercase)
            .font(.halo(12, .semibold, relativeTo: .caption))
            .tracking(1.4)
            .foregroundStyle(Halo.secondary)
            .padding(.horizontal, 6).padding(.top, 10)
    }
}

// MARK: - Sign in

struct SignInView: View {
    @Environment(AppState.self) private var state
    /// Fresh random value per attempt. Apple signs its SHA-256 into the identity token and the API
    /// checks it, so an intercepted token can't be replayed.
    @State private var rawNonce = ""
    @State private var showEmail = false

    var body: some View {
        VStack(spacing: 0) {
            Spacer()
            ThoughtMark()
                .stroke(Halo.text, style: StrokeStyle(lineWidth: 2.2, lineCap: .round))
                .frame(width: 42, height: 42)
                .frame(width: 92, height: 92)
                .glassEffect(.regular, in: .rect(cornerRadius: 30))
            Text(verbatim: "remindful")
                .font(.halo(44, .heavy, relativeTo: .largeTitle))
                .tracking(-1.2)
                .padding(.top, 28)
            Text("Dis à tes proches que tu penses à eux.\nSans chercher les mots.")
                .font(.halo(17))
                .multilineTextAlignment(.center)
                .foregroundStyle(Halo.text.opacity(0.85))
                .padding(.top, 10)
            Spacer()
            Spacer()
            SignInWithAppleButton(.continue) { req in
                rawNonce = Self.makeNonce()
                req.nonce = Self.sha256(rawNonce)
                req.requestedScopes = [.fullName]
            } onCompletion: { result in
                Task { await handle(result) }
            }
            .signInWithAppleButtonStyle(.white)
            .frame(height: 54)
            .clipShape(.capsule)

            Button { showEmail = true } label: {
                HaloGlassLabel(title: "Continuer avec un e-mail")
            }
            .buttonStyle(.plain)
            .padding(.top, 12)
        }
        .padding(.horizontal, 28).padding(.bottom, 24)
        .sheet(isPresented: $showEmail) { EmailLoginView() }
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

// MARK: - E-mail code

struct EmailLoginView: View {
    @Environment(AppState.self) private var state
    @Environment(\.dismiss) private var dismiss
    @State private var email = ""
    @State private var code = ""
    @State private var codeSent = false
    @State private var busy = false
    @State private var errorText: String?
    @FocusState private var focused: Bool

    private var emailValid: Bool { email.wholeMatch(of: /[^@\s]+@[^@\s]+\.[^@\s]+/) != nil }

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            HStack {
                Text("Connexion par e-mail").font(.halo(26, .heavy, relativeTo: .title))
                Spacer()
                Button { dismiss() } label: {
                    Image(systemName: "xmark").font(.body.weight(.semibold)).frame(width: 44, height: 44)
                }
                .buttonStyle(.plain)
                .glassEffect(.regular.interactive(), in: .circle)
                .accessibilityLabel("Annuler")
            }
            if !codeSent {
                Text("On t'envoie un code à 6 chiffres.").font(.halo(16)).foregroundStyle(Halo.secondary)
                TextField("toi@exemple.com", text: $email)
                    .keyboardType(.emailAddress).textContentType(.emailAddress)
                    .textInputAutocapitalization(.never).autocorrectionDisabled()
                    .font(.halo(20))
                    .modifier(HaloField())
                    .focused($focused)
                Button("Recevoir un code") { Task { await sendCode() } }
                    .buttonStyle(HaloPrimaryButtonStyle())
                    .disabled(!emailValid || busy)
            } else {
                Text("Code envoyé à \(email). Il expire dans 10 minutes.").font(.halo(16)).foregroundStyle(Halo.secondary)
                TextField(text: $code, prompt: Text(verbatim: "123456")) { EmptyView() }
                    .keyboardType(.numberPad).textContentType(.oneTimeCode)
                    .font(.system(size: 34, weight: .semibold, design: .monospaced))
                    .multilineTextAlignment(.center)
                    .modifier(HaloField())
                    .focused($focused)
                    .onChange(of: code) { _, v in
                        code = String(v.filter(\.isNumber).prefix(6))
                        if code.count == 6 { Task { await verify() } }
                    }
                Button("Renvoyer un code") { Task { await sendCode() } }
                    .font(.halo(16, .semibold)).foregroundStyle(Halo.lilac)
                    .disabled(busy)
            }
            if let errorText { Text(errorText).font(.halo(15)).foregroundStyle(Halo.coralSoft) }
            Spacer()
        }
        .padding(24)
        .foregroundStyle(Halo.text)
        .presentationBackground { HaloBackground(intensity: 0.6, animated: false) }
        .preferredColorScheme(.dark)
        .onAppear { focused = true }
    }

    private func sendCode() async {
        busy = true; errorText = nil; defer { busy = false }
        do {
            try await API.shared.startEmailLogin(email: email.trimmingCharacters(in: .whitespaces).lowercased())
            code = ""; codeSent = true; focused = true
        } catch { errorText = error.localizedDescription }
    }

    private func verify() async {
        busy = true; errorText = nil; defer { busy = false }
        do {
            let user = try await API.shared.verifyEmailLogin(email: email.trimmingCharacters(in: .whitespaces).lowercased(), code: code)
            dismiss()
            await state.signedIn(user)
        } catch { code = ""; errorText = error.localizedDescription }
    }
}

// MARK: - Username

struct UsernameView: View {
    @Environment(AppState.self) private var state
    @State private var username = ""

    private var valid: Bool { username.wholeMatch(of: /[a-z0-9_.]{3,24}/) != nil }

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            Text("Choisis ton pseudo").font(.halo(36, .heavy, relativeTo: .largeTitle)).tracking(-0.8)
            Text("C'est avec lui que tes proches te trouveront.").font(.halo(17)).foregroundStyle(Halo.secondary)
            TextField("pseudo", text: $username)
                .textInputAutocapitalization(.never).autocorrectionDisabled()
                .font(.halo(22))
                .modifier(HaloField())
                .onChange(of: username) { _, v in username = v.lowercased() }
            Text("3 à 24 caractères : lettres, chiffres, point ou _").font(.halo(13)).foregroundStyle(Halo.secondary)
            Spacer()
            Button("Continuer") {
                Task { await state.run { state.user = try await API.shared.setUsername(username) } }
            }
            .buttonStyle(HaloPrimaryButtonStyle())
            .disabled(!valid)
        }
        .padding(24)
    }
}

// MARK: - Home

struct HomeView: View {
    @Environment(AppState.self) private var state
    @State private var showAdd = false
    @State private var showInbox = false
    @State private var renaming: Friend?
    @State private var sentTo: String?
    @State private var sendCount = 0

    private var favorites: [Friend] { state.accepted.filter(\.isFavorite) }
    private var others: [Friend] { state.accepted.filter { !$0.isFavorite } }

    /// The most recent thought received in the last day, shown at the top.
    private var latestThought: InboxItem? {
        state.inbox.filter(\.isThought).filter { $0.date > .now.addingTimeInterval(-24 * 3600) }.max { $0.date < $1.date }
    }

    /// When each friend last thought of me.
    private var lastReceived: [String: Date] {
        state.inbox.filter(\.isThought).reduce(into: [:]) { m, i in m[i.senderId] = max(m[i.senderId] ?? .distantPast, i.date) }
    }

    var body: some View {
        ZStack(alignment: .bottom) {
            ScrollView {
                GlassEffectContainer(spacing: 12) {
                    VStack(alignment: .leading, spacing: 10) {
                        header
                        if let t = latestThought { receivedCard(t) }
                        if !state.incoming.isEmpty {
                            SectionLabel("Demandes reçues")
                            ForEach(state.incoming) { requestRow($0) }
                        }
                        if state.accepted.isEmpty {
                            emptyState
                        } else {
                            if !favorites.isEmpty {
                                SectionLabel("Favoris")
                                ForEach(favorites) { friendRow($0) }
                            }
                            if !others.isEmpty {
                                if favorites.isEmpty { SectionLabel("Tes proches") } else { SectionLabel("Les autres") }
                                ForEach(others) { friendRow($0) }
                            }
                            if favorites.isEmpty {
                                Text("Appuie longuement sur un proche pour le renommer, ou l'ajouter aux favoris et lui envoyer une pensée depuis le widget.")
                                    .font(.halo(13)).foregroundStyle(Halo.secondary).padding(.horizontal, 6)
                            }
                        }
                        if !state.outgoing.isEmpty {
                            SectionLabel("En attente")
                            ForEach(state.outgoing) { pendingRow($0) }
                        }
                    }
                    .padding(.horizontal, 16)
                    .padding(.bottom, 110)
                }
            }
            .scrollIndicators(.hidden)
            .refreshable { await state.refresh() }

            Button { showAdd = true } label: {
                Label("Ajouter un proche", systemImage: "plus")
                    .font(.halo(16, .semibold))
                    .padding(.horizontal, 24).frame(height: 52)
                    .contentShape(.capsule)
            }
            .buttonStyle(.plain)
            .glassEffect(.regular.interactive(), in: .capsule)
            .padding(.bottom, 8)
        }
        .sensoryFeedback(.success, trigger: sendCount)
        .sheet(isPresented: $showAdd) { AddFriendView() }
        .sheet(isPresented: $showInbox) { InboxView() }
        .sheet(item: $renaming) { RenameFriendView(friend: $0) }
    }

    private var header: some View {
        HStack(spacing: 10) {
            Text("Tes proches").font(.halo(34, .heavy, relativeTo: .largeTitle)).tracking(-0.8)
            Spacer()
            Button { showInbox = true } label: {
                Image(systemName: "tray").font(.body.weight(.semibold)).frame(width: 44, height: 44)
            }
            .buttonStyle(.plain)
            .glassEffect(.regular.interactive(), in: .circle)
            .accessibilityLabel("Reçus")
            Menu {
                Text(verbatim: "@\(state.user?.username ?? "")")
                Button("Se déconnecter") { Task { await state.signOut() } }
                Button("Supprimer mon compte", role: .destructive) {
                    Task { await state.run { try await API.shared.deleteAccount() }; await state.signOut() }
                }
            } label: {
                Text(Halo.initials(state.user?.displayName ?? "?").prefix(1))
                    .font(.halo(16, .semibold)).frame(width: 44, height: 44)
            }
            .glassEffect(.regular.interactive(), in: .circle)
            .accessibilityLabel("Mon compte")
        }
        .padding(.horizontal, 6).padding(.top, 8).padding(.bottom, 4)
    }

    private func receivedCard(_ t: InboxItem) -> some View {
        let friend = state.accepted.first { $0.id == t.senderId }
        return HStack(spacing: 12) {
            Circle().fill(Halo.color(for: t.senderId))
                .frame(width: 40, height: 40)
                .shadow(color: Halo.color(for: t.senderId), radius: 14)
            VStack(alignment: .leading, spacing: 2) {
                Text("\(t.senderName) pense à toi").font(.halo(16, .semibold))
                Text(t.date, format: .relative(presentation: .named)).font(.halo(13)).foregroundStyle(Halo.secondary)
            }
            Spacer(minLength: 4)
            if let friend {
                Button { think(of: friend) } label: {
                    (sentTo == friend.id ? Text("Envoyé") : Text("Moi aussi"))
                        .font(.halo(14, .semibold)).foregroundStyle(Halo.ink)
                        .padding(.horizontal, 14).frame(height: 38)
                        .background(Halo.text, in: .capsule)
                }
                .buttonStyle(.plain)
            }
        }
        .padding(14)
        .glassEffect(.regular.interactive(), in: .rect(cornerRadius: 26))
        .contentShape(.rect)
        .onTapGesture { showInbox = true }
    }

    private func friendRow(_ f: Friend) -> some View {
        let sent = sentTo == f.id
        return Button { think(of: f) } label: {
            HStack(spacing: 12) {
                HaloAvatar(id: f.id, name: f.displayName)
                VStack(alignment: .leading, spacing: 2) {
                    Text(f.displayName).font(.halo(17, .semibold))
                    subtitle(for: f, sent: sent).font(.halo(13)).foregroundStyle(sent ? Halo.coralSoft : Halo.secondary)
                }
                Spacer(minLength: 4)
                ZStack {
                    if sent {
                        Image(systemName: "checkmark").font(.system(size: 17, weight: .bold)).foregroundStyle(Halo.ink)
                            .transition(.scale.combined(with: .opacity))
                    } else {
                        ThoughtMark().stroke(Halo.text, style: StrokeStyle(lineWidth: 2, lineCap: .round))
                            .frame(width: 20, height: 20)
                            .transition(.scale.combined(with: .opacity))
                    }
                }
                .frame(width: 44, height: 44)
                .background(sent ? Halo.coral : Halo.lilac.opacity(0.3), in: .circle)
            }
            .padding(10).padding(.leading, 2)
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .glassEffect(.regular.interactive(), in: .rect(cornerRadius: 24))
        .overlay { if sent { RoundedRectangle(cornerRadius: 24).strokeBorder(Halo.coral.opacity(0.6)) } }
        .animation(.spring(duration: 0.35), value: sent)
        .accessibilityLabel(sent ? Text("Pensée envoyée à \(f.displayName)") : Text("Penser à \(f.displayName)"))
        .contextMenu {
            Button { Task { await state.toggleFavorite(f) } } label: {
                if f.isFavorite { Label("Retirer des favoris", systemImage: "star.slash") }
                else { Label("Ajouter aux favoris", systemImage: "star") }
            }
            Button("Renommer", systemImage: "pencil") { renaming = f }
            Button("Retirer de mes proches", systemImage: "person.badge.minus", role: .destructive) {
                Task { await state.run { try await API.shared.remove(f) } }
            }
        }
    }

    private func subtitle(for f: Friend, sent: Bool) -> Text {
        if sent { return Text("Pensée envoyée") }
        if let d = lastReceived[f.id] { return Text("A pensé à toi \(d, format: .relative(presentation: .named))") }
        if f.nickname != nil { return Text(verbatim: "\(f.realName) · @\(f.username ?? "")") }
        return Text(verbatim: "@\(f.username ?? "")")
    }

    private func requestRow(_ f: Friend) -> some View {
        HStack(spacing: 12) {
            HaloAvatar(id: f.id, name: f.displayName)
            VStack(alignment: .leading, spacing: 2) {
                Text(f.displayName).font(.halo(17, .semibold))
                Text("veut t'ajouter").font(.halo(13)).foregroundStyle(Halo.secondary)
            }
            Spacer(minLength: 4)
            Button { Task { await state.run { try await API.shared.remove(f) } } } label: {
                Image(systemName: "xmark").font(.body.weight(.semibold)).frame(width: 40, height: 40)
            }
            .buttonStyle(.plain)
            .glassEffect(.regular.interactive(), in: .circle)
            .accessibilityLabel("Refuser")
            Button { Task { await state.run { try await API.shared.accept(f) } } } label: {
                Text("Accepter").font(.halo(14, .semibold)).foregroundStyle(Halo.ink)
                    .padding(.horizontal, 14).frame(height: 40)
                    .background(Halo.text, in: .capsule)
            }
            .buttonStyle(.plain)
        }
        .padding(10).padding(.leading, 2)
        .glassEffect(.regular, in: .rect(cornerRadius: 24))
    }

    private func pendingRow(_ f: Friend) -> some View {
        HStack(spacing: 12) {
            HaloAvatar(id: f.id, name: f.displayName).opacity(0.5)
            VStack(alignment: .leading, spacing: 2) {
                Text(f.displayName).font(.halo(17, .semibold)).foregroundStyle(Halo.secondary)
                Text("Demande envoyée").font(.halo(13)).foregroundStyle(Halo.secondary)
            }
            Spacer()
        }
        .padding(10).padding(.leading, 2)
        .glassEffect(.regular, in: .rect(cornerRadius: 24))
        .contextMenu {
            Button("Annuler la demande", systemImage: "xmark", role: .destructive) {
                Task { await state.run { try await API.shared.remove(f) } }
            }
        }
    }

    private var emptyState: some View {
        VStack(spacing: 10) {
            ThoughtMark().stroke(Halo.text, style: StrokeStyle(lineWidth: 2, lineCap: .round)).frame(width: 34, height: 34)
            Text("Pas encore de proches").font(.halo(18, .semibold))
            Text("Ajoute quelqu'un avec son pseudo.").font(.halo(15)).foregroundStyle(Halo.secondary)
        }
        .frame(maxWidth: .infinity).padding(.vertical, 32)
        .glassEffect(.regular, in: .rect(cornerRadius: 26))
        .padding(.top, 8)
    }

    private func think(of f: Friend) {
        Task {
            await state.run {
                try await API.shared.think(of: f)
                sentTo = f.id
                sendCount += 1
            }
            try? await Task.sleep(for: .seconds(2))
            if sentTo == f.id { sentTo = nil }
        }
    }
}

// MARK: - Add friend

struct AddFriendView: View {
    @Environment(AppState.self) private var state
    @Environment(\.dismiss) private var dismiss
    @State private var username = ""
    @FocusState private var focused: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            Text("Ajouter un proche").font(.halo(26, .heavy, relativeTo: .title))
            TextField("pseudo", text: $username)
                .textInputAutocapitalization(.never).autocorrectionDisabled()
                .font(.halo(20))
                .modifier(HaloField())
                .focused($focused)
                .onSubmit(send)
            Button("Envoyer la demande", action: send)
                .buttonStyle(HaloPrimaryButtonStyle())
                .disabled(username.trimmingCharacters(in: .whitespaces).isEmpty)
            Spacer(minLength: 0)
        }
        .padding(24)
        .foregroundStyle(Halo.text)
        .presentationDetents([.height(260)])
        .presentationBackground { HaloBackground(intensity: 0.5, animated: false) }
        .preferredColorScheme(.dark)
        .onAppear { focused = true }
    }

    private func send() {
        let name = username.trimmingCharacters(in: .whitespaces).lowercased()
        guard !name.isEmpty else { return }
        dismiss()
        Task { await state.run { try await API.shared.requestFriend(username: name) } }
    }
}

// MARK: - Rename friend

struct RenameFriendView: View {
    @Environment(AppState.self) private var state
    @Environment(\.dismiss) private var dismiss
    let friend: Friend
    @State private var name = ""
    @FocusState private var focused: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            HStack(spacing: 12) {
                HaloAvatar(id: friend.id, name: name.isEmpty ? friend.realName : name)
                VStack(alignment: .leading, spacing: 2) {
                    Text("Renommer").font(.halo(26, .heavy, relativeTo: .title))
                    Text(verbatim: "\(friend.realName) · @\(friend.username ?? "")").font(.halo(13)).foregroundStyle(Halo.secondary)
                }
            }
            TextField(friend.realName, text: $name)
                .font(.halo(20))
                .modifier(HaloField())
                .focused($focused)
                .onChange(of: name) { _, v in if v.count > 40 { name = String(v.prefix(40)) } }
                .onSubmit(save)
            Text("Toi seul vois ce nom, dans l'app, le widget et les notifications.")
                .font(.halo(13)).foregroundStyle(Halo.secondary)
            Button("Enregistrer", action: save).buttonStyle(HaloPrimaryButtonStyle())
            if friend.nickname != nil {
                Button("Revenir à « \(friend.realName) »") { name = ""; save() }
                    .font(.halo(15, .semibold)).foregroundStyle(Halo.lilac)
                    .frame(maxWidth: .infinity)
            }
            Spacer(minLength: 0)
        }
        .padding(24)
        .foregroundStyle(Halo.text)
        .presentationDetents([.height(friend.nickname != nil ? 380 : 340)])
        .presentationBackground { HaloBackground(intensity: 0.5, animated: false) }
        .preferredColorScheme(.dark)
        .onAppear { name = friend.nickname ?? ""; focused = true }
    }

    private func save() {
        let f = friend, n = name
        dismiss()
        Task { await state.rename(f, to: n) }
    }
}

// MARK: - Inbox

struct InboxView: View {
    @Environment(AppState.self) private var state

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 10) {
                Text("Reçus").font(.halo(34, .heavy, relativeTo: .largeTitle)).tracking(-0.8)
                    .padding(.horizontal, 6).padding(.top, 24).padding(.bottom, 6)
                if state.inbox.isEmpty {
                    Text("Rien pour l'instant.").font(.halo(16)).foregroundStyle(Halo.secondary).padding(.horizontal, 6)
                }
                ForEach(state.inbox) { item in
                    HStack(spacing: 12) {
                        HaloAvatar(id: item.senderId, name: item.senderName, size: 40)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(text(for: item)).font(.halo(16, .semibold))
                            Text(item.date, format: .relative(presentation: .named)).font(.halo(13)).foregroundStyle(Halo.secondary)
                        }
                        Spacer(minLength: 0)
                    }
                    .padding(12)
                    .glassEffect(.regular, in: .rect(cornerRadius: 22))
                }
            }
            .padding(.horizontal, 16).padding(.bottom, 24)
        }
        .refreshable { await state.refresh() }
        .foregroundStyle(Halo.text)
        .presentationBackground { HaloBackground(intensity: 0.6, animated: false) }
        .preferredColorScheme(.dark)
    }

    private func text(for i: InboxItem) -> String {
        switch i.type {
        case "friend_request": String(localized: "\(i.senderName) veut t'ajouter")
        case "friend_accepted": String(localized: "\(i.senderName) a accepté ta demande")
        default: i.body.map { String(localized: "\(i.senderName) : \($0)") } ?? String(localized: "\(i.senderName) pense à toi")
        }
    }
}

extension InboxItem {
    var isThought: Bool { type == "thought" }
}
