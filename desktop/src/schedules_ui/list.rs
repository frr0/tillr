//! Schedule list: tabs, job cards and the "⋯" actions menu.

use super::detail::draw_feedback;
use super::widgets::{
    header_icon_button, pointer_on_hover, primary_button, scroll_body, status_badge,
    underline_tab_button,
};
use super::{job_status_color, paint_clock};
use crate::schedules::{
    DetailTab, ScheduleJob, ScheduleJobStatus, ScheduleTrigger, SchedulesTab,
    format_action_summary, format_clock_time, format_relative_time_from_now,
    format_schedule_subtitle, format_trigger_summary, humanize_last_error,
};
use crate::state::TillrApp;
use crate::ui::{SETTINGS_CONTROL_HEIGHT, ext_separator};
use crate::{icons, theme};
use chrono::Utc;
use egui::{Align, Layout, Margin, RichText, ScrollArea, Sense, Stroke, Ui, vec2};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum JobAction {
    Run,
    Pause,
    Resume,
    Edit,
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
    include_run: bool,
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
                        if include_run && item(ui, "Run now", theme::TEXT_BODY, !busy) {
                            picked = Some(JobAction::Run);
                        }
                        if job.status == ScheduleJobStatus::Paused {
                            if item(ui, "Resume", theme::TEXT_BODY, !busy) {
                                picked = Some(JobAction::Resume);
                            }
                        } else if job.status.is_active()
                            && item(ui, "Pause", theme::TEXT_BODY, !busy)
                        {
                            picked = Some(JobAction::Pause);
                        }
                        if item(ui, "Edit", theme::TEXT_BODY, true) {
                            picked = Some(JobAction::Edit);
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

/// Applies a menu action; Edit opens the form of the job.
pub(super) fn run_action(app: &mut TillrApp, job_id: String, action: JobAction) {
    match action {
        JobAction::Run => app.run_schedule_now(job_id),
        JobAction::Pause => app.pause_schedule(job_id),
        JobAction::Resume => app.resume_schedule(job_id),
        JobAction::Delete => app.delete_schedule(job_id),
        JobAction::Edit => {
            app.open_schedule_detail(&job_id, DetailTab::Config);
            app.schedules.nav.editing = true;
        }
    }
}

/// One job card; returns true when the card itself was clicked.
fn draw_job_card(
    app: &mut TillrApp,
    ui: &mut Ui,
    job: &ScheduleJob,
    now: chrono::DateTime<Utc>,
    picked: &mut Option<(String, JobAction)>,
) -> bool {
    let card_id = ui.id().with(("schedule_card", &job.id));
    let previous = ui
        .ctx()
        .data(|d| d.get_temp::<egui::Rect>(card_id))
        .unwrap_or(egui::Rect::NOTHING);
    let hovered = ui.rect_contains_pointer(previous);
    // Registered before the content so the menu button stays on top of it.
    let card = ui.interact(previous, card_id.with("click"), Sense::click());
    let resp = egui::Frame::new()
        .fill(if hovered {
            theme::BG_ELEVATED
        } else {
            theme::BG_SURFACE
        })
        .stroke(Stroke::new(
            1.0_f32,
            if hovered {
                theme::BORDER_STRONG
            } else {
                theme::BORDER
            },
        ))
        .corner_radius(egui::CornerRadius::same(theme::RADIUS_BOX))
        .inner_margin(Margin::symmetric(12, 10))
        .show(ui, |ui| {
            ui.set_width(ui.available_width());
            // Clicks on the text belong to the card.
            ui.style_mut().interaction.selectable_labels = false;
            ui.horizontal(|ui| {
                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                    if let Some(action) = actions_menu(app, ui, job, true) {
                        *picked = Some((job.id.clone(), action));
                    }
                    status_badge(ui, job.status.label(), job_status_color(job.status));
                    ui.with_layout(Layout::left_to_right(Align::Center), |ui| {
                        let (dot, _) = ui.allocate_exact_size(vec2(10.0, 10.0), Sense::hover());
                        ui.painter()
                            .circle_filled(dot.center(), 4.0, job_status_color(job.status));
                        let name = RichText::new(&job.name)
                            .size(13.0)
                            .strong()
                            .color(theme::TEXT_PRIMARY);
                        ui.add(egui::Label::new(name).truncate());
                    });
                });
            });
            let line = |ui: &mut Ui, text: String, color| {
                ui.add(egui::Label::new(RichText::new(text).size(11.0).color(color)).wrap());
            };
            line(ui, card_trigger_line(job, now), theme::TEXT_BODY);
            line(ui, format_action_summary(&job.action), theme::TEXT_MUTED);
            if let Some(err) = &job.last_error {
                line(
                    ui,
                    format!("Error: {}", humanize_last_error(err)),
                    theme::RED,
                );
            }
        });
    ui.ctx()
        .data_mut(|d| d.insert_temp(card_id, resp.response.rect));
    if card.hovered() {
        ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
    }
    card.clicked()
}

pub(super) fn draw_manager_view(app: &mut TillrApp, ui: &mut Ui, close: &mut bool) {
    let (active_n, paused_n, history_n) = app.schedules.tab_counts();
    let all_n = app.schedules.jobs.len();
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
            (SchedulesTab::All, format!("All ({all_n})")),
        ] {
            if underline_tab_button(ui, &label, app.schedules.tab == tab).clicked() {
                app.schedules.tab = tab;
                app.schedules.confirm_delete_id = None;
            }
        }
    });
    ext_separator(ui);

    draw_feedback(app, ui);
    ui.add_space(8.0);

    let jobs: Vec<ScheduleJob> = app
        .schedules
        .jobs_for_tab(app.schedules.tab)
        .into_iter()
        .cloned()
        .collect();
    let now = Utc::now();
    let mut picked = None;
    let mut open = None;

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
                        SchedulesTab::All => "No schedules yet.",
                    };
                    ui.label(RichText::new(msg).size(13.0).color(theme::TEXT_DIM));
                });
                return;
            }
            for job in &jobs {
                if draw_job_card(app, ui, job, now, &mut picked) {
                    open = Some(job.id.clone());
                }
                ui.add_space(8.0);
            }
        },
    );

    if let Some((id, action)) = picked {
        run_action(app, id, action);
    } else if let Some(id) = open {
        app.open_schedule_detail(&id, DetailTab::Config);
    }
}
