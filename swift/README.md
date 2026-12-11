# Remindful iOS (SwiftUI)

First minimal version of the native app, to test the backend end to end:
Sign in with Apple, choose a username, add friends, tap a friend to send "je pense à toi", see received ones.

## Build

```sh
brew install xcodegen
cd swift && xcodegen          # generates Remindful.xcodeproj from project.yml
open Remindful.xcodeproj
```

Set `REMINDFUL_API_BASE_URL` in `project.yml` to the Worker URL, then run on a real iPhone
(push notifications don't work in the simulator).

- Run from Xcode (Debug) → token registered as **sandbox**.
- Archive → TestFlight (Release) → token registered as **production**.

In the Apple Developer portal, the App ID `xyz.togido.remindfulapp` needs the
**Push Notifications** and **Sign in with Apple** capabilities (Xcode's automatic signing usually adds them).
