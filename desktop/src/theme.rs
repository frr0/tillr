use egui::{
    Color32, CornerRadius, FontData, FontDefinitions, FontFamily, FontId, Margin, Response, Shadow,
    Stroke, Style, TextStyle, Ui, Visuals, Widget,
};
use std::sync::Arc;

/// Deep neutral obsidian palette (black & neutral gray, monochrome accents).
pub const BG_BASE: Color32 = Color32::from_rgb(7, 8, 10); // #07080a main chat canvas
pub const BG_SIDEBAR: Color32 = Color32::from_rgb(13, 13, 13); // #0d0d0d sidebar
pub const BG_SURFACE: Color32 = Color32::from_rgb(18, 18, 18); // #121212 cards / composer / modals
pub const BG_ELEVATED: Color32 = Color32::from_rgb(28, 29, 31); // #1c1d1f hover / user bubble
pub const BG_SUBTLE: Color32 = Color32::from_rgb(13, 13, 13); // #0d0d0d thinking/tool disclosure
pub const BG_CODE: Color32 = Color32::from_rgb(13, 13, 13); // #0d0d0d code blocks
pub const BG_CODE_HEADER: Color32 = Color32::from_rgb(18, 18, 18); // #121212 code block header

pub const BORDER: Color32 = Color32::from_rgb(36, 39, 40); // #242728
pub const BORDER_STRONG: Color32 = Color32::from_rgb(58, 61, 63); // #3a3d3f

pub const ACCENT: Color32 = Color32::from_rgb(255, 255, 255); // #ffffff monochrome accent
pub const ACCENT_HOVER: Color32 = Color32::from_rgb(232, 232, 232); // #e8e8e8 hover accent
pub const ACCENT_SOFT: Color32 = Color32::from_rgb(36, 39, 40); // #242728 subtle neutral highlight
pub const AGY: Color32 = Color32::from_rgb(125, 211, 252); // sky-300 #7dd3fc
pub const AGY_BG: Color32 = Color32::from_rgb(19, 36, 46);
pub const CLAUDE: Color32 = Color32::from_rgb(232, 150, 122); // #e8967a
pub const CLAUDE_BG: Color32 = Color32::from_rgb(48, 29, 23);
pub const OPENCODE: Color32 = Color32::from_rgb(110, 231, 183); // emerald-300 #6ee7b7
pub const OPENCODE_BG: Color32 = Color32::from_rgb(16, 44, 34);
pub const CODEX: Color32 = Color32::from_rgb(16, 163, 127); // #10a37f
pub const CODEX_BG: Color32 = Color32::from_rgb(14, 42, 34);
pub const COPILOT: Color32 = Color32::from_rgb(137, 87, 229); // #8957e5
pub const COPILOT_BG: Color32 = Color32::from_rgb(33, 24, 56);
pub const KIMI: Color32 = Color32::from_rgb(251, 146, 60); // orange-400
pub const KIMI_BG: Color32 = Color32::from_rgb(52, 32, 16);
pub const GROK: Color32 = Color32::from_rgb(228, 228, 231); // zinc-200 monochrome silver
pub const GROK_BG: Color32 = Color32::from_rgb(39, 39, 42); // zinc-800 subtle dark bg
pub const MISTRAL: Color32 = Color32::from_rgb(245, 158, 11); // amber-500 #f59e0b
pub const MISTRAL_BG: Color32 = Color32::from_rgb(50, 34, 12); // #32220c dark amber bg
pub const NATIVE: Color32 = Color32::from_rgb(196, 181, 253); // violet-300
pub const NATIVE_BG: Color32 = Color32::from_rgb(38, 30, 62);
pub const RING_SUBTLE: Color32 = Color32::from_rgba_premultiplied(26, 26, 26, 26);

pub const TEXT_PRIMARY: Color32 = Color32::from_rgb(244, 244, 246); // #f4f4f6
pub const TEXT_BODY: Color32 = Color32::from_rgb(205, 205, 205); // #cdcdcd
pub const TEXT_MUTED: Color32 = Color32::from_rgb(156, 156, 157); // #9c9c9d
pub const TEXT_DIM: Color32 = Color32::from_rgb(131, 132, 134); // #838486
pub const TEXT_ACCENT: Color32 = Color32::from_rgb(217, 119, 87); // #d97757 Tillr terracotta for markdown links/headings
pub const BRAND_GOLD: Color32 = Color32::from_rgb(0xe5, 0xc0, 0x7b); // #e5c07b Tillr logo crossbar
// Inline `code`: low-contrast chip, readable but not shouting
pub const BG_INLINE_CODE: Color32 = Color32::from_rgb(28, 29, 31); // #1c1d1f
pub const TEXT_INLINE_CODE: Color32 = Color32::from_rgb(0xfd, 0xe6, 0x8a); // amber-200 #fde68a

pub const EMERALD: Color32 = Color32::from_rgb(127, 181, 154); // #7fb59a success
pub const AMBER: Color32 = Color32::from_rgb(205, 178, 122); // #cdb27a warning
pub const AMBER_MUTED: Color32 = Color32::from_rgb(138, 110, 48); // #8a6e30 status bar vim INSERT label
pub const GRAY_MODE: Color32 = Color32::from_rgb(113, 113, 122); // #71717a status bar vim NORMAL label
pub const VIOLET: Color32 = Color32::from_rgb(0xa7, 0x8b, 0xfa); // #a78bfa violet-400
pub const RED: Color32 = Color32::from_rgb(207, 138, 134); // #cf8a86 danger

pub const BACKDROP: Color32 = Color32::from_rgba_premultiplied(0, 0, 0, 155);

/// Radii (see DESIGN.md). Buttons, chips and switches are fully round.
pub const RADIUS_PILL: u8 = 255;
/// Modals, the composer and cards placed directly on the canvas.
pub const RADIUS_CARD: u8 = 20;
/// Boxes inside a modal or card, popups, text areas, previews and code blocks.
pub const RADIUS_BOX: u8 = 12;
/// Single-line inputs, selects and selectable rows.
pub const RADIUS_FIELD: u8 = 8;
/// Checkbox squares only: anything rounder reads as a radio button.
pub const RADIUS_CHECK: u8 = 3;

fn set_radius(widgets: &mut egui::style::Widgets, radius: u8) {
    let radius = CornerRadius::same(radius);
    widgets.noninteractive.corner_radius = radius;
    widgets.inactive.corner_radius = radius;
    widgets.hovered.corner_radius = radius;
    widgets.active.corner_radius = radius;
    widgets.open.corner_radius = radius;
}

/// Fill and outline of text inputs and selects: no border at rest, a strong one on
/// hover and an accent stroke on focus.
fn input_visuals(v: &mut Visuals, radius: u8) {
    v.extreme_bg_color = BG_ELEVATED;
    v.selection.stroke = Stroke::new(1.0_f32, ACCENT);
    let w = &mut v.widgets;
    set_radius(w, radius);
    for state in [
        &mut w.noninteractive,
        &mut w.inactive,
        &mut w.hovered,
        &mut w.active,
        &mut w.open,
    ] {
        state.bg_fill = BG_ELEVATED;
        state.weak_bg_fill = BG_ELEVATED;
        state.expansion = 0.0;
    }
    w.noninteractive.bg_stroke = Stroke::NONE;
    w.inactive.bg_stroke = Stroke::NONE;
    w.hovered.bg_stroke = Stroke::new(1.0_f32, BORDER_STRONG);
    w.active.bg_stroke = Stroke::new(1.0_f32, ACCENT);
    w.open.bg_stroke = Stroke::new(1.0_f32, BORDER_STRONG);
}

fn with_visuals<R>(
    ui: &mut Ui,
    set: impl FnOnce(&mut Visuals),
    add: impl FnOnce(&mut Ui) -> R,
) -> R {
    let saved = ui.visuals().clone();
    set(ui.visuals_mut());
    let out = add(ui);
    *ui.visuals_mut() = saved;
    out
}

/// Draws single-line inputs and selects added by `add` with the shared field style.
pub fn with_field_style<R>(ui: &mut Ui, add: impl FnOnce(&mut Ui) -> R) -> R {
    with_visuals(ui, |v| input_visuals(v, RADIUS_FIELD), add)
}

/// The field style for multi-line text areas, which take the box radius.
pub fn with_area_style<R>(ui: &mut Ui, add: impl FnOnce(&mut Ui) -> R) -> R {
    with_visuals(ui, |v| input_visuals(v, RADIUS_BOX), add)
}

/// A single-line input (or select) with the shared field style.
pub struct Field<W>(pub W);

impl<W: Widget> Widget for Field<W> {
    fn ui(self, ui: &mut Ui) -> Response {
        with_field_style(ui, |ui| ui.add(self.0))
    }
}

/// A multi-line text area with the shared field style.
pub struct Area<W>(pub W);

impl<W: Widget> Widget for Area<W> {
    fn ui(self, ui: &mut Ui) -> Response {
        with_area_style(ui, |ui| ui.add(self.0))
    }
}

/// Field built from a frame, for inputs with an icon or a clear button inside.
/// The `TextEdit` added by `add` must be frameless.
pub fn field_box<R>(
    ui: &mut Ui,
    id: egui::Id,
    focused: bool,
    margin: Margin,
    add: impl FnOnce(&mut Ui) -> R,
) -> egui::InnerResponse<R> {
    let rect_id = id.with("field_box_rect");
    let last = ui.ctx().data(|d| d.get_temp::<egui::Rect>(rect_id));
    let stroke = if focused {
        ACCENT
    } else if last.is_some_and(|r| ui.rect_contains_pointer(r)) {
        BORDER_STRONG
    } else {
        Color32::TRANSPARENT
    };
    let out = egui::Frame::new()
        .fill(BG_ELEVATED)
        .stroke(Stroke::new(1.0_f32, stroke))
        .corner_radius(CornerRadius::same(RADIUS_FIELD))
        .inner_margin(margin)
        .show(ui, add);
    ui.ctx()
        .data_mut(|d| d.insert_temp(rect_id, out.response.rect));
    out
}

/// Fill of a selectable row in lists, menus, pickers and the sidebar.
pub fn row_fill(selected: bool, hovered: bool) -> Color32 {
    if selected {
        ACCENT_SOFT
    } else if hovered {
        BG_ELEVATED
    } else {
        Color32::TRANSPARENT
    }
}

/// Selectable rows of popups and menus: field radius, soft selection and an outline
/// for keyboard focus only.
pub fn apply_row_style(ui: &mut Ui) {
    let v = ui.visuals_mut();
    set_radius(&mut v.widgets, RADIUS_FIELD);
    v.widgets.noninteractive.bg_stroke = Stroke::NONE;
    v.widgets.noninteractive.bg_fill = Color32::TRANSPARENT;
    v.widgets.noninteractive.weak_bg_fill = Color32::TRANSPARENT;
    v.widgets.inactive.bg_stroke = Stroke::NONE;
    v.widgets.hovered.bg_stroke = Stroke::NONE;
    v.widgets.hovered.weak_bg_fill = BG_ELEVATED;
    v.widgets.open.bg_stroke = Stroke::NONE;
    v.selection.bg_fill = ACCENT_SOFT;
    v.selection.stroke = Stroke::new(1.0_f32, TEXT_PRIMARY);
}

/// A status: small coloured dot; the text beside it stays neutral.
pub fn status_dot(ui: &mut Ui, color: Color32) {
    let (rect, _) = ui.allocate_exact_size(egui::vec2(7.0, 7.0), egui::Sense::hover());
    ui.painter().circle_filled(rect.center(), 3.5, color);
}

pub fn modal_shadow() -> Shadow {
    Shadow {
        offset: [0, 12],
        blur: 32,
        spread: 4,
        color: Color32::from_black_alpha(150),
    }
}

pub fn quota_color(pct: Option<f64>) -> Color32 {
    match pct {
        None => TEXT_DIM,
        Some(v) if v <= 15.0 => RED,
        Some(v) if v <= 40.0 => AMBER,
        Some(_) => EMERALD,
    }
}

fn load_system_fonts(ctx: &egui::Context) {
    let mut fonts = FontDefinitions::default();

    let proportional_candidates = [
        "/usr/share/fonts/noto/NotoSans-Regular.ttf",
        "/usr/share/fonts/TTF/DejaVuSans.ttf",
        "/usr/share/fonts/liberation/LiberationSans-Regular.ttf",
    ];
    for path in proportional_candidates {
        if let Ok(bytes) = std::fs::read(path) {
            fonts.font_data.insert(
                "tillr_sans".to_owned(),
                Arc::new(FontData::from_owned(bytes)),
            );
            if let Some(fam) = fonts.families.get_mut(&FontFamily::Proportional) {
                fam.insert(0, "tillr_sans".to_owned());
            }
            break;
        }
    }

    let mono_candidates = [
        "/usr/share/fonts/TTF/JetBrainsMono-Regular.ttf",
        "/usr/share/fonts/TTF/MesloLGLNerdFontMono-Regular.ttf",
        "/usr/share/fonts/TTF/DejaVuSansMono.ttf",
        "/usr/share/fonts/liberation/LiberationMono-Regular.ttf",
    ];
    for path in mono_candidates {
        if let Ok(bytes) = std::fs::read(path) {
            fonts.font_data.insert(
                "tillr_mono".to_owned(),
                Arc::new(FontData::from_owned(bytes)),
            );
            if let Some(fam) = fonts.families.get_mut(&FontFamily::Monospace) {
                fam.insert(0, "tillr_mono".to_owned());
            }
            break;
        }
    }

    // Add NotoSansSymbols2 & NotoSansSymbols as fallbacks so any unicode in chat renders cleanly
    for (idx, path) in [
        "/usr/share/fonts/noto/NotoSansSymbols2-Regular.ttf",
        "/usr/share/fonts/noto/NotoSansSymbols-Regular.ttf",
    ]
    .iter()
    .enumerate()
    {
        if let Ok(bytes) = std::fs::read(path) {
            let key = format!("tillr_sym_{idx}");
            fonts
                .font_data
                .insert(key.clone(), Arc::new(FontData::from_owned(bytes)));
            if let Some(fam) = fonts.families.get_mut(&FontFamily::Proportional) {
                fam.push(key.clone());
            }
            if let Some(fam) = fonts.families.get_mut(&FontFamily::Monospace) {
                fam.push(key);
            }
        }
    }

    // Bold / italic families: dedicated face first, then the regular proportional chain as fallback
    // (so the family always exists even if the font files are missing).
    let proportional_chain = fonts
        .families
        .get(&FontFamily::Proportional)
        .cloned()
        .unwrap_or_default();
    for (family, key, candidates) in [
        (
            BOLD_FAMILY,
            "tillr_sans_bold",
            [
                "/usr/share/fonts/noto/NotoSans-Bold.ttf",
                "/usr/share/fonts/TTF/DejaVuSans-Bold.ttf",
                "/usr/share/fonts/liberation/LiberationSans-Bold.ttf",
            ],
        ),
        (
            ITALIC_FAMILY,
            "tillr_sans_italic",
            [
                "/usr/share/fonts/noto/NotoSans-Italic.ttf",
                "/usr/share/fonts/TTF/DejaVuSans-Oblique.ttf",
                "/usr/share/fonts/liberation/LiberationSans-Italic.ttf",
            ],
        ),
    ] {
        let mut chain = Vec::new();
        if let Some(bytes) = candidates.iter().find_map(|p| std::fs::read(p).ok()) {
            fonts
                .font_data
                .insert(key.to_owned(), Arc::new(FontData::from_owned(bytes)));
            chain.push(key.to_owned());
        }
        chain.extend(proportional_chain.iter().cloned());
        fonts
            .families
            .insert(FontFamily::Name(family.into()), chain);
    }

    ctx.set_fonts(fonts);
}

const BOLD_FAMILY: &str = "tillr_bold";
const ITALIC_FAMILY: &str = "tillr_italic";

pub fn bold_family() -> FontFamily {
    FontFamily::Name(BOLD_FAMILY.into())
}

pub fn italic_family() -> FontFamily {
    FontFamily::Name(ITALIC_FAMILY.into())
}

pub fn apply_theme(ctx: &egui::Context) {
    load_system_fonts(ctx);

    let mut style = Style::default();
    let mut visuals = Visuals::dark();

    visuals.override_text_color = Some(TEXT_BODY);
    visuals.panel_fill = BG_BASE;
    visuals.window_fill = BG_SURFACE;
    visuals.extreme_bg_color = BG_ELEVATED;
    visuals.faint_bg_color = BG_SURFACE;
    visuals.code_bg_color = BG_ELEVATED;
    visuals.hyperlink_color = TEXT_ACCENT;

    visuals.window_stroke = Stroke::new(1.0_f32, BORDER_STRONG);
    visuals.window_corner_radius = CornerRadius::same(RADIUS_CARD);
    visuals.window_shadow = modal_shadow();
    visuals.menu_corner_radius = CornerRadius::same(RADIUS_BOX);

    visuals.widgets.noninteractive.bg_fill = BG_SURFACE;
    visuals.widgets.noninteractive.weak_bg_fill = Color32::TRANSPARENT;
    visuals.widgets.noninteractive.bg_stroke = Stroke::new(1.0_f32, BORDER);
    visuals.widgets.noninteractive.fg_stroke = Stroke::new(1.0_f32, TEXT_BODY);
    visuals.widgets.noninteractive.corner_radius = CornerRadius::same(RADIUS_PILL);

    visuals.widgets.inactive.bg_fill = BG_SURFACE;
    visuals.widgets.inactive.weak_bg_fill = Color32::TRANSPARENT;
    visuals.widgets.inactive.bg_stroke = Stroke::NONE;
    visuals.widgets.inactive.fg_stroke = Stroke::new(1.0_f32, TEXT_BODY);
    visuals.widgets.inactive.corner_radius = CornerRadius::same(RADIUS_PILL);

    visuals.widgets.hovered.bg_fill = BG_ELEVATED;
    visuals.widgets.hovered.weak_bg_fill = BG_ELEVATED;
    visuals.widgets.hovered.bg_stroke = Stroke::new(1.0_f32, BORDER_STRONG);
    visuals.widgets.hovered.fg_stroke = Stroke::new(1.0_f32, TEXT_PRIMARY);
    visuals.widgets.hovered.corner_radius = CornerRadius::same(RADIUS_PILL);

    visuals.widgets.active.bg_fill = ACCENT_SOFT;
    visuals.widgets.active.weak_bg_fill = ACCENT_SOFT;
    visuals.widgets.active.bg_stroke = Stroke::new(1.0_f32, ACCENT);
    visuals.widgets.active.fg_stroke = Stroke::new(1.0_f32, TEXT_PRIMARY);
    visuals.widgets.active.corner_radius = CornerRadius::same(RADIUS_PILL);

    visuals.selection.bg_fill =
        Color32::from_rgba_unmultiplied(ACCENT.r(), ACCENT.g(), ACCENT.b(), 60);
    visuals.selection.stroke = Stroke::new(1.0_f32, ACCENT);

    style.visuals = visuals;
    style.spacing.item_spacing = egui::vec2(8.0, 6.0);
    style.spacing.button_padding = egui::vec2(10.0, 5.0);
    style.spacing.scroll.bar_width = 5.0;
    style.spacing.scroll.floating = true;
    // The track takes `extreme_bg_color`, the field fill: keep it barely visible.
    style.spacing.scroll.active_background_opacity = 0.2;
    style.spacing.scroll.interact_background_opacity = 0.35;

    style.text_styles = [
        (
            TextStyle::Heading,
            FontId::new(18.0, FontFamily::Proportional),
        ),
        (TextStyle::Body, FontId::new(14.0, FontFamily::Proportional)),
        (
            TextStyle::Monospace,
            FontId::new(12.8, FontFamily::Monospace),
        ),
        (
            TextStyle::Button,
            FontId::new(13.0, FontFamily::Proportional),
        ),
        (
            TextStyle::Small,
            FontId::new(11.5, FontFamily::Proportional),
        ),
    ]
    .into();

    ctx.set_style(style);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn luminance(c: Color32) -> f64 {
        let [r, g, b, _] = c.to_array();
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
            for bg in [BG_BASE, BG_SIDEBAR, BG_SURFACE, BG_ELEVATED] {
                let (a, b) = (luminance(fg), luminance(bg));
                let ratio = (a.max(b) + 0.05) / (a.min(b) + 0.05);
                assert!(ratio >= 4.5, "{fg:?} on {bg:?}: {ratio:.2}");
            }
        }
    }

    #[test]
    fn fields_are_filled_square_cornered_and_outlined_only_on_hover_or_focus() {
        let ctx = egui::Context::default();
        apply_theme(&ctx);
        let _ = ctx.run(Default::default(), |ctx| {
            egui::CentralPanel::default().show(ctx, |ui| {
                let before = ui.visuals().clone();
                with_field_style(ui, |ui| {
                    let v = ui.visuals();
                    assert_eq!(v.extreme_bg_color, BG_ELEVATED);
                    assert_eq!(v.widgets.inactive.weak_bg_fill, BG_ELEVATED);
                    assert_eq!(v.widgets.inactive.bg_stroke, Stroke::NONE);
                    assert_eq!(v.widgets.hovered.bg_stroke.color, BORDER_STRONG);
                    assert_eq!(v.widgets.active.bg_stroke.color, ACCENT);
                    assert_eq!(v.selection.stroke.color, ACCENT);
                    for state in [v.widgets.inactive, v.widgets.hovered, v.widgets.open] {
                        assert_eq!(state.corner_radius, CornerRadius::same(RADIUS_FIELD));
                    }
                });
                with_area_style(ui, |ui| {
                    let radius = ui.visuals().widgets.inactive.corner_radius;
                    assert_eq!(radius, CornerRadius::same(RADIUS_BOX));
                });
                // The style does not leak into the following buttons.
                assert_eq!(ui.visuals().widgets, before.widgets);
            });
        });
    }

    #[test]
    fn field_widget_paints_an_elevated_field_without_outline() {
        let ctx = egui::Context::default();
        apply_theme(&ctx);
        let mut text = String::new();
        let out = ctx.run(Default::default(), |ctx| {
            egui::CentralPanel::default().show(ctx, |ui| {
                ui.add(Field(egui::TextEdit::singleline(&mut text)));
            });
        });
        assert!(out.shapes.iter().any(|s| matches!(
            &s.shape,
            egui::Shape::Rect(r) if r.fill == BG_ELEVATED
                && r.corner_radius == CornerRadius::same(RADIUS_FIELD)
                && r.stroke.width == 0.0
        )));
    }

    #[test]
    fn selected_rows_use_the_soft_accent() {
        assert_eq!(row_fill(true, true), ACCENT_SOFT);
        assert_eq!(row_fill(false, true), BG_ELEVATED);
        assert_eq!(row_fill(false, false), Color32::TRANSPARENT);
    }

    /// Views take colours and radii from this module; literals are only allowed where listed.
    #[test]
    fn views_use_theme_tokens_instead_of_literals() {
        // theme.rs defines the tokens, icons.rs draws logo and glyph geometry.
        const EXEMPT: [&str; 2] = ["theme.rs", "icons.rs"];
        // terminal.rs holds the ANSI palette, so only its colours are exempt.
        const EXEMPT_COLORS: [&str; 1] = ["terminal.rs"];

        fn scan(dir: &std::path::Path, root: &std::path::Path, found: &mut Vec<String>) {
            for entry in std::fs::read_dir(dir).expect("source directory") {
                let path = entry.expect("source entry").path();
                if path.is_dir() {
                    scan(&path, root, found);
                    continue;
                }
                let name = path.strip_prefix(root).expect("inside src");
                let name = name.to_string_lossy().into_owned();
                if !name.ends_with(".rs") || EXEMPT.contains(&name.as_str()) {
                    continue;
                }
                let source = std::fs::read_to_string(&path).expect("source file");
                let mut named = Vec::new();
                let mut markers = vec![
                    ("CornerRadius::same(", true),
                    ("corner_radius(", true),
                    ("nw: ", true),
                    ("ne: ", true),
                    ("sw: ", true),
                    ("se: ", true),
                ];
                if !EXEMPT_COLORS.contains(&name.as_str()) {
                    markers.push(("Color32::from_rgb", false));
                    for name in ["from_gray", "from_black", "from_white", "WHITE", "BLACK"] {
                        named.push(format!("Color32::{name}"));
                    }
                }
                markers.extend(named.iter().map(|m| (m.as_str(), false)));
                for (marker, only_numbers) in markers {
                    for (at, _) in source.match_indices(marker) {
                        // "se: " must not match the end of a longer name such as "pulse: ".
                        if source[..at].ends_with(|c: char| c.is_alphanumeric() || c == '_') {
                            continue;
                        }
                        let arg = source[at + marker.len()..].trim_start();
                        if !only_numbers || arg.starts_with(|c: char| ('1'..='9').contains(&c)) {
                            let line = source[..at].matches('\n').count() + 1;
                            found.push(format!("{name}:{line}: {marker}"));
                        }
                    }
                }
            }
        }

        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let mut found = Vec::new();
        scan(&root, &root, &mut found);
        assert!(found.is_empty(), "use a theme token: {found:#?}");
    }

    #[test]
    fn apply_row_style_clears_disabled_row_chrome() {
        let ctx = egui::Context::default();
        let _ = ctx.run(egui::RawInput::default(), |ctx| {
            egui::CentralPanel::default().show(ctx, |ui| {
                apply_row_style(ui);
                let w = &ui.visuals().widgets;
                assert_eq!(w.noninteractive.bg_stroke, Stroke::NONE);
                assert_eq!(w.noninteractive.bg_fill, Color32::TRANSPARENT);
                assert_eq!(w.noninteractive.weak_bg_fill, Color32::TRANSPARENT);
                assert_eq!(
                    w.noninteractive.corner_radius,
                    CornerRadius::same(RADIUS_FIELD)
                );
                assert_eq!(w.inactive.bg_stroke, Stroke::NONE);
                assert_eq!(w.hovered.bg_stroke, Stroke::NONE);
                assert_eq!(w.hovered.weak_bg_fill, BG_ELEVATED);
                assert_eq!(w.open.bg_stroke, Stroke::NONE);
            });
        });
    }
}
