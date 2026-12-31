//! Quick reasoning-effort change: optimistic local value, one request in flight
//! per chat, the last choice wins.

use std::collections::{HashMap, HashSet};

use crate::protocol::{
    AgentType, EffortLevel, SessionSettingsResponse, SessionStatus, UpdateSessionRequest,
};
use crate::state::{AppAction, LaunchOptions, TillrApp};

pub const NO_EFFORT_LEVELS: &str = "This agent has no effort levels";
pub const NEXT_TURN: &str = "Applies from the next turn";

#[derive(Default)]
pub struct EffortSync {
    /// Chats whose running turn still uses the previous effort.
    pending: HashSet<String>,
    requests: HashMap<String, EffortRequest>,
    /// Presses waiting for the model list of this chat.
    queued: Option<(String, u32)>,
}

struct EffortRequest {
    sent: Option<EffortLevel>,
    desired: Option<EffortLevel>,
    /// Last value the daemon is known to have; restored on failure.
    confirmed: Option<EffortLevel>,
    /// The daemon already announced `sent`, so later events are newer than it.
    echoed: bool,
    newer: Option<Option<EffortLevel>>,
}

impl EffortRequest {
    fn new(sent: Option<EffortLevel>, confirmed: Option<EffortLevel>) -> Self {
        Self {
            sent,
            desired: sent,
            confirmed,
            echoed: false,
            newer: None,
        }
    }
}

fn effort_name(effort: Option<EffortLevel>) -> &'static str {
    effort.map_or("Auto", |e| e.label())
}

impl TillrApp {
    /// Levels of the open chat's model; `None` while the model list is unknown.
    pub fn session_efforts(&self) -> Option<Vec<EffortLevel>> {
        let session = self.active_session.as_ref()?;
        // Some agents never take an effort, whatever the model.
        if LaunchOptions::default()
            .efforts_for(session.agent)
            .is_empty()
        {
            return Some(Vec::new());
        }
        let Some(model) = session.model.as_deref() else {
            return Some(EffortLevel::DEFAULTS.to_vec());
        };
        let models = &self.settings_models_for(session.agent)?.models;
        Some(
            models
                .iter()
                .find(|m| m.value == model)
                .and_then(|m| m.efforts.clone())
                .unwrap_or_else(|| EffortLevel::DEFAULTS.to_vec()),
        )
    }

    /// Loads the model list the chip needs, without retrying a failed load on every frame.
    pub fn ensure_session_efforts(&mut self) {
        let Some(agent) = self.active_session.as_ref().map(|s| s.agent) else {
            return;
        };
        if self.session_efforts().is_none() && !self.settings_models_failed(agent) {
            self.fetch_settings_models_for(agent, false);
        }
    }

    /// The running turn of the open chat still uses the previous effort.
    pub fn effort_pending(&self) -> bool {
        self.active_session
            .as_ref()
            .is_some_and(|s| self.effort_sync.pending.contains(&s.session_id))
    }

    pub fn set_effort_pending(&mut self, session_id: &str, pending: bool) {
        if pending {
            self.effort_sync.pending.insert(session_id.to_string());
        } else {
            self.effort_sync.pending.remove(session_id);
        }
    }

    /// The value a request in flight will leave on this chat.
    pub fn wanted_effort(&self, session_id: &str) -> Option<Option<EffortLevel>> {
        self.effort_sync.requests.get(session_id).map(|r| r.desired)
    }

    /// Alt+i and the composer chip: the open chat, or the launch options on home.
    pub fn cycle_effort(&mut self) {
        if self.active_session.is_some() {
            self.cycle_session_effort();
        } else {
            self.cycle_launch_effort();
        }
    }

    pub fn cycle_launch_effort(&mut self) {
        let agent = self.home_agent;
        let opts = &mut self.launch_opts;
        if opts.efforts_for(agent).is_empty() {
            self.status_text = NO_EFFORT_LEVELS.to_string();
            return;
        }
        opts.effort = EffortLevel::cycle_next(opts.effort_for(agent), opts.efforts_for(agent));
    }

    pub fn cycle_session_effort(&mut self) {
        let Some(session) = self.active_session.as_ref() else {
            return;
        };
        let (session_id, agent, current) =
            (session.session_id.clone(), session.agent, session.effort);
        match self.session_efforts() {
            None => self.queue_effort_press(session_id, agent),
            Some(efforts) if efforts.is_empty() => {
                self.status_text = NO_EFFORT_LEVELS.to_string();
            }
            Some(efforts) => {
                self.choose_effort(session_id, EffortLevel::cycle_next(current, &efforts));
            }
        }
    }

    /// Picks a level for the open chat from a menu; earlier queued presses are dropped.
    pub fn select_session_effort(&mut self, effort: Option<EffortLevel>) {
        let Some(session) = self.active_session.as_ref() else {
            return;
        };
        if session.effort != effort {
            let session_id = session.session_id.clone();
            self.effort_sync.queued = None;
            self.choose_effort(session_id, effort);
        }
    }

    fn queue_effort_press(&mut self, session_id: String, agent: AgentType) {
        match &mut self.effort_sync.queued {
            Some((id, presses)) if *id == session_id => *presses += 1,
            queued => *queued = Some((session_id, 1)),
        }
        self.status_text = "Loading effort levels...".to_string();
        let retry = self.settings_models_failed(agent);
        self.fetch_settings_models_for(agent, retry);
    }

    /// Replays the presses made while the model list of `agent` was loading.
    pub fn apply_queued_effort(&mut self, agent: AgentType, error: Option<&str>) {
        let Some(session) = self.active_session.as_ref() else {
            return;
        };
        if session.agent != agent {
            return;
        }
        let session_id = session.session_id.clone();
        let Some((id, presses)) = self.effort_sync.queued.take() else {
            return;
        };
        if id != session_id {
            return;
        }
        if let Some(err) = error {
            self.status_text = format!("Update failed: {err}");
            return;
        }
        for _ in 0..presses {
            self.cycle_session_effort();
        }
    }

    fn choose_effort(&mut self, session_id: String, next: Option<EffortLevel>) {
        let Some(session) = self.active_session.as_mut() else {
            return;
        };
        let previous = std::mem::replace(&mut session.effort, next);
        self.status_text = format!("Effort: {}", effort_name(next));
        match self.effort_sync.requests.get_mut(&session_id) {
            Some(request) => request.desired = next,
            None => self.send_effort(session_id, EffortRequest::new(next, previous)),
        }
    }

    fn send_effort(&mut self, session_id: String, request: EffortRequest) {
        let payload = UpdateSessionRequest {
            effort: Some(request.sent),
            ..Default::default()
        };
        self.effort_sync
            .requests
            .insert(session_id.clone(), request);
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        let repaint = self.repaint_ctx.clone();
        self.rt.spawn(async move {
            let result = client
                .update_session(&session_id, &payload)
                .await
                .map_err(|e| e.to_string());
            Self::send_action(
                &tx,
                &repaint,
                AppAction::EffortUpdated { session_id, result },
            );
        });
    }

    pub fn handle_effort_updated(
        &mut self,
        session_id: String,
        result: Result<SessionSettingsResponse, String>,
    ) {
        let Some(request) = self.effort_sync.requests.remove(&session_id) else {
            return;
        };
        let confirmed = match &result {
            Ok(settings) => settings.effort,
            Err(_) => request.confirmed,
        };
        // After a failure the daemon may not be at `confirmed`: send the newer choice anyway.
        if request.desired != request.sent && (result.is_err() || request.desired != confirmed) {
            self.send_effort(session_id, EffortRequest::new(request.desired, confirmed));
            return;
        }
        if let Ok(settings) = &result
            // An event already reported the pending state: the response is older.
            && !request.echoed
        {
            self.set_effort_pending(&session_id, settings.effort_pending);
        }
        let effort = request.newer.unwrap_or(confirmed);
        let pending = self.effort_sync.pending.contains(&session_id);
        let Some(session) = self
            .active_session
            .as_mut()
            .filter(|s| s.session_id == session_id)
        else {
            return;
        };
        session.effort = effort;
        self.status_text = match result {
            Err(err) => format!("Update failed: {err}"),
            Ok(_) if pending => format!("Effort {}: {NEXT_TURN}", effort_name(effort)),
            Ok(_) => format!("Effort: {}", effort_name(effort)),
        };
    }

    /// Live `session_settings` event of the open chat.
    pub fn apply_session_settings(
        &mut self,
        session_id: &str,
        model: Option<String>,
        effort: Option<EffortLevel>,
        pending: bool,
    ) {
        self.set_effort_pending(session_id, pending);
        if !pending && self.status_text.ends_with(NEXT_TURN) {
            self.status_text = "Ready".to_string();
        }
        let Some(session) = self
            .active_session
            .as_mut()
            .filter(|s| s.session_id == session_id)
        else {
            return;
        };
        session.model = model;
        match self.effort_sync.requests.get_mut(session_id) {
            // A newer local choice is on its way: do not roll it back.
            Some(request) if effort == request.sent => {
                request.echoed = true;
                request.newer = None;
            }
            Some(request) if request.echoed => request.newer = Some(effort),
            Some(request) => request.confirmed = effort,
            None => session.effort = effort,
        }
        if session.status == SessionStatus::Running && pending {
            self.status_text = format!("Effort {}: {NEXT_TURN}", effort_name(session.effort));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::client::DaemonClient;
    use crate::client::StreamSignal;
    use crate::protocol::{ModelsResponse, SequencedEvent};
    use crate::state::ActiveSession;

    use EffortLevel::{High, Low, Max, Medium};

    fn app(agent: AgentType, status: SessionStatus) -> TillrApp {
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
            agent,
            cwd: "/tmp".into(),
            project_cwd: None,
            conversation_id: None,
            title: "Test".into(),
            status,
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
        app
    }

    fn session(app: &mut TillrApp) -> &mut ActiveSession {
        app.active_session.as_mut().unwrap()
    }

    fn models(efforts: Vec<EffortLevel>) -> ModelsResponse {
        serde_json::from_value(serde_json::json!({
            "agent": "kimi",
            "models": [{"value": "m1", "label": "M1", "efforts": efforts}]
        }))
        .unwrap()
    }

    fn load_models(app: &mut TillrApp, agent: AgentType, efforts: Vec<EffortLevel>) {
        app.fetch_settings_models_for(agent, true);
        let req_id = app.settings_models_req_id(agent);
        app.handle_action(AppAction::SettingsModelsLoaded {
            agent,
            req_id,
            billing_mode: None,
            result: Ok(models(efforts)),
        });
    }

    fn response(effort: Option<EffortLevel>, pending: bool) -> SessionSettingsResponse {
        serde_json::from_value(serde_json::json!({
            "effort": effort,
            "effortPending": pending,
        }))
        .unwrap()
    }

    fn answer(app: &mut TillrApp, result: Result<SessionSettingsResponse, String>) {
        app.handle_action(AppAction::EffortUpdated {
            session_id: "s1".into(),
            result,
        });
    }

    fn event(app: &mut TillrApp, seq: u64, json: &str) {
        let event: SequencedEvent = serde_json::from_str(&format!(
            r#"{{"seq":{seq},"timestamp":"t","event":{json}}}"#
        ))
        .unwrap();
        app.handle_stream_signal(StreamSignal::Event {
            session_id: "s1".into(),
            event,
        });
    }

    fn sent(app: &TillrApp) -> Option<Option<EffortLevel>> {
        app.effort_sync.requests.get("s1").map(|r| r.sent)
    }

    #[tokio::test]
    async fn cycles_through_the_levels_of_the_current_model() {
        let mut app = app(AgentType::Kimi, SessionStatus::Idle);
        session(&mut app).model = Some("m1".into());
        load_models(&mut app, AgentType::Kimi, vec![Low, High, Max]);
        for expected in [Some(Low), Some(High), Some(Max), None] {
            app.cycle_effort();
            assert_eq!(session(&mut app).effort, expected);
        }
    }

    #[tokio::test]
    async fn agents_without_levels_say_so_and_send_nothing() {
        for agent in [AgentType::Opencode, AgentType::Copilot, AgentType::Native] {
            let mut app = app(agent, SessionStatus::Idle);
            app.cycle_effort();
            assert_eq!(app.status_text, NO_EFFORT_LEVELS);
            assert_eq!(sent(&app), None);

            app.active_session = None;
            app.home_agent = agent;
            app.status_text.clear();
            app.cycle_effort();
            assert_eq!(app.status_text, NO_EFFORT_LEVELS);
            assert_eq!(app.launch_opts.effort, None);
        }
        let mut app = app(AgentType::Agy, SessionStatus::Idle);
        session(&mut app).model = Some("m1".into());
        load_models(&mut app, AgentType::Agy, Vec::new());
        app.cycle_effort();
        assert_eq!(app.status_text, NO_EFFORT_LEVELS);
        assert_eq!(sent(&app), None);
    }

    #[tokio::test]
    async fn home_cycles_the_launch_options() {
        let mut app = app(AgentType::Claude, SessionStatus::Idle);
        app.active_session = None;
        app.home_agent = AgentType::Claude;
        app.cycle_effort();
        app.cycle_effort();
        assert_eq!(app.launch_opts.effort, Some(Medium));
    }

    #[tokio::test]
    async fn rapid_presses_are_coalesced_and_the_last_one_wins() {
        let mut app = app(AgentType::Claude, SessionStatus::Idle);
        app.cycle_effort();
        app.cycle_effort();
        app.cycle_effort();
        assert_eq!(session(&mut app).effort, Some(High));
        assert_eq!(sent(&app), Some(Some(Low)));

        // The stale response must not roll the chip back.
        answer(&mut app, Ok(response(Some(Low), false)));
        assert_eq!(session(&mut app).effort, Some(High));
        assert_eq!(sent(&app), Some(Some(High)));

        answer(&mut app, Ok(response(Some(High), false)));
        assert_eq!(session(&mut app).effort, Some(High));
        assert_eq!(sent(&app), None);
    }

    #[tokio::test]
    async fn failure_restores_the_confirmed_value() {
        let mut app = app(AgentType::Claude, SessionStatus::Idle);
        session(&mut app).effort = Some(Low);
        app.cycle_effort();
        answer(&mut app, Err("boom".into()));
        assert_eq!(session(&mut app).effort, Some(Low));
        assert_eq!(app.status_text, "Update failed: boom");
    }

    #[tokio::test]
    async fn a_newer_choice_is_still_sent_after_a_failure() {
        let mut app = app(AgentType::Claude, SessionStatus::Idle);
        app.cycle_effort();
        app.cycle_effort();
        answer(&mut app, Err("boom".into()));
        assert_eq!(session(&mut app).effort, Some(Medium));
        assert_eq!(sent(&app), Some(Some(Medium)));
    }

    #[tokio::test]
    async fn a_newer_choice_equal_to_the_confirmed_one_is_sent_after_a_failure() {
        let mut app = app(AgentType::Claude, SessionStatus::Idle);
        for _ in 0..4 {
            app.cycle_effort();
        }
        answer(&mut app, Err("boom".into()));
        assert_eq!(session(&mut app).effort, None);
        assert_eq!(sent(&app), Some(None));
    }

    #[tokio::test]
    async fn a_late_response_does_not_bring_back_the_pending_dot() {
        let mut app = app(AgentType::Claude, SessionStatus::Running);
        app.cycle_effort();
        for (seq, pending) in [(1, true), (2, false)] {
            event(
                &mut app,
                seq,
                &format!(
                    r#"{{"type":"session_settings","effort":"low","effortPending":{pending}}}"#
                ),
            );
        }
        answer(&mut app, Ok(response(Some(Low), true)));
        assert!(!app.effort_pending());
        assert!(!app.status_text.ends_with(NEXT_TURN));
    }

    #[tokio::test]
    async fn an_unrelated_response_keeps_the_pending_state_of_a_request_in_flight() {
        let mut app = app(AgentType::Claude, SessionStatus::Running);
        app.set_effort_pending("s1", true);
        app.cycle_effort();
        app.handle_action(AppAction::SessionUpdated(
            "s1".into(),
            Ok(response(None, false)),
        ));
        assert!(app.effort_pending());
    }

    #[tokio::test]
    async fn results_of_another_chat_leave_the_open_one_alone() {
        let mut app = app(AgentType::Claude, SessionStatus::Idle);
        app.cycle_effort();
        session(&mut app).session_id = "s2".into();
        session(&mut app).effort = Some(High);
        app.status_text = "Ready".into();
        answer(&mut app, Ok(response(Some(Low), true)));
        assert_eq!(session(&mut app).effort, Some(High));
        assert!(!app.effort_pending());
        app.handle_action(AppAction::SessionUpdated(
            "s1".into(),
            Ok(response(Some(Low), false)),
        ));
        assert_eq!(session(&mut app).effort, Some(High));
        assert_eq!(app.status_text, "Ready");
    }

    #[tokio::test]
    async fn running_turn_marks_the_change_as_pending_until_an_event_clears_it() {
        let mut app = app(AgentType::Claude, SessionStatus::Running);
        app.cycle_effort();
        answer(&mut app, Ok(response(Some(Low), true)));
        assert!(app.effort_pending());
        assert!(app.status_text.ends_with(NEXT_TURN));
        event(
            &mut app,
            1,
            r#"{"type":"session_settings","effort":"low","effortPending":false}"#,
        );
        assert!(!app.effort_pending());
        assert_eq!(app.status_text, "Ready");
    }

    #[tokio::test]
    async fn events_from_other_clients_update_model_and_effort() {
        let mut app = app(AgentType::Claude, SessionStatus::Idle);
        event(
            &mut app,
            1,
            r#"{"type":"session_settings","model":"m2","effort":"high","effortPending":false}"#,
        );
        assert_eq!(session(&mut app).model.as_deref(), Some("m2"));
        assert_eq!(session(&mut app).effort, Some(High));
        event(
            &mut app,
            2,
            r#"{"type":"session_settings","effortPending":false}"#,
        );
        assert_eq!(session(&mut app).model, None);
        assert_eq!(session(&mut app).effort, None);
    }

    #[tokio::test]
    async fn events_do_not_roll_back_a_choice_in_flight() {
        let mut app = app(AgentType::Claude, SessionStatus::Idle);
        app.cycle_effort();
        app.cycle_effort();
        event(
            &mut app,
            1,
            r#"{"type":"session_settings","effort":"low","effortPending":false}"#,
        );
        assert_eq!(session(&mut app).effort, Some(Medium));
    }

    #[tokio::test]
    async fn a_change_announced_after_our_echo_wins() {
        let mut app = app(AgentType::Claude, SessionStatus::Idle);
        app.cycle_effort();
        for (seq, effort) in [(1, "low"), (2, "high")] {
            event(
                &mut app,
                seq,
                &format!(
                    r#"{{"type":"session_settings","effort":"{effort}","effortPending":false}}"#
                ),
            );
        }
        answer(&mut app, Ok(response(Some(Low), false)));
        assert_eq!(session(&mut app).effort, Some(High));
    }

    #[tokio::test]
    async fn presses_made_while_the_model_list_loads_are_replayed() {
        let mut app = app(AgentType::Kimi, SessionStatus::Idle);
        session(&mut app).model = Some("m1".into());
        app.cycle_effort();
        app.cycle_effort();
        assert_eq!(session(&mut app).effort, None);
        let req_id = app.settings_models_req_id(AgentType::Kimi);
        app.handle_action(AppAction::SettingsModelsLoaded {
            agent: AgentType::Kimi,
            req_id,
            billing_mode: None,
            result: Ok(models(vec![Low, High, Max])),
        });
        assert_eq!(session(&mut app).effort, Some(High));
    }

    #[tokio::test]
    async fn grok_cycles_through_effort_levels() {
        let mut app = app(AgentType::Grok, SessionStatus::Idle);
        session(&mut app).model = Some("m1".into());
        load_models(&mut app, AgentType::Grok, vec![Low, High, Max]);
        for expected in [Some(Low), Some(High), Some(Max), None] {
            app.cycle_effort();
            assert_eq!(session(&mut app).effort, expected);
        }
    }

    #[tokio::test]
    async fn mistral_cycles_through_effort_levels() {
        let mut app = app(AgentType::Mistral, SessionStatus::Idle);
        session(&mut app).model = Some("devstral-2".into());
        app.fetch_settings_models_for(AgentType::Mistral, true);
        let req_id = app.settings_models_req_id(AgentType::Mistral);
        let mistral_models: ModelsResponse = serde_json::from_value(serde_json::json!({
            "agent": "mistral",
            "models": [{"value": "devstral-2", "label": "Devstral 2", "efforts": [Low, Medium, High, Max]}]
        }))
        .unwrap();
        app.handle_action(AppAction::SettingsModelsLoaded {
            agent: AgentType::Mistral,
            req_id,
            billing_mode: None,
            result: Ok(mistral_models),
        });
        for expected in [Some(Low), Some(Medium), Some(High), Some(Max), None] {
            app.cycle_effort();
            assert_eq!(session(&mut app).effort, expected);
        }
    }

    #[tokio::test]
    async fn select_session_effort_updates_and_drops_queued_presses() {
        let mut app = app(AgentType::Kimi, SessionStatus::Idle);
        session(&mut app).model = Some("m1".into());
        // Queue a press while the model list is still unloaded.
        app.cycle_effort();
        assert!(app.effort_sync.queued.is_some());

        // Selecting the same value (None) leaves queued press untouched and sends nothing.
        app.select_session_effort(None);
        assert!(app.effort_sync.queued.is_some());
        assert_eq!(session(&mut app).effort, None);

        // Selecting a new value updates effort immediately and drops the queued press.
        app.select_session_effort(Some(High));
        assert!(app.effort_sync.queued.is_none());
        assert_eq!(session(&mut app).effort, Some(High));
    }
}
