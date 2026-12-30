# Hostnotes for Android

Native Android wrapper for [Hostnotes](https://github.com/Percique/hostnotes) — self-hosted Markdown notes that stay plain files.

Plain Java with zero Gradle or third-party dependencies (`minSdk 31`, `targetSdk 35`, package `io.github.percique.hostnotes`).

## Features

- **Server setup & security**: Connect to any self-hosted Hostnotes server (`GET /api/state` check). HTTPS is required for public hosts; plain HTTP is allowed only for `localhost`, loopback, private/link-local/CGNAT (`100.64.0.0/10`) IPs, single-label LAN names, `.local`, `.lan`, `.home.arpa`, and `.ts.net` after explicit confirmation. Certificate errors are never ignored; user-installed CA certificates are trusted via Android network security config.
- **Offline-capable WebView shell**: Single-origin WebView with service worker support (`LOAD_DEFAULT`), native `window.Native` bridge (`version`, `ready`, `theme`, `haptic`, `share`, `refreshWidget`, `addWidget`, `changeServer`), system bars insets, file chooser with camera capture, and downloads through `DownloadManager`.
- **Quick note & sharing**: Translucent bottom sheet floating over the current app with optional folder selection (remembering the last folder, offline suggestions from cached `/api/folders`, client-side path sanitization). Supports Share (`text/plain`, single and multiple `image/*`), text selection (`Save to Hostnotes`), Quick Settings tile, widget `+` button, and launcher shortcuts. Shared text and photos arriving before setup are preserved until you connect to a server.
- **Origin-bound sync queue**: Captures are saved durably to private storage first and uploaded by `JobScheduler` with exponential backoff. Queued notes are bound to the server origin they were created for and are never sent to another server after switching servers; notes waiting for another server stay safe on disk and are reported.
- **Home screen widget**: Resizable 4×2 widget (light and dark theme) showing up to 8 recent notes with title, relative date, and folder next to the date, plus Search and Quick note buttons and quiet offline caching.
- **Quick Settings tile & launcher shortcuts**: Quick Settings tile ("Quick note") and static shortcuts ("New note", "Quick note", "Search").

## Connect

1. Install the APK on Android 12 or newer.
2. On first launch, enter your server address (for example `notes.example.com` — `https://` is added automatically, paths and trailing slashes are stripped) and tap **Connect**.
3. Sign in with your Hostnotes username and password.
4. To switch servers later, use **Change server** on the sign-in screen, in the account sheet, or on the native offline screen. Switching clears cookies, WebView storage, widget cache, and folder cache for the previous server while keeping any unsent queued notes bound to their original server.

## Build from source

Requirements:
- JDK 17+ (`javac`, `keytool`)
- Android SDK Build-Tools 35 (`aapt2`, `d8`, `zipalign`, `apksigner`) and `platforms;android-35`
- `zip`

```bash
# Release APK (out/hostnotes.apk)
./build.sh

# Debuggable APK with WebView DevTools enabled (out/hostnotes-debug.apk)
./build.sh --debug

# Optional: prefill the Connect screen field during development
SITE=http://localhost:4321 ./build.sh --debug
```

### Signing

`build.sh` chooses the signing key in this order:
1. `HOSTNOTES_KEYSTORE` and `HOSTNOTES_KEYSTORE_PASSWORD` environment variables (optional `HOSTNOTES_KEY_ALIAS`, auto-detected otherwise).
2. `./sign.jks` with macOS keychain item `notes-app-sign`, if both exist.
3. Fallback: generates a local debug keystore at `out/debug.keystore` and prints a note.

### Install via ADB

```bash
adb install -r out/hostnotes.apk
```

## Permissions

- `INTERNET` and `ACCESS_NETWORK_STATE`: connect to your Hostnotes server and detect network availability for background sync.
- `POST_NOTIFICATIONS`: requested at runtime on Android 13+ only when there are queued notes that need a sign-in or error notification.
- **No `CAMERA` permission**: camera capture from `<input type="file">` uses Android's `ACTION_IMAGE_CAPTURE` intent with a non-exported internal `ContentProvider`.

## Limits

- Up to 10 images per quick note, maximum 50 MB per image.
- Note text maximum: 200,000 characters.
- Folder nesting maximum: 8 levels (paths are sanitized on the client to match server rules).
- Plain HTTP connections cannot register service workers in Android WebView, so offline reading requires HTTPS (or `http://localhost` via `adb reverse` for development).
