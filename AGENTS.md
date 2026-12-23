# Helm — Agent Guidelines

## Restarting `helm-daemon` safely

When running as an agent inside Helm (`agy` or `claude` spawned by `helm-daemon.service`):

- **NEVER** run `systemctl --user restart helm-daemon` (or `stop`) directly. Because the agent runs inside the daemon's process tree and systemd cgroup, restarting the service synchronously kills the agent mid-turn before it can send its final reply, causing repeated retry/self-kill loops.
- **ALWAYS** use `npm run restart:daemon` (which calls `scripts/restart-daemon.sh`) instead. It schedules a detached `systemd-run --user` restart 3 seconds later and exits immediately.
- Run `npm run restart:daemon` as the **very last command** of your turn, then immediately write your final response to the user without running any follow-up `systemctl status` checks.

## Build & Test

- `npm run build` — compiles `@tillr/shared`, `@tillr/daemon`, and `@tillr/mobile`.
- `npm test` — runs Vitest across all three workspaces.
- `npm run build:apk` — builds all workspaces, syncs Capacitor, and assembles the Android debug APK (`packages/mobile/android/app/build/outputs/apk/debug/app-debug.apk`). Note: this only builds the APK; it does not install it on the phone.
