use crate::browse::{self, BrowseState};
use crate::browser::{ApprovalModal, BrowserState, PendingApproval};
use crate::client::{BrowseError, DaemonClient, StreamSignal};
use crate::clipboard::{
    ClipboardContent, copy_to_clipboard, extract_last_code_block, read_clipboard,
    try_load_image_from_text,
};
use crate::commands::{
    self, AgentCommandMode, CommandEntry, CommandGroup, EntryAction, Parsed, TillrCommand,
};
use crate::extensions::{self, ExtView};
use crate::handoff::{HandoffContext, HandoffField, HandoffHit, HandoffModal};
use crate::popup::{ItemKind, Popup, PopupItem, PopupOutcome};
use crate::protocol::*;
use crate::schedules::{
    self, ScheduleAction, ScheduleAppAction, ScheduleCommand, ScheduleCommandContext,
    ScheduleDefaults, ScheduleJob, SchedulesModalState, SchedulesState,
};
use crate::selection::{ChatText, Point, Selection};
use crate::settings::{self, InputKind, InputModal, InputOutcome, InputSubmit, SettingsData};
use chrono::Utc;
use crossterm::event::{KeyCode, KeyEvent, KeyModifiers, MouseButton, MouseEvent, MouseEventKind};
use ratatui::layout::{Position, Rect};
use std::collections::{BTreeSet, HashMap, VecDeque};
use tokio::sync::mpsc;
use tokio::task::JoinHandle;

#[derive(Debug, Clone, Default)]
pub struct LayoutAreas {
    pub header: Rect,
    pub session_bar: Rect,
    pub session_agent: Rect,
    pub chat: Rect,
    pub composer: Rect,
    pub modal: Option<Rect>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ComposerMode {
    Normal,
    Insert,
}

/// Entries kept in each composer undo/redo stack.
const UNDO_LIMIT: usize = 200;

/// Composer snapshots (text and cursor) for undo/redo, reset on send.
#[derive(Debug, Default)]
pub struct UndoHistory {
    undo: Vec<(String, usize)>,
    redo: Vec<(String, usize)>,
    /// Bumped on reset, so the edit that sent the message is not recorded.
    epoch: u64,
}

impl UndoHistory {
    fn push(stack: &mut Vec<(String, usize)>, snapshot: (String, usize)) {
        if stack.len() == UNDO_LIMIT {
            stack.remove(0);
        }
        stack.push(snapshot);
    }

    fn reset(&mut self) {
        self.undo.clear();
        self.redo.clear();
        self.epoch += 1;
    }
}

/// Left-button gesture in progress.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Drag {
    Chat,
    /// Char index under the press.
    Composer(usize),
}

/// Composer scroll position held while the cursor and text length are unchanged.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ComposerPin {
    pub scroll: usize,
    pub cursor: usize,
    pub len: usize,
}

/// How many times a chat lost to a daemon restart is reopened before giving up.
const MAX_REOPEN_ATTEMPTS: u32 = 5;

/// Prompt sent by `/resume` after an interrupted turn (same text as the desktop client).
pub const RESUME_PROMPT: &str = "Continue from where you left off.";

/// Result of taking a queued item off the daemon queue and forwarding it to
/// either `send_side` (parallel) or `interrupt_and_send` (explicit Stop & send).
#[derive(Debug)]
pub enum QueuedForwardOutcome {
    AlreadySent(Vec<QueuedMessageItem>),
    SideStarted(SendSideResponse),
    InterruptSent(Vec<QueuedMessageItem>),
    RemoveFailed(String),
    ForwardFailedReenqueued {
        error: String,
        queue: Vec<QueuedMessageItem>,
    },
    ForwardFailedLost {
        error: String,
        queue: Vec<QueuedMessageItem>,
        text: String,
        images: Vec<ImageAttachment>,
    },
}

/// DELETE the item, then start a parallel side agent. Stops if already dispatched;
/// re-enqueues if `send_side` fails so the message is never lost.
async fn send_queued_side_flow(
    client: &DaemonClient,
    session_id: &str,
    item: QueuedMessageItem,
) -> QueuedForwardOutcome {
    let queue_after_remove = match client.remove_queued_message(session_id, &item.id).await {
        Err(e) => return QueuedForwardOutcome::RemoveFailed(e.to_string()),
        Ok((false, queue)) => return QueuedForwardOutcome::AlreadySent(queue),
        Ok((true, queue)) => queue,
    };
    let images = item.images.unwrap_or_default();
    let images_opt = (!images.is_empty()).then(|| images.clone());
    match client
        .send_side(session_id, item.text.clone(), images_opt.clone())
        .await
    {
        Ok(resp) => QueuedForwardOutcome::SideStarted(resp),
        Err(err) => {
            let error = err.to_string();
            match client
                .enqueue_message(session_id, item.text.clone(), images_opt)
                .await
            {
                Ok(queue) => QueuedForwardOutcome::ForwardFailedReenqueued { error, queue },
                Err(_) => QueuedForwardOutcome::ForwardFailedLost {
                    error,
                    queue: queue_after_remove,
                    text: item.text,
                    images,
                },
            }
        }
    }
}

/// DELETE the item, then interrupt-and-send it; stops after the DELETE when the daemon
/// no longer had the item (it was already dispatched). Re-enqueues on failure.
async fn send_queued_now_flow(
    client: &DaemonClient,
    session_id: &str,
    item: QueuedMessageItem,
) -> QueuedForwardOutcome {
    let queue_after_remove = match client.remove_queued_message(session_id, &item.id).await {
        Err(e) => return QueuedForwardOutcome::RemoveFailed(e.to_string()),
        Ok((false, queue)) => return QueuedForwardOutcome::AlreadySent(queue),
        Ok((true, queue)) => queue,
    };
    let images = item.images.unwrap_or_default();
    let images_opt = (!images.is_empty()).then(|| images.clone());
    match client
        .interrupt_and_send(session_id, Some(item.text.clone()), images_opt.clone())
        .await
    {
        Ok(queue) => QueuedForwardOutcome::InterruptSent(queue),
        Err(err) => {
            let error = err.to_string();
            match client
                .enqueue_message(session_id, item.text.clone(), images_opt)
                .await
            {
                Ok(queue) => QueuedForwardOutcome::ForwardFailedReenqueued { error, queue },
                Err(_) => QueuedForwardOutcome::ForwardFailedLost {
                    error,
                    queue: queue_after_remove,
                    text: item.text,
                    images,
                },
            }
        }
    }
}

fn format_side_error(err: &str) -> String {
    if err.contains("HTTP 404") && !err.to_lowercase().contains("session") {
        "This daemon does not support Send now yet. Update the tillr daemon, or use Queue or Stop & send.".to_string()
    } else {
        format!("Send now failed: {err}")
    }
}

/// One popup row for a queued message: `N preview`, newlines flattened.
fn queue_preview(n: usize, item: &QueuedMessageItem) -> String {
    let flat: String = item.text.split_whitespace().collect::<Vec<_>>().join(" ");
    let body = if flat.is_empty() {
        let k = item.images.as_ref().map_or(0, Vec::len);
        format!("[{k} image(s)]")
    } else if flat.chars().count() > 60 {
        format!("{}…", flat.chars().take(60).collect::<String>())
    } else {
        flat
    };
    format!("{n} {body}")
}

fn draft_title(path: &str) -> String {
    let folder = std::path::Path::new(path)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("new chat");
    format!("New ({folder})")
}

#[derive(Debug, Clone)]
pub struct ActiveSession {
    /// Empty while `draft` (no daemon session exists yet).
    pub session_id: String,
    /// Client-side only chat: the daemon session is created on the first message.
    pub draft: bool,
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
    /// The running turn still uses another effort.
    pub effort_pending: bool,
    pub disable_skills: bool,
    pub safe_mode: bool,
    /// `None` = global default, `Some([])` = no MCP servers.
    pub enabled_mcps: Option<Vec<String>>,
    /// Known only for chats created in this run; not patchable.
    pub permission_mode: Option<ClaudePermissionMode>,
    pub last_seq: u64,
    /// Messages waiting for the running turn to finish (daemon-owned, mirrored here).
    pub queue: Vec<QueuedMessageItem>,
    /// Queue item IDs with an in-flight forward (`send_side` / `interrupt_and_send`).
    pub queued_sending: std::collections::HashSet<String>,
    /// Side agent IDs with an in-flight `DELETE .../worktree` request.
    pub side_discarding: std::collections::HashSet<String>,
    /// Background subagents of this chat (replaced on every update).
    pub subagents: Vec<SubagentInfo>,
    /// Parallel "Send now" side agents attached to this session.
    pub side_agents: crate::side_agent::SideState,
    /// Set when the last turn was cut off (agent exit / daemon restart).
    pub interrupted: Option<TurnInterruption>,
    /// Draft only: create the session in an isolated git worktree (one-shot).
    pub worktree: bool,
    /// Branch of the session's isolated worktree, when it has one.
    pub worktree_branch: Option<String>,
    /// Draft only: source session of a quick carry-over, sent when creating the session.
    pub handoff_from_session_id: Option<String>,
}

impl ActiveSession {
    /// A client-side chat with default settings; nothing exists on the daemon yet.
    pub fn new_draft(
        agent: AgentType,
        cwd: String,
        permission_mode: Option<ClaudePermissionMode>,
    ) -> Self {
        let title = draft_title(&cwd);
        Self {
            session_id: String::new(),
            draft: true,
            agent,
            cwd,
            project_cwd: None,
            conversation_id: None,
            title,
            status: SessionStatus::Idle,
            model: None,
            chrome: false,
            effort: None,
            effort_pending: false,
            disable_skills: false,
            safe_mode: false,
            enabled_mcps: None,
            permission_mode: if agent == AgentType::Claude {
                permission_mode
            } else {
                None
            },
            last_seq: 0,
            queue: Vec::new(),
            queued_sending: std::collections::HashSet::new(),
            side_discarding: std::collections::HashSet::new(),
            subagents: Vec::new(),
            side_agents: crate::side_agent::SideState::default(),
            interrupted: None,
            worktree: false,
            worktree_branch: None,
            handoff_from_session_id: None,
        }
    }

    pub fn label_path(&self) -> &str {
        label_path(&self.cwd, self.project_cwd.as_deref())
    }

    pub fn is_worktree(&self) -> bool {
        is_worktree(&self.cwd, self.project_cwd.as_deref())
    }

    /// Records the project behind a worktree `cwd`; a draft is named after it.
    fn set_project_cwd(&mut self, project_cwd: Option<String>) {
        self.project_cwd = project_cwd;
        if self.draft {
            self.title = draft_title(self.label_path());
        }
    }

    /// Request that creates a daemon session carrying the draft's settings.
    fn create_request(&self) -> CreateSessionRequest {
        CreateSessionRequest {
            agent: self.agent,
            cwd: self.cwd.clone(),
            conversation_id: None,
            permission_mode: self.permission_mode,
            model: self.model.clone(),
            effort: self.effort,
            disable_skills: self.disable_skills.then_some(true),
            safe_mode: self.safe_mode.then_some(true),
            chrome: self.chrome.then_some(true),
            enabled_mcps: self.enabled_mcps.clone(),
            worktree: self.worktree.then_some(true),
            handoff_from_session_id: self.handoff_from_session_id.clone(),
        }
    }

    /// Applies a settings change locally (drafts have no daemon session to PATCH).
    fn apply_update(&mut self, req: &UpdateSessionRequest) {
        if let Some(ref m) = req.model {
            self.model = m.clone();
            // The effort list depends on the model.
            self.effort = None;
        }
        if let Some(c) = req.chrome {
            self.chrome = c;
        }
        if let Some(e) = req.effort {
            self.effort = e;
        }
        if let Some(d) = req.disable_skills {
            self.disable_skills = d;
        }
        if let Some(sm) = req.safe_mode {
            self.safe_mode = sm;
        }
        if let Some(ref m) = req.enabled_mcps {
            self.enabled_mcps = m.clone();
        }
    }
}

#[derive(Debug, Clone)]
pub struct NewChatModal {
    pub agent: AgentType,
    pub project_idx: usize,
    pub permission_idx: usize,
    pub query: String,
    pub searching: bool,
}

const LOCKED_MSG: &str = "Locked while turn is running";
const NO_EFFORT_MSG: &str = "This agent has no effort levels";
const EFFORT_PENDING_MSG: &str = "Applies from the next turn";

/// Quick effort changes of one daemon session: one request at a time, the last choice wins.
#[derive(Debug, Default)]
struct EffortSync {
    /// Last value and pending flag the daemon reported, restored on failure.
    confirmed: Option<EffortLevel>,
    confirmed_pending: bool,
    /// Latest local choice.
    desired: Option<EffortLevel>,
    in_flight: Option<Option<EffortLevel>>,
    /// Pending flag from the echo of the request in flight; newer than its response.
    echo_pending: Option<bool>,
    /// Another client changed the effort after that echo: the response is outdated.
    superseded: bool,
    /// Sent values whose `session_settings` echo has not arrived yet, oldest first.
    unechoed: Vec<Option<EffortLevel>>,
}

impl EffortSync {
    fn busy(&self) -> bool {
        self.in_flight.is_some() || self.desired != self.confirmed
    }
}

/// `Alt+i` presses held until the model list is loaded.
#[derive(Debug)]
struct EffortWait {
    session_id: String,
    open_req_id: u64,
    agent: AgentType,
    steps: usize,
}

/// Value of the picker entry that goes back to the agent's default model.
const DEFAULT_MODEL_VALUE: &str = "";

fn default_model_option(info: Option<&DefaultModelInfo>) -> ModelOption {
    ModelOption {
        value: DEFAULT_MODEL_VALUE.to_string(),
        label: DEFAULT_MODEL_LABEL.to_string(),
        description: Some(default_model_description(info).to_string()),
        group: String::new(),
        efforts: None,
    }
}

#[derive(Debug, Clone)]
pub struct ModelPickerModal {
    pub loading: bool,
    pub models: Vec<ModelOption>,
    pub selected: usize,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PopupKind {
    Copy,
    Chats,
    Sub,
    Options,
    Quota,
    Settings,
    Queue,
    Rewind,
    SideAgents,
}

/// The session a completed handoff continues in (engine and model chosen by the daemon).
#[derive(Debug, Clone, PartialEq)]
pub struct HandoffTarget {
    pub session_id: String,
    pub agent: AgentType,
    pub model: Option<String>,
}

/// A daemon `handoff_suggested` event waiting for the user's decision.
#[derive(Debug, Clone, PartialEq)]
pub struct HandoffSuggestion {
    pub reason: HandoffReason,
    pub context_pct: Option<f64>,
}

impl HandoffSuggestion {
    /// Banner text (without key hints).
    pub fn text(&self) -> String {
        match (self.reason, self.context_pct) {
            (HandoffReason::Context, Some(p)) => {
                format!("Context {p:.0}% — continue in a fresh chat?")
            }
            (HandoffReason::Context, None) => "Context is large — continue in a fresh chat?".into(),
            (HandoffReason::Agent | HandoffReason::Other, _) => {
                "The agent proposes handing off to a fresh chat.".into()
            }
        }
    }
}

/// The choices of a Summary note handoff, kept to offer the quick carry-over if it fails.
#[derive(Debug, Clone, PartialEq)]
pub struct HandoffRetry {
    pub target: AgentType,
    pub model: Option<String>,
    pub model_label: String,
    pub next_request: String,
}

/// Confirmation shown before a checkpoint rewind.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RewindModal {
    pub seq: u64,
    pub files: Vec<String>,
    /// Claude rewinds the conversation too; other agents restore files only.
    pub conversation_rewound: bool,
}

#[derive(Debug, Clone)]
pub struct PopupState {
    pub kind: PopupKind,
    pub popup: Popup,
}

/// An agent question (`user_question`) waiting for the user's answer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PendingQuestion {
    pub session_id: String,
    pub request_id: String,
    pub question: String,
    pub options: Vec<String>,
    pub multi_select: bool,
    pub question_index: Option<u32>,
    pub question_total: Option<u32>,
    /// Free-text answer typed so far; survives hiding the overlay.
    pub draft: Option<String>,
}

/// Delay after a question appears during which answer-producing input is ignored.
pub const QUESTION_ARM_MS: u64 = 700;

/// View state of the question overlay; the queue itself lives in `App::pending_questions`.
#[derive(Debug, Clone, Default)]
pub struct QuestionModal {
    /// Selected row; `options.len()` is the free-answer row.
    pub selected: usize,
    /// Toggled option indices when `multi_select` is true.
    pub checked: BTreeSet<usize>,
    /// `Some` while typing a free-text answer.
    pub typing: Option<String>,
}

impl QuestionModal {
    /// Builds the answer string for submission, matching Desktop's ordering rules.
    pub fn composed_answer(&self, q: &PendingQuestion, typing_buf: Option<&str>) -> Option<String> {
        let other = typing_buf
            .or(q.draft.as_deref())
            .map(str::trim)
            .unwrap_or("");
        if !q.multi_select {
            return (!other.is_empty()).then(|| other.to_string());
        }
        let mut parts: Vec<&str> = self
            .checked
            .iter()
            .filter_map(|&idx| q.options.get(idx).map(String::as_str))
            .collect();
        if !other.is_empty() {
            parts.push(other);
        }
        (!parts.is_empty()).then(|| parts.join(", "))
    }
}

#[derive(Debug, Clone)]
pub enum Modal {
    Question(QuestionModal),
    Approval(ApprovalModal),
    Popup(PopupState),
    NewChat(NewChatModal),
    ModelPicker(ModelPickerModal),
    SystemDetail,
    Help,
    Handoff(crate::handoff::HandoffModal),
    Input(InputModal),
    Rewind(RewindModal),
    Remote(Box<crate::remote::RemoteModal>),
    SideDiff(crate::side_agent::SideDiffModal),
    SideDiscard(crate::side_agent::SideDiscardConfirm),
    Browse(Box<BrowseState>),
    Schedules(Box<SchedulesModalState>),
}

#[derive(Debug)]
pub enum SettingsMutation {
    Energy(Box<SystemMetricsResponse>),
    KeepAwake(Box<SystemMetricsResponse>),
    Keys(ProviderKeysResponse),
    Handoff(HandoffConfigResponse),
    Mcp(ManagedMcpConfig),
    Skill(SharedExtensionsResponse),
}

/// Which queue operation a `QueueSynced` result belongs to (drives the status banner).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum QueueOp {
    Enqueue,
    Delete,
    /// Explicit Stop & send interrupt-and-send of the draft.
    InterruptSend,
}

#[derive(Debug)]
pub enum AppAction {
    HealthLoaded(Result<HealthResponse, String>),
    /// Result of testing the draft remote target (daemon version).
    ConnectionTested(u64, Result<String, String>),
    /// Result of "Apply & reconnect": the new config and the settings to adopt.
    ConnectionApplied(
        u64,
        Result<(crate::config::TuiConfig, crate::connection::ClientSettings), String>,
    ),
    ProjectsLoaded(Result<Vec<ProjectInfo>, String>),
    /// Result of opening a Markdown link through the daemon.
    ObsidianOpened(Result<crate::protocol::OpenObsidianResponse, String>),
    ConversationsLoaded(Result<Vec<ConversationSummary>, String>),
    QuotaLoaded(Result<QuotaResponse, String>),
    SystemLoaded(Result<SystemMetricsResponse, String>),
    ProviderKeysLoaded(Result<ProviderKeysResponse, String>),
    HandoffConfigLoaded(Result<HandoffConfigResponse, String>),
    /// `gen_id` identifies the request; `recovery` marks the post-toggle restart watcher.
    RemoteLoaded {
        gen_id: u64,
        recovery: bool,
        result: Result<RemoteAccessStatus, String>,
    },
    /// Result of `POST /api/remote-access` (Ok carries the requested state).
    RemoteToggled(Result<bool, String>),
    /// Result of a remote address change.
    RemoteAddressSaved(Result<SetRemoteAddressResponse, String>),
    /// Result of a remote transport change.
    RemoteTransportSaved {
        transport: String,
        result: Result<SetRemoteAddressResponse, String>,
    },
    /// Result of `POST /api/remote-access/tunnel`.
    RemoteTunnelAction {
        action: String,
        result: Result<crate::protocol::TunnelStatus, String>,
    },
    /// Timer tick for polling remote access while a tunnel is in a transient state.
    RemotePollTick(u64),
    /// Result of `POST /api/sessions/:id/handoff` (the outcome itself is a stream event).
    HandoffStarted(Result<(), String>),
    /// Result of a settings mutation (energy edit/reset, provider key set/clear).
    SettingsMutated {
        id: u64,
        result: Result<SettingsMutation, String>,
    },
    HistoryLoaded {
        req_id: u64,
        result: Result<Vec<ChatMessage>, String>,
    },
    /// Retry reopening a chat lost to a daemon restart.
    RetryReopen {
        req_id: u64,
    },
    SessionCreated {
        req_id: u64,
        title: String,
        /// Permission mode requested at creation (the daemon does not echo it).
        permission_mode: Option<ClaudePermissionMode>,
        result: Result<CreateSessionResponse, String>,
    },
    /// A draft's first message: the session was created (or failed) and the message is pending.
    DraftCreated {
        req_id: u64,
        title: String,
        permission_mode: Option<ClaudePermissionMode>,
        result: Result<CreateSessionResponse, String>,
        text: String,
        images: Option<Vec<ImageAttachment>>,
    },
    MessageSent(Result<(), String>),
    SessionUpdated {
        session_id: String,
        result: Result<SessionSettingsResponse, String>,
    },
    /// Response to a quick effort change; `sent` is the requested value.
    EffortUpdated {
        session_id: String,
        sent: Option<EffortLevel>,
        result: Result<SessionSettingsResponse, String>,
    },
    EffortModelsLoaded {
        agent: AgentType,
        result: Result<ModelsResponse, String>,
    },
    TurnCancelled(Result<bool, String>),
    /// Result of answering an agent question; the question is kept to restore on failure.
    QuestionAnswered {
        question: PendingQuestion,
        result: Result<(), String>,
    },
    /// Result of a permission decision; `Ok(false)` means it was no longer pending.
    ApprovalDecided {
        session_id: String,
        request_id: String,
        decision: ApprovalDecision,
        result: Result<bool, String>,
    },
    /// `GET .../browser`; `gen_id` drops responses older than the current state.
    BrowserStatusLoaded {
        session_id: String,
        gen_id: u64,
        result: Result<Option<SessionBrowserStatus>, String>,
    },
    /// `PUT .../browser`.
    BrowserGrantSet {
        session_id: String,
        gen_id: u64,
        result: Result<SessionBrowserStatus, String>,
    },
    /// Result of a queue mutation (enqueue / delete / interrupt-and-send); carries the
    /// daemon's full queue on success.
    QueueSynced {
        session_id: String,
        op: QueueOp,
        /// Optimistic local item to drop when the request failed.
        pending_id: Option<String>,
        /// Draft to put back in the composer when the request failed.
        restore_draft: Option<(String, Vec<ImageAttachment>)>,
        result: Result<Vec<QueuedMessageItem>, String>,
    },
    /// Result of `POST /api/sessions/:id/side` (parallel Send now).
    SideSent {
        session_id: String,
        restore_draft: Option<(String, Vec<ImageAttachment>)>,
        result: Result<SendSideResponse, String>,
    },
    /// Result of forwarding a queued item to `send_side` or `interrupt_and_send`.
    QueuedForwarded {
        session_id: String,
        queue_id: String,
        parallel: bool,
        outcome: QueuedForwardOutcome,
    },
    SideCancelled {
        session_id: String,
        result: Result<bool, String>,
    },
    SideDiffLoaded {
        session_id: String,
        side_id: String,
        result: Result<String, String>,
    },
    SideWorktreeDiscarded {
        session_id: String,
        side_id: String,
        result: Result<bool, String>,
    },
    ModelsLoaded(Result<ModelsResponse, String>),
    /// Models of the handoff target, fetched when the target is chosen.
    HandoffModelsLoaded {
        agent: AgentType,
        result: Result<ModelsResponse, String>,
    },
    OptionsRefreshed {
        agent: AgentType,
        extensions: ExtensionsResponse,
    },
    OptionsLoaded {
        agent: AgentType,
        /// `None` when the models were already cached.
        models: Option<Result<ModelsResponse, String>>,
        extensions: Result<ExtensionsResponse, String>,
    },
    /// Settings › Extensions catalog of one engine (also sent after a toggle).
    ExtCatalogLoaded {
        agent: AgentType,
        result: Result<ExtensionsCatalog, String>,
    },
    McpConfigLoaded {
        seq: u64,
        result: Result<ManagedMcpConfig, String>,
    },
    /// Shared extensions; `Ok(None)` when the daemon predates them.
    ExtSharedLoaded {
        seq: u64,
        result: Result<Option<SharedExtensionsResponse>, String>,
    },
    /// An extension switch was written (engine switches answer with `None`).
    ExtWritten {
        seq: u64,
        result: Result<Option<SharedExtensionsResponse>, String>,
    },
    BrowseLoaded {
        seq: u64,
        result: Result<BrowseResponse, BrowseError>,
    },
    BrowsePreviewed {
        seq: u64,
        result: Result<BrowsePreview, BrowseError>,
    },
    BrowseInstalled {
        seq: u64,
        kind: BrowseKind,
        id: String,
        name: String,
        result: Result<SharedExtensionsResponse, BrowseError>,
    },
    NotificationEvent(NotificationStreamEvent),
    Schedule(ScheduleAppAction),
    CheckpointsLoaded {
        session_id: String,
        req: u64,
        result: Result<Vec<Checkpoint>, String>,
    },
    RewindDone {
        session_id: String,
        seq: u64,
        result: Result<RewindResponse, String>,
    },
}

pub type Receivers = (
    mpsc::UnboundedReceiver<AppAction>,
    mpsc::UnboundedReceiver<StreamSignal>,
);

pub struct App {
    pub client: DaemonClient,
    pub action_tx: mpsc::UnboundedSender<AppAction>,
    pub stream_tx: mpsc::UnboundedSender<StreamSignal>,
    stream_handle: Option<JoinHandle<()>>,
    /// Notification stream and forwarder of the current connection.
    bg_handles: Vec<JoinHandle<()>>,
    /// Receivers of the channels created by the last connection swap (taken by the event loop).
    new_receivers: Option<Receivers>,
    pub connection: crate::connection::ConnectionUi,

    pub should_quit: bool,
    pub mouse_captured: bool,
    /// Vim keys in the composer (persisted); off means plain insert only.
    pub vim_mode: bool,
    /// Transcript as last drawn, and the mouse selection over it.
    pub chat_text: ChatText,
    pub selection: Option<Selection>,
    /// Manual collapse toggles of side cards; survives session re-initialisation.
    pub side_collapse: crate::side_agent::SideCollapse,
    /// Visual row and side id of each card header, as last drawn (for clicks).
    pub side_header_rows: Vec<(usize, String)>,
    drag: Option<Drag>,
    pub clipboard_writer: fn(&str) -> anyhow::Result<()>,
    pub url_opener: fn(&str) -> anyhow::Result<()>,
    /// Opener of transcript links (Ctrl+click).
    pub link_opener: fn(&str) -> anyhow::Result<()>,
    /// Running over SSH: links are copied, not opened on this host.
    pub over_ssh: bool,
    /// Sequence of Browse requests, to drop stale answers.
    browse_seq: u64,
    /// An install is in flight: other extension writes wait for it.
    browse_install: Option<u64>,
    pub composer_scroll: usize,
    pub composer_max_scroll: usize,
    pub composer_pin: Option<ComposerPin>,
    /// Areas of the slash autocomplete and the open Activity panel, for the wheel.
    pub slash_area: Rect,
    pub activity_area: Rect,
    /// Scroll offset of the help and system modals.
    pub modal_scroll: usize,
    pub modal: Option<Modal>,

    pub daemon_online: bool,
    pub daemon_version: Option<String>,
    pub projects_root: Option<String>,
    pub launch_cwd: String,
    /// Subscription used for new drafts (the last used one).
    pub last_agent: AgentType,
    /// Last context window reported per (agent, model); fallback for replies that lack it.
    pub context_windows: HashMap<(AgentType, String), u64>,
    /// Where the last used subscription is persisted (`None` in tests).
    state_path: Option<std::path::PathBuf>,
    pub status_banner: String,

    pub projects: Vec<ProjectInfo>,
    pub conversations: Vec<ConversationSummary>,

    /// FIFO queue of unanswered agent questions (hidden with Esc, reopen with Q).
    pub pending_questions: VecDeque<PendingQuestion>,
    /// When the question overlay was last opened; answer-producing keys are ignored until
    /// `QUESTION_ARM_MS` has elapsed so stray keystrokes cannot answer it.
    pub question_shown_at: Option<std::time::Instant>,
    /// The question overlay was put aside: other overlays closing must not reopen it.
    pub question_hidden: bool,
    /// Unanswered permission requests, oldest first.
    pub pending_approvals: Vec<PendingApproval>,
    /// When the approval overlay was last opened (same arming delay as questions).
    pub approval_shown_at: Option<std::time::Instant>,
    /// False when the terminal is too small to show any of the request.
    pub approval_readable: bool,
    pub browser: BrowserState,

    pub active_session: Option<ActiveSession>,
    models_cache: HashMap<AgentType, Vec<ModelOption>>,
    /// Default model info that came with the cached lists.
    default_models: HashMap<AgentType, DefaultModelInfo>,
    extensions_cache: Option<ExtensionsResponse>,
    /// A session PATCH from `/options` is awaiting its response.
    options_in_flight: bool,
    effort_sync: HashMap<String, EffortSync>,
    effort_wait: Option<EffortWait>,
    pub open_req_id: u64,
    /// Conversation being reopened after the daemon lost its session, with the attempt number.
    lost_reopen: Option<(ConversationSummary, u32)>,
    /// Transcript length when a reopen kept the view: the next history load replaces that
    /// prefix and keeps anything appended since (live events, user messages).
    reopen_base_len: Option<usize>,
    pub messages: Vec<ChatMessage>,
    pub start_new_assistant: bool,
    pub chat_scroll: usize,
    pub chat_max_scroll: usize,
    pub auto_scroll: bool,
    pub show_details: bool,
    /// Items whose expansion differs from the global `show_details` flag.
    pub toggled_items: std::collections::HashSet<crate::items::ItemKey>,
    /// Collapsible item selected with `[` / `]` in the chat pane.
    pub item_cursor: Option<crate::items::ItemKey>,
    /// Scroll the selected item into view on the next draw.
    pub reveal_item_cursor: bool,

    /// Unified Activity panel state (reset on session switch).
    pub activity_panel_open: bool,
    pub activity_selected: usize,
    pub activity_expanded_ids: std::collections::HashSet<String>,

    pub composer: String,
    pub composer_cursor: usize,
    pub composer_mode: ComposerMode,
    pub composer_undo: UndoHistory,
    /// Submitted composer commands/prompts, oldest first (persisted in state.json).
    pub composer_history: Vec<String>,
    /// Index into `composer_history` currently being browsed, if any.
    pub composer_history_index: Option<usize>,
    /// Unsent composer text saved when entering history browsing.
    pub composer_history_draft: Option<String>,
    /// Highlighted row of the slash autocomplete.
    pub slash_selected: usize,
    /// Composer text for which the user closed the autocomplete with Esc.
    slash_dismissed_for: Option<String>,
    pub pending_images: Vec<(ImageAttachment, usize)>,
    /// Monotonic counter for optimistic queue item ids.
    pending_seq: u64,

    pending_key: Option<char>,
    alt_pending_key: Option<char>,
    /// Selection anchor (char index) in the composer; the cursor is the other end.
    pub composer_anchor: Option<usize>,
    /// Linewise vim register (yy / dd / p / P).
    yank_register: Option<String>,

    pub layout: LayoutAreas,

    pub quota: Option<QuotaResponse>,
    pub system: Option<SystemMetricsResponse>,
    pub provider_keys: Option<Vec<ProviderKeyInfo>>,
    /// Id of the in-flight settings mutation, if any (one at a time).
    settings_pending: Option<u64>,
    /// Pending `handoff_suggested` of the active chat (drives the banner).
    pub handoff_suggestion: Option<HandoffSuggestion>,
    /// A daemon handoff is running: waiting for `handoff_completed` / `handoff_failed`.
    pub handoff_busy: bool,
    /// New session of a handoff this client did not wait for (offered via Alt+o).
    pub handoff_continued: Option<HandoffTarget>,
    /// Choices of the Summary note handoff waiting for its result.
    handoff_request: Option<HandoffRetry>,
    /// A Summary note handoff failed: Alt+h reopens it as a quick carry-over.
    pub handoff_retry: Option<HandoffRetry>,
    pub handoff_config: Option<HandoffConfigResponse>,
    /// Engine shown in Settings › Extensions, its catalog and the tillr-managed MCP servers.
    pub ext_agent: AgentType,
    /// Extensions was opened from Options, so backing out of it returns there.
    options_return: bool,
    pub ext_catalog: Option<ExtensionsCatalog>,
    pub mcp_config: Option<ManagedMcpConfig>,
    /// Extensions shows the "All" view; `ext_agent` is the engine view otherwise.
    pub ext_all: bool,
    pub ext_shared: Option<SharedExtensionsResponse>,
    pub ext_shared_unsupported: bool,
    pub ext_shared_error: Option<String>,
    /// Latest shared request; older answers are ignored.
    ext_shared_seq: u64,
    /// Sequence of the extension switch in flight.
    ext_write: Option<u64>,
    /// Latest MCP config request or write; older answers are ignored.
    ext_mcp_seq: u64,
    pub remote_access: Option<RemoteAccessStatus>,
    /// Launch parameters used to restart the local daemon after remote access is turned off.
    pub autostart: Option<crate::remote::AutostartParams>,
    /// Toggle in flight (survives closing the modal, blocks duplicate toggles).
    pub remote_phase: crate::remote::Phase,
    remote_gen: u64,
    remote_recovery: u64,
    remote_poll_gen: u64,
    remote_polling: bool,
    remote_poll_fetch_gen: Option<u64>,
    settings_req_counter: u64,
    pub spinner_tick: usize,
    pub unread_notifications: Vec<NotificationItem>,
    pub schedules: SchedulesState,
    pub terminal_focused: bool,

    /// Checkpoints of the active session, ascending by seq (empty: no git repo / none yet).
    pub checkpoints: Vec<Checkpoint>,
    /// Stream seq of each user message, by message id (also filled on dedup).
    msg_seq: HashMap<String, u64>,
    /// Message id -> checkpoint seq for the user turns that can be rewound.
    pub msg_checkpoint: HashMap<String, u64>,
    checkpoints_req: u64,
    /// A rewind request is in flight.
    rewind_pending: Option<u64>,
    /// Seq of the last rewind completed over HTTP, to swallow its WS echo once.
    rewind_done: Option<u64>,
    /// The WS `rewound` echo of our in-flight rewind arrived before the HTTP response.
    rewind_echo_seen: bool,
}

impl App {
    pub fn new(
        client: DaemonClient,
        action_tx: mpsc::UnboundedSender<AppAction>,
        stream_tx: mpsc::UnboundedSender<StreamSignal>,
        launch_cwd: String,
        projects_root: Option<String>,
    ) -> Self {
        Self {
            client,
            action_tx,
            stream_tx,
            stream_handle: None,
            bg_handles: Vec::new(),
            new_receivers: None,
            connection: crate::connection::ConnectionUi::new(
                Default::default(),
                crate::connection::Source::Local,
            ),
            should_quit: false,
            mouse_captured: true,
            vim_mode: false,
            chat_text: ChatText::default(),
            selection: None,
            side_collapse: Default::default(),
            side_header_rows: Vec::new(),
            drag: None,
            clipboard_writer: copy_to_clipboard,
            url_opener: browse::open_url,
            link_opener: crate::links::open_uri,
            over_ssh: ["SSH_CONNECTION", "SSH_TTY"]
                .iter()
                .any(|v| std::env::var_os(v).is_some()),
            browse_seq: 0,
            browse_install: None,
            composer_scroll: 0,
            composer_max_scroll: 0,
            composer_pin: None,
            slash_area: Rect::default(),
            activity_area: Rect::default(),
            modal_scroll: 0,
            modal: None,
            daemon_online: false,
            daemon_version: None,
            projects_root,
            launch_cwd,
            last_agent: AgentType::Agy,
            context_windows: HashMap::new(),
            state_path: None,
            status_banner: "Connecting to tillr-daemon...".to_string(),
            projects: Vec::new(),
            conversations: Vec::new(),
            pending_questions: VecDeque::new(),
            question_shown_at: None,
            question_hidden: false,
            pending_approvals: Vec::new(),
            approval_shown_at: None,
            approval_readable: true,
            browser: BrowserState::default(),
            active_session: None,
            open_req_id: 0,
            lost_reopen: None,
            reopen_base_len: None,
            messages: Vec::new(),
            start_new_assistant: true,
            chat_scroll: 0,
            chat_max_scroll: 0,
            auto_scroll: true,
            show_details: false,
            toggled_items: std::collections::HashSet::new(),
            item_cursor: None,
            reveal_item_cursor: false,
            activity_panel_open: false,
            activity_selected: 0,
            activity_expanded_ids: std::collections::HashSet::new(),
            composer: String::new(),
            composer_cursor: 0,
            composer_mode: ComposerMode::Insert,
            composer_undo: UndoHistory::default(),
            composer_history: Vec::new(),
            composer_history_index: None,
            composer_history_draft: None,
            models_cache: HashMap::new(),
            default_models: HashMap::new(),
            extensions_cache: None,
            options_in_flight: false,
            effort_sync: HashMap::new(),
            effort_wait: None,
            slash_selected: 0,
            slash_dismissed_for: None,
            pending_images: Vec::new(),
            pending_seq: 0,
            pending_key: None,
            alt_pending_key: None,
            composer_anchor: None,
            yank_register: None,
            layout: LayoutAreas::default(),
            quota: None,
            system: None,
            provider_keys: None,
            settings_pending: None,
            handoff_suggestion: None,
            handoff_busy: false,
            handoff_continued: None,
            handoff_request: None,
            handoff_retry: None,
            handoff_config: None,
            ext_agent: AgentType::Claude,
            options_return: false,
            ext_catalog: None,
            mcp_config: None,
            ext_all: true,
            ext_shared: None,
            ext_shared_unsupported: false,
            ext_shared_error: None,
            ext_shared_seq: 0,
            ext_write: None,
            ext_mcp_seq: 0,
            remote_access: None,
            autostart: None,
            remote_phase: crate::remote::Phase::Idle,
            remote_gen: 0,
            remote_recovery: 0,
            remote_poll_gen: 0,
            remote_polling: false,
            remote_poll_fetch_gen: None,
            settings_req_counter: 0,
            spinner_tick: 0,
            unread_notifications: Vec::new(),
            schedules: SchedulesState::default(),
            terminal_focused: true,
            checkpoints: Vec::new(),
            msg_seq: HashMap::new(),
            msg_checkpoint: HashMap::new(),
            checkpoints_req: 0,
            rewind_pending: None,
            rewind_done: None,
            rewind_echo_seen: false,
        }
    }

    /// Chats started by automation are left out of the list (the TUI has no collapsible
    /// group), except when running or open.
    fn is_hidden_automated(&self, c: &ConversationSummary) -> bool {
        c.automated
            && !c.running
            && self
                .active_session
                .as_ref()
                .and_then(|s| s.conversation_id.as_deref())
                != Some(c.id.as_str())
    }

    pub fn filtered_projects(&self, query: &str) -> Vec<&ProjectInfo> {
        let q = query.trim().to_lowercase();
        self.projects
            .iter()
            .filter(|p| {
                q.is_empty()
                    || p.name.to_lowercase().contains(&q)
                    || p.path.to_lowercase().contains(&q)
            })
            .collect()
    }

    pub fn is_running(&self) -> bool {
        self.active_session
            .as_ref()
            .map(|s| s.status == SessionStatus::Running)
            .unwrap_or(false)
    }

    /// True while something on screen animates: the main turn, any running subagent,
    /// or any running parallel side agent.
    pub fn is_animating(&self) -> bool {
        self.is_running()
            || self.active_session.as_ref().is_some_and(|s| {
                s.subagents
                    .iter()
                    .any(|a| a.status == SubagentStatus::Running)
                    || s.side_agents
                        .entries
                        .iter()
                        .any(|e| e.info.status == SideAgentStatus::Running)
            })
    }

    /// Key of the per-(agent, model) context window fallback for the active chat.
    pub fn context_window_key(&self) -> (AgentType, String) {
        let s = self.active_session.as_ref();
        (
            s.map(|s| s.agent).unwrap_or(self.last_agent),
            s.and_then(|s| s.model.clone()).unwrap_or_default(),
        )
    }

    /// Like `active_cwd`, but the project folder for worktree chats.
    pub fn active_label_path(&self) -> String {
        match self.active_session {
            Some(ref s) => s.label_path().to_string(),
            None => self.active_cwd(),
        }
    }

    /// Known project behind `cwd`, from the open chat or the chat list.
    fn project_cwd_for(&self, cwd: &str) -> Option<String> {
        self.active_session
            .iter()
            .filter(|s| s.cwd == cwd)
            .find_map(|s| s.project_cwd.clone())
            .or_else(|| {
                self.conversations
                    .iter()
                    .filter(|c| c.cwd == cwd)
                    .find_map(|c| c.project_cwd.clone())
            })
    }

    pub fn active_cwd(&self) -> String {
        if let Some(ref s) = self.active_session {
            return s.cwd.clone();
        }
        if !self.launch_cwd.is_empty() {
            return self.launch_cwd.clone();
        }
        if let Some(p) = self.projects.first() {
            return p.path.clone();
        }
        self.projects_root
            .clone()
            .unwrap_or_else(|| ".".to_string())
    }

    /// Starts a client-side draft chat; the daemon session is created on the first message.
    pub fn start_draft(
        &mut self,
        agent: AgentType,
        cwd: String,
        permission_mode: Option<ClaudePermissionMode>,
    ) {
        // Invalidate any in-flight open/create.
        self.open_req_id = self.open_req_id.wrapping_add(1);
        self.lost_reopen = None;
        if let Some(handle) = self.stream_handle.take() {
            handle.abort();
        }
        let project_cwd = self.project_cwd_for(&cwd);
        let mut draft = ActiveSession::new_draft(agent, cwd, permission_mode);
        draft.set_project_cwd(project_cwd);
        self.active_session = Some(draft);
        self.options_in_flight = false;
        self.reset_handoff_state();
        self.clear_approvals();
        self.reset_browser();
        self.reset_rewind_state();
        self.reset_activity_state();
        self.messages.clear();
        self.reset_item_state();
        self.pending_images.clear();
        self.start_new_assistant = true;
        self.auto_scroll = true;
        self.chat_scroll = 0;
        self.composer_mode = ComposerMode::Insert;
        self.status_banner = format!("New {} chat", agent.label());
    }

    /// Draft in the current folder with the last used subscription.
    pub fn start_default_draft(&mut self) {
        let cwd = self.active_cwd();
        self.start_draft(self.last_agent, cwd, None);
    }

    /// Loads persisted state (last used subscription and command history) and remembers where to save it.
    pub fn set_state_path(&mut self, path: Option<std::path::PathBuf>) {
        if let Some(p) = path.as_deref() {
            let state = crate::config::load_state(p);
            if let Some(agent) = state.last_agent {
                self.last_agent = agent;
            }
            self.composer_history = state.command_history;
            self.vim_mode = state.vim_mode;
        }
        self.state_path = path;
    }

    fn reset_composer_history_browse(&mut self) {
        self.composer_history_index = None;
        self.composer_history_draft = None;
    }

    fn record_composer_history(&mut self, text: &str) {
        self.reset_composer_history_browse();
        let entry = text.trim();
        if entry.is_empty() || entry.len() > crate::config::MAX_COMMAND_HISTORY_ENTRY_BYTES {
            return;
        }
        if let Some(ref path) = self.state_path {
            match crate::config::append_command_history(path, entry) {
                Ok(updated) => {
                    self.composer_history = updated;
                    return;
                }
                Err(err) => {
                    self.status_banner = format!("Could not save command history: {err}");
                }
            }
        }
        crate::config::push_command_history(&mut self.composer_history, entry);
    }

    fn composer_on_first_line(&self) -> bool {
        let byte_idx = char_to_byte_idx(&self.composer, self.composer_cursor);
        !self.composer[..byte_idx].contains('\n')
    }

    fn composer_on_last_line(&self) -> bool {
        let byte_idx = char_to_byte_idx(&self.composer, self.composer_cursor);
        !self.composer[byte_idx..].contains('\n')
    }

    fn composer_history_up(&mut self) {
        if self.composer_history.is_empty() {
            return;
        }
        let next_idx = match self.composer_history_index {
            None => {
                self.composer_history_draft = Some(self.composer.clone());
                self.composer_history.len() - 1
            }
            Some(idx) => idx.saturating_sub(1),
        };
        self.composer_history_index = Some(next_idx);
        self.composer = self.composer_history[next_idx].clone();
        self.composer_cursor = self.composer.chars().count();
        self.composer_anchor = None;
    }

    fn composer_history_down(&mut self) {
        let Some(idx) = self.composer_history_index else {
            return;
        };
        if idx + 1 < self.composer_history.len() {
            let next_idx = idx + 1;
            self.composer_history_index = Some(next_idx);
            self.composer = self.composer_history[next_idx].clone();
        } else {
            self.composer = self.composer_history_draft.take().unwrap_or_default();
            self.composer_history_index = None;
        }
        self.composer_cursor = self.composer.chars().count();
        self.composer_anchor = None;
    }

    /// Remembers the subscription in memory; with `persist` also writes it to disk.
    fn remember_agent(&mut self, agent: AgentType, persist: bool) {
        self.last_agent = agent;
        if persist
            && let Some(ref path) = self.state_path
            && let Err(err) = crate::config::save_last_agent(path, agent)
        {
            self.status_banner = format!("Could not save last used subscription: {err}");
        }
    }

    pub fn is_draft(&self) -> bool {
        self.active_session.as_ref().is_some_and(|s| s.draft)
    }

    /// `/sub` and statusline agent click: subscription picker in a draft,
    /// Handoff modal (quick carry-over, no agent chosen) in a started chat.
    pub fn open_subscription_change(&mut self) {
        if self.active_session.is_none() {
            self.status_banner = "Start a chat first (press Alt+n)".to_string();
        } else if self.is_draft() {
            self.open_sub_popup();
        } else {
            self.open_handoff_modal(None, HandoffContext::Quick);
        }
    }

    /// Subscription picker: only drafts can change subscription.
    pub fn open_sub_popup(&mut self) {
        if self.is_draft() && self.is_running() {
            self.status_banner = LOCKED_MSG.to_string();
            return;
        }
        if !self.is_draft() {
            self.status_banner = if self.active_session.is_some() {
                "Subscription is locked once a chat has started: use /handoff or Alt+n".to_string()
            } else {
                "Start a new chat first (press Alt+n)".to_string()
            };
            return;
        }
        let current = self.active_session.as_ref().map(|s| s.agent);
        let items = AgentType::ALL
            .iter()
            .map(|a| {
                let item = PopupItem::action(a.label(), a.as_str());
                if Some(*a) == current {
                    item.with_value("current")
                } else {
                    item
                }
            })
            .collect();
        self.modal = Some(Modal::Popup(PopupState {
            kind: PopupKind::Sub,
            popup: Popup::new("Subscription", items),
        }));
    }

    /// `/handoff`, `/handoff-note` and the suggestion banner: the current agent, with a
    /// summary note.
    pub fn open_handoff(&mut self) {
        let current = self.active_session.as_ref().map(|s| s.agent);
        self.open_handoff_modal(current, HandoffContext::Note);
    }

    fn open_handoff_modal(&mut self, target: Option<AgentType>, mode: HandoffContext) {
        let Some(session) = self.active_session.as_ref() else {
            self.status_banner = "Start a chat first (press Alt+n)".to_string();
            return;
        };
        if session.draft && session.status == SessionStatus::Running {
            self.status_banner = "Creating the session...".to_string();
            return;
        }
        if session.draft {
            self.status_banner =
                "Nothing to hand off yet: use /sub to change the subscription of a new chat"
                    .to_string();
            return;
        }
        if mode == HandoffContext::Note && self.handoff_busy {
            self.status_banner = "Preparing handoff note...".to_string();
            return;
        }
        let mut m = HandoffModal::new(
            session.agent,
            session.cwd.clone(),
            crate::handoff::handoff_context_from_messages(&self.messages),
            mode,
            self.composer.trim().to_string(),
        );
        m.current_model = session.model.clone();
        m.set_note_pending(self.handoff_busy);
        if let Some(target) = target {
            self.set_handoff_target(&mut m, target);
            m.focus = HandoffField::Next;
        }
        self.modal = Some(Modal::Handoff(m));
    }

    /// Reopens the failed Summary note handoff as a quick carry-over, with the same choices.
    fn reopen_handoff_as_quick(&mut self) {
        let Some(retry) = self.handoff_retry.clone() else {
            return;
        };
        self.open_handoff_modal(Some(retry.target), HandoffContext::Quick);
        if let Some(Modal::Handoff(m)) = self.modal.as_mut() {
            m.model = retry.model;
            m.model_label = retry.model_label;
            m.from_composer = self.composer.trim() == retry.next_request.trim();
            m.next_request = retry.next_request;
        }
    }

    /// Chooses the agent in the modal and fetches its models when not cached.
    fn set_handoff_target(&mut self, m: &mut HandoffModal, target: AgentType) {
        if !m.set_target(target) {
            return;
        }
        m.default_model = self.default_models.get(&target).cloned();
        if let Some(models) = self.models_cache.get(&target).cloned() {
            m.set_models(Ok(models));
            return;
        }
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        tokio::spawn(async move {
            let result = client.get_models(target).await.map_err(|e| e.to_string());
            let _ = tx.send(AppAction::HandoffModelsLoaded {
                agent: target,
                result,
            });
        });
    }

    /// Rectangle the handoff modal is drawn in (last frame, or the 80x24 default).
    fn handoff_area(&self) -> Rect {
        self.layout
            .modal
            .unwrap_or_else(|| crate::handoff::modal_rect(Rect::new(0, 0, 80, 24)))
    }

    fn handle_handoff_key(&mut self, mut m: HandoffModal, key: KeyEvent) {
        if m.list_open {
            match (key.code, key.modifiers) {
                (KeyCode::Esc, _) | (KeyCode::Tab, _) | (KeyCode::BackTab, _) => m.close_list(),
                (KeyCode::Enter, _) => m.pick_selected(),
                (KeyCode::Down, _) => {
                    let n = m.model_rows().len();
                    m.selected = (m.selected + 1).min(n.saturating_sub(1));
                }
                (KeyCode::Up, _) => m.selected = m.selected.saturating_sub(1),
                (KeyCode::Backspace, _) => {
                    m.filter.pop();
                    m.selected = 0;
                }
                (KeyCode::Char(c), mods)
                    if !mods.intersects(KeyModifiers::CONTROL | KeyModifiers::ALT) =>
                {
                    m.filter.push(c);
                    m.selected = 0;
                }
                _ => {}
            }
            self.modal = Some(Modal::Handoff(m));
            return;
        }
        match (key.code, key.modifiers) {
            (KeyCode::Esc, _) => {
                self.cancel_handoff(&m);
                return;
            }
            (KeyCode::Enter, mods) if mods.intersects(KeyModifiers::ALT | KeyModifiers::SHIFT) => {
                if m.focus == HandoffField::Next {
                    m.next_request.push('\n');
                }
            }
            (KeyCode::Enter, _) => {
                self.submit_handoff(m);
                return;
            }
            (KeyCode::Tab, _) => m.focus = m.focus.step(1),
            (KeyCode::BackTab, _) => m.focus = m.focus.step(-1),
            (KeyCode::Left | KeyCode::Up, _) => self.handoff_arrow(&mut m, -1),
            (KeyCode::Right | KeyCode::Down, _) => self.handoff_arrow(&mut m, 1),
            (KeyCode::Char(' '), _) if m.focus == HandoffField::Model => m.open_list(),
            (KeyCode::Backspace, _) if m.focus == HandoffField::Next => {
                m.next_request.pop();
            }
            (KeyCode::Char(c), mods)
                if m.focus == HandoffField::Next
                    && !mods.intersects(KeyModifiers::CONTROL | KeyModifiers::ALT) =>
            {
                m.next_request.push(c);
            }
            _ => {}
        }
        self.modal = Some(Modal::Handoff(m));
    }

    fn click_handoff(&mut self, pos: Position) {
        let area = self.handoff_area();
        let Some(Modal::Handoff(mut m)) = self.modal.take() else {
            return;
        };
        match m.hit_at(area, pos.x, pos.y) {
            Some(HandoffHit::Agent(agent)) => {
                m.focus = HandoffField::Agent;
                self.set_handoff_target(&mut m, agent);
            }
            Some(HandoffHit::Model) => {
                m.focus = HandoffField::Model;
                m.open_list();
            }
            Some(HandoffHit::ModelRow(row)) => {
                m.selected = row;
                m.pick_selected();
            }
            Some(HandoffHit::Context(mode)) => {
                m.focus = HandoffField::Context;
                m.set_mode(mode);
            }
            Some(HandoffHit::Next) => m.focus = HandoffField::Next,
            Some(HandoffHit::Submit) => {
                self.submit_handoff(m);
                return;
            }
            Some(HandoffHit::Cancel) if m.list_open => m.close_list(),
            Some(HandoffHit::Cancel) => {
                self.cancel_handoff(&m);
                return;
            }
            None => {}
        }
        self.modal = Some(Modal::Handoff(m));
    }

    /// Closes the modal, keeping the typed request in the composer.
    fn cancel_handoff(&mut self, m: &HandoffModal) {
        if m.from_composer {
            self.composer = m.next_request.clone();
            self.composer_cursor = self.composer.chars().count();
            self.reset_composer_history_browse();
        }
    }

    /// Arrow keys within the focused field.
    fn handoff_arrow(&mut self, m: &mut HandoffModal, delta: isize) {
        match m.focus {
            HandoffField::Agent => {
                let next = m.neighbour_agent(delta);
                self.set_handoff_target(m, next);
            }
            HandoffField::Model => m.open_list(),
            HandoffField::Context => m.set_mode(if delta < 0 {
                HandoffContext::Note
            } else {
                HandoffContext::Quick
            }),
            HandoffField::Next => {}
        }
    }

    /// Continues the handoff; the modal stays open until it can be submitted.
    fn submit_handoff(&mut self, m: HandoffModal) {
        let Some(target) = m.target else {
            self.modal = Some(Modal::Handoff(m));
            return;
        };
        match m.mode {
            // Nothing to carry over while the note is pending: there is no other way yet.
            HandoffContext::Quick if !m.can_carry_over() => self.modal = Some(Modal::Handoff(m)),
            HandoffContext::Quick => self.confirm_handoff(&m, target),
            HandoffContext::Note => {
                let too_long = m.next_request.trim().chars().count()
                    > crate::handoff::HANDOFF_MAX_NEXT_REQUEST_CHARS;
                if self.handoff_busy || too_long {
                    self.status_banner = if too_long {
                        format!(
                            "The next request is too long (max {} characters)",
                            crate::handoff::HANDOFF_MAX_NEXT_REQUEST_CHARS
                        )
                    } else {
                        "Preparing handoff note...".to_string()
                    };
                    self.modal = Some(Modal::Handoff(m));
                    return;
                }
                self.confirm_daemon_handoff(&m, target);
            }
        }
    }

    /// Asks the daemon to write the note, save it and open a fresh chat (see
    /// `handle_handoff_event`). The old chat stays as it is until the result arrives.
    fn confirm_daemon_handoff(&mut self, m: &HandoffModal, target: AgentType) {
        let Some(session_id) = self
            .active_session
            .as_ref()
            .filter(|s| !s.draft)
            .map(|s| s.session_id.clone())
        else {
            return;
        };
        // The effort only carries over to the same engine; the billing mode is not tracked.
        let effort = self
            .active_session
            .as_ref()
            .filter(|s| s.agent == target)
            .and_then(|s| s.effort);
        let next_request = m.next_request.trim();
        let req = HandoffRequest {
            agent: Some(target),
            model: m.model.clone(),
            effort,
            next_request: (!next_request.is_empty()).then(|| next_request.to_string()),
            ..Default::default()
        };
        self.remember_agent(target, false);
        self.handoff_request = Some(HandoffRetry {
            target,
            model: m.model.clone(),
            model_label: m.model_label.clone(),
            next_request: m.next_request.clone(),
        });
        self.handoff_retry = None;
        // The composer text now travels with the request.
        if m.from_composer {
            self.composer_undo.reset();
            self.composer.clear();
            self.composer_cursor = 0;
            self.slash_dismissed_for = None;
            self.reset_composer_history_browse();
        }
        self.handoff_busy = true;
        self.status_banner = "Preparing handoff note...".to_string();
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        tokio::spawn(async move {
            let res = client
                .start_handoff(&session_id, &req)
                .await
                .map_err(|e| e.to_string());
            let _ = tx.send(AppAction::HandoffStarted(res));
        });
    }

    /// Reacts to the daemon handoff stream events of the active chat.
    fn handle_handoff_event(&mut self, event: &StreamEventPayload) {
        match event {
            StreamEventPayload::HandoffSuggested {
                reason,
                context_pct,
                ..
            } => {
                self.handoff_suggestion = Some(HandoffSuggestion {
                    reason: *reason,
                    context_pct: *context_pct,
                });
            }
            StreamEventPayload::HandoffFailed { error } => self.fail_handoff(error),
            StreamEventPayload::HandoffCompleted {
                new_session_id,
                note_path,
                agent,
                model,
            } => {
                let target = HandoffTarget {
                    session_id: new_session_id.clone(),
                    agent: *agent,
                    model: model.clone(),
                };
                if self.handoff_busy {
                    self.switch_to_handoff_session(target);
                    self.status_banner = format!("Handoff note saved to {note_path}");
                } else {
                    // Replay, auto mode or another client: let the user decide.
                    self.handoff_suggestion = None;
                    self.handoff_retry = None;
                    self.handoff_continued = Some(target);
                }
            }
            _ => {}
        }
    }

    /// Reports a failed handoff. The quick carry-over is only offered, never started.
    fn fail_handoff(&mut self, error: &str) {
        self.handoff_busy = false;
        if let Some(Modal::Handoff(m)) = self.modal.as_mut() {
            m.note_pending = false;
        }
        self.status_banner = format!("Handoff failed: {error}");
        let Some(request) = self.handoff_request.take() else {
            return;
        };
        if crate::handoff::handoff_context_from_messages(&self.messages).is_empty() {
            return;
        }
        if self.composer.is_empty() {
            self.composer = request.next_request.clone();
            self.composer_cursor = self.composer.chars().count();
        }
        self.status_banner
            .push_str(" · Alt+h: Use quick carry-over");
        self.handoff_retry = Some(request);
    }

    fn reset_handoff_state(&mut self) {
        self.handoff_busy = false;
        self.handoff_suggestion = None;
        self.handoff_continued = None;
        self.handoff_request = None;
        self.handoff_retry = None;
    }

    /// Opens the session created by a handoff like a new chat; the daemon already sent the
    /// first message, which arrives through the replayed stream.
    fn switch_to_handoff_session(&mut self, target: HandoffTarget) {
        let Some(old) = self.active_session.as_ref() else {
            return;
        };
        // The daemon starts the handoff session in the project, not in the old worktree.
        let (cwd, perm) = (old.label_path().to_string(), old.permission_mode);
        let session_id = target.session_id;
        let mut s = ActiveSession::new_draft(target.agent, cwd, perm);
        s.model = target.model;
        s.draft = false;
        s.session_id = session_id.clone();
        s.status = SessionStatus::Running;
        self.open_req_id = self.open_req_id.wrapping_add(1);
        self.active_session = Some(s);
        self.reset_handoff_state();
        // A handoff modal opened on the old chat no longer applies.
        if matches!(self.modal, Some(Modal::Handoff(_))) {
            self.modal = None;
        }
        self.reset_rewind_state();
        self.reset_activity_state();
        self.messages.clear();
        self.reset_item_state();
        self.start_new_assistant = true;
        self.auto_scroll = true;
        self.chat_scroll = 0;
        self.fetch_checkpoints();
        self.connect_stream(session_id, 0);
        self.composer_mode = ComposerMode::Insert;
    }

    /// Starts a draft for the target subscription in the same folder and sends the handoff
    /// prompt as its first message (the daemon session is created lazily). The old chat
    /// is left untouched.
    fn confirm_handoff(&mut self, m: &HandoffModal, target: AgentType) {
        let source_session_id = self
            .active_session
            .as_ref()
            .filter(|s| !s.draft)
            .map(|s| s.session_id.clone());
        let images: Vec<ImageAttachment> = std::mem::take(&mut self.pending_images)
            .into_iter()
            .map(|(img, _)| img)
            .collect();
        self.remember_agent(target, false);
        self.start_draft(target, m.cwd.clone(), None);
        // Applied before the first send so the session is created with these settings.
        if let Some(s) = self.active_session.as_mut() {
            s.handoff_from_session_id = source_session_id;
            if m.model.is_some() {
                s.apply_update(&UpdateSessionRequest {
                    model: Some(m.model.clone()),
                    ..Default::default()
                });
            }
        }
        if m.from_composer {
            self.composer_undo.reset();
            self.composer.clear();
            self.composer_cursor = 0;
            self.slash_dismissed_for = None;
            self.reset_composer_history_browse();
        }
        let images = if images.is_empty() {
            None
        } else {
            Some(images)
        };
        self.send_text_and_images(m.prompt(), images);
    }

    /// Switches the draft's subscription; its model goes back to the agent default.
    pub fn set_draft_agent(&mut self, agent: AgentType) {
        if self.is_draft() && self.is_running() {
            self.status_banner = LOCKED_MSG.to_string();
            return;
        }
        let Some(s) = self.active_session.as_mut().filter(|s| s.draft) else {
            self.status_banner = "Subscription is locked once a chat has started".to_string();
            return;
        };
        if s.agent != agent {
            let cwd = s.cwd.clone();
            let perm = s.permission_mode;
            let project_cwd = s.project_cwd.take();
            let handoff_from = s.handoff_from_session_id.take();
            *s = ActiveSession::new_draft(agent, cwd, perm);
            s.handoff_from_session_id = handoff_from;
            s.set_project_cwd(project_cwd);
        }
        self.remember_agent(agent, false);
        self.status_banner = format!("Subscription: {}", agent.label());
    }

    /// The active (front) unanswered agent question, if any.
    pub fn current_question(&self) -> Option<&PendingQuestion> {
        self.pending_questions.front()
    }

    /// Quick replies are only valid while the agent is idle and no structured
    /// `user_question` is waiting for an answer.
    pub fn quick_replies_available(&self) -> bool {
        self.pending_questions.is_empty()
            && self
                .active_session
                .as_ref()
                .is_some_and(|s| s.status != SessionStatus::Running && s.queue.is_empty())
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

    pub fn fetch_initial_data(&mut self) {
        self.fetch_health();
        self.fetch_projects();
        self.fetch_conversations();
        self.fetch_quota(false);
        self.fetch_system();

        let (notif_tx, mut notif_rx) = mpsc::unbounded_channel();
        let stream = self.client.spawn_notifications_stream(notif_tx);
        let action_tx = self.action_tx.clone();
        let forwarder = tokio::spawn(async move {
            while let Some(ev) = notif_rx.recv().await {
                let _ = action_tx.send(AppAction::NotificationEvent(ev));
            }
        });
        self.bg_handles.extend([stream, forwarder]);

        let (sched_tx, mut sched_rx) = mpsc::unbounded_channel();
        let sched_stream = self.client.spawn_schedules_stream(sched_tx);
        let sched_action_tx = self.action_tx.clone();
        let sched_forwarder = tokio::spawn(async move {
            while let Some(ev) = sched_rx.recv().await {
                let _ =
                    sched_action_tx.send(AppAction::Schedule(ScheduleAppAction::StreamEvent(ev)));
            }
        });
        self.bg_handles.extend([sched_stream, sched_forwarder]);
        self.fetch_schedules();
    }

    pub fn set_terminal_focused(&mut self, focused: bool) {
        let regained = !self.terminal_focused && focused;
        self.terminal_focused = focused;
        if regained {
            self.mark_active_session_notifications_read();
        }
    }

    fn is_viewing_notification(&self, item: &NotificationItem) -> bool {
        let Some(ref s) = self.active_session else {
            return false;
        };
        if s.draft {
            return false;
        }
        if !item.session_id.is_empty() && s.session_id == item.session_id {
            return true;
        }
        if let (Some(active_cid), Some(item_cid)) = (&s.conversation_id, &item.conversation_id) {
            return active_cid == item_cid;
        }
        false
    }

    fn mark_active_session_notifications_read(&mut self) {
        let Some(ref s) = self.active_session else {
            return;
        };
        if s.draft {
            return;
        }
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

    /// True when a chat has an unread notification (shown as ✉ in the Chats popup).
    pub fn has_unread_conversation(&self, conv_id: &str) -> bool {
        self.unread_notifications
            .iter()
            .any(|n| !n.read && n.conversation_id.as_deref() == Some(conv_id))
    }

    pub fn mark_notifications_read(&mut self, req: MarkNotificationsReadRequest) {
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
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            handle.spawn(async move {
                let _ = client.mark_notifications_read(&req).await;
            });
        }
    }

    pub fn fetch_health(&self) {
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        tokio::spawn(async move {
            let res = client.health().await.map_err(|e| e.to_string());
            let _ = tx.send(AppAction::HealthLoaded(res));
        });
    }

    pub fn fetch_projects(&self) {
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        tokio::spawn(async move {
            let res = client.list_projects().await.map_err(|e| e.to_string());
            let _ = tx.send(AppAction::ProjectsLoaded(res));
        });
    }

    pub fn fetch_conversations(&self) {
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        tokio::spawn(async move {
            let res = client
                .list_conversations(None)
                .await
                .map_err(|e| e.to_string());
            let _ = tx.send(AppAction::ConversationsLoaded(res));
        });
    }

    pub fn fetch_quota(&self, refresh: bool) {
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        tokio::spawn(async move {
            let res = client.get_quota(refresh).await.map_err(|e| e.to_string());
            let _ = tx.send(AppAction::QuotaLoaded(res));
        });
    }

    pub fn fetch_system(&self) {
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        tokio::spawn(async move {
            let res = client.get_system().await.map_err(|e| e.to_string());
            let _ = tx.send(AppAction::SystemLoaded(res));
        });
    }

    pub fn open_conversation(&mut self, conv: &ConversationSummary) {
        self.lost_reopen = None;
        self.open_conversation_impl(conv, false);
    }

    /// Opens a conversation; with `keep_view` the transcript stays visible until the history reloads.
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
        self.reopen_base_len = keep_view.then_some(self.messages.len());
        if !keep_view {
            self.active_session = None;
        }
        self.reset_handoff_state();
        self.clear_approvals();
        self.reset_rewind_state();
        self.reset_activity_state();
        if !keep_view {
            self.messages.clear();
            self.chat_scroll = 0;
        }
        self.reset_item_state();
        self.start_new_assistant = true;
        self.auto_scroll = true;
        self.status_banner = format!("Opening {} ({})...", conv.title, conv.agent.label());

        let client = self.client.clone();
        let tx = self.action_tx.clone();
        let conv_id = conv.id.clone();
        let agent = conv.agent;
        tokio::spawn(async move {
            let res = client
                .read_conversation(agent, &conv_id)
                .await
                .map_err(|e| e.to_string());
            let _ = tx.send(AppAction::HistoryLoaded {
                req_id,
                result: res,
            });
        });

        let client2 = self.client.clone();
        let tx2 = self.action_tx.clone();
        let title = conv.title.clone();
        let project_cwd = conv.project_cwd.clone();
        let req = CreateSessionRequest {
            agent: conv.agent,
            cwd: conv.cwd.clone(),
            conversation_id: Some(conv.id.clone()),
            permission_mode: None,
            model: None,
            effort: None,
            disable_skills: None,
            safe_mode: None,
            chrome: None,
            enabled_mcps: None,
            worktree: None,
            handoff_from_session_id: None,
        };
        tokio::spawn(async move {
            let res = client2
                .create_session(&req)
                .await
                .map(|mut resp| {
                    resp.project_cwd = resp.project_cwd.or(project_cwd);
                    resp
                })
                .map_err(|e| e.to_string());
            let _ = tx2.send(AppAction::SessionCreated {
                req_id,
                title,
                permission_mode: None,
                result: res,
            });
        });
    }

    pub fn send_composer_message(&mut self) {
        let text = self.composer.trim().to_string();
        if text.is_empty() && self.pending_images.is_empty() {
            return;
        }
        self.record_composer_history(&text);
        self.composer_undo.reset();
        self.composer.clear();
        self.composer_cursor = 0;
        self.slash_dismissed_for = None;
        if let Parsed::Tillr(cmd) = commands::parse_submission(&text) {
            if cmd == TillrCommand::StopSend {
                let images: Vec<ImageAttachment> =
                    self.pending_images.drain(..).map(|(img, _)| img).collect();
                let images_opt = (!images.is_empty()).then_some(images);
                let arg = text
                    .split_once(char::is_whitespace)
                    .map(|(_, rest)| rest.trim().to_string())
                    .unwrap_or_default();
                self.stop_and_send_text_with_images(arg, images_opt);
                return;
            }
            if cmd == TillrCommand::Schedules {
                let arg = text
                    .split_once(char::is_whitespace)
                    .map(|(_, rest)| rest.trim().to_string())
                    .unwrap_or_default();
                if !self.handle_schedules_command(&arg) {
                    // Preserve the user's draft so parse/validation typos are easy to fix.
                    self.composer = text;
                    self.composer_cursor = self.composer.chars().count();
                }
                return;
            }
            self.execute_tillr_command(cmd);
            return;
        }
        let images: Vec<ImageAttachment> =
            self.pending_images.drain(..).map(|(img, _)| img).collect();
        let images_opt = if images.is_empty() {
            None
        } else {
            Some(images)
        };
        self.send_text_and_images(text, images_opt);
    }

    pub fn send_text_message(&mut self, text: String) {
        self.send_text_and_images(text, None);
    }

    pub fn send_text_and_images(&mut self, text: String, images: Option<Vec<ImageAttachment>>) {
        let Some(ref mut session) = self.active_session else {
            self.status_banner = "Select or create a session first (press Alt+n)".to_string();
            return;
        };
        if session.status == SessionStatus::Running && session.draft {
            self.status_banner = "Creating the session...".to_string();
            return;
        }
        if !session.draft && (session.status == SessionStatus::Running || !session.queue.is_empty())
        {
            if let Some(last) = self.messages.last_mut() {
                last.question_options = None;
            }
            self.enqueue_message(text, images);
            return;
        }

        // Clear question options on previous assistant message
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
            context_tokens: None,
            context_window: None,
            created_at: Utc::now().to_rfc3339(),
            source: None,
        });
        self.start_new_assistant = true;
        session.status = SessionStatus::Running;
        self.auto_scroll = true;
        self.status_banner = "Sending message...".to_string();

        let client = self.client.clone();
        let tx = self.action_tx.clone();
        if session.draft {
            // First message: create the daemon session, then send it (see `DraftCreated`).
            let req = session.create_request();
            let title = session.title.clone();
            let permission_mode = session.permission_mode;
            self.open_req_id = self.open_req_id.wrapping_add(1);
            let req_id = self.open_req_id;
            self.status_banner = "Creating session...".to_string();
            tokio::spawn(async move {
                let result = client.create_session(&req).await.map_err(|e| e.to_string());
                let _ = tx.send(AppAction::DraftCreated {
                    req_id,
                    title,
                    permission_mode,
                    result,
                    text,
                    images,
                });
            });
            return;
        }
        let session_id = session.session_id.clone();
        tokio::spawn(async move {
            let res = client
                .send_message(&session_id, text, images)
                .await
                .map_err(|e| e.to_string());
            let _ = tx.send(AppAction::MessageSent(res));
        });
    }

    pub fn attach_image(&mut self, attachment: ImageAttachment, bytes_len: usize) {
        if self.pending_images.len() >= 10 {
            self.status_banner = "Max 10 images per message".to_string();
            return;
        }
        let kb = (bytes_len as f64 / 1024.0).max(0.1);
        self.status_banner = format!("Attached {} ({:.1} KB)", attachment.name, kb);
        self.pending_images.push((attachment, bytes_len));
        self.composer_mode = ComposerMode::Insert;
    }

    pub fn paste_from_clipboard(&mut self) {
        let next_idx = self.pending_images.len() + 1;
        match read_clipboard(next_idx) {
            Ok(ClipboardContent::Image {
                attachment,
                bytes_len,
            }) => {
                self.attach_image(attachment, bytes_len);
            }
            Ok(ClipboardContent::Text(text)) => {
                if let Some(edit) = self.remote_editor() {
                    edit.push_str(&text);
                    return;
                }
                self.reset_composer_history_browse();
                self.delete_composer_selection();
                for c in text.chars() {
                    self.insert_composer_char(c);
                }
                if self.composer_mode == ComposerMode::Normal {
                    self.clamp_normal_cursor();
                }
            }
            Err(err) => {
                self.status_banner = format!("Clipboard: {err}");
            }
        }
    }

    pub fn handle_paste(&mut self, text: String) {
        if let Some(Modal::Handoff(m)) = self.modal.as_mut() {
            if m.list_open {
                m.filter.push_str(&text.replace(['\r', '\n'], " "));
                m.selected = 0;
                return;
            }
            m.focus = HandoffField::Next;
            m.next_request
                .push_str(&text.replace("\r\n", "\n").replace('\r', "\n"));
            return;
        }
        if let Some(Modal::Input(m)) = self.modal.as_mut() {
            m.push_str(&text);
            return;
        }
        if let Some(edit) = self.remote_editor() {
            edit.push_str(&text);
            return;
        }
        if let Some(Modal::Browse(m)) = self.modal.as_mut() {
            m.paste(&text);
            return;
        }
        if let Some(Modal::Schedules(m)) = self.modal.as_mut() {
            m.handle_paste(&text);
            return;
        }
        if self.modal.is_some() {
            return;
        }
        if let Some((attachment, bytes_len)) = try_load_image_from_text(&text) {
            self.attach_image(attachment, bytes_len);
            return;
        }
        let before = self.undo_snapshot();
        self.composer_mode = ComposerMode::Insert;
        self.reset_composer_history_browse();
        self.delete_composer_selection();
        for c in text.replace("\r\n", "\n").replace('\r', "\n").chars() {
            self.insert_composer_char(c);
        }
        self.record_undo(before);
    }

    #[allow(clippy::too_many_arguments)]
    fn on_user_question(
        &mut self,
        session_id: &str,
        request_id: String,
        question: String,
        options: Vec<String>,
        multi_select: bool,
        question_index: Option<u32>,
        question_total: Option<u32>,
    ) {
        if self
            .pending_questions
            .iter()
            .any(|q| q.request_id == request_id)
        {
            return;
        }
        let was_empty = self.pending_questions.is_empty();
        self.pending_questions.push_back(PendingQuestion {
            session_id: session_id.to_string(),
            request_id,
            question,
            options,
            multi_select,
            question_index,
            question_total,
            draft: None,
        });
        if self.modal.is_none() {
            self.open_question_modal();
        } else if was_empty {
            self.status_banner = "Agent question pending (Alt+Q to answer)".to_string();
        }
    }

    fn on_question_resolved(&mut self, request_id: &str) {
        let was_front = self
            .pending_questions
            .front()
            .is_some_and(|q| q.request_id == request_id);
        let before = self.pending_questions.len();
        self.pending_questions
            .retain(|q| q.request_id != request_id);
        if self.pending_questions.len() == before {
            return;
        }
        if was_front && matches!(self.modal, Some(Modal::Question(_))) {
            self.modal = None;
            self.question_hidden = false;
            self.open_next_request();
        }
    }

    /// Drops pending questions that do not belong to the active session.
    fn sync_question(&mut self) {
        self.sync_approvals();
        let Some(active_id) = self.active_session.as_ref().map(|s| s.session_id.as_str()) else {
            self.clear_question();
            return;
        };
        let front_dropped = self
            .pending_questions
            .front()
            .is_some_and(|q| q.session_id != active_id);
        self.pending_questions.retain(|q| q.session_id == active_id);
        if front_dropped && matches!(self.modal, Some(Modal::Question(_))) {
            self.modal = None;
            if self.current_question().is_some() {
                self.open_question_modal();
            }
        }
    }

    /// Drops every pending question and permission request.
    fn clear_question(&mut self) {
        self.clear_approvals();
        self.pending_questions.clear();
        if matches!(self.modal, Some(Modal::Question(_))) {
            self.modal = None;
        }
    }

    /// Shows the question overlay for the active session's front pending question, if any.
    pub fn open_question_modal(&mut self) {
        let matches_active = self
            .pending_questions
            .front()
            .zip(self.active_session.as_ref())
            .is_some_and(|(q, s)| q.session_id == s.session_id);
        if matches_active {
            self.modal = Some(Modal::Question(QuestionModal::default()));
            self.question_hidden = false;
            self.question_shown_at = Some(std::time::Instant::now());
        }
    }

    /// True once the overlay has been visible long enough to accept answer-producing keys.
    fn question_armed(&self) -> bool {
        self.question_shown_at
            .is_none_or(|t| t.elapsed() >= std::time::Duration::from_millis(QUESTION_ARM_MS))
    }

    /// Sends `answer` for the front pending question and advances to the next queued one.
    fn answer_question(&mut self, answer: String) {
        let Some(question) = self.pending_questions.pop_front() else {
            return;
        };
        if matches!(self.modal, Some(Modal::Question(_))) {
            self.modal = None;
        }
        self.question_hidden = false;
        self.open_next_request();
        self.status_banner = "Sending answer...".to_string();
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        tokio::spawn(async move {
            let result = client
                .resolve_mcp_request(&question.session_id, &question.request_id, &answer)
                .await
                .map_err(|e| e.to_string());
            let _ = tx.send(AppAction::QuestionAnswered { question, result });
        });
    }

    fn handle_question_key(&mut self, mut m: QuestionModal, key: KeyEvent) {
        let Some(q) = self.current_question().cloned() else {
            return;
        };
        let n = q.options.len();
        let armed = self.question_armed();
        if m.typing.is_some() {
            match key.code {
                KeyCode::Esc => {
                    if let Some(p) = self.pending_questions.front_mut() {
                        p.draft = m.typing.clone();
                    }
                    m.typing = None;
                }
                KeyCode::Enter if !armed => {}
                KeyCode::Enter => {
                    let answer = m.composed_answer(&q, m.typing.as_deref());
                    if let Some(answer) = answer {
                        self.answer_question(answer);
                        return;
                    }
                }
                KeyCode::Backspace => {
                    if let Some(buf) = m.typing.as_mut() {
                        buf.pop();
                    }
                }
                KeyCode::Char(c)
                    if !key.modifiers.contains(KeyModifiers::CONTROL)
                        && !key.modifiers.contains(KeyModifiers::ALT) =>
                {
                    if let Some(buf) = m.typing.as_mut() {
                        buf.push(c);
                    }
                }
                _ => {}
            }
            self.modal = Some(Modal::Question(m));
            return;
        }
        match key.code {
            KeyCode::Esc => {
                self.question_hidden = true;
                self.status_banner = "Question hidden (Alt+Q to answer)".to_string();
                return;
            }
            KeyCode::Down | KeyCode::Char('j') => m.selected = (m.selected + 1).min(n),
            KeyCode::Up | KeyCode::Char('k') => m.selected = m.selected.saturating_sub(1),
            KeyCode::Tab => m.typing = Some(q.draft.clone().unwrap_or_default()),
            KeyCode::Enter | KeyCode::Char(' ') | KeyCode::Char('1'..='9') if !armed => {}
            KeyCode::Char(' ') if q.multi_select => {
                if m.selected < n && !m.checked.remove(&m.selected) {
                    m.checked.insert(m.selected);
                }
            }
            KeyCode::Enter => {
                if q.multi_select {
                    if m.selected == n {
                        m.typing = Some(q.draft.clone().unwrap_or_default());
                    } else if let Some(answer) = m.composed_answer(&q, None) {
                        self.answer_question(answer);
                        return;
                    }
                } else {
                    if let Some(opt) = q.options.get(m.selected) {
                        self.answer_question(opt.clone());
                        return;
                    }
                    m.typing = Some(q.draft.clone().unwrap_or_default());
                }
            }
            KeyCode::Char(d) if ('1'..='9').contains(&d) => {
                let idx = (d as u8 - b'1') as usize;
                if let Some(opt) = q.options.get(idx) {
                    if q.multi_select {
                        m.selected = idx;
                        if !m.checked.remove(&idx) {
                            m.checked.insert(idx);
                        }
                    } else {
                        self.answer_question(opt.clone());
                        return;
                    }
                }
            }
            _ => {}
        }
        self.modal = Some(Modal::Question(m));
    }

    pub fn cancel_active_turn(&mut self) {
        let Some(ref session) = self.active_session else {
            return;
        };
        if session.draft {
            // Nothing runs on the daemon before the first message.
            self.status_banner = "Nothing to cancel".to_string();
            return;
        }
        let session_id = session.session_id.clone();
        self.status_banner = "Cancelling active turn...".to_string();
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        tokio::spawn(async move {
            let res = client
                .cancel_turn(&session_id)
                .await
                .map_err(|e| e.to_string());
            let _ = tx.send(AppAction::TurnCancelled(res));
        });
    }

    /// Queue (or interrupt-send) is possible: a non-draft chat that is running or has a queue.
    pub fn can_queue(&self) -> bool {
        self.active_session.as_ref().is_some_and(|s| {
            !s.draft && (s.status == SessionStatus::Running || !s.queue.is_empty())
        })
    }

    /// Puts a failed draft back unless the user has already typed something new.
    fn restore_draft(&mut self, text: String, images: Vec<ImageAttachment>) {
        if self.pending_images.is_empty() && !images.is_empty() {
            self.pending_images = images
                .into_iter()
                .map(|img| {
                    let len = img.data_base64.len() / 4 * 3;
                    (img, len)
                })
                .collect();
        }
        if self.composer.is_empty() {
            self.composer = text;
            self.composer_cursor = self.composer.chars().count();
            self.reset_composer_history_browse();
        }
    }

    /// Adds the message to the daemon queue; the item shows up optimistically.
    fn enqueue_message(&mut self, text: String, images: Option<Vec<ImageAttachment>>) {
        let Some(session) = self.active_session.as_mut() else {
            return;
        };
        let now = Utc::now();
        self.pending_seq += 1;
        let pending_id = format!("pending-{}-{}", now.timestamp_millis(), self.pending_seq);
        session.queue.push(QueuedMessageItem {
            id: pending_id.clone(),
            text: text.clone(),
            images: images.clone(),
            created_at: now.to_rfc3339(),
        });
        let session_id = session.session_id.clone();
        self.status_banner = "Queued".to_string();
        self.refresh_queue_popup();
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        tokio::spawn(async move {
            let restore = Some((text.clone(), images.clone().unwrap_or_default()));
            let result = client
                .enqueue_message(&session_id, text, images)
                .await
                .map_err(|e| e.to_string());
            let _ = tx.send(AppAction::QueueSynced {
                session_id,
                op: QueueOp::Enqueue,
                pending_id: Some(pending_id),
                restore_draft: restore,
                result,
            });
        });
    }

    /// Ctrl+Enter / Alt+Shift+S: send the draft (or the first queued item) in a parallel
    /// side agent without interrupting the running turn.
    pub fn send_now_parallel(&mut self) {
        if !self.can_queue() {
            return;
        }
        let text = self.composer.trim().to_string();
        if text.is_empty() && self.pending_images.is_empty() {
            let Some(s) = self.active_session.as_ref() else {
                return;
            };
            if s.queue.is_empty() {
                self.status_banner = "Nothing to send".to_string();
                return;
            }
            let Some(first_id) = s
                .queue
                .iter()
                .find(|q| !q.id.starts_with("pending-") && !s.queued_sending.contains(&q.id))
                .map(|q| q.id.clone())
            else {
                let busy = s.queue.iter().any(|q| s.queued_sending.contains(&q.id));
                self.status_banner = if busy {
                    "Already sending queued message...".to_string()
                } else {
                    "Still queuing, try again in a moment".to_string()
                };
                return;
            };
            self.send_queued_side(&first_id);
            return;
        }
        let images: Vec<ImageAttachment> =
            self.pending_images.drain(..).map(|(img, _)| img).collect();
        self.record_composer_history(&text);
        self.composer_undo.reset();
        self.composer.clear();
        self.composer_cursor = 0;
        self.slash_dismissed_for = None;
        let restore = Some((text.clone(), images.clone()));
        let images_opt = (!images.is_empty()).then_some(images);
        self.spawn_send_side(text, images_opt, restore);
    }

    fn spawn_send_side(
        &mut self,
        text: String,
        images: Option<Vec<ImageAttachment>>,
        restore_draft: Option<(String, Vec<ImageAttachment>)>,
    ) {
        let Some(session) = self.active_session.as_ref() else {
            return;
        };
        let session_id = session.session_id.clone();
        self.status_banner = "Sending in parallel...".to_string();
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        tokio::spawn(async move {
            let result = client
                .send_side(&session_id, text, images)
                .await
                .map_err(|e| e.to_string());
            let _ = tx.send(AppAction::SideSent {
                session_id,
                restore_draft,
                result,
            });
        });
    }

    fn handle_side_sent(
        &mut self,
        session_id: String,
        restore_draft: Option<(String, Vec<ImageAttachment>)>,
        result: Result<SendSideResponse, String>,
    ) {
        let is_active = self
            .active_session
            .as_ref()
            .is_some_and(|s| s.session_id == session_id);
        match result {
            Ok(res) => {
                if is_active {
                    let msg_count = self.messages.len();
                    if let Some(s) = self.active_session.as_mut() {
                        s.queue = res.queue;
                        if res.outcome == SendSideOutcome::Queued {
                            self.status_banner = match res.reason {
                                Some(r) if !r.trim().is_empty() => {
                                    format!("Added to the queue: {r}")
                                }
                                _ => "Added to the queue.".to_string(),
                            };
                        } else if let Some(side) = res.side {
                            crate::side_agent::apply_side_started(
                                &mut s.side_agents,
                                side,
                                msg_count,
                            );
                            self.auto_scroll = true;
                            self.status_banner = "Running in parallel".to_string();
                        } else {
                            s.interrupted = None;
                            self.status_banner = "Sent".to_string();
                        }
                    }
                }
            }
            Err(err) => {
                if is_active && let Some((text, images)) = restore_draft {
                    self.restore_draft(text, images);
                }
                self.status_banner = format_side_error(&err);
            }
        }
        self.refresh_queue_popup();
        self.refresh_side_popup();
    }

    fn handle_queued_forwarded(
        &mut self,
        session_id: String,
        queue_id: String,
        parallel: bool,
        outcome: QueuedForwardOutcome,
    ) {
        let is_active = self
            .active_session
            .as_ref()
            .is_some_and(|s| s.session_id == session_id);
        if is_active && let Some(s) = self.active_session.as_mut() {
            s.queued_sending.remove(&queue_id);
        }
        match outcome {
            QueuedForwardOutcome::AlreadySent(queue) => {
                if is_active && let Some(s) = self.active_session.as_mut() {
                    s.queue = queue;
                }
                self.status_banner = "Already sent by the agent".to_string();
            }
            QueuedForwardOutcome::SideStarted(res) => {
                self.handle_side_sent(session_id, None, Ok(res));
                return;
            }
            QueuedForwardOutcome::InterruptSent(queue) => {
                if is_active && let Some(s) = self.active_session.as_mut() {
                    s.queue = queue;
                }
                self.status_banner = "Sent".to_string();
            }
            QueuedForwardOutcome::RemoveFailed(err) => {
                self.status_banner = if err.contains("404") || err.contains("not found") {
                    "Session not found on the daemon; start a new chat with /new".to_string()
                } else {
                    format!("Queue failed: {err}")
                };
            }
            QueuedForwardOutcome::ForwardFailedReenqueued { error, queue } => {
                if is_active && let Some(s) = self.active_session.as_mut() {
                    s.queue = queue;
                }
                let prefix = if parallel {
                    format_side_error(&error)
                } else {
                    format!("Stop & send failed: {error}")
                };
                self.status_banner = format!("{prefix} (kept in queue)");
            }
            QueuedForwardOutcome::ForwardFailedLost {
                error,
                queue,
                text,
                images,
            } => {
                if is_active {
                    if let Some(s) = self.active_session.as_mut() {
                        s.queue = queue;
                    }
                    self.restore_draft(text, images);
                }
                self.status_banner = if parallel {
                    format_side_error(&error)
                } else {
                    format!("Stop & send failed: {error}")
                };
            }
        }
        self.refresh_queue_popup();
        self.refresh_side_popup();
    }

    fn stop_and_send_text_with_images(
        &mut self,
        text: String,
        images: Option<Vec<ImageAttachment>>,
    ) {
        if text.is_empty() && images.as_ref().is_none_or(Vec::is_empty) {
            self.status_banner = "Usage: /stop-send <message>".to_string();
            return;
        }
        if !self.can_queue() {
            self.send_text_and_images(text, images);
            return;
        }
        let restore = Some((text.clone(), images.clone().unwrap_or_default()));
        let text_opt = (!text.is_empty()).then_some(text);
        self.spawn_interrupt_send(text_opt, images, restore);
    }

    /// Alt+Shift+I: explicitly cancel the running turn and send the draft (or first queued item).
    pub fn interrupt_and_send_now(&mut self) {
        if !self.can_queue() {
            return;
        }
        let text = self.composer.trim().to_string();
        if text.is_empty()
            && self.pending_images.is_empty()
            && self
                .active_session
                .as_ref()
                .is_some_and(|s| s.queue.is_empty())
        {
            self.status_banner = "Nothing to send".to_string();
            return;
        }
        let images: Vec<ImageAttachment> =
            self.pending_images.drain(..).map(|(img, _)| img).collect();
        self.record_composer_history(&text);
        self.composer_undo.reset();
        self.composer.clear();
        self.composer_cursor = 0;
        self.slash_dismissed_for = None;
        let has_draft = !text.is_empty() || !images.is_empty();
        let restore = has_draft.then(|| (text.clone(), images.clone()));
        let text_opt = (!text.is_empty()).then_some(text);
        let images_opt = (!images.is_empty()).then_some(images);
        self.spawn_interrupt_send(text_opt, images_opt, restore);
    }

    fn spawn_interrupt_send(
        &mut self,
        text: Option<String>,
        images: Option<Vec<ImageAttachment>>,
        restore_draft: Option<(String, Vec<ImageAttachment>)>,
    ) {
        let Some(session) = self.active_session.as_ref() else {
            return;
        };
        let session_id = session.session_id.clone();
        self.status_banner = "Interrupting turn...".to_string();
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        tokio::spawn(async move {
            let result = client
                .interrupt_and_send(&session_id, text, images)
                .await
                .map_err(|e| e.to_string());
            let _ = tx.send(AppAction::QueueSynced {
                session_id,
                op: QueueOp::InterruptSend,
                pending_id: None,
                restore_draft,
                result,
            });
        });
    }

    fn handle_queue_synced(
        &mut self,
        session_id: String,
        op: QueueOp,
        pending_id: Option<String>,
        restore_draft: Option<(String, Vec<ImageAttachment>)>,
        result: Result<Vec<QueuedMessageItem>, String>,
    ) {
        let is_active = self
            .active_session
            .as_ref()
            .is_some_and(|s| s.session_id == session_id);
        match result {
            Ok(queue) => {
                if is_active && let Some(s) = self.active_session.as_mut() {
                    s.queue = queue;
                }
                match op {
                    QueueOp::Enqueue => {}
                    QueueOp::Delete => self.status_banner = "Removed from queue".to_string(),
                    QueueOp::InterruptSend => self.status_banner = "Sent".to_string(),
                }
            }
            Err(err) => {
                if is_active
                    && let Some(id) = pending_id
                    && let Some(s) = self.active_session.as_mut()
                    && let Some(pos) = s.queue.iter().position(|q| q.id == id)
                {
                    s.queue.remove(pos);
                }
                if is_active && let Some((text, images)) = restore_draft {
                    self.restore_draft(text, images);
                }
                self.status_banner = if err.contains("404") || err.contains("not found") {
                    "Session not found on the daemon; start a new chat with /new".to_string()
                } else {
                    format!("Queue failed: {err}")
                };
            }
        }
        self.refresh_queue_popup();
    }

    /// `/queue`: list queued messages (Enter sends one now, `d` deletes it).
    pub fn open_queue_popup(&mut self) {
        let empty = self
            .active_session
            .as_ref()
            .is_none_or(|s| s.queue.is_empty());
        if empty {
            self.status_banner = "Queue is empty".to_string();
            return;
        }
        let popup = self.build_queue_popup();
        self.modal = Some(Modal::Popup(PopupState {
            kind: PopupKind::Queue,
            popup,
        }));
    }

    fn build_queue_popup(&self) -> Popup {
        let items = self
            .active_session
            .as_ref()
            .map(|s| s.queue.as_slice())
            .unwrap_or_default()
            .iter()
            .enumerate()
            .map(|(i, q)| PopupItem::action(queue_preview(i + 1, q), q.id.clone()))
            .collect();
        Popup::new("Queue", items)
            .with_hint("Enter/s send now · i stop & send · d/Del delete · Esc close")
    }

    /// Keeps an open `/queue` popup in sync; closes it when the queue is empty.
    fn refresh_queue_popup(&mut self) {
        if !matches!(&self.modal, Some(Modal::Popup(st)) if st.kind == PopupKind::Queue) {
            return;
        }
        if self
            .active_session
            .as_ref()
            .is_none_or(|s| s.queue.is_empty())
        {
            self.modal = None;
            return;
        }
        let mut popup = self.build_queue_popup();
        if let Some(Modal::Popup(st)) = &mut self.modal {
            let (path, sel) = st.popup.position();
            popup.restore(path, sel);
            st.popup = popup;
        }
    }

    /// Deletes a queued item; it stays listed until the daemon confirms.
    fn delete_queued(&mut self, id: &str) {
        let Some(s) = self.active_session.as_ref() else {
            return;
        };
        if id.starts_with("pending-") {
            self.status_banner = "Still queuing, try again in a moment".to_string();
            return;
        }
        if s.queued_sending.contains(id) {
            self.status_banner = "Already sending queued message...".to_string();
            return;
        }
        if !s.queue.iter().any(|q| q.id == id) {
            return;
        }
        let session_id = s.session_id.clone();
        self.status_banner = "Removing...".to_string();
        let id = id.to_string();
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        tokio::spawn(async move {
            let result = client
                .remove_queued_message(&session_id, &id)
                .await
                .map(|(_, queue)| queue)
                .map_err(|e| e.to_string());
            let _ = tx.send(AppAction::QueueSynced {
                session_id,
                op: QueueOp::Delete,
                pending_id: None,
                restore_draft: None,
                result,
            });
        });
    }

    /// Removes a queued item, then runs it in a parallel side agent. Re-enqueues on failure.
    fn send_queued_side(&mut self, id: &str) {
        let Some(s) = self.active_session.as_mut() else {
            return;
        };
        if id.starts_with("pending-") {
            self.status_banner = "Still queuing, try again in a moment".to_string();
            return;
        }
        if s.queued_sending.contains(id) {
            self.status_banner = "Already sending queued message...".to_string();
            return;
        }
        let Some(item) = s.queue.iter().find(|q| q.id == id).cloned() else {
            return;
        };
        let queue_id = item.id.clone();
        s.queued_sending.insert(queue_id.clone());
        let session_id = s.session_id.clone();
        if matches!(&self.modal, Some(Modal::Popup(st)) if st.kind == PopupKind::Queue) {
            self.modal = None;
        }
        self.status_banner = "Sending in parallel...".to_string();
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        tokio::spawn(async move {
            let outcome = send_queued_side_flow(&client, &session_id, item).await;
            let _ = tx.send(AppAction::QueuedForwarded {
                session_id,
                queue_id,
                parallel: true,
                outcome,
            });
        });
    }

    /// Removes a queued item, then interrupts the turn and sends it right away. Unless
    /// the daemon already dispatched the item, in which case nothing is interrupted.
    fn send_queued_now(&mut self, id: &str) {
        let Some(s) = self.active_session.as_mut() else {
            return;
        };
        if id.starts_with("pending-") {
            // The popup stays open: the item has no server id yet.
            self.status_banner = "Still queuing, try again in a moment".to_string();
            return;
        }
        if s.queued_sending.contains(id) {
            self.status_banner = "Already sending queued message...".to_string();
            return;
        }
        let Some(item) = s.queue.iter().find(|q| q.id == id).cloned() else {
            return;
        };
        let queue_id = item.id.clone();
        s.queued_sending.insert(queue_id.clone());
        let session_id = s.session_id.clone();
        if matches!(&self.modal, Some(Modal::Popup(st)) if st.kind == PopupKind::Queue) {
            self.modal = None;
        }
        self.status_banner = "Interrupting turn...".to_string();
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        tokio::spawn(async move {
            let outcome = send_queued_now_flow(&client, &session_id, item).await;
            let _ = tx.send(AppAction::QueuedForwarded {
                session_id,
                queue_id,
                parallel: false,
                outcome,
            });
        });
    }

    fn open_side_popup_selecting(&mut self, select_id: Option<&str>) {
        let empty = self
            .active_session
            .as_ref()
            .is_none_or(|s| s.side_agents.entries.is_empty());
        if empty {
            self.status_banner = "No parallel side agents in this session".to_string();
            return;
        }
        let mut popup = self.build_side_popup();
        if let Some(id) = select_id
            && let Some(idx) = self
                .active_session
                .as_ref()
                .and_then(|s| s.side_agents.entries.iter().position(|e| e.info.id == id))
        {
            popup.selected = idx;
        }
        self.modal = Some(Modal::Popup(PopupState {
            kind: PopupKind::SideAgents,
            popup,
        }));
    }

    /// `/side`: list parallel side agents of the current session (stop, diff, discard).
    pub fn open_side_popup(&mut self) {
        let empty = self
            .active_session
            .as_ref()
            .is_none_or(|s| s.side_agents.entries.is_empty());
        if empty {
            self.status_banner = "No parallel side agents in this session".to_string();
            return;
        }
        let popup = self.build_side_popup();
        self.modal = Some(Modal::Popup(PopupState {
            kind: PopupKind::SideAgents,
            popup,
        }));
    }

    fn build_side_popup(&self) -> Popup {
        let now = Utc::now();
        let items = self
            .active_session
            .as_ref()
            .map(|s| s.side_agents.entries.as_slice())
            .unwrap_or_default()
            .iter()
            .map(|e| {
                let elapsed = crate::side_agent::format_elapsed(
                    &e.info.started_at,
                    e.info.ended_at.as_deref(),
                    now,
                );
                let icon = match e.info.status {
                    SideAgentStatus::Running => "●",
                    SideAgentStatus::Done => "✓",
                    SideAgentStatus::Failed | SideAgentStatus::Cancelled => "✕",
                };
                let snippet = crate::side_agent::prompt_snippet(&e.info.text, 44);
                let label = format!("{icon} {snippet}");
                let files = e.info.files_changed.unwrap_or(0);
                let value = if e.info.status == SideAgentStatus::Running {
                    format!("running {elapsed}")
                } else if files > 0 {
                    let word = if files == 1 { "file" } else { "files" };
                    if e.discarded || e.info.branch.is_none() {
                        format!("{elapsed} · {files} {word} · discarded")
                    } else {
                        let branch = e.info.branch.as_deref().unwrap_or("");
                        format!("{elapsed} · {files} {word} · {branch}")
                    }
                } else {
                    match e.info.status {
                        SideAgentStatus::Done => format!("done {elapsed}"),
                        SideAgentStatus::Failed => format!("failed {elapsed}"),
                        SideAgentStatus::Cancelled => format!("cancelled {elapsed}"),
                        SideAgentStatus::Running => format!("running {elapsed}"),
                    }
                };
                PopupItem::action(label, e.info.id.clone()).with_value(value)
            })
            .collect();
        Popup::new("Side agents", items)
            .with_hint("x/Enter stop · v/Enter diff · D discard · Esc close")
    }

    fn refresh_side_popup(&mut self) {
        if !matches!(&self.modal, Some(Modal::Popup(st)) if st.kind == PopupKind::SideAgents) {
            return;
        }
        if self
            .active_session
            .as_ref()
            .is_none_or(|s| s.side_agents.entries.is_empty())
        {
            self.modal = None;
            return;
        }
        let mut popup = self.build_side_popup();
        if let Some(Modal::Popup(st)) = &mut self.modal {
            let (path, sel) = st.popup.position();
            popup.restore(path, sel);
            st.popup = popup;
        }
    }

    fn selected_side_entry(&self, popup: &Popup) -> Option<crate::side_agent::SideEntry> {
        let id = popup
            .items()
            .get(popup.selected)
            .and_then(|i| match &i.kind {
                crate::popup::ItemKind::Action(id) => Some(id.as_str()),
                _ => None,
            })?;
        self.active_session
            .as_ref()?
            .side_agents
            .entries
            .iter()
            .find(|e| e.info.id == id)
            .cloned()
    }

    fn side_popup_primary_action(&mut self, id: &str) {
        let Some(entry) = self
            .active_session
            .as_ref()
            .and_then(|s| s.side_agents.entries.iter().find(|e| e.info.id == id))
            .cloned()
        else {
            return;
        };
        if entry.info.status == SideAgentStatus::Running {
            self.cancel_side_agent(id);
        } else if entry.has_worktree() {
            self.open_side_diff(id);
        } else {
            self.status_banner = "No worktree diff available".to_string();
        }
    }

    pub fn cancel_side_agent(&mut self, side_id: &str) {
        let Some(s) = self.active_session.as_ref() else {
            return;
        };
        let Some(entry) = s.side_agents.entries.iter().find(|e| e.info.id == side_id) else {
            return;
        };
        if entry.info.status != SideAgentStatus::Running {
            self.status_banner = "Side agent already finished".to_string();
            return;
        }
        let session_id = s.session_id.clone();
        let side_id = side_id.to_string();
        self.status_banner = "Stopping side agent...".to_string();
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        tokio::spawn(async move {
            let result = client
                .cancel_side(&session_id, &side_id)
                .await
                .map(|r| r.cancelled)
                .map_err(|e| e.to_string());
            let _ = tx.send(AppAction::SideCancelled { session_id, result });
        });
    }

    pub fn open_side_diff(&mut self, side_id: &str) {
        let Some(s) = self.active_session.as_ref() else {
            return;
        };
        let Some(entry) = s.side_agents.entries.iter().find(|e| e.info.id == side_id) else {
            return;
        };
        if !entry.has_worktree() {
            self.status_banner = "No worktree diff available".to_string();
            return;
        }
        let session_id = s.session_id.clone();
        let branch = entry.info.branch.clone();
        let side_id = side_id.to_string();
        self.modal = Some(Modal::SideDiff(crate::side_agent::SideDiffModal {
            side_id: side_id.clone(),
            branch,
            diff: None,
            error: None,
            scroll: 0,
        }));
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        tokio::spawn(async move {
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
        });
    }

    fn open_side_discard_confirm(&mut self, side_id: &str) {
        let Some(entry) = self
            .active_session
            .as_ref()
            .and_then(|s| s.side_agents.entries.iter().find(|e| e.info.id == side_id))
            .cloned()
        else {
            return;
        };
        if !entry.has_worktree() {
            self.status_banner = "No worktree to discard".to_string();
            return;
        }
        self.modal = Some(Modal::SideDiscard(crate::side_agent::SideDiscardConfirm {
            side_id: entry.info.id,
            branch: entry.info.branch,
            files_changed: entry.info.files_changed.unwrap_or(0),
        }));
    }

    fn confirm_side_discard(&mut self, side_id: &str) {
        let Some(s) = self.active_session.as_mut() else {
            return;
        };
        if s.side_discarding.contains(side_id) {
            self.open_side_popup_selecting(Some(side_id));
            self.status_banner = "Already discarding worktree...".to_string();
            return;
        }
        s.side_discarding.insert(side_id.to_string());
        let session_id = s.session_id.clone();
        let side_id = side_id.to_string();
        self.open_side_popup_selecting(Some(&side_id));
        self.status_banner = "Discarding worktree...".to_string();
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        tokio::spawn(async move {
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
        });
    }

    /// `/resume`: continue a turn the daemon reported as interrupted.
    pub fn resume_interrupted(&mut self) {
        let Some(s) = self.active_session.as_ref() else {
            self.status_banner = "No active session".to_string();
            return;
        };
        if s.interrupted.is_none() {
            self.status_banner = "Nothing to resume".to_string();
        } else if s.status == SessionStatus::Running {
            self.status_banner = "Turn is already running".to_string();
        } else {
            self.send_text_message(RESUME_PROMPT.to_string());
        }
    }

    pub fn toggle_claude_chrome(&mut self) {
        let Some(ref session) = self.active_session else {
            self.status_banner = "No active session".to_string();
            return;
        };
        if session.agent != AgentType::Claude {
            self.status_banner = "Chrome toggle is only available for Claude sessions".to_string();
            return;
        }
        let next = !session.chrome;
        if session.draft && session.status == SessionStatus::Running {
            self.status_banner = LOCKED_MSG.to_string();
            return;
        }
        if session.draft {
            if let Some(s) = self.active_session.as_mut() {
                s.apply_update(&UpdateSessionRequest {
                    chrome: Some(next),
                    ..Default::default()
                });
            }
            self.status_banner = format!("Chrome -> {next}");
            return;
        }
        let session_id = session.session_id.clone();
        self.status_banner = format!("Updating Chrome setting -> {}...", next);
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        tokio::spawn(async move {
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
            let _ = tx.send(AppAction::SessionUpdated {
                session_id,
                result: res,
            });
        });
    }

    pub fn yank_last_assistant_message(&mut self) {
        let Some(msg) = self
            .messages
            .iter()
            .rev()
            .find(|m| m.role == MessageRole::Assistant && !m.text.trim().is_empty())
        else {
            self.status_banner = "No assistant message to copy".to_string();
            return;
        };
        match copy_to_clipboard(&msg.text) {
            Ok(()) => {
                self.status_banner = format!("Copied last reply ({} chars)", msg.text.len());
            }
            Err(err) => {
                self.status_banner = format!("Copy failed: {err}");
            }
        }
    }

    pub fn yank_last_code_block(&mut self) {
        let found = self
            .messages
            .iter()
            .rev()
            .filter(|m| m.role == MessageRole::Assistant)
            .find_map(|m| extract_last_code_block(&m.text));
        let Some(code) = found else {
            self.status_banner = "No code block found in assistant replies".to_string();
            return;
        };
        match copy_to_clipboard(&code) {
            Ok(()) => {
                self.status_banner = format!("Copied code block ({} chars)", code.len());
            }
            Err(err) => {
                self.status_banner = format!("Copy failed: {err}");
            }
        }
    }

    // ---- Slash commands -------------------------------------------------

    /// Entries of the slash autocomplete for the current composer text (empty when inactive).
    pub fn slash_entries(&self) -> Vec<CommandGroup> {
        if !self.slash_active() {
            return Vec::new();
        }
        let query = self.composer.trim_start_matches('/');
        commands::filter_commands(self.active_session.as_ref().map(|s| s.agent), query)
    }

    pub fn slash_active(&self) -> bool {
        self.composer_mode == ComposerMode::Insert
            && self.modal.is_none()
            && self.composer_history_index.is_none()
            && self.composer.starts_with('/')
            && !self.composer.contains(char::is_whitespace)
            && self.slash_dismissed_for.as_deref() != Some(self.composer.as_str())
    }

    fn current_slash_entry(&self) -> Option<CommandEntry> {
        let groups = self.slash_entries();
        let flat = commands::flatten(&groups);
        flat.get(self.slash_selected.min(flat.len().saturating_sub(1)))
            .map(|e| (*e).clone())
    }

    /// Handles autocomplete keys; returns true when the key was consumed.
    fn handle_slash_key(&mut self, key: KeyEvent) -> bool {
        if !self.slash_active() {
            return false;
        }
        let groups = self.slash_entries();
        let len = commands::flatten(&groups).len();
        if len == 0 {
            return false;
        }
        if key.modifiers.contains(KeyModifiers::ALT) {
            return false;
        }
        let ctrl = key.modifiers.contains(KeyModifiers::CONTROL);
        match key.code {
            KeyCode::Up => {
                self.slash_selected = self.slash_selected.saturating_sub(1);
            }
            KeyCode::Char('p') if ctrl => {
                self.slash_selected = self.slash_selected.saturating_sub(1);
            }
            KeyCode::Down => {
                self.slash_selected = (self.slash_selected + 1).min(len - 1);
            }
            KeyCode::Char('n') if ctrl => {
                self.slash_selected = (self.slash_selected + 1).min(len - 1);
            }
            KeyCode::Esc => {
                self.slash_dismissed_for = Some(self.composer.clone());
            }
            KeyCode::Tab => {
                if let Some(entry) = self.current_slash_entry() {
                    self.composer = match entry.action {
                        EntryAction::Tillr(_) => entry.label.clone(),
                        EntryAction::Agent(c) => c.text.to_string(),
                    };
                    self.composer_cursor = self.composer.chars().count();
                    self.slash_selected = 0;
                }
            }
            KeyCode::Enter
                if !key.modifiers.intersects(
                    KeyModifiers::CONTROL | KeyModifiers::ALT | KeyModifiers::SHIFT,
                ) =>
            {
                if let Some(entry) = self.current_slash_entry() {
                    self.run_slash_entry(entry);
                }
            }
            _ => return false,
        }
        true
    }

    fn run_slash_entry(&mut self, entry: CommandEntry) {
        match entry.action {
            EntryAction::Tillr(TillrCommand::StopSend) => {
                self.composer = "/stop-send ".to_string();
                self.composer_cursor = self.composer.chars().count();
                self.slash_selected = 0;
                self.reset_composer_history_browse();
            }
            EntryAction::Tillr(cmd) => {
                let submitted = entry.label.clone();
                self.record_composer_history(&submitted);
                self.slash_dismissed_for = None;
                self.composer_undo.reset();
                self.composer.clear();
                self.composer_cursor = 0;
                self.slash_selected = 0;
                self.execute_tillr_command(cmd);
            }
            EntryAction::Agent(c) => {
                self.slash_selected = 0;
                match c.mode {
                    AgentCommandMode::Send => {
                        self.composer = c.text.to_string();
                        self.send_composer_message();
                    }
                    AgentCommandMode::Insert => {
                        self.composer = c.text.to_string();
                        self.composer_cursor = self.composer.chars().count();
                        self.reset_composer_history_browse();
                    }
                }
            }
        }
    }

    pub fn execute_tillr_command(&mut self, cmd: TillrCommand) {
        match cmd {
            TillrCommand::Model => self.open_model_picker(),
            TillrCommand::Sub => self.open_subscription_change(),
            TillrCommand::Handoff | TillrCommand::HandoffNew => self.open_handoff(),
            TillrCommand::Copy => self.open_copy_popup(),
            TillrCommand::Chats => self.open_chats_popup(),
            TillrCommand::Options => self.open_options_popup(),
            TillrCommand::Extensions => self.open_extensions_settings(),
            TillrCommand::New => self.start_default_draft(),
            TillrCommand::NewIn => self.open_new_chat_modal(),
            TillrCommand::Help => self.modal = Some(Modal::Help),
            TillrCommand::Cancel => self.cancel_active_turn(),
            TillrCommand::Quit => self.should_quit = true,
            TillrCommand::Quota => self.open_quota_popup(),
            TillrCommand::Settings => self.open_settings_popup(),
            TillrCommand::Queue => self.open_queue_popup(),
            TillrCommand::Resume => self.resume_interrupted(),
            TillrCommand::Rewind => self.open_rewind_popup(),
            TillrCommand::Side => self.open_side_popup(),
            TillrCommand::StopSend => {
                self.status_banner = "Usage: /stop-send <message>".to_string();
            }
            TillrCommand::Schedules => self.open_schedules_modal(false),
            TillrCommand::System => {
                self.fetch_system();
                self.modal = Some(Modal::SystemDetail);
            }
        }
    }

    pub fn open_copy_popup(&mut self) {
        self.modal = Some(Modal::Popup(PopupState {
            kind: PopupKind::Copy,
            popup: Popup::new(
                "Copy",
                vec![
                    PopupItem::action("Whole chat", "whole"),
                    PopupItem::action("Last reply", "reply"),
                    PopupItem::action("Last code block", "code"),
                ],
            ),
        }));
    }

    /// Recent conversations, those in the current folder first.
    pub fn open_chats_popup(&mut self) {
        let cwd = self.active_label_path();
        let (here, other): (Vec<&ConversationSummary>, Vec<&ConversationSummary>) = self
            .conversations
            .iter()
            .partition(|c| is_same_or_subpath(c.label_path(), &cwd));
        // All chats stay searchable; only the rendered rows are capped by the popup.
        let items: Vec<PopupItem> = here
            .into_iter()
            .chain(other)
            .map(|c| {
                let project = c.label_path();
                let folder = project.rsplit('/').find(|p| !p.is_empty()).unwrap_or("");
                let search = if project == c.cwd {
                    c.cwd.clone()
                } else {
                    format!("{project} {}", c.cwd)
                };
                let label = if c.running {
                    format!("● {}", c.title)
                } else if self.has_unread_conversation(&c.id) {
                    format!("✉ {}", c.title)
                } else {
                    c.title.clone()
                };
                let mut item = PopupItem::action(label, c.id.clone())
                    .with_value(format!("{} · {folder}", c.agent.label()))
                    .with_search(search);
                if self.is_hidden_automated(c) {
                    item = item.hidden_unless_filtered();
                }
                item
            })
            .collect();
        if items.iter().all(|i| i.hidden_unfiltered) {
            self.status_banner = "No chats yet".to_string();
            return;
        }
        self.modal = Some(Modal::Popup(PopupState {
            kind: PopupKind::Chats,
            popup: Popup::new("Chats", items)
                .with_filter()
                .with_hint("↑↓ move · Enter open · Esc close"),
        }));
    }

    /// Models, extensions, then the options popup (needs both to be accurate).
    pub fn open_options_popup(&mut self) {
        let Some(ref session) = self.active_session else {
            self.status_banner = "Open or create a session first".to_string();
            return;
        };
        if self.is_running() {
            self.status_banner = LOCKED_MSG.to_string();
            return;
        }
        let agent = session.agent;
        let need_models = !self.models_cache.contains_key(&agent);
        self.status_banner = "Loading options...".to_string();
        self.fetch_browser_status();
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        tokio::spawn(async move {
            let models = if need_models {
                Some(client.get_models(agent).await.map_err(|e| e.to_string()))
            } else {
                None
            };
            let extensions = client
                .get_extensions(agent)
                .await
                .map_err(|e| e.to_string());
            let _ = tx.send(AppAction::OptionsLoaded {
                agent,
                models,
                extensions,
            });
        });
    }

    fn build_options_popup(&self) -> Option<Popup> {
        let session = self.active_session.as_ref()?;
        Some(options_popup_with(
            session,
            &self.current_efforts(),
            &self.session_mcps(),
            self.browser_option_rows(),
        ))
    }

    /// Efforts allowed for the active session's model (from the cached model list).
    fn current_efforts(&self) -> Vec<EffortLevel> {
        let Some(session) = self.active_session.as_ref() else {
            return Vec::new();
        };
        let models = self
            .models_cache
            .get(&session.agent)
            .map(Vec::as_slice)
            .unwrap_or(&[]);
        allowed_efforts(session, models)
    }

    fn session_mcps(&self) -> Vec<ExtensionItem> {
        match (&self.extensions_cache, &self.active_session) {
            (Some(ext), Some(s)) if ext.agent == s.agent => ext.mcps.clone(),
            _ => Vec::new(),
        }
    }

    fn effort_busy(&self) -> bool {
        self.active_session
            .as_ref()
            .and_then(|s| self.effort_sync.get(&s.session_id))
            .is_some_and(EffortSync::busy)
    }

    /// `Alt+i`: Auto, then every level of the current model, then Auto again.
    fn cycle_effort(&mut self) {
        let Some(session) = self.active_session.as_ref() else {
            self.status_banner = "Open or create a session first".to_string();
            return;
        };
        if !schedules::agent_supports_effort(session.agent) {
            self.status_banner = NO_EFFORT_MSG.to_string();
            return;
        }
        if session.model.is_some() && !self.models_cache.contains_key(&session.agent) {
            self.wait_for_models();
        } else {
            self.step_effort(1);
        }
    }

    fn wait_for_models(&mut self) {
        let Some(session) = self.active_session.as_ref() else {
            return;
        };
        let agent = session.agent;
        if let Some(wait) = &mut self.effort_wait
            && wait.session_id == session.session_id
            && wait.open_req_id == self.open_req_id
            && wait.agent == agent
        {
            wait.steps += 1;
            return;
        }
        self.effort_wait = Some(EffortWait {
            session_id: session.session_id.clone(),
            open_req_id: self.open_req_id,
            agent,
            steps: 1,
        });
        self.status_banner = "Loading models...".to_string();
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        tokio::spawn(async move {
            let result = client.get_models(agent).await.map_err(|e| e.to_string());
            let _ = tx.send(AppAction::EffortModelsLoaded { agent, result });
        });
    }

    fn on_effort_models(&mut self, agent: AgentType, result: Result<ModelsResponse, String>) {
        let wait = self.effort_wait.take_if(|w| w.agent == agent);
        let current = wait.as_ref().is_some_and(|w| {
            w.open_req_id == self.open_req_id
                && self
                    .active_session
                    .as_ref()
                    .is_some_and(|s| s.session_id == w.session_id && s.agent == agent)
        });
        match result {
            Ok(data) => {
                cache_models(&mut self.models_cache, &mut self.default_models, data);
                if current && let Some(wait) = wait {
                    self.step_effort(wait.steps);
                }
            }
            Err(err) if current => self.status_banner = format!("Models error: {err}"),
            Err(_) => {}
        }
    }

    fn step_effort(&mut self, steps: usize) {
        let levels = self.current_efforts();
        if levels.is_empty() {
            self.status_banner = NO_EFFORT_MSG.to_string();
            return;
        }
        let mut effort = self.active_session.as_ref().and_then(|s| s.effort);
        for _ in 0..steps {
            effort = match effort.and_then(|e| levels.iter().position(|l| *l == e)) {
                Some(i) => levels.get(i + 1).copied(),
                None => levels.first().copied(),
            };
        }
        self.set_effort(effort);
    }

    /// Shows the new effort at once and sends it to the daemon (drafts stay local).
    fn set_effort(&mut self, effort: Option<EffortLevel>) {
        let Some(session) = self.active_session.as_mut() else {
            return;
        };
        let (previous, pending) = (session.effort, session.effort_pending);
        session.effort = effort;
        self.status_banner = format!("Effort: {}", effort.map_or("auto", |e| e.as_str()));
        if !session.draft {
            let session_id = session.session_id.clone();
            let sync = self.effort_sync.entry(session_id.clone()).or_default();
            if !sync.busy() {
                sync.confirmed = previous;
                sync.confirmed_pending = pending;
            }
            sync.desired = effort;
            self.flush_effort(&session_id);
        }
        self.refresh_options_popup();
    }

    /// Sends the latest choice unless a settings request of the chat is still in flight.
    fn flush_effort(&mut self, session_id: &str) {
        let active = self
            .active_session
            .as_ref()
            .is_some_and(|s| s.session_id == session_id);
        if active && self.options_in_flight {
            return;
        }
        let Some(sync) = self.effort_sync.get_mut(session_id) else {
            return;
        };
        if sync.in_flight.is_some() || sync.desired == sync.confirmed {
            return;
        }
        self.send_effort(session_id);
    }

    fn send_effort(&mut self, session_id: &str) {
        let Some(sync) = self.effort_sync.get_mut(session_id) else {
            return;
        };
        let sent = sync.desired;
        sync.in_flight = Some(sent);
        sync.echo_pending = None;
        sync.superseded = false;
        sync.unechoed.push(sent);
        let session_id = session_id.to_string();
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        tokio::spawn(async move {
            let req = UpdateSessionRequest {
                effort: Some(sent),
                ..Default::default()
            };
            let result = client
                .update_session(&session_id, &req)
                .await
                .map_err(|e| e.to_string());
            let _ = tx.send(AppAction::EffortUpdated {
                session_id,
                sent,
                result,
            });
        });
    }

    fn on_effort_updated(
        &mut self,
        session_id: &str,
        sent: Option<EffortLevel>,
        result: Result<SessionSettingsResponse, String>,
    ) {
        let Some(sync) = self.effort_sync.get_mut(session_id) else {
            return;
        };
        if sync.in_flight != Some(sent) {
            return;
        }
        sync.in_flight = None;
        let error = match result {
            Ok(settings) => {
                if !sync.superseded {
                    sync.confirmed = settings.effort;
                    sync.confirmed_pending = sync.echo_pending.unwrap_or(settings.effort_pending);
                }
                if sync.desired != sent && sync.desired != sync.confirmed {
                    self.flush_effort(session_id);
                    return;
                }
                sync.desired = sync.confirmed;
                None
            }
            Err(err) => {
                if let Some(i) = sync.unechoed.iter().rposition(|e| *e == sent) {
                    sync.unechoed.remove(i);
                }
                // A newer choice is sent even if it matches the confirmed value: the
                // daemon may have stored the failed one.
                if sync.desired != sent {
                    self.send_effort(session_id);
                    return;
                }
                sync.desired = sync.confirmed;
                Some(err)
            }
        };
        let (effort, pending) = (sync.confirmed, sync.confirmed_pending);
        let Some(s) = self
            .active_session
            .as_mut()
            .filter(|s| s.session_id == session_id)
        else {
            return;
        };
        s.effort = effort;
        s.effort_pending = pending;
        if let Some(err) = error {
            self.status_banner = format!("Effort change failed: {err}");
        } else if pending {
            self.status_banner = EFFORT_PENDING_MSG.to_string();
        }
        self.refresh_options_popup();
    }

    /// Settings changed on the daemon, by this client or another one.
    fn on_session_settings(
        &mut self,
        model: Option<String>,
        effort: Option<EffortLevel>,
        pending: bool,
    ) {
        let Some(s) = self.active_session.as_mut() else {
            return;
        };
        s.model = model;
        let mut outdated = false;
        if let Some(sync) = self.effort_sync.get_mut(&s.session_id) {
            let echo = sync.unechoed.iter().position(|e| *e == effort);
            match echo {
                Some(i) => drop(sync.unechoed.drain(..=i)),
                None => sync.unechoed.clear(),
            }
            // An echo of an older request while a newer one is still to come.
            let older = echo.is_some() && !sync.unechoed.is_empty();
            if sync.in_flight == Some(effort) {
                sync.echo_pending = Some(pending);
            } else if sync.in_flight.is_some() && sync.echo_pending.is_some() {
                sync.superseded = true;
            }
            let busy = sync.busy();
            outdated = older || busy;
            if busy || !older {
                sync.confirmed = effort;
                sync.confirmed_pending = pending;
                if !busy {
                    sync.desired = effort;
                }
            }
        }
        if !outdated {
            s.effort = effort;
            s.effort_pending = pending;
            if pending {
                self.status_banner = EFFORT_PENDING_MSG.to_string();
            } else if self.status_banner == EFFORT_PENDING_MSG {
                self.status_banner.clear();
            }
        }
        self.refresh_options_popup();
    }

    fn apply_settings(&mut self, settings: SessionSettingsResponse) {
        let keep_effort = self.effort_busy();
        if let Some(ref mut s) = self.active_session {
            s.model = settings.model;
            s.chrome = settings.chrome;
            if !keep_effort {
                s.effort = settings.effort;
                s.effort_pending = settings.effort_pending;
            }
            s.disable_skills = settings.disable_skills;
            s.safe_mode = settings.safe_mode;
            s.enabled_mcps = settings.enabled_mcps;
        }
    }

    /// Leaves Extensions for the Options it was opened from.
    fn return_to_options(&mut self) {
        self.options_return = false;
        if self.is_running() {
            self.status_banner = LOCKED_MSG.to_string();
            self.modal = None;
            return;
        }
        let Some(mut popup) = self.build_options_popup() else {
            self.modal = None;
            return;
        };
        let row = popup
            .items()
            .iter()
            .position(|i| matches!(&i.kind, ItemKind::Action(id) if id == OPEN_EXTENSIONS));
        popup.restore(Vec::new(), row.unwrap_or(0));
        self.modal = Some(Modal::Popup(PopupState {
            kind: PopupKind::Options,
            popup,
        }));
        // Extensions may have changed which MCP servers this chat can use.
        let Some(agent) = self.active_session.as_ref().map(|s| s.agent) else {
            return;
        };
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        tokio::spawn(async move {
            if let Ok(extensions) = client.get_extensions(agent).await {
                let _ = tx.send(AppAction::OptionsRefreshed { agent, extensions });
            }
        });
    }

    /// Rebuilds an open Options popup from the session state, keeping its position.
    fn refresh_options_popup(&mut self) {
        let Some(mut popup) = self.build_options_popup() else {
            return;
        };
        if let Some(Modal::Popup(st)) = &mut self.modal
            && st.kind == PopupKind::Options
        {
            let (path, sel) = st.popup.position();
            popup.restore(path, sel);
            popup.keep_search_of(&st.popup);
            st.popup = popup;
        }
    }

    fn run_options_action(&mut self, id: &str, on: bool) {
        if id == OPEN_EXTENSIONS {
            self.open_extensions_settings();
            self.options_return = true;
            return;
        }
        if id == "permissions" {
            self.status_banner = "Permission mode is set at chat creation".to_string();
            return;
        }
        // Browser access has its own endpoint. `/options` does not open while a turn runs:
        // Alt+w is the mid-turn stop.
        if id == "browser" {
            self.set_browser(on);
            self.refresh_options_popup();
            return;
        }
        if id == "browser-info" {
            if let Some(reason) = self
                .browser_status()
                .filter(|b| !b.available)
                .and_then(|b| b.unavailable_reason.clone())
            {
                self.status_banner = crate::browser::clean_line(&reason);
            }
            return;
        }
        let Some(session) = self.active_session.as_ref() else {
            return;
        };
        if id == "worktree" {
            if self.is_running() || !session.draft {
                self.status_banner = LOCKED_MSG.to_string();
            } else if let Some(s) = self.active_session.as_mut() {
                s.worktree = on;
                self.status_banner = if on {
                    "Worktree applied when the chat starts".to_string()
                } else {
                    "Worktree off for this chat".to_string()
                };
            }
            self.refresh_options_popup();
            return;
        }
        if self.is_running() {
            self.status_banner = LOCKED_MSG.to_string();
            self.refresh_options_popup();
            return;
        }
        if self.options_in_flight || self.effort_busy() {
            self.status_banner = "Updating... wait for the previous change".to_string();
            self.refresh_options_popup();
            return;
        }
        let efforts = self.current_efforts();
        let Some(req) = options_request(session, &self.session_mcps(), &efforts, id, on) else {
            return;
        };
        if session.draft {
            if let Some(s) = self.active_session.as_mut() {
                s.apply_update(&req);
            }
            self.status_banner = "Applied when the chat starts".to_string();
            self.refresh_options_popup();
            return;
        }
        let session_id = session.session_id.clone();
        self.options_in_flight = true;
        self.status_banner = "Updating session...".to_string();
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        tokio::spawn(async move {
            let res = client
                .update_session(&session_id, &req)
                .await
                .map_err(|e| e.to_string());
            let _ = tx.send(AppAction::SessionUpdated {
                session_id,
                result: res,
            });
        });
    }

    /// `/extensions`: Settings opened on its Extensions entry (global config, never locked).
    pub fn open_extensions_settings(&mut self) {
        self.open_settings_popup();
        if let Some(Modal::Popup(st)) = &mut self.modal {
            st.popup.restore(vec![settings::EXTENSIONS_INDEX], 0);
        }
    }

    fn fetch_extensions_data(&mut self) {
        self.fetch_ext_catalog(self.ext_agent);
        self.fetch_shared_extensions();
        self.ext_mcp_seq += 1;
        let seq = self.ext_mcp_seq;
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        tokio::spawn(async move {
            let result = client.get_mcp_servers().await.map_err(|e| e.to_string());
            let _ = tx.send(AppAction::McpConfigLoaded { seq, result });
        });
    }

    fn fetch_shared_extensions(&mut self) {
        self.ext_shared_seq += 1;
        let seq = self.ext_shared_seq;
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        tokio::spawn(async move {
            let result = client
                .get_shared_extensions()
                .await
                .map_err(|e| e.to_string());
            let _ = tx.send(AppAction::ExtSharedLoaded { seq, result });
        });
    }

    fn apply_shared(&mut self, resp: SharedExtensionsResponse) {
        if let Some(cfg) = self.mcp_config.as_mut() {
            extensions::mirror_enabled(cfg, &resp);
        }
        self.ext_shared = Some(resp);
        self.ext_shared_unsupported = false;
        self.ext_shared_error = None;
    }

    fn fetch_ext_catalog(&self, agent: AgentType) {
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        tokio::spawn(async move {
            let result = client
                .get_extensions_catalog(agent)
                .await
                .map_err(|e| e.to_string());
            let _ = tx.send(AppAction::ExtCatalogLoaded { agent, result });
        });
    }

    fn cycle_ext_view(&mut self, back: bool) {
        let view = if self.ext_all {
            ExtView::All
        } else {
            ExtView::Engine
        };
        self.show_ext_view(extensions::cycle_view(view, self.ext_agent, back));
    }

    fn show_ext_view(&mut self, (view, agent): (ExtView, AgentType)) {
        self.ext_agent = agent;
        self.ext_all = view == ExtView::All;
        if !self.ext_all {
            self.ext_catalog = None;
            self.fetch_ext_catalog(self.ext_agent);
        }
        self.refresh_settings_popup();
        if let Some(Modal::Popup(st)) = &mut self.modal
            && st.kind == PopupKind::Settings
        {
            st.popup.restore(vec![settings::EXTENSIONS_INDEX], 0);
            st.popup.selected = extensions::first_row(st.popup.items());
        }
    }

    fn restore_settings(&mut self) {
        self.modal = Some(Modal::Popup(PopupState {
            kind: PopupKind::Settings,
            popup: self.build_settings_popup(),
        }));
    }

    /// Back from the install catalog to the All or engine view it was opened from
    /// (`ext_all` / `ext_agent` are untouched while the catalog is open).
    fn close_browse(&mut self) {
        // A write in flight fetches the lists itself once it is answered.
        if self.ext_write.is_none() && self.settings_pending.is_none() {
            self.fetch_extensions_data();
        }
        self.restore_settings();
        if let Some(Modal::Popup(st)) = &mut self.modal {
            st.popup.restore(vec![settings::EXTENSIONS_INDEX], 0);
            st.popup.selected = extensions::first_row(st.popup.items());
        }
    }

    fn open_browse(&mut self) {
        let mut state = Box::<BrowseState>::default();
        let effect = state.begin_load(&mut self.browse_seq, 0);
        self.modal_scroll = 0;
        self.modal = Some(Modal::Browse(state));
        self.run_browse_effect(effect);
    }

    fn schedule_defaults(&self) -> ScheduleDefaults {
        if let Some(s) = &self.active_session {
            ScheduleDefaults {
                cwd: s.cwd.clone(),
                agent: s.agent,
                model: s.model.clone(),
                effort: schedules::agent_supports_effort(s.agent)
                    .then_some(s.effort)
                    .flatten(),
                // ONLY live active session IDs are valid for follow_up — never ConversationSummary.id.
                live_session_id: (!s.draft && !s.session_id.is_empty())
                    .then(|| s.session_id.clone()),
            }
        } else {
            ScheduleDefaults {
                cwd: self.launch_cwd.clone(),
                agent: self.last_agent,
                model: None,
                effort: None,
                live_session_id: None,
            }
        }
    }

    pub fn fetch_schedules(&mut self) {
        self.schedules.list_loading = true;
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        tokio::spawn(async move {
            let result = client.list_schedules().await.map_err(|e| e.to_string());
            let _ = tx.send(AppAction::Schedule(ScheduleAppAction::ListLoaded(result)));
        });
    }

    fn fetch_schedule_runs(&mut self, job_id: String) {
        self.schedules.runs_loading.insert(job_id.clone());
        self.schedules.runs_error.remove(&job_id);
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        tokio::spawn(async move {
            let result = client
                .list_schedule_runs(&job_id)
                .await
                .map_err(|e| e.to_string());
            let _ = tx.send(AppAction::Schedule(ScheduleAppAction::RunsLoaded {
                job_id,
                result,
            }));
        });
    }

    pub fn open_schedules_modal(&mut self, create_mode: bool) {
        self.schedules.invalidate_submit();
        let defaults = self.schedule_defaults();
        let modal = if create_mode {
            SchedulesModalState::new_create(&defaults)
        } else {
            SchedulesModalState::new_list(&defaults)
        };
        self.modal = Some(Modal::Schedules(Box::new(modal)));
        if !create_mode {
            self.fetch_schedules();
        }
    }

    /// Returns `false` when `/schedules` argument parsing or validation fails so the caller
    /// can restore the composer text for editing.
    fn handle_schedules_command(&mut self, raw_args: &str) -> bool {
        let defaults = self.schedule_defaults();
        let ctx = ScheduleCommandContext {
            cwd: defaults.cwd.clone(),
            agent: defaults.agent,
            model: defaults.model.clone(),
            effort: defaults.effort,
            live_session_id: defaults.live_session_id.clone(),
        };
        match schedules::parse_schedule_command(raw_args, &ctx, Utc::now()) {
            ScheduleCommand::OpenManager => {
                self.open_schedules_modal(false);
                true
            }
            ScheduleCommand::OpenCreate => {
                self.open_schedules_modal(true);
                true
            }
            ScheduleCommand::List => {
                self.status_banner = schedules::format_schedule_list_summary(&self.schedules.jobs);
                self.fetch_schedules();
                true
            }
            ScheduleCommand::Help => {
                self.status_banner = "Usage: /schedules [list|add [flags] <prompt>|pause|resume|run|delete <id-or-prefix>] (alias: /sched)".to_string();
                true
            }
            ScheduleCommand::Error(err) => {
                self.status_banner = err;
                false
            }
            ScheduleCommand::Add(req) => {
                let req_id = self.schedules.next_submit_req();
                let auto_warn = matches!(
                    req.action,
                    ScheduleAction::NewSession {
                        permission_mode: Some(ClaudePermissionMode::Auto),
                        ..
                    }
                );
                self.status_banner = if auto_warn {
                    format!(
                        "Scheduling \"{}\" (auto mode may pause for approval if unattended)...",
                        req.name
                    )
                } else {
                    format!("Scheduling \"{}\"...", req.name)
                };
                let client = self.client.clone();
                let tx = self.action_tx.clone();
                tokio::spawn(async move {
                    let result = client
                        .create_schedule(&req)
                        .await
                        .map_err(|e| e.to_string());
                    let _ = tx.send(AppAction::Schedule(ScheduleAppAction::Created {
                        req_id,
                        result,
                    }));
                });
                true
            }
            ScheduleCommand::Pause(prefix) => {
                self.dispatch_schedule_prefix_op(&prefix, schedules::Effect::Pause)
            }
            ScheduleCommand::Resume(prefix) => {
                self.dispatch_schedule_prefix_op(&prefix, schedules::Effect::Resume)
            }
            ScheduleCommand::Run(prefix) => {
                self.dispatch_schedule_prefix_op(&prefix, schedules::Effect::RunNow)
            }
            ScheduleCommand::Delete(prefix) => {
                self.dispatch_schedule_prefix_op(&prefix, schedules::Effect::Delete)
            }
        }
    }

    fn dispatch_schedule_prefix_op<F>(&mut self, prefix: &str, make_effect: F) -> bool
    where
        F: FnOnce(String) -> schedules::Effect,
    {
        if self.schedules.op_busy {
            self.status_banner = "Another schedule operation is already in progress.".to_string();
            return false;
        }
        match schedules::resolve_job_id_prefix(&self.schedules.jobs, prefix) {
            Ok(id) => {
                self.schedules.op_busy = true;
                self.run_schedules_effect(make_effect(id));
                true
            }
            Err(err) => {
                self.status_banner = err;
                false
            }
        }
    }

    fn handle_schedules_key(&mut self, mut state: Box<SchedulesModalState>, key: KeyEvent) {
        let defaults = self.schedule_defaults();
        let effect = state.handle_key(key, &mut self.schedules, &defaults);
        if effect == schedules::Effect::Close {
            self.modal = None;
            return;
        }
        self.modal = Some(Modal::Schedules(state));
        self.run_schedules_effect(effect);
        self.poll_schedule_repos();
    }

    fn poll_schedule_repos(&mut self) {
        let Some(Modal::Schedules(m)) = self.modal.as_mut() else {
            return;
        };
        let Some((generation, cwd)) = m.poll_repo_lookup(&mut self.schedules) else {
            return;
        };
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        tokio::spawn(async move {
            let result = client
                .schedule_github_repos(&cwd)
                .await
                .map_err(|e| e.to_string());
            let _ = tx.send(AppAction::Schedule(ScheduleAppAction::ReposLoaded {
                generation,
                result,
            }));
        });
    }

    fn fetch_schedule_held_issues(&self, job_id: String) {
        // Only issue workers hold issues.
        if !self
            .schedules
            .job_by_id(&job_id)
            .is_some_and(schedules::ScheduleJob::has_issue_worker)
        {
            return;
        }
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        tokio::spawn(async move {
            let result = client
                .list_schedule_held_issues(&job_id)
                .await
                .map_err(|e| e.to_string());
            let _ = tx.send(AppAction::Schedule(ScheduleAppAction::HeldLoaded {
                job_id,
                result,
            }));
        });
    }

    fn run_schedules_effect(&mut self, effect: schedules::Effect) {
        use schedules::Effect;
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        match effect {
            Effect::None => {}
            Effect::Close => self.modal = None,
            Effect::RefreshList => self.fetch_schedules(),
            Effect::FetchRuns(job_id) => {
                self.fetch_schedule_held_issues(job_id.clone());
                self.fetch_schedule_runs(job_id);
            }
            Effect::SubmitCreate { req_id, req } => {
                tokio::spawn(async move {
                    let result = client
                        .create_schedule(&req)
                        .await
                        .map_err(|e| e.to_string());
                    let _ = tx.send(AppAction::Schedule(ScheduleAppAction::Created {
                        req_id,
                        result,
                    }));
                });
            }
            Effect::SubmitUpdate {
                req_id,
                job_id,
                req,
            } => {
                tokio::spawn(async move {
                    let result = client
                        .update_schedule(&job_id, &req)
                        .await
                        .map_err(|e| e.to_string());
                    let _ = tx.send(AppAction::Schedule(ScheduleAppAction::Updated {
                        req_id,
                        job_id,
                        result,
                    }));
                });
            }
            Effect::Pause(id) => {
                tokio::spawn(async move {
                    let result = client.pause_schedule(&id).await.map_err(|e| e.to_string());
                    let _ = tx.send(AppAction::Schedule(ScheduleAppAction::Toggled(result)));
                });
            }
            Effect::Resume(id) => {
                tokio::spawn(async move {
                    let result = client.resume_schedule(&id).await.map_err(|e| e.to_string());
                    let _ = tx.send(AppAction::Schedule(ScheduleAppAction::Toggled(result)));
                });
            }
            Effect::RunNow(id) => {
                tokio::spawn(async move {
                    let result = client.run_schedule(&id).await.map_err(|e| e.to_string());
                    let _ = tx.send(AppAction::Schedule(ScheduleAppAction::RanNow(result)));
                });
            }
            Effect::DecideApproval {
                job_id,
                key,
                approve,
            } => {
                tokio::spawn(async move {
                    let result = client
                        .decide_external_approval(&job_id, &key, approve)
                        .await
                        .map(Box::new);
                    let _ = tx.send(AppAction::Schedule(ScheduleAppAction::ApprovalDecided {
                        job_id,
                        result,
                    }));
                });
            }
            Effect::Delete(id) => {
                tokio::spawn(async move {
                    let result = client.delete_schedule(&id).await.map_err(|e| e.to_string());
                    let _ = tx.send(AppAction::Schedule(ScheduleAppAction::Deleted {
                        id,
                        result,
                    }));
                });
            }
            Effect::OpenSession { session_id, job_id } => {
                let job = self.schedules.job_by_id(&job_id).cloned();
                self.open_schedule_run_session(session_id, job.as_ref());
            }
        }
    }

    pub fn open_schedule_run_session(&mut self, session_id: String, job: Option<&ScheduleJob>) {
        if self
            .active_session
            .as_ref()
            .is_some_and(|s| !s.draft && s.session_id == session_id)
        {
            self.modal = None;
            self.mark_notifications_read(MarkNotificationsReadRequest {
                session_id: Some(session_id),
                ..Default::default()
            });
            return;
        }
        let job_meta = job.and_then(|j| match &j.action {
            ScheduleAction::NewSession {
                cwd,
                agent,
                model,
                effort,
                ..
            } => Some((cwd.clone(), agent.known(), model.clone(), *effort)),
            _ => None,
        });
        let notif_match = self
            .unread_notifications
            .iter()
            .find(|n| n.session_id == session_id);
        let conv_match = self.conversations.iter().find(|c| {
            c.id == session_id
                || notif_match
                    .and_then(|n| n.conversation_id.as_deref())
                    .is_some_and(|cid| cid == c.id)
        });
        let mut guessed = false;
        let (agent, cwd, title, model, effort) = if let Some(n) = notif_match {
            let title = job
                .map(|j| j.name.clone())
                .unwrap_or_else(|| n.project_name.clone());
            // Keep model/effort from the new_session job even when a notification matches!
            let (model, effort) = match &job_meta {
                Some((_, _, m, e)) => (m.clone(), *e),
                None => (None, None),
            };
            let resolved_agent = n
                .agent
                .known()
                .or_else(|| conv_match.map(|c| c.agent))
                .or_else(|| job_meta.as_ref().and_then(|(_, a, _, _)| *a))
                .unwrap_or_else(|| {
                    guessed = true;
                    self.last_agent
                });
            let resolved_cwd = if !n.cwd.is_empty() {
                n.cwd.clone()
            } else if let Some(c) = conv_match {
                c.cwd.clone()
            } else if let Some((cwd, _, _, _)) = &job_meta {
                cwd.clone()
            } else {
                guessed = true;
                self.launch_cwd.clone()
            };
            (resolved_agent, resolved_cwd, title, model, effort)
        } else if let Some(c) = conv_match {
            let title = job
                .map(|j| j.name.clone())
                .unwrap_or_else(|| c.title.clone());
            let (model, effort) = match &job_meta {
                Some((_, _, m, e)) => (m.clone(), *e),
                None => (None, None),
            };
            (c.agent, c.cwd.clone(), title, model, effort)
        } else if let Some((cwd, agent_opt, model, effort)) = job_meta {
            let title = job
                .map(|j| j.name.clone())
                .unwrap_or_else(|| "Scheduled session".to_string());
            let resolved_agent = agent_opt.unwrap_or_else(|| {
                guessed = true;
                self.last_agent
            });
            (resolved_agent, cwd, title, model, effort)
        } else {
            guessed = true;
            let cwd = self
                .active_session
                .as_ref()
                .map(|s| s.cwd.clone())
                .unwrap_or_else(|| self.launch_cwd.clone());
            let title = job
                .map(|j| j.name.clone())
                .unwrap_or_else(|| "Scheduled session".to_string());
            (self.last_agent, cwd, title, None, None)
        };

        self.mark_notifications_read(MarkNotificationsReadRequest {
            session_id: Some(session_id.clone()),
            ..Default::default()
        });
        let project_cwd = self.project_cwd_for(&cwd);
        let mut s = ActiveSession::new_draft(agent, cwd, None);
        s.set_project_cwd(project_cwd);
        s.draft = false;
        s.session_id = session_id.clone();
        s.title = title.clone();
        s.model = model;
        s.effort = effort;
        s.status = SessionStatus::Idle;
        self.open_req_id = self.open_req_id.wrapping_add(1);
        self.lost_reopen = None;
        self.reopen_base_len = None;
        self.active_session = Some(s);
        self.reset_handoff_state();
        self.reset_rewind_state();
        self.reset_activity_state();
        self.messages.clear();
        self.reset_item_state();
        self.start_new_assistant = true;
        self.auto_scroll = true;
        self.chat_scroll = 0;
        self.sync_approvals();
        self.fetch_checkpoints();
        self.connect_stream(session_id, 0);
        self.composer_mode = ComposerMode::Insert;
        self.modal = None;
        self.status_banner = if guessed {
            format!(
                "Opened scheduled session (origin metadata unavailable; defaulted to {}): {title}",
                agent.label()
            )
        } else {
            format!("Opened scheduled session: {title}")
        };
    }

    fn handle_browse_key(&mut self, mut state: Box<BrowseState>, key: KeyEvent) {
        let effect = state.handle_key(key, &mut self.browse_seq, &mut self.modal_scroll);
        self.modal = Some(Modal::Browse(state));
        self.run_browse_effect(effect);
    }

    fn run_browse_effect(&mut self, effect: browse::Effect) {
        use browse::Effect;
        let Some(Modal::Browse(state)) = &self.modal else {
            return;
        };
        let (kind, query) = (state.kind, state.query.clone());
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        match effect {
            Effect::None => {}
            Effect::Close => self.close_browse(),
            Effect::Load { seq, offset } => {
                tokio::spawn(async move {
                    let result = client
                        .browse_extensions(kind, &query, offset, browse::PAGE)
                        .await;
                    let _ = tx.send(AppAction::BrowseLoaded { seq, result });
                });
            }
            Effect::Preview { seq, id } => {
                tokio::spawn(async move {
                    let result = client.preview_extension(kind, &id).await;
                    let _ = tx.send(AppAction::BrowsePreviewed { seq, result });
                });
            }
            Effect::Install {
                id,
                name,
                preview_id,
                values,
            } => self.install_browsed(kind, id, name, preview_id, values),
            Effect::Open(url) => {
                let notice = match (self.url_opener)(&url) {
                    Ok(()) => format!("Opening {url}"),
                    Err(err) => format!("Could not open a browser ({err}): {url}"),
                };
                self.status_banner = notice.clone();
                if let Some(Modal::Browse(state)) = &mut self.modal {
                    state.notice = Some(notice);
                }
            }
            Effect::Message(text) => {
                self.status_banner = text.to_string();
                if let Some(Modal::Browse(state)) = &mut self.modal {
                    state.notice = Some(text.to_string());
                }
            }
        }
    }

    /// Sends `confirm: true` for a preview the user accepted.
    fn install_browsed(
        &mut self,
        kind: BrowseKind,
        id: String,
        name: String,
        preview_id: String,
        values: Option<std::collections::BTreeMap<String, String>>,
    ) {
        // An MCP config write in flight could drop the server this install adds.
        if self.browse_install.is_some()
            || self.ext_write.is_some()
            || self.settings_pending.is_some()
        {
            self.status_banner = "Wait for the previous change".to_string();
            return;
        }
        self.browse_seq += 1;
        let seq = self.browse_seq;
        self.browse_install = Some(seq);
        if let Some(Modal::Browse(state)) = &mut self.modal {
            state.start_install(seq, name.clone());
        }
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        tokio::spawn(async move {
            let req = BrowseInstallRequest {
                preview_id,
                values,
                confirm: true,
            };
            let result = client.install_extension(kind, &req).await;
            let _ = tx.send(AppAction::BrowseInstalled {
                seq,
                kind,
                id,
                name,
                result,
            });
        });
    }

    fn finish_browse_install(
        &mut self,
        seq: u64,
        kind: BrowseKind,
        id: &str,
        name: &str,
        result: Result<SharedExtensionsResponse, BrowseError>,
    ) {
        if self.browse_install != Some(seq) {
            return;
        }
        self.browse_install = None;
        let name = browse::clean(name);
        let error = match result {
            Ok(resp) => {
                self.apply_shared(resp);
                // The install changed the MCP config: a later save must start from the new one.
                if kind == BrowseKind::Mcp {
                    self.mcp_config = None;
                }
                self.fetch_extensions_data();
                self.status_banner = format!("Installed {name}. Available in new chats.");
                None
            }
            Err(err) => {
                self.status_banner = format!("Install failed: {}", browse::clean(&err.message));
                Some(err)
            }
        };
        if let Some(Modal::Browse(state)) = &mut self.modal {
            state.finish_install(seq, kind, id, error.as_ref());
        }
    }

    fn toggle_extension_item(&mut self, id: &str, on: bool) {
        let shared = extensions::parse_shared_toggle_id(id);
        let engine = extensions::parse_toggle_id(id);
        if shared.is_none() && engine.is_none() {
            return;
        }
        if self.ext_write.is_some()
            || self.settings_pending.is_some()
            || self.browse_install.is_some()
        {
            self.status_banner = "Wait for the previous change".to_string();
            self.refresh_settings_popup();
            return;
        }
        // Fetches sent before this write are stale.
        self.ext_shared_seq += 1;
        self.ext_mcp_seq += 1;
        let seq = self.ext_shared_seq;
        self.ext_write = Some(seq);
        self.status_banner = "Updating extension...".to_string();
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        if let Some((kind, ext_id)) = shared {
            let req = ToggleSharedExtensionRequest {
                kind: kind.to_string(),
                id: ext_id.to_string(),
                enabled: on,
            };
            tokio::spawn(async move {
                let result = client
                    .toggle_shared_extension(&req)
                    .await
                    .map(Some)
                    .map_err(|e| e.to_string());
                let _ = tx.send(AppAction::ExtWritten { seq, result });
            });
        } else if let Some((kind, ext_id)) = engine {
            let req = ToggleExtensionRequest {
                agent: self.ext_agent,
                kind: kind.to_string(),
                id: ext_id.to_string(),
                enabled: on,
            };
            tokio::spawn(async move {
                let result = client
                    .toggle_extension(&req)
                    .await
                    .map(|_| None)
                    .map_err(|e| e.to_string());
                let _ = tx.send(AppAction::ExtWritten { seq, result });
            });
        }
    }

    fn submit_skill(&mut self, req: CreateSharedSkillRequest) -> Option<u64> {
        let id = self.begin_settings_mutation("Creating skill...")?;
        self.ext_shared_seq += 1;
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        tokio::spawn(async move {
            let result = client
                .create_shared_skill(&req)
                .await
                .map(SettingsMutation::Skill)
                .map_err(|e| e.to_string());
            let _ = tx.send(AppAction::SettingsMutated { id, result });
        });
        Some(id)
    }

    fn handle_extensions_key(&mut self, action: extensions::ListKey) {
        use extensions::ListKey;
        match action {
            ListKey::View { back } => self.cycle_ext_view(back),
            ListKey::Run(id) => self.run_settings_action(&id),
            ListKey::Toggle(id, on) => self.toggle_extension_item(&id, on),
            ListKey::Open(row) => {
                if let Some(Modal::Popup(st)) = &mut self.modal {
                    st.popup.restore(vec![settings::EXTENSIONS_INDEX, row], 0);
                }
            }
            ListKey::Message(text) => self.status_banner = text.to_string(),
        }
    }

    /// Writes the managed MCP config (add / edit / remove); the response replaces the cache.
    fn submit_mcp_config(&mut self, next: ManagedMcpConfig) -> Option<u64> {
        // The PUT carries every `enabled` flag, so it must not race with a toggle.
        if self.ext_write.is_some() || self.browse_install.is_some() {
            self.status_banner = "Wait for the previous change".to_string();
            return None;
        }
        let id = self.begin_settings_mutation("Updating MCP servers...")?;
        self.ext_mcp_seq += 1;
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        tokio::spawn(async move {
            let result = client
                .put_mcp_servers(&next)
                .await
                .map(SettingsMutation::Mcp)
                .map_err(|e| e.to_string());
            let _ = tx.send(AppAction::SettingsMutated { id, result });
        });
        Some(id)
    }

    fn popup_kind_open(&self, kind: PopupKind) -> bool {
        matches!(&self.modal, Some(Modal::Popup(st)) if st.kind == kind)
    }

    pub fn open_quota_popup(&mut self) {
        self.modal = Some(Modal::Popup(PopupState {
            kind: PopupKind::Quota,
            popup: settings::quota_popup(self.quota.as_ref()),
        }));
        self.fetch_quota(false);
    }

    fn refresh_quota_popup(&mut self) {
        let popup = settings::quota_popup(self.quota.as_ref());
        self.replace_popup(PopupKind::Quota, popup);
    }

    /// Swaps the content of an open popup of `kind`, keeping its position.
    fn replace_popup(&mut self, kind: PopupKind, mut popup: Popup) {
        if let Some(Modal::Popup(st)) = &mut self.modal
            && st.kind == kind
        {
            let (path, sel) = st.popup.position();
            popup.restore(path, sel);
            popup.keep_search_of(&st.popup);
            st.popup = popup;
        }
    }

    fn build_settings_popup(&self) -> Popup {
        settings::settings_popup(&SettingsData {
            system: self.system.as_ref(),
            online: self.daemon_online,
            url: self.client.base_url(),
            projects_root: self.projects_root.as_deref(),
            unread: self.unread_notifications.len(),
            keys: self.provider_keys.as_deref(),
            handoff: self.handoff_config.as_ref(),
            remote: self.remote_access.as_ref(),
            conn: &self.connection,
            vim_mode: self.vim_mode,
            ext: extensions::ExtensionsData {
                all: self.ext_all,
                shared: self.ext_shared.as_ref(),
                shared_unsupported: self.ext_shared_unsupported,
                shared_error: self.ext_shared_error.as_deref(),
                agent: self.ext_agent,
                catalog: self.ext_catalog.as_ref(),
                config: self.mcp_config.as_ref(),
            },
        })
    }

    pub fn open_settings_popup(&mut self) {
        self.options_return = false;
        self.ext_all = true;
        if let Some(s) = &self.active_session {
            self.ext_agent = s.agent;
        }
        self.modal = Some(Modal::Popup(PopupState {
            kind: PopupKind::Settings,
            popup: self.build_settings_popup(),
        }));
        self.fetch_system();
        self.fetch_health();
        self.fetch_provider_keys();
        self.fetch_handoff_config();
        self.fetch_extensions_data();
        self.fetch_remote_access_if_idle();
    }

    fn fetch_remote_access(&mut self) {
        self.fetch_remote_access_inner(false);
    }

    fn fetch_remote_access_inner(&mut self, preserve_error: bool) {
        self.remote_gen += 1;
        let gen_id = self.remote_gen;
        self.remote_poll_fetch_gen = preserve_error.then_some(gen_id);
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        tokio::spawn(async move {
            let result = client.get_remote_access().await.map_err(|e| e.to_string());
            let _ = tx.send(AppAction::RemoteLoaded {
                gen_id,
                recovery: false,
                result,
            });
        });
    }

    fn set_remote_phase(&mut self, phase: crate::remote::Phase) {
        if !phase.is_idle() {
            // Invalidate any earlier in-flight GET so it cannot overwrite mutation state/errors.
            self.remote_gen = self.remote_gen.wrapping_add(1);
            self.remote_poll_fetch_gen = None;
        }
        if let Some(Modal::Remote(m)) = &mut self.modal {
            m.phase = phase.clone();
        }
        self.remote_phase = phase;
        self.sync_remote_polling();
    }

    fn sync_remote_polling(&mut self) {
        let modal_open = matches!(self.modal, Some(Modal::Remote(_)));
        let want = self.remote_phase.is_idle()
            && crate::remote::should_poll(modal_open, self.remote_access.as_ref());
        if !want {
            if self.remote_polling {
                self.remote_poll_gen = self.remote_poll_gen.wrapping_add(1);
                self.remote_polling = false;
            }
            return;
        }
        if self.remote_polling {
            return;
        }
        self.remote_polling = true;
        self.remote_poll_gen = self.remote_poll_gen.wrapping_add(1);
        let poll_gen = self.remote_poll_gen;
        let tx = self.action_tx.clone();
        tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_secs(2)).await;
            let _ = tx.send(AppAction::RemotePollTick(poll_gen));
        });
    }

    fn open_remote_modal(&mut self, back: (Vec<usize>, usize)) {
        let mut m = crate::remote::RemoteModal::new(back);
        m.status = self.remote_access.clone();
        m.phase = self.remote_phase.clone();
        self.modal = Some(Modal::Remote(Box::new(m)));
        self.fetch_remote_access_if_idle();
        self.sync_remote_polling();
    }

    /// Plain refreshes are skipped while a toggle is in flight: the recovery watcher owns it.
    fn fetch_remote_access_if_idle(&mut self) {
        if self.remote_phase.is_idle() {
            self.fetch_remote_access();
        }
    }

    fn send_remote_transport(&mut self, transport: &str) {
        use crate::remote::Phase;
        self.set_remote_phase(Phase::Sending);
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        let target = transport.to_string();
        tokio::spawn(async move {
            let result = client.set_remote_transport(&target).await;
            let _ = tx.send(AppAction::RemoteTransportSaved {
                transport: target,
                result,
            });
        });
    }

    fn send_tunnel_action(&mut self, action: &str) {
        use crate::remote::Phase;
        self.set_remote_phase(Phase::Sending);
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        let act = action.to_string();
        tokio::spawn(async move {
            let result = client.post_tunnel_action(&act).await;
            let _ = tx.send(AppAction::RemoteTunnelAction {
                action: act,
                result,
            });
        });
    }

    fn handle_remote_key(&mut self, mut m: Box<crate::remote::RemoteModal>, key: KeyEvent) {
        use crate::remote::{
            Phase, TransportDecision, next_transport, select_transport_decision,
            supports_transports, toggle_state_for,
        };
        let idle = self.remote_phase.is_idle();
        if m.edit.is_some() {
            return self.handle_remote_edit_key(m, key);
        }
        match key.code {
            KeyCode::Esc | KeyCode::Char('q') => {
                self.show_settings_at(m.back);
                self.sync_remote_polling();
                return;
            }
            KeyCode::Char('r' | 'R') if idle => {
                m.error = None;
                m.notice = None;
                self.modal = Some(Modal::Remote(m));
                self.fetch_remote_access();
                return;
            }
            KeyCode::Left | KeyCode::BackTab | KeyCode::Right | KeyCode::Tab if idle => {
                if let Some(s) = m.status.clone()
                    && supports_transports(&s)
                {
                    let forward = matches!(key.code, KeyCode::Right | KeyCode::Tab);
                    let cur = m.selected_transport().to_string();
                    let next = next_transport(&s, &cur, forward);
                    if next != cur {
                        m.error = None;
                        m.notice = None;
                        match select_transport_decision(&s, next) {
                            TransportDecision::Send(target) => {
                                m.pending_cloudflare_activation = false;
                                m.selected_transport = Some(target.to_string());
                                if s.transport.as_deref() == Some(target) {
                                    m.selected_transport = None;
                                } else {
                                    self.modal = Some(Modal::Remote(m));
                                    self.send_remote_transport(target);
                                    return;
                                }
                            }
                            TransportDecision::LocalCustomPrompt => {
                                m.pending_cloudflare_activation = false;
                                m.selected_transport = Some("custom".to_string());
                                m.edit =
                                    Some(InputModal::new(InputKind::RemoteUrl, "", m.back.clone()));
                            }
                            TransportDecision::LocalCloudflarePending { arm_activation } => {
                                m.selected_transport = Some("cloudflare".to_string());
                                m.pending_cloudflare_activation = arm_activation;
                            }
                            TransportDecision::Ignore => {}
                        }
                        self.modal = Some(Modal::Remote(m));
                        self.sync_remote_polling();
                        return;
                    }
                }
            }
            KeyCode::Char('d' | 'D') if idle => {
                if let Some(s) = &m.status
                    && supports_transports(s)
                    && m.selected_transport() == "cloudflare"
                    && s.tunnel
                        .as_ref()
                        .is_some_and(|t| t.state == "not_installed")
                {
                    m.error = None;
                    m.notice = None;
                    m.pending_cloudflare_activation = true;
                    self.modal = Some(Modal::Remote(m));
                    self.send_tunnel_action("install");
                    return;
                }
            }
            KeyCode::Char('c' | 'C') if idle => {
                if let Some(s) = &m.status
                    && supports_transports(s)
                    && m.selected_transport() == "cloudflare"
                    && s.tunnel.as_ref().is_some_and(|t| t.state == "downloading")
                {
                    m.error = None;
                    m.notice = None;
                    m.pending_cloudflare_activation = false;
                    self.modal = Some(Modal::Remote(m));
                    self.send_tunnel_action("cancel");
                    return;
                }
            }
            KeyCode::Char('t' | 'T') if idle => {
                if let Some(s) = &m.status
                    && supports_transports(s)
                    && m.selected_transport() == "cloudflare"
                    && s.enabled
                    && s.transport.as_deref() == Some("cloudflare")
                    && s.tunnel
                        .as_ref()
                        .is_some_and(|t| matches!(t.state.as_str(), "failed" | "stopped"))
                {
                    m.error = None;
                    m.notice = None;
                    self.modal = Some(Modal::Remote(m));
                    self.send_tunnel_action("retry");
                    return;
                }
            }
            KeyCode::Char('p' | 'P') if idle => {
                if m.status.as_ref().is_some_and(supports_transports)
                    && let Some(uri) = m.copyable_pairing_uri().map(str::to_string)
                {
                    match (self.clipboard_writer)(&uri) {
                        Ok(()) => {
                            m.error = None;
                            m.notice = Some("Pairing link copied.".to_string());
                        }
                        Err(e) => {
                            m.notice = None;
                            m.error = Some(format!("Copy failed: {e}"));
                        }
                    }
                }
            }
            KeyCode::Char('a' | 'A') if idle => {
                if m.status.as_ref().is_some_and(supports_transports)
                    && let Some(url) = m.copyable_apk_url().map(str::to_string)
                {
                    match (self.clipboard_writer)(&url) {
                        Ok(()) => {
                            m.error = None;
                            m.notice = Some("APK link copied.".to_string());
                        }
                        Err(e) => {
                            m.notice = None;
                            m.error = Some(format!("Copy failed: {e}"));
                        }
                    }
                }
            }
            KeyCode::Char('e' | 'E') if idle => {
                if m.can_edit_address() {
                    let existing = m
                        .status
                        .as_ref()
                        .and_then(|s| s.address.as_ref())
                        .and_then(|a| a.as_deref())
                        .unwrap_or("");
                    m.edit = Some(InputModal::new(
                        InputKind::RemoteUrl,
                        existing,
                        m.back.clone(),
                    ));
                    m.error = None;
                    m.notice = None;
                }
            }
            KeyCode::Enter if idle => {
                if let Some(s) = &m.status
                    && toggle_state_for(s, m.selected_transport()).can_toggle()
                {
                    let enable = !s.enabled;
                    m.error = None;
                    m.notice = None;
                    self.modal = Some(Modal::Remote(m));
                    self.set_remote_phase(Phase::Sending);
                    let client = self.client.clone();
                    let tx = self.action_tx.clone();
                    tokio::spawn(async move {
                        let res = client.set_remote_access(enable).await.map(|()| enable);
                        let _ = tx.send(AppAction::RemoteToggled(res));
                    });
                    return;
                }
            }
            _ => {}
        }
        self.modal = Some(Modal::Remote(m));
    }

    fn handle_remote_edit_key(&mut self, mut m: Box<crate::remote::RemoteModal>, key: KeyEvent) {
        let idle = self.remote_phase.is_idle();
        let Some(edit) = &mut m.edit else { return };
        // While a request is in flight only Esc works, so no typed text gets lost.
        let outcome = if idle || key.code == KeyCode::Esc {
            edit.handle_key(key)
        } else {
            InputOutcome::None
        };
        match outcome {
            InputOutcome::None => {}
            InputOutcome::Cancel => {
                m.edit = None;
                m.error = None;
            }
            InputOutcome::Submit => {
                let value = edit.buf.trim().to_string();
                let stored = m.status.as_ref().and_then(|s| s.address.clone()).flatten();
                if value == stored.unwrap_or_default() {
                    m.edit = None;
                } else {
                    m.error = None;
                    self.modal = Some(Modal::Remote(m));
                    self.set_remote_phase(crate::remote::Phase::Sending);
                    let client = self.client.clone();
                    let tx = self.action_tx.clone();
                    tokio::spawn(async move {
                        let address = (!value.is_empty()).then_some(value);
                        let res = client.set_remote_address(address).await;
                        let _ = tx.send(AppAction::RemoteAddressSaved(res));
                    });
                    return;
                }
            }
        }
        self.modal = Some(Modal::Remote(m));
    }

    fn finish_remote_address(&mut self, res: Result<SetRemoteAddressResponse, String>) {
        use crate::remote::Phase;
        if res.is_ok()
            && let Some(Modal::Remote(m)) = &mut self.modal
        {
            m.edit = None;
            m.selected_transport = None;
        }
        match res {
            Ok(r) if r.restarting => self.finish_remote_toggle(Ok(r.enabled)),
            Ok(_) => {
                self.set_remote_phase(Phase::Idle);
                self.fetch_remote_access();
            }
            Err(e) => self.finish_remote_toggle(Err(e)),
        }
    }

    fn finish_remote_transport(
        &mut self,
        _transport: String,
        res: Result<SetRemoteAddressResponse, String>,
    ) {
        use crate::remote::Phase;
        match res {
            Ok(r) if r.restarting => {
                if let Some(Modal::Remote(m)) = &mut self.modal {
                    m.selected_transport = None;
                    m.pending_cloudflare_activation = false;
                }
                self.finish_remote_toggle(Ok(r.enabled));
            }
            Ok(_) => {
                if let Some(Modal::Remote(m)) = &mut self.modal {
                    m.selected_transport = None;
                    m.pending_cloudflare_activation = false;
                }
                self.set_remote_phase(Phase::Idle);
                self.fetch_remote_access();
            }
            Err(e) => {
                self.set_remote_phase(Phase::Idle);
                if let Some(Modal::Remote(m)) = &mut self.modal {
                    m.selected_transport = None;
                    m.pending_cloudflare_activation = false;
                    m.error = Some(e);
                }
                self.sync_remote_polling();
            }
        }
    }

    fn finish_tunnel_action(
        &mut self,
        action: String,
        res: Result<crate::protocol::TunnelStatus, String>,
    ) {
        use crate::remote::{DownloadTransition, Phase, download_transition, effective_transport};
        self.set_remote_phase(Phase::Idle);
        let mut activate = false;
        match res {
            Ok(tunnel) => {
                let prev_state = self
                    .remote_access
                    .as_ref()
                    .and_then(|r| r.tunnel.as_ref())
                    .map(|t| t.state.clone());
                if let Some(s) = &mut self.remote_access {
                    s.tunnel = Some(tunnel.clone());
                }
                if let Some(Modal::Remote(m)) = &mut self.modal {
                    if let Some(s) = &mut m.status {
                        s.tunnel = Some(tunnel);
                        if action == "cancel" {
                            m.pending_cloudflare_activation = false;
                        } else {
                            let selected =
                                effective_transport(s, m.selected_transport.as_deref()).to_string();
                            match download_transition(
                                prev_state.as_deref(),
                                s,
                                &selected,
                                m.pending_cloudflare_activation,
                            ) {
                                DownloadTransition::ActivateCloudflare => {
                                    m.pending_cloudflare_activation = false;
                                    activate = true;
                                }
                                DownloadTransition::Disarm => {
                                    m.pending_cloudflare_activation = false;
                                }
                                DownloadTransition::None => {}
                            }
                        }
                    }
                    m.error = None;
                }
            }
            Err(err) => {
                if let Some(Modal::Remote(m)) = &mut self.modal {
                    if action == "install" {
                        m.pending_cloudflare_activation = false;
                    }
                    m.error = Some(err);
                }
            }
        }
        if activate {
            self.send_remote_transport("cloudflare");
        } else {
            self.sync_remote_polling();
        }
    }

    fn handle_remote_poll_tick(&mut self, poll_gen: u64) {
        if poll_gen != self.remote_poll_gen {
            return;
        }
        self.remote_polling = false;
        let modal_open = matches!(self.modal, Some(Modal::Remote(_)));
        if self.remote_phase.is_idle()
            && crate::remote::should_poll(modal_open, self.remote_access.as_ref())
        {
            self.fetch_remote_access_inner(true);
        }
    }

    /// The remote address editor, when it is open and accepting input.
    fn remote_editor(&mut self) -> Option<&mut InputModal> {
        match &mut self.modal {
            Some(Modal::Remote(m)) if self.remote_phase.is_idle() => m.edit.as_mut(),
            _ => None,
        }
    }

    fn finish_remote_toggle(&mut self, res: Result<bool, String>) {
        use crate::remote::Phase;
        match res {
            Ok(enabled) => {
                self.set_remote_phase(Phase::Restarting(enabled));
                self.spawn_remote_recovery(enabled);
            }
            Err(e) => {
                self.set_remote_phase(Phase::Idle);
                if let Some(Modal::Remote(m)) = &mut self.modal {
                    m.error = Some(e);
                }
            }
        }
    }

    fn finish_remote_load(
        &mut self,
        gen_id: u64,
        recovery: bool,
        result: Result<RemoteAccessStatus, String>,
    ) {
        let accepted = if recovery {
            gen_id == self.remote_recovery
        } else {
            gen_id == self.remote_gen && self.remote_phase.is_idle()
        };
        if !accepted {
            return;
        }
        let preserve_error = !recovery && self.remote_poll_fetch_gen == Some(gen_id);
        if preserve_error {
            self.remote_poll_fetch_gen = None;
        }
        if recovery {
            self.set_remote_phase(crate::remote::Phase::Idle);
            // Plain fetches issued while restarting may still be in flight: make them stale.
            self.remote_gen += 1;
            self.remote_poll_fetch_gen = None;
        }
        match result {
            Ok(s) => {
                use crate::remote::{DownloadTransition, download_transition, effective_transport};
                let prev_state = self
                    .remote_access
                    .as_ref()
                    .and_then(|r| r.tunnel.as_ref())
                    .map(|t| t.state.clone());
                self.remote_access = Some(s.clone());
                let mut activate = false;
                if let Some(Modal::Remote(m)) = &mut self.modal {
                    let selected =
                        effective_transport(&s, m.selected_transport.as_deref()).to_string();
                    match download_transition(
                        prev_state.as_deref(),
                        &s,
                        &selected,
                        m.pending_cloudflare_activation,
                    ) {
                        DownloadTransition::ActivateCloudflare => {
                            m.pending_cloudflare_activation = false;
                            activate = true;
                        }
                        DownloadTransition::Disarm => {
                            m.pending_cloudflare_activation = false;
                        }
                        DownloadTransition::None => {}
                    }
                    let keep_custom = m.selected_transport.as_deref() == Some("custom")
                        && !matches!(s.address, Some(Some(_)))
                        && s.transport.as_deref() != Some("custom");
                    let keep_cf = m.selected_transport.as_deref() == Some("cloudflare")
                        && s.transport.as_deref() != Some("cloudflare")
                        && (activate
                            || s.tunnel.as_ref().is_some_and(|t| {
                                matches!(t.state.as_str(), "not_installed" | "downloading")
                            }));
                    if !keep_custom && !keep_cf {
                        m.selected_transport = None;
                    }
                    m.status = Some(s);
                    // Keep save errors next to the text being corrected, and keep errors across
                    // background poll ticks.
                    if m.edit.is_none() && !preserve_error {
                        m.error = None;
                    }
                }
                self.refresh_settings_popup();
                if activate {
                    self.send_remote_transport("cloudflare");
                    return;
                }
            }
            Err(err) => {
                if let Some(Modal::Remote(m)) = &mut self.modal {
                    m.error = Some(err);
                }
            }
        }
        self.sync_remote_polling();
    }

    /// After the daemon accepted a toggle it restarts within seconds: wait for it, re-run the
    /// local auto-start when it stays down (OFF), then publish the fresh status.
    fn spawn_remote_recovery(&mut self, enabled: bool) {
        self.remote_recovery += 1;
        let gen_id = self.remote_recovery;
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        let autostart = self.autostart.clone();
        tokio::spawn(async move {
            use std::time::Duration;
            let send = |result| {
                let _ = tx.send(AppAction::RemoteLoaded {
                    gen_id,
                    recovery: true,
                    result,
                });
            };
            let step = Duration::from_secs(1);
            // The old daemon keeps answering until the restart fires: wait (up to ~10s) for it to go
            // away, or its status would be taken for the new daemon's.
            for _ in 0..25 {
                tokio::time::sleep(Duration::from_millis(400)).await;
                if client.health().await.is_err() {
                    break;
                }
            }
            if !enabled {
                // Bring a local daemon back.
                if let Some(a) = autostart {
                    let started = tokio::task::spawn_blocking(move || {
                        crate::daemon_launcher::ensure_local_daemon(
                            a.url_given,
                            a.no_autostart,
                            a.config_explicit,
                            a.config_path().as_deref(),
                        )
                    })
                    .await;
                    match started {
                        Ok(Ok(_)) => {}
                        Ok(Err(e)) => {
                            return send(Err(format!("Local daemon restart failed: {e:#}")));
                        }
                        Err(e) => return send(Err(format!("Local daemon restart failed: {e}"))),
                    }
                }
            }
            let mut last = "Daemon did not come back, press r to retry".to_string();
            for _ in 0..15 {
                match client.get_remote_access().await {
                    Ok(s) if s.enabled == enabled => return send(Ok(s)),
                    Ok(_) => {}
                    Err(e) => last = e.to_string(),
                }
                tokio::time::sleep(step).await;
            }
            send(Err(last));
        });
    }

    fn fetch_handoff_config(&self) {
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        tokio::spawn(async move {
            let res = client.get_handoff_config().await.map_err(|e| e.to_string());
            let _ = tx.send(AppAction::HandoffConfigLoaded(res));
        });
    }

    fn submit_handoff_config(&mut self, req: UpdateHandoffConfigRequest) -> Option<u64> {
        let id = self.begin_settings_mutation("Updating handoff settings...")?;
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        tokio::spawn(async move {
            let result = client
                .update_handoff_config(&req)
                .await
                .map(SettingsMutation::Handoff)
                .map_err(|e| e.to_string());
            let _ = tx.send(AppAction::SettingsMutated { id, result });
        });
        Some(id)
    }

    fn refresh_settings_popup(&mut self) {
        let popup = self.build_settings_popup();
        self.replace_popup(PopupKind::Settings, popup);
    }

    fn fetch_provider_keys(&self) {
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        tokio::spawn(async move {
            let res = client.get_provider_keys().await.map_err(|e| e.to_string());
            let _ = tx.send(AppAction::ProviderKeysLoaded(res));
        });
    }

    /// Reopens the settings popup at a saved position.
    fn show_settings_at(&mut self, back: (Vec<usize>, usize)) {
        let mut popup = self.build_settings_popup();
        popup.restore(back.0, back.1);
        self.modal = Some(Modal::Popup(PopupState {
            kind: PopupKind::Settings,
            popup,
        }));
    }

    fn settings_position(&self) -> (Vec<usize>, usize) {
        match &self.modal {
            Some(Modal::Popup(st)) => st.popup.position(),
            _ => (Vec::new(), 0),
        }
    }

    fn run_settings_action(&mut self, id: &str) {
        let back = self.settings_position();
        match id {
            "energy:price" | "energy:watts" => {
                let Some(sys) = self.system.as_ref() else {
                    return;
                };
                let (kind, initial) = if id == "energy:price" {
                    (InputKind::Price, sys.energy.price_per_kwh.to_string())
                } else {
                    (InputKind::Watts, sys.power.overhead_watts.to_string())
                };
                self.modal = Some(Modal::Input(InputModal::new(kind, &initial, back)));
            }
            "remote:open" => self.open_remote_modal(back),
            "handoff:mode" => {
                let Some(cfg) = self.handoff_config.as_ref() else {
                    return;
                };
                let next = match cfg.mode {
                    HandoffMode::Off => HandoffMode::Ask,
                    HandoffMode::Ask => HandoffMode::Auto,
                    HandoffMode::Auto => HandoffMode::Off,
                };
                self.submit_handoff_config(UpdateHandoffConfigRequest {
                    mode: Some(next),
                    ..Default::default()
                });
            }
            "handoff:threshold" => {
                let Some(cfg) = self.handoff_config.as_ref() else {
                    return;
                };
                let initial = format!("{:.0}", cfg.threshold_pct);
                self.modal = Some(Modal::Input(InputModal::new(
                    InputKind::HandoffThreshold,
                    &initial,
                    back,
                )));
            }
            "ext:view" => self.cycle_ext_view(false),
            extensions::INSTALL_ID => self.open_browse(),
            "ext:skill" if self.ext_shared_unsupported => {
                self.status_banner = extensions::OLD_DAEMON.to_string();
            }
            "ext:skill" => {
                self.modal = Some(Modal::Input(InputModal::new(
                    InputKind::SkillName,
                    "",
                    back,
                )));
            }
            "app:vim" => self.toggle_vim_mode(),
            "system:keep-awake" => match self.system.as_ref().and_then(|s| s.keep_awake.as_ref()) {
                Some(ka) if ka.supported => {
                    let next = !ka.enabled;
                    self.submit_keep_awake(next);
                }
                Some(_) => {
                    self.status_banner = "Keep awake is unsupported on this host".to_string();
                }
                None => {
                    self.status_banner = "Keep awake status unavailable".to_string();
                }
            },
            "conn:test" => self.test_connection(),
            "conn:apply" => self.apply_connection(),
            "conn:mode" | "conn:url" | "conn:token" | "conn:pair" if self.connection.busy => {}
            "conn:mode" => {
                self.connection.remote = !self.connection.remote;
                self.connection.result = None;
                self.refresh_settings_popup();
            }
            "conn:url" | "conn:token" | "conn:pair" => {
                let (kind, initial) = match id {
                    "conn:url" => (InputKind::RemoteUrl, self.connection.url.clone()),
                    "conn:token" => (InputKind::RemoteToken, self.connection.token.clone()),
                    _ => (InputKind::Pairing, String::new()),
                };
                self.modal = Some(Modal::Input(InputModal::new(kind, &initial, back)));
            }
            "notif:all" => {
                self.mark_notifications_read(MarkNotificationsReadRequest {
                    all: Some(true),
                    ..Default::default()
                });
                self.status_banner = "All notifications marked read".to_string();
                self.refresh_settings_popup();
            }
            _ => {
                if let Some(scope) = id.strip_prefix("energy:reset:") {
                    self.submit_energy(UpdateEnergySettingsRequest {
                        reset: Some(scope.to_string()),
                        ..Default::default()
                    });
                } else if let Some(agent) = id.strip_prefix("key:set:") {
                    self.modal = Some(Modal::Input(InputModal::new(
                        InputKind::ProviderKey(agent.to_string()),
                        "",
                        back,
                    )));
                } else if let Some(agent) = id.strip_prefix("key:clear:") {
                    self.submit_key(agent.to_string(), None);
                } else if let Some(scope) = id.strip_prefix("ext:add:") {
                    self.open_mcp_input(scope, None, String::new(), back);
                } else if let Some((scope, name)) = id
                    .strip_prefix("ext:edit:")
                    .and_then(extensions::parse_scoped)
                {
                    let line = self
                        .mcp_config
                        .as_ref()
                        .and_then(|c| extensions::get_server(c, scope, name))
                        .map(|srv| extensions::format_target(&srv));
                    if let Some(line) = line {
                        self.open_mcp_input(scope, Some(name.to_string()), line, back);
                    }
                } else if let Some((scope, name)) = id
                    .strip_prefix("ext:rm:")
                    .and_then(extensions::parse_scoped)
                    && let Some(cfg) = &self.mcp_config
                {
                    let next = extensions::remove_server(cfg, scope, name);
                    self.submit_mcp_config(next);
                }
            }
        }
    }

    fn toggle_vim_mode(&mut self) {
        self.vim_mode = !self.vim_mode;
        self.settle_composer_mode();
        if let Some(path) = self.state_path.as_deref()
            && let Err(err) = crate::config::save_vim_mode(path, self.vim_mode)
        {
            self.status_banner = format!("Could not save setting: {err}");
        }
        self.refresh_settings_popup();
    }

    /// Normal mode never outlives the vim setting.
    fn settle_composer_mode(&mut self) {
        if self.composer_mode == ComposerMode::Normal && !self.vim_mode {
            self.composer_mode = ComposerMode::Insert;
            self.pending_key = None;
            self.composer_anchor = None;
        }
        if self.modal.is_none() {
            self.modal_scroll = 0;
        }
    }

    pub fn wants_mouse_capture(&self) -> bool {
        self.mouse_captured
    }

    fn open_mcp_input(
        &mut self,
        scope: &str,
        edit: Option<String>,
        initial: String,
        back: (Vec<usize>, usize),
    ) {
        if self.mcp_config.is_none() {
            self.status_banner = "MCP servers not loaded yet".to_string();
            return;
        }
        let kind = InputKind::McpServer {
            scope: scope.to_string(),
            edit,
        };
        self.modal = Some(Modal::Input(InputModal::new(kind, &initial, back)));
    }

    /// Reserves the single mutation slot; `None` (with a banner) when one is already running.
    fn begin_settings_mutation(&mut self, banner: &str) -> Option<u64> {
        if self.settings_pending.is_some() {
            self.status_banner = "Wait for the previous settings change".to_string();
            return None;
        }
        self.settings_req_counter += 1;
        let id = self.settings_req_counter;
        self.settings_pending = Some(id);
        self.status_banner = banner.to_string();
        Some(id)
    }

    fn submit_energy(&mut self, req: UpdateEnergySettingsRequest) -> Option<u64> {
        let id = self.begin_settings_mutation("Updating energy settings...")?;
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        tokio::spawn(async move {
            let result = client
                .update_energy_settings(&req)
                .await
                .map(|m| SettingsMutation::Energy(Box::new(m)))
                .map_err(|e| e.to_string());
            let _ = tx.send(AppAction::SettingsMutated { id, result });
        });
        Some(id)
    }

    fn submit_keep_awake(&mut self, enabled: bool) -> Option<u64> {
        let id = self.begin_settings_mutation("Updating keep awake...")?;
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        tokio::spawn(async move {
            let result = client
                .update_keep_awake(enabled)
                .await
                .map(|m| SettingsMutation::KeepAwake(Box::new(m)))
                .map_err(|e| e.to_string());
            let _ = tx.send(AppAction::SettingsMutated { id, result });
        });
        Some(id)
    }

    fn submit_key(&mut self, agent: String, key: Option<String>) -> Option<u64> {
        let id = self.begin_settings_mutation("Updating provider key...")?;
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        tokio::spawn(async move {
            let result = client
                .set_provider_key(&agent, key)
                .await
                .map(SettingsMutation::Keys)
                .map_err(|e| e.to_string());
            let _ = tx.send(AppAction::SettingsMutated { id, result });
        });
        Some(id)
    }

    /// Applies a connection draft edit (no request involved).
    fn submit_connection_field(&mut self, mut m: InputModal, submit: InputSubmit) {
        if self.connection.busy {
            self.status_banner = "Wait for the connection test or apply".to_string();
            self.show_settings_at(m.back);
            return;
        }
        let c = &mut self.connection;
        match submit {
            InputSubmit::RemoteUrl(v) => match crate::connection::parse_target(&v) {
                Ok(t) => {
                    c.url = t.url;
                    if let Some(tok) = t.token {
                        c.token = tok;
                    }
                }
                Err(e) => {
                    m.error = Some(e.to_string());
                    self.modal = Some(Modal::Input(m));
                    return;
                }
            },
            InputSubmit::RemoteToken(v) => c.token = v,
            InputSubmit::Pairing(v) => {
                if let Err(e) = c.fill_from(&v) {
                    m.error = Some(e.to_string());
                    self.modal = Some(Modal::Input(m));
                    return;
                }
            }
            _ => {}
        }
        c.result = None;
        self.show_settings_at(m.back);
    }

    fn test_connection(&mut self) {
        if self.connection.busy || self.connection.overridden() {
            return;
        }
        let req_id = self.connection.begin();
        let c = &self.connection;
        let fut = crate::connection::test_draft(
            c.remote,
            c.url.clone(),
            c.token.clone(),
            self.autostart.clone(),
        );
        self.refresh_settings_popup();
        let tx = self.action_tx.clone();
        tokio::spawn(async move {
            let _ = tx.send(AppAction::ConnectionTested(req_id, fut.await));
        });
    }

    fn apply_connection(&mut self) {
        if self.connection.busy || self.connection.overridden() {
            return;
        }
        let req_id = self.connection.begin();
        let c = &self.connection;
        let fut = crate::connection::apply(
            c.remote,
            c.url.clone(),
            c.token.clone(),
            c.settings.clone(),
            self.autostart.clone(),
            self.state_path.clone(),
        );
        self.refresh_settings_popup();
        let tx = self.action_tx.clone();
        tokio::spawn(async move {
            let _ = tx.send(AppAction::ConnectionApplied(req_id, fut.await));
        });
    }

    /// Hands the receivers of the channels created by a swap to the event loop.
    pub fn take_new_receivers(&mut self) -> Option<Receivers> {
        self.new_receivers.take()
    }

    /// Switches to another daemon: drops every task and cache of the old connection.
    pub fn swap_client(
        &mut self,
        cfg: &crate::config::TuiConfig,
        settings: crate::connection::ClientSettings,
    ) {
        let client = match DaemonClient::new(cfg) {
            Ok(c) => c,
            Err(e) => {
                let id = self.connection.req_id;
                self.connection.finish(id, false, format!("{e}"));
                self.refresh_settings_popup();
                return;
            }
        };
        for h in self.bg_handles.drain(..) {
            h.abort();
        }
        // Fresh channels act as the connection generation: tasks of the old client keep
        // the old senders, whose receivers the event loop drops, so late responses are lost.
        let (atx, arx) = mpsc::unbounded_channel();
        let (stx, srx) = mpsc::unbounded_channel();
        self.action_tx = atx;
        self.stream_tx = stx;
        self.new_receivers = Some((arx, srx));
        self.client = client;
        let back = match &self.modal {
            Some(Modal::Popup(st)) if st.kind == PopupKind::Settings => Some(st.popup.position()),
            _ => None,
        };
        // A connection field being edited is the user's own draft: keep it open.
        let keep_input = matches!(
            &self.modal,
            Some(Modal::Input(m)) if matches!(
                m.kind,
                InputKind::RemoteUrl | InputKind::RemoteToken | InputKind::Pairing
            )
        );
        if !keep_input {
            self.modal = None;
        }
        // Reset every in-flight guard and daemon-scoped cache (completions of the old
        // connection are discarded, so a guard left set would stay stuck).
        let (agent, cwd) = (self.last_agent, self.launch_cwd.clone());
        self.start_draft(agent, cwd, None);
        self.projects.clear();
        self.conversations.clear();
        self.quota = None;
        self.system = None;
        self.provider_keys = None;
        self.handoff_config = None;
        self.reset_handoff_state();
        self.remote_access = None;
        self.remote_phase = crate::remote::Phase::Idle;
        self.remote_gen = self.remote_gen.wrapping_add(1);
        self.remote_recovery = self.remote_recovery.wrapping_add(1);
        self.remote_poll_gen = self.remote_poll_gen.wrapping_add(1);
        self.remote_polling = false;
        self.remote_poll_fetch_gen = None;
        self.settings_pending = None;
        self.options_in_flight = false;
        self.effort_sync.clear();
        self.effort_wait = None;
        self.models_cache.clear();
        self.default_models.clear();
        self.extensions_cache = None;
        self.ext_catalog = None;
        self.mcp_config = None;
        self.ext_shared = None;
        self.ext_shared_unsupported = false;
        self.ext_shared_error = None;
        self.ext_write = None;
        self.browse_install = None;
        // Answers to the previous daemon are stale.
        self.ext_shared_seq += 1;
        self.ext_mcp_seq += 1;
        self.pending_questions.clear();
        self.clear_approvals();
        self.reset_browser();
        self.unread_notifications.clear();
        self.schedules.reset_for_connection();
        self.daemon_online = false;
        self.daemon_version = None;
        self.projects_root = cfg.projects_root.clone();
        self.connection.source = if settings.mode == crate::connection::Mode::Remote {
            crate::connection::Source::Settings
        } else {
            crate::connection::Source::Local
        };
        let is_remote = settings.mode == crate::connection::Mode::Remote;
        if !keep_input {
            self.connection.remote = is_remote;
            self.connection.url = settings.remote_url.clone();
            self.connection.token = settings.remote_token.clone();
        }
        self.connection.settings = settings;
        let id = self.connection.req_id;
        self.connection
            .finish(id, true, format!("Connected to {}", cfg.base_url));
        self.fetch_initial_data();
        if let Some(back) = back {
            self.show_settings_at(back);
            self.fetch_provider_keys();
            self.fetch_handoff_config();
            if !is_remote {
                self.fetch_remote_access_if_idle();
            }
        }
    }

    fn handle_input_key(&mut self, mut m: InputModal, key: KeyEvent) {
        match m.handle_key(key) {
            InputOutcome::Cancel => self.show_settings_at(m.back),
            InputOutcome::Submit
                if matches!(
                    m.kind,
                    InputKind::RemoteUrl | InputKind::RemoteToken | InputKind::Pairing
                ) =>
            {
                match m.validate() {
                    Ok(sub) => self.submit_connection_field(m, sub),
                    Err(e) => {
                        m.error = Some(e);
                        self.modal = Some(Modal::Input(m));
                    }
                }
            }
            InputOutcome::Submit if m.req_id.is_some() || self.settings_pending.is_some() => {
                self.status_banner = "Wait for the previous settings change".to_string();
                self.modal = Some(Modal::Input(m));
            }
            InputOutcome::Submit => match m.validate() {
                Ok(InputSubmit::Energy(req)) => {
                    m.req_id = self.submit_energy(req);
                    self.modal = Some(Modal::Input(m));
                }
                Ok(InputSubmit::Handoff(req)) => {
                    m.req_id = self.submit_handoff_config(req);
                    self.modal = Some(Modal::Input(m));
                }
                Ok(InputSubmit::Key { agent, key }) => {
                    m.req_id = self.submit_key(agent, Some(key));
                    self.modal = Some(Modal::Input(m));
                }
                Ok(InputSubmit::Mcp {
                    scope,
                    edit,
                    name,
                    server,
                }) => {
                    match self.mcp_config.as_ref() {
                        Some(cfg) => {
                            match extensions::upsert_server(cfg, &scope, edit, &name, server) {
                                Ok(next) => m.req_id = self.submit_mcp_config(next),
                                Err(e) => m.error = Some(e),
                            }
                        }
                        None => m.error = Some("MCP servers not loaded yet".to_string()),
                    }
                    self.modal = Some(Modal::Input(m));
                }
                Ok(InputSubmit::SkillName(name)) => {
                    let kind = InputKind::SkillDescription { name };
                    self.modal = Some(Modal::Input(InputModal::new(kind, "", m.back)));
                }
                Ok(InputSubmit::SkillDescription { name, description }) => {
                    let kind = InputKind::SkillInstructions { name, description };
                    self.modal = Some(Modal::Input(InputModal::new(kind, "", m.back)));
                }
                Ok(InputSubmit::Skill(req)) => {
                    m.req_id = self.submit_skill(req);
                    self.modal = Some(Modal::Input(m));
                }
                Ok(_) => self.modal = Some(Modal::Input(m)),
                Err(e) => {
                    m.error = Some(e);
                    self.modal = Some(Modal::Input(m));
                }
            },
            InputOutcome::None => self.modal = Some(Modal::Input(m)),
        }
    }

    fn finish_settings_mutation(&mut self, id: u64, result: Result<SettingsMutation, String>) {
        if self.settings_pending != Some(id) {
            return;
        }
        self.settings_pending = None;
        // Only the input modal that issued this request may be closed or annotated by it.
        let owns_modal = matches!(&self.modal, Some(Modal::Input(m)) if m.req_id == Some(id));
        match result {
            Ok(mutation) => {
                let mut banner = "Settings updated".to_string();
                match mutation {
                    SettingsMutation::Energy(m) => self.system = Some(*m),
                    SettingsMutation::KeepAwake(m) => {
                        if let Some(err) = m.keep_awake.as_ref().and_then(|k| k.error.as_deref()) {
                            banner = format!("Keep awake error: {err}");
                        }
                        self.system = Some(*m);
                    }
                    SettingsMutation::Keys(k) => self.provider_keys = Some(k.keys),
                    SettingsMutation::Handoff(h) => self.handoff_config = Some(h),
                    SettingsMutation::Mcp(c) => {
                        self.mcp_config = Some(c);
                        self.fetch_ext_catalog(self.ext_agent);
                        self.fetch_shared_extensions();
                    }
                    SettingsMutation::Skill(resp) => {
                        self.apply_shared(resp);
                        self.fetch_extensions_data();
                    }
                }
                self.status_banner = banner;
                match self.modal.take() {
                    Some(Modal::Input(m)) if owns_modal => self.show_settings_at(m.back),
                    other => {
                        self.modal = other;
                        self.refresh_settings_popup();
                    }
                }
            }
            Err(err) => match &mut self.modal {
                Some(Modal::Input(m)) if owns_modal => {
                    if matches!(m.kind, InputKind::SkillInstructions { .. }) {
                        self.status_banner = format!("Skill error: {err}");
                    }
                    m.req_id = None;
                    m.error = Some(err);
                }
                _ => self.status_banner = format!("Settings error: {err}"),
            },
        }
    }

    fn run_popup_action(&mut self, kind: PopupKind, id: &str) {
        match kind {
            PopupKind::Copy => match id {
                "whole" => self.copy_whole_chat(),
                "reply" => self.yank_last_assistant_message(),
                "code" => self.yank_last_code_block(),
                _ => {}
            },
            PopupKind::Sub => {
                if let Some(agent) = AgentType::parse(id) {
                    self.set_draft_agent(agent);
                }
            }
            PopupKind::Options => self.run_options_action(id, true),
            PopupKind::Quota => {}
            PopupKind::Queue => self.send_queued_side(id),
            PopupKind::SideAgents => self.side_popup_primary_action(id),
            PopupKind::Rewind => self.open_rewind_confirm(id),
            PopupKind::Settings => self.run_settings_action(id),
            PopupKind::Chats => {
                if let Some(conv) = self.conversations.iter().find(|c| c.id == id).cloned() {
                    self.open_conversation(&conv);
                    self.composer_mode = ComposerMode::Insert;
                }
            }
        }
    }

    pub fn copy_whole_chat(&mut self) {
        if self
            .messages
            .iter()
            .all(|m| m.text.trim().is_empty() && m.tool_calls.as_ref().is_none_or(|t| t.is_empty()))
        {
            self.status_banner = "Nothing to copy".to_string();
            return;
        }
        let agent = self
            .active_session
            .as_ref()
            .map(|s| s.agent.label())
            .unwrap_or("Assistant");
        let md = format_chat_markdown(&self.messages, agent);
        match copy_to_clipboard(&md) {
            Ok(()) => {
                self.status_banner = format!("Copied whole chat ({} chars)", md.chars().count())
            }
            Err(err) => self.status_banner = format!("Copy failed: {err}"),
        }
    }

    pub fn open_new_chat_modal(&mut self) {
        let target_cwd = self.active_label_path();
        let default_idx = self
            .projects
            .iter()
            .position(|p| normalize_path(&p.path) == normalize_path(&target_cwd))
            .or_else(|| {
                self.projects
                    .iter()
                    .position(|p| is_same_or_subpath(&target_cwd, &p.path))
            })
            .unwrap_or(0);
        let default_agent = self.last_agent;
        self.modal = Some(Modal::NewChat(NewChatModal {
            agent: default_agent,
            project_idx: default_idx,
            permission_idx: 0,
            query: String::new(),
            searching: false,
        }));
    }

    pub fn open_model_picker(&mut self) {
        let Some(ref session) = self.active_session else {
            self.status_banner = "Open or create a session first".to_string();
            return;
        };
        let agent = session.agent;
        if self.is_running() {
            self.status_banner = LOCKED_MSG.to_string();
            return;
        }
        self.modal = Some(Modal::ModelPicker(ModelPickerModal {
            loading: true,
            models: Vec::new(),
            selected: 0,
            error: None,
        }));
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        tokio::spawn(async move {
            let res = client.get_models(agent).await.map_err(|e| e.to_string());
            let _ = tx.send(AppAction::ModelsLoaded(res));
        });
    }

    /// Makes the daemon session the active one and attaches to its event stream.
    fn install_session(
        &mut self,
        resp: CreateSessionResponse,
        title: String,
        permission_mode: Option<ClaudePermissionMode>,
    ) {
        let since_seq = resp.resume_from_seq.unwrap_or(0);
        let session_id = resp.session_id.clone();
        let mut effort = resp.effort;
        if let Some(sync) = self.effort_sync.get_mut(&session_id) {
            // Echoes missed while detached will never arrive.
            sync.unechoed.clear();
            if sync.busy() {
                effort = sync.desired;
            }
        }
        self.active_session = Some(ActiveSession {
            session_id: resp.session_id,
            draft: false,
            agent: resp.agent,
            cwd: resp.cwd,
            project_cwd: resp.project_cwd,
            conversation_id: resp.conversation_id,
            title,
            status: resp.status,
            model: resp.model,
            chrome: resp.chrome.unwrap_or(false),
            effort,
            effort_pending: resp.effort_pending.unwrap_or(false),
            disable_skills: resp.disable_skills.unwrap_or(false),
            safe_mode: resp.safe_mode.unwrap_or(false),
            enabled_mcps: resp.enabled_mcps,
            permission_mode,
            last_seq: since_seq,
            queue: resp.queued_messages,
            queued_sending: std::collections::HashSet::new(),
            side_discarding: std::collections::HashSet::new(),
            subagents: resp.subagents.unwrap_or_default(),
            side_agents: crate::side_agent::init_side_state(&resp.side_agents, &self.messages),
            interrupted: resp.interrupted,
            worktree: false,
            worktree_branch: resp.worktree_branch,
            handoff_from_session_id: None,
        });
        self.options_in_flight = false;
        self.reset_handoff_state();
        self.reset_rewind_state();
        self.reset_activity_state();
        self.sync_approvals();
        self.fetch_checkpoints();
        self.connect_stream(session_id, since_seq);
        self.composer_mode = ComposerMode::Insert;
    }

    fn connect_stream(&mut self, session_id: String, since_seq: u64) {
        if let Some(handle) = self.stream_handle.take() {
            handle.abort();
        }
        self.reset_browser();
        self.stream_handle = Some(self.client.spawn_stream(
            session_id,
            since_seq,
            self.stream_tx.clone(),
        ));
    }

    pub fn handle_action(&mut self, action: AppAction) {
        self.apply_action(action);
        self.settle_composer_mode();
    }

    fn apply_action(&mut self, action: AppAction) {
        match action {
            AppAction::HealthLoaded(Ok(h)) => {
                self.daemon_online = h.ok;
                self.daemon_version = Some(h.version);
                self.projects_root = Some(h.projects_root);
                // Keep the reopen progress banners visible while a lost session is recovered.
                if self.lost_reopen.is_none() && self.reopen_base_len.is_none() {
                    self.status_banner = format!("Connected to {}", self.client.base_url());
                }
                self.refresh_settings_popup();
            }
            AppAction::HealthLoaded(Err(err)) => {
                self.daemon_online = false;
                self.status_banner = format!("Daemon unreachable: {err}");
                self.refresh_settings_popup();
            }
            AppAction::ConnectionTested(id, res) => {
                let (ok, text) = match res {
                    Ok(v) => (true, format!("OK (daemon v{v})")),
                    Err(e) => (false, e),
                };
                if self.connection.finish(id, ok, text) {
                    self.refresh_settings_popup();
                }
            }
            AppAction::ConnectionApplied(id, res) => {
                if id != self.connection.req_id {
                    return;
                }
                match res {
                    Ok((cfg, settings)) => self.swap_client(&cfg, settings),
                    Err(e) => {
                        self.connection.finish(id, false, e);
                        self.refresh_settings_popup();
                    }
                }
            }
            AppAction::ProjectsLoaded(Ok(projects)) => {
                self.projects = projects;
            }
            AppAction::ProjectsLoaded(Err(err)) => {
                self.status_banner = format!("Projects error: {err}");
            }
            AppAction::ConversationsLoaded(Ok(convs)) => {
                if let Some(s) = self.active_session.as_mut() {
                    sync_session_title(s, &convs);
                }
                self.conversations = convs;
            }
            AppAction::ConversationsLoaded(Err(err)) => {
                self.status_banner = format!("Conversations error: {err}");
            }
            AppAction::QuotaLoaded(Ok(q)) => {
                self.quota = Some(q);
                if self.status_banner == "Refreshing quota..." {
                    self.status_banner = "Quota updated".to_string();
                }
                self.refresh_quota_popup();
            }
            AppAction::QuotaLoaded(Err(err)) => {
                if self.popup_kind_open(PopupKind::Quota) {
                    self.status_banner = format!("Quota error: {err}");
                }
            }
            AppAction::SystemLoaded(Ok(sys)) => {
                self.system = Some(sys);
                self.refresh_settings_popup();
            }
            AppAction::SystemLoaded(Err(_)) => {}
            AppAction::ProviderKeysLoaded(Ok(r)) => {
                self.provider_keys = Some(r.keys);
                self.refresh_settings_popup();
            }
            AppAction::ProviderKeysLoaded(Err(err)) => {
                if self.popup_kind_open(PopupKind::Settings) {
                    self.status_banner = format!("Provider keys error: {err}");
                }
            }
            AppAction::HandoffConfigLoaded(Ok(c)) => {
                self.handoff_config = Some(c);
                self.refresh_settings_popup();
            }
            AppAction::HandoffConfigLoaded(Err(err)) => {
                if self.popup_kind_open(PopupKind::Settings) {
                    self.status_banner = format!("Handoff settings error: {err}");
                }
            }
            AppAction::RemoteLoaded {
                gen_id,
                recovery,
                result,
            } => self.finish_remote_load(gen_id, recovery, result),
            AppAction::RemoteAddressSaved(res) => self.finish_remote_address(res),
            AppAction::RemoteTransportSaved { transport, result } => {
                self.finish_remote_transport(transport, result);
            }
            AppAction::RemoteTunnelAction { action, result } => {
                self.finish_tunnel_action(action, result);
            }
            AppAction::RemotePollTick(poll_gen) => self.handle_remote_poll_tick(poll_gen),
            AppAction::RemoteToggled(res) => self.finish_remote_toggle(res),
            AppAction::ObsidianOpened(Ok(resp)) => {
                if resp.imported {
                    self.open_external(&resp.uri, "Imported and opened");
                } else {
                    self.open_external(&resp.uri, "Opened");
                }
            }
            AppAction::ObsidianOpened(Err(err)) => {
                self.status_banner = format!("Could not open in Obsidian: {err}");
            }
            AppAction::HandoffStarted(Ok(())) => {}
            AppAction::HandoffStarted(Err(err)) => self.fail_handoff(&err),
            AppAction::SettingsMutated { id, result } => self.finish_settings_mutation(id, result),
            AppAction::HistoryLoaded { req_id, result } => {
                if req_id != self.open_req_id {
                    return;
                }
                match result {
                    Ok(msgs) => {
                        if let Some(base) = self.reopen_base_len.take() {
                            // Replace the stale transcript but keep what arrived after the reopen.
                            let tail = self.messages.split_off(base.min(self.messages.len()));
                            self.messages = msgs;
                            for live in tail {
                                let dup = self
                                    .messages
                                    .last()
                                    .is_some_and(|m| m.role == live.role && m.text == live.text);
                                if !dup {
                                    self.messages.push(live);
                                }
                            }
                            self.start_new_assistant = true;
                            self.auto_scroll = true;
                        } else if self.messages.is_empty() {
                            self.messages = msgs;
                            self.start_new_assistant = true;
                            self.auto_scroll = true;
                        } else if !msgs.is_empty() {
                            // Prepend historical messages before any live-streamed turn messages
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
                            self.auto_scroll = true;
                        }
                        self.remap_checkpoints();
                        if let Some(s) = self.active_session.as_mut() {
                            crate::side_agent::reanchor_side_entries(
                                &mut s.side_agents,
                                &self.messages,
                            );
                        }
                    }
                    Err(err) => {
                        self.reopen_base_len = None;
                        self.status_banner = format!("History error: {err}");
                    }
                }
            }
            AppAction::RetryReopen { req_id } => {
                if req_id == self.open_req_id
                    && let Some((summary, attempt)) = self.lost_reopen.take()
                {
                    // open_conversation_impl does not know about retries, so the bookkeeping is put back.
                    self.open_conversation_impl(&summary, true);
                    self.lost_reopen = Some((summary, attempt));
                }
            }
            AppAction::SessionCreated {
                req_id,
                title,
                permission_mode,
                result,
            } => {
                if req_id != self.open_req_id {
                    return;
                }
                match result {
                    Ok(resp) => {
                        self.lost_reopen = None;
                        self.install_session(resp, title, permission_mode);
                        self.status_banner = "Session ready".to_string();
                    }
                    Err(err) => {
                        if self.schedule_reopen_retry() {
                            self.status_banner =
                                format!("Reopening session failed ({err}), retrying...");
                        } else {
                            self.lost_reopen = None;
                            self.reopen_base_len = None;
                            // The old session id is dead: leave a settled, non-running chat.
                            if let Some(s) = self.active_session.as_mut() {
                                s.status = SessionStatus::Idle;
                            }
                            self.clear_question();
                            self.status_banner = format!("Failed to open session: {err}");
                        }
                    }
                }
            }
            AppAction::DraftCreated {
                req_id,
                title,
                permission_mode,
                result,
                text,
                images,
            } => {
                if req_id != self.open_req_id {
                    return;
                }
                match result {
                    Ok(resp) => {
                        let session_id = resp.session_id.clone();
                        let agent = resp.agent;
                        // Changed with Alt+i while the session was being created.
                        let chosen = self
                            .active_session
                            .as_ref()
                            .filter(|s| s.draft && schedules::agent_supports_effort(s.agent))
                            .map(|s| s.effort);
                        self.install_session(resp, title, permission_mode);
                        self.remember_agent(agent, true);
                        if let Some(s) = self.active_session.as_mut() {
                            s.status = SessionStatus::Running;
                        }
                        if !self.status_banner.starts_with("Could not save") {
                            self.status_banner = "Sending message...".to_string();
                        }
                        if let Some(effort) = chosen
                            && self.active_session.as_ref().map(|s| s.effort) != Some(effort)
                        {
                            self.set_effort(effort);
                        }
                        let client = self.client.clone();
                        let tx = self.action_tx.clone();
                        tokio::spawn(async move {
                            let res = client
                                .send_message(&session_id, text, images)
                                .await
                                .map_err(|e| e.to_string());
                            let _ = tx.send(AppAction::MessageSent(res));
                        });
                    }
                    Err(err) => {
                        // Back to an editable draft: drop the optimistic message, keep the text.
                        if let Some(s) = self.active_session.as_mut() {
                            s.status = SessionStatus::Idle;
                        }
                        if self
                            .messages
                            .last()
                            .is_some_and(|m| m.role == MessageRole::User)
                        {
                            self.messages.pop();
                        }
                        if self.pending_images.is_empty()
                            && let Some(imgs) = images
                        {
                            self.pending_images = imgs
                                .into_iter()
                                .map(|img| {
                                    let len = img.data_base64.len() / 4 * 3;
                                    (img, len)
                                })
                                .collect();
                        }
                        if self.composer.is_empty() {
                            self.composer = text;
                            self.composer_cursor = self.composer.chars().count();
                            self.reset_composer_history_browse();
                        }
                        self.status_banner = format!("Failed to create session: {err}");
                    }
                }
            }
            AppAction::MessageSent(Ok(())) => {
                self.status_banner.clear();
            }
            AppAction::MessageSent(Err(err)) => {
                if let Some(ref mut s) = self.active_session {
                    s.status = SessionStatus::Idle;
                }
                self.status_banner = format!("Send failed: {err}");
            }
            AppAction::SessionUpdated { session_id, result } => {
                if self.active_session.as_ref().map(|s| s.session_id.as_str())
                    != Some(session_id.as_str())
                {
                    return;
                }
                self.options_in_flight = false;
                match result {
                    Ok(settings) => {
                        self.apply_settings(settings);
                        self.status_banner = "Session settings updated".to_string();
                    }
                    Err(err) => self.status_banner = format!("Update failed: {err}"),
                }
                self.flush_effort(&session_id);
                self.refresh_options_popup();
            }
            AppAction::EffortUpdated {
                session_id,
                sent,
                result,
            } => self.on_effort_updated(&session_id, sent, result),
            AppAction::EffortModelsLoaded { agent, result } => self.on_effort_models(agent, result),
            AppAction::OptionsRefreshed { agent, extensions } => {
                // The chat may have changed while the list was loading.
                if self.active_session.as_ref().map(|s| s.agent) != Some(agent) {
                    return;
                }
                self.extensions_cache = Some(extensions);
                self.refresh_options_popup();
            }
            AppAction::OptionsLoaded {
                agent,
                models,
                extensions,
            } => {
                if self.active_session.as_ref().map(|s| s.agent) != Some(agent) {
                    return;
                }
                if self.is_running() {
                    self.status_banner = LOCKED_MSG.to_string();
                    return;
                }
                match models {
                    Some(Ok(data)) => {
                        cache_models(&mut self.models_cache, &mut self.default_models, data);
                    }
                    Some(Err(err)) => self.status_banner = format!("Models error: {err}"),
                    None => {}
                }
                match extensions {
                    Ok(ext) => self.extensions_cache = Some(ext),
                    Err(err) => self.status_banner = format!("Extensions error: {err}"),
                }
                if self.status_banner == "Loading options..." {
                    self.status_banner.clear();
                }
                let request_open =
                    matches!(self.modal, Some(Modal::Question(_) | Modal::Approval(_)));
                if !request_open && let Some(popup) = self.build_options_popup() {
                    self.modal = Some(Modal::Popup(PopupState {
                        kind: PopupKind::Options,
                        popup,
                    }));
                }
            }
            AppAction::ExtCatalogLoaded { agent, result } => match result {
                Ok(cat) if agent == self.ext_agent => {
                    if self.status_banner == "Updating extension..." {
                        self.status_banner.clear();
                    }
                    self.ext_catalog = Some(cat);
                    self.refresh_settings_popup();
                }
                Ok(_) => {}
                Err(err) if agent == self.ext_agent => {
                    self.status_banner = format!("Extensions error: {err}");
                    self.refresh_settings_popup();
                }
                Err(_) => {}
            },
            AppAction::ExtSharedLoaded { seq, result } => {
                if seq != self.ext_shared_seq {
                    return;
                }
                match result {
                    Ok(Some(resp)) => self.apply_shared(resp),
                    Ok(None) => {
                        self.ext_shared = None;
                        self.ext_shared_unsupported = true;
                        self.ext_shared_error = None;
                    }
                    Err(err) => {
                        if self.popup_kind_open(PopupKind::Settings) {
                            self.status_banner = format!("Extensions error: {err}");
                        }
                        self.ext_shared_error = Some(err);
                    }
                }
                self.refresh_settings_popup();
            }
            AppAction::ExtWritten { seq, result } => {
                if self.ext_write != Some(seq) {
                    return;
                }
                self.ext_write = None;
                match result {
                    Ok(resp) => {
                        if self.status_banner == "Updating extension..." {
                            self.status_banner.clear();
                        }
                        if let Some(resp) = resp.filter(|_| seq == self.ext_shared_seq) {
                            self.apply_shared(resp);
                        }
                    }
                    Err(err) => self.status_banner = format!("Extensions error: {err}"),
                }
                self.fetch_extensions_data();
                self.refresh_settings_popup();
            }
            AppAction::BrowseLoaded { seq, result } => {
                if let Some(Modal::Browse(state)) = &mut self.modal {
                    state.apply_list(seq, result);
                }
            }
            AppAction::BrowsePreviewed { seq, result } => {
                if let Some(Modal::Browse(state)) = &mut self.modal {
                    state.apply_preview(seq, result);
                }
            }
            AppAction::BrowseInstalled {
                seq,
                kind,
                id,
                name,
                result,
            } => self.finish_browse_install(seq, kind, &id, &name, result),
            AppAction::McpConfigLoaded { seq, result } => {
                // A write in flight is followed by a refetch.
                if seq != self.ext_mcp_seq || self.ext_write.is_some() {
                    return;
                }
                match result {
                    Ok(c) => {
                        self.mcp_config = Some(c);
                        self.refresh_settings_popup();
                    }
                    Err(err) => {
                        if self.popup_kind_open(PopupKind::Settings) {
                            self.status_banner = format!("MCP servers error: {err}");
                        }
                    }
                }
            }
            AppAction::TurnCancelled(Ok(cancelled)) => {
                if cancelled {
                    self.status_banner = "Turn cancelled".to_string();
                } else {
                    self.status_banner = "No active turn to cancel".to_string();
                }
            }
            AppAction::TurnCancelled(Err(err)) => {
                self.status_banner = format!("Cancel failed: {err}");
            }
            AppAction::QuestionAnswered { question, result } => match result {
                Ok(()) => self.status_banner = "Answer sent".to_string(),
                Err(err) => {
                    self.status_banner = format!("Answer failed: {err}");
                    let still_active = self
                        .active_session
                        .as_ref()
                        .is_some_and(|s| s.session_id == question.session_id);
                    if still_active
                        && !self
                            .pending_questions
                            .iter()
                            .any(|q| q.request_id == question.request_id)
                    {
                        let had_question_modal = matches!(self.modal, Some(Modal::Question(_)));
                        self.pending_questions.push_front(question);
                        if self.modal.is_none() || had_question_modal {
                            self.open_question_modal();
                        }
                    }
                }
            },
            AppAction::ApprovalDecided {
                session_id,
                request_id,
                decision,
                result,
            } => self.on_approval_decided(&session_id, &request_id, decision, result),
            AppAction::BrowserStatusLoaded {
                session_id,
                gen_id,
                result,
            } => {
                self.on_browser_loaded(&session_id, gen_id, result);
                self.refresh_options_popup();
            }
            AppAction::BrowserGrantSet {
                session_id,
                gen_id,
                result,
            } => {
                self.on_browser_set(&session_id, gen_id, result);
                self.refresh_options_popup();
            }
            AppAction::QueueSynced {
                session_id,
                op,
                pending_id,
                restore_draft,
                result,
            } => self.handle_queue_synced(session_id, op, pending_id, restore_draft, result),
            AppAction::SideSent {
                session_id,
                restore_draft,
                result,
            } => self.handle_side_sent(session_id, restore_draft, result),
            AppAction::QueuedForwarded {
                session_id,
                queue_id,
                parallel,
                outcome,
            } => self.handle_queued_forwarded(session_id, queue_id, parallel, outcome),
            AppAction::SideCancelled { session_id, result } => {
                if self
                    .active_session
                    .as_ref()
                    .is_some_and(|s| s.session_id == session_id)
                {
                    match result {
                        Ok(true) => self.status_banner = "Stopping side agent...".to_string(),
                        Ok(false) => self.status_banner = "Side agent already finished".to_string(),
                        Err(err) => {
                            self.status_banner = format!("Failed to stop side agent: {err}")
                        }
                    }
                    self.refresh_side_popup();
                }
            }
            AppAction::SideDiffLoaded {
                session_id,
                side_id,
                result,
            } => {
                if self
                    .active_session
                    .as_ref()
                    .is_some_and(|s| s.session_id == session_id)
                    && let Some(Modal::SideDiff(ref mut m)) = self.modal
                    && m.side_id == side_id
                {
                    match result {
                        Ok(diff) => m.diff = Some(diff),
                        Err(err) => m.error = Some(err),
                    }
                }
            }
            AppAction::SideWorktreeDiscarded {
                session_id,
                side_id,
                result,
            } => {
                if let Some(s) = self
                    .active_session
                    .as_mut()
                    .filter(|s| s.session_id == session_id)
                {
                    s.side_discarding.remove(&side_id);
                    match result {
                        Ok(true) => {
                            crate::side_agent::mark_side_discarded(&mut s.side_agents, &side_id);
                            self.status_banner = "Side agent worktree discarded".to_string();
                        }
                        Ok(false) => {
                            self.status_banner = "Side agent worktree not found".to_string();
                        }
                        Err(err) => {
                            self.status_banner = format!("Failed to discard worktree: {err}");
                        }
                    }
                }
                self.refresh_side_popup();
            }
            AppAction::ModelsLoaded(res) => {
                if let Some(Modal::ModelPicker(ref mut picker)) = self.modal {
                    picker.loading = false;
                    match res {
                        Ok(data) => {
                            cache_models(
                                &mut self.models_cache,
                                &mut self.default_models,
                                data.clone(),
                            );
                            let current = self
                                .active_session
                                .as_ref()
                                .and_then(|s| s.model.as_deref())
                                .unwrap_or(DEFAULT_MODEL_VALUE);
                            let info = data.default_model.as_ref();
                            picker.models = vec![default_model_option(info)];
                            picker.models.extend(
                                data.models
                                    .into_iter()
                                    .filter(|m| !hides_model(info, &m.value, Some(current))),
                            );
                            picker.selected = picker
                                .models
                                .iter()
                                .position(|m| m.value == current)
                                .unwrap_or(0);
                        }
                        Err(err) => {
                            picker.error = Some(err);
                        }
                    }
                }
            }
            AppAction::HandoffModelsLoaded { agent, result } => {
                let result = result.map(|d| {
                    cache_models(&mut self.models_cache, &mut self.default_models, d.clone());
                    d.models
                });
                if let Some(Modal::Handoff(ref mut m)) = self.modal
                    && m.target == Some(agent)
                {
                    m.default_model = self.default_models.get(&agent).cloned();
                    m.set_models(result);
                }
            }
            AppAction::NotificationEvent(ev) => {
                self.apply_notification_event(ev);
                self.refresh_settings_popup();
            }
            AppAction::Schedule(ev) => {
                let msg = match self.modal.as_mut() {
                    Some(Modal::Schedules(m)) => {
                        schedules::apply_schedule_action(&mut self.schedules, Some(m), ev)
                    }
                    _ => schedules::apply_schedule_action(&mut self.schedules, None, ev),
                };
                // A saved job can come back with another folder.
                self.poll_schedule_repos();
                if let Some(m) = msg {
                    self.status_banner = m;
                }
            }
            AppAction::CheckpointsLoaded {
                session_id,
                req,
                result,
            } => {
                if req != self.checkpoints_req || !self.is_active_session(&session_id) {
                    return;
                }
                // A failure (e.g. not a git repo) just hides the rewind controls.
                let mut list = result.unwrap_or_default();
                list.sort_by_key(|c| c.seq);
                self.checkpoints = list;
                self.remap_checkpoints();
            }
            AppAction::RewindDone {
                session_id,
                seq,
                result,
            } => {
                if !self.is_active_session(&session_id) {
                    return;
                }
                self.rewind_pending = None;
                let echo_seen = std::mem::take(&mut self.rewind_echo_seen);
                match result {
                    Ok(resp) => {
                        // Swallow the WS echo once, unless it already arrived.
                        self.rewind_done = (!echo_seen).then_some(seq);
                        let text = self.apply_rewind(
                            seq,
                            resp.conversation_rewound,
                            resp.restored_files.len(),
                        );
                        if resp.conversation_rewound {
                            if text.is_none() {
                                self.reload_history();
                            }
                            self.put_prompt_in_composer(&resp.prompt, text);
                        }
                    }
                    Err(err) => {
                        self.status_banner = if err.starts_with("HTTP 409") {
                            REWIND_BUSY_MSG.to_string()
                        } else {
                            format!("Rewind failed: {err}")
                        };
                    }
                }
            }
        }
    }

    fn is_active_session(&self, session_id: &str) -> bool {
        self.active_session
            .as_ref()
            .is_some_and(|s| !s.draft && s.session_id == session_id)
    }

    fn reset_rewind_state(&mut self) {
        self.checkpoints.clear();
        self.msg_seq.clear();
        self.msg_checkpoint.clear();
        self.checkpoints_req = self.checkpoints_req.wrapping_add(1);
        self.rewind_pending = None;
        self.rewind_done = None;
        self.rewind_echo_seen = false;
    }

    /// Loads the checkpoint list of the active session (silently empty on failure).
    fn fetch_checkpoints(&mut self) {
        let Some(s) = self.active_session.as_ref().filter(|s| !s.draft) else {
            return;
        };
        let session_id = s.session_id.clone();
        self.checkpoints_req = self.checkpoints_req.wrapping_add(1);
        let req = self.checkpoints_req;
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        tokio::spawn(async move {
            let result = client
                .list_checkpoints(&session_id)
                .await
                .map_err(|e| e.to_string());
            let _ = tx.send(AppAction::CheckpointsLoaded {
                session_id,
                req,
                result,
            });
        });
    }

    fn remap_checkpoints(&mut self) {
        self.msg_checkpoint = map_checkpoints(&self.messages, &mut self.msg_seq, &self.checkpoints);
    }

    /// `/rewind`: pick a turn (newest first), then confirm.
    pub fn open_rewind_popup(&mut self) {
        if self.rewind_blocked() {
            return;
        }
        if self.checkpoints.is_empty() {
            self.status_banner = "No checkpoints for this session".to_string();
            return;
        }
        let items = self
            .checkpoints
            .iter()
            .rev()
            .map(|c| PopupItem::action(checkpoint_row(c), c.seq.to_string()))
            .collect();
        let popup = Popup::new("Rewind — pick a turn", items).with_hint("↑↓ select · Enter · Esc");
        self.modal = Some(Modal::Popup(PopupState {
            kind: PopupKind::Rewind,
            popup,
        }));
    }

    /// True (with a banner) while a turn or a rewind is running, or on a draft.
    fn rewind_blocked(&mut self) -> bool {
        let Some(s) = self.active_session.as_ref() else {
            self.status_banner = "No checkpoints for this session".to_string();
            return true;
        };
        if s.draft {
            self.status_banner = "No checkpoints for this session".to_string();
            return true;
        }
        if s.status == SessionStatus::Running {
            self.status_banner = REWIND_BUSY_MSG.to_string();
            return true;
        }
        if self.rewind_pending.is_some() {
            self.status_banner = "Rewinding... wait for it to finish".to_string();
            return true;
        }
        false
    }

    fn open_rewind_confirm(&mut self, id: &str) {
        let Ok(seq) = id.parse::<u64>() else {
            return;
        };
        let Some(c) = self.checkpoints.iter().find(|c| c.seq == seq) else {
            return;
        };
        let conversation_rewound = self
            .active_session
            .as_ref()
            .is_some_and(|s| s.agent == AgentType::Claude);
        self.modal = Some(Modal::Rewind(RewindModal {
            seq,
            files: c.files_changed.clone().unwrap_or_default(),
            conversation_rewound,
        }));
    }

    fn confirm_rewind(&mut self, seq: u64) {
        if self.rewind_blocked() {
            return;
        }
        let Some(session_id) = self.active_session.as_ref().map(|s| s.session_id.clone()) else {
            return;
        };
        self.rewind_pending = Some(seq);
        self.rewind_echo_seen = false;
        self.status_banner = "Rewinding…".to_string();
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        tokio::spawn(async move {
            let result = client
                .rewind_session(&session_id, seq)
                .await
                .map_err(|e| e.to_string());
            let _ = tx.send(AppAction::RewindDone {
                session_id,
                seq,
                result,
            });
        });
    }

    /// Shared tail of a rewind (own HTTP result or a foreign `rewound` event): truncates
    /// the chat when the conversation was rewound, shows the notice, reloads checkpoints.
    /// Returns the text of the truncated user turn, if the chat was truncated.
    fn apply_rewind(
        &mut self,
        seq: u64,
        conversation_rewound: bool,
        files: usize,
    ) -> Option<String> {
        let text = if conversation_rewound {
            self.truncate_from_seq(seq)
        } else {
            None
        };
        // The daemon drops queued messages and the interruption marker on rewind.
        if let Some(s) = self.active_session.as_mut() {
            s.queue.clear();
            s.interrupted = None;
        }
        self.status_banner = rewind_notice(seq, conversation_rewound, files);
        self.fetch_checkpoints();
        text
    }

    /// Drops the user message of checkpoint `seq` and everything after it; returns its text.
    fn truncate_from_seq(&mut self, seq: u64) -> Option<String> {
        let id = self
            .msg_checkpoint
            .iter()
            .find(|(_, s)| **s == seq)
            .map(|(id, _)| id.clone())?;
        let idx = self.messages.iter().position(|m| m.id == id)?;
        let text = self.messages[idx].text.clone();
        self.messages.truncate(idx);
        let live: std::collections::HashSet<&str> =
            self.messages.iter().map(|m| m.id.as_str()).collect();
        self.msg_seq.retain(|id, _| live.contains(id.as_str()));
        self.start_new_assistant = true;
        self.auto_scroll = true;
        self.remap_checkpoints();
        Some(text)
    }

    /// Puts the rewound prompt back in the composer (kept in front of any typed draft).
    fn put_prompt_in_composer(&mut self, prompt: &str, fallback: Option<String>) {
        let text = if prompt.is_empty() {
            fallback.unwrap_or_default()
        } else {
            prompt.to_string()
        };
        if text.is_empty() {
            return;
        }
        if self.composer.is_empty() {
            self.composer = text;
        } else {
            self.composer = format!("{text}\n{}", self.composer);
        }
        self.composer_cursor = self.composer.chars().count();
        self.reset_composer_history_browse();
    }

    /// A `rewound` stream event. Our own rewind is handled via the HTTP response.
    fn on_rewound_event(&mut self, seq: u64, conversation_rewound: bool) {
        if self.rewind_pending == Some(seq) {
            self.rewind_echo_seen = true;
            return;
        }
        if self.rewind_done == Some(seq) {
            self.rewind_done = None;
            return;
        }
        let files = self
            .checkpoints
            .iter()
            .find(|c| c.seq == seq)
            .and_then(|c| c.files_changed.as_ref())
            .map_or(0, Vec::len);
        let text = self.apply_rewind(seq, conversation_rewound, files);
        if conversation_rewound {
            if text.is_none() {
                self.reload_history();
            }
            self.put_prompt_in_composer("", text);
        }
    }

    /// Replaces the chat with the conversation as stored by the daemon.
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
        self.messages.clear();
        self.msg_seq.clear();
        self.msg_checkpoint.clear();
        self.start_new_assistant = true;
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        tokio::spawn(async move {
            let result = client
                .read_conversation(agent, &conv_id)
                .await
                .map_err(|e| e.to_string());
            let _ = tx.send(AppAction::HistoryLoaded { req_id, result });
        });
    }

    fn apply_notification_event(&mut self, ev: NotificationStreamEvent) {
        match ev {
            NotificationStreamEvent::Snapshot { notifications } => {
                self.unread_notifications = notifications.into_iter().filter(|n| !n.read).collect();
            }
            NotificationStreamEvent::Read { ids } => {
                self.unread_notifications.retain(|n| !ids.contains(&n.id));
            }
            NotificationStreamEvent::Created { notification } => {
                if self.terminal_focused && self.is_viewing_notification(&notification) {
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
        }
    }

    /// Schedules another attempt to reopen a chat lost to a daemon restart, if attempts are left.
    fn schedule_reopen_retry(&mut self) -> bool {
        let Some((summary, attempt)) = self.lost_reopen.take() else {
            return false;
        };
        if attempt >= MAX_REOPEN_ATTEMPTS {
            return false;
        }
        self.lost_reopen = Some((summary, attempt.saturating_add(1)));
        let req_id = self.open_req_id;
        let tx = self.action_tx.clone();
        tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(1500 * u64::from(attempt))).await;
            let _ = tx.send(AppAction::RetryReopen { req_id });
        });
        true
    }

    /// The daemon forgot the session (restart): reopen the same conversation, keeping the view.
    fn reopen_lost_session(&mut self) {
        let Some(s) = self.active_session.as_mut() else {
            return;
        };
        // The cut-off turn will never finish: settle the chat whether or not it can be reopened.
        s.status = SessionStatus::Idle;
        crate::side_agent::fail_running_sides(&mut s.side_agents);
        let s = s.clone();
        self.clear_question();
        self.reset_browser();
        settle_running_tool_calls(&mut self.messages, ToolStatus::Done);
        self.refresh_side_popup();
        let Some(conversation_id) = s.conversation_id else {
            self.status_banner = "Daemon restarted: session lost".to_string();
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
            automated: false,
        };
        self.open_conversation_impl(&summary, true);
        self.lost_reopen = Some((summary, 1));
        self.status_banner = "Daemon restarted, reconnecting session...".to_string();
    }

    pub fn handle_stream_signal(&mut self, signal: StreamSignal) {
        self.apply_stream_signal(signal);
        self.settle_composer_mode();
    }

    fn apply_stream_signal(&mut self, signal: StreamSignal) {
        match signal {
            StreamSignal::Connected { session_id } => {
                if self.is_active_stream(&session_id) {
                    // Sent on every (re)connection.
                    self.fetch_browser_status();
                    if !self.daemon_online {
                        self.fetch_health();
                    }
                }
            }
            StreamSignal::Reconnecting { session_id, reason } => {
                if self.is_active_stream(&session_id) {
                    self.daemon_online = false;
                    self.status_banner = format!("Reconnecting... ({reason})");
                }
            }
            StreamSignal::SessionLost { session_id } => {
                if self.is_active_stream(&session_id) {
                    self.reopen_lost_session();
                    self.fetch_health();
                }
            }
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
                // Not chat activity: leave the view where it is.
                if let StreamEventPayload::BrowserStatus { browser } = &event.event {
                    self.on_browser_status(&session_id, browser.clone());
                    self.refresh_options_popup();
                    return;
                }
                if let StreamEventPayload::TurnComplete {
                    context_window: Some(w),
                    ..
                } = &event.event
                {
                    let key = self.context_window_key();
                    self.context_windows.insert(key, *w);
                }
                if let StreamEventPayload::SessionSettings {
                    model,
                    effort,
                    effort_pending,
                } = &event.event
                {
                    self.on_session_settings(model.clone(), *effort, *effort_pending);
                    return;
                }
                let prev_running = self.running_activity_count();
                let refresh_convs = apply_stream_event(
                    &mut self.messages,
                    self.active_session.as_mut(),
                    &mut self.start_new_assistant,
                    &event,
                );
                self.sync_activity_state(prev_running);
                self.auto_scroll = true;
                if matches!(event.event, StreamEventPayload::UserMessage { .. }) {
                    record_user_seq(&self.messages, &mut self.msg_seq, &event);
                    self.remap_checkpoints();
                }
                if let StreamEventPayload::Rewound {
                    seq,
                    conversation_rewound,
                } = event.event
                {
                    self.on_rewound_event(seq, conversation_rewound);
                }
                if matches!(event.event, StreamEventPayload::QueueUpdated { .. }) {
                    self.refresh_queue_popup();
                }
                if matches!(
                    event.event,
                    StreamEventPayload::SideStarted { .. }
                        | StreamEventPayload::SideProgress { .. }
                        | StreamEventPayload::SideFinished { .. }
                ) {
                    self.refresh_side_popup();
                }
                self.handle_handoff_event(&event.event);
                match &event.event {
                    StreamEventPayload::Rewound { .. } => self.clear_question(),
                    StreamEventPayload::UserQuestion {
                        request_id,
                        question,
                        options,
                        multi_select,
                        question_index,
                        question_total,
                    } => self.on_user_question(
                        &session_id,
                        request_id.clone(),
                        question.clone(),
                        options.clone().unwrap_or_default(),
                        *multi_select,
                        *question_index,
                        *question_total,
                    ),
                    StreamEventPayload::ApprovalRequested {
                        request_id,
                        action,
                        details,
                        tool,
                        session_grantable,
                        preview,
                    } => self.on_approval_requested(PendingApproval {
                        session_id: session_id.clone(),
                        request_id: request_id.clone(),
                        action: action.clone(),
                        details: details.clone(),
                        tool: tool.clone(),
                        session_grantable: *session_grantable,
                        preview: preview.clone(),
                        hidden: false,
                        sending: false,
                        error: None,
                    }),
                    StreamEventPayload::McpRequestResolved {
                        request_id,
                        outcome,
                        ..
                    } => {
                        self.on_approval_resolved(request_id, outcome.as_deref());
                        self.on_question_resolved(request_id);
                    }
                    _ => {}
                }
                if let StreamEventPayload::Error { ref message } = event.event {
                    self.status_banner = format!("Agent error: {message}");
                }
                if refresh_convs {
                    self.status_banner = "Turn complete".to_string();
                    self.fetch_conversations();
                    self.fetch_checkpoints();
                }
            }
            StreamSignal::Disconnected { session_id, reason } => {
                let is_active = self
                    .active_session
                    .as_ref()
                    .map(|s| s.session_id == session_id)
                    .unwrap_or(false);
                if is_active {
                    self.status_banner = format!("Stream disconnected: {reason}");
                    self.clear_question();
                    self.reset_browser();
                    if let Some(ref mut s) = self.active_session {
                        s.status = SessionStatus::Idle;
                        crate::side_agent::fail_running_sides(&mut s.side_agents);
                    }
                    settle_running_tool_calls(&mut self.messages, ToolStatus::Done);
                    self.refresh_side_popup();
                }
            }
        }
    }

    fn is_active_stream(&self, session_id: &str) -> bool {
        self.active_session
            .as_ref()
            .is_some_and(|s| s.session_id == session_id)
    }

    pub fn handle_mouse(&mut self, mouse: MouseEvent) {
        self.apply_mouse(mouse);
        self.settle_composer_mode();
    }

    fn apply_mouse(&mut self, mouse: MouseEvent) {
        let pos = Position::new(mouse.column, mouse.row);
        let wheel = match mouse.kind {
            MouseEventKind::ScrollDown => Some(1),
            MouseEventKind::ScrollUp => Some(-1),
            _ => None,
        };

        // If a modal is open, handle click-outside to close and scroll inside modal
        if self.modal.is_some() {
            self.drag = None;
            let inside = self.layout.modal.is_none_or(|r| r.contains(pos));
            if let Some(dir) = wheel {
                if inside {
                    self.scroll_modal(dir);
                }
            } else if mouse.kind == MouseEventKind::Down(MouseButton::Left)
                && inside
                && matches!(self.modal, Some(Modal::Handoff(_)))
            {
                self.click_handoff(pos);
            } else if mouse.kind == MouseEventKind::Down(MouseButton::Left) && !inside {
                let mut closed_remote = false;
                match self.modal.take() {
                    Some(Modal::Handoff(m)) => self.cancel_handoff(&m),
                    Some(Modal::Approval(m)) => self.hide_approval(&m.request_id),
                    Some(Modal::Question(_)) => self.question_hidden = true,
                    Some(Modal::Remote(_)) => closed_remote = true,
                    _ => {}
                }
                self.modal = None;
                if closed_remote {
                    self.sync_remote_polling();
                }
            }
            return;
        }

        if let Some(dir) = wheel {
            self.scroll_under(pos, dir);
            return;
        }

        // Ctrl+click only follows links: selection and collapsibles stay as they are.
        if mouse.kind == MouseEventKind::Down(MouseButton::Left)
            && mouse.modifiers.contains(KeyModifiers::CONTROL)
            && self.layout.chat.contains(pos)
            && !(self.slash_active() && self.slash_area.contains(pos))
            && !(self.activity_panel_open && self.activity_area.contains(pos))
        {
            self.drag = None;
            if let Some(url) = self.link_under(pos) {
                self.open_link(&url);
            }
            return;
        }

        match mouse.kind {
            // The autocomplete overlays the chat: its clicks must not reach it.
            MouseEventKind::Down(MouseButton::Left)
                if self.slash_active() && self.slash_area.contains(pos) => {}
            MouseEventKind::Down(MouseButton::Left) => {
                self.drag = None;
                self.selection = None;
                if self.layout.session_agent.contains(pos) {
                    self.open_subscription_change();
                } else if self.layout.session_bar.contains(pos) {
                    if self.active_session.is_some() {
                        self.open_model_picker();
                    }
                } else if self.layout.header.contains(pos) {
                    self.fetch_system();
                    self.modal = Some(Modal::SystemDetail);
                } else if self.layout.chat.contains(pos) {
                    if let Some(at) = self.chat_point(pos) {
                        self.selection = Some(Selection::new(at));
                        self.drag = Some(Drag::Chat);
                    }
                } else if self.layout.composer.contains(pos) {
                    self.press_composer(pos);
                }
            }
            MouseEventKind::Drag(MouseButton::Left) => self.drag_to(pos),
            MouseEventKind::Up(MouseButton::Left) => self.release_drag(),
            _ => {}
        }
    }

    /// Destination of the transcript link drawn at `pos` (no clamping).
    fn link_under(&self, pos: Position) -> Option<String> {
        let area = self.layout.chat;
        let col = pos.x.checked_sub(area.x + 1)?;
        let row = self.chat_scroll + pos.y.checked_sub(area.y)? as usize;
        self.chat_text
            .link_at(Point { row, col })
            .map(str::to_string)
    }

    fn open_link(&mut self, url: &str) {
        use crate::links::LinkTarget;
        let cwd = self.active_cwd();
        match crate::links::classify(url, Some(&cwd)) {
            LinkTarget::Uri(uri) => self.open_external(&uri, "Opened"),
            LinkTarget::Markdown(path) => {
                let root = self.active_label_path();
                let project = std::path::Path::new(&root)
                    .file_name()
                    .and_then(|n| n.to_str())
                    .filter(|_| self.projects_root.as_deref() != Some(root.as_str()))
                    .map(str::to_string);
                let client = self.client.clone();
                let tx = self.action_tx.clone();
                self.status_banner = "Opening in Obsidian...".to_string();
                tokio::spawn(async move {
                    let result = client
                        .open_in_obsidian(&path, project.as_deref())
                        .await
                        .map_err(|e| e.to_string());
                    let _ = tx.send(AppAction::ObsidianOpened(result));
                });
            }
            LinkTarget::Blocked => {
                let shown: String = url.chars().filter(|c| !c.is_control()).collect();
                self.status_banner = format!("Unsupported link blocked: {shown}");
            }
        }
    }

    /// Opens a URI, or copies it when it cannot be opened from here.
    fn open_external(&mut self, uri: &str, done: &str) {
        let reason = if !matches!(
            crate::links::classify(uri, None),
            crate::links::LinkTarget::Uri(_)
        ) {
            self.status_banner = "Unsupported link blocked".to_string();
            return;
        } else if self.over_ssh {
            "SSH session".to_string()
        } else {
            match (self.link_opener)(uri) {
                Ok(()) => {
                    self.status_banner = format!("{done} {uri}");
                    return;
                }
                Err(err) => format!("open failed: {err}"),
            }
        };
        let copied = match (self.clipboard_writer)(uri) {
            Ok(()) => "copied",
            Err(_) => "copy failed",
        };
        self.status_banner = format!("{uri} ({reason}, {copied})");
    }

    /// Transcript cell under a screen position, clamped to the chat text area.
    fn chat_point(&self, pos: Position) -> Option<Point> {
        let area = self.layout.chat;
        let rows = self.chat_text.rows();
        if rows == 0 || area.height == 0 {
            return None;
        }
        let y = pos.y.clamp(area.y, area.bottom() - 1) - area.y;
        let col = pos.x.saturating_sub(area.x + 1);
        Some(Point {
            row: (self.chat_scroll + y as usize).min(rows - 1),
            col: col.min(self.chat_text.width().saturating_sub(1)),
        })
    }

    fn press_composer(&mut self, pos: Position) {
        self.composer_mode = ComposerMode::Insert;
        self.pending_key = None;
        self.composer_anchor = None;
        let index = crate::ui::composer_index_at(self, pos.x, pos.y);
        self.composer_cursor = index;
        self.pin_composer(self.composer_scroll);
        self.drag = Some(Drag::Composer(index));
    }

    fn pin_composer(&mut self, scroll: usize) {
        self.composer_scroll = scroll;
        self.composer_pin = Some(ComposerPin {
            scroll,
            cursor: self.composer_cursor,
            len: self.composer.len(),
        });
    }

    fn scroll_chat(&mut self, delta: isize) {
        self.chat_scroll = self
            .chat_scroll
            .saturating_add_signed(delta)
            .min(self.chat_max_scroll);
        self.auto_scroll = delta > 0 && self.chat_scroll >= self.chat_max_scroll;
    }

    fn drag_to(&mut self, pos: Position) {
        match self.drag {
            Some(Drag::Chat) => {
                let area = self.layout.chat;
                if pos.y <= area.y {
                    self.scroll_chat(-1);
                } else if pos.y >= area.bottom() {
                    self.scroll_chat(1);
                }
                let Some(at) = self.chat_point(pos) else {
                    return;
                };
                let Some(sel) = self.selection.as_mut() else {
                    return;
                };
                sel.dragged |= at != sel.anchor;
                sel.head = at;
                if sel.dragged {
                    let (start, end) = sel.range();
                    sel.text = self.chat_text.extract(start, end);
                }
            }
            Some(Drag::Composer(anchor)) => {
                let area = self.layout.composer;
                let mut scroll = self.composer_scroll;
                if pos.y <= area.y {
                    scroll = scroll.saturating_sub(1);
                } else if pos.y + 1 >= area.bottom() {
                    scroll = (scroll + 1).min(self.composer_max_scroll);
                }
                self.composer_scroll = scroll;
                let index = crate::ui::composer_index_at(self, pos.x, pos.y);
                let len = self.composer.chars().count();
                // Both end cells are part of the selection, as in the chat.
                if index == anchor {
                    self.composer_anchor = None;
                    self.composer_cursor = index;
                } else if index > anchor {
                    self.composer_anchor = Some(anchor);
                    self.composer_cursor = (index + 1).min(len);
                } else {
                    self.composer_anchor = Some((anchor + 1).min(len));
                    self.composer_cursor = index;
                }
                self.pin_composer(scroll);
            }
            None => {}
        }
    }

    fn release_drag(&mut self) {
        let text = match self.drag.take() {
            Some(Drag::Chat) => match &self.selection {
                Some(sel) if sel.dragged => sel.text.clone(),
                _ => {
                    let row = self.selection.take().map(|sel| sel.anchor.row);
                    if let Some(id) = self
                        .side_header_rows
                        .iter()
                        .find(|(r, _)| Some(*r) == row)
                        .map(|(_, id)| id.clone())
                    {
                        self.toggle_side_card(&id);
                        // Keep the clicked header where it is.
                        self.auto_scroll = false;
                    }
                    return;
                }
            },
            Some(Drag::Composer(_)) => match self.composer_selection() {
                Some((s, e)) => self.composer.chars().skip(s).take(e - s).collect(),
                None => return,
            },
            None => return,
        };
        if text.is_empty() {
            return;
        }
        self.status_banner = match (self.clipboard_writer)(&text) {
            Ok(()) => format!("Copied selection ({} chars)", text.chars().count()),
            Err(err) => format!("Copy failed: {err}"),
        };
    }

    /// Wheel without a modal: scrolls what is under the pointer.
    fn scroll_under(&mut self, pos: Position, dir: isize) {
        if self.slash_area.contains(pos) && self.slash_active() {
            let count: usize = self.slash_entries().iter().map(|g| g.entries.len()).sum();
            self.slash_selected = self
                .slash_selected
                .saturating_add_signed(dir)
                .min(count.saturating_sub(1));
        } else if self.activity_panel_open && self.activity_area.contains(pos) {
            self.activity_selected = self
                .activity_selected
                .saturating_add_signed(dir)
                .min(self.activity_count().saturating_sub(1));
        } else if self.layout.chat.contains(pos) {
            self.scroll_chat(3 * dir);
        } else if self.layout.composer.contains(pos) && self.composer_max_scroll > 0 {
            let scroll = self.composer_scroll.saturating_add_signed(dir);
            self.pin_composer(scroll.min(self.composer_max_scroll));
        }
    }

    fn scroll_modal(&mut self, dir: isize) {
        let code = if dir > 0 { KeyCode::Down } else { KeyCode::Up };
        let arrow = KeyEvent::new(code, KeyModifiers::NONE);
        match self.modal {
            Some(Modal::Help | Modal::SystemDetail) => {
                self.modal_scroll = self.modal_scroll.saturating_add_signed(dir);
            }
            Some(Modal::SideDiff(ref mut m)) => {
                m.scroll = m.scroll.saturating_add_signed(dir);
            }
            // The wheel only moves the model list.
            Some(Modal::Handoff(ref m)) if !m.list_open => {}
            Some(Modal::Question(ref m)) if m.typing.is_some() => {}
            Some(
                Modal::Popup(_)
                | Modal::Question(_)
                | Modal::Approval(_)
                | Modal::NewChat(_)
                | Modal::ModelPicker(_)
                | Modal::Handoff(_)
                | Modal::Browse(_)
                | Modal::Schedules(_),
            ) => self.handle_modal_key(arrow),
            _ => {}
        }
    }

    pub fn handle_key(&mut self, key: KeyEvent) {
        let is_history_step = self.modal.is_none() && undo_direction(key).is_some();
        let before = self.undo_snapshot();
        self.apply_key(key);
        if !is_history_step {
            self.record_undo(before);
        }
        self.settle_composer_mode();
    }

    fn apply_key(&mut self, key: KeyEvent) {
        self.sync_question();
        // Global Ctrl+C: cancel active turn if running, otherwise quit
        if key.modifiers.contains(KeyModifiers::CONTROL) && key.code == KeyCode::Char('c') {
            self.pending_key = None;
            self.alt_pending_key = None;
            if self
                .active_session
                .as_ref()
                .map(|s| s.status == SessionStatus::Running)
                .unwrap_or(false)
            {
                self.cancel_active_turn();
            } else {
                self.should_quit = true;
            }
            return;
        }

        // Global Alt+w / Alt+W: stop browser control even while a modal is open.
        if is_alt_lower(key, 'w') || is_alt_upper(key, 'W') {
            self.pending_key = None;
            self.alt_pending_key = None;
            self.stop_browser();
            return;
        }

        if self.modal.is_some() {
            self.pending_key = None;
            self.alt_pending_key = None;
            self.handle_modal_key(key);
            return;
        }

        // Alt+M toggles mouse capture from any composer mode.
        if is_alt_upper(key, 'M') {
            self.alt_pending_key = None;
            self.toggle_mouse_capture();
            return;
        }

        // Global Ctrl+V: paste an image or text from the clipboard into the composer
        if key.modifiers.contains(KeyModifiers::CONTROL) && key.code == KeyCode::Char('v') {
            self.alt_pending_key = None;
            self.paste_from_clipboard();
            return;
        }

        // Global Alt+e: open the chat switcher from any composer mode
        if key.modifiers.contains(KeyModifiers::ALT)
            && matches!(key.code, KeyCode::Char('e') | KeyCode::Char('E'))
        {
            self.pending_key = None;
            self.alt_pending_key = None;
            self.open_chats_popup();
            return;
        }

        // Global Alt+a: toggle unified Activity panel from any composer mode
        if key.modifiers.contains(KeyModifiers::ALT)
            && matches!(key.code, KeyCode::Char('a') | KeyCode::Char('A'))
        {
            self.pending_key = None;
            self.alt_pending_key = None;
            self.toggle_activity_panel();
            return;
        }

        // Global Alt+s: open System/Settings modal from any composer mode (Desktop parity).
        if is_alt_lower(key, 's') {
            self.pending_key = None;
            self.alt_pending_key = None;
            self.open_system_modal();
            return;
        }

        // "Continued in a new chat" notice: Alt+o opens the new session.
        if key.modifiers.contains(KeyModifiers::ALT)
            && matches!(key.code, KeyCode::Char('o' | 'O'))
            && let Some(target) = self.handoff_continued.take()
        {
            self.pending_key = None;
            self.alt_pending_key = None;
            self.switch_to_handoff_session(target);
            return;
        }

        // Handoff banner: Alt+h continues in a fresh chat (or, after a failure, offers the
        // quick carry-over), Alt+d dismisses it.
        if (self.handoff_suggestion.is_some()
            || self.handoff_continued.is_some()
            || self.handoff_retry.is_some())
            && key.modifiers.contains(KeyModifiers::ALT)
            && let KeyCode::Char(c) = key.code
        {
            match c.to_ascii_lowercase() {
                'h' if self.handoff_retry.is_some() => {
                    self.pending_key = None;
                    self.alt_pending_key = None;
                    self.reopen_handoff_as_quick();
                    return;
                }
                'h' if self.handoff_suggestion.is_some() => {
                    self.pending_key = None;
                    self.alt_pending_key = None;
                    self.open_handoff();
                    return;
                }
                'd' => {
                    self.pending_key = None;
                    self.alt_pending_key = None;
                    self.handoff_suggestion = None;
                    self.handoff_continued = None;
                    self.handoff_retry = None;
                    return;
                }
                _ => {}
            }
        }

        if key.code == KeyCode::Esc {
            self.handle_escape(key);
            return;
        }

        // Plain PgUp/PgDn scroll the chat in every mode.
        if !key.modifiers.contains(KeyModifiers::ALT) {
            match key.code {
                KeyCode::PageUp => {
                    self.scroll_chat_keys(-24);
                    return;
                }
                KeyCode::PageDown => {
                    self.scroll_chat_keys(24);
                    return;
                }
                _ => {}
            }
        }

        if self.activity_panel_open && self.handle_activity_key(key) {
            return;
        }

        self.handle_composer_key(key);
    }

    /// Esc closes what is on top, then leaves INSERT (vim) or drops selections.
    fn handle_escape(&mut self, key: KeyEvent) {
        self.alt_pending_key = None;
        if self.handle_slash_key(key) {
            return;
        }
        if self.activity_panel_open {
            self.activity_panel_open = false;
            return;
        }
        self.selection = None;
        self.composer_anchor = None;
        if self.vim_mode && self.composer_mode == ComposerMode::Insert {
            self.composer_mode = ComposerMode::Normal;
            self.clamp_normal_cursor();
            return;
        }
        // In NORMAL a pending operator is cancelled on its own.
        if self.pending_key.take().is_none() {
            self.item_cursor = None;
        }
    }

    /// Keys the open Activity panel takes over; everything else reaches the composer.
    fn handle_activity_key(&mut self, key: KeyEvent) -> bool {
        let len = self.activity_count();
        if len == 0 {
            self.activity_panel_open = false;
            return false;
        }
        if key.modifiers != KeyModifiers::NONE {
            return false;
        }
        match key.code {
            KeyCode::Down => {
                self.activity_selected = (self.activity_selected + 1).min(len - 1);
            }
            KeyCode::Up => {
                self.activity_selected = self.activity_selected.saturating_sub(1);
            }
            // With a draft in the composer, Enter sends it and Space types.
            KeyCode::Enter | KeyCode::Char(' ')
                if self.composer.is_empty() && self.pending_images.is_empty() =>
            {
                self.toggle_selected_activity_row();
            }
            _ => return false,
        }
        true
    }

    fn scroll_chat_keys(&mut self, delta: isize) {
        self.auto_scroll = false;
        self.chat_scroll = self.chat_scroll.saturating_add_signed(delta);
    }

    fn undo_snapshot(&self) -> (u64, String, usize) {
        (
            self.composer_undo.epoch,
            self.composer.clone(),
            self.composer_cursor,
        )
    }

    /// Stores the pre-edit snapshot when the text changed without being sent.
    fn record_undo(&mut self, (epoch, text, cursor): (u64, String, usize)) {
        if epoch != self.composer_undo.epoch || text == self.composer {
            return;
        }
        UndoHistory::push(&mut self.composer_undo.undo, (text, cursor));
        self.composer_undo.redo.clear();
    }

    fn step_undo(&mut self, redo: bool) {
        let history = &mut self.composer_undo;
        let (from, to) = if redo {
            (&mut history.redo, &mut history.undo)
        } else {
            (&mut history.undo, &mut history.redo)
        };
        let Some((text, cursor)) = from.pop() else {
            return;
        };
        let current = std::mem::replace(&mut self.composer, text);
        UndoHistory::push(to, (current, self.composer_cursor));
        self.composer_cursor = cursor;
        self.composer_anchor = None;
        self.slash_dismissed_for = None;
        self.reset_composer_history_browse();
    }

    fn reset_item_state(&mut self) {
        self.toggled_items.clear();
        self.item_cursor = None;
        self.reveal_item_cursor = false;
    }

    pub fn running_activity_count(&self) -> usize {
        self.active_session
            .as_ref()
            .map(|s| {
                s.subagents
                    .iter()
                    .filter(|a| a.status == SubagentStatus::Running)
                    .count()
            })
            .unwrap_or(0)
    }

    fn activity_count(&self) -> usize {
        self.active_session
            .as_ref()
            .map(|s| s.subagents.len())
            .unwrap_or(0)
    }

    fn reset_activity_state(&mut self) {
        self.activity_panel_open = false;
        self.activity_selected = 0;
        self.activity_expanded_ids.clear();
    }

    pub fn sync_activity_state(&mut self, prev_running: usize) {
        let len = self.activity_count();
        let now_running = self.running_activity_count();
        if len == 0 {
            self.reset_activity_state();
            return;
        }
        if prev_running > 0 && now_running == 0 {
            self.activity_panel_open = false;
        }
        self.activity_selected = self.activity_selected.min(len - 1);
    }

    pub fn toggle_activity_panel(&mut self) {
        let len = self.activity_count();
        if len == 0 {
            self.activity_panel_open = false;
            return;
        }
        self.activity_panel_open = !self.activity_panel_open;
        self.activity_selected = self.activity_selected.min(len - 1);
    }

    fn toggle_selected_activity_row(&mut self) {
        let Some(id) = self
            .active_session
            .as_ref()
            .and_then(|s| s.subagents.get(self.activity_selected))
            .map(|a| a.id.clone())
        else {
            return;
        };
        if !self.activity_expanded_ids.remove(&id) {
            self.activity_expanded_ids.insert(id);
        }
    }

    /// Collapsible items in timeline order: tool/thinking rows and side cards.
    fn chat_items(&self) -> Vec<crate::items::ItemKey> {
        use crate::items::ItemKey;
        let mut items = crate::items::collapsible_items(&self.messages);
        let Some(s) = self.active_session.as_ref() else {
            return items;
        };
        let position = |key: &ItemKey| {
            self.messages
                .iter()
                .position(|m| m.id == key.msg_id)
                .unwrap_or(self.messages.len())
        };
        for entry in &s.side_agents.entries {
            let after = entry.after_message_count.min(self.messages.len());
            let at = items
                .iter()
                .position(|key| !key.is_side() && position(key) >= after)
                .unwrap_or(items.len());
            items.insert(at, ItemKey::side(&entry.info.id));
        }
        items
    }

    fn toggle_side_card(&mut self, id: &str) {
        let status = self
            .active_session
            .as_ref()
            .and_then(|s| s.side_agents.entries.iter().find(|e| e.info.id == id))
            .map(|e| e.info.status);
        if let Some(status) = status {
            self.side_collapse.toggle(id, status);
        }
    }

    fn move_item_cursor(&mut self, forward: bool) {
        let items = self.chat_items();
        self.item_cursor = crate::items::step_cursor(&items, self.item_cursor.as_ref(), forward);
        self.reveal_item_cursor = true;
        if self.item_cursor.is_none() {
            self.status_banner = "Nothing to expand yet".to_string();
        }
    }

    /// Toggles the selected item; returns false when nothing is selected.
    fn toggle_selected_item(&mut self) -> bool {
        let Some(key) = self.item_cursor.clone() else {
            return false;
        };
        if !self.chat_items().contains(&key) {
            self.item_cursor = None;
            return false;
        }
        if key.is_side() {
            self.toggle_side_card(&key.msg_id);
        } else if !self.toggled_items.remove(&key) {
            self.toggled_items.insert(key);
        }
        self.reveal_item_cursor = true;
        true
    }

    fn handle_composer_key(&mut self, key: KeyEvent) {
        if self.handle_alt_key(key) {
            self.pending_key = None;
            return;
        }
        match self.composer_mode {
            ComposerMode::Insert => self.handle_composer_insert_key(key),
            ComposerMode::Normal => self.handle_composer_normal_key(key),
        }
    }

    fn refresh_all(&mut self) {
        self.status_banner = "Refreshing...".to_string();
        self.fetch_conversations();
        self.fetch_quota(true);
        self.fetch_system();
    }

    fn toggle_details(&mut self) {
        self.show_details = !self.show_details;
        self.toggled_items.clear();
    }

    fn toggle_mouse_capture(&mut self) {
        self.mouse_captured = !self.mouse_captured;
        self.status_banner = if self.mouse_captured {
            "Mouse capture ON (drag to select and copy)".to_string()
        } else {
            "Mouse capture OFF (free text selection enabled — press Alt+M to restore)".to_string()
        };
    }

    fn open_system_modal(&mut self) {
        self.fetch_system();
        self.modal = Some(Modal::SystemDetail);
    }

    fn trigger_quick_reply(&mut self, digit: char) {
        if self.current_question().is_some() {
            // A structured question owns the digit keys; never fall through.
            if self.modal.is_none() {
                self.open_question_modal();
            }
            return;
        }
        let idx = (digit as u8 - b'1') as usize;
        if let Some(opt) = self.latest_question_options().and_then(|o| o.get(idx)) {
            let value = opt.value.clone();
            self.send_text_message(value);
        }
    }

    /// Handles the `Alt+` shortcuts, identical in INSERT and NORMAL mode.
    /// Returns true when the key was consumed.
    fn handle_alt_key(&mut self, key: KeyEvent) -> bool {
        if self.alt_pending_key.take() == Some('g')
            && (is_alt_lower(key, 'g')
                || (key.code == KeyCode::Char('g')
                    && !key.modifiers.intersects(
                        KeyModifiers::CONTROL | KeyModifiers::ALT | KeyModifiers::SHIFT,
                    )))
        {
            self.auto_scroll = false;
            self.chat_scroll = 0;
            return true;
        }

        if !is_alt(key.modifiers) {
            return false;
        }

        if is_alt_lower(key, 'i') {
            self.cycle_effort();
            return true;
        }
        if is_alt_lower(key, 'g') {
            self.alt_pending_key = Some('g');
            return true;
        }
        if is_alt_upper(key, 'G') {
            self.auto_scroll = true;
            return true;
        }
        if is_alt_upper(key, 'N') {
            self.open_new_chat_modal();
            return true;
        }
        if is_alt_lower(key, 'n') {
            self.start_default_draft();
            return true;
        }
        if is_alt_lower(key, 'm') {
            self.open_model_picker();
            return true;
        }
        if is_alt_upper(key, 'Y') {
            self.yank_last_code_block();
            return true;
        }
        if is_alt_lower(key, 'y') {
            self.yank_last_assistant_message();
            return true;
        }
        if is_alt_upper(key, 'S') {
            if self.can_queue() {
                self.send_now_parallel();
            } else {
                self.open_system_modal();
            }
            return true;
        }
        if is_alt_upper(key, 'I') {
            if self.can_queue() {
                self.interrupt_and_send_now();
            } else {
                self.status_banner = "No running turn to interrupt".to_string();
            }
            return true;
        }
        if is_alt_upper(key, 'P') {
            self.open_approval_modal();
            return true;
        }
        if is_alt_upper(key, 'Q') {
            if self.current_question().is_some() {
                self.open_question_modal();
            }
            return true;
        }
        if key.code == KeyCode::Char('?')
            || (key.code == KeyCode::Char('/') && key.modifiers.contains(KeyModifiers::SHIFT))
        {
            self.modal = Some(Modal::Help);
            return true;
        }

        match key.code {
            KeyCode::Char('j') | KeyCode::Down => {
                self.auto_scroll = false;
                self.chat_scroll = self.chat_scroll.saturating_add(2);
            }
            KeyCode::Char('k') | KeyCode::Up => {
                self.auto_scroll = false;
                self.chat_scroll = self.chat_scroll.saturating_sub(2);
            }
            KeyCode::Char('d') => {
                self.auto_scroll = false;
                self.chat_scroll = self.chat_scroll.saturating_add(12);
            }
            KeyCode::Char('u') => {
                self.auto_scroll = false;
                self.chat_scroll = self.chat_scroll.saturating_sub(12);
            }
            KeyCode::PageDown | KeyCode::Char('f') => {
                self.auto_scroll = false;
                self.chat_scroll = self.chat_scroll.saturating_add(24);
            }
            KeyCode::PageUp => {
                self.auto_scroll = false;
                self.chat_scroll = self.chat_scroll.saturating_sub(24);
            }
            KeyCode::Home => {
                self.auto_scroll = false;
                self.chat_scroll = 0;
            }
            KeyCode::End => {
                self.auto_scroll = true;
            }
            KeyCode::Char(']') => self.move_item_cursor(true),
            KeyCode::Char('[') => self.move_item_cursor(false),
            KeyCode::Char('b') | KeyCode::Char('/') => self.open_chats_popup(),
            KeyCode::Char('p') => self.toggle_activity_panel(),
            KeyCode::Char('v') => {
                if !self.toggle_selected_item() {
                    self.status_banner = "Select an item first (Alt+[ / Alt+])".to_string();
                }
            }
            KeyCode::Char('t') => self.toggle_details(),
            KeyCode::Char('r') => self.refresh_all(),
            KeyCode::Char('c') => self.toggle_claude_chrome(),
            KeyCode::Char('x') => self.cancel_active_turn(),
            KeyCode::Char(d)
                if ('1'..='9').contains(&d) && !key.modifiers.contains(KeyModifiers::SHIFT) =>
            {
                self.trigger_quick_reply(d);
            }
            _ => return false,
        }
        true
    }

    fn handle_composer_insert_key(&mut self, key: KeyEvent) {
        if self.handle_slash_key(key) {
            return;
        }
        let before = self.composer.clone();
        let history_before = self.composer_history_index;
        self.handle_composer_insert_key_inner(key);
        if self.composer != before {
            self.slash_selected = 0;
            self.slash_dismissed_for = None;
            let is_history_nav = key.modifiers == KeyModifiers::NONE
                && matches!(key.code, KeyCode::Up | KeyCode::Down)
                && (history_before != self.composer_history_index
                    || self.composer_history_index.is_some());
            if !is_history_nav {
                self.reset_composer_history_browse();
            }
        }
    }

    fn handle_composer_insert_key_inner(&mut self, key: KeyEvent) {
        if let Some(redo) = undo_direction(key) {
            self.step_undo(redo);
            return;
        }
        if key.modifiers == KeyModifiers::CONTROL && key.code == KeyCode::Char('a') {
            self.composer_anchor = Some(0);
            self.composer_cursor = self.composer.chars().count();
            return;
        }
        if self.handle_composer_edit_key(key) {
            return;
        }
        match (key.code, key.modifiers) {
            (KeyCode::Char('s'), m) if m.contains(KeyModifiers::CONTROL) => {
                self.send_composer_message();
            }
            (KeyCode::Char('w'), m) if m.contains(KeyModifiers::CONTROL) => {
                self.delete_word_before_cursor();
            }
            (KeyCode::Char('u'), m) if m.contains(KeyModifiers::CONTROL) => {
                let byte_idx = char_to_byte_idx(&self.composer, self.composer_cursor);
                self.composer.drain(..byte_idx);
                self.composer_cursor = 0;
            }
            // Ctrl+Enter runs in a parallel side agent without interrupting the main turn.
            (KeyCode::Enter, m) if m.contains(KeyModifiers::CONTROL) => {
                if self.can_queue() {
                    self.send_now_parallel();
                }
            }
            (KeyCode::Up, _) => self.move_composer_line(-1),
            (KeyCode::Down, _) => self.move_composer_line(1),
            (KeyCode::Enter, m)
                if m.contains(KeyModifiers::ALT) || m.contains(KeyModifiers::SHIFT) =>
            {
                self.insert_composer_char('\n');
            }
            // Ctrl+J is LF: a newline that works in every terminal.
            (KeyCode::Char('j'), m) if m.contains(KeyModifiers::CONTROL) => {
                self.insert_composer_char('\n');
            }
            (KeyCode::Enter, _) => {
                self.send_composer_message();
            }
            (KeyCode::Left, _) => {
                self.composer_cursor = self.composer_cursor.saturating_sub(1);
            }
            (KeyCode::Right, _) => {
                let len = self.composer.chars().count();
                self.composer_cursor = (self.composer_cursor + 1).min(len);
            }
            (KeyCode::Home, _) => self.composer_cursor = 0,
            (KeyCode::End, _) => self.composer_cursor = self.composer.chars().count(),
            (KeyCode::Char('x'), m) if m.contains(KeyModifiers::CONTROL) => {
                if let Some((removed, _)) = self.pending_images.pop() {
                    self.status_banner = format!("Removed {}", removed.name);
                }
            }
            (KeyCode::Backspace, _) => {
                if self.composer_cursor > 0 {
                    self.composer_cursor -= 1;
                    let byte_idx = char_to_byte_idx(&self.composer, self.composer_cursor);
                    self.composer.remove(byte_idx);
                } else if self.composer.is_empty()
                    && let Some((removed, _)) = self.pending_images.pop()
                {
                    self.status_banner = format!("Removed {}", removed.name);
                }
            }
            (KeyCode::Delete, _) => {
                let len = self.composer.chars().count();
                if self.composer_cursor < len {
                    let byte_idx = char_to_byte_idx(&self.composer, self.composer_cursor);
                    self.composer.remove(byte_idx);
                }
            }
            (KeyCode::Char(c), m)
                if !m.contains(KeyModifiers::CONTROL) && !m.contains(KeyModifiers::ALT) =>
            {
                self.insert_composer_char(c);
            }
            _ => {}
        }
    }

    fn handle_composer_normal_key(&mut self, key: KeyEvent) {
        let before = self.composer.clone();
        self.handle_composer_normal_key_inner(key);
        if self.composer != before {
            self.reset_composer_history_browse();
        }
    }

    fn handle_composer_normal_key_inner(&mut self, key: KeyEvent) {
        self.composer_anchor = None;
        if let Some(p) = self.pending_key.take() {
            match (p, key.code) {
                ('d', KeyCode::Char('d')) => {
                    self.delete_current_line();
                    return;
                }
                ('y', KeyCode::Char('y')) => {
                    let (s, e) = self.current_line_bounds();
                    let line: String = self.composer.chars().skip(s).take(e - s).collect();
                    self.yank_register = Some(line);
                    return;
                }
                ('g', KeyCode::Char('g')) => {
                    self.composer_cursor = 0;
                    return;
                }
                _ => {}
            }
        }

        let len = self.composer.chars().count();
        match (key.code, key.modifiers) {
            (KeyCode::Char('g'), KeyModifiers::NONE) => {
                self.pending_key = Some('g');
            }
            (KeyCode::Char('G'), _) => {
                self.composer_cursor = line_bounds(&self.composer, len).0;
            }
            (KeyCode::Char('j'), KeyModifiers::NONE) | (KeyCode::Down, _) => {
                self.move_composer_line(1);
                self.clamp_normal_cursor();
            }
            (KeyCode::Char('k'), KeyModifiers::NONE) | (KeyCode::Up, _) => {
                self.move_composer_line(-1);
                self.clamp_normal_cursor();
            }
            (KeyCode::Char('i'), KeyModifiers::NONE) => {
                self.composer_mode = ComposerMode::Insert;
            }
            (KeyCode::Char('a'), KeyModifiers::NONE) => {
                self.composer_cursor = (self.composer_cursor + 1).min(len);
                self.composer_mode = ComposerMode::Insert;
            }
            (KeyCode::Char('I'), _) => {
                self.composer_cursor = 0;
                self.composer_mode = ComposerMode::Insert;
            }
            (KeyCode::Char('A'), _) => {
                self.composer_cursor = len;
                self.composer_mode = ComposerMode::Insert;
            }
            (KeyCode::Char('o'), KeyModifiers::NONE) => {
                let (_, e) = self.current_line_bounds();
                let b = char_to_byte_idx(&self.composer, e);
                self.composer.insert(b, '\n');
                self.composer_cursor = e + 1;
                self.composer_mode = ComposerMode::Insert;
            }
            (KeyCode::Char('O'), _) => {
                let (s, _) = self.current_line_bounds();
                let b = char_to_byte_idx(&self.composer, s);
                self.composer.insert(b, '\n');
                self.composer_cursor = s;
                self.composer_mode = ComposerMode::Insert;
            }
            (KeyCode::Char('y'), KeyModifiers::NONE) => {
                self.pending_key = Some('y');
            }
            (KeyCode::Char('p'), KeyModifiers::NONE) => self.put_register(false),
            (KeyCode::Char('P'), _) => self.put_register(true),
            (KeyCode::Char('h'), KeyModifiers::NONE) | (KeyCode::Left, _) => {
                let (s, _) = self.current_line_bounds();
                if self.composer_cursor > s {
                    self.composer_cursor -= 1;
                }
            }
            (KeyCode::Char('l'), KeyModifiers::NONE) | (KeyCode::Right, _) => {
                let (s, e) = self.current_line_bounds();
                let last = if e > s { e - 1 } else { s };
                if self.composer_cursor < last {
                    self.composer_cursor += 1;
                }
            }
            (KeyCode::Char('0'), KeyModifiers::NONE) | (KeyCode::Home, _) => {
                self.composer_cursor = self.current_line_bounds().0;
            }
            (KeyCode::Char('^'), _) => {
                let (s, e) = self.current_line_bounds();
                self.composer_cursor = self
                    .composer
                    .chars()
                    .enumerate()
                    .skip(s)
                    .take(e - s)
                    .find(|(_, c)| !c.is_whitespace())
                    .map_or(s, |(i, _)| i);
            }
            (KeyCode::Char('$'), _) | (KeyCode::End, _) => {
                let (s, e) = self.current_line_bounds();
                self.composer_cursor = if e > s { e - 1 } else { s };
            }
            (KeyCode::Char('w'), KeyModifiers::NONE) => {
                self.composer_cursor = next_word_start(&self.composer, self.composer_cursor);
            }
            (KeyCode::Char('b'), KeyModifiers::NONE) => {
                self.composer_cursor = prev_word_start(&self.composer, self.composer_cursor);
            }
            (KeyCode::Char('e'), KeyModifiers::NONE) => {
                self.composer_cursor = next_word_end(&self.composer, self.composer_cursor);
            }
            (KeyCode::Char('x'), KeyModifiers::NONE) => {
                if self.composer_cursor < len {
                    let byte_idx = char_to_byte_idx(&self.composer, self.composer_cursor);
                    self.composer.remove(byte_idx);
                    let new_len = self.composer.chars().count();
                    if self.composer_cursor >= new_len && new_len > 0 {
                        self.composer_cursor = new_len - 1;
                    }
                }
            }
            (KeyCode::Char('d'), KeyModifiers::NONE) => {
                self.pending_key = Some('d');
            }
            (KeyCode::Char('D'), _) => {
                let byte_idx = char_to_byte_idx(&self.composer, self.composer_cursor);
                self.composer.truncate(byte_idx);
                let new_len = self.composer.chars().count();
                self.composer_cursor = new_len.saturating_sub(1);
            }
            (KeyCode::Char('C'), _) => {
                let byte_idx = char_to_byte_idx(&self.composer, self.composer_cursor);
                self.composer.truncate(byte_idx);
                self.composer_cursor = self.composer.chars().count();
                self.composer_mode = ComposerMode::Insert;
            }
            // Ctrl+Enter runs in a parallel side agent without interrupting the main turn.
            (KeyCode::Enter, m) if m.contains(KeyModifiers::CONTROL) => {
                if self.can_queue() {
                    self.send_now_parallel();
                }
            }
            (KeyCode::Enter, _) => {
                self.send_composer_message();
            }
            _ => {}
        }
    }

    /// Move the cursor one logical composer line up/down, keeping the column.
    /// Stays put on the first/last line.
    fn move_composer_line(&mut self, delta: i32) {
        let chars: Vec<char> = self.composer.chars().collect();
        let cur = self.composer_cursor.min(chars.len());
        let line_start = chars[..cur]
            .iter()
            .rposition(|&c| c == '\n')
            .map_or(0, |i| i + 1);
        let col = cur - line_start;
        if delta < 0 {
            if line_start == 0 {
                return;
            }
            let prev_end = line_start - 1; // the '\n' ending the previous line
            let prev_start = chars[..prev_end]
                .iter()
                .rposition(|&c| c == '\n')
                .map_or(0, |i| i + 1);
            self.composer_cursor = prev_start + col.min(prev_end - prev_start);
        } else {
            let Some(rel) = chars[cur..].iter().position(|&c| c == '\n') else {
                return;
            };
            let next_start = cur + rel + 1;
            let next_end = chars[next_start..]
                .iter()
                .position(|&c| c == '\n')
                .map_or(chars.len(), |i| next_start + i);
            self.composer_cursor = next_start + col.min(next_end - next_start);
        }
    }

    /// Normal mode keeps the cursor on a character: pull it back from the
    /// end-of-line position onto the last char of a non-empty line.
    fn clamp_normal_cursor(&mut self) {
        let (s, e) = self.current_line_bounds();
        if e > s && self.composer_cursor >= e {
            self.composer_cursor = e - 1;
        }
    }

    /// Char range `[start, end)` of the logical composer line holding the cursor.
    fn current_line_bounds(&self) -> (usize, usize) {
        line_bounds(&self.composer, self.composer_cursor)
    }

    /// `dd`: delete the current logical line into the register.
    fn delete_current_line(&mut self) {
        let (s, e) = self.current_line_bounds();
        let total = self.composer.chars().count();
        let line: String = self.composer.chars().skip(s).take(e - s).collect();
        self.yank_register = Some(line);
        // Remove the line plus one adjoining newline.
        let (from, to) = if e < total {
            (s, e + 1)
        } else if s > 0 {
            (s - 1, e)
        } else {
            (s, e)
        };
        let fb = char_to_byte_idx(&self.composer, from);
        let tb = char_to_byte_idx(&self.composer, to);
        self.composer.drain(fb..tb);
        let new_total = self.composer.chars().count();
        // Last line removed: land on the new last line, not past its end.
        let target = if e < total || s == 0 {
            s
        } else {
            line_bounds(&self.composer, new_total).0
        };
        self.composer_cursor = first_non_blank(&self.composer, target.min(new_total));
    }

    /// `p` / `P`: put the linewise register below / above the current line.
    fn put_register(&mut self, above: bool) {
        let Some(reg) = self.yank_register.clone() else {
            return;
        };
        if self.composer.is_empty() {
            self.composer = reg;
            self.composer_cursor = first_non_blank(&self.composer, 0);
            return;
        }
        let (s, e) = self.current_line_bounds();
        if above {
            let b = char_to_byte_idx(&self.composer, s);
            self.composer.insert_str(b, &format!("{reg}\n"));
            self.composer_cursor = first_non_blank(&self.composer, s);
        } else {
            let b = char_to_byte_idx(&self.composer, e);
            self.composer.insert_str(b, &format!("\n{reg}"));
            self.composer_cursor = first_non_blank(&self.composer, e + 1);
        }
    }

    /// Ordered selection range `[start, end)` in chars, if non-empty.
    pub fn composer_selection(&self) -> Option<(usize, usize)> {
        let a = self.composer_anchor?;
        let len = self.composer.chars().count();
        let (a, c) = (a.min(len), self.composer_cursor.min(len));
        (a != c).then(|| (a.min(c), a.max(c)))
    }

    fn delete_composer_selection(&mut self) -> bool {
        let sel = self.composer_selection();
        self.composer_anchor = None;
        let Some((s, e)) = sel else {
            return false;
        };
        let sb = char_to_byte_idx(&self.composer, s);
        let eb = char_to_byte_idx(&self.composer, e);
        self.composer.drain(sb..eb);
        self.composer_cursor = s;
        true
    }

    /// Insert-mode navigation/selection/word-delete keys. Returns true if consumed.
    fn handle_composer_edit_key(&mut self, key: KeyEvent) -> bool {
        let m = key.modifiers;
        let shift = m.contains(KeyModifiers::SHIFT);
        let word = m.contains(KeyModifiers::CONTROL) || m.contains(KeyModifiers::ALT);
        let len = self.composer.chars().count();
        let cur = self.composer_cursor.min(len);
        let target = match key.code {
            KeyCode::Left if word => Some(prev_word_start(&self.composer, cur)),
            KeyCode::Right if word => Some(word_right(&self.composer, cur)),
            KeyCode::Left => Some(match self.composer_selection() {
                Some((s, _)) if !shift => s,
                _ => cur.saturating_sub(1),
            }),
            KeyCode::Right => Some(match self.composer_selection() {
                Some((_, e)) if !shift => e,
                _ => (cur + 1).min(len),
            }),
            KeyCode::Home if m.contains(KeyModifiers::CONTROL) => Some(0),
            KeyCode::End if m.contains(KeyModifiers::CONTROL) => Some(len),
            KeyCode::Home => Some(line_bounds(&self.composer, cur).0),
            KeyCode::End => Some(line_bounds(&self.composer, cur).1),
            KeyCode::Up | KeyCode::Down => None,
            _ => {
                return self.handle_composer_delete_key(key);
            }
        };
        if shift {
            self.composer_anchor.get_or_insert(cur);
        } else {
            self.composer_anchor = None;
        }
        match (key.code, target) {
            (KeyCode::Up, _) if m == KeyModifiers::NONE && self.composer_on_first_line() => {
                self.composer_history_up();
            }
            (KeyCode::Down, _)
                if m == KeyModifiers::NONE
                    && self.composer_on_last_line()
                    && self.composer_history_index.is_some() =>
            {
                self.composer_history_down();
            }
            (KeyCode::Up, _) => self.move_composer_line(-1),
            (KeyCode::Down, _) => self.move_composer_line(1),
            (_, Some(t)) => self.composer_cursor = t,
            _ => {}
        }
        true
    }

    fn handle_composer_delete_key(&mut self, key: KeyEvent) -> bool {
        let m = key.modifiers;
        let word = m.contains(KeyModifiers::CONTROL) || m.contains(KeyModifiers::ALT);
        match key.code {
            KeyCode::Backspace | KeyCode::Delete => {
                if self.delete_composer_selection() {
                    return true;
                }
                if word && key.code == KeyCode::Backspace {
                    self.delete_word_before_cursor();
                    return true;
                }
                if word && key.code == KeyCode::Delete {
                    let cur = self.composer_cursor.min(self.composer.chars().count());
                    let t = word_right(&self.composer, cur);
                    let sb = char_to_byte_idx(&self.composer, cur);
                    let eb = char_to_byte_idx(&self.composer, t);
                    self.composer.drain(sb..eb);
                    self.composer_cursor = cur;
                    return true;
                }
                false
            }
            KeyCode::Char(_)
                if !m.contains(KeyModifiers::CONTROL) && !m.contains(KeyModifiers::ALT) =>
            {
                self.delete_composer_selection();
                false
            }
            KeyCode::Enter if m.contains(KeyModifiers::ALT) || m.contains(KeyModifiers::SHIFT) => {
                self.delete_composer_selection();
                false
            }
            KeyCode::Char('h') if m == KeyModifiers::CONTROL => {
                // Terminals/tmux under modifyOtherKeys=1 send Ctrl+Backspace as 0x08 (Ctrl+H).
                if !self.delete_composer_selection() {
                    self.delete_word_before_cursor();
                }
                true
            }
            KeyCode::Char('w' | 'u') if m.contains(KeyModifiers::CONTROL) => {
                // With a selection these delete just the selection.
                self.delete_composer_selection()
            }
            KeyCode::Char('j') if m.contains(KeyModifiers::CONTROL) => {
                self.delete_composer_selection();
                false
            }
            _ => {
                self.composer_anchor = None;
                false
            }
        }
    }

    fn insert_composer_char(&mut self, c: char) {
        let len = self.composer.chars().count();
        self.composer_cursor = self.composer_cursor.min(len);
        let byte_idx = char_to_byte_idx(&self.composer, self.composer_cursor);
        self.composer.insert(byte_idx, c);
        self.composer_cursor += 1;
    }

    fn delete_word_before_cursor(&mut self) {
        if self.composer_cursor == 0 {
            return;
        }
        let target = prev_word_start(&self.composer, self.composer_cursor);
        let start_b = char_to_byte_idx(&self.composer, target);
        let end_b = char_to_byte_idx(&self.composer, self.composer_cursor);
        self.composer.drain(start_b..end_b);
        self.composer_cursor = target;
    }

    fn handle_modal_key(&mut self, key: KeyEvent) {
        let Some(modal) = self.modal.take() else {
            return;
        };

        if key.code == KeyCode::Esc
            && !matches!(
                modal,
                Modal::NewChat(_)
                    | Modal::Popup(_)
                    | Modal::Handoff(_)
                    | Modal::Input(_)
                    | Modal::Remote(_)
                    | Modal::Question(_)
                    | Modal::SideDiff(_)
                    | Modal::SideDiscard(_)
                    | Modal::Approval(_)
                    | Modal::Browse(_)
                    | Modal::Schedules(_)
            )
        {
            return;
        }

        match modal {
            Modal::Popup(st)
                if st.kind == PopupKind::Quota && matches!(key.code, KeyCode::Char('r' | 'R')) =>
            {
                self.modal = Some(Modal::Popup(st));
                self.status_banner = "Refreshing quota...".to_string();
                self.fetch_quota(true);
            }
            Modal::Popup(st)
                if st.kind == PopupKind::Queue
                    && matches!(key.code, KeyCode::Char('d' | 'D') | KeyCode::Delete) =>
            {
                let id = st
                    .popup
                    .items()
                    .get(st.popup.selected)
                    .and_then(|i| match &i.kind {
                        crate::popup::ItemKind::Action(id) => Some(id.clone()),
                        _ => None,
                    });
                self.modal = Some(Modal::Popup(st));
                if let Some(id) = id {
                    self.delete_queued(&id);
                }
            }
            Modal::Popup(st)
                if st.kind == PopupKind::Queue && matches!(key.code, KeyCode::Char('s' | 'S')) =>
            {
                let id = st
                    .popup
                    .items()
                    .get(st.popup.selected)
                    .and_then(|i| match &i.kind {
                        crate::popup::ItemKind::Action(id) => Some(id.clone()),
                        _ => None,
                    });
                self.modal = Some(Modal::Popup(st));
                if let Some(id) = id {
                    self.send_queued_side(&id);
                }
            }
            Modal::Popup(st)
                if st.kind == PopupKind::Queue && matches!(key.code, KeyCode::Char('i' | 'I')) =>
            {
                let id = st
                    .popup
                    .items()
                    .get(st.popup.selected)
                    .and_then(|i| match &i.kind {
                        crate::popup::ItemKind::Action(id) => Some(id.clone()),
                        _ => None,
                    });
                self.modal = Some(Modal::Popup(st));
                if let Some(id) = id {
                    self.send_queued_now(&id);
                }
            }
            Modal::Popup(st)
                if st.kind == PopupKind::SideAgents
                    && matches!(key.code, KeyCode::Char('x' | 'X')) =>
            {
                let entry = self.selected_side_entry(&st.popup);
                self.modal = Some(Modal::Popup(st));
                if let Some(entry) = entry {
                    self.cancel_side_agent(&entry.info.id);
                }
            }
            Modal::Popup(st)
                if st.kind == PopupKind::SideAgents
                    && matches!(key.code, KeyCode::Char('v' | 'V')) =>
            {
                let entry = self.selected_side_entry(&st.popup);
                self.modal = Some(Modal::Popup(st));
                if let Some(entry) = entry {
                    self.open_side_diff(&entry.info.id);
                }
            }
            Modal::Popup(st)
                if st.kind == PopupKind::SideAgents && matches!(key.code, KeyCode::Char('D')) =>
            {
                let entry = self.selected_side_entry(&st.popup);
                self.modal = Some(Modal::Popup(st));
                if let Some(entry) = entry {
                    self.open_side_discard_confirm(&entry.info.id);
                }
            }
            Modal::Popup(st)
                if st.kind == PopupKind::Settings
                    && self.options_return
                    && st.popup.position().0 == [settings::EXTENSIONS_INDEX]
                    && st.popup.filter().is_none()
                    && matches!(key.code, KeyCode::Esc | KeyCode::Left | KeyCode::Char('h')) =>
            {
                self.return_to_options();
            }
            Modal::Popup(st)
                if st.kind == PopupKind::Settings
                    && st.popup.position().0 == [settings::EXTENSIONS_INDEX]
                    && extensions::list_key(&st.popup, key).is_some() =>
            {
                let action = extensions::list_key(&st.popup, key);
                self.modal = Some(Modal::Popup(st));
                if let Some(action) = action {
                    self.handle_extensions_key(action);
                }
            }
            Modal::Input(m) => self.handle_input_key(m, key),
            Modal::Browse(m) => self.handle_browse_key(m, key),
            Modal::Schedules(m) => self.handle_schedules_key(m, key),
            Modal::Remote(m) => self.handle_remote_key(m, key),
            Modal::Question(m) => self.handle_question_key(m, key),
            Modal::Approval(m) => self.handle_approval_key(m, key),
            Modal::Rewind(m) => match key.code {
                KeyCode::Char('y' | 'Y') | KeyCode::Enter => self.confirm_rewind(m.seq),
                KeyCode::Char('n' | 'N') | KeyCode::Esc => {}
                _ => self.modal = Some(Modal::Rewind(m)),
            },
            Modal::SideDiscard(m) => match key.code {
                KeyCode::Char('y' | 'Y') | KeyCode::Enter => self.confirm_side_discard(&m.side_id),
                KeyCode::Char('n' | 'N') | KeyCode::Esc => {
                    self.open_side_popup_selecting(Some(&m.side_id))
                }
                _ => self.modal = Some(Modal::SideDiscard(m)),
            },
            Modal::SideDiff(mut m) => {
                if matches!(key.code, KeyCode::Esc | KeyCode::Char('q') | KeyCode::Enter) {
                    self.open_side_popup_selecting(Some(&m.side_id));
                    return;
                }
                match key.code {
                    KeyCode::Down | KeyCode::Char('j') => m.scroll = m.scroll.saturating_add(1),
                    KeyCode::Up | KeyCode::Char('k') => m.scroll = m.scroll.saturating_sub(1),
                    KeyCode::PageDown => m.scroll = m.scroll.saturating_add(10),
                    KeyCode::PageUp => m.scroll = m.scroll.saturating_sub(10),
                    KeyCode::End => m.scroll = usize::from(u16::MAX),
                    KeyCode::Home => m.scroll = 0,
                    _ => {}
                }
                self.modal = Some(Modal::SideDiff(m));
            }
            Modal::Popup(mut st) => match st.popup.handle_key(key) {
                PopupOutcome::Close => {}
                PopupOutcome::Run(id) => {
                    let kind = st.kind;
                    if matches!(
                        kind,
                        PopupKind::Options
                            | PopupKind::Quota
                            | PopupKind::Settings
                            | PopupKind::Queue
                            | PopupKind::SideAgents
                    ) {
                        self.modal = Some(Modal::Popup(st));
                    }
                    self.run_popup_action(kind, &id);
                }
                PopupOutcome::Toggled(id, on) => {
                    let kind = st.kind;
                    self.modal = Some(Modal::Popup(st));
                    match kind {
                        PopupKind::Options => self.run_options_action(&id, on),
                        PopupKind::Settings => self.toggle_extension_item(&id, on),
                        _ => {}
                    }
                }
                PopupOutcome::None => {
                    self.modal = Some(Modal::Popup(st));
                }
            },
            Modal::Handoff(m) => self.handle_handoff_key(m, key),
            Modal::Help | Modal::SystemDetail => {
                if key.code == KeyCode::Char('q') || key.code == KeyCode::Enter {
                    return;
                }
                match key.code {
                    KeyCode::Down | KeyCode::Char('j') => {
                        self.modal_scroll = self.modal_scroll.saturating_add(1);
                    }
                    KeyCode::Up | KeyCode::Char('k') => {
                        self.modal_scroll = self.modal_scroll.saturating_sub(1);
                    }
                    KeyCode::PageDown => {
                        self.modal_scroll = self.modal_scroll.saturating_add(10);
                    }
                    KeyCode::PageUp => {
                        self.modal_scroll = self.modal_scroll.saturating_sub(10);
                    }
                    // Clamped to the content on draw.
                    KeyCode::End => self.modal_scroll = usize::from(u16::MAX),
                    KeyCode::Home => self.modal_scroll = 0,
                    _ => {}
                }
                if matches!(modal, Modal::SystemDetail) && key.code == KeyCode::Char('r') {
                    self.fetch_system();
                }
                self.modal = Some(modal);
            }
            Modal::NewChat(mut m) => {
                let filtered_len = self.filtered_projects(&m.query).len();
                if m.searching {
                    match (key.code, key.modifiers) {
                        (KeyCode::Esc, _) => {
                            m.searching = false;
                            m.query.clear();
                            m.project_idx = 0;
                        }
                        (KeyCode::Enter, _) => {
                            m.searching = false;
                        }
                        (KeyCode::Down, _) => {
                            if filtered_len > 0 {
                                m.project_idx = (m.project_idx + 1).min(filtered_len - 1);
                            }
                        }
                        (KeyCode::Up, _) => {
                            m.project_idx = m.project_idx.saturating_sub(1);
                        }
                        (KeyCode::Char('j'), modf) | (KeyCode::Char('n'), modf)
                            if modf.contains(KeyModifiers::CONTROL) =>
                        {
                            if filtered_len > 0 {
                                m.project_idx = (m.project_idx + 1).min(filtered_len - 1);
                            }
                        }
                        (KeyCode::Char('k'), modf) | (KeyCode::Char('p'), modf)
                            if modf.contains(KeyModifiers::CONTROL) =>
                        {
                            m.project_idx = m.project_idx.saturating_sub(1);
                        }
                        (KeyCode::Tab, _) => {
                            m.agent = m.agent.next();
                        }
                        (KeyCode::BackTab, _) => {
                            m.agent = m.agent.prev();
                        }
                        (KeyCode::Backspace, _) => {
                            m.query.pop();
                            m.project_idx = 0;
                        }
                        (KeyCode::Char('u'), modf) if modf.contains(KeyModifiers::CONTROL) => {
                            m.query.clear();
                            m.project_idx = 0;
                        }
                        (KeyCode::Char(c), modf) if !modf.contains(KeyModifiers::CONTROL) => {
                            m.query.push(c);
                            m.project_idx = 0;
                        }
                        _ => {}
                    }
                    self.modal = Some(Modal::NewChat(m));
                    return;
                }

                match (key.code, key.modifiers) {
                    (KeyCode::Esc, _) => {
                        if !m.query.is_empty() {
                            m.query.clear();
                            m.project_idx = 0;
                            self.modal = Some(Modal::NewChat(m));
                        }
                        return;
                    }
                    (KeyCode::Char('/'), _) => {
                        m.searching = true;
                    }
                    (KeyCode::Left, _)
                    | (KeyCode::BackTab, _)
                    | (KeyCode::Char('h'), KeyModifiers::NONE) => {
                        m.agent = m.agent.prev();
                    }
                    (KeyCode::Right, _)
                    | (KeyCode::Char('l'), KeyModifiers::NONE)
                    | (KeyCode::Tab, _) => {
                        m.agent = m.agent.next();
                    }
                    (KeyCode::Down, _) | (KeyCode::Char('j'), KeyModifiers::NONE) => {
                        if filtered_len > 0 {
                            m.project_idx = (m.project_idx + 1).min(filtered_len - 1);
                        }
                    }
                    (KeyCode::Up, _) | (KeyCode::Char('k'), KeyModifiers::NONE) => {
                        m.project_idx = m.project_idx.saturating_sub(1);
                    }
                    (KeyCode::Home, _) | (KeyCode::Char('g'), KeyModifiers::NONE) => {
                        m.project_idx = 0;
                    }
                    (KeyCode::End, _) | (KeyCode::Char('G'), _) => {
                        if filtered_len > 0 {
                            m.project_idx = filtered_len - 1;
                        }
                    }
                    (KeyCode::Char('p'), KeyModifiers::NONE) => {
                        m.permission_idx = (m.permission_idx + 1) % ClaudePermissionMode::ALL.len();
                    }
                    (KeyCode::Enter, _) => {
                        let filtered = self.filtered_projects(&m.query);
                        let selected = filtered
                            .get(m.project_idx)
                            .or_else(|| filtered.first())
                            .map(|p| p.path.clone());
                        let cwd = match selected {
                            Some(path) => path,
                            None if !m.query.trim().is_empty() => {
                                self.status_banner =
                                    format!("No project matching '{}'", m.query.trim());
                                self.modal = Some(Modal::NewChat(m));
                                return;
                            }
                            None => self.active_cwd(),
                        };
                        let perm = ClaudePermissionMode::ALL[m.permission_idx];
                        self.remember_agent(m.agent, false);
                        self.start_draft(m.agent, cwd, Some(perm));
                        return;
                    }
                    _ => {}
                }
                self.modal = Some(Modal::NewChat(m));
            }
            Modal::ModelPicker(mut picker) => {
                match (key.code, key.modifiers) {
                    (KeyCode::Down, _) | (KeyCode::Char('j'), KeyModifiers::NONE) => {
                        if !picker.models.is_empty() {
                            picker.selected = (picker.selected + 1).min(picker.models.len() - 1);
                        }
                    }
                    (KeyCode::Up, _) | (KeyCode::Char('k'), KeyModifiers::NONE) => {
                        picker.selected = picker.selected.saturating_sub(1);
                    }
                    (KeyCode::Home, _) | (KeyCode::Char('g'), KeyModifiers::NONE) => {
                        picker.selected = 0;
                    }
                    (KeyCode::End, _) | (KeyCode::Char('G'), _) => {
                        if !picker.models.is_empty() {
                            picker.selected = picker.models.len() - 1;
                        }
                    }
                    (KeyCode::Char('d'), modf) if modf.contains(KeyModifiers::CONTROL) => {
                        if !picker.models.is_empty() {
                            picker.selected = (picker.selected + 8).min(picker.models.len() - 1);
                        }
                    }
                    (KeyCode::Char('u'), modf) if modf.contains(KeyModifiers::CONTROL) => {
                        picker.selected = picker.selected.saturating_sub(8);
                    }
                    (KeyCode::Enter, _) => {
                        if self.is_running() {
                            self.status_banner = LOCKED_MSG.to_string();
                        } else if let Some(opt) = picker.models.get(picker.selected)
                            && let Some(ref session) = self.active_session
                        {
                            if session.draft {
                                let model =
                                    (opt.value != DEFAULT_MODEL_VALUE).then(|| opt.value.clone());
                                self.status_banner = format!("Model: {}", opt.label);
                                if let Some(s) = self.active_session.as_mut() {
                                    s.apply_update(&UpdateSessionRequest {
                                        model: Some(model),
                                        ..Default::default()
                                    });
                                }
                                return;
                            }
                            let session_id = session.session_id.clone();
                            let model =
                                (opt.value != DEFAULT_MODEL_VALUE).then(|| opt.value.clone());
                            let client = self.client.clone();
                            let tx = self.action_tx.clone();
                            self.status_banner = format!("Switching model to {}...", opt.label);
                            tokio::spawn(async move {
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
                                let _ = tx.send(AppAction::SessionUpdated {
                                    session_id,
                                    result: res,
                                });
                            });
                            return;
                        }
                    }
                    _ => {}
                }
                self.modal = Some(Modal::ModelPicker(picker));
            }
        }
    }
}

/// Stores a loaded model list and its default model info.
fn cache_models(
    models: &mut HashMap<AgentType, Vec<ModelOption>>,
    defaults: &mut HashMap<AgentType, DefaultModelInfo>,
    data: ModelsResponse,
) {
    match data.default_model {
        Some(info) => defaults.insert(data.agent, info),
        None => defaults.remove(&data.agent),
    };
    models.insert(data.agent, data.models);
}

/// Effort levels offered for the session's model (none for agents without effort).
fn allowed_efforts(session: &ActiveSession, models: &[ModelOption]) -> Vec<EffortLevel> {
    if !schedules::agent_supports_effort(session.agent) {
        return Vec::new();
    }
    session
        .model
        .as_deref()
        .and_then(|m| models.iter().find(|o| o.value == m))
        .and_then(|o| o.efforts.clone())
        .unwrap_or_else(|| EffortLevel::DEFAULTS.to_vec())
}

/// Effort the Lite preset uses: Low when the model accepts it, else the CLI default.
fn lite_effort(efforts: &[EffortLevel]) -> Option<EffortLevel> {
    efforts
        .contains(&EffortLevel::Low)
        .then_some(EffortLevel::Low)
}

/// Full / Lite / Custom, ignoring the options the agent does not support.
fn detect_preset(s: &ActiveSession, efforts: &[EffortLevel]) -> &'static str {
    let (effort, lite, safe) = if s.agent == AgentType::Opencode {
        (None, None, false)
    } else {
        (s.effort, lite_effort(efforts), s.safe_mode)
    };
    match s.enabled_mcps.as_deref() {
        None if effort.is_none() && !s.disable_skills && !safe => "Full",
        Some([]) if effort == lite && s.disable_skills && !safe => "Lite",
        _ => "Custom",
    }
}

/// Next sorted custom MCP list after toggling `server_id` (starts from the global set if unset).
fn toggle_mcp_id(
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

fn toggle_item(label: &str, id: &str, on: bool) -> PopupItem {
    let id = id.to_string();
    PopupItem::new(label, ItemKind::Toggle { id, on })
}

/// Marks the active choice of a submenu with the value "current".
fn current_marker(item: PopupItem, active: bool) -> PopupItem {
    if active {
        item.with_value("current")
    } else {
        item
    }
}

fn submenu_item(label: &str, value: String, children: Vec<PopupItem>) -> PopupItem {
    PopupItem::new(label, ItemKind::Submenu(children)).with_value(value)
}

/// `options_popup_with` without browser rows.
#[cfg(test)]
fn options_popup(s: &ActiveSession, efforts: &[EffortLevel], mcps: &[ExtensionItem]) -> Popup {
    options_popup_with(s, efforts, mcps, Vec::new())
}

/// Options row that leads to the global Extensions.
const OPEN_EXTENSIONS: &str = "ext:open";

/// Builds the `/options` popup from the session state.
fn options_popup_with(
    s: &ActiveSession,
    efforts: &[EffortLevel],
    mcps: &[ExtensionItem],
    browser: Vec<PopupItem>,
) -> Popup {
    let mut items = Vec::new();
    if !efforts.is_empty() {
        let cur = s.effort.map(|e| e.as_str()).unwrap_or("default");
        let mut children = vec![current_marker(
            PopupItem::action("default", "effort:default"),
            cur == "default",
        )];
        children.extend(efforts.iter().map(|e| {
            current_marker(
                PopupItem::action(e.as_str(), format!("effort:{}", e.as_str())),
                cur == e.as_str(),
            )
        }));
        items.push(submenu_item("Effort", cur.to_string(), children).with_desc("reasoning depth"));
    }
    if s.agent == AgentType::Claude {
        let mode = s
            .permission_mode
            .map(|m| m.label())
            .unwrap_or("set at creation");
        items.push(
            PopupItem::action("Permissions", "permissions")
                .with_desc("tool approvals")
                .with_value(mode),
        );
    }
    // A selection that is neither the global default nor empty.
    let mcp_custom = s.enabled_mcps.as_deref().is_some_and(|l| !l.is_empty());
    let mcp_value = match s.enabled_mcps.as_deref() {
        None => "default".to_string(),
        Some([]) => "none".to_string(),
        Some(l) if mcps.is_empty() => format!("{} selected · custom", l.len()),
        Some(l) => format!(
            "{} of {} · custom",
            mcps.iter().filter(|m| l.contains(&m.id)).count(),
            mcps.len()
        ),
    };
    // Off is "none"; on covers both the global default and a per-chat selection.
    let mcp_on = s.enabled_mcps.as_deref() != Some(&[][..]);
    let mut mcp_children = vec![toggle_item("MCP servers", "mcp-enabled", mcp_on)];
    if mcp_custom {
        // One step back to the default, without switching everything off first.
        mcp_children.push(PopupItem::action("Reset to default", "mcp:default"));
    }
    mcp_children.extend(mcps.iter().map(|m| {
        let on = match s.enabled_mcps.as_deref() {
            Some(list) => list.contains(&m.id),
            None => m.enabled,
        };
        toggle_item(&m.name, &format!("mcp-server:{}", m.id), on)
    }));
    items.push(submenu_item("MCP servers", mcp_value, mcp_children).with_desc("for this chat"));
    items.push(toggle_item("Skills", "skills", !s.disable_skills).with_desc("installed skills"));
    if s.agent != AgentType::Opencode {
        items.push(toggle_item("Safe mode", "safe", s.safe_mode).with_desc("restricted tools"));
    }
    if s.agent == AgentType::Claude {
        items.push(toggle_item("Chrome", "chrome", s.chrome).with_desc("browser access"));
    }
    items.extend(browser);
    if s.draft {
        items.push(toggle_item("Worktree", "worktree", s.worktree).with_desc("isolated checkout"));
    }
    let preset = detect_preset(s, efforts);
    let choices = vec![
        current_marker(PopupItem::action("Full", "preset:full"), preset == "Full"),
        current_marker(PopupItem::action("Lite", "preset:lite"), preset == "Lite"),
    ];
    items.push(submenu_item("Preset", preset.to_string(), choices).with_desc("full or lite"));
    items.push(PopupItem::separator());
    items.push(
        PopupItem::action("Manage extensions for all chats", OPEN_EXTENSIONS).with_value("›"),
    );
    Popup::new("Options", items)
        .with_scope(Vec::new(), "this chat")
        .with_slash_search()
}

/// Maps an `/options` popup item to the PATCH body. `on` is the new toggle state.
fn options_request(
    s: &ActiveSession,
    mcps: &[ExtensionItem],
    efforts: &[EffortLevel],
    id: &str,
    on: bool,
) -> Option<UpdateSessionRequest> {
    let generic = s.agent != AgentType::Opencode;
    let mut r = UpdateSessionRequest::default();
    match id {
        "preset:full" => {
            r.effort = generic.then_some(None);
            r.disable_skills = Some(false);
            r.safe_mode = generic.then_some(false);
            r.enabled_mcps = Some(None);
        }
        "preset:lite" => {
            r.effort = generic.then_some(lite_effort(efforts));
            r.disable_skills = Some(true);
            r.safe_mode = generic.then_some(false);
            r.enabled_mcps = Some(Some(Vec::new()));
        }
        "skills" => r.disable_skills = Some(!on),
        "safe" if generic => r.safe_mode = Some(on),
        "chrome" if s.agent == AgentType::Claude => r.chrome = Some(on),
        "mcp-enabled" => r.enabled_mcps = Some((!on).then(Vec::new)),
        "mcp:default" => r.enabled_mcps = Some(None),
        _ => {
            if let Some(e) = id.strip_prefix("effort:") {
                let level = [
                    EffortLevel::Low,
                    EffortLevel::Medium,
                    EffortLevel::High,
                    EffortLevel::Xhigh,
                    EffortLevel::Max,
                ]
                .into_iter()
                .find(|l| l.as_str() == e);
                if !generic || (level.is_none() && e != "default") {
                    return None;
                }
                r.effort = Some(level);
            } else {
                let server = id.strip_prefix("mcp-server:")?;
                r.enabled_mcps = Some(Some(toggle_mcp_id(s.enabled_mcps.as_deref(), mcps, server)));
            }
        }
    }
    Some(r)
}

/// Formats the conversation as markdown: text only, tool calls summarized in one line.
pub fn format_chat_markdown(messages: &[ChatMessage], agent: &str) -> String {
    let mut sections = Vec::new();
    for m in messages {
        let title = match m.role {
            MessageRole::User => "You".to_string(),
            MessageRole::Assistant => {
                let mut c = agent.chars();
                match c.next() {
                    Some(f) => f.to_uppercase().collect::<String>() + c.as_str(),
                    None => "Assistant".to_string(),
                }
            }
        };
        let mut body = m.text.trim().to_string();
        if let Some(calls) = &m.tool_calls
            && !calls.is_empty()
        {
            let names: Vec<String> = calls
                .iter()
                .map(|t| {
                    let st = match t.status {
                        ToolStatus::Running => "running",
                        ToolStatus::Done => "done",
                        ToolStatus::Error => "error",
                    };
                    format!("{} ({st})", t.name)
                })
                .collect();
            if !body.is_empty() {
                body.push_str("\n\n");
            }
            body.push_str(&format!("_Tool calls: {}_", names.join(", ")));
        }
        if body.is_empty() {
            continue;
        }
        sections.push(format!("## {title}\n\n{body}"));
    }
    let mut out = sections.join("\n\n");
    out.push('\n');
    out
}

pub fn char_to_byte_idx(s: &str, char_idx: usize) -> usize {
    s.char_indices()
        .nth(char_idx)
        .map(|(b, _)| b)
        .unwrap_or(s.len())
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

fn is_windows_drive_root(p: &str) -> bool {
    let b = p.as_bytes();
    b.len() == 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && (b[2] == b'/' || b[2] == b'\\')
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

pub fn is_same_or_subpath(child: &str, parent: &str) -> bool {
    let c = normalize_path(child);
    let p = normalize_path(parent);
    if p.is_empty() || c.is_empty() {
        return false;
    }
    if c == p {
        return true;
    }
    if p == "/" || p == "\\" {
        return c.starts_with(is_path_sep);
    }
    if is_windows_drive_root(&p) {
        return c.len() > p.len()
            && matches!(
                (c.as_bytes().get(..2), p.as_bytes().get(..2)),
                (Some(cb), Some(pb)) if cb.eq_ignore_ascii_case(pb)
            )
            && c.as_bytes()
                .get(2)
                .is_some_and(|b| *b == b'/' || *b == b'\\');
    }
    c.strip_prefix(&p)
        .is_some_and(|r| r.starts_with(is_path_sep))
}

/// Char range `[start, end)` of the logical line containing `cursor`.
fn line_bounds(s: &str, cursor: usize) -> (usize, usize) {
    let chars: Vec<char> = s.chars().collect();
    let cur = cursor.min(chars.len());
    let start = chars[..cur]
        .iter()
        .rposition(|&c| c == '\n')
        .map_or(0, |i| i + 1);
    let end = chars[cur..]
        .iter()
        .position(|&c| c == '\n')
        .map_or(chars.len(), |i| cur + i);
    (start, end)
}

/// Index of the first non-blank char on the line starting at `line_start`.
fn first_non_blank(s: &str, line_start: usize) -> usize {
    let mut i = line_start;
    for c in s.chars().skip(line_start) {
        if c == '\n' || !c.is_whitespace() {
            break;
        }
        i += 1;
    }
    i
}

/// Insert-mode word jump right: end of the current word plus trailing blanks.
fn word_right(s: &str, cursor: usize) -> usize {
    let chars: Vec<char> = s.chars().collect();
    let len = chars.len();
    let mut i = cursor.min(len);
    while i < len && chars[i].is_whitespace() {
        i += 1;
    }
    while i < len && !chars[i].is_whitespace() {
        i += 1;
    }
    i
}

fn next_word_start(s: &str, cursor: usize) -> usize {
    let chars: Vec<char> = s.chars().collect();
    let len = chars.len();
    if len == 0 {
        return 0;
    }
    let mut i = cursor.min(len - 1);
    while i < len && !chars[i].is_whitespace() {
        i += 1;
    }
    while i < len && chars[i].is_whitespace() {
        i += 1;
    }
    i.min(len - 1)
}

/// `Some(false)` for undo (Ctrl+Z), `Some(true)` for redo (Ctrl+Y, Ctrl+Shift+Z).
fn undo_direction(key: KeyEvent) -> Option<bool> {
    let m = key.modifiers;
    if !m.contains(KeyModifiers::CONTROL) || m.contains(KeyModifiers::ALT) {
        return None;
    }
    match key.code {
        KeyCode::Char('z') => Some(m.contains(KeyModifiers::SHIFT)),
        KeyCode::Char('Z' | 'y') => Some(true),
        _ => None,
    }
}

fn is_alt(m: KeyModifiers) -> bool {
    m.contains(KeyModifiers::ALT) && !m.contains(KeyModifiers::CONTROL)
}

fn is_alt_lower(key: KeyEvent, ch: char) -> bool {
    is_alt(key.modifiers)
        && !key.modifiers.contains(KeyModifiers::SHIFT)
        && key.code == KeyCode::Char(ch)
}

fn is_alt_upper(key: KeyEvent, upper: char) -> bool {
    let lower = upper.to_ascii_lowercase();
    is_alt(key.modifiers)
        && matches!(
            key.code,
            KeyCode::Char(c) if c == upper || (c == lower && key.modifiers.contains(KeyModifiers::SHIFT))
        )
}

fn prev_word_start(s: &str, cursor: usize) -> usize {
    let chars: Vec<char> = s.chars().collect();
    let len = chars.len();
    if len == 0 || cursor == 0 {
        return 0;
    }
    let mut i = cursor.min(len) - 1;
    while i > 0 && chars[i].is_whitespace() {
        i -= 1;
    }
    while i > 0 && !chars[i - 1].is_whitespace() {
        i -= 1;
    }
    i
}

fn next_word_end(s: &str, cursor: usize) -> usize {
    let chars: Vec<char> = s.chars().collect();
    let len = chars.len();
    if len == 0 {
        return 0;
    }
    let mut i = (cursor + 1).min(len - 1);
    while i < len && chars[i].is_whitespace() {
        i += 1;
    }
    while i + 1 < len && !chars[i + 1].is_whitespace() {
        i += 1;
    }
    i.min(len - 1)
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

const REWIND_BUSY_MSG: &str =
    "Can't rewind while the agent is working. Wait for the turn to finish.";

/// Checkpoint labels are the first 200 chars of the trimmed prompt.
fn normalize_checkpoint_prompt(text: &str) -> String {
    text.trim().chars().take(200).collect()
}

/// `↺ Rewound to turn N · M file(s) restored`, prefixed for files-only rewinds.
pub fn rewind_notice(seq: u64, conversation_rewound: bool, files: usize) -> String {
    format!(
        "{}↺ Rewound to turn {seq} · {files} {} restored",
        if conversation_rewound {
            ""
        } else {
            "Files only · "
        },
        if files == 1 { "file" } else { "files" }
    )
}

/// One `/rewind` list row: `#seq  HH:MM  label  N files`.
fn checkpoint_row(c: &Checkpoint) -> String {
    let time = chrono::DateTime::parse_from_rfc3339(&c.created_at)
        .map(|t| t.with_timezone(&chrono::Local).format("%H:%M").to_string())
        .unwrap_or_else(|_| "--:--".to_string());
    let label = c
        .label
        .as_deref()
        .map(|l| l.split_whitespace().collect::<Vec<_>>().join(" "))
        .filter(|l| !l.is_empty())
        .map(|l| {
            if l.chars().count() > 40 {
                format!("{}…", l.chars().take(40).collect::<String>())
            } else {
                l
            }
        })
        .unwrap_or_else(|| "(no label)".to_string());
    let files = match c.files_changed.as_ref().map_or(0, Vec::len) {
        0 => "—".to_string(),
        1 => "1 file".to_string(),
        n => format!("{n} files"),
    };
    format!("#{}  {time}  {label}  {files}", c.seq)
}

/// Remembers the stream seq of the user message a `user_message` event produced or matched
/// (the last user message: pushed, deduped against an optimistic one, or a mid-turn replay).
fn record_user_seq(
    messages: &[ChatMessage],
    msg_seq: &mut HashMap<String, u64>,
    ev: &SequencedEvent,
) {
    if let Some(m) = messages.iter().rev().find(|m| m.role == MessageRole::User) {
        msg_seq.insert(m.id.clone(), ev.seq);
    }
}

/// Maps user messages to checkpoints: by known stream seq first, then (history messages
/// carry no seq) by matching prompt label and a `created_at` within 2 minutes.
pub fn map_checkpoints(
    messages: &[ChatMessage],
    msg_seq: &mut HashMap<String, u64>,
    checkpoints: &[Checkpoint],
) -> HashMap<String, u64> {
    const MAX_DISTANCE_MS: i64 = 2 * 60 * 1000;
    let mut mapped: HashMap<String, u64> = HashMap::new();
    for m in messages.iter().filter(|m| m.role == MessageRole::User) {
        if let Some(seq) = msg_seq.get(&m.id)
            && checkpoints.iter().any(|c| c.seq == *seq)
        {
            mapped.insert(m.id.clone(), *seq);
        }
    }
    let ts = |s: &str| {
        chrono::DateTime::parse_from_rfc3339(s)
            .ok()
            .map(|t| t.timestamp_millis())
    };
    for c in checkpoints {
        if mapped.values().any(|s| *s == c.seq) {
            continue;
        }
        let (Some(label), Some(c_time)) = (c.label.as_deref(), ts(&c.created_at)) else {
            continue;
        };
        let label = normalize_checkpoint_prompt(label);
        let best = messages
            .iter()
            .filter(|m| m.role == MessageRole::User && !mapped.contains_key(&m.id))
            .filter(|m| normalize_checkpoint_prompt(&m.text) == label)
            .filter_map(|m| ts(&m.created_at).map(|t| (m, (t - c_time).abs())))
            .filter(|(_, d)| *d <= MAX_DISTANCE_MS)
            .min_by_key(|(_, d)| *d);
        if let Some((m, _)) = best {
            mapped.insert(m.id.clone(), c.seq);
            msg_seq.insert(m.id.clone(), c.seq);
        }
    }
    mapped
}

/// Pure reducer applying a `SequencedEvent` to the chat message list and active session.
/// Returns `true` when a turn completes (caller should refresh conversation list).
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
                parts: None,
                question_options: None,
                usage: None,
                context_tokens: None,
                context_window: None,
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
            ..
        } => {
            *start_new_assistant = true;
            if let Some(s) = session {
                s.interrupted = None;
            }
            let ev_norm = normalize_user_text_for_dedup(text);
            let already_last = messages
                .last()
                .map(|m| {
                    m.role == MessageRole::User && normalize_user_text_for_dedup(&m.text) == ev_norm
                })
                .unwrap_or(false);
            if already_last {
                return false;
            }
            // Mid-turn reopen: history already contains [User(text), Assistant(partial)].
            // Drop the partial assistant tail so the live replay replaces it cleanly.
            let mid_turn_partial = messages.len() >= 2
                && messages
                    .last()
                    .map(|m| m.role == MessageRole::Assistant)
                    .unwrap_or(false)
                && messages[messages.len() - 2].role == MessageRole::User
                && normalize_user_text_for_dedup(&messages[messages.len() - 2].text) == ev_norm;
            if mid_turn_partial {
                messages.pop();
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
                context_tokens: None,
                context_window: None,
                source: source.clone(),
                created_at: ev.timestamp.clone(),
            });
            false
        }
        StreamEventPayload::TextDelta { text } => {
            let msg = ensure_assistant_message(messages, start_new_assistant, &ev.timestamp);
            let parts = msg.parts.get_or_insert_with(|| seed_parts(&msg.text));
            if matches!(parts.last(), Some(MessagePart::Tool { .. })) {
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
            let duplicate_child = parent_tool_use_id.is_some()
                && messages.iter().any(|m| {
                    m.tool_calls
                        .as_deref()
                        .unwrap_or(&[])
                        .iter()
                        .any(|t| t.id == *id)
                });
            let msg = ensure_assistant_message(messages, start_new_assistant, &ev.timestamp);
            let tools = msg.tool_calls.get_or_insert_with(Vec::new);
            if !duplicate_child && !tools.iter().any(|t| t.id == *id) {
                tools.push(ToolCallBlock {
                    id: id.clone(),
                    name: name.clone(),
                    input: input.clone(),
                    output: None,
                    status: ToolStatus::Running,
                    parent_tool_use_id: parent_tool_use_id.clone(),
                });
                if parent_tool_use_id.is_none() {
                    let parts = msg.parts.get_or_insert_with(|| seed_parts(&msg.text));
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
            parent_tool_use_id,
        } => {
            for msg in messages.iter_mut().rev() {
                if msg.role != MessageRole::Assistant {
                    continue;
                }
                let has_top_level_part = msg.parts.as_deref().is_some_and(|parts| {
                    parts
                        .iter()
                        .any(|p| matches!(p, MessagePart::Tool { tool_id } if tool_id == id))
                });
                if let Some(tools) = msg.tool_calls.as_mut()
                    && let Some(tool) = tools.iter_mut().find(|t| t.id == *id)
                {
                    tool.output = Some(output.clone());
                    tool.status = if is_error.unwrap_or(false) {
                        ToolStatus::Error
                    } else {
                        ToolStatus::Done
                    };
                    if tool.parent_tool_use_id.is_none()
                        && parent_tool_use_id.is_some()
                        && !has_top_level_part
                    {
                        tool.parent_tool_use_id = parent_tool_use_id.clone();
                    }
                    break;
                }
            }
            false
        }
        // Handled by the app (overlay state), not part of the message list.
        StreamEventPayload::UserQuestion { .. }
        | StreamEventPayload::ApprovalRequested { .. }
        | StreamEventPayload::BrowserStatus { .. }
        | StreamEventPayload::SessionSettings { .. }
        | StreamEventPayload::McpRequestResolved { .. } => false,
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
            context_tokens,
            context_window,
            ..
        } => {
            if let Some(last) = messages.last_mut()
                && last.role == MessageRole::Assistant
            {
                if let Some(usage) = usage {
                    last.usage = Some(usage.clone());
                }
                if context_tokens.is_some() {
                    last.context_tokens = *context_tokens;
                    if context_window.is_some() {
                        last.context_window = *context_window;
                    }
                }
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
        StreamEventPayload::SubagentsUpdated { subagents } => {
            if let Some(s) = session {
                s.subagents = subagents.clone();
            }
            false
        }
        StreamEventPayload::DelegationStarted {
            delegation_id,
            agent,
            task,
            branch,
            started_at,
            ..
        } => {
            if let Some(s) = session {
                let title =
                    crate::items::cut_end(task.trim().lines().next().unwrap_or(task.trim()), 48);
                if let Some(existing) = s.subagents.iter_mut().find(|a| a.id == *delegation_id) {
                    if existing.kind.is_none() {
                        existing.kind = Some(ActivityKind::Delegation);
                    }
                    if existing.engine.is_none() {
                        existing.engine = Some(agent.clone());
                    }
                    if existing.branch.is_none() {
                        existing.branch = Some(branch.clone());
                    }
                    if existing.name.is_empty() && !title.is_empty() {
                        existing.name = title;
                    }
                } else {
                    s.subagents.push(SubagentInfo {
                        id: delegation_id.clone(),
                        name: if title.is_empty() {
                            format!("{agent} worker")
                        } else {
                            title
                        },
                        status: SubagentStatus::Running,
                        kind: Some(ActivityKind::Delegation),
                        engine: Some(agent.clone()),
                        tool_use_id: None,
                        activity: Some("starting".to_string()),
                        tool_count: None,
                        recent_tools: None,
                        branch: Some(branch.clone()),
                        changed_files: None,
                        summary: None,
                        error: None,
                        started_at: started_at.clone(),
                        ended_at: None,
                    });
                }
            }
            false
        }
        StreamEventPayload::DelegationProgress {
            delegation_id,
            activity,
        } => {
            if let Some(s) = session
                && let Some(existing) = s.subagents.iter_mut().find(|a| a.id == *delegation_id)
                && existing.status == SubagentStatus::Running
            {
                existing.activity = Some(activity.clone());
            }
            false
        }
        StreamEventPayload::DelegationFinished {
            delegation_id,
            status,
            summary,
            error,
            changed_files,
            ended_at,
        } => {
            if let Some(s) = session
                && let Some(existing) = s.subagents.iter_mut().find(|a| a.id == *delegation_id)
            {
                existing.status = match status {
                    DelegationFinishStatus::Done => SubagentStatus::Done,
                    DelegationFinishStatus::Failed | DelegationFinishStatus::Cancelled => {
                        SubagentStatus::Error
                    }
                };
                if summary.is_some() {
                    existing.summary = summary.clone();
                }
                if error.is_some() {
                    existing.error = error.clone();
                } else if *status == DelegationFinishStatus::Cancelled && existing.error.is_none() {
                    existing.error = Some("Cancelled".to_string());
                }
                if !changed_files.is_empty() {
                    existing.changed_files = Some(changed_files.clone());
                }
                existing.ended_at = Some(ended_at.clone());
            }
            false
        }
        StreamEventPayload::QueueUpdated { queue } => {
            if let Some(s) = session {
                s.queue = queue.clone();
            }
            false
        }
        StreamEventPayload::SideStarted { side } => {
            if let Some(s) = session {
                crate::side_agent::apply_side_started(
                    &mut s.side_agents,
                    (**side).clone(),
                    messages.len(),
                );
            }
            false
        }
        StreamEventPayload::SideProgress { id, output } => {
            if let Some(s) = session {
                crate::side_agent::apply_side_progress(&mut s.side_agents, id, output);
            }
            false
        }
        StreamEventPayload::SideFinished { side } => {
            if let Some(s) = session {
                crate::side_agent::apply_side_finished(
                    &mut s.side_agents,
                    (**side).clone(),
                    messages.len(),
                );
            }
            false
        }
        StreamEventPayload::TurnInterrupted { reason, at } => {
            if let Some(s) = session {
                s.interrupted = Some(TurnInterruption {
                    reason: *reason,
                    at: at.clone(),
                });
            }
            false
        }
        StreamEventPayload::Rewound { .. }
        | StreamEventPayload::HandoffSuggested { .. }
        | StreamEventPayload::HandoffCompleted { .. }
        | StreamEventPayload::HandoffFailed { .. } => false,
        StreamEventPayload::StatusChange { status } => {
            if let Some(s) = session {
                s.status = *status;
                if *status == SessionStatus::Running {
                    s.interrupted = None;
                }
            }
            if *status == SessionStatus::Idle {
                settle_running_tool_calls(messages, ToolStatus::Done);
            }
            false
        }
    }
}

/// Initial parts for a message that only has flat text so far.
fn seed_parts(text: &str) -> Vec<MessagePart> {
    if text.is_empty() {
        Vec::new()
    } else {
        vec![MessagePart::Text {
            text: text.to_string(),
        }]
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

/// Replace a stale draft title with the one the daemon generated for the conversation.
fn sync_session_title(s: &mut ActiveSession, convs: &[ConversationSummary]) {
    let Some(cid) = s.conversation_id.as_deref() else {
        return;
    };
    if let Some(c) = convs.iter().find(|c| c.id == cid)
        && !c.title.is_empty()
        && c.title != s.title
    {
        s.title = c.title.clone();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sync_title_from_conversation_list() {
        let mut s = mk_session();
        s.title = "New (shellgui)".to_string();
        let conv = |id: &str, title: &str| ConversationSummary {
            id: id.to_string(),
            agent: AgentType::Agy,
            title: title.to_string(),
            cwd: String::new(),
            project_cwd: None,
            updated_at: String::new(),
            running: false,
            running_subagents: 0,
            automated: false,
        };
        sync_session_title(&mut s, &[conv("c1", "Real title")]);
        assert_eq!(s.title, "New (shellgui)");
        s.conversation_id = Some("c1".to_string());
        sync_session_title(&mut s, &[conv("c1", "")]);
        assert_eq!(s.title, "New (shellgui)");
        sync_session_title(&mut s, &[conv("c1", "Real title")]);
        assert_eq!(s.title, "Real title");
    }

    fn mk_session() -> ActiveSession {
        ActiveSession {
            session_id: "s1".to_string(),
            draft: false,
            agent: AgentType::Agy,
            cwd: "/home/user/projects/shellgui".to_string(),
            project_cwd: None,
            conversation_id: None,
            title: "Test".to_string(),
            status: SessionStatus::Running,
            model: None,
            chrome: false,
            effort: None,
            effort_pending: false,
            disable_skills: false,
            safe_mode: false,
            enabled_mcps: None,
            permission_mode: None,
            last_seq: 0,
            queue: Vec::new(),
            queued_sending: std::collections::HashSet::new(),
            side_discarding: std::collections::HashSet::new(),
            subagents: Vec::new(),
            side_agents: crate::side_agent::SideState::default(),
            interrupted: None,
            worktree: false,
            worktree_branch: None,
            handoff_from_session_id: None,
        }
    }

    const LOW: [EffortLevel; 3] = [EffortLevel::Low, EffortLevel::Medium, EffortLevel::High];

    fn mcp(id: &str, enabled: bool) -> ExtensionItem {
        ExtensionItem {
            id: id.into(),
            name: id.into(),
            enabled,
            ..Default::default()
        }
    }

    fn idle_claude() -> ActiveSession {
        ActiveSession {
            agent: AgentType::Claude,
            status: SessionStatus::Idle,
            ..mk_session()
        }
    }

    #[test]
    fn reducer_accumulates_deltas_tools_and_completion() {
        let mut messages = Vec::new();
        let mut session = mk_session();

        let events = vec![
            SequencedEvent {
                seq: 1,
                timestamp: "2026-12-14T22:00:00Z".into(),
                event: StreamEventPayload::ThinkingDelta {
                    text: "Checking ".into(),
                },
            },
            SequencedEvent {
                seq: 2,
                timestamp: "2026-12-14T22:00:01Z".into(),
                event: StreamEventPayload::ToolUse {
                    id: "t1".into(),
                    name: "read_file".into(),
                    input: serde_json::json!({"path": "Cargo.toml"}),
                    parent_tool_use_id: None,
                },
            },
            SequencedEvent {
                seq: 3,
                timestamp: "2026-12-14T22:00:02Z".into(),
                event: StreamEventPayload::ToolResult {
                    id: "t1".into(),
                    output: "ok".into(),
                    is_error: Some(false),
                    parent_tool_use_id: None,
                },
            },
            SequencedEvent {
                seq: 4,
                timestamp: "2026-12-14T22:00:03Z".into(),
                event: StreamEventPayload::TextDelta {
                    text: "Hello ".into(),
                },
            },
            SequencedEvent {
                seq: 5,
                timestamp: "2026-12-14T22:00:04Z".into(),
                event: StreamEventPayload::TextDelta {
                    text: "world!".into(),
                },
            },
            SequencedEvent {
                seq: 6,
                timestamp: "2026-12-14T22:00:05Z".into(),
                event: StreamEventPayload::TurnComplete {
                    conversation_id: Some("conv-42".into()),
                    cost_usd: None,
                    usage: None,
                    context_tokens: None,
                    context_window: None,
                },
            },
        ];

        let mut completed = false;
        let mut start_new = true;
        for ev in &events {
            if apply_stream_event(&mut messages, Some(&mut session), &mut start_new, ev) {
                completed = true;
            }
        }

        assert!(completed);
        assert_eq!(session.status, SessionStatus::Idle);
        assert_eq!(session.conversation_id.as_deref(), Some("conv-42"));
        assert_eq!(messages.len(), 1);
        assert_eq!(messages[0].text, "Hello world!");
        assert_eq!(messages[0].thinking.as_deref(), Some("Checking "));
        let tools = messages[0].tool_calls.as_ref().unwrap();
        assert_eq!(tools.len(), 1);
        assert_eq!(tools[0].status, ToolStatus::Done);
        assert_eq!(tools[0].output.as_deref(), Some("ok"));
    }

    #[test]
    fn reducer_builds_chronological_parts() {
        let ev = |seq, event| SequencedEvent {
            seq,
            timestamp: "2026-12-14T22:00:00Z".into(),
            event,
        };
        let text = |t: &str| StreamEventPayload::TextDelta { text: t.into() };
        let tool = |id: &str| StreamEventPayload::ToolUse {
            id: id.into(),
            name: "Bash".into(),
            input: serde_json::json!({}),
            parent_tool_use_id: None,
        };
        let events = vec![
            ev(1, text("Let me ")),
            ev(2, text("check.")),
            ev(3, tool("t1")),
            ev(4, tool("t1")),
            ev(5, text("\nDone.")),
            ev(6, tool("t2")),
        ];
        let mut messages = Vec::new();
        let mut start_new = true;
        for e in &events {
            apply_stream_event(&mut messages, None, &mut start_new, e);
        }
        assert_eq!(messages.len(), 1);
        assert_eq!(messages[0].text, "Let me check.\nDone.");
        assert_eq!(
            messages[0].parts.as_ref().unwrap(),
            &vec![
                MessagePart::Text {
                    text: "Let me check.".into()
                },
                MessagePart::Tool {
                    tool_id: "t1".into()
                },
                MessagePart::Text {
                    text: "Done.".into()
                },
                MessagePart::Tool {
                    tool_id: "t2".into()
                },
            ]
        );
        assert_eq!(messages[0].tool_calls.as_ref().unwrap().len(), 2);
    }

    #[test]
    fn turn_complete_stores_context_on_last_assistant_reply() {
        let mk_ev = |seq, event| SequencedEvent {
            seq,
            timestamp: String::new(),
            event,
        };
        let mut msgs = Vec::new();
        let mut start_new = true;
        apply_stream_event(
            &mut msgs,
            None,
            &mut start_new,
            &mk_ev(1, StreamEventPayload::TextDelta { text: "hi".into() }),
        );
        apply_stream_event(
            &mut msgs,
            None,
            &mut start_new,
            &mk_ev(
                2,
                StreamEventPayload::TurnComplete {
                    conversation_id: None,
                    cost_usd: None,
                    usage: None,
                    context_tokens: Some(45_000),
                    context_window: Some(200_000),
                },
            ),
        );
        assert_eq!(msgs[0].context_tokens, Some(45_000));
        assert_eq!(msgs[0].context_window, Some(200_000));
    }

    #[test]
    fn settles_orphan_running_tool_calls_on_turn_end_idle_and_error() {
        let mk_ev = |seq, event| SequencedEvent {
            seq,
            timestamp: String::new(),
            event,
        };

        // 1. TurnComplete settles orphan tools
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
        assert_eq!(
            msgs[0].tool_calls.as_ref().unwrap()[0].status,
            ToolStatus::Running
        );
        apply_stream_event(
            &mut msgs,
            None,
            &mut start_new,
            &mk_ev(
                2,
                StreamEventPayload::TurnComplete {
                    conversation_id: None,
                    cost_usd: None,
                    usage: None,
                    context_tokens: None,
                    context_window: None,
                },
            ),
        );
        assert_eq!(
            msgs[0].tool_calls.as_ref().unwrap()[0].status,
            ToolStatus::Done
        );

        // 2. StatusChange(Idle) settles orphan tools (cancelled turn)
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
    }

    fn app_with_collapsible_items() -> App {
        let mut app = mk_app();
        app.messages = vec![ChatMessage {
            id: "m1".into(),
            role: MessageRole::Assistant,
            text: String::new(),
            images: None,
            thinking: Some("hmm".into()),
            tool_calls: Some(vec![ToolCallBlock {
                id: "t".into(),
                name: "Bash".into(),
                input: serde_json::json!({}),
                output: Some("out".into()),
                status: ToolStatus::Done,
                parent_tool_use_id: None,
            }]),
            parts: None,
            question_options: None,
            usage: None,
            context_tokens: None,
            context_window: None,
            created_at: String::new(),
            source: None,
        }];
        app
    }

    #[test]
    fn alt_bracket_keys_select_items_and_alt_v_toggles_them() {
        for mode in [ComposerMode::Insert, ComposerMode::Normal] {
            let mut app = app_with_collapsible_items();
            app.vim_mode = true;
            app.composer_mode = mode;
            app.handle_key(alt(']'));
            assert_eq!(app.item_cursor, Some(crate::items::ItemKey::thinking("m1")));
            app.handle_key(alt(']'));
            assert_eq!(app.item_cursor, Some(crate::items::ItemKey::tool("m1", 0)));
            app.handle_key(alt('['));
            assert_eq!(app.item_cursor, Some(crate::items::ItemKey::thinking("m1")));

            app.handle_key(alt('v'));
            assert!(
                app.toggled_items
                    .contains(&crate::items::ItemKey::thinking("m1"))
            );
            app.handle_key(alt('v'));
            assert!(app.toggled_items.is_empty());

            // Alt+t resets per-item toggles and flips the global flag.
            app.handle_key(alt('v'));
            app.handle_key(alt('t'));
            assert!(app.show_details && app.toggled_items.is_empty());
            assert!(app.composer.is_empty());

            // Esc (twice from vim INSERT) drops the item cursor.
            app.handle_key(key(KeyCode::Esc));
            if mode == ComposerMode::Insert {
                app.handle_key(key(KeyCode::Esc));
            }
            assert_eq!(app.item_cursor, None);
        }
    }

    #[test]
    fn v_no_longer_changes_mode() {
        for (mode, expected) in [
            (ComposerMode::Normal, "abc"),
            (ComposerMode::Insert, "vabc"),
        ] {
            let mut app = app_with_collapsible_items();
            app.vim_mode = true;
            app.composer_mode = mode;
            app.composer = "abc".into();
            app.composer_cursor = 0;
            app.handle_key(key(KeyCode::Char('v')));
            assert_eq!(app.composer_mode, mode);
            assert_eq!(app.composer, expected);
            assert_eq!(app.composer_selection(), None);
            assert_eq!(app.item_cursor, None);
        }
    }

    #[test]
    fn esc_in_normal_stays_in_normal() {
        let mut app = app_with_collapsible_items();
        app.vim_mode = true;
        app.composer_mode = ComposerMode::Normal;
        app.handle_key(key(KeyCode::Esc));
        assert_eq!(app.composer_mode, ComposerMode::Normal);
    }

    #[test]
    fn esc_cancels_pending_operator_before_the_item_cursor() {
        for op in ['d', 'y', 'g'] {
            let mut app = app_with_collapsible_items();
            app.vim_mode = true;
            app.composer_mode = ComposerMode::Normal;
            app.item_cursor = Some(crate::items::ItemKey::thinking("m1"));
            app.handle_key(key(KeyCode::Char(op)));
            app.handle_key(key(KeyCode::Esc));
            assert_eq!(app.composer_mode, ComposerMode::Normal);
            assert_eq!(app.pending_key, None);
            assert!(app.item_cursor.is_some());
            app.handle_key(key(KeyCode::Esc));
            assert_eq!(app.composer_mode, ComposerMode::Normal);
            assert_eq!(app.item_cursor, None);
        }
    }

    #[test]
    fn esc_then_alt_n_starts_draft() {
        let mut app = mk_app();
        app.handle_key(key(KeyCode::Esc));
        app.handle_key(alt('n'));
        assert!(app.active_session.is_some());
    }

    fn typed_abc_then_esc() -> App {
        let mut app = mk_app();
        app.composer_mode = ComposerMode::Insert;
        for ch in "abc".chars() {
            app.handle_key(key(KeyCode::Char(ch)));
        }
        app.handle_key(key(KeyCode::Esc));
        app
    }

    #[test]
    fn esc_then_tab_then_type_appends_at_old_cursor() {
        let mut app = typed_abc_then_esc();
        app.handle_key(key(KeyCode::Tab));
        app.handle_key(key(KeyCode::Char('X')));
        assert_eq!(app.composer, "abcX");
    }

    #[test]
    fn esc_then_i_then_type_appends_at_old_cursor() {
        let mut app = typed_abc_then_esc();
        app.vim_mode = true;
        app.handle_key(key(KeyCode::Esc));
        app.handle_key(key(KeyCode::Char('i')));
        app.handle_key(key(KeyCode::Char('X')));
        assert_eq!(app.composer, "abXc");
    }

    #[test]
    fn esc_from_insert_then_p_toggles_activity_panel() {
        let mut app = mk_app();
        app.start_default_draft();
        app.active_session
            .as_mut()
            .unwrap()
            .subagents
            .push(SubagentInfo {
                id: "sub-1".into(),
                name: "Explore".into(),
                status: SubagentStatus::Running,
                kind: Some(ActivityKind::Subagent),
                engine: None,
                tool_use_id: None,
                activity: None,
                tool_count: None,
                recent_tools: None,
                branch: None,
                changed_files: None,
                summary: None,
                error: None,
                started_at: "2026-12-24T12:00:00Z".into(),
                ended_at: None,
            });
        app.composer_mode = ComposerMode::Insert;
        app.handle_key(key(KeyCode::Esc));
        assert!(!app.activity_panel_open);
        app.handle_key(alt('p'));
        assert!(app.activity_panel_open);
    }

    #[test]
    fn p_in_normal_mode_puts_register() {
        let mut app = mk_app();
        app.vim_mode = true;
        app.yank_register = Some("abc".into());
        app.handle_key(key(KeyCode::Esc));
        assert_eq!(app.composer_mode, ComposerMode::Normal);
        app.handle_key(key(KeyCode::Char('p')));
        assert!(app.composer.contains("abc"));
    }

    #[test]
    fn starting_a_draft_resets_item_state() {
        let mut app = app_with_collapsible_items();
        app.handle_key(alt(']'));
        app.handle_key(alt('v'));
        assert!(!app.toggled_items.is_empty());
        app.start_draft(AgentType::Claude, String::new(), None);
        assert!(app.toggled_items.is_empty());
        assert_eq!(app.item_cursor, None);
        assert!(!app.reveal_item_cursor);
    }

    fn mk_app() -> App {
        mk_app_with_cwd("", None)
    }

    fn mk_app_with_cwd(launch_cwd: &str, projects_root: Option<&str>) -> App {
        let cfg = crate::config::TuiConfig {
            base_url: "http://127.0.0.1:7890".into(),
            auth_token: "test".into(),
            projects_root: projects_root.map(str::to_string),
        };
        let client = DaemonClient::new(&cfg).unwrap();
        let (tx, _rx) = mpsc::unbounded_channel();
        let (stx, _srx) = mpsc::unbounded_channel();
        App::new(
            client,
            tx,
            stx,
            launch_cwd.to_string(),
            projects_root.map(str::to_string),
        )
    }

    /// App pointed at a closed port so remote-access requests can never reach a real daemon.
    fn remote_app() -> App {
        let cfg = crate::config::TuiConfig {
            base_url: "http://127.0.0.1:1".into(),
            auth_token: "test".into(),
            projects_root: None,
        };
        let (tx, _rx) = mpsc::unbounded_channel();
        let (stx, _srx) = mpsc::unbounded_channel();
        App::new(
            DaemonClient::new(&cfg).unwrap(),
            tx,
            stx,
            String::new(),
            None,
        )
    }

    fn remote_status(enabled: bool) -> RemoteAccessStatus {
        RemoteAccessStatus {
            supported: true,
            service: "active".into(),
            enabled,
            tailscale_ip: Some("100.64.1.2".into()),
            host: "h".into(),
            port: 7777,
            pairing_uri: Some("helm://pair".into()),
            qr_text: None,
            apk_url: None,
            apk_available: false,
            local_only: !enabled,
            address: None,
            transport: None,
            tunnel: None,
        }
    }

    fn remote_modal(app: &App) -> &crate::remote::RemoteModal {
        match &app.modal {
            Some(Modal::Remote(m)) => m,
            other => panic!("expected remote modal, got {other:?}"),
        }
    }

    fn load(app: &mut App, gen_id: u64, recovery: bool, enabled: bool) {
        app.handle_action(AppAction::RemoteLoaded {
            gen_id,
            recovery,
            result: Ok(remote_status(enabled)),
        });
    }

    #[tokio::test]
    async fn remote_enter_toggles_once_and_esc_returns_to_settings() {
        use crate::remote::Phase;
        let mut app = remote_app();
        app.remote_access = Some(remote_status(false));
        app.open_remote_modal((vec![], 0));
        assert_eq!(app.remote_phase, Phase::Idle);
        app.handle_key(key(KeyCode::Enter));
        assert_eq!(app.remote_phase, Phase::Sending);
        assert_eq!(remote_modal(&app).phase, Phase::Sending);
        // Close and reopen: the in-flight phase must survive, and Enter must not re-toggle.
        app.handle_key(key(KeyCode::Esc));
        assert!(app.popup_kind_open(PopupKind::Settings));
        app.open_remote_modal((vec![], 0));
        assert_eq!(remote_modal(&app).phase, Phase::Sending);
        app.handle_key(key(KeyCode::Char('R')));
        app.handle_key(key(KeyCode::Enter));
        assert_eq!(app.remote_phase, Phase::Sending);
    }

    #[tokio::test]
    async fn remote_enter_is_ignored_when_blocked() {
        let mut app = remote_app();
        let mut s = remote_status(false);
        s.tailscale_ip = None;
        app.remote_access = Some(s);
        app.open_remote_modal((vec![], 0));
        app.handle_key(key(KeyCode::Enter));
        assert!(app.remote_phase.is_idle());
    }

    #[tokio::test]
    async fn remote_toggle_result_transitions() {
        use crate::remote::Phase;
        let mut app = remote_app();
        app.open_remote_modal((vec![], 0));
        app.set_remote_phase(Phase::Sending);
        app.handle_action(AppAction::RemoteToggled(Err(
            "Tailscale not detected".into()
        )));
        assert!(app.remote_phase.is_idle());
        assert_eq!(
            remote_modal(&app).error.as_deref(),
            Some("Tailscale not detected")
        );
        app.set_remote_phase(Phase::Sending);
        app.handle_action(AppAction::RemoteToggled(Ok(true)));
        assert_eq!(app.remote_phase, Phase::Restarting(true));
        assert_eq!(remote_modal(&app).phase, Phase::Restarting(true));
    }

    #[tokio::test]
    async fn stale_remote_loads_are_ignored() {
        use crate::remote::Phase;
        let mut app = remote_app();
        app.open_remote_modal((vec![], 0));
        let stale = app.remote_gen;
        app.fetch_remote_access();
        // Older generation is dropped.
        load(&mut app, stale, false, true);
        assert!(app.remote_access.is_none());
        // A plain load while Restarting must not reset the phase or the status.
        app.handle_action(AppAction::RemoteToggled(Ok(true)));
        let cur = app.remote_gen;
        load(&mut app, cur, false, false);
        assert_eq!(app.remote_phase, Phase::Restarting(true));
        assert!(app.remote_access.is_none());
        // Only the current recovery result finishes it; an older recovery id is ignored.
        let rec = app.remote_recovery;
        load(&mut app, rec + 1, true, true);
        assert_eq!(app.remote_phase, Phase::Restarting(true));
        load(&mut app, rec, true, true);
        assert!(app.remote_phase.is_idle());
        assert!(app.remote_access.as_ref().unwrap().enabled);
        assert!(remote_modal(&app).status.as_ref().unwrap().enabled);
        // A plain fetch that was in flight before recovery finished is now stale.
        let before = app.remote_access.clone();
        let g = app.remote_gen;
        load(&mut app, g - 1, false, false);
        assert_eq!(
            app.remote_access.as_ref().unwrap().enabled,
            before.unwrap().enabled
        );
        // Reopening while a toggle is in flight must not start a fetch.
        app.set_remote_phase(Phase::Restarting(true));
        let g = app.remote_gen;
        app.open_remote_modal((vec![], 0));
        assert_eq!(app.remote_gen, g);
        app.set_remote_phase(Phase::Idle);
        // Recovery errors surface and unblock the modal.
        app.handle_action(AppAction::RemoteToggled(Ok(false)));
        let rec = app.remote_recovery;
        app.handle_action(AppAction::RemoteLoaded {
            gen_id: rec,
            recovery: true,
            result: Err("boom".into()),
        });
        assert!(app.remote_phase.is_idle());
        assert_eq!(remote_modal(&app).error.as_deref(), Some("boom"));
    }

    /// Answers every request with `body` until the returned task is aborted.
    async fn serve_json(addr: &str, body: String) -> (String, tokio::task::JoinHandle<()>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind(addr).await.unwrap();
        let addr = listener.local_addr().unwrap().to_string();
        let task = tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                let _ = stream.read(&mut [0u8; 4096]).await;
                let res = format!(
                    "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(res.as_bytes()).await;
            }
        });
        (addr, task)
    }

    #[tokio::test]
    async fn address_change_waits_for_the_restarted_daemon() {
        // Serves both /api/health and /api/remote-access; `service` tells the two daemons apart.
        let body = |service: &str| {
            serde_json::json!({
                "ok": true, "version": "1", "projectsRoot": "", "supported": true, "service": service,
                "enabled": true, "tailscaleIp": null, "host": "127.0.0.1", "port": 1,
                "pairingUri": null, "qrText": null, "apkUrl": null, "apkAvailable": false,
                "localOnly": false, "address": "https://a"
            })
            .to_string()
        };
        let (addr, old) = serve_json("127.0.0.1:0", body("old")).await;
        let cfg = crate::config::TuiConfig {
            base_url: format!("http://{addr}"),
            auth_token: "test".into(),
            projects_root: None,
        };
        let client = DaemonClient::new(&cfg).unwrap();
        client
            .health()
            .await
            .expect("the mock must pass for a healthy daemon");
        let (tx, mut rx) = mpsc::unbounded_channel();
        let (stx, _srx) = mpsc::unbounded_channel();
        let mut app = App::new(client, tx, stx, String::new(), None);
        while rx.try_recv().is_ok() {}
        app.finish_remote_address(Ok(crate::protocol::SetRemoteAddressResponse {
            enabled: true,
            restarting: true,
        }));
        // The daemon restarts a few seconds after it answered.
        tokio::time::sleep(std::time::Duration::from_secs(3)).await;
        old.abort();
        let _ = old.await;
        tokio::time::sleep(std::time::Duration::from_secs(1)).await;
        let (_, new) = serve_json(&addr, body("new")).await;
        let service = loop {
            if let AppAction::RemoteLoaded { result, .. } = rx.recv().await.unwrap() {
                break result.unwrap().service;
            }
        };
        assert_eq!(service, "new");
        new.abort();
    }

    #[tokio::test]
    async fn remote_address_edit_flow() {
        use crate::protocol::SetRemoteAddressResponse as Saved;
        use crate::remote::Phase;
        let buf = |app: &App| remote_modal(app).edit.as_ref().map(|e| e.buf.clone());
        let mut app = remote_app();
        // Older daemon: no address field, no editor.
        app.remote_access = Some(remote_status(true));
        app.open_remote_modal((vec![], 0));
        app.handle_key(key(KeyCode::Char('e')));
        assert_eq!(buf(&app), None);
        let mut s = remote_status(true);
        s.address = Some(Some("https://a".into()));
        app.remote_access = Some(s.clone());
        app.open_remote_modal((vec![], 0));
        app.handle_key(key(KeyCode::Char('e')));
        // Unchanged value sends nothing.
        app.handle_key(key(KeyCode::Enter));
        assert!(app.remote_phase.is_idle() && buf(&app).is_none());
        app.handle_key(key(KeyCode::Char('e')));
        type_text(&mut app, "qre");
        app.handle_paste("x\ny".into());
        assert_eq!(buf(&app).as_deref(), Some("https://aqrexy"));
        // A status refresh leaves the text alone.
        let g = app.remote_gen;
        load(&mut app, g, false, true);
        assert_eq!(buf(&app).as_deref(), Some("https://aqrexy"));
        app.handle_key(key(KeyCode::Esc));
        assert!(buf(&app).is_none() && remote_modal(&app).error.is_none());
        // A failed save keeps the text and shows the daemon's error.
        // (The refresh above came from a daemon without the field: restore it.)
        app.remote_access = Some(s);
        app.open_remote_modal((vec![], 0));
        app.handle_key(key(KeyCode::Char('e')));
        type_text(&mut app, "b");
        app.handle_key(key(KeyCode::Enter));
        assert_eq!(app.remote_phase, Phase::Sending);
        app.handle_action(AppAction::RemoteAddressSaved(Err("bad address".into())));
        assert!(app.remote_phase.is_idle());
        assert_eq!(buf(&app).as_deref(), Some("https://ab"));
        assert_eq!(remote_modal(&app).error.as_deref(), Some("bad address"));
        let saved = |restarting| {
            AppAction::RemoteAddressSaved(Ok(Saved {
                enabled: true,
                restarting,
            }))
        };
        app.handle_action(saved(false));
        assert!(app.remote_phase.is_idle() && buf(&app).is_none());
        app.handle_action(saved(true));
        assert_eq!(app.remote_phase, Phase::Restarting(true));
    }

    #[tokio::test]
    async fn remote_transport_pending_custom_cloudflare_and_polling() {
        use crate::protocol::{SetRemoteAddressResponse as Saved, TunnelStatus};
        use crate::remote::Phase;

        let make = |transport: &str, state: &str, addr: Option<Option<String>>| {
            let mut s = remote_status(false);
            s.tailscale_ip = None;
            s.address = addr;
            s.transport = Some(transport.into());
            s.tunnel = Some(TunnelStatus {
                state: state.into(),
                url: None,
                error: None,
                download_bytes: 40_000_000,
                downloaded_bytes: 0,
            });
            s
        };

        let mut app = remote_app();
        // Custom without saved address: local selection + editor open, nothing sent.
        app.remote_access = Some(make("tailscale", "not_installed", Some(None)));
        app.open_remote_modal((vec![], 0));
        app.handle_key(key(KeyCode::Left));
        assert_eq!(remote_modal(&app).selected_transport(), "custom");
        assert!(remote_modal(&app).edit.is_some());
        assert!(app.remote_phase.is_idle());
        app.handle_key(key(KeyCode::Esc)); // close editor
        assert!(remote_modal(&app).edit.is_none());
        assert_eq!(remote_modal(&app).selected_transport(), "custom");

        // Cloudflare while not_installed: local pending selection, nothing sent yet.
        app.handle_key(key(KeyCode::Left));
        assert_eq!(remote_modal(&app).selected_transport(), "cloudflare");
        assert!(app.remote_phase.is_idle());
        assert!(!app.remote_polling);

        // Press d to install -> arms activation, enters Sending.
        app.handle_key(key(KeyCode::Char('d')));
        assert_eq!(app.remote_phase, Phase::Sending);
        assert!(remote_modal(&app).pending_cloudflare_activation);

        // Install returns downloading -> starts polling.
        app.handle_action(AppAction::RemoteTunnelAction {
            action: "install".into(),
            result: Ok(TunnelStatus {
                state: "downloading".into(),
                url: None,
                error: None,
                download_bytes: 40_000_000,
                downloaded_bytes: 5_000_000,
            }),
        });
        assert!(app.remote_phase.is_idle());
        assert!(app.remote_polling);

        // Download finishes -> sends transport switch once and disarms.
        let g = app.remote_gen;
        app.handle_action(AppAction::RemoteLoaded {
            gen_id: g,
            recovery: false,
            result: Ok(make("tailscale", "stopped", Some(None))),
        });
        assert_eq!(app.remote_phase, Phase::Sending);
        assert!(!remote_modal(&app).pending_cloudflare_activation);
        assert!(!app.remote_polling);

        // Transport switch returning restarting: true enters recovery flow.
        app.handle_action(AppAction::RemoteTransportSaved {
            transport: "cloudflare".into(),
            result: Ok(Saved {
                enabled: true,
                restarting: true,
            }),
        });
        assert_eq!(app.remote_phase, Phase::Restarting(true));

        // Closing modal stops polling immediately.
        app.set_remote_phase(Phase::Idle);
        let g = app.remote_gen;
        app.handle_action(AppAction::RemoteLoaded {
            gen_id: g,
            recovery: false,
            result: Ok(make("cloudflare", "publishing", Some(None))),
        });
        assert!(app.remote_polling);
        app.handle_key(key(KeyCode::Esc));
        assert!(!app.remote_polling);
    }

    #[tokio::test]
    async fn remote_review_fixes_stale_poll_error_reset_and_mouse_close() {
        use crate::protocol::TunnelStatus;
        use crate::remote::Phase;

        let make = |transport: &str, state: &str| {
            let mut s = remote_status(false);
            s.tailscale_ip = None;
            s.transport = Some(transport.into());
            s.tunnel = Some(TunnelStatus {
                state: state.into(),
                url: None,
                error: None,
                download_bytes: 40_000_000,
                downloaded_bytes: 0,
            });
            s
        };

        let mut app = remote_app();
        app.remote_access = Some(make("tailscale", "stopped"));
        app.open_remote_modal((vec![], 0));

        // Failed set_remote_transport clears selected_transport and pending activation.
        if let Some(Modal::Remote(m)) = &mut app.modal {
            m.selected_transport = Some("cloudflare".into());
            m.pending_cloudflare_activation = true;
        }
        let stale_gen = app.remote_gen;
        app.set_remote_phase(Phase::Sending);
        // Earlier in-flight GET must be discarded.
        assert!(app.remote_gen != stale_gen);
        app.handle_action(AppAction::RemoteLoaded {
            gen_id: stale_gen,
            recovery: false,
            result: Ok(make("cloudflare", "ready")),
        });
        assert_eq!(
            app.remote_access.as_ref().unwrap().transport.as_deref(),
            Some("tailscale")
        );

        app.handle_action(AppAction::RemoteTransportSaved {
            transport: "cloudflare".into(),
            result: Err("weak token".into()),
        });
        assert!(remote_modal(&app).selected_transport.is_none());
        assert!(!remote_modal(&app).pending_cloudflare_activation);
        assert_eq!(remote_modal(&app).selected_transport(), "tailscale");
        assert_eq!(remote_modal(&app).error.as_deref(), Some("weak token"));

        // Background poll load preserves m.error.
        app.fetch_remote_access_inner(true);
        let poll_gen = app.remote_gen;
        app.handle_action(AppAction::RemoteLoaded {
            gen_id: poll_gen,
            recovery: false,
            result: Ok(make("cloudflare", "publishing")),
        });
        assert_eq!(remote_modal(&app).error.as_deref(), Some("weak token"));
        assert!(app.remote_polling);

        // Mouse click outside modal closes Modal::Remote and stops polling immediately.
        app.layout.modal = Some(ratatui::layout::Rect::new(10, 10, 20, 10));
        app.apply_mouse(crossterm::event::MouseEvent {
            kind: crossterm::event::MouseEventKind::Down(crossterm::event::MouseButton::Left),
            column: 0,
            row: 0,
            modifiers: crossterm::event::KeyModifiers::NONE,
        });
        assert!(app.modal.is_none());
        assert!(!app.remote_polling);
    }

    fn type_text(app: &mut App, text: &str) {
        for c in text.chars() {
            app.handle_key(key(KeyCode::Char(c)));
        }
    }

    #[test]
    fn settings_input_modal_cancels_to_popup_and_reports_validation_errors() {
        let mut app = mk_app();
        app.modal = Some(Modal::Input(InputModal::new(
            InputKind::Price,
            "",
            (vec![0], 0),
        )));
        type_text(&mut app, "500");
        app.handle_key(key(KeyCode::Enter));
        let Some(Modal::Input(m)) = &app.modal else {
            panic!("input stays open on invalid value");
        };
        assert!(m.error.is_some());
        app.handle_key(key(KeyCode::Esc));
        assert!(app.popup_kind_open(PopupKind::Settings));
    }

    fn pending_input(app: &mut App, id: u64) {
        let mut m = InputModal::new(InputKind::Price, "", (vec![2], 0));
        m.req_id = Some(id);
        app.settings_pending = Some(id);
        app.modal = Some(Modal::Input(m));
    }

    #[test]
    fn finish_settings_mutation_ok_returns_to_settings_at_saved_position() {
        let mut app = mk_app();
        pending_input(&mut app, 1);
        app.finish_settings_mutation(
            1,
            Ok(SettingsMutation::Keys(ProviderKeysResponse {
                keys: vec![],
            })),
        );
        assert!(app.settings_pending.is_none());
        let Some(Modal::Popup(st)) = &app.modal else {
            panic!("back to settings");
        };
        assert_eq!(st.kind, PopupKind::Settings);
        assert_eq!(st.popup.position().1, 0);
        assert!(app.provider_keys.is_some());
    }

    #[test]
    fn finish_settings_mutation_err_shows_in_modal_and_unlocks() {
        let mut app = mk_app();
        pending_input(&mut app, 1);
        app.finish_settings_mutation(1, Err("HTTP 400: bad".into()));
        let Some(Modal::Input(m)) = &app.modal else {
            panic!("input stays");
        };
        assert_eq!(m.error.as_deref(), Some("HTTP 400: bad"));
        assert!(m.req_id.is_none());
        assert!(app.settings_pending.is_none());
    }

    #[test]
    fn stale_settings_completion_is_ignored_or_leaves_other_modal_alone() {
        let mut app = mk_app();
        pending_input(&mut app, 2);
        // Unknown id: nothing changes.
        app.finish_settings_mutation(1, Err("x".into()));
        assert_eq!(app.settings_pending, Some(2));
        assert!(matches!(&app.modal, Some(Modal::Input(m)) if m.error.is_none()));
        // Completion of a request whose modal was replaced must not touch the new modal.
        app.settings_pending = Some(3);
        app.finish_settings_mutation(3, Err("late".into()));
        let Some(Modal::Input(m)) = &app.modal else {
            panic!("input stays");
        };
        assert!(m.error.is_none());
        assert!(app.status_banner.contains("late"));
        // Enter is ignored while a mutation is pending.
        pending_input(&mut app, 4);
        if let Some(Modal::Input(m)) = &mut app.modal {
            m.req_id = None;
            m.push_str("0.3");
        }
        app.handle_key(key(KeyCode::Enter));
        assert!(matches!(&app.modal, Some(Modal::Input(m)) if m.req_id.is_none()));
        assert_eq!(app.settings_pending, Some(4));
    }

    #[test]
    fn real_defaults_hide_sidebar_and_focus_composer() {
        let cfg = crate::config::TuiConfig {
            base_url: "http://127.0.0.1:7890".into(),
            auth_token: "t".into(),
            projects_root: None,
        };
        let (tx, _rx) = mpsc::unbounded_channel();
        let (stx, _srx) = mpsc::unbounded_channel();
        let app = App::new(
            DaemonClient::new(&cfg).unwrap(),
            tx,
            stx,
            String::new(),
            None,
        );
        assert_eq!(app.composer_mode, ComposerMode::Insert);
    }

    #[test]
    fn slash_autocomplete_navigates_completes_and_closes() {
        let mut app = mk_app();
        app.active_session = Some(mk_session());
        type_text(&mut app, "/");
        assert!(app.slash_active());
        let groups = app.slash_entries();
        assert_eq!(groups[0].title, "TILLR");
        assert_eq!(groups[1].title, "AGY");
        // navigation
        app.handle_key(key(KeyCode::Down));
        assert_eq!(app.slash_selected, 1);
        app.handle_key(ctrl('p'));
        assert_eq!(app.slash_selected, 0);
        app.handle_key(ctrl('n'));
        app.handle_key(key(KeyCode::Up));
        assert_eq!(app.slash_selected, 0);
        // filter + Tab completes the helm command
        type_text(&mut app, "mo");
        assert_eq!(app.slash_selected, 0);
        app.handle_key(key(KeyCode::Tab));
        assert_eq!(app.composer, "/model");
        // Esc closes the popup, stays in Insert mode
        app.composer.clear();
        app.composer_cursor = 0;
        type_text(&mut app, "/c");
        assert!(app.slash_active());
        app.handle_key(key(KeyCode::Esc));
        assert!(!app.slash_active());
        assert_eq!(app.composer_mode, ComposerMode::Insert);
        assert_eq!(app.composer, "/c");
        // typing again re-opens it
        type_text(&mut app, "o");
        assert!(app.slash_active());
    }

    #[test]
    fn slash_dismissal_does_not_stick_after_clearing_composer() {
        let mut app = mk_app();
        type_text(&mut app, "/c");
        app.handle_key(key(KeyCode::Esc));
        assert!(!app.slash_active());
        app.handle_key(ctrl('u'));
        assert!(app.composer.is_empty());
        type_text(&mut app, "/c");
        assert!(app.slash_active());
    }

    fn mk_conv(id: &str, cwd: &str) -> ConversationSummary {
        ConversationSummary {
            id: id.into(),
            agent: AgentType::Claude,
            title: format!("chat {id}"),
            cwd: cwd.into(),
            project_cwd: None,
            updated_at: String::new(),
            running: false,
            running_subagents: 0,
            automated: false,
        }
    }

    #[test]
    fn chats_popup_lists_current_folder_first_and_handles_empty() {
        let mut app = mk_app_with_cwd("/work/a", None);
        app.open_chats_popup();
        assert!(app.modal.is_none());
        assert_eq!(app.status_banner, "No chats yet");

        app.conversations = vec![
            mk_conv("1", "/work/b"),
            mk_conv("2", "/work/a/sub"),
            mk_conv("3", "/work/c"),
            mk_conv("4", "/work/a"),
        ];
        app.open_chats_popup();
        let Some(Modal::Popup(st)) = &app.modal else {
            panic!("expected popup");
        };
        let titles: Vec<_> = st.popup.items().iter().map(|i| i.label.as_str()).collect();
        assert_eq!(titles, vec!["chat 2", "chat 4", "chat 1", "chat 3"]);
    }

    #[test]
    fn chats_popup_marks_unread_conversations() {
        let mut app = mk_app_with_cwd("/work/a", None);
        app.conversations = vec![mk_conv("1", "/work/a"), mk_conv("2", "/work/a")];
        app.unread_notifications = vec![crate::protocol::NotificationItem {
            id: "n1".into(),
            session_id: "s1".into(),
            conversation_id: Some("2".into()),
            schedule_id: None,
            agent: crate::protocol::AgentType::Claude.into(),
            project_name: "a".into(),
            cwd: "/work/a".into(),
            preview: String::new(),
            kind: crate::protocol::NotificationKind::TurnComplete,
            created_at: String::new(),
            read: false,
        }];
        app.open_chats_popup();
        let Some(Modal::Popup(st)) = &app.modal else {
            panic!("expected popup");
        };
        let labels: Vec<_> = st.popup.items().iter().map(|i| i.label.as_str()).collect();
        assert!(labels.contains(&"✉ chat 2"));
        assert!(labels.contains(&"chat 1"));
    }

    #[test]
    fn schedule_notifications_deserialize_with_schedule_id() {
        for (wire, expected) in [
            ("schedule_started", NotificationKind::ScheduleStarted),
            ("schedule_completed", NotificationKind::ScheduleCompleted),
            ("schedule_failed", NotificationKind::ScheduleFailed),
        ] {
            let json = format!(
                r#"{{
                    "id":"n-1",
                    "sessionId":"s-9",
                    "scheduleId":"job-42",
                    "agent":"claude",
                    "projectName":"repo",
                    "cwd":"/repo",
                    "preview":"done",
                    "kind":"{wire}",
                    "createdAt":"2026-12-27T09:00:00Z",
                    "read":false
                }}"#
            );
            let item: NotificationItem = serde_json::from_str(&json).unwrap();
            assert_eq!(item.kind, expected);
            assert_eq!(item.schedule_id.as_deref(), Some("job-42"));
        }

        // Daemon emits `agent: "native"` for shell and follow_up schedule notifications.
        let created_json = r#"{"type":"created","notification":{
            "id":"n-nat","sessionId":"s-nat","scheduleId":"j-shell","agent":"native",
            "projectName":"repo","cwd":"/repo","preview":"shell failed","kind":"schedule_failed",
            "createdAt":"2026-12-27T09:00:00Z","read":false
        }}"#;
        let created: NotificationStreamEvent = serde_json::from_str(created_json).unwrap();
        assert!(matches!(
            created,
            NotificationStreamEvent::Created { notification }
                if notification.agent.as_str() == "native"
                    && notification.kind == NotificationKind::ScheduleFailed
        ));

        let snap_json = r#"{"type":"snapshot","notifications":[{
            "id":"n-nat2","sessionId":"s-nat2","scheduleId":"j-fu","agent":"native",
            "projectName":"repo","cwd":"/repo","preview":"done","kind":"schedule_completed",
            "createdAt":"2026-12-27T09:00:00Z","read":false
        }]}"#;
        let snap: NotificationStreamEvent = serde_json::from_str(snap_json).unwrap();
        assert!(matches!(
            snap,
            NotificationStreamEvent::Snapshot { notifications }
                if notifications.len() == 1
                    && notifications[0].agent.as_str() == "native"
                    && notifications[0].kind == NotificationKind::ScheduleCompleted
        ));
    }

    #[test]
    fn schedules_command_error_restores_composer_text() {
        let mut app = mk_app_with_cwd("/work/a", None);
        app.composer = "/schedules add --every 1h --shell cargo test".into();
        app.composer_cursor = app.composer.chars().count();
        app.send_composer_message();
        assert_eq!(app.composer, "/schedules add --every 1h --shell cargo test");
        assert!(app.status_banner.contains("--shell"));
    }

    #[tokio::test]
    async fn open_schedule_run_session_preserves_job_model_and_effort_with_notification() {
        let mut app = mk_app_with_cwd("/work/a", None);
        app.unread_notifications = vec![NotificationItem {
            id: "n-sched".into(),
            session_id: "sess-sched".into(),
            conversation_id: None,
            schedule_id: Some("j1".into()),
            agent: AgentType::Claude.into(),
            project_name: "proj".into(),
            cwd: "/work/from-notif".into(),
            preview: "started".into(),
            kind: NotificationKind::ScheduleStarted,
            created_at: String::new(),
            read: false,
        }];
        let job = ScheduleJob {
            pending_external_approval: None,
            id: "j1".into(),
            name: "Nightly".into(),
            trigger: schedules::ScheduleTrigger::Interval { every_ms: 60_000 },
            action: ScheduleAction::NewSession {
                require_approval_for_external_github: None,
                cwd: "/work/from-job".into(),
                agent: schedules::ScheduleAgent::Known(AgentType::Agy),
                prompt: "go".into(),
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
            missed_policy: schedules::ScheduleMissedPolicy::Skip,
            status: schedules::ScheduleJobStatus::Running,
            created_at: String::new(),
            updated_at: String::new(),
            next_run_at: None,
            last_run_at: None,
            last_run_id: None,
            last_error: None,
            quota_status: None,
            run_count: 1,
        };
        app.lost_reopen = Some((mk_conv("c-old", "/work/old"), 2));
        app.reopen_base_len = Some(4);
        app.handoff_continued = Some(HandoffTarget {
            agent: AgentType::Claude,
            session_id: "h-1".into(),
            model: None,
        });
        app.open_schedule_run_session("sess-sched".into(), Some(&job));
        assert!(app.lost_reopen.is_none());
        assert!(app.reopen_base_len.is_none());
        assert!(app.handoff_continued.is_none());
        let s = app.active_session.as_ref().unwrap();
        assert_eq!(s.session_id, "sess-sched");
        assert_eq!(s.agent, AgentType::Claude);
        assert_eq!(s.cwd, "/work/from-notif");
        assert_eq!(s.model.as_deref(), Some("claude-sonnet-4"));
        assert_eq!(s.effort, Some(EffortLevel::High));
        assert!(app.modal.is_none());
        if let Some(h) = app.stream_handle.take() {
            h.abort();
        }
    }

    #[test]
    fn slash_enter_runs_tillr_command_locally() {
        let mut app = mk_app();
        type_text(&mut app, "/qu");
        app.handle_key(key(KeyCode::Enter));
        assert!(app.should_quit);
        assert!(app.composer.is_empty());

        let mut app = mk_app();
        type_text(&mut app, "/copy");
        app.handle_key(key(KeyCode::Esc)); // close popup
        app.handle_key(key(KeyCode::Enter)); // submit typed text
        assert!(matches!(
            app.modal,
            Some(Modal::Popup(PopupState {
                kind: PopupKind::Copy,
                ..
            }))
        ));
    }

    #[test]
    fn slash_enter_inserts_agent_insert_command() {
        let mut app = mk_app();
        app.active_session = Some(mk_session());
        type_text(&mut app, "/pla");
        app.handle_key(key(KeyCode::Enter));
        assert_eq!(app.composer, "/plan ");
        assert_eq!(app.composer_cursor, 6);
        assert!(!app.slash_active());
    }

    #[test]
    fn slash_inactive_in_normal_mode_or_with_space() {
        let mut app = mk_app();
        app.composer = "/model x".into();
        assert!(!app.slash_active());
        app.composer = "/model".into();
        assert!(app.slash_active());
        app.composer_mode = ComposerMode::Normal;
        assert!(!app.slash_active());
    }

    #[test]
    fn copy_popup_lists_three_targets() {
        let mut app = mk_app();
        app.open_copy_popup();
        let Some(Modal::Popup(st)) = &app.modal else {
            panic!("expected popup");
        };
        assert_eq!(st.popup.items().len(), 3);
        // Esc closes a root-level popup
        app.handle_key(key(KeyCode::Esc));
        assert!(app.modal.is_none());
    }

    #[test]
    fn whole_chat_markdown_formats_roles_and_tool_calls() {
        let mk = |role, text: &str, tools: Option<Vec<ToolCallBlock>>| ChatMessage {
            id: "x".into(),
            role,
            text: text.into(),
            images: None,
            thinking: None,
            tool_calls: tools,
            parts: None,
            question_options: None,
            usage: None,
            context_tokens: None,
            context_window: None,
            created_at: String::new(),
            source: None,
        };
        let msgs = vec![
            mk(MessageRole::User, "fix it", None),
            mk(
                MessageRole::Assistant,
                "Done.",
                Some(vec![ToolCallBlock {
                    id: "t".into(),
                    name: "Edit".into(),
                    input: serde_json::Value::Null,
                    output: None,
                    status: ToolStatus::Done,
                    parent_tool_use_id: None,
                }]),
            ),
            mk(MessageRole::Assistant, "  ", None),
        ];
        let md = format_chat_markdown(&msgs, "claude");
        assert_eq!(
            md,
            "## You\n\nfix it\n\n## Claude\n\nDone.\n\n_Tool calls: Edit (done)_\n"
        );
    }

    fn key(code: KeyCode) -> KeyEvent {
        KeyEvent::new(code, KeyModifiers::NONE)
    }

    fn ctrl(c: char) -> KeyEvent {
        KeyEvent::new(KeyCode::Char(c), KeyModifiers::CONTROL)
    }

    #[test]
    fn tab_and_ctrl_w_never_change_vim_mode() {
        let mut app = vim_app("abc", ComposerMode::Insert);
        for mode in [ComposerMode::Insert, ComposerMode::Normal] {
            app.composer_mode = mode;
            for k in [
                key(KeyCode::Tab),
                key(KeyCode::BackTab),
                ctrl('w'),
                key(KeyCode::Char('j')),
            ] {
                app.handle_key(k);
                assert_eq!(app.composer_mode, mode);
            }
        }
    }

    #[test]
    fn chat_transcript_scroll_keys() {
        let mut app = mk_app();
        app.chat_scroll = 100;
        app.handle_key(alt('j'));
        assert_eq!(app.chat_scroll, 102);
        app.handle_key(alt('k'));
        assert_eq!(app.chat_scroll, 100);
        app.handle_key(key(KeyCode::PageDown));
        assert_eq!(app.chat_scroll, 124);
        app.handle_key(key(KeyCode::PageUp));
        assert_eq!(app.chat_scroll, 100);
        app.handle_key(alt('g'));
        app.handle_key(alt('g'));
        assert_eq!(app.chat_scroll, 0);
        assert!(!app.auto_scroll);
        app.handle_key(alt('G'));
        assert!(app.auto_scroll);
    }

    #[test]
    fn vim_composer_editing_motions() {
        let mut app = mk_app();
        app.vim_mode = true;
        assert_eq!(app.composer_mode, ComposerMode::Insert);

        for ch in "hello world test".chars() {
            app.handle_key(key(KeyCode::Char(ch)));
        }
        assert_eq!(app.composer, "hello world test");

        // Esc -> vim NORMAL, b -> start of "test", C -> change to end
        app.handle_key(key(KeyCode::Esc));
        assert_eq!(app.composer_mode, ComposerMode::Normal);
        app.handle_key(key(KeyCode::Char('b')));
        app.handle_key(KeyEvent::new(KeyCode::Char('C'), KeyModifiers::SHIFT));
        assert_eq!(app.composer, "hello world ");
        assert_eq!(app.composer_mode, ComposerMode::Insert);

        for ch in "vim".chars() {
            app.handle_key(key(KeyCode::Char(ch)));
        }
        assert_eq!(app.composer, "hello world vim");

        // Esc -> vim NORMAL, dd clears composer
        app.handle_key(key(KeyCode::Esc));
        app.handle_key(key(KeyCode::Char('d')));
        app.handle_key(key(KeyCode::Char('d')));
        assert!(app.composer.is_empty());

        // q does not quit from Composer NORMAL mode
        app.handle_key(key(KeyCode::Char('q')));
        assert!(!app.should_quit);

        // ZZ no longer quits from NORMAL, and types "ZZ" in INSERT
        for mode in [ComposerMode::Normal, ComposerMode::Insert] {
            app.composer_mode = mode;
            app.handle_key(KeyEvent::new(KeyCode::Char('Z'), KeyModifiers::SHIFT));
            app.handle_key(KeyEvent::new(KeyCode::Char('Z'), KeyModifiers::SHIFT));
            assert!(!app.should_quit);
        }
        assert_eq!(app.composer, "ZZ");

        // Alt+e opens the Chats popup even from Composer INSERT mode without typing 'e'
        app.conversations.push(sample_conv("c1", "Alpha", "/tmp/a"));
        app.handle_key(KeyEvent::new(KeyCode::Char('e'), KeyModifiers::ALT));
        assert!(matches!(&app.modal, Some(Modal::Popup(st)) if st.kind == PopupKind::Chats));
        assert_eq!(app.composer, "ZZ");
    }

    #[test]
    fn mouse_click_and_scroll_interactions() {
        let mut app = mk_app();
        app.layout = LayoutAreas {
            header: Rect::new(0, 0, 100, 3),
            session_bar: Rect::new(34, 3, 66, 3),
            session_agent: Rect::default(),
            chat: Rect::new(34, 6, 66, 12),
            composer: Rect::new(34, 18, 66, 5),
            modal: None,
        };
        app.chat_max_scroll = 30;
        app.chat_scroll = 15;
        app.auto_scroll = false;

        // Click on composer focuses Composer in Insert mode
        app.handle_mouse(MouseEvent {
            kind: MouseEventKind::Down(MouseButton::Left),
            column: 40,
            row: 20,
            modifiers: KeyModifiers::NONE,
        });
        assert_eq!(app.composer_mode, ComposerMode::Insert);

        // Scroll up on chat decreases chat_scroll
        app.handle_mouse(MouseEvent {
            kind: MouseEventKind::ScrollUp,
            column: 50,
            row: 10,
            modifiers: KeyModifiers::NONE,
        });
        assert_eq!(app.chat_scroll, 12);

        // Clicking the chat keeps the composer typing
        app.handle_mouse(MouseEvent {
            kind: MouseEventKind::Down(MouseButton::Left),
            column: 50,
            row: 10,
            modifiers: KeyModifiers::NONE,
        });
        assert_eq!(app.composer_mode, ComposerMode::Insert);
        app.handle_key(key(KeyCode::Char('x')));
        assert_eq!(app.composer, "x");

        // Clicking outside an open modal closes it
        app.modal = Some(Modal::Help);
        app.layout.modal = Some(Rect::new(20, 5, 60, 15));
        app.handle_mouse(MouseEvent {
            kind: MouseEventKind::Down(MouseButton::Left),
            column: 2,
            row: 2,
            modifiers: KeyModifiers::NONE,
        });
        assert!(app.modal.is_none());
    }

    #[tokio::test]
    async fn new_chat_modal_shows_all_agent_pills_at_80_cols() {
        let mut term = ratatui::Terminal::new(ratatui::backend::TestBackend::new(80, 24)).unwrap();
        let mut app = mk_app();
        app.handle_key(alt('N'));
        term.draw(|f| crate::ui::draw(f, &mut app)).unwrap();
        let buf = term.backend().buffer().clone();
        let text: String = (0..buf.area.height)
            .map(|y| {
                (0..buf.area.width)
                    .map(|x| buf[(x, y)].symbol().to_string())
                    .collect::<String>()
            })
            .collect::<Vec<_>>()
            .join("\n");
        for name in ["agy", "claude", "opencode", "codex", "copilot"] {
            assert!(
                text.contains(&format!(" {name} ")),
                "{name} missing:\n{text}"
            );
        }
    }

    #[test]
    fn agent_next_prev_follow_all_order_and_wrap() {
        for (i, a) in AgentType::ALL.into_iter().enumerate() {
            assert_eq!(a.next(), AgentType::ALL[(i + 1) % AgentType::ALL.len()]);
            assert_eq!(a.next().prev(), a);
        }
        assert_eq!(AgentType::Copilot.next(), AgentType::Agy);
        assert_eq!(AgentType::Agy.prev(), AgentType::Copilot);
    }

    #[tokio::test]
    async fn statusline_click_opens_model_picker_on_model_block_and_system_elsewhere() {
        let mut term = ratatui::Terminal::new(ratatui::backend::TestBackend::new(100, 20)).unwrap();
        let mut app = mk_app();
        app.active_session = Some(idle_claude());
        term.draw(|f| crate::ui::draw(f, &mut app)).unwrap();
        let bar = app.layout.session_bar;
        assert!(bar.width > 0 && bar.y == 19, "{bar:?}");
        let click = |app: &mut App, column: u16| {
            app.handle_mouse(MouseEvent {
                kind: MouseEventKind::Down(MouseButton::Left),
                column,
                row: 19,
                modifiers: KeyModifiers::NONE,
            });
        };
        let agent = app.layout.session_agent;
        assert!(agent.width > 0 && agent.x == bar.x && agent.width < bar.width);
        click(&mut app, bar.right() - 1);
        assert!(matches!(app.modal, Some(Modal::ModelPicker(_))));
        app.modal = None;
        click(&mut app, 1);
        assert!(matches!(app.modal, Some(Modal::SystemDetail)));
        app.modal = None;

        // Agent block in a draft opens the subscription picker.
        app.start_draft(AgentType::Claude, "/tmp/proj".into(), None);
        term.draw(|f| crate::ui::draw(f, &mut app)).unwrap();
        let agent = app.layout.session_agent;
        assert!(agent.width > 0);
        click(&mut app, agent.x + 1);
        assert!(matches!(&app.modal, Some(Modal::Popup(st)) if st.kind == PopupKind::Sub));
        app.modal = None;

        // Agent block in a started chat opens the handoff modal.
        let mut app = app_with_started_chat().await;
        term.draw(|f| crate::ui::draw(f, &mut app)).unwrap();
        let agent = app.layout.session_agent;
        click(&mut app, agent.x + 1);
        assert!(matches!(&app.modal, Some(Modal::Handoff(m)) if m.target.is_none()));
    }

    #[test]
    fn switching_sessions_never_drops_history_regardless_of_arrival_order() {
        let mut app = mk_app();
        app.open_req_id = 2;

        // Stale history from request 1 must be ignored
        app.handle_action(AppAction::HistoryLoaded {
            req_id: 1,
            result: Ok(vec![ChatMessage {
                id: "old".into(),
                role: MessageRole::User,
                text: "stale".into(),
                images: None,
                thinking: None,
                tool_calls: None,
                parts: None,
                question_options: None,
                usage: None,
                context_tokens: None,
                context_window: None,
                created_at: String::new(),
                source: None,
            }]),
        });
        assert!(app.messages.is_empty());

        // History for request 2 arrives BEFORE SessionCreated -> must be kept!
        app.handle_action(AppAction::HistoryLoaded {
            req_id: 2,
            result: Ok(vec![ChatMessage {
                id: "m1".into(),
                role: MessageRole::User,
                text: "hello".into(),
                images: None,
                thinking: None,
                tool_calls: None,
                parts: None,
                question_options: None,
                usage: None,
                context_tokens: None,
                context_window: None,
                created_at: String::new(),
                source: None,
            }]),
        });
        assert_eq!(app.messages.len(), 1);
        assert_eq!(app.messages[0].text, "hello");
    }

    #[test]
    fn mid_turn_replay_replaces_partial_assistant_without_duplicating_user() {
        let mut messages = vec![
            ChatMessage {
                id: "u1".into(),
                role: MessageRole::User,
                text: "fallo\n\n[Attached image: /tmp/shot.jpg — inspect this image file with read_file]".into(),
                images: None,
                thinking: None,
                tool_calls: None,
                parts: None,
                question_options: None,
                usage: None,
                context_tokens: None,
                context_window: None,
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
                context_tokens: None,
                context_window: None,
                created_at: String::new(),
                source: None,
            },
        ];
        let mut start_new = true;
        apply_stream_event(
            &mut messages,
            None,
            &mut start_new,
            &SequencedEvent {
                seq: 10,
                timestamp: String::new(),
                event: StreamEventPayload::UserMessage {
                    text: "fallo".into(),
                    images: None,
                    source: None,
                },
            },
        );
        apply_stream_event(
            &mut messages,
            None,
            &mut start_new,
            &SequencedEvent {
                seq: 11,
                timestamp: String::new(),
                event: StreamEventPayload::TextDelta {
                    text: "full reply".into(),
                },
            },
        );
        assert_eq!(messages.len(), 2);
        assert_eq!(messages[0].role, MessageRole::User);
        assert!(messages[0].text.starts_with("fallo"));
        assert_eq!(messages[1].role, MessageRole::Assistant);
        assert_eq!(messages[1].text, "full reply");
    }

    fn draft_response(agent: &str) -> CreateSessionResponse {
        serde_json::from_str(&format!(
            r#"{{"sessionId":"sess-1","agent":"{agent}","cwd":"/tmp/proj","status":"idle"}}"#
        ))
        .unwrap()
    }

    #[tokio::test]
    async fn swap_client_clears_stuck_guards_and_replaces_channels() {
        use crate::connection::{ClientSettings, Mode, Source};
        let mut app = mk_app();
        app.settings_pending = Some(7);
        app.options_in_flight = true;
        app.remote_phase = crate::remote::Phase::Restarting(true);
        app.daemon_online = true;
        app.projects_root = Some("/old".into());
        app.connection.begin();
        let cfg = crate::config::TuiConfig {
            base_url: "http://100.1.2.3:7890".into(),
            auth_token: "tok".into(),
            projects_root: None,
        };
        let settings = ClientSettings {
            mode: Mode::Remote,
            remote_url: cfg.base_url.clone(),
            remote_token: "tok".into(),
        };
        app.swap_client(&cfg, settings);
        assert_eq!(app.client.base_url(), "http://100.1.2.3:7890");
        assert!(app.settings_pending.is_none() && !app.options_in_flight);
        assert!(app.remote_phase.is_idle() && !app.daemon_online);
        assert!(app.projects_root.is_none());
        assert!(!app.connection.busy);
        assert_eq!(app.connection.source, Source::Settings);
        assert!(app.take_new_receivers().is_some());
        assert!(app.take_new_receivers().is_none());
    }

    #[test]
    fn connection_draft_is_inert_while_busy() {
        let mut app = mk_app();
        app.connection.begin();
        app.run_settings_action("conn:mode");
        app.run_settings_action("conn:url");
        assert!(!app.connection.remote);
        assert!(app.modal.is_none());
    }

    fn temp_state_path() -> std::path::PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        std::env::temp_dir().join(format!("lazytillr-app-test-{nanos}/state.json"))
    }

    #[test]
    fn start_draft_is_client_side_and_uses_given_agent_and_folder() {
        let mut app = mk_app();
        app.start_draft(AgentType::Codex, "/tmp/proj".into(), None);
        let s = app.active_session.as_ref().unwrap();
        assert!(s.draft && app.is_draft());
        assert!(s.session_id.is_empty());
        assert_eq!(s.agent, AgentType::Codex);
        assert_eq!(s.cwd, "/tmp/proj");
        assert_eq!(s.title, "New (proj)");
    }

    #[test]
    fn n_creates_draft_with_last_agent_not_a_modal() {
        let mut app = mk_app_with_cwd("/tmp/proj", None);
        app.last_agent = AgentType::Opencode;
        app.handle_key(alt('n'));
        assert!(app.modal.is_none());
        let s = app.active_session.as_ref().unwrap();
        assert!(s.draft);
        assert_eq!(s.agent, AgentType::Opencode);
        assert_eq!(s.cwd, "/tmp/proj");
    }

    #[test]
    fn new_in_modal_defaults_to_last_agent_and_creates_draft() {
        let mut app = mk_app_with_cwd("/tmp/proj", None);
        app.last_agent = AgentType::Claude;
        app.projects = vec![ProjectInfo {
            name: "other".into(),
            path: "/tmp/other".into(),
        }];
        app.handle_key(alt('N'));
        match &app.modal {
            Some(Modal::NewChat(m)) => assert_eq!(m.agent, AgentType::Claude),
            other => panic!("expected NewChat, got {other:?}"),
        }
        app.handle_key(key(KeyCode::Enter));
        assert!(app.modal.is_none());
        let s = app.active_session.as_ref().unwrap();
        assert!(s.draft);
        assert_eq!(s.cwd, "/tmp/other");
        assert_eq!(s.agent, AgentType::Claude);
    }

    #[test]
    fn draft_settings_are_local_and_go_into_create_request() {
        let mut app = mk_app();
        app.start_draft(
            AgentType::Claude,
            "/tmp/proj".into(),
            Some(ClaudePermissionMode::Auto),
        );
        app.active_session
            .as_mut()
            .unwrap()
            .apply_update(&UpdateSessionRequest {
                model: Some(Some("opus".into())),
                disable_skills: Some(true),
                enabled_mcps: Some(Some(vec![])),
                ..Default::default()
            });
        let req = app.active_session.as_ref().unwrap().create_request();
        assert_eq!(req.agent, AgentType::Claude);
        assert_eq!(req.cwd, "/tmp/proj");
        assert_eq!(req.model.as_deref(), Some("opus"));
        assert_eq!(req.disable_skills, Some(true));
        assert_eq!(req.safe_mode, None);
        assert_eq!(req.enabled_mcps, Some(vec![]));
        assert_eq!(req.permission_mode, Some(ClaudePermissionMode::Auto));
        // Cancel is a no-op without a daemon session.
        app.cancel_active_turn();
        assert_eq!(app.status_banner, "Nothing to cancel");
    }

    #[tokio::test]
    async fn first_message_creates_session_then_locks_subscription() {
        let path = temp_state_path();
        let mut app = mk_app();
        app.set_state_path(Some(path.clone()));
        app.start_draft(AgentType::Claude, "/tmp/proj".into(), None);
        app.composer = "hello".into();
        app.send_composer_message();

        // Still a draft while the daemon session is being created.
        assert!(app.is_draft());
        assert!(app.is_running());
        assert_eq!(app.messages.len(), 1);
        assert_eq!(app.messages[0].text, "hello");
        assert_eq!(crate::config::load_last_agent(&path), None);
        let req_id = app.open_req_id;

        app.handle_action(AppAction::DraftCreated {
            req_id,
            title: "New (proj)".into(),
            permission_mode: None,
            result: Ok(draft_response("claude")),
            text: "hello".into(),
            images: None,
        });
        let s = app.active_session.as_ref().unwrap();
        assert!(!s.draft);
        assert_eq!(s.session_id, "sess-1");
        assert_eq!(s.status, SessionStatus::Running);
        assert_eq!(app.last_agent, AgentType::Claude);
        assert_eq!(
            crate::config::load_last_agent(&path),
            Some(AgentType::Claude)
        );

        // Subscription is now locked.
        app.open_sub_popup();
        assert!(app.modal.is_none());
        assert!(app.status_banner.contains("/handoff"));
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[tokio::test]
    async fn animates_while_a_subagent_runs_after_the_turn() {
        let mut app = mk_app();
        app.start_draft(AgentType::Agy, "/tmp/proj".into(), None);
        assert!(!app.is_animating());
        app.active_session
            .as_mut()
            .unwrap()
            .subagents
            .push(SubagentInfo {
                id: "s1".into(),
                name: "Explore".into(),
                status: SubagentStatus::Running,
                kind: None,
                engine: None,
                tool_use_id: None,
                activity: None,
                tool_count: None,
                recent_tools: None,
                branch: None,
                changed_files: None,
                summary: None,
                error: None,
                started_at: "2026-12-22T10:00:00Z".into(),
                ended_at: None,
            });
        assert!(!app.is_running());
        assert!(app.is_animating());
        app.active_session.as_mut().unwrap().subagents[0].status = SubagentStatus::Done;
        assert!(!app.is_animating());
    }

    #[tokio::test]
    async fn failed_creation_restores_draft_and_text() {
        let mut app = mk_app();
        app.start_draft(AgentType::Agy, "/tmp/proj".into(), None);
        app.composer = "hello".into();
        app.send_composer_message();
        let req_id = app.open_req_id;
        app.handle_action(AppAction::DraftCreated {
            req_id,
            title: "t".into(),
            permission_mode: None,
            result: Err("boom".into()),
            text: "hello".into(),
            images: None,
        });
        assert!(app.is_draft());
        assert!(!app.is_running());
        assert!(app.messages.is_empty());
        assert_eq!(app.composer, "hello");
        assert!(app.status_banner.contains("boom"));
    }

    fn push_msg(app: &mut App, role: MessageRole, text: &str) {
        app.messages.push(ChatMessage {
            id: format!("t-{}", app.messages.len()),
            role,
            text: text.into(),
            images: None,
            thinking: None,
            tool_calls: None,
            parts: None,
            question_options: None,
            usage: None,
            context_tokens: None,
            context_window: None,
            created_at: String::new(),
            source: None,
        });
    }

    /// Claude chat with a created (non-draft) session and one exchange.
    async fn app_with_started_chat() -> App {
        let mut app = mk_app();
        app.start_draft(AgentType::Claude, "/tmp/proj".into(), None);
        app.composer = "fix the bug".into();
        app.send_composer_message();
        let req_id = app.open_req_id;
        app.handle_action(AppAction::DraftCreated {
            req_id,
            title: "New (proj)".into(),
            permission_mode: None,
            result: Ok(draft_response("claude")),
            text: "fix the bug".into(),
            images: None,
        });
        push_msg(&mut app, MessageRole::Assistant, "Fixed it.");
        app
    }

    #[test]
    fn handoff_refused_without_session_draft_or_context() {
        let mut app = mk_app();
        app.execute_tillr_command(TillrCommand::Handoff);
        assert!(app.modal.is_none());
        app.start_draft(AgentType::Claude, "/tmp/proj".into(), None);
        app.execute_tillr_command(TillrCommand::Handoff);
        assert!(app.modal.is_none());
        assert!(app.status_banner.contains("/sub"));
    }

    fn handoff_modal(app: &App) -> &HandoffModal {
        match &app.modal {
            Some(Modal::Handoff(m)) => m,
            _ => panic!("expected handoff modal"),
        }
    }

    fn handoff_modal_mut(app: &mut App) -> &mut HandoffModal {
        match &mut app.modal {
            Some(Modal::Handoff(m)) => m,
            _ => panic!("expected handoff modal"),
        }
    }

    /// Opens the modal from the agent chip and chooses `target`.
    fn open_quick_handoff(app: &mut App, target: AgentType) {
        app.execute_tillr_command(TillrCommand::Sub);
        while handoff_modal(app).target != Some(target) {
            app.handle_key(key(KeyCode::Right));
        }
        app.handle_key(key(KeyCode::BackTab));
        assert_eq!(handoff_modal(app).focus, HandoffField::Next);
    }

    fn click_hit(app: &mut App, wanted: HandoffHit) {
        let area = app.handoff_area();
        let m = handoff_modal(app);
        let (x, y) = (area.y..area.bottom())
            .flat_map(|y| (area.x..area.right()).map(move |x| (x, y)))
            .find(|&(x, y)| m.hit_at(area, x, y) == Some(wanted))
            .unwrap_or_else(|| panic!("{wanted:?} is not on screen"));
        app.layout.modal = Some(area);
        app.handle_mouse(MouseEvent {
            kind: MouseEventKind::Down(MouseButton::Left),
            column: x,
            row: y,
            modifiers: KeyModifiers::NONE,
        });
    }

    #[tokio::test]
    async fn handoff_commands_preselect_current_agent_and_summary_note() {
        for cmd in [TillrCommand::Handoff, TillrCommand::HandoffNew] {
            let mut app = app_with_started_chat().await;
            app.execute_tillr_command(cmd);
            let m = handoff_modal(&app);
            assert_eq!(m.target, Some(AgentType::Claude));
            assert_eq!(m.mode, HandoffContext::Note);
            assert_eq!(m.focus, HandoffField::Next);
        }
    }

    #[tokio::test]
    async fn handoff_from_sub_or_chip_has_no_agent_and_quick_carry_over() {
        let mut app = app_with_started_chat().await;
        app.execute_tillr_command(TillrCommand::Sub);
        let m = handoff_modal(&app);
        assert_eq!(m.target, None);
        assert_eq!(m.mode, HandoffContext::Quick);
        assert_eq!(m.focus, HandoffField::Agent);
        // Enter waits for an agent.
        app.handle_key(key(KeyCode::Enter));
        assert_eq!(handoff_modal(&app).target, None);
        assert!(!app.is_draft());
    }

    #[test]
    fn handoff_without_context_opens_with_summary_note_only() {
        let mut app = mk_app();
        app.active_session = Some(mk_session());
        app.execute_tillr_command(TillrCommand::Sub);
        assert_eq!(handoff_modal(&app).mode, HandoffContext::Note);
        handoff_modal_mut(&mut app).focus = HandoffField::Context;
        app.handle_key(key(KeyCode::Down));
        assert_eq!(handoff_modal(&app).mode, HandoffContext::Note);
    }

    #[tokio::test]
    async fn handoff_keyboard_navigates_every_field() {
        let mut app = app_with_started_chat().await;
        for agent in AgentType::ALL {
            app.models_cache.insert(agent, Vec::new());
        }
        app.execute_tillr_command(TillrCommand::Sub);
        app.handle_key(key(KeyCode::Right));
        assert_eq!(handoff_modal(&app).target, Some(AgentType::ALL[0]));
        app.handle_key(key(KeyCode::Left));
        assert_eq!(handoff_modal(&app).target, AgentType::ALL.last().copied());
        app.handle_key(key(KeyCode::Tab));
        assert_eq!(handoff_modal(&app).focus, HandoffField::Model);
        app.handle_key(key(KeyCode::Char(' ')));
        assert!(handoff_modal(&app).list_open);
        app.handle_key(key(KeyCode::Tab));
        assert!(!handoff_modal(&app).list_open);
        app.handle_key(key(KeyCode::Tab));
        assert_eq!(handoff_modal(&app).focus, HandoffField::Context);
        app.handle_key(key(KeyCode::Up));
        assert_eq!(handoff_modal(&app).mode, HandoffContext::Note);
        app.handle_key(key(KeyCode::Right));
        assert_eq!(handoff_modal(&app).mode, HandoffContext::Quick);
        app.handle_key(key(KeyCode::Tab));
        type_text(&mut app, "go");
        assert_eq!(handoff_modal(&app).next_request, "go");
        app.handle_key(key(KeyCode::Tab));
        assert_eq!(handoff_modal(&app).focus, HandoffField::Agent);
        app.handle_key(key(KeyCode::BackTab));
        assert_eq!(handoff_modal(&app).focus, HandoffField::Next);
        app.handle_key(key(KeyCode::Esc));
        assert!(app.modal.is_none());
    }

    #[tokio::test]
    async fn handoff_mouse_selects_fields_and_cancels() {
        let mut app = app_with_started_chat().await;
        app.models_cache
            .insert(AgentType::Codex, vec![model_opt("gpt-x", "GPT X")]);
        app.execute_tillr_command(TillrCommand::Sub);
        click_hit(&mut app, HandoffHit::Agent(AgentType::Codex));
        assert_eq!(handoff_modal(&app).target, Some(AgentType::Codex));
        click_hit(&mut app, HandoffHit::Context(HandoffContext::Note));
        assert_eq!(handoff_modal(&app).mode, HandoffContext::Note);
        click_hit(&mut app, HandoffHit::Model);
        assert!(handoff_modal(&app).list_open);
        click_hit(&mut app, HandoffHit::ModelRow(1));
        assert_eq!(handoff_modal(&app).model.as_deref(), Some("gpt-x"));
        click_hit(&mut app, HandoffHit::Next);
        assert_eq!(handoff_modal(&app).focus, HandoffField::Next);
        click_hit(&mut app, HandoffHit::Cancel);
        assert!(app.modal.is_none());
    }

    #[tokio::test]
    async fn handoff_refused_while_draft_is_being_created() {
        let mut app = mk_app();
        app.start_draft(AgentType::Claude, "/tmp/proj".into(), None);
        app.composer = "hello".into();
        app.send_composer_message();
        app.execute_tillr_command(TillrCommand::Handoff);
        assert!(app.modal.is_none());
        assert_eq!(app.status_banner, "Creating the session...");
    }

    #[tokio::test]
    async fn handoff_flow_starts_draft_for_target_and_sends_prompt() {
        let mut app = app_with_started_chat().await;
        let old_id = app.active_session.as_ref().unwrap().session_id.clone();
        app.composer = "continue".into();
        app.pending_images.push((
            ImageAttachment {
                name: "a.png".into(),
                mime_type: "image/png".into(),
                data_base64: "AAAA".into(),
            },
            3,
        ));
        open_quick_handoff(&mut app, AgentType::Codex);
        let m = handoff_modal(&app);
        assert_eq!(m.next_request, "continue");
        assert!(m.context.contains("fix the bug") && m.context.contains("Fixed it."));

        type_text(&mut app, " now");
        app.handle_key(KeyEvent::new(KeyCode::Enter, KeyModifiers::ALT));
        type_text(&mut app, "ok");
        app.handle_key(key(KeyCode::Enter));

        assert!(app.modal.is_none());
        let s = app.active_session.as_ref().unwrap();
        assert!(s.draft);
        assert_eq!(s.agent, AgentType::Codex);
        assert_eq!(s.cwd, "/tmp/proj");
        assert_ne!(s.session_id, old_id);
        assert!(app.is_running());
        assert_eq!(app.last_agent, AgentType::Codex);
        assert!(app.composer.is_empty());
        assert_eq!(app.messages.len(), 1);
        let imgs = app.messages[0]
            .images
            .as_ref()
            .expect("images carried over");
        assert_eq!(imgs.len(), 1);
        assert_eq!(imgs[0].name, "a.png");
        assert!(app.pending_images.is_empty());
        let text = &app.messages[0].text;
        assert!(text.starts_with("[Handoff]") && text.contains("previous chat with claude"));
        assert!(text.ends_with("My next request:\n\ncontinue now\nok"));
        let body = serde_json::to_value(s.create_request()).unwrap();
        assert_eq!(body["handoffFromSessionId"], old_id.as_str());
    }

    #[tokio::test]
    async fn handoff_source_id_survives_failed_creation_but_not_a_new_chat() {
        let mut app = app_with_started_chat().await;
        let old_id = app.active_session.as_ref().unwrap().session_id.clone();
        // Same-agent quick carry-over is allowed.
        open_quick_handoff(&mut app, AgentType::Claude);
        app.handle_key(key(KeyCode::Enter));
        let s = app.active_session.as_ref().unwrap();
        assert!(s.draft && s.agent == AgentType::Claude);
        app.handle_action(AppAction::DraftCreated {
            req_id: app.open_req_id,
            title: "t".into(),
            permission_mode: None,
            result: Err("boom".into()),
            text: "x".into(),
            images: None,
        });
        app.set_draft_agent(AgentType::Codex);
        let req = app.active_session.as_ref().unwrap().create_request();
        assert_eq!(
            req.handoff_from_session_id.as_deref(),
            Some(old_id.as_str())
        );

        app.start_default_draft();
        let req = app.active_session.as_ref().unwrap().create_request();
        let body = serde_json::to_value(req).unwrap();
        assert!(body.get("handoffFromSessionId").is_none(), "{body}");
    }

    #[tokio::test]
    async fn handoff_paste_wheel_and_click_outside() {
        let mut app = app_with_started_chat().await;
        open_quick_handoff(&mut app, AgentType::Agy);
        app.handle_paste("line1\r\nline2".into());
        let Some(Modal::Handoff(m)) = &app.modal else {
            panic!("expected handoff modal");
        };
        assert_eq!(m.next_request, "line1\nline2");
        // The wheel leaves the fields alone.
        app.handle_mouse(MouseEvent {
            kind: MouseEventKind::ScrollDown,
            column: 40,
            row: 12,
            modifiers: KeyModifiers::NONE,
        });
        let m = handoff_modal(&app);
        assert_eq!(m.target, Some(AgentType::Agy));
        assert_eq!(m.mode, HandoffContext::Quick);
        // Click outside closes the modal but keeps the text in the composer.
        app.layout.modal = Some(Rect::new(20, 5, 40, 10));
        app.handle_mouse(MouseEvent {
            kind: MouseEventKind::Down(MouseButton::Left),
            column: 0,
            row: 0,
            modifiers: KeyModifiers::NONE,
        });
        assert!(app.modal.is_none());
        assert_eq!(app.composer, "line1\nline2");
    }

    #[tokio::test]
    async fn handoff_esc_cancels_and_keeps_the_text() {
        let mut app = app_with_started_chat().await;
        app.execute_tillr_command(TillrCommand::Handoff);
        type_text(&mut app, "abc");
        app.handle_key(key(KeyCode::Esc));
        assert!(app.modal.is_none());
        assert_eq!(app.composer, "abc");
        assert!(!app.is_draft());
    }

    fn model_opt(value: &str, label: &str) -> ModelOption {
        ModelOption {
            value: value.into(),
            label: label.into(),
            description: None,
            group: String::new(),
            efforts: None,
        }
    }

    #[tokio::test]
    async fn handoff_chosen_model_reaches_create_request() {
        let mut app = app_with_started_chat().await;
        open_quick_handoff(&mut app, AgentType::Codex);
        {
            let Some(Modal::Handoff(m)) = &mut app.modal else {
                panic!("expected handoff modal");
            };
            assert!(m.models_loading || !m.models.is_empty());
            assert_eq!(m.model_label, "Default");
            m.set_models(Ok(vec![
                model_opt("gpt-x", "GPT X"),
                model_opt("gpt-y", "GPT Y"),
            ]));
        }
        handoff_modal_mut(&mut app).focus = HandoffField::Model;
        app.handle_key(key(KeyCode::Char(' ')));
        type_text(&mut app, "y");
        app.handle_key(key(KeyCode::Down));
        app.handle_key(key(KeyCode::Enter));
        let Some(Modal::Handoff(m)) = &app.modal else {
            panic!("list pick keeps the modal open");
        };
        assert!(!m.list_open);
        assert_eq!(m.model.as_deref(), Some("gpt-y"));
        assert_eq!(m.model_label, "GPT Y");
        app.handle_key(key(KeyCode::Enter));
        let s = app.active_session.as_ref().unwrap();
        assert!(s.draft && s.agent == AgentType::Codex);
        assert_eq!(s.create_request().model.as_deref(), Some("gpt-y"));
    }

    #[tokio::test]
    async fn handoff_model_load_error_keeps_default() {
        let mut app = app_with_started_chat().await;
        open_quick_handoff(&mut app, AgentType::Agy);
        app.handle_action(AppAction::HandoffModelsLoaded {
            agent: AgentType::Agy,
            result: Err("boom".into()),
        });
        let Some(Modal::Handoff(m)) = &app.modal else {
            panic!("expected handoff modal");
        };
        assert!(!m.models_loading);
        assert_eq!(m.models_error.as_deref(), Some("boom"));
        assert!(m.model.is_none());
        app.handle_key(key(KeyCode::Enter));
        let s = app.active_session.as_ref().unwrap();
        assert!(s.draft && s.create_request().model.is_none());
    }

    #[tokio::test]
    async fn handoff_esc_collapses_model_list_before_closing() {
        let mut app = app_with_started_chat().await;
        open_quick_handoff(&mut app, AgentType::Agy);
        handoff_modal_mut(&mut app).focus = HandoffField::Model;
        app.handle_key(key(KeyCode::Char(' ')));
        type_text(&mut app, "zz");
        app.handle_key(key(KeyCode::Esc));
        let Some(Modal::Handoff(m)) = &app.modal else {
            panic!("first Esc keeps the handoff modal");
        };
        assert!(!m.list_open && m.filter.is_empty());
        assert!(m.next_request.is_empty());
        app.handle_key(key(KeyCode::Esc));
        assert!(app.modal.is_none());
    }

    #[test]
    fn sub_command_changes_draft_agent_and_resets_model() {
        let mut app = mk_app();
        app.start_draft(AgentType::Agy, "/tmp/proj".into(), None);
        app.active_session.as_mut().unwrap().model = Some("gemini".into());
        app.execute_tillr_command(TillrCommand::Sub);
        assert!(matches!(
            app.modal,
            Some(Modal::Popup(PopupState {
                kind: PopupKind::Sub,
                ..
            }))
        ));
        app.run_popup_action(PopupKind::Sub, "codex");
        let s = app.active_session.as_ref().unwrap();
        assert_eq!(s.agent, AgentType::Codex);
        assert_eq!(s.model, None);
        assert!(s.draft);
        assert_eq!(s.cwd, "/tmp/proj");
        // In-memory last used follows /sub, but nothing is persisted until creation.
        assert_eq!(app.last_agent, AgentType::Codex);
    }

    #[tokio::test]
    async fn sub_chrome_locked_while_draft_creation_in_flight_and_new_draft_drops_result() {
        let mut app = mk_app();
        app.start_draft(AgentType::Claude, "/tmp/proj".into(), None);
        app.composer = "hi".into();
        app.send_composer_message();
        let in_flight = app.open_req_id;

        app.open_sub_popup();
        assert!(app.modal.is_none());
        app.set_draft_agent(AgentType::Codex);
        assert_eq!(
            app.active_session.as_ref().unwrap().agent,
            AgentType::Claude
        );
        app.toggle_claude_chrome();
        assert!(!app.active_session.as_ref().unwrap().chrome);

        // A new draft started meanwhile invalidates the late response.
        app.start_default_draft();
        assert_ne!(app.open_req_id, in_flight);
        app.handle_action(AppAction::DraftCreated {
            req_id: in_flight,
            title: "t".into(),
            permission_mode: None,
            result: Ok(draft_response("claude")),
            text: "hi".into(),
            images: None,
        });
        assert!(app.is_draft());
    }

    #[tokio::test]
    async fn failed_creation_restores_images() {
        let mut app = mk_app();
        app.start_draft(AgentType::Agy, "/tmp/proj".into(), None);
        let img = ImageAttachment {
            name: "a.png".into(),
            mime_type: "image/png".into(),
            data_base64: "AAAA".into(),
        };
        app.pending_images.push((img.clone(), 3));
        app.composer = "x".into();
        app.send_composer_message();
        assert!(app.pending_images.is_empty());
        let req_id = app.open_req_id;
        app.handle_action(AppAction::DraftCreated {
            req_id,
            title: "t".into(),
            permission_mode: None,
            result: Err("boom".into()),
            text: "x".into(),
            images: Some(vec![img]),
        });
        assert_eq!(app.pending_images.len(), 1);
    }

    #[test]
    fn sub_is_locked_for_existing_sessions() {
        let mut app = mk_app();
        app.active_session = Some(mk_session());
        app.open_sub_popup();
        assert!(app.modal.is_none());
        assert!(app.status_banner.contains("locked"));
        app.set_draft_agent(AgentType::Codex);
        assert_eq!(app.active_session.as_ref().unwrap().agent, AgentType::Agy);
    }

    #[tokio::test]
    async fn sub_command_in_started_chat_opens_handoff_modal() {
        let mut app = app_with_started_chat().await;
        app.execute_tillr_command(TillrCommand::Sub);
        assert!(matches!(app.modal, Some(Modal::Handoff(_))));

        let mut app = mk_app();
        app.execute_tillr_command(TillrCommand::Sub);
        assert!(app.modal.is_none());
        assert!(app.status_banner.contains("Start a chat first"));
    }

    #[test]
    fn last_used_agent_is_loaded_from_state_file() {
        let path = temp_state_path();
        crate::config::save_last_agent(&path, AgentType::Opencode).unwrap();
        let mut app = mk_app();
        app.set_state_path(Some(path.clone()));
        assert_eq!(app.last_agent, AgentType::Opencode);
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn new_chat_modal_preselects_active_project_and_filters_with_search() {
        let mut app = mk_app_with_cwd("/home/user/projects/shellgui", Some("/home/user/projects"));
        app.projects = vec![
            ProjectInfo {
                name: "alpha".into(),
                path: "/home/user/projects/alpha".into(),
            },
            ProjectInfo {
                name: "shellgui".into(),
                path: "/home/user/projects/shellgui".into(),
            },
            ProjectInfo {
                name: "zeta".into(),
                path: "/home/user/projects/zeta".into(),
            },
        ];

        // Pressing 'N' pre-selects shellgui (index 1)
        app.handle_key(alt('N'));
        match &app.modal {
            Some(Modal::NewChat(m)) => {
                assert_eq!(m.project_idx, 1);
                assert!(!m.searching);
                assert!(m.query.is_empty());
            }
            other => panic!("expected NewChat modal, got {other:?}"),
        }

        // Pressing '/' enters search mode and filters projects
        app.handle_key(key(KeyCode::Char('/')));
        for ch in "zet".chars() {
            app.handle_key(key(KeyCode::Char(ch)));
        }
        match &app.modal {
            Some(Modal::NewChat(m)) => {
                assert!(m.searching);
                assert_eq!(m.query, "zet");
                assert_eq!(m.project_idx, 0);
                let filtered = app.filtered_projects(&m.query);
                assert_eq!(filtered.len(), 1);
                assert_eq!(filtered[0].name, "zeta");
            }
            _ => panic!("expected NewChat modal"),
        }

        // Enter confirms search (exits search input, keeps filter)
        app.handle_key(key(KeyCode::Enter));
        match &app.modal {
            Some(Modal::NewChat(m)) => {
                assert!(!m.searching);
                assert_eq!(m.query, "zet");
            }
            _ => panic!("expected NewChat modal"),
        }

        // First Esc clears the filter without closing the modal
        app.handle_key(key(KeyCode::Esc));
        match &app.modal {
            Some(Modal::NewChat(m)) => {
                assert!(m.query.is_empty());
            }
            _ => panic!("expected NewChat modal to remain open after clearing query"),
        }

        // Second Esc closes the modal
        app.handle_key(key(KeyCode::Esc));
        assert!(app.modal.is_none());
    }

    fn sample_conv(id: &str, title: &str, cwd: &str) -> ConversationSummary {
        ConversationSummary {
            id: id.into(),
            agent: AgentType::Claude,
            title: title.into(),
            cwd: cwd.into(),
            project_cwd: None,
            updated_at: "2026-12-15T09:00:00Z".into(),
            running: false,
            running_subagents: 0,
            automated: false,
        }
    }

    fn chats_popup(app: &App) -> &Popup {
        match &app.modal {
            Some(Modal::Popup(st)) if st.kind == PopupKind::Chats => &st.popup,
            other => panic!("expected Chats popup, got {other:?}"),
        }
    }

    #[test]
    fn leaves_automated_conversations_out_of_the_chats_popup_unless_running() {
        let mut app = mk_app_with_cwd("", None);
        let mut b = sample_conv("b", "Probe b", "/tmp/cap");
        b.automated = true;
        let mut c = sample_conv("c", "Probe c", "/tmp/cap");
        c.automated = true;
        c.running = true;
        app.conversations = vec![sample_conv("a", "Probe a", "/tmp/cap"), b, c];
        app.open_chats_popup();
        let labels: Vec<_> = chats_popup(&app)
            .visible_items()
            .iter()
            .map(|i| i.label.clone())
            .collect();
        assert_eq!(labels, ["Probe a", "● Probe c"]);
    }

    #[tokio::test]
    async fn worktree_chats_are_labelled_by_their_project() {
        let mut app = mk_app_with_cwd("/p/app", None);
        let mut worktree = sample_conv("w", "In worktree", "/data/wt/3f2a");
        worktree.project_cwd = Some("/p/app".into());
        app.conversations = vec![sample_conv("o", "Other", "/p/other"), worktree];

        // The chats popup shows the project and lists it under the current folder.
        app.open_chats_popup();
        let Some(Modal::Popup(state)) = &app.modal else {
            panic!("chats popup not open");
        };
        let items = state.popup.items();
        assert_eq!(items[0].label, "In worktree");
        assert!(items[0].value.as_deref().unwrap().ends_with("· app"));
        app.modal = None;

        // A new chat in the same worktree is named after the project.
        app.start_draft(AgentType::Claude, "/data/wt/3f2a".into(), None);
        let s = app.active_session.as_ref().unwrap();
        assert_eq!(s.title, "New (app)");
        assert!(s.is_worktree());
        assert_eq!(app.active_cwd(), "/data/wt/3f2a");
        assert_eq!(app.active_label_path(), "/p/app");
        assert_eq!(crate::ui::statusline_folder(&app), "/p/app (worktree)");

        // Without a project the label falls back to the cwd.
        app.start_draft(AgentType::Claude, "/p/plain".into(), None);
        let s = app.active_session.as_ref().unwrap();
        assert_eq!(s.title, "New (plain)");
        assert!(!s.is_worktree());
        assert_eq!(app.active_label_path(), "/p/plain");
        assert_eq!(crate::ui::statusline_folder(&app), "/p/plain");
    }

    #[test]
    fn filter_reaches_automated_chats_and_matches_the_full_cwd() {
        let mut app = mk_app_with_cwd("", None);
        let mut b = sample_conv("b", "Probe b", "/tmp/cap");
        b.automated = true;
        app.conversations = vec![sample_conv("a", "Other", "/srv/x"), b];
        app.open_chats_popup();
        assert_eq!(chats_popup(&app).visible_items().len(), 1);
        type_text(&mut app, "probe");
        assert_eq!(chats_popup(&app).visible_items().len(), 1);
        type_text(&mut app, "x");
        assert_eq!(chats_popup(&app).visible_items().len(), 0);
    }

    #[test]
    fn alt_slash_opens_chats_popup_with_live_filter() {
        let mut app = mk_app_with_cwd("", None);
        app.conversations = vec![
            sample_conv("c1", "Alpha work", "/tmp/alpha"),
            sample_conv("c2", "Beta work", "/tmp/beta"),
        ];
        app.handle_key(alt('/'));
        assert_eq!(chats_popup(&app).visible_items().len(), 2);
        assert_eq!(chats_popup(&app).filter(), Some(""));
        // j/k are typeable, matching is case-insensitive on title/folder/agent
        type_text(&mut app, "BETA");
        assert_eq!(chats_popup(&app).visible_items().len(), 1);
        app.handle_key(key(KeyCode::Backspace));
        app.handle_key(key(KeyCode::Backspace));
        app.handle_key(key(KeyCode::Backspace));
        app.handle_key(key(KeyCode::Backspace));
        type_text(&mut app, "claude");
        assert_eq!(chats_popup(&app).visible_items().len(), 2);
        type_text(&mut app, "zzz");
        assert!(chats_popup(&app).visible_items().is_empty());
        app.handle_key(key(KeyCode::Esc));
        assert!(app.modal.is_none());
    }

    #[test]
    fn enter_in_chats_popup_opens_filtered_selection() {
        let mut app = mk_app_with_cwd("", None);
        app.conversations = vec![
            sample_conv("c1", "Alpha work", "/tmp/alpha"),
            sample_conv("c2", "Beta work", "/tmp/beta"),
        ];
        app.handle_key(alt('b'));
        type_text(&mut app, "beta");
        let outcome = match &mut app.modal {
            Some(Modal::Popup(st)) => st.popup.handle_key(key(KeyCode::Enter)),
            _ => panic!("expected popup"),
        };
        assert_eq!(outcome, PopupOutcome::Run("c2".into()));
    }

    #[test]
    fn slash_in_composer_insert_does_not_open_chats_popup() {
        let mut app = mk_app_with_cwd("", None);
        app.conversations = vec![sample_conv("c1", "Alpha", "/tmp/alpha")];
        app.composer_mode = ComposerMode::Insert;
        app.handle_key(key(KeyCode::Char('/')));
        assert!(app.modal.is_none());
        assert_eq!(app.composer, "/");
    }

    #[test]
    fn new_chat_modal_tab_cycles_agents_including_opencode_and_codex() {
        let mut app = mk_app();
        app.handle_key(alt('N'));
        let agent = |app: &App| match app.modal {
            Some(Modal::NewChat(ref m)) => m.agent,
            _ => panic!("expected new chat modal"),
        };
        assert_eq!(agent(&app), AgentType::Agy);
        app.handle_key(key(KeyCode::Tab));
        assert_eq!(agent(&app), AgentType::Claude);
        app.handle_key(key(KeyCode::Tab));
        assert_eq!(agent(&app), AgentType::Opencode);
        app.handle_key(key(KeyCode::Tab));
        assert_eq!(agent(&app), AgentType::Codex);
        app.handle_key(key(KeyCode::Tab));
        assert_eq!(agent(&app), AgentType::Copilot);
        app.handle_key(key(KeyCode::Tab));
        assert_eq!(agent(&app), AgentType::Agy);
        app.handle_key(key(KeyCode::BackTab));
        assert_eq!(agent(&app), AgentType::Copilot);
        app.handle_key(key(KeyCode::BackTab));
        assert_eq!(agent(&app), AgentType::Codex);
    }

    #[test]
    fn options_requests_for_presets_and_toggles() {
        let s = idle_claude();
        let full = options_request(&s, &[], &LOW, "preset:full", true).unwrap();
        assert_eq!(full.effort, Some(None));
        assert_eq!(full.disable_skills, Some(false));
        assert_eq!(full.safe_mode, Some(false));
        assert_eq!(full.enabled_mcps, Some(None));
        let lite = options_request(&s, &[], &LOW, "preset:lite", true).unwrap();
        assert_eq!(lite.effort, Some(Some(EffortLevel::Low)));
        assert_eq!(lite.disable_skills, Some(true));
        assert_eq!(lite.enabled_mcps, Some(Some(vec![])));
        // OpenCode has no effort or safe mode.
        let oc = ActiveSession {
            agent: AgentType::Opencode,
            ..s.clone()
        };
        let lite = options_request(&oc, &[], &LOW, "preset:lite", true).unwrap();
        assert_eq!((lite.effort, lite.safe_mode), (None, None));
        assert!(options_request(&oc, &[], &LOW, "safe", true).is_none());

        let r = options_request(&s, &[], &LOW, "effort:xhigh", true).unwrap();
        assert_eq!(r.effort, Some(Some(EffortLevel::Xhigh)));
        let r = options_request(&s, &[], &LOW, "effort:default", true).unwrap();
        assert_eq!(r.effort, Some(None));
        // Skills toggle "on" means skills enabled.
        let r = options_request(&s, &[], &LOW, "skills", false).unwrap();
        assert_eq!(r.disable_skills, Some(true));
        let r = options_request(&s, &[], &LOW, "safe", true).unwrap();
        assert_eq!(r.safe_mode, Some(true));
        let r = options_request(&s, &[], &LOW, "chrome", true).unwrap();
        assert_eq!(r.chrome, Some(true));
        assert!(options_request(&s, &[], &LOW, "bogus", true).is_none());
    }

    #[test]
    fn mcp_toggle_starts_from_global_set_then_edits_custom_list() {
        let mcps = vec![mcp("a", true), mcp("b", false), mcp("c", true)];
        let mut s = idle_claude();
        let r = options_request(&s, &mcps, &LOW, "mcp-server:b", true).unwrap();
        assert_eq!(
            r.enabled_mcps,
            Some(Some(vec!["a".into(), "b".into(), "c".into()]))
        );
        s.enabled_mcps = Some(vec!["a".into()]);
        let r = options_request(&s, &mcps, &LOW, "mcp-server:a", false).unwrap();
        assert_eq!(r.enabled_mcps, Some(Some(vec![])));
        let r = options_request(&s, &mcps, &LOW, "mcp-enabled", true).unwrap();
        assert_eq!(r.enabled_mcps, Some(None));
        let r = options_request(&s, &mcps, &LOW, "mcp-enabled", false).unwrap();
        assert_eq!(r.enabled_mcps, Some(Some(vec![])));
        let r = options_request(&s, &mcps, &LOW, "mcp:default", true).unwrap();
        assert_eq!(r.enabled_mcps, Some(None));

        // "Reset to default" is offered only while the selection is custom.
        for (selection, custom) in [
            (None, false),
            (Some(vec![]), false),
            (Some(vec!["a".into()]), true),
        ] {
            s.enabled_mcps = selection;
            let popup = options_popup(&s, &LOW, &mcps);
            let row = popup
                .items()
                .iter()
                .find(|i| i.label == "MCP servers")
                .unwrap();
            let ItemKind::Submenu(children) = &row.kind else {
                panic!("MCP servers is a submenu");
            };
            assert_eq!(
                children.iter().any(|i| i.label == "Reset to default"),
                custom
            );
            assert_eq!(row.value.as_deref().unwrap().ends_with("· custom"), custom);
        }
    }

    /// `label · description` of each row.
    fn row_names(p: &Popup) -> Vec<String> {
        p.items()
            .iter()
            .map(|i| match &i.desc {
                Some(d) => format!("{} · {d}", i.label),
                None => i.label.clone(),
            })
            .collect()
    }

    #[test]
    fn options_popup_reflects_agent_and_state() {
        let mut s = idle_claude();
        s.effort = Some(EffortLevel::High);
        let p = options_popup(
            &s,
            &[EffortLevel::Low, EffortLevel::High],
            &[mcp("a", true)],
        );
        assert_eq!(
            row_names(&p),
            [
                "Effort · reasoning depth",
                "Permissions · tool approvals",
                "MCP servers · for this chat",
                "Skills · installed skills",
                "Safe mode · restricted tools",
                "Chrome · browser access",
                "Preset · full or lite",
                "",
                "Manage extensions for all chats"
            ]
        );
        assert_eq!(p.items()[0].value.as_deref(), Some("high"));
        assert_eq!(p.items()[6].value.as_deref(), Some("Custom"));
        let oc = ActiveSession {
            agent: AgentType::Opencode,
            ..idle_claude()
        };
        let p = options_popup(&oc, &[], &[]);
        assert_eq!(
            row_names(&p),
            [
                "MCP servers · for this chat",
                "Skills · installed skills",
                "Preset · full or lite",
                "",
                "Manage extensions for all chats"
            ]
        );
        assert_eq!(p.items()[2].value.as_deref(), Some("Full"));
        assert!(allowed_efforts(&oc, &[]).is_empty());
    }

    #[test]
    fn allowed_efforts_follow_model_with_defaults_when_unknown() {
        let mut s = idle_claude();
        s.model = Some("m1".into());
        let mk = |efforts| ModelOption {
            value: "m1".into(),
            label: "M".into(),
            description: None,
            group: String::new(),
            efforts,
        };
        assert_eq!(allowed_efforts(&s, &[mk(Some(vec![]))]), vec![]);
        assert_eq!(
            allowed_efforts(&s, &[mk(Some(vec![EffortLevel::Max]))]),
            vec![EffortLevel::Max]
        );
        assert_eq!(
            allowed_efforts(&s, &[mk(None)]),
            EffortLevel::DEFAULTS.to_vec()
        );
        assert_eq!(allowed_efforts(&s, &[]), EffortLevel::DEFAULTS.to_vec());
    }

    #[tokio::test]
    async fn running_turn_locks_model_and_options_but_not_extensions() {
        let mut app = mk_app();
        app.active_session = Some(mk_session()); // Running
        app.execute_tillr_command(TillrCommand::Options);
        assert_eq!(app.status_banner, LOCKED_MSG);
        app.status_banner.clear();
        app.execute_tillr_command(TillrCommand::Model);
        assert_eq!(app.status_banner, LOCKED_MSG);
        assert!(app.modal.is_none());
        // Without a session both ask to open one first.
        let mut app = mk_app();
        app.execute_tillr_command(TillrCommand::Options);
        assert_eq!(app.status_banner, "Open or create a session first");
        // `/extensions` is Settings, which needs no session.
        app.status_banner.clear();
        app.execute_tillr_command(TillrCommand::Extensions);
        assert!(app.popup_kind_open(PopupKind::Settings));
    }

    #[test]
    fn lite_preset_only_sends_low_when_the_model_allows_it() {
        let s = idle_claude();
        let r = options_request(&s, &[], &[EffortLevel::High], "preset:lite", true).unwrap();
        assert_eq!(r.effort, Some(None));
        let r = options_request(&s, &[], &[], "preset:lite", true).unwrap();
        assert_eq!(r.effort, Some(None));
        // Lite as sent on such a model is detected back as Lite.
        let lite = ActiveSession {
            disable_skills: true,
            enabled_mcps: Some(vec![]),
            ..idle_claude()
        };
        assert_eq!(detect_preset(&lite, &[EffortLevel::High]), "Lite");
        assert_eq!(detect_preset(&lite, &LOW), "Custom");
        let low = ActiveSession {
            effort: Some(EffortLevel::Low),
            ..lite
        };
        assert_eq!(detect_preset(&low, &LOW), "Lite");
    }

    #[test]
    fn submenus_mark_the_current_choice() {
        let mut s = idle_claude();
        s.effort = Some(EffortLevel::Medium);
        let p = options_popup(&s, &LOW, &[]);
        let cur = |i: &PopupItem| i.value.as_deref() == Some("current");
        let ItemKind::Submenu(effort) = &p.items()[0].kind else {
            panic!()
        };
        let marked: Vec<_> = effort.iter().filter(|i| cur(i)).map(|i| &i.label).collect();
        assert_eq!(marked, ["medium"]);
        let preset = p.items().iter().find(|i| i.label == "Preset").unwrap();
        let ItemKind::Submenu(preset) = &preset.kind else {
            panic!()
        };
        assert!(preset.iter().all(|i| !cur(i)));
    }

    fn created(req_id: u64, perm: Option<ClaudePermissionMode>, ok: bool) -> AppAction {
        AppAction::SessionCreated {
            req_id,
            title: "t".into(),
            permission_mode: perm,
            result: if ok {
                Ok(serde_json::from_str(
                    r#"{"sessionId":"n","agent":"claude","cwd":"/","status":"idle"}"#,
                )
                .unwrap())
            } else {
                Err("boom".into())
            },
        }
    }

    fn lost_app() -> App {
        let mut app = mk_app();
        let resp: CreateSessionResponse = serde_json::from_str(
            r#"{"sessionId":"old","agent":"claude","cwd":"/w","status":"idle","conversationId":"c1"}"#,
        )
        .unwrap();
        app.install_session(resp, "Chat".into(), None);
        app.messages
            .push(serde_json::from_str(r#"{"id":"m1","role":"user","text":"hello"}"#).unwrap());
        app
    }

    #[tokio::test]
    async fn reconnecting_signal_marks_daemon_offline_for_active_session_only() {
        let mut app = lost_app();
        app.daemon_online = true;
        app.handle_stream_signal(StreamSignal::Reconnecting {
            session_id: "other".into(),
            reason: "x".into(),
        });
        assert!(app.daemon_online);
        app.handle_stream_signal(StreamSignal::Reconnecting {
            session_id: "old".into(),
            reason: "WS error".into(),
        });
        assert!(!app.daemon_online);
        assert!(app.status_banner.starts_with("Reconnecting..."));
    }

    #[tokio::test]
    async fn session_lost_reopens_same_conversation_keeping_transcript() {
        let mut app = lost_app();
        let before = app.open_req_id;
        app.handle_stream_signal(StreamSignal::SessionLost {
            session_id: "old".into(),
        });
        assert_eq!(app.open_req_id, before.wrapping_add(1));
        let (conv, attempt) = app.lost_reopen.clone().unwrap();
        assert_eq!(
            (conv.id.as_str(), conv.cwd.as_str(), attempt),
            ("c1", "/w", 1)
        );
        assert_eq!(app.messages.len(), 1);
        assert!(app.active_session.is_some());
        assert_eq!(app.reopen_base_len, Some(1));
    }

    #[tokio::test]
    async fn session_lost_settles_the_chat_even_without_conversation_id() {
        let mut app = lost_app();
        {
            let s = app.active_session.as_mut().unwrap();
            s.conversation_id = None;
            s.status = SessionStatus::Running;
        }
        app.handle_stream_signal(StreamSignal::SessionLost {
            session_id: "old".into(),
        });
        assert_eq!(app.active_session.unwrap().status, SessionStatus::Idle);
        assert!(app.lost_reopen.is_none());
    }

    #[tokio::test]
    async fn exhausted_reopen_leaves_an_idle_session() {
        let mut app = lost_app();
        app.active_session.as_mut().unwrap().status = SessionStatus::Running;
        app.handle_stream_signal(StreamSignal::SessionLost {
            session_id: "old".into(),
        });
        for _ in 0..MAX_REOPEN_ATTEMPTS {
            app.active_session.as_mut().unwrap().status = SessionStatus::Running;
            app.handle_action(AppAction::SessionCreated {
                req_id: app.open_req_id,
                title: "Chat".into(),
                permission_mode: None,
                result: Err("down".into()),
            });
        }
        assert!(app.lost_reopen.is_none());
        assert_eq!(app.active_session.unwrap().status, SessionStatus::Idle);
    }

    #[tokio::test]
    async fn history_after_reopen_keeps_messages_appended_meanwhile() {
        let mut app = lost_app();
        app.handle_stream_signal(StreamSignal::SessionLost {
            session_id: "old".into(),
        });
        let req_id = app.open_req_id;
        // The user typed something before the history response landed.
        app.messages.push(
            serde_json::from_str(r#"{"id":"m2","role":"user","text":"after reopen"}"#).unwrap(),
        );
        let history: Vec<ChatMessage> = serde_json::from_str(
            r#"[{"id":"h1","role":"user","text":"hello"},{"id":"h2","role":"assistant","text":"hi"}]"#,
        )
        .unwrap();
        app.handle_action(AppAction::HistoryLoaded {
            req_id,
            result: Ok(history),
        });
        let texts: Vec<_> = app.messages.iter().map(|m| m.text.as_str()).collect();
        assert_eq!(texts, ["hello", "hi", "after reopen"]);
    }

    #[tokio::test]
    async fn health_does_not_clobber_reopen_banner() {
        let mut app = lost_app();
        app.handle_stream_signal(StreamSignal::SessionLost {
            session_id: "old".into(),
        });
        let banner = app.status_banner.clone();
        app.handle_action(AppAction::HealthLoaded(Ok(serde_json::from_str(
            r#"{"ok":true,"version":"1","projectsRoot":"/p"}"#,
        )
        .unwrap())));
        assert!(app.daemon_online);
        assert_eq!(app.status_banner, banner);
    }

    #[tokio::test]
    async fn session_lost_for_inactive_session_is_ignored() {
        let mut app = lost_app();
        app.handle_stream_signal(StreamSignal::SessionLost {
            session_id: "stale".into(),
        });
        assert!(app.lost_reopen.is_none());
    }

    #[tokio::test]
    async fn reopen_response_with_interrupted_sets_banner_state() {
        let mut app = lost_app();
        app.handle_stream_signal(StreamSignal::SessionLost {
            session_id: "old".into(),
        });
        let resp = serde_json::from_str(
            r#"{"sessionId":"new","agent":"claude","cwd":"/w","status":"idle","conversationId":"c1",
                "interrupted":{"reason":"daemon_restart","at":"2026-01-01T00:00:00Z"}}"#,
        )
        .unwrap();
        app.handle_action(AppAction::SessionCreated {
            req_id: app.open_req_id,
            title: "Chat".into(),
            permission_mode: None,
            result: Ok(resp),
        });
        let s = app.active_session.as_ref().unwrap();
        assert_eq!(s.session_id, "new");
        assert!(s.interrupted.is_some());
        assert!(app.lost_reopen.is_none());
    }

    #[tokio::test]
    async fn failed_reopen_retries_until_attempts_run_out() {
        let mut app = lost_app();
        app.handle_stream_signal(StreamSignal::SessionLost {
            session_id: "old".into(),
        });
        for expected in 2..=MAX_REOPEN_ATTEMPTS {
            app.handle_action(AppAction::SessionCreated {
                req_id: app.open_req_id,
                title: "Chat".into(),
                permission_mode: None,
                result: Err("down".into()),
            });
            assert_eq!(app.lost_reopen.as_ref().map(|l| l.1), Some(expected));
        }
        app.handle_action(AppAction::SessionCreated {
            req_id: app.open_req_id,
            title: "Chat".into(),
            permission_mode: None,
            result: Err("down".into()),
        });
        assert!(app.lost_reopen.is_none());
        assert!(app.status_banner.starts_with("Failed to open session"));
    }

    #[tokio::test]
    async fn permission_mode_comes_with_the_created_session_only() {
        let mut app = mk_app();
        app.open_req_id = 1;
        app.handle_action(created(0, Some(ClaudePermissionMode::Plan), true)); // stale
        assert!(app.active_session.is_none());
        app.handle_action(created(1, Some(ClaudePermissionMode::Plan), false));
        app.handle_action(created(1, None, true));
        assert_eq!(app.active_session.unwrap().permission_mode, None);
        let mut app = mk_app();
        app.handle_action(created(0, Some(ClaudePermissionMode::Plan), true));
        assert_eq!(
            app.active_session.unwrap().permission_mode,
            Some(ClaudePermissionMode::Plan)
        );
    }

    #[test]
    fn extensions_catalog_for_another_agent_is_ignored() {
        let mut app = mk_app();
        app.ext_agent = AgentType::Claude;
        let cat = |agent| ExtensionsCatalog {
            agent,
            mcps: vec![mcp("a", true)],
            plugins: vec![],
            skills: vec![],
        };
        app.handle_action(AppAction::ExtCatalogLoaded {
            agent: AgentType::Opencode,
            result: Ok(cat(AgentType::Opencode)),
        });
        assert!(app.ext_catalog.is_none());
        app.handle_action(AppAction::ExtCatalogLoaded {
            agent: AgentType::Claude,
            result: Ok(cat(AgentType::Claude)),
        });
        assert!(app.ext_catalog.is_some());
    }

    #[tokio::test]
    async fn extensions_command_opens_settings_on_extensions_and_cycles_engine() {
        let mut app = mk_app();
        app.execute_tillr_command(TillrCommand::Extensions);
        let Some(Modal::Popup(st)) = &app.modal else {
            panic!("no popup")
        };
        assert_eq!(st.kind, PopupKind::Settings);
        assert_eq!(st.popup.current_title(), extensions::TITLE);
        assert!(st.popup.current_tabs().unwrap()[0].1, "All is selected");
        assert!(app.ext_all);
        app.run_settings_action("ext:view");
        assert!(!app.ext_all);
        assert_eq!(app.ext_agent, AgentType::ALL[0]);
        assert!(app.ext_catalog.is_none());
    }

    fn shared_resp(id: &str, enabled: bool) -> SharedExtensionsResponse {
        SharedExtensionsResponse {
            items: vec![SharedExtensionItem {
                kind: "skill".into(),
                id: id.into(),
                name: id.into(),
                enabled,
                ..Default::default()
            }],
        }
    }

    fn loaded_extensions_app() -> App {
        let mut app = mk_app();
        app.execute_tillr_command(TillrCommand::Extensions);
        let seq = app.ext_shared_seq;
        app.handle_action(AppAction::ExtSharedLoaded {
            seq,
            result: Ok(Some(shared_resp("a", true))),
        });
        app
    }

    fn popup(app: &App) -> &Popup {
        match &app.modal {
            Some(Modal::Popup(st)) => &st.popup,
            _ => panic!("no popup"),
        }
    }

    fn selected_tab(app: &App) -> String {
        let tabs = popup(app).current_tabs().expect("no views");
        tabs.iter().find(|t| t.1).unwrap().0.clone()
    }

    fn screen_text(app: &mut App) -> String {
        let mut term = ratatui::Terminal::new(ratatui::backend::TestBackend::new(80, 24)).unwrap();
        term.draw(|f| crate::ui::draw(f, app)).unwrap();
        let buf = term.backend().buffer();
        let mut out = String::new();
        for y in 0..24 {
            // The cells covered by a wide character are not printed.
            let mut skip = 0;
            for x in 0..80 {
                let symbol = buf[(x, y)].symbol();
                if skip > 0 {
                    skip -= 1;
                    continue;
                }
                skip = unicode_width::UnicodeWidthStr::width(symbol).saturating_sub(1);
                out.push_str(symbol);
            }
            out.push('\n');
        }
        out
    }

    fn options_app() -> App {
        let mut app = loaded_extensions_app();
        app.active_session = Some(idle_claude());
        app.modal = Some(Modal::Popup(PopupState {
            kind: PopupKind::Options,
            popup: app.build_options_popup().unwrap(),
        }));
        app
    }

    fn type_keys(app: &mut App, text: &str) {
        for c in text.chars() {
            app.handle_modal_key(key(KeyCode::Char(c)));
        }
    }

    #[tokio::test]
    async fn options_and_extensions_link_to_each_other_with_scope_titles() {
        let mut app = options_app();
        assert_eq!(popup(&app).current_title(), "Options · this chat");
        app.handle_modal_key(key(KeyCode::Enter));
        assert_eq!(popup(&app).current_title(), "Effort · this chat");
        app.handle_modal_key(key(KeyCode::Esc));
        type_keys(&mut app, "/manage");
        app.handle_modal_key(key(KeyCode::Enter));
        assert_eq!(popup(&app).current_title(), "Extensions · all chats");
        // A view switch and the catalog both keep the way back.
        app.handle_modal_key(key(KeyCode::Tab));
        app.handle_modal_key(key(KeyCode::Char('i')));
        app.handle_modal_key(key(KeyCode::Esc));
        assert_eq!(popup(&app).current_title(), "Extensions · all chats");
        assert_eq!(selected_tab(&app), "agy");
        app.handle_modal_key(key(KeyCode::Esc));
        assert_eq!(popup(&app).current_title(), "Options · this chat");
        assert_eq!(
            popup(&app).selected_item().unwrap().label,
            "Manage extensions for all chats"
        );
        app.handle_modal_key(key(KeyCode::Enter));
        app.handle_modal_key(key(KeyCode::Esc));
        assert_eq!(popup(&app).current_title(), "Options · this chat");
        // Opened on its own, Extensions still goes back to Settings.
        app.open_extensions_settings();
        app.handle_modal_key(key(KeyCode::Esc));
        assert_eq!(popup(&app).current_title(), "Settings");
    }

    #[tokio::test]
    async fn separators_are_never_selected() {
        for mut app in [options_app(), loaded_extensions_app()] {
            let rows = popup(&app).items().len();
            for code in [KeyCode::Down, KeyCode::Up] {
                for _ in 0..rows {
                    app.handle_modal_key(key(code));
                    let item = popup(&app).selected_item().unwrap();
                    assert!(!matches!(item.kind, ItemKind::Separator));
                }
            }
        }
    }

    #[tokio::test]
    async fn slash_search_takes_spaces_and_shortcut_letters() {
        for mut app in [options_app(), loaded_extensions_app()] {
            type_keys(&mut app, "/a s e");
            assert_eq!(popup(&app).filter(), Some("a s e"));
            assert!(app.ext_write.is_none());
            app.handle_modal_key(key(KeyCode::Esc));
            assert_eq!(popup(&app).filter(), None, "esc leaves the search only");
            app.handle_modal_key(key(KeyCode::Esc));
        }
        // Enter toggles the match and the query survives the rebuild.
        let mut app = loaded_extensions_app();
        type_keys(&mut app, "/skill");
        app.handle_modal_key(key(KeyCode::Enter));
        assert!(app.ext_write.is_some());
        app.refresh_settings_popup();
        assert_eq!(popup(&app).filter(), Some("skill"));
        app.handle_modal_key(key(KeyCode::Tab));
        assert_eq!(selected_tab(&app), "agy");
        type_keys(&mut app, "/i");
        assert_eq!(popup(&app).filter(), Some("i"), "i is typed, not run");
    }

    #[tokio::test]
    async fn three_screens_fit_80x24_with_the_shared_frame() {
        let mut app = options_app();
        let item = |kind: &str, id: &str, enabled| SharedExtensionItem {
            kind: kind.into(),
            id: id.into(),
            name: id.into(),
            enabled,
            ..Default::default()
        };
        app.ext_shared = Some(SharedExtensionsResponse {
            items: vec![
                item("mcp", "context7", true),
                item("mcp", "github", false),
                item("skill", "team-lead", true),
            ],
        });
        let options = screen_text(&mut app);
        app.open_extensions_settings();
        let extensions = screen_text(&mut app);
        app.handle_modal_key(key(KeyCode::Char('i')));
        let seq = app.browse_seq;
        app.handle_action(AppAction::BrowseLoaded {
            seq,
            result: Ok(BrowseResponse {
                items: vec![BrowseItem {
                    id: "x".into(),
                    name: "漢字".repeat(50),
                    summary: Some("A skill with a very long name".into()),
                    installable: true,
                    ..Default::default()
                }],
                total: 1,
                ..Default::default()
            }),
        });
        let browse = screen_text(&mut app);
        for (text, expected) in [
            (
                &options,
                &[
                    "Options · this chat",
                    "Manage extensions for all chats",
                    "enter open · space toggle · / search · esc back",
                ][..],
            ),
            (
                &extensions,
                &[
                    "Extensions · all chats",
                    "[All]",
                    "Install skills & MCP servers",
                    "+ Custom MCP server",
                    "+ Custom skill",
                    "enter open · space toggle · tab view · / search · esc back",
                ][..],
            ),
            (
                &browse,
                &[
                    "Install skills & MCP servers",
                    "[Skills]",
                    "Install",
                    "enter open · tab skills/mcp · / search",
                    "esc back",
                ][..],
            ),
        ] {
            for e in expected {
                assert!(text.contains(e), "{e}: {text}");
            }
        }
    }

    #[tokio::test]
    async fn mcp_edits_and_toggles_never_overlap() {
        let mut app = loaded_extensions_app();
        app.handle_modal_key(key(KeyCode::Char(' ')));
        let seq = app.ext_write.expect("toggle in flight");
        assert_eq!(app.submit_mcp_config(ManagedMcpConfig::default()), None);
        assert_eq!(app.status_banner, "Wait for the previous change");
        assert!(app.settings_pending.is_none());

        app.handle_action(AppAction::ExtWritten {
            seq,
            result: Err("boom".into()),
        });
        assert!(app.submit_mcp_config(ManagedMcpConfig::default()).is_some());
        app.handle_modal_key(key(KeyCode::Char(' ')));
        assert!(app.ext_write.is_none(), "toggle waits for the edit");
        assert_eq!(app.status_banner, "Wait for the previous change");
    }

    #[tokio::test]
    async fn extensions_keys_cycle_views_toggle_and_block_while_in_flight() {
        let mut app = loaded_extensions_app();
        assert_eq!(selected_tab(&app), "All");
        assert_eq!(
            popup(&app).current_hint(),
            Some(extensions::LIST_HINT),
            "hint line"
        );
        app.handle_modal_key(key(KeyCode::Tab));
        assert_eq!(selected_tab(&app), "agy");
        app.handle_modal_key(key(KeyCode::BackTab));
        assert!(app.ext_all);

        app.handle_modal_key(key(KeyCode::Char(' ')));
        assert!(app.ext_write.is_some());
        let seq = app.ext_shared_seq;
        app.handle_modal_key(key(KeyCode::Char(' ')));
        assert_eq!(app.ext_shared_seq, seq, "second write was not sent");
        assert_eq!(app.status_banner, "Wait for the previous change");

        app.handle_action(AppAction::ExtWritten {
            seq,
            result: Err("boom".into()),
        });
        assert!(!app.ext_write.is_some());
        assert_eq!(app.status_banner, "Extensions error: boom");
        assert!(app.ext_shared_seq > seq, "data is fetched again");
    }

    #[tokio::test]
    async fn browse_installs_once_and_updates_the_shared_list() {
        let mut app = loaded_extensions_app();
        app.handle_modal_key(key(KeyCode::Char('i')));
        let seq = app.browse_seq;
        app.handle_action(AppAction::BrowseLoaded {
            seq,
            result: Ok(BrowseResponse {
                items: vec![BrowseItem {
                    id: "x".into(),
                    name: "x".into(),
                    installable: true,
                    ..Default::default()
                }],
                total: 1,
                ..Default::default()
            }),
        });
        app.handle_modal_key(key(KeyCode::Enter));
        app.handle_modal_key(key(KeyCode::Enter));
        assert_eq!(app.browse_install, None, "no install before confirm");
        let seq = app.browse_seq;
        app.handle_action(AppAction::BrowsePreviewed {
            seq,
            result: Ok(BrowsePreview {
                preview_id: Some("p".into()),
                name: "x".into(),
                ..Default::default()
            }),
        });
        app.handle_modal_key(key(KeyCode::Right));
        app.handle_modal_key(key(KeyCode::Enter));
        let seq = app.browse_install.expect("install sent");
        app.handle_modal_key(key(KeyCode::Enter));
        assert_eq!(app.browse_seq, seq, "sent once");
        app.handle_action(AppAction::BrowseInstalled {
            seq,
            kind: BrowseKind::Skill,
            id: "x".into(),
            name: "x".into(),
            result: Ok(shared_resp("x", true)),
        });
        assert_eq!(app.ext_shared.as_ref().unwrap().items[0].id, "x");
        assert_eq!(app.status_banner, "Installed x. Available in new chats.");
        let Some(Modal::Browse(state)) = &app.modal else {
            panic!("still browsing")
        };
        assert!(state.items[0].installed);
        app.handle_modal_key(key(KeyCode::Esc));
        assert_eq!(popup(&app).current_title(), extensions::TITLE);
        assert_eq!(selected_tab(&app), "All");
    }

    #[tokio::test]
    async fn catalog_returns_to_the_engine_view_it_was_opened_from() {
        let mut app = loaded_extensions_app();
        app.handle_modal_key(key(KeyCode::BackTab));
        let engine = selected_tab(&app);
        assert_ne!(engine, "All");
        // Enter on the action row, the other way in.
        while popup(&app).selected_item().unwrap().label != extensions::INSTALL_TITLE {
            app.handle_modal_key(key(KeyCode::Down));
        }
        app.handle_modal_key(key(KeyCode::Enter));
        let Some(Modal::Browse(state)) = &app.modal else {
            panic!("no catalog")
        };
        assert_eq!(state.kind, BrowseKind::Skill);
        app.handle_modal_key(key(KeyCode::Tab));
        let Some(Modal::Browse(state)) = &app.modal else {
            panic!("tab stays in the catalog")
        };
        assert_eq!(state.kind, BrowseKind::Mcp);
        // Esc leaves the search first, then the catalog.
        type_keys(&mut app, "/i");
        app.handle_modal_key(key(KeyCode::Esc));
        assert!(matches!(app.modal, Some(Modal::Browse(_))));
        let fetched = app.ext_shared_seq;
        app.handle_modal_key(key(KeyCode::Esc));
        assert_eq!(selected_tab(&app), engine);
        assert!(app.ext_shared_seq > fetched, "lists are fetched again");
    }

    #[tokio::test]
    async fn stale_shared_answers_are_ignored_and_404_is_reported() {
        let mut app = loaded_extensions_app();
        let old = app.ext_shared_seq;
        app.fetch_shared_extensions();
        app.handle_action(AppAction::ExtSharedLoaded {
            seq: old,
            result: Ok(Some(shared_resp("stale", true))),
        });
        assert_eq!(app.ext_shared.as_ref().unwrap().items[0].id, "a");

        let seq = app.ext_shared_seq;
        app.handle_action(AppAction::ExtSharedLoaded {
            seq,
            result: Ok(None),
        });
        assert!(app.ext_shared_unsupported);
        assert_eq!(popup(&app).items()[0].label, extensions::OLD_DAEMON);
        app.handle_modal_key(key(KeyCode::Char('s')));
        assert_eq!(app.status_banner, extensions::OLD_DAEMON);
        app.handle_modal_key(key(KeyCode::Tab));
        app.handle_modal_key(key(KeyCode::Tab));
        assert!(!app.ext_all, "engine views still work");
    }

    #[tokio::test]
    async fn late_mcp_config_cannot_restore_an_old_enabled_flag() {
        let mut app = loaded_extensions_app();
        let cfg = |enabled| {
            let (_, mut srv) = extensions::parse_server_line("gh npx x").unwrap();
            srv.enabled = enabled;
            ManagedMcpConfig {
                common: Some([("gh".to_string(), srv)].into()),
                engines: None,
            }
        };
        app.mcp_config = Some(cfg(Some(false)));
        let before = app.ext_mcp_seq;
        app.toggle_extension_item("extshared:mcp:gh", true);
        app.mcp_config = Some(cfg(None));
        // Sent before the write, or answered while it is in flight.
        for seq in [before, app.ext_mcp_seq] {
            app.handle_action(AppAction::McpConfigLoaded {
                seq,
                result: Ok(cfg(Some(false))),
            });
            assert_eq!(app.mcp_config, Some(cfg(None)));
        }
        let seq = app.ext_shared_seq;
        app.handle_action(AppAction::ExtWritten {
            seq,
            result: Ok(None),
        });
        // Still older than the refetch that followed the write.
        app.handle_action(AppAction::McpConfigLoaded {
            seq: before,
            result: Ok(cfg(Some(false))),
        });
        assert_eq!(app.mcp_config, Some(cfg(None)));
        let seq = app.ext_mcp_seq;
        app.handle_action(AppAction::McpConfigLoaded {
            seq,
            result: Ok(cfg(Some(false))),
        });
        assert_eq!(app.mcp_config, Some(cfg(Some(false))), "latest is applied");
    }

    #[tokio::test]
    async fn answers_from_an_older_write_do_not_touch_a_newer_one() {
        let mut app = loaded_extensions_app();
        app.toggle_extension_item("extshared:skill:a", false);
        let old = app.ext_shared_seq;
        let cfg = crate::config::TuiConfig {
            base_url: "http://127.0.0.1:7891".into(),
            auth_token: "test".into(),
            projects_root: None,
        };
        app.swap_client(&cfg, Default::default());
        assert!(app.ext_write.is_none(), "not stuck after reconnect");
        assert!(app.ext_shared_seq > old);

        app.toggle_extension_item("extshared:skill:a", false);
        let new = app.ext_write.expect("write in flight");
        app.handle_action(AppAction::ExtWritten {
            seq: old,
            result: Ok(Some(shared_resp("old-daemon", true))),
        });
        assert_eq!(app.ext_write, Some(new));
        assert!(app.ext_shared.is_none());
        // Other fetches bump the sequence; the write still completes.
        app.fetch_shared_extensions();
        app.handle_action(AppAction::ExtWritten {
            seq: new,
            result: Ok(None),
        });
        assert!(app.ext_write.is_none());
    }

    #[tokio::test]
    async fn engine_view_cursor_starts_on_the_first_row_not_a_header() {
        let mut app = loaded_extensions_app();
        app.handle_modal_key(key(KeyCode::Tab));
        app.handle_modal_key(key(KeyCode::Tab));
        assert_eq!(popup(&app).selected, 1);
        assert!(popup(&app).items()[1].value.is_some());
        // Loaded but empty shared list: there is no header to skip.
        let mut app = loaded_extensions_app();
        app.ext_shared = Some(SharedExtensionsResponse::default());
        app.handle_modal_key(key(KeyCode::Tab));
        app.handle_modal_key(key(KeyCode::Tab));
        assert_eq!(popup(&app).selected, 0);
    }

    #[tokio::test]
    async fn new_skill_asks_three_fields_and_keeps_the_modal_on_error() {
        let mut app = loaded_extensions_app();
        app.handle_modal_key(key(KeyCode::Char('s')));
        let answer = |app: &mut App, text: &str| {
            app.handle_paste(text.to_string());
            app.handle_modal_key(key(KeyCode::Enter));
        };
        answer(&mut app, "Bad Name");
        assert!(matches!(&app.modal, Some(Modal::Input(m)) if m.error.is_some()));
        app.handle_modal_key(KeyEvent::new(KeyCode::Char('u'), KeyModifiers::CONTROL));
        answer(&mut app, "my-skill");
        answer(&mut app, "when to use");
        app.handle_paste("# Title\r\nbody".to_string());
        let Some(Modal::Input(m)) = &app.modal else {
            panic!("no input")
        };
        assert_eq!(
            m.validate(),
            Ok(InputSubmit::Skill(CreateSharedSkillRequest {
                name: "my-skill".into(),
                description: "when to use".into(),
                instructions: "# Title\nbody".into(),
            }))
        );
        app.handle_modal_key(key(KeyCode::Enter));
        let id = app.settings_pending.expect("request sent");
        app.finish_settings_mutation(id, Err("HTTP 409: exists".into()));
        assert!(matches!(&app.modal, Some(Modal::Input(m)) if m.error.is_some()));
        assert_eq!(app.status_banner, "Skill error: HTTP 409: exists");
    }

    #[tokio::test]
    async fn mcp_input_submit_sends_update_and_keeps_modal_until_answered() {
        let mut app = mk_app();
        app.mcp_config = Some(ManagedMcpConfig::default());
        app.modal = Some(Modal::Input(InputModal::new(
            InputKind::McpServer {
                scope: "common".into(),
                edit: None,
            },
            "gh npx -y gh-mcp",
            (vec![0], 1),
        )));
        let Some(Modal::Input(m)) = app.modal.take() else {
            panic!()
        };
        app.handle_input_key(m, key(KeyCode::Enter));
        let Some(Modal::Input(m)) = &app.modal else {
            panic!("modal closed before the daemon answered")
        };
        assert!(m.req_id.is_some());
        assert!(app.settings_pending.is_some());
    }

    #[test]
    fn options_loaded_respects_lock_and_clears_loading_banner() {
        let loaded = |agent| AppAction::OptionsLoaded {
            agent,
            models: None,
            extensions: Ok(ExtensionsResponse {
                agent,
                mcps: vec![],
                plugins: vec![],
            }),
        };
        let mut app = mk_app();
        app.active_session = Some(ActiveSession {
            status: SessionStatus::Running,
            ..idle_claude()
        });
        app.status_banner = "Loading options...".into();
        app.handle_action(loaded(AgentType::Claude));
        assert!(app.modal.is_none());
        assert_eq!(app.status_banner, LOCKED_MSG);
        app.active_session.as_mut().unwrap().status = SessionStatus::Idle;
        app.status_banner = "Loading options...".into();
        app.handle_action(loaded(AgentType::Claude));
        assert!(matches!(app.modal, Some(Modal::Popup(_))));
        assert!(app.status_banner.is_empty());
    }

    #[test]
    fn options_refresh_for_another_agent_is_ignored() {
        let mut app = mk_app();
        app.active_session = Some(idle_claude());
        let refreshed = |agent| AppAction::OptionsRefreshed {
            agent,
            extensions: ExtensionsResponse {
                agent,
                mcps: vec![],
                plugins: vec![],
            },
        };
        app.handle_action(refreshed(AgentType::Opencode));
        assert!(app.extensions_cache.is_none());
        app.handle_action(refreshed(AgentType::Claude));
        assert!(app.extensions_cache.is_some());
    }

    #[test]
    fn session_updated_for_another_session_is_ignored() {
        let mut app = mk_app();
        app.active_session = Some(idle_claude()); // id "s1"
        app.options_in_flight = true;
        let settings = || SessionSettingsResponse {
            model: Some("x".into()),
            chrome: true,
            effort: None,
            effort_pending: false,
            disable_skills: true,
            safe_mode: false,
            enabled_mcps: None,
        };
        app.handle_action(AppAction::SessionUpdated {
            session_id: "other".into(),
            result: Ok(settings()),
        });
        let s = app.active_session.as_ref().unwrap();
        assert!(!s.disable_skills && s.model.is_none());
        // A stale response must not release the guard for the active session's PATCH.
        assert!(app.options_in_flight);
        app.handle_action(AppAction::SessionUpdated {
            session_id: "s1".into(),
            result: Ok(settings()),
        });
        assert!(app.active_session.as_ref().unwrap().disable_skills);
    }

    #[test]
    fn options_change_is_refused_while_a_patch_is_in_flight() {
        let mut app = mk_app();
        app.active_session = Some(idle_claude());
        app.options_in_flight = true;
        app.run_options_action("skills", false);
        assert!(app.status_banner.starts_with("Updating"));
        assert!(app.options_in_flight);
    }

    fn qitem(id: &str, text: &str) -> QueuedMessageItem {
        QueuedMessageItem {
            id: id.into(),
            text: text.into(),
            images: None,
            created_at: String::new(),
        }
    }

    fn queue_app(status: SessionStatus) -> App {
        let mut app = mk_app();
        app.active_session = Some(ActiveSession {
            status,
            ..mk_session()
        });
        app.composer_mode = ComposerMode::Insert;
        app
    }

    fn queue_ids(app: &App) -> Vec<String> {
        app.active_session
            .as_ref()
            .unwrap()
            .queue
            .iter()
            .map(|q| q.id.clone())
            .collect()
    }

    fn ev(seq: u64, event: StreamEventPayload) -> SequencedEvent {
        SequencedEvent {
            seq,
            timestamp: "t".into(),
            event,
        }
    }

    #[tokio::test]
    async fn enter_while_running_queues_optimistically() {
        let mut app = queue_app(SessionStatus::Running);
        app.composer = "later".into();
        app.composer_cursor = 5;
        app.handle_key(key(KeyCode::Enter));
        assert!(app.composer.is_empty());
        assert!(app.messages.is_empty());
        let ids = queue_ids(&app);
        assert_eq!(ids.len(), 1);
        assert!(ids[0].starts_with("pending-"));
        assert_eq!(app.active_session.as_ref().unwrap().queue[0].text, "later");
    }

    #[tokio::test]
    async fn queue_synced_ok_replaces_and_err_restores_draft() {
        let mut app = queue_app(SessionStatus::Running);
        app.composer = "later".into();
        app.handle_key(key(KeyCode::Enter));
        let pid = queue_ids(&app).remove(0);
        app.handle_action(AppAction::QueueSynced {
            session_id: "s1".into(),
            op: QueueOp::Enqueue,
            pending_id: Some(pid.clone()),
            restore_draft: Some(("later".into(), vec![])),
            result: Ok(vec![qitem("q1", "later")]),
        });
        assert_eq!(queue_ids(&app), vec!["q1"]);

        app.active_session
            .as_mut()
            .unwrap()
            .queue
            .push(qitem("pending-9", "oops"));
        app.handle_action(AppAction::QueueSynced {
            session_id: "s1".into(),
            op: QueueOp::Enqueue,
            pending_id: Some("pending-9".into()),
            restore_draft: Some(("oops".into(), vec![])),
            result: Err("HTTP 500: boom".into()),
        });
        assert_eq!(queue_ids(&app), vec!["q1"]);
        assert_eq!(app.composer, "oops");
        assert!(app.status_banner.contains("Queue failed"));

        // A newer draft is not overwritten; 404 suggests /new.
        app.composer = "typing".into();
        app.handle_action(AppAction::QueueSynced {
            session_id: "s1".into(),
            op: QueueOp::Enqueue,
            pending_id: None,
            restore_draft: Some(("lost".into(), vec![])),
            result: Err("HTTP 404: session not found".into()),
        });
        assert_eq!(app.composer, "typing");
        assert!(app.status_banner.contains("/new"));
    }

    #[test]
    fn stream_events_replace_queue_and_track_interruption() {
        let mut messages = Vec::new();
        let mut s = mk_session();
        let mut start = false;
        apply_stream_event(
            &mut messages,
            Some(&mut s),
            &mut start,
            &ev(
                1,
                StreamEventPayload::QueueUpdated {
                    queue: vec![qitem("a", "x"), qitem("b", "y")],
                },
            ),
        );
        assert_eq!(s.queue.len(), 2);
        apply_stream_event(
            &mut messages,
            Some(&mut s),
            &mut start,
            &ev(2, StreamEventPayload::QueueUpdated { queue: vec![] }),
        );
        assert!(s.queue.is_empty());

        let interrupt = |seq| {
            ev(
                seq,
                StreamEventPayload::TurnInterrupted {
                    reason: InterruptionReason::DaemonRestart,
                    at: "t".into(),
                },
            )
        };
        apply_stream_event(&mut messages, Some(&mut s), &mut start, &interrupt(3));
        assert!(s.interrupted.is_some());
        apply_stream_event(
            &mut messages,
            Some(&mut s),
            &mut start,
            &ev(
                4,
                StreamEventPayload::UserMessage {
                    text: "go".into(),
                    images: None,
                    source: None,
                },
            ),
        );
        assert!(s.interrupted.is_none());
        apply_stream_event(&mut messages, Some(&mut s), &mut start, &interrupt(5));
        apply_stream_event(
            &mut messages,
            Some(&mut s),
            &mut start,
            &ev(
                6,
                StreamEventPayload::StatusChange {
                    status: SessionStatus::Running,
                },
            ),
        );
        assert!(s.interrupted.is_none());
    }

    fn alt_enter() -> KeyEvent {
        KeyEvent::new(KeyCode::Enter, KeyModifiers::ALT)
    }

    fn ctrl_enter() -> KeyEvent {
        KeyEvent::new(KeyCode::Enter, KeyModifiers::CONTROL)
    }

    fn alt_s() -> KeyEvent {
        KeyEvent::new(KeyCode::Char('s'), KeyModifiers::ALT)
    }

    #[tokio::test]
    async fn alt_enter_is_newline_ctrl_enter_interrupts_and_alt_s_opens_system() {
        let mut app = queue_app(SessionStatus::Idle);
        app.composer = "a".into();
        app.composer_cursor = 1;
        app.handle_key(alt_enter());
        assert_eq!(app.composer, "a\n");
        // Idle Ctrl+Enter is a no-op: it must not type anything.
        app.handle_key(ctrl_enter());
        assert_eq!(app.composer, "a\n");
        // Alt+s opens SystemDetail without inserting 's'.
        app.handle_key(alt_s());
        assert!(matches!(app.modal, Some(Modal::SystemDetail)));
        assert_eq!(app.composer, "a\n");
        app.modal = None;
        // Alt+S also opens SystemDetail.
        app.handle_key(KeyEvent::new(
            KeyCode::Char('S'),
            KeyModifiers::ALT | KeyModifiers::SHIFT,
        ));
        assert!(matches!(app.modal, Some(Modal::SystemDetail)));
        assert_eq!(app.composer, "a\n");

        let mut app = queue_app(SessionStatus::Running);
        app.composer = "now".into();
        app.composer_cursor = 3;
        app.handle_key(alt_enter());
        assert_eq!(app.composer, "now\n");
        // Alt+s opens SystemDetail even while running (can_queue() is true).
        app.composer = "now".into();
        app.composer_cursor = 3;
        app.handle_key(alt_s());
        assert!(matches!(app.modal, Some(Modal::SystemDetail)));
        assert_eq!(app.composer, "now");
        app.modal = None;

        // Alt+Shift+S runs parallel Send now while running (does not interrupt the main turn).
        app.handle_key(KeyEvent::new(
            KeyCode::Char('S'),
            KeyModifiers::ALT | KeyModifiers::SHIFT,
        ));
        assert!(app.composer.is_empty());
        assert_eq!(app.status_banner, "Sending in parallel...");

        app.composer = "now".into();
        app.composer_cursor = 3;
        app.handle_key(ctrl_enter());
        assert!(app.composer.is_empty());
        assert_eq!(app.status_banner, "Sending in parallel...");

        // Alt+Shift+I is explicit Stop & send (interrupts the running turn).
        app.composer = "urgent".into();
        app.composer_cursor = 6;
        app.handle_key(KeyEvent::new(
            KeyCode::Char('I'),
            KeyModifiers::ALT | KeyModifiers::SHIFT,
        ));
        assert!(app.composer.is_empty());
        assert_eq!(app.status_banner, "Interrupting turn...");

        // `/stop-send <message>` also explicitly interrupts and sends.
        app.composer = "/stop-send do this now".into();
        app.send_composer_message();
        assert!(app.composer.is_empty());
        assert_eq!(app.status_banner, "Interrupting turn...");

        // Bare `/stop-send` shows usage.
        app.composer = "/stop-send".into();
        app.send_composer_message();
        assert_eq!(app.status_banner, "Usage: /stop-send <message>");

        // Empty draft and empty queue: nothing to send.
        app.handle_key(ctrl_enter());
        assert_eq!(app.status_banner, "Nothing to send");
        // Empty draft with a queue sends its first item in parallel.
        app.active_session
            .as_mut()
            .unwrap()
            .queue
            .push(qitem("q", "z"));
        app.handle_key(ctrl_enter());
        assert_eq!(app.status_banner, "Sending in parallel...");
    }

    #[test]
    fn ctrl_j_inserts_newline() {
        let mut app = queue_app(SessionStatus::Idle);
        app.composer = "a".into();
        app.composer_cursor = 1;
        app.handle_key(KeyEvent::new(KeyCode::Char('j'), KeyModifiers::CONTROL));
        assert_eq!(app.composer, "a\n");
    }

    #[test]
    fn pending_ids_are_unique_and_banners_follow_the_operation() {
        let mut app = queue_app(SessionStatus::Idle);
        app.handle_action(AppAction::QueueSynced {
            session_id: "s1".into(),
            op: QueueOp::InterruptSend,
            pending_id: None,
            restore_draft: None,
            result: Ok(vec![]),
        });
        assert_eq!(app.status_banner, "Sent");
        app.handle_action(AppAction::QueuedForwarded {
            session_id: "s1".into(),
            queue_id: "q1".into(),
            parallel: true,
            outcome: QueuedForwardOutcome::AlreadySent(vec![]),
        });
        assert_eq!(app.status_banner, "Already sent by the agent");
    }

    /// Serves canned HTTP responses on localhost and records each request line.
    async fn fake_daemon(
        body: &'static str,
    ) -> (String, std::sync::Arc<std::sync::Mutex<Vec<String>>>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let log = seen.clone();
        tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = listener.accept().await else {
                    return;
                };
                let mut buf = vec![0u8; 4096];
                let n = sock.read(&mut buf).await.unwrap_or(0);
                let head = String::from_utf8_lossy(&buf[..n]).to_string();
                log.lock()
                    .unwrap()
                    .push(head.lines().next().unwrap_or("").to_string());
                let resp = format!(
                    "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = sock.write_all(resp.as_bytes()).await;
            }
        });
        (url, seen)
    }

    #[tokio::test]
    async fn send_now_does_not_interrupt_when_item_was_already_dispatched() {
        let (url, seen) = fake_daemon(r#"{"removed":false,"queue":[]}"#).await;
        let client = DaemonClient::new(&crate::config::TuiConfig {
            base_url: url,
            auth_token: "t".into(),
            projects_root: None,
        })
        .unwrap();
        let outcome = send_queued_now_flow(&client, "s1", qitem("q1", "hi")).await;
        assert!(matches!(outcome, QueuedForwardOutcome::AlreadySent(ref q) if q.is_empty()));
        let seen = seen.lock().unwrap();
        assert_eq!(seen.len(), 1, "{seen:?}");
        assert!(seen[0].starts_with("DELETE /api/sessions/s1/queue/q1"));
    }

    #[tokio::test]
    async fn send_now_interrupts_after_a_successful_remove() {
        let (url, seen) = fake_daemon(r#"{"removed":true,"sent":true,"queue":[]}"#).await;
        let client = DaemonClient::new(&crate::config::TuiConfig {
            base_url: url,
            auth_token: "t".into(),
            projects_root: None,
        })
        .unwrap();
        let outcome = send_queued_now_flow(&client, "s1", qitem("q1", "hi")).await;
        assert!(matches!(outcome, QueuedForwardOutcome::InterruptSent(_)));
        let seen = seen.lock().unwrap();
        assert_eq!(seen.len(), 2, "{seen:?}");
        assert!(seen[1].starts_with("POST /api/sessions/s1/interrupt-send"));
    }

    /// Serves a scripted sequence of `(status, json_body)` responses and logs request lines.
    async fn fake_daemon_seq(
        responses: Vec<(u16, &'static str)>,
    ) -> (String, std::sync::Arc<std::sync::Mutex<Vec<String>>>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let log = seen.clone();
        tokio::spawn(async move {
            for (status, body) in responses {
                let Ok((mut sock, _)) = listener.accept().await else {
                    return;
                };
                let mut buf = vec![0u8; 4096];
                let n = sock.read(&mut buf).await.unwrap_or(0);
                let head = String::from_utf8_lossy(&buf[..n]).to_string();
                log.lock()
                    .unwrap()
                    .push(head.lines().next().unwrap_or("").to_string());
                let resp = format!(
                    "HTTP/1.1 {status} X\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = sock.write_all(resp.as_bytes()).await;
            }
        });
        (url, seen)
    }

    #[tokio::test]
    async fn queued_side_flow_stops_on_already_sent_and_reenqueues_on_failure() {
        let (url, seen) = fake_daemon_seq(vec![(200, r#"{"removed":false,"queue":[]}"#)]).await;
        let client = DaemonClient::new(&crate::config::TuiConfig {
            base_url: url,
            auth_token: "t".into(),
            projects_root: None,
        })
        .unwrap();
        let out = send_queued_side_flow(&client, "s1", qitem("q1", "hi")).await;
        assert!(matches!(out, QueuedForwardOutcome::AlreadySent(_)));
        assert_eq!(seen.lock().unwrap().len(), 1);

        // Remove succeeds, POST /side fails -> re-enqueues item.
        let (url, seen) = fake_daemon_seq(vec![
            (200, r#"{"removed":true,"queue":[]}"#),
            (500, r#"{"error":"boom"}"#),
            (
                200,
                r#"{"queued":true,"queue":[{"id":"q2","text":"hi","createdAt":""}]}"#,
            ),
        ])
        .await;
        let client = DaemonClient::new(&crate::config::TuiConfig {
            base_url: url,
            auth_token: "t".into(),
            projects_root: None,
        })
        .unwrap();
        let out = send_queued_side_flow(&client, "s1", qitem("q1", "hi")).await;
        assert!(matches!(
            out,
            QueuedForwardOutcome::ForwardFailedReenqueued { ref queue, .. } if queue.len() == 1
        ));
        let log = seen.lock().unwrap().clone();
        assert_eq!(log.len(), 3);
        assert!(log[0].starts_with("DELETE /api/sessions/s1/queue/q1"));
        assert!(log[1].starts_with("POST /api/sessions/s1/side"));
        assert!(log[2].starts_with("POST /api/sessions/s1/queue"));

        // Re-enqueue also fails -> returns ForwardFailedLost so composer can restore draft.
        let (url, _) = fake_daemon_seq(vec![
            (200, r#"{"removed":true,"queue":[]}"#),
            (500, r#"{"error":"boom"}"#),
            (500, r#"{"error":"nope"}"#),
        ])
        .await;
        let client = DaemonClient::new(&crate::config::TuiConfig {
            base_url: url,
            auth_token: "t".into(),
            projects_root: None,
        })
        .unwrap();
        let out = send_queued_side_flow(&client, "s1", qitem("q1", "save me")).await;
        assert!(matches!(
            out,
            QueuedForwardOutcome::ForwardFailedLost { ref text, .. } if text == "save me"
        ));
    }

    fn mk_side_info(
        id: &str,
        status: SideAgentStatus,
        files_changed: Option<u64>,
    ) -> SideAgentInfo {
        SideAgentInfo {
            id: id.into(),
            session_id: "s1".into(),
            agent: AgentType::Claude,
            text: "check lint".into(),
            status,
            started_at: "2026-12-26T10:00:00Z".into(),
            ended_at: (status != SideAgentStatus::Running).then(|| "2026-12-26T10:00:05Z".into()),
            output: "running checks".into(),
            error: None,
            isolated: true,
            branch: files_changed.map(|_| "tillr/side-1".into()),
            worktree_path: files_changed.map(|_| "/tmp/wt".into()),
            files_changed,
        }
    }

    #[tokio::test]
    async fn handle_side_sent_covers_queued_started_sent_and_outdated_404() {
        let mut app = queue_app(SessionStatus::Running);
        app.handle_action(AppAction::SideSent {
            session_id: "s1".into(),
            restore_draft: Some(("x".into(), vec![])),
            result: Ok(SendSideResponse {
                outcome: SendSideOutcome::Queued,
                side: None,
                reason: Some("cap reached".into()),
                queue: vec![qitem("q1", "x")],
            }),
        });
        assert_eq!(app.status_banner, "Added to the queue: cap reached");
        assert_eq!(queue_ids(&app), vec!["q1"]);

        app.handle_action(AppAction::SideSent {
            session_id: "s1".into(),
            restore_draft: None,
            result: Ok(SendSideResponse {
                outcome: SendSideOutcome::Started,
                side: Some(mk_side_info("side1", SideAgentStatus::Running, None)),
                reason: None,
                queue: vec![],
            }),
        });
        assert_eq!(app.status_banner, "Running in parallel");
        assert_eq!(
            app.active_session
                .as_ref()
                .unwrap()
                .side_agents
                .entries
                .len(),
            1
        );

        // 404 without "session" hints daemon outdated and restores draft.
        app.handle_action(AppAction::SideSent {
            session_id: "s1".into(),
            restore_draft: Some(("keep me".into(), vec![])),
            result: Err("HTTP 404: Not Found".into()),
        });
        assert!(app.status_banner.contains("does not support Send now"));
        assert_eq!(app.composer, "keep me");

        // 404 mentioning "session" uses generic error and restores draft.
        app.composer.clear();
        app.handle_action(AppAction::SideSent {
            session_id: "s1".into(),
            restore_draft: Some(("keep2".into(), vec![])),
            result: Err("HTTP 404: Session not found".into()),
        });
        assert!(app.status_banner.starts_with("Send now failed:"));
        assert_eq!(app.composer, "keep2");
    }

    #[tokio::test]
    async fn side_cards_toggle_by_keyboard_and_click_and_survive_reinit() {
        let mut app = queue_app(SessionStatus::Idle);
        let done = mk_side_info("side1", SideAgentStatus::Done, None);
        app.active_session.as_mut().unwrap().side_agents =
            crate::side_agent::init_side_state(std::slice::from_ref(&done), &app.messages);
        let expanded = |app: &App| {
            app.side_collapse
                .is_expanded("side1", SideAgentStatus::Done)
        };

        app.handle_key(alt(']'));
        while app.item_cursor.as_ref().is_some_and(|k| !k.is_side()) {
            app.handle_key(alt(']'));
        }
        assert_eq!(app.item_cursor, Some(crate::items::ItemKey::side("side1")));
        app.handle_key(alt('v'));
        assert!(expanded(&app));

        // Re-initialising the same session keeps the manual expand.
        app.active_session.as_mut().unwrap().side_agents =
            crate::side_agent::init_side_state(&[done], &app.messages);
        assert!(expanded(&app));

        app.layout.chat = Rect::new(0, 0, 80, 20);
        app.chat_text = ChatText::new(vec![ratatui::text::Line::from("header")], 78);
        app.side_header_rows = vec![(0, "side1".into())];
        app.chat_scroll = 0;
        for kind in [
            MouseEventKind::Down(MouseButton::Left),
            MouseEventKind::Up(MouseButton::Left),
        ] {
            app.handle_mouse(MouseEvent {
                kind,
                column: 5,
                row: 0,
                modifiers: KeyModifiers::NONE,
            });
        }
        assert!(!expanded(&app));
    }

    #[tokio::test]
    async fn side_popup_stop_diff_discard_and_restart_failure() {
        let mut app = queue_app(SessionStatus::Running);
        app.execute_tillr_command(TillrCommand::Side);
        assert!(app.modal.is_none());
        assert_eq!(app.status_banner, "No parallel side agents in this session");

        // Early progress arrives before side_started via stream events.
        app.handle_stream_signal(StreamSignal::Event {
            session_id: "s1".into(),
            event: ev(
                1,
                StreamEventPayload::SideProgress {
                    id: "side1".into(),
                    output: "early chunk".into(),
                },
            ),
        });
        app.handle_stream_signal(StreamSignal::Event {
            session_id: "s1".into(),
            event: ev(
                2,
                StreamEventPayload::SideStarted {
                    side: Box::new(SideAgentInfo {
                        output: String::new(),
                        ..mk_side_info("side1", SideAgentStatus::Running, None)
                    }),
                },
            ),
        });
        assert_eq!(
            app.active_session.as_ref().unwrap().side_agents.entries[0]
                .info
                .output,
            "early chunk"
        );

        // Open /side and stop running item with 'x'.
        app.execute_tillr_command(TillrCommand::Side);
        assert!(
            matches!(app.modal, Some(Modal::Popup(ref st)) if st.kind == PopupKind::SideAgents)
        );
        app.handle_key(key(KeyCode::Char('x')));
        assert_eq!(app.status_banner, "Stopping side agent...");

        // Daemon finishes the side agent with a worktree diff.
        app.handle_stream_signal(StreamSignal::Event {
            session_id: "s1".into(),
            event: ev(
                3,
                StreamEventPayload::SideFinished {
                    side: Box::new(mk_side_info("side1", SideAgentStatus::Done, Some(2))),
                },
            ),
        });
        // Press 'v' to open diff overlay and load diff.
        app.handle_key(key(KeyCode::Char('v')));
        assert!(matches!(app.modal, Some(Modal::SideDiff(_))));
        app.handle_action(AppAction::SideDiffLoaded {
            session_id: "s1".into(),
            side_id: "side1".into(),
            result: Ok("+added line\n-removed line".into()),
        });
        if let Some(Modal::SideDiff(ref m)) = app.modal {
            assert_eq!(m.diff.as_deref(), Some("+added line\n-removed line"));
        } else {
            panic!("expected SideDiff modal");
        }
        // Close diff -> returns to /side popup.
        app.handle_key(key(KeyCode::Esc));
        assert!(
            matches!(app.modal, Some(Modal::Popup(ref st)) if st.kind == PopupKind::SideAgents)
        );

        // Press 'D' -> discard confirm modal; 'n' cancels back to /side popup.
        app.handle_key(keym(KeyCode::Char('D'), KeyModifiers::SHIFT));
        assert!(matches!(app.modal, Some(Modal::SideDiscard(_))));
        app.handle_key(key(KeyCode::Char('n')));
        assert!(
            matches!(app.modal, Some(Modal::Popup(ref st)) if st.kind == PopupKind::SideAgents)
        );

        // 'D' then 'y' confirms discard; action marks discarded = true.
        app.handle_key(keym(KeyCode::Char('D'), KeyModifiers::SHIFT));
        app.handle_key(key(KeyCode::Char('y')));
        app.handle_action(AppAction::SideWorktreeDiscarded {
            session_id: "s1".into(),
            side_id: "side1".into(),
            result: Ok(true),
        });
        assert!(app.active_session.as_ref().unwrap().side_agents.entries[0].discarded);
        assert_eq!(app.status_banner, "Side agent worktree discarded");

        // Running side agent fails cleanly on daemon restart (SessionLost).
        app.handle_stream_signal(StreamSignal::Event {
            session_id: "s1".into(),
            event: ev(
                4,
                StreamEventPayload::SideStarted {
                    side: Box::new(mk_side_info("side2", SideAgentStatus::Running, None)),
                },
            ),
        });
        app.handle_stream_signal(StreamSignal::SessionLost {
            session_id: "s1".into(),
        });
        let s2 = &app.active_session.as_ref().unwrap().side_agents.entries[1].info;
        assert_eq!(s2.status, SideAgentStatus::Failed);
        assert_eq!(s2.error.as_deref(), Some("Daemon restarted"));
    }

    #[tokio::test]
    async fn queue_popup_keys_dispatch_parallel_interrupt_and_delete() {
        let mut app = queue_app(SessionStatus::Running);
        app.active_session.as_mut().unwrap().queue = vec![qitem("q1", "first")];

        app.execute_tillr_command(TillrCommand::Queue);
        app.handle_key(key(KeyCode::Char('s')));
        assert_eq!(app.status_banner, "Sending in parallel...");
        assert!(app.modal.is_none());

        // While q1 is in flight, repeat send/delete actions are guarded.
        app.execute_tillr_command(TillrCommand::Queue);
        app.handle_key(key(KeyCode::Char('i')));
        assert_eq!(app.status_banner, "Already sending queued message...");
        app.handle_key(key(KeyCode::Delete));
        assert_eq!(app.status_banner, "Already sending queued message...");
        app.modal = None;
        app.handle_key(ctrl_enter());
        assert_eq!(app.status_banner, "Already sending queued message...");

        // Clear in-flight guard via QueuedForwarded result.
        app.handle_action(AppAction::QueuedForwarded {
            session_id: "s1".into(),
            queue_id: "q1".into(),
            parallel: true,
            outcome: QueuedForwardOutcome::ForwardFailedReenqueued {
                error: "HTTP 500: boom".into(),
                queue: vec![qitem("q1", "first")],
            },
        });
        assert!(
            !app.active_session
                .as_ref()
                .unwrap()
                .queued_sending
                .contains("q1")
        );

        app.execute_tillr_command(TillrCommand::Queue);
        app.handle_key(key(KeyCode::Enter));
        assert_eq!(app.status_banner, "Sending in parallel...");
        assert!(app.modal.is_none());
        app.handle_action(AppAction::QueuedForwarded {
            session_id: "s1".into(),
            queue_id: "q1".into(),
            parallel: true,
            outcome: QueuedForwardOutcome::AlreadySent(vec![qitem("q1", "first")]),
        });

        app.execute_tillr_command(TillrCommand::Queue);
        app.handle_key(key(KeyCode::Char('i')));
        assert_eq!(app.status_banner, "Interrupting turn...");
        assert!(app.modal.is_none());
        app.handle_action(AppAction::QueuedForwarded {
            session_id: "s1".into(),
            queue_id: "q1".into(),
            parallel: false,
            outcome: QueuedForwardOutcome::RemoveFailed("err".into()),
        });

        app.execute_tillr_command(TillrCommand::Queue);
        app.handle_key(key(KeyCode::Delete));
        assert_eq!(app.status_banner, "Removing...");
        assert!(matches!(app.modal, Some(Modal::Popup(ref st)) if st.kind == PopupKind::Queue));
    }

    #[tokio::test]
    async fn disconnected_fails_running_sides_and_is_animating_tracks_them() {
        let mut app = queue_app(SessionStatus::Idle);
        assert!(!app.is_animating());

        app.handle_stream_signal(StreamSignal::Event {
            session_id: "s1".into(),
            event: ev(
                1,
                StreamEventPayload::SideStarted {
                    side: Box::new(mk_side_info("side-r", SideAgentStatus::Running, None)),
                },
            ),
        });
        assert!(app.is_animating());

        // Open /side popup and trigger fatal disconnect; popup refreshes and card fails.
        app.execute_tillr_command(TillrCommand::Side);
        app.handle_stream_signal(StreamSignal::Disconnected {
            session_id: "s1".into(),
            reason: "401 Unauthorized".into(),
        });
        let s = app.active_session.as_ref().unwrap();
        assert_eq!(
            s.side_agents.entries[0].info.status,
            SideAgentStatus::Failed
        );
        assert_eq!(
            s.side_agents.entries[0].info.error.as_deref(),
            Some("Daemon restarted")
        );
        assert!(!app.is_animating());
        if let Some(Modal::Popup(ref st)) = app.modal {
            assert_eq!(st.kind, PopupKind::SideAgents);
            assert!(st.popup.items()[0].label.starts_with('✕'));
        } else {
            panic!("expected refreshed SideAgents popup");
        }
    }

    #[tokio::test]
    async fn side_discard_guard_selection_restore_diff_wheel_and_stop_send_behaviors() {
        let mut app = queue_app(SessionStatus::Running);
        app.pending_images.push((
            ImageAttachment {
                name: "img.png".into(),
                mime_type: "image/png".into(),
                data_base64: "AAAA".into(),
            },
            3,
        ));
        // Running a non-stop-send slash command preserves pending_images untouched.
        app.composer = "/help".into();
        app.send_composer_message();
        assert_eq!(app.pending_images.len(), 1);
        assert_eq!(app.pending_images[0].1, 3);
        app.modal = None;

        // Selecting /stop-send from autocomplete inserts "/stop-send " instead of executing.
        app.composer = "/stop-s".into();
        app.composer_cursor = app.composer.chars().count();
        app.slash_selected = 0;
        assert!(app.slash_active());
        app.handle_key(key(KeyCode::Enter));
        assert_eq!(app.composer, "/stop-send ");
        assert_eq!(app.composer_cursor, "/stop-send ".chars().count());

        // Vim Normal mode Ctrl+Enter runs parallel Send now.
        app.composer_mode = ComposerMode::Normal;
        app.composer = "parallel from normal".into();
        app.composer_cursor = 0;
        app.handle_key(ctrl_enter());
        assert_eq!(app.status_banner, "Sending in parallel...");
        assert!(app.composer.is_empty());

        // Two side agents: selecting the second, opening diff, scrolling with wheel, closing keeps index 1.
        app.handle_stream_signal(StreamSignal::Event {
            session_id: "s1".into(),
            event: ev(
                1,
                StreamEventPayload::SideStarted {
                    side: Box::new(mk_side_info("side-a", SideAgentStatus::Done, Some(1))),
                },
            ),
        });
        app.handle_stream_signal(StreamSignal::Event {
            session_id: "s1".into(),
            event: ev(
                2,
                StreamEventPayload::SideStarted {
                    side: Box::new(mk_side_info("side-b", SideAgentStatus::Done, Some(2))),
                },
            ),
        });
        app.execute_tillr_command(TillrCommand::Side);
        app.handle_key(key(KeyCode::Down));
        app.handle_key(key(KeyCode::Char('v')));
        assert!(matches!(app.modal, Some(Modal::SideDiff(ref m)) if m.side_id == "side-b"));
        app.scroll_modal(3);
        assert!(matches!(app.modal, Some(Modal::SideDiff(ref m)) if m.scroll == 3));
        app.scroll_modal(-1);
        assert!(matches!(app.modal, Some(Modal::SideDiff(ref m)) if m.scroll == 2));
        app.handle_key(key(KeyCode::Esc));
        if let Some(Modal::Popup(ref st)) = app.modal {
            assert_eq!(st.popup.selected, 1);
        } else {
            panic!("expected SideAgents popup at index 1");
        }

        // Discard guard blocks duplicate DELETE while in flight.
        app.handle_key(keym(KeyCode::Char('D'), KeyModifiers::SHIFT));
        app.handle_key(key(KeyCode::Char('y')));
        assert_eq!(app.status_banner, "Discarding worktree...");
        app.handle_key(keym(KeyCode::Char('D'), KeyModifiers::SHIFT));
        app.handle_key(key(KeyCode::Char('y')));
        assert_eq!(app.status_banner, "Already discarding worktree...");
        app.handle_action(AppAction::SideWorktreeDiscarded {
            session_id: "s1".into(),
            side_id: "side-b".into(),
            result: Ok(true),
        });
        assert!(
            !app.active_session
                .as_ref()
                .unwrap()
                .side_discarding
                .contains("side-b")
        );
    }

    #[tokio::test]
    async fn resume_requires_interruption_and_idle() {
        let mut app = queue_app(SessionStatus::Idle);
        app.execute_tillr_command(TillrCommand::Resume);
        assert_eq!(app.status_banner, "Nothing to resume");
        app.active_session.as_mut().unwrap().interrupted = Some(TurnInterruption {
            reason: InterruptionReason::ProcessExit,
            at: "t".into(),
        });
        app.execute_tillr_command(TillrCommand::Resume);
        assert_eq!(app.messages.last().unwrap().text, RESUME_PROMPT);
        // Now running: refuses to resume again.
        app.execute_tillr_command(TillrCommand::Resume);
        assert_eq!(app.status_banner, "Turn is already running");
    }

    #[tokio::test]
    async fn queue_popup_lists_deletes_and_closes() {
        let mut app = queue_app(SessionStatus::Running);
        app.execute_tillr_command(TillrCommand::Queue);
        assert!(app.modal.is_none());
        assert_eq!(app.status_banner, "Queue is empty");

        let mut multi = qitem("pending-1", "first\nline");
        multi.images = Some(vec![]);
        app.active_session.as_mut().unwrap().queue =
            vec![multi, qitem("q2", ""), qitem("q3", "third")];
        app.execute_tillr_command(TillrCommand::Queue);
        let Some(Modal::Popup(st)) = &app.modal else {
            panic!("popup expected");
        };
        let labels: Vec<_> = st.popup.items().iter().map(|i| i.label.clone()).collect();
        assert_eq!(labels, vec!["1 first line", "2 [0 image(s)]", "3 third"]);

        // `d` on a still-pending item is rejected and the item stays listed.
        app.handle_key(key(KeyCode::Char('d')));
        assert_eq!(queue_ids(&app), vec!["pending-1", "q2", "q3"]);
        assert_eq!(app.status_banner, "Still queuing, try again in a moment");
        // So is Enter, and the popup stays open.
        app.status_banner.clear();
        app.handle_key(key(KeyCode::Enter));
        assert_eq!(app.status_banner, "Still queuing, try again in a moment");
        assert!(matches!(app.modal, Some(Modal::Popup(_))));

        // Deleting a server item: listed until the daemon confirms, then "Removed".
        app.handle_key(key(KeyCode::Down));
        app.handle_key(key(KeyCode::Char('d')));
        assert_eq!(queue_ids(&app), vec!["pending-1", "q2", "q3"]);
        app.handle_action(AppAction::QueueSynced {
            session_id: "s1".into(),
            op: QueueOp::Delete,
            pending_id: None,
            restore_draft: None,
            result: Ok(vec![qitem("pending-1", "x"), qitem("q3", "third")]),
        });
        assert_eq!(app.status_banner, "Removed from queue");
        assert_ne!(app.status_banner, "Sent");
        assert_eq!(queue_ids(&app), vec!["pending-1", "q3"]);

        // A failed DELETE keeps the item.
        app.handle_action(AppAction::QueueSynced {
            session_id: "s1".into(),
            op: QueueOp::Delete,
            pending_id: None,
            restore_draft: None,
            result: Err("HTTP 500: boom".into()),
        });
        assert_eq!(queue_ids(&app), vec!["pending-1", "q3"]);
        assert!(app.status_banner.contains("Queue failed"));

        // A stream update closes the popup once the queue is empty.
        app.handle_stream_signal(StreamSignal::Event {
            session_id: "s1".into(),
            event: ev(1, StreamEventPayload::QueueUpdated { queue: vec![] }),
        });
        assert!(app.modal.is_none());
    }

    // ---- checkpoint rewind / worktree ----

    fn cp(seq: u64, label: Option<&str>, at: &str, files: &[&str]) -> Checkpoint {
        Checkpoint {
            seq,
            created_at: at.into(),
            label: label.map(str::to_string),
            files_changed: Some(files.iter().map(|f| f.to_string()).collect()),
        }
    }

    fn umsg(id: &str, text: &str, at: &str) -> ChatMessage {
        ChatMessage {
            id: id.into(),
            role: MessageRole::User,
            text: text.into(),
            images: None,
            thinking: None,
            tool_calls: None,
            parts: None,
            question_options: None,
            usage: None,
            context_tokens: None,
            context_window: None,
            created_at: at.into(),
            source: None,
        }
    }

    fn amsg(id: &str, text: &str) -> ChatMessage {
        ChatMessage {
            role: MessageRole::Assistant,
            ..umsg(id, text, "")
        }
    }

    const T0: &str = "2026-12-21T10:00:00Z";

    fn rewind_app(agent: AgentType) -> App {
        let mut app = mk_app();
        app.active_session = Some(ActiveSession {
            agent,
            status: SessionStatus::Idle,
            session_id: "s1".into(),
            ..mk_session()
        });
        app.messages = vec![
            umsg("u1", "first", T0),
            amsg("a1", "ok"),
            umsg("u2", "second", T0),
            amsg("a2", "done"),
        ];
        app.msg_seq.insert("u1".into(), 5);
        app.msg_seq.insert("u2".into(), 9);
        app.checkpoints = vec![
            cp(5, Some("first"), T0, &["a.rs"]),
            cp(9, Some("second"), T0, &[]),
        ];
        app.remap_checkpoints();
        app
    }

    #[test]
    fn mapping_uses_seq_then_history_label_within_two_minutes() {
        let msgs = vec![
            umsg("h1", "refactor the parser", "2026-12-21T10:00:30Z"),
            umsg("h2", "refactor the parser", "2026-12-21T11:00:00Z"),
            umsg("h3", "other", T0),
        ];
        let mut seqs = HashMap::new();
        let cps = vec![
            cp(3, Some("refactor the parser"), T0, &[]),
            cp(4, Some("no match"), T0, &[]),
        ];
        let m = map_checkpoints(&msgs, &mut seqs, &cps);
        assert_eq!(m.get("h1"), Some(&3));
        assert!(!m.contains_key("h2") && !m.contains_key("h3"));
        assert_eq!(seqs.get("h1"), Some(&3));

        // Known seq wins; unknown seq (no checkpoint) is not mapped.
        let mut seqs = HashMap::from([("h3".to_string(), 7), ("h2".to_string(), 99)]);
        let m = map_checkpoints(&msgs, &mut seqs, &[cp(7, None, T0, &[])]);
        assert_eq!(m.get("h3"), Some(&7));
        assert!(!m.contains_key("h2"));
    }

    #[test]
    fn dedup_branch_still_records_seq() {
        let mut messages = vec![umsg("local-user-1", "hello", T0)];
        let mut session = mk_session();
        let mut start = false;
        let event = ev(
            42,
            StreamEventPayload::UserMessage {
                text: "hello".into(),
                images: None,
                source: None,
            },
        );
        apply_stream_event(&mut messages, Some(&mut session), &mut start, &event);
        assert_eq!(messages.len(), 1); // deduped against the optimistic message
        let mut seqs = HashMap::new();
        record_user_seq(&messages, &mut seqs, &event);
        assert_eq!(seqs.get("local-user-1"), Some(&42));
        let m = map_checkpoints(&messages, &mut seqs, &[cp(42, None, T0, &[])]);
        assert_eq!(m.get("local-user-1"), Some(&42));
    }

    #[test]
    fn create_request_sends_worktree_for_drafts_only() {
        let mut d = ActiveSession::new_draft(AgentType::Claude, "/tmp/p".into(), None);
        assert_eq!(d.create_request().worktree, None);
        d.worktree = true;
        let req = d.create_request();
        assert_eq!(req.worktree, Some(true));
        assert_eq!(serde_json::to_value(&req).unwrap()["worktree"], true);
        let off = ActiveSession::new_draft(AgentType::Claude, "/tmp/p".into(), None);
        assert!(
            serde_json::to_value(off.create_request())
                .unwrap()
                .get("worktree")
                .is_none()
        );
    }

    #[tokio::test]
    async fn worktree_toggle_only_for_drafts_and_resets_after_creation() {
        let mut app = mk_app();
        app.start_draft(AgentType::Claude, "/tmp/proj".into(), None);
        app.open_options_popup();
        app.run_options_action("worktree", true);
        assert!(app.active_session.as_ref().unwrap().worktree);
        let s = app.active_session.clone().unwrap();
        let p = options_popup(&s, &[], &[]);
        assert!(p.items().iter().any(|i| i.label.starts_with("Worktree")));

        app.composer = "hi".into();
        app.send_composer_message();
        let req_id = app.open_req_id;
        let mut resp = draft_response("claude");
        resp.worktree_branch = Some("helm/ab12cd".into());
        app.handle_action(AppAction::DraftCreated {
            req_id,
            title: "t".into(),
            permission_mode: None,
            result: Ok(resp),
            text: "hi".into(),
            images: None,
        });
        let s = app.active_session.clone().unwrap();
        assert!(!s.worktree && !s.draft);
        assert_eq!(s.worktree_branch.as_deref(), Some("helm/ab12cd"));
        assert!(
            !options_popup(&s, &[], &[])
                .items()
                .iter()
                .any(|i| i.label.starts_with("Worktree"))
        );
    }

    #[test]
    fn rewound_event_parses() {
        let ev: SequencedEvent = serde_json::from_str(
            r#"{"seq":3,"timestamp":"t","event":{"type":"rewound","seq":42,"conversationRewound":true}}"#,
        )
        .unwrap();
        assert!(matches!(
            ev.event,
            StreamEventPayload::Rewound {
                seq: 42,
                conversation_rewound: true
            }
        ));
    }

    #[tokio::test]
    async fn rewind_result_truncates_for_claude_and_fills_composer() {
        let mut app = rewind_app(AgentType::Claude);
        app.rewind_pending = Some(9);
        app.handle_action(AppAction::RewindDone {
            session_id: "s1".into(),
            seq: 9,
            result: Ok(RewindResponse {
                restored_files: vec!["a.rs".into(), "b.rs".into()],
                conversation_rewound: true,
                prompt: "second".into(),
            }),
        });
        assert_eq!(app.messages.len(), 2);
        assert_eq!(app.composer, "second");
        assert_eq!(app.status_banner, "↺ Rewound to turn 9 · 2 files restored");
        assert!(app.rewind_pending.is_none());
        assert!(!app.msg_checkpoint.contains_key("u2"));
    }

    #[tokio::test]
    async fn rewind_result_files_only_keeps_chat() {
        let mut app = rewind_app(AgentType::Codex);
        app.handle_action(AppAction::RewindDone {
            session_id: "s1".into(),
            seq: 5,
            result: Ok(RewindResponse {
                restored_files: vec!["a.rs".into()],
                conversation_rewound: false,
                prompt: "first".into(),
            }),
        });
        assert_eq!(app.messages.len(), 4);
        assert!(app.composer.is_empty());
        assert_eq!(
            app.status_banner,
            "Files only · ↺ Rewound to turn 5 · 1 file restored"
        );
    }

    #[tokio::test]
    async fn rewind_conflict_shows_busy_message() {
        let mut app = rewind_app(AgentType::Claude);
        app.handle_action(AppAction::RewindDone {
            session_id: "s1".into(),
            seq: 9,
            result: Err("HTTP 409: busy".into()),
        });
        assert_eq!(app.status_banner, REWIND_BUSY_MSG);
        assert_eq!(app.messages.len(), 4);
    }

    #[tokio::test]
    async fn rewound_event_deduped_against_http_response() {
        let mut app = rewind_app(AgentType::Claude);
        // WS echo while our request is pending is ignored.
        app.rewind_pending = Some(9);
        app.on_rewound_event(9, true);
        assert_eq!(app.messages.len(), 4);
        app.rewind_pending = None;
        // WS echo after the HTTP response is swallowed exactly once.
        app.rewind_done = Some(9);
        app.on_rewound_event(9, true);
        assert_eq!(app.messages.len(), 4);
        assert!(app.rewind_done.is_none());
        // A foreign rewind is applied.
        app.on_rewound_event(9, true);
        assert_eq!(app.messages.len(), 2);
        assert_eq!(app.composer, "second");
        assert!(app.status_banner.starts_with("↺ Rewound to turn 9"));
    }

    #[test]
    fn rewind_command_without_checkpoints_shows_notice_only() {
        let mut app = rewind_app(AgentType::Claude);
        app.checkpoints.clear();
        app.remap_checkpoints();
        app.execute_tillr_command(TillrCommand::Rewind);
        assert!(app.modal.is_none());
        assert_eq!(app.status_banner, "No checkpoints for this session");
        assert!(app.msg_checkpoint.is_empty());
    }

    #[test]
    fn rewind_command_refused_while_running() {
        let mut app = rewind_app(AgentType::Claude);
        app.active_session.as_mut().unwrap().status = SessionStatus::Running;
        app.open_rewind_popup();
        assert!(app.modal.is_none());
        assert_eq!(app.status_banner, REWIND_BUSY_MSG);
    }

    #[tokio::test]
    async fn rewind_popup_flow_list_confirm_cancel() {
        let mut app = rewind_app(AgentType::Claude);
        app.open_rewind_popup();
        let Some(Modal::Popup(st)) = &app.modal else {
            panic!("expected popup");
        };
        assert_eq!(st.kind, PopupKind::Rewind);
        let labels: Vec<_> = st.popup.items().iter().map(|i| i.label.clone()).collect();
        assert!(labels[0].starts_with("#9 ") && labels[1].starts_with("#5 "));
        assert!(labels[1].contains("first") && labels[1].contains("1 file"));
        assert!(labels[0].ends_with('—'));

        // Down + Enter picks #5 and opens the confirmation.
        app.handle_key(key(KeyCode::Down));
        app.handle_key(key(KeyCode::Enter));
        let Some(Modal::Rewind(m)) = &app.modal else {
            panic!("expected confirm");
        };
        assert_eq!((m.seq, m.conversation_rewound), (5, true));
        assert_eq!(m.files, vec!["a.rs".to_string()]);

        // Esc cancels without touching anything.
        app.handle_key(key(KeyCode::Esc));
        assert!(app.modal.is_none() && app.rewind_pending.is_none());
        assert_eq!(app.messages.len(), 4);

        // y confirms and marks the rewind pending.
        app.modal = Some(Modal::Rewind(RewindModal {
            seq: 5,
            files: vec![],
            conversation_rewound: false,
        }));
        app.handle_key(key(KeyCode::Char('y')));
        assert!(app.modal.is_none());
        assert_eq!(app.rewind_pending, Some(5));
        // A second rewind is refused while one is pending.
        app.open_rewind_popup();
        assert!(app.modal.is_none());
    }
    #[tokio::test]
    async fn echo_before_http_response_does_not_leave_stale_swallow() {
        let mut app = rewind_app(AgentType::Claude);
        app.rewind_pending = Some(9);
        app.on_rewound_event(9, true); // WS first
        assert_eq!(app.messages.len(), 4);
        app.handle_action(AppAction::RewindDone {
            session_id: "s1".into(),
            seq: 9,
            result: Ok(RewindResponse {
                restored_files: vec![],
                conversation_rewound: true,
                prompt: "second".into(),
            }),
        });
        assert_eq!(app.messages.len(), 2);
        assert!(app.rewind_done.is_none() && !app.rewind_echo_seen);
        // A later foreign rewind of the same seq is applied, not swallowed.
        app.messages.push(umsg("u2", "second", T0));
        app.msg_seq.insert("u2".into(), 9);
        app.checkpoints = vec![cp(9, Some("second"), T0, &[])];
        app.remap_checkpoints();
        app.on_rewound_event(9, true);
        assert_eq!(app.messages.len(), 2);
        assert!(app.status_banner.starts_with("↺ Rewound to turn 9"));
    }

    #[tokio::test]
    async fn http_before_echo_swallows_exactly_one_echo() {
        let mut app = rewind_app(AgentType::Claude);
        app.rewind_pending = Some(9);
        app.handle_action(AppAction::RewindDone {
            session_id: "s1".into(),
            seq: 9,
            result: Ok(RewindResponse {
                restored_files: vec![],
                conversation_rewound: true,
                prompt: "second".into(),
            }),
        });
        assert_eq!(app.rewind_done, Some(9));
        app.on_rewound_event(9, true);
        assert!(app.rewind_done.is_none());
    }

    #[tokio::test]
    async fn rewind_result_clears_queue_and_fills_composer() {
        let mut app = rewind_app(AgentType::Claude);
        app.active_session.as_mut().unwrap().queue = vec![QueuedMessageItem {
            id: "q".into(),
            text: "x".into(),
            images: None,
            created_at: String::new(),
        }];
        app.rewind_pending = Some(77);
        app.handle_action(AppAction::RewindDone {
            session_id: "s1".into(),
            seq: 77,
            result: Ok(RewindResponse {
                restored_files: vec![],
                conversation_rewound: true,
                prompt: "p".into(),
            }),
        });
        assert_eq!(app.composer, "p");
        assert!(app.active_session.as_ref().unwrap().queue.is_empty());
    }

    #[tokio::test]
    async fn unmapped_rewind_clears_chat_for_history_reload() {
        let mut app = rewind_app(AgentType::Claude);
        app.active_session.as_mut().unwrap().conversation_id = Some("c1".into());
        app.rewind_pending = Some(77);
        let before = app.open_req_id;
        app.handle_action(AppAction::RewindDone {
            session_id: "s1".into(),
            seq: 77,
            result: Ok(RewindResponse {
                restored_files: vec![],
                conversation_rewound: true,
                prompt: "p".into(),
            }),
        });
        assert_eq!(app.open_req_id, before.wrapping_add(1));
        assert!(app.messages.is_empty());
    }

    fn alt_key(code: KeyCode, m: KeyModifiers) -> KeyEvent {
        KeyEvent::new(code, m)
    }

    #[test]
    fn shift_and_alt_enter_insert_newline_even_when_busy() {
        let mut app = rewind_app(AgentType::Claude);
        app.active_session.as_mut().unwrap().status = SessionStatus::Running;
        assert!(app.can_queue());
        app.composer_mode = ComposerMode::Insert;
        app.composer.clear();
        app.composer_cursor = 0;
        app.handle_key(key(KeyCode::Char('a')));
        app.handle_key(alt_key(KeyCode::Enter, KeyModifiers::SHIFT));
        app.handle_key(alt_key(KeyCode::Enter, KeyModifiers::ALT));
        app.handle_key(key(KeyCode::Char('b')));
        assert_eq!(app.composer, "a\n\nb");
    }

    #[test]
    fn composer_up_down_move_between_lines_keeping_column() {
        let mut app = mk_app();
        app.composer_mode = ComposerMode::Insert;
        app.composer = "abcd\nef\ngh".into();
        app.composer_cursor = 9; // col 1 of "gh"
        app.handle_key(key(KeyCode::Up));
        assert_eq!(app.composer_cursor, 6); // col 1 of "ef"
        app.handle_key(key(KeyCode::Up));
        assert_eq!(app.composer_cursor, 1);
        app.handle_key(key(KeyCode::Up)); // first line: stays
        assert_eq!(app.composer_cursor, 1);
        app.composer_cursor = 4; // end of "abcd"
        app.handle_key(key(KeyCode::Down));
        assert_eq!(app.composer_cursor, 7); // clamped to end of "ef"
        app.handle_key(key(KeyCode::Down));
        app.handle_key(key(KeyCode::Down)); // last line: stays
        assert_eq!(app.composer_cursor, 10);
    }

    #[test]
    fn composer_paste_normalizes_line_endings() {
        let mut app = mk_app();
        app.handle_paste("a\r\nb\rc".into());
        assert_eq!(app.composer, "a\nb\nc");
    }

    fn composer_app(text: &str, mode: ComposerMode) -> App {
        let mut app = mk_app();
        app.vim_mode = mode == ComposerMode::Normal;
        app.composer_mode = mode;
        app.composer = text.to_string();
        app.composer_cursor = 0;
        app
    }

    fn keym(code: KeyCode, m: KeyModifiers) -> KeyEvent {
        KeyEvent::new(code, m)
    }

    fn normal_at(text: &str, cursor: usize) -> App {
        let mut app = composer_app(text, ComposerMode::Normal);
        app.composer_cursor = cursor;
        app
    }

    #[test]
    fn normal_jk_move_lines_keep_column_and_stay_in_composer() {
        let mut app = normal_at("abcd\nef\ngh", 3);
        type_text(&mut app, "j");
        assert_eq!(app.composer_cursor, 6);
        type_text(&mut app, "jj");
        assert_eq!(app.composer_cursor, 9);
        type_text(&mut app, "k");
        assert_eq!(app.composer_cursor, 6);
        type_text(&mut app, "kk");
        assert_eq!(app.composer_cursor, 1);
        app.handle_key(key(KeyCode::Down));
        assert_eq!(app.composer_cursor, 6);
        app.handle_key(key(KeyCode::Up));
        assert_eq!(app.composer_cursor, 1);
    }

    #[test]
    fn normal_gg_and_big_g() {
        let mut app = normal_at("abc\ndef\nghi", 5);
        type_text(&mut app, "G");
        assert_eq!(app.composer_cursor, 8);
        type_text(&mut app, "gg");
        assert_eq!(app.composer_cursor, 0);
        app.composer_cursor = 5;
        type_text(&mut app, "gx");
        assert_eq!(app.composer_cursor, 5);
        assert_eq!(app.pending_key, None);
    }

    #[test]
    fn normal_h_l_and_line_anchors_are_line_bounded() {
        let mut app = normal_at("ab\n  cd", 1);
        type_text(&mut app, "l");
        assert_eq!(app.composer_cursor, 1);
        app.composer_cursor = 3;
        type_text(&mut app, "h");
        assert_eq!(app.composer_cursor, 3);
        app.composer_cursor = 6;
        type_text(&mut app, "0");
        assert_eq!(app.composer_cursor, 3);
        type_text(&mut app, "$");
        assert_eq!(app.composer_cursor, 6);
        type_text(&mut app, "^");
        assert_eq!(app.composer_cursor, 5);
        app.composer_cursor = 0;
        type_text(&mut app, "$");
        assert_eq!(app.composer_cursor, 1);
        app.handle_key(key(KeyCode::Home));
        assert_eq!(app.composer_cursor, 0);
    }

    #[test]
    fn normal_yy_p_and_big_p() {
        let mut app = composer_app("one\ntwo", ComposerMode::Normal);
        type_text(&mut app, "yyp");
        assert_eq!(app.composer, "one\none\ntwo");
        assert_eq!(app.composer_cursor, 4);
        type_text(&mut app, "P");
        assert_eq!(app.composer, "one\none\none\ntwo");
    }

    #[test]
    fn normal_dd_fills_register_and_deletes_line() {
        let mut app = composer_app("one\ntwo\nthree", ComposerMode::Normal);
        app.composer_cursor = 5;
        type_text(&mut app, "dd");
        assert_eq!(app.composer, "one\nthree");
        type_text(&mut app, "p");
        assert_eq!(app.composer, "one\nthree\ntwo");
        let mut app = composer_app("only", ComposerMode::Normal);
        type_text(&mut app, "dd");
        assert_eq!(app.composer, "");
        type_text(&mut app, "p");
        assert_eq!(app.composer, "only");
    }

    #[test]
    fn normal_open_lines() {
        let mut app = composer_app("a\nb", ComposerMode::Normal);
        type_text(&mut app, "O");
        assert_eq!(app.composer, "\na\nb");
        assert_eq!(app.composer_mode, ComposerMode::Insert);
        let mut app = composer_app("a\nb", ComposerMode::Normal);
        type_text(&mut app, "o");
        assert_eq!(app.composer, "a\n\nb");
        assert_eq!(app.composer_cursor, 2);
        assert_eq!(app.composer_mode, ComposerMode::Insert);
    }

    #[test]
    fn normal_core_motions_and_edits() {
        let mut app = composer_app("foo bar baz", ComposerMode::Normal);
        type_text(&mut app, "w");
        assert_eq!(app.composer_cursor, 4);
        type_text(&mut app, "e");
        assert_eq!(app.composer_cursor, 6);
        type_text(&mut app, "b");
        assert_eq!(app.composer_cursor, 4);
        type_text(&mut app, "$");
        assert_eq!(app.composer_cursor, 10);
        type_text(&mut app, "0x");
        assert_eq!(app.composer, "oo bar baz");
        type_text(&mut app, "D");
        assert_eq!(app.composer, "");
    }

    #[test]
    fn insert_word_jump_and_select() {
        let mut app = composer_app("foo bar baz", ComposerMode::Insert);
        app.handle_key(keym(KeyCode::Right, KeyModifiers::CONTROL));
        assert_eq!(app.composer_cursor, 3);
        app.handle_key(keym(KeyCode::Right, KeyModifiers::CONTROL));
        assert_eq!(app.composer_cursor, 7);
        app.handle_key(keym(KeyCode::Left, KeyModifiers::CONTROL));
        assert_eq!(app.composer_cursor, 4);
        app.handle_key(keym(
            KeyCode::Right,
            KeyModifiers::CONTROL | KeyModifiers::SHIFT,
        ));
        assert_eq!(app.composer_selection(), Some((4, 7)));
        app.handle_key(keym(KeyCode::Left, KeyModifiers::NONE));
        assert_eq!(app.composer_selection(), None);
        assert_eq!(app.composer_cursor, 4);
    }

    #[test]
    fn insert_selection_replace_and_delete() {
        let mut app = composer_app("hello world", ComposerMode::Insert);
        for _ in 0..5 {
            app.handle_key(keym(KeyCode::Right, KeyModifiers::SHIFT));
        }
        assert_eq!(app.composer_selection(), Some((0, 5)));
        app.handle_key(key(KeyCode::Char('X')));
        assert_eq!(app.composer, "X world");
        assert_eq!(app.composer_cursor, 1);
        app.handle_key(keym(KeyCode::End, KeyModifiers::SHIFT));
        app.handle_key(key(KeyCode::Backspace));
        assert_eq!(app.composer, "X");
        assert_eq!(app.composer_selection(), None);
    }

    #[test]
    fn insert_home_end_and_word_delete() {
        let mut app = composer_app("ab cd\nef gh", ComposerMode::Insert);
        app.composer_cursor = 8;
        app.handle_key(key(KeyCode::Home));
        assert_eq!(app.composer_cursor, 6);
        app.handle_key(key(KeyCode::End));
        assert_eq!(app.composer_cursor, 11);
        app.handle_key(keym(KeyCode::Backspace, KeyModifiers::CONTROL));
        assert_eq!(app.composer, "ab cd\nef ");
        app.composer_cursor = 0;
        app.handle_key(keym(KeyCode::Delete, KeyModifiers::CONTROL));
        assert_eq!(app.composer, " cd\nef ");
        app.composer_cursor = 3;
        app.handle_key(keym(KeyCode::Backspace, KeyModifiers::ALT));
        assert_eq!(app.composer, " \nef ");

        // Alt+Delete deletes the word to the right of the cursor.
        let mut app = composer_app("foo bar baz", ComposerMode::Insert);
        app.composer_cursor = 0;
        app.handle_key(keym(KeyCode::Delete, KeyModifiers::ALT));
        assert_eq!(app.composer, " bar baz");
        assert_eq!(app.composer_cursor, 0);

        // Ctrl+H deletes the word before the cursor (Ctrl+Backspace under modifyOtherKeys=1).
        let mut app = composer_app("one two three", ComposerMode::Insert);
        app.composer_cursor = app.composer.chars().count();
        app.handle_key(ctrl('h'));
        assert_eq!(app.composer, "one two ");
        assert_eq!(app.composer_cursor, 8);

        // Ctrl+H deletes the active selection instead of the word before the cursor.
        let mut app = composer_app("alpha beta", ComposerMode::Insert);
        app.composer_cursor = 0;
        for _ in 0..5 {
            app.handle_key(keym(KeyCode::Right, KeyModifiers::SHIFT));
        }
        app.handle_key(ctrl('h'));
        assert_eq!(app.composer, " beta");
        assert_eq!(app.composer_cursor, 0);
        assert_eq!(app.composer_selection(), None);

        // Out-of-bounds cursor is clamped safely on Ctrl+Delete / Alt+Delete.
        let mut app = composer_app("hi", ComposerMode::Insert);
        app.composer_cursor = 99;
        app.handle_key(keym(KeyCode::Delete, KeyModifiers::CONTROL));
        assert_eq!(app.composer, "hi");
        assert_eq!(app.composer_cursor, 2);
        app.composer_cursor = 99;
        app.handle_key(keym(KeyCode::Delete, KeyModifiers::ALT));
        assert_eq!(app.composer, "hi");
        assert_eq!(app.composer_cursor, 2);

        // Multi-byte UTF-8 cursor clamping safety.
        let mut app = composer_app("café latte", ComposerMode::Insert);
        app.composer_cursor = 99;
        app.handle_key(keym(KeyCode::Delete, KeyModifiers::CONTROL));
        assert_eq!(app.composer, "café latte");
        assert_eq!(app.composer_cursor, 10);
    }

    fn alt(c: char) -> KeyEvent {
        keym(KeyCode::Char(c), KeyModifiers::ALT)
    }

    fn vim_app(text: &str, mode: ComposerMode) -> App {
        let mut app = composer_app(text, mode);
        app.vim_mode = true;
        app
    }

    fn mouse(app: &mut App, kind: MouseEventKind, column: u16, row: u16) {
        app.handle_mouse(MouseEvent {
            kind,
            column,
            row,
            modifiers: KeyModifiers::NONE,
        });
    }

    fn render(app: &mut App) -> ratatui::Terminal<ratatui::backend::TestBackend> {
        let mut term = ratatui::Terminal::new(ratatui::backend::TestBackend::new(30, 24)).unwrap();
        term.draw(|f| crate::ui::draw(f, app)).unwrap();
        term
    }

    thread_local! {
        static COPIED: std::cell::RefCell<String> = const { std::cell::RefCell::new(String::new()) };
    }

    fn fake_clipboard(text: &str) -> anyhow::Result<()> {
        COPIED.with(|c| *c.borrow_mut() = text.to_string());
        Ok(())
    }

    fn chat_app(text: &str) -> App {
        let mut app = mk_app();
        app.clipboard_writer = fake_clipboard;
        app.messages.push(ChatMessage {
            id: "u1".into(),
            role: MessageRole::User,
            text: text.into(),
            tool_calls: None,
            parts: None,
            images: None,
            thinking: None,
            usage: None,
            question_options: None,
            created_at: String::new(),
            context_tokens: None,
            context_window: None,
            source: None,
        });
        app
    }

    /// Screen cell of the first occurrence of `needle` in the last drawn frame.
    fn find(term: &ratatui::Terminal<ratatui::backend::TestBackend>, needle: &str) -> (u16, u16) {
        let buf = term.backend().buffer();
        for y in 0..buf.area.height {
            let row: Vec<&str> = (0..buf.area.width).map(|x| buf[(x, y)].symbol()).collect();
            for x in 0..row.len() {
                if row[x..].concat().starts_with(needle) {
                    return (x as u16, y);
                }
            }
        }
        panic!("{needle:?} not on screen");
    }

    #[test]
    fn mouse_capture_ignores_composer_mode() {
        let mut app = vim_app("", ComposerMode::Insert);
        for mode in [ComposerMode::Insert, ComposerMode::Normal] {
            app.composer_mode = mode;
            assert!(app.wants_mouse_capture());
            app.handle_key(keym(KeyCode::Char('M'), KeyModifiers::ALT));
            assert!(!app.wants_mouse_capture());
            app.handle_key(keym(KeyCode::Char('M'), KeyModifiers::ALT));
            assert!(app.wants_mouse_capture());
        }
    }

    #[test]
    fn esc_in_vim_mode_goes_insert_then_stays_normal() {
        let mut app = vim_app("abc", ComposerMode::Insert);
        app.composer_cursor = 3;
        app.handle_key(key(KeyCode::Esc));
        assert_eq!(app.composer_mode, ComposerMode::Normal);
        assert_eq!(app.composer_cursor, 2);
        app.handle_key(key(KeyCode::Char('d')));
        app.handle_key(key(KeyCode::Esc));
        app.handle_key(key(KeyCode::Char('q')));
        assert!(!app.should_quit);
        app.handle_key(key(KeyCode::Esc));
        assert_eq!(app.composer_mode, ComposerMode::Normal);
        app.handle_key(key(KeyCode::Char('i')));
        assert_eq!(app.composer_mode, ComposerMode::Insert);
        assert_eq!(app.composer, "abc");
    }

    #[test]
    fn esc_without_vim_keeps_typing() {
        let mut app = composer_app("abc", ComposerMode::Insert);
        app.composer_cursor = 3;
        app.handle_key(key(KeyCode::Esc));
        app.handle_key(key(KeyCode::Esc));
        assert_eq!(app.composer_mode, ComposerMode::Insert);
        app.handle_key(key(KeyCode::Char('q')));
        assert_eq!(app.composer, "abcq");
        assert!(!app.should_quit);
    }

    #[test]
    fn turning_vim_off_leaves_normal_mode() {
        let mut app = vim_app("abc", ComposerMode::Normal);
        app.pending_key = Some('d');
        app.run_settings_action("app:vim");
        assert!(!app.vim_mode);
        assert_eq!(app.composer_mode, ComposerMode::Insert);
        assert_eq!(app.pending_key, None);
    }

    #[test]
    fn vim_setting_is_persisted() {
        let dir = std::env::temp_dir().join(format!("lazytillr-vim-{}", std::process::id()));
        let path = dir.join("state.json");
        let mut app = mk_app();
        app.set_state_path(Some(path.clone()));
        assert!(!app.vim_mode);
        app.run_settings_action("app:vim");
        let mut reloaded = mk_app();
        reloaded.set_state_path(Some(path.clone()));
        assert!(reloaded.vim_mode);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn alt_home_and_end_scroll_the_chat() {
        let mut app = mk_app();
        app.chat_scroll = 9;
        app.handle_key(keym(KeyCode::Home, KeyModifiers::ALT));
        assert_eq!((app.chat_scroll, app.auto_scroll), (0, false));
        app.handle_key(keym(KeyCode::End, KeyModifiers::ALT));
        assert!(app.auto_scroll);
    }

    #[test]
    fn drag_copies_wrapped_and_wide_chat_text() {
        let body = "alpha beta gamma delta epsilon zeta 漢字 end";
        let mut app = chat_app(body);
        let term = render(&mut app);
        let (x, y) = find(&term, "alpha");
        let (ex, ey) = find(&term, "end");
        assert!(ey > y, "the message must wrap");
        mouse(&mut app, MouseEventKind::Down(MouseButton::Left), x, y);
        mouse(
            &mut app,
            MouseEventKind::Drag(MouseButton::Left),
            ex + 2,
            ey,
        );
        let term = render(&mut app);
        assert!(
            term.backend().buffer()[(x, y)]
                .modifier
                .contains(ratatui::style::Modifier::REVERSED)
        );
        mouse(&mut app, MouseEventKind::Up(MouseButton::Left), ex + 2, ey);
        assert_eq!(COPIED.with(|c| c.borrow().clone()), body);
        assert!(app.status_banner.starts_with("Copied selection"));

        // A plain click clears the selection and copies nothing.
        mouse(&mut app, MouseEventKind::Down(MouseButton::Left), x, y);
        mouse(&mut app, MouseEventKind::Up(MouseButton::Left), x, y);
        assert!(app.selection.is_none());
    }

    fn ctrl_click(app: &mut App, column: u16, row: u16) {
        app.handle_mouse(MouseEvent {
            kind: MouseEventKind::Down(MouseButton::Left),
            column,
            row,
            modifiers: KeyModifiers::CONTROL,
        });
    }

    thread_local! {
        static OPENED: std::cell::RefCell<Vec<String>> = const { std::cell::RefCell::new(Vec::new()) };
    }

    fn fake_opener(url: &str) -> anyhow::Result<()> {
        OPENED.with(|o| o.borrow_mut().push(url.to_string()));
        Ok(())
    }

    #[test]
    fn ctrl_click_opens_the_scrolled_link_and_keeps_the_selection() {
        let mut body: Vec<String> = (0..60).map(|i| format!("line{i:02}")).collect();
        body.push("go https://a.com/x.".into());
        let mut app = chat_app(&body.join("\n"));
        app.link_opener = fake_opener;
        app.over_ssh = false;
        let term = render(&mut app);
        assert!(app.chat_scroll > 0);
        let (x, y) = find(&term, "line50");
        mouse(&mut app, MouseEventKind::Down(MouseButton::Left), x, y);
        mouse(&mut app, MouseEventKind::Drag(MouseButton::Left), x + 3, y);
        mouse(&mut app, MouseEventKind::Up(MouseButton::Left), x + 3, y);
        let selected = app.selection.as_ref().unwrap().text.clone();
        COPIED.with(|c| c.borrow_mut().clear());

        let (lx, ly) = find(&term, "https");
        assert!(
            term.backend().buffer()[(lx, ly)]
                .modifier
                .contains(ratatui::style::Modifier::UNDERLINED)
        );
        ctrl_click(&mut app, lx + 2, ly);
        mouse(&mut app, MouseEventKind::Up(MouseButton::Left), lx + 2, ly);
        ctrl_click(&mut app, x, y);
        assert_eq!(OPENED.with(|o| o.borrow().clone()), ["https://a.com/x"]);
        assert_eq!(app.selection.as_ref().unwrap().text, selected);
        assert!(COPIED.with(|c| c.borrow().is_empty()));

        app.over_ssh = true;
        ctrl_click(&mut app, lx, ly);
        assert_eq!(COPIED.with(|c| c.borrow().clone()), "https://a.com/x");
        assert!(app.status_banner.starts_with("https://a.com/x"));
        assert_eq!(OPENED.with(|o| o.borrow().len()), 1);
    }

    #[test]
    fn ctrl_click_on_a_blocked_scheme_only_reports_it() {
        let mut app = chat_app("x");
        app.link_opener = fake_opener;
        app.open_link("javascript:alert(1)");
        assert_eq!(
            app.status_banner,
            "Unsupported link blocked: javascript:alert(1)"
        );
        assert!(OPENED.with(|o| o.borrow().is_empty()));
    }

    #[test]
    fn selection_follows_scrolled_content_and_drops_when_it_changes() {
        let body: Vec<String> = (0..60).map(|i| format!("line{i:02}")).collect();
        let mut app = chat_app(&body.join("\n"));
        let term = render(&mut app);
        let (x, y) = find(&term, "line50");
        mouse(&mut app, MouseEventKind::Down(MouseButton::Left), x, y);
        mouse(
            &mut app,
            MouseEventKind::Drag(MouseButton::Left),
            x + 5,
            y + 1,
        );
        mouse(&mut app, MouseEventKind::ScrollUp, x, y);
        render(&mut app);
        assert_eq!(app.selection.as_ref().unwrap().text, "line50\nline51");
        mouse(
            &mut app,
            MouseEventKind::Up(MouseButton::Left),
            x + 5,
            y + 1,
        );
        assert_eq!(COPIED.with(|c| c.borrow().clone()), "line50\nline51");

        app.messages[0].text = "replaced".into();
        render(&mut app);
        assert!(app.selection.is_none());
    }

    #[test]
    fn composer_click_places_cursor_and_drag_selects() {
        let mut app = vim_app("hello\nworld", ComposerMode::Normal);
        app.clipboard_writer = fake_clipboard;
        let term = render(&mut app);
        let (x, y) = find(&term, "world");
        mouse(&mut app, MouseEventKind::Down(MouseButton::Left), x + 2, y);
        assert_eq!(app.composer_mode, ComposerMode::Insert);
        assert_eq!(app.composer_cursor, 8);
        mouse(&mut app, MouseEventKind::Drag(MouseButton::Left), x + 3, y);
        mouse(&mut app, MouseEventKind::Up(MouseButton::Left), x + 3, y);
        assert_eq!(app.composer_selection(), Some((8, 10)));
        assert_eq!(COPIED.with(|c| c.borrow().clone()), "rl");
        // Past the end of a line the cursor lands on its end.
        mouse(
            &mut app,
            MouseEventKind::Down(MouseButton::Left),
            x + 20,
            y - 1,
        );
        assert_eq!(app.composer_cursor, 5);
    }

    #[test]
    fn click_on_slash_overlay_does_not_reach_the_chat() {
        let mut app = chat_app("hello");
        app.composer = "/".into();
        app.composer_cursor = 1;
        render(&mut app);
        let area = app.slash_area;
        assert!(area.height > 0);
        mouse(
            &mut app,
            MouseEventKind::Down(MouseButton::Left),
            area.x + 2,
            area.y + 1,
        );
        assert!(app.selection.is_none());
    }

    #[test]
    fn help_scroll_keys_saturate() {
        let mut app = mk_app();
        app.modal = Some(Modal::Help);
        app.modal_scroll = usize::MAX;
        app.handle_key(key(KeyCode::Down));
        app.handle_key(key(KeyCode::PageDown));
        assert_eq!(app.modal_scroll, usize::MAX);
    }

    #[tokio::test]
    async fn wheel_scrolls_the_area_under_the_pointer() {
        let body: Vec<String> = (0..60).map(|i| format!("line{i}")).collect();
        let mut app = chat_app(&body.join("\n"));
        app.composer_history = vec!["old".into()];
        app.composer = "short".into();
        render(&mut app);
        let (chat, composer) = (app.layout.chat, app.layout.composer);
        let bottom = app.chat_scroll;
        mouse(&mut app, MouseEventKind::ScrollUp, 5, chat.y + 1);
        assert_eq!(app.chat_scroll, bottom - 3);
        // A composer that fits ignores the wheel.
        mouse(&mut app, MouseEventKind::ScrollUp, 5, composer.y + 1);
        assert_eq!(
            (app.chat_scroll, app.composer.as_str()),
            (bottom - 3, "short")
        );
        assert!(app.composer_pin.is_none());

        app.composer = body.join("\n");
        app.composer_cursor = app.composer.chars().count();
        render(&mut app);
        let before = app.composer_scroll;
        let y = app.layout.composer.y + 1;
        mouse(&mut app, MouseEventKind::ScrollUp, 5, y);
        render(&mut app);
        assert_eq!(app.composer_scroll, before - 1);

        app.modal = Some(Modal::Help);
        render(&mut app);
        let (x, y) = (
            app.layout.modal.unwrap().x + 1,
            app.layout.modal.unwrap().y + 1,
        );
        mouse(&mut app, MouseEventKind::ScrollDown, x, y);
        assert_eq!(app.modal_scroll, 1);

        app.modal = None;
        app.open_settings_popup();
        render(&mut app);
        let y = app.layout.modal.unwrap().y + 1;
        mouse(&mut app, MouseEventKind::ScrollDown, x, y);
        assert!(matches!(&app.modal, Some(Modal::Popup(st)) if st.popup.selected == 1));
    }

    #[test]
    fn stale_selection_never_deletes_unselected_text() {
        let mut app = composer_app("hello world", ComposerMode::Insert);
        for _ in 0..5 {
            app.handle_key(keym(KeyCode::Right, KeyModifiers::SHIFT));
        }
        app.handle_paste("YY".into());
        assert_eq!(app.composer, "YY world");
        app.handle_key(key(KeyCode::Char('z')));
        assert_eq!(app.composer, "YYz world");
        let mut app = composer_app("abc def", ComposerMode::Insert);
        for _ in 0..3 {
            app.handle_key(keym(KeyCode::Right, KeyModifiers::SHIFT));
        }
        app.handle_key(ctrl('j'));
        assert_eq!(app.composer, "\n def");
        app.handle_key(key(KeyCode::Char('q')));
        assert_eq!(app.composer, "\nq def");
        let mut app = composer_app("abc def", ComposerMode::Insert);
        app.composer_cursor = 3;
        for _ in 0..2 {
            app.handle_key(keym(KeyCode::Right, KeyModifiers::SHIFT));
        }
        app.handle_key(ctrl('w'));
        assert_eq!(app.composer, "abcef");
        app.handle_key(key(KeyCode::Char('x')));
        assert_eq!(app.composer, "abcxef");
    }

    #[test]
    fn dd_last_line_and_put_cursor_placement() {
        let mut app = composer_app("one\ntwo", ComposerMode::Normal);
        app.composer_cursor = 4;
        type_text(&mut app, "dd");
        assert_eq!(app.composer, "one");
        assert_eq!(app.composer_cursor, 0);
        let mut app = composer_app("a\n  b", ComposerMode::Normal);
        app.composer_cursor = 2;
        type_text(&mut app, "yy");
        type_text(&mut app, "P");
        assert_eq!(app.composer, "a\n  b\n  b");
        assert_eq!(app.composer_cursor, 4);
    }

    fn pq(opts: &[&str]) -> PendingQuestion {
        PendingQuestion {
            session_id: "s1".into(),
            request_id: "r1".into(),
            question: "Pick?".into(),
            options: opts.iter().map(|s| s.to_string()).collect(),
            multi_select: false,
            question_index: None,
            question_total: None,
            draft: None,
        }
    }

    fn app_with_question(opts: &[&str]) -> App {
        let mut app = mk_app();
        let mut s = app_session_for_question();
        s.session_id = "s1".into();
        app.active_session = Some(s);
        app.on_user_question(
            "s1",
            "r1".into(),
            "Pick?".into(),
            opts.iter().map(|s| s.to_string()).collect(),
            false,
            None,
            None,
        );
        arm_question(&mut app);
        app
    }

    fn arm_question(app: &mut App) {
        app.question_shown_at = Some(
            std::time::Instant::now() - std::time::Duration::from_millis(QUESTION_ARM_MS + 100),
        );
    }

    #[tokio::test]
    async fn question_ignores_answer_keys_until_armed() {
        for key_code in [KeyCode::Char('2'), KeyCode::Enter] {
            let mut app = app_with_question(&["a", "b"]);
            app.question_shown_at = Some(std::time::Instant::now());
            app.handle_key(key(key_code));
            assert!(
                app.current_question().is_some(),
                "{key_code:?} answered early"
            );
            assert!(matches!(app.modal, Some(Modal::Question(_))));
            // Navigation still works while unarmed.
            app.handle_key(key(KeyCode::Char('j')));
            match &app.modal {
                Some(Modal::Question(m)) => assert_eq!(m.selected, 1),
                _ => panic!("expected question modal"),
            }
            arm_question(&mut app);
            app.handle_key(key(key_code));
            assert!(
                app.current_question().is_none(),
                "{key_code:?} ignored once armed"
            );
        }
    }

    #[test]
    fn question_space_ignored_until_armed_for_multi_select() {
        let mut app = mk_app();
        app.start_default_draft();
        app.active_session.as_mut().unwrap().session_id = "s1".into();
        app.on_user_question(
            "s1",
            "r1".into(),
            "?".into(),
            vec!["a".into()],
            true,
            None,
            None,
        );
        app.handle_key(key(KeyCode::Char(' ')));
        app.handle_key(key(KeyCode::Char('1')));
        match &app.modal {
            Some(Modal::Question(m)) => assert!(m.checked.is_empty()),
            _ => panic!("expected question modal"),
        }
        arm_question(&mut app);
        app.handle_key(key(KeyCode::Char(' ')));
        match &app.modal {
            Some(Modal::Question(m)) => assert_eq!(m.checked.len(), 1),
            _ => panic!("expected question modal"),
        }
    }

    fn app_session_for_question() -> ActiveSession {
        let mut app = mk_app();
        app.start_default_draft();
        app.active_session.take().unwrap()
    }

    #[test]
    fn question_opens_overlay_and_resolved_dismisses_it() {
        let mut app = app_with_question(&["a", "b"]);
        assert!(matches!(app.modal, Some(Modal::Question(_))));
        assert_eq!(app.current_question(), Some(&pq(&["a", "b"])));
        app.on_question_resolved("other");
        assert!(app.current_question().is_some());
        app.on_question_resolved("r1");
        assert!(app.current_question().is_none());
        assert!(app.modal.is_none());
    }

    #[test]
    fn question_esc_hides_and_alt_q_reopens() {
        let mut app = app_with_question(&["a"]);
        app.handle_key(key(KeyCode::Esc));
        assert!(app.modal.is_none());
        assert!(app.current_question().is_some());
        app.handle_key(keym(KeyCode::Char('Q'), KeyModifiers::ALT));
        assert!(matches!(app.modal, Some(Modal::Question(_))));
    }

    #[tokio::test]
    async fn question_number_and_enter_send_answer() {
        let mut app = app_with_question(&["a", "b"]);
        app.handle_key(key(KeyCode::Char('2')));
        assert!(app.current_question().is_none());
        assert!(app.modal.is_none());

        let mut app = app_with_question(&["a", "b"]);
        app.handle_key(key(KeyCode::Char('j')));
        match &app.modal {
            Some(Modal::Question(m)) => assert_eq!(m.selected, 1),
            _ => panic!("overlay closed"),
        }
        app.handle_key(key(KeyCode::Enter));
        assert!(app.current_question().is_none());
    }

    #[tokio::test]
    async fn question_free_text_via_tab_and_free_row() {
        let mut app = app_with_question(&["a"]);
        app.handle_key(key(KeyCode::Tab));
        app.handle_key(key(KeyCode::Char('h')));
        app.handle_key(key(KeyCode::Char('i')));
        match &app.modal {
            Some(Modal::Question(m)) => assert_eq!(m.typing.as_deref(), Some("hi")),
            _ => panic!(),
        }
        app.handle_key(key(KeyCode::Enter));
        assert!(app.current_question().is_none());

        let mut app = app_with_question(&[]);
        app.handle_key(key(KeyCode::Enter));
        assert!(matches!(&app.modal, Some(Modal::Question(m)) if m.typing.is_some()));
        app.handle_key(key(KeyCode::Esc));
        assert!(matches!(&app.modal, Some(Modal::Question(m)) if m.typing.is_none()));
    }

    #[tokio::test]
    async fn question_opens_overlay_while_composer_inserting() {
        let mut app = mk_app();
        app.start_default_draft();
        app.active_session.as_mut().unwrap().session_id = "s1".into();
        app.composer_mode = ComposerMode::Insert;
        app.on_user_question(
            "s1",
            "r1".into(),
            "?".into(),
            vec!["a".into(), "b".into()],
            false,
            None,
            None,
        );
        assert!(matches!(app.modal, Some(Modal::Question(_))));
        arm_question(&mut app);
        app.handle_key(key(KeyCode::Char('2')));
        assert!(app.current_question().is_none());
        assert!(app.modal.is_none());
    }

    #[test]
    fn question_keeps_other_modal_and_shows_banner() {
        let mut app = mk_app();
        app.start_default_draft();
        app.active_session.as_mut().unwrap().session_id = "s1".into();
        app.modal = Some(Modal::Help);
        app.on_user_question(
            "s1",
            "r1".into(),
            "?".into(),
            vec!["a".into()],
            false,
            None,
            None,
        );
        assert!(matches!(app.modal, Some(Modal::Help)));
        assert!(app.current_question().is_some());
        assert!(app.status_banner.contains("Q"));
    }

    #[test]
    fn question_cleared_on_session_switch_and_rewind() {
        let mut app = app_with_question(&["a"]);
        app.active_session.as_mut().unwrap().session_id = "other".into();
        app.handle_key(key(KeyCode::Char('x')));
        assert!(app.current_question().is_none());
        assert!(app.modal.is_none());

        let mut app = app_with_question(&["a"]);
        app.clear_question();
        assert!(app.current_question().is_none() && app.modal.is_none());
    }

    #[test]
    fn question_queue_fifo_dedup_and_out_of_order_resolve() {
        let mut app = mk_app();
        app.start_default_draft();
        app.active_session.as_mut().unwrap().session_id = "s1".into();
        app.on_user_question(
            "s1",
            "r1".into(),
            "Q1".into(),
            vec!["a".into()],
            false,
            Some(1),
            Some(3),
        );
        app.on_user_question(
            "s1",
            "r1".into(),
            "Q1-dup".into(),
            vec!["x".into()],
            false,
            Some(1),
            Some(3),
        );
        app.on_user_question(
            "s1",
            "r2".into(),
            "Q2".into(),
            vec!["b".into()],
            false,
            Some(2),
            Some(3),
        );
        app.on_user_question(
            "s1",
            "r3".into(),
            "Q3".into(),
            vec!["c".into()],
            false,
            Some(3),
            Some(3),
        );
        assert_eq!(app.pending_questions.len(), 3);
        assert_eq!(app.current_question().unwrap().request_id, "r1");
        assert_eq!(app.current_question().unwrap().question, "Q1");

        // Resolve middle question out of order: active front question stays open.
        app.on_question_resolved("r2");
        assert_eq!(app.pending_questions.len(), 2);
        assert_eq!(app.current_question().unwrap().request_id, "r1");
        assert!(matches!(app.modal, Some(Modal::Question(_))));

        // Resolve front question: modal switches to r3.
        app.on_question_resolved("r1");
        assert_eq!(app.pending_questions.len(), 1);
        assert_eq!(app.current_question().unwrap().request_id, "r3");
        assert!(matches!(app.modal, Some(Modal::Question(_))));

        // Resolve last question: queue empty and modal closed.
        app.on_question_resolved("r3");
        assert!(app.pending_questions.is_empty());
        assert!(app.modal.is_none());
    }

    #[tokio::test]
    async fn question_multi_select_toggle_compose_and_space_in_free_text() {
        let mut app = mk_app();
        app.start_default_draft();
        app.active_session.as_mut().unwrap().session_id = "s1".into();
        app.on_user_question(
            "s1",
            "r1".into(),
            "Pick many".into(),
            vec!["Alpha".into(), "Beta".into(), "Gamma".into()],
            true,
            Some(1),
            Some(2),
        );
        arm_question(&mut app);
        // Space toggles option 0 and 2 (reverse toggle order: 2 then 0).
        app.handle_key(key(KeyCode::Char('j')));
        app.handle_key(key(KeyCode::Char('j')));
        app.handle_key(key(KeyCode::Char(' ')));
        app.handle_key(key(KeyCode::Char('k')));
        app.handle_key(key(KeyCode::Char('k')));
        app.handle_key(key(KeyCode::Char(' ')));
        match &app.modal {
            Some(Modal::Question(m)) => {
                let q = app.current_question().unwrap();
                assert_eq!(m.composed_answer(q, None).as_deref(), Some("Alpha, Gamma"));
            }
            _ => panic!("expected question modal"),
        }
        // Typing spaces in free text inserts literal spaces instead of toggling.
        app.handle_key(key(KeyCode::Tab));
        app.handle_key(key(KeyCode::Char('a')));
        app.handle_key(key(KeyCode::Char(' ')));
        app.handle_key(key(KeyCode::Char('b')));
        match &app.modal {
            Some(Modal::Question(m)) => {
                assert_eq!(m.typing.as_deref(), Some("a b"));
                let q = app.current_question().unwrap();
                assert_eq!(
                    m.composed_answer(q, m.typing.as_deref()).as_deref(),
                    Some("Alpha, Gamma, a b")
                );
            }
            _ => panic!("expected question modal"),
        }
        app.handle_key(key(KeyCode::Enter));
        assert!(app.current_question().is_none());
    }

    #[test]
    fn question_draft_survives_esc() {
        let mut app = app_with_question(&["a"]);
        app.handle_key(key(KeyCode::Tab));
        app.handle_key(key(KeyCode::Char('h')));
        app.handle_key(key(KeyCode::Esc));
        app.handle_key(key(KeyCode::Esc));
        app.handle_key(keym(KeyCode::Char('Q'), KeyModifiers::ALT));
        app.handle_key(key(KeyCode::Tab));
        assert!(matches!(&app.modal, Some(Modal::Question(m)) if m.typing.as_deref() == Some("h")));
    }
    fn app_with_quick_replies() -> App {
        let mut app = mk_app();
        app.start_default_draft();
        {
            let s = app.active_session.as_mut().unwrap();
            s.session_id = "s1".into();
            s.draft = false;
            s.status = SessionStatus::Idle;
        }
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
            context_tokens: None,
            context_window: None,
            created_at: Utc::now().to_rfc3339(),
            source: None,
        });
        app
    }

    #[test]
    fn quick_replies_hidden_while_running_and_digit_never_queues() {
        let mut app = app_with_quick_replies();
        assert!(app.latest_question_options().is_some());
        app.active_session.as_mut().unwrap().status = SessionStatus::Running;
        assert!(app.latest_question_options().is_none());
        app.handle_key(key(KeyCode::Char('1')));
        assert!(app.active_session.as_ref().unwrap().queue.is_empty());
        assert_eq!(app.messages.len(), 1);
    }

    #[test]
    fn quick_replies_hidden_while_user_question_pending() {
        let mut app = app_with_quick_replies();
        app.on_user_question(
            "s1",
            "r1".into(),
            "?".into(),
            vec!["a".into()],
            false,
            None,
            None,
        );
        assert!(app.latest_question_options().is_none());
        app.modal = None;
        let before = app.messages.len();
        app.handle_key(alt('1'));
        assert_eq!(app.messages.len(), before);
        assert!(matches!(app.modal, Some(Modal::Question(_))));
    }

    #[tokio::test]
    async fn queueing_a_message_clears_quick_replies() {
        let mut app = app_with_quick_replies();
        app.active_session.as_mut().unwrap().status = SessionStatus::Running;
        app.send_text_message("later".into());
        app.active_session.as_mut().unwrap().status = SessionStatus::Idle;
        app.active_session.as_mut().unwrap().queue.clear();
        assert!(app.messages[0].question_options.is_none());
    }

    fn handoff_event(session_id: &str, seq: u64, event: StreamEventPayload) -> StreamSignal {
        StreamSignal::Event {
            session_id: session_id.to_string(),
            event: ev(seq, event),
        }
    }

    #[tokio::test]
    async fn handoff_suggestion_shows_banner_and_can_be_dismissed() {
        let mut app = app_with_started_chat().await;
        let sid = app.active_session.as_ref().unwrap().session_id.clone();
        app.handle_stream_signal(handoff_event(
            &sid,
            90,
            StreamEventPayload::HandoffSuggested {
                reason: HandoffReason::Context,
                context_pct: Some(72.0),
                note: None,
            },
        ));
        let s = app.handoff_suggestion.clone().expect("suggestion");
        assert_eq!(s.text(), "Context 72% — continue in a fresh chat?");
        assert!(
            HandoffSuggestion {
                reason: HandoffReason::Agent,
                context_pct: None
            }
            .text()
            .contains("agent proposes")
        );
        // Alt+h opens the handoff modal with the current engine and a summary note.
        app.handle_key(KeyEvent::new(KeyCode::Char('h'), KeyModifiers::ALT));
        let m = handoff_modal(&app);
        assert_eq!(m.target, Some(AgentType::Claude));
        assert_eq!(m.mode, HandoffContext::Note);
        app.modal = None;
        app.handle_key(KeyEvent::new(KeyCode::Char('d'), KeyModifiers::ALT));
        assert!(app.handoff_suggestion.is_none());
    }

    #[tokio::test]
    async fn handoff_completed_switches_to_the_new_session() {
        let mut app = app_with_started_chat().await;
        let sid = app.active_session.as_ref().unwrap().session_id.clone();
        let old = app.active_session.as_mut().unwrap();
        old.cwd = "/wt/3f2a".into();
        old.project_cwd = Some("/p/app".into());
        app.handoff_busy = true;
        app.handle_stream_signal(handoff_event(
            &sid,
            91,
            StreamEventPayload::HandoffCompleted {
                new_session_id: "new-1".into(),
                note_path: "/vault/handoff.md".into(),
                agent: AgentType::Codex,
                model: Some("gpt-x".into()),
            },
        ));
        let s = app.active_session.as_ref().unwrap();
        assert_eq!(s.session_id, "new-1");
        assert_eq!(s.cwd, "/p/app");
        assert!(!s.is_worktree());
        assert!(!s.draft);
        // Claude -> Codex handoff opens a Codex session with the daemon's model.
        assert_eq!(s.agent, AgentType::Codex);
        assert_eq!(s.model.as_deref(), Some("gpt-x"));
        assert!(app.messages.is_empty());
        assert!(!app.handoff_busy);
        assert_eq!(app.status_banner, "Handoff note saved to /vault/handoff.md");
        // A failure clears the busy state and reports the error.
        app.handoff_busy = true;
        app.handle_stream_signal(handoff_event(
            "new-1",
            1,
            StreamEventPayload::HandoffFailed {
                error: "boom".into(),
            },
        ));
        assert!(!app.handoff_busy);
        // Nothing was requested from this client: nothing to retry.
        assert_eq!(app.status_banner, "Handoff failed: boom");
        assert!(app.handoff_retry.is_none());
    }

    #[tokio::test]
    async fn failed_handoff_offers_quick_carry_over_with_the_same_choices() {
        for request_error in [true, false] {
            let mut app = app_with_started_chat().await;
            let sid = app.active_session.as_ref().unwrap().session_id.clone();
            app.models_cache
                .insert(AgentType::Codex, vec![model_opt("gpt-x", "GPT X")]);
            app.composer = "ship it".into();
            app.execute_tillr_command(TillrCommand::Handoff);
            click_hit(&mut app, HandoffHit::Agent(AgentType::Codex));
            click_hit(&mut app, HandoffHit::Model);
            click_hit(&mut app, HandoffHit::ModelRow(1));
            app.handle_key(key(KeyCode::Enter));
            assert!(app.handoff_busy && app.composer.is_empty());

            if request_error {
                app.handle_action(AppAction::HandoffStarted(Err("boom".into())));
            } else {
                app.handle_stream_signal(handoff_event(
                    &sid,
                    94,
                    StreamEventPayload::HandoffFailed {
                        error: "boom".into(),
                    },
                ));
            }
            // Offered, never automatic.
            assert!(app.modal.is_none() && !app.is_draft() && !app.handoff_busy);
            assert_eq!(
                app.status_banner,
                "Handoff failed: boom · Alt+h: Use quick carry-over"
            );
            assert_eq!(app.composer, "ship it");

            app.handle_key(KeyEvent::new(KeyCode::Char('h'), KeyModifiers::ALT));
            let m = handoff_modal(&app);
            assert_eq!(m.mode, HandoffContext::Quick);
            assert_eq!(m.target, Some(AgentType::Codex));
            assert_eq!(m.model.as_deref(), Some("gpt-x"));
            assert_eq!(m.next_request, "ship it");
            app.handle_key(key(KeyCode::Enter));
            assert!(app.is_draft() && app.handoff_retry.is_none());
            assert!(app.messages[0].text.ends_with("ship it"));
            assert!(app.composer.is_empty());
        }
    }

    #[tokio::test]
    async fn daemon_handoff_confirm_posts_chosen_agent() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let (req_tx, mut req_rx) = tokio::sync::mpsc::unbounded_channel::<String>();
        tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut buf = vec![0u8; 8192];
            let n = sock.read(&mut buf).await.unwrap_or(0);
            let _ = req_tx.send(String::from_utf8_lossy(&buf[..n]).to_string());
            let body = r#"{"status":"started"}"#;
            let resp = format!(
                "HTTP/1.1 202 Accepted\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                body.len()
            );
            let _ = sock.write_all(resp.as_bytes()).await;
        });
        let client = DaemonClient::new(&crate::config::TuiConfig {
            base_url: url,
            auth_token: "t".into(),
            projects_root: None,
        })
        .unwrap();
        let (tx, mut rx) = mpsc::unbounded_channel();
        let (stx, _srx) = mpsc::unbounded_channel();
        let mut app = App::new(client, tx, stx, String::new(), None);
        app.start_draft(AgentType::Claude, "/tmp/proj".into(), None);
        app.active_session.as_mut().unwrap().draft = false;
        app.active_session.as_mut().unwrap().session_id = "s9".into();
        app.models_cache.insert(AgentType::Claude, Vec::new());
        app.models_cache.insert(AgentType::Codex, Vec::new());

        app.execute_tillr_command(TillrCommand::Handoff);
        click_hit(&mut app, HandoffHit::Agent(AgentType::Codex));
        click_hit(&mut app, HandoffHit::Next);
        type_text(&mut app, "  run the tests ");
        let m = handoff_modal(&app);
        assert!(m.mode == HandoffContext::Note && m.target == Some(AgentType::Codex));
        app.handle_key(KeyEvent::new(KeyCode::Enter, KeyModifiers::NONE));
        assert!(app.handoff_busy);
        assert_eq!(app.status_banner, "Preparing handoff note...");

        let raw = req_rx.recv().await.unwrap();
        assert!(raw.starts_with("POST /api/sessions/s9/handoff"), "{raw}");
        assert!(raw.contains(r#""agent":"codex""#), "{raw}");
        assert!(!raw.contains("\"note\""), "{raw}");
        assert!(raw.contains(r#""nextRequest":"run the tests""#), "{raw}");
        let AppAction::HandoffStarted(res) = rx.recv().await.unwrap() else {
            panic!("expected HandoffStarted");
        };
        assert!(res.is_ok());
    }

    #[tokio::test]
    async fn summary_note_cannot_be_chosen_while_one_is_being_prepared() {
        let mut app = app_with_started_chat().await;
        app.handoff_busy = true;
        app.execute_tillr_command(TillrCommand::Handoff);
        assert!(app.modal.is_none());
        assert_eq!(app.status_banner, "Preparing handoff note...");
        app.execute_tillr_command(TillrCommand::Sub);
        let m = handoff_modal_mut(&mut app);
        assert!(m.note_pending && m.mode == HandoffContext::Quick);
        m.focus = HandoffField::Context;
        app.handle_key(key(KeyCode::Up));
        assert_eq!(handoff_modal(&app).mode, HandoffContext::Quick);
    }

    #[tokio::test]
    async fn handoff_modal_names_the_model_of_the_chat() {
        let mut app = app_with_started_chat().await;
        app.models_cache.insert(AgentType::Claude, Vec::new());
        app.active_session.as_mut().unwrap().model = Some("chat-model".into());
        app.execute_tillr_command(TillrCommand::Handoff);
        assert_eq!(
            handoff_modal(&app).shown_model_label(),
            "Current chat model (chat-model)"
        );
    }

    #[tokio::test]
    async fn summary_note_waits_for_the_running_handoff_and_limits_the_text() {
        let mut app = app_with_started_chat().await;
        app.execute_tillr_command(TillrCommand::Handoff);
        app.handoff_busy = true;
        app.handle_key(key(KeyCode::Enter));
        assert_eq!(app.status_banner, "Preparing handoff note...");
        assert!(matches!(app.modal, Some(Modal::Handoff(_))));

        app.handoff_busy = false;
        app.handle_paste("x".repeat(crate::handoff::HANDOFF_MAX_NEXT_REQUEST_CHARS + 1));
        app.handle_key(key(KeyCode::Enter));
        assert!(app.status_banner.contains("too long"));
        assert!(matches!(app.modal, Some(Modal::Handoff(_))));
        assert!(!app.handoff_busy);
    }

    #[tokio::test]
    async fn cancelling_the_retry_keeps_newer_composer_text() {
        let mut app = app_with_started_chat().await;
        app.execute_tillr_command(TillrCommand::Handoff);
        type_text(&mut app, "old");
        app.handle_key(key(KeyCode::Enter));
        app.composer = "newer".into();
        app.handle_action(AppAction::HandoffStarted(Err("boom".into())));
        app.handle_key(KeyEvent::new(KeyCode::Char('h'), KeyModifiers::ALT));
        app.handle_key(key(KeyCode::Esc));
        assert_eq!(app.composer, "newer");
        assert!(app.handoff_retry.is_some());
    }

    #[tokio::test]
    async fn edited_summary_note_request_replaces_the_composer_text() {
        let mut app = app_with_started_chat().await;
        app.composer = "original".into();
        app.slash_dismissed_for = Some("original".into());
        app.execute_tillr_command(TillrCommand::Handoff);
        type_text(&mut app, " edited");
        app.handle_key(key(KeyCode::Enter));
        assert_eq!(app.composer, "");
        assert_eq!(app.slash_dismissed_for, None);
        app.handle_action(AppAction::HandoffStarted(Err("boom".into())));
        assert_eq!(app.composer, "original edited");
    }

    #[tokio::test]
    async fn completed_handoff_from_elsewhere_drops_the_failed_offer() {
        let mut app = app_with_started_chat().await;
        let sid = app.active_session.as_ref().unwrap().session_id.clone();
        app.execute_tillr_command(TillrCommand::Handoff);
        app.handle_key(key(KeyCode::Enter));
        app.handle_action(AppAction::HandoffStarted(Err("boom".into())));
        assert!(app.handoff_retry.is_some());
        app.handle_stream_signal(handoff_event(
            &sid,
            95,
            StreamEventPayload::HandoffCompleted {
                new_session_id: "new-3".into(),
                note_path: "/vault/handoff.md".into(),
                agent: AgentType::Codex,
                model: None,
            },
        ));
        assert!(app.handoff_retry.is_none());
        assert!(app.handoff_continued.is_some());
    }

    #[tokio::test]
    async fn handoff_completed_without_waiting_offers_alt_o_instead_of_switching() {
        let mut app = app_with_started_chat().await;
        let sid = app.active_session.as_ref().unwrap().session_id.clone();
        assert!(!app.handoff_busy);
        app.handle_stream_signal(handoff_event(
            &sid,
            92,
            StreamEventPayload::HandoffCompleted {
                new_session_id: "new-2".into(),
                note_path: "/vault/handoff.md".into(),
                agent: AgentType::Codex,
                model: Some("gpt-x".into()),
            },
        ));
        assert_eq!(app.active_session.as_ref().unwrap().session_id, sid);
        assert_eq!(app.handoff_continued.as_ref().unwrap().session_id, "new-2");
        app.handle_key(KeyEvent::new(KeyCode::Char('d'), KeyModifiers::ALT));
        assert!(app.handoff_continued.is_none());
        app.handle_stream_signal(handoff_event(
            &sid,
            93,
            StreamEventPayload::HandoffCompleted {
                new_session_id: "new-2".into(),
                note_path: "/vault/handoff.md".into(),
                agent: AgentType::Codex,
                model: None,
            },
        ));
        app.handle_key(KeyEvent::new(KeyCode::Char('o'), KeyModifiers::ALT));
        let s = app.active_session.as_ref().unwrap();
        assert_eq!(
            (s.session_id.as_str(), s.agent),
            ("new-2", AgentType::Codex)
        );
        assert!(app.handoff_continued.is_none());
    }

    #[tokio::test]
    async fn live_child_tools_nest_without_top_level_parts_and_dedupe() {
        let mut msgs = Vec::new();
        let mut start_new = true;
        let ev = |seq, event| SequencedEvent {
            seq,
            timestamp: "2026-12-24T12:00:00Z".into(),
            event,
        };
        apply_stream_event(
            &mut msgs,
            None,
            &mut start_new,
            &ev(
                1,
                StreamEventPayload::ToolUse {
                    id: "p1".into(),
                    name: "Agent".into(),
                    input: serde_json::json!({"description": "Investigate"}),
                    parent_tool_use_id: None,
                },
            ),
        );
        apply_stream_event(
            &mut msgs,
            None,
            &mut start_new,
            &ev(
                2,
                StreamEventPayload::ToolUse {
                    id: "c1".into(),
                    name: "Read".into(),
                    input: serde_json::json!({"path": "a.rs"}),
                    parent_tool_use_id: Some("p1".into()),
                },
            ),
        );
        apply_stream_event(
            &mut msgs,
            None,
            &mut start_new,
            &ev(
                3,
                StreamEventPayload::ToolUse {
                    id: "c1".into(),
                    name: "Read".into(),
                    input: serde_json::json!({"path": "a.rs"}),
                    parent_tool_use_id: Some("p1".into()),
                },
            ),
        );
        apply_stream_event(
            &mut msgs,
            None,
            &mut start_new,
            &ev(
                4,
                StreamEventPayload::ToolResult {
                    id: "c1".into(),
                    output: "file content".into(),
                    is_error: Some(false),
                    parent_tool_use_id: Some("p1".into()),
                },
            ),
        );

        let m = &msgs[0];
        let tools = m.tool_calls.as_ref().unwrap();
        assert_eq!(tools.len(), 2);
        assert_eq!(tools[1].parent_tool_use_id.as_deref(), Some("p1"));
        assert_eq!(tools[1].status, ToolStatus::Done);
        assert_eq!(tools[1].output.as_deref(), Some("file content"));
        assert_eq!(
            m.parts.as_ref().unwrap(),
            &[MessagePart::Tool {
                tool_id: "p1".into()
            }]
        );

        // ToolResult must not adopt parent_tool_use_id onto an existing top-level tool.
        apply_stream_event(
            &mut msgs,
            None,
            &mut start_new,
            &ev(
                5,
                StreamEventPayload::ToolResult {
                    id: "p1".into(),
                    output: "done".into(),
                    is_error: Some(false),
                    parent_tool_use_id: Some("other".into()),
                },
            ),
        );
        assert_eq!(
            msgs[0].tool_calls.as_ref().unwrap()[0].parent_tool_use_id,
            None
        );
    }

    #[tokio::test]
    async fn activity_panel_keys_auto_collapse_and_delegation_events() {
        let mut app = mk_app();
        app.start_draft(AgentType::Claude, "/tmp/proj".into(), None);
        let sid = "s-act".to_string();
        app.active_session.as_mut().unwrap().session_id = sid.clone();
        app.active_session.as_mut().unwrap().draft = false;

        // No-op when empty.
        app.handle_key(KeyEvent::new(KeyCode::Char('p'), KeyModifiers::ALT));
        assert!(!app.activity_panel_open);

        // Start a delegation and a subagent via stream signals.
        app.handle_stream_signal(StreamSignal::Event {
            session_id: sid.clone(),
            event: SequencedEvent {
                seq: 1,
                timestamp: "2026-12-24T12:00:00Z".into(),
                event: StreamEventPayload::SubagentsUpdated {
                    subagents: vec![SubagentInfo {
                        id: "sub-1".into(),
                        name: "Explore".into(),
                        status: SubagentStatus::Running,
                        kind: Some(ActivityKind::Subagent),
                        engine: None,
                        tool_use_id: Some("tu-1".into()),
                        activity: Some("searching".into()),
                        tool_count: Some(2),
                        recent_tools: None,
                        branch: None,
                        changed_files: None,
                        summary: None,
                        error: None,
                        started_at: "2026-12-24T12:00:00Z".into(),
                        ended_at: None,
                    }],
                },
            },
        });
        app.handle_stream_signal(StreamSignal::Event {
            session_id: sid.clone(),
            event: SequencedEvent {
                seq: 2,
                timestamp: "2026-12-24T12:00:01Z".into(),
                event: StreamEventPayload::DelegationStarted {
                    delegation_id: "del-1".into(),
                    agent: "codex".into(),
                    task: "Write unit tests".into(),
                    branch: "feat/tests".into(),
                    worktree_path: "/tmp/wt".into(),
                    started_at: "2026-12-24T12:00:01Z".into(),
                },
            },
        });
        assert_eq!(app.running_activity_count(), 2);

        // Alt+a toggles even in Composer INSERT mode.
        app.composer_mode = ComposerMode::Insert;
        app.handle_key(KeyEvent::new(KeyCode::Char('a'), KeyModifiers::ALT));
        assert!(app.activity_panel_open);
        app.handle_key(KeyEvent::new(KeyCode::Char('a'), KeyModifiers::ALT));
        assert!(!app.activity_panel_open);

        // Arrows navigate, Enter/Space expand, everything else reaches the composer.
        app.handle_key(KeyEvent::new(KeyCode::Char('a'), KeyModifiers::ALT));
        app.handle_key(key(KeyCode::Down));
        assert_eq!(app.activity_selected, 1);
        app.handle_key(key(KeyCode::Enter));
        assert!(app.activity_expanded_ids.contains("del-1"));
        app.handle_key(key(KeyCode::Char(' ')));
        assert!(app.activity_expanded_ids.is_empty());
        app.handle_key(key(KeyCode::Up));
        assert_eq!(app.activity_selected, 0);
        for c in "pj k".chars() {
            app.handle_key(key(KeyCode::Char(c)));
        }
        assert_eq!(app.composer, "pj k");
        assert!(app.activity_panel_open);
        assert!(app.activity_expanded_ids.is_empty());

        // Vim NORMAL: letters stay composer commands while the panel is open.
        app.vim_mode = true;
        app.composer_mode = ComposerMode::Normal;
        app.composer_cursor = 0;
        app.handle_key(key(KeyCode::Char('x')));
        assert_eq!(app.composer, "j k");
        app.handle_key(key(KeyCode::Esc));
        assert!(!app.activity_panel_open);
        app.handle_key(key(KeyCode::Char('i')));
        app.handle_key(KeyEvent::new(KeyCode::Char('a'), KeyModifiers::ALT));
        app.handle_key(key(KeyCode::Esc));
        assert!(!app.activity_panel_open);
        assert_eq!(
            app.composer_mode,
            ComposerMode::Insert,
            "Esc closes the panel first"
        );
        app.composer.clear();
        app.composer_cursor = 0;
        app.activity_panel_open = true;

        // Delegation progress & finish; auto-collapse only when running transitions >0 -> 0.
        app.handle_stream_signal(StreamSignal::Event {
            session_id: sid.clone(),
            event: SequencedEvent {
                seq: 3,
                timestamp: "2026-12-24T12:00:05Z".into(),
                event: StreamEventPayload::DelegationProgress {
                    delegation_id: "del-1".into(),
                    activity: "Running cargo test".into(),
                },
            },
        });
        assert_eq!(
            app.active_session.as_ref().unwrap().subagents[1]
                .activity
                .as_deref(),
            Some("Running cargo test")
        );
        app.handle_stream_signal(StreamSignal::Event {
            session_id: sid.clone(),
            event: SequencedEvent {
                seq: 4,
                timestamp: "2026-12-24T12:00:10Z".into(),
                event: StreamEventPayload::DelegationFinished {
                    delegation_id: "del-1".into(),
                    status: DelegationFinishStatus::Done,
                    summary: Some("All passed".into()),
                    error: None,
                    changed_files: vec!["src/lib.rs".into()],
                    ended_at: "2026-12-24T12:00:10Z".into(),
                },
            },
        });
        assert!(app.activity_panel_open, "still 1 running");

        app.handle_stream_signal(StreamSignal::Event {
            session_id: sid.clone(),
            event: SequencedEvent {
                seq: 5,
                timestamp: "2026-12-24T12:00:15Z".into(),
                event: StreamEventPayload::SubagentsUpdated {
                    subagents: vec![SubagentInfo {
                        id: "sub-1".into(),
                        name: "Explore".into(),
                        status: SubagentStatus::Done,
                        kind: Some(ActivityKind::Subagent),
                        engine: None,
                        tool_use_id: Some("tu-1".into()),
                        activity: None,
                        tool_count: Some(2),
                        recent_tools: None,
                        branch: None,
                        changed_files: None,
                        summary: Some("Done".into()),
                        error: None,
                        started_at: "2026-12-24T12:00:00Z".into(),
                        ended_at: Some("2026-12-24T12:00:15Z".into()),
                    }],
                },
            },
        });
        assert!(!app.activity_panel_open, "auto-collapsed when all finished");

        // Stays re-openable while finished entries remain.
        app.handle_key(KeyEvent::new(KeyCode::Char('p'), KeyModifiers::ALT));
        assert!(app.activity_panel_open);
        app.handle_key(KeyEvent::new(KeyCode::Esc, KeyModifiers::NONE));
        assert!(!app.activity_panel_open);

        // Session switch resets activity panel state.
        app.activity_panel_open = true;
        app.activity_expanded_ids.insert("sub-1".into());
        app.start_draft(AgentType::Agy, "/tmp/other".into(), None);
        assert!(!app.activity_panel_open);
        assert_eq!(app.activity_selected, 0);
        assert!(app.activity_expanded_ids.is_empty());
    }

    #[tokio::test]
    async fn mcp_add_duplicate_is_rejected_and_edit_never_renames() {
        let mut app = mk_app();
        let (_, srv) = extensions::parse_server_line("gh npx x").unwrap();
        app.mcp_config = Some(ManagedMcpConfig {
            common: Some([("gh".to_string(), srv)].into()),
            engines: None,
        });
        let modal = |edit: Option<&str>, buf: &str| {
            Modal::Input(InputModal::new(
                InputKind::McpServer {
                    scope: "common".into(),
                    edit: edit.map(str::to_string),
                },
                buf,
                (vec![0], 0),
            ))
        };
        app.modal = Some(modal(None, "gh npx y"));
        let Some(Modal::Input(m)) = app.modal.take() else {
            panic!()
        };
        app.handle_input_key(m, key(KeyCode::Enter));
        let Some(Modal::Input(m)) = &app.modal else {
            panic!()
        };
        assert!(m.error.as_deref().unwrap().contains("already exists"));
        assert!(app.settings_pending.is_none());
        // Editing validates the target only; the name comes from the entry.
        let m = InputModal::new(
            InputKind::McpServer {
                scope: "common".into(),
                edit: Some("gh".into()),
            },
            "npx z",
            (vec![0], 0),
        );
        assert!(matches!(
            m.validate(),
            Ok(InputSubmit::Mcp { name, edit: true, .. }) if name == "gh"
        ));
    }

    #[tokio::test]
    async fn catalog_error_for_another_engine_is_ignored() {
        let mut app = mk_app();
        app.ext_agent = AgentType::Claude;
        let before = app.status_banner.clone();
        app.handle_action(AppAction::ExtCatalogLoaded {
            agent: AgentType::Agy,
            result: Err("boom".into()),
        });
        assert_eq!(app.status_banner, before);
    }

    #[test]
    fn alt_insert_scroll_and_chord_keep_composer_insert_and_text() {
        let mut app = mk_app();
        app.composer_mode = ComposerMode::Insert;
        app.composer = "hello world".into();
        app.composer_cursor = 11;
        app.auto_scroll = true;
        app.chat_scroll = 10;

        let alt = |code| KeyEvent::new(code, KeyModifiers::ALT);

        app.handle_key(alt(KeyCode::Char('j')));
        assert_eq!(app.chat_scroll, 12);
        assert!(!app.auto_scroll);
        app.handle_key(alt(KeyCode::Down));
        assert_eq!(app.chat_scroll, 14);
        app.handle_key(alt(KeyCode::Char('k')));
        assert_eq!(app.chat_scroll, 12);
        app.handle_key(alt(KeyCode::Up));
        assert_eq!(app.chat_scroll, 10);
        app.handle_key(alt(KeyCode::Char('d')));
        assert_eq!(app.chat_scroll, 22);
        app.handle_key(alt(KeyCode::Char('u')));
        assert_eq!(app.chat_scroll, 10);
        app.handle_key(alt(KeyCode::Char('f')));
        assert_eq!(app.chat_scroll, 34);
        app.handle_key(alt(KeyCode::PageDown));
        assert_eq!(app.chat_scroll, 58);
        app.handle_key(alt(KeyCode::PageUp));
        assert_eq!(app.chat_scroll, 34);
        app.handle_key(alt(KeyCode::Home));
        assert_eq!(app.chat_scroll, 0);
        assert!(!app.auto_scroll);
        app.handle_key(alt(KeyCode::End));
        assert!(app.auto_scroll);

        // Alt+G (both Char('G')+ALT and Char('g')+ALT|SHIFT) jumps to bottom.
        app.auto_scroll = false;
        app.handle_key(KeyEvent::new(KeyCode::Char('G'), KeyModifiers::ALT));
        assert!(app.auto_scroll);
        app.auto_scroll = false;
        app.handle_key(KeyEvent::new(
            KeyCode::Char('g'),
            KeyModifiers::ALT | KeyModifiers::SHIFT,
        ));
        assert!(app.auto_scroll);

        // Alt+g + Alt+g jumps to top.
        app.chat_scroll = 20;
        app.auto_scroll = true;
        app.handle_key(alt(KeyCode::Char('g')));
        assert_eq!(app.alt_pending_key, Some('g'));
        assert_eq!(app.composer, "hello world");
        app.handle_key(alt(KeyCode::Char('g')));
        assert_eq!(app.alt_pending_key, None);
        assert_eq!(app.chat_scroll, 0);
        assert!(!app.auto_scroll);

        // Alt+g + plain g jumps to top without inserting 'g'.
        app.chat_scroll = 20;
        app.auto_scroll = true;
        app.handle_key(alt(KeyCode::Char('g')));
        app.handle_key(KeyEvent::new(KeyCode::Char('g'), KeyModifiers::NONE));
        assert_eq!(app.alt_pending_key, None);
        assert_eq!(app.chat_scroll, 0);
        assert!(!app.auto_scroll);
        assert_eq!(app.composer, "hello world");

        // Alt+g + 'a' clears pending and inserts 'a'.
        app.handle_key(alt(KeyCode::Char('g')));
        app.handle_key(KeyEvent::new(KeyCode::Char('a'), KeyModifiers::NONE));
        assert_eq!(app.alt_pending_key, None);
        assert_eq!(app.composer, "hello worlda");

        // Alt+g + Esc clears pending and, without vim, stays in INSERT mode.
        app.handle_key(alt(KeyCode::Char('g')));
        assert_eq!(app.alt_pending_key, Some('g'));
        app.handle_key(KeyEvent::new(KeyCode::Esc, KeyModifiers::NONE));
        assert_eq!(app.alt_pending_key, None);
        assert_eq!(app.composer_mode, ComposerMode::Insert);

        // Verify unhandled Alt+z and Alt+q don't leak or quit.
        app.composer_mode = ComposerMode::Insert;
        app.handle_key(alt(KeyCode::Char('z')));
        app.handle_key(alt(KeyCode::Char('q')));
        assert!(!app.should_quit);
        assert_eq!(app.composer, "hello worlda");
        assert_eq!(app.composer_mode, ComposerMode::Insert);

        // Existing Alt+Left / Alt+Right word nav and Alt+Enter newline preserved.
        app.composer_cursor = app.composer.chars().count();
        app.handle_key(alt(KeyCode::Left));
        assert_eq!(app.composer_cursor, 6);
        app.handle_key(alt(KeyCode::Right));
        assert_eq!(app.composer_cursor, 12);
        app.handle_key(alt(KeyCode::Enter));
        assert_eq!(app.composer, "hello worlda\n");

        // Handoff banner precedence: Alt+d dismisses instead of scrolling.
        app.chat_scroll = 10;
        app.handoff_suggestion = Some(HandoffSuggestion {
            reason: HandoffReason::Context,
            context_pct: Some(80.0),
        });
        app.handle_key(alt(KeyCode::Char('d')));
        assert!(app.handoff_suggestion.is_none());
        assert_eq!(app.chat_scroll, 10);
        // Once dismissed, Alt+d scrolls half-page down again.
        app.handle_key(alt(KeyCode::Char('d')));
        assert_eq!(app.chat_scroll, 22);
    }

    #[tokio::test]
    async fn alt_insert_normal_shortcuts_dispatch_without_typing() {
        let mut app = queue_app(SessionStatus::Idle);
        app.composer_mode = ComposerMode::Insert;
        app.composer = "draft".into();
        app.composer_cursor = 5;

        let alt = |code| KeyEvent::new(code, KeyModifiers::ALT);

        // Alt+b / Alt+/ open chat switcher.
        app.conversations.push(mk_conv("c1", "/tmp/proj"));
        app.handle_key(alt(KeyCode::Char('b')));
        assert!(matches!(&app.modal, Some(Modal::Popup(p)) if p.kind == PopupKind::Chats));
        app.modal = None;
        app.handle_key(alt(KeyCode::Char('/')));
        assert!(matches!(&app.modal, Some(Modal::Popup(p)) if p.kind == PopupKind::Chats));
        app.modal = None;

        // Alt+p toggles Activity panel.
        app.active_session
            .as_mut()
            .unwrap()
            .subagents
            .push(SubagentInfo {
                id: "sub-1".into(),
                name: "Worker".into(),
                status: SubagentStatus::Running,
                kind: Some(ActivityKind::Subagent),
                engine: None,
                tool_use_id: None,
                activity: None,
                tool_count: None,
                recent_tools: None,
                branch: None,
                changed_files: None,
                summary: None,
                error: None,
                started_at: "2026-12-25T10:00:00Z".into(),
                ended_at: None,
            });
        app.handle_key(alt(KeyCode::Char('p')));
        assert!(app.activity_panel_open);
        app.handle_key(alt(KeyCode::Char('p')));
        assert!(!app.activity_panel_open);

        // Alt+t toggles details.
        let prev_details = app.show_details;
        app.handle_key(alt(KeyCode::Char('t')));
        assert_eq!(app.show_details, !prev_details);

        // Alt+r refreshes.
        app.handle_key(alt(KeyCode::Char('r')));
        assert_eq!(app.status_banner, "Refreshing...");

        // Alt+M toggles mouse capture (both Char('M')+ALT and Char('m')+ALT|SHIFT).
        let prev_mouse = app.mouse_captured;
        app.handle_key(alt(KeyCode::Char('M')));
        assert_eq!(app.mouse_captured, !prev_mouse);
        app.handle_key(KeyEvent::new(
            KeyCode::Char('m'),
            KeyModifiers::ALT | KeyModifiers::SHIFT,
        ));
        assert_eq!(app.mouse_captured, prev_mouse);

        // Alt+m opens model picker.
        app.handle_key(alt(KeyCode::Char('m')));
        assert!(app.modal.is_some());
        app.modal = None;

        // Alt+y / Alt+Y yank without inserting characters.
        app.status_banner.clear();
        app.handle_key(alt(KeyCode::Char('y')));
        assert_eq!(app.status_banner, "No assistant message to copy");
        app.status_banner.clear();
        app.handle_key(alt(KeyCode::Char('Y')));
        assert_eq!(
            app.status_banner,
            "No code block found in assistant replies"
        );

        // Alt+c toggles Chrome (status banner updates, no char typed).
        app.status_banner.clear();
        app.handle_key(alt(KeyCode::Char('c')));
        assert!(!app.status_banner.is_empty());

        // Alt+x cancels active turn (when idle, reports no active turn or leaves state intact).
        app.handle_key(alt(KeyCode::Char('x')));
        assert_eq!(app.composer_mode, ComposerMode::Insert);

        // Alt+? opens Help modal (both Char('?')+ALT|SHIFT and Kitty Char('/')+ALT|SHIFT).
        app.handle_key(KeyEvent::new(
            KeyCode::Char('?'),
            KeyModifiers::ALT | KeyModifiers::SHIFT,
        ));
        assert!(matches!(app.modal, Some(Modal::Help)));
        app.modal = None;
        app.handle_key(KeyEvent::new(
            KeyCode::Char('/'),
            KeyModifiers::ALT | KeyModifiers::SHIFT,
        ));
        assert!(matches!(app.modal, Some(Modal::Help)));
        app.modal = None;

        // Alt+] / Alt+[ move item cursor (no collapsible items -> banner set).
        app.status_banner.clear();
        app.handle_key(alt(KeyCode::Char(']')));
        assert_eq!(app.status_banner, "Nothing to expand yet");
        app.status_banner.clear();
        app.handle_key(alt(KeyCode::Char('[')));
        assert_eq!(app.status_banner, "Nothing to expand yet");

        // Alt+Shift+7 (e.g. Alt+/ on EU layouts under Kitty) must not trigger quick reply 7 or type.
        app.pending_questions.push_back(pq(&["yes", "no"]));
        app.handle_key(KeyEvent::new(
            KeyCode::Char('7'),
            KeyModifiers::ALT | KeyModifiers::SHIFT,
        ));
        assert!(app.modal.is_none());
        assert_eq!(app.composer, "draft");

        // Alt+1 with a pending question opens the question modal; Alt+Q reopens it.
        app.handle_key(alt(KeyCode::Char('1')));
        assert!(matches!(app.modal, Some(Modal::Question(_))));
        app.modal = None;
        app.handle_key(alt(KeyCode::Char('Q')));
        assert!(matches!(app.modal, Some(Modal::Question(_))));
        app.modal = None;
        app.pending_questions.clear();

        // Alt+N opens new chat modal.
        app.handle_key(alt(KeyCode::Char('N')));
        assert!(matches!(app.modal, Some(Modal::NewChat(_))));
        app.modal = None;

        // Alt+n starts a new default draft (do last since it replaces active_session/composer).
        assert_eq!(app.composer, "draft");
        app.handle_key(alt(KeyCode::Char('n')));
        assert!(app.active_session.as_ref().is_some_and(|s| s.draft));
        assert_eq!(app.composer_mode, ComposerMode::Insert);
    }

    #[tokio::test]
    async fn alt_nav_and_ctrl_enter_bypass_slash_autocomplete() {
        let mut app = queue_app(SessionStatus::Running);
        app.composer_mode = ComposerMode::Insert;
        app.composer = "/".into();
        app.composer_cursor = 1;
        app.slash_selected = 1;
        app.auto_scroll = true;
        app.chat_scroll = 10;

        assert!(app.slash_active());
        app.handle_key(KeyEvent::new(KeyCode::Up, KeyModifiers::ALT));
        assert_eq!(app.chat_scroll, 8);
        assert_eq!(app.slash_selected, 1);

        app.handle_key(KeyEvent::new(KeyCode::Down, KeyModifiers::ALT));
        assert_eq!(app.chat_scroll, 10);
        assert_eq!(app.slash_selected, 1);

        // Ctrl+Enter sends in parallel instead of executing the highlighted slash entry.
        app.handle_key(ctrl_enter());
        assert_eq!(app.status_banner, "Sending in parallel...");
        assert!(app.composer.is_empty());
    }

    #[tokio::test]
    async fn composer_history_records_normal_and_slash_dedups_and_caps() {
        let path = temp_state_path();
        let mut app = mk_app();
        app.set_state_path(Some(path.clone()));
        app.start_draft(AgentType::Claude, "/tmp/proj".into(), None);

        // Empty / whitespace ignored.
        app.composer = "   \n\t ".into();
        app.send_composer_message();
        assert!(app.composer_history.is_empty());

        // Normal prompt recorded trimmed; consecutive duplicate skipped.
        app.composer = "  hello world  ".into();
        app.send_composer_message();
        app.composer = "hello world".into();
        app.send_composer_message();
        assert_eq!(app.composer_history, vec!["hello world"]);

        // Local slash command via send_composer_message.
        app.composer = "/help".into();
        app.send_composer_message();
        assert_eq!(app.composer_history, vec!["hello world", "/help"]);
        app.modal = None;

        // Local slash command via autocomplete popup Enter records canonical command once.
        app.composer = "/hel".into();
        app.composer_cursor = 4;
        assert!(app.slash_active());
        app.handle_key(key(KeyCode::Enter));
        assert_eq!(app.composer_history, vec!["hello world", "/help"]);
        app.modal = None;

        // Non-consecutive duplicate allowed.
        app.composer = "hello world".into();
        app.send_composer_message();
        assert_eq!(
            app.composer_history,
            vec!["hello world", "/help", "hello world"]
        );

        // Submitting resets browsing state.
        app.composer_history_index = Some(0);
        app.composer_history_draft = Some("draft".into());
        app.composer = "again".into();
        app.send_composer_message();
        assert_eq!(app.composer_history_index, None);
        assert_eq!(app.composer_history_draft, None);

        // Persisted across a fresh App instance.
        let mut reloaded = mk_app();
        reloaded.set_state_path(Some(path.clone()));
        assert_eq!(
            reloaded.composer_history,
            vec!["hello world", "/help", "hello world", "again"]
        );

        // Oversized entry (> MAX_COMMAND_HISTORY_ENTRY_BYTES) is skipped.
        app.composer = "x".repeat(crate::config::MAX_COMMAND_HISTORY_ENTRY_BYTES + 1);
        app.send_composer_message();
        assert_eq!(
            app.composer_history,
            vec!["hello world", "/help", "hello world", "again"]
        );

        // Concurrent write from another instance on disk is preserved and synced.
        crate::config::append_command_history(&path, "from-other-instance").unwrap();
        app.composer = "from-this-instance".into();
        app.send_composer_message();
        assert_eq!(
            app.composer_history,
            vec![
                "hello world",
                "/help",
                "hello world",
                "again",
                "from-other-instance",
                "from-this-instance",
            ]
        );

        // Cap eviction keeps newest MAX_COMMAND_HISTORY entries without 200 fsyncs.
        let mut prefill = crate::config::load_state(&path);
        prefill.command_history = (0..crate::config::MAX_COMMAND_HISTORY)
            .map(|i| format!("msg-{i}"))
            .collect();
        crate::config::save_state(&path, &prefill).unwrap();
        app.composer = "overflow-1".into();
        app.send_composer_message();
        app.composer = "overflow-2".into();
        app.send_composer_message();
        assert_eq!(
            app.composer_history.len(),
            crate::config::MAX_COMMAND_HISTORY
        );
        assert_eq!(app.composer_history[0], "msg-2");
        assert_eq!(
            app.composer_history.last().map(String::as_str),
            Some("overflow-2")
        );

        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn composer_history_cycles_clamps_restores_draft_and_clears_anchor() {
        let mut app = mk_app();
        app.composer_mode = ComposerMode::Insert;
        app.composer_history = vec!["first café".into(), "second".into()];
        app.composer = "wip".into();
        app.composer_cursor = 1;
        app.composer_anchor = Some(0);

        app.handle_key(key(KeyCode::Up));
        assert_eq!(app.composer_history_index, Some(1));
        assert_eq!(app.composer_history_draft.as_deref(), Some("wip"));
        assert_eq!(app.composer, "second");
        assert_eq!(app.composer_cursor, "second".chars().count());
        assert_eq!(app.composer_anchor, None);

        app.handle_key(key(KeyCode::Up));
        assert_eq!(app.composer_history_index, Some(0));
        assert_eq!(app.composer, "first café");
        assert_eq!(app.composer_cursor, "first café".chars().count());

        // Clamps at oldest entry.
        app.handle_key(key(KeyCode::Up));
        assert_eq!(app.composer_history_index, Some(0));
        assert_eq!(app.composer, "first café");

        app.handle_key(key(KeyCode::Down));
        assert_eq!(app.composer_history_index, Some(1));
        assert_eq!(app.composer, "second");

        // Stepping past newest restores draft and clears browsing state.
        app.handle_key(key(KeyCode::Down));
        assert_eq!(app.composer_history_index, None);
        assert_eq!(app.composer_history_draft, None);
        assert_eq!(app.composer, "wip");
        assert_eq!(app.composer_cursor, 3);
        assert_eq!(app.composer_anchor, None);
    }

    #[test]
    fn composer_history_edit_resets_browse_without_mutating_history() {
        let mut app = mk_app();
        app.composer_mode = ComposerMode::Insert;
        app.composer_history = vec!["one".into(), "two".into()];
        app.composer = "draft".into();

        app.handle_key(key(KeyCode::Up));
        assert_eq!(app.composer, "two");
        assert_eq!(app.composer_history_index, Some(1));

        app.handle_key(key(KeyCode::Char('!')));
        assert_eq!(app.composer, "two!");
        assert_eq!(app.composer_history_index, None);
        assert_eq!(app.composer_history_draft, None);
        assert_eq!(app.composer_history, vec!["one", "two"]);

        // Paste also exits history browsing.
        app.handle_key(key(KeyCode::Up));
        assert_eq!(app.composer_history_index, Some(1));
        app.handle_paste(" pasted".into());
        assert_eq!(app.composer_history_index, None);
        assert_eq!(app.composer_history_draft, None);
        assert_eq!(app.composer_history, vec!["one", "two"]);

        // Normal-mode mutation also exits history browsing.
        app.handle_key(key(KeyCode::Up));
        assert_eq!(app.composer_history_index, Some(1));
        app.composer_mode = ComposerMode::Normal;
        app.composer_cursor = 0;
        app.handle_key(key(KeyCode::Char('x')));
        assert_eq!(app.composer, "wo");
        assert_eq!(app.composer_history_index, None);
        assert_eq!(app.composer_history_draft, None);
        assert_eq!(app.composer_history, vec!["one", "two"]);

        // Opening a new line with vim `o` resets history browsing.
        app.composer_mode = ComposerMode::Insert;
        app.composer = "draft".into();
        app.composer_cursor = 5;
        app.handle_key(key(KeyCode::Up));
        assert_eq!(app.composer, "two");
        assert_eq!(app.composer_history_index, Some(1));
        app.vim_mode = true;
        app.composer_mode = ComposerMode::Normal;
        app.handle_key(key(KeyCode::Char('o')));
        assert_eq!(app.composer, "two\n");
        assert_eq!(app.composer_history_index, None);
        assert_eq!(app.composer_history_draft, None);
        app.handle_key(key(KeyCode::Down));
        assert_eq!(app.composer, "two\n");
    }

    #[test]
    fn composer_history_slash_entry_does_not_trap_arrow_keys() {
        let mut app = mk_app();
        app.composer_mode = ComposerMode::Insert;
        app.composer_history = vec!["older".into(), "/help".into()];
        app.composer = "draft".into();

        app.handle_key(key(KeyCode::Up));
        assert_eq!(app.composer, "/help");
        assert_eq!(app.composer_history_index, Some(1));
        assert!(!app.slash_active());

        // Arrow keys keep cycling history instead of moving slash popup selection.
        app.handle_key(key(KeyCode::Up));
        assert_eq!(app.composer, "older");
        assert_eq!(app.composer_history_index, Some(0));

        app.handle_key(key(KeyCode::Down));
        assert_eq!(app.composer, "/help");
        assert_eq!(app.composer_history_index, Some(1));
        assert!(!app.slash_active());

        app.handle_key(key(KeyCode::Down));
        assert_eq!(app.composer, "draft");
        assert_eq!(app.composer_history_index, None);

        // Editing a recalled slash entry exits browsing and re-enables slash popup.
        app.handle_key(key(KeyCode::Up));
        assert!(!app.slash_active());
        app.handle_key(key(KeyCode::Backspace));
        assert_eq!(app.composer, "/hel");
        assert_eq!(app.composer_history_index, None);
        assert!(app.slash_active());
    }

    #[test]
    fn composer_history_multiline_navigation_and_modifier_arrows() {
        let mut app = mk_app();
        app.composer_mode = ComposerMode::Insert;
        app.composer_history = vec!["older".into(), "line1\nline2".into()];
        app.composer = "top\nbottom".into();
        app.composer_cursor = 6; // on "bottom"

        // Alt+Up/Down scrolls chat instead of cycling history.
        app.auto_scroll = true;
        app.chat_scroll = 10;
        app.handle_key(alt_key(KeyCode::Up, KeyModifiers::ALT));
        assert_eq!(app.chat_scroll, 8);
        assert_eq!(app.composer_history_index, None);

        // Shift+Up selects and moves up without entering history mode.
        app.handle_key(alt_key(KeyCode::Up, KeyModifiers::SHIFT));
        assert_eq!(app.composer_anchor, Some(6));
        assert_eq!(app.composer_cursor, 2); // on "top"
        assert_eq!(app.composer_history_index, None);

        // Plain Up on first line enters history mode.
        app.handle_key(key(KeyCode::Up));
        assert_eq!(app.composer_history_index, Some(1));
        assert_eq!(app.composer_history_draft.as_deref(), Some("top\nbottom"));
        assert_eq!(app.composer, "line1\nline2");
        assert_eq!(app.composer_cursor, 11);
        assert_eq!(app.composer_anchor, None);

        // Plain Up inside multiline history entry moves up a line instead of cycling.
        app.handle_key(key(KeyCode::Up));
        assert_eq!(app.composer_history_index, Some(1));
        assert_eq!(app.composer_cursor, 5); // end of "line1"

        // Plain Down inside multiline history entry moves down a line instead of cycling.
        app.handle_key(key(KeyCode::Down));
        assert_eq!(app.composer_history_index, Some(1));
        assert_eq!(app.composer_cursor, 11); // end of "line2"

        // Plain Down on last line restores draft.
        app.handle_key(key(KeyCode::Down));
        assert_eq!(app.composer_history_index, None);
        assert_eq!(app.composer, "top\nbottom");
    }

    #[test]
    fn chat_scroll_keys_work_in_insert_and_normal() {
        for mode in [ComposerMode::Insert, ComposerMode::Normal] {
            let mut app = vim_app("abc", mode);
            app.chat_scroll = 50;
            for (code, mods, expected) in [
                (KeyCode::Char('j'), KeyModifiers::ALT, 52),
                (KeyCode::Char('k'), KeyModifiers::ALT, 50),
                (KeyCode::Down, KeyModifiers::ALT, 52),
                (KeyCode::Up, KeyModifiers::ALT, 50),
                (KeyCode::PageDown, KeyModifiers::NONE, 74),
                (KeyCode::PageUp, KeyModifiers::NONE, 50),
                (KeyCode::PageDown, KeyModifiers::ALT, 74),
                (KeyCode::PageUp, KeyModifiers::ALT, 50),
            ] {
                app.handle_key(keym(code, mods));
                assert_eq!(app.chat_scroll, expected, "{mode:?} {code:?} {mods:?}");
            }
            assert_eq!(app.composer_mode, mode);
            assert_eq!(app.composer, "abc");
        }
    }

    #[test]
    fn selecting_in_the_chat_keeps_vim_mode_and_typing() {
        for mode in [ComposerMode::Insert, ComposerMode::Normal] {
            let mut app = chat_app("hello");
            app.vim_mode = true;
            app.composer_mode = mode;
            let term = render(&mut app);
            let (x, y) = find(&term, "hello");
            mouse(&mut app, MouseEventKind::Down(MouseButton::Left), x, y);
            mouse(&mut app, MouseEventKind::Drag(MouseButton::Left), x + 3, y);
            mouse(&mut app, MouseEventKind::Up(MouseButton::Left), x + 3, y);
            assert_eq!(app.composer_mode, mode);
            assert!(app.selection.is_some());
            app.handle_key(key(KeyCode::Char('i')));
            if mode == ComposerMode::Insert {
                assert_eq!(app.composer, "i");
            } else {
                assert_eq!(app.composer_mode, ComposerMode::Insert);
            }
        }
    }

    #[test]
    fn mode_label_is_shown_only_with_vim() {
        let screen = |app: &mut App| {
            let term = render(app);
            let cells = term.backend().buffer().content();
            cells.iter().map(|c| c.symbol()).collect::<String>()
        };
        let mut app = composer_app("", ComposerMode::Insert);
        assert!(!screen(&mut app).contains("INSERT"));
        app.vim_mode = true;
        assert!(screen(&mut app).contains("INSERT"));
        app.composer_mode = ComposerMode::Normal;
        assert!(screen(&mut app).contains("NORMAL"));
    }

    #[test]
    fn ctrl_a_selects_all_and_ctrl_home_end_jump() {
        let mut app = composer_app("one\ntwo", ComposerMode::Insert);
        app.composer_cursor = 5;
        app.handle_key(keym(KeyCode::Home, KeyModifiers::CONTROL));
        assert_eq!(app.composer_cursor, 0);
        app.handle_key(keym(KeyCode::End, KeyModifiers::CONTROL));
        assert_eq!(app.composer_cursor, 7);
        app.handle_key(ctrl('a'));
        assert_eq!(app.composer_selection(), Some((0, 7)));
        app.handle_key(key(KeyCode::Char('x')));
        assert_eq!(app.composer, "x");
    }

    #[test]
    fn undo_redo_walk_composer_edits() {
        let mut app = composer_app("", ComposerMode::Insert);
        app.handle_key(key(KeyCode::Char('a')));
        app.handle_key(key(KeyCode::Char('b')));
        app.handle_paste("cd".into());
        assert_eq!(app.composer, "abcd");
        app.handle_key(ctrl('z'));
        assert_eq!((app.composer.as_str(), app.composer_cursor), ("ab", 2));
        app.handle_key(ctrl('z'));
        app.handle_key(ctrl('z'));
        app.handle_key(ctrl('z'));
        assert_eq!(app.composer, "");
        app.handle_key(ctrl('y'));
        app.handle_key(keym(
            KeyCode::Char('Z'),
            KeyModifiers::CONTROL | KeyModifiers::SHIFT,
        ));
        assert_eq!(app.composer, "ab");
        // A new edit drops the redo branch.
        app.handle_key(key(KeyCode::Char('!')));
        app.handle_key(ctrl('y'));
        assert_eq!(app.composer, "ab!");
    }

    #[test]
    fn undo_history_is_bounded_and_reset_on_send() {
        let mut app = composer_app("", ComposerMode::Insert);
        for _ in 0..UNDO_LIMIT + 5 {
            app.handle_key(key(KeyCode::Char('a')));
        }
        for _ in 0..UNDO_LIMIT + 5 {
            app.handle_key(ctrl('z'));
        }
        assert_eq!(app.composer.len(), 5);
        app.handle_key(key(KeyCode::Enter));
        assert!(app.composer.is_empty());
        app.handle_key(ctrl('z'));
        app.handle_key(ctrl('y'));
        assert!(app.composer.is_empty());
    }

    #[tokio::test]
    async fn slash_autocomplete_command_resets_undo_history() {
        let mut app = composer_app("", ComposerMode::Insert);
        for c in "/help".chars() {
            app.handle_key(key(KeyCode::Char(c)));
        }
        assert!(app.slash_active());
        app.handle_key(key(KeyCode::Enter));
        assert!(app.composer.is_empty());
        app.modal = None;
        app.handle_key(ctrl('z'));
        assert!(app.composer.is_empty());
    }

    fn model(value: &str, efforts: Vec<EffortLevel>) -> ModelOption {
        ModelOption {
            value: value.into(),
            label: value.into(),
            description: None,
            group: "g".into(),
            efforts: Some(efforts),
        }
    }

    fn effort_app(session: ActiveSession) -> App {
        let mut app = mk_app();
        let mut session = session;
        session.model = Some("m1".into());
        app.models_cache.insert(
            session.agent,
            vec![model("m1", vec![EffortLevel::Low, EffortLevel::High])],
        );
        app.active_session = Some(session);
        app
    }

    fn alt_i() -> KeyEvent {
        KeyEvent::new(KeyCode::Char('i'), KeyModifiers::ALT)
    }

    fn effort_of(app: &App) -> Option<EffortLevel> {
        app.active_session.as_ref().unwrap().effort
    }

    fn pending_of(app: &App) -> bool {
        app.active_session.as_ref().unwrap().effort_pending
    }

    fn settings_with(effort: Option<EffortLevel>, pending: bool) -> SessionSettingsResponse {
        SessionSettingsResponse {
            model: Some("m1".into()),
            chrome: false,
            effort,
            effort_pending: pending,
            disable_skills: false,
            safe_mode: false,
            enabled_mcps: None,
        }
    }

    fn answer(app: &mut App, sent: Option<EffortLevel>, pending: bool) {
        app.handle_action(AppAction::EffortUpdated {
            session_id: "s1".into(),
            sent,
            result: Ok(settings_with(sent, pending)),
        });
    }

    fn settings_event(app: &mut App, seq: u64, effort: Option<EffortLevel>, pending: bool) {
        app.apply_stream_signal(StreamSignal::Event {
            session_id: "s1".into(),
            event: SequencedEvent {
                seq,
                timestamp: "t".into(),
                event: StreamEventPayload::SessionSettings {
                    model: Some("m1".into()),
                    effort,
                    effort_pending: pending,
                },
            },
        });
    }

    #[test]
    fn alt_i_cycles_model_levels_on_a_draft() {
        let mut s = idle_claude();
        s.draft = true;
        s.session_id.clear();
        let mut app = effort_app(s);
        for want in [Some(EffortLevel::Low), Some(EffortLevel::High), None] {
            app.handle_key(alt_i());
            assert_eq!(effort_of(&app), want);
        }
        assert!(app.composer.is_empty());
    }

    #[test]
    fn alt_i_on_agents_without_levels_reports_it() {
        for agent in [AgentType::Opencode, AgentType::Copilot] {
            let mut app = mk_app();
            app.active_session = Some(ActiveSession {
                agent,
                ..idle_claude()
            });
            app.handle_key(alt_i());
            assert_eq!(effort_of(&app), None);
            assert_eq!(app.status_banner, NO_EFFORT_MSG);
        }
        let mut app = effort_app(idle_claude());
        app.models_cache
            .insert(AgentType::Claude, vec![model("m1", Vec::new())]);
        app.handle_key(alt_i());
        assert_eq!(app.status_banner, NO_EFFORT_MSG);
    }

    #[test]
    fn alt_i_ignores_ctrl_shift_and_open_modals() {
        let mut app = effort_app(idle_claude());
        for (c, mods) in [
            ('i', KeyModifiers::ALT | KeyModifiers::CONTROL),
            ('i', KeyModifiers::ALT | KeyModifiers::SHIFT),
            ('I', KeyModifiers::ALT),
            ('I', KeyModifiers::ALT | KeyModifiers::SHIFT),
        ] {
            app.handle_key(KeyEvent::new(KeyCode::Char(c), mods));
            assert_eq!(effort_of(&app), None, "{c} {mods:?}");
        }
        app.modal = Some(Modal::Help);
        app.handle_key(alt_i());
        assert_eq!(effort_of(&app), None);
    }

    #[tokio::test]
    async fn alt_i_works_in_vim_normal_mode() {
        let mut app = effort_app(idle_claude());
        app.vim_mode = true;
        app.composer_mode = ComposerMode::Normal;
        app.handle_key(alt_i());
        assert_eq!(effort_of(&app), Some(EffortLevel::Low));
        assert_eq!(app.composer_mode, ComposerMode::Normal);
    }

    #[tokio::test]
    async fn running_turn_shows_pending_until_the_event_clears_it() {
        let mut app = effort_app(mk_session());
        app.handle_key(alt_i());
        assert_eq!(effort_of(&app), Some(EffortLevel::Low));
        answer(&mut app, Some(EffortLevel::Low), true);
        assert!(pending_of(&app));
        assert_eq!(app.status_banner, EFFORT_PENDING_MSG);
        settings_event(&mut app, 1, Some(EffortLevel::Low), true);
        settings_event(&mut app, 2, Some(EffortLevel::Low), false);
        assert!(!pending_of(&app));
        assert!(app.status_banner.is_empty());
    }

    #[tokio::test]
    async fn rapid_presses_keep_every_step_and_ignore_older_results() {
        let mut app = effort_app(idle_claude());
        app.handle_key(alt_i());
        app.handle_key(alt_i());
        assert_eq!(effort_of(&app), Some(EffortLevel::High));
        // Echo and response of the first request must not roll back the second press.
        settings_event(&mut app, 1, Some(EffortLevel::Low), false);
        assert_eq!(effort_of(&app), Some(EffortLevel::High));
        answer(&mut app, Some(EffortLevel::Low), false);
        assert_eq!(effort_of(&app), Some(EffortLevel::High));
        answer(&mut app, Some(EffortLevel::High), false);
        assert_eq!(effort_of(&app), Some(EffortLevel::High));
        // A duplicate response is stale.
        answer(&mut app, Some(EffortLevel::Low), false);
        assert_eq!(effort_of(&app), Some(EffortLevel::High));
    }

    #[tokio::test]
    async fn late_echo_after_the_last_response_does_not_roll_back() {
        let mut app = effort_app(idle_claude());
        app.handle_key(alt_i());
        app.handle_key(alt_i());
        answer(&mut app, Some(EffortLevel::Low), false);
        answer(&mut app, Some(EffortLevel::High), false);
        settings_event(&mut app, 1, Some(EffortLevel::Low), false);
        assert_eq!(effort_of(&app), Some(EffortLevel::High));
        settings_event(&mut app, 2, Some(EffortLevel::High), false);
        // Another client's change applies once our echoes are in.
        settings_event(&mut app, 3, None, false);
        assert_eq!(effort_of(&app), None);
    }

    #[tokio::test]
    async fn turn_ending_before_the_response_leaves_no_pending_dot() {
        let mut app = effort_app(mk_session());
        app.handle_key(alt_i());
        settings_event(&mut app, 1, Some(EffortLevel::Low), true);
        settings_event(&mut app, 2, Some(EffortLevel::Low), false);
        answer(&mut app, Some(EffortLevel::Low), true);
        assert!(!pending_of(&app));
        assert_ne!(app.status_banner, EFFORT_PENDING_MSG);
    }

    fn fail(app: &mut App, sent: Option<EffortLevel>) {
        app.handle_action(AppAction::EffortUpdated {
            session_id: "s1".into(),
            sent,
            result: Err("boom".into()),
        });
    }

    fn in_flight(app: &App) -> Option<Option<EffortLevel>> {
        app.effort_sync["s1"].in_flight
    }

    #[tokio::test]
    async fn failed_request_reverts_with_a_message() {
        let mut app = effort_app(idle_claude());
        app.handle_key(alt_i());
        fail(&mut app, Some(EffortLevel::Low));
        assert_eq!(effort_of(&app), None);
        assert_eq!(app.status_banner, "Effort change failed: boom");
    }

    #[tokio::test]
    async fn failed_request_sends_the_newer_queued_choice() {
        let mut app = effort_app(idle_claude());
        app.handle_key(alt_i());
        app.handle_key(alt_i());
        fail(&mut app, Some(EffortLevel::Low));
        assert_eq!(effort_of(&app), Some(EffortLevel::High));
        assert_eq!(in_flight(&app), Some(Some(EffortLevel::High)));
        // Cycling back to the old value is a newer choice too.
        let mut app = effort_app(idle_claude());
        for _ in 0..3 {
            app.handle_key(alt_i());
        }
        fail(&mut app, Some(EffortLevel::Low));
        assert_eq!(effort_of(&app), None);
        assert_eq!(in_flight(&app), Some(None));
    }

    #[tokio::test]
    async fn cycling_back_while_in_flight_is_sent_to_the_daemon() {
        let mut app = effort_app(idle_claude());
        for _ in 0..3 {
            app.handle_key(alt_i());
        }
        answer(&mut app, Some(EffortLevel::Low), false);
        assert_eq!(in_flight(&app), Some(None));
    }

    #[tokio::test]
    async fn late_response_keeps_a_newer_change_from_another_client() {
        let mut app = effort_app(idle_claude());
        app.handle_key(alt_i());
        settings_event(&mut app, 1, Some(EffortLevel::Low), false);
        settings_event(&mut app, 2, Some(EffortLevel::High), false);
        answer(&mut app, Some(EffortLevel::Low), false);
        assert_eq!(effort_of(&app), Some(EffortLevel::High));
        assert_eq!(in_flight(&app), None);
    }

    #[tokio::test]
    async fn change_from_before_our_echo_does_not_beat_our_request() {
        let mut app = effort_app(idle_claude());
        app.handle_key(alt_i());
        settings_event(&mut app, 1, Some(EffortLevel::High), false);
        settings_event(&mut app, 2, Some(EffortLevel::Low), false);
        answer(&mut app, Some(EffortLevel::Low), false);
        assert_eq!(effort_of(&app), Some(EffortLevel::Low));
    }

    #[tokio::test]
    async fn queued_choice_already_set_by_another_client_settles_the_state() {
        let mut app = effort_app(mk_session());
        app.handle_key(alt_i());
        app.handle_key(alt_i());
        settings_event(&mut app, 1, Some(EffortLevel::Low), true);
        settings_event(&mut app, 2, Some(EffortLevel::High), true);
        answer(&mut app, Some(EffortLevel::Low), true);
        assert_eq!(in_flight(&app), None);
        assert_eq!(effort_of(&app), Some(EffortLevel::High));
        assert!(pending_of(&app));
        assert_eq!(app.status_banner, EFFORT_PENDING_MSG);
    }

    #[tokio::test]
    async fn results_for_another_session_leave_the_active_one_alone() {
        let mut app = effort_app(idle_claude());
        app.handle_key(alt_i());
        app.active_session.as_mut().unwrap().session_id = "s2".into();
        app.active_session.as_mut().unwrap().effort = None;
        app.status_banner.clear();
        app.handle_action(AppAction::EffortUpdated {
            session_id: "s1".into(),
            sent: Some(EffortLevel::Low),
            result: Err("boom".into()),
        });
        assert_eq!(effort_of(&app), None);
        assert!(app.status_banner.is_empty());
    }

    #[test]
    fn session_settings_from_another_client_syncs_model_effort_and_options() {
        let mut app = effort_app(idle_claude());
        app.modal = Some(Modal::Popup(PopupState {
            kind: PopupKind::Options,
            popup: app.build_options_popup().unwrap(),
        }));
        app.apply_stream_signal(StreamSignal::Event {
            session_id: "s1".into(),
            event: SequencedEvent {
                seq: 1,
                timestamp: "t".into(),
                event: serde_json::from_str(
                    r#"{"type":"session_settings","effort":"high","effortPending":true}"#,
                )
                .unwrap(),
            },
        });
        let s = app.active_session.as_ref().unwrap();
        assert_eq!(
            (s.model.clone(), s.effort, s.effort_pending),
            (None, Some(EffortLevel::High), true)
        );
    }

    #[tokio::test]
    async fn press_while_the_draft_is_being_created_reaches_the_session() {
        let mut s = idle_claude();
        s.draft = true;
        s.session_id.clear();
        let mut app = effort_app(s);
        app.active_session.as_mut().unwrap().status = SessionStatus::Running;
        app.handle_key(alt_i());
        let mut resp = draft_response("claude");
        resp.model = Some("m1".into());
        app.handle_action(AppAction::DraftCreated {
            req_id: app.open_req_id,
            title: "t".into(),
            permission_mode: None,
            result: Ok(resp),
            text: "hi".into(),
            images: None,
        });
        assert_eq!(effort_of(&app), Some(EffortLevel::Low));
        let id = app.active_session.as_ref().unwrap().session_id.clone();
        assert!(app.effort_sync[&id].in_flight.is_some());
    }

    #[tokio::test]
    async fn presses_wait_for_the_model_list() {
        let mut app = effort_app(idle_claude());
        app.models_cache.clear();
        app.handle_key(alt_i());
        app.handle_key(alt_i());
        assert_eq!(effort_of(&app), None);
        app.handle_action(AppAction::EffortModelsLoaded {
            agent: AgentType::Claude,
            result: Ok(ModelsResponse {
                agent: AgentType::Claude,
                plan: None,
                default_model: None,
                models: vec![model("m1", vec![EffortLevel::Medium, EffortLevel::Max])],
            }),
        });
        assert_eq!(effort_of(&app), Some(EffortLevel::Max));
    }

    #[test]
    fn model_picker_hides_the_default_equivalent_and_keeps_indexes() {
        let mut app = effort_app(idle_claude());
        app.modal = Some(Modal::ModelPicker(ModelPickerModal {
            loading: true,
            models: Vec::new(),
            selected: 0,
            error: None,
        }));
        app.handle_action(AppAction::ModelsLoaded(Ok(ModelsResponse {
            agent: AgentType::Claude,
            plan: None,
            models: vec![model("default", Vec::new()), model("m1", Vec::new())],
            default_model: Some(DefaultModelInfo {
                description: "Currently M1".into(),
                equivalent_value: Some("default".into()),
            }),
        })));
        let Some(Modal::ModelPicker(picker)) = &app.modal else {
            panic!("expected model picker");
        };
        let values: Vec<_> = picker.models.iter().map(|m| m.value.as_str()).collect();
        assert_eq!(values, ["", "m1"]);
        assert_eq!(picker.selected, 1);
        assert_eq!(picker.models[0].label, "Default");
        assert_eq!(
            picker.models[0].description.as_deref(),
            Some("Currently M1")
        );
    }

    #[test]
    fn keep_awake_mutation_reports_backend_error_in_banner() {
        let mut app = effort_app(idle_claude());
        let sys_with_ka = |error: Option<&str>| -> SystemMetricsResponse {
            serde_json::from_value(serde_json::json!({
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
                },
                "keepAwake": {
                    "enabled": true,
                    "active": error.is_none(),
                    "supported": true,
                    "backend": "systemd-inhibit",
                    "error": error
                }
            }))
            .unwrap()
        };

        app.settings_pending = Some(1);
        app.finish_settings_mutation(
            1,
            Ok(SettingsMutation::KeepAwake(Box::new(sys_with_ka(Some(
                "inhibit failed",
            ))))),
        );
        assert_eq!(app.status_banner, "Keep awake error: inhibit failed");

        app.settings_pending = Some(2);
        app.finish_settings_mutation(
            2,
            Ok(SettingsMutation::KeepAwake(Box::new(sys_with_ka(None)))),
        );
        assert_eq!(app.status_banner, "Settings updated");
    }
}
