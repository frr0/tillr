//! Central color palette, mirroring the desktop GUI (`desktop/src/theme.rs`):
//! near-black neutral surfaces, monochrome accent, terracotta links and headings.
//! See `DESIGN.md`.

use ratatui::style::Color;

pub const BG_BASE: Color = Color::Rgb(7, 8, 10); // #07080a main chat canvas
pub const BG_POPUP: Color = Color::Rgb(13, 13, 13); // #0d0d0d popups / modals, slightly lighter than the canvas
pub const BG_SURFACE: Color = Color::Rgb(18, 18, 18); // #121212 cards / composer / modals
pub const BG_ELEVATED: Color = Color::Rgb(28, 29, 31); // #1c1d1f hover / user bubble
pub const BG_CODE: Color = Color::Rgb(13, 13, 13); // #0d0d0d code blocks
pub const BORDER: Color = Color::Rgb(36, 39, 40); // #242728 subtle separator
pub const BORDER_STRONG: Color = Color::Rgb(58, 61, 63); // #3a3d3f code blocks, tables, modals
pub const ACCENT: Color = Color::Rgb(255, 255, 255); // #ffffff monochrome accent
pub const ACCENT_SOFT: Color = Color::Rgb(36, 39, 40); // #242728 selected row / tab
pub const TEXT_ACCENT: Color = Color::Rgb(217, 119, 87); // #d97757 terracotta links/headings/inline code
pub const BRAND_ACCENT: Color = Color::Rgb(229, 192, 123); // #e5c07b Tillr logo crossbar
pub const AGY: Color = Color::Rgb(125, 211, 252); // sky-300 #7dd3fc
pub const OPENCODE: Color = Color::Rgb(110, 231, 183); // emerald-300 #6ee7b7
pub const CODEX: Color = Color::Rgb(16, 163, 127); // #10a37f
pub const COPILOT: Color = Color::Rgb(137, 87, 229); // #8957e5
pub const CLAUDE: Color = Color::Rgb(232, 150, 122); // #e8967a
pub const TEXT_PRIMARY: Color = Color::Rgb(244, 244, 246); // #f4f4f6
pub const TEXT_BODY: Color = Color::Rgb(205, 205, 205); // #cdcdcd
pub const TEXT_MUTED: Color = Color::Rgb(156, 156, 157); // #9c9c9d
pub const TEXT_DIM: Color = Color::Rgb(131, 132, 134); // #838486
pub const EMERALD: Color = Color::Rgb(52, 211, 153); // emerald-400
pub const EMERALD_SOFT: Color = Color::Rgb(110, 231, 183); // emerald-300
pub const AMBER: Color = Color::Rgb(251, 191, 36); // amber-400
pub const AMBER_SOFT: Color = Color::Rgb(252, 211, 77); // amber-300
pub const AMBER_MUTED: Color = Color::Rgb(138, 110, 48); // #8a6e30 vim INSERT composer border
pub const GRAY_MODE: Color = Color::Rgb(113, 113, 122); // #71717a vim NORMAL composer border
pub const RED: Color = Color::Rgb(248, 113, 113); // red-400

use crate::protocol::AgentType;

/// Brand color of a subscription.
pub fn agent_color(agent: AgentType) -> Color {
    match agent {
        AgentType::Agy => AGY,
        AgentType::Claude => CLAUDE,
        AgentType::Opencode => OPENCODE,
        AgentType::Codex => CODEX,
        AgentType::Copilot => COPILOT,
    }
}

/// Secondary text for a list row: `TEXT_DIM` is too faint on the `ACCENT_SOFT` selected fill.
pub fn row_dim(selected: bool) -> Color {
    if selected { TEXT_MUTED } else { TEXT_DIM }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn luminance(c: Color) -> f64 {
        let Color::Rgb(r, g, b) = c else {
            panic!("theme colors are RGB");
        };
        let lin = |v: u8| {
            let s = f64::from(v) / 255.0;
            if s <= 0.04045 {
                s / 12.92
            } else {
                ((s + 0.055) / 1.055).powf(2.4)
            }
        };
        0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b)
    }

    #[test]
    fn text_colors_meet_wcag_aa_on_backgrounds() {
        for fg in [TEXT_PRIMARY, TEXT_BODY, TEXT_MUTED, TEXT_DIM] {
            for bg in [BG_BASE, BG_POPUP, BG_SURFACE, BG_ELEVATED] {
                let (a, b) = (luminance(fg), luminance(bg));
                let ratio = (a.max(b) + 0.05) / (a.min(b) + 0.05);
                assert!(ratio >= 4.5, "{fg:?} on {bg:?}: {ratio:.2}");
            }
        }
        for fg in [TEXT_PRIMARY, TEXT_BODY, row_dim(true)] {
            let ratio = (luminance(fg) + 0.05) / (luminance(ACCENT_SOFT) + 0.05);
            assert!(ratio >= 4.5, "{fg:?} on ACCENT_SOFT: {ratio:.2}");
        }
    }
}
