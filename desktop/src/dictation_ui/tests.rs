use crate::client::BrowseError;
use crate::dictation::{DictationEvent, Phase};
use crate::protocol::{TranscriptionInfo, TranscriptionModel, TranscriptionState};
use crate::state::{ActiveSession, TillrApp};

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
        conversation_id: None,
        title: "Test".into(),
        status: crate::protocol::SessionStatus::Idle,
        model: None,
        chrome: false,
        effort: None,
        disable_skills: false,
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
    }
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
    fn record(&mut self, script: &str) {
        self.app.dictation.recorder_override = Some(crate::dictation::RecorderCommand {
            program: "/bin/sh".into(),
            args: vec!["-c".into(), script.into()],
        });
        self.app.start_dictation();
        self.event(|id| DictationEvent::Checked(id, Ok(info(TranscriptionState::Ready))));
        assert!(matches!(self.app.dictation.phase, Phase::Recording { .. }));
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
    assert_eq!(h.app.dictation.pending.as_deref(), Some("ok"));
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
