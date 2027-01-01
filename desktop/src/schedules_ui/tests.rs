use super::detail::draw_decision_banner;
use super::form::{Expand, action_line, options_line, route_error, trigger_line};
use super::list::{card_trigger_line, menu_id};
use super::trigger::draw_bucket;
use super::widgets::{
    bucket_brand_color, combo, field, header_icon_button, primary_button, secondary_button,
    toggle_row,
};
use super::*;
use crate::protocol::{AgentType, ClaudePermissionMode};
use crate::schedules::{
    ActionKind, QuotaPacedBucketRow, ScheduleAction, ScheduleForm, ScheduleMissedPolicy,
    ScheduleTrigger, SchedulesTab, TriggerKind,
};
use crate::ui::SETTINGS_CONTROL_HEIGHT;
use egui::{ComboBox, TextEdit, pos2};

/// Small page area, shown as a single column.
const MIN_SCREEN: egui::Vec2 = egui::vec2(552.0, 452.0);

struct Harness {
    _rt: tokio::runtime::Runtime,
    ctx: egui::Context,
    app: TillrApp,
    screen: egui::Vec2,
}

impl Harness {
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
        let ctx = egui::Context::default();
        theme::apply_theme(&ctx);
        Self {
            _rt: rt,
            ctx,
            app,
            screen: MIN_SCREEN,
        }
    }

    fn run(&mut self, events: Vec<egui::Event>) -> egui::FullOutput {
        let input = egui::RawInput {
            screen_rect: Some(Rect::from_min_size(pos2(0.0, 0.0), self.screen)),
            events,
            ..Default::default()
        };
        let app = &mut self.app;
        self.ctx.run(input, |ctx| {
            if app.schedules.page_open {
                egui::CentralPanel::default()
                    .frame(egui::Frame::NONE)
                    .show(ctx, |ui| draw_page(app, ui));
            }
        })
    }

    /// Lets layout settle and returns the last frame.
    fn settle(&mut self) -> egui::FullOutput {
        self.run(Vec::new());
        self.run(Vec::new());
        self.run(Vec::new())
    }

    fn texts(&mut self) -> Vec<(String, Rect, Rect)> {
        let out = self.settle();
        let mut texts = Vec::new();
        for clipped in &out.shapes {
            collect_texts(&clipped.shape, clipped.clip_rect, &mut texts);
        }
        texts
    }

    /// Scrolls the modal body to its end.
    fn scroll_down(&mut self) {
        let center = (self.screen / 2.0).to_pos2();
        self.run(vec![
            egui::Event::PointerMoved(center),
            egui::Event::MouseWheel {
                unit: egui::MouseWheelUnit::Point,
                delta: vec2(0.0, -4000.0),
                modifiers: egui::Modifiers::NONE,
            },
        ]);
        for _ in 0..30 {
            self.run(Vec::new());
        }
    }

    fn shows(&mut self, text: &str) -> bool {
        self.texts().iter().any(|(t, ..)| t.contains(text))
    }

    /// Clicks the first visible text equal to `text`.
    fn click(&mut self, text: &str) {
        let pos = self
            .texts()
            .iter()
            .find(|(t, rect, clip)| t == text && clip.contains(rect.center()))
            .map(|(_, rect, _)| rect.center())
            .unwrap_or_else(|| panic!("text not on screen: {text}"));
        self.click_at(pos);
    }

    /// Clicks the dismiss button at the right end of the notice containing `text`.
    fn dismiss_notice(&mut self, text: &str) {
        let (y, left) = self
            .texts()
            .iter()
            .find(|(t, ..)| t.contains(text))
            .map(|(_, rect, _)| (rect.center().y, rect.right()))
            .unwrap_or_else(|| panic!("notice not on screen: {text}"));
        let mut x = left;
        while x < self.screen.x && self.shows(text) {
            self.click_at(egui::pos2(x, y));
            x += 12.0;
        }
    }

    fn click_at(&mut self, pos: egui::Pos2) {
        self.run(vec![egui::Event::PointerMoved(pos)]);
        for pressed in [true, false] {
            self.run(vec![egui::Event::PointerButton {
                pos,
                button: egui::PointerButton::Primary,
                pressed,
                modifiers: egui::Modifiers::NONE,
            }]);
        }
        self.run(vec![egui::Event::PointerGone]);
    }

    fn escape(&mut self) {
        for pressed in [true, false] {
            self.run(vec![egui::Event::Key {
                key: Key::Escape,
                physical_key: None,
                pressed,
                repeat: false,
                modifiers: egui::Modifiers::NONE,
            }]);
        }
        self.run(Vec::new());
    }

    fn new_form(&mut self) {
        let _guard = self._rt.enter();
        self.app.open_new_schedule_modal();
    }

    fn add_job(&mut self, job: ScheduleJob) {
        self.app.schedules.upsert_job(job);
    }

    fn page(&self) -> FormPage {
        self.app.schedules.nav.page
    }

    fn submit(&mut self) {
        self.click("Create schedule");
        self.settle();
    }
}

fn collect_texts(shape: &egui::Shape, clip: Rect, out: &mut Vec<(String, Rect, Rect)>) {
    match shape {
        egui::Shape::Text(t) => out.push((
            t.galley.text().to_string(),
            t.galley.rect.translate(t.pos.to_vec2()),
            clip,
        )),
        egui::Shape::Vec(shapes) => {
            for s in shapes {
                collect_texts(s, clip, out);
            }
        }
        _ => {}
    }
}

fn sample_job(trigger: ScheduleTrigger, action: ScheduleAction) -> ScheduleJob {
    let now = Utc::now();
    ScheduleJob {
        pending_external_approval: None,
        id: "j1".to_string(),
        name: "Nightly triage of every open pull request in the whole organisation".to_string(),
        trigger,
        action,
        missed_policy: ScheduleMissedPolicy::Skip,
        status: ScheduleJobStatus::Scheduled,
        created_at: now.to_rfc3339(),
        updated_at: now.to_rfc3339(),
        next_run_at: Some((now + chrono::Duration::hours(2)).to_rfc3339()),
        last_run_at: None,
        last_run_id: None,
        last_error: Some(
            "Spawn failed: the working directory /very/long/path/that/never/ends is missing"
                .to_string(),
        ),
        quota_status: None,
        run_count: 0,
    }
}

fn shell_job() -> ScheduleJob {
    sample_job(
        ScheduleTrigger::Interval {
            every_ms: 3_600_000,
        },
        ScheduleAction::Shell {
            cwd: "/repo".to_string(),
            command: "cargo test --locked --all-targets -- --nocapture".to_string(),
            timeout_ms: None,
        },
    )
}

fn waiting_job() -> ScheduleJob {
    let mut job = sample_job(
        ScheduleTrigger::QuotaPaced {
            buckets: vec![],
            timezone: None,
            windows: None,
            min_duration_ms: None,
            max_duration_ms: None,
            grace_period_ms: None,
            max_concurrent_global: None,
        },
        ScheduleAction::NewSession {
            require_approval_for_external_github: None,
            cwd: "/repo/shellgui".to_string(),
            agent: AgentType::Claude,
            prompt: "go".to_string(),
            model: None,
            effort: None,
            permission_mode: None,
            safe_mode: None,
            worktree: None,
            browser_tools: None,
            disable_skills: None,
            billing_mode: None,
            issue_worker: Some(Box::new(crate::schedules::ScheduleIssueWorkerConfig {
                enabled: Some(true),
                repo: None,
                include_labels: None,
                exclude_labels: None,
                exclude_keywords: None,
                exclude_numbers: None,
                assignee: None,
                milestone: None,
                order: None,
                skip_with_open_pr: None,
                prompt_template: None,
                no_issue_retry_ms: None,
                ..Default::default()
            })),
        },
    );
    job.status = ScheduleJobStatus::WaitingQuota;
    job.quota_status = Some(crate::schedules::ScheduleQuotaStatus {
        reason: Some("Waiting: all eligible buckets are busy".to_string()),
        ..Default::default()
    });
    job
}

#[test]
fn modal_controls_share_one_shape() {
    let ctx = egui::Context::default();
    theme::apply_theme(&ctx);
    let _ = ctx.run(Default::default(), |ctx| {
        egui::CentralPanel::default().show(ctx, |ui| {
            apply_modal_style(ui);
            let mut text = String::new();
            let mut on = false;
            ui.horizontal(|ui| {
                let input = ui.add(field(TextEdit::singleline(&mut text)));
                let action = secondary_button(ui, "Add window", theme::TEXT_BODY, true);
                let primary = primary_button(ui, "Save changes", false);
                let icon = header_icon_button(ui, "Actions", |_, _, _| {});
                let dropdown = ui.scope(|ui| {
                    combo(ui, ComboBox::from_id_salt("test"), |_| {});
                });
                // A TextEdit response reports the area inside its top+bottom margin (2+2).
                for height in [
                    input.rect.height() + 4.0,
                    action.rect.height(),
                    primary.rect.height(),
                    icon.rect.height(),
                    dropdown.response.rect.height(),
                ] {
                    assert_eq!(height, SETTINGS_CONTROL_HEIGHT);
                }
            });
            let before = ui.visuals().widgets.inactive;
            toggle_row(ui, "Safe mode", &mut on);
            primary_button(ui, "Save changes", true);
            // Local style overrides do not leak into the following widgets.
            assert_eq!(ui.visuals().widgets.inactive, before);
        });
    });
}

#[test]
fn expanded_time_window_fits_and_time_inputs_match() {
    let mut h = Harness::new();
    h.new_form();
    h.app
        .schedules
        .form
        .set_trigger_kind(TriggerKind::QuotaPaced);
    h.app.schedules.form.apply_day_night_preset();
    h.app.schedules.form.paced_buckets.clear();
    h.app.schedules.nav.page = FormPage::Trigger;
    h.app.schedules.nav.open_window = Some(h.app.schedules.form.paced_windows[0].id);
    h.screen = vec2(552.0, 1400.0);
    let start = h.app.schedules.form.paced_windows[0].start_time.clone();
    let end = h.app.schedules.form.paced_windows[0].end_time.clone();
    let out = h.settle();
    let mut texts = Vec::new();
    let mut rects = Vec::new();
    for clipped in &out.shapes {
        collect_texts(&clipped.shape, clipped.clip_rect, &mut texts);
        if let egui::Shape::Rect(r) = &clipped.shape
            && (r.rect.height() - SETTINGS_CONTROL_HEIGHT).abs() < 1.5
        {
            rects.push(r.rect);
        }
    }
    let input_of = |value: &str| {
        let (_, text, _) = texts
            .iter()
            .find(|(t, ..)| t == value)
            .unwrap_or_else(|| panic!("{value} must render"));
        *rects
            .iter()
            .find(|r| r.contains(text.center()))
            .unwrap_or_else(|| panic!("{value} must sit in an input"))
    };
    assert!((input_of(&start).width() - input_of(&end).width()).abs() <= 1.0);
    assert!(texts.iter().any(|(t, ..)| t == "Remove window"));
}

#[test]
fn decision_banner_wraps_long_skip_reason() {
    let ctx = egui::Context::default();
    theme::apply_theme(&ctx);
    let long_reason =
        "Quota unavailable (connection timed out after 30s while querying upstream API)";
    let mut job = waiting_job();
    job.quota_status = Some(crate::schedules::ScheduleQuotaStatus {
        reason: Some("All eligible buckets are currently busy".to_string()),
        decision: Some(Box::new(crate::schedules::QuotaPacedDecision {
            should_run: false,
            selected_bucket: None,
            selected_model: None,
            selected_effort: None,
            reason: "All eligible buckets are currently busy".to_string(),
            active_window_name: None,
            reserve_floor_five_hour_pct: Some(15.0),
            computed_max_duration_ms: None,
            next_wakeup_at: None,
            next_wakeup_reason: None,
            candidates: vec![crate::schedules::QuotaPacedBucketDecision {
                bucket: "claude".to_string(),
                eligible: false,
                score: None,
                reason: Some(long_reason.to_string()),
                five_hour_remaining: Some(64.0),
                weekly_remaining: Some(71.0),
                five_hour_resets_at: None,
                weekly_resets_at: None,
                weekly_pace_ratio: None,
                expiring_surplus: Some(false),
            }],
        })),
        ..Default::default()
    });
    let container_w = 440.0_f32;
    let mut right_edge = 0.0_f32;
    let out = ctx.run(
        egui::RawInput {
            screen_rect: Some(Rect::from_min_size(pos2(0.0, 0.0), vec2(800.0, 400.0))),
            ..Default::default()
        },
        |ctx| {
            egui::CentralPanel::default()
                .frame(egui::Frame::new())
                .show(ctx, |ui| {
                    apply_modal_style(ui);
                    ui.allocate_ui(vec2(container_w, 300.0), |ui| {
                        ui.set_max_width(container_w);
                        draw_decision_banner(ui, &job);
                        right_edge = ui.min_rect().right();
                    });
                });
        },
    );
    let mut found = false;
    for clipped in &out.shapes {
        if let egui::Shape::Text(t) = &clipped.shape
            && t.galley.text().contains("Quota unavailable")
        {
            found = true;
            let rect = t.galley.rect.translate(t.pos.to_vec2());
            assert!(t.galley.rows.len() >= 2, "long skip reason must wrap");
            assert!(rect.right() <= container_w + 1.0);
        }
    }
    assert!(found, "long skip reason must render");
    assert!(right_edge <= container_w + 1.0);
}

#[test]
fn quota_bucket_label_click_toggles_enabled() {
    let ctx = egui::Context::default();
    theme::apply_theme(&ctx);
    let mut bucket = QuotaPacedBucketRow::default_for("agy:gemini");
    let frame = |events: Vec<egui::Event>, bucket: &mut QuotaPacedBucketRow| {
        ctx.run(
            egui::RawInput {
                screen_rect: Some(Rect::from_min_size(pos2(0.0, 0.0), vec2(600.0, 300.0))),
                events,
                ..Default::default()
            },
            |ctx| {
                egui::CentralPanel::default().show(ctx, |ui| {
                    apply_modal_style(ui);
                    draw_bucket(ui, bucket, false);
                });
            },
        )
    };
    let out = frame(Vec::new(), &mut bucket);
    let mut texts = Vec::new();
    for clipped in &out.shapes {
        collect_texts(&clipped.shape, clipped.clip_rect, &mut texts);
    }
    let name = texts
        .iter()
        .find(|(t, ..)| t == "agy:gemini")
        .expect("bucket name must render")
        .1
        .center();
    assert!(texts.iter().any(|(t, ..)| t == "Priority"));
    frame(vec![egui::Event::PointerMoved(name)], &mut bucket);
    for pressed in [true, false] {
        frame(
            vec![egui::Event::PointerButton {
                pos: name,
                button: egui::PointerButton::Primary,
                pressed,
                modifiers: egui::Modifiers::NONE,
            }],
            &mut bucket,
        );
    }
    assert!(!bucket.enabled, "clicking the bucket name must toggle it");
    // The settings of a disabled bucket are hidden.
    let out = frame(Vec::new(), &mut bucket);
    let mut texts = Vec::new();
    for clipped in &out.shapes {
        collect_texts(&clipped.shape, clipped.clip_rect, &mut texts);
    }
    assert!(!texts.iter().any(|(t, ..)| t == "Priority"));
}

#[test]
fn disabled_modal_controls_stay_visible() {
    let ctx = egui::Context::default();
    theme::apply_theme(&ctx);
    let _ = ctx.run(Default::default(), |ctx| {
        egui::CentralPanel::default().show(ctx, |ui| {
            apply_modal_style(ui);
            assert_ne!(ui.visuals().fade_out_to_color(), Color32::TRANSPARENT);
        });
    });
}

#[test]
fn bucket_brand_colors_are_distinct() {
    assert_eq!(bucket_brand_color("claude"), theme::CLAUDE);
    assert_eq!(bucket_brand_color("agy:gemini"), theme::AGY);
    assert_eq!(bucket_brand_color("agy:claude"), theme::VIOLET);
    assert_ne!(
        bucket_brand_color("claude"),
        bucket_brand_color("agy:gemini")
    );
}

#[test]
fn cards_open_pages_and_form_state_survives_navigation() {
    let mut h = Harness::new();
    h.screen = vec2(900.0, 900.0);
    h.new_form();
    h.app.schedules.form.name = "Keep me".to_string();
    for (card, page, marker) in [
        ("Trigger", FormPage::Trigger, "Recurring"),
        ("Action", FormPage::Action, "Project folder"),
        ("Options", FormPage::Options, "Missed-run policy"),
    ] {
        h.click(card);
        assert_eq!(h.page(), page);
        assert!(h.shows(&format!("← {card}")));
        assert!(h.shows(marker), "{marker} missing on {card}");
        assert!(h.shows("Create schedule"), "footer must stay visible");
        h.click(&format!("← {card}"));
        assert_eq!(h.page(), FormPage::Root);
    }
    h.click("Trigger");
    h.click("Recurring");
    assert_eq!(h.app.schedules.form.trigger_kind, TriggerKind::Interval);
    h.click("Cron expression");
    assert_eq!(h.app.schedules.form.trigger_kind, TriggerKind::Cron);
    h.click("← Trigger");
    assert!(h.shows("Recurring · Cron 0 9 * * 1-5"));
    assert_eq!(h.app.schedules.form.name, "Keep me");
}

#[test]
fn quota_reset_prompt_job_needs_no_options_page() {
    let mut h = Harness::new();
    h.screen = vec2(900.0, 900.0);
    h.new_form();
    h.click("Trigger");
    h.click("Quota reset");
    h.click("← Trigger");
    h.click("Action");
    h.app.schedules.form.prompt = "Summarize".to_string();
    h.click("← Action");
    let request = h.app.schedules.form.build_create_request().unwrap();
    assert!(matches!(
        request.trigger,
        ScheduleTrigger::QuotaReady { .. }
    ));
    assert!(matches!(request.action, ScheduleAction::NewSession { .. }));
}

#[test]
fn summaries_describe_the_form() {
    let mut form = ScheduleForm::new_default("/home/me/shellgui".into(), AgentType::Claude);
    assert!(trigger_line(&form).starts_with("One-shot · "));
    form.at_input = "nope".into();
    assert_eq!(trigger_line(&form), "One-shot · no date");
    assert_eq!(action_line(&form), "New session · shellgui");
    assert_eq!(options_line(&form), "Auto · run on startup");

    form.set_trigger_kind(TriggerKind::QuotaPaced);
    form.paced_buckets[0].enabled = false;
    assert_eq!(trigger_line(&form), "Quota paced · 2 buckets · Day/Night");
    assert_eq!(options_line(&form), "Auto · worktree · skip missed");
    form.issue_worker_enabled = true;
    assert_eq!(action_line(&form), "New session · shellgui · issue worker");

    form.action_kind = ActionKind::Orch;
    assert_eq!(trigger_line(&form), "Quota paced · Day/Night");
    assert_eq!(action_line(&form), "Orch · shellgui · max 1");
    assert_eq!(options_line(&form), "Skip missed");

    form.set_trigger_kind(TriggerKind::Interval);
    assert!(trigger_line(&form).starts_with("Recurring · Every "));
    form.action_kind = ActionKind::Shell;
    assert_eq!(action_line(&form), "Shell · no command");
    form.action_kind = ActionKind::FollowUp;
    assert_eq!(action_line(&form), "Follow-up · no session");
    form.permission_mode = ClaudePermissionMode::Plan;
    assert_eq!(options_line(&form), "Skip missed");
}

#[test]
fn every_validation_error_routes_to_its_field() {
    use FormPage::{Action, Root, Trigger};
    let mut form = ScheduleForm::new_default("/repo".into(), AgentType::Claude);
    let error = |f: &ScheduleForm| f.build_create_request().unwrap_err();
    let check = |f: &ScheduleForm, page, expand| {
        let message = error(f);
        assert_eq!(route_error(&message), (page, expand), "{message}");
    };

    form.name = "x".repeat(200);
    check(&form, Root, None);
    form.name.clear();
    check(&form, Action, None);
    form.cwd.clear();
    check(&form, Action, None);
    form.cwd = "/repo".into();
    form.at_input = "nope".into();
    check(&form, Trigger, None);

    form.set_trigger_kind(TriggerKind::Interval);
    form.interval_value = "0".into();
    check(&form, Trigger, None);
    form.set_trigger_kind(TriggerKind::Cron);
    form.cron_expression = "*".into();
    check(&form, Trigger, None);
    form.set_trigger_kind(TriggerKind::QuotaReady);
    form.min_five_hour_pct = "200".into();
    check(&form, Trigger, None);

    form.set_trigger_kind(TriggerKind::QuotaPaced);
    form.prompt = "go".into();
    form.paced_buckets[0].priority = "0".into();
    check(&form, Trigger, None);
    form.paced_buckets[0].priority = "1".into();
    form.paced_windows[1].start_time = "9".into();
    check(&form, Trigger, Some(Expand::Window(1)));
    form.apply_day_night_preset();
    form.paced_min_duration_min = "0".into();
    check(&form, Trigger, Some(Expand::Limits));
    form.paced_min_duration_min = "10".into();
    form.paced_max_concurrent_global = "99".into();
    check(&form, Trigger, Some(Expand::Limits));
    form.paced_max_concurrent_global = "1".into();
    form.issue_worker_enabled = true;
    form.issue_worker_exclude_numbers = "abc".into();
    check(&form, Action, Some(Expand::Filters));

    form.set_trigger_kind(TriggerKind::Interval);
    form.interval_value = "5".into();
    form.action_kind = ActionKind::Shell;
    check(&form, Action, None);
    form.shell_command = "ls".into();
    form.shell_timeout_ms = "1".into();
    check(&form, Action, None);
    form.action_kind = ActionKind::FollowUp;
    check(&form, Action, None);
    form.action_kind = ActionKind::Orch;
    form.max_issues = "0".into();
    check(&form, Action, None);

    assert_eq!(route_error("HTTP 500 from daemon"), (Root, None));
}

#[test]
fn submit_moves_to_the_failing_field() {
    let mut h = Harness::new();
    h.screen = vec2(900.0, 900.0);
    h.new_form();
    h.submit();
    assert_eq!(h.page(), FormPage::Action);
    assert!(h.shows("Prompt is required."));
    // The same error submitted again from the root page moves there again.
    h.click("← Action");
    assert!(!h.shows("Prompt is required."));
    h.submit();
    assert_eq!(h.page(), FormPage::Action);

    h.app.schedules.form.prompt = "go".into();
    h.app
        .schedules
        .form
        .set_trigger_kind(TriggerKind::QuotaPaced);
    h.app.schedules.form.paced_min_duration_min = "0".into();
    h.submit();
    assert_eq!(h.page(), FormPage::Trigger);
    assert!(h.app.schedules.nav.limits_open);
    assert!(h.shows("Min duration (m) must be between"));

    // Daemon errors have no field and show on the root page.
    h.app.schedules.form_error = Some("HTTP 500".into());
    h.settle();
    assert_eq!(h.page(), FormPage::Root);
    assert!(h.shows("HTTP 500"));
}

#[test]
fn escape_unwinds_menu_page_form_tab_and_page() {
    let mut h = Harness::new();
    h.screen = vec2(900.0, 900.0);
    h.add_job(shell_job());
    {
        let _guard = h._rt.enter();
        h.app.open_schedule_detail("j1", DetailTab::Settings);
    }
    h.app.schedules.nav.page = FormPage::Action;
    h.app.schedules.form.shell_command = "changed".into();
    h.settle();

    h.escape();
    assert_eq!(h.page(), FormPage::Root);
    assert_eq!(h.app.schedules.detail_tab, DetailTab::Settings);
    h.escape();
    assert_eq!(h.app.schedules.detail_tab, DetailTab::Status);
    // Changing tab keeps the unsaved edits.
    assert_eq!(h.app.schedules.form.shell_command, "changed");

    h.app.schedules.nav.menu = Some("j1".into());
    h.ctx.memory_mut(|m| m.open_popup(menu_id("j1")));
    h.settle();
    assert!(h.shows("Delete"));
    h.escape();
    assert!(!h.ctx.memory(|m| m.any_popup_open()));
    assert!(matches!(
        h.app.schedules.view,
        ScheduleModalView::Detail { .. }
    ));

    // Leaving asks first; Esc answers "keep editing".
    h.escape();
    assert!(h.app.schedules.page_open);
    assert!(h.shows("You have unsaved changes."));
    h.escape();
    assert!(h.app.schedules.pending_leave.is_none());
    assert!(h.app.schedules.page_open);
    h.escape();
    h.click("Discard");
    assert!(!h.app.schedules.page_open);
}

#[test]
fn header_offers_actions_and_menu_confirms_delete() {
    let mut h = Harness::new();
    h.screen = vec2(900.0, 900.0);
    h.add_job(shell_job());
    h.app.schedules.page_open = true;
    h.app.schedules.tab = SchedulesTab::All;
    assert!(h.shows("All (1)"));
    for inline in ["Run now", "Pause"] {
        assert!(h.texts().iter().any(|(t, ..)| t == inline), "{inline}");
    }
    assert!(
        !h.texts().iter().any(|(t, ..)| t == "Delete"),
        "Delete must live in the menu"
    );
    // Open the menu through its state, as the button has no text.
    h.ctx.memory_mut(|m| m.open_popup(menu_id("j1")));
    assert!(h.shows("Delete"));
    h.click("Delete");
    assert_eq!(h.app.schedules.confirm_delete_id.as_deref(), Some("j1"));
    assert!(h.shows("Confirm delete"));
    h.click("Cancel");
    assert_eq!(h.app.schedules.confirm_delete_id, None);
    h.click("Settings");
    assert_eq!(h.app.schedules.detail_tab, DetailTab::Settings);
    assert!(h.shows("Save changes"));
}

#[test]
fn clicking_a_row_opens_the_detail() {
    let mut h = Harness::new();
    let job = shell_job();
    let name = job.name.clone();
    h.add_job(job);
    h.app.schedules.page_open = true;
    assert_eq!(h.app.schedules.view, ScheduleModalView::Manager);
    let pos = h
        .texts()
        .iter()
        .find(|(t, ..)| t.starts_with("Scheduled · "))
        .map(|(_, rect, _)| rect.center())
        .expect("row status line");
    {
        let _guard = h._rt.enter();
        h.click_at(pos);
    }
    assert_eq!(
        h.app.schedules.view,
        ScheduleModalView::Detail {
            job_id: "j1".into()
        }
    );
    assert!(h.shows(&name) || h.shows("Nightly"));
}

#[test]
fn card_and_detail_do_not_repeat_labels() {
    let job = waiting_job();
    let line = card_trigger_line(&job, Utc::now());
    assert!(line.starts_with("Quota paced"), "{line}");
    assert!(!line.contains("Issue worker"), "{line}");
    assert_eq!(line.matches("Waiting:").count(), 1, "{line}");
    let line = card_trigger_line(&shell_job(), Utc::now());
    assert!(
        line.starts_with("Every 1h") && line.contains("next "),
        "{line}"
    );

    let mut h = Harness::new();
    h.screen = vec2(900.0, 900.0);
    h.add_job(job);
    {
        let _guard = h._rt.enter();
        h.app.open_schedule_detail("j1", DetailTab::Status);
    }
    for text in ["Next run", "Last run", "Run now", "Why waiting"] {
        assert!(h.shows(text), "{text}");
    }
    assert!(h.shows("Waiting quota"));
    // The wait reason is visible without expanding anything.
    assert!(h.shows("Waiting: all eligible buckets are busy"));
    // The stored error is attributed to the failed run instead of being an anonymous banner.
    assert!(h.shows("Last run failed"));
    assert!(h.shows("Spawn failed"));
    h.app.schedules.detail_tab = DetailTab::History;
    assert!(h.shows("Run history (0)"));
}

#[test]
fn detail_notices_are_dismissible_and_skips_are_not_errors() {
    let mut h = Harness::new();
    h.screen = vec2(900.0, 900.0);
    h.add_job(waiting_job());
    {
        let _guard = h._rt.enter();
        h.app.open_schedule_detail("j1", DetailTab::Status);
    }
    h.app.schedules.skip_notice =
        Some("No eligible open issues (checked 6, skipped 6). Skipped: 6 with an open PR.".into());
    assert!(h.shows("No eligible open issues"));
    assert!(!h.shows("HTTP"));
    h.dismiss_notice("No eligible open issues");
    assert!(h.app.schedules.skip_notice.is_none());
    assert!(!h.shows("No eligible open issues"));
}

#[test]
fn list_shows_dismissible_skip_notices() {
    let mut h = Harness::new();
    h.screen = vec2(900.0, 900.0);
    h.add_job(waiting_job());
    h.app.schedules.page_open = true;
    h.app.schedules.skip_notice = Some("No eligible open issues.".into());
    assert!(h.shows("No eligible open issues"));
    h.dismiss_notice("No eligible open issues");
    assert!(h.app.schedules.skip_notice.is_none());
}

#[test]
fn nothing_overflows_at_the_minimum_page_size() {
    // The minimum window (720 x 500) minus the status bar and the default or widest sidebar.
    for width in [320.0, 448.0] {
        assert_page_fits(width);
    }
}

fn assert_page_fits(width: f32) {
    let mut h = Harness::new();
    h.screen = vec2(width, 474.0);
    let assert_fits = |h: &mut Harness, what: &str| {
        let screen = h.screen;
        for (text, rect, clip) in h.texts() {
            // A text field scrolls long values inside its own clip.
            let field = clip.left() >= 11.0 && clip.right() <= screen.x - 11.0;
            if clip.intersects(rect) && !field {
                assert!(
                    rect.right() <= screen.x - 11.0 && rect.left() >= 11.0,
                    "{what} at {}: {text:?} at {rect:?}",
                    screen.x
                );
            }
        }
    };

    h.add_job(shell_job());
    h.app.schedules.page_open = true;
    assert_fits(&mut h, "list");
    for tab in [DetailTab::Status, DetailTab::History, DetailTab::Settings] {
        let _guard = h._rt.enter();
        h.app.open_schedule_detail("j1", tab);
        assert_fits(&mut h, &format!("{tab:?}"));
    }

    for kind in [
        TriggerKind::QuotaReady,
        TriggerKind::At,
        TriggerKind::Interval,
        TriggerKind::Cron,
        TriggerKind::QuotaPaced,
    ] {
        h.new_form();
        h.app.schedules.form.set_trigger_kind(kind);
        h.app.schedules.form.issue_worker_enabled = true;
        h.app.schedules.nav.limits_open = true;
        h.app.schedules.nav.filters_open = true;
        h.app.schedules.nav.open_window = Some(h.app.schedules.form.paced_windows[0].id);
        for page in [
            FormPage::Root,
            FormPage::Trigger,
            FormPage::Action,
            FormPage::Options,
        ] {
            h.app.schedules.nav.page = page;
            assert_fits(&mut h, &format!("{kind:?} {page:?}"));
        }
    }
    for kind in ActionKind::ALL {
        h.new_form();
        h.app.schedules.form.action_kind = kind;
        h.app.schedules.nav.page = FormPage::Action;
        assert_fits(&mut h, kind.label());
    }
}

#[test]
fn run_details_state_agent_quotas_and_cap_once() {
    let run: crate::schedules::ScheduleRun = serde_json::from_value(serde_json::json!({
        "id": "r1",
        "jobId": "j1",
        "status": "completed",
        "triggeredAt": "2026-12-29T18:07:00Z",
        "triggerReason": "quota_paced",
        "exitCode": 0,
        "selectedBucket": "claude",
        "computedMaxDurationMs": 2_700_000,
        "decisionSummary": "claude (5h 62%, wk 91%, cap 45m)",
        "decision": {
            "shouldRun": true,
            "selectedBucket": "claude",
            "reason": "ok",
            "activeWindowName": "Off-peak",
            "candidates": [{
                "bucket": "claude",
                "eligible": true,
                "fiveHourRemaining": 62.0,
                "weeklyRemaining": 91.0
            }]
        }
    }))
    .unwrap();
    let parts: Vec<String> = super::detail::run_details(&run)
        .into_iter()
        .map(|(text, _)| text)
        .collect();
    assert_eq!(
        parts,
        ["claude", "5h 62%", "week 91%", "cap 45m", "Off-peak"]
    );

    let mut manual = run;
    manual.trigger_reason = "manual".into();
    manual.exit_code = Some(2);
    manual.timed_out = Some(true);
    let line = super::detail::run_details(&manual)
        .into_iter()
        .map(|(text, _)| text)
        .collect::<Vec<_>>()
        .join(" · ");
    assert!(
        line.ends_with("reason: manual · exit 2 · timed out"),
        "{line}"
    );
}

#[test]
fn why_waiting_splits_the_check_counts_out_of_the_reason() {
    let mut h = Harness::new();
    h.screen = vec2(900.0, 900.0);
    let mut job = waiting_job();
    job.quota_status = Some(crate::schedules::ScheduleQuotaStatus {
        reason: Some("No eligible open issues (checked 6, skipped 5)".to_string()),
        next_check_at: Some((Utc::now() + chrono::Duration::minutes(55)).to_rfc3339()),
        ..Default::default()
    });
    h.add_job(job);
    {
        let _guard = h._rt.enter();
        h.app.open_schedule_detail("j1", DetailTab::Status);
    }
    assert!(h.shows("No eligible open issues"));
    assert!(h.shows("Checked 6, skipped 5 · next check in 55m"));
    assert!(!h.shows("(checked"));
}

fn held_issue(
    issue_number: u64,
    reason: crate::client::HeldIssueReason,
    has_unpublished_work: bool,
    releasable: bool,
    session_id: Option<&str>,
    job_id: &str,
    job_name: &str,
) -> crate::client::HeldIssue {
    let now_ms = Utc::now().timestamp_millis();
    crate::client::HeldIssue {
        issue_number,
        issue_title: Some(format!("Issue title {issue_number}")),
        item_kind: None,
        run_id: format!("r-{issue_number}"),
        job_id: job_id.into(),
        job_name: job_name.into(),
        session_id: session_id.map(str::to_string),
        run_status: match reason {
            crate::client::HeldIssueReason::InProgress => {
                crate::schedules::ScheduleRunStatus::Running
            }
            crate::client::HeldIssueReason::UnpublishedWork => {
                crate::schedules::ScheduleRunStatus::Failed
            }
            _ => crate::schedules::ScheduleRunStatus::Completed,
        },
        started_at: now_ms - 10 * 60_000,
        finished_at: match reason {
            crate::client::HeldIssueReason::InProgress => None,
            _ => Some(now_ms - 5 * 60_000),
        },
        reason,
        has_unpublished_work,
        releasable,
        worktree_path: Some(format!("/tmp/wt-{issue_number}")),
    }
}

#[test]
fn held_issues_section_renders_all_reasons_and_meta() {
    use crate::client::HeldIssueReason;

    let mut h = Harness::new();
    h.screen = vec2(900.0, 1200.0);
    h.add_job(waiting_job());
    {
        let _guard = h._rt.enter();
        h.app.open_schedule_detail("j1", DetailTab::Status);
    }
    // Hidden when empty and no error.
    assert!(!h.shows("Held issues ("));

    // Verify section ordering between Why waiting and Run history with one card (fits unclipped).
    h.app.schedules.held_job_id = Some("j1".into());
    h.app.schedules.held_issues = vec![held_issue(
        1,
        HeldIssueReason::InProgress,
        false,
        false,
        Some("s1"),
        "j1",
        "Main",
    )];
    assert!(!h.shows("Run history"), "runs live in their own tab");
    let texts = h.texts();
    let y_of = |needle: &str| {
        texts
            .iter()
            .find(|(t, ..)| t.contains(needle))
            .map(|(_, rect, _)| rect.center().y)
            .unwrap_or_else(|| panic!("missing text: {needle}"))
    };
    let y_why = y_of("Why waiting");
    let y_held = y_of("Held issues (1)");
    assert!(y_why < y_held, "{y_why} < {y_held}");
    h.app.schedules.detail_tab = DetailTab::History;
    assert!(h.shows("Run history (0)"));
    h.app.schedules.detail_tab = DetailTab::Status;

    // Check all four reasons (distinguishing clean vs dirty CompletedWorktree), Open chat, and meta.
    // Check in small batches so every card fits within the clamped 660px modal viewport.
    for (item, expected_texts, expects_open_chat) in [
        (
            held_issue(
                1,
                HeldIssueReason::InProgress,
                false,
                false,
                Some("s1"),
                "j1",
                "Main",
            ),
            vec!["#1 Issue title 1", "Run in progress", "10m ago"],
            true,
        ),
        (
            held_issue(
                2,
                HeldIssueReason::CompletedWorktree,
                false,
                true,
                None,
                "j1",
                "Main",
            ),
            vec!["#2 Issue title 2", "Worktree still on disk", "5m ago"],
            false,
        ),
        (
            held_issue(
                3,
                HeldIssueReason::CompletedWorktree,
                true,
                true,
                Some("s3"),
                "j2",
                "Other worker",
            ),
            vec![
                "#3 Issue title 3",
                "Completed run — worktree has uncommitted or unpushed changes",
                "5m ago",
                "· via Other worker",
            ],
            true,
        ),
        (
            held_issue(
                4,
                HeldIssueReason::UnpublishedWork,
                true,
                true,
                None,
                "j1",
                "Main",
            ),
            vec![
                "#4 Issue title 4",
                "Failed run — worktree has uncommitted or unpushed changes",
                "5m ago",
            ],
            false,
        ),
        (
            held_issue(
                5,
                HeldIssueReason::LiveChat,
                false,
                true,
                Some("s5"),
                "j1",
                "Main",
            ),
            vec![
                "#5 Issue title 5",
                "Completed run — chat is still active",
                "5m ago",
            ],
            true,
        ),
    ] {
        h.app.schedules.held_issues = vec![item];
        let texts = h.texts();
        assert!(h.shows("Held issues (1)"));
        for expected in expected_texts {
            assert!(
                texts.iter().any(|(t, ..)| t.contains(expected)),
                "missing {expected}"
            );
        }
        assert_eq!(
            texts.iter().any(|(t, ..)| t == "Open chat"),
            expects_open_chat
        );
        assert!(
            texts.iter().any(|(t, ..)| t.contains("· via "))
                == (h.app.schedules.held_issues[0].job_id != "j1")
        );
    }

    // Non-issue-worker hides section even if held_issues is populated.
    let shell = shell_job();
    let mut h2 = Harness::new();
    h2.screen = vec2(900.0, 900.0);
    h2.add_job(shell);
    {
        let _guard = h2._rt.enter();
        h2.app.open_schedule_detail("j1", DetailTab::Status);
    }
    h2.app.schedules.held_job_id = Some("j1".into());
    h2.app.schedules.held_issues = vec![held_issue(
        2,
        HeldIssueReason::CompletedWorktree,
        false,
        true,
        None,
        "j1",
        "Main",
    )];
    assert!(!h2.shows("Held issues ("));
}

#[test]
fn held_issues_section_shows_error_when_empty() {
    let mut h = Harness::new();
    h.screen = vec2(900.0, 900.0);
    h.add_job(waiting_job());
    {
        let _guard = h._rt.enter();
        h.app.open_schedule_detail("j1", DetailTab::Status);
    }
    h.app.schedules.held_job_id = Some("j1".into());
    h.app.schedules.held_error = Some("Could not load held issues".into());
    assert!(h.shows("Held issues (0)"));
    assert!(h.shows("Could not load held issues"));
}

#[test]
fn held_issue_release_disabled_when_in_progress() {
    let mut h = Harness::new();
    h.screen = vec2(900.0, 900.0);
    h.add_job(waiting_job());
    {
        let _guard = h._rt.enter();
        h.app.open_schedule_detail("j1", DetailTab::Status);
    }
    h.app.schedules.held_job_id = Some("j1".into());
    h.app.schedules.held_issues = vec![held_issue(
        1,
        crate::client::HeldIssueReason::InProgress,
        false,
        false,
        Some("s1"),
        "j1",
        "Main",
    )];
    h.click("Release");
    assert!(h.app.schedules.releasing_issue.is_none());
    assert!(h.app.schedules.confirm_release_issue.is_none());
}

#[test]
fn held_issue_clean_release_triggers_immediately() {
    let mut h = Harness::new();
    h.screen = vec2(900.0, 900.0);
    h.add_job(waiting_job());
    {
        let _guard = h._rt.enter();
        h.app.open_schedule_detail("j1", DetailTab::Status);
    }
    h.app.schedules.held_job_id = Some("j1".into());
    h.app.schedules.held_issues = vec![held_issue(
        10,
        crate::client::HeldIssueReason::CompletedWorktree,
        false,
        true,
        None,
        "j1",
        "Main",
    )];
    let _guard = h._rt.enter();
    h.click("Release");
    assert_eq!(h.app.schedules.releasing_issue, Some(10));
    assert!(h.app.schedules.confirm_release_issue.is_none());
}

#[test]
fn held_issue_dirty_release_requires_inline_confirm_and_escape_cancels() {
    let mut h = Harness::new();
    h.screen = vec2(900.0, 900.0);
    h.add_job(waiting_job());
    {
        let _guard = h._rt.enter();
        h.app.open_schedule_detail("j1", DetailTab::Status);
    }
    h.app.schedules.held_job_id = Some("j1".into());
    h.app.schedules.held_issues = vec![held_issue(
        11,
        crate::client::HeldIssueReason::CompletedWorktree,
        true,
        true,
        Some("s11"),
        "j1",
        "Main",
    )];

    // Clicking Release opens inline confirm without starting request.
    h.click("Release");
    assert_eq!(h.app.schedules.confirm_release_issue, Some(11));
    assert!(h.app.schedules.releasing_issue.is_none());
    assert!(h.shows("Cancel"));
    assert!(h.shows("Release anyway"));

    // Escape clears confirm without leaving detail view.
    h.escape();
    assert!(h.app.schedules.confirm_release_issue.is_none());
    assert_eq!(
        h.app.schedules.view,
        ScheduleModalView::Detail {
            job_id: "j1".into()
        }
    );

    // Cancel button clears confirm.
    h.click("Release");
    assert_eq!(h.app.schedules.confirm_release_issue, Some(11));
    h.click("Cancel");
    assert!(h.app.schedules.confirm_release_issue.is_none());

    // Release anyway starts the release request.
    h.click("Release");
    {
        let _guard = h._rt.enter();
        h.click("Release anyway");
    }
    assert_eq!(h.app.schedules.releasing_issue, Some(11));
}

#[test]
fn held_issue_409_fallback_opens_inline_confirm() {
    let mut h = Harness::new();
    h.screen = vec2(900.0, 900.0);
    h.add_job(waiting_job());
    {
        let _guard = h._rt.enter();
        h.app.open_schedule_detail("j1", DetailTab::Status);
    }
    h.app.schedules.held_job_id = Some("j1".into());
    h.app.schedules.held_issues = vec![held_issue(
        12,
        crate::client::HeldIssueReason::CompletedWorktree,
        false,
        true,
        None,
        "j1",
        "Main",
    )];
    let generation = h.app.schedules.held_generation;
    h.app.schedules.releasing_issue = Some(12);
    h.app
        .handle_schedule_action(crate::schedules::ScheduleAppAction::HeldIssueReleased {
            job_id: "j1".into(),
            generation,
            issue_number: 12,
            result: Err(
                crate::client::ReleaseHeldIssueFailure::UnpublishedWorkConfirmationRequired(
                    "dirty".into(),
                ),
            ),
        });
    assert!(h.app.schedules.held_issues[0].has_unpublished_work);
    assert_eq!(h.app.schedules.confirm_release_issue, Some(12));
    assert!(h.shows("Release anyway"));
    assert!(h.shows("Cancel"));
}

#[test]
fn held_issue_reason_styles_and_cancelled_copy() {
    use super::detail::held_issue_reason_style;
    use crate::client::HeldIssueReason;
    use crate::schedules::ScheduleRunStatus;

    let in_progress = held_issue(
        1,
        HeldIssueReason::InProgress,
        false,
        false,
        None,
        "j1",
        "M",
    );
    assert_eq!(
        held_issue_reason_style(&in_progress),
        (theme::EMERALD, "Run in progress")
    );

    let clean_wt = held_issue(
        2,
        HeldIssueReason::CompletedWorktree,
        false,
        true,
        None,
        "j1",
        "M",
    );
    assert_eq!(
        held_issue_reason_style(&clean_wt),
        (theme::AMBER, "Worktree still on disk")
    );

    let dirty_wt = held_issue(
        3,
        HeldIssueReason::CompletedWorktree,
        true,
        true,
        None,
        "j1",
        "M",
    );
    assert_eq!(
        held_issue_reason_style(&dirty_wt),
        (
            theme::AMBER,
            "Completed run — worktree has uncommitted or unpushed changes"
        )
    );

    let failed = held_issue(
        4,
        HeldIssueReason::UnpublishedWork,
        true,
        true,
        None,
        "j1",
        "M",
    );
    assert_eq!(
        held_issue_reason_style(&failed),
        (
            theme::RED,
            "Failed run — worktree has uncommitted or unpushed changes"
        )
    );

    let mut cancelled = failed;
    cancelled.run_status = ScheduleRunStatus::Cancelled;
    assert_eq!(
        held_issue_reason_style(&cancelled),
        (
            theme::RED,
            "Cancelled run — worktree has uncommitted or unpushed changes"
        )
    );

    let live_chat = held_issue(5, HeldIssueReason::LiveChat, false, true, None, "j1", "M");
    assert_eq!(
        held_issue_reason_style(&live_chat),
        (theme::AMBER, "Completed run — chat is still active")
    );
}

#[test]
fn closing_schedules_page_clears_held_issues() {
    let mut h = Harness::new();
    h.screen = vec2(900.0, 900.0);
    h.add_job(waiting_job());
    {
        let _guard = h._rt.enter();
        h.app.open_schedule_detail("j1", DetailTab::Status);
    }
    h.app.schedules.held_job_id = Some("j1".into());
    h.app.schedules.held_issues = vec![held_issue(
        20,
        crate::client::HeldIssueReason::CompletedWorktree,
        false,
        true,
        None,
        "j1",
        "Main",
    )];
    h.app.schedules.confirm_release_issue = Some(20);

    // Closing the page clears held issues.
    h.app.schedules.confirm_release_issue = None;
    h.escape();
    assert!(!h.app.schedules.page_open);
    assert!(h.app.schedules.held_issues.is_empty());
    assert!(h.app.schedules.held_job_id.is_none());
    assert!(h.app.schedules.confirm_release_issue.is_none());
}

fn pending_job() -> ScheduleJob {
    let mut job = waiting_job();
    if let ScheduleAction::NewSession {
        require_approval_for_external_github,
        ..
    } = &mut job.action
    {
        *require_approval_for_external_github = Some(true);
    }
    job.pending_external_approval = Some(Box::new(crate::schedules::PendingExternalApproval {
        key: "issue:12".into(),
        kind: "issue".into(),
        number: 12,
        title: "Crash on start".into(),
        author: Some("octocat".into()),
        url: "https://github.com/o/r/issues/12".into(),
        requested_at: "2026-12-31T00:00:00Z".into(),
    }));
    job
}

fn open_pending_detail(h: &mut Harness) {
    h.screen = vec2(900.0, 900.0);
    h.add_job(pending_job());
    let _guard = h._rt.enter();
    h.app.open_schedule_detail("j1", DetailTab::Status);
}

#[test]
fn external_approval_card_renders_and_sends_one_decision() {
    for button in ["Approve", "Reject"] {
        let mut h = Harness::new();
        open_pending_detail(&mut h);
        for text in [
            "Approval needed",
            "Issue #12: Crash on start",
            "Opened by @octocat",
            "https://github.com/o/r/issues/12",
            "Others' GitHub items: ask first",
        ] {
            assert!(h.shows(text), "missing {text}");
        }
        let rt = h._rt.handle().clone();
        let _guard = rt.enter();
        h.click(button);
        assert_eq!(h.app.schedules.approval_busy.as_deref(), Some("j1"));
    }
}

#[test]
fn external_approval_results_update_the_job_or_show_the_error() {
    use crate::client::ExternalApprovalFailure;
    use crate::schedules::ScheduleAppAction;

    let mut h = Harness::new();
    open_pending_detail(&mut h);
    let rt = h._rt.handle().clone();
    let _guard = rt.enter();
    let decide = |h: &mut Harness, result| {
        h.app.schedules.approval_busy = Some("j1".into());
        h.app
            .handle_schedule_action(ScheduleAppAction::ExternalApprovalDecided {
                job_id: "j1".into(),
                result,
            });
        assert!(h.app.schedules.approval_busy.is_none());
    };

    decide(&mut h, Err(ExternalApprovalFailure::NoLongerPending));
    assert!(h.shows("This request is no longer pending."));

    let mut updated = pending_job();
    updated.pending_external_approval = None;
    decide(&mut h, Ok(updated));
    assert!(!h.shows("Approval needed"));
    assert!(!h.shows("This request is no longer pending."));
}

#[test]
fn issue_worker_without_any_source_is_a_field_error() {
    let mut h = Harness::new();
    h.screen = vec2(900.0, 2000.0);
    h.new_form();
    let form = &mut h.app.schedules.form;
    form.set_trigger_kind(TriggerKind::QuotaPaced);
    form.issue_worker_enabled = true;
    h.app.schedules.nav.page = FormPage::Action;
    assert!(h.shows("Dependabot pull requests"));
    assert!(h.shows("Others' pull requests"));
    assert!(!h.shows("Merge when checks pass"));
    h.app.schedules.form.issue_worker_pr_own = true;
    h.scroll_down();
    assert!(h.shows("Merge when checks pass"));
    assert!(h.shows("Never applies to others' pull requests"));

    h.app.schedules.form.issue_worker_pr_own = false;
    h.app.schedules.form.issue_worker_issues = false;
    let error = h.app.schedules.form.build_create_request().unwrap_err();
    assert_eq!(route_error(&error), (FormPage::Action, None), "{error}");
}

fn job_with_skipped_items() -> ScheduleJob {
    let mut job = waiting_job();
    job.quota_status = Some(
        serde_json::from_value(serde_json::json!({
            "reason": "No eligible open issues",
            "skippedIssues": [
                { "number": 359, "title": "Fix the parser", "reason": "open_pr", "prNumber": 360 },
                { "number": 362, "title": "Bump serde", "reason": "draft", "itemKind": "pr" },
                { "number": 7, "title": "x".repeat(200), "reason": "from_the_future" }
            ]
        }))
        .unwrap(),
    );
    job
}

#[test]
fn why_waiting_lists_skipped_issues_and_pull_requests() {
    let mut h = Harness::new();
    h.screen = vec2(900.0, 900.0);
    h.add_job(job_with_skipped_items());
    {
        let _guard = h._rt.enter();
        h.app.open_schedule_detail("j1", DetailTab::Status);
    }
    for text in [
        "Issue #359",
        "Fix the parser",
        "PR #360 already closes it",
        "PR #362",
        "Still a draft",
        "Issue #7",
        "Skipped by the daemon",
    ] {
        assert!(h.shows(text), "{text}");
    }

    h.screen = MIN_SCREEN;
    for (text, rect, clip) in h.texts() {
        if clip.intersects(rect) {
            assert!(rect.right() <= h.screen.x - 11.0, "{text:?} overflows");
        }
    }
}

#[test]
fn pull_requests_are_named_in_held_issues_and_runs() {
    let mut h = Harness::new();
    h.screen = vec2(900.0, 2000.0);
    h.add_job(waiting_job());
    {
        let _guard = h._rt.enter();
        h.app.open_schedule_detail("j1", DetailTab::Status);
    }
    let mut item = held_issue(
        12,
        crate::client::HeldIssueReason::InProgress,
        false,
        false,
        None,
        "j1",
        "Job",
    );
    item.item_kind = Some("pr".to_string());
    h.app.schedules.held_job_id = Some("j1".into());
    h.app.schedules.held_issues = vec![item];
    assert!(h.shows("PR #12 Issue title 12"));

    let run: crate::schedules::ScheduleRun = serde_json::from_value(serde_json::json!({
        "id": "r1", "jobId": "j1", "status": "completed",
        "triggeredAt": "2026-12-29T18:07:00Z", "triggerReason": "quota_paced",
        "issueNumber": 44, "issueTitle": "Bump serde", "itemKind": "pr"
    }))
    .unwrap();
    h.app.schedules.upsert_run(run);
    h.app.schedules.detail_tab = DetailTab::History;
    assert!(h.shows("PR #44 Bump serde"));
}

fn rects_filled(shape: &egui::Shape, out: &mut Vec<(Rect, Color32)>) {
    match shape {
        egui::Shape::Rect(r) => out.push((r.rect, r.fill)),
        egui::Shape::Vec(shapes) => shapes.iter().for_each(|s| rects_filled(s, out)),
        _ => {}
    }
}

#[test]
fn cards_are_only_as_tall_as_their_content() {
    let mut h = Harness::new();
    h.screen = vec2(900.0, 2000.0);
    h.add_job(pending_job());
    open_pending_detail(&mut h);
    h.app.schedules.held_job_id = Some("j1".into());
    h.app.schedules.held_issues = vec![held_issue(
        20,
        crate::client::HeldIssueReason::CompletedWorktree,
        true,
        true,
        None,
        "j1",
        "Main",
    )];
    h.app.schedules.confirm_release_issue = Some(20);
    assert!(h.shows("Approval needed") && h.shows("Release anyway"));

    let mut rects = Vec::new();
    for clipped in &h.settle().shapes {
        rects_filled(&clipped.shape, &mut rects);
    }
    // Cards and the confirmation inside one; page backgrounds use another fill.
    let cards: Vec<Rect> = rects
        .into_iter()
        .filter(|(r, fill)| {
            r.width() > 200.0 && (*fill == theme::BG_SURFACE || *fill == theme::BG_ELEVATED)
        })
        .map(|(r, _)| r)
        .collect();
    assert!(cards.len() >= 4, "{cards:?}");
    for card in cards {
        assert!(card.height() < 220.0, "stretched card: {card:?}");
    }
}

#[test]
fn filters_stay_on_one_row_at_any_count() {
    for jobs in [0, 2, 120] {
        let mut h = Harness::new();
        h.screen = vec2(900.0, 900.0);
        for n in 0..jobs {
            let mut job = shell_job();
            job.id = format!("j{n}");
            if n % 3 == 1 {
                job.status = ScheduleJobStatus::Paused;
            } else if n % 3 == 2 {
                job.status = ScheduleJobStatus::Completed;
            }
            h.add_job(job);
        }
        h.app.schedules.page_open = true;
        let texts = h.texts();
        let rects: Vec<Rect> = ["Active", "Paused", "History", "All"]
            .iter()
            .map(|name| {
                texts
                    .iter()
                    .find(|(t, ..)| t == name || t.starts_with(&format!("{name} (")))
                    .unwrap_or_else(|| panic!("{name} missing with {jobs} jobs"))
                    .1
            })
            .collect();
        for rect in &rects {
            assert_eq!(rect.center().y, rects[0].center().y, "{jobs} jobs");
            assert!(rect.right() <= 260.0 - 12.0, "{jobs} jobs: {rect:?}");
        }
        assert!(!h.shows("(0)"));
    }
}

#[test]
fn pending_approval_replaces_the_quota_status() {
    let mut h = Harness::new();
    h.screen = vec2(900.0, 900.0);
    let mut job = pending_job();
    job.status = ScheduleJobStatus::WaitingQuota;
    h.add_job(job);
    open_pending_detail(&mut h);
    // List row and summary badge.
    let labels = h
        .texts()
        .iter()
        .filter(|(t, ..)| t == "Needs approval")
        .count();
    assert_eq!(labels, 2);
    assert!(!h.shows("Waiting quota"));
}

#[test]
fn run_history_says_when_only_the_last_runs_are_listed() {
    let mut h = Harness::new();
    h.screen = vec2(900.0, 900.0);
    let mut job = shell_job();
    job.run_count = 50;
    h.add_job(job);
    {
        let _guard = h._rt.enter();
        h.app.open_schedule_detail("j1", DetailTab::History);
    }
    h.app.schedules.runs_loading.clear();
    // Nothing loaded yet: the plain count.
    assert!(h.shows("Run history (50)"));
    for n in 0..2 {
        let run: crate::schedules::ScheduleRun = serde_json::from_value(serde_json::json!({
            "id": format!("r{n}"), "jobId": "j1", "status": "completed",
            "triggeredAt": "2026-12-29T18:07:00Z", "triggerReason": "manual"
        }))
        .unwrap();
        h.app.schedules.upsert_run(run);
    }
    assert!(h.shows("Run history (last 2 of 50)"));
    h.app.schedules.runs_loading.insert("j1".into());
    assert!(h.shows("Run history (50)"));
}
