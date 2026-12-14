# ShellGUI — Design Document

**Date:** 2026-12-14
**Status:** Ready for user approval

## 1. Intent & Why

The user currently controls AI coding agents (`agy` and `claude`) on their Linux PC from an Android phone using Termux + SSH + `tmux` over Tailscale. While Termux is great for quick ad-hoc shell commands, using full TUI coding agents through a mobile terminal emulator is painful and nearly unusable on a phone screen.

**ShellGUI** replaces that workflow for AI agents with a dedicated Android APK styled like Claude's remote sessions app: a clean, touch-first mobile chat interface backed by a lightweight daemon running on the user's PC over Tailscale.

## 2. Goals, Non-Goals, and Anti-Goals

### Goals
- **Unified mobile client for `agy` and `claude`:** One Android APK to start new agent conversations and resume existing ones running on the user's PC.
- **Chat-first mobile UX:** Clean Markdown rendering, syntax-highlighted code blocks with one-tap copy, collapsible tool-call cards (tool name, args, result), live streaming, and a stop/cancel button.
- **Session & project management:** Browse project directories on the PC (defaulting to `/home/francesco/Progetti`), pick agent (`agy` or `claude`), start new sessions, and list/resume past conversations (`--resume` / `--conversation`).
- **Match PC agent workflow:** Non-interactive tool permissions in v1 — `agy` runs with `--sandbox --dangerously-skip-permissions` by default, and `claude` defaults to `--permission-mode auto` (with selectable `bypassPermissions` or read-only `plan` mode per session). Normal multi-turn conversational Q&A works seamlessly for both agents: whenever `agy` or `claude` ends a turn asking a question, the user simply replies in the chat composer (and if an agent emits a structured question tool call with options, it is rendered cleanly in chat with tappable reply chips).
- **Resilient mobile connectivity:** Agent processes are owned by the PC daemon, so backgrounding the app or switching Wi-Fi ↔ mobile data never kills a running turn; reconnecting catches up seamlessly.
- **Private & authenticated over Tailscale:** The PC daemon binds only to the Tailscale interface (plus `127.0.0.1` for local development) and requires a shared Bearer token.

### Non-Goals (v1)
- Taking over already-open interactive `tmux` TUI sessions live on the PC (explicitly deferred; v1 focuses on starting new sessions and resuming existing conversations).
- Interactive tool-permission approval popups (e.g., per-command Allow/Deny prompts for Bash/file writes) — v1 uses non-interactive permission modes (`--sandbox --dangerously-skip-permissions` for `agy`, `auto`/`bypassPermissions`/`plan` for `claude`), while normal multi-turn Q&A with both agents works directly through the chat.
- General-purpose terminal emulator / interactive bash shell (Termux remains the tool for that).
- Multi-user accounts, cloud relay servers, or public internet exposure.
- iOS app, Google Play Store distribution, or desktop Electron app.
- Push notifications (FCM), voice input, or interactive file-diff editing.

### Anti-Goals
- **No ANSI / terminal scraping:** The UI must be driven by structured `stream-json` events from `agy` and `claude`, not by parsing raw terminal output.
- **No heavy mobile IDE requirement:** Building the APK must not require installing Android Studio or Flutter on the PC.
- **No unauthenticated exposure:** The daemon must never listen unauthenticated on `0.0.0.0`.

## 3. Environment & Constraints

- **PC (Host):** Linux with `systemd --user`, `tailscale`, `node`, `npm`, `java`, `adb`, `agy` (`1.5.30`), and `claude` (`2.1.346`) already installed.
- **Android Toolchain:** `ANDROID_HOME` / `sdkmanager` / `gradle` are not currently installed. APK builds will use lightweight Android Command-Line Tools (`cmdline-tools`) + Capacitor's Gradle wrapper (`./gradlew assembleDebug`), avoiding Android Studio.
- **Client Device:** Android smartphone on the same Tailscale tailnet; APK installed via `adb install` or direct sideloading.
- **Workspace Discovery:** User's projects live under `/home/francesco/Progetti` (configurable in daemon settings).

## 4. Approaches Considered

### Approach 1: Node/TypeScript PC Daemon + React/Tailwind Mobile UI packaged as APK via Capacitor *(Selected)*
- **How it works:** A TypeScript monorepo with a Node daemon on the PC exposing REST + WebSocket over Tailscale, and a mobile-first React + Tailwind web app compiled into a native Android APK with Capacitor.
- **Tradeoffs:** Single language (TypeScript) and shared protocol types across daemon and mobile app; fast iteration on rich chat UI (Markdown, syntax highlighting, collapsible tool cards); small Android build footprint (only `cmdline-tools`). Uses a WebView internally, which is negligible for a chat client.

### Approach 2: PC Daemon (Go or Node) + Native Android App (Kotlin + Jetpack Compose)
- **How it works:** Same PC daemon, native Material 3 Android client in Kotlin/Compose.
- **Tradeoffs:** Pure native performance and lifecycle, but doubles the tech stack and requires significantly more effort to build rich Markdown/code-block/diff rendering. Still requires Android SDK to build the APK.

### Approach 3: PC Daemon serving a PWA via `tailscale serve` (+ optional thin wrapper)
- **How it works:** Daemon serves the web app over HTTPS via `tailscale serve`; installed on Android via Chrome "Add to Home Screen".
- **Tradeoffs:** Zero Android toolchain needed and instant UI updates, but does not produce a standalone APK and offers weaker control over native Android lifecycle/settings.

**Why Approach 1 was chosen:** The user specifically wants an installable APK, has no stack preference, and values efficiency. Approach 1 gives the fastest path to a polished Claude-like chat UI in a real APK using `node`/`java`/`adb` already present on the PC.

## 5. System Architecture

### 5.1 Monorepo Structure
```text
shellgui/
├── packages/
│   ├── shared/     # Shared TypeScript types: REST API, WS events, normalized chat model
│   ├── daemon/     # Node/TS server running on the PC (agent runner, history reader, WS/REST)
│   └── mobile/     # React + Vite + Tailwind + Capacitor Android project
└── docs/
```

### 5.2 PC Daemon (`packages/daemon`)

#### Networking & Security
- Reads config from `~/.config/shellgui/config.json` (auto-created on first run with a cryptographically random 32-byte hex `authToken`).
- Binds to the Tailscale IPv4 address (auto-detected via `tailscale ip -4`, overridable via config/env) and optionally `127.0.0.1` on port `7890` (configurable).
- Every REST request requires `Authorization: Bearer <token>`; WebSocket connections authenticate via query param or initial auth frame before streaming.
- Prints a one-line pairing string (and optional terminal QR code) on startup / via CLI command so the phone can connect in seconds.
- Ships a `systemd --user` service template for running persistently in the background.

#### Agent Adapters
A unified `AgentAdapter` interface normalizes both CLIs into a single event stream and history model:

1. **`AgyAdapter`**
   - **Execution:** Spawns `agy --sandbox --dangerously-skip-permissions --print --input-format stream-json --output-format stream-json` in the target project `cwd`. Passes `--conversation <id>` when resuming an existing conversation.
   - **History & Discovery:** Discovers saved conversations via `agy conversations list --sort age` and reads conversation history from `~/.gemini/antigravity-cli/brain/<id>/.system_generated/logs/transcript.jsonl`.
2. **`ClaudeAdapter`**
   - **Execution:** Spawns `claude --print --input-format stream-json --output-format stream-json --include-partial-messages --permission-mode <mode>` (where `<mode>` is `auto` by default, or `bypassPermissions` / `plan`) in the target project `cwd`. Passes `--resume <id>` when resuming.
   - **History & Discovery:** Discovers saved conversations from `~/.claude/projects/<encoded-cwd>/*.jsonl` and parses past turns into the normalized message model.

*(Builder note: Exact NDJSON schemas emitted by `agy 1.5.30` and `claude 2.1.346` must be verified against live CLI runs during implementation so the event parsers handle every message/tool/error shape accurately.)*

#### Session Lifecycle & Streaming
- **Normalized Event Stream:** Both adapters emit typed events:
  - `session_started` (resolved session/conversation ID)
  - `text_delta` (streaming assistant text)
  - `thinking_delta` (optional collapsible reasoning block)
  - `tool_use` (tool id, name, input summary/payload)
  - `tool_result` (tool id, status, output)
  - `turn_complete` (usage/cost if available, final status)
  - `error` (human-readable error message)
- **Process Ownership & Reconnect Buffer:**
  - The daemon keeps an in-memory ring/event log per active session with monotonic `seq` numbers.
  - If the mobile client disconnects and reconnects with `?sinceSeq=N`, the daemon replays missed events immediately and resumes live streaming.
  - Closing the app does not terminate a running turn.
- **Cancellation:** `POST /api/sessions/:id/cancel` sends `SIGINT` (escalating to `SIGTERM` after timeout) to the running agent process.

#### REST & WebSocket Surface
- `GET /api/health` — connectivity & version check (authenticated).
- `GET /api/projects` — list project directories under `projectsRoot` (default `/home/francesco/Progetti`).
- `GET /api/conversations?agent=agy|claude&project=<path>` — list recent conversations (merged or filtered).
- `GET /api/conversations/:agent/:id` — fetch normalized message history for a conversation.
- `POST /api/sessions` — start a new session or attach/resume an existing one (`agent`, `cwd`, optional `conversationId`, optional `permissionMode` / `model`).
- `POST /api/sessions/:id/messages` — send a user prompt to the session.
- `POST /api/sessions/:id/cancel` — abort the currently running turn.
- `WS /api/sessions/:id/stream?sinceSeq=0` — live normalized event stream for the session.

### 5.3 Mobile App (`packages/mobile`)

#### Core Screens
1. **Connection Setup Screen:**
   - Configure PC Tailscale host/IP, port, and auth token (supports pasting the daemon's pairing URI).
   - "Test Connection" button with clear status feedback (e.g., Tailscale unreachable vs invalid token vs connected).
   - Stored persistently on device (Capacitor Preferences).
2. **Sessions Home / Drawer:**
   - List of recent conversations across `agy` and `claude`, showing agent badge, project folder name, title/preview, relative time, and a live "Running" pulse indicator for active turns.
   - Quick filter chips (`All`, `agy`, `claude`) and search/filter by project.
   - Primary **"New Chat"** button opening a bottom sheet to select:
     - Agent (`agy` or `claude`)
     - Project directory (from PC's `/api/projects`)
     - Mode (for `claude`: `auto` default, `bypassPermissions`, or read-only `plan`; for `agy`: defaults to `--sandbox --dangerously-skip-permissions`, optional model/effort)
3. **Chat Screen (Claude-app inspired):**
   - Header: conversation title, agent + project badge, connection status dot, menu to switch sessions.
   - Message list:
     - User messages in clean right-aligned bubbles.
     - Assistant messages full-width with crisp Markdown rendering, horizontal-scrollable syntax-highlighted code blocks with one-tap **Copy**, and collapsible **Tool Call** cards (collapsed by default showing icon + tool name + short target, expandable to inspect args/output).
     - Collapsible "Thinking" block if emitted by the agent.
   - Live streaming auto-scroll (pauses auto-scroll if user scrolls up to read).
   - Bottom composer: multiline auto-growing text input, Send button, and Stop button when a turn is running.
   - Reconnect banner if Tailscale/network drops, with automatic exponential-backoff reconnect and `sinceSeq` catch-up.

### 5.4 APK Build & Distribution
- Capacitor Android project configured with `cleartext` traffic allowed for Tailscale private IPs (`100.64.0.0/10` / `*.ts.net`) since Tailscale already encrypts all traffic end-to-end with WireGuard.
- Build script in root `package.json` builds `mobile`, runs `npx cap sync android`, and compiles `assembleDebug` APK ready for `adb install`.

## 6. Decisions Made vs. Left to the Builder

### Decided by User
- Scope: Start new sessions and resume existing conversations (no live `tmux` TUI takeover in v1).
- Agents: `agy` (defaulting to `--sandbox --dangerously-skip-permissions`) and `claude` (non-interactive tool permissions in v1: `auto` default, plus `bypassPermissions` and read-only `plan`, with normal multi-turn conversational Q&A working for both agents).
- Architecture: PC daemon + React/Tailwind mobile UI packaged as Android APK via Capacitor (Approach 1).
- UI style: Chat-first like Claude's remote sessions app, not a terminal emulator.

### My Calls (for User to Confirm)
- **Transport security:** HTTP/WS over Tailscale WireGuard tunnel + Bearer token auth (no self-signed TLS certs to manage on Android).
- **Claude default permission mode:** Default to `auto` in the new-chat sheet, with one-tap options for `bypassPermissions` or read-only `plan` (avoiding modes like `acceptEdits` that would silently auto-deny Bash tools in non-interactive `--print` mode).
- **Multi-turn Q&A:** Both agents run in multi-turn `stream-json` sessions so any question the agent asks in text (or via structured question payloads) is answered directly via the chat input (or tappable option chips when structured options are present).
- **Projects root:** Default to `/home/francesco/Progetti`, configurable in `~/.config/shellgui/config.json`.
- **Single-turn vs persistent child process:** Keep a persistent `stream-json` child process per active session while open, with automatic respawn via `--resume` if idle-timed-out or daemon restarted.

### Left to the Builder
- Specific Node HTTP/WS libraries (e.g., Fastify or Hono + `ws`) and React state/Markdown libraries (e.g., Zustand, `react-markdown`, `highlight.js`).
- Exact `stream-json` NDJSON parser implementation after inspecting live `agy` and `claude` output samples.
- Exact color palette, icons, and dark/light theme styling.
- Local persistence format for daemon config/session index (JSON vs SQLite).
