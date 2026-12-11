# Remindful iOS (SwiftUI)

First minimal version of the native app, to test the backend end to end:
Sign in with Apple, choose a username, add friends, tap a friend to send "je pense à toi", see received ones.

## Build

```sh
brew install xcodegen
cd swift && xcodegen          # generates Remindful.xcodeproj from project.yml
open Remindful.xcodeproj
```

The API URL is set in `project.yml` (`REMINDFUL_API_BASE_URL`). Run on a real iPhone
(push notifications don't work in the simulator).

- Run from Xcode (Debug) → token registered as **sandbox**.
- Archive → TestFlight (Release) → token registered as **production**.

In the Apple Developer portal, the App ID `xyz.togido.remindfulapp` needs the
**Push Notifications** and **Sign in with Apple** capabilities (Xcode's automatic signing usually adds them).

## Widget

`RemindfulWidget/` is a home-screen widget (small, medium, large) showing favourite friends:
a tap sends "je pense à toi" right away, without opening the app (interactive widget, App Intents).
Mark a friend as favourite in the app by swiping right on them (or long press).

App and widget share the App Group `group.xyz.togido.remindfulapp`: the session token lives in that
Keychain access group, and the favourites list in its UserDefaults (`Shared/WidgetStore.swift`).
Automatic signing registers the App Group and the widget's App ID (`xyz.togido.remindfulapp.widget`).
