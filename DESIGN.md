# tillr design system

How tillr should look on every client: desktop (egui), TUI (ratatui), mobile (React) and the browser extension. `AGENTS.md` covers how to build the project; this file covers how it looks.

The visual language is adapted from the [Raycast analysis](https://github.com/VoltAgent/awesome-design-md/tree/main/design-md/raycast) in [awesome-design-md](https://github.com/VoltAgent/awesome-design-md) (MIT). Where the two differ, this file wins. tillr is not affiliated with Raycast.

## Principles

1. **Near-black and quiet.** Surfaces are neutral. Depth comes from small surface steps and hairline borders, not from gradients or glows.
2. **Monochrome actions.** The primary action is a white pill with dark text (a near-black pill with white text in the light theme). Use at most one per view.
3. **Colour carries meaning.** Colour is reserved for status, agent identity, and terracotta links and headings. It is never decoration.
4. **One set of tokens.** Views use tokens, never literal colours or radii.

## Colours

| Token | Value | Light | Use |
|---|---|---|---|
| `bg-base` | `#07080a` | `#ffffff` | Main canvas |
| `bg-sidebar` | `#0d0d0d` | `#f7f7f8` | Sidebar, TUI popups |
| `bg-subtle` | `#0d0d0d` | `#f7f7f8` | Thinking and tool disclosures |
| `bg-code` | `#0d0d0d` | `#f7f7f8` | Code blocks |
| `bg-code-header` | `#121212` | `#f0f0f2` | Code block header |
| `bg-surface` | `#121212` | `#f7f7f8` | Cards, composer, modals |
| `bg-elevated` | `#1c1d1f` | `#ececee` | Hover, user bubble, inline code |
| `border` | `#242728` | `#dcdee0` | Default hairline |
| `border-strong` | `#3a3d3f` | `#b9bcbf` | Modals, hovered controls, tables |
| `text-primary` | `#f4f4f6` | `#07080a` | Titles, active items |
| `text-body` | `#cdcdcd` | `#2f3031` | Body copy |
| `text-muted` | `#9c9c9d` | `#545557` | Secondary labels |
| `text-dim` | `#838486` | `#636466` | Hints, timestamps |
| `accent` | `#ffffff` | `#07080a` | Primary action fill, active stroke |
| `accent-hover` | `#e8e8e8` | `#2f3031` | Primary action, hovered or pressed |
| `accent-soft` | `#242728` | `#e4e5e7` | Selected row, tab or neutral fill |
| `on-accent` | `#07080a` | `#ffffff` | Text and icons on `accent`; same value as `bg-base`, which the Rust clients reuse |

`Value` is the dark theme; `Light` is used only where there is a light theme. In both themes, every text token reaches at least 4.5:1 contrast on every `bg-*` surface above. On `accent-soft`, use `text-muted` or brighter. Raycast's own dimmest grey (`#6a6b6c`) does not, which is why `text-dim` is lighter. Check the ratio before changing any of these values.

### Brand

| Token | Value | Light | Use |
|---|---|---|---|
| `text-accent` | `#d97757` | `#a8452a` | Links and Markdown headings |
| `brand-gold` | `#e5c07b` | `#e5c07b` | Logo crossbar only |

### Status

| Token | Value | Light | Use |
|---|---|---|---|
| `success` | `#7fb59a` | `#3f6b57` | Done, connected, healthy quota |
| `warning` | `#cdb27a` | `#75592c` | Waiting for the user, low quota |
| `danger` | `#cf8a86` | `#97484a` | Errors, destructive actions, exhausted quota |

Status colours are deliberately desaturated so percentages and dots stay readable without glowing. Use these three values only: no brighter or softer variants.

Never rely on colour alone: pair status colours with a label or an icon. Show a status as a small coloured dot next to neutral text; percentages may take the colour themselves. Do not tint whole cards, banners or chips.

### Agents

Agent colours identify the agent and nothing else. They are defined next to the other tokens in each client's theme and must match across clients.

### Light theme

Only the browser extension has a light theme. It follows the system setting, takes its colours from the `Light` column and keeps the same roles, radii and status meanings.

## Radii

| Token | Value | Use |
|---|---|---|
| `pill` | fully round | Buttons, chips and switches only |
| `field` | 8 px | Single-line inputs, selects, selectable rows in lists and menus |
| `box` | 12 px | Boxes inside a modal or card, popups, text areas, previews, code blocks |
| `card` | 20 px | Modals, the composer, cards placed directly on the canvas |
| `check` | 3 px (desktop) | Desktop only: checkbox squares, so they do not read as radio buttons |

Do not add other radii. Radii shrink as elements nest: `card`, then `box`, then `field`. Never put a `card` inside a `card`, or a `pill` row inside a `box`. The TUI has no radii.

## Typography

- Use the system sans font for the interface and the system monospace font for code, paths and commands.
- Desktop sizes: heading 18, body 14, button 13, code 12.8, small 11.5.
- Build hierarchy with weight and text tokens before adding a new size.

## Components

- **Primary button:** `accent` fill, `on-accent` text, `pill`.
- **Secondary button:** transparent or `bg-surface`, `border` hairline, `text-body`; `bg-elevated` on hover.
- **Destructive button:** `danger` text or tinted fill, never solid white.
- **Field and select:** `bg-elevated` fill, `field` radius, no border at rest, `border-strong` on hover, `accent` stroke on focus, `text-dim` placeholder. Never fill a field with `bg-base`. The composer is the exception: it is a `card`.
- **Selectable row:** `field` radius; `accent-soft` fill when selected, `bg-elevated` on hover, no outline except for keyboard focus.
- **Chip:** `bg-elevated` fill, `text-muted` text, `pill`, no border. Chips are always neutral, including agent and issue chips.
- **Settings list:** one column, label (and optional hint) on the left, control on the right. On/off choices use a switch.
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

All clients use these tokens, and tests in the desktop, mobile and extension packages reject new literal values.
