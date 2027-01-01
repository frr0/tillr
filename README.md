<h1 align="center">
  <img src="docs/images/logo.svg" alt="tillr" width="300">
</h1>

<p align="center">
  <strong>Get the most out of the AI coding subscriptions you already pay for.</strong>
</p>

<p align="center">
  <a href="https://github.com/frr0/tillr/releases/latest"><img src="https://img.shields.io/github/v/release/frr0/tillr?style=flat-square&color=E5C07B&labelColor=121212" alt="Latest release"></a>
  <a href="https://github.com/frr0/tillr/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/frr0/tillr/ci.yml?branch=main&style=flat-square&label=CI&labelColor=121212" alt="CI status"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/frr0/tillr?style=flat-square&color=9C9C9D&labelColor=121212" alt="License"></a>
</p>

<p align="center">
  <a href="#install">Install</a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="#quota-aware-scheduling">Scheduling</a> ·
  <a href="#supported-agents">Supported agents</a> ·
  <a href="#documentation">Documentation</a> ·
  <a href="#development">Development</a>
</p>

<p align="center">
  <img src="docs/images/overview.gif" alt="One chat on three clients: a fix is requested on the desktop, its command is approved on the phone, and a follow-up is sent from the terminal" width="860">
</p>
<p align="center"><em>One chat, three clients: ask on the desktop, approve from your phone, continue in the terminal.</em></p>

tillr runs the official agent CLIs on your own computer and gives them one chat interface on desktop, terminal, Android and Chrome. It also schedules their work around your plan's 5-hour and weekly limits, so quota you have already paid for is used instead of expiring.

## Built for flat-rate plans

tillr is designed around subscriptions in the $20/month range, where the limit is quota rather than a bill per token.

- **No API key needed.** Every agent except the built-in native one runs through its official CLI, signed in with your own account. tillr never reads, copies or proxies OAuth tokens. API keys remain optional.
- **Quota always in view.** See what is left of the 5-hour and weekly windows for Claude and Antigravity.
- **Less waste.** Unattended work can run at night or just before a window resets, while a reserve stays free for you during the day.

Providers decide what a plan covers, especially for automated use, and their rules change. Check [Authentication and billing](docs/authentication-and-billing.md) first.

## Quota-aware scheduling

<p align="center">
  <img src="docs/images/schedule.png" alt="A quota-paced schedule waiting because the 5-hour quota is below the reserve for work hours" width="760">
</p>
<p align="center"><em>A schedule holding back during work hours, with the reason and the next wake-up.</em></p>

| Trigger | Runs |
| --- | --- |
| One-shot | Once, at a date and time |
| Recurring | At an interval or on a cron expression |
| Quota reset | When a subscription has enough 5-hour and weekly quota again |
| Quota paced | Whenever the planner finds quota to spare |

<p align="center">
  <img src="docs/images/schedules.gif" alt="Desktop client: checking why a schedule is waiting, creating a recurring one, then running another and reading its output" width="860">
</p>
<p align="center"><em>Check why a schedule is waiting, create a recurring one, then run another on demand and read its output.</em></p>

Every schedule has one page with its status, settings and run history, on desktop and Android. In `lazytillr`, open them with `/schedules`.

With **quota paced** schedules you set the rules and tillr picks the moment:

- **Reserve by time of day.** For example, keep 60% of the 5-hour quota during work hours and 40% at night.
- **Weekly pacing.** Work is held back when the weekly quota is being used too fast.
- **Expiring quota.** What is left of a 5-hour window can be spent shortly before it resets.
- **Priority per subscription.** Give each quota bucket (Claude, Gemini or Claude through Antigravity) a priority, model and effort. tillr weighs them against the quota left and picks the best one.
- **Limits.** Set the minimum and maximum duration and the number of concurrent runs.

### Let it work through your issues and pull requests

Turn on the **GitHub issue worker** and each run picks the next eligible item in a repository, optionally in its own git worktree:

- Filter by label, keyword or issue number, oldest or newest first. To handle urgent work first, point a schedule at a label such as `P1`.
- Issues that already have an open pull request are skipped by default.
- Pull requests are opt-in: choose Dependabot's, your own or other people's. The agent can be told to squash-merge Dependabot's and yours once the checks pass, never other people's.
- **Ask before touching others' GitHub issues and PRs** waits for your approval before working on something opened by someone else. Claude and the native agent are also blocked at run time; other agents only get instructions.
- Held issues (in progress, active chat, worktree still on disk, or unpublished work) are shown in Desktop and Mobile schedule details and can be released there, with confirmation when unpushed or uncommitted work exists.
- If nothing is eligible, no agent is started and no quota is spent.

## More features

- **Handoff.** When a chat's context grows large, continue in a fresh chat that starts from a short note. Use `/handoff`, or let tillr offer it or do it by itself.
- **Keep awake.** One switch stops the computer from sleeping while agents and schedules work.
- **Skills and MCP servers without config files.** Browse public catalogs in the app, preview exactly what will be added, then install with one click. They are shared with every engine that supports them. [Details](docs/skills-and-mcp.md)
- **Private voice dictation.** Speak your prompts: [whisper.cpp](https://github.com/ggml-org/whisper.cpp) transcribes them on your own machine (Linux). [Details](docs/voice-dictation.md)
- **Remote access on your terms.** The apps start a local-only daemon. When you want more, connect over Tailscale, your own reverse proxy, a private network or a Cloudflare tunnel. [Details](docs/remote-access.md)
- **Browser tools.** Let a chat operate a single Chrome tab, with approval for new sites and sensitive actions. [Details](docs/chrome-extension.md)
- **Google Colab, optional.** Agents that can run shell commands can use Google's `colab` CLI to move heavy Python or GPU jobs off your computer. tillr has no built-in Colab support: install the CLI (`uv tool install google-colab-cli`) and sign in yourself.

## Clients

<p align="center">
  <img src="docs/images/mobile-chat.png" alt="Android app showing a conversation" width="300">
  &nbsp;&nbsp;&nbsp;
  <img src="docs/images/mobile-drawer.png" alt="Android app showing the chat list" width="300">
</p>
<p align="center"><em>The Android app: a conversation and the chat list.</em></p>

<p align="center">
  <img src="docs/images/mobile-settings.gif" alt="Mobile app settings: remaining Claude quota, automatic handoff, dictation model and the keep-awake switch" width="300">
</p>
<p align="center"><em>Settings in the mobile app: remaining quota, handoff, dictation and keep awake.</em></p>

<p align="center">
  <img src="docs/images/terminal.gif" alt="lazytillr terminal client: an agent investigates an unreliable test while a parallel agent answers a separate question" width="760">
</p>
<p align="center"><em><code>lazytillr</code>, the terminal client: while one agent tracks down an unreliable test, a parallel one answers another question.</em></p>

<p align="center"><sub>The animated clips use demo projects with scripted agent replies.</sub></p>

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
  subgraph Clients
    A[Desktop]
    B[Terminal]
    C[Android]
    E[Chrome extension]
  end
  subgraph PC[Your computer]
    D[tillr-daemon]
    S[Scheduler<br>5h and weekly quota, priorities]
    W[whisper.cpp<br>voice dictation]
    F[Agent CLIs<br>your own sign-in]
    N[Native agent]
    K[Skills and MCP servers]
    P[Your projects]
  end
  I[GitHub issues]
  G[Google Colab<br>optional, via its CLI]
  Clients --> D
  D <--> S
  D --> W
  D --> F
  D --> N
  I --> S
  K --> F
  K --> N
  F --> P
  N --> P
  F -.-> G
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
| [Design system](DESIGN.md) | Shared colours, radii, typography and component rules |
| [Development](docs/development.md) | Prebuilt `main` binaries, Android build, single-file daemon |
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

To install CI-built binaries and the debug APK from `main` without compiling locally, use `npm run install:desktop:prebuilt`, `npm run install:tui:prebuilt` and `npm run install:apk:prebuilt`. `npm run check:remote` runs the CI checks on GitHub Actions for the current branch and falls back to local ones. See [Development](docs/development.md).

## License

tillr is released under the [GNU General Public License v3.0 or later](LICENSE).

It is an independent project, not affiliated with or endorsed by Anthropic, OpenAI, Google or any other provider mentioned here.
