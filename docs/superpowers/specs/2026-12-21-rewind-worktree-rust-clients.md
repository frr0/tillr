# Checkpoint rewind + worktree UI — Helm Desktop (egui) & LazyHelm (ratatui)

Remaining client work for #71 (daemon: #91, web/APK: #92). Two PRs, one per client.

## Shared behaviour (both clients)

- API: `GET /api/sessions/:id/checkpoints`, `POST /api/sessions/:id/rewind {seq}`,
  `POST /api/sessions` with `worktree: true` (response `worktreePath`, `worktreeBranch`).
- Turn → checkpoint mapping: checkpoint `seq` = stream seq of the turn's `user_message`.
  Keep a `msg_id → seq` map, filled in the dedup branch too (optimistic/history messages).
  History fallback: match `label` (normalized prompt) + `createdAt` within 2 min, like mobile.
- Confirmation copy matches mobile: "Rewind to this turn?", file list (or "No changed files
  reported."), "Conversation: rewound too" (Claude) / "Files only — the conversation continues",
  "A safety snapshot is taken first.", buttons Cancel / Rewind ("Rewinding…").
- Result: if `conversationRewound`, drop messages from that user turn on and put `prompt`
  back in the composer. Notice: `[Files only · ]↺ Rewound to turn {seq} · N file(s) restored`.
  Then reload checkpoints.
- 409 → "Can't rewind while the agent is working. Wait for the turn to finish."
- New `Rewound` stream event parsed; if it did not come from this client (no pending
  rewind), show the notice and reload history. Deduplicate against the HTTP response.
- Controls hidden when the checkpoint list is empty or the call fails (not a git repo).
  Disabled while a turn or a rewind is running.
- Worktree: one-shot "Isolated worktree" toggle, new chats only (not reopen). When set, the
  chat header shows the branch (`helm/<id>`).

## Helm Desktop (egui)

```
┌ Chat ─────────────────────────────────────────── ⎇ helm/ab12cd ┐
│                         ┌──────────────────────────────┐        │
│                         │ refactor the parser          │        │
│                         └──────────────────────────────┘        │
│                                       ↺ Rewind · 3 files  (on hover)
│  assistant: done, changed parser.rs …                           │
│  ── ↺ Rewound to turn 42 · 3 file(s) restored ──                │
└─────────────────────────────────────────────────────────────────┘

        ┌ Rewind to this turn? ─────────────────┐
        │ Files to restore                      │
        │   src/parser.rs                       │
        │   src/lexer.rs  …                     │
        │ Conversation: rewound too             │
        │ A safety snapshot is taken first.     │
        │                  [Cancel]  [Rewind]   │
        └───────────────────────────────────────┘
```

- Hover action under user bubbles that have a checkpoint (plus a right-click "Rewind to here").
- New `Modal::Rewind` built from the existing modal helpers. Esc/Cancel close it, Enter confirms.
- Options panel (new chat only): an "Isolated worktree" row with `draw_toggle_switch`, next to Safe mode.
- Header chip `⎇ <branch>` when the session has a worktree.

## LazyHelm (ratatui)

```
 you ↺ ▸ refactor the parser                       (↺ = has checkpoint)

┌ Rewind — pick a turn ──────────────────────────┐
│ ▸ #42  16:03  refactor the parser     3 files  │
│   #37  15:58  add tests               1 file   │
│   #30  15:51  init project            —        │
│                     ↑↓ select · Enter · Esc    │
└────────────────────────────────────────────────┘
┌ Rewind to this turn? ──────────────────────────┐
│ Files to restore: src/parser.rs, src/lexer.rs… │
│ Files only — the conversation continues        │
│ A safety snapshot is taken first.              │
│                 y/Enter Rewind · n/Esc Cancel  │
└────────────────────────────────────────────────┘
```

- No message cursor today, so the entry point is the `/rewind` command, which opens a list
  popup with the newest checkpoint first, then a confirmation popup.
- User lines that have a checkpoint get a `↺` marker.
- Options popup: a "Worktree" toggle, shown only for drafts and sent in the draft's `create_request`.
- Header/status bar shows `⎇ <branch>` when set.

## Acceptance criteria

1. On a git-repo session, only the user turns that have a checkpoint offer rewind (desktop: hover/right-click; TUI: `/rewind` list + `↺` marker).
2. The confirmation shows the files and the Claude vs files-only line. Cancel does nothing.
3. Confirming calls the API. On Claude the messages are truncated and the prompt is back in the composer. The notice appears and checkpoints reload.
4. During a running turn the controls are disabled. A 409 shows the mobile message.
5. Outside a git repo no rewind controls appear and there are no error toasts.
6. The worktree toggle on a new chat creates the session with `worktree: true`. The header shows the branch. The toggle resets afterwards and is absent on reopen.
7. A `rewound` event from another client (e.g. APK) is reflected without duplicate notices.
8. Unit tests cover the mapping (incl. dedup + history fallback), request building with `worktree`, result handling (truncate vs files-only), and parsing of `Rewound`.
9. `cargo fmt --check`, `cargo clippy --all-targets --locked -D warnings` and `cargo test --locked` are green per crate.
