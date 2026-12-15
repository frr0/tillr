use crate::client::{DaemonClient, StreamSignal};
use crate::clipboard::{ClipboardContent, copy_to_clipboard, read_clipboard, try_load_image_from_text};
use crate::protocol::*;
use chrono::Utc;
use std::collections::HashSet;
use tokio::sync::mpsc;
use tokio::task::JoinHandle;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AgentFilter {
    All,
    Agy,
    Claude,
}

impl AgentFilter {
    pub fn matches(self, agent: AgentType) -> bool {
        match self {
            AgentFilter::All => true,
            AgentFilter::Agy => agent == AgentType::Agy,
            AgentFilter::Claude => agent == AgentType::Claude,
        }
    }
}

#[derive(Debug, Clone)]
pub struct ActiveSession {
    pub session_id: String,
    pub agent: AgentType,
    pub cwd: String,
    pub conversation_id: Option<String>,
    pub title: String,
    pub status: SessionStatus,
    pub model: Option<String>,
    pub chrome: bool,
    pub last_seq: u64,
}

#[derive(Debug, Clone)]
pub struct NewChatModal {
    pub agent: AgentType,
    pub project_idx: usize,
    pub permission_idx: usize,
    pub query: String,
    pub focus_search: bool,
}

#[derive(Debug, Clone)]
pub struct ModelPickerModal {
    pub loading: bool,
    pub models: Vec<ModelOption>,
    pub error: Option<String>,
}

#[derive(Debug, Clone)]
pub struct CommandPaletteModal {
    pub query: String,
    pub selected: usize,
    pub focus_input: bool,
}

#[derive(Debug, Clone)]
pub enum Modal {
    NewChat(NewChatModal),
    ModelPicker(ModelPickerModal),
    CommandPalette(CommandPaletteModal),
    SystemDetail,
}

#[derive(Debug)]
pub enum AppAction {
    HealthLoaded(Result<HealthResponse, String>),
    ProjectsLoaded(Result<Vec<ProjectInfo>, String>),
    ConversationsLoaded(Result<Vec<ConversationSummary>, String>),
    QuotaLoaded(Result<QuotaResponse, String>),
    SystemLoaded(Result<SystemMetricsResponse, String>),
    HistoryLoaded {
        req_id: u64,
        result: Result<Vec<ChatMessage>, String>,
    },
    SessionCreated {
        req_id: u64,
        title: String,
        result: Result<CreateSessionResponse, String>,
    },
    MessageSent(Result<(), String>),
    SessionUpdated(Result<SessionSettingsResponse, String>),
    TurnCancelled(Result<bool, String>),
    ModelsLoaded(Result<ModelsResponse, String>),
    ExecFinished(Result<ExecResponse, String>),
}

pub struct HelmApp {
    pub rt: tokio::runtime::Handle,
    pub client: DaemonClient,
    pub action_tx: mpsc::UnboundedSender<AppAction>,
    pub action_rx: mpsc::UnboundedReceiver<AppAction>,
    pub stream_tx: mpsc::UnboundedSender<StreamSignal>,
    pub stream_rx: mpsc::UnboundedReceiver<StreamSignal>,
    stream_handle: Option<JoinHandle<()>>,
    pub repaint_ctx: Option<egui::Context>,

    pub daemon_online: bool,
    pub daemon_version: Option<String>,
    pub projects_root: Option<String>,
    pub launch_cwd: String,
    conversations_loaded: bool,
    auto_opened_launch_cwd: bool,
    pub status_text: String,

    pub show_sidebar: bool,
    pub sidebar_search: String,
    pub agent_filter: AgentFilter,
    pub projects: Vec<ProjectInfo>,
    pub conversations: Vec<ConversationSummary>,

    pub active_session: Option<ActiveSession>,
    pub open_req_id: u64,
    pub messages: Vec<ChatMessage>,
    pub start_new_assistant: bool,
    pub scroll_to_bottom: bool,
    pub expanded_thinking: HashSet<String>,
    pub expanded_tools: HashSet<String>,
    pub show_all_details: bool,

    pub composer: String,
    pub focus_composer: bool,
    pub pending_images: Vec<(ImageAttachment, usize)>,

    pub show_terminal: bool,
    pub terminal_cmd: String,
    pub terminal_running: bool,
    pub terminal_result: Option<ExecResponse>,
    pub terminal_error: Option<String>,
    pub focus_terminal: bool,

    pub modal: Option<Modal>,
    pub quota: Option<QuotaResponse>,
    pub system: Option<SystemMetricsResponse>,
}

impl HelmApp {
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
            repaint_ctx,
            daemon_online: false,
            daemon_version: None,
            projects_root,
            launch_cwd,
            conversations_loaded: false,
            auto_opened_launch_cwd: false,
            status_text: "Connecting to shellgui-daemon...".to_string(),
            show_sidebar: true,
            sidebar_search: String::new(),
            agent_filter: AgentFilter::All,
            projects: Vec::new(),
            conversations: Vec::new(),
            active_session: None,
            open_req_id: 0,
            messages: Vec::new(),
            start_new_assistant: true,
            scroll_to_bottom: false,
            expanded_thinking: HashSet::new(),
            expanded_tools: HashSet::new(),
            show_all_details: false,
            composer: String::new(),
            focus_composer: true,
            pending_images: Vec::new(),
            show_terminal: false,
            terminal_cmd: String::new(),
            terminal_running: false,
            terminal_result: None,
            terminal_error: None,
            focus_terminal: false,
            modal: None,
            quota: None,
            system: None,
        }
    }

    fn send_action(
        tx: &mpsc::UnboundedSender<AppAction>,
        repaint: &Option<egui::Context>,
        action: AppAction,
    ) {
        let _ = tx.send(action);
        if let Some(ctx) = repaint {
            ctx.request_repaint();
        }
    }

    pub fn start_background_pollers(&self) {
        self.fetch_health();
        self.fetch_projects();
        self.fetch_conversations();
        self.fetch_quota(false);
        self.fetch_system();

        // Periodic polling loop so UI stays fresh with zero idle busy-waiting
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        let repaint = self.repaint_ctx.clone();
        self.rt.spawn(async move {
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
                    }
                    _ = quota_tick.tick() => {
                        let res = client.get_quota(false).await.map_err(|e| e.to_string());
                        Self::send_action(&tx, &repaint, AppAction::QuotaLoaded(res));
                    }
                }
            }
        });
    }

    pub fn poll_channels(&mut self) {
        while let Ok(action) = self.action_rx.try_recv() {
            self.handle_action(action);
        }
        while let Ok(sig) = self.stream_rx.try_recv() {
            self.handle_stream_signal(sig);
        }
    }

    pub fn filtered_conversations(&self) -> Vec<&ConversationSummary> {
        let q = self.sidebar_search.trim().to_lowercase();
        self.conversations
            .iter()
            .filter(|c| self.agent_filter.matches(c.agent))
            .filter(|c| {
                q.is_empty()
                    || c.title.to_lowercase().contains(&q)
                    || c.cwd.to_lowercase().contains(&q)
            })
            .collect()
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

    pub fn fetch_system(&self) {
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        let repaint = self.repaint_ctx.clone();
        self.rt.spawn(async move {
            let res = client.get_system().await.map_err(|e| e.to_string());
            Self::send_action(&tx, &repaint, AppAction::SystemLoaded(res));
        });
    }

    pub fn open_conversation(&mut self, conv: &ConversationSummary) {
        self.open_req_id = self.open_req_id.wrapping_add(1);
        let req_id = self.open_req_id;
        if let Some(handle) = self.stream_handle.take() {
            handle.abort();
        }
        self.active_session = None;
        self.messages.clear();
        self.expanded_thinking.clear();
        self.expanded_tools.clear();
        self.start_new_assistant = true;
        self.scroll_to_bottom = true;
        self.status_text = format!("Opening {} ({})...", conv.title, conv.agent.label());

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
            Self::send_action(&tx, &repaint, AppAction::HistoryLoaded { req_id, result: res });
        });

        let client2 = self.client.clone();
        let tx2 = self.action_tx.clone();
        let repaint2 = self.repaint_ctx.clone();
        let title = conv.title.clone();
        let req = CreateSessionRequest {
            agent: conv.agent,
            cwd: conv.cwd.clone(),
            conversation_id: Some(conv.id.clone()),
            permission_mode: None,
            model: None,
        };
        self.rt.spawn(async move {
            let res = client2.create_session(&req).await.map_err(|e| e.to_string());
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

    pub fn create_new_session(
        &mut self,
        agent: AgentType,
        cwd: String,
        permission_mode: Option<ClaudePermissionMode>,
    ) {
        self.open_req_id = self.open_req_id.wrapping_add(1);
        let req_id = self.open_req_id;
        if let Some(handle) = self.stream_handle.take() {
            handle.abort();
        }
        self.active_session = None;
        self.messages.clear();
        self.expanded_thinking.clear();
        self.expanded_tools.clear();
        self.start_new_assistant = true;
        self.scroll_to_bottom = true;
        self.status_text = format!("Starting new {} session...", agent.label());

        let project_name = std::path::Path::new(&cwd)
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("new chat")
            .to_string();

        let client = self.client.clone();
        let tx = self.action_tx.clone();
        let repaint = self.repaint_ctx.clone();
        let req = CreateSessionRequest {
            agent,
            cwd,
            conversation_id: None,
            permission_mode: if agent == AgentType::Claude {
                permission_mode
            } else {
                None
            },
            model: None,
        };
        self.rt.spawn(async move {
            let res = client.create_session(&req).await.map_err(|e| e.to_string());
            Self::send_action(
                &tx,
                &repaint,
                AppAction::SessionCreated {
                    req_id,
                    title: format!("New ({project_name})"),
                    result: res,
                },
            );
        });
    }

    pub fn open_new_chat_modal(&mut self) {
        let target_cwd = self.active_cwd();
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
        let default_agent = self
            .active_session
            .as_ref()
            .map(|s| s.agent)
            .unwrap_or(AgentType::Agy);
        self.modal = Some(Modal::NewChat(NewChatModal {
            agent: default_agent,
            project_idx: default_idx,
            permission_idx: 0,
            query: String::new(),
            focus_search: true,
        }));
    }

    pub fn open_command_palette(&mut self) {
        self.modal = Some(Modal::CommandPalette(CommandPaletteModal {
            query: String::new(),
            selected: 0,
            focus_input: true,
        }));
    }

    pub fn open_model_picker(&mut self) {
        let Some(ref session) = self.active_session else {
            self.status_text = "Open or create a session first".to_string();
            return;
        };
        let agent = session.agent;
        self.modal = Some(Modal::ModelPicker(ModelPickerModal {
            loading: true,
            models: Vec::new(),
            error: None,
        }));
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        let repaint = self.repaint_ctx.clone();
        self.rt.spawn(async move {
            let res = client.get_models(agent).await.map_err(|e| e.to_string());
            Self::send_action(&tx, &repaint, AppAction::ModelsLoaded(res));
        });
    }

    pub fn apply_model(&mut self, model: String) {
        let Some(ref session) = self.active_session else {
            return;
        };
        let session_id = session.session_id.clone();
        self.status_text = format!("Switching model to {model}...");
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        let repaint = self.repaint_ctx.clone();
        self.rt.spawn(async move {
            let res = client
                .update_session(
                    &session_id,
                    &UpdateSessionRequest {
                        model: Some(model),
                        chrome: None,
                    },
                )
                .await
                .map_err(|e| e.to_string());
            Self::send_action(&tx, &repaint, AppAction::SessionUpdated(res));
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
                        model: None,
                        chrome: Some(next),
                    },
                )
                .await
                .map_err(|e| e.to_string());
            Self::send_action(&tx, &repaint, AppAction::SessionUpdated(res));
        });
    }

    pub fn send_composer(&mut self) {
        let text = self.composer.trim().to_string();
        if text.is_empty() && self.pending_images.is_empty() {
            return;
        }
        self.composer.clear();
        let images: Vec<ImageAttachment> = self
            .pending_images
            .drain(..)
            .map(|(img, _)| img)
            .collect();
        let images_opt = if images.is_empty() { None } else { Some(images) };
        self.send_text_and_images(text, images_opt);
    }

    pub fn send_text_and_images(&mut self, text: String, images: Option<Vec<ImageAttachment>>) {
        let Some(ref mut session) = self.active_session else {
            self.status_text = "Select or create a session first (Ctrl+N)".to_string();
            return;
        };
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
            question_options: None,
            created_at: Utc::now().to_rfc3339(),
        });
        self.start_new_assistant = true;
        session.status = SessionStatus::Running;
        self.scroll_to_bottom = true;
        self.status_text = "Agent running...".to_string();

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

    pub fn run_terminal_command(&mut self) {
        let cmd = self.terminal_cmd.trim().to_string();
        if cmd.is_empty() || self.terminal_running {
            return;
        }
        self.terminal_running = true;
        self.terminal_error = None;
        let cwd = self.active_cwd();
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        let repaint = self.repaint_ctx.clone();
        self.rt.spawn(async move {
            let res = client
                .exec_command(cwd, cmd)
                .await
                .map_err(|e| e.to_string());
            Self::send_action(&tx, &repaint, AppAction::ExecFinished(res));
        });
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

    fn connect_stream(&mut self, session_id: String, since_seq: u64) {
        if let Some(handle) = self.stream_handle.take() {
            handle.abort();
        }
        self.stream_handle = Some(self.client.spawn_stream(
            &self.rt,
            session_id,
            since_seq,
            self.stream_tx.clone(),
            self.repaint_ctx.clone(),
        ));
    }

    fn find_launch_conversation(&self) -> Option<ConversationSummary> {
        let target = normalize_path(&self.launch_cwd);
        if target.is_empty() {
            return None;
        }
        if let Some(c) = self
            .conversations
            .iter()
            .find(|c| normalize_path(&c.cwd) == target)
        {
            return Some(c.clone());
        }
        let mut best: Option<(&ConversationSummary, usize)> = None;
        for conv in &self.conversations {
            let conv_norm = normalize_path(&conv.cwd);
            if !conv_norm.is_empty() && is_same_or_subpath(&target, &conv_norm) {
                let len = conv_norm.len();
                if best.map(|(_, bl)| len > bl).unwrap_or(true) {
                    best = Some((conv, len));
                }
            }
        }
        best.map(|(c, _)| c.clone())
    }

    fn try_auto_open_launch_cwd(&mut self) {
        if self.auto_opened_launch_cwd || self.active_session.is_some() || self.open_req_id > 0 {
            return;
        }
        if self.launch_cwd.is_empty() {
            self.auto_opened_launch_cwd = true;
            return;
        }
        if let Some(conv) = self.find_launch_conversation() {
            self.auto_opened_launch_cwd = true;
            self.open_conversation(&conv);
            return;
        }
        let Some(ref root) = self.projects_root else {
            return;
        };
        self.auto_opened_launch_cwd = true;
        let canonical_root = std::fs::canonicalize(root)
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_else(|_| root.clone());
        if is_strict_subpath(&self.launch_cwd, &canonical_root) {
            self.create_new_session(AgentType::Agy, self.launch_cwd.clone(), None);
        }
    }

    pub fn handle_action(&mut self, action: AppAction) {
        match action {
            AppAction::HealthLoaded(Ok(h)) => {
                self.daemon_online = h.ok;
                self.daemon_version = Some(h.version);
                self.projects_root = Some(h.projects_root);
                self.status_text = format!("Connected to {}", self.client.base_url());
                if self.conversations_loaded {
                    self.try_auto_open_launch_cwd();
                }
            }
            AppAction::HealthLoaded(Err(err)) => {
                self.daemon_online = false;
                self.status_text = format!("Daemon unreachable: {err}");
            }
            AppAction::ProjectsLoaded(Ok(projects)) => {
                self.projects = projects;
            }
            AppAction::ProjectsLoaded(Err(err)) => {
                self.status_text = format!("Projects error: {err}");
            }
            AppAction::ConversationsLoaded(Ok(convs)) => {
                self.conversations = convs;
                self.conversations_loaded = true;
                self.try_auto_open_launch_cwd();
            }
            AppAction::ConversationsLoaded(Err(err)) => {
                self.status_text = format!("Conversations error: {err}");
            }
            AppAction::QuotaLoaded(Ok(q)) => {
                self.quota = Some(q);
            }
            AppAction::QuotaLoaded(Err(_)) => {}
            AppAction::SystemLoaded(Ok(sys)) => {
                self.system = Some(sys);
            }
            AppAction::SystemLoaded(Err(_)) => {}
            AppAction::HistoryLoaded { req_id, result } => {
                if req_id != self.open_req_id {
                    return;
                }
                match result {
                    Ok(msgs) => {
                        if self.messages.is_empty() {
                            self.messages = msgs;
                            self.start_new_assistant = true;
                            self.scroll_to_bottom = true;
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
                        }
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
                match result {
                    Ok(resp) => {
                        let since_seq = resp.resume_from_seq.unwrap_or(0);
                        let session_id = resp.session_id.clone();
                        self.active_session = Some(ActiveSession {
                            session_id: resp.session_id,
                            agent: resp.agent,
                            cwd: resp.cwd,
                            conversation_id: resp.conversation_id,
                            title,
                            status: resp.status,
                            model: resp.model,
                            chrome: resp.chrome.unwrap_or(false),
                            last_seq: since_seq,
                        });
                        self.connect_stream(session_id, since_seq);
                        self.focus_composer = true;
                        self.status_text = "Ready".to_string();
                    }
                    Err(err) => self.status_text = format!("Failed to open session: {err}"),
                }
            }
            AppAction::MessageSent(Ok(())) => {
                self.status_text = "Agent running...".to_string();
            }
            AppAction::MessageSent(Err(err)) => {
                if let Some(ref mut s) = self.active_session {
                    s.status = SessionStatus::Idle;
                }
                self.status_text = format!("Send failed: {err}");
            }
            AppAction::SessionUpdated(Ok(settings)) => {
                if let Some(ref mut s) = self.active_session {
                    s.model = settings.model;
                    s.chrome = settings.chrome;
                }
                self.status_text = "Session updated".to_string();
            }
            AppAction::SessionUpdated(Err(err)) => {
                self.status_text = format!("Update failed: {err}");
            }
            AppAction::TurnCancelled(Ok(cancelled)) => {
                self.status_text = if cancelled {
                    "Turn cancelled".to_string()
                } else {
                    "No active turn".to_string()
                };
            }
            AppAction::TurnCancelled(Err(err)) => {
                self.status_text = format!("Cancel failed: {err}");
            }
            AppAction::ModelsLoaded(res) => {
                if let Some(Modal::ModelPicker(ref mut picker)) = self.modal {
                    picker.loading = false;
                    match res {
                        Ok(data) => picker.models = data.models,
                        Err(err) => picker.error = Some(err),
                    }
                }
            }
            AppAction::ExecFinished(res) => {
                self.terminal_running = false;
                match res {
                    Ok(out) => {
                        self.terminal_result = Some(out);
                        self.terminal_error = None;
                    }
                    Err(err) => self.terminal_error = Some(err),
                }
            }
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
                let refresh_convs = apply_stream_event(
                    &mut self.messages,
                    self.active_session.as_mut(),
                    &mut self.start_new_assistant,
                    &event,
                );
                self.scroll_to_bottom = true;
                if let StreamEventPayload::Error { ref message } = event.event {
                    self.status_text = format!("Agent error: {message}");
                }
                if refresh_convs {
                    self.status_text = "Ready".to_string();
                    self.fetch_conversations();
                    self.fetch_quota(true);
                }
            }
            StreamSignal::Disconnected { session_id, reason } => {
                let is_active = self
                    .active_session
                    .as_ref()
                    .map(|s| s.session_id == session_id)
                    .unwrap_or(false);
                if is_active {
                    self.status_text = format!("Stream disconnected: {reason}");
                }
            }
        }
    }
}

pub fn normalize_path(p: &str) -> String {
    let trimmed = p.trim();
    if trimmed == "/" {
        return "/".to_string();
    }
    trimmed.trim_end_matches('/').to_string()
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
    if p == "/" {
        return c.starts_with('/');
    }
    c.starts_with(&format!("{p}/"))
}

pub fn is_strict_subpath(child: &str, parent: &str) -> bool {
    let c = normalize_path(child);
    let p = normalize_path(parent);
    if p.is_empty() || c.is_empty() || c == p {
        return false;
    }
    if p == "/" {
        return c.starts_with('/');
    }
    c.starts_with(&format!("{p}/"))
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
                question_options: None,
                created_at: ts.to_string(),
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
        StreamEventPayload::UserMessage { text, images } => {
            *start_new_assistant = true;
            let ev_norm = normalize_user_text_for_dedup(text);
            let already_last = messages
                .last()
                .map(|m| m.role == MessageRole::User && normalize_user_text_for_dedup(&m.text) == ev_norm)
                .unwrap_or(false);
            if already_last {
                return false;
            }
            let mid_turn_partial = messages.len() >= 2
                && messages.last().map(|m| m.role == MessageRole::Assistant).unwrap_or(false)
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
                question_options: None,
                created_at: ev.timestamp.clone(),
            });
            false
        }
        StreamEventPayload::TextDelta { text } => {
            let msg = ensure_assistant_message(messages, start_new_assistant, &ev.timestamp);
            msg.text.push_str(text);
            false
        }
        StreamEventPayload::ThinkingDelta { text } => {
            let msg = ensure_assistant_message(messages, start_new_assistant, &ev.timestamp);
            msg.thinking.get_or_insert_with(String::new).push_str(text);
            false
        }
        StreamEventPayload::ToolUse { id, name, input } => {
            let msg = ensure_assistant_message(messages, start_new_assistant, &ev.timestamp);
            let tools = msg.tool_calls.get_or_insert_with(Vec::new);
            if !tools.iter().any(|t| t.id == *id) {
                tools.push(ToolCallBlock {
                    id: id.clone(),
                    name: name.clone(),
                    input: input.clone(),
                    output: None,
                    status: ToolStatus::Running,
                });
            }
            false
        }
        StreamEventPayload::ToolResult {
            id,
            output,
            is_error,
        } => {
            let msg = ensure_assistant_message(messages, start_new_assistant, &ev.timestamp);
            let tools = msg.tool_calls.get_or_insert_with(Vec::new);
            if let Some(tool) = tools.iter_mut().find(|t| t.id == *id) {
                tool.output = Some(output.clone());
                tool.status = if is_error.unwrap_or(false) {
                    ToolStatus::Error
                } else {
                    ToolStatus::Done
                };
            }
            false
        }
        StreamEventPayload::QuestionOptions { options } => {
            let msg = ensure_assistant_message(messages, start_new_assistant, &ev.timestamp);
            msg.question_options = Some(options.clone());
            false
        }
        StreamEventPayload::TurnComplete {
            conversation_id, ..
        } => {
            *start_new_assistant = true;
            if let Some(s) = session {
                s.status = SessionStatus::Idle;
                if let Some(cid) = conversation_id {
                    s.conversation_id = Some(cid.clone());
                }
            }
            true
        }
        StreamEventPayload::Error { message } => {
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
            false
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn auto_opens_matching_conversation_for_launch_cwd() {
        let cfg = crate::config::AppConfig {
            base_url: "http://127.0.0.1:7890".into(),
            auth_token: "test".into(),
            projects_root: Some("/home/francesco/Progetti".into()),
        };
        let client = DaemonClient::new(&cfg).unwrap();
        let mut app = HelmApp::new(
            tokio::runtime::Handle::current(),
            client,
            "/home/francesco/Progetti/shellgui/desktop".into(),
            Some("/home/francesco/Progetti".into()),
            None,
        );
        app.handle_action(AppAction::ConversationsLoaded(Ok(vec![
            ConversationSummary {
                id: "c1".into(),
                agent: AgentType::Agy,
                title: "ShellGUI desktop".into(),
                cwd: "/home/francesco/Progetti/shellgui".into(),
                updated_at: "2026-12-15T09:00:00Z".into(),
                running: false,
            },
        ])));
        assert_eq!(app.open_req_id, 1);
        assert!(app.status_text.contains("ShellGUI desktop"));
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
                question_options: None,
                created_at: String::new(),
            },
            ChatMessage {
                id: "a1".into(),
                role: MessageRole::Assistant,
                text: "partial".into(),
                images: None,
                thinking: None,
                tool_calls: None,
                question_options: None,
                created_at: String::new(),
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
}
