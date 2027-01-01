//! Detail view of an existing job: status, actions, decision data and run history.

use super::list::{JobAction, actions_menu, run_action};
use super::widgets::{
    card_frame, dismissible_banner, header_icon_button, info_pill, neutral_box, notice_banner,
    pointer_on_hover, primary_button, scroll_body, secondary_button, status_badge,
    underline_tab_button,
};
use super::{job_status_color, run_status_color};
use crate::client::{HeldIssue, HeldIssueReason};
use crate::schedules::{
    DetailTab, OrchRunItem, OrchTone, QuotaPacedBucketDecision, ScheduleAction, ScheduleJob,
    ScheduleJobStatus, ScheduleLeave, ScheduleModalView, ScheduleRun, ScheduleRunStatus,
    ScheduleSkippedIssue, format_action_summary, format_candidate_weekly, format_clock_time,
    format_duration_ms, format_pct_compact, format_relative_epoch_ms,
    format_relative_time_from_now, format_timestamp, format_trigger_summary, format_wakeup_reason,
    humanize_last_error, is_issue_worker_enabled, item_ref, orch_outcome_style, short_item_ref,
    web_url,
};
use crate::state::TillrApp;
use crate::ui::{draw_collapsible_header, ext_separator, settings_back_button};
use crate::{icons, theme};
use chrono::Utc;
use egui::{Align, Color32, Layout, Margin, RichText, ScrollArea, Sense, Stroke, Ui, vec2};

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

/// Right side of the page for a saved job: header, tabs and the selected tab.
pub(super) fn draw_detail_view(app: &mut TillrApp, ui: &mut Ui, job_id: &str, narrow: bool) {
    let Some(job) = app.schedules.job_by_id(job_id).cloned() else {
        app.schedules.view = ScheduleModalView::Manager;
        return;
    };
    let busy = app.schedules.busy;
    let tab = app.schedules.detail_tab;
    let mut back = false;
    let mut close = false;
    let mut picked = None;
    let mut next_tab = None;

    if narrow {
        back = settings_back_button(ui, "schedule_detail_back", "← Back", 14.0);
        ui.add_space(4.0);
    }
    ui.horizontal(|ui| {
        ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
            close = header_icon_button(ui, "Close (Esc)", icons::paint_close).clicked();
            picked = actions_menu(app, ui, &job);
            if job.status == ScheduleJobStatus::Paused {
                if secondary_button(ui, "Resume", theme::TEXT_BODY, !busy).clicked() {
                    picked = Some(JobAction::Resume);
                }
            } else if job.status.is_active()
                && secondary_button(ui, "Pause", theme::TEXT_BODY, !busy).clicked()
            {
                picked = Some(JobAction::Pause);
            }
            // The form has its own primary button.
            let run = if tab == DetailTab::Settings {
                secondary_button(ui, "Run now", theme::TEXT_BODY, !busy)
            } else {
                primary_button(ui, "Run now", !busy)
            };
            if run.clicked() {
                picked = Some(JobAction::Run);
            }
            ui.with_layout(Layout::left_to_right(Align::Center), |ui| {
                ui.add(
                    egui::Label::new(
                        RichText::new(&job.name)
                            .size(18.0)
                            .strong()
                            .color(theme::TEXT_PRIMARY),
                    )
                    .truncate(),
                );
            });
        });
    });
    ui.add_space(4.0);
    ui.horizontal(|ui| {
        ui.spacing_mut().item_spacing.x = 4.0;
        for (value, label) in [
            (DetailTab::Status, "Status"),
            (DetailTab::Settings, "Settings"),
            (DetailTab::History, "History"),
        ] {
            if underline_tab_button(ui, label, tab == value).clicked() {
                next_tab = Some(value);
            }
        }
    });
    ext_separator(ui);

    if tab == DetailTab::Settings {
        // The form shows its own errors and notices.
        draw_skip_notice(app, ui);
        super::form::draw_form_view(app, ui, Some(job.id.clone()));
    } else {
        scroll_body(
            ui,
            ScrollArea::vertical().id_salt(("schedule_detail_scroll", tab as u8, &job.id)),
            |ui| {
                draw_feedback(app, ui);
                ui.add_space(8.0);
                if tab == DetailTab::History {
                    draw_runs(app, ui, &job);
                } else {
                    draw_status(app, ui, &job);
                }
            },
        );
    }

    if close {
        app.leave_schedules_page(ScheduleLeave::Close);
    } else if back {
        app.show_schedule_list();
    } else if let Some(tab) = next_tab {
        app.set_detail_tab(tab);
    } else if let Some(action) = picked {
        run_action(app, job.id, action);
    }
}

fn draw_status(app: &mut TillrApp, ui: &mut Ui, job: &ScheduleJob) {
    draw_summary_card(ui, job);

    if job.pending_external_approval.is_some()
        || app
            .schedules
            .approval_error
            .as_ref()
            .is_some_and(|(id, _)| id == &job.id)
    {
        ui.add_space(8.0);
        draw_external_approval(app, ui, job);
    }

    if let Some(err) = &job.last_error {
        ui.add_space(8.0);
        draw_last_error(app, ui, job, err);
    }

    if has_decision_data(job) {
        ui.add_space(12.0);
        if job.status == ScheduleJobStatus::WaitingQuota {
            // The primary wait reason is the point of this view: never hide it.
            section_label(ui, "Why waiting");
            ui.add_space(4.0);
            draw_decision_banner(ui, job);
        } else {
            if draw_collapsible_header(ui, "Why waiting", app.schedules.nav.why_open) {
                app.schedules.nav.why_open = !app.schedules.nav.why_open;
            }
            if app.schedules.nav.why_open {
                ui.add_space(4.0);
                draw_decision_banner(ui, job);
            }
        }
    }

    if is_issue_worker_enabled(&job.action)
        && app.schedules.held_job_id.as_deref() == Some(job.id.as_str())
        && (!app.schedules.held_issues.is_empty() || app.schedules.held_error.is_some())
    {
        ui.add_space(12.0);
        draw_held_issues(app, ui, job);
    }
}

/// Right-aligned buttons in one line: a bare right-to-left layout would take all the height.
fn button_row(ui: &mut Ui, add: impl FnOnce(&mut Ui)) {
    ui.horizontal(|ui| {
        ui.with_layout(Layout::right_to_left(Align::Center), add);
    });
}

fn section_label(ui: &mut Ui, text: &str) {
    ui.label(
        RichText::new(text)
            .size(11.5)
            .strong()
            .color(theme::TEXT_BODY),
    );
}

fn when_text(at: Option<&str>, now: chrono::DateTime<Utc>) -> String {
    match at {
        Some(iso) => {
            let rel = format_relative_time_from_now(iso, now);
            let time = format_timestamp(Some(iso));
            if rel.is_empty() {
                time
            } else {
                format!("{time} · {rel}")
            }
        }
        None => format_timestamp(None),
    }
}

/// Status, trigger/target chips and next/last run.
fn draw_summary_card(ui: &mut Ui, job: &ScheduleJob) {
    card_frame(Margin::symmetric(14, 12)).show(ui, |ui| {
        ui.set_width(ui.available_width());
        status_badge(ui, job.status_label(), job_status_color(job.status));
        ui.add_space(6.0);
        ui.horizontal_wrapped(|ui| {
            ui.spacing_mut().item_spacing.x = 6.0;
            info_pill(ui, &format_trigger_summary(&job.trigger));
            info_pill(ui, &format_action_summary(&job.action));
        });
        if asks_before_external_github(&job.action) {
            ui.add_space(6.0);
            ui.label(
                RichText::new("Others' GitHub items: ask first")
                    .size(11.5)
                    .color(theme::TEXT_MUTED),
            );
        }
        ui.add_space(10.0);
        let now = Utc::now();
        ui.columns(2, |cols| {
            for (col, (label, at)) in cols.iter_mut().zip([
                ("Next run", job.next_run_at.as_deref()),
                ("Last run", job.last_run_at.as_deref()),
            ]) {
                col.label(RichText::new(label).size(10.5).color(theme::TEXT_DIM));
                col.add(
                    egui::Label::new(
                        RichText::new(when_text(at, now))
                            .size(11.5)
                            .color(theme::TEXT_BODY),
                    )
                    .wrap(),
                );
            }
        });
    });
}

/// Transient action feedback; every notice can be dismissed and is styled by severity.
pub(super) fn draw_feedback(app: &mut TillrApp, ui: &mut Ui) {
    if let Some(err) = app
        .schedules
        .form_error
        .clone()
        .or_else(|| app.schedules.error.clone())
    {
        ui.add_space(8.0);
        if dismissible_banner(ui, &err, theme::RED) {
            app.schedules.form_error = None;
            app.schedules.error = None;
        }
    }
    draw_skip_notice(app, ui);
    if let Some(note) = app.schedules.notice.clone() {
        ui.add_space(8.0);
        if dismissible_banner(ui, &note, theme::EMERALD) {
            app.schedules.notice = None;
        }
    }
}

fn draw_skip_notice(app: &mut TillrApp, ui: &mut Ui) {
    if let Some(note) = app.schedules.skip_notice.clone() {
        ui.add_space(8.0);
        if dismissible_banner(ui, &note, theme::AMBER) {
            app.schedules.skip_notice = None;
        }
    }
}

/// The persisted error of the most recent failed run, attributed to that run so it is
/// not mistaken for a live failure of a schedule that is otherwise healthy.
fn draw_last_error(app: &mut TillrApp, ui: &mut Ui, job: &ScheduleJob, err: &str) {
    let accent = if job.status == ScheduleJobStatus::Failed {
        theme::RED
    } else {
        theme::AMBER
    };
    let failed_session = app.schedules.runs_by_job.get(&job.id).and_then(|runs| {
        runs.iter()
            .find(|r| r.status == ScheduleRunStatus::Failed && r.session_id.is_some())
            .and_then(|r| r.session_id.clone())
    });
    let when = job
        .last_run_at
        .as_deref()
        .map(|at| format_relative_time_from_now(at, Utc::now()))
        .filter(|rel| !rel.is_empty());
    let title = match when {
        Some(rel) => format!("Last run failed · {rel}"),
        None => "Last run failed".to_string(),
    };
    let mut open = false;
    neutral_box(ui, Margin::symmetric(12, 8), |ui| {
        ui.horizontal(|ui| {
            theme::status_dot(ui, accent);
            ui.label(
                RichText::new(title)
                    .size(11.5)
                    .strong()
                    .color(theme::TEXT_PRIMARY),
            );
            if failed_session.is_some() {
                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                    open = secondary_button(ui, "Open session", theme::TEXT_BODY, true).clicked();
                });
            }
        });
        ui.add(
            egui::Label::new(
                RichText::new(humanize_last_error(err))
                    .size(11.5)
                    .color(theme::TEXT_BODY),
            )
            .wrap(),
        );
    });
    if open && let Some(sid) = failed_session {
        app.open_schedule_run_session(sid, Some(job));
    }
}

fn has_decision_data(job: &ScheduleJob) -> bool {
    job.quota_status.as_ref().is_some_and(|qs| {
        qs.decision.is_some()
            || qs.reason.is_some()
            || qs.note.is_some()
            || !qs.skipped_issues.is_empty()
    })
}

pub(super) fn draw_decision_banner(ui: &mut Ui, job: &ScheduleJob) {
    let qs = job.quota_status.as_ref();
    let decision = qs.and_then(|q| q.decision.as_ref());
    let now = Utc::now();
    let accent = if job.status == ScheduleJobStatus::WaitingQuota {
        theme::AMBER
    } else if decision.is_some_and(|d| d.should_run) {
        theme::EMERALD
    } else {
        theme::TEXT_MUTED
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

    neutral_box(ui, Margin::symmetric(12, 8), |ui| {
        ui.spacing_mut().interact_size.y = 18.0;
        ui.spacing_mut().item_spacing.y = 3.0;
        // Top row: headline leading the banner (no duplicate status pill from the header).
        let (headline, counts) = split_check_counts(reason.unwrap_or(job.status_label()));
        ui.horizontal(|ui| {
            theme::status_dot(ui, accent);
            ui.add(
                egui::Label::new(
                    RichText::new(headline)
                        .size(12.5)
                        .strong()
                        .color(theme::TEXT_PRIMARY),
                )
                .wrap(),
            );
        });

        let has_meta = decision.is_some_and(|d| {
            d.active_window_name.is_some() || d.reserve_floor_five_hour_pct.is_some()
        }) || wakeup.is_some()
            || counts.is_some();
        if has_meta {
            ui.add_space(2.0);
            ui.horizontal_wrapped(|ui| {
                ui.spacing_mut().item_spacing.x = 8.0;
                if let Some(win) = decision.and_then(|d| d.active_window_name.as_deref()) {
                    let floor_part = decision
                        .and_then(|d| d.reserve_floor_five_hour_pct)
                        .map(|f| format!(" · floor {}%", format_pct_compact(f)))
                        .unwrap_or_default();
                    info_pill(ui, &format!("{win}{floor_part}"));
                } else if let Some(floor) = decision.and_then(|d| d.reserve_floor_five_hour_pct) {
                    info_pill(ui, &format!("Floor {}%", format_pct_compact(floor)));
                }
                let next = wakeup.and_then(|at| {
                    let rel = format_relative_time_from_now(at, now);
                    if rel.is_empty() {
                        return None;
                    }
                    let clock = format_clock_time(at)
                        .map(|c| format!(" ({c})"))
                        .unwrap_or_default();
                    let why = decision
                        .and_then(|d| d.next_wakeup_reason.as_deref())
                        .map(|r| format!(" · {}", format_wakeup_reason(r)))
                        .unwrap_or_default();
                    Some(format!("next check {rel}{clock}{why}"))
                });
                let line = match (counts, next) {
                    (Some(counts), Some(next)) => Some(format!("{counts} · {next}")),
                    (Some(counts), None) => Some(counts),
                    (None, Some(next)) => Some(next.replacen('n', "N", 1)),
                    (None, None) => None,
                };
                if let Some(line) = line {
                    ui.label(RichText::new(line).size(11.0).color(theme::TEXT_MUTED));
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
                            theme::EMERALD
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

                    // The rest of the line wraps within the box.
                    ui.add(egui::Label::new(dotted_line(candidate_line(c))).wrap());
                });
            }
        }

        for item in qs.map_or(&[][..], |q| &q.skipped_issues) {
            ui.add_space(4.0);
            let mut title = item_ref(item.item_kind.as_deref(), item.number);
            if !item.title.trim().is_empty() {
                title = format!("{title} · {}", item.title.trim());
            }
            ui.add(
                egui::Label::new(RichText::new(title).size(11.5).color(theme::TEXT_PRIMARY))
                    .truncate(),
            );
            ui.add(
                egui::Label::new(
                    RichText::new(skip_reason_text(item))
                        .size(11.0)
                        .color(theme::TEXT_MUTED),
                )
                .wrap(),
            );
        }
    });
}

/// Why the daemon passed over an item, with a generic text for values it may add later.
fn skip_reason_text(item: &ScheduleSkippedIssue) -> String {
    match item.reason.as_str() {
        "excluded" => "Excluded by number",
        "in_flight" => "Already taken by another chat",
        "open_pr" => {
            return match item.pr_number {
                Some(n) => format!("PR #{n} already closes it"),
                None => "An open PR already closes it".to_string(),
            };
        }
        "labels" => "Labels don't match",
        "keywords" => "Contains an excluded keyword",
        "assignee" => "Assignee doesn't match",
        "milestone" => "Milestone doesn't match",
        "rejected" => "Rejected by you",
        "draft" => "Still a draft",
        "handled" => "Already handled",
        _ => "Skipped by the daemon",
    }
    .to_string()
}

fn orch_tone_color(tone: OrchTone) -> Color32 {
    match tone {
        OrchTone::Green => theme::EMERALD,
        OrchTone::Amber => theme::AMBER,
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

/// `29/12 18:07 → 18:30`; the end repeats the date only when it differs.
fn run_time_range(start: &str, end: Option<&str>) -> String {
    let start = format_timestamp(Some(start));
    let Some(end) = end else {
        return start;
    };
    let end = format_timestamp(Some(end));
    let end = match (start.split_once(' '), end.split_once(' ')) {
        (Some((from, _)), Some((to, time))) if from == to => time.to_string(),
        _ => end,
    };
    format!("{start} → {end}")
}

/// Parts joined by dim " · " separators, each in its own colour.
fn dotted_line(parts: Vec<(String, Color32)>) -> egui::text::LayoutJob {
    let mut job = egui::text::LayoutJob::default();
    let font = egui::FontId::proportional(11.0);
    for (idx, (text, color)) in parts.into_iter().enumerate() {
        if idx > 0 {
            let format = egui::TextFormat::simple(font.clone(), theme::TEXT_DIM);
            job.append(" · ", 0.0, format);
        }
        job.append(&text, 0.0, egui::TextFormat::simple(font.clone(), color));
    }
    job
}

/// Splits "No eligible open issues (checked 6, skipped 6)" into the headline and
/// "Checked 6, skipped 6".
fn split_check_counts(reason: &str) -> (String, Option<String>) {
    let parsed = reason.split_once(" (checked ").and_then(|(head, rest)| {
        let (counts, tail) = rest.split_once(')')?;
        Some((format!("{head}{tail}"), format!("Checked {counts}")))
    });
    match parsed {
        Some((headline, counts)) => (headline, Some(counts)),
        None => (reason.to_string(), None),
    }
}

/// One paced candidate: quotas, weekly reset and pace, then why it can or cannot run.
fn candidate_line(c: &QuotaPacedBucketDecision) -> Vec<(String, Color32)> {
    let five = match c.five_hour_remaining {
        Some(v) => format!("5h {}%", format_pct_compact(v)),
        None => "5h —".to_string(),
    };
    let mut parts = vec![(five, theme::quota_color(c.five_hour_remaining))];
    if let Some(weekly) = format_candidate_weekly(c, Utc::now()) {
        for part in weekly.split(" · ") {
            let color = if part.starts_with("week ") {
                theme::quota_color(c.weekly_remaining)
            } else {
                theme::TEXT_DIM
            };
            parts.push((part.to_string(), color));
        }
    }
    if c.expiring_surplus == Some(true) {
        parts.push(("expiring".to_string(), theme::TEXT_DIM));
    }
    let state = if c.eligible {
        "eligible"
    } else {
        c.reason.as_deref().unwrap_or("skipped")
    };
    parts.push((state.to_string(), theme::TEXT_DIM));
    parts
}

/// The dim line of a run: agent, quotas, cap and whatever else is not shown elsewhere.
pub(super) fn run_details(run: &ScheduleRun) -> Vec<(String, Color32)> {
    let dim = theme::TEXT_DIM;
    let mut parts = Vec::new();
    let decision = run.decision.as_deref();
    let bucket = run
        .selected_bucket
        .as_deref()
        .or_else(|| decision.and_then(|d| d.selected_bucket.as_deref()));
    if let Some(bucket) = bucket {
        parts.push((bucket.to_string(), dim));
    }
    if let Some(c) = decision.and_then(|d| {
        d.candidates
            .iter()
            .find(|c| Some(c.bucket.as_str()) == bucket)
    }) {
        for (label, pct) in [("5h", c.five_hour_remaining), ("week", c.weekly_remaining)] {
            if let Some(v) = pct {
                parts.push((
                    format!("{label} {}%", format_pct_compact(v)),
                    theme::quota_color(pct),
                ));
            }
        }
    }
    if let Some(cap_ms) = run.computed_max_duration_ms {
        parts.push((format!("cap {}", format_duration_ms(cap_ms)), dim));
    }
    if let Some(window) = decision.and_then(|d| d.active_window_name.as_deref()) {
        parts.push((window.to_string(), dim));
    }
    if run.trigger_reason != "quota_paced" {
        parts.push((format!("reason: {}", run.trigger_reason), dim));
    }
    if let Some(code) = run.exit_code.filter(|&c| c != 0) {
        parts.push((format!("exit {code}"), dim));
    }
    if run.wrap_up_sent_at.is_some() {
        parts.push(("wrap-up sent".to_string(), dim));
    }
    if run.timed_out == Some(true) {
        parts.push(("timed out".to_string(), dim));
    }
    parts
}

fn asks_before_external_github(action: &ScheduleAction) -> bool {
    matches!(
        action,
        ScheduleAction::NewSession {
            require_approval_for_external_github: Some(true),
            ..
        } | ScheduleAction::FollowUp {
            require_approval_for_external_github: Some(true),
            ..
        }
    )
}

fn draw_external_approval(app: &mut TillrApp, ui: &mut Ui, job: &ScheduleJob) {
    let mut open_url: Option<String> = None;
    let mut decide: Option<(String, bool)> = None;
    let mut dismiss_error = false;

    if let Some((id, err)) = &app.schedules.approval_error
        && id == &job.id
        && dismissible_banner(ui, err, theme::RED)
    {
        dismiss_error = true;
    }
    if let Some(item) = &job.pending_external_approval {
        let enabled = app.schedules.approval_busy.is_none() && !app.schedules.busy;
        let noun = if item.kind == "pr" { "PR" } else { "Issue" };
        let author = item.author.as_deref().map(crate::browse::clean);
        card_frame(Margin::symmetric(12, 9)).show(ui, |ui| {
            ui.set_width(ui.available_width());
            ui.horizontal(|ui| {
                theme::status_dot(ui, theme::AMBER);
                section_label(ui, "Approval needed");
            });
            ui.add_space(3.0);
            ui.add(
                egui::Label::new(
                    RichText::new(format!(
                        "{noun} #{}: {}",
                        item.number,
                        crate::browse::clean(&item.title)
                    ))
                    .size(12.0)
                    .strong()
                    .color(theme::TEXT_PRIMARY),
                )
                .wrap(),
            );
            ui.add_space(2.0);
            ui.label(
                RichText::new(match author.as_deref().filter(|a| !a.is_empty()) {
                    Some(author) => format!("Opened by @{author}"),
                    None => "Unknown author".to_string(),
                })
                .size(11.5)
                .color(theme::TEXT_BODY),
            );
            if let Some(url) = web_url(Some(&item.url)) {
                let link = ui.add(
                    egui::Label::new(
                        RichText::new(crate::browse::clean(url))
                            .size(11.5)
                            .color(theme::TEXT_ACCENT),
                    )
                    .wrap()
                    .sense(Sense::click()),
                );
                if pointer_on_hover(ui, link).clicked() {
                    open_url = Some(url.to_string());
                }
            }
            ui.add_space(6.0);
            button_row(ui, |ui| {
                if secondary_button(ui, "Approve", theme::TEXT_BODY, enabled).clicked() {
                    decide = Some((item.key.clone(), true));
                }
                if secondary_button(ui, "Reject", theme::RED, enabled).clicked() {
                    decide = Some((item.key.clone(), false));
                }
            });
        });
    }

    if dismiss_error {
        app.schedules.approval_error = None;
    }
    if let Some(url) = open_url {
        app.open_link(url);
    }
    if let Some((key, approve)) = decide {
        app.decide_external_approval(job.id.clone(), key, approve);
    }
}

pub(super) fn held_issue_reason_style(item: &HeldIssue) -> (Color32, &'static str) {
    match item.reason {
        HeldIssueReason::InProgress => (theme::EMERALD, "Run in progress"),
        HeldIssueReason::CompletedWorktree if item.has_unpublished_work => (
            theme::AMBER,
            "Completed run — worktree has uncommitted or unpushed changes",
        ),
        HeldIssueReason::CompletedWorktree => (theme::AMBER, "Worktree still on disk"),
        HeldIssueReason::UnpublishedWork if item.run_status == ScheduleRunStatus::Cancelled => (
            theme::RED,
            "Cancelled run — worktree has uncommitted or unpushed changes",
        ),
        HeldIssueReason::UnpublishedWork => (
            theme::RED,
            "Failed run — worktree has uncommitted or unpushed changes",
        ),
        HeldIssueReason::LiveChat => (theme::AMBER, "Completed run — chat is still active"),
    }
}

fn held_issue_meta(item: &HeldIssue, current_job_id: &str, now: chrono::DateTime<Utc>) -> String {
    let ts = match (item.run_status, item.finished_at) {
        (ScheduleRunStatus::Completed, Some(fin)) => {
            let rel = format_relative_epoch_ms(fin, now);
            if rel.is_empty() {
                "Completed".to_string()
            } else {
                format!("Completed {rel}")
            }
        }
        (ScheduleRunStatus::Failed, Some(fin)) => {
            let rel = format_relative_epoch_ms(fin, now);
            if rel.is_empty() {
                "Failed".to_string()
            } else {
                format!("Failed {rel}")
            }
        }
        (ScheduleRunStatus::Cancelled, Some(fin)) => {
            let rel = format_relative_epoch_ms(fin, now);
            if rel.is_empty() {
                "Cancelled".to_string()
            } else {
                format!("Cancelled {rel}")
            }
        }
        _ => {
            let rel = format_relative_epoch_ms(item.started_at, now);
            if rel.is_empty() {
                "Started".to_string()
            } else {
                format!("Started {rel}")
            }
        }
    };
    if item.job_id != current_job_id {
        format!("{ts} · via {}", item.job_name)
    } else {
        ts
    }
}

fn draw_held_issues(app: &mut TillrApp, ui: &mut Ui, job: &ScheduleJob) {
    let items: Vec<HeldIssue> = app.schedules.held_issues.clone();
    let held_error = app.schedules.held_error.clone();
    let confirm_issue = app.schedules.confirm_release_issue;
    let releasing_issue = app.schedules.releasing_issue;
    let now = Utc::now();

    let mut open_session: Option<String> = None;
    let mut request_confirm: Option<u64> = None;
    let mut cancel_confirm = false;
    let mut release_now: Option<(u64, bool)> = None;
    let mut dismiss_error = false;

    section_label(ui, &format!("Held issues ({})", items.len()));
    if let Some(err) = &held_error {
        ui.add_space(4.0);
        if dismissible_banner(ui, err, theme::RED) {
            dismiss_error = true;
        }
    }
    if !items.is_empty() {
        ui.add_space(6.0);
    }

    for item in items {
        let is_releasing_any = releasing_issue.is_some();
        let release_enabled = item.releasable && !is_releasing_any;
        let item_label = short_item_ref(item.item_kind.as_deref(), item.issue_number);
        let title = match item.issue_title.as_deref().filter(|t| !t.trim().is_empty()) {
            Some(title) => format!("{item_label} {}", title.trim()),
            None => item_label.clone(),
        };
        let (dot_color, reason_text) = held_issue_reason_style(&item);
        let meta = held_issue_meta(&item, &job.id, now);
        let confirming = confirm_issue == Some(item.issue_number);

        card_frame(Margin::symmetric(12, 9)).show(ui, |ui| {
            ui.set_width(ui.available_width());
            ui.horizontal(|ui| {
                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                    let release_resp =
                        secondary_button(ui, "Release", theme::TEXT_BODY, release_enabled);
                    if !item.releasable {
                        release_resp
                            .on_disabled_hover_text("Cannot release while a run is in progress");
                    } else if release_resp.clicked() {
                        if item.has_unpublished_work {
                            request_confirm = Some(item.issue_number);
                        } else {
                            release_now = Some((item.issue_number, false));
                        }
                    }
                    if let Some(sid) = &item.session_id
                        && secondary_button(ui, "Open chat", theme::TEXT_BODY, true).clicked()
                    {
                        open_session = Some(sid.clone());
                    }
                    ui.with_layout(Layout::left_to_right(Align::Center), |ui| {
                        ui.add(
                            egui::Label::new(
                                RichText::new(title)
                                    .size(12.0)
                                    .strong()
                                    .color(theme::TEXT_PRIMARY),
                            )
                            .wrap(),
                        );
                    });
                });
            });
            ui.add_space(3.0);
            ui.horizontal(|ui| {
                theme::status_dot(ui, dot_color);
                ui.add(
                    egui::Label::new(
                        RichText::new(reason_text)
                            .size(11.5)
                            .color(theme::TEXT_BODY),
                    )
                    .wrap(),
                );
            });
            ui.add_space(2.0);
            ui.add(
                egui::Label::new(RichText::new(meta).size(11.0).color(theme::TEXT_DIM)).wrap(),
            );
            if confirming {
                ui.add_space(6.0);
                egui::Frame::new()
                    .fill(theme::BG_ELEVATED)
                    .stroke(Stroke::new(1.0_f32, theme::BORDER))
                    .corner_radius(egui::CornerRadius::same(theme::RADIUS_FIELD))
                    .inner_margin(Margin::symmetric(10, 8))
                    .show(ui, |ui| {
                        ui.set_width(ui.available_width());
                        ui.horizontal(|ui| {
                            theme::status_dot(ui, theme::AMBER);
                            ui.add(
                                egui::Label::new(
                                    RichText::new(format!(
                                        "This worktree has uncommitted or unpushed changes. Releasing {} lets another run pick it up; the existing worktree and branch will not be deleted.",
                                        item_label
                                    ))
                                    .size(11.5)
                                    .color(theme::TEXT_BODY),
                                )
                                .wrap(),
                            );
                        });
                        ui.add_space(6.0);
                        button_row(ui, |ui| {
                            if secondary_button(
                                ui,
                                "Release anyway",
                                theme::RED,
                                !is_releasing_any,
                            )
                            .clicked()
                            {
                                release_now = Some((item.issue_number, true));
                            }
                            if secondary_button(ui, "Cancel", theme::TEXT_BODY, !is_releasing_any)
                                .clicked()
                            {
                                cancel_confirm = true;
                            }
                        });
                    });
            }
        });
        ui.add_space(8.0);
    }

    if dismiss_error {
        app.schedules.held_error = None;
    }
    if cancel_confirm {
        app.schedules.confirm_release_issue = None;
    } else if let Some(issue_number) = request_confirm {
        app.schedules.confirm_release_issue = Some(issue_number);
    } else if let Some((issue_number, confirm_unpublished)) = release_now {
        app.release_schedule_held_issue(job.id.clone(), issue_number, confirm_unpublished);
    }
    if let Some(sid) = open_session {
        app.open_schedule_run_session(sid, Some(job));
    }
}

fn draw_runs(app: &mut TillrApp, ui: &mut Ui, job: &ScheduleJob) {
    let mut open_session: Option<String> = None;
    let mut open_url: Option<String> = None;
    let mut refresh = false;

    let runs_loading = app.schedules.runs_loading.contains(&job.id);
    let runs_error = app.schedules.runs_error.get(&job.id).cloned();
    let loaded = app.schedules.runs_by_job.get(&job.id).map_or(0, Vec::len);
    let total = job.run_count as usize;
    // The daemon keeps only the most recent runs.
    let count = if !runs_loading && loaded > 0 && total > loaded {
        format!("last {loaded} of {total}")
    } else {
        total.max(loaded).to_string()
    };

    ui.horizontal(|ui| {
        section_label(ui, &format!("Run history ({count})"));
        ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
            if secondary_button(ui, "Refresh", theme::TEXT_BODY, !runs_loading).clicked() {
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

    if runs.is_empty() {
        let text = if runs_loading {
            "Loading runs…"
        } else {
            "No runs yet."
        };
        ui.label(RichText::new(text).size(12.0).color(theme::TEXT_DIM));
    }
    for run in runs {
        card_frame(Margin::symmetric(12, 9)).show(ui, |ui| {
            ui.set_width(ui.available_width());
            ui.horizontal(|ui| {
                status_badge(ui, run.status.label(), run_status_color(run.status));
                if let Some(outcome) = run.orch_outcome.as_deref() {
                    orch_badge(ui, outcome);
                }
                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                    if let Some(sid) = &run.session_id
                        && secondary_button(ui, "Open session", theme::TEXT_BODY, true).clicked()
                    {
                        open_session = Some(sid.clone());
                    }
                    ui.with_layout(Layout::left_to_right(Align::Center), |ui| {
                        let time = run_time_range(&run.triggered_at, run.completed_at.as_deref());
                        ui.add(
                            egui::Label::new(RichText::new(time).size(11.0).color(theme::TEXT_DIM))
                                .truncate(),
                        );
                    });
                });
            });
            if let Some(num) = run.issue_number {
                let item_label = short_item_ref(run.item_kind.as_deref(), num);
                ui.add_space(3.0);
                let title = match run.issue_title.as_deref().filter(|t| !t.trim().is_empty()) {
                    Some(title) => format!("{item_label} {title}"),
                    None => item_label,
                };
                ui.add(
                    egui::Label::new(RichText::new(title).size(11.5).color(theme::TEXT_PRIMARY))
                        .wrap(),
                );
            }
            let details = run_details(&run);
            if !details.is_empty() {
                ui.add_space(2.0);
                ui.add(egui::Label::new(dotted_line(details)).wrap());
            }
            // The daemon builds the summary from the decision, so it only adds
            // something when the run carries no decision to read from.
            if run.decision.is_none()
                && let Some(summary) = run
                    .decision_summary
                    .as_deref()
                    .filter(|s| !s.trim().is_empty())
            {
                ui.add_space(3.0);
                ui.label(RichText::new(summary).size(11.0).color(theme::TEXT_DIM));
            }
            for item in run.orch_items.iter().flatten() {
                ui.add_space(3.0);
                draw_orch_item(ui, item, &mut open_url);
            }
            if let Some(err) = &run.error {
                ui.add_space(4.0);
                ui.label(
                    RichText::new(humanize_last_error(err))
                        .size(11.0)
                        .color(theme::TEXT_MUTED),
                );
            }
            if let Some(out) = run.output.as_deref().filter(|s| !s.is_empty()) {
                ui.add_space(5.0);
                egui::Frame::new()
                    .fill(theme::BG_CODE)
                    .stroke(Stroke::new(1.0_f32, theme::BORDER))
                    .corner_radius(egui::CornerRadius::same(theme::RADIUS_BOX))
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

    if let Some(url) = open_url {
        app.open_link(url);
    }
    if refresh {
        app.fetch_schedule_runs(job.id.clone());
        if is_issue_worker_enabled(&job.action) {
            app.fetch_schedule_held_issues(job.id.clone());
        }
    }
    if let Some(sid) = open_session {
        app.open_schedule_run_session(sid, Some(job));
    }
}
