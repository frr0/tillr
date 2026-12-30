# tillr

Mobile Android APK + Linux PC daemon to control `agy`, `claude` and `opencode` AI coding agents over Tailscale (or [without it](#remote-access-without-tailscale)) with a Claude-app-style chat interface.

## Install

| OS | Command |
| --- | --- |
| Linux (x86_64, aarch64) | `curl --proto '=https' --tlsv1.2 -LsSf https://github.com/frr0/tillr/releases/latest/download/tillr-installer.sh \| sh` (or `wget -qO- <same URL> \| sh`) |
| Linux, macOS with Node | `npx tillr` or `npm i -g tillr` (prebuilt binaries) |
| Android | Download the signed APK from the [latest release](https://github.com/frr0/tillr/releases/latest), or add `https://github.com/frr0/tillr` in [Obtainium](https://github.com/ImranR98/Obtainium) to get updates |
| macOS (Apple Silicon, Intel) | Same shell installer as Linux, or `brew install frr0/tillr/tillr` |
| macOS app | Download `Tillr-<version>-arm64.app.zip` (Apple Silicon) or `-x86_64.app.zip` (Intel) from the [latest release](https://github.com/frr0/tillr/releases/latest), unzip and move `Tillr.app` to Applications. Builds are ad-hoc signed, not notarized: clear the quarantine flag once with `xattr -dr com.apple.quarantine /Applications/Tillr.app` (or right-click > Open). The app bundles the daemon and imports your login shell `PATH` so it finds `claude`, `agy` and `opencode`. |
| Windows (x86_64) | `powershell -ExecutionPolicy Bypass -c "irm https://github.com/frr0/tillr/releases/latest/download/tillr-installer.ps1 \| iex"` |

The installers put `tillr`, `lazytillr`, `tillr-daemon` and `tillr-pty` in `~/.local/bin` (`%USERPROFILE%\.local\bin` on Windows, added to your user `PATH`). Plain `cargo install` is not supported: it builds from source and cannot ship the bundled daemon. Prereleases (`vX.Y.Z-beta.N`) are on the [releases page](https://github.com/frr0/tillr/releases); see `docs/RELEASING.md`.

On Linux the first launch of `tillr` adds it to the app menu (`~/.local/share/applications/tillr.desktop`); set `TILLR_NO_DESKTOP_ENTRY=1` to opt out. When uninstalling, delete that file too.

**Updating:** shell- and PowerShell-installer installs ship a `tillr-update` binary (run `tillr-update`), and `tillr-daemon update` runs it and restarts the background service if installed. `tillr-daemon update --check` only compares with the latest stable release (exit 0 up to date, 10 update available, 1 on error). npm installs update with `npm i -g tillr`.

## 1. Start the PC Daemon

```bash
npm install
npm run build
npm --workspace=@tillr/daemon run start
```

On first run, the daemon creates `~/.config/tillr/config.json` with a random 64-char Bearer token, binds to your Tailscale IPv4 (`tailscale ip -4`), and prints a pairing URI:

```text
Pairing URI: tillr://100.x.y.z:7890?token=...
```

To run persistently in the background, install it as a per-user service (Linux, `systemd --user`):

```bash
tillr-daemon service install        # in dev: node packages/daemon/dist/index.js service install
tillr-daemon service status
tillr-daemon service uninstall
```

`service install` writes `~/.config/systemd/user/tillr-daemon.service` (honours `XDG_CONFIG_HOME`) pointing at the current binary, then enables and starts it. If a legacy `helm-daemon.service` is already installed, `service install` updates that unit in place (keeping its name) unless you uninstall it first. Other useful commands: `tillr-daemon pair` (pairing URI plus QR code), `tillr-daemon serve --local-only` (bind only 127.0.0.1) and `tillr-daemon version`. By default the daemon listens on 127.0.0.1 and on the configured host (e.g. your Tailscale IP). New configs default the projects root to `$TILLR_PROJECTS_ROOT`, else `~/Progetti` if it exists, else your home directory.

**Windows:** `service install` registers a per-user Task Scheduler task `tillr-daemon` (trigger: your logon, restarts on failure) from `%LOCALAPPDATA%\tillr\tillr-daemon.xml`, which runs the launcher `%LOCALAPPDATA%\tillr\tillr-daemon.cmd` hidden via `conhost.exe --headless`, and starts it. `service status` and `service uninstall` work the same way; restarts from inside the daemon go through a detached WMI-launched PowerShell helper. Opt-in remote access works the same way: enabling it writes the task XML and launcher, then a detached WMI-launched PowerShell helper starts or restarts the daemon on the Tailscale address, and disabling stops/deletes the task and removes those files. The Tailscale CLI is taken from `PATH`, falling back to `%ProgramFiles%\Tailscale\tailscale.exe` (and `%ProgramFiles(x86)%` if present).

**macOS:** `service install` writes a launchd LaunchAgent at `~/Library/LaunchAgents/dev.tillr.daemon.plist` (label `dev.tillr.daemon`, runs at login and restarts on exit, logs to `~/Library/Logs/tillr/daemon.log`) and loads it with `launchctl bootstrap gui/<uid>`. `service status` and `service uninstall` work the same way. Opt-in remote access works the same way: enabling it writes the LaunchAgent, then a detached `launchctl bootstrap`/`kickstart -k` restarts the daemon on the Tailscale address, and disabling runs a detached `launchctl bootout` and removes the plist. The Tailscale CLI is taken from `PATH`, falling back to `/Applications/Tailscale.app/Contents/MacOS/Tailscale`.

**Migrating from `shellgui-daemon.service`:** stop and disable the old unit first (`systemctl --user disable --now shellgui-daemon`), then run `service install` as above. On start the daemon moves the contents of `~/.config/shellgui` (and of `~/.config/helm`, from before the rename to tillr) into `~/.config/tillr` (entries already present in the new dir are left behind with a warning). `~/.config/{shellgui,helm}/worktrees` and `~/.local/share/{shellgui,helm}` (the General folder) stay where they are, because session history and git worktrees are keyed by path. Legacy `SHELLGUI_*` environment variables and `shellgui://` pairing URIs are still accepted.

**Legacy names:** the product was previously called Helm. Environment variables are read as `TILLR_*` first, then the legacy `HELM_*`, then `SHELLGUI_*`. `helm://` pairing URIs and an installed `helm-daemon.service` keep working; `service install` writes `tillr-daemon.service`.

### Single-file executable

`npm run build:daemon-bin` bundles the daemon with esbuild and embeds it in a copy of the Node binary (Node SEA, needs Node 25.5+ for `--build-sea`). The result is `packages/daemon/dist-bin/tillr-daemon` (about 60 MiB, no Node install needed on the target; same OS/arch as the build machine). Set `TILLR_VERSION` to override the embedded version. `npm test -w @tillr/daemon -- seaBinary` smoke-tests it.

## Shared skills

Put a skill in `~/.agents/skills/<name>/SKILL.md` and every engine can use it. codex, copilot, kimi, grok, mistral, opencode and agy read that folder themselves. claude only reads `~/.claude/skills`, so tillr links each shared skill there (before a claude chat starts and when the claude catalog is opened); it never overwrites or removes anything, and a name clash is reported instead. The native agent gets a `skill` tool.

To limit a skill to some engines, add this to its frontmatter:

```yaml
---
name: my-skill
description: What it does and when to use it.
metadata:
  tillr-engines: "claude, native"
---
```

This is enforced for claude and native only; the other engines still load the skill by themselves, and the catalog says so. Turning skills off (or safe mode) has no effect on agy over ACP, kimi, grok and mistral, which offer no switch for it; the chat shows a notice.

### Shared items: MCP servers and skills

Common tillr MCP servers and the skills above can be switched off for every engine (`POST /api/extensions/shared/toggle`); the server definition and the skill files are kept. `POST /api/skills` creates a new skill and never overwrites one.

Skills can also be browsed from the public [Awesome Claude Skills](https://github.com/ComposioHQ/awesome-claude-skills) catalog (`/api/browse/skill`). Before installing, a preview lists the files of one exact commit, the commands that would run by themselves (hooks, `` !`cmd` ``), the environment variables mentioned and any warnings. Only those previewed bytes are written, only after confirmation, never over an existing skill, and nothing is executed. The preview helps you judge third-party content; it does not make it safe. For skills, tillr contacts only `api.github.com` and `raw.githubusercontent.com`, anonymously.

MCP servers can be browsed the same way (`/api/browse/mcp`): the list is [Awesome MCP Servers](https://github.com/punkpeye/awesome-mcp-servers), and an entry is installable when the [official MCP Registry](https://registry.modelcontextprotocol.io) has an active server for that same GitHub repository that tillr supports (npm, PyPI or OCI package over stdio, or a streamable HTTP address). Anyone can publish a registry entry pointing at someone else's repository, so entries outside the owner's verified `io.github.<owner>/` namespace carry a warning. The preview shows the exact command or URL, the variables to fill in and the warnings. Installing only adds the server to tillr's common MCP servers, without auto-approval, and runs nothing; the package is downloaded and run when an agent first uses it, with your permissions. Package versions are pinned, extra runner options, environment variables that change how programs load and secrets on the command line are refused. For these lookups tillr also contacts `registry.modelcontextprotocol.io`, anonymously.

- A disabled server is never injected or auto-allowed. When all servers of an engine are off, the engine's own ones do not come back (claude stays in strict mode). opencode gets a deny rule and codex `enabled=false` for its own server with the same id; agy, copilot, kimi, grok and mistral have no such switch and the UI says so.
- A disabled skill is turned off per session for claude (`skillOverrides`), native, opencode and codex. agy, copilot, kimi, grok and mistral still load it by themselves.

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

1. Ensure Tailscale is connected on both PC and phone, or set up [remote access without it](#remote-access-without-tailscale).
2. Open **tillr** on your phone and paste the `tillr://...` (or `tillrs://...`) pairing URI printed by the daemon.
3. Tap **Test & Connect**, then tap **New Chat** to launch `agy` (`--sandbox --dangerously-skip-permissions`) or `claude` (`auto` / `bypassPermissions` / `plan`) in any project under your configured `projectsRoot`.

### Remote access without Tailscale

Set `remoteAddress` in `~/.config/tillr/config.json` to how clients reach this PC; leave it unset to use Tailscale. It accepts `https://host[:port]` (a reverse proxy or tunnel on this PC; the daemon then listens on loopback only) or a private IP (WireGuard, NetBird, LAN; the daemon also listens on it, over plain http, and the app asks you to confirm).

Restart the daemon after editing the file, then run `tillr-daemon pair`. You can also set it through the API (`null` clears it), which restarts the service by itself when remote access is enabled and the listening address changes:

```bash
curl -X POST http://127.0.0.1:7890/api/remote-access -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' -d '{"address":"https://tillr.example.com"}'
```

Reverse proxy, minimal `Caddyfile` (Caddy gets the certificate itself; DNS must point to the PC, with ports 80 and 443 open):

```caddy
tillr.example.com {
	reverse_proxy 127.0.0.1:7890
}
```

Cloudflare Tunnel, after `cloudflared tunnel create tillr` and `cloudflared tunnel route dns tillr tillr.example.com`, with this `~/.cloudflared/config.yml`, then `cloudflared tunnel run tillr`:

```yaml
tunnel: <tunnel-UUID>
credentials-file: /home/<user>/.cloudflared/<tunnel-UUID>.json
ingress:
  - hostname: tillr.example.com
    service: http://127.0.0.1:7890
  - service: http_status:404
```

Cloudflare Access is not supported: the apps cannot do its login.

- Keep the generated token, or use one of at least 32 characters: with shorter ones, failed logins from the proxy's shared IP lock out valid clients too.
- Turning remote access off does not stop a proxy or tunnel on the same PC from reaching the daemon: stop it too.

### Cloudflare Quick Tunnel

Linux only (x64, arm64). tillr runs `cloudflared` as the user unit `tillr-tunnel`, which gives the daemon a random `https://<name>.trycloudflare.com` address: no Cloudflare account, domain or open port. An existing `cloudflared` on `PATH` is used, else tillr downloads a pinned, checksum-verified one. The auth token must be at least 32 characters.

Download, select and pair (with remote access on):

```bash
API=http://127.0.0.1:7890/api/remote-access
curl -X POST $API/tunnel -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d '{"action":"install"}'
curl -X POST $API -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d '{"transport":"cloudflare"}'
curl $API -H "Authorization: Bearer $TOKEN"   # tunnel.state, pairingUri, qrText
```

Cloudflare can take several minutes (up to about 20) to publish a new address. Until it answers, `tunnel.state` is `publishing` and there is no pairing URI: repeat the last call until it is `ready`.

`action` also accepts `cancel` and `retry`; `transport` also accepts `tailscale` and `custom` (the saved `remoteAddress`). The config key is `remoteTunnel: "cloudflare"`, which takes precedence over `remoteAddress`.

- The daemon is publicly reachable while the tunnel is up, and listens on loopback only.
- Cloudflare terminates TLS and can see the traffic.
- Cloudflare offers quick tunnels for testing and development, with no uptime guarantee and at most 200 in-flight requests.
- The address survives daemon restarts, but changes after a reboot or a tunnel restart: then pair again.
- For a stable address, run a named tunnel and set it as a custom `https://` address (above).

### Desktop and terminal clients

`tillr` (desktop) and `lazytillr` (TUI) auto-start a local `tillr-daemon serve --local-only` when nothing is listening on the configured local port (default 7890). The daemon keeps running after the client exits, and concurrent clients share one daemon through `~/.config/tillr/daemon.lock`.

- The binary is looked up in `$TILLR_DAEMON_BIN`, next to the client executable, `~/.local/bin`, then `PATH`.
- Daemon output goes to `~/.local/state/tillr/daemon.log` (falls back to `~/.config/tillr/daemon.log`).
- Auto-start is skipped with `--url`/`TILLR_URL`, when `config.json` points at a non-local host, or with `--no-autostart` / `TILLR_NO_AUTOSTART=1`.
- A warning is shown when the daemon and client versions are incompatible.

### OpenCode

OpenCode chats need `opencode` installed (`~/.opencode/bin/opencode`, or set `TILLR_OPENCODE_BIN`) and signed in with `opencode auth login`. Only OpenCode (`opencode/*`) and GitHub Copilot (`github-copilot/*`) models are offered; other providers are hidden because they may bill per token. Tool permissions are auto-approved.

### Copilot

GitHub Copilot chats need the `copilot` CLI installed (on `PATH`, `~/.local/bin/copilot`, or set `TILLR_COPILOT_BIN`) and signed in with `copilot login`. tillr drives it over the Agent Client Protocol (`copilot --acp`). Tool permissions go through the tillr permission policy; with no policy, `--allow-all` is used. Chat history listing and extension toggles are not supported yet.

### Grok

Grok Build chats need the `grok` CLI installed (on `PATH`, `~/.grok/bin/grok`, or set `GROK_BIN`) and signed in via browser sign-in (`grok`) or `XAI_API_KEY`. tillr drives it over the Agent Client Protocol (`grok agent stdio`). Chat history listing and extension toggles are not supported yet.

### Mistral

Mistral Vibe chats need the `vibe-acp` binary installed (on `PATH`, `~/.local/bin/vibe-acp`, or set `TILLR_VIBE_ACP_BIN` / `VIBE_ACP_BIN`) and signed in via `vibe --setup` or `MISTRAL_API_KEY`. tillr drives it over the Agent Client Protocol (`vibe-acp`). Chat history listing and extension toggles are not supported yet.

### Claude token usage

Claude chats start without the claude.ai account connectors (Notion, Calendar, ...) and without the skills and plugins synced from claude.ai: they add about 24k tokens to a two-request turn. Local MCP servers and `~/.claude/skills` still load.

- Connectors: turn on **claude.ai connectors** in the MCP list, for every chat (global toggle) or for one chat (custom MCP selection).
- Synced skills/plugins: set `"syncClaudeAiSkills": true` / `"syncClaudeAiPlugins": true` in `~/.claude/settings.json`.

### Default model

Every model picker has a **Default** option (no model selected), with a line saying what it means for the agent:

| Agent | Default |
| --- | --- |
| claude | `--model` is omitted, so the CLI default applies (or `ANTHROPIC_MODEL` / `model` in `~/.claude/settings.json`). |
| agy | Print mode uses `model` from agy's `settings.json`. The ACP path (used when tillr's MCP server is on) ignored it in testing and started on Gemini Neon (High). |
| opencode | tillr picks a free OpenCode model for new chats. |
| codex | The Codex CLI config or built-in default. |
| copilot | Copilot's own `auto`, the only real automatic routing. |
| kimi | Not verified (CLI not installed). |
| grok | Chosen by the Grok CLI settings. |
| mistral | Chosen by the Mistral Vibe settings. |
| native | The model configured in Settings for the billing mode. |

### Voice dictation

The daemon can turn a short recording into text on your own machine with [whisper.cpp](https://github.com/ggml-org/whisper.cpp); audio is never sent to a third party and is deleted right after transcription. Linux only (x86_64, aarch64). Nothing is downloaded until you ask for it (`POST /api/transcription/install`): the engine (about 10 MB) and one model, `base` (60 MB, faster) or `small` (190 MB, more accurate, default), stored under `~/.local/share/tillr/transcription` with pinned checksums. Clips are limited to 300 seconds.

Settings live under `transcription` in `config.json`: `{ "model": "small", "language": "auto" }`, where `language` is `auto` or a Whisper language code such as `en` or `it`.

## Chrome extension

A side panel client for your daemon (Chrome 116 or later).

1. Build it with `npm run build` (the output is in `packages/extension/dist`).
2. Open `chrome://extensions`, enable **Developer mode**, choose **Load unpacked** and select `packages/extension/dist`.
3. Click the tillr toolbar icon and pair with the pairing URI, or with host, port and token. Chrome asks for access to that host only. The host must be `localhost`, a Tailscale IP, a `*.ts.net` name, an `https://` address or (after a confirmation) a private IP, and the daemon must be up to date.

The extension never runs an agent without approvals. Only `claude` and `native` can ask for approval; `agy`, `codex`, `opencode`, `copilot`, `kimi`, `grok` and `mistral` are **read-only** (plan mode) there: they cannot change files or run commands, and have no browser tools (for ACP engines such as `kimi`, `grok` and `mistral`, read-only is enforced via permission requests unless the CLI itself is configured to auto-approve).

### Attaching from the page

The ❝ and 🖼 buttons attach the selected text or a screenshot of the visible tab to your next message; the right-click entries **Send selection to tillr** and **Send screenshot to tillr** do the same and open the panel. Nothing is sent until you press **Send**, and attaching gives the agent no access to the site. Only the visible area is captured, and Chrome allows the buttons only after you click the tillr icon on that tab (or use a right-click entry), until the tab moves to another site.

### Browser tools

A `claude` or `native` chat can open, read and operate one web page in the paired Chrome, through the extension. It is off by default and turned on per chat with the **Browser** switch, in the chat options of the app or in the side panel. The side panel does not have to stay open. Other engines cannot use it.

- A chat with Browser on runs with approvals (never `bypass`), and keeps doing so after it has used the browser, even once the switch is off. Turning it on applies from the next message; off applies at once.
- Only one chat controls the browser at a time; the others are told it is busy. **Stop** (in the app or the panel) ends control and turns that chat's access off.
- The agent reaches only its own tab (in a group titled "tillr"), or the tab you hand over with **Share this tab**. It never sees your other tabs.
- A new site waits for your click in Chrome on the computer (the tillr icon shows `!`): allow it for this chat, or **Always allow** it for every chat. Always-allowed sites can be removed in the panel settings.
- Clicks and typing ask too, in the chat; "Allow on this site" covers only links, toggles, checkboxes, ordinary text fields and searches. Anything that sends, buys, deletes, signs in or out, downloads or is not recognized always asks.
- Password, one-time code, payment, file and hidden fields are never used, and field values are never read.
- `localhost`, private and Tailscale addresses, your daemon and the Chrome Web Store are blocked. The check is on the address: a public name that resolves to a private IP is not detected.

## 4. Authentication, Billing & Provider Terms

tillr is mainly a control plane. Except for `native`, each chat runs the **official CLI** (`claude`, `codex`, `agy`, `opencode`, `copilot`, `kimi`, `grok`, `vibe-acp`) as a local subprocess, and that CLI signs in and talks to its provider; tillr does not call the model APIs for it.

The built-in **`native`** agent is the exception: the tillr daemon itself calls an OpenAI-compatible API (`/chat/completions`), either with your own API key (`https://api.openai.com/v1` unless you set another base URL) or against a local model server, without a key. It never uses a CLI's login or subscription.

- **No credential handling.** tillr does not read, copy, proxy or redistribute OAuth tokens or session cookies from any CLI. Sign in to each CLI yourself, on your own machine (`claude`, `codex login`, `agy`, `opencode auth login`, `copilot login`, `grok`, `vibe --setup`). The settings screen only asks each CLI for its own login status (`claude auth status`, `codex login status`, `agy login --status`, `opencode auth list`); it never reads credential files. Copilot has no status command, so tillr only checks for a token environment variable or a logged-in user entry in `~/.copilot/config.json`. Grok has no status command either, so tillr checks `XAI_API_KEY` or runs `grok models`. Mistral Vibe has no status command either, so tillr checks `MISTRAL_API_KEY` or whether `${VIBE_HOME:-~/.vibe}/.env` exists (without reading it).
- **Optional API keys (BYOK).** You can save a provider API key per agent (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, `OPENCODE_API_KEY`, `COPILOT_GITHUB_TOKEN`, `XAI_API_KEY`, `MISTRAL_API_KEY`). The key is stored in `~/.config/tillr/config.json` (written with mode `0600`, and an existing file is re-tightened to `0600` on load) and only passed to that agent's CLI as an environment variable. The `native` key is stored the same way, but the daemon sends it directly to the configured API base URL; without a saved key, `native` uses `TILLR_NATIVE_API_KEY` or `OPENAI_API_KEY` from the daemon's environment. With a key set, usage is billed per token to your provider account. With no key, the CLI keeps using its own login / subscription.
- **Subscriptions.** Whether a consumer plan (Claude Pro/Max, ChatGPT Plus/Pro, Google AI Pro/Ultra) covers a session is decided by the provider for its own CLI, not by tillr. These rules change often. Check them before you rely on a plan, especially for headless or automated use (`claude -p`, scheduled automations):
  - Anthropic: [Consumer Terms](https://www.anthropic.com/legal/consumer-terms) and [using the Agent SDK / `claude -p` with your Claude plan](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan)
  - Google: [Google AI Ultra in eligible coding agents](https://blog.google/innovation-and-ai/technology/developers-tools/google-ai-ultra-eligible-coding-agents/) and the [Antigravity Terms](https://antigravity.google/terms). These terms allow running the unmodified Antigravity harness through its supported interfaces (a third-party UI via the Agent Client Protocol, headless mode, MCP servers, hooks, plugins). They forbid using Antigravity OAuth tokens outside the official runtime and repurposing the harness as a raw model proxy. tillr drives agy through `agy acp` (when the `tillr` MCP server is injected) or `agy --print`, and agy keeps its own sign-in.
  - GitHub: [GitHub Copilot terms](https://docs.github.com/en/site-policy/github-terms/github-terms-for-additional-products-and-features#github-copilot) and the Copilot CLI documentation. tillr drives the official `copilot` CLI over ACP; Copilot keeps its own sign-in.
  - OpenAI: [Codex](https://developers.openai.com/codex) and ChatGPT plan documentation
  - xAI: [xAI Terms of Service](https://x.ai/legal/terms-of-service) and the Grok Build CLI documentation. tillr drives the official `grok` CLI over ACP (`grok agent stdio`); Grok keeps its own sign-in (or uses `XAI_API_KEY`).
  - Mistral: [Mistral Terms of Service](https://legal.mistral.ai/terms) and the Mistral Vibe CLI documentation. tillr drives the official `vibe-acp` binary over ACP; Mistral keeps its own sign-in via `vibe --setup` (or uses `MISTRAL_API_KEY`).
- **Permission modes are your responsibility.** Modes such as `bypassPermissions`, `--dangerously-skip-permissions` and OpenCode's auto-approved tools let agents edit files and run commands without asking. Use them only in projects you trust.
- **Rate limits stay in force.** The quota views (`/quota`) only read what the CLIs report. tillr does not bypass, pool or share provider limits across accounts.

tillr is an independent project and is not affiliated with or endorsed by Anthropic, OpenAI or Google.
