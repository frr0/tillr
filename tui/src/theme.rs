//! Central color palette (warm Helm palette from the mobile APK, `packages/mobile`).

use ratatui::style::Color;

pub const BG_BASE: Color = Color::Rgb(23, 23, 21); // #171715
pub const BG_SURFACE: Color = Color::Rgb(33, 32, 30); // #21201e
pub const BG_ELEVATED: Color = Color::Rgb(42, 41, 38); // #2a2926
pub const BG_CODE: Color = Color::Rgb(15, 15, 14); // #0f0f0e (APK CodeBlock)
pub const BG_INLINE_CODE: Color = Color::Rgb(42, 41, 38); // #2a2926
pub const BORDER: Color = Color::Rgb(54, 53, 49); // subtle white/[0.06] on #171715
pub const BORDER_STRONG: Color = Color::Rgb(62, 60, 56); // code blocks, tables
pub const ACCENT: Color = Color::Rgb(217, 119, 87); // #d97757 Helm terracotta
pub const AGY: Color = Color::Rgb(125, 211, 252); // sky-300 #7dd3fc
pub const OPENCODE: Color = Color::Rgb(110, 231, 183); // emerald-300 #6ee7b7
pub const CODEX: Color = Color::Rgb(16, 163, 127); // #10a37f
pub const CLAUDE: Color = Color::Rgb(232, 150, 122); // #e8967a
pub const TEXT_PRIMARY: Color = Color::Rgb(244, 243, 238); // #f4f3ee
pub const TEXT_BODY: Color = Color::Rgb(236, 235, 230); // #ecebe6
pub const TEXT_MUTED: Color = Color::Rgb(161, 161, 170); // zinc-400
pub const TEXT_DIM: Color = Color::Rgb(113, 113, 122); // zinc-500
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
