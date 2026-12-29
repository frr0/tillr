use crate::client::BrowseError;
use crate::dictation::{DictationEvent, PendingTranscript, Phase, StopReason};
use crate::protocol::{
    AgentType, ImageAttachment, SessionStatus, TranscriptionInfo, TranscriptionModel,
    TranscriptionState, UpdateTranscriptionConfigRequest,
};
use crate::state::{ActiveSession, QueuedMessage, TillrApp};

fn app() -> TillrApp {
    let cfg = crate::config::AppConfig {
        base_url: "http://127.0.0.1:9".into(),
        auth_token: "test".into(),
        projects_root: None,
    };
    let client = crate::client::DaemonClient::new(&cfg).unwrap();
    let mut app = TillrApp::new(
        tokio::runtime::Handle::current(),
        client,
        "/tmp".into(),
        None,
        None,
    );
    app.active_session = Some(ActiveSession {
        session_id: "sess-1".into(),
        agent: crate::protocol::AgentType::Claude,
        cwd: "/tmp/proj".into(),
        project_cwd: None,
        conversation_id: None,
        title: "Test".into(),
        status: crate::protocol::SessionStatus::Idle,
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

fn info(state: TranscriptionState) -> TranscriptionInfo {
    TranscriptionInfo {
        model: TranscriptionModel::Small,
        language: "auto".into(),
        state,
        download_bytes: 500_000_000,
        downloaded_bytes: 0,
        error: None,
        max_duration_sec: 60,
        auto_send: false,
    }
}

fn info_auto_send(auto_send: bool) -> TranscriptionInfo {
    let mut i = info(TranscriptionState::Ready);
    i.auto_send = auto_send;
    i
}

struct Harness {
    app: TillrApp,
    ctx: egui::Context,
}

impl Harness {
    fn new() -> Self {
        let mut h = Self {
            app: app(),
            ctx: egui::Context::default(),
        };
        h.frame(vec![]);
        h.frame(vec![]);
        h
    }

    fn run(
        &mut self,
        events: Vec<egui::Event>,
        minimized: bool,
        draw: fn(&mut TillrApp, &mut egui::Ui),
    ) -> egui::FullOutput {
        let mut raw = egui::RawInput {
            events,
            screen_rect: Some(egui::Rect::from_min_size(
                egui::Pos2::ZERO,
                egui::vec2(900.0, 600.0),
            )),
            focused: false,
            ..Default::default()
        };
        raw.viewports
            .entry(egui::ViewportId::ROOT)
            .or_default()
            .minimized = Some(minimized);
        let app = &mut self.app;
        self.ctx.run(raw, |ctx| {
            egui::CentralPanel::default().show(ctx, |ui| draw(app, ui));
        })
    }

    fn frame(&mut self, events: Vec<egui::Event>) -> egui::FullOutput {
        self.run(events, false, crate::ui::draw_composer)
    }

    fn texts(&mut self, draw: fn(&mut TillrApp, &mut egui::Ui)) -> String {
        self.run(vec![], false, draw);
        let out = self.run(vec![], false, draw);
        let mut all = String::new();
        for s in &out.shapes {
            collect(&s.shape, &mut all);
        }
        all
    }

    fn composer_texts(&mut self) -> String {
        self.texts(crate::ui::draw_composer)
    }

    fn composer_id(&self) -> egui::Id {
        self.ctx
            .data(|d| d.get_temp(egui::Id::new("tillr_composer_id")))
            .unwrap()
    }

    fn event(&mut self, make: impl FnOnce(u64) -> DictationEvent) {
        let id = self.app.dictation.id;
        self.app.handle_dictation_event(make(id));
    }

    #[cfg(target_os = "linux")]
    fn record_with(&mut self, script: &str, checked: TranscriptionInfo) {
        self.app.dictation.recorder_override = Some(crate::dictation::RecorderCommand {
            program: "/bin/sh".into(),
            args: vec!["-c".into(), script.into()],
        });
        self.app.start_dictation();
        self.event(|id| DictationEvent::Checked(id, Ok(checked)));
        assert!(matches!(self.app.dictation.phase, Phase::Recording { .. }));
    }

    #[cfg(target_os = "linux")]
    fn record(&mut self, script: &str) {
        self.record_with(script, info(TranscriptionState::Ready));
    }

    fn settle(&mut self) {
        let start = std::time::Instant::now();
        while self.app.dictation.is_active() {
            assert!(start.elapsed().as_secs() < 5);
            self.app.poll_channels();
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
    }

    #[cfg(target_os = "linux")]
    fn wait_audio(&self) {
        let start = std::time::Instant::now();
        while !matches!(&self.app.dictation.phase,
            Phase::Recording { capture, .. } if capture.captured() > 0)
        {
            assert!(start.elapsed().as_secs() < 5);
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
    }
}

fn collect(shape: &egui::Shape, out: &mut String) {
    match shape {
        egui::Shape::Text(t) => {
            out.push_str(t.galley.text());
            out.push('\n');
        }
        egui::Shape::Vec(v) => v.iter().for_each(|s| collect(s, out)),
        _ => {}
    }
}

fn enter(modifiers: egui::Modifiers) -> egui::Event {
    egui::Event::Key {
        key: egui::Key::Enter,
        physical_key: None,
        pressed: true,
        repeat: false,
        modifiers,
    }
}

const AUDIO: &str = "printf abcdefgh; exec sleep 30";

#[cfg(target_os = "linux")]
#[tokio::test]
async fn records_transcribes_and_inserts_at_the_caret() {
    let mut h = Harness::new();
    h.app.composer = "say now".into();
    let id = h.composer_id();
    crate::ui::set_composer_cursor(&h.ctx, id, 3);
    assert!(h.composer_texts().contains("say now"));

    h.record(AUDIO);
    h.wait_audio();
    let shown = h.composer_texts();
    assert!(shown.contains("0:00"), "{shown}");
    assert!(!shown.contains("say now"));
    h.ctx.memory_mut(|m| m.request_focus(id));
    h.frame(vec![enter(egui::Modifiers::NONE)]);
    h.frame(vec![enter(egui::Modifiers::COMMAND)]);
    assert_eq!(h.app.composer, "say now");
    assert!(h.app.dictation.is_active(), "focus loss does not cancel");

    h.app.stop_dictation();
    let shown = h.composer_texts();
    assert!(shown.contains("Transcribing..."), "{shown}");
    assert!(shown.contains("Cancel"));
    h.frame(vec![enter(egui::Modifiers::NONE)]);
    assert_eq!(h.app.composer, "say now");

    h.event(|id| DictationEvent::Transcribed(id, Ok(" hello ".into())));
    h.frame(vec![]);
    assert_eq!(h.app.composer, "say hello now");
    assert_eq!(
        crate::ui::composer_cursor(&h.ctx, id, &h.app.composer),
        "say hello".len()
    );
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn cancel_and_chat_switch_ignore_late_results() {
    let mut h = Harness::new();
    h.record(AUDIO);
    h.wait_audio();
    h.app.stop_dictation();
    let stale = h.app.dictation.id;
    h.app.dictation.cancel();
    h.app
        .handle_dictation_event(DictationEvent::Transcribed(stale, Ok("late".into())));
    h.frame(vec![]);
    assert_eq!(h.app.composer, "");

    h.record(AUDIO);
    h.wait_audio();
    h.app.stop_dictation();
    h.app.active_session.as_mut().unwrap().session_id = "sess-2".into();
    h.app.composer = "other draft".into();
    h.event(|id| DictationEvent::Transcribed(id, Ok("late".into())));
    h.frame(vec![]);
    assert_eq!(h.app.composer, "other draft");
    assert!(!h.app.dictation.is_active());

    h.record(AUDIO);
    h.app.open_req_id += 1;
    h.frame(vec![]);
    assert!(!h.app.dictation.is_active());
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn minimizing_cancels_the_recording() {
    let mut h = Harness::new();
    h.record(AUDIO);
    h.frame(vec![]);
    assert!(h.app.dictation.is_active());
    h.run(vec![], true, crate::ui::draw_composer);
    assert!(matches!(h.app.dictation.phase, Phase::Idle));
}

#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread")]
async fn recorder_problems_are_told_apart() {
    let mut h = Harness::new();
    h.record("exec sleep 30");
    h.app.stop_dictation();
    h.settle();
    assert!(h.composer_texts().contains("No audio was captured"));

    h.record("exit 1");
    let start = std::time::Instant::now();
    while h.app.dictation.is_active() {
        assert!(start.elapsed().as_secs() < 5);
        h.frame(vec![]);
    }
    assert!(h.composer_texts().contains("stopped unexpectedly"));

    h.app.dictation.recorder_override = Some(crate::dictation::RecorderCommand {
        program: "/nonexistent/recorder".into(),
        args: Vec::new(),
    });
    h.app.start_dictation();
    h.event(|id| DictationEvent::Checked(id, Ok(info(TranscriptionState::Ready))));
    assert!(h.composer_texts().contains("Could not start the recorder"));
}

#[tokio::test]
async fn not_ready_and_old_daemon_show_a_message() {
    let mut h = Harness::new();
    h.app.dictation.recorder_override = Some(crate::dictation::RecorderCommand {
        program: "unused".into(),
        args: Vec::new(),
    });
    h.app.start_dictation();
    h.event(|id| DictationEvent::Checked(id, Ok(info(TranscriptionState::NotInstalled))));
    let shown = h.composer_texts();
    assert!(shown.contains("Settings › Voice dictation"), "{shown}");
    assert!(shown.contains("Open settings"));

    h.app.start_dictation();
    h.event(|id| {
        DictationEvent::Checked(
            id,
            Err(BrowseError {
                status: Some(404),
                message: "HTTP 404: Not found".into(),
            }),
        )
    });
    assert!(h.composer_texts().contains("Update the tillr daemon"));
}

#[tokio::test]
async fn settings_card_states() {
    let mut h = Harness::new();
    let card = crate::dictation_ui::draw_settings_card;
    assert!(h.texts(card).contains("Loading"));

    h.app.dictation.settings.info = Some(info(TranscriptionState::NotInstalled));
    let shown = h.texts(card);
    for text in [
        "Download (500 MB)",
        "Base: faster",
        "Small: more accurate",
        "Auto-detect",
        "deleted afterwards",
    ] {
        assert!(shown.contains(text), "{text} missing in {shown}");
    }
    let before = h.app.dictation.settings.req_id;
    h.texts(card);
    assert_eq!(h.app.dictation.settings.req_id, before, "no polling");

    let mut running = info(TranscriptionState::Downloading);
    running.downloaded_bytes = 120_000_000;
    running.language = "xx".into();
    h.app.dictation.settings.info = Some(running);
    let shown = h.texts(card);
    assert!(shown.contains("120 MB of 500 MB"), "{shown}");
    assert!(shown.contains("Cancel download"));
    assert!(shown.contains("xx"));
    assert!(h.app.dictation.settings.req_id > before, "polls");

    let mut failed = info(TranscriptionState::Failed);
    failed.error = Some("disk full".into());
    h.app.dictation.settings.info = Some(failed);
    assert!(h.texts(card).contains("disk full"));

    h.app.dictation.settings.info = Some(info(TranscriptionState::Ready));
    assert!(h.texts(card).contains("Remove"));
}

#[tokio::test]
async fn minimizing_cancels_the_check() {
    let mut h = Harness::new();
    h.app.dictation.recorder_override = Some(crate::dictation::RecorderCommand {
        program: "unused".into(),
        args: Vec::new(),
    });
    h.app.start_dictation();
    let id = h.app.dictation.id;
    h.run(vec![], true, crate::ui::draw_composer);
    assert!(matches!(h.app.dictation.phase, Phase::Idle));
    h.app.handle_dictation_event(DictationEvent::Checked(
        id,
        Ok(info(TranscriptionState::Ready)),
    ));
    assert!(matches!(h.app.dictation.phase, Phase::Idle));
}

#[tokio::test]
async fn fresh_request_error_wins_over_the_old_one() {
    let mut h = Harness::new();
    let mut failed = info(TranscriptionState::Failed);
    failed.error = Some("disk full".into());
    h.app.dictation.settings.info = Some(failed);
    h.app.dictation.settings.error = Some("daemon unreachable".into());
    let shown = h.texts(crate::dictation_ui::draw_settings_card);
    assert!(shown.contains("daemon unreachable"), "{shown}");
    assert!(!shown.contains("disk full"));
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn clip_length_is_clamped() {
    let mut h = Harness::new();
    for (asked, used) in [(0, 1), (u64::MAX, 600)] {
        h.app.dictation.cancel();
        h.app.dictation.recorder_override = Some(crate::dictation::RecorderCommand {
            program: "/bin/sh".into(),
            args: vec!["-c".into(), AUDIO.into()],
        });
        h.app.start_dictation();
        let mut ready = info(TranscriptionState::Ready);
        ready.max_duration_sec = asked;
        h.event(|id| DictationEvent::Checked(id, Ok(ready)));
        assert!(matches!(&h.app.dictation.phase,
            Phase::Recording { max, .. } if max.as_secs() == used));
    }
}

/// Well under the tail: Stop must not wait for it on the UI thread.
const TEST_UI_BUDGET: std::time::Duration = std::time::Duration::from_secs(1);

/// Writes four bytes at once and four more shortly after.
const LATE_TAIL: &str = "printf abcd; sleep 0.3; printf efgh; exec sleep 30";

#[cfg(target_os = "linux")]
fn recorder_pid(h: &Harness) -> u32 {
    match &h.app.dictation.phase {
        Phase::Recording { capture, .. } => capture.pid().unwrap(),
        _ => panic!("not recording"),
    }
}

#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread")]
async fn stop_keeps_the_tail_without_blocking() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    // Loops because local port scanners also connect to fresh listeners.
    let server = tokio::spawn(async move {
        loop {
            let (mut sock, _) = listener.accept().await.unwrap();
            tokio::spawn(async move {
                let mut request = Vec::new();
                let mut buf = [0u8; 1024];
                while !(request.starts_with(b"POST /api/transcribe")
                    && request.ends_with(b"abcdefgh"))
                {
                    match sock.read(&mut buf).await {
                        Ok(n) if n > 0 => request.extend_from_slice(&buf[..n]),
                        _ => return,
                    }
                }
                let body = r#"{"text":"ok"}"#;
                let reply = format!(
                    "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\n\r\n{body}",
                    body.len()
                );
                sock.write_all(reply.as_bytes()).await.unwrap();
            });
        }
    });
    let mut h = Harness::new();
    h.record(LATE_TAIL);
    h.wait_audio();
    // Set after recording: the readiness check must not reach the one-shot server.
    h.app.client = crate::client::DaemonClient::new(&crate::config::AppConfig {
        base_url: url,
        auth_token: "test".into(),
        projects_root: None,
    })
    .unwrap();
    let start = std::time::Instant::now();
    h.app.stop_dictation();
    assert!(start.elapsed() < TEST_UI_BUDGET);
    h.settle();
    assert_eq!(
        h.app.dictation.pending,
        Some(PendingTranscript {
            text: "ok".into(),
            auto_send: false,
            stop_reason: StopReason::Manual,
        })
    );
    server.abort();
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn cancel_during_the_tail_kills_at_once() {
    let mut h = Harness::new();
    h.record(AUDIO);
    h.wait_audio();
    let pid = recorder_pid(&h);
    h.app.stop_dictation();
    h.app.dictation.cancel();
    assert!(!std::path::Path::new(&format!("/proc/{pid}")).exists());
}

fn find_rightmost_square_button(
    shapes: &[egui::epaint::ClippedShape],
) -> Option<(egui::Rect, egui::Color32)> {
    fn walk(shape: &egui::Shape, best: &mut Option<(egui::Rect, egui::Color32)>) {
        match shape {
            egui::Shape::Rect(r)
                if (r.rect.width() - 34.0).abs() < 0.5 && (r.rect.height() - 34.0).abs() < 0.5 =>
            {
                if best.is_none_or(|(b, _)| r.rect.right() > b.right()) {
                    *best = Some((r.rect, r.fill));
                }
            }
            egui::Shape::Vec(v) => v.iter().for_each(|s| walk(s, best)),
            _ => {}
        }
    }
    let mut best = None;
    for s in shapes {
        walk(&s.shape, &mut best);
    }
    best
}

fn find_rect_with_fill(
    shapes: &[egui::epaint::ClippedShape],
    color: egui::Color32,
) -> Option<egui::Rect> {
    fn walk(shape: &egui::Shape, color: egui::Color32) -> Option<egui::Rect> {
        match shape {
            egui::Shape::Rect(r) if r.fill == color && (r.rect.width() - 34.0).abs() < 0.5 => {
                Some(r.rect)
            }
            egui::Shape::Vec(v) => v.iter().find_map(|s| walk(s, color)),
            _ => None,
        }
    }
    shapes.iter().find_map(|s| walk(&s.shape, color))
}

fn find_text_rect(shapes: &[egui::epaint::ClippedShape], needle: &str) -> Option<egui::Rect> {
    fn walk(shape: &egui::Shape, needle: &str) -> Option<egui::Rect> {
        match shape {
            egui::Shape::Text(t) if t.galley.text().contains(needle) => {
                Some(egui::Rect::from_min_size(t.pos, t.galley.size()))
            }
            egui::Shape::Vec(v) => v.iter().find_map(|s| walk(s, needle)),
            _ => None,
        }
    }
    shapes.iter().find_map(|s| walk(&s.shape, needle))
}

fn collect_all_text(out: &egui::FullOutput) -> String {
    let mut all = String::new();
    for s in &out.shapes {
        collect(&s.shape, &mut all);
    }
    all
}

fn click_at(pos: egui::Pos2) -> Vec<egui::Event> {
    vec![
        egui::Event::PointerMoved(pos),
        egui::Event::PointerButton {
            pos,
            button: egui::PointerButton::Primary,
            pressed: true,
            modifiers: egui::Modifiers::NONE,
        },
        egui::Event::PointerButton {
            pos,
            button: egui::PointerButton::Primary,
            pressed: false,
            modifiers: egui::Modifiers::NONE,
        },
    ]
}

fn sample_image() -> (ImageAttachment, usize) {
    (
        ImageAttachment {
            name: "shot.png".into(),
            mime_type: "image/png".into(),
            data_base64: "AA==".into(),
        },
        1,
    )
}

#[test]
fn protocol_transcription_serde_auto_send() {
    let with_flag: TranscriptionInfo = serde_json::from_str(
        r#"{
            "model": "small",
            "language": "auto",
            "state": "ready",
            "downloadBytes": 500,
            "downloadedBytes": 500,
            "maxDurationSec": 60,
            "autoSend": true
        }"#,
    )
    .unwrap();
    assert!(with_flag.auto_send);

    let legacy: TranscriptionInfo = serde_json::from_str(
        r#"{
            "model": "base",
            "language": "en",
            "state": "ready",
            "downloadBytes": 100,
            "downloadedBytes": 100,
            "maxDurationSec": 60
        }"#,
    )
    .unwrap();
    assert!(!legacy.auto_send);

    let empty = serde_json::to_value(UpdateTranscriptionConfigRequest::default()).unwrap();
    assert_eq!(empty, serde_json::json!({}));

    let toggle = serde_json::to_value(UpdateTranscriptionConfigRequest {
        model: None,
        language: None,
        auto_send: Some(true),
    })
    .unwrap();
    assert_eq!(toggle, serde_json::json!({ "autoSend": true }));
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn checked_event_refreshes_settings_info_and_captures_auto_send() {
    let mut h = Harness::new();
    h.app.dictation.settings.info = Some(info_auto_send(false));
    h.record_with(AUDIO, info_auto_send(true));
    assert!(h.app.dictation.recording_auto_send());
    assert!(h.app.dictation.settings.info.as_ref().unwrap().auto_send);
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn manual_stop_auto_sends_in_idle_chat() {
    let mut h = Harness::new();
    h.record_with(AUDIO, info_auto_send(true));
    h.wait_audio();
    h.app.stop_dictation();
    h.event(|id| DictationEvent::Transcribed(id, Ok("  ship it  ".into())));
    h.frame(vec![]);

    assert_eq!(h.app.composer, "");
    assert_eq!(h.app.messages.len(), 1);
    assert_eq!(h.app.messages[0].text, "ship it");
    assert_eq!(
        h.app.active_session.as_ref().unwrap().status,
        SessionStatus::Running
    );
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn manual_stop_auto_queues_when_chat_running_or_has_queue() {
    let mut h = Harness::new();
    h.app.active_session.as_mut().unwrap().status = SessionStatus::Running;
    h.record_with(AUDIO, info_auto_send(true));
    h.wait_audio();
    h.app.stop_dictation();
    h.event(|id| DictationEvent::Transcribed(id, Ok(" follow up ".into())));
    h.frame(vec![]);

    assert_eq!(h.app.composer, "");
    assert_eq!(h.app.queued_messages.len(), 1);
    assert_eq!(h.app.queued_messages[0].text, "follow up");

    // Idle chat with an existing queue also queues instead of sending immediately.
    h.app.active_session.as_mut().unwrap().status = SessionStatus::Idle;
    h.record_with(AUDIO, info_auto_send(true));
    h.wait_audio();
    h.app.stop_dictation();
    h.event(|id| DictationEvent::Transcribed(id, Ok("second".into())));
    h.frame(vec![]);

    assert_eq!(h.app.composer, "");
    assert_eq!(h.app.queued_messages.len(), 2);
    assert_eq!(h.app.queued_messages[1].text, "second");
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn manual_stop_auto_sends_on_home_new_chat() {
    let mut h = Harness::new();
    h.app.active_session = None;
    h.app.home_agent = AgentType::Claude;
    h.app.launch_cwd = "/tmp".into();
    h.record_with(AUDIO, info_auto_send(true));
    h.wait_audio();
    h.app.stop_dictation();
    h.event(|id| DictationEvent::Transcribed(id, Ok("  start project  ".into())));
    h.frame(vec![]);

    assert_eq!(h.app.composer, "");
    assert!(h.app.opening_session);
    assert_eq!(
        h.app
            .pending_initial_message
            .as_ref()
            .map(|(t, _)| t.as_str()),
        Some("start project")
    );
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn auto_send_false_inserts_without_sending() {
    let mut h = Harness::new();
    h.record_with(AUDIO, info_auto_send(false));
    h.wait_audio();
    h.app.stop_dictation();
    h.event(|id| DictationEvent::Transcribed(id, Ok("draft only".into())));
    h.frame(vec![]);

    assert_eq!(h.app.composer, "draft only");
    assert!(h.app.messages.is_empty());
    assert_eq!(
        h.app.active_session.as_ref().unwrap().status,
        SessionStatus::Idle
    );
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn max_duration_stop_inserts_without_sending() {
    let mut h = Harness::new();
    h.record_with(AUDIO, info_auto_send(true));
    h.wait_audio();
    h.app.stop_dictation_with_reason(StopReason::MaxDuration);
    h.event(|id| DictationEvent::Transcribed(id, Ok("cut off".into())));
    h.frame(vec![]);

    assert_eq!(h.app.composer, "cut off");
    assert!(h.app.messages.is_empty());
    assert_eq!(
        h.app.active_session.as_ref().unwrap().status,
        SessionStatus::Idle
    );

    // Triggering the timeout path inside dictation_tick also marks MaxDuration.
    h.app.composer.clear();
    h.record_with(AUDIO, info_auto_send(true));
    if let Phase::Recording { max, .. } = &mut h.app.dictation.phase {
        *max = std::time::Duration::ZERO;
    }
    h.app.dictation_tick(false);
    assert!(matches!(
        h.app.dictation.phase,
        Phase::Transcribing {
            stop_reason: StopReason::MaxDuration,
            auto_send: true,
            ..
        }
    ));
    h.event(|id| DictationEvent::Transcribed(id, Ok("timed out".into())));
    h.frame(vec![]);
    assert_eq!(h.app.composer, "timed out");
    assert!(h.app.messages.is_empty());
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn existing_draft_or_images_inserts_without_sending() {
    let mut h = Harness::new();
    h.app.composer = "prefix".into();
    let id = h.composer_id();
    crate::ui::set_composer_cursor(&h.ctx, id, 6);
    h.record_with(AUDIO, info_auto_send(true));
    h.wait_audio();
    h.app.stop_dictation();
    h.event(|id| DictationEvent::Transcribed(id, Ok("suffix".into())));
    h.frame(vec![]);

    assert_eq!(h.app.composer, "prefix suffix");
    assert!(h.app.messages.is_empty());

    h.app.composer.clear();
    h.app.pending_images.push(sample_image());
    h.record_with(AUDIO, info_auto_send(true));
    h.wait_audio();
    h.app.stop_dictation();
    h.event(|id| DictationEvent::Transcribed(id, Ok("caption".into())));
    h.frame(vec![]);

    assert_eq!(h.app.composer, "caption");
    assert_eq!(h.app.pending_images.len(), 1);
    assert!(h.app.messages.is_empty());
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn blocked_send_inserts_without_sending() {
    // Native launch blocked (API key mode without configured key).
    let mut h = Harness::new();
    h.app.active_session = None;
    h.app.home_agent = AgentType::Native;
    h.app.launch_cwd = "/tmp".into();
    h.app.native_billing_choice = Some(crate::protocol::NativeBillingMode::ApiKey);
    h.app.right_sidebar.provider_keys[5] = Some(crate::protocol::ProviderKeyInfo {
        agent: AgentType::Native,
        env_var: "ANTHROPIC_API_KEY".into(),
        configured: false,
        source: "none".into(),
        masked_key: None,
        cli_login: None,
    });
    assert!(h.app.native_launch_blocked());

    h.record_with(AUDIO, info_auto_send(true));
    h.wait_audio();
    h.app.stop_dictation();
    h.event(|id| DictationEvent::Transcribed(id, Ok("needs key".into())));
    h.frame(vec![]);

    assert_eq!(h.app.composer, "needs key");
    assert!(h.app.pending_initial_message.is_none());

    // Pending initial message already in flight.
    h.app.composer.clear();
    h.app.home_agent = AgentType::Claude;
    h.app.pending_initial_message = Some(("starting".into(), Vec::new()));
    h.record_with(AUDIO, info_auto_send(true));
    h.wait_audio();
    h.app.stop_dictation();
    h.event(|id| DictationEvent::Transcribed(id, Ok("wait".into())));
    h.frame(vec![]);

    assert_eq!(h.app.composer, "wait");
    assert_eq!(
        h.app
            .pending_initial_message
            .as_ref()
            .map(|(t, _)| t.as_str()),
        Some("starting")
    );
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn cancel_and_chat_switch_discard_auto_send() {
    let mut h = Harness::new();
    h.record_with(AUDIO, info_auto_send(true));
    h.wait_audio();
    h.app.stop_dictation();
    let stale = h.app.dictation.id;
    h.app.dictation.cancel();
    h.app
        .handle_dictation_event(DictationEvent::Transcribed(stale, Ok("late".into())));
    h.frame(vec![]);
    assert_eq!(h.app.composer, "");
    assert!(h.app.messages.is_empty());

    h.record_with(AUDIO, info_auto_send(true));
    h.wait_audio();
    h.app.stop_dictation();
    h.app.active_session.as_mut().unwrap().session_id = "sess-2".into();
    h.app.composer = "other".into();
    h.event(|id| DictationEvent::Transcribed(id, Ok("wrong chat".into())));
    h.frame(vec![]);
    assert_eq!(h.app.composer, "other");
    assert!(h.app.messages.is_empty());
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn empty_speech_and_error_preserve_draft_and_never_send() {
    let mut h = Harness::new();
    h.app.composer = "keep me".into();
    h.record_with(AUDIO, info_auto_send(true));
    h.wait_audio();
    h.app.stop_dictation();
    h.event(|id| DictationEvent::Transcribed(id, Ok("   ".into())));
    let shown = h.composer_texts();
    assert!(shown.contains("No speech was recognized"), "{shown}");
    assert_eq!(h.app.composer, "keep me");
    assert!(h.app.messages.is_empty());

    h.record_with(AUDIO, info_auto_send(true));
    h.wait_audio();
    h.app.stop_dictation();
    h.event(|id| {
        DictationEvent::Transcribed(
            id,
            Err(BrowseError {
                status: Some(500),
                message: "boom".into(),
            }),
        )
    });
    let shown = h.composer_texts();
    assert!(shown.contains("Transcription failed: boom"), "{shown}");
    assert_eq!(h.app.composer, "keep me");
    assert!(h.app.messages.is_empty());
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn recording_confirm_button_reflects_auto_send_mode() {
    // Auto-send on idle chat -> ACCENT fill & "Stop and send" tooltip.
    let mut h = Harness::new();
    h.record_with(AUDIO, info_auto_send(true));
    let out = h.frame(vec![]);
    let btn = find_rect_with_fill(&out.shapes, crate::theme::ACCENT).expect("send button");
    let hover_out = h.frame(vec![egui::Event::PointerMoved(btn.center())]);
    // egui shows tooltips after a short hover delay; advance pointer hover across frames.
    let mut text = collect_all_text(&hover_out);
    for _ in 0..3 {
        text = collect_all_text(&h.frame(vec![egui::Event::PointerMoved(btn.center())]));
    }
    assert!(text.contains("Stop and send"), "{text}");

    // Running chat -> BG_ELEVATED fill & "Stop and queue" tooltip.
    h.app.dictation.cancel();
    h.app.active_session.as_mut().unwrap().status = SessionStatus::Running;
    h.record_with(AUDIO, info_auto_send(true));
    h.frame(vec![]);
    let mut text = String::new();
    for _ in 0..3 {
        text = collect_all_text(&h.frame(vec![egui::Event::PointerMoved(btn.center())]));
    }
    assert!(text.contains("Stop and queue"), "{text}");
    assert!(
        find_rect_with_fill(&h.frame(vec![]).shapes, crate::theme::RED).is_none(),
        "queue button should not use red stop fill"
    );

    // Non-empty draft disables auto-send -> RED stop button & "Stop recording and transcribe".
    h.app.composer = "existing draft".into();
    let out = h.frame(vec![]);
    let red_btn = find_rect_with_fill(&out.shapes, crate::theme::RED).expect("red stop button");
    let mut text = String::new();
    for _ in 0..3 {
        text = collect_all_text(&h.frame(vec![egui::Event::PointerMoved(red_btn.center())]));
    }
    assert!(text.contains("Stop recording and transcribe"), "{text}");

    // auto_send: false also shows RED stop button.
    h.app.composer.clear();
    h.app.dictation.cancel();
    h.record_with(AUDIO, info_auto_send(false));
    let out = h.frame(vec![]);
    assert!(find_rect_with_fill(&out.shapes, crate::theme::RED).is_some());

    // Idle chat with queued_messages also shows "Stop and queue".
    h.app.dictation.cancel();
    h.app.active_session.as_mut().unwrap().status = SessionStatus::Idle;
    h.app.queued_messages.push(QueuedMessage {
        id: "q1".into(),
        text: "queued".into(),
        images: Vec::new(),
    });
    h.record_with(AUDIO, info_auto_send(true));
    let out = h.frame(vec![]);
    let (queue_btn, queue_fill) = find_rightmost_square_button(&out.shapes).expect("queue button");
    assert_eq!(queue_fill, crate::theme::BG_ELEVATED);
    let mut text = String::new();
    for _ in 0..3 {
        text = collect_all_text(&h.frame(vec![egui::Event::PointerMoved(queue_btn.center())]));
    }
    assert!(text.contains("Stop and queue"), "{text}");
}

#[tokio::test(flavor = "multi_thread")]
async fn settings_card_auto_send_toggle_sends_update_request() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let (body_tx, body_rx) = tokio::sync::oneshot::channel::<String>();
    let server = tokio::spawn(async move {
        let mut body_tx = Some(body_tx);
        loop {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut req = Vec::new();
            let mut buf = [0u8; 1024];
            loop {
                let n = sock.read(&mut buf).await.unwrap_or(0);
                if n == 0 {
                    break;
                }
                req.extend_from_slice(&buf[..n]);
                if let Some(pos) = req.windows(4).position(|w| w == b"\r\n\r\n") {
                    let headers = String::from_utf8_lossy(&req[..pos]);
                    let content_len = headers
                        .lines()
                        .find_map(|l| {
                            l.to_ascii_lowercase()
                                .strip_prefix("content-length:")
                                .and_then(|v| v.trim().parse::<usize>().ok())
                        })
                        .unwrap_or(0);
                    if req.len() >= pos + 4 + content_len {
                        let req_body =
                            String::from_utf8_lossy(&req[pos + 4..pos + 4 + content_len])
                                .to_string();
                        if headers.starts_with("PUT /api/transcription/config")
                            && let Some(tx) = body_tx.take()
                        {
                            let _ = tx.send(req_body);
                        }
                        let reply_body = r#"{"model":"small","language":"auto","state":"ready","downloadBytes":500000000,"downloadedBytes":500000000,"maxDurationSec":60,"autoSend":true}"#;
                        let reply = format!(
                            "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\n\r\n{reply_body}",
                            reply_body.len()
                        );
                        let _ = sock.write_all(reply.as_bytes()).await;
                        break;
                    }
                }
            }
        }
    });

    let mut h = Harness::new();
    h.app.client = crate::client::DaemonClient::new(&crate::config::AppConfig {
        base_url: url,
        auth_token: "test".into(),
        projects_root: None,
    })
    .unwrap();
    h.app.dictation.settings.info = Some(info_auto_send(false));
    let card = crate::dictation_ui::draw_settings_card;
    h.run(vec![], false, card);
    let out = h.run(vec![], false, card);
    let rect = find_text_rect(&out.shapes, "Send immediately after dictation")
        .expect("auto-send checkbox label");
    h.run(click_at(rect.center()), false, card);

    let sent = tokio::time::timeout(std::time::Duration::from_secs(5), body_rx)
        .await
        .expect("timed out waiting for PUT")
        .expect("channel closed");
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&sent).unwrap(),
        serde_json::json!({ "autoSend": true })
    );
    let start = std::time::Instant::now();
    while h.app.dictation.settings.saving {
        assert!(start.elapsed().as_secs() < 5);
        h.app.poll_channels();
        std::thread::sleep(std::time::Duration::from_millis(5));
    }
    assert!(h.app.dictation.settings.info.as_ref().unwrap().auto_send);
    server.abort();
}
