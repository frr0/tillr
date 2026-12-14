use crate::client::{DaemonClient, StreamSignal};
use crate::clipboard::{
    ClipboardContent, copy_to_clipboard, extract_last_code_block, read_clipboard,
    try_load_image_from_text,
};
use crate::protocol::*;
use chrono::Utc;
use crossterm::event::{KeyCode, KeyEvent, KeyModifiers, MouseButton, MouseEvent, MouseEventKind};
use ratatui::layout::{Position, Rect};
use tokio::sync::mpsc;
use tokio::task::JoinHandle;

#[derive(Debug, Clone, Default)]
pub struct LayoutAreas {
    pub header: Rect,
    pub sidebar: Rect,
    pub session_bar: Rect,
    pub chat: Rect,
    pub composer: Rect,
    pub modal: Option<Rect>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Focus {
    Sidebar,
    Chat,
    Composer,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ComposerMode {
    Normal,
    Insert,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AgentFilter {
    All,
    Agy,
    Claude,
}

impl AgentFilter {
    pub fn next(self) -> Self {
        match self {
            AgentFilter::All => AgentFilter::Agy,
            AgentFilter::Agy => AgentFilter::Claude,
            AgentFilter::Claude => AgentFilter::All,
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            AgentFilter::All => "All",
            AgentFilter::Agy => "agy",
            AgentFilter::Claude => "claude",
        }
    }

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
}

#[derive(Debug, Clone)]
pub struct ModelPickerModal {
    pub loading: bool,
    pub models: Vec<ModelOption>,
    pub selected: usize,
    pub error: Option<String>,
}

#[derive(Debug, Clone)]
pub struct QuickTerminalModal {
    pub command: String,
    pub running: bool,
    pub result: Option<ExecResponse>,
    pub error: Option<String>,
}

#[derive(Debug, Clone)]
pub enum Modal {
    NewChat(NewChatModal),
    ModelPicker(ModelPickerModal),
    QuickTerminal(QuickTerminalModal),
    SystemDetail,
    Help,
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

pub struct App {
    pub client: DaemonClient,
    pub action_tx: mpsc::UnboundedSender<AppAction>,
    pub stream_tx: mpsc::UnboundedSender<StreamSignal>,
    stream_handle: Option<JoinHandle<()>>,

    pub should_quit: bool,
    pub mouse_captured: bool,
    pub show_sidebar: bool,
    pub focus: Focus,
    pub modal: Option<Modal>,

    pub daemon_online: bool,
    pub daemon_version: Option<String>,
    pub projects_root: Option<String>,
    pub status_banner: String,

    pub projects: Vec<ProjectInfo>,
    pub conversations: Vec<ConversationSummary>,
    pub agent_filter: AgentFilter,
    pub selected_conv_idx: usize,
    pub sidebar_offset: usize,

    pub active_session: Option<ActiveSession>,
    pub open_req_id: u64,
    pub messages: Vec<ChatMessage>,
    pub start_new_assistant: bool,
    pub chat_scroll: usize,
    pub chat_max_scroll: usize,
    pub auto_scroll: bool,
    pub show_details: bool,

    pub composer: String,
    pub composer_cursor: usize,
    pub composer_mode: ComposerMode,
    pub pending_images: Vec<(ImageAttachment, usize)>,

    pub search_query: String,
    pub searching: bool,
    pending_key: Option<char>,

    pub layout: LayoutAreas,

    pub quota: Option<QuotaResponse>,
    pub system: Option<SystemMetricsResponse>,
}

impl App {
    pub fn new(
        client: DaemonClient,
        action_tx: mpsc::UnboundedSender<AppAction>,
        stream_tx: mpsc::UnboundedSender<StreamSignal>,
    ) -> Self {
        Self {
            client,
            action_tx,
            stream_tx,
            stream_handle: None,
            should_quit: false,
            mouse_captured: true,
            show_sidebar: true,
            focus: Focus::Sidebar,
            modal: None,
            daemon_online: false,
            daemon_version: None,
            projects_root: None,
            status_banner: "Connecting to shellgui-daemon...".to_string(),
            projects: Vec::new(),
            conversations: Vec::new(),
            agent_filter: AgentFilter::All,
            selected_conv_idx: 0,
            sidebar_offset: 0,
            active_session: None,
            open_req_id: 0,
            messages: Vec::new(),
            start_new_assistant: true,
            chat_scroll: 0,
            chat_max_scroll: 0,
            auto_scroll: true,
            show_details: false,
            composer: String::new(),
            composer_cursor: 0,
            composer_mode: ComposerMode::Insert,
            pending_images: Vec::new(),
            search_query: String::new(),
            searching: false,
            pending_key: None,
            layout: LayoutAreas::default(),
            quota: None,
            system: None,
        }
    }

    pub fn filtered_conversations(&self) -> Vec<&ConversationSummary> {
        let q = self.search_query.trim().to_lowercase();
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

    pub fn active_cwd(&self) -> String {
        if let Some(ref s) = self.active_session {
            return s.cwd.clone();
        }
        if let Some(p) = self.projects.first() {
            return p.path.clone();
        }
        self.projects_root
            .clone()
            .unwrap_or_else(|| ".".to_string())
    }

    pub fn latest_question_options(&self) -> Option<&[QuestionOption]> {
        self.messages
            .last()
            .filter(|m| m.role == MessageRole::Assistant)
            .and_then(|m| m.question_options.as_deref())
            .filter(|opts| !opts.is_empty())
    }

    pub fn fetch_initial_data(&self) {
        self.fetch_health();
        self.fetch_projects();
        self.fetch_conversations();
        self.fetch_quota(false);
        self.fetch_system();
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

    pub fn open_selected_conversation(&mut self) {
        let filtered = self.filtered_conversations();
        let Some(conv) = filtered.get(self.selected_conv_idx).cloned().cloned() else {
            return;
        };

        self.open_req_id = self.open_req_id.wrapping_add(1);
        let req_id = self.open_req_id;
        if let Some(handle) = self.stream_handle.take() {
            handle.abort();
        }
        self.active_session = None;
        self.messages.clear();
        self.start_new_assistant = true;
        self.auto_scroll = true;
        self.chat_scroll = 0;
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
            let _ = tx.send(AppAction::HistoryLoaded { req_id, result: res });
        });

        let client2 = self.client.clone();
        let tx2 = self.action_tx.clone();
        let title = conv.title.clone();
        let req = CreateSessionRequest {
            agent: conv.agent,
            cwd: conv.cwd.clone(),
            conversation_id: Some(conv.id.clone()),
            permission_mode: None,
            model: None,
        };
        tokio::spawn(async move {
            let res = client2.create_session(&req).await.map_err(|e| e.to_string());
            let _ = tx2.send(AppAction::SessionCreated {
                req_id,
                title,
                result: res,
            });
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
        self.start_new_assistant = true;
        self.auto_scroll = true;
        self.chat_scroll = 0;
        self.status_banner = format!("Starting new {} session...", agent.label());

        let project_name = std::path::Path::new(&cwd)
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("new chat")
            .to_string();

        let client = self.client.clone();
        let tx = self.action_tx.clone();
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
        tokio::spawn(async move {
            let res = client.create_session(&req).await.map_err(|e| e.to_string());
            let _ = tx.send(AppAction::SessionCreated {
                req_id,
                title: format!("New ({project_name})"),
                result: res,
            });
        });
    }

    pub fn send_composer_message(&mut self) {
        let text = self.composer.trim().to_string();
        if text.is_empty() && self.pending_images.is_empty() {
            return;
        }
        self.composer.clear();
        self.composer_cursor = 0;
        let images: Vec<ImageAttachment> = self
            .pending_images
            .drain(..)
            .map(|(img, _)| img)
            .collect();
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
            self.status_banner = "Select or create a session first (press 'n')".to_string();
            return;
        };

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
            question_options: None,
            created_at: Utc::now().to_rfc3339(),
        });
        self.start_new_assistant = true;
        session.status = SessionStatus::Running;
        self.auto_scroll = true;
        self.status_banner = "Sending message...".to_string();

        let session_id = session.session_id.clone();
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

    pub fn attach_image(&mut self, attachment: ImageAttachment, bytes_len: usize) {
        if self.pending_images.len() >= 10 {
            self.status_banner = "Max 10 images per message".to_string();
            return;
        }
        let kb = (bytes_len as f64 / 1024.0).max(0.1);
        self.status_banner = format!("Attached {} ({:.1} KB)", attachment.name, kb);
        self.pending_images.push((attachment, bytes_len));
        self.focus = Focus::Composer;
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
                if self.focus == Focus::Composer && self.composer_mode == ComposerMode::Insert {
                    for c in text.chars() {
                        self.insert_composer_char(c);
                    }
                } else {
                    self.status_banner =
                        "Clipboard has text (focus Composer in INSERT mode to paste text)".to_string();
                }
            }
            Err(err) => {
                self.status_banner = format!("Clipboard: {err}");
            }
        }
    }

    pub fn handle_paste(&mut self, text: String) {
        if self.modal.is_some() {
            return;
        }
        if let Some((attachment, bytes_len)) = try_load_image_from_text(&text) {
            self.attach_image(attachment, bytes_len);
            return;
        }
        if self.focus == Focus::Composer {
            self.composer_mode = ComposerMode::Insert;
            for c in text.chars() {
                self.insert_composer_char(c);
            }
        }
    }

    pub fn cancel_active_turn(&mut self) {
        let Some(ref session) = self.active_session else {
            return;
        };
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
        let session_id = session.session_id.clone();
        self.status_banner = format!("Updating Chrome setting -> {}...", next);
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        tokio::spawn(async move {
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
            let _ = tx.send(AppAction::SessionUpdated(res));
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

    pub fn open_model_picker(&mut self) {
        let Some(ref session) = self.active_session else {
            self.status_banner = "Open or create a session first".to_string();
            return;
        };
        let agent = session.agent;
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

    fn connect_stream(&mut self, session_id: String, since_seq: u64) {
        if let Some(handle) = self.stream_handle.take() {
            handle.abort();
        }
        self.stream_handle = Some(self.client.spawn_stream(
            session_id,
            since_seq,
            self.stream_tx.clone(),
        ));
    }

    pub fn handle_action(&mut self, action: AppAction) {
        match action {
            AppAction::HealthLoaded(Ok(h)) => {
                self.daemon_online = h.ok;
                self.daemon_version = Some(h.version);
                self.projects_root = Some(h.projects_root);
                self.status_banner = format!("Connected to {}", self.client.base_url());
            }
            AppAction::HealthLoaded(Err(err)) => {
                self.daemon_online = false;
                self.status_banner = format!("Daemon unreachable: {err}");
            }
            AppAction::ProjectsLoaded(Ok(projects)) => {
                self.projects = projects;
            }
            AppAction::ProjectsLoaded(Err(err)) => {
                self.status_banner = format!("Projects error: {err}");
            }
            AppAction::ConversationsLoaded(Ok(convs)) => {
                self.conversations = convs;
                let max_idx = self.filtered_conversations().len().saturating_sub(1);
                if self.selected_conv_idx > max_idx {
                    self.selected_conv_idx = max_idx;
                }
            }
            AppAction::ConversationsLoaded(Err(err)) => {
                self.status_banner = format!("Conversations error: {err}");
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
                    }
                    Err(err) => {
                        self.status_banner = format!("History error: {err}");
                    }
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
                        self.focus = Focus::Composer;
                        self.composer_mode = ComposerMode::Insert;
                        self.status_banner = "Session ready".to_string();
                    }
                    Err(err) => {
                        self.status_banner = format!("Failed to open session: {err}");
                    }
                }
            }
            AppAction::MessageSent(Ok(())) => {
                self.status_banner = "Agent running...".to_string();
            }
            AppAction::MessageSent(Err(err)) => {
                if let Some(ref mut s) = self.active_session {
                    s.status = SessionStatus::Idle;
                }
                self.status_banner = format!("Send failed: {err}");
            }
            AppAction::SessionUpdated(Ok(settings)) => {
                if let Some(ref mut s) = self.active_session {
                    s.model = settings.model;
                    s.chrome = settings.chrome;
                }
                self.status_banner = "Session settings updated".to_string();
            }
            AppAction::SessionUpdated(Err(err)) => {
                self.status_banner = format!("Update failed: {err}");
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
            AppAction::ModelsLoaded(res) => {
                if let Some(Modal::ModelPicker(ref mut picker)) = self.modal {
                    picker.loading = false;
                    match res {
                        Ok(data) => {
                            let current = self
                                .active_session
                                .as_ref()
                                .and_then(|s| s.model.as_deref());
                            if let Some(cur) = current
                                && let Some(pos) = data.models.iter().position(|m| m.value == cur)
                            {
                                picker.selected = pos;
                            }
                            picker.models = data.models;
                        }
                        Err(err) => {
                            picker.error = Some(err);
                        }
                    }
                }
            }
            AppAction::ExecFinished(res) => {
                if let Some(Modal::QuickTerminal(ref mut term)) = self.modal {
                    term.running = false;
                    match res {
                        Ok(out) => {
                            term.result = Some(out);
                            term.error = None;
                        }
                        Err(err) => {
                            term.error = Some(err);
                        }
                    }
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
                self.auto_scroll = true;
                if let StreamEventPayload::Error { ref message } = event.event {
                    self.status_banner = format!("Agent error: {message}");
                }
                if refresh_convs {
                    self.status_banner = "Turn complete".to_string();
                    self.fetch_conversations();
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
                }
            }
        }
    }

    pub fn handle_mouse(&mut self, mouse: MouseEvent) {
        let pos = Position::new(mouse.column, mouse.row);

        // If a modal is open, handle click-outside to close and scroll inside modal
        if self.modal.is_some() {
            match mouse.kind {
                MouseEventKind::Down(MouseButton::Left) => {
                    if let Some(modal_rect) = self.layout.modal
                        && !modal_rect.contains(pos)
                    {
                        self.modal = None;
                    }
                }
                MouseEventKind::ScrollDown => match self.modal {
                    Some(Modal::NewChat(ref mut m)) if !self.projects.is_empty() => {
                        m.project_idx = (m.project_idx + 1).min(self.projects.len() - 1);
                    }
                    Some(Modal::ModelPicker(ref mut p)) if !p.models.is_empty() => {
                        p.selected = (p.selected + 1).min(p.models.len() - 1);
                    }
                    _ => {}
                },
                MouseEventKind::ScrollUp => match self.modal {
                    Some(Modal::NewChat(ref mut m)) => {
                        m.project_idx = m.project_idx.saturating_sub(1);
                    }
                    Some(Modal::ModelPicker(ref mut p)) => {
                        p.selected = p.selected.saturating_sub(1);
                    }
                    _ => {}
                },
                _ => {}
            }
            return;
        }

        match mouse.kind {
            MouseEventKind::Down(MouseButton::Left) => {
                if self.layout.header.contains(pos) {
                    self.fetch_system();
                    self.modal = Some(Modal::SystemDetail);
                } else if self.layout.sidebar.contains(pos) {
                    self.focus = Focus::Sidebar;
                    let inner_top = self.layout.sidebar.y.saturating_add(1);
                    let inner_bottom = self
                        .layout
                        .sidebar
                        .y
                        .saturating_add(self.layout.sidebar.height.saturating_sub(1));
                    if mouse.row >= inner_top && mouse.row < inner_bottom {
                        let rel_row = (mouse.row - inner_top) as usize;
                        // Each conversation item takes 2 rows in the sidebar list
                        let idx = self.sidebar_offset + (rel_row / 2);
                        let len = self.filtered_conversations().len();
                        if idx < len {
                            self.selected_conv_idx = idx;
                            self.open_selected_conversation();
                        }
                    }
                } else if self.layout.session_bar.contains(pos) {
                    if self.active_session.is_some() {
                        self.open_model_picker();
                    }
                } else if self.layout.chat.contains(pos) {
                    self.focus = Focus::Chat;
                } else if self.layout.composer.contains(pos) {
                    self.focus = Focus::Composer;
                    self.composer_mode = ComposerMode::Insert;
                    self.composer_cursor = self.composer.chars().count();
                }
            }
            MouseEventKind::ScrollDown => {
                if self.layout.sidebar.contains(pos) {
                    let len = self.filtered_conversations().len();
                    if len > 0 {
                        self.selected_conv_idx = (self.selected_conv_idx + 1).min(len - 1);
                    }
                } else if self.layout.chat.contains(pos) {
                    self.chat_scroll = self.chat_scroll.saturating_add(3).min(self.chat_max_scroll);
                    self.auto_scroll = self.chat_scroll >= self.chat_max_scroll;
                }
            }
            MouseEventKind::ScrollUp => {
                if self.layout.sidebar.contains(pos) {
                    self.selected_conv_idx = self.selected_conv_idx.saturating_sub(1);
                } else if self.layout.chat.contains(pos) {
                    self.auto_scroll = false;
                    self.chat_scroll = self.chat_scroll.saturating_sub(3);
                }
            }
            _ => {}
        }
    }

    pub fn handle_key(&mut self, key: KeyEvent) {
        // Global Ctrl+C: cancel active turn if running, otherwise quit
        if key.modifiers.contains(KeyModifiers::CONTROL) && key.code == KeyCode::Char('c') {
            self.pending_key = None;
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

        if self.modal.is_some() {
            self.pending_key = None;
            self.handle_modal_key(key);
            return;
        }

        // Global Ctrl+V: paste image from clipboard (or text if in Composer INSERT mode)
        if key.modifiers.contains(KeyModifiers::CONTROL) && key.code == KeyCode::Char('v') {
            self.paste_from_clipboard();
            return;
        }

        if self.searching {
            self.handle_search_key(key);
            return;
        }

        // Vim window-switch chord: Ctrl+w followed by h/j/k/l/w
        if self.pending_key == Some('w') {
            self.pending_key = None;
            match key.code {
                KeyCode::Char('h') | KeyCode::Left => self.focus = Focus::Sidebar,
                KeyCode::Char('l') | KeyCode::Right => self.focus = Focus::Chat,
                KeyCode::Char('j') | KeyCode::Down => {
                    self.focus = Focus::Composer;
                    self.composer_mode = ComposerMode::Normal;
                }
                KeyCode::Char('k') | KeyCode::Up => self.focus = Focus::Chat,
                KeyCode::Char('w') => {
                    self.focus = match self.focus {
                        Focus::Sidebar => Focus::Chat,
                        Focus::Chat => Focus::Composer,
                        Focus::Composer => Focus::Sidebar,
                    };
                }
                _ => {}
            }
            return;
        }

        if key.modifiers.contains(KeyModifiers::CONTROL)
            && key.code == KeyCode::Char('w')
            && !(self.focus == Focus::Composer && self.composer_mode == ComposerMode::Insert)
        {
            self.pending_key = Some('w');
            return;
        }

        if self.focus == Focus::Composer {
            self.handle_composer_key(key);
            return;
        }

        // Handle pending 'g' chord (gg -> jump to top)
        if self.pending_key == Some('g') {
            self.pending_key = None;
            if key.code == KeyCode::Char('g') {
                match self.focus {
                    Focus::Sidebar => self.selected_conv_idx = 0,
                    Focus::Chat => {
                        self.auto_scroll = false;
                        self.chat_scroll = 0;
                    }
                    Focus::Composer => {}
                }
                return;
            }
        }

        match (key.code, key.modifiers) {
            (KeyCode::Char('q'), KeyModifiers::NONE) => self.should_quit = true,
            (KeyCode::Char('?'), _) => self.modal = Some(Modal::Help),
            (KeyCode::Tab, _) => {
                self.focus = match self.focus {
                    Focus::Sidebar => Focus::Chat,
                    Focus::Chat => Focus::Composer,
                    Focus::Composer => {
                        if self.show_sidebar {
                            Focus::Sidebar
                        } else {
                            Focus::Chat
                        }
                    }
                };
            }
            (KeyCode::BackTab, _) => {
                self.focus = match self.focus {
                    Focus::Sidebar => Focus::Composer,
                    Focus::Chat => {
                        if self.show_sidebar {
                            Focus::Sidebar
                        } else {
                            Focus::Composer
                        }
                    }
                    Focus::Composer => Focus::Chat,
                };
            }
            (KeyCode::Char('b'), KeyModifiers::NONE) => {
                self.show_sidebar = !self.show_sidebar;
                if self.show_sidebar {
                    self.focus = Focus::Sidebar;
                } else if self.focus == Focus::Sidebar {
                    self.focus = Focus::Chat;
                }
            }
            // Vim insert-mode entry into Composer
            (KeyCode::Char('i'), KeyModifiers::NONE) => {
                self.focus = Focus::Composer;
                self.composer_mode = ComposerMode::Insert;
            }
            (KeyCode::Char('a'), KeyModifiers::NONE) => {
                self.focus = Focus::Composer;
                self.composer_mode = ComposerMode::Insert;
                let len = self.composer.chars().count();
                self.composer_cursor = (self.composer_cursor + 1).min(len);
            }
            (KeyCode::Char('I'), _) => {
                self.focus = Focus::Composer;
                self.composer_mode = ComposerMode::Insert;
                self.composer_cursor = 0;
            }
            (KeyCode::Char('A'), _) => {
                self.focus = Focus::Composer;
                self.composer_mode = ComposerMode::Insert;
                self.composer_cursor = self.composer.chars().count();
            }
            (KeyCode::Char('o'), KeyModifiers::NONE) => {
                self.focus = Focus::Composer;
                self.composer_mode = ComposerMode::Insert;
                if !self.composer.is_empty() && !self.composer.ends_with('\n') {
                    self.composer.push('\n');
                }
                self.composer_cursor = self.composer.chars().count();
            }
            (KeyCode::Char('/'), _) => {
                self.show_sidebar = true;
                self.searching = true;
                self.focus = Focus::Sidebar;
            }
            (KeyCode::Esc, _) => {
                if !self.search_query.is_empty() {
                    self.search_query.clear();
                    self.selected_conv_idx = 0;
                }
            }
            (KeyCode::Char('r'), KeyModifiers::NONE) => {
                self.status_banner = "Refreshing...".to_string();
                self.fetch_conversations();
                self.fetch_quota(true);
                self.fetch_system();
            }
            (KeyCode::Char('f'), KeyModifiers::NONE) => {
                self.agent_filter = self.agent_filter.next();
                self.selected_conv_idx = 0;
            }
            (KeyCode::Char('t'), KeyModifiers::NONE) => {
                self.show_details = !self.show_details;
            }
            (KeyCode::Char('n'), KeyModifiers::NONE) => {
                self.modal = Some(Modal::NewChat(NewChatModal {
                    agent: AgentType::Agy,
                    project_idx: 0,
                    permission_idx: 0,
                }));
            }
            (KeyCode::Char('m'), KeyModifiers::NONE) => self.open_model_picker(),
            (KeyCode::Char('M'), _) => {
                self.mouse_captured = !self.mouse_captured;
                self.status_banner = if self.mouse_captured {
                    "Mouse capture ON (hold Shift+drag to select text)".to_string()
                } else {
                    "Mouse capture OFF (free text selection enabled — press M to restore)".to_string()
                };
            }
            (KeyCode::Char('y'), KeyModifiers::NONE) => self.yank_last_assistant_message(),
            (KeyCode::Char('Y'), _) => self.yank_last_code_block(),
            (KeyCode::Char('c'), KeyModifiers::NONE) => self.toggle_claude_chrome(),
            (KeyCode::Char('x'), KeyModifiers::NONE) => self.cancel_active_turn(),
            (KeyCode::Char('!'), _) => {
                self.modal = Some(Modal::QuickTerminal(QuickTerminalModal {
                    command: String::new(),
                    running: false,
                    result: None,
                    error: None,
                }));
            }
            (KeyCode::Char('s'), KeyModifiers::NONE) => {
                self.fetch_system();
                self.modal = Some(Modal::SystemDetail);
            }
            (KeyCode::Char(d), KeyModifiers::NONE) if ('1'..='9').contains(&d) => {
                let idx = (d as u8 - b'1') as usize;
                if let Some(opt) = self.latest_question_options().and_then(|o| o.get(idx)) {
                    let value = opt.value.clone();
                    self.send_text_message(value);
                }
            }
            _ => match self.focus {
                Focus::Sidebar => self.handle_sidebar_key(key),
                Focus::Chat => self.handle_chat_key(key),
                Focus::Composer => {}
            },
        }
    }

    fn handle_search_key(&mut self, key: KeyEvent) {
        match (key.code, key.modifiers) {
            (KeyCode::Esc, _) => {
                self.searching = false;
                self.search_query.clear();
                self.selected_conv_idx = 0;
            }
            (KeyCode::Enter, _) => {
                self.searching = false;
                self.selected_conv_idx = 0;
            }
            (KeyCode::Backspace, _) => {
                self.search_query.pop();
                self.selected_conv_idx = 0;
            }
            (KeyCode::Char('u'), m) if m.contains(KeyModifiers::CONTROL) => {
                self.search_query.clear();
                self.selected_conv_idx = 0;
            }
            (KeyCode::Char(c), m) if !m.contains(KeyModifiers::CONTROL) => {
                self.search_query.push(c);
                self.selected_conv_idx = 0;
            }
            _ => {}
        }
    }

    fn handle_sidebar_key(&mut self, key: KeyEvent) {
        let len = self.filtered_conversations().len();
        match (key.code, key.modifiers) {
            (KeyCode::Down, _) | (KeyCode::Char('j'), KeyModifiers::NONE) => {
                if len > 0 {
                    self.selected_conv_idx = (self.selected_conv_idx + 1).min(len - 1);
                }
            }
            (KeyCode::Up, _) | (KeyCode::Char('k'), KeyModifiers::NONE) => {
                self.selected_conv_idx = self.selected_conv_idx.saturating_sub(1);
            }
            (KeyCode::Char('d'), m) if m.contains(KeyModifiers::CONTROL) => {
                if len > 0 {
                    self.selected_conv_idx = (self.selected_conv_idx + 10).min(len - 1);
                }
            }
            (KeyCode::Char('u'), m) if m.contains(KeyModifiers::CONTROL) => {
                self.selected_conv_idx = self.selected_conv_idx.saturating_sub(10);
            }
            (KeyCode::Char('g'), KeyModifiers::NONE) => {
                self.pending_key = Some('g');
            }
            (KeyCode::Char('G'), _) => {
                if len > 0 {
                    self.selected_conv_idx = len - 1;
                }
            }
            (KeyCode::Char('l'), KeyModifiers::NONE) | (KeyCode::Right, _) => {
                self.focus = Focus::Chat;
            }
            (KeyCode::Enter, _) => self.open_selected_conversation(),
            _ => {}
        }
    }

    fn handle_chat_key(&mut self, key: KeyEvent) {
        match (key.code, key.modifiers) {
            (KeyCode::Down, _) | (KeyCode::Char('j'), KeyModifiers::NONE) => {
                self.auto_scroll = false;
                self.chat_scroll = self.chat_scroll.saturating_add(2);
            }
            (KeyCode::Up, _) | (KeyCode::Char('k'), KeyModifiers::NONE) => {
                self.auto_scroll = false;
                self.chat_scroll = self.chat_scroll.saturating_sub(2);
            }
            (KeyCode::Char('d'), m) if m.contains(KeyModifiers::CONTROL) => {
                self.auto_scroll = false;
                self.chat_scroll = self.chat_scroll.saturating_add(12);
            }
            (KeyCode::Char('u'), m) if m.contains(KeyModifiers::CONTROL) => {
                self.auto_scroll = false;
                self.chat_scroll = self.chat_scroll.saturating_sub(12);
            }
            (KeyCode::PageDown, _) | (KeyCode::Char('f'), KeyModifiers::CONTROL) => {
                self.auto_scroll = false;
                self.chat_scroll = self.chat_scroll.saturating_add(24);
            }
            (KeyCode::PageUp, _) | (KeyCode::Char('b'), KeyModifiers::CONTROL) => {
                self.auto_scroll = false;
                self.chat_scroll = self.chat_scroll.saturating_sub(24);
            }
            (KeyCode::Char('G'), _) => {
                self.auto_scroll = true;
            }
            (KeyCode::Char('g'), KeyModifiers::NONE) => {
                self.pending_key = Some('g');
            }
            (KeyCode::Char('h'), KeyModifiers::NONE) | (KeyCode::Left, _) => {
                if self.show_sidebar {
                    self.focus = Focus::Sidebar;
                }
            }
            (KeyCode::Char('l'), KeyModifiers::NONE) | (KeyCode::Right, _) => {
                self.focus = Focus::Composer;
                self.composer_mode = ComposerMode::Normal;
            }
            (KeyCode::Enter, _) => {
                self.focus = Focus::Composer;
                self.composer_mode = ComposerMode::Insert;
            }
            _ => {}
        }
    }

    fn handle_composer_key(&mut self, key: KeyEvent) {
        match self.composer_mode {
            ComposerMode::Insert => self.handle_composer_insert_key(key),
            ComposerMode::Normal => self.handle_composer_normal_key(key),
        }
    }

    fn handle_composer_insert_key(&mut self, key: KeyEvent) {
        match (key.code, key.modifiers) {
            (KeyCode::Esc, _) => {
                self.composer_mode = ComposerMode::Normal;
                self.composer_cursor = self.composer_cursor.saturating_sub(1);
            }
            (KeyCode::Tab, _) => self.focus = Focus::Sidebar,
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
            (KeyCode::Enter, m)
                if m.contains(KeyModifiers::ALT) || m.contains(KeyModifiers::SHIFT) =>
            {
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
            (KeyCode::Char(c), m) if !m.contains(KeyModifiers::CONTROL) => {
                self.insert_composer_char(c);
            }
            _ => {}
        }
    }

    fn handle_composer_normal_key(&mut self, key: KeyEvent) {
        if self.pending_key == Some('d') {
            self.pending_key = None;
            if key.code == KeyCode::Char('d') {
                self.composer.clear();
                self.composer_cursor = 0;
                return;
            }
        }

        let len = self.composer.chars().count();
        match (key.code, key.modifiers) {
            (KeyCode::Esc, _) | (KeyCode::Char('k'), KeyModifiers::NONE) => {
                self.focus = Focus::Chat;
            }
            (KeyCode::Tab, _) => self.focus = Focus::Sidebar,
            (KeyCode::BackTab, _) => self.focus = Focus::Chat,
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
                if !self.composer.is_empty() && !self.composer.ends_with('\n') {
                    self.composer.push('\n');
                }
                self.composer_cursor = self.composer.chars().count();
                self.composer_mode = ComposerMode::Insert;
            }
            (KeyCode::Char('h'), KeyModifiers::NONE) | (KeyCode::Left, _) => {
                self.composer_cursor = self.composer_cursor.saturating_sub(1);
            }
            (KeyCode::Char('l'), KeyModifiers::NONE) | (KeyCode::Right, _) => {
                if len > 0 {
                    self.composer_cursor = (self.composer_cursor + 1).min(len - 1);
                }
            }
            (KeyCode::Char('0'), KeyModifiers::NONE)
            | (KeyCode::Char('^'), _)
            | (KeyCode::Home, _) => {
                self.composer_cursor = 0;
            }
            (KeyCode::Char('$'), _) | (KeyCode::End, _) => {
                self.composer_cursor = len.saturating_sub(1);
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
            (KeyCode::Enter, _) => {
                self.send_composer_message();
            }
            _ => {}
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
        if key.code == KeyCode::Esc {
            self.modal = None;
            return;
        }

        let Some(modal) = self.modal.take() else {
            return;
        };

        match modal {
            Modal::Help | Modal::SystemDetail => {
                if key.code == KeyCode::Char('q') || key.code == KeyCode::Enter {
                    return;
                }
                if matches!(modal, Modal::SystemDetail) && key.code == KeyCode::Char('r') {
                    self.fetch_system();
                }
                self.modal = Some(modal);
            }
            Modal::NewChat(mut m) => {
                match (key.code, key.modifiers) {
                    (KeyCode::Left, _)
                    | (KeyCode::Right, _)
                    | (KeyCode::Char('h'), KeyModifiers::NONE)
                    | (KeyCode::Char('l'), KeyModifiers::NONE)
                    | (KeyCode::Tab, _) => {
                        m.agent = match m.agent {
                            AgentType::Agy => AgentType::Claude,
                            AgentType::Claude => AgentType::Agy,
                        };
                    }
                    (KeyCode::Down, _) | (KeyCode::Char('j'), KeyModifiers::NONE) => {
                        if !self.projects.is_empty() {
                            m.project_idx = (m.project_idx + 1).min(self.projects.len() - 1);
                        }
                    }
                    (KeyCode::Up, _) | (KeyCode::Char('k'), KeyModifiers::NONE) => {
                        m.project_idx = m.project_idx.saturating_sub(1);
                    }
                    (KeyCode::Char('g'), KeyModifiers::NONE) => {
                        m.project_idx = 0;
                    }
                    (KeyCode::Char('G'), _) => {
                        if !self.projects.is_empty() {
                            m.project_idx = self.projects.len() - 1;
                        }
                    }
                    (KeyCode::Char('p'), KeyModifiers::NONE) => {
                        m.permission_idx = (m.permission_idx + 1) % ClaudePermissionMode::ALL.len();
                    }
                    (KeyCode::Enter, _) => {
                        let cwd = self
                            .projects
                            .get(m.project_idx)
                            .map(|p| p.path.clone())
                            .unwrap_or_else(|| self.active_cwd());
                        let perm = ClaudePermissionMode::ALL[m.permission_idx];
                        self.create_new_session(m.agent, cwd, Some(perm));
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
                    (KeyCode::Char('g'), KeyModifiers::NONE) => {
                        picker.selected = 0;
                    }
                    (KeyCode::Char('G'), _) => {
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
                        if let Some(opt) = picker.models.get(picker.selected)
                            && let Some(ref session) = self.active_session
                        {
                            let session_id = session.session_id.clone();
                            let model = opt.value.clone();
                            let client = self.client.clone();
                            let tx = self.action_tx.clone();
                            self.status_banner = format!("Switching model to {model}...");
                            tokio::spawn(async move {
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
                                let _ = tx.send(AppAction::SessionUpdated(res));
                            });
                            return;
                        }
                    }
                    _ => {}
                }
                self.modal = Some(Modal::ModelPicker(picker));
            }
            Modal::QuickTerminal(mut term) => {
                match (key.code, key.modifiers) {
                    (KeyCode::Enter, _) => {
                        let cmd = term.command.trim().to_string();
                        if !cmd.is_empty() && !term.running {
                            term.running = true;
                            term.error = None;
                            let cwd = self.active_cwd();
                            let client = self.client.clone();
                            let tx = self.action_tx.clone();
                            tokio::spawn(async move {
                                let res = client
                                    .exec_command(cwd, cmd)
                                    .await
                                    .map_err(|e| e.to_string());
                                let _ = tx.send(AppAction::ExecFinished(res));
                            });
                        }
                    }
                    (KeyCode::Char('u'), m) if m.contains(KeyModifiers::CONTROL) => {
                        term.command.clear();
                    }
                    (KeyCode::Char('w'), m) if m.contains(KeyModifiers::CONTROL) => {
                        let len = term.command.chars().count();
                        let target = prev_word_start(&term.command, len);
                        let byte_idx = char_to_byte_idx(&term.command, target);
                        term.command.truncate(byte_idx);
                    }
                    (KeyCode::Backspace, _) => {
                        term.command.pop();
                    }
                    (KeyCode::Char(c), m) if !m.contains(KeyModifiers::CONTROL) => {
                        term.command.push(c);
                    }
                    _ => {}
                }
                self.modal = Some(Modal::QuickTerminal(term));
            }
        }
    }
}

pub fn char_to_byte_idx(s: &str, char_idx: usize) -> usize {
    s.char_indices()
        .nth(char_idx)
        .map(|(b, _)| b)
        .unwrap_or(s.len())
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
            let already_last = messages
                .last()
                .map(|m| m.role == MessageRole::User && m.text == *text)
                .unwrap_or(false);
            if already_last {
                return false;
            }
            // Mid-turn reopen: history already contains [User(text), Assistant(partial)].
            // Drop the partial assistant tail so the live replay replaces it cleanly.
            let mid_turn_partial = messages.len() >= 2
                && messages.last().map(|m| m.role == MessageRole::Assistant).unwrap_or(false)
                && messages[messages.len() - 2].role == MessageRole::User
                && messages[messages.len() - 2].text == *text;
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

    fn mk_session() -> ActiveSession {
        ActiveSession {
            session_id: "s1".to_string(),
            agent: AgentType::Agy,
            cwd: "/home/francesco/Progetti/shellgui".to_string(),
            conversation_id: None,
            title: "Test".to_string(),
            status: SessionStatus::Running,
            model: None,
            chrome: false,
            last_seq: 0,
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
                },
            },
            SequencedEvent {
                seq: 3,
                timestamp: "2026-12-14T22:00:02Z".into(),
                event: StreamEventPayload::ToolResult {
                    id: "t1".into(),
                    output: "ok".into(),
                    is_error: Some(false),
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

    fn mk_app() -> App {
        let cfg = crate::config::TuiConfig {
            base_url: "http://127.0.0.1:7890".into(),
            auth_token: "test".into(),
            projects_root: None,
        };
        let client = DaemonClient::new(&cfg).unwrap();
        let (tx, _rx) = mpsc::unbounded_channel();
        let (stx, _srx) = mpsc::unbounded_channel();
        App::new(client, tx, stx)
    }

    fn key(code: KeyCode) -> KeyEvent {
        KeyEvent::new(code, KeyModifiers::NONE)
    }

    fn ctrl(c: char) -> KeyEvent {
        KeyEvent::new(KeyCode::Char(c), KeyModifiers::CONTROL)
    }

    #[test]
    fn vim_pane_and_list_navigation() {
        let mut app = mk_app();
        for i in 0..5 {
            app.conversations.push(ConversationSummary {
                id: format!("c{i}"),
                agent: AgentType::Agy,
                title: format!("Conv {i}"),
                cwd: "/tmp".into(),
                updated_at: String::new(),
                running: false,
            });
        }

        // G jumps to bottom, gg jumps to top
        app.handle_key(KeyEvent::new(KeyCode::Char('G'), KeyModifiers::SHIFT));
        assert_eq!(app.selected_conv_idx, 4);
        app.handle_key(key(KeyCode::Char('g')));
        app.handle_key(key(KeyCode::Char('g')));
        assert_eq!(app.selected_conv_idx, 0);

        // l moves to Chat, h returns to Sidebar
        app.handle_key(key(KeyCode::Char('l')));
        assert_eq!(app.focus, Focus::Chat);
        app.handle_key(key(KeyCode::Char('h')));
        assert_eq!(app.focus, Focus::Sidebar);

        // Ctrl+w j moves to Composer (Normal)
        app.handle_key(ctrl('w'));
        app.handle_key(key(KeyCode::Char('j')));
        assert_eq!(app.focus, Focus::Composer);
        assert_eq!(app.composer_mode, ComposerMode::Normal);
    }

    #[test]
    fn vim_composer_editing_motions() {
        let mut app = mk_app();
        app.handle_key(key(KeyCode::Char('i')));
        assert_eq!(app.focus, Focus::Composer);
        assert_eq!(app.composer_mode, ComposerMode::Insert);

        for ch in "hello world test".chars() {
            app.handle_key(key(KeyCode::Char(ch)));
        }
        assert_eq!(app.composer, "hello world test");

        // Esc -> Normal mode, b -> start of "test", C -> change to end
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

        // Esc -> Normal, dd clears composer
        app.handle_key(key(KeyCode::Esc));
        app.handle_key(key(KeyCode::Char('d')));
        app.handle_key(key(KeyCode::Char('d')));
        assert!(app.composer.is_empty());
    }

    #[test]
    fn mouse_click_and_scroll_interactions() {
        let mut app = mk_app();
        app.layout = LayoutAreas {
            header: Rect::new(0, 0, 100, 3),
            sidebar: Rect::new(0, 3, 34, 20),
            session_bar: Rect::new(34, 3, 66, 3),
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
        assert_eq!(app.focus, Focus::Composer);
        assert_eq!(app.composer_mode, ComposerMode::Insert);

        // Scroll up on chat decreases chat_scroll
        app.handle_mouse(MouseEvent {
            kind: MouseEventKind::ScrollUp,
            column: 50,
            row: 10,
            modifiers: KeyModifiers::NONE,
        });
        assert_eq!(app.chat_scroll, 12);

        // Click on chat focuses Chat
        app.handle_mouse(MouseEvent {
            kind: MouseEventKind::Down(MouseButton::Left),
            column: 50,
            row: 10,
            modifiers: KeyModifiers::NONE,
        });
        assert_eq!(app.focus, Focus::Chat);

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
                question_options: None,
                created_at: String::new(),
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
                question_options: None,
                created_at: String::new(),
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
                text: "fallo".into(),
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
            &mut messages,
            None,
            &mut start_new,
            &SequencedEvent {
                seq: 10,
                timestamp: String::new(),
                event: StreamEventPayload::UserMessage {
                    text: "fallo".into(),
                    images: None,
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
        assert_eq!(messages[0].text, "fallo");
        assert_eq!(messages[1].role, MessageRole::Assistant);
        assert_eq!(messages[1].text, "full reply");
    }
}
