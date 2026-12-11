import SwiftUI

/// "Halo" look: a dark, warm night where each thought glows behind frosted glass.
enum Halo {
    static let ink = Color(red: 0.047, green: 0.043, blue: 0.071)        // #0C0B12
    static let inkRaised = Color(red: 0.082, green: 0.078, blue: 0.110)  // #15141C
    static let lilac = Color(red: 0.706, green: 0.612, blue: 1.0)        // #B49CFF
    static let coral = Color(red: 1.0, green: 0.541, blue: 0.420)        // #FF8A6B
    static let text = Color(red: 0.961, green: 0.953, blue: 1.0)         // #F5F3FF
    static let secondary = Color(red: 0.663, green: 0.651, blue: 0.745)  // #A9A6BE
    static let coralSoft = Color(red: 1.0, green: 0.71, blue: 0.624)     // #FFB59F

    /// Friend colours, picked from the id so a friend keeps theirs everywhere (app and widget).
    static let palette: [Color] = [
        lilac, coral,
        Color(red: 0.62, green: 0.90, blue: 0.78),  // mint   #9EE6C8
        Color(red: 1.0, green: 0.85, blue: 0.54),   // butter #FFD98A
        Color(red: 0.56, green: 0.77, blue: 1.0),   // sky    #8EC5FF
        Color(red: 1.0, green: 0.66, blue: 0.82),   // pink   #FFA8D2
    ]

    static func color(for id: String) -> Color {
        palette[id.unicodeScalars.reduce(0) { ($0 &* 31 &+ Int($1.value)) & 0xFFFF } % palette.count]
    }

    static func initials(_ name: String) -> String {
        String(name.prefix(2)).uppercased()
    }
}

extension Font {
    /// Bricolage Grotesque, bundled in Shared/Fonts (SIL OFL). Scales with Dynamic Type.
    static func halo(_ size: CGFloat, _ weight: HaloWeight = .regular, relativeTo style: Font.TextStyle = .body) -> Font {
        .custom(weight.postScriptName, size: size, relativeTo: style)
    }
}

enum HaloWeight {
    case regular, semibold, heavy
    var postScriptName: String {
        switch self {
        case .regular: "BricolageGrotesque-Regular"
        case .semibold: "BricolageGrotesque-SemiBold"
        case .heavy: "BricolageGrotesque-ExtraBold"
        }
    }
}

/// Soft glowing orbs on the night background. Glass placed on top picks up their colour.
struct HaloBackground: View {
    var intensity: Double = 1
    var animated = true
    @State private var drift = false

    var body: some View {
        GeometryReader { geo in
            let w = geo.size.width
            ZStack {
                Halo.ink
                Circle().fill(Halo.lilac)
                    .frame(width: w * 0.8)
                    .offset(x: drift ? -w * 0.22 : -w * 0.12, y: drift ? -geo.size.height * 0.20 : -geo.size.height * 0.14)
                    .opacity(0.55 * intensity)
                Circle().fill(Halo.coral)
                    .frame(width: w * 0.55)
                    .offset(x: drift ? w * 0.26 : w * 0.18, y: drift ? -geo.size.height * 0.08 : -geo.size.height * 0.16)
                    .opacity(0.55 * intensity)
            }
            .blur(radius: 70)
            .frame(width: geo.size.width, height: geo.size.height)
        }
        .background(Halo.ink)
        .ignoresSafeArea()
        .onAppear {
            guard animated else { return }
            withAnimation(.easeInOut(duration: 9).repeatForever(autoreverses: true)) { drift = true }
        }
    }
}

/// A friend's round avatar with their initials.
struct HaloAvatar: View {
    let id: String
    let name: String
    var size: CGFloat = 44

    var body: some View {
        Text(Halo.initials(name))
            .font(.halo(size * 0.34, .semibold))
            .foregroundStyle(Halo.ink)
            .frame(width: size, height: size)
            .background(Halo.color(for: id), in: .circle)
            .accessibilityHidden(true)
    }
}

/// The app's thought-bubble mark.
struct ThoughtMark: Shape {
    func path(in r: CGRect) -> Path {
        var p = Path()
        let s = min(r.width, r.height) / 24
        func pt(_ x: CGFloat, _ y: CGFloat) -> CGPoint { CGPoint(x: r.minX + x * s, y: r.minY + y * s) }
        p.addRoundedRect(in: CGRect(origin: pt(3.5, 4), size: CGSize(width: 17 * s, height: 12 * s)), cornerSize: CGSize(width: 6 * s, height: 6 * s))
        p.addEllipse(in: CGRect(origin: pt(4.3, 18.2), size: CGSize(width: 2.6 * s, height: 2.6 * s)))
        p.addEllipse(in: CGRect(origin: pt(2.2, 21.3), size: CGSize(width: 1.5 * s, height: 1.5 * s)))
        return p
    }
}
