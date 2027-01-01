# Development

[Back to the README](../README.md)

## Prebuilt binaries from `main`

CI builds the desktop client, terminal client and Android debug APK on `main` via `.github/workflows/main-binaries.yml`. Install them locally without compiling Rust or running Gradle:

```bash
npm run install:desktop:prebuilt   # installs tillr to ~/.local/bin/tillr
npm run install:tui:prebuilt       # installs lazytillr to ~/.local/bin/lazytillr
npm run install:apk:prebuilt       # caches the debug APK for /api/apk and installs it if an adb device is connected
```

Use `npm run install:desktop`, `npm run install:tui` or `npm run build:apk` only for unmerged code or when CI is unavailable.

## Build & Install the Android APK

If you don't have the Android SDK installed yet (no Android Studio needed):

```bash
chmod +x scripts/setup-android-sdk.sh
./scripts/setup-android-sdk.sh
export ANDROID_HOME="$HOME/Android/Sdk"
```

Build the APK:

```bash
npm run build:apk
```

The APK is generated at:
`packages/mobile/android/app/build/outputs/apk/debug/app-debug.apk`

Install on your connected Android phone:

```bash
adb install -r packages/mobile/android/app/build/outputs/apk/debug/app-debug.apk
```

## Single-file executable

`npm run build:daemon-bin` bundles the daemon with esbuild and embeds it in a copy of the Node binary (Node SEA, needs Node 25.5+ for `--build-sea`). The result is `packages/daemon/dist-bin/tillr-daemon` (about 60 MiB, no Node install needed on the target; same OS/arch as the build machine). Set `TILLR_VERSION` to override the embedded version. `npm test -w @tillr/daemon -- seaBinary` smoke-tests it.
