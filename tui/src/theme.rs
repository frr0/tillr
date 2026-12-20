//! Central color palette, mirroring the desktop GUI (`desktop/src/theme.rs`):
//! deep neutral obsidian (black & neutral gray, monochrome accents).

use ratatui::style::Color;

pub const BG_BASE: Color = Color::Rgb(10, 10, 11); // #0a0a0b main chat canvas
pub const BG_SIDEBAR: Color = Color::Rgb(17, 17, 19); // #111113 sidebar / status bar
pub const BG_SURFACE: Color = Color::Rgb(23, 23, 26); // #17171a cards / composer / modals
pub const BG_ELEVATED: Color = Color::Rgb(34, 34, 38); // #222226 hover / user bubble
pub const BG_CODE: Color = Color::Rgb(7, 7, 8); // #070708 code blocks
pub const BG_INLINE_CODE: Color = Color::Rgb(35, 34, 32); // #232220 inline code chip
pub const BORDER: Color = Color::Rgb(39, 39, 42); // #27272a subtle separator
pub const BORDER_STRONG: Color = Color::Rgb(63, 63, 70); // #3f3f46 code blocks, tables, modals
pub const ACCENT: Color = Color::Rgb(228, 228, 231); // #e4e4e7 monochrome accent
pub const TEXT_ACCENT: Color = Color::Rgb(217, 119, 87); // #d97757 Helm terracotta links/headings
pub const BRAND_TERRACOTTA: Color = Color::Rgb(217, 119, 87); // #d97757 Helm logo crossbar
pub const AGY: Color = Color::Rgb(125, 211, 252); // sky-300 #7dd3fc
pub const OPENCODE: Color = Color::Rgb(110, 231, 183); // emerald-300 #6ee7b7
pub const CODEX: Color = Color::Rgb(16, 163, 127); // #10a37f
pub const CLAUDE: Color = Color::Rgb(232, 150, 122); // #e8967a
pub const TEXT_PRIMARY: Color = Color::Rgb(245, 244, 239); // #f5f4ef
pub const TEXT_BODY: Color = Color::Rgb(228, 227, 221); // #e4e3dd
pub const TEXT_MUTED: Color = Color::Rgb(156, 155, 150); // warm zinc-400
pub const TEXT_DIM: Color = Color::Rgb(112, 111, 107); // warm zinc-500
pub const EMERALD: Color = Color::Rgb(52, 211, 153); // emerald-400
pub const EMERALD_SOFT: Color = Color::Rgb(110, 231, 183); // emerald-300
pub const AMBER: Color = Color::Rgb(251, 191, 36); // amber-400
pub const AMBER_SOFT: Color = Color::Rgb(252, 211, 77); // amber-300
pub const RED: Color = Color::Rgb(248, 113, 113); // red-400

use crate::protocol::AgentType;

/// Brand color of a subscription.
pub fn agent_color(agent: AgentType) -> Color {
    match agent {
        AgentType::Agy => AGY,
        AgentType::Claude => CLAUDE,
        AgentType::Opencode => OPENCODE,
        AgentType::Codex => CODEX,
    }
}

/// Human-facing product name used on replies.
pub fn agent_display_name(agent: AgentType) -> &'static str {
    match agent {
        AgentType::Agy => "Antigravity",
        AgentType::Claude => "Claude",
        AgentType::Opencode => "OpenCode",
        AgentType::Codex => "Codex",
    }
}
