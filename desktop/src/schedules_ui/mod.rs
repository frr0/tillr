//! Widgets for the Scheduler sidebar section, manager/detail modal, and composer quick-schedule.

mod detail;
mod form;
mod list;
#[cfg(test)]
mod tests;
mod trigger;
mod widgets;

use crate::schedules::{
    DetailTab, FormPage, ScheduleForm, ScheduleJob, ScheduleJobStatus, ScheduleModalView,
    ScheduleRunStatus, format_action_summary, format_clock_time, format_schedule_subtitle,
    format_trigger_summary,
};
use crate::state::TillrApp;
use crate::{icons, theme};
use chrono::Utc;
use egui::{Color32, CornerRadius, Key, Rect, RichText, Sense, Stroke, StrokeKind, Ui, pos2, vec2};
use widgets::apply_modal_style;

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
        ScheduleJobStatus::Scheduled => theme::TEXT_MUTED,
        ScheduleJobStatus::WaitingQuota => theme::AMBER,
        ScheduleJobStatus::Completed => theme::EMERALD,
        ScheduleJobStatus::Failed => theme::RED,
        ScheduleJobStatus::Paused => theme::TEXT_MUTED,
        ScheduleJobStatus::Cancelled => theme::TEXT_DIM,
    }
}

fn run_status_color(status: ScheduleRunStatus) -> Color32 {
    match status {
        ScheduleRunStatus::Running => theme::EMERALD,
        ScheduleRunStatus::Completed => theme::EMERALD,
        ScheduleRunStatus::Failed => theme::RED,
        ScheduleRunStatus::Cancelled => theme::TEXT_DIM,
    }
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
            ui.painter().rect_filled(
                rect,
                CornerRadius::same(theme::RADIUS_FIELD),
                theme::BG_ELEVATED,
            );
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
                    ui.painter().rect_filled(
                        rect,
                        CornerRadius::same(theme::RADIUS_FIELD),
                        theme::BG_ELEVATED,
                    );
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
        CornerRadius::same(theme::RADIUS_PILL),
        if resp.hovered() {
            theme::BORDER
        } else {
            theme::BG_ELEVATED
        },
    );
    p.rect_stroke(
        rect,
        CornerRadius::same(theme::RADIUS_PILL),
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

/// Neutral chip text led by a status dot.
fn chip_with_dot(text: &str, color: Color32) -> egui::text::LayoutJob {
    let mut job = egui::text::LayoutJob::default();
    let font = egui::FontId::proportional(11.5);
    job.append("● ", 0.0, egui::TextFormat::simple(font.clone(), color));
    job.append(text, 0.0, egui::TextFormat::simple(font, theme::TEXT_MUTED));
    job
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
                egui::Button::new(chip_with_dot(&text, theme::AMBER))
                    .fill(theme::BG_ELEVATED)
                    .stroke(Stroke::NONE)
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
/// Height of the form footer: separator, padding, and one row of buttons.
const FOOTER_HEIGHT: f32 = 52.0;
const MODAL_WIDTH: f32 = 720.0;
const MODAL_HEIGHT: f32 = 660.0;
/// `crate::ui::modal_frame()` adds 20 px padding per side.
const MODAL_FRAME_PAD: f32 = 40.0;

/// Leaves the create/edit form: back to the detail view it came from, or to the list.
fn leave_form(app: &mut TillrApp) {
    app.schedules.invalidate_submit();
    app.schedules.confirm_delete_id = None;
    app.schedules.confirm_release_issue = None;
    app.schedules.form_warning = None;
    app.schedules.form_error = None;
    app.schedules.notice = None;
    app.schedules.skip_notice = None;
    if let ScheduleModalView::Detail { job_id } = &app.schedules.view
        && app.schedules.nav.editing
        && let Some(job) = app.schedules.job_by_id(job_id)
    {
        app.schedules.form = ScheduleForm::from_job(job);
        app.schedules.nav = Default::default();
    } else {
        app.schedules.clear_held_issues();
        app.schedules.nav = Default::default();
        app.schedules.view = ScheduleModalView::Manager;
    }
}

/// One Esc step: open menu, then sub-page, form, detail and finally the modal.
/// Returns true when the modal itself must close.
fn handle_escape(app: &mut TillrApp, ctx: &egui::Context) -> bool {
    if ctx.memory(|m| m.any_popup_open()) {
        // Dropdowns close themselves; the actions menu is closed here.
        if let Some(job_id) = app.schedules.nav.menu.take()
            && ctx.memory(|m| m.is_popup_open(list::menu_id(&job_id)))
        {
            ctx.memory_mut(|m| m.close_popup());
            app.schedules.confirm_delete_id = None;
        }
        return false;
    }
    let in_form = match app.schedules.view {
        ScheduleModalView::Manager => return true,
        ScheduleModalView::Create => true,
        ScheduleModalView::Detail { .. } => app.schedules.nav.editing,
    };
    if !in_form && app.schedules.confirm_release_issue.is_some() {
        app.schedules.confirm_release_issue = None;
        return false;
    }
    if in_form && app.schedules.nav.page != FormPage::Root {
        app.schedules.nav.page = FormPage::Root;
    } else {
        leave_form(app);
    }
    false
}

pub(crate) fn draw_modal(app: &mut TillrApp, ctx: &egui::Context, backdrop_clicked: bool) {
    let mut close = backdrop_clicked;
    if ctx.input(|i| i.key_pressed(Key::Escape)) {
        close |= handle_escape(app, ctx);
    }
    form::route_new_error(app);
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
                ScheduleModalView::Manager => list::draw_manager_view(app, ui, &mut close),
                ScheduleModalView::Create => form::draw_form_view(app, ui, None, &mut close),
                ScheduleModalView::Detail { job_id } => {
                    if app.schedules.nav.editing {
                        form::draw_form_view(app, ui, Some(job_id), &mut close);
                    } else {
                        detail::draw_detail_view(app, ui, &job_id, &mut close);
                    }
                }
            }
        });

    if close {
        ctx.memory_mut(|m| m.close_popup());
        app.schedules.confirm_delete_id = None;
        app.schedules.confirm_release_issue = None;
        app.schedules.clear_held_issues();
        app.schedules.invalidate_submit();
        app.modal = None;
    }
}
