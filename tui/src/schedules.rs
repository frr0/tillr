//! Scheduler wire types, validation, form & minimal PATCH builder, slash-command parser,
//! and keyboard-first modal state machine for `lazytillr`.

use crate::protocol::{AgentType, ClaudePermissionMode, EffortLevel};
use chrono::{
    DateTime, Duration, Local, NaiveDateTime, NaiveTime, TimeDelta, TimeZone, Timelike, Utc,
};
use crossterm::event::{KeyCode, KeyEvent, KeyModifiers};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

pub const KNOWN_QUOTA_BUCKETS: [&str; 3] = ["agy:gemini", "agy:claude", "claude"];

pub const MAX_NAME_LEN: usize = 120;
pub const MIN_INTERVAL_MS: u64 = 60_000;
pub const MAX_INTERVAL_MS: u64 = 365 * 24 * 60 * 60_000;
pub const MIN_SHELL_TIMEOUT_MS: u64 = 1_000;
pub const MAX_SHELL_TIMEOUT_MS: u64 = 1_800_000;

pub const DEFAULT_PACED_BUCKETS: [&str; 3] = ["claude", "agy:gemini", "agy:claude"];
const PACED_EFFORTS: [&str; 5] = ["low", "medium", "high", "xhigh", "max"];
const MIN_PACED_DURATION_MS: u64 = 60_000;
const MAX_PACED_DURATION_MS: u64 = 12 * 60 * 60_000;
const DEFAULT_MIN_PACED_MS: u64 = 10 * 60_000;
const DEFAULT_MAX_PACED_MS: u64 = 45 * 60_000;
const MIN_GRACE_PERIOD_MS: u64 = 10_000;
const MAX_GRACE_PERIOD_MS: u64 = 30 * 60_000;
const MAX_CONCURRENT_LIMIT: u32 = 10;

pub const UNATTENDED_AUTO_PERMISSION_WARNING: &str = "Warning: auto mode may block waiting for approval during unattended runs. Use bypassPermissions only for trusted prompts, or plan for read-only runs.";
pub const UNATTENDED_PLAN_PERMISSION_WARNING: &str =
    "Note: plan mode is read-only and may pause waiting for confirmation in unattended runs.";
pub const LIVE_SESSION_ONLY_HINT: &str =
    "Requires a live active session ID (saved conversation history IDs are not valid).";

pub fn agent_supports_effort(agent: AgentType) -> bool {
    matches!(agent, AgentType::Agy | AgentType::Claude | AgentType::Codex)
}

/// Lossless agent identifier for schedule actions so daemon engines not yet in `AgentType`
/// (e.g. `"native"`, `"kimi"`, `"grok"`, `"mistral"`) deserialize and round-trip verbatim without breaking the list/stream.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ScheduleAgent {
    Known(AgentType),
    Other(String),
}

impl ScheduleAgent {
    pub fn as_str(&self) -> &str {
        match self {
            Self::Known(a) => a.as_str(),
            Self::Other(s) => s.as_str(),
        }
    }

    pub fn label(&self) -> &str {
        match self {
            Self::Known(a) => a.label(),
            Self::Other(s) => s.as_str(),
        }
    }

    pub fn known(&self) -> Option<AgentType> {
        match self {
            Self::Known(a) => Some(*a),
            Self::Other(_) => None,
        }
    }

    pub fn supports_effort(&self) -> bool {
        match self {
            Self::Known(a) => agent_supports_effort(*a),
            Self::Other(s) => {
                s.eq_ignore_ascii_case("kimi")
                    || s.eq_ignore_ascii_case("grok")
                    || s.eq_ignore_ascii_case("mistral")
            }
        }
    }

    pub fn next(&self) -> Self {
        match self {
            Self::Known(a) => Self::Known(a.next()),
            Self::Other(_) => Self::Known(AgentType::ALL[0]),
        }
    }

    pub fn prev(&self) -> Self {
        match self {
            Self::Known(a) => Self::Known(a.prev()),
            Self::Other(_) => Self::Known(*AgentType::ALL.last().unwrap()),
        }
    }
}

impl From<AgentType> for ScheduleAgent {
    fn from(agent: AgentType) -> Self {
        Self::Known(agent)
    }
}

impl Serialize for ScheduleAgent {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(self.as_str())
    }
}

impl<'de> Deserialize<'de> for ScheduleAgent {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let s = String::deserialize(deserializer)?;
        Ok(AgentType::parse(&s)
            .map(Self::Known)
            .unwrap_or(Self::Other(s)))
    }
}

pub fn permission_mode_warning(mode: ClaudePermissionMode) -> Option<&'static str> {
    match mode {
        ClaudePermissionMode::Auto => Some(UNATTENDED_AUTO_PERMISSION_WARNING),
        ClaudePermissionMode::Plan => Some(UNATTENDED_PLAN_PERMISSION_WARNING),
        ClaudePermissionMode::BypassPermissions => None,
    }
}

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
    /// A status introduced by a newer daemon.
    #[serde(other)]
    Unknown,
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
            Self::Unknown => "Unknown",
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
    #[serde(other)]
    Unknown,
}

impl ScheduleRunStatus {
    pub fn label(self) -> &'static str {
        match self {
            Self::Running => "Running",
            Self::Completed => "Completed",
            Self::Failed => "Failed",
            Self::Cancelled => "Cancelled",
            Self::Unknown => "Unknown",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ScheduleMissedPolicy {
    Skip,
    RunNow,
    #[serde(other)]
    Unknown,
}

impl ScheduleMissedPolicy {
    pub fn label(self) -> &'static str {
        match self {
            Self::Skip => "Skip missed",
            Self::RunNow => "Run immediately",
            Self::Unknown => "Unknown",
        }
    }

    pub fn toggle(self) -> Self {
        match self {
            Self::Skip => Self::RunNow,
            Self::RunNow | Self::Unknown => Self::Skip,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuotaPacedBucketConfig {
    pub bucket: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enabled: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub priority: Option<serde_json::Number>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_concurrent: Option<serde_json::Number>,
    /// Keys added by newer daemons; preserved on edit.
    #[serde(flatten)]
    pub extra: serde_json::Map<String, serde_json::Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuotaPacedTimeWindow {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub days: Option<Vec<u8>>,
    pub start_time: String,
    pub end_time: String,
    pub min_five_hour_pct: serde_json::Number,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub min_weekly_pct: Option<serde_json::Number>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allow_run: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allow_expiring_surplus: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expiring_threshold_ms: Option<serde_json::Number>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_duration_ms: Option<serde_json::Number>,
    /// Keys added by newer daemons; preserved on edit.
    #[serde(flatten)]
    pub extra: serde_json::Map<String, serde_json::Value>,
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
    #[serde(rename_all = "camelCase")]
    QuotaPaced {
        buckets: Vec<QuotaPacedBucketConfig>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        timezone: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        windows: Option<Vec<QuotaPacedTimeWindow>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        min_duration_ms: Option<serde_json::Number>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        max_duration_ms: Option<serde_json::Number>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        grace_period_ms: Option<serde_json::Number>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        max_concurrent_global: Option<serde_json::Number>,
        /// Keys added by newer daemons; preserved on edit.
        #[serde(flatten)]
        extra: serde_json::Map<String, serde_json::Value>,
    },
    /// A trigger this client cannot decode; the raw JSON is preserved.
    #[serde(untagged)]
    Unsupported(serde_json::Value),
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ScheduleAction {
    #[serde(rename_all = "camelCase")]
    NewSession {
        cwd: String,
        agent: ScheduleAgent,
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
        #[serde(default, skip_serializing_if = "Option::is_none")]
        require_approval_for_external_github: Option<bool>,
        #[serde(skip_serializing_if = "Option::is_none")]
        disable_skills: Option<bool>,
        #[serde(skip_serializing_if = "Option::is_none")]
        billing_mode: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        issue_worker: Option<serde_json::Value>,
        /// Fields added by newer daemons; preserved and never editable here.
        #[serde(flatten)]
        extra: serde_json::Map<String, serde_json::Value>,
    },
    #[serde(rename_all = "camelCase")]
    FollowUp {
        session_id: String,
        prompt: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        require_approval_for_external_github: Option<bool>,
    },
    #[serde(rename_all = "camelCase")]
    Shell {
        cwd: String,
        command: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        timeout_ms: Option<u64>,
    },
    /// An action this client cannot decode; the raw JSON is preserved.
    #[serde(untagged)]
    Unsupported(serde_json::Value),
}

fn unsupported_label(raw: &serde_json::Value) -> String {
    let kind = raw.get("kind").and_then(|k| k.as_str()).unwrap_or("?");
    format!("Unsupported ({kind})")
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub decision: Option<QuotaDecisionSummary>,
    #[serde(
        default,
        deserialize_with = "tolerant_skipped_issues",
        skip_serializing_if = "Vec::is_empty"
    )]
    pub skipped_issues: Vec<ScheduleSkippedIssue>,
}

/// An issue or pull request a past run still keeps from being picked again.
#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct HeldIssue {
    pub issue_number: u64,
    pub issue_title: Option<String>,
    /// Absent means issue.
    pub item_kind: Option<String>,
    /// Strings so newer daemon values never break the list.
    pub reason: String,
    pub run_status: String,
    pub has_unpublished_work: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HeldIssuesResponse {
    pub held_issues: Vec<HeldIssue>,
}

/// An open issue or pull request the last issue-worker check passed over.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleSkippedIssue {
    pub number: u64,
    pub title: String,
    /// Stays a string so newer daemon values never break the job list.
    pub reason: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pr_number: Option<u64>,
    /// "pr" for pull requests; absent means issue.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub item_kind: Option<String>,
}

/// Entries without a number are dropped; any other bad field is left empty.
fn tolerant_skipped_issues<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Vec<ScheduleSkippedIssue>, D::Error> {
    let raw = serde_json::Value::deserialize(deserializer)?;
    let items = raw.as_array().map(Vec::as_slice).unwrap_or_default();
    Ok(items
        .iter()
        .filter_map(|item| {
            let text = |key: &str| item.get(key).and_then(|v| v.as_str());
            Some(ScheduleSkippedIssue {
                number: item.get("number")?.as_u64()?,
                title: text("title").unwrap_or_default().to_string(),
                reason: text("reason").unwrap_or_default().to_string(),
                pr_number: item.get("prNumber").and_then(|v| v.as_u64()),
                item_kind: text("itemKind").map(str::to_string),
            })
        })
        .collect())
}

/// One quota bucket considered by the scheduler.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuotaCandidate {
    #[serde(default)]
    pub bucket: String,
    #[serde(default)]
    pub eligible: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub five_hour_remaining: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub weekly_remaining: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

/// The subset of the daemon's quota-paced decision that the TUI shows.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuotaDecisionSummary {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub selected_bucket: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_wakeup_at: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub candidates: Vec<QuotaCandidate>,
}

/// Optional run details reported by newer daemons.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunTelemetry {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub selected_bucket: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub computed_max_duration_ms: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub decision_summary: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub decision: Option<QuotaDecisionSummary>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub issue_number: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub issue_title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wrap_up_sent_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timed_out: Option<bool>,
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
    #[serde(flatten)]
    pub telemetry: Box<RunTelemetry>,
}

/// A GitHub item opened by someone else, waiting for the user's decision.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingExternalApproval {
    pub key: String,
    /// "issue" or "pr".
    pub kind: String,
    pub number: u64,
    #[serde(default)]
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub author: Option<String>,
    #[serde(default)]
    pub url: String,
    #[serde(default)]
    pub requested_at: String,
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
    pub quota_status: Option<Box<ScheduleQuotaStatus>>,
    #[serde(default)]
    pub run_count: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pending_external_approval: Option<Box<PendingExternalApproval>>,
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

pub const EDIT_ELSEWHERE_MESSAGE: &str = "Edit this schedule from desktop or mobile";

impl ScheduleJob {
    pub fn has_issue_worker(&self) -> bool {
        matches!(
            self.action,
            ScheduleAction::NewSession {
                issue_worker: Some(_),
                ..
            }
        )
    }

    /// Why the TUI form cannot edit this job without losing data.
    pub fn edit_blocker(&self) -> Option<&'static str> {
        let trigger_blocked = matches!(self.trigger, ScheduleTrigger::Unsupported(_));
        let action_blocked = match &self.action {
            ScheduleAction::Unsupported(_) => true,
            ScheduleAction::NewSession {
                issue_worker,
                extra,
                ..
            } => {
                // A worker is only representable with quota pacing and a readable shape.
                issue_worker.as_ref().is_some_and(|worker| {
                    !matches!(self.trigger, ScheduleTrigger::QuotaPaced { .. })
                        || ScheduleIssueWorkerConfig::deserialize(worker).is_err()
                }) || !extra.is_empty()
            }
            _ => false,
        };
        (trigger_blocked || action_blocked || self.missed_policy == ScheduleMissedPolicy::Unknown)
            .then_some(EDIT_ELSEWHERE_MESSAGE)
    }
}

/// Job list decoded job by job, so one malformed entry never hides the others.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(from = "RawScheduleList")]
pub struct ScheduleListResponse {
    pub jobs: Vec<ScheduleJob>,
    /// One `id: reason` entry per job that could not be decoded.
    pub skipped: Vec<String>,
}

#[derive(Deserialize)]
struct RawScheduleList {
    jobs: Vec<serde_json::Value>,
}

impl From<RawScheduleList> for ScheduleListResponse {
    fn from(raw: RawScheduleList) -> Self {
        let mut list = Self::default();
        for value in raw.jobs {
            let id = value
                .get("id")
                .and_then(|v| v.as_str())
                .unwrap_or("?")
                .to_string();
            match serde_json::from_value(value) {
                Ok(job) => list.jobs.push(job),
                Err(e) => list.skipped.push(format!("{id}: {e}")),
            }
        }
        list
    }
}

fn skipped_jobs_message(skipped: &[String]) -> Option<String> {
    let first = skipped.first()?;
    Some(format!(
        "Schedules: skipped {} unreadable job(s), first {first}",
        skipped.len()
    ))
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleRunsResponse {
    pub runs: Vec<ScheduleRun>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ScheduleStreamEvent {
    Snapshot(ScheduleListResponse),
    JobUpdated { job: Box<ScheduleJob> },
    JobDeleted { id: String },
    RunUpdated { run: ScheduleRun },
}

#[derive(Debug)]
pub enum ApprovalFailure {
    /// HTTP 409: already decided or replaced; `fresh` is the refetched job, when available.
    NoLongerPending {
        fresh: Option<Box<ScheduleJob>>,
    },
    Error(String),
}

#[derive(Debug)]
pub enum ScheduleAppAction {
    StreamEvent(ScheduleStreamEvent),
    ListLoaded(Result<ScheduleListResponse, String>),
    RunsLoaded {
        job_id: String,
        result: Result<Vec<ScheduleRun>, String>,
    },
    ApprovalDecided {
        job_id: String,
        result: Result<Box<ScheduleJob>, ApprovalFailure>,
    },
    Created {
        req_id: u64,
        result: Result<ScheduleJob, String>,
    },
    Updated {
        req_id: u64,
        job_id: String,
        result: Result<ScheduleJob, String>,
    },
    Deleted {
        id: String,
        result: Result<(), String>,
    },
    ReposLoaded {
        generation: u64,
        result: Result<Option<Vec<String>>, String>,
    },
    HeldLoaded {
        job_id: String,
        result: Result<Vec<HeldIssue>, String>,
    },
    Toggled(Result<ScheduleJob, String>),
    RanNow(Result<ScheduleRun, String>),
}

// ---------------------------------------------------------------------------
// Formatting & time helpers
// ---------------------------------------------------------------------------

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
        } => match min_five_hour_pct {
            Some(pct) => format!("Quota {bucket} >= {}%", pct.round() as i64),
            None => format!("Quota {bucket}"),
        },
        ScheduleTrigger::QuotaPaced {
            buckets,
            min_duration_ms,
            max_duration_ms,
            max_concurrent_global,
            ..
        } => {
            let names: Vec<&str> = buckets
                .iter()
                .filter(|b| b.enabled != Some(false))
                .map(|b| b.bucket.as_str())
                .collect();
            let mut parts = vec!["Quota paced".to_string(), names.join(", ")];
            let duration = |n: &Option<serde_json::Number>| {
                n.as_ref()
                    .and_then(serde_json::Number::as_u64)
                    .map(format_duration_ms)
            };
            if let Some(min) = duration(min_duration_ms) {
                parts.push(format!("min {min}"));
            }
            if let Some(max) = duration(max_duration_ms) {
                parts.push(format!("max {max}"));
            }
            if let Some(n) = max_concurrent_global {
                parts.push(format!("{n} concurrent"));
            }
            parts.join(" · ")
        }
        ScheduleTrigger::Unsupported(raw) => unsupported_label(raw),
    }
}

fn last_decision_reason(job: &ScheduleJob) -> Option<&str> {
    let qs = job.quota_status.as_ref()?;
    qs.decision
        .as_ref()
        .and_then(|d| d.reason.as_deref())
        .or(qs.reason.as_deref())
        .or(qs.note.as_deref())
}

/// "29/12 18:07 → 18:30"; the end repeats the date only when it falls on another day.
pub fn format_run_range(start: &str, end: Option<&str>) -> String {
    let from = format_timestamp(Some(start));
    let Some(end) = end else { return from };
    let to = format_timestamp(Some(end));
    match (from.split_once(' '), to.split_once(' ')) {
        (Some((day, _)), Some((end_day, time))) if day == end_day => format!("{from} → {time}"),
        _ => format!("{from} → {to}"),
    }
}

/// Splits "No eligible open issues (checked 6, skipped 6)" into a title and a detail.
pub fn split_decision_reason(reason: &str) -> (&str, Option<String>) {
    if let Some(body) = reason.trim().strip_suffix(')')
        && let Some((title, detail)) = body.rsplit_once('(')
        && !title.trim().is_empty()
        && !detail.contains(')')
    {
        let mut chars = detail.chars();
        let detail = chars
            .next()
            .map(|c| c.to_uppercase().chain(chars).collect());
        return (title.trim_end(), detail);
    }
    (reason, None)
}

/// "next check in 55m (16:33)".
pub fn format_next_check(iso: &str, now: DateTime<Utc>) -> String {
    let Ok(at) = DateTime::parse_from_rfc3339(iso) else {
        return format!("next check {iso}");
    };
    let at = at.with_timezone(&Utc);
    let minutes = ((at - now).num_seconds() as f64 / 60.0).round() as i64;
    let full = format_timestamp(Some(iso));
    let clock = match full.split_once(' ') {
        Some((_, time)) if minutes.abs() < 24 * 60 => time.to_string(),
        _ => full.clone(),
    };
    let abs = minutes.abs();
    let span = match abs {
        0..60 => format!("{abs}m"),
        60..1440 if abs % 60 == 0 => format!("{}h", abs / 60),
        60..1440 => format!("{}h {}m", abs / 60, abs % 60),
        _ => format!("{}d", abs / 1440),
    };
    let relative = match minutes {
        0 => "in <1m".to_string(),
        m if m > 0 => format!("in {span}"),
        _ => format!("{span} ago"),
    };
    format!("next check {relative} ({clock})")
}

/// "5h 42%", "week 80%": the known quotas, in that order.
pub fn quota_parts(five_hour: Option<f64>, weekly: Option<f64>) -> Vec<String> {
    let five = five_hour.map(|v| format!("5h {}%", v.round()));
    let week = weekly.map(|v| format!("week {}%", v.round()));
    five.into_iter().chain(week).collect()
}

/// The number after `label` in the daemon's summary, e.g. "wk " in "claude (5h 62%, wk 91%)".
fn summary_pct(summary: &str, label: &str) -> Option<f64> {
    let rest = &summary[summary.find(label)? + label.len()..];
    rest.split_once('%')?.0.parse().ok()
}

/// Whether `summary` has the daemon's own compact shape, e.g. "claude (#4, cap 45m)".
fn is_daemon_summary(summary: &str) -> bool {
    let body = summary.strip_prefix("manual: ").unwrap_or(summary);
    let (bucket, rest) = body.split_once(' ').unwrap_or((body, ""));
    bucket.chars().all(|c| c.is_ascii_lowercase() || c == ':')
        && (rest.is_empty() || (rest.starts_with('(') && rest.ends_with(')')))
}

/// Agent, quotas and cap of a run as one line, each shown once. The second value is the
/// daemon's decision summary when it says something the line does not.
pub fn describe_run_usage(
    run: &ScheduleRun,
    fallback_agent: Option<&str>,
) -> (String, Option<String>) {
    let t = &run.telemetry;
    let bucket = t.selected_bucket.as_deref().or_else(|| {
        t.decision
            .as_ref()
            .and_then(|d| d.selected_bucket.as_deref())
    });
    let candidate = t.decision.as_ref().and_then(|d| {
        d.candidates
            .iter()
            .find(|c| Some(c.bucket.as_str()) == bucket)
    });
    let summary = t
        .decision_summary
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let five = candidate
        .and_then(|c| c.five_hour_remaining)
        .or_else(|| summary.and_then(|s| summary_pct(s, "5h ")));
    let week = candidate
        .and_then(|c| c.weekly_remaining)
        .or_else(|| summary.and_then(|s| summary_pct(s, "wk ")));
    let mut parts: Vec<String> = bucket
        .or(fallback_agent)
        .map(str::to_string)
        .into_iter()
        .collect();
    parts.extend(quota_parts(five, week));
    if let Some(cap) = t.computed_max_duration_ms {
        parts.push(format!("cap {}m", (cap / 60_000.0).round()));
    }
    let extra = summary
        .filter(|s| !is_daemon_summary(s))
        .map(str::to_string);
    (parts.join(" · "), extra)
}

pub fn format_schedule_subtitle(job: &ScheduleJob, now: DateTime<Utc>) -> String {
    if matches!(job.trigger, ScheduleTrigger::QuotaPaced { .. }) {
        let mut parts = vec![if job.status == ScheduleJobStatus::Running {
            "Running now".to_string()
        } else {
            job.status.label().to_string()
        }];
        parts.extend(last_decision_reason(job).map(str::to_string));
        return parts.join(" · ");
    }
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
            } else if let Some(min_pct) = min_five_hour_pct {
                parts.push(format!("waits for >={}%", min_pct.round() as i64));
            }
        } else if let Some(min_pct) = min_five_hour_pct {
            parts.push(format!("waits for >={}%", min_pct.round() as i64));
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
        ScheduleAction::NewSession {
            cwd,
            agent,
            issue_worker,
            ..
        } => {
            let folder = cwd
                .split(['/', '\\'])
                .rfind(|s| !s.is_empty())
                .unwrap_or(cwd.as_str());
            let worker = if issue_worker.is_some() {
                " · issue worker"
            } else {
                ""
            };
            format!("New {} in {folder}{worker}", agent.label())
        }
        ScheduleAction::FollowUp { session_id, .. } => {
            let short: String = session_id.chars().take(12).collect();
            format!("Follow-up · {short}")
        }
        ScheduleAction::Unsupported(raw) => unsupported_label(raw),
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
        .map(|dt| {
            let local = dt.with_timezone(&Local);
            if local.second() != 0 {
                local.format("%Y-%m-%dT%H:%M:%S").to_string()
            } else {
                format_datetime_local_input(local)
            }
        })
        .unwrap_or_else(|_| iso.to_string())
}

pub fn add_minutes_local_input(minutes: i64, now: DateTime<Local>) -> String {
    format_datetime_local_input(now + Duration::minutes(minutes))
}

pub fn tomorrow_at_local_input(hour: u32, minute: u32, now: DateTime<Local>) -> String {
    let tomorrow = now.date_naive() + Duration::days(1);
    let time = NaiveTime::from_hms_opt(hour, minute, 0).expect("valid preset time");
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

pub fn parse_duration_ms(raw: &str) -> Result<u64, String> {
    let s = raw.trim().to_ascii_lowercase();
    if s.is_empty() {
        return Err("Duration cannot be empty.".to_string());
    }
    let (num_str, mult) = if let Some(n) = s.strip_suffix("ms") {
        (n, 1u64)
    } else if let Some(n) = s.strip_suffix('s') {
        (n, 1_000u64)
    } else if let Some(n) = s.strip_suffix('m') {
        (n, 60_000u64)
    } else if let Some(n) = s.strip_suffix('h') {
        (n, 3_600_000u64)
    } else if let Some(n) = s.strip_suffix('d') {
        (n, 86_400_000u64)
    } else {
        return Err(format!(
            "Invalid duration '{raw}': use e.g. 30m, 2h, 1d, or 90s."
        ));
    };
    let n: u64 = num_str
        .trim()
        .parse()
        .map_err(|_| format!("Invalid duration number in '{raw}'."))?;
    if n == 0 {
        return Err("Duration must be greater than 0.".to_string());
    }
    n.checked_mul(mult)
        .ok_or_else(|| format!("Duration '{raw}' is too large."))
}

pub fn parse_at_arg(raw: &str, now: DateTime<Utc>) -> Result<String, String> {
    let trimmed = raw.trim();
    if let Some(rel) = trimmed.strip_prefix('+') {
        let ms = parse_duration_ms(rel)?;
        let ms_i64 = i64::try_from(ms)
            .map_err(|_| format!("Relative --at offset '{raw}' is out of range."))?;
        let delta = TimeDelta::try_milliseconds(ms_i64)
            .ok_or_else(|| format!("Relative --at offset '{raw}' is out of range."))?;
        let target = now
            .checked_add_signed(delta)
            .ok_or_else(|| format!("Relative --at offset '{raw}' overflows date range."))?;
        return Ok(target.to_rfc3339());
    }
    parse_datetime_local_to_iso(trimmed).ok_or_else(|| {
        format!("Invalid --at value '{raw}': use +30m, +2h, YYYY-MM-DD HH:MM, or RFC 3339.")
    })
}

pub fn parse_timeout_arg(raw: &str) -> Result<u64, String> {
    let s = raw.trim().to_ascii_lowercase();
    let ms = if s.chars().all(|c| c.is_ascii_digit()) {
        s.parse::<u64>()
            .map_err(|_| format!("Invalid timeout '{raw}'."))?
    } else {
        parse_duration_ms(&s)?
    };
    if !(MIN_SHELL_TIMEOUT_MS..=MAX_SHELL_TIMEOUT_MS).contains(&ms) {
        return Err(format!(
            "Timeout must be between {MIN_SHELL_TIMEOUT_MS} and {MAX_SHELL_TIMEOUT_MS} ms (1s–30m)."
        ));
    }
    Ok(ms)
}

// ---------------------------------------------------------------------------
// Slash command parser
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
pub struct ScheduleCommandContext {
    pub cwd: String,
    pub agent: AgentType,
    pub model: Option<String>,
    pub effort: Option<EffortLevel>,
    pub live_session_id: Option<String>,
}

impl Default for ScheduleCommandContext {
    fn default() -> Self {
        Self {
            cwd: String::new(),
            agent: AgentType::Agy,
            model: None,
            effort: None,
            live_session_id: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum ScheduleCommand {
    OpenManager,
    List,
    OpenCreate,
    Add(Box<CreateScheduleRequest>),
    Pause(String),
    Resume(String),
    Run(String),
    Delete(String),
    Help,
    Error(String),
}

fn tokenize_args(input: &str) -> Result<Vec<String>, String> {
    let mut tokens = Vec::new();
    let mut cur = String::new();
    let mut in_token = false;
    let mut quote: Option<char> = None;
    let mut chars = input.chars().peekable();

    while let Some(c) = chars.next() {
        match quote {
            Some(q) => {
                if c == q {
                    quote = None;
                } else if c == '\\' && q == '"' {
                    if let Some(next) = chars.next() {
                        cur.push(next);
                    } else {
                        return Err("Trailing backslash in quoted argument.".to_string());
                    }
                } else {
                    cur.push(c);
                }
            }
            None => match c {
                // Only open a quote at the start of a token or right after `=` in a `--flag=...`
                // token, so mid-word apostrophes like `doesn't` / `it's` stay literal.
                '\'' | '"' if !in_token || (cur.starts_with("--") && cur.ends_with('=')) => {
                    quote = Some(c);
                    in_token = true;
                }
                '\\' => {
                    in_token = true;
                    if let Some(next) = chars.next() {
                        cur.push(next);
                    } else {
                        return Err("Trailing backslash in arguments.".to_string());
                    }
                }
                c if c.is_whitespace() => {
                    if in_token {
                        tokens.push(std::mem::take(&mut cur));
                        in_token = false;
                    }
                }
                _ => {
                    cur.push(c);
                    in_token = true;
                }
            },
        }
    }
    if let Some(q) = quote {
        return Err(format!("Unterminated {q} quote in arguments."));
    }
    if in_token {
        tokens.push(cur);
    }
    Ok(tokens)
}

fn parse_permission_flag(raw: &str) -> Result<ClaudePermissionMode, String> {
    match raw.trim() {
        "auto" => Ok(ClaudePermissionMode::Auto),
        "bypassPermissions" | "bypass" => Ok(ClaudePermissionMode::BypassPermissions),
        "plan" => Ok(ClaudePermissionMode::Plan),
        other => Err(format!(
            "Invalid --permission '{other}': expected auto, bypassPermissions, or plan."
        )),
    }
}

fn parse_effort_flag(raw: &str) -> Result<EffortLevel, String> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "low" => Ok(EffortLevel::Low),
        "medium" => Ok(EffortLevel::Medium),
        "high" => Ok(EffortLevel::High),
        "xhigh" => Ok(EffortLevel::Xhigh),
        "max" => Ok(EffortLevel::Max),
        other => Err(format!(
            "Invalid --effort '{other}': expected low, medium, high, xhigh, or max."
        )),
    }
}

fn parse_missed_flag(raw: &str) -> Result<ScheduleMissedPolicy, String> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "skip" => Ok(ScheduleMissedPolicy::Skip),
        "run_now" | "run-now" => Ok(ScheduleMissedPolicy::RunNow),
        other => Err(format!(
            "Invalid --missed '{other}': expected skip or run_now."
        )),
    }
}

pub fn parse_schedule_command(
    args: &str,
    ctx: &ScheduleCommandContext,
    now: DateTime<Utc>,
) -> ScheduleCommand {
    let trimmed = args.trim();
    if trimmed.is_empty() {
        return ScheduleCommand::OpenManager;
    }
    let tokens = match tokenize_args(trimmed) {
        Ok(t) => t,
        Err(e) => return ScheduleCommand::Error(e),
    };
    if tokens.is_empty() {
        return ScheduleCommand::OpenManager;
    }
    match tokens[0].to_ascii_lowercase().as_str() {
        "help" | "-h" | "--help" => ScheduleCommand::Help,
        "list" | "ls" => {
            if tokens.len() > 1 {
                ScheduleCommand::Error("Usage: /schedules list".to_string())
            } else {
                ScheduleCommand::List
            }
        }
        "pause" | "resume" | "run" | "delete" => {
            let verb = tokens[0].to_ascii_lowercase();
            if tokens.len() != 2 {
                return ScheduleCommand::Error(format!("Usage: /schedules {verb} <id-or-prefix>"));
            }
            let target = tokens[1].clone();
            match verb.as_str() {
                "pause" => ScheduleCommand::Pause(target),
                "resume" => ScheduleCommand::Resume(target),
                "run" => ScheduleCommand::Run(target),
                _ => ScheduleCommand::Delete(target),
            }
        }
        "add" => {
            if tokens.len() == 1 {
                return ScheduleCommand::OpenCreate;
            }
            if tokens[1..].iter().any(|t| t == "--help" || t == "-h") {
                return ScheduleCommand::Help;
            }
            match parse_add_args(&tokens[1..], ctx, now) {
                Ok(req) => ScheduleCommand::Add(Box::new(req)),
                Err(e) => ScheduleCommand::Error(e),
            }
        }
        other => ScheduleCommand::Error(format!(
            "Unknown /schedules subcommand '{other}'. Run `/schedules --help` for usage."
        )),
    }
}

fn looks_like_session_id(tok: &str) -> bool {
    !tok.is_empty()
        && tok
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        && tok
            .bytes()
            .any(|b| b.is_ascii_digit() || b == b'-' || b == b'_')
}

fn next_flag_value(tokens: &[String], i: &mut usize, flag: &str) -> Result<String, String> {
    *i += 1;
    tokens
        .get(*i)
        .cloned()
        .ok_or_else(|| format!("Flag {flag} requires a value."))
}

fn parse_add_args(
    tokens: &[String],
    ctx: &ScheduleCommandContext,
    now: DateTime<Utc>,
) -> Result<CreateScheduleRequest, String> {
    let mut name: Option<String> = None;
    let mut missed_policy: Option<ScheduleMissedPolicy> = None;

    let mut trigger_at: Option<String> = None;
    let mut trigger_every: Option<u64> = None;
    let mut trigger_cron: Option<String> = None;
    let mut cron_tz: Option<String> = None;
    let mut trigger_quota: Option<String> = None;
    let mut min_pct: Option<f64> = None;
    let mut wait_reset = false;
    let mut no_weekly = false;

    let mut agent_opt: Option<AgentType> = None;
    let mut cwd_opt: Option<String> = None;
    let mut model_opt: Option<String> = None;
    let mut effort_opt: Option<EffortLevel> = None;
    let mut permission_opt: Option<ClaudePermissionMode> = None;

    let mut follow_up: Option<Option<String>> = None;
    let mut shell_cmd: Option<String> = None;
    let mut timeout_ms: Option<u64> = None;

    let mut prompt_parts: Vec<String> = Vec::new();
    let mut end_of_flags = false;

    let mut i = 0;
    while i < tokens.len() {
        let tok = &tokens[i];
        if !end_of_flags && tok == "--" {
            end_of_flags = true;
            i += 1;
            continue;
        }
        if !end_of_flags && let Some(sid) = tok.strip_prefix("--follow-up=") {
            if sid.trim().is_empty() {
                return Err("Session ID for --follow-up= cannot be empty.".to_string());
            }
            follow_up = Some(Some(sid.trim().to_string()));
            i += 1;
            continue;
        }
        if !end_of_flags && tok.starts_with("--") {
            match tok.as_str() {
                "--at" => {
                    let v = next_flag_value(tokens, &mut i, "--at")?;
                    trigger_at = Some(parse_at_arg(&v, now)?);
                }
                "--every" => {
                    let v = next_flag_value(tokens, &mut i, "--every")?;
                    let ms = parse_duration_ms(&v)?;
                    if !(MIN_INTERVAL_MS..=MAX_INTERVAL_MS).contains(&ms) {
                        return Err("Interval must be between 60s and 365 days.".to_string());
                    }
                    trigger_every = Some(ms);
                }
                "--cron" => {
                    let v = next_flag_value(tokens, &mut i, "--cron")?;
                    if v.split_whitespace().count() != 5 {
                        return Err("Cron expression must have 5 space-separated fields.".into());
                    }
                    trigger_cron = Some(v.trim().to_string());
                }
                "--tz" | "--timezone" => {
                    let v = next_flag_value(tokens, &mut i, tok)?;
                    if !v.trim().is_empty() {
                        cron_tz = Some(v.trim().to_string());
                    }
                }
                "--quota" => {
                    let v = next_flag_value(tokens, &mut i, "--quota")?;
                    let bucket = v.trim();
                    if !KNOWN_QUOTA_BUCKETS.contains(&bucket) {
                        return Err(format!(
                            "Invalid --quota bucket '{bucket}': expected one of {}.",
                            KNOWN_QUOTA_BUCKETS.join(", ")
                        ));
                    }
                    trigger_quota = Some(bucket.to_string());
                }
                "--min-pct" => {
                    let v = next_flag_value(tokens, &mut i, "--min-pct")?;
                    let pct: f64 = v
                        .trim()
                        .parse()
                        .map_err(|_| format!("Invalid --min-pct value '{v}'."))?;
                    if !(0.0..=100.0).contains(&pct) {
                        return Err("--min-pct must be between 0 and 100.".to_string());
                    }
                    min_pct = Some(pct);
                }
                "--wait-reset" => wait_reset = true,
                "--no-weekly" => no_weekly = true,
                "--agent" => {
                    let v = next_flag_value(tokens, &mut i, "--agent")?;
                    let parsed = AgentType::parse(&v).ok_or_else(|| {
                        format!("Invalid --agent '{v}': expected agy, claude, opencode, codex, or copilot.")
                    })?;
                    agent_opt = Some(parsed);
                }
                "--cwd" => {
                    let v = next_flag_value(tokens, &mut i, "--cwd")?;
                    cwd_opt = Some(v);
                }
                "--model" => {
                    let v = next_flag_value(tokens, &mut i, "--model")?;
                    model_opt = Some(v);
                }
                "--effort" => {
                    let v = next_flag_value(tokens, &mut i, "--effort")?;
                    effort_opt = Some(parse_effort_flag(&v)?);
                }
                "--permission" => {
                    let v = next_flag_value(tokens, &mut i, "--permission")?;
                    permission_opt = Some(parse_permission_flag(&v)?);
                }
                "--follow-up" => {
                    // Optional session ID: consume only when a prompt follows AND the token looks
                    // like a live session ID (digits, `-`, or `_`), so `--follow-up resume now`
                    // keeps "resume now" as the prompt. Use `--follow-up=<id>` for arbitrary IDs.
                    let opt_id = if let Some(next) = tokens.get(i + 1)
                        && !next.starts_with('-')
                        && tokens.get(i + 2).is_some()
                        && looks_like_session_id(next)
                    {
                        i += 1;
                        Some(next.clone())
                    } else {
                        None
                    };
                    follow_up = Some(opt_id);
                }
                "--shell" => {
                    let v = next_flag_value(tokens, &mut i, "--shell")?;
                    shell_cmd = Some(v);
                }
                "--timeout" => {
                    let v = next_flag_value(tokens, &mut i, "--timeout")?;
                    timeout_ms = Some(parse_timeout_arg(&v)?);
                }
                "--name" => {
                    let v = next_flag_value(tokens, &mut i, "--name")?;
                    name = Some(v);
                }
                "--missed" => {
                    let v = next_flag_value(tokens, &mut i, "--missed")?;
                    missed_policy = Some(parse_missed_flag(&v)?);
                }
                other => return Err(format!("Unknown flag '{other}'.")),
            }
        } else {
            prompt_parts.push(tok.clone());
        }
        i += 1;
    }

    let trigger_count = usize::from(trigger_at.is_some())
        + usize::from(trigger_every.is_some())
        + usize::from(trigger_cron.is_some())
        + usize::from(trigger_quota.is_some());
    if trigger_count == 0 {
        return Err("Specify a trigger: --at, --every, --cron, or --quota.".to_string());
    }
    if trigger_count > 1 {
        return Err("Specify only one trigger (--at, --every, --cron, or --quota).".to_string());
    }
    if cron_tz.is_some() && trigger_cron.is_none() {
        return Err("--tz can only be used with --cron.".to_string());
    }
    if (min_pct.is_some() || wait_reset || no_weekly) && trigger_quota.is_none() {
        return Err("--min-pct, --wait-reset, and --no-weekly require --quota.".to_string());
    }
    if follow_up.is_some() && shell_cmd.is_some() {
        return Err("Cannot combine --follow-up and --shell.".to_string());
    }
    if timeout_ms.is_some() && shell_cmd.is_none() {
        return Err("--timeout can only be used with --shell.".to_string());
    }

    let (trigger, default_missed) = if let Some(run_at) = trigger_at {
        (ScheduleTrigger::At { run_at }, ScheduleMissedPolicy::RunNow)
    } else if let Some(every_ms) = trigger_every {
        (
            ScheduleTrigger::Interval { every_ms },
            ScheduleMissedPolicy::Skip,
        )
    } else if let Some(expression) = trigger_cron {
        (
            ScheduleTrigger::Cron {
                expression,
                timezone: cron_tz,
            },
            ScheduleMissedPolicy::Skip,
        )
    } else {
        let bucket = trigger_quota.unwrap();
        (
            ScheduleTrigger::QuotaReady {
                bucket,
                min_five_hour_pct: min_pct,
                require_weekly_available: no_weekly.then_some(false).or(Some(true)),
                wait_for_reset: wait_reset.then_some(true),
            },
            ScheduleMissedPolicy::Skip,
        )
    };

    let prompt = prompt_parts.join(" ").trim().to_string();
    let action = if let Some(command) = shell_cmd {
        if !prompt_parts.is_empty() {
            return Err(
                "--shell takes a single quoted command string, e.g. --shell \"cargo test\"."
                    .to_string(),
            );
        }
        if agent_opt.is_some()
            || model_opt.is_some()
            || effort_opt.is_some()
            || permission_opt.is_some()
        {
            return Err(
                "--agent, --model, --effort, and --permission cannot be used with --shell."
                    .to_string(),
            );
        }
        let cwd = cwd_opt.unwrap_or_else(|| ctx.cwd.clone());
        if cwd.trim().is_empty() {
            return Err("Working directory is required (--cwd).".to_string());
        }
        if command.trim().is_empty() {
            return Err("Shell command cannot be empty.".to_string());
        }
        ScheduleAction::Shell {
            cwd: cwd.trim().to_string(),
            command: command.trim().to_string(),
            timeout_ms,
        }
    } else if let Some(opt_sid) = follow_up {
        if agent_opt.is_some()
            || model_opt.is_some()
            || effort_opt.is_some()
            || permission_opt.is_some()
            || cwd_opt.is_some()
        {
            return Err(
                "--agent, --cwd, --model, --effort, and --permission cannot be used with --follow-up."
                    .to_string(),
            );
        }
        let session_id = opt_sid
            .or_else(|| ctx.live_session_id.clone())
            .ok_or_else(|| {
                "No live active session to follow up; pass --follow-up <sessionId> or start a session first."
                    .to_string()
            })?;
        if session_id.trim().is_empty() {
            return Err("Session ID cannot be empty.".to_string());
        }
        if prompt.is_empty() {
            return Err("Prompt is required for --follow-up.".to_string());
        }
        ScheduleAction::FollowUp {
            require_approval_for_external_github: None,
            session_id: session_id.trim().to_string(),
            prompt,
        }
    } else {
        let agent = agent_opt.unwrap_or(ctx.agent);
        let cwd = cwd_opt.unwrap_or_else(|| ctx.cwd.clone());
        if cwd.trim().is_empty() {
            return Err("Working directory is required (--cwd).".to_string());
        }
        if prompt.is_empty() {
            return Err("Prompt is required for scheduled session.".to_string());
        }
        let same_agent = agent == ctx.agent;
        let model = model_opt
            .or_else(|| same_agent.then(|| ctx.model.clone()).flatten())
            .map(|m| m.trim().to_string())
            .filter(|m| !m.is_empty());
        let effort = if agent_supports_effort(agent) {
            effort_opt.or_else(|| same_agent.then_some(ctx.effort).flatten())
        } else {
            None
        };
        let permission_mode = permission_opt.unwrap_or(ClaudePermissionMode::Auto);
        ScheduleAction::NewSession {
            require_approval_for_external_github: None,
            cwd: cwd.trim().to_string(),
            agent: ScheduleAgent::Known(agent),
            prompt,
            model,
            effort,
            permission_mode: Some(permission_mode),
            safe_mode: None,
            worktree: None,
            browser_tools: None,
            disable_skills: None,
            billing_mode: None,
            issue_worker: None,
            extra: Default::default(),
        }
    };

    let effective_name = match name.as_deref().map(str::trim) {
        Some(n) if !n.is_empty() => {
            if n.chars().count() > MAX_NAME_LEN {
                return Err(format!(
                    "Schedule name must not exceed {MAX_NAME_LEN} characters."
                ));
            }
            n.to_string()
        }
        _ => derive_default_name(&action),
    };

    Ok(CreateScheduleRequest {
        name: effective_name,
        trigger,
        action,
        missed_policy: Some(missed_policy.unwrap_or(default_missed)),
    })
}

pub fn resolve_job_id_prefix(jobs: &[ScheduleJob], query: &str) -> Result<String, String> {
    let q = query.trim();
    if q.is_empty() {
        return Err("Schedule ID or prefix cannot be empty.".to_string());
    }
    if let Some(exact) = jobs.iter().find(|j| j.id == q) {
        return Ok(exact.id.clone());
    }
    let matches: Vec<&ScheduleJob> = jobs.iter().filter(|j| j.id.starts_with(q)).collect();
    match matches.len() {
        0 => Err(format!("No schedule found matching '{q}'.")),
        1 => Ok(matches[0].id.clone()),
        _ => {
            let names: Vec<String> = matches
                .iter()
                .take(4)
                .map(|j| format!("{} ({})", &j.id[..j.id.len().min(8)], j.name))
                .collect();
            Err(format!(
                "Ambiguous schedule prefix '{q}': {}",
                names.join(", ")
            ))
        }
    }
}

pub fn format_schedule_list_summary(jobs: &[ScheduleJob]) -> String {
    if jobs.is_empty() {
        return "No schedules configured. Use /schedules add to create one.".to_string();
    }
    let now = Utc::now();
    let lines: Vec<String> = jobs
        .iter()
        .take(6)
        .map(|j| {
            let short_id: String = j.id.chars().take(8).collect();
            format!(
                "[{short_id}] {} ({}) — {}",
                j.name,
                j.status.label(),
                format_schedule_subtitle(j, now)
            )
        })
        .collect();
    let more = if jobs.len() > 6 {
        format!(" (+{} more — open /schedules)", jobs.len() - 6)
    } else {
        String::new()
    };
    format!("{} schedule(s): {}{more}", jobs.len(), lines.join(" | "))
}

// ---------------------------------------------------------------------------
// Form & minimal PATCH builder
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SchedulesTab {
    All,
    Active,
    Paused,
    History,
}

impl SchedulesTab {
    pub const ALL: [Self; 4] = [Self::All, Self::Active, Self::Paused, Self::History];

    pub fn label(self) -> &'static str {
        match self {
            Self::All => "All",
            Self::Active => "Active",
            Self::Paused => "Paused",
            Self::History => "History",
        }
    }

    pub fn next(self) -> Self {
        let i = Self::ALL.iter().position(|t| *t == self).unwrap_or(0);
        Self::ALL[(i + 1) % Self::ALL.len()]
    }

    pub fn prev(self) -> Self {
        let i = Self::ALL.iter().position(|t| *t == self).unwrap_or(0);
        Self::ALL[(i + Self::ALL.len() - 1) % Self::ALL.len()]
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TriggerKind {
    QuotaReady,
    At,
    Interval,
    Cron,
    QuotaPaced,
}

impl TriggerKind {
    pub const ALL: [Self; 5] = [
        Self::QuotaReady,
        Self::At,
        Self::Interval,
        Self::Cron,
        Self::QuotaPaced,
    ];

    pub fn label(self) -> &'static str {
        match self {
            Self::QuotaReady => "Quota reset",
            Self::At => "At time",
            Self::Interval => "Interval",
            Self::Cron => "Cron",
            Self::QuotaPaced => "When quota is available",
        }
    }

    pub fn cycle(self, forward: bool) -> Self {
        let i = Self::ALL.iter().position(|k| *k == self).unwrap_or(0);
        if forward {
            Self::ALL[(i + 1) % Self::ALL.len()]
        } else {
            Self::ALL[(i + Self::ALL.len() - 1) % Self::ALL.len()]
        }
    }

    pub fn default_missed_policy(self) -> ScheduleMissedPolicy {
        match self {
            Self::At => ScheduleMissedPolicy::RunNow,
            Self::Interval | Self::Cron | Self::QuotaReady | Self::QuotaPaced => {
                ScheduleMissedPolicy::Skip
            }
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ActionKind {
    NewSession,
    FollowUp,
    Shell,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum IntervalUnit {
    Seconds,
    Minutes,
    Hours,
}

impl IntervalUnit {
    pub const ALL: [Self; 3] = [Self::Seconds, Self::Minutes, Self::Hours];

    pub fn label(self) -> &'static str {
        match self {
            Self::Seconds => "seconds",
            Self::Minutes => "minutes",
            Self::Hours => "hours",
        }
    }

    pub fn cycle(self, forward: bool) -> Self {
        let i = Self::ALL.iter().position(|u| *u == self).unwrap_or(0);
        if forward {
            Self::ALL[(i + 1) % Self::ALL.len()]
        } else {
            Self::ALL[(i + Self::ALL.len() - 1) % Self::ALL.len()]
        }
    }
}

// ---------------------------------------------------------------------------
// Issue worker form
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SchedulePullRequestSources {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dependabot: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub own: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub others: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auto_merge: Option<bool>,
    #[serde(flatten)]
    pub extra: serde_json::Map<String, serde_json::Value>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleIssueWorkerConfig {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enabled: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repo: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub include_labels: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exclude_labels: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exclude_keywords: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exclude_numbers: Option<Vec<u64>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub order: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub skip_with_open_pr: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub issues: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pull_requests: Option<SchedulePullRequestSources>,
    /// Options this form does not edit (assignee, milestone, prompt template,
    /// newer daemon keys), preserved on save.
    #[serde(flatten)]
    pub extra: serde_json::Map<String, serde_json::Value>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IssueWorkerForm {
    pub enabled: bool,
    pub repo: String,
    pub issues: bool,
    pub dependabot: bool,
    pub own: bool,
    pub others: bool,
    pub auto_merge: bool,
    pub skip_with_open_pr: bool,
    pub order: String,
    pub include_labels: String,
    pub exclude_labels: String,
    pub exclude_keywords: String,
    pub exclude_numbers: String,
    saved: Option<Box<ScheduleIssueWorkerConfig>>,
}

impl Default for IssueWorkerForm {
    fn default() -> Self {
        Self {
            enabled: false,
            repo: String::new(),
            issues: true,
            dependabot: false,
            own: false,
            others: false,
            auto_merge: false,
            skip_with_open_pr: true,
            order: "oldest".to_string(),
            include_labels: String::new(),
            exclude_labels: String::new(),
            exclude_keywords: String::new(),
            exclude_numbers: String::new(),
            saved: None,
        }
    }
}

fn join_list<T: ToString>(items: &Option<Vec<T>>) -> String {
    items
        .iter()
        .flatten()
        .map(T::to_string)
        .collect::<Vec<_>>()
        .join(", ")
}

fn split_list(raw: &str) -> impl Iterator<Item = &str> {
    raw.split(',').map(str::trim).filter(|s| !s.is_empty())
}

/// Keeps the saved list while its text is untouched: labels may contain commas.
fn labels_from(text: &str, saved: &Option<Vec<String>>) -> Option<Vec<String>> {
    if text.trim() == join_list(saved).trim() {
        return saved.clone();
    }
    let items: Vec<String> = split_list(text).map(str::to_string).collect();
    (!items.is_empty()).then_some(items)
}

fn numbers_from(text: &str) -> Result<Option<Vec<u64>>, String> {
    let mut numbers = Vec::new();
    for part in split_list(text) {
        let n: u64 = part
            .parse()
            .map_err(|_| format!("Invalid excluded issue number \"{part}\"."))?;
        if n == 0 {
            return Err("Excluded issue numbers must be positive integers.".to_string());
        }
        numbers.push(n);
    }
    Ok((!numbers.is_empty()).then_some(numbers))
}

impl IssueWorkerForm {
    fn load(cfg: ScheduleIssueWorkerConfig) -> Self {
        let prs = cfg.pull_requests.clone().unwrap_or_default();
        Self {
            enabled: cfg.enabled.unwrap_or(true),
            repo: cfg.repo.clone().unwrap_or_default(),
            issues: cfg.issues.unwrap_or(true),
            dependabot: prs.dependabot.unwrap_or(false),
            own: prs.own.unwrap_or(false),
            others: prs.others.unwrap_or(false),
            auto_merge: prs.auto_merge.unwrap_or(false),
            skip_with_open_pr: cfg.skip_with_open_pr.unwrap_or(true),
            order: cfg.order.clone().unwrap_or_else(|| "oldest".to_string()),
            include_labels: join_list(&cfg.include_labels),
            exclude_labels: join_list(&cfg.exclude_labels),
            exclude_keywords: join_list(&cfg.exclude_keywords),
            exclude_numbers: join_list(&cfg.exclude_numbers),
            saved: Some(Box::new(cfg)),
        }
    }

    /// Whether the action carries a worker: an enabled one, or a saved disabled one.
    fn is_sent(&self) -> bool {
        self.enabled
            || self
                .saved
                .as_ref()
                .is_some_and(|s| s.enabled == Some(false))
    }

    pub fn can_auto_merge(&self) -> bool {
        self.dependabot || self.own
    }

    fn normalized(&self) -> Self {
        let mut out = self.clone();
        for text in [
            &mut out.repo,
            &mut out.include_labels,
            &mut out.exclude_labels,
            &mut out.exclude_keywords,
            &mut out.exclude_numbers,
        ] {
            *text = text.trim().to_string();
        }
        out.auto_merge &= out.can_auto_merge();
        out
    }

    fn build(&self) -> Result<ScheduleIssueWorkerConfig, String> {
        let has_source = self.issues || self.can_auto_merge() || self.others;
        if !has_source && self.enabled {
            return Err(
                "Issue worker needs at least one source: issues or pull requests.".to_string(),
            );
        }
        let was_saved = self.saved.is_some();
        let base = self.saved.as_deref().cloned().unwrap_or_default();
        // Sent for a new worker; a saved one only gains a key when the value changes.
        let explicit = |was: Option<bool>, value: bool| {
            (!was_saved || was.is_some() || !value).then_some(value)
        };
        // Sent if it was already set or differs from the daemon default.
        let flag = |was: Option<bool>, value: bool, default: bool| {
            (was.is_some() || value != default).then_some(value)
        };
        let was = base.pull_requests.clone().unwrap_or_default();
        let auto_merge = self.auto_merge && self.can_auto_merge();
        let sources_untouched = was_saved && {
            let old = Self::load(base.clone());
            (
                old.issues,
                old.dependabot,
                old.own,
                old.others,
                old.auto_merge,
            ) == (
                self.issues,
                self.dependabot,
                self.own,
                self.others,
                self.auto_merge,
            )
        };
        let (issues, pull_requests) = if sources_untouched {
            (base.issues, base.pull_requests.clone())
        } else {
            let prs = SchedulePullRequestSources {
                dependabot: flag(was.dependabot, self.dependabot, false),
                own: flag(was.own, self.own, false),
                others: flag(was.others, self.others, false),
                auto_merge: flag(was.auto_merge, auto_merge, false),
                extra: was.extra,
            };
            (
                // A disabled worker with no source would be rejected by the daemon.
                has_source
                    .then(|| flag(base.issues, self.issues, true))
                    .flatten(),
                (base.pull_requests.is_some() || prs != Default::default()).then_some(prs),
            )
        };
        let repo = self.repo.trim();
        let repo = if base.repo.as_deref().is_some_and(|r| r.trim() == repo) {
            base.repo.clone()
        } else {
            (!repo.is_empty()).then(|| repo.to_string())
        };
        let exclude_numbers = if self.exclude_numbers.trim() == join_list(&base.exclude_numbers) {
            base.exclude_numbers.clone()
        } else {
            match numbers_from(&self.exclude_numbers) {
                Ok(numbers) => numbers,
                // A disabled worker hides this field, so it keeps the saved value.
                Err(_) if !self.enabled => base.exclude_numbers.clone(),
                Err(e) => return Err(e),
            }
        };
        Ok(ScheduleIssueWorkerConfig {
            enabled: if was_saved {
                flag(base.enabled, self.enabled, true)
            } else {
                Some(self.enabled)
            },
            repo,
            include_labels: labels_from(&self.include_labels, &base.include_labels),
            exclude_labels: labels_from(&self.exclude_labels, &base.exclude_labels),
            exclude_keywords: labels_from(&self.exclude_keywords, &base.exclude_keywords),
            exclude_numbers,
            order: (!was_saved || base.order.is_some() || self.order != "oldest")
                .then(|| self.order.clone()),
            skip_with_open_pr: explicit(base.skip_with_open_pr, self.skip_with_open_pr),
            issues,
            pull_requests,
            extra: base.extra,
        })
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub enum RepoStatus {
    /// No folder to look up.
    #[default]
    Idle,
    Loading,
    Known(Vec<String>),
    /// The daemon predates the lookup.
    Unsupported,
    Failed,
}

/// GitHub repositories of the folder in the form.
#[derive(Debug, Clone, Default)]
pub struct RepoLookup {
    pub cwd: String,
    pub status: RepoStatus,
    /// Replies to a request of another generation are stale.
    pub generation: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WorkChoice {
    Issues,
    Prompt,
    FollowUp,
    Shell,
}

impl WorkChoice {
    const ALL: [Self; 4] = [Self::Issues, Self::Prompt, Self::FollowUp, Self::Shell];

    pub fn label(self) -> &'static str {
        match self {
            Self::Issues => "Issues and PRs",
            Self::Prompt => "Prompt",
            Self::FollowUp => "Follow-up",
            Self::Shell => "Shell",
        }
    }
}

// ---------------------------------------------------------------------------
// Quota paced trigger form
// ---------------------------------------------------------------------------

pub fn is_agy_bucket(bucket: &str) -> bool {
    bucket.starts_with("agy:")
}

fn format_ms_as_minutes(ms: f64) -> String {
    let mins = ms / 60_000.0;
    if mins.fract().abs() < 1e-6 {
        format!("{}", mins.round() as u64)
    } else {
        format!("{mins:.1}")
            .trim_end_matches('0')
            .trim_end_matches('.')
            .to_string()
    }
}

fn compact_number(n: &serde_json::Number) -> String {
    match n.as_f64() {
        Some(v) if v.fract() == 0.0 => format!("{}", v as i64),
        _ => n.to_string(),
    }
}

fn is_valid_hhmm(value: &str) -> bool {
    let Some((h, m)) = value.split_once(':') else {
        return false;
    };
    let two_digits = |v: &str| v.len() == 2 && v.bytes().all(|b| b.is_ascii_digit());
    two_digits(h) && two_digits(m) && h < "24" && m < "60"
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PacedBucketRow {
    pub bucket: String,
    pub enabled: Option<bool>,
    pub priority: String,
    pub model: String,
    pub effort: Option<String>,
    pub max_concurrent: String,
    /// Offered by the form but absent from the loaded schedule.
    padding: bool,
    extra: serde_json::Map<String, serde_json::Value>,
}

impl PacedBucketRow {
    fn default_for(bucket: &str) -> Self {
        Self {
            bucket: bucket.to_string(),
            enabled: Some(true),
            priority: "1".to_string(),
            model: String::new(),
            effort: None,
            max_concurrent: "1".to_string(),
            padding: false,
            extra: Default::default(),
        }
    }

    fn padding_for(bucket: &str) -> Self {
        Self {
            enabled: Some(false),
            padding: true,
            ..Self::default_for(bucket)
        }
    }

    fn from_config(cfg: &QuotaPacedBucketConfig) -> Self {
        let number = |n: &Option<serde_json::Number>| n.as_ref().map(compact_number);
        Self {
            bucket: cfg.bucket.clone(),
            enabled: cfg.enabled,
            priority: number(&cfg.priority).unwrap_or_default(),
            model: cfg.model.clone().unwrap_or_default(),
            effort: cfg.effort.clone(),
            max_concurrent: number(&cfg.max_concurrent).unwrap_or_default(),
            padding: false,
            extra: cfg.extra.clone(),
        }
    }

    pub fn is_enabled(&self) -> bool {
        self.enabled.unwrap_or(true)
    }

    /// An agy bucket always runs one job; its value is only editable when invalid.
    pub fn max_concurrent_editable(&self) -> bool {
        !is_agy_bucket(&self.bucket) || !matches!(self.max_concurrent.trim(), "" | "1")
    }

    pub fn to_config(&self) -> Result<QuotaPacedBucketConfig, String> {
        let bucket = self.bucket.trim();
        if bucket.is_empty() {
            return Err("Bucket ID cannot be empty.".to_string());
        }
        let prio_raw = self.priority.trim();
        let priority = if prio_raw.is_empty() {
            None
        } else {
            let p: f64 = prio_raw
                .parse()
                .map_err(|_| format!("Priority for {bucket} must be a number in (0, 100]."))?;
            if !p.is_finite() || p <= 0.0 || p > 100.0 {
                return Err(format!(
                    "Priority for {bucket} must be between 0 (exclusive) and 100."
                ));
            }
            if p.fract() == 0.0 {
                Some(serde_json::Number::from(p as u64))
            } else {
                serde_json::Number::from_f64(p)
            }
        };
        let mc_raw = self.max_concurrent.trim();
        let max_concurrent = if mc_raw.is_empty() {
            None
        } else {
            let mc: u32 = mc_raw
                .parse()
                .map_err(|_| format!("Max concurrent for {bucket} must be a whole number."))?;
            if !(1..=MAX_CONCURRENT_LIMIT).contains(&mc) {
                return Err(format!(
                    "Max concurrent for {bucket} must be between 1 and {MAX_CONCURRENT_LIMIT}."
                ));
            }
            if is_agy_bucket(bucket) && mc > 1 {
                return Err(format!(
                    "Max concurrent must be 1 for agy bucket \"{bucket}\"."
                ));
            }
            Some(serde_json::Number::from(mc))
        };
        let model = self.model.trim();
        Ok(QuotaPacedBucketConfig {
            bucket: bucket.to_string(),
            enabled: self.enabled,
            model: (!model.is_empty()).then(|| model.to_string()),
            effort: self.effort.clone().filter(|e| !e.trim().is_empty()),
            priority,
            max_concurrent,
            extra: self.extra.clone(),
        })
    }

    fn cycle_effort(&mut self, forward: bool) {
        let len = PACED_EFFORTS.len() + 1;
        // 0 is "auto"; 1.. index PACED_EFFORTS.
        let cur = self
            .effort
            .as_deref()
            .and_then(|e| PACED_EFFORTS.iter().position(|o| *o == e))
            .map_or(0, |i| i + 1);
        let next = if forward {
            (cur + 1) % len
        } else {
            (cur + len - 1) % len
        };
        self.effort = next.checked_sub(1).map(|i| PACED_EFFORTS[i].to_string());
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PacedWindowRow {
    pub name: String,
    pub start_time: String,
    pub end_time: String,
    pub min_five_hour_pct: String,
    pub allow_run: Option<bool>,
    pub allow_expiring_surplus: Option<bool>,
    // Not editable in any client; preserved so edits don't drop them.
    days: Option<Vec<u8>>,
    min_weekly_pct: Option<serde_json::Number>,
    expiring_threshold_ms: Option<serde_json::Number>,
    max_duration_ms: Option<serde_json::Number>,
    extra: serde_json::Map<String, serde_json::Value>,
}

impl PacedWindowRow {
    fn new_blank() -> Self {
        Self {
            name: String::new(),
            start_time: "09:00".to_string(),
            end_time: "18:00".to_string(),
            min_five_hour_pct: "20".to_string(),
            allow_run: Some(true),
            allow_expiring_surplus: Some(true),
            days: None,
            min_weekly_pct: None,
            expiring_threshold_ms: None,
            max_duration_ms: None,
            extra: Default::default(),
        }
    }

    fn preset(name: &str, start: &str, end: &str, floor: &str, drain: bool) -> Self {
        Self {
            name: name.to_string(),
            start_time: start.to_string(),
            end_time: end.to_string(),
            min_five_hour_pct: floor.to_string(),
            allow_expiring_surplus: Some(drain),
            ..Self::new_blank()
        }
    }

    fn day_night() -> Vec<Self> {
        vec![
            Self::preset("Interactive", "09:00", "20:00", "35", false),
            Self::preset("Off-peak", "20:00", "09:00", "10", true),
        ]
    }

    fn from_window(w: &QuotaPacedTimeWindow) -> Self {
        Self {
            name: w.name.clone().unwrap_or_default(),
            start_time: w.start_time.clone(),
            end_time: w.end_time.clone(),
            min_five_hour_pct: compact_number(&w.min_five_hour_pct),
            allow_run: w.allow_run,
            allow_expiring_surplus: w.allow_expiring_surplus,
            days: w.days.clone(),
            min_weekly_pct: w.min_weekly_pct.clone(),
            expiring_threshold_ms: w.expiring_threshold_ms.clone(),
            max_duration_ms: w.max_duration_ms.clone(),
            extra: w.extra.clone(),
        }
    }

    /// `index` is zero based; messages count from one.
    pub fn to_window(&self, index: usize) -> Result<QuotaPacedTimeWindow, String> {
        let n = index + 1;
        let start = self.start_time.trim();
        let end = self.end_time.trim();
        if !is_valid_hhmm(start) {
            return Err(format!(
                "Window {n} start time must be HH:MM (00:00–23:59)."
            ));
        }
        if !is_valid_hhmm(end) {
            return Err(format!("Window {n} end time must be HH:MM (00:00–23:59)."));
        }
        let raw = self.min_five_hour_pct.trim();
        let floor: f64 = raw
            .parse()
            .map_err(|_| format!("Window {n} min 5h % must be a number (0–100)."))?;
        if !(0.0..=100.0).contains(&floor) {
            return Err(format!("Window {n} min 5h % must be between 0 and 100."));
        }
        let floor = if floor.fract() == 0.0 {
            serde_json::Number::from(floor as u64)
        } else {
            serde_json::Number::from_f64(floor)
                .ok_or_else(|| format!("Window {n} min 5h % must be a number (0–100)."))?
        };
        let name = self.name.trim();
        Ok(QuotaPacedTimeWindow {
            name: (!name.is_empty()).then(|| name.to_string()),
            days: self.days.clone(),
            start_time: start.to_string(),
            end_time: end.to_string(),
            min_five_hour_pct: floor,
            min_weekly_pct: self.min_weekly_pct.clone(),
            allow_run: self.allow_run,
            allow_expiring_surplus: self.allow_expiring_surplus,
            expiring_threshold_ms: self.expiring_threshold_ms.clone(),
            max_duration_ms: self.max_duration_ms.clone(),
            extra: self.extra.clone(),
        })
    }
}

/// A duration typed in minutes that remembers the milliseconds it was loaded from.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PacedMinutes {
    pub text: String,
    original: Option<serde_json::Number>,
}

impl PacedMinutes {
    fn new(text: &str) -> Self {
        Self {
            text: text.to_string(),
            original: None,
        }
    }

    fn from_ms(ms: &Option<serde_json::Number>) -> Self {
        Self {
            text: ms
                .as_ref()
                .and_then(|n| n.as_f64())
                .map(format_ms_as_minutes)
                .unwrap_or_default(),
            original: ms.clone(),
        }
    }

    fn to_ms(
        &self,
        label: &str,
        min_ms: u64,
        max_ms: u64,
    ) -> Result<Option<serde_json::Number>, String> {
        let trimmed = self.text.trim();
        if trimmed.is_empty() {
            return Ok(None);
        }
        // Untouched values keep their exact milliseconds.
        if let Some(orig) = &self.original
            && orig.as_f64().map(format_ms_as_minutes).as_deref() == Some(trimmed)
        {
            return Ok(Some(orig.clone()));
        }
        let mins: f64 = trimmed
            .parse()
            .map_err(|_| format!("{label} must be a valid number."))?;
        if !mins.is_finite() || mins < 0.0 {
            return Err(format!("{label} must be a positive number."));
        }
        let ms = (mins * 60_000.0).round() as u64;
        if ms < min_ms || ms > max_ms {
            return Err(format!(
                "{label} must be between {} and {}.",
                format_duration_ms(min_ms),
                format_duration_ms(max_ms)
            ));
        }
        Ok(Some(serde_json::Number::from(ms)))
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PacedForm {
    pub buckets: Vec<PacedBucketRow>,
    pub timezone: String,
    pub windows: Vec<PacedWindowRow>,
    /// The loaded schedule sent an explicit empty window list.
    empty_windows_listed: bool,
    pub min_duration: PacedMinutes,
    pub max_duration: PacedMinutes,
    pub grace_period: PacedMinutes,
    pub max_concurrent_global: String,
    extra: serde_json::Map<String, serde_json::Value>,
    /// Which time window shows its fields.
    pub open_window: Option<usize>,
}

impl Default for PacedForm {
    fn default() -> Self {
        Self {
            buckets: DEFAULT_PACED_BUCKETS
                .iter()
                .map(|b| PacedBucketRow::default_for(b))
                .collect(),
            timezone: String::new(),
            windows: PacedWindowRow::day_night(),
            empty_windows_listed: false,
            min_duration: PacedMinutes::new("10"),
            max_duration: PacedMinutes::new("45"),
            grace_period: PacedMinutes::new("3"),
            max_concurrent_global: "1".to_string(),
            extra: Default::default(),
            open_window: None,
        }
    }
}

impl PacedForm {
    fn load(trigger: &ScheduleTrigger) -> Option<Self> {
        let ScheduleTrigger::QuotaPaced {
            buckets,
            timezone,
            windows,
            min_duration_ms,
            max_duration_ms,
            grace_period_ms,
            max_concurrent_global,
            extra,
        } = trigger
        else {
            return None;
        };
        let mut rows: Vec<_> = buckets.iter().map(PacedBucketRow::from_config).collect();
        for bucket in DEFAULT_PACED_BUCKETS {
            if !rows.iter().any(|r| r.bucket == bucket) {
                rows.push(PacedBucketRow::padding_for(bucket));
            }
        }
        Some(Self {
            buckets: rows,
            timezone: timezone.clone().unwrap_or_default(),
            windows: windows
                .iter()
                .flatten()
                .map(PacedWindowRow::from_window)
                .collect(),
            empty_windows_listed: windows.as_ref().is_some_and(Vec::is_empty),
            min_duration: PacedMinutes::from_ms(min_duration_ms),
            max_duration: PacedMinutes::from_ms(max_duration_ms),
            grace_period: PacedMinutes::from_ms(grace_period_ms),
            max_concurrent_global: max_concurrent_global
                .as_ref()
                .map(compact_number)
                .unwrap_or_default(),
            extra: extra.clone(),
            open_window: None,
        })
    }

    /// The comparable content: trimmed text and no view state.
    fn normalized(&self) -> Self {
        let mut out = self.clone();
        let trim = |s: &mut String| *s = s.trim().to_string();
        for b in &mut out.buckets {
            trim(&mut b.priority);
            trim(&mut b.model);
            trim(&mut b.max_concurrent);
        }
        for w in &mut out.windows {
            trim(&mut w.name);
            trim(&mut w.start_time);
            trim(&mut w.end_time);
            trim(&mut w.min_five_hour_pct);
        }
        trim(&mut out.timezone);
        trim(&mut out.min_duration.text);
        trim(&mut out.max_duration.text);
        trim(&mut out.grace_period.text);
        trim(&mut out.max_concurrent_global);
        out.open_window = None;
        out
    }

    fn build(&self) -> Result<ScheduleTrigger, String> {
        if self.buckets.is_empty() {
            return Err("Configure at least one quota bucket.".to_string());
        }
        if !self.buckets.iter().any(PacedBucketRow::is_enabled) {
            return Err("Enable at least one quota bucket.".to_string());
        }
        let mut buckets = Vec::with_capacity(self.buckets.len());
        for row in &self.buckets {
            // A bucket the schedule never had is not added while it stays off.
            if row.padding && *row == PacedBucketRow::padding_for(&row.bucket) {
                continue;
            }
            buckets.push(row.to_config()?);
        }
        let windows = self
            .windows
            .iter()
            .enumerate()
            .map(|(i, w)| w.to_window(i))
            .collect::<Result<Vec<_>, _>>()?;
        let windows = (!windows.is_empty() || self.empty_windows_listed).then_some(windows);
        let min_duration_ms = self.min_duration.to_ms(
            "Min duration (m)",
            MIN_PACED_DURATION_MS,
            MAX_PACED_DURATION_MS,
        )?;
        let max_duration_ms = self.max_duration.to_ms(
            "Max duration (m)",
            MIN_PACED_DURATION_MS,
            MAX_PACED_DURATION_MS,
        )?;
        let ms = |n: &Option<serde_json::Number>, default: u64| {
            n.as_ref()
                .and_then(|n| n.as_f64())
                .unwrap_or(default as f64)
        };
        if ms(&min_duration_ms, DEFAULT_MIN_PACED_MS) > ms(&max_duration_ms, DEFAULT_MAX_PACED_MS) {
            return Err("Min duration must not exceed max duration.".to_string());
        }
        let grace_period_ms = self.grace_period.to_ms(
            "Grace period (m)",
            MIN_GRACE_PERIOD_MS,
            MAX_GRACE_PERIOD_MS,
        )?;
        let global = self.max_concurrent_global.trim();
        let max_concurrent_global = if global.is_empty() {
            None
        } else {
            let v: u32 = global
                .parse()
                .map_err(|_| "Max concurrent global must be a whole number.".to_string())?;
            if !(1..=MAX_CONCURRENT_LIMIT).contains(&v) {
                return Err(format!(
                    "Max concurrent global must be between 1 and {MAX_CONCURRENT_LIMIT}."
                ));
            }
            Some(serde_json::Number::from(v))
        };
        let tz = self.timezone.trim();
        Ok(ScheduleTrigger::QuotaPaced {
            buckets,
            timezone: (!tz.is_empty()).then(|| tz.to_string()),
            windows,
            min_duration_ms,
            max_duration_ms,
            grace_period_ms,
            max_concurrent_global,
            extra: self.extra.clone(),
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct TriggerSnapshot {
    kind: TriggerKind,
    at_input: String,
    interval_value: String,
    interval_unit: IntervalUnit,
    cron_expression: String,
    cron_timezone: String,
    quota_bucket: String,
    min_five_hour_pct: String,
    require_weekly_available: bool,
    wait_for_reset: bool,
    paced: Option<PacedForm>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ActionSnapshot {
    kind: ActionKind,
    cwd: String,
    agent: ScheduleAgent,
    prompt: String,
    model: String,
    effort: Option<EffortLevel>,
    permission_mode: ClaudePermissionMode,
    safe_mode: bool,
    worktree: bool,
    browser_tools: bool,
    require_approval_for_external_github: bool,
    disable_skills: bool,
    billing_mode: Option<String>,
    session_id: String,
    shell_command: String,
    shell_timeout_ms: String,
    issue_worker: Option<IssueWorkerForm>,
}

#[derive(Debug, Clone)]
struct FormSnapshot {
    name: String,
    missed_policy: ScheduleMissedPolicy,
    trigger: TriggerSnapshot,
    action: ActionSnapshot,
}

#[derive(Debug, Clone)]
pub struct ScheduleDefaults {
    pub cwd: String,
    pub agent: AgentType,
    pub model: Option<String>,
    pub effort: Option<EffortLevel>,
    pub live_session_id: Option<String>,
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
    // Trigger: quota_paced
    pub paced: PacedForm,
    /// Action to restore when leaving quota pacing, which only runs new sessions here.
    unpaced_action: Option<ActionKind>,
    /// Trigger to restore when leaving the issue worker, which forces quota pacing.
    trigger_before_work: Option<TriggerKind>,
    pub issue_worker: IssueWorkerForm,
    pub repos: RepoLookup,
    /// Until toggled by hand, new quota paced schedules default to a worktree.
    worktree_touched: bool,
    // Action: new_session
    pub cwd: String,
    pub agent: ScheduleAgent,
    pub prompt: String,
    pub model: String,
    pub effort: Option<EffortLevel>,
    pub permission_mode: ClaudePermissionMode,
    pub safe_mode: bool,
    pub worktree: bool,
    pub browser_tools: bool,
    pub require_approval_for_external_github: bool,
    pub disable_skills: bool,
    pub billing_mode: Option<String>,
    // Action: follow_up (ONLY ever prefilled with live active_session.session_id)
    pub session_id: String,
    // Action: shell
    pub shell_command: String,
    pub shell_timeout_ms: String,
    // Snapshot captured by `from_job` for minimal PATCH diff.
    original: Option<FormSnapshot>,
}

impl ScheduleForm {
    pub fn new_default(defaults: &ScheduleDefaults) -> Self {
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
            quota_bucket: quota_bucket_for_agent(defaults.agent, defaults.model.as_deref()),
            min_five_hour_pct: String::new(),
            require_weekly_available: true,
            wait_for_reset: false,
            paced: PacedForm::default(),
            unpaced_action: None,
            trigger_before_work: None,
            issue_worker: IssueWorkerForm::default(),
            repos: RepoLookup::default(),
            worktree_touched: false,
            cwd: defaults.cwd.clone(),
            agent: ScheduleAgent::Known(defaults.agent),
            prompt: String::new(),
            model: defaults.model.clone().unwrap_or_default(),
            effort: if agent_supports_effort(defaults.agent) {
                defaults.effort
            } else {
                None
            },
            permission_mode: ClaudePermissionMode::Auto,
            safe_mode: false,
            worktree: false,
            browser_tools: false,
            require_approval_for_external_github: false,
            disable_skills: false,
            billing_mode: None,
            session_id: defaults.live_session_id.clone().unwrap_or_default(),
            shell_command: String::new(),
            shell_timeout_ms: String::new(),
            original: None,
        }
    }

    pub fn from_job(job: &ScheduleJob) -> Self {
        let defaults = ScheduleDefaults {
            cwd: String::new(),
            agent: AgentType::Agy,
            model: None,
            effort: None,
            live_session_id: None,
        };
        let mut form = Self::new_default(&defaults);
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
                if *every_ms >= 3_600_000 && every_ms.is_multiple_of(3_600_000) {
                    form.interval_value = (every_ms / 3_600_000).to_string();
                    form.interval_unit = IntervalUnit::Hours;
                } else if *every_ms >= 60_000 && every_ms.is_multiple_of(60_000) {
                    form.interval_value = (every_ms / 60_000).to_string();
                    form.interval_unit = IntervalUnit::Minutes;
                } else {
                    form.interval_value = (*every_ms / 1_000).max(1).to_string();
                    form.interval_unit = IntervalUnit::Seconds;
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
                    .map(|v| {
                        if v.fract() == 0.0 {
                            format!("{}", v as i64)
                        } else {
                            v.to_string()
                        }
                    })
                    .unwrap_or_default();
                form.require_weekly_available = require_weekly_available.unwrap_or(true);
                form.wait_for_reset = wait_for_reset.unwrap_or(false);
            }
            ScheduleTrigger::QuotaPaced { .. } => {
                form.trigger_kind = TriggerKind::QuotaPaced;
                form.paced = PacedForm::load(&job.trigger).unwrap_or_default();
            }
            // Not editable here: see `ScheduleJob::edit_blocker`.
            ScheduleTrigger::Unsupported(_) => {}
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
                require_approval_for_external_github,
                disable_skills,
                billing_mode,
                issue_worker,
                ..
            } => {
                if let Some(cfg) = issue_worker
                    .as_ref()
                    .and_then(|v| ScheduleIssueWorkerConfig::deserialize(v).ok())
                {
                    form.issue_worker = IssueWorkerForm::load(cfg);
                }
                form.action_kind = ActionKind::NewSession;
                form.cwd = cwd.clone();
                form.agent = agent.clone();
                form.prompt = prompt.clone();
                form.model = model.clone().unwrap_or_default();
                form.effort = *effort;
                form.permission_mode = permission_mode.unwrap_or(ClaudePermissionMode::Auto);
                form.safe_mode = safe_mode.unwrap_or(false);
                form.worktree = worktree.unwrap_or(false);
                form.browser_tools = browser_tools.unwrap_or(false);
                form.require_approval_for_external_github =
                    require_approval_for_external_github.unwrap_or(false);
                form.disable_skills = disable_skills.unwrap_or(false);
                form.billing_mode = billing_mode.clone();
                form.session_id.clear();
            }
            ScheduleAction::FollowUp {
                session_id,
                prompt,
                require_approval_for_external_github,
            } => {
                form.require_approval_for_external_github =
                    require_approval_for_external_github.unwrap_or(false);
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
                form.session_id.clear();
            }
            ScheduleAction::Unsupported(_) => {}
        }
        form.original = Some(FormSnapshot {
            name: form.name.trim().to_string(),
            missed_policy: form.missed_policy,
            trigger: form.trigger_snapshot(),
            action: form.action_snapshot(),
        });
        form
    }

    fn trigger_snapshot(&self) -> TriggerSnapshot {
        match self.trigger_kind {
            TriggerKind::At => TriggerSnapshot {
                kind: TriggerKind::At,
                at_input: self.at_input.trim().to_string(),
                interval_value: String::new(),
                interval_unit: IntervalUnit::Minutes,
                cron_expression: String::new(),
                cron_timezone: String::new(),
                quota_bucket: String::new(),
                min_five_hour_pct: String::new(),
                require_weekly_available: false,
                wait_for_reset: false,
                paced: None,
            },
            TriggerKind::Interval => TriggerSnapshot {
                kind: TriggerKind::Interval,
                at_input: String::new(),
                interval_value: self.interval_value.trim().to_string(),
                interval_unit: self.interval_unit,
                cron_expression: String::new(),
                cron_timezone: String::new(),
                quota_bucket: String::new(),
                min_five_hour_pct: String::new(),
                require_weekly_available: false,
                wait_for_reset: false,
                paced: None,
            },
            TriggerKind::Cron => TriggerSnapshot {
                kind: TriggerKind::Cron,
                at_input: String::new(),
                interval_value: String::new(),
                interval_unit: IntervalUnit::Minutes,
                cron_expression: self.cron_expression.trim().to_string(),
                cron_timezone: self.cron_timezone.trim().to_string(),
                quota_bucket: String::new(),
                min_five_hour_pct: String::new(),
                require_weekly_available: false,
                wait_for_reset: false,
                paced: None,
            },
            TriggerKind::QuotaPaced => TriggerSnapshot {
                kind: TriggerKind::QuotaPaced,
                at_input: String::new(),
                interval_value: String::new(),
                interval_unit: IntervalUnit::Minutes,
                cron_expression: String::new(),
                cron_timezone: String::new(),
                quota_bucket: String::new(),
                min_five_hour_pct: String::new(),
                require_weekly_available: false,
                wait_for_reset: false,
                paced: Some(self.paced.normalized()),
            },
            TriggerKind::QuotaReady => TriggerSnapshot {
                kind: TriggerKind::QuotaReady,
                at_input: String::new(),
                interval_value: String::new(),
                interval_unit: IntervalUnit::Minutes,
                cron_expression: String::new(),
                cron_timezone: String::new(),
                quota_bucket: self.quota_bucket.trim().to_string(),
                min_five_hour_pct: self.min_five_hour_pct.trim().to_string(),
                require_weekly_available: self.require_weekly_available,
                wait_for_reset: self.wait_for_reset,
                paced: None,
            },
        }
    }

    fn action_snapshot(&self) -> ActionSnapshot {
        match self.action_kind {
            ActionKind::NewSession => ActionSnapshot {
                kind: ActionKind::NewSession,
                cwd: self.cwd.trim().to_string(),
                agent: self.agent.clone(),
                prompt: self.prompt.trim().to_string(),
                model: self.model.trim().to_string(),
                effort: if self.agent.supports_effort() {
                    self.effort
                } else {
                    None
                },
                permission_mode: self.permission_mode,
                safe_mode: self.safe_mode,
                worktree: self.worktree,
                browser_tools: self.browser_tools,
                require_approval_for_external_github: self.require_approval_for_external_github,
                disable_skills: self.disable_skills,
                billing_mode: self.billing_mode.clone(),
                session_id: String::new(),
                shell_command: String::new(),
                shell_timeout_ms: String::new(),
                issue_worker: self.sent_issue_worker().map(IssueWorkerForm::normalized),
            },
            ActionKind::FollowUp => ActionSnapshot {
                kind: ActionKind::FollowUp,
                cwd: String::new(),
                agent: ScheduleAgent::Known(AgentType::Agy),
                prompt: self.prompt.trim().to_string(),
                model: String::new(),
                effort: None,
                permission_mode: ClaudePermissionMode::Auto,
                safe_mode: false,
                worktree: false,
                browser_tools: false,
                require_approval_for_external_github: self.require_approval_for_external_github,
                disable_skills: false,
                billing_mode: None,
                session_id: self.session_id.trim().to_string(),
                shell_command: String::new(),
                shell_timeout_ms: String::new(),
                issue_worker: None,
            },
            ActionKind::Shell => ActionSnapshot {
                kind: ActionKind::Shell,
                cwd: self.cwd.trim().to_string(),
                agent: ScheduleAgent::Known(AgentType::Agy),
                prompt: String::new(),
                model: String::new(),
                effort: None,
                permission_mode: ClaudePermissionMode::Auto,
                safe_mode: false,
                worktree: false,
                browser_tools: false,
                require_approval_for_external_github: false,
                disable_skills: false,
                billing_mode: None,
                session_id: String::new(),
                shell_command: self.shell_command.trim().to_string(),
                shell_timeout_ms: self.shell_timeout_ms.trim().to_string(),
                issue_worker: None,
            },
        }
    }

    pub fn set_agent(&mut self, agent: ScheduleAgent) {
        if self.agent != agent {
            self.agent = agent;
            self.model.clear();
            self.effort = None;
            self.billing_mode = None;
        }
    }

    fn sent_issue_worker(&self) -> Option<&IssueWorkerForm> {
        (self.trigger_kind == TriggerKind::QuotaPaced
            && self.action_kind == ActionKind::NewSession
            && self.issue_worker.is_sent())
        .then_some(&self.issue_worker)
    }

    pub fn work(&self) -> WorkChoice {
        match self.action_kind {
            ActionKind::NewSession
                if self.trigger_kind == TriggerKind::QuotaPaced && self.issue_worker.enabled =>
            {
                WorkChoice::Issues
            }
            ActionKind::NewSession => WorkChoice::Prompt,
            ActionKind::FollowUp => WorkChoice::FollowUp,
            ActionKind::Shell => WorkChoice::Shell,
        }
    }

    /// Switches the kind of work without dropping anything typed for the others.
    pub fn set_work(&mut self, work: WorkChoice) {
        self.unpaced_action = None;
        self.action_kind = match work {
            WorkChoice::Issues | WorkChoice::Prompt => ActionKind::NewSession,
            WorkChoice::FollowUp => ActionKind::FollowUp,
            WorkChoice::Shell => ActionKind::Shell,
        };
        self.issue_worker.enabled = work == WorkChoice::Issues;
        if work == WorkChoice::Issues {
            if self.trigger_kind != TriggerKind::QuotaPaced {
                let previous = self.trigger_kind;
                self.set_trigger_kind(TriggerKind::QuotaPaced);
                self.trigger_before_work = Some(previous);
            }
        } else if let Some(previous) = self.trigger_before_work.take() {
            self.set_trigger_kind(previous);
        } else if self.trigger_kind == TriggerKind::QuotaPaced && work != WorkChoice::Prompt {
            self.set_trigger_kind(TriggerKind::At);
        }
    }

    /// The lookup result for the folder as currently typed.
    pub fn repo_status(&self) -> &RepoStatus {
        if self.repos.cwd == self.cwd.trim() {
            &self.repos.status
        } else {
            &RepoStatus::Idle
        }
    }

    /// Why the issue worker repository cannot be used in the folder, when that is known.
    pub fn repo_mismatch(&self) -> Option<String> {
        let repo = self.issue_worker.repo.trim();
        if self.work() != WorkChoice::Issues || repo.is_empty() {
            return None;
        }
        let RepoStatus::Known(repos) = self.repo_status() else {
            return None;
        };
        if repos.is_empty() || repos.iter().any(|r| r.eq_ignore_ascii_case(repo)) {
            return None;
        }
        Some(format!(
            "Repository {repo} is not a GitHub remote of this folder ({}).",
            repos.join(", ")
        ))
    }

    /// A saved repository cannot be checked until the folder was looked up.
    fn repo_check_pending(&self) -> bool {
        let cwd = self.cwd.trim();
        self.work() == WorkChoice::Issues
            && !self.issue_worker.repo.trim().is_empty()
            && !cwd.is_empty()
            && (self.repos.cwd != cwd || self.repos.status == RepoStatus::Loading)
    }

    pub fn set_trigger_kind(&mut self, kind: TriggerKind) {
        self.trigger_before_work = None;
        let was_paced = self.trigger_kind == TriggerKind::QuotaPaced;
        let paced = kind == TriggerKind::QuotaPaced;
        self.trigger_kind = kind;
        if was_paced != paced {
            if paced && self.action_kind != ActionKind::NewSession {
                self.unpaced_action = Some(self.action_kind);
                self.action_kind = ActionKind::NewSession;
            } else if !paced && let Some(action) = self.unpaced_action.take() {
                self.action_kind = action;
            }
            if self.original.is_none() && !self.worktree_touched {
                self.worktree = paced;
            }
        }
        if !self.missed_policy_touched {
            self.missed_policy = kind.default_missed_policy();
        }
    }

    pub fn build_create_request(&self) -> Result<CreateScheduleRequest, String> {
        let name = self.name.trim();
        if name.chars().count() > MAX_NAME_LEN {
            return Err(format!(
                "Schedule name must not exceed {MAX_NAME_LEN} characters."
            ));
        }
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
        if name.chars().count() > MAX_NAME_LEN {
            return Err(format!(
                "Schedule name must not exceed {MAX_NAME_LEN} characters."
            ));
        }
        let Some(orig) = &self.original else {
            return Ok(UpdateScheduleRequest {
                name: Some(name.to_string()),
                trigger: Some(self.build_trigger()?),
                action: Some(self.build_action()?),
                missed_policy: Some(self.missed_policy),
            });
        };
        let name_field = (name != orig.name).then(|| name.to_string());
        let trigger_field = if self.trigger_snapshot() != orig.trigger {
            Some(self.build_trigger()?)
        } else {
            None
        };
        let action_field = if self.action_snapshot() != orig.action {
            Some(self.build_action()?)
        } else {
            None
        };
        let missed_field = (self.missed_policy != orig.missed_policy).then_some(self.missed_policy);
        Ok(UpdateScheduleRequest {
            name: name_field,
            trigger: trigger_field,
            action: action_field,
            missed_policy: missed_field,
        })
    }

    fn build_trigger(&self) -> Result<ScheduleTrigger, String> {
        match self.trigger_kind {
            TriggerKind::QuotaPaced => self.paced.build(),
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
                let every_ms = match self.interval_unit {
                    IntervalUnit::Seconds => value.saturating_mul(1_000),
                    IntervalUnit::Minutes => value.saturating_mul(60_000),
                    IntervalUnit::Hours => value.saturating_mul(3_600_000),
                };
                if !(MIN_INTERVAL_MS..=MAX_INTERVAL_MS).contains(&every_ms) {
                    return Err("Interval must be between 60 seconds and 365 days.".to_string());
                }
                Ok(ScheduleTrigger::Interval { every_ms })
            }
            TriggerKind::Cron => {
                let expression = self.cron_expression.trim();
                if expression.split_whitespace().count() != 5 {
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
                    None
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
                let issue_worker = self
                    .sent_issue_worker()
                    .map(IssueWorkerForm::build)
                    .transpose()?;
                let prompt = self.prompt.trim();
                if prompt.is_empty()
                    && !issue_worker
                        .as_ref()
                        .is_some_and(|_| self.issue_worker.enabled)
                {
                    return Err("Prompt is required.".to_string());
                }
                let model = self.model.trim();
                Ok(ScheduleAction::NewSession {
                    cwd: cwd.to_string(),
                    agent: self.agent.clone(),
                    prompt: prompt.to_string(),
                    model: (!model.is_empty()).then(|| model.to_string()),
                    effort: if self.agent.supports_effort() {
                        self.effort
                    } else {
                        None
                    },
                    permission_mode: Some(self.permission_mode),
                    safe_mode: self.safe_mode.then_some(true),
                    worktree: self.worktree.then_some(true),
                    browser_tools: self.browser_tools.then_some(true),
                    require_approval_for_external_github: self
                        .require_approval_for_external_github
                        .then_some(true),
                    disable_skills: self.disable_skills.then_some(true),
                    billing_mode: self.billing_mode.clone(),
                    issue_worker: issue_worker
                        .map(serde_json::to_value)
                        .transpose()
                        .map_err(|e| e.to_string())?,
                    extra: Default::default(),
                })
            }
            ActionKind::FollowUp => {
                let session_id = self.session_id.trim();
                if session_id.is_empty() {
                    return Err("Live session ID is required for follow-up.".to_string());
                }
                let prompt = self.prompt.trim();
                if prompt.is_empty() {
                    return Err("Prompt is required.".to_string());
                }
                Ok(ScheduleAction::FollowUp {
                    session_id: session_id.to_string(),
                    prompt: prompt.to_string(),
                    require_approval_for_external_github: self
                        .require_approval_for_external_github
                        .then_some(true),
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
                    if !(MIN_SHELL_TIMEOUT_MS..=MAX_SHELL_TIMEOUT_MS).contains(&v) {
                        return Err(format!(
                            "Timeout must be between {MIN_SHELL_TIMEOUT_MS} and {MAX_SHELL_TIMEOUT_MS} ms (1s–30m)."
                        ));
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
        ScheduleAction::NewSession {
            prompt,
            issue_worker: Some(worker),
            ..
        } if prompt.trim().is_empty()
            && worker.get("enabled") != Some(&serde_json::Value::Bool(false)) =>
        {
            "GitHub issue worker"
        }
        ScheduleAction::NewSession { prompt, .. } | ScheduleAction::FollowUp { prompt, .. } => {
            prompt.lines().next().unwrap_or("Scheduled chat").trim()
        }
        ScheduleAction::Unsupported(_) => "Scheduled job",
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

// ---------------------------------------------------------------------------
// Persistent daemon schedule state (lives on App so stream updates persist)
// ---------------------------------------------------------------------------

fn is_strictly_older_timestamp(incoming: &str, existing: &str) -> bool {
    match (
        DateTime::parse_from_rfc3339(incoming),
        DateTime::parse_from_rfc3339(existing),
    ) {
        (Ok(inc), Ok(ex)) => inc < ex,
        _ => incoming < existing,
    }
}

#[derive(Debug, Default, Clone)]
pub struct SchedulesState {
    pub jobs: Vec<ScheduleJob>,
    pub runs_by_job: HashMap<String, Vec<ScheduleRun>>,
    pub runs_loading: HashSet<String>,
    pub runs_error: HashMap<String, String>,
    pub submit_req_id: u64,
    pub submit_busy: bool,
    pub op_busy: bool,
    /// Job whose external approval decision is in flight.
    pub approval_busy: Option<String>,
    /// Last repository lookup sent; outlives forms so late replies stay stale.
    pub repo_generation: u64,
    pub held_by_job: HashMap<String, Vec<HeldIssue>>,
    pub list_loading: bool,
    pub list_error: Option<String>,
}

impl SchedulesState {
    pub fn reset_for_connection(&mut self) {
        self.jobs.clear();
        self.runs_by_job.clear();
        self.runs_loading.clear();
        self.runs_error.clear();
        self.held_by_job.clear();
        self.repo_generation = self.repo_generation.wrapping_add(1);
        self.submit_req_id = self.submit_req_id.wrapping_add(1);
        self.submit_busy = false;
        self.op_busy = false;
        self.approval_busy = None;
        self.list_loading = false;
        self.list_error = None;
    }

    pub fn invalidate_submit(&mut self) -> u64 {
        self.submit_req_id = self.submit_req_id.wrapping_add(1);
        self.submit_busy = false;
        self.submit_req_id
    }

    pub fn next_submit_req(&mut self) -> u64 {
        self.submit_req_id = self.submit_req_id.wrapping_add(1);
        self.submit_busy = true;
        self.submit_req_id
    }

    pub fn upsert_job(&mut self, job: ScheduleJob) {
        if let Some(existing) = self.jobs.iter_mut().find(|j| j.id == job.id) {
            if is_strictly_older_timestamp(&job.updated_at, &existing.updated_at) {
                return;
            }
            *existing = job;
        } else {
            self.jobs.push(job);
        }
        self.sort_jobs();
    }

    pub fn upsert_run(&mut self, run: ScheduleRun) {
        let list = self.runs_by_job.entry(run.job_id.clone()).or_default();
        if let Some(existing) = list.iter_mut().find(|r| r.id == run.id) {
            let existing_terminal = !matches!(existing.status, ScheduleRunStatus::Running);
            if existing_terminal && run.status == ScheduleRunStatus::Running {
                return;
            }
            *existing = run;
        } else {
            list.push(run);
        }
        list.sort_by(|a, b| b.triggered_at.cmp(&a.triggered_at));
    }

    pub fn sort_jobs(&mut self) {
        self.jobs.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
    }

    pub fn job_by_id(&self, id: &str) -> Option<&ScheduleJob> {
        self.jobs.iter().find(|j| j.id == id)
    }

    pub fn jobs_for_tab(&self, tab: SchedulesTab) -> Vec<&ScheduleJob> {
        self.jobs
            .iter()
            .filter(|j| match tab {
                SchedulesTab::All => true,
                SchedulesTab::Active => j.status.is_active(),
                SchedulesTab::Paused => j.status == ScheduleJobStatus::Paused,
                SchedulesTab::History => j.status.is_history(),
            })
            .collect()
    }

    pub fn tab_counts(&self) -> [usize; 4] {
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
        [self.jobs.len(), active, paused, history]
    }
}

// ---------------------------------------------------------------------------
// Interactive modal state machine
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ScheduleModalView {
    List,
    Create,
    Edit {
        job_id: String,
    },
    History {
        job_id: String,
        selected_run: usize,
        output_scroll: usize,
    },
    DeleteConfirm {
        job_id: String,
        job_name: String,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FormField {
    Name,
    TriggerKind,
    AtPreset,
    AtInput,
    IntervalValue,
    IntervalUnit,
    CronExpression,
    CronTimezone,
    QuotaBucket,
    QuotaMinPct,
    QuotaRequireWeekly,
    QuotaWaitReset,
    PacedBucket(usize),
    PacedPriority(usize),
    PacedModel(usize),
    PacedEffort(usize),
    PacedMaxConcurrent(usize),
    PacedTimezone,
    PacedWindow(usize),
    PacedWindowName(usize),
    PacedWindowStart(usize),
    PacedWindowEnd(usize),
    PacedWindowMinPct(usize),
    PacedWindowAllowRun(usize),
    PacedWindowDrain(usize),
    PacedAddWindow,
    PacedPreset,
    PacedMinDuration,
    PacedMaxDuration,
    PacedGracePeriod,
    PacedMaxGlobal,
    Worktree,
    IwRepoText,
    IwRepoChoice,
    IwRepoUse(usize),
    IwRepoRetry,
    IwIssues,
    IwDependabot,
    IwOwn,
    IwOthers,
    IwAutoMerge,
    IwSkipOpenPr,
    IwOrder,
    IwIncludeLabels,
    IwExcludeLabels,
    IwExcludeKeywords,
    IwExcludeNumbers,
    ActionKind,
    Agent,
    Cwd,
    Model,
    Effort,
    PermissionMode,
    ExternalApproval,
    SessionId,
    Prompt,
    ShellCommand,
    ShellTimeoutMs,
    MissedPolicy,
    Submit,
}

impl FormField {
    pub fn is_text(self) -> bool {
        matches!(
            self,
            Self::Name
                | Self::AtInput
                | Self::IntervalValue
                | Self::CronExpression
                | Self::CronTimezone
                | Self::QuotaMinPct
                | Self::Cwd
                | Self::Model
                | Self::SessionId
                | Self::Prompt
                | Self::ShellCommand
                | Self::ShellTimeoutMs
                | Self::PacedPriority(_)
                | Self::PacedModel(_)
                | Self::PacedMaxConcurrent(_)
                | Self::PacedTimezone
                | Self::PacedWindowName(_)
                | Self::PacedWindowStart(_)
                | Self::PacedWindowEnd(_)
                | Self::PacedWindowMinPct(_)
                | Self::PacedMinDuration
                | Self::PacedMaxDuration
                | Self::PacedGracePeriod
                | Self::PacedMaxGlobal
                | Self::IwRepoText
                | Self::IwIncludeLabels
                | Self::IwExcludeLabels
                | Self::IwExcludeKeywords
                | Self::IwExcludeNumbers
        )
    }

    pub fn paced_bucket(self) -> Option<usize> {
        match self {
            Self::PacedBucket(i)
            | Self::PacedPriority(i)
            | Self::PacedModel(i)
            | Self::PacedEffort(i)
            | Self::PacedMaxConcurrent(i) => Some(i),
            _ => None,
        }
    }

    pub fn paced_window(self) -> Option<usize> {
        match self {
            Self::PacedWindow(i)
            | Self::PacedWindowName(i)
            | Self::PacedWindowStart(i)
            | Self::PacedWindowEnd(i)
            | Self::PacedWindowMinPct(i)
            | Self::PacedWindowAllowRun(i)
            | Self::PacedWindowDrain(i) => Some(i),
            _ => None,
        }
    }
}

pub fn visible_form_fields(form: &ScheduleForm) -> Vec<FormField> {
    let mut f = vec![FormField::Name, FormField::TriggerKind];
    match form.trigger_kind {
        TriggerKind::At => {
            f.push(FormField::AtPreset);
            f.push(FormField::AtInput);
        }
        TriggerKind::Interval => {
            f.push(FormField::IntervalValue);
            f.push(FormField::IntervalUnit);
        }
        TriggerKind::Cron => {
            f.push(FormField::CronExpression);
            f.push(FormField::CronTimezone);
        }
        TriggerKind::QuotaReady => {
            f.push(FormField::QuotaBucket);
            f.push(FormField::QuotaMinPct);
            f.push(FormField::QuotaRequireWeekly);
            f.push(FormField::QuotaWaitReset);
        }
        TriggerKind::QuotaPaced => {
            for (i, bucket) in form.paced.buckets.iter().enumerate() {
                f.push(FormField::PacedBucket(i));
                // An invalid value must stay reachable even on a disabled bucket.
                if bucket.is_enabled() || bucket.to_config().is_err() {
                    f.push(FormField::PacedPriority(i));
                    f.push(FormField::PacedModel(i));
                    f.push(FormField::PacedEffort(i));
                    if bucket.max_concurrent_editable() {
                        f.push(FormField::PacedMaxConcurrent(i));
                    }
                }
            }
            f.push(FormField::PacedTimezone);
            for i in 0..form.paced.windows.len() {
                f.push(FormField::PacedWindow(i));
                if form.paced.open_window == Some(i) {
                    f.push(FormField::PacedWindowName(i));
                    f.push(FormField::PacedWindowStart(i));
                    f.push(FormField::PacedWindowEnd(i));
                    f.push(FormField::PacedWindowMinPct(i));
                    f.push(FormField::PacedWindowAllowRun(i));
                    f.push(FormField::PacedWindowDrain(i));
                }
            }
            f.push(FormField::PacedAddWindow);
            f.push(FormField::PacedPreset);
        }
    }
    f.push(FormField::ActionKind);
    match form.action_kind {
        ActionKind::NewSession => {
            let issues = form.work() == WorkChoice::Issues;
            if issues {
                f.push(FormField::Cwd);
                push_repo_fields(form, &mut f);
                f.push(FormField::IwIssues);
                f.push(FormField::IwDependabot);
                f.push(FormField::IwOwn);
                f.push(FormField::IwOthers);
                if form.issue_worker.can_auto_merge() {
                    f.push(FormField::IwAutoMerge);
                }
                f.push(FormField::IwSkipOpenPr);
                f.push(FormField::Prompt);
                f.push(FormField::IwOrder);
                f.push(FormField::IwIncludeLabels);
                f.push(FormField::IwExcludeLabels);
                f.push(FormField::IwExcludeKeywords);
                f.push(FormField::IwExcludeNumbers);
            } else {
                f.push(FormField::Agent);
                f.push(FormField::Cwd);
                f.push(FormField::Model);
                if form.agent.supports_effort() {
                    f.push(FormField::Effort);
                }
            }
            f.push(FormField::PermissionMode);
            if form.trigger_kind == TriggerKind::QuotaPaced
                || form.worktree
                || form.worktree_touched
            {
                f.push(FormField::Worktree);
            }
            f.push(FormField::ExternalApproval);
            if !issues {
                f.push(FormField::Prompt);
            }
        }
        ActionKind::FollowUp => {
            f.push(FormField::SessionId);
            f.push(FormField::Prompt);
            f.push(FormField::ExternalApproval);
        }
        ActionKind::Shell => {
            f.push(FormField::Cwd);
            f.push(FormField::ShellCommand);
            f.push(FormField::ShellTimeoutMs);
        }
    }
    if form.trigger_kind == TriggerKind::QuotaPaced {
        f.push(FormField::PacedMinDuration);
        f.push(FormField::PacedMaxDuration);
        f.push(FormField::PacedGracePeriod);
        f.push(FormField::PacedMaxGlobal);
    }
    f.push(FormField::MissedPolicy);
    f.push(FormField::Submit);
    f
}

fn push_repo_fields(form: &ScheduleForm, f: &mut Vec<FormField>) {
    match form.repo_status() {
        RepoStatus::Known(repos) if !repos.is_empty() => {
            if repos.len() > 1 {
                f.push(FormField::IwRepoChoice);
            }
            if form.repo_mismatch().is_some() {
                f.extend((0..repos.len()).map(FormField::IwRepoUse));
            }
        }
        RepoStatus::Loading => {}
        RepoStatus::Failed => f.extend([FormField::IwRepoText, FormField::IwRepoRetry]),
        RepoStatus::Idle | RepoStatus::Unsupported | RepoStatus::Known(_) => {
            f.push(FormField::IwRepoText)
        }
    }
}

pub const AT_PRESETS: [(&str, i64); 3] = [("+30m", 30), ("+2h", 120), ("tomorrow 09:00", -1)];

#[derive(Debug, Clone)]
pub struct SchedulesModalState {
    pub view: ScheduleModalView,
    pub tab: SchedulesTab,
    pub selected: usize,
    pub form: ScheduleForm,
    pub form_field_idx: usize,
    pub form_editing: bool,
    pub at_preset_idx: usize,
    pub notice: Option<String>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Effect {
    None,
    Close,
    RefreshList,
    FetchRuns(String),
    SubmitCreate {
        req_id: u64,
        req: Box<CreateScheduleRequest>,
    },
    SubmitUpdate {
        req_id: u64,
        job_id: String,
        req: Box<UpdateScheduleRequest>,
    },
    Pause(String),
    Resume(String),
    RunNow(String),
    Delete(String),
    DecideApproval {
        job_id: String,
        key: String,
        approve: bool,
    },
    OpenSession {
        session_id: String,
        job_id: String,
    },
}

impl SchedulesModalState {
    pub fn new_list(defaults: &ScheduleDefaults) -> Self {
        Self {
            view: ScheduleModalView::List,
            tab: SchedulesTab::All,
            selected: 0,
            form: ScheduleForm::new_default(defaults),
            form_field_idx: 0,
            form_editing: false,
            at_preset_idx: 0,
            notice: None,
            error: None,
        }
    }

    pub fn new_create(defaults: &ScheduleDefaults) -> Self {
        let mut s = Self::new_list(defaults);
        s.view = ScheduleModalView::Create;
        s
    }

    pub fn return_to_list(&mut self, state: &mut SchedulesState) {
        state.invalidate_submit();
        self.view = ScheduleModalView::List;
        self.form_editing = false;
        self.error = None;
    }

    pub fn clamp_selection(&mut self, state: &SchedulesState) {
        let len = state.jobs_for_tab(self.tab).len();
        if len == 0 {
            self.selected = 0;
        } else if self.selected >= len {
            self.selected = len - 1;
        }
    }

    pub fn close_if_job_missing(&mut self, state: &mut SchedulesState) {
        let missing = match &self.view {
            ScheduleModalView::Edit { job_id }
            | ScheduleModalView::History { job_id, .. }
            | ScheduleModalView::DeleteConfirm { job_id, .. } => state.job_by_id(job_id).is_none(),
            ScheduleModalView::List | ScheduleModalView::Create => false,
        };
        if missing {
            self.return_to_list(state);
            self.notice = Some("Schedule was removed.".to_string());
        }
    }

    fn selected_job<'a>(&self, state: &'a SchedulesState) -> Option<&'a ScheduleJob> {
        let jobs = state.jobs_for_tab(self.tab);
        jobs.get(self.selected).copied()
    }

    pub fn active_form_field(&self) -> FormField {
        let fields = visible_form_fields(&self.form);
        fields
            .get(self.form_field_idx.min(fields.len().saturating_sub(1)))
            .copied()
            .unwrap_or(FormField::Name)
    }

    fn active_field_text_mut(&mut self) -> Option<&mut String> {
        let field = self.active_form_field();
        let paced = &mut self.form.paced;
        match field {
            FormField::PacedPriority(i) => paced.buckets.get_mut(i).map(|b| &mut b.priority),
            FormField::PacedModel(i) => paced.buckets.get_mut(i).map(|b| &mut b.model),
            FormField::PacedMaxConcurrent(i) => {
                paced.buckets.get_mut(i).map(|b| &mut b.max_concurrent)
            }
            FormField::IwRepoText => Some(&mut self.form.issue_worker.repo),
            FormField::IwIncludeLabels => Some(&mut self.form.issue_worker.include_labels),
            FormField::IwExcludeLabels => Some(&mut self.form.issue_worker.exclude_labels),
            FormField::IwExcludeKeywords => Some(&mut self.form.issue_worker.exclude_keywords),
            FormField::IwExcludeNumbers => Some(&mut self.form.issue_worker.exclude_numbers),
            FormField::PacedTimezone => Some(&mut paced.timezone),
            FormField::PacedWindowName(i) => paced.windows.get_mut(i).map(|w| &mut w.name),
            FormField::PacedWindowStart(i) => paced.windows.get_mut(i).map(|w| &mut w.start_time),
            FormField::PacedWindowEnd(i) => paced.windows.get_mut(i).map(|w| &mut w.end_time),
            FormField::PacedWindowMinPct(i) => {
                paced.windows.get_mut(i).map(|w| &mut w.min_five_hour_pct)
            }
            FormField::PacedMinDuration => Some(&mut paced.min_duration.text),
            FormField::PacedMaxDuration => Some(&mut paced.max_duration.text),
            FormField::PacedGracePeriod => Some(&mut paced.grace_period.text),
            FormField::PacedMaxGlobal => Some(&mut paced.max_concurrent_global),
            FormField::Name => Some(&mut self.form.name),
            FormField::AtInput => Some(&mut self.form.at_input),
            FormField::IntervalValue => Some(&mut self.form.interval_value),
            FormField::CronExpression => Some(&mut self.form.cron_expression),
            FormField::CronTimezone => Some(&mut self.form.cron_timezone),
            FormField::QuotaMinPct => Some(&mut self.form.min_five_hour_pct),
            FormField::Cwd => Some(&mut self.form.cwd),
            FormField::Model => Some(&mut self.form.model),
            FormField::SessionId => Some(&mut self.form.session_id),
            FormField::Prompt => Some(&mut self.form.prompt),
            FormField::ShellCommand => Some(&mut self.form.shell_command),
            FormField::ShellTimeoutMs => Some(&mut self.form.shell_timeout_ms),
            _ => None,
        }
    }

    pub fn handle_paste(&mut self, text: &str) -> bool {
        if !matches!(
            self.view,
            ScheduleModalView::Create | ScheduleModalView::Edit { .. }
        ) || !self.form_editing
        {
            return false;
        }
        let field = self.active_form_field();
        if let Some(target) = self.active_field_text_mut() {
            if matches!(field, FormField::Prompt | FormField::ShellCommand) {
                target.push_str(&text.replace("\r\n", "\n").replace('\r', "\n"));
            } else {
                target.push_str(&text.replace(['\r', '\n'], " "));
            }
            return true;
        }
        false
    }

    pub fn handle_key(
        &mut self,
        key: KeyEvent,
        state: &mut SchedulesState,
        defaults: &ScheduleDefaults,
    ) -> Effect {
        match self.view.clone() {
            ScheduleModalView::List => self.handle_list_key(key, state, defaults),
            ScheduleModalView::Create => self.handle_form_key(key, state, defaults, None),
            ScheduleModalView::Edit { job_id } => {
                self.handle_form_key(key, state, defaults, Some(job_id))
            }
            ScheduleModalView::History {
                job_id,
                selected_run,
                output_scroll,
            } => self.handle_history_key(key, state, job_id, selected_run, output_scroll),
            ScheduleModalView::DeleteConfirm { job_id, .. } => {
                self.handle_delete_confirm_key(key, state, job_id)
            }
        }
    }

    fn handle_list_key(
        &mut self,
        key: KeyEvent,
        state: &mut SchedulesState,
        defaults: &ScheduleDefaults,
    ) -> Effect {
        self.clamp_selection(state);
        match key.code {
            KeyCode::Esc => Effect::Close,
            KeyCode::Tab => {
                self.tab = self.tab.next();
                self.selected = 0;
                self.notice = None;
                self.error = None;
                Effect::None
            }
            KeyCode::BackTab => {
                self.tab = self.tab.prev();
                self.selected = 0;
                self.notice = None;
                self.error = None;
                Effect::None
            }
            KeyCode::Char('j') | KeyCode::Down => {
                let len = state.jobs_for_tab(self.tab).len();
                if len > 0 {
                    self.selected = (self.selected + 1).min(len - 1);
                }
                self.notice = None;
                self.error = None;
                Effect::None
            }
            KeyCode::Char('k') | KeyCode::Up => {
                self.selected = self.selected.saturating_sub(1);
                self.notice = None;
                self.error = None;
                Effect::None
            }
            KeyCode::Char('n') => {
                state.invalidate_submit();
                self.form = ScheduleForm::new_default(defaults);
                self.form_field_idx = 0;
                self.form_editing = false;
                self.at_preset_idx = 0;
                self.error = None;
                self.notice = None;
                self.view = ScheduleModalView::Create;
                Effect::None
            }
            KeyCode::Char('e') => {
                let Some(job) = self.selected_job(state).cloned() else {
                    return Effect::None;
                };
                if let Some(reason) = job.edit_blocker() {
                    self.notice = None;
                    self.error = Some(reason.to_string());
                    return Effect::None;
                }
                state.invalidate_submit();
                self.form = ScheduleForm::from_job(&job);
                self.form_field_idx = 0;
                self.form_editing = false;
                self.error = None;
                self.notice = None;
                self.view = ScheduleModalView::Edit { job_id: job.id };
                Effect::None
            }
            KeyCode::Char('p') => {
                if state.op_busy {
                    return Effect::None;
                }
                let Some(job) = self.selected_job(state) else {
                    return Effect::None;
                };
                let id = job.id.clone();
                if job.status == ScheduleJobStatus::Paused {
                    state.op_busy = true;
                    Effect::Resume(id)
                } else if job.status.is_active() {
                    state.op_busy = true;
                    Effect::Pause(id)
                } else {
                    self.notice = Some("Only active or paused jobs can be toggled.".to_string());
                    Effect::None
                }
            }
            KeyCode::Char('r') => {
                if state.op_busy {
                    return Effect::None;
                }
                let Some(id) = self.selected_job(state).map(|j| j.id.clone()) else {
                    return Effect::None;
                };
                state.op_busy = true;
                Effect::RunNow(id)
            }
            KeyCode::Char('R') => Effect::RefreshList,
            KeyCode::Char('h') | KeyCode::Enter => {
                let Some(job) = self.selected_job(state) else {
                    return Effect::None;
                };
                let job_id = job.id.clone();
                self.error = None;
                self.notice = None;
                self.view = ScheduleModalView::History {
                    job_id: job_id.clone(),
                    selected_run: 0,
                    output_scroll: 0,
                };
                Effect::FetchRuns(job_id)
            }
            KeyCode::Char('d') => {
                let Some(job) = self.selected_job(state) else {
                    return Effect::None;
                };
                self.error = None;
                self.view = ScheduleModalView::DeleteConfirm {
                    job_id: job.id.clone(),
                    job_name: job.name.clone(),
                };
                Effect::None
            }
            _ => Effect::None,
        }
    }

    fn handle_delete_confirm_key(
        &mut self,
        key: KeyEvent,
        state: &mut SchedulesState,
        job_id: String,
    ) -> Effect {
        match key.code {
            KeyCode::Char('y' | 'Y') | KeyCode::Enter => {
                if state.op_busy {
                    return Effect::None;
                }
                state.op_busy = true;
                Effect::Delete(job_id)
            }
            KeyCode::Char('n' | 'N') | KeyCode::Esc => {
                self.view = ScheduleModalView::List;
                Effect::None
            }
            _ => Effect::None,
        }
    }

    fn handle_history_key(
        &mut self,
        key: KeyEvent,
        state: &mut SchedulesState,
        job_id: String,
        mut selected_run: usize,
        mut output_scroll: usize,
    ) -> Effect {
        let runs_len = state.runs_by_job.get(&job_id).map_or(0, Vec::len);
        if runs_len == 0 {
            selected_run = 0;
        } else if selected_run >= runs_len {
            selected_run = runs_len - 1;
        }

        match key.code {
            KeyCode::Esc => {
                self.view = ScheduleModalView::List;
                self.error = None;
                Effect::None
            }
            KeyCode::Char('j') | KeyCode::Down => {
                if runs_len > 0 {
                    let next = (selected_run + 1).min(runs_len - 1);
                    if next != selected_run {
                        output_scroll = 0;
                    }
                    selected_run = next;
                }
                self.notice = None;
                self.error = None;
                self.view = ScheduleModalView::History {
                    job_id,
                    selected_run,
                    output_scroll,
                };
                Effect::None
            }
            KeyCode::Char('k') | KeyCode::Up => {
                let next = selected_run.saturating_sub(1);
                if next != selected_run {
                    output_scroll = 0;
                }
                self.notice = None;
                self.error = None;
                self.view = ScheduleModalView::History {
                    job_id,
                    selected_run: next,
                    output_scroll,
                };
                Effect::None
            }
            KeyCode::Char('J') | KeyCode::PageDown => {
                let step = if matches!(key.code, KeyCode::PageDown) {
                    8
                } else {
                    3
                };
                self.view = ScheduleModalView::History {
                    job_id,
                    selected_run,
                    output_scroll: output_scroll.saturating_add(step),
                };
                Effect::None
            }
            KeyCode::Char('K') | KeyCode::PageUp => {
                let step = if matches!(key.code, KeyCode::PageUp) {
                    8
                } else {
                    3
                };
                self.view = ScheduleModalView::History {
                    job_id,
                    selected_run,
                    output_scroll: output_scroll.saturating_sub(step),
                };
                Effect::None
            }
            KeyCode::Enter => {
                if let Some(session_id) = state
                    .runs_by_job
                    .get(&job_id)
                    .and_then(|runs| runs.get(selected_run))
                    .and_then(|r| r.session_id.clone())
                    .filter(|s| !s.trim().is_empty())
                {
                    Effect::OpenSession { session_id, job_id }
                } else {
                    self.notice = Some("Selected run has no linked session.".to_string());
                    Effect::None
                }
            }
            KeyCode::Char('e') => {
                if let Some(job) = state.job_by_id(&job_id).cloned() {
                    if let Some(reason) = job.edit_blocker() {
                        self.notice = None;
                        self.error = Some(reason.to_string());
                        return Effect::None;
                    }
                    state.invalidate_submit();
                    self.form = ScheduleForm::from_job(&job);
                    self.form_field_idx = 0;
                    self.form_editing = false;
                    self.error = None;
                    self.view = ScheduleModalView::Edit { job_id: job.id };
                }
                Effect::None
            }
            KeyCode::Char('r') => {
                if state.op_busy {
                    return Effect::None;
                }
                state.op_busy = true;
                Effect::RunNow(job_id)
            }
            KeyCode::Char('y') => Self::decide_approval(state, job_id, true),
            KeyCode::Char('n') => Self::decide_approval(state, job_id, false),
            KeyCode::Char('R') => Effect::FetchRuns(job_id),
            _ => Effect::None,
        }
    }

    fn decide_approval(state: &mut SchedulesState, job_id: String, approve: bool) -> Effect {
        if state.approval_busy.is_some() {
            return Effect::None;
        }
        let Some(key) = state
            .job_by_id(&job_id)
            .and_then(|j| j.pending_external_approval.as_ref())
            .map(|p| p.key.clone())
        else {
            return Effect::None;
        };
        state.approval_busy = Some(job_id.clone());
        Effect::DecideApproval {
            job_id,
            key,
            approve,
        }
    }

    fn handle_form_key(
        &mut self,
        key: KeyEvent,
        state: &mut SchedulesState,
        defaults: &ScheduleDefaults,
        edit_job_id: Option<String>,
    ) -> Effect {
        // Ctrl+S submits from anywhere in the form.
        if key.modifiers.contains(KeyModifiers::CONTROL)
            && matches!(key.code, KeyCode::Char('s' | 'S'))
        {
            return self.try_submit_form(state, edit_job_id);
        }

        let fields = visible_form_fields(&self.form);
        if self.form_field_idx >= fields.len() {
            self.form_field_idx = fields.len().saturating_sub(1);
        }
        let field = fields[self.form_field_idx];

        // Tab / BackTab always move focus between fields.
        if key.code == KeyCode::Tab {
            self.form_editing = false;
            self.form_field_idx = (self.form_field_idx + 1) % fields.len();
            self.notice = None;
            self.error = None;
            return Effect::None;
        }
        if key.code == KeyCode::BackTab {
            self.form_editing = false;
            self.form_field_idx = (self.form_field_idx + fields.len() - 1) % fields.len();
            self.notice = None;
            self.error = None;
            return Effect::None;
        }

        if self.form_editing {
            match key.code {
                KeyCode::Esc | KeyCode::Enter => {
                    self.form_editing = false;
                }
                KeyCode::Backspace => {
                    if let Some(target) = self.active_field_text_mut() {
                        target.pop();
                    }
                }
                KeyCode::Char('u') if key.modifiers.contains(KeyModifiers::CONTROL) => {
                    if let Some(target) = self.active_field_text_mut() {
                        target.clear();
                    }
                }
                KeyCode::Char(c) if !key.modifiers.contains(KeyModifiers::CONTROL) => {
                    if let Some(target) = self.active_field_text_mut() {
                        target.push(c);
                    }
                }
                _ => {}
            }
            return Effect::None;
        }

        match key.code {
            KeyCode::Esc => {
                self.return_to_list(state);
                Effect::None
            }
            KeyCode::Char('j') | KeyCode::Down => {
                self.form_field_idx = (self.form_field_idx + 1) % fields.len();
                self.notice = None;
                self.error = None;
                Effect::None
            }
            KeyCode::Char('k') | KeyCode::Up => {
                self.form_field_idx = (self.form_field_idx + fields.len() - 1) % fields.len();
                self.notice = None;
                self.error = None;
                Effect::None
            }
            KeyCode::Left => {
                self.cycle_field(field, false);
                Effect::None
            }
            KeyCode::Right | KeyCode::Char(' ') => {
                if field == FormField::SessionId {
                    self.prefill_live_session(defaults);
                } else {
                    self.cycle_field(field, true);
                }
                Effect::None
            }
            KeyCode::Char('a') if self.form.trigger_kind == TriggerKind::QuotaPaced => {
                self.add_window();
                Effect::None
            }
            KeyCode::Char('x') | KeyCode::Delete => {
                self.remove_entry(field);
                Effect::None
            }
            KeyCode::Char('l') if field == FormField::SessionId => {
                self.prefill_live_session(defaults);
                Effect::None
            }
            KeyCode::Enter => {
                if field == FormField::Submit {
                    self.try_submit_form(state, edit_job_id)
                } else if field.is_text() {
                    self.form_editing = true;
                    Effect::None
                } else {
                    self.cycle_field(field, true);
                    Effect::None
                }
            }
            _ => Effect::None,
        }
    }

    /// The repository lookup to send now, if the folder of the form needs one.
    /// The folder is looked up once it is committed, not while it is typed.
    pub fn poll_repo_lookup(&mut self, state: &mut SchedulesState) -> Option<(u64, String)> {
        if !matches!(
            self.view,
            ScheduleModalView::Create | ScheduleModalView::Edit { .. }
        ) || self.form.work() != WorkChoice::Issues
        {
            return None;
        }
        let field = self.active_form_field();
        let cwd = self.form.cwd.trim().to_string();
        if (self.form_editing && field == FormField::Cwd) || cwd == self.form.repos.cwd {
            return None;
        }
        state.repo_generation = state.repo_generation.wrapping_add(1);
        self.form.repos = RepoLookup {
            status: if cwd.is_empty() {
                RepoStatus::Idle
            } else {
                RepoStatus::Loading
            },
            cwd: cwd.clone(),
            generation: state.repo_generation,
        };
        self.keep_focus(field);
        (!cwd.is_empty()).then_some((state.repo_generation, cwd))
    }

    /// Rebuilds the form from the saved job without losing its view state.
    fn reload_form(&mut self, job: &ScheduleJob) {
        let field = self.active_form_field();
        let mut form = ScheduleForm::from_job(job);
        form.paced.open_window = self.form.paced.open_window;
        // A changed folder is left unknown, so the next poll looks it up.
        if form.cwd.trim() == self.form.repos.cwd {
            form.repos = std::mem::take(&mut self.form.repos);
        }
        self.form = form;
        self.form_editing = false;
        self.keep_focus(field);
    }

    fn apply_repos(&mut self, generation: u64, result: Result<Option<Vec<String>>, String>) {
        if self.form.repos.generation != generation || self.form.repos.status != RepoStatus::Loading
        {
            return;
        }
        let field = self.active_form_field();
        self.form.repos.status = match result {
            Ok(Some(repos)) => RepoStatus::Known(repos),
            Ok(None) => RepoStatus::Unsupported,
            Err(_) => RepoStatus::Failed,
        };
        self.keep_focus(field);
    }

    /// Fields can appear or vanish around the focus.
    fn keep_focus(&mut self, field: FormField) {
        self.focus_field(field);
        let len = visible_form_fields(&self.form).len();
        self.form_field_idx = self.form_field_idx.min(len.saturating_sub(1));
        if self.active_form_field() != field {
            self.form_editing = false;
        }
    }

    fn focus_field(&mut self, field: FormField) {
        if let Some(i) = visible_form_fields(&self.form)
            .iter()
            .position(|f| *f == field)
        {
            self.form_field_idx = i;
        }
    }

    fn add_window(&mut self) {
        let paced = &mut self.form.paced;
        paced.windows.push(PacedWindowRow::new_blank());
        let i = paced.windows.len() - 1;
        paced.open_window = Some(i);
        self.error = None;
        self.notice = None;
        self.focus_field(FormField::PacedWindowName(i));
    }

    /// Removes the focused time window, or stops using the focused bucket.
    fn remove_entry(&mut self, field: FormField) {
        self.error = None;
        self.notice = None;
        let paced = &mut self.form.paced;
        if let Some(i) = field.paced_window() {
            if i >= paced.windows.len() {
                return;
            }
            paced.windows.remove(i);
            paced.open_window = None;
            let next = match paced.windows.len() {
                0 => FormField::PacedAddWindow,
                len => FormField::PacedWindow(i.min(len - 1)),
            };
            self.focus_field(next);
        } else if let Some(i) = field.paced_bucket() {
            if let Some(bucket) = paced.buckets.get_mut(i) {
                bucket.enabled = Some(false);
            }
            self.focus_field(FormField::PacedBucket(i));
        }
    }

    fn prefill_live_session(&mut self, defaults: &ScheduleDefaults) {
        if let Some(sid) = &defaults.live_session_id {
            self.form.session_id = sid.clone();
            self.notice = Some("Filled with current live session ID.".to_string());
        } else {
            self.error = Some("No live active session available.".to_string());
        }
    }

    fn cycle_field(&mut self, field: FormField, forward: bool) {
        let paced = &mut self.form.paced;
        match field {
            FormField::IwRepoChoice => {
                let RepoStatus::Known(repos) = self.form.repo_status() else {
                    return;
                };
                // 0 is "chosen by gh"; 1.. index the repositories.
                let repo = self.form.issue_worker.repo.trim();
                let len = repos.len() + 1;
                let cur = repos
                    .iter()
                    .position(|r| r.eq_ignore_ascii_case(repo))
                    .map_or(0, |i| i + 1);
                let next = if forward {
                    (cur + 1) % len
                } else {
                    (cur + len - 1) % len
                };
                let value = next.checked_sub(1).map(|i| repos[i].clone());
                self.form.issue_worker.repo = value.unwrap_or_default();
            }
            FormField::IwRepoUse(i) => {
                if let RepoStatus::Known(repos) = self.form.repo_status()
                    && let Some(repo) = repos.get(i)
                {
                    let repos_len = repos.len();
                    self.form.issue_worker.repo = repo.clone();
                    self.error = None;
                    // The button vanishes: move to what precedes it.
                    let previous = if repos_len > 1 {
                        FormField::IwRepoChoice
                    } else {
                        FormField::Cwd
                    };
                    self.focus_field(previous);
                    return;
                }
            }
            FormField::IwRepoRetry => {
                self.form.repos = RepoLookup::default();
                self.focus_field(FormField::Cwd);
                return;
            }
            FormField::IwIssues => self.form.issue_worker.issues ^= true,
            FormField::IwDependabot => self.form.issue_worker.dependabot ^= true,
            FormField::IwOwn => self.form.issue_worker.own ^= true,
            FormField::IwOthers => self.form.issue_worker.others ^= true,
            FormField::IwAutoMerge => self.form.issue_worker.auto_merge ^= true,
            FormField::IwSkipOpenPr => self.form.issue_worker.skip_with_open_pr ^= true,
            FormField::IwOrder => {
                let order = &mut self.form.issue_worker.order;
                *order = if order == "newest" {
                    "oldest".to_string()
                } else {
                    "newest".to_string()
                };
            }
            FormField::PacedBucket(i) => {
                if let Some(bucket) = paced.buckets.get_mut(i) {
                    bucket.enabled = Some(!bucket.is_enabled());
                }
            }
            FormField::PacedEffort(i) => {
                if let Some(bucket) = paced.buckets.get_mut(i) {
                    bucket.cycle_effort(forward);
                }
            }
            FormField::PacedWindow(i) => {
                paced.open_window = (paced.open_window != Some(i)).then_some(i);
            }
            FormField::PacedWindowAllowRun(i) => {
                if let Some(w) = paced.windows.get_mut(i) {
                    w.allow_run = Some(!w.allow_run.unwrap_or(true));
                }
            }
            FormField::PacedWindowDrain(i) => {
                if let Some(w) = paced.windows.get_mut(i) {
                    w.allow_expiring_surplus = Some(!w.allow_expiring_surplus.unwrap_or(true));
                }
            }
            FormField::PacedAddWindow => return self.add_window(),
            FormField::PacedPreset => {
                paced.windows = PacedWindowRow::day_night();
                paced.open_window = None;
            }
            FormField::Worktree => {
                self.form.worktree = !self.form.worktree;
                self.form.worktree_touched = true;
            }
            FormField::TriggerKind => {
                if self.form.work() == WorkChoice::Issues {
                    self.notice = Some("Issues and PRs run with quota pacing.".to_string());
                } else {
                    let next = self.form.trigger_kind.cycle(forward);
                    self.form.set_trigger_kind(next);
                }
            }
            FormField::AtPreset => {
                let len = AT_PRESETS.len();
                self.at_preset_idx = if forward {
                    (self.at_preset_idx + 1) % len
                } else {
                    (self.at_preset_idx + len - 1) % len
                };
                let (_, mins) = AT_PRESETS[self.at_preset_idx];
                self.form.at_input = if mins < 0 {
                    tomorrow_at_local_input(9, 0, Local::now())
                } else {
                    add_minutes_local_input(mins, Local::now())
                };
            }
            FormField::IntervalUnit => {
                self.form.interval_unit = self.form.interval_unit.cycle(forward);
            }
            FormField::QuotaBucket => {
                let cur = KNOWN_QUOTA_BUCKETS
                    .iter()
                    .position(|b| *b == self.form.quota_bucket.as_str())
                    .unwrap_or(0);
                let len = KNOWN_QUOTA_BUCKETS.len();
                let next = if forward {
                    (cur + 1) % len
                } else {
                    (cur + len - 1) % len
                };
                self.form.quota_bucket = KNOWN_QUOTA_BUCKETS[next].to_string();
            }
            FormField::QuotaRequireWeekly => {
                self.form.require_weekly_available = !self.form.require_weekly_available;
            }
            FormField::QuotaWaitReset => {
                self.form.wait_for_reset = !self.form.wait_for_reset;
            }
            FormField::ActionKind => {
                let len = WorkChoice::ALL.len();
                let cur = WorkChoice::ALL
                    .iter()
                    .position(|w| *w == self.form.work())
                    .unwrap_or(0);
                let next = if forward {
                    (cur + 1) % len
                } else {
                    (cur + len - 1) % len
                };
                self.form.set_work(WorkChoice::ALL[next]);
            }
            FormField::Agent => {
                let next = if forward {
                    self.form.agent.next()
                } else {
                    self.form.agent.prev()
                };
                self.form.set_agent(next);
            }
            FormField::Effort => {
                const OPTS: [Option<EffortLevel>; 6] = [
                    None,
                    Some(EffortLevel::Low),
                    Some(EffortLevel::Medium),
                    Some(EffortLevel::High),
                    Some(EffortLevel::Xhigh),
                    Some(EffortLevel::Max),
                ];
                let cur = OPTS
                    .iter()
                    .position(|o| *o == self.form.effort)
                    .unwrap_or(0);
                let next = if forward {
                    (cur + 1) % OPTS.len()
                } else {
                    (cur + OPTS.len() - 1) % OPTS.len()
                };
                self.form.effort = OPTS[next];
            }
            FormField::PermissionMode => {
                let all = ClaudePermissionMode::ALL;
                let cur = all
                    .iter()
                    .position(|m| *m == self.form.permission_mode)
                    .unwrap_or(0);
                let next = if forward {
                    (cur + 1) % all.len()
                } else {
                    (cur + all.len() - 1) % all.len()
                };
                self.form.permission_mode = all[next];
            }
            FormField::ExternalApproval => {
                self.form.require_approval_for_external_github =
                    !self.form.require_approval_for_external_github;
            }
            FormField::MissedPolicy => {
                self.form.missed_policy = self.form.missed_policy.toggle();
                self.form.missed_policy_touched = true;
            }
            _ => {}
        }
        // Rows above the focus can appear or vanish: stay on the same field.
        self.focus_field(field);
        let len = visible_form_fields(&self.form).len();
        if self.form_field_idx >= len {
            self.form_field_idx = len.saturating_sub(1);
        }
    }

    fn show_submit_error(&mut self, error: String) {
        // Open and focus a collapsed window that holds the invalid value.
        let invalid = (self.form.trigger_kind == TriggerKind::QuotaPaced)
            .then(|| {
                let windows = &self.form.paced.windows;
                windows
                    .iter()
                    .enumerate()
                    .position(|(i, w)| w.to_window(i).is_err_and(|e| e == error))
            })
            .flatten();
        if let Some(i) = invalid {
            self.form.paced.open_window = Some(i);
            self.form_editing = false;
            self.focus_field(FormField::PacedWindow(i));
        }
        self.error = Some(error);
    }

    fn try_submit_form(
        &mut self,
        state: &mut SchedulesState,
        edit_job_id: Option<String>,
    ) -> Effect {
        if state.submit_busy {
            return Effect::None;
        }
        self.error = None;
        self.notice = None;
        if self.form.repo_check_pending() {
            // Ending the edit of the folder starts its lookup.
            self.form_editing = false;
            self.notice = Some("Checking the repository of this folder…".to_string());
            return Effect::None;
        }
        if let Some(mismatch) = self.form.repo_mismatch() {
            self.form_editing = false;
            self.focus_field(FormField::IwRepoUse(0));
            self.error = Some(mismatch);
            return Effect::None;
        }
        match edit_job_id {
            None => match self.form.build_create_request() {
                Ok(req) => {
                    let req_id = state.next_submit_req();
                    Effect::SubmitCreate {
                        req_id,
                        req: Box::new(req),
                    }
                }
                Err(e) => {
                    self.show_submit_error(e);
                    Effect::None
                }
            },
            Some(job_id)
                if state
                    .job_by_id(&job_id)
                    .is_some_and(|j| j.edit_blocker().is_some()) =>
            {
                self.error = Some(EDIT_ELSEWHERE_MESSAGE.to_string());
                Effect::None
            }
            Some(job_id) => match self.form.build_update_request() {
                Ok(req) => {
                    if req == UpdateScheduleRequest::default() {
                        self.notice = Some("No changes to save.".to_string());
                        return Effect::None;
                    }
                    let req_id = state.next_submit_req();
                    Effect::SubmitUpdate {
                        req_id,
                        job_id,
                        req: Box::new(req),
                    }
                }
                Err(e) => {
                    self.show_submit_error(e);
                    Effect::None
                }
            },
        }
    }
}

/// Applies an async `ScheduleAppAction` to `state` (and optional open `modal`).
/// Returns an optional status banner update.
pub fn apply_schedule_action(
    state: &mut SchedulesState,
    modal: Option<&mut SchedulesModalState>,
    action: ScheduleAppAction,
) -> Option<String> {
    let message = apply_action(state, modal, action);
    // Held issues only make sense while their job still has an issue worker. This
    // covers every way a job can change, and late replies too.
    let jobs = &state.jobs;
    state
        .held_by_job
        .retain(|id, _| jobs.iter().any(|j| &j.id == id && j.has_issue_worker()));
    message
}

fn apply_action(
    state: &mut SchedulesState,
    mut modal: Option<&mut SchedulesModalState>,
    action: ScheduleAppAction,
) -> Option<String> {
    match action {
        ScheduleAppAction::ReposLoaded { generation, result } => {
            if let Some(m) = modal {
                m.apply_repos(generation, result);
            }
            None
        }
        ScheduleAppAction::HeldLoaded { job_id, result } => {
            // An older daemon or a failed request just leaves the list out.
            match result {
                Ok(held) => state.held_by_job.insert(job_id, held),
                Err(_) => state.held_by_job.remove(&job_id),
            };
            None
        }
        ScheduleAppAction::StreamEvent(ev) => {
            match ev {
                ScheduleStreamEvent::Snapshot(ScheduleListResponse { jobs, skipped }) => {
                    state.jobs = jobs;
                    state.sort_jobs();
                    let message = skipped_jobs_message(&skipped);
                    if let Some(m) = modal.as_deref_mut() {
                        m.clamp_selection(state);
                        m.close_if_job_missing(state);
                        if message.is_some() {
                            m.notice = message.clone();
                        }
                    }
                    return message;
                }
                ScheduleStreamEvent::JobUpdated { job } => {
                    state.upsert_job(*job);
                    if let Some(m) = modal.as_deref_mut() {
                        m.clamp_selection(state);
                    }
                }
                ScheduleStreamEvent::JobDeleted { id } => {
                    state.jobs.retain(|j| j.id != id);
                    state.runs_by_job.remove(&id);
                    state.runs_loading.remove(&id);
                    state.runs_error.remove(&id);
                    if let Some(m) = modal.as_deref_mut() {
                        m.clamp_selection(state);
                        m.close_if_job_missing(state);
                    }
                }
                ScheduleStreamEvent::RunUpdated { run } => {
                    state.upsert_run(run);
                }
            }
            None
        }
        ScheduleAppAction::ListLoaded(res) => {
            state.list_loading = false;
            match res {
                Ok(ScheduleListResponse { jobs, skipped }) => {
                    state.jobs = jobs;
                    state.sort_jobs();
                    state.list_error = None;
                    if let Some(m) = modal.as_deref_mut() {
                        m.clamp_selection(state);
                        m.close_if_job_missing(state);
                    }
                    let message = skipped_jobs_message(&skipped);
                    if message.is_some()
                        && let Some(m) = modal
                    {
                        m.notice = message.clone();
                    }
                    message
                }
                Err(e) => {
                    state.list_error = Some(e.clone());
                    if let Some(m) = modal.as_deref_mut() {
                        m.error = Some(e.clone());
                    }
                    Some(format!("Schedules error: {e}"))
                }
            }
        }
        ScheduleAppAction::RunsLoaded { job_id, result } => {
            state.runs_loading.remove(&job_id);
            match result {
                Ok(mut runs) => {
                    runs.sort_by(|a, b| b.triggered_at.cmp(&a.triggered_at));
                    state.runs_by_job.insert(job_id.clone(), runs);
                    state.runs_error.remove(&job_id);
                    None
                }
                Err(e) => {
                    state.runs_error.insert(job_id, e);
                    None
                }
            }
        }
        ScheduleAppAction::ApprovalDecided { job_id, result } => {
            if state.approval_busy.as_deref() != Some(job_id.as_str()) {
                return None;
            }
            state.approval_busy = None;
            let (msg, is_error) = match result {
                Ok(job) => {
                    state.upsert_job(*job);
                    ("Decision saved.".to_string(), false)
                }
                Err(ApprovalFailure::NoLongerPending { fresh }) => {
                    if let Some(job) = fresh {
                        state.upsert_job(*job);
                    }
                    ("This request is no longer pending.".to_string(), true)
                }
                Err(ApprovalFailure::Error(e)) => (format!("Failed to send decision: {e}"), true),
            };
            if let Some(m) = modal {
                m.error = is_error.then(|| msg.clone());
                m.notice = (!is_error).then(|| msg.clone());
            }
            Some(msg)
        }
        ScheduleAppAction::Created { req_id, result } => {
            let is_current = req_id == state.submit_req_id;
            if is_current {
                state.submit_busy = false;
            }
            match result {
                Ok(job) => {
                    let name = job.name.clone();
                    state.upsert_job(job);
                    if is_current
                        && let Some(m) = modal.as_deref_mut()
                        && m.view == ScheduleModalView::Create
                    {
                        m.view = ScheduleModalView::List;
                        m.form_editing = false;
                        m.error = None;
                        m.notice = Some(format!("Scheduled \"{name}\""));
                        m.clamp_selection(state);
                    }
                    Some(format!("Scheduled \"{name}\""))
                }
                Err(e) => {
                    if is_current
                        && let Some(m) = modal.as_deref_mut()
                        && m.view == ScheduleModalView::Create
                    {
                        m.error = Some(e.clone());
                    }
                    Some(format!("Failed to create schedule: {e}"))
                }
            }
        }
        ScheduleAppAction::Updated {
            req_id,
            job_id,
            result,
        } => {
            let is_current = req_id == state.submit_req_id;
            if is_current {
                state.submit_busy = false;
            }
            match result {
                Ok(job) => {
                    let name = job.name.clone();
                    let updated_job = job.clone();
                    state.upsert_job(job);
                    if is_current
                        && let Some(m) = modal.as_deref_mut()
                        && matches!(
                            &m.view,
                            ScheduleModalView::Edit { job_id: open_id } if open_id == &updated_job.id
                        )
                    {
                        m.reload_form(&updated_job);
                        m.error = None;
                        m.notice = Some(format!("Saved \"{name}\""));
                    }
                    Some(format!("Saved \"{name}\""))
                }
                Err(e) => {
                    if is_current
                        && let Some(m) = modal.as_deref_mut()
                        && matches!(
                            &m.view,
                            ScheduleModalView::Edit { job_id: open_id } if open_id == &job_id
                        )
                    {
                        m.error = Some(e.clone());
                    }
                    Some(format!("Failed to update schedule: {e}"))
                }
            }
        }
        ScheduleAppAction::Deleted { id, result } => {
            state.op_busy = false;
            match result {
                Ok(()) => {
                    state.jobs.retain(|j| j.id != id);
                    state.runs_by_job.remove(&id);
                    state.runs_loading.remove(&id);
                    state.runs_error.remove(&id);
                    if let Some(m) = modal.as_deref_mut() {
                        m.clamp_selection(state);
                        if matches!(
                            &m.view,
                            ScheduleModalView::DeleteConfirm { job_id, .. }
                                | ScheduleModalView::Edit { job_id }
                                | ScheduleModalView::History { job_id, .. }
                                if job_id == &id
                        ) {
                            m.view = ScheduleModalView::List;
                        }
                        m.notice = Some("Schedule deleted.".to_string());
                        m.error = None;
                    }
                    Some("Schedule deleted.".to_string())
                }
                Err(e) => {
                    if let Some(m) = modal.as_deref_mut() {
                        m.error = Some(e.clone());
                    }
                    Some(format!("Failed to delete schedule: {e}"))
                }
            }
        }
        ScheduleAppAction::Toggled(result) => {
            state.op_busy = false;
            match result {
                Ok(job) => {
                    let msg = format!("Schedule \"{}\" is now {}.", job.name, job.status.label());
                    state.upsert_job(job);
                    if let Some(m) = modal.as_deref_mut() {
                        m.clamp_selection(state);
                        m.notice = Some(msg.clone());
                        m.error = None;
                    }
                    Some(msg)
                }
                Err(e) => {
                    if let Some(m) = modal.as_deref_mut() {
                        m.error = Some(e.clone());
                    }
                    Some(format!("Failed to toggle schedule: {e}"))
                }
            }
        }
        ScheduleAppAction::RanNow(result) => {
            state.op_busy = false;
            match result {
                Ok(run) => {
                    state.upsert_run(run);
                    if let Some(m) = modal {
                        m.notice = Some("Run triggered.".to_string());
                        m.error = None;
                    }
                    Some("Schedule run triggered.".to_string())
                }
                Err(e) => {
                    if let Some(m) = modal {
                        m.error = Some(e.clone());
                    }
                    Some(format!("Failed to run schedule: {e}"))
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_job(
        id: &str,
        name: &str,
        status: ScheduleJobStatus,
        trigger: ScheduleTrigger,
        action: ScheduleAction,
    ) -> ScheduleJob {
        ScheduleJob {
            pending_external_approval: None,
            id: id.into(),
            name: name.into(),
            trigger,
            action,
            missed_policy: ScheduleMissedPolicy::Skip,
            status,
            created_at: "2026-12-27T08:00:00Z".into(),
            updated_at: "2026-12-27T08:00:00Z".into(),
            next_run_at: None,
            last_run_at: None,
            last_run_id: None,
            last_error: None,
            quota_status: None,
            run_count: 0,
        }
    }

    fn defaults() -> ScheduleDefaults {
        ScheduleDefaults {
            cwd: "/repo".into(),
            agent: AgentType::Agy,
            model: Some("gemini-2.5-pro".into()),
            effort: Some(EffortLevel::High),
            live_session_id: Some("live-sess-1".into()),
        }
    }

    fn key(code: KeyCode) -> KeyEvent {
        KeyEvent::new(code, KeyModifiers::NONE)
    }

    #[test]
    fn wire_types_serde_roundtrip() {
        let job = sample_job(
            "job-1",
            "Nightly review",
            ScheduleJobStatus::WaitingQuota,
            ScheduleTrigger::QuotaReady {
                bucket: "agy:gemini".into(),
                min_five_hour_pct: Some(25.0),
                require_weekly_available: Some(true),
                wait_for_reset: Some(true),
            },
            ScheduleAction::NewSession {
                require_approval_for_external_github: None,
                cwd: "/repo".into(),
                agent: ScheduleAgent::Known(AgentType::Claude),
                prompt: "Review PR".into(),
                model: Some("claude-sonnet-4".into()),
                effort: Some(EffortLevel::Medium),
                permission_mode: Some(ClaudePermissionMode::Auto),
                safe_mode: Some(true),
                worktree: None,
                browser_tools: None,
                disable_skills: None,
                billing_mode: Some("subscription".into()),
                issue_worker: None,
                extra: Default::default(),
            },
        );
        let json = serde_json::to_string(&job).unwrap();
        assert!(json.contains("\"waiting_quota\""));
        assert!(json.contains("\"quota_ready\""));
        assert!(json.contains("\"minFiveHourPct\":25.0"));
        assert!(json.contains("\"permissionMode\":\"auto\""));
        assert!(json.contains("\"missedPolicy\":\"skip\""));
        let decoded: ScheduleJob = serde_json::from_str(&json).unwrap();
        assert_eq!(decoded, job);

        let run = ScheduleRun {
            id: "run-1".into(),
            job_id: "job-1".into(),
            status: ScheduleRunStatus::Completed,
            triggered_at: "2026-12-27T09:00:00Z".into(),
            completed_at: Some("2026-12-27T09:01:00Z".into()),
            trigger_reason: "manual".into(),
            session_id: Some("s-1".into()),
            exit_code: Some(0),
            output: Some("ok".into()),
            error: None,
            telemetry: Default::default(),
        };
        let rjson = serde_json::to_string(&run).unwrap();
        let rdec: ScheduleRun = serde_json::from_str(&rjson).unwrap();
        assert_eq!(rdec, run);

        let ev_snap: ScheduleStreamEvent =
            serde_json::from_str(&format!(r#"{{"type":"snapshot","jobs":[{json}]}}"#)).unwrap();
        assert!(matches!(ev_snap, ScheduleStreamEvent::Snapshot(_)));
        let ev_upd: ScheduleStreamEvent =
            serde_json::from_str(&format!(r#"{{"type":"job_updated","job":{json}}}"#)).unwrap();
        assert!(matches!(ev_upd, ScheduleStreamEvent::JobUpdated { .. }));
        let ev_del: ScheduleStreamEvent =
            serde_json::from_str(r#"{"type":"job_deleted","id":"job-1"}"#).unwrap();
        assert!(matches!(ev_del, ScheduleStreamEvent::JobDeleted { id } if id == "job-1"));
        let ev_run: ScheduleStreamEvent =
            serde_json::from_str(&format!(r#"{{"type":"run_updated","run":{rjson}}}"#)).unwrap();
        assert!(matches!(ev_run, ScheduleStreamEvent::RunUpdated { .. }));

        let req = CreateScheduleRequest {
            name: "Ping".into(),
            trigger: ScheduleTrigger::Interval { every_ms: 60_000 },
            action: ScheduleAction::Shell {
                cwd: "/repo".into(),
                command: "echo hi".into(),
                timeout_ms: Some(5_000),
            },
            missed_policy: Some(ScheduleMissedPolicy::Skip),
        };
        let req_dec: CreateScheduleRequest =
            serde_json::from_str(&serde_json::to_string(&req).unwrap()).unwrap();
        assert_eq!(req_dec, req);

        let patch = UpdateScheduleRequest {
            name: Some("Renamed".into()),
            ..Default::default()
        };
        let pjson = serde_json::to_string(&patch).unwrap();
        assert_eq!(pjson, r#"{"name":"Renamed"}"#);
    }

    #[test]
    fn minimal_patch_diff_preserves_blank_pct_and_seconds() {
        let job = sample_job(
            "j1",
            "Quota job",
            ScheduleJobStatus::WaitingQuota,
            ScheduleTrigger::QuotaReady {
                bucket: "agy:gemini".into(),
                min_five_hour_pct: None,
                require_weekly_available: Some(true),
                wait_for_reset: None,
            },
            ScheduleAction::FollowUp {
                require_approval_for_external_github: None,
                session_id: "sess-1".into(),
                prompt: "Continue".into(),
            },
        );
        let mut form = ScheduleForm::from_job(&job);
        assert_eq!(form.min_five_hour_pct, "");
        assert!(!form.wait_for_reset);
        assert_eq!(
            form.build_update_request().unwrap(),
            UpdateScheduleRequest::default()
        );

        form.name = "Renamed".into();
        let patch = form.build_update_request().unwrap();
        assert_eq!(patch.name.as_deref(), Some("Renamed"));
        assert!(patch.trigger.is_none());
        assert!(patch.action.is_none());
        assert!(patch.missed_policy.is_none());

        // Switching trigger away and back keeps blank min_five_hour_pct as None (never 20.0).
        form.wait_for_reset = true;
        let patch2 = form.build_update_request().unwrap();
        match patch2.trigger {
            Some(ScheduleTrigger::QuotaReady {
                min_five_hour_pct,
                wait_for_reset,
                ..
            }) => {
                assert_eq!(min_five_hour_pct, None);
                assert_eq!(wait_for_reset, Some(true));
            }
            other => panic!("unexpected trigger patch: {other:?}"),
        }

        // Exact seconds preserved on `at` timestamp.
        let at_job = sample_job(
            "j2",
            "Exact",
            ScheduleJobStatus::Scheduled,
            ScheduleTrigger::At {
                run_at: "2026-12-27T12:34:56Z".into(),
            },
            ScheduleAction::Shell {
                cwd: "/repo".into(),
                command: "echo ok".into(),
                timeout_ms: None,
            },
        );
        let at_form = ScheduleForm::from_job(&at_job);
        assert!(at_form.at_input.ends_with(":56"));
        assert_eq!(
            at_form.build_update_request().unwrap(),
            UpdateScheduleRequest::default()
        );
    }

    #[test]
    fn form_validation_and_agent_switch() {
        let mut form = ScheduleForm::new_default(&defaults());
        form.name = "a".repeat(MAX_NAME_LEN + 1);
        form.prompt = "hi".into();
        assert!(form.build_create_request().is_err());

        form.name = "Valid".into();
        form.set_trigger_kind(TriggerKind::Interval);
        assert_eq!(form.missed_policy, ScheduleMissedPolicy::Skip);
        form.interval_value = "30".into();
        form.interval_unit = IntervalUnit::Seconds;
        assert!(form.build_create_request().is_err());
        form.interval_value = "60".into();
        assert!(form.build_create_request().is_ok());

        form.interval_value = "366".into();
        form.interval_unit = IntervalUnit::Hours;
        assert!(form.build_create_request().is_ok());
        form.interval_value = "9000".into();
        assert!(form.build_create_request().is_err());

        form.action_kind = ActionKind::Shell;
        form.shell_command = "ls".into();
        form.shell_timeout_ms = "500".into();
        assert!(form.build_create_request().is_err());
        form.shell_timeout_ms = "2000000".into();
        assert!(form.build_create_request().is_err());
        form.shell_timeout_ms = "5000".into();
        form.interval_value = "1".into();
        assert!(form.build_create_request().is_ok());

        form.action_kind = ActionKind::NewSession;
        form.model = "gemini-2.5-pro".into();
        form.effort = Some(EffortLevel::High);
        form.set_agent(ScheduleAgent::Known(AgentType::Opencode));
        assert_eq!(form.model, "");
        assert_eq!(form.effort, None);
        assert!(!visible_form_fields(&form).contains(&FormField::Effort));
    }

    #[test]
    fn slash_command_parsing_and_prefix_matching() {
        let ctx = ScheduleCommandContext {
            cwd: "/repo".into(),
            agent: AgentType::Agy,
            model: Some("gemini-2.5-pro".into()),
            effort: Some(EffortLevel::High),
            live_session_id: Some("live-42".into()),
        };
        let now = Utc::now();
        assert_eq!(
            parse_schedule_command("", &ctx, now),
            ScheduleCommand::OpenManager
        );
        assert_eq!(
            parse_schedule_command("list", &ctx, now),
            ScheduleCommand::List
        );
        assert_eq!(
            parse_schedule_command("add", &ctx, now),
            ScheduleCommand::OpenCreate
        );
        assert_eq!(
            parse_schedule_command("pause abc", &ctx, now),
            ScheduleCommand::Pause("abc".into())
        );
        assert_eq!(
            parse_schedule_command("resume abc", &ctx, now),
            ScheduleCommand::Resume("abc".into())
        );
        assert_eq!(
            parse_schedule_command("run abc", &ctx, now),
            ScheduleCommand::Run("abc".into())
        );
        assert_eq!(
            parse_schedule_command("delete abc", &ctx, now),
            ScheduleCommand::Delete("abc".into())
        );

        let ScheduleCommand::Add(req_at) =
            parse_schedule_command("add --at +30m check build", &ctx, now)
        else {
            panic!("expected Add");
        };
        assert_eq!(req_at.missed_policy, Some(ScheduleMissedPolicy::RunNow));
        assert!(matches!(req_at.trigger, ScheduleTrigger::At { .. }));
        assert!(matches!(
            req_at.action,
            ScheduleAction::NewSession {
                permission_mode: Some(ClaudePermissionMode::Auto),
                ..
            }
        ));

        let ScheduleCommand::Add(req_cron) = parse_schedule_command(
            r#"add --cron "0 9 * * 1-5" --tz Europe/Rome --name "Standup" --shell "cargo test" --timeout 30s"#,
            &ctx,
            now,
        ) else {
            panic!("expected Add cron shell");
        };
        assert_eq!(req_cron.name, "Standup");
        assert_eq!(req_cron.missed_policy, Some(ScheduleMissedPolicy::Skip));
        assert!(matches!(
            req_cron.trigger,
            ScheduleTrigger::Cron {
                timezone: Some(_),
                ..
            }
        ));
        assert!(matches!(
            req_cron.action,
            ScheduleAction::Shell {
                timeout_ms: Some(30_000),
                ..
            }
        ));

        let ScheduleCommand::Add(req_quota) = parse_schedule_command(
            "add --quota agy:claude --min-pct 40 --wait-reset --no-weekly --follow-up resume now",
            &ctx,
            now,
        ) else {
            panic!("expected Add quota follow-up");
        };
        assert_eq!(
            req_quota.trigger,
            ScheduleTrigger::QuotaReady {
                bucket: "agy:claude".into(),
                min_five_hour_pct: Some(40.0),
                require_weekly_available: Some(false),
                wait_for_reset: Some(true),
            }
        );
        assert_eq!(
            req_quota.action,
            ScheduleAction::FollowUp {
                require_approval_for_external_github: None,
                session_id: "live-42".into(),
                prompt: "resume now".into(),
            }
        );

        let ScheduleCommand::Add(req_fu_explicit) =
            parse_schedule_command("add --every 2h --follow-up sess-99 check tests", &ctx, now)
        else {
            panic!("expected Add explicit follow-up");
        };
        assert_eq!(
            req_fu_explicit.action,
            ScheduleAction::FollowUp {
                require_approval_for_external_github: None,
                session_id: "sess-99".into(),
                prompt: "check tests".into(),
            }
        );

        let ScheduleCommand::Add(req_fu_eq) =
            parse_schedule_command("add --every 2h --follow-up=customid check", &ctx, now)
        else {
            panic!("expected Add follow-up=");
        };
        assert_eq!(
            req_fu_eq.action,
            ScheduleAction::FollowUp {
                require_approval_for_external_github: None,
                session_id: "customid".into(),
                prompt: "check".into(),
            }
        );

        let no_live_ctx = ScheduleCommandContext {
            live_session_id: None,
            ..ctx.clone()
        };
        assert!(matches!(
            parse_schedule_command("add --every 2h --follow-up continue", &no_live_ctx, now),
            ScheduleCommand::Error(_)
        ));

        // Prefix matching
        let jobs = vec![
            sample_job(
                "abcd1111",
                "One",
                ScheduleJobStatus::Scheduled,
                ScheduleTrigger::Interval { every_ms: 60_000 },
                ScheduleAction::Shell {
                    cwd: "/repo".into(),
                    command: "echo 1".into(),
                    timeout_ms: None,
                },
            ),
            sample_job(
                "abcd2222",
                "Two",
                ScheduleJobStatus::Paused,
                ScheduleTrigger::Interval { every_ms: 60_000 },
                ScheduleAction::Shell {
                    cwd: "/repo".into(),
                    command: "echo 2".into(),
                    timeout_ms: None,
                },
            ),
        ];
        assert_eq!(
            resolve_job_id_prefix(&jobs, "abcd1111").unwrap(),
            "abcd1111"
        );
        assert_eq!(resolve_job_id_prefix(&jobs, "abcd2").unwrap(), "abcd2222");
        assert!(resolve_job_id_prefix(&jobs, "abcd").is_err());
        assert!(resolve_job_id_prefix(&jobs, "zzz").is_err());
    }

    #[test]
    fn tolerant_schedule_agent_roundtrips_native_and_kimi() {
        let json_list = r#"{"jobs":[
            {"id":"j-nat","name":"Native","trigger":{"kind":"interval","everyMs":60000},
             "action":{"kind":"new_session","cwd":"/r","agent":"native","prompt":"hi"},
             "missedPolicy":"skip","status":"scheduled","createdAt":"2026-12-27T08:00:00Z",
             "updatedAt":"2026-12-27T08:00:00Z","runCount":0},
            {"id":"j-kimi","name":"Kimi","trigger":{"kind":"interval","everyMs":60000},
             "action":{"kind":"new_session","cwd":"/r","agent":"kimi","prompt":"hi","effort":"high"},
             "missedPolicy":"skip","status":"scheduled","createdAt":"2026-12-27T08:00:00Z",
             "updatedAt":"2026-12-27T08:00:00Z","runCount":0},
            {"id":"j-grok","name":"Grok","trigger":{"kind":"interval","everyMs":60000},
             "action":{"kind":"new_session","cwd":"/r","agent":"grok","prompt":"hi","effort":"high"},
             "missedPolicy":"skip","status":"scheduled","createdAt":"2026-12-27T08:00:00Z",
             "updatedAt":"2026-12-27T08:00:00Z","runCount":0},
            {"id":"j-mistral","name":"Mistral","trigger":{"kind":"interval","everyMs":60000},
             "action":{"kind":"new_session","cwd":"/r","agent":"mistral","prompt":"hi","effort":"high"},
             "missedPolicy":"skip","status":"scheduled","createdAt":"2026-12-27T08:00:00Z",
             "updatedAt":"2026-12-27T08:00:00Z","runCount":0}
        ]}"#;
        let list: ScheduleListResponse = serde_json::from_str(json_list).unwrap();
        assert_eq!(list.jobs.len(), 4);
        let form = ScheduleForm::from_job(&list.jobs[1]);
        assert_eq!(form.agent, ScheduleAgent::Other("kimi".into()));
        assert_eq!(form.effort, Some(EffortLevel::High));
        let grok_form = ScheduleForm::from_job(&list.jobs[2]);
        assert_eq!(grok_form.agent, ScheduleAgent::Other("grok".into()));
        assert!(grok_form.agent.supports_effort());
        assert_eq!(grok_form.effort, Some(EffortLevel::High));
        let mistral_form = ScheduleForm::from_job(&list.jobs[3]);
        assert_eq!(mistral_form.agent, ScheduleAgent::Other("mistral".into()));
        assert!(mistral_form.agent.supports_effort());
        assert_eq!(mistral_form.effort, Some(EffortLevel::High));
        assert_eq!(
            form.build_update_request().unwrap(),
            UpdateScheduleRequest::default()
        );
        let snap_json = format!(
            r#"{{"type":"snapshot","jobs":[{}]}}"#,
            serde_json::to_string(&list.jobs[0]).unwrap()
        );
        let ev: ScheduleStreamEvent = serde_json::from_str(&snap_json).unwrap();
        assert!(matches!(ev, ScheduleStreamEvent::Snapshot(list) if list.jobs.len() == 1));
    }

    #[test]
    fn shell_rejects_extra_args_and_incompatible_flags_and_quota_bucket_validation() {
        let ctx = ScheduleCommandContext {
            cwd: "/repo".into(),
            agent: AgentType::Agy,
            model: None,
            effort: None,
            live_session_id: Some("live-1".into()),
        };
        let now = Utc::now();
        assert!(matches!(
            parse_schedule_command("add --every 1h --shell cargo test", &ctx, now),
            ScheduleCommand::Error(e) if e.contains("--shell")
        ));
        assert!(matches!(
            parse_schedule_command("add --every 1h --shell \"ls\" --agent claude", &ctx, now),
            ScheduleCommand::Error(_)
        ));
        assert!(matches!(
            parse_schedule_command("add --every 1h --follow-up --cwd /x hi", &ctx, now),
            ScheduleCommand::Error(_)
        ));
        assert!(matches!(
            parse_schedule_command("add --quota unknown:bucket hi", &ctx, now),
            ScheduleCommand::Error(_)
        ));
    }

    #[test]
    fn parse_at_arg_handles_huge_offset_without_panicking() {
        assert!(parse_at_arg("+999999999d", Utc::now()).is_err());
    }

    #[test]
    fn apostrophes_in_prompts_are_preserved_literally() {
        let ctx = ScheduleCommandContext {
            cwd: "/repo".into(),
            agent: AgentType::Agy,
            model: None,
            effort: None,
            live_session_id: None,
        };
        let ScheduleCommand::Add(req) =
            parse_schedule_command("add --at +30m check why it doesn't build", &ctx, Utc::now())
        else {
            panic!("expected Add");
        };
        match req.action {
            ScheduleAction::NewSession { prompt, .. } => {
                assert_eq!(prompt, "check why it doesn't build");
            }
            other => panic!("unexpected action: {other:?}"),
        }
    }

    #[test]
    fn upsert_ignores_out_of_order_older_job_and_running_over_terminal_run() {
        let mut state = SchedulesState::default();
        let mut newer = sample_job(
            "j1",
            "Newer",
            ScheduleJobStatus::Scheduled,
            ScheduleTrigger::Interval { every_ms: 60_000 },
            ScheduleAction::Shell {
                cwd: "/r".into(),
                command: "echo ok".into(),
                timeout_ms: None,
            },
        );
        newer.updated_at = "2026-12-27T10:00:00Z".into();
        let mut older = newer.clone();
        older.name = "Older".into();
        older.updated_at = "2026-12-27T09:00:00Z".into();
        state.upsert_job(newer);
        state.upsert_job(older);
        assert_eq!(state.job_by_id("j1").unwrap().name, "Newer");

        state.upsert_run(ScheduleRun {
            id: "r1".into(),
            job_id: "j1".into(),
            status: ScheduleRunStatus::Completed,
            triggered_at: "2026-12-27T10:00:00Z".into(),
            completed_at: Some("2026-12-27T10:01:00Z".into()),
            trigger_reason: "manual".into(),
            session_id: None,
            exit_code: Some(0),
            output: Some("done".into()),
            error: None,
            telemetry: Default::default(),
        });
        state.upsert_run(ScheduleRun {
            id: "r1".into(),
            job_id: "j1".into(),
            status: ScheduleRunStatus::Running,
            triggered_at: "2026-12-27T10:00:00Z".into(),
            completed_at: None,
            trigger_reason: "manual".into(),
            session_id: None,
            exit_code: None,
            output: None,
            error: None,
            telemetry: Default::default(),
        });
        assert_eq!(
            state.runs_by_job["j1"][0].status,
            ScheduleRunStatus::Completed
        );
    }

    #[test]
    fn modal_keyboard_state_machine_and_async_guards() {
        let mut state = SchedulesState::default();
        let job_a = sample_job(
            "a",
            "Alpha",
            ScheduleJobStatus::Scheduled,
            ScheduleTrigger::Interval { every_ms: 60_000 },
            ScheduleAction::Shell {
                cwd: "/repo".into(),
                command: "echo a".into(),
                timeout_ms: None,
            },
        );
        let job_b = sample_job(
            "b",
            "Beta",
            ScheduleJobStatus::Paused,
            ScheduleTrigger::Interval { every_ms: 120_000 },
            ScheduleAction::Shell {
                cwd: "/repo".into(),
                command: "echo b".into(),
                timeout_ms: None,
            },
        );
        state.jobs = vec![job_a.clone(), job_b.clone()];
        let d = defaults();
        let mut modal = SchedulesModalState::new_list(&d);

        // Move down, tab cycling, pause/resume, run, history, delete confirm, edit, Esc.
        assert_eq!(
            modal.handle_key(key(KeyCode::Char('j')), &mut state, &d),
            Effect::None
        );
        assert_eq!(modal.selected, 1);
        assert_eq!(
            modal.handle_key(key(KeyCode::Char('p')), &mut state, &d),
            Effect::Resume("b".into())
        );
        assert!(state.op_busy);
        assert!(!state.submit_busy);
        apply_schedule_action(
            &mut state,
            Some(&mut modal),
            ScheduleAppAction::Toggled(Ok(job_b.clone())),
        );
        assert!(!state.op_busy);

        assert_eq!(
            modal.handle_key(key(KeyCode::Char('r')), &mut state, &d),
            Effect::RunNow("b".into())
        );
        state.op_busy = false;

        assert_eq!(
            modal.handle_key(key(KeyCode::Char('d')), &mut state, &d),
            Effect::None
        );
        assert!(matches!(
            modal.view,
            ScheduleModalView::DeleteConfirm { .. }
        ));
        assert_eq!(
            modal.handle_key(key(KeyCode::Char('n')), &mut state, &d),
            Effect::None
        );
        assert_eq!(modal.view, ScheduleModalView::List);

        assert_eq!(
            modal.handle_key(key(KeyCode::Char('h')), &mut state, &d),
            Effect::FetchRuns("b".into())
        );
        assert!(matches!(modal.view, ScheduleModalView::History { .. }));
        assert_eq!(
            modal.handle_key(key(KeyCode::Esc), &mut state, &d),
            Effect::None
        );
        assert_eq!(modal.view, ScheduleModalView::List);

        assert_eq!(
            modal.handle_key(key(KeyCode::Tab), &mut state, &d),
            Effect::None
        );
        assert_eq!(modal.tab, SchedulesTab::Active);
        assert_eq!(modal.selected, 0);

        // Edit + stale async guard + vanished job returning to List.
        assert_eq!(
            modal.handle_key(key(KeyCode::Char('e')), &mut state, &d),
            Effect::None
        );
        assert!(matches!(modal.view, ScheduleModalView::Edit { ref job_id } if job_id == "a"));
        let stale_req = state.submit_req_id;
        let current_req = state.next_submit_req();
        // Separate op response must NOT clear submit_busy.
        apply_schedule_action(
            &mut state,
            Some(&mut modal),
            ScheduleAppAction::Toggled(Ok(job_a.clone())),
        );
        assert!(state.submit_busy);
        // Stale update response ignored.
        apply_schedule_action(
            &mut state,
            Some(&mut modal),
            ScheduleAppAction::Updated {
                req_id: stale_req,
                job_id: "a".into(),
                result: Err("stale".into()),
            },
        );
        assert!(state.submit_busy);
        assert!(modal.error.is_none());
        // Current update response clears submit_busy.
        apply_schedule_action(
            &mut state,
            Some(&mut modal),
            ScheduleAppAction::Updated {
                req_id: current_req,
                job_id: "a".into(),
                result: Ok(job_a),
            },
        );
        assert!(!state.submit_busy);

        // Vanished job from Snapshot returns cleanly to List.
        apply_schedule_action(
            &mut state,
            Some(&mut modal),
            ScheduleAppAction::StreamEvent(ScheduleStreamEvent::Snapshot(ScheduleListResponse {
                jobs: vec![job_b],
                skipped: vec![],
            })),
        );
        assert_eq!(modal.view, ScheduleModalView::List);
        assert_eq!(
            modal.handle_key(key(KeyCode::Esc), &mut state, &d),
            Effect::Close
        );
    }

    fn paced_job_json(id: &str) -> serde_json::Value {
        serde_json::json!({
            "id": id,
            "name": "Issue solver",
            "trigger": {
                "kind": "quota_paced",
                "buckets": [
                    {"bucket": "claude", "enabled": true, "priority": 1},
                    {"bucket": "agy:gemini", "enabled": true, "priority": 1},
                    {"bucket": "agy:claude", "enabled": true, "priority": 1}
                ],
                "timezone": "Europe/Rome",
                "windows": [{"name": "night", "days": [0, 6], "startTime": "22:00",
                    "endTime": "07:00", "minFiveHourPct": 15, "allowRun": true}],
                "minDurationMs": 600000,
                "maxDurationMs": 2700000,
                "gracePeriodMs": 180000,
                "maxConcurrentGlobal": 1
            },
            "action": {"kind": "new_session", "cwd": "/work/project", "agent": "claude",
                "prompt": "Solve an issue", "permissionMode": "auto"},
            "missedPolicy": "skip",
            "status": "running",
            "createdAt": "2026-01-01T10:00:00.000Z",
            "updatedAt": "2026-01-01T11:00:00.000Z",
            "runCount": 26,
            "quotaStatus": {
                "remainingFiveHourPct": 100,
                "reason": "Selected agy:claude (score 85)",
                "decision": {"shouldRun": true, "selectedBucket": "agy:claude",
                    "reason": "Selected agy:claude (score 85)", "candidates": []}
            }
        })
    }

    #[test]
    fn quota_paced_list_decodes() {
        let body = serde_json::json!({"jobs": [paced_job_json("job-1")]}).to_string();
        let res: ScheduleListResponse = serde_json::from_str(&body).unwrap();
        assert_eq!(res.jobs.len(), 1);
    }

    fn decode_list(jobs: Vec<serde_json::Value>) -> ScheduleListResponse {
        serde_json::from_value(serde_json::json!({ "jobs": jobs })).unwrap()
    }

    #[test]
    fn quota_paced_round_trips_and_is_summarised() {
        let raw = paced_job_json("job-1");
        let job = decode_list(vec![raw.clone()]).jobs.remove(0);
        let encoded = serde_json::to_value(&job).unwrap();
        assert_eq!(encoded["trigger"], raw["trigger"]);
        assert_eq!(encoded["action"], raw["action"]);
        assert_eq!(
            format_trigger_summary(&job.trigger),
            "Quota paced · claude, agy:gemini, agy:claude · min 10m · max 45m · 1 concurrent"
        );
        assert_eq!(
            format_schedule_subtitle(&job, Utc::now()),
            "Running now · Selected agy:claude (score 85)"
        );
    }

    #[test]
    fn unknown_kinds_and_values_keep_the_list_readable() {
        let mut raw = paced_job_json("job-1");
        raw["trigger"] = serde_json::json!({"kind": "lunar", "phase": "full"});
        raw["action"] = serde_json::json!({"kind": "orch", "queue": [1, 2]});
        raw["status"] = "hibernating".into();
        raw["missedPolicy"] = "defer".into();
        let list = decode_list(vec![raw.clone()]);
        assert!(list.skipped.is_empty());
        let job = &list.jobs[0];
        assert_eq!(format_trigger_summary(&job.trigger), "Unsupported (lunar)");
        assert_eq!(format_action_summary(&job.action), "Unsupported (orch)");
        assert_eq!(job.status, ScheduleJobStatus::Unknown);
        assert_eq!(job.missed_policy, ScheduleMissedPolicy::Unknown);
        let encoded = serde_json::to_value(job).unwrap();
        assert_eq!(encoded["trigger"], raw["trigger"]);
        assert_eq!(encoded["action"], raw["action"]);
    }

    #[test]
    fn malformed_job_is_skipped_and_reported() {
        let body = serde_json::json!({"type": "snapshot", "jobs": [
            paced_job_json("job-1"), {"id": "broken"}, paced_job_json("job-2")
        ]});
        let event: ScheduleStreamEvent = serde_json::from_value(body).unwrap();
        let mut state = SchedulesState::default();
        let mut modal = SchedulesModalState::new_list(&defaults());
        let banner = apply_schedule_action(
            &mut state,
            Some(&mut modal),
            ScheduleAppAction::StreamEvent(event),
        )
        .unwrap();
        assert_eq!(state.jobs.len(), 2);
        assert!(banner.contains("skipped 1") && banner.contains("broken"));
        assert_eq!(modal.notice, Some(banner));
    }

    #[test]
    fn edit_is_refused_when_the_form_would_lose_data() {
        let mut worker = paced_job_json("job-1");
        worker["trigger"] = serde_json::json!({"kind": "interval", "everyMs": 60000});
        worker["action"]["issueWorker"] = serde_json::json!({"enabled": true});
        let mut future = worker.clone();
        future["action"] = serde_json::json!({"kind": "orch"});
        let mut paced_worker = paced_job_json("job-1");
        paced_worker["action"]["issueWorker"] = serde_json::json!({"order": 5});
        let mut paced_orch = paced_job_json("job-1");
        paced_orch["action"] = serde_json::json!({"kind": "orch", "cwd": "/repo"});
        let mut odd_shape = paced_job_json("job-1");
        odd_shape["trigger"]["windows"][0]["days"] = serde_json::json!("weekend");
        for raw in [paced_worker, paced_orch, odd_shape, worker, future] {
            let mut state = SchedulesState {
                jobs: decode_list(vec![raw]).jobs,
                ..Default::default()
            };
            let d = defaults();
            let mut modal = SchedulesModalState::new_list(&d);
            let effect = modal.handle_key(key(KeyCode::Char('e')), &mut state, &d);
            assert_eq!(effect, Effect::None);
            assert_eq!(modal.view, ScheduleModalView::List);
            assert_eq!(modal.error.as_deref(), Some(EDIT_ELSEWHERE_MESSAGE));
            // Actions other than editing keep working.
            let effect = modal.handle_key(key(KeyCode::Char('r')), &mut state, &d);
            assert_eq!(effect, Effect::RunNow("job-1".into()));
        }
    }

    #[test]
    fn run_usage_shows_agent_quotas_and_cap_once() {
        let run: ScheduleRun = serde_json::from_value(serde_json::json!({
            "id": "r", "jobId": "j", "status": "completed", "triggeredAt": "2026-12-29T18:07:00Z",
            "triggerReason": "quota_paced", "computedMaxDurationMs": 2_700_000,
            "selectedBucket": "claude", "decisionSummary": "claude (#406, 5h 62%, wk 91%, cap 45m)"
        }))
        .unwrap();
        assert_eq!(
            describe_run_usage(&run, None),
            ("claude · 5h 62% · week 91% · cap 45m".to_string(), None)
        );
        assert_eq!(
            split_decision_reason("No eligible open issues (checked 6, skipped 6)"),
            (
                "No eligible open issues",
                Some("Checked 6, skipped 6".to_string())
            )
        );
    }

    #[test]
    fn external_approval_field_toggles_and_serializes() {
        for action in [
            serde_json::json!({"kind": "new_session", "cwd": "/r", "agent": "claude", "prompt": "p"}),
            serde_json::json!({"kind": "follow_up", "sessionId": "s", "prompt": "p"}),
        ] {
            let mut job = sample_job(
                "j",
                "n",
                ScheduleJobStatus::Scheduled,
                ScheduleTrigger::Interval {
                    every_ms: 3_600_000,
                },
                serde_json::from_value(action).unwrap(),
            );
            assert!(job.edit_blocker().is_none());
            let mut modal = SchedulesModalState::new_list(&defaults());
            modal.form = ScheduleForm::from_job(&job);
            assert!(visible_form_fields(&modal.form).contains(&FormField::ExternalApproval));
            modal.cycle_field(FormField::ExternalApproval, true);
            let on = modal.form.build_update_request().unwrap().action.unwrap();
            let json = serde_json::to_value(&on).unwrap();
            assert_eq!(json["requireApprovalForExternalGithub"], true);

            job.action = on;
            assert!(job.edit_blocker().is_none());
            modal.form = ScheduleForm::from_job(&job);
            assert!(modal.form.require_approval_for_external_github);
            modal.cycle_field(FormField::ExternalApproval, true);
            let off = modal.form.build_update_request().unwrap().action.unwrap();
            let json = serde_json::to_value(&off).unwrap();
            assert!(json.get("requireApprovalForExternalGithub").is_none());
        }
    }

    #[test]
    fn y_and_n_decide_only_a_pending_approval() {
        let mut job = sample_job(
            "j",
            "n",
            ScheduleJobStatus::Scheduled,
            ScheduleTrigger::Interval {
                every_ms: 3_600_000,
            },
            ScheduleAction::FollowUp {
                session_id: "s".into(),
                prompt: "p".into(),
                require_approval_for_external_github: Some(true),
            },
        );
        let mut state = SchedulesState::default();
        state.jobs.push(job.clone());
        let mut modal = SchedulesModalState::new_list(&defaults());
        modal.view = ScheduleModalView::History {
            job_id: "j".into(),
            selected_run: 0,
            output_scroll: 0,
        };
        let effect = modal.handle_key(key(KeyCode::Char('y')), &mut state, &defaults());
        assert_eq!(effect, Effect::None);

        job.pending_external_approval = Some(Box::new(PendingExternalApproval {
            key: "issue:1".into(),
            kind: "issue".into(),
            number: 1,
            title: "t".into(),
            author: None,
            url: String::new(),
            requested_at: String::new(),
        }));
        state.jobs[0] = job.clone();
        for (c, approve) in [('y', true), ('n', false)] {
            state.approval_busy = None;
            let effect = modal.handle_key(key(KeyCode::Char(c)), &mut state, &defaults());
            assert_eq!(
                effect,
                Effect::DecideApproval {
                    job_id: "j".into(),
                    key: "issue:1".into(),
                    approve,
                }
            );
            let again = modal.handle_key(key(KeyCode::Char(c)), &mut state, &defaults());
            assert_eq!(again, Effect::None);
        }

        apply_schedule_action(
            &mut state,
            Some(&mut modal),
            ScheduleAppAction::ApprovalDecided {
                job_id: "j".into(),
                result: Err(ApprovalFailure::NoLongerPending { fresh: None }),
            },
        );
        assert!(state.approval_busy.is_none());
        assert_eq!(
            modal.error.as_deref(),
            Some("This request is no longer pending.")
        );
    }

    fn open_edit(raw: serde_json::Value) -> (SchedulesState, SchedulesModalState) {
        let mut state = SchedulesState {
            jobs: decode_list(vec![raw]).jobs,
            ..Default::default()
        };
        let d = defaults();
        let mut modal = SchedulesModalState::new_list(&d);
        modal.handle_key(key(KeyCode::Char('e')), &mut state, &d);
        assert!(matches!(modal.view, ScheduleModalView::Edit { .. }));
        (state, modal)
    }

    fn press(modal: &mut SchedulesModalState, state: &mut SchedulesState, code: KeyCode) -> Effect {
        modal.handle_key(key(code), state, &defaults())
    }

    fn paced_trigger_json(req: &UpdateScheduleRequest) -> serde_json::Value {
        serde_json::to_value(req.trigger.as_ref().expect("trigger patch")).unwrap()
    }

    #[test]
    fn quota_paced_edit_keeps_unknown_keys_and_absent_fields() {
        let mut raw = paced_job_json("job-1");
        raw["trigger"]["future"] = serde_json::json!({"a": [1]});
        raw["trigger"]["buckets"] = serde_json::json!([
            {"bucket": "claude", "priority": 2.5, "shiny": true}
        ]);
        raw["trigger"]["windows"][0]["extraKey"] = serde_json::json!("kept");
        raw["trigger"]["windows"][0]["expiringThresholdMs"] = serde_json::json!(90000);
        raw["trigger"]["gracePeriodMs"] = serde_json::json!(10000);
        let (_state, mut modal) = open_edit(raw.clone());

        assert_eq!(
            modal.form.build_update_request().unwrap(),
            UpdateScheduleRequest::default()
        );

        modal.form.paced.timezone = "UTC".into();
        let req = modal.form.build_update_request().unwrap();
        assert!(req.action.is_none());
        let mut expected = raw["trigger"].clone();
        expected["timezone"] = serde_json::json!("UTC");
        assert_eq!(paced_trigger_json(&req), expected);
    }

    #[test]
    fn quota_paced_unmodified_save_sends_nothing() {
        let mut raw = paced_job_json("job-1");
        raw["trigger"]["windows"] = serde_json::json!([]);
        raw["trigger"]
            .as_object_mut()
            .unwrap()
            .remove("maxDurationMs");
        let (mut state, mut modal) = open_edit(raw);
        let effect = modal.handle_key(
            KeyEvent::new(KeyCode::Char('s'), KeyModifiers::CONTROL),
            &mut state,
            &defaults(),
        );
        assert_eq!(effect, Effect::None);
        assert_eq!(modal.notice.as_deref(), Some("No changes to save."));
    }

    #[test]
    fn quota_paced_create_uses_desktop_defaults_and_restores_action() {
        let mut form = ScheduleForm::new_default(&defaults());
        form.prompt = "go".into();
        form.action_kind = ActionKind::FollowUp;
        form.set_trigger_kind(TriggerKind::QuotaPaced);
        assert_eq!(form.action_kind, ActionKind::NewSession);
        let req = form.build_create_request().unwrap();
        assert_eq!(req.missed_policy, Some(ScheduleMissedPolicy::Skip));
        assert!(matches!(
            req.action,
            ScheduleAction::NewSession {
                worktree: Some(true),
                ..
            }
        ));
        let trigger = serde_json::to_value(&req.trigger).unwrap();
        assert_eq!(trigger["buckets"].as_array().unwrap().len(), 3);
        assert_eq!(trigger["windows"][0]["minFiveHourPct"], 35);
        assert_eq!(trigger["windows"][0]["allowExpiringSurplus"], false);
        assert_eq!(trigger["minDurationMs"], 600000);
        assert_eq!(trigger["maxDurationMs"], 2700000);
        assert_eq!(trigger["gracePeriodMs"], 180000);
        assert_eq!(trigger["maxConcurrentGlobal"], 1);

        form.set_trigger_kind(TriggerKind::Interval);
        assert_eq!(form.action_kind, ActionKind::FollowUp);
        assert!(!form.worktree);
    }

    #[test]
    fn quota_paced_validation_matches_desktop() {
        let mut base = ScheduleForm::new_default(&defaults());
        base.prompt = "go".into();
        base.set_trigger_kind(TriggerKind::QuotaPaced);
        let error = |change: fn(&mut PacedForm)| {
            let mut form = base.clone();
            change(&mut form.paced);
            form.build_create_request().unwrap_err()
        };
        assert_eq!(
            error(|p| p.buckets.iter_mut().for_each(|b| b.enabled = Some(false))),
            "Enable at least one quota bucket."
        );
        assert_eq!(
            error(|p| p.buckets[0].priority = "0".into()),
            "Priority for claude must be between 0 (exclusive) and 100."
        );
        assert_eq!(
            error(|p| p.buckets[1].max_concurrent = "2".into()),
            "Max concurrent must be 1 for agy bucket \"agy:gemini\"."
        );
        assert_eq!(
            error(|p| p.windows[1].start_time = "9:00".into()),
            "Window 2 start time must be HH:MM (00:00–23:59)."
        );
        assert_eq!(
            error(|p| p.windows[0].min_five_hour_pct = "101".into()),
            "Window 1 min 5h % must be between 0 and 100."
        );
        assert_eq!(
            error(|p| p.min_duration.text = "60".into()),
            "Min duration must not exceed max duration."
        );
        assert!(
            error(|p| p.grace_period.text = "31".into())
                .starts_with("Grace period (m) must be between")
        );
        assert_eq!(
            error(|p| p.max_concurrent_global = "11".into()),
            "Max concurrent global must be between 1 and 10."
        );
    }

    #[test]
    fn quota_paced_lists_are_edited_by_keyboard() {
        let (mut state, mut modal) = open_edit(paced_job_json("job-1"));
        press(&mut modal, &mut state, KeyCode::Char('a'));
        assert_eq!(modal.form.paced.windows.len(), 2);
        assert_eq!(modal.active_form_field(), FormField::PacedWindowName(1));
        press(&mut modal, &mut state, KeyCode::Enter);
        press(&mut modal, &mut state, KeyCode::Char('x'));
        press(&mut modal, &mut state, KeyCode::Enter);
        assert_eq!(modal.form.paced.windows[1].name, "x");
        press(&mut modal, &mut state, KeyCode::Char('x'));
        assert_eq!(modal.form.paced.windows.len(), 1);
        assert_eq!(modal.active_form_field(), FormField::PacedWindow(0));

        press(&mut modal, &mut state, KeyCode::Enter);
        assert!(visible_form_fields(&modal.form).contains(&FormField::PacedWindowDrain(0)));
        press(&mut modal, &mut state, KeyCode::Enter);
        assert!(!visible_form_fields(&modal.form).contains(&FormField::PacedWindowDrain(0)));

        modal.focus_field(FormField::PacedPriority(0));
        press(&mut modal, &mut state, KeyCode::Char('x'));
        assert_eq!(modal.active_form_field(), FormField::PacedBucket(0));
        assert!(!visible_form_fields(&modal.form).contains(&FormField::PacedPriority(0)));
        press(&mut modal, &mut state, KeyCode::Char(' '));
        assert!(visible_form_fields(&modal.form).contains(&FormField::PacedPriority(0)));
    }

    #[test]
    fn invalid_collapsed_window_is_opened_on_submit() {
        let (mut state, mut modal) = open_edit(paced_job_json("job-1"));
        modal.form.paced.windows[0].end_time = "25:00".into();
        modal.handle_key(
            KeyEvent::new(KeyCode::Char('s'), KeyModifiers::CONTROL),
            &mut state,
            &defaults(),
        );
        assert_eq!(modal.active_form_field(), FormField::PacedWindow(0));
        assert_eq!(modal.form.paced.open_window, Some(0));
    }

    #[test]
    fn skipped_issues_decode_tolerantly() {
        let status: ScheduleQuotaStatus = serde_json::from_value(serde_json::json!({
            "skippedIssues": [
                {"number": 1, "title": "t", "reason": "brand_new", "itemKind": "pr"},
                {"number": 2, "title": 5, "prNumber": "x"},
                {"title": "no number"},
                "junk"
            ]
        }))
        .unwrap();
        assert_eq!(status.skipped_issues.len(), 2);
        assert_eq!(status.skipped_issues[0].reason, "brand_new");
        assert_eq!(status.skipped_issues[1].title, "");
        assert_eq!(status.skipped_issues[1].pr_number, None);
        for bad in [serde_json::json!(null), serde_json::json!({"a": 1})] {
            let status: ScheduleQuotaStatus =
                serde_json::from_value(serde_json::json!({ "skippedIssues": bad })).unwrap();
            assert!(status.skipped_issues.is_empty());
        }
    }

    fn worker_job(worker: serde_json::Value) -> serde_json::Value {
        let mut raw = paced_job_json("job-1");
        raw["action"]["prompt"] = serde_json::json!("");
        raw["action"]["issueWorker"] = worker;
        raw
    }

    fn worker_patch(form: &ScheduleForm) -> serde_json::Value {
        let req = form.build_update_request().unwrap();
        assert!(req.trigger.is_none());
        serde_json::to_value(req.action.expect("action patch")).unwrap()["issueWorker"].clone()
    }

    #[test]
    fn issue_worker_round_trips_unedited_keys_when_enabled_or_disabled() {
        for enabled in [true, false] {
            let worker = serde_json::json!({
                "enabled": enabled,
                "repo": "o/r",
                "includeLabels": ["needs, review"],
                "excludeLabels": [],
                "excludeNumbers": [3],
                "assignee": "none",
                "milestone": "v1",
                "promptTemplate": "{{title}}",
                "noIssueRetryMs": 5000,
                "future": {"a": 1},
                "pullRequests": {"own": true, "next": "x"}
            });
            let mut raw = worker_job(worker.clone());
            if !enabled {
                raw["action"]["prompt"] = serde_json::json!("go");
            }
            let (_state, mut modal) = open_edit(raw);
            assert_eq!(
                modal.form.build_update_request().unwrap(),
                UpdateScheduleRequest::default()
            );
            modal.form.cwd = "/elsewhere".into();
            assert_eq!(worker_patch(&modal.form), worker);
        }
    }

    #[test]
    fn issue_worker_edits_keep_unknown_pull_request_keys() {
        let (_state, mut modal) = open_edit(worker_job(serde_json::json!({
            "pullRequests": {"own": true, "next": "x"}, "future": true
        })));
        modal.form.issue_worker.dependabot = true;
        modal.form.issue_worker.exclude_numbers = "4, 5".into();
        assert_eq!(
            worker_patch(&modal.form),
            serde_json::json!({
                "excludeNumbers": [4, 5],
                "pullRequests": {"own": true, "dependabot": true, "next": "x"},
                "future": true
            })
        );
    }

    #[test]
    fn issue_worker_create_defaults_validation_and_kept_values() {
        let mut form = ScheduleForm::new_default(&defaults());
        form.action_kind = ActionKind::Shell;
        form.shell_command = "ls".into();
        form.set_work(WorkChoice::Issues);
        assert_eq!(form.work(), WorkChoice::Issues);
        assert_eq!(form.trigger_kind, TriggerKind::QuotaPaced);
        let req = form.build_create_request().unwrap();
        assert_eq!(req.name, "GitHub issue worker");
        let action = serde_json::to_value(&req.action).unwrap();
        assert_eq!(
            action["issueWorker"],
            serde_json::json!({"enabled": true, "order": "oldest", "skipWithOpenPr": true})
        );
        assert_eq!(action["worktree"], true);

        form.issue_worker.issues = false;
        form.issue_worker.auto_merge = true;
        assert_eq!(
            form.build_create_request().unwrap_err(),
            "Issue worker needs at least one source: issues or pull requests."
        );
        form.issue_worker.others = true;
        form.issue_worker.exclude_numbers = "a".into();
        assert_eq!(
            form.build_create_request().unwrap_err(),
            "Invalid excluded issue number \"a\"."
        );
        form.issue_worker.exclude_numbers.clear();
        let action = serde_json::to_value(form.build_create_request().unwrap().action).unwrap();
        assert_eq!(
            action["issueWorker"]["pullRequests"],
            serde_json::json!({"others": true})
        );
        assert_eq!(action["issueWorker"]["issues"], false);

        form.set_work(WorkChoice::Shell);
        assert_eq!(form.trigger_kind, TriggerKind::At);
        assert_eq!(form.shell_command, "ls");
        form.set_work(WorkChoice::Prompt);
        assert_eq!(
            form.build_create_request().unwrap_err(),
            "Prompt is required."
        );
        form.set_work(WorkChoice::Issues);
        assert!(form.issue_worker.others);
    }

    fn issue_form() -> (SchedulesState, SchedulesModalState, u64) {
        let d = defaults();
        let mut state = SchedulesState::default();
        let mut modal = SchedulesModalState::new_create(&d);
        modal.focus_field(FormField::ActionKind);
        press(&mut modal, &mut state, KeyCode::Left);
        assert_eq!(modal.form.work(), WorkChoice::Issues);
        assert_eq!(modal.active_form_field(), FormField::ActionKind);
        let (generation, cwd) = modal.poll_repo_lookup(&mut state).unwrap();
        assert_eq!(cwd, "/repo");
        (state, modal, generation)
    }

    fn reply(
        state: &mut SchedulesState,
        modal: &mut SchedulesModalState,
        generation: u64,
        result: Result<Option<Vec<String>>, String>,
    ) {
        apply_schedule_action(
            state,
            Some(modal),
            ScheduleAppAction::ReposLoaded { generation, result },
        );
    }

    #[test]
    fn stale_repo_replies_are_ignored_and_folder_is_looked_up_on_commit() {
        let (mut state, mut modal, first) = issue_form();
        modal.focus_field(FormField::Cwd);
        press(&mut modal, &mut state, KeyCode::Enter);
        press(&mut modal, &mut state, KeyCode::Char('2'));
        assert_eq!(modal.poll_repo_lookup(&mut state), None);
        press(&mut modal, &mut state, KeyCode::Enter);
        let (second, cwd) = modal.poll_repo_lookup(&mut state).unwrap();
        assert_eq!(cwd, "/repo2");
        reply(
            &mut state,
            &mut modal,
            first,
            Ok(Some(vec!["a/old".into()])),
        );
        assert_eq!(modal.form.repo_status(), &RepoStatus::Loading);
        reply(
            &mut state,
            &mut modal,
            second,
            Ok(Some(vec!["a/new".into()])),
        );
        assert_eq!(
            modal.form.repo_status(),
            &RepoStatus::Known(vec!["a/new".into()])
        );
        assert_eq!(modal.active_form_field(), FormField::Cwd);

        // A new form never accepts replies meant for an older one.
        state.reset_for_connection();
        let mut next = SchedulesModalState::new_create(&defaults());
        next.form.set_work(WorkChoice::Issues);
        next.poll_repo_lookup(&mut state).unwrap();
        reply(
            &mut state,
            &mut next,
            second,
            Ok(Some(vec!["a/new".into()])),
        );
        assert_eq!(next.form.repo_status(), &RepoStatus::Loading);
    }

    #[test]
    fn repo_lookup_falls_back_to_a_field_and_offers_retry() {
        let (mut state, mut modal, generation) = issue_form();
        reply(&mut state, &mut modal, generation, Ok(None));
        assert!(visible_form_fields(&modal.form).contains(&FormField::IwRepoText));
        modal.focus_field(FormField::IwRepoText);
        press(&mut modal, &mut state, KeyCode::Enter);
        press(&mut modal, &mut state, KeyCode::Char('o'));
        assert_eq!(modal.form.issue_worker.repo, "o");

        let (mut state, mut modal, generation) = issue_form();
        reply(&mut state, &mut modal, generation, Err("boom".into()));
        modal.focus_field(FormField::IwRepoRetry);
        press(&mut modal, &mut state, KeyCode::Enter);
        assert!(modal.poll_repo_lookup(&mut state).is_some());
        assert_eq!(modal.form.repo_status(), &RepoStatus::Loading);
    }

    #[test]
    fn mismatched_repo_blocks_save_until_replaced() {
        let (mut state, mut modal) = open_edit(worker_job(serde_json::json!({"repo": "x/y"})));
        let (generation, _) = modal.poll_repo_lookup(&mut state).unwrap();
        modal.form.name = "renamed".into();
        let save = KeyEvent::new(KeyCode::Char('s'), KeyModifiers::CONTROL);
        let d = defaults();
        assert_eq!(modal.handle_key(save, &mut state, &d), Effect::None);
        assert!(modal.notice.as_deref().unwrap().starts_with("Checking"));

        reply(
            &mut state,
            &mut modal,
            generation,
            Ok(Some(vec!["a/b".into()])),
        );
        assert_eq!(modal.handle_key(save, &mut state, &d), Effect::None);
        assert!(
            modal
                .error
                .as_deref()
                .unwrap()
                .contains("not a GitHub remote")
        );
        assert_eq!(modal.active_form_field(), FormField::IwRepoUse(0));
        press(&mut modal, &mut state, KeyCode::Enter);
        assert_eq!(modal.form.issue_worker.repo, "a/b");
        assert_eq!(modal.active_form_field(), FormField::Cwd);
        assert!(matches!(
            modal.handle_key(save, &mut state, &d),
            Effect::SubmitUpdate { .. }
        ));
    }

    #[test]
    fn several_repos_are_a_choice_and_remove_clears_messages() {
        let (mut state, mut modal, generation) = issue_form();
        let repos = vec!["a/b".to_string(), "c/d".to_string()];
        reply(&mut state, &mut modal, generation, Ok(Some(repos)));
        modal.focus_field(FormField::IwRepoChoice);
        press(&mut modal, &mut state, KeyCode::Right);
        assert_eq!(modal.form.issue_worker.repo, "a/b");
        press(&mut modal, &mut state, KeyCode::Left);
        assert_eq!(modal.form.issue_worker.repo, "");

        modal.form.issue_worker.repo = "x/y".into();
        modal.focus_field(FormField::IwRepoUse(1));
        press(&mut modal, &mut state, KeyCode::Enter);
        assert_eq!(modal.active_form_field(), FormField::IwRepoChoice);

        modal.error = Some("old".into());
        modal.focus_field(FormField::PacedWindow(0));
        press(&mut modal, &mut state, KeyCode::Char('x'));
        assert_eq!(modal.error, None);
    }

    #[test]
    fn held_issues_decode_tolerantly() {
        let res: HeldIssuesResponse = serde_json::from_value(serde_json::json!({
            "heldIssues": [{"issueNumber": 4, "reason": "new_reason", "extra": 1}, {}]
        }))
        .unwrap();
        assert_eq!(res.held_issues[0].reason, "new_reason");
        assert_eq!(res.held_issues.len(), 2);
    }

    fn saved(state: &mut SchedulesState, modal: &mut SchedulesModalState, job: ScheduleJob) {
        let req_id = state.next_submit_req();
        apply_schedule_action(
            state,
            Some(modal),
            ScheduleAppAction::Updated {
                req_id,
                job_id: job.id.clone(),
                result: Ok(job),
            },
        );
    }

    #[test]
    fn saving_keeps_the_repo_lookup_and_the_focused_field() {
        let (mut state, mut modal) = open_edit(worker_job(serde_json::json!({})));
        let (generation, _) = modal.poll_repo_lookup(&mut state).unwrap();
        let repos = vec!["a/b".to_string(), "c/d".to_string()];
        reply(&mut state, &mut modal, generation, Ok(Some(repos.clone())));
        modal.focus_field(FormField::IwIncludeLabels);

        let job = state.jobs[0].clone();
        saved(&mut state, &mut modal, job.clone());
        assert_eq!(modal.form.repo_status(), &RepoStatus::Known(repos));
        assert_eq!(modal.active_form_field(), FormField::IwIncludeLabels);
        assert_eq!(modal.poll_repo_lookup(&mut state), None);

        modal.focus_field(FormField::PacedWindow(0));
        press(&mut modal, &mut state, KeyCode::Enter);
        modal.focus_field(FormField::PacedWindowEnd(0));
        saved(&mut state, &mut modal, job.clone());
        assert_eq!(modal.active_form_field(), FormField::PacedWindowEnd(0));

        // A folder the daemon stored differently is looked up again.
        let mut moved = job;
        if let ScheduleAction::NewSession { cwd, .. } = &mut moved.action {
            *cwd = "/moved".into();
        }
        modal.focus_field(FormField::IwIncludeLabels);
        saved(&mut state, &mut modal, moved);
        assert_eq!(modal.active_form_field(), FormField::IwIncludeLabels);
        assert_eq!(modal.poll_repo_lookup(&mut state).unwrap().1, "/moved");
        assert_eq!(modal.active_form_field(), FormField::IwIncludeLabels);
    }

    #[test]
    fn held_issues_are_dropped_with_their_job_or_worker() {
        let with_worker = decode_list(vec![worker_job(serde_json::json!({}))]).jobs;
        let without = decode_list(vec![paced_job_json("job-1")]).jobs;
        let held = || ScheduleAppAction::HeldLoaded {
            job_id: "job-1".into(),
            result: Ok(vec![HeldIssue::default()]),
        };
        let stream = ScheduleAppAction::StreamEvent;
        let removals = [
            stream(ScheduleStreamEvent::JobDeleted { id: "job-1".into() }),
            ScheduleAppAction::Deleted {
                id: "job-1".into(),
                result: Ok(()),
            },
            stream(ScheduleStreamEvent::JobUpdated {
                job: Box::new(without[0].clone()),
            }),
            stream(ScheduleStreamEvent::Snapshot(ScheduleListResponse {
                jobs: Vec::new(),
                skipped: Vec::new(),
            })),
            ScheduleAppAction::ListLoaded(Ok(ScheduleListResponse {
                jobs: without.clone(),
                skipped: Vec::new(),
            })),
            ScheduleAppAction::Toggled(Ok(without[0].clone())),
        ];
        for (i, removal) in removals.into_iter().enumerate() {
            let mut state = SchedulesState {
                jobs: with_worker.clone(),
                ..Default::default()
            };
            apply_schedule_action(&mut state, None, held());
            assert!(state.held_by_job.contains_key("job-1"));
            apply_schedule_action(&mut state, None, removal);
            assert!(state.held_by_job.is_empty(), "case {i} kept the list");
            // A late reply must not bring it back.
            apply_schedule_action(&mut state, None, held());
            assert!(state.held_by_job.is_empty(), "case {i} restored the list");
        }
    }
}
