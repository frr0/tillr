//! Behaviour of the Schedules page inside the whole window.

use crate::schedules::{
    DetailTab, ScheduleAction, ScheduleJob, ScheduleJobStatus, ScheduleLeave, ScheduleMissedPolicy,
    ScheduleModalView, ScheduleTrigger,
};
use crate::state::{Modal, TillrApp};
use crate::theme;
use chrono::Utc;
use egui::{Event, Key, Modifiers, Rect, pos2, vec2};

struct Window {
    rt: tokio::runtime::Runtime,
    ctx: egui::Context,
    app: TillrApp,
    size: egui::Vec2,
    modifiers: Modifiers,
}

impl Window {
    fn new() -> Self {
        let rt = tokio::runtime::Runtime::new().unwrap();
        let client = crate::client::DaemonClient::new(&crate::config::AppConfig {
            base_url: "http://127.0.0.1:1".into(),
            auth_token: "test".into(),
            projects_root: None,
        })
        .unwrap();
        let app = {
            let _guard = rt.enter();
            TillrApp::new(rt.handle().clone(), client, "/tmp/repo".into(), None, None)
        };
        let mut app = app;
        // Failed requests to the fake daemon would add banners at random moments and move
        // the row about to be clicked: their replies are never delivered.
        app.action_rx = tokio::sync::mpsc::unbounded_channel().1;
        let ctx = egui::Context::default();
        theme::apply_theme(&ctx);
        let mut window = Self {
            rt,
            ctx,
            app,
            size: vec2(1280.0, 800.0),
            modifiers: Modifiers::NONE,
        };
        // The most recently updated job is listed first.
        window.app.schedules.upsert_job(job("b", "Beta"));
        window.app.schedules.upsert_job(job("a", "Alpha"));
        window.frame(Vec::new());
        window.frame(Vec::new());
        window
    }

    fn frame(&mut self, events: Vec<Event>) -> egui::FullOutput {
        let _guard = self.rt.enter();
        let input = egui::RawInput {
            screen_rect: Some(Rect::from_min_size(pos2(0.0, 0.0), self.size)),
            modifiers: self.modifiers,
            events,
            ..Default::default()
        };
        let app = &mut self.app;
        self.ctx.run(input, |ctx| crate::ui::draw_app(app, ctx))
    }

    fn texts(&mut self) -> Vec<(String, Rect)> {
        self.frame(Vec::new());
        let out = self.frame(Vec::new());
        let mut texts = Vec::new();
        for clipped in &out.shapes {
            collect(&clipped.shape, clipped.clip_rect, &mut texts);
        }
        texts
    }

    fn shows(&mut self, text: &str) -> bool {
        self.texts().iter().any(|(t, _)| t == text)
    }

    fn click(&mut self, text: &str) {
        let pos = self
            .texts()
            .iter()
            .rev()
            .find(|(t, _)| t == text)
            .map(|(_, rect)| rect.center())
            .unwrap_or_else(|| panic!("text not on screen: {text}"));
        self.frame(vec![Event::PointerMoved(pos)]);
        // A row's tooltip can cover the pointer during its first, sizing frame.
        self.frame(Vec::new());
        self.frame(Vec::new());
        for pressed in [true, false] {
            self.frame(vec![Event::PointerButton {
                pos,
                button: egui::PointerButton::Primary,
                pressed,
                modifiers: Modifiers::NONE,
            }]);
        }
        self.frame(vec![Event::PointerGone]);
    }

    fn key(&mut self, key: Key, modifiers: Modifiers) {
        self.modifiers = modifiers;
        for pressed in [true, false] {
            self.frame(vec![Event::Key {
                key,
                physical_key: None,
                pressed,
                repeat: false,
                modifiers,
            }]);
        }
        self.modifiers = Modifiers::NONE;
        self.frame(Vec::new());
    }

    fn open_page(&mut self) {
        {
            let _guard = self.rt.enter();
            self.app.open_schedules_manager();
        }
        self.frame(Vec::new());
        self.frame(Vec::new());
    }

    /// Opens the Settings tab of the selected job and edits its command.
    fn edit(&mut self) {
        self.click("Settings");
        self.app.schedules.form.shell_command = "edited".into();
        assert!(self.app.schedule_form_dirty());
    }

    fn selected(&self) -> &str {
        match &self.app.schedules.view {
            ScheduleModalView::Detail { job_id } => job_id,
            _ => "",
        }
    }
}

fn collect(shape: &egui::Shape, clip: Rect, out: &mut Vec<(String, Rect)>) {
    match shape {
        egui::Shape::Text(t) => {
            let rect = t.galley.rect.translate(t.pos.to_vec2());
            if clip.contains(rect.center()) {
                out.push((t.galley.text().to_string(), rect));
            }
        }
        egui::Shape::Vec(shapes) => {
            for s in shapes {
                collect(s, clip, out);
            }
        }
        _ => {}
    }
}

fn job(id: &str, name: &str) -> ScheduleJob {
    let now = Utc::now().to_rfc3339();
    ScheduleJob {
        pending_external_approval: None,
        id: id.to_string(),
        name: name.to_string(),
        trigger: ScheduleTrigger::Interval {
            every_ms: 3_600_000,
        },
        action: ScheduleAction::Shell {
            cwd: "/repo".into(),
            command: "ls".into(),
            timeout_ms: None,
        },
        missed_policy: ScheduleMissedPolicy::Skip,
        status: ScheduleJobStatus::Scheduled,
        created_at: now.clone(),
        updated_at: now,
        next_run_at: None,
        last_run_at: None,
        last_run_id: None,
        last_error: None,
        quota_status: None,
        run_count: 0,
    }
}

#[test]
fn page_replaces_the_composer_and_takes_no_typing() {
    let mut w = Window::new();
    let composer = egui::Id::new("tillr_composer_id");
    let composer = w.ctx.data(|d| d.get_temp::<egui::Id>(composer)).unwrap();
    assert!(w.ctx.read_response(composer).is_some());

    w.open_page();
    assert!(w.shows("Schedules") && w.shows("Alpha"));
    assert!(w.ctx.read_response(composer).is_none());
    assert_eq!(w.selected(), "a", "the first job is selected");

    w.frame(vec![Event::Text("hello".into())]);
    w.frame(vec![Event::Paste("world".into())]);
    w.key(Key::Enter, Modifiers::NONE);
    assert!(w.app.composer.is_empty());
    assert!(w.app.messages.is_empty());
    assert!(!w.app.opening_session);
    assert!(w.app.schedules.page_open);
}

#[test]
fn opening_a_chat_closes_the_page() {
    let mut w = Window::new();
    w.open_page();
    {
        let _guard = w.rt.enter();
        w.app.go_home();
    }
    assert!(!w.app.schedules.page_open);

    w.open_page();
    w.key(Key::N, Modifiers::COMMAND);
    assert!(!w.app.schedules.page_open);

    w.open_page();
    {
        let _guard = w.rt.enter();
        w.app.open_schedule_run_session("run-session".into(), None);
    }
    assert!(!w.app.schedules.page_open);
    assert_eq!(
        w.app.active_session.as_ref().map(|s| s.session_id.as_str()),
        Some("run-session")
    );
}

#[test]
fn three_tabs_show_their_own_content() {
    let mut w = Window::new();
    w.open_page();
    assert!(w.shows("Next run") && !w.shows("Save changes"));
    w.click("Settings");
    assert_eq!(w.app.schedules.detail_tab, DetailTab::Settings);
    assert!(w.shows("Save changes") && w.shows("Cancel") && !w.shows("Next run"));
    assert!(
        !w.app.schedule_form_dirty(),
        "drawing the form edits nothing"
    );
    w.click("History");
    assert!(w.shows("Run history (0)") && !w.shows("Save changes"));
}

#[test]
fn narrow_page_shows_one_column_at_a_time() {
    let mut w = Window::new();
    w.size = vec2(720.0, 500.0);
    w.open_page();
    assert_eq!(w.app.schedules.view, ScheduleModalView::Manager);
    assert!(w.shows("Beta") && !w.shows("Run now"));
    w.click("Beta");
    assert_eq!(w.selected(), "b");
    assert!(w.shows("Run now") && !w.shows("Alpha"));
    w.click("← Back");
    assert_eq!(w.app.schedules.view, ScheduleModalView::Manager);
    assert!(w.shows("Alpha"));
}

#[test]
fn unsaved_edits_are_kept_or_confirmed() {
    let mut w = Window::new();
    w.open_page();
    w.edit();

    // Changing tab keeps them, and a job update does not overwrite the form.
    w.click("Status");
    let mut updated = job("a", "Alpha");
    updated.updated_at = Utc::now().to_rfc3339();
    w.app.schedules.upsert_job(updated);
    w.click("Settings");
    assert_eq!(w.app.schedules.form.shell_command, "edited");

    // Another job, New and a chat ask first.
    w.click("Beta");
    assert!(w.shows("You have unsaved changes."));
    assert_eq!(w.selected(), "a");
    w.click("Keep editing");
    assert!(!w.shows("You have unsaved changes."));
    w.click("+ New");
    assert!(matches!(
        w.app.schedules.pending_leave,
        Some(ScheduleLeave::New)
    ));
    w.key(Key::N, Modifiers::COMMAND);
    assert!(matches!(
        w.app.schedules.pending_leave,
        Some(ScheduleLeave::Home)
    ));
    assert!(w.app.schedules.page_open);

    w.click("Beta");
    w.click("Discard");
    assert_eq!(w.selected(), "b");
    assert!(!w.app.schedule_form_dirty());

    // Cancel reverts without asking.
    w.edit();
    w.click("Cancel");
    assert_eq!(w.app.schedules.form.shell_command, "ls");
    assert!(w.app.schedules.pending_leave.is_none());
}

#[test]
fn escape_closes_the_page_after_any_modal() {
    let mut w = Window::new();
    w.open_page();
    w.app.modal = Some(Modal::Help);
    w.frame(Vec::new());
    w.key(Key::Escape, Modifiers::NONE);
    assert!(w.app.modal.is_none());
    assert!(w.app.schedules.page_open);
    w.key(Key::Escape, Modifiers::NONE);
    assert!(!w.app.schedules.page_open);
}

#[test]
fn right_sidebar_hides_on_the_page_and_returns() {
    let mut w = Window::new();
    {
        let _guard = w.rt.enter();
        w.app.open_right_sidebar();
    }
    const HEADER: &str = "tillr Agent Client";
    assert!(w.shows(HEADER));

    w.open_page();
    assert!(w.app.show_right_sidebar);
    assert!(!w.shows(HEADER));
    w.key(Key::Escape, Modifiers::NONE);
    assert!(!w.app.schedules.page_open);
    assert!(w.shows(HEADER));
}

#[test]
fn escape_in_the_sidebar_search_stays_there() {
    let mut w = Window::new();
    w.app.show_sidebar = true;
    w.open_page();
    let search = egui::Id::new("tillr_sidebar_search_id");
    let search = w.ctx.data(|d| d.get_temp::<egui::Id>(search)).unwrap();
    w.ctx.memory_mut(|m| m.request_focus(search));
    w.app.sidebar_search = "abc".into();
    w.frame(Vec::new());
    w.frame(Vec::new());

    w.key(Key::Escape, Modifiers::NONE);
    assert!(w.app.schedules.page_open);
    assert!(w.app.sidebar_search.is_empty());
    assert!(!w.ctx.memory(|m| m.has_focus(search)));
    w.key(Key::Escape, Modifiers::NONE);
    assert!(!w.app.schedules.page_open);
}

#[test]
fn manage_all_goes_to_the_list_of_a_narrow_page() {
    let mut w = Window::new();
    w.size = vec2(720.0, 900.0);
    w.app.show_sidebar = true;
    w.open_page();
    w.click("Beta");
    assert_eq!(w.selected(), "b");
    w.click("Manage all…");
    assert_eq!(w.app.schedules.view, ScheduleModalView::Manager);

    w.click("Beta");
    w.edit();
    w.click("Manage all…");
    assert_eq!(w.selected(), "b");
    assert!(w.shows("You have unsaved changes."));
    w.click("Discard");
    assert_eq!(w.app.schedules.view, ScheduleModalView::Manager);
}

#[test]
fn held_navigation_keeps_its_tab_and_settings_stay_closed() {
    let mut w = Window::new();
    w.open_page();
    w.edit();
    {
        let _guard = w.rt.enter();
        w.app.open_schedule_detail("b", DetailTab::History);
        w.app.discard_schedule_changes();
    }
    assert_eq!(w.selected(), "b");
    assert_eq!(w.app.schedules.detail_tab, DetailTab::History);

    w.edit();
    {
        let _guard = w.rt.enter();
        w.app
            .open_extensions_settings(crate::protocol::AgentType::Claude);
    }
    assert!(w.app.schedules.page_open);
    assert!(w.app.settings_section.is_none());
}

#[test]
fn chat_notifications_stay_unread_while_the_page_covers_the_chat() {
    let mut w = Window::new();
    {
        let _guard = w.rt.enter();
        w.app.open_schedule_run_session("live".into(), None);
    }
    let item: crate::protocol::NotificationItem = serde_json::from_value(serde_json::json!({
        "id": "n1", "sessionId": "live", "conversationId": null, "agent": "claude",
        "projectName": "p", "cwd": "/tmp", "preview": "Approve?", "kind": "question",
        "createdAt": "2027-01-01T10:00:00Z", "read": false
    }))
    .unwrap();
    assert!(w.app.is_viewing_notification(&item));

    w.open_page();
    assert!(!w.app.is_viewing_notification(&item));
    w.app.unread_notifications.push(item);
    {
        let _guard = w.rt.enter();
        w.app.set_window_focused(false);
        w.app.set_window_focused(true);
    }
    assert_eq!(w.app.unread_notifications.len(), 1, "not seen yet");

    {
        let _guard = w.rt.enter();
        w.app.leave_schedules_page(ScheduleLeave::Close);
    }
    assert!(w.app.unread_notifications.is_empty(), "the chat is visible");
}
