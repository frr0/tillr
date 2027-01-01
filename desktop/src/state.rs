use crate::client::{DaemonClient, StreamSignal};
use crate::schedules::ScheduleLeave;
/// Allowed range of the auto-handoff context threshold (percent).
pub const HANDOFF_MIN_PCT: u32 = 10;
pub const HANDOFF_MAX_PCT: u32 = 95;

use crate::clipboard::{
    ClipboardContent, copy_to_clipboard, extract_last_code_block, read_clipboard,
    try_load_image_from_text,
};
use crate::protocol::*;
use base64::Engine as _;
use chrono::Utc;
use std::collections::{HashMap, HashSet};
use tokio::sync::mpsc;
use tokio::task::JoinHandle;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Focus {
    /// Transient state: the sidebar list is being navigated with the keyboard.
    Sidebar,
    /// The default: typing goes to the prompt.
    Composer,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum McpSelectionMode {
    Default,
    None,
    Custom(HashSet<String>),
}

#[derive(Debug, Clone)]
pub struct LaunchOptions {
    pub effort: Option<EffortLevel>,
    pub disable_skills: bool,
    pub safe_mode: bool,
    /// Claude only. One-shot: reset after each new chat and never remembered (uses browser logins).
    pub chrome: bool,
    /// One-shot, new chats only: run in an isolated Git worktree. Reset after each new chat.
    pub worktree: bool,
    pub mcp_mode: McpSelectionMode,
    /// Skills turned off one by one, per agent since ids are agent specific.
    pub disabled_skills: HashMap<AgentType, Vec<String>>,
    pub permission_mode: Option<ClaudePermissionMode>,
    pub agy_model: Option<String>,
    pub agy_model_label: Option<String>,
    pub claude_model: Option<String>,
    pub claude_model_label: Option<String>,
    pub opencode_model: Option<String>,
    pub opencode_model_label: Option<String>,
    pub codex_model: Option<String>,
    pub codex_model_label: Option<String>,
    pub copilot_model: Option<String>,
    pub copilot_model_label: Option<String>,
    pub kimi_model: Option<String>,
    pub kimi_model_label: Option<String>,
    pub kimi_efforts: Option<Vec<EffortLevel>>,
    pub grok_model: Option<String>,
    pub grok_model_label: Option<String>,
    pub grok_efforts: Option<Vec<EffortLevel>>,
    pub mistral_model: Option<String>,
    pub mistral_model_label: Option<String>,
    pub mistral_efforts: Option<Vec<EffortLevel>>,
    pub native_model: Option<String>,
    pub native_model_label: Option<String>,
    pub agy_efforts: Option<Vec<EffortLevel>>,
    pub claude_efforts: Option<Vec<EffortLevel>>,
    pub codex_efforts: Option<Vec<EffortLevel>>,
}

impl Default for LaunchOptions {
    fn default() -> Self {
        Self {
            effort: None,
            disable_skills: false,
            safe_mode: false,
            chrome: false,
            worktree: false,
            mcp_mode: McpSelectionMode::Default,
            disabled_skills: HashMap::new(),
            permission_mode: None,
            agy_model: None,
            agy_model_label: None,
            claude_model: None,
            claude_model_label: None,
            opencode_model: None,
            opencode_model_label: None,
            codex_model: None,
            codex_model_label: None,
            copilot_model: None,
            copilot_model_label: None,
            kimi_model: None,
            kimi_model_label: None,
            kimi_efforts: None,
            grok_model: None,
            grok_model_label: None,
            grok_efforts: None,
            mistral_model: None,
            mistral_model_label: None,
            mistral_efforts: None,
            native_model: None,
            native_model_label: None,
            agy_efforts: None,
            claude_efforts: None,
            codex_efforts: None,
        }
    }
}

impl LaunchOptions {
    pub fn model_for(&self, agent: AgentType) -> Option<&str> {
        match agent {
            AgentType::Agy => self.agy_model.as_deref(),
            AgentType::Claude => self.claude_model.as_deref(),
            AgentType::Opencode => self.opencode_model.as_deref(),
            AgentType::Codex => self.codex_model.as_deref(),
            AgentType::Copilot => self.copilot_model.as_deref(),
            AgentType::Kimi => self.kimi_model.as_deref(),
            AgentType::Grok => self.grok_model.as_deref(),
            AgentType::Mistral => self.mistral_model.as_deref(),
            AgentType::Native => self.native_model.as_deref(),
        }
    }

    pub fn model_label_for(&self, agent: AgentType) -> Option<&str> {
        match agent {
            AgentType::Agy => self
                .agy_model_label
                .as_deref()
                .or(self.agy_model.as_deref()),
            AgentType::Claude => self
                .claude_model_label
                .as_deref()
                .or(self.claude_model.as_deref()),
            AgentType::Opencode => self
                .opencode_model_label
                .as_deref()
                .or(self.opencode_model.as_deref()),
            AgentType::Codex => self
                .codex_model_label
                .as_deref()
                .or(self.codex_model.as_deref()),
            AgentType::Copilot => self
                .copilot_model_label
                .as_deref()
                .or(self.copilot_model.as_deref()),
            AgentType::Kimi => self
                .kimi_model_label
                .as_deref()
                .or(self.kimi_model.as_deref()),
            AgentType::Grok => self
                .grok_model_label
                .as_deref()
                .or(self.grok_model.as_deref()),
            AgentType::Mistral => self
                .mistral_model_label
                .as_deref()
                .or(self.mistral_model.as_deref()),
            AgentType::Native => self
                .native_model_label
                .as_deref()
                .or(self.native_model.as_deref()),
        }
    }

    pub fn efforts_for(&self, agent: AgentType) -> &[EffortLevel] {
        match agent {
            AgentType::Agy => self.agy_efforts.as_deref(),
            AgentType::Claude => self.claude_efforts.as_deref(),
            // OpenCode, Copilot and native models take no effort level.
            AgentType::Opencode | AgentType::Copilot | AgentType::Native => Some(&[][..]),
            AgentType::Codex => self.codex_efforts.as_deref(),
            AgentType::Kimi => self.kimi_efforts.as_deref(),
            AgentType::Grok => self.grok_efforts.as_deref(),
            AgentType::Mistral => self.mistral_efforts.as_deref(),
        }
        .unwrap_or(EffortLevel::DEFAULTS)
    }

    /// The chosen effort, or `None` when the selected model does not accept it.
    pub fn effort_for(&self, agent: AgentType) -> Option<EffortLevel> {
        self.effort.filter(|e| self.efforts_for(agent).contains(e))
    }

    pub fn set_model_for(
        &mut self,
        agent: AgentType,
        value: Option<String>,
        label: Option<String>,
        efforts: Option<Vec<EffortLevel>>,
    ) {
        match agent {
            AgentType::Agy => {
                self.agy_model = value;
                self.agy_model_label = label;
                self.agy_efforts = efforts;
            }
            AgentType::Claude => {
                self.claude_model = value;
                self.claude_model_label = label;
                self.claude_efforts = efforts;
            }
            AgentType::Opencode => {
                self.opencode_model = value;
                self.opencode_model_label = label;
            }
            AgentType::Codex => {
                self.codex_model = value;
                self.codex_model_label = label;
                self.codex_efforts = efforts;
            }
            AgentType::Copilot => {
                self.copilot_model = value;
                self.copilot_model_label = label;
            }
            AgentType::Kimi => {
                self.kimi_model = value;
                self.kimi_model_label = label;
                self.kimi_efforts = efforts;
            }
            AgentType::Grok => {
                self.grok_model = value;
                self.grok_model_label = label;
                self.grok_efforts = efforts;
            }
            AgentType::Mistral => {
                self.mistral_model = value;
                self.mistral_model_label = label;
                self.mistral_efforts = efforts;
            }
            AgentType::Native => {
                self.native_model = value;
                self.native_model_label = label;
            }
        }
    }
    pub fn effective_permission_mode(&self) -> ClaudePermissionMode {
        self.permission_mode.unwrap_or(ClaudePermissionMode::Auto)
    }

    pub fn set_permission_mode(&mut self, mode: ClaudePermissionMode) {
        self.permission_mode = if mode == ClaudePermissionMode::Auto {
            None
        } else {
            Some(mode)
        };
    }

    pub fn disabled_skills_for(&self, agent: AgentType) -> &[String] {
        self.disabled_skills.get(&agent).map_or(&[], Vec::as_slice)
    }

    pub fn to_enabled_mcps(&self) -> Option<Vec<String>> {
        match &self.mcp_mode {
            McpSelectionMode::Default => None,
            McpSelectionMode::None => Some(Vec::new()),
            McpSelectionMode::Custom(set) => {
                let mut v: Vec<String> = set.iter().cloned().collect();
                v.sort();
                Some(v)
            }
        }
    }

    pub fn toggle_mcp_server(&mut self, mcps: &[ExtensionItem], server_id: &str) {
        let current = self.to_enabled_mcps();
        let next = toggle_mcp_id(current.as_deref(), mcps, server_id);
        self.mcp_mode = if next.is_empty() {
            McpSelectionMode::None
        } else {
            McpSelectionMode::Custom(next.into_iter().collect())
        };
    }
}

/// Computes the next sorted custom MCP ID list after toggling `server_id`.
/// When `current` is `None`, the starting set is derived from globally enabled items in `mcps`.
pub fn toggle_mcp_id(
    current: Option<&[String]>,
    mcps: &[ExtensionItem],
    server_id: &str,
) -> Vec<String> {
    let mut next: Vec<String> = match current {
        Some(list) => list.to_vec(),
        None => mcps
            .iter()
            .filter(|m| m.enabled)
            .map(|m| m.id.clone())
            .collect(),
    };
    if let Some(pos) = next.iter().position(|id| id == server_id) {
        next.remove(pos);
    } else {
        next.push(server_id.to_string());
    }
    next.sort();
    next.dedup();
    next
}

/// Skills a chat can choose from: the ones enabled and active globally.
pub fn listed_skills(skills: &[ExtensionItem]) -> impl Iterator<Item = &ExtensionItem> {
    skills.iter().filter(|s| s.enabled && !s.inactive)
}

/// Sorted disabled skill ids after toggling `skill_id`. When all skills are `off`,
/// the result leaves only `skill_id` on.
pub fn toggle_skill_id(
    off: bool,
    disabled: &[String],
    skills: &[ExtensionItem],
    skill_id: &str,
) -> Vec<String> {
    let mut next: Vec<String> = if off {
        listed_skills(skills)
            .filter(|s| s.id != skill_id)
            .map(|s| s.id.clone())
            .collect()
    } else {
        let mut next = disabled.to_vec();
        match next.iter().position(|id| id == skill_id) {
            Some(pos) => {
                next.remove(pos);
            }
            None => next.push(skill_id.to_string()),
        }
        next
    };
    next.sort();
    next.dedup();
    next
}

pub const RESUME_PROMPT: &str = "Continue from where you left off.";
const MAX_REOPEN_ATTEMPTS: u32 = 5;

#[derive(Debug, Clone)]
pub struct ActiveSession {
    pub session_id: String,
    pub agent: AgentType,
    pub cwd: String,
    /// Original project folder, set when `cwd` is a worktree.
    pub project_cwd: Option<String>,
    pub conversation_id: Option<String>,
    pub title: String,
    pub status: SessionStatus,
    pub model: Option<String>,
    pub chrome: bool,
    pub effort: Option<EffortLevel>,
    pub disable_skills: bool,
    pub disabled_skill_ids: Option<Vec<String>>,
    pub safe_mode: bool,
    pub enabled_mcps: Option<Vec<String>>,
    /// Native agent only: billing mode the session runs with.
    pub billing_mode: Option<NativeBillingMode>,
    pub last_seq: u64,
    /// Seq of the user message replayed when a chat is reopened mid-turn, `None` if it was idle.
    pub resume_user_seq: Option<u64>,
}

impl ActiveSession {
    pub fn label_path(&self) -> &str {
        label_path(&self.cwd, self.project_cwd.as_deref())
    }

    pub fn is_worktree(&self) -> bool {
        is_worktree(&self.cwd, self.project_cwd.as_deref())
    }
}

/// Name of the neutral folder shown as "General" in the pickers.
pub const GENERAL_NAME: &str = "General";

/// Section a picker row belongs to; rows are ordered by section.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProjectSection {
    General,
    Pinned,
    Recent,
    Other,
}

/// Header to draw before a row of section `cur` following one of `prev`.
pub fn section_header(prev: Option<ProjectSection>, cur: ProjectSection) -> Option<&'static str> {
    if prev == Some(cur) {
        return None;
    }
    match cur {
        ProjectSection::General => None,
        ProjectSection::Pinned => Some("Pinned"),
        ProjectSection::Recent => Some("Recent"),
        // Only worth a header when something precedes it besides General.
        ProjectSection::Other => match prev {
            Some(ProjectSection::Pinned | ProjectSection::Recent) => Some("All projects"),
            _ => None,
        },
    }
}

/// Max unpinned projects listed under "Recent".
pub const RECENT_PROJECTS_LIMIT: usize = 5;

/// One selectable row in the project pickers.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProjectEntry<'a> {
    pub name: &'a str,
    pub path: &'a str,
    pub section: ProjectSection,
}

impl ProjectEntry<'_> {
    pub fn is_general(&self) -> bool {
        self.section == ProjectSection::General
    }
    pub fn is_pinned(&self) -> bool {
        self.section == ProjectSection::Pinned
    }
}

pub const NATIVE_NO_KEY_WARNING: &str = "No API key — add it in Settings › Models";

#[derive(Debug, Clone)]
pub struct NewChatModal {
    pub agent: AgentType,
    pub project_idx: usize,
    /// Path of the highlighted project; keeps the selection across list reorders.
    pub selected_path: Option<String>,
    pub permission_idx: usize,
    pub query: String,
    pub focus_search: bool,
}

#[derive(Debug, Clone)]
pub struct ModelPickerModal {
    pub target_agent: AgentType,
    pub for_launch: bool,
    pub loading: bool,
    pub models: Vec<ModelOption>,
    pub default_model: Option<DefaultModelInfo>,
    /// Highlighted row: 0 is the default entry, then `models` in order.
    pub selected: usize,
    pub error: Option<String>,
}

#[derive(Debug, Clone)]
pub struct CommandPaletteModal {
    pub query: String,
    pub selected: usize,
    pub focus_input: bool,
}

#[derive(Debug, Clone)]
pub struct OptionsModal {
    pub for_launch: bool,
}

#[derive(Debug, Clone)]
pub struct CommandsModal {
    pub for_launch: bool,
}

const CURRENT_CHAT_MODEL_LABEL: &str = "Current chat model";

/// How the next chat gets its context.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HandoffContextMode {
    /// The daemon asks the agent for a short note and opens the new session.
    Summary,
    /// The client sends the last request and reply itself, at no extra token cost.
    Quick,
}

#[derive(Debug, Clone)]
pub struct HandoffModal {
    pub source: AgentType,
    pub session_id: String,
    pub cwd: String,
    /// Compact last-exchange summary for the quick carry-over; empty = nothing to carry over.
    pub context: String,
    pub mode: HandoffContextMode,
    /// Chosen agent; `None` disables Continue.
    pub target: Option<AgentType>,
    /// Optional "what to do next" text, sent in both modes.
    pub next_request: String,
    /// Focus the next-request field on the next frame.
    pub focus_request: bool,
    /// Models of the chosen target, loaded when the target is picked.
    pub models: Vec<ModelOption>,
    pub models_loading: bool,
    pub models_error: Option<String>,
    pub default_model: Option<DefaultModelInfo>,
    /// Inline model list is expanded.
    pub model_open: bool,
    pub model_filter: String,
    /// Explicit model choice: `None` = untouched (keep current default),
    /// `Some(None)` = "Default", `Some(Some(opt))` = that model.
    pub model_choice: Option<Option<ModelOption>>,
}

/// What was submitted as a summary-note handoff, so a failure can fall back to quick carry-over.
#[derive(Debug, Clone)]
pub struct HandoffRetry {
    pub session_id: String,
    pub target: AgentType,
    pub model_choice: Option<Option<ModelOption>>,
    pub next_request: String,
}

/// A finished handoff this client was not waiting for; offered as an "Open" button.
#[derive(Debug, Clone, PartialEq)]
pub struct HandoffContinued {
    pub old_session_id: String,
    pub new_session_id: String,
    pub note_path: String,
    pub agent: Option<AgentType>,
    pub model: Option<String>,
}

/// A pending handoff suggestion for one session (banner above the composer).
#[derive(Debug, Clone, PartialEq)]
pub struct HandoffSuggestion {
    pub session_id: String,
    pub reason: HandoffReason,
    pub context_pct: Option<f64>,
}

impl HandoffSuggestion {
    pub fn banner_text(&self) -> String {
        match (self.reason, self.context_pct) {
            (HandoffReason::Context, Some(pct)) => {
                format!(
                    "Context {}% — continue in a fresh chat?",
                    pct.round() as i64
                )
            }
            (HandoffReason::Context, None) => {
                "Context is getting large — continue in a fresh chat?".to_string()
            }
            _ => "The agent proposes handing off to a fresh chat.".to_string(),
        }
    }
}

impl HandoffModal {
    /// Whether the quick carry-over has anything to send.
    pub fn can_carry_over(&self) -> bool {
        !self.context.is_empty()
    }

    /// Selects the agent; the model choice belongs to the previous one and is reset.
    pub fn choose(&mut self, target: AgentType) {
        self.target = Some(target);
        self.focus_request = true;
        self.models.clear();
        self.models_loading = false;
        self.models_error = None;
        self.default_model = None;
        self.model_open = false;
        self.model_filter.clear();
        self.model_choice = None;
    }

    /// Records the picked model (`None` = default).
    pub fn pick_model(&mut self, choice: Option<ModelOption>) {
        self.model_choice = Some(choice);
        self.model_open = false;
        self.model_filter.clear();
    }

    /// Label of the model that will be used for `target`.
    pub fn model_label(&self, launch_opts: &LaunchOptions, target: AgentType) -> String {
        match &self.model_choice {
            Some(Some(opt)) => opt.label.clone(),
            Some(None) => DEFAULT_MODEL_LABEL.to_string(),
            None => launch_opts
                .model_label_for(target)
                .unwrap_or(DEFAULT_MODEL_LABEL)
                .to_string(),
        }
    }

    /// First message the handoff will send: summary + next request (default if empty).
    pub fn prompt(&self) -> String {
        build_handoff_prompt(
            self.source,
            &self.cwd,
            &self.context,
            self.next_request.trim(),
        )
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum SettingsSection {
    Models,
    Extensions,
    Handoff,
    Dictation,
    System,
    RemoteAccess,
    Notifications,
}

impl SettingsSection {
    pub const ALL: [SettingsSection; 7] = [
        SettingsSection::Models,
        SettingsSection::Extensions,
        SettingsSection::Handoff,
        SettingsSection::Dictation,
        SettingsSection::System,
        SettingsSection::RemoteAccess,
        SettingsSection::Notifications,
    ];

    pub fn label(&self) -> &'static str {
        match self {
            SettingsSection::Models => "Models",
            SettingsSection::Extensions => "Extensions",
            SettingsSection::Handoff => "Handoff",
            SettingsSection::Dictation => "Voice dictation",
            SettingsSection::System => "System",
            SettingsSection::RemoteAccess => "Remote access",
            SettingsSection::Notifications => "Notifications",
        }
    }
}

fn settings_agent_slot(agent: AgentType) -> usize {
    match agent {
        AgentType::Agy => 0,
        AgentType::Claude => 1,
        AgentType::Opencode => 2,
        AgentType::Codex => 3,
        AgentType::Copilot => 4,
        AgentType::Native => 5,
        AgentType::Kimi => 6,
        AgentType::Grok => 7,
        AgentType::Mistral => 8,
    }
}

#[derive(Debug, Clone)]
pub struct SettingsSidebarState {
    pub show_tariff: bool,
    pub price_input: String,
    pub overhead_input: String,
    pub saving: bool,
    pub error: Option<String>,
    pub keep_awake_saving: bool,
    pub keep_awake_error: Option<String>,
    pub testing_connection: bool,
    pub connection_status: Option<(bool, String)>,
    pub notif_status: Option<(bool, String)>,
    pub models_cache: [Option<ModelsResponse>; AGENT_ORDER.len()],
    pub models_loading: [bool; AGENT_ORDER.len()],
    pub models_error: [Option<String>; AGENT_ORDER.len()],
    pub models_req_id: [u64; AGENT_ORDER.len()],
    pub provider_keys: [Option<ProviderKeyInfo>; AGENT_ORDER.len()],
    pub provider_keys_loading: bool,
    pub provider_keys_error: Option<String>,
    pub provider_keys_req_id: u64,
    pub editing_key_agent: Option<AgentType>,
    pub key_draft: String,
    pub key_saving: [bool; AGENT_ORDER.len()],
    pub key_error: [Option<String>; AGENT_ORDER.len()],
    /// Billing mode the native models cache was loaded for (`None` = daemon default).
    pub native_models_mode: Option<NativeBillingMode>,
    pub native_draft: NativeConfigDraft,
    pub native_saving: bool,
    pub native_error: Option<String>,
}

/// Editable copy of the native config shown in Settings › Models.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct NativeConfigDraft {
    pub billing_mode: Option<NativeBillingMode>,
    pub base_url: String,
    pub model: String,
    pub local_base_url: String,
    pub local_model: String,
}

impl NativeConfigDraft {
    pub fn from_config(cfg: &NativeConfigInfo) -> Self {
        Self {
            billing_mode: Some(cfg.billing_mode),
            base_url: cfg.base_url.clone().unwrap_or_default(),
            model: cfg.model.clone().unwrap_or_default(),
            local_base_url: cfg.local_base_url.clone().unwrap_or_default(),
            local_model: cfg.local_model.clone().unwrap_or_default(),
        }
    }

    /// Full update request: empty (or blank) text fields are sent as `null` to reset them.
    pub fn to_request(&self) -> UpdateNativeConfigRequest {
        fn field(v: &str) -> Option<Option<String>> {
            let t = v.trim();
            Some((!t.is_empty()).then(|| t.to_string()))
        }
        UpdateNativeConfigRequest {
            billing_mode: self.billing_mode,
            base_url: field(&self.base_url),
            model: field(&self.model),
            local_base_url: field(&self.local_base_url),
            local_model: field(&self.local_model),
        }
    }
}

/// Whether a native models list cached for `cached` can serve a request for `wanted`.
pub fn native_models_cache_valid(
    cached: Option<NativeBillingMode>,
    wanted: Option<NativeBillingMode>,
) -> bool {
    cached == wanted
}

/// Api-key billing without a configured native key cannot start a session.
pub fn native_billing_blocked(mode: NativeBillingMode, key_configured: Option<bool>) -> bool {
    mode == NativeBillingMode::ApiKey && key_configured == Some(false)
}

impl Default for SettingsSidebarState {
    fn default() -> Self {
        Self {
            show_tariff: false,
            price_input: "0.25".to_string(),
            overhead_input: "6".to_string(),
            saving: false,
            error: None,
            keep_awake_saving: false,
            keep_awake_error: None,
            testing_connection: false,
            connection_status: None,
            notif_status: None,
            models_cache: std::array::from_fn(|_| None),
            models_loading: [false; AGENT_ORDER.len()],
            models_error: std::array::from_fn(|_| None),
            models_req_id: [0; AGENT_ORDER.len()],
            provider_keys: std::array::from_fn(|_| None),
            provider_keys_loading: false,
            provider_keys_error: None,
            provider_keys_req_id: 0,
            editing_key_agent: None,
            key_draft: String::new(),
            key_saving: [false; AGENT_ORDER.len()],
            key_error: std::array::from_fn(|_| None),
            native_models_mode: None,
            native_draft: NativeConfigDraft::default(),
            native_saving: false,
            native_error: None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum QueuedSendAction {
    ParallelSide,
    StopAndSend,
}

#[derive(Debug)]
pub enum QueuedActionOutcome {
    RemoveFailed(String),
    AlreadyGone(Vec<QueuedMessageItem>),
    SideSent(Box<SendSideResponse>),
    InterruptedAndSent(Vec<QueuedMessageItem>),
    SendFailed {
        error: String,
        reenqueue: Result<Vec<QueuedMessageItem>, String>,
    },
}

#[derive(Debug, Clone)]
pub enum Modal {
    NewChat(NewChatModal),
    AgentPicker,
    ModelPicker(ModelPickerModal),
    Options(OptionsModal),
    #[allow(dead_code)]
    Commands(CommandsModal),
    CommandPalette(CommandPaletteModal),
    Handoff(Box<HandoffModal>),
    Rewind(crate::rewind::RewindModal),
    SideDiff(crate::side_agent::SideDiffModal),
    QuotaDetail,
    Help,
    /// Confirmation of a catalog install; its data lives in `ext_settings.browse`.
    BrowseInstall,
}

#[derive(Debug)]
pub enum AppAction {
    Browse(crate::browse::BrowseAction),
    Schedule(crate::schedules::ScheduleAppAction),
    HealthLoaded(Result<HealthResponse, String>),
    ProjectsLoaded(Result<Vec<ProjectInfo>, String>),
    ConversationsLoaded(Result<Vec<ConversationSummary>, String>),
    QuotaLoaded(Result<QuotaResponse, String>),
    SystemLoaded(Result<SystemMetricsResponse, String>),
    KeepAwakeUpdated(Result<SystemMetricsResponse, String>),
    ExtensionsLoaded {
        agent: AgentType,
        result: Result<ExtensionsResponse, String>,
    },
    ExtCatalogLoaded {
        agent: AgentType,
        result: Result<ExtensionsResponse, String>,
    },
    ExtToggled {
        agent: AgentType,
        result: Result<(), String>,
    },
    ExtMcpLoaded(Result<ManagedMcpConfig, String>),
    ExtMcpSaved(Result<ManagedMcpConfig, String>),
    /// `Ok(None)`: the daemon has no shared extensions API.
    ExtSharedLoaded {
        seq: u64,
        result: Result<Option<SharedExtensionsResponse>, String>,
    },
    ExtSharedToggled(Result<SharedExtensionsResponse, String>),
    ExtSkillSaved(Result<SharedExtensionsResponse, String>),
    HistoryLoaded {
        req_id: u64,
        result: Result<Vec<ChatMessage>, String>,
    },
    SessionCreated {
        req_id: u64,
        title: String,
        result: Result<CreateSessionResponse, String>,
    },
    /// The daemon accepted (or rejected) a handoff request; the outcome arrives as stream events.
    HandoffStarted {
        session_id: String,
        result: Result<(), String>,
    },
    RemoteAccessLoaded {
        req_id: u64,
        keep_error: bool,
        result: Result<crate::remote_access::RemoteAccessStatus, String>,
    },
    RemoteAccessToggled(Result<crate::remote_access::RemoteAccessStatus, String>),
    /// Daemon answer to an address change: whether it is restarting, or its error text.
    RemoteAddressPosted(Result<bool, String>),
    /// Daemon answer to a transport change: target transport and whether it is restarting.
    RemoteTransportPosted {
        transport: String,
        result: Result<bool, String>,
    },
    /// Daemon answer to a tunnel action (`"install"`, `"cancel"`, or `"retry"`).
    RemoteTunnelActionDone {
        action: String,
        result: Result<crate::remote_access::TunnelStatus, String>,
    },
    ConnectionTested(u64, Result<String, String>),
    ConnectionApplied(
        u64,
        Result<(crate::config::AppConfig, crate::connection::ClientSettings), String>,
    ),
    HandoffConfigLoaded(u64, Result<HandoffConfigInfo, String>),
    HandoffConfigSaved(u64, Result<HandoffConfigInfo, String>),
    Dictation(crate::dictation::DictationEvent),
    MessageSent(Result<(), String>),
    SessionUpdated(String, Result<SessionSettingsResponse, String>),
    EffortUpdated {
        session_id: String,
        result: Result<SessionSettingsResponse, String>,
    },
    TurnCancelled(Result<bool, String>),
    /// Image files chosen in the native attach dialog.
    ImagesPicked(Vec<std::path::PathBuf>),
    /// Browser grant of a chat, read or changed.
    BrowserLoaded {
        ticket: crate::browser::GetTicket,
        result: Result<Option<SessionBrowserStatus>, String>,
    },
    BrowserSet {
        ticket: crate::browser::PutTicket,
        result: Result<SessionBrowserStatus, String>,
    },
    /// Result of answering a permission request (`false` = daemon no longer knows it).
    ApprovalAnswered {
        session_id: String,
        request_id: String,
        result: Result<bool, String>,
    },
    /// Result of answering an agent question (`false` = daemon no longer knows it).
    QuestionAnswered {
        session_id: String,
        request_id: String,
        result: Result<bool, String>,
    },
    /// Result of cancelling a cross-agent delegation.
    DelegationCancelled {
        session_id: String,
        delegation_id: String,
        result: Result<bool, String>,
    },
    /// Result of sending a message to a parallel side agent (`POST /side`).
    SideSent {
        session_id: String,
        restore_draft: Option<(String, Vec<(ImageAttachment, usize)>)>,
        result: Result<SendSideResponse, String>,
    },
    /// Outcome of a self-contained queued remove -> send -> re-enqueue pipeline.
    QueuedActionFinished {
        session_id: String,
        pos: usize,
        item: QueuedMessage,
        outcome: QueuedActionOutcome,
    },
    /// Result of cancelling a running parallel side agent.
    SideCancelled {
        session_id: String,
        side_id: String,
        result: Result<bool, String>,
    },
    /// Result of fetching a side agent's worktree diff.
    SideDiffLoaded {
        session_id: String,
        side_id: String,
        result: Result<String, String>,
    },
    /// Result of discarding a finished side agent's worktree.
    SideWorktreeDiscarded {
        session_id: String,
        side_id: String,
        result: Result<bool, String>,
    },
    /// Retry opening a chat the daemon forgot (restart), once the daemon may be back.
    RetryReopen {
        req_id: u64,
    },
    ModelsLoaded(Result<ModelsResponse, String>),
    /// Model list for the handoff dialog's target (separate from the model picker modal).
    HandoffModelsLoaded {
        agent: AgentType,
        res: Result<ModelsResponse, String>,
    },
    SettingsModelsLoaded {
        agent: AgentType,
        req_id: u64,
        billing_mode: Option<NativeBillingMode>,
        result: Result<ModelsResponse, String>,
    },
    NativeConfigLoaded {
        req_id: u64,
        result: Result<NativeConfigInfo, String>,
    },
    NativeConfigSaved(Result<NativeConfigInfo, String>),
    ProviderKeysLoaded {
        req_id: u64,
        result: Result<ProviderKeysResponse, String>,
    },
    ProviderKeySaved {
        agent: AgentType,
        result: Result<ProviderKeysResponse, String>,
    },
    NotificationEvent(NotificationStreamEvent),
    ObsidianOpened {
        path: String,
        result: Result<OpenObsidianResponse, String>,
    },
    CheckpointsLoaded {
        session_id: String,
        req_id: u64,
        result: Result<Vec<CheckpointItem>, String>,
    },
    RewindDone {
        session_id: String,
        seq: u64,
        result: Result<RewindResponse, String>,
    },
    QueueSynced {
        session_id: String,
        pending_id: Option<String>,
        restore_draft: Option<(String, Vec<(ImageAttachment, usize)>)>,
        result: Result<Vec<QueuedMessageItem>, String>,
    },
}

#[derive(Debug, Clone)]
pub struct QueuedMessage {
    pub id: String,
    pub text: String,
    pub images: Vec<(ImageAttachment, usize)>,
}

impl QueuedMessage {
    pub fn from_item(item: QueuedMessageItem) -> Self {
        let images = item
            .images
            .unwrap_or_default()
            .into_iter()
            .map(|img| {
                let len = img.data_base64.len() * 3 / 4;
                (img, len)
            })
            .collect();
        Self {
            id: item.id,
            text: item.text,
            images,
        }
    }
}

pub struct TillrApp {
    pub rt: tokio::runtime::Handle,
    pub client: DaemonClient,
    pub action_tx: mpsc::UnboundedSender<AppAction>,
    pub action_rx: mpsc::UnboundedReceiver<AppAction>,
    pub stream_tx: mpsc::UnboundedSender<StreamSignal>,
    pub stream_rx: mpsc::UnboundedReceiver<StreamSignal>,
    stream_handle: Option<JoinHandle<()>>,
    stream_reconnecting: bool,
    pub repaint_ctx: Option<egui::Context>,

    pub daemon_online: bool,
    pub daemon_version: Option<String>,
    pub projects_root: Option<String>,
    /// Neutral "General" folder reported by the daemon (None on older daemons).
    pub general_dir: Option<String>,
    pub launch_cwd: String,
    pub status_text: String,

    pub should_quit: bool,
    pub focus: Focus,
    pub alt_pending_key: Option<char>,

    pub show_sidebar: bool,
    pub show_right_sidebar: bool,
    pub settings_section: Option<SettingsSection>,
    pub ext_settings: crate::extensions::ExtSettings,
    /// Subscription whose detail page is open in Settings › Models (`None` = list).
    pub settings_subscription: Option<AgentType>,
    /// Whether the "Models" section of the subscription page is expanded (not persisted).
    pub settings_models_open: bool,
    pub show_terminal: bool,
    pub focus_terminal_input: bool,
    pub terminal: crate::terminal::TerminalManager,
    pub right_sidebar: SettingsSidebarState,
    pub sidebar_search: String,
    pub focus_sidebar_search: bool,
    pub show_all_history: bool,
    /// The collapsed "Automated" group of the sidebar is expanded.
    pub show_automated: bool,
    /// Lift the 15-row limit of the expanded Automated group.
    pub show_all_automated: bool,
    pub selected_conv_idx: usize,
    pub scroll_selected_conv: bool,
    pub projects: Vec<ProjectInfo>,
    pub conversations: Vec<ConversationSummary>,

    pub active_session: Option<ActiveSession>,
    pub open_req_id: u64,
    pub opening_session: bool,
    pub messages: Vec<ChatMessage>,
    pub start_new_assistant: bool,
    pub scroll_to_bottom: bool,
    /// Frames left in which the chat view keeps re-pinning to the bottom (set when a chat opens).
    pub force_bottom_frames: u8,
    pub scroll_to_top: bool,
    pub chat_scroll_delta: f32,
    pub chat_scroll_offset: f32,
    pub chat_max_scroll: f32,
    pub chat_stick_to_bottom: bool,
    pub expanded_thinking: HashSet<String>,
    pub expanded_tools: HashSet<String>,
    pub show_all_details: bool,

    pub composer: String,
    pub focus_composer: bool,
    pub composer_cursor_to_end: bool,
    pub composer_vim: crate::vim::Vim,
    pub unfocus_composer: bool,
    pub pending_images: Vec<(ImageAttachment, usize)>,
    pub pending_initial_message: Option<(String, Vec<(ImageAttachment, usize)>)>,
    pub queued_messages: Vec<QueuedMessage>,
    /// Set while the open chat's last turn was cut off; shown as a notice above the composer.
    pub interrupted: Option<TurnInterruption>,
    /// Notice taken by a send, put back if that send fails.
    interrupted_before_send: Option<TurnInterruption>,
    /// Chat being reopened after the daemon lost its session, with the attempts made so far.
    lost_reopen: Option<(ConversationSummary, u32)>,
    /// The pending history load replaces the transcript (reopen of a lost session).
    replace_history: bool,
    /// Subagents, delegated workers, and background tasks of the active chat
    /// (replaced wholesale by `subagents_updated`).
    pub subagents: Vec<SubagentInfo>,
    /// Whether the unified Activity panel above the composer is expanded.
    pub activity_panel_expanded: bool,
    /// Tracks whether the previous `subagents_updated` snapshot had any running item,
    /// so we auto-collapse on `>0 -> 0` if the user manually expanded the panel.
    /// The panel always defaults closed and never auto-expands.
    activity_panel_had_running: bool,
    /// Activity row ids expanded to show recent tools / delegation details.
    pub expanded_activity_ids: HashSet<String>,
    /// Cross-agent delegations of the active chat, built from `delegation_*` events.
    pub delegations: Vec<crate::delegation::DelegationEntry>,
    /// Parallel "Send now" side agents of the active chat.
    pub sides: crate::side_agent::SideState,
    /// Manual collapse toggles of side cards; deliberately not reset with `sides`.
    pub side_collapse: crate::side_agent::SideCollapse,
    /// Notice displayed above the composer (e.g. side agent fell back to queue).
    pub side_notice: Option<String>,
    /// Side agent ids with a cancel request currently in flight.
    pub side_cancel_pending: HashSet<String>,
    /// Side agent ids with a discard-worktree request currently in flight.
    pub side_discard_pending: HashSet<String>,
    /// Side agent id currently showing inline discard confirmation.
    pub side_confirm_discard: Option<String>,
    /// Inline errors keyed by side agent id.
    pub side_errors: HashMap<String, String>,
    /// Queued message ids currently being removed for parallel / Stop & send dispatch.
    pub queued_sending: HashSet<String>,
    /// Permission requests of the active chat awaiting the user's answer.
    pub approvals: crate::approval::ApprovalState,
    /// Browser grant of the open chat.
    pub browser: crate::browser::BrowserGrant,
    pub questions: crate::question::QuestionState,
    /// Delegation whose cancel request is currently in flight.
    pub delegation_cancel_pending: Option<String>,
    /// Inline cancel error keyed by delegation id.
    pub delegation_cancel_error: Option<(String, String)>,
    pub queued_by_conv: HashMap<String, Vec<QueuedMessage>>,
    pub last_dispatched_queued: Option<QueuedMessage>,
    pub pending_interrupt_send: bool,
    pub last_copied: Option<(String, std::time::Instant)>,
    pub home_agent: AgentType,
    /// Daemon native settings (default billing mode, endpoints); loaded lazily.
    pub native_config: Option<NativeConfigInfo>,
    pub native_config_loading: bool,
    /// Handoff suggested by the daemon/agent for the active chat; cleared on dismiss/switch.
    pub handoff_suggestion: Option<HandoffSuggestion>,
    /// Session whose daemon handoff is being prepared (note being written).
    pub handoff_busy: Option<String>,
    /// Last summary-note handoff submitted by this client.
    pub handoff_retry: Option<HandoffRetry>,
    /// Harness chosen for the in-flight daemon handoff (used to label the new session).
    pub handoff_target: Option<AgentType>,
    /// Handoff finished without this client waiting for it: (old session, new session, note path).
    pub handoff_continued: Option<HandoffContinued>,
    /// Last handoff failure, shown in the banner area until dismissed.
    /// (session the failure belongs to, message).
    pub handoff_error: Option<(String, String)>,
    pub handoff_config: Option<HandoffConfigInfo>,
    pub handoff_config_loading: bool,
    pub handoff_config_saving: bool,
    pub handoff_config_error: Option<String>,
    /// Invalidates stale GET/PUT responses when a newer request starts.
    pub handoff_config_req_id: u64,
    /// Snapshot kept for rollback if an optimistic save fails.
    pub handoff_config_prev: Option<HandoffConfigInfo>,
    pub dictation: crate::dictation::Dictation,
    /// Threshold text field being edited (saved with the Save button).
    pub handoff_threshold_text: String,
    /// Last native config load error; cleared by the next attempt.
    pub native_config_error: Option<String>,
    /// Invalidates in-flight config GETs (a Save bumps it so older GETs cannot overwrite it).
    pub native_config_req_id: u64,
    /// Billing mode picked on the home screen; `None` follows the daemon default.
    pub native_billing_choice: Option<NativeBillingMode>,
    pub home_folder_search: String,
    pub home_folder_popup_was_open: bool,
    pub open_home_folder_popup: bool,
    pub extensions_loading_agy: bool,
    pub extensions_loading_claude: bool,
    pub extensions_loading_opencode: bool,
    pub extensions_loading_codex: bool,
    pub extensions_loading_copilot: bool,
    pub extensions_loading_kimi: bool,
    pub extensions_loading_grok: bool,
    pub extensions_loading_mistral: bool,
    pub extensions_loading_native: bool,
    pub extensions_error_agy: Option<String>,
    pub extensions_error_claude: Option<String>,
    pub extensions_error_opencode: Option<String>,
    pub extensions_error_codex: Option<String>,
    pub extensions_error_copilot: Option<String>,
    pub extensions_error_kimi: Option<String>,
    pub extensions_error_grok: Option<String>,
    pub extensions_error_mistral: Option<String>,
    pub extensions_error_native: Option<String>,
    pub saw_v_press: bool,
    pub pasted_image_on_press: bool,

    pub modal: Option<Modal>,
    pub launch_opts: LaunchOptions,
    pub agy_extensions: Option<ExtensionsResponse>,
    pub claude_extensions: Option<ExtensionsResponse>,
    pub opencode_extensions: Option<ExtensionsResponse>,
    pub codex_extensions: Option<ExtensionsResponse>,
    pub copilot_extensions: Option<ExtensionsResponse>,
    pub kimi_extensions: Option<ExtensionsResponse>,
    pub grok_extensions: Option<ExtensionsResponse>,
    pub mistral_extensions: Option<ExtensionsResponse>,
    pub native_extensions: Option<ExtensionsResponse>,
    pub quota: Option<QuotaResponse>,
    pub system: Option<SystemMetricsResponse>,
    pub unread_notifications: Vec<NotificationItem>,
    pub schedules: crate::schedules::SchedulesState,
    pub window_focused: bool,
    pub image_textures: HashMap<String, Option<egui::TextureHandle>>,
    pub rewind: crate::rewind::RewindState,
    pub effort_sync: crate::effort::EffortSync,
    pub remote: crate::remote_access::RemoteAccessUi,
    pub autostart: Option<crate::remote_access::AutostartParams>,
    pub connection: crate::connection::ConnectionUi,
    poller_handles: Vec<JoinHandle<()>>,
}

impl TillrApp {
    pub fn new(
        rt: tokio::runtime::Handle,
        client: DaemonClient,
        launch_cwd: String,
        projects_root: Option<String>,
        repaint_ctx: Option<egui::Context>,
    ) -> Self {
        let (action_tx, action_rx) = mpsc::unbounded_channel();
        let (stream_tx, stream_rx) = mpsc::unbounded_channel();
        Self {
            rt,
            client,
            action_tx,
            action_rx,
            stream_tx,
            stream_rx,
            stream_handle: None,
            stream_reconnecting: false,
            repaint_ctx,
            daemon_online: false,
            daemon_version: None,
            projects_root,
            general_dir: None,
            launch_cwd,
            status_text: "Connecting to tillr-daemon...".to_string(),
            should_quit: false,
            focus: Focus::Composer,
            alt_pending_key: None,
            show_sidebar: false,
            show_right_sidebar: false,
            settings_section: None,
            settings_subscription: None,
            settings_models_open: false,
            show_terminal: false,
            focus_terminal_input: false,
            terminal: crate::terminal::TerminalManager::new(),
            right_sidebar: SettingsSidebarState::default(),
            sidebar_search: String::new(),
            focus_sidebar_search: false,
            show_all_history: false,
            show_automated: false,
            show_all_automated: false,
            selected_conv_idx: 0,
            scroll_selected_conv: false,
            projects: Vec::new(),
            conversations: Vec::new(),
            active_session: None,
            open_req_id: 0,
            opening_session: false,
            messages: Vec::new(),
            start_new_assistant: true,
            scroll_to_bottom: false,
            force_bottom_frames: 0,
            scroll_to_top: false,
            chat_scroll_delta: 0.0,
            chat_scroll_offset: 0.0,
            chat_max_scroll: 0.0,
            chat_stick_to_bottom: true,
            expanded_thinking: HashSet::new(),
            expanded_tools: HashSet::new(),
            show_all_details: false,
            composer: String::new(),
            focus_composer: false,
            composer_cursor_to_end: false,
            composer_vim: crate::vim::Vim::default(),
            unfocus_composer: false,
            pending_images: Vec::new(),
            pending_initial_message: None,
            queued_messages: Vec::new(),
            interrupted: None,
            interrupted_before_send: None,
            lost_reopen: None,
            replace_history: false,
            subagents: Vec::new(),
            activity_panel_expanded: false,
            activity_panel_had_running: false,
            expanded_activity_ids: HashSet::new(),
            delegations: Vec::new(),
            sides: crate::side_agent::SideState::default(),
            side_collapse: Default::default(),
            side_notice: None,
            side_cancel_pending: HashSet::new(),
            side_discard_pending: HashSet::new(),
            side_confirm_discard: None,
            side_errors: HashMap::new(),
            queued_sending: HashSet::new(),
            approvals: crate::approval::ApprovalState::default(),
            browser: crate::browser::BrowserGrant::default(),
            questions: crate::question::QuestionState::default(),
            delegation_cancel_pending: None,
            delegation_cancel_error: None,
            queued_by_conv: HashMap::new(),
            last_dispatched_queued: None,
            pending_interrupt_send: false,
            last_copied: None,
            home_agent: AgentType::Agy,
            native_config: None,
            native_config_loading: false,
            handoff_suggestion: None,
            handoff_busy: None,
            handoff_retry: None,
            handoff_target: None,
            handoff_error: None,
            handoff_continued: None,
            handoff_config: None,
            handoff_config_loading: false,
            handoff_config_saving: false,
            handoff_config_error: None,
            handoff_config_req_id: 0,
            handoff_config_prev: None,
            dictation: Default::default(),
            handoff_threshold_text: "75".to_string(),
            native_config_error: None,
            native_config_req_id: 0,
            native_billing_choice: None,
            home_folder_search: String::new(),
            home_folder_popup_was_open: false,
            open_home_folder_popup: false,
            extensions_loading_agy: false,
            extensions_loading_claude: false,
            extensions_loading_opencode: false,
            extensions_loading_codex: false,
            extensions_loading_copilot: false,
            extensions_loading_kimi: false,
            extensions_loading_grok: false,
            extensions_loading_mistral: false,
            extensions_loading_native: false,
            ext_settings: Default::default(),
            extensions_error_agy: None,
            extensions_error_claude: None,
            extensions_error_opencode: None,
            extensions_error_codex: None,
            extensions_error_copilot: None,
            extensions_error_kimi: None,
            extensions_error_grok: None,
            extensions_error_mistral: None,
            extensions_error_native: None,
            saw_v_press: false,
            pasted_image_on_press: false,
            modal: None,
            launch_opts: LaunchOptions::default(),
            agy_extensions: None,
            claude_extensions: None,
            opencode_extensions: None,
            codex_extensions: None,
            copilot_extensions: None,
            kimi_extensions: None,
            grok_extensions: None,
            mistral_extensions: None,
            native_extensions: None,
            quota: None,
            system: None,
            unread_notifications: Vec::new(),
            schedules: crate::schedules::SchedulesState::default(),
            window_focused: true,
            image_textures: HashMap::new(),
            rewind: crate::rewind::RewindState::default(),
            effort_sync: crate::effort::EffortSync::default(),
            remote: crate::remote_access::RemoteAccessUi::default(),
            autostart: None,
            connection: crate::connection::ConnectionUi::new(
                crate::connection::ClientSettings::default(),
                crate::connection::Source::Local,
            ),
            poller_handles: Vec::new(),
        }
    }

    pub(crate) fn send_action(
        tx: &mpsc::UnboundedSender<AppAction>,
        repaint: &Option<egui::Context>,
        action: AppAction,
    ) {
        let _ = tx.send(action);
        if let Some(ctx) = repaint {
            ctx.request_repaint();
        }
    }

    pub fn start_background_pollers(&mut self) {
        self.fetch_health();
        self.fetch_projects();
        self.fetch_conversations();
        self.fetch_quota(false);
        self.fetch_system();
        self.fetch_extensions(AgentType::Agy);
        self.fetch_extensions(AgentType::Claude);
        self.fetch_extensions(AgentType::Opencode);
        self.fetch_extensions(AgentType::Codex);

        // Global synced notifications stream
        let (notif_tx, mut notif_rx) = mpsc::unbounded_channel();
        let notif_handle =
            self.client
                .spawn_notifications_stream(&self.rt, notif_tx, self.repaint_ctx.clone());
        self.poller_handles.push(notif_handle);
        let action_tx_notif = self.action_tx.clone();
        let repaint_notif = self.repaint_ctx.clone();
        self.rt.spawn(async move {
            while let Some(ev) = notif_rx.recv().await {
                Self::send_action(
                    &action_tx_notif,
                    &repaint_notif,
                    AppAction::NotificationEvent(ev),
                );
            }
        });

        // Global synced schedules stream + initial fetch
        self.fetch_schedules();
        let (sched_tx, mut sched_rx) = mpsc::unbounded_channel();
        let sched_handle =
            self.client
                .spawn_schedules_stream(&self.rt, sched_tx, self.repaint_ctx.clone());
        self.poller_handles.push(sched_handle);
        let action_tx_sched = self.action_tx.clone();
        let repaint_sched = self.repaint_ctx.clone();
        self.rt.spawn(async move {
            while let Some(ev) = sched_rx.recv().await {
                Self::send_action(
                    &action_tx_sched,
                    &repaint_sched,
                    AppAction::Schedule(crate::schedules::ScheduleAppAction::StreamEvent(ev)),
                );
            }
        });

        // Periodic polling loop so UI stays fresh with zero idle busy-waiting
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        let repaint = self.repaint_ctx.clone();
        let poll_handle = self.rt.spawn(async move {
            let mut sys_tick = tokio::time::interval(std::time::Duration::from_secs(4));
            let mut conv_tick = tokio::time::interval(std::time::Duration::from_secs(10));
            let mut quota_tick = tokio::time::interval(std::time::Duration::from_secs(60));
            sys_tick.tick().await;
            conv_tick.tick().await;
            quota_tick.tick().await;
            loop {
                tokio::select! {
                    _ = sys_tick.tick() => {
                        let res = client.get_system().await.map_err(|e| e.to_string());
                        Self::send_action(&tx, &repaint, AppAction::SystemLoaded(res));
                    }
                    _ = conv_tick.tick() => {
                        let res = client.list_conversations(None).await.map_err(|e| e.to_string());
                        Self::send_action(&tx, &repaint, AppAction::ConversationsLoaded(res));
                        let res = client.list_projects().await.map_err(|e| e.to_string());
                        Self::send_action(&tx, &repaint, AppAction::ProjectsLoaded(res));
                    }
                    _ = quota_tick.tick() => {
                        let res = client.get_quota(false).await.map_err(|e| e.to_string());
                        Self::send_action(&tx, &repaint, AppAction::QuotaLoaded(res));
                    }
                }
            }
        });
        self.poller_handles.push(poll_handle);
    }

    pub fn poll_channels(&mut self) {
        while let Ok(action) = self.action_rx.try_recv() {
            self.handle_action(action);
        }
        while let Ok(sig) = self.stream_rx.try_recv() {
            self.handle_stream_signal(sig);
        }
    }

    pub const RECENT_CONVERSATIONS_LIMIT: usize = 15;

    fn matched_conversations(&self) -> Vec<&ConversationSummary> {
        let q = self.sidebar_search.trim().to_lowercase();
        self.conversations
            .iter()
            .filter(|c| {
                q.is_empty()
                    || c.title.to_lowercase().contains(&q)
                    || c.cwd.to_lowercase().contains(&q)
                    || c.label_path().to_lowercase().contains(&q)
            })
            .collect()
    }

    pub fn is_filtering_conversations(&self) -> bool {
        !self.sidebar_search.trim().is_empty()
    }

    /// Id of the open chat, which never moves into the Automated group.
    fn open_conversation_id(&self) -> Option<&str> {
        self.active_session
            .as_ref()
            .and_then(|s| s.conversation_id.as_deref())
    }

    /// Matches that belong to the Automated group. A running or open chat stays in the main list.
    fn is_grouped_automated(&self, c: &ConversationSummary) -> bool {
        c.automated
            && !c.running
            && c.running_subagents == 0
            && c.background_tasks == 0
            && self.open_conversation_id() != Some(c.id.as_str())
    }

    fn matched_normal(&self) -> Vec<&ConversationSummary> {
        let mut v = self.matched_conversations();
        v.retain(|c| !self.is_grouped_automated(c));
        v
    }

    fn matched_automated(&self) -> Vec<&ConversationSummary> {
        let mut v = self.matched_conversations();
        v.retain(|c| self.is_grouped_automated(c));
        v
    }

    /// Number of chats in the Automated group; the group is hidden when it is 0.
    pub fn automated_count(&self) -> usize {
        self.matched_automated().len()
    }

    /// The group is open on request, or while searching so that search still finds its chats.
    pub fn automated_open(&self) -> bool {
        self.show_automated || !self.sidebar_search.trim().is_empty()
    }

    /// Toggles the Automated group; a no-op while a search forces it open.
    pub fn toggle_automated_group(&mut self) {
        if self.sidebar_search.trim().is_empty() {
            self.show_automated = !self.show_automated;
        }
    }

    pub fn automated_hidden_count(&self) -> usize {
        if !self.automated_open() || self.show_all_automated {
            0
        } else {
            self.automated_count()
                .saturating_sub(Self::RECENT_CONVERSATIONS_LIMIT)
        }
    }

    /// Rows of the main list currently shown (the Automated rows follow them in
    /// `filtered_conversations`).
    pub fn visible_normal_count(&self) -> usize {
        let n = self.matched_normal().len();
        if self.is_filtering_conversations() || self.show_all_history {
            n
        } else {
            n.min(Self::RECENT_CONVERSATIONS_LIMIT)
        }
    }

    /// Rows in display order: the main list, then the Automated group when it is open.
    pub fn filtered_conversations(&self) -> Vec<&ConversationSummary> {
        let mut rows = self.matched_normal();
        if !(self.is_filtering_conversations() || self.show_all_history) {
            rows.truncate(Self::RECENT_CONVERSATIONS_LIMIT);
        }
        if self.automated_open() {
            let mut auto = self.matched_automated();
            if !self.show_all_automated {
                auto.truncate(Self::RECENT_CONVERSATIONS_LIMIT);
            }
            rows.extend(auto);
        }
        rows
    }

    pub fn hidden_conversations_count(&self) -> usize {
        if self.is_filtering_conversations() || self.show_all_history {
            0
        } else {
            self.matched_normal()
                .len()
                .saturating_sub(Self::RECENT_CONVERSATIONS_LIMIT)
        }
    }

    /// Ordered, filtered entries shown by every project picker: General,
    /// Pinned (daemon order), Recent (unpinned, newest first, capped), then the rest.
    pub fn project_entries(&self, query: &str) -> Vec<ProjectEntry<'_>> {
        let q = query.trim().to_lowercase();
        let recent = self.recent_project_indices();
        let mut out = Vec::new();
        if let Some(dir) = &self.general_dir
            // Name only: its path contains "shellgui" and must not shadow that repo.
            && GENERAL_NAME.to_lowercase().contains(&q)
        {
            out.push(ProjectEntry {
                name: GENERAL_NAME,
                path: dir,
                section: ProjectSection::General,
            });
        }
        let matches = |p: &ProjectInfo| {
            q.is_empty() || p.name.to_lowercase().contains(&q) || p.path.to_lowercase().contains(&q)
        };
        fn entry(p: &ProjectInfo, section: ProjectSection) -> ProjectEntry<'_> {
            ProjectEntry {
                name: &p.name,
                path: &p.path,
                section,
            }
        }
        for p in self.projects.iter().filter(|p| p.pinned && matches(p)) {
            out.push(entry(p, ProjectSection::Pinned));
        }
        for &i in &recent {
            let p = &self.projects[i];
            if matches(p) {
                out.push(entry(p, ProjectSection::Recent));
            }
        }
        for (i, p) in self.projects.iter().enumerate() {
            if !p.pinned && !recent.contains(&i) && matches(p) {
                out.push(entry(p, ProjectSection::Other));
            }
        }
        out
    }

    /// Indices into `self.projects` of the unpinned projects used most recently,
    /// newest first. Last use = newest conversation whose project folder is in the project.
    fn recent_project_indices(&self) -> Vec<usize> {
        let paths: Vec<String> = self
            .projects
            .iter()
            .map(|p| normalize_path(&p.path))
            .collect();
        let mut last: Vec<Option<&str>> = vec![None; self.projects.len()];
        for c in self.conversations.iter().filter(|c| !c.automated) {
            let cwd = normalize_path(c.label_path());
            for (i, pp) in paths.iter().enumerate() {
                if self.projects[i].pinned || !path_within(&cwd, pp) {
                    continue;
                }
                if last[i].is_none_or(|l| c.updated_at.as_str() > l) {
                    last[i] = Some(c.updated_at.as_str());
                }
            }
        }
        let mut used: Vec<(usize, &str)> = last
            .into_iter()
            .enumerate()
            .filter_map(|(i, l)| l.map(|l| (i, l)))
            .collect();
        // Newest first; stable sort keeps daemon order on ties.
        used.sort_by(|a, b| b.1.cmp(a.1));
        used.into_iter()
            .take(RECENT_PROJECTS_LIMIT)
            .map(|(i, _)| i)
            .collect()
    }

    /// Ask the daemon to (un)pin a project; the list updates when it answers.
    pub fn toggle_project_pin(&self, path: &str) {
        let pinned = !self.projects.iter().any(|p| p.path == path && p.pinned);
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        let repaint = self.repaint_ctx.clone();
        let path = path.to_string();
        self.rt.spawn(async move {
            let res = client
                .set_project_pinned(&path, pinned)
                .await
                .map_err(|e| e.to_string());
            Self::send_action(&tx, &repaint, AppAction::ProjectsLoaded(res));
        });
    }

    pub fn active_cwd(&self) -> String {
        if let Some(ref s) = self.active_session {
            return s.cwd.clone();
        }
        if !self.launch_cwd.is_empty() {
            let launch = &self.launch_cwd;
            let in_general = self
                .general_dir
                .as_deref()
                .is_some_and(|g| is_same_or_subpath(launch, g));
            let in_root = self
                .projects_root
                .as_deref()
                .is_some_and(|r| is_same_or_subpath(launch, r));
            let in_home = dirs::home_dir()
                .and_then(|h| h.to_str().map(str::to_string))
                .is_some_and(|h| is_same_or_subpath(launch, &h));
            if in_general || in_root || in_home {
                return launch.clone();
            }
            if let Some(ref g) = self.general_dir {
                return g.clone();
            }
            if let Some(ref root) = self.projects_root {
                return root.clone();
            }
            return launch.clone();
        }
        if let Some(ref g) = self.general_dir {
            return g.clone();
        }
        if let Some(p) = self.projects.first() {
            return p.path.clone();
        }
        self.projects_root
            .clone()
            .unwrap_or_else(|| ".".to_string())
    }

    pub fn fetch_health(&self) {
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        let repaint = self.repaint_ctx.clone();
        self.rt.spawn(async move {
            let res = client.health().await.map_err(|e| e.to_string());
            Self::send_action(&tx, &repaint, AppAction::HealthLoaded(res));
        });
    }

    pub fn fetch_projects(&self) {
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        let repaint = self.repaint_ctx.clone();
        self.rt.spawn(async move {
            let res = client.list_projects().await.map_err(|e| e.to_string());
            Self::send_action(&tx, &repaint, AppAction::ProjectsLoaded(res));
        });
    }

    pub fn fetch_conversations(&self) {
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        let repaint = self.repaint_ctx.clone();
        self.rt.spawn(async move {
            let res = client
                .list_conversations(None)
                .await
                .map_err(|e| e.to_string());
            Self::send_action(&tx, &repaint, AppAction::ConversationsLoaded(res));
        });
    }

    pub fn fetch_quota(&self, refresh: bool) {
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        let repaint = self.repaint_ctx.clone();
        self.rt.spawn(async move {
            let res = client.get_quota(refresh).await.map_err(|e| e.to_string());
            Self::send_action(&tx, &repaint, AppAction::QuotaLoaded(res));
        });
    }

    pub fn has_unread_conversation(&self, conv_id: &str) -> bool {
        self.unread_notifications
            .iter()
            .any(|n| !n.read && n.conversation_id.as_deref() == Some(conv_id))
    }

    pub fn set_window_focused(&mut self, focused: bool) {
        let regained = !self.window_focused && focused;
        self.window_focused = focused;
        if regained {
            self.mark_active_session_notifications_read();
        }
    }

    pub(crate) fn is_viewing_notification(&self, item: &NotificationItem) -> bool {
        // The Schedules page covers the chat, so nothing in it has been seen.
        if self.schedules.page_open {
            return false;
        }
        let Some(ref s) = self.active_session else {
            return false;
        };
        if !item.session_id.is_empty() && s.session_id == item.session_id {
            return true;
        }
        if let (Some(active_cid), Some(item_cid)) = (&s.conversation_id, &item.conversation_id) {
            return active_cid == item_cid;
        }
        false
    }

    pub(crate) fn mark_active_session_notifications_read(&mut self) {
        if self.schedules.page_open {
            return;
        }
        let Some(ref s) = self.active_session else {
            return;
        };
        let has_matching = self.unread_notifications.iter().any(|n| {
            (!n.session_id.is_empty() && n.session_id == s.session_id)
                || (s.conversation_id.is_some() && n.conversation_id == s.conversation_id)
        });
        if !has_matching {
            return;
        }
        self.mark_notifications_read(MarkNotificationsReadRequest {
            session_id: Some(s.session_id.clone()),
            conversation_id: s.conversation_id.clone(),
            ..Default::default()
        });
    }

    pub fn mark_notifications_read(&mut self, req: MarkNotificationsReadRequest) {
        // Optimistically remove matching unread items locally
        self.unread_notifications.retain(|n| {
            let matches = req.all.unwrap_or(false)
                || req
                    .ids
                    .as_ref()
                    .map(|ids| ids.contains(&n.id))
                    .unwrap_or(false)
                || (req.conversation_id.is_some() && n.conversation_id == req.conversation_id)
                || (req.session_id.is_some() && Some(&n.session_id) == req.session_id.as_ref());
            !matches
        });
        let client = self.client.clone();
        self.rt.spawn(async move {
            let _ = client.mark_notifications_read(&req).await;
        });
    }

    pub fn fetch_system(&self) {
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        let repaint = self.repaint_ctx.clone();
        self.rt.spawn(async move {
            let res = client.get_system().await.map_err(|e| e.to_string());
            Self::send_action(&tx, &repaint, AppAction::SystemLoaded(res));
        });
    }

    pub fn open_right_sidebar(&mut self) {
        // The settings sidebar belongs to a chat, so the Schedules page makes way for it.
        if self.leave_schedules_page(ScheduleLeave::Settings) {
            return;
        }
        if !self.right_sidebar.show_tariff
            && let Some(ref s) = self.system
        {
            self.right_sidebar.price_input = format!("{}", s.energy.price_per_kwh);
            self.right_sidebar.overhead_input = format!("{}", s.power.overhead_watts);
        }
        self.right_sidebar.error = None;
        self.show_right_sidebar = true;
        self.fetch_system();
    }

    /// Opens the right sidebar on Settings › Extensions for `agent`.
    pub fn open_extensions_settings(&mut self, agent: AgentType) {
        if self.leave_schedules_page(ScheduleLeave::Settings) {
            return;
        }
        self.open_right_sidebar();
        self.ext_settings.agent = agent;
        self.open_settings_section(SettingsSection::Extensions);
    }

    pub fn close_right_sidebar(&mut self) {
        self.leave_browse();
        self.show_right_sidebar = false;
        self.settings_section = None;
        self.close_settings_subscription();
    }

    pub fn open_settings_section(&mut self, section: SettingsSection) {
        self.leave_browse();
        self.settings_section = Some(section);
        self.close_settings_subscription();
        match section {
            SettingsSection::Models => {
                self.fetch_native_config();
                self.fetch_settings_models(false);
                self.fetch_provider_keys();
                if self.quota.is_none() {
                    self.fetch_quota(false);
                }
            }
            SettingsSection::Extensions => {
                self.ext_settings.all = true;
                self.ext_settings.shared_error = None;
                self.fetch_ext_shared();
                self.fetch_ext_mcp();
            }
            SettingsSection::System => {
                self.fetch_system();
            }
            SettingsSection::Handoff => {
                self.fetch_handoff_config();
            }
            SettingsSection::Dictation => {
                self.dictation.settings.error = None;
                self.fetch_transcription();
            }
            SettingsSection::RemoteAccess => {
                self.fetch_remote_access();
            }
            SettingsSection::Notifications => {}
        }
    }

    pub fn close_settings_section(&mut self) {
        self.leave_browse();
        self.settings_section = None;
        self.close_settings_subscription();
    }

    /// Opens the detail page of a subscription; the models section starts collapsed.
    pub fn open_settings_subscription(&mut self, agent: AgentType) {
        self.settings_subscription = Some(agent);
        self.settings_models_open = false;
    }

    /// Returns from the subscription page to the subscription list.
    pub fn close_settings_subscription(&mut self) {
        self.settings_subscription = None;
        self.settings_models_open = false;
    }

    pub fn toggle_settings_models(&mut self) {
        self.settings_models_open = !self.settings_models_open;
    }

    pub fn fetch_settings_models(&mut self, force: bool) {
        for agent in crate::protocol::AGENT_ORDER {
            self.fetch_settings_models_for(agent, force);
        }
    }

    pub fn fetch_settings_models_for(&mut self, agent: AgentType, force: bool) {
        let slot = settings_agent_slot(agent);
        let billing_mode = (agent == AgentType::Native)
            .then(|| self.native_config.as_ref().map(|c| c.billing_mode))
            .flatten();
        let cache_ok = self.right_sidebar.models_cache[slot].is_some()
            && (agent != AgentType::Native
                || native_models_cache_valid(self.right_sidebar.native_models_mode, billing_mode));
        if !force && (cache_ok || self.right_sidebar.models_loading[slot]) {
            return;
        }
        let req_id = self.right_sidebar.models_req_id[slot].wrapping_add(1);
        self.right_sidebar.models_req_id[slot] = req_id;
        self.right_sidebar.models_loading[slot] = true;
        self.right_sidebar.models_error[slot] = None;
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        let repaint = self.repaint_ctx.clone();
        self.rt.spawn(async move {
            let result = client
                .get_models(agent, billing_mode)
                .await
                .map_err(|e| e.to_string());
            Self::send_action(
                &tx,
                &repaint,
                AppAction::SettingsModelsLoaded {
                    agent,
                    req_id,
                    billing_mode,
                    result,
                },
            );
        });
    }

    pub fn fetch_provider_keys(&mut self) {
        if self.right_sidebar.provider_keys_loading {
            return;
        }
        let req_id = self.right_sidebar.provider_keys_req_id.wrapping_add(1);
        self.right_sidebar.provider_keys_req_id = req_id;
        self.right_sidebar.provider_keys_loading = true;
        self.right_sidebar.provider_keys_error = None;
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        let repaint = self.repaint_ctx.clone();
        self.rt.spawn(async move {
            let result = client.get_provider_keys().await.map_err(|e| e.to_string());
            Self::send_action(
                &tx,
                &repaint,
                AppAction::ProviderKeysLoaded { req_id, result },
            );
        });
    }

    pub fn save_provider_key(&mut self, agent: AgentType, api_key: Option<String>) {
        let slot = settings_agent_slot(agent);
        if self.right_sidebar.key_saving[slot] {
            return;
        }
        // Invalidate any in-flight GET so a pre-save snapshot cannot overwrite the saved state.
        self.right_sidebar.provider_keys_req_id =
            self.right_sidebar.provider_keys_req_id.wrapping_add(1);
        self.right_sidebar.provider_keys_loading = false;
        self.right_sidebar.key_saving[slot] = true;
        self.right_sidebar.key_error[slot] = None;
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        let repaint = self.repaint_ctx.clone();
        self.rt.spawn(async move {
            let result = client
                .set_provider_key(agent, api_key.as_deref())
                .await
                .map_err(|e| e.to_string());
            Self::send_action(&tx, &repaint, AppAction::ProviderKeySaved { agent, result });
        });
    }

    pub fn provider_key_for(&self, agent: AgentType) -> Option<&ProviderKeyInfo> {
        self.right_sidebar.provider_keys[settings_agent_slot(agent)].as_ref()
    }

    pub fn key_saving_for(&self, agent: AgentType) -> bool {
        self.right_sidebar.key_saving[settings_agent_slot(agent)]
    }

    pub fn key_error_for(&self, agent: AgentType) -> Option<&str> {
        self.right_sidebar.key_error[settings_agent_slot(agent)].as_deref()
    }

    pub fn start_edit_provider_key(&mut self, agent: AgentType) {
        let slot = settings_agent_slot(agent);
        self.right_sidebar.editing_key_agent = Some(agent);
        self.right_sidebar.key_draft.clear();
        self.right_sidebar.key_error[slot] = None;
    }

    pub fn cancel_edit_provider_key(&mut self) {
        if let Some(agent) = self.right_sidebar.editing_key_agent.take() {
            let slot = settings_agent_slot(agent);
            self.right_sidebar.key_error[slot] = None;
        }
        self.right_sidebar.key_draft.clear();
    }

    fn apply_provider_keys(&mut self, resp: ProviderKeysResponse) {
        for key in resp.keys {
            let slot = settings_agent_slot(key.agent);
            self.right_sidebar.provider_keys[slot] = Some(key);
        }
    }

    /// True when the settings draft differs from the last loaded daemon config.
    pub fn native_draft_dirty(&self) -> bool {
        let draft = &self.right_sidebar.native_draft;
        match &self.native_config {
            Some(cfg) => *draft != NativeConfigDraft::from_config(cfg),
            None => draft.billing_mode.is_some(),
        }
    }

    fn apply_native_config(&mut self, cfg: NativeConfigInfo, reset_draft: bool) {
        if reset_draft {
            self.right_sidebar.native_draft = NativeConfigDraft::from_config(&cfg);
        }
        let before = self.native_billing_mode();
        self.native_config = Some(cfg);
        // The default changed under an untouched toggle: the chosen model belongs to the old mode.
        if self.native_billing_mode() != before {
            self.launch_opts
                .set_model_for(AgentType::Native, None, None, None);
        }
        // The model list depends on the saved billing mode.
        self.fetch_settings_models_for(AgentType::Native, true);
    }

    pub fn settings_models_for(&self, agent: AgentType) -> Option<&ModelsResponse> {
        self.right_sidebar.models_cache[settings_agent_slot(agent)].as_ref()
    }

    pub fn settings_models_failed(&self, agent: AgentType) -> bool {
        self.right_sidebar.models_error[settings_agent_slot(agent)].is_some()
    }

    #[cfg(test)]
    pub fn settings_models_req_id(&self, agent: AgentType) -> u64 {
        self.right_sidebar.models_req_id[settings_agent_slot(agent)]
    }

    pub fn settings_models_loading(&self, agent: AgentType) -> bool {
        self.right_sidebar.models_loading[settings_agent_slot(agent)]
    }

    pub fn settings_models_error(&self, agent: AgentType) -> Option<&str> {
        self.right_sidebar.models_error[settings_agent_slot(agent)].as_deref()
    }

    pub fn toggle_right_sidebar(&mut self) {
        // While the page hides the sidebar, toggling it means showing it.
        if self.show_right_sidebar && !self.schedules.page_open {
            self.close_right_sidebar();
        } else {
            self.open_right_sidebar();
        }
    }

    /// Terminal key + default cwd for the current view: the active chat, or — on the home
    /// screen before the first message creates a session — the selected folder.
    pub fn terminal_target(&self) -> (String, String) {
        match &self.active_session {
            Some(s) => (s.session_id.clone(), s.cwd.clone()),
            None => {
                let cwd = self.active_cwd();
                (crate::terminal::folder_terminal_key(&cwd), cwd)
            }
        }
    }

    pub fn toggle_terminal(&mut self) {
        let hidden_by_page = self.schedules.page_open;
        if self.leave_schedules_page(ScheduleLeave::Terminal) {
            return;
        }
        self.show_terminal = hidden_by_page || !self.show_terminal;
        if self.show_terminal {
            let (key, cwd) = self.terminal_target();
            self.terminal.ensure(&key, &cwd);
            self.focus_terminal_input = true;
            self.unfocus_composer = true;
        }
    }

    pub fn test_daemon_connection(&mut self) {
        self.right_sidebar.testing_connection = true;
        self.right_sidebar.connection_status = None;
        self.fetch_health();
    }

    pub fn send_test_notification(&mut self) {
        let res = crate::sys_notify::send(
            "tillr · Test notifica",
            "Le notifiche desktop funzionano correttamente.",
            "normal",
            None,
        );
        match res {
            Ok(_) => {
                self.right_sidebar.notif_status =
                    Some((true, "Test notification sent.".to_string()));
            }
            Err(err) => {
                self.right_sidebar.notif_status =
                    Some((false, format!("notification command unavailable: {err}")));
            }
        }
    }

    pub fn update_energy_settings(&mut self, req: UpdateEnergySettingsRequest) {
        self.right_sidebar.saving = true;
        self.right_sidebar.error = None;
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        let repaint = self.repaint_ctx.clone();
        self.rt.spawn(async move {
            let res = client
                .update_energy_settings(&req)
                .await
                .map_err(|e| e.to_string());
            Self::send_action(&tx, &repaint, AppAction::SystemLoaded(res));
        });
    }

    pub fn update_keep_awake(&mut self, enabled: bool) {
        self.right_sidebar.keep_awake_saving = true;
        self.right_sidebar.keep_awake_error = None;
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        let repaint = self.repaint_ctx.clone();
        self.rt.spawn(async move {
            let res = client
                .update_keep_awake(enabled)
                .await
                .map_err(|e| e.to_string());
            Self::send_action(&tx, &repaint, AppAction::KeepAwakeUpdated(res));
        });
    }

    fn active_queue_key(&self) -> Option<String> {
        self.active_session.as_ref().map(|s| {
            s.conversation_id
                .clone()
                .unwrap_or_else(|| s.session_id.clone())
        })
    }

    fn stash_active_queue(&mut self) {
        if self.queued_messages.is_empty() {
            return;
        }
        if let Some(key) = self.active_queue_key() {
            let drained = std::mem::take(&mut self.queued_messages);
            self.queued_by_conv.insert(key, drained);
        } else {
            self.queued_messages.clear();
        }
    }

    pub fn open_conversation(&mut self, conv: &ConversationSummary) {
        if self.leave_schedules_page(ScheduleLeave::Conversation(Box::new(conv.clone()))) {
            return;
        }
        self.open_conversation_impl(conv, false);
    }

    /// With `keep_view` the visible chat (transcript, session, queue) stays until the reopen
    /// succeeds; used when the daemon forgot the session and may still be coming back.
    fn open_conversation_impl(&mut self, conv: &ConversationSummary, keep_view: bool) {
        self.mark_notifications_read(MarkNotificationsReadRequest {
            conversation_id: Some(conv.id.clone()),
            ..Default::default()
        });
        self.open_req_id = self.open_req_id.wrapping_add(1);
        let req_id = self.open_req_id;
        if let Some(handle) = self.stream_handle.take() {
            handle.abort();
        }
        self.replace_history = keep_view;
        self.opening_session = true;
        self.pending_initial_message = None;
        if keep_view {
            self.status_text = format!("Reconnecting {} ({})...", conv.title, conv.agent.label());
        } else {
            self.return_to_prompt();
            self.stash_active_queue();
            self.reset_handoff_state();
            self.rewind.reset();
            self.active_session = None;
            self.interrupted = None;
            self.interrupted_before_send = None;
            self.lost_reopen = None;
            self.queued_messages = self.queued_by_conv.remove(&conv.id).unwrap_or_default();
            self.clear_activity_state();
            self.clear_delegations();
            self.clear_sides();
            self.approvals.clear();
            self.questions.clear();
            self.last_dispatched_queued = None;
            self.pending_interrupt_send = false;
            self.messages.clear();
            self.expanded_thinking.clear();
            self.expanded_tools.clear();
            self.start_new_assistant = true;
            self.scroll_to_bottom = true;
            self.force_bottom_frames = 4;
            self.close_transient_modals();
            self.status_text = format!("Opening {} ({})...", conv.title, conv.agent.label());
        }

        let client = self.client.clone();
        let tx = self.action_tx.clone();
        let repaint = self.repaint_ctx.clone();
        let conv_id = conv.id.clone();
        let agent = conv.agent;
        self.rt.spawn(async move {
            let res = client
                .read_conversation(agent, &conv_id)
                .await
                .map_err(|e| e.to_string());
            Self::send_action(
                &tx,
                &repaint,
                AppAction::HistoryLoaded {
                    req_id,
                    result: res,
                },
            );
        });

        let client2 = self.client.clone();
        let tx2 = self.action_tx.clone();
        let repaint2 = self.repaint_ctx.clone();
        let title = conv.title.clone();
        let project_cwd = conv.project_cwd.clone();
        let req = CreateSessionRequest {
            agent: conv.agent,
            cwd: if conv.cwd.trim().is_empty() {
                self.general_dir.clone().unwrap_or_default()
            } else {
                conv.cwd.clone()
            },
            conversation_id: Some(conv.id.clone()),
            permission_mode: None,
            model: None,
            effort: None,
            disable_skills: None,
            disabled_skill_ids: None,
            safe_mode: None,
            // Reopening keeps the daemon's stored Chrome value.
            chrome: None,
            enabled_mcps: None,
            worktree: None,
            // Reopening keeps the session's stored billing mode.
            billing_mode: None,
            handoff_from_session_id: None,
        };
        self.rt.spawn(async move {
            let res = client2
                .create_session(&req)
                .await
                .map(|mut resp| {
                    resp.project_cwd = resp.project_cwd.or(project_cwd);
                    resp
                })
                .map_err(|e| e.to_string());
            Self::send_action(
                &tx2,
                &repaint2,
                AppAction::SessionCreated {
                    req_id,
                    title,
                    result: res,
                },
            );
        });
    }

    /// Reload the checkpoint list of the active chat; failures (not a git repo) hide the controls.
    pub fn fetch_checkpoints(&mut self) {
        let Some(session_id) = self.active_session.as_ref().map(|s| s.session_id.clone()) else {
            return;
        };
        self.rewind.req_id = self.rewind.req_id.wrapping_add(1);
        let req_id = self.rewind.req_id;
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        let repaint = self.repaint_ctx.clone();
        self.rt.spawn(async move {
            let result = client
                .list_checkpoints(&session_id)
                .await
                .map(|r| r.checkpoints)
                .map_err(|e| e.to_string());
            Self::send_action(
                &tx,
                &repaint,
                AppAction::CheckpointsLoaded {
                    session_id,
                    req_id,
                    result,
                },
            );
        });
    }

    /// Rewind is offered only on an idle chat with no rewind in flight.
    pub fn can_rewind(&self) -> bool {
        self.rewind.pending.is_none()
            && !self.opening_session
            && self
                .active_session
                .as_ref()
                .is_some_and(|s| s.status == SessionStatus::Idle)
    }

    pub fn open_rewind_modal(&mut self, seq: u64) {
        if !self.can_rewind() {
            return;
        }
        let Some(target) = self
            .rewind
            .checkpoints
            .iter()
            .find(|c| c.seq == seq)
            .cloned()
        else {
            return;
        };
        let Some(session_id) = self.active_session.as_ref().map(|s| s.session_id.clone()) else {
            return;
        };
        self.modal = Some(Modal::Rewind(crate::rewind::RewindModal {
            session_id,
            target,
            error: None,
        }));
    }

    pub fn confirm_rewind(&mut self) {
        let Some(Modal::Rewind(m)) = &self.modal else {
            return;
        };
        let seq = m.target.seq;
        let modal_session = m.session_id.clone();
        let Some(session_id) = self.active_session.as_ref().map(|s| s.session_id.clone()) else {
            return;
        };
        // Never send a seq that belongs to another session.
        if modal_session != session_id {
            self.modal = None;
            return;
        }
        if !self.can_rewind() {
            return;
        }
        self.rewind.pending = Some(seq);
        self.rewind.pending_event = None;
        self.rewind.processed = None;
        if let Some(Modal::Rewind(m)) = &mut self.modal {
            m.error = None;
        }
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        let repaint = self.repaint_ctx.clone();
        self.rt.spawn(async move {
            let result = client
                .rewind_session(&session_id, seq)
                .await
                .map_err(|e| e.to_string());
            Self::send_action(
                &tx,
                &repaint,
                AppAction::RewindDone {
                    session_id,
                    seq,
                    result,
                },
            );
        });
    }

    fn handle_rewind_done(
        &mut self,
        session_id: String,
        seq: u64,
        result: Result<RewindResponse, String>,
    ) {
        if !self.is_active_session(&session_id) {
            return;
        }
        let event_flag = self.rewind.pending_event.take();
        self.rewind.pending = None;
        match result {
            Ok(resp) => {
                self.rewind.processed = Some(seq);
                self.apply_rewind(
                    seq,
                    resp.conversation_rewound,
                    resp.restored_files.len(),
                    Some(resp.prompt),
                );
            }
            Err(err) => {
                // The event beat a failed response: the rewind did happen.
                if let Some(conversation_rewound) = event_flag {
                    let n = self.checkpoint_file_count(seq);
                    self.apply_rewind(seq, conversation_rewound, n, None);
                } else if let Some(Modal::Rewind(m)) = &mut self.modal {
                    m.error = Some(crate::rewind::error_text(&err));
                }
            }
        }
    }

    fn checkpoint_file_count(&self, seq: u64) -> usize {
        self.rewind
            .checkpoints
            .iter()
            .find(|c| c.seq == seq)
            .and_then(|c| c.files_changed.as_ref())
            .map_or(0, Vec::len)
    }

    /// Rewind from another client (or a late event of ours).
    fn handle_rewound_event(&mut self, seq: u64, conversation_rewound: bool) {
        use crate::rewind::EventDisposition;
        if self.rewind.classify_event(seq, conversation_rewound) != EventDisposition::External {
            return;
        }
        let n = self.checkpoint_file_count(seq);
        self.apply_rewind(seq, conversation_rewound, n, None);
    }

    /// Truncate the transcript (when the conversation was rewound), restore the prompt into the
    /// composer, show the notice and reload the checkpoints.
    fn apply_rewind(
        &mut self,
        seq: u64,
        conversation_rewound: bool,
        restored: usize,
        prompt: Option<String>,
    ) {
        let Some(session_id) = self.active_session.as_ref().map(|s| s.session_id.clone()) else {
            return;
        };
        let from_this_client = prompt.is_some();
        if conversation_rewound {
            let msg_id = crate::rewind::message_for_seq(&self.rewind.mapped, seq);
            match msg_id.and_then(|id| crate::rewind::truncate_from(&mut self.messages, &id)) {
                Some((idx, text)) => {
                    let keep = prompt.filter(|p| !p.is_empty()).unwrap_or(text);
                    let len = self.messages.len();
                    self.rewind.notices.retain(|n| n.pos <= idx);
                    self.rewind.msg_seq.retain(|_, s| *s < seq);
                    // Another client's rewind must not clobber a draft or steal focus.
                    if from_this_client || self.composer.trim().is_empty() {
                        self.composer = keep;
                        self.focus_composer = true;
                        self.composer_cursor_to_end = true;
                    }
                    self.start_new_assistant = true;
                    self.scroll_to_bottom = true;
                    self.push_rewind_notice(session_id, len, seq, true, restored);
                }
                None => {
                    // Unknown turn: show what we can and reload the transcript.
                    if let Some(p) = prompt.filter(|p| !p.is_empty())
                        && (from_this_client || self.composer.trim().is_empty())
                    {
                        self.composer = p;
                        self.focus_composer = true;
                        self.composer_cursor_to_end = true;
                    }
                    let len = self.messages.len();
                    self.push_rewind_notice(session_id, len, seq, true, restored);
                    self.reload_history();
                }
            }
        } else {
            let len = self.messages.len();
            self.push_rewind_notice(session_id, len, seq, false, restored);
        }
        if from_this_client || matches!(&self.modal, Some(Modal::Rewind(m)) if m.target.seq == seq)
        {
            self.modal = None;
        }
        self.rewind.remap(&self.messages);
        self.fetch_checkpoints();
    }

    fn push_rewind_notice(
        &mut self,
        session_id: String,
        pos: usize,
        seq: u64,
        conversation_rewound: bool,
        restored: usize,
    ) {
        self.rewind.notices.push(crate::rewind::RewindNotice {
            session_id,
            pos,
            text: crate::rewind::notice_text(seq, conversation_rewound, restored),
        });
    }

    /// Replace the transcript with the daemon's history of the active conversation.
    fn reload_history(&mut self) {
        let Some((agent, conv_id)) = self
            .active_session
            .as_ref()
            .and_then(|s| s.conversation_id.clone().map(|c| (s.agent, c)))
        else {
            return;
        };
        self.open_req_id = self.open_req_id.wrapping_add(1);
        let req_id = self.open_req_id;
        self.replace_history = true;
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        let repaint = self.repaint_ctx.clone();
        self.rt.spawn(async move {
            let res = client
                .read_conversation(agent, &conv_id)
                .await
                .map_err(|e| e.to_string());
            Self::send_action(
                &tx,
                &repaint,
                AppAction::HistoryLoaded {
                    req_id,
                    result: res,
                },
            );
        });
    }

    fn build_create_session_request(
        &self,
        agent: AgentType,
        cwd: String,
        permission_mode: Option<ClaudePermissionMode>,
    ) -> CreateSessionRequest {
        CreateSessionRequest {
            agent,
            cwd,
            conversation_id: None,
            permission_mode: if agent == AgentType::Claude {
                permission_mode
            } else {
                None
            },
            model: self.launch_opts.model_for(agent).map(|s| s.to_string()),
            effort: self.launch_opts.effort_for(agent),
            disable_skills: if self.launch_opts.disable_skills {
                Some(true)
            } else {
                None
            },
            disabled_skill_ids: Some(self.launch_opts.disabled_skills_for(agent))
                .filter(|ids| !ids.is_empty())
                .map(<[String]>::to_vec),
            // OpenCode has no safe mode.
            safe_mode: if self.launch_opts.safe_mode && agent != AgentType::Opencode {
                Some(true)
            } else {
                None
            },
            chrome: (self.launch_opts.chrome && agent == AgentType::Claude).then_some(true),
            enabled_mcps: self.launch_opts.to_enabled_mcps(),
            worktree: self.launch_opts.worktree.then_some(true),
            // Send exactly what the UI shows, even before the daemon config has loaded.
            billing_mode: (agent == AgentType::Native).then(|| self.native_billing_mode()),
            handoff_from_session_id: None,
        }
    }

    /// Mode chosen on the home screen, else the daemon default once known.
    fn native_billing_choice_or_config(&self) -> Option<NativeBillingMode> {
        self.native_billing_choice
            .or(self.native_config.as_ref().map(|c| c.billing_mode))
    }

    /// Billing mode shown for the next native chat (daemon default until the user picks one).
    pub fn native_billing_mode(&self) -> NativeBillingMode {
        self.native_billing_choice_or_config()
            .unwrap_or(NativeBillingMode::ApiKey)
    }

    /// True when the next native chat would need an API key that is not configured.
    pub fn native_launch_blocked(&self) -> bool {
        self.home_agent == AgentType::Native
            && native_billing_blocked(
                self.native_billing_mode(),
                self.provider_key_for(AgentType::Native)
                    .map(|k| k.configured),
            )
    }

    /// Picks the billing mode of the next native chat; the model resets to the default.
    pub fn select_native_billing(&mut self, mode: NativeBillingMode) {
        if self.native_billing_mode() != mode {
            self.launch_opts
                .set_model_for(AgentType::Native, None, None, None);
        }
        self.native_billing_choice = Some(mode);
        self.right_sidebar.provider_keys_error = None;
    }

    /// Loads the daemon's native config and key status once for the home controls.
    pub fn ensure_native_billing_data(&mut self) {
        if self.native_config.is_none()
            && !self.native_config_loading
            && self.native_config_error.is_none()
        {
            self.fetch_native_config();
        }
        if self.provider_key_for(AgentType::Native).is_none()
            && !self.right_sidebar.provider_keys_loading
            && self.right_sidebar.provider_keys_error.is_none()
        {
            self.fetch_provider_keys();
        }
    }

    pub fn fetch_native_config(&mut self) {
        let req_id = self.native_config_req_id.wrapping_add(1);
        self.native_config_req_id = req_id;
        self.native_config_loading = true;
        self.native_config_error = None;
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        let repaint = self.repaint_ctx.clone();
        self.rt.spawn(async move {
            let res = client.get_native_config().await.map_err(|e| e.to_string());
            Self::send_action(
                &tx,
                &repaint,
                AppAction::NativeConfigLoaded {
                    req_id,
                    result: res,
                },
            );
        });
    }

    pub fn save_native_config(&mut self) {
        if self.right_sidebar.native_saving {
            return;
        }
        self.right_sidebar.native_saving = true;
        self.right_sidebar.native_error = None;
        // A completed save must win over any older in-flight GET.
        let req_id = self.native_config_req_id.wrapping_add(1);
        self.native_config_req_id = req_id;
        self.native_config_loading = false;
        let req = self.right_sidebar.native_draft.to_request();
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        let repaint = self.repaint_ctx.clone();
        self.rt.spawn(async move {
            let res = client
                .update_native_config(&req)
                .await
                .map_err(|e| e.to_string());
            Self::send_action(&tx, &repaint, AppAction::NativeConfigSaved(res));
        });
    }

    pub fn create_new_session(
        &mut self,
        agent: AgentType,
        cwd: String,
        permission_mode: Option<ClaudePermissionMode>,
    ) {
        if self.leave_schedules_page(ScheduleLeave::NewSession {
            agent,
            cwd: cwd.clone(),
            permission_mode,
        }) {
            return;
        }
        self.open_new_session(agent, cwd, permission_mode, None);
    }

    /// [`Self::create_new_session`], optionally continuing the session of a handoff.
    fn open_new_session(
        &mut self,
        agent: AgentType,
        cwd: String,
        permission_mode: Option<ClaudePermissionMode>,
        handoff_from_session_id: Option<String>,
    ) {
        self.close_clean_schedules_page();
        self.stash_active_queue();
        self.reset_handoff_state();
        self.rewind.reset();
        self.open_req_id = self.open_req_id.wrapping_add(1);
        let req_id = self.open_req_id;
        if let Some(handle) = self.stream_handle.take() {
            handle.abort();
        }
        self.active_session = None;
        self.interrupted = None;
        self.interrupted_before_send = None;
        self.lost_reopen = None;
        self.opening_session = true;
        self.queued_messages.clear();
        self.clear_activity_state();
        self.clear_delegations();
        self.clear_sides();
        self.browser.reset("");
        self.approvals.clear();
        self.questions.clear();
        self.last_dispatched_queued = None;
        self.pending_interrupt_send = false;
        self.messages.clear();
        self.expanded_thinking.clear();
        self.expanded_tools.clear();
        self.start_new_assistant = true;
        self.scroll_to_bottom = true;
        self.close_transient_modals();
        self.status_text = format!("Starting new {} session...", agent.label());

        let client = self.client.clone();
        let tx = self.action_tx.clone();
        let repaint = self.repaint_ctx.clone();
        let req = CreateSessionRequest {
            handoff_from_session_id,
            ..self.build_create_session_request(agent, cwd, permission_mode)
        };
        self.launch_opts.chrome = false;
        self.launch_opts.worktree = false;
        self.rt.spawn(async move {
            let res = client.create_session(&req).await.map_err(|e| e.to_string());
            Self::send_action(
                &tx,
                &repaint,
                AppAction::SessionCreated {
                    req_id,
                    title: "New".to_string(),
                    result: res,
                },
            );
        });
    }

    pub fn start_launch_session(&mut self, agent: AgentType) {
        self.home_agent = agent;
        let cwd = self.active_cwd();
        let permission_mode = if agent == AgentType::Claude {
            self.launch_opts.permission_mode
        } else {
            None
        };
        self.create_new_session(agent, cwd, permission_mode);
    }

    /// Starts an empty chat with the active chat's agent and folder (home when no chat is open).
    pub fn new_chat_here(&mut self) {
        if self.pending_initial_message.is_some() || self.opening_session {
            self.status_text = "Starting session, please wait...".to_string();
            return;
        }
        let target = self
            .active_session
            .as_ref()
            .filter(|s| !s.cwd.trim().is_empty())
            .map(|s| (s.agent, s.cwd.clone()));
        match target {
            Some((agent, cwd)) => {
                self.modal = None;
                self.create_new_session(agent, cwd, None);
            }
            None => self.go_home(),
        }
    }

    /// Replaces the daemon client: stops the pollers and streams, drops the old daemon's
    /// state and starts everything again against the new one.
    pub fn swap_client(
        &mut self,
        cfg: &crate::config::AppConfig,
        mut settings: crate::connection::ClientSettings,
    ) {
        // The snapshot may predate a toggle made while the connection was being applied.
        settings.vim_mode = self.connection.settings.vim_mode;
        let req_id = self.connection.req_id;
        let client = match DaemonClient::new(cfg) {
            Ok(c) => c,
            Err(e) => {
                self.connection.finish(req_id, false, format!("✗ {e}"));
                return;
            }
        };
        for h in self.poller_handles.drain(..) {
            h.abort();
        }
        self.close_schedules_page();
        self.go_home();
        // Fresh channels act as the connection generation: tasks of the old client still
        // hold the old senders, whose receivers are dropped here, so their late responses
        // and stream signals are discarded instead of touching the new connection's state.
        (self.action_tx, self.action_rx) = mpsc::unbounded_channel();
        (self.stream_tx, self.stream_rx) = mpsc::unbounded_channel();
        self.client = client;
        self.projects.clear();
        self.conversations.clear();
        self.quota = None;
        self.system = None;
        // Reset every in-flight guard and daemon-scoped cache: completions of the old
        // connection are discarded with its channels, so a guard left set would stay stuck.
        self.remote = Default::default();
        self.right_sidebar = Default::default();
        self.queued_by_conv.clear();
        self.stream_reconnecting = false;
        self.general_dir = None;
        self.unread_notifications.clear();
        self.schedules.reset_for_connection();
        self.delegation_cancel_pending = None;
        self.delegation_cancel_error = None;
        self.native_config = None;
        self.native_config_loading = false;
        self.native_config_error = None;
        self.native_config_req_id = self.native_config_req_id.wrapping_add(1);
        self.handoff_suggestion = None;
        self.handoff_busy = None;
        self.handoff_target = None;
        self.handoff_continued = None;
        self.handoff_error = None;
        self.handoff_retry = None;
        self.handoff_config = None;
        self.handoff_config_loading = false;
        self.handoff_config_saving = false;
        self.handoff_config_error = None;
        self.handoff_config_req_id = self.handoff_config_req_id.wrapping_add(1);
        self.handoff_config_prev = None;
        self.dictation.reset_for_connection();
        self.extensions_loading_agy = false;
        self.extensions_loading_claude = false;
        self.extensions_loading_opencode = false;
        self.extensions_loading_codex = false;
        self.extensions_loading_copilot = false;
        self.extensions_loading_kimi = false;
        self.extensions_loading_grok = false;
        self.extensions_loading_mistral = false;
        self.extensions_loading_native = false;
        self.extensions_error_agy = None;
        self.extensions_error_claude = None;
        self.extensions_error_opencode = None;
        self.extensions_error_codex = None;
        self.extensions_error_copilot = None;
        self.extensions_error_kimi = None;
        self.extensions_error_grok = None;
        self.extensions_error_mistral = None;
        self.extensions_error_native = None;
        self.agy_extensions = None;
        self.claude_extensions = None;
        self.opencode_extensions = None;
        self.codex_extensions = None;
        self.copilot_extensions = None;
        self.kimi_extensions = None;
        self.grok_extensions = None;
        self.mistral_extensions = None;
        self.native_extensions = None;
        self.daemon_online = false;
        self.daemon_version = None;
        self.projects_root = cfg.projects_root.clone();
        let source = match settings.mode {
            crate::connection::Mode::Local => crate::connection::Source::Local,
            crate::connection::Mode::Remote => crate::connection::Source::Settings,
        };
        self.connection.source = source;
        self.connection.settings = settings;
        self.connection
            .finish(req_id, true, "✓ Connected".to_string());
        self.start_background_pollers();
        self.fetch_remote_access();
        self.status_text = format!("Connected to {}", self.client.base_url());
    }

    /// Makes the prompt the typing target again, in insert mode.
    pub fn return_to_prompt(&mut self) {
        self.focus = Focus::Composer;
        self.composer_vim.enter_insert();
    }

    pub fn go_home(&mut self) {
        if self.leave_schedules_page(ScheduleLeave::Home) {
            return;
        }
        self.return_to_prompt();
        self.stash_active_queue();
        self.rewind.reset();
        self.open_req_id = self.open_req_id.wrapping_add(1);
        self.opening_session = false;
        if let Some(handle) = self.stream_handle.take() {
            handle.abort();
        }
        self.active_session = None;
        self.interrupted = None;
        self.interrupted_before_send = None;
        self.lost_reopen = None;
        self.pending_initial_message = None;
        self.queued_messages.clear();
        self.clear_activity_state();
        self.clear_delegations();
        self.clear_sides();
        self.browser.reset("");
        self.approvals.clear();
        self.questions.clear();
        self.last_dispatched_queued = None;
        self.pending_interrupt_send = false;
        self.messages.clear();
        self.expanded_thinking.clear();
        self.expanded_tools.clear();
        self.start_new_assistant = true;
        self.modal = None;
        self.home_folder_search.clear();
        self.open_home_folder_popup = false;
        self.status_text = "Ready".to_string();
    }

    #[allow(dead_code)]
    pub fn open_new_chat_modal(&mut self) {
        let target_cwd = self.active_cwd();
        let entries = self.project_entries("");
        let default_idx = entries
            .iter()
            .position(|p| normalize_path(p.path) == normalize_path(&target_cwd))
            .or_else(|| {
                entries
                    .iter()
                    .position(|p| is_same_or_subpath(&target_cwd, p.path))
            })
            .unwrap_or(0);
        let default_agent = self
            .active_session
            .as_ref()
            .map(|s| s.agent)
            .unwrap_or(AgentType::Agy);
        let perm_idx = ClaudePermissionMode::ALL
            .iter()
            .position(|p| *p == self.launch_opts.effective_permission_mode())
            .unwrap_or(0);
        self.modal = Some(Modal::NewChat(NewChatModal {
            agent: default_agent,
            project_idx: default_idx,
            selected_path: entries.get(default_idx).map(|e| e.path.to_string()),
            permission_idx: perm_idx,
            query: String::new(),
            focus_search: true,
        }));
        if self.extensions_for(default_agent).is_none() && !self.extensions_loading(default_agent) {
            self.fetch_extensions(default_agent);
        }
    }

    pub fn open_command_palette(&mut self) {
        self.modal = Some(Modal::CommandPalette(CommandPaletteModal {
            query: String::new(),
            selected: 0,
            focus_input: true,
        }));
    }

    pub fn open_model_picker(&mut self) {
        if let Some(ref session) = self.active_session {
            let agent = session.agent;
            self.open_model_picker_for(agent, false);
        } else {
            let agent = self.home_agent;
            self.open_model_picker_for(agent, true);
        }
    }

    pub fn open_launch_model_picker(&mut self, agent: AgentType) {
        self.open_model_picker_for(agent, true);
    }

    fn open_model_picker_for(&mut self, agent: AgentType, for_launch: bool) {
        self.modal = Some(Modal::ModelPicker(ModelPickerModal {
            target_agent: agent,
            for_launch,
            loading: true,
            models: Vec::new(),
            default_model: None,
            selected: 0,
            error: None,
        }));
        // Native model lists depend on the billing mode of the chat being configured.
        let billing_mode = if agent != AgentType::Native {
            None
        } else if for_launch {
            Some(self.native_billing_mode())
        } else {
            self.active_session.as_ref().and_then(|s| s.billing_mode)
        };
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        let repaint = self.repaint_ctx.clone();
        self.rt.spawn(async move {
            let res = client
                .get_models(agent, billing_mode)
                .await
                .map_err(|e| e.to_string());
            Self::send_action(&tx, &repaint, AppAction::ModelsLoaded(res));
        });
    }

    pub fn extensions_for(&self, agent: AgentType) -> Option<&ExtensionsResponse> {
        match agent {
            AgentType::Agy => self.agy_extensions.as_ref(),
            AgentType::Claude => self.claude_extensions.as_ref(),
            AgentType::Opencode => self.opencode_extensions.as_ref(),
            AgentType::Codex => self.codex_extensions.as_ref(),
            AgentType::Copilot => self.copilot_extensions.as_ref(),
            AgentType::Kimi => self.kimi_extensions.as_ref(),
            AgentType::Grok => self.grok_extensions.as_ref(),
            AgentType::Mistral => self.mistral_extensions.as_ref(),
            AgentType::Native => self.native_extensions.as_ref(),
        }
    }

    pub fn extensions_loading(&self, agent: AgentType) -> bool {
        match agent {
            AgentType::Agy => self.extensions_loading_agy,
            AgentType::Claude => self.extensions_loading_claude,
            AgentType::Opencode => self.extensions_loading_opencode,
            AgentType::Codex => self.extensions_loading_codex,
            AgentType::Copilot => self.extensions_loading_copilot,
            AgentType::Kimi => self.extensions_loading_kimi,
            AgentType::Grok => self.extensions_loading_grok,
            AgentType::Mistral => self.extensions_loading_mistral,
            AgentType::Native => self.extensions_loading_native,
        }
    }

    fn set_extensions_loading(&mut self, agent: AgentType, loading: bool) {
        match agent {
            AgentType::Agy => self.extensions_loading_agy = loading,
            AgentType::Claude => self.extensions_loading_claude = loading,
            AgentType::Opencode => self.extensions_loading_opencode = loading,
            AgentType::Codex => self.extensions_loading_codex = loading,
            AgentType::Copilot => self.extensions_loading_copilot = loading,
            AgentType::Kimi => self.extensions_loading_kimi = loading,
            AgentType::Grok => self.extensions_loading_grok = loading,
            AgentType::Mistral => self.extensions_loading_mistral = loading,
            AgentType::Native => self.extensions_loading_native = loading,
        }
    }

    pub fn extensions_error(&self, agent: AgentType) -> Option<&str> {
        match agent {
            AgentType::Agy => self.extensions_error_agy.as_deref(),
            AgentType::Claude => self.extensions_error_claude.as_deref(),
            AgentType::Opencode => self.extensions_error_opencode.as_deref(),
            AgentType::Codex => self.extensions_error_codex.as_deref(),
            AgentType::Copilot => self.extensions_error_copilot.as_deref(),
            AgentType::Kimi => self.extensions_error_kimi.as_deref(),
            AgentType::Grok => self.extensions_error_grok.as_deref(),
            AgentType::Mistral => self.extensions_error_mistral.as_deref(),
            AgentType::Native => self.extensions_error_native.as_deref(),
        }
    }

    pub fn set_extensions_error(&mut self, agent: AgentType, err: Option<String>) {
        match agent {
            AgentType::Agy => self.extensions_error_agy = err,
            AgentType::Claude => self.extensions_error_claude = err,
            AgentType::Opencode => self.extensions_error_opencode = err,
            AgentType::Codex => self.extensions_error_codex = err,
            AgentType::Copilot => self.extensions_error_copilot = err,
            AgentType::Kimi => self.extensions_error_kimi = err,
            AgentType::Grok => self.extensions_error_grok = err,
            AgentType::Mistral => self.extensions_error_mistral = err,
            AgentType::Native => self.extensions_error_native = err,
        }
    }

    pub fn should_auto_fetch_extensions(&self, agent: AgentType) -> bool {
        self.extensions_for(agent).is_none()
            && !self.extensions_loading(agent)
            && self.extensions_error(agent).is_none()
    }

    /// Forgets the lists shown in chat Options after a change made in Settings; they reload on use.
    pub fn invalidate_extensions(&mut self) {
        for agent in crate::extensions::MCP_ENGINES {
            self.set_extensions_error(agent, None);
        }
        self.agy_extensions = None;
        self.claude_extensions = None;
        self.opencode_extensions = None;
        self.codex_extensions = None;
        self.copilot_extensions = None;
        self.kimi_extensions = None;
        self.grok_extensions = None;
        self.mistral_extensions = None;
        self.native_extensions = None;
    }

    pub fn ensure_extensions_loaded(&mut self, agent: AgentType) {
        if self.should_auto_fetch_extensions(agent) {
            self.fetch_extensions(agent);
        }
    }

    pub fn fetch_ext_catalog(&mut self, agent: AgentType) {
        if matches!(
            agent,
            AgentType::Copilot | AgentType::Kimi | AgentType::Grok | AgentType::Mistral
        ) {
            self.ext_settings.loading = false;
            return;
        }
        self.ext_settings.loading = true;
        self.ext_settings.error = None;
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        let repaint = self.repaint_ctx.clone();
        self.rt.spawn(async move {
            let result = client
                .get_extensions_catalog(agent)
                .await
                .map_err(|e| e.to_string());
            Self::send_action(&tx, &repaint, AppAction::ExtCatalogLoaded { agent, result });
        });
    }

    pub fn fetch_ext_mcp(&mut self) {
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        let repaint = self.repaint_ctx.clone();
        self.rt.spawn(async move {
            let res = client.get_mcp_servers().await.map_err(|e| e.to_string());
            Self::send_action(&tx, &repaint, AppAction::ExtMcpLoaded(res));
        });
    }

    pub fn select_ext_agent(&mut self, agent: AgentType) {
        self.close_ext_forms();
        self.ext_settings.all = false;
        self.ext_settings.agent = agent;
        self.ext_settings.error = None;
        self.ext_settings.shared_error = None;
        self.fetch_ext_catalog(agent);
        self.fetch_ext_shared();
    }

    /// An open form belongs to the tab it was opened from.
    fn close_ext_forms(&mut self) {
        self.leave_browse();
        self.ext_settings.draft = None;
        self.ext_settings.skill = None;
    }

    pub fn select_ext_all(&mut self) {
        self.close_ext_forms();
        self.ext_settings.all = true;
        self.ext_settings.error = None;
        self.ext_settings.shared_error = None;
        self.fetch_ext_shared();
    }

    pub fn fetch_ext_shared(&mut self) {
        if self.ext_settings.shared_busy() {
            return;
        }
        self.ext_settings.shared_seq += 1;
        let seq = self.ext_settings.shared_seq;
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        let repaint = self.repaint_ctx.clone();
        self.rt.spawn(async move {
            let result = client
                .get_shared_extensions()
                .await
                .map_err(|e| e.to_string());
            Self::send_action(&tx, &repaint, AppAction::ExtSharedLoaded { seq, result });
        });
    }

    /// Switches a shared item for every engine; the row changes when the daemon answers.
    pub fn toggle_ext_shared(
        &mut self,
        kind: crate::extensions::RowKind,
        id: String,
        enabled: bool,
    ) {
        if self.ext_settings.shared_busy() || self.ext_settings.saving {
            return;
        }
        self.ext_settings.toggling = Some(format!("{}:{id}", kind.api_kind()));
        self.ext_settings.shared_seq += 1;
        self.ext_settings.shared_error = None;
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        let repaint = self.repaint_ctx.clone();
        let payload = ToggleSharedExtensionRequest {
            kind: kind.api_kind().to_string(),
            id,
            enabled,
        };
        self.rt.spawn(async move {
            let result = client
                .toggle_shared_extension(&payload)
                .await
                .map_err(|e| e.to_string());
            Self::send_action(&tx, &repaint, AppAction::ExtSharedToggled(result));
        });
    }

    pub fn submit_ext_skill(&mut self) {
        if self.ext_settings.shared_busy() {
            return;
        }
        let Some(draft) = self.ext_settings.skill.as_mut() else {
            return;
        };
        draft.error = None;
        let payload = CreateSharedSkillRequest {
            name: draft.name.trim().to_string(),
            description: draft.description.trim().to_string(),
            instructions: draft.instructions.clone(),
        };
        self.ext_settings.skill_saving = true;
        self.ext_settings.shared_seq += 1;
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        let repaint = self.repaint_ctx.clone();
        self.rt.spawn(async move {
            let result = client
                .create_shared_skill(&payload)
                .await
                .map_err(|e| e.to_string());
            Self::send_action(&tx, &repaint, AppAction::ExtSkillSaved(result));
        });
    }

    /// Reloads the engine tab's catalog after a shared change.
    pub fn refresh_ext_engine_tab(&mut self) {
        if !self.ext_settings.all {
            self.fetch_ext_catalog(self.ext_settings.agent);
        }
    }

    pub fn toggle_ext_row(&mut self, kind: crate::extensions::RowKind, id: String, enabled: bool) {
        if self.ext_settings.toggling.is_some() {
            return;
        }
        let agent = self.ext_settings.agent;
        self.ext_settings.toggling = Some(format!("{}:{id}", kind.api_kind()));
        self.ext_settings.error = None;
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        let repaint = self.repaint_ctx.clone();
        let payload = ToggleExtensionRequest {
            agent,
            kind: kind.api_kind().to_string(),
            id,
            enabled,
        };
        self.rt.spawn(async move {
            let result = client
                .toggle_extension(&payload)
                .await
                .map(|_| ())
                .map_err(|e| e.to_string());
            Self::send_action(&tx, &repaint, AppAction::ExtToggled { agent, result });
        });
    }

    /// Persists a new managed-MCP config; the draft stays open until the save succeeds.
    pub fn save_ext_mcp(&mut self, cfg: ManagedMcpConfig) {
        self.ext_settings.saving = true;
        self.ext_settings.mcp_error = None;
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        let repaint = self.repaint_ctx.clone();
        self.rt.spawn(async move {
            let res = client
                .put_mcp_servers(&cfg)
                .await
                .map_err(|e| e.to_string());
            Self::send_action(&tx, &repaint, AppAction::ExtMcpSaved(res));
        });
    }

    /// Validates the open draft and saves it.
    pub fn submit_ext_draft(&mut self) {
        let Some(draft) = self.ext_settings.draft.clone() else {
            return;
        };
        // Never PUT without the loaded config: it would replace every managed server.
        let Some(base) = self.ext_settings.mcp.clone() else {
            if let Some(d) = self.ext_settings.draft.as_mut() {
                d.error = Some("MCP servers are not loaded yet".into());
            }
            return;
        };
        if self.ext_settings.saving {
            return;
        }
        match crate::extensions::apply_upsert(&base, &draft) {
            Ok(cfg) => {
                self.save_ext_mcp(cfg);
                self.ext_settings.saving_draft = true;
            }
            Err(e) => {
                if let Some(d) = self.ext_settings.draft.as_mut() {
                    d.error = Some(e);
                }
            }
        }
    }

    pub fn delete_ext_mcp(&mut self, scope: &str, id: &str) {
        if !self.ext_settings.can_edit_mcp() {
            return;
        }
        let Some(base) = self.ext_settings.mcp.clone() else {
            return;
        };
        self.save_ext_mcp(crate::extensions::apply_delete(&base, scope, id));
        self.ext_settings.saving_draft = false;
    }

    pub fn fetch_extensions(&mut self, agent: AgentType) {
        if self.extensions_loading(agent) {
            return;
        }
        self.set_extensions_loading(agent, true);
        self.set_extensions_error(agent, None);
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        let repaint = self.repaint_ctx.clone();
        self.rt.spawn(async move {
            let res = client
                .get_extensions(agent)
                .await
                .map_err(|e| e.to_string());
            Self::send_action(
                &tx,
                &repaint,
                AppAction::ExtensionsLoaded { agent, result: res },
            );
        });
    }

    pub fn close_transient_modals(&mut self) {
        if matches!(
            self.modal,
            Some(
                Modal::AgentPicker
                    | Modal::Options(_)
                    | Modal::Commands(_)
                    | Modal::Rewind(_)
                    | Modal::SideDiff(_)
            )
        ) {
            self.modal = None;
        }
    }

    pub fn open_agent_picker(&mut self) {
        self.modal = Some(Modal::AgentPicker);
    }

    pub fn is_agent_picker_open(&self) -> bool {
        matches!(self.modal, Some(Modal::AgentPicker))
    }

    pub fn select_home_agent(&mut self, agent: AgentType) {
        self.home_agent = agent;
        if agent == AgentType::Native {
            // Explicit action: allow another attempt after an earlier failed load.
            self.native_config_error = None;
            self.right_sidebar.provider_keys_error = None;
        }
        self.focus_composer = true;
        self.modal = None;
    }

    pub fn open_options_modal(&mut self, for_launch: bool) {
        let actual_for_launch = for_launch || self.active_session.is_none();
        let agent = if actual_for_launch {
            self.home_agent
        } else {
            self.active_session
                .as_ref()
                .map(|s| s.agent)
                .unwrap_or(self.home_agent)
        };
        self.modal = Some(Modal::Options(OptionsModal {
            for_launch: actual_for_launch,
        }));
        // Another client may have changed the list; the old one stays visible while this loads.
        self.fetch_extensions(agent);
    }

    #[cfg_attr(not(test), allow(dead_code))]
    pub fn open_commands_modal(&mut self, for_launch: bool) {
        let actual_for_launch = for_launch || self.active_session.is_none();
        self.modal = Some(Modal::Commands(CommandsModal {
            for_launch: actual_for_launch,
        }));
    }

    #[cfg_attr(not(test), allow(dead_code))]
    pub fn is_options_modal_open(&self, for_launch: bool) -> bool {
        matches!(self.modal, Some(Modal::Options(ref m)) if m.for_launch == for_launch)
    }

    #[cfg_attr(not(test), allow(dead_code))]
    pub fn is_commands_modal_open(&self, for_launch: bool) -> bool {
        matches!(self.modal, Some(Modal::Commands(ref m)) if m.for_launch == for_launch)
    }

    /// Switches the active session's model; `None` goes back to the agent's default.
    pub fn apply_model(&mut self, model: Option<String>) {
        let Some(ref session) = self.active_session else {
            return;
        };
        let session_id = session.session_id.clone();
        self.status_text = format!(
            "Switching model to {}...",
            model.as_deref().unwrap_or(DEFAULT_MODEL_LABEL)
        );
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        let repaint = self.repaint_ctx.clone();
        self.rt.spawn(async move {
            let res = client
                .update_session(
                    &session_id,
                    &UpdateSessionRequest {
                        model: Some(model),
                        ..Default::default()
                    },
                )
                .await
                .map_err(|e| e.to_string());
            Self::send_action(&tx, &repaint, AppAction::SessionUpdated(session_id, res));
        });
    }

    pub fn toggle_claude_chrome(&mut self) {
        let Some(ref session) = self.active_session else {
            return;
        };
        if session.agent != AgentType::Claude {
            return;
        }
        let next = !session.chrome;
        let session_id = session.session_id.clone();
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        let repaint = self.repaint_ctx.clone();
        self.rt.spawn(async move {
            let res = client
                .update_session(
                    &session_id,
                    &UpdateSessionRequest {
                        chrome: Some(next),
                        ..Default::default()
                    },
                )
                .await
                .map_err(|e| e.to_string());
            Self::send_action(&tx, &repaint, AppAction::SessionUpdated(session_id, res));
        });
    }

    /// Browser grant of the open chat, when the daemon reported one.
    pub fn session_browser(&self) -> Option<&SessionBrowserStatus> {
        let session = self.active_session.as_ref()?;
        self.browser.status(&session.session_id)
    }

    fn fetch_session_browser(&mut self, session_id: String) {
        let ticket = self.browser.begin_get(&session_id);
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        let repaint = self.repaint_ctx.clone();
        self.rt.spawn(async move {
            let result = client
                .get_session_browser(&session_id)
                .await
                .map_err(|e| e.to_string());
            Self::send_action(&tx, &repaint, AppAction::BrowserLoaded { ticket, result });
        });
    }

    /// Turns the Browser grant of the open chat on or off; applies at once.
    pub fn set_session_browser(&mut self, enabled: bool) {
        let Some(session_id) = self.active_session.as_ref().map(|s| s.session_id.clone()) else {
            return;
        };
        let Some(ticket) = self.browser.begin_put(&session_id) else {
            return;
        };
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        let repaint = self.repaint_ctx.clone();
        self.rt.spawn(async move {
            let result = client
                .set_session_browser(&session_id, enabled)
                .await
                .map_err(|e| e.to_string());
            Self::send_action(&tx, &repaint, AppAction::BrowserSet { ticket, result });
        });
    }

    pub fn update_session_settings(&mut self, req: UpdateSessionRequest) {
        let Some(ref session) = self.active_session else {
            return;
        };
        let session_id = session.session_id.clone();
        self.status_text = "Updating session options...".to_string();
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        let repaint = self.repaint_ctx.clone();
        self.rt.spawn(async move {
            let res = client
                .update_session(&session_id, &req)
                .await
                .map_err(|e| e.to_string());
            Self::send_action(&tx, &repaint, AppAction::SessionUpdated(session_id, res));
        });
    }

    pub fn insert_into_composer(&mut self, text: &str) {
        self.composer = crate::commands::insert_command_text(&self.composer, text);
        self.focus_composer = true;
        self.composer_cursor_to_end = true;
    }

    pub fn run_quick_command(&mut self, cmd: &crate::commands::QuickCommand) {
        if matches!(self.modal, Some(Modal::Commands(_))) {
            self.modal = None;
        }

        match cmd.mode {
            crate::commands::CommandMode::Insert => {
                self.insert_into_composer(cmd.command);
            }
            crate::commands::CommandMode::Send => {
                if let Some(session) = self.active_session.as_ref() {
                    let is_busy = session.status == SessionStatus::Running
                        || !self.queued_messages.is_empty()
                        || self.opening_session;
                    if is_busy {
                        self.insert_into_composer(cmd.command);
                    } else {
                        self.send_text_and_images(cmd.command.to_string(), None);
                    }
                } else {
                    // On Home, always insert into draft rather than spawning an empty session.
                    self.insert_into_composer(cmd.command);
                }
            }
        }
    }

    pub fn send_composer(&mut self) {
        let text = self.composer.trim().to_string();
        if text.is_empty() && self.pending_images.is_empty() {
            return;
        }
        if self.active_session.is_none() {
            if self.pending_initial_message.is_some() {
                self.status_text = "Starting session, please wait...".to_string();
                return;
            }
            if self.native_launch_blocked() {
                self.status_text = NATIVE_NO_KEY_WARNING.to_string();
                return;
            }
            let raw_images: Vec<(ImageAttachment, usize)> =
                std::mem::take(&mut self.pending_images);
            self.composer.clear();
            self.pending_initial_message = Some((text, raw_images));
            self.start_launch_session(self.home_agent);
            return;
        }
        if self
            .active_session
            .as_ref()
            .map(|s| s.status == SessionStatus::Running)
            .unwrap_or(false)
            || !self.queued_messages.is_empty()
        {
            let Some(session_id) = self.active_session.as_ref().map(|s| s.session_id.clone())
            else {
                return;
            };
            let raw_images: Vec<(ImageAttachment, usize)> =
                std::mem::take(&mut self.pending_images);
            let images: Vec<ImageAttachment> =
                raw_images.iter().map(|(img, _)| img.clone()).collect();
            let images_opt = if images.is_empty() {
                None
            } else {
                Some(images)
            };
            if let Some(last) = self.messages.last_mut() {
                last.question_options = None;
            }
            let pending_id = format!("pending-{}", Utc::now().timestamp_millis());
            self.composer.clear();
            self.queued_messages.push(QueuedMessage {
                id: pending_id.clone(),
                text: text.clone(),
                images: raw_images.clone(),
            });
            self.status_text = format!(
                "Message queued ({}) · Ctrl+Enter to send in parallel",
                self.queued_messages.len()
            );
            let restore_draft = Some((text.clone(), raw_images));
            let client = self.client.clone();
            let tx = self.action_tx.clone();
            let repaint = self.repaint_ctx.clone();
            self.rt.spawn(async move {
                let result = client
                    .enqueue_message(&session_id, text, images_opt)
                    .await
                    .map_err(|e| e.to_string());
                let _ = tx.send(AppAction::QueueSynced {
                    session_id,
                    pending_id: Some(pending_id),
                    restore_draft,
                    result,
                });
                if let Some(ctx) = repaint {
                    ctx.request_repaint();
                }
            });
            return;
        }
        self.composer.clear();
        let images: Vec<ImageAttachment> =
            self.pending_images.drain(..).map(|(img, _)| img).collect();
        let images_opt = if images.is_empty() {
            None
        } else {
            Some(images)
        };
        self.send_text_and_images(text, images_opt);
    }

    /// Interrupts the running turn (if any) and sends the composer draft or next queued message immediately.
    pub fn interrupt_and_send_now(&mut self) {
        let Some(session_id) = self.active_session.as_ref().map(|s| s.session_id.clone()) else {
            return;
        };
        let draft_text = self.composer.trim().to_string();
        let has_draft = !draft_text.is_empty() || !self.pending_images.is_empty();
        if !has_draft && self.queued_messages.is_empty() {
            return;
        }
        let (text_opt, images_opt, restore_draft) = if has_draft {
            let raw_images: Vec<(ImageAttachment, usize)> =
                std::mem::take(&mut self.pending_images);
            let images: Vec<ImageAttachment> =
                raw_images.iter().map(|(img, _)| img.clone()).collect();
            self.composer.clear();
            (
                Some(draft_text.clone()),
                if images.is_empty() {
                    None
                } else {
                    Some(images)
                },
                Some((draft_text, raw_images)),
            )
        } else {
            (None, None, None)
        };
        self.status_text = "Interrupting turn to send message immediately...".to_string();
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        let repaint = self.repaint_ctx.clone();
        self.rt.spawn(async move {
            let result = client
                .interrupt_and_send(&session_id, text_opt, images_opt)
                .await
                .map_err(|e| e.to_string());
            let _ = tx.send(AppAction::QueueSynced {
                session_id,
                pending_id: None,
                restore_draft,
                result,
            });
            if let Some(ctx) = repaint {
                ctx.request_repaint();
            }
        });
    }

    /// Sends the composer draft in a parallel side agent without interrupting the running turn.
    /// When the draft is empty, promotes the first non-pending queued message instead.
    pub fn send_side_now(&mut self) {
        let Some(session_id) = self.active_session.as_ref().map(|s| s.session_id.clone()) else {
            return;
        };
        let draft_text = self.composer.trim().to_string();
        let has_draft = !draft_text.is_empty() || !self.pending_images.is_empty();
        if !has_draft {
            if let Some(first_id) = self
                .queued_messages
                .iter()
                .find(|m| !m.id.starts_with("pending-"))
                .map(|m| m.id.clone())
            {
                self.send_queued_side(&first_id);
            }
            return;
        }
        let raw_images: Vec<(ImageAttachment, usize)> = std::mem::take(&mut self.pending_images);
        let images: Vec<ImageAttachment> = raw_images.iter().map(|(img, _)| img.clone()).collect();
        let images_opt = (!images.is_empty()).then_some(images);
        self.composer.clear();
        self.side_notice = None;
        self.status_text = "Sending message to parallel agent...".to_string();
        let restore_draft = Some((draft_text.clone(), raw_images));
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        let repaint = self.repaint_ctx.clone();
        self.rt.spawn(async move {
            let result = client
                .send_side(&session_id, draft_text, images_opt)
                .await
                .map_err(|e| e.to_string());
            let _ = tx.send(AppAction::SideSent {
                session_id,
                restore_draft,
                result,
            });
            if let Some(ctx) = repaint {
                ctx.request_repaint();
            }
        });
    }

    /// Removes a queued item first, then sends it to a parallel side agent.
    pub fn send_queued_side(&mut self, queue_id: &str) {
        self.dispatch_queued_action(queue_id, QueuedSendAction::ParallelSide);
    }

    /// Removes a queued item first, then sends it via Stop & send (interrupting the main turn).
    pub fn interrupt_and_send_queued(&mut self, queue_id: &str) {
        self.dispatch_queued_action(queue_id, QueuedSendAction::StopAndSend);
    }

    fn dispatch_queued_action(&mut self, queue_id: &str, action: QueuedSendAction) {
        if queue_id.starts_with("pending-") || self.queued_sending.contains(queue_id) {
            return;
        }
        let Some(session_id) = self.active_session.as_ref().map(|s| s.session_id.clone()) else {
            return;
        };
        let Some(pos) = self.queued_messages.iter().position(|m| m.id == queue_id) else {
            return;
        };
        let item = self.queued_messages.remove(pos);
        self.queued_sending.insert(item.id.clone());
        self.side_notice = None;
        self.status_text = match action {
            QueuedSendAction::ParallelSide => "Sending queued message in parallel...".to_string(),
            QueuedSendAction::StopAndSend => {
                "Interrupting turn to send queued message...".to_string()
            }
        };
        let qid = item.id.clone();
        let text = item.text.clone();
        let images: Vec<ImageAttachment> = item.images.iter().map(|(img, _)| img.clone()).collect();
        let images_opt = (!images.is_empty()).then_some(images);
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        let repaint = self.repaint_ctx.clone();
        // Run the entire DELETE -> POST -> re-enqueue-on-error sequence inside one task so
        // switching chats mid-flight can never strand or drop the queued message.
        self.rt.spawn(async move {
            let outcome = match client.remove_queued_message_status(&session_id, &qid).await {
                Err(err) => QueuedActionOutcome::RemoveFailed(err.to_string()),
                Ok(res) if !res.removed => QueuedActionOutcome::AlreadyGone(res.queue),
                Ok(_) => match action {
                    QueuedSendAction::ParallelSide => {
                        match client
                            .send_side(&session_id, text.clone(), images_opt.clone())
                            .await
                        {
                            Ok(side_res) => QueuedActionOutcome::SideSent(Box::new(side_res)),
                            Err(err) => {
                                let err_str = err.to_string();
                                let error =
                                    if crate::side_agent::is_outdated_daemon_side_error(&err_str) {
                                        crate::side_agent::OUTDATED_DAEMON_SIDE_MESSAGE.to_string()
                                    } else {
                                        err_str
                                    };
                                let reenqueue = client
                                    .enqueue_message(&session_id, text, images_opt)
                                    .await
                                    .map_err(|e| e.to_string());
                                QueuedActionOutcome::SendFailed { error, reenqueue }
                            }
                        }
                    }
                    QueuedSendAction::StopAndSend => {
                        match client
                            .interrupt_and_send(&session_id, Some(text.clone()), images_opt.clone())
                            .await
                        {
                            Ok(queue) => QueuedActionOutcome::InterruptedAndSent(queue),
                            Err(err) => {
                                let error = format!("Failed to interrupt turn: {err}");
                                let reenqueue = client
                                    .enqueue_message(&session_id, text, images_opt)
                                    .await
                                    .map_err(|e| e.to_string());
                                QueuedActionOutcome::SendFailed { error, reenqueue }
                            }
                        }
                    }
                },
            };
            let _ = tx.send(AppAction::QueuedActionFinished {
                session_id,
                pos,
                item,
                outcome,
            });
            if let Some(ctx) = repaint {
                ctx.request_repaint();
            }
        });
    }

    fn restore_draft_if_empty(&mut self, text: String, images: Vec<(ImageAttachment, usize)>) {
        if self.composer.trim().is_empty() && self.pending_images.is_empty() {
            self.composer = text;
            self.pending_images = images;
        }
    }

    /// Restores a message that could neither be sent nor re-enqueued without silently dropping it.
    fn restore_unsent_item(&mut self, text: String, images: Vec<(ImageAttachment, usize)>) -> bool {
        if self.composer.trim().is_empty() && self.pending_images.is_empty() {
            self.composer = text;
            self.pending_images = images;
            false
        } else {
            if !text.trim().is_empty() {
                if !self.composer.is_empty() && !self.composer.ends_with('\n') {
                    self.composer.push_str("\n\n");
                }
                self.composer.push_str(&text);
            }
            if self.pending_images.is_empty() && !images.is_empty() {
                self.pending_images = images;
            }
            true
        }
    }

    pub fn cancel_side(&mut self, side_id: &str) {
        let Some(session_id) = self.active_session.as_ref().map(|s| s.session_id.clone()) else {
            return;
        };
        let side_id = side_id.to_string();
        if self.side_cancel_pending.contains(&side_id) {
            return;
        }
        self.side_cancel_pending.insert(side_id.clone());
        self.side_errors.remove(&side_id);
        self.status_text = "Stopping parallel agent...".to_string();
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        let repaint = self.repaint_ctx.clone();
        self.rt.spawn(async move {
            let result = client
                .cancel_side(&session_id, &side_id)
                .await
                .map(|r| r.cancelled)
                .map_err(|e| e.to_string());
            let _ = tx.send(AppAction::SideCancelled {
                session_id,
                side_id,
                result,
            });
            if let Some(ctx) = repaint {
                ctx.request_repaint();
            }
        });
    }

    pub fn open_side_diff(&mut self, side_id: &str) {
        let Some(session_id) = self.active_session.as_ref().map(|s| s.session_id.clone()) else {
            return;
        };
        let branch = self
            .sides
            .find(side_id)
            .and_then(|entry| entry.info.branch.clone());
        let side_id = side_id.to_string();
        self.side_errors.remove(&side_id);
        self.modal = Some(Modal::SideDiff(crate::side_agent::SideDiffModal {
            side_id: side_id.clone(),
            branch,
            loading: true,
            diff: None,
            error: None,
        }));
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        let repaint = self.repaint_ctx.clone();
        self.rt.spawn(async move {
            let result = client
                .side_diff(&session_id, &side_id)
                .await
                .map(|r| r.diff)
                .map_err(|e| e.to_string());
            let _ = tx.send(AppAction::SideDiffLoaded {
                session_id,
                side_id,
                result,
            });
            if let Some(ctx) = repaint {
                ctx.request_repaint();
            }
        });
    }

    pub fn discard_side_worktree(&mut self, side_id: &str) {
        let Some(session_id) = self.active_session.as_ref().map(|s| s.session_id.clone()) else {
            return;
        };
        let side_id = side_id.to_string();
        if self.side_discard_pending.contains(&side_id) {
            return;
        }
        self.side_confirm_discard = None;
        self.side_discard_pending.insert(side_id.clone());
        self.side_errors.remove(&side_id);
        self.status_text = "Discarding parallel agent worktree...".to_string();
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        let repaint = self.repaint_ctx.clone();
        self.rt.spawn(async move {
            let result = client
                .discard_side_worktree(&session_id, &side_id)
                .await
                .map(|r| r.discarded)
                .map_err(|e| e.to_string());
            let _ = tx.send(AppAction::SideWorktreeDiscarded {
                session_id,
                side_id,
                result,
            });
            if let Some(ctx) = repaint {
                ctx.request_repaint();
            }
        });
    }

    pub fn remove_queued_message(&mut self, idx: usize) {
        if idx >= self.queued_messages.len() {
            return;
        }
        if self.queued_sending.contains(&self.queued_messages[idx].id) {
            return;
        }
        let removed = self.queued_messages.remove(idx);
        if self.composer.is_empty() && self.pending_images.is_empty() {
            self.composer = removed.text;
            self.pending_images = removed.images;
        }
        if self.queued_messages.is_empty() {
            self.pending_interrupt_send = false;
        }
        if !removed.id.starts_with("pending-")
            && let Some(session_id) = self.active_session.as_ref().map(|s| s.session_id.clone())
        {
            let queue_id = removed.id;
            let client = self.client.clone();
            let tx = self.action_tx.clone();
            let repaint = self.repaint_ctx.clone();
            self.rt.spawn(async move {
                let result = client
                    .remove_queued_message(&session_id, &queue_id)
                    .await
                    .map_err(|e| e.to_string());
                let _ = tx.send(AppAction::QueueSynced {
                    session_id,
                    pending_id: None,
                    restore_draft: None,
                    result,
                });
                if let Some(ctx) = repaint {
                    ctx.request_repaint();
                }
            });
        }
    }

    pub fn dispatch_next_queued(&mut self) -> bool {
        if self.active_session.is_none() || self.queued_messages.is_empty() {
            return false;
        }
        if self
            .active_session
            .as_ref()
            .map(|s| s.status == SessionStatus::Running)
            .unwrap_or(false)
        {
            return false;
        }
        let next = self.queued_messages.remove(0);
        self.last_dispatched_queued = Some(next.clone());
        let images: Vec<ImageAttachment> = next.images.into_iter().map(|(img, _)| img).collect();
        let images_opt = if images.is_empty() {
            None
        } else {
            Some(images)
        };
        self.send_text_and_images(next.text, images_opt);
        true
    }

    pub fn send_text_and_images(&mut self, text: String, images: Option<Vec<ImageAttachment>>) {
        let Some(ref mut session) = self.active_session else {
            self.status_text = "Select agy or claude to start a new chat first".to_string();
            return;
        };
        if matches!(self.modal, Some(Modal::Options(_))) {
            self.modal = None;
        }
        if let Some(last) = self.messages.last_mut() {
            last.question_options = None;
        }
        self.messages.push(ChatMessage {
            id: format!("local-user-{}", Utc::now().timestamp_millis()),
            role: MessageRole::User,
            text: text.clone(),
            images: images.clone(),
            thinking: None,
            tool_calls: None,
            parts: None,
            question_options: None,
            usage: None,
            created_at: Utc::now().to_rfc3339(),
            source: None,
        });
        self.start_new_assistant = true;
        session.status = SessionStatus::Running;
        self.interrupted_before_send = self.interrupted.take();
        self.subagents
            .retain(|a| a.status == SubagentStatus::Running);
        if self.subagents.is_empty() {
            self.activity_panel_expanded = false;
            self.activity_panel_had_running = false;
            self.expanded_activity_ids.clear();
        }
        self.scroll_to_bottom = true;
        self.status_text.clear();

        let session_id = session.session_id.clone();
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        let repaint = self.repaint_ctx.clone();
        self.rt.spawn(async move {
            let res = client
                .send_message(&session_id, text, images)
                .await
                .map_err(|e| e.to_string());
            Self::send_action(&tx, &repaint, AppAction::MessageSent(res));
        });
    }

    /// Asks the agent to carry on after an interrupted turn. The composer draft is left alone.
    pub fn resume_interrupted(&mut self) {
        let idle = self
            .active_session
            .as_ref()
            .is_some_and(|s| s.status == SessionStatus::Idle);
        if self.interrupted.is_none() || !idle || self.opening_session {
            return;
        }
        self.send_text_and_images(RESUME_PROMPT.to_string(), None);
    }

    /// Schedules another attempt to reopen a chat lost to a daemon restart, if attempts are left.
    fn schedule_reopen_retry(&mut self) -> bool {
        let Some((summary, attempt)) = self.lost_reopen.take() else {
            return false;
        };
        if attempt >= MAX_REOPEN_ATTEMPTS {
            return false;
        }
        self.lost_reopen = Some((summary, attempt + 1));
        let req_id = self.open_req_id;
        let tx = self.action_tx.clone();
        let repaint = self.repaint_ctx.clone();
        self.rt.spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(1500 * u64::from(attempt))).await;
            Self::send_action(&tx, &repaint, AppAction::RetryReopen { req_id });
        });
        true
    }

    pub fn cancel_active_turn(&mut self) {
        let Some(ref session) = self.active_session else {
            return;
        };
        let session_id = session.session_id.clone();
        self.status_text = "Cancelling turn...".to_string();
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        let repaint = self.repaint_ctx.clone();
        self.rt.spawn(async move {
            let res = client
                .cancel_turn(&session_id)
                .await
                .map_err(|e| e.to_string());
            Self::send_action(&tx, &repaint, AppAction::TurnCancelled(res));
        });
    }

    pub fn cancel_delegation(&mut self, delegation_id: &str) {
        let Some(ref session) = self.active_session else {
            return;
        };
        let session_id = session.session_id.clone();
        let delegation_id = delegation_id.to_string();
        if self.delegation_cancel_pending.as_deref() == Some(delegation_id.as_str()) {
            return;
        }
        self.delegation_cancel_pending = Some(delegation_id.clone());
        self.delegation_cancel_error = None;
        self.status_text = "Cancelling delegation...".to_string();
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        let repaint = self.repaint_ctx.clone();
        self.rt.spawn(async move {
            let res = client
                .cancel_delegation(&session_id, &delegation_id)
                .await
                .map_err(|e| e.to_string());
            Self::send_action(
                &tx,
                &repaint,
                AppAction::DelegationCancelled {
                    session_id,
                    delegation_id,
                    result: res,
                },
            );
        });
    }

    /// Sends the user's decision for the oldest pending permission request.
    pub fn answer_approval(&mut self, decision: crate::approval::Decision) {
        let Some(ref session) = self.active_session else {
            return;
        };
        let session_id = session.session_id.clone();
        if self.approvals.submitting.is_some() {
            return;
        }
        let Some(request_id) = self.approvals.current().map(|p| p.request_id.clone()) else {
            return;
        };
        self.approvals.submitting = Some(request_id.clone());
        self.approvals.error = None;
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        let repaint = self.repaint_ctx.clone();
        self.rt.spawn(async move {
            let res = client
                .resolve_mcp_request(&session_id, &request_id, decision.wire())
                .await
                .map_err(|e| e.to_string());
            Self::send_action(
                &tx,
                &repaint,
                AppAction::ApprovalAnswered {
                    session_id,
                    request_id,
                    result: res,
                },
            );
        });
    }

    /// Sends `answer` for the oldest pending agent question.
    pub fn answer_question(&mut self, answer: String) {
        let Some(ref session) = self.active_session else {
            return;
        };
        let session_id = session.session_id.clone();
        let answer = answer.trim().to_string();
        if self.questions.submitting.is_some() || answer.is_empty() {
            return;
        }
        let Some(request_id) = self.questions.current().map(|p| p.request_id.clone()) else {
            return;
        };
        self.questions.submitting = Some(request_id.clone());
        self.questions.error = None;
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        let repaint = self.repaint_ctx.clone();
        self.rt.spawn(async move {
            let res = client
                .answer_user_question(&session_id, &request_id, &answer)
                .await
                .map_err(|e| e.to_string());
            Self::send_action(
                &tx,
                &repaint,
                AppAction::QuestionAnswered {
                    session_id,
                    request_id,
                    result: res,
                },
            );
        });
    }

    fn clear_delegations(&mut self) {
        self.delegations.clear();
        self.delegation_cancel_pending = None;
        self.delegation_cancel_error = None;
    }

    fn clear_sides(&mut self) {
        self.sides.clear();
        self.side_notice = None;
        self.side_cancel_pending.clear();
        self.side_discard_pending.clear();
        self.side_confirm_discard = None;
        self.side_errors.clear();
        self.queued_sending.clear();
    }

    fn apply_send_side_response(&mut self, res: SendSideResponse) {
        self.queued_messages = res
            .queue
            .into_iter()
            .map(QueuedMessage::from_item)
            .collect();
        if res.outcome == SendSideOutcome::Queued {
            let notice = match res.reason.as_deref().filter(|r| !r.trim().is_empty()) {
                Some(reason) => format!("Added to the queue: {reason}"),
                None => "Added to the queue.".to_string(),
            };
            self.side_notice = Some(notice.clone());
            self.status_text = notice;
        } else if let Some(side) = res.side {
            self.scroll_to_bottom = true;
            self.sides.apply_event(
                &StreamEventPayload::SideStarted { side },
                self.messages.len(),
            );
            self.status_text = "Parallel agent started".to_string();
        } else {
            self.scroll_to_bottom = true;
            self.interrupted = None;
            self.status_text = "Message sent".to_string();
        }
    }

    pub fn set_subagents(&mut self, subagents: Vec<SubagentInfo>) {
        let has_running = subagents
            .iter()
            .any(|a| a.status == SubagentStatus::Running);
        let had_running = self.activity_panel_had_running;
        if !has_running && had_running {
            self.activity_panel_expanded = false;
        }
        self.activity_panel_had_running = has_running;
        self.subagents = subagents;
    }

    pub fn clear_activity_state(&mut self) {
        self.subagents.clear();
        self.activity_panel_expanded = false;
        self.activity_panel_had_running = false;
        self.expanded_activity_ids.clear();
    }

    pub fn toggle_sidebar(&mut self) {
        self.show_sidebar = !self.show_sidebar;
        if self.show_sidebar {
            self.focus = Focus::Sidebar;
        } else {
            self.focus = Focus::Composer;
        }
    }

    pub fn open_selected_conversation(&mut self) {
        let conv = self
            .filtered_conversations()
            .get(self.selected_conv_idx)
            .cloned()
            .cloned();
        if let Some(conv) = conv {
            self.open_conversation(&conv);
        }
    }

    /// Quick replies are only valid while the agent is idle and no structured
    /// `user_question` is waiting for an answer.
    pub fn quick_replies_available(&self) -> bool {
        self.questions.current().is_none()
            && self.queued_messages.is_empty()
            && self
                .active_session
                .as_ref()
                .is_some_and(|s| s.status != SessionStatus::Running)
    }

    pub fn latest_question_options(&self) -> Option<&[QuestionOption]> {
        if !self.quick_replies_available() {
            return None;
        }
        self.messages
            .last()
            .filter(|m| m.role == MessageRole::Assistant)
            .and_then(|m| m.question_options.as_deref())
            .filter(|opts| !opts.is_empty())
    }

    pub fn yank_last_assistant_message(&mut self) {
        let Some(text) = self
            .messages
            .iter()
            .rev()
            .find(|m| m.role == MessageRole::Assistant && !m.text.trim().is_empty())
            .map(|m| m.text.clone())
        else {
            self.status_text = "No assistant message to copy".to_string();
            return;
        };
        let label = format!("last reply ({} chars)", text.len());
        self.copy_text(&text, &label);
    }

    pub fn yank_last_code_block(&mut self) {
        let found = self
            .messages
            .iter()
            .rev()
            .filter(|m| m.role == MessageRole::Assistant)
            .find_map(|m| extract_last_code_block(&m.text));
        let Some(code) = found else {
            self.status_text = "No code block found in assistant replies".to_string();
            return;
        };
        let label = format!("code block ({} chars)", code.len());
        self.copy_text(&code, &label);
    }

    pub fn paste_image_from_clipboard(&mut self) -> bool {
        let next_idx = self.pending_images.len() + 1;
        match read_clipboard(next_idx) {
            Ok(ClipboardContent::Image {
                attachment,
                bytes_len,
            }) => {
                self.attach_image(attachment, bytes_len);
                true
            }
            _ => false,
        }
    }

    /// Opens a native file picker for images and attaches the chosen files.
    pub fn pick_images_dialog(&mut self) {
        static DIALOG_OPEN: std::sync::atomic::AtomicBool =
            std::sync::atomic::AtomicBool::new(false);
        use std::sync::atomic::Ordering;
        if DIALOG_OPEN.swap(true, Ordering::SeqCst) {
            return;
        }
        let tx = self.action_tx.clone();
        let repaint = self.repaint_ctx.clone();
        self.rt.spawn(async move {
            let files = rfd::AsyncFileDialog::new()
                .set_title("Attach image")
                .add_filter(
                    "Images",
                    &[
                        "png", "jpg", "jpeg", "gif", "webp", "PNG", "JPG", "JPEG", "GIF", "WEBP",
                    ],
                )
                .pick_files()
                .await;
            DIALOG_OPEN.store(false, Ordering::SeqCst);
            if let Some(files) = files {
                let paths = files.iter().map(|f| f.path().to_path_buf()).collect();
                Self::send_action(&tx, &repaint, AppAction::ImagesPicked(paths));
            }
        });
    }

    pub fn try_attach_file_path(&mut self, path: &std::path::Path) {
        if let Some((att, len)) = try_load_image_from_text(&path.to_string_lossy()) {
            self.attach_image(att, len);
        }
    }

    pub fn attach_image(&mut self, attachment: ImageAttachment, bytes_len: usize) {
        if self.pending_images.len() >= 10 {
            self.status_text = "Max 10 images per message".to_string();
            return;
        }
        let kb = (bytes_len as f64 / 1024.0).max(0.1);
        self.status_text = format!("Attached {} ({:.1} KB)", attachment.name, kb);
        self.pending_images.push((attachment, bytes_len));
    }

    pub fn copy_text(&mut self, text: &str, label: &str) {
        match copy_to_clipboard(text) {
            Ok(()) => self.status_text = format!("Copied {label}"),
            Err(err) => self.status_text = format!("Copy failed: {err}"),
        }
    }

    fn active_project_name(&self) -> Option<String> {
        let cwd = self
            .active_session
            .as_ref()
            .map(|s| s.label_path())
            .unwrap_or(self.launch_cwd.as_str());
        if cwd.is_empty() {
            return None;
        }
        std::path::Path::new(cwd)
            .file_name()
            .and_then(|n| n.to_str())
            .filter(|n| !n.is_empty())
            .map(str::to_string)
    }

    pub fn open_link(&mut self, url: String) {
        let trimmed = url.trim().to_string();
        if trimmed.is_empty() {
            return;
        }
        let lower = trimmed.to_ascii_lowercase();
        if lower.starts_with("obsidian://")
            || lower.starts_with("http://")
            || lower.starts_with("https://")
        {
            match open_external_uri(&trimmed) {
                Ok(()) => self.status_text = format!("Opened {trimmed}"),
                Err(err) => self.status_text = format!("Failed to open link: {err}"),
            }
            return;
        }
        let base_cwd = self.active_session.as_ref().map(|s| s.cwd.as_str());
        if let Some(resolved_path) = resolve_markdown_file_link(&trimmed, base_cwd) {
            let client = self.client.clone();
            let tx = self.action_tx.clone();
            let repaint = self.repaint_ctx.clone();
            let project = self.active_project_name();
            self.status_text = "Opening in Obsidian...".to_string();
            self.rt.spawn(async move {
                let result = client
                    .open_in_obsidian(&resolved_path, project.as_deref())
                    .await
                    .map_err(|e| e.to_string());
                Self::send_action(
                    &tx,
                    &repaint,
                    AppAction::ObsidianOpened {
                        path: resolved_path,
                        result,
                    },
                );
            });
            return;
        }
        self.status_text = format!("Unsupported link blocked: {trimmed}");
    }

    pub fn copy_text_with_id(&mut self, id: &str, text: &str, label: &str) {
        match copy_to_clipboard(text) {
            Ok(()) => {
                self.status_text = format!("Copied {label}");
                self.last_copied = Some((id.to_string(), std::time::Instant::now()));
            }
            Err(err) => self.status_text = format!("Copy failed: {err}"),
        }
    }

    pub fn was_recently_copied(&self, id: &str) -> bool {
        self.last_copied
            .as_ref()
            .map(|(k, t)| k == id && t.elapsed() < std::time::Duration::from_millis(1800))
            .unwrap_or(false)
    }

    pub fn format_conversation_transcript(&self) -> String {
        let mut parts: Vec<String> = Vec::new();
        for msg in &self.messages {
            let text = msg.text.trim();
            if text.is_empty() {
                continue;
            }
            let heading = match msg.role {
                MessageRole::User => "## User",
                MessageRole::Assistant => "## Assistant",
            };
            parts.push(format!("{heading}\n\n{text}"));
        }
        parts.join("\n\n---\n\n")
    }

    /// True when the last assistant reply looks like a usage-limit / out-of-credits error.
    pub fn last_reply_hit_usage_limit(&self) -> bool {
        self.messages
            .iter()
            .rev()
            .find(|m| m.role == MessageRole::Assistant && !m.text.trim().is_empty())
            .map(|m| looks_like_usage_limit(&m.text))
            .unwrap_or(false)
    }

    /// Compact handoff context: last user request + last meaningful assistant reply.
    pub fn handoff_context(&self) -> String {
        // The daemon's handoff-note turn is not part of the conversation.
        let mut note_turn = false;
        let conversation: Vec<&ChatMessage> = self
            .messages
            .iter()
            .filter(|m| {
                if m.role == MessageRole::User {
                    note_turn = m.source.as_deref() == Some("handoff");
                }
                !note_turn
            })
            .collect();
        let last = |role: MessageRole, skip_limit: bool| {
            conversation
                .iter()
                .rev()
                .filter(|m| m.role == role)
                .map(|m| m.text.trim())
                .find(|t| !t.is_empty() && !(skip_limit && looks_like_usage_limit(t)))
                .unwrap_or("")
        };
        build_handoff_context(
            last(MessageRole::User, false),
            last(MessageRole::Assistant, true),
        )
    }

    /// Opens the handoff modal. `Summary` preselects the current agent; `Quick` preselects no
    /// agent and falls back to `Summary` when there is nothing to carry over.
    /// Does not start any session or touch the composer: cancelling leaves everything as-is.
    pub fn open_handoff_modal(&mut self, mode: HandoffContextMode) {
        let Some(session) = self.active_session.clone() else {
            return;
        };
        if self.pending_initial_message.is_some() || self.opening_session {
            self.status_text = "Starting session, please wait...".to_string();
            return;
        }
        if mode == HandoffContextMode::Summary && self.handoff_busy.is_some() {
            self.status_text = "Preparing handoff note…".to_string();
            return;
        }
        let context = self.handoff_context();
        let mut modal = HandoffModal {
            source: session.agent,
            session_id: session.session_id,
            cwd: session.cwd,
            // Never fall back to a summary note while one is already in flight.
            mode: if context.is_empty() && self.handoff_busy.is_none() {
                HandoffContextMode::Summary
            } else {
                mode
            },
            context,
            target: None,
            next_request: self.composer.trim().to_string(),
            focus_request: false,
            models: Vec::new(),
            models_loading: false,
            models_error: None,
            default_model: None,
            model_open: false,
            model_filter: String::new(),
            model_choice: None,
        };
        if mode == HandoffContextMode::Summary {
            self.handoff_choose(&mut modal, session.agent);
            modal.focus_request = false;
        }
        self.modal = Some(Modal::Handoff(Box::new(modal)));
    }

    /// Whether the modal's context mode can be used right now.
    pub fn handoff_mode_available(&self, handoff: &HandoffModal, mode: HandoffContextMode) -> bool {
        match mode {
            HandoffContextMode::Summary => self.handoff_busy.is_none(),
            HandoffContextMode::Quick => handoff.can_carry_over(),
        }
    }

    /// Model label of the handoff modal, matching what confirming would send.
    pub fn handoff_model_label(&self, handoff: &HandoffModal, target: AgentType) -> String {
        if !self.handoff_keeps_session_model(handoff) {
            return handoff.model_label(&self.launch_opts, target);
        }
        let Some(value) = self
            .active_session
            .as_ref()
            .and_then(|s| s.model.as_deref())
        else {
            return CURRENT_CHAT_MODEL_LABEL.to_string();
        };
        let name = handoff
            .models
            .iter()
            .find(|m| m.value == value)
            .map(|m| m.label.as_str())
            .or_else(|| {
                (self.launch_opts.model_for(target) == Some(value))
                    .then(|| self.launch_opts.model_label_for(target))
                    .flatten()
            })
            .unwrap_or(value);
        format!("{CURRENT_CHAT_MODEL_LABEL} ({name})")
    }

    /// A summary note to the current agent with no model picked sends no model, so the daemon
    /// keeps the one of this chat.
    pub fn handoff_keeps_session_model(&self, handoff: &HandoffModal) -> bool {
        handoff.mode == HandoffContextMode::Summary
            && !matches!(handoff.model_choice, Some(Some(_)))
            && self
                .active_session
                .as_ref()
                .is_some_and(|s| handoff.target == Some(s.agent))
    }

    /// Reopens the modal in quick carry-over after a failed summary note, with the same agent,
    /// model and next request. Only ever runs on an explicit user action.
    pub fn retry_handoff_quick(&mut self) {
        let active = self.active_session.as_ref().map(|s| s.session_id.as_str());
        let retry = self
            .handoff_retry
            .clone()
            .filter(|r| Some(r.session_id.as_str()) == active);
        self.open_handoff_modal(HandoffContextMode::Quick);
        let Some(retry) = retry else {
            return;
        };
        let Some(Modal::Handoff(mut modal)) = self.modal.clone() else {
            return;
        };
        self.handoff_choose(&mut modal, retry.target);
        modal.focus_request = false;
        modal.model_choice = retry.model_choice;
        modal.next_request = retry.next_request;
        self.modal = Some(Modal::Handoff(modal));
    }

    /// Asks the daemon to write the note and open a new session.
    fn confirm_note_handoff(&mut self, handoff: &HandoffModal) {
        let (Some(target), Some(session)) = (handoff.target, self.active_session.clone()) else {
            return;
        };
        if self.handoff_busy.is_some() {
            self.status_text = "Preparing handoff note…".to_string();
            return;
        }
        let keeps_session_model = self.handoff_keeps_session_model(handoff);
        self.remember_handoff_model(handoff, target);
        let model = match &handoff.model_choice {
            Some(Some(opt)) => Some(opt.value.clone()),
            _ if keeps_session_model => None,
            Some(None) => None,
            None => self.launch_opts.model_for(target).map(str::to_string),
        };
        let next_request = handoff.next_request.trim();
        let req = HandoffRequest {
            agent: Some(target),
            effort: model
                .as_ref()
                .and_then(|_| self.launch_opts.effort_for(target)),
            model,
            billing_mode: (target == AgentType::Native).then(|| self.native_billing_mode()),
            note: None,
            next_request: (!next_request.is_empty()).then(|| next_request.to_string()),
        };
        self.handoff_retry = Some(HandoffRetry {
            session_id: session.session_id.clone(),
            target,
            model_choice: handoff.model_choice.clone(),
            next_request: next_request.to_string(),
        });
        self.handoff_busy = Some(session.session_id.clone());
        self.handoff_target = Some(target);
        self.handoff_error = None;
        self.handoff_suggestion = None;
        self.status_text = "Preparing handoff note…".to_string();
        self.modal = None;
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        let repaint = self.repaint_ctx.clone();
        let session_id = session.session_id;
        self.rt.spawn(async move {
            let result = client
                .start_handoff(&session_id, &req)
                .await
                .map_err(|e| e.to_string());
            Self::send_action(
                &tx,
                &repaint,
                AppAction::HandoffStarted { session_id, result },
            );
        });
    }

    /// Remembers the model picked in the dialog as the default for this subscription.
    fn remember_handoff_model(&mut self, handoff: &HandoffModal, target: AgentType) {
        match &handoff.model_choice {
            Some(Some(opt)) => self.launch_opts.set_model_for(
                target,
                Some(opt.value.clone()),
                Some(opt.label.clone()),
                opt.efforts.clone(),
            ),
            Some(None) => self.launch_opts.set_model_for(target, None, None, None),
            None => {}
        }
    }

    /// Forgets any in-flight or pending handoff state when the user moves to another chat.
    fn reset_handoff_state(&mut self) {
        self.handoff_retry = None;
        self.handoff_busy = None;
        self.handoff_target = None;
        self.handoff_error = None;
        self.handoff_suggestion = None;
        self.handoff_continued = None;
    }

    /// Hides the handoff suggestion banner (or a stale failure message).
    pub fn dismiss_handoff_banner(&mut self) {
        self.handoff_suggestion = None;
        self.handoff_error = None;
        self.handoff_continued = None;
    }

    /// Switches the UI to the session the daemon created for a handoff. The daemon already sent
    /// the note as the first message, so nothing is sent from here.
    pub fn switch_to_handoff_session(
        &mut self,
        new_session_id: String,
        note_path: String,
        new_agent: Option<AgentType>,
        new_model: Option<String>,
    ) {
        let Some(old) = self.active_session.clone() else {
            return;
        };
        let agent = new_agent.or(self.handoff_target).unwrap_or(old.agent);
        // The draft went along as the next request: do not leave a second copy behind.
        if let Some(retry) = self.handoff_retry.take()
            && retry.session_id == old.session_id
            && !retry.next_request.is_empty()
            && self.composer.trim() == retry.next_request
        {
            self.composer.clear();
        }
        self.handoff_target = None;
        self.handoff_busy = None;
        self.handoff_suggestion = None;
        self.handoff_error = None;
        self.handoff_continued = None;
        self.close_clean_schedules_page();
        self.stash_active_queue();
        self.rewind.reset();
        self.open_req_id = self.open_req_id.wrapping_add(1);
        if let Some(handle) = self.stream_handle.take() {
            handle.abort();
        }
        self.interrupted = None;
        self.interrupted_before_send = None;
        self.lost_reopen = None;
        self.opening_session = false;
        self.pending_initial_message = None;
        self.queued_messages.clear();
        self.clear_activity_state();
        self.clear_delegations();
        self.clear_sides();
        self.approvals.clear();
        self.questions.clear();
        self.last_dispatched_queued = None;
        self.pending_interrupt_send = false;
        self.messages.clear();
        self.expanded_thinking.clear();
        self.expanded_tools.clear();
        self.start_new_assistant = true;
        self.scroll_to_bottom = true;
        self.close_transient_modals();
        self.active_session = Some(ActiveSession {
            session_id: new_session_id.clone(),
            agent,
            // The daemon starts the handoff session in the project, not in the old worktree.
            cwd: old.label_path().to_string(),
            project_cwd: None,
            conversation_id: None,
            title: "Handoff".to_string(),
            status: SessionStatus::Idle,
            model: new_model,
            chrome: false,
            effort: None,
            disable_skills: false,
            disabled_skill_ids: None,
            safe_mode: false,
            enabled_mcps: None,
            billing_mode: None,
            last_seq: 0,
            resume_user_seq: None,
        });
        self.connect_stream(new_session_id, 0);
        self.fetch_checkpoints();
        self.fetch_conversations();
        self.status_text = format!("Handoff note saved to {note_path}");
    }

    pub fn fetch_remote_access(&mut self) {
        self.fetch_remote_access_impl(false);
    }

    /// Background poll tick: keeps any displayed error so transient refreshes do not wipe it.
    pub fn poll_remote_access(&mut self) {
        self.fetch_remote_access_impl(true);
    }

    /// `keep_error` preserves an existing error (set by a failed mutation) when the refresh succeeds.
    fn fetch_remote_access_impl(&mut self, keep_error: bool) {
        if self.remote.toggling || self.remote.saving || self.remote.tunnel_busy {
            return;
        }
        let req_id = self.remote.req_id.wrapping_add(1);
        self.remote.req_id = req_id;
        self.remote.loading = true;
        self.remote.last_fetch = Some(std::time::Instant::now());
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        let repaint = self.repaint_ctx.clone();
        self.rt.spawn(async move {
            let result = client.get_remote_access().await.map_err(|e| e.to_string());
            Self::send_action(
                &tx,
                &repaint,
                AppAction::RemoteAccessLoaded {
                    req_id,
                    keep_error,
                    result,
                },
            );
        });
    }

    pub fn save_remote_address(&mut self) {
        if self.remote.toggling || self.remote.saving {
            return;
        }
        let Some(address) = self.remote.address_change() else {
            return;
        };
        self.remote.saving = true;
        self.remote.loading = false;
        self.remote.req_id = self.remote.req_id.wrapping_add(1);
        self.remote.error = None;
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        let repaint = self.repaint_ctx.clone();
        self.rt.spawn(async move {
            let res = client
                .set_remote_address(address.as_deref())
                .await
                .map_err(|f| crate::remote_access::error_message(f.code.as_deref(), &f.message));
            Self::send_action(&tx, &repaint, AppAction::RemoteAddressPosted(res));
        });
    }

    /// Follows up an accepted address change: wait out a restart, or just refresh.
    fn remote_address_posted(&mut self, result: Result<bool, String>) {
        if !self.remote.saving {
            return;
        }
        self.remote.saving = false;
        let restarting = match result {
            Ok(restarting) => restarting,
            Err(err) => {
                self.remote.error = Some(err);
                return;
            }
        };
        // Saved: the next status may replace the text with the daemon's normalized form.
        self.remote.address_synced = self.remote.address_input.clone();
        self.remote.selected_transport = None;
        self.remote.pending_cloudflare_activation = false;
        if !restarting {
            self.fetch_remote_access();
            return;
        }
        self.remote.toggling = true;
        self.remote.loading = false;
        self.remote.req_id = self.remote.req_id.wrapping_add(1);
        let previous = self.remote.status.as_ref().map(|s| s.address.clone());
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        let repaint = self.repaint_ctx.clone();
        self.rt.spawn(async move {
            let res = crate::remote_access::wait_for_restart(client, None, move |st| {
                Some(&st.address) != previous.as_ref()
            })
            .await;
            Self::send_action(&tx, &repaint, AppAction::RemoteAccessToggled(res));
        });
    }

    pub fn select_remote_transport(&mut self, transport: &str) {
        if self.remote.toggling || self.remote.saving || self.remote.tunnel_busy {
            return;
        }
        let Some(st) = self.remote.status.as_ref() else {
            return;
        };
        match crate::remote_access::select_transport_action(transport, st) {
            crate::remote_access::TransportAction::SelectLocal => {
                self.remote.selected_transport = Some(transport.to_string());
                self.remote.error = None;
                let downloading = transport == "cloudflare"
                    && st.tunnel.as_ref().is_some_and(|t| t.state == "downloading");
                self.remote.pending_cloudflare_activation = downloading;
            }
            crate::remote_access::TransportAction::SendTransport(target) => {
                self.remote.pending_cloudflare_activation = false;
                self.set_remote_transport(target);
            }
        }
    }

    fn set_remote_transport(&mut self, transport: &str) {
        if self.remote.toggling || self.remote.saving {
            return;
        }
        self.remote.saving = true;
        self.remote.loading = false;
        self.remote.req_id = self.remote.req_id.wrapping_add(1);
        self.remote.error = None;
        let transport_owned = transport.to_string();
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        let repaint = self.repaint_ctx.clone();
        self.rt.spawn(async move {
            let res = client
                .set_remote_transport(&transport_owned)
                .await
                .map_err(|f| crate::remote_access::error_message(f.code.as_deref(), &f.message));
            Self::send_action(
                &tx,
                &repaint,
                AppAction::RemoteTransportPosted {
                    transport: transport_owned,
                    result: res,
                },
            );
        });
    }

    fn remote_transport_posted(&mut self, transport: String, result: Result<bool, String>) {
        if !self.remote.saving {
            return;
        }
        self.remote.saving = false;
        let restarting = match result {
            Ok(restarting) => restarting,
            Err(err) => {
                self.remote.selected_transport = None;
                self.remote.pending_cloudflare_activation = false;
                self.remote.error = Some(err);
                return;
            }
        };
        self.remote.selected_transport = None;
        self.remote.pending_cloudflare_activation = false;
        if !restarting {
            self.fetch_remote_access();
            return;
        }
        self.remote.toggling = true;
        self.remote.loading = false;
        self.remote.req_id = self.remote.req_id.wrapping_add(1);
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        let repaint = self.repaint_ctx.clone();
        self.rt.spawn(async move {
            let res = crate::remote_access::wait_for_restart(client, None, move |st| {
                st.active_transport() == Some(transport.as_str())
            })
            .await;
            Self::send_action(&tx, &repaint, AppAction::RemoteAccessToggled(res));
        });
    }

    pub fn post_tunnel_action(&mut self, action: &str) {
        if self.remote.toggling || self.remote.saving || self.remote.tunnel_busy {
            return;
        }
        self.remote.tunnel_busy = true;
        self.remote.loading = false;
        self.remote.req_id = self.remote.req_id.wrapping_add(1);
        self.remote.error = None;
        if action == "install" {
            self.remote.selected_transport = Some("cloudflare".to_string());
            self.remote.pending_cloudflare_activation = true;
        } else if action == "cancel" {
            self.remote.pending_cloudflare_activation = false;
        }
        let action_owned = action.to_string();
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        let repaint = self.repaint_ctx.clone();
        self.rt.spawn(async move {
            let res = client
                .post_tunnel_action(&action_owned)
                .await
                .map_err(|f| crate::remote_access::error_message(f.code.as_deref(), &f.message));
            Self::send_action(
                &tx,
                &repaint,
                AppAction::RemoteTunnelActionDone {
                    action: action_owned,
                    result: res,
                },
            );
        });
    }

    fn remote_tunnel_action_done(
        &mut self,
        action: String,
        result: Result<crate::remote_access::TunnelStatus, String>,
    ) {
        self.remote.tunnel_busy = false;
        match result {
            Ok(tunnel) => {
                if self.remote.apply_tunnel_status(&action, tunnel) {
                    self.set_remote_transport("cloudflare");
                } else {
                    self.fetch_remote_access();
                }
            }
            Err(err) => {
                if action == "install" {
                    self.remote.pending_cloudflare_activation = false;
                }
                self.remote.error = Some(err);
                self.fetch_remote_access_impl(true);
            }
        }
    }

    pub fn toggle_remote_access(&mut self, enabled: bool) {
        if self.remote.toggling || self.remote.saving {
            return;
        }
        self.remote.toggling = true;
        self.remote.loading = false;
        self.remote.req_id = self.remote.req_id.wrapping_add(1);
        self.remote.error = None;
        let client = self.client.clone();
        let autostart = self.autostart.clone();
        let tx = self.action_tx.clone();
        let repaint = self.repaint_ctx.clone();
        self.rt.spawn(async move {
            let res = crate::remote_access::toggle_flow(client, enabled, autostart).await;
            Self::send_action(&tx, &repaint, AppAction::RemoteAccessToggled(res));
        });
    }

    pub fn fetch_handoff_config(&mut self) {
        self.fetch_handoff_config_impl(true);
    }

    fn fetch_handoff_config_impl(&mut self, clear_error: bool) {
        if self.handoff_config_loading || self.handoff_config_saving {
            return;
        }
        self.handoff_config_loading = true;
        if clear_error {
            self.handoff_config_error = None;
        }
        let req_id = self.handoff_config_req_id.wrapping_add(1);
        self.handoff_config_req_id = req_id;
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        let repaint = self.repaint_ctx.clone();
        self.rt.spawn(async move {
            let res = client.get_handoff_config().await.map_err(|e| e.to_string());
            Self::send_action(&tx, &repaint, AppAction::HandoffConfigLoaded(req_id, res));
        });
    }

    pub fn save_handoff_config(&mut self, req: UpdateHandoffConfigRequest) {
        self.handoff_config_error = None;
        self.handoff_config_loading = false;
        self.handoff_config_saving = true;
        let req_id = self.handoff_config_req_id.wrapping_add(1);
        self.handoff_config_req_id = req_id;
        if let Some(ref mut cfg) = self.handoff_config {
            if self.handoff_config_prev.is_none() {
                self.handoff_config_prev = Some(cfg.clone());
            }
            if let Some(mode) = req.mode {
                cfg.mode = mode;
            }
            if let Some(pct) = req.threshold_pct {
                cfg.threshold_pct = pct as f64;
                self.handoff_threshold_text = pct.to_string();
            }
        }
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        let repaint = self.repaint_ctx.clone();
        self.rt.spawn(async move {
            let res = client
                .update_handoff_config(&req)
                .await
                .map_err(|e| e.to_string());
            Self::send_action(&tx, &repaint, AppAction::HandoffConfigSaved(req_id, res));
        });
    }

    fn apply_handoff_config(&mut self, cfg: HandoffConfigInfo) {
        self.handoff_threshold_text =
            (cfg.threshold_pct
                .round()
                .clamp(HANDOFF_MIN_PCT as f64, HANDOFF_MAX_PCT as f64) as u32)
                .to_string();
        self.handoff_config = Some(cfg);
    }

    /// Picks the handoff target and starts loading its model list asynchronously.
    pub fn handoff_choose(&mut self, handoff: &mut HandoffModal, target: AgentType) {
        handoff.choose(target);
        handoff.models_loading = true;
        let billing_mode = (target == AgentType::Native).then(|| self.native_billing_mode());
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        let repaint = self.repaint_ctx.clone();
        self.rt.spawn(async move {
            let res = client
                .get_models(target, billing_mode)
                .await
                .map_err(|e| e.to_string());
            Self::send_action(
                &tx,
                &repaint,
                AppAction::HandoffModelsLoaded { agent: target, res },
            );
        });
    }

    /// Confirms the handoff modal in the selected context mode.
    pub fn confirm_handoff(&mut self, handoff: &HandoffModal) {
        match handoff.mode {
            HandoffContextMode::Summary => self.confirm_note_handoff(handoff),
            HandoffContextMode::Quick => self.confirm_quick_handoff(handoff),
        }
    }

    /// Opens a new session with the chosen agent in the same folder and sends it the summary
    /// plus the (optional) next request.
    fn confirm_quick_handoff(&mut self, handoff: &HandoffModal) {
        let Some(target) = handoff.target else {
            return;
        };
        if !handoff.can_carry_over() {
            return;
        }
        if self.pending_initial_message.is_some() || self.opening_session {
            self.status_text = "Starting session, please wait...".to_string();
            return;
        }
        self.remember_handoff_model(handoff, target);
        let raw_images: Vec<(ImageAttachment, usize)> = std::mem::take(&mut self.pending_images);
        self.composer.clear();
        let prompt = handoff.prompt();
        self.home_agent = target;
        self.pending_initial_message = Some((prompt, raw_images));
        self.open_new_session(
            target,
            handoff.cwd.clone(),
            None,
            Some(handoff.session_id.clone()),
        );
        self.status_text = format!(
            "Continuing chat with {} (handoff from {})...",
            target.label(),
            handoff.source.label()
        );
        self.modal = None;
    }

    pub fn copy_full_conversation(&mut self) {
        let transcript = self.format_conversation_transcript();
        if transcript.is_empty() {
            self.status_text = "No messages to copy".to_string();
            return;
        }
        let count = self
            .messages
            .iter()
            .filter(|m| !m.text.trim().is_empty())
            .count();
        let label = format!("conversation ({count} messages)");
        self.copy_text_with_id("__full_conversation__", &transcript, &label);
    }

    fn connect_stream(&mut self, session_id: String, since_seq: u64) {
        if let Some(handle) = self.stream_handle.take() {
            handle.abort();
        }
        self.stream_reconnecting = false;
        self.browser.reset(&session_id);
        self.stream_handle = Some(self.client.spawn_stream(
            &self.rt,
            session_id,
            since_seq,
            self.stream_tx.clone(),
            self.repaint_ctx.clone(),
        ));
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn switch_to_session_by_id(
        &mut self,
        session_id: String,
        agent: AgentType,
        cwd: String,
        title: String,
        model: Option<String>,
        effort: Option<EffortLevel>,
        billing_mode: Option<NativeBillingMode>,
    ) {
        if self.leave_schedules_page(ScheduleLeave::Session {
            session_id: session_id.clone(),
            agent,
            cwd: cwd.clone(),
            title: title.clone(),
            model: model.clone(),
            effort,
            billing_mode,
        }) {
            return;
        }
        self.stash_active_queue();
        self.rewind.reset();
        self.open_req_id = self.open_req_id.wrapping_add(1);
        if let Some(handle) = self.stream_handle.take() {
            handle.abort();
        }
        self.interrupted = None;
        self.interrupted_before_send = None;
        self.lost_reopen = None;
        self.opening_session = false;
        self.pending_initial_message = None;
        self.queued_messages.clear();
        self.clear_activity_state();
        self.clear_delegations();
        self.clear_sides();
        self.approvals.clear();
        self.questions.clear();
        self.last_dispatched_queued = None;
        self.pending_interrupt_send = false;
        self.messages.clear();
        self.expanded_thinking.clear();
        self.expanded_tools.clear();
        self.start_new_assistant = true;
        self.scroll_to_bottom = true;
        self.modal = None;
        let project_cwd = self
            .conversations
            .iter()
            .find(|c| c.cwd == cwd)
            .and_then(|c| c.project_cwd.clone());
        self.active_session = Some(ActiveSession {
            session_id: session_id.clone(),
            agent,
            cwd,
            project_cwd,
            conversation_id: None,
            title,
            status: SessionStatus::Idle,
            model,
            chrome: false,
            effort,
            disable_skills: false,
            disabled_skill_ids: None,
            safe_mode: false,
            enabled_mcps: None,
            billing_mode,
            last_seq: 0,
            resume_user_seq: None,
        });
        self.connect_stream(session_id, 0);
        self.fetch_conversations();
    }

    pub fn handle_action(&mut self, action: AppAction) {
        match action {
            AppAction::Schedule(a) => self.handle_schedule_action(a),
            AppAction::Dictation(e) => self.handle_dictation_event(e),
            AppAction::HealthLoaded(Ok(h)) => {
                self.daemon_online = h.ok;
                let ver = h.version.clone();
                self.daemon_version = Some(h.version);
                self.projects_root = Some(h.projects_root);
                self.general_dir = h.general_dir.filter(|d| !d.trim().is_empty());
                self.status_text = format!("Connected to {}", self.client.base_url());
                if self.right_sidebar.testing_connection {
                    self.right_sidebar.testing_connection = false;
                    self.right_sidebar.connection_status =
                        Some((true, format!("Connected (v{ver})")));
                }
            }
            AppAction::HealthLoaded(Err(err)) => {
                self.daemon_online = false;
                self.status_text = format!("Daemon unreachable: {err}");
                if self.right_sidebar.testing_connection {
                    self.right_sidebar.testing_connection = false;
                    self.right_sidebar.connection_status = Some((false, err));
                }
            }
            AppAction::ProjectsLoaded(Ok(projects)) => {
                self.projects = projects;
            }
            AppAction::ProjectsLoaded(Err(err)) => {
                self.status_text = format!("Projects error: {err}");
            }
            AppAction::ConversationsLoaded(Ok(convs)) => {
                self.conversations = convs;
                let max_idx = self.filtered_conversations().len().saturating_sub(1);
                if self.selected_conv_idx > max_idx {
                    self.selected_conv_idx = max_idx;
                }
            }
            AppAction::ConversationsLoaded(Err(err)) => {
                self.status_text = format!("Conversations error: {err}");
            }
            AppAction::QuotaLoaded(Ok(q)) => {
                self.quota = Some(q);
            }
            AppAction::QuotaLoaded(Err(_)) => {}
            AppAction::SystemLoaded(Ok(mut sys)) => {
                if self.right_sidebar.saving {
                    self.right_sidebar.saving = false;
                    self.right_sidebar.show_tariff = false;
                    self.right_sidebar.error = None;
                }
                if !self.right_sidebar.show_tariff {
                    self.right_sidebar.price_input = format!("{}", sys.energy.price_per_kwh);
                    self.right_sidebar.overhead_input = format!("{}", sys.power.overhead_watts);
                }
                if self.right_sidebar.keep_awake_saving {
                    sys.keep_awake = self.system.as_ref().and_then(|cur| cur.keep_awake.clone());
                }
                self.system = Some(sys);
            }
            AppAction::SystemLoaded(Err(err)) => {
                if self.right_sidebar.saving {
                    self.right_sidebar.saving = false;
                    self.right_sidebar.error = Some(err);
                }
            }
            AppAction::KeepAwakeUpdated(Ok(sys)) => {
                self.right_sidebar.keep_awake_saving = false;
                self.right_sidebar.keep_awake_error = None;
                if !self.right_sidebar.show_tariff {
                    self.right_sidebar.price_input = format!("{}", sys.energy.price_per_kwh);
                    self.right_sidebar.overhead_input = format!("{}", sys.power.overhead_watts);
                }
                self.system = Some(sys);
            }
            AppAction::KeepAwakeUpdated(Err(err)) => {
                self.right_sidebar.keep_awake_saving = false;
                self.right_sidebar.keep_awake_error = Some(err);
            }
            AppAction::ExtensionsLoaded { agent, result } => {
                self.set_extensions_loading(agent, false);
                match result {
                    Ok(ext) => {
                        self.set_extensions_error(agent, None);
                        match agent {
                            AgentType::Agy => self.agy_extensions = Some(ext),
                            AgentType::Claude => self.claude_extensions = Some(ext),
                            AgentType::Opencode => self.opencode_extensions = Some(ext),
                            AgentType::Codex => self.codex_extensions = Some(ext),
                            AgentType::Copilot => self.copilot_extensions = Some(ext),
                            AgentType::Kimi => self.kimi_extensions = Some(ext),
                            AgentType::Grok => self.grok_extensions = Some(ext),
                            AgentType::Mistral => self.mistral_extensions = Some(ext),
                            AgentType::Native => self.native_extensions = Some(ext),
                        }
                    }
                    Err(err) => {
                        self.set_extensions_error(agent, Some(err.clone()));
                    }
                }
            }
            AppAction::ExtCatalogLoaded { agent, result } => {
                if agent == self.ext_settings.agent {
                    self.ext_settings.loading = false;
                }
                match result {
                    Ok(cat) => {
                        self.ext_settings.catalog.insert(agent, cat);
                    }
                    Err(e) if agent == self.ext_settings.agent => {
                        self.ext_settings.error = Some(e);
                    }
                    Err(_) => {}
                }
            }
            AppAction::ExtToggled { agent, result } => {
                self.ext_settings.toggling = None;
                match result {
                    Ok(()) => {
                        self.invalidate_extensions();
                        self.fetch_ext_catalog(agent);
                    }
                    Err(e) if agent == self.ext_settings.agent => self.ext_settings.error = Some(e),
                    Err(_) => {}
                }
            }
            AppAction::ExtMcpLoaded(result) => match result {
                Ok(cfg) => {
                    self.ext_settings.mcp = Some(cfg);
                    self.ext_settings.mcp_error = None;
                }
                Err(e) => self.ext_settings.mcp_error = Some(e),
            },
            AppAction::ExtMcpSaved(result) => {
                self.ext_settings.saving = false;
                let was_draft = std::mem::take(&mut self.ext_settings.saving_draft);
                match result {
                    Ok(cfg) => {
                        self.ext_settings.mcp = Some(cfg);
                        if was_draft {
                            self.ext_settings.draft = None;
                        }
                        self.invalidate_extensions();
                        self.refresh_ext_engine_tab();
                        self.fetch_ext_shared();
                    }
                    Err(e) => {
                        if let (true, Some(d)) = (was_draft, self.ext_settings.draft.as_mut()) {
                            d.error = Some(e);
                        } else {
                            self.ext_settings.mcp_error = Some(e);
                        }
                    }
                }
            }
            AppAction::Browse(action) => self.handle_browse(action),
            AppAction::ExtSharedLoaded { seq, result } => {
                if seq != self.ext_settings.shared_seq {
                    return;
                }
                match result {
                    Ok(Some(resp)) => self.ext_settings.apply_shared(resp),
                    Ok(None) => {
                        self.ext_settings.shared = None;
                        self.ext_settings.shared_unsupported = true;
                    }
                    Err(e) => self.ext_settings.shared_error = Some(e),
                }
            }
            AppAction::ExtSharedToggled(result) => {
                self.ext_settings.toggling = None;
                match result {
                    Ok(resp) => {
                        self.ext_settings.apply_shared(resp);
                        self.invalidate_extensions();
                        self.refresh_ext_engine_tab();
                    }
                    Err(e) => {
                        // Re-read the real state, then show why the toggle failed.
                        self.fetch_ext_shared();
                        self.ext_settings.shared_error = Some(e);
                    }
                }
            }
            AppAction::ExtSkillSaved(result) => {
                self.ext_settings.skill_saving = false;
                match result {
                    Ok(resp) => {
                        self.ext_settings.skill = None;
                        self.ext_settings.apply_shared(resp);
                        self.invalidate_extensions();
                        self.refresh_ext_engine_tab();
                    }
                    Err(e) => match self.ext_settings.skill.as_mut() {
                        Some(d) => d.error = Some(e),
                        None => self.ext_settings.shared_error = Some(e),
                    },
                }
            }
            AppAction::HistoryLoaded { req_id, result } => {
                if req_id != self.open_req_id {
                    return;
                }
                match result {
                    Ok(msgs) => {
                        let replace = std::mem::take(&mut self.replace_history);
                        if self.messages.is_empty() || (replace && !msgs.is_empty()) {
                            self.messages = msgs;
                            self.start_new_assistant = true;
                            self.scroll_to_bottom = true;
                            self.force_bottom_frames = 4;
                        } else if !msgs.is_empty() {
                            let mut combined = msgs;
                            for live in self.messages.drain(..) {
                                let dup = combined
                                    .last()
                                    .map(|m| m.role == live.role && m.text == live.text)
                                    .unwrap_or(false);
                                if !dup {
                                    combined.push(live);
                                }
                            }
                            self.messages = combined;
                            self.scroll_to_bottom = true;
                            self.force_bottom_frames = 4;
                        }
                        // Checkpoints may have loaded first: map them onto the new transcript.
                        self.rewind.remap(&self.messages);
                        self.sides.reanchor(&self.messages);
                    }
                    Err(err) => self.status_text = format!("History error: {err}"),
                }
            }
            AppAction::SessionCreated {
                req_id,
                title,
                result,
            } => {
                if req_id != self.open_req_id {
                    return;
                }
                self.opening_session = false;
                match result {
                    Ok(resp) => {
                        let since_seq = resp.resume_from_seq.unwrap_or(0);
                        let session_id = resp.session_id.clone();
                        let worktree_branch = resp.worktree_branch.clone();
                        let effort = self.wanted_effort(&session_id).unwrap_or(resp.effort);
                        self.set_effort_pending(&session_id, resp.effort_pending);
                        self.active_session = Some(ActiveSession {
                            session_id: resp.session_id,
                            agent: resp.agent,
                            cwd: resp.cwd,
                            project_cwd: resp.project_cwd,
                            conversation_id: resp.conversation_id,
                            title,
                            status: resp.status,
                            model: resp.model,
                            chrome: resp.chrome.unwrap_or(false),
                            effort,
                            disable_skills: resp.disable_skills.unwrap_or(false),
                            disabled_skill_ids: resp.disabled_skill_ids,
                            safe_mode: resp.safe_mode.unwrap_or(false),
                            enabled_mcps: resp.enabled_mcps,
                            billing_mode: resp.billing_mode,
                            last_seq: since_seq,
                            resume_user_seq: (resp.status == SessionStatus::Running)
                                .then_some(since_seq + 1),
                        });
                        if let Some(s) = &self.active_session {
                            // Keep the terminal opened on the home screen for this folder.
                            self.terminal
                                .adopt(&crate::terminal::folder_terminal_key(&s.cwd), &session_id);
                        }
                        self.queued_messages = resp
                            .queued_messages
                            .unwrap_or_default()
                            .into_iter()
                            .map(QueuedMessage::from_item)
                            .collect();
                        self.clear_activity_state();
                        self.set_subagents(resp.subagents.unwrap_or_default());
                        self.clear_sides();
                        self.sides =
                            crate::side_agent::SideState::init(&resp.side_agents, &self.messages);
                        self.interrupted = resp.interrupted;
                        self.interrupted_before_send = None;
                        self.lost_reopen = None;
                        self.rewind.reset();
                        self.rewind.worktree_branch = worktree_branch;
                        self.connect_stream(session_id.clone(), since_seq);
                        self.fetch_checkpoints();
                        self.status_text = "Ready".to_string();
                        if let Some((text, raw_images)) = self.pending_initial_message.take() {
                            let images: Vec<ImageAttachment> =
                                raw_images.into_iter().map(|(img, _)| img).collect();
                            let images_opt = if images.is_empty() {
                                None
                            } else {
                                Some(images)
                            };
                            self.send_text_and_images(text, images_opt);
                        } else if self.messages.is_empty() {
                            self.focus = Focus::Composer;
                            self.focus_composer = true;
                        }
                    }
                    Err(err) => {
                        if self.schedule_reopen_retry() {
                            self.status_text = format!("Reconnecting to daemon... ({err})");
                            return;
                        }
                        if let Some((text, raw_images)) = self.pending_initial_message.take() {
                            if self.composer.is_empty() {
                                self.composer = text;
                            }
                            if self.pending_images.is_empty() {
                                self.pending_images = raw_images;
                            }
                        }
                        self.status_text = format!("Failed to open session: {err}");
                    }
                }
            }
            AppAction::HandoffStarted { session_id, result } => {
                if let Err(err) = result
                    && self.handoff_busy.as_deref() == Some(session_id.as_str())
                {
                    self.handoff_busy = None;
                    self.handoff_target = None;
                    self.handoff_error = Some((session_id.clone(), err.clone()));
                    self.status_text = format!("Handoff failed: {err}");
                }
            }
            AppAction::ConnectionTested(req_id, r) => {
                let (ok, text) = match r {
                    Ok(v) => (true, format!("✓ OK (daemon v{v})")),
                    Err(e) => (false, format!("✗ {e}")),
                };
                self.connection.finish(req_id, ok, text);
            }
            AppAction::ConnectionApplied(req_id, r) => {
                if req_id != self.connection.req_id {
                    return;
                }
                match r {
                    Ok((cfg, settings)) => self.swap_client(&cfg, settings),
                    Err(e) => self.connection.finish(req_id, false, format!("✗ {e}")),
                }
            }
            AppAction::RemoteAccessLoaded {
                req_id,
                keep_error,
                result,
            } => {
                if req_id != self.remote.req_id
                    || self.remote.toggling
                    || self.remote.saving
                    || self.remote.tunnel_busy
                {
                    return;
                }
                self.remote.loading = false;
                match result {
                    Ok(st) => {
                        let activate = self.remote.set_status(st);
                        if !keep_error {
                            self.remote.error = None;
                        }
                        if activate {
                            self.set_remote_transport("cloudflare");
                        }
                    }
                    Err(err) => {
                        if !keep_error || self.remote.error.is_none() {
                            self.remote.error = Some(err);
                        }
                    }
                }
            }
            AppAction::RemoteAccessToggled(result) => {
                self.remote.toggling = false;
                match result {
                    Ok(st) => {
                        self.remote.set_status(st);
                        self.remote.error = None;
                        self.fetch_health();
                    }
                    Err(err) => {
                        self.remote.error = Some(err);
                        self.fetch_remote_access_impl(true);
                    }
                }
            }
            AppAction::RemoteAddressPosted(result) => self.remote_address_posted(result),
            AppAction::RemoteTransportPosted { transport, result } => {
                self.remote_transport_posted(transport, result);
            }
            AppAction::RemoteTunnelActionDone { action, result } => {
                self.remote_tunnel_action_done(action, result);
            }
            AppAction::HandoffConfigLoaded(req_id, result) => {
                if req_id == self.handoff_config_req_id {
                    self.handoff_config_loading = false;
                    self.handoff_config_saving = false;
                    self.handoff_config_prev = None;
                    match result {
                        Ok(cfg) => self.apply_handoff_config(cfg),
                        Err(err) => self.handoff_config_error = Some(err),
                    }
                }
            }
            AppAction::HandoffConfigSaved(req_id, result) => {
                if req_id == self.handoff_config_req_id {
                    self.handoff_config_saving = false;
                    match result {
                        Ok(cfg) => {
                            self.handoff_config_prev = None;
                            self.apply_handoff_config(cfg);
                        }
                        Err(err) => {
                            if let Some(prev) = self.handoff_config_prev.take() {
                                self.apply_handoff_config(prev);
                            }
                            self.handoff_config_error = Some(err);
                            self.fetch_handoff_config_impl(false);
                        }
                    }
                }
            }
            AppAction::RetryReopen { req_id } => {
                if req_id == self.open_req_id
                    && !self.opening_session
                    && let Some((summary, attempt)) = self.lost_reopen.take()
                {
                    // open_conversation resets the chat state, so the retry bookkeeping is put back.
                    self.open_conversation_impl(&summary, true);
                    self.lost_reopen = Some((summary, attempt));
                }
            }
            AppAction::MessageSent(Ok(())) => {
                self.interrupted_before_send = None;
                self.last_dispatched_queued = None;
                self.status_text.clear();
            }
            AppAction::MessageSent(Err(err)) => {
                if let Some(ref mut s) = self.active_session {
                    s.status = SessionStatus::Idle;
                }
                let is_stale_session =
                    err.contains("404") || err.to_lowercase().contains("session not found");
                if is_stale_session {
                    self.interrupted_before_send = None;
                    self.last_dispatched_queued = None;
                    // Daemon restarted while chat was open: pop optimistic bubble and auto-reopen
                    let retry_msg = if self
                        .messages
                        .last()
                        .map(|m| m.role == MessageRole::User && m.id.starts_with("local-user-"))
                        .unwrap_or(false)
                    {
                        self.messages.pop()
                    } else {
                        None
                    };
                    if let Some(s) = self.active_session.clone()
                        && let Some(cid) = s.conversation_id
                    {
                        let summary = ConversationSummary {
                            id: cid,
                            agent: s.agent,
                            title: s.title,
                            cwd: s.cwd,
                            project_cwd: s.project_cwd,
                            updated_at: String::new(),
                            running: false,
                            running_subagents: 0,
                            background_tasks: 0,
                            automated: false,
                        };
                        // Automatic reconnection: the Schedules page stays as it is.
                        self.open_conversation_impl(&summary, false);
                        if let Some(m) = retry_msg {
                            let raw_imgs = m
                                .images
                                .unwrap_or_default()
                                .into_iter()
                                .map(|img| {
                                    let len = img.data_base64.len() * 3 / 4;
                                    (img, len)
                                })
                                .collect();
                            self.pending_initial_message = Some((m.text, raw_imgs));
                        }
                        self.status_text =
                            "Daemon restarted — reconnecting session and resending...".to_string();
                        return;
                    }
                }
                if let Some(failed) = self.last_dispatched_queued.take() {
                    if self
                        .messages
                        .last()
                        .map(|m| m.role == MessageRole::User && m.id.starts_with("local-user-"))
                        .unwrap_or(false)
                    {
                        self.messages.pop();
                    }
                    self.queued_messages.insert(0, failed);
                }
                // No new turn started, so the chat is still cut off.
                if let Some(notice) = self.interrupted_before_send.take() {
                    self.interrupted = Some(notice);
                }
                self.status_text = format!("Send failed: {err}");
            }
            AppAction::SessionUpdated(session_id, result) => {
                let wanted = self.wanted_effort(&session_id);
                let Some(s) = self
                    .active_session
                    .as_mut()
                    .filter(|s| s.session_id == session_id)
                else {
                    return;
                };
                match result {
                    Ok(settings) => {
                        s.model = settings.model;
                        s.chrome = settings.chrome;
                        s.effort = wanted.unwrap_or(settings.effort);
                        s.disable_skills = settings.disable_skills;
                        s.disabled_skill_ids = settings.disabled_skill_ids;
                        s.safe_mode = settings.safe_mode;
                        s.enabled_mcps = settings.enabled_mcps;
                        if wanted.is_none() {
                            self.set_effort_pending(&session_id, settings.effort_pending);
                        }
                        self.status_text = "Session updated".to_string();
                    }
                    Err(err) => self.status_text = format!("Update failed: {err}"),
                }
            }
            AppAction::EffortUpdated { session_id, result } => {
                self.handle_effort_updated(session_id, result);
            }
            AppAction::TurnCancelled(Ok(cancelled)) => {
                if let Some(ref mut s) = self.active_session {
                    s.status = SessionStatus::Idle;
                }
                if self.pending_interrupt_send {
                    self.pending_interrupt_send = false;
                    if !self.dispatch_next_queued() {
                        self.status_text = "Turn cancelled".to_string();
                    }
                } else {
                    self.status_text = if cancelled {
                        "Turn cancelled".to_string()
                    } else {
                        "No active turn".to_string()
                    };
                }
            }
            AppAction::ImagesPicked(paths) => {
                for path in paths {
                    self.try_attach_file_path(&path);
                }
            }
            AppAction::TurnCancelled(Err(err)) => {
                self.pending_interrupt_send = false;
                self.status_text = format!("Cancel failed: {err}");
            }
            AppAction::BrowserLoaded { ticket, result } => {
                self.browser.finish_get(ticket, result);
            }
            AppAction::BrowserSet { ticket, result } => {
                if self.browser.finish_put(ticket, result)
                    && let Some(id) = self.active_session.as_ref().map(|s| s.session_id.clone())
                {
                    self.fetch_session_browser(id);
                }
            }
            AppAction::ApprovalAnswered {
                session_id,
                request_id,
                result,
            } => {
                // A late response for a session the user already left must not touch the new chat.
                if !self.is_active_session(&session_id) {
                    return;
                }
                match result {
                    // Close right away; the later `mcp_request_resolved` still yields the summary.
                    Ok(true) => self.approvals.mark_answered(&request_id),
                    Ok(false) => {
                        if let Some(line) = self.approvals.close_unknown(&request_id) {
                            self.rewind.notices.push(crate::rewind::RewindNotice {
                                session_id,
                                pos: self.messages.len(),
                                text: line,
                            });
                        }
                    }
                    Err(err) => {
                        if self.approvals.submitting.as_deref() == Some(request_id.as_str()) {
                            self.approvals.submitting = None;
                        }
                        self.approvals.error = Some((request_id, err));
                    }
                }
            }
            AppAction::QuestionAnswered {
                session_id,
                request_id,
                result,
            } => {
                if !self.is_active_session(&session_id) {
                    return;
                }
                match result {
                    // Answered here, or already resolved elsewhere (404): either way close the card.
                    Ok(_) => self.questions.close(&request_id),
                    Err(err) => {
                        if self.questions.submitting.as_deref() == Some(request_id.as_str()) {
                            self.questions.submitting = None;
                        }
                        self.questions.error = Some((request_id, err));
                    }
                }
            }
            AppAction::DelegationCancelled {
                session_id,
                delegation_id,
                result,
            } => {
                // A late response for a session the user already left must not touch the new chat.
                if !self.is_active_session(&session_id) {
                    return;
                }
                if self.delegation_cancel_pending.as_deref() == Some(delegation_id.as_str()) {
                    self.delegation_cancel_pending = None;
                }
                match result {
                    Ok(true) => {
                        if self
                            .delegation_cancel_error
                            .as_ref()
                            .is_some_and(|(id, _)| id == &delegation_id)
                        {
                            self.delegation_cancel_error = None;
                        }
                        self.status_text = "Delegation cancelled".to_string();
                    }
                    Ok(false) => {
                        self.status_text = "Delegation is no longer running".to_string();
                        self.delegation_cancel_error =
                            Some((delegation_id, "Delegation is no longer running".to_string()));
                    }
                    Err(err) => {
                        self.status_text = format!("Cancel delegation failed: {err}");
                        self.delegation_cancel_error = Some((delegation_id, err));
                    }
                }
            }
            AppAction::SideSent {
                session_id,
                restore_draft,
                result,
            } => {
                if !self.is_active_session(&session_id) {
                    return;
                }
                match result {
                    Ok(res) => {
                        self.apply_send_side_response(res);
                    }
                    Err(err) => {
                        let msg = if crate::side_agent::is_outdated_daemon_side_error(&err) {
                            crate::side_agent::OUTDATED_DAEMON_SIDE_MESSAGE.to_string()
                        } else {
                            err
                        };
                        self.side_notice = Some(msg.clone());
                        self.status_text = msg;
                        if let Some((text, imgs)) = restore_draft {
                            self.restore_draft_if_empty(text, imgs);
                        }
                    }
                }
            }
            AppAction::QueuedActionFinished {
                session_id,
                pos,
                item,
                outcome,
            } => {
                if !self.is_active_session(&session_id) {
                    return;
                }
                self.queued_sending.remove(&item.id);
                match outcome {
                    QueuedActionOutcome::RemoveFailed(err) => {
                        if !self.queued_messages.iter().any(|m| m.id == item.id) {
                            let idx = pos.min(self.queued_messages.len());
                            self.queued_messages.insert(idx, item);
                        }
                        let msg = format!("Failed to remove queued message: {err}");
                        self.side_notice = Some(msg.clone());
                        self.status_text = msg;
                    }
                    QueuedActionOutcome::AlreadyGone(queue) => {
                        self.queued_messages =
                            queue.into_iter().map(QueuedMessage::from_item).collect();
                    }
                    QueuedActionOutcome::SideSent(res) => {
                        self.apply_send_side_response(*res);
                    }
                    QueuedActionOutcome::InterruptedAndSent(queue) => {
                        self.queued_messages =
                            queue.into_iter().map(QueuedMessage::from_item).collect();
                        self.status_text = "Interrupted turn and sent message".to_string();
                    }
                    QueuedActionOutcome::SendFailed { error, reenqueue } => match reenqueue {
                        Ok(queue) => {
                            self.queued_messages =
                                queue.into_iter().map(QueuedMessage::from_item).collect();
                            self.side_notice = Some(error.clone());
                            self.status_text = error;
                        }
                        Err(reenqueue_err) => {
                            let appended = self.restore_unsent_item(item.text, item.images);
                            let msg = if appended {
                                format!(
                                    "{error} (could not re-queue: {reenqueue_err}; appended to composer)"
                                )
                            } else {
                                format!(
                                    "{error} (could not re-queue: {reenqueue_err}; restored to composer)"
                                )
                            };
                            self.side_notice = Some(msg.clone());
                            self.status_text = msg;
                        }
                    },
                }
            }
            AppAction::SideCancelled {
                session_id,
                side_id,
                result,
            } => {
                if !self.is_active_session(&session_id) {
                    return;
                }
                self.side_cancel_pending.remove(&side_id);
                match result {
                    Ok(true) => {
                        self.side_errors.remove(&side_id);
                        self.status_text = "Parallel agent stopped".to_string();
                    }
                    Ok(false) => {
                        let msg = "Parallel agent is no longer running".to_string();
                        self.side_errors.insert(side_id, msg.clone());
                        self.status_text = msg;
                    }
                    Err(err) => {
                        self.status_text = format!("Stop parallel agent failed: {err}");
                        self.side_errors.insert(side_id, err);
                    }
                }
            }
            AppAction::SideDiffLoaded {
                session_id,
                side_id,
                result,
            } => {
                if !self.is_active_session(&session_id) {
                    return;
                }
                if let Some(Modal::SideDiff(ref mut modal)) = self.modal
                    && modal.side_id == side_id
                {
                    modal.loading = false;
                    match result {
                        Ok(diff) => {
                            modal.diff = Some(diff);
                            modal.error = None;
                        }
                        Err(err) => {
                            modal.error = Some(err);
                        }
                    }
                }
            }
            AppAction::SideWorktreeDiscarded {
                session_id,
                side_id,
                result,
            } => {
                if !self.is_active_session(&session_id) {
                    return;
                }
                self.side_discard_pending.remove(&side_id);
                match result {
                    Ok(true) => {
                        self.sides.mark_discarded(&side_id);
                        self.side_errors.remove(&side_id);
                        self.status_text = "Parallel agent worktree discarded".to_string();
                    }
                    Ok(false) => {
                        let msg = "Finished worktree not found".to_string();
                        self.side_errors.insert(side_id, msg.clone());
                        self.status_text = msg;
                    }
                    Err(err) => {
                        self.status_text = format!("Discard worktree failed: {err}");
                        self.side_errors.insert(side_id, err);
                    }
                }
            }
            AppAction::ModelsLoaded(res) => {
                if let Some(Modal::ModelPicker(ref mut picker)) = self.modal {
                    let current_model = if picker.for_launch {
                        self.launch_opts
                            .model_for(picker.target_agent)
                            .map(|s| s.to_string())
                    } else {
                        self.active_session.as_ref().and_then(|s| s.model.clone())
                    };
                    picker.loading = false;
                    match res {
                        Ok(data) => {
                            let current = current_model.as_deref();
                            picker.models = data.models;
                            picker.models.retain(|m| {
                                !hides_model(data.default_model.as_ref(), &m.value, current)
                            });
                            picker.default_model = data.default_model;
                            picker.selected = current
                                .and_then(|cur| picker.models.iter().position(|m| m.value == cur))
                                .map_or(0, |i| i + 1);
                        }
                        Err(err) => picker.error = Some(err),
                    }
                }
            }
            AppAction::HandoffModelsLoaded { agent, res } => {
                if let Some(Modal::Handoff(ref mut h)) = self.modal
                    && h.target == Some(agent)
                {
                    h.models_loading = false;
                    match res {
                        Ok(data) => {
                            h.models = data.models;
                            h.default_model = data.default_model;
                        }
                        Err(err) => h.models_error = Some(err),
                    }
                }
            }
            AppAction::SettingsModelsLoaded {
                agent,
                req_id,
                billing_mode,
                result,
            } => {
                let slot = settings_agent_slot(agent);
                if req_id != self.right_sidebar.models_req_id[slot] {
                    return;
                }
                self.right_sidebar.models_loading[slot] = false;
                let error = result.as_ref().err().cloned();
                match result {
                    Ok(data) => {
                        self.right_sidebar.models_cache[slot] = Some(data);
                        self.right_sidebar.models_error[slot] = None;
                        if agent == AgentType::Native {
                            self.right_sidebar.native_models_mode = billing_mode;
                        }
                    }
                    Err(err) => {
                        self.right_sidebar.models_error[slot] = Some(err);
                    }
                }
                self.apply_queued_effort(agent, error.as_deref());
            }
            AppAction::NativeConfigLoaded { req_id, result } => {
                if req_id != self.native_config_req_id {
                    return;
                }
                self.native_config_loading = false;
                match result {
                    Ok(cfg) => {
                        // Keep unsaved edits; an untouched draft follows the daemon.
                        let reset = !self.native_draft_dirty();
                        self.apply_native_config(cfg, reset);
                    }
                    Err(err) => self.native_config_error = Some(err),
                }
            }
            AppAction::NativeConfigSaved(result) => {
                self.right_sidebar.native_saving = false;
                match result {
                    Ok(cfg) => {
                        self.right_sidebar.native_error = None;
                        self.status_text = "Native settings saved".to_string();
                        self.apply_native_config(cfg, true);
                    }
                    Err(err) => self.right_sidebar.native_error = Some(err),
                }
            }
            AppAction::ProviderKeysLoaded { req_id, result } => {
                if req_id != self.right_sidebar.provider_keys_req_id {
                    return;
                }
                self.right_sidebar.provider_keys_loading = false;
                match result {
                    Ok(resp) => {
                        self.right_sidebar.provider_keys_error = None;
                        self.apply_provider_keys(resp);
                    }
                    Err(err) => {
                        self.right_sidebar.provider_keys_error = Some(err);
                    }
                }
            }
            AppAction::ProviderKeySaved { agent, result } => {
                let slot = settings_agent_slot(agent);
                self.right_sidebar.key_saving[slot] = false;
                match result {
                    Ok(resp) => {
                        self.right_sidebar.key_error[slot] = None;
                        self.apply_provider_keys(resp);
                        if self.right_sidebar.editing_key_agent == Some(agent) {
                            self.right_sidebar.editing_key_agent = None;
                            self.right_sidebar.key_draft.clear();
                        }
                        self.status_text = format!("API key updated for {}", agent.as_str());
                        self.fetch_settings_models_for(agent, true);
                    }
                    Err(err) => {
                        self.right_sidebar.key_error[slot] = Some(err);
                    }
                }
            }
            AppAction::CheckpointsLoaded {
                session_id,
                req_id,
                result,
            } => {
                if !self.is_active_session(&session_id) || req_id != self.rewind.req_id {
                    return;
                }
                // A non-git workspace has no checkpoints: keep the controls hidden, no toast.
                let cps = result.unwrap_or_default();
                self.rewind.set_checkpoints(cps, &self.messages);
            }
            AppAction::RewindDone {
                session_id,
                seq,
                result,
            } => self.handle_rewind_done(session_id, seq, result),
            AppAction::QueueSynced {
                session_id,
                pending_id,
                restore_draft,
                result,
            } => {
                let is_active = self
                    .active_session
                    .as_ref()
                    .map(|s| s.session_id == session_id)
                    .unwrap_or(false);
                if !is_active {
                    return;
                }
                match result {
                    Ok(items) => {
                        self.queued_messages =
                            items.into_iter().map(QueuedMessage::from_item).collect();
                    }
                    Err(err) => {
                        if let Some(pid) = pending_id {
                            self.queued_messages.retain(|m| m.id != pid);
                        }
                        let is_stale_session =
                            err.contains("404") || err.to_lowercase().contains("session not found");
                        if is_stale_session
                            && let Some(s) = self.active_session.clone()
                            && let Some(cid) = s.conversation_id
                        {
                            let summary = ConversationSummary {
                                id: cid,
                                agent: s.agent,
                                title: s.title,
                                cwd: s.cwd,
                                project_cwd: s.project_cwd,
                                updated_at: String::new(),
                                running: false,
                                running_subagents: 0,
                                background_tasks: 0,
                                automated: false,
                            };
                            self.open_conversation_impl(&summary, false);
                            if let Some(draft) = restore_draft {
                                self.pending_initial_message = Some(draft);
                            }
                            self.status_text =
                                "Daemon restarted — reconnecting session and resending..."
                                    .to_string();
                            return;
                        }
                        if let Some((draft_text, draft_imgs)) = restore_draft
                            && self.composer.is_empty()
                            && self.pending_images.is_empty()
                        {
                            self.composer = draft_text;
                            self.pending_images = draft_imgs;
                        }
                        self.status_text = format!("Queue sync failed: {err}");
                    }
                }
            }
            AppAction::ObsidianOpened { path, result } => match result {
                Ok(resp) => match open_external_uri(&resp.uri) {
                    Ok(()) => {
                        let action = if resp.imported {
                            "Imported and opened"
                        } else {
                            "Opened"
                        };
                        self.status_text = format!("{action} {} in Obsidian", resp.vault_file);
                    }
                    Err(err) => {
                        self.status_text = format!("Failed to open Obsidian URI: {err}");
                    }
                },
                Err(err) => {
                    self.status_text = format!("Failed to open {path} in Obsidian: {err}");
                }
            },
            AppAction::NotificationEvent(ev) => match ev {
                NotificationStreamEvent::Snapshot { notifications } => {
                    self.unread_notifications =
                        notifications.into_iter().filter(|n| !n.read).collect();
                }
                NotificationStreamEvent::Read { ids } => {
                    self.unread_notifications.retain(|n| !ids.contains(&n.id));
                }
                NotificationStreamEvent::Created { notification } => {
                    if self.window_focused && self.is_viewing_notification(&notification) {
                        // Claim without firing so other clients stay silent too.
                        crate::notify_claim::claim_notification(&notification.id);
                        self.mark_notifications_read(MarkNotificationsReadRequest {
                            ids: Some(vec![notification.id]),
                            ..Default::default()
                        });
                    } else {
                        self.unread_notifications
                            .retain(|n| n.id != notification.id);
                        self.unread_notifications.insert(0, notification.clone());
                        if crate::notify_claim::claim_notification(&notification.id) {
                            fire_desktop_notification(&notification);
                        }
                    }
                }
            },
        }
    }

    pub fn handle_stream_signal(&mut self, signal: StreamSignal) {
        match signal {
            StreamSignal::Event { session_id, event } => {
                let is_active = self
                    .active_session
                    .as_ref()
                    .map(|s| s.session_id == session_id)
                    .unwrap_or(false);
                if !is_active {
                    return;
                }
                if let Some(ref mut s) = self.active_session {
                    if event.seq <= s.last_seq && s.last_seq > 0 {
                        return;
                    }
                    s.last_seq = event.seq;
                }
                // Live state only: it never touches the transcript.
                if let StreamEventPayload::BrowserStatus { browser } = event.event {
                    self.browser.apply_event(&session_id, browser);
                    return;
                }
                if let StreamEventPayload::SessionSettings {
                    model,
                    effort,
                    effort_pending,
                } = event.event
                {
                    self.apply_session_settings(&session_id, model, effort, effort_pending);
                    return;
                }
                if let StreamEventPayload::QueueUpdated { ref queue } = event.event {
                    self.queued_messages = queue
                        .iter()
                        .cloned()
                        .map(QueuedMessage::from_item)
                        .collect();
                }
                if let StreamEventPayload::SubagentsUpdated { ref subagents } = event.event {
                    self.set_subagents(subagents.clone());
                }
                if matches!(
                    &event.event,
                    StreamEventPayload::SideStarted { .. }
                        | StreamEventPayload::SideProgress { .. }
                        | StreamEventPayload::SideFinished { .. }
                ) {
                    self.sides.apply_event(&event.event, self.messages.len());
                    if let StreamEventPayload::SideFinished { side } = &event.event {
                        self.side_cancel_pending.remove(&side.id);
                        self.side_errors.remove(&side.id);
                    }
                }
                if matches!(
                    &event.event,
                    StreamEventPayload::DelegationStarted { .. }
                        | StreamEventPayload::DelegationProgress { .. }
                        | StreamEventPayload::DelegationFinished { .. }
                ) {
                    crate::delegation::apply_delegation_event(
                        &mut self.delegations,
                        &event.event,
                        event.seq,
                    );
                    if let StreamEventPayload::DelegationFinished { delegation_id, .. } =
                        &event.event
                    {
                        if self.delegation_cancel_pending.as_deref() == Some(delegation_id.as_str())
                        {
                            self.delegation_cancel_pending = None;
                        }
                        if self
                            .delegation_cancel_error
                            .as_ref()
                            .is_some_and(|(id, _)| id == delegation_id)
                        {
                            self.delegation_cancel_error = None;
                        }
                    }
                }
                self.questions.apply(&event.event, event.seq);
                if let Some(line) = self.approvals.apply(&event.event, event.seq) {
                    // Summary rows reuse the rewind notices: they are the existing per-session
                    // inline separators, already anchored to a message position and reset on chat
                    // switch and truncated on rewind.
                    self.rewind.notices.push(crate::rewind::RewindNotice {
                        session_id: session_id.clone(),
                        pos: self.messages.len(),
                        text: line,
                    });
                }
                // Events replay in order, so a later turn always clears an older notice.
                match event.event {
                    StreamEventPayload::TurnInterrupted { reason, ref at } => {
                        self.interrupted = Some(TurnInterruption {
                            reason,
                            at: at.clone(),
                        });
                    }
                    StreamEventPayload::UserMessage { .. }
                    | StreamEventPayload::StatusChange {
                        status: SessionStatus::Running,
                    } => self.interrupted = None,
                    _ => {}
                }
                let refresh_convs = apply_stream_event(
                    &mut self.messages,
                    self.active_session.as_mut(),
                    &mut self.start_new_assistant,
                    &event,
                );
                match &event.event {
                    StreamEventPayload::UserMessage { text, .. } => {
                        self.rewind
                            .record_user_message(&self.messages, text, event.seq);
                    }
                    StreamEventPayload::TurnComplete { .. } => {
                        self.activity_panel_expanded = false;
                        self.activity_panel_had_running = false;
                        self.fetch_checkpoints();
                    }
                    StreamEventPayload::StatusChange {
                        status: SessionStatus::Idle,
                    } => {
                        self.activity_panel_expanded = false;
                        self.activity_panel_had_running = false;
                    }
                    StreamEventPayload::HandoffSuggested {
                        reason,
                        context_pct,
                        ..
                    } => {
                        self.handoff_suggestion = Some(HandoffSuggestion {
                            session_id: session_id.clone(),
                            reason: *reason,
                            context_pct: *context_pct,
                        });
                    }
                    StreamEventPayload::HandoffCompleted {
                        new_session_id,
                        note_path,
                        agent,
                        model,
                    } => {
                        if self.handoff_busy.as_deref() == Some(session_id.as_str()) {
                            self.switch_to_handoff_session(
                                new_session_id.clone(),
                                note_path.clone(),
                                *agent,
                                model.clone(),
                            );
                            return;
                        }
                        // Replay, auto mode or another client: let the user choose.
                        self.handoff_suggestion = None;
                        self.handoff_continued = Some(HandoffContinued {
                            old_session_id: session_id.clone(),
                            new_session_id: new_session_id.clone(),
                            note_path: note_path.clone(),
                            agent: *agent,
                            model: model.clone(),
                        });
                    }
                    StreamEventPayload::HandoffFailed { error } => {
                        self.handoff_busy = None;
                        self.handoff_target = None;
                        self.handoff_error = Some((session_id.clone(), error.clone()));
                        self.status_text = format!("Handoff failed: {error}");
                    }
                    StreamEventPayload::Rewound {
                        seq,
                        conversation_rewound,
                    } => {
                        self.clear_delegations();
                        self.clear_sides();
                        self.approvals.clear();
                        self.questions.clear();
                        self.handle_rewound_event(*seq, *conversation_rewound);
                    }
                    _ => {}
                }
                if let StreamEventPayload::Error { ref message } = event.event {
                    self.status_text = format!("Agent error: {message}");
                }
                if refresh_convs {
                    self.status_text = "Ready".to_string();
                    self.fetch_conversations();
                    self.fetch_quota(true);
                }
            }
            StreamSignal::Connected { session_id } => {
                if self.is_active_session(&session_id) {
                    if self.stream_reconnecting {
                        self.stream_reconnecting = false;
                        self.status_text = "Reconnected".to_string();
                    }
                    // `browser_status` is never replayed: read it on every (re)connect.
                    self.fetch_session_browser(session_id);
                }
            }
            StreamSignal::Reconnecting { session_id, reason } => {
                if self.is_active_session(&session_id) {
                    self.stream_reconnecting = true;
                    self.status_text = format!("Reconnecting to daemon... ({reason})");
                }
            }
            StreamSignal::Disconnected { session_id, reason } => {
                if self.is_active_session(&session_id) {
                    self.stream_reconnecting = false;
                    self.status_text = format!("Stream disconnected: {reason}");
                    // The turn died with the session: do not leave the chat stuck on "running".
                    if let Some(ref mut s) = self.active_session {
                        s.status = SessionStatus::Idle;
                    }
                    settle_running_tool_calls(&mut self.messages, ToolStatus::Done);
                    self.clear_activity_state();
                    self.clear_delegations();
                    self.sides.fail_running(Utc::now().to_rfc3339());
                    self.side_cancel_pending.clear();
                    self.browser.reset(&session_id);
                    self.approvals.clear();
                    self.questions.clear();
                }
            }
            StreamSignal::SessionLost { session_id, reason } => {
                if self.is_active_session(&session_id) {
                    self.stream_reconnecting = false;
                    self.status_text = format!("Stream disconnected: {reason}");
                    if let Some(ref mut s) = self.active_session {
                        s.status = SessionStatus::Idle;
                    }
                    settle_running_tool_calls(&mut self.messages, ToolStatus::Done);
                    self.clear_activity_state();
                    self.clear_delegations();
                    self.sides.fail_running(Utc::now().to_rfc3339());
                    self.side_cancel_pending.clear();
                    self.browser.reset(&session_id);
                    self.approvals.clear();
                    self.questions.clear();
                    self.reopen_lost_session();
                }
            }
        }
    }

    /// The daemon forgot the session (restart): open the conversation again so the interrupted
    /// notice shows up without waiting for a send. Retried while the daemon comes back.
    fn reopen_lost_session(&mut self) {
        let Some(s) = self.active_session.clone() else {
            return;
        };
        let Some(conversation_id) = s.conversation_id else {
            return;
        };
        let summary = ConversationSummary {
            id: conversation_id,
            agent: s.agent,
            title: s.title,
            cwd: s.cwd,
            project_cwd: s.project_cwd,
            updated_at: String::new(),
            running: false,
            running_subagents: 0,
            background_tasks: 0,
            automated: false,
        };
        self.open_conversation_impl(&summary, true);
        self.lost_reopen = Some((summary, 1));
        self.status_text = "Daemon restarted — reconnecting session...".to_string();
    }

    fn is_active_session(&self, session_id: &str) -> bool {
        self.active_session
            .as_ref()
            .is_some_and(|s| s.session_id == session_id)
    }

    /// Per-frame step of the open-chat re-pin: an explicit upward scroll cancels it, otherwise
    /// it requests a bottom scroll and consumes one frame. Returns true while still pinning.
    pub fn tick_force_bottom(&mut self, scrolled_up: bool) -> bool {
        if scrolled_up {
            self.force_bottom_frames = 0;
        }
        if self.force_bottom_frames > 0 {
            self.force_bottom_frames -= 1;
            self.scroll_to_bottom = true;
            return true;
        }
        false
    }

    /// Updates bottom-following after a frame: moving up stops it, reaching the end resumes it, and
    /// content growing below the viewport leaves it unchanged.
    pub fn update_chat_scroll(&mut self, offset: f32, max_scroll: f32) {
        let content_shrank = max_scroll < self.chat_max_scroll - 0.5;
        if offset < self.chat_scroll_offset - 0.5 && !content_shrank {
            self.chat_stick_to_bottom = false;
        } else if offset >= max_scroll - 8.0 {
            self.chat_stick_to_bottom = true;
        }
        self.chat_scroll_offset = offset;
        self.chat_max_scroll = max_scroll;
    }

    pub fn get_or_load_image_texture(
        &mut self,
        ctx: &egui::Context,
        key: &str,
        bytes_loader: impl FnOnce() -> Option<Vec<u8>>,
    ) -> Option<egui::TextureHandle> {
        if let Some(cached) = self.image_textures.get(key) {
            return cached.clone();
        }
        let handle = bytes_loader().and_then(|bytes| {
            let dyn_img = image::load_from_memory(&bytes).ok()?;
            let rgba = dyn_img.to_rgba8();
            let size = [rgba.width() as usize, rgba.height() as usize];
            let color_img = egui::ColorImage::from_rgba_unmultiplied(size, rgba.as_raw());
            Some(ctx.load_texture(key.to_string(), color_img, egui::TextureOptions::LINEAR))
        });
        self.image_textures.insert(key.to_string(), handle.clone());
        handle
    }
}

pub fn decode_base64_bytes(b64: &str) -> Option<Vec<u8>> {
    base64::engine::general_purpose::STANDARD
        .decode(b64.trim())
        .ok()
}

/// Extracts `[Attached image: /path/to/file ...]` markers from historical user messages,
/// returning `(cleaned_text, extracted_paths)`.
pub fn extract_attached_image_paths(text: &str) -> (String, Vec<String>) {
    let mut cleaned = String::with_capacity(text.len());
    let mut paths = Vec::new();
    for line in text.lines() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix("[Attached image:")
            && let Some(inner) = rest.strip_suffix(']')
        {
            let path = inner.split(['—', '–']).next().unwrap_or(inner).trim();
            if !path.is_empty() {
                paths.push(path.to_string());
                continue;
            }
        }
        if !cleaned.is_empty() {
            cleaned.push('\n');
        }
        cleaned.push_str(line);
    }
    (cleaned.trim().to_string(), paths)
}

pub fn fire_desktop_notification(item: &NotificationItem) {
    let suffix = match item.kind {
        NotificationKind::TurnComplete => "",
        NotificationKind::Error => " (Error)",
        NotificationKind::Question => " (Question)",
        NotificationKind::ScheduleStarted => " (Schedule started)",
        NotificationKind::ScheduleCompleted => " (Schedule completed)",
        NotificationKind::ScheduleFailed => " (Schedule failed)",
    };
    let title = format!(
        "{} · {}{}",
        item.agent.label().to_uppercase(),
        item.project_name,
        suffix
    );
    let urgency = match item.kind {
        NotificationKind::Error | NotificationKind::ScheduleFailed => "critical",
        _ => "normal",
    };
    let _ = crate::sys_notify::send(&title, &item.preview, urgency, Some(&item.id.to_string()));
}

fn is_path_sep(c: char) -> bool {
    c == '/' || c == '\\'
}

fn is_windows_drive_path(p: &str) -> bool {
    let b = p.as_bytes();
    b.len() >= 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && (b[2] == b'/' || b[2] == b'\\')
}

fn is_windows_drive_root(p: &str) -> bool {
    p.len() == 3 && is_windows_drive_path(p)
}

fn normalize_path(p: &str) -> String {
    let trimmed = p.trim();
    if trimmed == "/" || trimmed == "\\" || is_windows_drive_root(trimmed) {
        return trimmed.to_string();
    }
    let stripped = trimmed.trim_end_matches(is_path_sep);
    // Preserve drive root separator (e.g. `C:\` instead of `C:`).
    if stripped.len() == 2
        && stripped.as_bytes()[0].is_ascii_alphabetic()
        && stripped.as_bytes()[1] == b':'
        && let Some(sep) = trimmed.chars().nth(2).filter(|&c| is_path_sep(c))
    {
        return format!("{stripped}{sep}");
    }
    if stripped.is_empty()
        && let Some(sep) = trimmed.chars().next().filter(|&c| is_path_sep(c))
    {
        return sep.to_string();
    }
    stripped.to_string()
}

/// Like `is_same_or_subpath` for already normalized paths.
fn path_within(c: &str, p: &str) -> bool {
    if p.is_empty() || c.is_empty() {
        return false;
    }
    if c == p {
        return true;
    }
    if p == "/" || p == "\\" {
        return c.starts_with(is_path_sep);
    }
    if is_windows_drive_root(p) {
        return c.len() > p.len()
            && matches!(
                (c.as_bytes().get(..2), p.as_bytes().get(..2)),
                (Some(cb), Some(pb)) if cb.eq_ignore_ascii_case(pb)
            )
            && c.as_bytes()
                .get(2)
                .is_some_and(|b| *b == b'/' || *b == b'\\');
    }
    c.strip_prefix(p)
        .is_some_and(|r| r.starts_with(is_path_sep))
}

pub fn is_same_or_subpath(child: &str, parent: &str) -> bool {
    path_within(&normalize_path(child), &normalize_path(parent))
}

fn normalize_user_text_for_dedup(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with("[Attached image:") && trimmed.ends_with(']') {
            continue;
        }
        if !out.is_empty() {
            out.push('\n');
        }
        out.push_str(line);
    }
    out.trim().to_string()
}

pub fn apply_stream_event(
    messages: &mut Vec<ChatMessage>,
    session: Option<&mut ActiveSession>,
    start_new_assistant: &mut bool,
    ev: &SequencedEvent,
) -> bool {
    fn ensure_assistant_message<'a>(
        messages: &'a mut Vec<ChatMessage>,
        start_new: &mut bool,
        ts: &str,
    ) -> &'a mut ChatMessage {
        let needs_new = *start_new
            || messages
                .last()
                .map(|m| m.role != MessageRole::Assistant)
                .unwrap_or(true);
        if needs_new {
            *start_new = false;
            messages.push(ChatMessage {
                id: format!("stream-{}", messages.len()),
                role: MessageRole::Assistant,
                text: String::new(),
                images: None,
                thinking: None,
                tool_calls: None,
                parts: Some(Vec::new()),
                question_options: None,
                usage: None,
                created_at: ts.to_string(),
                source: None,
            });
        }
        messages.last_mut().expect("assistant message just pushed")
    }

    match &ev.event {
        StreamEventPayload::SessionStarted {
            conversation_id, ..
        } => {
            if let (Some(s), Some(cid)) = (session, conversation_id) {
                s.conversation_id = Some(cid.clone());
            }
            false
        }
        StreamEventPayload::UserMessage {
            text,
            images,
            source,
        } => {
            *start_new_assistant = true;
            let ev_norm = normalize_user_text_for_dedup(text);
            // Dedup against any trailing run of consecutive user messages (e.g. back-to-back optimistic sends)
            let in_trailing_users = messages
                .iter_mut()
                .rev()
                .take_while(|m| m.role == MessageRole::User)
                .find(|m| normalize_user_text_for_dedup(&m.text) == ev_norm);
            if let Some(known) = in_trailing_users {
                // History does not say who sent it; the live event does.
                known.source = known.source.take().or_else(|| source.clone());
                return false;
            }
            // Mid-turn reopen: history already holds this prompt plus the partial reply, with one
            // assistant entry per content block. Drop the whole tail, the replay rebuilds it.
            let is_resume_replay = session.is_none_or(|s| s.resume_user_seq == Some(ev.seq));
            let last_user = messages.iter().rposition(|m| m.role == MessageRole::User);
            if let Some(idx) = last_user.filter(|&i| {
                is_resume_replay && normalize_user_text_for_dedup(&messages[i].text) == ev_norm
            }) {
                messages.truncate(idx + 1);
                messages[idx].source = messages[idx].source.take().or_else(|| source.clone());
                return false;
            }
            messages.push(ChatMessage {
                id: format!("user-ev-{}", ev.seq),
                role: MessageRole::User,
                text: text.clone(),
                images: images.clone(),
                thinking: None,
                tool_calls: None,
                parts: None,
                question_options: None,
                usage: None,
                source: source.clone(),
                created_at: ev.timestamp.clone(),
            });
            false
        }
        StreamEventPayload::TextDelta { text } => {
            let msg = ensure_assistant_message(messages, start_new_assistant, &ev.timestamp);
            let parts = msg.parts.get_or_insert_with(|| {
                if msg.text.is_empty() {
                    Vec::new()
                } else {
                    vec![MessagePart::Text {
                        text: msg.text.clone(),
                    }]
                }
            });
            let after_tool = matches!(parts.last(), Some(MessagePart::Tool { .. }));
            if after_tool {
                if !msg.text.is_empty() && !msg.text.ends_with('\n') && !text.starts_with('\n') {
                    msg.text.push_str("\n\n");
                }
                msg.text.push_str(text);
                let trimmed = text.trim_start_matches('\n');
                if !trimmed.is_empty() {
                    parts.push(MessagePart::Text {
                        text: trimmed.to_string(),
                    });
                }
            } else {
                msg.text.push_str(text);
                if let Some(MessagePart::Text { text: existing }) = parts.last_mut() {
                    existing.push_str(text);
                } else {
                    let trimmed = text.trim_start_matches('\n');
                    if !trimmed.is_empty() {
                        parts.push(MessagePart::Text {
                            text: trimmed.to_string(),
                        });
                    }
                }
            }
            false
        }
        StreamEventPayload::ThinkingDelta { text } => {
            let msg = ensure_assistant_message(messages, start_new_assistant, &ev.timestamp);
            msg.thinking.get_or_insert_with(String::new).push_str(text);
            false
        }
        StreamEventPayload::ToolUse {
            id,
            name,
            input,
            parent_tool_use_id,
        } => {
            let msg = ensure_assistant_message(messages, start_new_assistant, &ev.timestamp);
            let tools = msg.tool_calls.get_or_insert_with(Vec::new);
            if !tools.iter().any(|t| t.id == *id) {
                tools.push(ToolCallBlock {
                    id: id.clone(),
                    name: name.clone(),
                    input: input.clone(),
                    output: None,
                    status: ToolStatus::Running,
                    parent_tool_use_id: parent_tool_use_id.clone(),
                });
                if parent_tool_use_id.is_none() {
                    let parts = msg.parts.get_or_insert_with(|| {
                        if msg.text.is_empty() {
                            Vec::new()
                        } else {
                            vec![MessagePart::Text {
                                text: msg.text.clone(),
                            }]
                        }
                    });
                    parts.push(MessagePart::Tool {
                        tool_id: id.clone(),
                    });
                }
            }
            false
        }
        StreamEventPayload::ToolResult {
            id,
            output,
            is_error,
            ..
        } => {
            for msg in messages.iter_mut().rev() {
                if msg.role != MessageRole::Assistant {
                    continue;
                }
                if let Some(tools) = msg.tool_calls.as_mut()
                    && let Some(tool) = tools.iter_mut().find(|t| t.id == *id)
                {
                    tool.output = Some(output.clone());
                    tool.status = if is_error.unwrap_or(false) {
                        ToolStatus::Error
                    } else {
                        ToolStatus::Done
                    };
                    break;
                }
            }
            false
        }
        StreamEventPayload::QuestionOptions { options } if options.is_empty() => {
            // Empty list retires stale quick replies from an earlier question tool.
            for m in messages.iter_mut().rev().take(8) {
                m.question_options = None;
            }
            false
        }
        StreamEventPayload::QuestionOptions { options } => {
            let msg = ensure_assistant_message(messages, start_new_assistant, &ev.timestamp);
            msg.question_options = Some(options.clone());
            false
        }
        StreamEventPayload::TurnComplete {
            conversation_id,
            usage,
            ..
        } => {
            if let Some(usage) = usage
                && let Some(last) = messages.last_mut()
                && last.role == MessageRole::Assistant
            {
                last.usage = Some(usage.clone());
            }
            *start_new_assistant = true;
            if let Some(s) = session {
                s.status = SessionStatus::Idle;
                if let Some(cid) = conversation_id {
                    s.conversation_id = Some(cid.clone());
                }
            }
            settle_running_tool_calls(messages, ToolStatus::Done);
            true
        }
        StreamEventPayload::Error { message } => {
            settle_running_tool_calls(messages, ToolStatus::Error);
            *start_new_assistant = true;
            if let Some(s) = session {
                s.status = SessionStatus::Idle;
            }
            let msg = ensure_assistant_message(messages, start_new_assistant, &ev.timestamp);
            if !msg.text.is_empty() {
                msg.text.push_str("\n\n");
            }
            msg.text.push_str(&format!("[Error: {message}]"));
            false
        }
        StreamEventPayload::StatusChange { status } => {
            if let Some(s) = session {
                s.status = *status;
            }
            if *status == SessionStatus::Idle {
                settle_running_tool_calls(messages, ToolStatus::Done);
            }
            false
        }
        StreamEventPayload::TurnInterrupted { .. } => {
            if let Some(s) = session {
                s.status = SessionStatus::Idle;
            }
            settle_running_tool_calls(messages, ToolStatus::Done);
            *start_new_assistant = true;
            false
        }
        StreamEventPayload::QueueUpdated { .. }
        | StreamEventPayload::SubagentsUpdated { .. }
        | StreamEventPayload::SideStarted { .. }
        | StreamEventPayload::SideProgress { .. }
        | StreamEventPayload::SideFinished { .. }
        | StreamEventPayload::Rewound { .. }
        | StreamEventPayload::DelegationStarted { .. }
        | StreamEventPayload::DelegationProgress { .. }
        | StreamEventPayload::DelegationFinished { .. }
        | StreamEventPayload::ApprovalRequested { .. }
        | StreamEventPayload::McpRequestResolved { .. }
        | StreamEventPayload::HandoffSuggested { .. }
        | StreamEventPayload::HandoffCompleted { .. }
        | StreamEventPayload::HandoffFailed { .. }
        | StreamEventPayload::BrowserStatus { .. }
        | StreamEventPayload::SessionSettings { .. }
        | StreamEventPayload::UserQuestion { .. }
        | StreamEventPayload::Unknown => false,
    }
}

fn settle_running_tool_calls(messages: &mut [ChatMessage], final_status: ToolStatus) {
    for msg in messages.iter_mut() {
        if msg.role != MessageRole::Assistant {
            continue;
        }
        if let Some(tools) = msg.tool_calls.as_mut() {
            for tool in tools.iter_mut() {
                if tool.status == ToolStatus::Running {
                    tool.status = final_status;
                }
            }
        }
    }
}

/// Caps for the compact handoff context (chars). Keeps the new session cheap to start.
const HANDOFF_MAX_REQUEST_CHARS: usize = 2_000;
const HANDOFF_MAX_REPLY_CHARS: usize = 4_000;

fn head_chars(text: &str, max: usize) -> String {
    match text.char_indices().nth(max) {
        Some((i, _)) => format!("{}\n[...truncated]", &text[..i]),
        None => text.to_string(),
    }
}

fn tail_chars(text: &str, max: usize) -> String {
    let n = text.chars().count();
    if n <= max {
        return text.to_string();
    }
    let start = text
        .char_indices()
        .nth(n - max)
        .map(|(i, _)| i)
        .unwrap_or(0);
    format!("[...truncated]\n{}", &text[start..])
}

const HANDOFF_REQUEST_HEADING: &str = "Last user request";
const HANDOFF_REPLY_HEADING: &str = "Last assistant reply";

/// Formats the last user request and last assistant reply for a handoff (empty parts skipped).
pub fn build_handoff_context(request: &str, reply: &str) -> String {
    let mut parts = Vec::new();
    if !request.is_empty() {
        parts.push(format!(
            "## {}\n\n{}",
            HANDOFF_REQUEST_HEADING,
            head_chars(request, HANDOFF_MAX_REQUEST_CHARS)
        ));
    }
    if !reply.is_empty() {
        parts.push(format!(
            "## {}\n\n{}",
            HANDOFF_REPLY_HEADING,
            tail_chars(reply, HANDOFF_MAX_REPLY_CHARS)
        ));
    }
    parts.join("\n\n")
}

/// Limit errors from the CLIs are a line or two; longer replies are normal answers that
/// merely talk about limits (e.g. while working on this very feature).
const USAGE_LIMIT_MAX_CHARS: usize = 400;

/// Heuristic match for the "out of quota / credits" replies of the Claude and agy CLIs.
pub fn looks_like_usage_limit(text: &str) -> bool {
    let text = text.trim();
    if text.chars().count() > USAGE_LIMIT_MAX_CHARS {
        return false;
    }
    let t = text.to_lowercase();
    [
        "usage limit",
        "hit your limit",
        "limit reached",
        "quota exceeded",
        "exceeded your current quota",
        "resource_exhausted",
        "resource exhausted",
        "credit balance is too low",
        "out of credits",
        "insufficient credits",
        "limit will reset",
        "limit resets",
    ]
    .iter()
    .any(|needle| t.contains(needle))
}

/// Builds the first message of a session that continues a chat started with another agent.
pub fn build_handoff_prompt(from: AgentType, cwd: &str, context: &str, next: &str) -> String {
    let mut out = format!(
        "[Handoff] This task was started in a previous chat with {from} in `{cwd}`. Only the last exchange is included below to save tokens. \
         Any file changes are already on disk: rebuild the rest of the context from the repository \
         (`git status`, `git diff`, `git log -5 --oneline`) instead of redoing work.\n",
        from = from.label()
    );
    out.push_str("\n<previous_conversation>\n");
    out.push_str(context);
    out.push_str("\n</previous_conversation>\n\n");
    if next.is_empty() {
        out.push_str(
            "Briefly confirm what was being done and what is left, then continue the unfinished \
             task. If nothing is left, wait for my next request.",
        );
    } else {
        out.push_str("My next request:\n\n");
        out.push_str(next);
    }
    out
}

/// Returns `true` if `path` ends with `.md` or `.markdown` (case-insensitive).
fn has_markdown_extension(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    lower.ends_with(".md") || lower.ends_with(".markdown")
}

/// Returns `true` if `url` has a URL scheme prefix (e.g. `javascript:` or `ftp://`).
fn has_uri_scheme(s: &str) -> bool {
    let before_slash = s.split('/').next().unwrap_or(s);
    before_slash.contains(':')
}

/// Returns the remainder after a case-insensitive `file://` prefix.
fn strip_file_scheme_ci(s: &str) -> Option<&str> {
    if s.get(..7)
        .is_some_and(|p| p.eq_ignore_ascii_case("file://"))
    {
        Some(&s[7..])
    } else {
        None
    }
}

/// Decodes `%XX` byte escapes into UTF-8, leaving invalid sequences untouched.
fn percent_decode_utf8(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && i + 2 < bytes.len()
            && let (Some(hi), Some(lo)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2]))
        {
            out.push((hi << 4) | lo);
            i += 3;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

/// Returns `true` if `url` points to a local Markdown file (`file://` or absolute path),
/// ignoring any `#fragment`.
#[cfg(test)]
pub fn is_markdown_file_link(url: &str) -> bool {
    let trimmed = url.trim();
    let without_fragment = trimmed.split('#').next().unwrap_or(trimmed);
    let path = if let Some(rest) = strip_file_scheme_ci(without_fragment) {
        rest
    } else if without_fragment.starts_with('/') {
        without_fragment
    } else {
        return false;
    };
    has_markdown_extension(path)
}

/// Resolves a link to a local Markdown file path suitable for `POST /api/obsidian/open`.
/// Allows `file://` URLs (case-insensitive, kept intact for the daemon), absolute paths,
/// and relative `.md`/`.markdown` paths (percent-decoded and resolved against `base_cwd`
/// when available). Rejects non-markdown paths and unknown URI schemes.
pub fn resolve_markdown_file_link(url: &str, base_cwd: Option<&str>) -> Option<String> {
    let trimmed = url.trim();
    if trimmed.is_empty() {
        return None;
    }
    let (without_fragment, fragment) = match trimmed.split_once('#') {
        Some((p, f)) => (p, Some(f)),
        None => (trimmed, None),
    };
    if let Some(rest) = strip_file_scheme_ci(without_fragment) {
        return has_markdown_extension(rest).then(|| trimmed.to_string());
    }
    if without_fragment.starts_with('/') || is_windows_drive_path(without_fragment) {
        let decoded = percent_decode_utf8(without_fragment);
        if !has_markdown_extension(&decoded) {
            return None;
        }
        return Some(match fragment {
            Some(f) => format!("{decoded}#{f}"),
            None => decoded,
        });
    }
    if has_uri_scheme(without_fragment) {
        return None;
    }
    let decoded = percent_decode_utf8(without_fragment);
    if !has_markdown_extension(&decoded) {
        return None;
    }
    let cwd = base_cwd?.trim();
    if cwd.is_empty() {
        return None;
    }
    let joined = if cwd.starts_with('/') {
        let base = cwd.trim_end_matches('/');
        let rel = decoded.trim_start_matches('/');
        if base.is_empty() {
            format!("/{rel}")
        } else {
            format!("{base}/{rel}")
        }
    } else if cwd.contains('\\') {
        let base = cwd.trim_end_matches(['\\', '/']);
        let rel = decoded.trim_start_matches(['\\', '/']).replace('/', "\\");
        format!("{base}\\{rel}")
    } else {
        std::path::Path::new(cwd)
            .join(decoded)
            .to_string_lossy()
            .into_owned()
    };
    Some(joined)
}

fn open_external_uri(uri: &str) -> std::io::Result<()> {
    #[cfg(target_os = "macos")]
    let mut command = {
        let mut c = std::process::Command::new("open");
        c.arg(uri);
        c
    };
    #[cfg(target_os = "windows")]
    let mut command = {
        let mut c = std::process::Command::new("rundll32.exe");
        // Percent-encode spaces so rundll32 does not split on them.
        let encoded = uri.replace(' ', "%20");
        c.args(["url.dll,FileProtocolHandler", &encoded]);
        c
    };
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    let mut command = {
        let mut c = std::process::Command::new("xdg-open");
        c.arg(uri);
        c
    };
    let mut child = command
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()?;
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    fn quick_reply_app() -> TillrApp {
        let cfg = crate::config::AppConfig {
            base_url: "http://127.0.0.1:7890".into(),
            auth_token: "test".into(),
            projects_root: None,
        };
        let client = DaemonClient::new(&cfg).unwrap();
        let mut app = TillrApp::new(
            tokio::runtime::Handle::current(),
            client,
            "/tmp".into(),
            None,
            None,
        );
        app.active_session = Some(ActiveSession {
            session_id: "s1".into(),
            agent: AgentType::Claude,
            cwd: "/tmp".into(),
            project_cwd: None,
            conversation_id: None,
            title: "T".into(),
            status: SessionStatus::Idle,
            model: None,
            chrome: false,
            effort: None,
            disable_skills: false,
            disabled_skill_ids: None,
            safe_mode: false,
            enabled_mcps: None,
            billing_mode: None,
            last_seq: 1,
            resume_user_seq: None,
        });
        app.messages.push(ChatMessage {
            id: "a1".into(),
            role: MessageRole::Assistant,
            text: "Pick".into(),
            images: None,
            thinking: None,
            tool_calls: None,
            parts: None,
            question_options: Some(vec![QuestionOption {
                label: "Yes".into(),
                value: "yes".into(),
            }]),
            usage: None,
            created_at: String::new(),
            source: None,
        });
        app
    }

    #[tokio::test]
    async fn quick_replies_only_when_idle_and_no_pending_question() {
        let mut app = quick_reply_app();
        assert!(app.latest_question_options().is_some());
        app.active_session.as_mut().unwrap().status = SessionStatus::Running;
        assert!(app.latest_question_options().is_none());
        app.active_session.as_mut().unwrap().status = SessionStatus::Idle;
        app.questions.apply(
            &StreamEventPayload::UserQuestion {
                request_id: "r1".into(),
                question: "?".into(),
                options: None,
                multi_select: false,
                question_index: None,
                question_total: None,
            },
            2,
        );
        assert!(app.latest_question_options().is_none());
    }

    #[tokio::test]
    async fn empty_question_options_event_clears_stale_replies() {
        let mut app = quick_reply_app();
        let mut start_new = false;
        apply_stream_event(
            &mut app.messages,
            None,
            &mut start_new,
            &SequencedEvent {
                seq: 2,
                timestamp: String::new(),
                event: StreamEventPayload::QuestionOptions { options: vec![] },
            },
        );
        assert!(app.messages[0].question_options.is_none());
    }

    #[test]
    fn opencode_has_no_effort_levels() {
        let mut opts = LaunchOptions::default();
        opts.set_model_for(
            AgentType::Opencode,
            Some("opencode/x".into()),
            Some("X".into()),
            Some(vec![]),
        );
        opts.effort = Some(EffortLevel::High);
        assert_eq!(opts.model_for(AgentType::Opencode), Some("opencode/x"));
        assert_eq!(opts.model_label_for(AgentType::Opencode), Some("X"));
        assert!(opts.efforts_for(AgentType::Opencode).is_empty());
        assert_eq!(opts.effort_for(AgentType::Opencode), None);
    }

    #[tokio::test]
    async fn opencode_session_request_sends_skills_and_mcps() {
        let cfg = crate::config::AppConfig {
            base_url: "http://127.0.0.1:7890".into(),
            auth_token: "test".into(),
            projects_root: None,
        };
        let client = DaemonClient::new(&cfg).unwrap();
        let mut app = TillrApp::new(
            tokio::runtime::Handle::current(),
            client,
            "/tmp".into(),
            None,
            None,
        );
        app.launch_opts.effort = Some(EffortLevel::High);
        app.launch_opts.disable_skills = true;
        app.launch_opts
            .disabled_skills
            .insert(AgentType::Opencode, vec!["pdf".to_string()]);
        app.launch_opts.safe_mode = true;
        app.launch_opts.mcp_mode = McpSelectionMode::None;
        let req = app.build_create_session_request(
            AgentType::Opencode,
            "/tmp".into(),
            Some(ClaudePermissionMode::Plan),
        );
        // Effort, permission mode and safe mode stay out of opencode sessions.
        assert_eq!(req.effort, None);
        assert_eq!(req.permission_mode, None);
        assert_eq!(req.safe_mode, None);
        // Skills and MCPs are real opencode options.
        assert_eq!(req.disable_skills, Some(true));
        assert_eq!(
            serde_json::to_value(&req).unwrap()["disabledSkillIds"],
            serde_json::json!(["pdf"])
        );
        assert_eq!(req.enabled_mcps, Some(Vec::new()));
        assert!(app.should_auto_fetch_extensions(AgentType::Opencode));
    }

    #[tokio::test]
    async fn launch_chrome_is_sent_only_for_claude_when_on_and_reset_after_create() {
        let cfg = crate::config::AppConfig {
            base_url: "http://127.0.0.1:7890".into(),
            auth_token: "test".into(),
            projects_root: None,
        };
        let client = DaemonClient::new(&cfg).unwrap();
        let mut app = TillrApp::new(
            tokio::runtime::Handle::current(),
            client,
            "/tmp".into(),
            None,
            None,
        );
        let off = app.build_create_session_request(AgentType::Claude, "/tmp".into(), None);
        assert_eq!(off.chrome, None);
        app.launch_opts.chrome = true;
        let on = app.build_create_session_request(AgentType::Claude, "/tmp".into(), None);
        assert_eq!(on.chrome, Some(true));
        assert_eq!(
            serde_json::to_value(&on).unwrap()["chrome"],
            serde_json::json!(true)
        );
        let agy = app.build_create_session_request(AgentType::Agy, "/tmp".into(), None);
        assert_eq!(agy.chrome, None);
        assert!(serde_json::to_value(&agy).unwrap().get("chrome").is_none());
        app.create_new_session(AgentType::Claude, "/tmp".into(), None);
        assert!(!app.launch_opts.chrome);
    }

    #[test]
    fn detects_usage_limit_replies() {
        assert!(super::looks_like_usage_limit(
            "Claude AI usage limit reached|1765900800"
        ));
        assert!(super::looks_like_usage_limit(
            "You've hit your limit · resets 3pm"
        ));
        assert!(super::looks_like_usage_limit(
            "[Error: RESOURCE_EXHAUSTED: quota]"
        ));
        assert!(!super::looks_like_usage_limit(
            "Fixed the limit check in parser.rs"
        ));
        assert!(!super::looks_like_usage_limit(
            "Added a rate limit to the API client."
        ));
        let long_reply = format!(
            "It matches phrases like \"usage limit\" and \"rate limit\". {}",
            "More explanation. ".repeat(30)
        );
        assert!(!super::looks_like_usage_limit(&long_reply));
    }

    #[test]
    fn handoff_prompt_includes_context_and_next_request() {
        let p = super::build_handoff_prompt(
            AgentType::Claude,
            "/home/me/proj",
            "## Last user request\n\nfix bug",
            "now add tests",
        );
        assert!(p.contains("started in a previous chat with claude in"));
        assert!(p.contains("git status"));
        assert!(p.contains(
            "<previous_conversation>\n## Last user request\n\nfix bug\n</previous_conversation>"
        ));
        assert!(p.ends_with("My next request:\n\nnow add tests"));
    }

    #[tokio::test]
    async fn handoff_context_skips_the_daemon_note_turn() {
        let mut app = handoff_app(AgentType::Claude).await;
        handoff_event(
            &mut app,
            3,
            StreamEventPayload::UserMessage {
                text: "write a handoff note".into(),
                images: None,
                source: Some("handoff".into()),
            },
        );
        app.messages
            .push(handoff_msg(MessageRole::Assistant, "the note"));
        let context = app.handoff_context();
        assert!(context.contains("fix bug"));
        assert!(context.contains("done"));
        assert!(!context.contains("handoff note"));
        assert!(!context.contains("the note"));
        // The conversation resumes with the next real request.
        app.messages
            .push(handoff_msg(MessageRole::User, "add tests"));
        app.messages
            .push(handoff_msg(MessageRole::Assistant, "added"));
        let context = app.handoff_context();
        assert!(context.contains("add tests"));
        assert!(context.contains("added"));
    }

    #[test]
    fn handoff_context_truncates_long_parts() {
        let long = format!("{}TAIL", "é".repeat(super::HANDOFF_MAX_REPLY_CHARS + 10));
        let c = super::build_handoff_context("req", &long);
        assert!(c.starts_with("## Last user request\n\nreq\n\n## Last assistant reply"));
        assert!(c.contains("[...truncated]"));
        assert!(c.ends_with("TAIL"));
        assert!(!c.contains(&"é".repeat(super::HANDOFF_MAX_REPLY_CHARS + 1)));
        assert_eq!(super::build_handoff_context("", ""), "");
    }

    fn handoff_msg(role: MessageRole, text: &str) -> ChatMessage {
        ChatMessage {
            id: String::new(),
            role,
            text: text.into(),
            images: None,
            thinking: None,
            tool_calls: None,
            parts: None,
            question_options: None,
            usage: None,
            created_at: String::new(),
            source: None,
        }
    }

    async fn handoff_app(agent: AgentType) -> TillrApp {
        let mut app = general_app("/home/user/projects/alpha", Some(GENERAL)).await;
        app.active_session = Some(ActiveSession {
            session_id: "s1".into(),
            agent,
            cwd: "/home/user/projects/alpha".into(),
            project_cwd: None,
            conversation_id: None,
            title: "Handoff".into(),
            status: SessionStatus::Idle,
            model: None,
            chrome: false,
            effort: None,
            disable_skills: false,
            disabled_skill_ids: None,
            safe_mode: false,
            enabled_mcps: None,
            billing_mode: None,
            last_seq: 2,
            resume_user_seq: None,
        });
        app.messages = vec![
            handoff_msg(MessageRole::User, "fix bug"),
            handoff_msg(MessageRole::Assistant, "done"),
        ];
        app
    }

    fn handoff_event(app: &mut TillrApp, seq: u64, event: StreamEventPayload) {
        app.handle_stream_signal(StreamSignal::Event {
            session_id: "s1".into(),
            event: SequencedEvent {
                seq,
                timestamp: "t".into(),
                event,
            },
        });
    }

    #[tokio::test]
    async fn handoff_suggestion_event_shows_banner_state() {
        let mut app = handoff_app(AgentType::Claude).await;
        handoff_event(
            &mut app,
            3,
            StreamEventPayload::HandoffSuggested {
                reason: HandoffReason::Context,
                context_pct: Some(82.4),
                note: None,
            },
        );
        let sug = app.handoff_suggestion.clone().expect("suggestion");
        assert_eq!(sug.session_id, "s1");
        assert_eq!(sug.banner_text(), "Context 82% — continue in a fresh chat?");
        app.dismiss_handoff_banner();
        assert!(app.handoff_suggestion.is_none());
        let agent = HandoffSuggestion {
            session_id: "s1".into(),
            reason: HandoffReason::Agent,
            context_pct: None,
        };
        assert_eq!(
            agent.banner_text(),
            "The agent proposes handing off to a fresh chat."
        );
    }

    fn handoff_modal(app: &TillrApp) -> HandoffModal {
        let Some(Modal::Handoff(m)) = app.modal.clone() else {
            panic!("expected handoff modal");
        };
        *m
    }

    #[tokio::test]
    async fn summary_opening_preselects_current_agent() {
        let mut app = handoff_app(AgentType::Claude).await;
        app.composer = "  now add tests  ".to_string();
        app.open_handoff_modal(HandoffContextMode::Summary);
        let m = handoff_modal(&app);
        assert_eq!(m.mode, HandoffContextMode::Summary);
        assert_eq!(m.target, Some(AgentType::Claude));
        assert_eq!(m.session_id, "s1");
        assert_eq!(m.next_request, "now add tests");
        assert!(m.models_loading);
        assert!(!m.focus_request);
        assert_eq!(app.composer, "  now add tests  ");
    }

    #[tokio::test]
    async fn summary_opening_works_without_messages_and_disables_quick() {
        let mut app = handoff_app(AgentType::Claude).await;
        app.messages.clear();
        app.open_handoff_modal(HandoffContextMode::Summary);
        let m = handoff_modal(&app);
        assert!(!m.can_carry_over());
        assert_eq!(m.mode, HandoffContextMode::Summary);
    }

    #[tokio::test]
    async fn summary_submit_goes_busy_and_keeps_retry_on_failure() {
        let mut app = handoff_app(AgentType::Claude).await;
        app.open_handoff_modal(HandoffContextMode::Summary);
        let mut m = handoff_modal(&app);
        app.handoff_choose(&mut m, AgentType::Codex);
        m.next_request = "  also docs  ".to_string();
        app.confirm_handoff(&m);
        assert!(app.modal.is_none());
        assert!(!app.opening_session);
        assert_eq!(app.handoff_busy.as_deref(), Some("s1"));
        assert_eq!(app.handoff_target, Some(AgentType::Codex));
        let retry = app.handoff_retry.clone().expect("retry");
        assert_eq!(retry.next_request, "also docs");
        // A second note cannot be requested while one is in flight.
        app.modal = None;
        app.open_handoff_modal(HandoffContextMode::Summary);
        assert!(app.modal.is_none());
        // The endpoint rejected the request: busy state clears and the error surfaces.
        app.handle_action(AppAction::HandoffStarted {
            session_id: "s1".into(),
            result: Err("HTTP 409: in progress".into()),
        });
        assert!(app.handoff_busy.is_none());
        assert_eq!(
            app.handoff_error.as_ref().map(|e| e.1.as_str()),
            Some("HTTP 409: in progress")
        );
        // Nothing switches on its own.
        assert!(app.modal.is_none());
        assert!(!app.opening_session);
    }

    #[tokio::test]
    async fn failure_action_reopens_quick_with_same_choices() {
        let mut app = handoff_app(AgentType::Claude).await;
        app.open_handoff_modal(HandoffContextMode::Summary);
        let mut m = handoff_modal(&app);
        app.handoff_choose(&mut m, AgentType::Codex);
        let opt = handoff_models(AgentType::Codex).models[0].clone();
        m.pick_model(Some(opt.clone()));
        m.next_request = "also docs".to_string();
        app.confirm_handoff(&m);
        handoff_event(
            &mut app,
            3,
            StreamEventPayload::HandoffFailed {
                error: "no note".into(),
            },
        );
        app.retry_handoff_quick();
        let m = handoff_modal(&app);
        assert_eq!(m.mode, HandoffContextMode::Quick);
        assert_eq!(m.target, Some(AgentType::Codex));
        assert_eq!(m.model_choice, Some(Some(opt)));
        assert_eq!(m.next_request, "also docs");
    }

    #[tokio::test]
    async fn failure_action_without_a_local_submit_preselects_nothing() {
        let mut app = handoff_app(AgentType::Claude).await;
        app.handoff_error = Some(("s1".into(), "boom".into()));
        app.retry_handoff_quick();
        let m = handoff_modal(&app);
        assert_eq!(m.mode, HandoffContextMode::Quick);
        assert_eq!(m.target, None);
    }

    #[tokio::test]
    async fn completed_summary_handoff_clears_the_draft_it_sent() {
        for (draft, expected) in [("add tests", ""), ("something else", "something else")] {
            let mut app = handoff_app(AgentType::Claude).await;
            app.composer = "add tests".to_string();
            app.open_handoff_modal(HandoffContextMode::Summary);
            let m = handoff_modal(&app);
            app.confirm_handoff(&m);
            app.composer = draft.to_string();
            handoff_event(
                &mut app,
                3,
                StreamEventPayload::HandoffCompleted {
                    new_session_id: "s2".into(),
                    note_path: "/vault/n.md".into(),
                    agent: None,
                    model: None,
                },
            );
            assert_eq!(app.composer, expected);
        }
    }

    #[tokio::test]
    async fn handoff_failed_event_clears_busy() {
        let mut app = handoff_app(AgentType::Claude).await;
        app.handoff_busy = Some("s1".into());
        handoff_event(
            &mut app,
            3,
            StreamEventPayload::HandoffFailed {
                error: "no note".into(),
            },
        );
        assert!(app.handoff_busy.is_none());
        assert_eq!(
            app.handoff_error.as_ref().map(|e| e.1.as_str()),
            Some("no note")
        );
    }

    #[tokio::test]
    async fn handoff_completed_event_switches_to_new_session() {
        let mut app = handoff_app(AgentType::Claude).await;
        let old = app.active_session.as_mut().unwrap();
        old.cwd = "/wt/3f2a".into();
        old.project_cwd = Some("/p/app".into());
        app.handoff_busy = Some("s1".into());
        app.handoff_target = Some(AgentType::Codex);
        handoff_event(
            &mut app,
            3,
            StreamEventPayload::HandoffCompleted {
                new_session_id: "s2".into(),
                note_path: "/vault/Progetti/alpha/handoff.md".into(),
                agent: Some(AgentType::Opencode),
                model: Some("m1".into()),
            },
        );
        let s = app.active_session.as_ref().expect("session");
        assert_eq!(s.session_id, "s2");
        assert_eq!(s.cwd, "/p/app");
        assert!(!s.is_worktree());
        assert_eq!(s.agent, AgentType::Opencode);
        assert_eq!(s.model.as_deref(), Some("m1"));
        assert!(app.messages.is_empty());
        assert!(app.pending_initial_message.is_none());
        assert!(app.handoff_busy.is_none());
        assert_eq!(
            app.status_text,
            "Handoff note saved to /vault/Progetti/alpha/handoff.md"
        );
    }

    #[tokio::test]
    async fn handoff_completed_without_busy_offers_open_instead_of_switching() {
        let mut app = handoff_app(AgentType::Claude).await;
        handoff_event(
            &mut app,
            3,
            StreamEventPayload::HandoffCompleted {
                new_session_id: "s2".into(),
                note_path: "/n.md".into(),
                agent: Some(AgentType::Codex),
                model: Some("m2".into()),
            },
        );
        assert_eq!(app.active_session.as_ref().unwrap().session_id, "s1");
        let c = app.handoff_continued.clone().expect("continued");
        assert_eq!(
            (c.old_session_id.as_str(), c.new_session_id.as_str()),
            ("s1", "s2")
        );
        app.switch_to_handoff_session(c.new_session_id, c.note_path, c.agent, c.model);
        let s = app.active_session.as_ref().unwrap();
        assert_eq!(s.session_id, "s2");
        assert_eq!(s.agent, AgentType::Codex);
        assert_eq!(s.model.as_deref(), Some("m2"));
        assert!(app.handoff_continued.is_none());
    }

    #[tokio::test]
    async fn starting_a_new_chat_clears_handoff_state() {
        let mut app = handoff_app(AgentType::Claude).await;
        app.handoff_busy = Some("s1".into());
        app.handoff_target = Some(AgentType::Codex);
        app.handoff_error = Some(("s1".into(), "boom".into()));
        app.create_new_session(AgentType::Claude, "/tmp".into(), None);
        assert!(app.handoff_busy.is_none());
        assert!(app.handoff_target.is_none());
        assert!(app.handoff_error.is_none());
    }

    fn cp_item(seq: u64, files: &[&str]) -> CheckpointItem {
        CheckpointItem {
            seq,
            created_at: "2026-01-01T00:00:00Z".into(),
            label: None,
            files_changed: Some(files.iter().map(|f| f.to_string()).collect()),
        }
    }

    /// Chat with two user turns; turn 2 (`u2`) has checkpoint seq 20.
    async fn rewind_app(agent: AgentType) -> TillrApp {
        let mut app = handoff_app(agent).await;
        let mut u1 = handoff_msg(MessageRole::User, "first");
        u1.id = "u1".into();
        let mut u2 = handoff_msg(MessageRole::User, "second");
        u2.id = "u2".into();
        app.messages = vec![
            u1,
            handoff_msg(MessageRole::Assistant, "a1"),
            u2,
            handoff_msg(MessageRole::Assistant, "a2"),
        ];
        app.rewind.msg_seq.insert("u1".into(), 10);
        app.rewind.msg_seq.insert("u2".into(), 20);
        app.rewind.set_checkpoints(
            vec![cp_item(10, &[]), cp_item(20, &["a.rs", "b.rs"])],
            &app.messages,
        );
        app
    }

    fn rewind_response(conversation_rewound: bool) -> RewindResponse {
        RewindResponse {
            restored_files: vec!["a.rs".into(), "b.rs".into()],
            conversation_rewound,
            prompt: "second".into(),
            safety_ref: "ref".into(),
        }
    }

    #[tokio::test]
    async fn checkpoints_loaded_before_history_still_map_after_history_loads() {
        let mut app = handoff_app(AgentType::Claude).await;
        app.messages.clear();
        app.open_req_id = 7;
        app.rewind.req_id = 3;
        let mut cp = cp_item(10, &["a.rs"]);
        cp.label = Some("first".into());
        cp.created_at = "2026-01-01T10:00:00Z".into();
        app.handle_action(AppAction::CheckpointsLoaded {
            session_id: "s1".into(),
            req_id: 3,
            result: Ok(vec![cp]),
        });
        let mut u = handoff_msg(MessageRole::User, "first");
        u.id = "h1".into();
        u.created_at = "2026-01-01T10:00:20Z".into();
        app.handle_action(AppAction::HistoryLoaded {
            req_id: 7,
            result: Ok(vec![u, handoff_msg(MessageRole::Assistant, "done")]),
        });
        assert_eq!(app.rewind.checkpoint_for("h1").map(|c| c.seq), Some(10));
    }

    #[tokio::test]
    async fn rewind_modal_is_closed_and_state_reset_on_session_switch() {
        let mut app = rewind_app(AgentType::Claude).await;
        app.open_rewind_modal(20);
        assert!(matches!(app.modal, Some(Modal::Rewind(_))));
        app.close_transient_modals();
        assert!(app.modal.is_none());

        app.open_rewind_modal(20);
        app.create_new_session(AgentType::Claude, "/tmp".into(), None);
        assert!(app.rewind.checkpoints.is_empty());
        assert!(app.rewind.mapped.is_empty());

        let mut app = rewind_app(AgentType::Claude).await;
        app.go_home();
        assert!(app.rewind.checkpoints.is_empty());
    }

    #[tokio::test]
    async fn confirm_rewind_refuses_modal_of_another_session() {
        let mut app = rewind_app(AgentType::Claude).await;
        app.open_rewind_modal(20);
        app.active_session.as_mut().unwrap().session_id = "s2".into();
        app.confirm_rewind();
        assert!(app.modal.is_none());
        assert_eq!(app.rewind.pending, None);
    }

    #[tokio::test]
    async fn external_rewind_keeps_existing_composer_draft() {
        let mut app = rewind_app(AgentType::Claude).await;
        app.composer = "my draft".into();
        app.focus_composer = false;
        app.handle_rewound_event(20, true);
        assert_eq!(app.messages.len(), 2);
        assert_eq!(app.composer, "my draft");
        assert!(!app.focus_composer);

        let mut app = rewind_app(AgentType::Claude).await;
        app.handle_rewound_event(20, true);
        assert_eq!(app.composer, "second");
    }

    #[tokio::test]
    async fn worktree_is_sent_for_new_chats_and_reset_after_create() {
        let mut app = general_app("/tmp", None).await;
        let off = app.build_create_session_request(AgentType::Codex, "/tmp".into(), None);
        assert_eq!(off.worktree, None);
        assert!(
            serde_json::to_value(&off)
                .unwrap()
                .get("worktree")
                .is_none()
        );
        app.launch_opts.worktree = true;
        let on = app.build_create_session_request(AgentType::Opencode, "/tmp".into(), None);
        assert_eq!(on.worktree, Some(true));
        assert_eq!(
            serde_json::to_value(&on).unwrap()["worktree"],
            serde_json::json!(true)
        );
        app.create_new_session(AgentType::Claude, "/tmp".into(), None);
        assert!(!app.launch_opts.worktree);
    }

    #[tokio::test]
    async fn rewind_modal_opens_only_for_known_checkpoint_on_idle_chat() {
        let mut app = rewind_app(AgentType::Claude).await;
        app.open_rewind_modal(99);
        assert!(app.modal.is_none());
        app.open_rewind_modal(20);
        assert!(matches!(&app.modal, Some(Modal::Rewind(m)) if m.target.seq == 20));
        app.modal = None;
        app.active_session.as_mut().unwrap().status = SessionStatus::Running;
        assert!(!app.can_rewind());
        app.open_rewind_modal(20);
        assert!(app.modal.is_none());
    }

    #[tokio::test]
    async fn claude_rewind_truncates_turn_restores_prompt_and_adds_notice() {
        let mut app = rewind_app(AgentType::Claude).await;
        app.open_rewind_modal(20);
        app.confirm_rewind();
        assert_eq!(app.rewind.pending, Some(20));
        // A second confirm while pending is ignored and the controls are disabled.
        assert!(!app.can_rewind());
        app.handle_rewind_done("s1".into(), 20, Ok(rewind_response(true)));
        assert_eq!(app.messages.len(), 2);
        assert_eq!(app.messages[1].text, "a1");
        assert_eq!(app.composer, "second");
        assert!(app.modal.is_none());
        assert_eq!(app.rewind.pending, None);
        assert_eq!(
            app.rewind.notices.last().map(|n| (n.pos, n.text.as_str())),
            Some((2, "↺ Rewound to turn 20 · 2 file(s) restored"))
        );
    }

    #[tokio::test]
    async fn files_only_rewind_keeps_messages_and_composer() {
        let mut app = rewind_app(AgentType::Codex).await;
        app.composer = "draft".into();
        app.handle_rewind_done("s1".into(), 20, Ok(rewind_response(false)));
        assert_eq!(app.messages.len(), 4);
        assert_eq!(app.composer, "draft");
        assert_eq!(
            app.rewind.notices.last().map(|n| n.text.as_str()),
            Some("Files only · ↺ Rewound to turn 20 · 2 file(s) restored")
        );
    }

    #[tokio::test]
    async fn rewind_conflict_keeps_modal_with_mobile_message() {
        let mut app = rewind_app(AgentType::Claude).await;
        app.open_rewind_modal(20);
        app.confirm_rewind();
        app.handle_rewind_done("s1".into(), 20, Err("HTTP 409: busy".into()));
        let Some(Modal::Rewind(m)) = &app.modal else {
            panic!("modal must stay open");
        };
        assert_eq!(m.error.as_deref(), Some(crate::rewind::CONFLICT_MESSAGE));
        assert_eq!(app.messages.len(), 4);
        assert!(app.rewind.notices.is_empty());
        assert_eq!(app.rewind.pending, None);
    }

    fn stream_event(seq: u64, event: StreamEventPayload) -> StreamSignal {
        StreamSignal::Event {
            session_id: "s1".into(),
            event: SequencedEvent {
                seq,
                timestamp: "2026-01-01T00:00:00Z".into(),
                event,
            },
        }
    }

    #[tokio::test]
    async fn user_message_event_records_seq_even_when_deduplicated() {
        let mut app = rewind_app(AgentType::Claude).await;
        app.rewind.reset();
        // Optimistic message already in the transcript; the event only adds its seq.
        app.messages.push({
            let mut m = handoff_msg(MessageRole::User, "third");
            m.id = "local-1".into();
            m
        });
        app.rewind.checkpoints = vec![cp_item(30, &["c.rs"])];
        app.handle_stream_signal(stream_event(
            30,
            StreamEventPayload::UserMessage {
                text: "third".into(),
                images: None,
                source: None,
            },
        ));
        assert_eq!(app.rewind.msg_seq.get("local-1"), Some(&30));
        assert_eq!(
            app.rewind.checkpoint_for("local-1").map(|c| c.seq),
            Some(30)
        );
    }

    #[tokio::test]
    async fn rewound_event_from_other_client_is_applied_once_and_own_echo_is_ignored() {
        let mut app = rewind_app(AgentType::Claude).await;
        // Foreign rewind: truncates and shows one notice.
        app.handle_stream_signal(stream_event(
            50,
            StreamEventPayload::Rewound {
                seq: 20,
                conversation_rewound: true,
            },
        ));
        assert_eq!(app.messages.len(), 2);
        assert_eq!(app.rewind.notices.len(), 1);
        assert_eq!(
            app.rewind.notices[0].text,
            "↺ Rewound to turn 20 · 2 file(s) restored"
        );

        // Own rewind: the HTTP result applies it, the WS echo adds no second notice.
        let mut app = rewind_app(AgentType::Claude).await;
        app.rewind.pending = Some(20);
        app.handle_rewind_done("s1".into(), 20, Ok(rewind_response(true)));
        assert_eq!(app.rewind.notices.len(), 1);
        app.handle_stream_signal(stream_event(
            51,
            StreamEventPayload::Rewound {
                seq: 20,
                conversation_rewound: true,
            },
        ));
        assert_eq!(app.rewind.notices.len(), 1);
    }

    #[tokio::test]
    async fn rewound_event_before_failed_response_still_applies() {
        let mut app = rewind_app(AgentType::Claude).await;
        app.rewind.pending = Some(20);
        app.handle_stream_signal(stream_event(
            50,
            StreamEventPayload::Rewound {
                seq: 20,
                conversation_rewound: true,
            },
        ));
        assert_eq!(
            app.messages.len(),
            4,
            "deferred while our request is in flight"
        );
        app.handle_rewind_done("s1".into(), 20, Err("HTTP 500: boom".into()));
        assert_eq!(app.messages.len(), 2);
        assert_eq!(app.rewind.notices.len(), 1);
    }

    #[tokio::test]
    async fn quick_opening_prefills_context_and_draft_without_agent() {
        let mut app = handoff_app(AgentType::Agy).await;
        app.composer = "  now add tests  ".to_string();
        app.open_handoff_modal(HandoffContextMode::Quick);
        let m = handoff_modal(&app);
        assert_eq!(m.source, AgentType::Agy);
        assert_eq!(m.cwd, "/home/user/projects/alpha");
        assert_eq!(m.mode, HandoffContextMode::Quick);
        assert_eq!(m.target, None);
        assert_eq!(m.next_request, "now add tests");
        assert!(m.context.contains("fix bug"));
        assert!(m.context.contains("done"));
        // Opening the modal never starts a session or touches the draft/images.
        assert!(app.pending_initial_message.is_none());
        assert!(!app.opening_session);
        assert_eq!(app.composer, "  now add tests  ");
        // Continue does nothing without an agent.
        app.confirm_handoff(&m);
        assert!(app.modal.is_some());
        assert!(!app.opening_session);
    }

    #[tokio::test]
    async fn quick_opening_without_context_falls_back_to_summary() {
        let mut app = handoff_app(AgentType::Agy).await;
        app.messages.clear();
        app.open_handoff_modal(HandoffContextMode::Quick);
        let m = handoff_modal(&app);
        assert_eq!(m.mode, HandoffContextMode::Summary);
        assert_eq!(m.target, None);
        assert!(!m.can_carry_over());
    }

    #[tokio::test]
    async fn handoff_modal_requires_idle_session() {
        let mut app = handoff_app(AgentType::Agy).await;
        app.pending_initial_message = Some(("busy".into(), Vec::new()));
        app.open_handoff_modal(HandoffContextMode::Quick);
        assert!(app.modal.is_none());
        assert_eq!(app.status_text, "Starting session, please wait...");
    }

    #[tokio::test]
    async fn confirm_handoff_appends_next_request_and_starts_session() {
        let mut app = handoff_app(AgentType::Agy).await;
        app.composer = "now add tests".to_string();
        app.open_handoff_modal(HandoffContextMode::Quick);
        let mut m = handoff_modal(&app);
        m.choose(AgentType::Opencode);
        m.next_request = "  also update docs  ".to_string();
        app.confirm_handoff(&m);

        assert!(app.modal.is_none());
        assert_eq!(app.home_agent, AgentType::Opencode);
        assert!(app.opening_session);
        assert!(app.composer.is_empty());
        assert!(app.handoff_busy.is_none());
        assert_eq!(
            app.status_text,
            "Continuing chat with opencode (handoff from agy)..."
        );
        let (prompt, _) = app
            .pending_initial_message
            .clone()
            .expect("pending message");
        assert!(prompt.starts_with("[Handoff]"));
        assert!(prompt.contains("started in a previous chat with agy in"));
        assert!(!prompt.contains("ran out"));
        assert!(prompt.contains("## Last user request\n\nfix bug"));
        assert!(prompt.contains("## Last assistant reply\n\ndone"));
        assert!(prompt.ends_with("My next request:\n\nalso update docs"));
    }

    #[tokio::test]
    async fn quick_handoff_allows_the_current_agent() {
        let mut app = handoff_app(AgentType::Claude).await;
        app.open_handoff_modal(HandoffContextMode::Quick);
        let mut m = handoff_modal(&app);
        m.choose(AgentType::Claude);
        app.confirm_handoff(&m);
        assert!(app.opening_session);
        assert_eq!(app.home_agent, AgentType::Claude);
    }

    #[tokio::test]
    async fn confirm_handoff_with_empty_request_keeps_default_continuation() {
        let mut app = handoff_app(AgentType::Agy).await;
        app.open_handoff_modal(HandoffContextMode::Quick);
        let mut m = handoff_modal(&app);
        assert_eq!(m.next_request, "");
        m.choose(AgentType::Claude);
        app.confirm_handoff(&m);

        assert_eq!(app.home_agent, AgentType::Claude);
        assert_eq!(
            app.status_text,
            "Continuing chat with claude (handoff from agy)..."
        );
        let (prompt, _) = app
            .pending_initial_message
            .clone()
            .expect("pending message");
        assert!(prompt.contains("Briefly confirm what was being done"));
        assert!(prompt.ends_with("wait for my next request."));
        assert!(!prompt.contains("My next request:"));
    }

    fn handoff_models(agent: AgentType) -> ModelsResponse {
        ModelsResponse {
            agent,
            plan: None,
            default_model: None,
            models: vec![ModelOption {
                value: "m-cheap".into(),
                label: "Cheap".into(),
                description: None,
                group: String::new(),
                efforts: Some(vec![EffortLevel::Low]),
            }],
        }
    }

    #[tokio::test]
    async fn model_picker_hides_the_default_equivalent_and_offsets_selection() {
        let mut app = handoff_app(AgentType::Agy).await;
        app.launch_opts.set_model_for(
            AgentType::Claude,
            Some("m-cheap".into()),
            Some("Cheap".into()),
            None,
        );
        app.open_launch_model_picker(AgentType::Claude);
        let mut data = handoff_models(AgentType::Claude);
        let mut equivalent = data.models[0].clone();
        equivalent.value = "default".into();
        data.models.insert(0, equivalent);
        data.default_model = Some(DefaultModelInfo {
            description: "Currently Cheap".into(),
            equivalent_value: Some("default".into()),
        });
        app.handle_action(AppAction::ModelsLoaded(Ok(data)));
        let Some(Modal::ModelPicker(picker)) = app.modal.clone() else {
            panic!("expected model picker");
        };
        assert_eq!(picker.models.len(), 1);
        // Row 0 is the default entry.
        assert_eq!(picker.selected, 1);
        assert!(picker.default_model.is_some());
    }

    #[tokio::test]
    async fn handoff_model_choice_is_used_and_remembered_on_confirm() {
        let mut app = handoff_app(AgentType::Agy).await;
        app.open_handoff_modal(HandoffContextMode::Quick);
        let Some(Modal::Handoff(mut m)) = app.modal.clone() else {
            panic!("expected handoff modal");
        };
        app.handoff_choose(&mut m, AgentType::Claude);
        assert!(m.models_loading);
        app.modal = Some(Modal::Handoff(m));
        app.handle_action(AppAction::HandoffModelsLoaded {
            agent: AgentType::Claude,
            res: Ok(handoff_models(AgentType::Claude)),
        });
        let Some(Modal::Handoff(mut m)) = app.modal.clone() else {
            panic!("expected handoff modal");
        };
        assert!(!m.models_loading);
        assert_eq!(m.models.len(), 1);
        let opt = m.models[0].clone();
        m.pick_model(Some(opt));
        assert_eq!(m.model_label(&app.launch_opts, AgentType::Claude), "Cheap");
        app.confirm_handoff(&m);

        assert_eq!(
            app.launch_opts.model_for(AgentType::Claude),
            Some("m-cheap")
        );
        assert_eq!(
            app.launch_opts.model_label_for(AgentType::Claude),
            Some("Cheap")
        );
        let req = app.build_create_session_request(AgentType::Claude, "/x".into(), None);
        assert_eq!(req.model.as_deref(), Some("m-cheap"));
    }

    #[tokio::test]
    async fn handoff_models_load_error_keeps_default() {
        let mut app = handoff_app(AgentType::Agy).await;
        app.open_handoff_modal(HandoffContextMode::Quick);
        let Some(Modal::Handoff(mut m)) = app.modal.clone() else {
            panic!("expected handoff modal");
        };
        app.handoff_choose(&mut m, AgentType::Claude);
        app.modal = Some(Modal::Handoff(m));
        app.handle_action(AppAction::HandoffModelsLoaded {
            agent: AgentType::Claude,
            res: Err("boom".into()),
        });
        let Some(Modal::Handoff(m)) = app.modal.clone() else {
            panic!("expected handoff modal");
        };
        assert!(!m.models_loading);
        assert_eq!(m.models_error.as_deref(), Some("boom"));
        assert_eq!(
            m.model_label(&app.launch_opts, AgentType::Claude),
            "Default"
        );
        app.confirm_handoff(&m);
        assert_eq!(app.launch_opts.model_for(AgentType::Claude), None);
    }

    #[tokio::test]
    async fn handoff_models_for_other_target_are_ignored() {
        let mut app = handoff_app(AgentType::Agy).await;
        app.open_handoff_modal(HandoffContextMode::Quick);
        let Some(Modal::Handoff(mut m)) = app.modal.clone() else {
            panic!("expected handoff modal");
        };
        m.choose(AgentType::Claude);
        app.modal = Some(Modal::Handoff(m));
        app.handle_action(AppAction::HandoffModelsLoaded {
            agent: AgentType::Opencode,
            res: Ok(handoff_models(AgentType::Opencode)),
        });
        let Some(Modal::Handoff(m)) = app.modal.clone() else {
            panic!("expected handoff modal");
        };
        assert!(m.models.is_empty());
    }

    #[tokio::test]
    async fn changing_agent_resets_model_and_keeps_typed_request() {
        let mut app = handoff_app(AgentType::Agy).await;
        app.open_handoff_modal(HandoffContextMode::Quick);
        let mut m = handoff_modal(&app);
        m.choose(AgentType::Claude);
        assert!(m.focus_request);
        m.next_request = "typed next request".to_string();
        m.pick_model(None);
        m.choose(AgentType::Codex);
        assert_eq!(m.model_choice, None);
        assert_eq!(m.next_request, "typed next request");
        assert!(app.pending_initial_message.is_none());
        assert!(!app.opening_session);
    }

    use super::*;

    #[tokio::test]
    async fn waits_for_agent_selection_on_launch_in_launch_cwd() {
        let cfg = crate::config::AppConfig {
            base_url: "http://127.0.0.1:7890".into(),
            auth_token: "test".into(),
            projects_root: Some("/home/user/projects".into()),
        };
        let client = DaemonClient::new(&cfg).unwrap();
        let mut app = TillrApp::new(
            tokio::runtime::Handle::current(),
            client,
            "/home/user/projects/shellgui/desktop".into(),
            Some("/home/user/projects".into()),
            None,
        );
        app.handle_action(AppAction::ConversationsLoaded(Ok(vec![
            ConversationSummary {
                id: "c1".into(),
                agent: AgentType::Agy,
                title: "Tillr desktop".into(),
                cwd: "/home/user/projects/shellgui".into(),
                project_cwd: None,
                updated_at: "2026-12-15T09:00:00Z".into(),
                running: false,
                running_subagents: 0,
                background_tasks: 0,
                automated: false,
            },
        ])));
        // Must NOT auto-open an existing chat or auto-pick an agent
        assert_eq!(app.open_req_id, 0);
        assert!(app.active_session.is_none());
        assert_eq!(app.active_cwd(), "/home/user/projects/shellgui/desktop");

        // Explicitly choosing an agent starts a new chat in launch_cwd
        app.start_launch_session(AgentType::Claude);
        assert_eq!(app.open_req_id, 1);
        assert!(app.status_text.contains("claude"));
    }

    #[tokio::test]
    async fn new_chat_here_keeps_agent_and_ignores_repeats_while_opening() {
        let mut app = general_app("/home/user", Some(GENERAL)).await;
        // Without an open chat it behaves like the plain New Chat.
        app.new_chat_here();
        assert!(!app.opening_session);

        app.active_session = Some(ActiveSession {
            session_id: "s1".into(),
            agent: AgentType::Claude,
            cwd: "/home/user/projects/alpha".into(),
            project_cwd: None,
            conversation_id: None,
            title: "Test".into(),
            status: SessionStatus::Idle,
            model: None,
            chrome: false,
            effort: None,
            disable_skills: false,
            disabled_skill_ids: None,
            safe_mode: false,
            enabled_mcps: None,
            billing_mode: None,
            last_seq: 1,
            resume_user_seq: None,
        });
        app.new_chat_here();
        assert!(app.opening_session);
        assert!(app.active_session.is_none());
        assert!(app.status_text.contains("claude"));
        let req = app.open_req_id;
        app.new_chat_here();
        assert_eq!(app.open_req_id, req);
    }

    #[test]
    fn dedups_mid_turn_replay_with_attached_image_marker() {
        let mut msgs = vec![
            ChatMessage {
                id: "u1".into(),
                role: MessageRole::User,
                text: "look\n\n[Attached image: /tmp/a.png — inspect]".into(),
                images: None,
                thinking: None,
                tool_calls: None,
                parts: None,
                question_options: None,
                usage: None,
                created_at: String::new(),
                source: None,
            },
            ChatMessage {
                id: "a1".into(),
                role: MessageRole::Assistant,
                text: "partial".into(),
                images: None,
                thinking: None,
                tool_calls: None,
                parts: None,
                question_options: None,
                usage: None,
                created_at: String::new(),
                source: None,
            },
        ];
        let mut start_new = true;
        apply_stream_event(
            &mut msgs,
            None,
            &mut start_new,
            &SequencedEvent {
                seq: 1,
                timestamp: String::new(),
                event: StreamEventPayload::UserMessage {
                    text: "look ".into(),
                    images: None,
                    source: None,
                },
            },
        );
        apply_stream_event(
            &mut msgs,
            None,
            &mut start_new,
            &SequencedEvent {
                seq: 2,
                timestamp: String::new(),
                event: StreamEventPayload::TextDelta {
                    text: "done".into(),
                },
            },
        );
        assert_eq!(msgs.len(), 2);
        assert_eq!(msgs[1].text, "done");
    }

    /// Replays "question" + "full reply" from seq 1 over a history with a three-block reply.
    fn replay_over_history(resume_user_seq: Option<u64>) -> Vec<String> {
        let message = |role: MessageRole, text: &str| ChatMessage {
            id: text.into(),
            role,
            text: text.into(),
            images: None,
            thinking: None,
            tool_calls: None,
            parts: None,
            question_options: None,
            usage: None,
            created_at: String::new(),
            source: None,
        };
        let mut msgs = vec![
            message(MessageRole::User, "question"),
            message(MessageRole::Assistant, "block 1"),
            message(MessageRole::Assistant, "block 2"),
            message(MessageRole::Assistant, "block 3"),
        ];
        let mut session = ActiveSession {
            session_id: "s1".into(),
            agent: AgentType::Claude,
            cwd: "/tmp".into(),
            project_cwd: None,
            conversation_id: None,
            title: String::new(),
            status: SessionStatus::Running,
            model: None,
            chrome: false,
            effort: None,
            disable_skills: false,
            disabled_skill_ids: None,
            safe_mode: false,
            enabled_mcps: None,
            billing_mode: None,
            last_seq: 0,
            resume_user_seq,
        };
        let mut start_new = true;
        for (seq, event) in [
            StreamEventPayload::UserMessage {
                text: "question".into(),
                images: None,
                source: None,
            },
            StreamEventPayload::TextDelta {
                text: "full reply".into(),
            },
        ]
        .into_iter()
        .enumerate()
        {
            apply_stream_event(
                &mut msgs,
                Some(&mut session),
                &mut start_new,
                &SequencedEvent {
                    seq: seq as u64 + 1,
                    timestamp: String::new(),
                    event,
                },
            );
        }
        msgs.into_iter().map(|m| m.text).collect()
    }

    #[test]
    fn mid_turn_replay_replaces_every_partial_assistant_block() {
        assert_eq!(replay_over_history(Some(1)), ["question", "full reply"]);
    }

    #[test]
    fn repeated_prompt_outside_a_resume_keeps_the_previous_reply() {
        let expected = [
            "question",
            "block 1",
            "block 2",
            "block 3",
            "question",
            "full reply",
        ];
        assert_eq!(replay_over_history(None), expected);
        assert_eq!(replay_over_history(Some(9)), expected);
    }

    #[tokio::test]
    async fn limits_sidebar_conversations_to_15_until_expanded_or_filtered() {
        let cfg = crate::config::AppConfig {
            base_url: "http://127.0.0.1:7890".into(),
            auth_token: "test".into(),
            projects_root: None,
        };
        let client = DaemonClient::new(&cfg).unwrap();
        let mut app = TillrApp::new(
            tokio::runtime::Handle::current(),
            client,
            String::new(),
            None,
            None,
        );
        app.conversations = (0..22)
            .map(|i| ConversationSummary {
                id: format!("c{i}"),
                agent: if i % 2 == 0 {
                    AgentType::Agy
                } else {
                    AgentType::Claude
                },
                title: format!("Chat {i}"),
                cwd: "/home/user/projects/shellgui".into(),
                project_cwd: None,
                updated_at: "2026-12-15T09:00:00Z".into(),
                running: false,
                running_subagents: 0,
                background_tasks: 0,
                automated: false,
            })
            .collect();

        assert_eq!(app.filtered_conversations().len(), 15);
        assert_eq!(app.hidden_conversations_count(), 7);

        // Search bypasses the 15-item limit
        app.sidebar_search = "Chat 20".into();
        assert_eq!(app.filtered_conversations().len(), 1);
        assert_eq!(app.filtered_conversations()[0].id, "c20");
        assert_eq!(app.hidden_conversations_count(), 0);
        app.sidebar_search.clear();

        // Expanding history shows all conversations
        app.show_all_history = true;
        assert_eq!(app.filtered_conversations().len(), 22);
        assert_eq!(app.hidden_conversations_count(), 0);
    }

    #[tokio::test]
    async fn groups_automated_conversations_separately() {
        let cfg = crate::config::AppConfig {
            base_url: "http://127.0.0.1:7890".into(),
            auth_token: "test".into(),
            projects_root: None,
        };
        let client = DaemonClient::new(&cfg).unwrap();
        let mut app = TillrApp::new(
            tokio::runtime::Handle::current(),
            client,
            String::new(),
            None,
            None,
        );
        let mk = |id: String, automated: bool, running: bool| ConversationSummary {
            id,
            agent: AgentType::Claude,
            title: "Probe reply".into(),
            cwd: "/tmp/cap".into(),
            project_cwd: None,
            updated_at: "2026-12-15T09:00:00Z".into(),
            running,
            running_subagents: 0,
            background_tasks: 0,
            automated,
        };
        let mut convs: Vec<_> = (0..17).map(|i| mk(format!("n{i}"), false, false)).collect();
        convs.extend((0..20).map(|i| mk(format!("a{i}"), true, false)));
        convs.push(mk("ar".into(), true, true));
        app.conversations = convs;

        // Automated chats leave the main list and its "older" count; a running one stays.
        assert_eq!(app.automated_count(), 20);
        assert_eq!(app.hidden_conversations_count(), 3);
        assert_eq!(app.visible_normal_count(), 15);
        assert_eq!(app.filtered_conversations().len(), 15);

        // Expanding the group is limited like the main list.
        app.show_automated = true;
        assert_eq!(app.filtered_conversations().len(), 30);
        assert_eq!(app.automated_hidden_count(), 5);
        app.show_all_automated = true;
        assert_eq!(app.filtered_conversations().len(), 35);
        assert_eq!(app.automated_hidden_count(), 0);

        // Search still finds automated chats without expanding the group.
        app.show_automated = false;
        app.show_all_automated = false;
        app.sidebar_search = "probe".into();
        assert!(app.automated_open());
        assert_eq!(app.filtered_conversations().len(), 33);

        // The header does not toggle while the search forces the group open.
        app.toggle_automated_group();
        assert!(!app.show_automated);
        app.sidebar_search.clear();
        app.toggle_automated_group();
        assert!(app.show_automated);
        app.toggle_automated_group();
        assert!(!app.show_automated);

        // No automated chats: the group is hidden.
        app.conversations.retain(|c| !c.automated);
        assert_eq!(app.automated_count(), 0);
    }

    #[tokio::test]
    async fn home_composer_starts_session_and_restores_text_on_failure() {
        let cfg = crate::config::AppConfig {
            base_url: "http://127.0.0.1:7890".into(),
            auth_token: "test".into(),
            projects_root: Some("/home/user/projects".into()),
        };
        let client = DaemonClient::new(&cfg).unwrap();
        let mut app = TillrApp::new(
            tokio::runtime::Handle::current(),
            client,
            "/home/user/projects/other-project".into(),
            Some("/home/user/projects".into()),
            None,
        );
        app.home_agent = AgentType::Claude;
        app.composer = "hello from home".into();

        app.send_composer();
        assert_eq!(app.open_req_id, 1);
        assert!(app.opening_session);
        assert_eq!(
            app.pending_initial_message
                .as_ref()
                .map(|(t, _)| t.as_str()),
            Some("hello from home")
        );

        // If session creation fails, composer text is restored instead of lost
        app.handle_action(AppAction::SessionCreated {
            req_id: 1,
            title: "New".into(),
            result: Err("connection refused".into()),
        });
        assert!(!app.opening_session);
        assert!(app.pending_initial_message.is_none());
        assert_eq!(app.composer, "hello from home");
    }

    #[tokio::test]
    async fn launch_outside_home_and_roots_falls_back_to_projects_root() {
        let cfg = crate::config::AppConfig {
            base_url: "http://127.0.0.1:7890".into(),
            auth_token: "test".into(),
            projects_root: Some("/home/user/projects".into()),
        };
        let client = DaemonClient::new(&cfg).unwrap();
        let app = TillrApp::new(
            tokio::runtime::Handle::current(),
            client,
            "/srv/elsewhere".into(),
            Some("/home/user/projects".into()),
            None,
        );
        assert_eq!(app.active_cwd(), "/home/user/projects");
    }

    async fn general_app(launch: &str, general: Option<&str>) -> TillrApp {
        let cfg = crate::config::AppConfig {
            base_url: "http://127.0.0.1:7890".into(),
            auth_token: "test".into(),
            projects_root: Some("/home/user/projects".into()),
        };
        let client = DaemonClient::new(&cfg).unwrap();
        let mut app = TillrApp::new(
            tokio::runtime::Handle::current(),
            client,
            launch.into(),
            Some("/home/user/projects".into()),
            None,
        );
        app.general_dir = general.map(String::from);
        app.projects = vec![
            ProjectInfo {
                name: "alpha".into(),
                path: "/home/user/projects/alpha".into(),
                pinned: false,
            },
            ProjectInfo {
                name: "beta".into(),
                path: "/home/user/projects/beta".into(),
                pinned: false,
            },
        ];
        app
    }

    const GENERAL: &str = "/home/user/.local/share/helm/General";

    #[tokio::test]
    async fn launch_outside_home_and_root_defaults_to_general() {
        let app = general_app("/srv/elsewhere", Some(GENERAL)).await;
        assert_eq!(app.active_cwd(), GENERAL);
    }

    #[tokio::test]
    async fn launch_under_home_outside_root_is_kept() {
        let home = dirs::home_dir().unwrap();
        let dir = home.join("some-folder").to_string_lossy().to_string();
        let app = general_app(&dir, Some(GENERAL)).await;
        assert_eq!(app.active_cwd(), dir);
    }

    #[tokio::test]
    async fn launch_inside_repo_or_root_keeps_it() {
        let app = general_app("/home/user/projects/alpha", Some(GENERAL)).await;
        assert_eq!(app.active_cwd(), "/home/user/projects/alpha");
        let app = general_app("/home/user/projects", Some(GENERAL)).await;
        assert_eq!(app.active_cwd(), "/home/user/projects");
    }

    #[tokio::test]
    async fn picking_general_sticks() {
        let mut app = general_app("/home/user/projects/alpha", Some(GENERAL)).await;
        app.launch_cwd = GENERAL.into();
        assert_eq!(app.active_cwd(), GENERAL);
    }

    #[tokio::test]
    async fn missing_general_dir_falls_back_to_projects_root() {
        let app = general_app("/srv/elsewhere", None).await;
        assert_eq!(app.active_cwd(), "/home/user/projects");
    }

    #[tokio::test]
    async fn project_entries_put_general_first_and_filter() {
        let app = general_app("/home/user", Some(GENERAL)).await;
        let all = app.project_entries("");
        let names: Vec<_> = all.iter().map(|e| e.name).collect();
        assert_eq!(names, ["General", "alpha", "beta"]);
        assert!(all[0].is_general() && !all[1].is_general());
        let q = app.project_entries("alp");
        assert_eq!(q.len(), 1);
        assert_eq!(q[0].name, "alpha");
        let g = app.project_entries("gener");
        assert_eq!(g.len(), 1);
        assert!(g[0].is_general());
        assert!(app.project_entries("shellgui").is_empty());
        let app = general_app("/srv/elsewhere", None).await;
        assert_eq!(app.project_entries("").len(), 2);
    }

    fn proj(name: &str, pinned: bool) -> ProjectInfo {
        ProjectInfo {
            name: name.into(),
            path: format!("/home/user/projects/{name}"),
            pinned,
        }
    }

    fn conv(cwd: &str, updated_at: &str) -> ConversationSummary {
        ConversationSummary {
            id: format!("{cwd}{updated_at}"),
            agent: AgentType::Claude,
            title: "t".into(),
            cwd: cwd.into(),
            project_cwd: None,
            updated_at: updated_at.into(),
            running: false,
            running_subagents: 0,
            background_tasks: 0,
            automated: false,
        }
    }

    fn order(app: &TillrApp, q: &str) -> Vec<String> {
        app.project_entries(q)
            .iter()
            .map(|e| format!("{}:{:?}", e.name, e.section))
            .collect()
    }

    #[tokio::test]
    async fn entries_are_ordered_general_pinned_recent_other_without_duplicates() {
        let mut app = general_app("/home/user", Some(GENERAL)).await;
        app.projects = vec![
            proj("a", false),
            proj("b", true),
            proj("c", false),
            proj("d", true),
            proj("e", false),
        ];
        app.conversations = vec![
            conv("/home/user/projects/c", "2026-01-02"),
            conv("/home/user/projects/a/sub/dir", "2026-01-03"),
            conv("/home/user/projects/b", "2026-01-09"),
        ];
        assert_eq!(
            order(&app, ""),
            [
                "General:General",
                "b:Pinned",
                "d:Pinned",
                "a:Recent",
                "c:Recent",
                "e:Other"
            ]
        );
        let paths: Vec<_> = app.project_entries("").iter().map(|e| e.path).collect();
        let mut dedup = paths.clone();
        dedup.sort();
        dedup.dedup();
        assert_eq!(paths.len(), dedup.len());
    }

    #[tokio::test]
    async fn worktree_chats_count_and_match_as_their_project() {
        let mut app = general_app("/home/user", None).await;
        app.projects = vec![proj("p0", false), proj("p1", false)];
        let mut chat = conv("/data/worktrees/3f2a", "2026-02-01");
        chat.project_cwd = Some("/home/user/projects/p1".into());
        app.conversations = vec![chat];
        assert_eq!(order(&app, "")[0], "p1:Recent");
        app.sidebar_search = "projects/p1".into();
        assert_eq!(app.matched_conversations().len(), 1);
    }

    #[tokio::test]
    async fn recent_is_capped_and_ignores_prefix_siblings() {
        let mut app = general_app("/home/user", None).await;
        app.projects = (0..8).map(|i| proj(&format!("p{i}"), false)).collect();
        app.conversations = (0..8)
            .map(|i| {
                conv(
                    &format!("/home/user/projects/p{i}"),
                    &format!("2026-01-0{i}"),
                )
            })
            .collect();
        // Sibling sharing a name prefix must not count for "p1".
        app.conversations
            .push(conv("/home/user/projects/p1-extra", "2026-02-01"));
        let o = order(&app, "");
        assert_eq!(
            &o[..5],
            [
                "p7:Recent",
                "p6:Recent",
                "p5:Recent",
                "p4:Recent",
                "p3:Recent"
            ]
        );
        assert!(o[5..].iter().all(|e| e.ends_with(":Other")));
        assert_eq!(o.len(), 8);
    }

    #[tokio::test]
    async fn filtering_keeps_sections_stable() {
        let mut app = general_app("/home/user", Some(GENERAL)).await;
        app.projects = vec![proj("a1", false), proj("a2", true), proj("b1", false)];
        app.conversations = vec![conv("/home/user/projects/b1", "2026-01-01")];
        assert_eq!(order(&app, "1"), ["b1:Recent", "a1:Other"]);
        assert_eq!(order(&app, "2"), ["a2:Pinned"]);
        assert_eq!(order(&app, "gener"), ["General:General"]);
    }

    #[test]
    fn section_headers() {
        use ProjectSection::*;
        assert_eq!(section_header(None, General), None);
        assert_eq!(section_header(Some(General), Pinned), Some("Pinned"));
        assert_eq!(section_header(Some(Pinned), Pinned), None);
        assert_eq!(section_header(Some(Pinned), Recent), Some("Recent"));
        assert_eq!(section_header(Some(Recent), Other), Some("All projects"));
        assert_eq!(section_header(Some(General), Other), None);
        assert_eq!(section_header(None, Other), None);
    }

    #[test]
    fn project_without_pinned_field_deserialises_to_unpinned() {
        let p: ProjectInfo = serde_json::from_str(r#"{"name":"a","path":"/x/a"}"#).unwrap();
        assert!(!p.pinned);
        let p: ProjectInfo =
            serde_json::from_str(r#"{"name":"a","path":"/x/a","pinned":true}"#).unwrap();
        assert!(p.pinned);
    }

    #[tokio::test]
    async fn modal_selection_follows_project_across_reorder() {
        let mut app = general_app("/home/user", None).await;
        app.projects = vec![proj("a", false), proj("b", false), proj("c", false)];
        let target = "/home/user/projects/c";
        let idx = |app: &TillrApp| {
            app.project_entries("")
                .iter()
                .position(|e| e.path == target)
                .unwrap()
        };
        assert_eq!(idx(&app), 2);
        // Pinning c moves it to the top; the path is the stable key.
        app.projects[2].pinned = true;
        assert_eq!(idx(&app), 0);
    }

    #[tokio::test]
    async fn new_chat_modal_preselects_general() {
        let mut app = general_app("/home/user", Some(GENERAL)).await;
        app.open_new_chat_modal();
        let Some(Modal::NewChat(m)) = &app.modal else {
            panic!("expected NewChat modal");
        };
        assert_eq!(m.project_idx, 0);
        let mut app = general_app("/home/user/projects/beta", Some(GENERAL)).await;
        app.open_new_chat_modal();
        let Some(Modal::NewChat(m)) = &app.modal else {
            panic!("expected NewChat modal");
        };
        assert_eq!(m.project_idx, 2);
    }

    #[tokio::test]
    async fn chat_follows_bottom_until_user_scrolls_up() {
        let cfg = crate::config::AppConfig {
            base_url: "http://127.0.0.1:7890".into(),
            auth_token: "test".into(),
            projects_root: None,
        };
        let client = DaemonClient::new(&cfg).unwrap();
        let rt = tokio::runtime::Handle::current();
        let mut app = TillrApp::new(rt, client, "/tmp".into(), None, None);

        app.update_chat_scroll(100.0, 100.0);
        app.update_chat_scroll(100.0, 180.0);
        assert!(app.chat_stick_to_bottom, "growing content keeps following");
        app.update_chat_scroll(180.0, 180.0);
        app.update_chat_scroll(177.0, 180.0);
        assert!(!app.chat_stick_to_bottom, "a small upward scroll detaches");
        app.update_chat_scroll(120.0, 180.0);
        app.update_chat_scroll(120.0, 400.0);
        assert!(!app.chat_stick_to_bottom, "new content does not re-attach");
        app.update_chat_scroll(400.0, 400.0);
        assert!(app.chat_stick_to_bottom, "reaching the end re-attaches");
        app.update_chat_scroll(50.0, 50.0);
        assert!(
            app.chat_stick_to_bottom,
            "shrinking content keeps following"
        );
    }

    #[tokio::test]
    async fn force_bottom_frames_set_on_open_decrement_and_cancel_on_scroll_up() {
        let cfg = crate::config::AppConfig {
            base_url: "http://127.0.0.1:7890".into(),
            auth_token: "test".into(),
            projects_root: None,
        };
        let client = DaemonClient::new(&cfg).unwrap();
        let mut app = TillrApp::new(
            tokio::runtime::Handle::current(),
            client,
            String::new(),
            None,
            None,
        );
        let conv = ConversationSummary {
            id: "c1".into(),
            agent: AgentType::Claude,
            title: "t".into(),
            cwd: "/tmp".into(),
            project_cwd: None,
            updated_at: "2026-12-15T09:00:00Z".into(),
            running: false,
            running_subagents: 0,
            background_tasks: 0,
            automated: false,
        };
        app.open_conversation(&conv);
        assert_eq!(app.force_bottom_frames, 4, "opening a chat arms the re-pin");

        app.scroll_to_bottom = false;
        assert!(app.tick_force_bottom(false));
        assert_eq!(app.force_bottom_frames, 3);
        assert!(app.scroll_to_bottom, "tick requests a bottom scroll");

        app.scroll_to_bottom = false;
        assert!(!app.tick_force_bottom(true), "upward scroll cancels");
        assert_eq!(app.force_bottom_frames, 0);
        assert!(!app.scroll_to_bottom);

        app.force_bottom_frames = 1;
        assert!(app.tick_force_bottom(false));
        assert!(
            !app.tick_force_bottom(false),
            "re-pin ends after its frames"
        );
    }

    #[tokio::test]
    async fn subagents_replace_and_clear_on_chat_switch() {
        let cfg = crate::config::AppConfig {
            base_url: "http://127.0.0.1:7890".into(),
            auth_token: "test".into(),
            projects_root: Some("/home/user/projects".into()),
        };
        let client = DaemonClient::new(&cfg).unwrap();
        let mut app = TillrApp::new(
            tokio::runtime::Handle::current(),
            client,
            "/home/user/projects/shellgui".into(),
            Some("/home/user/projects".into()),
            None,
        );
        app.active_session = Some(ActiveSession {
            session_id: "s1".into(),
            agent: AgentType::Claude,
            cwd: "/home/user/projects/shellgui".into(),
            project_cwd: None,
            conversation_id: None,
            title: "Test".into(),
            status: SessionStatus::Running,
            model: None,
            chrome: false,
            effort: None,
            disable_skills: false,
            disabled_skill_ids: None,
            safe_mode: false,
            enabled_mcps: None,
            billing_mode: None,
            last_seq: 1,
            resume_user_seq: None,
        });
        let sub = |id: &str, status| SubagentInfo {
            id: id.into(),
            name: id.into(),
            status,
            kind: None,
            engine: None,
            tool_use_id: None,
            activity: None,
            tool_count: None,
            recent_tools: Vec::new(),
            branch: None,
            changed_files: Vec::new(),
            summary: None,
            error: None,
            started_at: "2026-01-01T00:00:00Z".into(),
            ended_at: None,
        };
        let send = |app: &mut TillrApp, seq, list| {
            app.handle_stream_signal(StreamSignal::Event {
                session_id: "s1".into(),
                event: SequencedEvent {
                    seq,
                    timestamp: String::new(),
                    event: StreamEventPayload::SubagentsUpdated { subagents: list },
                },
            });
        };
        send(
            &mut app,
            2,
            vec![
                sub("a", SubagentStatus::Running),
                sub("b", SubagentStatus::Done),
            ],
        );
        assert_eq!(app.subagents.len(), 2);
        assert!(app.messages.is_empty());
        send(&mut app, 3, vec![sub("c", SubagentStatus::Running)]);
        assert_eq!(app.subagents.len(), 1);
        assert_eq!(app.subagents[0].id, "c");
        send(&mut app, 4, vec![]);
        assert!(app.subagents.is_empty());

        send(&mut app, 5, vec![sub("d", SubagentStatus::Running)]);
        app.handle_stream_signal(StreamSignal::Disconnected {
            session_id: "s1".into(),
            reason: "daemon restarted".into(),
        });
        assert!(app.subagents.is_empty());

        send(&mut app, 6, vec![sub("e", SubagentStatus::Running)]);
        app.expanded_activity_ids.insert("e".into());
        app.new_chat_here();
        assert!(app.subagents.is_empty());
        assert!(!app.activity_panel_expanded);
        assert!(app.expanded_activity_ids.is_empty());
    }

    #[tokio::test]
    async fn activity_panel_auto_collapse_respects_manual_toggle_and_resets_on_new_batch() {
        let cfg = crate::config::AppConfig {
            base_url: "http://127.0.0.1:1".into(),
            auth_token: "test".into(),
            projects_root: None,
        };
        let client = DaemonClient::new(&cfg).unwrap();
        let mut app = TillrApp::new(
            tokio::runtime::Handle::current(),
            client,
            "/tmp".into(),
            None,
            None,
        );
        let sub = |id: &str, status| SubagentInfo {
            id: id.into(),
            name: id.into(),
            status,
            kind: Some(ActivityKind::Subagent),
            engine: None,
            tool_use_id: None,
            activity: None,
            tool_count: None,
            recent_tools: Vec::new(),
            branch: None,
            changed_files: Vec::new(),
            summary: None,
            error: None,
            started_at: "2026-01-01T00:00:00Z".into(),
            ended_at: None,
        };

        // Initially collapsed
        assert!(!app.activity_panel_expanded);
        // 0 -> 1 running does NOT auto-expand
        app.set_subagents(vec![sub("a", SubagentStatus::Running)]);
        assert!(!app.activity_panel_expanded);
        // Manual expand is respected during the same running batch
        app.activity_panel_expanded = true;
        app.set_subagents(vec![
            sub("a", SubagentStatus::Running),
            sub("b", SubagentStatus::Running),
        ]);
        assert!(app.activity_panel_expanded);
        // 2 -> 0 auto-collapses a manually opened panel
        app.set_subagents(vec![sub("a", SubagentStatus::Done)]);
        assert!(!app.activity_panel_expanded);
        // Manual expand while idle stays until next batch finish
        app.activity_panel_expanded = true;
        app.set_subagents(vec![sub("a", SubagentStatus::Done)]);
        assert!(app.activity_panel_expanded);
        // New running batch (0 -> 1) stays collapsed and does NOT auto-expand
        app.activity_panel_expanded = false;
        app.set_subagents(vec![sub("c", SubagentStatus::Running)]);
        assert!(!app.activity_panel_expanded);
    }

    #[tokio::test]
    async fn finished_subagents_remain_collapsed_after_turn_complete_and_idle() {
        let cfg = crate::config::AppConfig {
            base_url: "http://127.0.0.1:9".into(),
            auth_token: "tok".into(),
            projects_root: Some("/tmp".into()),
        };
        let client = DaemonClient::new(&cfg).unwrap();
        let mut app = TillrApp::new(
            tokio::runtime::Handle::current(),
            client,
            "/tmp".into(),
            Some("/tmp".into()),
            None,
        );
        app.active_session = Some(ActiveSession {
            session_id: "s1".into(),
            agent: AgentType::Claude,
            cwd: "/tmp".into(),
            project_cwd: None,
            conversation_id: Some("c1".into()),
            title: "t".into(),
            status: SessionStatus::Running,
            model: None,
            chrome: false,
            effort: None,
            disable_skills: false,
            disabled_skill_ids: None,
            safe_mode: false,
            enabled_mcps: None,
            billing_mode: None,
            last_seq: 1,
            resume_user_seq: None,
        });
        let sub = SubagentInfo {
            id: "sa-1".into(),
            name: "Explore".into(),
            status: SubagentStatus::Done,
            kind: Some(ActivityKind::Subagent),
            engine: None,
            tool_use_id: None,
            activity: None,
            tool_count: None,
            recent_tools: Vec::new(),
            branch: None,
            changed_files: Vec::new(),
            summary: Some("Done".into()),
            error: None,
            started_at: "2026-01-01T00:00:00Z".into(),
            ended_at: Some("2026-01-01T00:00:05Z".into()),
        };

        app.set_subagents(vec![sub.clone()]);
        app.activity_panel_expanded = true;

        app.handle_stream_signal(StreamSignal::Event {
            session_id: "s1".into(),
            event: SequencedEvent {
                seq: 2,
                timestamp: "2026-01-01T00:00:06Z".into(),
                event: StreamEventPayload::TurnComplete {
                    conversation_id: Some("c1".into()),
                    cost_usd: None,
                    usage: None,
                },
            },
        });
        assert_eq!(app.subagents.len(), 1);
        assert_eq!(app.subagents[0].id, "sa-1");
        assert!(!app.activity_panel_expanded);

        app.activity_panel_expanded = true;
        app.handle_stream_signal(StreamSignal::Event {
            session_id: "s1".into(),
            event: SequencedEvent {
                seq: 3,
                timestamp: "2026-01-01T00:00:07Z".into(),
                event: StreamEventPayload::StatusChange {
                    status: SessionStatus::Idle,
                },
            },
        });
        assert_eq!(app.subagents.len(), 1);
        assert!(!app.activity_panel_expanded);

        app.send_text_and_images("next prompt".into(), None);
        assert!(app.subagents.is_empty());
        assert!(!app.activity_panel_expanded);
    }

    #[test]
    fn child_tool_use_appends_without_part_and_dedups_and_updates_result() {
        let mk_ev = |seq, event| SequencedEvent {
            seq,
            timestamp: "2026-01-01T00:00:00Z".into(),
            event,
        };
        let mut msgs = Vec::new();
        let mut start_new = true;
        apply_stream_event(
            &mut msgs,
            None,
            &mut start_new,
            &mk_ev(
                1,
                StreamEventPayload::ToolUse {
                    id: "parent".into(),
                    name: "Agent".into(),
                    input: serde_json::json!({ "description": "Explore" }),
                    parent_tool_use_id: None,
                },
            ),
        );
        apply_stream_event(
            &mut msgs,
            None,
            &mut start_new,
            &mk_ev(
                2,
                StreamEventPayload::ToolUse {
                    id: "child-1".into(),
                    name: "Read".into(),
                    input: serde_json::json!({ "path": "a.rs" }),
                    parent_tool_use_id: Some("parent".into()),
                },
            ),
        );
        // Duplicate child tool_use is ignored
        apply_stream_event(
            &mut msgs,
            None,
            &mut start_new,
            &mk_ev(
                3,
                StreamEventPayload::ToolUse {
                    id: "child-1".into(),
                    name: "Read".into(),
                    input: serde_json::json!({ "path": "a.rs" }),
                    parent_tool_use_id: Some("parent".into()),
                },
            ),
        );
        apply_stream_event(
            &mut msgs,
            None,
            &mut start_new,
            &mk_ev(
                4,
                StreamEventPayload::ToolResult {
                    id: "child-1".into(),
                    output: "file contents".into(),
                    is_error: Some(false),
                    parent_tool_use_id: Some("parent".into()),
                },
            ),
        );

        let tools = msgs[0].tool_calls.as_ref().unwrap();
        assert_eq!(tools.len(), 2);
        assert_eq!(tools[1].id, "child-1");
        assert_eq!(tools[1].parent_tool_use_id.as_deref(), Some("parent"));
        assert_eq!(tools[1].status, ToolStatus::Done);
        assert_eq!(tools[1].output.as_deref(), Some("file contents"));

        let parts = msgs[0].parts.as_ref().unwrap();
        assert_eq!(parts.len(), 1);
        assert_eq!(
            parts[0],
            MessagePart::Tool {
                tool_id: "parent".into()
            }
        );
    }

    #[tokio::test]
    async fn delegation_events_reduce_and_clear_like_subagents() {
        let cfg = crate::config::AppConfig {
            base_url: "http://127.0.0.1:1".into(),
            auth_token: "test".into(),
            projects_root: None,
        };
        let client = DaemonClient::new(&cfg).unwrap();
        let mut app = TillrApp::new(
            tokio::runtime::Handle::current(),
            client,
            "/tmp".into(),
            None,
            None,
        );
        app.active_session = Some(ActiveSession {
            session_id: "s1".into(),
            agent: AgentType::Claude,
            cwd: "/tmp".into(),
            project_cwd: None,
            conversation_id: None,
            title: "Test".into(),
            status: SessionStatus::Running,
            model: None,
            chrome: false,
            effort: None,
            disable_skills: false,
            disabled_skill_ids: None,
            safe_mode: false,
            enabled_mcps: None,
            billing_mode: None,
            last_seq: 0,
            resume_user_seq: None,
        });
        let send = |app: &mut TillrApp, seq, event| {
            app.handle_stream_signal(StreamSignal::Event {
                session_id: "s1".into(),
                event: SequencedEvent {
                    seq,
                    timestamp: String::new(),
                    event,
                },
            });
        };
        let started = StreamEventPayload::DelegationStarted {
            delegation_id: "d1".into(),
            agent: AgentType::Codex,
            task: "Add tests".into(),
            branch: "helm/delegate-d1".into(),
            worktree_path: "/wt/d1".into(),
            started_at: "2026-12-21T10:00:00.000Z".into(),
        };
        send(&mut app, 1, started.clone());
        send(&mut app, 2, started);
        assert_eq!(app.delegations.len(), 1);
        assert_eq!(
            app.delegations[0].phase,
            crate::delegation::DelegationPhase::Running
        );
        send(
            &mut app,
            3,
            StreamEventPayload::DelegationProgress {
                delegation_id: "d1".into(),
                activity: "running vitest".into(),
            },
        );
        assert_eq!(
            app.delegations[0].activity.as_deref(),
            Some("running vitest")
        );
        send(
            &mut app,
            4,
            StreamEventPayload::DelegationFinished {
                delegation_id: "d1".into(),
                status: DelegationStatus::Done,
                summary: Some("added tests".into()),
                error: None,
                changed_files: vec!["a.ts".into()],
                ended_at: "2026-12-21T10:03:10.000Z".into(),
            },
        );
        assert_eq!(
            app.delegations[0].phase,
            crate::delegation::DelegationPhase::Done
        );
        assert_eq!(app.delegations[0].summary.as_deref(), Some("added tests"));

        // Cancel result is surfaced inline on the card.
        app.handle_action(AppAction::DelegationCancelled {
            session_id: "s1".into(),
            delegation_id: "d1".into(),
            result: Err("network down".into()),
        });
        assert_eq!(
            app.delegation_cancel_error,
            Some(("d1".into(), "network down".into()))
        );
        app.handle_action(AppAction::DelegationCancelled {
            session_id: "s1".into(),
            delegation_id: "d1".into(),
            result: Ok(true),
        });
        assert!(app.delegation_cancel_pending.is_none());

        // A late cancel response for another session is ignored.
        app.handle_action(AppAction::DelegationCancelled {
            session_id: "other".into(),
            delegation_id: "d1".into(),
            result: Err("stale".into()),
        });
        assert!(app.delegation_cancel_error.is_none());

        app.handle_stream_signal(StreamSignal::Disconnected {
            session_id: "s1".into(),
            reason: "daemon restarted".into(),
        });
        assert!(app.delegations.is_empty());
        assert!(app.delegation_cancel_error.is_none());

        send(
            &mut app,
            5,
            StreamEventPayload::DelegationStarted {
                delegation_id: "d2".into(),
                agent: AgentType::Claude,
                task: "Review".into(),
                branch: "helm/delegate-d2".into(),
                worktree_path: "/wt/d2".into(),
                started_at: "2026-12-21T10:01:00.000Z".into(),
            },
        );
        send(
            &mut app,
            6,
            StreamEventPayload::Rewound {
                seq: 4,
                conversation_rewound: true,
            },
        );
        assert!(app.delegations.is_empty());
    }

    #[tokio::test]
    async fn approval_cards_follow_stream_and_clear_on_reset() {
        let mut app = interrupted_test_app(None);
        let send = |app: &mut TillrApp, seq, event| {
            app.handle_stream_signal(StreamSignal::Event {
                session_id: "s1".into(),
                event: SequencedEvent {
                    seq,
                    timestamp: String::new(),
                    event,
                },
            });
        };
        let requested = |id: &str| StreamEventPayload::ApprovalRequested {
            request_id: id.into(),
            action: "run".into(),
            details: None,
            tool: Some("Bash".into()),
            session_grantable: None,
            preview: Some("rm -rf build".into()),
        };
        send(&mut app, 12, requested("r1"));
        assert_eq!(app.approvals.pending.len(), 1);
        assert_eq!(
            app.approvals.pending[0].preview.as_deref(),
            Some("rm -rf build")
        );
        // Replay of the same seq is dropped by the seq guard; a repeat with a new seq dedups.
        send(&mut app, 13, requested("r1"));
        assert_eq!(app.approvals.pending.len(), 1);
        send(&mut app, 14, requested("r2"));
        assert_eq!(app.approvals.pending.len(), 2);
        assert_eq!(app.approvals.current().unwrap().request_id, "r1");

        send(
            &mut app,
            15,
            StreamEventPayload::McpRequestResolved {
                request_id: "r1".into(),
                outcome: crate::protocol::McpOutcome::Cancelled,
                answer: None,
                reason: None,
                scope: None,
            },
        );
        assert_eq!(app.approvals.pending.len(), 1);
        assert_eq!(
            app.rewind.notices.last().map(|n| n.text.as_str()),
            Some("Bash · cancelled")
        );
        // A replayed request after resolution is not resurrected.
        send(&mut app, 16, requested("r1"));
        assert_eq!(app.approvals.pending.len(), 1);
        assert_eq!(app.approvals.current().unwrap().request_id, "r2");

        send(
            &mut app,
            17,
            StreamEventPayload::Rewound {
                seq: 1,
                conversation_rewound: false,
            },
        );
        assert!(app.approvals.pending.is_empty());

        send(&mut app, 18, requested("r3"));
        app.handle_stream_signal(StreamSignal::Disconnected {
            session_id: "s1".into(),
            reason: "gone".into(),
        });
        assert!(app.approvals.pending.is_empty());

        send(&mut app, 19, requested("r4"));
        app.handle_stream_signal(StreamSignal::SessionLost {
            session_id: "s1".into(),
            reason: "gone".into(),
        });
        assert!(app.approvals.pending.is_empty());

        app.approvals.apply(&requested("r5"), 30);
        app.new_chat_here();
        assert!(app.approvals.pending.is_empty());
    }

    #[tokio::test]
    async fn question_cards_follow_stream_answer_and_clear() {
        let mut app = interrupted_test_app(None);
        let send = |app: &mut TillrApp, seq, event| {
            app.handle_stream_signal(StreamSignal::Event {
                session_id: "s1".into(),
                event: SequencedEvent {
                    seq,
                    timestamp: String::new(),
                    event,
                },
            });
        };
        send(
            &mut app,
            3,
            StreamEventPayload::UserQuestion {
                request_id: "q1".into(),
                question: "Pick".into(),
                options: Some(vec!["A".into(), "B".into()]),
                multi_select: false,
                question_index: None,
                question_total: None,
            },
        );
        assert_eq!(app.questions.pending.len(), 1);
        // Empty answers are not dispatched.
        app.answer_question("  ".into());
        assert!(app.questions.submitting.is_none());
        app.questions.submitting = Some("q1".into());
        app.handle_action(AppAction::QuestionAnswered {
            session_id: "other".into(),
            request_id: "q1".into(),
            result: Ok(true),
        });
        assert_eq!(app.questions.pending.len(), 1);
        app.handle_action(AppAction::QuestionAnswered {
            session_id: "s1".into(),
            request_id: "q1".into(),
            result: Err("boom".into()),
        });
        assert!(app.questions.submitting.is_none());
        assert!(app.questions.error.is_some());
        app.handle_action(AppAction::QuestionAnswered {
            session_id: "s1".into(),
            request_id: "q1".into(),
            result: Ok(false),
        });
        assert!(app.questions.pending.is_empty());
        assert!(app.questions.error.is_none());
        // Resolved elsewhere closes the card; rewind clears everything.
        send(
            &mut app,
            4,
            StreamEventPayload::UserQuestion {
                request_id: "q2".into(),
                question: "Again".into(),
                options: None,
                multi_select: false,
                question_index: None,
                question_total: None,
            },
        );
        send(
            &mut app,
            5,
            StreamEventPayload::McpRequestResolved {
                request_id: "q2".into(),
                outcome: Default::default(),
                answer: Some("x".into()),
                reason: None,
                scope: None,
            },
        );
        assert!(app.questions.pending.is_empty());
    }

    #[tokio::test]
    async fn approval_answer_results_close_or_report() {
        let mut app = interrupted_test_app(None);
        app.approvals.apply(
            &StreamEventPayload::ApprovalRequested {
                request_id: "r1".into(),
                action: "run".into(),
                details: None,
                tool: Some("Bash".into()),
                session_grantable: None,
                preview: None,
            },
            1,
        );
        app.approvals.submitting = Some("r1".into());
        // Stale response from another session is ignored.
        app.handle_action(AppAction::ApprovalAnswered {
            session_id: "other".into(),
            request_id: "r1".into(),
            result: Ok(false),
        });
        assert_eq!(app.approvals.pending.len(), 1);
        app.handle_action(AppAction::ApprovalAnswered {
            session_id: "s1".into(),
            request_id: "r1".into(),
            result: Err("HTTP 500: boom".into()),
        });
        assert!(app.approvals.submitting.is_none());
        assert!(app.approvals.error.is_some());
        app.handle_action(AppAction::ApprovalAnswered {
            session_id: "s1".into(),
            request_id: "r1".into(),
            result: Ok(false),
        });
        assert!(app.approvals.pending.is_empty());
        assert!(app.approvals.error.is_none());
        assert_eq!(
            app.rewind.notices.last().map(|n| n.text.as_str()),
            Some("Bash · already resolved")
        );
    }

    fn pending_request(app: &mut TillrApp, id: &str, seq: u64) {
        app.approvals.apply(
            &StreamEventPayload::ApprovalRequested {
                request_id: id.into(),
                action: "run".into(),
                details: None,
                tool: Some("Bash".into()),
                session_grantable: None,
                preview: None,
            },
            seq,
        );
    }

    #[tokio::test]
    async fn answer_approval_sets_submitting_and_guards_double_submit() {
        let mut app = interrupted_test_app(None);
        pending_request(&mut app, "r1", 1);
        pending_request(&mut app, "r2", 2);
        app.answer_approval(crate::approval::Decision::Approve);
        assert_eq!(app.approvals.submitting.as_deref(), Some("r1"));
        // A second click while in flight must not switch to another request.
        app.answer_approval(crate::approval::Decision::Deny);
        assert_eq!(app.approvals.submitting.as_deref(), Some("r1"));
    }

    #[tokio::test]
    async fn answer_approval_returns_early_without_session_or_request() {
        let mut app = interrupted_test_app(None);
        pending_request(&mut app, "r1", 1);
        app.active_session = None;
        app.answer_approval(crate::approval::Decision::Approve);
        assert!(app.approvals.submitting.is_none());
        let mut app = interrupted_test_app(None);
        app.answer_approval(crate::approval::Decision::Approve);
        assert!(app.approvals.submitting.is_none());
    }

    #[tokio::test]
    async fn answer_approval_closes_locally_on_success_and_keeps_summary() {
        let mut app = interrupted_test_app(None);
        pending_request(&mut app, "r1", 1);
        app.answer_approval(crate::approval::Decision::Approve);
        app.handle_action(AppAction::ApprovalAnswered {
            session_id: "s1".into(),
            request_id: "r1".into(),
            result: Ok(true),
        });
        assert!(app.approvals.pending.is_empty());
        assert!(app.approvals.submitting.is_none());
        app.handle_stream_signal(StreamSignal::Event {
            session_id: "s1".into(),
            event: SequencedEvent {
                seq: 50,
                timestamp: String::new(),
                event: StreamEventPayload::McpRequestResolved {
                    request_id: "r1".into(),
                    outcome: crate::protocol::McpOutcome::Denied,
                    answer: None,
                    reason: None,
                    scope: None,
                },
            },
        });
        assert_eq!(
            app.rewind.notices.last().map(|n| n.text.as_str()),
            Some("Bash · denied")
        );
    }

    #[tokio::test]
    async fn answer_approval_failure_sets_error_and_reenables() {
        let mut app = interrupted_test_app(None);
        pending_request(&mut app, "r1", 1);
        app.answer_approval(crate::approval::Decision::Deny);
        app.handle_action(AppAction::ApprovalAnswered {
            session_id: "s1".into(),
            request_id: "r1".into(),
            result: Err("HTTP 500: boom".into()),
        });
        assert!(app.approvals.submitting.is_none());
        assert_eq!(app.approvals.pending.len(), 1);
        assert_eq!(
            app.approvals.error.as_ref().map(|(_, e)| e.as_str()),
            Some("HTTP 500: boom")
        );
    }

    fn interrupted_test_app(conversation_id: Option<&str>) -> TillrApp {
        let cfg = crate::config::AppConfig {
            base_url: "http://127.0.0.1:1".into(),
            auth_token: "test".into(),
            projects_root: Some("/home/user/projects".into()),
        };
        let client = DaemonClient::new(&cfg).unwrap();
        let mut app = TillrApp::new(
            tokio::runtime::Handle::current(),
            client,
            "/home/user/projects/shellgui".into(),
            Some("/home/user/projects".into()),
            None,
        );
        app.active_session = Some(ActiveSession {
            session_id: "s1".into(),
            agent: AgentType::Claude,
            cwd: "/home/user/projects/shellgui".into(),
            project_cwd: None,
            conversation_id: conversation_id.map(str::to_string),
            title: "Test".into(),
            status: SessionStatus::Running,
            model: None,
            chrome: false,
            effort: None,
            disable_skills: false,
            disabled_skill_ids: None,
            safe_mode: false,
            enabled_mcps: None,
            billing_mode: None,
            last_seq: 1,
            resume_user_seq: None,
        });
        app
    }

    fn push_event(app: &mut TillrApp, seq: u64, event: StreamEventPayload) {
        app.handle_stream_signal(StreamSignal::Event {
            session_id: "s1".into(),
            event: SequencedEvent {
                seq,
                timestamp: String::new(),
                event,
            },
        });
    }

    fn browser_event(site: &str) -> StreamEventPayload {
        StreamEventPayload::BrowserStatus {
            browser: SessionBrowserStatus {
                available: true,
                enabled: true,
                connected: true,
                active: Some(BrowserActivity {
                    site: Some(site.into()),
                }),
                ..Default::default()
            },
        }
    }

    #[tokio::test]
    async fn browser_status_follows_the_stream_and_the_open_chat() {
        let mut app = interrupted_test_app(None);
        let messages = app.messages.len();
        push_event(&mut app, 2, browser_event("example.com"));
        assert!(app.session_browser().is_some_and(|s| s.active.is_some()));
        assert_eq!(app.messages.len(), messages);
        app.active_session.as_mut().unwrap().session_id = "s2".into();
        assert!(app.session_browser().is_none());
    }

    #[tokio::test]
    async fn browser_status_is_dropped_when_the_stream_ends() {
        let mut app = interrupted_test_app(None);
        push_event(&mut app, 2, browser_event("example.com"));
        app.handle_stream_signal(StreamSignal::SessionLost {
            session_id: "s1".into(),
            reason: "gone".into(),
        });
        assert!(app.session_browser().is_none());
    }

    fn interruption_event() -> StreamEventPayload {
        StreamEventPayload::TurnInterrupted {
            reason: InterruptionReason::ProcessExit,
            at: "2026-01-01T00:00:00Z".into(),
        }
    }

    #[tokio::test]
    async fn interrupted_event_sets_the_notice_and_a_new_turn_clears_it() {
        let mut app = interrupted_test_app(None);
        push_event(
            &mut app,
            2,
            StreamEventPayload::StatusChange {
                status: SessionStatus::Idle,
            },
        );
        push_event(&mut app, 3, interruption_event());
        assert_eq!(
            app.interrupted.as_ref().map(|i| i.reason),
            Some(InterruptionReason::ProcessExit)
        );
        assert_eq!(
            app.active_session.as_ref().unwrap().status,
            SessionStatus::Idle
        );
        // A replayed stale event followed by a newer turn must not leave a notice behind.
        push_event(
            &mut app,
            4,
            StreamEventPayload::UserMessage {
                text: "go".into(),
                images: None,
                source: None,
            },
        );
        assert!(app.interrupted.is_none());
        push_event(&mut app, 5, interruption_event());
        push_event(
            &mut app,
            6,
            StreamEventPayload::StatusChange {
                status: SessionStatus::Running,
            },
        );
        assert!(app.interrupted.is_none());
    }

    #[tokio::test]
    async fn resume_sends_continue_keeps_draft_and_ignores_repeats() {
        let mut app = interrupted_test_app(None);
        app.active_session.as_mut().unwrap().status = SessionStatus::Idle;
        app.interrupted = Some(TurnInterruption {
            reason: InterruptionReason::DaemonRestart,
            at: "x".into(),
        });
        app.composer = "my draft".into();
        app.resume_interrupted();
        app.resume_interrupted();
        assert_eq!(app.composer, "my draft");
        assert!(app.interrupted.is_none());
        let users: Vec<_> = app
            .messages
            .iter()
            .filter(|m| m.role == MessageRole::User)
            .collect();
        assert_eq!(users.len(), 1);
        assert_eq!(users[0].text, RESUME_PROMPT);
        assert_eq!(
            app.active_session.as_ref().unwrap().status,
            SessionStatus::Running
        );
    }

    #[tokio::test]
    async fn failed_send_brings_the_notice_back() {
        let mut app = interrupted_test_app(None);
        app.active_session.as_mut().unwrap().status = SessionStatus::Idle;
        app.interrupted = Some(TurnInterruption {
            reason: InterruptionReason::ProcessExit,
            at: "x".into(),
        });
        app.resume_interrupted();
        assert!(app.interrupted.is_none());
        app.handle_action(AppAction::MessageSent(Err("connection refused".into())));
        assert!(app.interrupted.is_some());
        app.resume_interrupted();
        app.handle_action(AppAction::MessageSent(Ok(())));
        assert!(app.interrupted.is_none());
    }

    fn user_message(text: &str) -> ChatMessage {
        ChatMessage {
            id: "m1".into(),
            role: MessageRole::User,
            text: text.into(),
            images: None,
            thinking: None,
            tool_calls: None,
            parts: None,
            question_options: None,
            usage: None,
            created_at: String::new(),
            source: None,
        }
    }

    #[tokio::test]
    async fn rejected_credentials_do_not_reopen_or_wipe_the_transcript() {
        let mut app = interrupted_test_app(Some("conv-1"));
        app.messages.push(user_message("hello"));
        app.composer = "draft".into();
        app.handle_stream_signal(StreamSignal::Disconnected {
            session_id: "s1".into(),
            reason: "Daemon rejected stream: 401 Unauthorized".into(),
        });
        assert!(!app.opening_session);
        assert!(app.lost_reopen.is_none());
        assert_eq!(app.messages.len(), 1);
        assert_eq!(app.composer, "draft");
        assert!(app.active_session.is_some());
    }

    #[tokio::test]
    async fn lost_session_keeps_transcript_and_draft_until_the_reopen_succeeds() {
        let mut app = interrupted_test_app(Some("conv-1"));
        app.messages.push(user_message("hello"));
        app.composer = "draft".into();
        app.handle_stream_signal(StreamSignal::SessionLost {
            session_id: "s1".into(),
            reason: "session not found".into(),
        });
        assert!(app.opening_session);
        assert_eq!(app.messages.len(), 1);
        assert_eq!(app.composer, "draft");
        assert!(app.active_session.is_some());
        let req_id = app.open_req_id;
        // The reloaded history replaces the old transcript instead of stacking on it.
        app.handle_action(AppAction::HistoryLoaded {
            req_id,
            result: Ok(vec![user_message("hello"), user_message("from history")]),
        });
        assert_eq!(app.messages.len(), 2);
        app.handle_action(AppAction::SessionCreated {
            req_id,
            title: "Test".into(),
            result: Ok(serde_json::from_str(
                r#"{"sessionId":"s2","agent":"claude","cwd":"/tmp","conversationId":"conv-1","status":"idle"}"#,
            )
            .unwrap()),
        });
        assert_eq!(app.active_session.as_ref().unwrap().session_id, "s2");
        assert_eq!(app.composer, "draft");
    }

    #[tokio::test]
    async fn lost_session_reopens_the_conversation_and_retries_a_bounded_number_of_times() {
        let mut app = interrupted_test_app(Some("conv-1"));
        app.handle_stream_signal(StreamSignal::SessionLost {
            session_id: "s1".into(),
            reason: "session not found".into(),
        });
        assert!(app.opening_session);
        let mut attempts = 1;
        while app.schedule_reopen_retry() {
            attempts += 1;
        }
        assert_eq!(attempts, MAX_REOPEN_ATTEMPTS);
        // Giving up leaves nothing to retry.
        assert!(app.lost_reopen.is_none());
    }

    #[tokio::test]
    async fn reopened_session_response_carries_the_notice() {
        let mut app = interrupted_test_app(Some("conv-1"));
        app.handle_stream_signal(StreamSignal::SessionLost {
            session_id: "s1".into(),
            reason: "session not found".into(),
        });
        let req_id = app.open_req_id;
        app.handle_action(AppAction::SessionCreated {
            req_id,
            title: "Test".into(),
            result: Ok(
                serde_json::from_str(
                    r#"{"sessionId":"s2","agent":"claude","cwd":"/tmp","conversationId":"conv-1","status":"idle","interrupted":{"reason":"daemon_restart","at":"x"}}"#,
                )
                .unwrap(),
            ),
        });
        assert_eq!(
            app.interrupted.as_ref().map(|i| i.reason),
            Some(InterruptionReason::DaemonRestart)
        );
        assert!(app.lost_reopen.is_none());
    }

    #[tokio::test]
    async fn queues_message_while_running_and_dispatches_on_turn_complete() {
        let cfg = crate::config::AppConfig {
            base_url: "http://127.0.0.1:7890".into(),
            auth_token: "test".into(),
            projects_root: Some("/home/user/projects".into()),
        };
        let client = DaemonClient::new(&cfg).unwrap();
        let mut app = TillrApp::new(
            tokio::runtime::Handle::current(),
            client,
            "/home/user/projects/shellgui".into(),
            Some("/home/user/projects".into()),
            None,
        );
        app.active_session = Some(ActiveSession {
            session_id: "s1".into(),
            agent: AgentType::Agy,
            cwd: "/home/user/projects/shellgui".into(),
            project_cwd: None,
            conversation_id: None,
            title: "Test".into(),
            status: SessionStatus::Running,
            model: None,
            chrome: false,
            effort: None,
            disable_skills: false,
            disabled_skill_ids: None,
            safe_mode: false,
            enabled_mcps: None,
            billing_mode: None,
            last_seq: 1,
            resume_user_seq: None,
        });

        app.composer = "follow up".into();
        app.send_composer();
        assert!(app.composer.is_empty());
        assert_eq!(app.queued_messages.len(), 1);
        assert_eq!(app.queued_messages[0].text, "follow up");
        assert!(app.messages.is_empty());

        // Daemon syncs queue_updated from another client or after dispatch
        app.handle_stream_signal(StreamSignal::Event {
            session_id: "s1".into(),
            event: SequencedEvent {
                seq: 2,
                timestamp: String::new(),
                event: StreamEventPayload::QueueUpdated {
                    queue: vec![QueuedMessageItem {
                        id: "q-remote".into(),
                        text: "from apk".into(),
                        images: None,
                        created_at: String::new(),
                    }],
                },
            },
        });
        assert_eq!(app.queued_messages.len(), 1);
        assert_eq!(app.queued_messages[0].id, "q-remote");
        assert_eq!(app.queued_messages[0].text, "from apk");

        // Daemon dispatches queued item -> emits empty queue_updated + user_message
        app.handle_stream_signal(StreamSignal::Event {
            session_id: "s1".into(),
            event: SequencedEvent {
                seq: 3,
                timestamp: String::new(),
                event: StreamEventPayload::QueueUpdated { queue: vec![] },
            },
        });
        app.handle_stream_signal(StreamSignal::Event {
            session_id: "s1".into(),
            event: SequencedEvent {
                seq: 4,
                timestamp: String::new(),
                event: StreamEventPayload::UserMessage {
                    text: "from apk".into(),
                    images: None,
                    source: None,
                },
            },
        });
        assert!(app.queued_messages.is_empty());
        assert_eq!(app.messages.len(), 1);
        assert_eq!(app.messages[0].text, "from apk");
    }

    #[tokio::test]
    async fn interrupt_and_send_now_cancels_then_dispatches_immediately() {
        let cfg = crate::config::AppConfig {
            base_url: "http://127.0.0.1:7890".into(),
            auth_token: "test".into(),
            projects_root: Some("/home/user/projects".into()),
        };
        let client = DaemonClient::new(&cfg).unwrap();
        let mut app = TillrApp::new(
            tokio::runtime::Handle::current(),
            client,
            "/home/user/projects/shellgui".into(),
            Some("/home/user/projects".into()),
            None,
        );
        app.active_session = Some(ActiveSession {
            session_id: "s1".into(),
            agent: AgentType::Agy,
            cwd: "/home/user/projects/shellgui".into(),
            project_cwd: None,
            conversation_id: None,
            title: "Test".into(),
            status: SessionStatus::Running,
            model: None,
            chrome: false,
            effort: None,
            disable_skills: false,
            disabled_skill_ids: None,
            safe_mode: false,
            enabled_mcps: None,
            billing_mode: None,
            last_seq: 1,
            resume_user_seq: None,
        });

        app.composer = "urgent change".into();
        app.interrupt_and_send_now();
        assert!(app.composer.is_empty());

        // Daemon responds with updated queue and streams user_message
        app.handle_action(AppAction::QueueSynced {
            session_id: "s1".into(),
            pending_id: None,
            restore_draft: None,
            result: Ok(vec![]),
        });
        app.handle_stream_signal(StreamSignal::Event {
            session_id: "s1".into(),
            event: SequencedEvent {
                seq: 2,
                timestamp: String::new(),
                event: StreamEventPayload::UserMessage {
                    text: "urgent change".into(),
                    images: None,
                    source: None,
                },
            },
        });
        assert!(app.queued_messages.is_empty());
        assert_eq!(app.messages.len(), 1);
        assert_eq!(app.messages[0].text, "urgent change");

        // Failed enqueue removes pending entry and restores draft to composer
        app.queued_messages.push(QueuedMessage {
            id: "pending-1".into(),
            text: "lost draft".into(),
            images: vec![],
        });
        app.handle_action(AppAction::QueueSynced {
            session_id: "s1".into(),
            pending_id: Some("pending-1".into()),
            restore_draft: Some(("lost draft".into(), vec![])),
            result: Err("500 internal error".into()),
        });
        assert!(app.queued_messages.is_empty());
        assert_eq!(app.composer, "lost draft");
    }

    #[tokio::test]
    async fn right_sidebar_toggles_and_syncs_health_status() {
        let cfg = crate::config::AppConfig {
            base_url: "http://127.0.0.1:7890".into(),
            auth_token: "test".into(),
            projects_root: Some("/home/user/projects".into()),
        };
        let client = DaemonClient::new(&cfg).unwrap();
        let mut app = TillrApp::new(
            tokio::runtime::Handle::current(),
            client,
            "/home/user/projects/shellgui".into(),
            Some("/home/user/projects".into()),
            None,
        );
        assert!(!app.show_right_sidebar);

        app.toggle_right_sidebar();
        assert!(app.show_right_sidebar);

        app.test_daemon_connection();
        assert!(app.right_sidebar.testing_connection);
        app.handle_action(AppAction::HealthLoaded(Ok(HealthResponse {
            ok: true,
            version: "0.2.0".into(),
            projects_root: "/home/user/projects".into(),
            general_dir: None,
        })));
        assert!(!app.right_sidebar.testing_connection);
        assert_eq!(
            app.right_sidebar.connection_status,
            Some((true, "Connected (v0.2.0)".into()))
        );

        app.toggle_right_sidebar();
        assert!(!app.show_right_sidebar);
    }

    #[test]
    fn stream_events_build_interleaved_parts_without_gluing_text() {
        let mut msgs = Vec::new();
        let mut start_new = true;
        let events = vec![
            StreamEventPayload::TextDelta {
                text: "First step.".into(),
            },
            StreamEventPayload::ToolUse {
                id: "t1".into(),
                name: "Bash".into(),
                input: serde_json::json!({ "command": "ls" }),
                parent_tool_use_id: None,
            },
            StreamEventPayload::ToolResult {
                id: "t1".into(),
                output: "ok".into(),
                is_error: Some(false),
                parent_tool_use_id: None,
            },
            StreamEventPayload::TextDelta {
                text: "Second step.".into(),
            },
        ];
        for (idx, event) in events.into_iter().enumerate() {
            apply_stream_event(
                &mut msgs,
                None,
                &mut start_new,
                &SequencedEvent {
                    seq: (idx + 1) as u64,
                    timestamp: String::new(),
                    event,
                },
            );
        }
        assert_eq!(msgs.len(), 1);
        assert_eq!(msgs[0].text, "First step.\n\nSecond step.");
        assert_eq!(
            msgs[0].parts,
            Some(vec![
                MessagePart::Text {
                    text: "First step.".into()
                },
                MessagePart::Tool {
                    tool_id: "t1".into()
                },
                MessagePart::Text {
                    text: "Second step.".into()
                },
            ])
        );
    }

    #[test]
    fn settles_orphan_running_tool_calls_on_turn_end_idle_and_error() {
        let mk_ev = |seq, event| SequencedEvent {
            seq,
            timestamp: String::new(),
            event,
        };

        // 1. TurnComplete settles orphan tools even if a user message arrived after tool_use
        let mut msgs = Vec::new();
        let mut start_new = true;
        apply_stream_event(
            &mut msgs,
            None,
            &mut start_new,
            &mk_ev(
                1,
                StreamEventPayload::ToolUse {
                    id: "task-94".into(),
                    name: "run_command".into(),
                    input: serde_json::json!({ "CommandLine": "gh pr create" }),
                    parent_tool_use_id: None,
                },
            ),
        );
        apply_stream_event(
            &mut msgs,
            None,
            &mut start_new,
            &mk_ev(
                2,
                StreamEventPayload::UserMessage {
                    text: "status?".into(),
                    images: None,
                    source: None,
                },
            ),
        );
        assert_eq!(
            msgs[0].tool_calls.as_ref().unwrap()[0].status,
            ToolStatus::Running
        );
        apply_stream_event(
            &mut msgs,
            None,
            &mut start_new,
            &mk_ev(
                3,
                StreamEventPayload::TurnComplete {
                    conversation_id: None,
                    cost_usd: None,
                    usage: None,
                },
            ),
        );
        assert_eq!(
            msgs[0].tool_calls.as_ref().unwrap()[0].status,
            ToolStatus::Done
        );

        // 2. StatusChange(Idle) settles orphan tools (e.g. cancelled turn)
        let mut msgs = Vec::new();
        let mut start_new = true;
        apply_stream_event(
            &mut msgs,
            None,
            &mut start_new,
            &mk_ev(
                1,
                StreamEventPayload::ToolUse {
                    id: "task-95".into(),
                    name: "run_command".into(),
                    input: serde_json::json!({}),
                    parent_tool_use_id: None,
                },
            ),
        );
        apply_stream_event(
            &mut msgs,
            None,
            &mut start_new,
            &mk_ev(
                2,
                StreamEventPayload::StatusChange {
                    status: SessionStatus::Idle,
                },
            ),
        );
        assert_eq!(
            msgs[0].tool_calls.as_ref().unwrap()[0].status,
            ToolStatus::Done
        );

        // 3. Error settles orphan tools as Error
        let mut msgs = Vec::new();
        let mut start_new = true;
        apply_stream_event(
            &mut msgs,
            None,
            &mut start_new,
            &mk_ev(
                1,
                StreamEventPayload::ToolUse {
                    id: "task-96".into(),
                    name: "run_command".into(),
                    input: serde_json::json!({}),
                    parent_tool_use_id: None,
                },
            ),
        );
        apply_stream_event(
            &mut msgs,
            None,
            &mut start_new,
            &mk_ev(
                2,
                StreamEventPayload::Error {
                    message: "boom".into(),
                },
            ),
        );
        assert_eq!(
            msgs[0].tool_calls.as_ref().unwrap()[0].status,
            ToolStatus::Error
        );

        // 4. Late ToolResult attaches to earlier assistant message without creating an empty bubble
        let mut msgs = Vec::new();
        let mut start_new = true;
        apply_stream_event(
            &mut msgs,
            None,
            &mut start_new,
            &mk_ev(
                1,
                StreamEventPayload::ToolUse {
                    id: "task-97".into(),
                    name: "run_command".into(),
                    input: serde_json::json!({}),
                    parent_tool_use_id: None,
                },
            ),
        );
        apply_stream_event(
            &mut msgs,
            None,
            &mut start_new,
            &mk_ev(
                2,
                StreamEventPayload::UserMessage {
                    text: "next".into(),
                    images: None,
                    source: None,
                },
            ),
        );
        apply_stream_event(
            &mut msgs,
            None,
            &mut start_new,
            &mk_ev(
                3,
                StreamEventPayload::ToolResult {
                    id: "task-97".into(),
                    output: "done".into(),
                    is_error: Some(false),
                    parent_tool_use_id: None,
                },
            ),
        );
        assert_eq!(msgs.len(), 2);
        assert_eq!(
            msgs[0].tool_calls.as_ref().unwrap()[0].status,
            ToolStatus::Done
        );
        assert_eq!(
            msgs[0].tool_calls.as_ref().unwrap()[0].output.as_deref(),
            Some("done")
        );
    }

    #[test]
    fn toggle_mcp_id_transitions_from_default_none_and_custom() {
        let items = vec![
            ExtensionItem {
                id: "context7".into(),
                name: "context7".into(),
                enabled: true,
                summary: None,
                ..Default::default()
            },
            ExtensionItem {
                id: "obsidian".into(),
                name: "obsidian".into(),
                enabled: false,
                summary: None,
                ..Default::default()
            },
            ExtensionItem {
                id: "playwright".into(),
                name: "playwright".into(),
                enabled: true,
                summary: None,
                ..Default::default()
            },
        ];

        // From global default, disabling one keeps the other globally enabled ones.
        assert_eq!(
            toggle_mcp_id(None, &items, "context7"),
            vec!["playwright".to_string()]
        );
        // From global default, enabling an off one includes all enabled ones + it.
        assert_eq!(
            toggle_mcp_id(None, &items, "obsidian"),
            vec![
                "context7".to_string(),
                "obsidian".to_string(),
                "playwright".to_string()
            ]
        );
        // From None (empty list), enabling one selects only that server.
        assert_eq!(
            toggle_mcp_id(Some(&[]), &items, "obsidian"),
            vec!["obsidian".to_string()]
        );
        // From Custom, toggling removes or adds cleanly in sorted order.
        let custom = vec!["playwright".to_string()];
        assert_eq!(
            toggle_mcp_id(Some(&custom), &items, "context7"),
            vec!["context7".to_string(), "playwright".to_string()]
        );
        assert!(toggle_mcp_id(Some(&custom), &items, "playwright").is_empty());
    }

    #[test]
    fn launch_options_toggle_mcp_server_updates_mode() {
        let items = vec![
            ExtensionItem {
                id: "context7".into(),
                name: "context7".into(),
                enabled: true,
                summary: None,
                ..Default::default()
            },
            ExtensionItem {
                id: "playwright".into(),
                name: "playwright".into(),
                enabled: false,
                summary: None,
                ..Default::default()
            },
        ];
        let mut opts = LaunchOptions::default();
        opts.toggle_mcp_server(&items, "playwright");
        assert_eq!(
            opts.to_enabled_mcps(),
            Some(vec!["context7".to_string(), "playwright".to_string()])
        );
        opts.toggle_mcp_server(&items, "context7");
        assert_eq!(opts.to_enabled_mcps(), Some(vec!["playwright".to_string()]));
        // Toggling off the last server normalizes to McpSelectionMode::None.
        opts.toggle_mcp_server(&items, "playwright");
        assert_eq!(opts.mcp_mode, McpSelectionMode::None);
        assert_eq!(opts.to_enabled_mcps(), Some(vec![]));
    }

    #[tokio::test]
    async fn extensions_errors_are_tracked_per_agent() {
        let cfg = crate::config::AppConfig {
            base_url: "http://127.0.0.1:7890".into(),
            auth_token: "test".into(),
            projects_root: None,
        };
        let client = DaemonClient::new(&cfg).unwrap();
        let rt = tokio::runtime::Handle::current();
        let mut app = TillrApp::new(rt, client, "/tmp".into(), None, None);
        app.handle_action(AppAction::ExtensionsLoaded {
            agent: AgentType::Agy,
            result: Err("agy boom".into()),
        });
        app.handle_action(AppAction::ExtensionsLoaded {
            agent: AgentType::Claude,
            result: Err("claude boom".into()),
        });
        app.handle_action(AppAction::ExtensionsLoaded {
            agent: AgentType::Opencode,
            result: Err("opencode boom".into()),
        });
        assert_eq!(app.extensions_error(AgentType::Agy), Some("agy boom"));
        assert_eq!(app.extensions_error(AgentType::Claude), Some("claude boom"));
        assert_eq!(
            app.extensions_error(AgentType::Opencode),
            Some("opencode boom")
        );

        // Loading agy clears only agy's error.
        app.handle_action(AppAction::ExtensionsLoaded {
            agent: AgentType::Agy,
            result: Ok(ExtensionsResponse {
                replaces_native_mcps: false,
                skill_selection: None,
                skills: vec![],
                agent: AgentType::Agy,
                mcps: vec![],
                plugins: vec![],
            }),
        });
        assert_eq!(app.extensions_error(AgentType::Agy), None);
        assert_eq!(app.extensions_error(AgentType::Claude), Some("claude boom"));

        // Loading claude successfully clears claude's error without touching agy.
        app.handle_action(AppAction::ExtensionsLoaded {
            agent: AgentType::Claude,
            result: Ok(ExtensionsResponse {
                replaces_native_mcps: false,
                skill_selection: None,
                skills: vec![],
                agent: AgentType::Claude,
                mcps: vec![],
                plugins: vec![],
            }),
        });
        assert_eq!(app.extensions_error(AgentType::Claude), None);

        // Opencode stores its own extensions and clears its error independently.
        app.handle_action(AppAction::ExtensionsLoaded {
            agent: AgentType::Opencode,
            result: Ok(ExtensionsResponse {
                replaces_native_mcps: false,
                skill_selection: None,
                skills: vec![],
                agent: AgentType::Opencode,
                mcps: vec![crate::protocol::ExtensionItem {
                    id: "shellgui".into(),
                    name: "shellgui".into(),
                    enabled: true,
                    summary: None,
                    ..Default::default()
                }],
                plugins: vec![],
            }),
        });
        assert_eq!(app.extensions_error(AgentType::Opencode), None);
        assert_eq!(
            app.extensions_for(AgentType::Opencode)
                .map(|e| e.mcps.len()),
            Some(1)
        );
        assert!(app.extensions_for(AgentType::Agy).is_some());
        assert!(app.extensions_for(AgentType::Claude).is_some());
    }

    #[tokio::test]
    async fn extensions_auto_fetch_guards_loaded_loading_and_error() {
        let cfg = crate::config::AppConfig {
            base_url: "http://127.0.0.1:7890".into(),
            auth_token: "test".into(),
            projects_root: None,
        };
        let client = DaemonClient::new(&cfg).unwrap();
        let rt = tokio::runtime::Handle::current();
        let mut app = TillrApp::new(rt, client, "/tmp".into(), None, None);

        // Fresh state should allow auto-fetch for all agents.
        assert!(app.should_auto_fetch_extensions(AgentType::Agy));
        assert!(app.should_auto_fetch_extensions(AgentType::Claude));
        assert!(app.should_auto_fetch_extensions(AgentType::Opencode));

        // First fetch sets in-flight flag and blocks duplicate auto-fetches.
        app.fetch_extensions(AgentType::Agy);
        assert!(app.extensions_loading(AgentType::Agy));
        assert!(!app.should_auto_fetch_extensions(AgentType::Agy));
        assert!(app.should_auto_fetch_extensions(AgentType::Claude));
        assert!(app.should_auto_fetch_extensions(AgentType::Opencode));

        // Opencode fetches like the others instead of early-returning.
        app.fetch_extensions(AgentType::Opencode);
        assert!(app.extensions_loading(AgentType::Opencode));
        assert!(!app.should_auto_fetch_extensions(AgentType::Opencode));
        app.handle_action(AppAction::ExtensionsLoaded {
            agent: AgentType::Opencode,
            result: Ok(ExtensionsResponse {
                replaces_native_mcps: false,
                skill_selection: None,
                skills: vec![],
                agent: AgentType::Opencode,
                mcps: vec![],
                plugins: vec![],
            }),
        });
        assert!(!app.extensions_loading(AgentType::Opencode));
        assert!(app.extensions_for(AgentType::Opencode).is_some());
        assert!(!app.should_auto_fetch_extensions(AgentType::Opencode));

        // Error clears loading flag but keeps auto-fetch paused until explicit retry.
        app.handle_action(AppAction::ExtensionsLoaded {
            agent: AgentType::Agy,
            result: Err("offline".into()),
        });
        assert!(!app.extensions_loading(AgentType::Agy));
        assert_eq!(app.extensions_error(AgentType::Agy), Some("offline"));
        assert!(!app.should_auto_fetch_extensions(AgentType::Agy));

        // Loaded response clears loading and error and keeps auto-fetch off.
        app.handle_action(AppAction::ExtensionsLoaded {
            agent: AgentType::Agy,
            result: Ok(ExtensionsResponse {
                replaces_native_mcps: false,
                skill_selection: None,
                skills: vec![],
                agent: AgentType::Agy,
                mcps: vec![],
                plugins: vec![],
            }),
        });
        assert!(!app.extensions_loading(AgentType::Agy));
        assert_eq!(app.extensions_error(AgentType::Agy), None);
        assert!(!app.should_auto_fetch_extensions(AgentType::Agy));
    }

    #[tokio::test]
    async fn run_quick_command_inserts_or_defers_when_busy_and_resets_panels() {
        let cfg = crate::config::AppConfig {
            base_url: "http://127.0.0.1:7890".into(),
            auth_token: "test".into(),
            projects_root: None,
        };
        let client = DaemonClient::new(&cfg).unwrap();
        let rt = tokio::runtime::Handle::current();
        let mut app = TillrApp::new(rt, client, String::new(), None, None);

        // Insert command sets composer, closes card, focuses input, and moves caret to end.
        let plan_cmd = crate::commands::quick_commands_for_agent(AgentType::Claude)
            .iter()
            .find(|c| c.id == "plan")
            .unwrap();
        app.open_commands_modal(true);
        app.composer = "refactor ui".into();
        app.run_quick_command(plan_cmd);
        assert!(!app.is_commands_modal_open(true));
        assert!(app.modal.is_none());
        assert_eq!(app.composer, "/plan refactor ui");
        assert!(app.focus_composer);
        assert!(app.composer_cursor_to_end);

        // On Home, Send command also inserts into draft without spawning a session
        // or disturbing existing pending images.
        let compact_cmd = crate::commands::quick_commands_for_agent(AgentType::Claude)
            .iter()
            .find(|c| c.id == "compact")
            .unwrap();
        let draft_img = ImageAttachment {
            name: "draft.png".into(),
            mime_type: "image/png".into(),
            data_base64: "AAAA".into(),
        };
        app.composer.clear();
        app.pending_images = vec![(draft_img.clone(), 4)];
        app.focus_composer = false;
        app.composer_cursor_to_end = false;
        app.open_commands_modal(true);
        app.run_quick_command(compact_cmd);
        assert!(!app.is_commands_modal_open(true));
        assert!(app.modal.is_none());
        assert_eq!(app.composer, "/compact");
        assert_eq!(app.pending_images.len(), 1);
        assert_eq!(app.pending_images[0].0.name, draft_img.name);
        assert!(app.pending_initial_message.is_none());
        assert!(!app.opening_session);
        assert!(app.focus_composer);
        assert!(app.composer_cursor_to_end);

        // Idle active chat: Send command dispatches immediately without modifying draft/images.
        app.active_session = Some(ActiveSession {
            session_id: "s1".into(),
            agent: AgentType::Claude,
            cwd: "/tmp".into(),
            project_cwd: None,
            conversation_id: None,
            title: "Test".into(),
            status: SessionStatus::Idle,
            model: None,
            chrome: false,
            effort: None,
            disable_skills: false,
            disabled_skill_ids: None,
            safe_mode: false,
            enabled_mcps: None,
            billing_mode: None,
            last_seq: 0,
            resume_user_seq: None,
        });
        app.composer = "keep my draft".into();
        app.focus_composer = false;
        app.composer_cursor_to_end = false;
        app.open_commands_modal(false);
        assert!(app.is_commands_modal_open(false));
        app.run_quick_command(compact_cmd);
        assert!(!app.is_commands_modal_open(false));
        assert!(app.modal.is_none());
        assert_eq!(app.composer, "keep my draft");
        assert_eq!(app.pending_images.len(), 1);
        assert_eq!(app.pending_images[0].0.name, draft_img.name);
        assert_eq!(
            app.messages.last().map(|m| m.text.as_str()),
            Some("/compact")
        );

        // Running active chat: Send command falls back to insert_into_composer.
        app.active_session.as_mut().unwrap().status = SessionStatus::Running;
        app.composer.clear();
        app.focus_composer = false;
        app.composer_cursor_to_end = false;
        app.open_commands_modal(false);
        app.run_quick_command(compact_cmd);
        assert!(!app.is_commands_modal_open(false));
        assert_eq!(app.composer, "/compact");
        assert!(app.focus_composer);
        assert!(app.composer_cursor_to_end);

        // Idle active chat with non-empty queued_messages: Send command also inserts into draft.
        app.active_session.as_mut().unwrap().status = SessionStatus::Idle;
        app.queued_messages.push(QueuedMessage {
            id: "q1".into(),
            text: "queued".into(),
            images: Vec::new(),
        });
        app.composer.clear();
        app.focus_composer = false;
        app.composer_cursor_to_end = false;
        app.open_commands_modal(false);
        app.run_quick_command(compact_cmd);
        assert!(!app.is_commands_modal_open(false));
        assert_eq!(app.composer, "/compact");
        assert!(app.focus_composer);
        assert!(app.composer_cursor_to_end);
        app.queued_messages.clear();

        // Modals are mutually exclusive.
        app.open_options_modal(false);
        assert!(app.is_options_modal_open(false));
        app.open_commands_modal(false);
        assert!(!app.is_options_modal_open(false));
        assert!(app.is_commands_modal_open(false));
        app.open_model_picker();
        assert!(!app.is_commands_modal_open(false));
        assert!(matches!(app.modal, Some(Modal::ModelPicker(_))));
        app.open_options_modal(false);
        assert!(app.is_options_modal_open(false));

        // Sending a message closes Options modal.
        app.send_text_and_images("hello".into(), None);
        assert!(!app.is_options_modal_open(false));

        // Returning home resets any open modal.
        app.open_options_modal(true);
        assert!(app.is_options_modal_open(true));
        app.go_home();
        assert!(app.modal.is_none());
    }

    #[tokio::test]
    async fn agent_picker_opens_closes_and_selects_home_agent() {
        let cfg = crate::config::AppConfig {
            base_url: "http://127.0.0.1:7890".into(),
            auth_token: "test".into(),
            projects_root: None,
        };
        let client = DaemonClient::new(&cfg).unwrap();
        let rt = tokio::runtime::Handle::current();
        let mut app = TillrApp::new(rt, client, String::new(), None, None);
        app.home_agent = AgentType::Agy;
        app.focus_composer = false;

        assert!(!app.is_agent_picker_open());
        app.open_agent_picker();
        assert!(app.is_agent_picker_open());
        assert!(matches!(app.modal, Some(Modal::AgentPicker)));

        // Transient modal close dismisses the agent picker.
        app.close_transient_modals();
        assert!(!app.is_agent_picker_open());
        assert!(app.modal.is_none());

        // Selecting an agent updates home_agent, focuses composer, and closes the modal.
        app.open_agent_picker();
        app.select_home_agent(AgentType::Claude);
        assert_eq!(app.home_agent, AgentType::Claude);
        assert!(app.focus_composer);
        assert!(!app.is_agent_picker_open());
        assert!(app.modal.is_none());

        // Mutual exclusion with Options modal and go_home cleanup.
        app.open_options_modal(true);
        app.open_agent_picker();
        assert!(!app.is_options_modal_open(true));
        assert!(app.is_agent_picker_open());
        app.go_home();
        assert!(app.modal.is_none());
    }

    #[test]
    fn launch_options_permission_mode_normalizes() {
        let mut opts = LaunchOptions::default();
        assert_eq!(opts.permission_mode, None);
        assert_eq!(opts.effective_permission_mode(), ClaudePermissionMode::Auto);

        opts.set_permission_mode(ClaudePermissionMode::Plan);
        assert_eq!(opts.permission_mode, Some(ClaudePermissionMode::Plan));
        assert_eq!(opts.effective_permission_mode(), ClaudePermissionMode::Plan);

        opts.set_permission_mode(ClaudePermissionMode::Auto);
        assert_eq!(opts.permission_mode, None);
        assert_eq!(opts.effective_permission_mode(), ClaudePermissionMode::Auto);
    }

    #[tokio::test]
    async fn create_session_request_does_not_inherit_launch_permission_mode_when_none() {
        let mut app = general_app("/home/user", Some(GENERAL)).await;
        app.launch_opts
            .set_permission_mode(ClaudePermissionMode::BypassPermissions);

        let inherited_none = app.build_create_session_request(
            AgentType::Claude,
            "/home/user/projects/alpha".into(),
            None,
        );
        assert_eq!(inherited_none.permission_mode, None);

        let explicit = app.build_create_session_request(
            AgentType::Claude,
            "/home/user/projects/alpha".into(),
            Some(ClaudePermissionMode::Plan),
        );
        assert_eq!(explicit.permission_mode, Some(ClaudePermissionMode::Plan));

        let agy_req = app.build_create_session_request(
            AgentType::Agy,
            "/home/user/projects/alpha".into(),
            Some(ClaudePermissionMode::BypassPermissions),
        );
        assert_eq!(agy_req.permission_mode, None);
    }

    #[test]
    fn classifies_markdown_file_links() {
        assert!(is_markdown_file_link("file:///home/user/plan.md"));
        assert!(is_markdown_file_link(
            "file:///home/user/notes.MARKDOWN#section-1"
        ));
        assert!(is_markdown_file_link("/tmp/report.md"));
        assert!(is_markdown_file_link("/tmp/report.md#L10"));
        assert!(!is_markdown_file_link(
            "obsidian://open?vault=Obsidian%20Vault&file=plan.md"
        ));
        assert!(!is_markdown_file_link("https://example.com/readme.md"));
        assert!(!is_markdown_file_link("file:///home/user/app.rs"));
        assert!(!is_markdown_file_link("relative/plan.md"));
    }

    #[test]
    fn is_same_or_subpath_handles_windows_paths() {
        assert!(is_same_or_subpath(
            r"C:\Users\runneradmin\some-folder",
            r"C:\Users\runneradmin"
        ));
        assert!(is_same_or_subpath(
            r"C:\Users\runneradmin\sub",
            r"C:\Users\runneradmin\"
        ));
        assert!(is_same_or_subpath(r"C:\Users\me", r"C:\"));
        assert!(is_same_or_subpath(r"C:\Users\me", r"c:\"));
        assert!(!is_same_or_subpath(r"C:\Users\me2", r"C:\Users\me"));
        assert!(!is_same_or_subpath(r"D:\Users\me", r"C:\"));
        assert!(is_same_or_subpath("/a/b", "/a/"));
        assert!(is_same_or_subpath("///", "/"));
        assert!(!is_same_or_subpath("Ü/foo", r"C:\"));
        assert!(!is_same_or_subpath("/é", r"C:\"));
    }

    #[test]
    fn resolve_markdown_file_link_enforces_allowlist_and_resolves_relative_paths() {
        assert_eq!(
            resolve_markdown_file_link("file:///home/user/plan.md", None),
            Some("file:///home/user/plan.md".to_string())
        );
        assert_eq!(
            resolve_markdown_file_link("FILE:///tmp/a.md", None),
            Some("FILE:///tmp/a.md".to_string())
        );
        assert!(is_markdown_file_link("FILE:///tmp/a.md"));
        assert_eq!(
            resolve_markdown_file_link("/tmp/report.md#L10", None),
            Some("/tmp/report.md#L10".to_string())
        );
        assert_eq!(
            resolve_markdown_file_link("/home/u/Obsidian%20Vault/plan.md", None),
            Some("/home/u/Obsidian Vault/plan.md".to_string())
        );
        assert_eq!(
            resolve_markdown_file_link("docs/plan.md#overview", Some("/repo/project")),
            Some("/repo/project/docs/plan.md".to_string())
        );
        assert_eq!(
            resolve_markdown_file_link("docs/plan.md", Some(r"C:\repo\project")),
            Some(r"C:\repo\project\docs\plan.md".to_string())
        );
        assert_eq!(
            resolve_markdown_file_link(r"C:\repo\plan.md#L10", None),
            Some(r"C:\repo\plan.md#L10".to_string())
        );
        assert_eq!(
            resolve_markdown_file_link("docs/my%20plan.md", Some("/repo/project")),
            Some("/repo/project/docs/my plan.md".to_string())
        );
        assert_eq!(
            resolve_markdown_file_link("Perch%C3%A9.md", Some("/repo/project")),
            Some("/repo/project/Perché.md".to_string())
        );
        assert_eq!(resolve_markdown_file_link("docs/plan.md", None), None);
        assert_eq!(
            resolve_markdown_file_link("javascript:alert('x')", Some("/repo/project")),
            None
        );
        assert_eq!(
            resolve_markdown_file_link("javascript:foo.md", Some("/repo/project")),
            None
        );
        assert_eq!(
            resolve_markdown_file_link("file:///home/user/script.sh", Some("/repo/project")),
            None
        );
        assert_eq!(
            resolve_markdown_file_link("mailto:test@example.com", Some("/repo/project")),
            None
        );
        assert_eq!(
            resolve_markdown_file_link("ftp://example.com/readme.md", Some("/repo/project")),
            None
        );
    }

    #[tokio::test]
    async fn ext_settings_actions_update_state() {
        let cfg = crate::config::AppConfig {
            base_url: "http://127.0.0.1:7890".into(),
            auth_token: "test".into(),
            projects_root: None,
        };
        let client = DaemonClient::new(&cfg).unwrap();
        let rt = tokio::runtime::Handle::current();
        let mut app = TillrApp::new(rt, client, "/tmp".into(), None, None);
        app.ext_settings.all = false;
        app.ext_settings.agent = AgentType::Claude;
        app.ext_settings.loading = true;
        app.handle_action(AppAction::ExtCatalogLoaded {
            agent: AgentType::Claude,
            result: Err("boom".into()),
        });
        assert!(!app.ext_settings.loading);
        assert_eq!(app.ext_settings.error.as_deref(), Some("boom"));
        // A failure for another engine does not surface.
        app.ext_settings.error = None;
        app.handle_action(AppAction::ExtCatalogLoaded {
            agent: AgentType::Agy,
            result: Err("other".into()),
        });
        assert!(app.ext_settings.error.is_none());

        // A finished delete keeps an unrelated open draft.
        app.ext_settings.draft = Some(crate::extensions::McpDraft::new("common"));
        app.handle_action(AppAction::ExtMcpSaved(Ok(ManagedMcpConfig::default())));
        assert!(app.ext_settings.draft.is_some());
        app.ext_settings.draft = None;
        app.ext_settings.agent = AgentType::Copilot;
        app.ext_settings.loading = true;
        app.fetch_ext_catalog(AgentType::Copilot);
        assert!(!app.ext_settings.loading);
        app.ext_settings.agent = AgentType::Grok;
        app.ext_settings.loading = true;
        app.fetch_ext_catalog(AgentType::Grok);
        assert!(!app.ext_settings.loading);
        app.ext_settings.agent = AgentType::Mistral;
        app.ext_settings.loading = true;
        app.fetch_ext_catalog(AgentType::Mistral);
        assert!(!app.ext_settings.loading);
        app.ext_settings.agent = AgentType::Agy;
        app.handle_action(AppAction::ExtToggled {
            agent: AgentType::Claude,
            result: Err("stale".into()),
        });
        assert!(app.ext_settings.error.is_none());

        let mut draft = crate::extensions::McpDraft::new("common");
        draft.id = "srv".into();
        draft.command = "x".into();
        app.ext_settings.draft = Some(draft);
        // Without the loaded config nothing is saved, even with a valid draft.
        app.ext_settings.mcp = None;
        app.submit_ext_draft();
        assert!(!app.ext_settings.saving);
        assert!(app.ext_settings.draft.as_ref().unwrap().error.is_some());
        app.ext_settings.mcp = Some(ManagedMcpConfig::default());
        app.ext_settings.draft.as_mut().unwrap().command = "x".into();
        app.submit_ext_draft();
        assert!(app.ext_settings.saving && app.ext_settings.saving_draft);
        app.handle_action(AppAction::ExtMcpSaved(Ok(ManagedMcpConfig::default())));
        assert!(app.ext_settings.draft.is_none());
        assert!(!app.ext_settings.saving);
        assert!(app.ext_settings.mcp.is_some());
    }

    #[tokio::test]
    async fn ext_shared_answers_update_state() {
        let cfg = crate::config::AppConfig {
            base_url: "http://127.0.0.1:7890".into(),
            auth_token: "test".into(),
            projects_root: None,
        };
        let client = DaemonClient::new(&cfg).unwrap();
        let mut app = TillrApp::new(
            tokio::runtime::Handle::current(),
            client,
            "/tmp".into(),
            None,
            None,
        );
        assert!(app.ext_settings.all);
        app.ext_settings.shared_seq = 2;
        // Stale answers are ignored.
        app.handle_action(AppAction::ExtSharedLoaded {
            seq: 1,
            result: Ok(Some(Default::default())),
        });
        assert!(app.ext_settings.shared.is_none());
        app.handle_action(AppAction::ExtSharedLoaded {
            seq: 2,
            result: Ok(None),
        });
        assert!(app.ext_settings.shared_unsupported);

        app.ext_settings.toggling = Some("mcp:a".into());
        app.handle_action(AppAction::ExtSharedToggled(Err("nope".into())));
        assert!(app.ext_settings.toggling.is_none());
        assert_eq!(app.ext_settings.shared_error.as_deref(), Some("nope"));
        // The reload that reverts the row keeps the error visible.
        app.handle_action(AppAction::ExtSharedLoaded {
            seq: app.ext_settings.shared_seq,
            result: Ok(Some(Default::default())),
        });
        assert_eq!(app.ext_settings.shared_error.as_deref(), Some("nope"));

        app.ext_settings.skill = Some(crate::extensions::SkillDraft {
            name: "x".into(),
            ..Default::default()
        });
        app.ext_settings.skill_saving = true;
        app.handle_action(AppAction::ExtSkillSaved(Err("bad name".into())));
        let draft = app.ext_settings.skill.as_ref().unwrap();
        assert_eq!(
            (draft.name.as_str(), draft.error.as_deref()),
            ("x", Some("bad name"))
        );
        app.handle_action(AppAction::ExtSkillSaved(Ok(Default::default())));
        assert!(app.ext_settings.skill.is_none() && app.ext_settings.shared.is_some());
    }

    #[tokio::test]
    async fn switching_extensions_tab_closes_open_forms() {
        let cfg = crate::config::AppConfig {
            base_url: "http://127.0.0.1:1".into(),
            auth_token: "test".into(),
            projects_root: None,
        };
        let client = DaemonClient::new(&cfg).unwrap();
        let mut app = TillrApp::new(
            tokio::runtime::Handle::current(),
            client,
            "/tmp".into(),
            None,
            None,
        );
        app.ext_settings.draft = Some(crate::extensions::McpDraft::new("common"));
        app.select_ext_agent(AgentType::Claude);
        assert!(app.ext_settings.draft.is_none());
        app.ext_settings.skill = Some(Default::default());
        app.select_ext_all();
        assert!(app.ext_settings.skill.is_none());
    }

    #[test]
    fn settings_sections_order_and_labels() {
        assert_eq!(SettingsSection::ALL.len(), 7);
        let expected = [
            "Models",
            "Extensions",
            "Handoff",
            "Voice dictation",
            "System",
            "Remote access",
            "Notifications",
        ];
        for (section, exp) in SettingsSection::ALL.iter().zip(expected.iter()) {
            let lbl = section.label();
            assert_eq!(lbl, *exp);
        }
    }

    #[tokio::test]
    async fn handoff_mode_optimistic_update_and_error_rollback() {
        use crate::protocol::{HandoffConfigInfo, HandoffMode, UpdateHandoffConfigRequest};
        let cfg = crate::config::AppConfig {
            base_url: "http://127.0.0.1:1".into(),
            auth_token: "test".into(),
            projects_root: None,
        };
        let client = DaemonClient::new(&cfg).unwrap();
        let mut app = TillrApp::new(
            tokio::runtime::Handle::current(),
            client,
            "/tmp".into(),
            None,
            None,
        );

        let initial = HandoffConfigInfo {
            mode: HandoffMode::Ask,
            threshold_pct: 75.0,
            vault_path: "/tmp/vault".into(),
        };
        app.apply_handoff_config(initial.clone());

        // Optimistic mode switch updates displayed mode immediately.
        app.save_handoff_config(UpdateHandoffConfigRequest {
            mode: Some(HandoffMode::Off),
            threshold_pct: None,
        });
        let first_req = app.handoff_config_req_id;
        assert_eq!(app.handoff_config.as_ref().unwrap().mode, HandoffMode::Off);
        assert!(app.handoff_config_saving);
        assert_eq!(
            app.handoff_config_prev.as_ref().unwrap().mode,
            HandoffMode::Ask
        );

        // Switching again before the first reply preserves the original snapshot.
        app.save_handoff_config(UpdateHandoffConfigRequest {
            mode: Some(HandoffMode::Auto),
            threshold_pct: None,
        });
        let second_req = app.handoff_config_req_id;
        assert_ne!(second_req, first_req);
        assert_eq!(app.handoff_config.as_ref().unwrap().mode, HandoffMode::Auto);

        // Stale response from the first request is ignored.
        app.handle_action(AppAction::HandoffConfigSaved(
            first_req,
            Err("stale error".into()),
        ));
        assert_eq!(app.handoff_config.as_ref().unwrap().mode, HandoffMode::Auto);
        assert!(app.handoff_config_error.is_none());
        assert!(app.handoff_config_saving);

        // Error on the active request rolls back to Ask and records the error.
        app.handle_action(AppAction::HandoffConfigSaved(
            second_req,
            Err("network down".into()),
        ));
        assert_eq!(app.handoff_config.as_ref().unwrap().mode, HandoffMode::Ask);
        assert!(!app.handoff_config_saving);
        assert!(app.handoff_config_prev.is_none());
        assert_eq!(app.handoff_config_error.as_deref(), Some("network down"));

        // Successful save commits the server config and clears saving/prev.
        app.save_handoff_config(UpdateHandoffConfigRequest {
            mode: Some(HandoffMode::Off),
            threshold_pct: Some(80),
        });
        let third_req = app.handoff_config_req_id;
        assert_eq!(app.handoff_threshold_text, "80");
        app.handle_action(AppAction::HandoffConfigSaved(
            third_req,
            Ok(HandoffConfigInfo {
                mode: HandoffMode::Off,
                threshold_pct: 80.0,
                vault_path: "/tmp/vault".into(),
            }),
        ));
        assert_eq!(app.handoff_config.as_ref().unwrap().mode, HandoffMode::Off);
        assert_eq!(app.handoff_config.as_ref().unwrap().threshold_pct, 80.0);
        assert!(!app.handoff_config_saving);
        assert!(app.handoff_config_prev.is_none());
        assert!(app.handoff_config_error.is_none());
    }

    #[tokio::test]
    async fn fetch_handoff_config_skips_while_saving() {
        use crate::protocol::{HandoffConfigInfo, HandoffMode, UpdateHandoffConfigRequest};
        let cfg = crate::config::AppConfig {
            base_url: "http://127.0.0.1:1".into(),
            auth_token: "test".into(),
            projects_root: None,
        };
        let client = DaemonClient::new(&cfg).unwrap();
        let mut app = TillrApp::new(
            tokio::runtime::Handle::current(),
            client,
            "/tmp".into(),
            None,
            None,
        );
        app.apply_handoff_config(HandoffConfigInfo {
            mode: HandoffMode::Ask,
            threshold_pct: 75.0,
            vault_path: "/tmp/vault".into(),
        });

        // In-flight save: fetch_handoff_config must be a no-op.
        app.save_handoff_config(UpdateHandoffConfigRequest {
            mode: Some(HandoffMode::Off),
            threshold_pct: None,
        });
        let save_req = app.handoff_config_req_id;
        app.fetch_handoff_config();
        assert_eq!(app.handoff_config_req_id, save_req);
        assert!(!app.handoff_config_loading);
        assert!(app.handoff_config_saving);
        assert_eq!(
            app.handoff_config_prev.as_ref().unwrap().mode,
            HandoffMode::Ask
        );

        // Save error reply is still accepted and rolls back cleanly.
        app.handle_action(AppAction::HandoffConfigSaved(
            save_req,
            Err("put failed".into()),
        ));
        assert_eq!(app.handoff_config.as_ref().unwrap().mode, HandoffMode::Ask);
        assert!(!app.handoff_config_saving);
        assert!(app.handoff_config_prev.is_none());
        assert_eq!(app.handoff_config_error.as_deref(), Some("put failed"));

        // Second in-flight save + fetch no-op + success reply commits cleanly.
        app.save_handoff_config(UpdateHandoffConfigRequest {
            mode: Some(HandoffMode::Auto),
            threshold_pct: None,
        });
        let save_req_2 = app.handoff_config_req_id;
        app.fetch_handoff_config();
        assert_eq!(app.handoff_config_req_id, save_req_2);
        app.handle_action(AppAction::HandoffConfigSaved(
            save_req_2,
            Ok(HandoffConfigInfo {
                mode: HandoffMode::Auto,
                threshold_pct: 75.0,
                vault_path: "/tmp/vault".into(),
            }),
        ));
        assert_eq!(app.handoff_config.as_ref().unwrap().mode, HandoffMode::Auto);
        assert!(!app.handoff_config_saving);
        assert!(app.handoff_config_prev.is_none());
        assert!(app.handoff_config_error.is_none());

        // Accepted HandoffConfigLoaded clears any lingering saving/prev state.
        app.handoff_config_saving = true;
        app.handoff_config_prev = Some(HandoffConfigInfo {
            mode: HandoffMode::Off,
            threshold_pct: 50.0,
            vault_path: String::new(),
        });
        let load_req = app.handoff_config_req_id;
        app.handle_action(AppAction::HandoffConfigLoaded(
            load_req,
            Ok(HandoffConfigInfo {
                mode: HandoffMode::Ask,
                threshold_pct: 70.0,
                vault_path: "/tmp/vault".into(),
            }),
        ));
        assert!(!app.handoff_config_saving);
        assert!(app.handoff_config_prev.is_none());
        assert_eq!(app.handoff_config.as_ref().unwrap().mode, HandoffMode::Ask);
    }

    #[tokio::test]
    async fn settings_section_navigation_and_reset_on_close() {
        let cfg = crate::config::AppConfig {
            base_url: "http://127.0.0.1:1".into(),
            auth_token: "test".into(),
            projects_root: None,
        };
        let client = DaemonClient::new(&cfg).unwrap();
        let mut app = TillrApp::new(
            tokio::runtime::Handle::current(),
            client,
            "/tmp".into(),
            None,
            None,
        );

        assert_eq!(app.settings_section, None);
        app.open_right_sidebar();
        assert!(app.show_right_sidebar);
        assert_eq!(app.settings_section, None);

        app.open_settings_section(SettingsSection::Handoff);
        assert_eq!(app.settings_section, Some(SettingsSection::Handoff));

        app.open_settings_section(SettingsSection::RemoteAccess);
        assert_eq!(app.settings_section, Some(SettingsSection::RemoteAccess));

        app.close_settings_section();
        assert_eq!(app.settings_section, None);

        app.open_settings_section(SettingsSection::Notifications);
        assert_eq!(app.settings_section, Some(SettingsSection::Notifications));

        app.toggle_right_sidebar();
        assert!(!app.show_right_sidebar);
        assert_eq!(app.settings_section, None);
    }

    #[tokio::test]
    async fn settings_subscription_page_navigation_and_models_toggle() {
        let cfg = crate::config::AppConfig {
            base_url: "http://127.0.0.1:1".into(),
            auth_token: "test".into(),
            projects_root: None,
        };
        let client = DaemonClient::new(&cfg).unwrap();
        let mut app = TillrApp::new(
            tokio::runtime::Handle::current(),
            client,
            "/tmp".into(),
            None,
            None,
        );

        // Default: list view, models collapsed.
        assert_eq!(app.settings_subscription, None);
        assert!(!app.settings_models_open);

        app.open_settings_section(SettingsSection::Models);
        app.open_settings_subscription(AgentType::Claude);
        assert_eq!(app.settings_subscription, Some(AgentType::Claude));
        assert!(!app.settings_models_open, "models collapsed by default");

        app.toggle_settings_models();
        assert!(app.settings_models_open);
        app.toggle_settings_models();
        assert!(!app.settings_models_open);

        // Back returns to the list (still inside Models) and re-collapses models.
        app.toggle_settings_models();
        app.close_settings_subscription();
        assert_eq!(app.settings_subscription, None);
        assert!(!app.settings_models_open);
        assert_eq!(app.settings_section, Some(SettingsSection::Models));

        // Reopening shows collapsed.
        app.open_settings_subscription(AgentType::Native);
        assert!(!app.settings_models_open);

        // Closing Settings resets the selection.
        app.toggle_settings_models();
        app.close_settings_section();
        assert_eq!(app.settings_subscription, None);
        assert!(!app.settings_models_open);

        // So do re-entering a section and closing the sidebar.
        app.open_settings_section(SettingsSection::Models);
        app.open_settings_subscription(AgentType::Agy);
        app.open_settings_section(SettingsSection::Models);
        assert_eq!(app.settings_subscription, None);
        app.open_settings_subscription(AgentType::Agy);
        app.toggle_settings_models();
        app.close_right_sidebar();
        assert_eq!(app.settings_subscription, None);
        assert!(!app.settings_models_open);
    }

    #[tokio::test]
    async fn settings_models_loaded_handles_ok_err_and_stale_req_id() {
        let cfg = crate::config::AppConfig {
            base_url: "http://127.0.0.1:1".into(),
            auth_token: "test".into(),
            projects_root: None,
        };
        let client = DaemonClient::new(&cfg).unwrap();
        let mut app = TillrApp::new(
            tokio::runtime::Handle::current(),
            client,
            "/tmp".into(),
            None,
            None,
        );

        let claude_slot = settings_agent_slot(AgentType::Claude);
        app.right_sidebar.models_req_id[claude_slot] = 2;
        app.right_sidebar.models_loading[claude_slot] = true;

        // Stale response (req_id = 1) must be ignored
        app.handle_action(AppAction::SettingsModelsLoaded {
            agent: AgentType::Claude,
            billing_mode: None,
            req_id: 1,
            result: Ok(ModelsResponse {
                agent: AgentType::Claude,
                plan: Some("stale".into()),
                default_model: None,
                models: vec![],
            }),
        });
        assert!(app.settings_models_loading(AgentType::Claude));
        assert!(app.settings_models_for(AgentType::Claude).is_none());

        // Matching success response updates cache and clears loading/error
        app.right_sidebar.models_error[claude_slot] = Some("old error".into());
        app.handle_action(AppAction::SettingsModelsLoaded {
            agent: AgentType::Claude,
            billing_mode: None,
            req_id: 2,
            result: Ok(ModelsResponse {
                agent: AgentType::Claude,
                plan: Some("pro".into()),
                default_model: None,
                models: vec![ModelOption {
                    value: "claude-sonnet-4".into(),
                    label: "Sonnet 4".into(),
                    description: None,
                    group: String::new(),
                    efforts: None,
                }],
            }),
        });
        assert!(!app.settings_models_loading(AgentType::Claude));
        assert!(app.settings_models_error(AgentType::Claude).is_none());
        let cached = app.settings_models_for(AgentType::Claude).unwrap();
        assert_eq!(cached.plan.as_deref(), Some("pro"));
        assert_eq!(cached.models.len(), 1);

        // Matching error response stores error and clears loading
        app.right_sidebar.models_req_id[claude_slot] = 3;
        app.right_sidebar.models_loading[claude_slot] = true;
        app.handle_action(AppAction::SettingsModelsLoaded {
            agent: AgentType::Claude,
            billing_mode: None,
            req_id: 3,
            result: Err("daemon unreachable".into()),
        });
        assert!(!app.settings_models_loading(AgentType::Claude));
        assert_eq!(
            app.settings_models_error(AgentType::Claude),
            Some("daemon unreachable")
        );
    }

    #[tokio::test]
    async fn provider_key_state_transitions_update_status_and_clear_draft() {
        let cfg = crate::config::AppConfig {
            base_url: "http://127.0.0.1:7890".into(),
            auth_token: "test".into(),
            projects_root: None,
        };
        let client = DaemonClient::new(&cfg).unwrap();
        let mut app = TillrApp::new(
            tokio::runtime::Handle::current(),
            client,
            "/tmp".into(),
            None,
            None,
        );

        let codex_slot = settings_agent_slot(AgentType::Codex);
        app.right_sidebar.provider_keys_req_id = 1;
        app.right_sidebar.provider_keys_loading = true;
        app.handle_action(AppAction::ProviderKeysLoaded {
            req_id: 1,
            result: Ok(ProviderKeysResponse {
                keys: vec![ProviderKeyInfo {
                    agent: AgentType::Codex,
                    env_var: "OPENAI_API_KEY".into(),
                    configured: false,
                    source: "none".into(),
                    masked_key: None,
                    cli_login: None,
                }],
            }),
        });
        assert!(!app.right_sidebar.provider_keys_loading);
        assert_eq!(
            app.provider_key_for(AgentType::Codex).unwrap().source,
            "none"
        );

        // Start editing and enter a secret draft.
        app.start_edit_provider_key(AgentType::Codex);
        app.right_sidebar.key_draft = "sk-secret-1234".into();
        assert_eq!(app.right_sidebar.editing_key_agent, Some(AgentType::Codex));

        // Failure keeps editor open and records inline error.
        app.right_sidebar.key_saving[codex_slot] = true;
        app.handle_action(AppAction::ProviderKeySaved {
            agent: AgentType::Codex,
            result: Err("invalid key".into()),
        });
        assert!(!app.right_sidebar.key_saving[codex_slot]);
        assert_eq!(
            app.right_sidebar.key_error[codex_slot].as_deref(),
            Some("invalid key")
        );
        assert_eq!(app.right_sidebar.editing_key_agent, Some(AgentType::Codex));

        // Success clears draft, closes editor, clears error, updates key info, and triggers models refresh.
        app.right_sidebar.key_saving[codex_slot] = true;
        let prev_req = app.right_sidebar.models_req_id[codex_slot];
        app.handle_action(AppAction::ProviderKeySaved {
            agent: AgentType::Codex,
            result: Ok(ProviderKeysResponse {
                keys: vec![ProviderKeyInfo {
                    agent: AgentType::Codex,
                    env_var: "OPENAI_API_KEY".into(),
                    configured: true,
                    source: "config".into(),
                    masked_key: Some("sk-…1234".into()),
                    cli_login: None,
                }],
            }),
        });
        assert!(!app.right_sidebar.key_saving[codex_slot]);
        assert!(app.right_sidebar.key_error[codex_slot].is_none());
        assert_eq!(app.right_sidebar.editing_key_agent, None);
        assert!(app.right_sidebar.key_draft.is_empty());
        let saved = app.provider_key_for(AgentType::Codex).unwrap();
        assert_eq!(saved.source, "config");
        assert_eq!(saved.masked_key.as_deref(), Some("sk-…1234"));
        assert!(app.right_sidebar.models_req_id[codex_slot] > prev_req);

        // Cancel clears draft and error.
        app.start_edit_provider_key(AgentType::Codex);
        app.right_sidebar.key_draft = "sk-temp".into();
        app.right_sidebar.key_error[codex_slot] = Some("err".into());
        app.cancel_edit_provider_key();
        assert_eq!(app.right_sidebar.editing_key_agent, None);
        assert!(app.right_sidebar.key_draft.is_empty());
        assert!(app.right_sidebar.key_error[codex_slot].is_none());
    }

    #[tokio::test]
    async fn stale_provider_keys_loaded_is_ignored_after_newer_fetch_or_save() {
        let cfg = crate::config::AppConfig {
            base_url: "http://127.0.0.1:7890".into(),
            auth_token: "test".into(),
            projects_root: None,
        };
        let client = DaemonClient::new(&cfg).unwrap();
        let mut app = TillrApp::new(
            tokio::runtime::Handle::current(),
            client,
            "/tmp".into(),
            None,
            None,
        );

        // Start a GET (req_id = 1)
        app.fetch_provider_keys();
        let stale_req_id = app.right_sidebar.provider_keys_req_id;
        assert_eq!(stale_req_id, 1);
        assert!(app.right_sidebar.provider_keys_loading);

        // A save starts before the GET resolves, bumping req_id and clearing loading flag.
        app.save_provider_key(AgentType::Codex, Some("sk-new-9999".into()));
        assert!(app.right_sidebar.provider_keys_req_id > stale_req_id);
        assert!(!app.right_sidebar.provider_keys_loading);

        // Save completes with the fresh key.
        app.handle_action(AppAction::ProviderKeySaved {
            agent: AgentType::Codex,
            result: Ok(ProviderKeysResponse {
                keys: vec![ProviderKeyInfo {
                    agent: AgentType::Codex,
                    env_var: "OPENAI_API_KEY".into(),
                    configured: true,
                    source: "config".into(),
                    masked_key: Some("sk-…9999".into()),
                    cli_login: None,
                }],
            }),
        });

        // Stale GET (req_id = 1) arrives later with pre-save state and must be ignored.
        app.handle_action(AppAction::ProviderKeysLoaded {
            req_id: stale_req_id,
            result: Ok(ProviderKeysResponse {
                keys: vec![ProviderKeyInfo {
                    agent: AgentType::Codex,
                    env_var: "OPENAI_API_KEY".into(),
                    configured: false,
                    source: "none".into(),
                    masked_key: None,
                    cli_login: None,
                }],
            }),
        });
        let current = app.provider_key_for(AgentType::Codex).unwrap();
        assert!(current.configured);
        assert_eq!(current.source, "config");
        assert_eq!(current.masked_key.as_deref(), Some("sk-…9999"));

        // A stale error response must also be ignored.
        app.handle_action(AppAction::ProviderKeysLoaded {
            req_id: stale_req_id,
            result: Err("stale network error".into()),
        });
        assert!(app.right_sidebar.provider_keys_error.is_none());

        // Matching req_id updates state normally.
        let fresh_req_id = app.right_sidebar.provider_keys_req_id;
        app.right_sidebar.provider_keys_loading = true;
        app.handle_action(AppAction::ProviderKeysLoaded {
            req_id: fresh_req_id,
            result: Ok(ProviderKeysResponse {
                keys: vec![ProviderKeyInfo {
                    agent: AgentType::Codex,
                    env_var: "OPENAI_API_KEY".into(),
                    configured: false,
                    source: "none".into(),
                    masked_key: None,
                    cli_login: None,
                }],
            }),
        });
        assert!(!app.right_sidebar.provider_keys_loading);
        assert_eq!(
            app.provider_key_for(AgentType::Codex).unwrap().source,
            "none"
        );
    }

    #[test]
    fn native_draft_converts_empty_fields_to_null() {
        let draft = NativeConfigDraft {
            billing_mode: Some(NativeBillingMode::Local),
            base_url: "  ".into(),
            model: " gpt-4o ".into(),
            local_base_url: String::new(),
            local_model: "qwen2.5-coder".into(),
        };
        let v = serde_json::to_value(draft.to_request()).unwrap();
        assert_eq!(
            v,
            serde_json::json!({
                "billingMode": "local",
                "baseUrl": null,
                "model": "gpt-4o",
                "localBaseUrl": null,
                "localModel": "qwen2.5-coder",
            })
        );
    }

    #[test]
    fn native_blocked_only_for_api_key_without_key() {
        assert!(native_billing_blocked(
            NativeBillingMode::ApiKey,
            Some(false)
        ));
        assert!(!native_billing_blocked(
            NativeBillingMode::ApiKey,
            Some(true)
        ));
        assert!(!native_billing_blocked(NativeBillingMode::ApiKey, None));
        assert!(!native_billing_blocked(
            NativeBillingMode::Local,
            Some(false)
        ));
    }

    #[test]
    fn native_models_cache_is_per_billing_mode() {
        use NativeBillingMode::*;
        assert!(native_models_cache_valid(Some(ApiKey), Some(ApiKey)));
        assert!(!native_models_cache_valid(Some(ApiKey), Some(Local)));
        assert!(!native_models_cache_valid(None, Some(Local)));
    }

    #[tokio::test]
    async fn native_session_request_carries_billing_mode_only_for_native() {
        let cfg = crate::config::AppConfig {
            base_url: "http://127.0.0.1:7890".into(),
            auth_token: "test".into(),
            projects_root: None,
        };
        let client = DaemonClient::new(&cfg).unwrap();
        let mut app = TillrApp::new(
            tokio::runtime::Handle::current(),
            client,
            "/tmp".into(),
            None,
            None,
        );
        app.launch_opts.effort = Some(EffortLevel::High);
        // No choice and no config yet: what the UI shows (api-key) is what is sent.
        let none = app.build_create_session_request(AgentType::Native, "/tmp".into(), None);
        assert_eq!(none.billing_mode, Some(NativeBillingMode::ApiKey));

        app.select_native_billing(NativeBillingMode::Local);
        let native = app.build_create_session_request(
            AgentType::Native,
            "/tmp".into(),
            Some(ClaudePermissionMode::Plan),
        );
        assert_eq!(native.billing_mode, Some(NativeBillingMode::Local));
        assert_eq!(native.effort, None);
        assert_eq!(native.permission_mode, None);
        let json = serde_json::to_value(&native).unwrap();
        assert_eq!(json["billingMode"], "local");
        assert!(json.get("effort").is_none());
        assert!(json.get("permissionMode").is_none());

        let claude = app.build_create_session_request(AgentType::Claude, "/tmp".into(), None);
        assert_eq!(claude.billing_mode, None);
    }

    #[tokio::test]
    async fn selecting_native_billing_resets_model_and_follows_config_until_touched() {
        let cfg = crate::config::AppConfig {
            base_url: "http://127.0.0.1:7890".into(),
            auth_token: "test".into(),
            projects_root: None,
        };
        let client = DaemonClient::new(&cfg).unwrap();
        let mut app = TillrApp::new(
            tokio::runtime::Handle::current(),
            client,
            "/tmp".into(),
            None,
            None,
        );
        app.native_config = Some(NativeConfigInfo {
            billing_mode: NativeBillingMode::Local,
            base_url: None,
            model: None,
            local_base_url: None,
            local_model: None,
        });
        assert_eq!(app.native_billing_mode(), NativeBillingMode::Local);
        app.launch_opts
            .set_model_for(AgentType::Native, Some("m".into()), None, None);
        app.select_native_billing(NativeBillingMode::Local);
        assert_eq!(app.launch_opts.model_for(AgentType::Native), Some("m"));
        app.select_native_billing(NativeBillingMode::ApiKey);
        assert_eq!(app.launch_opts.model_for(AgentType::Native), None);
        assert_eq!(app.native_billing_mode(), NativeBillingMode::ApiKey);
    }

    fn cfg_info(mode: NativeBillingMode) -> NativeConfigInfo {
        NativeConfigInfo {
            billing_mode: mode,
            base_url: None,
            model: None,
            local_base_url: None,
            local_model: None,
        }
    }

    #[tokio::test]
    async fn swap_client_discards_responses_of_the_old_connection() {
        let mut app = quick_reply_app();
        let old_tx = app.action_tx.clone();
        let cfg = crate::config::AppConfig {
            base_url: "http://127.0.0.1:1".into(),
            auth_token: "t".into(),
            projects_root: None,
        };
        app.remote.toggling = true;
        app.handoff_busy = Some("s".into());
        app.right_sidebar.testing_connection = true;
        app.swap_client(&cfg, crate::connection::ClientSettings::default());
        assert!(!app.remote.toggling);
        assert!(app.handoff_busy.is_none());
        assert!(!app.right_sidebar.testing_connection);
        assert!(old_tx.send(AppAction::ProjectsLoaded(Ok(vec![]))).is_err());
        assert!(old_tx.is_closed());
        app.poll_channels();
        assert!(app.projects.is_empty());
        assert_eq!(app.client.base_url(), "http://127.0.0.1:1");
        // The new connection's own channel still works.
        assert!(!app.action_tx.is_closed());
    }

    #[tokio::test]
    async fn remote_access_toggle_error_survives_refresh_and_stale_loads_drop() {
        use crate::remote_access::RemoteAccessStatus;
        let mut app = quick_reply_app();
        app.remote.req_id = 5;
        // A load in flight when the user toggles is invalidated.
        app.toggle_remote_access(true);
        assert!(app.remote.toggling);
        let stale = app.remote.req_id.wrapping_sub(1);
        app.handle_action(AppAction::RemoteAccessLoaded {
            req_id: stale,
            keep_error: false,
            result: Ok(RemoteAccessStatus::default()),
        });
        assert!(app.remote.status.is_none());
        // Loads are ignored while toggling, even with the current id.
        app.handle_action(AppAction::RemoteAccessLoaded {
            req_id: app.remote.req_id,
            keep_error: false,
            result: Ok(RemoteAccessStatus::default()),
        });
        assert!(app.remote.status.is_none());
        // Failed toggle: error shown, follow-up refresh must not clear it.
        app.handle_action(AppAction::RemoteAccessToggled(Err(
            "Tailscale not detected".into(),
        )));
        assert!(!app.remote.toggling);
        assert_eq!(app.remote.error.as_deref(), Some("Tailscale not detected"));
        let id = app.remote.req_id;
        app.handle_action(AppAction::RemoteAccessLoaded {
            req_id: id,
            keep_error: true,
            result: Ok(RemoteAccessStatus::default()),
        });
        assert!(app.remote.status.is_some());
        assert_eq!(app.remote.error.as_deref(), Some("Tailscale not detected"));
        // A user-initiated load clears it.
        app.fetch_remote_access();
        let id = app.remote.req_id;
        app.handle_action(AppAction::RemoteAccessLoaded {
            req_id: id,
            keep_error: false,
            result: Ok(RemoteAccessStatus::default()),
        });
        assert!(app.remote.error.is_none());
        // Successful toggle clears the error too.
        app.remote.error = Some("x".into());
        app.remote.toggling = true;
        app.handle_action(AppAction::RemoteAccessToggled(Ok(
            RemoteAccessStatus::default(),
        )));
        assert!(app.remote.error.is_none());
    }

    #[tokio::test]
    async fn remote_transport_mutation_invalidates_stale_polls_and_clears_selection_on_error() {
        use crate::remote_access::RemoteAccessStatus;
        let mut app = quick_reply_app();
        app.remote.req_id = 10;
        let stale_id = app.remote.req_id;
        app.remote.selected_transport = Some("cloudflare".into());
        app.remote.pending_cloudflare_activation = true;

        app.set_remote_transport("cloudflare");
        assert!(app.remote.saving);
        assert!(app.remote.req_id > stale_id);
        assert!(!app.remote.loading);

        // Stale GET arriving during mutation is ignored.
        app.handle_action(AppAction::RemoteAccessLoaded {
            req_id: stale_id,
            keep_error: false,
            result: Ok(RemoteAccessStatus::default()),
        });
        assert!(app.remote.status.is_none());

        // Background poll does not start while saving.
        let saving_req_id = app.remote.req_id;
        app.poll_remote_access();
        assert_eq!(app.remote.req_id, saving_req_id);
        assert!(!app.remote.loading);

        // Failed transport change clears local selection & pending activation and displays error.
        app.handle_action(AppAction::RemoteTransportPosted {
            transport: "cloudflare".into(),
            result: Err("Use an auth token of at least 32 characters.".into()),
        });
        assert!(!app.remote.saving);
        assert_eq!(app.remote.selected_transport, None);
        assert!(!app.remote.pending_cloudflare_activation);
        assert_eq!(
            app.remote.error.as_deref(),
            Some("Use an auth token of at least 32 characters.")
        );

        // Stale GET arriving after failure must not wipe status or error.
        app.handle_action(AppAction::RemoteAccessLoaded {
            req_id: stale_id,
            keep_error: false,
            result: Ok(RemoteAccessStatus::default()),
        });
        assert!(app.remote.status.is_none());
        assert_eq!(
            app.remote.error.as_deref(),
            Some("Use an auth token of at least 32 characters.")
        );

        // Background poll preserves error when it succeeds.
        app.poll_remote_access();
        let poll_id = app.remote.req_id;
        app.handle_action(AppAction::RemoteAccessLoaded {
            req_id: poll_id,
            keep_error: true,
            result: Ok(RemoteAccessStatus::default()),
        });
        assert!(app.remote.status.is_some());
        assert_eq!(
            app.remote.error.as_deref(),
            Some("Use an auth token of at least 32 characters.")
        );
    }

    #[tokio::test]
    async fn remote_address_save_keeps_text_on_failure_and_waits_on_restart() {
        let mut app = quick_reply_app();
        let st = serde_json::from_str(r#"{"address":null}"#).unwrap();
        app.remote.set_status(st);
        app.remote.address_input = "bad".into();
        app.save_remote_address();
        assert!(app.remote.saving);
        app.handle_action(AppAction::RemoteAddressPosted(Err("Invalid".into())));
        assert_eq!(app.remote.error.as_deref(), Some("Invalid"));
        assert_eq!(app.remote.address_input, "bad");
        assert!(!app.remote.saving && !app.remote.toggling);
        app.save_remote_address();
        app.handle_action(AppAction::RemoteAddressPosted(Ok(true)));
        assert!(app.remote.toggling);
    }

    #[tokio::test]
    async fn stale_native_config_get_cannot_overwrite_a_save() {
        let cfg = crate::config::AppConfig {
            base_url: "http://127.0.0.1:7890".into(),
            auth_token: "test".into(),
            projects_root: None,
        };
        let client = DaemonClient::new(&cfg).unwrap();
        let mut app = TillrApp::new(
            tokio::runtime::Handle::current(),
            client,
            "/tmp".into(),
            None,
            None,
        );
        app.fetch_native_config();
        let get_id = app.native_config_req_id;
        app.save_native_config();
        assert_ne!(app.native_config_req_id, get_id);
        app.handle_action(AppAction::NativeConfigSaved(Ok(cfg_info(
            NativeBillingMode::Local,
        ))));
        // The older GET answers late with the pre-save value and must be dropped.
        app.handle_action(AppAction::NativeConfigLoaded {
            req_id: get_id,
            result: Ok(cfg_info(NativeBillingMode::ApiKey)),
        });
        assert_eq!(
            app.native_config.as_ref().map(|c| c.billing_mode),
            Some(NativeBillingMode::Local)
        );
    }

    #[tokio::test]
    async fn changed_default_billing_resets_native_launch_model() {
        let cfg = crate::config::AppConfig {
            base_url: "http://127.0.0.1:7890".into(),
            auth_token: "test".into(),
            projects_root: None,
        };
        let client = DaemonClient::new(&cfg).unwrap();
        let mut app = TillrApp::new(
            tokio::runtime::Handle::current(),
            client,
            "/tmp".into(),
            None,
            None,
        );
        app.native_config = Some(cfg_info(NativeBillingMode::ApiKey));
        app.launch_opts
            .set_model_for(AgentType::Native, Some("m".into()), None, None);
        // Same mode: model kept.
        app.apply_native_config(cfg_info(NativeBillingMode::ApiKey), true);
        assert_eq!(app.launch_opts.model_for(AgentType::Native), Some("m"));
        // Default flips under an untouched toggle: model reset.
        app.apply_native_config(cfg_info(NativeBillingMode::Local), true);
        assert_eq!(app.launch_opts.model_for(AgentType::Native), None);
        // An explicit choice is not affected by the default changing.
        app.select_native_billing(NativeBillingMode::ApiKey);
        app.launch_opts
            .set_model_for(AgentType::Native, Some("m2".into()), None, None);
        app.apply_native_config(cfg_info(NativeBillingMode::ApiKey), true);
        assert_eq!(app.launch_opts.model_for(AgentType::Native), Some("m2"));
    }

    fn test_app_with_session(session_id: &str) -> TillrApp {
        let cfg = crate::config::AppConfig {
            base_url: "http://127.0.0.1:7890".into(),
            auth_token: "test".into(),
            projects_root: None,
        };
        let client = DaemonClient::new(&cfg).unwrap();
        let mut app = TillrApp::new(
            tokio::runtime::Handle::current(),
            client,
            "/tmp".into(),
            None,
            None,
        );
        app.active_session = Some(ActiveSession {
            session_id: session_id.into(),
            agent: AgentType::Claude,
            cwd: "/tmp".into(),
            project_cwd: None,
            conversation_id: Some("c1".into()),
            title: "Test".into(),
            status: SessionStatus::Running,
            model: None,
            chrome: false,
            effort: None,
            disable_skills: false,
            disabled_skill_ids: None,
            safe_mode: false,
            enabled_mcps: None,
            billing_mode: None,
            last_seq: 1,
            resume_user_seq: None,
        });
        app
    }

    fn test_side(id: &str, status: SideAgentStatus, started_at: &str) -> SideAgentInfo {
        SideAgentInfo {
            id: id.into(),
            session_id: "s1".into(),
            agent: AgentType::Claude,
            text: "check tests".into(),
            status,
            started_at: started_at.into(),
            ended_at: (status != SideAgentStatus::Running)
                .then(|| "2026-12-26T10:02:00.000Z".into()),
            output: String::new(),
            error: None,
            isolated: true,
            branch: Some(format!("helm/side-{id}")),
            worktree_path: Some(format!("/wt/{id}")),
            files_changed: Some(2),
        }
    }

    #[tokio::test]
    async fn send_side_actions_cover_started_queued_sent_and_outdated_404() {
        let mut app = test_app_with_session("s1");

        // Started adds the card and updates queue.
        let side = test_side(
            "abcdef123456",
            SideAgentStatus::Running,
            "2026-12-26T10:00:00.000Z",
        );
        app.handle_action(AppAction::SideSent {
            session_id: "s1".into(),
            restore_draft: Some(("check tests".into(), vec![])),
            result: Ok(SendSideResponse {
                outcome: SendSideOutcome::Started,
                side: Some(side),
                reason: None,
                queue: vec![QueuedMessageItem {
                    id: "q2".into(),
                    text: "later".into(),
                    images: None,
                    created_at: "2026-12-26T10:00:00.000Z".into(),
                }],
            }),
        });
        assert_eq!(app.sides.entries.len(), 1);
        assert_eq!(app.queued_messages.len(), 1);
        assert_eq!(app.queued_messages[0].id, "q2");

        // Queued displays fallback notice with reason.
        app.handle_action(AppAction::SideSent {
            session_id: "s1".into(),
            restore_draft: None,
            result: Ok(SendSideResponse {
                outcome: SendSideOutcome::Queued,
                side: None,
                reason: Some("limit reached".into()),
                queue: vec![],
            }),
        });
        assert_eq!(
            app.side_notice.as_deref(),
            Some("Added to the queue: limit reached")
        );

        // Sent clears interrupted state.
        app.interrupted = Some(TurnInterruption {
            reason: InterruptionReason::ProcessExit,
            at: "2026-12-26T10:00:00.000Z".into(),
        });
        app.handle_action(AppAction::SideSent {
            session_id: "s1".into(),
            restore_draft: None,
            result: Ok(SendSideResponse {
                outcome: SendSideOutcome::Sent,
                side: None,
                reason: None,
                queue: vec![],
            }),
        });
        assert!(app.interrupted.is_none());

        // 404 without "session" shows outdated daemon message and restores draft.
        app.handle_action(AppAction::SideSent {
            session_id: "s1".into(),
            restore_draft: Some(("keep me".into(), vec![])),
            result: Err("HTTP 404: Route not found".into()),
        });
        assert_eq!(
            app.side_notice.as_deref(),
            Some(crate::side_agent::OUTDATED_DAEMON_SIDE_MESSAGE)
        );
        assert_eq!(app.composer, "keep me");

        // 404 mentioning "session" keeps the raw error.
        app.composer.clear();
        app.handle_action(AppAction::SideSent {
            session_id: "s1".into(),
            restore_draft: Some(("keep me 2".into(), vec![])),
            result: Err("HTTP 404: Session not found".into()),
        });
        assert_eq!(
            app.side_notice.as_deref(),
            Some("HTTP 404: Session not found")
        );
        assert_eq!(app.composer, "keep me 2");
    }

    #[tokio::test]
    async fn queued_side_remove_error_preserves_order_and_avoids_dupes() {
        let mut app = test_app_with_session("s1");
        app.queued_messages = vec![
            QueuedMessage {
                id: "q0".into(),
                text: "first".into(),
                images: vec![],
            },
            QueuedMessage {
                id: "q2".into(),
                text: "third".into(),
                images: vec![],
            },
        ];
        let item = QueuedMessage {
            id: "q1".into(),
            text: "second".into(),
            images: vec![],
        };

        // Failed DELETE restores non-first item at its original position.
        app.queued_sending.insert("q1".into());
        app.handle_action(AppAction::QueuedActionFinished {
            session_id: "s1".into(),
            pos: 1,
            item: item.clone(),
            outcome: QueuedActionOutcome::RemoveFailed("network down".into()),
        });
        assert!(!app.queued_sending.contains("q1"));
        assert_eq!(
            app.queued_messages
                .iter()
                .map(|m| m.id.as_str())
                .collect::<Vec<_>>(),
            vec!["q0", "q1", "q2"]
        );

        // If QueueUpdated already re-inserted q1, RemoveFailed must not duplicate it.
        app.queued_sending.insert("q1".into());
        app.handle_action(AppAction::QueuedActionFinished {
            session_id: "s1".into(),
            pos: 1,
            item: item.clone(),
            outcome: QueuedActionOutcome::RemoveFailed("network down".into()),
        });
        assert_eq!(
            app.queued_messages
                .iter()
                .map(|m| m.id.as_str())
                .collect::<Vec<_>>(),
            vec!["q0", "q1", "q2"]
        );

        // remove_queued_message ignores items currently in queued_sending.
        app.queued_sending.insert("q1".into());
        app.remove_queued_message(1);
        assert_eq!(app.queued_messages.len(), 3);
        app.queued_sending.remove("q1");

        // AlreadyGone updates queue without failing.
        app.queued_sending.insert("q1".into());
        app.handle_action(AppAction::QueuedActionFinished {
            session_id: "s1".into(),
            pos: 1,
            item: item.clone(),
            outcome: QueuedActionOutcome::AlreadyGone(vec![]),
        });
        assert!(!app.queued_sending.contains("q1"));
        assert!(app.queued_messages.is_empty());

        // Failed re-enqueue with non-empty composer appends text and warns instead of dropping.
        app.composer = "new draft".into();
        app.handle_action(AppAction::QueuedActionFinished {
            session_id: "s1".into(),
            pos: 0,
            item,
            outcome: QueuedActionOutcome::SendFailed {
                error: "HTTP 500: boom".into(),
                reenqueue: Err("offline".into()),
            },
        });
        assert_eq!(app.composer, "new draft\n\nsecond");
        assert!(
            app.side_notice
                .as_deref()
                .is_some_and(|n| n.contains("appended to composer"))
        );
    }

    #[tokio::test]
    async fn queued_side_pipeline_completes_reenqueue_even_after_session_switch() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let mut seen = Vec::new();
            for (status, body) in [
                ("200 OK", r#"{"removed":true,"queue":[]}"#),
                ("500 Internal Server Error", r#"{"error":"boom"}"#),
                (
                    "200 OK",
                    r#"{"queue":[{"id":"q-re","text":"keep me","createdAt":"2026-12-26T10:00:00.000Z"}]}"#,
                ),
            ] {
                let (mut sock, _) = listener.accept().await.unwrap();
                let mut buf = [0u8; 4096];
                let n = sock.read(&mut buf).await.unwrap();
                let req = String::from_utf8_lossy(&buf[..n]);
                let first_line = req.lines().next().unwrap_or("").to_string();
                seen.push(first_line);
                let resp = format!(
                    "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                sock.write_all(resp.as_bytes()).await.unwrap();
                // Pause briefly after DELETE so caller switches active session before POST/re-enqueue.
                if seen.len() == 1 {
                    tokio::time::sleep(std::time::Duration::from_millis(60)).await;
                }
            }
            seen
        });

        let client = DaemonClient::new(&crate::config::AppConfig {
            base_url: format!("http://{addr}"),
            auth_token: "test".into(),
            projects_root: None,
        })
        .unwrap();
        let mut app = TillrApp::new(
            tokio::runtime::Handle::current(),
            client,
            "/tmp".into(),
            None,
            None,
        );
        app.active_session = Some(ActiveSession {
            session_id: "s1".into(),
            agent: AgentType::Claude,
            cwd: "/tmp".into(),
            project_cwd: None,
            conversation_id: Some("c1".into()),
            title: "One".into(),
            status: SessionStatus::Running,
            model: None,
            chrome: false,
            effort: None,
            disable_skills: false,
            disabled_skill_ids: None,
            safe_mode: false,
            enabled_mcps: None,
            billing_mode: None,
            last_seq: 1,
            resume_user_seq: None,
        });
        app.queued_messages.push(QueuedMessage {
            id: "q1".into(),
            text: "keep me".into(),
            images: vec![],
        });
        app.send_queued_side("q1");

        // Switch away to a completely different session mid-flight.
        app.active_session.as_mut().unwrap().session_id = "s2".into();

        let seen = server.await.unwrap();
        assert_eq!(seen.len(), 3);
        assert!(seen[0].starts_with("DELETE /api/sessions/s1/queue/q1 "));
        assert!(seen[1].starts_with("POST /api/sessions/s1/side "));
        assert!(seen[2].starts_with("POST /api/sessions/s1/queue "));
    }

    #[tokio::test]
    async fn side_events_disconnect_diff_and_discard_lifecycle() {
        let mut app = test_app_with_session("s1");
        let req_id = app.open_req_id;
        app.handle_action(AppAction::SessionCreated {
            req_id,
            title: "Test".into(),
            result: Ok(CreateSessionResponse {
                session_id: "s1".into(),
                handoff_from_session_id: None,
                agent: AgentType::Claude,
                cwd: "/tmp".into(),
                project_cwd: None,
                conversation_id: Some("c1".into()),
                status: SessionStatus::Running,
                latest_seq: Some(1),
                resume_from_seq: Some(0),
                interrupted: None,
                model: None,
                chrome: None,
                effort: None,
                effort_pending: false,
                disable_skills: None,
                disabled_skill_ids: None,
                safe_mode: None,
                enabled_mcps: None,
                worktree_path: None,
                worktree_branch: None,
                queued_messages: None,
                subagents: None,
                side_agents: vec![test_side(
                    "a1",
                    SideAgentStatus::Running,
                    "2026-12-26T10:01:00.000Z",
                )],
                billing_mode: None,
            }),
        });
        // History arrives after SessionCreated and reanchors the card.
        app.handle_action(AppAction::HistoryLoaded {
            req_id,
            result: Ok(vec![
                ChatMessage {
                    id: "m1".into(),
                    role: MessageRole::User,
                    text: "first".into(),
                    images: None,
                    thinking: None,
                    tool_calls: None,
                    parts: None,
                    question_options: None,
                    usage: None,
                    created_at: "2026-12-26T10:00:00.000Z".into(),
                    source: None,
                },
                ChatMessage {
                    id: "m2".into(),
                    role: MessageRole::Assistant,
                    text: "reply".into(),
                    images: None,
                    thinking: None,
                    tool_calls: None,
                    parts: None,
                    question_options: None,
                    usage: None,
                    created_at: "2026-12-26T10:02:00.000Z".into(),
                    source: None,
                },
            ]),
        });
        assert_eq!(app.sides.entries.len(), 1);
        assert_eq!(app.sides.entries[0].after_message_count, 1);

        // Stream disconnect fails still-running side agents as "Daemon restarted".
        app.handle_stream_signal(StreamSignal::Disconnected {
            session_id: "s1".into(),
            reason: "connection closed".into(),
        });
        assert_eq!(app.sides.entries[0].info.status, SideAgentStatus::Failed);
        assert_eq!(
            app.sides.entries[0].info.error.as_deref(),
            Some("Daemon restarted")
        );

        // Diff modal load and discard mark entry discarded.
        app.modal = Some(Modal::SideDiff(crate::side_agent::SideDiffModal {
            side_id: "a1".into(),
            branch: Some("helm/side-a1".into()),
            loading: true,
            diff: None,
            error: None,
        }));
        app.handle_action(AppAction::SideDiffLoaded {
            session_id: "s1".into(),
            side_id: "a1".into(),
            result: Ok("+hello".into()),
        });
        assert!(matches!(
            app.modal,
            Some(Modal::SideDiff(ref m)) if !m.loading && m.diff.as_deref() == Some("+hello")
        ));

        app.side_discard_pending.insert("a1".into());
        app.handle_action(AppAction::SideWorktreeDiscarded {
            session_id: "s1".into(),
            side_id: "a1".into(),
            result: Ok(true),
        });
        assert!(!app.side_discard_pending.contains("a1"));
        assert!(app.sides.entries[0].discarded);

        // Cancel error / clear lifecycle.
        app.side_cancel_pending.insert("a2".into());
        app.handle_action(AppAction::SideCancelled {
            session_id: "s1".into(),
            side_id: "a2".into(),
            result: Ok(false),
        });
        assert!(!app.side_cancel_pending.contains("a2"));
        assert!(app.side_errors.contains_key("a2"));
        app.handle_stream_signal(StreamSignal::Event {
            session_id: "s1".into(),
            event: SequencedEvent {
                seq: 10,
                timestamp: String::new(),
                event: StreamEventPayload::SideFinished {
                    side: test_side("a2", SideAgentStatus::Cancelled, "2026-12-26T10:03:00.000Z"),
                },
            },
        });
        assert!(!app.side_errors.contains_key("a2"));
    }
}
