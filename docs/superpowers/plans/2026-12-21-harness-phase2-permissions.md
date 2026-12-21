# Harness phase 2 (#70): unified permission engine — Claude backend

Decisions (user, 2026-12-21):
- Engine now, approval UI later (separate issue + mockup). Until a client can answer,
  `ask` resolves to **deny** with a clear message (flag `interactiveApprovals = false`).
- Default preset: **standard**. `bypassPermissions` becomes the `bypass` preset.

Verified against Claude Code docs (installed CLI 2.1.353):
- `--permission-prompt-tool mcp__helm__approve`: tool returns ONE text block with JSON
  `{"behavior":"allow","updatedInput":{...}}` or `{"behavior":"deny","message":"..."}`.
  Register WITHOUT `outputSchema` (no `structuredContent`).
- `PreToolUse` hooks support `type: "http"` (POST of the hook JSON), `headers` with
  `$VAR` interpolation limited to `allowedEnvVars`, `timeout`, `onFailure: "block"` (>= 2.1.295).
  Response: `{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"allow|deny|ask","permissionDecisionReason":"..."}}`.
  Hook `deny` applies even in `bypassPermissions`.

## Policy model (`packages/shared/src/permissions.ts`, exported from index)

```ts
export type PermissionEffect = 'allow' | 'ask' | 'deny' | 'allow_session';
export type PermissionPreset = 'standard' | 'strict' | 'bypass';
export interface PermissionRule {
  effect: PermissionEffect;
  tool?: string;     // glob on tool name: 'Bash', 'Edit', 'mcp__*'
  path?: string;     // glob; supports '~/' and '${workspace}/'
  command?: string;  // glob on ONE bash command segment, e.g. 'git push*'
  network?: string;  // glob on host, e.g. '*.github.com'
  reason?: string;
}
export interface PermissionPolicy { preset: PermissionPreset; rules?: PermissionRule[] }
export const DEFAULT_PERMISSION_POLICY: PermissionPolicy = { preset: 'standard' };
```
A rule matches when every field it sets matches. Among matching rules (preset rules + user
rules) the most restrictive wins: `deny > ask > allow_session > allow`. No match -> the preset's default.

## Presets
- **standard**: reads allow; writes inside workspace allow; writes outside workspace, network
  (WebFetch/WebSearch, curl/wget/ssh/scp/rsync, `git push`), destructive commands
  (`rm -rf`, `sudo`, `git push --force`, `git reset --hard`, `chmod -R`, `dd`, `mkfs`) and command
  substitution (`$(`, backticks) -> ask; secrets (`.env*`, `~/.ssh/**`, `~/.aws/**`, `~/.gnupg/**`,
  `*.pem`, `id_*`) -> deny for read and write; default: ask.
- **strict**: reads allow (secrets deny), everything else ask.
- **bypass**: everything allow except the secret deny rules.
- `mcp__helm__*` is always allow (never reaches the prompt tool).

## Engine (`packages/daemon/src/permissions/`) — wave A
- `normalize.ts`: Claude `{tool_name, tool_input}` -> `NormalizedCall`
  `{ tool, kind: 'read'|'write'|'exec'|'network'|'mcp'|'other', paths: string[], commands: string[], hosts: string[] }`.
  Read/Glob/Grep/LS/NotebookRead -> read; Edit/Write/MultiEdit/NotebookEdit -> write;
  Bash -> exec, commands split on `&&`, `||`, `;`, `|`, newline (quotes respected best-effort),
  hosts extracted from URLs in commands; WebFetch -> network (host of url); WebSearch -> network ('*').
  Paths resolved against cwd, `~` expanded, normalized.
- `presets.ts`: preset -> `{ rules, defaultEffect }`.
- `engine.ts`: `evaluate(policy, call, ctx: { workspace, home }, grants: SessionGrants) => { effect: 'allow'|'ask'|'deny', reason, sessionGrantKey? }`.
  `allow_session` -> `allow` if the grant key is in `grants`, otherwise `ask` with `sessionGrantKey`.
  Glob matching via `node:path` `matchesGlob` (Node >= 22; no new dependency).
- `grants.ts`: `SessionGrants` in-memory per sessionId (`has/add/clear`).
- Unit tests: `packages/daemon/test/permissions.test.ts` (presets, precedence, bash splitting,
  secrets, outside-workspace writes, allow_session).

## Claude integration — wave B (parallel to A, codes against the interface above)
- `helmMcp/host.ts`:
  - new tool `approve({tool_name, input, tool_use_id?})`, no outputSchema. Evaluates the policy
    for the session; `allow` -> `{"behavior":"allow","updatedInput":input}`; `deny` -> deny JSON;
    `ask` -> if `interactiveApprovals` is false, deny with
    "Helm policy requires approval for <tool>; interactive approvals are not available yet."
    otherwise reuse `ask()` (approval kind) and on approval with `sessionGrantKey` add the grant.
  - new route `POST /hooks/pre-tool-use` authenticated with the same per-session bearer token,
    body = Claude hook JSON (`tool_name`, `tool_input`, `cwd`), returns `hookSpecificOutput`.
    `ask` is returned as `ask` (Claude then calls the prompt tool).
  - `registerSession(sessionId, { policy, workspace })` stores policy per session; grants cleared on unregister.
- `adapters/claudeAdapter.ts`: add `--permission-prompt-tool mcp__helm__approve` when helm is on.
  Mode mapping: preset `bypass` -> `--permission-mode bypassPermissions`; `plan` -> `plan`;
  otherwise `default`. Child env gets `HELM_HOOK_TOKEN`.
- `extensions.ts` `buildClaudeSessionSettings`: add
  `hooks.PreToolUse = [{ matcher: '*', hooks: [{ type: 'http', url, timeout: 30, onFailure: 'block', headers: { Authorization: 'Bearer $HELM_HOOK_TOKEN' }, allowedEnvVars: ['HELM_HOOK_TOKEN'] }] }]`
  and `httpHookAllowedEnvVars: ['HELM_HOOK_TOKEN']`. **In safeMode the hooks are still injected**
  (settings containing only the hooks).
- Policy source: `DaemonConfig.permissions?: PermissionPolicy` (default `DEFAULT_PERMISSION_POLICY`).
  Existing `permissionMode` from the UI maps: `bypassPermissions` -> preset `bypass`;
  `auto` -> config policy; `plan` -> config policy + plan mode. No UI changes.
- Shared event `permission_decided { tool, effect, reason, source: 'policy'|'user'|'fallback' }`
  emitted for deny/ask outcomes only (goes to HarnessEvent log).
- Tests: update `adapters.test.ts`, `extensions.test.ts`, `helmMcp.test.ts` (approve tool JSON shape,
  no structuredContent, hook route auth + decisions, ask fallback deny).

## Out of scope
Approval UI (new issue), Codex/OpenCode/agy (#73), per-project policy editing UI.
