use egui::{Color32, CornerRadius, FontFamily, FontId, Stroke, Style, TextStyle, Visuals};

/// Exact Helm Android color palette (`packages/mobile`) blended with VS Code desktop ergonomics.
pub const BG_BASE: Color32 = Color32::from_rgb(23, 23, 21); // #171715 main editor/chat canvas
pub const BG_SIDEBAR: Color32 = Color32::from_rgb(27, 26, 24); // #1b1a18 VS Code sidebar
pub const BG_SURFACE: Color32 = Color32::from_rgb(33, 32, 30); // #21201e cards / bars
pub const BG_ELEVATED: Color32 = Color32::from_rgb(42, 41, 38); // #2a2926 user bubble / hover
pub const BG_CODE: Color32 = Color32::from_rgb(15, 15, 14); // #0f0f0e code blocks
pub const BG_CODE_HEADER: Color32 = Color32::from_rgb(27, 27, 25); // #1b1b19 code block header

pub const BORDER: Color32 = Color32::from_rgb(48, 47, 43);
pub const BORDER_STRONG: Color32 = Color32::from_rgb(66, 64, 59);

pub const ACCENT: Color32 = Color32::from_rgb(217, 119, 87); // #d97757 Helm terracotta
pub const ACCENT_SOFT: Color32 = Color32::from_rgba_premultiplied(54, 30, 22, 255);
pub const AGY: Color32 = Color32::from_rgb(125, 211, 252); // sky-300 #7dd3fc
pub const AGY_BG: Color32 = Color32::from_rgb(20, 38, 48);
pub const CLAUDE: Color32 = Color32::from_rgb(232, 150, 122); // #e8967a
pub const CLAUDE_BG: Color32 = Color32::from_rgb(48, 29, 23);

pub const TEXT_PRIMARY: Color32 = Color32::from_rgb(244, 243, 238); // #f4f3ee
pub const TEXT_BODY: Color32 = Color32::from_rgb(236, 235, 230); // #ecebe6
pub const TEXT_MUTED: Color32 = Color32::from_rgb(161, 161, 170); // zinc-400
pub const TEXT_DIM: Color32 = Color32::from_rgb(113, 113, 122); // zinc-500

pub const EMERALD: Color32 = Color32::from_rgb(52, 211, 153);
pub const EMERALD_SOFT: Color32 = Color32::from_rgb(110, 231, 183);
pub const AMBER: Color32 = Color32::from_rgb(251, 191, 36);
pub const AMBER_SOFT: Color32 = Color32::from_rgb(252, 211, 77);
pub const RED: Color32 = Color32::from_rgb(248, 113, 113);

pub fn quota_color(pct: Option<f64>) -> Color32 {
    match pct {
        None => TEXT_DIM,
        Some(v) if v <= 15.0 => RED,
        Some(v) if v <= 40.0 => AMBER_SOFT,
        Some(_) => EMERALD_SOFT,
    }
}

pub fn apply_theme(ctx: &egui::Context) {
    let mut style = Style::default();
    let mut visuals = Visuals::dark();

    visuals.override_text_color = Some(TEXT_BODY);
    visuals.panel_fill = BG_BASE;
    visuals.window_fill = BG_SURFACE;
    visuals.extreme_bg_color = BG_CODE;
    visuals.faint_bg_color = BG_SURFACE;
    visuals.code_bg_color = BG_ELEVATED;

    visuals.window_stroke = Stroke::new(1.0_f32, BORDER_STRONG);
    visuals.window_corner_radius = CornerRadius::same(10);

    visuals.widgets.noninteractive.bg_fill = BG_SURFACE;
    visuals.widgets.noninteractive.weak_bg_fill = BG_SURFACE;
    visuals.widgets.noninteractive.bg_stroke = Stroke::new(1.0_f32, BORDER);
    visuals.widgets.noninteractive.fg_stroke = Stroke::new(1.0_f32, TEXT_BODY);
    visuals.widgets.noninteractive.corner_radius = CornerRadius::same(6);

    visuals.widgets.inactive.bg_fill = BG_SURFACE;
    visuals.widgets.inactive.weak_bg_fill = BG_SURFACE;
    visuals.widgets.inactive.bg_stroke = Stroke::new(1.0_f32, BORDER);
    visuals.widgets.inactive.fg_stroke = Stroke::new(1.0_f32, TEXT_BODY);
    visuals.widgets.inactive.corner_radius = CornerRadius::same(6);

    visuals.widgets.hovered.bg_fill = BG_ELEVATED;
    visuals.widgets.hovered.weak_bg_fill = BG_ELEVATED;
    visuals.widgets.hovered.bg_stroke = Stroke::new(1.0_f32, BORDER_STRONG);
    visuals.widgets.hovered.fg_stroke = Stroke::new(1.0_f32, TEXT_PRIMARY);
    visuals.widgets.hovered.corner_radius = CornerRadius::same(6);

    visuals.widgets.active.bg_fill = ACCENT_SOFT;
    visuals.widgets.active.weak_bg_fill = ACCENT_SOFT;
    visuals.widgets.active.bg_stroke = Stroke::new(1.0_f32, ACCENT);
    visuals.widgets.active.fg_stroke = Stroke::new(1.0_f32, TEXT_PRIMARY);
    visuals.widgets.active.corner_radius = CornerRadius::same(6);

    visuals.selection.bg_fill = Color32::from_rgba_unmultiplied(217, 119, 87, 80);
    visuals.selection.stroke = Stroke::new(1.0_f32, ACCENT);

    style.visuals = visuals;
    style.spacing.item_spacing = egui::vec2(8.0, 6.0);
    style.spacing.button_padding = egui::vec2(10.0, 5.0);
    style.spacing.scroll.bar_width = 6.0;
    style.spacing.scroll.floating = true;

    style.text_styles = [
        (TextStyle::Heading, FontId::new(18.0, FontFamily::Proportional)),
        (TextStyle::Body, FontId::new(14.0, FontFamily::Proportional)),
        (TextStyle::Monospace, FontId::new(13.0, FontFamily::Monospace)),
        (TextStyle::Button, FontId::new(13.0, FontFamily::Proportional)),
        (TextStyle::Small, FontId::new(11.5, FontFamily::Proportional)),
    ]
    .into();

    ctx.set_style(style);
}
