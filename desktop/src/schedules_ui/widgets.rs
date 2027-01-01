//! Form widgets shared by the schedule modal views, built on the Settings shapes.

use crate::theme;
use crate::ui::{
    SETTINGS_CONTROL_HEIGHT, apply_flat_settings_radii, draw_toggle_switch, ext_separator,
    flat_rect_icon_button, settings_button, settings_field,
};
use egui::{
    Align, Color32, ComboBox, CornerRadius, Layout, Margin, Rect, RichText, ScrollArea, Sense,
    Stroke, TextEdit, Ui, pos2, vec2,
};

pub(super) const INPUT_FONT: f32 = 12.5;
const LABEL_FONT: f32 = 11.0;
/// Room kept right of scrolled content so it never touches the floating scrollbar.
const SCROLL_GUTTER: i8 = 12;
/// Breathing room below scrolled content before the footer divider.
const SCROLL_BOTTOM_PAD: i8 = 18;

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

/// A status: coloured dot and neutral label, no pill behind it.
pub(super) fn status_badge(ui: &mut Ui, label: &str, color: Color32) {
    // Painted by hand so it looks the same in left-to-right and right-to-left rows.
    let font = egui::FontId::proportional(11.5);
    let galley = ui
        .painter()
        .layout_no_wrap(label.to_string(), font, theme::TEXT_PRIMARY);
    let size = galley.size() + vec2(7.0 + 6.0, 2.0);
    let (rect, resp) = ui.allocate_exact_size(size, Sense::hover());
    ui.painter()
        .circle_filled(pos2(rect.left() + 3.5, rect.center().y), 3.5, color);
    let text_pos = pos2(rect.left() + 13.0, rect.center().y - galley.size().y * 0.5);
    ui.painter().galley(text_pos, galley, theme::TEXT_PRIMARY);
    resp.widget_info(|| egui::WidgetInfo::labeled(egui::WidgetType::Label, true, label));
}

/// Neutral chip.
pub(super) fn info_pill(ui: &mut Ui, label: &str) {
    egui::Frame::new()
        .fill(theme::BG_ELEVATED)
        .corner_radius(CornerRadius::same(theme::RADIUS_PILL))
        .inner_margin(Margin::symmetric(8, 2))
        .show(ui, |ui| {
            ui.label(RichText::new(label).size(10.5).color(theme::TEXT_MUTED));
        });
}

/// Neutral box inside the modal.
pub(super) fn neutral_box(ui: &mut Ui, inner_margin: Margin, add: impl FnOnce(&mut Ui)) {
    card_frame(inner_margin).show(ui, |ui| {
        ui.set_width(ui.available_width());
        add(ui);
    });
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
    underline_tab(ui, label, selected, TAB_PADDING)
}

const TAB_PADDING: f32 = 16.0;
const FILTER_PADDING: f32 = 8.0;

/// Tighter [`underline_tab_button`] for the narrow list column.
pub(super) fn filter_tab_button(ui: &mut Ui, label: &str, selected: bool) -> egui::Response {
    underline_tab(ui, label, selected, FILTER_PADDING)
}

pub(super) fn filter_tab_width(ui: &Ui, label: &str, selected: bool) -> f32 {
    let galley =
        ui.painter()
            .layout_no_wrap(label.to_string(), tab_font(selected), theme::TEXT_PRIMARY);
    galley.size().x + FILTER_PADDING
}

fn tab_font(selected: bool) -> egui::FontId {
    egui::FontId::new(
        12.0,
        if selected {
            theme::bold_family()
        } else {
            egui::FontFamily::Proportional
        },
    )
}

fn underline_tab(ui: &mut Ui, label: &str, selected: bool, padding: f32) -> egui::Response {
    let font = tab_font(selected);
    let galley = ui
        .painter()
        .layout_no_wrap(label.to_string(), font.clone(), theme::TEXT_PRIMARY);
    let size = vec2(galley.size().x + padding, 28.0);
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

pub(super) fn text_area(edit: TextEdit<'_>) -> TextEdit<'_> {
    edit.font(egui::FontId::proportional(INPUT_FONT))
        .text_color(theme::TEXT_PRIMARY)
        .margin(Margin::symmetric(9, 7))
}

/// Dropdown with the Settings shape, both closed and open.
pub(super) fn combo(ui: &mut Ui, combo: ComboBox, menu: impl FnOnce(&mut Ui)) {
    let padding = ui.spacing().button_padding;
    ui.spacing_mut().button_padding = vec2(8.0, 2.0);
    theme::with_field_style(ui, |ui| {
        combo.height(280.0).show_ui(ui, |ui| {
            // Popups start from the global style, so the row shapes are needed here.
            theme::apply_row_style(ui);
            ui.spacing_mut().item_spacing.y = 2.0;
            ui.spacing_mut().button_padding = vec2(8.0, 5.0);
            menu(ui);
        });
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
        .corner_radius(CornerRadius::same(theme::RADIUS_BOX))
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

/// Notice in a neutral box; only the dot carries the severity.
pub(super) fn notice_banner(ui: &mut Ui, text: &str, color: Color32) {
    neutral_box(ui, Margin::symmetric(10, 7), |ui| {
        ui.horizontal(|ui| {
            theme::status_dot(ui, color);
            ui.add(egui::Label::new(RichText::new(text).size(11.5).color(theme::TEXT_BODY)).wrap());
        });
    });
}

/// Transient feedback banner with a dismiss button; returns true once it was dismissed.
pub(super) fn dismissible_banner(ui: &mut Ui, text: &str, color: Color32) -> bool {
    let mut dismissed = false;
    neutral_box(ui, Margin::symmetric(10, 3), |ui| {
        ui.horizontal(|ui| {
            ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                if header_icon_button(ui, "Dismiss", crate::icons::paint_close).clicked() {
                    dismissed = true;
                }
                ui.with_layout(Layout::left_to_right(Align::Center), |ui| {
                    theme::status_dot(ui, color);
                    ui.add(
                        egui::Label::new(RichText::new(text).size(11.5).color(theme::TEXT_BODY))
                            .wrap(),
                    );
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
    ui.add(theme::Field(
        field(TextEdit::singleline(value))
            .hint_text(muted_hint(hint))
            .desired_width(f32::INFINITY),
    ));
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

/// Collapsible title with a one-line summary of what it hides; true when clicked.
pub(super) fn section_toggle(ui: &mut Ui, title: &str, summary: &str, open: bool) -> bool {
    let resp = ui
        .horizontal(|ui| {
            ui.spacing_mut().item_spacing.x = 6.0;
            crate::icons::draw_icon(
                ui,
                12.0,
                theme::TEXT_MUTED,
                if open {
                    crate::icons::paint_chevron_down
                } else {
                    crate::icons::paint_chevron_right
                },
            );
            let title = RichText::new(title)
                .size(11.0)
                .strong()
                .color(theme::TEXT_MUTED);
            ui.add(egui::Label::new(title).selectable(false));
            if !open && !summary.is_empty() {
                let summary = RichText::new(summary).size(11.0).color(theme::TEXT_DIM);
                ui.add(egui::Label::new(summary).truncate().selectable(false));
            }
            ui.allocate_space(vec2(ui.available_width(), 0.0));
        })
        .response
        .interact(Sense::click());
    pointer_on_hover(ui, resp).clicked()
}

/// Checkbox with square corners, so that it does not read as a radio button.
pub(super) fn check_box(ui: &mut Ui, value: &mut bool, label: &str) {
    // Not in a `scope`: a child `Ui` would stop the surrounding row from wrapping.
    let saved = ui.visuals().widgets.clone();
    let widgets = &mut ui.visuals_mut().widgets;
    for state in [
        &mut widgets.inactive,
        &mut widgets.hovered,
        &mut widgets.active,
    ] {
        state.corner_radius = CornerRadius::same(theme::RADIUS_CHECK);
    }
    ui.checkbox(value, RichText::new(label).size(INPUT_FONT));
    ui.visuals_mut().widgets = saved;
}
