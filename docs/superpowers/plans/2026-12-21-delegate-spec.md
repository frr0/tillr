# Harness phase 6 (#74): cross-agent delegation — spec

Approved by the user on 2026-12-21.

## Flow

1. An agent calls the helm-mcp tool `delegate({ agent: "claude" | "codex" | "agy", task: string })`.
2. The daemon checks the brakes (below). On refusal it returns a tool error with a clear reason.
3. The daemon creates a dedicated git worktree from the caller's cwd HEAD: branch `helm/delegate-<id>`, path `<worktreesRoot>/delegate-<id>`.
4. It spawns the official CLI headless in that worktree, with the user's own login (no token reading, no proxy):
   - `claude -p` (stream-json), `codex exec --json`, `agy -p`.
   - The child does NOT get the helm `delegate` tool (no nesting).
5. The tool call blocks (default timeout 10 min, cancellable via MCP signal, UI cancel, or timeout → child killed).
6. The caller receives ONLY: final summary text (last assistant message), status, branch, worktree path, changed files list. Never the transcript.
7. The worktree is never merged automatically. The user can discard it (git worktree remove + branch delete).

## Brakes

- Refuse if `quota.ts` reports < 10% remaining (5h or weekly) for that provider. Codex is not tracked: only concurrency applies.
- Max 1 active delegation per parent session. No nested delegation.
- agy: one call at a time globally, never in parallel.
- Counts toward `maxRunningProcesses`.

## Events (packages/shared protocol)

New `StreamEventPayload` kinds on the PARENT session:
- `delegation_started` { delegationId, agent, task, branch, worktreePath, startedAt }
- `delegation_progress` { delegationId, activity } (throttled, short last-activity line)
- `delegation_finished` { delegationId, status: "done" | "failed" | "cancelled", summary?, error?, changedFiles: string[], endedAt }

Active delegations also appear in the session's subagent list (`SubagentInfo`, name prefixed "delegate").

## REST

- `POST /api/sessions/:id/delegations/:delegationId/cancel`
- `GET /api/sessions/:id/delegations/:delegationId/log` (child transcript, for "View log")
- `GET /api/sessions/:id/delegations/:delegationId/diff` (diff of worktree vs base)
- `DELETE /api/sessions/:id/delegations/:delegationId/worktree` (discard)

## UI

Mobile/APK: `DelegationCard` inline in the caller's chat instead of the generic ToolCallCard:

```
┌─ ⇄ Delegate → codex ─────────── ● running 01:42 ┐
│ "Add tests for quota.ts"                         │
│ worktree: helm/delegate-a1b2                     │
│ ▸ last activity: running vitest…                 │
│                                     [ Cancel ]   │
└──────────────────────────────────────────────────┘
        ↓ when finished
┌─ ⇄ Delegate → codex ──────────────── ✓ done 03:10 ┐
│ Summary: added 4 tests, all green…                 │
│ 3 files changed · helm/delegate-a1b2               │
│ [ View log ]  [ View diff ]  [ Discard worktree ]  │
└────────────────────────────────────────────────────┘
```
Failed state: same layout with ✕ and the reason (quota, limit, CLI error).

Desktop (Rust): equivalent row in the chat view with status, agent, summary and Cancel. Log/diff stay mobile/web only in v1.

## Acceptance criteria

1. The caller receives only the summary, not the child transcript.
2. The child always runs in its own worktree; never auto-merged.
3. Refused below 10% quota (claude, agy); Codex only by concurrency.
4. Max 1 active delegation per session; no nesting.
5. UI cancel, MCP cancel and timeout kill the child process.
6. No OAuth token reading, no proxy; only the installed CLIs.
7. Vitest coverage for daemon and mobile; UI checked on desktop and APK.

## PRs

- (a) daemon: headless runner, events, brakes, worktree removal, REST, tests.
- (b) mobile/APK UI.
- (c) desktop UI.
