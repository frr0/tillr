//! Form widgets shared by the schedule modal views, built on the Settings shapes.

use crate::theme;
use crate::ui::{
    SETTINGS_CONTROL_HEIGHT, apply_flat_settings_radii, draw_toggle_switch, ext_separator,
    flat_rect_icon_button, settings_button, settings_field,
};
use egui::{
    Align, Color32, ComboBox, CornerRadius, Layout, Margin, Rect, RichText, ScrollArea, Sense,
    Stroke, StrokeKind, TextEdit, Ui, pos2, vec2,
};

pub(super) const INPUT_FONT: f32 = 12.5;
const LABEL_FONT: f32 = 11.0;
/// Room kept right of scrolled content so it never touches the floating scrollbar.
const SCROLL_GUTTER: i8 = 12;
/// Breathing room below scrolled content before the footer divider.
const SCROLL_BOTTOM_PAD: i8 = 18;

/// Translucent dark-surface tint using gamma-space alpha (avoids linear-space washout).
pub(super) fn tinted_fill(color: Color32, alpha: f32) -> Color32 {
    color.gamma_multiply(alpha)
}

pub(super) fn bucket_brand_color(bucket: &str) -> Color32 {
    match bucket {
        "claude" => theme::CLAUDE,
        "agy:gemini" => theme::AGY,
        "agy:claude" => theme::VIOLET,
        "codex" => theme::CODEX,
        "opencode" => theme::OPENCODE,
        "copilot" => theme::COPILOT,
        "kimi" => theme::KIMI,
        "grok" => theme::GROK,
        "mistral" => theme::MISTRAL,
        b if b.starts_with("agy:") => theme::AGY,
        _ => theme::TEXT_MUTED,
    }
}

pub(super) fn muted_hint(text: impl Into<String>) -> RichText {
    RichText::new(text.into())
        .size(INPUT_FONT)
        .color(theme::TEXT_DIM)
}

pub(super) fn status_badge(ui: &mut Ui, label: &str, color: Color32) {
    // Painted by hand so it looks the same in left-to-right and right-to-left rows.
    let font = egui::FontId::new(10.5, theme::bold_family());
    let galley = ui.painter().layout_no_wrap(label.to_string(), font, color);
    let size = galley.size() + vec2(8.0 + 6.0 + 5.0 + 8.0, 6.0);
    let (rect, resp) = ui.allocate_exact_size(size, Sense::hover());
    ui.painter().rect(
        rect,
        CornerRadius::same(theme::RADIUS_PILL),
        tinted_fill(color, 0.14),
        Stroke::new(1.0_f32, tinted_fill(color, 0.32)),
        StrokeKind::Inside,
    );
    ui.painter()
        .circle_filled(pos2(rect.left() + 11.0, rect.center().y), 2.75, color);
    let text_pos = pos2(rect.left() + 19.0, rect.center().y - galley.size().y * 0.5);
    ui.painter().galley(text_pos, galley, color);
    resp.widget_info(|| egui::WidgetInfo::labeled(egui::WidgetType::Label, true, label));
}

pub(super) fn info_pill(ui: &mut Ui, label: &str, color: Color32) {
    egui::Frame::new()
        .fill(tinted_fill(color, 0.10))
        .stroke(Stroke::new(1.0_f32, tinted_fill(color, 0.28)))
        .corner_radius(CornerRadius::same(theme::RADIUS_PILL))
        .inner_margin(Margin::symmetric(7, 2))
        .show(ui, |ui| {
            ui.label(RichText::new(label).size(10.0).color(color));
        });
}

/// Paints a dark elevated card with a subtle semantic tint and a crisp 3 px left bar
/// *behind* its children so text and badges remain 100% sharp.
pub(super) fn paint_accent_card(
    ui: &mut Ui,
    accent: Color32,
    tint_alpha: f32,
    stroke_alpha: f32,
    inner_margin: Margin,
    add: impl FnOnce(&mut Ui),
) {
    let bg_idx = ui.painter().add(egui::Shape::Noop);
    let resp = egui::Frame::new()
        .corner_radius(CornerRadius::same(theme::RADIUS_CARD))
        .inner_margin(inner_margin)
        .show(ui, |ui| {
            ui.set_width(ui.available_width());
            // Extra left padding so content clears the 3 px accent bar cleanly.
            ui.horizontal(|ui| {
                ui.add_space(6.0);
                ui.vertical(|ui| {
                    ui.set_width(ui.available_width());
                    add(ui);
                });
            });
        });

    let rect = resp.response.rect;
    // Keep the bar inside the rounded corners.
    let bar_h = (rect.height() - f32::from(theme::RADIUS_CARD)).max(8.0);
    let bar_rect = Rect::from_min_size(
        pos2(rect.left() + 3.0, rect.center().y - bar_h * 0.5),
        vec2(3.0, bar_h),
    );
    ui.painter().set(
        bg_idx,
        egui::Shape::Vec(vec![
            egui::Shape::rect_filled(
                rect,
                CornerRadius::same(theme::RADIUS_CARD),
                theme::BG_SUBTLE,
            ),
            egui::Shape::rect_filled(
                rect,
                CornerRadius::same(theme::RADIUS_CARD),
                tinted_fill(accent, tint_alpha),
            ),
            egui::Shape::rect_filled(bar_rect, CornerRadius::same(theme::RADIUS_PILL), accent),
            egui::Shape::rect_stroke(
                rect,
                CornerRadius::same(theme::RADIUS_CARD),
                Stroke::new(1.0_f32, tinted_fill(accent, stroke_alpha)),
                StrokeKind::Inside,
            ),
        ]),
    );
}

/// Shows the pointing-hand cursor while an enabled response is hovered.
pub(super) fn pointer_on_hover(ui: &Ui, resp: egui::Response) -> egui::Response {
    if resp.enabled() && resp.hovered() {
        ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
    }
    resp
}

/// Flat Settings look for the whole modal. Rows are as tall as a control, so that labels
/// stay centered next to fields, dropdowns and buttons.
pub(super) fn apply_modal_style(ui: &mut Ui) {
    apply_flat_settings_radii(ui);
    ui.spacing_mut().interact_size.y = SETTINGS_CONTROL_HEIGHT;
    ui.visuals_mut().widgets.inactive.bg_stroke = Stroke::new(1.0_f32, theme::BORDER);
    ui.visuals_mut().widgets.hovered.bg_stroke = Stroke::new(1.0_f32, theme::BORDER_STRONG);
    // `theme.rs` sets `noninteractive.weak_bg_fill` to TRANSPARENT, which makes egui's
    // `add_enabled_ui(false, ...)` / `add_enabled(false, ...)` fade disabled widgets out to
    // 0% alpha (invisible). Override locally so disabled controls dim legibly instead.
    ui.visuals_mut().widgets.noninteractive.weak_bg_fill = theme::BG_SUBTLE;
}

pub(super) fn field(edit: TextEdit<'_>) -> TextEdit<'_> {
    settings_field(
        edit.font(egui::FontId::proportional(INPUT_FONT))
            .text_color(theme::TEXT_PRIMARY),
    )
}

/// High-contrast primary button using the monochrome accent.
/// Uses `theme::BG_BASE` label text for contrast against `theme::ACCENT`.
pub(super) fn primary_button(ui: &mut Ui, label: &str, enabled: bool) -> egui::Response {
    let widgets = ui.visuals().widgets.clone();
    let w = &mut ui.visuals_mut().widgets;
    if enabled {
        w.inactive.bg_fill = theme::ACCENT;
        w.inactive.weak_bg_fill = theme::ACCENT;
        w.inactive.bg_stroke = Stroke::NONE;
        w.hovered.bg_fill = theme::ACCENT_HOVER;
        w.hovered.weak_bg_fill = theme::ACCENT_HOVER;
        w.hovered.bg_stroke = Stroke::NONE;
        w.active.bg_fill = theme::ACCENT;
        w.active.weak_bg_fill = theme::ACCENT;
        w.active.bg_stroke = Stroke::NONE;
    } else {
        w.inactive.bg_fill = theme::BG_ELEVATED;
        w.inactive.weak_bg_fill = theme::BG_ELEVATED;
        w.inactive.bg_stroke = Stroke::new(1.0_f32, theme::BORDER);
    }
    let text = RichText::new(label).size(12.0).strong().color(if enabled {
        theme::BG_BASE
    } else {
        theme::TEXT_DIM
    });
    let resp = ui.add_enabled(enabled, settings_button(text));
    ui.visuals_mut().widgets = widgets;
    pointer_on_hover(ui, resp)
}

/// Secondary action with a restrained resting border and clean hover fill.
pub(super) fn secondary_button(
    ui: &mut Ui,
    label: &str,
    fg: Color32,
    enabled: bool,
) -> egui::Response {
    let widgets = ui.visuals().widgets.clone();
    let w = &mut ui.visuals_mut().widgets;
    w.inactive.bg_fill = Color32::TRANSPARENT;
    w.inactive.weak_bg_fill = Color32::TRANSPARENT;
    w.inactive.bg_stroke = Stroke::new(1.0_f32, theme::BORDER.gamma_multiply(0.75));
    w.hovered.bg_fill = theme::BG_ELEVATED;
    w.hovered.weak_bg_fill = theme::BG_ELEVATED;
    w.hovered.bg_stroke = Stroke::new(1.0_f32, theme::BORDER_STRONG);
    let text = RichText::new(label)
        .size(11.5)
        .color(if enabled { fg } else { theme::TEXT_DIM });
    let resp = ui.add_enabled(enabled, settings_button(text));
    ui.visuals_mut().widgets = widgets;
    pointer_on_hover(ui, resp)
}

/// View-level navigation tab with a bottom accent underline anchored on the header divider.
pub(super) fn underline_tab_button(ui: &mut Ui, label: &str, selected: bool) -> egui::Response {
    let font = egui::FontId::new(
        12.0,
        if selected {
            theme::bold_family()
        } else {
            egui::FontFamily::Proportional
        },
    );
    let galley = ui
        .painter()
        .layout_no_wrap(label.to_string(), font.clone(), theme::TEXT_PRIMARY);
    let size = vec2(galley.size().x + 16.0, 28.0);
    let (rect, resp) = ui.allocate_exact_size(size, Sense::click());
    let text_color = if selected || resp.hovered() {
        theme::TEXT_PRIMARY
    } else {
        theme::TEXT_MUTED
    };
    ui.painter().text(
        pos2(rect.center().x, rect.center().y - 1.0),
        egui::Align2::CENTER_CENTER,
        label,
        font,
        text_color,
    );
    if selected {
        let line = Rect::from_min_max(
            pos2(rect.left() + 4.0, rect.bottom() - 2.0),
            pos2(rect.right() - 4.0, rect.bottom()),
        );
        ui.painter()
            .rect_filled(line, CornerRadius::same(theme::RADIUS_PILL), theme::ACCENT);
    }
    resp.widget_info(|| {
        egui::WidgetInfo::selected(egui::WidgetType::SelectableLabel, true, selected, label)
    });
    pointer_on_hover(ui, resp)
}

/// Segment inside a cohesive `segmented_control` track.
pub(super) fn tab_button(ui: &mut Ui, label: &str, selected: bool) -> egui::Response {
    let widgets = ui.visuals().widgets.clone();
    let w = &mut ui.visuals_mut().widgets;
    if selected {
        w.inactive.bg_fill = theme::BG_ELEVATED;
        w.inactive.weak_bg_fill = theme::BG_ELEVATED;
        w.inactive.bg_stroke = Stroke::new(1.0_f32, theme::ACCENT.gamma_multiply(0.70));
        w.hovered.bg_fill = theme::BG_ELEVATED;
        w.hovered.weak_bg_fill = theme::BG_ELEVATED;
        w.hovered.bg_stroke = Stroke::new(1.0_f32, theme::ACCENT.gamma_multiply(0.90));
    } else {
        w.inactive.bg_fill = Color32::TRANSPARENT;
        w.inactive.weak_bg_fill = Color32::TRANSPARENT;
        w.inactive.bg_stroke = Stroke::NONE;
        w.hovered.bg_fill = theme::BG_SURFACE;
        w.hovered.weak_bg_fill = theme::BG_SURFACE;
        w.hovered.bg_stroke = Stroke::NONE;
    }
    let text = if selected {
        RichText::new(label)
            .size(11.5)
            .strong()
            .color(theme::TEXT_PRIMARY)
    } else {
        RichText::new(label).size(11.5).color(theme::TEXT_MUTED)
    };
    let resp = ui.add(settings_button(text));
    ui.visuals_mut().widgets = widgets;
    pointer_on_hover(ui, resp)
}

/// Cohesive segmented control track for Trigger and Action selectors.
pub(super) fn segmented_control<T: Copy + PartialEq>(
    ui: &mut Ui,
    options: impl IntoIterator<Item = (T, &'static str)>,
    current: T,
) -> Option<T> {
    let mut picked = None;
    egui::Frame::new()
        .fill(theme::BG_BASE)
        .stroke(Stroke::new(1.0_f32, theme::BORDER))
        .corner_radius(CornerRadius::same(theme::RADIUS_BOX))
        .inner_margin(Margin::same(3))
        .show(ui, |ui| {
            ui.horizontal_wrapped(|ui| {
                ui.spacing_mut().item_spacing.x = 3.0;
                for (val, label) in options {
                    if tab_button(ui, label, current == val).clicked() {
                        picked = Some(val);
                    }
                }
            });
        });
    picked
}

pub(super) fn text_area(edit: TextEdit<'_>) -> TextEdit<'_> {
    edit.font(egui::FontId::proportional(INPUT_FONT))
        .text_color(theme::TEXT_PRIMARY)
        .margin(Margin::symmetric(9, 7))
}

/// Dropdown with the Settings shape, both closed and open.
pub(super) fn combo(ui: &mut Ui, combo: ComboBox, menu: impl FnOnce(&mut Ui)) {
    let padding = ui.spacing().button_padding;
    ui.spacing_mut().button_padding = vec2(8.0, 2.0);
    combo.height(280.0).show_ui(ui, |ui| {
        // Popups start from the global style, so the flat shapes are needed here too.
        apply_flat_settings_radii(ui);
        let visuals = ui.visuals_mut();
        visuals.widgets.inactive.bg_stroke = Stroke::NONE;
        visuals.selection.bg_fill = theme::BORDER_STRONG;
        visuals.selection.stroke = Stroke::new(1.0_f32, theme::TEXT_PRIMARY);
        ui.spacing_mut().item_spacing.y = 2.0;
        ui.spacing_mut().button_padding = vec2(8.0, 5.0);
        menu(ui);
    });
    ui.spacing_mut().button_padding = padding;
}

/// Close / refresh buttons of the modal header.
pub(super) fn header_icon_button(
    ui: &mut Ui,
    tooltip: &str,
    paint: impl FnOnce(&egui::Painter, Rect, Color32),
) -> egui::Response {
    flat_rect_icon_button(ui, SETTINGS_CONTROL_HEIGHT, tooltip, paint)
}

/// Vertical scroll area whose content keeps clear of the scrollbar and footer divider.
pub(super) fn scroll_body(ui: &mut Ui, area: ScrollArea, add: impl FnOnce(&mut Ui)) {
    area.auto_shrink([false, false]).show(ui, |ui| {
        egui::Frame::new()
            .inner_margin(Margin {
                right: SCROLL_GUTTER,
                bottom: SCROLL_BOTTOM_PAD,
                ..Margin::ZERO
            })
            .show(ui, |ui| {
                ui.set_width(ui.available_width());
                add(ui);
            });
    });
}

pub(super) fn card_frame(margin: Margin) -> egui::Frame {
    egui::Frame::new()
        .fill(theme::BG_SURFACE)
        .stroke(Stroke::new(1.0_f32, theme::BORDER))
        .corner_radius(CornerRadius::same(theme::RADIUS_CARD))
        .inner_margin(margin)
}

pub(super) fn form_label(ui: &mut Ui, text: &str) {
    ui.label(
        RichText::new(text)
            .size(LABEL_FONT)
            .strong()
            .color(theme::TEXT_MUTED),
    );
}

pub(super) fn notice_banner(ui: &mut Ui, text: &str, color: Color32) {
    paint_accent_card(ui, color, 0.07, 0.30, Margin::symmetric(10, 7), |ui| {
        ui.label(RichText::new(text).size(11.5).color(color));
    });
}

/// Transient feedback banner with a dismiss button; returns true once it was dismissed.
pub(super) fn dismissible_banner(ui: &mut Ui, text: &str, color: Color32) -> bool {
    let mut dismissed = false;
    paint_accent_card(ui, color, 0.07, 0.30, Margin::symmetric(10, 3), |ui| {
        ui.horizontal(|ui| {
            ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                if header_icon_button(ui, "Dismiss", crate::icons::paint_close).clicked() {
                    dismissed = true;
                }
                ui.with_layout(Layout::left_to_right(Align::Center), |ui| {
                    ui.add(egui::Label::new(RichText::new(text).size(11.5).color(color)).wrap());
                });
            });
        });
    });
    dismissed
}

/// Muted eyebrow heading of a field group, separated from the previous one.
pub(super) fn group(ui: &mut Ui, title: &str, first: bool) {
    if !first {
        ui.add_space(10.0);
        ext_separator(ui);
    }
    ui.add_space(8.0);
    ui.label(
        RichText::new(title)
            .size(10.5)
            .strong()
            .color(theme::TEXT_DIM),
    );
    ui.add_space(4.0);
}

/// Label on the left, control aligned right.
pub(super) fn row(ui: &mut Ui, label: &str, add: impl FnOnce(&mut Ui)) {
    ui.horizontal(|ui| {
        form_label(ui, label);
        ui.with_layout(Layout::right_to_left(Align::Center), add);
    });
}

/// Label above a full-width single-line field.
pub(super) fn text_row(ui: &mut Ui, label: &str, value: &mut String, hint: &str) {
    form_label(ui, label);
    ui.add(
        field(TextEdit::singleline(value))
            .hint_text(muted_hint(hint))
            .desired_width(f32::INFINITY),
    );
    ui.add_space(4.0);
}

/// Label on the left (clicking it toggles too), switch on the right.
pub(super) fn toggle_row(ui: &mut Ui, label: &str, value: &mut bool) {
    ui.horizontal(|ui| {
        ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
            if draw_toggle_switch(ui, *value, label).clicked() {
                *value = !*value;
            }
            ui.with_layout(Layout::left_to_right(Align::Center), |ui| {
                let text = RichText::new(label)
                    .size(INPUT_FONT)
                    .color(theme::TEXT_BODY);
                let resp = ui.add(egui::Label::new(text).truncate().sense(Sense::click()));
                if pointer_on_hover(ui, resp).clicked() {
                    *value = !*value;
                }
            });
        });
    });
}
