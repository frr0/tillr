//! Central color palette, mirroring the desktop GUI (`desktop/src/theme.rs`):
//! dark gray surfaces with a soft yellow accent.

use ratatui::style::Color;

pub const BG_BASE: Color = Color::Rgb(20, 21, 23); // #141517 main chat canvas
pub const BG_POPUP: Color = Color::Rgb(11, 12, 13); // #0b0c0d popups / modals, darker than the canvas
pub const BG_SURFACE: Color = Color::Rgb(43, 44, 48); // #2b2c30 cards / composer / modals
pub const BG_ELEVATED: Color = Color::Rgb(53, 54, 59); // #35363b hover / user bubble
pub const BG_CODE: Color = Color::Rgb(26, 27, 30); // #1a1b1e code blocks
pub const BORDER: Color = Color::Rgb(58, 59, 64); // #3a3b40 subtle separator
pub const BORDER_STRONG: Color = Color::Rgb(74, 75, 82); // #4a4b52 code blocks, tables, modals
pub const ACCENT: Color = Color::Rgb(228, 228, 231); // #e4e4e7 monochrome accent
pub const TEXT_ACCENT: Color = Color::Rgb(229, 192, 123); // #e5c07b soft yellow links/headings/inline code
pub const BRAND_ACCENT: Color = Color::Rgb(229, 192, 123); // #e5c07b Tillr logo crossbar
pub const AGY: Color = Color::Rgb(125, 211, 252); // sky-300 #7dd3fc
pub const OPENCODE: Color = Color::Rgb(110, 231, 183); // emerald-300 #6ee7b7
pub const CODEX: Color = Color::Rgb(16, 163, 127); // #10a37f
pub const COPILOT: Color = Color::Rgb(137, 87, 229); // #8957e5
pub const CLAUDE: Color = Color::Rgb(232, 150, 122); // #e8967a
pub const TEXT_PRIMARY: Color = Color::Rgb(245, 244, 239); // #f5f4ef
pub const TEXT_BODY: Color = Color::Rgb(228, 227, 221); // #e4e3dd
pub const TEXT_MUTED: Color = Color::Rgb(156, 155, 150); // warm zinc-400
pub const TEXT_DIM: Color = Color::Rgb(112, 111, 107); // warm zinc-500
pub const EMERALD: Color = Color::Rgb(52, 211, 153); // emerald-400
pub const EMERALD_SOFT: Color = Color::Rgb(110, 231, 183); // emerald-300
pub const AMBER: Color = Color::Rgb(251, 191, 36); // amber-400
pub const AMBER_SOFT: Color = Color::Rgb(252, 211, 77); // amber-300
pub const AMBER_MUTED: Color = Color::Rgb(138, 110, 48); // #8a6e30 vim INSERT composer border
pub const GRAY_MODE: Color = Color::Rgb(113, 113, 122); // #71717a vim NORMAL composer border
pub const SLATE_MUTED: Color = Color::Rgb(84, 110, 140); // #546e8c chat-focus (j/k scroll) composer border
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
