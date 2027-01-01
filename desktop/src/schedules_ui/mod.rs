//! Widgets for the Scheduler sidebar section, the Schedules page and composer quick-schedule.

mod detail;
mod form;
mod list;
#[cfg(test)]
mod page_tests;
#[cfg(test)]
mod tests;
mod trigger;
mod widgets;

use crate::schedules::{
    DetailTab, ScheduleJob, ScheduleJobStatus, ScheduleLeave, ScheduleModalView, ScheduleRunStatus,
    format_action_summary, format_clock_time, format_schedule_subtitle, format_trigger_summary,
};
use crate::state::TillrApp;
use crate::{icons, theme};
use chrono::Utc;
use egui::{
    Color32, CornerRadius, Key, Margin, Rect, RichText, Sense, Stroke, StrokeKind, Ui, pos2, vec2,
};
use widgets::{
    apply_modal_style, header_icon_button, neutral_box, primary_button, secondary_button,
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
        app.open_schedule_detail(&job_id, DetailTab::Status);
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

const LIST_WIDTH: f32 = 260.0;
/// Below this page width only one column is shown at a time.
const TWO_COLUMN_WIDTH: f32 = 760.0;
const CONTENT_MAX_WIDTH: f32 = 720.0;

/// Discards the form: Settings reverts to the saved job, Create goes back to the list.
fn cancel_form(app: &mut TillrApp) {
    app.schedules.invalidate_submit();
    app.schedules.pending_leave = None;
    app.schedules.form_warning = None;
    app.schedules.form_error = None;
    app.schedules.notice = None;
    app.schedules.skip_notice = None;
    app.schedules.mark_form_clean();
    if app.schedules.view == ScheduleModalView::Create {
        app.show_schedule_list();
    } else {
        app.set_detail_tab(DetailTab::Settings);
    }
}

/// One Esc step: open menu, confirmation, form, job (narrow) and finally the page.
fn handle_escape(app: &mut TillrApp, ctx: &egui::Context, narrow: bool) {
    if ctx.memory(|m| m.any_popup_open()) {
        // Dropdowns close themselves; the actions menu is closed here.
        if let Some(job_id) = app.schedules.nav.menu.take()
            && ctx.memory(|m| m.is_popup_open(list::menu_id(&job_id)))
        {
            ctx.memory_mut(|m| m.close_popup());
            app.schedules.confirm_delete_id = None;
        }
        return;
    }
    if app.schedules.pending_leave.take().is_some()
        || app.schedules.confirm_release_issue.take().is_some()
    {
        return;
    }
    let in_form = match app.schedules.view {
        ScheduleModalView::Manager => false,
        ScheduleModalView::Create => true,
        ScheduleModalView::Detail { .. } => app.schedules.detail_tab == DetailTab::Settings,
    };
    if app.schedules.view == ScheduleModalView::Create {
        app.show_schedule_list();
    } else if in_form {
        app.set_detail_tab(DetailTab::Status);
    } else if narrow && app.schedules.view != ScheduleModalView::Manager {
        app.show_schedule_list();
    } else {
        app.leave_schedules_page(ScheduleLeave::Close);
    }
}

/// Selects the first listed job without dropping the feedback of the last action.
fn select_first_job(app: &mut TillrApp) {
    let Some(id) = app
        .schedules
        .jobs_for_tab(app.schedules.tab)
        .first()
        .map(|j| j.id.clone())
    else {
        return;
    };
    let error = app.schedules.error.take();
    let notice = app.schedules.notice.take();
    let skip_notice = app.schedules.skip_notice.take();
    app.open_schedule_detail(&id, DetailTab::Status);
    app.schedules.error = error;
    app.schedules.notice = notice;
    app.schedules.skip_notice = skip_notice;
}

/// Inline question shown when leaving would lose the edits of the form.
fn draw_unsaved_confirm(app: &mut TillrApp, ui: &mut Ui) {
    let mut discard = false;
    let mut keep = false;
    neutral_box(ui, Margin::symmetric(10, 7), |ui| {
        ui.horizontal_wrapped(|ui| {
            theme::status_dot(ui, theme::AMBER);
            ui.label(
                RichText::new("You have unsaved changes.")
                    .size(11.5)
                    .color(theme::TEXT_BODY),
            );
            keep = secondary_button(ui, "Keep editing", theme::TEXT_BODY, true).clicked();
            discard = secondary_button(ui, "Discard", theme::RED, true).clicked();
        });
    });
    if keep {
        app.schedules.pending_leave = None;
    } else if discard {
        app.discard_schedule_changes();
    }
}

/// A menu must not stay open in memory after its page is gone.
pub(crate) fn close_orphan_menu(app: &mut TillrApp, ctx: &egui::Context) {
    if !app.schedules.page_open
        && let Some(job_id) = app.schedules.nav.menu.take()
        && ctx.memory(|m| m.is_popup_open(list::menu_id(&job_id)))
    {
        ctx.memory_mut(|m| m.close_popup());
    }
}

/// Remembers a focused text field beside the page, as Esc blurs it before the page draws.
pub(crate) fn track_outside_field(app: &mut TillrApp, ctx: &egui::Context) {
    let page = app.schedules.page_rect;
    app.schedules.outside_field = ctx
        .memory(|m| m.focused())
        .filter(|_| app.schedules.page_open && ctx.wants_keyboard_input())
        .filter(|id| {
            ctx.read_response(*id)
                .is_some_and(|r| !page.contains(r.rect.center()))
        });
}

/// The Schedules page, shown in place of the chat: job list beside the selected job.
pub(crate) fn draw_page(app: &mut TillrApp, ui: &mut Ui) {
    apply_modal_style(ui);
    let narrow = ui.available_width() < TWO_COLUMN_WIDTH;
    app.schedules.narrow = narrow;
    app.schedules.page_rect = ui.max_rect();
    let outside_field = app.schedules.outside_field.take();
    let mut escape = app.modal.is_none() && ui.input(|i| i.key_pressed(Key::Escape));
    if escape && let Some(id) = outside_field {
        // egui already took the focus away: the key was for that field, not the page.
        if ui
            .data(|d| d.get_temp::<egui::Id>(egui::Id::new("tillr_sidebar_search_id")))
            .is_some_and(|search| search == id)
        {
            app.sidebar_search.clear();
            app.selected_conv_idx = 0;
        }
        escape = false;
    }
    if escape {
        handle_escape(app, ui.ctx(), narrow);
        if !app.schedules.page_open {
            ui.ctx().request_repaint();
            return;
        }
    }
    form::route_new_error(app);
    if !narrow && app.schedules.view == ScheduleModalView::Manager {
        select_first_job(app);
    }
    if !app.schedule_form_dirty() {
        app.schedules.pending_leave = None;
    }

    let margin = |m: i8| egui::Frame::new().inner_margin(Margin::same(m));
    if app.schedules.pending_leave.is_some() {
        egui::TopBottomPanel::top("schedules_unsaved")
            .frame(margin(12))
            .show_inside(ui, |ui| draw_unsaved_confirm(app, ui));
    }
    if narrow {
        egui::CentralPanel::default()
            .frame(margin(12))
            .show_inside(ui, |ui| {
                if app.schedules.view == ScheduleModalView::Manager {
                    list::draw_list(app, ui, true);
                } else {
                    draw_pane(app, ui, true);
                }
            });
    } else {
        egui::SidePanel::left("schedules_list")
            .exact_width(LIST_WIDTH)
            .resizable(false)
            .frame(margin(12))
            .show_inside(ui, |ui| list::draw_list(app, ui, false));
        egui::CentralPanel::default()
            .frame(margin(16))
            .show_inside(ui, |ui| draw_pane(app, ui, false));
    }
}

fn draw_pane(app: &mut TillrApp, ui: &mut Ui, narrow: bool) {
    // A child of limited width: `set_max_width` does not constrain nested panels.
    let mut rect = ui.available_rect_before_wrap();
    rect.set_width(rect.width().min(CONTENT_MAX_WIDTH));
    ui.scope_builder(egui::UiBuilder::new().max_rect(rect), |ui| {
        draw_pane_content(app, ui, narrow);
    });
}

fn draw_pane_content(app: &mut TillrApp, ui: &mut Ui, narrow: bool) {
    match app.schedules.view.clone() {
        ScheduleModalView::Create => form::draw_form_view(app, ui, None),
        ScheduleModalView::Detail { job_id } => {
            detail::draw_detail_view(app, ui, &job_id, narrow);
        }
        ScheduleModalView::Manager => {
            let mut close = false;
            ui.with_layout(egui::Layout::right_to_left(egui::Align::Min), |ui| {
                close = header_icon_button(ui, "Close (Esc)", icons::paint_close).clicked();
            });
            detail::draw_feedback(app, ui);
            ui.add_space(48.0);
            ui.vertical_centered(|ui| {
                ui.label(
                    RichText::new("No schedule selected")
                        .size(13.0)
                        .color(theme::TEXT_DIM),
                );
                ui.add_space(8.0);
                if primary_button(ui, "New schedule", !app.schedules.busy).clicked() {
                    app.open_new_schedule_modal();
                }
            });
            if close {
                app.leave_schedules_page(ScheduleLeave::Close);
            }
        }
    }
}
