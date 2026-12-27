//! Widgets for the Scheduler sidebar section, manager/detail modal, and composer quick-schedule.

use crate::protocol::{
    AGENT_ORDER, AgentType, ClaudePermissionMode, EffortLevel, NativeBillingMode,
};
use crate::schedules::{
    ActionKind, CRON_PRESETS, DetailTab, INTERVAL_PRESETS, IntervalUnit, KNOWN_QUOTA_BUCKETS,
    MAX_SHELL_TIMEOUT_MS, MIN_SHELL_TIMEOUT_MS, QUOTA_PACED_EFFORT_OPTIONS, QuotaPacedWindowRow,
    ScheduleJob, ScheduleJobStatus, ScheduleMissedPolicy, ScheduleModalView, ScheduleRun,
    ScheduleRunStatus, ScheduleTrigger, SchedulesTab, TriggerKind,
    UNATTENDED_AUTO_PERMISSION_WARNING, add_minutes_local_input, agent_supports_effort,
    format_action_summary, format_clock_time, format_duration_ms, format_pct_compact,
    format_relative_time_from_now, format_schedule_subtitle, format_timestamp,
    format_trigger_summary, format_wakeup_reason, is_agy_bucket, permission_mode_warns_unattended,
    quota_bucket_label, tomorrow_at_local_input,
};
use crate::state::TillrApp;
use crate::ui::{
    SETTINGS_CARD_RADIUS, SETTINGS_CONTROL_HEIGHT, SETTINGS_RADIUS, apply_flat_settings_radii,
    ext_separator, ext_tab_button, flat_rect_icon_button, settings_button, settings_field,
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

fn status_badge(ui: &mut Ui, label: &str, color: Color32) {
    egui::Frame::new()
        .fill(color.linear_multiply(0.16))
        .stroke(Stroke::new(1.0_f32, color.linear_multiply(0.45)))
        .corner_radius(CornerRadius::same(theme::RADIUS_PILL))
        .inner_margin(Margin::symmetric(8, 2))
        .show(ui, |ui| {
            ui.label(RichText::new(label).size(10.5).strong().color(color));
        });
}

fn info_pill(ui: &mut Ui, label: &str, color: Color32) {
    egui::Frame::new()
        .fill(color.linear_multiply(0.12))
        .stroke(Stroke::new(1.0_f32, color.linear_multiply(0.35)))
        .corner_radius(CornerRadius::same(theme::RADIUS_PILL))
        .inner_margin(Margin::symmetric(7, 1))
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

fn draw_decision_banner(ui: &mut Ui, job: &ScheduleJob) {
    let qs = job.quota_status.as_ref();
    let decision = qs.and_then(|q| q.decision.as_ref());
    let now = Utc::now();
    let accent = if job.status == ScheduleJobStatus::WaitingQuota {
        theme::AMBER_SOFT
    } else if decision.is_some_and(|d| d.should_run) {
        theme::EMERALD_SOFT
    } else {
        theme::SKY
    };

    egui::Frame::new()
        .fill(accent.linear_multiply(0.10))
        .stroke(Stroke::new(1.0_f32, accent.linear_multiply(0.40)))
        .corner_radius(SETTINGS_CARD_RADIUS)
        .inner_margin(Margin::symmetric(10, 8))
        .show(ui, |ui| {
            ui.set_width(ui.available_width());
            ui.horizontal_wrapped(|ui| {
                ui.spacing_mut().item_spacing.x = 6.0;
                status_badge(ui, job.status.label(), job_status_color(job.status));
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
                let wakeup = decision
                    .and_then(|d| d.next_wakeup_at.as_deref())
                    .or_else(|| qs.and_then(|q| q.next_check_at.as_deref()))
                    .or(job.next_run_at.as_deref());
                if let Some(at) = wakeup {
                    let rel = format_relative_time_from_now(at, now);
                    let clock = format_clock_time(at)
                        .map(|c| format!(" ({c})"))
                        .unwrap_or_default();
                    let why = decision
                        .and_then(|d| d.next_wakeup_reason.as_deref())
                        .map(|r| format!(" · {}", format_wakeup_reason(r)))
                        .unwrap_or_default();
                    if !rel.is_empty() {
                        ui.label(
                            RichText::new(format!("Next wake-up: {rel}{clock}{why}"))
                                .size(11.0)
                                .color(theme::TEXT_BODY),
                        );
                    }
                }
            });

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
            if let Some(text) = reason {
                ui.add_space(4.0);
                ui.label(RichText::new(text).size(11.5).color(theme::TEXT_PRIMARY));
            }

            if let Some(d) = decision
                && !d.candidates.is_empty()
            {
                ui.add_space(5.0);
                for c in &d.candidates {
                    ui.horizontal_wrapped(|ui| {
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
                                .size(10.5)
                                .strong()
                                .color(theme::TEXT_PRIMARY),
                        );
                        if let Some(five_h) = c.five_hour_remaining {
                            ui.label(
                                RichText::new(format!("5h {}%", format_pct_compact(five_h)))
                                    .size(10.5)
                                    .color(theme::TEXT_BODY),
                            );
                        }
                        if let Some(weekly) = c.weekly_remaining {
                            ui.label(
                                RichText::new(format!("w {}%", format_pct_compact(weekly)))
                                    .size(10.5)
                                    .color(theme::TEXT_BODY),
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
                        ui.label(RichText::new(state).size(10.5).color(if c.eligible {
                            theme::EMERALD_SOFT
                        } else {
                            theme::TEXT_MUTED
                        }));
                    });
                }
            }
        });
}

/// Room kept right of scrolled content so it never touches the floating scrollbar.
const SCROLL_GUTTER: i8 = 12;
/// Height of the form footer: separator, gap and one row of buttons.
const FOOTER_HEIGHT: f32 = 42.0;

/// Flat Settings look for the whole modal. Rows are as tall as a control, so that labels
/// stay centered next to fields, dropdowns and buttons.
fn apply_modal_style(ui: &mut Ui) {
    apply_flat_settings_radii(ui);
    ui.spacing_mut().interact_size.y = SETTINGS_CONTROL_HEIGHT;
}

fn pointer_on_hover(ui: &Ui, resp: egui::Response) -> egui::Response {
    if resp.enabled() && resp.hovered() {
        ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
    }
    resp
}

/// Main action of a view; neutral filled button, like in Settings.
fn primary_button(ui: &mut Ui, label: &str, enabled: bool) -> egui::Response {
    let text = RichText::new(label).size(11.0).color(if enabled {
        theme::TEXT_PRIMARY
    } else {
        theme::TEXT_DIM
    });
    let resp = ui.add_enabled(enabled, settings_button(text).fill(theme::BORDER_STRONG));
    pointer_on_hover(ui, resp)
}

/// Outlined secondary action; `fg` tells apart run, pause, delete and so on.
fn small_action_button(ui: &mut Ui, label: &str, fg: Color32, enabled: bool) -> egui::Response {
    let text = RichText::new(label)
        .size(11.0)
        .color(if enabled { fg } else { theme::TEXT_DIM });
    let resp = ui.add_enabled(enabled, settings_button(text));
    pointer_on_hover(ui, resp)
}

/// Selector segment (list tabs, trigger and action kinds).
fn tab_button(ui: &mut Ui, label: &str, selected: bool) -> egui::Response {
    let resp = ext_tab_button(ui, label, selected);
    pointer_on_hover(ui, resp)
}

fn text_area(edit: TextEdit<'_>) -> TextEdit<'_> {
    edit.margin(Margin::symmetric(8, 6))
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
fn checkbox(ui: &mut Ui, value: &mut bool, label: &str) -> egui::Response {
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
    flat_rect_icon_button(ui, SETTINGS_CONTROL_HEIGHT, tooltip, paint)
}

/// Vertical scroll area whose content keeps clear of the scrollbar.
fn scroll_body(ui: &mut Ui, area: ScrollArea, add: impl FnOnce(&mut Ui)) {
    area.auto_shrink([false, false]).show(ui, |ui| {
        egui::Frame::new()
            .inner_margin(Margin {
                right: SCROLL_GUTTER,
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

fn form_label(ui: &mut Ui, text: &str) {
    ui.label(
        RichText::new(text)
            .size(11.0)
            .strong()
            .color(theme::TEXT_MUTED),
    );
}

fn notice_banner(ui: &mut Ui, text: &str, color: Color32) {
    egui::Frame::new()
        .fill(color.linear_multiply(0.14))
        .stroke(Stroke::new(1.0_f32, color.linear_multiply(0.45)))
        .corner_radius(SETTINGS_CARD_RADIUS)
        .inner_margin(Margin::symmetric(10, 7))
        .show(ui, |ui| {
            ui.set_width(ui.available_width());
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
                let subtitle = format_schedule_subtitle(job, now);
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
                .fill(theme::AMBER.linear_multiply(0.14))
                .stroke(Stroke::new(1.0_f32, theme::AMBER.linear_multiply(0.5)))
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

    egui::Window::new("schedules_modal")
        .title_bar(false)
        .collapsible(false)
        .resizable(false)
        .order(egui::Order::Foreground)
        .anchor(egui::Align2::CENTER_CENTER, [0.0, 0.0])
        .fixed_size(vec2(680.0, 560.0))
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
        ui.spacing_mut().item_spacing.x = 6.0;
        for (tab, label) in [
            (SchedulesTab::Active, format!("Active ({active_n})")),
            (SchedulesTab::Paused, format!("Paused ({paused_n})")),
            (SchedulesTab::History, format!("History ({history_n})")),
        ] {
            if tab_button(ui, &label, app.schedules.tab == tab).clicked() {
                app.schedules.tab = tab;
                app.schedules.confirm_delete_id = None;
            }
        }
    });

    if let Some(err) = app.schedules.error.clone() {
        ui.add_space(8.0);
        notice_banner(ui, &err, theme::RED);
    } else if let Some(note) = app.schedules.notice.clone() {
        ui.add_space(8.0);
        notice_banner(ui, &note, theme::EMERALD_SOFT);
    }

    ui.add_space(4.0);
    ext_separator(ui);
    ui.add_space(4.0);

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
                        RichText::new(format!(
                            "{} · {} · {}",
                            format_schedule_subtitle(&job, now),
                            format_trigger_summary(&job.trigger),
                            format_action_summary(&job.action)
                        ))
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
        if small_action_button(ui, "← Schedules", theme::TEXT_MUTED, true).clicked() {
            go_back = true;
        }
        let title = match &existing_job {
            Some(j) => j.name.as_str(),
            None => "New Schedule",
        };
        ui.label(
            RichText::new(title)
                .size(15.0)
                .strong()
                .color(theme::TEXT_PRIMARY),
        );
        if let Some(j) = &existing_job {
            status_badge(ui, j.status.label(), job_status_color(j.status));
        }
        ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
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
        ui.add_space(8.0);
        let loaded = app.schedules.runs_by_job.get(&j.id).map_or(0, Vec::len);
        let run_count = (j.run_count as usize).max(loaded);
        ui.horizontal(|ui| {
            ui.spacing_mut().item_spacing.x = 6.0;
            if tab_button(ui, "Config", app.schedules.detail_tab == DetailTab::Config).clicked() {
                app.schedules.detail_tab = DetailTab::Config;
            }
            if tab_button(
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
    }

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

    ui.add_space(4.0);
    ext_separator(ui);
    ui.add_space(4.0);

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
                settings_field(TextEdit::singleline(&mut f.name))
                    .hint_text("Optional for new schedules (derived from prompt/command)")
                    .desired_width(f32::INFINITY),
            );
            ui.add_space(10.0);

            // Trigger kind selector
            form_label(ui, "Trigger");
            ui.add_space(4.0);
            ui.horizontal_wrapped(|ui| {
                ui.spacing_mut().item_spacing.x = 6.0;
                for kind in TriggerKind::ALL {
                    if tab_button(ui, kind.label(), f.trigger_kind == kind).clicked() {
                        f.set_trigger_kind(kind);
                    }
                }
            });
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
                    ui.add_space(4.0);
                    ui.horizontal(|ui| {
                        form_label(ui, "Min 5h quota %");
                        ui.add(
                            settings_field(TextEdit::singleline(&mut f.min_five_hour_pct))
                                .desired_width(64.0),
                        );
                        checkbox(ui, &mut f.require_weekly_available, "Require weekly quota");
                        checkbox(ui, &mut f.wait_for_reset, "Wait for reset");
                    });
                }
                TriggerKind::QuotaPaced => {
                    form_label(ui, "Quota buckets");
                    ui.add_space(3.0);
                    for row in f.paced_buckets.iter_mut() {
                        ui.push_id(&row.bucket, |ui| {
                            card_frame(Margin::symmetric(8, 6)).show(ui, |ui| {
                                ui.set_width(ui.available_width());
                                ui.horizontal_wrapped(|ui| {
                                    ui.spacing_mut().item_spacing.x = 6.0;
                                    checkbox(ui, &mut row.enabled, &row.bucket);
                                    ui.add_space(4.0);
                                    form_label(ui, "Priority");
                                    ui.add(
                                        settings_field(TextEdit::singleline(&mut row.priority))
                                            .desired_width(40.0),
                                    );
                                    form_label(ui, "Model");
                                    ui.add(
                                        settings_field(TextEdit::singleline(&mut row.model))
                                            .hint_text("default")
                                            .desired_width(120.0),
                                    );
                                    form_label(ui, "Effort");
                                    combo(
                                        ui,
                                        ComboBox::from_id_salt((
                                            "paced_bucket_effort",
                                            &row.bucket,
                                        ))
                                        .selected_text(paced_effort_label(row.effort.as_deref()))
                                        .width(80.0),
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
                                    if !is_agy_bucket(&row.bucket) {
                                        form_label(ui, "Max");
                                        ui.add(
                                            settings_field(TextEdit::singleline(
                                                &mut row.max_concurrent,
                                            ))
                                            .desired_width(36.0),
                                        );
                                    }
                                });
                            });
                        });
                        ui.add_space(4.0);
                    }

                    ui.add_space(6.0);
                    ui.horizontal_wrapped(|ui| {
                        ui.spacing_mut().item_spacing.x = 6.0;
                        form_label(ui, "Time windows");
                        ui.add_space(6.0);
                        form_label(ui, "Timezone");
                        ui.add(
                            settings_field(TextEdit::singleline(&mut f.paced_timezone))
                                .hint_text("Europe/Rome / UTC")
                                .desired_width(140.0),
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
                                .size(10.5)
                                .color(theme::TEXT_DIM),
                        );
                    } else {
                        let mut remove_idx: Option<usize> = None;
                        for (idx, w) in f.paced_windows.iter_mut().enumerate() {
                            ui.push_id(w.id, |ui| {
                                card_frame(Margin::symmetric(8, 5)).show(ui, |ui| {
                                    ui.set_width(ui.available_width());
                                    ui.horizontal_wrapped(|ui| {
                                        ui.spacing_mut().item_spacing.x = 5.0;
                                        ui.add(
                                            settings_field(TextEdit::singleline(&mut w.name))
                                                .hint_text("Name")
                                                .desired_width(92.0),
                                        );
                                        ui.add(
                                            settings_field(TextEdit::singleline(&mut w.start_time))
                                                .hint_text("09:00")
                                                .desired_width(52.0),
                                        );
                                        ui.label(RichText::new("–").color(theme::TEXT_DIM));
                                        ui.add(
                                            settings_field(TextEdit::singleline(&mut w.end_time))
                                                .hint_text("20:00")
                                                .desired_width(52.0),
                                        );
                                        form_label(ui, "Min 5h %");
                                        ui.add(
                                            settings_field(TextEdit::singleline(
                                                &mut w.min_five_hour_pct,
                                            ))
                                            .desired_width(42.0),
                                        );
                                        checkbox(ui, &mut w.allow_run, "Run");
                                        checkbox(
                                            ui,
                                            &mut w.allow_expiring_surplus,
                                            "Drain expiring",
                                        );
                                        if small_action_button(ui, "×", theme::RED, true)
                                            .on_hover_text("Remove window")
                                            .clicked()
                                        {
                                            remove_idx = Some(idx);
                                        }
                                    });
                                });
                            });
                            ui.add_space(3.0);
                        }
                        if let Some(idx) = remove_idx {
                            f.paced_windows.remove(idx);
                        }
                    }

                    ui.add_space(6.0);
                    ui.horizontal_wrapped(|ui| {
                        ui.spacing_mut().item_spacing.x = 6.0;
                        form_label(ui, "Min (m)");
                        ui.add(
                            settings_field(TextEdit::singleline(&mut f.paced_min_duration_min))
                                .desired_width(48.0),
                        );
                        form_label(ui, "Max (m)");
                        ui.add(
                            settings_field(TextEdit::singleline(&mut f.paced_max_duration_min))
                                .desired_width(48.0),
                        );
                        form_label(ui, "Grace (m)");
                        ui.add(
                            settings_field(TextEdit::singleline(&mut f.paced_grace_period_min))
                                .desired_width(48.0),
                        );
                        form_label(ui, "Max concurrent");
                        ui.add(
                            settings_field(TextEdit::singleline(
                                &mut f.paced_max_concurrent_global,
                            ))
                            .desired_width(42.0),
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
                        settings_field(TextEdit::singleline(&mut f.at_input))
                            .hint_text("YYYY-MM-DDTHH:MM (local) or RFC 3339")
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
                            settings_field(TextEdit::singleline(&mut f.interval_value))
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
                            settings_field(TextEdit::singleline(&mut f.cron_expression))
                                .hint_text("0 9 * * 1-5")
                                .desired_width(180.0),
                        );
                        form_label(ui, "Timezone (opt)");
                        ui.add(
                            settings_field(TextEdit::singleline(&mut f.cron_timezone))
                                .hint_text("UTC / Europe/Rome")
                                .desired_width(140.0),
                        );
                    });
                }
            }

            ui.add_space(12.0);

            // Action selector
            let is_paced = f.trigger_kind == TriggerKind::QuotaPaced;
            form_label(ui, "Action");
            ui.add_space(4.0);
            if is_paced {
                f.action_kind = ActionKind::NewSession;
                ui.horizontal_wrapped(|ui| {
                    ui.spacing_mut().item_spacing.x = 8.0;
                    info_pill(ui, "New chat", theme::SKY);
                    ui.label(
                        RichText::new("Agent is chosen dynamically by the quota planner")
                            .size(11.0)
                            .italics()
                            .color(theme::TEXT_DIM),
                    );
                });
            } else {
                ui.horizontal_wrapped(|ui| {
                    ui.spacing_mut().item_spacing.x = 6.0;
                    for kind in ActionKind::ALL {
                        if tab_button(ui, kind.label(), f.action_kind == kind).clicked() {
                            f.action_kind = kind;
                        }
                    }
                });
            }
            ui.add_space(6.0);

            match f.action_kind {
                ActionKind::NewSession => {
                    form_label(ui, "Working directory");
                    ui.add(
                        settings_field(TextEdit::singleline(&mut f.cwd))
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
                                settings_field(TextEdit::singleline(&mut f.model))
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
                        card_frame(Margin::symmetric(10, 8)).show(ui, |ui| {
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
                                        settings_field(TextEdit::singleline(
                                            &mut f.issue_worker_repo,
                                        ))
                                        .hint_text("owner/name")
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
                                        settings_field(TextEdit::singleline(
                                            &mut f.issue_worker_include_labels,
                                        ))
                                        .hint_text("bug, ready")
                                        .desired_width(180.0),
                                    );
                                    form_label(ui, "Exclude labels");
                                    ui.add(
                                        settings_field(TextEdit::singleline(
                                            &mut f.issue_worker_exclude_labels,
                                        ))
                                        .hint_text("blocked, wip")
                                        .desired_width(180.0),
                                    );
                                });
                                ui.add_space(4.0);
                                ui.horizontal_wrapped(|ui| {
                                    ui.spacing_mut().item_spacing.x = 6.0;
                                    form_label(ui, "Exclude keywords");
                                    ui.add(
                                        settings_field(TextEdit::singleline(
                                            &mut f.issue_worker_exclude_keywords,
                                        ))
                                        .hint_text("epic, tracking")
                                        .desired_width(180.0),
                                    );
                                    form_label(ui, "Exclude #");
                                    ui.add(
                                        settings_field(TextEdit::singleline(
                                            &mut f.issue_worker_exclude_numbers,
                                        ))
                                        .hint_text("12, 45")
                                        .desired_width(120.0),
                                    );
                                });
                            }
                        });
                    }
                    ui.add_space(6.0);
                    let iw_active = is_paced && f.issue_worker_enabled;
                    form_label(
                        ui,
                        if iw_active {
                            "Extra instructions (optional)"
                        } else {
                            "Prompt"
                        },
                    );
                    ui.add(
                        text_area(TextEdit::multiline(&mut f.prompt))
                            .desired_rows(4)
                            .desired_width(f32::INFINITY)
                            .hint_text(if iw_active {
                                "Optional extra guidance appended to the picked GitHub issue..."
                            } else {
                                "Check open pull requests and summarize failing checks..."
                            }),
                    );
                }
                ActionKind::FollowUp => {
                    form_label(ui, "Live session ID");
                    ui.horizontal_wrapped(|ui| {
                        ui.add(
                            settings_field(TextEdit::singleline(&mut f.session_id))
                                .hint_text(
                                    "Live session ID required (saved conversation IDs will fail)",
                                )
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
                    ui.add(
                        text_area(TextEdit::multiline(&mut f.prompt))
                            .desired_rows(4)
                            .desired_width(f32::INFINITY)
                            .hint_text("Follow-up message to send..."),
                    );
                }
                ActionKind::Shell => {
                    form_label(ui, "Working directory");
                    ui.add(
                        settings_field(TextEdit::singleline(&mut f.cwd))
                            .desired_width(f32::INFINITY),
                    );
                    ui.add_space(6.0);
                    form_label(ui, "Command");
                    ui.add(
                        text_area(TextEdit::multiline(&mut f.shell_command))
                            .font(egui::TextStyle::Monospace)
                            .desired_rows(3)
                            .desired_width(f32::INFINITY)
                            .hint_text("cargo test --locked"),
                    );
                    ui.add_space(6.0);
                    ui.horizontal(|ui| {
                        form_label(
                            ui,
                            &format!(
                                "Timeout (ms, {MIN_SHELL_TIMEOUT_MS}–{MAX_SHELL_TIMEOUT_MS}, optional)"
                            ),
                        );
                        ui.add(settings_field(TextEdit::singleline(&mut f.shell_timeout_ms)).desired_width(110.0));
                        if let Ok(ms) = f.shell_timeout_ms.trim().parse::<u64>() {
                            ui.label(
                                RichText::new(format!("({}s)", ms / 1000))
                                    .size(10.5)
                                    .color(theme::TEXT_DIM),
                            );
                        }
                    });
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
            ui.add_space(6.0);
        },
    );

    ext_separator(ui);
    ui.add_space(4.0);
    ui.horizontal(|ui| {
        if busy {
            ui.label(RichText::new("Saving…").size(11.5).color(theme::TEXT_MUTED));
        }
        ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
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

    if submit {
        app.submit_schedule_form();
    }
}

fn draw_runs_tab(app: &mut TillrApp, ui: &mut Ui, job: &ScheduleJob) {
    let mut open_session: Option<String> = None;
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
                            ui.label(RichText::new(format!("· exit {code}")).size(11.0).color(
                                if code == 0 {
                                    theme::EMERALD_SOFT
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
                    let field = ui.add(settings_field(TextEdit::singleline(&mut text)));
                    let tab = tab_button(ui, "Cron", true);
                    let action = small_action_button(ui, "Run now", theme::SKY, true);
                    let primary = primary_button(ui, "Save changes", false);
                    let dropdown = ui.scope(|ui| {
                        combo(ui, ComboBox::from_id_salt("test"), |_| {});
                    });
                    // A TextEdit response reports the area inside its margin.
                    let field_height = field.rect.height() + 4.0;
                    for height in [
                        field_height,
                        tab.rect.height(),
                        action.rect.height(),
                        primary.rect.height(),
                        dropdown.response.rect.height(),
                    ] {
                        assert_eq!(height, SETTINGS_CONTROL_HEIGHT);
                    }
                });
                let before = ui.visuals().widgets.inactive;
                checkbox(ui, &mut checked, "Safe mode");
                // The checkbox outline does not leak into the following widgets.
                assert_eq!(ui.visuals().widgets.inactive, before);
            });
        });
    }
}
