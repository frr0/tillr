//! Widgets for the Scheduler sidebar section, manager/detail modal, and composer quick-schedule.

use crate::protocol::{
    AGENT_ORDER, AgentType, ClaudePermissionMode, EffortLevel, NativeBillingMode,
};
use crate::schedules::{
    ActionKind, CRON_PRESETS, DetailTab, INTERVAL_PRESETS, IntervalUnit, KNOWN_QUOTA_BUCKETS,
    MAX_ORCH_MAX_ISSUES, MAX_SHELL_TIMEOUT_MS, MIN_SHELL_TIMEOUT_MS, OrchRunItem, OrchTone,
    QUOTA_PACED_EFFORT_OPTIONS, QuotaPacedWindowRow, ScheduleAction, ScheduleJob,
    ScheduleJobStatus, ScheduleMissedPolicy, ScheduleModalView, ScheduleRun, ScheduleRunStatus,
    ScheduleTrigger, SchedulesTab, TriggerKind, UNATTENDED_AUTO_PERMISSION_WARNING,
    add_minutes_local_input, agent_supports_effort, format_action_summary, format_candidate_weekly,
    format_clock_time, format_duration_ms, format_pct_compact, format_relative_time_from_now,
    format_schedule_subtitle, format_timestamp, format_trigger_summary, format_wakeup_reason,
    is_agy_bucket, orch_outcome_style, permission_mode_warns_unattended, quota_bucket_label,
    tomorrow_at_local_input, web_url,
};
use crate::state::TillrApp;
use crate::ui::{
    SETTINGS_CARD_RADIUS, SETTINGS_RADIUS, apply_flat_settings_radii, ext_separator,
    flat_rect_icon_button,
};
use crate::{icons, theme};
use chrono::{Local, Utc};
use egui::{
    Align, Color32, ComboBox, CornerRadius, Key, Layout, Margin, Rect, RichText, ScrollArea, Sense,
    Stroke, StrokeKind, TextEdit, Ui, pos2, vec2,
};

fn paint_clock(p: &egui::Painter, r: Rect, color: Color32) {
    let c = r.center();
    let rad = r.width().min(r.height()) * 0.44;
    let stroke = Stroke::new(1.5_f32, color);
    p.circle_stroke(c, rad, stroke);
    p.line_segment([c, pos2(c.x, c.y - rad * 0.56)], stroke);
    p.line_segment([c, pos2(c.x + rad * 0.44, c.y + rad * 0.22)], stroke);
}

fn job_status_color(status: ScheduleJobStatus) -> Color32 {
    match status {
        ScheduleJobStatus::Running => theme::EMERALD,
        ScheduleJobStatus::Scheduled => theme::SKY,
        ScheduleJobStatus::WaitingQuota => theme::AMBER,
        ScheduleJobStatus::Completed => theme::EMERALD_SOFT,
        ScheduleJobStatus::Failed => theme::RED,
        ScheduleJobStatus::Paused => theme::TEXT_MUTED,
        ScheduleJobStatus::Cancelled => theme::TEXT_DIM,
    }
}

fn run_status_color(status: ScheduleRunStatus) -> Color32 {
    match status {
        ScheduleRunStatus::Running => theme::EMERALD,
        ScheduleRunStatus::Completed => theme::EMERALD_SOFT,
        ScheduleRunStatus::Failed => theme::RED,
        ScheduleRunStatus::Cancelled => theme::TEXT_DIM,
    }
}

const ORCH_PACED_NOTE: &str = "Orch uses the worker configured in the repository; quota pacing only decides when to start it.";

/// Shared modal control height (balanced for 12.5px input typography).
const SCHEDULE_CONTROL_HEIGHT: f32 = 26.0;
const SCHEDULE_INPUT_FONT: f32 = 12.5;
const SCHEDULE_LABEL_FONT: f32 = 11.0;
/// Room kept right of scrolled content so it never touches the floating scrollbar.
const SCROLL_GUTTER: i8 = 12;
/// Breathing room below scrolled content before the footer divider.
const SCROLL_BOTTOM_PAD: i8 = 18;
/// Height of the form footer: separator, padding, and one row of buttons.
const FOOTER_HEIGHT: f32 = 52.0;
const MODAL_WIDTH: f32 = 720.0;
const MODAL_HEIGHT: f32 = 660.0;
/// `crate::ui::modal_frame()` adds 20 px padding per side.
const MODAL_FRAME_PAD: f32 = 40.0;
/// Horizontal margin added by `schedule_field` (`9 + 9 px`).
const FIELD_H_MARGIN: f32 = 18.0;

/// Fixed column widths for the aligned Quota buckets table (fits cleanly in `MODAL_WIDTH`).
const BUCKET_COL_W: f32 = 148.0;
const PRIORITY_COL_W: f32 = 58.0;
const MODEL_COL_W: f32 = 186.0;
const EFFORT_COL_W: f32 = 88.0;
const MAX_COL_W: f32 = 82.0;
const BUCKET_COL_GAP: f32 = 10.0;

/// Fixed column widths for the aligned Time windows table.
const WIN_NAME_W: f32 = 122.0;
const WIN_TIME_INPUT_INNER_W: f32 = 46.0;
const WIN_TIME_W: f32 = 152.0;
const WIN_FLOOR_W: f32 = 64.0;
const WIN_RUN_W: f32 = 54.0;
const WIN_DRAIN_W: f32 = 114.0;
const WIN_COL_GAP: f32 = 8.0;

/// Translucent dark-surface tint using gamma-space alpha (avoids linear-space washout).
fn tinted_fill(color: Color32, alpha: f32) -> Color32 {
    color.gamma_multiply(alpha)
}

fn bucket_brand_color(bucket: &str) -> Color32 {
    match bucket {
        "claude" => theme::CLAUDE,
        "agy:gemini" => theme::AGY,
        "agy:claude" => theme::VIOLET,
        "codex" => theme::CODEX,
        "opencode" => theme::OPENCODE,
        "copilot" => theme::COPILOT,
        "kimi" => theme::KIMI,
        "grok" => theme::GROK,
        b if b.starts_with("agy:") => theme::AGY,
        _ => theme::TEXT_MUTED,
    }
}

fn muted_hint(text: impl Into<String>) -> RichText {
    RichText::new(text.into())
        .size(SCHEDULE_INPUT_FONT)
        .color(theme::TEXT_DIM)
}

fn status_badge(ui: &mut Ui, label: &str, color: Color32) {
    egui::Frame::new()
        .fill(tinted_fill(color, 0.14))
        .stroke(Stroke::new(1.0_f32, tinted_fill(color, 0.32)))
        .corner_radius(CornerRadius::same(theme::RADIUS_PILL))
        .inner_margin(Margin::symmetric(8, 2))
        .show(ui, |ui| {
            ui.horizontal(|ui| {
                ui.spacing_mut().item_spacing.x = 5.0;
                let (dot_r, _) = ui.allocate_exact_size(vec2(6.0, 6.0), Sense::hover());
                ui.painter().circle_filled(dot_r.center(), 2.75, color);
                ui.label(RichText::new(label).size(10.5).strong().color(color));
            });
        });
}

fn info_pill(ui: &mut Ui, label: &str, color: Color32) {
    egui::Frame::new()
        .fill(tinted_fill(color, 0.10))
        .stroke(Stroke::new(1.0_f32, tinted_fill(color, 0.28)))
        .corner_radius(CornerRadius::same(theme::RADIUS_PILL))
        .inner_margin(Margin::symmetric(7, 2))
        .show(ui, |ui| {
            ui.label(RichText::new(label).size(10.0).color(color));
        });
}

fn paced_effort_label(effort: Option<&str>) -> &'static str {
    match effort {
        Some("low") => "Low",
        Some("medium") => "Medium",
        Some("high") => "High",
        Some("xhigh") => "XHigh",
        Some("max") => "Max",
        _ => "Auto",
    }
}

/// Paints a dark elevated card with a subtle semantic tint and a crisp 3 px left bar
/// *behind* its children so text and badges remain 100% sharp.
fn paint_accent_card(
    ui: &mut Ui,
    accent: Color32,
    tint_alpha: f32,
    stroke_alpha: f32,
    inner_margin: Margin,
    add: impl FnOnce(&mut Ui),
) {
    let bg_idx = ui.painter().add(egui::Shape::Noop);
    let resp = egui::Frame::new()
        .corner_radius(SETTINGS_CARD_RADIUS)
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
    let bar_h = (rect.height() - 12.0).max(8.0);
    let bar_rect = Rect::from_min_size(
        pos2(rect.left() + 3.0, rect.center().y - bar_h * 0.5),
        vec2(3.0, bar_h),
    );
    ui.painter().set(
        bg_idx,
        egui::Shape::Vec(vec![
            egui::Shape::rect_filled(rect, SETTINGS_CARD_RADIUS, theme::BG_SUBTLE),
            egui::Shape::rect_filled(rect, SETTINGS_CARD_RADIUS, tinted_fill(accent, tint_alpha)),
            egui::Shape::rect_filled(bar_rect, CornerRadius::same(2), accent),
            egui::Shape::rect_stroke(
                rect,
                SETTINGS_CARD_RADIUS,
                Stroke::new(1.0_f32, tinted_fill(accent, stroke_alpha)),
                StrokeKind::Inside,
            ),
        ]),
    );
}

/// Exact-width cell so table headers and rows share identical pixel column positions.
fn fixed_col(ui: &mut Ui, width: f32, height: f32, add: impl FnOnce(&mut Ui)) {
    ui.allocate_ui_with_layout(
        vec2(width, height),
        Layout::left_to_right(Align::Center),
        |ui| {
            ui.set_min_size(vec2(width, height));
            ui.set_max_width(width);
            ui.spacing_mut().interact_size.y = height;
            add(ui);
        },
    );
}

fn draw_decision_banner(ui: &mut Ui, job: &ScheduleJob) {
    let qs = job.quota_status.as_ref();
    let decision = qs.and_then(|q| q.decision.as_ref());
    let now = Utc::now();
    let accent = if job.status == ScheduleJobStatus::WaitingQuota {
        theme::AMBER
    } else if decision.is_some_and(|d| d.should_run) {
        theme::EMERALD_SOFT
    } else {
        theme::SKY
    };

    let reason = qs
        .and_then(|q| q.reason.as_deref())
        .filter(|s| !s.trim().is_empty())
        .or_else(|| {
            decision
                .map(|d| d.reason.as_str())
                .filter(|s| !s.trim().is_empty())
        })
        .or_else(|| {
            qs.and_then(|q| q.note.as_deref())
                .filter(|s| !s.trim().is_empty())
        });

    let wakeup = decision
        .and_then(|d| d.next_wakeup_at.as_deref())
        .or_else(|| qs.and_then(|q| q.next_check_at.as_deref()))
        .or(job.next_run_at.as_deref());

    paint_accent_card(ui, accent, 0.05, 0.24, Margin::symmetric(12, 8), |ui| {
        ui.spacing_mut().interact_size.y = 18.0;
        ui.spacing_mut().item_spacing.y = 3.0;
        // Top row: headline leading the banner (no duplicate status pill from the header).
        let headline = reason.unwrap_or(job.status.label());
        ui.label(
            RichText::new(headline)
                .size(12.5)
                .strong()
                .color(theme::TEXT_PRIMARY),
        );

        let has_meta = decision.is_some_and(|d| {
            d.active_window_name.is_some() || d.reserve_floor_five_hour_pct.is_some()
        }) || wakeup.is_some();
        if has_meta {
            ui.add_space(2.0);
            ui.horizontal_wrapped(|ui| {
                ui.spacing_mut().item_spacing.x = 8.0;
                if let Some(win) = decision.and_then(|d| d.active_window_name.as_deref()) {
                    let floor_part = decision
                        .and_then(|d| d.reserve_floor_five_hour_pct)
                        .map(|f| format!(" · floor {}%", format_pct_compact(f)))
                        .unwrap_or_default();
                    info_pill(ui, &format!("{win}{floor_part}"), theme::SKY);
                } else if let Some(floor) = decision.and_then(|d| d.reserve_floor_five_hour_pct) {
                    info_pill(
                        ui,
                        &format!("Floor {}%", format_pct_compact(floor)),
                        theme::SKY,
                    );
                }
                if let Some(at) = wakeup {
                    let rel = format_relative_time_from_now(at, now);
                    if !rel.is_empty() {
                        let clock = format_clock_time(at)
                            .map(|c| format!(" ({c})"))
                            .unwrap_or_default();
                        let why = decision
                            .and_then(|d| d.next_wakeup_reason.as_deref())
                            .map(|r| format!(" · {}", format_wakeup_reason(r)))
                            .unwrap_or_default();
                        ui.label(
                            RichText::new(format!("Next wake-up: {rel}{clock}{why}"))
                                .size(11.0)
                                .color(theme::TEXT_MUTED),
                        );
                    }
                }
            });
        }

        if let Some(d) = decision
            && !d.candidates.is_empty()
        {
            ui.add_space(4.0);
            let (sep_rect, _) =
                ui.allocate_exact_size(vec2(ui.available_width(), 1.0), Sense::hover());
            ui.painter()
                .rect_filled(sep_rect, 0.0, theme::BORDER.gamma_multiply(0.85));
            ui.add_space(4.0);

            for c in &d.candidates {
                ui.horizontal(|ui| {
                    ui.spacing_mut().item_spacing.x = 12.0;
                    // Column 1: status dot + monospace bucket name
                    fixed_col(ui, 114.0, 18.0, |ui| {
                        ui.spacing_mut().item_spacing.x = 6.0;
                        let dot_color = if c.eligible {
                            theme::EMERALD_SOFT
                        } else {
                            theme::TEXT_DIM
                        };
                        let (r, _) = ui.allocate_exact_size(vec2(7.0, 7.0), Sense::hover());
                        ui.painter().circle_filled(r.center(), 3.0, dot_color);
                        ui.label(
                            RichText::new(&c.bucket)
                                .monospace()
                                .size(11.0)
                                .strong()
                                .color(if c.eligible {
                                    theme::TEXT_PRIMARY
                                } else {
                                    theme::TEXT_BODY
                                }),
                        );
                    });

                    // Column 2: aligned 5h percentage
                    fixed_col(ui, 56.0, 18.0, |ui| {
                        if let Some(five_h) = c.five_hour_remaining {
                            ui.label(
                                RichText::new(format!("5h {}%", format_pct_compact(five_h)))
                                    .monospace()
                                    .size(10.5)
                                    .color(theme::TEXT_BODY),
                            );
                        } else {
                            ui.label(
                                RichText::new("5h —")
                                    .monospace()
                                    .size(10.5)
                                    .color(theme::TEXT_DIM),
                            );
                        }
                    });

                    // Column 3: weekly budget, state / skip reason + optional expiring pill (wraps within card).
                    let rem_w = ui.available_width().max(60.0);
                    ui.allocate_ui_with_layout(
                        vec2(rem_w, 18.0),
                        Layout::left_to_right(Align::Center),
                        |ui| {
                            ui.set_max_width(rem_w);
                            ui.horizontal_wrapped(|ui| {
                                ui.spacing_mut().item_spacing.x = 6.0;
                                if let Some(weekly) = format_candidate_weekly(c, Utc::now()) {
                                    ui.add(
                                        egui::Label::new(
                                            RichText::new(weekly)
                                                .monospace()
                                                .size(10.5)
                                                .color(theme::TEXT_MUTED),
                                        )
                                        .wrap(),
                                    );
                                }
                                if c.expiring_surplus == Some(true) {
                                    info_pill(ui, "expiring", theme::AMBER_SOFT);
                                }
                                let state = if c.eligible {
                                    "eligible"
                                } else {
                                    c.reason.as_deref().unwrap_or("skipped")
                                };
                                ui.add(
                                    egui::Label::new(RichText::new(state).size(11.0).color(
                                        if c.eligible {
                                            theme::EMERALD_SOFT
                                        } else {
                                            theme::TEXT_MUTED
                                        },
                                    ))
                                    .wrap(),
                                );
                            });
                        },
                    );
                });
            }
        }
    });
}

/// Flat Settings look for the whole modal. Rows are as tall as a control, so that labels
/// stay centered next to fields, dropdowns and buttons.
fn apply_modal_style(ui: &mut Ui) {
    apply_flat_settings_radii(ui);
    ui.spacing_mut().interact_size.y = SCHEDULE_CONTROL_HEIGHT;
    ui.visuals_mut().widgets.inactive.bg_stroke = Stroke::new(1.0_f32, theme::BORDER);
    ui.visuals_mut().widgets.hovered.bg_stroke = Stroke::new(1.0_f32, theme::BORDER_STRONG);
    // `theme.rs` sets `noninteractive.weak_bg_fill` to TRANSPARENT, which makes egui's
    // `add_enabled_ui(false, ...)` / `add_enabled(false, ...)` fade disabled widgets out to
    // 0% alpha (invisible). Override locally so disabled controls dim legibly instead.
    ui.visuals_mut().widgets.noninteractive.weak_bg_fill = theme::BG_SUBTLE;
}

fn pointer_on_hover(ui: &Ui, resp: egui::Response) -> egui::Response {
    if resp.enabled() && resp.hovered() {
        ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
    }
    resp
}

fn schedule_button<'a>(text: impl Into<egui::WidgetText>) -> egui::Button<'a> {
    egui::Button::new(text.into())
        .corner_radius(SETTINGS_RADIUS)
        .min_size(vec2(0.0, SCHEDULE_CONTROL_HEIGHT))
}

fn schedule_field(edit: TextEdit<'_>) -> TextEdit<'_> {
    edit.font(egui::FontId::proportional(SCHEDULE_INPUT_FONT))
        .text_color(theme::TEXT_PRIMARY)
        .margin(Margin::symmetric(9, 3))
        .min_size(vec2(0.0, SCHEDULE_CONTROL_HEIGHT))
        .vertical_align(Align::Center)
}

/// High-contrast primary CTA using the app's terracotta accent.
/// Uses `theme::BG_BASE` label text for >6:1 contrast against `theme::TERRACOTTA`.
fn primary_button(ui: &mut Ui, label: &str, enabled: bool) -> egui::Response {
    let widgets = ui.visuals().widgets.clone();
    let w = &mut ui.visuals_mut().widgets;
    if enabled {
        w.inactive.bg_fill = theme::TERRACOTTA;
        w.inactive.weak_bg_fill = theme::TERRACOTTA;
        w.inactive.bg_stroke = Stroke::NONE;
        w.hovered.bg_fill = theme::TERRACOTTA_SOFT;
        w.hovered.weak_bg_fill = theme::TERRACOTTA_SOFT;
        w.hovered.bg_stroke = Stroke::NONE;
        w.active.bg_fill = theme::TERRACOTTA;
        w.active.weak_bg_fill = theme::TERRACOTTA;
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
    let resp = ui.add_enabled(enabled, schedule_button(text));
    ui.visuals_mut().widgets = widgets;
    pointer_on_hover(ui, resp)
}

/// Lightweight borderless control for back navigation and subtle row removals.
fn ghost_action_button(
    ui: &mut Ui,
    label: &str,
    fg: Color32,
    hover_fg: Color32,
    enabled: bool,
) -> egui::Response {
    let font_id = egui::FontId::proportional(11.5);
    let galley = ui.painter().layout_no_wrap(label.to_string(), font_id, fg);
    let size = vec2(galley.size().x + 16.0, SCHEDULE_CONTROL_HEIGHT);
    let (rect, resp) = ui.allocate_exact_size(
        size,
        if enabled {
            Sense::click()
        } else {
            Sense::hover()
        },
    );
    let hovered = enabled && resp.hovered();
    if hovered {
        ui.painter()
            .rect_filled(rect, SETTINGS_RADIUS, theme::BG_ELEVATED);
    }
    let text_color = if !enabled {
        theme::TEXT_DIM
    } else if hovered {
        hover_fg
    } else {
        fg
    };
    ui.painter().text(
        rect.center(),
        egui::Align2::CENTER_CENTER,
        label,
        egui::FontId::proportional(11.5),
        text_color,
    );
    resp.widget_info(|| egui::WidgetInfo::labeled(egui::WidgetType::Button, enabled, label));
    pointer_on_hover(ui, resp)
}

/// Secondary action with a restrained resting border and clean hover fill.
fn small_action_button(ui: &mut Ui, label: &str, fg: Color32, enabled: bool) -> egui::Response {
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
    let resp = ui.add_enabled(enabled, schedule_button(text));
    ui.visuals_mut().widgets = widgets;
    pointer_on_hover(ui, resp)
}

/// View-level navigation tab with a bottom terracotta underline anchored on the header divider.
fn underline_tab_button(ui: &mut Ui, label: &str, selected: bool) -> egui::Response {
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
            .rect_filled(line, CornerRadius::same(1), theme::TERRACOTTA);
    }
    resp.widget_info(|| {
        egui::WidgetInfo::selected(egui::WidgetType::SelectableLabel, true, selected, label)
    });
    pointer_on_hover(ui, resp)
}

/// Segment inside a cohesive `segmented_control` track.
fn tab_button(ui: &mut Ui, label: &str, selected: bool) -> egui::Response {
    let widgets = ui.visuals().widgets.clone();
    let w = &mut ui.visuals_mut().widgets;
    if selected {
        w.inactive.bg_fill = theme::BG_ELEVATED;
        w.inactive.weak_bg_fill = theme::BG_ELEVATED;
        w.inactive.bg_stroke = Stroke::new(1.0_f32, theme::TERRACOTTA.gamma_multiply(0.70));
        w.hovered.bg_fill = theme::BG_ELEVATED;
        w.hovered.weak_bg_fill = theme::BG_ELEVATED;
        w.hovered.bg_stroke = Stroke::new(1.0_f32, theme::TERRACOTTA.gamma_multiply(0.90));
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
    let resp = ui.add(schedule_button(text));
    ui.visuals_mut().widgets = widgets;
    pointer_on_hover(ui, resp)
}

/// Cohesive segmented control track for Trigger and Action selectors.
fn segmented_control<T: Copy + PartialEq>(
    ui: &mut Ui,
    options: impl IntoIterator<Item = (T, &'static str)>,
    current: T,
) -> Option<T> {
    let mut picked = None;
    egui::Frame::new()
        .fill(theme::BG_BASE)
        .stroke(Stroke::new(1.0_f32, theme::BORDER))
        .corner_radius(CornerRadius::same(8))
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

fn text_area(edit: TextEdit<'_>) -> TextEdit<'_> {
    edit.font(egui::FontId::proportional(SCHEDULE_INPUT_FONT))
        .text_color(theme::TEXT_PRIMARY)
        .margin(Margin::symmetric(9, 7))
}

/// Dropdown with the Settings shape, both closed and open.
fn combo(ui: &mut Ui, combo: ComboBox, menu: impl FnOnce(&mut Ui)) {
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

/// Checkbox whose box stays visible when unchecked.
fn checkbox(ui: &mut Ui, value: &mut bool, label: impl Into<egui::WidgetText>) -> egui::Response {
    let widgets = ui.visuals().widgets.clone();
    let w = &mut ui.visuals_mut().widgets;
    w.inactive.bg_stroke = Stroke::new(1.0_f32, theme::TEXT_DIM);
    for state in [&mut w.inactive, &mut w.hovered, &mut w.active] {
        state.bg_fill = theme::BG_BASE;
        state.corner_radius = CornerRadius::same(3);
    }
    let resp = ui.checkbox(value, label);
    ui.visuals_mut().widgets = widgets;
    pointer_on_hover(ui, resp)
}

/// Close / refresh buttons of the modal header.
fn header_icon_button(
    ui: &mut Ui,
    tooltip: &str,
    paint: impl FnOnce(&egui::Painter, Rect, Color32),
) -> egui::Response {
    flat_rect_icon_button(ui, SCHEDULE_CONTROL_HEIGHT, tooltip, paint)
}

/// Vertical scroll area whose content keeps clear of the scrollbar and footer divider.
fn scroll_body(ui: &mut Ui, area: ScrollArea, add: impl FnOnce(&mut Ui)) {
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

fn card_frame(margin: Margin) -> egui::Frame {
    egui::Frame::new()
        .fill(theme::BG_SUBTLE)
        .stroke(Stroke::new(1.0_f32, theme::BORDER))
        .corner_radius(SETTINGS_CARD_RADIUS)
        .inner_margin(margin)
}

fn subtle_row_divider(ui: &mut Ui) {
    let (rect, _) = ui.allocate_exact_size(vec2(ui.available_width(), 1.0), Sense::hover());
    ui.painter()
        .rect_filled(rect, 0.0, theme::BORDER.gamma_multiply(0.65));
}

fn form_label(ui: &mut Ui, text: &str) {
    ui.label(
        RichText::new(text)
            .size(SCHEDULE_LABEL_FONT)
            .strong()
            .color(theme::TEXT_MUTED),
    );
}

fn table_col_header(ui: &mut Ui, width: f32, text: &str) {
    fixed_col(ui, width, 16.0, |ui| {
        ui.label(
            RichText::new(text)
                .size(10.5)
                .strong()
                .color(theme::TEXT_DIM),
        );
    });
}

fn notice_banner(ui: &mut Ui, text: &str, color: Color32) {
    paint_accent_card(ui, color, 0.07, 0.30, Margin::symmetric(10, 7), |ui| {
        ui.label(RichText::new(text).size(11.5).color(color));
    });
}

/// Collapsible `SCHEDULES (N)` section in the left sidebar.
pub(crate) fn draw_sidebar_section(app: &mut TillrApp, ui: &mut Ui) {
    let sidebar_jobs: Vec<ScheduleJob> =
        app.schedules.sidebar_jobs().into_iter().cloned().collect();
    let count = sidebar_jobs.len();
    let open = app.schedules.sidebar_open;
    let mut toggle_open = false;
    let mut open_new = false;
    let mut open_manager = false;
    let mut open_job: Option<String> = None;

    ui.horizontal(|ui| {
        ui.spacing_mut().item_spacing.x = 4.0;
        let chevron = if open { "\u{25be}" } else { "\u{25b8}" };
        let header_w = (ui.available_width() - 26.0).max(60.0);
        let (rect, resp) = ui.allocate_exact_size(vec2(header_w, 24.0), Sense::click());
        if resp.hovered() {
            ui.painter()
                .rect_filled(rect, CornerRadius::same(8), theme::BG_SURFACE);
            ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
        }
        let p = ui.painter();
        let clock_rect =
            Rect::from_center_size(pos2(rect.left() + 12.0, rect.center().y), vec2(12.0, 12.0));
        paint_clock(p, clock_rect, theme::TEXT_DIM);
        p.text(
            pos2(rect.left() + 24.0, rect.center().y),
            egui::Align2::LEFT_CENTER,
            format!("{chevron} SCHEDULES ({count})"),
            egui::FontId::proportional(10.5),
            theme::TEXT_DIM,
        );
        if resp.clicked() {
            toggle_open = true;
        }

        if icons::icon_button(
            ui,
            22.0,
            theme::BG_ELEVATED,
            "New schedule",
            icons::paint_plus,
            theme::TEXT_MUTED,
            theme::TEXT_PRIMARY,
        )
        .clicked()
        {
            open_new = true;
        }
    });

    if open {
        let now = Utc::now();
        ui.add_space(2.0);
        if sidebar_jobs.is_empty() {
            ui.horizontal(|ui| {
                ui.add_space(10.0);
                ui.label(
                    RichText::new("No active schedules")
                        .size(11.0)
                        .color(theme::TEXT_DIM),
                );
            });
        } else {
            for job in sidebar_jobs.iter().take(6) {
                let mut subtitle = format_schedule_subtitle(job, now);
                if subtitle.is_empty() {
                    subtitle = format_trigger_summary(&job.trigger);
                }
                let dot_color = job_status_color(job.status);
                let (rect, resp) =
                    ui.allocate_exact_size(vec2(ui.available_width(), 34.0), Sense::click());
                if resp.hovered() {
                    ui.painter()
                        .rect_filled(rect, CornerRadius::same(8), theme::BG_SURFACE);
                    ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
                }
                if ui.is_rect_visible(rect) {
                    let p = ui.painter();
                    p.circle_filled(pos2(rect.left() + 12.0, rect.center().y), 3.5, dot_color);
                    let text_clip = Rect::from_min_max(
                        pos2(rect.left() + 24.0, rect.top()),
                        pos2(rect.right() - 6.0, rect.bottom()),
                    );
                    let clipped = p.with_clip_rect(text_clip.intersect(ui.clip_rect()));
                    clipped.text(
                        pos2(rect.left() + 24.0, rect.top() + 10.5),
                        egui::Align2::LEFT_CENTER,
                        &job.name,
                        egui::FontId::proportional(12.0),
                        theme::TEXT_BODY,
                    );
                    clipped.text(
                        pos2(rect.left() + 24.0, rect.top() + 24.0),
                        egui::Align2::LEFT_CENTER,
                        &subtitle,
                        egui::FontId::proportional(10.0),
                        theme::TEXT_DIM,
                    );
                }
                if resp
                    .on_hover_text(format!(
                        "{}\n{}\n{}",
                        job.name,
                        format_trigger_summary(&job.trigger),
                        format_action_summary(&job.action)
                    ))
                    .clicked()
                {
                    open_job = Some(job.id.clone());
                }
            }
        }
        ui.add_space(2.0);
        let manage = ui.add(
            egui::Button::new(
                RichText::new("Manage all…")
                    .size(11.0)
                    .color(theme::TEXT_MUTED),
            )
            .fill(Color32::TRANSPARENT)
            .stroke(Stroke::NONE),
        );
        if manage.hovered() {
            ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
        }
        if manage.clicked() {
            open_manager = true;
        }
    }

    let (line, _) = ui.allocate_exact_size(vec2(ui.available_width(), 1.0), Sense::hover());
    ui.painter().rect_filled(line, 0.0, theme::BORDER);
    ui.add_space(6.0);

    if toggle_open {
        app.schedules.sidebar_open = !app.schedules.sidebar_open;
    }
    if open_new {
        app.open_new_schedule_modal();
    } else if open_manager {
        app.open_schedules_manager();
    } else if let Some(job_id) = open_job {
        app.open_schedule_detail(&job_id, DetailTab::Config);
    }
}

/// Clock button shown next to Send/Stop in the composer card.
pub(crate) fn draw_composer_clock_button(app: &mut TillrApp, ui: &mut Ui) {
    let (rect, resp) = ui.allocate_exact_size(vec2(34.0, 34.0), Sense::click());
    if resp.hovered() {
        ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
    }
    let p = ui.painter();
    p.rect_filled(
        rect,
        CornerRadius::same(theme::RADIUS_MD),
        if resp.hovered() {
            theme::BORDER
        } else {
            theme::BG_ELEVATED
        },
    );
    p.rect_stroke(
        rect,
        CornerRadius::same(theme::RADIUS_MD),
        Stroke::new(1.0_f32, theme::BORDER_STRONG),
        StrokeKind::Inside,
    );
    paint_clock(
        p,
        rect.shrink(9.0),
        if resp.hovered() {
            theme::TEXT_PRIMARY
        } else {
            theme::TEXT_MUTED
        },
    );
    if resp.on_hover_text("Schedule this message").clicked() {
        app.open_new_schedule_from_composer(None);
    }
}

/// Chip shown above the composer when the active agent/model quota is depleted (0% remaining).
pub(crate) fn draw_depleted_quota_chip(app: &mut TillrApp, ui: &mut Ui) {
    let Some(info) = app.active_composer_depleted_quota() else {
        return;
    };
    let mut text = info.label.to_string();
    if let Some(resets) = info.resets_at.as_deref()
        && let Some(clock) = format_clock_time(resets)
    {
        text = format!("{} (resets ~{clock})", info.label);
    }
    let mut clicked = false;
    ui.horizontal(|ui| {
        let resp = ui
            .add(
                egui::Button::new(
                    RichText::new(format!("⏱ {text}"))
                        .size(11.5)
                        .strong()
                        .color(theme::AMBER_SOFT),
                )
                .fill(tinted_fill(theme::AMBER, 0.12))
                .stroke(Stroke::new(1.0_f32, tinted_fill(theme::AMBER, 0.36)))
                .corner_radius(CornerRadius::same(theme::RADIUS_PILL)),
            )
            .on_hover_text(format!(
                "Schedule with quota reset trigger for {}",
                info.bucket
            ));
        if resp.hovered() {
            ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
        }
        if resp.clicked() {
            clicked = true;
        }
    });
    ui.add_space(6.0);
    if clicked {
        app.open_new_schedule_from_composer(Some(info.bucket));
    }
}

/// Unified `Modal::Schedules` dialog (Manager list + Create / Detail & Run History).
pub(crate) fn draw_modal(app: &mut TillrApp, ctx: &egui::Context, backdrop_clicked: bool) {
    let mut close = backdrop_clicked || ctx.input(|i| i.key_pressed(Key::Escape));
    let view = app.schedules.view.clone();

    let screen = ctx.screen_rect();
    let modal_w = (screen.width() - MODAL_FRAME_PAD - 32.0).clamp(480.0, MODAL_WIDTH);
    let modal_h = (screen.height() - MODAL_FRAME_PAD - 32.0).clamp(380.0, MODAL_HEIGHT);

    egui::Window::new("schedules_modal")
        .title_bar(false)
        .collapsible(false)
        .resizable(false)
        .order(egui::Order::Foreground)
        .anchor(egui::Align2::CENTER_CENTER, [0.0, 0.0])
        .fixed_size(vec2(modal_w, modal_h))
        .frame(crate::ui::modal_frame())
        .show(ctx, |ui| {
            apply_modal_style(ui);
            match view {
                ScheduleModalView::Manager => draw_manager_view(app, ui, &mut close),
                ScheduleModalView::Create => draw_create_or_detail_view(app, ui, None, &mut close),
                ScheduleModalView::Detail { job_id } => {
                    draw_create_or_detail_view(app, ui, Some(job_id), &mut close)
                }
            }
        });

    if close {
        app.schedules.confirm_delete_id = None;
        app.schedules.invalidate_submit();
        app.modal = None;
    }
}

fn job_list_line(job: &ScheduleJob, now: chrono::DateTime<Utc>) -> String {
    let subtitle = format_schedule_subtitle(job, now);
    if matches!(job.action, ScheduleAction::Orch { .. }) {
        let mut line = format!(
            "{} · {}",
            format_action_summary(&job.action),
            format_trigger_summary(&job.trigger)
        );
        if !subtitle.is_empty() {
            line.push_str(" · ");
            line.push_str(&subtitle);
        }
        return line;
    }
    format!(
        "{subtitle} · {} · {}",
        format_trigger_summary(&job.trigger),
        format_action_summary(&job.action)
    )
}

fn orch_tone_color(tone: OrchTone) -> Color32 {
    match tone {
        OrchTone::Green => theme::EMERALD_SOFT,
        OrchTone::Amber => theme::AMBER_SOFT,
        OrchTone::Neutral => theme::TEXT_MUTED,
        OrchTone::Red => theme::RED,
    }
}

fn orch_badge(ui: &mut Ui, outcome: &str) {
    let (label, tone) = orch_outcome_style(outcome);
    status_badge(ui, label, orch_tone_color(tone));
}

/// `#123` as a link when `url` is a web URL, plain text otherwise.
fn orch_ref(ui: &mut Ui, text: String, url: Option<&str>, clicked: &mut Option<String>) {
    match web_url(url) {
        Some(url) => {
            let resp = ui.link(RichText::new(text).size(11.0));
            if pointer_on_hover(ui, resp).clicked() {
                *clicked = Some(url.to_string());
            }
        }
        None => {
            ui.label(RichText::new(text).size(11.0).color(theme::TEXT_BODY));
        }
    }
}

fn draw_orch_item(ui: &mut Ui, item: &OrchRunItem, clicked: &mut Option<String>) {
    ui.horizontal_wrapped(|ui| {
        ui.spacing_mut().item_spacing.x = 6.0;
        if let Some(num) = item.issue_number {
            orch_ref(ui, format!("#{num}"), item.issue_url.as_deref(), clicked);
        }
        if let Some(num) = item.pr_number {
            ui.label(RichText::new("→").size(11.0).color(theme::TEXT_DIM));
            orch_ref(ui, format!("PR #{num}"), item.pr_url.as_deref(), clicked);
        }
        if let Some(outcome) = item.outcome.as_deref() {
            orch_badge(ui, outcome);
        }
        if let Some(reason) = item.reason.as_deref().filter(|r| !r.trim().is_empty()) {
            ui.label(RichText::new(reason).size(11.0).color(theme::TEXT_MUTED));
        }
    });
}

fn draw_manager_view(app: &mut TillrApp, ui: &mut Ui, close: &mut bool) {
    let (active_n, paused_n, history_n) = app.schedules.tab_counts();
    let busy = app.schedules.busy;

    ui.horizontal(|ui| {
        let (r, _) = ui.allocate_exact_size(vec2(18.0, 18.0), Sense::hover());
        paint_clock(ui.painter(), r, theme::ACCENT);
        ui.label(
            RichText::new("Schedules")
                .size(16.0)
                .strong()
                .color(theme::TEXT_PRIMARY),
        );
        ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
            if header_icon_button(ui, "Close (Esc)", icons::paint_close).clicked() {
                *close = true;
            }
            if primary_button(ui, "+ New Schedule", !busy).clicked() {
                app.open_new_schedule_modal();
            }
            if header_icon_button(ui, "Refresh schedules", icons::paint_refresh).clicked() {
                app.fetch_schedules();
            }
        });
    });

    ui.add_space(10.0);

    ui.horizontal(|ui| {
        ui.spacing_mut().item_spacing.x = 4.0;
        for (tab, label) in [
            (SchedulesTab::Active, format!("Active ({active_n})")),
            (SchedulesTab::Paused, format!("Paused ({paused_n})")),
            (SchedulesTab::History, format!("History ({history_n})")),
        ] {
            if underline_tab_button(ui, &label, app.schedules.tab == tab).clicked() {
                app.schedules.tab = tab;
                app.schedules.confirm_delete_id = None;
            }
        }
    });

    ext_separator(ui);

    if let Some(err) = app.schedules.error.clone() {
        ui.add_space(8.0);
        notice_banner(ui, &err, theme::RED);
    } else if let Some(note) = app.schedules.notice.clone() {
        ui.add_space(8.0);
        notice_banner(ui, &note, theme::EMERALD_SOFT);
    }

    ui.add_space(8.0);

    let jobs: Vec<ScheduleJob> = app
        .schedules
        .jobs_for_tab(app.schedules.tab)
        .into_iter()
        .cloned()
        .collect();
    let now = Utc::now();
    let mut edit_id = None;
    let mut run_id = None;
    let mut pause_id = None;
    let mut resume_id = None;
    let mut delete_id = None;
    let mut confirm_id = app.schedules.confirm_delete_id.clone();

    scroll_body(
        ui,
        ScrollArea::vertical().id_salt("schedules_manager_scroll"),
        |ui| {
            if jobs.is_empty() {
                ui.add_space(40.0);
                ui.vertical_centered(|ui| {
                    let msg = match app.schedules.tab {
                        SchedulesTab::Active => "No active schedules yet.",
                        SchedulesTab::Paused => "No paused schedules.",
                        SchedulesTab::History => "No completed or cancelled schedules.",
                    };
                    ui.label(RichText::new(msg).size(13.0).color(theme::TEXT_DIM));
                });
                return;
            }
            for job in jobs {
                card_frame(Margin::symmetric(12, 10)).show(ui, |ui| {
                    ui.set_width(ui.available_width());
                    ui.horizontal(|ui| {
                        let (dot_r, _) = ui.allocate_exact_size(vec2(10.0, 10.0), Sense::hover());
                        ui.painter().circle_filled(
                            dot_r.center(),
                            4.0,
                            job_status_color(job.status),
                        );
                        ui.label(
                            RichText::new(&job.name)
                                .size(13.0)
                                .strong()
                                .color(theme::TEXT_PRIMARY),
                        );
                        status_badge(ui, job.status.label(), job_status_color(job.status));
                    });
                    ui.add_space(3.0);
                    ui.label(
                        RichText::new(job_list_line(&job, now))
                            .size(11.0)
                            .color(theme::TEXT_MUTED),
                    );
                    if let Some(err) = &job.last_error {
                        ui.add_space(3.0);
                        ui.label(RichText::new(err).size(11.0).color(theme::RED));
                    }
                    ui.add_space(6.0);
                    ui.horizontal(|ui| {
                        ui.spacing_mut().item_spacing.x = 6.0;
                        if small_action_button(ui, "Run now", theme::EMERALD_SOFT, !busy).clicked()
                        {
                            run_id = Some(job.id.clone());
                        }
                        if job.status == ScheduleJobStatus::Paused {
                            if small_action_button(ui, "Resume", theme::SKY, !busy).clicked() {
                                resume_id = Some(job.id.clone());
                            }
                        } else if job.status.is_active()
                            && small_action_button(ui, "Pause", theme::AMBER_SOFT, !busy).clicked()
                        {
                            pause_id = Some(job.id.clone());
                        }
                        if small_action_button(ui, "Edit", theme::TEXT_BODY, true).clicked() {
                            edit_id = Some(job.id.clone());
                        }
                        if confirm_id.as_deref() == Some(job.id.as_str()) {
                            if small_action_button(ui, "Confirm delete", theme::RED, !busy)
                                .clicked()
                            {
                                delete_id = Some(job.id.clone());
                            }
                            if small_action_button(ui, "Cancel", theme::TEXT_MUTED, true).clicked()
                            {
                                confirm_id = None;
                            }
                        } else if small_action_button(ui, "Delete", theme::RED, !busy).clicked() {
                            confirm_id = Some(job.id.clone());
                        }
                    });
                });
                ui.add_space(8.0);
            }
        },
    );

    app.schedules.confirm_delete_id = confirm_id;
    if let Some(id) = edit_id {
        app.open_schedule_detail(&id, DetailTab::Config);
    } else if let Some(id) = run_id {
        app.run_schedule_now(id);
    } else if let Some(id) = pause_id {
        app.pause_schedule(id);
    } else if let Some(id) = resume_id {
        app.resume_schedule(id);
    } else if let Some(id) = delete_id {
        app.delete_schedule(id);
    }
}

fn draw_create_or_detail_view(
    app: &mut TillrApp,
    ui: &mut Ui,
    job_id: Option<String>,
    close: &mut bool,
) {
    let busy = app.schedules.busy;
    let existing_job = job_id
        .as_deref()
        .and_then(|id| app.schedules.job_by_id(id).cloned());
    let mut go_back = false;
    let mut run_id = None;
    let mut pause_id = None;
    let mut resume_id = None;
    let mut delete_id = None;

    ui.horizontal(|ui| {
        ui.spacing_mut().item_spacing.x = 8.0;
        if ghost_action_button(
            ui,
            "← Schedules",
            theme::TEXT_MUTED,
            theme::TEXT_PRIMARY,
            true,
        )
        .clicked()
        {
            go_back = true;
        }
        let title = match &existing_job {
            Some(j) => j.name.as_str(),
            None => "New Schedule",
        };
        ui.label(
            RichText::new(title)
                .size(16.0)
                .strong()
                .color(theme::TEXT_PRIMARY),
        );
        if let Some(j) = &existing_job {
            status_badge(ui, j.status.label(), job_status_color(j.status));
        }
        ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
            ui.spacing_mut().item_spacing.x = 6.0;
            if header_icon_button(ui, "Close (Esc)", icons::paint_close).clicked() {
                *close = true;
            }
            if let Some(j) = &existing_job {
                if app.schedules.confirm_delete_id.as_deref() == Some(j.id.as_str()) {
                    if small_action_button(ui, "Cancel", theme::TEXT_MUTED, true).clicked() {
                        app.schedules.confirm_delete_id = None;
                    }
                    if small_action_button(ui, "Confirm delete", theme::RED, !busy).clicked() {
                        delete_id = Some(j.id.clone());
                    }
                } else if small_action_button(ui, "Delete", theme::RED, !busy).clicked() {
                    app.schedules.confirm_delete_id = Some(j.id.clone());
                }
                if j.status == ScheduleJobStatus::Paused {
                    if small_action_button(ui, "Resume", theme::SKY, !busy).clicked() {
                        resume_id = Some(j.id.clone());
                    }
                } else if j.status.is_active()
                    && small_action_button(ui, "Pause", theme::AMBER_SOFT, !busy).clicked()
                {
                    pause_id = Some(j.id.clone());
                }
                if small_action_button(ui, "Run now", theme::EMERALD_SOFT, !busy).clicked() {
                    run_id = Some(j.id.clone());
                }
            }
        });
    });

    if let Some(j) = &existing_job {
        ui.add_space(10.0);
        let loaded = app.schedules.runs_by_job.get(&j.id).map_or(0, Vec::len);
        let run_count = (j.run_count as usize).max(loaded);
        ui.horizontal(|ui| {
            ui.spacing_mut().item_spacing.x = 4.0;
            if underline_tab_button(ui, "Config", app.schedules.detail_tab == DetailTab::Config)
                .clicked()
            {
                app.schedules.detail_tab = DetailTab::Config;
            }
            if underline_tab_button(
                ui,
                &format!("Run History ({run_count})"),
                app.schedules.detail_tab == DetailTab::Runs,
            )
            .clicked()
            {
                app.schedules.detail_tab = DetailTab::Runs;
                app.fetch_schedule_runs(j.id.clone());
            }
        });
    } else {
        ui.add_space(8.0);
    }

    ext_separator(ui);

    if let Some(err) = app
        .schedules
        .form_error
        .clone()
        .or_else(|| app.schedules.error.clone())
    {
        ui.add_space(8.0);
        notice_banner(ui, &err, theme::RED);
    } else if let Some(note) = app.schedules.notice.clone() {
        ui.add_space(8.0);
        notice_banner(ui, &note, theme::EMERALD_SOFT);
    }
    if existing_job.is_none()
        && let Some(warn) = app.schedules.form_warning.clone()
    {
        ui.add_space(6.0);
        notice_banner(ui, &warn, theme::AMBER_SOFT);
    }

    ui.add_space(8.0);

    if let Some(j) = existing_job.clone()
        && app.schedules.detail_tab == DetailTab::Runs
    {
        draw_runs_tab(app, ui, &j);
    } else {
        draw_config_form(app, ui, existing_job.as_ref(), &mut go_back);
    }

    if go_back {
        app.schedules.invalidate_submit();
        app.schedules.confirm_delete_id = None;
        app.schedules.form_warning = None;
        app.schedules.form_error = None;
        app.schedules.view = ScheduleModalView::Manager;
    } else if let Some(id) = run_id {
        app.run_schedule_now(id);
    } else if let Some(id) = pause_id {
        app.pause_schedule(id);
    } else if let Some(id) = resume_id {
        app.resume_schedule(id);
    } else if let Some(id) = delete_id {
        app.delete_schedule(id);
    }
}

/// Renders the aligned `Quota buckets` configuration card.
fn draw_quota_buckets_card(
    ui: &mut Ui,
    buckets: &mut [crate::schedules::QuotaPacedBucketRow],
) -> egui::Response {
    card_frame(Margin::symmetric(12, 8))
        .show(ui, |ui| {
            ui.set_width(ui.available_width());
            ui.horizontal(|ui| {
                ui.spacing_mut().item_spacing.x = BUCKET_COL_GAP;
                table_col_header(ui, BUCKET_COL_W, "Bucket");
                table_col_header(ui, PRIORITY_COL_W, "Priority");
                table_col_header(ui, MODEL_COL_W, "Model");
                table_col_header(ui, EFFORT_COL_W, "Effort");
                table_col_header(ui, MAX_COL_W, "Max");
            });
            ui.add_space(4.0);
            subtle_row_divider(ui);

            let bucket_count = buckets.len();
            for (idx, row) in buckets.iter_mut().enumerate() {
                ui.push_id(&row.bucket, |ui| {
                    ui.add_space(5.0);
                    ui.horizontal(|ui| {
                        ui.spacing_mut().item_spacing.x = BUCKET_COL_GAP;
                        // Bucket column: checkbox with styled dot + monospace label so clicking
                        // the name toggles `row.enabled` and exposes the bucket as accessible name.
                        fixed_col(ui, BUCKET_COL_W, SCHEDULE_CONTROL_HEIGHT, |ui| {
                            let brand = bucket_brand_color(&row.bucket);
                            let dot_color = if row.enabled {
                                brand
                            } else {
                                brand.gamma_multiply(0.4)
                            };
                            let text_color = if row.enabled {
                                theme::TEXT_PRIMARY
                            } else {
                                theme::TEXT_DIM
                            };
                            let mut job = egui::text::LayoutJob::default();
                            job.append(
                                "● ",
                                0.0,
                                egui::TextFormat {
                                    font_id: egui::FontId::proportional(10.0),
                                    color: dot_color,
                                    valign: Align::Center,
                                    ..Default::default()
                                },
                            );
                            job.append(
                                &row.bucket,
                                0.0,
                                egui::TextFormat {
                                    font_id: egui::FontId::monospace(11.5),
                                    color: text_color,
                                    valign: Align::Center,
                                    ..Default::default()
                                },
                            );
                            checkbox(ui, &mut row.enabled, job);
                        });

                        // Remaining controls are dimmed and disabled when unchecked.
                        ui.add_enabled_ui(row.enabled, |ui| {
                            ui.spacing_mut().item_spacing.x = BUCKET_COL_GAP;
                            fixed_col(ui, PRIORITY_COL_W, SCHEDULE_CONTROL_HEIGHT, |ui| {
                                ui.add(
                                    schedule_field(TextEdit::singleline(&mut row.priority))
                                        .desired_width(PRIORITY_COL_W - FIELD_H_MARGIN),
                                );
                            });
                            fixed_col(ui, MODEL_COL_W, SCHEDULE_CONTROL_HEIGHT, |ui| {
                                ui.add(
                                    schedule_field(TextEdit::singleline(&mut row.model))
                                        .hint_text(muted_hint("default"))
                                        .desired_width(MODEL_COL_W - FIELD_H_MARGIN),
                                );
                            });
                            fixed_col(ui, EFFORT_COL_W, SCHEDULE_CONTROL_HEIGHT, |ui| {
                                combo(
                                    ui,
                                    ComboBox::from_id_salt(("paced_bucket_effort", &row.bucket))
                                        .selected_text(paced_effort_label(row.effort.as_deref()))
                                        .width(EFFORT_COL_W),
                                    |ui| {
                                        ui.selectable_value(&mut row.effort, None, "Auto");
                                        for (val, label) in QUOTA_PACED_EFFORT_OPTIONS {
                                            ui.selectable_value(
                                                &mut row.effort,
                                                Some(val.to_string()),
                                                label,
                                            );
                                        }
                                    },
                                );
                            });
                            fixed_col(ui, MAX_COL_W, SCHEDULE_CONTROL_HEIGHT, |ui| {
                                if is_agy_bucket(&row.bucket) {
                                    ui.label(
                                        RichText::new("1 (shared)")
                                            .size(11.0)
                                            .color(theme::TEXT_DIM),
                                    );
                                } else {
                                    ui.add(
                                        schedule_field(TextEdit::singleline(
                                            &mut row.max_concurrent,
                                        ))
                                        .desired_width(48.0),
                                    );
                                }
                            });
                        });
                    });
                    ui.add_space(5.0);
                });
                if idx + 1 < bucket_count {
                    subtle_row_divider(ui);
                }
            }
        })
        .response
}

/// Renders the aligned `Time windows` configuration card and returns the removed row index, if any.
fn draw_time_windows_card(
    ui: &mut Ui,
    windows: &mut [QuotaPacedWindowRow],
) -> (egui::Response, Option<usize>) {
    let mut remove_idx: Option<usize> = None;
    let win_count = windows.len();
    let resp = card_frame(Margin::symmetric(12, 8))
        .show(ui, |ui| {
            ui.set_width(ui.available_width());
            ui.horizontal(|ui| {
                ui.spacing_mut().item_spacing.x = WIN_COL_GAP;
                table_col_header(ui, WIN_NAME_W, "Window");
                table_col_header(ui, WIN_TIME_W, "Hours");
                table_col_header(ui, WIN_FLOOR_W, "Min 5h %");
                table_col_header(ui, WIN_RUN_W, "Run");
                table_col_header(ui, WIN_DRAIN_W, "Surplus");
            });
            ui.add_space(4.0);
            subtle_row_divider(ui);

            for (idx, w) in windows.iter_mut().enumerate() {
                ui.push_id(w.id, |ui| {
                    ui.add_space(5.0);
                    ui.horizontal(|ui| {
                        ui.spacing_mut().item_spacing.x = WIN_COL_GAP;
                        fixed_col(ui, WIN_NAME_W, SCHEDULE_CONTROL_HEIGHT, |ui| {
                            ui.add(
                                schedule_field(TextEdit::singleline(&mut w.name))
                                    .hint_text(muted_hint("Name"))
                                    .desired_width(WIN_NAME_W - FIELD_H_MARGIN),
                            );
                        });
                        fixed_col(ui, WIN_TIME_W, SCHEDULE_CONTROL_HEIGHT, |ui| {
                            ui.spacing_mut().item_spacing.x = 5.0;
                            ui.add(
                                schedule_field(TextEdit::singleline(&mut w.start_time))
                                    .hint_text(muted_hint("09:00"))
                                    .desired_width(WIN_TIME_INPUT_INNER_W),
                            );
                            ui.label(RichText::new("–").color(theme::TEXT_DIM));
                            ui.add(
                                schedule_field(TextEdit::singleline(&mut w.end_time))
                                    .hint_text(muted_hint("20:00"))
                                    .desired_width(WIN_TIME_INPUT_INNER_W),
                            );
                        });
                        fixed_col(ui, WIN_FLOOR_W, SCHEDULE_CONTROL_HEIGHT, |ui| {
                            ui.add(
                                schedule_field(TextEdit::singleline(&mut w.min_five_hour_pct))
                                    .desired_width(WIN_FLOOR_W - FIELD_H_MARGIN),
                            );
                        });
                        fixed_col(ui, WIN_RUN_W, SCHEDULE_CONTROL_HEIGHT, |ui| {
                            checkbox(ui, &mut w.allow_run, "Run");
                        });
                        fixed_col(ui, WIN_DRAIN_W, SCHEDULE_CONTROL_HEIGHT, |ui| {
                            checkbox(ui, &mut w.allow_expiring_surplus, "Drain expiring");
                        });
                        ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                            if ghost_action_button(ui, "×", theme::TEXT_MUTED, theme::RED, true)
                                .on_hover_text("Remove window")
                                .clicked()
                            {
                                remove_idx = Some(idx);
                            }
                        });
                    });
                    ui.add_space(5.0);
                });
                if idx + 1 < win_count {
                    subtle_row_divider(ui);
                }
            }
        })
        .response;
    (resp, remove_idx)
}

fn draw_config_form(
    app: &mut TillrApp,
    ui: &mut Ui,
    existing_job: Option<&ScheduleJob>,
    go_back: &mut bool,
) {
    let is_edit = existing_job.is_some();
    let busy = app.schedules.busy;
    let active_sid = app.active_session.as_ref().map(|s| {
        (
            s.session_id.clone(),
            format!(
                "Use current live session: {} ({})",
                s.title,
                s.agent.label()
            ),
        )
    });

    let scroll_h = (ui.available_height() - FOOTER_HEIGHT).max(120.0);
    let mut submit = false;
    let mut browse = false;

    scroll_body(
        ui,
        ScrollArea::vertical()
            .id_salt("schedule_form_scroll")
            .max_height(scroll_h),
        |ui| {
            if let Some(job) = existing_job
                && (matches!(job.trigger, ScheduleTrigger::QuotaPaced { .. })
                    || job.status == ScheduleJobStatus::WaitingQuota)
            {
                draw_decision_banner(ui, job);
                ui.add_space(10.0);
            }

            let f = &mut app.schedules.form;

            // Name
            form_label(ui, "Name");
            ui.add_space(2.0);
            ui.add(
                schedule_field(TextEdit::singleline(&mut f.name))
                    .hint_text(muted_hint(
                        "Optional for new schedules (derived from prompt/command)",
                    ))
                    .desired_width(f32::INFINITY),
            );
            ui.add_space(8.0);

            // Trigger kind selector
            form_label(ui, "Trigger");
            ui.add_space(3.0);
            if let Some(kind) = segmented_control(
                ui,
                TriggerKind::ALL.into_iter().map(|k| (k, k.label())),
                f.trigger_kind,
            ) {
                f.set_trigger_kind(kind);
            }
            ui.add_space(6.0);

            match f.trigger_kind {
                TriggerKind::QuotaReady => {
                    ui.horizontal(|ui| {
                        form_label(ui, "Quota bucket");
                        combo(
                            ui,
                            ComboBox::from_id_salt("schedule_quota_bucket")
                                .selected_text(quota_bucket_label(&f.quota_bucket))
                                .width(260.0),
                            |ui| {
                                for bucket in KNOWN_QUOTA_BUCKETS {
                                    ui.selectable_value(
                                        &mut f.quota_bucket,
                                        bucket.to_string(),
                                        quota_bucket_label(bucket),
                                    );
                                }
                            },
                        );
                    });
                    ui.add_space(6.0);
                    ui.horizontal(|ui| {
                        form_label(ui, "Min 5h quota %");
                        ui.add(
                            schedule_field(TextEdit::singleline(&mut f.min_five_hour_pct))
                                .desired_width(64.0),
                        );
                        checkbox(ui, &mut f.require_weekly_available, "Require weekly quota");
                        checkbox(ui, &mut f.wait_for_reset, "Wait for reset");
                    });
                }
                TriggerKind::QuotaPaced => {
                    if f.action_kind == ActionKind::Orch {
                        notice_banner(ui, ORCH_PACED_NOTE, theme::SKY);
                    } else {
                        form_label(ui, "Quota buckets");
                        ui.add_space(4.0);
                        draw_quota_buckets_card(ui, &mut f.paced_buckets);
                    }

                    ui.add_space(10.0);
                    ui.horizontal_wrapped(|ui| {
                        ui.spacing_mut().item_spacing.x = 6.0;
                        form_label(ui, "Time windows");
                        ui.add_space(8.0);
                        form_label(ui, "Timezone");
                        ui.add(
                            schedule_field(TextEdit::singleline(&mut f.paced_timezone))
                                .hint_text(muted_hint("Europe/Rome / UTC"))
                                .desired_width(146.0),
                        );
                        if small_action_button(ui, "Preset: Day/Night", theme::SKY, true).clicked()
                        {
                            f.apply_day_night_preset();
                        }
                        if small_action_button(ui, "+ Window", theme::TEXT_BODY, true).clicked() {
                            f.paced_windows.push(QuotaPacedWindowRow::new_blank());
                        }
                    });
                    ui.add_space(4.0);
                    if f.paced_windows.is_empty() {
                        ui.label(
                            RichText::new("No windows configured (uses default 15% 5h floor).")
                                .size(11.0)
                                .color(theme::TEXT_DIM),
                        );
                    } else {
                        let (_, remove_idx) = draw_time_windows_card(ui, &mut f.paced_windows);
                        if let Some(idx) = remove_idx {
                            f.paced_windows.remove(idx);
                        }
                    }

                    ui.add_space(8.0);
                    ui.horizontal_wrapped(|ui| {
                        ui.spacing_mut().item_spacing.x = 6.0;
                        form_label(ui, "Min (m)");
                        ui.add(
                            schedule_field(TextEdit::singleline(&mut f.paced_min_duration_min))
                                .desired_width(52.0),
                        );
                        ui.add_space(4.0);
                        form_label(ui, "Max (m)");
                        ui.add(
                            schedule_field(TextEdit::singleline(&mut f.paced_max_duration_min))
                                .desired_width(52.0),
                        );
                        ui.add_space(4.0);
                        form_label(ui, "Grace (m)");
                        ui.add(
                            schedule_field(TextEdit::singleline(&mut f.paced_grace_period_min))
                                .desired_width(52.0),
                        );
                        ui.add_space(4.0);
                        form_label(ui, "Max concurrent");
                        ui.add(
                            schedule_field(TextEdit::singleline(
                                &mut f.paced_max_concurrent_global,
                            ))
                            .desired_width(48.0),
                        );
                    });
                }
                TriggerKind::At => {
                    ui.horizontal_wrapped(|ui| {
                        ui.spacing_mut().item_spacing.x = 6.0;
                        if small_action_button(ui, "+30m", theme::TEXT_BODY, true).clicked() {
                            f.at_input = add_minutes_local_input(30, Local::now());
                        }
                        if small_action_button(ui, "+2h", theme::TEXT_BODY, true).clicked() {
                            f.at_input = add_minutes_local_input(120, Local::now());
                        }
                        if small_action_button(ui, "Tomorrow 09:00", theme::TEXT_BODY, true)
                            .clicked()
                        {
                            f.at_input = tomorrow_at_local_input(9, 0, Local::now());
                        }
                    });
                    ui.add_space(4.0);
                    ui.add(
                        schedule_field(TextEdit::singleline(&mut f.at_input))
                            .hint_text(muted_hint("YYYY-MM-DDTHH:MM (local) or RFC 3339"))
                            .desired_width(f32::INFINITY),
                    );
                }
                TriggerKind::Interval => {
                    ui.horizontal_wrapped(|ui| {
                        ui.spacing_mut().item_spacing.x = 6.0;
                        for (label, mins) in INTERVAL_PRESETS {
                            if small_action_button(ui, label, theme::TEXT_BODY, true).clicked() {
                                if mins >= 60 && mins.is_multiple_of(60) {
                                    f.interval_value = (mins / 60).to_string();
                                    f.interval_unit = IntervalUnit::Hours;
                                } else {
                                    f.interval_value = mins.to_string();
                                    f.interval_unit = IntervalUnit::Minutes;
                                }
                            }
                        }
                    });
                    ui.add_space(4.0);
                    ui.horizontal(|ui| {
                        form_label(ui, "Every");
                        ui.add(
                            schedule_field(TextEdit::singleline(&mut f.interval_value))
                                .desired_width(72.0),
                        );
                        combo(
                            ui,
                            ComboBox::from_id_salt("schedule_interval_unit")
                                .selected_text(f.interval_unit.label()),
                            |ui| {
                                ui.selectable_value(
                                    &mut f.interval_unit,
                                    IntervalUnit::Minutes,
                                    IntervalUnit::Minutes.label(),
                                );
                                ui.selectable_value(
                                    &mut f.interval_unit,
                                    IntervalUnit::Hours,
                                    IntervalUnit::Hours.label(),
                                );
                            },
                        );
                    });
                }
                TriggerKind::Cron => {
                    ui.horizontal_wrapped(|ui| {
                        ui.spacing_mut().item_spacing.x = 6.0;
                        for (label, expr) in CRON_PRESETS {
                            if small_action_button(ui, label, theme::TEXT_BODY, true).clicked() {
                                f.cron_expression = expr.to_string();
                            }
                        }
                    });
                    ui.add_space(4.0);
                    ui.horizontal(|ui| {
                        form_label(ui, "Expression");
                        ui.add(
                            schedule_field(TextEdit::singleline(&mut f.cron_expression))
                                .hint_text(muted_hint("0 9 * * 1-5"))
                                .desired_width(180.0),
                        );
                        form_label(ui, "Timezone (opt)");
                        ui.add(
                            schedule_field(TextEdit::singleline(&mut f.cron_timezone))
                                .hint_text(muted_hint("UTC / Europe/Rome"))
                                .desired_width(146.0),
                        );
                    });
                }
            }

            ui.add_space(14.0);

            // Action selector
            let is_paced = f.trigger_kind == TriggerKind::QuotaPaced;
            form_label(ui, "Action");
            ui.add_space(4.0);
            if is_paced && !ActionKind::PACED.contains(&f.action_kind) {
                f.action_kind = ActionKind::NewSession;
            }
            let kinds: &[ActionKind] = if is_paced {
                &ActionKind::PACED
            } else {
                &ActionKind::ALL
            };
            if let Some(kind) =
                segmented_control(ui, kinds.iter().map(|&k| (k, k.label())), f.action_kind)
            {
                f.action_kind = kind;
            }
            if is_paced && f.action_kind == ActionKind::NewSession {
                ui.label(
                    RichText::new("Agent is chosen dynamically by the quota planner")
                        .size(11.0)
                        .italics()
                        .color(theme::TEXT_DIM),
                );
            }
            ui.add_space(8.0);

            match f.action_kind {
                ActionKind::NewSession => {
                    form_label(ui, "Working directory");
                    ui.add_space(3.0);
                    ui.add(
                        schedule_field(TextEdit::singleline(&mut f.cwd))
                            .desired_width(f32::INFINITY),
                    );
                    if !is_paced {
                        ui.add_space(6.0);
                        ui.horizontal_wrapped(|ui| {
                            form_label(ui, "Agent");
                            let mut selected_agent = f.agent;
                            combo(
                                ui,
                                ComboBox::from_id_salt("schedule_agent")
                                    .selected_text(f.agent.label()),
                                |ui| {
                                    for a in AGENT_ORDER {
                                        ui.selectable_value(&mut selected_agent, a, a.label());
                                    }
                                },
                            );
                            if selected_agent != f.agent {
                                f.set_agent(selected_agent);
                            }
                            form_label(ui, "Model (opt)");
                            ui.add(
                                schedule_field(TextEdit::singleline(&mut f.model))
                                    .desired_width(150.0),
                            );
                            if agent_supports_effort(f.agent) {
                                form_label(ui, "Effort");
                                let effort_label = f.effort.map_or("Default", |e| e.label());
                                combo(
                                    ui,
                                    ComboBox::from_id_salt("schedule_effort")
                                        .selected_text(effort_label),
                                    |ui| {
                                        ui.selectable_value(&mut f.effort, None, "Default");
                                        for lv in [
                                            EffortLevel::Low,
                                            EffortLevel::Medium,
                                            EffortLevel::High,
                                            EffortLevel::Xhigh,
                                            EffortLevel::Max,
                                        ] {
                                            ui.selectable_value(
                                                &mut f.effort,
                                                Some(lv),
                                                lv.label(),
                                            );
                                        }
                                    },
                                );
                            }
                        });
                    }
                    ui.add_space(6.0);
                    ui.horizontal(|ui| {
                        form_label(ui, "Permission mode");
                        let perm_label = match f.permission_mode {
                            ClaudePermissionMode::Auto => "Auto (default)",
                            ClaudePermissionMode::BypassPermissions => "Bypass permissions",
                            ClaudePermissionMode::Plan => "Plan (read-only)",
                        };
                        combo(
                            ui,
                            ComboBox::from_id_salt("schedule_permission_mode")
                                .selected_text(perm_label),
                            |ui| {
                                ui.selectable_value(
                                    &mut f.permission_mode,
                                    ClaudePermissionMode::Auto,
                                    "Auto (default)",
                                );
                                ui.selectable_value(
                                    &mut f.permission_mode,
                                    ClaudePermissionMode::BypassPermissions,
                                    "Bypass permissions",
                                );
                                ui.selectable_value(
                                    &mut f.permission_mode,
                                    ClaudePermissionMode::Plan,
                                    "Plan (read-only)",
                                );
                            },
                        );
                    });
                    if permission_mode_warns_unattended(f.permission_mode) {
                        ui.add_space(4.0);
                        notice_banner(ui, UNATTENDED_AUTO_PERMISSION_WARNING, theme::AMBER_SOFT);
                    }
                    ui.add_space(6.0);
                    ui.horizontal_wrapped(|ui| {
                        checkbox(ui, &mut f.safe_mode, "Safe mode");
                        checkbox(ui, &mut f.worktree, "Git worktree");
                        checkbox(ui, &mut f.browser_tools, "Browser tools");
                        checkbox(ui, &mut f.disable_skills, "Disable skills");
                        if !is_paced && f.agent == AgentType::Native {
                            combo(
                                ui,
                                ComboBox::from_id_salt("schedule_billing_mode").selected_text(
                                    match f.billing_mode {
                                        None => "Billing: default",
                                        Some(NativeBillingMode::ApiKey) => "API key",
                                        Some(NativeBillingMode::Local) => "Local",
                                    },
                                ),
                                |ui| {
                                    ui.selectable_value(&mut f.billing_mode, None, "Default");
                                    ui.selectable_value(
                                        &mut f.billing_mode,
                                        Some(NativeBillingMode::ApiKey),
                                        "API key",
                                    );
                                    ui.selectable_value(
                                        &mut f.billing_mode,
                                        Some(NativeBillingMode::Local),
                                        "Local",
                                    );
                                },
                            );
                        }
                    });
                    if is_paced {
                        ui.add_space(8.0);
                        card_frame(Margin::symmetric(12, 9)).show(ui, |ui| {
                            ui.set_width(ui.available_width());
                            ui.horizontal(|ui| {
                                form_label(ui, "GitHub Issue Worker");
                                ui.add_space(6.0);
                                checkbox(
                                    ui,
                                    &mut f.issue_worker_enabled,
                                    "Enable GitHub Issue Worker",
                                );
                            });
                            if f.issue_worker_enabled {
                                ui.add_space(6.0);
                                ui.horizontal_wrapped(|ui| {
                                    ui.spacing_mut().item_spacing.x = 6.0;
                                    form_label(ui, "Repo (optional, owner/name)");
                                    ui.add(
                                        schedule_field(TextEdit::singleline(
                                            &mut f.issue_worker_repo,
                                        ))
                                        .hint_text(muted_hint("owner/name"))
                                        .desired_width(180.0),
                                    );
                                    form_label(ui, "Order");
                                    let order_label = if f.issue_worker_order == "newest" {
                                        "Newest"
                                    } else {
                                        "Oldest"
                                    };
                                    combo(
                                        ui,
                                        ComboBox::from_id_salt("schedule_issue_worker_order")
                                            .selected_text(order_label)
                                            .width(90.0),
                                        |ui| {
                                            ui.selectable_value(
                                                &mut f.issue_worker_order,
                                                "oldest".to_string(),
                                                "Oldest",
                                            );
                                            ui.selectable_value(
                                                &mut f.issue_worker_order,
                                                "newest".to_string(),
                                                "Newest",
                                            );
                                        },
                                    );
                                    checkbox(
                                        ui,
                                        &mut f.issue_worker_skip_with_open_pr,
                                        "Skip open PRs",
                                    );
                                });
                                ui.add_space(4.0);
                                ui.horizontal_wrapped(|ui| {
                                    ui.spacing_mut().item_spacing.x = 6.0;
                                    form_label(ui, "Include labels");
                                    ui.add(
                                        schedule_field(TextEdit::singleline(
                                            &mut f.issue_worker_include_labels,
                                        ))
                                        .hint_text(muted_hint("bug, ready"))
                                        .desired_width(180.0),
                                    );
                                    form_label(ui, "Exclude labels");
                                    ui.add(
                                        schedule_field(TextEdit::singleline(
                                            &mut f.issue_worker_exclude_labels,
                                        ))
                                        .hint_text(muted_hint("blocked, wip"))
                                        .desired_width(180.0),
                                    );
                                });
                                ui.add_space(4.0);
                                ui.horizontal_wrapped(|ui| {
                                    ui.spacing_mut().item_spacing.x = 6.0;
                                    form_label(ui, "Exclude keywords");
                                    ui.add(
                                        schedule_field(TextEdit::singleline(
                                            &mut f.issue_worker_exclude_keywords,
                                        ))
                                        .hint_text(muted_hint("epic, tracking"))
                                        .desired_width(180.0),
                                    );
                                    form_label(ui, "Exclude #");
                                    ui.add(
                                        schedule_field(TextEdit::singleline(
                                            &mut f.issue_worker_exclude_numbers,
                                        ))
                                        .hint_text(muted_hint("12, 45"))
                                        .desired_width(120.0),
                                    );
                                });
                            }
                        });
                    }
                    ui.add_space(8.0);
                    let iw_active = is_paced && f.issue_worker_enabled;
                    form_label(
                        ui,
                        if iw_active {
                            "Extra instructions (optional)"
                        } else {
                            "Prompt"
                        },
                    );
                    ui.add_space(3.0);
                    ui.add(
                        text_area(TextEdit::multiline(&mut f.prompt))
                            .desired_rows(4)
                            .desired_width(f32::INFINITY)
                            .hint_text(muted_hint(if iw_active {
                                "Optional extra guidance appended to the picked GitHub issue..."
                            } else {
                                "Check open pull requests and summarize failing checks..."
                            })),
                    );
                }
                ActionKind::FollowUp => {
                    form_label(ui, "Live session ID");
                    ui.add_space(3.0);
                    ui.horizontal_wrapped(|ui| {
                        ui.add(
                            schedule_field(TextEdit::singleline(&mut f.session_id))
                                .hint_text(muted_hint(
                                    "Live session ID required (saved conversation IDs will fail)",
                                ))
                                .desired_width(400.0),
                        );
                        if let Some((sid, label)) = &active_sid
                            && small_action_button(ui, "Use live session", theme::SKY, true)
                                .on_hover_text(label)
                                .clicked()
                        {
                            f.session_id = sid.clone();
                        }
                    });
                    ui.label(
                        RichText::new(
                            "Paste an active daemon session ID (saved chat history IDs will fail).",
                        )
                        .size(10.5)
                        .color(theme::TEXT_DIM),
                    );
                    ui.add_space(6.0);
                    form_label(ui, "Prompt");
                    ui.add_space(3.0);
                    ui.add(
                        text_area(TextEdit::multiline(&mut f.prompt))
                            .desired_rows(4)
                            .desired_width(f32::INFINITY)
                            .hint_text(muted_hint("Follow-up message to send...")),
                    );
                }
                ActionKind::Shell => {
                    form_label(ui, "Working directory");
                    ui.add_space(3.0);
                    ui.add(
                        schedule_field(TextEdit::singleline(&mut f.cwd))
                            .desired_width(f32::INFINITY),
                    );
                    ui.add_space(6.0);
                    form_label(ui, "Command");
                    ui.add_space(3.0);
                    ui.add(
                        text_area(TextEdit::multiline(&mut f.shell_command))
                            .font(egui::TextStyle::Monospace)
                            .desired_rows(3)
                            .desired_width(f32::INFINITY)
                            .hint_text(muted_hint("cargo test --locked")),
                    );
                    ui.add_space(6.0);
                    ui.horizontal(|ui| {
                        form_label(
                            ui,
                            &format!(
                                "Timeout (ms, {MIN_SHELL_TIMEOUT_MS}–{MAX_SHELL_TIMEOUT_MS}, optional)"
                            ),
                        );
                        ui.add(
                            schedule_field(TextEdit::singleline(&mut f.shell_timeout_ms))
                                .desired_width(110.0),
                        );
                        if let Ok(ms) = f.shell_timeout_ms.trim().parse::<u64>() {
                            ui.label(
                                RichText::new(format!("({}s)", ms / 1000))
                                    .size(10.5)
                                    .color(theme::TEXT_DIM),
                            );
                        }
                    });
                }
                ActionKind::Orch => {
                    form_label(ui, "Repository");
                    ui.add_space(3.0);
                    ui.horizontal(|ui| {
                        ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                            if small_action_button(ui, "Browse", theme::TEXT_BODY, true).clicked() {
                                browse = true;
                            }
                            ui.add(
                                schedule_field(TextEdit::singleline(&mut f.cwd))
                                    .desired_width(f32::INFINITY),
                            );
                        });
                    });
                    ui.add_space(6.0);
                    ui.horizontal(|ui| {
                        form_label(ui, &format!("Max issues (1–{MAX_ORCH_MAX_ISSUES})"));
                        ui.add(
                            schedule_field(TextEdit::singleline(&mut f.max_issues))
                                .desired_width(52.0),
                        );
                    });
                    ui.add_space(6.0);
                    let max = f.max_issues.trim();
                    ui.label(
                        RichText::new(format!(
                            "Runs `orch run --max {}` using .agents/orchestrator.toml from origin's default branch.",
                            if max.is_empty() { "N" } else { max }
                        ))
                        .size(10.5)
                        .color(theme::TEXT_DIM),
                    );
                }
            }

            ui.add_space(12.0);
            ui.horizontal(|ui| {
                form_label(ui, "Missed run policy");
                combo(
                    ui,
                    ComboBox::from_id_salt("schedule_missed_policy")
                        .selected_text(f.missed_policy.label()),
                    |ui| {
                        for pol in [ScheduleMissedPolicy::RunNow, ScheduleMissedPolicy::Skip] {
                            if ui
                                .selectable_value(&mut f.missed_policy, pol, pol.label())
                                .clicked()
                            {
                                f.missed_policy_touched = true;
                            }
                        }
                    },
                );
            });
        },
    );

    ext_separator(ui);
    ui.add_space(8.0);
    ui.horizontal(|ui| {
        if busy {
            ui.label(RichText::new("Saving…").size(11.5).color(theme::TEXT_MUTED));
        }
        ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
            ui.spacing_mut().item_spacing.x = 8.0;
            let label = if is_edit {
                "Save changes"
            } else {
                "Create schedule"
            };
            if primary_button(ui, label, !busy).clicked() {
                submit = true;
            }
            if small_action_button(ui, "Cancel", theme::TEXT_MUTED, !busy).clicked() {
                *go_back = true;
            }
        });
    });

    if browse {
        app.pick_schedule_repo();
    }
    if submit {
        app.submit_schedule_form();
    }
}

fn draw_runs_tab(app: &mut TillrApp, ui: &mut Ui, job: &ScheduleJob) {
    let mut open_session: Option<String> = None;
    let mut open_url: Option<String> = None;
    let mut refresh = false;

    let runs_loading = app.schedules.runs_loading.contains(&job.id);
    let runs_error = app.schedules.runs_error.get(&job.id).cloned();

    ui.horizontal(|ui| {
        form_label(ui, "Run history");
        ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
            if small_action_button(ui, "Refresh", theme::TEXT_BODY, !runs_loading).clicked() {
                refresh = true;
            }
        });
    });
    if let Some(err) = &runs_error {
        ui.add_space(4.0);
        notice_banner(ui, err, theme::RED);
    }
    ui.add_space(6.0);

    let runs: Vec<ScheduleRun> = app
        .schedules
        .runs_by_job
        .get(&job.id)
        .cloned()
        .unwrap_or_default();

    scroll_body(
        ui,
        ScrollArea::vertical().id_salt("schedule_runs_scroll"),
        |ui| {
            if runs_loading && runs.is_empty() {
                ui.label(
                    RichText::new("Loading runs…")
                        .size(12.0)
                        .color(theme::TEXT_DIM),
                );
                return;
            }
            if runs.is_empty() {
                ui.label(
                    RichText::new("No runs yet.")
                        .size(12.0)
                        .color(theme::TEXT_DIM),
                );
                return;
            }
            for run in runs {
                card_frame(Margin::symmetric(12, 9)).show(ui, |ui| {
                    ui.set_width(ui.available_width());
                    ui.horizontal(|ui| {
                        status_badge(ui, run.status.label(), run_status_color(run.status));
                        if let Some(outcome) = run.orch_outcome.as_deref() {
                            orch_badge(ui, outcome);
                        }
                        ui.label(
                            RichText::new(format!(
                                "Triggered {}",
                                format_timestamp(Some(&run.triggered_at))
                            ))
                            .size(11.5)
                            .color(theme::TEXT_PRIMARY),
                        );
                        if let Some(done) = &run.completed_at {
                            ui.label(
                                RichText::new(format!("→ {}", format_timestamp(Some(done))))
                                    .size(11.0)
                                    .color(theme::TEXT_MUTED),
                            );
                        }
                        ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                            if let Some(sid) = &run.session_id
                                && small_action_button(ui, "Open Session", theme::SKY, true)
                                    .clicked()
                            {
                                open_session = Some(sid.clone());
                            }
                        });
                    });
                    ui.add_space(3.0);
                    ui.horizontal_wrapped(|ui| {
                        ui.spacing_mut().item_spacing.x = 6.0;
                        ui.label(
                            RichText::new(format!("Reason: {}", run.trigger_reason))
                                .size(11.0)
                                .color(theme::TEXT_MUTED),
                        );
                        if let Some(code) = run.exit_code {
                            // orch exits non-zero when there is simply nothing to do.
                            let benign = matches!(
                                run.orch_outcome.as_deref(),
                                Some("deferred_locked" | "no_ready_issues")
                            );
                            ui.label(RichText::new(format!("· exit {code}")).size(11.0).color(
                                if code == 0 {
                                    theme::EMERALD_SOFT
                                } else if benign {
                                    theme::TEXT_MUTED
                                } else {
                                    theme::RED
                                },
                            ));
                        }
                    });
                    let has_telemetry = run.selected_bucket.is_some()
                        || run.issue_number.is_some()
                        || run.computed_max_duration_ms.is_some()
                        || run.wrap_up_sent_at.is_some()
                        || run.timed_out == Some(true);
                    if has_telemetry {
                        ui.add_space(4.0);
                        ui.horizontal_wrapped(|ui| {
                            ui.spacing_mut().item_spacing.x = 5.0;
                            if let Some(bucket) = run.selected_bucket.as_deref() {
                                info_pill(ui, bucket, theme::SKY);
                            }
                            if let Some(num) = run.issue_number {
                                let label = match run
                                    .issue_title
                                    .as_deref()
                                    .filter(|t| !t.trim().is_empty())
                                {
                                    Some(title) => format!("#{num} {title}"),
                                    None => format!("#{num}"),
                                };
                                info_pill(ui, &label, theme::EMERALD_SOFT);
                            }
                            if let Some(cap_ms) = run.computed_max_duration_ms {
                                info_pill(
                                    ui,
                                    &format!("cap {}", format_duration_ms(cap_ms)),
                                    theme::TEXT_MUTED,
                                );
                            }
                            if run.wrap_up_sent_at.is_some() {
                                info_pill(ui, "Wrap-up sent", theme::AMBER_SOFT);
                            }
                            if run.timed_out == Some(true) {
                                info_pill(ui, "Timed out", theme::RED);
                            }
                        });
                    }
                    if let Some(summary) = run
                        .decision_summary
                        .as_deref()
                        .filter(|s| !s.trim().is_empty())
                    {
                        ui.add_space(3.0);
                        ui.label(RichText::new(summary).size(11.0).color(theme::TEXT_BODY));
                    }
                    for item in run.orch_items.iter().flatten() {
                        ui.add_space(3.0);
                        draw_orch_item(ui, item, &mut open_url);
                    }
                    if let Some(err) = &run.error {
                        ui.add_space(4.0);
                        ui.label(RichText::new(err).size(11.0).color(theme::RED));
                    }
                    if let Some(out) = run.output.as_deref().filter(|s| !s.is_empty()) {
                        ui.add_space(5.0);
                        egui::Frame::new()
                            .fill(theme::BG_CODE)
                            .stroke(Stroke::new(1.0_f32, theme::BORDER))
                            .corner_radius(SETTINGS_RADIUS)
                            .inner_margin(Margin::same(8))
                            .show(ui, |ui| {
                                ScrollArea::vertical()
                                    .id_salt(("schedule_run_out", &run.id))
                                    .max_height(150.0)
                                    .auto_shrink([false, true])
                                    .show(ui, |ui| {
                                        ui.label(
                                            RichText::new(out)
                                                .monospace()
                                                .size(11.0)
                                                .color(theme::TEXT_BODY),
                                        );
                                    });
                            });
                    }
                });
                ui.add_space(8.0);
            }
        },
    );

    if let Some(url) = open_url {
        app.open_link(url);
    }
    if refresh {
        app.fetch_schedule_runs(job.id.clone());
    }
    if let Some(sid) = open_session {
        app.open_schedule_run_session(sid, Some(job));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn modal_controls_share_one_shape() {
        let ctx = egui::Context::default();
        theme::apply_theme(&ctx);
        let _ = ctx.run(Default::default(), |ctx| {
            egui::CentralPanel::default().show(ctx, |ui| {
                apply_modal_style(ui);
                let mut text = String::new();
                let mut checked = false;
                ui.horizontal(|ui| {
                    let field = ui.add(schedule_field(TextEdit::singleline(&mut text)));
                    let tab = tab_button(ui, "Cron", true);
                    let action = small_action_button(ui, "Run now", theme::SKY, true);
                    let primary = primary_button(ui, "Save changes", false);
                    let ghost = ghost_action_button(
                        ui,
                        "← Schedules",
                        theme::TEXT_MUTED,
                        theme::TEXT_PRIMARY,
                        true,
                    );
                    let dropdown = ui.scope(|ui| {
                        combo(ui, ComboBox::from_id_salt("test"), |_| {});
                    });
                    // A TextEdit response reports the area inside its top+bottom margin (3+3).
                    let field_height = field.rect.height() + 6.0;
                    for height in [
                        field_height,
                        tab.rect.height(),
                        action.rect.height(),
                        primary.rect.height(),
                        ghost.rect.height(),
                        dropdown.response.rect.height(),
                    ] {
                        assert_eq!(height, SCHEDULE_CONTROL_HEIGHT);
                    }
                });
                let before = ui.visuals().widgets.inactive;
                checkbox(ui, &mut checked, "Safe mode");
                // The checkbox outline does not leak into the following widgets.
                assert_eq!(ui.visuals().widgets.inactive, before);

                let before_primary = ui.visuals().widgets.inactive;
                primary_button(ui, "Save changes", true);
                // Primary CTA fill overrides do not leak into subsequent widgets.
                assert_eq!(ui.visuals().widgets.inactive, before_primary);

                let before_tab = ui.visuals().widgets.inactive;
                tab_button(ui, "Quota paced", true);
                assert_eq!(ui.visuals().widgets.inactive, before_tab);
            });
        });
    }

    #[test]
    fn tinted_fills_stay_dark_and_translucent() {
        let composite_luma = |bg: Color32, fg: Color32| {
            let a = f32::from(fg.a()) / 255.0;
            let mix = |b: u8, f: u8| f32::from(f) * a + f32::from(b) * (1.0 - a);
            0.2126 * mix(bg.r(), fg.r())
                + 0.7152 * mix(bg.g(), fg.g())
                + 0.0722 * mix(bg.b(), fg.b())
        };
        for (color, alpha) in [
            (theme::AMBER, 0.14),
            (theme::SKY, 0.10),
            (theme::AMBER, 0.05),
        ] {
            let fill = tinted_fill(color, alpha);
            // Gamma-space alpha stays genuinely translucent, never near-opaque mustard/olive.
            assert!(
                fill.a() > 0 && fill.a() <= 60,
                "unexpected alpha: {}",
                fill.a()
            );
            let luma = composite_luma(theme::BG_SUBTLE, fill);
            assert!(luma < 65.0, "composited fill too bright (luma={luma:.1})");
        }
        // Banner tint stays far darker than opaque amber.
        assert!(tinted_fill(theme::AMBER, 0.05).a() < 25);
    }

    #[test]
    fn time_window_row_fits_and_time_inputs_match() {
        let ctx = egui::Context::default();
        theme::apply_theme(&ctx);
        let mut windows = vec![QuotaPacedWindowRow {
            name: "Interactive".to_string(),
            start_time: "09:00".to_string(),
            end_time: "20:00".to_string(),
            min_five_hour_pct: "35".to_string(),
            allow_run: true,
            allow_expiring_surplus: false,
            ..QuotaPacedWindowRow::new_blank()
        }];
        let card_outer_w = 644.0_f32;
        let mut card_rect = Rect::NOTHING;
        let out = ctx.run(
            egui::RawInput {
                screen_rect: Some(Rect::from_min_size(pos2(0.0, 0.0), vec2(800.0, 400.0))),
                ..Default::default()
            },
            |ctx| {
                egui::CentralPanel::default()
                    .frame(egui::Frame::new())
                    .show(ctx, |ui| {
                        apply_modal_style(ui);
                        ui.allocate_ui(vec2(card_outer_w, 300.0), |ui| {
                            ui.set_max_width(card_outer_w);
                            let (card_resp, _) = draw_time_windows_card(ui, &mut windows);
                            card_rect = card_resp.rect;
                        });
                    });
            },
        );
        assert!(
            card_rect.width() <= card_outer_w + 1.0,
            "card overflowed: {} > {}",
            card_rect.width(),
            card_outer_w
        );
        // Find painted shapes for the two time inputs ("09:00" and "20:00") and verify widths.
        let mut text_rects: Vec<(&str, Rect)> = Vec::new();
        let mut input_rects: Vec<Rect> = Vec::new();
        let mut remove_rect: Option<Rect> = None;
        for clipped in &out.shapes {
            if let egui::Shape::Text(t) = &clipped.shape {
                let s = t.galley.text();
                let r = t.galley.rect.translate(t.pos.to_vec2());
                if s == "09:00" || s == "20:00" {
                    text_rects.push((s, r));
                } else if s == "×" {
                    remove_rect = Some(r);
                }
            }
            if let egui::Shape::Rect(r) = &clipped.shape
                && (r.rect.height() - SCHEDULE_CONTROL_HEIGHT).abs() < 1.5
                && r.rect.width() > 40.0
                && r.rect.width() < 80.0
                && r.rect.left() > 130.0
                && r.rect.right() < 340.0
            {
                input_rects.push(r.rect);
            }
        }
        assert!(
            text_rects.iter().any(|(s, _)| *s == "09:00")
                && text_rects.iter().any(|(s, _)| *s == "20:00"),
            "both time values must render inside Hours column: {text_rects:?}"
        );
        assert_eq!(
            input_rects.len(),
            2,
            "expected 2 time input rects: {input_rects:?}"
        );
        assert!(
            (input_rects[0].width() - input_rects[1].width()).abs() <= 1.0,
            "start/end time inputs must match width: {:?}",
            input_rects
        );
        let max_text_w = text_rects
            .iter()
            .map(|(_, r)| r.width())
            .fold(0.0_f32, f32::max);
        assert!(
            input_rects[0].width() >= max_text_w + FIELD_H_MARGIN - 1.0,
            "time input {} too narrow for '20:00' ({max_text_w})",
            input_rects[0].width()
        );
        // Rightmost content (× remove button) stays inside the card right edge.
        let remove_rect = remove_rect.expect("remove button × must render");
        assert!(
            remove_rect.right() <= card_rect.right(),
            "remove button clipped past card right: {} > {}",
            remove_rect.right(),
            card_rect.right()
        );
    }

    #[test]
    fn decision_banner_wraps_long_skip_reason() {
        let ctx = egui::Context::default();
        theme::apply_theme(&ctx);
        let long_reason =
            "Quota unavailable (connection timed out after 30s while querying upstream API)";
        let now = Utc::now();
        let job = ScheduleJob {
            id: "j1".to_string(),
            name: "Nightly".to_string(),
            trigger: ScheduleTrigger::QuotaPaced {
                buckets: vec![],
                timezone: None,
                windows: None,
                min_duration_ms: None,
                max_duration_ms: None,
                grace_period_ms: None,
                max_concurrent_global: None,
            },
            action: crate::schedules::ScheduleAction::Shell {
                cwd: ".".to_string(),
                command: "echo ok".to_string(),
                timeout_ms: None,
            },
            missed_policy: ScheduleMissedPolicy::Skip,
            status: ScheduleJobStatus::WaitingQuota,
            created_at: now.to_rfc3339(),
            updated_at: now.to_rfc3339(),
            next_run_at: None,
            last_run_at: None,
            last_run_id: None,
            last_error: None,
            quota_status: Some(crate::schedules::ScheduleQuotaStatus {
                reason: Some("All eligible buckets are currently busy".to_string()),
                decision: Some(Box::new(crate::schedules::QuotaPacedDecision {
                    should_run: false,
                    selected_bucket: None,
                    selected_model: None,
                    selected_effort: None,
                    reason: "All eligible buckets are currently busy".to_string(),
                    active_window_name: None,
                    reserve_floor_five_hour_pct: Some(15.0),
                    computed_max_duration_ms: None,
                    next_wakeup_at: None,
                    next_wakeup_reason: None,
                    candidates: vec![crate::schedules::QuotaPacedBucketDecision {
                        bucket: "claude".to_string(),
                        eligible: false,
                        score: None,
                        reason: Some(long_reason.to_string()),
                        five_hour_remaining: Some(64.0),
                        weekly_remaining: Some(71.0),
                        five_hour_resets_at: None,
                        weekly_resets_at: None,
                        weekly_pace_ratio: None,
                        expiring_surplus: Some(false),
                    }],
                })),
                ..Default::default()
            }),
            run_count: 0,
        };
        let container_w = 560.0_f32;
        let mut right_edge = 0.0_f32;
        let mut reason_rect = Rect::NOTHING;
        let out = ctx.run(
            egui::RawInput {
                screen_rect: Some(Rect::from_min_size(pos2(0.0, 0.0), vec2(800.0, 400.0))),
                ..Default::default()
            },
            |ctx| {
                egui::CentralPanel::default()
                    .frame(egui::Frame::new())
                    .show(ctx, |ui| {
                        apply_modal_style(ui);
                        ui.allocate_ui(vec2(container_w, 300.0), |ui| {
                            ui.set_max_width(container_w);
                            draw_decision_banner(ui, &job);
                            right_edge = ui.min_rect().right();
                        });
                    });
            },
        );
        for clipped in &out.shapes {
            if let egui::Shape::Text(t) = &clipped.shape
                && t.galley.text().starts_with("Quota unavailable")
            {
                reason_rect = t.galley.rect.translate(t.pos.to_vec2());
                assert!(
                    t.galley.rows.len() >= 2,
                    "expected long skip reason to wrap across lines, got {} row(s)",
                    t.galley.rows.len()
                );
            }
        }
        assert_ne!(reason_rect, Rect::NOTHING, "long skip reason must render");
        assert!(
            reason_rect.right() <= container_w + 1.0 && right_edge <= container_w + 1.0,
            "skip reason overflowed card: reason_right={} container_w={container_w} ui_right={right_edge}",
            reason_rect.right()
        );
    }

    #[test]
    fn quota_bucket_label_click_toggles_enabled() {
        let ctx = egui::Context::default();
        theme::apply_theme(&ctx);
        let mut buckets = vec![crate::schedules::QuotaPacedBucketRow::default_for(
            "agy:gemini",
        )];
        let screen = Rect::from_min_size(pos2(0.0, 0.0), vec2(800.0, 300.0));
        // Frame 1: locate the bucket name text position.
        let out = ctx.run(
            egui::RawInput {
                screen_rect: Some(screen),
                ..Default::default()
            },
            |ctx| {
                egui::CentralPanel::default().show(ctx, |ui| {
                    apply_modal_style(ui);
                    draw_quota_buckets_card(ui, &mut buckets);
                });
            },
        );
        let name_pos = out
            .shapes
            .iter()
            .find_map(|c| match &c.shape {
                egui::Shape::Text(t) if t.galley.text().contains("agy:gemini") => {
                    // Click near the right half of the label text, well away from the box.
                    let r = t.galley.rect.translate(t.pos.to_vec2());
                    Some(pos2(r.right() - 8.0, r.center().y))
                }
                _ => None,
            })
            .expect("agy:gemini bucket label must render");

        // Frame 2 & 3: press and release on the bucket name text.
        for pressed in [true, false] {
            let _ = ctx.run(
                egui::RawInput {
                    screen_rect: Some(screen),
                    events: vec![
                        egui::Event::PointerMoved(name_pos),
                        egui::Event::PointerButton {
                            pos: name_pos,
                            button: egui::PointerButton::Primary,
                            pressed,
                            modifiers: egui::Modifiers::NONE,
                        },
                    ],
                    ..Default::default()
                },
                |ctx| {
                    egui::CentralPanel::default().show(ctx, |ui| {
                        apply_modal_style(ui);
                        draw_quota_buckets_card(ui, &mut buckets);
                    });
                },
            );
        }
        assert!(
            !buckets[0].enabled,
            "clicking bucket name text must toggle row.enabled off"
        );
    }

    #[test]
    fn disabled_modal_controls_stay_visible() {
        let ctx = egui::Context::default();
        theme::apply_theme(&ctx);
        let _ = ctx.run(Default::default(), |ctx| {
            egui::CentralPanel::default().show(ctx, |ui| {
                apply_modal_style(ui);
                assert_ne!(ui.visuals().fade_out_to_color(), Color32::TRANSPARENT);
            });
        });
    }

    #[test]
    fn bucket_brand_colors_are_distinct() {
        assert_eq!(bucket_brand_color("claude"), theme::CLAUDE);
        assert_eq!(bucket_brand_color("agy:gemini"), theme::AGY);
        assert_eq!(bucket_brand_color("agy:claude"), theme::VIOLET);
        assert_ne!(
            bucket_brand_color("agy:gemini"),
            bucket_brand_color("agy:claude")
        );
        assert_ne!(
            bucket_brand_color("claude"),
            bucket_brand_color("agy:gemini")
        );
    }
}
