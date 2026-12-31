//! Widgets of the install catalog and of its install confirmation.

use crate::browse::{
    InstallStep, MAX_VAR_VALUE, Target, clean, format_size, missing_required_vars, safe_url,
};
use crate::protocol::{BrowseItem, BrowseKind, BrowsePreview, BrowsePreviewVariable};
use crate::state::{Modal, TillrApp};
use crate::theme;
use crate::ui::{
    apply_flat_settings_radii, ext_badge, ext_card, ext_note, ext_separator, ext_small_button,
    ext_tab, modal_frame, settings_field,
};
use egui::{Align, Key, Layout, RichText, ScrollArea, TextEdit, Ui, vec2};
use std::collections::{BTreeMap, BTreeSet};
use std::time::Instant;

const SUMMARY_CHARS: usize = 240;

enum RowAction {
    Install(Target),
    Cancel,
    Open(String),
}

fn text(s: impl Into<String>, size: f32, color: egui::Color32) -> egui::Label {
    egui::Label::new(RichText::new(s).size(size).color(color)).wrap()
}

fn shorten(s: &str, max: usize) -> String {
    match s.char_indices().nth(max) {
        Some((end, _)) => format!("{}…", &s[..end]),
        None => s.to_string(),
    }
}

/// A link that is only clickable for `https://` URLs.
fn https_link(ui: &mut Ui, label: &str, url: &str, open: &mut Option<String>) {
    let Some(url) = safe_url(url) else {
        return;
    };
    let link = egui::Link::new(RichText::new(label).size(10.5));
    if ui.add(link).on_hover_text(&url).clicked() {
        *open = Some(url);
    }
}

pub(crate) fn draw_catalog(app: &mut TillrApp, ui: &mut Ui) {
    if let Some(wait) = app.poll_browse_search(Instant::now()) {
        ui.ctx().request_repaint_after(wait);
    }
    let kind = app.ext_settings.browse.kind;
    let mut select = None;
    ui.horizontal(|ui| {
        ui.spacing_mut().item_spacing.x = 4.0;
        for (k, label) in [(BrowseKind::Mcp, "MCP"), (BrowseKind::Skill, "Skills")] {
            if ext_tab(ui, label, k == kind) {
                select = Some(k);
            }
        }
    });
    if let Some(k) = select {
        app.select_browse_kind(k);
    }
    ui.add_space(6.0);
    let search = ui.add(theme::Field(
        settings_field(TextEdit::singleline(&mut app.ext_settings.browse.query))
            .hint_text("Search")
            .char_limit(200)
            .desired_width(f32::INFINITY),
    ));
    if search.changed() {
        app.browse_query_changed();
        ui.ctx().request_repaint();
    }
    ui.add_space(8.0);

    let browse = &app.ext_settings.browse;
    let mut action = None;
    let mut retry = false;
    let mut more = false;
    let mut open = None;
    if browse.unsupported() {
        let what = match browse.kind {
            BrowseKind::Mcp => "MCP servers",
            BrowseKind::Skill => "skills",
        };
        ext_note(
            ui,
            &format!("This daemon cannot browse {what} yet."),
            theme::TEXT_MUTED,
        );
        return;
    }
    if let Some(source) = &browse.source {
        ui.horizontal_wrapped(|ui| {
            ui.spacing_mut().item_spacing.x = 4.0;
            ui.add(text("Source:", 10.5, theme::TEXT_DIM));
            if safe_url(&source.url).is_some() {
                https_link(ui, &source.name, &source.url, &mut open);
            } else {
                ui.add(text(&source.name, 10.5, theme::TEXT_DIM));
            }
        });
        if browse.stale {
            ext_note(
                ui,
                "Could not refresh: showing the previous copy.",
                theme::TEXT_MUTED,
            );
        }
        ui.add_space(4.0);
    }
    if !browse.items.is_empty() {
        ext_card(ui, |ui| {
            for (idx, item) in browse.items.iter().enumerate() {
                if idx > 0 {
                    ext_separator(ui);
                }
                ui.add_space(6.0);
                ui.push_id(("browse", idx), |ui| {
                    draw_row(ui, item, &browse.step, browse.busy(), &mut action);
                });
                ui.add_space(6.0);
            }
        });
        ui.add_space(8.0);
    }
    if let Some(e) = &browse.error {
        ext_note(ui, &e.message, theme::RED);
        retry = ext_small_button(ui, "Retry", false).clicked();
    } else if browse.loading {
        ext_note(ui, "Loading...", theme::TEXT_DIM);
    } else if browse.items.is_empty() {
        ext_note(ui, "Nothing found", theme::TEXT_DIM);
    } else if browse.has_more() {
        more = ext_small_button(ui, "Load more", false).clicked();
    }

    if retry {
        // A failed "Load more" keeps the pages already shown.
        if app.ext_settings.browse.items.is_empty() {
            app.reload_browse();
        } else {
            app.load_more_browse();
        }
    }
    if more {
        app.load_more_browse();
    }
    match action {
        Some(RowAction::Install(target)) => app.preview_browse(target),
        Some(RowAction::Cancel) => app.cancel_browse_install(),
        Some(RowAction::Open(url)) => open = Some(url),
        None => {}
    }
    if let Some(url) = open {
        app.open_link(url);
    }
}

fn draw_row(
    ui: &mut Ui,
    item: &BrowseItem,
    step: &InstallStep,
    busy: bool,
    action: &mut Option<RowAction>,
) {
    ui.set_width(ui.available_width());
    ui.spacing_mut().item_spacing.y = 2.0;
    ui.add(text(shorten(&item.name, 120), 12.5, theme::TEXT_PRIMARY));
    if let Some(category) = &item.category {
        ui.add(text(shorten(category, 80), 10.5, theme::TEXT_DIM));
    }
    if let Some(summary) = &item.summary {
        ui.add(text(
            shorten(summary, SUMMARY_CHARS),
            10.5,
            theme::TEXT_MUTED,
        ));
    }
    if let Some(repo) = &item.repo {
        ui.add(egui::Label::new(RichText::new(repo).size(10.5).color(theme::TEXT_DIM)).truncate());
    }
    let previewing = matches!(step, InstallStep::Previewing(t) if t.id == item.id);
    let mut open = None;
    ui.horizontal_wrapped(|ui| {
        ui.spacing_mut().item_spacing.x = 6.0;
        if item.installed {
            ext_badge(ui, "Installed");
        } else if previewing {
            ui.add(egui::Spinner::new().size(12.0));
            ui.add(text("Preparing preview...", 10.5, theme::TEXT_MUTED));
            if ext_small_button(ui, "Cancel", false).clicked() {
                *action = Some(RowAction::Cancel);
            }
        } else if item.installable {
            let clicked = ui
                .add_enabled_ui(!busy, |ui| ext_small_button(ui, "Install", true))
                .inner
                .clicked();
            if clicked {
                *action = Some(RowAction::Install(Target {
                    id: item.id.clone(),
                    url: item.url.clone(),
                }));
            }
            if let Some(url) = safe_url(&item.url)
                && ext_small_button(ui, "repo", false)
                    .on_hover_text(&url)
                    .clicked()
            {
                open = Some(url);
            }
        } else if let Some(url) = safe_url(&item.url)
            && ext_small_button(ui, "Open repo", false).clicked()
        {
            open = Some(url);
        }
    });
    if let Some(url) = open {
        *action = Some(RowAction::Open(url));
    }
    if let InstallStep::PreviewFailed(target, error) = step
        && target.id == item.id
    {
        ui.add(text(shorten(error, 400), 10.5, theme::RED));
        if ext_small_button(ui, "Preview again", false).clicked() {
            *action = Some(RowAction::Install(target.clone()));
        }
    }
}

fn heading(ui: &mut Ui, title: &str) {
    ui.add_space(10.0);
    ui.label(
        RichText::new(title)
            .size(11.0)
            .strong()
            .color(theme::TEXT_MUTED),
    );
    ui.add_space(3.0);
}

fn mono(ui: &mut Ui, s: &str) {
    ui.add(
        egui::Label::new(
            RichText::new(s)
                .size(11.5)
                .monospace()
                .color(theme::TEXT_BODY),
        )
        .wrap(),
    );
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct VarBadges {
    req_label: Option<&'static str>,
    secret: bool,
    fixed: bool,
}

fn var_badges(kind: BrowseKind, var: &BrowsePreviewVariable) -> VarBadges {
    VarBadges {
        req_label: var
            .editable
            .then_some(if var.required { "required" } else { "optional" }),
        secret: var.secret,
        fixed: !var.editable && kind == BrowseKind::Mcp,
    }
}

fn secret_hint_text(var: &BrowsePreviewVariable, revealed: bool) -> Option<String> {
    let def = var.default.as_deref()?;
    if var.secret && !revealed {
        Some("••••••".to_string())
    } else {
        Some(clean(def))
    }
}

fn draw_preview(
    ui: &mut Ui,
    preview: &BrowsePreview,
    var_values: &mut BTreeMap<String, String>,
    var_reveal: &mut BTreeSet<String>,
    inputs_enabled: bool,
    open: &mut Option<String>,
) {
    for warning in &preview.warnings {
        ui.add(text(format!("Warning: {warning}"), 12.0, theme::RED));
    }
    if preview.kind == BrowseKind::Skill {
        ui.add(text(
            "Skills are instructions your agents will follow. Install only what you trust.",
            12.0,
            theme::ACCENT,
        ));
    }
    if let Some(summary) = &preview.summary {
        ui.add_space(6.0);
        ui.add(text(summary, 11.5, theme::TEXT_BODY));
    }

    heading(ui, "Source");
    let source = &preview.source;
    if let Some(repo) = &source.repo {
        mono(ui, repo);
    }
    if let Some(commit) = &source.commit {
        mono(
            ui,
            &format!("commit {}", commit.chars().take(7).collect::<String>()),
        );
    }
    if let Some(path) = &source.path {
        mono(ui, path);
    }
    match safe_url(&source.url) {
        Some(url) => https_link(ui, &url, &url, open),
        None => ext_note(ui, "No safe link to the source", theme::TEXT_DIM),
    }

    heading(ui, "Destination");
    match &preview.destination {
        Some(destination) => mono(ui, destination),
        None => {
            ui.add(text(
                "tillr's MCP server configuration",
                11.5,
                theme::TEXT_BODY,
            ));
        }
    }

    heading(ui, "Commands");
    if preview.commands.is_empty() {
        ui.add(text("Nothing runs by itself", 11.5, theme::TEXT_BODY));
    }
    for command in &preview.commands {
        mono(ui, command);
    }

    heading(ui, "Files");
    let total = preview
        .files
        .iter()
        .fold(0u64, |sum, f| sum.saturating_add(f.size));
    ui.add(text(
        format!("{} files, {}", preview.files.len(), format_size(total)),
        11.5,
        theme::TEXT_BODY,
    ));
    if !preview.files.is_empty() {
        ScrollArea::vertical()
            .id_salt("browse_files")
            .max_height(120.0)
            .auto_shrink([false, true])
            .show(ui, |ui| {
                for file in &preview.files {
                    let mark = if file.executable {
                        "  [executable]"
                    } else {
                        ""
                    };
                    mono(
                        ui,
                        &format!("{}  {}{mark}", file.path, format_size(file.size)),
                    );
                }
            });
    }

    heading(ui, "Variables");
    if preview.variables.is_empty() {
        ui.add(text("None found", 11.5, theme::TEXT_BODY));
    }
    for (idx, var) in preview.variables.iter().enumerate() {
        let badges = var_badges(preview.kind, var);
        ui.horizontal_wrapped(|ui| {
            ui.spacing_mut().item_spacing.x = 6.0;
            mono(ui, &clean(&var.name));
            match badges.req_label {
                Some("required") => ext_badge(ui, "required"),
                Some(label) => {
                    ui.add(text(label, 10.0, theme::TEXT_DIM));
                }
                None => {}
            }
            if badges.secret {
                ext_badge(ui, "secret");
            }
            if badges.fixed {
                ext_badge(ui, "fixed");
            }
        });
        if let Some(description) = &var.description {
            ui.add(text(description, 10.5, theme::TEXT_MUTED));
        }
        if var.editable {
            let val = var_values.entry(var.name.clone()).or_default();
            ui.add_enabled_ui(inputs_enabled, |ui| {
                if !var.choices.is_empty() {
                    let selected_label = if val.is_empty() {
                        "Select...".to_string()
                    } else {
                        clean(val)
                    };
                    theme::with_field_style(ui, |ui| {
                        egui::ComboBox::from_id_salt(("browse_var", idx, &var.name))
                            .selected_text(selected_label)
                            .width(ui.available_width().min(360.0))
                            .show_ui(ui, |ui| {
                                theme::apply_row_style(ui);
                                if !var.required {
                                    ui.selectable_value(val, String::new(), "(none)");
                                }
                                for choice in &var.choices {
                                    ui.selectable_value(val, choice.clone(), clean(choice));
                                }
                            })
                    });
                } else {
                    let revealed = var.secret && var_reveal.contains(&var.name);
                    ui.horizontal(|ui| {
                        let reserve = if var.secret { 58.0 } else { 0.0 };
                        let width = (ui.available_width() - reserve).max(120.0);
                        let mut edit = settings_field(TextEdit::singleline(val))
                            .password(var.secret && !revealed)
                            .char_limit(MAX_VAR_VALUE)
                            .desired_width(width);
                        if let Some(hint) = secret_hint_text(var, revealed) {
                            edit = edit.hint_text(hint);
                        }
                        ui.add(theme::Field(edit));
                        if var.secret {
                            let label = if revealed { "Hide" } else { "Show" };
                            if ext_small_button(ui, label, false).clicked() {
                                if revealed {
                                    var_reveal.remove(&var.name);
                                } else {
                                    var_reveal.insert(var.name.clone());
                                }
                            }
                        }
                    });
                }
            });
        } else if let Some(def) = &var.default {
            let shown = if var.secret {
                "••••••".to_string()
            } else {
                clean(def)
            };
            mono(ui, &shown);
        }
        ui.add_space(6.0);
    }
}

/// Enter never confirms an install, not even on a button reached with Tab. Runs before any
/// widget is drawn: the panels behind the modal must not react to it either.
pub(crate) fn swallow_enter(app: &TillrApp, ctx: &egui::Context) {
    if !matches!(app.modal, Some(Modal::BrowseInstall)) {
        return;
    }
    ctx.input_mut(|i| {
        i.events.retain(|e| {
            !matches!(
                e,
                egui::Event::Key {
                    key: Key::Enter,
                    ..
                }
            )
        })
    });
}

pub(crate) fn draw_install_modal(app: &mut TillrApp, ctx: &egui::Context, backdrop_clicked: bool) {
    let shared_busy = app.ext_settings.shared_busy();
    let saving = app.ext_settings.saving;
    let browse = &mut app.ext_settings.browse;
    let preview_seq = browse.preview_seq;
    let installing = browse.installing.is_some();
    let InstallStep::Confirm {
        target,
        preview,
        error,
    } = &browse.step
    else {
        app.modal = None;
        return;
    };
    let can_install = !shared_busy && !saving;
    let installable = preview.preview_id.is_some() && preview.blocked.is_none();
    let terminal_error = error.as_ref().is_some_and(|e| e.terminal);
    let var_values = &mut browse.var_values;
    let var_reveal = &mut browse.var_reveal;

    let mut close = backdrop_clicked
        || (!ctx.memory(|m| m.any_popup_open()) && ctx.input(|i| i.key_pressed(Key::Escape)));
    let mut confirm = false;
    let mut again = None;
    let mut open = None;
    let screen = ctx.screen_rect();
    let width = (screen.width() - 72.0).clamp(240.0, 520.0);

    egui::Window::new("browse_install_modal")
        .title_bar(false)
        .collapsible(false)
        .resizable(false)
        .order(egui::Order::Foreground)
        .anchor(egui::Align2::CENTER_CENTER, [0.0, 0.0])
        .default_width(width)
        .min_width(width)
        .max_width(width)
        .frame(modal_frame())
        .show(ctx, |ui| {
            apply_flat_settings_radii(ui);
            ui.set_width(width);
            ui.add(
                egui::Label::new(
                    RichText::new(format!("Install {}?", shorten(&preview.name, 120)))
                        .size(15.5)
                        .strong()
                        .color(theme::TEXT_PRIMARY),
                )
                .wrap(),
            );
            ui.add_space(8.0);
            ScrollArea::vertical()
                .id_salt(("browse_preview", preview_seq))
                .max_height((screen.height() - 210.0).max(120.0))
                .auto_shrink([false, true])
                .show(ui, |ui| {
                    draw_preview(
                        ui,
                        preview,
                        var_values,
                        var_reveal,
                        !installing && !terminal_error,
                        &mut open,
                    );
                });
            let missing = missing_required_vars(preview, var_values);
            ui.add_space(10.0);
            let reason = preview.blocked.clone().or_else(|| {
                (!installable).then(|| "The daemon cannot install this item.".to_string())
            });
            if let Some(reason) = reason {
                ui.add(text(reason, 12.0, theme::RED));
            }
            if let Some(error) = error {
                ui.add(text(shorten(&error.message, 400), 12.0, theme::RED));
            }
            if installable && !terminal_error && !missing.is_empty() {
                let labels: Vec<String> = missing.iter().map(|n| clean(n)).collect();
                ui.add(text(
                    format!("Fill required: {}", labels.join(", ")),
                    11.0,
                    theme::ACCENT,
                ));
            }
            ui.add_space(8.0);
            ui.allocate_ui_with_layout(
                vec2(ui.available_width(), 28.0),
                Layout::right_to_left(Align::Center),
                |ui| {
                    ui.spacing_mut().item_spacing.x = 8.0;
                    if terminal_error {
                        if ext_small_button(ui, "Preview again", true).clicked() {
                            again = Some(target.clone());
                        }
                    } else if installable {
                        let label = if installing {
                            "Installing..."
                        } else {
                            "Install"
                        };
                        confirm = ui
                            .add_enabled_ui(can_install && missing.is_empty(), |ui| {
                                ext_small_button(ui, label, true)
                            })
                            .inner
                            .clicked();
                    }
                    let cancel = ui
                        .add_enabled_ui(!installing, |ui| ext_small_button(ui, "Cancel", false))
                        .inner;
                    close |= cancel.clicked();
                    if !installable
                        && let Some(url) = safe_url(&target.url)
                        && ext_small_button(ui, "Open repo", false).clicked()
                    {
                        open = Some(url);
                    }
                },
            );
        });

    if confirm {
        app.confirm_browse_install();
    } else if let Some(target) = again {
        app.preview_browse(target);
    } else if close {
        app.cancel_browse_install();
    }
    if let Some(url) = open {
        app.open_link(url);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::browse::BrowseAction;
    use crate::client::DaemonClient;
    use crate::state::SettingsSection;

    fn frame(ctx: &egui::Context, app: &mut TillrApp, events: Vec<egui::Event>) {
        let raw = egui::RawInput {
            events,
            screen_rect: Some(egui::Rect::from_min_size(
                egui::Pos2::ZERO,
                vec2(360.0, 400.0),
            )),
            ..Default::default()
        };
        let _ = ctx.run(raw, |ctx| {
            swallow_enter(app, ctx);
            egui::CentralPanel::default().show(ctx, |ui| draw_catalog(app, ui));
            if matches!(app.modal, Some(Modal::BrowseInstall)) {
                draw_install_modal(app, ctx, false);
            }
        });
    }

    fn press(key: Key) -> egui::Event {
        egui::Event::Key {
            key,
            physical_key: None,
            pressed: true,
            repeat: false,
            modifiers: egui::Modifiers::NONE,
        }
    }

    #[tokio::test]
    async fn enter_never_installs_and_esc_cancels() {
        let cfg = crate::config::AppConfig {
            base_url: "http://127.0.0.1:1".into(),
            auth_token: "test".into(),
            projects_root: None,
        };
        let mut app = TillrApp::new(
            tokio::runtime::Handle::current(),
            DaemonClient::new(&cfg).unwrap(),
            "/tmp".into(),
            None,
            None,
        );
        app.show_right_sidebar = true;
        app.settings_section = Some(SettingsSection::Extensions);
        app.select_ext_browse();
        let long = "x".repeat(600);
        app.handle_browse(BrowseAction::Loaded {
            seq: app.ext_settings.browse.seq,
            offset: 0,
            result: Ok(serde_json::from_value(serde_json::json!({
                "total": 2,
                "source": { "name": long, "url": "https://x.test" },
                "items": [{ "id": "a", "name": long, "summary": long, "repo": long,
                            "installable": true, "url": "https://x.test" }]
            }))
            .unwrap()),
        });
        app.preview_browse(Target {
            id: "a".into(),
            url: "https://x.test".into(),
        });
        app.handle_browse(BrowseAction::Previewed {
            seq: app.ext_settings.browse.preview_seq,
            result: Ok(Box::new(
                serde_json::from_value(serde_json::json!({
                    "previewId": "p", "name": long, "commands": [long],
                    "warnings": [long], "files": [{ "path": long, "size": 1 }]
                }))
                .unwrap(),
            )),
        });
        let ctx = egui::Context::default();
        frame(&ctx, &mut app, vec![]);
        for _ in 0..8 {
            frame(&ctx, &mut app, vec![press(Key::Tab)]);
            frame(&ctx, &mut app, vec![press(Key::Enter)]);
            frame(&ctx, &mut app, vec![]);
        }
        assert!(app.ext_settings.browse.installing.is_none());
        assert!(matches!(app.modal, Some(Modal::BrowseInstall)));
        frame(&ctx, &mut app, vec![press(Key::Escape)]);
        assert!(app.modal.is_none());
    }

    #[tokio::test]
    async fn renders_editable_and_fixed_mcp_variables() {
        let cfg = crate::config::AppConfig {
            base_url: "http://127.0.0.1:1".into(),
            auth_token: "test".into(),
            projects_root: None,
        };
        let mut app = TillrApp::new(
            tokio::runtime::Handle::current(),
            DaemonClient::new(&cfg).unwrap(),
            "/tmp".into(),
            None,
            None,
        );
        app.show_right_sidebar = true;
        app.settings_section = Some(SettingsSection::Extensions);
        app.select_ext_browse();
        app.preview_browse(Target {
            id: "srv".into(),
            url: "https://x.test".into(),
        });
        app.handle_browse(BrowseAction::Previewed {
            seq: app.ext_settings.browse.preview_seq,
            result: Ok(Box::new(
                serde_json::from_value(serde_json::json!({
                    "previewId": "p-mcp",
                    "kind": "mcp",
                    "name": "srv",
                    "variables": [
                        { "name": "TOKEN", "description": "API token", "required": true, "secret": true, "editable": true },
                        { "name": "MODE", "required": true, "editable": true, "default": "auto", "choices": ["auto", "manual"] },
                        { "name": "FIXED", "editable": false, "default": "1" }
                    ]
                }))
                .unwrap(),
            )),
        });
        let ctx = egui::Context::default();
        frame(&ctx, &mut app, vec![]);
        assert!(matches!(app.modal, Some(Modal::BrowseInstall)));
        assert_eq!(
            app.ext_settings
                .browse
                .var_values
                .get("MODE")
                .map(String::as_str),
            Some("auto")
        );
        assert!(!app.ext_settings.browse.var_values.contains_key("FIXED"));
    }

    #[test]
    fn var_badges_and_secret_hint_follow_kind_and_visibility() {
        let mcp_fixed: BrowsePreviewVariable =
            serde_json::from_value(serde_json::json!({ "name": "HOST", "editable": false }))
                .unwrap();
        assert_eq!(
            var_badges(BrowseKind::Mcp, &mcp_fixed),
            VarBadges {
                req_label: None,
                secret: false,
                fixed: true,
            }
        );

        let skill_var: BrowsePreviewVariable =
            serde_json::from_value(serde_json::json!({ "name": "KEY", "secret": true })).unwrap();
        assert_eq!(
            var_badges(BrowseKind::Skill, &skill_var),
            VarBadges {
                req_label: None,
                secret: true,
                fixed: false,
            }
        );

        let mcp_req: BrowsePreviewVariable = serde_json::from_value(serde_json::json!({
            "name": "TOKEN",
            "editable": true,
            "required": true,
            "secret": true,
            "default": "s3cr\u{200B}et"
        }))
        .unwrap();
        assert_eq!(
            var_badges(BrowseKind::Mcp, &mcp_req),
            VarBadges {
                req_label: Some("required"),
                secret: true,
                fixed: false,
            }
        );
        assert_eq!(secret_hint_text(&mcp_req, false).as_deref(), Some("••••••"));
        assert_eq!(secret_hint_text(&mcp_req, true).as_deref(), Some("s3cret"));

        let mcp_opt: BrowsePreviewVariable = serde_json::from_value(serde_json::json!({
            "name": "PORT",
            "editable": true,
            "default": "8080"
        }))
        .unwrap();
        assert_eq!(
            var_badges(BrowseKind::Mcp, &mcp_opt),
            VarBadges {
                req_label: Some("optional"),
                secret: false,
                fixed: false,
            }
        );
        assert_eq!(secret_hint_text(&mcp_opt, false).as_deref(), Some("8080"));
    }

    #[tokio::test]
    async fn escape_does_not_close_modal_while_popup_is_open() {
        let cfg = crate::config::AppConfig {
            base_url: "http://127.0.0.1:1".into(),
            auth_token: "test".into(),
            projects_root: None,
        };
        let mut app = TillrApp::new(
            tokio::runtime::Handle::current(),
            DaemonClient::new(&cfg).unwrap(),
            "/tmp".into(),
            None,
            None,
        );
        app.show_right_sidebar = true;
        app.settings_section = Some(SettingsSection::Extensions);
        app.select_ext_browse();
        app.preview_browse(Target {
            id: "srv".into(),
            url: "https://x.test".into(),
        });
        app.handle_browse(BrowseAction::Previewed {
            seq: app.ext_settings.browse.preview_seq,
            result: Ok(Box::new(
                serde_json::from_value(serde_json::json!({
                    "previewId": "p-mcp",
                    "kind": "mcp",
                    "name": "srv",
                    "variables": [
                        { "name": "MODE", "required": true, "editable": true, "default": "auto", "choices": ["auto", "manual"] }
                    ]
                }))
                .unwrap(),
            )),
        });

        let ctx = egui::Context::default();
        ctx.memory_mut(|m| m.open_popup(egui::Id::new("test_choice_popup")));
        frame(&ctx, &mut app, vec![press(Key::Escape)]);
        assert!(matches!(app.modal, Some(Modal::BrowseInstall)));
        assert_eq!(
            app.ext_settings
                .browse
                .var_values
                .get("MODE")
                .map(String::as_str),
            Some("auto")
        );

        ctx.memory_mut(|m| m.close_popup());
        frame(&ctx, &mut app, vec![press(Key::Escape)]);
        assert!(app.modal.is_none());
    }
}
