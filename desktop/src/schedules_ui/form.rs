//! Create/edit form: a root page with three navigation cards and one sub-page per card.

use super::widgets::{
    combo, group, header_icon_button, muted_hint, notice_banner, primary_button, row, scroll_body,
    secondary_button, text_area, text_row, toggle_row,
};
use super::{FOOTER_HEIGHT, cancel_form, paint_clock, trigger};
use crate::protocol::{
    AGENT_ORDER, AgentType, ClaudePermissionMode, EffortLevel, NativeBillingMode,
};
use crate::schedules::ScheduleLeave;
use crate::schedules::{
    ActionKind, FormPage, MAX_ORCH_MAX_ISSUES, MAX_SHELL_TIMEOUT_MS, MIN_SHELL_TIMEOUT_MS,
    ScheduleForm, ScheduleMissedPolicy, ScheduleNav, TriggerKind,
    UNATTENDED_AUTO_PERMISSION_WARNING, agent_supports_effort, default_day_night_windows,
    format_duration_ms, format_timestamp, parse_datetime_local_to_iso,
    permission_mode_warns_unattended,
};
use crate::state::TillrApp;
use crate::ui::{draw_collapsible_header, ext_separator, settings_back_button, settings_nav_card};
use crate::{icons, theme};
use egui::{Align, ComboBox, Layout, RichText, ScrollArea, TextEdit, Ui};

fn folder_name(cwd: &str) -> &str {
    let cwd = cwd.trim();
    cwd.split(['/', '\\'])
        .rfind(|s| !s.is_empty())
        .unwrap_or("no folder")
}

fn windows_label(f: &ScheduleForm) -> Option<String> {
    let windows = &f.paced_windows;
    let preset = default_day_night_windows();
    if windows.is_empty() {
        return None;
    }
    if windows.len() == preset.len()
        && windows
            .iter()
            .zip(&preset)
            .all(|(w, p)| p.name.as_deref() == Some(w.name.as_str()))
    {
        return Some("Day/Night".to_string());
    }
    if let [only] = windows.as_slice()
        && !only.name.trim().is_empty()
    {
        return Some(only.name.trim().to_string());
    }
    let noun = if windows.len() == 1 {
        "window"
    } else {
        "windows"
    };
    Some(format!("{} {noun}", windows.len()))
}

pub(super) fn trigger_line(f: &ScheduleForm) -> String {
    match f.trigger_kind {
        TriggerKind::QuotaReady => {
            let mut line = format!("Quota reset · {}", f.quota_bucket);
            let pct = f.min_five_hour_pct.trim();
            if !pct.is_empty() {
                line.push_str(&format!(" · ≥{pct}%"));
            }
            line
        }
        TriggerKind::At => {
            let at = parse_datetime_local_to_iso(&f.at_input)
                .map_or_else(|| "no date".to_string(), |iso| format_timestamp(Some(&iso)));
            format!("One-shot · {at}")
        }
        TriggerKind::Interval => {
            let value = f.interval_value.trim();
            match value.parse::<u64>() {
                Ok(v) if v > 0 => {
                    let mins = match f.interval_unit {
                        crate::schedules::IntervalUnit::Minutes => v,
                        crate::schedules::IntervalUnit::Hours => v.saturating_mul(60),
                    };
                    format!(
                        "Recurring · Every {}",
                        format_duration_ms(mins.saturating_mul(60_000))
                    )
                }
                _ => "Recurring".to_string(),
            }
        }
        TriggerKind::Cron => format!("Recurring · Cron {}", f.cron_expression.trim()),
        TriggerKind::QuotaPaced => {
            let mut parts = vec!["Quota paced".to_string()];
            if f.action_kind != ActionKind::Orch {
                let n = f.paced_buckets.iter().filter(|b| b.enabled).count();
                let noun = if n == 1 { "bucket" } else { "buckets" };
                parts.push(format!("{n} {noun}"));
            }
            parts.extend(windows_label(f));
            parts.join(" · ")
        }
    }
}

pub(super) fn action_line(f: &ScheduleForm) -> String {
    match f.action_kind {
        ActionKind::Orch => format!(
            "Orch · {} · max {}",
            folder_name(&f.cwd),
            f.max_issues.trim()
        ),
        ActionKind::NewSession => {
            let mut line = format!("New session · {}", folder_name(&f.cwd));
            if f.trigger_kind == TriggerKind::QuotaPaced && f.issue_worker_enabled {
                line.push_str(" · issue worker");
            }
            line
        }
        ActionKind::FollowUp => {
            let short: String = f.session_id.trim().chars().take(12).collect();
            let short = if short.is_empty() {
                "no session".to_string()
            } else {
                short
            };
            format!("Follow-up · {short}")
        }
        ActionKind::Shell => {
            let command = f.shell_command.trim();
            let command = if command.is_empty() {
                "no command"
            } else {
                command
            };
            format!("Shell · {}", command.lines().next().unwrap_or(command))
        }
    }
}

fn permission_label(mode: ClaudePermissionMode) -> &'static str {
    match mode {
        ClaudePermissionMode::Auto => "Auto",
        ClaudePermissionMode::BypassPermissions => "Bypass",
        ClaudePermissionMode::Plan => "Plan",
    }
}

pub(super) fn options_line(f: &ScheduleForm) -> String {
    let run_now = f.missed_policy == ScheduleMissedPolicy::RunNow;
    if f.action_kind != ActionKind::NewSession {
        return if run_now {
            "Run on startup".to_string()
        } else {
            "Skip missed".to_string()
        };
    }
    let mut parts = vec![permission_label(f.permission_mode)];
    if f.worktree {
        parts.push("worktree");
    }
    parts.push(if run_now {
        "run on startup"
    } else {
        "skip missed"
    });
    parts.join(" · ")
}

/// Collapsed section that must be expanded to reveal the field of an error.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Expand {
    Limits,
    Filters,
    Window(usize),
}

/// Page (and collapsed section) holding the field of a validation error. Errors that do not
/// name a field, such as daemon rejections, belong to the root page.
pub(super) fn route_error(error: &str) -> (FormPage, Option<Expand>) {
    let starts = |prefixes: &[&str]| prefixes.iter().any(|p| error.starts_with(p));
    if let Some(rest) = error.strip_prefix("Window ")
        && let Some(n) = rest.split(' ').next().and_then(|n| n.parse::<usize>().ok())
    {
        return (FormPage::Trigger, n.checked_sub(1).map(Expand::Window));
    }
    if starts(&[
        "Min duration",
        "Max duration",
        "Grace period",
        "Max concurrent global",
    ]) {
        (FormPage::Trigger, Some(Expand::Limits))
    } else if starts(&[
        "Enter a valid date/time",
        "Interval ",
        "Cron expression",
        "Quota bucket",
        "Minimum 5h quota",
        "Configure at least one quota bucket",
        "Enable at least one quota bucket",
        "Bucket ID",
        "Priority for",
        "Max concurrent",
    ]) {
        (FormPage::Trigger, None)
    } else if starts(&["Invalid excluded issue", "Excluded issue numbers"]) {
        (FormPage::Action, Some(Expand::Filters))
    } else if starts(&[
        "Working directory",
        "Prompt is required",
        "Session ID",
        "Shell command",
        "Timeout",
        "Repository",
        "Issue worker",
        "Max issues",
    ]) {
        (FormPage::Action, None)
    } else {
        (FormPage::Root, None)
    }
}

/// Moves the form to the field of an error that appeared since the last frame.
pub(super) fn route_new_error(app: &mut TillrApp) {
    let error = app.schedules.form_error.clone();
    if error == app.schedules.nav.routed_error {
        return;
    }
    if let Some(error) = &error {
        let (page, expand) = route_error(error);
        let nav = &mut app.schedules.nav;
        nav.page = page;
        match expand {
            Some(Expand::Limits) => nav.limits_open = true,
            Some(Expand::Filters) => nav.filters_open = true,
            Some(Expand::Window(idx)) => {
                nav.open_window = app.schedules.form.paced_windows.get(idx).map(|w| w.id);
            }
            None => {}
        }
    }
    app.schedules.nav.routed_error = error;
}

pub(super) fn draw_form_view(app: &mut TillrApp, ui: &mut Ui, job_id: Option<String>) {
    let is_edit = job_id.is_some();
    let busy = app.schedules.busy;
    let page = app.schedules.nav.page;
    let mut back = false;
    let mut cancel = false;
    let mut submit = false;
    let mut browse = false;

    // Quota pacing only supports some actions, whichever page is open.
    let f = &mut app.schedules.form;
    if f.trigger_kind == TriggerKind::QuotaPaced && !ActionKind::PACED.contains(&f.action_kind) {
        f.action_kind = ActionKind::NewSession;
    }

    // Embedded in the Settings tab, only the sub-pages need a header.
    let mut close = false;
    if !is_edit || page != FormPage::Root {
        ui.horizontal(|ui| {
            let title = match page {
                FormPage::Root => "← New schedule",
                FormPage::Trigger => "← Trigger",
                FormPage::Action => "← Action",
                FormPage::Options => "← Options",
            };
            back = settings_back_button(ui, "schedule_form_back", title, 16.0);
            if !is_edit {
                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                    if header_icon_button(ui, "Close (Esc)", icons::paint_close).clicked() {
                        close = true;
                    }
                });
            }
        });
        ui.add_space(4.0);
        ext_separator(ui);
    }

    let error = app
        .schedules
        .form_error
        .clone()
        .filter(|e| route_error(e).0 == page)
        .or_else(|| {
            (page == FormPage::Root)
                .then(|| app.schedules.error.clone())
                .flatten()
        });
    if let Some(err) = error {
        ui.add_space(8.0);
        notice_banner(ui, &err, theme::RED);
    } else if let Some(note) = app.schedules.notice.clone() {
        ui.add_space(8.0);
        notice_banner(ui, &note, theme::EMERALD);
    }
    if !is_edit
        && page == FormPage::Root
        && let Some(warn) = app.schedules.form_warning.clone()
    {
        ui.add_space(6.0);
        notice_banner(ui, &warn, theme::AMBER);
    }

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
    scroll_body(
        ui,
        ScrollArea::vertical()
            .id_salt(("schedule_form_scroll", page as u8))
            .max_height(scroll_h),
        |ui| {
            let f = &mut app.schedules.form;
            let nav = &mut app.schedules.nav;
            match page {
                FormPage::Root => draw_root_page(ui, f, nav),
                FormPage::Trigger => {
                    let error = app.schedules.form_error.as_deref();
                    trigger::draw_trigger_page(ui, f, nav, error);
                }
                FormPage::Action => {
                    draw_action_page(ui, f, nav, active_sid.as_ref(), &mut browse);
                }
                FormPage::Options => draw_options_page(ui, f),
            }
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
            if secondary_button(ui, "Cancel", theme::TEXT_MUTED, !busy).clicked() {
                cancel = true;
            }
        });
    });

    if browse {
        app.pick_schedule_repo();
    }
    if submit {
        // The same error submitted twice must move to its field again.
        app.schedules.nav.routed_error = None;
        app.submit_schedule_form();
        ui.ctx().request_repaint();
    } else if back && page != FormPage::Root {
        app.schedules.nav.page = FormPage::Root;
    } else if cancel {
        cancel_form(app);
    } else if back {
        app.show_schedule_list();
    } else if close {
        app.leave_schedules_page(ScheduleLeave::Close);
    }
}

fn draw_root_page(ui: &mut Ui, f: &mut ScheduleForm, nav: &mut ScheduleNav) {
    ui.add_space(8.0);
    text_row(
        ui,
        "Name",
        &mut f.name,
        "Optional for new schedules (derived from prompt/command)",
    );
    ui.add_space(6.0);
    for (page, label, paint, summary) in [
        (
            FormPage::Trigger,
            "Trigger",
            paint_clock as fn(&egui::Painter, egui::Rect, egui::Color32),
            trigger_line(f),
        ),
        (
            FormPage::Action,
            "Action",
            icons::paint_terminal,
            action_line(f),
        ),
        (
            FormPage::Options,
            "Options",
            icons::paint_settings,
            options_line(f),
        ),
    ] {
        if settings_nav_card(ui, paint, theme::TEXT_BODY, label, Some(&summary)).clicked() {
            nav.page = page;
        }
        ui.add_space(8.0);
    }
}

fn draw_action_page(
    ui: &mut Ui,
    f: &mut ScheduleForm,
    nav: &mut ScheduleNav,
    active_sid: Option<&(String, String)>,
    browse: &mut bool,
) {
    let is_paced = f.trigger_kind == TriggerKind::QuotaPaced;
    let kinds: &[ActionKind] = if is_paced {
        &ActionKind::PACED
    } else {
        &ActionKind::ALL
    };
    group(ui, "Action type", true);
    let mut kind = f.action_kind;
    combo(
        ui,
        ComboBox::from_id_salt("schedule_action_kind")
            .selected_text(kind.label())
            .width(200.0),
        |ui| {
            for &option in kinds {
                ui.selectable_value(&mut kind, option, option.label());
            }
        },
    );
    f.action_kind = kind;

    match f.action_kind {
        ActionKind::NewSession => draw_session_fields(ui, f, nav, is_paced),
        ActionKind::FollowUp => {
            group(ui, "Follow-up", false);
            text_row(
                ui,
                "Target session ID",
                &mut f.session_id,
                "Live session ID required (saved conversation IDs will fail)",
            );
            if let Some((sid, label)) = active_sid
                && secondary_button(ui, "Use live session", theme::TEXT_BODY, true)
                    .on_hover_text(label)
                    .clicked()
            {
                f.session_id = sid.clone();
            }
            ui.label(
                RichText::new(
                    "Paste an active daemon session ID (saved chat history IDs will fail).",
                )
                .size(10.5)
                .color(theme::TEXT_DIM),
            );
            ui.add_space(6.0);
            prompt_field(
                ui,
                "Follow-up prompt",
                &mut f.prompt,
                "Follow-up message to send...",
            );
        }
        ActionKind::Shell => {
            group(ui, "Shell", false);
            text_row(ui, "Working directory", &mut f.cwd, "");
            super::widgets::form_label(ui, "Command");
            ui.add(theme::Area(
                text_area(TextEdit::multiline(&mut f.shell_command))
                    .font(egui::TextStyle::Monospace)
                    .desired_rows(3)
                    .desired_width(f32::INFINITY)
                    .hint_text(muted_hint("cargo test --locked")),
            ));
            ui.add_space(6.0);
            let label = match f.shell_timeout_ms.trim().parse::<u64>() {
                Ok(ms) => format!("Timeout (ms, optional, {}s)", ms / 1000),
                Err(_) => "Timeout (ms, optional)".to_string(),
            };
            row(ui, &label, |ui| {
                ui.add(theme::Field(
                    super::widgets::field(TextEdit::singleline(&mut f.shell_timeout_ms))
                        .desired_width(110.0),
                ));
            });
            ui.label(
                RichText::new(format!(
                    "Between {MIN_SHELL_TIMEOUT_MS} and {MAX_SHELL_TIMEOUT_MS} ms."
                ))
                .size(10.5)
                .color(theme::TEXT_DIM),
            );
        }
        ActionKind::Orch => {
            group(ui, "Orch", false);
            super::widgets::form_label(ui, "Repository");
            ui.horizontal(|ui| {
                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                    if secondary_button(ui, "Browse", theme::TEXT_BODY, true).clicked() {
                        *browse = true;
                    }
                    ui.add(theme::Field(
                        super::widgets::field(TextEdit::singleline(&mut f.cwd))
                            .desired_width(f32::INFINITY),
                    ));
                });
            });
            ui.add_space(4.0);
            row(
                ui,
                &format!("Max issues (1–{MAX_ORCH_MAX_ISSUES})"),
                |ui| {
                    ui.add(theme::Field(
                        super::widgets::field(TextEdit::singleline(&mut f.max_issues))
                            .desired_width(52.0),
                    ));
                },
            );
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
}

fn prompt_field(ui: &mut Ui, label: &str, value: &mut String, hint: &str) {
    super::widgets::form_label(ui, label);
    ui.add(theme::Area(
        text_area(TextEdit::multiline(value))
            .desired_rows(4)
            .desired_width(f32::INFINITY)
            .hint_text(muted_hint(hint)),
    ));
}

fn draw_session_fields(ui: &mut Ui, f: &mut ScheduleForm, nav: &mut ScheduleNav, is_paced: bool) {
    group(ui, "Session", false);
    text_row(ui, "Project folder", &mut f.cwd, "");
    if is_paced {
        ui.label(
            RichText::new("Agent is chosen dynamically by the quota planner")
                .size(11.0)
                .italics()
                .color(theme::TEXT_DIM),
        );
        ui.add_space(4.0);
    } else {
        row(ui, "Agent", |ui| {
            let mut selected = f.agent;
            combo(
                ui,
                ComboBox::from_id_salt("schedule_agent").selected_text(f.agent.label()),
                |ui| {
                    for a in AGENT_ORDER {
                        ui.selectable_value(&mut selected, a, a.label());
                    }
                },
            );
            if selected != f.agent {
                f.set_agent(selected);
            }
        });
        row(ui, "Model (optional)", |ui| {
            ui.add(theme::Field(
                super::widgets::field(TextEdit::singleline(&mut f.model)).desired_width(200.0),
            ));
        });
        if agent_supports_effort(f.agent) {
            row(ui, "Effort (optional)", |ui| {
                let label = f.effort.map_or("Default", |e| e.label());
                combo(
                    ui,
                    ComboBox::from_id_salt("schedule_effort").selected_text(label),
                    |ui| {
                        ui.selectable_value(&mut f.effort, None, "Default");
                        for lv in [
                            EffortLevel::Low,
                            EffortLevel::Medium,
                            EffortLevel::High,
                            EffortLevel::Xhigh,
                            EffortLevel::Max,
                        ] {
                            ui.selectable_value(&mut f.effort, Some(lv), lv.label());
                        }
                    },
                );
            });
        }
    }

    let worker = is_paced && f.issue_worker_enabled;
    prompt_field(
        ui,
        if worker {
            "Extra instructions (optional)"
        } else {
            "Prompt"
        },
        &mut f.prompt,
        if worker {
            "Optional extra guidance appended to the picked GitHub issue..."
        } else {
            "Check open pull requests and summarize failing checks..."
        },
    );

    if is_paced {
        draw_issue_worker(ui, f, nav);
    }
}

fn draw_issue_worker(ui: &mut Ui, f: &mut ScheduleForm, nav: &mut ScheduleNav) {
    group(ui, "Issue worker", false);
    toggle_row(
        ui,
        "Enable GitHub Issue Worker",
        &mut f.issue_worker_enabled,
    );
    if !f.issue_worker_enabled {
        return;
    }
    text_row(
        ui,
        "Repo (optional, owner/name)",
        &mut f.issue_worker_repo,
        "owner/name",
    );
    row(ui, "Order", |ui| {
        let label = if f.issue_worker_order == "newest" {
            "Newest"
        } else {
            "Oldest"
        };
        combo(
            ui,
            ComboBox::from_id_salt("schedule_issue_worker_order")
                .selected_text(label)
                .width(90.0),
            |ui| {
                ui.selectable_value(&mut f.issue_worker_order, "oldest".to_string(), "Oldest");
                ui.selectable_value(&mut f.issue_worker_order, "newest".to_string(), "Newest");
            },
        );
    });
    toggle_row(ui, "Issues", &mut f.issue_worker_issues);
    toggle_row(
        ui,
        "Dependabot pull requests",
        &mut f.issue_worker_pr_dependabot,
    );
    toggle_row(ui, "My pull requests", &mut f.issue_worker_pr_own);
    toggle_row(ui, "Others' pull requests", &mut f.issue_worker_pr_others);
    if f.issue_worker_pr_dependabot || f.issue_worker_pr_own {
        toggle_row(
            ui,
            "Merge when checks pass",
            &mut f.issue_worker_pr_auto_merge,
        );
        ui.label(
            RichText::new("Never applies to others' pull requests.")
                .size(11.0)
                .color(theme::TEXT_DIM),
        );
    }
    toggle_row(
        ui,
        "Skip issues with open PR",
        &mut f.issue_worker_skip_with_open_pr,
    );
    ui.add_space(6.0);
    let set = [
        &f.issue_worker_include_labels,
        &f.issue_worker_exclude_labels,
        &f.issue_worker_exclude_keywords,
        &f.issue_worker_exclude_numbers,
    ]
    .iter()
    .filter(|v| !v.trim().is_empty())
    .count();
    let title = if set == 0 {
        "Filters".to_string()
    } else {
        format!("Filters ({set} set)")
    };
    if draw_collapsible_header(ui, &title, nav.filters_open) {
        nav.filters_open = !nav.filters_open;
    }
    if nav.filters_open {
        ui.add_space(4.0);
        for (label, value, hint) in [
            (
                "Include labels",
                &mut f.issue_worker_include_labels,
                "bug, ready",
            ),
            (
                "Exclude labels",
                &mut f.issue_worker_exclude_labels,
                "blocked, wip",
            ),
            (
                "Exclude keywords",
                &mut f.issue_worker_exclude_keywords,
                "epic, tracking",
            ),
            (
                "Exclude issue #",
                &mut f.issue_worker_exclude_numbers,
                "12, 45",
            ),
        ] {
            text_row(ui, label, value, hint);
        }
    }
}

pub(super) const EXTERNAL_APPROVAL_LABEL: &str =
    "Ask before touching others' GitHub issues and PRs";
pub(super) const EXTERNAL_APPROVAL_HINT: &str =
    "Claude and native agents are also blocked at run time; other agents only get instructions.";
pub(super) const ORCH_EXTERNAL_APPROVAL_NOTE: &str =
    "Not supported by orch schedules: it can work on issues opened by anyone.";

fn external_approval_toggle(ui: &mut Ui, f: &mut ScheduleForm) {
    toggle_row(
        ui,
        EXTERNAL_APPROVAL_LABEL,
        &mut f.require_approval_for_external_github,
    );
    ui.label(
        RichText::new(EXTERNAL_APPROVAL_HINT)
            .size(11.0)
            .color(theme::TEXT_DIM),
    );
}

fn draw_options_page(ui: &mut Ui, f: &mut ScheduleForm) {
    group(ui, "Schedule", true);
    row(ui, "Missed-run policy", |ui| {
        combo(
            ui,
            ComboBox::from_id_salt("schedule_missed_policy").selected_text(f.missed_policy.label()),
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
    match f.action_kind {
        ActionKind::NewSession => {}
        ActionKind::FollowUp => {
            group(ui, "Session", false);
            external_approval_toggle(ui, f);
            return;
        }
        ActionKind::Orch => {
            ui.add_space(4.0);
            ui.label(
                RichText::new(ORCH_EXTERNAL_APPROVAL_NOTE)
                    .size(11.0)
                    .color(theme::TEXT_DIM),
            );
            return;
        }
        ActionKind::Shell => return,
    }

    group(ui, "Session", false);
    row(ui, "Permission mode", |ui| {
        let label = match f.permission_mode {
            ClaudePermissionMode::Auto => "Auto (default)",
            ClaudePermissionMode::BypassPermissions => "Bypass permissions",
            ClaudePermissionMode::Plan => "Plan (read-only)",
        };
        combo(
            ui,
            ComboBox::from_id_salt("schedule_permission_mode").selected_text(label),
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
        notice_banner(ui, UNATTENDED_AUTO_PERMISSION_WARNING, theme::AMBER);
        ui.add_space(4.0);
    }
    toggle_row(ui, "Use isolated git worktree", &mut f.worktree);
    external_approval_toggle(ui, f);
    toggle_row(ui, "Safe mode", &mut f.safe_mode);
    toggle_row(ui, "Browser tools", &mut f.browser_tools);
    toggle_row(ui, "Disable skills", &mut f.disable_skills);
    if f.trigger_kind != TriggerKind::QuotaPaced && f.agent == AgentType::Native {
        row(ui, "Billing", |ui| {
            let label = match f.billing_mode {
                None => "Default",
                Some(NativeBillingMode::ApiKey) => "API key",
                Some(NativeBillingMode::Local) => "Local",
            };
            combo(
                ui,
                ComboBox::from_id_salt("schedule_billing_mode").selected_text(label),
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
        });
    }
}
