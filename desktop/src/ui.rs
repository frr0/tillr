use crate::commands::{CommandGroup, CommandMode, QuickCommand, quick_commands_for_agent};
use crate::delegation::{
    DelegationEntry, DelegationPhase, delegation_elapsed_ms, format_elapsed_ms,
    is_delegate_tool_covered,
};
use crate::icons;
use crate::markdown::{MarkdownAction, linkified_label, linkified_label_response, render_markdown};
use crate::protocol::{
    AGENT_ORDER, ActivityKind, AgentType, BrowserActivity, ChatMessage, ClaudePermissionMode,
    DEFAULT_MODEL_LABEL, EffortLevel, ExtensionItem, ExtensionsResponse,
    MarkNotificationsReadRequest, MessagePart, MessageRole, ModelOption, NativeBillingMode,
    SessionBrowserStatus, SessionStatus, SideAgentStatus, SkillSelection, SubagentInfo,
    SubagentStatus, ToolCallBlock, ToolStatus, UpdateEnergySettingsRequest, UpdateSessionRequest,
    default_model_description, hides_model,
};
use crate::side_agent::{SideEntry, side_elapsed_ms};
use crate::state::{
    ActiveSession, Focus, HandoffContextMode, HandoffModal, LaunchOptions, McpSelectionMode, Modal,
    NATIVE_NO_KEY_WARNING, SettingsSection, TillrApp, listed_skills, toggle_mcp_id,
    toggle_skill_id,
};
use crate::theme;
use egui::text::{LayoutJob, TextFormat};
use egui::{
    Align, Color32, CornerRadius, FontId, Key, Layout, Margin, RichText, ScrollArea, Sense, Stroke,
    TextEdit, Ui, Vec2, pos2, vec2,
};

const MAX_CHAT_COL_W: f32 = 820.0;

impl eframe::App for TillrApp {
    fn update(&mut self, ctx: &egui::Context, _frame: &mut eframe::Frame) {
        draw_app(self, ctx);
    }
}

/// One frame of the whole window; separate from `update` so tests can drive it.
pub(crate) fn draw_app(app: &mut TillrApp, ctx: &egui::Context) {
    app.set_window_focused(ctx.input(|i| i.viewport().focused).unwrap_or(true));
    app.poll_channels();
    handle_keyboard(app, ctx);
    handle_dropped_files(app, ctx);

    if app.should_quit {
        ctx.send_viewport_cmd(egui::ViewportCommand::Close);
        return;
    }

    // Request smooth repaint while any tool, session, or activity is running
    let any_running = app
        .active_session
        .as_ref()
        .map(|s| s.status == SessionStatus::Running)
        .unwrap_or(false)
        || app
            .subagents
            .iter()
            .any(|a| a.status == SubagentStatus::Running);
    if any_running {
        ctx.request_repaint_after(std::time::Duration::from_millis(33));
    }

    // 1. Minimalist Bottom Status Bar
    egui::TopBottomPanel::bottom("status_bar")
        .exact_height(26.0)
        .frame(
            egui::Frame::new()
                .fill(theme::BG_SIDEBAR)
                .stroke(Stroke::new(1.0_f32, theme::BORDER))
                .inner_margin(Margin::symmetric(12, 3)),
        )
        .show(ctx, |ui| draw_status_bar(app, ui));

    // 2. Collapsible Left Sidebar
    if app.show_sidebar {
        egui::SidePanel::left("sidebar")
            .resizable(true)
            .default_width(272.0)
            .width_range(210.0..=400.0)
            .frame(
                egui::Frame::new()
                    .fill(theme::BG_SIDEBAR)
                    .stroke(Stroke::new(
                        1.0_f32,
                        if app.focus == Focus::Sidebar {
                            theme::ACCENT_SOFT
                        } else {
                            theme::BORDER
                        },
                    ))
                    .inner_margin(Margin::symmetric(12, 12)),
            )
            .show(ctx, |ui| draw_sidebar(app, ui));
    }

    // 2b. Collapsible Right Settings Sidebar (APK-style)
    if app.show_right_sidebar && !app.schedules.page_open {
        egui::SidePanel::right("settings_sidebar")
            .resizable(true)
            .default_width(370.0)
            .width_range(310.0..=520.0)
            .frame(
                egui::Frame::new()
                    .fill(theme::BG_SIDEBAR)
                    .stroke(Stroke::new(1.0_f32, theme::BORDER))
                    .inner_margin(Margin::symmetric(14, 12)),
            )
            .show(ctx, |ui| draw_right_sidebar(app, ui));
    }

    // 3. Main Workspace (Session Header + Centered Chat + Centered Composer)
    egui::CentralPanel::default()
        .frame(egui::Frame::new().fill(theme::BG_BASE))
        .show(ctx, |ui| {
            if app.schedules.page_open {
                crate::schedules_ui::draw_page(app, ui);
                return;
            }

            // Top session header bar
            egui::TopBottomPanel::top("session_header")
                .exact_height(48.0)
                .frame(
                    egui::Frame::new()
                        .fill(theme::BG_BASE)
                        .stroke(Stroke::new(1.0_f32, theme::BORDER))
                        .inner_margin(Margin::symmetric(16, 8)),
                )
                .show_inside(ui, |ui| draw_session_header(app, ui));

            // Bottom Terminal Drawer (VS Code / IntelliJ style). Available in a chat and on the
            // home screen, where it runs in the selected folder before the session exists.
            if app.show_terminal {
                let (session_id, default_cwd) = app.terminal_target();
                let mut close_term = false;
                let mut term_url = None;
                let max_term_h = (ui.available_height() - 100.0).max(260.0);
                egui::TopBottomPanel::bottom("terminal_drawer")
                    .resizable(true)
                    .default_height(260.0)
                    .height_range(120.0..=max_term_h)
                    .frame(
                        egui::Frame::new()
                            .fill(theme::BG_CODE)
                            .stroke(Stroke::new(1.0_f32, theme::BORDER_STRONG)),
                    )
                    .show_inside(ui, |ui| {
                        let out = crate::terminal::draw_terminal_drawer(
                            ui,
                            &mut app.terminal,
                            &session_id,
                            &default_cwd,
                            &mut app.focus_terminal_input,
                        );
                        if out.close_requested {
                            close_term = true;
                        }
                        term_url = out.open_url;
                    });
                if let Some(url) = term_url {
                    app.open_link(url);
                }
                if close_term {
                    app.show_terminal = false;
                }
            }

            // Bottom Composer (allocated before Activity so Activity can never push it off-screen)
            egui::TopBottomPanel::bottom("composer_panel")
                .show_separator_line(false)
                .frame(
                    egui::Frame::new()
                        .fill(theme::BG_BASE)
                        .inner_margin(Margin {
                            left: 16,
                            right: 16,
                            top: 6,
                            bottom: 12,
                        }),
                )
                .show_inside(ui, |ui| draw_composer(app, ui));

            // Unified Activity panel above the composer (sized against remaining height)
            if !app.subagents.is_empty() {
                draw_activity_bottom_panel(app, ui);
            }

            // Chat message stream
            egui::CentralPanel::default()
                .frame(
                    egui::Frame::new()
                        .fill(theme::BG_BASE)
                        .inner_margin(Margin::symmetric(16, 8)),
                )
                .show_inside(ui, |ui| draw_chat_messages(app, ui));
        });

    crate::schedules_ui::close_orphan_menu(app, ctx);

    // 4. Floating Frameless Modals with Backdrop Scrim
    draw_modals(app, ctx);

    keep_prompt_focused(app, ctx);
    crate::schedules_ui::track_outside_field(app, ctx);
}

fn stored_id(ctx: &egui::Context, key: &str) -> Option<egui::Id> {
    ctx.data(|d| d.get_temp::<egui::Id>(egui::Id::new(key)))
}

fn popup_open(app: &TillrApp, ctx: &egui::Context) -> bool {
    app.home_folder_popup_was_open
        || ctx.memory(|m| m.any_popup_open())
        || ctx.is_context_menu_open()
}

/// True when nothing else wants the keyboard, so the prompt may take it.
fn prompt_can_take_focus(app: &TillrApp, ctx: &egui::Context) -> bool {
    app.modal.is_none()
        && !app.schedules.page_open
        && !popup_open(app, ctx)
        && !app.focus_sidebar_search
        && !app.focus_terminal_input
        && ctx.memory(|m| m.focused().is_none())
}

/// Gives the prompt keyboard focus before the widgets of this frame read the input.
fn focus_prompt(app: &mut TillrApp, ctx: &egui::Context) {
    app.focus = Focus::Composer;
    app.unfocus_composer = false;
    if let Some(id) = stored_id(ctx, "tillr_composer_id") {
        ctx.memory_mut(|m| m.request_focus(id));
    }
}

/// End of frame: the prompt takes the keyboard back whenever no other text field, modal or
/// popup owns it, and hands it over to an open modal.
fn keep_prompt_focused(app: &mut TillrApp, ctx: &egui::Context) {
    let Some(id) = stored_id(ctx, "tillr_composer_id") else {
        return;
    };
    if app.modal.is_some() || app.schedules.page_open {
        ctx.memory_mut(|m| m.surrender_focus(id));
        return;
    }
    let search_focused =
        stored_id(ctx, "tillr_sidebar_search_id").is_some_and(|id| ctx.memory(|m| m.has_focus(id)));
    // Any mouse click leaves the keyboard-only sidebar state.
    let clicked = ctx.input(|i| i.pointer.any_released());
    if !app.show_sidebar || (clicked && !search_focused) {
        app.focus = Focus::Composer;
    }
    // Wait for the button release so drags and clicks on other text fields are not disturbed.
    let pointer_busy = ctx.input(|i| i.pointer.any_down() || i.pointer.any_pressed());
    if app.focus == Focus::Composer
        && !pointer_busy
        && ctx.read_response(id).is_some()
        && prompt_can_take_focus(app, ctx)
    {
        ctx.memory_mut(|m| m.request_focus(id));
        ctx.request_repaint();
    }
}

fn handle_keyboard(app: &mut TillrApp, ctx: &egui::Context) {
    crate::browse_ui::swallow_enter(app, ctx);

    // While the embedded terminal has focus every key belongs to the shell (Ctrl+R, Ctrl+N,
    // Esc, Ctrl+V…); only Alt+T is kept, to close the drawer.
    if app.show_terminal
        && app.modal.is_none()
        && !app.schedules.page_open
        && ctx.memory(|m| m.has_focus(crate::terminal::surface_id()))
    {
        app.alt_pending_key = None;
        let alt_t = ctx.input_mut(|i| {
            let hit = i
                .events
                .iter()
                .any(|ev| is_alt_plain_key_pressed(ev, egui::Modifiers::NONE, Key::T));
            if hit {
                i.events.retain(|ev| {
                    !matches!(
                        ev,
                        egui::Event::Key { key: Key::T, .. } | egui::Event::Text(_)
                    )
                });
            }
            hit
        });
        if alt_t {
            app.toggle_terminal();
            ctx.memory_mut(|m| m.surrender_focus(crate::terminal::surface_id()));
        }
        return;
    }

    // Typed or pasted text is never lost when no widget holds the keyboard.
    if app.focus == Focus::Composer
        && prompt_can_take_focus(app, ctx)
        && ctx.input(|i| {
            !i.modifiers.alt
                && i.events
                    .iter()
                    .any(|e| matches!(e, egui::Event::Text(_) | egui::Event::Paste(_)))
        })
    {
        focus_prompt(app, ctx);
    }

    let wants_text = ctx.wants_keyboard_input();
    let sidebar_search_focused = ctx
        .data(|d| d.get_temp::<egui::Id>(egui::Id::new("tillr_sidebar_search_id")))
        .is_some_and(|id| ctx.memory(|m| m.has_focus(id)));
    let composer_focused = app.focus == Focus::Composer
        && ctx
            .data(|d| d.get_temp::<egui::Id>(egui::Id::new("tillr_composer_id")))
            .is_some_and(|id| ctx.memory(|m| m.has_focus(id)));
    if app.modal.is_some() {
        app.alt_pending_key = None;
    }

    // Always-active Ctrl/Alt global shortcuts (except when modal handles them)
    let mut toggle_sidebar = false;
    let mut toggle_right_sidebar = false;
    let mut toggle_terminal = false;
    let mut open_new = false;
    let mut open_new_here = false;
    let mut open_palette = false;
    let mut open_model = false;
    let mut open_options = false;
    let mut refresh = false;
    let mut try_paste_img = false;
    let mut pasted_img_from_text: Option<(crate::protocol::ImageAttachment, usize)> = None;
    let mut escape = false;
    let mut ctrl_x = false;

    // Intercept Ctrl+V image paste reliably:
    // egui-winit swallows `Key::V` press on Ctrl+V (`is_paste_command` returns early),
    // emitting `Event::Paste(text)` for text or NOTHING on press when clipboard holds an image,
    // and then emitting `Event::Key { key: Key::V, pressed: false }` on release.
    // The composer takes no images while a modal or the Schedules page covers it.
    let composer_open = app.modal.is_none() && !app.schedules.page_open;
    ctx.input_mut(|i| {
        let mut remove_paste_indices = Vec::new();
        for (idx, ev) in i.events.iter().enumerate() {
            match ev {
                egui::Event::Paste(text) if composer_open => {
                    if let Some(img) = crate::clipboard::try_load_image_from_text(text) {
                        pasted_img_from_text = Some(img);
                        app.pasted_image_on_press = true;
                        remove_paste_indices.push(idx);
                    }
                }
                egui::Event::Key {
                    key: Key::V,
                    pressed: true,
                    ..
                } => {
                    app.saw_v_press = true;
                }
                egui::Event::Key {
                    key: Key::V,
                    pressed: false,
                    ..
                } => {
                    if !app.saw_v_press && !app.pasted_image_on_press && composer_open {
                        try_paste_img = true;
                    }
                    app.saw_v_press = false;
                    app.pasted_image_on_press = false;
                }
                _ => {}
            }
        }
        for idx in remove_paste_indices.into_iter().rev() {
            i.events.remove(idx);
        }

        let alt_e = i
            .events
            .iter()
            .any(|ev| is_alt_plain_key_pressed(ev, i.modifiers, Key::E));
        let ctrl_b = i.modifiers.command && i.key_pressed(Key::B);
        if (ctrl_b || alt_e) && app.modal.is_none() {
            toggle_sidebar = true;
            if alt_e {
                i.events.retain(|ev| {
                    !matches!(
                        ev,
                        egui::Event::Key { key: Key::E, .. } | egui::Event::Text(_)
                    )
                });
            }
            if ctrl_b {
                i.consume_key(egui::Modifiers::COMMAND, Key::B);
            }
        }
        let alt_s = i
            .events
            .iter()
            .any(|ev| is_alt_plain_key_pressed(ev, i.modifiers, Key::S));
        if alt_s && app.modal.is_none() {
            toggle_right_sidebar = true;
            i.events.retain(|ev| {
                !matches!(
                    ev,
                    egui::Event::Key { key: Key::S, .. } | egui::Event::Text(_)
                )
            });
        }
        let alt_t = i
            .events
            .iter()
            .any(|ev| is_alt_plain_key_pressed(ev, i.modifiers, Key::T));
        if alt_t && app.modal.is_none() {
            toggle_terminal = true;
            i.events.retain(|ev| {
                !matches!(
                    ev,
                    egui::Event::Key { key: Key::T, .. } | egui::Event::Text(_)
                )
            });
        }
        if i.modifiers.command && i.key_pressed(Key::N) {
            if i.modifiers.shift {
                open_new_here = true;
            } else {
                open_new = true;
            }
        }
        if i.modifiers.command && (i.key_pressed(Key::K) || i.key_pressed(Key::P)) {
            open_palette = true;
        }
        if i.modifiers.command && i.key_pressed(Key::M) {
            open_model = true;
        }
        if i.modifiers.command && i.key_pressed(Key::O) {
            open_options = true;
        }
        if i.modifiers.command && i.key_pressed(Key::R) {
            refresh = true;
        }
        if i.modifiers.command && i.key_pressed(Key::V) {
            try_paste_img = true;
        }
        if i.modifiers.command && i.key_pressed(Key::X) && wants_text {
            ctrl_x = true;
        }
        if i.key_pressed(Key::Escape) {
            escape = true;
        }
    });

    if let Some((att, len)) = pasted_img_from_text {
        app.attach_image(att, len);
    }

    if toggle_sidebar && app.modal.is_none() {
        app.alt_pending_key = None;
        app.toggle_sidebar();
        if app.show_sidebar {
            ctx.memory_mut(|m| {
                if let Some(id) = m.focused() {
                    m.surrender_focus(id);
                }
            });
            app.unfocus_composer = true;
        }
        return;
    }

    if toggle_terminal && app.modal.is_none() {
        app.alt_pending_key = None;
        app.toggle_terminal();
        if !app.show_terminal {
            ctx.memory_mut(|m| {
                if let Some(id) = m.focused() {
                    m.surrender_focus(id);
                }
            });
        }
        return;
    }
    if toggle_right_sidebar && app.modal.is_none() {
        app.alt_pending_key = None;
        app.toggle_right_sidebar();
        return;
    }
    if open_new_here {
        app.alt_pending_key = None;
        app.new_chat_here();
        return;
    }
    if open_new {
        app.alt_pending_key = None;
        app.go_home();
        return;
    }
    if open_palette {
        app.alt_pending_key = None;
        app.open_command_palette();
        return;
    }
    if open_model && !app.schedules.page_open {
        app.alt_pending_key = None;
        app.open_model_picker();
        return;
    }
    if open_options && app.modal.is_none() && !app.schedules.page_open {
        app.alt_pending_key = None;
        app.open_options_modal(app.active_session.is_none());
        return;
    }
    if refresh && app.modal.is_none() {
        app.alt_pending_key = None;
        app.status_text = "Refreshing...".to_string();
        if app.schedules.page_open {
            app.fetch_schedules();
        }
        app.fetch_conversations();
        app.fetch_quota(true);
        app.fetch_system();
        return;
    }
    // The page handles its own keys: nothing else may reach the hidden chat.
    if app.schedules.page_open && app.modal.is_none() {
        app.alt_pending_key = None;
        return;
    }
    if try_paste_img && app.modal.is_none() {
        app.paste_image_from_clipboard();
    }
    if ctrl_x
        && app.modal.is_none()
        && app.focus == Focus::Composer
        && let Some((removed, _)) = app.pending_images.pop()
    {
        app.status_text = format!("Removed {}", removed.name);
    }

    // Escape handling when no modal is open: close what is open, never leave the prompt.
    let slash_popup_open =
        ctx.data(|d| d.get_temp::<bool>(slash_id().with("open")).unwrap_or(false));
    if escape && app.modal.is_none() && !slash_popup_open && !popup_open(app, ctx) {
        app.alt_pending_key = None;
        if wants_text && !composer_focused {
            // Leave the other text field; the prompt takes over at the end of the frame.
            ctx.memory_mut(|m| {
                if let Some(id) = m.focused() {
                    m.surrender_focus(id);
                }
            });
            return;
        }
        if !app.sidebar_search.is_empty() {
            app.sidebar_search.clear();
            app.selected_conv_idx = 0;
            return;
        }
        if app.focus == Focus::Sidebar {
            focus_prompt(app, ctx);
            return;
        }
        if app.show_right_sidebar {
            app.close_right_sidebar();
            return;
        }
        // Only when the prompt kept the focus through this Esc, so that the Esc which leaves
        // another field does not also change mode.
        if composer_focused && let Some(id) = stored_id(ctx, "tillr_composer_id") {
            let cursor = composer_cursor(ctx, id, &app.composer);
            if !app.connection.settings.vim_mode {
                set_composer_cursor(ctx, id, cursor);
            } else if !app.composer_vim.is_normal() {
                let cursor = app.composer_vim.enter_normal(&app.composer, cursor);
                set_composer_cursor(ctx, id, cursor);
            } else {
                app.composer_vim.clear_pending();
                set_composer_cursor(ctx, id, cursor);
            }
        }
    }

    // Alt+ shortcuts (same in insert and normal mode, and from the sidebar) when no modal or
    // other text field has focus.
    if app.modal.is_none()
        && !app.home_folder_popup_was_open
        && !sidebar_search_focused
        && (!wants_text || composer_focused)
    {
        if handle_alt_shortcuts(app, ctx, composer_focused) {
            return;
        }
    } else {
        app.alt_pending_key = None;
    }

    // Allow scrolling the chat with PageUp/PageDown (and ArrowUp/ArrowDown when composer is empty)
    // even while the composer has keyboard focus.
    if app.modal.is_none()
        && !app.home_folder_popup_was_open
        && app.focus == Focus::Composer
        && (composer_focused || !wants_text)
        && !popup_open(app, ctx)
        && app.active_session.is_some()
    {
        let mut scroll_delta = 0.0_f32;
        let composer_empty = app.composer.is_empty();
        ctx.input_mut(|i| {
            let no_ctrl_alt = !i.modifiers.ctrl && !i.modifiers.alt && !i.modifiers.command;
            if !no_ctrl_alt {
                return;
            }
            let mut consume_page_up = false;
            let mut consume_page_down = false;
            let mut consume_arrow_up = false;
            let mut consume_arrow_down = false;
            for ev in &i.events {
                if let egui::Event::Key {
                    key,
                    pressed: true,
                    modifiers,
                    ..
                } = ev
                {
                    if modifiers.ctrl || modifiers.alt || modifiers.command {
                        continue;
                    }
                    match key {
                        Key::PageUp => {
                            scroll_delta -= 520.0;
                            consume_page_up = true;
                        }
                        Key::PageDown => {
                            scroll_delta += 520.0;
                            consume_page_down = true;
                        }
                        Key::ArrowUp if composer_empty && !modifiers.shift => {
                            scroll_delta -= 64.0;
                            consume_arrow_up = true;
                        }
                        Key::ArrowDown if composer_empty && !modifiers.shift => {
                            scroll_delta += 64.0;
                            consume_arrow_down = true;
                        }
                        _ => {}
                    }
                }
            }
            if consume_page_up || consume_page_down || consume_arrow_up || consume_arrow_down {
                i.events.retain(|ev| {
                    !matches!(
                        ev,
                        egui::Event::Key { key: Key::PageUp, .. } if consume_page_up
                    ) && !matches!(
                        ev,
                        egui::Event::Key { key: Key::PageDown, .. } if consume_page_down
                    ) && !matches!(
                        ev,
                        egui::Event::Key { key: Key::ArrowUp, .. } if consume_arrow_up
                    ) && !matches!(
                        ev,
                        egui::Event::Key { key: Key::ArrowDown, .. } if consume_arrow_down
                    )
                });
            }
        });
        if scroll_delta.abs() > 0.1 {
            app.chat_scroll_delta += scroll_delta;
            ctx.request_repaint();
        }
    }

    // Keyboard navigation of the sidebar list.
    if app.focus != Focus::Sidebar || app.modal.is_some() || popup_open(app, ctx) || wants_text {
        return;
    }
    let events: Vec<egui::Event> = ctx.input(|i| i.events.clone());
    let mut handled = Vec::new();
    for (idx, ev) in events.iter().enumerate() {
        match ev {
            // Typed or pasted text goes back to the prompt, which receives it this frame.
            egui::Event::Text(t) | egui::Event::Paste(t) if !t.is_empty() => {
                app.composer_vim.enter_insert();
                focus_prompt(app, ctx);
                break;
            }
            egui::Event::Key {
                key,
                pressed: true,
                modifiers,
                ..
            } if handle_sidebar_key(app, *key, *modifiers) => {
                handled.push(idx);
                if app.focus != Focus::Sidebar {
                    break;
                }
            }
            _ => {}
        }
    }
    if !handled.is_empty() {
        ctx.input_mut(|i| {
            let mut idx = 0;
            i.events.retain(|_| {
                let keep = !handled.contains(&idx);
                idx += 1;
                keep
            });
        });
    }
}

fn is_alt_plain_key_pressed(ev: &egui::Event, frame_mods: egui::Modifiers, target: Key) -> bool {
    matches!(
        ev,
        egui::Event::Key {
            key,
            pressed: true,
            modifiers,
            ..
        } if *key == target
            && (modifiers.alt || frame_mods.alt)
            && !modifiers.shift
            && !frame_mods.shift
            && !modifiers.ctrl
            && !frame_mods.ctrl
            && !modifiers.command
            && !frame_mods.command
    )
}

/// Handles the `Alt+` shortcuts while keeping the prompt focus intact for in-place actions. Returns `true` when an event was consumed and the
/// caller should stop processing keyboard input for this frame.
fn handle_alt_shortcuts(app: &mut TillrApp, ctx: &egui::Context, composer_focused: bool) -> bool {
    // On macOS Option+arrow and Option+letter belong to text editing, whatever has the focus.
    #[cfg(target_os = "macos")]
    let _ = composer_focused;

    #[derive(Clone, Copy)]
    enum AltAction {
        ChordGComplete,
        ChordGStart,
        ScrollDelta(f32),
        ScrollTop,
        ScrollBottom,
        FocusLeft,
        FocusRight,
        ToggleSidebar,
        Search,
        Help,
        ModelPicker,
        GoHome,
        NewChatHere,
        Palette,
        Refresh,
        ToggleDetails,
        YankReply,
        YankCode,
        ToggleChrome,
        CancelTurn,
        QuotaDetail,
        QuickReply(usize),
        /// Number of Alt+i presses seen in this frame.
        CycleEffort(usize),
        #[cfg(not(target_os = "macos"))]
        SwallowUnmappedLetter,
    }

    let mut matched: Option<(AltAction, Option<Key>, bool)> = None;
    let mut clear_pending = false;
    let pending_g = app.alt_pending_key == Some('g');

    ctx.input_mut(|i| {
        let frame_alt_only = i.modifiers.alt && !i.modifiers.ctrl && !i.modifiers.command;

        // 1. Resolve pending `Alt+g` chord first.
        if pending_g {
            for ev in &i.events {
                match ev {
                    egui::Event::Key {
                        key,
                        pressed: true,
                        modifiers,
                        ..
                    } => {
                        let shift = modifiers.shift || i.modifiers.shift;
                        let ctrl = modifiers.ctrl || i.modifiers.ctrl;
                        let command = modifiers.command || i.modifiers.command;
                        let alt = modifiers.alt || i.modifiers.alt;
                        clear_pending = true;
                        if *key == Key::G && !shift && !ctrl && !command {
                            matched = Some((AltAction::ChordGComplete, Some(Key::G), alt));
                            return;
                        }
                        break;
                    }
                    egui::Event::Text(t) if !t.is_empty() => {
                        clear_pending = true;
                        if t == "g" && !i.modifiers.ctrl && !i.modifiers.command {
                            matched =
                                Some((AltAction::ChordGComplete, Some(Key::G), i.modifiers.alt));
                            return;
                        }
                        break;
                    }
                    _ => {}
                }
            }
        }

        // 2. Check accompanying Event::Text for '/' and '?' FIRST when Alt-only is active.
        //    On Italian/German/Spanish layouts `/` is Shift+7 (Key::Slash + shift=true +
        //    Text("/")), so checking Text before Key ensures Alt+/ opens Search, not Help.
        let has_alt_only_key = i.events.iter().any(|ev| {
            matches!(
                ev,
                egui::Event::Key {
                    pressed: true,
                    modifiers,
                    ..
                } if (modifiers.alt || i.modifiers.alt)
                    && !modifiers.ctrl
                    && !i.modifiers.ctrl
                    && !modifiers.command
                    && !i.modifiers.command
            )
        });
        if frame_alt_only || has_alt_only_key {
            for ev in &i.events {
                if let egui::Event::Text(t) = ev {
                    if t == "?" {
                        matched = Some((AltAction::Help, Some(Key::Questionmark), true));
                        return;
                    }
                    if t == "/" {
                        matched = Some((AltAction::Search, Some(Key::Slash), true));
                        return;
                    }
                }
            }
        }

        // 3. Match single-step `Alt+` shortcuts (never with Ctrl/Cmd).
        for ev in &i.events {
            if let egui::Event::Key {
                key,
                pressed: true,
                modifiers,
                ..
            } = ev
            {
                let ctrl = modifiers.ctrl || i.modifiers.ctrl;
                let command = modifiers.command || i.modifiers.command;
                let alt = modifiers.alt || i.modifiers.alt;
                if !alt || ctrl || command {
                    continue;
                }
                let shift = modifiers.shift || i.modifiers.shift;
                let action = match (key, shift) {
                    (Key::J | Key::ArrowDown, false) => Some(AltAction::ScrollDelta(64.0)),
                    (Key::K | Key::ArrowUp, false) => Some(AltAction::ScrollDelta(-64.0)),
                    (Key::D, false) => Some(AltAction::ScrollDelta(280.0)),
                    (Key::U, false) => Some(AltAction::ScrollDelta(-280.0)),
                    (Key::U, true) => Some(AltAction::QuotaDetail),
                    (Key::PageDown, false) | (Key::F, false) => Some(AltAction::ScrollDelta(520.0)),
                    (Key::PageUp, false) => Some(AltAction::ScrollDelta(-520.0)),
                    (Key::Home, false) => Some(AltAction::ScrollTop),
                    (Key::End, false) | (Key::G, true) => Some(AltAction::ScrollBottom),
                    (Key::G, false) => Some(AltAction::ChordGStart),
                    (Key::H, false) => Some(AltAction::FocusLeft),
                    #[cfg(not(target_os = "macos"))]
                    (Key::ArrowLeft, false) if !composer_focused => Some(AltAction::FocusLeft),
                    (Key::L, false) => Some(AltAction::FocusRight),
                    #[cfg(not(target_os = "macos"))]
                    (Key::ArrowRight, false) if !composer_focused => Some(AltAction::FocusRight),
                    (Key::B, false) => Some(AltAction::ToggleSidebar),
                    (Key::Slash, _) => Some(AltAction::Search),
                    (Key::Questionmark, _) => Some(AltAction::Help),
                    (Key::I, false) => {
                        let presses = i
                            .events
                            .iter()
                            .filter(|ev| {
                                matches!(
                                    ev,
                                    egui::Event::Key {
                                        key: Key::I,
                                        pressed: true,
                                        modifiers: m,
                                        ..
                                    } if m.alt && !m.ctrl && !m.command && !m.shift
                                )
                            })
                            .count();
                        // At least this one, should only the frame carry the Alt modifier.
                        Some(AltAction::CycleEffort(presses.max(1)))
                    }
                    (Key::M, false) => Some(AltAction::ModelPicker),
                    (Key::N, false) => Some(AltAction::GoHome),
                    (Key::N, true) => Some(AltAction::NewChatHere),
                    (Key::P, false) => Some(AltAction::Palette),
                    (Key::R, false) => Some(AltAction::Refresh),
                    (Key::T, true) => Some(AltAction::ToggleDetails),
                    (Key::Y, false) => Some(AltAction::YankReply),
                    (Key::Y, true) => Some(AltAction::YankCode),
                    (Key::C, false) => Some(AltAction::ToggleChrome),
                    (Key::X, false) => Some(AltAction::CancelTurn),
                    (Key::Num1, false) => Some(AltAction::QuickReply(0)),
                    (Key::Num2, false) => Some(AltAction::QuickReply(1)),
                    (Key::Num3, false) => Some(AltAction::QuickReply(2)),
                    (Key::Num4, false) => Some(AltAction::QuickReply(3)),
                    (Key::Num5, false) => Some(AltAction::QuickReply(4)),
                    (Key::Num6, false) => Some(AltAction::QuickReply(5)),
                    (Key::Num7, false) => Some(AltAction::QuickReply(6)),
                    (Key::Num8, false) => Some(AltAction::QuickReply(7)),
                    (Key::Num9, false) => Some(AltAction::QuickReply(8)),
                    _ => {
                        #[cfg(not(target_os = "macos"))]
                        {
                            let is_letter = key.name().len() == 1
                                && key.name().as_bytes()[0].is_ascii_alphabetic();
                            if composer_focused && is_letter {
                                Some(AltAction::SwallowUnmappedLetter)
                            } else {
                                None
                            }
                        }
                        #[cfg(target_os = "macos")]
                        {
                            None
                        }
                    }
                };
                if let Some(act) = action {
                    matched = Some((act, Some(*key), true));
                    return;
                }
            }
        }
    });

    if clear_pending {
        app.alt_pending_key = None;
    }

    let Some((action, strip_key, strip_all_text)) = matched else {
        return false;
    };

    ctx.input_mut(|i| {
        i.events.retain(|ev| match ev {
            egui::Event::Key { key, .. } => {
                if matches!(action, AltAction::Search | AltAction::Help)
                    && matches!(key, Key::Slash | Key::Questionmark)
                {
                    return false;
                }
                strip_key != Some(*key)
            }
            egui::Event::Text(t) => {
                if strip_all_text {
                    false
                } else if matches!(action, AltAction::ChordGComplete) {
                    t != "g"
                } else {
                    true
                }
            }
            _ => true,
        });
    });

    app.alt_pending_key = None;
    match action {
        AltAction::ChordGStart => {
            app.alt_pending_key = Some('g');
        }
        AltAction::ChordGComplete => {
            app.scroll_to_top = true;
            ctx.request_repaint();
        }
        AltAction::ScrollDelta(delta) => {
            app.chat_scroll_delta += delta;
            ctx.request_repaint();
        }
        AltAction::ScrollTop => {
            app.scroll_to_top = true;
            ctx.request_repaint();
        }
        AltAction::ScrollBottom => {
            app.scroll_to_bottom = true;
            ctx.request_repaint();
        }
        AltAction::FocusLeft => {
            if app.show_sidebar && app.focus != Focus::Sidebar {
                app.focus = Focus::Sidebar;
                app.unfocus_composer = true;
                ctx.memory_mut(|m| {
                    if let Some(id) = m.focused() {
                        m.surrender_focus(id);
                    }
                });
            }
        }
        AltAction::FocusRight => {
            if app.focus == Focus::Sidebar {
                focus_prompt(app, ctx);
            }
        }
        AltAction::ToggleSidebar => {
            app.toggle_sidebar();
            if app.show_sidebar {
                ctx.memory_mut(|m| {
                    if let Some(id) = m.focused() {
                        m.surrender_focus(id);
                    }
                });
                app.unfocus_composer = true;
            }
        }
        AltAction::Search => {
            if app.focus == Focus::Sidebar {
                app.show_sidebar = true;
                app.focus_sidebar_search = true;
            } else if app.active_session.is_none() {
                app.open_home_folder_popup = true;
            } else {
                app.show_sidebar = true;
                app.focus = Focus::Sidebar;
                app.focus_sidebar_search = true;
            }
            ctx.memory_mut(|m| {
                if let Some(id) = m.focused() {
                    m.surrender_focus(id);
                }
            });
            app.unfocus_composer = true;
        }
        AltAction::Help => {
            app.modal = Some(Modal::Help);
        }
        AltAction::CycleEffort(presses) => {
            for _ in 0..presses {
                app.cycle_effort();
            }
        }
        AltAction::ModelPicker => {
            app.open_model_picker();
        }
        AltAction::GoHome => {
            app.go_home();
        }
        AltAction::NewChatHere => {
            app.new_chat_here();
        }
        AltAction::Palette => {
            app.open_command_palette();
        }
        AltAction::Refresh => {
            app.status_text = "Refreshing...".to_string();
            app.fetch_conversations();
            app.fetch_quota(true);
            app.fetch_system();
        }
        AltAction::ToggleDetails => {
            app.show_all_details = !app.show_all_details;
            app.status_text = if app.show_all_details {
                "Expanded all details (press Alt+Shift+T to collapse)".to_string()
            } else {
                "Collapsed details".to_string()
            };
        }
        AltAction::YankReply => {
            app.yank_last_assistant_message();
        }
        AltAction::YankCode => {
            app.yank_last_code_block();
        }
        AltAction::ToggleChrome => {
            app.toggle_claude_chrome();
        }
        AltAction::CancelTurn => {
            app.cancel_active_turn();
        }
        AltAction::QuotaDetail => {
            app.fetch_quota(false);
            app.modal = Some(Modal::QuotaDetail);
        }
        AltAction::QuickReply(idx) => {
            if app.questions.current().is_none()
                && let Some(opt) = app.latest_question_options().and_then(|o| o.get(idx))
            {
                let val = opt.value.clone();
                app.send_text_and_images(val, None);
            }
        }
        #[cfg(not(target_os = "macos"))]
        AltAction::SwallowUnmappedLetter => {}
    }
    true
}

/// List navigation while the sidebar has the keyboard. Returns `true` when the key was used.
fn handle_sidebar_key(app: &mut TillrApp, key: Key, mods: egui::Modifiers) -> bool {
    if mods.ctrl || mods.alt || mods.command || mods.shift {
        return false;
    }
    let last = app.filtered_conversations().len().saturating_sub(1);
    let idx = app.selected_conv_idx;
    let next = match key {
        Key::ArrowDown => (idx + 1).min(last),
        Key::ArrowUp => idx.saturating_sub(1),
        Key::PageDown => (idx + 10).min(last),
        Key::PageUp => idx.saturating_sub(10),
        Key::Home => 0,
        Key::End => last,
        Key::Enter => {
            app.open_selected_conversation();
            return true;
        }
        _ => return false,
    };
    app.selected_conv_idx = next;
    app.scroll_selected_conv = true;
    true
}

fn handle_dropped_files(app: &mut TillrApp, ctx: &egui::Context) {
    if app.schedules.page_open {
        return;
    }
    let dropped: Vec<std::path::PathBuf> = ctx.input(|i| {
        i.raw
            .dropped_files
            .iter()
            .filter_map(|f| f.path.clone())
            .collect()
    });
    for path in dropped {
        app.try_attach_file_path(&path);
    }
}

fn draw_sidebar(app: &mut TillrApp, ui: &mut Ui) {
    // Top header: tillr wordmark + Refresh, Settings and Hide Sidebar buttons
    ui.horizontal(|ui| {
        let brand_resp = icons::draw_wordmark(ui, 20.0).on_hover_text("Home");
        brand_resp
            .widget_info(|| egui::WidgetInfo::labeled(egui::WidgetType::Button, true, "tillr"));
        if brand_resp.hovered() {
            ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
        }
        if brand_resp.clicked() {
            app.go_home();
        }

        ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
            ui.spacing_mut().item_spacing.x = 6.0;

            if icons::icon_button(
                ui,
                26.0,
                theme::BG_ELEVATED,
                "Close sidebar (Ctrl+B / Alt+B)",
                icons::paint_close,
                theme::TEXT_MUTED,
                theme::TEXT_PRIMARY,
            )
            .clicked()
            {
                app.toggle_sidebar();
            }

            let settings_open = app.show_right_sidebar && !app.schedules.page_open;
            let settings = icons::icon_button(
                ui,
                26.0,
                if settings_open {
                    theme::ACCENT_SOFT
                } else {
                    theme::BG_ELEVATED
                },
                "Settings",
                icons::paint_settings,
                if settings_open {
                    theme::ACCENT
                } else {
                    theme::TEXT_MUTED
                },
                theme::TEXT_PRIMARY,
            );
            settings.widget_info(|| {
                egui::WidgetInfo::labeled(egui::WidgetType::Button, true, "Settings")
            });
            if settings.clicked() {
                app.toggle_right_sidebar();
            }

            if icons::icon_button(
                ui,
                26.0,
                theme::BG_ELEVATED,
                "Refresh (Ctrl+R)",
                icons::paint_refresh,
                theme::TEXT_MUTED,
                theme::TEXT_PRIMARY,
            )
            .clicked()
            {
                app.fetch_conversations();
                app.fetch_quota(true);
            }
        });
    });

    ui.add_space(10.0);

    // Tillr APK-style rounded-2xl Search Input
    let search_id = ui.make_persistent_id("sidebar_search_input");
    ui.ctx()
        .data_mut(|d| d.insert_temp(egui::Id::new("tillr_sidebar_search_id"), search_id));
    let search_focused = ui.memory(|m| m.has_focus(search_id));
    // Search bar with a round "New chat" button (n / Ctrl+N) of the same height on its right.
    let row_h = (ui.text_style_height(&egui::TextStyle::Body) + 4.0).max(22.0);
    // Inner row + vertical margins (6 + 6) + stroke (1 + 1).
    let bar_h = row_h + 14.0;
    let gap = 8.0;
    let search_w = (ui.available_width() - bar_h - gap).max(60.0);
    ui.horizontal(|ui| {
        ui.spacing_mut().item_spacing.x = gap;
        let search_rect = ui
            .allocate_ui_with_layout(vec2(search_w, bar_h), Layout::top_down(Align::Min), |ui| {
                theme::field_box(
                    ui,
                    search_id,
                    search_focused,
                    Margin::symmetric(10, 6),
                    |ui| {
                        ui.allocate_ui_with_layout(
                            vec2(ui.available_width(), row_h),
                            Layout::left_to_right(Align::Center),
                            |ui| {
                                ui.spacing_mut().item_spacing.x = 7.0;
                                icons::draw_icon(ui, 13.0, theme::TEXT_DIM, icons::paint_search);
                                let has_clear = !app.sidebar_search.is_empty();
                                // Reserve exactly the clear button + its spacing, otherwise the
                                // row overflows and the resizable SidePanel grows every frame.
                                let clear_w = if has_clear {
                                    18.0 + ui.spacing().item_spacing.x
                                } else {
                                    0.0
                                };
                                let w = (ui.available_width() - clear_w).max(40.0);
                                let resp = ui.add_sized(
                                    vec2(w, row_h),
                                    TextEdit::singleline(&mut app.sidebar_search)
                                        .id(search_id)
                                        .frame(false)
                                        .vertical_align(Align::Center)
                                        .hint_text(
                                            RichText::new("Search chats or projects...")
                                                .color(theme::TEXT_DIM),
                                        ),
                                );
                                if app.focus_sidebar_search {
                                    resp.request_focus();
                                    app.focus_sidebar_search = false;
                                }
                                if resp.changed() {
                                    app.selected_conv_idx = 0;
                                }
                                if resp.has_focus() && ui.input(|i| i.key_pressed(Key::Enter)) {
                                    resp.surrender_focus();
                                    app.focus = Focus::Sidebar;
                                }
                                if has_clear
                                    && icons::icon_button(
                                        ui,
                                        18.0,
                                        theme::BG_ELEVATED,
                                        "Clear",
                                        icons::paint_close,
                                        theme::TEXT_DIM,
                                        theme::TEXT_PRIMARY,
                                    )
                                    .clicked()
                                {
                                    app.sidebar_search.clear();
                                    app.selected_conv_idx = 0;
                                }
                            },
                        );
                    },
                )
                .response
                .rect
            })
            .inner;
        // Match the rendered search bar height exactly (the estimate above can overshoot).
        let btn_h = search_rect.height().min(bar_h);
        let (rect, new_btn) = ui.allocate_exact_size(Vec2::splat(btn_h), Sense::click());
        if ui.is_rect_visible(rect) {
            let fill = if new_btn.hovered() {
                theme::ACCENT_HOVER
            } else {
                theme::ACCENT
            };
            ui.painter().circle_filled(rect.center(), btn_h * 0.5, fill);
            icons::paint_plus(ui.painter(), rect.shrink(btn_h * 0.3), theme::BG_BASE);
        }
        if new_btn.hovered() {
            ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
        }
        if new_btn.on_hover_text("New chat (Ctrl+N)").clicked() {
            app.go_home();
        }
    });

    ui.add_space(8.0);

    crate::schedules_ui::draw_sidebar_section(app, ui);

    // Conversations list
    let active_cid = app
        .active_session
        .as_ref()
        .and_then(|s| s.conversation_id.clone());
    let filtered: Vec<_> = app.filtered_conversations().into_iter().cloned().collect();
    let hidden_count = app.hidden_conversations_count();
    let normal_len = app.visible_normal_count();
    let automated_total = app.automated_count();
    let automated_hidden = app.automated_hidden_count();
    let automated_label = format!(
        "{} Automated ({automated_total})",
        if app.automated_open() {
            "\u{25be}"
        } else {
            "\u{25b8}"
        }
    );
    let sidebar_focused = app.focus == Focus::Sidebar;
    let mut clicked_conv = None;
    let mut expand_history = false;
    let mut toggle_automated = false;
    let mut expand_automated = false;
    // Set once the "Show older" button and the Automated header are drawn between the two lists.
    let mut group_done = false;

    ScrollArea::vertical()
        .id_salt("sidebar_convs")
        .auto_shrink([false, false])
        .show(ui, |ui| {
            if filtered.is_empty() && automated_total == 0 {
                ui.add_space(24.0);
                ui.vertical_centered(|ui| {
                    ui.label(
                        RichText::new("No conversations")
                            .size(12.5)
                            .color(theme::TEXT_DIM),
                    );
                });
            }
            ui.spacing_mut().item_spacing.y = 0.0;
            for (idx, conv) in filtered.iter().enumerate() {
                if idx == normal_len && !group_done {
                    group_done = true;
                    if hidden_count > 0
                        && sidebar_more_button(
                            ui,
                            "sidebar_show_older_btn",
                            format!("Show older ({hidden_count} more)"),
                        )
                    {
                        expand_history = true;
                    }
                    if automated_total > 0 {
                        toggle_automated = sidebar_group_header(ui, &automated_label);
                    }
                }
                let is_active = active_cid.as_deref() == Some(conv.id.as_str());
                let is_selected = sidebar_focused && idx == app.selected_conv_idx;

                let unread = !conv.running && app.has_unread_conversation(&conv.id);
                let (rect, resp) =
                    ui.allocate_exact_size(vec2(ui.available_width(), 32.0), Sense::click());
                let hovered = resp.hovered();
                let row_bg = if is_active {
                    theme::ACCENT_SOFT
                } else if is_selected || hovered {
                    theme::BG_ELEVATED
                } else {
                    theme::BG_SIDEBAR
                };
                if ui.is_rect_visible(rect) {
                    let p = ui.painter();
                    if is_active || is_selected || hovered {
                        p.rect_filled(rect, CornerRadius::same(theme::RADIUS_FIELD), row_bg);
                    }
                    if is_selected && !is_active {
                        p.rect_stroke(
                            rect,
                            CornerRadius::same(theme::RADIUS_FIELD),
                            Stroke::new(1.0_f32, theme::BORDER_STRONG),
                            egui::StrokeKind::Inside,
                        );
                    }
                    let icon_rect = egui::Rect::from_center_size(
                        pos2(rect.left() + 18.0, rect.center().y),
                        Vec2::splat(15.0),
                    );
                    icons::paint_agent_logo(conv.agent, p, icon_rect, agent_accent(conv.agent));
                    let running = conv.running || conv.running_subagents > 0;
                    let waiting = conv.background_tasks > 0;
                    let has_dot = running || waiting || unread;
                    let text_left = rect.left() + 34.0;
                    let sub_count = conv.running_subagents;
                    let sub_galley = (sub_count > 0).then(|| {
                        p.layout_no_wrap(
                            sub_count.to_string(),
                            egui::FontId::proportional(10.5),
                            theme::TEXT_MUTED,
                        )
                    });
                    let sub_w = sub_galley.as_ref().map_or(0.0, |g| g.size().x + 6.0);
                    let text_right = rect.right() - if has_dot { 22.0 } else { 8.0 } - sub_w;
                    let text_rect = egui::Rect::from_min_max(
                        pos2(text_left, rect.top()),
                        pos2(text_right.max(text_left), rect.bottom()),
                    );
                    let title_col = if is_active || is_selected {
                        theme::TEXT_PRIMARY
                    } else {
                        theme::TEXT_BODY
                    };
                    let galley = p.layout_no_wrap(
                        conv.title.replace('\n', " "),
                        egui::FontId::proportional(13.0),
                        title_col,
                    );
                    let overflow = galley.size().x > text_rect.width();
                    let text_pos = pos2(text_left, rect.center().y - galley.size().y * 0.5);
                    p.with_clip_rect(text_rect.intersect(ui.clip_rect()))
                        .galley(text_pos, galley, title_col);
                    if overflow {
                        // Fade the title out into the row background.
                        let fade = egui::Rect::from_min_max(
                            pos2((text_rect.right() - 28.0).max(text_left), rect.top() + 2.0),
                            pos2(text_rect.right(), rect.bottom() - 2.0),
                        );
                        let mut mesh = egui::Mesh::default();
                        let clear = Color32::TRANSPARENT;
                        let i = mesh.vertices.len() as u32;
                        for (pt, col) in [
                            (fade.left_top(), clear),
                            (fade.right_top(), row_bg),
                            (fade.right_bottom(), row_bg),
                            (fade.left_bottom(), clear),
                        ] {
                            mesh.vertices.push(egui::epaint::Vertex {
                                pos: pt,
                                uv: egui::epaint::WHITE_UV,
                                color: col,
                            });
                        }
                        mesh.indices.extend([i, i + 1, i + 2, i, i + 2, i + 3]);
                        p.add(egui::Shape::mesh(mesh));
                    }
                    if let Some(g) = sub_galley {
                        let pos = pos2(
                            rect.right() - 20.0 - g.size().x,
                            rect.center().y - g.size().y * 0.5,
                        );
                        p.galley(pos, g, theme::TEXT_MUTED);
                    }
                    if has_dot {
                        p.circle_filled(
                            pos2(rect.right() - 12.0, rect.center().y),
                            4.0,
                            if running {
                                theme::EMERALD
                            } else if waiting {
                                theme::AMBER
                            } else {
                                theme::ACCENT
                            },
                        );
                    }
                }
                let mut tip = format!(
                    "{}\n{} · {}",
                    conv.title,
                    conv.agent.label(),
                    shorten_home(conv.label_path())
                );
                if let Some(t) = relative_time(&conv.updated_at) {
                    tip.push_str(&format!(" · {t}"));
                }
                if conv.is_worktree() {
                    tip.push_str(&format!("\nWorktree: {}", shorten_home(&conv.cwd)));
                }
                if conv.running_subagents > 0 {
                    tip.push_str(&format!(
                        "\n{}",
                        subagents_label(conv.running_subagents as usize)
                    ));
                }
                if conv.background_tasks > 0 {
                    tip.push_str(&format!(
                        "\n{}",
                        background_tasks_label(conv.background_tasks as usize)
                    ));
                }
                let resp = resp.on_hover_text(tip);
                if resp.hovered() {
                    ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
                }
                if is_selected && app.scroll_selected_conv {
                    resp.scroll_to_me(Some(Align::Center));
                    app.scroll_selected_conv = false;
                }
                if resp.clicked() {
                    ui.ctx().memory_mut(|m| {
                        if let Some(id) = m.focused() {
                            m.surrender_focus(id);
                        }
                    });
                    app.selected_conv_idx = idx;
                    app.focus = Focus::Composer;
                    clicked_conv = Some(conv.clone());
                }
                ui.add_space(2.0);
            }

            if !group_done {
                if hidden_count > 0
                    && sidebar_more_button(
                        ui,
                        "sidebar_show_older_btn",
                        format!("Show older ({hidden_count} more)"),
                    )
                {
                    expand_history = true;
                }
                if automated_total > 0 {
                    toggle_automated = sidebar_group_header(ui, &automated_label);
                }
            }
            if automated_hidden > 0
                && sidebar_more_button(
                    ui,
                    "sidebar_automated_older_btn",
                    format!("Show older ({automated_hidden} more)"),
                )
            {
                expand_automated = true;
            }
        });

    if expand_history {
        app.show_all_history = true;
    }
    if toggle_automated {
        app.toggle_automated_group();
    }
    if expand_automated {
        app.show_all_automated = true;
    }
    if let Some(conv) = clicked_conv {
        app.open_conversation(&conv);
    }
}

/// Flat collapsible group header (separator line + muted text, no pill), like the APK drawer.
/// Returns true when clicked.
fn sidebar_group_header(ui: &mut egui::Ui, label: &str) -> bool {
    ui.add_space(6.0);
    let (line, _) = ui.allocate_exact_size(vec2(ui.available_width(), 1.0), Sense::hover());
    ui.painter().rect_filled(line, 0.0, theme::BORDER);
    ui.add_space(4.0);
    let (rect, resp) = ui.allocate_exact_size(vec2(ui.available_width(), 28.0), Sense::click());
    if resp.hovered() {
        ui.painter().rect_filled(
            rect,
            CornerRadius::same(theme::RADIUS_FIELD),
            theme::BG_ELEVATED,
        );
        ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
    }
    ui.painter().text(
        rect.left_center() + vec2(8.0, 0.0),
        egui::Align2::LEFT_CENTER,
        label,
        egui::FontId::proportional(11.5),
        if resp.hovered() {
            theme::TEXT_PRIMARY
        } else {
            theme::TEXT_MUTED
        },
    );
    resp.clicked()
}

/// Full-width pill button used under the sidebar chat lists ("Show older").
/// Returns true when clicked.
fn sidebar_more_button(ui: &mut egui::Ui, id_salt: &str, label: String) -> bool {
    ui.add_space(4.0);
    let more_id = ui.make_persistent_id(id_salt);
    let more_hovered = ui.rect_contains_pointer(
        ui.ctx()
            .data(|d| d.get_temp::<egui::Rect>(more_id))
            .unwrap_or(egui::Rect::NOTHING),
    );
    let text = RichText::new(label).size(11.5).color(if more_hovered {
        theme::TEXT_PRIMARY
    } else {
        theme::TEXT_MUTED
    });
    let response = egui::Frame::new()
        .fill(if more_hovered {
            theme::BG_ELEVATED
        } else {
            theme::BG_SURFACE
        })
        .stroke(Stroke::new(1.0_f32, theme::BORDER))
        .corner_radius(CornerRadius::same(theme::RADIUS_PILL))
        .inner_margin(Margin::symmetric(14, 8))
        .show(ui, |ui| {
            ui.set_width(ui.available_width());
            ui.vertical_centered(|ui| {
                ui.label(text);
            });
        })
        .response
        .interact(Sense::click());
    ui.ctx().data_mut(|d| d.insert_temp(more_id, response.rect));
    if response.hovered() {
        ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
    }
    response.clicked()
}

/// "1 subagent working" / "N subagents working".
fn subagents_label(running: usize) -> String {
    if running == 1 {
        "1 subagent working".to_string()
    } else {
        format!("{running} subagents working")
    }
}

/// "Waiting on 1 background task" / "Waiting on N background tasks".
fn background_tasks_label(count: usize) -> String {
    if count == 1 {
        "Waiting on 1 background task".to_string()
    } else {
        format!("Waiting on {count} background tasks")
    }
}

/// Status bar text: an idle chat still waiting on background tasks does not read as "Ready".
fn status_bar_text(status_text: &str, idle: bool, subagents: &[SubagentInfo]) -> String {
    if !idle || status_text != "Ready" {
        return status_text.to_string();
    }
    let running: Vec<&SubagentInfo> = subagents
        .iter()
        .filter(|a| {
            a.status == SubagentStatus::Running && activity_kind(a) == ActivityKind::Background
        })
        .collect();
    match running.as_slice() {
        [] => status_text.to_string(),
        [task] => format!(
            "Waiting on background task: {}",
            elide_chars(&task.name, 60)
        ),
        tasks => background_tasks_label(tasks.len()),
    }
}

fn activity_kind(agent: &SubagentInfo) -> ActivityKind {
    agent.kind.unwrap_or_default()
}

fn activity_kind_badge(agent: &SubagentInfo) -> String {
    match activity_kind(agent) {
        ActivityKind::Delegation => {
            match agent.engine.as_deref().filter(|s| !s.trim().is_empty()) {
                Some(engine) => format!("worker · {engine}"),
                None => "worker".to_string(),
            }
        }
        ActivityKind::Background => "bg".to_string(),
        ActivityKind::Subagent => "subagent".to_string(),
    }
}

fn activity_status_text(agent: &SubagentInfo) -> String {
    match agent.status {
        SubagentStatus::Done => agent
            .summary
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or("finished")
            .to_string(),
        SubagentStatus::Error => agent
            .error
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or("failed")
            .to_string(),
        SubagentStatus::Running => agent
            .activity
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or("working")
            .to_string(),
    }
}

fn activity_grouped_summary(agents: &[SubagentInfo]) -> String {
    let mut sub_count = 0usize;
    let mut bg_count = 0usize;
    let mut worker_count = 0usize;
    let mut engines: Vec<&str> = Vec::new();

    for item in agents {
        // Count only items running right now; finished ones are history.
        if item.status != SubagentStatus::Running {
            continue;
        }
        match activity_kind(item) {
            ActivityKind::Delegation => {
                worker_count += 1;
                if let Some(eng) = item.engine.as_deref().filter(|s| !s.trim().is_empty())
                    && !engines.contains(&eng)
                {
                    engines.push(eng);
                }
            }
            ActivityKind::Background => bg_count += 1,
            ActivityKind::Subagent => sub_count += 1,
        }
    }

    let mut parts: Vec<String> = Vec::new();
    if sub_count > 0 {
        parts.push(format!(
            "{sub_count} {}",
            if sub_count == 1 {
                "subagent"
            } else {
                "subagents"
            }
        ));
    }
    if worker_count > 0 {
        let label = format!(
            "{worker_count} {}",
            if worker_count == 1 {
                "worker"
            } else {
                "workers"
            }
        );
        if !engines.is_empty() {
            parts.push(format!("{label} ({})", engines.join(", ")));
        } else {
            parts.push(label);
        }
    }
    if bg_count > 0 {
        parts.push(format!("{bg_count} bg"));
    }
    if parts.is_empty() {
        // Nothing running: neutral label, no count.
        return "Activity".to_string();
    }
    parts.join(" · ")
}

fn activity_expanded_header(agents: &[SubagentInfo]) -> String {
    let mut active = 0usize;
    let mut done = 0usize;
    let mut failed = 0usize;
    for item in agents {
        match item.status {
            SubagentStatus::Running => active += 1,
            SubagentStatus::Error => failed += 1,
            SubagentStatus::Done => done += 1,
        }
    }
    let mut counts: Vec<String> = Vec::new();
    if active > 0 {
        counts.push(format!("{active} active"));
    }
    if done > 0 {
        counts.push(format!("{done} done"));
    }
    if failed > 0 {
        counts.push(format!("{failed} failed"));
    }
    format!("Activity · {}", counts.join(", "))
}

/// Elapsed time as `45s`, `3m 12s` or `1h 02m`.
fn format_elapsed(secs: i64) -> String {
    let secs = secs.max(0);
    if secs < 60 {
        format!("{secs}s")
    } else if secs < 3600 {
        format!("{}m {:02}s", secs / 60, secs % 60)
    } else {
        format!("{}h {:02}m", secs / 3600, (secs % 3600) / 60)
    }
}

/// Seconds a subagent has been (or was) running; `now` is used while it is still running.
fn subagent_elapsed_secs(a: &SubagentInfo, now: chrono::DateTime<chrono::Utc>) -> Option<i64> {
    let start = chrono::DateTime::parse_from_rfc3339(&a.started_at).ok()?;
    let end = match (a.status, a.ended_at.as_deref()) {
        (SubagentStatus::Running, _) | (_, None) => now,
        (_, Some(e)) => chrono::DateTime::parse_from_rfc3339(e)
            .ok()?
            .with_timezone(&chrono::Utc),
    };
    Some((end - start.with_timezone(&chrono::Utc)).num_seconds())
}

fn activity_total_elapsed_secs(
    agents: &[SubagentInfo],
    now: chrono::DateTime<chrono::Utc>,
) -> Option<i64> {
    let mut min_start: Option<chrono::DateTime<chrono::Utc>> = None;
    let mut max_end: Option<chrono::DateTime<chrono::Utc>> = None;
    for a in agents {
        let Ok(start_raw) = chrono::DateTime::parse_from_rfc3339(&a.started_at) else {
            continue;
        };
        let start = start_raw.with_timezone(&chrono::Utc);
        let end = match (a.status, a.ended_at.as_deref()) {
            (SubagentStatus::Running, _) | (_, None) => now,
            (_, Some(e)) => chrono::DateTime::parse_from_rfc3339(e)
                .ok()
                .map(|dt| dt.with_timezone(&chrono::Utc))
                .unwrap_or(now),
        };
        min_start = Some(min_start.map_or(start, |m| m.min(start)));
        max_end = Some(max_end.map_or(end, |m| m.max(end)));
    }
    Some((max_end? - min_start?).num_seconds())
}

fn is_subagent_tool_name(name: &str) -> bool {
    matches!(name, "Agent" | "invoke_subagent" | "Task")
}

/// True when `tool` is currently represented by a running entry in the Activity panel.
fn is_tool_tracked_in_panel(tool: &ToolCallBlock, subagents: &[SubagentInfo]) -> bool {
    let direct_match = subagents.iter().any(|sub| {
        sub.status == SubagentStatus::Running
            && sub.tool_use_id.as_deref() == Some(tool.id.as_str())
    });
    if direct_match {
        return true;
    }
    // Heuristic fallback for daemons that do not populate `tool_use_id` on subagent entries.
    is_subagent_tool_name(&tool.name)
        && subagents.iter().any(|sub| {
            sub.status == SubagentStatus::Running && activity_kind(sub) == ActivityKind::Subagent
        })
}

/// Show the main-agent `Thinking…` pill only when running with no active main tool
/// and no running activity in the panel.
fn should_show_thinking_pill(
    is_running: bool,
    messages: &[ChatMessage],
    subagents: &[SubagentInfo],
) -> bool {
    if !is_running {
        return false;
    }
    if subagents
        .iter()
        .any(|a| a.status == SubagentStatus::Running)
    {
        return false;
    }
    let main_tool_running = messages.iter().any(|m| {
        m.tool_calls.as_deref().is_some_and(|tools| {
            tools
                .iter()
                .any(|t| t.parent_tool_use_id.is_none() && t.status == ToolStatus::Running)
        })
    });
    !main_tool_running
}

fn tool_card_preview(tool: &ToolCallBlock) -> Option<String> {
    if is_subagent_tool_name(&tool.name) {
        for key in ["description", "Role", "TypeName", "subagent_type"] {
            if let Some(val) = tool
                .input
                .get(key)
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                return Some(elide_chars(val, 56));
            }
        }
    }
    summarize_tool_input(&tool.input).or_else(|| {
        tool.input
            .get("description")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| elide_chars(s, 56))
    })
}

fn elide_chars(text: &str, max_chars: usize) -> String {
    let flat = text.replace('\n', " ");
    if flat.chars().count() > max_chars {
        let cut: String = flat.chars().take(max_chars.saturating_sub(1)).collect();
        format!("{cut}…")
    } else {
        flat
    }
}

const ACTIVITY_PANEL_MIN_CHAT_HEIGHT: f32 = 80.0;
const ACTIVITY_PANEL_CHROME_HEIGHT: f32 = 46.0;
const ACTIVITY_PANEL_MAX_LIST_HEIGHT: f32 = 160.0;

/// Maximum height of the scrollable Activity items list based on the remaining height above
/// the composer. Reserves a minimum chat height plus the panel's own header/chrome, and caps
/// at 160px and 30% of the remaining height (shrinking gracefully to 0px on tight views).
fn activity_panel_max_height(available_above_composer: f32) -> f32 {
    if !available_above_composer.is_finite() || available_above_composer <= 0.0 {
        return 0.0;
    }
    let after_reserves =
        (available_above_composer - ACTIVITY_PANEL_MIN_CHAT_HEIGHT - ACTIVITY_PANEL_CHROME_HEIGHT)
            .max(0.0);
    let proportional = (available_above_composer * 0.30).max(0.0);
    after_reserves
        .min(proportional)
        .min(ACTIVITY_PANEL_MAX_LIST_HEIGHT)
}

/// Renders the Activity panel in its own `TopBottomPanel::bottom` allocated AFTER
/// `composer_panel` so it can never push the composer off-screen or collapse the chat stream.
fn draw_activity_bottom_panel(app: &mut TillrApp, ui: &mut Ui) {
    let max_list_h = activity_panel_max_height(ui.available_height());
    let time_secs = ui.input(|i| i.time);
    let mut cancel_id = None;
    egui::TopBottomPanel::bottom("activity_panel")
        .show_separator_line(false)
        .frame(
            egui::Frame::new()
                .fill(theme::BG_BASE)
                .inner_margin(Margin {
                    left: 16,
                    right: 16,
                    top: 6,
                    bottom: 0,
                }),
        )
        .show_inside(ui, |ui| {
            let (row_w, side_pad) = composer_column_metrics(ui.available_width());
            ui.horizontal(|ui| {
                ui.spacing_mut().item_spacing.x = 0.0;
                if side_pad > 0.0 {
                    ui.add_space(side_pad);
                }
                ui.allocate_ui_with_layout(vec2(row_w, 0.0), Layout::top_down(Align::LEFT), |ui| {
                    ui.set_width(row_w);
                    ui.set_max_width(row_w);
                    cancel_id = draw_subagents_panel(
                        ui,
                        &app.subagents,
                        &mut app.activity_panel_expanded,
                        &mut app.expanded_activity_ids,
                        app.delegation_cancel_pending.as_deref(),
                        app.delegation_cancel_error.as_ref(),
                        time_secs,
                        max_list_h,
                    );
                });
            });
        });
    if let Some(id) = cancel_id {
        app.cancel_delegation(&id);
    }
}

/// Unified collapsible Activity panel above the composer for subagents, delegated workers,
/// and background tasks. Returns a delegation id if Cancel is clicked on a running worker.
#[allow(clippy::too_many_arguments)]
fn draw_subagents_panel(
    ui: &mut Ui,
    agents: &[SubagentInfo],
    expanded: &mut bool,
    expanded_ids: &mut std::collections::HashSet<String>,
    cancel_pending: Option<&str>,
    cancel_error: Option<&(String, String)>,
    time_secs: f64,
    max_list_h: f32,
) -> Option<String> {
    let primary_active = agents.iter().find(|a| a.status == SubagentStatus::Running);
    let has_running = primary_active.is_some();
    let has_error = agents.iter().any(|a| a.status == SubagentStatus::Error);
    let now = chrono::Utc::now();
    if has_running {
        // Elapsed times are shown in whole seconds: refresh once a second while any item runs.
        ui.ctx()
            .request_repaint_after(std::time::Duration::from_secs(1));
    }
    let panel_id = ui.make_persistent_id("activity_panel");
    let mut cancel_clicked = None;

    egui::Frame::new()
        .fill(theme::BG_SUBTLE)
        .stroke(Stroke::new(1.0_f32, theme::BORDER))
        .corner_radius(CornerRadius::same(theme::RADIUS_CARD))
        .inner_margin(Margin::symmetric(12, 7))
        .show(ui, |ui| {
            ui.set_width(ui.available_width());
            let header_w = ui.available_width().max(0.0);
            let header_h = ui.spacing().interact_size.y.max(18.0);
            let header = ui.allocate_ui_with_layout(
                vec2(header_w, header_h),
                Layout::right_to_left(Align::Center),
                |ui| {
                    ui.spacing_mut().item_spacing.x = 7.0;
                    // Allocate right-side controls first so left-side labels can never overlap them.
                    icons::draw_icon(ui, 12.0, theme::TEXT_DIM, |p, r, c| {
                        if *expanded {
                            icons::paint_chevron_up(p, r, c)
                        } else {
                            icons::paint_chevron_down(p, r, c)
                        }
                    });
                    let elapsed_text = if !*expanded {
                        primary_active
                            .and_then(|a| subagent_elapsed_secs(a, now))
                            .or_else(|| activity_total_elapsed_secs(agents, now))
                            .map(format_elapsed)
                    } else {
                        None
                    };
                    if !*expanded
                        && primary_active.is_some()
                        && let Some(ref elapsed) = elapsed_text
                    {
                        ui.label(
                            RichText::new(elapsed)
                                .monospace()
                                .size(11.2)
                                .color(theme::TEXT_DIM),
                        );
                    }
                    let left_w = ui.available_width().max(0.0);
                    ui.allocate_ui_with_layout(
                        vec2(left_w, header_h),
                        Layout::left_to_right(Align::Center),
                        |ui| {
                            ui.spacing_mut().item_spacing.x = 7.0;
                            ui.set_max_width(left_w);
                            ui.set_clip_rect(ui.clip_rect().intersect(ui.max_rect()));
                            if *expanded {
                                // Expanded header is strictly STATIC: zero spinner here.
                                ui.add(
                                    egui::Label::new(
                                        RichText::new(activity_expanded_header(agents))
                                            .size(12.2)
                                            .strong()
                                            .color(theme::TEXT_BODY),
                                    )
                                    .truncate(),
                                );
                            } else {
                                if has_running {
                                    icons::draw_icon(ui, 13.0, theme::ACCENT, |p, r, c| {
                                        icons::paint_spinner_arc(p, r, c, time_secs)
                                    });
                                } else if has_error {
                                    icons::draw_icon(ui, 12.0, theme::RED, icons::paint_close);
                                } else {
                                    icons::draw_icon(ui, 12.0, theme::EMERALD, icons::paint_check);
                                }
                                let summary = activity_grouped_summary(agents);
                                ui.add(
                                    egui::Label::new(
                                        RichText::new(summary).size(12.2).color(theme::TEXT_BODY),
                                    )
                                    .truncate(),
                                );
                                if ui.available_width() > 16.0 {
                                    if let Some(active) = primary_active {
                                        ui.add(
                                            egui::Label::new(
                                                RichText::new(format!(
                                                    "· {}",
                                                    elide_chars(&active.name, 40)
                                                ))
                                                .size(12.0)
                                                .color(theme::TEXT_DIM),
                                            )
                                            .truncate(),
                                        );
                                    } else if let Some(ref elapsed) = elapsed_text {
                                        ui.add(
                                            egui::Label::new(
                                                RichText::new(format!("· {elapsed}"))
                                                    .size(11.5)
                                                    .color(theme::TEXT_DIM),
                                            )
                                            .truncate(),
                                        );
                                    }
                                }
                            }
                        },
                    );
                },
            );
            let header_resp = ui.interact(
                header.response.rect,
                panel_id.with("header"),
                Sense::click(),
            );
            if header_resp.hovered() {
                ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
            }
            if header_resp.clicked() {
                *expanded = !*expanded;
                if *expanded {
                    // Show the latest items first: snap the list to the bottom for a few frames.
                    ui.ctx()
                        .data_mut(|d| d.insert_temp(panel_id.with("snap"), 3u8));
                }
                ui.ctx().request_repaint();
            }
            if !*expanded || max_list_h < 1.0 {
                return;
            }

            ui.add_space(5.0);
            let snap_id = panel_id.with("snap");
            let snap = ui.ctx().data(|d| d.get_temp::<u8>(snap_id)).unwrap_or(0);
            let list_scroll = egui::ScrollArea::vertical()
                .id_salt("activity_panel_scroll")
                .min_scrolled_height(max_list_h)
                .max_height(max_list_h)
                .auto_shrink([false, true])
                .stick_to_bottom(true);
            if snap > 0 {
                ui.ctx().data_mut(|d| d.insert_temp(snap_id, snap - 1));
                ui.ctx().request_repaint();
            }
            list_scroll.show(ui, |ui| {
                // Right padding keeps the floating scrollbar clear of elapsed time labels.
                egui::Frame::new()
                    .inner_margin(Margin {
                        left: 0,
                        right: 10,
                        top: 0,
                        bottom: 0,
                    })
                    .show(ui, |ui| {
                        let row_h = ui.spacing().interact_size.y.max(18.0);
                        for a in agents {
                            let row_expanded = expanded_ids.contains(&a.id);
                            let is_delegation = activity_kind(a) == ActivityKind::Delegation;
                            let badge = activity_kind_badge(a);
                            let status_text = activity_status_text(a);
                            let time_text = subagent_elapsed_secs(a, now)
                                .map(format_elapsed)
                                .unwrap_or_default();
                            let row_w = ui.available_width().max(0.0);

                            let row_resp = ui
                                .allocate_ui_with_layout(
                                    vec2(row_w, row_h),
                                    Layout::right_to_left(Align::Center),
                                    |ui| {
                                        ui.spacing_mut().item_spacing.x = 7.0;
                                        // Allocate right-side metadata first so left content cannot overlap it.
                                        if !time_text.is_empty() {
                                            ui.label(
                                                RichText::new(&time_text)
                                                    .monospace()
                                                    .size(11.0)
                                                    .color(theme::TEXT_DIM),
                                            );
                                        }
                                        if let Some(count) = a.tool_count.filter(|&c| c > 0) {
                                            egui::Frame::new()
                                                .fill(theme::BG_ELEVATED)
                                                .corner_radius(CornerRadius::same(
                                                    theme::RADIUS_PILL,
                                                ))
                                                .inner_margin(Margin::symmetric(6, 1))
                                                .show(ui, |ui| {
                                                    ui.label(
                                                        RichText::new(format!(
                                                            "{count} {}",
                                                            if count == 1 {
                                                                "tool"
                                                            } else {
                                                                "tools"
                                                            }
                                                        ))
                                                        .size(10.0)
                                                        .color(theme::TEXT_DIM),
                                                    );
                                                });
                                        }
                                        if !status_text.is_empty() {
                                            let act_color = if a.status == SubagentStatus::Error {
                                                theme::RED
                                            } else {
                                                theme::TEXT_DIM
                                            };
                                            // Reserve room for icon + badge + at least 80px of name
                                            // so narrow widths never starve the left side.
                                            let badge_text_w = ui
                                                .painter()
                                                .layout_no_wrap(
                                                    badge.clone(),
                                                    egui::FontId::proportional(10.0),
                                                    theme::TEXT_MUTED,
                                                )
                                                .size()
                                                .x;
                                            let badge_pill_w = badge_text_w + 14.0;
                                            let min_left_w = 12.0 + 7.0 + badge_pill_w + 7.0 + 80.0;
                                            let remaining_before_status =
                                                ui.available_width().max(0.0);
                                            let max_status_w =
                                                (remaining_before_status - min_left_w - 7.0)
                                                    .max(0.0)
                                                    .min(row_w * 0.38)
                                                    .min(240.0);
                                            if max_status_w >= 24.0 {
                                                let natural_w = ui
                                                    .painter()
                                                    .layout_no_wrap(
                                                        status_text.clone(),
                                                        egui::FontId::proportional(11.2),
                                                        act_color,
                                                    )
                                                    .size()
                                                    .x
                                                    + 2.0;
                                                let status_w = natural_w.min(max_status_w).max(0.0);
                                                if status_w > 0.0 {
                                                    ui.allocate_ui_with_layout(
                                                        vec2(status_w, row_h),
                                                        Layout::left_to_right(Align::Center),
                                                        |ui| {
                                                            ui.set_max_width(status_w);
                                                            ui.set_clip_rect(
                                                                ui.clip_rect()
                                                                    .intersect(ui.max_rect()),
                                                            );
                                                            ui.add(
                                                                egui::Label::new(
                                                                    RichText::new(&status_text)
                                                                        .size(11.2)
                                                                        .color(act_color),
                                                                )
                                                                .truncate(),
                                                            );
                                                        },
                                                    );
                                                }
                                            }
                                        }
                                        let left_w = ui.available_width().max(0.0);
                                        ui.allocate_ui_with_layout(
                                            vec2(left_w, row_h),
                                            Layout::left_to_right(Align::Center),
                                            |ui| {
                                                ui.spacing_mut().item_spacing.x = 7.0;
                                                ui.set_max_width(left_w);
                                                ui.set_clip_rect(
                                                    ui.clip_rect().intersect(ui.max_rect()),
                                                );
                                                match a.status {
                                                    SubagentStatus::Running => {
                                                        icons::draw_icon(
                                                            ui,
                                                            12.0,
                                                            theme::ACCENT,
                                                            |p, r, c| {
                                                                icons::paint_spinner_arc(
                                                                    p, r, c, time_secs,
                                                                )
                                                            },
                                                        );
                                                    }
                                                    SubagentStatus::Done => {
                                                        icons::draw_icon(
                                                            ui,
                                                            12.0,
                                                            theme::EMERALD,
                                                            icons::paint_check,
                                                        );
                                                    }
                                                    SubagentStatus::Error => {
                                                        icons::draw_icon(
                                                            ui,
                                                            12.0,
                                                            theme::RED,
                                                            icons::paint_close,
                                                        );
                                                    }
                                                }
                                                egui::Frame::new()
                                                    .fill(theme::BG_ELEVATED)
                                                    .corner_radius(CornerRadius::same(
                                                        theme::RADIUS_PILL,
                                                    ))
                                                    .inner_margin(Margin::symmetric(6, 1))
                                                    .show(ui, |ui| {
                                                        ui.label(
                                                            RichText::new(badge)
                                                                .size(10.0)
                                                                .color(theme::TEXT_MUTED),
                                                        );
                                                    });
                                                ui.add(
                                                    egui::Label::new(
                                                        RichText::new(&a.name)
                                                            .size(12.0)
                                                            .color(theme::TEXT_BODY),
                                                    )
                                                    .truncate(),
                                                );
                                            },
                                        );
                                    },
                                )
                                .response;
                            let row_click = ui.interact(
                                row_resp.rect,
                                panel_id.with(("row", &a.id)),
                                Sense::click(),
                            );
                            if row_click.hovered() {
                                ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
                            }
                            if row_click.clicked() {
                                if row_expanded {
                                    expanded_ids.remove(&a.id);
                                } else {
                                    expanded_ids.insert(a.id.clone());
                                }
                                ui.ctx().request_repaint();
                            }
                            row_click.on_hover_text(format!("{}\n{}", a.name, status_text));

                            if row_expanded {
                                ui.add_space(3.0);
                                ui.horizontal(|ui| {
                                    ui.add_space(20.0);
                                    egui::Frame::new()
                                        .fill(theme::BG_CODE)
                                        .stroke(Stroke::new(1.0_f32, theme::BORDER))
                                        .corner_radius(CornerRadius::same(theme::RADIUS_BOX))
                                        .inner_margin(Margin::symmetric(10, 6))
                                        .show(ui, |ui| {
                                            ui.set_width(ui.available_width());
                                            let mut has_details = false;
                                            if is_delegation {
                                                if let Some(branch) = a
                                                    .branch
                                                    .as_deref()
                                                    .filter(|s| !s.trim().is_empty())
                                                {
                                                    has_details = true;
                                                    ui.add(
                                                        egui::Label::new(
                                                            RichText::new(format!(
                                                                "branch: {branch}"
                                                            ))
                                                            .monospace()
                                                            .size(10.8)
                                                            .color(theme::TEXT_DIM),
                                                        )
                                                        .truncate(),
                                                    );
                                                }
                                                if !a.changed_files.is_empty() {
                                                    has_details = true;
                                                    ui.label(
                                                        RichText::new(format!(
                                                            "Changed files ({})",
                                                            a.changed_files.len()
                                                        ))
                                                        .size(10.0)
                                                        .color(theme::TEXT_DIM),
                                                    );
                                                    for file in &a.changed_files {
                                                        ui.add(
                                                            egui::Label::new(
                                                                RichText::new(file)
                                                                    .monospace()
                                                                    .size(10.5)
                                                                    .color(theme::TEXT_MUTED),
                                                            )
                                                            .truncate(),
                                                        );
                                                    }
                                                }
                                                if let Some(summary) = a
                                                    .summary
                                                    .as_deref()
                                                    .filter(|s| !s.trim().is_empty())
                                                {
                                                    has_details = true;
                                                    ui.add(
                                                        egui::Label::new(
                                                            RichText::new(summary)
                                                                .size(11.2)
                                                                .color(theme::TEXT_BODY),
                                                        )
                                                        .wrap(),
                                                    );
                                                }
                                                if let Some(err) = a
                                                    .error
                                                    .as_deref()
                                                    .filter(|s| !s.trim().is_empty())
                                                {
                                                    has_details = true;
                                                    ui.add(
                                                        egui::Label::new(
                                                            RichText::new(err)
                                                                .size(11.2)
                                                                .color(theme::RED),
                                                        )
                                                        .wrap(),
                                                    );
                                                }
                                                if let Some(err) = cancel_error
                                                    .filter(|(id, _)| id == &a.id)
                                                    .map(|(_, msg)| msg.as_str())
                                                    .filter(|s| !s.trim().is_empty())
                                                {
                                                    has_details = true;
                                                    ui.add(
                                                        egui::Label::new(
                                                            RichText::new(format!(
                                                                "Cancel failed: {err}"
                                                            ))
                                                            .size(11.2)
                                                            .color(theme::RED),
                                                        )
                                                        .wrap(),
                                                    );
                                                }
                                                if a.status == SubagentStatus::Running {
                                                    has_details = true;
                                                    let is_pending =
                                                        cancel_pending == Some(a.id.as_str());
                                                    ui.with_layout(
                                                        Layout::right_to_left(Align::Center),
                                                        |ui| {
                                                            let btn = ui.add_enabled(
                                                                !is_pending,
                                                                egui::Button::new(
                                                                    RichText::new("Cancel")
                                                                        .size(11.0)
                                                                        .color(theme::TEXT_PRIMARY),
                                                                )
                                                                .fill(theme::BG_ELEVATED)
                                                                .stroke(Stroke::new(
                                                                    1.0_f32,
                                                                    theme::BORDER,
                                                                ))
                                                                .corner_radius(CornerRadius::same(
                                                                    theme::RADIUS_PILL,
                                                                )),
                                                            );
                                                            if btn.hovered() && !is_pending {
                                                                ui.ctx().set_cursor_icon(
                                                                    egui::CursorIcon::PointingHand,
                                                                );
                                                            }
                                                            if btn.clicked() {
                                                                cancel_clicked = Some(a.id.clone());
                                                            }
                                                        },
                                                    );
                                                }
                                            } else if let Some(err) =
                                                a.error.as_deref().filter(|s| !s.trim().is_empty())
                                            {
                                                has_details = true;
                                                ui.add(
                                                    egui::Label::new(
                                                        RichText::new(err)
                                                            .size(11.2)
                                                            .color(theme::RED),
                                                    )
                                                    .wrap(),
                                                );
                                            } else if let Some(summary) = a
                                                .summary
                                                .as_deref()
                                                .filter(|s| !s.trim().is_empty())
                                            {
                                                has_details = true;
                                                ui.add(
                                                    egui::Label::new(
                                                        RichText::new(summary)
                                                            .size(11.2)
                                                            .color(theme::TEXT_BODY),
                                                    )
                                                    .wrap(),
                                                );
                                            }

                                            if !a.recent_tools.is_empty() {
                                                has_details = true;
                                                ui.label(
                                                    RichText::new("Recent tools")
                                                        .size(10.0)
                                                        .color(theme::TEXT_DIM),
                                                );
                                                for tool in &a.recent_tools {
                                                    let dot_color = match tool.status {
                                                        SubagentStatus::Running => theme::TEXT_DIM,
                                                        SubagentStatus::Done => theme::EMERALD,
                                                        SubagentStatus::Error => theme::RED,
                                                    };
                                                    ui.horizontal(|ui| {
                                                        ui.spacing_mut().item_spacing.x = 6.0;
                                                        let max_w = ui.available_width().max(0.0);
                                                        ui.set_max_width(max_w);
                                                        ui.set_clip_rect(
                                                            ui.clip_rect().intersect(ui.max_rect()),
                                                        );
                                                        icons::draw_icon(
                                                            ui,
                                                            6.0,
                                                            dot_color,
                                                            icons::paint_dot,
                                                        );
                                                        ui.add(
                                                            egui::Label::new(
                                                                RichText::new(&tool.name)
                                                                    .monospace()
                                                                    .size(10.8)
                                                                    .color(theme::TEXT_BODY),
                                                            )
                                                            .truncate(),
                                                        );
                                                        if let Some(s) = tool
                                                            .summary
                                                            .as_deref()
                                                            .filter(|s| !s.trim().is_empty())
                                                            && ui.available_width() > 8.0
                                                        {
                                                            ui.add(
                                                                egui::Label::new(
                                                                    RichText::new(s)
                                                                        .monospace()
                                                                        .size(10.5)
                                                                        .color(theme::TEXT_DIM),
                                                                )
                                                                .truncate(),
                                                            );
                                                        }
                                                    });
                                                }
                                            }

                                            if !has_details {
                                                ui.label(
                                                    RichText::new("No additional details")
                                                        .size(11.0)
                                                        .color(theme::TEXT_DIM),
                                                );
                                            }
                                        });
                                });
                                ui.add_space(3.0);
                            }
                        }
                    });
                if snap > 0 {
                    ui.scroll_to_cursor(Some(Align::BOTTOM));
                }
            });
        });
    cancel_clicked
}

/// Compact "5m ago" style age of an RFC 3339 timestamp.
fn relative_time(ts: &str) -> Option<String> {
    let t = chrono::DateTime::parse_from_rfc3339(ts).ok()?;
    let secs = (chrono::Utc::now() - t.with_timezone(&chrono::Utc)).num_seconds();
    Some(match secs {
        s if s < 60 => "just now".to_string(),
        s if s < 3600 => format!("{}m ago", s / 60),
        s if s < 86_400 => format!("{}h ago", s / 3600),
        s => format!("{}d ago", s / 86_400),
    })
}

/// Daemon-driven handoff status: suggestion with actions, "preparing note" busy state, or failure.
fn draw_handoff_banner(app: &mut TillrApp, ui: &mut Ui) {
    let Some(active_id) = app.active_session.as_ref().map(|s| s.session_id.clone()) else {
        return;
    };
    let busy = app.handoff_busy.as_deref() == Some(active_id.as_str());
    let suggestion = app
        .handoff_suggestion
        .clone()
        .filter(|s| s.session_id == active_id);
    let error = app
        .handoff_error
        .clone()
        .filter(|(sid, _)| *sid == active_id)
        .map(|(_, e)| e);
    let continued = app
        .handoff_continued
        .clone()
        .filter(|c| c.old_session_id == active_id);
    let (text, color) = if busy {
        ("Preparing handoff note…".to_string(), theme::TEXT_BODY)
    } else if let Some(err) = error.as_ref() {
        (format!("Handoff failed: {err}"), theme::AMBER)
    } else if continued.is_some() {
        ("Continued in a new chat".to_string(), theme::TEXT_BODY)
    } else if let Some(sug) = suggestion.as_ref() {
        (sug.banner_text(), theme::TEXT_BODY)
    } else {
        return;
    };
    let can_act = !busy && error.is_none() && (suggestion.is_some() || continued.is_some());
    let can_carry_over = !busy && error.is_some() && !app.handoff_context().is_empty();
    let mut carry_over = false;
    let mut open = false;
    let mut dismiss = false;
    egui::Frame::new()
        .fill(theme::BG_SUBTLE)
        .stroke(Stroke::new(1.0_f32, theme::BORDER))
        .corner_radius(CornerRadius::same(theme::RADIUS_CARD))
        .inner_margin(Margin::symmetric(12, 8))
        .show(ui, |ui| {
            ui.set_width(ui.available_width());
            ui.horizontal(|ui| {
                ui.spacing_mut().item_spacing.x = 8.0;
                if busy {
                    ui.add(egui::Spinner::new().size(14.0));
                }
                let label = RichText::new(&text).size(12.0).color(color);
                if busy {
                    ui.label(label);
                    return;
                }
                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                    let dismiss_btn = ui.add(
                        egui::Button::new(
                            RichText::new("Dismiss").size(12.0).color(theme::TEXT_BODY),
                        )
                        .fill(theme::BG_ELEVATED)
                        .corner_radius(CornerRadius::same(theme::RADIUS_PILL)),
                    );
                    if dismiss_btn.hovered() {
                        ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
                    }
                    if dismiss_btn.clicked() {
                        dismiss = true;
                    }
                    if can_act {
                        let btn = ui.add(
                            egui::Button::new(
                                RichText::new(if continued.is_some() {
                                    "Open"
                                } else {
                                    "Continue in new chat"
                                })
                                .size(12.0)
                                .color(theme::TEXT_PRIMARY),
                            )
                            .fill(theme::ACCENT_SOFT)
                            .corner_radius(CornerRadius::same(theme::RADIUS_PILL)),
                        );
                        if btn.hovered() {
                            ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
                        }
                        if btn.clicked() {
                            open = true;
                        }
                    }
                    if can_carry_over {
                        let btn = ui.add(
                            egui::Button::new(
                                RichText::new("Use quick carry-over")
                                    .size(12.0)
                                    .color(theme::TEXT_PRIMARY),
                            )
                            .fill(theme::ACCENT_SOFT)
                            .corner_radius(CornerRadius::same(theme::RADIUS_PILL)),
                        );
                        if btn.hovered() {
                            ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
                        }
                        if btn.clicked() {
                            carry_over = true;
                        }
                    }
                    // The message takes what the buttons leave; long errors are elided.
                    ui.with_layout(Layout::left_to_right(Align::Center), |ui| {
                        ui.add(egui::Label::new(label).truncate())
                            .on_hover_text(&text);
                    });
                });
            });
        });
    ui.add_space(6.0);
    if dismiss {
        app.dismiss_handoff_banner();
    }
    if open && let Some(c) = continued {
        app.switch_to_handoff_session(c.new_session_id, c.note_path, c.agent, c.model);
    } else if open {
        app.open_handoff_modal(HandoffContextMode::Summary);
    } else if carry_over {
        app.retry_handoff_quick();
    }
}

fn agent_accent(agent: AgentType) -> Color32 {
    match agent {
        AgentType::Agy => theme::AGY,
        AgentType::Claude => theme::CLAUDE,
        AgentType::Opencode => theme::OPENCODE,
        AgentType::Codex => theme::CODEX,
        AgentType::Copilot => theme::COPILOT,
        AgentType::Kimi => theme::KIMI,
        AgentType::Grok => theme::GROK,
        AgentType::Mistral => theme::MISTRAL,
        AgentType::Native => theme::NATIVE,
    }
}

/// Strips a trailing ` ({project})` suffix (case-insensitive) when `project` is
/// already displayed right before `/`, avoiding headers like `General / New (General)`.
fn header_session_title<'a>(project: &str, title: &'a str) -> &'a str {
    let project = project.trim();
    if project.is_empty() {
        return title;
    }
    if let Some(open_idx) = title.rfind(" (")
        && let Some(inner) = title[open_idx + 2..].strip_suffix(')')
        && inner.eq_ignore_ascii_case(project)
    {
        let stripped = &title[..open_idx];
        if !stripped.trim().is_empty() {
            return stripped;
        }
    }
    title
}

const WORKTREE_BADGE: &str = "worktree";

/// Tooltip describing where a worktree chat lives.
fn worktree_tooltip(project: &str, worktree: &str, branch: Option<&str>) -> String {
    let mut tip = format!(
        "Isolated Git worktree\nProject: {}\nWorktree: {}",
        shorten_home(project),
        shorten_home(worktree)
    );
    if let Some(branch) = branch {
        tip.push_str(&format!("\nBranch: {branch}"));
    }
    tip
}

const HEADER_MENU_W: f32 = 250.0;

fn header_menu_id() -> egui::Id {
    egui::Id::new("tillr_header_menu")
}

fn header_menu_row(
    ui: &mut Ui,
    label: &str,
    shortcut: &str,
    tooltip: &str,
    paint: fn(&egui::Painter, egui::Rect, Color32),
    accent: Option<(Color32, Color32)>,
) -> bool {
    let (rect, resp) = ui.allocate_exact_size(vec2(HEADER_MENU_W, 30.0), Sense::click());
    resp.widget_info(|| egui::WidgetInfo::labeled(egui::WidgetType::Button, true, label));
    if resp.enabled() && resp.hovered() {
        ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
    }
    let (fg, fill) = accent.unwrap_or((theme::TEXT_PRIMARY, Color32::TRANSPARENT));
    let p = ui.painter();
    p.rect_filled(
        rect,
        CornerRadius::same(theme::RADIUS_FIELD),
        if resp.hovered() {
            theme::BG_ELEVATED
        } else {
            fill
        },
    );
    let cy = rect.center().y;
    let icon = egui::Rect::from_center_size(pos2(rect.left() + 16.0, cy), Vec2::splat(16.0));
    paint(p, icon, accent.map_or(theme::TEXT_MUTED, |(fg, _)| fg));
    p.text(
        pos2(rect.left() + 34.0, cy),
        egui::Align2::LEFT_CENTER,
        label,
        FontId::proportional(12.5),
        fg,
    );
    p.text(
        pos2(rect.right() - 8.0, cy),
        egui::Align2::RIGHT_CENTER,
        shortcut,
        FontId::proportional(11.0),
        theme::TEXT_DIM,
    );
    resp.on_hover_text(tooltip).clicked()
}

fn header_menu_divider(ui: &mut Ui) {
    let (rect, _) = ui.allocate_exact_size(vec2(HEADER_MENU_W, 5.0), Sense::hover());
    ui.painter().hline(
        rect.x_range(),
        rect.center().y,
        Stroke::new(1.0_f32, theme::BORDER),
    );
}

/// Session header overflow menu (`⋮`). Its open state lives in egui's popup memory, so the
/// global Esc and prompt-focus handling stand aside while it is open.
fn draw_header_menu(app: &mut TillrApp, ui: &mut Ui) {
    let id = header_menu_id();
    let open = ui.memory(|m| m.is_popup_open(id));
    let trigger = icons::icon_button(
        ui,
        30.0,
        if open {
            theme::ACCENT_SOFT
        } else {
            theme::BG_ELEVATED
        },
        "More actions",
        icons::paint_more_vertical,
        if open {
            theme::ACCENT
        } else {
            theme::TEXT_MUTED
        },
        theme::TEXT_PRIMARY,
    );
    trigger
        .widget_info(|| egui::WidgetInfo::labeled(egui::WidgetType::Button, true, "More actions"));
    if trigger.clicked() {
        ui.memory_mut(|m| m.toggle_popup(id));
    }
    if !ui.memory(|m| m.is_popup_open(id)) {
        return;
    }

    let mut close =
        app.modal.is_some() || ui.input_mut(|i| i.consume_key(egui::Modifiers::NONE, Key::Escape));
    let has_session = app.active_session.is_some();
    let has_messages = has_session && !app.messages.is_empty();
    let area = egui::Area::new(id)
        .order(egui::Order::Foreground)
        .constrain(true)
        .pivot(egui::Align2::RIGHT_TOP)
        .fixed_pos(trigger.rect.right_bottom() + vec2(0.0, 4.0))
        .show(ui.ctx(), |ui| {
            egui::Frame::new()
                .fill(theme::BG_SURFACE)
                .stroke(Stroke::new(1.0_f32, theme::BORDER_STRONG))
                .corner_radius(CornerRadius::same(theme::RADIUS_BOX))
                .shadow(theme::modal_shadow())
                .inner_margin(Margin::same(4))
                .show(ui, |ui| {
                    ui.spacing_mut().item_spacing.y = 2.0;
                    if has_session
                        && header_menu_row(
                            ui,
                            "Handoff…",
                            "",
                            "Continue this work in a new chat, with any agent",
                            icons::paint_swap,
                            None,
                        )
                    {
                        app.open_handoff_modal(HandoffContextMode::Summary);
                        close = true;
                    }
                    if has_session
                        && header_menu_row(
                            ui,
                            "New chat here",
                            "Ctrl+Shift+N",
                            "New chat here: same folder and agent (Ctrl+Shift+N / Alt+N)",
                            icons::paint_plus,
                            None,
                        )
                    {
                        app.new_chat_here();
                        close = true;
                    }
                    if has_session {
                        header_menu_divider(ui);
                    }
                    if has_messages {
                        let copied = app.was_recently_copied("__full_conversation__");
                        let clicked = if copied {
                            ui.ctx()
                                .request_repaint_after(std::time::Duration::from_millis(250));
                            header_menu_row(
                                ui,
                                "Copied",
                                "",
                                "Copied chat",
                                icons::paint_check,
                                Some((theme::EMERALD, theme::BG_ELEVATED)),
                            )
                        } else {
                            header_menu_row(
                                ui,
                                "Copy chat",
                                "",
                                "Copy entire conversation to clipboard",
                                icons::paint_copy,
                                None,
                            )
                        };
                        if clicked {
                            app.copy_full_conversation();
                        }
                    }
                    if header_menu_row(
                        ui,
                        "Terminal",
                        "Alt+T",
                        "Terminal in current folder (Alt+T)",
                        icons::paint_terminal,
                        app.show_terminal
                            .then_some((theme::ACCENT, theme::ACCENT_SOFT)),
                    ) {
                        app.toggle_terminal();
                        close = true;
                    }
                });
        });

    let clicked_outside = ui.input(|i| {
        i.pointer.any_pressed()
            && i.pointer
                .interact_pos()
                .is_some_and(|pos| !trigger.rect.contains(pos) && !area.response.rect.contains(pos))
    });
    if close || clicked_outside {
        ui.memory_mut(|m| m.close_popup());
    }
}

/// "Tillr" wordmark shown top-left while the left sidebar is hidden; clicking it opens the sidebar.
fn draw_open_sidebar_wordmark(ui: &mut Ui) -> egui::Response {
    let resp = icons::draw_wordmark(ui, 20.0).on_hover_text("Show sidebar (Ctrl+B / Alt+B)");
    resp.widget_info(|| egui::WidgetInfo::labeled(egui::WidgetType::Button, true, "Open sidebar"));
    if resp.enabled() && resp.hovered() {
        ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
    }
    resp
}

fn draw_session_header(app: &mut TillrApp, ui: &mut Ui) {
    ui.horizontal_centered(|ui| {
        if !app.show_sidebar {
            if draw_open_sidebar_wordmark(ui).clicked() {
                app.toggle_sidebar();
            }
            ui.add_space(4.0);
        }

        if let Some(ref s) = app.active_session.clone() {
            let badge_fg = agent_accent(s.agent);
            icons::draw_icon(ui, 16.0, badge_fg, |p, r, c| {
                icons::paint_agent_logo(s.agent, p, r, c);
            });

            let proj = folder_display_name(s.label_path());
            let max_proj_w = ui.available_width() * 0.35;
            ui.scope(|ui| {
                ui.set_max_width(max_proj_w);
                ui.add(
                    egui::Label::new(RichText::new(&proj).size(12.5).color(theme::TEXT_MUTED))
                        .truncate(),
                )
                .on_hover_text(shorten_home(s.label_path()));
            });
            ui.label(RichText::new("/").size(12.5).color(theme::TEXT_DIM));

            // The title truncates first: keep room for the badge and the menu button.
            let branch = app.rewind.worktree_branch.as_deref();
            let badge = s.is_worktree() || branch.is_some();
            let gap = ui.spacing().item_spacing.x;
            let badge_w = if badge {
                let text = ui.fonts(|f| {
                    f.layout_no_wrap(
                        WORKTREE_BADGE.to_string(),
                        egui::FontId::proportional(9.5),
                        theme::TEXT_MUTED,
                    )
                });
                // Text, inner margin and stroke of `ext_badge`.
                text.size().x + 10.0 + gap
            } else {
                0.0
            };
            let title_w = (ui.available_width() - 30.0 - gap - badge_w).max(0.0);
            ui.scope(|ui| {
                ui.set_max_width(title_w);
                ui.add(
                    egui::Label::new(
                        RichText::new(header_session_title(&proj, &s.title))
                            .size(13.5)
                            .strong()
                            .color(theme::TEXT_PRIMARY),
                    )
                    .truncate(),
                );
            });
            if badge {
                ui.scope(|ui| ext_badge(ui, WORKTREE_BADGE))
                    .response
                    .on_hover_text(worktree_tooltip(s.label_path(), &s.cwd, branch));
            }

            ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                draw_header_menu(app, ui);
            });
        } else {
            ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                draw_header_menu(app, ui);
            });
        }
    });
}

fn append_span(job: &mut egui::text::LayoutJob, text: &str, size: f32, color: Color32) {
    job.append(
        text,
        0.0,
        egui::TextFormat {
            font_id: egui::FontId::new(size, egui::FontFamily::Proportional),
            color,
            ..Default::default()
        },
    );
}

#[allow(dead_code)]
fn draw_quota_pill(
    ui: &mut Ui,
    primary_tag: Option<&str>,
    five_h: Option<f64>,
    weekly: Option<f64>,
    secondary: Option<&crate::protocol::QuotaBreakdown>,
) -> bool {
    let fmt = |v: Option<f64>| v.map(|x| format!("{x:.0}%")).unwrap_or_else(|| "--".into());
    let mut job = egui::text::LayoutJob::default();
    if let Some(tag) = primary_tag {
        append_span(&mut job, tag, 10.5, theme::AGY);
        append_span(&mut job, " ", 10.5, theme::TEXT_DIM);
    }
    append_span(&mut job, "5h ", 10.5, theme::TEXT_DIM);
    append_span(&mut job, &fmt(five_h), 11.5, theme::quota_color(five_h));
    append_span(&mut job, " / 7d ", 10.5, theme::TEXT_DIM);
    append_span(&mut job, &fmt(weekly), 11.5, theme::quota_color(weekly));

    if let Some(sec) = secondary {
        append_span(&mut job, "  |  ", 10.5, theme::BORDER_STRONG);
        append_span(&mut job, "Claude ", 10.5, theme::CLAUDE);
        append_span(
            &mut job,
            &fmt(sec.five_hour_remaining),
            11.5,
            theme::quota_color(sec.five_hour_remaining),
        );
        append_span(&mut job, " / ", 10.5, theme::TEXT_DIM);
        append_span(
            &mut job,
            &fmt(sec.weekly_remaining),
            11.5,
            theme::quota_color(sec.weekly_remaining),
        );
    }

    let resp = egui::Frame::new()
        .fill(theme::BG_SURFACE)
        .stroke(Stroke::new(1.0_f32, theme::BORDER))
        .corner_radius(CornerRadius::same(theme::RADIUS_PILL))
        .inner_margin(Margin::symmetric(10, 4))
        .show(ui, |ui| {
            ui.label(job);
        })
        .response
        .interact(Sense::click())
        .on_hover_text("Click to compare all subscriptions & quotas (Alt+Shift+U)");
    if resp.enabled() && resp.hovered() {
        ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
    }
    resp.clicked()
}

fn summarize_tool_input(input: &serde_json::Value) -> Option<String> {
    let obj = input.as_object()?;
    for key in [
        "CommandLine",
        "command",
        "Path",
        "path",
        "file_path",
        "Query",
        "query",
        "url",
    ] {
        if let Some(s) = obj.get(key).and_then(|v| v.as_str()) {
            let trimmed = s.trim();
            if !trimmed.is_empty() {
                let shortened = shorten_home(trimmed);
                if shortened.chars().count() > 56 {
                    let cut: String = shortened.chars().take(55).collect();
                    return Some(format!("{cut}..."));
                }
                return Some(shortened);
            }
        }
    }
    None
}

fn draw_chat_messages(app: &mut TillrApp, ui: &mut Ui) {
    let mut selected_option: Option<String> = None;
    let mut copied_code: Option<String> = None;
    let mut clicked_link: Option<String> = None;
    let mut copied_msg: Option<(String, String)> = None;
    let mut rewind_request: Option<u64> = None;
    let mut cancel_delegation_request: Option<String> = None;
    let mut side_action: Option<SideCardAction> = None;
    let can_rewind = app.can_rewind();
    let active_sid = app.active_session.as_ref().map(|s| s.session_id.clone());
    let last_copied_snapshot = app.last_copied.clone();
    let quick_replies_ok = app.quick_replies_available();
    let is_running = app
        .active_session
        .as_ref()
        .map(|s| s.status == SessionStatus::Running)
        .unwrap_or(false);
    let time_secs = ui.input(|i| i.time);

    if app.tick_force_bottom(app.scroll_to_top || app.chat_scroll_delta < -0.1) {
        ui.ctx().request_repaint();
    }
    if app.scroll_to_bottom {
        app.chat_stick_to_bottom = true;
    } else if app.scroll_to_top || app.chat_scroll_delta < -0.1 {
        app.chat_stick_to_bottom = false;
    }

    let mut scroll = ScrollArea::vertical()
        .id_salt("chat_messages")
        .auto_shrink([false, false])
        .stick_to_bottom(app.chat_stick_to_bottom);

    if app.scroll_to_top {
        scroll = scroll.vertical_scroll_offset(0.0);
        app.scroll_to_top = false;
    } else if app.chat_scroll_delta.abs() > 0.1 {
        let target_y =
            (app.chat_scroll_offset + app.chat_scroll_delta).clamp(0.0, app.chat_max_scroll);
        scroll = scroll.vertical_scroll_offset(target_y);
        app.chat_scroll_delta = 0.0;
    }

    let avail_w = (ui.available_width() - 10.0).max(240.0);
    let avail_h = ui.available_height();
    let col_w = avail_w.min(MAX_CHAT_COL_W);
    let side_pad = ((avail_w - col_w) * 0.5).max(0.0);

    let scroll_out = scroll.show(ui, |ui| {
        let mut child_tools_by_parent: std::collections::HashMap<String, Vec<(usize, usize)>> =
            std::collections::HashMap::new();
        for (m_idx, msg) in app.messages.iter().enumerate() {
            if let Some(ref tools) = msg.tool_calls {
                for (t_idx, tool) in tools.iter().enumerate() {
                    if let Some(ref parent_id) = tool.parent_tool_use_id {
                        child_tools_by_parent
                            .entry(parent_id.clone())
                            .or_default()
                            .push((m_idx, t_idx));
                    }
                }
            }
        }
        let empty_children: [(usize, usize); 0] = [];

        // Center the reading column with strict width bounds so lines wrap cleanly
        ui.horizontal(|ui| {
            ui.spacing_mut().item_spacing.x = 0.0;
            if side_pad > 0.0 {
                ui.add_space(side_pad);
            }
            ui.allocate_ui_with_layout(
                vec2(col_w, 0.0),
                Layout::top_down(Align::LEFT),
                |ui| {
                    ui.set_width(col_w);
                    ui.set_max_width(col_w);

                if app.messages.is_empty() && !is_running && app.sides.entries.is_empty() {
                    if let Some(ref s) = app.active_session {
                        let folder = folder_display_name(s.label_path());
                        ui.add_space(((avail_h - 95.0) * 0.5).max(32.0));
                        ui.vertical_centered(|ui| {
                            ui.label(
                                RichText::new(format!("{} · {}", s.agent.label(), folder))
                                    .size(22.0)
                                    .strong()
                                    .color(theme::TEXT_PRIMARY),
                            );
                            ui.add_space(6.0);
                            ui.label(
                                RichText::new(shorten_home(s.label_path()))
                                    .size(12.0)
                                    .color(theme::TEXT_MUTED),
                            );
                            ui.add_space(10.0);
                            ui.label(
                                RichText::new("Type to message · Alt+M for model · Alt+N for New Chat · Alt+? for keys")
                                    .size(12.5)
                                    .color(theme::TEXT_DIM),
                            );
                        });
                    } else if app.opening_session {
                        ui.add_space(((avail_h - 24.0) * 0.5).max(32.0));
                        ui.vertical_centered(|ui| {
                            ui.label(
                                RichText::new(&app.status_text)
                                    .size(14.5)
                                    .color(theme::TEXT_MUTED),
                            );
                        });
                    } else {
                        draw_home_brand(ui, avail_h);
                    }
                    return;
                }

                ui.add_space(6.0);
                let max_bubble_w = (col_w * 0.72).min(560.0);

                // Preload any uncached image textures for user messages (live base64 + history paths)
                let ctx_clone = ui.ctx().clone();
                let mut to_load_b64: Vec<(String, String)> = Vec::new();
                let mut to_load_path: Vec<String> = Vec::new();
                for msg in &app.messages {
                    if msg.role != MessageRole::User {
                        continue;
                    }
                    if let Some(ref imgs) = msg.images {
                        for (idx, img) in imgs.iter().enumerate() {
                            let key = format!("msg:{}:{}:{}", msg.id, idx, img.name);
                            if !app.image_textures.contains_key(&key) {
                                to_load_b64.push((key, img.data_base64.clone()));
                            }
                        }
                    } else {
                        let (_, paths) = crate::state::extract_attached_image_paths(&msg.text);
                        for path in paths {
                            let key = format!("file:{path}");
                            if !app.image_textures.contains_key(&key) {
                                to_load_path.push(path);
                            }
                        }
                    }
                }
                for (key, b64) in to_load_b64 {
                    app.get_or_load_image_texture(&ctx_clone, &key, || {
                        crate::state::decode_base64_bytes(&b64)
                    });
                }
                for path in to_load_path {
                    let key = format!("file:{path}");
                    app.get_or_load_image_texture(&ctx_clone, &key, || std::fs::read(&path).ok());
                }

                for (msg_idx, msg) in app.messages.iter().enumerate() {
                    draw_rewind_notices(ui, &app.rewind, active_sid.as_deref(), msg_idx);
                    for entry in app.sides.entries_at(msg_idx, app.messages.len()) {
                        if let Some(act) = draw_side_agent_card(
                            ui,
                            entry,
                            app.side_collapse
                                .is_expanded(&entry.info.id, entry.info.status),
                            app.side_cancel_pending.contains(&entry.info.id),
                            app.side_discard_pending.contains(&entry.info.id),
                            app.side_confirm_discard.as_deref() == Some(entry.info.id.as_str()),
                            app.side_errors.get(&entry.info.id).map(String::as_str),
                        ) {
                            match act {
                                SideCardAction::CopyCode(c) => copied_code = Some(c),
                                SideCardAction::OpenLink(u) => clicked_link = Some(u),
                                other => side_action = Some(other),
                            }
                        }
                        ui.add_space(8.0);
                    }
                    match msg.role {
                        MessageRole::User => {
                            let checkpoint = app.rewind.checkpoint_for(&msg.id);
                            let (display_text, attached_paths) =
                                crate::state::extract_attached_image_paths(&msg.text);
                            let text_w = if display_text.is_empty() {
                                0.0
                            } else {
                                ui.fonts(|f| {
                                    f.layout(
                                        display_text.clone(),
                                        egui::FontId::proportional(14.0),
                                        theme::TEXT_PRIMARY,
                                        max_bubble_w,
                                    )
                                })
                                .size()
                                .x
                                .ceil()
                                    + 2.0
                            };
                            let mut images_w: f32 = 0.0;
                            let mut img_count: usize = 0;
                            let mut add_img_w = |w: f32| {
                                if img_count > 0 {
                                    images_w += 8.0;
                                }
                                images_w += w;
                                img_count += 1;
                            };
                            if let Some(ref imgs) = msg.images
                                && !imgs.is_empty()
                            {
                                for (idx, img) in imgs.iter().enumerate() {
                                    let key = format!("msg:{}:{}:{}", msg.id, idx, img.name);
                                    if let Some(Some(tex)) = app.image_textures.get(&key) {
                                        let sz = tex.size_vec2();
                                        let scale = (260.0 / sz.x.max(1.0))
                                            .min(200.0 / sz.y.max(1.0))
                                            .min(1.0);
                                        add_img_w((sz.x * scale).ceil());
                                    } else {
                                        add_img_w(160.0);
                                    }
                                }
                            } else if !attached_paths.is_empty() {
                                for path in &attached_paths {
                                    let key = format!("file:{path}");
                                    if let Some(Some(tex)) = app.image_textures.get(&key) {
                                        let sz = tex.size_vec2();
                                        let scale = (260.0 / sz.x.max(1.0))
                                            .min(200.0 / sz.y.max(1.0))
                                            .min(1.0);
                                        add_img_w((sz.x * scale).ceil());
                                    } else {
                                        add_img_w(160.0);
                                    }
                                }
                            }
                            let bubble_w = text_w.max(images_w).clamp(24.0, max_bubble_w);

                            let bubble_rect = ui.with_layout(Layout::right_to_left(Align::TOP), |ui| {
                                // The bubble senses clicks underneath its contents, so links
                                // and text selection inside it keep the primary button.
                                let sense = egui::UiBuilder::new().sense(Sense::click());
                                let mut label_resp = None;
                                let bubble = ui.scope_builder(sense, |ui| egui::Frame::new()
                                    .fill(theme::BG_ELEVATED)
                                    .corner_radius(CornerRadius::same(theme::RADIUS_CARD))
                                    .inner_margin(Margin::symmetric(14, 9))
                                    .show(ui, |ui| {
                                        ui.set_width(bubble_w);
                                        ui.set_max_width(bubble_w);
                                        ui.with_layout(Layout::top_down(Align::LEFT), |ui| {
                                            let mut drew_any_image = false;
                                            if let Some(ref imgs) = msg.images
                                                && !imgs.is_empty()
                                            {
                                                drew_any_image = true;
                                                ui.horizontal_wrapped(|ui| {
                                                    ui.spacing_mut().item_spacing = vec2(8.0, 8.0);
                                                    for (idx, img) in imgs.iter().enumerate() {
                                                        let key = format!(
                                                            "msg:{}:{}:{}",
                                                            msg.id, idx, img.name
                                                        );
                                                        if let Some(Some(tex)) =
                                                            app.image_textures.get(&key)
                                                        {
                                                            ui.add(
                                                                egui::Image::from_texture(tex)
                                                                    .max_size(vec2(260.0, 200.0))
                                                                    .corner_radius(
                                                                        CornerRadius::same(theme::RADIUS_BOX),
                                                                    ),
                                                            )
                                                            .on_hover_text(&img.name);
                                                        } else {
                                                            egui::Frame::new()
                                                                .fill(theme::BG_SURFACE)
                                                                .corner_radius(CornerRadius::same(
                                                                    theme::RADIUS_PILL,
                                                                ))
                                                                .inner_margin(Margin::symmetric(
                                                                    7, 3,
                                                                ))
                                                                .show(ui, |ui| {
                                                                    ui.horizontal(|ui| {
                                                                        ui.spacing_mut()
                                                                            .item_spacing
                                                                            .x = 5.0;
                                                                        icons::draw_icon(
                                                                            ui,
                                                                            13.0,
                                                                            theme::AGY,
                                                                            icons::paint_paperclip,
                                                                        );
                                                                        ui.label(
                                                                            RichText::new(
                                                                                &img.name,
                                                                            )
                                                                            .size(11.5)
                                                                            .color(theme::AGY),
                                                                        );
                                                                    });
                                                                });
                                                        }
                                                    }
                                                });
                                            } else if !attached_paths.is_empty() {
                                                drew_any_image = true;
                                                ui.horizontal_wrapped(|ui| {
                                                    ui.spacing_mut().item_spacing = vec2(8.0, 8.0);
                                                    for path in &attached_paths {
                                                        let key = format!("file:{path}");
                                                        let fname = std::path::Path::new(path)
                                                            .file_name()
                                                            .and_then(|n| n.to_str())
                                                            .unwrap_or(path);
                                                        if let Some(Some(tex)) =
                                                            app.image_textures.get(&key)
                                                        {
                                                            ui.add(
                                                                egui::Image::from_texture(tex)
                                                                    .max_size(vec2(260.0, 200.0))
                                                                    .corner_radius(
                                                                        CornerRadius::same(theme::RADIUS_BOX),
                                                                    ),
                                                            )
                                                            .on_hover_text(fname);
                                                        } else {
                                                            egui::Frame::new()
                                                                .fill(theme::BG_SURFACE)
                                                                .corner_radius(CornerRadius::same(
                                                                    theme::RADIUS_PILL,
                                                                ))
                                                                .inner_margin(Margin::symmetric(
                                                                    7, 3,
                                                                ))
                                                                .show(ui, |ui| {
                                                                    ui.horizontal(|ui| {
                                                                        ui.spacing_mut()
                                                                            .item_spacing
                                                                            .x = 5.0;
                                                                        icons::draw_icon(
                                                                            ui,
                                                                            13.0,
                                                                            theme::AGY,
                                                                            icons::paint_paperclip,
                                                                        );
                                                                        ui.label(
                                                                            RichText::new(fname)
                                                                                .size(11.5)
                                                                                .color(theme::AGY),
                                                                        );
                                                                    });
                                                                });
                                                        }
                                                    }
                                                });
                                            }
                                            if drew_any_image && !display_text.is_empty() {
                                                ui.add_space(6.0);
                                            }
                                            if !display_text.is_empty() {
                                                // Bubble text is literal (not markdown).
                                                let (resp, url) = linkified_label_response(
                                                    ui,
                                                    &display_text,
                                                    egui::FontId::proportional(14.0),
                                                    theme::TEXT_PRIMARY,
                                                );
                                                label_resp = Some(resp);
                                                if url.is_some() {
                                                    clicked_link = url;
                                                }
                                            }
                                        });
                                    }));
                                if let Some(cp) = checkpoint {
                                    // Union so a right-click on the text opens the menu too.
                                    let mut menu_resp = bubble.response;
                                    if let Some(label) = label_resp {
                                        menu_resp = menu_resp.union(label);
                                    }
                                    menu_resp.context_menu(|ui| {
                                            theme::apply_row_style(ui);
                                        if ui
                                            .add_enabled(can_rewind, egui::Button::new("Rewind to here"))
                                            .clicked()
                                        {
                                            rewind_request = Some(cp.seq);
                                            ui.close_menu();
                                        }
                                    });
                                }
                                bubble.inner.response.rect
                            }).inner;
                            if let Some(cp) = checkpoint
                                && let Some(seq) = draw_rewind_hover_action(
                                    ui,
                                    &msg.id,
                                    bubble_rect,
                                    cp.files_changed.as_ref().map_or(0, Vec::len),
                                    can_rewind,
                                    cp.seq,
                                )
                            {
                                rewind_request = Some(seq);
                            }
                        }
                        MessageRole::Assistant => {
                            ui.vertical(|ui| {
                                ui.spacing_mut().item_spacing.y = 6.0;

                                // Click-anywhere Collapsible Thinking Disclosure
                                if let Some(ref thinking) = msg.thinking
                                    && !thinking.trim().is_empty()
                                {
                                    let open = app.show_all_details
                                        || app.expanded_thinking.contains(&msg.id);
                                    let header_resp = egui::Frame::new()
                                        .fill(theme::BG_SUBTLE)
                                        .corner_radius(CornerRadius::same(theme::RADIUS_BOX))
                                        .inner_margin(Margin::symmetric(11, 7))
                                        .show(ui, |ui| {
                                            ui.set_width(ui.available_width());
                                            let row = ui
                                                .horizontal(|ui| {
                                                    ui.spacing_mut().item_spacing.x = 7.0;
                                                    if open {
                                                        icons::draw_icon(
                                                            ui,
                                                            12.0,
                                                            theme::TEXT_MUTED,
                                                            icons::paint_chevron_down,
                                                        );
                                                    } else {
                                                        icons::draw_icon(
                                                            ui,
                                                            12.0,
                                                            theme::TEXT_DIM,
                                                            icons::paint_chevron_right,
                                                        );
                                                    }
                                                    ui.label(
                                                        RichText::new("Thinking")
                                                            .size(12.2)
                                                            .strong()
                                                            .color(theme::TEXT_MUTED),
                                                    );
                                                    ui.label(
                                                        RichText::new(format!(
                                                            "{} chars",
                                                            thinking.len()
                                                        ))
                                                        .size(11.2)
                                                        .color(theme::TEXT_DIM),
                                                    );
                                                })
                                                .response
                                                .interact(Sense::click());
                                            if row.hovered() {
                                                ui.ctx().set_cursor_icon(
                                                    egui::CursorIcon::PointingHand,
                                                );
                                            }
                                            if row.clicked() {
                                                if app.expanded_thinking.contains(&msg.id) {
                                                    app.expanded_thinking.remove(&msg.id);
                                                } else {
                                                    app.expanded_thinking.insert(msg.id.clone());
                                                }
                                            }
                                            if open {
                                                ui.add_space(6.0);
                                                egui::Frame::new()
                                                    .fill(theme::BG_BASE)
                                                    .corner_radius(CornerRadius::same(theme::RADIUS_BOX))
                                                    .inner_margin(Margin::symmetric(10, 8))
                                                    .show(ui, |ui| {
                                                        ui.set_width(ui.available_width());
                                                        if let Some(url) = linkified_label(
                                                            ui,
                                                            thinking,
                                                            egui::FontId::proportional(12.5),
                                                            theme::TEXT_MUTED,
                                                        ) {
                                                            clicked_link = Some(url);
                                                        }
                                                    });
                                            }
                                        })
                                        .response;
                                    // If collapsed, clicking anywhere on the whole card opens it
                                    if !open {
                                        let card_click = header_resp.interact(Sense::click());
                                        if card_click.hovered() {
                                            ui.ctx()
                                                .set_cursor_icon(egui::CursorIcon::PointingHand);
                                        }
                                        if card_click.clicked() {
                                            app.expanded_thinking.insert(msg.id.clone());
                                        }
                                    }
                                }

                                // Interleaved parts (chronological text + tool calls) when available,
                                // with fallback to tool_calls-then-text for older messages.
                                if let Some(ref parts) = msg.parts
                                    && !parts.is_empty()
                                {
                                    let mut rendered_tools = std::collections::HashSet::new();
                                    for part in parts {
                                        match part {
                                            MessagePart::Text { text } => {
                                                if !text.trim().is_empty() {
                                                    ui.add_space(2.0);
                                                    if let Some(action) = render_markdown(ui, text)
                                                    {
                                                        match action {
                                                            MarkdownAction::CopyCode(code) => {
                                                                copied_code = Some(code);
                                                            }
                                                            MarkdownAction::OpenLink(url) => {
                                                                clicked_link = Some(url);
                                                            }
                                                        }
                                                    }
                                                }
                                            }
                                            MessagePart::Tool { tool_id } => {
                                                if let Some(tools) = msg.tool_calls.as_ref()
                                                    && let Some(tool) =
                                                        tools.iter().find(|t| t.id == *tool_id)
                                                    && tool.parent_tool_use_id.is_none()
                                                    && rendered_tools.insert(tool.id.as_str())
                                                    && !is_delegate_tool_covered(
                                                        tool,
                                                        &app.delegations,
                                                    )
                                                {
                                                    let children = child_tools_by_parent
                                                        .get(&tool.id)
                                                        .map(Vec::as_slice)
                                                        .unwrap_or(&empty_children);
                                                    let tracked = is_tool_tracked_in_panel(
                                                        tool,
                                                        &app.subagents,
                                                    );
                                                    if let Some(url) = draw_tool_call_card(
                                                            ui,
                                                            tool,
                                                            &app.messages,
                                                            children,
                                                            tracked,
                                                            app.show_all_details,
                                                            &mut app.expanded_tools,
                                                            time_secs,
                                                        )
                                                    {
                                                        clicked_link = Some(url);
                                                    }
                                                }
                                            }
                                        }
                                    }
                                    if let Some(ref tools) = msg.tool_calls {
                                        for tool in tools {
                                            if tool.parent_tool_use_id.is_none()
                                                && !rendered_tools.contains(tool.id.as_str())
                                                && !is_delegate_tool_covered(
                                                    tool,
                                                    &app.delegations,
                                                )
                                            {
                                                let children = child_tools_by_parent
                                                    .get(&tool.id)
                                                    .map(Vec::as_slice)
                                                    .unwrap_or(&empty_children);
                                                let tracked = is_tool_tracked_in_panel(
                                                    tool,
                                                    &app.subagents,
                                                );
                                                if let Some(url) = draw_tool_call_card(
                                                        ui,
                                                        tool,
                                                        &app.messages,
                                                        children,
                                                        tracked,
                                                        app.show_all_details,
                                                        &mut app.expanded_tools,
                                                        time_secs,
                                                    )
                                                {
                                                    clicked_link = Some(url);
                                                }
                                            }
                                        }
                                    }
                                } else {
                                    if let Some(ref tools) = msg.tool_calls {
                                        for tool in tools {
                                            if tool.parent_tool_use_id.is_some()
                                                || is_delegate_tool_covered(tool, &app.delegations)
                                            {
                                                continue;
                                            }
                                            let children = child_tools_by_parent
                                                .get(&tool.id)
                                                .map(Vec::as_slice)
                                                .unwrap_or(&empty_children);
                                            let tracked =
                                                is_tool_tracked_in_panel(tool, &app.subagents);
                                            if let Some(url) = draw_tool_call_card(
                                                    ui,
                                                    tool,
                                                    &app.messages,
                                                    children,
                                                    tracked,
                                                    app.show_all_details,
                                                    &mut app.expanded_tools,
                                                    time_secs,
                                                )
                                            {
                                                clicked_link = Some(url);
                                            }
                                        }
                                    }

                                    if !msg.text.trim().is_empty() {
                                        ui.add_space(2.0);
                                        if let Some(action) = render_markdown(ui, &msg.text) {
                                            match action {
                                                MarkdownAction::CopyCode(code) => {
                                                    copied_code = Some(code);
                                                }
                                                MarkdownAction::OpenLink(url) => {
                                                    clicked_link = Some(url);
                                                }
                                            }
                                        }
                                    }
                                }

                                // Copy response button
                                if !msg.text.trim().is_empty() {
                                    ui.add_space(4.0);
                                    let copy_key = format!("msg:{}", msg.id);
                                    let was_copied = last_copied_snapshot
                                        .as_ref()
                                        .map(|(k, t)| {
                                            k == &copy_key
                                                && t.elapsed()
                                                    < std::time::Duration::from_millis(1800)
                                        })
                                        .unwrap_or(false);
                                    let btn_id = ui.make_persistent_id(&copy_key);
                                    let btn_hovered = ui.rect_contains_pointer(
                                        ui.ctx()
                                            .data(|d| d.get_temp::<egui::Rect>(btn_id))
                                            .unwrap_or(egui::Rect::NOTHING),
                                    );
                                    ui.horizontal(|ui| {
                                        let copy_resp = egui::Frame::new()
                                            .fill(if was_copied || btn_hovered {
                                                theme::BG_ELEVATED
                                            } else {
                                                Color32::TRANSPARENT
                                            })
                                            .stroke(Stroke::new(
                                                1.0_f32,
                                                if was_copied || btn_hovered {
                                                theme::BORDER_STRONG
                                                } else {
                                                    theme::BORDER
                                                },
                                            ))
                                            .corner_radius(CornerRadius::same(theme::RADIUS_PILL))
                                            .inner_margin(Margin::symmetric(8, 3))
                                            .show(ui, |ui| {
                                                ui.horizontal(|ui| {
                                                    ui.spacing_mut().item_spacing.x = 5.0;
                                                    icons::draw_icon(
                                                        ui,
                                                        11.5,
                                                        if was_copied {
                                                            theme::EMERALD
                                                        } else {
                                                            theme::TEXT_MUTED
                                                        },
                                                        if was_copied {
                                                            icons::paint_check
                                                        } else {
                                                            icons::paint_copy
                                                        },
                                                    );
                                                    ui.label(
                                                        RichText::new(if was_copied {
                                                            "Copied"
                                                        } else {
                                                            "Copy"
                                                        })
                                                        .size(11.0)
                                                        .color(if was_copied {
                                                            theme::EMERALD
                                                        } else {
                                                            theme::TEXT_MUTED
                                                        }),
                                                    );
                                                });
                                            })
                                            .response
                                            .interact(Sense::click())
                                            .on_hover_text("Copy response to clipboard");
                                        ui.ctx().data_mut(|d| {
                                            d.insert_temp(btn_id, copy_resp.rect);
                                        });
                                        if copy_resp.hovered() {
                                            ui.ctx()
                                                .set_cursor_icon(egui::CursorIcon::PointingHand);
                                        }
                                        if copy_resp.clicked() {
                                            copied_msg = Some((copy_key, msg.text.clone()));
                                        }
                                        if was_copied {
                                            ui.ctx().request_repaint_after(
                                                std::time::Duration::from_millis(250),
                                            );
                                        }
                                    });
                                }

                                if let Some(ref usage) = msg.usage {
                                    ui.add_space(3.0);
                                    ui.label(
                                        RichText::new(usage).size(10.5).color(theme::TEXT_DIM),
                                    );
                                }

                                // Quick Reply chips (1..9 numbered like LazyTillr!)
                                if let Some(ref opts) = msg.question_options
                                    && quick_replies_ok
                                    && !opts.is_empty()
                                {
                                    ui.add_space(4.0);
                                    ui.horizontal_wrapped(|ui| {
                                        for (i, opt) in opts.iter().enumerate() {
                                            let lbl = format!("[{}] {}", i + 1, opt.label);
                                            let btn = egui::Button::new(
                                                RichText::new(lbl)
                                                    .size(12.2)
                                                    .color(theme::AMBER),
                                            )
                                            .fill(theme::ACCENT_SOFT)
                                            .stroke(Stroke::new(1.0_f32, theme::ACCENT))
                                            .corner_radius(CornerRadius::same(theme::RADIUS_PILL));
                                            if ui.add(btn).clicked() {
                                                selected_option = Some(opt.value.clone());
                                            }
                                        }
                                    });
                                }
                            });
                        }
                    }
                    ui.add_space(14.0);
                }
                draw_rewind_notices(ui, &app.rewind, active_sid.as_deref(), app.messages.len());
                for entry in app.sides.entries_at(app.messages.len(), app.messages.len()) {
                    if let Some(act) = draw_side_agent_card(
                        ui,
                        entry,
                        app.side_collapse
                            .is_expanded(&entry.info.id, entry.info.status),
                        app.side_cancel_pending.contains(&entry.info.id),
                        app.side_discard_pending.contains(&entry.info.id),
                        app.side_confirm_discard.as_deref() == Some(entry.info.id.as_str()),
                        app.side_errors.get(&entry.info.id).map(String::as_str),
                    ) {
                        match act {
                            SideCardAction::CopyCode(c) => copied_code = Some(c),
                            SideCardAction::OpenLink(u) => clicked_link = Some(u),
                            other => side_action = Some(other),
                        }
                    }
                    ui.add_space(8.0);
                }

                if !app.delegations.is_empty() {
                    ui.add_space(4.0);
                    for entry in &app.delegations {
                        let cancel_pending = app.delegation_cancel_pending.as_deref()
                            == Some(entry.id.as_str());
                        let cancel_error = app
                            .delegation_cancel_error
                            .as_ref()
                            .filter(|(id, _)| id == &entry.id)
                            .map(|(_, message)| message.as_str());
                        if let Some(id) = draw_delegation_card(
                            ui,
                            entry,
                            cancel_pending,
                            cancel_error,
                            &mut clicked_link,
                        ) {
                            cancel_delegation_request = Some(id);
                        }
                        ui.add_space(6.0);
                    }
                }

                if should_show_thinking_pill(is_running, &app.messages, &app.subagents) {
                    egui::Frame::new()
                        .fill(theme::BG_SUBTLE)
                        .corner_radius(CornerRadius::same(theme::RADIUS_CARD))
                        .inner_margin(Margin::symmetric(12, 7))
                        .show(ui, |ui| {
                            ui.horizontal(|ui| {
                                ui.spacing_mut().item_spacing.x = 8.0;
                                icons::draw_icon(ui, 13.0, theme::ACCENT, |p, r, c| {
                                    icons::paint_spinner_arc(p, r, c, time_secs)
                                });
                                ui.label(
                                    RichText::new("Thinking…")
                                        .size(12.5)
                                        .color(theme::TEXT_MUTED),
                                );
                            });
                        });
                }

                if app.scroll_to_bottom {
                    ui.scroll_to_cursor(Some(Align::BOTTOM));
                    app.scroll_to_bottom = false;
                }
            },
            );
        });
    });

    let max_scroll = (scroll_out.content_size.y - scroll_out.inner_rect.height()).max(0.0);
    app.update_chat_scroll(scroll_out.state.offset.y, max_scroll);

    if !app.chat_stick_to_bottom && max_scroll > 8.0 {
        let view = scroll_out.inner_rect;
        let size = vec2(128.0, 28.0);
        let rect = egui::Rect::from_center_size(
            pos2(view.center().x, view.bottom() - size.y * 0.5 - 10.0),
            size,
        );
        let button = egui::Button::new(
            RichText::new("Jump to latest")
                .size(12.0)
                .color(theme::TEXT_PRIMARY),
        )
        .fill(theme::BG_ELEVATED)
        .stroke(Stroke::new(1.0_f32, theme::BORDER_STRONG))
        .corner_radius(CornerRadius::same(theme::RADIUS_PILL));
        if ui.put(rect, button).clicked() {
            app.scroll_to_bottom = true;
            ui.ctx().request_repaint();
        }
    }

    if let Some(code) = copied_code {
        app.copy_text(&code, "code block");
    }
    if let Some(url) = clicked_link {
        app.open_link(url);
    }
    if let Some((id, text)) = copied_msg {
        let label = format!("reply ({} chars)", text.len());
        app.copy_text_with_id(&id, &text, &label);
    }
    if let Some(val) = selected_option {
        app.send_text_and_images(val, None);
    }
    if let Some(seq) = rewind_request {
        app.open_rewind_modal(seq);
    }
    if let Some(id) = cancel_delegation_request {
        app.cancel_delegation(&id);
    }
    if let Some(act) = side_action {
        match act {
            SideCardAction::Toggle(id) => {
                if let Some(status) = app.sides.find(&id).map(|e| e.info.status) {
                    app.side_collapse.toggle(&id, status);
                }
            }
            SideCardAction::Cancel(id) => app.cancel_side(&id),
            SideCardAction::OpenDiff(id) => app.open_side_diff(&id),
            SideCardAction::RequestDiscard(id) => app.side_confirm_discard = Some(id),
            SideCardAction::CancelDiscard => app.side_confirm_discard = None,
            SideCardAction::ConfirmDiscard(id) => app.discard_side_worktree(&id),
            SideCardAction::CopyCode(_) | SideCardAction::OpenLink(_) => {}
        }
    }
}

/// Inline "↺ Rewound to turn N · …" separators drawn before message `pos`.
fn draw_rewind_notices(
    ui: &mut Ui,
    rewind: &crate::rewind::RewindState,
    active_sid: Option<&str>,
    pos: usize,
) {
    for n in rewind.notices_at(pos) {
        if active_sid != Some(n.session_id.as_str()) {
            continue;
        }
        ui.add_space(4.0);
        ui.vertical_centered(|ui| {
            ui.label(
                // Em dashes, not `──`: the bundled font has no box-drawing glyphs (they render
                // as tofu squares).
                RichText::new(format!("— {} —", n.text))
                    .size(11.5)
                    .color(theme::TEXT_DIM),
            );
        });
        ui.add_space(10.0);
    }
}

/// Hover-only "↺ Rewind · N files" action under a user bubble; returns the seq when clicked.
fn draw_rewind_hover_action(
    ui: &mut Ui,
    msg_id: &str,
    bubble_rect: egui::Rect,
    files: usize,
    enabled: bool,
    seq: u64,
) -> Option<u64> {
    let id = ui.id().with(("rewind_action", msg_id));
    let prev: egui::Rect = ui
        .ctx()
        .data(|d| d.get_temp(id))
        .unwrap_or(egui::Rect::NOTHING);
    let hovered = ui.rect_contains_pointer(bubble_rect.union(prev));
    let label = if files > 0 {
        format!(
            "↺ Rewind · {files} file{}",
            if files == 1 { "" } else { "s" }
        )
    } else {
        "↺ Rewind".to_string()
    };
    let color = match (hovered, enabled) {
        (false, _) => egui::Color32::TRANSPARENT,
        (true, true) => theme::TEXT_MUTED,
        (true, false) => theme::TEXT_DIM,
    };
    let mut clicked = None;
    let row = ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
        let resp = ui.add(
            egui::Label::new(RichText::new(label).size(11.0).color(color))
                .sense(if enabled && hovered {
                    Sense::click()
                } else {
                    Sense::hover()
                })
                .selectable(false),
        );
        if enabled && hovered {
            if resp.hovered() {
                ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
            }
            if resp.clicked() {
                clicked = Some(seq);
            }
        }
    });
    ui.ctx().data_mut(|d| d.insert_temp(id, row.response.rect));
    clicked
}

const APPROVAL_DETAILS_MAX_HEIGHT: f32 = 160.0;

/// Permission request above the composer; returns the decision when a button is clicked.
fn draw_approval_card(
    ui: &mut Ui,
    approvals: &crate::approval::ApprovalState,
) -> Option<crate::approval::Decision> {
    use crate::approval::Decision;
    let current = approvals.current()?;
    let total = approvals.pending.len();
    let submitting = approvals.submitting.is_some();
    let error = approvals
        .error
        .as_ref()
        .filter(|(id, _)| id == &current.request_id)
        .map(|(_, e)| e.as_str());
    let mut decision = None;

    egui::Frame::new()
        .fill(theme::BG_SURFACE)
        .stroke(Stroke::new(1.0_f32, theme::BORDER))
        .corner_radius(CornerRadius::same(theme::RADIUS_CARD))
        .inner_margin(Margin::symmetric(12, 8))
        .show(ui, |ui| {
            ui.set_width(ui.available_width());
            ui.horizontal(|ui| {
                theme::status_dot(ui, theme::AMBER);
                ui.add(
                    egui::Label::new(
                        RichText::new(format!("Permission request · {}", current.title_subject()))
                            .size(12.5)
                            .strong()
                            .color(theme::TEXT_PRIMARY),
                    )
                    .truncate(),
                );
                if total > 1 {
                    ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                        ui.label(
                            RichText::new(format!("1 of {total}"))
                                .size(11.5)
                                .color(theme::TEXT_MUTED),
                        );
                    });
                }
            });
            if let Some(details) = current.details.as_deref() {
                // Long details scroll so the buttons stay on screen.
                ScrollArea::vertical()
                    .id_salt(("approval_details", &current.request_id))
                    .max_height(APPROVAL_DETAILS_MAX_HEIGHT)
                    .show(ui, |ui| {
                        ui.set_width(ui.available_width());
                        ui.add(
                            egui::Label::new(
                                RichText::new(details).size(11.5).color(theme::TEXT_MUTED),
                            )
                            .wrap(),
                        );
                    });
            }
            if let Some(preview) = current.preview.as_deref() {
                ui.add_space(2.0);
                ui.add(
                    egui::Label::new(
                        RichText::new(preview)
                            .monospace()
                            .size(11.5)
                            .color(theme::TEXT_BODY),
                    )
                    .wrap(),
                );
            }
            if let Some(err) = error {
                ui.add_space(2.0);
                ui.add(egui::Label::new(RichText::new(err).size(11.5).color(theme::RED)).wrap());
            }
            ui.add_space(4.0);
            ui.horizontal(|ui| {
                ui.spacing_mut().item_spacing.x = 6.0;
                let mut button = |ui: &mut Ui, label: &str, color, d| {
                    let btn = ui.add_enabled(
                        !submitting,
                        egui::Button::new(RichText::new(label).size(11.5).color(color))
                            .fill(theme::BG_ELEVATED)
                            .stroke(Stroke::new(1.0_f32, theme::BORDER))
                            .corner_radius(CornerRadius::same(theme::RADIUS_PILL)),
                    );
                    if btn.hovered() && !submitting {
                        ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
                    }
                    if btn.clicked() {
                        decision = Some(d);
                    }
                };
                button(ui, "Deny", theme::RED, Decision::Deny);
                button(ui, "Allow once", theme::TEXT_PRIMARY, Decision::Approve);
                if current.session_grantable {
                    button(
                        ui,
                        "Allow session",
                        theme::TEXT_PRIMARY,
                        Decision::ApproveSession,
                    );
                }
            });
        });
    ui.add_space(6.0);
    decision
}

/// Agent question above the composer, in the flat Settings style.
fn draw_question_card(
    ui: &mut Ui,
    questions: &mut crate::question::QuestionState,
) -> Option<String> {
    let current = questions.current()?.clone();
    let now = std::time::Instant::now();
    questions.note_shown(now);
    let arm_left = questions.arm_remaining(now);
    let armed = questions.is_armed(now);
    if !armed {
        // Become clickable without needing extra input.
        ui.ctx().request_repaint_after(arm_left);
    }
    let submitting = questions.submitting.is_some();
    let multi = current.multi_select;
    let error = questions
        .error
        .as_ref()
        .filter(|(id, _)| id == &current.request_id)
        .map(|(_, e)| e.clone());
    let mut answer = None;

    let dim = |color: Color32| {
        if submitting {
            color.gamma_multiply(0.55)
        } else {
            color
        }
    };

    egui::Frame::new()
        .fill(theme::BG_SURFACE)
        .stroke(Stroke::new(1.0_f32, theme::BORDER))
        .corner_radius(CornerRadius::same(theme::RADIUS_CARD))
        .inner_margin(Margin::same(12))
        .show(ui, |ui| {
            ui.set_width(ui.available_width());
            apply_flat_settings_radii(ui);
            // Keeps disabled controls legible: egui fades them towards this color.
            ui.visuals_mut().widgets.noninteractive.weak_bg_fill = theme::BG_SUBTLE;

            ui.horizontal(|ui| {
                ui.spacing_mut().item_spacing.x = 10.0;
                icons::draw_icon(ui, 17.0, theme::TEXT_BODY, |p, r, color| {
                    p.circle_stroke(
                        r.center(),
                        r.width() * 0.5 - 0.7,
                        Stroke::new(1.4_f32, color),
                    );
                    p.text(
                        r.center(),
                        egui::Align2::CENTER_CENTER,
                        "?",
                        egui::FontId::new(10.5, theme::bold_family()),
                        color,
                    );
                });
                // The counter is laid out first, so the title truncates instead of hiding it.
                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                    if let (Some(idx), Some(total)) =
                        (current.question_index, current.question_total)
                        && total > 1
                    {
                        ui.label(
                            RichText::new(format!("{idx}/{total}"))
                                .size(11.0)
                                .color(theme::TEXT_MUTED),
                        );
                    }
                    ui.with_layout(Layout::left_to_right(Align::Center), |ui| {
                        ui.add(
                            egui::Label::new(
                                RichText::new("Question from the agent")
                                    .size(13.5)
                                    .strong()
                                    .color(theme::TEXT_PRIMARY),
                            )
                            .truncate(),
                        );
                    });
                });
            });

            ui.add_space(4.0);
            ui.add(
                egui::Label::new(
                    RichText::new(&current.question)
                        .size(13.0)
                        .color(theme::TEXT_BODY),
                )
                .wrap(),
            );

            if let Some(err) = error {
                ui.add_space(4.0);
                ui.add(egui::Label::new(RichText::new(err).size(12.0).color(theme::RED)).wrap());
            }

            if !current.options.is_empty() {
                ui.add_space(8.0);
                // Many or long options scroll, so the composer stays on screen.
                let max_h = (ui.ctx().screen_rect().height() * 0.3).clamp(96.0, 220.0);
                // Overflowing lists reserve room for the bar, so it never covers the rows.
                ui.spacing_mut().scroll.floating_allocated_width = 10.0;
                ScrollArea::vertical()
                    .id_salt(("question_options", &current.request_id))
                    .max_height(max_h)
                    .min_scrolled_height(max_h)
                    // Short lists stay compact; only the width fills the card.
                    .auto_shrink([false, true])
                    .show(ui, |ui| {
                        ui.set_width(ui.available_width());
                        ui.spacing_mut().item_spacing.y = 6.0;
                        for (idx, option) in current.options.iter().enumerate() {
                            let selected = multi && questions.is_selected(option);
                            let width = ui.available_width();
                            let indicator_slot = if multi { 24.0 } else { 0.0 };
                            let fg = dim(theme::TEXT_PRIMARY);
                            let galley = ui.painter().layout(
                                option.clone(),
                                egui::FontId::proportional(12.5),
                                fg,
                                (width - 16.0 - indicator_slot).max(40.0),
                            );
                            let height = (galley.size().y + 12.0).max(30.0);
                            let (rect, _) =
                                ui.allocate_exact_size(vec2(width, height), Sense::hover());
                            let resp = ui.interact(
                                rect,
                                ui.make_persistent_id((
                                    "question_option",
                                    &current.request_id,
                                    idx,
                                )),
                                if submitting {
                                    Sense::hover()
                                } else {
                                    Sense::click()
                                },
                            );
                            let hovered = resp.hovered() && !submitting;
                            if hovered {
                                ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
                            }
                            if ui.is_rect_visible(rect) {
                                let p = ui.painter();
                                if selected || hovered {
                                    p.rect_filled(
                                        rect,
                                        CornerRadius::same(theme::RADIUS_FIELD),
                                        dim(theme::row_fill(selected, hovered)),
                                    );
                                }
                                if resp.has_focus() {
                                    p.rect_stroke(
                                        rect,
                                        CornerRadius::same(theme::RADIUS_FIELD),
                                        Stroke::new(1.0_f32, dim(theme::TEXT_PRIMARY)),
                                        egui::StrokeKind::Inside,
                                    );
                                }
                                let text_pos = pos2(
                                    rect.left() + 8.0,
                                    rect.center().y - galley.size().y * 0.5,
                                );
                                p.galley(text_pos, galley, fg);
                                if multi {
                                    let icon = egui::Rect::from_center_size(
                                        rect.right_center() - vec2(14.0, 0.0),
                                        vec2(12.0, 12.0),
                                    );
                                    if selected {
                                        icons::paint_check(p, icon, dim(theme::ACCENT));
                                    } else {
                                        p.rect_stroke(
                                            icon,
                                            CornerRadius::same(theme::RADIUS_CHECK),
                                            Stroke::new(1.0_f32, dim(theme::TEXT_DIM)),
                                            egui::StrokeKind::Inside,
                                        );
                                    }
                                }
                            }
                            resp.widget_info(|| {
                                if multi {
                                    egui::WidgetInfo::selected(
                                        egui::WidgetType::Checkbox,
                                        !submitting,
                                        selected,
                                        option,
                                    )
                                } else {
                                    egui::WidgetInfo::labeled(
                                        egui::WidgetType::Button,
                                        !submitting,
                                        option,
                                    )
                                }
                            });
                            if resp.clicked() && !submitting && armed {
                                if multi {
                                    questions.toggle_option(option);
                                } else {
                                    answer = Some(option.clone());
                                }
                            }
                        }
                    });
            }

            // Custom answer row: exact width split so Send is never clipped or misaligned.
            ui.add_space(8.0);
            let can_send = questions.can_send();
            let input_id = ui.make_persistent_id(("question_card_input", &current.request_id));
            let mut enter_pressed = false;
            let mut send_clicked = false;

            ui.horizontal(|ui| {
                ui.spacing_mut().item_spacing.x = 6.0;
                let send_text = RichText::new("Send")
                    .size(12.0)
                    .strong()
                    .color(if can_send {
                        theme::BG_BASE
                    } else {
                        theme::TEXT_MUTED
                    });
                let send_w = 56.0;
                let input_w =
                    (ui.available_width() - send_w - ui.spacing().item_spacing.x).max(80.0);
                let edit_resp = ui.add_enabled(
                    !submitting,
                    theme::Field(
                        settings_field(
                            TextEdit::singleline(&mut questions.input)
                                .id(input_id)
                                .font(egui::FontId::proportional(12.5))
                                .text_color(dim(theme::TEXT_PRIMARY))
                                .hint_text(
                                    RichText::new("Other answer…")
                                        .size(12.5)
                                        .color(theme::TEXT_DIM),
                                ),
                        )
                        .desired_width(input_w - SETTINGS_FIELD_MARGIN.sum().x),
                    ),
                );
                enter_pressed =
                    edit_resp.lost_focus() && ui.input(|i| i.key_pressed(egui::Key::Enter));

                // Same treatment as the Settings primary button (accent fill).
                let w = &mut ui.visuals_mut().widgets;
                if can_send {
                    for (state, fill) in [
                        (&mut w.inactive, theme::ACCENT),
                        (&mut w.hovered, theme::ACCENT_HOVER),
                        (&mut w.active, theme::ACCENT),
                    ] {
                        state.weak_bg_fill = fill;
                        state.bg_stroke = Stroke::NONE;
                    }
                } else {
                    w.noninteractive.weak_bg_fill = theme::BG_ELEVATED;
                    w.noninteractive.bg_stroke = Stroke::new(1.0_f32, theme::BORDER);
                }
                let send_resp = ui.add_enabled(
                    can_send,
                    settings_button(send_text).min_size(vec2(send_w, SETTINGS_CONTROL_HEIGHT)),
                );
                if send_resp.hovered() && can_send {
                    ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
                }
                send_clicked = send_resp.clicked();
            });

            if (send_clicked || enter_pressed)
                && armed
                && questions.can_send()
                && let Some(composed) = questions.composed_answer()
            {
                answer = Some(composed);
            }
        });
    ui.add_space(8.0);
    answer
}

/// Inline row for one cross-agent delegation. Returns the delegation id when Cancel is clicked.
fn draw_delegation_card(
    ui: &mut Ui,
    entry: &DelegationEntry,
    cancel_pending: bool,
    cancel_error: Option<&str>,
    link: &mut Option<String>,
) -> Option<String> {
    let running = entry.phase == DelegationPhase::Running;
    if running {
        ui.ctx()
            .request_repaint_after(std::time::Duration::from_secs(1));
    }
    let elapsed = format_elapsed_ms(delegation_elapsed_ms(entry, chrono::Utc::now()));
    let (status_color, status_word) = match entry.phase {
        DelegationPhase::Running => (theme::TEXT_MUTED, "running"),
        DelegationPhase::Done => (theme::EMERALD, "done"),
        DelegationPhase::Failed => (theme::RED, "failed"),
        DelegationPhase::Cancelled => (theme::RED, "cancelled"),
    };
    let mut cancel_clicked = None;

    egui::Frame::new()
        .fill(theme::BG_SUBTLE)
        .stroke(Stroke::new(1.0_f32, theme::BORDER))
        .corner_radius(CornerRadius::same(theme::RADIUS_CARD))
        .inner_margin(Margin::symmetric(12, 8))
        .show(ui, |ui| {
            ui.set_width(ui.available_width());
            ui.horizontal(|ui| {
                ui.spacing_mut().item_spacing.x = 7.0;
                ui.add(
                    egui::Label::new(
                        RichText::new(format!("⇄ Delegate → {}", entry.agent.label()))
                            .size(12.5)
                            .color(theme::TEXT_BODY),
                    )
                    .truncate(),
                );
                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                    ui.label(
                        RichText::new(format!("{status_word} {elapsed}"))
                            .size(11.5)
                            .color(theme::TEXT_MUTED),
                    );
                    match entry.phase {
                        DelegationPhase::Running => {
                            icons::draw_icon(ui, 7.0, theme::AMBER, icons::paint_dot);
                        }
                        DelegationPhase::Done => {
                            icons::draw_icon(ui, 12.0, status_color, icons::paint_check);
                        }
                        DelegationPhase::Failed | DelegationPhase::Cancelled => {
                            icons::draw_icon(ui, 12.0, status_color, icons::paint_close);
                        }
                    }
                });
            });

            ui.add_space(2.0);
            if let Some(url) = linkified_label(
                ui,
                &format!("“{}”", entry.task),
                egui::FontId::proportional(11.5),
                theme::TEXT_MUTED,
            ) {
                *link = Some(url);
            }

            if running {
                ui.label(
                    RichText::new(format!("worktree: {}", entry.branch))
                        .monospace()
                        .size(11.0)
                        .color(theme::TEXT_DIM),
                );
                if let Some(activity) = entry.activity.as_deref().filter(|a| !a.trim().is_empty()) {
                    ui.add(
                        egui::Label::new(
                            RichText::new(format!("▸ last activity: {activity}"))
                                .size(11.5)
                                .color(theme::TEXT_MUTED),
                        )
                        .truncate(),
                    );
                }
                ui.add_space(3.0);
                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                    let btn = ui.add_enabled(
                        !cancel_pending,
                        egui::Button::new(
                            RichText::new("Cancel")
                                .size(11.5)
                                .color(theme::TEXT_PRIMARY),
                        )
                        .fill(theme::BG_ELEVATED)
                        .stroke(Stroke::new(1.0_f32, theme::BORDER))
                        .corner_radius(CornerRadius::same(theme::RADIUS_PILL)),
                    );
                    if btn.hovered() && !cancel_pending {
                        ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
                    }
                    if btn.clicked() {
                        cancel_clicked = Some(entry.id.clone());
                    }
                });
            } else {
                if entry.phase == DelegationPhase::Done {
                    if let Some(summary) = entry.summary.as_deref().filter(|s| !s.trim().is_empty())
                        && let Some(url) = linkified_label(
                            ui,
                            &format!("Summary: {summary}"),
                            egui::FontId::proportional(11.5),
                            theme::TEXT_MUTED,
                        )
                    {
                        *link = Some(url);
                    }
                } else {
                    let reason = entry
                        .error
                        .as_deref()
                        .filter(|e| !e.trim().is_empty())
                        .unwrap_or(if entry.phase == DelegationPhase::Cancelled {
                            "Cancelled"
                        } else {
                            "Delegation failed"
                        });
                    ui.add(
                        egui::Label::new(
                            RichText::new(format!("✕ {reason}"))
                                .size(11.5)
                                .color(theme::RED),
                        )
                        .wrap(),
                    );
                }
                let n = entry.changed_files.len();
                ui.label(
                    RichText::new(format!(
                        "{n} {} changed · {}",
                        if n == 1 { "file" } else { "files" },
                        entry.branch
                    ))
                    .monospace()
                    .size(11.0)
                    .color(theme::TEXT_DIM),
                );
            }

            if let Some(err) = cancel_error {
                ui.add_space(2.0);
                ui.add(egui::Label::new(RichText::new(err).size(11.5).color(theme::RED)).wrap());
            }
        });
    cancel_clicked
}

enum SideCardAction {
    Toggle(String),
    Cancel(String),
    OpenDiff(String),
    RequestDiscard(String),
    CancelDiscard,
    ConfirmDiscard(String),
    CopyCode(String),
    OpenLink(String),
}

/// Inline card for one parallel "Send now" side agent in the chat timeline.
fn draw_side_agent_card(
    ui: &mut Ui,
    entry: &SideEntry,
    open: bool,
    cancel_pending: bool,
    discard_pending: bool,
    confirm_discard: bool,
    inline_error: Option<&str>,
) -> Option<SideCardAction> {
    let running = entry.info.status == SideAgentStatus::Running;
    if running {
        ui.ctx()
            .request_repaint_after(std::time::Duration::from_secs(1));
    }
    let elapsed = format_elapsed_ms(side_elapsed_ms(entry, chrono::Utc::now()));
    let status_color = match entry.info.status {
        SideAgentStatus::Running => theme::AMBER,
        SideAgentStatus::Done => theme::EMERALD,
        SideAgentStatus::Failed | SideAgentStatus::Cancelled => theme::RED,
    };
    let busy = cancel_pending || discard_pending;
    let files = entry.info.files_changed.unwrap_or(0);
    let gone = entry.discarded || entry.info.branch.is_none();
    let failure = matches!(
        entry.info.status,
        SideAgentStatus::Failed | SideAgentStatus::Cancelled
    )
    .then(|| {
        entry
            .info
            .error
            .as_deref()
            .filter(|e| !e.trim().is_empty())
            .unwrap_or(if entry.info.status == SideAgentStatus::Cancelled {
                "Cancelled"
            } else {
                "Parallel agent failed"
            })
    });
    let mut action = None;

    ui.push_id(("side_card", &entry.info.id), |ui| {
        egui::Frame::new()
            .fill(theme::BG_SUBTLE)
            .stroke(Stroke::new(1.0_f32, theme::BORDER))
            .corner_radius(CornerRadius::same(if open {
                theme::RADIUS_CARD
            } else {
                theme::RADIUS_PILL
            }))
            .inner_margin(Margin::symmetric(11, 6))
            .show(ui, |ui| {
                ui.set_width(ui.available_width());
                let header = ui
                    .horizontal(|ui| {
                        ui.spacing_mut().item_spacing.x = 7.0;
                        if open {
                            icons::draw_icon(
                                ui,
                                12.0,
                                theme::TEXT_MUTED,
                                icons::paint_chevron_down,
                            );
                        } else {
                            icons::draw_icon(ui, 12.0, theme::TEXT_DIM, icons::paint_chevron_right);
                        }
                        match entry.info.status {
                            SideAgentStatus::Running => {
                                icons::draw_icon(ui, 7.0, status_color, icons::paint_dot);
                            }
                            SideAgentStatus::Done => {
                                icons::draw_icon(ui, 12.0, status_color, icons::paint_check);
                            }
                            SideAgentStatus::Failed | SideAgentStatus::Cancelled => {
                                icons::draw_icon(ui, 12.0, status_color, icons::paint_close);
                            }
                        }
                        ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                            let dim = |text: String| {
                                egui::Label::new(
                                    RichText::new(text).size(11.5).color(theme::TEXT_DIM),
                                )
                                .selectable(false)
                            };
                            if !open {
                                if let Some(reason) = failure {
                                    let first = reason.lines().next().unwrap_or_default();
                                    let mut short: String = first.chars().take(40).collect();
                                    if short.len() < first.len() {
                                        short.push('…');
                                    }
                                    ui.add(
                                        egui::Label::new(
                                            RichText::new(short).size(11.5).color(theme::RED),
                                        )
                                        .selectable(false),
                                    );
                                    ui.add(dim("·".to_string()));
                                } else if !running && files > 0 {
                                    let word = if files == 1 { "file" } else { "files" };
                                    ui.add(dim(format!("· {files} {word}")));
                                }
                            }
                            ui.add(dim(elapsed));
                            ui.with_layout(Layout::left_to_right(Align::Center), |ui| {
                                let flat = entry
                                    .info
                                    .text
                                    .split_whitespace()
                                    .collect::<Vec<_>>()
                                    .join(" ");
                                let preview = if flat.is_empty() {
                                    "[image]".to_string()
                                } else {
                                    flat
                                };
                                ui.add(
                                    egui::Label::new(
                                        RichText::new(preview).size(12.0).color(theme::TEXT_BODY),
                                    )
                                    .selectable(false)
                                    .truncate(),
                                );
                            });
                        });
                    })
                    .response
                    .interact(Sense::click());
                if header.hovered() {
                    ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
                }
                if header.clicked() {
                    action = Some(SideCardAction::Toggle(entry.info.id.clone()));
                }
                if !open {
                    if let Some(err) = inline_error {
                        ui.add(
                            egui::Label::new(RichText::new(err).size(11.5).color(theme::RED))
                                .wrap(),
                        );
                    }
                    return;
                }

                ui.add_space(4.0);
                if !entry.info.text.trim().is_empty()
                    && let Some(url) = linkified_label(
                        ui,
                        entry.info.text.trim(),
                        egui::FontId::proportional(11.5),
                        theme::TEXT_MUTED,
                    )
                {
                    action = Some(SideCardAction::OpenLink(url));
                }

                if !entry.info.output.is_empty() {
                    ui.add_space(6.0);
                    if let Some(md_act) = render_markdown(ui, &entry.info.output) {
                        match md_act {
                            MarkdownAction::CopyCode(code) => {
                                action = Some(SideCardAction::CopyCode(code));
                            }
                            MarkdownAction::OpenLink(url) => {
                                action = Some(SideCardAction::OpenLink(url));
                            }
                        }
                    }
                }

                if running {
                    ui.add_space(4.0);
                    ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                        let btn = ui.add_enabled(
                            !busy,
                            egui::Button::new(
                                RichText::new(if cancel_pending {
                                    "Stopping…"
                                } else {
                                    "Stop"
                                })
                                .size(11.5)
                                .color(theme::TEXT_PRIMARY),
                            )
                            .fill(theme::BG_ELEVATED)
                            .stroke(Stroke::new(1.0_f32, theme::BORDER))
                            .corner_radius(CornerRadius::same(theme::RADIUS_PILL)),
                        );
                        if btn.hovered() && !busy {
                            ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
                        }
                        if btn.clicked() {
                            action = Some(SideCardAction::Cancel(entry.info.id.clone()));
                        }
                    });
                } else {
                    if let Some(reason) = failure {
                        ui.add_space(3.0);
                        ui.add(
                            egui::Label::new(RichText::new(reason).size(11.5).color(theme::RED))
                                .wrap(),
                        );
                    }
                    if files > 0 {
                        ui.add_space(4.0);
                        let branch_label = if gone {
                            "discarded".to_string()
                        } else {
                            entry.info.branch.clone().unwrap_or_default()
                        };
                        ui.label(
                            RichText::new(format!(
                                "{files} {} changed · {branch_label}",
                                if files == 1 { "file" } else { "files" },
                            ))
                            .monospace()
                            .size(11.0)
                            .color(theme::TEXT_DIM),
                        );
                        if !gone {
                            ui.add_space(4.0);
                            ui.horizontal(|ui| {
                                ui.spacing_mut().item_spacing.x = 6.0;
                                if confirm_discard {
                                    ui.label(
                                        RichText::new("Discard this worktree?")
                                            .size(11.5)
                                            .color(theme::TEXT_MUTED),
                                    );
                                    let yes_btn = ui.add_enabled(
                                        !busy,
                                        egui::Button::new(
                                            RichText::new(if discard_pending {
                                                "Discarding…"
                                            } else {
                                                "Confirm"
                                            })
                                            .size(11.5)
                                            .color(theme::BG_BASE),
                                        )
                                        .fill(theme::RED)
                                        .stroke(Stroke::NONE)
                                        .corner_radius(CornerRadius::same(theme::RADIUS_PILL)),
                                    );
                                    if yes_btn.hovered() && !busy {
                                        ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
                                    }
                                    if yes_btn.clicked() {
                                        action = Some(SideCardAction::ConfirmDiscard(
                                            entry.info.id.clone(),
                                        ));
                                    }
                                    let keep_btn = ui.add_enabled(
                                        !busy,
                                        egui::Button::new(
                                            RichText::new("Cancel")
                                                .size(11.5)
                                                .color(theme::TEXT_BODY),
                                        )
                                        .fill(theme::BG_ELEVATED)
                                        .stroke(Stroke::new(1.0_f32, theme::BORDER))
                                        .corner_radius(CornerRadius::same(theme::RADIUS_PILL)),
                                    );
                                    if keep_btn.clicked() {
                                        action = Some(SideCardAction::CancelDiscard);
                                    }
                                } else {
                                    let diff_btn = ui.add_enabled(
                                        !busy,
                                        egui::Button::new(
                                            RichText::new("View diff")
                                                .size(11.5)
                                                .color(theme::TEXT_PRIMARY),
                                        )
                                        .fill(theme::BG_ELEVATED)
                                        .stroke(Stroke::new(1.0_f32, theme::BORDER))
                                        .corner_radius(CornerRadius::same(theme::RADIUS_PILL)),
                                    );
                                    if diff_btn.hovered() && !busy {
                                        ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
                                    }
                                    if diff_btn.clicked() {
                                        action =
                                            Some(SideCardAction::OpenDiff(entry.info.id.clone()));
                                    }
                                    let discard_btn = ui.add_enabled(
                                        !busy,
                                        egui::Button::new(
                                            RichText::new("Discard worktree")
                                                .size(11.5)
                                                .color(theme::TEXT_PRIMARY),
                                        )
                                        .fill(theme::BG_ELEVATED)
                                        .stroke(Stroke::new(1.0_f32, theme::BORDER))
                                        .corner_radius(CornerRadius::same(theme::RADIUS_PILL)),
                                    );
                                    if discard_btn.hovered() && !busy {
                                        ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
                                    }
                                    if discard_btn.clicked() {
                                        action = Some(SideCardAction::RequestDiscard(
                                            entry.info.id.clone(),
                                        ));
                                    }
                                }
                            });
                        }
                    }
                }

                if let Some(err) = inline_error {
                    ui.add_space(3.0);
                    ui.add(
                        egui::Label::new(RichText::new(err).size(11.5).color(theme::RED)).wrap(),
                    );
                }
            });
    });
    action
}

/// Compact overflow `⋯` trigger with a popup menu containing "Stop & send".
fn draw_send_options_menu(ui: &mut Ui, id: egui::Id, enabled: bool) -> bool {
    let open_id = id.with("open");
    let mut open = ui
        .ctx()
        .data(|d| d.get_temp::<bool>(open_id).unwrap_or(false));
    let (rect, resp) = ui.allocate_exact_size(vec2(26.0, 26.0), Sense::click());
    if resp.hovered() && enabled {
        ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
    }
    let p = ui.painter();
    if open || (resp.hovered() && enabled) {
        p.rect_filled(
            rect,
            CornerRadius::same(theme::RADIUS_PILL),
            theme::BG_ELEVATED,
        );
    }
    let dot_color = if !enabled {
        theme::TEXT_DIM
    } else if open || resp.hovered() {
        theme::TEXT_PRIMARY
    } else {
        theme::TEXT_MUTED
    };
    let cy = rect.center().y;
    for dx in [-5.0_f32, 0.0, 5.0] {
        p.circle_filled(pos2(rect.center().x + dx, cy), 1.4, dot_color);
    }
    let resp_hovered = resp.hovered();
    if enabled && resp.on_hover_text("More send options").clicked() {
        open = !open;
    }

    let mut stop_and_send = false;
    if open && enabled {
        let mut close = ui.input(|i| i.key_pressed(Key::Escape));
        let area_resp = egui::Area::new(id.with("popup"))
            .order(egui::Order::Foreground)
            .pivot(egui::Align2::RIGHT_BOTTOM)
            .fixed_pos(pos2(rect.right(), rect.top() - 4.0))
            .show(ui.ctx(), |ui| {
                egui::Frame::new()
                    .fill(theme::BG_SURFACE)
                    .stroke(Stroke::new(1.0_f32, theme::BORDER_STRONG))
                    .corner_radius(CornerRadius::same(theme::RADIUS_BOX))
                    .shadow(theme::modal_shadow())
                    .inner_margin(Margin::same(4))
                    .show(ui, |ui| {
                        let btn = ui.add(
                            egui::Button::new(
                                RichText::new("Stop & send")
                                    .size(12.0)
                                    .color(theme::TEXT_PRIMARY),
                            )
                            .fill(Color32::TRANSPARENT)
                            .stroke(Stroke::NONE)
                            .corner_radius(CornerRadius::same(theme::RADIUS_FIELD))
                            .min_size(vec2(124.0, 28.0)),
                        );
                        if btn.hovered() {
                            ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
                        }
                        if btn.clicked() {
                            stop_and_send = true;
                            close = true;
                        }
                    });
            });
        if ui.input(|i| i.pointer.any_click()) && !resp_hovered && !area_resp.response.hovered() {
            close = true;
        }
        if close {
            open = false;
        }
    } else if !enabled {
        open = false;
    }
    ui.ctx().data_mut(|d| {
        if open {
            d.insert_temp(open_id, true);
        } else {
            d.remove_temp::<bool>(open_id);
        }
    });
    stop_and_send
}

#[allow(clippy::too_many_arguments)]
fn draw_tool_call_card(
    ui: &mut Ui,
    tool: &ToolCallBlock,
    messages: &[ChatMessage],
    child_tools: &[(usize, usize)],
    tracked_in_panel: bool,
    show_all_details: bool,
    expanded_tools: &mut std::collections::HashSet<String>,
    time_secs: f64,
) -> Option<String> {
    let mut link = None;
    let open = show_all_details || expanded_tools.contains(&tool.id);
    let status_color = match tool.status {
        ToolStatus::Running => theme::AMBER,
        ToolStatus::Done => theme::EMERALD,
        ToolStatus::Error => theme::RED,
    };
    let preview = tool_card_preview(tool);

    let card_resp = egui::Frame::new()
        .fill(theme::BG_SUBTLE)
        .corner_radius(CornerRadius::same(if open {
            theme::RADIUS_CARD
        } else {
            theme::RADIUS_PILL
        }))
        .inner_margin(Margin::symmetric(11, 6))
        .show(ui, |ui| {
            ui.set_width(ui.available_width());
            let row = ui
                .horizontal(|ui| {
                    ui.spacing_mut().item_spacing.x = 7.0;
                    if open {
                        icons::draw_icon(ui, 12.0, theme::TEXT_MUTED, icons::paint_chevron_down);
                    } else {
                        icons::draw_icon(ui, 12.0, theme::TEXT_DIM, icons::paint_chevron_right);
                    }
                    match tool.status {
                        ToolStatus::Running if tracked_in_panel => {
                            // Single-spinner rule: activity panel owns the spinner while tracked.
                            icons::draw_icon(ui, 7.0, status_color, icons::paint_dot);
                        }
                        ToolStatus::Running => {
                            icons::draw_icon(ui, 12.0, status_color, |p, r, c| {
                                icons::paint_spinner_arc(p, r, c, time_secs)
                            });
                        }
                        ToolStatus::Done => {
                            icons::draw_icon(ui, 12.0, status_color, icons::paint_check);
                        }
                        ToolStatus::Error => {
                            icons::draw_icon(ui, 12.0, status_color, icons::paint_close);
                        }
                    }
                    ui.label(
                        RichText::new(&tool.name)
                            .monospace()
                            .size(12.0)
                            .color(theme::TEXT_BODY),
                    );
                    if tool.status == ToolStatus::Running && tracked_in_panel {
                        egui::Frame::new()
                            .fill(theme::BG_ELEVATED)
                            .corner_radius(CornerRadius::same(theme::RADIUS_PILL))
                            .inner_margin(Margin::symmetric(6, 1))
                            .show(ui, |ui| {
                                ui.label(
                                    RichText::new("active").size(10.0).color(theme::TEXT_MUTED),
                                );
                            });
                    }
                    if let Some(ref hint) = preview {
                        ui.add(
                            egui::Label::new(
                                RichText::new(hint)
                                    .monospace()
                                    .size(11.2)
                                    .color(theme::TEXT_DIM),
                            )
                            .truncate(),
                        );
                    }
                    if !child_tools.is_empty() {
                        let count = child_tools.len();
                        ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                            egui::Frame::new()
                                .fill(theme::BG_ELEVATED)
                                .corner_radius(CornerRadius::same(theme::RADIUS_PILL))
                                .inner_margin(Margin::symmetric(6, 1))
                                .show(ui, |ui| {
                                    ui.label(
                                        RichText::new(format!(
                                            "{count} {}",
                                            if count == 1 { "tool" } else { "tools" }
                                        ))
                                        .size(10.0)
                                        .color(theme::TEXT_DIM),
                                    );
                                });
                        });
                    }
                })
                .response
                .interact(Sense::click());
            if row.hovered() {
                ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
            }
            if row.clicked() {
                if expanded_tools.contains(&tool.id) {
                    expanded_tools.remove(&tool.id);
                } else {
                    expanded_tools.insert(tool.id.clone());
                }
            }
            if open && !child_tools.is_empty() {
                ui.add_space(6.0);
                egui::Frame::new()
                    .fill(theme::BG_CODE)
                    .corner_radius(CornerRadius::same(theme::RADIUS_BOX))
                    .inner_margin(Margin::symmetric(10, 7))
                    .show(ui, |ui| {
                        ui.set_width(ui.available_width());
                        for &(m_idx, t_idx) in child_tools {
                            let Some(child) = messages
                                .get(m_idx)
                                .and_then(|m| m.tool_calls.as_deref())
                                .and_then(|tools| tools.get(t_idx))
                            else {
                                continue;
                            };
                            let child_color = match child.status {
                                ToolStatus::Running => theme::TEXT_DIM,
                                ToolStatus::Done => theme::EMERALD,
                                ToolStatus::Error => theme::RED,
                            };
                            ui.horizontal(|ui| {
                                ui.spacing_mut().item_spacing.x = 6.0;
                                match child.status {
                                    ToolStatus::Running => {
                                        icons::draw_icon(ui, 6.0, child_color, icons::paint_dot);
                                    }
                                    ToolStatus::Done => {
                                        icons::draw_icon(ui, 10.0, child_color, icons::paint_check);
                                    }
                                    ToolStatus::Error => {
                                        icons::draw_icon(ui, 10.0, child_color, icons::paint_close);
                                    }
                                }
                                ui.label(
                                    RichText::new(&child.name)
                                        .monospace()
                                        .size(11.0)
                                        .color(theme::TEXT_BODY),
                                );
                                if let Some(hint) = tool_card_preview(child) {
                                    ui.add(
                                        egui::Label::new(
                                            RichText::new(hint)
                                                .monospace()
                                                .size(10.8)
                                                .color(theme::TEXT_DIM),
                                        )
                                        .truncate(),
                                    );
                                }
                            });
                        }
                    });
            }
            if open
                && let Some(ref out) = tool.output
                && !out.trim().is_empty()
            {
                ui.add_space(6.0);
                let clipped: String = out.lines().take(28).collect::<Vec<_>>().join("\n");
                egui::Frame::new()
                    .fill(theme::BG_CODE)
                    .corner_radius(CornerRadius::same(theme::RADIUS_BOX))
                    .inner_margin(Margin::symmetric(10, 8))
                    .show(ui, |ui| {
                        ui.set_width(ui.available_width());
                        link = linkified_label(
                            ui,
                            &clipped,
                            egui::FontId::monospace(11.5),
                            theme::TEXT_MUTED,
                        );
                    });
            }
        })
        .response;
    if !open {
        let click = card_resp.interact(Sense::click());
        if click.hovered() {
            ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
        }
        if click.clicked() {
            expanded_tools.insert(tool.id.clone());
        }
    }
    link
}

/// Char-index cursor of the composer `TextEdit` (end of text when unknown).
pub(crate) fn composer_cursor(ctx: &egui::Context, id: egui::Id, text: &str) -> usize {
    egui::text_edit::TextEditState::load(ctx, id)
        .and_then(|s| s.cursor.char_range())
        .map_or_else(|| text.chars().count(), |r| r.primary.index)
}

pub(crate) fn set_composer_cursor(ctx: &egui::Context, id: egui::Id, idx: usize) {
    let mut state = egui::text_edit::TextEditState::load(ctx, id).unwrap_or_default();
    state
        .cursor
        .set_char_range(Some(egui::text::CCursorRange::one(
            egui::text::CCursor::new(idx),
        )));
    state.store(ctx, id);
}

/// Feeds typed characters to the composer vim normal mode and hides them (and
/// text-mutating keys) from the `TextEdit`. Navigation keys, Ctrl/Cmd chords, Paste,
/// Cut and Enter-to-send (consumed earlier) are untouched.
fn composer_normal_input(ctx: &egui::Context, app: &mut TillrApp, id: egui::Id) {
    let mut chars = String::new();
    ctx.input_mut(|i| {
        i.events.retain(|ev| match ev {
            egui::Event::Text(t) => {
                chars.push_str(t);
                false
            }
            egui::Event::Paste(_) | egui::Event::Cut => {
                app.composer_vim.clear_pending();
                true
            }
            egui::Event::Ime(_) => false,
            egui::Event::Key {
                key: Key::Backspace | Key::Delete,
                modifiers,
                ..
            } => modifiers.command || modifiers.ctrl || modifiers.alt,
            egui::Event::Key {
                key: Key::Enter,
                modifiers,
                ..
            } => modifiers.command || modifiers.ctrl || modifiers.alt,
            _ => true,
        });
    });
    if chars.is_empty() {
        return;
    }
    let cursor = composer_cursor(ctx, id, &app.composer);
    let cursor = apply_composer_normal_chars(app, &chars, cursor);
    set_composer_cursor(ctx, id, cursor);
    ctx.request_repaint();
}

/// Runs typed characters through the composer vim normal mode.
fn apply_composer_normal_chars(app: &mut TillrApp, chars: &str, mut cursor: usize) -> usize {
    for c in chars.chars() {
        let (text, cur) = app.composer_vim.apply(c, &app.composer, cursor);
        app.composer = text;
        cursor = cur;
    }
    cursor
}

/// Width of the composer card: the full column, never narrower than 180px.
/// The New Chat button lives inside the card, so it no longer reserves width.
fn composer_card_width(col_w: f32) -> f32 {
    col_w.max(180.0)
}

/// Centered column width and left padding shared by composer and activity bottom panels.
fn composer_column_metrics(available_width: f32) -> (f32, f32) {
    let avail_w = (available_width - 10.0).max(240.0);
    let col_w = avail_w.min(MAX_CHAT_COL_W);
    let row_w = composer_card_width(col_w);
    let side_pad = ((avail_w - row_w) * 0.5).max(0.0);
    (row_w, side_pad)
}

pub(crate) fn draw_composer(app: &mut TillrApp, ui: &mut Ui) {
    let is_running = app
        .active_session
        .as_ref()
        .map(|s| s.status == SessionStatus::Running)
        .unwrap_or(false);

    // The controls row lives inside the card: launch controls on the home screen
    // (no session, none opening), session controls in an open chat.
    let show_home_controls = app.active_session.is_none() && !app.opening_session;
    let show_chat_controls = app.active_session.is_some();

    let (row_w, side_pad) = composer_column_metrics(ui.available_width());
    let card_w = row_w;

    ui.horizontal(|ui| {
        ui.spacing_mut().item_spacing.x = 0.0;
        if side_pad > 0.0 {
            ui.add_space(side_pad);
        }
        ui.allocate_ui_with_layout(
            vec2(row_w, 0.0),
            Layout::top_down(Align::LEFT),
            |ui| {
                ui.set_width(row_w);
                ui.set_max_width(row_w);

            if let Some(decision) = draw_approval_card(ui, &app.approvals) {
                app.answer_approval(decision);
            }
            if let Some(answer) = draw_question_card(ui, &mut app.questions) {
                app.answer_question(answer);
            }

            draw_handoff_banner(app, ui);

            // Usage-limit banner: offer to continue the chat with another subscription
            if !is_running
                && let Some(current) = app.active_session.as_ref().map(|s| s.agent)
                && app.last_reply_hit_usage_limit()
            {
                let mut handoff = false;
                egui::Frame::new()
                    .fill(theme::BG_SUBTLE)
                    .stroke(Stroke::new(1.0_f32, theme::BORDER))
                    .corner_radius(CornerRadius::same(theme::RADIUS_CARD))
                    .inner_margin(Margin::symmetric(12, 8))
                    .show(ui, |ui| {
                        ui.set_width(ui.available_width());
                        ui.horizontal(|ui| {
                            ui.spacing_mut().item_spacing.x = 8.0;
                            ui.label(
                                RichText::new(format!(
                                    "{} seems to be out of credits. Continue this chat with another subscription?",
                                    current.label()
                                ))
                                .size(12.0)
                                .color(theme::TEXT_BODY),
                            );
                            ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                                let btn = ui.add(
                                    egui::Button::new(
                                        RichText::new("Continue with another subscription")
                                            .size(12.0)
                                            .color(theme::TEXT_PRIMARY),
                                    )
                                    .fill(theme::ACCENT_SOFT)
                                    .corner_radius(CornerRadius::same(theme::RADIUS_PILL)),
                                );
                                if btn.hovered() {
                                    ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
                                }
                                if btn.clicked() {
                                    handoff = true;
                                }
                            });
                        });
                    });
                ui.add_space(6.0);
                if handoff {
                    app.open_handoff_modal(HandoffContextMode::Quick);
                }
            }

            // Interrupted-turn notice: the agent stopped before finishing, offer to carry on
            if !is_running
                && !app.opening_session
                && let Some(reason) = app.interrupted.as_ref().map(|i| i.reason)
            {
                let mut resume = false;
                egui::Frame::new()
                    .fill(theme::BG_SUBTLE)
                    .stroke(Stroke::new(1.0_f32, theme::BORDER))
                    .corner_radius(CornerRadius::same(theme::RADIUS_CARD))
                    .inner_margin(Margin::symmetric(12, 8))
                    .show(ui, |ui| {
                        ui.set_width(ui.available_width());
                        ui.horizontal(|ui| {
                            ui.spacing_mut().item_spacing.x = 8.0;
                            ui.vertical(|ui| {
                                ui.spacing_mut().item_spacing.y = 1.0;
                                ui.horizontal(|ui| {
                                    ui.spacing_mut().item_spacing.x = 6.0;
                                    theme::status_dot(ui, theme::AMBER);
                                    ui.label(
                                        RichText::new("Session interrupted")
                                            .size(12.0)
                                            .strong()
                                            .color(theme::TEXT_PRIMARY),
                                    );
                                });
                                ui.label(
                                    RichText::new(reason.explanation())
                                        .size(12.0)
                                        .color(theme::TEXT_BODY),
                                );
                            });
                            ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                                let btn = ui.add(
                                    egui::Button::new(
                                        RichText::new("Resume")
                                            .size(12.0)
                                            .color(theme::TEXT_PRIMARY),
                                    )
                                    .fill(theme::ACCENT_SOFT)
                                    .corner_radius(CornerRadius::same(theme::RADIUS_PILL)),
                                );
                                if btn.hovered() {
                                    ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
                                }
                                if btn.clicked() {
                                    resume = true;
                                }
                            });
                        });
                    });
                ui.add_space(6.0);
                if resume {
                    app.resume_interrupted();
                }
            }

            // Side agent notice (e.g. fell back to queue or outdated daemon)
            if let Some(notice) = app.side_notice.clone() {
                let mut dismiss = false;
                egui::Frame::new()
                    .fill(theme::BG_SUBTLE)
                    .stroke(Stroke::new(1.0_f32, theme::BORDER_STRONG))
                    .corner_radius(CornerRadius::same(theme::RADIUS_BOX))
                    .inner_margin(Margin::symmetric(12, 6))
                    .show(ui, |ui| {
                        ui.set_width(ui.available_width());
                        ui.horizontal(|ui| {
                            ui.add(
                                egui::Label::new(
                                    RichText::new(&notice)
                                        .size(11.5)
                                        .color(theme::TEXT_BODY),
                                )
                                .wrap(),
                            );
                            ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                                if icons::icon_button(
                                    ui,
                                    18.0,
                                    theme::BG_ELEVATED,
                                    "Dismiss",
                                    icons::paint_close,
                                    theme::TEXT_DIM,
                                    theme::TEXT_PRIMARY,
                                )
                                .clicked()
                                {
                                    dismiss = true;
                                }
                            });
                        });
                    });
                if dismiss {
                    app.side_notice = None;
                }
                ui.add_space(6.0);
            }

            // Queued messages banner (when user sends while agent is running)
            if !app.queued_messages.is_empty() {
                let mut remove_q_idx = None;
                let mut send_side_q_id: Option<String> = None;
                let mut stop_send_q_id: Option<String> = None;
                egui::Frame::new()
                    .fill(theme::BG_SUBTLE)
                    .stroke(Stroke::new(1.0_f32, theme::BORDER_STRONG))
                    .corner_radius(CornerRadius::same(theme::RADIUS_CARD))
                    .inner_margin(Margin::symmetric(12, 8))
                    .show(ui, |ui| {
                        ui.set_width(ui.available_width());
                        ui.horizontal(|ui| {
                            ui.spacing_mut().item_spacing.x = 8.0;
                            ui.label(
                                RichText::new(format!("Queued ({})", app.queued_messages.len()))
                                    .size(11.5)
                                    .strong()
                                    .color(theme::AMBER),
                            );
                            ui.label(
                                RichText::new("Ctrl+Enter runs the next item in parallel")
                                    .size(11.0)
                                    .color(theme::TEXT_DIM),
                            );
                        });
                        ui.add_space(4.0);
                        for (idx, q) in app.queued_messages.iter().enumerate() {
                            let is_pending = q.id.starts_with("pending-")
                                || app.queued_sending.contains(&q.id);
                            ui.horizontal(|ui| {
                                ui.spacing_mut().item_spacing.x = 6.0;
                                let preview = if q.text.trim().is_empty() {
                                    format!("[{} image(s)]", q.images.len())
                                } else {
                                    let single_line = q.text.replace('\n', " ");
                                    let clipped: String = single_line.chars().take(90).collect();
                                    if single_line.chars().count() > 90 {
                                        format!("{clipped}...")
                                    } else {
                                        clipped
                                    }
                                };
                                ui.add(
                                    egui::Label::new(
                                        RichText::new(format!("{}. {}", idx + 1, preview))
                                            .size(12.0)
                                            .color(theme::TEXT_BODY),
                                    )
                                    .truncate(),
                                );
                                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                                    ui.add_enabled_ui(!is_pending, |ui| {
                                        if icons::icon_button(
                                            ui,
                                            18.0,
                                            theme::BG_ELEVATED,
                                            "Remove from queue (restores to input if empty)",
                                            icons::paint_close,
                                            theme::TEXT_DIM,
                                            theme::RED,
                                        )
                                        .clicked()
                                        {
                                            remove_q_idx = Some(idx);
                                        }
                                    });
                                    if draw_send_options_menu(
                                        ui,
                                        ui.make_persistent_id(("queued_send_menu", &q.id)),
                                        !is_pending,
                                    ) {
                                        stop_send_q_id = Some(q.id.clone());
                                    }
                                    let send_btn = ui
                                        .add_enabled(
                                            !is_pending,
                                            egui::Button::new(
                                                RichText::new("⚡ Send now")
                                                    .size(11.0)
                                                    .strong()
                                                    .color(if is_pending {
                                                        theme::TEXT_DIM
                                                    } else {
                                                        theme::ACCENT
                                                    }),
                                            )
                                            .fill(theme::ACCENT_SOFT)
                                            .stroke(Stroke::new(1.0_f32, theme::ACCENT))
                                            .corner_radius(CornerRadius::same(theme::RADIUS_PILL)),
                                        )
                                        .on_hover_text(
                                            "Run this queued message in a parallel agent",
                                        );
                                    if send_btn.hovered() && !is_pending {
                                        ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
                                    }
                                    if send_btn.clicked() {
                                        send_side_q_id = Some(q.id.clone());
                                    }
                                });
                            });
                        }
                    });
                if let Some(idx) = remove_q_idx {
                    app.remove_queued_message(idx);
                }
                if let Some(id) = send_side_q_id {
                    app.send_queued_side(&id);
                }
                if let Some(id) = stop_send_q_id {
                    app.interrupt_and_send_queued(&id);
                }
                ui.add_space(6.0);
            }

            // Pending image previews (thumbnail + remove button)
            if !app.pending_images.is_empty() {
                let ctx_clone = ui.ctx().clone();
                let to_load: Vec<(String, String)> = app
                    .pending_images
                    .iter()
                    .enumerate()
                    .filter_map(|(idx, (img, bytes_len))| {
                        let key = format!("pending:{}:{}:{}", idx, img.name, bytes_len);
                        if app.image_textures.contains_key(&key) {
                            None
                        } else {
                            Some((key, img.data_base64.clone()))
                        }
                    })
                    .collect();
                for (key, b64) in to_load {
                    app.get_or_load_image_texture(&ctx_clone, &key, || {
                        crate::state::decode_base64_bytes(&b64)
                    });
                }

                let mut remove_idx = None;
                ui.with_layout(Layout::left_to_right(Align::TOP).with_main_wrap(true), |ui| {
                    ui.spacing_mut().item_spacing = vec2(8.0, 6.0);
                    for (idx, (img, bytes_len)) in app.pending_images.iter().enumerate() {
                        let kb = (*bytes_len as f64 / 1024.0).max(0.1);
                        let key = format!("pending:{}:{}:{}", idx, img.name, bytes_len);
                        egui::Frame::new()
                            .fill(theme::BG_ELEVATED)
                            .stroke(Stroke::new(1.0_f32, theme::BORDER_STRONG))
                            .corner_radius(CornerRadius::same(theme::RADIUS_BOX))
                            .inner_margin(Margin::symmetric(8, 5))
                            .show(ui, |ui| {
                                ui.allocate_ui_with_layout(
                                    vec2(0.0, 36.0),
                                    Layout::left_to_right(Align::Center),
                                    |ui| {
                                        ui.spacing_mut().item_spacing.x = 7.0;
                                        ui.allocate_ui_with_layout(
                                            vec2(36.0, 36.0),
                                            Layout::centered_and_justified(
                                                egui::Direction::LeftToRight,
                                            ),
                                            |ui| {
                                                if let Some(Some(tex)) = app.image_textures.get(&key)
                                                {
                                                    ui.add(
                                                        egui::Image::from_texture(tex)
                                                            .max_size(vec2(36.0, 36.0))
                                                            .corner_radius(CornerRadius::same(theme::RADIUS_BOX)),
                                                    );
                                                } else {
                                                    icons::draw_icon(
                                                        ui,
                                                        14.0,
                                                        theme::CLAUDE,
                                                        icons::paint_paperclip,
                                                    );
                                                }
                                            },
                                        );
                                        ui.label(
                                            RichText::new(format!("{} ({:.0}KB)", img.name, kb))
                                                .size(11.5)
                                                .color(theme::TEXT_PRIMARY),
                                        );
                                        if icons::icon_button(
                                            ui,
                                            16.0,
                                            theme::BG_SURFACE,
                                            "Remove (Ctrl+X)",
                                            icons::paint_close,
                                            theme::TEXT_MUTED,
                                            theme::RED,
                                        )
                                        .clicked()
                                        {
                                            remove_idx = Some(idx);
                                        }
                                    },
                                );
                            });
                    }
                });
                if let Some(idx) = remove_idx {
                    app.pending_images.remove(idx);
                }
                ui.add_space(6.0);
            }

            draw_browser_bar(app, ui);
            crate::schedules_ui::draw_depleted_quota_chip(app, ui);

            const MAX_COMPOSER_H: f32 = 160.0;
            let composer_id = ui.make_persistent_id("tillr_composer_input");
            crate::dictation_ui::tick(app, ui.ctx(), composer_id);
            crate::dictation_ui::draw_notice(app, ui);
            let composer_row_h_id = ui.make_persistent_id("tillr_composer_row_h");
            ui.ctx().data_mut(|d| d.insert_temp(egui::Id::new("tillr_composer_id"), composer_id));
            let has_focus = ui.memory(|m| m.has_focus(composer_id));
            if has_focus && !app.unfocus_composer {
                app.focus = Focus::Composer;
            }
            let prev_row_h = ui
                .ctx()
                .data(|d| d.get_temp::<f32>(composer_row_h_id))
                .unwrap_or(34.0)
                .clamp(34.0, MAX_COMPOSER_H);

            ui.with_layout(Layout::left_to_right(Align::TOP), |ui| {
                ui.spacing_mut().item_spacing.x = 0.0;

                // Sleek floating composer card (Tillr APK rounded-3xl pill)
                ui.allocate_ui_with_layout(
                    vec2(card_w, 0.0),
                    Layout::top_down(Align::LEFT),
                    |ui| {
                        ui.set_width(card_w);
                        ui.set_max_width(card_w);
                        egui::Frame::new()
                            .fill(theme::BG_SURFACE)
                            .stroke(Stroke::new(1.0_f32, theme::BORDER_STRONG))
                            .corner_radius(CornerRadius::same(theme::RADIUS_CARD))
                            .inner_margin(Margin::symmetric(12, 8))
                            .show(ui, |ui| {
                                let mut actual_input_h = 34.0_f32;
                                let row_align = if prev_row_h <= 36.0 {
                                    Align::Center
                                } else {
                                    Align::BOTTOM
                                };
                                ui.allocate_ui_with_layout(
                                    vec2(ui.available_width(), prev_row_h),
                                    Layout::left_to_right(row_align),
                                    |ui| {
                                        ui.spacing_mut().item_spacing.x = 8.0;
                                        if crate::dictation_ui::draw_active_row(app, ui) {
                                            return;
                                        }

                                        // Attach button, left of the input (Ctrl+V and drag & drop also work).
                                        if icons::icon_button(
                                            ui,
                                            28.0,
                                            theme::BG_ELEVATED,
                                            "Attach image (Ctrl+V or drag & drop)",
                                            icons::paint_plus,
                                            theme::TEXT_MUTED,
                                            theme::TEXT_PRIMARY,
                                        )
                                        .clicked()
                                        {
                                            app.pick_images_dialog();
                                        }

                                        // Auto-growing multiline input:
                                        // - Enter sends (or queues while agent is running)
                                        // - Ctrl+Enter sends in a parallel agent while running (normal send when idle)
                                        // - Shift+Enter or Alt+Enter inserts newline
                                        // Slash-command autocomplete (keys are consumed before the
                                        // text edit and the send logic see them).
                                        if !app.connection.settings.vim_mode {
                                            app.composer_vim.enter_insert();
                                        }
                                        if has_focus && app.composer_vim.is_normal() {
                                            composer_normal_input(ui.ctx(), app, composer_id);
                                        }
                                        let slash = slash_prepare(ui.ctx(), app, has_focus);
                                        if has_focus {
                                            // Tab never leaves the prompt nor inserts a tab.
                                            ui.input_mut(|i| {
                                                i.events.retain(|e| {
                                                    !matches!(
                                                        e,
                                                        egui::Event::Key { key: Key::Tab, .. }
                                                    )
                                                })
                                            });
                                        }
                                        let ctrl_enter = ui.input(|i| {
                                            i.key_pressed(Key::Enter) && i.modifiers.command
                                        });
                                        let enter_send = ui.input(|i| {
                                            i.key_pressed(Key::Enter)
                                                && !i.modifiers.shift
                                                && !i.modifiers.alt
                                                && !i.modifiers.command
                                        });
                                        let has_draft = !app.composer.trim().is_empty()
                                            || !app.pending_images.is_empty();
                                        let desired_rows =
                                            app.composer.lines().count().clamp(1, 6);
                                        let mic_w = if crate::dictation::SUPPORTED {
                                            42.0
                                        } else {
                                            0.0
                                        };
                                        let right_controls_w = mic_w
                                            + if is_running && has_draft { 286.0 } else { 84.0 };
                                        let input_w =
                                            (ui.available_width() - right_controls_w).max(80.0);

                                        let should_send_side = is_running
                                            && ctrl_enter
                                            && app.modal.is_none()
                                            && app.active_session.is_some()
                                            && (has_focus || !app.queued_messages.is_empty());
                                        let should_send = has_focus
                                            && (enter_send || (!is_running && ctrl_enter))
                                            && !should_send_side
                                            && app.modal.is_none();
                                        if should_send_side || (should_send && ctrl_enter) {
                                            ui.input_mut(|i| {
                                                i.consume_key(
                                                    egui::Modifiers::COMMAND,
                                                    Key::Enter,
                                                );
                                            });
                                        } else if should_send {
                                            ui.input_mut(|i| {
                                                i.consume_key(egui::Modifiers::NONE, Key::Enter);
                                            });
                                        }

                                        let hint = if is_running {
                                            "Queue message... (Enter queue · Ctrl+Enter parallel)"
                                                .to_string()
                                        } else if app.active_session.is_some() {
                                            "Message agent...".to_string()
                                        } else {
                                            let cwd = app.active_cwd();
                                            let folder = std::path::Path::new(&cwd)
                                                .file_name()
                                                .and_then(|n| n.to_str())
                                                .filter(|n| !n.is_empty())
                                                .unwrap_or(&cwd);
                                            format!(
                                                "Message {} in {}...",
                                                app.home_agent.label(),
                                                folder
                                            )
                                        };
                                        let is_single_line =
                                            desired_rows <= 1 && prev_row_h <= 36.0;
                                        let input_h = if is_single_line {
                                            prev_row_h
                                        } else if desired_rows == 1 {
                                            20.0
                                        } else {
                                            ((desired_rows as f32) * 20.0 + 4.0)
                                                .min(MAX_COMPOSER_H)
                                        };
                                        // Center a single line with margins: with
                                        // `vertical_align` egui hit-tests the pointer
                                        // against the top of the box, breaking mouse
                                        // selection.
                                        let pad_y = if is_single_line {
                                            let font = egui::FontSelection::default()
                                                .resolve(ui.style());
                                            let row_h = ui.fonts(|f| f.row_height(&font));
                                            ((input_h - row_h) * 0.5).max(2.0) as i8
                                        } else {
                                            2
                                        };
                                        let mut resp_opt = None;
                                        ui.allocate_ui_with_layout(
                                            Vec2::new(input_w, prev_row_h),
                                            Layout::top_down(Align::LEFT),
                                            |ui| {
                                                ScrollArea::vertical()
                                                    .id_salt("tillr_composer_scroll")
                                                    .min_scrolled_height(0.0)
                                                    .max_height(MAX_COMPOSER_H)
                                                    .max_width(input_w)
                                                    .auto_shrink([false, true])
                                                    .show(ui, |ui| {
                                                        let inner_w = ui.available_width();
                                                        let resp = ui.add_sized(
                                                            Vec2::new(inner_w, input_h),
                                                            TextEdit::multiline(&mut app.composer)
                                                                .id(composer_id)
                                                                .frame(false)
                                                                .margin(Margin::symmetric(4, pad_y))
                                                                .hint_text(
                                                                    RichText::new(hint).color(
                                                                        theme::TEXT_DIM,
                                                                    ),
                                                                )
                                                                .desired_rows(desired_rows),
                                                        );
                                                        actual_input_h =
                                                            resp.rect.height().min(MAX_COMPOSER_H);
                                                        resp_opt = Some(resp);
                                                    });
                                            },
                                        );
                                        let input_rect = resp_opt.as_ref().map(|r| r.rect);
                                        if let Some(resp) = resp_opt {
                                            if resp.clicked() {
                                                app.composer_vim.enter_insert();
                                            }
                                            if app.focus_composer {
                                                resp.request_focus();
                                                app.focus = Focus::Composer;
                                                app.composer_vim.enter_insert();
                                                app.focus_composer = false;
                                            }
                                            if app.composer_cursor_to_end {
                                                if let Some(mut state) =
                                                    egui::text_edit::TextEditState::load(
                                                        ui.ctx(),
                                                        resp.id,
                                                    )
                                                {
                                                    let end = egui::text::CCursor::new(
                                                        app.composer.chars().count(),
                                                    );
                                                    state.cursor.set_char_range(Some(
                                                        egui::text::CCursorRange::one(end),
                                                    ));
                                                    state.store(ui.ctx(), resp.id);
                                                }
                                                app.composer_cursor_to_end = false;
                                            }
                                            if app.unfocus_composer {
                                                resp.surrender_focus();
                                                app.unfocus_composer = false;
                                            }
                                            if resp.has_focus() {
                                                // Must run after the TextEdit is shown: it resets the
                                                // focus filter (escape: false) every frame. Keeping Esc
                                                // here lets `handle_keyboard` decide what Esc does.
                                                ui.memory_mut(|m| {
                                                    m.set_focus_lock_filter(
                                                        composer_id,
                                                        egui::EventFilter {
                                                            tab: true,
                                                            horizontal_arrows: true,
                                                            vertical_arrows: true,
                                                            escape: true,
                                                        },
                                                    )
                                                });
                                            }
                                        }

                                        if slash.open
                                            && let Some(r) = input_rect
                                        {
                                            slash_popup(ui.ctx(), app, &slash, r, card_w);
                                        }

                                        if should_send_side && !app.opening_session {
                                            app.send_side_now();
                                        } else if should_send && !app.opening_session {
                                            app.send_composer();
                                        }

                                        // When running with a draft, show Queue, ⚡ Send now (parallel),
                                        // and overflow ⋯ (Stop & send) next to Stop.
                                        if is_running && has_draft {
                                            let q_btn = ui
                                                .add(
                                                    egui::Button::new(
                                                        RichText::new("Queue")
                                                            .size(11.5)
                                                            .color(theme::TEXT_BODY),
                                                    )
                                                    .fill(theme::BG_ELEVATED)
                                                    .stroke(Stroke::new(1.0_f32, theme::BORDER))
                                                    .corner_radius(CornerRadius::same(
                                                        theme::RADIUS_PILL,
                                                    ))
                                                    .min_size(vec2(52.0, 32.0)),
                                                )
                                                .on_hover_text("Queue message for next turn (Enter)");
                                            if q_btn.hovered() {
                                                ui.ctx().set_cursor_icon(
                                                    egui::CursorIcon::PointingHand,
                                                );
                                            }
                                            if q_btn.clicked() {
                                                app.send_composer();
                                            }

                                            let side_btn = ui
                                                .add(
                                                    egui::Button::new(
                                                        RichText::new("⚡ Send now")
                                                            .size(11.5)
                                                            .strong()
                                                            .color(theme::BG_BASE),
                                                    )
                                                    .fill(theme::ACCENT)
                                                    .stroke(Stroke::NONE)
                                                    .corner_radius(CornerRadius::same(
                                                        theme::RADIUS_PILL,
                                                    ))
                                                    .min_size(vec2(88.0, 32.0)),
                                                )
                                                .on_hover_text(
                                                    "Send in a parallel agent without stopping the current turn (Ctrl+Enter)",
                                                );
                                            if side_btn.hovered() {
                                                ui.ctx().set_cursor_icon(
                                                    egui::CursorIcon::PointingHand,
                                                );
                                            }
                                            if side_btn.clicked() {
                                                app.send_side_now();
                                            }

                                            if draw_send_options_menu(
                                                ui,
                                                ui.make_persistent_id("composer_send_options"),
                                                true,
                                            ) {
                                                app.interrupt_and_send_now();
                                            }
                                        }

                                        crate::dictation_ui::draw_mic_button(app, ui);
                                        crate::schedules_ui::draw_composer_clock_button(app, ui);

                                        // Rounded-square vector Send / Stop button
                                        let (btn_rect, btn_resp) = ui.allocate_exact_size(
                                            Vec2::splat(34.0),
                                            Sense::click(),
                                        );
                                        if is_running {
                                            if btn_resp.hovered() {
                                                ui.ctx().set_cursor_icon(
                                                    egui::CursorIcon::PointingHand,
                                                );
                                            }
                                            let p = ui.painter();
                                            p.rect_filled(
                                                btn_rect,
                                                CornerRadius::same(theme::RADIUS_PILL),
                                                theme::RED,
                                            );
                                            icons::paint_stop_square(
                                                p,
                                                btn_rect.shrink(9.0),
                                                theme::BG_BASE,
                                            );
                                            if btn_resp.on_hover_text("Stop turn (Alt+X)").clicked() {
                                                app.cancel_active_turn();
                                            }
                                        } else {
                                            let can_send = !app.opening_session && has_draft;
                                            if can_send && btn_resp.hovered() {
                                                ui.ctx().set_cursor_icon(
                                                    egui::CursorIcon::PointingHand,
                                                );
                                            }
                                            let p = ui.painter();
                                            p.rect_filled(
                                                btn_rect,
                                                CornerRadius::same(theme::RADIUS_PILL),
                                                if can_send {
                                                    if btn_resp.hovered() {
                                                        theme::ACCENT_HOVER
                                                    } else {
                                                        theme::ACCENT
                                                    }
                                                } else {
                                                    theme::BG_ELEVATED
                                                },
                                            );
                                            icons::paint_send_arrow(
                                                p,
                                                btn_rect.shrink(8.0),
                                                if can_send {
                                                    theme::BG_BASE
                                                } else {
                                                    theme::TEXT_DIM
                                                },
                                            );
                                            if can_send
                                                && btn_resp
                                                    .on_hover_text("Send (Enter)")
                                                    .clicked()
                                            {
                                                app.send_composer();
                                            }
                                        }
                                    },
                                );
                                if show_home_controls || show_chat_controls {
                                    ui.add_space(4.0);
                                    draw_composer_controls(app, ui, show_chat_controls);
                                }
                                let next_row_h = actual_input_h.clamp(34.0, MAX_COMPOSER_H);
                                if (next_row_h - prev_row_h).abs() > 0.5 {
                                    ui.ctx().data_mut(|d| {
                                        d.insert_temp(composer_row_h_id, next_row_h);
                                    });
                                    ui.ctx().request_repaint();
                                }
                            });
                    },
                );
            });
        },
        );
    });
}

fn slash_id() -> egui::Id {
    egui::Id::new("tillr_slash_popup")
}

/// Per-frame state of the slash autocomplete.
struct SlashFrame {
    open: bool,
    entries: Vec<crate::slash::SlashEntry>,
    selected: usize,
}

/// Computes the slash popup state for this frame and handles its keys (Up/Down move,
/// Tab completes, Enter runs, Esc dismisses). Must run before the composer text edit.
fn slash_prepare(ctx: &egui::Context, app: &mut TillrApp, has_focus: bool) -> SlashFrame {
    let id = slash_id();
    let hovered = ctx.data(|d| d.get_temp::<bool>(id.with("hover")).unwrap_or(false));
    let stored_dismissed: Option<String> = ctx.data(|d| d.get_temp(id.with("dismissed")));
    let last_text: Option<String> = ctx.data(|d| d.get_temp(id.with("last_text")));
    let dismissed =
        crate::slash::next_dismissed(stored_dismissed, last_text.as_deref(), &app.composer);
    let mut selected = ctx.data(|d| d.get_temp::<usize>(id.with("sel")).unwrap_or(0));
    if last_text.as_deref() != Some(app.composer.as_str()) {
        selected = 0;
        ctx.data_mut(|d| {
            d.insert_temp(id.with("last_text"), app.composer.clone());
            d.insert_temp(id.with("moved"), false);
            match &dismissed {
                Some(s) => d.insert_temp(id.with("dismissed"), s.clone()),
                None => {
                    d.remove_temp::<String>(id.with("dismissed"));
                }
            }
        });
    }
    let agent = app
        .active_session
        .as_ref()
        .map_or(app.home_agent, |s| s.agent);
    let entries = if (has_focus || hovered) && app.modal.is_none() {
        crate::slash::visible_entries(Some(agent), &app.composer, dismissed.as_deref())
    } else {
        Vec::new()
    };
    let open = !entries.is_empty();
    ctx.data_mut(|d| d.insert_temp(id.with("open"), open));
    if !open {
        return SlashFrame {
            open,
            entries,
            selected: 0,
        };
    }
    let last = entries.len() - 1;
    selected = selected.min(last);
    let mut moved = ctx.data(|d| d.get_temp::<bool>(id.with("moved")).unwrap_or(false));
    let (mut run, mut complete, mut dismiss) = (false, false, false);
    // Only plain keys: Shift/Alt+Enter stay newline, Shift+Tab never completes.
    ctx.input_mut(|i| {
        if !i.modifiers.is_none() {
            return;
        }
        if has_focus {
            dismiss = i.consume_key(egui::Modifiers::NONE, Key::Escape);
            if i.consume_key(egui::Modifiers::NONE, Key::ArrowDown) {
                selected = (selected + 1).min(last);
                moved = true;
            }
            if i.consume_key(egui::Modifiers::NONE, Key::ArrowUp) {
                selected = selected.saturating_sub(1);
                moved = true;
            }
            complete = i.consume_key(egui::Modifiers::NONE, Key::Tab);
            // Enter is only taken over for exact/prefix matches; otherwise it sends the text.
            if crate::slash::enter_takes_over(&entries[selected], &app.composer, moved) {
                run = i.consume_key(egui::Modifiers::NONE, Key::Enter);
            }
        }
    });
    if dismiss {
        ctx.data_mut(|d| {
            d.insert_temp(id.with("dismissed"), app.composer.clone());
            d.insert_temp(id.with("open"), false);
        });
        return SlashFrame {
            open: false,
            entries,
            selected,
        };
    }
    if complete {
        app.composer = entries[selected].label.clone();
        app.composer_cursor_to_end = true;
        selected = 0;
    } else if run {
        let entry = entries[selected].clone();
        ctx.data_mut(|d| d.insert_temp(id.with("sel"), 0usize));
        run_slash_entry(ctx, app, &entry);
        return SlashFrame {
            open: false,
            entries: Vec::new(),
            selected: 0,
        };
    }
    ctx.data_mut(|d| {
        d.insert_temp(id.with("sel"), selected);
        d.insert_temp(id.with("moved"), moved);
    });
    SlashFrame {
        open,
        entries,
        selected,
    }
}

/// Draws the autocomplete popup above the composer input and runs a clicked entry.
fn slash_popup(
    ctx: &egui::Context,
    app: &mut TillrApp,
    slash: &SlashFrame,
    input_rect: egui::Rect,
    card_w: f32,
) {
    let id = slash_id();
    let mut clicked: Option<usize> = None;
    let width = (card_w - 24.0).clamp(240.0, 520.0);
    let area = egui::Area::new(id.with("area"))
        .order(egui::Order::Foreground)
        .pivot(egui::Align2::LEFT_BOTTOM)
        .fixed_pos(egui::pos2(
            input_rect.left() - 36.0,
            input_rect.top() - 14.0,
        ))
        .show(ctx, |ui| {
            let label_font = egui::FontId::monospace(13.0);
            let desc_font = egui::FontId::proportional(12.0);
            // Commands sit in a fixed column so descriptions line up.
            let label_col = ctx.fonts(|f| {
                slash
                    .entries
                    .iter()
                    .map(|e| {
                        f.layout_no_wrap(e.label.clone(), label_font.clone(), theme::TEXT_PRIMARY)
                            .size()
                            .x
                    })
                    .fold(0.0_f32, f32::max)
            });
            let label_col = (label_col + 20.0).min(width * 0.45);
            egui::Frame::new()
                .fill(theme::BG_SURFACE)
                .stroke(Stroke::new(1.0_f32, theme::BORDER_STRONG))
                .corner_radius(CornerRadius::same(theme::RADIUS_BOX))
                .shadow(theme::modal_shadow())
                .inner_margin(Margin::same(6))
                .show(ui, |ui| {
                    ui.set_width(width);
                    ui.spacing_mut().item_spacing.y = 2.0;
                    // Explicit height: the Area remembers its previous size, so don't
                    // rely on auto-shrink after the list was filtered down.
                    let list_h = crate::slash::popup_list_height(slash.entries.len());
                    ScrollArea::vertical()
                        .id_salt("tillr_slash_scroll")
                        .min_scrolled_height(list_h)
                        .max_height(list_h)
                        .auto_shrink([false, false])
                        .show(ui, |ui| {
                            for (i, e) in slash.entries.iter().enumerate() {
                                let sel = i == slash.selected;
                                let (rect, resp) = ui.allocate_exact_size(
                                    vec2(ui.available_width(), 30.0),
                                    Sense::click(),
                                );
                                if sel || resp.hovered() {
                                    ui.painter().rect_filled(
                                        rect,
                                        CornerRadius::same(theme::RADIUS_FIELD),
                                        theme::row_fill(sel, resp.hovered()),
                                    );
                                }
                                if sel {
                                    ui.scroll_to_rect(rect, None);
                                }
                                if resp.hovered() {
                                    ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
                                }
                                let painter = ui.painter().with_clip_rect(rect);
                                let pad = 10.0;
                                let label_job = egui::text::LayoutJob {
                                    wrap: egui::text::TextWrapping::truncate_at_width(
                                        label_col - pad - 8.0,
                                    ),
                                    ..egui::text::LayoutJob::simple_singleline(
                                        e.label.clone(),
                                        label_font.clone(),
                                        if sel {
                                            theme::TEXT_PRIMARY
                                        } else {
                                            theme::TEXT_BODY
                                        },
                                    )
                                };
                                let galley = ui.fonts(|f| f.layout_job(label_job));
                                painter.galley(
                                    pos2(
                                        rect.left() + pad,
                                        rect.center().y - galley.size().y * 0.5,
                                    ),
                                    galley,
                                    theme::TEXT_BODY,
                                );
                                let desc_x = rect.left() + label_col;
                                let desc_w = (rect.right() - pad - desc_x).max(0.0);
                                let desc_job = egui::text::LayoutJob {
                                    wrap: egui::text::TextWrapping::truncate_at_width(desc_w),
                                    ..egui::text::LayoutJob::simple_singleline(
                                        e.description.to_owned(),
                                        desc_font.clone(),
                                        if sel {
                                            theme::TEXT_MUTED
                                        } else {
                                            theme::TEXT_DIM
                                        },
                                    )
                                };
                                let galley = ui.fonts(|f| f.layout_job(desc_job));
                                painter.galley(
                                    pos2(desc_x, rect.center().y - galley.size().y * 0.5),
                                    galley,
                                    theme::TEXT_DIM,
                                );
                                if resp.clicked() {
                                    clicked = Some(i);
                                }
                            }
                        });
                });
        });
    let hovered = ctx
        .pointer_hover_pos()
        .is_some_and(|p| area.response.rect.contains(p));
    ctx.data_mut(|d| d.insert_temp(id.with("hover"), hovered));
    if let Some(i) = clicked {
        ctx.data_mut(|d| d.insert_temp(id.with("sel"), 0usize));
        run_slash_entry(ctx, app, &slash.entries[i]);
    }
}

/// Runs a slash entry: Tillr commands act on the app, agent commands send or insert.
fn run_slash_entry(ctx: &egui::Context, app: &mut TillrApp, entry: &crate::slash::SlashEntry) {
    app.composer.clear();
    match entry.action {
        crate::slash::SlashAction::Tillr(cmd) => run_tillr_command(app, cmd),
        crate::slash::SlashAction::Agent(cmd) => app.run_quick_command(cmd),
    }
    // A command that was restored into the composer (Home / busy chat) must not reopen
    // the popup, otherwise Enter would re-run it forever instead of sending it.
    let restored = app.composer.clone();
    ctx.data_mut(|d| {
        let id = slash_id();
        // Sync last_text so the restored text counts as unchanged (stays dismissed)
        // until the user actually edits it.
        d.insert_temp(id.with("last_text"), restored.clone());
        d.insert_temp(id.with("dismissed"), restored);
    });
}

/// Maps a Tillr slash command to its desktop action.
fn run_tillr_command(app: &mut TillrApp, cmd: crate::slash::TillrCommand) {
    use crate::slash::TillrCommand as C;
    let in_chat = app.active_session.is_some();
    match cmd {
        C::Model => app.open_model_picker(),
        C::Sub => {
            if in_chat {
                app.open_handoff_modal(HandoffContextMode::Quick);
            } else {
                app.modal = Some(Modal::AgentPicker);
            }
        }
        C::Handoff | C::HandoffNote => {
            if in_chat {
                app.open_handoff_modal(HandoffContextMode::Summary);
            } else {
                app.status_text = "Open a chat first to hand it off".to_string();
            }
        }
        C::Copy => app.yank_last_assistant_message(),
        C::Chats => app.open_command_palette(),
        C::Options => app.open_options_modal(!in_chat),
        C::Extensions => {
            let agent = app
                .active_session
                .as_ref()
                .map_or(app.home_agent, |s| s.agent);
            app.open_extensions_settings(agent);
        }
        C::New => app.go_home(),
        C::NewIn => {
            app.go_home();
            app.open_home_folder_popup = true;
        }
        C::Help => app.modal = Some(Modal::Help),
        C::Cancel => app.cancel_active_turn(),
        C::Quit => app.should_quit = true,
        C::System => {
            app.open_right_sidebar();
            app.open_settings_section(SettingsSection::System);
        }
        C::Quota => {
            app.fetch_quota(false);
            app.modal = Some(Modal::QuotaDetail);
        }
        C::Settings => {
            app.open_right_sidebar();
            app.close_settings_section();
        }
        C::Queue => {
            // Queued messages are always listed (and removable) right above the composer.
            app.status_text = match app.queued_messages.len() {
                0 => "No queued messages".to_string(),
                n => format!("{n} queued message(s) are listed above the composer"),
            };
        }
        C::Resume => app.resume_interrupted(),
        C::Rewind => match app.rewind.checkpoints.last().map(|c| c.seq) {
            Some(seq) if app.can_rewind() => app.open_rewind_modal(seq),
            _ => app.status_text = "Nothing to rewind in this chat".to_string(),
        },
    }
}

/// Brand mark shown alone in the centre of the empty home screen: the "tillr"
/// wordmark, drawn as geometric bars.
fn draw_home_brand(ui: &mut Ui, avail_h: f32) {
    const FONT_SIZE: f32 = 44.0;
    let row_h = ui.fonts(|f| f.row_height(&egui::FontId::proportional(FONT_SIZE)));
    ui.add_space(((avail_h - row_h) * 0.5).max(24.0));
    ui.vertical_centered(|ui| {
        icons::draw_wordmark(ui, FONT_SIZE);
    });
}

/// Width cache key for a composer control chip (used to pack the chips into rows).
fn home_chip_w_id(ui: &Ui, chat: bool, idx: usize) -> egui::Id {
    ui.make_persistent_id(("home_chip_w", chat, idx))
}

/// Chip indices of the composer controls row (folder, subscription, model, effort,
/// options).
const CHIP_FOLDER: usize = 0;
const CHIP_AGENT: usize = 1;
const CHIP_MODEL: usize = 2;
const CHIP_EFFORT: usize = 3;
const CHIP_OPTIONS: usize = 4;
const CHIP_COUNT: usize = 5;

/// Behaviour of chip `idx` in the composer controls. On the home screen every
/// chip is a menu; in an open chat the project folder is plain information,
/// the agent is a menu that opens the subscription handoff, and the model is
/// locked while a turn runs.
fn composer_chip_kind(chat: bool, running: bool, idx: usize) -> ChipKind {
    if idx == CHIP_EFFORT {
        // Cycles on click, also while a turn runs.
        return ChipKind::Action;
    }
    if idx == CHIP_OPTIONS {
        return if chat && running {
            ChipKind::Locked
        } else {
            ChipKind::Action
        };
    }
    if !chat {
        return ChipKind::Menu;
    }
    match idx {
        CHIP_FOLDER => ChipKind::Info,
        CHIP_MODEL if running => ChipKind::Locked,
        _ => ChipKind::Menu,
    }
}

/// Folder / agent / model / effort / options controls shown inside the
/// composer card, on the home screen (`chat == false`, launch controls) and in
/// an open chat (`chat == true`, controls of the active session). Chips are
/// packed into as many rows as the card width requires.
fn draw_composer_controls(app: &mut TillrApp, ui: &mut Ui, chat: bool) {
    const GAP: f32 = 4.0;
    let session = if chat {
        match app.active_session.clone() {
            Some(s) => Some(s),
            None => return,
        }
    } else {
        None
    };
    let running = session
        .as_ref()
        .is_some_and(|s| s.status == SessionStatus::Running);
    let cwd = match &session {
        Some(s) => s.cwd.clone(),
        None => app.active_cwd(),
    };
    let (folder, folder_tip) = match &session {
        Some(s) if s.is_worktree() => (
            format!("⎇ {}", folder_display_name(s.label_path())),
            worktree_tooltip(
                s.label_path(),
                &s.cwd,
                app.rewind.worktree_branch.as_deref(),
            ),
        ),
        Some(s) => (
            folder_display_name(s.label_path()),
            shorten_home(s.label_path()),
        ),
        None => (folder_display_name(&cwd), shorten_home(&cwd)),
    };
    let avail_w = ui.available_width();
    let mut widths = [0.0_f32; CHIP_COUNT];
    for (i, w) in widths.iter_mut().enumerate() {
        let id = home_chip_w_id(ui, chat, i);
        *w = ui
            .ctx()
            .data(|d| d.get_temp::<f32>(id))
            .unwrap_or([110.0, 110.0, 110.0, 70.0, 90.0][i]);
    }
    let mut rows: Vec<Vec<usize>> = vec![Vec::new()];
    let mut used = 0.0_f32;
    if !chat && app.home_agent == AgentType::Native {
        app.ensure_native_billing_data();
    }
    if chat {
        app.ensure_session_efforts();
    }
    let show_effort = if chat {
        app.session_efforts().is_none_or(|e| !e.is_empty())
    } else {
        !app.launch_opts.efforts_for(app.home_agent).is_empty()
    };
    for (i, w) in widths.iter().enumerate() {
        if i == CHIP_EFFORT && !show_effort {
            continue;
        }
        let cur = rows.last_mut().expect("rows is never empty");
        if !cur.is_empty() && used + GAP + w > avail_w {
            rows.push(vec![i]);
            used = *w;
        } else {
            used += if cur.is_empty() { *w } else { GAP + w };
            cur.push(i);
        }
    }

    let mut open_model_picker = false;
    let mut clear_launch_model = false;
    let mut open_handoff = false;
    let mut open_options = false;
    let max_label_w = (avail_w - 60.0).clamp(40.0, 130.0);
    let n_rows = rows.len();
    for (r, row) in rows.into_iter().enumerate() {
        ui.horizontal(|ui| {
            ui.spacing_mut().item_spacing.x = GAP;
            for i in row {
                let kind = composer_chip_kind(chat, running, i);
                let rect = match (i, &session) {
                    (CHIP_FOLDER, Some(_)) => {
                        home_chip(
                            ui,
                            ui.make_persistent_id("chat_folder_chip"),
                            Some(&icons::paint_folder),
                            Some(theme::AMBER),
                            &folder,
                            max_label_w,
                            false,
                            false,
                            None,
                            false,
                            kind,
                            &folder_tip,
                        )
                        .0
                        .rect
                    }
                    (CHIP_FOLDER, None) => {
                        draw_home_folder_chip(app, ui, &cwd, &folder, max_label_w)
                    }
                    (CHIP_AGENT, Some(s)) => {
                        let ag = s.agent;
                        let (resp, _) = home_chip(
                            ui,
                            ui.make_persistent_id("chat_agent_chip"),
                            Some(&move |p, r, c| icons::paint_agent_logo(ag, p, r, c)),
                            Some(agent_accent(ag)),
                            ag.label(),
                            max_label_w,
                            false,
                            false,
                            None,
                            false,
                            kind,
                            "Change subscription: continue this chat with another subscription",
                        );
                        if kind == ChipKind::Menu && resp.clicked() {
                            open_handoff = true;
                        }
                        resp.rect
                    }
                    (CHIP_AGENT, None) => draw_home_agent_chip(app, ui, max_label_w),
                    (CHIP_MODEL, Some(s)) => {
                        let (resp, _) = home_chip(
                            ui,
                            ui.make_persistent_id("chat_model_trigger"),
                            None,
                            None,
                            s.model.as_deref().unwrap_or(DEFAULT_MODEL_LABEL),
                            max_label_w,
                            // No active highlight: the model label is plain text, not a pill.
                            false,
                            false,
                            None,
                            false,
                            kind,
                            if running {
                                "Locked while turn is running"
                            } else {
                                "Switch model (Ctrl+M / Alt+M)"
                            },
                        );
                        if kind == ChipKind::Menu && resp.clicked() {
                            open_model_picker = true;
                        }
                        resp.rect
                    }
                    (CHIP_MODEL, None) => draw_home_model_chip(
                        app,
                        ui,
                        max_label_w,
                        &mut open_model_picker,
                        &mut clear_launch_model,
                    ),
                    (CHIP_EFFORT, _) => draw_effort_chip(app, ui, chat, max_label_w),
                    (CHIP_OPTIONS, _) => {
                        draw_options_chip(ui, chat, kind, max_label_w, &mut open_options)
                    }
                    _ => egui::Rect::NOTHING,
                };
                let id = home_chip_w_id(ui, chat, i);
                let prev = ui.ctx().data(|d| d.get_temp::<f32>(id)).unwrap_or(0.0);
                if (prev - rect.width()).abs() > 1.0 {
                    ui.ctx().data_mut(|d| d.insert_temp(id, rect.width()));
                    ui.ctx().request_repaint();
                }
            }
        });
        if r + 1 < n_rows {
            ui.add_space(2.0);
        }
    }

    if !chat
        && app.home_agent == AgentType::Native
        && let Some(err) = app.native_config_error.clone()
    {
        ui.add_space(2.0);
        ui.horizontal(|ui| {
            ui.label(
                RichText::new(format!("Native config unavailable: {err}"))
                    .size(11.0)
                    .color(theme::RED),
            );
            if ui.add(settings_button("Retry")).clicked() {
                app.fetch_native_config();
            }
        });
    }
    if !chat && app.native_launch_blocked() {
        ui.add_space(2.0);
        ui.label(
            RichText::new(format!("⚠ {NATIVE_NO_KEY_WARNING}"))
                .size(11.0)
                .color(theme::AMBER),
        );
    }

    if clear_launch_model {
        app.launch_opts
            .set_model_for(app.home_agent, None, None, None);
    }
    if open_model_picker {
        if chat {
            app.open_model_picker();
        } else {
            app.open_launch_model_picker(app.home_agent);
        }
    }
    if open_handoff {
        app.open_handoff_modal(HandoffContextMode::Quick);
    }
    if open_options {
        app.open_options_modal(!chat);
    }
}

/// Chip that opens the Options modal (launch options on the home screen).
fn draw_options_chip(
    ui: &mut Ui,
    chat: bool,
    kind: ChipKind,
    max_label_w: f32,
    open_options: &mut bool,
) -> egui::Rect {
    let locked = kind == ChipKind::Locked;
    let (resp, _) = home_chip_colored(
        ui,
        ui.make_persistent_id(("options_chip", chat)),
        Some(&icons::paint_sliders),
        None,
        "Options",
        // No explicit colour when locked, so the label dims with the icon.
        (!locked).then_some(theme::TEXT_MUTED),
        max_label_w,
        false,
        false,
        None,
        false,
        // It never opens a dropdown, so no chevron when locked either.
        if locked { ChipKind::LockedAction } else { kind },
        match (locked, chat) {
            (true, _) => "Locked while turn is running",
            (false, true) => "Chat options",
            (false, false) => "Launch options",
        },
    );
    if resp.clicked() {
        *open_options = true;
    }
    resp.rect
}

/// Label, colour and tooltip of the effort chip.
fn effort_chip_content(
    effort: Option<EffortLevel>,
    pending: bool,
) -> (String, Color32, &'static str) {
    let mut label = effort.map_or("Auto", |e| e.label()).to_string();
    let color = if effort.is_some() {
        theme::TEXT_BODY
    } else {
        theme::TEXT_MUTED
    };
    let mut tooltip = "Cycle reasoning effort (Alt+i)";
    if pending {
        label.push_str(" •");
        tooltip = crate::effort::NEXT_TURN;
    }
    (label, color, tooltip)
}

fn draw_effort_chip(app: &mut TillrApp, ui: &mut Ui, chat: bool, max_label_w: f32) -> egui::Rect {
    let effort = if chat {
        app.active_session.as_ref().and_then(|s| s.effort)
    } else {
        app.launch_opts.effort_for(app.home_agent)
    };
    let (label, color, tooltip) = effort_chip_content(effort, chat && app.effort_pending());
    let (resp, _) = home_chip_colored(
        ui,
        ui.make_persistent_id(("effort_chip", chat)),
        Some(&icons::paint_gauge),
        None,
        &label,
        Some(color),
        max_label_w,
        false,
        false,
        None,
        false,
        ChipKind::Action,
        tooltip,
    );
    if resp.clicked() {
        app.cycle_effort();
    }
    resp.rect
}

/// Label of a session's billing mode (the daemon default is API key).
fn native_billing_label(mode: Option<NativeBillingMode>) -> &'static str {
    mode.unwrap_or(NativeBillingMode::ApiKey).label()
}

/// Last path component of `cwd` (the whole string if there is none).
fn folder_display_name(cwd: &str) -> String {
    std::path::Path::new(cwd)
        .file_name()
        .and_then(|n| n.to_str())
        .filter(|n| !n.is_empty())
        .unwrap_or(cwd)
        .to_string()
}

/// Painter of a chip icon.
type ChipIconFn = dyn Fn(&egui::Painter, egui::Rect, Color32);

/// How a composer chip behaves: `Menu` opens something on click, `Locked` is a
/// dimmed menu that is disabled for now (a turn is running), `Info` is plain
/// read-only information without chevron or click.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum ChipKind {
    Menu,
    Locked,
    Info,
    /// Clickable like `Menu` but triggers an action directly, so no dropdown chevron.
    Action,
    /// A disabled `Action`: dimmed like `Locked`, without the chevron.
    LockedAction,
}

impl ChipKind {
    fn is_locked(self) -> bool {
        matches!(self, ChipKind::Locked | ChipKind::LockedAction)
    }

    fn is_clickable(self) -> bool {
        matches!(self, ChipKind::Menu | ChipKind::Action)
    }
}

/// Discreet chip used by the composer controls: no fill/border at rest, subtle hover
/// fill, accent colours when active or open. Returns the response and whether the
/// inline "clear" button (only when `clearable`) was clicked.
#[allow(clippy::too_many_arguments)]
fn home_chip(
    ui: &mut Ui,
    id: egui::Id,
    paint_icon: Option<&ChipIconFn>,
    icon_tint: Option<Color32>,
    label: &str,
    max_label_w: f32,
    active: bool,
    open: bool,
    badge: Option<usize>,
    clearable: bool,
    kind: ChipKind,
    tooltip: &str,
) -> (egui::Response, bool) {
    home_chip_colored(
        ui,
        id,
        paint_icon,
        icon_tint,
        label,
        None,
        max_label_w,
        active,
        open,
        badge,
        clearable,
        kind,
        tooltip,
    )
}

/// `home_chip` with an explicit label colour.
#[allow(clippy::too_many_arguments)]
fn home_chip_colored(
    ui: &mut Ui,
    id: egui::Id,
    paint_icon: Option<&ChipIconFn>,
    icon_tint: Option<Color32>,
    label: &str,
    label_color: Option<Color32>,
    max_label_w: f32,
    active: bool,
    open: bool,
    badge: Option<usize>,
    clearable: bool,
    kind: ChipKind,
    tooltip: &str,
) -> (egui::Response, bool) {
    let highlighted = active || open;
    let hovered = kind.is_clickable()
        && ui.rect_contains_pointer(
            ui.ctx()
                .data(|d| d.get_temp::<egui::Rect>(id))
                .unwrap_or(egui::Rect::NOTHING),
        );
    let fill = if highlighted {
        theme::ACCENT_SOFT
    } else if hovered {
        theme::BG_ELEVATED
    } else {
        Color32::TRANSPARENT
    };
    let fg = if kind.is_locked() {
        theme::TEXT_DIM
    } else if highlighted {
        theme::ACCENT
    } else if hovered {
        theme::TEXT_BODY
    } else {
        theme::TEXT_MUTED
    };
    let icon_col = if let Some(tint) = icon_tint {
        if kind.is_locked() {
            tint.gamma_multiply(0.45)
        } else if highlighted || hovered {
            tint
        } else {
            tint.gamma_multiply(0.85)
        }
    } else if kind.is_locked() {
        theme::TEXT_DIM
    } else if highlighted {
        theme::ACCENT
    } else if hovered {
        theme::TEXT_MUTED
    } else {
        theme::TEXT_DIM
    };
    let chevron_col = if kind.is_locked() {
        theme::TEXT_DIM
    } else if highlighted {
        theme::ACCENT
    } else if hovered {
        theme::TEXT_MUTED
    } else {
        theme::TEXT_DIM
    };
    let mut cleared = false;
    let resp = egui::Frame::new()
        .fill(fill)
        .corner_radius(CornerRadius::same(theme::RADIUS_PILL))
        .inner_margin(Margin::symmetric(8, 5))
        .show(ui, |ui| {
            ui.horizontal(|ui| {
                ui.spacing_mut().item_spacing.x = 5.0;
                if let Some(paint) = paint_icon {
                    icons::draw_icon(ui, 13.0, icon_col, |p, r, c| paint(p, r, c));
                }
                ui.allocate_ui_with_layout(
                    vec2(max_label_w, 16.0),
                    Layout::left_to_right(Align::Center),
                    |ui| {
                        ui.add(
                            egui::Label::new(
                                RichText::new(label)
                                    .size(12.0)
                                    .color(label_color.unwrap_or(fg)),
                            )
                            .truncate()
                            .selectable(false),
                        );
                    },
                );
                if let Some(count) = badge.filter(|c| *c > 0) {
                    egui::Frame::new()
                        .fill(theme::ACCENT_SOFT)
                        .corner_radius(CornerRadius::same(theme::RADIUS_PILL))
                        .inner_margin(Margin::symmetric(5, 0))
                        .show(ui, |ui| {
                            ui.add(
                                egui::Label::new(
                                    RichText::new(count.to_string())
                                        .size(10.0)
                                        .strong()
                                        .color(theme::TEXT_PRIMARY),
                                )
                                .wrap_mode(egui::TextWrapMode::Extend)
                                .selectable(false),
                            );
                        });
                }
                if clearable
                    && icons::icon_button(
                        ui,
                        16.0,
                        theme::BG_BASE,
                        "Reset to default model",
                        icons::paint_close,
                        theme::TEXT_MUTED,
                        theme::TEXT_PRIMARY,
                    )
                    .clicked()
                {
                    cleared = true;
                }
                if matches!(kind, ChipKind::Menu | ChipKind::Locked) {
                    icons::draw_icon(
                        ui,
                        10.0,
                        chevron_col,
                        if open {
                            icons::paint_chevron_up
                        } else {
                            icons::paint_chevron_down
                        },
                    );
                }
            });
        })
        .response
        .interact(if kind.is_clickable() {
            Sense::click()
        } else {
            Sense::hover()
        });
    let resp = if open {
        resp
    } else {
        resp.on_hover_text(tooltip)
    };
    ui.ctx().data_mut(|d| d.insert_temp(id, resp.rect));
    if kind.is_clickable() && resp.hovered() {
        ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
    }
    (resp, cleared)
}

fn home_agent_short_label(ag: AgentType) -> &'static str {
    match ag {
        AgentType::Agy => "Antigravity",
        AgentType::Claude => "Claude",
        AgentType::Opencode => "OpenCode",
        AgentType::Codex => "Codex",
        AgentType::Copilot => "Copilot",
        AgentType::Kimi => "Kimi",
        AgentType::Grok => "Grok",
        AgentType::Mistral => "Mistral",
        AgentType::Native => "Native",
    }
}

/// Agent dropdown chip of the home controls (opens `Modal::AgentPicker`).
fn draw_home_agent_chip(app: &mut TillrApp, ui: &mut Ui, max_label_w: f32) -> egui::Rect {
    let ag = app.home_agent;
    let open = app.is_agent_picker_open();
    let (resp, _) = home_chip(
        ui,
        ui.make_persistent_id("home_agent_trigger"),
        Some(&move |p, r, c| icons::paint_agent_logo(ag, p, r, c)),
        Some(agent_accent(ag)),
        home_agent_short_label(ag),
        max_label_w,
        false,
        open,
        None,
        false,
        ChipKind::Menu,
        "Select agent",
    );
    if resp.clicked() {
        app.open_agent_picker();
    }
    resp.rect
}

/// Model chip of the home controls (opens the launch model picker modal).
fn draw_home_model_chip(
    app: &mut TillrApp,
    ui: &mut Ui,
    max_label_w: f32,
    open_model_picker: &mut bool,
    clear_launch_model: &mut bool,
) -> egui::Rect {
    let cur = app
        .launch_opts
        .model_label_for(app.home_agent)
        .map(|s| s.to_string());
    let (resp, cleared) = home_chip(
        ui,
        ui.make_persistent_id("home_model_trigger"),
        None,
        None,
        cur.as_deref().unwrap_or(DEFAULT_MODEL_LABEL),
        max_label_w,
        // Not "active": the active highlight draws a filled pill, which the model label avoids.
        false,
        false,
        None,
        // Reset lives in the picker ("Default"), so no clear (x) pill here.
        false,
        ChipKind::Menu,
        "Switch model (Ctrl+M / Alt+M)",
    );
    if cleared {
        *clear_launch_model = true;
    } else if resp.clicked() {
        *open_model_picker = true;
    }
    resp.rect
}

/// Folder chip of the home controls plus its searchable project popup, which
/// opens upwards because the chip lives in the composer at the window bottom.
fn draw_home_folder_chip(
    app: &mut TillrApp,
    ui: &mut Ui,
    cwd: &str,
    folder: &str,
    max_label_w: f32,
) -> egui::Rect {
    let popup_id = ui.make_persistent_id("home_folder_popup");
    let trigger_id = ui.make_persistent_id("home_folder_trigger");
    let is_open = ui.memory(|m| m.is_popup_open(popup_id));
    let (trigger_resp, _) = home_chip(
        ui,
        trigger_id,
        Some(&icons::paint_folder),
        Some(theme::AMBER),
        folder,
        max_label_w,
        false,
        is_open,
        None,
        false,
        ChipKind::Menu,
        &shorten_home(cwd),
    );
    if trigger_resp.clicked() {
        ui.memory_mut(|m| m.toggle_popup(popup_id));
    }
    if app.open_home_folder_popup {
        ui.memory_mut(|m| m.open_popup(popup_id));
        app.open_home_folder_popup = false;
    }

    let mut close_popup = false;
    let mut picked_cwd: Option<String> = None;
    let mut pin_toggle: Option<String> = None;
    let popup_open_now = ui.memory(|m| m.is_popup_open(popup_id));

    if popup_open_now {
        const POPUP_PAD: i8 = 8;
        let popup_outer_w = (ui.ctx().screen_rect().width() - 32.0).clamp(240.0, 540.0);
        let inner_w = (popup_outer_w - (POPUP_PAD as f32 * 2.0)).max(200.0);
        // The trigger sits near the window bottom: open upwards, bottom edge just above it.
        let popup_pos = pos2(trigger_resp.rect.left(), trigger_resp.rect.top() - 6.0);
        let space_above = trigger_resp.rect.top() - ui.ctx().screen_rect().top() - 22.0;
        let list_max_h = (space_above - 80.0).clamp(60.0, 240.0);

        let area_resp = egui::Area::new(popup_id)
                                            .order(egui::Order::Foreground)
                                            .movable(false)
                                            .constrain(true)
                                            .pivot(egui::Align2::LEFT_BOTTOM)
                                            .fixed_pos(popup_pos)
                                            .show(ui.ctx(), |ui| {
                                                egui::Frame::new()
                                                    .fill(theme::BG_SURFACE)
                                                    .stroke(Stroke::new(
                                                        1.0_f32,
                                                        theme::BORDER_STRONG,
                                                    ))
                                                    .corner_radius(CornerRadius::same(theme::RADIUS_BOX))
                                                    .shadow(theme::modal_shadow())
                                                    .inner_margin(Margin::same(POPUP_PAD))
                                                    .show(ui, |ui| {
                                                        ui.set_min_width(inner_w);
                                                        ui.set_max_width(inner_w);

                                                        let search_id = ui.make_persistent_id(
                                                            "home_folder_search_input",
                                                        );
                                                        let search_focused =
                                                            ui.memory(|m| m.has_focus(search_id));

                                                        theme::field_box(ui, search_id, search_focused, Margin::symmetric(8, 5), |ui| {
                                                                let s_w = ui.available_width();
                                                                ui.set_min_width(s_w);
                                                                ui.set_max_width(s_w);
                                                                let row_h = (ui.text_style_height(
                                                                    &egui::TextStyle::Body,
                                                                ) + 4.0)
                                                                    .max(22.0);
                                                                ui.allocate_ui_with_layout(
                                                                    vec2(s_w, row_h),
                                                                    Layout::left_to_right(
                                                                        Align::Center,
                                                                    ),
                                                                    |ui| {
                                                                        ui.spacing_mut()
                                                                            .item_spacing
                                                                            .x = 6.0;
                                                                        icons::draw_icon(
                                                                            ui,
                                                                            12.0,
                                                                            theme::TEXT_DIM,
                                                                            icons::paint_search,
                                                                        );
                                                                        let has_clear = !app
                                                                            .home_folder_search
                                                                            .is_empty();
                                                                        let w = (ui
                                                                            .available_width()
                                                                            - if has_clear {
                                                                                20.0
                                                                            } else {
                                                                                0.0
                                                                            })
                                                                        .max(60.0);
                                                                        let resp = ui.add_sized(
                                                                            vec2(w, row_h),
                                                                            TextEdit::singleline(
                                                                                &mut app.home_folder_search,
                                                                            )
                                                                            .id(search_id)
                                                                            .frame(false)
                                                                            .vertical_align(
                                                                                Align::Center,
                                                                            )
                                                                            .hint_text(
                                                                                RichText::new(
                                                                                    "Search folders...",
                                                                                )
                                                                                .color(
                                                                                    theme::TEXT_DIM,
                                                                                ),
                                                                            ),
                                                                        );
                                                                        if !app.home_folder_popup_was_open
                                                                            || !resp.has_focus()
                                                                        {
                                                                            resp.request_focus();
                                                                        }
                                                                        if has_clear
                                                                            && icons::icon_button(
                                                                                ui,
                                                                                18.0,
                                                                                theme::BG_ELEVATED,
                                                                                "Clear",
                                                                                icons::paint_close,
                                                                                theme::TEXT_DIM,
                                                                                theme::TEXT_PRIMARY,
                                                                            )
                                                                            .clicked()
                                                                        {
                                                                            app.home_folder_search
                                                                                .clear();
                                                                            resp.request_focus();
                                                                        }
                                                                    },
                                                                );
                                                            });

                                                        let filtered = app
                                                            .project_entries(&app.home_folder_search);

                                                        if ui.input(|i| i.key_pressed(Key::Escape)) {
                                                            close_popup = true;
                                                        }
                                                        if ui.input(|i| i.key_pressed(Key::Enter))
                                                            && let Some(first) = filtered.first()
                                                        {
                                                            picked_cwd =
                                                                Some(first.path.to_string());
                                                            close_popup = true;
                                                        }

                                                        ui.add_space(6.0);
                                                        ScrollArea::vertical()
                                                            .id_salt("home_folder_popup_scroll")
                                                            .max_height(list_max_h)
                                                            .auto_shrink([false, true])
                                                            .show(ui, |ui| {
                                                                let list_w = ui
                                                                    .available_width()
                                                                    .min(inner_w);
                                                                ui.set_min_width(list_w);
                                                                ui.set_max_width(list_w);
                                                                if filtered.is_empty() {
                                                                    ui.add_space(8.0);
                                                                    ui.vertical_centered(|ui| {
                                                                        ui.label(
                                                                            RichText::new(
                                                                                "No matching folders",
                                                                            )
                                                                            .size(12.0)
                                                                            .color(theme::TEXT_DIM),
                                                                        );
                                                                    });
                                                                    ui.add_space(8.0);
                                                                } else {
                                                                    let mut prev_section = None;
                                                                    for entry in &filtered {
                                                                        let (name, path) =
                                                                            (entry.name, entry.path);
                                                                        if let Some(h) =
                                                                            crate::state::section_header(
                                                                                prev_section,
                                                                                entry.section,
                                                                            )
                                                                        {
                                                                            picker_section_header(
                                                                                ui, h,
                                                                            );
                                                                        }
                                                                        prev_section =
                                                                            Some(entry.section);
                                                                        let is_cur = path == cwd;
                                                                        let row_id = ui
                                                                            .make_persistent_id((
                                                                                "home_folder_row",
                                                                                path,
                                                                            ));
                                                                        let row_hovered = ui
                                                                            .rect_contains_pointer(
                                                                                ui.ctx()
                                                                                    .data(|d| {
                                                                                        d.get_temp::<egui::Rect>(
                                                                                            row_id,
                                                                                        )
                                                                                    })
                                                                                    .unwrap_or(
                                                                                        egui::Rect::NOTHING,
                                                                                    ),
                                                                            );
                                                                        let row_fill = theme::row_fill(is_cur, row_hovered);
                                                                        let row_out = egui::Frame::new()
                                                                            .fill(row_fill)
                                                                            .corner_radius(
                                                                                CornerRadius::same(
                                                                                    theme::RADIUS_FIELD,
                                                                                ),
                                                                            )
                                                                            .inner_margin(
                                                                                Margin::symmetric(
                                                                                    8, 6,
                                                                                ),
                                                                            )
                                                                            .show(ui, |ui| {
                                                                                let r_w = ui
                                                                                    .available_width();
                                                                                ui.set_min_width(
                                                                                    r_w,
                                                                                );
                                                                                ui.set_max_width(
                                                                                    r_w,
                                                                                );
                                                                                let right_w = if entry
                                                                                    .is_general()
                                                                                {
                                                                                    if is_cur {
                                                                                        18.0
                                                                                    } else {
                                                                                        0.0
                                                                                    }
                                                                                } else if is_cur {
                                                                                    40.0
                                                                                } else {
                                                                                    20.0
                                                                                };
                                                                                let left_w =
                                                                                    (r_w - right_w)
                                                                                        .max(60.0);
                                                                                ui.horizontal(|ui| {
                                                                                    ui.spacing_mut()
                                                                                        .item_spacing
                                                                                        .x = 0.0;
                                                                                    ui.allocate_ui_with_layout(
                                                                                        vec2(
                                                                                            left_w,
                                                                                            18.0,
                                                                                        ),
                                                                                        Layout::left_to_right(
                                                                                            Align::Center,
                                                                                        ),
                                                                                        |ui| {
                                                                                            ui.set_clip_rect(
                                                                                                ui.max_rect()
                                                                                                    .intersect(ui.clip_rect()),
                                                                                            );
                                                                                            ui.spacing_mut()
                                                                                                .item_spacing
                                                                                                .x = 7.0;
                                                                                            icons::draw_icon(
                                                                                                ui,
                                                                                                12.0,
                                                                                                if is_cur {
                                                                                                    theme::TEXT_PRIMARY
                                                                                                } else {
                                                                                                    theme::TEXT_DIM
                                                                                                },
                                                                                                icons::paint_folder,
                                                                                            );
                                                                                            ui.add(
                                                                                                egui::Label::new(
                                                                                                    RichText::new(name)
                                                                                                        .size(12.5)
                                                                                                        .strong()
                                                                                                        .color(if is_cur {
                                                                                                            theme::TEXT_PRIMARY
                                                                                                        } else {
                                                                                                            theme::TEXT_BODY
                                                                                                        }),
                                                                                                )
                                                                                                .wrap_mode(egui::TextWrapMode::Truncate)
                                                                                                .selectable(false),
                                                                                            );
                                                                                            if ui.available_width() > 24.0 {
                                                                                                ui.add(
                                                                                                    egui::Label::new(
                                                                                                        RichText::new(
                                                                                                            if entry.is_general() {
                                                                                                                "No project".to_string()
                                                                                                            } else {
                                                                                                                shorten_home(path)
                                                                                                            },
                                                                                                        )
                                                                                                        .size(11.0)
                                                                                                        .color(theme::TEXT_DIM),
                                                                                                    )
                                                                                                    .wrap_mode(egui::TextWrapMode::Truncate)
                                                                                                    .selectable(false),
                                                                                                );
                                                                                            }
                                                                                        },
                                                                                    );
                                                                                    if right_w > 0.0 {
                                                                                        ui.allocate_ui_with_layout(
                                                                                            vec2(
                                                                                                right_w,
                                                                                                18.0,
                                                                                            ),
                                                                                            Layout::right_to_left(
                                                                                                Align::Center,
                                                                                            ),
                                                                                            |ui| {
                                                                                                ui.spacing_mut()
                                                                                                    .item_spacing
                                                                                                    .x = 6.0;
                                                                                                let pin = (!entry.is_general())
                                                                                                    .then(|| pin_toggle_icon(ui, entry.is_pinned()));
                                                                                                if is_cur {
                                                                                                    icons::draw_icon(
                                                                                                        ui,
                                                                                                        11.0,
                                                                                                        theme::TEXT_PRIMARY,
                                                                                                        icons::paint_check,
                                                                                                    );
                                                                                                }
                                                                                                pin
                                                                                            },
                                                                                        )
                                                                                        .inner
                                                                                    } else {
                                                                                        None
                                                                                    }
                                                                                })
                                                                                .inner
                                                                            });
                                                                        let pin_resp = row_out.inner;
                                                                        let row_resp = row_out
                                                                            .response
                                                                            .interact(Sense::click());
                                                                        ui.ctx().data_mut(|d| {
                                                                            d.insert_temp(
                                                                                row_id,
                                                                                row_resp.rect,
                                                                            );
                                                                        });
                                                                        if row_resp.hovered() {
                                                                            ui.ctx().set_cursor_icon(
                                                                                egui::CursorIcon::PointingHand,
                                                                            );
                                                                        }
                                                                        if pin_resp
                                                                            .as_ref()
                                                                            .is_some_and(|p| {
                                                                                pin_clicked(
                                                                                    ui, &row_resp,
                                                                                    p,
                                                                                )
                                                                            })
                                                                        {
                                                                            pin_toggle = Some(
                                                                                path.to_string(),
                                                                            );
                                                                        } else if row_resp.clicked()
                                                                        {
                                                                            picked_cwd = Some(
                                                                                path.to_string(),
                                                                            );
                                                                            close_popup = true;
                                                                        }
                                                                    }
                                                                }
                                                            });
                                                    });
                                            });
        let area_rect = area_resp.response.rect;

        if app.home_folder_popup_was_open && !close_popup {
            let clicked_outside = ui.input(|i| {
                i.pointer.any_pressed()
                    && i.pointer.interact_pos().is_some_and(|pos| {
                        !trigger_resp.rect.contains(pos) && !area_rect.contains(pos)
                    })
            });
            if clicked_outside {
                close_popup = true;
            }
        }
    }

    if let Some(path) = picked_cwd {
        app.launch_cwd = path;
    }
    if let Some(path) = pin_toggle {
        app.toggle_project_pin(&path);
    }
    if close_popup {
        app.home_folder_search.clear();
        ui.memory_mut(|m| {
            if let Some(id) = m.focused() {
                m.surrender_focus(id);
            }
            m.close_popup();
        });
    }
    let now_open = ui.memory(|m| m.is_popup_open(popup_id));
    if app.home_folder_popup_was_open && !now_open {
        app.home_folder_search.clear();
    }
    app.home_folder_popup_was_open = now_open;
    trigger_resp.rect
}

fn draw_status_bar(app: &mut TillrApp, ui: &mut Ui) {
    ui.horizontal_centered(|ui| {
        ui.spacing_mut().item_spacing.x = 8.0;

        let dot_color = if app.daemon_online {
            theme::EMERALD
        } else {
            theme::RED
        };
        icons::draw_icon(ui, 8.0, dot_color, icons::paint_dot);
        let idle = app
            .active_session
            .as_ref()
            .is_some_and(|s| s.status == SessionStatus::Idle);
        ui.label(
            RichText::new(status_bar_text(&app.status_text, idle, &app.subagents))
                .size(11.2)
                .color(theme::TEXT_MUTED),
        );
        if app.connection.settings.vim_mode {
            let (mode, color) = if app.composer_vim.is_normal() {
                ("NORMAL", theme::GRAY_MODE)
            } else {
                ("INSERT", theme::AMBER_MUTED)
            };
            ui.label(RichText::new(mode).size(11.0).strong().color(color));
        }

        ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
            ui.spacing_mut().item_spacing.x = 12.0;

            if let Some(ref sys) = app.system {
                let cpu = sys
                    .cpu
                    .usage_percent
                    .map(|v| format!("{v:.0}%"))
                    .unwrap_or_else(|| "-".into());
                let temp = sys
                    .temperatures
                    .cpu_c
                    .map(|v| format!("{v:.0}C"))
                    .unwrap_or_else(|| "-".into());
                let ram = sys.memory.used_bytes as f64 / (1024.0 * 1024.0 * 1024.0);
                let tot = sys.memory.total_bytes as f64 / (1024.0 * 1024.0 * 1024.0);
                let txt = format!(
                    "CPU {cpu} {temp}  |  {ram:.1}/{tot:.0}G  |  {:.0}W  |  EUR {:.2}/d",
                    sys.power.current_watts, sys.energy.today_cost_eur
                );
                let r = ui
                    .add(
                        egui::Button::new(RichText::new(txt).size(11.0).color(
                            if app.show_right_sidebar && !app.schedules.page_open {
                                theme::CLAUDE
                            } else {
                                theme::TEXT_DIM
                            },
                        ))
                        .frame(false),
                    )
                    .on_hover_text("PC Status, Power & Settings (Alt+S)");
                if r.hovered() {
                    ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
                }
                if r.clicked() {
                    app.toggle_right_sidebar();
                }
            }

            let help_r = ui
                .add(
                    egui::Button::new(RichText::new("? Keys").size(11.0).color(theme::TEXT_DIM))
                        .frame(false),
                )
                .on_hover_text("lazytillr Keybindings (Alt+?)");
            if help_r.hovered() {
                ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
            }
            if help_r.clicked() {
                app.modal = Some(Modal::Help);
            }

            let pal_id = ui.make_persistent_id("status_bar_palette_btn");
            let pal_hovered = ui.rect_contains_pointer(
                ui.ctx()
                    .data(|d| d.get_temp::<egui::Rect>(pal_id))
                    .unwrap_or(egui::Rect::NOTHING),
            );
            let pal_resp = ui
                .add(
                    egui::Button::new(RichText::new("Ctrl+K Palette").size(10.8).color(
                        if pal_hovered {
                            theme::TEXT_PRIMARY
                        } else {
                            theme::TEXT_MUTED
                        },
                    ))
                    .frame(false),
                )
                .on_hover_text("Open Command Palette (Ctrl+K / Ctrl+P)");
            ui.ctx().data_mut(|d| d.insert_temp(pal_id, pal_resp.rect));
            if pal_resp.hovered() {
                ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
            }
            if pal_resp.clicked() {
                app.open_command_palette();
            }

            // Global Subscriptions Quota Quick Strip (5h/7d for all plans; clickable -> QuotaDetail)
            if let Some(ref q) = app.quota {
                let fmt =
                    |v: Option<f64>| v.map(|x| format!("{x:.0}%")).unwrap_or_else(|| "--".into());
                let mut job = egui::text::LayoutJob::default();
                let push_pair = |job: &mut egui::text::LayoutJob,
                                 label: &str,
                                 label_col: Color32,
                                 h5: Option<f64>,
                                 d7: Option<f64>| {
                    append_span(job, label, 10.8, label_col);
                    append_span(job, " ", 10.5, theme::TEXT_DIM);
                    append_span(job, &fmt(h5), 10.8, theme::quota_color(h5));
                    append_span(job, "/", 10.5, theme::TEXT_DIM);
                    append_span(job, &fmt(d7), 10.8, theme::quota_color(d7));
                };

                push_pair(
                    &mut job,
                    "Gem",
                    theme::AGY,
                    q.agy.five_hour_remaining,
                    q.agy.weekly_remaining,
                );
                if let Some(ref sec) = q.agy.secondary {
                    append_span(&mut job, "  ·  ", 10.5, theme::TEXT_DIM);
                    push_pair(
                        &mut job,
                        "Pro-C",
                        theme::CLAUDE,
                        sec.five_hour_remaining,
                        sec.weekly_remaining,
                    );
                }
                append_span(&mut job, "  ·  ", 10.5, theme::TEXT_DIM);
                push_pair(
                    &mut job,
                    "Claude",
                    theme::CLAUDE,
                    q.claude.five_hour_remaining,
                    q.claude.weekly_remaining,
                );

                let q_resp = ui
                    .add(egui::Label::new(job).sense(Sense::click()))
                    .on_hover_text("5h / 7d remaining — click for full breakdown (Alt+Shift+U)");
                if q_resp.hovered() {
                    ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
                }
                if q_resp.clicked() {
                    app.modal = Some(Modal::QuotaDetail);
                }
            }
        });
    });
}

#[derive(Debug, Clone, Copy, PartialEq)]
struct AgentCardStyle {
    fill: Color32,
    stroke_width: f32,
    stroke_color: Color32,
    icon_color: Color32,
    title_color: Color32,
    subtitle_color: Color32,
    show_selected_badge: bool,
}

fn agent_card_style(accent: Color32, selected: bool, hovered: bool) -> AgentCardStyle {
    if selected {
        AgentCardStyle {
            fill: theme::ACCENT_SOFT,
            stroke_width: 1.0,
            stroke_color: Color32::TRANSPARENT,
            icon_color: accent,
            title_color: theme::TEXT_PRIMARY,
            subtitle_color: theme::TEXT_BODY,
            show_selected_badge: true,
        }
    } else if hovered {
        AgentCardStyle {
            fill: theme::BG_ELEVATED,
            stroke_width: 1.0,
            stroke_color: theme::BORDER_STRONG,
            icon_color: theme::TEXT_BODY,
            title_color: theme::TEXT_BODY,
            subtitle_color: theme::TEXT_MUTED,
            show_selected_badge: false,
        }
    } else {
        AgentCardStyle {
            fill: theme::BG_BASE,
            stroke_width: 1.0,
            stroke_color: theme::BORDER,
            icon_color: theme::TEXT_DIM,
            title_color: theme::TEXT_MUTED,
            subtitle_color: theme::TEXT_DIM,
            show_selected_badge: false,
        }
    }
}

fn agent_grid_rows(agents: &[AgentType]) -> Vec<Vec<AgentType>> {
    agents.chunks(2).map(|c| c.to_vec()).collect()
}

fn agent_meta(ag: AgentType) -> (&'static str, &'static str, Color32, Color32) {
    match ag {
        AgentType::Agy => ("agy", "Antigravity CLI", theme::AGY, theme::AGY_BG),
        AgentType::Claude => ("claude", "Claude Code", theme::CLAUDE, theme::CLAUDE_BG),
        AgentType::Opencode => ("opencode", "OpenCode", theme::OPENCODE, theme::OPENCODE_BG),
        AgentType::Codex => ("codex", "OpenAI Codex", theme::CODEX, theme::CODEX_BG),
        AgentType::Copilot => (
            "copilot",
            "GitHub Copilot",
            theme::COPILOT,
            theme::COPILOT_BG,
        ),
        AgentType::Kimi => ("kimi", "Kimi Code", theme::KIMI, theme::KIMI_BG),
        AgentType::Grok => ("grok", "Grok Build", theme::GROK, theme::GROK_BG),
        AgentType::Mistral => ("mistral", "Mistral Vibe", theme::MISTRAL, theme::MISTRAL_BG),
        AgentType::Native => ("native", "Native", theme::NATIVE, theme::NATIVE_BG),
    }
}

fn draw_modal_backdrop(ctx: &egui::Context) -> bool {
    let screen = ctx.screen_rect();
    let resp = egui::Area::new(egui::Id::new("modal_backdrop"))
        .order(egui::Order::Middle)
        .fixed_pos(screen.min)
        .show(ctx, |ui| {
            let (rect, resp) = ui.allocate_exact_size(screen.size(), Sense::click());
            ui.painter()
                .rect_filled(rect, CornerRadius::ZERO, theme::BACKDROP);
            resp
        })
        .inner;
    resp.clicked()
}

pub(crate) fn modal_frame() -> egui::Frame {
    egui::Frame::new()
        .fill(theme::BG_SURFACE)
        .stroke(Stroke::new(1.0_f32, theme::BORDER_STRONG))
        .corner_radius(CornerRadius::same(theme::RADIUS_CARD))
        .shadow(theme::modal_shadow())
        .inner_margin(Margin::same(20))
}

/// Dim section header row used by the project pickers.
fn picker_section_header(ui: &mut egui::Ui, text: &str) {
    ui.add_space(6.0);
    ui.label(
        RichText::new(text)
            .size(10.5)
            .strong()
            .color(theme::TEXT_DIM),
    );
    ui.add_space(2.0);
}

/// Pin toggle drawn at the right of a project row. It only senses hover (for
/// the tooltip); the click is detected by `pin_clicked` so the row's own click
/// handling cannot be stolen or double-fired.
fn pin_toggle_icon(ui: &mut egui::Ui, pinned: bool) -> egui::Response {
    let (rect, resp) = ui.allocate_exact_size(egui::Vec2::splat(18.0), Sense::hover());
    // The clickable row covers the icon and wins egui's hover test, so check the pointer directly.
    let hovered = ui.rect_contains_pointer(rect);
    if hovered {
        resp.show_tooltip_text(if pinned {
            "Unpin project"
        } else {
            "Pin project"
        });
    }
    if ui.is_rect_visible(rect) {
        let color = if pinned {
            theme::ACCENT
        } else if hovered {
            theme::TEXT_PRIMARY
        } else {
            theme::TEXT_DIM
        };
        icons::paint_pin(ui.painter(), rect.shrink(3.0), color, pinned);
    }
    resp
}

/// True when `row` was clicked with the pointer over the pin icon.
fn pin_clicked(ui: &egui::Ui, row: &egui::Response, pin: &egui::Response) -> bool {
    row.clicked()
        && ui
            .input(|i| i.pointer.interact_pos())
            .is_some_and(|p| pin.rect.contains(p))
}

fn shorten_home(path: &str) -> String {
    if let Some(home) = dirs::home_dir() {
        let h = home.to_string_lossy();
        if let Some(rest) = path.strip_prefix(h.as_ref()) {
            return format!("~{rest}");
        }
    }
    path.to_string()
}

fn draw_handoff_field_label(ui: &mut Ui, label: &str) {
    ui.label(
        RichText::new(label)
            .size(11.0)
            .strong()
            .color(theme::TEXT_MUTED),
    );
    ui.add_space(5.0);
}

/// Every agent as a three-column grid; returns a newly picked one.
fn draw_handoff_agents(ui: &mut Ui, current: Option<AgentType>) -> Option<AgentType> {
    let mut picked = None;
    for row in AGENT_ORDER.chunks(3) {
        ui.horizontal(|ui| {
            ui.spacing_mut().item_spacing.x = 6.0;
            let width = ((ui.available_width() - 12.0) / 3.0).floor();
            for &agent in row {
                let selected = current == Some(agent);
                let (rect, resp) = ui.allocate_exact_size(vec2(width, 30.0), Sense::click());
                let label = home_agent_short_label(agent);
                resp.widget_info(|| {
                    egui::WidgetInfo::selected(egui::WidgetType::RadioButton, true, selected, label)
                });
                if resp.hovered() {
                    ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
                }
                let fill = if selected {
                    theme::ACCENT_SOFT
                } else if resp.hovered() {
                    theme::BG_ELEVATED
                } else {
                    Color32::TRANSPARENT
                };
                let painter = ui.painter();
                painter.rect(
                    rect,
                    CornerRadius::same(theme::RADIUS_FIELD),
                    fill,
                    Stroke::new(
                        1.0_f32,
                        if resp.has_focus() {
                            theme::ACCENT
                        } else {
                            Color32::TRANSPARENT
                        },
                    ),
                    egui::StrokeKind::Inside,
                );
                let cy = rect.center().y;
                let icon =
                    egui::Rect::from_center_size(pos2(rect.left() + 16.0, cy), Vec2::splat(16.0));
                icons::paint_agent_logo(agent, painter, icon, agent_accent(agent));
                painter.text(
                    pos2(rect.left() + 30.0, cy),
                    egui::Align2::LEFT_CENTER,
                    label,
                    FontId::proportional(12.5),
                    theme::TEXT_PRIMARY,
                );
                if resp.on_hover_text(agent.subscription_subtitle()).clicked() && !selected {
                    picked = Some(agent);
                }
            }
        });
    }
    picked
}

/// The two ways of passing context on; each is off while it cannot be used.
fn draw_handoff_context_options(app: &TillrApp, ui: &mut Ui, handoff: &mut HandoffModal) {
    for (mode, label, hint) in [
        (
            HandoffContextMode::Summary,
            "Summary note",
            "The agent writes a short note",
        ),
        (
            HandoffContextMode::Quick,
            "Quick carry-over",
            "Last request and reply, no extra tokens",
        ),
    ] {
        let enabled = app.handoff_mode_available(handoff, mode);
        ui.add_enabled_ui(enabled, |ui| {
            ui.horizontal(|ui| {
                if ui.radio(handoff.mode == mode, label).clicked() {
                    handoff.mode = mode;
                }
                ui.label(RichText::new(hint).size(11.0).color(theme::TEXT_DIM));
            });
        });
    }
    if !app.handoff_mode_available(handoff, HandoffContextMode::Summary) {
        ui.label(
            RichText::new("A handoff note is already being prepared")
                .size(11.0)
                .color(theme::TEXT_MUTED),
        );
    }
}

fn draw_handoff_next_request(ui: &mut Ui, handoff: &mut HandoffModal) {
    let mut prep = egui::Frame::new()
        .fill(theme::BG_ELEVATED)
        .corner_radius(CornerRadius::same(theme::RADIUS_BOX))
        .inner_margin(Margin::symmetric(12, 9))
        .begin(ui);
    let focused = {
        let inner = &mut prep.content_ui;
        inner.set_width(inner.available_width());
        let resp = inner.add(
            TextEdit::multiline(&mut handoff.next_request)
                .id_salt("handoff_next_request")
                .frame(false)
                .desired_rows(3)
                .desired_width(f32::INFINITY)
                .hint_text(
                    RichText::new("What should the new chat do next?").color(theme::TEXT_DIM),
                ),
        );
        if handoff.focus_request {
            resp.request_focus();
            handoff.focus_request = false;
        }
        resp.has_focus()
    };
    let hovered = ui.rect_contains_pointer(prep.frame.widget_rect(prep.content_ui.min_rect()));
    prep.frame.stroke = Stroke::new(
        1.0_f32,
        if focused {
            theme::ACCENT
        } else if hovered {
            theme::BORDER_STRONG
        } else {
            Color32::TRANSPARENT
        },
    );
    prep.end(ui);
}

fn draw_modals(app: &mut TillrApp, ctx: &egui::Context) {
    let Some(modal) = app.modal.clone() else {
        return;
    };

    let backdrop_clicked = draw_modal_backdrop(ctx);

    match modal {
        Modal::NewChat(mut m) => {
            let mut close = backdrop_clicked && !ctx.memory(|mem| mem.any_popup_open());
            let mut start_session: Option<(AgentType, String, ClaudePermissionMode)> = None;
            let mut fetch_ext_agent: Option<AgentType> = None;
            let mut manage_extensions: Option<AgentType> = None;
            let mut sync_perm = false;
            let initial_agent = m.agent;

            egui::Window::new("new_chat_modal")
                .title_bar(false)
                .collapsible(false)
                .resizable(false)
                .order(egui::Order::Foreground)
                .anchor(egui::Align2::CENTER_CENTER, [0.0, 0.0])
                .default_width(520.0)
                .min_width(520.0)
                .max_width(520.0)
                .frame(modal_frame())
                .show(ctx, |ui| {
                    // Header
                    ui.horizontal(|ui| {
                        ui.label(
                            RichText::new("New Conversation")
                                .size(16.0)
                                .strong()
                                .color(theme::TEXT_PRIMARY),
                        );
                        ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                            if icons::icon_button(
                                ui,
                                26.0,
                                theme::BG_ELEVATED,
                                "Close (Esc)",
                                icons::paint_close,
                                theme::TEXT_MUTED,
                                theme::TEXT_PRIMARY,
                            )
                            .clicked()
                            {
                                close = true;
                            }
                        });
                    });

                    ui.add_space(12.0);

                    let max_body_h = (ctx.screen_rect().height() - 160.0).clamp(240.0, 620.0);
                    let mut filtered_empty = false;
                    let mut footer_project: Option<(String, String)> = None;

                    ScrollArea::vertical()
                        .id_salt("new_chat_modal_scroll")
                        .max_height(max_body_h)
                        .auto_shrink([false, true])
                        .show(ui, |ui| {
                            egui::Frame::new()
                                .inner_margin(Margin {
                                    left: 1,
                                    right: 10,
                                    top: 1,
                                    bottom: 2,
                                })
                                .show(ui, |ui| {
                                    ui.set_width(ui.available_width());

                                    // Agent 2x2 Subscription Cards
                                    let rows = agent_grid_rows(&AGENT_ORDER);
                                    let card_min_h = match app.quota.as_ref() {
                                        Some(q) if q.agy.secondary.is_some() => 92.0,
                                        Some(_) => 76.0,
                                        None => 48.0,
                                    };
                                    for (row_idx, row_agents) in rows.iter().enumerate() {
                                        if row_idx > 0 {
                                            ui.add_space(8.0);
                                        }
                                        ui.columns(2, |cols| {
                                            for (col_idx, ag) in row_agents.iter().copied().enumerate()
                                            {
                                                let (name, desc, accent, _) = agent_meta(ag);
                                                let sel = m.agent == ag;
                                                let card_id = cols[col_idx].make_persistent_id((
                                                    "new_chat_agent_card",
                                                    ag as u8,
                                                ));
                                                let hovered = cols[col_idx].rect_contains_pointer(
                                                    cols[col_idx]
                                                        .ctx()
                                                        .data(|d| {
                                                            d.get_temp::<egui::Rect>(card_id)
                                                        })
                                                        .unwrap_or(egui::Rect::NOTHING),
                                                );
                                                let style =
                                                    agent_card_style(accent, sel, hovered);

                                                let resp = egui::Frame::new()
                                                    .fill(style.fill)
                                                    .stroke(Stroke::new(
                                                        style.stroke_width,
                                                        style.stroke_color,
                                                    ))
                                                    .corner_radius(CornerRadius::same(
                                                        theme::RADIUS_BOX,
                                                    ))
                                                    .inner_margin(Margin::symmetric(12, 10))
                                                    .show(&mut cols[col_idx], |ui| {
                                                        ui.set_width(ui.available_width());
                                                        ui.set_min_height(
                                                            (card_min_h - 2.0 * style.stroke_width)
                                                                .max(0.0),
                                                        );
                                                        ui.horizontal(|ui| {
                                                            ui.spacing_mut().item_spacing.x = 7.0;
                                                            icons::draw_icon(
                                                                ui,
                                                                15.0,
                                                                style.icon_color,
                                                                |p, r, c| {
                                                                    icons::paint_agent_logo(
                                                                        ag, p, r, c,
                                                                    )
                                                                },
                                                            );
                                                            ui.label(
                                                                RichText::new(name)
                                                                    .size(13.5)
                                                                    .strong()
                                                                    .color(style.title_color),
                                                            );
                                                            if style.show_selected_badge {
                                                                ui.with_layout(
                                                                    Layout::right_to_left(
                                                                        Align::Center,
                                                                    ),
                                                                    |ui| {
                                                                        egui::Frame::new()
                                                                            .fill(theme::BG_ELEVATED)
                                                                            .corner_radius(
                                                                                CornerRadius::same(
                                                                                    theme::RADIUS_PILL,
                                                                                ),
                                                                            )
                                                                            .inner_margin(
                                                                                Margin::symmetric(
                                                                                    7, 2,
                                                                                ),
                                                                            )
                                                                            .show(ui, |ui| {
                                                                                ui.horizontal(
                                                                                    |ui| {
                                                                                        ui.spacing_mut()
                                                                                            .item_spacing
                                                                                            .x = 3.0;
                                                                                        icons::draw_icon(
                                                                                            ui,
                                                                                            10.0,
                                                                                            theme::TEXT_MUTED,
                                                                                            icons::paint_check,
                                                                                        );
                                                                                        ui.label(
                                                                                            RichText::new(
                                                                                                "Selected",
                                                                                            )
                                                                                            .size(10.0)
                                                                                            .strong()
                                                                                            .color(
                                                                                                theme::TEXT_MUTED,
                                                                                            ),
                                                                                        );
                                                                                    },
                                                                                );
                                                                            });
                                                                    },
                                                                );
                                                            }
                                                        });
                                                        ui.add_space(2.0);
                                                        ui.label(
                                                            RichText::new(desc)
                                                                .size(11.0)
                                                                .color(style.subtitle_color),
                                                        );
                                                        if let Some(ref q) = app.quota {
                                                            let fmt = |v: Option<f64>| {
                                                                v.map(|x| format!("{x:.0}%"))
                                                                    .unwrap_or_else(|| "--".into())
                                                            };
                                                            ui.add_space(5.0);
                                                            match ag {
                                                                AgentType::Agy => {
                                                                    ui.horizontal(|ui| {
                                                                        ui.spacing_mut()
                                                                            .item_spacing
                                                                            .x = 4.0;
                                                                        ui.label(
                                                                            RichText::new("Gemini")
                                                                                .size(10.5)
                                                                                .color(
                                                                                    theme::TEXT_MUTED,
                                                                                ),
                                                                        );
                                                                        ui.label(
                                                                            RichText::new(format!(
                                                                                "{} / {}",
                                                                                fmt(q.agy.five_hour_remaining),
                                                                                fmt(q.agy.weekly_remaining)
                                                                            ))
                                                                            .size(10.5)
                                                                            .strong()
                                                                            .color(theme::quota_color(
                                                                                q.agy.five_hour_remaining,
                                                                            )),
                                                                        );
                                                                    });
                                                                    if let Some(ref sec) =
                                                                        q.agy.secondary
                                                                    {
                                                                        ui.horizontal(|ui| {
                                                                            ui.spacing_mut()
                                                                                .item_spacing
                                                                                .x = 4.0;
                                                                            ui.label(
                                                                                RichText::new(
                                                                                    "Claude (Pro)",
                                                                                )
                                                                                .size(10.5)
                                                                                .color(
                                                                                    theme::TEXT_MUTED,
                                                                                ),
                                                                            );
                                                                            ui.label(
                                                                                RichText::new(format!(
                                                                                    "{} / {}",
                                                                                    fmt(sec.five_hour_remaining),
                                                                                    fmt(sec.weekly_remaining)
                                                                                ))
                                                                                .size(10.5)
                                                                                .strong()
                                                                                .color(
                                                                                    theme::quota_color(
                                                                                        sec.five_hour_remaining,
                                                                                    ),
                                                                                ),
                                                                            );
                                                                        });
                                                                    }
                                                                }
                                                                AgentType::Claude => {
                                                                    ui.horizontal(|ui| {
                                                                        ui.spacing_mut()
                                                                            .item_spacing
                                                                            .x = 4.0;
                                                                        ui.label(
                                                                            RichText::new("5h / 7d")
                                                                                .size(10.5)
                                                                                .color(
                                                                                    theme::TEXT_MUTED,
                                                                                ),
                                                                        );
                                                                        ui.label(
                                                                            RichText::new(format!(
                                                                                "{} / {}",
                                                                                fmt(q.claude.five_hour_remaining),
                                                                                fmt(q.claude.weekly_remaining)
                                                                            ))
                                                                            .size(10.5)
                                                                            .strong()
                                                                            .color(
                                                                                theme::quota_color(
                                                                                    q.claude.five_hour_remaining,
                                                                                ),
                                                                            ),
                                                                        );
                                                                    });
                                                                }
                                                                // No quota is reported for OpenCode, Codex, Copilot or Native.
                                                                AgentType::Opencode
                                                                | AgentType::Codex
                                                                | AgentType::Copilot
                                                                | AgentType::Kimi
                                                                | AgentType::Grok
                                                                | AgentType::Mistral
                                                                | AgentType::Native => {}
                                                            }
                                                        }
                                                    })
                                                    .response
                                                    .interact(Sense::click());
                                                cols[col_idx]
                                                    .ctx()
                                                    .data_mut(|d| d.insert_temp(card_id, resp.rect));
                                                if resp.hovered() {
                                                    cols[col_idx].ctx().set_cursor_icon(
                                                        egui::CursorIcon::PointingHand,
                                                    );
                                                }
                                                if resp.clicked() {
                                                    m.agent = ag;
                                                }
                                            }
                                        });
                                    }

                                    // Unified launch options & extensions card (both agy & claude)
                                    ui.add_space(10.0);
                                    app.launch_opts.set_permission_mode(
                                        ClaudePermissionMode::ALL[m.permission_idx],
                                    );
                                    let ext_data = app.extensions_for(m.agent).cloned();
                                    let ext_error =
                                        app.extensions_error(m.agent).map(str::to_owned);
                                    // Keys typed in the skills search are not shortcuts here.
                                    let skills_search_focused =
                                        ui.memory(|mem| mem.has_focus(skills_search_id()));
                                    // Read before drawing, so the key that closes a menu stays there.
                                    let menu_open = ui.memory(|mem| mem.any_popup_open());
                                    let bar_out = draw_launch_options_bar(
                                        ui,
                                        m.agent,
                                        &mut app.launch_opts,
                                        ext_data.as_ref(),
                                        ext_error.as_deref(),
                                    );
                                    m.permission_idx = ClaudePermissionMode::ALL
                                        .iter()
                                        .position(|p| *p == app.launch_opts.effective_permission_mode())
                                        .unwrap_or(0);
                                    if bar_out.retry_extensions {
                                        fetch_ext_agent = Some(m.agent);
                                    }
                                    if bar_out.open_extensions {
                                        manage_extensions = Some(m.agent);
                                        close = true;
                                    }

                                    ui.add_space(12.0);

                                    let filtered = app.project_entries(&m.query);
                                    // Keep the same project highlighted when the list reorders.
                                    if let Some(sp) = m.selected_path.as_deref()
                                        && filtered.get(m.project_idx).map(|e| e.path) != Some(sp)
                                        && let Some(i) = filtered.iter().position(|e| e.path == sp)
                                    {
                                        m.project_idx = i;
                                    }
                                    m.project_idx = m.project_idx.min(filtered.len().saturating_sub(1));
                                    let mut selection_reset = false;
                                    let mut pin_toggle: Option<String> = None;

                                    // Project Search Box
                                    let search_id = ui.make_persistent_id("new_chat_search");
                                    let search_focused = ui.memory(|mem| mem.has_focus(search_id));
                                    theme::field_box(ui, search_id, search_focused, Margin::symmetric(10, 7), |ui| {
                                            let row_h =
                                                (ui.text_style_height(&egui::TextStyle::Body) + 4.0)
                                                    .max(22.0);
                                            ui.allocate_ui_with_layout(
                                                vec2(ui.available_width(), row_h),
                                                Layout::left_to_right(Align::Center),
                                                |ui| {
                                                    ui.spacing_mut().item_spacing.x = 7.0;
                                                    icons::draw_icon(
                                                        ui,
                                                        13.0,
                                                        theme::TEXT_DIM,
                                                        icons::paint_search,
                                                    );
                                                    let w = (ui.available_width() - 52.0).max(80.0);
                                                    let resp = ui.add_sized(
                                                        vec2(w, row_h),
                                                        TextEdit::singleline(&mut m.query)
                                                            .id(search_id)
                                                            .frame(false)
                                                            .vertical_align(Align::Center)
                                                            .hint_text("Filter projects..."),
                                                    );
                                                    if m.focus_search {
                                                        resp.request_focus();
                                                        m.focus_search = false;
                                                    }
                                                    if resp.changed() {
                                                        m.project_idx = 0;
                                                        selection_reset = true;
                                                    }
                                                    ui.with_layout(
                                                        Layout::right_to_left(Align::Center),
                                                        |ui| {
                                                            ui.label(
                                                                RichText::new(format!(
                                                                    "{}/{}",
                                                                    filtered.len(),
                                                                    app.project_entries("").len()
                                                                ))
                                                                .size(11.0)
                                                                .color(theme::TEXT_DIM),
                                                            );
                                                        },
                                                    );
                                                },
                                            );
                                        });

                                    // Keyboard handling inside NewChat modal (LazyTillr parity!)
                                    let mut moved_selection = false;
                                    ui.input(|i| {
                                        if skills_search_focused || menu_open {
                                            return;
                                        }
                                        if i.key_pressed(Key::Escape) {
                                            if !m.query.is_empty() {
                                                m.query.clear();
                                                m.project_idx = 0;
                                                selection_reset = true;
                                            } else {
                                                close = true;
                                            }
                                        }
                                        if i.key_pressed(Key::Tab) {
                                            m.agent = if i.modifiers.shift {
                                                m.agent.prev()
                                            } else {
                                                m.agent.next()
                                            };
                                        }
                                        if (i.key_pressed(Key::ArrowDown)
                                            || (i.modifiers.ctrl
                                                && (i.key_pressed(Key::J) || i.key_pressed(Key::N)))
                                            || (!search_focused && i.key_pressed(Key::J)))
                                            && !filtered.is_empty()
                                        {
                                            m.project_idx = (m.project_idx + 1).min(filtered.len() - 1);
                                            moved_selection = true;
                                        }
                                        if i.key_pressed(Key::ArrowUp)
                                            || (i.modifiers.ctrl
                                                && (i.key_pressed(Key::K) || i.key_pressed(Key::P)))
                                            || (!search_focused && i.key_pressed(Key::K))
                                        {
                                            m.project_idx = m.project_idx.saturating_sub(1);
                                            moved_selection = true;
                                        }
                                        if !search_focused
                                            && m.agent == AgentType::Claude
                                            && i.key_pressed(Key::P)
                                        {
                                            m.permission_idx =
                                                (m.permission_idx + 1) % ClaudePermissionMode::ALL.len();
                                            sync_perm = true;
                                        }
                                        if !search_focused
                                            && i.key_pressed(Key::L)
                                        {
                                            m.agent = m.agent.next();
                                        }
                                        if !search_focused
                                            && i.key_pressed(Key::H)
                                        {
                                            m.agent = m.agent.prev();
                                        }
                                        if i.key_pressed(Key::Enter)
                                            && let Some(p) =
                                                filtered.get(m.project_idx).or_else(|| filtered.first())
                                        {
                                            start_session = Some((
                                                m.agent,
                                                p.path.to_string(),
                                                ClaudePermissionMode::ALL[m.permission_idx],
                                            ));
                                        }
                                    });

                                    ui.add_space(10.0);

                                    // Project list rendered directly in modal scroll area (no nested ScrollArea)
                                    if filtered.is_empty() {
                                        ui.add_space(20.0);
                                        ui.vertical_centered(|ui| {
                                            ui.label(
                                                RichText::new("No matching projects")
                                                    .size(12.5)
                                                    .color(theme::TEXT_DIM),
                                            );
                                        });
                                        ui.add_space(12.0);
                                    }
                                    let mut prev_section = None;
                                    for (idx, p) in filtered.iter().enumerate() {
                                        if let Some(h) =
                                            crate::state::section_header(prev_section, p.section)
                                        {
                                            picker_section_header(ui, h);
                                        }
                                        prev_section = Some(p.section);
                                        let sel = idx == m.project_idx;
                                        let row_frame = egui::Frame::new()
                                            .fill(theme::row_fill(sel, false))
                                            .corner_radius(CornerRadius::same(theme::RADIUS_FIELD))
                                            .inner_margin(Margin::symmetric(10, 7))
                                            .show(ui, |ui| {
                                                ui.set_width(ui.available_width());
                                                ui.horizontal(|ui| {
                                                    ui.spacing_mut().item_spacing.x = 9.0;
                                                    icons::draw_icon(
                                                        ui,
                                                        15.0,
                                                        if sel {
                                                            theme::ACCENT
                                                        } else {
                                                            theme::TEXT_DIM
                                                        },
                                                        icons::paint_folder,
                                                    );
                                                    ui.vertical(|ui| {
                                                        ui.set_max_width(
                                                            (ui.available_width() - 30.0).max(40.0),
                                                        );
                                                        ui.spacing_mut().item_spacing.y = 1.0;
                                                        ui.add(
                                                            egui::Label::new(
                                                                RichText::new(p.name)
                                                                    .size(13.0)
                                                                    .strong()
                                                                    .color(if sel {
                                                                        theme::TEXT_PRIMARY
                                                                    } else {
                                                                        theme::TEXT_BODY
                                                                    }),
                                                            )
                                                            .truncate(),
                                                        );
                                                        ui.add(
                                                            egui::Label::new(
                                                                RichText::new(if p.is_general() {
                                                                    "No project".to_string()
                                                                } else {
                                                                    shorten_home(p.path)
                                                                })
                                                                .size(11.0)
                                                                .color(theme::TEXT_DIM),
                                                            )
                                                            .truncate(),
                                                        );
                                                    });
                                                });
                                            });

                                        let pin_resp = (!p.is_general()).then(|| {
                                            let rr = row_frame.response.rect;
                                            let pin_rect = egui::Rect::from_center_size(
                                                pos2(rr.right() - 19.0, rr.center().y),
                                                egui::Vec2::splat(18.0),
                                            );
                                            ui.scope_builder(
                                                egui::UiBuilder::new().max_rect(pin_rect),
                                                |ui| pin_toggle_icon(ui, p.is_pinned()),
                                            )
                                            .inner
                                        });


                                        let resp = row_frame.response.interact(Sense::click());
                                        if resp.hovered() {
                                            ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
                                            m.project_idx = idx;
                                        }
                                        if sel && moved_selection {
                                            resp.scroll_to_me(Some(Align::Center));
                                        }
                                        if pin_resp
                                            .as_ref()
                                            .is_some_and(|pr| pin_clicked(ui, &resp, pr))
                                        {
                                            pin_toggle = Some(p.path.to_string());
                                        } else if resp.clicked() {
                                            start_session = Some((
                                                m.agent,
                                                p.path.to_string(),
                                                ClaudePermissionMode::ALL[m.permission_idx],
                                            ));
                                        }
                                    }

                                    filtered_empty = filtered.is_empty();
                                    footer_project = filtered
                                        .get(m.project_idx)
                                        .or_else(|| filtered.first())
                                        .map(|p| (p.name.to_string(), p.path.to_string()));

                                    if selection_reset {
                                        m.selected_path = None;
                                    } else {
                                        m.selected_path =
                                            filtered.get(m.project_idx).map(|e| e.path.to_string());
                                    }
                                    if let Some(path) = pin_toggle.take() {
                                        app.toggle_project_pin(&path);
                                    }
                                });
                        });

                    ui.add_space(12.0);
                    ui.separator();
                    ui.add_space(8.0);

                    // Footer bar with hints + Start Chat CTA
                    ui.horizontal(|ui| {
                        ui.label(
                            RichText::new("Tab agent  ·  Up/Down project  ·  Enter start")
                                .size(11.0)
                                .color(theme::TEXT_DIM),
                        );
                        ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                            let can_start = !filtered_empty;
                            let cta_id = ui.make_persistent_id("new_chat_start_cta");
                            let cta_hovered = ui.rect_contains_pointer(
                                ui.ctx()
                                    .data(|d| d.get_temp::<egui::Rect>(cta_id))
                                    .unwrap_or(egui::Rect::NOTHING),
                            );
                            let cta = egui::Frame::new()
                                .fill(if can_start {
                                    if cta_hovered {
                                        theme::ACCENT_HOVER
                                    } else {
                                        theme::ACCENT
                                    }
                                } else {
                                    theme::BG_ELEVATED
                                })
                                .stroke(if can_start {
                                    Stroke::new(1.0_f32, theme::RING_SUBTLE)
                                } else {
                                    Stroke::NONE
                                })
                                .corner_radius(CornerRadius::same(theme::RADIUS_PILL))
                                .inner_margin(Margin::symmetric(16, 7))
                                .show(ui, |ui| {
                                    ui.label(
                                        RichText::new("Start Chat").size(12.5).strong().color(
                                            if can_start {
                                                theme::BG_BASE
                                            } else {
                                                theme::TEXT_DIM
                                            },
                                        ),
                                    );
                                })
                                .response
                                .interact(Sense::click());
                            ui.ctx().data_mut(|d| d.insert_temp(cta_id, cta.rect));
                            if can_start && cta.hovered() {
                                ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
                            }
                            if can_start
                                && cta.clicked()
                                && let Some((_, path)) = footer_project
                            {
                                start_session = Some((
                                    m.agent,
                                    path,
                                    ClaudePermissionMode::ALL[m.permission_idx],
                                ));
                            }
                        });
                    });
                });

            if sync_perm {
                app.launch_opts
                    .set_permission_mode(ClaudePermissionMode::ALL[m.permission_idx]);
            }

            if let Some(ag) = fetch_ext_agent.or_else(|| {
                if m.agent != initial_agent
                    && app.extensions_for(m.agent).is_none()
                    && !app.extensions_loading(m.agent)
                {
                    Some(m.agent)
                } else {
                    app.should_auto_fetch_extensions(m.agent).then_some(m.agent)
                }
            }) {
                app.fetch_extensions(ag);
            }
            if let Some(ag) = manage_extensions {
                manage_chat_extensions(app, ag);
            }

            if let Some((agent, cwd, perm)) = start_session {
                app.modal = None;
                app.create_new_session(agent, cwd, Some(perm));
            } else if close {
                app.modal = None;
            } else {
                app.modal = Some(Modal::NewChat(m));
            }
        }
        Modal::CommandPalette(mut p) => {
            let mut close = backdrop_clicked;
            let mut open_conv: Option<crate::protocol::ConversationSummary> = None;
            let mut new_proj: Option<String> = None;

            egui::Window::new("command_palette_modal")
                .title_bar(false)
                .collapsible(false)
                .resizable(false)
                .order(egui::Order::Foreground)
                .anchor(egui::Align2::CENTER_TOP, [0.0, 64.0])
                .default_width(520.0)
                .min_width(520.0)
                .max_width(520.0)
                .frame(modal_frame())
                .show(ctx, |ui| {
                    theme::field_box(ui, egui::Id::new("palette_search"), true, Margin::symmetric(10, 7), |ui| {
                            let row_h = (ui.text_style_height(&egui::TextStyle::Body) + 4.0)
                                .max(22.0);
                            ui.allocate_ui_with_layout(
                                vec2(ui.available_width(), row_h),
                                Layout::left_to_right(Align::Center),
                                |ui| {
                                    ui.spacing_mut().item_spacing.x = 7.0;
                                    icons::draw_icon(
                                        ui,
                                        14.0,
                                        theme::ACCENT,
                                        icons::paint_search,
                                    );
                                    let resp = ui.add_sized(
                                        vec2(ui.available_width().max(80.0), row_h),
                                        TextEdit::singleline(&mut p.query)
                                            .frame(false)
                                            .vertical_align(Align::Center)
                                            .hint_text(
                                                "Jump to conversation or start new chat in project...",
                                            ),
                                    );
                                    if p.focus_input {
                                        resp.request_focus();
                                        p.focus_input = false;
                                    }
                                    if resp.changed() {
                                        p.selected = 0;
                                    }
                                },
                            );
                        });

                    ui.add_space(10.0);

                    let q = p.query.trim().to_lowercase();
                    let convs: Vec<_> = app
                        .conversations
                        .iter()
                        .filter(|c| {
                            q.is_empty()
                                || c.title.to_lowercase().contains(&q)
                                || c.cwd.to_lowercase().contains(&q)
                                || c.label_path().to_lowercase().contains(&q)
                        })
                        .take(8)
                        .cloned()
                        .collect();
                    let projs: Vec<_> = app
                        .project_entries(&p.query)
                        .into_iter()
                        .take(6)
                        .collect();
                    let total = convs.len() + projs.len();

                    ui.input(|i| {
                        if i.key_pressed(Key::Escape) {
                            close = true;
                        }
                        if i.key_pressed(Key::ArrowDown) && total > 0 {
                            p.selected = (p.selected + 1).min(total - 1);
                        }
                        if i.key_pressed(Key::ArrowUp) {
                            p.selected = p.selected.saturating_sub(1);
                        }
                        if i.key_pressed(Key::Enter) && total > 0 {
                            if p.selected < convs.len() {
                                open_conv = Some(convs[p.selected].clone());
                            } else if let Some(pr) = projs.get(p.selected - convs.len()) {
                                new_proj = Some(pr.path.to_string());
                            }
                        }
                    });

                    ScrollArea::vertical().max_height(310.0).show(ui, |ui| {
                        if !convs.is_empty() {
                            ui.label(
                                RichText::new("RECENT CHATS")
                                    .size(10.5)
                                    .strong()
                                    .color(theme::TEXT_DIM),
                            );
                            ui.add_space(3.0);
                            for (i, c) in convs.iter().enumerate() {
                                let sel = i == p.selected;
                                let r = egui::Frame::new()
                                    .fill(theme::row_fill(sel, false))
                                    .corner_radius(CornerRadius::same(theme::RADIUS_FIELD))
                                    .inner_margin(Margin::symmetric(10, 6))
                                    .show(ui, |ui| {
                                        ui.set_width(ui.available_width());
                                        ui.horizontal(|ui| {
                                            ui.label(
                                                RichText::new(c.agent.label())
                                                    .size(11.0)
                                                    .strong()
                                                    .color(agent_accent(c.agent)),
                                            );
                                            ui.add(
                                                egui::Label::new(
                                                    RichText::new(&c.title)
                                                        .color(theme::TEXT_PRIMARY),
                                                )
                                                .truncate(),
                                            );
                                        });
                                    })
                                    .response
                                    .interact(Sense::click());
                                if r.hovered() {
                                    ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
                                    p.selected = i;
                                }
                                if r.clicked() {
                                    open_conv = Some(c.clone());
                                }
                            }
                        }

                        if !projs.is_empty() {
                            ui.add_space(8.0);
                            ui.label(
                                RichText::new("NEW CHAT IN PROJECT")
                                    .size(10.5)
                                    .strong()
                                    .color(theme::TEXT_DIM),
                            );
                            ui.add_space(3.0);
                            for (j, pr) in projs.iter().enumerate() {
                                let idx = convs.len() + j;
                                let sel = idx == p.selected;
                                let r = egui::Frame::new()
                                    .fill(theme::row_fill(sel, false))
                                    .corner_radius(CornerRadius::same(theme::RADIUS_FIELD))
                                    .inner_margin(Margin::symmetric(10, 6))
                                    .show(ui, |ui| {
                                        ui.set_width(ui.available_width());
                                        ui.horizontal(|ui| {
                                            icons::draw_icon(
                                                ui,
                                                12.0,
                                                theme::ACCENT,
                                                icons::paint_plus,
                                            );
                                            ui.label(
                                                RichText::new(pr.name).color(theme::TEXT_PRIMARY),
                                            );
                                            ui.add(
                                                egui::Label::new(
                                                    RichText::new(if pr.is_general() {
                                                        "No project".to_string()
                                                    } else {
                                                        shorten_home(pr.path)
                                                    })
                                                        .size(11.0)
                                                        .color(theme::TEXT_DIM),
                                                )
                                                .truncate(),
                                            );
                                        });
                                    })
                                    .response
                                    .interact(Sense::click());
                                if r.hovered() {
                                    ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
                                    p.selected = idx;
                                }
                                if r.clicked() {
                                    new_proj = Some(pr.path.to_string());
                                }
                            }
                        }
                    });
                });

            if let Some(c) = open_conv {
                app.modal = None;
                app.open_conversation(&c);
            } else if let Some(path) = new_proj {
                app.modal = None;
                let ag = app
                    .active_session
                    .as_ref()
                    .map(|s| s.agent)
                    .unwrap_or(AgentType::Agy);
                app.create_new_session(ag, path, None);
            } else if close {
                app.modal = None;
            } else {
                app.modal = Some(Modal::CommandPalette(p));
            }
        }
        Modal::AgentPicker => {
            let mut close = backdrop_clicked || ctx.input(|i| i.key_pressed(Key::Escape));
            let mut chosen: Option<AgentType> = None;
            let modal_w = (ctx.screen_rect().width() - 32.0).clamp(280.0, 360.0);

            egui::Window::new("agent_picker_modal")
                .title_bar(false)
                .collapsible(false)
                .resizable(false)
                .order(egui::Order::Foreground)
                .anchor(egui::Align2::CENTER_CENTER, [0.0, 0.0])
                .default_width(modal_w)
                .min_width(modal_w)
                .max_width(modal_w)
                .frame(modal_frame())
                .show(ctx, |ui| {
                    ui.horizontal(|ui| {
                        ui.label(
                            RichText::new("Select Agent")
                                .size(16.0)
                                .strong()
                                .color(theme::TEXT_PRIMARY),
                        );
                        ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                            if icons::icon_button(
                                ui,
                                26.0,
                                theme::BG_ELEVATED,
                                "Close (Esc)",
                                icons::paint_close,
                                theme::TEXT_MUTED,
                                theme::TEXT_PRIMARY,
                            )
                            .clicked()
                            {
                                close = true;
                            }
                        });
                    });
                    ui.add_space(10.0);

                    ui.vertical(|ui| {
                        ui.spacing_mut().item_spacing.y = 6.0;
                        for ag in AGENT_ORDER {
                            let (_, _, accent, _) = agent_meta(ag);
                            let selected = app.home_agent == ag;
                            let row_id = ui.make_persistent_id(("agent_picker_row", ag as u8));
                            let hovered = ui.rect_contains_pointer(
                                ui.ctx()
                                    .data(|d| d.get_temp::<egui::Rect>(row_id))
                                    .unwrap_or(egui::Rect::NOTHING),
                            );
                            let fill = theme::row_fill(selected, hovered);
                            let resp = egui::Frame::new()
                                .fill(fill)
                                .corner_radius(CornerRadius::same(theme::RADIUS_FIELD))
                                .inner_margin(Margin::symmetric(12, 9))
                                .show(ui, |ui| {
                                    ui.set_width(ui.available_width());
                                    ui.horizontal(|ui| {
                                        ui.spacing_mut().item_spacing.x = 10.0;
                                        icons::draw_icon(ui, 16.0, accent, |p, r, c| {
                                            icons::paint_agent_logo(ag, p, r, c);
                                        });
                                        ui.label(
                                            RichText::new(home_agent_short_label(ag))
                                                .size(13.5)
                                                .strong()
                                                .color(if selected {
                                                    theme::TEXT_PRIMARY
                                                } else {
                                                    theme::TEXT_BODY
                                                }),
                                        );
                                        if selected {
                                            ui.with_layout(
                                                Layout::right_to_left(Align::Center),
                                                |ui| {
                                                    icons::draw_icon(
                                                        ui,
                                                        13.0,
                                                        accent,
                                                        icons::paint_check,
                                                    );
                                                },
                                            );
                                        }
                                    });
                                })
                                .response
                                .interact(Sense::click());
                            ui.ctx().data_mut(|d| {
                                d.insert_temp(row_id, resp.rect);
                            });
                            if resp.hovered() {
                                ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
                            }
                            if resp.clicked() {
                                chosen = Some(ag);
                            }
                        }
                    });
                });

            if let Some(ag) = chosen {
                app.select_home_agent(ag);
            } else if close {
                app.modal = None;
            }
        }
        Modal::ModelPicker(mut picker) => {
            let mut close = backdrop_clicked;
            let mut chosen: Option<ModelOption> = None;
            let mut reset_default = false;
            let current_model = if picker.for_launch {
                app.launch_opts
                    .model_for(picker.target_agent)
                    .map(|s| s.to_string())
            } else {
                app.active_session.as_ref().and_then(|s| s.model.clone())
            };

            egui::Window::new("model_picker_modal")
                .title_bar(false)
                .collapsible(false)
                .resizable(false)
                .order(egui::Order::Foreground)
                .anchor(egui::Align2::CENTER_CENTER, [0.0, 0.0])
                .default_width(460.0)
                .min_width(460.0)
                .max_width(460.0)
                .frame(modal_frame())
                .show(ctx, |ui| {
                    ui.horizontal(|ui| {
                        ui.label(
                            RichText::new(if picker.for_launch {
                                format!("Select Model ({})", picker.target_agent.label())
                            } else {
                                "Select Model".to_string()
                            })
                            .size(16.0)
                            .strong()
                            .color(theme::TEXT_PRIMARY),
                        );
                        ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                            if icons::icon_button(
                                ui,
                                26.0,
                                theme::BG_ELEVATED,
                                "Close (Esc)",
                                icons::paint_close,
                                theme::TEXT_MUTED,
                                theme::TEXT_PRIMARY,
                            )
                            .clicked()
                            {
                                close = true;
                            }
                        });
                    });
                    ui.add_space(10.0);

                    let mut moved = false;
                    ui.input(|i| {
                        if i.key_pressed(Key::Escape) || i.key_pressed(Key::Q) {
                            close = true;
                        }
                        if !picker.loading && picker.error.is_none() {
                            // Row 0 is the default entry.
                            let last = picker.models.len();
                            if i.key_pressed(Key::ArrowDown) || i.key_pressed(Key::J) {
                                picker.selected = (picker.selected + 1).min(last);
                                moved = true;
                            }
                            if i.key_pressed(Key::ArrowUp) || i.key_pressed(Key::K) {
                                picker.selected = picker.selected.saturating_sub(1);
                                moved = true;
                            }
                            if i.key_pressed(Key::G) && !i.modifiers.shift {
                                picker.selected = 0;
                                moved = true;
                            }
                            if i.key_pressed(Key::G) && i.modifiers.shift {
                                picker.selected = last;
                                moved = true;
                            }
                            if i.key_pressed(Key::Enter) {
                                match picker.selected.checked_sub(1) {
                                    None => reset_default = true,
                                    Some(idx) => chosen = picker.models.get(idx).cloned(),
                                }
                            }
                        }
                    });

                    if picker.loading {
                        ui.horizontal(|ui| {
                            ui.spinner();
                            ui.label(RichText::new("Loading models...").color(theme::TEXT_MUTED));
                        });
                    } else if let Some(ref err) = picker.error {
                        ui.label(RichText::new(err).color(theme::RED));
                    } else {
                        ScrollArea::vertical().max_height(320.0).show(ui, |ui| {
                            {
                                let is_cur = current_model.is_none();
                                let def_resp = egui::Frame::new()
                                    .fill(theme::row_fill(picker.selected == 0, false))
                                    .corner_radius(CornerRadius::same(theme::RADIUS_FIELD))
                                    .inner_margin(Margin::symmetric(10, 8))
                                    .show(ui, |ui| {
                                        ui.set_width((ui.available_width() - 8.0).max(100.0));
                                        ui.horizontal(|ui| {
                                            ui.label(
                                                RichText::new(DEFAULT_MODEL_LABEL)
                                                    .strong()
                                                    .color(theme::TEXT_PRIMARY),
                                            );
                                            if is_cur {
                                                ui.with_layout(
                                                    Layout::right_to_left(Align::Center),
                                                    |ui| {
                                                        icons::draw_icon(
                                                            ui,
                                                            13.0,
                                                            theme::ACCENT,
                                                            icons::paint_check,
                                                        );
                                                    },
                                                );
                                            }
                                        });
                                        ui.label(
                                            RichText::new(default_model_description(
                                                picker.default_model.as_ref(),
                                            ))
                                            .size(11.0)
                                            .color(theme::TEXT_MUTED),
                                        );
                                    })
                                    .response
                                    .interact(Sense::click());
                                if def_resp.hovered() {
                                    ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
                                    picker.selected = 0;
                                }
                                if picker.selected == 0 && moved {
                                    def_resp.scroll_to_me(Some(Align::Center));
                                }
                                if def_resp.clicked() {
                                    reset_default = true;
                                }
                                ui.add_space(4.0);
                            }

                            for (idx, opt) in picker.models.iter().enumerate() {
                                let is_cur = current_model.as_deref() == Some(opt.value.as_str());
                                let is_sel = idx + 1 == picker.selected;
                                let resp = egui::Frame::new()
                                    .fill(theme::row_fill(is_sel, false))
                                    .corner_radius(CornerRadius::same(theme::RADIUS_FIELD))
                                    .inner_margin(Margin::symmetric(10, 8))
                                    .show(ui, |ui| {
                                        ui.set_width((ui.available_width() - 8.0).max(100.0));
                                        ui.horizontal(|ui| {
                                            ui.label(
                                                RichText::new(&opt.label)
                                                    .strong()
                                                    .color(theme::TEXT_PRIMARY),
                                            );
                                            if is_cur {
                                                ui.with_layout(
                                                    Layout::right_to_left(Align::Center),
                                                    |ui| {
                                                        icons::draw_icon(
                                                            ui,
                                                            13.0,
                                                            theme::ACCENT,
                                                            icons::paint_check,
                                                        );
                                                    },
                                                );
                                            }
                                        });
                                    })
                                    .response
                                    .interact(Sense::click());
                                if resp.hovered() {
                                    ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
                                    picker.selected = idx + 1;
                                }
                                if is_sel && moved {
                                    resp.scroll_to_me(Some(Align::Center));
                                }
                                if resp.clicked() {
                                    chosen = Some(opt.clone());
                                }
                            }
                        });
                    }
                });

            if reset_default {
                app.modal = None;
                if picker.for_launch {
                    app.launch_opts
                        .set_model_for(picker.target_agent, None, None, None);
                } else {
                    app.apply_model(None);
                }
            } else if let Some(opt) = chosen {
                app.modal = None;
                if picker.for_launch {
                    app.launch_opts.set_model_for(
                        picker.target_agent,
                        Some(opt.value),
                        Some(opt.label),
                        opt.efforts,
                    );
                } else {
                    app.apply_model(Some(opt.value));
                }
            } else if close {
                app.modal = None;
            } else {
                app.modal = Some(Modal::ModelPicker(picker));
            }
        }
        Modal::Options(opts) => {
            // An open menu owns Escape and the click that dismisses it.
            let menu_open = ctx.memory(|m| m.any_popup_open());
            let mut close =
                !menu_open && (backdrop_clicked || ctx.input(|i| i.key_pressed(Key::Escape)));
            let active_session = (!opts.for_launch)
                .then(|| app.active_session.clone())
                .flatten();
            if !opts.for_launch && active_session.is_none() {
                app.modal = None;
                return;
            }
            let agent = active_session
                .as_ref()
                .map(|s| s.agent)
                .unwrap_or(app.home_agent);
            let is_running = active_session
                .as_ref()
                .is_some_and(|s| s.status == SessionStatus::Running);

            app.ensure_extensions_loaded(agent);
            if opts.for_launch && agent == AgentType::Native {
                app.ensure_native_billing_data();
            }
            let billing_mode = app.native_billing_mode();
            let mut switch_billing = None;
            let ext_data = app.extensions_for(agent).cloned();
            let ext_error = app.extensions_error(agent).map(str::to_owned);

            let mut pending_session_action: Option<SessionOptionsAction> = None;
            let mut retry_extensions = false;
            let mut open_extensions = false;

            let modal_w = (ctx.screen_rect().width() - 32.0).clamp(320.0, 520.0);
            let max_body_h = options_modal_body_height(ctx.screen_rect().height());

            egui::Window::new("options_modal")
                .title_bar(false)
                .collapsible(false)
                .resizable(false)
                .order(egui::Order::Foreground)
                .anchor(egui::Align2::CENTER_CENTER, [0.0, 0.0])
                .default_width(modal_w)
                .min_width(modal_w)
                .max_width(modal_w)
                .frame(modal_frame())
                .show(ctx, |ui| {
                    ui.horizontal(|ui| {
                        ui.vertical(|ui| {
                            ui.spacing_mut().item_spacing.y = 2.0;
                            ui.label(
                                RichText::new(if opts.for_launch {
                                    "Launch options"
                                } else {
                                    "Options"
                                })
                                .size(16.0)
                                .strong()
                                .color(theme::TEXT_PRIMARY),
                            );
                            let subtitle = if opts.for_launch {
                                format!("Defaults for next {} chat", agent.label())
                            } else if is_running {
                                "Locked while turn is running".to_string()
                            } else {
                                format!("Current {} session", agent.label())
                            };
                            ui.label(RichText::new(subtitle).size(11.0).color(if is_running {
                                theme::AMBER
                            } else {
                                theme::TEXT_DIM
                            }));
                        });
                        ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                            if icons::icon_button(
                                ui,
                                26.0,
                                theme::BG_ELEVATED,
                                "Close (Esc)",
                                icons::paint_close,
                                theme::TEXT_MUTED,
                                theme::TEXT_PRIMARY,
                            )
                            .clicked()
                            {
                                close = true;
                            }
                        });
                    });

                    ui.add_space(12.0);

                    if agent == AgentType::Native {
                        // Billing mode: switchable for the next chat, fixed for an open one.
                        ui.horizontal(|ui| {
                            ui.label(RichText::new("Billing").size(12.0).color(theme::TEXT_MUTED));
                            match &active_session {
                                Some(s) => {
                                    ui.label(
                                        RichText::new(native_billing_label(s.billing_mode))
                                            .size(12.0)
                                            .color(theme::TEXT_PRIMARY),
                                    );
                                }
                                None => {
                                    let mode = billing_mode;
                                    if ui
                                        .button(format!("{} (switch)", mode.label()))
                                        .on_hover_text("Switch billing mode (API key / Local)")
                                        .clicked()
                                    {
                                        switch_billing = Some(mode.other());
                                    }
                                }
                            }
                        });
                        ui.add_space(10.0);
                    }

                    ScrollArea::vertical()
                        .id_salt("options_modal_scroll")
                        .max_height(max_body_h)
                        // A window starts short; let long content use the full height.
                        .min_scrolled_height(max_body_h)
                        .auto_shrink([false, true])
                        .show(ui, |ui| {
                            egui::Frame::new()
                                .inner_margin(Margin {
                                    left: 0,
                                    right: 12,
                                    top: 0,
                                    bottom: 0,
                                })
                                .show(ui, |ui| {
                                    ui.set_width(ui.available_width());
                                    if let Some(ref s) = active_session {
                                        let mut view = active_session_options_view(s);
                                        app.ensure_session_efforts();
                                        view.efforts = app.session_efforts();
                                        view.browser =
                                            app.browser.status(&s.session_id).map(|status| {
                                                BrowserOptionsView {
                                                    status,
                                                    pending: app.browser.pending(),
                                                    error: app.browser.error(),
                                                }
                                            });
                                        let card_out = draw_unified_options_body(
                                            ui,
                                            ui.id().with("options_modal_active_body"),
                                            s.agent,
                                            &view,
                                            !is_running,
                                            ext_data.as_ref(),
                                            ext_error.as_deref(),
                                        );
                                        pending_session_action = card_out.action;
                                        open_extensions = card_out.open_extensions;
                                        retry_extensions = card_out.retry_extensions;
                                    } else {
                                        let view = launch_options_view(&app.launch_opts, agent);
                                        let card_out = draw_unified_options_body(
                                            ui,
                                            ui.id().with("options_modal_launch_body"),
                                            agent,
                                            &view,
                                            true,
                                            ext_data.as_ref(),
                                            ext_error.as_deref(),
                                        );
                                        if let Some(action) = card_out.action {
                                            apply_launch_options_action(
                                                &mut app.launch_opts,
                                                agent,
                                                ext_data.as_ref(),
                                                action,
                                            );
                                        }
                                        open_extensions = card_out.open_extensions;
                                        retry_extensions = card_out.retry_extensions;
                                    }
                                });
                        });
                });

            if let Some(mode) = switch_billing {
                app.select_native_billing(mode);
            }
            if retry_extensions {
                app.fetch_extensions(agent);
            }
            if let Some(action) = pending_session_action
                && let Some(ref s) = active_session
            {
                apply_session_options_action(app, s, ext_data.as_ref(), action);
            }
            if open_extensions {
                close = true;
                manage_chat_extensions(app, agent);
            }

            if close {
                app.modal = None;
            } else {
                app.modal = Some(Modal::Options(opts));
            }
        }
        Modal::Commands(cmds) => {
            let mut close = backdrop_clicked || ctx.input(|i| i.key_pressed(Key::Escape));
            let active_session = (!cmds.for_launch)
                .then(|| app.active_session.clone())
                .flatten();
            if !cmds.for_launch && active_session.is_none() {
                app.modal = None;
                return;
            }
            let agent = active_session
                .as_ref()
                .map(|s| s.agent)
                .unwrap_or(app.home_agent);
            let is_running = active_session
                .as_ref()
                .is_some_and(|s| s.status == SessionStatus::Running);
            let send_will_insert = commands_send_will_insert(
                cmds.for_launch || active_session.is_none(),
                is_running,
                app.queued_messages.len(),
                app.opening_session,
            );

            let mut clicked_cmd: Option<QuickCommand> = None;
            let modal_w = (ctx.screen_rect().width() - 32.0).clamp(320.0, 540.0);
            let max_body_h = (ctx.screen_rect().height() - 180.0).clamp(200.0, 560.0);

            egui::Window::new("commands_modal")
                .title_bar(false)
                .collapsible(false)
                .resizable(false)
                .order(egui::Order::Foreground)
                .anchor(egui::Align2::CENTER_CENTER, [0.0, 0.0])
                .default_width(modal_w)
                .min_width(modal_w)
                .max_width(modal_w)
                .frame(modal_frame())
                .show(ctx, |ui| {
                    ui.horizontal(|ui| {
                        ui.vertical(|ui| {
                            ui.spacing_mut().item_spacing.y = 2.0;
                            ui.label(
                                RichText::new(format!("Commands · {}", agent.label()))
                                    .size(16.0)
                                    .strong()
                                    .color(theme::TEXT_PRIMARY),
                            );
                            ui.label(
                                RichText::new(if send_will_insert {
                                    "Commands insert into draft"
                                } else {
                                    "Send = instant · Insert = draft"
                                })
                                .size(11.0)
                                .color(theme::TEXT_DIM),
                            );
                        });
                        ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                            if icons::icon_button(
                                ui,
                                26.0,
                                theme::BG_ELEVATED,
                                "Close (Esc)",
                                icons::paint_close,
                                theme::TEXT_MUTED,
                                theme::TEXT_PRIMARY,
                            )
                            .clicked()
                            {
                                close = true;
                            }
                        });
                    });

                    ui.add_space(12.0);

                    ScrollArea::vertical()
                        .id_salt("commands_modal_scroll")
                        .max_height(max_body_h)
                        .auto_shrink([false, true])
                        .show(ui, |ui| {
                            egui::Frame::new()
                                .inner_margin(Margin {
                                    left: 0,
                                    right: 6,
                                    top: 0,
                                    bottom: 0,
                                })
                                .show(ui, |ui| {
                                    ui.set_width(ui.available_width());
                                    clicked_cmd = draw_quick_commands_body(
                                        ui,
                                        ui.id().with("commands_modal_body"),
                                        agent,
                                        send_will_insert,
                                        theme::BG_SUBTLE,
                                    );
                                });
                        });
                });

            if let Some(cmd) = clicked_cmd {
                app.run_quick_command(&cmd);
            } else if close {
                app.modal = None;
            } else {
                app.modal = Some(Modal::Commands(cmds));
            }
        }
        Modal::Handoff(boxed) => {
            let mut handoff = *boxed;
            let esc = ctx.input(|i| i.key_pressed(Key::Escape));
            // Esc first collapses the inline model list, then closes the modal.
            let mut close = backdrop_clicked || (esc && !handoff.model_open);
            if esc && handoff.model_open {
                handoff.model_open = false;
            }
            let mut confirm = false;
            let mut chosen_target: Option<AgentType> = None;
            let handoff_w = (ctx.screen_rect().width() - 32.0).clamp(300.0, 500.0);
            // Room left for the fields once title, buttons and margins are placed.
            let body_h = (ctx.screen_rect().height() - 150.0).max(160.0);

            egui::Window::new("handoff_modal")
                .title_bar(false)
                .collapsible(false)
                .resizable(false)
                .order(egui::Order::Foreground)
                .anchor(egui::Align2::CENTER_CENTER, [0.0, 0.0])
                .default_width(handoff_w)
                .min_width(handoff_w)
                .max_width(handoff_w)
                .frame(modal_frame())
                .show(ctx, |ui| {
                    ui.horizontal(|ui| {
                        ui.label(
                            RichText::new("Handoff")
                                .size(15.5)
                                .strong()
                                .color(theme::TEXT_PRIMARY),
                        );
                        ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                            if icons::icon_button(
                                ui,
                                26.0,
                                theme::BG_ELEVATED,
                                "Close (Esc)",
                                icons::paint_close,
                                theme::TEXT_MUTED,
                                theme::TEXT_PRIMARY,
                            )
                            .clicked()
                            {
                                close = true;
                            }
                        });
                    });
                    ui.add_space(10.0);

                    ScrollArea::vertical()
                        .id_salt("handoff_body")
                        .max_height(body_h)
                        .auto_shrink([false, true])
                        .show(ui, |ui| {
                            ui.set_width(ui.available_width());
                            draw_handoff_field_label(ui, "Agent");
                            chosen_target = draw_handoff_agents(ui, handoff.target);
                            ui.add_space(12.0);

                            let target = handoff.target.unwrap_or(handoff.source);
                            ui.add_enabled_ui(handoff.target.is_some(), |ui| {
                                draw_handoff_field_label(ui, "Model");
                                let model_label = app.handoff_model_label(&handoff, target);
                                let keeps_session_model = app.handoff_keeps_session_model(&handoff);
                                let toggle = draw_select_button(
                                    ui,
                                    &model_label,
                                    ui.available_width(),
                                    handoff.model_open,
                                );
                                if toggle.clicked() {
                                    handoff.model_open = !handoff.model_open;
                                }
                                if handoff.models_loading {
                                    ui.add_space(3.0);
                                    ui.label(
                                        RichText::new("Loading models…")
                                            .size(11.0)
                                            .color(theme::TEXT_DIM),
                                    );
                                }
                                if let Some(ref err) = handoff.models_error {
                                    ui.add_space(3.0);
                                    ui.label(
                                        RichText::new(format!("Could not load models: {err}"))
                                            .size(11.0)
                                            .color(theme::AMBER),
                                    );
                                }
                                if handoff.model_open {
                                    ui.add_space(5.0);
                                    ui.add(theme::Field(
                                        TextEdit::singleline(&mut handoff.model_filter)
                                            .id_salt("handoff_model_filter")
                                            .desired_width(f32::INFINITY)
                                            .hint_text(
                                                RichText::new("Filter models…")
                                                    .color(theme::TEXT_DIM),
                                            ),
                                    ));
                                    ui.add_space(4.0);
                                    let needle = handoff.model_filter.trim().to_lowercase();
                                    // The default row says what picking it would send,
                                    // whatever is selected now.
                                    let mut default_choice = handoff.clone();
                                    default_choice.model_choice = Some(None);
                                    let default_keeps =
                                        app.handoff_keeps_session_model(&default_choice);
                                    let default_label =
                                        app.handoff_model_label(&default_choice, target);
                                    let current_value = match &handoff.model_choice {
                                        _ if keeps_session_model => None,
                                        Some(Some(opt)) => Some(opt.value.clone()),
                                        Some(None) => None,
                                        None => {
                                            app.launch_opts.model_for(target).map(str::to_string)
                                        }
                                    };
                                    let mut picked: Option<Option<ModelOption>> = None;
                                    egui::Frame::new()
                                        .stroke(Stroke::new(1.0_f32, theme::BORDER))
                                        .corner_radius(CornerRadius::same(theme::RADIUS_BOX))
                                        .inner_margin(Margin::symmetric(6, 6))
                                        .show(ui, |ui| {
                                            ui.set_width(ui.available_width());
                                            ScrollArea::vertical()
                                                .id_salt("handoff_model_list")
                                                .max_height(140.0)
                                                .auto_shrink([false, true])
                                                .show(ui, |ui| {
                                                    ui.set_width(ui.available_width());
                                                    theme::apply_row_style(ui);
                                                    let rows = std::iter::once(None).chain(
                                                        handoff
                                                            .models
                                                            .iter()
                                                            .filter(|m| {
                                                                // Hidden only when the default
                                                                // row already stands for it.
                                                                default_keeps
                                                                    || !hides_model(
                                                                        handoff
                                                                            .default_model
                                                                            .as_ref(),
                                                                        &m.value,
                                                                        current_value.as_deref(),
                                                                    )
                                                            })
                                                            .filter(|m| {
                                                                needle.is_empty()
                                                                    || m.label
                                                                        .to_lowercase()
                                                                        .contains(&needle)
                                                                    || m.value
                                                                        .to_lowercase()
                                                                        .contains(&needle)
                                                            })
                                                            .map(Some),
                                                    );
                                                    for row in rows {
                                                        let (label, is_cur) = match row {
                                                            None => (
                                                                default_label.clone(),
                                                                current_value.is_none(),
                                                            ),
                                                            Some(m) => (
                                                                m.label.clone(),
                                                                current_value.as_deref()
                                                                    == Some(m.value.as_str()),
                                                            ),
                                                        };
                                                        let mut text = LayoutJob::default();
                                                        text.append(
                                                            &label,
                                                            0.0,
                                                            TextFormat::simple(
                                                                FontId::proportional(12.0),
                                                                theme::TEXT_PRIMARY,
                                                            ),
                                                        );
                                                        if row.is_none() && !default_keeps {
                                                            let desc = default_model_description(
                                                                handoff.default_model.as_ref(),
                                                            );
                                                            text.append(
                                                                &format!("\n{desc}"),
                                                                0.0,
                                                                TextFormat::simple(
                                                                    FontId::proportional(11.0),
                                                                    theme::TEXT_MUTED,
                                                                ),
                                                            );
                                                        }
                                                        let mut btn = egui::Button::new(text)
                                                            .corner_radius(CornerRadius::same(
                                                                theme::RADIUS_FIELD,
                                                            ))
                                                            .stroke(Stroke::NONE)
                                                            .min_size(vec2(
                                                                ui.available_width(),
                                                                26.0,
                                                            ));
                                                        if is_cur {
                                                            btn = btn.fill(theme::ACCENT_SOFT);
                                                        }
                                                        let resp = ui.add(btn);
                                                        if resp.hovered() {
                                                            ui.ctx().set_cursor_icon(
                                                                egui::CursorIcon::PointingHand,
                                                            );
                                                        }
                                                        if resp.clicked() {
                                                            picked = Some(row.cloned());
                                                        }
                                                    }
                                                });
                                        });
                                    if let Some(choice) = picked {
                                        handoff.pick_model(choice);
                                    }
                                }
                            });
                            ui.add_space(12.0);

                            draw_handoff_field_label(ui, "Context");
                            draw_handoff_context_options(app, ui, &mut handoff);
                            ui.add_space(12.0);

                            draw_handoff_field_label(ui, "What to do next (optional)");
                            draw_handoff_next_request(ui, &mut handoff);
                        });
                    ui.add_space(14.0);

                    ui.horizontal(|ui| {
                        ui.spacing_mut().item_spacing.x = 8.0;
                        let cancel = ui.add(
                            egui::Button::new(
                                RichText::new("Cancel").size(12.0).color(theme::TEXT_BODY),
                            )
                            .fill(theme::BG_ELEVATED)
                            .stroke(Stroke::new(1.0_f32, theme::BORDER))
                            .corner_radius(CornerRadius::same(theme::RADIUS_PILL))
                            .min_size(vec2(64.0, 30.0)),
                        );
                        if cancel.hovered() {
                            ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
                        }
                        if cancel.clicked() {
                            close = true;
                        }
                        ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                            let btn = ui.add_enabled(
                                handoff.target.is_some()
                                    && app.handoff_mode_available(&handoff, handoff.mode),
                                egui::Button::new(
                                    RichText::new("Continue")
                                        .size(12.5)
                                        .strong()
                                        .color(theme::BG_BASE),
                                )
                                .fill(theme::ACCENT)
                                .stroke(Stroke::NONE)
                                .corner_radius(CornerRadius::same(theme::RADIUS_PILL))
                                .min_size(vec2(110.0, 30.0)),
                            );
                            if btn.enabled() && btn.hovered() {
                                ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
                            }
                            if btn.clicked() {
                                confirm = true;
                            }
                        });
                    });
                });

            if let Some(target) = chosen_target {
                app.handoff_choose(&mut handoff, target);
            }
            if confirm {
                app.confirm_handoff(&handoff);
            } else if close {
                app.modal = None;
            } else {
                app.modal = Some(Modal::Handoff(Box::new(handoff)));
            }
        }
        Modal::BrowseInstall => crate::browse_ui::draw_install_modal(app, ctx, backdrop_clicked),
        Modal::Rewind(rw) => {
            let pending = app.rewind.pending.is_some();
            let agent = app
                .active_session
                .as_ref()
                .map_or(AgentType::Claude, |s| s.agent);
            let mut close =
                !pending && (backdrop_clicked || ctx.input(|i| i.key_pressed(Key::Escape)));
            // Ignore an Enter carried over from the composer: wait one frame, no text focus.
            let seen_id = egui::Id::new("rewind_modal_seen")
                .with(&rw.session_id)
                .with(rw.target.seq);
            let seen: bool = ctx.data(|d| d.get_temp(seen_id)).unwrap_or(false);
            ctx.data_mut(|d| d.insert_temp(seen_id, true));
            let mut confirm = !pending
                && seen
                && !ctx.wants_keyboard_input()
                && ctx.input(|i| i.key_pressed(Key::Enter));
            let rw_w = (ctx.screen_rect().width() - 32.0).clamp(300.0, 440.0);

            egui::Window::new("rewind_modal")
                .title_bar(false)
                .collapsible(false)
                .resizable(false)
                .order(egui::Order::Foreground)
                .anchor(egui::Align2::CENTER_CENTER, [0.0, 0.0])
                .default_width(rw_w)
                .min_width(rw_w)
                .max_width(rw_w)
                .frame(modal_frame())
                .show(ctx, |ui| {
                    ui.label(
                        RichText::new("Rewind to this turn?")
                            .size(15.5)
                            .strong()
                            .color(theme::TEXT_PRIMARY),
                    );
                    ui.add_space(10.0);
                    let files = rw.target.files_changed.as_deref().unwrap_or(&[]);
                    if files.is_empty() {
                        ui.label(
                            RichText::new("No changed files reported.")
                                .size(12.0)
                                .color(theme::TEXT_MUTED),
                        );
                    } else {
                        ui.label(
                            RichText::new("Files to restore")
                                .size(11.0)
                                .strong()
                                .color(theme::TEXT_MUTED),
                        );
                        ui.add_space(4.0);
                        ScrollArea::vertical()
                            .id_salt("rewind_files")
                            .max_height(140.0)
                            .auto_shrink([false, true])
                            .show(ui, |ui| {
                                for f in files {
                                    ui.add(
                                        egui::Label::new(
                                            RichText::new(f)
                                                .size(11.5)
                                                .monospace()
                                                .color(theme::TEXT_BODY),
                                        )
                                        .wrap_mode(egui::TextWrapMode::Truncate)
                                        .selectable(false),
                                    );
                                }
                            });
                    }
                    ui.add_space(10.0);
                    ui.label(
                        RichText::new(crate::rewind::conversation_line(agent))
                            .size(12.0)
                            .color(theme::TEXT_BODY),
                    );
                    ui.label(
                        RichText::new("A safety snapshot is taken first.")
                            .size(11.0)
                            .color(theme::TEXT_DIM),
                    );
                    if let Some(err) = &rw.error {
                        ui.add_space(8.0);
                        ui.label(RichText::new(err).size(11.5).color(theme::RED));
                    }
                    ui.add_space(14.0);
                    ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                        ui.spacing_mut().item_spacing.x = 8.0;
                        let btn = ui.add_enabled(
                            !pending,
                            egui::Button::new(
                                RichText::new(if pending { "Rewinding…" } else { "Rewind" })
                                    .size(12.5)
                                    .strong()
                                    .color(theme::BG_BASE),
                            )
                            .fill(theme::ACCENT)
                            .stroke(Stroke::NONE)
                            .corner_radius(CornerRadius::same(theme::RADIUS_PILL))
                            .min_size(vec2(96.0, 30.0)),
                        );
                        if btn.hovered() {
                            ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
                        }
                        if btn.clicked() {
                            confirm = true;
                        }
                        let cancel = ui.add_enabled(
                            !pending,
                            egui::Button::new(
                                RichText::new("Cancel").size(12.0).color(theme::TEXT_BODY),
                            )
                            .fill(theme::BG_ELEVATED)
                            .stroke(Stroke::new(1.0_f32, theme::BORDER))
                            .corner_radius(CornerRadius::same(theme::RADIUS_PILL))
                            .min_size(vec2(72.0, 30.0)),
                        );
                        if cancel.clicked() {
                            close = true;
                        }
                    });
                });

            if confirm || close {
                ctx.data_mut(|d| d.remove_temp::<bool>(seen_id));
            }
            if confirm {
                app.confirm_rewind();
            } else if close {
                app.modal = None;
            }
        }
        Modal::SideDiff(diff_modal) => {
            let mut close = backdrop_clicked || ctx.input(|i| i.key_pressed(Key::Escape));
            let modal_w = (ctx.screen_rect().width() - 48.0).clamp(360.0, 760.0);
            let modal_h = (ctx.screen_rect().height() - 96.0).clamp(240.0, 560.0);

            egui::Window::new("side_diff_modal")
                .title_bar(false)
                .collapsible(false)
                .resizable(false)
                .order(egui::Order::Foreground)
                .anchor(egui::Align2::CENTER_CENTER, [0.0, 0.0])
                .default_width(modal_w)
                .min_width(modal_w)
                .max_width(modal_w)
                .frame(modal_frame())
                .show(ctx, |ui| {
                    ui.horizontal(|ui| {
                        ui.vertical(|ui| {
                            ui.label(
                                RichText::new("Parallel agent diff")
                                    .size(15.5)
                                    .strong()
                                    .color(theme::TEXT_PRIMARY),
                            );
                            if let Some(branch) = diff_modal.branch.as_deref() {
                                ui.label(
                                    RichText::new(branch)
                                        .monospace()
                                        .size(11.5)
                                        .color(theme::TEXT_DIM),
                                );
                            }
                        });
                        ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                            if icons::icon_button(
                                ui,
                                24.0,
                                theme::BG_ELEVATED,
                                "Close (Esc)",
                                icons::paint_close,
                                theme::TEXT_MUTED,
                                theme::TEXT_PRIMARY,
                            )
                            .clicked()
                            {
                                close = true;
                            }
                        });
                    });
                    ui.add_space(10.0);
                    egui::Frame::new()
                        .fill(theme::BG_BASE)
                        .stroke(Stroke::new(1.0_f32, theme::BORDER))
                        .corner_radius(CornerRadius::same(theme::RADIUS_BOX))
                        .inner_margin(Margin::same(10))
                        .show(ui, |ui| {
                            ScrollArea::both()
                                .id_salt("side_diff_scroll")
                                .max_height(modal_h)
                                .auto_shrink([false, false])
                                .show(ui, |ui| {
                                    if diff_modal.loading {
                                        ui.label(
                                            RichText::new("Loading diff…")
                                                .size(12.0)
                                                .color(theme::TEXT_MUTED),
                                        );
                                    } else if let Some(err) = diff_modal.error.as_deref() {
                                        ui.label(RichText::new(err).size(12.0).color(theme::RED));
                                    } else {
                                        let text = diff_modal
                                            .diff
                                            .as_deref()
                                            .filter(|d| !d.is_empty())
                                            .unwrap_or("No changes");
                                        ui.add(
                                            egui::Label::new(
                                                RichText::new(text)
                                                    .monospace()
                                                    .size(11.5)
                                                    .color(theme::TEXT_BODY),
                                            )
                                            .selectable(true),
                                        );
                                    }
                                });
                        });
                    ui.add_space(12.0);
                    ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                        let btn = ui.add(
                            egui::Button::new(
                                RichText::new("Close").size(12.0).color(theme::TEXT_PRIMARY),
                            )
                            .fill(theme::BG_ELEVATED)
                            .stroke(Stroke::new(1.0_f32, theme::BORDER))
                            .corner_radius(CornerRadius::same(theme::RADIUS_PILL))
                            .min_size(vec2(72.0, 28.0)),
                        );
                        if btn.clicked() {
                            close = true;
                        }
                    });
                });
            if close {
                app.modal = None;
            }
        }
        Modal::QuotaDetail => {
            let mut close = backdrop_clicked;
            let mut do_refresh = false;

            egui::Window::new("quota_detail_modal")
                .title_bar(false)
                .collapsible(false)
                .resizable(false)
                .order(egui::Order::Foreground)
                .anchor(egui::Align2::CENTER_CENTER, [0.0, 0.0])
                .default_width(500.0)
                .min_width(500.0)
                .max_width(500.0)
                .frame(modal_frame())
                .show(ctx, |ui| {
                    ui.input(|i| {
                        if i.key_pressed(Key::Escape)
                            || i.key_pressed(Key::Q)
                            || i.key_pressed(Key::Enter)
                        {
                            close = true;
                        }
                        if i.key_pressed(Key::R) {
                            do_refresh = true;
                        }
                    });

                    ui.horizontal(|ui| {
                        ui.label(
                            RichText::new("Subscriptions & Quotas")
                                .size(16.0)
                                .strong()
                                .color(theme::TEXT_PRIMARY),
                        );
                        ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                            if icons::icon_button(
                                ui,
                                26.0,
                                theme::BG_ELEVATED,
                                "Close (Esc)",
                                icons::paint_close,
                                theme::TEXT_MUTED,
                                theme::TEXT_PRIMARY,
                            )
                            .clicked()
                            {
                                close = true;
                            }
                            if icons::icon_button(
                                ui,
                                26.0,
                                theme::BG_ELEVATED,
                                "Refresh quotas (r)",
                                icons::paint_refresh,
                                theme::TEXT_MUTED,
                                theme::TEXT_PRIMARY,
                            )
                            .clicked()
                            {
                                do_refresh = true;
                            }
                        });
                    });
                    ui.add_space(4.0);
                    ui.label(
                        RichText::new("Remaining capacity across all configured subscriptions")
                            .size(11.8)
                            .color(theme::TEXT_DIM),
                    );
                    ui.add_space(12.0);

                    if let Some(ref q) = app.quota {
                        draw_quota_card(
                            ui,
                            "Gemini Pro — Gemini Models",
                            "agy",
                            theme::AGY,
                            q.agy.five_hour_remaining,
                            q.agy.five_hour_resets.as_deref(),
                            q.agy.weekly_remaining,
                            q.agy.weekly_resets.as_deref(),
                            q.agy.error.as_deref(),
                        );
                        ui.add_space(8.0);

                        if let Some(ref sec) = q.agy.secondary {
                            draw_quota_card(
                                ui,
                                "Gemini Pro — Claude Included",
                                "agy",
                                theme::CLAUDE,
                                sec.five_hour_remaining,
                                sec.five_hour_resets.as_deref(),
                                sec.weekly_remaining,
                                sec.weekly_resets.as_deref(),
                                None,
                            );
                            ui.add_space(8.0);
                        }

                        draw_quota_card(
                            ui,
                            "Claude Subscription",
                            "claude",
                            theme::CLAUDE,
                            q.claude.five_hour_remaining,
                            q.claude.five_hour_resets.as_deref(),
                            q.claude.weekly_remaining,
                            q.claude.weekly_resets.as_deref(),
                            q.claude.error.as_deref(),
                        );
                    } else {
                        ui.horizontal(|ui| {
                            ui.spinner();
                            ui.label(
                                RichText::new("Loading subscription quotas...")
                                    .color(theme::TEXT_DIM),
                            );
                        });
                    }
                });

            if do_refresh {
                app.status_text = "Refreshing quotas...".to_string();
                app.fetch_quota(true);
            }
            if close {
                app.modal = None;
            }
        }
        Modal::Help => {
            let vim_mode = app.connection.settings.vim_mode;
            let mut close = backdrop_clicked;

            egui::Window::new("help_modal")
                .title_bar(false)
                .collapsible(false)
                .resizable(false)
                .order(egui::Order::Foreground)
                .anchor(egui::Align2::CENTER_CENTER, [0.0, 0.0])
                .default_width(540.0)
                .min_width(540.0)
                .max_width(540.0)
                .frame(modal_frame())
                .show(ctx, |ui| {
                    ui.input(|i| {
                        if i.key_pressed(Key::Escape)
                            || i.key_pressed(Key::Q)
                            || i.key_pressed(Key::Enter)
                        {
                            close = true;
                        }
                    });

                    ui.horizontal(|ui| {
                        ui.label(
                            RichText::new("lazytillr Keybindings")
                                .size(16.0)
                                .strong()
                                .color(theme::TEXT_PRIMARY),
                        );
                        ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                            if icons::icon_button(
                                ui,
                                26.0,
                                theme::BG_ELEVATED,
                                "Close (Esc / q)",
                                icons::paint_close,
                                theme::TEXT_MUTED,
                                theme::TEXT_PRIMARY,
                            )
                            .clicked()
                            {
                                close = true;
                            }
                        });
                    });
                    ui.add_space(12.0);

                    let section = |ui: &mut Ui, title: &str, rows: &[(&str, &str)]| {
                        ui.label(
                            RichText::new(title)
                                .size(11.5)
                                .strong()
                                .color(theme::ACCENT),
                        );
                        ui.add_space(4.0);
                        for (k, desc) in rows {
                            ui.horizontal(|ui| {
                                ui.add_sized(
                                    vec2(148.0, 18.0),
                                    egui::Label::new(
                                        RichText::new(*k)
                                            .monospace()
                                            .size(11.8)
                                            .color(theme::TEXT_PRIMARY),
                                    ),
                                );
                                ui.label(RichText::new(*desc).size(12.2).color(theme::TEXT_MUTED));
                            });
                        }
                        ui.add_space(10.0);
                    };

                    section(
                        ui,
                        "NAVIGATION",
                        &[
                            ("Type", "Always goes to the prompt"),
                            ("PgUp / PgDn", "Scroll the chat"),
                            ("Up / Down", "Scroll the chat (empty prompt)"),
                            ("Esc", "Close popup, search or settings; clear selection"),
                        ],
                    );
                    section(
                        ui,
                        "SIDEBAR (after Ctrl+B / Alt+E / Alt+h)",
                        &[
                            ("Up/Down · PgUp/PgDn", "Move selection"),
                            ("Home / End", "First / last conversation"),
                            ("Enter", "Open conversation"),
                            ("Esc / typing", "Back to the prompt"),
                        ],
                    );

                    let mut composer_keys: Vec<(&str, &str)> = if vim_mode {
                        vec![
                            ("Esc", "INSERT -> NORMAL"),
                            (
                                "i / a / I / A / o",
                                "NORMAL -> INSERT (or click the prompt)",
                            ),
                        ]
                    } else {
                        Vec::new()
                    };
                    composer_keys.extend([
                        (
                            "Enter / Shift+Enter",
                            "Send (or queue while running) / newline",
                        ),
                        ("Ctrl+Enter", "Send now in a parallel agent"),
                        ("Ctrl+v / Ctrl+x", "Paste image / remove last image"),
                        ("Alt+y / Alt+Y", "Copy last reply / last code block"),
                    ]);
                    section(ui, "COMPOSER & CLIPBOARD", &composer_keys);

                    section(
                        ui,
                        "ACTIONS",
                        &[
                            ("Ctrl+N / Alt+n", "New chat modal"),
                            ("Ctrl+Shift+N / Alt+N", "New chat in the current folder"),
                            ("Ctrl+K / Ctrl+P", "Quick command palette"),
                            ("Ctrl+B / Alt+E / Alt+b", "Toggle sidebar"),
                            ("Ctrl+M / Alt+m", "Switch model"),
                            ("Alt+i", "Cycle reasoning effort"),
                            ("Ctrl+O", "Options (also /options)"),
                            ("/ in composer", "Open slash commands"),
                            ("Alt+c", "Toggle Claude Chrome"),
                            ("Alt+T", "Toggle all thinking & tool details"),
                            ("Alt+1..9", "Send quick reply option"),
                            ("Alt+x", "Cancel running turn"),
                            ("Ctrl+R / Alt+r", "Refresh sessions, quota & system"),
                            ("Alt+U", "All subscriptions & quotas overview"),
                            ("Alt+s", "Toggle Settings & System right sidebar"),
                            ("Alt+t", "Toggle bottom terminal (chat or selected folder)"),
                            ("/quit", "Quit tillr"),
                        ],
                    );

                    section(
                        ui,
                        "ALT+ (IN THE PROMPT)",
                        &[
                            ("Alt+j/k · Up/Down", "Scroll chat down / up"),
                            ("Alt+d/u · f/PgDn/Up", "Half- / full-page scroll chat"),
                            ("Alt+gg/Home · G/End", "Scroll chat to top / bottom"),
                            ("Alt+h / Alt+l", "Sidebar / back to the prompt"),
                            ("Alt+b / Alt+/ / Alt+?", "Toggle sidebar / search / help"),
                            (
                                "Alt+m / p / r · n / N",
                                "Model / palette / refresh / new chat",
                            ),
                            ("Alt+T / U · y / Y", "Details / quota / copy reply or code"),
                            ("Alt+c / x · Alt+1..9", "Chrome / cancel / quick replies"),
                        ],
                    );
                });

            if close {
                app.modal = None;
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn draw_quota_card(
    ui: &mut Ui,
    title: &str,
    badge: &str,
    badge_fg: Color32,
    five_h: Option<f64>,
    five_h_resets: Option<&str>,
    weekly: Option<f64>,
    weekly_resets: Option<&str>,
    error: Option<&str>,
) {
    egui::Frame::new()
        .fill(theme::BG_BASE)
        .stroke(Stroke::new(1.0_f32, theme::BORDER))
        .corner_radius(CornerRadius::same(theme::RADIUS_BOX))
        .inner_margin(Margin::same(14))
        .show(ui, |ui| {
            ui.set_width(ui.available_width());
            ui.horizontal(|ui| {
                ui.spacing_mut().item_spacing.x = 7.0;
                egui::Frame::new()
                    .fill(theme::BG_ELEVATED)
                    .corner_radius(CornerRadius::same(theme::RADIUS_PILL))
                    .inner_margin(Margin::symmetric(7, 2))
                    .show(ui, |ui| {
                        ui.horizontal(|ui| {
                            ui.spacing_mut().item_spacing.x = 5.0;
                            theme::status_dot(ui, badge_fg);
                            ui.label(RichText::new(badge).size(10.0).color(theme::TEXT_MUTED));
                        });
                    });
                ui.label(
                    RichText::new(title)
                        .size(13.0)
                        .strong()
                        .color(theme::TEXT_PRIMARY),
                );
            });

            if let Some(err) = error {
                ui.add_space(4.0);
                ui.label(RichText::new(err).size(11.0).color(theme::RED));
                return;
            }

            ui.add_space(8.0);
            draw_quota_bar_row(ui, "5-Hour Window", five_h, five_h_resets);
            ui.add_space(6.0);
            draw_quota_bar_row(ui, "Weekly Limit", weekly, weekly_resets);
        });
}

fn draw_quota_bar_row(ui: &mut Ui, label: &str, pct: Option<f64>, resets: Option<&str>) {
    let color = theme::quota_color(pct);
    let pct_str = pct
        .map(|v| format!("{v:.0}%"))
        .unwrap_or_else(|| "--".into());

    ui.horizontal(|ui| {
        ui.label(RichText::new(label).size(11.5).color(theme::TEXT_MUTED));
        if let Some(r) = resets {
            ui.label(
                RichText::new(format!("({r})"))
                    .size(10.5)
                    .color(theme::TEXT_DIM),
            );
        }
        ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
            ui.label(RichText::new(pct_str).size(12.0).strong().color(color));
        });
    });

    ui.add_space(3.0);
    let (rect, _) = ui.allocate_exact_size(vec2(ui.available_width(), 5.0), Sense::hover());
    if ui.is_rect_visible(rect) {
        let p = ui.painter();
        p.rect_filled(
            rect,
            CornerRadius::same(theme::RADIUS_PILL),
            theme::BG_ELEVATED,
        );
        if let Some(v) = pct {
            let frac = (v as f32 / 100.0).clamp(0.0, 1.0);
            let fill_w = (rect.width() * frac).max(if frac > 0.0 { 4.0 } else { 0.0 });
            let fill_rect = egui::Rect::from_min_size(rect.min, vec2(fill_w, rect.height()));
            p.rect_filled(fill_rect, CornerRadius::same(theme::RADIUS_PILL), color);
        }
    }
}

use crate::state::{HANDOFF_MAX_PCT, HANDOFF_MIN_PCT};

/// Parses the threshold input; `None` unless it is an integer within the allowed range.
fn parse_handoff_threshold(text: &str) -> Option<u32> {
    text.trim()
        .parse::<u32>()
        .ok()
        .filter(|v| (HANDOFF_MIN_PCT..=HANDOFF_MAX_PCT).contains(v))
}

/// Height of Settings buttons, tabs and single-line fields.
pub(crate) const SETTINGS_CONTROL_HEIGHT: f32 = 24.0;
const SETTINGS_FIELD_MARGIN: Margin = Margin::symmetric(8, 2);

pub(crate) fn settings_button<'a>(text: impl Into<egui::WidgetText>) -> egui::Button<'a> {
    egui::Button::new(text.into())
        .corner_radius(CornerRadius::same(theme::RADIUS_PILL))
        .min_size(vec2(0.0, SETTINGS_CONTROL_HEIGHT))
}

/// Shape of a single-line Settings field (search bars included).
pub(crate) fn settings_field(edit: TextEdit<'_>) -> TextEdit<'_> {
    edit.margin(SETTINGS_FIELD_MARGIN)
        .min_size(vec2(0.0, SETTINGS_CONTROL_HEIGHT))
        .vertical_align(Align::Center)
}

/// Local widget style for Settings: compact padding, pill controls and box popups. Idle
/// fields and buttons get an outline, otherwise they would vanish into the panel background.
/// Fields and selects take `theme::Field`, `theme::Area` or `theme::with_field_style`.
pub(crate) fn apply_flat_settings_radii(ui: &mut Ui) {
    ui.visuals_mut().menu_corner_radius = CornerRadius::same(theme::RADIUS_BOX);
    // Small enough that `settings_button` is exactly SETTINGS_CONTROL_HEIGHT tall.
    ui.spacing_mut().button_padding = vec2(10.0, 2.0);
    let w = &mut ui.visuals_mut().widgets;
    w.inactive.bg_stroke = Stroke::new(1.0_f32, theme::BORDER);
    set_widget_radius(w, theme::RADIUS_PILL);
}

fn set_widget_radius(w: &mut egui::style::Widgets, radius: u8) {
    let radius = CornerRadius::same(radius);
    w.noninteractive.corner_radius = radius;
    w.inactive.corner_radius = radius;
    w.hovered.corner_radius = radius;
    w.active.corner_radius = radius;
    w.open.corner_radius = radius;
}

/// Hover-fill icon button for Settings headers.
pub(crate) fn flat_rect_icon_button(
    ui: &mut Ui,
    size: f32,
    tooltip: &str,
    paint: impl FnOnce(&egui::Painter, egui::Rect, Color32),
) -> egui::Response {
    let (rect, resp) = ui.allocate_exact_size(vec2(size, size), Sense::click());
    if ui.is_rect_visible(rect) {
        let p = ui.painter();
        if resp.hovered() {
            p.rect_filled(
                rect,
                CornerRadius::same(theme::RADIUS_PILL),
                theme::BG_ELEVATED,
            );
            ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
        }
        let fg = if resp.hovered() {
            theme::TEXT_PRIMARY
        } else {
            theme::TEXT_MUTED
        };
        paint(p, rect.shrink(size * 0.24), fg);
    }
    if !tooltip.is_empty() {
        resp.on_hover_text(tooltip)
    } else {
        resp
    }
}

/// "Auto handoff" settings: mode, context threshold and the read-only vault path.
fn draw_handoff_settings_card(app: &mut TillrApp, ui: &mut Ui) {
    let mut set_mode: Option<crate::protocol::HandoffMode> = None;
    let mut save_threshold: Option<u32> = None;
    ui.scope(|ui| {
        apply_flat_settings_radii(ui);
        ui.set_width(ui.available_width());
        ui.label(
            RichText::new("Auto handoff")
                .size(13.0)
                .strong()
                .color(theme::TEXT_PRIMARY),
        );
        ui.label(
            RichText::new("Continue in a fresh chat with a note when context gets large")
                .size(11.0)
                .color(theme::TEXT_DIM),
        );
        ui.add_space(10.0);
        let Some(cfg) = app.handoff_config.clone() else {
            let msg = app
                .handoff_config_error
                .clone()
                .map(|e| format!("Could not load: {e}"))
                .unwrap_or_else(|| "Loading…".to_string());
            ui.label(RichText::new(msg).size(11.5).color(theme::TEXT_MUTED));
            return;
        };
        let saving = app.handoff_config_saving;
        ui.horizontal(|ui| {
            ui.spacing_mut().item_spacing.x = 6.0;
            for mode in crate::protocol::HandoffMode::ALL {
                let on = cfg.mode == mode;
                let clicked = ui
                    .add_enabled_ui(!saving, |ui| ext_tab(ui, mode.label(), on))
                    .inner;
                if clicked {
                    set_mode = Some(mode);
                }
            }
            if saving {
                ui.add_space(4.0);
                ui.label(RichText::new("Saving…").size(10.5).color(theme::TEXT_DIM));
            }
        });
        ui.add_space(10.0);
        ui.separator();
        ui.add_space(10.0);
        ui.label(
            RichText::new("CONTEXT THRESHOLD (%)")
                .size(10.5)
                .strong()
                .color(theme::TEXT_MUTED),
        );
        ui.add_space(4.0);
        ui.horizontal(|ui| {
            ui.spacing_mut().item_spacing.x = 6.0;
            let edit = ui.add_enabled(
                !saving,
                theme::Field(
                    settings_field(egui::TextEdit::singleline(&mut app.handoff_threshold_text))
                        .desired_width(64.0),
                ),
            );
            let enter = edit.lost_focus() && ui.input(|i| i.key_pressed(egui::Key::Enter));
            let parsed = parse_handoff_threshold(&app.handoff_threshold_text);
            let changed = parsed.is_some_and(|v| v as f64 != cfg.threshold_pct.round());
            let can_save = !saving && changed;
            let save = ui.add_enabled(
                can_save,
                settings_button(RichText::new("Save").size(11.5))
                    .min_size(vec2(52.0, SETTINGS_CONTROL_HEIGHT)),
            );
            if save.hovered() && can_save {
                ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
            }
            if can_save && (save.clicked() || enter) {
                save_threshold = parsed;
            }
        });
        ui.add_space(4.0);
        ui.label(
            RichText::new(format!("Between {HANDOFF_MIN_PCT} and {HANDOFF_MAX_PCT}."))
                .size(10.5)
                .color(theme::TEXT_DIM),
        );
        if let Some(err) = app.handoff_config_error.as_ref() {
            ui.add_space(6.0);
            ui.label(RichText::new(err).size(11.0).color(theme::RED));
        }
        if !cfg.vault_path.is_empty() {
            ui.add_space(10.0);
            ui.label(
                RichText::new(format!("Vault: {}", cfg.vault_path))
                    .size(10.5)
                    .monospace()
                    .color(theme::TEXT_DIM),
            );
        }
    });
    if set_mode.is_some() || save_threshold.is_some() {
        app.save_handoff_config(crate::protocol::UpdateHandoffConfigRequest {
            mode: set_mode,
            threshold_pct: save_threshold,
        });
    }
}

/// Largest on-screen side of the pairing QR code, quiet zone included.
const REMOTE_QR_MAX_SIDE: f32 = 168.0;
/// Narrowest instructions column beside the QR code; below this the code moves above them.
const REMOTE_PAIR_TEXT_MIN_WIDTH: f32 = 130.0;

/// Neutral bordered button used by the Remote access page.
fn remote_button(ui: &mut Ui, label: &str) -> egui::Response {
    let resp = ui.add(
        settings_button(RichText::new(label).size(11.5).color(theme::TEXT_BODY))
            .min_size(vec2(52.0, SETTINGS_CONTROL_HEIGHT))
            .fill(theme::BG_ELEVATED)
            .stroke(Stroke::new(1.0_f32, theme::BORDER_STRONG)),
    );
    if resp.enabled() && resp.hovered() {
        ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
    }
    resp
}

/// Pairing QR texture, redrawn one texel per module when the daemon image can be read.
fn remote_qr_texture(
    ctx: &egui::Context,
    app: &mut TillrApp,
    status: &crate::remote_access::RemoteAccessStatus,
) -> Option<egui::TextureHandle> {
    let key = format!(
        "remote-qr:{}",
        status.pairing_uri.as_deref().unwrap_or_default()
    );
    app.image_textures
        .entry(key.clone())
        .or_insert_with(|| {
            let png = crate::state::decode_base64_bytes(status.qr_png.as_deref()?)?;
            let img = image::load_from_memory(&png).ok()?.to_luma8();
            let width = img.width() as usize;
            let (size, pixels) =
                match crate::remote_access::QrMatrix::from_luma(img.as_raw(), width) {
                    Some(matrix) => {
                        let (side, pixels) = matrix.to_luma();
                        ([side, side], pixels)
                    }
                    None => ([width, img.height() as usize], img.into_raw()),
                };
            let image = egui::ColorImage::from_gray(size, &pixels);
            Some(ctx.load_texture(key, image, egui::TextureOptions::NEAREST))
        })
        .clone()
}

/// QR code on a light background beside the pairing instructions, or above them when narrow.
/// Returns true when "Copy link" was clicked.
fn draw_remote_pairing(ui: &mut Ui, qr: Option<&egui::TextureHandle>, uri: &str) -> bool {
    let mut copy = false;
    let ppp = ui.ctx().pixels_per_point();
    let side = qr.map(|tex| {
        let max = REMOTE_QR_MAX_SIDE.min(ui.available_width());
        crate::remote_access::qr_display_size(tex.size()[0], ppp, max)
    });
    let stacked =
        side.is_some_and(|s| ui.available_width() < s + 12.0 + REMOTE_PAIR_TEXT_MIN_WIDTH);
    let layout = if stacked {
        Layout::top_down(Align::Min)
    } else {
        Layout::left_to_right(Align::Min)
    };
    ui.with_layout(layout, |ui| {
        ui.spacing_mut().item_spacing = vec2(12.0, 8.0);
        if let (Some(tex), Some(side)) = (qr, side) {
            let (rect, _) = ui.allocate_exact_size(vec2(side, side), Sense::hover());
            // Snap to the pixel grid so that module edges stay sharp.
            let min = ((rect.min.to_vec2() * ppp).round() / ppp).to_pos2();
            egui::Image::new(tex)
                .corner_radius(CornerRadius::ZERO)
                .paint_at(ui, egui::Rect::from_min_size(min, rect.size()));
        }
        ui.vertical(|ui| {
            ui.spacing_mut().item_spacing.y = 4.0;
            ui.label(
                RichText::new("Pair your phone")
                    .size(12.0)
                    .strong()
                    .color(theme::TEXT_PRIMARY),
            );
            let hint = if qr.is_some() {
                "Scan with the tillr app, or copy the link."
            } else {
                "Copy the link into the tillr app."
            };
            ui.add(
                egui::Label::new(RichText::new(hint).size(11.0).color(theme::TEXT_MUTED)).wrap(),
            );
            ui.add_space(4.0);
            copy = remote_button(ui, "Copy pairing link")
                .on_hover_text(uri)
                .clicked();
        });
    });
    copy
}

/// "Android app" row with the truncated APK link. Returns true when Copy was clicked.
fn draw_remote_apk_row(ui: &mut Ui, apk: &crate::remote_access::ApkLink) -> bool {
    let mut copy = false;
    let button_label = if apk.is_fallback {
        "Copy releases link"
    } else {
        "Copy APK link"
    };
    ui.scope(|ui| {
        // Same height as the button, so both labels center on it.
        ui.spacing_mut().interact_size.y = SETTINGS_CONTROL_HEIGHT;
        ui.horizontal(|ui| {
            ui.label(
                RichText::new("Android app")
                    .size(12.0)
                    .color(theme::TEXT_BODY),
            );
            // Button on the right; the link takes the remaining width and truncates.
            ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                copy = remote_button(ui, button_label).clicked();
                ui.add(
                    egui::Label::new(
                        RichText::new(&apk.url)
                            .size(10.5)
                            .monospace()
                            .color(theme::TEXT_MUTED),
                    )
                    .truncate(),
                )
                .on_hover_text(&apk.url);
            });
        });
    });
    if apk.is_fallback {
        ui.add(
            egui::Label::new(
                RichText::new("No local APK on this PC — download from GitHub Releases")
                    .size(11.0)
                    .color(theme::TEXT_DIM),
            )
            .wrap(),
        );
    }
    copy
}

fn draw_remote_access_card(ui: &mut Ui, app: &mut TillrApp) {
    use crate::remote_access as ra;
    // Auto-refresh only while this card is rendered and a tunnel transition is in flight.
    let busy = app.remote.toggling || app.remote.saving || app.remote.tunnel_busy;
    if ra::should_poll(true, app.remote.status.as_ref()) && !busy {
        let poll_interval = std::time::Duration::from_secs(2);
        let elapsed = app.remote.last_fetch.map_or(poll_interval, |t| t.elapsed());
        if elapsed >= poll_interval && !app.remote.loading {
            app.poll_remote_access();
            ui.ctx().request_repaint_after(poll_interval);
        } else {
            ui.ctx().request_repaint_after(
                poll_interval
                    .saturating_sub(elapsed)
                    .max(std::time::Duration::from_millis(200)),
            );
        }
    }
    let mut toggle_to: Option<bool> = None;
    let mut copy: Option<(String, &'static str)> = None;
    let mut retry = false;
    let mut save = false;
    let mut select_transport: Option<&'static str> = None;
    let mut tunnel_action: Option<&'static str> = None;
    let status = app.remote.status.clone();
    let selected_transport = app.remote.selected_transport.clone();
    let remote_managed = !crate::connection::is_loopback_url(app.client.base_url());
    let qr_tex = status
        .as_ref()
        .filter(|s| ra::pairing_visible_for(s, selected_transport.as_deref()))
        .and_then(|s| remote_qr_texture(ui.ctx(), app, s));
    let frame = egui::Frame::new()
        .fill(theme::BG_SURFACE)
        .stroke(Stroke::new(1.0_f32, theme::BORDER))
        .corner_radius(CornerRadius::same(theme::RADIUS_BOX))
        .inner_margin(Margin::same(12));
    frame.show(ui, |ui| {
        apply_flat_settings_radii(ui);
        ui.set_width(ui.available_width());
        ui.horizontal(|ui| {
            ui.label(
                RichText::new("Remote access")
                    .size(13.0)
                    .strong()
                    .color(theme::TEXT_PRIMARY),
            );
            let Some(st) = status.as_ref() else {
                return;
            };
            ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                let reason = if remote_managed {
                    Some("Managed on the remote machine")
                } else {
                    ra::disabled_reason_for(st, selected_transport.as_deref())
                };
                let on = ra::is_on(st);
                let tip = reason.unwrap_or(if on {
                    "Turn remote access off"
                } else {
                    "Turn remote access on"
                });
                let resp = ui
                    .add_enabled_ui(reason.is_none() && !busy, |ui| {
                        draw_toggle_switch(ui, on, tip)
                    })
                    .inner
                    .on_disabled_hover_text(reason.unwrap_or("Applying..."));
                if resp.clicked() {
                    toggle_to = Some(!st.enabled);
                }
                if reason.is_some() || busy {
                    // The faded switch alone nearly vanishes on the card background.
                    ui.painter().rect_stroke(
                        resp.rect,
                        CornerRadius::same(theme::RADIUS_PILL),
                        Stroke::new(1.0_f32, theme::BORDER_STRONG),
                        egui::StrokeKind::Inside,
                    );
                    let x = if on {
                        resp.rect.right() - 9.0
                    } else {
                        resp.rect.left() + 9.0
                    };
                    let knob = egui::pos2(x, resp.rect.center().y);
                    ui.painter().circle_filled(knob, 6.5, theme::TEXT_DIM);
                }
                ui.add_space(2.0);
                let (label, color) = if on {
                    ("On", theme::EMERALD)
                } else {
                    ("Off", theme::TEXT_MUTED)
                };
                ui.label(RichText::new(label).size(11.5).color(theme::TEXT_MUTED));
                // Filled dot when on, hollow when off.
                let (dot, _) = ui.allocate_exact_size(vec2(7.0, 7.0), Sense::hover());
                if on {
                    ui.painter().circle_filled(dot.center(), 3.5, color);
                } else {
                    ui.painter()
                        .circle_stroke(dot.center(), 3.0, Stroke::new(1.0_f32, color));
                }
            });
        });
        ui.add_space(6.0);
        let error = |ui: &mut Ui| {
            if let Some(err) = &app.remote.error {
                ui.add_space(4.0);
                ui.add(egui::Label::new(RichText::new(err).size(11.0).color(theme::RED)).wrap());
            }
        };
        let Some(st) = status.as_ref() else {
            let msg = if app.remote.loading {
                "Loading..."
            } else {
                "Status unavailable."
            };
            ui.label(RichText::new(msg).size(11.5).color(theme::TEXT_MUTED));
            error(ui);
            if !app.remote.loading && !busy {
                ui.add_space(8.0);
                retry = remote_button(ui, "Retry").clicked();
            }
            return;
        };
        if st.supports_transport_selector() {
            let effective = ra::effective_transport(selected_transport.as_deref(), st);
            let cf_enabled = ra::cloudflare_option_enabled(st);
            ui.label(
                RichText::new("Connect via")
                    .size(11.0)
                    .color(theme::TEXT_MUTED),
            );
            ui.add_space(4.0);
            ui.horizontal_wrapped(|ui| {
                ui.spacing_mut().item_spacing = vec2(6.0, 6.0);
                for (id, label) in ra::TRANSPORT_OPTIONS {
                    let selected = effective == id;
                    let option_enabled =
                        !remote_managed && !busy && (id != "cloudflare" || cf_enabled);
                    let resp = ui
                        .add_enabled_ui(option_enabled, |ui| ext_tab_button(ui, label, selected))
                        .inner;
                    let resp = if id == "cloudflare" && !cf_enabled {
                        resp.on_disabled_hover_text(
                            "Quick tunnels are not supported on this platform.",
                        )
                    } else {
                        resp
                    };
                    if resp.hovered() && option_enabled {
                        ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
                    }
                    if option_enabled && !selected && resp.clicked() {
                        select_transport = Some(id);
                    }
                }
            });
            ui.add_space(8.0);
        }
        let header_lines = ra::header_lines_for(st, selected_transport.as_deref(), remote_managed);
        for line in &header_lines {
            ui.add(
                egui::Label::new(RichText::new(line).size(11.5).color(theme::TEXT_MUTED)).wrap(),
            );
        }
        let panel = ra::tunnel_panel(st, selected_transport.as_deref());
        if let Some(action) = draw_remote_tunnel_panel(ui, &panel, !remote_managed && !busy) {
            tunnel_action = Some(action);
        }
        if app.remote.toggling {
            ui.add_space(4.0);
            ui.add(
                egui::Label::new(
                    RichText::new("Applying — waiting for the daemon to restart...")
                        .size(11.0)
                        .color(theme::TEXT_BODY),
                )
                .wrap(),
            );
        }
        error(ui);
        if ra::show_address_field(st, selected_transport.as_deref()) {
            ui.add_space(8.0);
            let changed = app.remote.address_change().is_some();
            let input = &mut app.remote.address_input;
            let hint = if st.supports_transport_selector() {
                "Save to connect using this address."
            } else {
                "Leave empty to use Tailscale."
            };
            save = draw_remote_address_row(ui, input, !remote_managed && !busy, changed, hint);
        }
        let divider = |ui: &mut Ui| {
            ui.add_space(8.0);
            ui.separator();
            ui.add_space(8.0);
        };
        if ra::pairing_visible_for(st, selected_transport.as_deref())
            && let Some(uri) = &st.pairing_uri
        {
            divider(ui);
            if draw_remote_pairing(ui, qr_tex.as_ref(), uri) {
                copy = Some((uri.clone(), "pairing link"));
            }
        }
        if let Some(apk) = ra::apk_line_for(st, selected_transport.as_deref()) {
            divider(ui);
            if draw_remote_apk_row(ui, &apk) {
                let label = if apk.is_fallback {
                    "releases link"
                } else {
                    "APK link"
                };
                copy = Some((apk.url, label));
            }
        }
    });
    if let Some((text, label)) = copy {
        app.copy_text(&text, label);
    }
    if let Some(on) = toggle_to {
        app.toggle_remote_access(on);
    }
    if retry {
        app.fetch_remote_access();
    }
    if save {
        app.save_remote_address();
    }
    if let Some(transport) = select_transport {
        app.select_remote_transport(transport);
    }
    if let Some(action) = tunnel_action {
        app.post_tunnel_action(action);
    }
}

/// Renders the Cloudflare tunnel status/action section. Returns a tunnel action if clicked.
fn draw_remote_tunnel_panel(
    ui: &mut Ui,
    panel: &crate::remote_access::TunnelPanel,
    enabled: bool,
) -> Option<&'static str> {
    use crate::remote_access as ra;
    let mut action = None;
    match panel {
        ra::TunnelPanel::Hidden => {}
        ra::TunnelPanel::NeedsDownload {
            download_bytes,
            error,
        } => {
            ui.add_space(6.0);
            if let Some(err) = error {
                ui.add(egui::Label::new(RichText::new(err).size(11.0).color(theme::RED)).wrap());
                ui.add_space(4.0);
            }
            ui.horizontal_wrapped(|ui| {
                ui.spacing_mut().item_spacing = vec2(8.0, 6.0);
                ui.label(
                    RichText::new("cloudflared is required.")
                        .size(11.5)
                        .color(theme::TEXT_MUTED),
                );
                let label = ra::download_button_label(*download_bytes);
                if ui
                    .add_enabled_ui(enabled, |ui| remote_button(ui, &label))
                    .inner
                    .clicked()
                {
                    action = Some("install");
                }
            });
        }
        ra::TunnelPanel::Downloading {
            downloaded_bytes,
            download_bytes,
        } => {
            ui.add_space(6.0);
            let frac = (*downloaded_bytes as f32 / (*download_bytes).max(1) as f32).clamp(0.0, 1.0);
            ui.add(egui::ProgressBar::new(frac).desired_height(6.0));
            ui.add_space(6.0);
            ui.horizontal_wrapped(|ui| {
                ui.spacing_mut().item_spacing = vec2(8.0, 6.0);
                ui.label(
                    RichText::new(ra::download_progress_text(
                        *downloaded_bytes,
                        *download_bytes,
                    ))
                    .size(11.0)
                    .color(theme::TEXT_MUTED),
                );
                if ui
                    .add_enabled_ui(enabled, |ui| remote_button(ui, "Cancel"))
                    .inner
                    .clicked()
                {
                    action = Some("cancel");
                }
            });
        }
        ra::TunnelPanel::Starting => {
            ui.add_space(6.0);
            ui.add(
                egui::Label::new(
                    RichText::new("Starting tunnel…")
                        .size(11.5)
                        .color(theme::TEXT_MUTED),
                )
                .wrap(),
            );
        }
        ra::TunnelPanel::Publishing => {
            ui.add_space(6.0);
            ui.add(
                egui::Label::new(
                    RichText::new(ra::CLOUDFLARE_PUBLISHING_NOTE)
                        .size(11.5)
                        .color(theme::TEXT_MUTED),
                )
                .wrap(),
            );
        }
        ra::TunnelPanel::Failed { error } => {
            ui.add_space(6.0);
            ui.horizontal_wrapped(|ui| {
                ui.spacing_mut().item_spacing = vec2(8.0, 6.0);
                ui.add(
                    egui::Label::new(
                        RichText::new(format!("Tunnel failed: {error}"))
                            .size(11.5)
                            .color(theme::RED),
                    )
                    .wrap(),
                );
                if ui
                    .add_enabled_ui(enabled, |ui| remote_button(ui, "Retry"))
                    .inner
                    .clicked()
                {
                    action = Some("retry");
                }
            });
        }
        ra::TunnelPanel::Ready { url } => {
            ui.add_space(6.0);
            ui.horizontal_wrapped(|ui| {
                ui.spacing_mut().item_spacing = vec2(5.0, 2.0);
                let (dot, _) = ui.allocate_exact_size(vec2(7.0, 7.0), Sense::hover());
                ui.painter()
                    .circle_filled(dot.center(), 3.5, theme::EMERALD);
                ui.add(
                    egui::Label::new(
                        RichText::new(format!("Reachable at {url}"))
                            .size(11.5)
                            .color(theme::TEXT_PRIMARY),
                    )
                    .wrap(),
                );
            });
            ui.add_space(4.0);
            ui.add(
                egui::Label::new(
                    RichText::new(format!("\u{26a0} {}", ra::CLOUDFLARE_WARNING))
                        .size(11.0)
                        .color(theme::AMBER),
                )
                .wrap(),
            );
        }
    }
    action
}

/// "Address" field with its Save button and hint. Returns true when Save was clicked.
fn draw_remote_address_row(
    ui: &mut Ui,
    text: &mut String,
    editable: bool,
    changed: bool,
    hint: &str,
) -> bool {
    let mut save = false;
    ui.add_enabled_ui(editable, |ui| {
        ui.scope(|ui| {
            ui.spacing_mut().interact_size.y = SETTINGS_CONTROL_HEIGHT;
            ui.horizontal(|ui| {
                ui.label(RichText::new("Address").size(12.0).color(theme::TEXT_BODY));
                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                    save = ui
                        .add_enabled_ui(changed, |ui| remote_button(ui, "Save"))
                        .inner
                        .clicked();
                    ui.add(theme::Field(
                        settings_field(TextEdit::singleline(text))
                            .hint_text("https://host or private IP")
                            .desired_width(f32::INFINITY),
                    ));
                });
            });
        });
    });
    ui.label(RichText::new(hint).size(10.5).color(theme::TEXT_MUTED));
    save
}

fn draw_keep_awake_row(app: &mut TillrApp, ui: &mut Ui) {
    let status = app.system.as_ref().and_then(|s| s.keep_awake.as_ref());
    let enabled = status.is_some_and(|s| s.enabled);
    let active = status.is_some_and(|s| s.active);
    let supported = status.is_some_and(|s| s.supported);
    let saving = app.right_sidebar.keep_awake_saving;
    let error = app
        .right_sidebar
        .keep_awake_error
        .as_deref()
        .or_else(|| status.and_then(|s| s.error.as_deref()));
    let can_toggle = supported && !saving && status.is_some();

    let mut toggle_to: Option<bool> = None;
    ui.horizontal(|ui| {
        ui.vertical(|ui| {
            ui.spacing_mut().item_spacing.y = 2.0;
            ui.horizontal(|ui| {
                ui.spacing_mut().item_spacing.x = 6.0;
                ui.label(
                    RichText::new("Keep awake")
                        .size(12.0)
                        .color(theme::TEXT_PRIMARY),
                );
                if active {
                    theme::status_dot(ui, theme::EMERALD);
                    ui.label(RichText::new("Active").size(10.5).color(theme::TEXT_MUTED));
                }
            });
            ui.label(
                RichText::new("Prevent sleep and hibernation")
                    .size(10.5)
                    .color(theme::TEXT_DIM),
            );
            if let Some(err) = error {
                ui.label(RichText::new(err).size(10.5).color(theme::RED));
            } else if status.is_some() && !supported {
                ui.label(
                    RichText::new("Unsupported on this host")
                        .size(10.5)
                        .color(theme::TEXT_DIM),
                );
            }
        });
        ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
            let tip = if status.is_none() {
                "Status unavailable"
            } else if !supported {
                "Unsupported on this host"
            } else if saving {
                "Updating keep awake..."
            } else if enabled {
                "Allow sleep and hibernation"
            } else {
                "Prevent sleep and hibernation"
            };
            ui.add_enabled_ui(can_toggle, |ui| {
                if draw_toggle_switch(ui, enabled, tip).clicked() {
                    toggle_to = Some(!enabled);
                }
            });
        });
    });

    if let Some(next) = toggle_to {
        app.update_keep_awake(next);
    }
}

fn draw_vim_mode_row(app: &mut TillrApp, ui: &mut Ui) {
    let on = app.connection.settings.vim_mode;
    ui.horizontal(|ui| {
        ui.label(
            RichText::new("Vim mode in prompt")
                .size(12.0)
                .color(theme::TEXT_BODY),
        );
        ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
            if draw_toggle_switch(ui, on, "Adds NORMAL mode to the prompt (Esc)").clicked() {
                app.set_vim_mode(!on);
            }
        });
    });
}

pub(crate) fn draw_toggle_switch(ui: &mut Ui, on: bool, tooltip: &str) -> egui::Response {
    let desired = vec2(32.0, 18.0);
    let (rect, resp) = ui.allocate_exact_size(desired, Sense::click());
    let enabled = ui.is_enabled();
    resp.widget_info(|| {
        egui::WidgetInfo::selected(egui::WidgetType::Checkbox, enabled, on, tooltip)
    });
    let hovered = resp.hovered();
    if hovered {
        ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
    }
    if ui.is_rect_visible(rect) {
        let how_on = ui.ctx().animate_bool_responsive(resp.id, on);
        let radius = CornerRadius::same(theme::RADIUS_PILL);
        let p = ui.painter();
        if on {
            let fill = if hovered {
                theme::ACCENT_HOVER
            } else {
                theme::ACCENT
            };
            p.rect_filled(rect, radius, fill);
        } else {
            let stroke_col = if hovered {
                theme::TEXT_DIM
            } else {
                theme::BORDER_STRONG
            };
            p.rect(
                rect,
                radius,
                theme::BG_ELEVATED,
                Stroke::new(1.0_f32, stroke_col),
                egui::StrokeKind::Inside,
            );
        }
        let knob_r = 6.5_f32;
        let x_off = rect.left() + 9.0;
        let x_on = rect.right() - 9.0;
        let knob_x = egui::lerp(x_off..=x_on, how_on);
        let knob_color = if on {
            theme::BG_BASE
        } else if hovered {
            theme::TEXT_BODY
        } else {
            theme::TEXT_MUTED
        };
        p.circle_filled(egui::pos2(knob_x, rect.center().y), knob_r, knob_color);
    }
    resp.on_hover_text(tooltip)
}

/// A select whose list opens inline below it, drawn like every ComboBox.
fn draw_select_button(ui: &mut Ui, label: &str, width: f32, open: bool) -> egui::Response {
    let (rect, resp) = ui.allocate_exact_size(vec2(width, SELECT_HEIGHT), Sense::click());
    let enabled = ui.is_enabled();
    resp.widget_info(|| egui::WidgetInfo::labeled(egui::WidgetType::Button, enabled, label));
    if resp.enabled() && resp.hovered() {
        ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
    }
    if ui.is_rect_visible(rect) {
        let stroke = if open || resp.has_focus() {
            theme::ACCENT
        } else if resp.hovered() {
            theme::BORDER_STRONG
        } else {
            Color32::TRANSPARENT
        };
        ui.painter().rect(
            rect,
            CornerRadius::same(theme::RADIUS_FIELD),
            theme::BG_ELEVATED,
            Stroke::new(1.0_f32, stroke),
            egui::StrokeKind::Inside,
        );
        let text_rect = egui::Rect::from_min_max(
            pos2(rect.left() + 10.0, rect.top()),
            pos2((rect.right() - 24.0).max(rect.left() + 10.0), rect.bottom()),
        );
        let mut job = egui::text::LayoutJob::single_section(
            label.to_string(),
            TextFormat::simple(FontId::proportional(12.0), theme::TEXT_PRIMARY),
        );
        job.wrap = egui::text::TextWrapping::truncate_at_width(text_rect.width());
        let galley = ui.painter().layout_job(job);
        let text_pos = pos2(text_rect.left(), rect.center().y - galley.size().y * 0.5);
        ui.painter()
            .with_clip_rect(text_rect.intersect(ui.clip_rect()))
            .galley(text_pos, galley, theme::TEXT_PRIMARY);
        // The same triangle egui paints on a ComboBox.
        let icon = egui::Rect::from_center_size(
            pos2(rect.right() - 16.0, rect.center().y),
            vec2(14.0 * 0.7, 14.0 * 0.45),
        );
        let color = if resp.hovered() {
            theme::TEXT_PRIMARY
        } else {
            theme::TEXT_BODY
        };
        ui.painter().add(egui::Shape::convex_polygon(
            vec![icon.left_top(), icon.right_top(), icon.center_bottom()],
            color,
            Stroke::NONE,
        ));
    }
    resp
}

const SELECT_HEIGHT: f32 = 30.0;

enum McpState<'a> {
    Default,
    None,
    CustomList(&'a [String]),
    CustomSet(&'a std::collections::HashSet<String>),
}

impl McpState<'_> {
    fn is_default(&self) -> bool {
        matches!(self, Self::Default)
    }

    fn is_none(&self) -> bool {
        matches!(self, Self::None)
    }

    fn is_enabled(&self, item: &ExtensionItem) -> bool {
        match self {
            Self::Default => item.enabled,
            Self::None => false,
            Self::CustomList(list) => list.contains(&item.id),
            Self::CustomSet(set) => set.contains(&item.id),
        }
    }
}

struct SessionOptionsView<'a> {
    effort: Option<EffortLevel>,
    /// Levels the model accepts; `None` while its model list is loading.
    efforts: Option<Vec<EffortLevel>>,
    disable_skills: bool,
    /// Skills turned off one by one for this chat.
    disabled_skills: &'a [String],
    safe_mode: bool,
    chrome: Option<bool>,
    /// Browser grant; `Some` only for an existing chat whose daemon reports it.
    browser: Option<BrowserOptionsView<'a>>,
    /// `Some` only for the new-chat options (the toggle is one-shot).
    worktree: Option<bool>,
    permission_mode: Option<ClaudePermissionMode>,
    mcp_state: McpState<'a>,
}

struct BrowserOptionsView<'a> {
    status: &'a SessionBrowserStatus,
    pending: bool,
    error: Option<&'a str>,
}

enum SessionOptionsAction {
    /// Carries the wanted state.
    SetBrowser(bool),
    SetEffort(Option<EffortLevel>),
    SetSkillsAll,
    SetSkillsOff,
    ToggleSkill(String),
    ToggleSafeMode,
    ToggleChrome,
    ToggleWorktree,
    SetPermissionMode(ClaudePermissionMode),
    SetMcpDefault,
    SetMcpNone,
    ToggleMcpServer(String),
}

fn commands_send_will_insert(
    for_launch: bool,
    is_running: bool,
    queued_len: usize,
    opening_session: bool,
) -> bool {
    for_launch || is_running || queued_len > 0 || opening_session
}

fn active_session_options_view(s: &ActiveSession) -> SessionOptionsView<'_> {
    let mcp_state = match s.enabled_mcps.as_deref() {
        None => McpState::Default,
        Some([]) => McpState::None,
        Some(list) => McpState::CustomList(list),
    };
    SessionOptionsView {
        effort: s.effort,
        // Filled by the caller: the levels depend on the loaded model list.
        efforts: None,
        disable_skills: s.disable_skills,
        disabled_skills: s.disabled_skill_ids.as_deref().unwrap_or_default(),
        safe_mode: s.safe_mode,
        chrome: (s.agent == AgentType::Claude).then_some(s.chrome),
        // Filled by the caller: the grant is not part of the session record.
        browser: None,
        worktree: None,
        permission_mode: None,
        mcp_state,
    }
}

#[cfg_attr(not(test), allow(dead_code))]
fn active_session_override_count(s: &ActiveSession) -> usize {
    let has_effort_and_safe_mode = s.agent != AgentType::Opencode;
    usize::from(has_effort_and_safe_mode && s.effort.is_some())
        + usize::from(
            s.disable_skills || s.disabled_skill_ids.as_ref().is_some_and(|d| !d.is_empty()),
        )
        + usize::from(has_effort_and_safe_mode && s.safe_mode)
        + usize::from(s.enabled_mcps.is_some())
        + usize::from(s.agent == AgentType::Claude && s.chrome)
}

#[cfg_attr(not(test), allow(dead_code))]
fn launch_opts_override_count(opts: &LaunchOptions, agent: AgentType) -> usize {
    usize::from(opts.effort_for(agent).is_some())
        + usize::from(opts.disable_skills || !opts.disabled_skills_for(agent).is_empty())
        + usize::from(opts.safe_mode && agent != AgentType::Opencode)
        + usize::from(opts.chrome && agent == AgentType::Claude)
        + usize::from(opts.worktree)
        + usize::from(!matches!(opts.mcp_mode, McpSelectionMode::Default))
        + usize::from(
            agent == AgentType::Claude
                && opts
                    .permission_mode
                    .is_some_and(|p| p != ClaudePermissionMode::Auto),
        )
}

fn apply_session_options_action(
    app: &mut TillrApp,
    session: &ActiveSession,
    ext_data: Option<&ExtensionsResponse>,
    action: SessionOptionsAction,
) {
    match action {
        SessionOptionsAction::SetEffort(effort) => {
            app.select_session_effort(effort);
        }
        SessionOptionsAction::SetSkillsAll => {
            app.update_session_settings(UpdateSessionRequest {
                disable_skills: Some(false),
                disabled_skill_ids: Some(None),
                ..Default::default()
            });
        }
        SessionOptionsAction::SetSkillsOff => {
            app.update_session_settings(UpdateSessionRequest {
                disable_skills: Some(true),
                ..Default::default()
            });
        }
        SessionOptionsAction::ToggleSkill(id) => {
            app.update_session_settings(toggle_skill_request(session, ext_data, &id));
        }
        SessionOptionsAction::ToggleSafeMode => {
            app.update_session_settings(UpdateSessionRequest {
                safe_mode: Some(!session.safe_mode),
                ..Default::default()
            });
        }
        SessionOptionsAction::SetBrowser(enabled) => app.set_session_browser(enabled),
        SessionOptionsAction::ToggleChrome => {
            app.toggle_claude_chrome();
        }
        SessionOptionsAction::ToggleWorktree | SessionOptionsAction::SetPermissionMode(_) => {}
        SessionOptionsAction::SetMcpDefault => {
            app.update_session_settings(UpdateSessionRequest {
                enabled_mcps: Some(None),
                ..Default::default()
            });
        }
        SessionOptionsAction::SetMcpNone => {
            app.update_session_settings(UpdateSessionRequest {
                enabled_mcps: Some(Some(Vec::new())),
                ..Default::default()
            });
        }
        SessionOptionsAction::ToggleMcpServer(id) => {
            let mcps = ext_data.map(|d| d.mcps.as_slice()).unwrap_or(&[]);
            let next = toggle_mcp_id(session.enabled_mcps.as_deref(), mcps, &id);
            app.update_session_settings(UpdateSessionRequest {
                enabled_mcps: Some(Some(next)),
                ..Default::default()
            });
        }
    }
}

/// Scrollable height of the Options modal: the whole modal stays near 80% of the window.
fn options_modal_body_height(screen_h: f32) -> f32 {
    // Title, margins and frame around the scroll area.
    (screen_h * 0.8 - 90.0).max(200.0)
}

/// Settings > Extensions on the tab of the chat's agent.
fn manage_chat_extensions(app: &mut TillrApp, agent: AgentType) {
    app.open_extensions_settings(agent);
    app.select_ext_agent(agent);
}

fn toggle_skill_request(
    session: &ActiveSession,
    ext_data: Option<&ExtensionsResponse>,
    id: &str,
) -> UpdateSessionRequest {
    let skills = ext_data.map(|d| d.skills.as_slice()).unwrap_or_default();
    let next = toggle_skill_id(
        session.disable_skills,
        session.disabled_skill_ids.as_deref().unwrap_or_default(),
        skills,
        id,
    );
    UpdateSessionRequest {
        disable_skills: session.disable_skills.then_some(false),
        disabled_skill_ids: Some((!next.is_empty()).then_some(next)),
        ..Default::default()
    }
}

fn draw_quick_commands_body(
    ui: &mut Ui,
    base_id: egui::Id,
    agent: AgentType,
    send_will_insert: bool,
    tile_fill: Color32,
) -> Option<QuickCommand> {
    let mut clicked: Option<QuickCommand> = None;
    let cmds = quick_commands_for_agent(agent);

    ui.set_width(ui.available_width());

    let mut first_group = true;
    for group in CommandGroup::ALL {
        let group_cmds: Vec<&QuickCommand> = cmds.iter().filter(|c| c.group == group).collect();
        if group_cmds.is_empty() {
            continue;
        }

        if !first_group {
            ui.add_space(10.0);
            draw_hairline(ui);
            ui.add_space(8.0);
        }
        first_group = false;

        ui.horizontal(|ui| {
            ui.spacing_mut().item_spacing.x = 7.0;
            ui.add(
                egui::Label::new(
                    RichText::new(group.label())
                        .size(11.5)
                        .strong()
                        .color(theme::TEXT_BODY),
                )
                .wrap_mode(egui::TextWrapMode::Extend)
                .selectable(false),
            );
            draw_count_pill(ui, group_cmds.len());
        });
        ui.add_space(6.0);

        let col_gap = 8.0_f32;
        let cols = if ui.available_width() >= 420.0 { 2 } else { 1 };
        let cell_w = if cols == 2 {
            ((ui.available_width() - col_gap) * 0.5).max(160.0)
        } else {
            ui.available_width().max(160.0)
        };

        for (row_idx, chunk) in group_cmds.chunks(cols).enumerate() {
            if row_idx > 0 {
                ui.add_space(6.0);
            }
            ui.horizontal(|ui| {
                ui.spacing_mut().item_spacing.x = col_gap;
                for cmd in chunk {
                    if draw_quick_command_tile(
                        ui,
                        base_id.with(cmd.id),
                        cmd,
                        cell_w,
                        send_will_insert,
                        tile_fill,
                    )
                    .clicked()
                    {
                        clicked = Some(**cmd);
                    }
                }
            });
        }
    }

    clicked
}

fn draw_quick_command_tile(
    ui: &mut Ui,
    id: egui::Id,
    cmd: &QuickCommand,
    width: f32,
    send_will_insert: bool,
    base_fill: Color32,
) -> egui::Response {
    let hovered = ui.rect_contains_pointer(
        ui.ctx()
            .data(|d| d.get_temp::<egui::Rect>(id))
            .unwrap_or(egui::Rect::NOTHING),
    );
    let is_instant = cmd.mode == CommandMode::Send && !send_will_insert;
    let badge_label = if is_instant { "Send" } else { "Insert" };
    let tooltip = match (cmd.mode, send_will_insert) {
        (CommandMode::Send, false) => {
            format!("{} — sends '{}' immediately", cmd.description, cmd.command)
        }
        (CommandMode::Send, true) => format!(
            "{} — inserts '{}' into prompt (cannot send right now)",
            cmd.description, cmd.command
        ),
        (CommandMode::Insert, _) => {
            format!(
                "{} — inserts '{}' into prompt",
                cmd.description, cmd.command
            )
        }
    };

    let resp = egui::Frame::new()
        .fill(if hovered {
            theme::BG_ELEVATED
        } else {
            base_fill
        })
        .stroke(Stroke::new(
            1.0_f32,
            if hovered {
                theme::BORDER_STRONG
            } else {
                theme::BORDER
            },
        ))
        .corner_radius(CornerRadius::same(theme::RADIUS_BOX))
        .inner_margin(Margin::symmetric(10, 7))
        .show(ui, |ui| {
            let inner_w = (width - 22.0).max(100.0);
            ui.set_width(inner_w);
            ui.set_max_width(inner_w);
            ui.spacing_mut().item_spacing.y = 2.0;

            ui.horizontal(|ui| {
                ui.spacing_mut().item_spacing.x = 6.0;
                let badge_reserve = 50.0_f32;
                let label_w = (inner_w - badge_reserve - 6.0).max(56.0);
                ui.allocate_ui_with_layout(
                    vec2(label_w, 16.0),
                    Layout::left_to_right(Align::Center),
                    |ui| {
                        ui.set_max_width(label_w);
                        ui.add(
                            egui::Label::new(
                                RichText::new(cmd.label)
                                    .monospace()
                                    .size(11.5)
                                    .strong()
                                    .color(theme::EMERALD),
                            )
                            .wrap_mode(egui::TextWrapMode::Truncate)
                            .selectable(false),
                        );
                    },
                );
                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                    egui::Frame::new()
                        .fill(theme::BG_ELEVATED)
                        .corner_radius(CornerRadius::same(theme::RADIUS_PILL))
                        .inner_margin(Margin::symmetric(6, 1))
                        .show(ui, |ui| {
                            ui.add(
                                egui::Label::new(
                                    RichText::new(badge_label)
                                        .size(9.5)
                                        .strong()
                                        .color(theme::TEXT_MUTED),
                                )
                                .wrap_mode(egui::TextWrapMode::Extend)
                                .selectable(false),
                            );
                        });
                });
            });

            ui.add(
                egui::Label::new(
                    RichText::new(cmd.description)
                        .size(10.5)
                        .color(theme::TEXT_DIM),
                )
                .wrap_mode(egui::TextWrapMode::Truncate)
                .selectable(false),
            );
        })
        .response
        .interact(Sense::click())
        .on_hover_text(tooltip);

    ui.ctx().data_mut(|d| d.insert_temp(id, resp.rect));
    if resp.enabled() && resp.hovered() {
        ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
    }
    resp
}

#[derive(Default)]
struct UnifiedOptionsCardOutput {
    action: Option<SessionOptionsAction>,
    retry_extensions: bool,
    /// "Manage in Extensions" was clicked.
    open_extensions: bool,
}

#[derive(Default)]
struct LaunchOptionsBarOutput {
    retry_extensions: bool,
    open_extensions: bool,
}

fn draw_extensions_error_banner(ui: &mut Ui, id: egui::Id, error: &str) -> bool {
    let mut retry = false;
    egui::Frame::new()
        .fill(theme::BG_SUBTLE)
        .stroke(Stroke::new(1.0_f32, theme::BORDER))
        .corner_radius(CornerRadius::same(theme::RADIUS_BOX))
        .inner_margin(Margin::symmetric(10, 7))
        .show(ui, |ui| {
            ui.set_width(ui.available_width());
            ui.horizontal(|ui| {
                ui.spacing_mut().item_spacing.x = 8.0;
                theme::status_dot(ui, theme::RED);
                let text_w = (ui.available_width() - 77.0).max(80.0);
                ui.allocate_ui_with_layout(
                    vec2(text_w, 0.0),
                    Layout::top_down(Align::LEFT),
                    |ui| {
                        ui.set_max_width(text_w);
                        ui.add(
                            egui::Label::new(
                                RichText::new(error).size(11.0).color(theme::TEXT_BODY),
                            )
                            .wrap(),
                        );
                    },
                );
                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                    let retry_id = id.with("retry_ext_btn");
                    let hovered = ui.rect_contains_pointer(
                        ui.ctx()
                            .data(|d| d.get_temp::<egui::Rect>(retry_id))
                            .unwrap_or(egui::Rect::NOTHING),
                    );
                    let resp = egui::Frame::new()
                        .fill(if hovered {
                            theme::BG_ELEVATED
                        } else {
                            theme::BG_BASE
                        })
                        .stroke(Stroke::new(
                            1.0_f32,
                            if hovered {
                                theme::BORDER_STRONG
                            } else {
                                theme::BORDER
                            },
                        ))
                        .corner_radius(CornerRadius::same(theme::RADIUS_PILL))
                        .inner_margin(Margin::symmetric(10, 2))
                        .show(ui, |ui| {
                            ui.add(
                                egui::Label::new(RichText::new("Retry").size(10.5).strong().color(
                                    if hovered {
                                        theme::TEXT_PRIMARY
                                    } else {
                                        theme::TEXT_BODY
                                    },
                                ))
                                .wrap_mode(egui::TextWrapMode::Extend)
                                .selectable(false),
                            );
                        })
                        .response
                        .interact(Sense::click());
                    ui.ctx().data_mut(|d| d.insert_temp(retry_id, resp.rect));
                    if resp.hovered() {
                        ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
                    }
                    if resp.clicked() {
                        retry = true;
                    }
                });
            });
        });
    retry
}

fn draw_hairline(ui: &mut Ui) {
    let (div_rect, _) = ui.allocate_exact_size(vec2(ui.available_width(), 1.0), Sense::hover());
    ui.painter().hline(
        div_rect.left()..=div_rect.right(),
        div_rect.center().y,
        Stroke::new(1.0_f32, theme::BORDER),
    );
}

fn draw_count_pill(ui: &mut Ui, count: usize) {
    egui::Frame::new()
        .fill(theme::BG_ELEVATED)
        .corner_radius(CornerRadius::same(theme::RADIUS_PILL))
        .inner_margin(Margin::symmetric(7, 1))
        .show(ui, |ui| {
            ui.add(
                egui::Label::new(
                    RichText::new(count.to_string())
                        .size(10.5)
                        .strong()
                        .color(theme::TEXT_MUTED),
                )
                .wrap_mode(egui::TextWrapMode::Extend)
                .selectable(false),
            );
        });
}

/// Height of rows that hold a control next to a label.
const SECTION_ROW_H: f32 = 24.0;

/// Collapsible section title with a detail next to it and optional controls on
/// the right; returns whether the section is open.
fn draw_section_header(
    ui: &mut Ui,
    id: egui::Id,
    title: &str,
    detail: Option<String>,
    default_open: bool,
    right: impl FnOnce(&mut Ui),
) -> bool {
    let mut open = ui
        .ctx()
        .data(|d| d.get_temp::<bool>(id))
        .unwrap_or(default_open);
    let size = vec2(ui.available_width(), SECTION_ROW_H);
    ui.allocate_ui_with_layout(size, Layout::left_to_right(Align::Center), |ui| {
        ui.set_min_height(SECTION_ROW_H);
        let resp = ui
            .horizontal(|ui| {
                ui.spacing_mut().item_spacing.x = 7.0;
                icons::draw_icon(
                    ui,
                    11.0,
                    theme::TEXT_MUTED,
                    if open {
                        icons::paint_chevron_down
                    } else {
                        icons::paint_chevron_right
                    },
                );
                ui.add(
                    egui::Label::new(
                        RichText::new(title)
                            .size(11.5)
                            .strong()
                            .color(theme::TEXT_BODY),
                    )
                    .wrap_mode(egui::TextWrapMode::Extend)
                    .selectable(false),
                );
                if let Some(detail) = detail {
                    ui.add(
                        egui::Label::new(RichText::new(detail).size(10.5).color(theme::TEXT_DIM))
                            .wrap_mode(egui::TextWrapMode::Extend)
                            .selectable(false),
                    );
                }
            })
            .response
            .interact(Sense::click());
        if resp.hovered() {
            ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
        }
        if resp.clicked() {
            open = !open;
            ui.ctx().data_mut(|d| d.insert_temp(id, open));
        }
        ui.with_layout(Layout::right_to_left(Align::Center), right);
    });
    open
}

fn draw_section_note(ui: &mut Ui, text: &str) {
    ui.add(egui::Label::new(RichText::new(text).size(11.0).color(theme::TEXT_DIM)).wrap());
}

/// One row of an extension list: name, optional summary and the switch slot.
fn draw_extension_row(
    ui: &mut Ui,
    name: &str,
    summary: Option<&str>,
    active: bool,
    switch: impl FnOnce(&mut Ui),
) {
    let summary = summary.filter(|s| !s.trim().is_empty());
    // Sized up front: a row that grows while being laid out pushes the text below the switch.
    let line_h = |size| ui.fonts(|f| f.row_height(&FontId::proportional(size)));
    let text_h = line_h(11.5) + summary.map_or(0.0, |_| 1.0 + line_h(10.5));
    let row_h = text_h.max(18.0);
    let size = vec2(ui.available_width(), row_h);
    ui.allocate_ui_with_layout(size, Layout::left_to_right(Align::Center), |ui| {
        ui.set_min_height(row_h);
        ui.spacing_mut().item_spacing.x = 0.0;
        let text_w = (ui.available_width() - 44.0).max(80.0);
        ui.allocate_ui_with_layout(vec2(text_w, text_h), Layout::top_down(Align::LEFT), |ui| {
            ui.set_width(text_w);
            ui.spacing_mut().item_spacing.y = 1.0;
            ui.add(
                egui::Label::new(RichText::new(name).size(11.5).strong().color(if active {
                    theme::TEXT_PRIMARY
                } else {
                    theme::TEXT_MUTED
                }))
                .wrap_mode(egui::TextWrapMode::Truncate)
                .selectable(false),
            );
            if let Some(sum) = summary {
                ui.add(
                    egui::Label::new(RichText::new(sum).size(10.5).color(theme::TEXT_DIM))
                        .wrap_mode(egui::TextWrapMode::Truncate)
                        .selectable(false),
                );
            }
        });
        ui.with_layout(Layout::right_to_left(Align::Center), switch);
    });
}

/// Search box of the skills list; the New chat modal checks it before using keys.
fn skills_search_id() -> egui::Id {
    egui::Id::new("options_skills_search")
}

/// Skill rows shown before "Show all"; longer lists also get a search box.
const SKILLS_PREVIEW: usize = 8;

fn draw_skills_search(ui: &mut Ui, query: &mut String) {
    let focused = ui.memory(|m| m.has_focus(skills_search_id()));
    theme::field_box(
        ui,
        skills_search_id(),
        focused,
        Margin::symmetric(10, 7),
        |ui| {
            let row_h = 18.0;
            let size = vec2(ui.available_width(), row_h);
            ui.allocate_ui_with_layout(size, Layout::left_to_right(Align::Center), |ui| {
                ui.spacing_mut().item_spacing.x = 7.0;
                icons::draw_icon(ui, 12.0, theme::TEXT_DIM, icons::paint_search);
                ui.add_sized(
                    vec2(ui.available_width(), row_h),
                    TextEdit::singleline(query)
                        .id(skills_search_id())
                        .frame(false)
                        .font(FontId::proportional(12.0))
                        .vertical_align(Align::Center)
                        .hint_text(
                            RichText::new("Search skills...")
                                .size(12.0)
                                .color(theme::TEXT_DIM),
                        ),
                );
            });
        },
    );
}

/// Small secondary action beside a section switch; returns true when clicked.
fn draw_reset_button(ui: &mut Ui, tooltip: &str) -> bool {
    let button = egui::Button::new(RichText::new("Reset").size(10.5).color(theme::TEXT_BODY))
        .stroke(Stroke::new(1.0_f32, theme::BORDER))
        .corner_radius(CornerRadius::same(theme::RADIUS_PILL));
    let resp = ui.add(button).on_hover_text(tooltip);
    if resp.enabled() && resp.hovered() {
        ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
    }
    resp.clicked()
}

/// What the Skills switch does. Turning it on clears the skills turned off one by one.
fn skills_switch_action(all_off: bool) -> SessionOptionsAction {
    if all_off {
        SessionOptionsAction::SetSkillsAll
    } else {
        SessionOptionsAction::SetSkillsOff
    }
}

/// What the MCP servers switch does. Turning it on goes back to the default list,
/// which stays distinct from an explicit one.
fn mcp_switch_action(off: bool) -> SessionOptionsAction {
    if off {
        SessionOptionsAction::SetMcpDefault
    } else {
        SessionOptionsAction::SetMcpNone
    }
}

/// Whether a chat really uses a skill, given what its agent lets tillr turn off.
fn skill_in_use(selection: SkillSelection, all_off: bool, disabled: bool) -> bool {
    match selection {
        SkillSelection::None => true,
        SkillSelection::All => !all_off,
        SkillSelection::Each => !all_off && !disabled,
    }
}

#[allow(clippy::too_many_arguments)]
fn draw_session_skills_section(
    ui: &mut Ui,
    base_id: egui::Id,
    agent: AgentType,
    view: &SessionOptionsView<'_>,
    controls_enabled: bool,
    ext_data: Option<&ExtensionsResponse>,
    ext_failed: bool,
    action: &mut Option<SessionOptionsAction>,
) {
    // An unloaded list keeps the All/Off control, like an agent that only has that.
    let selection = ext_data.map_or(SkillSelection::All, ExtensionsResponse::skill_selection);
    let safe_locked = view.safe_mode && agent != AgentType::Opencode;
    let off = view.disable_skills || safe_locked;
    let skills: Vec<&ExtensionItem> = ext_data
        .map(|d| listed_skills(&d.skills).collect())
        .unwrap_or_default();
    let is_on =
        |s: &ExtensionItem| skill_in_use(selection, off, view.disabled_skills.contains(&s.id));
    let active = skills.iter().filter(|s| is_on(s)).count();
    let detail = (!skills.is_empty()).then(|| format!("{active} of {}", skills.len()));
    let unlocked = controls_enabled && !safe_locked;

    let open = draw_section_header(
        ui,
        base_id.with("skills_open"),
        "Skills",
        detail,
        true,
        |ui| {
            if selection == SkillSelection::None {
                return;
            }
            ui.add_enabled_ui(unlocked, |ui| {
                // A partial selection keeps the switch on.
                let tip = if off {
                    "All skills off (click to turn them all on)"
                } else {
                    "Skills on (click to turn them all off)"
                };
                if draw_toggle_switch(ui, !off, tip).clicked() {
                    *action = Some(skills_switch_action(off));
                }
                let partial = selection == SkillSelection::Each && !off && active < skills.len();
                if partial && draw_reset_button(ui, "Turn every skill back on") {
                    *action = Some(SessionOptionsAction::SetSkillsAll);
                }
            });
        },
    );
    if !open {
        return;
    }
    ui.add_space(6.0);

    if safe_locked && selection != SkillSelection::None {
        draw_section_note(ui, "Safe mode turns skills off.");
    }
    match selection {
        _ if ext_data.is_none() => {
            if !ext_failed {
                draw_section_note(ui, "Loading skills…");
            }
            return;
        }
        SkillSelection::None => draw_section_note(ui, "This agent cannot turn skills off."),
        SkillSelection::All => {
            draw_section_note(ui, "This agent can only turn all skills on or off.")
        }
        SkillSelection::Each => {}
    }
    if skills.is_empty() {
        draw_section_note(ui, "No skills found");
        return;
    }

    let long = skills.len() > SKILLS_PREVIEW;
    let mut query = String::new();
    if long {
        let query_id = base_id.with(("skills_query", agent.as_str()));
        query = ui
            .ctx()
            .data(|d| d.get_temp::<String>(query_id))
            .unwrap_or_default();
        draw_skills_search(ui, &mut query);
        ui.data_mut(|d| d.insert_temp(query_id, query.clone()));
        ui.add_space(6.0);
    }
    let needle = query.trim().to_lowercase();

    let all_id = base_id.with(("skills_show_all", agent.as_str()));
    let show_all = ui.ctx().data(|d| d.get_temp::<bool>(all_id)) == Some(true);
    let matching: Vec<&ExtensionItem> = skills
        .iter()
        .copied()
        .filter(|s| s.name.to_lowercase().contains(&needle))
        .collect();
    // A search always covers, and shows, every match.
    let limit = if needle.is_empty() && !show_all {
        SKILLS_PREVIEW
    } else {
        usize::MAX
    };
    for (idx, skill) in matching.iter().take(limit).enumerate() {
        if idx > 0 {
            ui.add_space(6.0);
        }
        let on = is_on(skill);
        draw_extension_row(ui, &skill.name, None, on, |ui| {
            if selection != SkillSelection::Each {
                return;
            }
            ui.add_enabled_ui(unlocked, |ui| {
                let tip = if on {
                    "Enabled for this chat (click to disable)"
                } else {
                    "Disabled for this chat (click to enable)"
                };
                if draw_toggle_switch(ui, on, tip).clicked() {
                    *action = Some(SessionOptionsAction::ToggleSkill(skill.id.clone()));
                }
            });
        });
    }
    if matching.is_empty() {
        draw_section_note(ui, "No matching skills");
    }
    if long && needle.is_empty() {
        ui.add_space(6.0);
        let label = if show_all {
            "Show fewer".to_string()
        } else {
            format!("Show all {}", skills.len())
        };
        if draw_text_link(ui, &label).clicked() {
            ui.data_mut(|d| d.insert_temp(all_id, !show_all));
        }
    }
}

/// Muted clickable text.
fn draw_text_link(ui: &mut Ui, text: &str) -> egui::Response {
    let link = ui.add(
        egui::Label::new(RichText::new(text).size(11.5).color(theme::TEXT_MUTED))
            .selectable(false)
            .sense(Sense::click()),
    );
    if link.hovered() {
        ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
    }
    link
}

fn draw_session_mcps_section(
    ui: &mut Ui,
    base_id: egui::Id,
    agent: AgentType,
    mcp_state: &McpState<'_>,
    mcps: &[ExtensionItem],
    controls_enabled: bool,
    action: &mut Option<SessionOptionsAction>,
) {
    // OpenCode: an MCP turned off globally cannot be enabled per chat.
    let is_locked = |m: &ExtensionItem| agent == AgentType::Opencode && !m.enabled;
    let is_on = |m: &ExtensionItem| !is_locked(m) && mcp_state.is_enabled(m);
    let detail = (!mcps.is_empty()).then(|| {
        let active = mcps.iter().filter(|m| is_on(m)).count();
        let custom = !mcp_state.is_default() && !mcp_state.is_none();
        let suffix = if custom { " · custom" } else { "" };
        format!("{active} of {}{suffix}", mcps.len())
    });

    let open = draw_section_header(
        ui,
        base_id.with("mcp_open"),
        "MCP servers",
        detail,
        true,
        |ui| {
            ui.add_enabled_ui(controls_enabled, |ui| {
                let off = mcp_state.is_none();
                let tip = if off {
                    "MCP servers off (click to restore the default ones)"
                } else {
                    "MCP servers on (click to turn them all off)"
                };
                if draw_toggle_switch(ui, !off, tip).clicked() {
                    *action = Some(mcp_switch_action(off));
                }
                let custom = !mcp_state.is_default() && !off;
                if custom && draw_reset_button(ui, "Go back to the default MCP servers") {
                    *action = Some(SessionOptionsAction::SetMcpDefault);
                }
            });
        },
    );
    if !open {
        return;
    }
    ui.add_space(6.0);

    if mcps.is_empty() {
        draw_section_note(
            ui,
            if agent == AgentType::Opencode {
                "No MCP servers configured in OpenCode"
            } else {
                "No MCP servers configured"
            },
        );
    }
    for (idx, mcp) in mcps.iter().enumerate() {
        if idx > 0 {
            ui.add_space(6.0);
        }
        let locked = is_locked(mcp);
        let active = is_on(mcp);
        let tip = if locked {
            mcp.summary.as_deref().unwrap_or("Disabled globally")
        } else if active {
            "Enabled for this session (click to disable)"
        } else {
            "Disabled for this session (click to enable)"
        };
        draw_extension_row(ui, &mcp.name, mcp.summary.as_deref(), active, |ui| {
            ui.add_enabled_ui(controls_enabled && !locked, |ui| {
                if draw_toggle_switch(ui, active, tip).clicked() {
                    *action = Some(SessionOptionsAction::ToggleMcpServer(mcp.id.clone()));
                }
            });
        });
    }
}

/// Read only: plugins are not selectable per chat.
fn draw_plugins_section(ui: &mut Ui, base_id: egui::Id, plugins: &[ExtensionItem]) {
    let enabled: Vec<&ExtensionItem> = plugins
        .iter()
        .filter(|p| p.enabled && !p.inactive)
        .collect();
    if enabled.is_empty() {
        return;
    }
    ui.add_space(10.0);
    let open = draw_section_header(
        ui,
        base_id.with("plugins_open"),
        "Plugins",
        Some(format!("{} active", enabled.len())),
        false,
        |ui| {
            ui.label(RichText::new("(global)").size(10.5).color(theme::TEXT_DIM));
        },
    );
    if open {
        for plugin in enabled {
            ui.add_space(6.0);
            draw_extension_row(ui, &plugin.name, plugin.summary.as_deref(), true, |_| {});
        }
    }
}

fn launch_options_view(opts: &LaunchOptions, agent: AgentType) -> SessionOptionsView<'_> {
    let mcp_state = match &opts.mcp_mode {
        McpSelectionMode::Default => McpState::Default,
        McpSelectionMode::None => McpState::None,
        McpSelectionMode::Custom(set) => McpState::CustomSet(set),
    };
    SessionOptionsView {
        effort: opts.effort_for(agent),
        efforts: Some(opts.efforts_for(agent).to_vec()),
        disable_skills: opts.disable_skills,
        disabled_skills: opts.disabled_skills_for(agent),
        safe_mode: opts.safe_mode,
        chrome: (agent == AgentType::Claude).then_some(opts.chrome),
        browser: None,
        worktree: Some(opts.worktree),
        permission_mode: (agent == AgentType::Claude).then_some(opts.effective_permission_mode()),
        mcp_state,
    }
}

/// Browser grant row of the chat options; returns the wanted state when toggled.
fn draw_browser_option(ui: &mut Ui, view: &BrowserOptionsView<'_>) -> Option<bool> {
    let status = view.status;
    let mut wanted = None;
    ui.add_space(6.0);
    draw_option_row(
        ui,
        "Browser",
        &browser_option_notes(view),
        SWITCH_SLOT_W,
        |ui| {
            ui.add_enabled_ui(status.available && !view.pending, |ui| {
                if draw_toggle_switch(ui, status.enabled, "Let this chat use your Chrome").clicked()
                {
                    wanted = Some(!status.enabled);
                }
            });
        },
    );
    wanted
}

/// Lines under the Browser toggle.
fn browser_option_notes(view: &BrowserOptionsView<'_>) -> Vec<(String, egui::Color32)> {
    let status = view.status;
    let mut notes = vec![if status.connected {
        ("Chrome connected".to_string(), theme::TEXT_MUTED)
    } else {
        ("Chrome not connected".to_string(), theme::TEXT_DIM)
    }];
    if !status.available
        && let Some(reason) = &status.unavailable_reason
    {
        notes.push((reason.clone(), theme::AMBER));
    }
    if status.approvals_required {
        notes.push((
            "This chat runs with approvals.".to_string(),
            theme::TEXT_MUTED,
        ));
    }
    if let Some(err) = view.error {
        notes.push((err.to_string(), theme::RED));
    }
    notes
}

/// Lines of the bar above the composer, besides the active row.
fn browser_bar_notes(status: &SessionBrowserStatus) -> Vec<String> {
    let mut notes = Vec::new();
    if let Some(site) = &status.waiting_for_site {
        notes.push(format!(
            "Click Allow in Chrome on the computer to open {site}."
        ));
    }
    if status.enabled && !status.connected {
        notes.push("Chrome not connected".to_string());
    }
    notes
}

fn browser_active_label(active: &BrowserActivity) -> String {
    match &active.site {
        Some(site) => format!("\u{25cf} Browser: {site}"),
        None => "\u{25cf} Browser active".to_string(),
    }
}

/// Browser state of the open chat, just above the composer.
fn draw_browser_bar(app: &mut TillrApp, ui: &mut Ui) {
    let Some(status) = app.session_browser() else {
        return;
    };
    let notes = browser_bar_notes(status);
    let active = status.active.as_ref().map(browser_active_label);
    if active.is_none() && notes.is_empty() {
        return;
    }
    let pending = app.browser.pending();
    let error = app.browser.error().filter(|_| active.is_some());
    let mut stop = false;
    egui::Frame::new()
        .fill(theme::BG_SUBTLE)
        .stroke(Stroke::new(1.0_f32, theme::BORDER_STRONG))
        .corner_radius(CornerRadius::same(theme::RADIUS_CARD))
        .inner_margin(Margin::symmetric(12, 6))
        .show(ui, |ui| {
            ui.set_width(ui.available_width());
            if let Some(label) = &active {
                ui.horizontal(|ui| {
                    ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                        let btn = ui.add_enabled(
                            !pending,
                            egui::Button::new(RichText::new("Stop").size(11.5).color(theme::RED))
                                .fill(theme::BG_ELEVATED)
                                .corner_radius(CornerRadius::same(theme::RADIUS_PILL)),
                        );
                        stop = btn.clicked();
                        ui.with_layout(Layout::left_to_right(Align::Center), |ui| {
                            ui.add(
                                egui::Label::new(
                                    RichText::new(label).size(12.0).color(theme::TEXT_PRIMARY),
                                )
                                .truncate(),
                            );
                        });
                    });
                });
            }
            for note in &notes {
                ui.add(egui::Label::new(RichText::new(note).size(11.5).color(theme::AMBER)).wrap());
            }
            if let Some(err) = error {
                ui.add(egui::Label::new(RichText::new(err).size(11.5).color(theme::RED)).wrap());
            }
        });
    ui.add_space(6.0);
    if stop {
        app.set_session_browser(false);
    }
}

fn draw_unified_options_card(
    ui: &mut Ui,
    base_id: egui::Id,
    agent: AgentType,
    view: &SessionOptionsView<'_>,
    session_controls_enabled: bool,
    ext_data: Option<&ExtensionsResponse>,
    ext_error: Option<&str>,
) -> UnifiedOptionsCardOutput {
    egui::Frame::new()
        .fill(theme::BG_SUBTLE)
        .stroke(Stroke::new(1.0_f32, theme::BORDER))
        .corner_radius(CornerRadius::same(theme::RADIUS_BOX))
        .inner_margin(Margin::symmetric(14, 12))
        .show(ui, |ui| {
            draw_unified_options_body(
                ui,
                base_id,
                agent,
                view,
                session_controls_enabled,
                ext_data,
                ext_error,
            )
        })
        .inner
}

const SWITCH_SLOT_W: f32 = 44.0;
const EFFORT_SELECT_W: f32 = 130.0;
const PERMISSION_SELECT_W: f32 = 160.0;

/// One settings row: label and optional hints on the left, control on the right.
fn draw_option_row(
    ui: &mut Ui,
    label: &str,
    notes: &[(String, Color32)],
    control_w: f32,
    control: impl FnOnce(&mut Ui),
) {
    let text_w = (ui.available_width() - control_w - 8.0).max(80.0);
    // Sized up front, so the control stays centred next to wrapping hints.
    let text_h = ui.fonts(|f| f.row_height(&FontId::proportional(12.0)))
        + notes
            .iter()
            .map(|(text, color)| {
                let font = FontId::proportional(10.5);
                1.0 + ui
                    .painter()
                    .layout(text.clone(), font, *color, text_w)
                    .size()
                    .y
            })
            .sum::<f32>();
    let row_h = text_h.max(SELECT_HEIGHT);
    let size = vec2(ui.available_width(), row_h);
    ui.allocate_ui_with_layout(size, Layout::left_to_right(Align::Center), |ui| {
        ui.set_min_height(row_h);
        ui.spacing_mut().item_spacing.x = 8.0;
        ui.allocate_ui_with_layout(vec2(text_w, text_h), Layout::top_down(Align::LEFT), |ui| {
            ui.set_width(text_w);
            ui.spacing_mut().item_spacing.y = 1.0;
            ui.add(
                egui::Label::new(RichText::new(label).size(12.0).color(theme::TEXT_BODY))
                    .selectable(false),
            );
            for (text, color) in notes {
                ui.add(egui::Label::new(RichText::new(text).size(10.5).color(*color)).wrap());
            }
        });
        ui.with_layout(Layout::right_to_left(Align::Center), control);
    });
}

/// An Options select: field style, with the shared rows in its menu.
fn draw_option_select(
    ui: &mut Ui,
    id: egui::Id,
    width: f32,
    selected: &str,
    menu: impl FnOnce(&mut Ui),
) {
    theme::with_field_style(ui, |ui| {
        ui.spacing_mut().interact_size.y = SELECT_HEIGHT;
        egui::ComboBox::from_id_salt(id)
            .width(width)
            .selected_text(
                RichText::new(selected)
                    .size(12.0)
                    .color(theme::TEXT_PRIMARY),
            )
            .show_ui(ui, |ui| {
                theme::apply_row_style(ui);
                menu(ui);
            });
    });
}

/// The effort select; returns the level picked from its menu.
fn draw_effort_select(
    ui: &mut Ui,
    base_id: egui::Id,
    view: &SessionOptionsView<'_>,
) -> Option<Option<EffortLevel>> {
    let mut picked = None;
    let selected = view.effort.map_or("Auto", |e| e.label());
    let id = base_id.with("effort_select");
    draw_option_select(ui, id, EFFORT_SELECT_W, selected, |ui| {
        let Some(efforts) = &view.efforts else {
            draw_section_note(ui, "Loading effort levels…");
            return;
        };
        if efforts.is_empty() {
            draw_section_note(ui, "This model has no effort levels");
            return;
        }
        let levels = efforts.iter().map(|&e| Some(e));
        for level in std::iter::once(None).chain(levels) {
            let label = level.map_or("Auto", |e| e.label());
            if ui.selectable_label(view.effort == level, label).clicked() {
                picked = Some(level);
            }
        }
    });
    picked
}

/// Label on the left, switch on the right; returns true when clicked.
fn draw_option_switch(ui: &mut Ui, label: &str, on: bool, tooltip: &str) -> bool {
    let mut clicked = false;
    draw_option_row(ui, label, &[], SWITCH_SLOT_W, |ui| {
        clicked = draw_toggle_switch(ui, on, tooltip).clicked();
    });
    clicked
}

fn draw_unified_options_body(
    ui: &mut Ui,
    base_id: egui::Id,
    agent: AgentType,
    view: &SessionOptionsView<'_>,
    session_controls_enabled: bool,
    ext_data: Option<&ExtensionsResponse>,
    ext_error: Option<&str>,
) -> UnifiedOptionsCardOutput {
    let mut out = UnifiedOptionsCardOutput::default();
    let is_oc = agent == AgentType::Opencode;

    ui.set_width(ui.available_width());

    // Per-chat controls are locked while a turn is running.
    ui.add_enabled_ui(session_controls_enabled, |ui| {
        // a. Core options, one per row. OpenCode has no effort or safe mode.
        if !is_oc {
            draw_option_row(ui, "Effort", &[], EFFORT_SELECT_W, |ui| {
                if let Some(picked) = draw_effort_select(ui, base_id, view) {
                    out.action = Some(SessionOptionsAction::SetEffort(picked));
                }
            });
            if draw_option_switch(
                ui,
                "Safe mode",
                view.safe_mode,
                "Restrict potentially destructive actions",
            ) {
                out.action = Some(SessionOptionsAction::ToggleSafeMode);
            }
        }
        if let Some(on) = view.chrome
            && draw_option_switch(ui, "Chrome", on, "Toggle Chrome MCP (Alt+C)")
        {
            out.action = Some(SessionOptionsAction::ToggleChrome);
        }
        if let Some(on) = view.worktree
            && draw_option_switch(
                ui,
                "Worktree",
                on,
                "Run this chat in an isolated Git worktree (new chats only)",
            )
        {
            out.action = Some(SessionOptionsAction::ToggleWorktree);
        }

        // Claude new chats only.
        if let Some(current) = view.permission_mode {
            draw_option_row(ui, "Permission mode", &[], PERMISSION_SELECT_W, |ui| {
                let id = base_id.with("permission_select");
                draw_option_select(ui, id, PERMISSION_SELECT_W, current.label(), |ui| {
                    for mode in ClaudePermissionMode::ALL {
                        if ui.selectable_label(current == mode, mode.label()).clicked() {
                            out.action = Some(SessionOptionsAction::SetPermissionMode(mode));
                        }
                    }
                });
            });
        }
    });

    // Outside the locked block: the Browser grant also changes mid-turn.
    if let Some(browser) = &view.browser
        && let Some(enabled) = draw_browser_option(ui, browser)
    {
        out.action = Some(SessionOptionsAction::SetBrowser(enabled));
    }

    ui.add_space(10.0);
    draw_hairline(ui);
    ui.add_space(10.0);

    // Single error banner (kept enabled while a turn runs).
    if let Some(err) = ext_error {
        if draw_extensions_error_banner(ui, base_id, err) {
            out.retry_extensions = true;
        }
        ui.add_space(10.0);
    }

    // b. Per-chat extensions; each section locks its own controls so it can still be folded.
    draw_session_skills_section(
        ui,
        base_id,
        agent,
        view,
        session_controls_enabled,
        ext_data,
        ext_error.is_some(),
        &mut out.action,
    );
    ui.add_space(10.0);
    match ext_data {
        None => {
            if ext_error.is_none() {
                draw_section_note(
                    ui,
                    if is_oc {
                        "Loading MCP servers…"
                    } else {
                        "Loading MCP servers & plugins…"
                    },
                );
            }
        }
        Some(data) => {
            draw_session_mcps_section(
                ui,
                base_id,
                agent,
                &view.mcp_state,
                &data.mcps,
                session_controls_enabled,
                &mut out.action,
            );
            draw_plugins_section(ui, base_id, &data.plugins);
        }
    }

    ui.add_space(10.0);
    draw_hairline(ui);
    ui.add_space(8.0);
    out.open_extensions = draw_text_link(ui, "Manage in Extensions →").clicked();

    out
}

fn apply_launch_options_action(
    opts: &mut LaunchOptions,
    agent: AgentType,
    ext_data: Option<&ExtensionsResponse>,
    action: SessionOptionsAction,
) {
    match action {
        // Existing chats only.
        SessionOptionsAction::SetBrowser(_) => {}
        SessionOptionsAction::SetPermissionMode(mode) => {
            opts.set_permission_mode(mode);
        }
        SessionOptionsAction::SetEffort(effort) => {
            opts.effort = effort;
        }
        SessionOptionsAction::SetSkillsAll => {
            opts.disable_skills = false;
            opts.disabled_skills.remove(&agent);
        }
        SessionOptionsAction::SetSkillsOff => {
            opts.disable_skills = true;
        }
        SessionOptionsAction::ToggleSkill(id) => {
            let skills = ext_data.map(|d| d.skills.as_slice()).unwrap_or_default();
            let next = toggle_skill_id(
                opts.disable_skills,
                opts.disabled_skills_for(agent),
                skills,
                &id,
            );
            opts.disable_skills = false;
            opts.disabled_skills.insert(agent, next);
        }
        SessionOptionsAction::ToggleSafeMode => {
            opts.safe_mode = !opts.safe_mode;
        }
        SessionOptionsAction::ToggleChrome => {
            if agent == AgentType::Claude {
                opts.chrome = !opts.chrome;
            }
        }
        SessionOptionsAction::ToggleWorktree => {
            opts.worktree = !opts.worktree;
        }
        SessionOptionsAction::SetMcpDefault => {
            opts.mcp_mode = McpSelectionMode::Default;
        }
        SessionOptionsAction::SetMcpNone => {
            opts.mcp_mode = McpSelectionMode::None;
        }
        SessionOptionsAction::ToggleMcpServer(id) => {
            let mcps = ext_data.map(|d| d.mcps.as_slice()).unwrap_or(&[]);
            opts.toggle_mcp_server(mcps, &id);
        }
    }
}

fn draw_launch_options_bar(
    ui: &mut Ui,
    agent: AgentType,
    opts: &mut LaunchOptions,
    ext_data: Option<&ExtensionsResponse>,
    ext_error: Option<&str>,
) -> LaunchOptionsBarOutput {
    let base_id = ui.id().with("launch_options_card");
    let view = launch_options_view(opts, agent);

    let card_out = draw_unified_options_card(ui, base_id, agent, &view, true, ext_data, ext_error);
    if let Some(action) = card_out.action {
        apply_launch_options_action(opts, agent, ext_data, action);
    }

    LaunchOptionsBarOutput {
        retry_extensions: card_out.retry_extensions,
        open_extensions: card_out.open_extensions,
    }
}

fn settings_section_icon(
    section: SettingsSection,
) -> (fn(&egui::Painter, egui::Rect, Color32), Color32) {
    match section {
        SettingsSection::Models => (icons::paint_layers, theme::TEXT_BODY),
        SettingsSection::Extensions => (icons::paint_plus, theme::TEXT_BODY),
        SettingsSection::Handoff => (icons::paint_swap, theme::TEXT_BODY),
        SettingsSection::Dictation => (icons::paint_mic, theme::TEXT_BODY),
        SettingsSection::System => (icons::paint_terminal, theme::TEXT_BODY),
        SettingsSection::RemoteAccess => (icons::paint_phone, theme::TEXT_BODY),
        SettingsSection::Notifications => (icons::paint_bell, theme::TEXT_BODY),
    }
}

fn provider_display_name(agent: AgentType) -> &'static str {
    match agent {
        AgentType::Agy => "Antigravity",
        AgentType::Claude => "Claude",
        AgentType::Opencode => "OpenCode",
        AgentType::Codex => "Codex",
        AgentType::Copilot => "Copilot",
        AgentType::Kimi => "Kimi",
        AgentType::Grok => "Grok",
        AgentType::Mistral => "Mistral",
        AgentType::Native => "Native",
    }
}

enum ProviderKeyUiAction {
    StartEdit(AgentType),
    CancelEdit,
    Save(AgentType, Option<String>),
}

fn draw_settings_menu_card(ui: &mut Ui, section: SettingsSection) -> bool {
    let (paint_icon, accent) = settings_section_icon(section);
    settings_nav_card(ui, paint_icon, accent, section.label(), None).clicked()
}

/// Card that opens a sub-page: icon, label, optional one-line summary and a chevron.
pub(crate) fn settings_nav_card(
    ui: &mut Ui,
    paint_icon: fn(&egui::Painter, egui::Rect, Color32),
    accent: Color32,
    label: &str,
    summary: Option<&str>,
) -> egui::Response {
    let card_id = ui.id().with(("settings_menu_card", label));
    let hovered = ui.rect_contains_pointer(
        ui.ctx()
            .data(|d| d.get_temp::<egui::Rect>(card_id))
            .unwrap_or(egui::Rect::NOTHING),
    );

    let resp = egui::Frame::new()
        .fill(if hovered {
            theme::BG_ELEVATED
        } else {
            theme::BG_SURFACE
        })
        .stroke(Stroke::new(
            1.0_f32,
            if hovered {
                theme::BORDER_STRONG
            } else {
                theme::BORDER
            },
        ))
        .corner_radius(CornerRadius::same(theme::RADIUS_BOX))
        .inner_margin(Margin::symmetric(12, 11))
        .show(ui, |ui| {
            ui.set_width(ui.available_width());
            ui.horizontal(|ui| {
                ui.spacing_mut().item_spacing.x = 10.0;
                icons::draw_icon(ui, 17.0, accent, paint_icon);
                let title = RichText::new(label)
                    .size(13.5)
                    .strong()
                    .color(theme::TEXT_PRIMARY);
                match summary {
                    None => {
                        ui.label(title);
                    }
                    Some(summary) => {
                        ui.vertical(|ui| {
                            // Leave room for the chevron.
                            ui.set_width((ui.available_width() - 24.0).max(0.0));
                            ui.spacing_mut().item_spacing.y = 2.0;
                            ui.label(title);
                            ui.add(
                                egui::Label::new(
                                    RichText::new(summary).size(11.0).color(theme::TEXT_DIM),
                                )
                                .truncate(),
                            );
                        });
                    }
                }
                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                    icons::draw_icon(
                        ui,
                        14.0,
                        if hovered {
                            theme::TEXT_PRIMARY
                        } else {
                            theme::TEXT_DIM
                        },
                        icons::paint_chevron_right,
                    );
                });
            });
        })
        .response
        .interact(Sense::click());

    ui.ctx().data_mut(|d| d.insert_temp(card_id, resp.rect));
    if resp.enabled() && resp.hovered() {
        ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
    }
    resp
}

/// "← Title" header of a sub-page; returns true when clicked.
pub(crate) fn settings_back_button(ui: &mut Ui, id_salt: &str, title: &str, size: f32) -> bool {
    let back_id = ui.id().with(id_salt);
    let hovered = ui.rect_contains_pointer(
        ui.ctx()
            .data(|d| d.get_temp::<egui::Rect>(back_id))
            .unwrap_or(egui::Rect::NOTHING),
    );
    let resp = egui::Frame::new()
        .fill(if hovered {
            theme::BG_ELEVATED
        } else {
            Color32::TRANSPARENT
        })
        .corner_radius(CornerRadius::same(theme::RADIUS_PILL))
        .inner_margin(Margin::symmetric(6, 4))
        .show(ui, |ui| {
            ui.horizontal(|ui| {
                ui.spacing_mut().item_spacing.x = 6.0;
                ui.label(
                    RichText::new(title)
                        .size(size)
                        .strong()
                        .color(theme::TEXT_PRIMARY),
                );
            });
        })
        .response
        .interact(Sense::click());
    ui.ctx().data_mut(|d| d.insert_temp(back_id, resp.rect));
    if resp.enabled() && resp.hovered() {
        ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
    }
    resp.clicked()
}

/// Models as plain wrapped text: names separated by " · ", no frames or backgrounds.
/// The selected model is drawn in the primary text color; hovering shows the raw id.
fn draw_model_list(ui: &mut Ui, models: &[ModelOption], selected: Option<&str>) {
    ui.horizontal_wrapped(|ui| {
        ui.spacing_mut().item_spacing.x = 0.0;
        for (i, m) in models.iter().enumerate() {
            if i > 0 {
                ui.label(RichText::new(" \u{b7} ").size(11.5).color(theme::TEXT_DIM));
            }
            let color = if selected == Some(m.value.as_str()) {
                theme::TEXT_PRIMARY
            } else {
                theme::TEXT_MUTED
            };
            ui.label(RichText::new(&m.label).size(11.5).color(color))
                .on_hover_text(&m.value);
        }
    });
}

fn native_text_field(ui: &mut Ui, label: &str, value: &mut String, hint: &str, enabled: bool) {
    ui.horizontal(|ui| {
        ui.add_sized(
            [64.0, 18.0],
            egui::Label::new(RichText::new(label).size(10.5).color(theme::TEXT_MUTED)),
        );
        ui.add_enabled(
            enabled,
            theme::Field(
                settings_field(egui::TextEdit::singleline(value))
                    .hint_text(hint)
                    .desired_width(f32::INFINITY),
            ),
        );
    });
}

/// Default billing toggle and the API-mode endpoint fields of the native card.
fn draw_native_api_fields(app: &mut TillrApp, ui: &mut Ui) {
    let saving = app.right_sidebar.native_saving;
    ui.horizontal(|ui| {
        ui.label(
            RichText::new("Default billing")
                .size(10.5)
                .strong()
                .color(theme::TEXT_MUTED),
        );
        let current = app
            .right_sidebar
            .native_draft
            .billing_mode
            .unwrap_or(NativeBillingMode::ApiKey);
        for mode in [NativeBillingMode::ApiKey, NativeBillingMode::Local] {
            if ui
                .add_enabled(
                    !saving,
                    egui::SelectableLabel::new(current == mode, mode.label()),
                )
                .clicked()
            {
                app.right_sidebar.native_draft.billing_mode = Some(mode);
                if mode == NativeBillingMode::Local {
                    // Local mode needs the endpoint fields in the "Models" section.
                    app.settings_models_open = true;
                }
            }
        }
    });
    ui.add_space(6.0);
    ui.label(
        RichText::new("API")
            .size(10.5)
            .strong()
            .color(theme::TEXT_MUTED),
    );
    ui.add_space(2.0);
    let draft = &mut app.right_sidebar.native_draft;
    native_text_field(
        ui,
        "Base URL",
        &mut draft.base_url,
        "https://api.openai.com/v1",
        !saving,
    );
    native_text_field(ui, "Model", &mut draft.model, "gpt-4o", !saving);
}

/// Local-mode endpoint fields and the Save button of the native card.
fn draw_native_local_fields(app: &mut TillrApp, ui: &mut Ui) {
    let saving = app.right_sidebar.native_saving;
    ui.label(
        RichText::new("Local mode")
            .size(10.5)
            .strong()
            .color(theme::TEXT_MUTED),
    );
    ui.add_space(2.0);
    let draft = &mut app.right_sidebar.native_draft;
    native_text_field(
        ui,
        "Base URL",
        &mut draft.local_base_url,
        "http://localhost:11434/v1",
        !saving,
    );
    native_text_field(
        ui,
        "Model",
        &mut draft.local_model,
        "qwen2.5-coder",
        !saving,
    );
}

/// Config-load error, Retry and Save button of the native settings.
fn draw_native_save(app: &mut TillrApp, ui: &mut Ui) {
    let saving = app.right_sidebar.native_saving;
    ui.add_space(4.0);
    if let Some(err) = app.native_config_error.clone() {
        ui.horizontal(|ui| {
            ui.label(
                RichText::new(format!("Config load failed: {err}"))
                    .size(10.0)
                    .color(theme::RED),
            );
            if ui.add(settings_button("Retry")).clicked() {
                app.fetch_native_config();
            }
        });
    }
    // Saving before the daemon config loaded would reset every field.
    let can_save = !saving && app.native_config.is_some();
    if ui
        .add_enabled(
            can_save,
            settings_button(
                RichText::new(if saving { "Saving..." } else { "Save" })
                    .size(10.5)
                    .strong(),
            ),
        )
        .clicked()
    {
        app.save_native_config();
    }
    if let Some(ref err) = app.right_sidebar.native_error {
        ui.add_space(4.0);
        ui.label(RichText::new(err).size(10.0).color(theme::RED));
    }
}

fn draw_settings_models_section(
    app: &mut TillrApp,
    ui: &mut Ui,
    do_refresh_models: &mut bool,
    key_action: &mut Option<ProviderKeyUiAction>,
) {
    match app.settings_subscription {
        Some(agent) => draw_subscription_detail(app, ui, agent, key_action),
        None => draw_subscription_list(app, ui, do_refresh_models),
    }
}

fn draw_subscription_list(app: &mut TillrApp, ui: &mut Ui, do_refresh_models: &mut bool) {
    ui.horizontal(|ui| {
        ui.label(
            RichText::new("Models & Subscriptions")
                .size(13.0)
                .strong()
                .color(theme::TEXT_PRIMARY),
        );
        ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
            if flat_rect_icon_button(ui, 24.0, "Refresh models & quota", icons::paint_refresh)
                .clicked()
            {
                *do_refresh_models = true;
            }
        });
    });
    if let Some(ref err) = app.right_sidebar.provider_keys_error {
        ui.add_space(4.0);
        ui.label(RichText::new(err).size(10.5).color(theme::RED));
    }
    ui.add_space(8.0);

    for (idx, agent) in AGENT_ORDER.iter().copied().enumerate() {
        if idx > 0 {
            ui.add_space(8.0);
        }
        let plan_opt = app
            .settings_models_for(agent)
            .and_then(|m| m.plan.as_deref())
            .filter(|p| !p.trim().is_empty())
            .map(str::to_string);
        if draw_subscription_row(ui, agent, plan_opt.as_deref()) {
            app.open_settings_subscription(agent);
        }
    }
}

fn provider_subtitle_with_plan(agent: AgentType, plan: Option<&str>) -> String {
    match plan.map(str::trim).filter(|p| !p.is_empty()) {
        Some(p) => format!("{} \u{b7} {p}", agent.subscription_subtitle()),
        None => agent.subscription_subtitle().to_string(),
    }
}

/// Clickable subscription row: icon, label, subtitle (with plan integrated), chevron.
fn draw_subscription_row(ui: &mut Ui, agent: AgentType, plan: Option<&str>) -> bool {
    let card_id = ui
        .id()
        .with(("subscription_row", provider_display_name(agent)));
    let hovered = ui.rect_contains_pointer(
        ui.ctx()
            .data(|d| d.get_temp::<egui::Rect>(card_id))
            .unwrap_or(egui::Rect::NOTHING),
    );
    let resp = egui::Frame::new()
        .fill(if hovered {
            theme::BG_ELEVATED
        } else {
            theme::BG_SURFACE
        })
        .stroke(Stroke::new(
            1.0_f32,
            if hovered {
                theme::BORDER_STRONG
            } else {
                theme::BORDER
            },
        ))
        .corner_radius(CornerRadius::same(theme::RADIUS_BOX))
        .inner_margin(Margin::same(12))
        .show(ui, |ui| {
            ui.set_width(ui.available_width());
            ui.horizontal(|ui| {
                ui.spacing_mut().item_spacing.x = 8.0;
                draw_provider_icon(ui, agent);
                ui.vertical(|ui| {
                    ui.spacing_mut().item_spacing.y = 1.0;
                    ui.label(
                        RichText::new(provider_display_name(agent))
                            .size(13.0)
                            .strong()
                            .color(theme::TEXT_PRIMARY),
                    );
                    ui.label(
                        RichText::new(provider_subtitle_with_plan(agent, plan))
                            .size(10.5)
                            .color(theme::TEXT_MUTED),
                    );
                });
                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                    icons::draw_icon(
                        ui,
                        14.0,
                        if hovered {
                            theme::TEXT_PRIMARY
                        } else {
                            theme::TEXT_DIM
                        },
                        icons::paint_chevron_right,
                    );
                });
            });
        })
        .response
        .interact(Sense::click());
    ui.ctx().data_mut(|d| d.insert_temp(card_id, resp.rect));
    if resp.enabled() && resp.hovered() {
        ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
    }
    resp.clicked()
}

fn draw_provider_icon(ui: &mut Ui, agent: AgentType) {
    egui::Frame::new()
        .fill(theme::BG_ELEVATED)
        .stroke(Stroke::new(1.0_f32, theme::BORDER))
        .corner_radius(CornerRadius::same(theme::RADIUS_BOX))
        .inner_margin(Margin::same(5))
        .show(ui, |ui| {
            icons::draw_icon(ui, 16.0, theme::TEXT_BODY, |p, r, c| {
                icons::paint_agent_logo(agent, p, r, c);
            });
        });
}

fn draw_subscription_detail(
    app: &mut TillrApp,
    ui: &mut Ui,
    agent: AgentType,
    key_action: &mut Option<ProviderKeyUiAction>,
) {
    if let Some(ref err) = app.right_sidebar.provider_keys_error {
        ui.label(RichText::new(err).size(10.5).color(theme::RED));
        ui.add_space(4.0);
    }
    let editing_agent = app.right_sidebar.editing_key_agent;
    let keys_loading = app.right_sidebar.provider_keys_loading;

    {
        let plan_opt = app
            .settings_models_for(agent)
            .and_then(|m| m.plan.as_deref())
            .filter(|p| !p.trim().is_empty())
            .map(str::to_string);
        let quota_clone = match (&app.quota, agent) {
            (Some(q), AgentType::Agy) => Some(q.agy.clone()),
            (Some(q), AgentType::Claude) => Some(q.claude.clone()),
            _ => None,
        };
        let key_info = app.provider_key_for(agent).cloned();
        let key_saving = app.key_saving_for(agent);
        let key_error = app.key_error_for(agent).map(str::to_string);
        let models_loading = app.settings_models_loading(agent);
        let models_error = app.settings_models_error(agent).map(str::to_string);
        let models_list = app.settings_models_for(agent).map(|r| r.models.clone());

        ui.scope(|ui| {
            apply_flat_settings_radii(ui);
            ui.set_width(ui.available_width());

            // Provider header: clean icon, name, subtitle with integrated plan text
            ui.horizontal(|ui| {
                ui.spacing_mut().item_spacing.x = 10.0;
                icons::draw_icon(ui, 20.0, theme::TEXT_BODY, |p, r, c| {
                    icons::paint_agent_logo(agent, p, r, c);
                });
                ui.vertical(|ui| {
                    ui.spacing_mut().item_spacing.y = 1.0;
                    ui.label(
                        RichText::new(provider_display_name(agent))
                            .size(13.5)
                            .strong()
                            .color(theme::TEXT_PRIMARY),
                    );
                    ui.label(
                        RichText::new(provider_subtitle_with_plan(agent, plan_opt.as_deref()))
                            .size(10.5)
                            .color(theme::TEXT_MUTED),
                    );
                });
            });

            // Quota / usage summary (flat on panel background)
            ui.add_space(10.0);
            ui.separator();
            ui.add_space(10.0);
            if let Some(ref q) = quota_clone {
                if let Some(ref err) = q.error {
                    ui.label(RichText::new(err).size(10.5).color(theme::RED));
                } else {
                    draw_quota_bar_row(
                        ui,
                        "5h",
                        q.five_hour_remaining,
                        q.five_hour_resets.as_deref(),
                    );
                    ui.add_space(6.0);
                    draw_quota_bar_row(
                        ui,
                        "7d",
                        q.weekly_remaining,
                        q.weekly_resets.as_deref(),
                    );
                    if let Some(ref sec) = q.secondary {
                        ui.add_space(8.0);
                        ui.label(
                            RichText::new(&sec.label)
                                .size(10.5)
                                .strong()
                                .color(theme::TEXT_MUTED),
                        );
                        ui.add_space(4.0);
                        draw_quota_bar_row(
                            ui,
                            "5h",
                            sec.five_hour_remaining,
                            sec.five_hour_resets.as_deref(),
                        );
                        ui.add_space(6.0);
                        draw_quota_bar_row(
                            ui,
                            "7d",
                            sec.weekly_remaining,
                            sec.weekly_resets.as_deref(),
                        );
                    }
                }
            } else if matches!(
                agent,
                AgentType::Opencode | AgentType::Codex | AgentType::Native
            ) {
                ui.label(
                    RichText::new("No subscription quota limit.")
                        .size(10.5)
                        .color(theme::TEXT_DIM),
                );
            } else {
                ui.label(
                    RichText::new("Quota not loaded yet.")
                        .size(10.5)
                        .color(theme::TEXT_DIM),
                );
            }

            if agent == AgentType::Native {
                ui.add_space(10.0);
                ui.separator();
                ui.add_space(10.0);
                draw_native_api_fields(app, ui);
            }

            // API Key management (flat on panel background)
            ui.add_space(10.0);
            ui.separator();
            ui.add_space(10.0);
            ui.horizontal(|ui| {
                ui.label(
                    RichText::new("API Key")
                        .size(10.5)
                        .strong()
                        .color(theme::TEXT_MUTED),
                );
                if let Some(ref info) = key_info {
                    ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                        ui.label(
                            RichText::new(&info.env_var)
                                .size(9.5)
                                .monospace()
                                .color(theme::TEXT_DIM),
                        );
                    });
                }
            });
            ui.add_space(4.0);

            if editing_agent == Some(agent) {
                let hint = key_info
                    .as_ref()
                    .map(|k| k.env_var.as_str())
                    .unwrap_or("API key");
                let resp = ui.add_enabled(
                    !key_saving,
                    theme::Field(settings_field(egui::TextEdit::singleline(&mut app.right_sidebar.key_draft))
                        .password(true)
                        .hint_text(hint)
                        .desired_width(f32::INFINITY)),
                );
                let enter_pressed =
                    resp.lost_focus() && ui.input(|i| i.key_pressed(egui::Key::Enter));
                ui.add_space(6.0);
                let trimmed = app.right_sidebar.key_draft.trim().to_string();
                let can_save = !key_saving && !trimmed.is_empty();
                ui.horizontal(|ui| {
                    ui.spacing_mut().item_spacing.x = 6.0;
                    if ui
                        .add_enabled(
                            can_save,
                            settings_button(
                                RichText::new(if key_saving { "Saving..." } else { "Save" })
                                    .size(10.5)
                                    .strong(),
                            ),
                        )
                        .clicked()
                        || (enter_pressed && can_save)
                    {
                        *key_action = Some(ProviderKeyUiAction::Save(agent, Some(trimmed)));
                    }
                    if ui
                        .add_enabled(
                            !key_saving,
                            settings_button(RichText::new("Cancel").size(10.5)),
                        )
                        .clicked()
                    {
                        *key_action = Some(ProviderKeyUiAction::CancelEdit);
                    }
                });
            } else if let Some(ref info) = key_info {
                let (status_text, status_color) = match info.source.as_str() {
                    "config" => (
                        format!(
                            "API Key: {}",
                            info.masked_key.as_deref().unwrap_or("configured")
                        ),
                        theme::EMERALD,
                    ),
                    "env" => (
                        format!(
                            "Env: {}",
                            info.masked_key.as_deref().unwrap_or("configured")
                        ),
                        theme::AMBER,
                    ),
                    _ if agent == AgentType::Native => {
                        ("API key / Local".to_string(), theme::TEXT_DIM)
                    }
                    _ => ("Subscription / CLI".to_string(), theme::TEXT_DIM),
                };
                ui.label(RichText::new(status_text).size(10.5).color(status_color));
                let hint = match info.source.as_str() {
                    "config" | "env" => "With an API key, usage is billed pay-as-you-go.",
                    _ if agent == AgentType::Native => {
                        "Without an API key the native loop will not start: save a key or switch to Local."
                    }
                    _ => match info.cli_login.as_deref() {
                        Some("logged-in") => {
                            "Without an API key, uses the CLI login: subscription connected."
                        }
                        Some("logged-out") => {
                            "Without an API key, uses the CLI login: not connected, sign in from the CLI."
                        }
                        _ => "Without an API key, uses the CLI login / subscription.",
                    },
                };
                ui.label(RichText::new(hint).size(9.5).color(theme::TEXT_DIM));
                ui.add_space(6.0);
                ui.horizontal(|ui| {
                    ui.spacing_mut().item_spacing.x = 6.0;
                    let edit_label = if info.configured {
                        "Edit"
                    } else {
                        "Add API key"
                    };
                    if ui
                        .add_enabled(
                            !key_saving,
                            settings_button(RichText::new(edit_label).size(10.5)),
                        )
                        .clicked()
                    {
                        *key_action = Some(ProviderKeyUiAction::StartEdit(agent));
                    }
                    if info.source == "config"
                        && ui
                            .add_enabled(
                                !key_saving,
                                settings_button(
                                    RichText::new(if key_saving {
                                        "Removing..."
                                    } else {
                                        "Remove"
                                    })
                                    .size(10.5)
                                    .color(theme::RED),
                                ),
                            )
                            .clicked()
                    {
                        *key_action = Some(ProviderKeyUiAction::Save(agent, None));
                    }
                });
            } else if keys_loading {
                ui.label(
                    RichText::new("Loading...")
                        .size(10.5)
                        .monospace()
                        .color(theme::TEXT_DIM),
                );
            } else {
                let unknown_hint = if agent == AgentType::Native {
                    "Without an API key the native loop will not start: save a key or switch to Local."
                } else {
                    "Without an API key, uses the CLI login / subscription."
                };
                let unknown_status = if agent == AgentType::Native {
                    "API key / Local"
                } else {
                    "Subscription / CLI"
                };
                ui.label(RichText::new(unknown_status).size(10.5).color(theme::TEXT_DIM));
                ui.label(RichText::new(unknown_hint).size(9.5).color(theme::TEXT_DIM));
                ui.add_space(6.0);
                if ui
                    .add_enabled(
                        !key_saving,
                        settings_button(RichText::new("Add API key").size(10.5)),
                    )
                    .clicked()
                {
                    *key_action = Some(ProviderKeyUiAction::StartEdit(agent));
                }
            }

            if let Some(ref err) = key_error {
                ui.add_space(4.0);
                ui.label(RichText::new(err).size(10.0).color(theme::RED));
            }

            // Collapsible "Models" section (collapsed by default, not persisted)
            ui.add_space(10.0);
            ui.separator();
            ui.add_space(10.0);
            let open = app.settings_models_open;
            if draw_collapsible_header(ui, "Models", open) {
                app.toggle_settings_models();
            }
            if open {
                ui.add_space(6.0);
                if agent == AgentType::Native {
                    draw_native_local_fields(app, ui);
                    ui.add_space(8.0);
                }
                if models_loading {
                    ui.label(
                        RichText::new("Loading models...")
                            .size(10.5)
                            .monospace()
                            .color(theme::TEXT_DIM),
                    );
                } else if let Some(ref err) = models_error {
                    ui.label(RichText::new(err).size(10.5).color(theme::RED));
                } else if let Some(ref models) = models_list {
                    if models.is_empty() {
                        ui.label(
                            RichText::new("No models available")
                                .size(10.5)
                                .color(theme::TEXT_DIM),
                        );
                    } else {
                        let selected = app.launch_opts.model_for(agent).map(str::to_string);
                        let info = app
                            .settings_models_for(agent)
                            .and_then(|r| r.default_model.as_ref());
                        let visible: Vec<ModelOption> = models
                            .iter()
                            .filter(|m| !hides_model(info, &m.value, selected.as_deref()))
                            .cloned()
                            .collect();
                        draw_model_list(ui, &visible, selected.as_deref());
                    }
                } else {
                    ui.label(
                        RichText::new("Offline / not loaded yet.")
                            .size(10.5)
                            .color(theme::TEXT_DIM),
                    );
                }
            }

            // Single Save footer for all native fields (API + local).
            if agent == AgentType::Native {
                ui.add_space(8.0);
                draw_native_save(app, ui);
            }
        });
    }
}

/// Clickable section header with a chevron; returns true when toggled.
pub(crate) fn draw_collapsible_header(ui: &mut Ui, title: &str, open: bool) -> bool {
    let resp = ui
        .horizontal(|ui| {
            ui.spacing_mut().item_spacing.x = 6.0;
            icons::draw_icon(
                ui,
                12.0,
                theme::TEXT_MUTED,
                if open {
                    icons::paint_chevron_down
                } else {
                    icons::paint_chevron_right
                },
            );
            ui.add(
                egui::Label::new(
                    RichText::new(title)
                        .size(10.5)
                        .strong()
                        .color(theme::TEXT_MUTED),
                )
                // The whole row toggles, the title included.
                .selectable(false),
            );
            ui.allocate_space(egui::vec2(ui.available_width(), 0.0));
        })
        .response
        .interact(Sense::click());
    if resp.enabled() && resp.hovered() {
        ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
    }
    resp.clicked()
}

/// (fill, stroke, text) of an Extensions button. Neutral on purpose: the primary action
/// is a filled grey surface, the others are outlines.
fn ext_button_colors(primary: bool, hovered: bool, focused: bool) -> (Color32, Color32, Color32) {
    let (fill, stroke, text) = match (primary, hovered) {
        (true, false) => (
            theme::BORDER_STRONG,
            theme::BORDER_STRONG,
            theme::TEXT_PRIMARY,
        ),
        (true, true) => (theme::BORDER_STRONG, theme::TEXT_MUTED, theme::TEXT_PRIMARY),
        (false, false) => (Color32::TRANSPARENT, theme::BORDER, theme::TEXT_BODY),
        (false, true) => (theme::BG_ELEVATED, theme::BORDER_STRONG, theme::TEXT_BODY),
    };
    (fill, if focused { theme::ACCENT } else { stroke }, text)
}

pub(crate) fn ext_small_button(ui: &mut Ui, label: &str, primary: bool) -> egui::Response {
    let font = FontId::proportional(11.0);
    let galley = ui
        .painter()
        .layout_no_wrap(label.to_string(), font, Color32::PLACEHOLDER);
    let size = vec2((galley.size().x + 20.0).max(56.0), SETTINGS_CONTROL_HEIGHT);
    let (rect, resp) = ui.allocate_exact_size(size, Sense::click());
    resp.widget_info(|| {
        egui::WidgetInfo::labeled(egui::WidgetType::Button, ui.is_enabled(), label)
    });
    let hovered = ui.is_enabled() && resp.hovered();
    if ui.is_rect_visible(rect) {
        let (fill, stroke, color) = ext_button_colors(primary, hovered, resp.has_focus());
        ui.painter().rect(
            rect,
            CornerRadius::same(theme::RADIUS_PILL),
            fill,
            Stroke::new(1.0_f32, stroke),
            egui::StrokeKind::Inside,
        );
        let pos = rect.center() - galley.size() * 0.5;
        ui.painter().galley(pos, galley, color);
    }
    if hovered {
        ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
    }
    resp
}

const INSTALL_CATALOG_LABEL: &str = "Install skills & MCP servers";

/// Full-width action that opens the install catalog; deliberately unlike a tab.
fn ext_install_button(ui: &mut Ui) -> egui::Response {
    let size = vec2(ui.available_width(), 38.0);
    let (rect, resp) = ui.allocate_exact_size(size, Sense::click());
    resp.widget_info(|| {
        egui::WidgetInfo::labeled(
            egui::WidgetType::Button,
            ui.is_enabled(),
            INSTALL_CATALOG_LABEL,
        )
    });
    if ui.is_rect_visible(rect) {
        let (fill, stroke) = if resp.hovered() || resp.has_focus() {
            (theme::BG_SURFACE, theme::BORDER_STRONG)
        } else {
            (theme::BG_ELEVATED, theme::BORDER_STRONG)
        };
        let painter = ui.painter();
        painter.rect(
            rect,
            CornerRadius::same(theme::RADIUS_PILL),
            fill,
            Stroke::new(1.0_f32, stroke),
            egui::StrokeKind::Inside,
        );
        let icon =
            |x: f32| egui::Rect::from_center_size(pos2(x, rect.center().y), vec2(14.0, 14.0));
        icons::paint_download(painter, icon(rect.left() + 19.0), theme::TEXT_PRIMARY);
        icons::paint_chevron_right(painter, icon(rect.right() - 16.0), theme::TEXT_MUTED);
        painter.text(
            rect.left_center() + vec2(34.0, 0.0),
            egui::Align2::LEFT_CENTER,
            INSTALL_CATALOG_LABEL,
            FontId::proportional(12.5),
            theme::TEXT_PRIMARY,
        );
    }
    if resp.enabled() && resp.hovered() {
        ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
    }
    resp
}

/// Left-aligned button that opens one of the "add" forms.
fn ext_add_button(ui: &mut Ui, label: &str, width: f32) -> egui::Response {
    let size = vec2(width, 32.0);
    let (rect, resp) = ui.allocate_exact_size(size, Sense::click());
    resp.widget_info(|| {
        egui::WidgetInfo::labeled(egui::WidgetType::Button, ui.is_enabled(), label)
    });
    if ui.is_rect_visible(rect) {
        let (fill, stroke) = if resp.hovered() {
            (theme::BG_ELEVATED, theme::BORDER_STRONG)
        } else {
            (theme::BG_SURFACE, theme::BORDER)
        };
        ui.painter().rect(
            rect,
            CornerRadius::same(theme::RADIUS_PILL),
            fill,
            Stroke::new(1.0_f32, stroke),
            egui::StrokeKind::Inside,
        );
        ui.painter().text(
            rect.left_center() + vec2(12.0, 0.0),
            egui::Align2::LEFT_CENTER,
            label,
            FontId::proportional(11.5),
            theme::TEXT_BODY,
        );
    }
    if resp.enabled() && resp.hovered() {
        ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
    }
    resp
}

fn ext_field_label(ui: &mut Ui, label: &str) {
    ui.label(RichText::new(label).size(10.5).color(theme::TEXT_MUTED));
    ui.add_space(3.0);
}

fn ext_text_field(ui: &mut Ui, label: &str, text: &mut String, lines: usize, hint: &str) {
    ext_field_label(ui, label);
    let edit = if lines <= 1 {
        settings_field(TextEdit::singleline(text))
    } else {
        TextEdit::multiline(text)
            .desired_rows(lines)
            .margin(Margin::symmetric(8, 6))
    };
    let edit = edit
        .id_salt(("ext_field", label))
        .hint_text(RichText::new(hint).size(12.0).color(theme::TEXT_DIM))
        .desired_width(f32::INFINITY)
        .font(FontId::monospace(12.0));
    if lines <= 1 {
        ui.add(theme::Field(edit));
    } else {
        ui.add(theme::Area(edit));
    }
    ui.add_space(10.0);
}

fn ext_scope_select(ui: &mut Ui, scope: &mut String) {
    let mut choices = vec![crate::extensions::SCOPE_COMMON.to_string()];
    choices.extend(
        crate::extensions::MCP_ENGINES
            .iter()
            .map(|a| a.as_str().to_string()),
    );
    theme::with_field_style(ui, |ui| {
        ui.spacing_mut().button_padding = vec2(8.0, 4.0);
        egui::ComboBox::from_id_salt("ext_scope_select")
            .width(ui.available_width())
            .height(280.0)
            .selected_text(RichText::new(scope.as_str()).size(12.0).monospace())
            .show_ui(ui, |ui| {
                theme::apply_row_style(ui);
                ui.spacing_mut().item_spacing.y = 2.0;
                ui.spacing_mut().button_padding = vec2(8.0, 5.0);
                for c in choices {
                    let text = RichText::new(c.as_str()).size(12.0).monospace();
                    ui.selectable_value(scope, c.clone(), text);
                }
            });
    });
}

/// stdio when off, http when on.
fn ext_transport_control(ui: &mut Ui, http: &mut bool) {
    ui.horizontal(|ui| {
        ui.label(
            RichText::new("HTTP server")
                .size(12.0)
                .color(theme::TEXT_BODY),
        );
        ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
            if draw_toggle_switch(ui, *http, "HTTP server (off: stdio command)").clicked() {
                *http = !*http;
            }
        });
    });
}

enum ExtAction {
    Install,
    SelectAll,
    Select(AgentType),
    Toggle(crate::extensions::RowKind, String, bool),
    ToggleShared(crate::extensions::RowKind, String, bool),
    AddSkill,
    SubmitSkill,
    CancelSkill,
    Edit(String, String),
    Delete(String, String),
    Add,
    Submit,
    Cancel,
}

fn draw_ext_draft_form(ui: &mut Ui, app: &mut TillrApp, action: &mut Option<ExtAction>) {
    let saving = app.ext_settings.saving;
    let can_save = app.ext_settings.can_edit_mcp();
    let Some(d) = app.ext_settings.draft.as_mut() else {
        return;
    };
    egui::Frame::new()
        .fill(theme::BG_SURFACE)
        .stroke(Stroke::new(1.0_f32, theme::BORDER))
        .corner_radius(CornerRadius::same(theme::RADIUS_BOX))
        .inner_margin(Margin::same(12))
        .show(ui, |ui| {
            apply_flat_settings_radii(ui);
            let v = ui.visuals_mut();
            v.widgets.inactive.bg_stroke = Stroke::new(1.0_f32, theme::BORDER);
            v.widgets.inactive.weak_bg_fill = theme::BG_BASE;
            v.widgets.hovered.bg_stroke = Stroke::new(1.0_f32, theme::BORDER_STRONG);
            // Focused text fields take their border from the selection stroke.
            v.selection.stroke = Stroke::new(1.0_f32, theme::TEXT_MUTED);
            ui.spacing_mut().item_spacing.y = 0.0;
            ui.set_width(ui.available_width());
            ui.label(
                RichText::new(if d.original.is_some() {
                    "Edit MCP server"
                } else {
                    "Add MCP server"
                })
                .size(12.5)
                .strong()
                .color(theme::TEXT_PRIMARY),
            );
            ui.add_space(10.0);
            if d.original.is_some() {
                ext_field_label(ui, "Name");
                ui.label(
                    RichText::new(&d.id)
                        .size(12.0)
                        .monospace()
                        .color(theme::TEXT_PRIMARY),
                );
                ui.add_space(10.0);
            } else {
                ext_text_field(ui, "Name", &mut d.id, 1, "my-server");
            }
            ext_field_label(ui, "Scope");
            ext_scope_select(ui, &mut d.scope);
            ui.add_space(10.0);
            ext_field_label(ui, "Transport");
            let mut http = d.http;
            ext_transport_control(ui, &mut http);
            d.set_http(http);
            ui.add_space(10.0);
            if d.http {
                ext_text_field(ui, "URL", &mut d.url, 1, "https://host/mcp");
                ext_text_field(ui, "Headers (Name=value per line)", &mut d.pairs, 2, "");
            } else {
                ext_text_field(ui, "Command", &mut d.command, 1, "npx");
                ext_text_field(ui, "Args (one per line)", &mut d.args, 2, "-y");
                ext_text_field(ui, "Env (KEY=VALUE per line)", &mut d.pairs, 2, "");
            }
            ui.horizontal(|ui| {
                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                    let label = "Allow all tools without prompting";
                    let on = d.auto_allow;
                    let resp =
                        draw_toggle_switch(ui, on, "Skip approval for every tool of this server");
                    resp.widget_info(|| {
                        egui::WidgetInfo::selected(egui::WidgetType::Checkbox, true, on, label)
                    });
                    let label_resp = ui
                        .with_layout(Layout::left_to_right(Align::Center), |ui| {
                            ui.add(
                                egui::Label::new(
                                    RichText::new(label).size(11.0).color(theme::TEXT_BODY),
                                )
                                .wrap()
                                .selectable(false)
                                .sense(Sense::click()),
                            )
                        })
                        .inner;
                    if label_resp.hovered() {
                        ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
                    }
                    if resp.clicked() || label_resp.clicked() {
                        d.auto_allow = !on;
                    }
                });
            });
            if let Some(ref e) = d.error {
                ui.add_space(8.0);
                ui.label(RichText::new(e).size(10.5).color(theme::RED));
            }
            ui.add_space(12.0);
            ui.allocate_ui_with_layout(
                vec2(ui.available_width(), 28.0),
                Layout::right_to_left(Align::Center),
                |ui| {
                    ui.spacing_mut().item_spacing.x = 8.0;
                    if ui
                        .add_enabled_ui(can_save, |ui| {
                            ext_small_button(ui, if saving { "Saving..." } else { "Save" }, true)
                        })
                        .inner
                        .clicked()
                    {
                        *action = Some(ExtAction::Submit);
                    }
                    if ext_small_button(ui, "Cancel", false).clicked() {
                        *action = Some(ExtAction::Cancel);
                    }
                },
            );
        });
}

fn draw_ext_skill_form(ui: &mut Ui, app: &mut TillrApp, action: &mut Option<ExtAction>) {
    let saving = app.ext_settings.skill_saving;
    let can_save = !app.ext_settings.shared_busy();
    let Some(d) = app.ext_settings.skill.as_mut() else {
        return;
    };
    egui::Frame::new()
        .fill(theme::BG_SURFACE)
        .stroke(Stroke::new(1.0_f32, theme::BORDER))
        .corner_radius(CornerRadius::same(theme::RADIUS_BOX))
        .inner_margin(Margin::same(12))
        .show(ui, |ui| {
            apply_flat_settings_radii(ui);
            let v = ui.visuals_mut();
            v.widgets.inactive.bg_stroke = Stroke::new(1.0_f32, theme::BORDER);
            v.widgets.inactive.weak_bg_fill = theme::BG_BASE;
            v.widgets.hovered.bg_stroke = Stroke::new(1.0_f32, theme::BORDER_STRONG);
            v.selection.stroke = Stroke::new(1.0_f32, theme::TEXT_MUTED);
            ui.spacing_mut().item_spacing.y = 0.0;
            ui.set_width(ui.available_width());
            ui.label(
                RichText::new("Add skill")
                    .size(12.5)
                    .strong()
                    .color(theme::TEXT_PRIMARY),
            );
            ui.add_space(10.0);
            ext_text_field(ui, "Name", &mut d.name, 1, "my-skill");
            ext_text_field(
                ui,
                "Description",
                &mut d.description,
                1,
                "When to use this skill",
            );
            ext_text_field(ui, "Instructions", &mut d.instructions, 6, "Markdown");
            if let Some(ref e) = d.error {
                ui.label(RichText::new(e).size(10.5).color(theme::RED));
            }
            ui.add_space(12.0);
            ui.allocate_ui_with_layout(
                vec2(ui.available_width(), 28.0),
                Layout::right_to_left(Align::Center),
                |ui| {
                    ui.spacing_mut().item_spacing.x = 8.0;
                    if ui
                        .add_enabled_ui(can_save, |ui| {
                            ext_small_button(ui, if saving { "Saving..." } else { "Save" }, true)
                        })
                        .inner
                        .clicked()
                    {
                        *action = Some(ExtAction::SubmitSkill);
                    }
                    if ext_small_button(ui, "Cancel", false).clicked() {
                        *action = Some(ExtAction::CancelSkill);
                    }
                },
            );
        });
}

pub(crate) fn ext_tab(ui: &mut Ui, label: &str, selected: bool) -> bool {
    ext_tab_button(ui, label, selected).clicked() && !selected
}

/// `ext_tab` for callers that also react to a click on the selected tab.
pub(crate) fn ext_tab_button(ui: &mut Ui, label: &str, selected: bool) -> egui::Response {
    ui.add(
        egui::Button::new(RichText::new(label).size(11.0).color(if selected {
            theme::TEXT_PRIMARY
        } else {
            theme::TEXT_MUTED
        }))
        .wrap_mode(egui::TextWrapMode::Extend)
        .fill(if selected {
            theme::BG_ELEVATED
        } else {
            Color32::TRANSPARENT
        })
        .stroke(Stroke::new(
            1.0_f32,
            if selected {
                theme::BORDER_STRONG
            } else {
                theme::BORDER
            },
        ))
        .corner_radius(CornerRadius::same(theme::RADIUS_PILL))
        .min_size(vec2(0.0, SETTINGS_CONTROL_HEIGHT)),
    )
}

pub(crate) fn ext_note(ui: &mut Ui, text: &str, color: Color32) {
    ui.add(egui::Label::new(RichText::new(text).size(10.5).color(color)).wrap());
    ui.add_space(4.0);
}

/// Card with separated rows, shared by the sections.
pub(crate) fn ext_card(ui: &mut Ui, add: impl FnOnce(&mut Ui)) {
    egui::Frame::new()
        .fill(theme::BG_SURFACE)
        .stroke(Stroke::new(1.0_f32, theme::BORDER))
        .corner_radius(CornerRadius::same(theme::RADIUS_BOX))
        .inner_margin(Margin::symmetric(10, 2))
        .show(ui, |ui| {
            ui.set_width(ui.available_width());
            ui.spacing_mut().item_spacing.y = 0.0;
            ui.visuals_mut().widgets.noninteractive.bg_stroke =
                Stroke::new(1.0_f32, theme::BORDER.gamma_multiply(0.7));
            add(ui);
        });
}

pub(crate) fn ext_separator(ui: &mut Ui) {
    ui.add(egui::Separator::default().spacing(1.0));
}

struct ExtRowState {
    can_edit: bool,
    can_toggle: bool,
    can_toggle_shared: bool,
}

fn draw_ext_section(
    ui: &mut Ui,
    title: &str,
    hint: Option<&str>,
    rows: &[crate::extensions::ExtRow],
    browser: Option<bool>,
    state: &ExtRowState,
    action: &mut Option<ExtAction>,
) {
    if rows.is_empty() && browser.is_none() {
        return;
    }
    ui.label(
        RichText::new(title.to_uppercase())
            .size(10.5)
            .strong()
            .color(theme::TEXT_MUTED),
    );
    ui.add_space(3.0);
    if let Some(hint) = hint {
        ext_note(ui, hint, theme::TEXT_DIM);
    }
    ext_card(ui, |ui| {
        for (idx, row) in rows.iter().enumerate() {
            if idx > 0 {
                ext_separator(ui);
            }
            ui.add_space(6.0);
            ui.push_id((title, idx), |ui| {
                draw_ext_row(ui, row, state, action);
            });
            ui.add_space(6.0);
        }
        if let Some(connected) = browser {
            if !rows.is_empty() {
                ext_separator(ui);
            }
            ui.add_space(6.0);
            draw_ext_browser_row(ui, connected);
            ui.add_space(6.0);
        }
    });
    ui.add_space(10.0);
}

pub(crate) fn ext_badge(ui: &mut Ui, text: &str) {
    egui::Frame::new()
        .fill(theme::BG_ELEVATED)
        .corner_radius(CornerRadius::same(theme::RADIUS_PILL))
        .inner_margin(Margin::symmetric(4, 0))
        .show(ui, |ui| {
            ui.add(
                egui::Label::new(RichText::new(text).size(9.5).color(theme::TEXT_MUTED))
                    .selectable(false),
            );
        });
}

fn draw_ext_browser_row(ui: &mut Ui, connected: bool) {
    ui.set_width(ui.available_width());
    ui.spacing_mut().item_spacing.y = 1.0;
    ui.horizontal(|ui| {
        ui.label(
            RichText::new("Browser")
                .size(12.5)
                .color(theme::TEXT_PRIMARY),
        );
        ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
            let (text, color) = if connected {
                ("connected", theme::TEXT_BODY)
            } else {
                ("not connected", theme::TEXT_DIM)
            };
            ui.label(RichText::new(text).size(10.5).color(color));
        });
    });
    ui.horizontal_wrapped(|ui| {
        ui.spacing_mut().item_spacing.x = 6.0;
        ext_badge(ui, "tillr");
        ui.label(
            RichText::new(
                "Tools are available in Chrome side panel chats and in chats where Browser is turned on",
            )
                .size(10.5)
                .color(theme::TEXT_MUTED),
        );
    });
}

fn draw_settings_extensions_section(app: &mut TillrApp, ui: &mut Ui) {
    // Keep the floating scrollbar off the buttons and cards. A margin is needed: the scroll
    // content already claims the full width, so `set_width` cannot shrink it.
    let scroll = ui.spacing().scroll;
    let reserved = scroll.bar_width + scroll.bar_inner_margin + scroll.bar_outer_margin;
    egui::Frame::new()
        .inner_margin(Margin {
            right: reserved.ceil() as i8,
            ..Margin::ZERO
        })
        .show(ui, |ui| {
            apply_flat_settings_radii(ui);
            draw_ext_content(app, ui)
        });
}

fn draw_ext_content(app: &mut TillrApp, ui: &mut Ui) {
    let mut action: Option<ExtAction> = None;
    let agent = app.ext_settings.agent;
    let all = app.ext_settings.all;

    // The catalog is a sub-view: no tabs, and its back control is the section header.
    if app.ext_settings.browse.open {
        crate::browse_ui::draw_catalog(app, ui);
        return;
    }

    // "All", then one tab per engine.
    ui.horizontal_wrapped(|ui| {
        ui.spacing_mut().item_spacing = vec2(4.0, 4.0);
        if ext_tab(ui, "All", all) {
            action = Some(ExtAction::SelectAll);
        }
        for a in crate::extensions::MCP_ENGINES {
            if matches!(
                a,
                AgentType::Copilot | AgentType::Kimi | AgentType::Grok | AgentType::Mistral
            ) && app.ext_settings.mcp.is_none()
            {
                continue;
            }
            if ext_tab(ui, a.label(), !all && a == agent) {
                action = Some(ExtAction::Select(a));
            }
        }
    });
    ui.add_space(8.0);
    if ext_install_button(ui).clicked() {
        action = Some(ExtAction::Install);
    }
    ui.add_space(6.0);

    if app.ext_settings.draft.is_some() {
        draw_ext_draft_form(ui, app, &mut action);
        ui.add_space(8.0);
    } else if app.ext_settings.skill.is_some() {
        draw_ext_skill_form(ui, app, &mut action);
        ui.add_space(8.0);
    } else {
        let can_add_mcp = app.ext_settings.can_edit_mcp();
        let can_add_skill = app.ext_settings.shared.is_some() && !app.ext_settings.skill_saving;
        ui.horizontal(|ui| {
            ui.spacing_mut().item_spacing.x = 6.0;
            let width = ((ui.available_width() - 6.0) * 0.5).max(0.0);
            if ui
                .add_enabled_ui(can_add_mcp, |ui| ext_add_button(ui, "+ Custom MCP", width))
                .inner
                .clicked()
            {
                action = Some(ExtAction::Add);
            }
            if ui
                .add_enabled_ui(can_add_skill, |ui| {
                    ext_add_button(ui, "+ Custom skill", width)
                })
                .inner
                .clicked()
            {
                action = Some(ExtAction::AddSkill);
            }
        });
    }
    ui.add_space(8.0);

    let ext = &app.ext_settings;
    if all && ext.shared_unsupported {
        ext_note(
            ui,
            "Update the tillr daemon to see shared extensions.",
            theme::TEXT_MUTED,
        );
        return finish_ext_action(app, action);
    }
    let errors = [
        ext.error.as_ref().filter(|_| !all),
        ext.mcp_error.as_ref(),
        ext.shared_error.as_ref(),
    ];
    for e in errors.into_iter().flatten() {
        ext_note(ui, e, theme::RED);
    }

    let free = ext.toggling.is_none();
    let state = ExtRowState {
        can_edit: ext.can_edit_mcp(),
        can_toggle: free,
        can_toggle_shared: !ext.shared_busy() && !ext.saving,
    };
    if all {
        match ext.shared.as_ref() {
            Some(shared) => {
                let rows = crate::extensions::build_all_rows(shared, ext.mcp.as_ref());
                let browser = Some(shared.browser.connected);
                draw_ext_section(ui, "Shared", None, &rows, browser, &state, &mut action);
            }
            None if ext.shared_error.is_none() => ext_note(ui, "Loading...", theme::TEXT_DIM),
            None => {}
        }
        return finish_ext_action(app, action);
    }

    let catalog = ext.catalog.get(&agent);
    if agent == AgentType::Claude && catalog.is_some_and(|c| c.replaces_native_mcps) {
        ext_note(
            ui,
            "tillr's MCP servers replace Claude's own ones, including the claude.ai connectors.",
            theme::TEXT_MUTED,
        );
    }
    let sections =
        crate::extensions::build_engine_rows(catalog, ext.mcp.as_ref(), ext.shared.as_ref(), agent);
    if sections.shared.is_empty() && sections.only.is_empty() {
        let msg = if ext.loading {
            "Loading..."
        } else {
            "No extensions found"
        };
        ext_note(ui, msg, theme::TEXT_DIM);
        return finish_ext_action(app, action);
    }
    let hint = ext
        .shared
        .is_some()
        .then_some("Switching these applies to every engine.");
    draw_ext_section(
        ui,
        "Shared",
        hint,
        &sections.shared,
        None,
        &state,
        &mut action,
    );
    let title = format!("{} only", crate::extensions::engine_title(agent));
    draw_ext_section(ui, &title, None, &sections.only, None, &state, &mut action);
    finish_ext_action(app, action);
}

fn draw_ext_row(
    ui: &mut Ui,
    row: &crate::extensions::ExtRow,
    state: &ExtRowState,
    action: &mut Option<ExtAction>,
) {
    use crate::extensions::Switch;
    const HEIGHT: f32 = 31.0;
    let can_edit = state.can_edit;
    // Controls first (right-aligned) so the name can take and truncate the rest.
    ui.allocate_ui_with_layout(
        vec2(ui.available_width(), HEIGHT),
        Layout::right_to_left(Align::Center),
        |ui| {
            ui.spacing_mut().item_spacing.x = 6.0;
            if row.switch != Switch::Hidden {
                let (active, tooltip) = match row.switch {
                    Switch::Shared => (state.can_toggle_shared, "Toggle for every engine"),
                    Switch::Engine => (state.can_toggle, "Toggle default for new chats"),
                    _ => (false, "Toggle default for new chats"),
                };
                let clicked = ui
                    .add_enabled_ui(active, |ui| {
                        draw_toggle_switch(ui, row.enabled, tooltip).clicked()
                    })
                    .inner;
                if clicked {
                    let (kind, id, en) = (row.kind, row.id.clone(), !row.enabled);
                    *action = Some(if row.switch == Switch::Shared {
                        ExtAction::ToggleShared(kind, id, en)
                    } else {
                        ExtAction::Toggle(kind, id, en)
                    });
                }
            }
            if row.managed {
                ui.add_enabled_ui(can_edit, |ui| {
                    ui.spacing_mut().item_spacing.x = 2.0;
                    let remove = flat_rect_icon_button(ui, 24.0, "Remove", |p, r, c| {
                        // The helper passes TEXT_PRIMARY only while hovered.
                        let c = if c == theme::TEXT_PRIMARY {
                            theme::RED
                        } else {
                            c
                        };
                        icons::paint_trash(p, r, c);
                    });
                    remove.widget_info(|| {
                        egui::WidgetInfo::labeled(egui::WidgetType::Button, can_edit, "Remove")
                    });
                    if remove.clicked() {
                        *action = Some(ExtAction::Delete(row.scope.clone(), row.id.clone()));
                    }
                    let edit = flat_rect_icon_button(ui, 24.0, "Edit", icons::paint_pencil);
                    edit.widget_info(|| {
                        egui::WidgetInfo::labeled(egui::WidgetType::Button, can_edit, "Edit")
                    });
                    if edit.clicked() {
                        *action = Some(ExtAction::Edit(row.scope.clone(), row.id.clone()));
                    }
                });
            }
            ui.allocate_ui_with_layout(
                vec2(ui.available_width(), HEIGHT),
                Layout::top_down(Align::Min),
                |ui| {
                    ui.set_min_width(ui.available_width());
                    ui.spacing_mut().item_spacing.y = 1.0;
                    if row.inactive {
                        ui.multiply_opacity(0.45);
                    }
                    ui.add(
                        egui::Label::new(
                            RichText::new(&row.name)
                                .size(12.5)
                                .color(theme::TEXT_PRIMARY),
                        )
                        .truncate(),
                    );
                    ui.horizontal(|ui| {
                        ui.spacing_mut().item_spacing.x = 6.0;
                        ext_badge(ui, row.kind.label());
                        let meta =
                            |text: &str| RichText::new(text).size(10.5).color(theme::TEXT_MUTED);
                        if let Some(ref label) = row.label {
                            let resp = ui.label(meta(&label.text));
                            if let Some(ref hover) = label.hover {
                                resp.on_hover_text(hover);
                            }
                        }
                        if let Some(ref sub) = row.subtitle {
                            // Truncated labels show their full text on hover.
                            ui.add(egui::Label::new(meta(sub)).truncate());
                        }
                    });
                    if let Some(ref note) = row.note {
                        let text = RichText::new(note).size(10.5).color(theme::TEXT_MUTED);
                        ui.add(egui::Label::new(text).wrap());
                    }
                },
            );
        },
    );
}

fn finish_ext_action(app: &mut TillrApp, action: Option<ExtAction>) {
    use crate::extensions::McpDraft;
    match action {
        None => {}
        Some(ExtAction::SelectAll) => app.select_ext_all(),
        Some(ExtAction::Install) => app.select_ext_browse(),
        Some(ExtAction::Select(a)) => app.select_ext_agent(a),
        Some(ExtAction::ToggleShared(kind, id, en)) => app.toggle_ext_shared(kind, id, en),
        Some(ExtAction::AddSkill) => app.ext_settings.skill = Some(Default::default()),
        Some(ExtAction::SubmitSkill) => app.submit_ext_skill(),
        Some(ExtAction::CancelSkill) => app.ext_settings.skill = None,
        Some(ExtAction::Toggle(kind, id, en)) => app.toggle_ext_row(kind, id, en),
        Some(ExtAction::Add) => {
            app.ext_settings.draft = Some(McpDraft::new(crate::extensions::SCOPE_COMMON));
        }
        Some(ExtAction::Edit(scope, id)) => {
            let server = app.ext_settings.mcp.as_ref().and_then(|c| {
                if scope == crate::extensions::SCOPE_COMMON {
                    c.common.get(&id)
                } else {
                    c.engines.get(&scope).and_then(|m| m.get(&id))
                }
                .cloned()
            });
            if let Some(s) = server {
                app.ext_settings.draft = Some(McpDraft::from_server(&scope, &id, &s));
            }
        }
        Some(ExtAction::Delete(scope, id)) => app.delete_ext_mcp(&scope, &id),
        Some(ExtAction::Submit) => app.submit_ext_draft(),
        Some(ExtAction::Cancel) => app.ext_settings.draft = None,
    }
}

fn format_dur(secs: u64) -> String {
    let days = secs / 86400;
    let hours = (secs % 86400) / 3600;
    let mins = (secs % 3600) / 60;
    if days > 0 {
        format!("{days}d {hours}h")
    } else if hours > 0 {
        format!("{hours}h {mins}m")
    } else {
        format!("{mins}m")
    }
}

fn format_eur(eur: f64) -> String {
    if eur < 0.01 && eur > 0.0 {
        format!("€{eur:.4}")
    } else {
        format!("€{eur:.2}")
    }
}

fn format_kwh(kwh: f64) -> String {
    if kwh < 0.1 && kwh > 0.0 {
        format!("{kwh:.3} kWh")
    } else {
        format!("{kwh:.2} kWh")
    }
}

fn temp_color(c: Option<f64>) -> Color32 {
    match c {
        None => theme::TEXT_DIM,
        Some(v) if v >= 80.0 => theme::RED,
        Some(v) if v >= 65.0 => theme::AMBER,
        Some(_) => theme::EMERALD,
    }
}

/// "host · up 6h 0m" shown in the PC status header.
fn host_uptime_label(host: &str, uptime_secs: u64) -> String {
    format!("{host} · up {}", format_dur(uptime_secs))
}

/// Where the power estimate comes from: "APU 5.0 W + 6 W", "Battery" or "Base estimate".
fn power_source_label(source: &str, apu_watts: Option<f64>, overhead_watts: f64) -> String {
    match source {
        "battery-discharge" => "Battery".to_string(),
        "apu-ppt" => format!("APU {:.1} W + {overhead_watts} W", apu_watts.unwrap_or(0.0)),
        _ => "Base estimate".to_string(),
    }
}

/// "€0.07/day · €1.98/month" projection value.
fn projection_label(day_eur: f64, month_eur: f64) -> String {
    format!(
        "{}/day · {}/month",
        format_eur(day_eur),
        format_eur(month_eur)
    )
}

/// "0.11 kWh · 7h 59m" secondary text of the energy rows.
fn energy_detail_label(kwh: f64, secs: u64) -> String {
    format!("{} · {}", format_kwh(kwh), format_dur(secs))
}

/// "11.0 W" value of the power row.
fn watts_label(watts: f64) -> String {
    format!("{watts:.1} W")
}

/// "100% Full · AC connected" (battery) or "AC direct" (no battery).
fn power_supply_label(b: &crate::protocol::BatteryMetrics) -> String {
    if !b.present {
        return "AC direct".to_string();
    }
    let cap = b
        .capacity_percent
        .map(|v| format!("{v:.0}%"))
        .unwrap_or_else(|| "—".into());
    let status = b.status.as_deref().unwrap_or("");
    let ac = if b.ac_online.unwrap_or(false) {
        "AC connected"
    } else {
        "On battery"
    };
    format!("{cap} {status} · {ac}").replace("  ", " ")
}

const SYS_LABEL_W: f32 = 72.0;
const SYS_VALUE_W: f32 = 56.0;
const SYS_BAR_W: f32 = 56.0;

/// Left-aligned cell of fixed width inside a wrapped row.
fn sys_cell(ui: &mut Ui, width: f32, text: RichText) {
    ui.allocate_ui_with_layout(
        vec2(width, 18.0),
        Layout::left_to_right(Align::Center),
        |ui| {
            ui.add(egui::Label::new(text).truncate());
        },
    );
}

fn sys_label(ui: &mut Ui, text: &str) {
    sys_cell(
        ui,
        SYS_LABEL_W,
        RichText::new(text).size(11.0).color(theme::TEXT_MUTED),
    );
}

fn sys_value(ui: &mut Ui, text: &str) {
    sys_cell(
        ui,
        SYS_VALUE_W,
        RichText::new(text)
            .size(12.0)
            .monospace()
            .strong()
            .color(theme::TEXT_PRIMARY),
    );
}

fn sys_weak(ui: &mut Ui, text: &str) {
    ui.label(
        RichText::new(text)
            .size(10.5)
            .monospace()
            .color(theme::TEXT_DIM),
    );
}

/// Label, bold value, weak detail (wraps below when the sidebar is narrow).
fn sys_row(ui: &mut Ui, label: &str, value: &str, detail: &str) {
    ui.horizontal_wrapped(|ui| {
        sys_label(ui, label);
        sys_value(ui, value);
        sys_weak(ui, detail);
    });
}

/// CPU / RAM row: label, percentage, thin progress bar, weak detail.
fn sys_bar_row(ui: &mut Ui, label: &str, pct: Option<f64>, detail: &str) {
    ui.horizontal_wrapped(|ui| {
        sys_label(ui, label);
        sys_value(
            ui,
            &pct.map(|v| format!("{v:.0}%"))
                .unwrap_or_else(|| "—".into()),
        );
        let (bar, _) = ui.allocate_exact_size(vec2(SYS_BAR_W, 5.0), Sense::hover());
        ui.painter().rect_filled(
            bar,
            CornerRadius::same(theme::RADIUS_PILL),
            theme::BG_ELEVATED,
        );
        let mut fill = bar;
        fill.set_width(bar.width() * (pct.unwrap_or(0.0) as f32 / 100.0).clamp(0.0, 1.0));
        ui.painter()
            .rect_filled(fill, CornerRadius::same(theme::RADIUS_PILL), theme::ACCENT);
        sys_weak(ui, detail);
    });
}

/// Flat key/value rows of the PC status card. Returns true when "Rate" was clicked.
fn draw_system_status_rows(ui: &mut Ui, s: &crate::protocol::SystemMetricsResponse) -> bool {
    let mut rate_clicked = false;
    ui.spacing_mut().item_spacing.y = 5.0;
    sys_row(
        ui,
        "Power",
        &watts_label(s.power.current_watts),
        &power_source_label(&s.power.source, s.power.apu_watts, s.power.overhead_watts),
    );
    sys_row(
        ui,
        "Today",
        &format_eur(s.energy.today_cost_eur),
        &energy_detail_label(s.energy.today_kwh, s.energy.today_seconds),
    );
    sys_row(
        ui,
        "This month",
        &format_eur(s.energy.month_cost_eur),
        &energy_detail_label(s.energy.month_kwh, s.energy.month_seconds),
    );
    ui.horizontal_wrapped(|ui| {
        sys_label(ui, "Projection");
        ui.label(
            RichText::new(projection_label(
                s.energy.projected_day_cost_eur,
                s.energy.projected_month_cost_eur,
            ))
            .size(12.0)
            .monospace()
            .strong()
            .color(theme::TEXT_PRIMARY),
        );
        sys_weak(ui, &format!("{} €/kWh ·", s.energy.price_per_kwh));
        let rate = ui.add(
            egui::Label::new(
                RichText::new("Rate")
                    .size(10.5)
                    .monospace()
                    .underline()
                    .color(theme::ACCENT),
            )
            .sense(Sense::click()),
        );
        if rate.hovered() {
            ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
        }
        rate_clicked = rate.clicked();
    });
    ui.add_space(4.0);
    ui.separator();
    ui.add_space(4.0);
    let gib = 1024.0 * 1024.0 * 1024.0;
    sys_bar_row(
        ui,
        "CPU",
        s.cpu.usage_percent,
        &format!("{} core · load {:.2}", s.cpu.cores, s.cpu.load_avg[0]),
    );
    sys_bar_row(
        ui,
        "RAM",
        Some(s.memory.used_percent),
        &format!(
            "{:.1} / {:.1} GB",
            s.memory.used_bytes as f64 / gib,
            s.memory.total_bytes as f64 / gib
        ),
    );
    let t = &s.temperatures;
    let temps = [("CPU", t.cpu_c), ("GPU", t.gpu_c), ("SSD", t.nvme_c)];
    if temps.iter().any(|(_, v)| v.is_some()) || s.fan_rpm.is_some() {
        ui.horizontal_wrapped(|ui| {
            sys_label(ui, "Temp");
            let mut first = true;
            for (name, v) in temps {
                let Some(v) = v else { continue };
                if !first {
                    sys_weak(ui, "·");
                }
                first = false;
                ui.label(
                    RichText::new(format!("{name} {v:.0}°"))
                        .size(11.0)
                        .monospace()
                        .color(temp_color(Some(v))),
                );
            }
            if let Some(rpm) = s.fan_rpm {
                if !first {
                    sys_weak(ui, "·");
                }
                sys_weak(ui, &format!("fan {rpm} RPM"));
            }
        });
    }
    ui.horizontal_wrapped(|ui| {
        sys_label(ui, "Power supply");
        ui.label(
            RichText::new(power_supply_label(&s.battery))
                .size(11.0)
                .monospace()
                .color(theme::TEXT_BODY),
        );
    });
    rate_clicked
}

fn draw_right_sidebar(app: &mut TillrApp, ui: &mut Ui) {
    let mut close = false;
    let mut do_refresh = false;
    let mut do_refresh_models = false;
    let mut key_action: Option<ProviderKeyUiAction> = None;
    let mut do_test_notif = false;
    let mut do_mark_all_read = false;
    let mut energy_update: Option<UpdateEnergySettingsRequest> = None;
    let mut open_section: Option<SettingsSection> = None;
    let mut go_back = false;

    // Header
    ui.horizontal(|ui| {
        ui.spacing_mut().item_spacing.x = 6.0;
        icons::draw_icon(ui, 7.0, theme::TEXT_DIM, icons::paint_dot);
        ui.label(
            RichText::new("tillr Agent Client")
                .size(11.5)
                .color(theme::TEXT_MUTED),
        );

        ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
            if flat_rect_icon_button(ui, 26.0, "Close (Esc)", icons::paint_close).clicked() {
                close = true;
            }
        });
    });

    ui.add_space(6.0);
    if let Some(section) = app.settings_section {
        let catalog = section == SettingsSection::Extensions && app.ext_settings.browse.open;
        let title = match (section, app.settings_subscription) {
            _ if catalog => format!("‹ {}", section.label()),
            (SettingsSection::Models, Some(agent)) => {
                format!("← {}", provider_display_name(agent))
            }
            _ => format!("← {}", section.label()),
        };
        let size = if catalog { 12.5 } else { 16.0 };
        if settings_back_button(ui, "settings_back_header", &title, size) {
            go_back = true;
        }
        if catalog {
            ui.add_space(4.0);
            ui.label(
                RichText::new(INSTALL_CATALOG_LABEL)
                    .size(16.0)
                    .strong()
                    .color(theme::TEXT_PRIMARY),
            );
        }
    } else {
        ui.label(
            RichText::new("Settings")
                .size(17.5)
                .strong()
                .color(theme::TEXT_PRIMARY),
        );
    }
    ui.add_space(10.0);

    ScrollArea::vertical()
        // The catalog scrolls on its own, so going back keeps the list position.
        .id_salt((
            "right_settings_sidebar_scroll",
            app.settings_section,
            app.ext_settings.browse.open,
        ))
        .auto_shrink([false, false])
        .show(ui, |ui| {
            ui.set_width(ui.available_width());

            match app.settings_section {
                None => {
                    for (idx, section) in SettingsSection::ALL.iter().copied().enumerate() {
                        if idx > 0 {
                            ui.add_space(8.0);
                        }
                        if draw_settings_menu_card(ui, section) {
                            open_section = Some(section);
                        }
                    }
                    let version_line = match app.daemon_version.as_deref() {
                        Some(v) => {
                            format!(
                                "tillr Desktop v{} \u{b7} Daemon v{v}",
                                env!("CARGO_PKG_VERSION")
                            )
                        }
                        None => format!("tillr Desktop v{}", env!("CARGO_PKG_VERSION")),
                    };
                    ui.add_space(16.0);
                    ui.vertical_centered(|ui| {
                        ui.label(
                            RichText::new(version_line)
                                .size(10.5)
                                .monospace()
                                .color(theme::TEXT_DIM),
                        );
                    });
                }
                Some(SettingsSection::Models) => {
                    draw_settings_models_section(app, ui, &mut do_refresh_models, &mut key_action);
                }
                Some(SettingsSection::Extensions) => {
                    draw_settings_extensions_section(app, ui);
                }
                Some(SettingsSection::System) => {
                    ui.scope(|ui| {
                        apply_flat_settings_radii(ui);
                        ui.set_width(ui.available_width());

                        let mut rate_clicked = false;
                        ui.horizontal(|ui| {
                            if let Some(ref s) = app.system {
                                ui.add(
                                    egui::Label::new(
                                        RichText::new(host_uptime_label(
                                            &s.hostname,
                                            s.uptime_seconds,
                                        ))
                                        .size(11.5)
                                        .color(theme::TEXT_MUTED),
                                    )
                                    .truncate(),
                                );
                            } else {
                                ui.label(
                                    RichText::new("PC Status & Power")
                                        .size(12.0)
                                        .color(theme::TEXT_MUTED),
                                );
                            }
                            ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                                if flat_rect_icon_button(
                                    ui,
                                    24.0,
                                    "Refresh PC status",
                                    icons::paint_refresh,
                                )
                                .clicked()
                                {
                                    do_refresh = true;
                                }
                            });
                        });
                        ui.add_space(6.0);
                        ui.separator();
                        ui.add_space(6.0);

                        draw_keep_awake_row(app, ui);

                        ui.add_space(6.0);
                        ui.separator();
                        ui.add_space(6.0);

                        if let Some(ref err) = app.right_sidebar.error {
                            egui::Frame::new()
                                .fill(theme::BG_SUBTLE)
                                .stroke(Stroke::new(1.0_f32, theme::BORDER))
                                .corner_radius(CornerRadius::same(theme::RADIUS_BOX))
                                .inner_margin(Margin::symmetric(8, 5))
                                .show(ui, |ui| {
                                    ui.set_width(ui.available_width());
                                    ui.horizontal(|ui| {
                                        ui.spacing_mut().item_spacing.x = 6.0;
                                        theme::status_dot(ui, theme::RED);
                                        ui.label(
                                            RichText::new(err).size(11.0).color(theme::TEXT_BODY),
                                        );
                                    });
                                });
                            ui.add_space(6.0);
                        }

                        if let Some(ref s) = app.system {
                            rate_clicked = draw_system_status_rows(ui, s);
                        } else {
                            ui.label(
                                RichText::new("Reading PC sensors...")
                                    .size(11.0)
                                    .monospace()
                                    .color(theme::TEXT_DIM),
                            );
                        }

                        // Collapsible inline rate & overhead editor (flat, no nested box)
                        if app.right_sidebar.show_tariff {
                            ui.add_space(8.0);
                            ui.separator();
                            ui.add_space(8.0);
                            ui.columns(2, |cols| {
                                cols[0].label(
                                    RichText::new("Rate (€/kWh)")
                                        .size(10.5)
                                        .color(theme::TEXT_MUTED),
                                );
                                let w0 = cols[0].available_width();
                                cols[0].add(theme::Field(
                                    settings_field(TextEdit::singleline(
                                        &mut app.right_sidebar.price_input,
                                    ))
                                    .desired_width(w0),
                                ));

                                cols[1].label(
                                    RichText::new("Overhead (W)")
                                        .size(10.5)
                                        .color(theme::TEXT_MUTED),
                                );
                                let w1 = cols[1].available_width();
                                cols[1].add(theme::Field(
                                    settings_field(TextEdit::singleline(
                                        &mut app.right_sidebar.overhead_input,
                                    ))
                                    .desired_width(w1),
                                ));
                            });
                            ui.add_space(8.0);
                            ui.horizontal_wrapped(|ui| {
                                ui.spacing_mut().item_spacing = vec2(6.0, 6.0);
                                let saving = app.right_sidebar.saving;

                                let reset_today = ui.add_enabled(
                                    !saving,
                                    settings_button(
                                        RichText::new("Reset today")
                                            .size(10.5)
                                            .color(theme::TEXT_BODY),
                                    )
                                    .fill(theme::BG_ELEVATED)
                                    .stroke(Stroke::new(1.0_f32, theme::BORDER_STRONG)),
                                );
                                if reset_today.hovered() && !saving {
                                    ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
                                }
                                if reset_today.clicked() {
                                    energy_update = Some(UpdateEnergySettingsRequest {
                                        reset: Some("today".to_string()),
                                        ..Default::default()
                                    });
                                }

                                let reset_month = ui.add_enabled(
                                    !saving,
                                    settings_button(
                                        RichText::new("Reset month")
                                            .size(10.5)
                                            .color(theme::TEXT_BODY),
                                    )
                                    .fill(theme::BG_ELEVATED)
                                    .stroke(Stroke::new(1.0_f32, theme::BORDER_STRONG)),
                                );
                                if reset_month.hovered() && !saving {
                                    ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
                                }
                                if reset_month.clicked() {
                                    energy_update = Some(UpdateEnergySettingsRequest {
                                        reset: Some("month".to_string()),
                                        ..Default::default()
                                    });
                                }

                                let save_btn = ui.add_enabled(
                                    !saving,
                                    settings_button(
                                        RichText::new(if saving { "Saving..." } else { "Save" })
                                            .size(11.0)
                                            .strong()
                                            .color(theme::BG_BASE),
                                    )
                                    .fill(theme::ACCENT)
                                    .stroke(Stroke::new(1.0_f32, theme::ACCENT)),
                                );
                                if save_btn.hovered() && !saving {
                                    ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
                                }
                                if save_btn.clicked() {
                                    let p = app
                                        .right_sidebar
                                        .price_input
                                        .replace(',', ".")
                                        .trim()
                                        .parse::<f64>();
                                    let o = app
                                        .right_sidebar
                                        .overhead_input
                                        .replace(',', ".")
                                        .trim()
                                        .parse::<f64>();
                                    match (p, o) {
                                        (Ok(pv), Ok(ov)) if pv >= 0.0 && ov >= 0.0 => {
                                            energy_update = Some(UpdateEnergySettingsRequest {
                                                price_per_kwh: Some(pv),
                                                overhead_watts: Some(ov),
                                                reset: None,
                                            });
                                        }
                                        _ => {
                                            app.right_sidebar.error = Some(
                                                "Enter valid numeric values (>= 0).".to_string(),
                                            );
                                        }
                                    }
                                }
                            });
                        }

                        if rate_clicked {
                            app.right_sidebar.show_tariff = !app.right_sidebar.show_tariff;
                            app.right_sidebar.error = None;
                            if app.right_sidebar.show_tariff
                                && let Some(ref s) = app.system
                            {
                                app.right_sidebar.price_input =
                                    format!("{}", s.energy.price_per_kwh);
                                app.right_sidebar.overhead_input =
                                    format!("{}", s.power.overhead_watts);
                            }
                        }
                    });
                    ui.add_space(12.0);
                    ui.separator();
                    ui.add_space(12.0);
                    draw_vim_mode_row(app, ui);
                }
                Some(SettingsSection::RemoteAccess) => {
                    draw_remote_access_card(ui, app);
                    ui.add_space(12.0);
                    egui::Frame::new()
                        .fill(theme::BG_SURFACE)
                        .stroke(Stroke::new(1.0_f32, theme::BORDER))
                        .corner_radius(CornerRadius::same(theme::RADIUS_BOX))
                        .inner_margin(Margin::same(12))
                        .show(ui, |ui| {
                            apply_flat_settings_radii(ui);
                            ui.set_width(ui.available_width());
                            ui.horizontal(|ui| {
                                ui.label(
                                    RichText::new("Daemon Connection")
                                        .size(13.0)
                                        .strong()
                                        .color(theme::TEXT_PRIMARY),
                                );
                                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                                    let (lbl, col) = if app.daemon_online {
                                        ("Online", theme::EMERALD)
                                    } else {
                                        ("Offline", theme::RED)
                                    };
                                    ui.label(
                                        RichText::new(lbl)
                                            .size(11.0)
                                            .monospace()
                                            .strong()
                                            .color(col),
                                    );
                                });
                            });

                            ui.add_space(6.0);
                            crate::connection::draw_controls(ui, app);

                            if let Some((ok, ref msg)) = app.right_sidebar.connection_status {
                                ui.add_space(8.0);
                                let dot = if ok { theme::EMERALD } else { theme::RED };
                                egui::Frame::new()
                                    .fill(theme::BG_SUBTLE)
                                    .stroke(Stroke::new(1.0_f32, theme::BORDER))
                                    .corner_radius(CornerRadius::same(theme::RADIUS_BOX))
                                    .inner_margin(Margin::symmetric(9, 6))
                                    .show(ui, |ui| {
                                        ui.set_width(ui.available_width());
                                        ui.horizontal(|ui| {
                                            theme::status_dot(ui, dot);
                                            ui.label(
                                                RichText::new(msg)
                                                    .size(11.0)
                                                    .color(theme::TEXT_BODY),
                                            );
                                        });
                                    });
                            }

                            if let Some(ref root) = app.projects_root {
                                ui.add_space(8.0);
                                ui.separator();
                                ui.add_space(8.0);
                                ui.label(
                                    RichText::new("Projects Root")
                                        .size(10.5)
                                        .color(theme::TEXT_MUTED),
                                );
                                ui.add_space(2.0);
                                ui.add(
                                    egui::Label::new(
                                        RichText::new(shorten_home(root))
                                            .size(11.0)
                                            .monospace()
                                            .color(theme::TEXT_DIM),
                                    )
                                    .truncate(),
                                );
                            }
                        });
                }
                Some(SettingsSection::Notifications) => {
                    ui.scope(|ui| {
                        apply_flat_settings_radii(ui);
                        ui.set_width(ui.available_width());
                        let unread_count = app.unread_notifications.len();
                        ui.horizontal(|ui| {
                            ui.label(
                                RichText::new("Notifications")
                                    .size(13.0)
                                    .strong()
                                    .color(theme::TEXT_PRIMARY),
                            );
                            ui.label(
                                RichText::new(if unread_count == 0 {
                                    "(0 unread)".to_string()
                                } else {
                                    format!("({unread_count} unread)")
                                })
                                .size(10.5)
                                .monospace()
                                .color(if unread_count > 0 {
                                    theme::TEXT_PRIMARY
                                } else {
                                    theme::TEXT_DIM
                                }),
                            );
                            ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                                ui.spacing_mut().item_spacing.x = 6.0;
                                let test_notif_btn = ui.add(
                                    settings_button(
                                        RichText::new("Test").size(11.0).color(theme::TEXT_BODY),
                                    )
                                    .fill(theme::BG_ELEVATED)
                                    .stroke(Stroke::new(1.0_f32, theme::BORDER_STRONG)),
                                );
                                if test_notif_btn.hovered() {
                                    ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
                                }
                                if test_notif_btn.clicked() {
                                    do_test_notif = true;
                                }

                                if unread_count > 0 {
                                    let mark_btn = ui.add(
                                        settings_button(
                                            RichText::new("Mark read")
                                                .size(10.5)
                                                .color(theme::TEXT_MUTED),
                                        )
                                        .fill(theme::BG_ELEVATED)
                                        .stroke(Stroke::new(1.0_f32, theme::BORDER_STRONG)),
                                    );
                                    if mark_btn.hovered() {
                                        ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
                                    }
                                    if mark_btn.clicked() {
                                        do_mark_all_read = true;
                                    }
                                }
                            });
                        });

                        if let Some((ok, ref msg)) = app.right_sidebar.notif_status {
                            ui.add_space(6.0);
                            ui.label(RichText::new(msg).size(11.0).color(if ok {
                                theme::EMERALD
                            } else {
                                theme::RED
                            }));
                        }

                        ui.add_space(6.0);
                        ui.label(
                            RichText::new("Desktop notifications synced with the tillr APK.")
                                .size(10.5)
                                .color(theme::TEXT_DIM),
                        );
                    });
                }
                Some(SettingsSection::Handoff) => {
                    draw_handoff_settings_card(app, ui);
                }
                Some(SettingsSection::Dictation) => {
                    crate::dictation_ui::draw_settings_card(app, ui);
                }
            }
        });

    if go_back {
        if app.settings_section == Some(SettingsSection::Extensions) && app.ext_settings.browse.open
        {
            app.close_ext_browse();
        } else if app.settings_subscription.is_some() {
            app.close_settings_subscription();
        } else {
            app.close_settings_section();
        }
    } else if let Some(section) = open_section {
        app.open_settings_section(section);
    }
    if do_refresh {
        app.fetch_system();
    }
    if do_refresh_models {
        app.fetch_settings_models(true);
        app.fetch_quota(true);
        app.fetch_provider_keys();
    }
    if let Some(action) = key_action {
        match action {
            ProviderKeyUiAction::StartEdit(agent) => app.start_edit_provider_key(agent),
            ProviderKeyUiAction::CancelEdit => app.cancel_edit_provider_key(),
            ProviderKeyUiAction::Save(agent, key) => app.save_provider_key(agent, key),
        }
    }
    if do_test_notif {
        app.send_test_notification();
    }
    if do_mark_all_read {
        app.mark_notifications_read(MarkNotificationsReadRequest {
            all: Some(true),
            ..Default::default()
        });
    }
    if let Some(req) = energy_update {
        app.update_energy_settings(req);
    }
    if close {
        app.close_right_sidebar();
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn settings_controls_share_one_shape() {
        let ctx = egui::Context::default();
        crate::theme::apply_theme(&ctx);
        let _ = ctx.run(Default::default(), |ctx| {
            egui::CentralPanel::default().show(ctx, |ui| {
                super::apply_flat_settings_radii(ui);
                let pill = egui::CornerRadius::same(crate::theme::RADIUS_PILL);
                let boxed = egui::CornerRadius::same(crate::theme::RADIUS_BOX);
                let w = &ui.visuals().widgets;
                for state in [&w.inactive, &w.hovered, &w.active, &w.open] {
                    assert_eq!(state.corner_radius, pill);
                }
                assert_eq!(w.noninteractive.corner_radius, pill);
                assert_eq!(ui.visuals().menu_corner_radius, boxed);
                // Idle fields and buttons keep a visible outline.
                assert!(w.inactive.bg_stroke.width > 0.0);
                crate::theme::with_area_style(ui, |ui| {
                    let w = &ui.visuals().widgets;
                    for state in [&w.inactive, &w.hovered, &w.active, &w.open] {
                        assert_eq!(state.corner_radius, boxed);
                    }
                });
                assert_eq!(ui.visuals().widgets.inactive.corner_radius, pill);
                let mut text = String::new();
                let field = ui.add(super::settings_field(egui::TextEdit::singleline(&mut text)));
                let button = ui.add(super::settings_button("Save"));
                let small = super::ext_small_button(ui, "Install", true);
                // A TextEdit response reports the area inside its margin.
                let field_height = (field.rect + super::SETTINGS_FIELD_MARGIN).height();
                for height in [field_height, button.rect.height(), small.rect.height()] {
                    assert_eq!(height, super::SETTINGS_CONTROL_HEIGHT);
                }
            });
        });
    }

    #[test]
    fn ext_buttons_are_neutral_and_states_differ() {
        use crate::theme;
        for primary in [false, true] {
            let idle = super::ext_button_colors(primary, false, false);
            let hover = super::ext_button_colors(primary, true, false);
            let focus = super::ext_button_colors(primary, false, true);
            assert_ne!(idle, hover);
            assert_ne!(idle, focus);
            for c in [idle, hover, focus] {
                for color in [c.0, c.1, c.2] {
                    assert_ne!(color, theme::TEXT_ACCENT);
                }
            }
        }
        assert_ne!(
            super::ext_button_colors(true, false, false).0,
            super::ext_button_colors(false, false, false).0
        );
    }

    #[test]
    fn system_rows_fit_narrow_sidebar() {
        let s: crate::protocol::SystemMetricsResponse = serde_json::from_value(serde_json::json!({
            "timestamp": "t", "hostname": "cachyos-Thinkpad", "uptimeSeconds": 21600,
            "cpu": {"usagePercent": 3.0, "cores": 12, "loadAvg": [1.48, 1.0, 1.0]},
            "memory": {"usedBytes": 4187593114u64, "totalBytes": 15461882265u64, "usedPercent": 27.0},
            "temperatures": {"cpuC": 44.0, "gpuC": 42.0, "nvmeC": 29.0},
            "fanRpm": 3571,
            "battery": {"present": true, "acOnline": true, "status": "Full", "capacityPercent": 100.0, "powerWatts": null},
            "power": {"currentWatts": 11.0, "apuWatts": 5.0, "overheadWatts": 6.0, "source": "apu-ppt"},
            "energy": {"pricePerKwh": 0.25, "todayKey": "d", "todayKwh": 0.11, "todayCostEur": 0.03,
                "todaySeconds": 28740, "monthKey": "m", "monthKwh": 1.75, "monthCostEur": 0.44,
                "monthSeconds": 518400, "projectedDayCostEur": 0.07, "projectedMonthCostEur": 1.98}
        }))
        .unwrap();
        let ctx = egui::Context::default();
        let viewport = egui::Rect::from_min_size(egui::pos2(0.0, 0.0), egui::vec2(600.0, 600.0));
        let mut right = 0.0_f32;
        let mut limit = 0.0_f32;
        for _ in 0..3 {
            let input = egui::RawInput {
                screen_rect: Some(viewport),
                ..Default::default()
            };
            let _ = ctx.run(input, |ctx| {
                egui::CentralPanel::default().show(ctx, |ui| {
                    ui.allocate_ui(egui::vec2(258.0, 600.0), |ui| {
                        limit = ui.max_rect().right();
                        super::draw_system_status_rows(ui, &s);
                        right = ui.min_rect().right();
                    });
                });
            });
        }
        assert!(right <= limit + 0.5, "rows overflow: {right} > {limit}");
    }

    #[test]
    fn system_labels_format_as_designed() {
        use super::*;
        assert_eq!(host_uptime_label("box", 6 * 3600), "box · up 6h 0m");
        assert_eq!(watts_label(11.0), "11.0 W");
        assert_eq!(
            power_source_label("apu-ppt", Some(5.0), 6.0),
            "APU 5.0 W + 6 W"
        );
        assert_eq!(
            power_source_label("battery-discharge", None, 6.0),
            "Battery"
        );
        assert_eq!(power_source_label("x", None, 6.0), "Base estimate");
        assert_eq!(projection_label(0.07, 1.98), "€0.07/day · €1.98/month");
        assert_eq!(
            energy_detail_label(0.11, 7 * 3600 + 59 * 60),
            "0.11 kWh · 7h 59m"
        );
        assert_eq!(format_dur(6 * 86400), "6d 0h");
    }

    #[test]
    fn power_supply_label_cases() {
        use super::*;
        let mut b = crate::protocol::BatteryMetrics {
            present: true,
            ac_online: Some(true),
            status: Some("Full".into()),
            capacity_percent: Some(100.0),
            power_watts: None,
        };
        assert_eq!(power_supply_label(&b), "100% Full · AC connected");
        b.ac_online = Some(false);
        b.status = None;
        assert_eq!(power_supply_label(&b), "100% · On battery");
        b.present = false;
        assert_eq!(power_supply_label(&b), "AC direct");
    }

    #[test]
    fn handoff_threshold_parsing() {
        use super::parse_handoff_threshold as p;
        assert_eq!(p(" 75 "), Some(75));
        assert_eq!(p("10"), Some(10));
        assert_eq!(p("95"), Some(95));
        assert_eq!(p("9"), None);
        assert_eq!(p("96"), None);
        assert_eq!(p("7.5"), None);
        assert_eq!(p(""), None);
    }

    #[tokio::test]
    async fn composer_normal_v_is_a_no_op() {
        let mut app = make_alt_test_app();
        app.composer = "hello".into();
        app.composer_vim.enter_normal("hello", 5);
        let cur = super::apply_composer_normal_chars(&mut app, "v", 4);
        assert_eq!((app.composer.as_str(), cur), ("hello", 4));
        assert_eq!(app.focus, super::Focus::Composer);
        assert!(app.composer_vim.is_normal());
    }

    struct Ui2 {
        app: super::TillrApp,
        ctx: egui::Context,
    }

    impl Ui2 {
        /// Real composer and chat, as at startup (the sidebar only when shown).
        fn new(vim_mode: bool) -> Self {
            let mut app = make_alt_test_app();
            app.connection.settings.vim_mode = vim_mode;
            let mut t = Self {
                app,
                ctx: egui::Context::default(),
            };
            t.frame(vec![]);
            t.frame(vec![]);
            assert!(t.composer_focused());
            t
        }

        fn frame(&mut self, events: Vec<egui::Event>) -> egui::FullOutput {
            let raw = egui::RawInput {
                events,
                screen_rect: Some(egui::Rect::from_min_size(
                    egui::Pos2::ZERO,
                    egui::vec2(1000.0, 700.0),
                )),
                ..Default::default()
            };
            let app = &mut self.app;
            self.ctx.run(raw, |ctx| {
                super::handle_keyboard(app, ctx);
                if app.show_sidebar {
                    egui::SidePanel::left("sidebar").show(ctx, |ui| super::draw_sidebar(app, ui));
                }
                egui::CentralPanel::default().show(ctx, |ui| {
                    egui::TopBottomPanel::bottom("composer_panel")
                        .show_inside(ui, |ui| super::draw_composer(app, ui));
                    egui::CentralPanel::default()
                        .show_inside(ui, |ui| super::draw_chat_messages(app, ui));
                });
                super::keep_prompt_focused(app, ctx);
            })
        }

        fn key(&mut self, key: egui::Key, modifiers: egui::Modifiers) {
            self.frame(vec![key_event(key, modifiers)]);
            self.frame(vec![]);
        }

        fn type_text(&mut self, text: &str) {
            self.frame(vec![egui::Event::Text(text.into())]);
            self.frame(vec![]);
        }

        fn click(&mut self, pos: egui::Pos2) {
            let button = |pressed| egui::Event::PointerButton {
                pos,
                button: egui::PointerButton::Primary,
                pressed,
                modifiers: egui::Modifiers::NONE,
            };
            self.frame(vec![egui::Event::PointerMoved(pos)]);
            self.frame(vec![button(true)]);
            self.frame(vec![button(false)]);
            self.frame(vec![]);
        }

        fn with_conversations(&mut self, n: usize) {
            self.app.conversations = (0..n)
                .map(|i| {
                    serde_json::from_value(serde_json::json!({
                        "id": format!("c{i}"), "agent": "claude", "title": "t",
                        "cwd": "/tmp", "updatedAt": ""
                    }))
                    .unwrap()
                })
                .collect();
        }

        fn composer_id(&self) -> egui::Id {
            self.ctx
                .data(|d| d.get_temp(egui::Id::new("tillr_composer_id")))
                .unwrap()
        }

        fn composer_focused(&self) -> bool {
            let id = self.composer_id();
            self.ctx.memory(|m| m.has_focus(id))
        }

        fn esc(&mut self) {
            self.frame(vec![key_event(egui::Key::Escape, egui::Modifiers::NONE)]);
            self.frame(vec![]);
        }

        fn text_rect(&mut self, needle: &str) -> egui::Rect {
            self.frame(vec![])
                .shapes
                .iter()
                .find_map(|s| match &s.shape {
                    egui::Shape::Text(t) if t.galley.text().contains(needle) => {
                        Some(t.galley.rect.translate(t.pos.to_vec2()))
                    }
                    _ => None,
                })
                .unwrap_or_else(|| panic!("{needle} not painted"))
        }

        /// Drags across `needle`, presses Ctrl+C and returns what reached the clipboard.
        fn drag_and_copy(&mut self, needle: &str) -> String {
            let rect = self.text_rect(needle);
            let from = egui::pos2(rect.left() + 0.5, rect.center().y);
            let to = egui::pos2(rect.right() - 0.5, rect.center().y);
            let button = |pos, pressed| egui::Event::PointerButton {
                pos,
                button: egui::PointerButton::Primary,
                pressed,
                modifiers: egui::Modifiers::NONE,
            };
            self.frame(vec![egui::Event::PointerMoved(from)]);
            self.frame(vec![button(from, true)]);
            self.frame(vec![egui::Event::PointerMoved(to)]);
            self.frame(vec![button(to, false)]);
            self.frame(vec![egui::Event::Copy])
                .platform_output
                .commands
                .iter()
                .rev()
                .find_map(|c| match c {
                    egui::OutputCommand::CopyText(t) => Some(t.clone()),
                    _ => None,
                })
                .unwrap_or_default()
        }
    }

    fn key_event(key: egui::Key, modifiers: egui::Modifiers) -> egui::Event {
        egui::Event::Key {
            key,
            physical_key: None,
            pressed: true,
            repeat: false,
            modifiers,
        }
    }

    #[tokio::test]
    async fn startup_focus_is_the_prompt() {
        for vim_mode in [false, true] {
            let mut t = Ui2::new(vim_mode);
            assert_eq!(t.app.focus, super::Focus::Composer);
            assert!(!t.app.composer_vim.is_normal());
            t.type_text("hi");
            assert_eq!(t.app.composer, "hi");
        }
    }

    #[tokio::test]
    async fn esc_keeps_typing_when_vim_is_off() {
        let mut t = Ui2::new(false);
        t.esc();
        t.esc();
        assert!(!t.app.composer_vim.is_normal());
        assert_eq!(t.app.focus, super::Focus::Composer);
        assert!(t.composer_focused());
        t.type_text("dv");
        assert_eq!(t.app.composer, "dv");

        // Tab neither leaves the prompt nor inserts a tab.
        t.key(egui::Key::Tab, egui::Modifiers::NONE);
        assert!(t.composer_focused());
        assert_eq!(t.app.composer, "dv");
    }

    #[tokio::test]
    async fn esc_stays_in_normal_and_i_returns_to_insert() {
        let mut t = Ui2::new(true);
        t.esc();
        assert!(t.app.composer_vim.is_normal() && t.composer_focused());

        // Esc with a pending operator only clears it.
        t.type_text("d");
        assert!(t.app.composer_vim.has_pending());
        t.esc();
        assert!(t.app.composer_vim.is_normal() && !t.app.composer_vim.has_pending());

        t.esc();
        assert!(t.app.composer_vim.is_normal() && t.composer_focused());
        assert_eq!(t.app.focus, super::Focus::Composer);

        t.type_text("i");
        assert!(!t.app.composer_vim.is_normal());
        t.type_text("ok");
        assert_eq!(t.app.composer, "ok");

        // A click in the prompt also returns to insert.
        t.esc();
        let pos = t.text_rect("ok").center();
        t.click(pos);
        assert!(!t.app.composer_vim.is_normal() && t.composer_focused());
    }

    #[tokio::test]
    async fn alt_and_page_keys_scroll_the_chat_in_insert_and_normal() {
        use egui::{Key, Modifiers};
        for (vim_mode, normal) in [(false, false), (true, false), (true, true)] {
            let mut t = Ui2::new(vim_mode);
            if normal {
                t.esc();
            }
            for (key, modifiers, delta) in [
                (Key::J, Modifiers::ALT, 64.0),
                (Key::K, Modifiers::ALT, -64.0),
                (Key::ArrowDown, Modifiers::ALT, 64.0),
                (Key::ArrowUp, Modifiers::ALT, -64.0),
                (Key::PageDown, Modifiers::ALT, 520.0),
                (Key::PageUp, Modifiers::ALT, -520.0),
                (Key::PageDown, Modifiers::NONE, 520.0),
                (Key::PageUp, Modifiers::NONE, -520.0),
            ] {
                t.app.chat_scroll_delta = 0.0;
                // Only the keyboard handler runs, so the delta is not consumed by the chat.
                let raw = egui::RawInput {
                    events: vec![key_event(key, modifiers)],
                    modifiers,
                    ..Default::default()
                };
                let app = &mut t.app;
                let _ = t.ctx.run(raw, |ctx| super::handle_keyboard(app, ctx));
                assert_eq!(
                    t.app.chat_scroll_delta, delta,
                    "vim={vim_mode} normal={normal} {modifiers:?}+{key:?}"
                );
                assert_eq!(t.app.composer_vim.is_normal(), normal);
                t.frame(vec![]);
                t.frame(vec![]);
            }
        }
    }

    #[tokio::test]
    async fn clicking_the_chat_keeps_typing_in_the_prompt() {
        for (vim_mode, normal) in [(false, false), (true, false), (true, true)] {
            let mut t = Ui2::new(vim_mode);
            if normal {
                t.esc();
            }
            t.click(egui::pos2(500.0, 100.0));
            assert!(t.composer_focused());
            assert_eq!(t.app.composer_vim.is_normal(), normal);
            if !normal {
                t.type_text("x");
                assert_eq!(t.app.composer, "x");
            }
        }
    }

    #[tokio::test]
    async fn sidebar_keys_navigate_and_return_to_the_prompt() {
        use egui::{Key, Modifiers};
        let none = Modifiers::NONE;
        for vim_mode in [false, true] {
            let mut t = Ui2::new(vim_mode);
            t.with_conversations(3);
            t.key(Key::E, Modifiers::ALT);
            assert_eq!(t.app.focus, super::Focus::Sidebar);
            assert!(!t.composer_focused());

            t.key(Key::ArrowDown, none);
            t.key(Key::ArrowDown, none);
            t.key(Key::ArrowUp, none);
            assert_eq!(t.app.selected_conv_idx, 1);

            t.key(Key::Escape, none);
            assert_eq!(t.app.focus, super::Focus::Composer);
            assert!(t.composer_focused());
            assert!(!t.app.composer_vim.is_normal());

            // A letter returns to the prompt and is inserted, even from normal mode.
            if vim_mode {
                t.esc();
            }
            t.app.focus = super::Focus::Sidebar;
            t.app.unfocus_composer = true;
            t.frame(vec![]);
            assert!(!t.composer_focused());
            t.type_text("j");
            assert_eq!(t.app.composer, "j");
            assert_eq!(t.app.focus, super::Focus::Composer);

            t.app.focus = super::Focus::Sidebar;
            t.app.unfocus_composer = true;
            t.frame(vec![]);
            t.key(Key::Enter, none);
            assert!(t.app.opening_session);
            assert_eq!(t.app.focus, super::Focus::Composer);
            assert!(t.composer_focused());
            assert_eq!(t.app.composer, "j", "Enter must not send or edit the draft");
        }
    }

    /// Runs only the keyboard handler and returns the events it left for the widgets.
    fn keys_left(t: &mut Ui2, key: egui::Key) -> usize {
        let raw = egui::RawInput {
            events: vec![key_event(key, egui::Modifiers::NONE)],
            ..Default::default()
        };
        let mut left = 0;
        let app = &mut t.app;
        let _ = t.ctx.run(raw, |ctx| {
            super::handle_keyboard(app, ctx);
            left = ctx.input(|i| i.events.len());
        });
        left
    }

    const SCROLL_KEYS: [egui::Key; 4] = [
        egui::Key::PageUp,
        egui::Key::PageDown,
        egui::Key::ArrowUp,
        egui::Key::ArrowDown,
    ];

    #[tokio::test]
    async fn scroll_keys_are_left_to_another_text_field() {
        for key in SCROLL_KEYS {
            let mut t = Ui2::new(false);
            t.app.show_sidebar = true;
            t.app.focus_sidebar_search = true;
            for _ in 0..3 {
                t.frame(vec![]);
            }
            assert_eq!(t.app.focus, super::Focus::Composer);
            assert_eq!(keys_left(&mut t, key), 1, "{key:?}");
            assert_eq!(t.app.chat_scroll_delta, 0.0, "{key:?}");
        }
    }

    #[tokio::test]
    async fn scroll_keys_are_left_to_an_open_popup() {
        for key in SCROLL_KEYS {
            let mut t = Ui2::new(false);
            t.ctx
                .memory_mut(|m| m.open_popup(egui::Id::new("test_popup")));
            assert!(t.composer_focused());
            assert_eq!(keys_left(&mut t, key), 1, "{key:?}");
            assert_eq!(t.app.chat_scroll_delta, 0.0, "{key:?}");
        }
    }

    #[tokio::test]
    async fn paste_from_the_sidebar_returns_to_the_prompt() {
        for vim_mode in [false, true] {
            let mut t = Ui2::new(vim_mode);
            if vim_mode {
                t.esc();
            }
            t.key(egui::Key::E, egui::Modifiers::ALT);
            assert_eq!(t.app.focus, super::Focus::Sidebar);
            assert!(!t.composer_focused());
            t.frame(vec![egui::Event::Paste("pasted".into())]);
            t.frame(vec![]);
            assert_eq!(t.app.composer, "pasted");
            assert_eq!(t.app.focus, super::Focus::Composer);
            assert!(t.composer_focused());
        }
    }

    #[tokio::test]
    async fn sidebar_search_focus_is_not_stolen() {
        let mut t = Ui2::new(false);
        t.app.show_sidebar = true;
        t.app.focus_sidebar_search = true;
        for _ in 0..3 {
            t.frame(vec![]);
        }
        t.type_text("abc");
        assert_eq!(t.app.sidebar_search, "abc");
        assert_eq!(t.app.composer, "");

        t.esc();
        for _ in 0..2 {
            t.frame(vec![]);
        }
        assert_eq!(t.app.sidebar_search, "");
        assert!(t.composer_focused());
    }

    #[tokio::test]
    async fn terminal_focus_is_not_stolen() {
        let mut t = Ui2::new(false);
        let term_id = crate::terminal::surface_id();
        t.app.show_terminal = true;
        let app = &mut t.app;
        for _ in 0..3 {
            let _ = t.ctx.run(egui::RawInput::default(), |ctx| {
                egui::CentralPanel::default().show(ctx, |ui| {
                    let resp = ui.interact(ui.max_rect(), term_id, egui::Sense::click());
                    resp.request_focus();
                    super::draw_composer(app, ui);
                });
                super::keep_prompt_focused(app, ctx);
            });
        }
        assert!(t.ctx.memory(|m| m.has_focus(term_id)));
    }

    #[tokio::test]
    async fn turning_vim_off_leaves_normal_mode() {
        let mut t = Ui2::new(true);
        t.esc();
        assert!(t.app.composer_vim.is_normal());
        t.app.connection.settings.vim_mode = false;
        t.frame(vec![]);
        assert!(!t.app.composer_vim.is_normal());
    }

    #[tokio::test]
    async fn paste_and_cut_work_in_normal_mode() {
        let mut t = Ui2::new(true);
        t.esc();
        t.frame(vec![egui::Event::Paste("hello".into())]);
        assert_eq!(t.app.composer, "hello");
        assert!(t.app.composer_vim.is_normal());

        let id = t.composer_id();
        let mut state = egui::text_edit::TextEditState::load(&t.ctx, id).unwrap();
        state
            .cursor
            .set_char_range(Some(egui::text::CCursorRange::two(
                egui::text::CCursor::new(0),
                egui::text::CCursor::new(3),
            )));
        state.store(&t.ctx, id);
        t.frame(vec![egui::Event::Cut]);
        assert_eq!(t.app.composer, "lo");
    }

    #[tokio::test]
    async fn drag_selection_copies_chat_text_from_every_composer_state() {
        let message = |id: &str, role, text: &str| crate::protocol::ChatMessage {
            id: id.into(),
            role,
            text: text.into(),
            images: None,
            thinking: None,
            tool_calls: None,
            parts: None,
            question_options: None,
            created_at: Default::default(),
            usage: None,
            source: None,
        };
        for (vim_mode, normal) in [(false, false), (true, false), (true, true)] {
            for needle in ["plainquestion", "linked answer"] {
                let mut t = Ui2::new(vim_mode);
                t.app.messages = vec![
                    message("u", crate::protocol::MessageRole::User, "plainquestion"),
                    message(
                        "a",
                        crate::protocol::MessageRole::Assistant,
                        "linked answer [docs](https://example.com)",
                    ),
                ];
                if normal {
                    t.esc();
                }
                t.frame(vec![]);
                let copied = t.drag_and_copy(needle);
                assert!(
                    copied.contains(&needle[..needle.len() - 1]),
                    "vim={vim_mode} normal={normal} {needle}: copied {copied:?}"
                );
            }
        }
    }

    #[tokio::test]
    async fn composer_selection_copies_and_wheel_scrolls_chat_in_every_mode() {
        for (vim_mode, normal) in [(false, false), (true, false), (true, true)] {
            let mut t = Ui2::new(vim_mode);
            t.app.messages = vec![crate::protocol::ChatMessage {
                id: "u".into(),
                role: crate::protocol::MessageRole::User,
                text: "line\n".repeat(200),
                images: None,
                thinking: None,
                tool_calls: None,
                parts: None,
                question_options: None,
                usage: None,
                created_at: Default::default(),
                source: None,
            }];
            t.app.composer = "draftwords".into();
            if normal {
                t.esc();
            }
            for _ in 0..3 {
                t.frame(vec![]);
            }
            let copied = t.drag_and_copy("draftwords");
            assert!(
                copied.contains("draftword"),
                "vim={vim_mode} normal={normal}: copied {copied:?}"
            );
            assert!(t.composer_focused());

            let before = t.app.chat_scroll_offset;
            assert!(before > 0.0);
            t.frame(vec![egui::Event::PointerMoved(egui::pos2(500.0, 200.0))]);
            t.frame(vec![egui::Event::MouseWheel {
                unit: egui::MouseWheelUnit::Point,
                delta: egui::vec2(0.0, 200.0),
                modifiers: egui::Modifiers::NONE,
            }]);
            for _ in 0..10 {
                t.frame(vec![]);
            }
            assert!(
                t.app.chat_scroll_offset < before,
                "vim={vim_mode} normal={normal}: chat did not scroll"
            );
            assert!(t.composer_focused());
        }
    }

    #[tokio::test]
    async fn sidebar_page_and_home_end_keys() {
        use super::handle_sidebar_key;
        use egui::{Key, Modifiers};
        let mut app = make_alt_test_app();
        app.conversations = (0..25)
            .map(|i| {
                serde_json::from_value(serde_json::json!({
                    "id": format!("c{i}"), "agent": "claude", "title": "t", "cwd": "/tmp", "updatedAt": ""
                }))
                .unwrap()
            })
            .collect();
        app.focus = super::Focus::Sidebar;
        let last = app.filtered_conversations().len() - 1;
        let none = Modifiers::NONE;
        handle_sidebar_key(&mut app, Key::PageDown, none);
        assert_eq!(app.selected_conv_idx, 10);
        handle_sidebar_key(&mut app, Key::End, none);
        assert_eq!(app.selected_conv_idx, last);
        handle_sidebar_key(&mut app, Key::PageUp, none);
        assert_eq!(app.selected_conv_idx, last - 10);
        handle_sidebar_key(&mut app, Key::Home, none);
        assert_eq!(app.selected_conv_idx, 0);
        // Letters are left for the prompt.
        assert!(!handle_sidebar_key(&mut app, Key::J, none));
    }

    fn browser_grant(site: Option<&str>) -> crate::protocol::SessionBrowserStatus {
        crate::protocol::SessionBrowserStatus {
            available: true,
            enabled: true,
            connected: true,
            active: Some(crate::protocol::BrowserActivity {
                site: site.map(str::to_string),
            }),
            ..Default::default()
        }
    }

    #[tokio::test]
    async fn browser_bar_shows_the_site_and_stop() {
        let mut t = Ui2::new(false);
        t.app
            .browser
            .apply_event("sess-1", browser_grant(Some("example.com")));
        t.frame(vec![]);
        let label = t.text_rect("Browser: example.com");
        assert!(t.text_rect("Stop").center().y < 700.0);
        assert!(label.bottom() < t.text_rect("Stop").bottom() + 20.0);
        let stop = t.text_rect("Stop").center();
        t.click(stop);
        assert!(t.app.browser.pending());
    }

    #[test]
    fn browser_notes_follow_the_status() {
        let mut status = browser_grant(None);
        assert_eq!(
            super::browser_active_label(status.active.as_ref().unwrap()),
            "\u{25cf} Browser active"
        );
        assert!(super::browser_bar_notes(&status).is_empty());
        status.connected = false;
        status.waiting_for_site = Some("example.com".into());
        assert_eq!(
            super::browser_bar_notes(&status),
            vec![
                "Click Allow in Chrome on the computer to open example.com.".to_string(),
                "Chrome not connected".to_string(),
            ]
        );
        status.available = false;
        status.unavailable_reason = Some("No approvals".into());
        status.approvals_required = true;
        let view = super::BrowserOptionsView {
            status: &status,
            pending: false,
            error: Some("HTTP 500"),
        };
        let notes: Vec<String> = super::browser_option_notes(&view)
            .into_iter()
            .map(|(text, _)| text)
            .collect();
        assert_eq!(
            notes,
            [
                "Chrome not connected",
                "No approvals",
                "This chat runs with approvals.",
                "HTTP 500"
            ]
        );
    }

    #[tokio::test]
    async fn long_approval_details_scroll_and_close_when_answered_elsewhere() {
        let mut t = Ui2::new(false);
        let details = (0..200)
            .map(|i| format!("line {i}"))
            .collect::<Vec<_>>()
            .join("\n");
        t.app.approvals.apply(
            &crate::protocol::StreamEventPayload::ApprovalRequested {
                request_id: "r1".into(),
                action: "Click".into(),
                details: Some(details),
                tool: Some("browser_click".into()),
                session_grantable: None,
                preview: None,
            },
            1,
        );
        t.frame(vec![]);
        t.frame(vec![]);
        let allow = t.text_rect("Allow once");
        assert!(allow.top() > 0.0 && allow.bottom() < 700.0);
        t.app.approvals.apply(
            &crate::protocol::StreamEventPayload::McpRequestResolved {
                request_id: "r1".into(),
                outcome: crate::protocol::McpOutcome::Approved,
                answer: None,
                reason: None,
                scope: None,
            },
            2,
        );
        assert!(t.app.approvals.current().is_none());
    }

    fn make_alt_test_app() -> super::TillrApp {
        let cfg = crate::config::AppConfig {
            base_url: "http://127.0.0.1:7890".into(),
            auth_token: "test".into(),
            projects_root: None,
        };
        let client = crate::client::DaemonClient::new(&cfg).unwrap();
        let mut app = super::TillrApp::new(
            tokio::runtime::Handle::current(),
            client,
            "/tmp".into(),
            None,
            None,
        );
        app.active_session = Some(crate::state::ActiveSession {
            session_id: "sess-1".into(),
            agent: crate::protocol::AgentType::Claude,
            cwd: "/tmp/proj".into(),
            project_cwd: None,
            conversation_id: Some("conv-1".into()),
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

    fn setup_composer_insert_ctx(app: &mut super::TillrApp) -> (egui::Context, egui::Id) {
        let ctx = egui::Context::default();
        let composer_id = egui::Id::new("test_composer_input");
        app.focus = super::Focus::Composer;
        app.composer_vim.enter_insert();
        ctx.data_mut(|d| d.insert_temp(egui::Id::new("tillr_composer_id"), composer_id));
        let _ = ctx.run(egui::RawInput::default(), |ctx| {
            egui::CentralPanel::default().show(ctx, |ui| {
                let resp = ui.add(egui::TextEdit::multiline(&mut app.composer).id(composer_id));
                resp.request_focus();
            });
        });
        (ctx, composer_id)
    }

    fn run_keys(
        app: &mut super::TillrApp,
        ctx: &egui::Context,
        events: Vec<egui::Event>,
    ) -> Vec<egui::Event> {
        run_keys_with_widget(app, ctx, events, None)
    }

    fn run_keys_with_widget(
        app: &mut super::TillrApp,
        ctx: &egui::Context,
        events: Vec<egui::Event>,
        widget_id: Option<egui::Id>,
    ) -> Vec<egui::Event> {
        let mut remaining = Vec::new();
        let raw = egui::RawInput {
            events,
            ..Default::default()
        };
        let _ = ctx.run(raw, |ctx| {
            super::handle_keyboard(app, ctx);
            remaining = ctx.input(|i| i.events.clone());
            if let Some(id) = widget_id {
                egui::CentralPanel::default().show(ctx, |ui| {
                    let mut dummy = String::new();
                    ui.add(egui::TextEdit::singleline(&mut dummy).id(id));
                });
            }
        });
        remaining
    }

    fn run_keys_composer(
        app: &mut super::TillrApp,
        ctx: &egui::Context,
        composer_id: egui::Id,
        events: Vec<egui::Event>,
    ) -> Vec<egui::Event> {
        let mut remaining = Vec::new();
        let raw = egui::RawInput {
            events,
            ..Default::default()
        };
        let _ = ctx.run(raw, |ctx| {
            super::handle_keyboard(app, ctx);
            remaining = ctx.input(|i| i.events.clone());
            egui::CentralPanel::default().show(ctx, |ui| {
                ui.add(egui::TextEdit::multiline(&mut app.composer).id(composer_id));
            });
        });
        remaining
    }

    fn alt_key_events(key: egui::Key, shift: bool, text: Option<&str>) -> Vec<egui::Event> {
        let mut modifiers = egui::Modifiers::ALT;
        if shift {
            modifiers.shift = true;
        }
        let mut evs = vec![egui::Event::Key {
            key,
            physical_key: None,
            pressed: true,
            repeat: false,
            modifiers,
        }];
        if let Some(t) = text {
            evs.push(egui::Event::Text(t.to_string()));
        }
        evs
    }

    #[tokio::test]
    async fn alt_scroll_shortcuts_stay_in_composer_insert_and_strip_events() {
        use egui::{Key, Modifiers};
        let mut app = make_alt_test_app();
        let (ctx, composer_id) = setup_composer_insert_ctx(&mut app);

        let delta_cases = [
            (Key::J, false, Some("j"), 64.0),
            (Key::K, false, Some("k"), 0.0),
            (Key::ArrowDown, false, None, 64.0),
            (Key::ArrowUp, false, None, 0.0),
            (Key::D, false, Some("d"), 280.0),
            (Key::U, false, Some("u"), 0.0),
            (Key::F, false, Some("f"), 520.0),
            (Key::PageDown, false, None, 1040.0),
            (Key::PageUp, false, None, 520.0),
        ];
        for (key, shift, text, expected_delta) in delta_cases {
            let rem = run_keys_composer(
                &mut app,
                &ctx,
                composer_id,
                alt_key_events(key, shift, text),
            );
            assert!(
                rem.is_empty(),
                "expected events stripped for {key:?}, got {rem:?}"
            );
            assert_eq!(app.chat_scroll_delta, expected_delta, "key {key:?}");
            assert!(
                app.composer.is_empty(),
                "stray text leaked for {key:?}: {:?}",
                app.composer
            );
            assert!(ctx.memory(|m| m.has_focus(composer_id)));
            assert_eq!(app.focus, super::Focus::Composer);
            assert!(!app.composer_vim.is_normal());
        }

        // Alt+Home -> top
        let rem = run_keys_composer(
            &mut app,
            &ctx,
            composer_id,
            alt_key_events(Key::Home, false, None),
        );
        assert!(rem.is_empty());
        assert!(app.scroll_to_top);
        app.scroll_to_top = false;

        // Alt+End -> bottom
        let rem = run_keys_composer(
            &mut app,
            &ctx,
            composer_id,
            alt_key_events(Key::End, false, None),
        );
        assert!(rem.is_empty());
        assert!(app.scroll_to_bottom);
        app.scroll_to_bottom = false;

        // Alt+Shift+G -> bottom, no 'G' leaked
        let rem = run_keys_composer(
            &mut app,
            &ctx,
            composer_id,
            alt_key_events(Key::G, true, Some("G")),
        );
        assert!(rem.is_empty());
        assert!(app.composer.is_empty());
        assert!(app.scroll_to_bottom);
        assert!(ctx.memory(|m| m.has_focus(composer_id)));
        assert!(!app.composer_vim.is_normal());

        // Ctrl+Alt+j must NOT trigger scroll
        app.chat_scroll_delta = 0.0;
        let _ = run_keys_composer(
            &mut app,
            &ctx,
            composer_id,
            vec![egui::Event::Key {
                key: Key::J,
                physical_key: None,
                pressed: true,
                repeat: false,
                modifiers: Modifiers::CTRL | Modifiers::ALT,
            }],
        );
        assert_eq!(app.chat_scroll_delta, 0.0);
    }

    #[tokio::test]
    async fn alt_g_chord_and_cancel_in_composer_insert() {
        use egui::{Event, Key, Modifiers};
        let mut app = make_alt_test_app();
        let (ctx, composer_id) = setup_composer_insert_ctx(&mut app);

        // Alt+g then Alt+g -> top
        let rem = run_keys_composer(
            &mut app,
            &ctx,
            composer_id,
            alt_key_events(Key::G, false, Some("g")),
        );
        assert!(rem.is_empty());
        assert!(app.composer.is_empty());
        assert_eq!(app.alt_pending_key, Some('g'));
        assert!(!app.scroll_to_top);

        // Key release must NOT clear pending chord
        let _ = run_keys_composer(
            &mut app,
            &ctx,
            composer_id,
            vec![Event::Key {
                key: Key::G,
                physical_key: None,
                pressed: false,
                repeat: false,
                modifiers: Modifiers::ALT,
            }],
        );
        assert_eq!(app.alt_pending_key, Some('g'));

        let rem = run_keys_composer(
            &mut app,
            &ctx,
            composer_id,
            alt_key_events(Key::G, false, Some("g")),
        );
        assert!(rem.is_empty());
        assert!(app.composer.is_empty());
        assert_eq!(app.alt_pending_key, None);
        assert!(app.scroll_to_top);
        assert!(ctx.memory(|m| m.has_focus(composer_id)));
        assert!(!app.composer_vim.is_normal());

        // Alt+g then plain 'g' -> top without leaking 'g'
        app.scroll_to_top = false;
        let _ = run_keys_composer(
            &mut app,
            &ctx,
            composer_id,
            alt_key_events(Key::G, false, Some("g")),
        );
        assert_eq!(app.alt_pending_key, Some('g'));
        let rem = run_keys_composer(
            &mut app,
            &ctx,
            composer_id,
            vec![
                Event::Key {
                    key: Key::G,
                    physical_key: None,
                    pressed: true,
                    repeat: false,
                    modifiers: Modifiers::NONE,
                },
                Event::Text("g".into()),
            ],
        );
        assert!(rem.is_empty(), "plain g should be stripped, got {rem:?}");
        assert!(
            app.composer.is_empty(),
            "plain g leaked into composer: {:?}",
            app.composer
        );
        assert_eq!(app.alt_pending_key, None);
        assert!(app.scroll_to_top);
        assert!(ctx.memory(|m| m.has_focus(composer_id)));

        // Alt+g then 'a' -> clears pending and leaves 'a' intact
        app.scroll_to_top = false;
        let _ = run_keys_composer(
            &mut app,
            &ctx,
            composer_id,
            alt_key_events(Key::G, false, Some("g")),
        );
        assert_eq!(app.alt_pending_key, Some('g'));
        let rem = run_keys_composer(
            &mut app,
            &ctx,
            composer_id,
            vec![
                Event::Key {
                    key: Key::A,
                    physical_key: None,
                    pressed: true,
                    repeat: false,
                    modifiers: Modifiers::NONE,
                },
                Event::Text("a".into()),
            ],
        );
        assert_eq!(app.alt_pending_key, None);
        assert!(!app.scroll_to_top);
        assert!(
            rem.iter()
                .any(|ev| matches!(ev, Event::Text(t) if t == "a")),
            "expected 'a' to remain intact, got {rem:?}"
        );
        assert_eq!(app.composer, "a");
    }

    #[tokio::test]
    async fn alt_i_cycles_effort_from_composer_without_inserting_text() {
        use egui::Key;
        let mut app = make_alt_test_app();
        let (ctx, composer_id) = setup_composer_insert_ctx(&mut app);

        let rem = run_keys_composer(
            &mut app,
            &ctx,
            composer_id,
            alt_key_events(Key::I, false, Some("i")),
        );
        assert!(rem.is_empty(), "got {rem:?}");
        assert!(app.composer.is_empty());
        let effort = |app: &super::TillrApp| app.active_session.as_ref().unwrap().effort;
        assert_eq!(effort(&app), Some(EffortLevel::Low));

        // Two presses in one frame are two steps.
        let mut twice = alt_key_events(Key::I, false, None);
        twice.extend(alt_key_events(Key::I, false, None));
        run_keys_composer(&mut app, &ctx, composer_id, twice);
        assert_eq!(effort(&app), Some(EffortLevel::High));

        // Alt+Shift+I and Ctrl+Alt+i are not the shortcut.
        run_keys_composer(
            &mut app,
            &ctx,
            composer_id,
            alt_key_events(Key::I, true, Some("I")),
        );
        let mut ctrl_alt = alt_key_events(Key::I, false, None);
        for ev in &mut ctrl_alt {
            if let egui::Event::Key { modifiers, .. } = ev {
                modifiers.ctrl = true;
            }
        }
        run_keys_composer(&mut app, &ctx, composer_id, ctrl_alt);
        assert_eq!(effort(&app), Some(EffortLevel::High));

        // Other `i` presses of the same frame do not add steps.
        let mut mixed = alt_key_events(Key::I, false, None);
        let mut plain = alt_key_events(Key::I, false, None);
        for ev in &mut plain {
            if let egui::Event::Key { modifiers, .. } = ev {
                *modifiers = egui::Modifiers::NONE;
            }
        }
        mixed.extend(plain);
        mixed.extend(alt_key_events(Key::I, true, None));
        app.active_session.as_mut().unwrap().effort = None;
        run_keys_composer(&mut app, &ctx, composer_id, mixed);
        assert_eq!(effort(&app), Some(EffortLevel::Low));

        // Home screen: launch options.
        app.active_session = None;
        app.home_agent = crate::protocol::AgentType::Claude;
        run_keys_composer(
            &mut app,
            &ctx,
            composer_id,
            alt_key_events(Key::I, false, Some("i")),
        );
        assert_eq!(app.launch_opts.effort, Some(EffortLevel::Low));
        assert!(app.composer.is_empty());
    }

    #[tokio::test]
    async fn alt_action_shortcuts_from_composer_insert() {
        use egui::Key;
        let mut app = make_alt_test_app();
        let (ctx, composer_id) = setup_composer_insert_ctx(&mut app);

        // Alt+q must NOT quit and (on non-macOS) must NOT leak 'q' into composer
        let rem = run_keys_composer(
            &mut app,
            &ctx,
            composer_id,
            alt_key_events(Key::Q, false, Some("q")),
        );
        assert!(!app.should_quit);
        #[cfg(not(target_os = "macos"))]
        {
            assert!(
                rem.is_empty(),
                "expected unmapped Alt+q stripped, got {rem:?}"
            );
            assert!(
                app.composer.is_empty(),
                "expected no stray 'q' in composer, got {:?}",
                app.composer
            );
        }
        #[cfg(target_os = "macos")]
        {
            let _ = rem;
            app.composer.clear();
        }

        // Alt+ArrowLeft / Alt+ArrowRight must NOT be stripped when composer is focused
        // (preserves TextEdit word navigation)
        #[cfg(not(target_os = "macos"))]
        {
            let rem = run_keys_composer(
                &mut app,
                &ctx,
                composer_id,
                alt_key_events(Key::ArrowLeft, false, None),
            );
            assert!(
                rem.iter().any(|ev| matches!(
                    ev,
                    egui::Event::Key {
                        key: Key::ArrowLeft,
                        ..
                    }
                )),
                "expected Alt+ArrowLeft preserved in composer, got {rem:?}"
            );
            let rem = run_keys_composer(
                &mut app,
                &ctx,
                composer_id,
                alt_key_events(Key::ArrowRight, false, None),
            );
            assert!(
                rem.iter().any(|ev| matches!(
                    ev,
                    egui::Event::Key {
                        key: Key::ArrowRight,
                        ..
                    }
                )),
                "expected Alt+ArrowRight preserved in composer, got {rem:?}"
            );
        }

        // Alt+Shift+T toggles details (NOT terminal) and stays in INSERT
        let rem = run_keys_composer(
            &mut app,
            &ctx,
            composer_id,
            alt_key_events(Key::T, true, Some("T")),
        );
        assert!(rem.is_empty());
        assert!(app.composer.is_empty());
        assert!(app.show_all_details);
        assert!(app.status_text.contains("Alt+Shift+T"));
        assert!(!app.show_terminal);
        assert!(ctx.memory(|m| m.has_focus(composer_id)));

        // Alt+t toggles terminal (preserved)
        let rem = run_keys_composer(
            &mut app,
            &ctx,
            composer_id,
            alt_key_events(Key::T, false, Some("t")),
        );
        assert!(rem.is_empty());
        assert!(app.show_terminal);
        app.show_terminal = false;

        // Alt+s toggles right sidebar (preserved)
        let rem = run_keys_composer(
            &mut app,
            &ctx,
            composer_id,
            alt_key_events(Key::S, false, Some("s")),
        );
        assert!(rem.is_empty());
        assert!(app.show_right_sidebar);
        app.show_right_sidebar = false;

        // Alt+e toggles left sidebar (preserved)
        let rem = run_keys_composer(
            &mut app,
            &ctx,
            composer_id,
            alt_key_events(Key::E, false, Some("e")),
        );
        assert!(rem.is_empty());
        assert!(app.show_sidebar);

        // Re-focus composer insert with sidebar open to test Alt+h / Alt+l / Alt+b
        let (ctx, composer_id) = setup_composer_insert_ctx(&mut app);
        let rem = run_keys_composer(
            &mut app,
            &ctx,
            composer_id,
            alt_key_events(Key::H, false, Some("h")),
        );
        assert!(rem.is_empty());
        assert_eq!(app.focus, super::Focus::Sidebar);
        assert!(!ctx.memory(|m| m.has_focus(composer_id)));

        let rem = run_keys(&mut app, &ctx, alt_key_events(Key::L, false, Some("l")));
        assert!(rem.is_empty());
        assert_eq!(app.focus, super::Focus::Composer);

        // Re-focus composer and test Alt+b closes sidebar
        let (ctx, composer_id) = setup_composer_insert_ctx(&mut app);
        let rem = run_keys_composer(
            &mut app,
            &ctx,
            composer_id,
            alt_key_events(Key::B, false, Some("b")),
        );
        assert!(rem.is_empty());
        assert!(!app.show_sidebar);

        // Alt+h with sidebar closed does nothing
        let (ctx, composer_id) = setup_composer_insert_ctx(&mut app);
        let _ = run_keys_composer(
            &mut app,
            &ctx,
            composer_id,
            alt_key_events(Key::H, false, Some("h")),
        );
        assert_eq!(app.focus, super::Focus::Composer);
        assert!(ctx.memory(|m| m.has_focus(composer_id)));

        // Alt+y / Alt+Shift+Y / Alt+c / Alt+x / Alt+r / Alt+1 stay in INSERT
        let rem = run_keys_composer(
            &mut app,
            &ctx,
            composer_id,
            alt_key_events(Key::Y, false, Some("y")),
        );
        assert!(rem.is_empty());
        assert_eq!(app.status_text, "No assistant message to copy");
        assert!(ctx.memory(|m| m.has_focus(composer_id)));

        let rem = run_keys_composer(
            &mut app,
            &ctx,
            composer_id,
            alt_key_events(Key::Y, true, Some("Y")),
        );
        assert!(rem.is_empty());
        assert_eq!(app.status_text, "No code block found in assistant replies");
        assert!(ctx.memory(|m| m.has_focus(composer_id)));

        let rem = run_keys_composer(
            &mut app,
            &ctx,
            composer_id,
            alt_key_events(Key::C, false, Some("c")),
        );
        assert!(rem.is_empty());
        assert!(ctx.memory(|m| m.has_focus(composer_id)));

        let rem = run_keys_composer(
            &mut app,
            &ctx,
            composer_id,
            alt_key_events(Key::X, false, Some("x")),
        );
        assert!(rem.is_empty());
        assert_eq!(app.status_text, "Cancelling turn...");
        assert!(ctx.memory(|m| m.has_focus(composer_id)));

        let rem = run_keys_composer(
            &mut app,
            &ctx,
            composer_id,
            alt_key_events(Key::R, false, Some("r")),
        );
        assert!(rem.is_empty());
        assert_eq!(app.status_text, "Refreshing...");
        assert!(ctx.memory(|m| m.has_focus(composer_id)));

        app.messages.push(crate::protocol::ChatMessage {
            id: "m1".into(),
            role: crate::protocol::MessageRole::Assistant,
            text: "Pick one".into(),
            images: None,
            thinking: None,
            tool_calls: None,
            parts: None,
            question_options: Some(vec![crate::protocol::QuestionOption {
                label: "Option 1".into(),
                value: "first choice".into(),
            }]),
            usage: None,
            created_at: String::new(),
            source: None,
        });
        let rem = run_keys_composer(
            &mut app,
            &ctx,
            composer_id,
            alt_key_events(Key::Num1, false, Some("1")),
        );
        assert!(rem.is_empty());
        assert!(app.composer.is_empty());
        assert!(ctx.memory(|m| m.has_focus(composer_id)));

        // Alt+m / Alt+p / Alt+? / Alt+Shift+U / Alt+n / Alt+Shift+N
        let _ = run_keys_composer(
            &mut app,
            &ctx,
            composer_id,
            alt_key_events(Key::M, false, Some("m")),
        );
        assert!(matches!(app.modal, Some(super::Modal::ModelPicker(_))));
        app.modal = None;

        let _ = run_keys_composer(
            &mut app,
            &ctx,
            composer_id,
            alt_key_events(Key::P, false, Some("p")),
        );
        assert!(matches!(app.modal, Some(super::Modal::CommandPalette(_))));
        app.modal = None;

        let _ = run_keys_composer(
            &mut app,
            &ctx,
            composer_id,
            alt_key_events(Key::Slash, true, Some("?")),
        );
        assert!(matches!(app.modal, Some(super::Modal::Help)));
        app.modal = None;

        // US/Italian Alt+? via Key::Questionmark + shift + Text("?") -> Help
        let _ = run_keys_composer(
            &mut app,
            &ctx,
            composer_id,
            alt_key_events(Key::Questionmark, true, Some("?")),
        );
        assert!(matches!(app.modal, Some(super::Modal::Help)));
        app.modal = None;

        // Italian/German/Spanish Alt+/ via Key::Slash + shift + Text("/") -> Search (NOT Help)
        app.show_sidebar = false;
        app.focus_sidebar_search = false;
        let rem = run_keys_composer(
            &mut app,
            &ctx,
            composer_id,
            alt_key_events(Key::Slash, true, Some("/")),
        );
        assert!(rem.is_empty());
        assert!(app.modal.is_none(), "Alt+/ must open search, not Help");
        assert!(app.focus_sidebar_search);
        assert!(app.show_sidebar);
        app.focus_sidebar_search = false;
        app.show_sidebar = false;
        let (ctx, composer_id) = setup_composer_insert_ctx(&mut app);

        let _ = run_keys_composer(
            &mut app,
            &ctx,
            composer_id,
            alt_key_events(Key::U, true, Some("U")),
        );
        assert!(matches!(app.modal, Some(super::Modal::QuotaDetail)));
        app.modal = None;

        let _ = run_keys_composer(
            &mut app,
            &ctx,
            composer_id,
            alt_key_events(Key::N, false, Some("n")),
        );
        assert!(app.active_session.is_none());

        app.active_session = make_alt_test_app().active_session;
        let _ = run_keys_composer(
            &mut app,
            &ctx,
            composer_id,
            alt_key_events(Key::N, true, Some("N")),
        );
        assert!(app.active_session.is_none());
    }

    #[tokio::test]
    async fn alt_shortcuts_respect_terminal_modal_and_sidebar_search_guards() {
        use egui::{Event, Key};
        let mut app = make_alt_test_app();
        let ctx = egui::Context::default();

        // 1. Terminal focused: only Alt+t toggles terminal; Alt+j/g/s/e NOT intercepted
        app.show_terminal = true;
        let term_id = crate::terminal::surface_id();
        let _ = ctx.run(egui::RawInput::default(), |ctx| {
            egui::CentralPanel::default().show(ctx, |ui| {
                let mut text = String::new();
                let resp = ui.add(egui::TextEdit::singleline(&mut text).id(term_id));
                resp.request_focus();
            });
        });
        for (k, t) in [(Key::J, "j"), (Key::G, "g"), (Key::S, "s"), (Key::E, "e")] {
            let rem = run_keys_with_widget(
                &mut app,
                &ctx,
                alt_key_events(k, false, Some(t)),
                Some(term_id),
            );
            assert!(
                rem.iter().any(|ev| matches!(ev, Event::Text(s) if s == t)),
                "expected {t} to pass through to terminal, got {rem:?}"
            );
        }
        assert_eq!(app.chat_scroll_delta, 0.0);
        assert_eq!(app.alt_pending_key, None);
        assert!(!app.show_right_sidebar);
        assert!(!app.show_sidebar);
        let _ = run_keys_with_widget(
            &mut app,
            &ctx,
            alt_key_events(Key::T, false, Some("t")),
            Some(term_id),
        );
        assert!(!app.show_terminal);

        // 2. Modal open: Alt+ chat shortcuts NOT triggered
        app.modal = Some(super::Modal::Help);
        let (ctx, composer_id) = setup_composer_insert_ctx(&mut app);
        let _ = run_keys_composer(
            &mut app,
            &ctx,
            composer_id,
            alt_key_events(Key::J, false, Some("j")),
        );
        let _ = run_keys_composer(
            &mut app,
            &ctx,
            composer_id,
            alt_key_events(Key::G, false, Some("g")),
        );
        let _ = run_keys_composer(
            &mut app,
            &ctx,
            composer_id,
            alt_key_events(Key::T, true, Some("T")),
        );
        assert_eq!(app.chat_scroll_delta, 0.0);
        assert_eq!(app.alt_pending_key, None);
        assert!(!app.show_all_details);
        app.modal = None;

        // 3. Sidebar search focused: Alt+j is NOT intercepted, Alt+s still fires
        let ctx = egui::Context::default();
        let search_id = egui::Id::new("test_sidebar_search");
        ctx.data_mut(|d| d.insert_temp(egui::Id::new("tillr_sidebar_search_id"), search_id));
        let _ = ctx.run(egui::RawInput::default(), |ctx| {
            egui::CentralPanel::default().show(ctx, |ui| {
                let mut text = String::new();
                let resp = ui.add(egui::TextEdit::singleline(&mut text).id(search_id));
                resp.request_focus();
            });
        });
        let rem = run_keys_with_widget(
            &mut app,
            &ctx,
            alt_key_events(Key::J, false, Some("j")),
            Some(search_id),
        );
        assert!(
            rem.iter()
                .any(|ev| matches!(ev, Event::Text(s) if s == "j"))
        );
        assert_eq!(app.chat_scroll_delta, 0.0);
        let rem = run_keys_with_widget(
            &mut app,
            &ctx,
            alt_key_events(Key::S, false, Some("s")),
            Some(search_id),
        );
        assert!(rem.is_empty());
        assert!(app.show_right_sidebar);
    }

    #[test]
    fn composer_card_takes_full_column_width() {
        assert_eq!(super::composer_card_width(700.0), 700.0);
        assert_eq!(super::composer_card_width(100.0), 180.0);
    }

    #[test]
    fn subagents_label_singular_and_plural() {
        assert_eq!(super::subagents_label(1), "1 subagent working");
        assert_eq!(super::subagents_label(2), "2 subagents working");
    }

    #[test]
    fn status_bar_shows_background_tasks_of_an_idle_chat() {
        let task = |name: &str, status: &str, kind: &str| -> super::SubagentInfo {
            serde_json::from_value(serde_json::json!({
                "id": name,
                "name": name,
                "status": status,
                "kind": kind,
                "startedAt": "2026-01-01T00:00:00Z",
            }))
            .unwrap()
        };
        let one = [
            task("npm test", "running", "background"),
            task("old", "error", "background"),
            task("agent", "running", "subagent"),
        ];
        assert_eq!(
            super::status_bar_text("Ready", true, &one),
            "Waiting on background task: npm test"
        );
        assert_eq!(super::status_bar_text("Ready", false, &one), "Ready");
        assert_eq!(
            super::status_bar_text("Copied code", true, &one),
            "Copied code"
        );
        assert_eq!(super::status_bar_text("Ready", true, &one[1..]), "Ready");

        let two = [
            task("a", "running", "background"),
            task("b", "running", "background"),
        ];
        assert_eq!(
            super::status_bar_text("Ready", true, &two),
            "Waiting on 2 background tasks"
        );
        let long = [task(&"x".repeat(80), "running", "background")];
        assert!(super::status_bar_text("Ready", true, &long).ends_with("x…"));
        assert_eq!(
            super::background_tasks_label(1),
            "Waiting on 1 background task"
        );
    }

    #[test]
    fn format_elapsed_values() {
        assert_eq!(super::format_elapsed(-5), "0s");
        assert_eq!(super::format_elapsed(45), "45s");
        assert_eq!(super::format_elapsed(192), "3m 12s");
        assert_eq!(super::format_elapsed(3720), "1h 02m");
    }

    #[test]
    fn subagent_elapsed_uses_end_when_finished() {
        use crate::protocol::{SubagentInfo, SubagentStatus};
        let now = chrono::DateTime::parse_from_rfc3339("2026-01-01T00:10:00Z")
            .unwrap()
            .with_timezone(&chrono::Utc);
        let mut a = SubagentInfo {
            id: "a".into(),
            name: "n".into(),
            status: SubagentStatus::Running,
            kind: None,
            engine: None,
            tool_use_id: None,
            activity: None,
            tool_count: None,
            recent_tools: Vec::new(),
            branch: None,
            changed_files: Vec::new(),
            summary: None,
            error: None,
            started_at: "2026-01-01T00:00:00Z".into(),
            ended_at: None,
        };
        assert_eq!(super::subagent_elapsed_secs(&a, now), Some(600));
        a.status = SubagentStatus::Done;
        a.ended_at = Some("2026-01-01T00:01:05Z".into());
        assert_eq!(super::subagent_elapsed_secs(&a, now), Some(65));
        a.started_at = "garbage".into();
        assert_eq!(super::subagent_elapsed_secs(&a, now), None);
    }

    #[test]
    fn activity_grouped_summary_and_header_match_mobile_copy() {
        use crate::protocol::{ActivityKind, SubagentInfo, SubagentStatus};
        let mk = |id: &str, kind, engine: Option<&str>, status| SubagentInfo {
            id: id.into(),
            name: id.into(),
            status,
            kind: Some(kind),
            engine: engine.map(str::to_string),
            tool_use_id: None,
            activity: None,
            tool_count: None,
            recent_tools: Vec::new(),
            branch: None,
            changed_files: Vec::new(),
            summary: None,
            error: None,
            started_at: "2026-01-01T00:00:00Z".into(),
            ended_at: None,
        };
        let running = vec![
            mk("s1", ActivityKind::Subagent, None, SubagentStatus::Running),
            mk(
                "w1",
                ActivityKind::Delegation,
                Some("claude"),
                SubagentStatus::Running,
            ),
            mk("b1", ActivityKind::Background, None, SubagentStatus::Done),
        ];
        assert_eq!(
            super::activity_grouped_summary(&running),
            "1 subagent · 1 worker (claude)"
        );
        assert_eq!(
            super::activity_expanded_header(&running),
            "Activity · 2 active, 1 done"
        );

        let finished = vec![
            mk("s1", ActivityKind::Subagent, None, SubagentStatus::Done),
            mk("s2", ActivityKind::Subagent, None, SubagentStatus::Done),
            mk(
                "w1",
                ActivityKind::Delegation,
                Some("codex"),
                SubagentStatus::Error,
            ),
        ];
        assert_eq!(super::activity_grouped_summary(&finished), "Activity");
        assert_eq!(
            super::activity_expanded_header(&finished),
            "Activity · 2 done, 1 failed"
        );
    }

    #[test]
    fn expanding_panel_snaps_list_to_bottom_and_consumes_snap_frames() {
        use crate::protocol::{ActivityKind, SubagentInfo, SubagentStatus};
        let agents: Vec<SubagentInfo> = (0..30)
            .map(|i| SubagentInfo {
                id: format!("a{i}"),
                name: format!("agent {i}"),
                status: SubagentStatus::Done,
                kind: Some(ActivityKind::Subagent),
                engine: None,
                tool_use_id: None,
                activity: None,
                tool_count: None,
                recent_tools: Vec::new(),
                branch: None,
                changed_files: Vec::new(),
                summary: None,
                error: None,
                started_at: "2026-01-01T00:00:00Z".into(),
                ended_at: None,
            })
            .collect();
        let ctx = egui::Context::default();
        let viewport = egui::Rect::from_min_size(egui::pos2(0.0, 0.0), egui::vec2(800.0, 600.0));
        let mut expanded = true;
        let mut ids = std::collections::HashSet::new();
        let mut snap_id = None;
        for _ in 0..6 {
            let input = egui::RawInput {
                screen_rect: Some(viewport),
                ..Default::default()
            };
            let _ = ctx.run(input, |ctx| {
                egui::CentralPanel::default().show(ctx, |ui| {
                    let id = ui.make_persistent_id("activity_panel").with("snap");
                    if snap_id.is_none() {
                        // Same state a header click leaves behind when expanding.
                        ui.ctx().data_mut(|d| d.insert_temp(id, 3u8));
                        snap_id = Some(id);
                    }
                    super::draw_subagents_panel(
                        ui,
                        &agents,
                        &mut expanded,
                        &mut ids,
                        None,
                        None,
                        0.0,
                        120.0,
                    );
                });
            });
        }
        let left = ctx.data(|d| d.get_temp::<u8>(snap_id.unwrap()));
        assert_eq!(left, Some(0), "snap frames are consumed after expanding");
    }

    #[test]
    fn activity_panel_max_height_reserves_chat_and_caps_at_160() {
        assert_eq!(super::activity_panel_max_height(0.0), 0.0);
        assert_eq!(super::activity_panel_max_height(-100.0), 0.0);
        assert_eq!(super::activity_panel_max_height(f32::NAN), 0.0);
        // Very tight heights reserve min chat (80) + chrome (46) -> shrink cleanly to 0.
        assert_eq!(super::activity_panel_max_height(100.0), 0.0);
        assert_eq!(super::activity_panel_max_height(126.0), 0.0);
        assert_eq!(super::activity_panel_max_height(160.0), 34.0);
        // Medium height is capped by 30% of remaining space.
        assert!((super::activity_panel_max_height(400.0) - 120.0).abs() < 1e-3);
        // Large heights cap at 160px.
        assert_eq!(super::activity_panel_max_height(600.0), 160.0);
        assert_eq!(super::activity_panel_max_height(800.0), 160.0);
        assert_eq!(super::activity_panel_max_height(1200.0), 160.0);
    }

    #[test]
    fn draw_subagents_panel_bounds_height_and_avoids_text_overlap() {
        use crate::protocol::{ActivityKind, SubagentInfo, SubagentStatus};
        use std::collections::HashSet;

        let make_agents = |kind, engine: Option<&str>| -> Vec<SubagentInfo> {
            (0..35)
                .map(|i| SubagentInfo {
                    id: format!("a{i}"),
                    name: format!(
                        "Very long subagent task name number {i} that should truncate cleanly before hitting metadata"
                    ),
                    status: SubagentStatus::Running,
                    kind: Some(kind),
                    engine: engine.map(str::to_string),
                    tool_use_id: None,
                    activity: Some(format!(
                        "Executing a very long running command step {i} across multiple workspace packages"
                    )),
                    tool_count: Some(12),
                    recent_tools: Vec::new(),
                    branch: None,
                    changed_files: Vec::new(),
                    summary: None,
                    error: None,
                    started_at: chrono::Utc::now().to_rfc3339(),
                    ended_at: None,
                })
                .collect()
        };

        // Case A: normal 640x600 window — first expanded frame reaches bounded height (not stuck at 64px)
        // and no text rects overlap.
        let viewport = egui::Rect::from_min_size(egui::pos2(0.0, 0.0), egui::vec2(640.0, 600.0));
        let agents = make_agents(ActivityKind::Subagent, None);
        let ctx = egui::Context::default();
        let mut expanded = false;
        let mut expanded_ids = HashSet::new();
        let mut panel_rect = egui::Rect::NOTHING;
        let mut max_list_h = 0.0_f32;

        // Warm up collapsed state first, like a real idle panel before user clicks expand.
        let input = egui::RawInput {
            screen_rect: Some(viewport),
            ..Default::default()
        };
        let _ = ctx.run(input, |ctx| {
            egui::CentralPanel::default().show(ctx, |ui| {
                egui::TopBottomPanel::bottom("composer_panel").show_inside(ui, |ui| {
                    ui.set_min_height(70.0);
                    ui.label("composer");
                });
                max_list_h = super::activity_panel_max_height(ui.available_height());
                egui::TopBottomPanel::bottom("activity_panel").show_inside(ui, |ui| {
                    let resp = ui.scope(|ui| {
                        super::draw_subagents_panel(
                            ui,
                            &agents,
                            &mut expanded,
                            &mut expanded_ids,
                            None,
                            None,
                            0.0,
                            max_list_h,
                        );
                    });
                    panel_rect = resp.response.rect;
                });
                egui::CentralPanel::default().show_inside(ui, |ui| {
                    ui.label("chat");
                });
            });
        });

        // Now expand: on the very first expanded frame the ScrollArea layout must already reach
        // full bounded height (not stall at 64px), and on the immediate repaint frame requested on
        // toggle, TopBottomPanel updates its PanelState clip rect so rows render unclipped.
        expanded = true;
        let mut run_normal_frame = || {
            let mut pr = egui::Rect::NOTHING;
            let mut mlh = 0.0_f32;
            let input = egui::RawInput {
                screen_rect: Some(viewport),
                ..Default::default()
            };
            let out = ctx.run(input, |ctx| {
                egui::CentralPanel::default().show(ctx, |ui| {
                    egui::TopBottomPanel::bottom("composer_panel").show_inside(ui, |ui| {
                        ui.set_min_height(70.0);
                        ui.label("composer");
                    });
                    mlh = super::activity_panel_max_height(ui.available_height());
                    egui::TopBottomPanel::bottom("activity_panel").show_inside(ui, |ui| {
                        let resp = ui.scope(|ui| {
                            super::draw_subagents_panel(
                                ui,
                                &agents,
                                &mut expanded,
                                &mut expanded_ids,
                                None,
                                None,
                                0.0,
                                mlh,
                            );
                        });
                        pr = resp.response.rect;
                    });
                    egui::CentralPanel::default().show_inside(ui, |ui| {
                        ui.label("chat");
                    });
                });
            });
            (out, pr, mlh)
        };
        let (_, pr1, mlh1) = run_normal_frame();
        assert!(
            pr1.height() >= mlh1 + 20.0,
            "expanded panel height {} stalled below expected scroll height {}",
            pr1.height(),
            mlh1 + 20.0
        );
        assert!(
            pr1.height() <= mlh1 + 60.0,
            "panel height {} exceeded bounded cap {}",
            pr1.height(),
            mlh1 + 60.0
        );
        let (output, pr2, mlh2) = run_normal_frame();
        assert!(
            pr2.height() >= mlh2 + 20.0 && pr2.height() <= mlh2 + 60.0,
            "repainted panel height {} out of expected bounds",
            pr2.height()
        );

        let mut name_rects = Vec::new();
        let mut right_rects = Vec::new();
        for clipped in &output.shapes {
            if let egui::Shape::Text(text) = &clipped.shape {
                let s = text.galley.job.text.as_str();
                let r = clipped.clip_rect.intersect(text.visual_bounding_rect());
                if r.is_positive() {
                    if s.starts_with("Very long subagent task name") {
                        name_rects.push(r);
                    } else if s.starts_with("Executing a very long") || s == "12 tools" {
                        right_rects.push(r);
                    }
                }
            }
        }
        assert!(!name_rects.is_empty(), "expected rendered agent names");
        assert!(
            !right_rects.is_empty(),
            "expected rendered right-side labels"
        );
        for nr in &name_rects {
            for rr in &right_rects {
                let same_row = (nr.center().y - rr.center().y).abs() < 6.0;
                if same_row {
                    assert!(
                        !nr.intersects(*rr),
                        "name rect {nr:?} overlapped right-side rect {rr:?}"
                    );
                }
            }
        }

        // Case B: short 500px window with 260px terminal drawer keeps composer unclipped inside
        // screen_rect and preserves non-zero CentralPanel chat height.
        let short_vp = egui::Rect::from_min_size(egui::pos2(0.0, 0.0), egui::vec2(640.0, 500.0));
        let short_ctx = egui::Context::default();
        let mut short_expanded = true;
        let mut short_ids = HashSet::new();
        let mut composer_rect = egui::Rect::NOTHING;
        let mut chat_rect = egui::Rect::NOTHING;
        for _ in 0..2 {
            let input = egui::RawInput {
                screen_rect: Some(short_vp),
                ..Default::default()
            };
            let _ = short_ctx.run(input, |ctx| {
                egui::TopBottomPanel::bottom("status_bar")
                    .exact_height(26.0)
                    .show(ctx, |ui| {
                        ui.label("status");
                    });
                egui::CentralPanel::default().show(ctx, |ui| {
                    egui::TopBottomPanel::top("session_header")
                        .exact_height(48.0)
                        .show_inside(ui, |ui| {
                            ui.label("header");
                        });
                    egui::TopBottomPanel::bottom("terminal_drawer")
                        .exact_height(260.0)
                        .show_inside(ui, |ui| {
                            ui.label("terminal");
                        });
                    let comp_resp =
                        egui::TopBottomPanel::bottom("composer_panel").show_inside(ui, |ui| {
                            ui.set_min_height(70.0);
                            ui.label("composer");
                        });
                    composer_rect = comp_resp.response.rect;
                    let avail = ui.available_height();
                    let list_h = super::activity_panel_max_height(avail);
                    egui::TopBottomPanel::bottom("activity_panel").show_inside(ui, |ui| {
                        super::draw_subagents_panel(
                            ui,
                            &agents,
                            &mut short_expanded,
                            &mut short_ids,
                            None,
                            None,
                            0.0,
                            list_h,
                        );
                    });
                    let chat_resp = egui::CentralPanel::default().show_inside(ui, |ui| {
                        ui.label("chat");
                    });
                    chat_rect = chat_resp.response.rect;
                });
            });
        }
        assert!(
            short_vp.contains_rect(composer_rect),
            "composer {composer_rect:?} was clipped/pushed outside {short_vp:?}"
        );
        assert!(
            chat_rect.height() > 0.0,
            "chat area collapsed to height {}",
            chat_rect.height()
        );

        // Case C: narrow 340px width with wide `worker · claude` badge keeps name visible (>20px)
        // and avoids overlap with right-side labels.
        let narrow_vp = egui::Rect::from_min_size(egui::pos2(0.0, 0.0), egui::vec2(340.0, 600.0));
        let narrow_agents = make_agents(ActivityKind::Delegation, Some("claude"));
        let narrow_ctx = egui::Context::default();
        let mut narrow_expanded = true;
        let mut narrow_ids = HashSet::new();
        let mut narrow_output = egui::FullOutput::default();
        for _ in 0..2 {
            let input = egui::RawInput {
                screen_rect: Some(narrow_vp),
                ..Default::default()
            };
            narrow_output = narrow_ctx.run(input, |ctx| {
                egui::TopBottomPanel::bottom("narrow_activity").show(ctx, |ui| {
                    super::draw_subagents_panel(
                        ui,
                        &narrow_agents,
                        &mut narrow_expanded,
                        &mut narrow_ids,
                        None,
                        None,
                        0.0,
                        200.0,
                    );
                });
            });
        }
        let mut narrow_names = Vec::new();
        let mut narrow_rights = Vec::new();
        for clipped in &narrow_output.shapes {
            if let egui::Shape::Text(text) = &clipped.shape {
                let s = text.galley.job.text.as_str();
                let r = clipped.clip_rect.intersect(text.visual_bounding_rect());
                if r.is_positive() {
                    if s.starts_with("Very long subagent task name") {
                        narrow_names.push(r);
                    } else if s.starts_with("Executing a very long") || s == "12 tools" {
                        narrow_rights.push(r);
                    }
                }
            }
        }
        assert!(
            !narrow_names.is_empty(),
            "expected agent names to stay visible at 340px"
        );
        for nr in &narrow_names {
            assert!(
                nr.width() > 20.0,
                "agent name width {} starved at 340px",
                nr.width()
            );
            for rr in &narrow_rights {
                if (nr.center().y - rr.center().y).abs() < 6.0 {
                    assert!(
                        !nr.intersects(*rr),
                        "narrow name rect {nr:?} overlapped right-side rect {rr:?}"
                    );
                }
            }
        }
    }

    #[test]
    fn tool_tracking_and_thinking_pill_follow_single_spinner_rule() {
        use crate::protocol::{
            ActivityKind, ChatMessage, MessageRole, SubagentInfo, SubagentStatus, ToolCallBlock,
            ToolStatus,
        };
        let agent_tool = ToolCallBlock {
            id: "tu-1".into(),
            name: "Agent".into(),
            input: serde_json::json!({ "description": "Explore code" }),
            output: None,
            status: ToolStatus::Running,
            parent_tool_use_id: None,
        };
        let other_tool = ToolCallBlock {
            id: "tu-2".into(),
            name: "Read".into(),
            input: serde_json::json!({ "path": "a.rs" }),
            output: None,
            status: ToolStatus::Running,
            parent_tool_use_id: None,
        };
        let sub = SubagentInfo {
            id: "sa-1".into(),
            name: "Explore".into(),
            status: SubagentStatus::Running,
            kind: Some(ActivityKind::Subagent),
            engine: None,
            tool_use_id: Some("tu-1".into()),
            activity: None,
            tool_count: None,
            recent_tools: Vec::new(),
            branch: None,
            changed_files: Vec::new(),
            summary: None,
            error: None,
            started_at: "2026-01-01T00:00:00Z".into(),
            ended_at: None,
        };
        assert!(super::is_tool_tracked_in_panel(
            &agent_tool,
            std::slice::from_ref(&sub)
        ));
        assert!(!super::is_tool_tracked_in_panel(
            &other_tool,
            std::slice::from_ref(&sub)
        ));
        assert_eq!(
            super::tool_card_preview(&agent_tool).as_deref(),
            Some("Explore code")
        );

        let msgs_idle = vec![ChatMessage {
            id: "m1".into(),
            role: MessageRole::Assistant,
            text: String::new(),
            images: None,
            thinking: None,
            tool_calls: None,
            parts: None,
            question_options: None,
            usage: None,
            created_at: String::new(),
            source: None,
        }];
        assert!(super::should_show_thinking_pill(true, &msgs_idle, &[]));
        assert!(!super::should_show_thinking_pill(false, &msgs_idle, &[]));
        assert!(!super::should_show_thinking_pill(true, &msgs_idle, &[sub]));

        let msgs_running_tool = vec![ChatMessage {
            id: "m2".into(),
            role: MessageRole::Assistant,
            text: String::new(),
            images: None,
            thinking: None,
            tool_calls: Some(vec![other_tool]),
            parts: None,
            question_options: None,
            usage: None,
            created_at: String::new(),
            source: None,
        }];
        assert!(!super::should_show_thinking_pill(
            true,
            &msgs_running_tool,
            &[]
        ));
    }

    #[test]
    fn subagent_tool_name_and_preview_support_task_and_invoke_subagent_fields() {
        use crate::protocol::{ToolCallBlock, ToolStatus};
        assert!(super::is_subagent_tool_name("Task"));
        assert!(super::is_subagent_tool_name("Agent"));
        assert!(super::is_subagent_tool_name("invoke_subagent"));
        assert!(!super::is_subagent_tool_name("Read"));

        let role_tool = ToolCallBlock {
            id: "tu-role".into(),
            name: "invoke_subagent".into(),
            input: serde_json::json!({ "Role": "Codebase Researcher", "TypeName": "research" }),
            output: None,
            status: ToolStatus::Running,
            parent_tool_use_id: None,
        };
        assert_eq!(
            super::tool_card_preview(&role_tool).as_deref(),
            Some("Codebase Researcher")
        );

        let type_tool = ToolCallBlock {
            id: "tu-type".into(),
            name: "invoke_subagent".into(),
            input: serde_json::json!({ "TypeName": "research" }),
            output: None,
            status: ToolStatus::Running,
            parent_tool_use_id: None,
        };
        assert_eq!(
            super::tool_card_preview(&type_tool).as_deref(),
            Some("research")
        );

        let subagent_type_tool = ToolCallBlock {
            id: "tu-stype".into(),
            name: "Task".into(),
            input: serde_json::json!({ "subagent_type": "Explore" }),
            output: None,
            status: ToolStatus::Running,
            parent_tool_use_id: None,
        };
        assert_eq!(
            super::tool_card_preview(&subagent_type_tool).as_deref(),
            Some("Explore")
        );
    }

    use super::*;

    fn sample_session(agent: AgentType) -> ActiveSession {
        ActiveSession {
            session_id: "s1".into(),
            agent,
            cwd: "/tmp".into(),
            project_cwd: None,
            conversation_id: None,
            title: "Test".into(),
            status: SessionStatus::Idle,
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
        }
    }

    #[test]
    fn worktree_toggle_is_new_chat_only_and_flips_launch_option() {
        let mut opts = LaunchOptions::default();
        assert_eq!(
            launch_options_view(&opts, AgentType::Agy).worktree,
            Some(false)
        );
        apply_launch_options_action(
            &mut opts,
            AgentType::Opencode,
            None,
            SessionOptionsAction::ToggleWorktree,
        );
        assert!(opts.worktree);
        assert_eq!(
            launch_options_view(&opts, AgentType::Opencode).worktree,
            Some(true)
        );
    }

    #[test]
    fn active_session_override_count_counts_overrides_and_claude_chrome() {
        let mut s = sample_session(AgentType::Agy);
        assert_eq!(active_session_override_count(&s), 0);

        s.chrome = true;
        assert_eq!(active_session_override_count(&s), 0);

        s.agent = AgentType::Claude;
        assert_eq!(active_session_override_count(&s), 1);

        s.effort = Some(EffortLevel::High);
        s.disable_skills = true;
        s.safe_mode = true;
        s.enabled_mcps = Some(Vec::new());
        assert_eq!(active_session_override_count(&s), 5);
    }

    #[test]
    fn opencode_options_ignore_effort_and_safe_mode() {
        let mut s = sample_session(AgentType::Opencode);
        s.effort = Some(EffortLevel::High);
        s.safe_mode = true;
        s.disable_skills = true;
        s.enabled_mcps = Some(Vec::new());
        assert_eq!(active_session_override_count(&s), 2);
        let opts = LaunchOptions {
            safe_mode: true,
            ..Default::default()
        };
        assert_eq!(launch_opts_override_count(&opts, AgentType::Opencode), 0);
    }

    #[test]
    fn launch_opts_override_count_respects_agent_efforts_and_mcp_mode() {
        let mut opts = LaunchOptions::default();
        assert_eq!(launch_opts_override_count(&opts, AgentType::Agy), 0);

        opts.effort = Some(EffortLevel::Low);
        opts.disable_skills = true;
        opts.safe_mode = true;
        opts.mcp_mode = McpSelectionMode::None;
        assert_eq!(launch_opts_override_count(&opts, AgentType::Agy), 4);

        opts.set_model_for(
            AgentType::Agy,
            Some("model-x".into()),
            None,
            Some(vec![EffortLevel::High]),
        );
        // Low is not accepted by model-x, so effort_for returns None.
        assert_eq!(launch_opts_override_count(&opts, AgentType::Agy), 3);
        assert_eq!(launch_opts_override_count(&opts, AgentType::Claude), 4);
    }

    #[test]
    fn launch_opts_override_count_counts_claude_permission_mode() {
        let mut opts = LaunchOptions::default();
        opts.set_permission_mode(ClaudePermissionMode::Plan);
        assert_eq!(launch_opts_override_count(&opts, AgentType::Agy), 0);
        assert_eq!(launch_opts_override_count(&opts, AgentType::Claude), 1);

        opts.set_permission_mode(ClaudePermissionMode::Auto);
        assert_eq!(launch_opts_override_count(&opts, AgentType::Claude), 0);
    }

    #[test]
    fn launch_opts_override_count_counts_worktree_for_every_agent() {
        let opts = LaunchOptions {
            worktree: true,
            ..Default::default()
        };
        assert_eq!(launch_opts_override_count(&opts, AgentType::Agy), 1);
        assert_eq!(launch_opts_override_count(&opts, AgentType::Opencode), 1);
    }

    #[test]
    fn launch_chrome_is_claude_only_and_counted() {
        let opts = LaunchOptions {
            chrome: true,
            ..Default::default()
        };
        assert_eq!(launch_options_view(&opts, AgentType::Agy).chrome, None);
        assert_eq!(
            launch_options_view(&opts, AgentType::Claude).chrome,
            Some(true)
        );
        assert_eq!(launch_opts_override_count(&opts, AgentType::Agy), 0);
        assert_eq!(launch_opts_override_count(&opts, AgentType::Claude), 1);
    }

    #[test]
    fn active_session_options_view_hides_permission_mode_and_gates_chrome_to_claude() {
        let mut agy = sample_session(AgentType::Agy);
        agy.chrome = true;
        let v_agy = active_session_options_view(&agy);
        assert_eq!(v_agy.chrome, None);
        assert_eq!(v_agy.permission_mode, None);

        let mut claude = sample_session(AgentType::Claude);
        claude.chrome = true;
        let v_claude = active_session_options_view(&claude);
        assert_eq!(v_claude.chrome, Some(true));
        assert_eq!(v_claude.permission_mode, None);
    }

    #[test]
    fn commands_send_will_insert_rules() {
        assert!(commands_send_will_insert(true, false, 0, false));
        assert!(!commands_send_will_insert(false, false, 0, false));
        assert!(commands_send_will_insert(false, true, 0, false));
        assert!(commands_send_will_insert(false, false, 1, false));
        assert!(commands_send_will_insert(false, false, 0, true));
    }

    #[test]
    fn composer_chip_kind_home_is_all_menus() {
        for idx in [CHIP_FOLDER, CHIP_AGENT, CHIP_MODEL] {
            assert_eq!(composer_chip_kind(false, false, idx), ChipKind::Menu);
            assert_eq!(composer_chip_kind(false, true, idx), ChipKind::Menu);
        }
    }

    #[test]
    fn composer_chip_kind_chat_folder_is_info_and_agent_is_menu() {
        for running in [false, true] {
            assert_eq!(
                composer_chip_kind(true, running, CHIP_FOLDER),
                ChipKind::Info
            );
            assert_eq!(
                composer_chip_kind(true, running, CHIP_AGENT),
                ChipKind::Menu
            );
        }
    }

    #[test]
    fn composer_chip_set_is_folder_agent_model_effort_options() {
        assert_eq!(CHIP_COUNT, 5);
        assert_eq!(
            [
                CHIP_FOLDER,
                CHIP_AGENT,
                CHIP_MODEL,
                CHIP_EFFORT,
                CHIP_OPTIONS
            ],
            [0, 1, 2, 3, 4]
        );
    }

    #[test]
    fn options_chip_is_an_action_locked_only_in_a_running_chat() {
        for running in [false, true] {
            assert_eq!(
                composer_chip_kind(false, running, CHIP_OPTIONS),
                ChipKind::Action
            );
        }
        assert_eq!(
            composer_chip_kind(true, false, CHIP_OPTIONS),
            ChipKind::Action
        );
        assert_eq!(
            composer_chip_kind(true, true, CHIP_OPTIONS),
            ChipKind::Locked
        );
        assert!(!ChipKind::LockedAction.is_clickable());
    }

    #[test]
    fn effort_chip_is_clickable_also_while_running() {
        for (chat, running) in [(false, false), (true, false), (true, true)] {
            assert_eq!(
                composer_chip_kind(chat, running, CHIP_EFFORT),
                ChipKind::Action
            );
        }
    }

    #[test]
    fn effort_chip_content_marks_auto_and_pending() {
        let (label, color, _) = effort_chip_content(None, false);
        assert_eq!((label.as_str(), color), ("Auto", theme::TEXT_MUTED));
        let (label, color, tooltip) = effort_chip_content(Some(EffortLevel::High), true);
        assert_eq!((label.as_str(), color), ("High •", theme::TEXT_BODY));
        assert_eq!(tooltip, "Applies from the next turn");
    }

    #[test]
    fn composer_chip_kind_chat_locks_model_while_running() {
        assert_eq!(composer_chip_kind(true, false, CHIP_MODEL), ChipKind::Menu);
        assert_eq!(composer_chip_kind(true, true, CHIP_MODEL), ChipKind::Locked);
    }

    #[test]
    fn folder_display_name_uses_last_component() {
        assert_eq!(folder_display_name("/home/u/proj"), "proj");
        assert_eq!(folder_display_name("/"), "/");
    }

    #[test]
    fn agent_grid_rows_chunks_all_agents_into_pairs() {
        let rows = agent_grid_rows(&AGENT_ORDER);
        assert_eq!(rows.len(), 5);
        assert_eq!(rows[0].len(), 2);
        assert_eq!(rows[1].len(), 2);
        assert_eq!(rows[2], vec![AgentType::Copilot, AgentType::Kimi]);
        assert_eq!(rows[3], vec![AgentType::Grok, AgentType::Mistral]);
        assert_eq!(rows[4], vec![AgentType::Native]);
        let flat: Vec<AgentType> = rows.into_iter().flatten().collect();
        assert_eq!(flat, AGENT_ORDER);

        assert!(agent_grid_rows(&[]).is_empty());
        let odd = agent_grid_rows(&[AgentType::Agy, AgentType::Claude, AgentType::Codex]);
        assert_eq!(odd.len(), 2);
        assert_eq!(odd[0], vec![AgentType::Agy, AgentType::Claude]);
        assert_eq!(odd[1], vec![AgentType::Codex]);
    }

    #[test]
    fn agent_card_style_distinguishes_selected_hovered_and_idle() {
        let sel = agent_card_style(theme::AGY, true, false);
        assert_eq!(sel.fill, theme::ACCENT_SOFT);
        assert_eq!(sel.stroke_width, 1.0);
        assert_eq!(sel.stroke_color, egui::Color32::TRANSPARENT);
        assert_eq!(sel.icon_color, theme::AGY);
        assert_eq!(sel.title_color, theme::TEXT_PRIMARY);
        assert_eq!(sel.subtitle_color, theme::TEXT_BODY);
        assert!(sel.show_selected_badge);

        // Selected takes precedence over hovered.
        let sel_hov = agent_card_style(theme::AGY, true, true);
        assert_eq!(sel_hov, sel);

        let hov = agent_card_style(theme::AGY, false, true);
        assert_eq!(hov.fill, theme::BG_ELEVATED);
        assert_eq!(hov.stroke_width, 1.0);
        assert_eq!(hov.stroke_color, theme::BORDER_STRONG);
        assert_eq!(hov.icon_color, theme::TEXT_BODY);
        assert!(!hov.show_selected_badge);

        let idle = agent_card_style(theme::AGY, false, false);
        assert_eq!(idle.fill, theme::BG_BASE);
        assert_eq!(idle.stroke_width, 1.0);
        assert_eq!(idle.stroke_color, theme::BORDER);
        assert_eq!(idle.icon_color, theme::TEXT_DIM);
        assert_eq!(idle.title_color, theme::TEXT_MUTED);
        assert_eq!(idle.subtitle_color, theme::TEXT_DIM);
        assert!(!idle.show_selected_badge);
    }

    #[test]
    fn agent_meta_covers_all_agents_in_order() {
        for ag in AGENT_ORDER {
            let (name, desc, _, _) = agent_meta(ag);
            assert!(!name.is_empty());
            assert!(!desc.is_empty());
        }
    }

    #[test]
    fn home_agent_short_label_returns_expected_names() {
        assert_eq!(home_agent_short_label(AgentType::Agy), "Antigravity");
        assert_eq!(home_agent_short_label(AgentType::Claude), "Claude");
        assert_eq!(home_agent_short_label(AgentType::Opencode), "OpenCode");
        assert_eq!(home_agent_short_label(AgentType::Codex), "Codex");
        assert_eq!(home_agent_short_label(AgentType::Copilot), "Copilot");
        assert_eq!(home_agent_short_label(AgentType::Grok), "Grok");
        assert_eq!(home_agent_short_label(AgentType::Mistral), "Mistral");
    }

    #[test]
    fn header_session_title_strips_redundant_project_suffix() {
        assert_eq!(header_session_title("general", "New (general)"), "New");
        assert_eq!(header_session_title("general", "New (General)"), "New");
        assert_eq!(header_session_title("General", "New (general)"), "New");
        assert_eq!(
            header_session_title("shellgui", "Fix login (shellgui)"),
            "Fix login"
        );
        assert_eq!(
            header_session_title("general", "New (other)"),
            "New (other)"
        );
        assert_eq!(header_session_title("general", "My chat"), "My chat");
        assert_eq!(
            header_session_title("general", "Fix (general) typo"),
            "Fix (general) typo"
        );
        assert_eq!(header_session_title("", "New (general)"), "New (general)");
        assert_eq!(header_session_title("general", " (general)"), " (general)");
    }

    /// One frame of the right sidebar; returns every painted text with its position.
    fn sidebar_texts(
        ctx: &egui::Context,
        app: &mut super::TillrApp,
        events: Vec<egui::Event>,
    ) -> Vec<(String, egui::Rect)> {
        fn collect(shape: &egui::Shape, out: &mut Vec<(String, egui::Rect)>) {
            match shape {
                egui::Shape::Text(t) => {
                    let rect = t.galley.rect.translate(t.pos.to_vec2());
                    out.push((t.galley.text().to_string(), rect));
                }
                egui::Shape::Vec(shapes) => shapes.iter().for_each(|s| collect(s, out)),
                _ => {}
            }
        }
        let raw = egui::RawInput {
            screen_rect: Some(egui::Rect::from_min_size(
                egui::Pos2::ZERO,
                egui::vec2(420.0, 900.0),
            )),
            events,
            ..Default::default()
        };
        let output = ctx.run(raw, |ctx| {
            egui::CentralPanel::default().show(ctx, |ui| super::draw_right_sidebar(app, ui));
        });
        let mut texts = Vec::new();
        for clipped in &output.shapes {
            collect(&clipped.shape, &mut texts);
        }
        texts
    }

    fn click(
        ctx: &egui::Context,
        app: &mut super::TillrApp,
        texts: &[(String, egui::Rect)],
        label: &str,
    ) {
        let pos = texts
            .iter()
            .find(|(t, _)| t == label)
            .unwrap_or_else(|| panic!("{label:?} is not drawn"))
            .1
            .center();
        let button = |pressed| egui::Event::PointerButton {
            pos,
            button: egui::PointerButton::Primary,
            pressed,
            modifiers: egui::Modifiers::NONE,
        };
        sidebar_texts(ctx, app, vec![egui::Event::PointerMoved(pos)]);
        sidebar_texts(ctx, app, vec![button(true)]);
        sidebar_texts(ctx, app, vec![button(false)]);
    }

    fn extensions_app() -> super::TillrApp {
        let cfg = crate::config::AppConfig {
            base_url: "http://127.0.0.1:1".into(),
            auth_token: "test".into(),
            projects_root: None,
        };
        let mut app = super::TillrApp::new(
            tokio::runtime::Handle::current(),
            crate::client::DaemonClient::new(&cfg).unwrap(),
            "/tmp".into(),
            None,
            None,
        );
        app.show_right_sidebar = true;
        app.settings_section = Some(super::SettingsSection::Extensions);
        app
    }

    #[tokio::test]
    async fn extensions_tabs_have_no_browse_and_keep_the_install_action() {
        let ctx = egui::Context::default();
        let mut app = extensions_app();
        for all in [true, false] {
            app.ext_settings.all = all;
            let texts = sidebar_texts(&ctx, &mut app, vec![]);
            let has = |label: &str| texts.iter().any(|(t, _)| t == label);
            assert!(!has("Browse"));
            for label in [
                "All",
                super::INSTALL_CATALOG_LABEL,
                "+ Custom MCP",
                "+ Custom skill",
            ] {
                assert!(has(label), "{label:?} missing (all: {all})");
            }
        }
    }

    #[tokio::test]
    async fn catalog_back_returns_to_the_view_it_was_opened_from() {
        for all in [true, false] {
            let ctx = egui::Context::default();
            let mut app = extensions_app();
            if !all {
                app.select_ext_agent(super::AgentType::Codex);
            }
            let texts = sidebar_texts(&ctx, &mut app, vec![]);
            click(&ctx, &mut app, &texts, super::INSTALL_CATALOG_LABEL);
            assert!(app.ext_settings.browse.open);

            let texts = sidebar_texts(&ctx, &mut app, vec![]);
            let has = |label: &str| texts.iter().any(|(t, _)| t == label);
            assert!(has(super::INSTALL_CATALOG_LABEL) && has("MCP") && has("Skills"));
            assert!(!has("All") && !has("+ Custom MCP"));

            app.ext_settings.loading = false;
            click(&ctx, &mut app, &texts, "‹ Extensions");
            assert!(!app.ext_settings.browse.open);
            assert_eq!(
                app.settings_section,
                Some(super::SettingsSection::Extensions)
            );
            assert_eq!(app.ext_settings.all, all);
            if !all {
                assert_eq!(app.ext_settings.agent, super::AgentType::Codex);
                assert!(app.ext_settings.loading, "the engine list is fetched again");
            }
        }
    }

    /// One frame of keyboard handling, left sidebar and session header; returns the painted texts.
    fn header_frame(
        ctx: &egui::Context,
        app: &mut super::TillrApp,
        events: Vec<egui::Event>,
    ) -> Vec<(String, egui::Rect)> {
        let raw = egui::RawInput {
            screen_rect: Some(egui::Rect::from_min_size(
                egui::Pos2::ZERO,
                egui::vec2(1000.0, 700.0),
            )),
            events,
            ..Default::default()
        };
        let output = ctx.run(raw, |ctx| {
            super::handle_keyboard(app, ctx);
            egui::SidePanel::left("sidebar")
                .exact_width(210.0)
                .show(ctx, |ui| super::draw_sidebar(app, ui));
            egui::CentralPanel::default().show(ctx, |ui| {
                egui::TopBottomPanel::top("session_header")
                    .exact_height(48.0)
                    .show_inside(ui, |ui| super::draw_session_header(app, ui));
            });
        });
        output
            .shapes
            .iter()
            .filter_map(|s| match &s.shape {
                egui::Shape::Text(t) => Some((
                    t.galley.text().to_string(),
                    t.galley.rect.translate(t.pos.to_vec2()),
                )),
                _ => None,
            })
            .collect()
    }

    fn header_click(ctx: &egui::Context, app: &mut super::TillrApp, pos: egui::Pos2) {
        let button = |pressed| egui::Event::PointerButton {
            pos,
            button: egui::PointerButton::Primary,
            pressed,
            modifiers: egui::Modifiers::NONE,
        };
        header_frame(ctx, app, vec![egui::Event::PointerMoved(pos)]);
        header_frame(ctx, app, vec![button(true)]);
        header_frame(ctx, app, vec![button(false)]);
        header_frame(ctx, app, vec![]);
    }

    /// The `⋮` button is the rightmost 30px of the header.
    const HEADER_MENU_TRIGGER: egui::Pos2 = egui::pos2(977.0, 32.0);

    fn open_header_menu(
        ctx: &egui::Context,
        app: &mut super::TillrApp,
    ) -> Vec<(String, egui::Rect)> {
        header_frame(ctx, app, vec![]);
        header_click(ctx, app, HEADER_MENU_TRIGGER);
        header_frame(ctx, app, vec![])
    }

    fn header_menu_labels(texts: &[(String, egui::Rect)]) -> Vec<&str> {
        [
            "Handoff…",
            "New chat here",
            "Copy chat",
            "Copied",
            "Terminal",
        ]
        .into_iter()
        .filter(|label| texts.iter().any(|(t, _)| t == label))
        .collect()
    }

    fn user_message() -> crate::protocol::ChatMessage {
        serde_json::from_value(serde_json::json!({
            "id": "m1", "role": "user", "text": "fix bug", "createdAt": ""
        }))
        .unwrap()
    }

    #[tokio::test]
    async fn header_menu_lists_the_actions_that_apply() {
        for (session, messages, expected) in [
            (false, false, vec!["Terminal"]),
            (true, false, vec!["Handoff…", "New chat here", "Terminal"]),
            (
                true,
                true,
                vec!["Handoff…", "New chat here", "Copy chat", "Terminal"],
            ),
        ] {
            let ctx = egui::Context::default();
            let mut app = make_alt_test_app();
            if !session {
                app.active_session = None;
            }
            app.messages = messages.then(user_message).into_iter().collect();
            assert!(header_menu_labels(&header_frame(&ctx, &mut app, vec![])).is_empty());
            let texts = open_header_menu(&ctx, &mut app);
            assert_eq!(header_menu_labels(&texts), expected);
            assert!(texts.iter().all(|(_, r)| r.right() <= 1000.0));
        }
    }

    #[tokio::test]
    async fn header_shows_project_and_badge_for_worktree_chats() {
        let ctx = egui::Context::default();
        let mut app = make_alt_test_app();
        let s = app.active_session.as_mut().unwrap();
        s.cwd = "/data/worktrees/3f2a".into();
        s.project_cwd = Some("/home/user/shellgui".into());
        s.title = "A very long chat title that cannot possibly fit ".repeat(6);
        app.rewind.worktree_branch = Some("helm/3f2a".into());
        header_frame(&ctx, &mut app, vec![]);
        let texts = header_frame(&ctx, &mut app, vec![]);
        let find = |label: &str| texts.iter().find(|(t, _)| t == label).map(|(_, r)| *r);
        let project = find("shellgui").expect("project name");
        let badge = find("worktree").expect("worktree badge");
        assert!(find("3f2a").is_none());
        assert!(!texts.iter().any(|(t, _)| t.contains("helm/3f2a")));
        // Left of the menu button and on the same line as the project name.
        assert!(badge.right() < HEADER_MENU_TRIGGER.x - 15.0, "{badge:?}");
        assert!((badge.center().y - project.center().y).abs() < 3.0);
        let menu = open_header_menu(&ctx, &mut app);
        assert!(header_menu_labels(&menu).contains(&"Terminal"));
    }

    #[tokio::test]
    async fn header_menu_orders_rows_top_to_bottom() {
        let ctx = egui::Context::default();
        let mut app = make_alt_test_app();
        app.messages = vec![user_message()];
        let texts = open_header_menu(&ctx, &mut app);
        let tops: Vec<f32> = ["Handoff…", "New chat here", "Copy chat", "Terminal"]
            .iter()
            .map(|l| texts.iter().find(|(t, _)| t == l).unwrap().1.top())
            .collect();
        assert!(tops.windows(2).all(|w| w[0] < w[1]), "{tops:?}");
    }

    #[tokio::test]
    async fn slash_commands_open_handoff_in_the_expected_state() {
        use super::HandoffContextMode as Mode;
        use crate::slash::TillrCommand as C;
        for (cmd, mode, preselected) in [
            (C::Handoff, Mode::Summary, true),
            (C::HandoffNote, Mode::Summary, true),
            (C::Sub, Mode::Quick, false),
        ] {
            let mut app = make_alt_test_app();
            app.messages = vec![user_message()];
            super::run_tillr_command(&mut app, cmd);
            let Some(super::Modal::Handoff(m)) = app.modal else {
                panic!("expected handoff modal");
            };
            assert_eq!(m.mode, mode);
            assert_eq!(m.target.is_some(), preselected);
        }
        let mut app = make_alt_test_app();
        app.active_session = None;
        super::run_tillr_command(&mut app, C::Sub);
        assert!(matches!(app.modal, Some(super::Modal::AgentPicker)));
    }

    /// One modal frame with `events`, returning the painted texts and their rects.
    fn modal_frame_with(
        ctx: &egui::Context,
        app: &mut super::TillrApp,
        events: Vec<egui::Event>,
    ) -> Vec<(String, egui::Rect)> {
        let input = egui::RawInput {
            screen_rect: Some(egui::Rect::from_min_size(
                egui::Pos2::ZERO,
                egui::vec2(1000.0, 800.0),
            )),
            events,
            ..Default::default()
        };
        ctx.run(input, |ctx| super::draw_modals(app, ctx))
            .shapes
            .iter()
            .filter_map(|s| match &s.shape {
                egui::Shape::Text(t) => Some((
                    t.galley.text().to_string(),
                    t.galley.rect.translate(t.pos.to_vec2()),
                )),
                _ => None,
            })
            .collect()
    }

    fn modal_click(ctx: &egui::Context, app: &mut super::TillrApp, label: &str) {
        modal_frame_with(ctx, app, vec![]);
        let pos = modal_frame_with(ctx, app, vec![])
            .iter()
            .find(|(t, _)| t == label)
            .unwrap_or_else(|| panic!("no {label}"))
            .1
            .center();
        let button = |pressed| egui::Event::PointerButton {
            pos,
            button: egui::PointerButton::Primary,
            pressed,
            modifiers: egui::Modifiers::NONE,
        };
        modal_frame_with(ctx, app, vec![egui::Event::PointerMoved(pos)]);
        modal_frame_with(ctx, app, vec![button(true)]);
        modal_frame_with(ctx, app, vec![button(false)]);
    }

    fn handoff_mode(app: &super::TillrApp) -> super::HandoffContextMode {
        match app.modal {
            Some(super::Modal::Handoff(ref m)) => m.mode,
            _ => panic!("expected handoff modal"),
        }
    }

    #[tokio::test]
    async fn summary_note_is_unavailable_while_one_is_in_flight() {
        use super::HandoffContextMode as Mode;
        let mut app = make_alt_test_app();
        app.messages = vec![user_message()];
        app.handoff_busy = Some("other".into());
        app.open_handoff_modal(Mode::Quick);
        modal_click(&egui::Context::default(), &mut app, "Summary note");
        assert_eq!(handoff_mode(&app), Mode::Quick);
        // With nothing to carry over there is still no fallback to the busy option.
        app.modal = None;
        app.messages.clear();
        app.open_handoff_modal(Mode::Quick);
        assert_eq!(handoff_mode(&app), Mode::Quick);
    }

    #[tokio::test]
    async fn handoff_model_label_matches_what_is_sent() {
        use super::HandoffContextMode as Mode;
        let mut app = make_alt_test_app();
        app.messages = vec![user_message()];
        let session = app.active_session.as_mut().unwrap();
        session.model = Some("chat-model".into());
        let agent = session.agent;
        app.open_handoff_modal(Mode::Summary);
        let shows =
            |app: &mut super::TillrApp, label: &str| modal_texts(app).iter().any(|t| t == label);
        assert!(shows(&mut app, "Current chat model (chat-model)"));
        modal_click(&egui::Context::default(), &mut app, "Quick carry-over");
        assert!(shows(&mut app, "Default"));
        assert!(!shows(&mut app, "Current chat model (chat-model)"));
        modal_click(&egui::Context::default(), &mut app, "Summary note");
        assert!(shows(&mut app, "Current chat model (chat-model)"));
        let other = crate::protocol::AGENT_ORDER
            .into_iter()
            .find(|a| *a != agent)
            .unwrap();
        modal_click(
            &egui::Context::default(),
            &mut app,
            super::home_agent_short_label(other),
        );
        assert!(shows(&mut app, "Default"));
        app.active_session.as_mut().unwrap().model = None;
        modal_click(
            &egui::Context::default(),
            &mut app,
            super::home_agent_short_label(agent),
        );
        assert!(shows(&mut app, "Current chat model"));
    }

    #[tokio::test]
    async fn handoff_default_row_describes_what_picking_it_sends() {
        use super::HandoffContextMode as Mode;
        let mut app = make_alt_test_app();
        app.messages = vec![user_message()];
        app.active_session.as_mut().unwrap().model = Some("chat-model".into());
        app.open_handoff_modal(Mode::Summary);
        let Some(super::Modal::Handoff(ref mut m)) = app.modal else {
            panic!("expected handoff modal");
        };
        m.pick_model(Some(super::ModelOption {
            value: "picked".into(),
            label: "Picked model".into(),
            description: None,
            group: Default::default(),
            efforts: None,
        }));
        m.model_open = true;
        let texts = modal_texts(&mut app);
        assert!(texts.iter().any(|t| t == "Picked model"), "{texts:?}");
        assert!(
            texts.iter().any(|t| t == "Current chat model (chat-model)"),
            "{texts:?}"
        );
    }

    #[tokio::test]
    async fn handoff_modal_explains_why_no_context_option_is_available() {
        use super::HandoffContextMode as Mode;
        const HINT: &str = "A handoff note is already being prepared";
        let mut app = make_alt_test_app();
        app.messages = vec![user_message()];
        app.open_handoff_modal(Mode::Quick);
        assert!(!modal_texts(&mut app).iter().any(|t| t == HINT));
        app.modal = None;
        app.handoff_busy = Some("other".into());
        app.open_handoff_modal(Mode::Quick);
        assert!(modal_texts(&mut app).iter().any(|t| t == HINT));
        app.modal = None;
        app.messages.clear();
        app.open_handoff_modal(Mode::Quick);
        assert!(modal_texts(&mut app).iter().any(|t| t == HINT));
    }

    #[tokio::test]
    async fn handoff_lists_the_launch_default_model_while_keeping_the_chat_one() {
        use super::HandoffContextMode as Mode;
        let mut app = make_alt_test_app();
        app.messages = vec![user_message()];
        app.open_handoff_modal(Mode::Summary);
        let launch = super::ModelOption {
            value: "launch".into(),
            label: "Launch model".into(),
            description: None,
            group: Default::default(),
            efforts: None,
        };
        let Some(super::Modal::Handoff(ref mut m)) = app.modal else {
            panic!("expected handoff modal");
        };
        m.default_model = Some(crate::protocol::DefaultModelInfo {
            description: "Currently Opus".into(),
            equivalent_value: Some("launch".into()),
        });
        m.models = vec![launch.clone()];
        m.model_open = true;
        let lists =
            |app: &mut super::TillrApp| modal_texts(app).iter().any(|t| t == "Launch model");
        assert!(lists(&mut app));
        // Quick carry-over: the default row is the launch default, so its twin stays hidden.
        let Some(super::Modal::Handoff(ref mut m)) = app.modal else {
            panic!("expected handoff modal");
        };
        m.mode = Mode::Quick;
        assert!(!lists(&mut app));
        // Once picked, it stays selected and labelled across modes.
        let Some(super::Modal::Handoff(ref mut m)) = app.modal else {
            panic!("expected handoff modal");
        };
        m.pick_model(Some(launch));
        for mode in [Mode::Summary, Mode::Quick] {
            let Some(super::Modal::Handoff(ref mut m)) = app.modal else {
                panic!("expected handoff modal");
            };
            m.mode = mode;
            m.model_open = false;
            assert!(lists(&mut app));
        }
    }

    #[tokio::test]
    async fn help_does_not_list_the_hidden_handoff_alias() {
        let mut app = make_alt_test_app();
        app.modal = Some(super::Modal::Help);
        let texts = modal_texts(&mut app);
        assert!(!texts.is_empty());
        assert!(
            !texts.iter().any(|t| t.contains("handoff-note")),
            "{texts:?}"
        );
    }

    fn modal_texts(app: &mut super::TillrApp) -> Vec<String> {
        let ctx = egui::Context::default();
        let input = || egui::RawInput {
            screen_rect: Some(egui::Rect::from_min_size(
                egui::Pos2::ZERO,
                egui::vec2(1000.0, 800.0),
            )),
            ..Default::default()
        };
        // Windows are sized on their first frame and painted from the second.
        let _ = ctx.run(input(), |ctx| super::draw_modals(app, ctx));
        ctx.run(input(), |ctx| super::draw_modals(app, ctx))
            .shapes
            .iter()
            .filter_map(|s| match &s.shape {
                egui::Shape::Text(t) => Some(t.galley.text().to_string()),
                _ => None,
            })
            .collect()
    }

    #[tokio::test]
    async fn handoff_modal_shows_every_field_in_one_step() {
        let mut app = make_alt_test_app();
        app.messages = vec![user_message()];
        app.open_handoff_modal(super::HandoffContextMode::Quick);
        let texts = modal_texts(&mut app);
        for label in [
            "Handoff",
            "Agent",
            "Model",
            "Context",
            "Summary note",
            "The agent writes a short note",
            "Quick carry-over",
            "Last request and reply, no extra tokens",
            "What to do next (optional)",
            "Cancel",
            "Continue",
        ] {
            assert!(
                texts.iter().any(|t| t == label),
                "missing {label}: {texts:?}"
            );
        }
        for agent in crate::protocol::AGENT_ORDER {
            let label = super::home_agent_short_label(agent);
            assert!(texts.iter().any(|t| t == label), "missing {label}");
        }
    }

    #[tokio::test]
    async fn header_menu_item_runs_its_action_and_closes() {
        let ctx = egui::Context::default();
        let mut app = make_alt_test_app();
        app.messages = vec![user_message()];
        let texts = open_header_menu(&ctx, &mut app);
        let row = texts.iter().find(|(t, _)| t == "Handoff…").unwrap().1;
        header_click(&ctx, &mut app, row.center());
        assert!(matches!(
            app.modal,
            Some(super::Modal::Handoff(ref m))
                if m.mode == super::HandoffContextMode::Summary && m.target.is_some()
        ));
        assert!(!ctx.memory(|m| m.any_popup_open()));
    }

    #[tokio::test]
    async fn header_menu_closes_on_escape_and_outside_click_only() {
        let ctx = egui::Context::default();
        let mut app = make_alt_test_app();
        app.show_right_sidebar = true;
        app.sidebar_search = "abc".into();
        open_header_menu(&ctx, &mut app);
        assert!(ctx.memory(|m| m.any_popup_open()));
        header_frame(
            &ctx,
            &mut app,
            vec![key_event(egui::Key::Escape, egui::Modifiers::NONE)],
        );
        assert!(!ctx.memory(|m| m.any_popup_open()));
        assert!(app.show_right_sidebar);
        assert_eq!(app.sidebar_search, "abc");

        open_header_menu(&ctx, &mut app);
        header_click(&ctx, &mut app, egui::pos2(600.0, 500.0));
        assert!(!ctx.memory(|m| m.any_popup_open()));
    }

    #[tokio::test]
    async fn header_menu_popup_uses_box_corner_radius() {
        let ctx = egui::Context::default();
        let mut app = make_alt_test_app();
        app.messages = vec![user_message()];
        open_header_menu(&ctx, &mut app);
        let raw = egui::RawInput {
            screen_rect: Some(egui::Rect::from_min_size(
                egui::Pos2::ZERO,
                egui::vec2(1000.0, 700.0),
            )),
            ..Default::default()
        };
        let output = ctx.run(raw, |ctx| {
            super::handle_keyboard(&mut app, ctx);
            egui::SidePanel::left("sidebar")
                .exact_width(210.0)
                .show(ctx, |ui| super::draw_sidebar(&mut app, ui));
            egui::CentralPanel::default().show(ctx, |ui| {
                egui::TopBottomPanel::top("session_header")
                    .exact_height(48.0)
                    .show_inside(ui, |ui| super::draw_session_header(&mut app, ui));
            });
        });
        fn collect_popup_radii(shape: &egui::Shape, out: &mut Vec<egui::CornerRadius>) {
            match shape {
                egui::Shape::Rect(r)
                    if r.rect.left() > 700.0 && r.rect.height() > 100.0 && r.stroke.width > 0.0 =>
                {
                    out.push(r.corner_radius);
                }
                egui::Shape::Vec(shapes) => {
                    for s in shapes {
                        collect_popup_radii(s, out);
                    }
                }
                _ => {}
            }
        }
        let mut popup_radii = Vec::new();
        for s in &output.shapes {
            collect_popup_radii(&s.shape, &mut popup_radii);
        }
        assert!(
            !popup_radii.is_empty(),
            "expected open header menu popup frame shapes"
        );
        assert!(
            popup_radii
                .iter()
                .all(|&r| r == egui::CornerRadius::same(crate::theme::RADIUS_BOX)
                    && r.nw < crate::theme::RADIUS_PILL),
            "header menu popup should use RADIUS_BOX instead of pill radius, got {popup_radii:?}"
        );
    }

    #[tokio::test]
    async fn sidebar_settings_button_toggles_the_right_sidebar() {
        let ctx = egui::Context::default();
        let mut app = make_alt_test_app();
        header_frame(&ctx, &mut app, vec![]);
        let show_sidebar = app.show_sidebar;
        // Refresh, Settings, Close: 26px buttons, 6px apart, against the 210px sidebar's edge.
        let pos = egui::pos2(210.0 - 8.0 - 13.0 - 32.0, 21.0);
        header_click(&ctx, &mut app, pos);
        assert!(app.show_right_sidebar);
        header_click(&ctx, &mut app, pos);
        assert!(!app.show_right_sidebar);
        assert_eq!(app.show_sidebar, show_sidebar);
    }

    /// Headless harness for the question card: one frame per call, `width` x 700.
    struct QuestionCardHarness {
        ctx: egui::Context,
        questions: crate::question::QuestionState,
        width: f32,
    }

    impl QuestionCardHarness {
        fn new(options: &[&str], multi_select: bool, width: f32, armed: bool) -> Self {
            let mut questions = crate::question::QuestionState::default();
            questions.apply(
                &crate::protocol::StreamEventPayload::UserQuestion {
                    request_id: "q1".into(),
                    question: "Which one?".into(),
                    options: Some(options.iter().map(|o| o.to_string()).collect()),
                    multi_select,
                    question_index: Some(1),
                    question_total: Some(3),
                },
                1,
            );
            if armed {
                let delay = std::time::Duration::from_millis(crate::question::QUESTION_ARM_MS + 50);
                questions.note_shown(std::time::Instant::now() - delay);
            }
            let ctx = egui::Context::default();
            crate::theme::apply_theme(&ctx);
            let mut harness = Self {
                ctx,
                questions,
                width,
            };
            // Let sizes settle.
            harness.frame(Vec::new());
            harness.frame(Vec::new());
            harness
        }

        fn frame(&mut self, events: Vec<egui::Event>) -> (egui::FullOutput, Option<String>) {
            let input = egui::RawInput {
                screen_rect: Some(egui::Rect::from_min_size(
                    egui::Pos2::ZERO,
                    egui::vec2(self.width, 700.0),
                )),
                events,
                ..Default::default()
            };
            let mut answer = None;
            let questions = &mut self.questions;
            let output = self.ctx.run(input, |ctx| {
                egui::CentralPanel::default().show(ctx, |ui| {
                    answer = super::draw_question_card(ui, questions);
                });
            });
            (output, answer)
        }

        fn click_text(&mut self, text: &str) -> Option<String> {
            let (output, _) = self.frame(Vec::new());
            let pos = output
                .shapes
                .iter()
                .find_map(|s| match &s.shape {
                    egui::Shape::Text(t) if t.galley.text() == text => {
                        Some(t.visual_bounding_rect().center())
                    }
                    _ => None,
                })
                .expect("text not painted");
            self.frame(vec![egui::Event::PointerMoved(pos)]);
            let button = |pressed| egui::Event::PointerButton {
                pos,
                button: egui::PointerButton::Primary,
                pressed,
                modifiers: Default::default(),
            };
            let (_, first) = self.frame(vec![button(true)]);
            let (_, second) = self.frame(vec![button(false)]);
            first.or(second)
        }
    }

    #[test]
    fn question_card_long_options_do_not_overflow_horizontally() {
        let long = "a very long option label that has to wrap ".repeat(6);
        let unbroken = "x".repeat(200);
        for multi in [false, true] {
            let mut card = QuestionCardHarness::new(&[&long, &unbroken], multi, 320.0, true);
            let (output, _) = card.frame(Vec::new());
            for clipped in &output.shapes {
                let rect = clipped.shape.visual_bounding_rect();
                if rect.is_positive() {
                    assert!(rect.right() <= 320.5, "overflow: {rect:?}");
                    assert!(rect.left() >= -0.5, "overflow: {rect:?}");
                }
            }
        }
    }

    #[test]
    fn question_card_field_and_send_have_equal_height() {
        let mut card = QuestionCardHarness::new(&["A"], false, 500.0, true);
        card.questions.input = "typed".into();
        let (output, _) = card.frame(Vec::new());
        let height_of = |fill| {
            output
                .shapes
                .iter()
                .find_map(|s| match &s.shape {
                    egui::Shape::Rect(r) if r.fill == fill && r.rect.height() < 100.0 => {
                        Some(r.rect.height())
                    }
                    _ => None,
                })
                .expect("control not painted")
        };
        let field = height_of(crate::theme::BG_ELEVATED);
        let send = height_of(crate::theme::ACCENT);
        assert!((field - send).abs() < 0.5, "field {field} vs send {send}");
        assert!((send - super::SETTINGS_CONTROL_HEIGHT).abs() < 0.5);
    }

    #[test]
    fn question_card_option_click_answers_only_when_armed() {
        let mut card = QuestionCardHarness::new(&["Alpha", "Beta"], false, 500.0, false);
        assert_eq!(card.click_text("Beta"), None);

        let mut card = QuestionCardHarness::new(&["Alpha", "Beta"], false, 500.0, true);
        assert_eq!(card.click_text("Beta").as_deref(), Some("Beta"));
    }

    #[test]
    fn question_card_multi_select_click_toggles() {
        let mut card = QuestionCardHarness::new(&["Alpha", "Beta"], true, 500.0, true);
        assert_eq!(card.click_text("Alpha"), None);
        assert_eq!(card.click_text("Beta"), None);
        assert!(card.questions.is_selected("Alpha") && card.questions.is_selected("Beta"));
        assert_eq!(card.click_text("Alpha"), None);
        assert!(!card.questions.is_selected("Alpha"));
        assert_eq!(card.click_text("Send").as_deref(), Some("Beta"));
    }

    /// Height of the card frame, the tallest surface-filled rect.
    fn question_card_height(card: &mut QuestionCardHarness) -> f32 {
        let (output, _) = card.frame(Vec::new());
        output
            .shapes
            .iter()
            .filter_map(|s| match &s.shape {
                egui::Shape::Rect(r) if r.fill == crate::theme::BG_SURFACE => Some(r.rect.height()),
                _ => None,
            })
            .fold(0.0, f32::max)
    }

    #[test]
    fn question_card_is_compact_for_few_options_and_capped_for_many() {
        let one = question_card_height(&mut QuestionCardHarness::new(&["A"], false, 500.0, true));
        let two = question_card_height(&mut QuestionCardHarness::new(
            &["A", "B"],
            false,
            500.0,
            true,
        ));
        assert!(one > 0.0);
        assert!((two - one - 36.0).abs() < 1.0, "one {one}, two {two}");

        let many = ["A"; 40];
        let capped = question_card_height(&mut QuestionCardHarness::new(&many, true, 500.0, true));
        assert!(capped > two && capped < one + 220.0, "capped {capped}");
    }

    #[test]
    fn question_card_ignores_input_while_submitting() {
        let mut card = QuestionCardHarness::new(&["Alpha", "Beta"], true, 500.0, true);
        card.questions.toggle_option("Alpha");
        card.questions.submitting = Some("q1".into());
        assert_eq!(card.click_text("Beta"), None);
        assert!(!card.questions.is_selected("Beta"));
        assert_eq!(card.click_text("Send"), None);
    }
}

#[cfg(test)]
mod options_panel_tests {
    use super::{
        SessionOptionsAction, apply_launch_options_action, launch_options_view,
        launch_opts_override_count, toggle_skill_request,
    };
    use crate::protocol::{AgentType, ExtensionsResponse, SkillSelection};
    use crate::state::{ActiveSession, LaunchOptions, toggle_skill_id};

    fn catalog(selection: Option<&str>, skills: usize) -> ExtensionsResponse {
        let mut list: Vec<serde_json::Value> = (0..skills)
            .map(
                |i| serde_json::json!({"id": format!("s{i}"), "name": format!("skill-{i}"), "enabled": true}),
            )
            .collect();
        list.push(serde_json::json!({"id": "g", "name": "globally-off", "enabled": false}));
        list.push(
            serde_json::json!({"id": "i", "name": "inactive-one", "enabled": true, "inactive": true}),
        );
        let mut value = serde_json::json!({
            "agent": "claude",
            "skills": list,
            "mcps": [{"id": "context7", "name": "context7", "enabled": true}],
            "plugins": [{"id": "p", "name": "my-plugin", "enabled": true}],
        });
        if let Some(selection) = selection {
            value["skillSelection"] = selection.into();
        }
        serde_json::from_value(value).unwrap()
    }

    fn session() -> ActiveSession {
        ActiveSession {
            session_id: "s1".into(),
            agent: AgentType::Claude,
            cwd: "/tmp".into(),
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
        }
    }

    #[test]
    fn skill_in_use_follows_what_the_agent_supports() {
        use SkillSelection::{All, Each, None};
        for (all_off, disabled) in [(false, false), (false, true), (true, false), (true, true)] {
            assert!(super::skill_in_use(None, all_off, disabled));
            assert_eq!(super::skill_in_use(All, all_off, disabled), !all_off);
            assert_eq!(
                super::skill_in_use(Each, all_off, disabled),
                !all_off && !disabled
            );
        }
    }

    #[test]
    fn skill_selection_defaults_to_all_for_older_daemons_and_unknown_values() {
        assert_eq!(catalog(None, 1).skill_selection(), SkillSelection::All);
        assert_eq!(catalog(Some("x"), 1).skill_selection(), SkillSelection::All);
        assert_eq!(
            catalog(Some("each"), 1).skill_selection(),
            SkillSelection::Each
        );
        assert_eq!(
            catalog(Some("none"), 1).skill_selection(),
            SkillSelection::None
        );
    }

    #[test]
    fn toggling_a_skill_flips_it_and_from_off_leaves_only_it_on() {
        let data = catalog(Some("each"), 3);
        let one = toggle_skill_id(false, &[], &data.skills, "s1");
        assert_eq!(one, ["s1"]);
        assert!(toggle_skill_id(false, &one, &data.skills, "s1").is_empty());
        // Globally disabled and inactive skills are not part of the list.
        assert_eq!(
            toggle_skill_id(true, &one, &data.skills, "s1"),
            ["s0", "s2"]
        );
    }

    #[test]
    fn active_chat_toggle_requests_clear_with_null() {
        let data = catalog(Some("each"), 2);
        let mut s = session();
        s.disabled_skill_ids = Some(vec!["s0".into()]);
        let req = toggle_skill_request(&s, Some(&data), "s0");
        assert_eq!(
            serde_json::to_value(&req).unwrap(),
            serde_json::json!({"disabledSkillIds": null})
        );

        s.disable_skills = true;
        let req = toggle_skill_request(&s, Some(&data), "s0");
        assert_eq!(
            serde_json::to_value(&req).unwrap(),
            serde_json::json!({"disableSkills": false, "disabledSkillIds": ["s1"]})
        );
        assert_eq!(
            serde_json::to_value(crate::protocol::UpdateSessionRequest::default()).unwrap(),
            serde_json::json!({})
        );
    }

    #[test]
    fn launch_selection_is_per_agent_counted_and_cleared_by_all() {
        let data = catalog(Some("each"), 2);
        let mut opts = LaunchOptions::default();
        let apply = |opts: &mut LaunchOptions, action| {
            apply_launch_options_action(opts, AgentType::Claude, Some(&data), action);
        };
        apply(&mut opts, SessionOptionsAction::ToggleSkill("s0".into()));
        assert_eq!(opts.disabled_skills_for(AgentType::Claude), ["s0"]);
        assert!(opts.disabled_skills_for(AgentType::Agy).is_empty());
        assert!(
            launch_options_view(&opts, AgentType::Agy)
                .disabled_skills
                .is_empty()
        );
        assert_eq!(launch_opts_override_count(&opts, AgentType::Claude), 1);
        assert_eq!(launch_opts_override_count(&opts, AgentType::Agy), 0);

        apply(&mut opts, SessionOptionsAction::SetSkillsOff);
        assert!(opts.disable_skills);
        assert_eq!(launch_opts_override_count(&opts, AgentType::Claude), 1);
        apply(&mut opts, SessionOptionsAction::ToggleSkill("s0".into()));
        assert!(!opts.disable_skills);
        assert_eq!(opts.disabled_skills_for(AgentType::Claude), ["s1"]);

        apply(&mut opts, SessionOptionsAction::SetSkillsAll);
        assert!(opts.disabled_skills_for(AgentType::Claude).is_empty());
        assert_eq!(launch_opts_override_count(&opts, AgentType::Claude), 0);
    }

    struct Panel {
        ctx: egui::Context,
        data: ExtensionsResponse,
        opts: LaunchOptions,
        enabled: bool,
        /// Switch tracks painted in the last frame.
        switches: Vec<egui::Rect>,
    }

    impl Panel {
        fn new(selection: Option<&str>, skills: usize) -> Self {
            Self {
                ctx: egui::Context::default(),
                data: catalog(selection, skills),
                opts: LaunchOptions::default(),
                enabled: true,
                switches: Vec::new(),
            }
        }

        fn frame(
            &mut self,
            events: Vec<egui::Event>,
        ) -> (Vec<(String, egui::Rect)>, super::UnifiedOptionsCardOutput) {
            fn collect(shape: &egui::Shape, out: &mut Vec<(String, egui::Rect)>) {
                match shape {
                    egui::Shape::Text(t) => out.push((
                        t.galley.text().to_string(),
                        t.galley.rect.translate(t.pos.to_vec2()),
                    )),
                    egui::Shape::Vec(shapes) => shapes.iter().for_each(|s| collect(s, out)),
                    _ => {}
                }
            }
            let raw = egui::RawInput {
                screen_rect: Some(egui::Rect::from_min_size(
                    egui::Pos2::ZERO,
                    egui::vec2(520.0, 900.0),
                )),
                events,
                ..Default::default()
            };
            let mut out = Default::default();
            let full = self.ctx.run(raw, |ctx| {
                egui::CentralPanel::default().show(ctx, |ui| {
                    let view = launch_options_view(&self.opts, AgentType::Claude);
                    out = super::draw_unified_options_body(
                        ui,
                        egui::Id::new("panel"),
                        AgentType::Claude,
                        &view,
                        self.enabled,
                        Some(&self.data),
                        None,
                    );
                });
            });
            let mut texts = Vec::new();
            self.switches.clear();
            for clipped in &full.shapes {
                collect(&clipped.shape, &mut texts);
                if let egui::Shape::Rect(r) = &clipped.shape
                    && r.rect.size() == egui::vec2(32.0, 18.0)
                {
                    self.switches.push(r.rect);
                }
            }
            (texts, out)
        }

        fn texts(&mut self) -> Vec<String> {
            self.frame(vec![]);
            self.frame(vec![]).0.into_iter().map(|(t, _)| t).collect()
        }

        /// The switch on the same row as `label`, if any.
        fn switch_of(&mut self, label: &str) -> Option<egui::Rect> {
            self.frame(vec![]);
            let (texts, _) = self.frame(vec![]);
            let y = texts.iter().find(|(t, _)| t == label)?.1.center().y;
            self.switches
                .iter()
                .copied()
                .find(|r| (r.center().y - y).abs() <= 1.5)
        }

        /// Clicks the switch on the row of `label`.
        fn click_switch(&mut self, label: &str) -> super::UnifiedOptionsCardOutput {
            let pos = self
                .switch_of(label)
                .unwrap_or_else(|| panic!("no switch on {label:?}"))
                .center();
            self.click_at(pos)
        }

        /// Clicks the first text equal to `label`; returns what the panel reported.
        fn click(&mut self, label: &str) -> super::UnifiedOptionsCardOutput {
            self.frame(vec![]);
            let (texts, _) = self.frame(vec![]);
            let pos = texts
                .iter()
                .find(|(t, _)| t == label)
                .unwrap_or_else(|| panic!("no {label:?} in {texts:?}"))
                .1
                .center();
            self.click_at(pos)
        }

        fn click_at(&mut self, pos: egui::Pos2) -> super::UnifiedOptionsCardOutput {
            let button = |pressed| egui::Event::PointerButton {
                pos,
                button: egui::PointerButton::Primary,
                pressed,
                modifiers: egui::Modifiers::NONE,
            };
            self.frame(vec![egui::Event::PointerMoved(pos)]);
            self.frame(vec![button(true)]);
            self.frame(vec![button(false)]).1
        }
    }

    fn has(texts: &[String], label: &str) -> bool {
        texts.iter().any(|t| t == label)
    }

    #[test]
    fn panel_lists_chat_extensions_and_no_global_defaults() {
        let mut panel = Panel::new(Some("each"), 3);
        panel
            .opts
            .disabled_skills
            .insert(AgentType::Claude, vec!["s0".into()]);
        let texts = panel.texts();
        for label in [
            "Effort",
            "Safe mode",
            "Chrome",
            "Worktree",
            "2 of 3",
            "skill-0",
            "MCP servers",
            "1 of 1",
            "Plugins",
            "1 active",
            "Manage in Extensions →",
        ] {
            assert!(has(&texts, label), "missing {label}: {texts:?}");
        }
        for label in [
            "globally-off",
            "inactive-one",
            "my-plugin",
            "Global defaults",
        ] {
            assert!(!has(&texts, label), "unexpected {label}");
        }
        assert!(!has(&texts, "Search skills..."));

        // One column: every core option sits on its own row, control on the right.
        let (rects, _) = panel.frame(vec![]);
        let at = |label: &str| rects.iter().find(|(t, _)| t == label).unwrap().1;
        let core = ["Effort", "Safe mode", "Chrome", "Worktree"];
        for pair in core.windows(2) {
            assert!(at(pair[0]).bottom() < at(pair[1]).top(), "{pair:?}");
            assert_eq!(at(pair[0]).left(), at(pair[1]).left(), "{pair:?}");
        }
        for label in ["All", "Off", "Default", "On"] {
            assert!(!has(&texts, label), "segment or On/Off label {label}");
        }

        panel.click("Plugins");
        assert!(has(&panel.texts(), "my-plugin"));
        assert!(panel.click("Manage in Extensions →").open_extensions);
    }

    #[test]
    fn section_switches_report_actions_and_lock_with_a_running_turn() {
        let mut panel = Panel::new(Some("each"), 9);
        assert!(has(&panel.texts(), "Show all 9"));
        assert!(has(&panel.texts(), "Search skills..."));
        assert!(matches!(
            panel.click_switch("Skills").action,
            Some(SessionOptionsAction::SetSkillsOff)
        ));
        assert!(matches!(
            panel.click_switch("MCP servers").action,
            Some(SessionOptionsAction::SetMcpNone)
        ));
        panel.enabled = false;
        assert!(panel.click_switch("Skills").action.is_none());
        assert!(panel.click_switch("MCP servers").action.is_none());
    }

    #[test]
    fn skills_switch_keeps_partial_selections_and_clears_them_when_turned_on() {
        let data = catalog(Some("each"), 3);
        let apply = |opts: &mut LaunchOptions, action| {
            apply_launch_options_action(opts, AgentType::Claude, Some(&data), action);
        };
        let mut panel = Panel::new(Some("each"), 3);
        apply(
            &mut panel.opts,
            SessionOptionsAction::ToggleSkill("s0".into()),
        );

        // A partial selection is on; the count tells it from "all".
        assert!(has(&panel.texts(), "2 of 3"));
        let off = panel.click_switch("Skills").action.unwrap();
        assert!(matches!(off, SessionOptionsAction::SetSkillsOff));
        apply(&mut panel.opts, off);
        assert!(has(&panel.texts(), "0 of 3"));
        assert_eq!(panel.opts.disabled_skills_for(AgentType::Claude), ["s0"]);

        let on = panel.click_switch("Skills").action.unwrap();
        assert!(matches!(on, SessionOptionsAction::SetSkillsAll));
        apply(&mut panel.opts, on);
        assert!(has(&panel.texts(), "3 of 3"));
    }

    #[test]
    fn reset_restores_all_or_default_in_one_click_without_an_off_step() {
        let data = catalog(Some("each"), 3);
        let apply = |opts: &mut LaunchOptions, action| {
            apply_launch_options_action(opts, AgentType::Claude, Some(&data), action);
        };
        let mut panel = Panel::new(Some("each"), 3);
        assert!(!has(&panel.texts(), "Reset"), "nothing to reset");

        apply(
            &mut panel.opts,
            SessionOptionsAction::ToggleSkill("s0".into()),
        );
        let action = panel.click("Reset").action.unwrap();
        assert!(matches!(action, SessionOptionsAction::SetSkillsAll));
        apply(&mut panel.opts, action);
        assert!(!panel.opts.disable_skills);
        assert!(panel.opts.disabled_skills_for(AgentType::Claude).is_empty());
        assert!(!has(&panel.texts(), "Reset"));

        for _ in 0..2 {
            apply(
                &mut panel.opts,
                SessionOptionsAction::ToggleMcpServer("context7".into()),
            );
        }
        let action = panel.click("Reset").action.unwrap();
        assert!(matches!(action, SessionOptionsAction::SetMcpDefault));
        apply(&mut panel.opts, action);
        assert_eq!(panel.opts.mcp_mode, crate::state::McpSelectionMode::Default);
        assert!(!has(&panel.texts(), "Reset"));

        // Fully off is not a partial selection: the switch alone brings it back.
        apply(&mut panel.opts, SessionOptionsAction::SetSkillsOff);
        apply(&mut panel.opts, SessionOptionsAction::SetMcpNone);
        assert!(!has(&panel.texts(), "Reset"));
    }

    #[test]
    fn effort_select_opens_a_menu_and_reports_the_picked_level() {
        let mut panel = Panel::new(Some("each"), 1);
        assert!(!has(&panel.texts(), "High"));
        assert!(
            panel.click("Auto").action.is_none(),
            "opening picks nothing"
        );
        let texts = panel.texts();
        for label in ["Low", "Med", "High"] {
            assert!(has(&texts, label), "missing {label}: {texts:?}");
        }
        assert!(matches!(
            panel.click("High").action,
            Some(SessionOptionsAction::SetEffort(Some(
                crate::protocol::EffortLevel::High
            )))
        ));
        assert!(!has(&panel.texts(), "Med"), "the menu closes on a pick");
    }

    #[test]
    fn mcp_switch_keeps_default_apart_from_an_explicit_list() {
        let data = catalog(Some("each"), 1);
        let apply = |opts: &mut LaunchOptions, action| {
            apply_launch_options_action(opts, AgentType::Claude, Some(&data), action);
        };
        let mut panel = Panel::new(Some("each"), 1);
        assert!(has(&panel.texts(), "1 of 1"));

        // Off and on again for the only server: same servers, but an explicit list.
        for _ in 0..2 {
            apply(
                &mut panel.opts,
                SessionOptionsAction::ToggleMcpServer("context7".into()),
            );
        }
        assert!(has(&panel.texts(), "1 of 1 · custom"));

        let off = panel.click_switch("MCP servers").action.unwrap();
        apply(&mut panel.opts, off);
        assert_eq!(panel.opts.mcp_mode, crate::state::McpSelectionMode::None);
        assert!(has(&panel.texts(), "0 of 1"));

        let on = panel.click_switch("MCP servers").action.unwrap();
        apply(&mut panel.opts, on);
        assert_eq!(panel.opts.mcp_mode, crate::state::McpSelectionMode::Default);
        assert!(has(&panel.texts(), "1 of 1"));
    }

    #[test]
    fn long_skill_lists_are_capped_until_show_all_and_search_covers_hidden_rows() {
        let mut panel = Panel::new(Some("each"), 12);
        let texts = panel.texts();
        assert!(has(&texts, "skill-7"));
        assert!(!has(&texts, "skill-8"));
        assert!(has(&texts, "MCP servers"));

        panel.click("Show all 12");
        assert!(has(&panel.texts(), "skill-11"));
        panel.click("Show fewer");
        assert!(!has(&panel.texts(), "skill-11"));

        panel.click("Search skills...");
        panel.frame(vec![egui::Event::Text("skill-11".into())]);
        let texts = panel.texts();
        // The query and the matching row.
        assert_eq!(texts.iter().filter(|t| *t == "skill-11").count(), 2);
        assert!(!has(&texts, "skill-0"));
        assert!(!has(&texts, "Show all 12"));
    }

    #[test]
    fn labels_are_vertically_centered_with_their_controls() {
        let mut panel = Panel::new(Some("each"), 2);
        panel.texts();
        let (texts, _) = panel.frame(vec![]);
        let y = |label: &str| texts.iter().find(|(t, _)| t == label).unwrap().1.center().y;
        assert!((y("Permission mode") - y("auto")).abs() <= 1.5);
        let switches: Vec<f32> = panel.switches.iter().map(|r| r.center().y).collect();
        for label in [
            "Safe mode",
            "Chrome",
            "Skills",
            "skill-0",
            "skill-1",
            "MCP servers",
            "context7",
        ] {
            assert!(
                switches.iter().any(|c| (y(label) - c).abs() <= 1.5),
                "{label}: {} vs {switches:?}",
                y(label)
            );
        }
    }

    #[test]
    fn options_modal_body_follows_the_window_height() {
        assert_eq!(super::options_modal_body_height(820.0), 566.0);
        assert_eq!(super::options_modal_body_height(1200.0), 870.0);
        assert_eq!(super::options_modal_body_height(300.0), 200.0);
    }

    #[test]
    fn panel_explains_safe_mode_and_coarse_skill_selection() {
        let mut panel = Panel::new(None, 2);
        let texts = panel.texts();
        assert!(has(
            &texts,
            "This agent can only turn all skills on or off."
        ));
        assert!(panel.switch_of("Skills").is_some());

        panel.data = catalog(Some("none"), 2);
        let texts = panel.texts();
        assert!(has(&texts, "This agent cannot turn skills off."));
        assert!(panel.switch_of("Skills").is_none());

        panel.data = catalog(Some("each"), 2);
        panel.opts.safe_mode = true;
        let texts = panel.texts();
        assert!(has(&texts, "Safe mode turns skills off."));
        assert!(has(&texts, "0 of 2"));
        assert!(panel.click_switch("Skills").action.is_none());
    }
}
