# ShellGUI

Mobile Android APK + Linux PC daemon to control `agy`, `claude` and `opencode` AI coding agents over Tailscale with a Claude-app-style chat interface.

## 1. Start the PC Daemon

```bash
npm install
npm run build
npm --workspace=@shellgui/daemon run start
```

On first run, the daemon creates `~/.config/shellgui/config.json` with a random 64-char Bearer token, binds to your Tailscale IPv4 (`tailscale ip -4`), and prints a pairing URI:

```text
Pairing URI: shellgui://100.x.y.z:7890?token=...
```

To run persistently in the background with `systemd --user`:

```bash
cp packages/daemon/systemd/shellgui-daemon.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now shellgui-daemon
```

## 2. Build & Install the Android APK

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

## 3. Pair & Use

1. Ensure Tailscale is connected on both PC and phone.
2. Open **ShellGUI** on your phone and paste the `shellgui://...` pairing URI printed by the daemon.
3. Tap **Test & Connect**, then tap **New Chat** to launch `agy` (`--sandbox --dangerously-skip-permissions`) or `claude` (`auto` / `bypassPermissions` / `plan`) in any project under `/home/francesco/Progetti`.

### OpenCode

OpenCode chats need `opencode` installed (`~/.opencode/bin/opencode`, or set `SHELLGUI_OPENCODE_BIN`) and signed in with `opencode auth login`. Only OpenCode (`opencode/*`) and GitHub Copilot (`github-copilot/*`) models are offered; other providers are hidden because they may bill per token. Tool permissions are auto-approved.

### Claude token usage

Claude chats start without the claude.ai account connectors (Notion, Calendar, ...) and without the skills and plugins synced from claude.ai: they add about 24k tokens to a two-request turn. Local MCP servers and `~/.claude/skills` still load.

- Connectors: turn on **claude.ai connectors** in the MCP list, for every chat (global toggle) or for one chat (custom MCP selection).
- Synced skills/plugins: set `"syncClaudeAiSkills": true` / `"syncClaudeAiPlugins": true` in `~/.claude/settings.json`.
