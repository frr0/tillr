//! Create/edit form: one scrolling page with five numbered sections and a fixed footer.

use super::widgets::{
    check_box, combo, field, form_label, group, header_icon_button, muted_hint, notice_banner,
    primary_button, row, scroll_body, secondary_button, section_toggle, text_area, text_row,
    toggle_row,
};
use super::{cancel_form, trigger};
use crate::protocol::{
    AGENT_ORDER, AgentType, ClaudePermissionMode, EffortLevel, NativeBillingMode, ProjectInfo,
};
use crate::schedules::{
    ActionKind, DEFAULT_PACED_GRACE_PERIOD_MIN, DEFAULT_PACED_MAX_CONCURRENT_GLOBAL,
    DEFAULT_PACED_MAX_DURATION_MIN, DEFAULT_PACED_MIN_DURATION_MIN, MAX_ORCH_MAX_ISSUES,
    MAX_SHELL_TIMEOUT_MS, MIN_SHELL_TIMEOUT_MS, RepoLookup, RepoStatus, ScheduleForm,
    ScheduleLeave, ScheduleMissedPolicy, ScheduleNav, TriggerKind,
    UNATTENDED_AUTO_PERMISSION_WARNING, WorkChoice, agent_supports_effort,
    permission_mode_warns_unattended,
};
use crate::state::TillrApp;
use crate::ui::{ext_separator, settings_back_button};
use crate::{icons, theme};
use egui::{Align, ComboBox, Layout, RichText, ScrollArea, TextEdit, Ui};

/// Field of the form that a validation error belongs to.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Field {
    /// Errors that do not name a field, such as daemon rejections; shown in the footer.
    General,
    Name,
    Folder,
    Session,
    Sources,
    Prompt,
    Command,
    Timeout,
    MaxIssues,
    Filters,
    At,
    Interval,
    Cron,
    QuotaBucket,
    MinPct,
    Models,
    Window(usize),
    Limits,
}

pub(super) fn route_error(error: &str) -> Field {
    let starts = |prefixes: &[&str]| prefixes.iter().any(|p| error.starts_with(p));
    if let Some(rest) = error.strip_prefix("Window ")
        && let Some(n) = rest.split(' ').next().and_then(|n| n.parse::<usize>().ok())
        && let Some(idx) = n.checked_sub(1)
    {
        return Field::Window(idx);
    }
    let routes: [(Field, &[&str]); 17] = [
        (Field::Name, &["Schedule name"]),
        (
            Field::Limits,
            &[
                "Min duration",
                "Max duration",
                "Grace period",
                "Max concurrent global",
            ],
        ),
        (Field::At, &["Enter a valid date/time"]),
        (Field::Interval, &["Interval "]),
        (Field::Cron, &["Cron expression"]),
        (Field::QuotaBucket, &["Quota bucket"]),
        (Field::MinPct, &["Minimum 5h quota"]),
        (
            Field::Models,
            &[
                "Configure at least one quota bucket",
                "Enable at least one quota bucket",
                "Bucket ID",
                "Priority for",
                "Max concurrent",
            ],
        ),
        (
            Field::Filters,
            &["Invalid excluded issue", "Excluded issue numbers"],
        ),
        (
            Field::Folder,
            &[
                "Working directory",
                "Repository is required",
                "Directory does not exist",
                "Not a directory",
                "cwd ",
                "Folder \"",
            ],
        ),
        (Field::Prompt, &["Prompt is required"]),
        (Field::Session, &["Session ID"]),
        (Field::Command, &["Shell command"]),
        (Field::Timeout, &["Timeout"]),
        (Field::Sources, &["Issue worker"]),
        (Field::MaxIssues, &["Max issues"]),
        (Field::General, &[""]),
    ];
    routes
        .into_iter()
        .find(|(_, prefixes)| starts(prefixes))
        .map_or(Field::General, |(field, _)| field)
}

/// Opens the section that hides the field of an error that appeared since the last frame.
pub(super) fn route_new_error(app: &mut TillrApp) {
    let error = app.schedules.form_error.clone();
    if error == app.schedules.nav.routed_error {
        return;
    }
    if let Some(error) = &error {
        let nav = &mut app.schedules.nav;
        match route_error(error) {
            Field::Limits => nav.advanced_open = true,
            Field::Filters => nav.filters_open = true,
            Field::Window(idx) => {
                nav.windows_open = true;
                nav.open_window = app.schedules.form.paced_windows.get(idx).map(|w| w.id);
            }
            _ => {}
        }
        nav.scroll_to_error = route_error(error) != Field::General;
    }
    app.schedules.nav.routed_error = error;
}

/// The current validation error, drawn once next to its field.
#[derive(Default)]
pub(super) struct FieldError {
    at: Option<Field>,
    pub(super) message: String,
    scroll: bool,
    shown: bool,
}

impl FieldError {
    pub(super) fn show(&mut self, ui: &mut Ui, at: Field) {
        if self.at != Some(at) {
            return;
        }
        self.shown = true;
        ui.add_space(4.0);
        let resp = ui
            .scope(|ui| notice_banner(ui, &self.message, theme::RED))
            .response;
        if std::mem::take(&mut self.scroll) {
            resp.scroll_to_me(Some(Align::Center));
        }
        ui.add_space(4.0);
    }
}

fn permission_label(mode: ClaudePermissionMode) -> &'static str {
    match mode {
        ClaudePermissionMode::Auto => "Auto (default)",
        ClaudePermissionMode::BypassPermissions => "Bypass permissions",
        ClaudePermissionMode::Plan => "Plan (read-only)",
    }
}

/// Non-default values hidden by the collapsed issue filters.
pub(super) fn filters_summary(f: &ScheduleForm) -> String {
    let mut parts = Vec::new();
    for (label, value) in [
        ("labels", &f.issue_worker_include_labels),
        ("not labelled", &f.issue_worker_exclude_labels),
        ("not matching", &f.issue_worker_exclude_keywords),
        ("not issues", &f.issue_worker_exclude_numbers),
    ] {
        if !value.trim().is_empty() {
            parts.push(format!("{label} {}", value.trim()));
        }
    }
    if f.issue_worker_order == "newest" {
        parts.push("newest first".to_string());
    }
    parts.join(" · ")
}

/// Non-default values hidden by the collapsed Advanced section.
pub(super) fn advanced_summary(f: &ScheduleForm) -> String {
    let mut parts: Vec<String> = Vec::new();
    let paced = f.trigger_kind == TriggerKind::QuotaPaced;
    if f.missed_policy != f.trigger_kind.default_missed_policy() {
        parts.push(match f.missed_policy {
            ScheduleMissedPolicy::RunNow => "run on startup".into(),
            ScheduleMissedPolicy::Skip => "skip missed".into(),
        });
    }
    if f.action_kind == ActionKind::NewSession {
        for (on, label) in [
            (f.worktree, "worktree"),
            (f.browser_tools, "browser tools"),
            (f.safe_mode, "safe mode"),
            (f.disable_skills, "skills off"),
        ] {
            if on {
                parts.push(label.into());
            }
        }
        if !paced && f.agent == AgentType::Native {
            match f.billing_mode {
                Some(NativeBillingMode::ApiKey) => parts.push("API key billing".into()),
                Some(NativeBillingMode::Local) => parts.push("local billing".into()),
                None => {}
            }
        }
    }
    if paced {
        for (label, unit, value, default) in [
            (
                "min ",
                "m",
                &f.paced_min_duration_min,
                DEFAULT_PACED_MIN_DURATION_MIN,
            ),
            (
                "max ",
                "m",
                &f.paced_max_duration_min,
                DEFAULT_PACED_MAX_DURATION_MIN,
            ),
            (
                "grace ",
                "m",
                &f.paced_grace_period_min,
                DEFAULT_PACED_GRACE_PERIOD_MIN,
            ),
            (
                "",
                " at once",
                &f.paced_max_concurrent_global,
                DEFAULT_PACED_MAX_CONCURRENT_GLOBAL,
            ),
        ] {
            let value = value.trim();
            if !value.is_empty() && value != default {
                parts.push(format!("{label}{value}{unit}"));
            }
        }
    }
    parts.join(" · ")
}

pub(super) fn draw_form_view(app: &mut TillrApp, ui: &mut Ui, job_id: Option<String>) {
    let is_edit = job_id.is_some();
    let busy = app.schedules.busy;
    let mut back = false;
    let mut cancel = false;
    let mut submit = false;
    let mut close = false;
    let mut browse = false;
    let mut retry = false;

    // Quota pacing only supports some actions.
    let f = &mut app.schedules.form;
    if f.trigger_kind == TriggerKind::QuotaPaced {
        if !ActionKind::PACED.contains(&f.action_kind) {
            f.action_kind = ActionKind::NewSession;
        }
    } else {
        app.schedules.nav.unpaced_trigger = Some(f.trigger_kind);
    }
    if app.schedules.form.work() == WorkChoice::Issues {
        app.poll_schedule_repos(ui.input(|i| i.time));
        if matches!(app.schedules.repos.status, RepoStatus::Debouncing(_)) {
            ui.ctx()
                .request_repaint_after(std::time::Duration::from_millis(100));
        }
    }
    let mismatch = app
        .schedules
        .form
        .repo_mismatch(&app.schedules.repos)
        .is_some();

    // Embedded in the Settings tab, only a new schedule needs a header.
    if !is_edit {
        ui.horizontal(|ui| {
            back = settings_back_button(ui, "schedule_form_back", "← New schedule", 16.0);
            ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                if header_icon_button(ui, "Close (Esc)", icons::paint_close).clicked() {
                    close = true;
                }
            });
        });
        ui.add_space(4.0);
        ext_separator(ui);
    }

    let mut error = FieldError::default();
    if let Some(message) = app.schedules.form_error.clone() {
        error = FieldError {
            at: Some(route_error(&message)),
            message,
            scroll: app.schedules.nav.scroll_to_error,
            shown: false,
        };
    }

    egui::TopBottomPanel::bottom("schedule_form_footer")
        .frame(egui::Frame::NONE)
        .show_inside(ui, |ui| {
            ui.add_space(8.0);
            let unshown = app.schedules.nav.unshown_error.as_ref() == Some(&error.message);
            let general = if error.at == Some(Field::General) || unshown {
                Some(error.message.clone())
            } else {
                app.schedules.error.clone()
            };
            if let Some(err) = general {
                notice_banner(ui, &err, theme::RED);
            } else if let Some(note) = app.schedules.notice.clone() {
                notice_banner(ui, &note, theme::EMERALD);
            }
            if mismatch {
                ui.label(
                    RichText::new("Cannot save: the repository does not match the folder.")
                        .size(11.5)
                        .color(theme::RED),
                );
            }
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
                    if primary_button(ui, label, !busy && !mismatch).clicked() {
                        submit = true;
                    }
                    if secondary_button(ui, "Cancel", theme::TEXT_MUTED, !busy).clicked() {
                        cancel = true;
                    }
                });
            });
        });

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
    egui::CentralPanel::default()
        .frame(egui::Frame::NONE)
        .show_inside(ui, |ui| {
            scroll_body(
                ui,
                ScrollArea::vertical().id_salt(("schedule_form_scroll", &job_id)),
                |ui| {
                    if !is_edit && let Some(warn) = app.schedules.form_warning.clone() {
                        ui.add_space(6.0);
                        notice_banner(ui, &warn, theme::AMBER);
                    }
                    let f = &mut app.schedules.form;
                    let nav = &mut app.schedules.nav;
                    ui.add_space(8.0);
                    text_row(
                        ui,
                        "Name",
                        &mut f.name,
                        "Optional for new schedules (derived from prompt/command)",
                    );
                    error.show(ui, Field::Name);
                    draw_project(
                        ui,
                        f,
                        &app.schedules.repos,
                        &app.projects,
                        &mut error,
                        &mut browse,
                        &mut retry,
                    );
                    draw_work(ui, f, nav, active_sid.as_ref(), &mut error);
                    trigger::draw_when(ui, f, nav, &mut error);
                    draw_safety(ui, f);
                    draw_advanced(ui, f, nav, &mut error);
                },
            );
        });
    app.schedules.nav.scroll_to_error = false;
    let unshown =
        (!error.shown && error.at.is_some_and(|at| at != Field::General)).then_some(error.message);
    if app.schedules.nav.unshown_error != unshown {
        app.schedules.nav.unshown_error = unshown;
        ui.ctx().request_repaint();
    }
    if retry {
        app.schedules.repos.reset();
        ui.ctx().request_repaint();
    }

    if browse {
        app.pick_schedule_repo();
    }
    if submit {
        // The same error submitted twice must move to its field again.
        app.schedules.nav.routed_error = None;
        app.submit_schedule_form();
        ui.ctx().request_repaint();
    } else if cancel {
        cancel_form(app);
    } else if back {
        app.show_schedule_list();
    } else if close {
        app.leave_schedules_page(ScheduleLeave::Close);
    }
}

fn hint(ui: &mut Ui, text: &str) {
    ui.label(RichText::new(text).size(11.0).color(theme::TEXT_DIM));
}

fn draw_project(
    ui: &mut Ui,
    f: &mut ScheduleForm,
    lookup: &RepoLookup,
    projects: &[ProjectInfo],
    error: &mut FieldError,
    browse: &mut bool,
    retry: &mut bool,
) {
    group(ui, "1 Project", false);
    if f.work() == WorkChoice::FollowUp {
        hint(ui, "A follow-up runs in the folder of its session.");
        return;
    }
    // One control: pick a known project, or edit the path below.
    form_label(ui, "Folder");
    if !projects.is_empty() {
        let selected = projects
            .iter()
            .find(|p| p.path == f.cwd.trim())
            .map_or("Other folder", |p| p.name.as_str());
        combo(
            ui,
            ComboBox::from_id_salt(("schedule_project", projects.len()))
                .selected_text(selected)
                .width(200.0)
                .truncate(),
            |ui| {
                for p in projects {
                    if ui
                        .selectable_label(p.path == f.cwd.trim(), &p.name)
                        .on_hover_text(&p.path)
                        .clicked()
                    {
                        f.cwd = p.path.clone();
                    }
                }
            },
        );
    }
    ui.horizontal(|ui| {
        ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
            if secondary_button(ui, "Browse", theme::TEXT_BODY, true).clicked() {
                *browse = true;
            }
            ui.add(theme::Field(
                field(TextEdit::singleline(&mut f.cwd)).desired_width(f32::INFINITY),
            ));
        });
    });
    error.show(ui, Field::Folder);
    if f.work() == WorkChoice::Issues {
        ui.add_space(4.0);
        draw_repo(ui, f, lookup, retry);
    }
}

fn repo_text(ui: &mut Ui, text: &str) {
    row(ui, "Repository", |ui| {
        ui.add(egui::Label::new(RichText::new(text).size(12.0).color(theme::TEXT_BODY)).truncate());
    });
}

fn repo_field(ui: &mut Ui, f: &mut ScheduleForm) {
    text_row(
        ui,
        "Repository (optional, owner/name)",
        &mut f.issue_worker_repo,
        "owner/name",
    );
}

/// The repository the issue worker reads, derived from the folder when the daemon can tell.
fn draw_repo(ui: &mut Ui, f: &mut ScheduleForm, lookup: &RepoLookup, retry: &mut bool) {
    let saved = f.issue_worker_repo.trim().to_string();
    let repos = match &lookup.status {
        RepoStatus::Known(repos) if !repos.is_empty() => repos,
        RepoStatus::Known(_) => {
            hint(ui, "No GitHub remote found in this folder.");
            return repo_field(ui, f);
        }
        RepoStatus::Failed => {
            hint(ui, "Could not look up the repository of this folder.");
            form_label(ui, "Repository (optional, owner/name)");
            ui.horizontal(|ui| {
                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                    *retry = secondary_button(ui, "Retry", theme::TEXT_BODY, true).clicked();
                    ui.add(theme::Field(
                        field(TextEdit::singleline(&mut f.issue_worker_repo))
                            .hint_text(muted_hint("owner/name"))
                            .desired_width(f32::INFINITY),
                    ));
                });
            });
            return;
        }
        RepoStatus::Idle | RepoStatus::Unsupported => return repo_field(ui, f),
        RepoStatus::Debouncing(_) | RepoStatus::Loading => {
            if !saved.is_empty() {
                repo_text(ui, &saved);
            }
            hint(ui, "Checking the repository of this folder…");
            return;
        }
    };
    if let [only] = repos.as_slice() {
        if saved.is_empty() {
            repo_text(ui, &format!("{only} · from the folder"));
        } else {
            repo_text(ui, &saved);
        }
    } else {
        row(ui, "Repository", |ui| {
            let selected = if saved.is_empty() {
                "Chosen by gh"
            } else {
                &saved
            };
            combo(
                ui,
                ComboBox::from_id_salt(("schedule_repo", repos.len()))
                    .selected_text(selected)
                    .width(200.0)
                    .truncate(),
                |ui| {
                    if ui
                        .selectable_label(saved.is_empty(), "Chosen by gh")
                        .clicked()
                    {
                        f.issue_worker_repo.clear();
                    }
                    for repo in repos {
                        if ui
                            .selectable_label(repo.eq_ignore_ascii_case(&saved), repo)
                            .clicked()
                        {
                            f.issue_worker_repo = repo.clone();
                        }
                    }
                },
            );
        });
    }
    if let Some(message) = f.repo_mismatch(lookup) {
        notice_banner(ui, &message, theme::RED);
        ui.add_space(4.0);
        ui.horizontal_wrapped(|ui| {
            for repo in repos {
                if secondary_button(ui, &format!("Use {repo}"), theme::TEXT_BODY, true).clicked() {
                    f.issue_worker_repo = repo.clone();
                }
            }
        });
    }
}

fn draw_work(
    ui: &mut Ui,
    f: &mut ScheduleForm,
    nav: &mut ScheduleNav,
    active_sid: Option<&(String, String)>,
    error: &mut FieldError,
) {
    group(ui, "2 Work", false);
    let current = f.work();
    ui.horizontal_wrapped(|ui| {
        for work in WorkChoice::ALL {
            if ui.radio(current == work, work.label()).clicked() && current != work {
                f.set_work(work, nav.unpaced_trigger.unwrap_or(TriggerKind::At));
            }
        }
    });
    ui.add_space(4.0);
    match f.work() {
        WorkChoice::Issues => {
            draw_sources(ui, f);
            error.show(ui, Field::Sources);
            ui.add_space(4.0);
            prompt_field(
                ui,
                "Extra instructions (optional)",
                &mut f.prompt,
                "Optional extra guidance appended to the picked GitHub issue...",
            );
            error.show(ui, Field::Prompt);
            draw_filters(ui, f, nav, error);
        }
        WorkChoice::Prompt => {
            draw_agent(ui, f);
            prompt_field(
                ui,
                "Prompt",
                &mut f.prompt,
                "Check open pull requests and summarize failing checks...",
            );
            error.show(ui, Field::Prompt);
        }
        WorkChoice::FollowUp => {
            text_row(
                ui,
                "Target session ID",
                &mut f.session_id,
                "Live session ID required (saved conversation IDs will fail)",
            );
            error.show(ui, Field::Session);
            if let Some((sid, label)) = active_sid
                && secondary_button(ui, "Use live session", theme::TEXT_BODY, true)
                    .on_hover_text(label)
                    .clicked()
            {
                f.session_id = sid.clone();
            }
            hint(
                ui,
                "Paste an active daemon session ID (saved chat history IDs will fail).",
            );
            ui.add_space(6.0);
            prompt_field(
                ui,
                "Follow-up prompt",
                &mut f.prompt,
                "Follow-up message to send...",
            );
            error.show(ui, Field::Prompt);
        }
        WorkChoice::Shell => draw_shell(ui, f, error),
        WorkChoice::Orch => {
            row(
                ui,
                &format!("Max issues (1–{MAX_ORCH_MAX_ISSUES})"),
                |ui| {
                    ui.add(theme::Field(
                        field(TextEdit::singleline(&mut f.max_issues)).desired_width(52.0),
                    ));
                },
            );
            error.show(ui, Field::MaxIssues);
            let max = f.max_issues.trim();
            hint(
                ui,
                &format!(
                    "Runs `orch run --max {}` using .agents/orchestrator.toml from origin's default branch.",
                    if max.is_empty() { "N" } else { max }
                ),
            );
        }
    }
}

fn draw_shell(ui: &mut Ui, f: &mut ScheduleForm, error: &mut FieldError) {
    form_label(ui, "Command");
    ui.add(theme::Area(
        text_area(TextEdit::multiline(&mut f.shell_command))
            .font(egui::TextStyle::Monospace)
            .desired_rows(3)
            .desired_width(f32::INFINITY)
            .hint_text(muted_hint("cargo test --locked")),
    ));
    error.show(ui, Field::Command);
    ui.add_space(6.0);
    let label = match f.shell_timeout_ms.trim().parse::<u64>() {
        Ok(ms) => format!("Timeout (ms, optional, {}s)", ms / 1000),
        Err(_) => "Timeout (ms, optional)".to_string(),
    };
    row(ui, &label, |ui| {
        ui.add(theme::Field(
            field(TextEdit::singleline(&mut f.shell_timeout_ms)).desired_width(110.0),
        ));
    });
    error.show(ui, Field::Timeout);
    hint(
        ui,
        &format!("Between {MIN_SHELL_TIMEOUT_MS} and {MAX_SHELL_TIMEOUT_MS} ms."),
    );
}

fn prompt_field(ui: &mut Ui, label: &str, value: &mut String, hint: &str) {
    form_label(ui, label);
    ui.add(theme::Area(
        text_area(TextEdit::multiline(value))
            .desired_rows(4)
            .desired_width(f32::INFINITY)
            .hint_text(muted_hint(hint)),
    ));
}

fn draw_agent(ui: &mut Ui, f: &mut ScheduleForm) {
    if f.trigger_kind == TriggerKind::QuotaPaced {
        hint(ui, "Agent is chosen dynamically by the quota planner");
        ui.add_space(4.0);
        return;
    }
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
            field(TextEdit::singleline(&mut f.model)).desired_width(200.0),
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

fn draw_sources(ui: &mut Ui, f: &mut ScheduleForm) {
    ui.horizontal_wrapped(|ui| {
        check_box(ui, &mut f.issue_worker_issues, "Issues");
        ui.add_space(8.0);
        form_label(ui, "Pull requests:");
        check_box(ui, &mut f.issue_worker_pr_dependabot, "Dependabot");
        check_box(ui, &mut f.issue_worker_pr_own, "Mine");
        check_box(ui, &mut f.issue_worker_pr_others, "Others'");
    });
    if f.issue_worker_pr_dependabot || f.issue_worker_pr_own {
        toggle_row(
            ui,
            "Merge when checks pass",
            &mut f.issue_worker_pr_auto_merge,
        );
        hint(ui, "Never applies to others' pull requests.");
    }
    toggle_row(
        ui,
        "Skip issues with open PR",
        &mut f.issue_worker_skip_with_open_pr,
    );
}

fn draw_filters(ui: &mut Ui, f: &mut ScheduleForm, nav: &mut ScheduleNav, error: &mut FieldError) {
    ui.add_space(6.0);
    if section_toggle(ui, "Filters", &filters_summary(f), nav.filters_open) {
        nav.filters_open = !nav.filters_open;
    }
    if !nav.filters_open {
        return;
    }
    ui.add_space(4.0);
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
    error.show(ui, Field::Filters);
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
    hint(ui, EXTERNAL_APPROVAL_HINT);
}

fn draw_safety(ui: &mut Ui, f: &mut ScheduleForm) {
    group(ui, "4 Safety", false);
    match f.action_kind {
        ActionKind::NewSession => {}
        ActionKind::FollowUp => return external_approval_toggle(ui, f),
        ActionKind::Orch => return hint(ui, ORCH_EXTERNAL_APPROVAL_NOTE),
        ActionKind::Shell => return hint(ui, "Shell commands run exactly as written."),
    }
    external_approval_toggle(ui, f);
    row(ui, "Permissions", |ui| {
        combo(
            ui,
            ComboBox::from_id_salt("schedule_permission_mode")
                .selected_text(permission_label(f.permission_mode)),
            |ui| {
                for mode in [
                    ClaudePermissionMode::Auto,
                    ClaudePermissionMode::BypassPermissions,
                    ClaudePermissionMode::Plan,
                ] {
                    ui.selectable_value(&mut f.permission_mode, mode, permission_label(mode));
                }
            },
        );
    });
    if permission_mode_warns_unattended(f.permission_mode) {
        ui.add_space(4.0);
        notice_banner(ui, UNATTENDED_AUTO_PERMISSION_WARNING, theme::AMBER);
    }
}

fn draw_advanced(ui: &mut Ui, f: &mut ScheduleForm, nav: &mut ScheduleNav, error: &mut FieldError) {
    ui.add_space(10.0);
    ext_separator(ui);
    ui.add_space(8.0);
    if section_toggle(ui, "5 Advanced", &advanced_summary(f), nav.advanced_open) {
        nav.advanced_open = !nav.advanced_open;
    }
    if !nav.advanced_open {
        return;
    }
    ui.add_space(4.0);
    let paced = f.trigger_kind == TriggerKind::QuotaPaced;
    if paced {
        for (label, value) in [
            ("Min duration (min)", &mut f.paced_min_duration_min),
            ("Max duration (min)", &mut f.paced_max_duration_min),
            ("Grace period (min)", &mut f.paced_grace_period_min),
            ("Max concurrent", &mut f.paced_max_concurrent_global),
        ] {
            row(ui, label, |ui| {
                ui.add(theme::Field(
                    field(TextEdit::singleline(value)).desired_width(64.0),
                ));
            });
        }
        error.show(ui, Field::Limits);
    }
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
    if f.action_kind != ActionKind::NewSession {
        return;
    }
    toggle_row(ui, "Use isolated git worktree", &mut f.worktree);
    toggle_row(ui, "Browser tools", &mut f.browser_tools);
    toggle_row(ui, "Safe mode", &mut f.safe_mode);
    toggle_row(ui, "Disable skills", &mut f.disable_skills);
    if !paced && f.agent == AgentType::Native {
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
