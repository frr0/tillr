//! Scheduler protocol types, formatting helpers, state, and daemon actions.

use crate::protocol::{
    AgentQuota, AgentType, ClaudePermissionMode, EffortLevel, NativeBillingMode, QuotaResponse,
};
use crate::state::{AppAction, Modal, TillrApp};
use chrono::{DateTime, Duration, Local, NaiveDateTime, TimeZone, Utc};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

pub const KNOWN_QUOTA_BUCKETS: [&str; 3] = ["agy:gemini", "agy:claude", "claude"];

pub const UNATTENDED_AUTO_PERMISSION_WARNING: &str = "Unattended scheduled runs in auto mode may block waiting for approval when an action needs confirmation. Use bypass only for trusted prompts, or plan for read-only runs.";

pub const INTERVAL_PRESETS: [(&str, u64); 4] =
    [("15m", 15), ("1h", 60), ("6h", 360), ("24h", 1440)];

pub const CRON_PRESETS: [(&str, &str); 3] = [
    ("Daily 08:30", "30 8 * * *"),
    ("Weekdays 09:00", "0 9 * * 1-5"),
    ("Hourly", "0 * * * *"),
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ScheduleJobStatus {
    Scheduled,
    WaitingQuota,
    Running,
    Completed,
    Failed,
    Paused,
    Cancelled,
}

impl ScheduleJobStatus {
    pub fn is_active(self) -> bool {
        matches!(self, Self::Scheduled | Self::WaitingQuota | Self::Running)
    }

    pub fn is_history(self) -> bool {
        matches!(self, Self::Completed | Self::Failed | Self::Cancelled)
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::Scheduled => "Scheduled",
            Self::WaitingQuota => "Waiting quota",
            Self::Running => "Running",
            Self::Completed => "Completed",
            Self::Failed => "Failed",
            Self::Paused => "Paused",
            Self::Cancelled => "Cancelled",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ScheduleRunStatus {
    Running,
    Completed,
    Failed,
    Cancelled,
}

impl ScheduleRunStatus {
    pub fn label(self) -> &'static str {
        match self {
            Self::Running => "Running",
            Self::Completed => "Completed",
            Self::Failed => "Failed",
            Self::Cancelled => "Cancelled",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ScheduleMissedPolicy {
    Skip,
    RunNow,
}

impl ScheduleMissedPolicy {
    pub fn label(self) -> &'static str {
        match self {
            Self::Skip => "Skip missed",
            Self::RunNow => "Run immediately",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ScheduleTrigger {
    #[serde(rename_all = "camelCase")]
    At { run_at: String },
    #[serde(rename_all = "camelCase")]
    Interval { every_ms: u64 },
    #[serde(rename_all = "camelCase")]
    Cron {
        expression: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        timezone: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    QuotaReady {
        bucket: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        min_five_hour_pct: Option<f64>,
        #[serde(skip_serializing_if = "Option::is_none")]
        require_weekly_available: Option<bool>,
        #[serde(skip_serializing_if = "Option::is_none")]
        wait_for_reset: Option<bool>,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ScheduleAction {
    #[serde(rename_all = "camelCase")]
    NewSession {
        cwd: String,
        agent: AgentType,
        prompt: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        model: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        effort: Option<EffortLevel>,
        #[serde(skip_serializing_if = "Option::is_none")]
        permission_mode: Option<ClaudePermissionMode>,
        #[serde(skip_serializing_if = "Option::is_none")]
        safe_mode: Option<bool>,
        #[serde(skip_serializing_if = "Option::is_none")]
        worktree: Option<bool>,
        #[serde(skip_serializing_if = "Option::is_none")]
        browser_tools: Option<bool>,
        #[serde(skip_serializing_if = "Option::is_none")]
        disable_skills: Option<bool>,
        #[serde(skip_serializing_if = "Option::is_none")]
        billing_mode: Option<NativeBillingMode>,
    },
    #[serde(rename_all = "camelCase")]
    FollowUp { session_id: String, prompt: String },
    #[serde(rename_all = "camelCase")]
    Shell {
        cwd: String,
        command: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        timeout_ms: Option<u64>,
    },
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleQuotaStatus {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remaining_five_hour_pct: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remaining_weekly_pct: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resets_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_check_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleRun {
    pub id: String,
    pub job_id: String,
    pub status: ScheduleRunStatus,
    pub triggered_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub completed_at: Option<String>,
    pub trigger_reason: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleJob {
    pub id: String,
    pub name: String,
    pub trigger: ScheduleTrigger,
    pub action: ScheduleAction,
    pub missed_policy: ScheduleMissedPolicy,
    pub status: ScheduleJobStatus,
    pub created_at: String,
    pub updated_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_run_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_run_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_run_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quota_status: Option<ScheduleQuotaStatus>,
    #[serde(default)]
    pub run_count: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateScheduleRequest {
    pub name: String,
    pub trigger: ScheduleTrigger,
    pub action: ScheduleAction,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub missed_policy: Option<ScheduleMissedPolicy>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateScheduleRequest {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub trigger: Option<ScheduleTrigger>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub action: Option<ScheduleAction>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub missed_policy: Option<ScheduleMissedPolicy>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleListResponse {
    pub jobs: Vec<ScheduleJob>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleRunsResponse {
    pub runs: Vec<ScheduleRun>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ScheduleStreamEvent {
    Snapshot { jobs: Vec<ScheduleJob> },
    JobUpdated { job: Box<ScheduleJob> },
    JobDeleted { id: String },
    RunUpdated { run: ScheduleRun },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DepletedQuotaInfo {
    pub bucket: String,
    pub label: &'static str,
    pub resets_at: Option<String>,
}

pub fn quota_bucket_label(bucket: &str) -> &'static str {
    match bucket {
        "agy:gemini" => "Antigravity · Gemini (agy:gemini)",
        "agy:claude" => "Antigravity · Claude (agy:claude)",
        "claude" => "Claude Code (claude)",
        _ => "Custom bucket",
    }
}

pub fn quota_bucket_for_agent(agent: AgentType, model: Option<&str>) -> String {
    match agent {
        AgentType::Claude => "claude".to_string(),
        AgentType::Agy => {
            if model.is_some_and(|m| m.to_ascii_lowercase().contains("claude")) {
                "agy:claude".to_string()
            } else {
                "agy:gemini".to_string()
            }
        }
        _ => "agy:gemini".to_string(),
    }
}

pub fn get_depleted_quota(
    agent: AgentType,
    quota: Option<&QuotaResponse>,
    model: Option<&str>,
) -> Option<DepletedQuotaInfo> {
    let quota = quota?;
    let agent_quota: &AgentQuota = match agent {
        AgentType::Agy => &quota.agy,
        AgentType::Claude => &quota.claude,
        _ => return None,
    };
    let use_secondary =
        agent == AgentType::Agy && model.is_some_and(|m| m.to_ascii_lowercase().contains("claude"));
    let (five_h, weekly, five_h_resets, weekly_resets) = if use_secondary {
        let sec = agent_quota.secondary.as_ref()?;
        (
            sec.five_hour_remaining,
            sec.weekly_remaining,
            sec.five_hour_resets.as_deref(),
            sec.weekly_resets.as_deref(),
        )
    } else {
        (
            agent_quota.five_hour_remaining,
            agent_quota.weekly_remaining,
            agent_quota.five_hour_resets.as_deref(),
            agent_quota.weekly_resets.as_deref(),
        )
    };
    let five_h_zero = five_h == Some(0.0);
    let weekly_zero = weekly == Some(0.0);
    if !five_h_zero && !weekly_zero {
        return None;
    }
    let resets_at = if five_h_zero {
        five_h_resets
    } else {
        weekly_resets
    }
    .map(str::to_string);
    Some(DepletedQuotaInfo {
        bucket: quota_bucket_for_agent(agent, model),
        label: "Run when quota resets",
        resets_at,
    })
}

pub fn permission_mode_warns_unattended(mode: ClaudePermissionMode) -> bool {
    mode == ClaudePermissionMode::Auto
}

pub fn format_duration_ms(ms: u64) -> String {
    if ms == 0 {
        return "0m".to_string();
    }
    let total_seconds = (ms as f64 / 1000.0).round() as u64;
    if total_seconds < 60 {
        return format!("{total_seconds}s");
    }
    let total_minutes = (total_seconds as f64 / 60.0).round() as u64;
    if total_minutes < 60 {
        return format!("{total_minutes}m");
    }
    if total_minutes.is_multiple_of(1440) {
        return format!("{}d", total_minutes / 1440);
    }
    let h = total_minutes / 60;
    let m = total_minutes % 60;
    if m == 0 {
        format!("{h}h")
    } else {
        format!("{h}h {m}m")
    }
}

pub fn format_clock_time(iso: &str) -> Option<String> {
    let dt = DateTime::parse_from_rfc3339(iso).ok()?;
    Some(dt.with_timezone(&Local).format("%H:%M").to_string())
}

pub fn format_timestamp(iso: Option<&str>) -> String {
    let Some(iso) = iso else {
        return "—".to_string();
    };
    match DateTime::parse_from_rfc3339(iso) {
        Ok(dt) => dt.with_timezone(&Local).format("%d/%m %H:%M").to_string(),
        Err(_) => iso.to_string(),
    }
}

pub fn format_relative_time_from_now(iso: &str, now: DateTime<Utc>) -> String {
    let Ok(dt) = DateTime::parse_from_rfc3339(iso) else {
        return String::new();
    };
    let diff_ms = dt
        .with_timezone(&Utc)
        .signed_duration_since(now)
        .num_milliseconds();
    let abs_min = (diff_ms.unsigned_abs() as f64 / 60_000.0).round() as u64;
    if abs_min < 1 {
        return if diff_ms >= 0 {
            "in <1m".to_string()
        } else {
            "just now".to_string()
        };
    }
    if abs_min < 60 {
        return if diff_ms >= 0 {
            format!("in {abs_min}m")
        } else {
            format!("{abs_min}m ago")
        };
    }
    let abs_hr = abs_min / 60;
    let rem_min = abs_min % 60;
    if abs_hr < 24 {
        let label = if rem_min > 0 {
            format!("{abs_hr}h {rem_min}m")
        } else {
            format!("{abs_hr}h")
        };
        return if diff_ms >= 0 {
            format!("in {label}")
        } else {
            format!("{label} ago")
        };
    }
    let abs_days = abs_hr / 24;
    if diff_ms >= 0 {
        format!("in {abs_days}d")
    } else {
        format!("{abs_days}d ago")
    }
}

pub fn format_trigger_summary(trigger: &ScheduleTrigger) -> String {
    match trigger {
        ScheduleTrigger::At { run_at } => format!("Once · {}", format_timestamp(Some(run_at))),
        ScheduleTrigger::Interval { every_ms } => {
            format!("Every {}", format_duration_ms(*every_ms))
        }
        ScheduleTrigger::Cron {
            expression,
            timezone,
        } => match timezone.as_deref().filter(|t| !t.trim().is_empty()) {
            Some(tz) => format!("Cron {expression} ({tz})"),
            None => format!("Cron {expression}"),
        },
        ScheduleTrigger::QuotaReady {
            bucket,
            min_five_hour_pct,
            ..
        } => {
            let pct = min_five_hour_pct.unwrap_or(20.0).round() as i64;
            format!("Quota {bucket} >= {pct}%")
        }
    }
}

pub fn format_schedule_subtitle(job: &ScheduleJob, now: DateTime<Utc>) -> String {
    if job.status == ScheduleJobStatus::Running {
        return "Running now".to_string();
    }
    if let ScheduleTrigger::QuotaReady {
        bucket,
        min_five_hour_pct,
        ..
    } = &job.trigger
    {
        let mut parts = vec![bucket.clone()];
        if let Some(qs) = &job.quota_status {
            if let Some(resets) = &qs.resets_at {
                match format_clock_time(resets) {
                    Some(clock) => parts.push(format!("resets ~{clock}")),
                    None => parts.push(format!("resets {resets}")),
                }
            } else if let Some(pct) = qs.remaining_five_hour_pct {
                parts.push(format!("{}% 5h left", pct.round() as i64));
            } else if let Some(note) = &qs.note {
                parts.push(note.clone());
            } else {
                let min_pct = min_five_hour_pct.unwrap_or(20.0).round() as i64;
                parts.push(format!("waits for >={min_pct}%"));
            }
        } else {
            let min_pct = min_five_hour_pct.unwrap_or(20.0).round() as i64;
            parts.push(format!("waits for >={min_pct}%"));
        }
        return parts.join(" · ");
    }
    if let Some(next) = &job.next_run_at
        && matches!(
            job.status,
            ScheduleJobStatus::Scheduled | ScheduleJobStatus::Paused
        )
    {
        let rel = format_relative_time_from_now(next, now);
        return match format_clock_time(next) {
            Some(clock) => format!("{rel} ({clock})"),
            None => rel,
        };
    }
    if job.status == ScheduleJobStatus::Paused {
        return format!("Paused · {}", format_trigger_summary(&job.trigger));
    }
    if let Some(last) = &job.last_run_at {
        return format!(
            "{} · {}",
            job.status.label(),
            format_relative_time_from_now(last, now)
        );
    }
    format_trigger_summary(&job.trigger)
}

pub fn format_action_summary(action: &ScheduleAction) -> String {
    match action {
        ScheduleAction::NewSession { cwd, agent, .. } => {
            let folder = cwd
                .split(['/', '\\'])
                .rfind(|s| !s.is_empty())
                .unwrap_or(cwd.as_str());
            format!("New {} in {folder}", agent.label())
        }
        ScheduleAction::FollowUp { session_id, .. } => {
            let short: String = session_id.chars().take(12).collect();
            format!("Follow-up · {short}")
        }
        ScheduleAction::Shell { command, .. } => {
            let short: String = command.trim().chars().take(48).collect();
            format!("Shell · {short}")
        }
    }
}

pub fn format_datetime_local_input(dt: DateTime<Local>) -> String {
    dt.format("%Y-%m-%dT%H:%M").to_string()
}

pub fn format_iso_to_local_input(iso: &str) -> String {
    DateTime::parse_from_rfc3339(iso)
        .map(|dt| format_datetime_local_input(dt.with_timezone(&Local)))
        .unwrap_or_else(|_| iso.to_string())
}

pub fn add_minutes_local_input(minutes: i64, now: DateTime<Local>) -> String {
    format_datetime_local_input(now + Duration::minutes(minutes))
}

pub fn tomorrow_at_local_input(hour: u32, minute: u32, now: DateTime<Local>) -> String {
    let tomorrow = now.date_naive() + Duration::days(1);
    let time = chrono::NaiveTime::from_hms_opt(hour, minute, 0).expect("valid preset time");
    let naive = tomorrow.and_time(time);
    let dt = Local
        .from_local_datetime(&naive)
        .earliest()
        .unwrap_or_else(|| now + Duration::hours(24));
    format_datetime_local_input(dt)
}

pub fn parse_datetime_local_to_iso(value: &str) -> Option<String> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Ok(dt) = DateTime::parse_from_rfc3339(trimmed) {
        return Some(dt.with_timezone(&Utc).to_rfc3339());
    }
    for fmt in [
        "%Y-%m-%dT%H:%M",
        "%Y-%m-%d %H:%M",
        "%Y-%m-%dT%H:%M:%S",
        "%Y-%m-%d %H:%M:%S",
    ] {
        if let Ok(naive) = NaiveDateTime::parse_from_str(trimmed, fmt) {
            let dt = Local.from_local_datetime(&naive).earliest()?;
            return Some(dt.with_timezone(&Utc).to_rfc3339());
        }
    }
    None
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SchedulesTab {
    Active,
    Paused,
    History,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DetailTab {
    Config,
    Runs,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TriggerKind {
    QuotaReady,
    At,
    Interval,
    Cron,
}

impl TriggerKind {
    pub const ALL: [Self; 4] = [Self::QuotaReady, Self::At, Self::Interval, Self::Cron];

    pub fn label(self) -> &'static str {
        match self {
            Self::QuotaReady => "Quota reset",
            Self::At => "At time",
            Self::Interval => "Interval",
            Self::Cron => "Cron",
        }
    }

    pub fn default_missed_policy(self) -> ScheduleMissedPolicy {
        match self {
            Self::At => ScheduleMissedPolicy::RunNow,
            Self::Interval | Self::Cron | Self::QuotaReady => ScheduleMissedPolicy::Skip,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ActionKind {
    NewSession,
    FollowUp,
    Shell,
}

impl ActionKind {
    pub const ALL: [Self; 3] = [Self::NewSession, Self::FollowUp, Self::Shell];

    pub fn label(self) -> &'static str {
        match self {
            Self::NewSession => "New chat",
            Self::FollowUp => "Follow-up",
            Self::Shell => "Shell",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum IntervalUnit {
    Minutes,
    Hours,
}

impl IntervalUnit {
    pub fn label(self) -> &'static str {
        match self {
            Self::Minutes => "minutes",
            Self::Hours => "hours",
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum ScheduleModalView {
    Manager,
    Create,
    Detail { job_id: String },
}

#[derive(Debug, Clone)]
pub struct ScheduleForm {
    pub name: String,
    pub trigger_kind: TriggerKind,
    pub action_kind: ActionKind,
    pub missed_policy: ScheduleMissedPolicy,
    pub missed_policy_touched: bool,
    // Trigger: at
    pub at_input: String,
    // Trigger: interval
    pub interval_value: String,
    pub interval_unit: IntervalUnit,
    // Trigger: cron
    pub cron_expression: String,
    pub cron_timezone: String,
    // Trigger: quota_ready
    pub quota_bucket: String,
    pub min_five_hour_pct: String,
    pub require_weekly_available: bool,
    pub wait_for_reset: bool,
    // Action: new_session
    pub cwd: String,
    pub agent: AgentType,
    pub prompt: String,
    pub model: String,
    pub effort: Option<EffortLevel>,
    pub permission_mode: ClaudePermissionMode,
    pub safe_mode: bool,
    pub worktree: bool,
    pub browser_tools: bool,
    pub disable_skills: bool,
    pub billing_mode: Option<NativeBillingMode>,
    // Action: follow_up
    pub session_id: String,
    // Action: shell
    pub shell_command: String,
    pub shell_timeout_ms: String,
}

impl ScheduleForm {
    pub fn new_default(cwd: String, agent: AgentType) -> Self {
        let trigger_kind = TriggerKind::At;
        Self {
            name: String::new(),
            trigger_kind,
            action_kind: ActionKind::NewSession,
            missed_policy: trigger_kind.default_missed_policy(),
            missed_policy_touched: false,
            at_input: add_minutes_local_input(30, Local::now()),
            interval_value: "60".to_string(),
            interval_unit: IntervalUnit::Minutes,
            cron_expression: "0 9 * * 1-5".to_string(),
            cron_timezone: String::new(),
            quota_bucket: quota_bucket_for_agent(agent, None),
            min_five_hour_pct: "20".to_string(),
            require_weekly_available: true,
            wait_for_reset: true,
            cwd,
            agent,
            prompt: String::new(),
            model: String::new(),
            effort: None,
            permission_mode: ClaudePermissionMode::Auto,
            safe_mode: false,
            worktree: false,
            browser_tools: false,
            disable_skills: false,
            billing_mode: None,
            session_id: String::new(),
            shell_command: String::new(),
            shell_timeout_ms: String::new(),
        }
    }

    pub fn from_job(job: &ScheduleJob) -> Self {
        let mut form = Self::new_default(String::new(), AgentType::Agy);
        form.name = job.name.clone();
        form.missed_policy = job.missed_policy;
        form.missed_policy_touched = true;
        match &job.trigger {
            ScheduleTrigger::At { run_at } => {
                form.trigger_kind = TriggerKind::At;
                form.at_input = format_iso_to_local_input(run_at);
            }
            ScheduleTrigger::Interval { every_ms } => {
                form.trigger_kind = TriggerKind::Interval;
                let mins = (*every_ms as f64 / 60_000.0).round().max(1.0) as u64;
                if mins >= 60 && mins.is_multiple_of(60) {
                    form.interval_value = (mins / 60).to_string();
                    form.interval_unit = IntervalUnit::Hours;
                } else {
                    form.interval_value = mins.to_string();
                    form.interval_unit = IntervalUnit::Minutes;
                }
            }
            ScheduleTrigger::Cron {
                expression,
                timezone,
            } => {
                form.trigger_kind = TriggerKind::Cron;
                form.cron_expression = expression.clone();
                form.cron_timezone = timezone.clone().unwrap_or_default();
            }
            ScheduleTrigger::QuotaReady {
                bucket,
                min_five_hour_pct,
                require_weekly_available,
                wait_for_reset,
            } => {
                form.trigger_kind = TriggerKind::QuotaReady;
                form.quota_bucket = bucket.clone();
                form.min_five_hour_pct = min_five_hour_pct
                    .map(|v| format!("{}", v.round() as i64))
                    .unwrap_or_else(|| "20".to_string());
                form.require_weekly_available = require_weekly_available.unwrap_or(true);
                form.wait_for_reset = wait_for_reset.unwrap_or(true);
            }
        }
        match &job.action {
            ScheduleAction::NewSession {
                cwd,
                agent,
                prompt,
                model,
                effort,
                permission_mode,
                safe_mode,
                worktree,
                browser_tools,
                disable_skills,
                billing_mode,
            } => {
                form.action_kind = ActionKind::NewSession;
                form.cwd = cwd.clone();
                form.agent = *agent;
                form.prompt = prompt.clone();
                form.model = model.clone().unwrap_or_default();
                form.effort = *effort;
                form.permission_mode = permission_mode.unwrap_or(ClaudePermissionMode::Auto);
                form.safe_mode = safe_mode.unwrap_or(false);
                form.worktree = worktree.unwrap_or(false);
                form.browser_tools = browser_tools.unwrap_or(false);
                form.disable_skills = disable_skills.unwrap_or(false);
                form.billing_mode = *billing_mode;
            }
            ScheduleAction::FollowUp { session_id, prompt } => {
                form.action_kind = ActionKind::FollowUp;
                form.session_id = session_id.clone();
                form.prompt = prompt.clone();
            }
            ScheduleAction::Shell {
                cwd,
                command,
                timeout_ms,
            } => {
                form.action_kind = ActionKind::Shell;
                form.cwd = cwd.clone();
                form.shell_command = command.clone();
                form.shell_timeout_ms = timeout_ms.map(|v| v.to_string()).unwrap_or_default();
            }
        }
        form
    }

    pub fn set_trigger_kind(&mut self, kind: TriggerKind) {
        self.trigger_kind = kind;
        if !self.missed_policy_touched {
            self.missed_policy = kind.default_missed_policy();
        }
    }

    pub fn build_create_request(&self) -> Result<CreateScheduleRequest, String> {
        let name = self.name.trim();
        let trigger = self.build_trigger()?;
        let action = self.build_action()?;
        let effective_name = if name.is_empty() {
            derive_default_name(&action)
        } else {
            name.to_string()
        };
        Ok(CreateScheduleRequest {
            name: effective_name,
            trigger,
            action,
            missed_policy: Some(self.missed_policy),
        })
    }

    pub fn build_update_request(&self) -> Result<UpdateScheduleRequest, String> {
        let name = self.name.trim();
        if name.is_empty() {
            return Err("Schedule name is required.".to_string());
        }
        Ok(UpdateScheduleRequest {
            name: Some(name.to_string()),
            trigger: Some(self.build_trigger()?),
            action: Some(self.build_action()?),
            missed_policy: Some(self.missed_policy),
        })
    }

    fn build_trigger(&self) -> Result<ScheduleTrigger, String> {
        match self.trigger_kind {
            TriggerKind::At => {
                let run_at = parse_datetime_local_to_iso(&self.at_input).ok_or_else(|| {
                    "Enter a valid date/time (e.g. YYYY-MM-DD HH:MM or RFC 3339).".to_string()
                })?;
                Ok(ScheduleTrigger::At { run_at })
            }
            TriggerKind::Interval => {
                let value: u64 = self
                    .interval_value
                    .trim()
                    .parse()
                    .map_err(|_| "Interval must be a positive whole number.".to_string())?;
                if value == 0 {
                    return Err("Interval must be greater than 0.".to_string());
                }
                let mins = match self.interval_unit {
                    IntervalUnit::Minutes => value,
                    IntervalUnit::Hours => value.saturating_mul(60),
                };
                Ok(ScheduleTrigger::Interval {
                    every_ms: mins.saturating_mul(60_000),
                })
            }
            TriggerKind::Cron => {
                let expression = self.cron_expression.trim();
                let parts = expression.split_whitespace().count();
                if parts != 5 {
                    return Err("Cron expression must have 5 space-separated fields.".to_string());
                }
                let tz = self.cron_timezone.trim();
                Ok(ScheduleTrigger::Cron {
                    expression: expression.to_string(),
                    timezone: (!tz.is_empty()).then(|| tz.to_string()),
                })
            }
            TriggerKind::QuotaReady => {
                let bucket = self.quota_bucket.trim();
                if bucket.is_empty() {
                    return Err("Quota bucket is required.".to_string());
                }
                let min_pct_raw = self.min_five_hour_pct.trim();
                let min_five_hour_pct = if min_pct_raw.is_empty() {
                    Some(20.0)
                } else {
                    let parsed: f64 = min_pct_raw
                        .parse()
                        .map_err(|_| "Minimum 5h quota % must be a number.".to_string())?;
                    if !(0.0..=100.0).contains(&parsed) {
                        return Err("Minimum 5h quota % must be between 0 and 100.".to_string());
                    }
                    Some(parsed)
                };
                Ok(ScheduleTrigger::QuotaReady {
                    bucket: bucket.to_string(),
                    min_five_hour_pct,
                    require_weekly_available: Some(self.require_weekly_available),
                    wait_for_reset: Some(self.wait_for_reset),
                })
            }
        }
    }

    fn build_action(&self) -> Result<ScheduleAction, String> {
        match self.action_kind {
            ActionKind::NewSession => {
                let cwd = self.cwd.trim();
                if cwd.is_empty() {
                    return Err("Working directory is required.".to_string());
                }
                let prompt = self.prompt.trim();
                if prompt.is_empty() {
                    return Err("Prompt is required.".to_string());
                }
                let model = self.model.trim();
                Ok(ScheduleAction::NewSession {
                    cwd: cwd.to_string(),
                    agent: self.agent,
                    prompt: prompt.to_string(),
                    model: (!model.is_empty()).then(|| model.to_string()),
                    effort: self.effort,
                    permission_mode: Some(self.permission_mode),
                    safe_mode: self.safe_mode.then_some(true),
                    worktree: self.worktree.then_some(true),
                    browser_tools: self.browser_tools.then_some(true),
                    disable_skills: self.disable_skills.then_some(true),
                    billing_mode: if self.agent == AgentType::Native {
                        self.billing_mode
                    } else {
                        None
                    },
                })
            }
            ActionKind::FollowUp => {
                let session_id = self.session_id.trim();
                if session_id.is_empty() {
                    return Err("Session ID is required for follow-up.".to_string());
                }
                let prompt = self.prompt.trim();
                if prompt.is_empty() {
                    return Err("Prompt is required.".to_string());
                }
                Ok(ScheduleAction::FollowUp {
                    session_id: session_id.to_string(),
                    prompt: prompt.to_string(),
                })
            }
            ActionKind::Shell => {
                let cwd = self.cwd.trim();
                if cwd.is_empty() {
                    return Err("Working directory is required.".to_string());
                }
                let command = self.shell_command.trim();
                if command.is_empty() {
                    return Err("Shell command is required.".to_string());
                }
                let timeout_raw = self.shell_timeout_ms.trim();
                let timeout_ms = if timeout_raw.is_empty() {
                    None
                } else {
                    let v: u64 = timeout_raw
                        .parse()
                        .map_err(|_| "Timeout (ms) must be a positive integer.".to_string())?;
                    if v == 0 {
                        return Err("Timeout (ms) must be greater than 0.".to_string());
                    }
                    Some(v)
                };
                Ok(ScheduleAction::Shell {
                    cwd: cwd.to_string(),
                    command: command.to_string(),
                    timeout_ms,
                })
            }
        }
    }
}

fn derive_default_name(action: &ScheduleAction) -> String {
    let raw = match action {
        ScheduleAction::NewSession { prompt, .. } | ScheduleAction::FollowUp { prompt, .. } => {
            prompt.lines().next().unwrap_or("Scheduled chat").trim()
        }
        ScheduleAction::Shell { command, .. } => {
            command.lines().next().unwrap_or("Scheduled command").trim()
        }
    };
    let clipped: String = raw.chars().take(48).collect();
    if clipped.is_empty() {
        "Scheduled job".to_string()
    } else {
        clipped
    }
}

#[derive(Debug)]
pub enum ScheduleAppAction {
    StreamEvent(ScheduleStreamEvent),
    ListLoaded(Result<Vec<ScheduleJob>, String>),
    RunsLoaded {
        job_id: String,
        result: Result<Vec<ScheduleRun>, String>,
    },
    Created(Result<ScheduleJob, String>),
    Updated(Result<ScheduleJob, String>),
    Deleted {
        id: String,
        result: Result<(), String>,
    },
    Toggled(Result<ScheduleJob, String>),
    RanNow {
        id: String,
        result: Result<ScheduleRun, String>,
    },
}

#[derive(Debug, Clone)]
pub struct SchedulesState {
    pub jobs: Vec<ScheduleJob>,
    pub runs_by_job: HashMap<String, Vec<ScheduleRun>>,
    pub runs_loading: bool,
    pub runs_error: Option<String>,
    pub sidebar_open: bool,
    pub view: ScheduleModalView,
    pub tab: SchedulesTab,
    pub detail_tab: DetailTab,
    pub form: ScheduleForm,
    pub form_error: Option<String>,
    pub busy: bool,
    pub confirm_delete_id: Option<String>,
    pub notice: Option<String>,
    pub error: Option<String>,
}

impl Default for SchedulesState {
    fn default() -> Self {
        Self {
            jobs: Vec::new(),
            runs_by_job: HashMap::new(),
            runs_loading: false,
            runs_error: None,
            sidebar_open: true,
            view: ScheduleModalView::Manager,
            tab: SchedulesTab::Active,
            detail_tab: DetailTab::Config,
            form: ScheduleForm::new_default(String::new(), AgentType::Agy),
            form_error: None,
            busy: false,
            confirm_delete_id: None,
            notice: None,
            error: None,
        }
    }
}

impl SchedulesState {
    pub fn reset_for_connection(&mut self) {
        self.jobs.clear();
        self.runs_by_job.clear();
        self.runs_loading = false;
        self.runs_error = None;
        self.form_error = None;
        self.busy = false;
        self.confirm_delete_id = None;
        self.notice = None;
        self.error = None;
    }

    pub fn upsert_job(&mut self, job: ScheduleJob) {
        if let Some(existing) = self.jobs.iter_mut().find(|j| j.id == job.id) {
            *existing = job;
        } else {
            self.jobs.push(job);
        }
        self.sort_jobs();
    }

    pub fn upsert_run(&mut self, run: ScheduleRun) {
        let list = self.runs_by_job.entry(run.job_id.clone()).or_default();
        if let Some(existing) = list.iter_mut().find(|r| r.id == run.id) {
            *existing = run;
        } else {
            list.push(run);
        }
        list.sort_by(|a, b| b.triggered_at.cmp(&a.triggered_at));
    }

    fn sort_jobs(&mut self) {
        self.jobs.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
    }

    pub fn job_by_id(&self, id: &str) -> Option<&ScheduleJob> {
        self.jobs.iter().find(|j| j.id == id)
    }

    pub fn sidebar_jobs(&self) -> Vec<&ScheduleJob> {
        self.jobs
            .iter()
            .filter(|j| j.status.is_active() || j.status == ScheduleJobStatus::Paused)
            .collect()
    }

    pub fn jobs_for_tab(&self, tab: SchedulesTab) -> Vec<&ScheduleJob> {
        self.jobs
            .iter()
            .filter(|j| match tab {
                SchedulesTab::Active => j.status.is_active(),
                SchedulesTab::Paused => j.status == ScheduleJobStatus::Paused,
                SchedulesTab::History => j.status.is_history(),
            })
            .collect()
    }

    pub fn tab_counts(&self) -> (usize, usize, usize) {
        let mut active = 0;
        let mut paused = 0;
        let mut history = 0;
        for j in &self.jobs {
            if j.status.is_active() {
                active += 1;
            } else if j.status == ScheduleJobStatus::Paused {
                paused += 1;
            } else if j.status.is_history() {
                history += 1;
            }
        }
        (active, paused, history)
    }
}

impl TillrApp {
    pub fn fetch_schedules(&self) {
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        let repaint = self.repaint_ctx.clone();
        self.rt.spawn(async move {
            let result = client.list_schedules().await.map_err(|e| e.to_string());
            Self::send_action(
                &tx,
                &repaint,
                AppAction::Schedule(ScheduleAppAction::ListLoaded(result)),
            );
        });
    }

    pub fn fetch_schedule_runs(&mut self, job_id: String) {
        self.schedules.runs_loading = true;
        self.schedules.runs_error = None;
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        let repaint = self.repaint_ctx.clone();
        self.rt.spawn(async move {
            let result = client
                .list_schedule_runs(&job_id)
                .await
                .map_err(|e| e.to_string());
            Self::send_action(
                &tx,
                &repaint,
                AppAction::Schedule(ScheduleAppAction::RunsLoaded { job_id, result }),
            );
        });
    }

    pub fn open_schedules_manager(&mut self) {
        self.schedules.view = ScheduleModalView::Manager;
        self.schedules.form_error = None;
        self.schedules.error = None;
        self.schedules.notice = None;
        self.schedules.confirm_delete_id = None;
        self.modal = Some(Modal::Schedules);
        self.fetch_schedules();
    }

    pub fn open_new_schedule_modal(&mut self) {
        let cwd = self.active_cwd();
        let agent = self
            .active_session
            .as_ref()
            .map_or(self.home_agent, |s| s.agent);
        self.schedules.form = ScheduleForm::new_default(cwd, agent);
        self.schedules.form_error = None;
        self.schedules.error = None;
        self.schedules.notice = None;
        self.schedules.confirm_delete_id = None;
        self.schedules.view = ScheduleModalView::Create;
        self.modal = Some(Modal::Schedules);
    }

    pub fn open_new_schedule_from_composer(&mut self, quota_reset_bucket: Option<String>) {
        let draft = self.composer.trim().to_string();
        let (agent, cwd, model, effort, permission_mode) = if let Some(s) = &self.active_session {
            (
                s.agent,
                s.cwd.clone(),
                s.model.clone(),
                s.effort,
                self.launch_opts.effective_permission_mode(),
            )
        } else {
            let agent = self.home_agent;
            (
                agent,
                self.active_cwd(),
                self.launch_opts.model_for(agent).map(str::to_string),
                self.launch_opts.effort,
                self.launch_opts.effective_permission_mode(),
            )
        };
        let mut form = ScheduleForm::new_default(cwd, agent);
        form.prompt = draft;
        form.model = model.unwrap_or_default();
        form.effort = effort;
        form.permission_mode = permission_mode;
        form.safe_mode = self.launch_opts.safe_mode;
        form.worktree = self.launch_opts.worktree;
        form.browser_tools = self.launch_opts.chrome;
        form.disable_skills = self.launch_opts.disable_skills;
        form.billing_mode = self.native_billing_choice;
        if let Some(s) = &self.active_session {
            form.action_kind = ActionKind::FollowUp;
            form.session_id = s.session_id.clone();
        } else {
            form.action_kind = ActionKind::NewSession;
        }
        if let Some(bucket) = quota_reset_bucket {
            form.set_trigger_kind(TriggerKind::QuotaReady);
            form.quota_bucket = bucket;
            form.min_five_hour_pct = "20".to_string();
            form.require_weekly_available = true;
            form.wait_for_reset = true;
        } else {
            form.set_trigger_kind(TriggerKind::At);
            form.at_input = add_minutes_local_input(30, Local::now());
        }
        self.schedules.form = form;
        self.schedules.form_error = None;
        self.schedules.error = None;
        self.schedules.notice = None;
        self.schedules.confirm_delete_id = None;
        self.schedules.view = ScheduleModalView::Create;
        self.modal = Some(Modal::Schedules);
    }

    pub fn open_schedule_detail(&mut self, job_id: &str, tab: DetailTab) {
        let Some(job) = self.schedules.job_by_id(job_id).cloned() else {
            return;
        };
        self.schedules.form = ScheduleForm::from_job(&job);
        self.schedules.form_error = None;
        self.schedules.error = None;
        self.schedules.notice = None;
        self.schedules.confirm_delete_id = None;
        self.schedules.detail_tab = tab;
        self.schedules.view = ScheduleModalView::Detail {
            job_id: job.id.clone(),
        };
        self.modal = Some(Modal::Schedules);
        self.fetch_schedule_runs(job.id);
    }

    pub fn submit_schedule_form(&mut self) {
        if self.schedules.busy {
            return;
        }
        self.schedules.form_error = None;
        match self.schedules.view.clone() {
            ScheduleModalView::Create => {
                let req = match self.schedules.form.build_create_request() {
                    Ok(r) => r,
                    Err(e) => {
                        self.schedules.form_error = Some(e);
                        return;
                    }
                };
                self.schedules.busy = true;
                let client = self.client.clone();
                let tx = self.action_tx.clone();
                let repaint = self.repaint_ctx.clone();
                self.rt.spawn(async move {
                    let result = client
                        .create_schedule(&req)
                        .await
                        .map_err(|e| e.to_string());
                    Self::send_action(
                        &tx,
                        &repaint,
                        AppAction::Schedule(ScheduleAppAction::Created(result)),
                    );
                });
            }
            ScheduleModalView::Detail { job_id } => {
                let req = match self.schedules.form.build_update_request() {
                    Ok(r) => r,
                    Err(e) => {
                        self.schedules.form_error = Some(e);
                        return;
                    }
                };
                self.schedules.busy = true;
                let client = self.client.clone();
                let tx = self.action_tx.clone();
                let repaint = self.repaint_ctx.clone();
                self.rt.spawn(async move {
                    let result = client
                        .update_schedule(&job_id, &req)
                        .await
                        .map_err(|e| e.to_string());
                    Self::send_action(
                        &tx,
                        &repaint,
                        AppAction::Schedule(ScheduleAppAction::Updated(result)),
                    );
                });
            }
            ScheduleModalView::Manager => {}
        }
    }

    pub fn pause_schedule(&mut self, id: String) {
        if self.schedules.busy {
            return;
        }
        self.schedules.busy = true;
        self.schedules.error = None;
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        let repaint = self.repaint_ctx.clone();
        self.rt.spawn(async move {
            let result = client.pause_schedule(&id).await.map_err(|e| e.to_string());
            Self::send_action(
                &tx,
                &repaint,
                AppAction::Schedule(ScheduleAppAction::Toggled(result)),
            );
        });
    }

    pub fn resume_schedule(&mut self, id: String) {
        if self.schedules.busy {
            return;
        }
        self.schedules.busy = true;
        self.schedules.error = None;
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        let repaint = self.repaint_ctx.clone();
        self.rt.spawn(async move {
            let result = client.resume_schedule(&id).await.map_err(|e| e.to_string());
            Self::send_action(
                &tx,
                &repaint,
                AppAction::Schedule(ScheduleAppAction::Toggled(result)),
            );
        });
    }

    pub fn run_schedule_now(&mut self, id: String) {
        if self.schedules.busy {
            return;
        }
        self.schedules.busy = true;
        self.schedules.error = None;
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        let repaint = self.repaint_ctx.clone();
        self.rt.spawn(async move {
            let result = client.run_schedule(&id).await.map_err(|e| e.to_string());
            Self::send_action(
                &tx,
                &repaint,
                AppAction::Schedule(ScheduleAppAction::RanNow { id, result }),
            );
        });
    }

    pub fn delete_schedule(&mut self, id: String) {
        if self.schedules.busy {
            return;
        }
        self.schedules.busy = true;
        self.schedules.error = None;
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        let repaint = self.repaint_ctx.clone();
        self.rt.spawn(async move {
            let result = client.delete_schedule(&id).await.map_err(|e| e.to_string());
            Self::send_action(
                &tx,
                &repaint,
                AppAction::Schedule(ScheduleAppAction::Deleted { id, result }),
            );
        });
    }

    pub fn open_schedule_run_session(&mut self, session_id: String, job: Option<&ScheduleJob>) {
        if self
            .active_session
            .as_ref()
            .is_some_and(|s| s.session_id == session_id)
        {
            self.modal = None;
            return;
        }
        let (agent, cwd, title, model, effort, billing_mode) =
            match job.map(|j| (&j.name, &j.action)) {
                Some((
                    name,
                    ScheduleAction::NewSession {
                        cwd,
                        agent,
                        model,
                        effort,
                        billing_mode,
                        ..
                    },
                )) => (
                    *agent,
                    cwd.clone(),
                    name.clone(),
                    model.clone(),
                    *effort,
                    *billing_mode,
                ),
                _ => (
                    self.home_agent,
                    self.active_cwd(),
                    job.map(|j| j.name.clone())
                        .unwrap_or_else(|| "Scheduled session".to_string()),
                    None,
                    None,
                    None,
                ),
            };
        self.switch_to_session_by_id(
            session_id,
            agent,
            cwd,
            title.clone(),
            model,
            effort,
            billing_mode,
        );
        self.status_text = format!("Opened scheduled session: {title}");
    }

    pub fn active_composer_depleted_quota(&self) -> Option<DepletedQuotaInfo> {
        let (agent, model) = if let Some(s) = &self.active_session {
            (s.agent, s.model.as_deref())
        } else {
            (self.home_agent, self.launch_opts.model_for(self.home_agent))
        };
        get_depleted_quota(agent, self.quota.as_ref(), model)
    }

    pub fn handle_schedule_action(&mut self, action: ScheduleAppAction) {
        match action {
            ScheduleAppAction::StreamEvent(ev) => match ev {
                ScheduleStreamEvent::Snapshot { jobs } => {
                    self.schedules.jobs = jobs;
                    self.schedules.sort_jobs();
                }
                ScheduleStreamEvent::JobUpdated { job } => {
                    self.schedules.upsert_job(*job);
                }
                ScheduleStreamEvent::JobDeleted { id } => {
                    self.schedules.jobs.retain(|j| j.id != id);
                    self.schedules.runs_by_job.remove(&id);
                    if self.schedules.confirm_delete_id.as_deref() == Some(&id) {
                        self.schedules.confirm_delete_id = None;
                    }
                    if matches!(&self.schedules.view, ScheduleModalView::Detail { job_id } if job_id == &id)
                    {
                        self.schedules.view = ScheduleModalView::Manager;
                    }
                }
                ScheduleStreamEvent::RunUpdated { run } => {
                    self.schedules.upsert_run(run);
                }
            },
            ScheduleAppAction::ListLoaded(res) => match res {
                Ok(jobs) => {
                    self.schedules.jobs = jobs;
                    self.schedules.sort_jobs();
                    self.schedules.error = None;
                }
                Err(e) => {
                    self.schedules.error = Some(e);
                }
            },
            ScheduleAppAction::RunsLoaded { job_id, result } => {
                self.schedules.runs_loading = false;
                match result {
                    Ok(mut runs) => {
                        runs.sort_by(|a, b| b.triggered_at.cmp(&a.triggered_at));
                        self.schedules.runs_by_job.insert(job_id, runs);
                        self.schedules.runs_error = None;
                    }
                    Err(e) => {
                        self.schedules.runs_error = Some(e);
                    }
                }
            }
            ScheduleAppAction::Created(res) => {
                self.schedules.busy = false;
                match res {
                    Ok(job) => {
                        let name = job.name.clone();
                        let id = job.id.clone();
                        self.schedules.upsert_job(job);
                        self.schedules.notice = Some(format!("Scheduled \"{name}\""));
                        self.schedules.form_error = None;
                        self.schedules.tab = SchedulesTab::Active;
                        self.schedules.view = ScheduleModalView::Manager;
                        self.status_text = format!("Scheduled \"{name}\"");
                        self.fetch_schedule_runs(id);
                    }
                    Err(e) => {
                        self.schedules.form_error = Some(e);
                    }
                }
            }
            ScheduleAppAction::Updated(res) => {
                self.schedules.busy = false;
                match res {
                    Ok(job) => {
                        let name = job.name.clone();
                        self.schedules.form = ScheduleForm::from_job(&job);
                        self.schedules.upsert_job(job);
                        self.schedules.notice = Some(format!("Saved \"{name}\""));
                        self.schedules.form_error = None;
                    }
                    Err(e) => {
                        self.schedules.form_error = Some(e);
                    }
                }
            }
            ScheduleAppAction::Deleted { id, result } => {
                self.schedules.busy = false;
                self.schedules.confirm_delete_id = None;
                match result {
                    Ok(()) => {
                        self.schedules.jobs.retain(|j| j.id != id);
                        self.schedules.runs_by_job.remove(&id);
                        if matches!(&self.schedules.view, ScheduleModalView::Detail { job_id } if job_id == &id)
                        {
                            self.schedules.view = ScheduleModalView::Manager;
                        }
                        self.schedules.notice = Some("Schedule deleted.".to_string());
                    }
                    Err(e) => {
                        self.schedules.error = Some(e);
                    }
                }
            }
            ScheduleAppAction::Toggled(result) => {
                self.schedules.busy = false;
                match result {
                    Ok(job) => {
                        let status = job.status.label();
                        self.schedules.upsert_job(job);
                        self.schedules.notice = Some(format!("Schedule is now {status}."));
                    }
                    Err(e) => {
                        self.schedules.error = Some(e);
                    }
                }
            }
            ScheduleAppAction::RanNow { id, result } => {
                self.schedules.busy = false;
                match result {
                    Ok(run) => {
                        self.schedules.upsert_run(run);
                        self.schedules.notice = Some("Run triggered.".to_string());
                        if matches!(&self.schedules.view, ScheduleModalView::Detail { job_id } if job_id == &id)
                        {
                            self.schedules.detail_tab = DetailTab::Runs;
                        }
                        self.fetch_schedules();
                    }
                    Err(e) => {
                        self.schedules.error = Some(e);
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::{NotificationItem, NotificationKind, QuotaBreakdown};

    fn sample_quota(agy_5h: Option<f64>, claude_5h: Option<f64>) -> QuotaResponse {
        QuotaResponse {
            agy: AgentQuota {
                five_hour_remaining: agy_5h,
                weekly_remaining: Some(50.0),
                five_hour_resets: Some("2026-12-27T15:00:00Z".into()),
                weekly_resets: Some("2027-01-01T00:00:00Z".into()),
                secondary: Some(QuotaBreakdown {
                    label: "Claude".into(),
                    five_hour_remaining: Some(0.0),
                    weekly_remaining: Some(40.0),
                    five_hour_resets: Some("2026-12-27T16:30:00Z".into()),
                    weekly_resets: None,
                }),
                updated_at: String::new(),
                error: None,
            },
            claude: AgentQuota {
                five_hour_remaining: claude_5h,
                weekly_remaining: Some(0.0),
                five_hour_resets: Some("2026-12-27T14:00:00Z".into()),
                weekly_resets: Some("2027-01-02T00:00:00Z".into()),
                secondary: None,
                updated_at: String::new(),
                error: None,
            },
        }
    }

    #[test]
    fn trigger_and_action_serde_roundtrip() {
        let triggers = vec![
            ScheduleTrigger::At {
                run_at: "2026-12-28T09:00:00Z".into(),
            },
            ScheduleTrigger::Interval {
                every_ms: 3_600_000,
            },
            ScheduleTrigger::Cron {
                expression: "0 9 * * 1-5".into(),
                timezone: Some("Europe/Rome".into()),
            },
            ScheduleTrigger::QuotaReady {
                bucket: "agy:gemini".into(),
                min_five_hour_pct: Some(25.0),
                require_weekly_available: Some(true),
                wait_for_reset: Some(true),
            },
        ];
        for tr in triggers {
            let v = serde_json::to_value(&tr).unwrap();
            let decoded: ScheduleTrigger = serde_json::from_value(v).unwrap();
            assert_eq!(decoded, tr);
        }

        let actions = vec![
            ScheduleAction::NewSession {
                cwd: "/tmp/proj".into(),
                agent: AgentType::Claude,
                prompt: "Check CI".into(),
                model: Some("sonnet".into()),
                effort: Some(EffortLevel::High),
                permission_mode: Some(ClaudePermissionMode::Auto),
                safe_mode: Some(true),
                worktree: None,
                browser_tools: Some(false),
                disable_skills: Some(true),
                billing_mode: None,
            },
            ScheduleAction::FollowUp {
                session_id: "sess-123".into(),
                prompt: "Continue".into(),
            },
            ScheduleAction::Shell {
                cwd: "/tmp/proj".into(),
                command: "cargo test".into(),
                timeout_ms: Some(30_000),
            },
        ];
        for act in actions {
            let v = serde_json::to_value(&act).unwrap();
            let decoded: ScheduleAction = serde_json::from_value(v).unwrap();
            assert_eq!(decoded, act);
        }

        let v = serde_json::to_value(ScheduleTrigger::At {
            run_at: "2026-12-28T09:00:00Z".into(),
        })
        .unwrap();
        assert_eq!(v["kind"], "at");
        assert_eq!(v["runAt"], "2026-12-28T09:00:00Z");

        let v = serde_json::to_value(ScheduleTrigger::QuotaReady {
            bucket: "claude".into(),
            min_five_hour_pct: Some(20.0),
            require_weekly_available: Some(true),
            wait_for_reset: Some(true),
        })
        .unwrap();
        assert_eq!(v["kind"], "quota_ready");
        assert_eq!(v["minFiveHourPct"], 20.0);
        assert_eq!(v["requireWeeklyAvailable"], true);
        assert_eq!(v["waitForReset"], true);
    }

    #[test]
    fn job_run_requests_and_stream_events_deserialize() {
        let job_json = r#"{
            "id": "job-1",
            "name": "Morning CI",
            "trigger": { "kind": "cron", "expression": "30 8 * * *", "timezone": "UTC" },
            "action": {
                "kind": "new_session",
                "cwd": "/repo",
                "agent": "claude",
                "prompt": "Summarize failures",
                "permissionMode": "auto"
            },
            "missedPolicy": "skip",
            "status": "waiting_quota",
            "createdAt": "2026-12-27T08:00:00Z",
            "updatedAt": "2026-12-27T08:05:00Z",
            "nextRunAt": "2026-12-28T08:30:00Z",
            "quotaStatus": {
                "remainingFiveHourPct": 0,
                "remainingWeeklyPct": 80,
                "resetsAt": "2026-12-27T11:00:00Z",
                "note": "Waiting for reset"
            },
            "runCount": 2
        }"#;
        let job: ScheduleJob = serde_json::from_str(job_json).unwrap();
        assert_eq!(job.id, "job-1");
        assert_eq!(job.status, ScheduleJobStatus::WaitingQuota);
        assert_eq!(job.missed_policy, ScheduleMissedPolicy::Skip);
        assert_eq!(job.run_count, 2);
        assert_eq!(
            job.quota_status.as_ref().unwrap().remaining_five_hour_pct,
            Some(0.0)
        );

        let run_json = r#"{
            "id": "run-1",
            "jobId": "job-1",
            "status": "completed",
            "triggeredAt": "2026-12-27T08:30:00Z",
            "completedAt": "2026-12-27T08:30:05Z",
            "triggerReason": "cron",
            "sessionId": "sess-9",
            "exitCode": 0,
            "output": "all green"
        }"#;
        let run: ScheduleRun = serde_json::from_str(run_json).unwrap();
        assert_eq!(run.status, ScheduleRunStatus::Completed);
        assert_eq!(run.session_id.as_deref(), Some("sess-9"));
        assert_eq!(run.exit_code, Some(0));

        let create_req = CreateScheduleRequest {
            name: "Run later".into(),
            trigger: ScheduleTrigger::At {
                run_at: "2026-12-27T12:00:00Z".into(),
            },
            action: ScheduleAction::FollowUp {
                session_id: "s1".into(),
                prompt: "go".into(),
            },
            missed_policy: Some(ScheduleMissedPolicy::RunNow),
        };
        let cv = serde_json::to_value(&create_req).unwrap();
        assert_eq!(cv["missedPolicy"], "run_now");
        assert_eq!(cv["action"]["sessionId"], "s1");

        let upd_req = UpdateScheduleRequest {
            name: Some("Renamed".into()),
            ..Default::default()
        };
        assert_eq!(
            serde_json::to_value(&upd_req).unwrap(),
            serde_json::json!({ "name": "Renamed" })
        );

        let ev_snap: ScheduleStreamEvent =
            serde_json::from_str(&format!(r#"{{"type":"snapshot","jobs":[{job_json}]}}"#)).unwrap();
        assert!(matches!(ev_snap, ScheduleStreamEvent::Snapshot { jobs } if jobs.len() == 1));

        let ev_upd: ScheduleStreamEvent =
            serde_json::from_str(&format!(r#"{{"type":"job_updated","job":{job_json}}}"#)).unwrap();
        assert!(matches!(ev_upd, ScheduleStreamEvent::JobUpdated { .. }));

        let ev_del: ScheduleStreamEvent =
            serde_json::from_str(r#"{"type":"job_deleted","id":"job-1"}"#).unwrap();
        assert!(matches!(ev_del, ScheduleStreamEvent::JobDeleted { id } if id == "job-1"));

        let ev_run: ScheduleStreamEvent =
            serde_json::from_str(&format!(r#"{{"type":"run_updated","run":{run_json}}}"#)).unwrap();
        assert!(matches!(ev_run, ScheduleStreamEvent::RunUpdated { .. }));
    }

    #[test]
    fn schedule_notification_kinds_deserialize() {
        for (raw, expected) in [
            ("schedule_started", NotificationKind::ScheduleStarted),
            ("schedule_completed", NotificationKind::ScheduleCompleted),
            ("schedule_failed", NotificationKind::ScheduleFailed),
        ] {
            let json = format!(
                r#"{{
                    "id":"n1",
                    "sessionId":"s1",
                    "conversationId":null,
                    "scheduleId":"job-42",
                    "agent":"claude",
                    "projectName":"proj",
                    "cwd":"/proj",
                    "preview":"hello",
                    "kind":"{raw}",
                    "createdAt":"2026-12-27T10:00:00Z",
                    "read":false
                }}"#
            );
            let item: NotificationItem = serde_json::from_str(&json).unwrap();
            assert_eq!(item.kind, expected);
            assert_eq!(item.schedule_id.as_deref(), Some("job-42"));
        }
    }

    #[test]
    fn quota_bucket_and_depleted_detection_match_mobile() {
        assert_eq!(quota_bucket_for_agent(AgentType::Claude, None), "claude");
        assert_eq!(
            quota_bucket_for_agent(AgentType::Agy, Some("gemini-2.5-pro")),
            "agy:gemini"
        );
        assert_eq!(
            quota_bucket_for_agent(AgentType::Agy, Some("claude-sonnet-4-5")),
            "agy:claude"
        );
        assert_eq!(
            quota_bucket_for_agent(AgentType::Opencode, None),
            "agy:gemini"
        );

        let q = sample_quota(Some(45.0), Some(10.0));
        assert!(get_depleted_quota(AgentType::Agy, Some(&q), Some("gemini-pro")).is_none());
        let agy_claude =
            get_depleted_quota(AgentType::Agy, Some(&q), Some("Claude-4-Opus")).unwrap();
        assert_eq!(agy_claude.bucket, "agy:claude");
        assert_eq!(
            agy_claude.resets_at.as_deref(),
            Some("2026-12-27T16:30:00Z")
        );

        // Claude has weeklyRemaining == 0 even though 5h is 10
        let claude = get_depleted_quota(AgentType::Claude, Some(&q), None).unwrap();
        assert_eq!(claude.bucket, "claude");
        assert_eq!(claude.resets_at.as_deref(), Some("2027-01-02T00:00:00Z"));
        assert_eq!(claude.label, "Run when quota resets");

        assert!(get_depleted_quota(AgentType::Codex, Some(&q), None).is_none());
    }

    #[test]
    fn form_defaults_and_warnings() {
        let mut form = ScheduleForm::new_default("/repo".into(), AgentType::Claude);
        assert_eq!(form.permission_mode, ClaudePermissionMode::Auto);
        assert!(permission_mode_warns_unattended(form.permission_mode));
        assert!(!permission_mode_warns_unattended(
            ClaudePermissionMode::BypassPermissions
        ));
        assert!(!permission_mode_warns_unattended(
            ClaudePermissionMode::Plan
        ));

        assert_eq!(form.trigger_kind, TriggerKind::At);
        assert_eq!(form.missed_policy, ScheduleMissedPolicy::RunNow);

        form.set_trigger_kind(TriggerKind::Cron);
        assert_eq!(form.missed_policy, ScheduleMissedPolicy::Skip);
        form.set_trigger_kind(TriggerKind::Interval);
        assert_eq!(form.missed_policy, ScheduleMissedPolicy::Skip);
        form.set_trigger_kind(TriggerKind::QuotaReady);
        assert_eq!(form.missed_policy, ScheduleMissedPolicy::Skip);

        form.prompt = "Run checks".into();
        let req = form.build_create_request().unwrap();
        assert_eq!(req.name, "Run checks");
        assert_eq!(req.missed_policy, Some(ScheduleMissedPolicy::Skip));
        match req.action {
            ScheduleAction::NewSession {
                permission_mode, ..
            } => assert_eq!(permission_mode, Some(ClaudePermissionMode::Auto)),
            _ => panic!("expected NewSession"),
        }
    }

    #[test]
    fn formatting_and_grouping_helpers() {
        assert_eq!(format_duration_ms(30_000), "30s");
        assert_eq!(format_duration_ms(900_000), "15m");
        assert_eq!(format_duration_ms(3_600_000), "1h");
        assert_eq!(format_duration_ms(5_400_000), "1h 30m");
        assert_eq!(format_duration_ms(86_400_000), "1d");

        assert!(ScheduleJobStatus::Scheduled.is_active());
        assert!(ScheduleJobStatus::WaitingQuota.is_active());
        assert!(ScheduleJobStatus::Running.is_active());
        assert!(!ScheduleJobStatus::Paused.is_active());
        assert!(ScheduleJobStatus::Completed.is_history());
        assert!(ScheduleJobStatus::Failed.is_history());
        assert!(ScheduleJobStatus::Cancelled.is_history());

        assert_eq!(
            format_trigger_summary(&ScheduleTrigger::Interval { every_ms: 900_000 }),
            "Every 15m"
        );
        assert_eq!(
            format_trigger_summary(&ScheduleTrigger::Cron {
                expression: "0 9 * * *".into(),
                timezone: Some("UTC".into()),
            }),
            "Cron 0 9 * * * (UTC)"
        );
        assert_eq!(
            format_trigger_summary(&ScheduleTrigger::QuotaReady {
                bucket: "agy:gemini".into(),
                min_five_hour_pct: Some(30.0),
                require_weekly_available: None,
                wait_for_reset: None,
            }),
            "Quota agy:gemini >= 30%"
        );

        let now = DateTime::parse_from_rfc3339("2026-12-27T10:00:00Z")
            .unwrap()
            .with_timezone(&Utc);
        assert_eq!(
            format_relative_time_from_now("2026-12-27T10:25:00Z", now),
            "in 25m"
        );
        assert_eq!(
            format_relative_time_from_now("2026-12-27T08:00:00Z", now),
            "2h ago"
        );
    }
}
