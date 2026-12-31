# tillr — Agent Guidelines

## Restarting `tillr-daemon` safely

When running as an agent inside tillr (`agy` or `claude` spawned by `tillr-daemon.service`):

- **NEVER** run `systemctl --user restart tillr-daemon` (or `stop`) directly. Because the agent runs inside the daemon's process tree and systemd cgroup, restarting the service synchronously kills the agent mid-turn before it can send its final reply, causing repeated retry/self-kill loops.
- **ALWAYS** use `npm run restart:daemon` (which calls `scripts/restart-daemon.sh`) instead. The script still supports the legacy `helm-daemon.service` if that is the installed unit. It schedules a detached `systemd-run --user` restart 3 seconds later and exits immediately.
- Run `npm run restart:daemon` as the **very last command** of your turn, then immediately write your final response to the user without running any follow-up `systemctl status` checks.

## Build & Test

- `npm run build` — compiles `@tillr/shared`, `@tillr/daemon`, and `@tillr/mobile`.
- `npm test` — runs Vitest across all three workspaces.
- `npm run check:remote` (`auto|node|desktop|tui|linux`, optional `--local`, `--no-fallback`) — runs CI checks remotely via GitHub Actions `workflow_dispatch` (pushing the current non-`main` branch to `origin` if needed) with automatic local fallback when GitHub is unavailable (or on dirty trees / `main`). Prefer it for Rust (`desktop/`, `tui/`) checks and full workspace suites instead of compiling Rust locally in worktrees; keep quick targeted `vitest` / `tsc` runs local.
- `npm run build:apk` — builds all workspaces, syncs Capacitor, and assembles the Android debug APK (`packages/mobile/android/app/build/outputs/apk/debug/app-debug.apk`). Note: this only builds the APK; it does not install it on the phone. Run it only for unmerged code or when CI is unavailable.
- After merging to `main`, install with `npm run install:desktop:prebuilt` / `npm run install:tui:prebuilt` / `npm run install:apk:prebuilt` (caches the APK locally for `/api/apk` and also installs it on a connected `adb` device if one is available), built by `.github/workflows/main-binaries.yml`; do not compile release binaries or run Gradle locally.
- Use `npm run install:desktop` / `install:tui` only for unmerged code or when CI is unavailable.

## Design

Read [`DESIGN.md`](DESIGN.md) before changing any interface. It defines the colours, radii and component rules shared by the desktop app, TUI, mobile app and extension. Use theme tokens instead of literal values.
