# Unified Options & Centered Desktop Popups — Implementation Plan

**Goal:** Unify the Options menu into a clean, non-repetitive single-page layout across New Chat and Active Chat on both Desktop (Rust/egui) and Mobile/APK (React/Capacitor), and convert Desktop `Options` and `Commands` into centered popups matching `ModelPicker`.

**Architecture:** Two strictly disjoint UI workstreams sharing the existing daemon protocol (`createSession`, `updateSession`, `listExtensions`, `toggleExtension`):
1. `desktop/` (Rust/egui): Centered modals for `Options` and `Commands` + streamlined `draw_unified_options_body`.
2. `packages/mobile/` (React + Tailwind + Vitest): Single reusable `OptionsSheet` component shared by `NewChatPage`, `ChatSettingsBar` (`ChatScreen`), and `NewChatSheet`.

**Spec:** `docs/superpowers/specs/2026-12-19-unified-options-redesign-design.md`

## Global Constraints
- Single-page Options layout everywhere (no `Configure...` sub-sheet).
- No duplicate `MCP` pill in the top controls grid — MCPs appear once for session selection (`Default | Off` + chips) and global defaults live inside a collapsed-by-default `Global defaults` disclosure at the bottom.
- `Permission mode` (Claude only): New Chat only (both Desktop and APK).
- `Chrome` (Claude only): Active Chat only (both Desktop and APK).
- Running turns on Active Chat must keep session option mutations locked while still allowing modal/sheet close.
- No changes to daemon protocol required; preserve all existing keyboard shortcuts (`Esc` dismiss, etc.) and accessibility attributes.

## Review Focus
- Active chat busy/running state: ensure Controls are locked while a turn is running, and closing the modal/sheet still works.
- Global defaults toggle: ensure toggling a global plugin/MCP calls `toggleExtension` without corrupting per-session `enabledMcps` overrides, and stays collapsed by default when reopening Options.
- Preset ↔ Custom derivation: switching `Full`/`Lite` updates Skills, Safe mode, and MCPs consistently; manually toggling any individual option reflects `Custom`.
- Desktop mutual exclusion: opening `ModelPicker`, `Options`, or `Commands` closes any other open modal, and clicking outside or pressing `Esc` closes it cleanly.
- APK Active Chat immediate MCP apply: clicking a chip or `Default`/`Off` immediately calls `updateSession` without needing an `Apply` button, while handling saving/error state cleanly.

---

### Task 1: Desktop Centered Modals & Streamlined Options (`desktop/`)
**Owned files:** `desktop/src/**` (strictly no edits outside `desktop/`).

- [ ] Add centered modal variants (`Modal::Options { for_launch: bool }` and `Modal::Commands { for_launch: bool }`, or equivalent) in `desktop/src/state.rs` / `desktop/src/ui.rs`, replacing `show_home_options`, `show_home_commands`, `show_chat_options`, and `show_chat_commands` inline/popover rendering with centered `egui::Window` popups matching `Modal::ModelPicker` (backdrop dim, click-outside dismiss, `Esc` dismiss, `Order::Foreground`).
- [ ] Refactor `draw_unified_options_body` in `desktop/src/ui.rs`:
  - Remove the duplicate `MCP` pill from the top grid.
  - Keep `Preset` (`Full | Lite`, conditional `Custom` badge).
  - Keep `Effort`, `Skills`, `Safe mode`, optional `Chrome` (Claude active chat), and add `Permission mode` (`auto` / `bypassPermissions` / `plan`) for Claude new chat (`for_launch && agent == Agent::Claude`).
  - Keep the single `MCPs` section (`Default | Off` + server chips).
  - Wrap `Global Plugins` and `Global MCP Servers` inside a single collapsible `Global defaults` disclosure (collapsed by default).
- [ ] Preserve `Commands` behavior (`send_will_insert` = `true` on Home, `is_running || !queued_messages.is_empty() || opening_session` on Active Chat).
- [ ] Update/add Rust unit tests and run `cargo test` + `cargo check` in `desktop/`.

### Task 2: Mobile/APK Unified `OptionsSheet` (`packages/mobile/`)
**Owned files:** `packages/mobile/src/**`, `packages/mobile/test/**` (strictly no edits outside `packages/mobile/`).

- [ ] Create `packages/mobile/src/components/OptionsSheet.tsx` implementing the unified single-page layout inside `BottomSheet`:
  - `Preset` (`Full | Lite`, conditional `Custom` badge)
  - Chat controls (`Effort`, `Skills`, `Safe mode`, optional `Chrome` for Claude active chat, optional `Permission mode` for Claude new chat) — no duplicate `MCP` pill
  - Single `MCPs` section (`Default | Off` + server chips; immediate apply on active chat)
  - Collapsible `Global defaults` disclosure (closed by default) expanding inline to show `Global Plugins` and `Global MCP Servers`
- [ ] Wire `OptionsSheet` into `packages/mobile/src/screens/NewChatPage.tsx` (remove `'configure'` sheet and old inline launch options JSX).
- [ ] Wire `OptionsSheet` into `packages/mobile/src/components/ChatSettingsBar.tsx` and `packages/mobile/src/screens/ChatScreen.tsx` (add `safeMode`, `preset` derivation/apply, and global extensions `listExtensions`/`toggleExtension` parity; remove `Apply` button friction for MCPs).
- [ ] Update `packages/mobile/src/components/NewChatSheet.tsx` to use the same unified `OptionsSheet` (no `Configure...` sub-view).
- [ ] Update & add Vitest tests in `packages/mobile/test/` (`newChatOptions.test.tsx`, `chatSettingsBar.test.tsx`, `desktopLayout.test.tsx`, `sessions.test.tsx`) covering all Review Focus cases.
- [ ] Run `npm test` and `npm run build`.
