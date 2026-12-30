<p align="center">
  <img src="desktop/assets/tillr-icon.svg" alt="tillr" width="220">
</p>

<h1 align="center">tillr</h1>

<p align="center">
  <strong>One place to run your AI coding agents, from your desktop, your terminal or your phone.</strong>
</p>

<p align="center">
  <a href="https://github.com/frr0/tillr/releases/latest"><img src="https://img.shields.io/github/v/release/frr0/tillr?style=flat-square&color=E5C07B&labelColor=282623" alt="Latest release"></a>
  <a href="https://github.com/frr0/tillr/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/frr0/tillr/ci.yml?branch=main&style=flat-square&label=CI&labelColor=282623" alt="CI status"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/frr0/tillr?style=flat-square&color=706F6B&labelColor=282623" alt="License"></a>
</p>

<p align="center">
  <a href="#install">Install</a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="#supported-agents">Supported agents</a> ·
  <a href="#documentation">Documentation</a> ·
  <a href="#development">Development</a>
</p>

<p align="center">
  <img src="docs/images/desktop.png" alt="tillr desktop client with the chat list and a Claude Code conversation" width="860">
</p>

tillr runs the official agent CLIs on your own computer and gives them a shared chat interface. A small local daemon manages the chats; the desktop app, the terminal client, the Android app and the Chrome side panel all connect to it, so you can start a task at your desk and follow it from your phone.

## Features

- **Many agents, one interface.** Claude Code, Codex, Antigravity, OpenCode and more, with the same chat view, project picker and model selection.
- **Four clients.** Native desktop app, terminal UI, Android app and Chrome extension, all on the same daemon.
- **Remote access on your terms.** The apps start a local-only daemon. When you want more, connect over Tailscale, your own reverse proxy, a private network or a Cloudflare tunnel.
- **Scheduled prompts.** Queue a message for later or run it on a schedule.
- **Shared skills and MCP servers.** Configure them once and use them across the engines that support them.
- **Browser tools.** Let a chat operate a single Chrome tab, with approval for new sites and sensitive actions.
- **Local voice dictation.** Speech is transcribed on your machine with whisper.cpp (Linux).
- **Your own sign-in.** Each CLI keeps its own login. tillr does not read or proxy OAuth tokens.

## Clients

<p align="center">
  <img src="docs/images/mobile-chat.png" alt="Android app showing a conversation" width="300">
  &nbsp;&nbsp;&nbsp;
  <img src="docs/images/mobile-drawer.png" alt="Android app showing the chat list" width="300">
</p>
<p align="center"><em>The Android app: a conversation and the chat list.</em></p>

<p align="center">
  <img src="docs/images/terminal.png" alt="lazytillr terminal client showing the same conversation" width="760">
</p>
<p align="center"><em><code>lazytillr</code>, the terminal client, with the same conversation.</em></p>

| Client | Command or location |
| --- | --- |
| Desktop | `tillr` |
| Terminal | `lazytillr` |
| Android | APK from the [latest release](https://github.com/frr0/tillr/releases/latest) |
| Chrome 116+ | Side panel, [built from source](docs/chrome-extension.md) |

## Install

**Linux and macOS**

```bash
curl --proto '=https' --tlsv1.2 -LsSf https://github.com/frr0/tillr/releases/latest/download/tillr-installer.sh | sh
```

**Windows**

```powershell
powershell -ExecutionPolicy Bypass -c "irm https://github.com/frr0/tillr/releases/latest/download/tillr-installer.ps1 | iex"
```

**Package managers**

```bash
npm i -g tillr                  # Linux, macOS
brew install frr0/tillr/tillr   # macOS
```

**Android:** download the signed APK from the [latest release](https://github.com/frr0/tillr/releases/latest), or add this repository to [Obtainium](https://github.com/ImranR98/Obtainium) to receive updates.

See [Installation](docs/installation.md) for the macOS app bundle, supported architectures and updates.

## Quick start

1. Install and sign in to at least one [supported agent](#supported-agents), for example `claude`.
2. Run `tillr` for the desktop app or `lazytillr` for the terminal. The daemon starts by itself.
3. Pick a project folder and an agent, then send your first message.

### Connect your phone

1. Connect the computer and the phone to the same [Tailscale](https://tailscale.com) network.
2. In `tillr` or `lazytillr`, open the settings and turn on **Remote access**. This installs the daemon as a background service and shows a pairing URI.
3. Open tillr on the phone, paste the pairing URI and tap **Test & Connect**.

The URI contains your access token, so treat it like a password. To connect without Tailscale or set up the service from the command line, see [Remote access](docs/remote-access.md) and [Daemon](docs/daemon.md).

## Supported agents

| Agent | Runs through |
| --- | --- |
| Claude Code | `claude` |
| Codex | `codex` |
| Antigravity | `agy` |
| OpenCode | `opencode` |
| GitHub Copilot | `copilot` |
| Kimi | `kimi` |
| Grok | `grok` |
| Mistral Vibe | `vibe-acp` |
| Native | Built in: any OpenAI-compatible API or a local model server |

Features differ between engines; see [Engines](docs/engines.md) for setup and current limits.

## How it works

```mermaid
flowchart LR
  A[Desktop] --> D
  B[Terminal] --> D
  C[Android] --> D
  E[Chrome extension] --> D
  D[tillr-daemon<br>on your computer] --> F[Agent CLIs]
  D --> G[Native agent]
  F --> H[Your projects]
  G --> H
```

## Security

- The daemon requires a bearer token, generated on first run. When the apps start it, it listens on this computer only; a daemon you run or install yourself also listens on your Tailscale address.
- Some permission modes let agents edit files and run commands without asking. Use them only in projects you trust.
- API keys are optional. If you save one, it is stored in `~/.config/tillr/config.json` with mode `0600`, and usage is billed by the provider.

Read [Authentication and billing](docs/authentication-and-billing.md) before relying on a subscription for automated use.

## Documentation

| Guide | Contents |
| --- | --- |
| [Installation](docs/installation.md) | All install methods, macOS app, updates |
| [Daemon](docs/daemon.md) | Background service on Linux, macOS and Windows, configuration, migration |
| [Remote access](docs/remote-access.md) | Tailscale, reverse proxy, private network, Cloudflare tunnels |
| [Engines](docs/engines.md) | Per-agent setup, default models, token usage |
| [Skills and MCP servers](docs/skills-and-mcp.md) | Shared skills, catalogs, per-engine behavior |
| [Chrome extension](docs/chrome-extension.md) | Side panel, attachments, browser tools |
| [Voice dictation](docs/voice-dictation.md) | Local speech to text |
| [Authentication and billing](docs/authentication-and-billing.md) | Sign-in, API keys, provider terms |
| [Development](docs/development.md) | Android build, single-file daemon |
| [Releasing](docs/RELEASING.md) | Release process |

## Development

The daemon, mobile app and extension are TypeScript; the desktop and terminal clients are Rust.

```bash
npm install
npm run build           # shared, daemon, mobile and extension
npm test                # all workspaces
npm run build:desktop   # desktop client
npm run build:tui       # terminal client
npm run build:apk       # Android debug APK
```

## License

tillr is released under the [GNU General Public License v3.0 or later](LICENSE).

It is an independent project, not affiliated with or endorsed by Anthropic, OpenAI, Google or any other provider mentioned here.
