# tillr design system

How tillr should look on every client: desktop (egui), TUI (ratatui), mobile (React) and the browser extension. `AGENTS.md` covers how to build the project; this file covers how it looks.

The visual language is adapted from the [Raycast analysis](https://github.com/VoltAgent/awesome-design-md/tree/main/design-md/raycast) in [awesome-design-md](https://github.com/VoltAgent/awesome-design-md) (MIT). Where the two differ, this file wins. tillr is not affiliated with Raycast.

## Principles

1. **Near-black and quiet.** Surfaces are neutral. Depth comes from small surface steps and hairline borders, not from gradients or glows.
2. **Monochrome actions.** The primary action is a white pill with dark text. Use at most one per view.
3. **Colour carries meaning.** Colour is reserved for status, agent identity, and terracotta links and headings. It is never decoration.
4. **One set of tokens.** Views use tokens, never literal colours or radii.

## Colours (dark)

| Token | Value | Use |
|---|---|---|
| `bg-base` | `#07080a` | Main canvas |
| `bg-sidebar` | `#0d0d0d` | Sidebar, TUI popups |
| `bg-subtle` | `#0d0d0d` | Thinking and tool disclosures |
| `bg-code` | `#0d0d0d` | Code blocks |
| `bg-code-header` | `#121212` | Code block header |
| `bg-surface` | `#121212` | Cards, composer, modals |
| `bg-elevated` | `#1c1d1f` | Hover, user bubble, inline code |
| `border` | `#242728` | Default hairline |
| `border-strong` | `#3a3d3f` | Modals, hovered controls, tables |
| `text-primary` | `#f4f4f6` | Titles, active items |
| `text-body` | `#cdcdcd` | Body copy |
| `text-muted` | `#9c9c9d` | Secondary labels |
| `text-dim` | `#838486` | Hints, timestamps |
| `accent` | `#ffffff` | Primary action fill, active stroke |
| `accent-hover` | `#e8e8e8` | Primary action, hovered or pressed |
| `accent-soft` | `#242728` | Selected row, tab or neutral fill |
| `on-accent` | `#07080a` | Text and icons on `accent`; same value as `bg-base`, which the Rust clients reuse |

Every text token reaches at least 4.5:1 contrast on every `bg-*` surface above. On `accent-soft`, use `text-muted` or brighter. Raycast's own dimmest grey (`#6a6b6c`) does not, which is why `text-dim` is lighter. Check the ratio before changing any of these values.

### Brand

| Token | Value | Use |
|---|---|---|
| `text-accent` | `#d97757` | Links and Markdown headings |
| `brand-gold` | `#e5c07b` | Logo crossbar only |

### Status

| Token | Value | Use |
|---|---|---|
| `success` | `#34d399` | Done, connected |
| `warning` | `#fbbf24` | Waiting for the user, low quota |
| `danger` | `#f87171` | Errors, destructive actions |

Never rely on colour alone: pair status colours with a label or an icon.

### Agents

Agent colours identify the agent and nothing else. They are defined next to the other tokens in each client's theme and must match across clients.

### Light theme

Only the browser extension has a light theme. It follows the system setting and keeps the same roles, radii and status meanings.

## Radii

| Token | Value | Use |
|---|---|---|
| `pill` | fully round | Single-row controls: buttons, chips, inputs, menu rows |
| `box` | 12 px | Multi-line boxes: text areas, previews, code blocks, popups |
| `card` | 20 px | Cards, modals, the composer |
| `check` | 3 px | Desktop only: checkbox squares, so they do not read as radio buttons |

Do not add other radii. A pill radius on a multi-line box turns it into an oval; use `box`. The TUI has no radii.

## Typography

- Use the system sans font for the interface and the system monospace font for code, paths and commands.
- Desktop sizes: heading 18, body 14, button 13, code 12.8, small 11.5.
- Build hierarchy with weight and text tokens before adding a new size.

## Components

- **Primary button:** `accent` fill, `on-accent` text, `pill`.
- **Secondary button:** transparent or `bg-surface`, `border` hairline, `text-body`; `bg-elevated` on hover.
- **Destructive button:** `danger` text or tinted fill, never solid white.
- **Card and modal:** `bg-surface`, one hairline, `card` radius. Only floating elements cast a shadow.
- **Code block:** `bg-code`, `border` hairline, `box` radius.

## Where tokens live

| Client | File |
|---|---|
| Desktop | `desktop/src/theme.rs` |
| TUI | `tui/src/theme.rs` |
| Mobile | `packages/mobile/src/index.css` |
| Extension | `packages/extension/src/index.css` |

When a token changes, update this file and all four clients together. Literal colours are allowed only for terminal ANSI palettes and logos.

Only the extension still contains literal values from before this file. Replace them when you touch that code, and do not add new ones.
