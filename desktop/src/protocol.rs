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
    Kimi,
    Grok,
    Mistral,
    Native,
}

/// All harnesses in the order shown in pickers.
pub const AGENT_ORDER: [AgentType; 9] = [
    AgentType::Agy,
    AgentType::Claude,
    AgentType::Opencode,
    AgentType::Codex,
    AgentType::Copilot,
    AgentType::Kimi,
    AgentType::Grok,
    AgentType::Mistral,
    AgentType::Native,
];

impl AgentType {
    /// Next agent in picker order, wrapping around.
    pub fn next(self) -> AgentType {
        let i = AGENT_ORDER.iter().position(|a| *a == self).unwrap_or(0);
        AGENT_ORDER[(i + 1) % AGENT_ORDER.len()]
    }

    /// Previous agent in picker order, wrapping around.
    pub fn prev(self) -> AgentType {
        let i = AGENT_ORDER.iter().position(|a| *a == self).unwrap_or(0);
        AGENT_ORDER[(i + AGENT_ORDER.len() - 1) % AGENT_ORDER.len()]
    }

    pub fn as_str(&self) -> &'static str {
        match self {
            AgentType::Agy => "agy",
            AgentType::Claude => "claude",
            AgentType::Opencode => "opencode",
            AgentType::Codex => "codex",
            AgentType::Copilot => "copilot",
            AgentType::Kimi => "kimi",
            AgentType::Grok => "grok",
            AgentType::Mistral => "mistral",
            AgentType::Native => "native",
        }
    }

    pub fn label(&self) -> &'static str {
        match self {
            AgentType::Agy => "agy",
            AgentType::Claude => "claude",
            AgentType::Opencode => "opencode",
            AgentType::Codex => "codex",
            AgentType::Copilot => "copilot",
            AgentType::Kimi => "kimi",
            AgentType::Grok => "grok",
            AgentType::Mistral => "mistral",
            AgentType::Native => "native",
        }
    }

    /// Subscription / product one-liner shown as a hint for the agent in pickers.
    pub fn subscription_subtitle(&self) -> &'static str {
        match self {
            AgentType::Agy => "Google Antigravity · Gemini subscription",
            AgentType::Claude => "Claude subscription · Claude Code",
            AgentType::Opencode => "OpenCode free",
            AgentType::Codex => "ChatGPT / OpenAI",
            AgentType::Copilot => "GitHub Copilot",
            AgentType::Kimi => "Kimi Code subscription",
            AgentType::Grok => "Grok Build subscription",
            AgentType::Mistral => "Mistral Vibe subscription",
            AgentType::Native => "API key or local model",
        }
    }
}

#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ProviderKeyInfo {
    pub agent: AgentType,
    pub env_var: String,
    pub configured: bool,
    pub source: String, // "config" | "env" | "none"
    pub masked_key: Option<String>,
    /// CLI login state reported by the daemon: "logged-in" | "logged-out" | "unknown".
    #[serde(default)]
    pub cli_login: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ProviderKeysResponse {
    pub keys: Vec<ProviderKeyInfo>,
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
    pub fn label(&self) -> &'static str {
        match self {
            EffortLevel::Low => "Low",
            EffortLevel::Medium => "Med",
            EffortLevel::High => "High",
            EffortLevel::Xhigh => "XHigh",
            EffortLevel::Max => "Max",
        }
    }

    /// Levels offered when the model does not say which ones it accepts.
    pub const DEFAULTS: &'static [Self] = &[Self::Low, Self::Medium, Self::High];

    /// Next step in the cycle Auto -> lowest -> ... -> highest -> Auto.
    pub fn cycle_next(cur: Option<Self>, efforts: &[Self]) -> Option<Self> {
        match cur {
            None => efforts.first().copied(),
            Some(cur) => {
                let pos = efforts.iter().position(|e| *e == cur)?;
                efforts.get(pos + 1).copied()
            }
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionItem {
    pub id: String,
    pub name: String,
    pub enabled: bool,
    #[serde(default)]
    pub summary: Option<String>,
    /// tillr-managed MCP server (edit/remove instead of toggling).
    #[serde(default)]
    pub managed: bool,
    /// `tillr`, `native`, `plugin` or `claude.ai`; absent on older daemons.
    #[serde(default)]
    pub source: Option<String>,
    #[serde(default)]
    pub inactive: bool,
    #[serde(default)]
    pub toggleable: Option<bool>,
    /// Shared with the other engines; toggled through the shared endpoint.
    #[serde(default)]
    pub shared: bool,
    #[serde(default)]
    pub inactive_reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionsResponse {
    pub agent: AgentType,
    #[serde(default)]
    pub mcps: Vec<ExtensionItem>,
    #[serde(default)]
    pub plugins: Vec<ExtensionItem>,
    /// Skills; absent on older daemons and in `/api/extensions`.
    #[serde(default)]
    pub skills: Vec<ExtensionItem>,
    /// Catalog only: tillr MCP servers replace all of the engine's own ones.
    #[serde(default)]
    pub replaces_native_mcps: bool,
    /// `each`, `all` or `none`; absent on older daemons. Read through `skill_selection()`.
    #[serde(default)]
    pub skill_selection: Option<String>,
}

/// How far skills can be turned off for one chat.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SkillSelection {
    /// One by one.
    Each,
    /// Only all together.
    All,
    None,
}

impl ExtensionsResponse {
    pub fn skill_selection(&self) -> SkillSelection {
        match self.skill_selection.as_deref() {
            Some("each") => SkillSelection::Each,
            Some("none") => SkillSelection::None,
            _ => SkillSelection::All,
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct SharedEngineState {
    pub active: bool,
    /// Why it is inactive, or why turning it off has no effect.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

/// An item available to every engine (`GET /api/extensions/shared`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SharedExtensionItem {
    /// `mcp` or `skill`.
    pub kind: String,
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub summary: Option<String>,
    pub enabled: bool,
    #[serde(default)]
    pub origin: Option<String>,
    /// Keyed by agent id.
    #[serde(default)]
    pub engines: BTreeMap<String, SharedEngineState>,
}

/// Browser grant of one chat: `GET`/`PUT /api/sessions/:id/browser` and `browser_status`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionBrowserStatus {
    /// False when the engine cannot ask for approval.
    pub available: bool,
    #[serde(default)]
    pub unavailable_reason: Option<String>,
    pub enabled: bool,
    /// Chrome is connected to the daemon.
    pub connected: bool,
    /// Set while this chat controls the browser.
    #[serde(default)]
    pub active: Option<BrowserActivity>,
    #[serde(default)]
    pub waiting_for_site: Option<String>,
    #[serde(default)]
    pub approvals_required: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct BrowserActivity {
    /// `None` until a page is open.
    #[serde(default)]
    pub site: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct BrowserExtensionStatus {
    pub connected: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct SharedExtensionsResponse {
    #[serde(default)]
    pub items: Vec<SharedExtensionItem>,
    #[serde(default)]
    pub browser: BrowserExtensionStatus,
}

/// Public catalogs that can be browsed (`/api/browse/:kind`).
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
            Self::Skill => "skill",
            Self::Mcp => "mcp",
        }
    }
}

/// One catalog entry. Every text field is untrusted third-party content.
#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
pub struct BrowseItem {
    /// Opaque: passed back unchanged to the preview call.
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

#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
pub struct BrowseSource {
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub url: String,
}

#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
pub struct BrowseResponse {
    #[serde(default)]
    pub items: Vec<BrowseItem>,
    /// Matches before paging.
    #[serde(default)]
    pub total: u64,
    #[serde(default)]
    pub source: Option<BrowseSource>,
    #[serde(default)]
    pub stale: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
pub struct BrowsePreviewFile {
    pub path: String,
    #[serde(default)]
    pub size: u64,
    #[serde(default)]
    pub executable: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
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

/// Request body for `POST /api/browse/:kind/install`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowseInstallRequest {
    pub preview_id: String,
    pub confirm: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub values: Option<BTreeMap<String, String>>,
}

#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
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

/// Everything the user must see before confirming an install.
#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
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

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ToggleSharedExtensionRequest {
    pub kind: String,
    pub id: String,
    pub enabled: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CreateSharedSkillRequest {
    pub name: String,
    pub description: String,
    pub instructions: String,
}

/// One tillr-managed MCP server (`/api/mcp/servers`); secret values arrive redacted.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum ManagedMcpServer {
    Stdio {
        command: String,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        args: Vec<String>,
        #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
        env: BTreeMap<String, String>,
        #[serde(default, rename = "autoAllow", skip_serializing_if = "is_false")]
        auto_allow: bool,
        /// Only `Some(false)` is stored by the daemon.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        enabled: Option<bool>,
    },
    Http {
        url: String,
        #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
        headers: BTreeMap<String, String>,
        #[serde(default, rename = "autoAllow", skip_serializing_if = "is_false")]
        auto_allow: bool,
        /// Only `Some(false)` is stored by the daemon.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        enabled: Option<bool>,
    },
}

fn is_false(b: &bool) -> bool {
    !*b
}

impl ManagedMcpServer {
    pub fn enabled(&self) -> Option<bool> {
        match self {
            Self::Stdio { enabled, .. } | Self::Http { enabled, .. } => *enabled,
        }
    }

    pub fn set_enabled(&mut self, value: Option<bool>) {
        match self {
            Self::Stdio { enabled, .. } | Self::Http { enabled, .. } => *enabled = value,
        }
    }
}

pub type ManagedMcpServers = BTreeMap<String, ManagedMcpServer>;

/// Common servers plus per-engine overrides (engine key = agent id).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct ManagedMcpConfig {
    #[serde(default)]
    pub common: ManagedMcpServers,
    #[serde(default)]
    pub engines: BTreeMap<String, ManagedMcpServers>,
}

/// Placeholder the daemon returns in place of secret values.
pub const MANAGED_MCP_REDACTED: &str = "********";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ToggleExtensionRequest {
    pub agent: AgentType,
    pub kind: String,
    pub id: String,
    pub enabled: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectInfo {
    pub name: String,
    pub path: String,
    #[serde(default)]
    pub pinned: bool,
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
    /// Number of background shell tasks still running, which may wake the chat later.
    #[serde(default)]
    pub background_tasks: u32,
    /// Started by automation (subagent, automated review, headless probe), not by the user.
    #[serde(default)]
    pub automated: bool,
}

/// Folder to show in labels: the project behind a worktree, else `cwd`.
/// File, terminal and git operations must keep using `cwd`.
pub fn label_path<'a>(cwd: &'a str, project_cwd: Option<&'a str>) -> &'a str {
    project_cwd.filter(|p| !p.is_empty()).unwrap_or(cwd)
}

/// A worktree session runs in a folder other than its project.
pub fn is_worktree(cwd: &str, project_cwd: Option<&str>) -> bool {
    let trim = |p: &str| p.trim_end_matches(['/', '\\']).to_string();
    trim(label_path(cwd, project_cwd)) != trim(cwd)
}

impl ConversationSummary {
    pub fn label_path(&self) -> &str {
        label_path(&self.cwd, self.project_cwd.as_deref())
    }

    pub fn is_worktree(&self) -> bool {
        is_worktree(&self.cwd, self.project_cwd.as_deref())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SubagentStatus {
    Running,
    Done,
    Error,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DelegationStatus {
    Done,
    Failed,
    Cancelled,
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
    pub files_changed: Option<usize>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SendSideOutcome {
    Started,
    Queued,
    Sent,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SendSideResponse {
    pub outcome: SendSideOutcome,
    #[serde(default)]
    pub side: Option<SideAgentInfo>,
    #[serde(default)]
    pub reason: Option<String>,
    #[serde(default)]
    pub queue: Vec<QueuedMessageItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoveQueuedResponse {
    pub removed: bool,
    #[serde(default)]
    pub queue: Vec<QueuedMessageItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CancelSideResponse {
    pub cancelled: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SideDiffResponse {
    pub diff: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DiscardSideWorktreeResponse {
    pub discarded: bool,
}

/// Category of an entry in the unified activity panel.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ActivityKind {
    Delegation,
    Background,
    #[default]
    #[serde(other)]
    Subagent,
}

/// Concise summary of a tool executed by a subagent or background activity.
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
    pub tool_count: Option<u32>,
    #[serde(default)]
    pub recent_tools: Vec<ActivityToolSummary>,
    #[serde(default)]
    pub branch: Option<String>,
    #[serde(default)]
    pub changed_files: Vec<String>,
    #[serde(default)]
    pub summary: Option<String>,
    #[serde(default)]
    pub error: Option<String>,
    pub started_at: String,
    #[serde(default)]
    pub ended_at: Option<String>,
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
    /// Who sent a user message (`handoff` for the daemon's note prompt); absent on history.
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
        /// Who produced the message (`user`, `supervisor`, `handoff`); absent on old daemons.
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
    #[serde(rename = "turn_complete", rename_all = "camelCase")]
    TurnComplete {
        #[serde(default)]
        conversation_id: Option<String>,
        #[serde(default)]
        cost_usd: Option<f64>,
        #[serde(default)]
        usage: Option<String>,
    },
    #[serde(rename = "error")]
    Error { message: String },
    #[serde(rename = "status_change")]
    StatusChange { status: SessionStatus },
    #[serde(rename = "queue_updated")]
    QueueUpdated { queue: Vec<QueuedMessageItem> },
    /// Full list of subagents, replacing the previous one; empty clears it.
    #[serde(rename = "subagents_updated")]
    SubagentsUpdated { subagents: Vec<SubagentInfo> },
    /// A parallel "Send now" side agent started.
    #[serde(rename = "side_started")]
    SideStarted { side: SideAgentInfo },
    /// Cumulative reply text from a running side agent.
    #[serde(rename = "side_progress")]
    SideProgress { id: String, output: String },
    /// A parallel side agent settled.
    #[serde(rename = "side_finished")]
    SideFinished { side: SideAgentInfo },
    /// The running turn ended without completing; cleared by the next `user_message`.
    #[serde(rename = "turn_interrupted")]
    TurnInterrupted {
        reason: InterruptionReason,
        at: String,
    },
    /// A checkpoint rewind finished (possibly from another client).
    #[serde(rename = "rewound", rename_all = "camelCase")]
    Rewound {
        seq: u64,
        conversation_rewound: bool,
    },
    /// Cross-agent delegation started on this session.
    #[serde(rename = "delegation_started", rename_all = "camelCase")]
    DelegationStarted {
        delegation_id: String,
        agent: AgentType,
        task: String,
        branch: String,
        worktree_path: String,
        started_at: String,
    },
    /// Last-activity line of a running delegation (throttled).
    #[serde(rename = "delegation_progress", rename_all = "camelCase")]
    DelegationProgress {
        delegation_id: String,
        activity: String,
    },
    /// A delegation finished; only the returned summary is exposed, never the transcript.
    #[serde(rename = "delegation_finished", rename_all = "camelCase")]
    DelegationFinished {
        delegation_id: String,
        status: DelegationStatus,
        #[serde(default)]
        summary: Option<String>,
        #[serde(default)]
        error: Option<String>,
        #[serde(default)]
        changed_files: Vec<String>,
        ended_at: String,
    },
    /// The permission engine is blocked waiting for the user's answer.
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
        session_grantable: Option<bool>,
        /// Short preview of the tool input (command, file path, URL, query) from the daemon.
        #[serde(default)]
        preview: Option<String>,
    },
    /// The agent asked the user a question and is blocked until it is answered.
    #[serde(rename = "user_question", rename_all = "camelCase")]
    UserQuestion {
        request_id: String,
        #[serde(default)]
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
    /// A pending request was closed (answered anywhere, timed out or cancelled).
    #[serde(rename = "mcp_request_resolved", rename_all = "camelCase")]
    McpRequestResolved {
        request_id: String,
        #[serde(default)]
        outcome: McpOutcome,
        #[serde(default)]
        answer: Option<String>,
        #[serde(default)]
        reason: Option<String>,
        #[serde(default)]
        scope: Option<String>,
    },
    /// The daemon (or the agent) proposes continuing in a fresh chat.
    #[serde(rename = "handoff_suggested", rename_all = "camelCase")]
    HandoffSuggested {
        reason: HandoffReason,
        #[serde(default)]
        context_pct: Option<f64>,
        #[serde(default)]
        note: Option<String>,
    },
    /// A daemon-driven handoff finished: the note was saved and a new session exists.
    #[serde(rename = "handoff_completed", rename_all = "camelCase")]
    HandoffCompleted {
        new_session_id: String,
        note_path: String,
        /// Engine and model the daemon started the new session with.
        #[serde(default)]
        agent: Option<AgentType>,
        #[serde(default)]
        model: Option<String>,
    },
    #[serde(rename = "handoff_failed")]
    HandoffFailed { error: String },
    /// Browser grant of the chat changed. Live only: never replayed.
    #[serde(rename = "browser_status")]
    BrowserStatus { browser: SessionBrowserStatus },
    /// Model or effort changed; absent means the default. Live only.
    #[serde(rename = "session_settings")]
    SessionSettings {
        #[serde(default)]
        model: Option<String>,
        #[serde(default)]
        effort: Option<EffortLevel>,
        #[serde(default, rename = "effortPending")]
        effort_pending: bool,
    },
    #[serde(other)]
    Unknown,
}

/// Why a handoff was suggested; unknown values must not break the stream.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum HandoffReason {
    Context,
    Agent,
    #[serde(other)]
    #[default]
    Other,
}

/// Local speech models offered for dictation: `base` is faster, `small` is more accurate.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum TranscriptionModel {
    Base,
    Small,
}

#[derive(Debug, Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum TranscriptionState {
    Unsupported,
    NotInstalled,
    Downloading,
    Ready,
    Failed,
    #[serde(other)]
    Unknown,
}

/// `GET /api/transcription`.
#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptionInfo {
    pub model: TranscriptionModel,
    /// `auto` or a two-letter Whisper language code.
    pub language: String,
    pub state: TranscriptionState,
    pub download_bytes: u64,
    pub downloaded_bytes: u64,
    #[serde(default)]
    pub error: Option<String>,
    /// Longest clip accepted by `POST /api/transcribe`.
    pub max_duration_sec: u64,
    #[serde(default)]
    pub auto_send: bool,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateTranscriptionConfigRequest {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<TranscriptionModel>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub language: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub auto_send: Option<bool>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct TranscribeResponse {
    pub text: String,
}

/// Auto-handoff mode (`GET/PUT /api/handoff/config`).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum HandoffMode {
    Off,
    #[default]
    Ask,
    Auto,
}

impl HandoffMode {
    pub const ALL: [HandoffMode; 3] = [HandoffMode::Off, HandoffMode::Ask, HandoffMode::Auto];

    pub fn label(self) -> &'static str {
        match self {
            HandoffMode::Off => "Off",
            HandoffMode::Ask => "Ask",
            HandoffMode::Auto => "Auto",
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HandoffConfigInfo {
    pub mode: HandoffMode,
    pub threshold_pct: f64,
    #[serde(default)]
    pub vault_path: String,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateHandoffConfigRequest {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mode: Option<HandoffMode>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub threshold_pct: Option<u32>,
}

/// Body of `POST /api/sessions/:id/handoff`.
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
    pub billing_mode: Option<NativeBillingMode>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    /// What the new chat should do next, appended to the note (max 20000 characters).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_request: Option<String>,
}

/// How a pending request ended; unknown values must not break the stream.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum McpOutcome {
    Approved,
    Denied,
    Answered,
    Timeout,
    Cancelled,
    #[serde(other)]
    #[default]
    Other,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum InterruptionReason {
    ProcessExit,
    DaemonRestart,
}

impl InterruptionReason {
    pub fn explanation(self) -> &'static str {
        match self {
            InterruptionReason::ProcessExit => "The agent process stopped before finishing.",
            InterruptionReason::DaemonRestart => "The daemon restarted before the agent finished.",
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

/// How the native agent loop is paid for: an OpenAI-compatible API with the user's key,
/// or a local endpoint (Ollama/vLLM) with no key.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum NativeBillingMode {
    ApiKey,
    Local,
}

impl NativeBillingMode {
    pub fn as_str(self) -> &'static str {
        match self {
            NativeBillingMode::ApiKey => "api-key",
            NativeBillingMode::Local => "local",
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            NativeBillingMode::ApiKey => "API key",
            NativeBillingMode::Local => "Local",
        }
    }

    pub fn other(self) -> Self {
        match self {
            NativeBillingMode::ApiKey => NativeBillingMode::Local,
            NativeBillingMode::Local => NativeBillingMode::ApiKey,
        }
    }
}

/// Effective native agent settings (`GET /api/native/config`). Never carries the API key.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeConfigInfo {
    pub billing_mode: NativeBillingMode,
    #[serde(default)]
    pub base_url: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub local_base_url: Option<String>,
    #[serde(default)]
    pub local_model: Option<String>,
}

/// Partial native config update. `None` omits the field; `Some(None)` sends `null` (reset).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateNativeConfigRequest {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub billing_mode: Option<NativeBillingMode>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base_url: Option<Option<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<Option<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub local_base_url: Option<Option<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub local_model: Option<Option<String>>,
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
    pub disabled_skill_ids: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub safe_mode: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub chrome: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub enabled_mcps: Option<Vec<String>>,
    /// Run the session in an isolated Git worktree (new chats only).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub worktree: Option<bool>,
    /// Native agent only: billing mode for this session (`None` = daemon default).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub billing_mode: Option<NativeBillingMode>,
    /// Session this one continues (handoff), so it inherits its approval restrictions.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub handoff_from_session_id: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateSessionResponse {
    pub session_id: String,
    /// Session this one continues, when created by a handoff.
    #[serde(default)]
    pub handoff_from_session_id: Option<String>,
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
    /// Set when the last turn of this conversation was cut off and no newer turn started.
    #[serde(default)]
    pub interrupted: Option<TurnInterruption>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub chrome: Option<bool>,
    #[serde(default)]
    pub effort: Option<EffortLevel>,
    #[serde(default)]
    pub effort_pending: bool,
    #[serde(default)]
    pub disable_skills: Option<bool>,
    #[serde(default)]
    pub disabled_skill_ids: Option<Vec<String>>,
    #[serde(default)]
    pub safe_mode: Option<bool>,
    #[serde(default)]
    pub enabled_mcps: Option<Vec<String>>,
    #[serde(default)]
    pub worktree_path: Option<String>,
    #[serde(default)]
    pub worktree_branch: Option<String>,
    #[serde(default)]
    pub queued_messages: Option<Vec<QueuedMessageItem>>,
    #[serde(default)]
    pub subagents: Option<Vec<SubagentInfo>>,
    #[serde(default)]
    pub side_agents: Vec<SideAgentInfo>,
    /// Native agent only: billing mode the session runs with.
    #[serde(default)]
    pub billing_mode: Option<NativeBillingMode>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointItem {
    pub seq: u64,
    #[serde(default)]
    pub created_at: String,
    #[serde(default)]
    pub label: Option<String>,
    #[serde(default)]
    pub files_changed: Option<Vec<String>>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ListCheckpointsResponse {
    pub checkpoints: Vec<CheckpointItem>,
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
    #[serde(default)]
    pub safety_ref: String,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateSessionRequest {
    /// `Some(None)` goes back to the agent's default model.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<Option<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub chrome: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub effort: Option<Option<EffortLevel>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub disable_skills: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub safe_mode: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub enabled_mcps: Option<Option<Vec<String>>>,
    /// `Some(None)` clears the per-chat skill selection.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub disabled_skill_ids: Option<Option<Vec<String>>>,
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
    pub disabled_skill_ids: Option<Vec<String>>,
    #[serde(default)]
    pub safe_mode: bool,
    #[serde(default)]
    pub enabled_mcps: Option<Vec<String>>,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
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
    /// Neutral "General" folder (absent on older daemons).
    #[serde(default)]
    pub general_dir: Option<String>,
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

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecRequest {
    pub cwd: String,
    pub command: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecResponse {
    pub stdout: String,
    pub stderr: String,
    pub exit_code: i32,
    pub duration_ms: u64,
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

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateEnergySettingsRequest {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub price_per_kwh: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub overhead_watts: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reset: Option<String>,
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

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NotificationItem {
    pub id: String,
    pub session_id: String,
    pub conversation_id: Option<String>,
    #[serde(default)]
    pub schedule_id: Option<String>,
    pub agent: AgentType,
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

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenObsidianRequest {
    pub path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub project: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenObsidianResponse {
    pub uri: String,
    pub vault: String,
    pub vault_file: String,
    pub imported: bool,
}

#[cfg(test)]
mod tests {
    #[test]
    fn handoff_events_parse() {
        let ev: SequencedEvent = serde_json::from_str(
            r#"{"seq":1,"timestamp":"t","event":{"type":"handoff_suggested","reason":"context","contextPct":81.5}}"#,
        )
        .unwrap();
        assert!(matches!(
            ev.event,
            StreamEventPayload::HandoffSuggested {
                reason: HandoffReason::Context,
                context_pct: Some(_),
                note: None
            }
        ));
        let ev: SequencedEvent = serde_json::from_str(
            r#"{"seq":2,"timestamp":"t","event":{"type":"handoff_completed","newSessionId":"n","notePath":"/p.md","agent":"codex","model":"m"}}"#,
        )
        .unwrap();
        assert!(matches!(
            ev.event,
            StreamEventPayload::HandoffCompleted { ref new_session_id, agent: Some(AgentType::Codex), ref model, .. }
                if new_session_id == "n" && model.as_deref() == Some("m")
        ));
        let ev: SequencedEvent = serde_json::from_str(
            r#"{"seq":3,"timestamp":"t","event":{"type":"handoff_failed","error":"x"}}"#,
        )
        .unwrap();
        assert!(matches!(ev.event, StreamEventPayload::HandoffFailed { .. }));
        let ev: SequencedEvent = serde_json::from_str(
            r#"{"seq":4,"timestamp":"t","event":{"type":"user_message","text":"n","source":"handoff"}}"#,
        )
        .unwrap();
        assert!(matches!(
            ev.event,
            StreamEventPayload::UserMessage { source: Some(ref s), .. } if s == "handoff"
        ));
    }

    #[test]
    fn handoff_request_and_config_serialize() {
        let req = HandoffRequest {
            agent: Some(AgentType::Codex),
            model: Some("m".into()),
            ..Default::default()
        };
        assert_eq!(
            serde_json::to_value(&req).unwrap(),
            serde_json::json!({"agent":"codex","model":"m"})
        );
        let req = HandoffRequest {
            next_request: Some("add tests".into()),
            ..Default::default()
        };
        assert_eq!(
            serde_json::to_value(&req).unwrap(),
            serde_json::json!({"nextRequest":"add tests"})
        );
        let cfg: HandoffConfigInfo =
            serde_json::from_str(r#"{"mode":"ask","thresholdPct":75,"vaultPath":"/v"}"#).unwrap();
        assert_eq!(cfg.mode, HandoffMode::Ask);
        let up = UpdateHandoffConfigRequest {
            mode: Some(HandoffMode::Auto),
            threshold_pct: None,
        };
        assert_eq!(
            serde_json::to_value(&up).unwrap(),
            serde_json::json!({"mode":"auto"})
        );
    }

    #[test]
    fn create_session_request_omits_missing_handoff_source() {
        let mut req: CreateSessionRequest = CreateSessionRequest {
            agent: AgentType::Codex,
            cwd: "/x".into(),
            conversation_id: None,
            permission_mode: None,
            model: None,
            effort: None,
            disable_skills: None,
            disabled_skill_ids: None,
            safe_mode: None,
            chrome: None,
            enabled_mcps: None,
            worktree: None,
            billing_mode: None,
            handoff_from_session_id: None,
        };
        assert_eq!(
            serde_json::to_value(&req).unwrap(),
            serde_json::json!({"agent":"codex","cwd":"/x"})
        );
        req.handoff_from_session_id = Some("s1".into());
        assert_eq!(
            serde_json::to_value(&req).unwrap(),
            serde_json::json!({"agent":"codex","cwd":"/x","handoffFromSessionId":"s1"})
        );
    }

    #[test]
    fn rewound_event_and_checkpoint_responses_parse() {
        let json = r#"{"seq":5,"timestamp":"t","event":{"type":"rewound","seq":42,"conversationRewound":true}}"#;
        let ev: SequencedEvent = serde_json::from_str(json).unwrap();
        assert!(matches!(
            ev.event,
            StreamEventPayload::Rewound {
                seq: 42,
                conversation_rewound: true
            }
        ));
        let list: ListCheckpointsResponse = serde_json::from_str(
            r#"{"checkpoints":[{"seq":3,"createdAt":"2026-01-01T00:00:00Z","label":"hi","filesChanged":["a.rs"]},{"seq":7,"createdAt":"x"}]}"#,
        )
        .unwrap();
        assert_eq!(list.checkpoints.len(), 2);
        assert_eq!(
            list.checkpoints[0].files_changed.as_deref().unwrap(),
            ["a.rs"]
        );
        assert!(list.checkpoints[1].label.is_none());
        let r: RewindResponse = serde_json::from_str(
            r#"{"restoredFiles":["a.rs"],"conversationRewound":false,"prompt":"p","safetyRef":"r"}"#,
        )
        .unwrap();
        assert_eq!(r.restored_files, ["a.rs"]);
        assert!(!r.conversation_rewound);
        let c: CreateSessionResponse = serde_json::from_str(
            r#"{"sessionId":"s","agent":"claude","cwd":"/","status":"idle","worktreePath":"/w","worktreeBranch":"helm/ab12cd"}"#,
        )
        .unwrap();
        assert_eq!(c.worktree_branch.as_deref(), Some("helm/ab12cd"));
        assert_eq!(c.worktree_path.as_deref(), Some("/w"));
    }

    #[test]
    fn turn_interrupted_event_and_session_response_parse() {
        let json = r#"{"seq":9,"timestamp":"t","event":{"type":"turn_interrupted","reason":"daemon_restart","at":"2026-01-01T00:00:00Z"}}"#;
        let ev: SequencedEvent = serde_json::from_str(json).unwrap();
        match ev.event {
            StreamEventPayload::TurnInterrupted { reason, at } => {
                assert_eq!(reason, InterruptionReason::DaemonRestart);
                assert_eq!(at, "2026-01-01T00:00:00Z");
            }
            other => panic!("unexpected event {other:?}"),
        }
        let resp: CreateSessionResponse = serde_json::from_str(
            r#"{"sessionId":"s","agent":"claude","cwd":"/","status":"idle","interrupted":{"reason":"process_exit","at":"x"}}"#,
        )
        .unwrap();
        assert_eq!(
            resp.interrupted.unwrap().reason,
            InterruptionReason::ProcessExit
        );
    }

    #[test]
    fn subagents_updated_event_parses_with_and_without_optionals() {
        let json = r#"{"seq":3,"timestamp":"t","event":{"type":"subagents_updated","subagents":[
            {"id":"a","name":"Explore","status":"running","activity":"Running cargo build","startedAt":"2026-01-01T00:00:00Z"},
            {"id":"b","name":"Fix","status":"error","startedAt":"2026-01-01T00:00:00Z","endedAt":"2026-01-01T00:01:00Z"}]}}"#;
        let ev: SequencedEvent = serde_json::from_str(json).unwrap();
        match ev.event {
            StreamEventPayload::SubagentsUpdated { subagents } => {
                assert_eq!(subagents.len(), 2);
                assert_eq!(subagents[0].status, SubagentStatus::Running);
                assert_eq!(
                    subagents[0].activity.as_deref(),
                    Some("Running cargo build")
                );
                assert!(subagents[0].ended_at.is_none());
                assert_eq!(subagents[1].status, SubagentStatus::Error);
                assert!(subagents[1].activity.is_none());
                assert!(subagents[1].ended_at.is_some());
            }
            other => panic!("unexpected {other:?}"),
        }
    }

    #[test]
    fn subagents_updated_parses_unified_activity_fields_and_unknown_kind() {
        let json = r#"{"seq":4,"timestamp":"t","event":{"type":"subagents_updated","subagents":[
            {
                "id":"w1",
                "name":"Fix tests",
                "status":"running",
                "kind":"delegation",
                "engine":"claude",
                "toolUseId":"tu-1",
                "activity":"Running cargo test",
                "toolCount":3,
                "recentTools":[
                    {"id":"rt-1","name":"Bash","summary":"cargo test","status":"running"},
                    {"id":"rt-2","name":"Read","status":"done"}
                ],
                "branch":"feat/x",
                "changedFiles":["a.rs","b.rs"],
                "summary":"partial",
                "error":null,
                "startedAt":"2026-01-01T00:00:00Z"
            },
            {
                "id":"u1",
                "name":"Future",
                "status":"done",
                "kind":"something_new",
                "startedAt":"2026-01-01T00:00:00Z",
                "endedAt":"2026-01-01T00:00:10Z"
            }
        ]}}"#;
        let ev: SequencedEvent = serde_json::from_str(json).unwrap();
        match ev.event {
            StreamEventPayload::SubagentsUpdated { subagents } => {
                assert_eq!(subagents.len(), 2);
                let w = &subagents[0];
                assert_eq!(w.kind, Some(ActivityKind::Delegation));
                assert_eq!(w.engine.as_deref(), Some("claude"));
                assert_eq!(w.tool_use_id.as_deref(), Some("tu-1"));
                assert_eq!(w.tool_count, Some(3));
                assert_eq!(w.recent_tools.len(), 2);
                assert_eq!(w.recent_tools[0].summary.as_deref(), Some("cargo test"));
                assert_eq!(w.recent_tools[0].status, SubagentStatus::Running);
                assert!(w.recent_tools[1].summary.is_none());
                assert_eq!(w.branch.as_deref(), Some("feat/x"));
                assert_eq!(w.changed_files, vec!["a.rs", "b.rs"]);
                assert_eq!(w.summary.as_deref(), Some("partial"));
                assert!(w.error.is_none());
                assert_eq!(subagents[1].kind, Some(ActivityKind::Subagent));
                assert!(subagents[1].recent_tools.is_empty());
                assert!(subagents[1].changed_files.is_empty());
            }
            other => panic!("unexpected {other:?}"),
        }
    }

    #[test]
    fn tool_events_and_blocks_parse_parent_tool_use_id() {
        let use_ev: SequencedEvent = serde_json::from_str(
            r#"{"seq":1,"timestamp":"t","event":{"type":"tool_use","id":"c1","name":"Read","input":{"path":"a.rs"},"parentToolUseId":"p1"}}"#,
        )
        .unwrap();
        match use_ev.event {
            StreamEventPayload::ToolUse {
                parent_tool_use_id, ..
            } => assert_eq!(parent_tool_use_id.as_deref(), Some("p1")),
            other => panic!("unexpected {other:?}"),
        }

        let res_ev: SequencedEvent = serde_json::from_str(
            r#"{"seq":2,"timestamp":"t","event":{"type":"tool_result","id":"c1","output":"ok","parentToolUseId":"p1"}}"#,
        )
        .unwrap();
        match res_ev.event {
            StreamEventPayload::ToolResult {
                parent_tool_use_id, ..
            } => assert_eq!(parent_tool_use_id.as_deref(), Some("p1")),
            other => panic!("unexpected {other:?}"),
        }

        let block: ToolCallBlock = serde_json::from_str(
            r#"{"id":"c1","name":"Read","input":{},"status":"done","parentToolUseId":"p1"}"#,
        )
        .unwrap();
        assert_eq!(block.parent_tool_use_id.as_deref(), Some("p1"));
    }

    #[test]
    fn conversation_summary_running_subagents_defaults_to_zero() {
        let a: ConversationSummary = serde_json::from_str(
            r#"{"id":"1","agent":"claude","title":"t","cwd":"/x","updatedAt":"u","running":true,"runningSubagents":2}"#,
        )
        .unwrap();
        assert_eq!(a.running_subagents, 2);
        assert_eq!(a.background_tasks, 0);
        let b: ConversationSummary = serde_json::from_str(
            r#"{"id":"1","agent":"claude","title":"t","cwd":"/x","updatedAt":"u"}"#,
        )
        .unwrap();
        assert_eq!(b.running_subagents, 0);
    }

    use super::*;

    #[test]
    fn project_cwd_labels_worktrees_and_falls_back_to_cwd() {
        let conv = |json: &str| serde_json::from_str::<ConversationSummary>(json).unwrap();
        let worktree = conv(
            r#"{"id":"1","agent":"claude","title":"t","cwd":"/wt/3f2a","projectCwd":"/p/app","updatedAt":"u"}"#,
        );
        assert_eq!(worktree.label_path(), "/p/app");
        assert!(worktree.is_worktree());
        let plain = conv(r#"{"id":"1","agent":"claude","title":"t","cwd":"/x","updatedAt":"u"}"#);
        assert_eq!(plain.label_path(), "/x");
        assert!(!plain.is_worktree());
        assert!(!is_worktree("/p/app/", Some("/p/app")));
        let resp: CreateSessionResponse = serde_json::from_str(
            r#"{"sessionId":"s","agent":"claude","cwd":"/wt/3f2a","projectCwd":"/p/app","status":"idle"}"#,
        )
        .unwrap();
        assert_eq!(resp.project_cwd.as_deref(), Some("/p/app"));
    }

    #[test]
    fn unknown_stream_events_are_ignored_compatibly() {
        let event: SequencedEvent = serde_json::from_str(
            r#"{"seq":1,"timestamp":"t","event":{"type":"future_event","payload":42}}"#,
        )
        .unwrap();
        assert!(matches!(event.event, StreamEventPayload::Unknown));
    }

    #[test]
    fn deserializes_browser_status_events() {
        let event: SequencedEvent = serde_json::from_str(
            r#"{"seq":1,"timestamp":"t","event":{"type":"browser_status","browser":{"available":true,"enabled":true,"connected":true,"active":{"site":null},"waitingForSite":"example.com","approvalsRequired":true}}}"#,
        )
        .unwrap();
        let StreamEventPayload::BrowserStatus { browser } = event.event else {
            panic!("expected browser_status");
        };
        assert_eq!(browser.active, Some(BrowserActivity { site: None }));
        assert_eq!(browser.waiting_for_site.as_deref(), Some("example.com"));
        assert!(browser.approvals_required);
        assert_eq!(browser.unavailable_reason, None);
    }

    #[test]
    fn deserializes_user_question() {
        let event: SequencedEvent = serde_json::from_str(
            r#"{"seq":9,"timestamp":"t","event":{"type":"user_question","requestId":"q1","question":"Which?","options":["A","B"]}}"#,
        )
        .unwrap();
        match event.event {
            StreamEventPayload::UserQuestion {
                request_id,
                question,
                options,
                multi_select,
                question_index,
                question_total,
            } => {
                assert_eq!(request_id, "q1");
                assert_eq!(question, "Which?");
                assert_eq!(options, Some(vec!["A".to_string(), "B".to_string()]));
                assert!(!multi_select);
                assert_eq!(question_index, None);
                assert_eq!(question_total, None);
            }
            other => panic!("unexpected {other:?}"),
        }

        let multi: SequencedEvent = serde_json::from_str(
            r#"{"seq":10,"timestamp":"t","event":{"type":"user_question","requestId":"q2","question":"Pick many","options":["X","Y"],"multiSelect":true,"questionIndex":2,"questionTotal":3}}"#,
        )
        .unwrap();
        match multi.event {
            StreamEventPayload::UserQuestion {
                request_id,
                multi_select,
                question_index,
                question_total,
                ..
            } => {
                assert_eq!(request_id, "q2");
                assert!(multi_select);
                assert_eq!(question_index, Some(2));
                assert_eq!(question_total, Some(3));
            }
            other => panic!("unexpected {other:?}"),
        }
    }

    #[test]
    fn deserializes_approval_events() {
        let ev: SequencedEvent = serde_json::from_str(
            r#"{"seq":7,"timestamp":"t","event":{"type":"approval_requested","requestId":"r1","action":"run","details":"needs approval","tool":"Bash","sessionGrantable":true,"preview":"ls"}}"#,
        )
        .unwrap();
        match ev.event {
            StreamEventPayload::ApprovalRequested {
                request_id,
                tool,
                details,
                session_grantable,
                preview,
                ..
            } => {
                assert_eq!(preview.as_deref(), Some("ls"));
                assert_eq!(request_id, "r1");
                assert_eq!(tool.as_deref(), Some("Bash"));
                assert_eq!(details.as_deref(), Some("needs approval"));
                assert_eq!(session_grantable, Some(true));
            }
            other => panic!("unexpected {other:?}"),
        }
        let ev: SequencedEvent = serde_json::from_str(
            r#"{"seq":8,"timestamp":"t","event":{"type":"approval_requested","requestId":"r2","action":"edit"}}"#,
        )
        .unwrap();
        assert!(matches!(
            ev.event,
            StreamEventPayload::ApprovalRequested {
                details: None,
                tool: None,
                session_grantable: None,
                ..
            }
        ));
        let ev: SequencedEvent = serde_json::from_str(
            r#"{"seq":9,"timestamp":"t","event":{"type":"mcp_request_resolved","requestId":"r1","outcome":"approved","scope":"session"}}"#,
        )
        .unwrap();
        assert!(matches!(
            ev.event,
            StreamEventPayload::McpRequestResolved {
                outcome: McpOutcome::Approved,
                scope: Some(_),
                ..
            }
        ));
        let ev: SequencedEvent = serde_json::from_str(
            r#"{"seq":10,"timestamp":"t","event":{"type":"mcp_request_resolved","requestId":"r1","outcome":"brand_new"}}"#,
        )
        .unwrap();
        assert!(matches!(
            ev.event,
            StreamEventPayload::McpRequestResolved {
                outcome: McpOutcome::Other,
                ..
            }
        ));
    }

    #[test]
    fn deserializes_delegation_stream_events() {
        let started: SequencedEvent = serde_json::from_str(
            r#"{"seq":2,"timestamp":"t","event":{"type":"delegation_started","delegationId":"d1","agent":"codex","task":"Add tests","branch":"helm/delegate-d1","worktreePath":"/wt/d1","startedAt":"2026-12-21T10:00:00.000Z"}}"#,
        )
        .unwrap();
        match started.event {
            StreamEventPayload::DelegationStarted {
                delegation_id,
                agent,
                task,
                branch,
                worktree_path,
                started_at,
            } => {
                assert_eq!(delegation_id, "d1");
                assert_eq!(agent, AgentType::Codex);
                assert_eq!(task, "Add tests");
                assert_eq!(branch, "helm/delegate-d1");
                assert_eq!(worktree_path, "/wt/d1");
                assert_eq!(started_at, "2026-12-21T10:00:00.000Z");
            }
            other => panic!("unexpected {other:?}"),
        }

        let progress: SequencedEvent = serde_json::from_str(
            r#"{"seq":3,"timestamp":"t","event":{"type":"delegation_progress","delegationId":"d1","activity":"running vitest"}}"#,
        )
        .unwrap();
        match progress.event {
            StreamEventPayload::DelegationProgress {
                delegation_id,
                activity,
            } => {
                assert_eq!(delegation_id, "d1");
                assert_eq!(activity, "running vitest");
            }
            other => panic!("unexpected {other:?}"),
        }

        let done: SequencedEvent = serde_json::from_str(
            r#"{"seq":4,"timestamp":"t","event":{"type":"delegation_finished","delegationId":"d1","status":"done","summary":"added tests","changedFiles":["a.ts","b.ts"],"endedAt":"2026-12-21T10:03:10.000Z"}}"#,
        )
        .unwrap();
        match done.event {
            StreamEventPayload::DelegationFinished {
                delegation_id,
                status,
                summary,
                error,
                changed_files,
                ended_at,
            } => {
                assert_eq!(delegation_id, "d1");
                assert_eq!(status, DelegationStatus::Done);
                assert_eq!(summary.as_deref(), Some("added tests"));
                assert!(error.is_none());
                assert_eq!(changed_files, vec!["a.ts", "b.ts"]);
                assert_eq!(ended_at, "2026-12-21T10:03:10.000Z");
            }
            other => panic!("unexpected {other:?}"),
        }

        let failed: SequencedEvent = serde_json::from_str(
            r#"{"seq":5,"timestamp":"t","event":{"type":"delegation_finished","delegationId":"d2","status":"failed","error":"quota below 10%","changedFiles":[],"endedAt":"2026-12-21T10:04:00.000Z"}}"#,
        )
        .unwrap();
        match failed.event {
            StreamEventPayload::DelegationFinished {
                status,
                summary,
                error,
                changed_files,
                ..
            } => {
                assert_eq!(status, DelegationStatus::Failed);
                assert!(summary.is_none());
                assert_eq!(error.as_deref(), Some("quota below 10%"));
                assert!(changed_files.is_empty());
            }
            other => panic!("unexpected {other:?}"),
        }
    }

    #[test]
    fn effort_cycle_follows_the_levels_of_the_model() {
        use EffortLevel::*;
        let levels = [Low, High, Xhigh];
        assert_eq!(EffortLevel::cycle_next(None, &levels), Some(Low));
        assert_eq!(EffortLevel::cycle_next(Some(High), &levels), Some(Xhigh));
        assert_eq!(EffortLevel::cycle_next(Some(Xhigh), &levels), None);
        assert_eq!(EffortLevel::cycle_next(Some(Medium), &levels), None);
        assert_eq!(EffortLevel::cycle_next(None, &[]), None);
    }

    #[test]
    fn deserializes_conversations_with_opencode_and_codex() {
        let json = r#"[
            {"id":"a","agent":"agy","title":"t","cwd":"/x","updatedAt":"2026-12-15T09:00:00Z"},
            {"id":"b","agent":"opencode","title":"t","cwd":"/x","updatedAt":"2026-12-15T09:00:00Z"},
            {"id":"c","agent":"codex","title":"t","cwd":"/x","updatedAt":"2026-12-15T09:00:00Z"},
            {"id":"d","agent":"native","title":"t","cwd":"/x","updatedAt":"2026-12-15T09:00:00Z"}
        ]"#;
        let convs: Vec<ConversationSummary> = serde_json::from_str(json).unwrap();
        assert_eq!(convs[1].agent, AgentType::Opencode);
        assert_eq!(convs[2].agent, AgentType::Codex);
        assert_eq!(convs[3].agent, AgentType::Native);
        assert_eq!(AgentType::Native.as_str(), "native");
        assert_eq!(AgentType::Native.label(), "native");
        assert_eq!(
            AgentType::Native.subscription_subtitle(),
            "API key or local model"
        );
        assert_eq!(
            serde_json::to_string(&AgentType::Native).unwrap(),
            "\"native\""
        );
        assert_eq!(AgentType::Opencode.as_str(), "opencode");
        assert_eq!(AgentType::Codex.as_str(), "codex");
        assert_eq!(AgentType::Codex.subscription_subtitle(), "ChatGPT / OpenAI");
        assert_eq!(
            serde_json::to_string(&AgentType::Opencode).unwrap(),
            "\"opencode\""
        );
        assert_eq!(
            serde_json::to_string(&AgentType::Codex).unwrap(),
            "\"codex\""
        );
        assert_eq!(
            AGENT_ORDER,
            [
                AgentType::Agy,
                AgentType::Claude,
                AgentType::Opencode,
                AgentType::Codex,
                AgentType::Copilot,
                AgentType::Kimi,
                AgentType::Grok,
                AgentType::Mistral,
                AgentType::Native
            ]
        );
    }

    #[test]
    fn agent_next_prev_follow_order_and_wrap() {
        assert_eq!(AgentType::Codex.next(), AgentType::Copilot);
        assert_eq!(AgentType::Copilot.next(), AgentType::Kimi);
        assert_eq!(AgentType::Kimi.next(), AgentType::Grok);
        assert_eq!(AgentType::Grok.next(), AgentType::Mistral);
        assert_eq!(AgentType::Mistral.next(), AgentType::Native);
        assert_eq!(AgentType::Native.next(), AgentType::Agy);
        assert_eq!(AgentType::Agy.prev(), AgentType::Native);
        assert_eq!(AgentType::Copilot.prev(), AgentType::Codex);
    }

    #[test]
    fn copilot_parses_and_round_trips() {
        let a: AgentType = serde_json::from_str("\"copilot\"").unwrap();
        assert_eq!(a, AgentType::Copilot);
        assert_eq!(a.as_str(), "copilot");
        assert_eq!(a.label(), "copilot");
        assert_eq!(a.subscription_subtitle(), "GitHub Copilot");
        assert_eq!(serde_json::to_string(&a).unwrap(), "\"copilot\"");
        assert_eq!(AgentType::Opencode.subscription_subtitle(), "OpenCode free");
    }

    #[test]
    fn kimi_parses_and_round_trips() {
        let a: AgentType = serde_json::from_str("\"kimi\"").unwrap();
        assert_eq!(a, AgentType::Kimi);
        assert_eq!(a.as_str(), "kimi");
        assert_eq!(a.label(), "kimi");
        assert_eq!(serde_json::to_string(&a).unwrap(), "\"kimi\"");
    }

    #[test]
    fn grok_parses_and_round_trips() {
        let a: AgentType = serde_json::from_str("\"grok\"").unwrap();
        assert_eq!(a, AgentType::Grok);
        assert_eq!(a.as_str(), "grok");
        assert_eq!(a.label(), "grok");
        assert_eq!(a.subscription_subtitle(), "Grok Build subscription");
        assert_eq!(serde_json::to_string(&a).unwrap(), "\"grok\"");
    }

    #[test]
    fn mistral_parses_and_round_trips() {
        let a: AgentType = serde_json::from_str("\"mistral\"").unwrap();
        assert_eq!(a, AgentType::Mistral);
        assert_eq!(a.as_str(), "mistral");
        assert_eq!(a.label(), "mistral");
        assert_eq!(a.subscription_subtitle(), "Mistral Vibe subscription");
        assert_eq!(serde_json::to_string(&a).unwrap(), "\"mistral\"");
    }

    #[test]
    fn deserializes_provider_keys_response() {
        let json = r#"{
            "keys": [
                {"agent":"codex","envVar":"OPENAI_API_KEY","configured":true,"source":"config","maskedKey":"sk-…abcd"},
                {"agent":"claude","envVar":"ANTHROPIC_API_KEY","configured":true,"source":"env","maskedKey":"sk-…1234"},
                {"agent":"agy","envVar":"GEMINI_API_KEY","configured":false,"source":"none","maskedKey":null}
            ]
        }"#;
        let resp: ProviderKeysResponse = serde_json::from_str(json).unwrap();
        assert_eq!(resp.keys.len(), 3);
        assert_eq!(resp.keys[0].agent, AgentType::Codex);
        assert_eq!(resp.keys[0].env_var, "OPENAI_API_KEY");
        assert!(resp.keys[0].configured);
        assert_eq!(resp.keys[0].source, "config");
        assert_eq!(resp.keys[0].masked_key.as_deref(), Some("sk-…abcd"));
        assert_eq!(resp.keys[1].source, "env");
        assert!(!resp.keys[2].configured);
        assert_eq!(resp.keys[2].masked_key, None);
    }

    #[test]
    fn resetting_the_model_sends_an_explicit_null() {
        let reset = UpdateSessionRequest {
            model: Some(None),
            ..Default::default()
        };
        assert_eq!(serde_json::to_string(&reset).unwrap(), r#"{"model":null}"#);
        let untouched = UpdateSessionRequest::default();
        assert_eq!(serde_json::to_string(&untouched).unwrap(), "{}");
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
                parent_tool_use_id,
            } => {
                assert_eq!(id, "call_1");
                assert_eq!(output, "ok");
                assert_eq!(is_error, Some(false));
                assert!(parent_tool_use_id.is_none());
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
    fn native_billing_mode_serde_is_kebab_case() {
        assert_eq!(
            serde_json::to_string(&NativeBillingMode::ApiKey).unwrap(),
            "\"api-key\""
        );
        assert_eq!(
            serde_json::from_str::<NativeBillingMode>("\"local\"").unwrap(),
            NativeBillingMode::Local
        );
        assert_eq!(NativeBillingMode::ApiKey.other(), NativeBillingMode::Local);
    }

    #[test]
    fn native_config_info_deserializes_with_optional_fields() {
        let cfg: NativeConfigInfo = serde_json::from_str(
            r#"{"billingMode":"local","localBaseUrl":"http://localhost:11434/v1"}"#,
        )
        .unwrap();
        assert_eq!(cfg.billing_mode, NativeBillingMode::Local);
        assert_eq!(
            cfg.local_base_url.as_deref(),
            Some("http://localhost:11434/v1")
        );
        assert_eq!(cfg.base_url, None);
        assert_eq!(cfg.model, None);
    }

    #[test]
    fn update_native_config_request_distinguishes_null_from_omitted() {
        let req = UpdateNativeConfigRequest {
            billing_mode: Some(NativeBillingMode::ApiKey),
            base_url: Some(None),
            model: Some(Some("gpt-4o".into())),
            ..Default::default()
        };
        let v = serde_json::to_value(&req).unwrap();
        assert_eq!(
            v,
            serde_json::json!({"billingMode":"api-key","baseUrl":null,"model":"gpt-4o"})
        );
        assert_eq!(
            serde_json::to_value(UpdateNativeConfigRequest::default()).unwrap(),
            serde_json::json!({})
        );
    }

    #[test]
    fn create_session_response_reads_billing_mode() {
        let r: CreateSessionResponse = serde_json::from_str(
            r#"{"sessionId":"s","agent":"native","cwd":"/t","status":"idle","billingMode":"local"}"#,
        )
        .unwrap();
        assert_eq!(r.billing_mode, Some(NativeBillingMode::Local));
        assert!(r.side_agents.is_empty());
    }

    #[test]
    fn side_agent_protocol_round_trips() {
        let raw = r#"{
            "outcome":"started",
            "side":{
                "id":"abcdef123456",
                "sessionId":"s1",
                "agent":"claude",
                "text":"check build",
                "status":"running",
                "startedAt":"2026-12-26T10:00:00.000Z",
                "output":"working",
                "isolated":true,
                "branch":"helm/side-abcdef123456",
                "worktreePath":"/tmp/wt",
                "filesChanged":3
            },
            "queue":[]
        }"#;
        let res: SendSideResponse = serde_json::from_str(raw).unwrap();
        assert_eq!(res.outcome, SendSideOutcome::Started);
        let side = res.side.unwrap();
        assert_eq!(side.status, SideAgentStatus::Running);
        assert_eq!(side.session_id, "s1");
        assert_eq!(side.files_changed, Some(3));
        assert!(side.isolated);

        let queued: SendSideResponse =
            serde_json::from_str(r#"{"outcome":"queued","reason":"limit reached","queue":[]}"#)
                .unwrap();
        assert_eq!(queued.outcome, SendSideOutcome::Queued);
        assert_eq!(queued.reason.as_deref(), Some("limit reached"));

        let sent: SendSideResponse =
            serde_json::from_str(r#"{"outcome":"sent","queue":[]}"#).unwrap();
        assert_eq!(sent.outcome, SendSideOutcome::Sent);

        let ev: StreamEventPayload = serde_json::from_str(
            r#"{"type":"side_progress","id":"abcdef123456","output":"hello"}"#,
        )
        .unwrap();
        assert!(matches!(
            ev,
            StreamEventPayload::SideProgress { ref id, ref output }
                if id == "abcdef123456" && output == "hello"
        ));

        let started_ev: StreamEventPayload = serde_json::from_str(
            r#"{"type":"side_started","side":{"id":"a1","sessionId":"s1","agent":"codex","text":"hi","status":"running","startedAt":"2026-12-26T10:00:00.000Z","output":"","isolated":false}}"#,
        )
        .unwrap();
        assert!(matches!(started_ev, StreamEventPayload::SideStarted { .. }));

        let finished_ev: StreamEventPayload = serde_json::from_str(
            r#"{"type":"side_finished","side":{"id":"a1","sessionId":"s1","agent":"codex","text":"hi","status":"cancelled","startedAt":"2026-12-26T10:00:00.000Z","endedAt":"2026-12-26T10:01:00.000Z","output":"done","isolated":false}}"#,
        )
        .unwrap();
        assert!(matches!(
            finished_ev,
            StreamEventPayload::SideFinished { ref side }
                if side.status == SideAgentStatus::Cancelled
        ));

        let cancel: CancelSideResponse = serde_json::from_str(r#"{"cancelled":true}"#).unwrap();
        assert!(cancel.cancelled);
        let diff: SideDiffResponse = serde_json::from_str(r#"{"diff":"+line"}"#).unwrap();
        assert_eq!(diff.diff, "+line");
        let discard: DiscardSideWorktreeResponse =
            serde_json::from_str(r#"{"discarded":true}"#).unwrap();
        assert!(discard.discarded);
        let rm: RemoveQueuedResponse =
            serde_json::from_str(r#"{"removed":false,"queue":[]}"#).unwrap();
        assert!(!rm.removed);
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
        let json = serde_json::to_value(UpdateKeepAwakeRequest { enabled: true }).unwrap();
        assert_eq!(json, serde_json::json!({ "enabled": true }));
    }
}
