# Unified Options & Centered Desktop Popups — Design

## Intent & Why
The current Options menu feels chaotic and repetitive:
- On **Desktop** (`desktop/src/ui.rs`), MCP controls appear 3 times in the same panel (a quick `MCP` pill in the top grid, a `Session MCPs` section with chips, and a `Global MCP Servers` list at the bottom), while global config (`Global Plugins`, `Global MCP Servers`) is mixed inline with per-chat settings across 4 hairline dividers. In addition, Desktop renders `Options` and `Commands` inline below the composer on New Chat and as an anchored popover on Active Chat, inconsistent with the centered `ModelPicker` popup.
- On **Mobile / APK** (`packages/mobile/src/`), New Chat splits options across two views (`Launch options` → `Configure...`), while Active Chat (`ChatSettingsBar`) shows a different, incomplete subset (missing `Preset`, `Safe mode`, and global MCPs/Plugins).

The goal is a **single, clean, intuitive Options layout** that is identical between New Chat and Active Chat and consistent between Desktop and APK, paired with **centered popups** on Desktop for both `Options` and `Commands`.

## Goals
1. **Unified single-page Options layout** shared across:
   - Desktop New Chat & Desktop Active Chat
   - Mobile/APK New Chat & Mobile/APK Active Chat
2. **Eliminate repetition & clutter**:
   - Remove the duplicate `MCP` pill from the top controls grid.
   - Keep a single `MCPs` section for per-session selection (`Default | Off` + server chips).
   - Move `Global Plugins` and `Global MCP Servers` into a single collapsible **`Global defaults`** disclosure at the bottom of the same page (collapsed by default).
   - Remove the separate `Configure...` sub-sheet on Mobile/APK.
3. **Centered popups on Desktop**:
   - Convert both `Options` and `Commands` triggers on Desktop (both New Chat and Active Chat) to open centered `egui::Window` modals with backdrop click + `Esc` dismiss, matching `Modal::ModelPicker`.
4. **Feature parity on APK Active Chat**:
   - Wire `Preset`, `Safe mode`, and collapsible `Global defaults` (Plugins & MCPs) into `ChatSettingsBar` / `ChatScreen` so Active Chat has the exact same Options page as New Chat and Desktop.

## Non-Goals
- Changing daemon wire protocol semantics or adding new agent capabilities beyond existing `createSession` / `updateSession` / `toggleExtension` endpoints.
- Redesigning the `ModelPicker` modal or `Commands` list contents (only the container on Desktop changes to a centered modal).
- Adding responsive desktop-web breakpoints to `packages/mobile`.

## Anti-Goals
- Re-introducing a second screen/sub-sheet (`Configure...`) for MCP or plugin configuration.
- Leaving any duplicate MCP status/toggle control in the top grid.
- Mixing global config toggles inline without a clear collapsed boundary from per-chat settings.

## Constraints
- Backend support (verified in `packages/shared/src/protocol.ts` and `packages/daemon/src/server.ts`):
  - Supported in both `createSession` and `updateSession`: `effort`, `disableSkills`, `safeMode`, `enabledMcps`, plus UI-only `preset` (`full` / `lite` / `custom`) and global `toggleExtension`.
  - `chrome` (Claude only): supported in `updateSession` (Active Chat).
  - `permissionMode` (Claude only): supported in `createSession` (New Chat).
- Running turns on Active Chat lock session option mutations (same guard as today).

## Approaches Considered
1. **Approach A (Selected) — Single clean page + collapsible "Global defaults" section**:
   - Keeps 100% of current controls on one page, eliminates 3× MCP duplication, and visually separates per-chat vs global settings behind a single collapsed disclosure at the bottom.
   - *Trade-off*: 1 extra click when editing global defaults; dramatically cleaner default view.
2. **Approach B — Per-chat only (remove Global Plugins & MCPs from Options)**:
   - Maximum minimalism, but removes quick access to toggling global plugins/MCPs from chat.
3. **Approach C — Two tabs (`Chat` | `Global`) inside the popup**:
   - Avoids vertical growth, but splits the panel into two views instead of a single continuous page.

## Detailed Design

### 1. Unified Options Structure (Desktop & APK, New Chat & Active Chat)
Top-to-bottom layout inside the centered modal (Desktop) or single `BottomSheet` (APK):

1. **Header**: Title (`Options` / `Session options` or `Launch options`) + close button.
2. **Preset row**: `Preset` label + segmented pill `Full | Lite` (+ subtle `Custom` badge only when customized).
3. **Chat controls** (clean stacked rows or compact 2-column grid without MCP pill):
   - `Effort`: current value pill (`Auto` / level), click cycles model-scoped effort levels.
   - `Skills`: On/Off switch.
   - `Safe mode`: On/Off switch.
   - `Chrome` *(Claude active chat only)*: On/Off switch.
   - `Permission mode` *(Claude new chat only)*: `auto` / `bypassPermissions` / `plan` selector *(builder call: kept on both Desktop & APK New Chat for parity, hidden on Active Chat where daemon doesn't support changing it)*.
4. **MCPs (single section)**:
   - Header: `MCPs` + optional count badge (`N selected` when custom) + segmented control `Default | Off`.
   - Wrapped chip list of available MCP servers right below. Clicking any chip toggles that server in the per-session allowlist (auto-switching mode to custom); clicking `Default` clears the session override (`undefined`/`null`); clicking `Off` sets `enabledMcps: []`.
   - On Active Chat (APK), changes apply immediately (or via clean optimistic update matching Desktop, removing the extra `Apply` button friction).
5. **Global defaults (collapsible, closed by default)**:
   - Single disclosure row at the bottom: `Global defaults` (with summary count, e.g. `Plugins & MCPs` + chevron `▸` / `▾`).
   - When expanded inline on the same page:
     - `Global Plugins` toggle list
     - `Global MCP Servers` toggle list
   - Shows loading/error state gracefully when extensions are being fetched.

### 2. Desktop Centered Popups (`desktop/src/ui.rs`)
- Replace inline rendering of `show_home_options` / `show_home_commands` (below New Chat composer) and anchored popovers `chat_options_popover` / `chat_commands_popover` (above Active Chat composer) with centered `egui::Window` modals using the same overlay pattern as `Modal::ModelPicker` (`Order::Foreground`, backdrop dim + click-outside dismiss, `Esc` to close).
- Add modal variants (e.g. `Modal::Options { for_launch: bool }` and `Modal::Commands { for_launch: bool }`), or unify state so only one modal (`ModelPicker`, `Options`, `Commands`) can be open at a time.
- Keep `send_will_insert` behavior for `Commands` (`true` on Home/New Chat; `is_running || !queued_messages.is_empty() || opening_session` on Active Chat).

### 3. Mobile / APK Shared Component (`packages/mobile/src/`)
- Extract a single reusable `OptionsSheet` component (`packages/mobile/src/components/OptionsSheet.tsx`) implementing the exact layout above inside `BottomSheet`.
- Use `OptionsSheet` in:
  - `NewChatPage.tsx` (replacing both the `options` and `configure` sheets).
  - `ChatSettingsBar.tsx` + `ChatScreen.tsx` (wiring `safeMode`, `preset` derivation/apply, and global extensions `listExtensions`/`toggleExtension` so Active Chat has full parity).
  - `NewChatSheet.tsx` (if still reachable from `SessionsScreen`, update it to use the same unified layout / `OptionsSheet`).
- Keep `CommandsSheet.tsx` unchanged in behavior (already a single `BottomSheet`).

### 4. Calls Made by Designer (for user check)
- **`Permission mode` (Claude)**: shown on New Chat (both Desktop and APK) when agent is Claude, hidden on Active Chat since `updateSession` does not support changing it mid-session.
- **`Chrome` (Claude)**: shown on Active Chat (both Desktop and APK) when agent is Claude, matching daemon support.
- **Immediate apply on APK Active Chat MCP chips**: clicking an MCP chip or `Default`/`Off` updates the session immediately (like Desktop) rather than requiring a separate `Apply` button.

## Verification
- `npm test` (Vitest across `@shellgui/shared`, `@shellgui/daemon`, `@shellgui/mobile`, updating/adding tests for the unified `OptionsSheet` in `newChatOptions.test.tsx` and `chatSettingsBar.test.tsx`).
- `npm run build` (TypeScript + Vite build).
- `cargo test` / `cargo check` in `desktop/` for the Rust/egui desktop app.
- Post-merge local build/install per `AGENTS.md` (`npm run build`, `npm run build:apk`, desktop binary if applicable).
