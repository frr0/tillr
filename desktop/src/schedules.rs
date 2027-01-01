//! Scheduler protocol types, formatting helpers, state, and daemon actions.

use crate::protocol::ConversationSummary;
use crate::protocol::{
    AgentQuota, AgentType, ClaudePermissionMode, EffortLevel, NativeBillingMode, QuotaResponse,
};
use crate::state::{AppAction, TillrApp};
use chrono::{DateTime, Duration, Local, NaiveDateTime, TimeZone, Timelike, Utc};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

static NEXT_WINDOW_ROW_ID: AtomicU64 = AtomicU64::new(1);

fn next_window_row_id() -> u64 {
    NEXT_WINDOW_ROW_ID.fetch_add(1, Ordering::Relaxed)
}

pub const KNOWN_QUOTA_BUCKETS: [&str; 3] = ["agy:gemini", "agy:claude", "claude"];
pub const DEFAULT_PACED_BUCKETS: [&str; 3] = ["claude", "agy:gemini", "agy:claude"];
pub const QUOTA_PACED_EFFORT_OPTIONS: [(&str, &str); 5] = [
    ("low", "Low"),
    ("medium", "Medium"),
    ("high", "High"),
    ("xhigh", "XHigh"),
    ("max", "Max"),
];

pub const MAX_NAME_LEN: usize = 120;
pub const MAX_INTERVAL_MS: u64 = 365 * 24 * 60 * 60_000;
pub const MAX_ORCH_MAX_ISSUES: u32 = 20;
pub const MIN_SHELL_TIMEOUT_MS: u64 = 1_000;
pub const MAX_SHELL_TIMEOUT_MS: u64 = 1_800_000;
pub const MIN_PACED_DURATION_MS: u64 = 60_000;
pub const MAX_PACED_DURATION_MS: u64 = 12 * 60 * 60_000;
pub const MIN_GRACE_PERIOD_MS: u64 = 10_000;
pub const MAX_GRACE_PERIOD_MS: u64 = 30 * 60_000;
pub const MAX_CONCURRENT_LIMIT: u32 = 10;
pub const DEFAULT_PACED_MIN_DURATION_MIN: &str = "10";
pub const DEFAULT_PACED_MAX_DURATION_MIN: &str = "45";
pub const DEFAULT_PACED_GRACE_PERIOD_MIN: &str = "3";
pub const DEFAULT_PACED_MAX_CONCURRENT_GLOBAL: &str = "1";

pub const PENDING_IMAGES_SCHEDULE_WARNING: &str =
    "Attached images are not included in scheduled prompts.";

pub const UNATTENDED_AUTO_PERMISSION_WARNING: &str = "Unattended scheduled runs in auto mode may block waiting for approval when an action needs confirmation. Use bypass only for trusted prompts, or plan for read-only runs.";

pub fn agent_supports_effort(agent: AgentType) -> bool {
    matches!(
        agent,
        AgentType::Agy
            | AgentType::Claude
            | AgentType::Codex
            | AgentType::Kimi
            | AgentType::Grok
            | AgentType::Mistral
    )
}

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
    pub priority: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_concurrent: Option<u32>,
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
    pub min_five_hour_pct: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub min_weekly_pct: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allow_run: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allow_expiring_surplus: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expiring_threshold_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_duration_ms: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuotaPacedBucketDecision {
    pub bucket: String,
    pub eligible: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub score: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub five_hour_remaining: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub weekly_remaining: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub five_hour_resets_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub weekly_resets_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub weekly_pace_ratio: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expiring_surplus: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuotaPacedDecision {
    pub should_run: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub selected_bucket: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub selected_model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub selected_effort: Option<String>,
    pub reason: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_window_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reserve_floor_five_hour_pct: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub computed_max_duration_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_wakeup_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_wakeup_reason: Option<String>,
    #[serde(default)]
    pub candidates: Vec<QuotaPacedBucketDecision>,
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
    pub assignee: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub milestone: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub order: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub skip_with_open_pr: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt_template: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub no_issue_retry_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub issues: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pull_requests: Option<SchedulePullRequestSources>,
    /// Options added by newer daemons, preserved on save.
    #[serde(flatten)]
    pub extra: serde_json::Map<String, serde_json::Value>,
}

/// Open pull requests an issue worker may pick besides issues.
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

/// An open issue or pull request the last issue-worker check passed over.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleSkippedIssue {
    pub number: u64,
    #[serde(default)]
    pub title: String,
    /// Stays a string so newer daemon values never break the job list.
    #[serde(default)]
    pub reason: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pr_number: Option<u64>,
    /// "pr" for pull requests; absent means issue.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub item_kind: Option<String>,
}

/// `Issue #12` or `PR #12`, from an optional `itemKind`.
pub fn item_ref(item_kind: Option<&str>, number: u64) -> String {
    let noun = if item_kind == Some("pr") {
        "PR"
    } else {
        "Issue"
    };
    format!("{noun} #{number}")
}

/// Like [`item_ref`] but issues stay a bare `#12`.
pub fn short_item_ref(item_kind: Option<&str>, number: u64) -> String {
    if item_kind == Some("pr") {
        item_ref(item_kind, number)
    } else {
        format!("#{number}")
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
    #[serde(rename_all = "camelCase")]
    QuotaPaced {
        buckets: Vec<QuotaPacedBucketConfig>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        timezone: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        windows: Option<Vec<QuotaPacedTimeWindow>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        min_duration_ms: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        max_duration_ms: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        grace_period_ms: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        max_concurrent_global: Option<u32>,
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
        #[serde(default, skip_serializing_if = "Option::is_none")]
        require_approval_for_external_github: Option<bool>,
        #[serde(skip_serializing_if = "Option::is_none")]
        disable_skills: Option<bool>,
        #[serde(skip_serializing_if = "Option::is_none")]
        billing_mode: Option<NativeBillingMode>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        issue_worker: Option<Box<ScheduleIssueWorkerConfig>>,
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
    #[serde(rename_all = "camelCase")]
    Orch {
        cwd: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        max_issues: Option<u32>,
    },
}

/// One issue processed by an `orch` run. Every field is optional and `outcome`
/// stays a string so newer daemon values never break the run list.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrchRunItem {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub issue_number: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub issue_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pr_number: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pr_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub outcome: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OrchTone {
    Green,
    Amber,
    Neutral,
    Red,
}

/// Badge label and tone for an orch run or item outcome.
pub fn orch_outcome_style(outcome: &str) -> (&str, OrchTone) {
    match outcome {
        "merged" => ("Merged", OrchTone::Green),
        "auto_merge" => ("Auto-merge", OrchTone::Green),
        "needs_human" => ("Needs human", OrchTone::Amber),
        "parked" => ("Parked", OrchTone::Amber),
        "ci_timeout" => ("CI timeout", OrchTone::Amber),
        "no_ready_issues" => ("No ready issues", OrchTone::Neutral),
        "deferred_locked" => ("Deferred (locked)", OrchTone::Neutral),
        "mixed" => ("Mixed", OrchTone::Neutral),
        "error" => ("Error", OrchTone::Red),
        "review_error" => ("Review error", OrchTone::Red),
        other => (other, OrchTone::Neutral),
    }
}

/// Returns the URL only when it is safe to hand to the system browser.
pub fn web_url(url: Option<&str>) -> Option<&str> {
    let url = url?.trim();
    let lower = url.to_ascii_lowercase();
    (lower.starts_with("http://") || lower.starts_with("https://")).then_some(url)
}

fn folder_basename(cwd: &str) -> &str {
    cwd.split(['/', '\\'])
        .rfind(|s| !s.is_empty())
        .unwrap_or(cwd)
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
    pub checked_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub decision: Option<Box<QuotaPacedDecision>>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub skipped_issues: Vec<ScheduleSkippedIssue>,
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub selected_bucket: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub computed_max_duration_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub decision_summary: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub decision: Option<Box<QuotaPacedDecision>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub issue_number: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub issue_title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub item_kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wrap_up_sent_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timed_out: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub orch_outcome: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub orch_items: Option<Vec<OrchRunItem>>,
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
    pub quota_status: Option<ScheduleQuotaStatus>,
    #[serde(default)]
    pub run_count: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pending_external_approval: Option<Box<PendingExternalApproval>>,
}

impl ScheduleJob {
    /// Status shown on the page: a pending approval explains the wait better than quota does.
    pub fn status_label(&self) -> &'static str {
        if self.pending_external_approval.is_some()
            && matches!(
                self.status,
                ScheduleJobStatus::Scheduled | ScheduleJobStatus::WaitingQuota
            )
        {
            "Needs approval"
        } else {
            self.status.label()
        }
    }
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
    RunUpdated { run: Box<ScheduleRun> },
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

/// `week 14% · resets 2d 11h · pace 0.40x`; unknown parts are omitted.
pub fn format_candidate_weekly(c: &QuotaPacedBucketDecision, now: DateTime<Utc>) -> Option<String> {
    let mut parts = Vec::new();
    if let Some(weekly) = c.weekly_remaining {
        parts.push(format!("week {}%", weekly.round()));
    }
    let left_min = c
        .weekly_resets_at
        .as_deref()
        .and_then(|iso| DateTime::parse_from_rfc3339(iso).ok())
        .map(|dt| dt.with_timezone(&Utc).signed_duration_since(now))
        .filter(|left| left.num_milliseconds() > 0)
        .map(|left| left.num_minutes());
    if let Some(total) = left_min {
        let (days, hours, minutes) = (total / 1440, (total % 1440) / 60, total % 60);
        parts.push(if days > 0 {
            format!("resets {days}d {hours}h")
        } else if hours > 0 {
            format!("resets {hours}h {minutes}m")
        } else {
            format!("resets {minutes}m")
        });
    }
    if let Some(pace) = c.weekly_pace_ratio {
        parts.push(format!("pace {pace:.2}x"));
    }
    (!parts.is_empty()).then(|| parts.join(" · "))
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
    format_relative_dt(dt.with_timezone(&Utc), now)
}

pub fn format_relative_epoch_ms(epoch_ms: i64, now: DateTime<Utc>) -> String {
    let Some(dt) = DateTime::from_timestamp_millis(epoch_ms) else {
        return String::new();
    };
    format_relative_dt(dt, now)
}

fn format_relative_dt(dt: DateTime<Utc>, now: DateTime<Utc>) -> String {
    let diff_ms = dt.signed_duration_since(now).num_milliseconds();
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

pub fn is_agy_bucket(bucket: &str) -> bool {
    bucket.starts_with("agy:")
}

pub fn default_day_night_windows() -> Vec<QuotaPacedTimeWindow> {
    vec![
        QuotaPacedTimeWindow {
            name: Some("Interactive".to_string()),
            days: None,
            start_time: "09:00".to_string(),
            end_time: "20:00".to_string(),
            min_five_hour_pct: 35.0,
            min_weekly_pct: None,
            allow_run: Some(true),
            allow_expiring_surplus: Some(false),
            expiring_threshold_ms: None,
            max_duration_ms: None,
        },
        QuotaPacedTimeWindow {
            name: Some("Off-peak".to_string()),
            days: None,
            start_time: "20:00".to_string(),
            end_time: "09:00".to_string(),
            min_five_hour_pct: 10.0,
            min_weekly_pct: None,
            allow_run: Some(true),
            allow_expiring_surplus: Some(true),
            expiring_threshold_ms: None,
            max_duration_ms: None,
        },
    ]
}

pub fn is_issue_worker_enabled(action: &ScheduleAction) -> bool {
    matches!(
        action,
        ScheduleAction::NewSession {
            issue_worker: Some(iw),
            ..
        } if iw.enabled.unwrap_or(true)
    )
}

/// Rewrites daemon-internal failure strings (including ones persisted by older daemons)
/// into plain language. Unknown messages pass through unchanged.
pub fn humanize_last_error(raw: &str) -> String {
    match raw.trim() {
        "Session stopped before completing turn" | "The session ended before the run finished" => {
            "The session ended before the run finished.".to_string()
        }
        "Session turn interrupted" => {
            "The session was interrupted before the run finished.".to_string()
        }
        "Session removed while running" => {
            "The session was removed while the run was in progress.".to_string()
        }
        other => other.to_string(),
    }
}

/// Drops the `HTTP <code>: ` prefix the client puts before the daemon's own message.
fn friendly_api_error(raw: &str) -> String {
    let Some((code, message)) = raw
        .strip_prefix("HTTP ")
        .and_then(|rest| rest.split_once(':'))
        .filter(|(code, _)| code.parse::<u16>().is_ok())
    else {
        return raw.to_string();
    };
    match message.trim() {
        "" => format!("The daemon rejected the request (status {code})."),
        message => message.to_string(),
    }
}

pub fn format_wakeup_reason(reason: &str) -> &str {
    match reason {
        "quota_reset" => "quota reset",
        "window_transition" => "window transition",
        "poll_fallback" => "scheduled check",
        "concurrency_wait" => "concurrency limit",
        other => other,
    }
}

pub fn format_pct_compact(v: f64) -> String {
    if v.fract() == 0.0 {
        format!("{}", v as i64)
    } else {
        format!("{v:.1}")
    }
}

pub fn format_ms_as_minutes_compact(ms: u64) -> String {
    let mins = ms as f64 / 60_000.0;
    if (mins.fract()).abs() < 1e-6 {
        format!("{}", mins.round() as u64)
    } else {
        format!("{mins:.1}")
            .trim_end_matches('0')
            .trim_end_matches('.')
            .to_string()
    }
}

fn format_number_compact(v: f64) -> String {
    if v.fract() == 0.0 {
        format!("{}", v as i64)
    } else {
        v.to_string()
    }
}

fn parse_csv_strings(raw: &str) -> Option<Vec<String>> {
    let items: Vec<String> = raw
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .collect();
    (!items.is_empty()).then_some(items)
}

fn parse_csv_numbers(raw: &str) -> Result<Option<Vec<u64>>, String> {
    let mut nums = Vec::new();
    for part in raw.split(',').map(str::trim).filter(|s| !s.is_empty()) {
        let n: u64 = part
            .parse()
            .map_err(|_| format!("Invalid excluded issue number \"{part}\"."))?;
        if n == 0 {
            return Err("Excluded issue numbers must be positive integers.".to_string());
        }
        nums.push(n);
    }
    Ok((!nums.is_empty()).then_some(nums))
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
        ScheduleTrigger::QuotaPaced { buckets, .. } if buckets.is_empty() => {
            "Quota paced".to_string()
        }
        ScheduleTrigger::QuotaPaced { buckets, .. } => {
            let enabled = buckets.iter().filter(|b| b.enabled.unwrap_or(true)).count();
            let noun = if enabled == 1 { "bucket" } else { "buckets" };
            format!("Quota paced · {enabled} {noun}")
        }
    }
}

pub fn format_schedule_subtitle(job: &ScheduleJob, now: DateTime<Utc>) -> String {
    if job.status == ScheduleJobStatus::Running {
        return "Running now".to_string();
    }
    if let ScheduleTrigger::QuotaPaced { buckets, .. } = &job.trigger {
        let enabled = buckets.iter().filter(|b| b.enabled.unwrap_or(true)).count();
        let noun = if enabled == 1 { "bucket" } else { "buckets" };
        let mut parts = Vec::new();
        // Orch schedules carry no buckets.
        if !buckets.is_empty() {
            parts.push(format!("{enabled} {noun}"));
        }
        if is_issue_worker_enabled(&job.action) {
            parts.push("Issue worker".to_string());
        }
        if let Some(qs) = &job.quota_status {
            let reason = qs
                .reason
                .as_deref()
                .filter(|s| !s.trim().is_empty())
                .or_else(|| {
                    qs.decision
                        .as_ref()
                        .map(|d| d.reason.as_str())
                        .filter(|s| !s.trim().is_empty())
                })
                .or_else(|| qs.note.as_deref().filter(|s| !s.trim().is_empty()));
            if let Some(r) = reason {
                parts.push(r.trim().to_string());
            }
            let wakeup = qs
                .decision
                .as_ref()
                .and_then(|d| d.next_wakeup_at.as_deref())
                .or(qs.next_check_at.as_deref())
                .or(job.next_run_at.as_deref());
            if let Some(next) = wakeup {
                let rel = format_relative_time_from_now(next, now);
                if !rel.is_empty() {
                    let formatted = match format_clock_time(next) {
                        Some(clock) => format!("next {rel} ({clock})"),
                        None => format!("next {rel}"),
                    };
                    parts.push(formatted);
                }
            }
        } else if let Some(next) = &job.next_run_at {
            let rel = format_relative_time_from_now(next, now);
            if !rel.is_empty() {
                parts.push(format!("next {rel}"));
            }
        }
        return parts.join(" · ");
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
            if issue_worker
                .as_ref()
                .is_some_and(|iw| iw.enabled.unwrap_or(true))
            {
                format!("Issue worker in {folder}")
            } else {
                format!("New {} in {folder}", agent.label())
            }
        }
        ScheduleAction::FollowUp { session_id, .. } => {
            let short: String = session_id.chars().take(12).collect();
            format!("Follow-up · {short}")
        }
        ScheduleAction::Shell { command, .. } => {
            let short: String = command.trim().chars().take(48).collect();
            format!("Shell · {short}")
        }
        ScheduleAction::Orch { cwd, max_issues } => format!(
            "Orch · {} (max {})",
            folder_basename(cwd),
            max_issues.unwrap_or(1)
        ),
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
    All,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DetailTab {
    Status,
    Settings,
    History,
}

/// Navigation away from a form with unsaved edits, held until the user confirms it.
#[derive(Debug, Clone)]
pub enum ScheduleLeave {
    /// Back to the chat.
    Close,
    /// Back to the job list.
    List,
    New,
    Job(String, DetailTab),
    Home,
    Settings,
    Terminal,
    Conversation(Box<ConversationSummary>),
    NewSession {
        agent: AgentType,
        cwd: String,
        permission_mode: Option<ClaudePermissionMode>,
    },
    Session {
        session_id: String,
        agent: AgentType,
        cwd: String,
        title: String,
        model: Option<String>,
        effort: Option<EffortLevel>,
        billing_mode: Option<NativeBillingMode>,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TriggerKind {
    QuotaReady,
    QuotaPaced,
    At,
    Interval,
    Cron,
}

impl TriggerKind {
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
    Orch,
}

impl ActionKind {
    #[cfg(test)]
    pub const ALL: [Self; 4] = [Self::NewSession, Self::FollowUp, Self::Shell, Self::Orch];
    /// Actions selectable with the quota paced trigger.
    pub const PACED: [Self; 2] = [Self::NewSession, Self::Orch];

    #[cfg(test)]
    pub fn label(self) -> &'static str {
        match self {
            Self::NewSession => "New session",
            Self::FollowUp => "Follow-up",
            Self::Shell => "Shell",
            Self::Orch => "Orch",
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

/// What a scheduled job does, as offered by the form. A view of `action_kind` plus the
/// issue worker switch.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WorkChoice {
    Issues,
    Prompt,
    FollowUp,
    Shell,
    Orch,
}

impl WorkChoice {
    pub const ALL: [Self; 5] = [
        Self::Issues,
        Self::Prompt,
        Self::FollowUp,
        Self::Shell,
        Self::Orch,
    ];

    pub fn label(self) -> &'static str {
        match self {
            Self::Issues => "Issues and PRs",
            Self::Prompt => "Prompt",
            Self::FollowUp => "Follow-up",
            Self::Shell => "Shell",
            Self::Orch => "Orch",
        }
    }
}

/// How long the folder must stay unchanged before its repositories are looked up.
pub const REPO_LOOKUP_DEBOUNCE_SECS: f64 = 0.4;

#[derive(Debug, Clone, Default, PartialEq)]
pub enum RepoStatus {
    /// No folder to look up.
    #[default]
    Idle,
    /// Waiting for the folder to stop changing, since the given UI time.
    Debouncing(f64),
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
    /// Replies to a request of an older generation are stale.
    pub generation: u64,
}

impl RepoLookup {
    pub fn reset(&mut self) {
        self.cwd.clear();
        self.status = RepoStatus::Idle;
        self.generation = self.generation.wrapping_add(1);
    }

    /// Follows the folder of the form; true when a request has to be sent now.
    pub fn poll(&mut self, cwd: &str, now: f64) -> bool {
        let cwd = cwd.trim();
        if cwd != self.cwd {
            self.reset();
            self.cwd = cwd.to_string();
            if !cwd.is_empty() {
                self.status = RepoStatus::Debouncing(now);
            }
        }
        match self.status {
            RepoStatus::Debouncing(since) if now - since >= REPO_LOOKUP_DEBOUNCE_SECS => {
                self.status = RepoStatus::Loading;
                true
            }
            _ => false,
        }
    }

    pub fn apply(&mut self, generation: u64, result: Result<Option<Vec<String>>, String>) {
        if generation != self.generation {
            return;
        }
        self.status = match result {
            Ok(Some(repos)) => RepoStatus::Known(repos),
            Ok(None) => RepoStatus::Unsupported,
            Err(_) => RepoStatus::Failed,
        };
    }
}

/// Modal navigation state, reset whenever a form or a detail is opened.
#[derive(Debug, Clone, Default)]
pub struct ScheduleNav {
    pub advanced_open: bool,
    pub windows_open: bool,
    pub filters_open: bool,
    pub why_open: bool,
    /// Row id of the time window being edited.
    pub open_window: Option<u64>,
    /// Job whose actions menu was opened last.
    pub menu: Option<String>,
    /// Form error that already moved the form to its field.
    pub routed_error: Option<String>,
    /// The field of the routed error still has to be scrolled into view.
    pub scroll_to_error: bool,
    /// Error whose field the last frame did not draw, shown in the footer instead.
    pub unshown_error: Option<String>,
    /// Last trigger that was not quota paced, restored by actions pacing cannot run.
    pub unpaced_trigger: Option<TriggerKind>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct QuotaPacedBucketRow {
    pub bucket: String,
    pub enabled: bool,
    pub priority: String,
    pub model: String,
    pub effort: Option<String>,
    pub max_concurrent: String,
}

impl QuotaPacedBucketRow {
    pub fn default_for(bucket: &str) -> Self {
        Self {
            bucket: bucket.to_string(),
            enabled: true,
            priority: "1".to_string(),
            model: String::new(),
            effort: None,
            max_concurrent: "1".to_string(),
        }
    }

    fn from_config(cfg: &QuotaPacedBucketConfig) -> Self {
        Self {
            bucket: cfg.bucket.clone(),
            enabled: cfg.enabled.unwrap_or(true),
            priority: cfg
                .priority
                .map(format_number_compact)
                .unwrap_or_else(|| "1".to_string()),
            model: cfg.model.clone().unwrap_or_default(),
            effort: cfg.effort.clone(),
            max_concurrent: cfg
                .max_concurrent
                .map(|v| v.to_string())
                .unwrap_or_else(|| "1".to_string()),
        }
    }

    fn normalized(&self) -> Self {
        Self {
            bucket: self.bucket.trim().to_string(),
            enabled: self.enabled,
            priority: self.priority.trim().to_string(),
            model: self.model.trim().to_string(),
            effort: self
                .effort
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string),
            max_concurrent: self.max_concurrent.trim().to_string(),
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct QuotaPacedWindowRow {
    pub id: u64,
    pub name: String,
    pub start_time: String,
    pub end_time: String,
    pub min_five_hour_pct: String,
    pub allow_run: bool,
    pub allow_expiring_surplus: bool,
    // Preserved optional daemon fields so edits don't silently drop them.
    pub days: Option<Vec<u8>>,
    pub min_weekly_pct: Option<f64>,
    pub expiring_threshold_ms: Option<u64>,
    pub max_duration_ms: Option<u64>,
}

impl QuotaPacedWindowRow {
    pub fn new_blank() -> Self {
        Self {
            id: next_window_row_id(),
            name: String::new(),
            start_time: "09:00".to_string(),
            end_time: "18:00".to_string(),
            min_five_hour_pct: "20".to_string(),
            allow_run: true,
            allow_expiring_surplus: true,
            days: None,
            min_weekly_pct: None,
            expiring_threshold_ms: None,
            max_duration_ms: None,
        }
    }

    pub fn from_window(w: &QuotaPacedTimeWindow) -> Self {
        Self {
            id: next_window_row_id(),
            name: w.name.clone().unwrap_or_default(),
            start_time: w.start_time.clone(),
            end_time: w.end_time.clone(),
            min_five_hour_pct: format_number_compact(w.min_five_hour_pct),
            allow_run: w.allow_run.unwrap_or(true),
            allow_expiring_surplus: w.allow_expiring_surplus.unwrap_or(true),
            days: w.days.clone(),
            min_weekly_pct: w.min_weekly_pct,
            expiring_threshold_ms: w.expiring_threshold_ms,
            max_duration_ms: w.max_duration_ms,
        }
    }

    fn normalized(&self) -> Self {
        Self {
            // Exclude UI-only identity from snapshot equality checks.
            id: 0,
            name: self.name.trim().to_string(),
            start_time: self.start_time.trim().to_string(),
            end_time: self.end_time.trim().to_string(),
            min_five_hour_pct: self.min_five_hour_pct.trim().to_string(),
            allow_run: self.allow_run,
            allow_expiring_surplus: self.allow_expiring_surplus,
            days: self.days.clone(),
            min_weekly_pct: self.min_weekly_pct,
            expiring_threshold_ms: self.expiring_threshold_ms,
            max_duration_ms: self.max_duration_ms,
        }
    }
}

pub fn default_day_night_window_rows() -> Vec<QuotaPacedWindowRow> {
    default_day_night_windows()
        .iter()
        .map(QuotaPacedWindowRow::from_window)
        .collect()
}

#[derive(Debug, Clone, PartialEq)]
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
    paced_buckets: Vec<QuotaPacedBucketRow>,
    paced_timezone: String,
    paced_windows: Vec<QuotaPacedWindowRow>,
    paced_min_duration_min: String,
    paced_max_duration_min: String,
    paced_grace_period_min: String,
    paced_max_concurrent_global: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct IssueWorkerSnapshot {
    enabled: bool,
    repo: String,
    order: String,
    skip_with_open_pr: bool,
    include_labels: String,
    exclude_labels: String,
    exclude_keywords: String,
    exclude_numbers: String,
    assignee: Option<String>,
    milestone: Option<String>,
    prompt_template: Option<String>,
    no_issue_retry_ms: Option<u64>,
    /// Issues, Dependabot, own, others, auto-merge.
    sources: [bool; 5],
    was_present_disabled: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ActionSnapshot {
    kind: ActionKind,
    cwd: String,
    agent: AgentType,
    prompt: String,
    model: String,
    effort: Option<EffortLevel>,
    permission_mode: ClaudePermissionMode,
    safe_mode: bool,
    worktree: bool,
    browser_tools: bool,
    require_approval_for_external_github: bool,
    disable_skills: bool,
    billing_mode: Option<NativeBillingMode>,
    issue_worker: Option<IssueWorkerSnapshot>,
    session_id: String,
    shell_command: String,
    shell_timeout_ms: String,
    max_issues: String,
}

#[derive(Debug, Clone, PartialEq)]
struct FormSnapshot {
    name: String,
    missed_policy: ScheduleMissedPolicy,
    trigger: TriggerSnapshot,
    action: ActionSnapshot,
}

#[derive(Debug, Clone, PartialEq)]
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
    pub paced_buckets: Vec<QuotaPacedBucketRow>,
    pub paced_timezone: String,
    pub paced_windows: Vec<QuotaPacedWindowRow>,
    pub paced_min_duration_min: String,
    pub paced_max_duration_min: String,
    pub paced_grace_period_min: String,
    pub paced_max_concurrent_global: String,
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
    pub require_approval_for_external_github: bool,
    pub disable_skills: bool,
    pub billing_mode: Option<NativeBillingMode>,
    // Action: new_session -> issue_worker (quota_paced)
    pub issue_worker_enabled: bool,
    pub issue_worker_repo: String,
    pub issue_worker_order: String,
    pub issue_worker_skip_with_open_pr: bool,
    pub issue_worker_include_labels: String,
    pub issue_worker_exclude_labels: String,
    pub issue_worker_exclude_keywords: String,
    pub issue_worker_exclude_numbers: String,
    pub issue_worker_assignee: Option<String>,
    pub issue_worker_milestone: Option<String>,
    pub issue_worker_prompt_template: Option<String>,
    pub issue_worker_no_issue_retry_ms: Option<u64>,
    pub issue_worker_issues: bool,
    pub issue_worker_pr_dependabot: bool,
    pub issue_worker_pr_own: bool,
    pub issue_worker_pr_others: bool,
    pub issue_worker_pr_auto_merge: bool,
    issue_worker_was_present_disabled: bool,
    /// The loaded config: keeps unknown keys and which optional keys were set.
    issue_worker_base: ScheduleIssueWorkerConfig,
    // Action: follow_up
    pub session_id: String,
    // Action: shell
    pub shell_command: String,
    pub shell_timeout_ms: String,
    // Action: orch
    pub max_issues: String,
    // Original values captured by `from_job` so PATCH only sends modified fields.
    original: Option<FormSnapshot>,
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
            paced_buckets: DEFAULT_PACED_BUCKETS
                .iter()
                .map(|b| QuotaPacedBucketRow::default_for(b))
                .collect(),
            paced_timezone: String::new(),
            paced_windows: default_day_night_window_rows(),
            paced_min_duration_min: DEFAULT_PACED_MIN_DURATION_MIN.to_string(),
            paced_max_duration_min: DEFAULT_PACED_MAX_DURATION_MIN.to_string(),
            paced_grace_period_min: DEFAULT_PACED_GRACE_PERIOD_MIN.to_string(),
            paced_max_concurrent_global: DEFAULT_PACED_MAX_CONCURRENT_GLOBAL.to_string(),
            cwd,
            agent,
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
            issue_worker_enabled: false,
            issue_worker_repo: String::new(),
            issue_worker_order: "oldest".to_string(),
            issue_worker_skip_with_open_pr: true,
            issue_worker_include_labels: String::new(),
            issue_worker_exclude_labels: String::new(),
            issue_worker_exclude_keywords: String::new(),
            issue_worker_exclude_numbers: String::new(),
            issue_worker_assignee: None,
            issue_worker_milestone: None,
            issue_worker_prompt_template: None,
            issue_worker_no_issue_retry_ms: None,
            issue_worker_issues: true,
            issue_worker_pr_dependabot: false,
            issue_worker_pr_own: false,
            issue_worker_pr_others: false,
            issue_worker_pr_auto_merge: false,
            issue_worker_was_present_disabled: false,
            issue_worker_base: ScheduleIssueWorkerConfig::default(),
            session_id: String::new(),
            shell_command: String::new(),
            shell_timeout_ms: String::new(),
            max_issues: "1".to_string(),
            original: None,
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
                    .map(format_number_compact)
                    .unwrap_or_default();
                form.require_weekly_available = require_weekly_available.unwrap_or(true);
                form.wait_for_reset = wait_for_reset.unwrap_or(false);
            }
            ScheduleTrigger::QuotaPaced {
                buckets,
                timezone,
                windows,
                min_duration_ms,
                max_duration_ms,
                grace_period_ms,
                max_concurrent_global,
            } => {
                form.trigger_kind = TriggerKind::QuotaPaced;
                let mut rows: Vec<QuotaPacedBucketRow> = buckets
                    .iter()
                    .map(QuotaPacedBucketRow::from_config)
                    .collect();
                for default_b in DEFAULT_PACED_BUCKETS {
                    if !rows.iter().any(|r| r.bucket == default_b) {
                        let mut row = QuotaPacedBucketRow::default_for(default_b);
                        row.enabled = false;
                        rows.push(row);
                    }
                }
                form.paced_buckets = rows;
                form.paced_timezone = timezone.clone().unwrap_or_default();
                form.paced_windows = windows
                    .as_deref()
                    .map(|ws| ws.iter().map(QuotaPacedWindowRow::from_window).collect())
                    .unwrap_or_default();
                form.paced_min_duration_min = min_duration_ms
                    .map(format_ms_as_minutes_compact)
                    .unwrap_or_default();
                form.paced_max_duration_min = max_duration_ms
                    .map(format_ms_as_minutes_compact)
                    .unwrap_or_default();
                form.paced_grace_period_min = grace_period_ms
                    .map(format_ms_as_minutes_compact)
                    .unwrap_or_default();
                form.paced_max_concurrent_global = max_concurrent_global
                    .map(|v| v.to_string())
                    .unwrap_or_default();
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
                require_approval_for_external_github,
                disable_skills,
                billing_mode,
                issue_worker,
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
                form.require_approval_for_external_github =
                    require_approval_for_external_github.unwrap_or(false);
                form.disable_skills = disable_skills.unwrap_or(false);
                form.billing_mode = *billing_mode;
                if let Some(iw) = issue_worker {
                    let enabled = iw.enabled.unwrap_or(true);
                    form.issue_worker_enabled = enabled;
                    form.issue_worker_was_present_disabled = !enabled;
                    form.issue_worker_repo = iw.repo.clone().unwrap_or_default();
                    form.issue_worker_order =
                        iw.order.clone().unwrap_or_else(|| "oldest".to_string());
                    form.issue_worker_skip_with_open_pr = iw.skip_with_open_pr.unwrap_or(true);
                    form.issue_worker_include_labels = iw
                        .include_labels
                        .as_deref()
                        .map(|xs| xs.join(", "))
                        .unwrap_or_default();
                    form.issue_worker_exclude_labels = iw
                        .exclude_labels
                        .as_deref()
                        .map(|xs| xs.join(", "))
                        .unwrap_or_default();
                    form.issue_worker_exclude_keywords = iw
                        .exclude_keywords
                        .as_deref()
                        .map(|xs| xs.join(", "))
                        .unwrap_or_default();
                    form.issue_worker_exclude_numbers = iw
                        .exclude_numbers
                        .as_deref()
                        .map(|ns| ns.iter().map(u64::to_string).collect::<Vec<_>>().join(", "))
                        .unwrap_or_default();
                    form.issue_worker_assignee = iw.assignee.clone();
                    form.issue_worker_milestone = iw.milestone.clone();
                    form.issue_worker_prompt_template = iw.prompt_template.clone();
                    form.issue_worker_no_issue_retry_ms = iw.no_issue_retry_ms;
                    form.issue_worker_issues = iw.issues.unwrap_or(true);
                    let prs = iw.pull_requests.clone().unwrap_or_default();
                    form.issue_worker_pr_dependabot = prs.dependabot.unwrap_or(false);
                    form.issue_worker_pr_own = prs.own.unwrap_or(false);
                    form.issue_worker_pr_others = prs.others.unwrap_or(false);
                    form.issue_worker_pr_auto_merge = prs.auto_merge.unwrap_or(false);
                    form.issue_worker_base = (**iw).clone();
                }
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
            }
            ScheduleAction::Orch { cwd, max_issues } => {
                form.action_kind = ActionKind::Orch;
                form.cwd = cwd.clone();
                form.max_issues = max_issues.unwrap_or(1).to_string();
            }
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
        let mut snap = TriggerSnapshot {
            kind: self.trigger_kind,
            at_input: String::new(),
            interval_value: String::new(),
            interval_unit: IntervalUnit::Minutes,
            cron_expression: String::new(),
            cron_timezone: String::new(),
            quota_bucket: String::new(),
            min_five_hour_pct: String::new(),
            require_weekly_available: false,
            wait_for_reset: false,
            paced_buckets: Vec::new(),
            paced_timezone: String::new(),
            paced_windows: Vec::new(),
            paced_min_duration_min: String::new(),
            paced_max_duration_min: String::new(),
            paced_grace_period_min: String::new(),
            paced_max_concurrent_global: String::new(),
        };
        match self.trigger_kind {
            TriggerKind::At => {
                snap.at_input = self.at_input.trim().to_string();
            }
            TriggerKind::Interval => {
                snap.interval_value = self.interval_value.trim().to_string();
                snap.interval_unit = self.interval_unit;
            }
            TriggerKind::Cron => {
                snap.cron_expression = self.cron_expression.trim().to_string();
                snap.cron_timezone = self.cron_timezone.trim().to_string();
            }
            TriggerKind::QuotaReady => {
                snap.quota_bucket = self.quota_bucket.trim().to_string();
                snap.min_five_hour_pct = self.min_five_hour_pct.trim().to_string();
                snap.require_weekly_available = self.require_weekly_available;
                snap.wait_for_reset = self.wait_for_reset;
            }
            TriggerKind::QuotaPaced => {
                snap.paced_buckets = self
                    .paced_buckets
                    .iter()
                    .map(QuotaPacedBucketRow::normalized)
                    .collect();
                snap.paced_timezone = self.paced_timezone.trim().to_string();
                snap.paced_windows = self
                    .paced_windows
                    .iter()
                    .map(QuotaPacedWindowRow::normalized)
                    .collect();
                snap.paced_min_duration_min = self.paced_min_duration_min.trim().to_string();
                snap.paced_max_duration_min = self.paced_max_duration_min.trim().to_string();
                snap.paced_grace_period_min = self.paced_grace_period_min.trim().to_string();
                snap.paced_max_concurrent_global =
                    self.paced_max_concurrent_global.trim().to_string();
            }
        }
        snap
    }

    fn issue_worker_snapshot(&self) -> Option<IssueWorkerSnapshot> {
        if self.trigger_kind != TriggerKind::QuotaPaced
            || self.action_kind != ActionKind::NewSession
        {
            return None;
        }
        if !self.issue_worker_enabled && !self.issue_worker_was_present_disabled {
            return None;
        }
        Some(IssueWorkerSnapshot {
            enabled: self.issue_worker_enabled,
            repo: self.issue_worker_repo.trim().to_string(),
            order: if self.issue_worker_order == "newest" {
                "newest".to_string()
            } else {
                "oldest".to_string()
            },
            skip_with_open_pr: self.issue_worker_skip_with_open_pr,
            include_labels: self.issue_worker_include_labels.trim().to_string(),
            exclude_labels: self.issue_worker_exclude_labels.trim().to_string(),
            exclude_keywords: self.issue_worker_exclude_keywords.trim().to_string(),
            exclude_numbers: self.issue_worker_exclude_numbers.trim().to_string(),
            assignee: self.issue_worker_assignee.clone(),
            milestone: self.issue_worker_milestone.clone(),
            prompt_template: self.issue_worker_prompt_template.clone(),
            no_issue_retry_ms: self.issue_worker_no_issue_retry_ms,
            sources: [
                self.issue_worker_issues,
                self.issue_worker_pr_dependabot,
                self.issue_worker_pr_own,
                self.issue_worker_pr_others,
                self.issue_worker_pr_auto_merge
                    && (self.issue_worker_pr_dependabot || self.issue_worker_pr_own),
            ],
            was_present_disabled: self.issue_worker_was_present_disabled,
        })
    }

    fn action_snapshot(&self) -> ActionSnapshot {
        match self.action_kind {
            ActionKind::NewSession => ActionSnapshot {
                kind: ActionKind::NewSession,
                cwd: self.cwd.trim().to_string(),
                agent: self.agent,
                prompt: self.prompt.trim().to_string(),
                model: self.model.trim().to_string(),
                effort: if agent_supports_effort(self.agent) {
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
                billing_mode: if self.agent == AgentType::Native {
                    self.billing_mode
                } else {
                    None
                },
                issue_worker: self.issue_worker_snapshot(),
                session_id: String::new(),
                shell_command: String::new(),
                shell_timeout_ms: String::new(),
                max_issues: String::new(),
            },
            ActionKind::FollowUp => ActionSnapshot {
                kind: ActionKind::FollowUp,
                cwd: String::new(),
                agent: AgentType::Agy,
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
                issue_worker: None,
                session_id: self.session_id.trim().to_string(),
                shell_command: String::new(),
                shell_timeout_ms: String::new(),
                max_issues: String::new(),
            },
            ActionKind::Shell => ActionSnapshot {
                kind: ActionKind::Shell,
                cwd: self.cwd.trim().to_string(),
                agent: AgentType::Agy,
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
                issue_worker: None,
                session_id: String::new(),
                shell_command: self.shell_command.trim().to_string(),
                shell_timeout_ms: self.shell_timeout_ms.trim().to_string(),
                max_issues: String::new(),
            },
            ActionKind::Orch => ActionSnapshot {
                kind: ActionKind::Orch,
                cwd: self.cwd.trim().to_string(),
                agent: AgentType::Agy,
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
                issue_worker: None,
                session_id: String::new(),
                shell_command: String::new(),
                shell_timeout_ms: String::new(),
                max_issues: self.max_issues.trim().to_string(),
            },
        }
    }

    pub fn set_agent(&mut self, agent: AgentType) {
        if self.agent != agent {
            self.agent = agent;
            self.model.clear();
            self.effort = None;
            if agent != AgentType::Native {
                self.billing_mode = None;
            }
        }
    }

    pub fn set_trigger_kind(&mut self, kind: TriggerKind) {
        let entering_paced =
            self.trigger_kind != TriggerKind::QuotaPaced && kind == TriggerKind::QuotaPaced;
        self.trigger_kind = kind;
        if !self.missed_policy_touched {
            self.missed_policy = kind.default_missed_policy();
        }
        if kind == TriggerKind::QuotaPaced {
            if !ActionKind::PACED.contains(&self.action_kind) {
                self.action_kind = ActionKind::NewSession;
            }
            if entering_paced && self.original.is_none() {
                self.worktree = true;
            }
        }
    }

    pub fn work(&self) -> WorkChoice {
        match self.action_kind {
            ActionKind::NewSession
                if self.trigger_kind == TriggerKind::QuotaPaced && self.issue_worker_enabled =>
            {
                WorkChoice::Issues
            }
            ActionKind::NewSession => WorkChoice::Prompt,
            ActionKind::FollowUp => WorkChoice::FollowUp,
            ActionKind::Shell => WorkChoice::Shell,
            ActionKind::Orch => WorkChoice::Orch,
        }
    }

    /// Switches the kind of work without dropping anything typed for the others.
    /// `unpaced` replaces the quota paced trigger for actions it cannot run.
    pub fn set_work(&mut self, work: WorkChoice, unpaced: TriggerKind) {
        self.action_kind = match work {
            WorkChoice::Issues | WorkChoice::Prompt => ActionKind::NewSession,
            WorkChoice::FollowUp => ActionKind::FollowUp,
            WorkChoice::Shell => ActionKind::Shell,
            WorkChoice::Orch => ActionKind::Orch,
        };
        self.issue_worker_enabled = work == WorkChoice::Issues;
        if work == WorkChoice::Issues {
            self.set_trigger_kind(TriggerKind::QuotaPaced);
        } else if self.trigger_kind == TriggerKind::QuotaPaced
            && !ActionKind::PACED.contains(&self.action_kind)
        {
            self.set_trigger_kind(unpaced);
        }
    }

    /// Why the saved issue worker repo cannot be used in the folder, when that is known.
    pub fn repo_mismatch(&self, lookup: &RepoLookup) -> Option<String> {
        let repo = self.issue_worker_repo.trim();
        if self.work() != WorkChoice::Issues || repo.is_empty() || lookup.cwd != self.cwd.trim() {
            return None;
        }
        let RepoStatus::Known(repos) = &lookup.status else {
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

    pub fn apply_day_night_preset(&mut self) {
        self.paced_windows = default_day_night_window_rows();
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
        // Orch is the only paced action without buckets: resend the trigger when
        // switching to or from it so the daemon never keeps a stale bucket list.
        let paced_orch_switched = self.trigger_kind == TriggerKind::QuotaPaced
            && (self.action_kind == ActionKind::Orch) != (orig.action.kind == ActionKind::Orch);
        let trigger_field = if self.trigger_snapshot() != orig.trigger || paced_orch_switched {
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
                let every_ms = mins.saturating_mul(60_000);
                if every_ms > MAX_INTERVAL_MS {
                    return Err("Interval must not exceed 365 days.".to_string());
                }
                Ok(ScheduleTrigger::Interval { every_ms })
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
            TriggerKind::QuotaPaced => {
                // Orch uses the worker configured in the repo, so it sends no buckets.
                let rows: &[QuotaPacedBucketRow] = if self.action_kind == ActionKind::Orch {
                    &[]
                } else {
                    if self.paced_buckets.is_empty() {
                        return Err("Configure at least one quota bucket.".to_string());
                    }
                    if !self.paced_buckets.iter().any(|b| b.enabled) {
                        return Err("Enable at least one quota bucket.".to_string());
                    }
                    &self.paced_buckets
                };
                let mut buckets = Vec::with_capacity(rows.len());
                for row in rows {
                    let bucket = row.bucket.trim();
                    if bucket.is_empty() {
                        return Err("Bucket ID cannot be empty.".to_string());
                    }
                    let prio_raw = row.priority.trim();
                    let priority = if prio_raw.is_empty() {
                        None
                    } else {
                        let p: f64 = prio_raw.parse().map_err(|_| {
                            format!("Priority for {bucket} must be a number in (0, 100].")
                        })?;
                        if !p.is_finite() || p <= 0.0 || p > 100.0 {
                            return Err(format!(
                                "Priority for {bucket} must be between 0 (exclusive) and 100."
                            ));
                        }
                        Some(p)
                    };
                    let mc_raw = row.max_concurrent.trim();
                    let max_concurrent = if mc_raw.is_empty() {
                        None
                    } else {
                        let mc: u32 = mc_raw.parse().map_err(|_| {
                            format!("Max concurrent for {bucket} must be a whole number.")
                        })?;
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
                        Some(mc)
                    };
                    let model = row.model.trim();
                    let effort = row
                        .effort
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string);
                    buckets.push(QuotaPacedBucketConfig {
                        bucket: bucket.to_string(),
                        enabled: Some(row.enabled),
                        model: (!model.is_empty()).then(|| model.to_string()),
                        effort,
                        priority,
                        max_concurrent,
                    });
                }

                let tz = self.paced_timezone.trim();
                let timezone = (!tz.is_empty()).then(|| tz.to_string());

                let windows = if self.paced_windows.is_empty() {
                    None
                } else {
                    let mut out = Vec::with_capacity(self.paced_windows.len());
                    for (idx, w) in self.paced_windows.iter().enumerate() {
                        let start = w.start_time.trim();
                        let end = w.end_time.trim();
                        if !is_valid_hhmm(start) {
                            return Err(format!(
                                "Window {} start time must be HH:MM (00:00–23:59).",
                                idx + 1
                            ));
                        }
                        if !is_valid_hhmm(end) {
                            return Err(format!(
                                "Window {} end time must be HH:MM (00:00–23:59).",
                                idx + 1
                            ));
                        }
                        let floor: f64 = w.min_five_hour_pct.trim().parse().map_err(|_| {
                            format!("Window {} min 5h % must be a number (0–100).", idx + 1)
                        })?;
                        if !(0.0..=100.0).contains(&floor) {
                            return Err(format!(
                                "Window {} min 5h % must be between 0 and 100.",
                                idx + 1
                            ));
                        }
                        let name = w.name.trim();
                        out.push(QuotaPacedTimeWindow {
                            name: (!name.is_empty()).then(|| name.to_string()),
                            days: w.days.clone(),
                            start_time: start.to_string(),
                            end_time: end.to_string(),
                            min_five_hour_pct: floor,
                            min_weekly_pct: w.min_weekly_pct,
                            allow_run: Some(w.allow_run),
                            allow_expiring_surplus: Some(w.allow_expiring_surplus),
                            expiring_threshold_ms: w.expiring_threshold_ms,
                            max_duration_ms: w.max_duration_ms,
                        });
                    }
                    Some(out)
                };

                let min_duration_ms = parse_optional_minutes_ms(
                    &self.paced_min_duration_min,
                    "Min duration (m)",
                    MIN_PACED_DURATION_MS,
                    MAX_PACED_DURATION_MS,
                )?;
                let max_duration_ms = parse_optional_minutes_ms(
                    &self.paced_max_duration_min,
                    "Max duration (m)",
                    MIN_PACED_DURATION_MS,
                    MAX_PACED_DURATION_MS,
                )?;
                let eff_min = min_duration_ms.unwrap_or(10 * 60_000);
                let eff_max = max_duration_ms.unwrap_or(45 * 60_000);
                if eff_min > eff_max {
                    return Err("Min duration must not exceed max duration.".to_string());
                }
                let grace_period_ms = parse_optional_minutes_ms(
                    &self.paced_grace_period_min,
                    "Grace period (m)",
                    MIN_GRACE_PERIOD_MS,
                    MAX_GRACE_PERIOD_MS,
                )?;
                let mc_global_raw = self.paced_max_concurrent_global.trim();
                let max_concurrent_global = if mc_global_raw.is_empty() {
                    None
                } else {
                    let v: u32 = mc_global_raw
                        .parse()
                        .map_err(|_| "Max concurrent global must be a whole number.".to_string())?;
                    if !(1..=MAX_CONCURRENT_LIMIT).contains(&v) {
                        return Err(format!(
                            "Max concurrent global must be between 1 and {MAX_CONCURRENT_LIMIT}."
                        ));
                    }
                    Some(v)
                };

                Ok(ScheduleTrigger::QuotaPaced {
                    buckets,
                    timezone,
                    windows,
                    min_duration_ms,
                    max_duration_ms,
                    grace_period_ms,
                    max_concurrent_global,
                })
            }
        }
    }

    fn build_issue_worker(&self) -> Result<Option<Box<ScheduleIssueWorkerConfig>>, String> {
        if self.trigger_kind != TriggerKind::QuotaPaced
            || (!self.issue_worker_enabled && !self.issue_worker_was_present_disabled)
        {
            return Ok(None);
        }
        Ok(Some(Box::new(self.issue_worker_config()?)))
    }

    fn issue_worker_config(&self) -> Result<ScheduleIssueWorkerConfig, String> {
        // An optional flag is sent if it was already set or differs from the daemon default.
        let flag = |was: Option<bool>, value: bool, default: bool| {
            (was.is_some() || value != default).then_some(value)
        };
        let mergeable = self.issue_worker_pr_dependabot || self.issue_worker_pr_own;
        let has_source = self.issue_worker_issues || mergeable || self.issue_worker_pr_others;
        if !has_source && self.issue_worker_enabled {
            return Err(
                "Issue worker needs at least one source: issues or pull requests.".to_string(),
            );
        }
        let base = self.issue_worker_base.clone();
        let was = base.pull_requests.clone().unwrap_or_default();
        let prs = SchedulePullRequestSources {
            dependabot: flag(was.dependabot, self.issue_worker_pr_dependabot, false),
            own: flag(was.own, self.issue_worker_pr_own, false),
            others: flag(was.others, self.issue_worker_pr_others, false),
            auto_merge: flag(
                was.auto_merge,
                self.issue_worker_pr_auto_merge && mergeable,
                false,
            ),
            extra: was.extra,
        };
        let repo = self.issue_worker_repo.trim();
        let order = if self.issue_worker_order == "newest" {
            "newest"
        } else {
            "oldest"
        };
        Ok(ScheduleIssueWorkerConfig {
            enabled: Some(self.issue_worker_enabled),
            repo: (!repo.is_empty()).then(|| repo.to_string()),
            include_labels: parse_csv_strings(&self.issue_worker_include_labels),
            exclude_labels: parse_csv_strings(&self.issue_worker_exclude_labels),
            exclude_keywords: parse_csv_strings(&self.issue_worker_exclude_keywords),
            // A disabled worker hides this field, so it keeps the saved value instead of failing.
            exclude_numbers: parse_csv_numbers(&self.issue_worker_exclude_numbers).or_else(
                |e| {
                    if self.issue_worker_enabled {
                        Err(e)
                    } else {
                        Ok(base.exclude_numbers.clone())
                    }
                },
            )?,
            assignee: self.issue_worker_assignee.clone(),
            milestone: self.issue_worker_milestone.clone(),
            order: Some(order.to_string()),
            skip_with_open_pr: Some(self.issue_worker_skip_with_open_pr),
            prompt_template: self.issue_worker_prompt_template.clone(),
            no_issue_retry_ms: self.issue_worker_no_issue_retry_ms,
            // A disabled worker with no source would be rejected by the daemon.
            issues: has_source
                .then(|| flag(base.issues, self.issue_worker_issues, true))
                .flatten(),
            pull_requests: (base.pull_requests.is_some() || prs != Default::default())
                .then_some(prs),
            extra: base.extra,
        })
    }

    fn build_action(&self) -> Result<ScheduleAction, String> {
        match self.action_kind {
            ActionKind::NewSession => {
                let cwd = self.cwd.trim();
                if cwd.is_empty() {
                    return Err("Working directory is required.".to_string());
                }
                let issue_worker = self.build_issue_worker()?;
                let iw_active = issue_worker
                    .as_ref()
                    .is_some_and(|iw| iw.enabled.unwrap_or(true));
                let prompt = self.prompt.trim();
                if prompt.is_empty() && !iw_active {
                    return Err("Prompt is required.".to_string());
                }
                let model = self.model.trim();
                Ok(ScheduleAction::NewSession {
                    cwd: cwd.to_string(),
                    agent: self.agent,
                    prompt: prompt.to_string(),
                    model: (!model.is_empty()).then(|| model.to_string()),
                    effort: if agent_supports_effort(self.agent) {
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
                    billing_mode: if self.agent == AgentType::Native {
                        self.billing_mode
                    } else {
                        None
                    },
                    issue_worker,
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
            ActionKind::Orch => {
                let cwd = self.cwd.trim();
                if cwd.is_empty() {
                    return Err("Repository is required.".to_string());
                }
                let max_issues = self
                    .max_issues
                    .trim()
                    .parse::<u32>()
                    .ok()
                    .filter(|v| (1..=MAX_ORCH_MAX_ISSUES).contains(v))
                    .ok_or_else(|| {
                        format!("Max issues must be between 1 and {MAX_ORCH_MAX_ISSUES}.")
                    })?;
                Ok(ScheduleAction::Orch {
                    cwd: cwd.to_string(),
                    max_issues: Some(max_issues),
                })
            }
        }
    }
}

fn is_valid_hhmm(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.len() != 5 || bytes[2] != b':' {
        return false;
    }
    let h_str = &value[0..2];
    let m_str = &value[3..5];
    if !h_str.bytes().all(|b| b.is_ascii_digit()) || !m_str.bytes().all(|b| b.is_ascii_digit()) {
        return false;
    }
    let (Ok(h), Ok(m)) = (h_str.parse::<u32>(), m_str.parse::<u32>()) else {
        return false;
    };
    h < 24 && m < 60
}

fn parse_optional_minutes_ms(
    raw: &str,
    label: &str,
    min_ms: u64,
    max_ms: u64,
) -> Result<Option<u64>, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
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
    Ok(Some(ms))
}

fn derive_default_name(action: &ScheduleAction) -> String {
    let raw = match action {
        ScheduleAction::NewSession {
            prompt,
            issue_worker,
            ..
        } => {
            if prompt.trim().is_empty()
                && issue_worker
                    .as_ref()
                    .is_some_and(|iw| iw.enabled.unwrap_or(true))
            {
                "GitHub issue worker"
            } else {
                prompt.lines().next().unwrap_or("Scheduled chat").trim()
            }
        }
        ScheduleAction::FollowUp { prompt, .. } => {
            prompt.lines().next().unwrap_or("Scheduled chat").trim()
        }
        ScheduleAction::Shell { command, .. } => {
            command.lines().next().unwrap_or("Scheduled command").trim()
        }
        ScheduleAction::Orch { cwd, .. } => {
            return format!("Orch · {}", folder_basename(cwd))
                .chars()
                .take(48)
                .collect();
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
    HeldIssuesLoaded {
        job_id: String,
        generation: u64,
        result: Result<Vec<crate::client::HeldIssue>, String>,
    },
    HeldIssueReleased {
        job_id: String,
        generation: u64,
        issue_number: u64,
        result:
            Result<crate::client::ReleaseHeldIssueResponse, crate::client::ReleaseHeldIssueFailure>,
    },
    ExternalApprovalDecided {
        job_id: String,
        result: Result<ScheduleJob, crate::client::ExternalApprovalFailure>,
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
    Toggled(Result<ScheduleJob, String>),
    RanNow {
        id: String,
        result: Result<ScheduleRun, crate::client::RunNowFailure>,
    },
    RepoPicked {
        req_id: u64,
        path: String,
    },
    ReposLoaded {
        generation: u64,
        result: Result<Option<Vec<String>>, String>,
    },
}

#[derive(Debug, Clone)]
pub struct SchedulesState {
    pub jobs: Vec<ScheduleJob>,
    pub runs_by_job: HashMap<String, Vec<ScheduleRun>>,
    pub runs_loading: HashSet<String>,
    pub runs_error: HashMap<String, String>,
    pub held_issues: Vec<crate::client::HeldIssue>,
    pub held_loading: bool,
    pub held_error: Option<String>,
    pub held_job_id: Option<String>,
    pub held_generation: u64,
    pub confirm_release_issue: Option<u64>,
    pub releasing_issue: Option<u64>,
    /// Job whose external approval decision is in flight.
    pub approval_busy: Option<String>,
    /// `(job id, message)` of the last failed approval decision.
    pub approval_error: Option<(String, String)>,
    pub sidebar_open: bool,
    /// The Schedules page replaces the chat area.
    pub page_open: bool,
    pub pending_leave: Option<ScheduleLeave>,
    /// `form` as loaded, to detect unsaved edits.
    pub form_baseline: ScheduleForm,
    /// Geometry of the page in the last frame.
    pub page_rect: egui::Rect,
    pub narrow: bool,
    /// A text field outside the page held the keyboard at the end of the last frame.
    pub outside_field: Option<egui::Id>,
    pub view: ScheduleModalView,
    pub tab: SchedulesTab,
    pub detail_tab: DetailTab,
    pub form: ScheduleForm,
    pub nav: ScheduleNav,
    pub repos: RepoLookup,
    pub form_warning: Option<String>,
    pub form_error: Option<String>,
    pub submit_req_id: u64,
    pub busy: bool,
    pub confirm_delete_id: Option<String>,
    pub notice: Option<String>,
    /// Informational (non-error) outcome of an action, e.g. "nothing eligible to run".
    pub skip_notice: Option<String>,
    pub error: Option<String>,
}

impl Default for SchedulesState {
    fn default() -> Self {
        let form = ScheduleForm::new_default(String::new(), AgentType::Agy);
        Self {
            jobs: Vec::new(),
            runs_by_job: HashMap::new(),
            runs_loading: HashSet::new(),
            runs_error: HashMap::new(),
            held_issues: Vec::new(),
            held_loading: false,
            held_error: None,
            held_job_id: None,
            held_generation: 0,
            confirm_release_issue: None,
            releasing_issue: None,
            approval_busy: None,
            approval_error: None,
            sidebar_open: true,
            page_open: false,
            pending_leave: None,
            form_baseline: form.clone(),
            page_rect: egui::Rect::NOTHING,
            narrow: false,
            outside_field: None,
            view: ScheduleModalView::Manager,
            tab: SchedulesTab::Active,
            detail_tab: DetailTab::Status,
            form,
            nav: ScheduleNav::default(),
            repos: RepoLookup::default(),
            form_warning: None,
            form_error: None,
            submit_req_id: 0,
            busy: false,
            confirm_delete_id: None,
            notice: None,
            skip_notice: None,
            error: None,
        }
    }
}

impl SchedulesState {
    /// An empty Active list would hide that there are schedules at all.
    fn skip_empty_filter(&mut self) {
        if self.tab == SchedulesTab::Active
            && !self.jobs.is_empty()
            && self.jobs_for_tab(SchedulesTab::Active).is_empty()
        {
            self.tab = SchedulesTab::All;
        }
    }

    pub fn clear_held_issues(&mut self) {
        self.held_generation = self.held_generation.wrapping_add(1);
        self.held_issues.clear();
        self.held_loading = false;
        self.held_error = None;
        self.held_job_id = None;
        self.confirm_release_issue = None;
        self.releasing_issue = None;
    }

    /// Replaces the form with a freshly loaded one, which has no unsaved edits.
    pub fn load_form(&mut self, form: ScheduleForm) {
        self.form = form;
        self.repos.reset();
        self.mark_form_clean();
    }

    pub fn mark_form_clean(&mut self) {
        self.form_baseline = self.form.clone();
    }

    pub fn reset_for_connection(&mut self) {
        self.page_open = false;
        self.pending_leave = None;
        self.view = ScheduleModalView::Manager;
        self.nav = ScheduleNav::default();
        self.repos.reset();
        self.jobs.clear();
        self.runs_by_job.clear();
        self.runs_loading.clear();
        self.runs_error.clear();
        self.clear_held_issues();
        self.approval_busy = None;
        self.approval_error = None;
        self.form_warning = None;
        self.form_error = None;
        self.submit_req_id = self.submit_req_id.wrapping_add(1);
        self.busy = false;
        self.confirm_delete_id = None;
        self.notice = None;
        self.skip_notice = None;
        self.error = None;
    }

    pub fn invalidate_submit(&mut self) {
        self.submit_req_id = self.submit_req_id.wrapping_add(1);
        self.busy = false;
    }

    fn close_detail_if_missing(&mut self) {
        if let ScheduleModalView::Detail { job_id } = &self.view
            && !self.jobs.iter().any(|j| &j.id == job_id)
        {
            if self.confirm_delete_id.as_deref() == Some(job_id.as_str()) {
                self.confirm_delete_id = None;
            }
            self.clear_held_issues();
            self.nav = ScheduleNav::default();
            self.view = ScheduleModalView::Manager;
            self.form_warning = None;
            self.form_error = None;
            self.invalidate_submit();
        }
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
                SchedulesTab::All => true,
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
            let result = client
                .list_schedules()
                .await
                .map_err(|e| friendly_api_error(&e.to_string()));
            Self::send_action(
                &tx,
                &repaint,
                AppAction::Schedule(ScheduleAppAction::ListLoaded(result)),
            );
        });
    }

    pub fn fetch_schedule_runs(&mut self, job_id: String) {
        self.schedules.runs_loading.insert(job_id.clone());
        self.schedules.runs_error.remove(&job_id);
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        let repaint = self.repaint_ctx.clone();
        self.rt.spawn(async move {
            let result = client
                .list_schedule_runs(&job_id)
                .await
                .map_err(|e| friendly_api_error(&e.to_string()));
            Self::send_action(
                &tx,
                &repaint,
                AppAction::Schedule(ScheduleAppAction::RunsLoaded { job_id, result }),
            );
        });
    }

    pub fn fetch_schedule_held_issues(&mut self, job_id: String) {
        self.schedules.held_generation = self.schedules.held_generation.wrapping_add(1);
        let generation = self.schedules.held_generation;
        self.schedules.held_job_id = Some(job_id.clone());
        self.schedules.held_loading = true;
        self.schedules.held_error = None;
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        let repaint = self.repaint_ctx.clone();
        self.rt.spawn(async move {
            let result = client
                .get_schedule_held_issues(&job_id)
                .await
                .map_err(|e| friendly_api_error(&e.to_string()));
            Self::send_action(
                &tx,
                &repaint,
                AppAction::Schedule(ScheduleAppAction::HeldIssuesLoaded {
                    job_id,
                    generation,
                    result,
                }),
            );
        });
    }

    pub fn release_schedule_held_issue(
        &mut self,
        job_id: String,
        issue_number: u64,
        confirm_unpublished: bool,
    ) {
        if self.schedules.releasing_issue.is_some() {
            return;
        }
        // Bump generation so any in-flight GET response cannot overwrite the POST result.
        self.schedules.held_generation = self.schedules.held_generation.wrapping_add(1);
        let generation = self.schedules.held_generation;
        self.schedules.held_job_id = Some(job_id.clone());
        self.schedules.held_loading = false;
        self.schedules.releasing_issue = Some(issue_number);
        self.schedules.held_error = None;
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        let repaint = self.repaint_ctx.clone();
        self.rt.spawn(async move {
            let result = client
                .release_schedule_held_issue(&job_id, issue_number, confirm_unpublished)
                .await;
            Self::send_action(
                &tx,
                &repaint,
                AppAction::Schedule(ScheduleAppAction::HeldIssueReleased {
                    job_id,
                    generation,
                    issue_number,
                    result,
                }),
            );
        });
    }

    pub fn decide_external_approval(&mut self, job_id: String, key: String, approve: bool) {
        if self.schedules.approval_busy.is_some() {
            return;
        }
        self.schedules.approval_busy = Some(job_id.clone());
        self.schedules.approval_error = None;
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        let repaint = self.repaint_ctx.clone();
        self.rt.spawn(async move {
            let result = client
                .decide_external_approval(&job_id, &key, approve)
                .await;
            Self::send_action(
                &tx,
                &repaint,
                AppAction::Schedule(ScheduleAppAction::ExternalApprovalDecided { job_id, result }),
            );
        });
    }

    fn open_issue_worker_detail_id(&self) -> Option<String> {
        if !self.schedules.page_open {
            return None;
        }
        let ScheduleModalView::Detail { job_id } = &self.schedules.view else {
            return None;
        };
        let job = self.schedules.job_by_id(job_id)?;
        is_issue_worker_enabled(&job.action).then(|| job_id.clone())
    }

    /// Whether the open page holds a form with edits that would be lost.
    pub fn schedule_form_dirty(&self) -> bool {
        let s = &self.schedules;
        s.page_open && s.view != ScheduleModalView::Manager && s.form != s.form_baseline
    }

    /// Asks for confirmation instead of navigating when there are unsaved edits; true if held.
    pub fn hold_unsaved_schedule(&mut self, leave: ScheduleLeave) -> bool {
        if !self.schedule_form_dirty() {
            return false;
        }
        self.schedules.pending_leave = Some(leave);
        // A modal on top would hide the confirmation.
        self.modal = None;
        true
    }

    /// Closes the page on the way to a chat; true if unsaved edits hold the navigation.
    pub fn leave_schedules_page(&mut self, leave: ScheduleLeave) -> bool {
        if !self.schedules.page_open {
            return false;
        }
        if self.hold_unsaved_schedule(leave.clone()) {
            return true;
        }
        // These uncover the active chat; the others go on to a different one.
        let shows_active_chat = matches!(
            leave,
            ScheduleLeave::Close | ScheduleLeave::Settings | ScheduleLeave::Terminal
        );
        self.close_schedules_page();
        if shows_active_chat && self.window_focused {
            self.mark_active_session_notifications_read();
        }
        false
    }

    /// For chats that open on their own: closes the page unless it has unsaved edits.
    pub fn close_clean_schedules_page(&mut self) {
        if self.schedules.page_open && !self.schedule_form_dirty() {
            self.close_schedules_page();
        }
    }

    pub fn close_schedules_page(&mut self) {
        self.schedules.page_open = false;
        self.schedules.pending_leave = None;
        self.schedules.confirm_delete_id = None;
        self.schedules.form_warning = None;
        self.schedules.form_error = None;
        self.schedules.clear_held_issues();
        self.schedules.invalidate_submit();
        self.schedules.view = ScheduleModalView::Manager;
        self.schedules.detail_tab = DetailTab::Status;
    }

    fn show_schedules_page(&mut self) {
        if !self.schedules.page_open {
            // The composer is hidden: stop a recording that would go unnoticed.
            self.dictation_tick(true);
            self.schedules.page_open = true;
            self.schedules.skip_empty_filter();
        }
        self.modal = None;
    }

    /// Drops the unsaved edits and resumes the navigation that was waiting for them.
    pub fn discard_schedule_changes(&mut self) {
        let Some(leave) = self.schedules.pending_leave.take() else {
            return;
        };
        self.schedules.mark_form_clean();
        match leave {
            ScheduleLeave::Close => {
                self.leave_schedules_page(ScheduleLeave::Close);
            }
            ScheduleLeave::List => self.show_schedule_list(),
            ScheduleLeave::New => self.open_new_schedule_modal(),
            ScheduleLeave::Job(id, tab) => self.open_schedule_detail(&id, tab),
            ScheduleLeave::Home => self.go_home(),
            ScheduleLeave::Settings => self.open_right_sidebar(),
            ScheduleLeave::Terminal => self.toggle_terminal(),
            ScheduleLeave::Conversation(conv) => self.open_conversation(&conv),
            ScheduleLeave::NewSession {
                agent,
                cwd,
                permission_mode,
            } => self.create_new_session(agent, cwd, permission_mode),
            ScheduleLeave::Session {
                session_id,
                agent,
                cwd,
                title,
                model,
                effort,
                billing_mode,
            } => self.switch_to_session_by_id(
                session_id,
                agent,
                cwd,
                title,
                model,
                effort,
                billing_mode,
            ),
        }
    }

    /// Deselects the job, leaving the page open on the list.
    pub fn show_schedule_list(&mut self) {
        if self.hold_unsaved_schedule(ScheduleLeave::List) {
            return;
        }
        self.schedules.invalidate_submit();
        self.schedules.clear_held_issues();
        self.schedules.nav = ScheduleNav::default();
        self.schedules.confirm_delete_id = None;
        self.schedules.form_warning = None;
        self.schedules.form_error = None;
        self.schedules.view = ScheduleModalView::Manager;
    }

    /// Switches the tab of the selected job. Unsaved edits survive; a clean form is reloaded.
    pub fn set_detail_tab(&mut self, tab: DetailTab) {
        if tab == DetailTab::Settings
            && !self.schedule_form_dirty()
            && let ScheduleModalView::Detail { job_id } = &self.schedules.view
            && let Some(job) = self.schedules.job_by_id(job_id)
        {
            let form = ScheduleForm::from_job(job);
            self.schedules.load_form(form);
            self.schedules.nav = ScheduleNav::default();
            self.schedules.form_error = None;
        }
        self.schedules.confirm_release_issue = None;
        self.schedules.detail_tab = tab;
    }

    pub fn open_schedules_manager(&mut self) {
        if self.schedules.page_open {
            // One column shows either the list or a job.
            if self.schedules.narrow {
                self.show_schedule_list();
            }
            self.fetch_schedules();
            return;
        }
        self.show_schedules_page();
        self.schedules.error = None;
        self.schedules.notice = None;
        self.show_schedule_list();
        self.fetch_schedules();
    }

    pub fn open_new_schedule_modal(&mut self) {
        if self.hold_unsaved_schedule(ScheduleLeave::New) {
            return;
        }
        let cwd = self.active_cwd();
        let agent = self
            .active_session
            .as_ref()
            .map_or(self.home_agent, |s| s.agent);
        self.schedules.invalidate_submit();
        self.schedules.clear_held_issues();
        self.schedules.nav = ScheduleNav::default();
        self.schedules
            .load_form(ScheduleForm::new_default(cwd, agent));
        self.schedules.form_warning = None;
        self.schedules.form_error = None;
        self.schedules.error = None;
        self.schedules.notice = None;
        self.schedules.confirm_delete_id = None;
        self.schedules.view = ScheduleModalView::Create;
        self.show_schedules_page();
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
        form.effort = agent_supports_effort(agent).then_some(effort).flatten();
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
        self.schedules.invalidate_submit();
        self.schedules.clear_held_issues();
        self.schedules.nav = ScheduleNav::default();
        self.schedules.load_form(form);
        self.schedules.form_warning =
            (!self.pending_images.is_empty()).then(|| PENDING_IMAGES_SCHEDULE_WARNING.to_string());
        self.schedules.form_error = None;
        self.schedules.error = None;
        self.schedules.notice = None;
        self.schedules.confirm_delete_id = None;
        self.schedules.view = ScheduleModalView::Create;
        self.show_schedules_page();
    }

    pub fn open_schedule_detail(&mut self, job_id: &str, tab: DetailTab) {
        let Some(job) = self.schedules.job_by_id(job_id).cloned() else {
            return;
        };
        if self.schedule_form_dirty() {
            let current = matches!(
                &self.schedules.view,
                ScheduleModalView::Detail { job_id: id } if id == job_id
            );
            // Reselecting the edited job only changes tab.
            if current {
                self.set_detail_tab(tab);
            } else {
                self.hold_unsaved_schedule(ScheduleLeave::Job(job_id.to_string(), tab));
            }
            return;
        }
        self.schedules.invalidate_submit();
        self.schedules.clear_held_issues();
        self.schedules.nav = ScheduleNav::default();
        self.schedules.load_form(ScheduleForm::from_job(&job));
        self.schedules.form_warning = None;
        self.schedules.form_error = None;
        self.schedules.error = None;
        self.schedules.skip_notice = None;
        self.schedules.notice = None;
        self.schedules.confirm_delete_id = None;
        self.schedules.detail_tab = tab;
        self.schedules.view = ScheduleModalView::Detail {
            job_id: job.id.clone(),
        };
        self.show_schedules_page();
        if is_issue_worker_enabled(&job.action) {
            self.fetch_schedule_held_issues(job.id.clone());
        }
        self.fetch_schedule_runs(job.id);
    }

    pub fn submit_schedule_form(&mut self) {
        if self.schedules.busy {
            return;
        }
        self.schedules.form_error = None;
        self.schedules.notice = None;
        if self
            .schedules
            .form
            .repo_mismatch(&self.schedules.repos)
            .is_some()
        {
            return;
        }
        match self.schedules.view.clone() {
            ScheduleModalView::Create => {
                let req = match self.schedules.form.build_create_request() {
                    Ok(r) => r,
                    Err(e) => {
                        self.schedules.form_error = Some(e);
                        return;
                    }
                };
                self.schedules.submit_req_id = self.schedules.submit_req_id.wrapping_add(1);
                let req_id = self.schedules.submit_req_id;
                self.schedules.busy = true;
                let client = self.client.clone();
                let tx = self.action_tx.clone();
                let repaint = self.repaint_ctx.clone();
                self.rt.spawn(async move {
                    let result = client
                        .create_schedule(&req)
                        .await
                        .map_err(|e| friendly_api_error(&e.to_string()));
                    Self::send_action(
                        &tx,
                        &repaint,
                        AppAction::Schedule(ScheduleAppAction::Created { req_id, result }),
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
                if req == UpdateScheduleRequest::default() {
                    self.schedules.notice = Some("No changes to save.".to_string());
                    return;
                }
                self.schedules.submit_req_id = self.schedules.submit_req_id.wrapping_add(1);
                let req_id = self.schedules.submit_req_id;
                self.schedules.busy = true;
                let client = self.client.clone();
                let tx = self.action_tx.clone();
                let repaint = self.repaint_ctx.clone();
                self.rt.spawn(async move {
                    let result = client
                        .update_schedule(&job_id, &req)
                        .await
                        .map_err(|e| friendly_api_error(&e.to_string()));
                    Self::send_action(
                        &tx,
                        &repaint,
                        AppAction::Schedule(ScheduleAppAction::Updated {
                            req_id,
                            job_id,
                            result,
                        }),
                    );
                });
            }
            ScheduleModalView::Manager => {}
        }
    }

    fn spawn_schedule_op<F, Fut>(&mut self, f: F)
    where
        F: FnOnce(crate::client::DaemonClient) -> Fut + Send + 'static,
        Fut: std::future::Future<Output = ScheduleAppAction> + Send + 'static,
    {
        if self.schedules.busy {
            return;
        }
        self.schedules.busy = true;
        self.schedules.error = None;
        self.schedules.skip_notice = None;
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        let repaint = self.repaint_ctx.clone();
        self.rt.spawn(async move {
            let action = f(client).await;
            Self::send_action(&tx, &repaint, AppAction::Schedule(action));
        });
    }

    /// Looks up the GitHub repos of the form's folder once it has stopped changing.
    pub fn poll_schedule_repos(&mut self, now: f64) {
        let cwd = self.schedules.form.cwd.clone();
        if !self.schedules.repos.poll(&cwd, now) {
            return;
        }
        let generation = self.schedules.repos.generation;
        let cwd = self.schedules.repos.cwd.clone();
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        let repaint = self.repaint_ctx.clone();
        self.rt.spawn(async move {
            let result = client
                .schedule_github_repos(&cwd)
                .await
                .map_err(|e| friendly_api_error(&e.to_string()));
            Self::send_action(
                &tx,
                &repaint,
                AppAction::Schedule(ScheduleAppAction::ReposLoaded { generation, result }),
            );
        });
    }

    /// Opens the native folder picker for the schedule form's folder.
    pub fn pick_schedule_repo(&mut self) {
        static DIALOG_OPEN: AtomicBool = AtomicBool::new(false);
        if DIALOG_OPEN.swap(true, Ordering::SeqCst) {
            return;
        }
        let req_id = self.schedules.submit_req_id;
        let tx = self.action_tx.clone();
        let repaint = self.repaint_ctx.clone();
        self.rt.spawn(async move {
            let folder = rfd::AsyncFileDialog::new()
                .set_title("Select repository")
                .pick_folder()
                .await;
            DIALOG_OPEN.store(false, Ordering::SeqCst);
            if let Some(folder) = folder {
                let path = folder.path().to_string_lossy().into_owned();
                Self::send_action(
                    &tx,
                    &repaint,
                    AppAction::Schedule(ScheduleAppAction::RepoPicked { req_id, path }),
                );
            }
        });
    }

    pub fn pause_schedule(&mut self, id: String) {
        self.spawn_schedule_op(move |client| async move {
            let result = client
                .pause_schedule(&id)
                .await
                .map_err(|e| friendly_api_error(&e.to_string()));
            ScheduleAppAction::Toggled(result)
        });
    }

    pub fn resume_schedule(&mut self, id: String) {
        self.spawn_schedule_op(move |client| async move {
            let result = client
                .resume_schedule(&id)
                .await
                .map_err(|e| friendly_api_error(&e.to_string()));
            ScheduleAppAction::Toggled(result)
        });
    }

    pub fn run_schedule_now(&mut self, id: String) {
        self.spawn_schedule_op(move |client| async move {
            let result = client.run_schedule(&id).await;
            ScheduleAppAction::RanNow { id, result }
        });
    }

    pub fn delete_schedule(&mut self, id: String) {
        self.spawn_schedule_op(move |client| async move {
            let result = client
                .delete_schedule(&id)
                .await
                .map_err(|e| friendly_api_error(&e.to_string()));
            ScheduleAppAction::Deleted { id, result }
        });
    }

    pub fn open_schedule_run_session(&mut self, session_id: String, job: Option<&ScheduleJob>) {
        if self
            .active_session
            .as_ref()
            .is_some_and(|s| s.session_id == session_id)
        {
            if !self.leave_schedules_page(ScheduleLeave::Close) {
                self.modal = None;
            }
            return;
        }
        let notif_match = self
            .unread_notifications
            .iter()
            .find(|n| n.session_id == session_id);
        let (agent, cwd, title, model, effort, billing_mode) = if let Some(n) = notif_match {
            let title = job
                .map(|j| j.name.clone())
                .unwrap_or_else(|| n.project_name.clone());
            (n.agent, n.cwd.clone(), title, None, None, None)
        } else if let Some((
            name,
            ScheduleAction::NewSession {
                cwd,
                agent,
                model,
                effort,
                billing_mode,
                ..
            },
        )) = job.map(|j| (&j.name, &j.action))
        {
            (
                *agent,
                cwd.clone(),
                name.clone(),
                model.clone(),
                *effort,
                *billing_mode,
            )
        } else {
            (
                self.home_agent,
                self.active_cwd(),
                job.map(|j| j.name.clone())
                    .unwrap_or_else(|| "Scheduled session".to_string()),
                None,
                None,
                None,
            )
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
        if self.schedules.pending_leave.is_none() {
            self.status_text = format!("Opened scheduled session: {title}");
        }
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
                    self.schedules.close_detail_if_missing();
                }
                ScheduleStreamEvent::JobUpdated { job } => {
                    self.schedules.upsert_job(*job);
                    if let Some(open_id) = self.open_issue_worker_detail_id() {
                        if self.schedules.releasing_issue.is_none() {
                            self.fetch_schedule_held_issues(open_id);
                        }
                    } else if self.schedules.held_job_id.is_some() {
                        self.schedules.clear_held_issues();
                    }
                }
                ScheduleStreamEvent::JobDeleted { id } => {
                    self.schedules.jobs.retain(|j| j.id != id);
                    self.schedules.runs_by_job.remove(&id);
                    self.schedules.runs_loading.remove(&id);
                    self.schedules.runs_error.remove(&id);
                    if self.schedules.held_job_id.as_deref() == Some(id.as_str()) {
                        self.schedules.clear_held_issues();
                    }
                    if self.schedules.confirm_delete_id.as_deref() == Some(&id) {
                        self.schedules.confirm_delete_id = None;
                    }
                    self.schedules.close_detail_if_missing();
                }
                ScheduleStreamEvent::RunUpdated { run } => {
                    self.schedules.upsert_run(*run);
                    if let Some(open_id) = self.open_issue_worker_detail_id()
                        && self.schedules.releasing_issue.is_none()
                    {
                        self.fetch_schedule_held_issues(open_id);
                    }
                }
            },
            ScheduleAppAction::ListLoaded(res) => match res {
                Ok(jobs) => {
                    self.schedules.jobs = jobs;
                    self.schedules.sort_jobs();
                    self.schedules.error = None;
                    self.schedules.close_detail_if_missing();
                }
                Err(e) => {
                    self.schedules.error = Some(e);
                }
            },
            ScheduleAppAction::RunsLoaded { job_id, result } => {
                self.schedules.runs_loading.remove(&job_id);
                match result {
                    Ok(mut runs) => {
                        runs.sort_by(|a, b| b.triggered_at.cmp(&a.triggered_at));
                        self.schedules.runs_by_job.insert(job_id.clone(), runs);
                        self.schedules.runs_error.remove(&job_id);
                    }
                    Err(e) => {
                        self.schedules.runs_error.insert(job_id, e);
                    }
                }
            }
            ScheduleAppAction::HeldIssuesLoaded {
                job_id,
                generation,
                result,
            } => {
                let is_current = generation == self.schedules.held_generation
                    && self.schedules.held_job_id.as_deref() == Some(job_id.as_str())
                    && matches!(
                        &self.schedules.view,
                        ScheduleModalView::Detail { job_id: open_id } if open_id == &job_id
                    );
                if !is_current {
                    return;
                }
                self.schedules.held_loading = false;
                match result {
                    Ok(items) => {
                        if let Some(confirm_num) = self.schedules.confirm_release_issue
                            && !items.iter().any(|i| i.issue_number == confirm_num)
                        {
                            self.schedules.confirm_release_issue = None;
                        }
                        self.schedules.held_issues = items;
                        self.schedules.held_error = None;
                    }
                    Err(e) => {
                        self.schedules.held_error = Some(e);
                    }
                }
            }
            ScheduleAppAction::HeldIssueReleased {
                job_id,
                generation,
                issue_number,
                result,
            } => {
                let is_current = generation == self.schedules.held_generation
                    && self.schedules.held_job_id.as_deref() == Some(job_id.as_str())
                    && matches!(
                        &self.schedules.view,
                        ScheduleModalView::Detail { job_id: open_id } if open_id == &job_id
                    );
                if !is_current {
                    return;
                }
                self.schedules.releasing_issue = None;
                match result {
                    Ok(resp) => {
                        self.schedules.held_issues = resp.held_issues;
                        self.schedules.held_loading = false;
                        self.schedules.held_error = None;
                        self.schedules.confirm_release_issue = None;
                        self.schedules.notice = Some(if resp.released {
                            format!(
                                "Released #{}. Worktree and branch were kept on disk.",
                                resp.issue_number
                            )
                        } else {
                            format!("#{} was already released.", resp.issue_number)
                        });
                    }
                    Err(
                        crate::client::ReleaseHeldIssueFailure::UnpublishedWorkConfirmationRequired(
                            _,
                        ),
                    ) => {
                        if let Some(item) = self
                            .schedules
                            .held_issues
                            .iter_mut()
                            .find(|i| i.issue_number == issue_number)
                        {
                            item.has_unpublished_work = true;
                        }
                        self.schedules.confirm_release_issue = Some(issue_number);
                        self.schedules.held_error = None;
                    }
                    Err(crate::client::ReleaseHeldIssueFailure::InProgress(msg))
                    | Err(crate::client::ReleaseHeldIssueFailure::Error(msg)) => {
                        self.schedules.confirm_release_issue = None;
                        self.schedules.held_error = Some(msg);
                    }
                }
            }
            ScheduleAppAction::ExternalApprovalDecided { job_id, result } => {
                if self.schedules.approval_busy.as_deref() != Some(job_id.as_str()) {
                    return;
                }
                self.schedules.approval_busy = None;
                match result {
                    Ok(job) => {
                        self.schedules.approval_error = None;
                        self.schedules.upsert_job(job);
                    }
                    Err(crate::client::ExternalApprovalFailure::NoLongerPending) => {
                        self.schedules.approval_error =
                            Some((job_id, "This request is no longer pending.".to_string()));
                        self.fetch_schedules();
                    }
                    Err(crate::client::ExternalApprovalFailure::Error(msg)) => {
                        self.schedules.approval_error = Some((job_id, friendly_api_error(&msg)));
                    }
                }
            }
            ScheduleAppAction::ReposLoaded { generation, result } => {
                self.schedules.repos.apply(generation, result);
            }
            ScheduleAppAction::Created { req_id, result } => {
                let is_current = req_id == self.schedules.submit_req_id;
                if is_current {
                    self.schedules.busy = false;
                }
                let viewing_create = self.schedules.view == ScheduleModalView::Create;
                match result {
                    Ok(job) => {
                        let name = job.name.clone();
                        let id = job.id.clone();
                        self.schedules.upsert_job(job);
                        if is_current && viewing_create {
                            self.schedules.notice = Some(format!("Scheduled \"{name}\""));
                            self.schedules.form_warning = None;
                            self.schedules.form_error = None;
                            self.schedules.tab = SchedulesTab::Active;
                            self.schedules.nav = ScheduleNav::default();
                            self.schedules.view = ScheduleModalView::Manager;
                            self.status_text = format!("Scheduled \"{name}\"");
                            self.fetch_schedule_runs(id);
                        }
                    }
                    Err(e) => {
                        if is_current && viewing_create {
                            self.schedules.form_error = Some(e);
                        }
                    }
                }
            }
            ScheduleAppAction::Updated {
                req_id,
                job_id,
                result,
            } => {
                let is_current = req_id == self.schedules.submit_req_id;
                if is_current {
                    self.schedules.busy = false;
                }
                match result {
                    Ok(job) => {
                        let still_viewing = matches!(
                            &self.schedules.view,
                            ScheduleModalView::Detail { job_id: open_id } if open_id == &job.id
                        );
                        let name = job.name.clone();
                        let updated_job = job.clone();
                        self.schedules.upsert_job(job);
                        if is_current && still_viewing {
                            self.schedules
                                .load_form(ScheduleForm::from_job(&updated_job));
                            self.schedules.notice = Some(format!("Saved \"{name}\""));
                            self.schedules.form_error = None;
                        }
                    }
                    Err(e) => {
                        let still_viewing = matches!(
                            &self.schedules.view,
                            ScheduleModalView::Detail { job_id: open_id } if open_id == &job_id
                        );
                        if is_current && still_viewing {
                            self.schedules.form_error = Some(e);
                        }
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
                        self.schedules.runs_loading.remove(&id);
                        self.schedules.runs_error.remove(&id);
                        if self.schedules.held_job_id.as_deref() == Some(id.as_str()) {
                            self.schedules.clear_held_issues();
                        }
                        self.schedules.close_detail_if_missing();
                        self.schedules.notice = Some("Schedule deleted.".to_string());
                    }
                    Err(e) => {
                        self.schedules.error = Some(e);
                    }
                }
            }
            ScheduleAppAction::Toggled(result) => {
                self.schedules.busy = false;
                // A stale form error would hide the daemon's resume/pause rejection.
                self.schedules.form_error = None;
                match result {
                    Ok(job) => {
                        let status = job.status_label();
                        self.schedules.upsert_job(job);
                        self.schedules.notice = Some(format!("Schedule is now {status}."));
                    }
                    Err(e) => {
                        self.schedules.error = Some(e);
                    }
                }
            }
            ScheduleAppAction::RepoPicked { req_id, path } => {
                // Ignore a pick that outlived the form it was opened from.
                if req_id == self.schedules.submit_req_id {
                    self.schedules.form.cwd = path;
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
                            self.schedules.detail_tab = DetailTab::History;
                        }
                        self.fetch_schedules();
                    }
                    Err(crate::client::RunNowFailure::NothingToRun(msg)) => {
                        self.schedules.notice = None;
                        self.schedules.skip_notice = Some(msg);
                    }
                    Err(crate::client::RunNowFailure::Error(e)) => {
                        self.schedules.notice = None;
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

    #[test]
    fn friendly_api_error_drops_the_status_prefix() {
        assert_eq!(
            friendly_api_error("HTTP 409: Already running"),
            "Already running"
        );
        assert_eq!(
            friendly_api_error("HTTP 502: "),
            "The daemon rejected the request (status 502)."
        );
        assert_eq!(
            friendly_api_error("connection refused"),
            "connection refused"
        );
    }

    #[test]
    fn humanize_last_error_rewrites_daemon_jargon() {
        assert_eq!(
            humanize_last_error("Session stopped before completing turn"),
            "The session ended before the run finished."
        );
        assert_eq!(
            humanize_last_error("The session ended before the run finished"),
            "The session ended before the run finished."
        );
        assert_eq!(
            humanize_last_error("spawn failed: ENOENT"),
            "spawn failed: ENOENT"
        );
    }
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
                require_approval_for_external_github: None,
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
                issue_worker: None,
            },
            ScheduleAction::FollowUp {
                require_approval_for_external_github: None,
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
                require_approval_for_external_github: None,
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

    fn make_job(
        id: &str,
        name: &str,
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
            status: ScheduleJobStatus::Scheduled,
            created_at: "2026-12-27T08:00:00Z".into(),
            updated_at: "2026-12-27T08:00:00Z".into(),
            next_run_at: Some("2026-12-28T08:00:00Z".into()),
            last_run_at: None,
            last_run_id: None,
            last_error: None,
            quota_status: None,
            run_count: 3,
        }
    }

    fn make_test_app() -> TillrApp {
        let client = crate::client::DaemonClient::new(&crate::config::AppConfig {
            base_url: "http://127.0.0.1:1".into(),
            auth_token: "test".into(),
            projects_root: None,
        })
        .unwrap();
        TillrApp::new(
            tokio::runtime::Handle::current(),
            client,
            "/tmp/repo".into(),
            None,
            None,
        )
    }

    #[test]
    fn minimal_patch_omits_unchanged_fields_and_preserves_wait_for_reset_and_seconds() {
        let job = make_job(
            "j1",
            "Morning CI",
            ScheduleTrigger::At {
                run_at: "2020-01-01T08:00:45Z".into(),
            },
            ScheduleAction::NewSession {
                require_approval_for_external_github: None,
                cwd: "/repo".into(),
                agent: AgentType::Claude,
                prompt: "Check CI".into(),
                model: Some("sonnet".into()),
                effort: Some(EffortLevel::High),
                permission_mode: Some(ClaudePermissionMode::Auto),
                safe_mode: None,
                worktree: None,
                browser_tools: None,
                disable_skills: None,
                billing_mode: None,
                issue_worker: None,
            },
        );

        let mut form = ScheduleForm::from_job(&job);
        // Untouched edit emits empty patch even though `at` is in the past and has seconds.
        assert_eq!(
            form.build_update_request().unwrap(),
            UpdateScheduleRequest::default()
        );
        assert!(form.at_input.ends_with(":45"));

        // Name-only edit omits trigger, action, and missed_policy.
        form.name = "Renamed CI".into();
        let patch = form.build_update_request().unwrap();
        assert_eq!(patch.name.as_deref(), Some("Renamed CI"));
        assert!(patch.trigger.is_none());
        assert!(patch.action.is_none());
        assert!(patch.missed_policy.is_none());

        // missed_policy-only edit omits trigger and action.
        let mut form2 = ScheduleForm::from_job(&job);
        form2.missed_policy = ScheduleMissedPolicy::RunNow;
        let patch2 = form2.build_update_request().unwrap();
        assert!(patch2.name.is_none());
        assert!(patch2.trigger.is_none());
        assert!(patch2.action.is_none());
        assert_eq!(patch2.missed_policy, Some(ScheduleMissedPolicy::RunNow));

        // Trigger-only edit sends trigger and omits action.
        let mut form3 = ScheduleForm::from_job(&job);
        form3.set_trigger_kind(TriggerKind::Interval);
        form3.interval_value = "30".into();
        form3.interval_unit = IntervalUnit::Minutes;
        let patch3 = form3.build_update_request().unwrap();
        assert!(patch3.name.is_none());
        assert_eq!(
            patch3.trigger,
            Some(ScheduleTrigger::Interval {
                every_ms: 30 * 60_000
            })
        );
        assert!(patch3.action.is_none());

        // Quota trigger with `wait_for_reset: None` defaults to false and emits empty patch.
        let quota_job = make_job(
            "jq",
            "Wait quota",
            ScheduleTrigger::QuotaReady {
                bucket: "claude".into(),
                min_five_hour_pct: Some(12.5),
                require_weekly_available: None,
                wait_for_reset: None,
            },
            ScheduleAction::FollowUp {
                require_approval_for_external_github: None,
                session_id: "live-1".into(),
                prompt: "resume".into(),
            },
        );
        let qform = ScheduleForm::from_job(&quota_job);
        assert!(!qform.wait_for_reset);
        assert_eq!(qform.min_five_hour_pct, "12.5");
        assert_eq!(
            qform.build_update_request().unwrap(),
            UpdateScheduleRequest::default()
        );
    }

    #[test]
    fn set_agent_clears_model_and_effort_and_enforces_limits() {
        let mut form = ScheduleForm::new_default("/repo".into(), AgentType::Claude);
        form.model = "claude-sonnet".into();
        form.effort = Some(EffortLevel::High);
        assert!(agent_supports_effort(AgentType::Claude));
        assert!(agent_supports_effort(AgentType::Grok));
        assert!(agent_supports_effort(AgentType::Mistral));
        assert!(!agent_supports_effort(AgentType::Opencode));
        assert!(!agent_supports_effort(AgentType::Copilot));
        assert!(!agent_supports_effort(AgentType::Native));

        form.set_agent(AgentType::Opencode);
        assert!(form.model.is_empty());
        assert_eq!(form.effort, None);

        form.prompt = "hi".into();
        form.name = "x".repeat(MAX_NAME_LEN + 1);
        assert!(form.build_create_request().is_err());

        form.name = "valid".into();
        form.set_trigger_kind(TriggerKind::Interval);
        form.interval_value = "366".into();
        form.interval_unit = IntervalUnit::Hours;
        assert!(form.build_create_request().is_ok());
        form.interval_value = "8761".into(); // > 365 days
        assert!(form.build_create_request().is_err());

        form.interval_value = "1".into();
        form.action_kind = ActionKind::Shell;
        form.shell_command = "echo hi".into();
        form.shell_timeout_ms = "500".into();
        assert!(form.build_create_request().is_err());
        form.shell_timeout_ms = "1800001".into();
        assert!(form.build_create_request().is_err());
        form.shell_timeout_ms = "5000".into();
        assert!(form.build_create_request().is_ok());
    }

    #[tokio::test]
    async fn handle_schedule_action_stream_guards_and_scoped_runs() {
        let mut app = make_test_app();
        let job_a = make_job(
            "a",
            "Job A",
            ScheduleTrigger::Cron {
                expression: "0 9 * * *".into(),
                timezone: None,
            },
            ScheduleAction::FollowUp {
                require_approval_for_external_github: None,
                session_id: "sess-a".into(),
                prompt: "ping".into(),
            },
        );
        let job_b = make_job(
            "b",
            "Job B",
            ScheduleTrigger::Interval { every_ms: 60_000 },
            ScheduleAction::Shell {
                cwd: "/repo".into(),
                command: "ls".into(),
                timeout_ms: None,
            },
        );

        app.handle_schedule_action(ScheduleAppAction::StreamEvent(
            ScheduleStreamEvent::Snapshot {
                jobs: vec![job_a.clone(), job_b.clone()],
            },
        ));
        assert_eq!(app.schedules.jobs.len(), 2);

        // Open A, simulate an in-flight update, then navigate to B before A's response arrives.
        app.open_schedule_detail("a", DetailTab::Status);
        app.schedules.submit_req_id = 10;
        let stale_req = app.schedules.submit_req_id;
        app.open_schedule_detail("b", DetailTab::Status);
        assert_ne!(app.schedules.submit_req_id, stale_req);

        let mut updated_a = job_a.clone();
        updated_a.name = "Job A updated".into();
        app.handle_schedule_action(ScheduleAppAction::Updated {
            req_id: stale_req,
            job_id: "a".into(),
            result: Ok(updated_a.clone()),
        });
        // A is upserted in list, but B's open form is untouched!
        assert_eq!(app.schedules.job_by_id("a").unwrap().name, "Job A updated");
        assert_eq!(app.schedules.form.name, "Job B");
        assert_eq!(
            app.schedules.view,
            ScheduleModalView::Detail { job_id: "b".into() }
        );

        // Stale update error for A must not clobber B's form_error.
        app.handle_schedule_action(ScheduleAppAction::Updated {
            req_id: stale_req,
            job_id: "a".into(),
            result: Err("boom".into()),
        });
        assert!(app.schedules.form_error.is_none());

        // Stale Created response upserts job without hijacking Detail view.
        let job_c = make_job(
            "c",
            "Job C",
            ScheduleTrigger::Interval { every_ms: 120_000 },
            ScheduleAction::Shell {
                cwd: "/repo".into(),
                command: "pwd".into(),
                timeout_ms: None,
            },
        );
        app.handle_schedule_action(ScheduleAppAction::Created {
            req_id: stale_req,
            result: Ok(job_c),
        });
        assert!(app.schedules.job_by_id("c").is_some());
        assert_eq!(
            app.schedules.view,
            ScheduleModalView::Detail { job_id: "b".into() }
        );

        // Per-job runs loading/error isolation.
        app.schedules.runs_loading.insert("a".into());
        app.schedules.runs_loading.insert("b".into());
        app.handle_schedule_action(ScheduleAppAction::RunsLoaded {
            job_id: "a".into(),
            result: Err("runs err A".into()),
        });
        assert!(!app.schedules.runs_loading.contains("a"));
        assert!(app.schedules.runs_loading.contains("b"));
        assert_eq!(
            app.schedules.runs_error.get("a").map(String::as_str),
            Some("runs err A")
        );
        assert!(!app.schedules.runs_error.contains_key("b"));

        // RunUpdated stream event inserts run cleanly.
        app.handle_schedule_action(ScheduleAppAction::StreamEvent(
            ScheduleStreamEvent::RunUpdated {
                run: Box::new(ScheduleRun {
                    id: "r1".into(),
                    job_id: "b".into(),
                    status: ScheduleRunStatus::Running,
                    triggered_at: "2026-12-27T10:00:00Z".into(),
                    completed_at: None,
                    trigger_reason: "manual".into(),
                    session_id: None,
                    exit_code: None,
                    output: None,
                    error: None,
                    selected_bucket: None,
                    computed_max_duration_ms: None,
                    decision_summary: None,
                    decision: None,
                    issue_number: None,
                    item_kind: None,
                    issue_title: None,
                    wrap_up_sent_at: None,
                    timed_out: None,
                    orch_outcome: None,
                    orch_items: None,
                }),
            },
        ));
        assert_eq!(app.schedules.runs_by_job["b"].len(), 1);

        // JobUpdated updates job in place.
        let mut updated_b = job_b.clone();
        updated_b.name = "Job B2".into();
        app.handle_schedule_action(ScheduleAppAction::StreamEvent(
            ScheduleStreamEvent::JobUpdated {
                job: Box::new(updated_b),
            },
        ));
        assert_eq!(app.schedules.job_by_id("b").unwrap().name, "Job B2");

        // Snapshot dropping open Detail job returns view to Manager.
        app.handle_schedule_action(ScheduleAppAction::StreamEvent(
            ScheduleStreamEvent::Snapshot {
                jobs: vec![updated_a.clone()],
            },
        ));
        assert_eq!(app.schedules.view, ScheduleModalView::Manager);

        // JobDeleted removes job and closes Detail if open.
        app.open_schedule_detail("a", DetailTab::Status);
        app.handle_schedule_action(ScheduleAppAction::StreamEvent(
            ScheduleStreamEvent::JobDeleted { id: "a".into() },
        ));
        assert!(app.schedules.job_by_id("a").is_none());
        assert_eq!(app.schedules.view, ScheduleModalView::Manager);

        // ListLoaded dropping open Detail job also returns view to Manager.
        app.schedules.upsert_job(job_b.clone());
        app.open_schedule_detail("b", DetailTab::Status);
        app.set_detail_tab(DetailTab::Settings);
        app.schedules.nav.advanced_open = true;
        app.handle_schedule_action(ScheduleAppAction::ListLoaded(Ok(vec![])));
        assert_eq!(app.schedules.view, ScheduleModalView::Manager);
        assert!(!app.schedules.nav.advanced_open);
    }

    #[tokio::test]
    async fn composer_quick_schedule_prefill_and_image_warning() {
        let mut app = make_test_app();
        app.home_agent = AgentType::Claude;
        app.composer = "  Summarize PR  ".into();
        app.launch_opts.claude_model = Some("claude-sonnet-4".into());
        app.launch_opts.effort = Some(EffortLevel::High);
        app.pending_images.push((
            crate::protocol::ImageAttachment {
                name: "shot.png".into(),
                mime_type: "image/png".into(),
                data_base64: "AA==".into(),
            },
            2,
        ));

        app.open_new_schedule_from_composer(Some("claude".into()));
        assert!(app.schedules.page_open);
        assert_eq!(app.schedules.view, ScheduleModalView::Create);
        assert_eq!(app.schedules.form.action_kind, ActionKind::NewSession);
        assert_eq!(app.schedules.form.prompt, "Summarize PR");
        assert_eq!(app.schedules.form.agent, AgentType::Claude);
        assert_eq!(app.schedules.form.model, "claude-sonnet-4");
        assert_eq!(app.schedules.form.effort, Some(EffortLevel::High));
        assert_eq!(app.schedules.form.trigger_kind, TriggerKind::QuotaReady);
        assert_eq!(app.schedules.form.quota_bucket, "claude");
        assert_eq!(
            app.schedules.form_warning.as_deref(),
            Some(PENDING_IMAGES_SCHEDULE_WARNING)
        );

        // With an active session and no images -> FollowUp and no warning.
        app.pending_images.clear();
        app.active_session = Some(crate::state::ActiveSession {
            session_id: "live-42".into(),
            agent: AgentType::Agy,
            cwd: "/ws/app".into(),
            project_cwd: None,
            conversation_id: None,
            title: "Live chat".into(),
            status: crate::protocol::SessionStatus::Idle,
            model: Some("gemini-pro".into()),
            chrome: false,
            effort: Some(EffortLevel::Medium),
            disable_skills: false,
            disabled_skill_ids: None,
            safe_mode: false,
            enabled_mcps: None,
            billing_mode: None,
            last_seq: 0,
            resume_user_seq: None,
        });
        app.open_new_schedule_from_composer(None);
        assert_eq!(app.schedules.form.action_kind, ActionKind::FollowUp);
        assert_eq!(app.schedules.form.session_id, "live-42");
        assert_eq!(app.schedules.form.trigger_kind, TriggerKind::At);
        assert!(app.schedules.form_warning.is_none());
    }

    #[tokio::test]
    async fn open_schedule_run_session_prefers_notification_metadata() {
        let mut app = make_test_app();
        app.unread_notifications.push(NotificationItem {
            id: "n1".into(),
            session_id: "sess-xyz".into(),
            conversation_id: None,
            schedule_id: Some("j1".into()),
            agent: AgentType::Codex,
            project_name: "codex-proj".into(),
            cwd: "/srv/codex-proj".into(),
            preview: "done".into(),
            kind: NotificationKind::ScheduleCompleted,
            created_at: "2026-12-27T10:00:00Z".into(),
            read: false,
        });
        let follow_job = make_job(
            "j1",
            "Follow job",
            ScheduleTrigger::Interval { every_ms: 60_000 },
            ScheduleAction::FollowUp {
                require_approval_for_external_github: None,
                session_id: "sess-xyz".into(),
                prompt: "go".into(),
            },
        );
        app.open_schedule_run_session("sess-xyz".into(), Some(&follow_job));
        let active = app.active_session.as_ref().unwrap();
        assert_eq!(active.session_id, "sess-xyz");
        assert_eq!(active.agent, AgentType::Codex);
        assert_eq!(active.cwd, "/srv/codex-proj");
        assert_eq!(active.title, "Follow job");
    }

    #[test]
    fn quota_paced_and_issue_worker_serde_roundtrip_and_legacy_compat() {
        let paced_job_json = r#"{
            "id": "job-paced",
            "name": "Nightly issue worker",
            "trigger": {
                "kind": "quota_paced",
                "buckets": [
                    {
                        "bucket": "claude",
                        "enabled": true,
                        "model": "claude-sonnet-4-5",
                        "effort": "high",
                        "priority": 2,
                        "maxConcurrent": 2
                    },
                    {
                        "bucket": "agy:gemini",
                        "enabled": true,
                        "priority": 1,
                        "maxConcurrent": 1
                    }
                ],
                "timezone": "Europe/Rome",
                "windows": [
                    {
                        "name": "Interactive",
                        "days": [1, 2, 3, 4, 5],
                        "startTime": "09:00",
                        "endTime": "20:00",
                        "minFiveHourPct": 35,
                        "minWeeklyPct": 10,
                        "allowRun": true,
                        "allowExpiringSurplus": false,
                        "expiringThresholdMs": 3600000,
                        "maxDurationMs": 2700000
                    },
                    {
                        "name": "Off-peak",
                        "startTime": "20:00",
                        "endTime": "09:00",
                        "minFiveHourPct": 10,
                        "allowRun": true,
                        "allowExpiringSurplus": true
                    }
                ],
                "minDurationMs": 600000,
                "maxDurationMs": 2700000,
                "gracePeriodMs": 180000,
                "maxConcurrentGlobal": 2
            },
            "action": {
                "kind": "new_session",
                "cwd": "/repo",
                "agent": "claude",
                "prompt": "",
                "permissionMode": "bypassPermissions",
                "worktree": true,
                "issueWorker": {
                    "enabled": true,
                    "repo": "acme/widget",
                    "includeLabels": ["ready", "bug"],
                    "excludeLabels": ["wip"],
                    "excludeKeywords": ["tracking"],
                    "excludeNumbers": [12, 45],
                    "assignee": "none",
                    "milestone": "v2",
                    "order": "newest",
                    "skipWithOpenPr": true,
                    "promptTemplate": "Fix #{{number}}",
                    "noIssueRetryMs": 900000
                }
            },
            "missedPolicy": "skip",
            "status": "waiting_quota",
            "createdAt": "2026-12-27T08:00:00Z",
            "updatedAt": "2026-12-27T08:05:00Z",
            "quotaStatus": {
                "checkedAt": "2026-12-27T08:05:00Z",
                "reason": "All buckets below floor",
                "decision": {
                    "shouldRun": false,
                    "reason": "Below interactive reserve floor",
                    "activeWindowName": "Interactive",
                    "reserveFloorFiveHourPct": 35,
                    "computedMaxDurationMs": 1800000,
                    "nextWakeupAt": "2026-12-27T09:15:00Z",
                    "nextWakeupReason": "quota_reset",
                    "candidates": [
                        {
                            "bucket": "claude",
                            "eligible": false,
                            "score": 0.42,
                            "reason": "5h 22% < floor 35%",
                            "fiveHourRemaining": 22,
                            "weeklyRemaining": 68,
                            "fiveHourResetsAt": "2026-12-27T09:15:00Z",
                            "weeklyResetsAt": "2027-01-01T00:00:00Z",
                            "weeklyPaceRatio": 0.8,
                            "expiringSurplus": false
                        }
                    ]
                }
            },
            "runCount": 4
        }"#;
        let job: ScheduleJob = serde_json::from_str(paced_job_json).unwrap();
        let reencoded = serde_json::to_value(&job).unwrap();
        assert_eq!(reencoded["trigger"]["kind"], "quota_paced");
        assert_eq!(reencoded["trigger"]["minDurationMs"], 600_000);
        assert_eq!(reencoded["trigger"]["maxConcurrentGlobal"], 2);
        assert_eq!(reencoded["trigger"]["buckets"][0]["maxConcurrent"], 2);
        assert_eq!(reencoded["trigger"]["windows"][0]["startTime"], "09:00");
        assert_eq!(reencoded["action"]["issueWorker"]["repo"], "acme/widget");
        assert_eq!(
            reencoded["action"]["issueWorker"]["excludeNumbers"],
            serde_json::json!([12, 45])
        );
        assert_eq!(
            reencoded["quotaStatus"]["decision"]["nextWakeupReason"],
            "quota_reset"
        );
        let decoded_again: ScheduleJob = serde_json::from_value(reencoded).unwrap();
        assert_eq!(decoded_again, job);

        let run_json = r#"{
            "id": "run-paced",
            "jobId": "job-paced",
            "status": "completed",
            "triggeredAt": "2026-12-27T08:30:00Z",
            "completedAt": "2026-12-27T09:00:00Z",
            "triggerReason": "quota_paced",
            "sessionId": "sess-42",
            "selectedBucket": "claude",
            "computedMaxDurationMs": 1800000,
            "decisionSummary": "Picked claude (5h 72% > 35%)",
            "decision": {
                "shouldRun": true,
                "selectedBucket": "claude",
                "selectedModel": "claude-sonnet-4-5",
                "selectedEffort": "high",
                "reason": "Highest score",
                "candidates": []
            },
            "issueNumber": 363,
            "issueTitle": "Quota-paced scheduling UI",
            "wrapUpSentAt": "2026-12-27T08:57:00Z",
            "timedOut": false
        }"#;
        let run: ScheduleRun = serde_json::from_str(run_json).unwrap();
        let run_val = serde_json::to_value(&run).unwrap();
        assert_eq!(run_val["selectedBucket"], "claude");
        assert_eq!(run_val["computedMaxDurationMs"], 1_800_000);
        assert_eq!(run_val["issueNumber"], 363);
        assert_eq!(run_val["wrapUpSentAt"], "2026-12-27T08:57:00Z");
        assert_eq!(run_val["timedOut"], false);
        assert_eq!(serde_json::from_value::<ScheduleRun>(run_val).unwrap(), run);

        // Legacy quota_ready job without new fields still deserializes cleanly.
        let legacy_json = r#"{
            "id": "job-legacy",
            "name": "Legacy quota",
            "trigger": { "kind": "quota_ready", "bucket": "claude" },
            "action": { "kind": "new_session", "cwd": "/repo", "agent": "claude", "prompt": "hi" },
            "missedPolicy": "skip",
            "status": "scheduled",
            "createdAt": "2026-12-27T08:00:00Z",
            "updatedAt": "2026-12-27T08:00:00Z"
        }"#;
        let legacy: ScheduleJob = serde_json::from_str(legacy_json).unwrap();
        assert!(matches!(legacy.trigger, ScheduleTrigger::QuotaReady { .. }));
        assert!(matches!(
            legacy.action,
            ScheduleAction::NewSession {
                issue_worker: None,
                ..
            }
        ));
    }

    #[test]
    fn quota_paced_form_defaults_roundtrip_and_issue_worker_validation() {
        let mut form = ScheduleForm::new_default("/repo".into(), AgentType::Claude);
        assert!(!form.worktree);
        form.set_trigger_kind(TriggerKind::QuotaPaced);
        assert_eq!(form.action_kind, ActionKind::NewSession);
        assert_eq!(form.missed_policy, ScheduleMissedPolicy::Skip);
        assert!(form.worktree);
        assert_eq!(form.paced_windows.len(), 2);
        assert_eq!(form.paced_windows[0].name, "Interactive");
        assert_eq!(form.paced_windows[0].start_time, "09:00");
        assert_eq!(form.paced_windows[0].end_time, "20:00");
        assert_eq!(form.paced_windows[0].min_five_hour_pct, "35");
        assert_eq!(form.paced_windows[1].name, "Off-peak");
        assert_eq!(form.paced_windows[1].start_time, "20:00");
        assert_eq!(form.paced_windows[1].end_time, "09:00");
        assert_eq!(form.paced_windows[1].min_five_hour_pct, "10");

        // Empty prompt fails when issue worker is disabled, succeeds when enabled.
        assert!(form.build_create_request().is_err());
        form.issue_worker_enabled = true;
        form.issue_worker_repo = "acme/widget".into();
        form.issue_worker_order = "newest".into();
        form.issue_worker_include_labels = "ready, bug".into();
        form.issue_worker_exclude_labels = "blocked".into();
        form.issue_worker_exclude_keywords = "epic, tracking".into();
        form.issue_worker_exclude_numbers = "12, 45".into();

        let req = form.build_create_request().unwrap();
        assert_eq!(req.name, "GitHub issue worker");
        match &req.action {
            ScheduleAction::NewSession {
                prompt,
                worktree,
                issue_worker: Some(iw),
                ..
            } => {
                assert!(prompt.is_empty());
                assert_eq!(*worktree, Some(true));
                assert_eq!(iw.enabled, Some(true));
                assert_eq!(iw.repo.as_deref(), Some("acme/widget"));
                assert_eq!(iw.order.as_deref(), Some("newest"));
                assert_eq!(
                    iw.include_labels.as_deref(),
                    Some(&["ready".to_string(), "bug".to_string()][..])
                );
                assert_eq!(iw.exclude_numbers.as_deref(), Some(&[12, 45][..]));
            }
            _ => panic!("expected NewSession with issue_worker"),
        }

        // agy maxConcurrent > 1 rejected.
        form.paced_buckets[1].max_concurrent = "2".into();
        assert!(form.build_create_request().is_err());
        form.paced_buckets[1].max_concurrent = "1".into();

        // from_job -> untouched update emits empty patch and preserves hidden fields on edits.
        let mut job = make_job("jp", "Paced", req.trigger, req.action);
        if let ScheduleTrigger::QuotaPaced {
            windows: Some(ref mut ws),
            ..
        } = job.trigger
        {
            ws[0].days = Some(vec![1, 2, 3]);
            ws[0].min_weekly_pct = Some(15.0);
        }
        if let ScheduleAction::NewSession {
            issue_worker: Some(ref mut iw),
            ..
        } = job.action
        {
            iw.assignee = Some("none".into());
            iw.milestone = Some("v1".into());
            iw.prompt_template = Some("Solve {{number}}".into());
            iw.no_issue_retry_ms = Some(600_000);
        }

        let mut edit = ScheduleForm::from_job(&job);
        assert_eq!(
            edit.build_update_request().unwrap(),
            UpdateScheduleRequest::default()
        );
        edit.paced_timezone = "UTC".into();
        edit.issue_worker_exclude_labels = "wip".into();
        let patch = edit.build_update_request().unwrap();
        match patch.trigger {
            Some(ScheduleTrigger::QuotaPaced {
                timezone,
                windows: Some(ws),
                ..
            }) => {
                assert_eq!(timezone.as_deref(), Some("UTC"));
                assert_eq!(ws[0].days.as_deref(), Some(&[1, 2, 3][..]));
                assert_eq!(ws[0].min_weekly_pct, Some(15.0));
            }
            _ => panic!("expected QuotaPaced trigger patch"),
        }
        match patch.action {
            Some(ScheduleAction::NewSession {
                issue_worker: Some(iw),
                ..
            }) => {
                assert_eq!(iw.assignee.as_deref(), Some("none"));
                assert_eq!(iw.milestone.as_deref(), Some("v1"));
                assert_eq!(iw.prompt_template.as_deref(), Some("Solve {{number}}"));
                assert_eq!(iw.no_issue_retry_ms, Some(600_000));
                assert_eq!(iw.exclude_labels.as_deref(), Some(&["wip".to_string()][..]));
            }
            _ => panic!("expected NewSession action patch"),
        }
    }

    fn issue_worker_job(issue_worker: serde_json::Value) -> ScheduleJob {
        serde_json::from_value(serde_json::json!({
            "id": "j-iw",
            "name": "Worker",
            "trigger": {
                "kind": "quota_paced",
                "buckets": [{ "bucket": "claude", "enabled": true, "priority": 1 }]
            },
            "action": {
                "kind": "new_session",
                "cwd": "/repo",
                "agent": "claude",
                "prompt": "Go",
                "issueWorker": issue_worker
            },
            "missedPolicy": "skip",
            "status": "scheduled",
            "createdAt": "2026-12-31T08:00:00Z",
            "updatedAt": "2026-12-31T08:00:00Z",
            "runCount": 0
        }))
        .unwrap()
    }

    /// The `issueWorker` sent after editing only the prompt of `form`.
    fn patched_issue_worker(mut form: ScheduleForm) -> serde_json::Value {
        form.prompt = "Changed".into();
        let patch = form.build_update_request().unwrap();
        serde_json::to_value(patch).unwrap()["action"]["issueWorker"].clone()
    }

    #[test]
    fn issue_worker_pull_request_options_survive_an_edit() {
        for enabled in [true, false] {
            let worker = serde_json::json!({
                "enabled": enabled,
                "repo": "o/r",
                "order": "oldest",
                "skipWithOpenPr": true,
                "pullRequests": { "dependabot": true, "autoMerge": false }
            });
            let form = ScheduleForm::from_job(&issue_worker_job(worker.clone()));
            assert_eq!(
                form.build_update_request().unwrap(),
                UpdateScheduleRequest::default()
            );
            assert_eq!(patched_issue_worker(form), worker);
        }
    }

    #[test]
    fn issue_worker_unknown_keys_round_trip() {
        for enabled in [true, false] {
            let worker = serde_json::json!({
                "enabled": enabled,
                "order": "oldest",
                "skipWithOpenPr": true,
                "issues": false,
                "pullRequests": { "others": true, "futureFlag": 3 },
                "futureOption": { "nested": 1 }
            });
            let form = ScheduleForm::from_job(&issue_worker_job(worker.clone()));
            assert_eq!(patched_issue_worker(form), worker);
        }
    }

    #[test]
    fn issue_worker_sources_are_sent_only_when_meaningful() {
        let worker = serde_json::json!({
            "enabled": true, "order": "oldest", "skipWithOpenPr": true
        });
        let form = ScheduleForm::from_job(&issue_worker_job(worker.clone()));
        assert!(form.issue_worker_issues);
        assert_eq!(patched_issue_worker(form.clone()), worker);

        let mut edit = form.clone();
        edit.issue_worker_pr_own = true;
        edit.issue_worker_pr_auto_merge = true;
        assert_eq!(
            patched_issue_worker(edit.clone())["pullRequests"],
            serde_json::json!({ "own": true, "autoMerge": true })
        );
        // Without a mergeable source the hidden merge switch is not sent.
        edit.issue_worker_pr_own = false;
        edit.issue_worker_pr_others = true;
        assert_eq!(
            patched_issue_worker(edit)["pullRequests"],
            serde_json::json!({ "others": true })
        );

        let mut none = form;
        none.issue_worker_issues = false;
        assert!(none.build_update_request().is_err());
        // A disabled worker must not send a combination the daemon rejects.
        let mut none = ScheduleForm::from_job(&issue_worker_job(serde_json::json!({
            "enabled": false, "order": "oldest", "skipWithOpenPr": true
        })));
        none.issue_worker_issues = false;
        let patched = patched_issue_worker(none);
        assert!(patched.is_object());
        assert!(patched.get("issues").is_none());
    }

    #[test]
    fn quota_paced_formatting_summary_and_subtitle() {
        let trigger = ScheduleTrigger::QuotaPaced {
            buckets: vec![
                QuotaPacedBucketConfig {
                    bucket: "claude".into(),
                    enabled: Some(true),
                    model: None,
                    effort: None,
                    priority: None,
                    max_concurrent: None,
                },
                QuotaPacedBucketConfig {
                    bucket: "agy:gemini".into(),
                    enabled: Some(false),
                    model: None,
                    effort: None,
                    priority: None,
                    max_concurrent: None,
                },
                QuotaPacedBucketConfig {
                    bucket: "agy:claude".into(),
                    enabled: Some(true),
                    model: None,
                    effort: None,
                    priority: None,
                    max_concurrent: None,
                },
            ],
            timezone: Some("UTC".into()),
            windows: Some(default_day_night_windows()),
            min_duration_ms: None,
            max_duration_ms: None,
            grace_period_ms: None,
            max_concurrent_global: None,
        };
        assert_eq!(format_trigger_summary(&trigger), "Quota paced · 2 buckets");

        let action = ScheduleAction::NewSession {
            require_approval_for_external_github: None,
            cwd: "/srv/myrepo".into(),
            agent: AgentType::Claude,
            prompt: String::new(),
            model: None,
            effort: None,
            permission_mode: Some(ClaudePermissionMode::BypassPermissions),
            safe_mode: None,
            worktree: Some(true),
            browser_tools: None,
            disable_skills: None,
            billing_mode: None,
            issue_worker: Some(Box::new(ScheduleIssueWorkerConfig {
                enabled: Some(true),
                ..Default::default()
            })),
        };
        assert_eq!(format_action_summary(&action), "Issue worker in myrepo");

        let mut job = make_job("qp", "Paced", trigger, action);
        job.status = ScheduleJobStatus::WaitingQuota;
        job.quota_status = Some(ScheduleQuotaStatus {
            reason: Some("below floor".into()),
            decision: Some(Box::new(QuotaPacedDecision {
                should_run: false,
                selected_bucket: None,
                selected_model: None,
                selected_effort: None,
                reason: "below floor".into(),
                active_window_name: Some("Interactive".into()),
                reserve_floor_five_hour_pct: Some(35.0),
                computed_max_duration_ms: None,
                next_wakeup_at: Some("2026-12-27T10:25:00Z".into()),
                next_wakeup_reason: Some("quota_reset".into()),
                candidates: vec![],
            })),
            ..Default::default()
        });
        let now = DateTime::parse_from_rfc3339("2026-12-27T10:00:00Z")
            .unwrap()
            .with_timezone(&Utc);
        let subtitle = format_schedule_subtitle(&job, now);
        assert!(subtitle.contains("2 buckets"), "got: {subtitle}");
        assert!(subtitle.contains("Issue worker"), "got: {subtitle}");
        assert!(subtitle.contains("below floor"), "got: {subtitle}");
        assert!(subtitle.contains("next in 25m"), "got: {subtitle}");
    }

    #[test]
    fn quota_paced_window_defaults_hhmm_strictness_and_stable_ids() {
        // Omitted allow_expiring_surplus defaults to true (matching daemon quotaPacing.ts).
        let w = QuotaPacedTimeWindow {
            name: Some("Defaulted".into()),
            days: None,
            start_time: "08:00".into(),
            end_time: "18:00".into(),
            min_five_hour_pct: 20.0,
            min_weekly_pct: None,
            allow_run: None,
            allow_expiring_surplus: None,
            expiring_threshold_ms: None,
            max_duration_ms: None,
        };
        let row = QuotaPacedWindowRow::from_window(&w);
        assert!(row.allow_run);
        assert!(row.allow_expiring_surplus);
        let blank = QuotaPacedWindowRow::new_blank();
        assert!(blank.allow_expiring_surplus);

        // Editing an unrelated trigger field keeps allow_expiring_surplus = true.
        let job = make_job(
            "jw",
            "Window default",
            ScheduleTrigger::QuotaPaced {
                buckets: vec![QuotaPacedBucketConfig {
                    bucket: "claude".into(),
                    enabled: Some(true),
                    model: None,
                    effort: None,
                    priority: Some(1.0),
                    max_concurrent: Some(1),
                }],
                timezone: None,
                windows: Some(vec![w]),
                min_duration_ms: None,
                max_duration_ms: None,
                grace_period_ms: None,
                max_concurrent_global: None,
            },
            ScheduleAction::NewSession {
                require_approval_for_external_github: None,
                cwd: "/repo".into(),
                agent: AgentType::Claude,
                prompt: "work".into(),
                model: None,
                effort: None,
                permission_mode: Some(ClaudePermissionMode::BypassPermissions),
                safe_mode: None,
                worktree: None,
                browser_tools: None,
                disable_skills: None,
                billing_mode: None,
                issue_worker: None,
            },
        );
        let mut form = ScheduleForm::from_job(&job);
        form.paced_timezone = "UTC".into();
        let patch = form.build_update_request().unwrap();
        match patch.trigger {
            Some(ScheduleTrigger::QuotaPaced {
                windows: Some(ws), ..
            }) => {
                assert_eq!(ws[0].allow_expiring_surplus, Some(true));
            }
            _ => panic!("expected QuotaPaced trigger patch"),
        }

        // Strict HH:MM validation rejects signed or non-digit hours/minutes.
        assert!(is_valid_hhmm("00:00"));
        assert!(is_valid_hhmm("23:59"));
        for bad in ["+1:00", "-1:00", "01:+0", "9:00", "24:00", "12:60", "ab:cd"] {
            assert!(!is_valid_hhmm(bad), "should reject {bad:?}");
        }

        // Window row IDs are unique and stay attached to remaining rows after removal.
        let mut rows = vec![
            QuotaPacedWindowRow::new_blank(),
            QuotaPacedWindowRow::new_blank(),
            QuotaPacedWindowRow::new_blank(),
        ];
        let id0 = rows[0].id;
        let id1 = rows[1].id;
        let id2 = rows[2].id;
        assert_ne!(id0, id1);
        assert_ne!(id1, id2);
        assert_ne!(id0, id2);
        rows.remove(0);
        assert_eq!(rows[0].id, id1);
        assert_eq!(rows[1].id, id2);
        let inserted = QuotaPacedWindowRow::new_blank();
        assert_ne!(inserted.id, id0);
        assert_ne!(inserted.id, id1);
        assert_ne!(inserted.id, id2);

        // Normalized snapshot ignores UI-only row id.
        let mut same = rows[0].clone();
        same.id = inserted.id;
        assert_eq!(rows[0].normalized(), same.normalized());
    }

    fn orch_form(cwd: &str) -> ScheduleForm {
        let mut form = ScheduleForm::new_default(cwd.to_string(), AgentType::Claude);
        form.action_kind = ActionKind::Orch;
        form
    }

    #[test]
    fn orch_action_and_run_serde_roundtrip_tolerates_unknown_values() {
        let value = serde_json::json!({"kind": "orch", "cwd": "/r/app", "maxIssues": 3});
        let action: ScheduleAction = serde_json::from_value(value.clone()).unwrap();
        assert_eq!(serde_json::to_value(&action).unwrap(), value);
        let bare: ScheduleAction =
            serde_json::from_str(r#"{"kind":"orch","cwd":"/r/app"}"#).unwrap();
        assert_eq!(
            bare,
            ScheduleAction::Orch {
                cwd: "/r/app".into(),
                max_issues: None
            }
        );

        let run = serde_json::json!({
            "id": "r1",
            "jobId": "j1",
            "status": "completed",
            "triggeredAt": "2026-01-01T00:00:00Z",
            "triggerReason": "manual",
            "orchOutcome": "brand_new",
            "orchItems": [
                {"issueNumber": 4, "prNumber": 9, "prUrl": "https://x/pr/9", "outcome": "later"},
                {}
            ]
        });
        let parsed: ScheduleRunsResponse =
            serde_json::from_value(serde_json::json!({ "runs": [run.clone()] })).unwrap();
        assert_eq!(parsed.runs[0].orch_outcome.as_deref(), Some("brand_new"));
        assert_eq!(serde_json::to_value(&parsed.runs[0]).unwrap(), run);
    }

    #[test]
    fn orch_draft_validation_and_payload() {
        let mut form = orch_form(" /r/app ");
        let req = form.build_create_request().unwrap();
        assert_eq!(req.name, "Orch · app");
        assert_eq!(
            req.action,
            ScheduleAction::Orch {
                cwd: "/r/app".into(),
                max_issues: Some(1)
            }
        );
        for bad in ["0", "21", "x", ""] {
            form.max_issues = bad.into();
            assert!(form.build_create_request().is_err(), "{bad}");
        }
        form.max_issues = "20".into();
        assert!(form.build_create_request().is_ok());
        form.cwd.clear();
        assert!(form.build_create_request().is_err());
    }

    #[test]
    fn orch_quota_paced_sends_empty_buckets_and_new_session_requires_them() {
        let mut form = orch_form("/r/app");
        form.set_trigger_kind(TriggerKind::QuotaPaced);
        assert_eq!(form.action_kind, ActionKind::Orch);
        for row in &mut form.paced_buckets {
            row.enabled = false;
        }
        let req = form.build_create_request().unwrap();
        let ScheduleTrigger::QuotaPaced {
            buckets, windows, ..
        } = &req.trigger
        else {
            panic!("expected quota paced");
        };
        assert!(buckets.is_empty() && windows.is_some());
        form.action_kind = ActionKind::NewSession;
        form.prompt = "go".into();
        assert!(form.build_create_request().is_err());

        let mut shell = ScheduleForm::new_default("/r".into(), AgentType::Claude);
        shell.action_kind = ActionKind::Shell;
        shell.set_trigger_kind(TriggerKind::QuotaPaced);
        assert_eq!(shell.action_kind, ActionKind::NewSession);
    }

    #[test]
    fn orch_edit_prefill_preserves_fields_and_resends_trigger_on_switch() {
        let mut create = orch_form("/r/app");
        create.max_issues = "5".into();
        create.set_trigger_kind(TriggerKind::QuotaPaced);
        create.paced_timezone = "UTC".into();
        let req = create.build_create_request().unwrap();
        let job: ScheduleJob = serde_json::from_value(serde_json::json!({
            "id": "j1",
            "name": req.name,
            "trigger": req.trigger,
            "action": req.action,
            "missedPolicy": "skip",
            "status": "scheduled",
            "createdAt": "2026-01-01T00:00:00Z",
            "updatedAt": "2026-01-01T00:00:00Z"
        }))
        .unwrap();

        let mut form = ScheduleForm::from_job(&job);
        assert_eq!(form.action_kind, ActionKind::Orch);
        assert_eq!(
            (form.cwd.as_str(), form.max_issues.as_str()),
            ("/r/app", "5")
        );
        assert_eq!(form.paced_timezone, "UTC");
        assert_eq!(
            form.build_update_request().unwrap(),
            UpdateScheduleRequest::default()
        );

        form.max_issues = "2".into();
        let patch = form.build_update_request().unwrap();
        assert!(patch.trigger.is_none() && patch.action.is_some());

        form.action_kind = ActionKind::NewSession;
        form.prompt = "go".into();
        assert!(form.build_update_request().is_err());
        form.paced_buckets[0].enabled = true;
        let patch = form.build_update_request().unwrap();
        assert!(patch.trigger.is_some() && patch.action.is_some());

        assert_eq!(format_action_summary(&job.action), "Orch · app (max 5)");
        assert_eq!(format_trigger_summary(&job.trigger), "Quota paced");
        // The timing part keeps showing the next run and never "0 buckets".
        let now = Utc::now();
        let mut job = job;
        job.quota_status = None;
        job.next_run_at = None;
        assert_eq!(format_schedule_subtitle(&job, now), "");
        job.next_run_at = Some((now + chrono::Duration::hours(2)).to_rfc3339());
        assert!(format_schedule_subtitle(&job, now).starts_with("next "));
    }

    #[test]
    fn orch_outcome_styles_and_links() {
        for (raw, label, tone) in [
            ("merged", "Merged", OrchTone::Green),
            ("auto_merge", "Auto-merge", OrchTone::Green),
            ("needs_human", "Needs human", OrchTone::Amber),
            ("parked", "Parked", OrchTone::Amber),
            ("ci_timeout", "CI timeout", OrchTone::Amber),
            ("no_ready_issues", "No ready issues", OrchTone::Neutral),
            ("deferred_locked", "Deferred (locked)", OrchTone::Neutral),
            ("mixed", "Mixed", OrchTone::Neutral),
            ("error", "Error", OrchTone::Red),
            ("review_error", "Review error", OrchTone::Red),
            ("future", "future", OrchTone::Neutral),
        ] {
            assert_eq!(orch_outcome_style(raw), (label, tone));
        }
        assert_eq!(web_url(Some("HTTPS://a/b")), Some("HTTPS://a/b"));
        for bad in [Some("file:///etc"), Some("obsidian://x"), Some(""), None] {
            assert_eq!(web_url(bad), None);
        }
    }

    #[test]
    fn candidate_weekly_shows_reset_and_pace_when_known() {
        let now = DateTime::parse_from_rfc3339("2026-12-14T10:00:00Z")
            .unwrap()
            .with_timezone(&Utc);
        let mut c: QuotaPacedBucketDecision = serde_json::from_value(serde_json::json!({
            "bucket": "claude",
            "eligible": false,
            "weeklyRemaining": 14,
            "weeklyResetsAt": "2026-12-16T21:00:00Z",
            "weeklyPaceRatio": 0.4
        }))
        .unwrap();
        assert_eq!(
            format_candidate_weekly(&c, now).as_deref(),
            Some("week 14% · resets 2d 11h · pace 0.40x")
        );
        c.weekly_resets_at = Some("2026-12-14T09:00:00Z".to_string());
        c.weekly_pace_ratio = None;
        assert_eq!(
            format_candidate_weekly(&c, now).as_deref(),
            Some("week 14%")
        );
    }

    fn sample_issue_worker_job(id: &str) -> ScheduleJob {
        ScheduleJob {
            pending_external_approval: None,
            id: id.into(),
            name: format!("Worker {id}"),
            trigger: ScheduleTrigger::Interval {
                every_ms: 3_600_000,
            },
            action: ScheduleAction::NewSession {
                require_approval_for_external_github: None,
                cwd: "/repo".into(),
                agent: AgentType::Claude,
                prompt: "work".into(),
                model: None,
                effort: None,
                permission_mode: None,
                safe_mode: None,
                worktree: None,
                browser_tools: None,
                disable_skills: None,
                billing_mode: None,
                issue_worker: Some(Box::new(ScheduleIssueWorkerConfig {
                    enabled: Some(true),
                    repo: None,
                    include_labels: None,
                    exclude_labels: None,
                    exclude_keywords: None,
                    exclude_numbers: None,
                    assignee: None,
                    milestone: None,
                    order: None,
                    skip_with_open_pr: None,
                    prompt_template: None,
                    no_issue_retry_ms: None,
                    ..Default::default()
                })),
            },
            missed_policy: ScheduleMissedPolicy::Skip,
            status: ScheduleJobStatus::Scheduled,
            created_at: "2026-12-27T09:00:00Z".into(),
            updated_at: "2026-12-27T09:00:00Z".into(),
            next_run_at: None,
            last_run_at: None,
            last_run_id: None,
            last_error: None,
            quota_status: None,
            run_count: 0,
        }
    }

    fn sample_held_issue(
        issue_number: u64,
        has_unpublished_work: bool,
    ) -> crate::client::HeldIssue {
        crate::client::HeldIssue {
            issue_number,
            issue_title: Some(format!("Issue {issue_number}")),
            item_kind: None,
            run_id: format!("r-{issue_number}"),
            job_id: "a".into(),
            job_name: "Worker a".into(),
            session_id: Some(format!("s-{issue_number}")),
            run_status: ScheduleRunStatus::Completed,
            started_at: 1_700_000_000_000,
            finished_at: Some(1_700_000_120_000),
            reason: crate::client::HeldIssueReason::CompletedWorktree,
            has_unpublished_work,
            releasable: true,
            worktree_path: Some(format!("/tmp/wt-{issue_number}")),
        }
    }

    #[test]
    fn format_relative_epoch_ms_formats_past_and_future() {
        let now = DateTime::parse_from_rfc3339("2026-12-14T10:00:00Z")
            .unwrap()
            .with_timezone(&Utc);
        let past_5m = (now - chrono::Duration::minutes(5)).timestamp_millis();
        let future_2h = (now + chrono::Duration::hours(2)).timestamp_millis();
        assert_eq!(format_relative_epoch_ms(past_5m, now), "5m ago");
        assert_eq!(format_relative_epoch_ms(future_2h, now), "in 2h");
    }

    #[tokio::test]
    async fn held_issues_state_guards_stale_responses_and_handles_release() {
        let mut app = make_test_app();
        app.schedules.upsert_job(sample_issue_worker_job("a"));
        app.schedules.upsert_job(sample_issue_worker_job("b"));
        app.open_schedule_detail("a", DetailTab::Status);
        let gen1 = app.schedules.held_generation;

        // Stale generation is ignored.
        app.handle_schedule_action(ScheduleAppAction::HeldIssuesLoaded {
            job_id: "a".into(),
            generation: gen1.wrapping_sub(1),
            result: Ok(vec![sample_held_issue(99, false)]),
        });
        assert!(app.schedules.held_issues.is_empty());

        // Wrong job is ignored.
        app.handle_schedule_action(ScheduleAppAction::HeldIssuesLoaded {
            job_id: "b".into(),
            generation: gen1,
            result: Ok(vec![sample_held_issue(88, false)]),
        });
        assert!(app.schedules.held_issues.is_empty());

        // Valid response loads items.
        app.handle_schedule_action(ScheduleAppAction::HeldIssuesLoaded {
            job_id: "a".into(),
            generation: gen1,
            result: Ok(vec![sample_held_issue(42, false)]),
        });
        assert_eq!(app.schedules.held_issues.len(), 1);
        assert!(!app.schedules.held_loading);

        // Release bumps generation so an older GET cannot overwrite the POST result.
        app.release_schedule_held_issue("a".into(), 42, false);
        let release_gen = app.schedules.held_generation;
        assert_ne!(release_gen, gen1);
        assert_eq!(app.schedules.releasing_issue, Some(42));
        app.handle_schedule_action(ScheduleAppAction::HeldIssuesLoaded {
            job_id: "a".into(),
            generation: gen1,
            result: Ok(vec![sample_held_issue(77, false)]),
        });
        assert_eq!(app.schedules.held_issues[0].issue_number, 42);

        // 409 unpublished_work_confirmation_required marks item dirty and opens inline confirm.
        app.handle_schedule_action(ScheduleAppAction::HeldIssueReleased {
            job_id: "a".into(),
            generation: release_gen,
            issue_number: 42,
            result: Err(
                crate::client::ReleaseHeldIssueFailure::UnpublishedWorkConfirmationRequired(
                    "dirty".into(),
                ),
            ),
        });
        assert!(app.schedules.releasing_issue.is_none());
        assert_eq!(app.schedules.confirm_release_issue, Some(42));
        assert!(app.schedules.held_issues[0].has_unpublished_work);
        assert!(app.schedules.held_error.is_none());

        // Successful release updates held_issues, clears confirm/releasing, sets notice.
        app.schedules.releasing_issue = Some(42);
        app.handle_schedule_action(ScheduleAppAction::HeldIssueReleased {
            job_id: "a".into(),
            generation: release_gen,
            issue_number: 42,
            result: Ok(crate::client::ReleaseHeldIssueResponse {
                released: true,
                issue_number: 42,
                held_issues: vec![],
            }),
        });
        assert!(app.schedules.held_issues.is_empty());
        assert!(app.schedules.confirm_release_issue.is_none());
        assert!(app.schedules.releasing_issue.is_none());
        assert_eq!(
            app.schedules.notice.as_deref(),
            Some("Released #42. Worktree and branch were kept on disk.")
        );

        // Idempotent release (released: false) shows distinct notice.
        app.schedules.releasing_issue = Some(42);
        app.handle_schedule_action(ScheduleAppAction::HeldIssueReleased {
            job_id: "a".into(),
            generation: release_gen,
            issue_number: 42,
            result: Ok(crate::client::ReleaseHeldIssueResponse {
                released: false,
                issue_number: 42,
                held_issues: vec![],
            }),
        });
        assert_eq!(
            app.schedules.notice.as_deref(),
            Some("#42 was already released.")
        );

        // 409 in_progress sets held_error and clears confirm.
        app.schedules.confirm_release_issue = Some(55);
        app.handle_schedule_action(ScheduleAppAction::HeldIssueReleased {
            job_id: "a".into(),
            generation: release_gen,
            issue_number: 55,
            result: Err(crate::client::ReleaseHeldIssueFailure::InProgress(
                "Run active".into(),
            )),
        });
        assert!(app.schedules.confirm_release_issue.is_none());
        assert_eq!(app.schedules.held_error.as_deref(), Some("Run active"));

        // Switching job clears held issues and confirmation state.
        app.schedules.held_issues = vec![sample_held_issue(12, true)];
        app.schedules.confirm_release_issue = Some(12);
        app.open_schedule_detail("b", DetailTab::Status);
        assert!(app.schedules.held_issues.is_empty());
        assert!(app.schedules.confirm_release_issue.is_none());
        assert_eq!(app.schedules.held_job_id.as_deref(), Some("b"));

        // open_issue_worker_detail_id returns None when the page is closed.
        assert_eq!(app.open_issue_worker_detail_id().as_deref(), Some("b"));
        app.close_schedules_page();
        assert_eq!(app.open_issue_worker_detail_id(), None);

        // open_schedule_run_session clears held issues when closing the page to jump to a chat.
        app.open_schedule_detail("b", DetailTab::Status);
        app.schedules.held_issues = vec![sample_held_issue(13, false)];
        app.schedules.confirm_release_issue = Some(13);
        app.open_schedule_run_session("sess-13".into(), None);
        assert!(app.schedules.held_issues.is_empty());
        assert!(app.schedules.held_job_id.is_none());
        assert!(app.schedules.confirm_release_issue.is_none());
    }

    #[test]
    fn external_approval_flag_follows_the_form() {
        let job_json = |action: serde_json::Value| -> ScheduleJob {
            serde_json::from_value(serde_json::json!({
                "id": "j", "name": "n",
                "trigger": {"kind": "interval", "everyMs": 3600000},
                "action": action,
                "missedPolicy": "skip", "status": "scheduled",
                "createdAt": "t", "updatedAt": "t"
            }))
            .unwrap()
        };
        for action in [
            serde_json::json!({"kind": "new_session", "cwd": "/r", "agent": "claude", "prompt": "p"}),
            serde_json::json!({"kind": "follow_up", "sessionId": "s", "prompt": "p"}),
        ] {
            let mut job = job_json(action);
            assert!(job.pending_external_approval.is_none());
            let mut form = ScheduleForm::from_job(&job);
            assert!(!form.require_approval_for_external_github);

            form.require_approval_for_external_github = true;
            let on = form.build_update_request().unwrap().action.unwrap();
            let json = serde_json::to_value(&on).unwrap();
            assert_eq!(json["requireApprovalForExternalGithub"], true);

            job.action = on;
            let mut form = ScheduleForm::from_job(&job);
            assert!(form.require_approval_for_external_github);
            form.require_approval_for_external_github = false;
            let off = form.build_update_request().unwrap().action.unwrap();
            let json = serde_json::to_value(&off).unwrap();
            assert!(json.get("requireApprovalForExternalGithub").is_none());
        }

        let mut form = ScheduleForm::new_default("/r".into(), AgentType::Claude);
        assert!(!form.require_approval_for_external_github);
        form.require_approval_for_external_github = true;
        form.action_kind = ActionKind::Shell;
        form.shell_command = "ls".into();
        let json = serde_json::to_value(form.build_action().unwrap()).unwrap();
        assert!(json.get("requireApprovalForExternalGithub").is_none());
    }

    #[test]
    fn pending_external_approval_roundtrips() {
        let raw = serde_json::json!({
            "key": "pr:3", "kind": "pr", "number": 3, "title": "t",
            "url": "https://x", "requestedAt": "now"
        });
        let item: PendingExternalApproval = serde_json::from_value(raw.clone()).unwrap();
        assert!(item.author.is_none());
        assert_eq!(serde_json::to_value(&item).unwrap(), raw);
    }
}
