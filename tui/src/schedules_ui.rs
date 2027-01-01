//! Ratatui modal renderer for `/schedules` (`List`, `Create`/`Edit`, `History`, `DeleteConfirm`).

use crate::schedules::{
    AT_PRESETS, FormField, HeldIssue, LIVE_SESSION_ONLY_HINT, RepoStatus, ScheduleAction,
    ScheduleForm, ScheduleJob, ScheduleJobStatus, ScheduleModalView, ScheduleRun,
    ScheduleRunStatus, ScheduleSkippedIssue, ScheduleTrigger, SchedulesModalState, SchedulesState,
    SchedulesTab, TriggerKind, WorkChoice, describe_run_usage, format_action_summary,
    format_next_check, format_run_range, format_schedule_subtitle, format_trigger_summary,
    is_agy_bucket, permission_mode_warning, quota_parts, split_decision_reason,
    visible_form_fields,
};
use crate::theme;
use chrono::Utc;
use ratatui::Frame;
use ratatui::layout::{Constraint, Direction, Layout, Rect};
use ratatui::style::{Color, Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{Block, Borders, Clear, Paragraph, Wrap};

const EXTERNAL_APPROVAL_LABEL: &str = "Ask before touching others' GitHub issues and PRs";
const EXTERNAL_APPROVAL_HINT: &str =
    "Claude and native agents are also blocked at run time; other agents only get instructions.";

/// Untrusted GitHub text without control or invisible characters.
fn plain_text(text: &str) -> String {
    text.chars()
        .filter(|&c| !crate::browse::is_hidden(c))
        .collect()
}

/// The "ask first" line and the pending approval of a schedule, for the detail view.
fn external_approval_lines(job: &ScheduleJob, busy: bool) -> Vec<Line<'static>> {
    let mut lines = Vec::new();
    let dim = Style::default().fg(theme::TEXT_DIM);
    let body = Style::default().fg(theme::TEXT_BODY);
    if matches!(
        job.action,
        ScheduleAction::NewSession {
            require_approval_for_external_github: Some(true),
            ..
        } | ScheduleAction::FollowUp {
            require_approval_for_external_github: Some(true),
            ..
        }
    ) {
        lines.push(Line::from(Span::styled(
            "Others' GitHub items: ask first",
            dim,
        )));
    }
    let Some(item) = &job.pending_external_approval else {
        return lines;
    };
    let noun = if item.kind == "pr" { "PR" } else { "Issue" };
    lines.push(Line::from(vec![
        Span::styled("● ", Style::default().fg(theme::AMBER)),
        Span::styled(
            "Approval needed",
            Style::default()
                .fg(theme::TEXT_PRIMARY)
                .add_modifier(Modifier::BOLD),
        ),
    ]));
    lines.push(Line::from(Span::styled(
        format!("{noun} #{}: {}", item.number, plain_text(&item.title)),
        Style::default().fg(theme::TEXT_PRIMARY),
    )));
    let author = item.author.as_deref().map(plain_text);
    lines.push(Line::from(Span::styled(
        match author.filter(|a| !a.is_empty()) {
            Some(author) => format!("Opened by @{author}"),
            None => "Unknown author".to_string(),
        },
        body,
    )));
    let url = plain_text(item.url.trim());
    let lower = url.to_ascii_lowercase();
    if lower.starts_with("http://") || lower.starts_with("https://") {
        lines.push(Line::from(Span::styled(
            url,
            Style::default().fg(theme::TEXT_ACCENT),
        )));
    }
    lines.push(Line::from(Span::styled(
        if busy {
            "Sending…"
        } else {
            "[y] Approve   [n] Reject"
        },
        body,
    )));
    lines
}

fn modal_rect(area: Rect, max_w: u16, max_h: u16) -> Rect {
    let w = area
        .width
        .saturating_sub(4)
        .min(max_w)
        .max(20.min(area.width));
    let h = area
        .height
        .saturating_sub(2)
        .min(max_h)
        .max(10.min(area.height));
    let x = area.x + (area.width.saturating_sub(w)) / 2;
    let y = area.y + (area.height.saturating_sub(h)) / 2;
    Rect::new(x, y, w, h)
}

fn status_color(status: ScheduleJobStatus) -> Color {
    match status {
        ScheduleJobStatus::Scheduled | ScheduleJobStatus::Completed => theme::EMERALD,
        ScheduleJobStatus::WaitingQuota | ScheduleJobStatus::Running => theme::AMBER,
        ScheduleJobStatus::Failed => theme::RED,
        ScheduleJobStatus::Paused | ScheduleJobStatus::Cancelled | ScheduleJobStatus::Unknown => {
            theme::TEXT_MUTED
        }
    }
}

fn run_status_color(status: ScheduleRunStatus) -> Color {
    match status {
        ScheduleRunStatus::Completed => theme::EMERALD,
        ScheduleRunStatus::Running => theme::AMBER,
        ScheduleRunStatus::Failed => theme::RED,
        ScheduleRunStatus::Cancelled | ScheduleRunStatus::Unknown => theme::TEXT_MUTED,
    }
}

pub fn draw(frame: &mut Frame, modal: &SchedulesModalState, state: &SchedulesState) -> Rect {
    let rect = modal_rect(frame.area(), 96, 30);
    frame.render_widget(Clear, rect);

    let title = match &modal.view {
        ScheduleModalView::List => " Schedules ",
        ScheduleModalView::Create => " Schedules · New ",
        ScheduleModalView::Edit { .. } => " Schedules · Edit ",
        ScheduleModalView::History { .. } => " Schedules · Run History ",
        ScheduleModalView::DeleteConfirm { .. } => " Schedules · Delete ",
    };

    let block = Block::default()
        .title(Span::styled(
            title,
            Style::default()
                .fg(theme::TEXT_ACCENT)
                .add_modifier(Modifier::BOLD),
        ))
        .borders(Borders::ALL)
        .border_style(Style::default().fg(theme::BORDER_STRONG))
        .style(Style::default().bg(theme::BG_POPUP).fg(theme::TEXT_BODY));
    let inner = block.inner(rect);
    frame.render_widget(block, rect);

    match &modal.view {
        ScheduleModalView::List => draw_list(frame, inner, modal, state),
        ScheduleModalView::Create => draw_form(frame, inner, modal, state, false),
        ScheduleModalView::Edit { .. } => draw_form(frame, inner, modal, state, true),
        ScheduleModalView::History {
            job_id,
            selected_run,
            output_scroll,
        } => draw_history(
            frame,
            inner,
            modal,
            state,
            job_id,
            *selected_run,
            *output_scroll,
        ),
        ScheduleModalView::DeleteConfirm { job_name, .. } => {
            draw_delete_confirm(frame, inner, job_name, state.op_busy)
        }
    }

    rect
}

fn draw_status_footer(frame: &mut Frame, area: Rect, modal: &SchedulesModalState, hints: &str) {
    let mut lines = Vec::new();
    if let Some(err) = &modal.error {
        lines.push(Line::from(Span::styled(
            err.clone(),
            Style::default().fg(theme::RED),
        )));
    } else if let Some(notice) = &modal.notice {
        lines.push(Line::from(vec![
            Span::styled("● ", Style::default().fg(theme::EMERALD)),
            Span::styled(notice.clone(), Style::default().fg(theme::TEXT_BODY)),
        ]));
    } else {
        lines.push(Line::from(Span::styled(
            hints.to_string(),
            Style::default().fg(theme::TEXT_DIM),
        )));
    }
    frame.render_widget(Paragraph::new(lines).wrap(Wrap { trim: false }), area);
}

fn draw_list(frame: &mut Frame, area: Rect, modal: &SchedulesModalState, state: &SchedulesState) {
    let chunks = Layout::default()
        .direction(Direction::Vertical)
        .constraints([
            Constraint::Length(2),
            Constraint::Min(3),
            Constraint::Length(2),
        ])
        .split(area);

    // Tabs bar
    let counts = state.tab_counts();
    let mut tab_spans = Vec::new();
    for (idx, tab) in SchedulesTab::ALL.iter().enumerate() {
        let active = *tab == modal.tab;
        let style = if active {
            Style::default()
                .fg(theme::TEXT_PRIMARY)
                .bg(theme::ACCENT_SOFT)
                .add_modifier(Modifier::BOLD)
        } else {
            Style::default().fg(theme::TEXT_MUTED)
        };
        tab_spans.push(Span::styled(
            format!(" {} ({}) ", tab.label(), counts[idx]),
            style,
        ));
        tab_spans.push(Span::raw(" "));
    }
    if state.list_loading {
        tab_spans.push(Span::styled(
            "loading…",
            Style::default().fg(theme::TEXT_MUTED),
        ));
    } else if state.op_busy {
        tab_spans.push(Span::styled(
            "working…",
            Style::default().fg(theme::TEXT_MUTED),
        ));
    }
    frame.render_widget(Paragraph::new(Line::from(tab_spans)), chunks[0]);

    // Job list
    let jobs: Vec<&ScheduleJob> = state.jobs_for_tab(modal.tab);
    let now = Utc::now();
    if jobs.is_empty() {
        let msg = if let Some(err) = &state.list_error {
            format!("Failed to load schedules: {err}")
        } else {
            "No schedules in this tab. Press n to create one.".to_string()
        };
        frame.render_widget(
            Paragraph::new(Span::styled(msg, Style::default().fg(theme::TEXT_DIM))),
            chunks[1],
        );
    } else {
        let visible_rows = (chunks[1].height as usize / 2).max(1);
        let sel = modal.selected.min(jobs.len().saturating_sub(1));
        let start = sel.saturating_sub(visible_rows.saturating_sub(1));
        let mut lines = Vec::new();
        for (i, job) in jobs.iter().enumerate().skip(start).take(visible_rows) {
            let is_sel = i == sel;
            let row_bg = if is_sel {
                theme::ACCENT_SOFT
            } else {
                theme::BG_POPUP
            };
            let marker = if is_sel { "▸ " } else { "  " };
            let short_id: String = job.id.chars().take(8).collect();
            let line1 = Line::from(vec![
                Span::styled(marker, Style::default().fg(theme::TEXT_ACCENT).bg(row_bg)),
                Span::styled(
                    job.name.clone(),
                    Style::default()
                        .fg(if is_sel {
                            theme::TEXT_PRIMARY
                        } else {
                            theme::TEXT_BODY
                        })
                        .bg(row_bg)
                        .add_modifier(if is_sel {
                            Modifier::BOLD
                        } else {
                            Modifier::empty()
                        }),
                ),
                Span::styled(
                    "  ● ",
                    Style::default().fg(status_color(job.status)).bg(row_bg),
                ),
                Span::styled(
                    format!("{}  ", job.status.label()),
                    Style::default().fg(theme::TEXT_BODY).bg(row_bg),
                ),
                Span::styled(
                    short_id,
                    Style::default().fg(theme::row_dim(is_sel)).bg(row_bg),
                ),
            ]);
            let subtitle = format!(
                "   {} · {} · {}",
                format_trigger_summary(&job.trigger),
                format_action_summary(&job.action),
                format_schedule_subtitle(job, now)
            );
            let line2 = Line::from(Span::styled(
                subtitle,
                Style::default().fg(theme::TEXT_MUTED).bg(row_bg),
            ));
            lines.push(line1);
            lines.push(line2);
        }
        frame.render_widget(Paragraph::new(lines), chunks[1]);
    }

    draw_status_footer(
        frame,
        chunks[2],
        modal,
        "j/k Move  Tab Filter  n New  e Edit  p Pause/Resume  r Run  h/Enter History  d Delete  R Refresh  Esc Close",
    );
}

fn check_box(on: bool) -> &'static str {
    if on { "[x]" } else { "[ ]" }
}

/// Label and value of a quota paced field; `cursor` is empty unless it is being typed.
fn paced_row(form: &ScheduleForm, field: FormField, cursor: &str) -> (&'static str, String) {
    let paced = &form.paced;
    let text = |v: &str, empty: &str| {
        if v.is_empty() && cursor.is_empty() {
            empty.to_string()
        } else {
            format!("{v}{cursor}")
        }
    };
    let bucket = field.paced_bucket().and_then(|i| paced.buckets.get(i));
    let window = field.paced_window().and_then(|i| paced.windows.get(i));
    match (field, bucket, window) {
        (FormField::PacedBucket(_), Some(b), _) => (
            "Bucket",
            format!(
                "{} {}{}",
                check_box(b.is_enabled()),
                plain_text(&b.bucket),
                if is_agy_bucket(&b.bucket) && b.is_enabled() {
                    "  (max concurrent: 1, shared)"
                } else {
                    ""
                }
            ),
        ),
        (FormField::PacedPriority(_), Some(b), _) => ("Priority", text(&b.priority, "(default)")),
        (FormField::PacedModel(_), Some(b), _) => ("Model (optional)", text(&b.model, "(default)")),
        (FormField::PacedEffort(_), Some(b), _) => (
            "Effort",
            format!(
                "‹ {} ›",
                b.effort.as_deref().map_or("auto".into(), plain_text)
            ),
        ),
        (FormField::PacedMaxConcurrent(_), Some(b), _) => {
            ("Max concurrent", text(&b.max_concurrent, "(default)"))
        }
        (FormField::PacedWindow(i), _, Some(w)) => {
            let name = match plain_text(w.name.trim()) {
                name if name.is_empty() => format!("Window {}", i + 1),
                name => name.chars().take(24).collect(),
            };
            (
                if paced.open_window == Some(i) {
                    "▾ Window"
                } else {
                    "▸ Window"
                },
                format!(
                    "{name} · {}–{} · ≥{}%",
                    plain_text(&w.start_time),
                    plain_text(&w.end_time),
                    plain_text(&w.min_five_hour_pct)
                ),
            )
        }
        (FormField::PacedWindowName(_), _, Some(w)) => ("Window name", text(&w.name, "(unnamed)")),
        (FormField::PacedWindowStart(_), _, Some(w)) => ("Start", text(&w.start_time, "09:00")),
        (FormField::PacedWindowEnd(_), _, Some(w)) => ("End", text(&w.end_time, "20:00")),
        (FormField::PacedWindowMinPct(_), _, Some(w)) => {
            ("Min 5h %", text(&w.min_five_hour_pct, "20"))
        }
        (FormField::PacedWindowAllowRun(_), _, Some(w)) => (
            "Allow run",
            check_box(w.allow_run.unwrap_or(true)).to_string(),
        ),
        (FormField::PacedWindowDrain(_), _, Some(w)) => (
            "Drain expiring",
            check_box(w.allow_expiring_surplus.unwrap_or(true)).to_string(),
        ),
        (FormField::PacedTimezone, ..) => ("Timezone (IANA)", text(&paced.timezone, "(local)")),
        (FormField::PacedMinDuration, ..) => (
            "Min duration (min)",
            text(&paced.min_duration.text, "(daemon default)"),
        ),
        (FormField::PacedMaxDuration, ..) => (
            "Max duration (min)",
            text(&paced.max_duration.text, "(daemon default)"),
        ),
        (FormField::PacedGracePeriod, ..) => (
            "Grace period (min)",
            text(&paced.grace_period.text, "(daemon default)"),
        ),
        (FormField::PacedMaxGlobal, ..) => (
            "Max concurrent",
            text(&paced.max_concurrent_global, "(daemon default)"),
        ),
        _ => ("", String::new()),
    }
}

/// Label and value of an issue worker field.
fn worker_row(form: &ScheduleForm, field: FormField, cursor: &str) -> (&'static str, String) {
    let iw = &form.issue_worker;
    let text = |v: &str, empty: &str| {
        if v.is_empty() && cursor.is_empty() {
            empty.to_string()
        } else {
            format!("{v}{cursor}")
        }
    };
    let toggle = |on: bool, name: &str| format!("{} {name}", check_box(on));
    match field {
        FormField::IwRepoText => ("Repository", text(&iw.repo, "(optional, owner/name)")),
        FormField::IwRepoChoice => (
            "Repository",
            format!(
                "‹ {} ›",
                match iw.repo.trim() {
                    "" => "Chosen by gh".to_string(),
                    repo => plain_text(repo),
                }
            ),
        ),
        FormField::IwRepoUse(i) => {
            let repo = match form.repo_status() {
                RepoStatus::Known(repos) => repos.get(i).map(|r| plain_text(r)),
                _ => None,
            };
            ("", format!("[ Use {} ]", repo.unwrap_or_default()))
        }
        FormField::IwRepoRetry => ("", "[ Retry ]".to_string()),
        FormField::IwIssues => ("Sources", toggle(iw.issues, "Issues")),
        FormField::IwDependabot => ("Pull requests:", toggle(iw.dependabot, "Dependabot")),
        FormField::IwOwn => ("", toggle(iw.own, "Mine")),
        FormField::IwOthers => ("", toggle(iw.others, "Others'")),
        FormField::IwAutoMerge => ("", toggle(iw.auto_merge, "Merge when checks pass")),
        FormField::IwSkipOpenPr => ("", toggle(iw.skip_with_open_pr, "Skip issues with open PR")),
        FormField::IwOrder => (
            "Order",
            format!(
                "‹ {} ›",
                if iw.order == "newest" {
                    "Newest"
                } else {
                    "Oldest"
                }
            ),
        ),
        FormField::IwIncludeLabels => (
            "Include labels",
            text(&iw.include_labels, "(e.g. bug, ready)"),
        ),
        FormField::IwExcludeLabels => (
            "Exclude labels",
            text(&iw.exclude_labels, "(e.g. blocked, wip)"),
        ),
        FormField::IwExcludeKeywords => (
            "Exclude keywords",
            text(&iw.exclude_keywords, "(e.g. epic, tracking)"),
        ),
        FormField::IwExcludeNumbers => (
            "Exclude issue #",
            text(&iw.exclude_numbers, "(e.g. 12, 45)"),
        ),
        _ => ("", String::new()),
    }
}

/// What the repository lookup found, shown under the folder.
fn repo_lines(form: &ScheduleForm) -> Vec<Line<'static>> {
    let dim = Style::default().fg(theme::TEXT_DIM);
    let line = |text: String, style: Style| Line::from(Span::styled(format!("    {text}"), style));
    let saved = plain_text(form.issue_worker.repo.trim());
    let shown = |text: String| {
        line(
            format!("Repository      {text}"),
            Style::default().fg(theme::TEXT_BODY),
        )
    };
    let mut lines = Vec::new();
    match form.repo_status() {
        RepoStatus::Loading => {
            if !saved.is_empty() {
                lines.push(shown(saved));
            }
            lines.push(line("Checking the repository of this folder…".into(), dim));
        }
        RepoStatus::Known(repos) if repos.is_empty() => {
            lines.push(line("No GitHub remote found in this folder.".into(), dim));
        }
        RepoStatus::Known(repos) => {
            if let [only] = repos.as_slice() {
                lines.push(shown(if saved.is_empty() {
                    format!("{} · from the folder", plain_text(only))
                } else {
                    saved
                }));
            }
            if let Some(message) = form.repo_mismatch() {
                lines.push(line(plain_text(&message), Style::default().fg(theme::RED)));
            }
        }
        RepoStatus::Failed => lines.push(line(
            "Could not look up the repository of this folder.".into(),
            dim,
        )),
        RepoStatus::Idle | RepoStatus::Unsupported => {}
    }
    lines
}

fn section_line(title: &'static str) -> Line<'static> {
    Line::from(Span::styled(
        format!("  {title}"),
        Style::default()
            .fg(theme::TEXT_PRIMARY)
            .add_modifier(Modifier::BOLD),
    ))
}

/// Rows a line takes once wrapped to `width`.
fn wrapped_rows(line: &Line<'_>, width: u16) -> usize {
    Paragraph::new(line.clone())
        .wrap(Wrap { trim: false })
        .line_count(width.max(1))
        .max(1)
}

fn draw_form(
    frame: &mut Frame,
    area: Rect,
    modal: &SchedulesModalState,
    state: &SchedulesState,
    is_edit: bool,
) {
    // Long validation messages get more room in narrow terminals.
    let footer_rows = modal.error.as_ref().map_or(2, |e| {
        wrapped_rows(&Line::from(e.as_str()), area.width).clamp(2, 4) as u16
    });
    let chunks = Layout::default()
        .direction(Direction::Vertical)
        .constraints([Constraint::Min(4), Constraint::Length(footer_rows)])
        .split(area);

    let fields = visible_form_fields(&modal.form);
    let sel = modal.form_field_idx.min(fields.len().saturating_sub(1));
    let mut lines = Vec::new();
    let mut sel_line = 0usize;

    for (idx, field) in fields.iter().enumerate() {
        if *field == FormField::PacedBucket(0) {
            lines.push(section_line("Models and priority"));
        }
        if *field == FormField::PacedTimezone {
            lines.push(section_line("Time windows"));
        }
        if *field == FormField::PacedAddWindow && modal.form.paced.windows.is_empty() {
            lines.push(Line::from(Span::styled(
                "    No windows configured (uses default 15% 5h floor).",
                Style::default().fg(theme::TEXT_DIM),
            )));
        }
        if *field == FormField::PacedMinDuration {
            lines.push(section_line("Limits"));
        }
        let is_sel = idx == sel;
        if is_sel {
            sel_line = lines.len();
        }
        let is_edit_text = is_sel && modal.form_editing && field.is_text();
        let bg = if is_sel {
            theme::ACCENT_SOFT
        } else {
            theme::BG_POPUP
        };
        let marker = if is_sel { "▸ " } else { "  " };
        let cursor = if is_edit_text { "▌" } else { "" };

        let (label, value) = match field {
            FormField::Name => ("Name", format!("{}{cursor}", modal.form.name)),
            FormField::TriggerKind => (
                "Trigger",
                format!("‹ {} ›", modal.form.trigger_kind.label()),
            ),
            FormField::AtPreset => (
                "Preset",
                format!(
                    "‹ {} › (Enter/Space applies)",
                    AT_PRESETS[modal.at_preset_idx].0
                ),
            ),
            FormField::AtInput => ("Run at", format!("{}{cursor}", modal.form.at_input)),
            FormField::IntervalValue => ("Every", format!("{}{cursor}", modal.form.interval_value)),
            FormField::IntervalUnit => {
                ("Unit", format!("‹ {} ›", modal.form.interval_unit.label()))
            }
            FormField::CronExpression => {
                ("Cron", format!("{}{cursor}", modal.form.cron_expression))
            }
            FormField::CronTimezone => (
                "Timezone",
                format!(
                    "{}{cursor}",
                    if modal.form.cron_timezone.is_empty() && !is_edit_text {
                        "(local)"
                    } else {
                        modal.form.cron_timezone.as_str()
                    }
                ),
            ),
            FormField::QuotaBucket => ("Bucket", format!("‹ {} ›", modal.form.quota_bucket)),
            FormField::QuotaMinPct => (
                "Min 5h %",
                format!(
                    "{}{cursor}",
                    if modal.form.min_five_hour_pct.is_empty() && !is_edit_text {
                        "(daemon default)"
                    } else {
                        modal.form.min_five_hour_pct.as_str()
                    }
                ),
            ),
            FormField::QuotaRequireWeekly => (
                "Require weekly",
                if modal.form.require_weekly_available {
                    "[x] yes".to_string()
                } else {
                    "[ ] no".to_string()
                },
            ),
            FormField::QuotaWaitReset => (
                "Wait for reset",
                if modal.form.wait_for_reset {
                    "[x] yes".to_string()
                } else {
                    "[ ] no".to_string()
                },
            ),
            FormField::PacedBucket(_)
            | FormField::PacedPriority(_)
            | FormField::PacedModel(_)
            | FormField::PacedEffort(_)
            | FormField::PacedMaxConcurrent(_)
            | FormField::PacedTimezone
            | FormField::PacedWindow(_)
            | FormField::PacedWindowName(_)
            | FormField::PacedWindowStart(_)
            | FormField::PacedWindowEnd(_)
            | FormField::PacedWindowMinPct(_)
            | FormField::PacedWindowAllowRun(_)
            | FormField::PacedWindowDrain(_)
            | FormField::PacedMinDuration
            | FormField::PacedMaxDuration
            | FormField::PacedGracePeriod
            | FormField::PacedMaxGlobal => paced_row(&modal.form, *field, cursor),
            FormField::PacedAddWindow | FormField::PacedPreset => (
                "",
                if *field == FormField::PacedAddWindow {
                    "[ Add window ]".to_string()
                } else {
                    "[ Day/Night preset ]".to_string()
                },
            ),
            FormField::Worktree => (
                "Worktree",
                format!(
                    "{} Use isolated git worktree",
                    check_box(modal.form.worktree)
                ),
            ),
            FormField::ActionKind => ("Work", format!("‹ {} ›", modal.form.work().label())),
            FormField::IwRepoText
            | FormField::IwRepoChoice
            | FormField::IwRepoUse(_)
            | FormField::IwRepoRetry
            | FormField::IwIssues
            | FormField::IwDependabot
            | FormField::IwOwn
            | FormField::IwOthers
            | FormField::IwAutoMerge
            | FormField::IwSkipOpenPr
            | FormField::IwOrder
            | FormField::IwIncludeLabels
            | FormField::IwExcludeLabels
            | FormField::IwExcludeKeywords
            | FormField::IwExcludeNumbers => worker_row(&modal.form, *field, cursor),
            FormField::Agent => ("Agent", format!("‹ {} ›", modal.form.agent.label())),
            FormField::Cwd => ("Cwd", format!("{}{cursor}", modal.form.cwd)),
            FormField::Model => (
                "Model",
                format!(
                    "{}{cursor}",
                    if modal.form.model.is_empty() && !is_edit_text {
                        "(default)"
                    } else {
                        modal.form.model.as_str()
                    }
                ),
            ),
            FormField::Effort => (
                "Effort",
                format!(
                    "‹ {} ›",
                    modal.form.effort.map_or("default", |e| e.as_str())
                ),
            ),
            FormField::PermissionMode => (
                "Permission",
                format!("‹ {} ›", modal.form.permission_mode.label()),
            ),
            FormField::ExternalApproval => (
                "GitHub approval",
                format!(
                    "{} {EXTERNAL_APPROVAL_LABEL}",
                    if modal.form.require_approval_for_external_github {
                        "[x]"
                    } else {
                        "[ ]"
                    }
                ),
            ),
            FormField::SessionId => (
                "Live session ID",
                format!(
                    "{}{cursor}",
                    if modal.form.session_id.is_empty() && !is_edit_text {
                        "(none — press l to fill live session)"
                    } else {
                        modal.form.session_id.as_str()
                    }
                ),
            ),
            FormField::Prompt => (
                if modal.form.work() == WorkChoice::Issues {
                    "Extra instructions (optional)"
                } else {
                    "Prompt"
                },
                format!("{}{cursor}", modal.form.prompt.replace('\n', " ↵ ")),
            ),
            FormField::ShellCommand => (
                "Command",
                format!("{}{cursor}", modal.form.shell_command.replace('\n', " ↵ ")),
            ),
            FormField::ShellTimeoutMs => (
                "Timeout (ms)",
                format!(
                    "{}{cursor}",
                    if modal.form.shell_timeout_ms.is_empty() && !is_edit_text {
                        "(default)"
                    } else {
                        modal.form.shell_timeout_ms.as_str()
                    }
                ),
            ),
            FormField::MissedPolicy => (
                "Missed policy",
                format!("‹ {} ›", modal.form.missed_policy.label()),
            ),
            FormField::Submit => {
                let text = if state.submit_busy {
                    "Saving…"
                } else if is_edit {
                    "[ Save changes ]"
                } else {
                    "[ Create schedule ]"
                };
                lines.push(Line::from(vec![
                    Span::styled(marker, Style::default().fg(theme::TEXT_ACCENT).bg(bg)),
                    Span::styled(
                        text,
                        Style::default()
                            .fg(if state.submit_busy {
                                theme::TEXT_MUTED
                            } else {
                                theme::TEXT_PRIMARY
                            })
                            .bg(bg)
                            .add_modifier(Modifier::BOLD),
                    ),
                ]));
                continue;
            }
        };

        // Bucket and window settings sit one step under their entry.
        let nested = !matches!(field, FormField::PacedBucket(_) | FormField::PacedWindow(_))
            && (field.paced_bucket().is_some() || field.paced_window().is_some());
        let label = if nested {
            format!("  {label}")
        } else {
            label.to_string()
        };
        let pad = if label.len() < 16 { "" } else { " " };

        lines.push(Line::from(vec![
            Span::styled(marker, Style::default().fg(theme::TEXT_ACCENT).bg(bg)),
            Span::styled(
                format!("{label:<16}{pad}"),
                Style::default().fg(theme::TEXT_MUTED).bg(bg),
            ),
            Span::styled(
                value,
                Style::default()
                    .fg(if is_sel {
                        theme::TEXT_PRIMARY
                    } else {
                        theme::TEXT_BODY
                    })
                    .bg(bg),
            ),
        ]));

        if *field == FormField::PermissionMode
            && let Some(warn) = permission_mode_warning(modal.form.permission_mode)
        {
            lines.push(Line::from(vec![
                Span::styled("    ● ", Style::default().fg(theme::AMBER)),
                Span::styled(warn.to_string(), Style::default().fg(theme::TEXT_MUTED)),
            ]));
        }
        if *field == FormField::Cwd && modal.form.work() == WorkChoice::Issues {
            lines.extend(repo_lines(&modal.form));
        }
        if *field == FormField::IwAutoMerge {
            lines.push(Line::from(Span::styled(
                "    Never applies to others' pull requests.",
                Style::default().fg(theme::TEXT_DIM),
            )));
        }
        if *field == FormField::ExternalApproval {
            lines.push(Line::from(Span::styled(
                format!("    {EXTERNAL_APPROVAL_HINT}"),
                Style::default().fg(theme::TEXT_DIM),
            )));
        }
        if *field == FormField::SessionId {
            lines.push(Line::from(Span::styled(
                format!("    {LIVE_SESSION_ONLY_HINT}"),
                Style::default().fg(theme::TEXT_DIM),
            )));
        }
    }

    let h = chunks[0].height as usize;
    let mut rendered_rows = 0usize;
    let mut sel_row_start = 0usize;
    let mut sel_row_len = 1usize;
    for (i, line) in lines.iter().enumerate() {
        let wrapped = wrapped_rows(line, chunks[0].width);
        if i == sel_line {
            sel_row_start = rendered_rows;
            sel_row_len = wrapped;
        }
        rendered_rows += wrapped;
    }
    let scroll = (sel_row_start + sel_row_len)
        .saturating_sub(h)
        .min(sel_row_start)
        .min(u16::MAX as usize) as u16;
    frame.render_widget(
        Paragraph::new(lines)
            .scroll((scroll, 0))
            .wrap(Wrap { trim: false }),
        chunks[0],
    );

    let focused = fields.get(sel).copied().unwrap_or(FormField::Name);
    let hints = if modal.form_editing {
        "Type to edit  Ctrl+U Clear  Enter/Esc Done editing  Tab Next field  Ctrl+S Save"
    } else if focused.paced_window().is_some() {
        "j/k Field  Enter Edit/Open  Space Toggle  a Add window  x Remove window  Ctrl+S Save  Esc Back"
    } else if focused.paced_bucket().is_some() {
        "j/k Field  Enter Edit  Space Use/skip  x Remove bucket  a Add window  Ctrl+S Save  Esc Back"
    } else if modal.form.trigger_kind == TriggerKind::QuotaPaced {
        "j/k Field  Enter Edit/Apply  ←/→/Space Cycle  a Add window  Ctrl+S Save  Esc Back"
    } else {
        "j/k/Tab Field  Enter Edit/Apply  ←/→/Space Cycle  Ctrl+S Save  Esc Back"
    };
    draw_status_footer(frame, chunks[1], modal, hints);
}

fn draw_history(
    frame: &mut Frame,
    area: Rect,
    modal: &SchedulesModalState,
    state: &SchedulesState,
    job_id: &str,
    selected_run: usize,
    output_scroll: usize,
) {
    let job = state.job_by_id(job_id);
    let mut header = Vec::new();
    let mut title = vec![Span::styled(
        job.map_or_else(|| job_id.to_string(), |j| j.name.clone()),
        Style::default()
            .fg(theme::TEXT_PRIMARY)
            .add_modifier(Modifier::BOLD),
    )];
    if let Some(j) = job {
        title.push(Span::styled(
            "  ● ",
            Style::default().fg(status_color(j.status)),
        ));
        title.push(Span::styled(
            j.status.label(),
            Style::default().fg(theme::TEXT_BODY),
        ));
    }
    if state.runs_loading.contains(job_id) {
        title.push(Span::styled(
            "  loading…",
            Style::default().fg(theme::TEXT_MUTED),
        ));
    }
    header.push(Line::from(title));
    header.extend(
        job.map(|j| external_approval_lines(j, state.approval_busy.is_some()))
            .unwrap_or_default(),
    );
    let why = job.map(why_waiting).unwrap_or_default();
    // The subtitle repeats status and reason, so the explanation below replaces it.
    let detail = job.map(|j| {
        let trigger = format_trigger_summary(&j.trigger);
        if why.is_empty() {
            format!("{trigger} · {}", format_schedule_subtitle(j, Utc::now()))
        } else {
            trigger
        }
    });
    header.push(Line::from(Span::styled(
        detail.unwrap_or_default(),
        Style::default().fg(theme::TEXT_MUTED),
    )));
    // The explanation never takes more than half of a short terminal: when it does not
    // fit, it moves to the scrollable pane below.
    let cap = (area.height / 2).max(2);
    let rows = |lines: &[Line]| -> usize {
        lines
            .iter()
            .map(|line| wrapped_rows(line, area.width))
            .sum()
    };
    let mut overflow = Vec::new();
    if rows(&header) + rows(&why) > usize::from(cap) {
        overflow = why;
    } else {
        header.extend(why);
    }
    let header_height = rows(&header).min(usize::from(cap)) as u16;
    let no_runs = state.runs_by_job.get(job_id).is_none_or(Vec::is_empty);

    let chunks = Layout::default()
        .direction(Direction::Vertical)
        .constraints([
            Constraint::Length(header_height),
            if no_runs {
                Constraint::Length(2)
            } else {
                Constraint::Percentage(35)
            },
            Constraint::Min(4),
            Constraint::Length(2),
        ])
        .split(area);
    frame.render_widget(Paragraph::new(header).wrap(Wrap { trim: false }), chunks[0]);

    let runs = state
        .runs_by_job
        .get(job_id)
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    if let Some(err) = state.runs_error.get(job_id) {
        frame.render_widget(
            Paragraph::new(Span::styled(
                format!("Failed to load runs: {err}"),
                Style::default().fg(theme::RED),
            )),
            chunks[1],
        );
    } else if runs.is_empty() {
        frame.render_widget(
            Paragraph::new(Span::styled(
                "No runs recorded yet. Press r to run now.",
                Style::default().fg(theme::TEXT_DIM),
            )),
            chunks[1],
        );
    } else {
        let sel = selected_run.min(runs.len().saturating_sub(1));
        let vis = chunks[1].height as usize;
        let start = sel.saturating_sub(vis.saturating_sub(1));
        let mut lines = Vec::new();
        for (i, run) in runs.iter().enumerate().skip(start).take(vis) {
            let is_sel = i == sel;
            let bg = if is_sel {
                theme::ACCENT_SOFT
            } else {
                theme::BG_POPUP
            };
            let issue = issue_label(run)
                .map(|label| format!("  {label}"))
                .unwrap_or_default();
            lines.push(Line::from(vec![
                Span::styled(
                    if is_sel { "▸ " } else { "  " },
                    Style::default().fg(theme::TEXT_ACCENT).bg(bg),
                ),
                Span::styled(
                    "● ",
                    Style::default().fg(run_status_color(run.status)).bg(bg),
                ),
                Span::styled(
                    format!("{:<10}", run.status.label()),
                    Style::default().fg(theme::TEXT_PRIMARY).bg(bg),
                ),
                Span::styled(
                    format!(
                        " {}",
                        format_run_range(&run.triggered_at, run.completed_at.as_deref())
                    ),
                    Style::default().fg(theme::row_dim(is_sel)).bg(bg),
                ),
                Span::styled(issue, Style::default().fg(theme::TEXT_BODY).bg(bg)),
            ]));
        }
        frame.render_widget(Paragraph::new(lines), chunks[1]);
    }

    // Scrollable detail / shell output pane for selected run
    let detail_block = Block::default()
        .title(Span::styled(
            " Output / Details (J/K or PgUp/PgDn scroll) ",
            Style::default().fg(theme::TEXT_MUTED),
        ))
        .borders(Borders::TOP)
        .border_style(Style::default().fg(theme::BORDER));
    let detail_inner = detail_block.inner(chunks[2]);
    frame.render_widget(detail_block, chunks[2]);

    let mut lines = overflow;
    lines.extend(held_lines(
        state.held_by_job.get(job_id).map_or(&[], Vec::as_slice),
    ));
    if let Some(run) = runs.get(selected_run.min(runs.len().saturating_sub(1))) {
        lines.extend(run_details(run, job));
        if let Some(out) = &run.output
            && !out.is_empty()
        {
            for l in out.lines() {
                lines.push(Line::from(Span::styled(
                    l.to_string(),
                    Style::default().fg(theme::TEXT_BODY),
                )));
            }
        } else if run.error.is_none() && run.session_id.is_none() {
            lines.push(Line::from(Span::styled(
                "(no output)",
                Style::default().fg(theme::TEXT_DIM),
            )));
        }
    }
    frame.render_widget(
        Paragraph::new(lines)
            .scroll((output_scroll.min(u16::MAX as usize) as u16, 0))
            .wrap(Wrap { trim: false }),
        detail_inner,
    );

    let pending = job.is_some_and(|j| j.pending_external_approval.is_some());
    draw_status_footer(
        frame,
        chunks[3],
        modal,
        if pending {
            "y Approve  n Reject  j/k Run  J/K Output  Enter Open  e Edit  r Run now  R Refresh  Esc Back"
        } else {
            "j/k Run  J/K/PgUp/PgDn Output  Enter Open session  e Edit  r Run now  R Refresh  Esc Back"
        },
    );
}

fn issue_label(run: &ScheduleRun) -> Option<String> {
    let number = run.telemetry.issue_number?;
    Some(match run.telemetry.issue_title.as_deref() {
        Some(title) if !title.trim().is_empty() => format!("#{number} {title}"),
        _ => format!("#{number}"),
    })
}

/// Why a quota-paced schedule is waiting: reason, what was checked, then each bucket.
fn why_waiting(job: &ScheduleJob) -> Vec<Line<'static>> {
    let mut lines = Vec::new();
    if !matches!(job.trigger, ScheduleTrigger::QuotaPaced { .. }) {
        return lines;
    }
    let Some(qs) = &job.quota_status else {
        return lines;
    };
    let decision = qs.decision.as_ref();
    let reason = qs
        .reason
        .as_deref()
        .or_else(|| decision.and_then(|d| d.reason.as_deref()));
    if reason.is_none() && decision.is_none() && qs.skipped_issues.is_empty() {
        return lines;
    }
    lines.push(Line::from(Span::styled(
        "Why waiting",
        Style::default().fg(theme::TEXT_MUTED),
    )));
    let mut detail = Vec::new();
    if let Some(reason) = reason {
        let (title, rest) = split_decision_reason(reason);
        lines.push(Line::from(Span::styled(
            title.to_string(),
            Style::default().fg(theme::TEXT_PRIMARY),
        )));
        detail.extend(rest);
    }
    let wakeup = job
        .next_run_at
        .as_deref()
        .or_else(|| decision.and_then(|d| d.next_wakeup_at.as_deref()))
        .or(qs.next_check_at.as_deref());
    detail.extend(wakeup.map(|at| format_next_check(at, Utc::now())));
    if !detail.is_empty() {
        lines.push(Line::from(Span::styled(
            detail.join(" · "),
            Style::default().fg(theme::TEXT_DIM),
        )));
    }
    for cand in decision.iter().flat_map(|d| &d.candidates) {
        let mut parts = quota_parts(cand.five_hour_remaining, cand.weekly_remaining);
        if cand.eligible {
            parts.push("eligible".into());
        } else {
            parts.push(cand.reason.clone().unwrap_or_else(|| "ineligible".into()));
        }
        lines.push(Line::from(vec![
            Span::styled(
                format!("{:<12}", cand.bucket),
                Style::default().fg(theme::TEXT_BODY),
            ),
            Span::styled(parts.join(" · "), Style::default().fg(theme::TEXT_DIM)),
        ]));
    }
    for item in &qs.skipped_issues {
        let noun = if item.item_kind.as_deref() == Some("pr") {
            "PR"
        } else {
            "Issue"
        };
        let mut title = format!("{noun} #{}", item.number);
        let name = plain_text(item.title.trim());
        if !name.is_empty() {
            title = format!("{title} · {name}");
        }
        lines.push(Line::from(Span::styled(
            title,
            Style::default().fg(theme::TEXT_PRIMARY),
        )));
        lines.push(Line::from(Span::styled(
            format!("  {}", skip_reason_text(item)),
            Style::default().fg(theme::TEXT_MUTED),
        )));
    }
    lines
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

/// Items past runs still keep; read only here.
fn held_lines(held: &[HeldIssue]) -> Vec<Line<'static>> {
    let mut lines = Vec::new();
    if held.is_empty() {
        return lines;
    }
    lines.push(Line::from(Span::styled(
        "Held issues",
        Style::default().fg(theme::TEXT_MUTED),
    )));
    for item in held {
        let noun = if item.item_kind.as_deref() == Some("pr") {
            "PR"
        } else {
            "Issue"
        };
        let mut title = format!("{noun} #{}", item.issue_number);
        let name = plain_text(item.issue_title.as_deref().unwrap_or_default().trim());
        if !name.is_empty() {
            title = format!("{title} · {name}");
        }
        lines.push(Line::from(Span::styled(
            title,
            Style::default().fg(theme::TEXT_PRIMARY),
        )));
        lines.push(Line::from(Span::styled(
            format!("  {}", held_reason_text(item)),
            Style::default().fg(theme::TEXT_MUTED),
        )));
    }
    lines
}

fn held_reason_text(item: &HeldIssue) -> &'static str {
    match item.reason.as_str() {
        "in_progress" => "Run in progress",
        "completed_worktree" if item.has_unpublished_work => {
            "Completed run — worktree has uncommitted or unpushed changes"
        }
        "completed_worktree" => "Worktree still on disk",
        "unpublished_work" if item.run_status == "cancelled" => {
            "Cancelled run — worktree has uncommitted or unpushed changes"
        }
        "unpublished_work" => "Failed run — worktree has uncommitted or unpushed changes",
        "live_chat" => "Completed run — chat is still active",
        _ => "Held by the daemon",
    }
}

/// Selected run: status, issue, agent and quotas once, then whatever went wrong.
fn run_details(run: &ScheduleRun, job: Option<&ScheduleJob>) -> Vec<Line<'static>> {
    let dim = Style::default().fg(theme::TEXT_DIM);
    let body = Style::default().fg(theme::TEXT_BODY);
    let dotted = |color: Color, text: String| {
        Line::from(vec![
            Span::styled("● ", Style::default().fg(color)),
            Span::styled(text, body),
        ])
    };
    let mut head = dotted(run_status_color(run.status), run.status.label().to_string());
    head.push_span(Span::styled(
        format!(
            "  {}",
            format_run_range(&run.triggered_at, run.completed_at.as_deref())
        ),
        dim,
    ));
    if let Some(sid) = &run.session_id {
        head.push_span(Span::styled(
            format!("  Open session (Enter) {sid}"),
            Style::default().fg(theme::TEXT_MUTED),
        ));
    }
    let mut lines = vec![head];
    lines.extend(issue_label(run).map(|label| Line::from(Span::styled(label, body))));
    let agent = job.and_then(|j| match &j.action {
        ScheduleAction::NewSession { agent, .. } => Some(agent.label()),
        _ => None,
    });
    let (usage, summary) = describe_run_usage(run, agent);
    for text in [Some(usage), summary].into_iter().flatten() {
        if !text.is_empty() {
            lines.push(Line::from(Span::styled(text, dim)));
        }
    }
    if !run.trigger_reason.is_empty() && run.trigger_reason != "quota_paced" {
        lines.push(Line::from(Span::styled(
            format!("Reason: {}", run.trigger_reason),
            dim,
        )));
    }
    if run.telemetry.wrap_up_sent_at.is_some() {
        lines.push(dotted(theme::AMBER, "Wrap-up sent".into()));
    }
    if run.telemetry.timed_out == Some(true) {
        lines.push(dotted(theme::RED, "Timed out".into()));
    }
    if let Some(err) = &run.error {
        lines.push(Line::from(Span::styled(err.clone(), body)));
    }
    if let Some(code) = run.exit_code {
        let color = if code == 0 {
            theme::EMERALD
        } else {
            theme::RED
        };
        lines.push(dotted(color, format!("exit {code}")));
    }
    lines
}

fn draw_delete_confirm(frame: &mut Frame, area: Rect, job_name: &str, busy: bool) {
    let text = vec![
        Line::from(""),
        Line::from(Span::styled(
            format!("Delete schedule \"{job_name}\"?"),
            Style::default()
                .fg(theme::TEXT_PRIMARY)
                .add_modifier(Modifier::BOLD),
        )),
        Line::from(""),
        Line::from(Span::styled(
            "This removes the schedule permanently from the daemon.",
            Style::default().fg(theme::TEXT_MUTED),
        )),
        Line::from(""),
        Line::from(Span::styled(
            if busy {
                "Deleting…"
            } else {
                "y / Enter Confirm   ·   n / Esc Cancel"
            },
            Style::default().fg(if busy { theme::TEXT_MUTED } else { theme::RED }),
        )),
    ];
    frame.render_widget(Paragraph::new(text).wrap(Wrap { trim: false }), area);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::{AgentType, ClaudePermissionMode, EffortLevel};
    use crate::schedules::{
        ScheduleAction, ScheduleAgent, ScheduleDefaults, ScheduleMissedPolicy, ScheduleRun,
        ScheduleTrigger,
    };
    use ratatui::Terminal;
    use ratatui::backend::TestBackend;

    fn sample_state() -> (SchedulesState, ScheduleDefaults) {
        let mut state = SchedulesState::default();
        state.jobs.push(ScheduleJob {
            pending_external_approval: None,
            id: "job-123456".into(),
            name: "Nightly build".into(),
            trigger: ScheduleTrigger::Interval {
                every_ms: 3_600_000,
            },
            action: ScheduleAction::NewSession {
                require_approval_for_external_github: None,
                cwd: "/repo".into(),
                agent: ScheduleAgent::Known(AgentType::Claude),
                prompt: "Check CI and report failures".into(),
                model: Some("claude-sonnet-4".into()),
                effort: Some(EffortLevel::High),
                permission_mode: Some(ClaudePermissionMode::Auto),
                safe_mode: None,
                worktree: None,
                browser_tools: None,
                disable_skills: None,
                billing_mode: None,
                issue_worker: None,
                extra: Default::default(),
            },
            missed_policy: ScheduleMissedPolicy::Skip,
            status: ScheduleJobStatus::Scheduled,
            created_at: "2026-12-27T08:00:00Z".into(),
            updated_at: "2026-12-27T08:00:00Z".into(),
            next_run_at: Some("2026-12-27T09:00:00Z".into()),
            last_run_at: None,
            last_run_id: None,
            last_error: None,
            quota_status: None,
            run_count: 1,
        });
        state.runs_by_job.insert(
            "job-123456".into(),
            vec![ScheduleRun {
                id: "run-1".into(),
                job_id: "job-123456".into(),
                status: ScheduleRunStatus::Completed,
                triggered_at: "2026-12-27T08:00:00Z".into(),
                completed_at: Some("2026-12-27T08:01:00Z".into()),
                trigger_reason: "manual".into(),
                session_id: Some("sess-1".into()),
                exit_code: Some(0),
                output: Some("line 1\nline 2\nline 3".into()),
                error: None,
                telemetry: Default::default(),
            }],
        );
        let defaults = ScheduleDefaults {
            cwd: "/repo".into(),
            agent: AgentType::Agy,
            model: None,
            effort: None,
            live_session_id: Some("live-1".into()),
        };
        (state, defaults)
    }

    #[test]
    fn renders_all_views_on_standard_and_small_terminals() {
        let (state, defaults) = sample_state();
        for (w, h) in [(100u16, 32u16), (60u16, 18u16)] {
            let backend = TestBackend::new(w, h);
            let mut terminal = Terminal::new(backend).unwrap();

            let mut modal = SchedulesModalState::new_list(&defaults);
            terminal
                .draw(|f| {
                    draw(f, &modal, &state);
                })
                .unwrap();

            modal.view = ScheduleModalView::Create;
            modal.form_field_idx = crate::schedules::visible_form_fields(&modal.form).len() - 1;
            terminal
                .draw(|f| {
                    draw(f, &modal, &state);
                })
                .unwrap();
            let buf = terminal.backend().buffer();
            let text: String = buf.content().iter().map(|c| c.symbol()).collect();
            assert!(
                text.contains("Create schedule"),
                "Submit row must remain visible at {w}x{h}"
            );

            modal.view = ScheduleModalView::Edit {
                job_id: "job-123456".into(),
            };
            modal.form_field_idx = 0;
            terminal
                .draw(|f| {
                    draw(f, &modal, &state);
                })
                .unwrap();

            modal.view = ScheduleModalView::History {
                job_id: "job-123456".into(),
                selected_run: 0,
                output_scroll: 0,
            };
            terminal
                .draw(|f| {
                    draw(f, &modal, &state);
                })
                .unwrap();

            modal.view = ScheduleModalView::DeleteConfirm {
                job_id: "job-123456".into(),
                job_name: "Nightly build".into(),
            };
            terminal
                .draw(|f| {
                    draw(f, &modal, &state);
                })
                .unwrap();
        }
    }

    #[test]
    fn detail_shows_pending_approval_without_control_characters() {
        let (mut state, defaults) = sample_state();
        state.jobs[0].pending_external_approval =
            Some(Box::new(crate::schedules::PendingExternalApproval {
                key: "pr:12".into(),
                kind: "pr".into(),
                number: 12,
                title: "Fix\u{1b}\u{202e} crash".into(),
                author: None,
                url: "javascript:alert(1)".into(),
                requested_at: String::new(),
            }));
        let mut modal = SchedulesModalState::new_list(&defaults);
        modal.view = ScheduleModalView::History {
            job_id: "job-123456".into(),
            selected_run: 0,
            output_scroll: 0,
        };
        let mut terminal = Terminal::new(TestBackend::new(100, 32)).unwrap();
        terminal
            .draw(|f| {
                draw(f, &modal, &state);
            })
            .unwrap();
        let buf = terminal.backend().buffer();
        let text: String = buf.content().iter().map(|c| c.symbol()).collect();
        for expected in [
            "Approval needed",
            "PR #12: Fix crash",
            "Unknown author",
            "[y] Approve",
            "y Approve  n Reject",
        ] {
            assert!(text.contains(expected), "missing {expected}");
        }
        assert!(!text.contains("javascript:"));
    }

    fn screen(
        width: u16,
        height: u16,
        modal: &SchedulesModalState,
        state: &SchedulesState,
    ) -> String {
        let mut terminal = Terminal::new(TestBackend::new(width, height)).unwrap();
        terminal
            .draw(|f| {
                draw(f, modal, state);
            })
            .unwrap();
        let buf = terminal.backend().buffer();
        buf.content().iter().map(|c| c.symbol()).collect()
    }

    #[test]
    fn quota_paced_form_keeps_the_focus_visible_and_survives_tiny_sizes() {
        let (state, defaults) = sample_state();
        let mut modal = SchedulesModalState::new_create(&defaults);
        modal.form.set_trigger_kind(TriggerKind::QuotaPaced);
        modal.form.paced.open_window = Some(1);
        let fields = crate::schedules::visible_form_fields(&modal.form);
        for (w, h) in [(80u16, 24u16), (40, 16)] {
            for (idx, field) in fields.iter().enumerate() {
                modal.form_field_idx = idx;
                assert!(
                    screen(w, h, &modal, &state).contains('▸'),
                    "{field:?} is off screen at {w}x{h}"
                );
            }
        }
        modal.error = Some("Window 1 start time must be HH:MM (00:00–23:59).".into());
        for (w, h) in [(1u16, 1u16), (10, 4), (20, 8), (80, 3), (3, 24)] {
            screen(w, h, &modal, &state);
        }
    }

    #[test]
    fn why_waiting_lists_skipped_items_with_a_fallback_reason() {
        let (mut state, defaults) = sample_state();
        state.jobs[0].trigger = serde_json::from_value(serde_json::json!({
            "kind": "quota_paced", "buckets": [{"bucket": "claude"}]
        }))
        .unwrap();
        state.jobs[0].quota_status = Some(Box::new(
            serde_json::from_value(serde_json::json!({
                "skippedIssues": [
                    {"number": 7, "title": "Bad\u{1b}\u{202e} title", "reason": "open_pr", "prNumber": 9},
                    {"number": 8, "title": "", "reason": "from_the_future", "itemKind": "pr"}
                ]
            }))
            .unwrap(),
        ));
        let mut modal = SchedulesModalState::new_list(&defaults);
        modal.view = ScheduleModalView::History {
            job_id: "job-123456".into(),
            selected_run: 0,
            output_scroll: 0,
        };
        let expected = [
            "Why waiting",
            "Issue #7 · Bad title",
            "PR #9 already closes it",
            "PR #8",
            "Skipped by the daemon",
        ];
        let text = screen(100, 32, &modal, &state);
        for part in expected {
            assert!(text.contains(part), "missing {part}");
        }
        // Too tall for the header: the list moves to the scrollable pane.
        state.runs_by_job.clear();
        let text = screen(80, 20, &modal, &state);
        for part in expected {
            assert!(text.contains(part), "missing {part} without runs");
        }
        for (w, h) in [(1u16, 1u16), (12, 5), (30, 10)] {
            screen(w, h, &modal, &state);
        }
    }

    #[test]
    fn issue_worker_form_renders_in_small_terminals() {
        let (state, defaults) = sample_state();
        let mut modal = SchedulesModalState::new_create(&defaults);
        modal.form.set_work(WorkChoice::Issues);
        modal.form.issue_worker.own = true;
        modal.form.issue_worker.repo = "x/y".into();
        modal.form.repos.cwd = modal.form.cwd.clone();
        for status in [
            RepoStatus::Loading,
            RepoStatus::Failed,
            RepoStatus::Unsupported,
            RepoStatus::Known(Vec::new()),
            RepoStatus::Known(vec!["a/b".into()]),
            RepoStatus::Known(vec!["a/b".into(), "c/d".into()]),
        ] {
            modal.form.repos.status = status.clone();
            let fields = crate::schedules::visible_form_fields(&modal.form);
            for (w, h) in [(80u16, 24u16), (40, 16)] {
                for (idx, field) in fields.iter().enumerate() {
                    modal.form_field_idx = idx;
                    assert!(
                        screen(w, h, &modal, &state).contains('▸'),
                        "{field:?} is off screen at {w}x{h} with {status:?}"
                    );
                }
            }
            for (w, h) in [(1u16, 1u16), (12, 5), (3, 24)] {
                screen(w, h, &modal, &state);
            }
        }
        let mut text = String::new();
        for idx in 0..crate::schedules::visible_form_fields(&modal.form).len() {
            modal.form_field_idx = idx;
            text += &screen(100, 60, &modal, &state);
        }
        for part in [
            "Issues and PRs",
            "[ ] Merge when checks pass",
            "not a GitHub remote",
            "[ Use c/d ]",
            "Extra instructions (optional)",
        ] {
            assert!(text.contains(part), "missing {part}");
        }
    }

    #[test]
    fn history_lists_held_issues_read_only() {
        let (mut state, defaults) = sample_state();
        state.held_by_job.insert(
            "job-123456".into(),
            vec![HeldIssue {
                issue_number: 5,
                issue_title: Some("Stuck\u{1b} one".into()),
                reason: "unpublished_work".into(),
                run_status: "cancelled".into(),
                ..Default::default()
            }],
        );
        let mut modal = SchedulesModalState::new_list(&defaults);
        modal.view = ScheduleModalView::History {
            job_id: "job-123456".into(),
            selected_run: 0,
            output_scroll: 0,
        };
        let text = screen(100, 32, &modal, &state);
        assert!(text.contains("Issue #5 · Stuck one"));
        assert!(text.contains("Cancelled run"));
    }
}
