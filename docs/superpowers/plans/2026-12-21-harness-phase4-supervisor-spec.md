# Harness phase 4 (#72): supervisor outer loop — spec & mockup

Status: APPROVED 2026-12-21. Desktop + APK share `packages/mobile`.

## Behaviour

1. Checks are configured **per project** and stored by the daemon in
   `~/.config/shellgui/verify.json` (keyed by project path, atomic write like `projectPins.ts`).
   Nothing is written into the repo.
2. Auto-suggest: if the project has a `package.json`, suggest the `test`, `lint`, `typecheck`
   and `build` scripts that exist (`npm run <x>`). Otherwise leave the list empty and let the user type commands.
3. The supervisor is enabled **per session** (toggle). The default comes from the project setting.
   Toggling it does **not** restart the CLI process, unlike other session flags.
4. On `turn_complete`, if the session is enabled, the turn changed files (checkpoint `filesChanged`,
   or always when checkpoints are off), and the session is not rewinding:
   - run the checks in sequence in the session cwd (worktree included);
   - timeout 10 min per check;
   - keep the last ~4 KB of output, ANSI stripped;
   - the first failure stops the remaining checks.
5. If a check fails and the budget allows another attempt, the supervisor sends a follow-up via `enqueueMessage`:
   `Verification failed (attempt n/N):\n$ <cmd> (exit X)\n<tail>\nFix the errors and keep the change minimal.`
   The follow-up shows in chat as a "supervisor" message, not a user message.
6. The supervisor stops (**gave_up**) when any of these holds:
   - max retries reached (default 3, range 1–10);
   - quota budget: Claude/agy `fiveHourRemaining` < threshold (default 15%). For opencode/codex there is no quota signal, so only max retries applies;
   - stall:
     - same failure twice in a row (same command and same normalized output tail), or
     - a fix turn that changes no files, or
     - a turn with no events for > 10 min (watchdog on `lastActivityAt`);
   - the user sends a message or presses Stop (the user takes over and the cycle resets).
7. A new user prompt starts a fresh cycle (attempt counter = 0).
8. A `verification` event goes on the stream:
   `{type:'verification', phase:'running'|'passed'|'failed'|'gave_up'|'skipped', attempt, maxRetries, reason?, results:[{command, exitCode, durationMs, outputTail}]}`.
   It is buffered, replayed on reconnect, and written to the harness log.
9. A push notification is sent only on `gave_up` and on `passed` after ≥1 retry.

Core rule unchanged: everything goes through the official CLI (resume of the same session); no tokens or proxying.

## Mockup — chat (desktop and APK)

```
┌───────────────────────────────────────────────┐
│ ‹ shellgui · claude · opus          ⚙  ■ Stop │
├───────────────────────────────────────────────┤
│ 🤖 …I updated the parser and its tests.        │
│                                               │
│ ┌ ✔ Verification passed ─────────── 1/3 ─────┐│   collapsed card
│ │ npm test 12s ✔ · npm run lint 4s ✔         ││   tap = expand
│ └────────────────────────────────────────────┘│
│                                               │
│ ┌ ✖ Verification failed ─────────── 1/3 ─────┐│
│ │ npm test  exit 1  9s                     ▾ ││
│ │ ┌─────────────────────────────────────────┐││   expanded: output tail
│ │ │ FAIL src/parser.test.ts > handles ...  │││   monospace, scrollable
│ │ │ expected 3, received 2                 │││
│ │ └─────────────────────────────────────────┘││
│ │ ↻ Sent to the agent (attempt 2/3)          ││
│ └────────────────────────────────────────────┘│
│ 🛡 Supervisor: Verification failed (2/3)…      │   follow-up message
│ 🤖 …fixed off-by-one.                          │   (distinct style)
│ ┌ ⏳ Verifying… npm test ─────────── 2/3 ─────┐│   live, spinner
│ │                              [ Cancel ]    ││
│ └────────────────────────────────────────────┘│
│                                               │
│ ┌ ⚠ Supervisor stopped: quota 12% < 15% ─────┐│   gave_up
│ │ [ Retry now ]   [ Show output ]            ││
│ └────────────────────────────────────────────┘│
├───────────────────────────────────────────────┤
│ [🛡 Verify 2/3] [opus ▾] [perm ▾]  Message… ➤ │   chip in ChatSettingsBar
└───────────────────────────────────────────────┘
```

On the APK the card takes the full width. The output tail expands into a bottom sheet with
horizontal scrolling, so it does not stretch the chat.

## Mockup — Options sheet (new chat + chat in progress)

```
┌ Options ────────────────────────────────────┐
│ …model, permissions, worktree (existing)…   │
│ ─────────────────────────────────────────── │
│ Verification after each turn        [ ON ]  │
│   Checks (project: shellgui)        Edit ›  │
│     npm test · npm run lint · npm run build │
│   Max retries                     [ 3  ▾]   │
│   Stop when 5h quota below        [15% ▾]   │
└─────────────────────────────────────────────┘

Edit › (sub-sheet)
┌ Verification checks · shellgui ─────────────┐
│ ☑ npm test            (suggested)    ≡  ✕   │   reorder / remove
│ ☑ npm run lint        (suggested)    ≡  ✕   │
│ ☐ npm run build       (suggested)    ≡  ✕   │
│ + Add command  [ cargo test           ]     │
│ ☐ Enable by default for new chats           │
│                         [ Cancel ] [ Save ] │
└─────────────────────────────────────────────┘
```

## Acceptance criteria

- **AC1** With no checks configured, the toggle is disabled and shows "Configure checks". No `verification` event is emitted.
- **AC2** A turn that changes files with the supervisor ON shows the "Verifying…" card, then "passed" or "failed", on both desktop and APK. A turn without file changes emits `skipped` (hidden in the UI).
- **AC3** Failure + budget available → exactly one follow-up in the same CLI session (same `conversationId`), with the command, exit code and output tail. The counter increments.
- **AC4** Retries stop at max retries, at the quota threshold (claude/agy), and on stall (repeated identical error / no file changes / 10-min watchdog). Each stop shows a `gave_up` card with the reason and sends a notification.
- **AC5** A user message, Stop, or a rewind during the cycle cancels pending checks (no orphan check processes) and resets the counter.
- **AC6** Toggling the supervisor during a chat does not restart the CLI process.
- **AC7** After a WebSocket reconnect (APK in background), the cards are rebuilt from replay with the correct state.
- **AC8** Check config persists across daemon restarts. Suggestions come from `package.json` scripts.
- **AC9** Vitest: daemon supervisor (pass, fail→retry, max retries, quota, stall, cancel), verify store, shared types. Mobile: card component and the reducer branch. `npm run build` and `npm test` are green.

## Proposed PR split

1. **Daemon + shared**: supervisor, verify store, `verification` event, `GET/PUT /api/projects/verify`, `PATCH` session flag.
2. **Mobile UI**: cards, chip, options, checks editor.
