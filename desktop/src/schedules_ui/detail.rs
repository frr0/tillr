//! Detail view of an existing job: status, actions, decision data and run history.

use super::list::{JobAction, actions_menu, run_action};
use super::widgets::{
    card_frame, dismissible_banner, header_icon_button, info_pill, notice_banner,
    paint_accent_card, pointer_on_hover, primary_button, scroll_body, secondary_button,
    status_badge,
};
use super::{job_status_color, run_status_color};
use crate::schedules::{
    OrchRunItem, OrchTone, ScheduleJob, ScheduleJobStatus, ScheduleModalView, ScheduleRun,
    ScheduleRunStatus, format_action_summary, format_candidate_weekly, format_clock_time,
    format_duration_ms, format_pct_compact, format_relative_time_from_now, format_timestamp,
    format_trigger_summary, format_wakeup_reason, humanize_last_error, orch_outcome_style, web_url,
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

pub(super) fn draw_detail_view(app: &mut TillrApp, ui: &mut Ui, job_id: &str, close: &mut bool) {
    let Some(job) = app.schedules.job_by_id(job_id).cloned() else {
        app.schedules.view = ScheduleModalView::Manager;
        return;
    };
    let busy = app.schedules.busy;
    let mut back = false;
    let mut picked = None;

    ui.horizontal(|ui| {
        back = settings_back_button(ui, "schedule_detail_back", "← Schedules", 16.0);
        ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
            if header_icon_button(ui, "Close (Esc)", icons::paint_close).clicked() {
                *close = true;
            }
            picked = actions_menu(app, ui, &job, false);
        });
    });
    ui.add_space(4.0);
    ext_separator(ui);

    scroll_body(
        ui,
        ScrollArea::vertical().id_salt(("schedule_detail_scroll", &job.id)),
        |ui| {
            ui.add_space(8.0);
            draw_summary_card(app, ui, &job, busy, &mut picked);

            if let Some(err) = &job.last_error {
                ui.add_space(8.0);
                draw_last_error(app, ui, &job, err);
            }

            if has_decision_data(&job) {
                ui.add_space(12.0);
                if job.status == ScheduleJobStatus::WaitingQuota {
                    // The primary wait reason is the point of this view: never hide it.
                    section_label(ui, "Why waiting");
                    ui.add_space(4.0);
                    draw_decision_banner(ui, &job);
                } else {
                    if draw_collapsible_header(ui, "Why waiting", app.schedules.nav.why_open) {
                        app.schedules.nav.why_open = !app.schedules.nav.why_open;
                    }
                    if app.schedules.nav.why_open {
                        ui.add_space(4.0);
                        draw_decision_banner(ui, &job);
                    }
                }
            }

            ui.add_space(12.0);
            draw_runs(app, ui, &job);
        },
    );

    if back {
        super::leave_form(app);
    } else if let Some(action) = picked {
        run_action(app, job.id, action);
    }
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

/// Name, status, trigger/target chips, next/last run, the primary action and the
/// feedback it produced, kept together so the result appears next to the button.
fn draw_summary_card(
    app: &mut TillrApp,
    ui: &mut Ui,
    job: &ScheduleJob,
    busy: bool,
    picked: &mut Option<JobAction>,
) {
    card_frame(Margin::symmetric(14, 12)).show(ui, |ui| {
        ui.set_width(ui.available_width());
        ui.horizontal(|ui| {
            ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                status_badge(ui, job.status.label(), job_status_color(job.status));
                ui.with_layout(Layout::left_to_right(Align::Center), |ui| {
                    ui.add(
                        egui::Label::new(
                            RichText::new(&job.name)
                                .size(16.0)
                                .strong()
                                .color(theme::TEXT_PRIMARY),
                        )
                        .wrap(),
                    );
                });
            });
        });
        ui.add_space(6.0);
        ui.horizontal_wrapped(|ui| {
            ui.spacing_mut().item_spacing.x = 6.0;
            info_pill(ui, &format_trigger_summary(&job.trigger), theme::SKY);
            info_pill(ui, &format_action_summary(&job.action), theme::TEXT_MUTED);
        });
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
        ui.add_space(10.0);
        if primary_button(ui, "Run now", !busy).clicked() {
            *picked = Some(JobAction::Run);
        }
        draw_feedback(app, ui);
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
    if let Some(note) = app.schedules.skip_notice.clone() {
        ui.add_space(8.0);
        if dismissible_banner(ui, &note, theme::AMBER) {
            app.schedules.skip_notice = None;
        }
    }
    if let Some(note) = app.schedules.notice.clone() {
        ui.add_space(8.0);
        if dismissible_banner(ui, &note, theme::EMERALD_SOFT) {
            app.schedules.notice = None;
        }
    }
}

/// The persisted error of the most recent failed run, attributed to that run so it is
/// not mistaken for a live failure of a schedule that is otherwise healthy.
fn draw_last_error(app: &mut TillrApp, ui: &mut Ui, job: &ScheduleJob, err: &str) {
    let accent = if job.status == ScheduleJobStatus::Failed {
        theme::RED
    } else {
        theme::AMBER_SOFT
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
    paint_accent_card(ui, accent, 0.05, 0.24, Margin::symmetric(12, 8), |ui| {
        ui.horizontal(|ui| {
            ui.label(RichText::new(title).size(11.5).strong().color(accent));
            if failed_session.is_some() {
                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                    open = secondary_button(ui, "Open session", theme::SKY, true).clicked();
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
    job.quota_status
        .as_ref()
        .is_some_and(|qs| qs.decision.is_some() || qs.reason.is_some() || qs.note.is_some())
}

pub(super) fn draw_decision_banner(ui: &mut Ui, job: &ScheduleJob) {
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

fn draw_runs(app: &mut TillrApp, ui: &mut Ui, job: &ScheduleJob) {
    let mut open_session: Option<String> = None;
    let mut open_url: Option<String> = None;
    let mut refresh = false;

    let runs_loading = app.schedules.runs_loading.contains(&job.id);
    let runs_error = app.schedules.runs_error.get(&job.id).cloned();
    let loaded = app.schedules.runs_by_job.get(&job.id).map_or(0, Vec::len);
    let count = (job.run_count as usize).max(loaded);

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
                        && secondary_button(ui, "Open session", theme::SKY, true).clicked()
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
                        let label =
                            match run.issue_title.as_deref().filter(|t| !t.trim().is_empty()) {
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
                ui.label(
                    RichText::new(humanize_last_error(err))
                        .size(11.0)
                        .color(theme::RED),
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
    }
    if let Some(sid) = open_session {
        app.open_schedule_run_session(sid, Some(job));
    }
}
