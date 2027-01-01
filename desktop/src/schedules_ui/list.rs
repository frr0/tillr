//! Schedule list: filters, job rows and the "⋯" actions menu.

use super::detail::draw_feedback;
use super::job_status_color;
use super::widgets::{
    filter_tab_button, filter_tab_width, header_icon_button, pointer_on_hover, primary_button,
    scroll_body, secondary_button,
};
use crate::schedules::{
    DetailTab, ScheduleJob, ScheduleJobStatus, ScheduleLeave, ScheduleModalView, ScheduleTrigger,
    SchedulesTab, format_action_summary, format_clock_time, format_relative_time_from_now,
    format_schedule_subtitle, format_trigger_summary,
};
use crate::state::TillrApp;
use crate::ui::{SETTINGS_CONTROL_HEIGHT, ext_separator};
use crate::{icons, theme};
use chrono::Utc;
use egui::{Align, Layout, Margin, RichText, ScrollArea, Sense, Stroke, Ui, pos2, vec2};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum JobAction {
    Run,
    Pause,
    Resume,
    Delete,
}

/// Trigger of a job with its next run, without repeating what the action summary says.
pub(super) fn card_trigger_line(job: &ScheduleJob, now: chrono::DateTime<Utc>) -> String {
    let subtitle = format_schedule_subtitle(job, now);
    let summary = match &job.trigger {
        ScheduleTrigger::QuotaPaced { .. } => "Quota paced".to_string(),
        ScheduleTrigger::QuotaReady { .. } => "Quota reset".to_string(),
        trigger => format_trigger_summary(trigger),
    };
    // The action summary already names the issue worker.
    let mut rest: Vec<&str> = subtitle
        .split(" · ")
        .filter(|part| !part.is_empty() && *part != "Issue worker")
        .collect();
    let mut line = if subtitle.contains(&summary) {
        String::new()
    } else {
        summary
    };
    // Recurring and one-shot subtitles only carry the relative time of the next run.
    if matches!(
        job.status,
        ScheduleJobStatus::Scheduled | ScheduleJobStatus::Paused
    ) && !matches!(
        job.trigger,
        ScheduleTrigger::QuotaPaced { .. } | ScheduleTrigger::QuotaReady { .. }
    ) && job.next_run_at.is_some()
        && let Some(first) = rest.first_mut()
        && let Some(at) = job.next_run_at.as_deref()
    {
        let rel = format_relative_time_from_now(at, now);
        if !rel.is_empty() && first.starts_with(&rel) {
            let clock = format_clock_time(at)
                .map(|c| format!(" ({c})"))
                .unwrap_or_default();
            if !line.is_empty() {
                line.push_str(" · ");
            }
            line.push_str(&format!("next {rel}{clock}"));
            return line;
        }
    }
    if !rest.is_empty() {
        if !line.is_empty() {
            line.push_str(" · ");
        }
        line.push_str(&rest.join(" · "));
    }
    line
}

pub(super) fn menu_id(job_id: &str) -> egui::Id {
    egui::Id::new(("schedule_actions_menu", job_id))
}

/// "⋯" button and its menu. Delete asks for confirmation inside the menu.
pub(super) fn actions_menu(
    app: &mut TillrApp,
    ui: &mut Ui,
    job: &ScheduleJob,
) -> Option<JobAction> {
    let id = menu_id(&job.id);
    let busy = app.schedules.busy;
    let button = header_icon_button(ui, "Actions", |p, r, color| {
        for dx in [-0.4, 0.0, 0.4] {
            p.circle_filled(r.center() + vec2(r.width() * dx, 0.0), 1.5, color);
        }
    });
    button.widget_info(|| {
        egui::WidgetInfo::labeled(
            egui::WidgetType::Button,
            true,
            format!("Actions for {}", job.name),
        )
    });
    if button.clicked() {
        app.schedules.confirm_delete_id = None;
        app.schedules.nav.menu = Some(job.id.clone());
        ui.memory_mut(|m| m.toggle_popup(id));
    }
    if !ui.memory(|m| m.is_popup_open(id)) {
        if app.schedules.confirm_delete_id.as_deref() == Some(job.id.as_str()) {
            app.schedules.confirm_delete_id = None;
        }
        return None;
    }

    let confirming = app.schedules.confirm_delete_id.as_deref() == Some(job.id.as_str());
    let mut picked = None;
    let mut ask_delete = false;
    let mut dismiss = false;
    let area = egui::Area::new(id)
        .order(egui::Order::Foreground)
        .pivot(egui::Align2::RIGHT_TOP)
        .fixed_pos(button.rect.right_bottom() + vec2(0.0, 4.0))
        .show(ui.ctx(), |ui| {
            crate::ui::modal_frame()
                .corner_radius(egui::CornerRadius::same(theme::RADIUS_BOX))
                .inner_margin(Margin::same(4))
                .show(ui, |ui| {
                    super::widgets::apply_modal_style(ui);
                    theme::apply_row_style(ui);
                    ui.set_width(180.0);
                    ui.with_layout(Layout::top_down_justified(Align::Min), |ui| {
                        // Menu rows: no outline, field radius.
                        let item = |ui: &mut Ui, label: &str, color, enabled: bool| {
                            let color = if enabled { color } else { theme::TEXT_DIM };
                            let text = RichText::new(label).size(11.5).color(color);
                            let row = egui::Button::new(text)
                                .min_size(vec2(0.0, SETTINGS_CONTROL_HEIGHT + 4.0));
                            let resp = ui.add_enabled(enabled, row);
                            pointer_on_hover(ui, resp).clicked()
                        };
                        if confirming {
                            ui.label(
                                RichText::new(format!("Delete schedule \"{}\"?", job.name))
                                    .size(11.0)
                                    .color(theme::RED),
                            );
                            if item(ui, "Cancel", theme::TEXT_BODY, true) {
                                dismiss = true;
                            }
                            if item(ui, "Confirm delete", theme::RED, !busy) {
                                picked = Some(JobAction::Delete);
                            }
                            return;
                        }
                        if item(ui, "Delete", theme::RED, !busy) {
                            ask_delete = true;
                        }
                    });
                });
        });
    ui.ctx().move_to_top(area.response.layer_id);

    if ask_delete {
        app.schedules.confirm_delete_id = Some(job.id.clone());
    }
    // A click that rebuilt the menu (Delete) must not count as a click outside it.
    let outside = !ask_delete && !button.clicked() && area.response.clicked_elsewhere();
    if dismiss || outside || picked.is_some() {
        ui.memory_mut(|m| m.close_popup());
        app.schedules.confirm_delete_id = None;
    }
    picked
}

pub(super) fn run_action(app: &mut TillrApp, job_id: String, action: JobAction) {
    match action {
        JobAction::Run => app.run_schedule_now(job_id),
        JobAction::Pause => app.pause_schedule(job_id),
        JobAction::Resume => app.resume_schedule(job_id),
        JobAction::Delete => app.delete_schedule(job_id),
    }
}

/// Short status of a list row, such as "Waiting quota · in 55m".
fn row_status_line(job: &ScheduleJob, now: chrono::DateTime<Utc>) -> String {
    let mut line = job.status_label().to_string();
    let next = job
        .quota_status
        .as_ref()
        .and_then(|q| {
            q.decision
                .as_ref()
                .and_then(|d| d.next_wakeup_at.as_deref())
                .or(q.next_check_at.as_deref())
        })
        .or(job.next_run_at.as_deref());
    if matches!(
        job.status,
        ScheduleJobStatus::Scheduled | ScheduleJobStatus::WaitingQuota
    ) && job.pending_external_approval.is_none()
        && let Some(at) = next
    {
        let rel = format_relative_time_from_now(at, now);
        if !rel.is_empty() {
            line = format!("{line} · {rel}");
        }
    }
    line
}

/// One selectable job row; returns true when clicked.
fn draw_job_row(
    ui: &mut Ui,
    job: &ScheduleJob,
    now: chrono::DateTime<Utc>,
    selected: bool,
) -> bool {
    let (rect, resp) = ui.allocate_exact_size(vec2(ui.available_width(), 40.0), Sense::click());
    resp.widget_info(|| {
        egui::WidgetInfo::selected(egui::WidgetType::SelectableLabel, true, selected, &job.name)
    });
    let fill = if selected {
        Some(theme::ACCENT_SOFT)
    } else if resp.hovered() {
        Some(theme::BG_ELEVATED)
    } else {
        None
    };
    let radius = egui::CornerRadius::same(theme::RADIUS_FIELD);
    if let Some(fill) = fill {
        ui.painter().rect_filled(rect, radius, fill);
    }
    if resp.has_focus() {
        ui.painter().rect_stroke(
            rect,
            radius,
            Stroke::new(1.0_f32, theme::ACCENT),
            egui::StrokeKind::Inside,
        );
    }
    ui.painter().circle_filled(
        pos2(rect.left() + 12.0, rect.top() + 13.0),
        4.0,
        job_status_color(job.status),
    );
    let mut text = ui.new_child(egui::UiBuilder::new().max_rect(egui::Rect::from_min_max(
        pos2(rect.left() + 24.0, rect.top() + 4.0),
        pos2(rect.right() - 6.0, rect.bottom() - 2.0),
    )));
    text.spacing_mut().item_spacing.y = 1.0;
    text.style_mut().interaction.selectable_labels = false;
    let name = RichText::new(&job.name)
        .size(13.0)
        .color(theme::TEXT_PRIMARY);
    text.add(egui::Label::new(name).truncate());
    let line = RichText::new(row_status_line(job, now))
        .size(11.0)
        .color(theme::TEXT_MUTED);
    text.add(egui::Label::new(line).truncate());
    if resp.hovered() {
        ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
    }
    resp.on_hover_text(format!(
        "{}\n{}\n{}",
        job.name,
        card_trigger_line(job, now),
        format_action_summary(&job.action)
    ))
    .clicked()
}

/// The four filters on one row: zero counts are left out, and all counts if they do not fit.
fn draw_filters(app: &mut TillrApp, ui: &mut Ui, counts: [usize; 4]) {
    let tabs = [
        (SchedulesTab::Active, "Active"),
        (SchedulesTab::Paused, "Paused"),
        (SchedulesTab::History, "History"),
        (SchedulesTab::All, "All"),
    ];
    let mut labels: Vec<String> = tabs
        .iter()
        .zip(counts)
        .map(|((_, name), n)| match n {
            0 => name.to_string(),
            n => format!("{name} ({n})"),
        })
        .collect();
    let width: f32 = labels
        .iter()
        .zip(tabs)
        .map(|(label, (tab, _))| filter_tab_width(ui, label, app.schedules.tab == tab))
        .sum();
    if width > ui.available_width() {
        labels = tabs.iter().map(|(_, name)| name.to_string()).collect();
    }
    ui.horizontal(|ui| {
        ui.spacing_mut().item_spacing.x = 0.0;
        for (label, (tab, _)) in labels.iter().zip(tabs) {
            if filter_tab_button(ui, label, app.schedules.tab == tab).clicked() {
                app.schedules.tab = tab;
                app.schedules.confirm_delete_id = None;
            }
        }
    });
}

/// Left column of the page: title, New, filters and the job rows.
pub(super) fn draw_list(app: &mut TillrApp, ui: &mut Ui, narrow: bool) {
    let (active_n, paused_n, history_n) = app.schedules.tab_counts();
    let all_n = app.schedules.jobs.len();
    let busy = app.schedules.busy;

    ui.horizontal(|ui| {
        ui.label(
            RichText::new("Schedules")
                .size(18.0)
                .strong()
                .color(theme::TEXT_PRIMARY),
        );
        ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
            if narrow && header_icon_button(ui, "Close (Esc)", icons::paint_close).clicked() {
                app.leave_schedules_page(ScheduleLeave::Close);
            }
            if secondary_button(ui, "+ New", theme::TEXT_BODY, !busy).clicked() {
                app.open_new_schedule_modal();
            }
            if header_icon_button(ui, "Refresh schedules", icons::paint_refresh).clicked() {
                app.fetch_schedules();
            }
        });
    });

    ui.add_space(8.0);
    draw_filters(app, ui, [active_n, paused_n, history_n, all_n]);
    ext_separator(ui);
    // Beside a job, its pane shows the feedback.
    if narrow {
        draw_feedback(app, ui);
    }
    ui.add_space(8.0);

    let jobs: Vec<ScheduleJob> = app
        .schedules
        .jobs_for_tab(app.schedules.tab)
        .into_iter()
        .cloned()
        .collect();
    let selected = match &app.schedules.view {
        ScheduleModalView::Detail { job_id } => Some(job_id.clone()),
        _ => None,
    };
    let now = Utc::now();
    let mut open = None;
    let mut open_new = false;

    scroll_body(
        ui,
        ScrollArea::vertical().id_salt("schedules_manager_scroll"),
        |ui| {
            if jobs.is_empty() {
                ui.add_space(32.0);
                ui.vertical_centered(|ui| {
                    let msg = match app.schedules.tab {
                        SchedulesTab::Active => "No active schedules yet.",
                        SchedulesTab::Paused => "No paused schedules.",
                        SchedulesTab::History => "No completed or cancelled schedules.",
                        SchedulesTab::All => "No schedules yet.",
                    };
                    ui.label(RichText::new(msg).size(13.0).color(theme::TEXT_DIM));
                    // Beside an empty pane, that pane carries the button.
                    if narrow {
                        ui.add_space(8.0);
                        open_new = primary_button(ui, "New schedule", !busy).clicked();
                    }
                });
                return;
            }
            ui.spacing_mut().item_spacing.y = 2.0;
            for job in &jobs {
                let current = selected.as_deref() == Some(job.id.as_str());
                if draw_job_row(ui, job, now, current) {
                    open = Some(job.id.clone());
                }
            }
        },
    );

    if open_new {
        app.open_new_schedule_modal();
    } else if let Some(id) = open
        && selected.as_deref() != Some(id.as_str())
    {
        app.open_schedule_detail(&id, DetailTab::Status);
    }
}
