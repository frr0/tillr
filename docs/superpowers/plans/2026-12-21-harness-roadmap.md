# Helm harness roadmap

Goal: turn Helm from a CLI wrapper into a "harness-ish" control plane that stays within each provider's subscription terms.

## Core rule

When a session runs on a consumer subscription, the model loop stays inside the **official CLI** (`claude -p`, `codex exec`, `agy -p`, `opencode`). Helm owns everything around it, through extension points the CLIs support. A loop driven by Helm itself only runs with API keys (BYOK) or local models.

| Mode | Who runs the loop | Credentials | Use |
|---|---|---|---|
| Managed CLI (default) | official CLI subprocess | the user's own CLI login | daily work on subscriptions |
| Native loop | `AgentLoop` in the daemon | API key or Ollama/vLLM only | full control, pay per token |

## Red lines

- Never read, extract or reuse CLI OAuth tokens (`~/.claude/.credentials.json` etc.).
- Never put a proxy (`ANTHROPIC_BASE_URL` and similar) between a subscription-authenticated CLI and its provider.
- Never offer a hosted or multi-user service backed by someone else's subscription.
- No aggressive fan-out to get around rate limits. Use `quota.ts` as a brake.

## Phases (one PR each, in order)

0. (#68) **Canonical event log**: extend `turnStore.ts` into an append-only `HarnessEvent` log shared by all CLIs. Clients render only `HarnessEvent`. Enables replay, fork and audit.
1. (#69) **`helm-mcp`**: a daemon-hosted MCP server injected into every CLI (`--mcp-config` for Claude, config for the others). Tools: `request_approval`, `checkpoint`, `ask_user`, `delegate`.
2. (#70) **Unified permission engine**: one policy (`allow` / `ask` / `deny` / `allow_session`, by path, command, network) translated per CLI:
   - Claude: `--permission-prompt-tool mcp__helm__approve` + `PreToolUse` hooks via `--settings`.
   - OpenCode: permission config (`opencodePermissions.ts`).
   - Codex: sandbox / approval modes.
   - agy: `--sandbox` only (coarse) until its headless extension points are known.
   Ship Claude first and the other CLIs later (phase 5).
3. (#71) **Checkpoints and rewind**: a git worktree per session, a snapshot on a hidden ref before every turn that changes files, and a rewind that restores disk and conversation together (`--resume` at the right turn).
4. (#72) **Supervisor outer loop**: post-turn verification (tests, lint, build). On failure, resume the same session with the errors, with a max retry count, a quota-aware budget and stall detection.
5. (#73) **Permission engine for Codex, OpenCode and agy**.
6. (#74) **Cross-agent delegation**: the `delegate` tool spawns `codex exec` / `agy -p` / `claude -p` headless in its own worktree, each on the user's own login, and returns only the summary to the caller.
7. (#75) **Native loop (BYOK)**: a `ModelProvider` interface plus `AgentLoop` that reuse the event log and the `helm-mcp` tools. Each session gets a billing mode, so switching from subscription to API key is a setting, not a rewrite.

Phases 0–2 are infrastructure with no UI. Phases 3, 4 and 6 touch the desktop app, the TUI and the APK: agree on mockups and acceptance criteria before implementing them.

## Open questions

- agy headless permissions: print mode has `--mode plan` but no per-call permission hook; ACP exposes `session/request_permission`, which Helm maps to the policy engine. ACP has no `--mode`; asks are rejected under `strict` and temporarily allowed for other presets until an ACP approval UI exists. `--sandbox` remains enabled in both modes.
- Unattended automations: Anthropic currently lets `claude -p` draw from the subscription, but that rule changed and was then paused in June 2026. Keep an API-key fallback in the billing mode.
- Apps built on the Agent SDK with an end user's login are a greyer area than spawning the CLI the user installed. Stay on the CLI.
