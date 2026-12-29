use super::*;
use crate::app::ActiveSession;
use crate::client::{DaemonClient, StreamSignal};
use crate::protocol::{AgentType, BrowserActive, SequencedEvent, StreamEventPayload};
use ratatui::{Terminal, backend::TestBackend};
use std::time::{Duration, Instant};
use tokio::sync::mpsc;

/// App on a closed port, with the action channel kept to observe outgoing requests.
fn app() -> (App, mpsc::UnboundedReceiver<AppAction>) {
    let cfg = crate::config::TuiConfig {
        base_url: "http://127.0.0.1:1".into(),
        auth_token: "test".into(),
        projects_root: None,
    };
    let (tx, rx) = mpsc::unbounded_channel();
    let (stx, _srx) = mpsc::unbounded_channel();
    let client = DaemonClient::new(&cfg).unwrap();
    let mut app = App::new(client, tx, stx, String::new(), None);
    open_chat(&mut app, "s1");
    (app, rx)
}

fn open_chat(app: &mut App, id: &str) {
    let mut s = ActiveSession::new_draft(AgentType::Claude, "/tmp".into(), None);
    s.draft = false;
    s.session_id = id.into();
    app.active_session = Some(s);
}

fn request(id: &str) -> PendingApproval {
    PendingApproval {
        session_id: "s1".into(),
        request_id: id.into(),
        action: "Run a command".into(),
        details: Some("Potentially destructive".into()),
        tool: Some("Bash".into()),
        session_grantable: true,
        preview: Some("rm -rf build".into()),
        hidden: false,
        sending: false,
        error: None,
    }
}

fn key(code: KeyCode) -> KeyEvent {
    KeyEvent::new(code, KeyModifiers::NONE)
}

fn alt(c: char) -> KeyEvent {
    KeyEvent::new(KeyCode::Char(c), KeyModifiers::ALT)
}

fn arm(app: &mut App) {
    app.approval_shown_at = Some(Instant::now() - Duration::from_millis(QUESTION_ARM_MS + 100));
}

fn shown(app: &App) -> Option<(&str, usize)> {
    match &app.modal {
        Some(Modal::Approval(m)) => Some((&m.request_id, m.selected)),
        _ => None,
    }
}

async fn decided(
    rx: &mut mpsc::UnboundedReceiver<AppAction>,
) -> (String, String, ApprovalDecision) {
    loop {
        if let AppAction::ApprovalDecided {
            session_id,
            request_id,
            decision,
            ..
        } = rx.recv().await.unwrap()
        {
            return (session_id, request_id, decision);
        }
    }
}

fn event(app: &mut App, seq: u64, payload: StreamEventPayload) {
    app.handle_stream_signal(StreamSignal::Event {
        session_id: "s1".into(),
        event: SequencedEvent {
            seq,
            timestamp: String::new(),
            event: payload,
        },
    });
}

fn render(app: &mut App, w: u16, h: u16) -> String {
    let mut term = Terminal::new(TestBackend::new(w, h)).unwrap();
    term.draw(|f| crate::ui::draw(f, app)).unwrap();
    let buf = term.backend().buffer().clone();
    (0..h)
        .map(|y| {
            (0..w)
                .map(|x| buf[(x, y)].symbol().to_string())
                .collect::<String>()
                + "\n"
        })
        .collect()
}

fn status() -> SessionBrowserStatus {
    SessionBrowserStatus {
        available: true,
        enabled: true,
        connected: true,
        ..Default::default()
    }
}

#[test]
fn parses_approval_and_browser_events() {
    let a: StreamEventPayload = serde_json::from_str(
        r#"{"type":"approval_requested","requestId":"r1","action":"Run","tool":"Bash","sessionGrantable":true,"preview":"ls"}"#,
    )
    .unwrap();
    assert!(matches!(
        a,
        StreamEventPayload::ApprovalRequested { ref request_id, session_grantable: true, .. }
            if request_id == "r1"
    ));
    let b: StreamEventPayload = serde_json::from_str(
        r#"{"type":"browser_status","browser":{"available":true,"enabled":true,"connected":false,"active":{"site":null},"approvalsRequired":true}}"#,
    )
    .unwrap();
    let StreamEventPayload::BrowserStatus { browser } = b else {
        panic!("not a browser status")
    };
    assert_eq!(browser.active, Some(BrowserActive { site: None }));
    assert!(browser.approvals_required);
    assert_eq!(
        serde_json::to_string(&ApprovalDecision::ApproveSession).unwrap(),
        r#""approve_session""#
    );
}

#[tokio::test]
async fn approval_keys_are_ignored_until_armed_and_default_is_deny() {
    let (mut app, mut rx) = app();
    app.on_approval_requested(request("r1"));
    for code in [KeyCode::Right, KeyCode::Tab, KeyCode::Enter] {
        app.handle_key(key(code));
    }
    assert_eq!(shown(&app), Some(("r1", 0)));
    assert!(!app.pending_approvals[0].sending);
    arm(&mut app);
    app.handle_key(key(KeyCode::Enter));
    assert_eq!(
        decided(&mut rx).await,
        ("s1".into(), "r1".into(), ApprovalDecision::Deny)
    );
    assert!(app.modal.is_none());
}

#[tokio::test]
async fn approval_selects_allow_session_only_when_grantable() {
    let (mut app, mut rx) = app();
    app.on_approval_requested(request("r1"));
    arm(&mut app);
    for _ in 0..5 {
        app.handle_key(key(KeyCode::Right));
    }
    app.handle_key(key(KeyCode::Enter));
    assert_eq!(decided(&mut rx).await.2, ApprovalDecision::ApproveSession);

    app.on_approval_requested(PendingApproval {
        session_grantable: false,
        ..request("r2")
    });
    arm(&mut app);
    for _ in 0..5 {
        app.handle_key(key(KeyCode::Right));
    }
    app.handle_key(key(KeyCode::Enter));
    assert_eq!(decided(&mut rx).await.2, ApprovalDecision::Approve);
}

#[tokio::test]
async fn esc_hides_without_answering_and_alt_p_reopens_on_deny() {
    let (mut app, _rx) = app();
    app.on_approval_requested(request("r1"));
    arm(&mut app);
    app.handle_key(key(KeyCode::Right));
    app.handle_key(key(KeyCode::Esc));
    assert!(app.modal.is_none());
    assert!(!app.pending_approvals[0].sending);
    assert!(app.browser_banner()[0].contains("Alt+P"));
    app.open_next_request();
    assert!(app.modal.is_none(), "hidden requests stay put aside");
    app.handle_key(alt('P'));
    assert_eq!(shown(&app), Some(("r1", 0)));
}

#[tokio::test]
async fn several_requests_and_questions_are_served_one_at_a_time() {
    let (mut app, mut rx) = app();
    app.on_approval_requested(request("r1"));
    app.on_approval_requested(request("r2"));
    event(
        &mut app,
        1,
        StreamEventPayload::UserQuestion {
            request_id: "q1".into(),
            question: "Which?".into(),
            options: None,
            multi_select: false,
            question_index: None,
            question_total: None,
        },
    );
    assert_eq!(shown(&app), Some(("r1", 0)));
    arm(&mut app);
    app.handle_key(key(KeyCode::Enter));
    assert_eq!(decided(&mut rx).await.1, "r1");
    assert_eq!(shown(&app), Some(("r2", 0)));
    // The next one is armed again.
    app.handle_key(key(KeyCode::Enter));
    assert_eq!(shown(&app), Some(("r2", 0)));
    arm(&mut app);
    app.handle_key(key(KeyCode::Enter));
    assert!(matches!(app.modal, Some(Modal::Question(_))));
}

#[tokio::test]
async fn request_resolved_elsewhere_closes_the_overlay() {
    let (mut app, _rx) = app();
    app.on_approval_requested(request("r1"));
    event(
        &mut app,
        1,
        StreamEventPayload::McpRequestResolved {
            request_id: "r1".into(),
            outcome: Some("timeout".into()),
            answer: None,
        },
    );
    assert!(app.modal.is_none());
    assert!(app.pending_approvals.is_empty());
    assert_eq!(app.status_banner, "Permission request expired");
}

#[tokio::test]
async fn late_and_failed_decisions_are_reported() {
    let (mut app, _rx) = app();
    app.on_approval_requested(request("r1"));
    arm(&mut app);
    app.handle_key(key(KeyCode::Enter));
    app.on_approval_decided("s1", "r1", ApprovalDecision::Deny, Err("boom".into()));
    assert_eq!(shown(&app), Some(("r1", 0)));
    assert_eq!(app.pending_approvals[0].error.as_deref(), Some("boom"));
    assert!(render(&mut app, 80, 24).contains("Not sent: boom"));
    app.on_approval_decided("s1", "r1", ApprovalDecision::Approve, Ok(false));
    assert!(app.pending_approvals.is_empty());
    assert!(app.status_banner.contains("was not applied"));
}

#[tokio::test]
async fn switching_chat_never_answers_the_old_request() {
    let (mut app, mut rx) = app();
    app.on_approval_requested(request("r1"));
    arm(&mut app);
    open_chat(&mut app, "s2");
    app.handle_key(key(KeyCode::Enter));
    assert!(app.modal.is_none());
    assert!(app.pending_approvals.is_empty());
    assert!(rx.try_recv().is_err());
}

#[tokio::test]
async fn overlay_wraps_scrolls_and_neutralizes_control_characters() {
    let (mut app, _rx) = app();
    let preview = (0..40).map(|i| format!("line{i}\n")).collect::<String>();
    app.on_approval_requested(PendingApproval {
        preview: Some(format!("echo\u{1b}[2J \u{202e}x\n{preview}LAST")),
        ..request("r1")
    });
    let text = render(&mut app, 70, 20);
    assert!(text.contains("Permission request · Bash"), "{text}");
    assert!(text.contains("echo\u{fffd}[2J \u{fffd}x"), "{text}");
    assert!(text.contains("more lines"), "{text}");
    assert!(
        text.contains("▶[ Deny ]") && text.contains("[ Allow session ]"),
        "{text}"
    );
    assert!(!text.contains("LAST"));
    app.handle_key(key(KeyCode::End));
    let text = render(&mut app, 70, 20);
    assert!(text.contains("LAST") && text.contains("↓ 0 more"), "{text}");
}

#[test]
fn wrapping_keeps_every_character() {
    let text = "a   bb ccccccccccccccccc  d 漢字漢字漢字";
    assert_eq!(wrap_all(text, 7).concat(), text);
    assert!(wrap_all(text, 7).iter().all(|l| l.width() <= 7));
}

#[tokio::test]
async fn browser_status_ignores_late_and_foreign_responses() {
    let (mut app, _rx) = app();
    app.fetch_browser_status();
    let late = app.browser.gen_id;
    event(
        &mut app,
        1,
        StreamEventPayload::BrowserStatus { browser: status() },
    );
    app.on_browser_loaded("s1", late, Ok(Some(SessionBrowserStatus::default())));
    assert_eq!(app.browser_status(), Some(&status()));
    let current = app.browser.gen_id;
    app.on_browser_loaded("s2", current, Ok(Some(SessionBrowserStatus::default())));
    // 404 from an older daemon keeps the chat as it is.
    app.on_browser_loaded("s1", current, Ok(None));
    assert_eq!(app.browser_status(), Some(&status()));
    open_chat(&mut app, "s2");
    assert_eq!(app.browser_status(), None);
}

#[tokio::test]
async fn browser_banner_and_stop_shortcut() {
    let (mut app, mut rx) = app();
    app.on_browser_status(
        "s1",
        SessionBrowserStatus {
            active: Some(BrowserActive {
                site: Some("example.com".into()),
            }),
            waiting_for_site: Some("other.test".into()),
            ..status()
        },
    );
    let text = render(&mut app, 90, 24);
    assert!(
        text.contains("● Alt+w stop · Browser: example.com"),
        "{text}"
    );
    assert!(
        text.contains("Click Allow in Chrome on the computer to open other.test."),
        "{text}"
    );
    app.handle_key(alt('w'));
    loop {
        if let AppAction::BrowserGrantSet { session_id, .. } = rx.recv().await.unwrap() {
            assert_eq!(session_id, "s1");
            break;
        }
    }
    let current = app.browser.gen_id;
    app.on_browser_set("s1", current, Err("HTTP 409: busy".into()));
    assert!(app.browser_status().unwrap().enabled);
    assert!(app.status_banner.contains("busy"));
}

#[test]
fn browser_option_rows_follow_the_status() {
    let (mut app, _rx) = app();
    assert!(app.browser_option_rows().is_empty());
    app.on_browser_status(
        "s1",
        SessionBrowserStatus {
            connected: false,
            approvals_required: true,
            ..status()
        },
    );
    let rows = app.browser_option_rows();
    assert_eq!(
        (rows[0].label.as_str(), rows[0].desc.as_deref()),
        ("Browser", Some("Chrome not connected"))
    );
    assert!(matches!(rows[0].kind, ItemKind::Toggle { on: true, .. }));
    assert_eq!(rows[1].label.trim(), "This chat runs with approvals");

    app.on_browser_status(
        "s1",
        SessionBrowserStatus {
            unavailable_reason: Some("This agent cannot ask for approval.".into()),
            ..Default::default()
        },
    );
    let rows = app.browser_option_rows();
    assert!(
        rows.iter()
            .all(|r| !matches!(r.kind, ItemKind::Toggle { .. }))
    );
    assert!(rows[1].label.contains("cannot ask for approval"));
}

fn browser_off() -> SessionBrowserStatus {
    SessionBrowserStatus {
        enabled: false,
        ..status()
    }
}

/// Waits for the status re-read, skipping the results of the PUTs themselves.
async fn reread(rx: &mut mpsc::UnboundedReceiver<AppAction>) {
    tokio::time::timeout(Duration::from_secs(5), async {
        while !matches!(
            rx.recv().await.unwrap(),
            AppAction::BrowserStatusLoaded { .. }
        ) {}
    })
    .await
    .expect("status was not read again");
}

#[tokio::test]
async fn stop_overtaking_an_enable_ignores_its_late_result_and_rereads() {
    let (mut app, mut rx) = app();
    app.on_browser_status("s1", browser_off());
    app.set_browser(true);
    let enable = app.browser.gen_id;
    app.handle_key(alt('w'));
    let stop = app.browser.gen_id;
    assert_ne!(enable, stop, "Stop must act while an enable is in flight");

    app.on_browser_set("s1", stop, Ok(browser_off()));
    app.on_browser_set("s1", enable, Ok(status()));
    assert_eq!(app.status_banner, "Browser off for this chat");
    reread(&mut rx).await;

    // The server applied the enable last: say so, even with no page open.
    let current = app.browser.gen_id;
    app.on_browser_loaded("s1", current, Ok(Some(status())));
    assert!(app.browser_banner()[0].contains("Browser still on"));
}

#[tokio::test]
async fn superseded_enable_keeps_stop_pending_until_both_writes_end() {
    let (mut app, mut rx) = app();
    app.on_browser_status("s1", browser_off());
    app.set_browser(true);
    let enable = app.browser.gen_id;
    app.stop_browser();
    let stop = app.browser.gen_id;

    app.on_browser_set("s1", enable, Err("slow".into()));
    assert_eq!(app.status_banner, "Updating browser access...");
    // Still waiting for the Stop: another enable is held back.
    app.set_browser(true);
    assert_eq!(app.browser.gen_id, stop);
    app.on_browser_set("s1", stop, Ok(browser_off()));
    assert_eq!(app.status_banner, "Browser off for this chat");
    reread(&mut rx).await;
}

#[tokio::test]
async fn shift_w_stops_the_browser_from_the_approval_overlay() {
    let (mut app, _rx) = app();
    app.on_browser_status("s1", status());
    app.on_approval_requested(request("r1"));
    app.handle_key(alt('W'));
    assert_eq!(app.status_banner, "Updating browser access...");
    assert_eq!(shown(&app), Some(("r1", 0)));
}

#[tokio::test]
async fn fetch_browser_status_defers_during_in_flight_put() {
    let (mut app, mut rx) = app();
    app.on_browser_status("s1", browser_off());
    app.set_browser(true);
    let put_gen = app.browser.gen_id;

    // A status read while a PUT is in flight must not bump gen_id or send a competing GET.
    app.fetch_browser_status();
    assert_eq!(app.browser.gen_id, put_gen);
    assert!(app.browser.reread);
    let mut saw_get = false;
    while let Ok(action) = rx.try_recv() {
        if matches!(action, AppAction::BrowserStatusLoaded { .. }) {
            saw_get = true;
        }
    }
    assert!(!saw_get, "GET must be deferred while PUT is in flight");

    // The PUT response is NOT dropped, and completing it triggers the deferred reread.
    app.on_browser_set("s1", put_gen, Ok(status()));
    assert_eq!(app.browser_status(), Some(&status()));
    assert_eq!(app.status_banner, "Browser on for this chat");
    assert!(!app.browser.reread);
    assert!(app.browser.in_flight.is_none());
    reread(&mut rx).await;
}

#[tokio::test]
async fn alt_w_stops_browser_across_modals_and_ignores_ctrl_alt_w() {
    use crate::app::{PopupKind, PopupState, QuestionModal};
    use crate::popup::Popup;
    use crate::side_agent::SideDiffModal;

    let ctrl_alt_w = KeyEvent::new(
        KeyCode::Char('w'),
        KeyModifiers::CONTROL | KeyModifiers::ALT,
    );
    let ctrl_alt_upper_w = KeyEvent::new(
        KeyCode::Char('W'),
        KeyModifiers::CONTROL | KeyModifiers::ALT,
    );

    let modals = || {
        vec![
            Modal::Question(QuestionModal::default()),
            Modal::Popup(PopupState {
                kind: PopupKind::Options,
                popup: Popup::new("Options", Vec::new()),
            }),
            Modal::Help,
            Modal::SystemDetail,
            Modal::SideDiff(SideDiffModal {
                side_id: "side1".into(),
                branch: None,
                diff: None,
                error: None,
                scroll: 0,
            }),
            Modal::Approval(ApprovalModal::new("r1".into())),
        ]
    };

    for (idx, modal) in modals().into_iter().enumerate() {
        let (mut app, _rx) = app();
        app.on_browser_status("s1", status());
        app.on_approval_requested(request("r1"));
        if matches!(modal, Modal::Question(_)) {
            event(
                &mut app,
                1,
                StreamEventPayload::UserQuestion {
                    request_id: "q1".into(),
                    question: "Which?".into(),
                    options: None,
                    multi_select: false,
                    question_index: None,
                    question_total: None,
                },
            );
        }
        app.modal = Some(modal);
        app.status_banner.clear();

        // Ctrl+Alt+w / Ctrl+Alt+W must NOT trigger browser stop.
        app.handle_key(ctrl_alt_w);
        app.handle_key(ctrl_alt_upper_w);
        assert!(
            app.browser.in_flight.is_none(),
            "modal index {idx}: Ctrl+Alt+w must not stop browser"
        );

        // Alt+w MUST trigger browser stop even with this modal open.
        app.handle_key(alt('w'));
        assert_eq!(
            app.browser.in_flight.map(|(_, enabled)| enabled),
            Some(false),
            "modal index {idx}: Alt+w must stop browser"
        );
        assert_eq!(app.status_banner, "Updating browser access...");
        assert!(app.modal.is_some(), "modal index {idx} stays open");
    }
}

#[tokio::test]
async fn draft_open_and_install_clear_stale_approval_and_draft_resets_browser() {
    use crate::protocol::{ConversationSummary, CreateSessionResponse, SessionStatus};

    // start_draft clears stale approval and resets browser state including stop_wanted.
    let (mut app, _rx) = app();
    app.on_browser_status("s1", status());
    app.set_browser(false);
    app.browser.reread = true;
    app.on_approval_requested(request("r1"));
    assert!(app.browser.stop_wanted.is_some());
    assert!(matches!(app.modal, Some(Modal::Approval(_))));

    app.start_draft(AgentType::Claude, "/tmp".into(), None);
    assert!(app.modal.is_none());
    assert!(app.pending_approvals.is_empty());
    assert!(app.browser.status.is_none());
    assert!(app.browser.in_flight.is_none());
    assert!(!app.browser.reread);
    assert!(app.browser.stop_wanted.is_none());

    // open_conversation clears stale approval.
    let (mut app, _rx) = self::app();
    app.on_approval_requested(request("r1"));
    app.open_conversation(&ConversationSummary {
        id: "c2".into(),
        agent: AgentType::Claude,
        title: "Other".into(),
        cwd: "/tmp".into(),
        project_cwd: None,
        updated_at: String::new(),
        running: false,
        running_subagents: 0,
        automated: false,
    });
    assert!(app.modal.is_none());
    assert!(app.pending_approvals.is_empty());

    // install_session (via SessionCreated) syncs approvals and closes a stale Modal::Approval.
    let (mut app, _rx) = self::app();
    app.on_approval_requested(request("r1"));
    let resp = CreateSessionResponse {
        session_id: "s2".into(),
        agent: AgentType::Claude,
        cwd: "/tmp".into(),
        project_cwd: None,
        conversation_id: Some("c2".into()),
        status: SessionStatus::Idle,
        latest_seq: None,
        resume_from_seq: None,
        model: None,
        chrome: None,
        effort: None,
        effort_pending: None,
        disable_skills: None,
        safe_mode: None,
        enabled_mcps: None,
        worktree_path: None,
        worktree_branch: None,
        queued_messages: Vec::new(),
        interrupted: None,
        subagents: None,
        side_agents: Vec::new(),
        handoff_from_session_id: None,
    };
    app.handle_action(AppAction::SessionCreated {
        req_id: app.open_req_id,
        title: "Other".into(),
        permission_mode: None,
        result: Ok(resp),
    });
    assert!(app.modal.is_none());
    assert!(app.pending_approvals.is_empty());
}

#[test]
fn browser_tools_label_approve_session_as_allow_on_this_site() {
    for tool in ["browser_click", "browser_type"] {
        let (mut app, _rx) = app();
        app.on_approval_requested(PendingApproval {
            tool: Some(tool.into()),
            ..request("r1")
        });
        let text = render(&mut app, 80, 24);
        assert!(text.contains("[ Allow on this site ]"), "{tool}: {text}");
        assert!(!text.contains("[ Allow session ]"), "{tool}: {text}");
    }

    let (mut app, _rx) = self::app();
    app.on_approval_requested(request("r1"));
    let text = render(&mut app, 80, 24);
    assert!(text.contains("[ Allow session ]"), "{text}");
    assert!(!text.contains("[ Allow on this site ]"), "{text}");
}

#[test]
fn browser_info_sanitizes_unavailable_reason() {
    use crate::app::{PopupKind, PopupState};
    use crate::popup::Popup;

    let (mut app, _rx) = app();
    app.on_browser_status(
        "s1",
        SessionBrowserStatus {
            unavailable_reason: Some("Bad\u{1b}[2J\nreason\u{202e}!".into()),
            ..Default::default()
        },
    );
    app.modal = Some(Modal::Popup(PopupState {
        kind: PopupKind::Options,
        popup: Popup::new("Options", app.browser_option_rows()),
    }));
    app.handle_key(key(KeyCode::Enter));
    assert_eq!(app.status_banner, "Bad\u{fffd}[2J reason\u{fffd}!");
}
