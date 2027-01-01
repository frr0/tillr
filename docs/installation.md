# Installation

[Back to the README](../README.md)

## Installers

| OS | Command |
| --- | --- |
| Linux (x86_64, aarch64) | `curl --proto '=https' --tlsv1.2 -LsSf https://github.com/frr0/tillr/releases/latest/download/tillr-installer.sh \| sh` (or `wget -qO- <same URL> \| sh`) |
| Linux, macOS with Node | `npx tillr` or `npm i -g tillr` (prebuilt binaries) |
| Android | Download the signed APK from the [latest release](https://github.com/frr0/tillr/releases/latest), or add `https://github.com/frr0/tillr` in [Obtainium](https://github.com/ImranR98/Obtainium) to get updates |
| macOS (Apple Silicon, Intel) | Same shell installer as Linux, or `brew install frr0/tillr/tillr` |
| macOS app | Download `Tillr-<version>-arm64.app.zip` (Apple Silicon) or `-x86_64.app.zip` (Intel) from the [latest release](https://github.com/frr0/tillr/releases/latest), unzip and move `Tillr.app` to Applications. Builds are ad-hoc signed, not notarized: clear the quarantine flag once with `xattr -dr com.apple.quarantine /Applications/Tillr.app` (or right-click > Open). The app bundles the daemon and imports your login shell `PATH` so it finds `claude`, `agy` and `opencode`. |
| Windows (x86_64) | `powershell -ExecutionPolicy Bypass -c "irm https://github.com/frr0/tillr/releases/latest/download/tillr-installer.ps1 \| iex"` |

The installers put `tillr`, `lazytillr`, `tillr-daemon` and `tillr-pty` in `~/.local/bin` (`%USERPROFILE%\.local\bin` on Windows, added to your user `PATH`). Plain `cargo install` is not supported: it builds from source and cannot ship the bundled daemon. Prereleases (`vX.Y.Z-beta.N`) are on the [releases page](https://github.com/frr0/tillr/releases); see [RELEASING.md](RELEASING.md).

On Linux the first launch of `tillr` adds it to the app menu (`~/.local/share/applications/tillr.desktop`); set `TILLR_NO_DESKTOP_ENTRY=1` to opt out. When uninstalling, delete that file too.

**Updating:** shell- and PowerShell-installer installs ship a `tillr-update` binary (run `tillr-update`), and `tillr-daemon update` runs it and restarts the background service if installed. `tillr-daemon update --check` only compares with the latest stable release (exit 0 up to date, 10 update available, 1 on error). npm installs update with `npm i -g tillr`.
