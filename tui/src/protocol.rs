#![allow(dead_code)]

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AgentType {
    Agy,
    Claude,
    Opencode,
    Codex,
    Copilot,
}

impl AgentType {
    pub const ALL: [AgentType; 5] = [
        AgentType::Agy,
        AgentType::Claude,
        AgentType::Opencode,
        AgentType::Codex,
        AgentType::Copilot,
    ];

    /// Next agent in picker order, wrapping around.
    pub fn next(self) -> AgentType {
        let i = Self::ALL.iter().position(|a| *a == self).unwrap_or(0);
        Self::ALL[(i + 1) % Self::ALL.len()]
    }

    /// Previous agent in picker order, wrapping around.
    pub fn prev(self) -> AgentType {
        let i = Self::ALL.iter().position(|a| *a == self).unwrap_or(0);
        Self::ALL[(i + Self::ALL.len() - 1) % Self::ALL.len()]
    }

    /// Parses an agent name (case-insensitive).
    pub fn parse(s: &str) -> Option<AgentType> {
        let s = s.trim().to_lowercase();
        Self::ALL.into_iter().find(|a| a.as_str() == s)
    }

    pub fn as_str(&self) -> &'static str {
        match self {
            AgentType::Agy => "agy",
            AgentType::Claude => "claude",
            AgentType::Opencode => "opencode",
            AgentType::Codex => "codex",
            AgentType::Copilot => "copilot",
        }
    }

    pub fn label(&self) -> &'static str {
        match self {
            AgentType::Agy => "agy",
            AgentType::Claude => "claude",
            AgentType::Opencode => "opencode",
            AgentType::Codex => "codex",
            AgentType::Copilot => "copilot",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ClaudePermissionMode {
    #[serde(rename = "auto")]
    Auto,
    #[serde(rename = "bypassPermissions")]
    BypassPermissions,
    #[serde(rename = "plan")]
    Plan,
}

impl ClaudePermissionMode {
    pub fn label(&self) -> &'static str {
        match self {
            ClaudePermissionMode::Auto => "auto",
            ClaudePermissionMode::BypassPermissions => "bypassPermissions",
            ClaudePermissionMode::Plan => "plan",
        }
    }

    pub const ALL: [ClaudePermissionMode; 3] = [
        ClaudePermissionMode::Auto,
        ClaudePermissionMode::BypassPermissions,
        ClaudePermissionMode::Plan,
    ];
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectInfo {
    pub name: String,
    pub path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationSummary {
    pub id: String,
    pub agent: AgentType,
    pub title: String,
    pub cwd: String,
    /// Original project folder, set only when `cwd` is a worktree.
    #[serde(default)]
    pub project_cwd: Option<String>,
    pub updated_at: String,
    #[serde(default)]
    pub running: bool,
    /// Number of background subagents currently running in this chat.
    #[serde(default)]
    pub running_subagents: u32,
    /// Started by automation (subagent, automated review, headless probe), not by the user.
    #[serde(default)]
    pub automated: bool,
}

/// A worktree session runs in a folder other than its project.
pub fn is_worktree(cwd: &str, project_cwd: Option<&str>) -> bool {
    let trim = |p: &str| p.trim_end_matches(['/', '\\']).to_string();
    project_cwd.is_some_and(|p| !p.is_empty() && trim(p) != trim(cwd))
}

/// Folder to show in labels: the project behind a worktree, else `cwd`.
/// File, terminal and git operations must keep using `cwd`.
pub fn label_path<'a>(cwd: &'a str, project_cwd: Option<&'a str>) -> &'a str {
    match project_cwd {
        Some(p) if is_worktree(cwd, project_cwd) => p,
        _ => cwd,
    }
}

impl ConversationSummary {
    pub fn label_path(&self) -> &str {
        label_path(&self.cwd, self.project_cwd.as_deref())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SubagentStatus {
    Running,
    Done,
    Error,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ActivityKind {
    #[default]
    Subagent,
    Delegation,
    Background,
}

impl<'de> Deserialize<'de> for ActivityKind {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        let s = String::deserialize(deserializer)?;
        Ok(match s.to_ascii_lowercase().as_str() {
            "delegation" => ActivityKind::Delegation,
            "background" => ActivityKind::Background,
            _ => ActivityKind::Subagent,
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActivityToolSummary {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub summary: Option<String>,
    pub status: SubagentStatus,
}

/// A subagent, delegated worker, or background task associated with a session.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubagentInfo {
    pub id: String,
    pub name: String,
    pub status: SubagentStatus,
    #[serde(default)]
    pub kind: Option<ActivityKind>,
    #[serde(default)]
    pub engine: Option<String>,
    #[serde(default)]
    pub tool_use_id: Option<String>,
    #[serde(default)]
    pub activity: Option<String>,
    #[serde(default)]
    pub tool_count: Option<usize>,
    #[serde(default)]
    pub recent_tools: Option<Vec<ActivityToolSummary>>,
    #[serde(default)]
    pub branch: Option<String>,
    #[serde(default)]
    pub changed_files: Option<Vec<String>>,
    #[serde(default)]
    pub summary: Option<String>,
    #[serde(default)]
    pub error: Option<String>,
    pub started_at: String,
    #[serde(default)]
    pub ended_at: Option<String>,
}

impl SubagentInfo {
    pub fn effective_kind(&self) -> ActivityKind {
        self.kind.unwrap_or(ActivityKind::Subagent)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DelegationFinishStatus {
    Done,
    Failed,
    Cancelled,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ToolStatus {
    Running,
    Done,
    Error,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolCallBlock {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub input: Value,
    #[serde(default)]
    pub output: Option<String>,
    pub status: ToolStatus,
    #[serde(default, rename = "parentToolUseId")]
    pub parent_tool_use_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuestionOption {
    pub label: String,
    pub value: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageAttachment {
    pub name: String,
    pub mime_type: String,
    pub data_base64: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MessageRole {
    User,
    Assistant,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum MessagePart {
    Text {
        text: String,
    },
    Tool {
        #[serde(rename = "toolId")]
        tool_id: String,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatMessage {
    pub id: String,
    pub role: MessageRole,
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub images: Option<Vec<ImageAttachment>>,
    #[serde(default)]
    pub thinking: Option<String>,
    #[serde(default)]
    pub tool_calls: Option<Vec<ToolCallBlock>>,
    #[serde(default)]
    pub parts: Option<Vec<MessagePart>>,
    #[serde(default)]
    pub question_options: Option<Vec<QuestionOption>>,
    /// One-line usage summary of the turn that ended with this reply.
    #[serde(default)]
    pub usage: Option<String>,
    /// Prompt-side tokens of the last model call of that turn (current context size).
    #[serde(default)]
    pub context_tokens: Option<u64>,
    /// Context window size of the model, when the agent reports it.
    #[serde(default)]
    pub context_window: Option<u64>,
    /// Who sent a user message (`handoff`: the daemon's note prompt); `None` = the user.
    #[serde(default)]
    pub source: Option<String>,
    #[serde(default)]
    pub created_at: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SessionStatus {
    Running,
    Idle,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum StreamEventPayload {
    #[serde(rename = "session_started", rename_all = "camelCase")]
    SessionStarted {
        session_id: String,
        #[serde(default)]
        conversation_id: Option<String>,
    },
    #[serde(rename = "user_message")]
    UserMessage {
        text: String,
        #[serde(default)]
        images: Option<Vec<ImageAttachment>>,
        /// `user`, `supervisor` or `handoff` (the daemon's note prompt); `None` = user.
        #[serde(default)]
        source: Option<String>,
    },
    #[serde(rename = "text_delta")]
    TextDelta { text: String },
    #[serde(rename = "thinking_delta")]
    ThinkingDelta { text: String },
    #[serde(rename = "tool_use")]
    ToolUse {
        id: String,
        name: String,
        #[serde(default)]
        input: Value,
        #[serde(default, rename = "parentToolUseId")]
        parent_tool_use_id: Option<String>,
    },
    #[serde(rename = "tool_result", rename_all = "camelCase")]
    ToolResult {
        id: String,
        output: String,
        #[serde(default)]
        is_error: Option<bool>,
        #[serde(default, rename = "parentToolUseId")]
        parent_tool_use_id: Option<String>,
    },
    #[serde(rename = "question_options")]
    QuestionOptions { options: Vec<QuestionOption> },
    /// The agent asked the user a question (MCP `ask_user`); answer via the daemon API.
    #[serde(rename = "user_question", rename_all = "camelCase")]
    UserQuestion {
        request_id: String,
        question: String,
        #[serde(default)]
        options: Option<Vec<String>>,
        #[serde(default)]
        multi_select: bool,
        #[serde(default)]
        question_index: Option<u32>,
        #[serde(default)]
        question_total: Option<u32>,
    },
    /// The agent needs a decision before an action; answer via the daemon API.
    #[serde(rename = "approval_requested", rename_all = "camelCase")]
    ApprovalRequested {
        request_id: String,
        #[serde(default)]
        action: String,
        #[serde(default)]
        details: Option<String>,
        #[serde(default)]
        tool: Option<String>,
        #[serde(default)]
        session_grantable: bool,
        #[serde(default)]
        preview: Option<String>,
    },
    /// Live only: never replayed.
    #[serde(rename = "browser_status")]
    BrowserStatus { browser: SessionBrowserStatus },
    /// A pending MCP request was resolved (by any client); dismiss it locally.
    #[serde(rename = "mcp_request_resolved", rename_all = "camelCase")]
    McpRequestResolved {
        request_id: String,
        #[serde(default)]
        outcome: Option<String>,
        #[serde(default)]
        answer: Option<String>,
    },
    #[serde(rename = "turn_complete", rename_all = "camelCase")]
    TurnComplete {
        #[serde(default)]
        conversation_id: Option<String>,
        #[serde(default)]
        cost_usd: Option<f64>,
        #[serde(default)]
        usage: Option<String>,
        #[serde(default)]
        context_tokens: Option<u64>,
        #[serde(default)]
        context_window: Option<u64>,
    },
    #[serde(rename = "error")]
    Error { message: String },
    #[serde(rename = "status_change")]
    StatusChange { status: SessionStatus },
    /// Full list of subagents, replacing the previous one; empty clears it.
    #[serde(rename = "subagents_updated")]
    SubagentsUpdated { subagents: Vec<SubagentInfo> },
    #[serde(rename = "delegation_started", rename_all = "camelCase")]
    DelegationStarted {
        delegation_id: String,
        agent: String,
        task: String,
        branch: String,
        worktree_path: String,
        started_at: String,
    },
    #[serde(rename = "delegation_progress", rename_all = "camelCase")]
    DelegationProgress {
        delegation_id: String,
        activity: String,
    },
    #[serde(rename = "delegation_finished", rename_all = "camelCase")]
    DelegationFinished {
        delegation_id: String,
        status: DelegationFinishStatus,
        #[serde(default)]
        summary: Option<String>,
        #[serde(default)]
        error: Option<String>,
        #[serde(default)]
        changed_files: Vec<String>,
        ended_at: String,
    },
    #[serde(rename = "queue_updated")]
    QueueUpdated {
        #[serde(default)]
        queue: Vec<QueuedMessageItem>,
    },
    #[serde(rename = "side_started")]
    SideStarted { side: Box<SideAgentInfo> },
    #[serde(rename = "side_progress")]
    SideProgress { id: String, output: String },
    #[serde(rename = "side_finished")]
    SideFinished { side: Box<SideAgentInfo> },
    #[serde(rename = "turn_interrupted")]
    TurnInterrupted {
        reason: InterruptionReason,
        at: String,
    },
    /// The daemon proposes continuing in a fresh chat (context is large or the agent asked).
    #[serde(rename = "handoff_suggested", rename_all = "camelCase")]
    HandoffSuggested {
        reason: HandoffReason,
        #[serde(default)]
        context_pct: Option<f64>,
        #[serde(default)]
        note: Option<String>,
    },
    /// The handoff finished: the note was saved and `new_session_id` carries on.
    #[serde(rename = "handoff_completed", rename_all = "camelCase")]
    HandoffCompleted {
        new_session_id: String,
        note_path: String,
        agent: AgentType,
        #[serde(default)]
        model: Option<String>,
    },
    #[serde(rename = "handoff_failed")]
    HandoffFailed { error: String },
    /// Model or effort of the chat changed; absent means the default. Live only.
    #[serde(rename = "session_settings", rename_all = "camelCase")]
    SessionSettings {
        #[serde(default)]
        model: Option<String>,
        #[serde(default)]
        effort: Option<EffortLevel>,
        #[serde(default)]
        effort_pending: bool,
    },
    /// A checkpoint rewind happened (possibly started by another client).
    #[serde(rename = "rewound", rename_all = "camelCase")]
    Rewound {
        seq: u64,
        #[serde(default)]
        conversation_rewound: bool,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum HandoffReason {
    Context,
    Agent,
    #[serde(other)]
    Other,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum HandoffMode {
    Off,
    Ask,
    Auto,
}

impl HandoffMode {
    pub fn label(self) -> &'static str {
        match self {
            Self::Off => "off",
            Self::Ask => "ask",
            Self::Auto => "auto",
        }
    }
}

/// `POST /api/sessions/:id/handoff` body; the result arrives as stream events.
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HandoffRequest {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent: Option<AgentType>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub effort: Option<EffortLevel>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub billing_mode: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    /// What the new chat should do next, appended to the note.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_request: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct HandoffResponse {
    pub status: String,
}

/// `tunnel` field of `GET /api/remote-access` and response of `POST /api/remote-access/tunnel`.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TunnelStatus {
    /// `unsupported` | `not_installed` | `downloading` | `stopped` | `starting` | `publishing` | `ready` | `failed`.
    #[serde(default)]
    pub state: String,
    #[serde(default)]
    pub url: Option<String>,
    #[serde(default)]
    pub error: Option<String>,
    #[serde(default)]
    pub download_bytes: u64,
    #[serde(default)]
    pub downloaded_bytes: u64,
}

/// `GET /api/remote-access` response.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteAccessStatus {
    #[serde(default)]
    pub supported: bool,
    /// `not-installed` | `active` | `inactive` | `external`.
    #[serde(default)]
    pub service: String,
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub tailscale_ip: Option<String>,
    #[serde(default)]
    pub host: String,
    #[serde(default)]
    pub port: u16,
    #[serde(default)]
    pub pairing_uri: Option<String>,
    #[serde(default)]
    pub qr_text: Option<String>,
    #[serde(default)]
    pub apk_url: Option<String>,
    #[serde(default)]
    pub apk_available: bool,
    #[serde(default)]
    pub local_only: bool,
    /// Outer `None`: older daemon without the field; `Some(None)`: unset (Tailscale).
    #[serde(default, deserialize_with = "present")]
    pub address: Option<Option<String>>,
    /// `tailscale` | `custom` | `cloudflare`; `None` on older daemons.
    #[serde(default)]
    pub transport: Option<String>,
    /// Cloudflare quick tunnel state; `None` on older daemons.
    #[serde(default)]
    pub tunnel: Option<TunnelStatus>,
}

fn present<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<Option<String>>, D::Error> {
    Option::<String>::deserialize(d).map(Some)
}

/// `POST /api/remote-access` body changing the address; `None` is sent as `null`.
#[derive(Debug, Clone, Serialize)]
pub struct SetRemoteAddressRequest {
    pub address: Option<String>,
}

/// `202` answer to an address change.
#[derive(Debug, Clone, Copy, Deserialize)]
pub struct SetRemoteAddressResponse {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub restarting: bool,
}

/// `POST /api/remote-access` body changing the transport.
#[derive(Debug, Clone, Serialize)]
pub struct SetRemoteTransportRequest {
    pub transport: String,
}

/// `POST /api/remote-access/tunnel` body.
#[derive(Debug, Clone, Serialize)]
pub struct TunnelActionRequest {
    pub action: String,
}

/// `POST /api/remote-access` body.
#[derive(Debug, Clone, Serialize)]
pub struct SetRemoteAccessRequest {
    pub enabled: bool,
}

/// `GET/PUT /api/handoff/config` response.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HandoffConfigResponse {
    pub mode: HandoffMode,
    pub threshold_pct: f64,
    #[serde(default)]
    pub vault_path: String,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateHandoffConfigRequest {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mode: Option<HandoffMode>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub threshold_pct: Option<u32>,
}

/// One restorable turn, as listed by `GET /api/sessions/:id/checkpoints`.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Checkpoint {
    pub seq: u64,
    #[serde(default)]
    pub created_at: String,
    #[serde(default)]
    pub label: Option<String>,
    #[serde(default)]
    pub files_changed: Option<Vec<String>>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct CheckpointsResponse {
    #[serde(default)]
    pub checkpoints: Vec<Checkpoint>,
}

#[derive(Debug, Clone, Serialize)]
pub struct RewindRequest {
    pub seq: u64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RewindResponse {
    #[serde(default)]
    pub restored_files: Vec<String>,
    #[serde(default)]
    pub conversation_rewound: bool,
    #[serde(default)]
    pub prompt: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueuedMessageItem {
    pub id: String,
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub images: Option<Vec<ImageAttachment>>,
    #[serde(default)]
    pub created_at: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct EnqueueResponse {
    #[serde(default)]
    pub queued: bool,
    #[serde(default)]
    pub item: Option<QueuedMessageItem>,
    #[serde(default)]
    pub queue: Vec<QueuedMessageItem>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct RemoveResponse {
    #[serde(default)]
    pub removed: bool,
    #[serde(default)]
    pub queue: Vec<QueuedMessageItem>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct InterruptSendResponse {
    #[serde(default)]
    pub sent: bool,
    #[serde(default)]
    pub queue: Vec<QueuedMessageItem>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SideAgentStatus {
    Running,
    Done,
    Failed,
    Cancelled,
}

/// A "Send now" message running in a parallel agent next to the session's main turn.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SideAgentInfo {
    pub id: String,
    pub session_id: String,
    pub agent: AgentType,
    #[serde(default)]
    pub text: String,
    pub status: SideAgentStatus,
    pub started_at: String,
    #[serde(default)]
    pub ended_at: Option<String>,
    #[serde(default)]
    pub output: String,
    #[serde(default)]
    pub error: Option<String>,
    #[serde(default)]
    pub isolated: bool,
    #[serde(default)]
    pub branch: Option<String>,
    #[serde(default)]
    pub worktree_path: Option<String>,
    #[serde(default)]
    pub files_changed: Option<u64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SendSideOutcome {
    Started,
    Queued,
    Sent,
}

#[derive(Debug, Clone, Deserialize)]
pub struct SendSideResponse {
    pub outcome: SendSideOutcome,
    #[serde(default)]
    pub side: Option<SideAgentInfo>,
    #[serde(default)]
    pub reason: Option<String>,
    #[serde(default)]
    pub queue: Vec<QueuedMessageItem>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct CancelSideResponse {
    #[serde(default)]
    pub cancelled: bool,
}

#[derive(Debug, Clone, Deserialize)]
pub struct SideDiffResponse {
    #[serde(default)]
    pub diff: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct DiscardSideWorktreeResponse {
    #[serde(default)]
    pub discarded: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum InterruptionReason {
    ProcessExit,
    DaemonRestart,
}

impl InterruptionReason {
    pub fn label(self) -> &'static str {
        match self {
            InterruptionReason::ProcessExit => "agent process exited",
            InterruptionReason::DaemonRestart => "daemon restarted",
        }
    }
}

/// A turn that was cut off because the agent process died or the daemon restarted.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TurnInterruption {
    pub reason: InterruptionReason,
    pub at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SequencedEvent {
    pub seq: u64,
    pub timestamp: String,
    pub event: StreamEventPayload,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum EffortLevel {
    Low,
    Medium,
    High,
    Xhigh,
    Max,
}

impl EffortLevel {
    pub fn as_str(&self) -> &'static str {
        match self {
            EffortLevel::Low => "low",
            EffortLevel::Medium => "medium",
            EffortLevel::High => "high",
            EffortLevel::Xhigh => "xhigh",
            EffortLevel::Max => "max",
        }
    }

    /// Levels offered when the model does not say which ones it accepts.
    pub const DEFAULTS: &'static [Self] = &[Self::Low, Self::Medium, Self::High];
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionItem {
    pub id: String,
    pub name: String,
    pub enabled: bool,
    #[serde(default)]
    pub summary: Option<String>,
    /// `tillr`, `native`, `plugin` or `claude.ai`; absent on older daemons.
    #[serde(default)]
    pub source: Option<String>,
    /// False when the item cannot be toggled (tillr-managed MCPs).
    #[serde(default)]
    pub toggleable: Option<bool>,
    /// Listed but not used by new chats.
    #[serde(default)]
    pub inactive: bool,
    #[serde(default)]
    pub inactive_reason: Option<String>,
    /// tillr-managed MCP server.
    #[serde(default)]
    pub managed: bool,
    /// Toggled for every engine through the shared endpoint.
    #[serde(default)]
    pub shared: bool,
}

/// State of a shared item on one engine.
#[derive(Debug, Clone, Default, Deserialize)]
pub struct SharedExtensionEngineState {
    #[serde(default)]
    pub active: bool,
    /// Why it is not active, or why turning it off has no effect on this engine.
    #[serde(default)]
    pub reason: Option<String>,
}

/// An item available to every engine.
#[derive(Debug, Clone, Default, Deserialize)]
pub struct SharedExtensionItem {
    /// `mcp` or `skill`.
    pub kind: String,
    pub id: String,
    pub name: String,
    pub enabled: bool,
    #[serde(default)]
    pub engines: BTreeMap<String, SharedExtensionEngineState>,
}

/// `GET /api/extensions/shared`
#[derive(Debug, Clone, Default, Deserialize)]
pub struct SharedExtensionsResponse {
    #[serde(default)]
    pub items: Vec<SharedExtensionItem>,
}

/// `POST /api/extensions/shared/toggle`
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ToggleSharedExtensionRequest {
    pub kind: String,
    pub id: String,
    pub enabled: bool,
}

/// `POST /api/skills`
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct CreateSharedSkillRequest {
    pub name: String,
    pub description: String,
    pub instructions: String,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum BrowseKind {
    #[default]
    Skill,
    Mcp,
}

impl BrowseKind {
    pub fn as_str(self) -> &'static str {
        match self {
            BrowseKind::Skill => "skill",
            BrowseKind::Mcp => "mcp",
        }
    }
}

/// One entry of a public catalog. Every text field is untrusted third-party content.
#[derive(Debug, Clone, Default, Deserialize)]
pub struct BrowseItem {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub summary: Option<String>,
    #[serde(default)]
    pub category: Option<String>,
    #[serde(default)]
    pub url: String,
    #[serde(default)]
    pub repo: Option<String>,
    #[serde(default)]
    pub installable: bool,
    #[serde(default)]
    pub installed: bool,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct BrowseSource {
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub url: String,
}

/// `GET /api/browse/:kind`
#[derive(Debug, Clone, Default, Deserialize)]
pub struct BrowseResponse {
    #[serde(default)]
    pub items: Vec<BrowseItem>,
    #[serde(default)]
    pub total: usize,
    #[serde(default)]
    pub source: BrowseSource,
    #[serde(default)]
    pub stale: bool,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct BrowsePreviewSource {
    #[serde(default)]
    pub url: String,
    #[serde(default)]
    pub repo: Option<String>,
    #[serde(default)]
    pub commit: Option<String>,
    #[serde(default)]
    pub path: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct BrowsePreviewFile {
    pub path: String,
    #[serde(default)]
    pub size: u64,
    #[serde(default)]
    pub executable: bool,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct BrowsePreviewVariable {
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub required: bool,
    #[serde(default)]
    pub secret: bool,
    #[serde(default)]
    pub editable: bool,
    #[serde(default)]
    pub default: Option<String>,
    #[serde(default)]
    pub choices: Vec<String>,
}

/// `POST /api/browse/:kind/preview`: everything the user must see before confirming.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowsePreview {
    /// Absent when it cannot be installed.
    #[serde(default)]
    pub preview_id: Option<String>,
    #[serde(default)]
    pub kind: BrowseKind,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub summary: Option<String>,
    #[serde(default)]
    pub source: BrowsePreviewSource,
    #[serde(default)]
    pub destination: Option<String>,
    #[serde(default)]
    pub commands: Vec<String>,
    #[serde(default)]
    pub files: Vec<BrowsePreviewFile>,
    #[serde(default)]
    pub variables: Vec<BrowsePreviewVariable>,
    #[serde(default)]
    pub warnings: Vec<String>,
    #[serde(default)]
    pub blocked: Option<String>,
}

/// `POST /api/browse/:kind/install`
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowseInstallRequest {
    pub preview_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub values: Option<BTreeMap<String, String>>,
    pub confirm: bool,
}

/// `GET /api/extensions/catalog`: MCPs, plugins and skills of one engine.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionsCatalog {
    pub agent: AgentType,
    #[serde(default)]
    pub mcps: Vec<ExtensionItem>,
    #[serde(default)]
    pub plugins: Vec<ExtensionItem>,
    #[serde(default)]
    pub skills: Vec<ExtensionItem>,
}

/// One tillr-managed MCP server (`stdio` with `command`, or `http` with `url`). Secret values in
/// `env` / `headers` come back from the daemon already redacted and are sent back unchanged.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ManagedMcpServer {
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub args: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub env: Option<BTreeMap<String, String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub headers: Option<BTreeMap<String, String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auto_allow: Option<bool>,
    /// `Some(false)` when switched off for every engine.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enabled: Option<bool>,
}

pub type ManagedMcpServers = BTreeMap<String, ManagedMcpServer>;

/// `GET/PUT /api/mcp/servers`: a common set plus per-engine overrides.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct ManagedMcpConfig {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub common: Option<ManagedMcpServers>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub engines: Option<BTreeMap<String, ManagedMcpServers>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionsResponse {
    pub agent: AgentType,
    #[serde(default)]
    pub mcps: Vec<ExtensionItem>,
    #[serde(default)]
    pub plugins: Vec<ExtensionItem>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ToggleExtensionRequest {
    pub agent: AgentType,
    pub kind: String,
    pub id: String,
    pub enabled: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateSessionRequest {
    pub agent: AgentType,
    pub cwd: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub conversation_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub permission_mode: Option<ClaudePermissionMode>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub effort: Option<EffortLevel>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub disable_skills: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub safe_mode: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub chrome: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub enabled_mcps: Option<Vec<String>>,
    /// Run the session in an isolated git worktree (new chats only).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub worktree: Option<bool>,
    /// Source session of a quick carry-over: the new one inherits its approval restrictions.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub handoff_from_session_id: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateSessionResponse {
    pub session_id: String,
    pub agent: AgentType,
    pub cwd: String,
    #[serde(default)]
    pub project_cwd: Option<String>,
    #[serde(default)]
    pub conversation_id: Option<String>,
    pub status: SessionStatus,
    #[serde(default)]
    pub latest_seq: Option<u64>,
    #[serde(default)]
    pub resume_from_seq: Option<u64>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub chrome: Option<bool>,
    #[serde(default)]
    pub effort: Option<EffortLevel>,
    #[serde(default)]
    pub effort_pending: Option<bool>,
    #[serde(default)]
    pub disable_skills: Option<bool>,
    #[serde(default)]
    pub safe_mode: Option<bool>,
    #[serde(default)]
    pub enabled_mcps: Option<Vec<String>>,
    #[serde(default)]
    pub worktree_path: Option<String>,
    #[serde(default)]
    pub worktree_branch: Option<String>,
    #[serde(default)]
    pub queued_messages: Vec<QueuedMessageItem>,
    #[serde(default)]
    pub interrupted: Option<TurnInterruption>,
    #[serde(default)]
    pub subagents: Option<Vec<SubagentInfo>>,
    #[serde(default)]
    pub side_agents: Vec<SideAgentInfo>,
    #[serde(default)]
    pub handoff_from_session_id: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateSessionRequest {
    /// `Some(None)` goes back to the agent's default model.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<Option<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub chrome: Option<bool>,
    /// `Some(None)` goes back to the CLI default effort.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub effort: Option<Option<EffortLevel>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub disable_skills: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub safe_mode: Option<bool>,
    /// `Some(None)` = global default, `Some(Some([]))` = no MCP servers.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub enabled_mcps: Option<Option<Vec<String>>>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionSettingsResponse {
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub chrome: bool,
    #[serde(default)]
    pub effort: Option<EffortLevel>,
    #[serde(default)]
    pub effort_pending: bool,
    #[serde(default)]
    pub disable_skills: bool,
    #[serde(default)]
    pub safe_mode: bool,
    #[serde(default)]
    pub enabled_mcps: Option<Vec<String>>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelOption {
    pub value: String,
    pub label: String,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub group: String,
    /// Effort levels the model accepts; `None` when unknown, empty when not configurable.
    #[serde(default)]
    pub efforts: Option<Vec<EffortLevel>>,
}

/// Label of the "no model selected" entry and chip.
pub const DEFAULT_MODEL_LABEL: &str = "Default";

/// What "no model selected" means for an agent.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DefaultModelInfo {
    /// Ready-to-show line.
    pub description: String,
    /// Listed entry that is the same as the default; pickers hide it.
    #[serde(default)]
    pub equivalent_value: Option<String>,
}

/// Second line of the default entry.
pub fn default_model_description(info: Option<&DefaultModelInfo>) -> &str {
    info.map_or("Chosen by the agent", |d| d.description.as_str())
}

/// Whether a listed model duplicates the default entry; the selected model stays visible.
pub fn hides_model(info: Option<&DefaultModelInfo>, value: &str, current: Option<&str>) -> bool {
    current != Some(value) && info.and_then(|d| d.equivalent_value.as_deref()) == Some(value)
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelsResponse {
    pub agent: AgentType,
    #[serde(default)]
    pub plan: Option<String>,
    pub models: Vec<ModelOption>,
    /// Absent from older daemons.
    #[serde(default)]
    pub default_model: Option<DefaultModelInfo>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SendMessageRequest {
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub images: Option<Vec<ImageAttachment>>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HealthResponse {
    pub ok: bool,
    pub version: String,
    pub projects_root: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuotaBreakdown {
    pub label: String,
    pub five_hour_remaining: Option<f64>,
    pub weekly_remaining: Option<f64>,
    #[serde(default)]
    pub five_hour_resets: Option<String>,
    #[serde(default)]
    pub weekly_resets: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentQuota {
    pub five_hour_remaining: Option<f64>,
    pub weekly_remaining: Option<f64>,
    #[serde(default)]
    pub five_hour_resets: Option<String>,
    #[serde(default)]
    pub weekly_resets: Option<String>,
    #[serde(default)]
    pub secondary: Option<QuotaBreakdown>,
    #[serde(default)]
    pub updated_at: String,
    #[serde(default)]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuotaResponse {
    pub agy: AgentQuota,
    pub claude: AgentQuota,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CpuMetrics {
    pub usage_percent: Option<f64>,
    pub cores: u32,
    pub load_avg: [f64; 3],
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryMetrics {
    pub used_bytes: u64,
    pub total_bytes: u64,
    pub used_percent: f64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TemperatureMetrics {
    pub cpu_c: Option<f64>,
    pub gpu_c: Option<f64>,
    pub nvme_c: Option<f64>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BatteryMetrics {
    pub present: bool,
    pub ac_online: Option<bool>,
    pub status: Option<String>,
    pub capacity_percent: Option<f64>,
    pub power_watts: Option<f64>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PowerMetrics {
    pub current_watts: f64,
    pub apu_watts: Option<f64>,
    pub overhead_watts: f64,
    pub source: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnergyMetrics {
    pub price_per_kwh: f64,
    pub today_key: String,
    pub today_kwh: f64,
    pub today_cost_eur: f64,
    pub today_seconds: u64,
    pub month_key: String,
    pub month_kwh: f64,
    pub month_cost_eur: f64,
    pub month_seconds: u64,
    pub projected_day_cost_eur: f64,
    pub projected_month_cost_eur: f64,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KeepAwakeStatus {
    pub enabled: bool,
    pub active: bool,
    pub supported: bool,
    #[serde(default)]
    pub backend: Option<String>,
    #[serde(default)]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateKeepAwakeRequest {
    pub enabled: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemMetricsResponse {
    pub timestamp: String,
    pub hostname: String,
    pub uptime_seconds: u64,
    pub cpu: CpuMetrics,
    pub memory: MemoryMetrics,
    pub temperatures: TemperatureMetrics,
    pub fan_rpm: Option<u32>,
    pub battery: BatteryMetrics,
    pub power: PowerMetrics,
    pub energy: EnergyMetrics,
    #[serde(default, rename = "keepAwake")]
    pub keep_awake: Option<KeepAwakeStatus>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NotificationKind {
    TurnComplete,
    Error,
    Question,
    ScheduleStarted,
    ScheduleCompleted,
    ScheduleFailed,
}

/// Agent identifier carried on notifications; preserves unknown daemon engines such as `"native"`, `"kimi"`, `"grok"`, or `"mistral"`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum NotificationAgent {
    Known(AgentType),
    Other(String),
}

impl NotificationAgent {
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
}

impl From<AgentType> for NotificationAgent {
    fn from(agent: AgentType) -> Self {
        Self::Known(agent)
    }
}

impl<'de> Deserialize<'de> for NotificationAgent {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let s = String::deserialize(deserializer)?;
        Ok(AgentType::parse(&s)
            .map(Self::Known)
            .unwrap_or(Self::Other(s)))
    }
}

impl Serialize for NotificationAgent {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(self.as_str())
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NotificationItem {
    pub id: String,
    pub session_id: String,
    pub conversation_id: Option<String>,
    #[serde(default)]
    pub schedule_id: Option<String>,
    pub agent: NotificationAgent,
    pub project_name: String,
    #[allow(dead_code)]
    pub cwd: String,
    pub preview: String,
    pub kind: NotificationKind,
    #[allow(dead_code)]
    pub created_at: String,
    pub read: bool,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MarkNotificationsReadRequest {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ids: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub conversation_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub all: Option<bool>,
}

/// One provider API key slot as reported by `GET /api/providers/keys`.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderKeyInfo {
    pub agent: String,
    #[serde(default)]
    pub env_var: String,
    #[serde(default)]
    pub configured: bool,
    /// `config`, `env` or `none`.
    #[serde(default)]
    pub source: String,
    #[serde(default)]
    pub masked_key: Option<String>,
    /// CLI login state reported by the daemon: `logged-in`, `logged-out` or `unknown`.
    #[serde(default)]
    pub cli_login: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ProviderKeysResponse {
    pub keys: Vec<ProviderKeyInfo>,
}

/// Body of `PUT /api/providers/keys/:agent`; `None` serializes as `null` (clears the key).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SetProviderKeyRequest {
    pub api_key: Option<String>,
}

/// Body of `PATCH /api/system/energy`; absent fields are omitted.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateEnergySettingsRequest {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub price_per_kwh: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub overhead_watts: Option<f64>,
    /// `today`, `month` or `all`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reset: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum NotificationStreamEvent {
    Snapshot {
        notifications: Vec<NotificationItem>,
    },
    Created {
        notification: NotificationItem,
    },
    Read {
        ids: Vec<String>,
    },
}

/// Browser grant of one chat (`/api/sessions/:id/browser` and `browser_status`).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SessionBrowserStatus {
    pub available: bool,
    pub unavailable_reason: Option<String>,
    pub enabled: bool,
    pub connected: bool,
    pub active: Option<BrowserActive>,
    pub waiting_for_site: Option<String>,
    pub approvals_required: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct BrowserActive {
    #[serde(default)]
    pub site: Option<String>,
}

/// `decision` of `POST /api/sessions/:id/mcp-requests/:requestId`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ApprovalDecision {
    Approve,
    ApproveSession,
    Deny,
}

#[derive(Debug, Serialize)]
pub struct OpenObsidianRequest {
    pub path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub project: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct OpenObsidianResponse {
    pub uri: String,
    #[serde(default)]
    pub imported: bool,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn project_cwd_labels_worktrees_and_falls_back_to_cwd() {
        let conv = |json: &str| serde_json::from_str::<ConversationSummary>(json).unwrap();
        let worktree = conv(
            r#"{"id":"1","agent":"claude","title":"t","cwd":"/wt/3f2a","projectCwd":"/p/app","updatedAt":"u"}"#,
        );
        assert_eq!(worktree.label_path(), "/p/app");
        let plain = conv(r#"{"id":"1","agent":"claude","title":"t","cwd":"/x","updatedAt":"u"}"#);
        assert_eq!(plain.label_path(), "/x");
        assert!(!is_worktree("/p/app/", Some("/p/app")));
        assert_eq!(label_path("/p/app/", Some("/p/app")), "/p/app/");
        let resp: CreateSessionResponse = serde_json::from_str(
            r#"{"sessionId":"s","agent":"claude","cwd":"/wt/3f2a","projectCwd":"/p/app","status":"idle"}"#,
        )
        .unwrap();
        assert_eq!(resp.project_cwd.as_deref(), Some("/p/app"));
    }

    #[test]
    fn deserializes_optional_context_fields() {
        let ev: StreamEventPayload = serde_json::from_str(
            r#"{"type":"turn_complete","contextTokens":45000,"contextWindow":200000}"#,
        )
        .unwrap();
        match ev {
            StreamEventPayload::TurnComplete {
                context_tokens,
                context_window,
                ..
            } => assert_eq!(
                (context_tokens, context_window),
                (Some(45_000), Some(200_000))
            ),
            other => panic!("unexpected {other:?}"),
        }
        let ev: StreamEventPayload = serde_json::from_str(r#"{"type":"turn_complete"}"#).unwrap();
        assert!(matches!(
            ev,
            StreamEventPayload::TurnComplete {
                context_tokens: None,
                context_window: None,
                ..
            }
        ));
        let m: ChatMessage = serde_json::from_str(
            r#"{"id":"1","role":"assistant","text":"x","contextTokens":7,"createdAt":"t"}"#,
        )
        .unwrap();
        assert_eq!((m.context_tokens, m.context_window), (Some(7), None));
    }

    #[test]
    fn deserializes_conversation_list_with_opencode_and_codex() {
        let json = r#"[
            {"id":"a","agent":"agy","title":"A","cwd":"/x","updatedAt":"t"},
            {"id":"b","agent":"opencode","title":"B","cwd":"/x","updatedAt":"t","running":true,"automated":true},
            {"id":"c","agent":"codex","title":"C","cwd":"/x","updatedAt":"t"}
        ]"#;
        let list: Vec<ConversationSummary> = serde_json::from_str(json).unwrap();
        assert_eq!(list[1].agent, AgentType::Opencode);
        assert_eq!(list[2].agent, AgentType::Codex);
        assert!(!list[0].automated);
        assert!(list[1].automated);
        assert_eq!(AgentType::Opencode.as_str(), "opencode");
        assert_eq!(AgentType::Codex.as_str(), "codex");
        assert_eq!(
            serde_json::to_string(&AgentType::Opencode).unwrap(),
            "\"opencode\""
        );
        assert_eq!(
            serde_json::to_string(&AgentType::Codex).unwrap(),
            "\"codex\""
        );
    }

    #[test]
    fn copilot_parses_and_round_trips() {
        assert_eq!(AgentType::parse("copilot"), Some(AgentType::Copilot));
        assert_eq!(AgentType::parse(" Copilot "), Some(AgentType::Copilot));
        assert_eq!(AgentType::Copilot.as_str(), "copilot");
        assert_eq!(AgentType::Copilot.label(), "copilot");
        assert_eq!(
            serde_json::to_string(&AgentType::Copilot).unwrap(),
            "\"copilot\""
        );
        let a: AgentType = serde_json::from_str("\"copilot\"").unwrap();
        assert_eq!(a, AgentType::Copilot);
    }

    #[test]
    fn deserializes_stream_events() {
        let json = r#"{
            "seq": 4,
            "timestamp": "2026-12-14T22:00:00Z",
            "event": {
                "type": "tool_result",
                "id": "call_1",
                "output": "ok",
                "isError": false
            }
        }"#;
        let ev: SequencedEvent = serde_json::from_str(json).unwrap();
        assert_eq!(ev.seq, 4);
        match ev.event {
            StreamEventPayload::ToolResult {
                id,
                output,
                is_error,
                ..
            } => {
                assert_eq!(id, "call_1");
                assert_eq!(output, "ok");
                assert_eq!(is_error, Some(false));
            }
            other => panic!("Unexpected event: {other:?}"),
        }
    }

    #[test]
    fn deserializes_status_change() {
        let json = r#"{
            "seq": 5,
            "timestamp": "2026-12-14T22:00:01Z",
            "event": { "type": "status_change", "status": "running" }
        }"#;
        let ev: SequencedEvent = serde_json::from_str(json).unwrap();
        assert!(matches!(
            ev.event,
            StreamEventPayload::StatusChange {
                status: SessionStatus::Running
            }
        ));
    }
    #[test]
    fn parses_queue_and_interruption_events_and_session_fields() {
        let json = r#"{"seq":9,"timestamp":"t","event":{"type":"turn_interrupted","reason":"process_exit","at":"x"}}"#;
        let ev: SequencedEvent = serde_json::from_str(json).unwrap();
        assert!(matches!(
            ev.event,
            StreamEventPayload::TurnInterrupted {
                reason: InterruptionReason::ProcessExit,
                ..
            }
        ));
        let json = r#"{"seq":10,"timestamp":"t","event":{"type":"queue_updated","queue":[{"id":"q1","text":"hi","createdAt":"c"}]}}"#;
        let ev: SequencedEvent = serde_json::from_str(json).unwrap();
        match ev.event {
            StreamEventPayload::QueueUpdated { queue } => {
                assert_eq!(queue.len(), 1);
                assert_eq!(queue[0].id, "q1");
                assert_eq!(queue[0].created_at, "c");
            }
            other => panic!("unexpected {other:?}"),
        }
        let resp = r#"{"sessionId":"s","agent":"claude","cwd":"/","status":"idle","interrupted":{"reason":"daemon_restart","at":"x"},"queuedMessages":[{"id":"q","text":"t","createdAt":"c"}]}"#;
        let r: CreateSessionResponse = serde_json::from_str(resp).unwrap();
        assert_eq!(r.queued_messages.len(), 1);
        assert_eq!(
            r.interrupted.unwrap().reason,
            InterruptionReason::DaemonRestart
        );
        let bare = r#"{"sessionId":"s","agent":"claude","cwd":"/","status":"idle"}"#;
        let r: CreateSessionResponse = serde_json::from_str(bare).unwrap();
        assert!(r.queued_messages.is_empty() && r.interrupted.is_none());
    }

    #[test]
    fn update_request_distinguishes_null_from_omitted() {
        let req = UpdateSessionRequest {
            effort: Some(None),
            enabled_mcps: Some(Some(vec![])),
            ..Default::default()
        };
        let v = serde_json::to_value(&req).unwrap();
        assert_eq!(v, serde_json::json!({"effort": null, "enabledMcps": []}));
        let v = serde_json::to_value(UpdateSessionRequest {
            effort: Some(Some(EffortLevel::Xhigh)),
            enabled_mcps: Some(None),
            ..Default::default()
        })
        .unwrap();
        assert_eq!(
            v,
            serde_json::json!({"effort": "xhigh", "enabledMcps": null})
        );
        let v = serde_json::to_value(UpdateSessionRequest::default()).unwrap();
        assert_eq!(v, serde_json::json!({}));
    }

    #[test]
    fn model_option_efforts_parse_as_unknown_empty_or_list() {
        let m: ModelOption = serde_json::from_str(r#"{"value":"a","label":"A"}"#).unwrap();
        assert!(m.efforts.is_none());
        let m: ModelOption =
            serde_json::from_str(r#"{"value":"a","label":"A","efforts":[]}"#).unwrap();
        assert_eq!(m.efforts, Some(vec![]));
        let m: ModelOption =
            serde_json::from_str(r#"{"value":"a","label":"A","efforts":["low","max"]}"#).unwrap();
        assert_eq!(m.efforts, Some(vec![EffortLevel::Low, EffortLevel::Max]));
    }

    #[test]
    fn parses_user_question_and_resolved_events() {
        let q: StreamEventPayload = serde_json::from_str(
            r#"{"type":"user_question","requestId":"r1","question":"Pick?","options":["a","b"]}"#,
        )
        .unwrap();
        assert!(matches!(
            q,
            StreamEventPayload::UserQuestion {
                ref request_id,
                ref options,
                multi_select: false,
                question_index: None,
                question_total: None,
                ..
            } if request_id == "r1" && options.as_deref() == Some(&["a".to_string(), "b".to_string()][..])
        ));
        let q: StreamEventPayload = serde_json::from_str(
            r#"{"type":"user_question","requestId":"r2","question":"?","multiSelect":true,"questionIndex":2,"questionTotal":4}"#,
        )
        .unwrap();
        assert!(matches!(
            q,
            StreamEventPayload::UserQuestion {
                options: None,
                multi_select: true,
                question_index: Some(2),
                question_total: Some(4),
                ..
            }
        ));
        let r: StreamEventPayload = serde_json::from_str(
            r#"{"type":"mcp_request_resolved","requestId":"r1","outcome":"answered","answer":"a"}"#,
        )
        .unwrap();
        assert!(
            matches!(r, StreamEventPayload::McpRequestResolved { ref request_id, .. } if request_id == "r1")
        );
    }

    #[test]
    fn subagents_updated_event_parses() {
        let ev: StreamEventPayload = serde_json::from_str(
            r#"{"type":"subagents_updated","subagents":[
            {"id":"a","name":"Explore","status":"running","activity":"x","startedAt":"2026-01-01T00:00:00Z"},
            {"id":"b","name":"n","status":"error","startedAt":"s","endedAt":"e"}]}"#,
        )
        .unwrap();
        match ev {
            StreamEventPayload::SubagentsUpdated { subagents } => {
                assert_eq!(subagents.len(), 2);
                assert_eq!(subagents[0].status, SubagentStatus::Running);
                assert_eq!(subagents[0].activity.as_deref(), Some("x"));
                assert!(subagents[0].ended_at.is_none());
                assert_eq!(subagents[1].status, SubagentStatus::Error);
            }
            other => panic!("unexpected {other:?}"),
        }
    }

    #[test]
    fn conversation_summary_running_subagents_defaults_to_zero() {
        let a: ConversationSummary = serde_json::from_str(
            r#"{"id":"1","agent":"claude","title":"t","cwd":"/x","updatedAt":"u","runningSubagents":2}"#,
        )
        .unwrap();
        assert_eq!(a.running_subagents, 2);
        let b: ConversationSummary = serde_json::from_str(
            r#"{"id":"1","agent":"claude","title":"t","cwd":"/x","updatedAt":"u"}"#,
        )
        .unwrap();
        assert_eq!(b.running_subagents, 0);
    }

    #[derive(Deserialize)]
    struct HandoffSuggestedProbe {
        reason: HandoffReason,
    }

    #[test]
    fn handoff_events_and_config_parse() {
        let ev: StreamEventPayload = serde_json::from_str(
            r#"{"type":"handoff_suggested","reason":"context","contextPct":72.4}"#,
        )
        .unwrap();
        assert!(matches!(
            ev,
            StreamEventPayload::HandoffSuggested { reason: HandoffReason::Context, context_pct: Some(p), note: None } if p > 72.0
        ));
        let ev: StreamEventPayload = serde_json::from_str(
            r#"{"type":"handoff_completed","newSessionId":"n1","notePath":"/v/handoff.md","agent":"codex","model":"m1"}"#,
        )
        .unwrap();
        assert!(matches!(
            ev,
            StreamEventPayload::HandoffCompleted { ref new_session_id, ref note_path, agent, ref model }
                if new_session_id == "n1" && note_path == "/v/handoff.md"
                    && agent == AgentType::Codex && model.as_deref() == Some("m1")
        ));
        let ev: StreamEventPayload =
            serde_json::from_str(r#"{"type":"handoff_failed","error":"boom"}"#).unwrap();
        assert!(matches!(ev, StreamEventPayload::HandoffFailed { ref error } if error == "boom"));
        let ev: StreamEventPayload =
            serde_json::from_str(r#"{"type":"user_message","text":"x","source":"handoff"}"#)
                .unwrap();
        assert!(matches!(
            ev,
            StreamEventPayload::UserMessage { source: Some(ref s), .. } if s == "handoff"
        ));
        let cfg: HandoffConfigResponse =
            serde_json::from_str(r#"{"mode":"ask","thresholdPct":70,"vaultPath":"/v"}"#).unwrap();
        let r: HandoffSuggestedProbe = serde_json::from_str(r#"{"reason":"zzz"}"#).unwrap();
        assert_eq!(r.reason, HandoffReason::Other);
        assert_eq!((cfg.mode, cfg.threshold_pct), (HandoffMode::Ask, 70.0));
    }

    #[test]
    fn remote_access_status_parses() {
        let s: RemoteAccessStatus = serde_json::from_str(
            r#"{"supported":true,"service":"active","enabled":true,"tailscaleIp":"100.1.1.1","host":"h","port":7777,"pairingUri":"helm://p","qrPng":"x","qrText":"QR","apkUrl":null,"apkAvailable":false,"localOnly":false}"#,
        )
        .unwrap();
        assert_eq!((s.enabled, s.port, s.apk_url), (true, 7777, None));
        assert_eq!(s.tailscale_ip.as_deref(), Some("100.1.1.1"));
    }

    #[test]
    fn remote_access_address_distinguishes_missing_from_null() {
        let parse = |j: &str| {
            serde_json::from_str::<RemoteAccessStatus>(j)
                .unwrap()
                .address
        };
        assert_eq!(parse("{}"), None);
        assert_eq!(parse(r#"{"address":null}"#), Some(None));
        assert_eq!(
            parse(r#"{"address":"https://a.b"}"#),
            Some(Some("https://a.b".into()))
        );
        let body = |address| serde_json::to_string(&SetRemoteAddressRequest { address }).unwrap();
        assert_eq!(body(None), r#"{"address":null}"#);
        assert_eq!(body(Some("x".into())), r#"{"address":"x"}"#);
    }

    #[test]
    fn remote_access_transport_and_tunnel_parse_including_unknowns() {
        let old: RemoteAccessStatus = serde_json::from_str("{}").unwrap();
        assert_eq!(old.transport, None);
        assert_eq!(old.tunnel, None);

        let cur: RemoteAccessStatus = serde_json::from_str(
            r#"{"transport":"cloudflare","tunnel":{"state":"downloading","url":null,"error":"boom","downloadBytes":40733367,"downloadedBytes":1024}}"#,
        )
        .unwrap();
        assert_eq!(cur.transport.as_deref(), Some("cloudflare"));
        assert_eq!(
            cur.tunnel,
            Some(TunnelStatus {
                state: "downloading".into(),
                url: None,
                error: Some("boom".into()),
                download_bytes: 40_733_367,
                downloaded_bytes: 1024,
            })
        );

        let unknown: RemoteAccessStatus = serde_json::from_str(
            r#"{"transport":"carrier-pigeon","tunnel":{"state":"warming-up","url":null,"downloadBytes":0,"downloadedBytes":0}}"#,
        )
        .unwrap();
        assert_eq!(unknown.transport.as_deref(), Some("carrier-pigeon"));
        assert_eq!(unknown.tunnel.unwrap().state, "warming-up");

        assert_eq!(
            serde_json::to_string(&SetRemoteTransportRequest {
                transport: "cloudflare".into()
            })
            .unwrap(),
            r#"{"transport":"cloudflare"}"#
        );
        assert_eq!(
            serde_json::to_string(&TunnelActionRequest {
                action: "install".into()
            })
            .unwrap(),
            r#"{"action":"install"}"#
        );
    }

    #[test]
    fn activity_extended_fields_and_unknown_kind_parse() {
        let s: SubagentInfo = serde_json::from_str(
            r#"{
                "id":"d1",
                "name":"fix auth",
                "status":"running",
                "kind":"delegation",
                "engine":"claude",
                "toolUseId":"tu-1",
                "activity":"Editing auth.ts",
                "toolCount":3,
                "recentTools":[{"id":"t1","name":"Edit","summary":"auth.ts","status":"done"}],
                "branch":"feat/auth",
                "changedFiles":["src/auth.ts"],
                "summary":"All green",
                "error":null,
                "startedAt":"2026-01-01T00:00:00Z"
            }"#,
        )
        .unwrap();
        assert_eq!(s.effective_kind(), ActivityKind::Delegation);
        assert_eq!(s.engine.as_deref(), Some("claude"));
        assert_eq!(s.tool_use_id.as_deref(), Some("tu-1"));
        assert_eq!(s.tool_count, Some(3));
        assert_eq!(s.recent_tools.as_ref().unwrap().len(), 1);
        assert_eq!(s.branch.as_deref(), Some("feat/auth"));
        assert_eq!(s.changed_files.as_ref().unwrap(), &["src/auth.ts"]);
        assert_eq!(s.summary.as_deref(), Some("All green"));

        let fallback: ActivityKind = serde_json::from_str(r#""unknown_kind""#).unwrap();
        assert_eq!(fallback, ActivityKind::Subagent);
    }

    #[test]
    fn parent_tool_use_id_and_delegation_events_parse() {
        let block: ToolCallBlock = serde_json::from_str(
            r#"{"id":"c1","name":"Read","input":{},"status":"done","parentToolUseId":"p1"}"#,
        )
        .unwrap();
        assert_eq!(block.parent_tool_use_id.as_deref(), Some("p1"));

        let tu: StreamEventPayload = serde_json::from_str(
            r#"{"type":"tool_use","id":"c1","name":"Read","input":{},"parentToolUseId":"p1"}"#,
        )
        .unwrap();
        assert!(matches!(
            tu,
            StreamEventPayload::ToolUse { parent_tool_use_id: Some(ref p), .. } if p == "p1"
        ));

        let tr: StreamEventPayload = serde_json::from_str(
            r#"{"type":"tool_result","id":"c1","output":"ok","parentToolUseId":"p1"}"#,
        )
        .unwrap();
        assert!(matches!(
            tr,
            StreamEventPayload::ToolResult { parent_tool_use_id: Some(ref p), .. } if p == "p1"
        ));

        let ds: StreamEventPayload = serde_json::from_str(
            r#"{"type":"delegation_started","delegationId":"d1","agent":"codex","task":"Add tests","branch":"wt/d1","worktreePath":"/tmp/wt","startedAt":"2026-01-01T00:00:00Z"}"#,
        )
        .unwrap();
        assert!(matches!(
            ds,
            StreamEventPayload::DelegationStarted { ref delegation_id, ref agent, .. }
                if delegation_id == "d1" && agent == "codex"
        ));

        let dp: StreamEventPayload = serde_json::from_str(
            r#"{"type":"delegation_progress","delegationId":"d1","activity":"Running cargo test"}"#,
        )
        .unwrap();
        assert!(matches!(
            dp,
            StreamEventPayload::DelegationProgress { ref activity, .. }
                if activity == "Running cargo test"
        ));

        let df: StreamEventPayload = serde_json::from_str(
            r#"{"type":"delegation_finished","delegationId":"d1","status":"done","summary":"Passed","changedFiles":["tui/src/lib.rs"],"endedAt":"2026-01-01T00:01:00Z"}"#,
        )
        .unwrap();
        assert!(matches!(
            df,
            StreamEventPayload::DelegationFinished { status: DelegationFinishStatus::Done, ref changed_files, .. }
                if changed_files == &["tui/src/lib.rs"]
        ));
    }

    #[test]
    fn decodes_side_agent_protocol_and_events() {
        let side_json = r#"{
            "id":"a1b2c3d4e5f6",
            "sessionId":"s1",
            "agent":"claude",
            "text":"run tests",
            "status":"running",
            "startedAt":"2026-12-26T10:00:00Z",
            "output":"ok",
            "isolated":true,
            "branch":"tillr/side-1",
            "worktreePath":"/tmp/wt",
            "filesChanged":3
        }"#;
        let info: SideAgentInfo = serde_json::from_str(side_json).unwrap();
        assert_eq!(info.id, "a1b2c3d4e5f6");
        assert_eq!(info.session_id, "s1");
        assert_eq!(info.status, SideAgentStatus::Running);
        assert!(info.isolated);
        assert_eq!(info.branch.as_deref(), Some("tillr/side-1"));
        assert_eq!(info.files_changed, Some(3));

        let resp_started: SendSideResponse = serde_json::from_str(&format!(
            r#"{{"outcome":"started","side":{side_json},"queue":[]}}"#
        ))
        .unwrap();
        assert_eq!(resp_started.outcome, SendSideOutcome::Started);
        assert!(resp_started.side.is_some());

        let resp_queued: SendSideResponse =
            serde_json::from_str(r#"{"outcome":"queued","reason":"limit reached","queue":[]}"#)
                .unwrap();
        assert_eq!(resp_queued.outcome, SendSideOutcome::Queued);
        assert_eq!(resp_queued.reason.as_deref(), Some("limit reached"));

        let resp_sent: SendSideResponse =
            serde_json::from_str(r#"{"outcome":"sent","queue":[]}"#).unwrap();
        assert_eq!(resp_sent.outcome, SendSideOutcome::Sent);

        let cancel: CancelSideResponse = serde_json::from_str(r#"{"cancelled":true}"#).unwrap();
        assert!(cancel.cancelled);
        let diff: SideDiffResponse = serde_json::from_str(r#"{"diff":"+line"}"#).unwrap();
        assert_eq!(diff.diff, "+line");
        let disc: DiscardSideWorktreeResponse =
            serde_json::from_str(r#"{"discarded":true}"#).unwrap();
        assert!(disc.discarded);

        let sess: CreateSessionResponse = serde_json::from_str(&format!(
            r#"{{"sessionId":"s1","agent":"claude","cwd":"/","status":"running","sideAgents":[{side_json}]}}"#
        ))
        .unwrap();
        assert_eq!(sess.side_agents.len(), 1);

        let ev_started: StreamEventPayload =
            serde_json::from_str(&format!(r#"{{"type":"side_started","side":{side_json}}}"#))
                .unwrap();
        assert!(matches!(ev_started, StreamEventPayload::SideStarted { .. }));
        let ev_prog: StreamEventPayload =
            serde_json::from_str(r#"{"type":"side_progress","id":"a1","output":"chunk"}"#).unwrap();
        assert!(matches!(
            ev_prog,
            StreamEventPayload::SideProgress { ref id, ref output } if id == "a1" && output == "chunk"
        ));
        let ev_fin: StreamEventPayload =
            serde_json::from_str(&format!(r#"{{"type":"side_finished","side":{side_json}}}"#))
                .unwrap();
        assert!(matches!(ev_fin, StreamEventPayload::SideFinished { .. }));
    }
}

#[cfg(test)]
mod default_model_tests {
    use super::*;

    fn parse(extra: &str) -> ModelsResponse {
        serde_json::from_str(&format!(r#"{{"agent":"claude","models":[]{extra}}}"#)).unwrap()
    }

    #[test]
    fn default_model_is_optional_and_camel_case() {
        assert_eq!(parse("").default_model, None);
        let info = parse(
            r#","defaultModel":{"description":"Currently Opus","equivalentValue":"default"}"#,
        )
        .default_model
        .unwrap();
        assert_eq!(info.description, "Currently Opus");
        assert_eq!(info.equivalent_value.as_deref(), Some("default"));
        let info = parse(r#","defaultModel":{"description":"x"}"#).default_model;
        assert_eq!(info.unwrap().equivalent_value, None);
    }

    #[test]
    fn equivalent_entry_is_hidden_unless_selected() {
        let info = DefaultModelInfo {
            description: "d".into(),
            equivalent_value: Some("default".into()),
        };
        assert!(hides_model(Some(&info), "default", None));
        assert!(hides_model(Some(&info), "default", Some("opus")));
        assert!(!hides_model(Some(&info), "default", Some("default")));
        assert!(!hides_model(Some(&info), "opus", None));
        assert!(!hides_model(None, "default", None));
    }

    #[test]
    fn description_falls_back_without_info() {
        assert_eq!(default_model_description(None), "Chosen by the agent");
        let info = DefaultModelInfo {
            description: "Currently X".into(),
            equivalent_value: None,
        };
        assert_eq!(default_model_description(Some(&info)), "Currently X");
    }
}

#[cfg(test)]
mod keep_awake_tests {
    use super::*;

    fn base_system_json() -> serde_json::Value {
        serde_json::json!({
            "timestamp": "t",
            "hostname": "host",
            "uptimeSeconds": 100,
            "cpu": {"usagePercent": 5.0, "cores": 4, "loadAvg": [0.1, 0.2, 0.3]},
            "memory": {"usedBytes": 1000, "totalBytes": 4000, "usedPercent": 25.0},
            "temperatures": {"cpuC": 40.0, "gpuC": null, "nvmeC": null},
            "fanRpm": null,
            "battery": {"present": false, "acOnline": true, "status": "Unknown", "capacityPercent": null, "powerWatts": null},
            "power": {"currentWatts": 10.0, "apuWatts": 4.0, "overheadWatts": 6.0, "source": "est"},
            "energy": {
                "pricePerKwh": 0.25, "todayKey": "d", "todayKwh": 0.1, "todayCostEur": 0.025,
                "todaySeconds": 60, "monthKey": "m", "monthKwh": 1.0, "monthCostEur": 0.25,
                "monthSeconds": 600, "projectedDayCostEur": 0.1, "projectedMonthCostEur": 3.0
            }
        })
    }

    #[test]
    fn system_metrics_deserializes_without_keep_awake() {
        let s: SystemMetricsResponse = serde_json::from_value(base_system_json()).unwrap();
        assert_eq!(s.keep_awake, None);
    }

    #[test]
    fn system_metrics_deserializes_with_keep_awake() {
        let mut val = base_system_json();
        val["keepAwake"] = serde_json::json!({
            "enabled": true,
            "active": true,
            "supported": true,
            "backend": "systemd-inhibit",
            "error": null
        });
        let s: SystemMetricsResponse = serde_json::from_value(val).unwrap();
        assert_eq!(
            s.keep_awake,
            Some(KeepAwakeStatus {
                enabled: true,
                active: true,
                supported: true,
                backend: Some("systemd-inhibit".into()),
                error: None,
            })
        );
    }

    #[test]
    fn update_keep_awake_request_serializes() {
        let json = serde_json::to_value(UpdateKeepAwakeRequest { enabled: false }).unwrap();
        assert_eq!(json, serde_json::json!({ "enabled": false }));
    }
}
