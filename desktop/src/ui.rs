use crate::icons;
use crate::markdown::render_markdown;
use crate::protocol::{
    AgentType, ClaudePermissionMode, EffortLevel, MessageRole, SessionStatus, ToolStatus,
    UpdateSessionRequest,
};
use crate::state::{
    AgentFilter, Focus, HelmApp, LaunchOptions, LaunchPreset, McpSelectionMode, Modal,
};
use crate::theme;
use egui::{
    Align, Color32, CornerRadius, Key, Layout, Margin, RichText, ScrollArea, Sense, Stroke,
    TextEdit, Ui, Vec2, pos2, vec2,
};

const MAX_CHAT_COL_W: f32 = 820.0;

impl eframe::App for HelmApp {
    fn update(&mut self, ctx: &egui::Context, _frame: &mut eframe::Frame) {
        self.set_window_focused(ctx.input(|i| i.viewport().focused).unwrap_or(true));
        self.poll_channels();
        handle_keyboard(self, ctx);
        handle_dropped_files(self, ctx);

        if self.should_quit {
            ctx.send_viewport_cmd(egui::ViewportCommand::Close);
            return;
        }

        // Request smooth repaint while any tool or session is running (for vector spinner)
        let any_running = self
            .active_session
            .as_ref()
            .map(|s| s.status == SessionStatus::Running)
            .unwrap_or(false);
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
            .show(ctx, |ui| draw_status_bar(self, ui));

        // 2. Collapsible Left Sidebar
        if self.show_sidebar {
            egui::SidePanel::left("sidebar")
                .resizable(true)
                .default_width(272.0)
                .width_range(210.0..=400.0)
                .frame(
                    egui::Frame::new()
                        .fill(theme::BG_SIDEBAR)
                        .stroke(Stroke::new(
                            1.0_f32,
                            if self.focus == Focus::Sidebar {
                                theme::ACCENT_SOFT
                            } else {
                                theme::BORDER
                            },
                        ))
                        .inner_margin(Margin::symmetric(12, 12)),
                )
                .show(ctx, |ui| draw_sidebar(self, ui));
        }

        // 3. Main Workspace (Session Header + Centered Chat + Centered Composer)
        egui::CentralPanel::default()
            .frame(egui::Frame::new().fill(theme::BG_BASE))
            .show(ctx, |ui| {
                // Top session header bar
                egui::TopBottomPanel::top("session_header")
                    .exact_height(48.0)
                    .frame(
                        egui::Frame::new()
                            .fill(theme::BG_BASE)
                            .stroke(Stroke::new(1.0_f32, theme::BORDER))
                            .inner_margin(Margin::symmetric(16, 8)),
                    )
                    .show_inside(ui, |ui| draw_session_header(self, ui));

                // Bottom Composer
                egui::TopBottomPanel::bottom("composer_panel")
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
                    .show_inside(ui, |ui| draw_composer(self, ui));

                // Chat message stream
                egui::CentralPanel::default()
                    .frame(
                        egui::Frame::new()
                            .fill(theme::BG_BASE)
                            .inner_margin(Margin::symmetric(16, 8)),
                    )
                    .show_inside(ui, |ui| draw_chat_messages(self, ui));
            });

        // 4. Floating Frameless Modals with Backdrop Scrim
        draw_modals(self, ctx);
    }
}

fn handle_keyboard(app: &mut HelmApp, ctx: &egui::Context) {
    let wants_text = ctx.wants_keyboard_input();

    // Always-active Ctrl/Alt global shortcuts (except when modal handles them)
    let mut toggle_sidebar = false;
    let mut open_new = false;
    let mut open_palette = false;
    let mut open_model = false;
    let mut refresh = false;
    let mut try_paste_img = false;
    let mut pasted_img_from_text: Option<(crate::protocol::ImageAttachment, usize)> = None;
    let mut escape = false;
    let mut ctrl_x = false;

    // Intercept Ctrl+V image paste reliably:
    // egui-winit swallows `Key::V` press on Ctrl+V (`is_paste_command` returns early),
    // emitting `Event::Paste(text)` for text or NOTHING on press when clipboard holds an image,
    // and then emitting `Event::Key { key: Key::V, pressed: false }` on release.
    ctx.input_mut(|i| {
        let mut remove_paste_indices = Vec::new();
        for (idx, ev) in i.events.iter().enumerate() {
            match ev {
                egui::Event::Paste(text) if app.modal.is_none() => {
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
                    if !app.saw_v_press && !app.pasted_image_on_press && app.modal.is_none() {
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

        let alt_e = i.events.iter().any(|ev| {
            matches!(
                ev,
                egui::Event::Key {
                    key: Key::E,
                    pressed: true,
                    modifiers,
                    ..
                } if modifiers.alt || i.modifiers.alt
            )
        });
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
        if i.modifiers.command && i.key_pressed(Key::N) {
            open_new = true;
        }
        if i.modifiers.command && (i.key_pressed(Key::K) || i.key_pressed(Key::P)) {
            open_palette = true;
        }
        if i.modifiers.command && i.key_pressed(Key::M) {
            open_model = true;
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
    if open_new {
        app.go_home();
        return;
    }
    if open_palette {
        app.open_command_palette();
        return;
    }
    if open_model {
        app.open_model_picker();
        return;
    }
    if refresh && app.modal.is_none() {
        app.status_text = "Refreshing...".to_string();
        app.fetch_conversations();
        app.fetch_quota(true);
        app.fetch_system();
        return;
    }
    if try_paste_img && app.modal.is_none() {
        app.paste_image_from_clipboard();
    }
    if ctrl_x && app.modal.is_none() && app.focus == Focus::Composer {
        if let Some((removed, _)) = app.pending_images.pop() {
            app.status_text = format!("Removed {}", removed.name);
        }
    }

    // Escape handling when no modal is open
    if escape && app.modal.is_none() {
        app.pending_key = None;
        if wants_text {
            ctx.memory_mut(|m| {
                if let Some(id) = m.focused() {
                    m.surrender_focus(id);
                }
            });
            app.unfocus_composer = true;
            if app.focus == Focus::Composer {
                app.focus = Focus::Chat;
            }
            return;
        } else if !app.sidebar_search.is_empty() {
            app.sidebar_search.clear();
            app.selected_conv_idx = 0;
            return;
        }
    }

    // If a modal is open or user is typing in a TextEdit, skip single-key LazyHelm navigation
    if app.modal.is_some() || wants_text {
        return;
    }

    // LazyHelm Vim/Normal-mode keyboard handling
    let events: Vec<egui::Event> = ctx.input(|i| i.events.clone());
    for ev in events {
        match ev {
            egui::Event::Text(ref t) => {
                // Handle layout-independent punctuation like '/' and '?'
                if t == "/" {
                    app.pending_key = None;
                    app.show_sidebar = true;
                    app.focus = Focus::Sidebar;
                    app.focus_sidebar_search = true;
                    continue;
                }
                if t == "?" {
                    app.pending_key = None;
                    app.modal = Some(Modal::Help);
                    continue;
                }
            }
            egui::Event::Key {
                key,
                pressed: true,
                modifiers,
                ..
            } => {
                handle_normal_key(app, key, modifiers);
            }
            _ => {}
        }
    }
}

fn handle_normal_key(app: &mut HelmApp, key: Key, mods: egui::Modifiers) {
    let no_ctrl_alt = !mods.ctrl && !mods.alt && !mods.command;

    // 1. Pending Ctrl+w window-switch chord
    if app.pending_key == Some('w') {
        app.pending_key = None;
        match key {
            Key::H | Key::ArrowLeft if app.show_sidebar => app.focus = Focus::Sidebar,
            Key::L | Key::ArrowRight => app.focus = Focus::Chat,
            Key::J | Key::ArrowDown => {
                app.focus = Focus::Composer;
                app.focus_composer = true;
            }
            Key::K | Key::ArrowUp => app.focus = Focus::Chat,
            Key::W => {
                app.focus = match app.focus {
                    Focus::Sidebar => Focus::Chat,
                    Focus::Chat => {
                        app.focus_composer = true;
                        Focus::Composer
                    }
                    Focus::Composer => {
                        if app.show_sidebar {
                            Focus::Sidebar
                        } else {
                            Focus::Chat
                        }
                    }
                };
            }
            _ => {}
        }
        return;
    }

    if mods.ctrl && key == Key::W {
        app.pending_key = Some('w');
        return;
    }

    // 2. Pending 'Z' chord (ZZ -> quit)
    if app.pending_key == Some('Z') {
        app.pending_key = None;
        if key == Key::Z && mods.shift {
            app.should_quit = true;
            return;
        }
    }
    if key == Key::Z && mods.shift && no_ctrl_alt {
        app.pending_key = Some('Z');
        return;
    }

    // 3. Pending 'g' chord (gg -> top)
    if app.pending_key == Some('g') {
        app.pending_key = None;
        if key == Key::G && !mods.shift && no_ctrl_alt {
            match app.focus {
                Focus::Sidebar => {
                    app.selected_conv_idx = 0;
                    app.scroll_selected_conv = true;
                }
                Focus::Chat => {
                    app.scroll_to_top = true;
                }
                Focus::Composer => {}
            }
            return;
        }
    }

    // 4. Global single-key LazyHelm actions
    if no_ctrl_alt && !mods.shift {
        match key {
            Key::Q => {
                app.should_quit = true;
                return;
            }
            Key::Tab => {
                app.focus = match app.focus {
                    Focus::Sidebar => Focus::Chat,
                    Focus::Chat => {
                        app.focus_composer = true;
                        Focus::Composer
                    }
                    Focus::Composer => {
                        if app.show_sidebar {
                            Focus::Sidebar
                        } else {
                            Focus::Chat
                        }
                    }
                };
                return;
            }
            Key::B => {
                app.toggle_sidebar();
                return;
            }
            Key::I | Key::A | Key::O => {
                app.focus = Focus::Composer;
                app.focus_composer = true;
                return;
            }
            Key::R => {
                app.status_text = "Refreshing...".to_string();
                app.fetch_conversations();
                app.fetch_quota(true);
                app.fetch_system();
                return;
            }
            Key::F => {
                app.agent_filter = app.agent_filter.next();
                app.selected_conv_idx = 0;
                return;
            }
            Key::T => {
                app.show_all_details = !app.show_all_details;
                app.status_text = if app.show_all_details {
                    "Expanded all details (press t to collapse)".to_string()
                } else {
                    "Collapsed details".to_string()
                };
                return;
            }
            Key::N => {
                app.go_home();
                return;
            }
            Key::M => {
                app.open_model_picker();
                return;
            }
            Key::Y => {
                app.yank_last_assistant_message();
                return;
            }
            Key::C => {
                app.toggle_claude_chrome();
                return;
            }
            Key::X => {
                app.cancel_active_turn();
                return;
            }
            Key::S => {
                app.fetch_system();
                app.modal = Some(Modal::SystemDetail);
                return;
            }
            Key::U => {
                app.fetch_quota(false);
                app.modal = Some(Modal::QuotaDetail);
                return;
            }
            Key::Num1
            | Key::Num2
            | Key::Num3
            | Key::Num4
            | Key::Num5
            | Key::Num6
            | Key::Num7
            | Key::Num8
            | Key::Num9 => {
                let idx = match key {
                    Key::Num1 => 0,
                    Key::Num2 => 1,
                    Key::Num3 => 2,
                    Key::Num4 => 3,
                    Key::Num5 => 4,
                    Key::Num6 => 5,
                    Key::Num7 => 6,
                    Key::Num8 => 7,
                    Key::Num9 => 8,
                    _ => return,
                };
                if let Some(opt) = app.latest_question_options().and_then(|o| o.get(idx)) {
                    let val = opt.value.clone();
                    app.send_text_and_images(val, None);
                    return;
                }
            }
            _ => {}
        }
    }

    // Shift-modified global keys
    if no_ctrl_alt && mods.shift {
        match key {
            Key::Tab => {
                app.focus = match app.focus {
                    Focus::Sidebar => {
                        app.focus_composer = true;
                        Focus::Composer
                    }
                    Focus::Chat => {
                        if app.show_sidebar {
                            Focus::Sidebar
                        } else {
                            app.focus_composer = true;
                            Focus::Composer
                        }
                    }
                    Focus::Composer => Focus::Chat,
                };
                return;
            }
            Key::I | Key::A => {
                app.focus = Focus::Composer;
                app.focus_composer = true;
                return;
            }
            Key::Y => {
                app.yank_last_code_block();
                return;
            }
            _ => {}
        }
    }

    // 5. Pane-specific navigation (Sidebar / Chat)
    match app.focus {
        Focus::Sidebar => {
            let len = app.filtered_conversations().len();
            match key {
                Key::J | Key::ArrowDown if no_ctrl_alt && !mods.shift => {
                    if len > 0 {
                        app.selected_conv_idx = (app.selected_conv_idx + 1).min(len - 1);
                        app.scroll_selected_conv = true;
                    }
                }
                Key::K | Key::ArrowUp if no_ctrl_alt && !mods.shift => {
                    app.selected_conv_idx = app.selected_conv_idx.saturating_sub(1);
                    app.scroll_selected_conv = true;
                }
                Key::D if mods.ctrl => {
                    if len > 0 {
                        app.selected_conv_idx = (app.selected_conv_idx + 10).min(len - 1);
                        app.scroll_selected_conv = true;
                    }
                }
                Key::U if mods.ctrl => {
                    app.selected_conv_idx = app.selected_conv_idx.saturating_sub(10);
                    app.scroll_selected_conv = true;
                }
                Key::G if no_ctrl_alt && !mods.shift => {
                    app.pending_key = Some('g');
                }
                Key::G if no_ctrl_alt && mods.shift => {
                    if len > 0 {
                        app.selected_conv_idx = len - 1;
                        app.scroll_selected_conv = true;
                    }
                }
                Key::L | Key::ArrowRight if no_ctrl_alt => {
                    app.focus = Focus::Chat;
                }
                Key::Enter if no_ctrl_alt => {
                    app.open_selected_conversation();
                }
                _ => {}
            }
        }
        Focus::Chat => match key {
            Key::J | Key::ArrowDown if no_ctrl_alt && !mods.shift => {
                app.chat_scroll_delta += 64.0;
            }
            Key::K | Key::ArrowUp if no_ctrl_alt && !mods.shift => {
                app.chat_scroll_delta -= 64.0;
            }
            Key::D if mods.ctrl => {
                app.chat_scroll_delta += 280.0;
            }
            Key::U if mods.ctrl => {
                app.chat_scroll_delta -= 280.0;
            }
            Key::PageDown => {
                app.chat_scroll_delta += 520.0;
            }
            Key::PageUp => {
                app.chat_scroll_delta -= 520.0;
            }
            Key::F if mods.ctrl => {
                app.chat_scroll_delta += 520.0;
            }
            Key::B if mods.ctrl => {
                app.chat_scroll_delta -= 520.0;
            }
            Key::G if no_ctrl_alt && !mods.shift => {
                app.pending_key = Some('g');
            }
            Key::G if no_ctrl_alt && mods.shift => {
                app.scroll_to_bottom = true;
            }
            Key::H | Key::ArrowLeft if no_ctrl_alt => {
                if app.show_sidebar {
                    app.focus = Focus::Sidebar;
                }
            }
            Key::L | Key::ArrowRight | Key::Enter if no_ctrl_alt => {
                app.focus = Focus::Composer;
                app.focus_composer = true;
            }
            _ => {}
        },
        Focus::Composer => {}
    }
}

fn handle_dropped_files(app: &mut HelmApp, ctx: &egui::Context) {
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

fn draw_sidebar(app: &mut HelmApp, ui: &mut Ui) {
    // Top header: subtle HELM wordmark + Refresh icon + New Chat button
    ui.horizontal(|ui| {
        let brand_resp = ui
            .horizontal(|ui| {
                ui.spacing_mut().item_spacing.x = 6.0;
                icons::draw_icon(ui, 12.0, theme::ACCENT, icons::paint_dot);
                ui.label(
                    RichText::new("HELM")
                        .strong()
                        .size(13.0)
                        .color(theme::TEXT_PRIMARY),
                );
            })
            .response
            .interact(Sense::click())
            .on_hover_text("Home");
        if brand_resp.hovered() {
            ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
        }
        if brand_resp.clicked() {
            app.go_home();
        }

        ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
            ui.spacing_mut().item_spacing.x = 6.0;

            // Helm APK-style rounded-full "+ New" pill CTA (parent is RTL, so label then icon renders as "+ New")
            let new_btn_id = ui.make_persistent_id("sidebar_new_chat_btn");
            let new_hovered = ui.ctx().memory(|m| m.area_rect(new_btn_id).is_some())
                || ui.rect_contains_pointer(
                    ui.ctx()
                        .data(|d| d.get_temp::<egui::Rect>(new_btn_id))
                        .unwrap_or(egui::Rect::NOTHING),
                );
            let btn_resp = egui::Frame::new()
                .fill(if new_hovered {
                    theme::ACCENT_HOVER
                } else {
                    theme::ACCENT
                })
                .stroke(Stroke::new(1.0_f32, theme::RING_SUBTLE))
                .corner_radius(CornerRadius::same(255))
                .inner_margin(Margin::symmetric(13, 5))
                .show(ui, |ui| {
                    ui.horizontal(|ui| {
                        ui.spacing_mut().item_spacing.x = 5.0;
                        ui.label(
                            RichText::new("New")
                                .strong()
                                .size(12.0)
                                .color(Color32::WHITE),
                        );
                        icons::draw_icon(ui, 12.0, Color32::WHITE, icons::paint_plus);
                    });
                })
                .response
                .interact(Sense::click())
                .on_hover_text("New Chat (n / Ctrl+N)");
            ui.ctx()
                .data_mut(|d| d.insert_temp(new_btn_id, btn_resp.rect));
            if btn_resp.hovered() {
                ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
            }
            if btn_resp.clicked() {
                app.go_home();
            }

            if icons::icon_button(
                ui,
                26.0,
                theme::BG_ELEVATED,
                "Refresh (r / Ctrl+R)",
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

    // Helm APK-style rounded-2xl Search Input
    let search_id = ui.make_persistent_id("sidebar_search_input");
    let search_focused = ui.memory(|m| m.has_focus(search_id));
    egui::Frame::new()
        .fill(theme::BG_SURFACE)
        .stroke(Stroke::new(
            1.0_f32,
            if search_focused {
                theme::ACCENT
            } else {
                theme::BORDER
            },
        ))
        .corner_radius(CornerRadius::same(14))
        .inner_margin(Margin::symmetric(10, 6))
        .show(ui, |ui| {
            ui.horizontal(|ui| {
                ui.spacing_mut().item_spacing.x = 7.0;
                icons::draw_icon(ui, 13.0, theme::TEXT_DIM, icons::paint_search);
                let has_clear = !app.sidebar_search.is_empty();
                let w = (ui.available_width() - if has_clear { 20.0 } else { 0.0 }).max(40.0);
                let resp = ui.add_sized(
                    vec2(w, 18.0),
                    TextEdit::singleline(&mut app.sidebar_search)
                        .id(search_id)
                        .frame(false)
                        .hint_text("Search chats or projects..."),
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
            });
        });

    ui.add_space(8.0);

    // Helm APK-style Pill Agent Filter Chips
    ui.horizontal(|ui| {
        ui.spacing_mut().item_spacing.x = 6.0;
        for (filter, label) in [
            (AgentFilter::All, "All"),
            (AgentFilter::Agy, "agy"),
            (AgentFilter::Claude, "claude"),
        ] {
            let selected = app.agent_filter == filter;
            let chip_id = ui.make_persistent_id(("agent_chip", label));
            let hovered = ui.rect_contains_pointer(
                ui.ctx()
                    .data(|d| d.get_temp::<egui::Rect>(chip_id))
                    .unwrap_or(egui::Rect::NOTHING),
            );
            let resp = egui::Frame::new()
                .fill(if selected {
                    if hovered {
                        theme::ACCENT_HOVER
                    } else {
                        theme::ACCENT
                    }
                } else if hovered {
                    theme::BG_ELEVATED
                } else {
                    theme::BG_SURFACE
                })
                .stroke(if selected {
                    Stroke::NONE
                } else {
                    Stroke::new(1.0_f32, theme::BORDER)
                })
                .corner_radius(CornerRadius::same(255))
                .inner_margin(Margin::symmetric(13, 5))
                .show(ui, |ui| {
                    ui.label(
                        RichText::new(label)
                            .size(11.5)
                            .strong()
                            .color(if selected {
                                Color32::WHITE
                            } else if hovered {
                                theme::TEXT_PRIMARY
                            } else {
                                theme::TEXT_MUTED
                            }),
                    );
                })
                .response
                .interact(Sense::click());
            ui.ctx().data_mut(|d| d.insert_temp(chip_id, resp.rect));
            if resp.hovered() {
                ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
            }
            if resp.clicked() {
                app.agent_filter = filter;
                app.selected_conv_idx = 0;
            }
        }
    });

    ui.add_space(8.0);

    // Conversations list
    let active_cid = app
        .active_session
        .as_ref()
        .and_then(|s| s.conversation_id.clone());
    let filtered: Vec<_> = app.filtered_conversations().into_iter().cloned().collect();
    let hidden_count = app.hidden_conversations_count();
    let sidebar_focused = app.focus == Focus::Sidebar;
    let mut clicked_conv = None;
    let mut expand_history = false;

    ScrollArea::vertical()
        .id_salt("sidebar_convs")
        .auto_shrink([false, false])
        .show(ui, |ui| {
            if filtered.is_empty() {
                ui.add_space(24.0);
                ui.vertical_centered(|ui| {
                    ui.label(
                        RichText::new("No conversations")
                            .size(12.5)
                            .color(theme::TEXT_DIM),
                    );
                });
            }
            for (idx, conv) in filtered.iter().enumerate() {
                let is_active = active_cid.as_deref() == Some(conv.id.as_str());
                let is_selected = sidebar_focused && idx == app.selected_conv_idx;

                let fill = if is_active {
                    theme::BG_ELEVATED
                } else if is_selected {
                    theme::BG_SURFACE
                } else {
                    Color32::TRANSPARENT
                };
                let stroke = if is_selected && !is_active {
                    Stroke::new(1.0_f32, theme::BORDER_STRONG)
                } else {
                    Stroke::NONE
                };

                let frame_resp = egui::Frame::new()
                    .fill(fill)
                    .stroke(stroke)
                    .corner_radius(CornerRadius::same(12))
                    .inner_margin(Margin {
                        left: 10,
                        right: 8,
                        top: 7,
                        bottom: 7,
                    })
                    .show(ui, |ui| {
                        ui.set_width(ui.available_width());
                        ui.horizontal(|ui| {
                            ui.spacing_mut().item_spacing.x = 6.0;
                            if conv.running {
                                icons::draw_icon(ui, 8.0, theme::EMERALD, icons::paint_dot);
                            } else if app.has_unread_conversation(&conv.id) {
                                icons::draw_icon(ui, 8.0, theme::ACCENT, icons::paint_dot);
                            }
                            let (badge_fg, badge_bg, badge_ring) = match conv.agent {
                                AgentType::Agy => (theme::AGY, theme::AGY_BG, theme::AGY_RING),
                                AgentType::Claude => {
                                    (theme::CLAUDE, theme::CLAUDE_BG, theme::CLAUDE_RING)
                                }
                            };
                            egui::Frame::new()
                                .fill(badge_bg)
                                .stroke(Stroke::new(1.0_f32, badge_ring))
                                .corner_radius(CornerRadius::same(255))
                                .inner_margin(Margin::symmetric(7, 2))
                                .show(ui, |ui| {
                                    ui.label(
                                        RichText::new(conv.agent.label().to_uppercase())
                                            .size(9.5)
                                            .strong()
                                            .color(badge_fg),
                                    );
                                });
                            ui.add(
                                egui::Label::new(
                                    RichText::new(&conv.title)
                                        .size(12.8)
                                        .color(if is_active || is_selected {
                                            theme::TEXT_PRIMARY
                                        } else {
                                            theme::TEXT_BODY
                                        }),
                                )
                                .truncate(),
                            );
                        });
                        let proj = std::path::Path::new(&conv.cwd)
                            .file_name()
                            .and_then(|s| s.to_str())
                            .unwrap_or(&conv.cwd);
                        ui.add_space(1.0);
                        ui.add(
                            egui::Label::new(
                                RichText::new(proj).size(11.0).color(theme::TEXT_DIM),
                            )
                            .truncate(),
                        );
                    });

                // Subtle left accent bar on active conversation
                if is_active {
                    let r = frame_resp.response.rect;
                    let bar = egui::Rect::from_min_max(
                        pos2(r.left() + 1.0, r.top() + 6.0),
                        pos2(r.left() + 3.5, r.bottom() - 6.0),
                    );
                    ui.painter()
                        .rect_filled(bar, CornerRadius::same(2), theme::ACCENT);
                }

                let resp = frame_resp.response.interact(Sense::click());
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
                    app.focus = Focus::Chat;
                    clicked_conv = Some(conv.clone());
                }
                ui.add_space(2.0);
            }

            if hidden_count > 0 {
                ui.add_space(4.0);
                let more_id = ui.make_persistent_id("sidebar_show_older_btn");
                let more_hovered = ui.rect_contains_pointer(
                    ui.ctx()
                        .data(|d| d.get_temp::<egui::Rect>(more_id))
                        .unwrap_or(egui::Rect::NOTHING),
                );
                let show_more = egui::Frame::new()
                    .fill(if more_hovered {
                        theme::BG_ELEVATED
                    } else {
                        theme::BG_SURFACE
                    })
                    .stroke(Stroke::new(1.0_f32, theme::BORDER))
                    .corner_radius(CornerRadius::same(255))
                    .inner_margin(Margin::symmetric(14, 8))
                    .show(ui, |ui| {
                        ui.set_width(ui.available_width());
                        ui.vertical_centered(|ui| {
                            ui.label(
                                RichText::new(format!("Show older ({hidden_count} more)"))
                                    .size(11.5)
                                    .color(if more_hovered {
                                        theme::TEXT_PRIMARY
                                    } else {
                                        theme::TEXT_MUTED
                                    }),
                            );
                        });
                    })
                    .response
                    .interact(Sense::click());
                ui.ctx()
                    .data_mut(|d| d.insert_temp(more_id, show_more.rect));
                if show_more.hovered() {
                    ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
                }
                if show_more.clicked() {
                    expand_history = true;
                }
            }
        });

    if expand_history {
        app.show_all_history = true;
    }
    if let Some(conv) = clicked_conv {
        app.open_conversation(&conv);
    }
}

fn draw_session_header(app: &mut HelmApp, ui: &mut Ui) {
    ui.horizontal_centered(|ui| {
        if !app.show_sidebar {
            if icons::icon_button(
                ui,
                28.0,
                theme::BG_ELEVATED,
                "Show Sidebar (b / Ctrl+B)",
                icons::paint_sidebar,
                theme::TEXT_MUTED,
                theme::TEXT_PRIMARY,
            )
            .clicked()
            {
                app.toggle_sidebar();
            }
            ui.add_space(4.0);
        }

        if let Some(ref s) = app.active_session.clone() {
            let (badge_fg, badge_bg, badge_ring) = match s.agent {
                AgentType::Agy => (theme::AGY, theme::AGY_BG, theme::AGY_RING),
                AgentType::Claude => (theme::CLAUDE, theme::CLAUDE_BG, theme::CLAUDE_RING),
            };
            egui::Frame::new()
                .fill(badge_bg)
                .stroke(Stroke::new(1.0_f32, badge_ring))
                .corner_radius(CornerRadius::same(255))
                .inner_margin(Margin::symmetric(10, 4))
                .show(ui, |ui| {
                    ui.label(
                        RichText::new(s.agent.label().to_uppercase())
                            .size(10.5)
                            .strong()
                            .color(badge_fg),
                    );
                });

            let proj = std::path::Path::new(&s.cwd)
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or(&s.cwd);
            ui.label(RichText::new(proj).size(12.5).color(theme::TEXT_MUTED));
            ui.label(RichText::new("/").size(12.5).color(theme::TEXT_DIM));
            ui.add(
                egui::Label::new(
                    RichText::new(&s.title)
                        .size(13.5)
                        .strong()
                        .color(theme::TEXT_PRIMARY),
                )
                .truncate(),
            );

            ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                ui.spacing_mut().item_spacing.x = 8.0;

                // Model picker pill (Helm APK ChatSettingsBar style)
                let model_label = s.model.as_deref().unwrap_or("Default model");
                let model_id = ui.make_persistent_id("header_model_pill");
                let model_hovered = ui.rect_contains_pointer(
                    ui.ctx()
                        .data(|d| d.get_temp::<egui::Rect>(model_id))
                        .unwrap_or(egui::Rect::NOTHING),
                );
                let model_resp = egui::Frame::new()
                    .fill(if model_hovered {
                        theme::BG_ELEVATED
                    } else {
                        theme::BG_SURFACE
                    })
                    .stroke(Stroke::new(1.0_f32, theme::BORDER_STRONG))
                    .corner_radius(CornerRadius::same(255))
                    .inner_margin(Margin::symmetric(12, 5))
                    .show(ui, |ui| {
                        ui.horizontal(|ui| {
                            ui.spacing_mut().item_spacing.x = 5.0;
                            ui.label(
                                RichText::new(model_label)
                                    .size(12.0)
                                    .color(theme::TEXT_BODY),
                            );
                            icons::draw_icon(
                                ui,
                                11.0,
                                theme::TEXT_MUTED,
                                icons::paint_chevron_down,
                            );
                        });
                    })
                    .response
                    .interact(Sense::click())
                    .on_hover_text("Switch model (m / Ctrl+M)");
                ui.ctx()
                    .data_mut(|d| d.insert_temp(model_id, model_resp.rect));
                if model_resp.hovered() {
                    ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
                }
                if model_resp.clicked() {
                    app.open_model_picker();
                }

                // Effort pill (both agy & claude)
                let effort_label = match s.effort {
                    Some(e) => format!("Effort: {}", e.label()),
                    None => "Effort: Auto".to_string(),
                };
                let effort_active = s.effort.is_some();
                let effort_resp = egui::Frame::new()
                    .fill(if effort_active {
                        theme::BG_ELEVATED
                    } else {
                        theme::BG_SURFACE
                    })
                    .stroke(Stroke::new(
                        1.0_f32,
                        if effort_active {
                            theme::ACCENT
                        } else {
                            theme::BORDER_STRONG
                        },
                    ))
                    .corner_radius(CornerRadius::same(255))
                    .inner_margin(Margin::symmetric(10, 5))
                    .show(ui, |ui| {
                        ui.label(
                            RichText::new(effort_label)
                                .size(11.5)
                                .color(if effort_active {
                                    theme::TEXT_PRIMARY
                                } else {
                                    theme::TEXT_BODY
                                }),
                        );
                    })
                    .response
                    .interact(Sense::click())
                    .on_hover_text("Cycle reasoning effort (Auto / Low / Med / High)");
                if effort_resp.hovered() {
                    ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
                }
                if effort_resp.clicked() {
                    app.cycle_session_effort();
                }

                // Session options & MCP/Plugins pill (both agy & claude)
                let is_lite = s.disable_skills
                    || s.safe_mode
                    || matches!(s.enabled_mcps.as_deref(), Some([]));
                let opt_label = if s.safe_mode {
                    "Safe Mode"
                } else if is_lite {
                    "Lite"
                } else {
                    "MCP & Skills"
                };
                let opt_resp = egui::Frame::new()
                    .fill(if is_lite {
                        theme::AGY_BG
                    } else {
                        theme::BG_SURFACE
                    })
                    .stroke(Stroke::new(
                        1.0_f32,
                        if is_lite {
                            theme::AGY
                        } else {
                            theme::BORDER_STRONG
                        },
                    ))
                    .corner_radius(CornerRadius::same(255))
                    .inner_margin(Margin::symmetric(10, 5))
                    .show(ui, |ui| {
                        ui.label(
                            RichText::new(opt_label)
                                .size(11.5)
                                .strong()
                                .color(if is_lite {
                                    theme::AGY
                                } else {
                                    theme::TEXT_BODY
                                }),
                        );
                    })
                    .response
                    .interact(Sense::click())
                    .on_hover_text("Configure effort, skills, MCP servers & plugins");
                if opt_resp.hovered() {
                    ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
                }
                if opt_resp.clicked() {
                    app.open_extensions_modal(s.agent);
                }

                // Claude Chrome toggle (Helm APK ChatSettingsBar style)
                if s.agent == AgentType::Claude {
                    let chr_id = ui.make_persistent_id("header_chrome_pill");
                    let chr_hovered = ui.rect_contains_pointer(
                        ui.ctx()
                            .data(|d| d.get_temp::<egui::Rect>(chr_id))
                            .unwrap_or(egui::Rect::NOTHING),
                    );
                    let chr_resp = egui::Frame::new()
                        .fill(if s.chrome {
                            theme::CLAUDE_BG
                        } else if chr_hovered {
                            theme::BG_ELEVATED
                        } else {
                            theme::BG_SURFACE
                        })
                        .stroke(Stroke::new(
                            1.0_f32,
                            if s.chrome {
                                theme::ACCENT
                            } else {
                                theme::BORDER_STRONG
                            },
                        ))
                        .corner_radius(CornerRadius::same(255))
                        .inner_margin(Margin::symmetric(12, 5))
                        .show(ui, |ui| {
                            ui.label(
                                RichText::new(if s.chrome { "Chrome on" } else { "Chrome off" })
                                    .size(11.5)
                                    .color(if s.chrome {
                                        theme::CLAUDE
                                    } else {
                                        theme::TEXT_MUTED
                                    }),
                            );
                        })
                        .response
                        .interact(Sense::click())
                        .on_hover_text("Toggle Chrome MCP (c)");
                    ui.ctx()
                        .data_mut(|d| d.insert_temp(chr_id, chr_resp.rect));
                    if chr_resp.hovered() {
                        ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
                    }
                    if chr_resp.clicked() {
                        app.toggle_claude_chrome();
                    }
                }

                // Quota pill (shows Gemini + Claude-in-Gemini-Pro for agy; clickable for full overview)
                if let Some(ref q) = app.quota {
                    let (primary_label, five_h, weekly, secondary) = match s.agent {
                        AgentType::Agy => (
                            Some("G"),
                            q.agy.five_hour_remaining,
                            q.agy.weekly_remaining,
                            q.agy.secondary.as_ref(),
                        ),
                        AgentType::Claude => (
                            None,
                            q.claude.five_hour_remaining,
                            q.claude.weekly_remaining,
                            None,
                        ),
                    };
                    if draw_quota_pill(ui, primary_label, five_h, weekly, secondary) {
                        app.modal = Some(Modal::QuotaDetail);
                    }
                }
            });
        } else {
            icons::draw_icon(ui, 10.0, theme::ACCENT, icons::paint_dot);
            ui.label(
                RichText::new("Helm")
                    .size(13.5)
                    .strong()
                    .color(theme::TEXT_PRIMARY),
            );
            ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                let pal_resp = egui::Frame::new()
                    .fill(theme::BG_SURFACE)
                    .stroke(Stroke::new(1.0_f32, theme::BORDER))
                    .corner_radius(CornerRadius::same(8))
                    .inner_margin(Margin::symmetric(10, 4))
                    .show(ui, |ui| {
                        ui.label(
                            RichText::new("Ctrl+K  Palette")
                                .size(11.5)
                                .color(theme::TEXT_MUTED),
                        );
                    })
                    .response
                    .interact(Sense::click());
                if pal_resp.hovered() {
                    ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
                }
                if pal_resp.clicked() {
                    app.open_command_palette();
                }
                ui.add_space(6.0);
                let ext_resp = egui::Frame::new()
                    .fill(theme::BG_SURFACE)
                    .stroke(Stroke::new(1.0_f32, theme::BORDER))
                    .corner_radius(CornerRadius::same(8))
                    .inner_margin(Margin::symmetric(10, 4))
                    .show(ui, |ui| {
                        ui.label(
                            RichText::new("MCP & Plugins")
                                .size(11.5)
                                .color(theme::TEXT_MUTED),
                        );
                    })
                    .response
                    .interact(Sense::click());
                if ext_resp.hovered() {
                    ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
                }
                if ext_resp.clicked() {
                    app.open_extensions_modal(AgentType::Agy);
                }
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
        .corner_radius(CornerRadius::same(14))
        .inner_margin(Margin::symmetric(10, 4))
        .show(ui, |ui| {
            ui.label(job);
        })
        .response
        .interact(Sense::click())
        .on_hover_text("Click to compare all subscriptions & quotas (u)");
    if resp.hovered() {
        ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
    }
    resp.clicked()
}

fn summarize_tool_input(input: &serde_json::Value) -> Option<String> {
    let obj = input.as_object()?;
    for key in ["CommandLine", "command", "Path", "path", "file_path", "Query", "query", "url"] {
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

fn draw_chat_messages(app: &mut HelmApp, ui: &mut Ui) {
    let mut selected_option: Option<String> = None;
    let mut copied_code: Option<String> = None;
    let is_running = app
        .active_session
        .as_ref()
        .map(|s| s.status == SessionStatus::Running)
        .unwrap_or(false);
    let time_secs = ui.input(|i| i.time);

    let scroll = ScrollArea::vertical()
        .id_salt("chat_messages")
        .auto_shrink([false, false])
        .stick_to_bottom(true);

    let avail_w = (ui.available_width() - 10.0).max(240.0);
    let col_w = avail_w.min(MAX_CHAT_COL_W);
    let side_pad = ((avail_w - col_w) * 0.5).max(0.0);

    let scroll_out = scroll.show(ui, |ui| {
        if app.scroll_to_top {
            ui.scroll_to_cursor(Some(Align::TOP));
            app.scroll_to_top = false;
        }
        if app.chat_scroll_delta.abs() > 0.1 {
            ui.scroll_with_delta(vec2(0.0, -app.chat_scroll_delta));
            app.chat_scroll_delta = 0.0;
        }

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

                if app.messages.is_empty() && !is_running {
                    if let Some(ref s) = app.active_session {
                        let folder = std::path::Path::new(&s.cwd)
                            .file_name()
                            .and_then(|n| n.to_str())
                            .filter(|n| !n.is_empty())
                            .unwrap_or(&s.cwd);
                        ui.add_space(90.0);
                        ui.vertical_centered(|ui| {
                            ui.label(
                                RichText::new(format!("{} · {}", s.agent.label(), folder))
                                    .size(22.0)
                                    .strong()
                                    .color(theme::TEXT_PRIMARY),
                            );
                            ui.add_space(6.0);
                            ui.label(
                                RichText::new(shorten_home(&s.cwd))
                                    .size(12.0)
                                    .color(theme::TEXT_MUTED),
                            );
                            ui.add_space(10.0);
                            ui.label(
                                RichText::new("Press i to message · m for model · n for New Chat · ? for keys")
                                    .size(12.5)
                                    .color(theme::TEXT_DIM),
                            );
                        });
                    } else if app.opening_session {
                        ui.add_space(100.0);
                        ui.vertical_centered(|ui| {
                            ui.label(
                                RichText::new(&app.status_text)
                                    .size(14.5)
                                    .color(theme::TEXT_MUTED),
                            );
                        });
                    } else {
                        let cwd = app.active_cwd();
                        let folder = std::path::Path::new(&cwd)
                            .file_name()
                            .and_then(|n| n.to_str())
                            .filter(|n| !n.is_empty())
                            .unwrap_or(&cwd)
                            .to_string();
                        let mut launch_empty_agent: Option<AgentType> = None;

                        ui.add_space(56.0);
                        ui.vertical_centered(|ui| {
                            ui.label(
                                RichText::new("Helm")
                                    .size(28.0)
                                    .strong()
                                    .color(theme::TEXT_PRIMARY),
                            );
                            ui.add_space(6.0);
                            ui.label(
                                RichText::new("Choose a project folder and agent, then type below")
                                    .size(13.0)
                                    .color(theme::TEXT_MUTED),
                            );
                        });

                        ui.add_space(16.0);

                        let picker_w = col_w.min(540.0);
                        let picker_pad = ((col_w - picker_w) * 0.5).max(0.0);

                        // Interactive searchable project folder selector
                        ui.horizontal(|ui| {
                            ui.spacing_mut().item_spacing.x = 0.0;
                            if picker_pad > 0.0 {
                                ui.add_space(picker_pad);
                            }
                            ui.allocate_ui_with_layout(
                                vec2(picker_w, 0.0),
                                Layout::top_down(Align::LEFT),
                                |ui| {
                                    ui.set_width(picker_w);
                                    let popup_id = ui.make_persistent_id("home_folder_popup");
                                    let trigger_id = ui.make_persistent_id("home_folder_trigger");
                                    let is_open = ui.memory(|m| m.is_popup_open(popup_id));
                                    let trigger_hovered = ui.rect_contains_pointer(
                                        ui.ctx()
                                            .data(|d| d.get_temp::<egui::Rect>(trigger_id))
                                            .unwrap_or(egui::Rect::NOTHING),
                                    );

                                    let trigger_resp = egui::Frame::new()
                                        .fill(if trigger_hovered || is_open {
                                            theme::BG_ELEVATED
                                        } else {
                                            theme::BG_SURFACE
                                        })
                                        .stroke(Stroke::new(
                                            1.0_f32,
                                            if is_open || trigger_hovered {
                                                theme::BORDER_STRONG
                                            } else {
                                                theme::BORDER
                                            },
                                        ))
                                        .corner_radius(CornerRadius::same(10))
                                        .inner_margin(Margin::symmetric(12, 9))
                                        .show(ui, |ui| {
                                            ui.set_width(ui.available_width());
                                            ui.horizontal(|ui| {
                                                ui.spacing_mut().item_spacing.x = 8.0;
                                                icons::draw_icon(
                                                    ui,
                                                    13.0,
                                                    theme::TEXT_DIM,
                                                    icons::paint_folder,
                                                );
                                                ui.label(
                                                    RichText::new("Folder")
                                                        .size(11.5)
                                                        .color(theme::TEXT_DIM),
                                                );
                                                ui.label(
                                                    RichText::new(&folder)
                                                        .size(12.5)
                                                        .strong()
                                                        .color(theme::TEXT_PRIMARY),
                                                );
                                                ui.label(
                                                    RichText::new(shorten_home(&cwd))
                                                        .size(11.5)
                                                        .color(theme::TEXT_MUTED),
                                                );
                                                ui.with_layout(
                                                    Layout::right_to_left(Align::Center),
                                                    |ui| {
                                                        icons::draw_icon(
                                                            ui,
                                                            12.0,
                                                            theme::TEXT_MUTED,
                                                            icons::paint_chevron_down,
                                                        );
                                                    },
                                                );
                                            });
                                        })
                                        .response
                                        .interact(Sense::click());

                                    ui.ctx().data_mut(|d| {
                                        d.insert_temp(trigger_id, trigger_resp.rect);
                                    });
                                    if trigger_resp.hovered() {
                                        ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
                                    }
                                    if trigger_resp.clicked() {
                                        ui.memory_mut(|m| m.toggle_popup(popup_id));
                                    }

                                    let mut close_popup = false;
                                    let mut picked_cwd: Option<String> = None;

                                    egui::popup::popup_below_widget(
                                        ui,
                                        popup_id,
                                        &trigger_resp,
                                        egui::PopupCloseBehavior::CloseOnClickOutside,
                                        |ui| {
                                            ui.set_width((picker_w - 16.0).max(220.0));
                                            let search_id =
                                                ui.make_persistent_id("home_folder_search_input");
                                            let search_focused =
                                                ui.memory(|m| m.has_focus(search_id));

                                            egui::Frame::new()
                                                .fill(theme::BG_BASE)
                                                .stroke(Stroke::new(
                                                    1.0_f32,
                                                    if search_focused {
                                                        theme::BORDER_STRONG
                                                    } else {
                                                        theme::BORDER
                                                    },
                                                ))
                                                .corner_radius(CornerRadius::same(8))
                                                .inner_margin(Margin::symmetric(8, 5))
                                                .show(ui, |ui| {
                                                    ui.horizontal(|ui| {
                                                        ui.spacing_mut().item_spacing.x = 6.0;
                                                        icons::draw_icon(
                                                            ui,
                                                            12.0,
                                                            theme::TEXT_DIM,
                                                            icons::paint_search,
                                                        );
                                                        let has_clear =
                                                            !app.home_folder_search.is_empty();
                                                        let w = (ui.available_width()
                                                            - if has_clear { 20.0 } else { 0.0 })
                                                        .max(60.0);
                                                        let resp = ui.add_sized(
                                                            vec2(w, 18.0),
                                                            TextEdit::singleline(
                                                                &mut app.home_folder_search,
                                                            )
                                                            .id(search_id)
                                                            .frame(false)
                                                            .hint_text("Search folders..."),
                                                        );
                                                        if !app.home_folder_popup_was_open {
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
                                                            app.home_folder_search.clear();
                                                            resp.request_focus();
                                                        }
                                                    });
                                                });

                                            let filtered: Vec<(String, String)> = app
                                                .filtered_projects(&app.home_folder_search)
                                                .into_iter()
                                                .map(|p| (p.name.clone(), p.path.clone()))
                                                .collect();

                                            if ui.input(|i| i.key_pressed(Key::Escape)) {
                                                close_popup = true;
                                            }
                                            if ui.input(|i| i.key_pressed(Key::Enter)) {
                                                if let Some((_, path)) = filtered.first() {
                                                    picked_cwd = Some(path.clone());
                                                    close_popup = true;
                                                }
                                            }

                                            ui.add_space(6.0);
                                            ScrollArea::vertical()
                                                .id_salt("home_folder_popup_scroll")
                                                .max_height(240.0)
                                                .show(ui, |ui| {
                                                    ui.set_width(ui.available_width());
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
                                                        for (name, path) in &filtered {
                                                            let is_cur = path == &cwd;
                                                            let row_resp = egui::Frame::new()
                                                                .fill(if is_cur {
                                                                    theme::BG_ELEVATED
                                                                } else {
                                                                    Color32::TRANSPARENT
                                                                })
                                                                .corner_radius(CornerRadius::same(
                                                                    6,
                                                                ))
                                                                .inner_margin(Margin::symmetric(
                                                                    8, 6,
                                                                ))
                                                                .show(ui, |ui| {
                                                                    ui.set_width(
                                                                        ui.available_width(),
                                                                    );
                                                                    ui.horizontal(|ui| {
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
                                                                        ui.label(
                                                                            RichText::new(name)
                                                                                .size(12.5)
                                                                                .strong()
                                                                                .color(if is_cur {
                                                                                    theme::TEXT_PRIMARY
                                                                                } else {
                                                                                    theme::TEXT_BODY
                                                                                }),
                                                                        );
                                                                        ui.label(
                                                                            RichText::new(
                                                                                shorten_home(path),
                                                                            )
                                                                            .size(11.0)
                                                                            .color(theme::TEXT_DIM),
                                                                        );
                                                                        if is_cur {
                                                                            ui.with_layout(
                                                                                Layout::right_to_left(
                                                                                    Align::Center,
                                                                                ),
                                                                                |ui| {
                                                                                    icons::draw_icon(
                                                                                        ui,
                                                                                        11.0,
                                                                                        theme::TEXT_PRIMARY,
                                                                                        icons::paint_check,
                                                                                    );
                                                                                },
                                                                            );
                                                                        }
                                                                    });
                                                                })
                                                                .response
                                                                .interact(Sense::click());
                                                            if row_resp.hovered() {
                                                                ui.ctx().set_cursor_icon(
                                                                    egui::CursorIcon::PointingHand,
                                                                );
                                                            }
                                                            if row_resp.clicked() {
                                                                picked_cwd = Some(path.clone());
                                                                close_popup = true;
                                                            }
                                                        }
                                                    }
                                                });
                                        },
                                    );

                                    if let Some(path) = picked_cwd {
                                        app.launch_cwd = path;
                                    }
                                    if close_popup {
                                        app.home_folder_search.clear();
                                        ui.memory_mut(|m| m.close_popup());
                                    }
                                    let now_open = ui.memory(|m| m.is_popup_open(popup_id));
                                    if app.home_folder_popup_was_open && !now_open {
                                        app.home_folder_search.clear();
                                    }
                                    app.home_folder_popup_was_open = now_open;
                                },
                            );
                        });

                        ui.add_space(14.0);
                        ui.horizontal(|ui| {
                            ui.spacing_mut().item_spacing.x = 0.0;
                            if picker_pad > 0.0 {
                                ui.add_space(picker_pad);
                            }
                            ui.allocate_ui_with_layout(
                                vec2(picker_w, 0.0),
                                Layout::top_down(Align::LEFT),
                                |ui| {
                                    ui.set_width(picker_w);
                                    ui.columns(2, |cols| {
                                        for (idx, (ag, name, desc)) in [
                                            (AgentType::Agy, "agy", "Antigravity CLI"),
                                            (AgentType::Claude, "claude", "Claude Code"),
                                        ]
                                        .into_iter()
                                        .enumerate()
                                        {
                                            let selected = app.home_agent == ag;
                                            let card_id = cols[idx].make_persistent_id(format!(
                                                "launch_agent_card_{idx}"
                                            ));
                                            let hovered = cols[idx].rect_contains_pointer(
                                                cols[idx]
                                                    .ctx()
                                                    .data(|d| d.get_temp::<egui::Rect>(card_id))
                                                    .unwrap_or(egui::Rect::NOTHING),
                                            );
                                            let resp = egui::Frame::new()
                                                .fill(if selected {
                                                    theme::BG_ELEVATED
                                                } else if hovered {
                                                    Color32::from_rgb(36, 35, 33)
                                                } else {
                                                    theme::BG_SURFACE
                                                })
                                                .stroke(Stroke::new(
                                                    if selected { 1.5_f32 } else { 1.0_f32 },
                                                    if selected {
                                                        Color32::from_rgb(138, 136, 130)
                                                    } else if hovered {
                                                        theme::BORDER_STRONG
                                                    } else {
                                                        theme::BORDER
                                                    },
                                                ))
                                                .corner_radius(CornerRadius::same(12))
                                                .inner_margin(Margin::symmetric(16, 14))
                                                .show(&mut cols[idx], |ui| {
                                                    ui.spacing_mut().item_spacing.y = 4.0;
                                                    ui.set_width(ui.available_width());
                                                    ui.set_min_height(98.0);
                                                    ui.horizontal(|ui| {
                                                        ui.spacing_mut().item_spacing.x = 8.0;
                                                        ui.label(
                                                            RichText::new(name)
                                                                .size(15.5)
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
                                                                    egui::Frame::new()
                                                                        .fill(theme::BG_SURFACE)
                                                                        .stroke(Stroke::new(
                                                                            1.0_f32,
                                                                            theme::BORDER_STRONG,
                                                                        ))
                                                                        .corner_radius(
                                                                            CornerRadius::same(255),
                                                                        )
                                                                        .inner_margin(
                                                                            Margin::symmetric(8, 2),
                                                                        )
                                                                        .show(ui, |ui| {
                                                                            ui.label(
                                                                                RichText::new(
                                                                                    "Active",
                                                                                )
                                                                                .size(10.0)
                                                                                .strong()
                                                                                .color(
                                                                                    theme::TEXT_PRIMARY,
                                                                                ),
                                                                            );
                                                                        });
                                                                },
                                                            );
                                                        }
                                                    });
                                                    ui.add_space(2.0);
                                                    ui.label(
                                                        RichText::new(desc)
                                                            .size(11.5)
                                                            .color(theme::TEXT_MUTED),
                                                    );
                                                    if let Some(ref q) = app.quota {
                                                        let fmt = |v: Option<f64>| {
                                                            v.map(|x| format!("{x:.0}%"))
                                                                .unwrap_or_else(|| "--".into())
                                                        };
                                                        ui.add_space(8.0);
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
                                                                            fmt(q
                                                                                .agy
                                                                                .five_hour_remaining),
                                                                            fmt(q
                                                                                .agy
                                                                                .weekly_remaining)
                                                                        ))
                                                                        .size(10.5)
                                                                        .strong()
                                                                        .color(theme::TEXT_BODY),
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
                                                                                fmt(sec
                                                                                    .five_hour_remaining),
                                                                                fmt(sec
                                                                                    .weekly_remaining)
                                                                            ))
                                                                            .size(10.5)
                                                                            .strong()
                                                                            .color(theme::TEXT_BODY),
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
                                                                            fmt(q
                                                                                .claude
                                                                                .five_hour_remaining),
                                                                            fmt(q
                                                                                .claude
                                                                                .weekly_remaining)
                                                                        ))
                                                                        .size(10.5)
                                                                        .strong()
                                                                        .color(theme::TEXT_BODY),
                                                                    );
                                                                });
                                                            }
                                                        }
                                                    }
                                                })
                                                .response
                                                .interact(Sense::click());
                                            cols[idx]
                                                .ctx()
                                                .data_mut(|d| d.insert_temp(card_id, resp.rect));
                                            if resp.hovered() {
                                                cols[idx]
                                                    .ctx()
                                                    .set_cursor_icon(egui::CursorIcon::PointingHand);
                                            }
                                            if resp.double_clicked() {
                                                launch_empty_agent = Some(ag);
                                            } else if resp.clicked() {
                                                app.home_agent = ag;
                                                app.focus_composer = true;
                                            }
                                        }
                                    });
                                },
                            );
                        });

                        ui.add_space(14.0);
                        let mut open_ext = false;
                        ui.horizontal(|ui| {
                            ui.spacing_mut().item_spacing.x = 0.0;
                            if picker_pad > 0.0 {
                                ui.add_space(picker_pad);
                            }
                            ui.allocate_ui_with_layout(
                                vec2(picker_w, 0.0),
                                Layout::top_down(Align::LEFT),
                                |ui| {
                                    ui.set_width(picker_w);
                                    draw_launch_options_bar(ui, &mut app.launch_opts, &mut open_ext);
                                },
                            );
                        });

                        ui.add_space(14.0);
                        ui.vertical_centered(|ui| {
                            ui.label(
                                RichText::new(
                                    "Or open a chat from the sidebar · double-click an agent for an empty chat · ? for keys",
                                )
                                .size(11.5)
                                .color(theme::TEXT_DIM),
                            );
                        });

                        if open_ext {
                            app.open_extensions_modal(app.home_agent);
                        }
                        if let Some(ag) = launch_empty_agent {
                            app.start_launch_session(ag);
                        }
                    }
                    return;
                }

                ui.add_space(6.0);
                let max_bubble_w = (col_w * 0.80).min(640.0);

                for msg in &app.messages {
                    match msg.role {
                        MessageRole::User => {
                            ui.with_layout(Layout::right_to_left(Align::TOP), |ui| {
                                egui::Frame::new()
                                    .fill(theme::BG_ELEVATED)
                                    .corner_radius(CornerRadius::same(16))
                                    .inner_margin(Margin::symmetric(15, 10))
                                    .show(ui, |ui| {
                                        ui.set_max_width(max_bubble_w);
                                        ui.with_layout(Layout::top_down(Align::LEFT), |ui| {
                                            if let Some(ref imgs) = msg.images
                                                && !imgs.is_empty()
                                            {
                                                ui.horizontal_wrapped(|ui| {
                                                    for img in imgs {
                                                        egui::Frame::new()
                                                            .fill(theme::BG_SURFACE)
                                                            .corner_radius(CornerRadius::same(6))
                                                            .inner_margin(Margin::symmetric(7, 3))
                                                            .show(ui, |ui| {
                                                                ui.horizontal(|ui| {
                                                                    ui.spacing_mut().item_spacing.x = 5.0;
                                                                    icons::draw_icon(
                                                                        ui,
                                                                        13.0,
                                                                        theme::AGY,
                                                                        icons::paint_paperclip,
                                                                    );
                                                                    ui.label(
                                                                        RichText::new(&img.name)
                                                                            .size(11.5)
                                                                            .color(theme::AGY),
                                                                    );
                                                                });
                                                            });
                                                    }
                                                });
                                                ui.add_space(4.0);
                                            }
                                            if !msg.text.trim().is_empty() {
                                                ui.add(
                                                    egui::Label::new(
                                                        RichText::new(&msg.text)
                                                            .size(14.0)
                                                            .color(theme::TEXT_PRIMARY),
                                                    )
                                                    .wrap()
                                                    .selectable(true),
                                                );
                                            }
                                        });
                                    });
                            });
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
                                        .corner_radius(CornerRadius::same(8))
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
                                                    .corner_radius(CornerRadius::same(6))
                                                    .inner_margin(Margin::symmetric(10, 8))
                                                    .show(ui, |ui| {
                                                        ui.set_width(ui.available_width());
                                                        ui.add(
                                                            egui::Label::new(
                                                                RichText::new(thinking)
                                                                    .size(12.5)
                                                                    .color(theme::TEXT_MUTED),
                                                            )
                                                            .wrap()
                                                            .selectable(true),
                                                        );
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

                                // Click-anywhere Collapsible Tool Call Disclosures
                                if let Some(ref tools) = msg.tool_calls {
                                    for tool in tools {
                                        let open = app.show_all_details
                                            || app.expanded_tools.contains(&tool.id);
                                        let status_color = match tool.status {
                                            ToolStatus::Running => theme::AMBER,
                                            ToolStatus::Done => theme::EMERALD,
                                            ToolStatus::Error => theme::RED,
                                        };
                                        let preview = summarize_tool_input(&tool.input);

                                        let card_resp = egui::Frame::new()
                                            .fill(theme::BG_SUBTLE)
                                            .corner_radius(CornerRadius::same(8))
                                            .inner_margin(Margin::symmetric(11, 6))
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
                                                        match tool.status {
                                                            ToolStatus::Running => {
                                                                icons::draw_icon(
                                                                    ui,
                                                                    12.0,
                                                                    status_color,
                                                                    |p, r, c| {
                                                                        icons::paint_spinner_arc(
                                                                            p, r, c, time_secs,
                                                                        )
                                                                    },
                                                                );
                                                            }
                                                            ToolStatus::Done => {
                                                                icons::draw_icon(
                                                                    ui,
                                                                    12.0,
                                                                    status_color,
                                                                    icons::paint_check,
                                                                );
                                                            }
                                                            ToolStatus::Error => {
                                                                icons::draw_icon(
                                                                    ui,
                                                                    12.0,
                                                                    status_color,
                                                                    icons::paint_close,
                                                                );
                                                            }
                                                        }
                                                        ui.label(
                                                            RichText::new(&tool.name)
                                                                .monospace()
                                                                .size(12.0)
                                                                .color(theme::TEXT_BODY),
                                                        );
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
                                                    })
                                                    .response
                                                    .interact(Sense::click());
                                                if row.hovered() {
                                                    ui.ctx().set_cursor_icon(
                                                        egui::CursorIcon::PointingHand,
                                                    );
                                                }
                                                if row.clicked() {
                                                    if app.expanded_tools.contains(&tool.id) {
                                                        app.expanded_tools.remove(&tool.id);
                                                    } else {
                                                        app.expanded_tools.insert(tool.id.clone());
                                                    }
                                                }
                                                if open {
                                                    if let Some(ref out) = tool.output
                                                        && !out.trim().is_empty()
                                                    {
                                                        ui.add_space(6.0);
                                                        let clipped: String = out
                                                            .lines()
                                                            .take(28)
                                                            .collect::<Vec<_>>()
                                                            .join("\n");
                                                        egui::Frame::new()
                                                            .fill(theme::BG_CODE)
                                                            .corner_radius(CornerRadius::same(6))
                                                            .inner_margin(Margin::symmetric(10, 8))
                                                            .show(ui, |ui| {
                                                                ui.set_width(ui.available_width());
                                                                ui.add(
                                                                    egui::Label::new(
                                                                        RichText::new(clipped)
                                                                            .monospace()
                                                                            .size(11.5)
                                                                            .color(theme::TEXT_MUTED),
                                                                    )
                                                                    .wrap()
                                                                    .selectable(true),
                                                                );
                                                            });
                                                    }
                                                }
                                            })
                                            .response;
                                        if !open {
                                            let click = card_resp.interact(Sense::click());
                                            if click.hovered() {
                                                ui.ctx().set_cursor_icon(
                                                    egui::CursorIcon::PointingHand,
                                                );
                                            }
                                            if click.clicked() {
                                                app.expanded_tools.insert(tool.id.clone());
                                            }
                                        }
                                    }
                                }

                                // Markdown Body
                                if !msg.text.trim().is_empty() {
                                    ui.add_space(2.0);
                                    if let Some(code) = render_markdown(ui, &msg.text) {
                                        copied_code = Some(code);
                                    }
                                }

                                // Quick Reply chips (1..9 numbered like LazyHelm!)
                                if let Some(ref opts) = msg.question_options
                                    && !opts.is_empty()
                                {
                                    ui.add_space(4.0);
                                    ui.horizontal_wrapped(|ui| {
                                        for (i, opt) in opts.iter().enumerate() {
                                            let lbl = format!("[{}] {}", i + 1, opt.label);
                                            let btn = egui::Button::new(
                                                RichText::new(lbl)
                                                    .size(12.2)
                                                    .color(theme::AMBER_SOFT),
                                            )
                                            .fill(theme::ACCENT_SOFT)
                                            .stroke(Stroke::new(1.0_f32, theme::ACCENT))
                                            .corner_radius(CornerRadius::same(14));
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

                if is_running {
                    egui::Frame::new()
                        .fill(theme::BG_SUBTLE)
                        .corner_radius(CornerRadius::same(14))
                        .inner_margin(Margin::symmetric(12, 7))
                        .show(ui, |ui| {
                            ui.horizontal(|ui| {
                                ui.spacing_mut().item_spacing.x = 8.0;
                                icons::draw_icon(ui, 13.0, theme::ACCENT, |p, r, c| {
                                    icons::paint_spinner_arc(p, r, c, time_secs)
                                });
                                ui.label(
                                    RichText::new("Thinking...")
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

    // Clicking in chat canvas focuses Chat pane (and exits INSERT mode so Vim shortcuts work)
    if scroll_out.inner_rect.contains(
        ui.input(|i| i.pointer.interact_pos().unwrap_or(pos2(-1.0, -1.0))),
    ) && ui.input(|i| i.pointer.primary_clicked())
        && app.modal.is_none()
    {
        ui.ctx().memory_mut(|m| {
            if let Some(id) = m.focused() {
                m.surrender_focus(id);
            }
        });
        app.focus = Focus::Chat;
    }

    if let Some(code) = copied_code {
        app.copy_text(&code, "code block");
    }
    if let Some(val) = selected_option {
        app.send_text_and_images(val, None);
    }
}

fn draw_composer(app: &mut HelmApp, ui: &mut Ui) {
    let is_running = app
        .active_session
        .as_ref()
        .map(|s| s.status == SessionStatus::Running)
        .unwrap_or(false);

    let avail_w = (ui.available_width() - 10.0).max(240.0);
    let col_w = avail_w.min(MAX_CHAT_COL_W);
    let side_pad = ((avail_w - col_w) * 0.5).max(0.0);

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

            // Pending image chips
            if !app.pending_images.is_empty() {
                let mut remove_idx = None;
                ui.horizontal_wrapped(|ui| {
                    for (idx, (img, bytes_len)) in app.pending_images.iter().enumerate() {
                        let kb = (*bytes_len as f64 / 1024.0).max(0.1);
                        egui::Frame::new()
                            .fill(theme::BG_ELEVATED)
                            .stroke(Stroke::new(1.0_f32, theme::BORDER_STRONG))
                            .corner_radius(CornerRadius::same(8))
                            .inner_margin(Margin::symmetric(8, 4))
                            .show(ui, |ui| {
                                ui.horizontal(|ui| {
                                    ui.spacing_mut().item_spacing.x = 6.0;
                                    icons::draw_icon(
                                        ui,
                                        13.0,
                                        theme::CLAUDE,
                                        icons::paint_paperclip,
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
                                });
                            });
                    }
                });
                if let Some(idx) = remove_idx {
                    app.pending_images.remove(idx);
                }
                ui.add_space(6.0);
            }

            let composer_id = ui.make_persistent_id("helm_composer_input");
            let has_focus = ui.memory(|m| m.has_focus(composer_id));
            if has_focus {
                app.focus = Focus::Composer;
            }

            // Sleek floating composer card (Helm APK rounded-3xl pill)
            egui::Frame::new()
                .fill(theme::BG_SURFACE)
                .stroke(Stroke::new(
                    1.0_f32,
                    if has_focus {
                        theme::ACCENT
                    } else {
                        theme::BORDER_STRONG
                    },
                ))
                .corner_radius(CornerRadius::same(22))
                .inner_margin(Margin::symmetric(12, 8))
                .show(ui, |ui| {
                    ui.horizontal(|ui| {
                        ui.spacing_mut().item_spacing.x = 8.0;

                        if icons::icon_button(
                            ui,
                            28.0,
                            theme::BG_ELEVATED,
                            "Attach image from clipboard (Ctrl+V) or drag & drop",
                            icons::paint_paperclip,
                            theme::TEXT_MUTED,
                            theme::TEXT_PRIMARY,
                        )
                        .clicked()
                        {
                            if !app.paste_image_from_clipboard() {
                                app.status_text = "No image in clipboard".to_string();
                            }
                        }

                        // Auto-growing multiline input: Enter sends, Shift+Enter or Alt+Enter inserts newline
                        let enter_send = ui.input(|i| {
                            i.key_pressed(Key::Enter) && !i.modifiers.shift && !i.modifiers.alt
                        });
                        let desired_rows = app.composer.lines().count().clamp(1, 6);
                        let input_w = (ui.available_width() - 42.0).max(80.0);

                        let should_send = has_focus && enter_send && app.modal.is_none();
                        if should_send {
                            ui.input_mut(|i| {
                                i.consume_key(egui::Modifiers::NONE, Key::Enter);
                            });
                        }

                        let hint = if app.active_session.is_some() {
                            "Message agent... (Enter send · Shift+Enter newline · Esc normal mode)"
                                .to_string()
                        } else {
                            let cwd = app.active_cwd();
                            let folder = std::path::Path::new(&cwd)
                                .file_name()
                                .and_then(|n| n.to_str())
                                .filter(|n| !n.is_empty())
                                .unwrap_or(&cwd);
                            format!(
                                "Message {} in {}... (Enter to start chat · Shift+Enter newline)",
                                app.home_agent.label(),
                                folder
                            )
                        };
                        let resp = ui.add_sized(
                            Vec2::new(input_w, (desired_rows as f32) * 20.0 + 8.0),
                            TextEdit::multiline(&mut app.composer)
                                .id(composer_id)
                                .frame(false)
                                .hint_text(hint)
                                .desired_rows(desired_rows),
                        );
                        if app.focus_composer {
                            resp.request_focus();
                            app.focus_composer = false;
                        }
                        if app.unfocus_composer {
                            resp.surrender_focus();
                            app.unfocus_composer = false;
                        }

                        if should_send && !is_running && !app.opening_session {
                            app.send_composer();
                        }

                        // Circular vector Send / Stop button (Helm APK style: white glyph on terracotta/red circle)
                        let (btn_rect, btn_resp) =
                            ui.allocate_exact_size(Vec2::splat(34.0), Sense::click());
                        if is_running {
                            if btn_resp.hovered() {
                                ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
                            }
                            let p = ui.painter();
                            p.circle_filled(btn_rect.center(), 16.0, theme::RED);
                            icons::paint_stop_square(
                                p,
                                btn_rect.shrink(9.0),
                                Color32::WHITE,
                            );
                            if btn_resp.on_hover_text("Stop turn (x)").clicked() {
                                app.cancel_active_turn();
                            }
                        } else {
                            let can_send = !app.opening_session
                                && (!app.composer.trim().is_empty()
                                    || !app.pending_images.is_empty());
                            if can_send && btn_resp.hovered() {
                                ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
                            }
                            let p = ui.painter();
                            p.circle_filled(
                                btn_rect.center(),
                                16.0,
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
                                    Color32::WHITE
                                } else {
                                    theme::TEXT_DIM
                                },
                            );
                            if can_send && btn_resp.on_hover_text("Send (Enter)").clicked() {
                                app.send_composer();
                            }
                        }
                    });
                });
        },
        );
    });
}

fn draw_status_bar(app: &mut HelmApp, ui: &mut Ui) {
    ui.horizontal_centered(|ui| {
        ui.spacing_mut().item_spacing.x = 8.0;

        let dot_color = if app.daemon_online {
            theme::EMERALD
        } else {
            theme::RED
        };
        icons::draw_icon(ui, 8.0, dot_color, icons::paint_dot);
        ui.label(
            RichText::new(&app.status_text)
                .size(11.2)
                .color(theme::TEXT_MUTED),
        );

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
                        egui::Button::new(RichText::new(txt).size(11.0).color(theme::TEXT_DIM))
                            .frame(false),
                    )
                    .on_hover_text("System & Energy Monitor (s)");
                if r.hovered() {
                    ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
                }
                if r.clicked() {
                    app.fetch_system();
                    app.modal = Some(Modal::SystemDetail);
                }
            }

            let help_r = ui
                .add(
                    egui::Button::new(RichText::new("? Keys").size(11.0).color(theme::TEXT_DIM))
                        .frame(false),
                )
                .on_hover_text("LazyHelm Keybindings (?)");
            if help_r.hovered() {
                ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
            }
            if help_r.clicked() {
                app.modal = Some(Modal::Help);
            }

            // Global Subscriptions Quota Quick Strip (5h/7d for all plans; clickable -> QuotaDetail)
            if let Some(ref q) = app.quota {
                let fmt = |v: Option<f64>| {
                    v.map(|x| format!("{x:.0}%"))
                        .unwrap_or_else(|| "--".into())
                };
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
                    .on_hover_text("5h / 7d remaining — click for full breakdown (u)");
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

fn draw_modal_backdrop(ctx: &egui::Context) -> bool {
    let screen = ctx.screen_rect();
    let resp = egui::Area::new(egui::Id::new("modal_backdrop"))
        .order(egui::Order::Middle)
        .fixed_pos(screen.min)
        .show(ctx, |ui| {
            let (rect, resp) = ui.allocate_exact_size(screen.size(), Sense::click());
            ui.painter().rect_filled(rect, CornerRadius::ZERO, theme::BACKDROP);
            resp
        })
        .inner;
    resp.clicked()
}

fn modal_frame() -> egui::Frame {
    egui::Frame::new()
        .fill(theme::BG_SURFACE)
        .stroke(Stroke::new(1.0_f32, theme::BORDER_STRONG))
        .corner_radius(CornerRadius::same(14))
        .shadow(theme::modal_shadow())
        .inner_margin(Margin::same(20))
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

fn draw_modals(app: &mut HelmApp, ctx: &egui::Context) {
    let Some(modal) = app.modal.clone() else {
        return;
    };

    let backdrop_clicked = draw_modal_backdrop(ctx);

    match modal {
        Modal::NewChat(mut m) => {
            let mut close = backdrop_clicked;
            let mut open_ext_agent: Option<AgentType> = None;
            let mut start_session: Option<(AgentType, String, ClaudePermissionMode)> = None;

            egui::Window::new("new_chat_modal")
                .title_bar(false)
                .collapsible(false)
                .resizable(false)
                .order(egui::Order::Foreground)
                .anchor(egui::Align2::CENTER_CENTER, [0.0, 0.0])
                .default_width(490.0)
                .min_width(490.0)
                .max_width(490.0)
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

                    // Agent Segmented Cards
                    ui.columns(2, |cols| {
                        for (idx, (ag, name, desc, accent, bg)) in [
                            (
                                AgentType::Agy,
                                "agy",
                                "Antigravity CLI",
                                theme::AGY,
                                theme::AGY_BG,
                            ),
                            (
                                AgentType::Claude,
                                "claude",
                                "Claude Code",
                                theme::CLAUDE,
                                theme::CLAUDE_BG,
                            ),
                        ]
                        .into_iter()
                        .enumerate()
                        {
                            let sel = m.agent == ag;
                            let resp = egui::Frame::new()
                                .fill(if sel { bg } else { theme::BG_BASE })
                                .stroke(Stroke::new(
                                    if sel { 1.5_f32 } else { 1.0_f32 },
                                    if sel { accent } else { theme::BORDER },
                                ))
                                .corner_radius(CornerRadius::same(10))
                                .inner_margin(Margin::symmetric(12, 9))
                                .show(&mut cols[idx], |ui| {
                                    ui.set_width(ui.available_width());
                                    ui.horizontal(|ui| {
                                        ui.spacing_mut().item_spacing.x = 7.0;
                                        icons::draw_icon(
                                            ui,
                                            9.0,
                                            if sel { accent } else { theme::TEXT_DIM },
                                            icons::paint_dot,
                                        );
                                        ui.label(
                                            RichText::new(name)
                                                .size(13.5)
                                                .strong()
                                                .color(if sel {
                                                    accent
                                                } else {
                                                    theme::TEXT_BODY
                                                }),
                                        );
                                    });
                                    ui.label(
                                        RichText::new(desc).size(11.0).color(theme::TEXT_DIM),
                                    );
                                    if let Some(ref q) = app.quota {
                                        let fmt = |v: Option<f64>| {
                                            v.map(|x| format!("{x:.0}%"))
                                                .unwrap_or_else(|| "--".into())
                                        };
                                        ui.add_space(4.0);
                                        match ag {
                                            AgentType::Agy => {
                                                ui.horizontal(|ui| {
                                                    ui.spacing_mut().item_spacing.x = 4.0;
                                                    ui.label(
                                                        RichText::new("Gemini")
                                                            .size(10.5)
                                                            .color(theme::TEXT_MUTED),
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
                                                if let Some(ref sec) = q.agy.secondary {
                                                    ui.horizontal(|ui| {
                                                        ui.spacing_mut().item_spacing.x = 4.0;
                                                        ui.label(
                                                            RichText::new("Claude (Pro)")
                                                                .size(10.5)
                                                                .color(theme::TEXT_MUTED),
                                                        );
                                                        ui.label(
                                                            RichText::new(format!(
                                                                "{} / {}",
                                                                fmt(sec.five_hour_remaining),
                                                                fmt(sec.weekly_remaining)
                                                            ))
                                                            .size(10.5)
                                                            .strong()
                                                            .color(theme::quota_color(
                                                                sec.five_hour_remaining,
                                                            )),
                                                        );
                                                    });
                                                }
                                            }
                                            AgentType::Claude => {
                                                ui.horizontal(|ui| {
                                                    ui.spacing_mut().item_spacing.x = 4.0;
                                                    ui.label(
                                                        RichText::new("5h / 7d")
                                                            .size(10.5)
                                                            .color(theme::TEXT_MUTED),
                                                    );
                                                    ui.label(
                                                        RichText::new(format!(
                                                            "{} / {}",
                                                            fmt(q.claude.five_hour_remaining),
                                                            fmt(q.claude.weekly_remaining)
                                                        ))
                                                        .size(10.5)
                                                        .strong()
                                                        .color(theme::quota_color(
                                                            q.claude.five_hour_remaining,
                                                        )),
                                                    );
                                                });
                                            }
                                        }
                                    }
                                })
                                .response
                                .interact(Sense::click());
                            if resp.hovered() {
                                cols[idx].ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
                            }
                            if resp.clicked() {
                                m.agent = ag;
                            }
                        }
                    });

                    // Claude Permission Pills
                    if m.agent == AgentType::Claude {
                        ui.add_space(10.0);
                        ui.horizontal(|ui| {
                            ui.label(
                                RichText::new("Permission")
                                    .size(11.5)
                                    .color(theme::TEXT_DIM),
                            );
                            ui.add_space(4.0);
                            for (idx, perm) in ClaudePermissionMode::ALL.iter().enumerate() {
                                let sel = m.permission_idx == idx;
                                let resp = egui::Frame::new()
                                    .fill(if sel {
                                        theme::ACCENT
                                    } else {
                                        theme::BG_BASE
                                    })
                                    .stroke(if sel {
                                        Stroke::NONE
                                    } else {
                                        Stroke::new(1.0_f32, theme::BORDER)
                                    })
                                    .corner_radius(CornerRadius::same(255))
                                    .inner_margin(Margin::symmetric(12, 4))
                                    .show(ui, |ui| {
                                        ui.label(
                                            RichText::new(perm.label())
                                                .size(11.5)
                                                .strong()
                                                .color(if sel {
                                                    Color32::WHITE
                                                } else {
                                                    theme::TEXT_MUTED
                                                }),
                                        );
                                    })
                                    .response
                                    .interact(Sense::click());
                                if resp.hovered() {
                                    ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
                                }
                                if resp.clicked() {
                                    m.permission_idx = idx;
                                }
                            }
                        });
                    }

                    // Credit-saving preset & quick options (both agy & claude)
                    ui.add_space(10.0);
                    let mut open_ext_from_modal = false;
                    draw_launch_options_bar(ui, &mut app.launch_opts, &mut open_ext_from_modal);
                    if open_ext_from_modal {
                        open_ext_agent = Some(m.agent);
                    }

                    ui.add_space(12.0);

                    let filtered: Vec<_> =
                        app.filtered_projects(&m.query).into_iter().cloned().collect();

                    // Project Search Box
                    let search_id = ui.make_persistent_id("new_chat_search");
                    let search_focused = ui.memory(|mem| mem.has_focus(search_id));
                    egui::Frame::new()
                        .fill(theme::BG_BASE)
                        .stroke(Stroke::new(
                            1.0_f32,
                            if search_focused {
                                theme::ACCENT
                            } else {
                                theme::BORDER
                            },
                        ))
                        .corner_radius(CornerRadius::same(9))
                        .inner_margin(Margin::symmetric(10, 7))
                        .show(ui, |ui| {
                            ui.horizontal(|ui| {
                                ui.spacing_mut().item_spacing.x = 7.0;
                                icons::draw_icon(ui, 13.0, theme::TEXT_DIM, icons::paint_search);
                                let w = (ui.available_width() - 52.0).max(80.0);
                                let resp = ui.add_sized(
                                    vec2(w, 18.0),
                                    TextEdit::singleline(&mut m.query)
                                        .id(search_id)
                                        .frame(false)
                                        .hint_text("Filter projects..."),
                                );
                                if m.focus_search {
                                    resp.request_focus();
                                    m.focus_search = false;
                                }
                                if resp.changed() {
                                    m.project_idx = 0;
                                }
                                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                                    ui.label(
                                        RichText::new(format!(
                                            "{}/{}",
                                            filtered.len(),
                                            app.projects.len()
                                        ))
                                        .size(11.0)
                                        .color(theme::TEXT_DIM),
                                    );
                                });
                            });
                        });

                    // Keyboard handling inside NewChat modal (LazyHelm parity!)
                    let mut moved_selection = false;
                    ui.input(|i| {
                        if i.key_pressed(Key::Escape) {
                            if !m.query.is_empty() {
                                m.query.clear();
                                m.project_idx = 0;
                            } else {
                                close = true;
                            }
                        }
                        if i.key_pressed(Key::Tab) {
                            m.agent = match m.agent {
                                AgentType::Agy => AgentType::Claude,
                                AgentType::Claude => AgentType::Agy,
                            };
                        }
                        if i.key_pressed(Key::ArrowDown)
                            || (i.modifiers.ctrl && (i.key_pressed(Key::J) || i.key_pressed(Key::N)))
                            || (!search_focused && i.key_pressed(Key::J))
                        {
                            if !filtered.is_empty() {
                                m.project_idx = (m.project_idx + 1).min(filtered.len() - 1);
                                moved_selection = true;
                            }
                        }
                        if i.key_pressed(Key::ArrowUp)
                            || (i.modifiers.ctrl && (i.key_pressed(Key::K) || i.key_pressed(Key::P)))
                            || (!search_focused && i.key_pressed(Key::K))
                        {
                            m.project_idx = m.project_idx.saturating_sub(1);
                            moved_selection = true;
                        }
                        if !search_focused && i.key_pressed(Key::P) {
                            m.permission_idx =
                                (m.permission_idx + 1) % ClaudePermissionMode::ALL.len();
                        }
                        if !search_focused && (i.key_pressed(Key::H) || i.key_pressed(Key::L)) {
                            m.agent = match m.agent {
                                AgentType::Agy => AgentType::Claude,
                                AgentType::Claude => AgentType::Agy,
                            };
                        }
                        if i.key_pressed(Key::Enter) {
                            if let Some(p) = filtered.get(m.project_idx).or_else(|| filtered.first())
                            {
                                start_session = Some((
                                    m.agent,
                                    p.path.clone(),
                                    ClaudePermissionMode::ALL[m.permission_idx],
                                ));
                            }
                        }
                    });

                    ui.add_space(10.0);

                    // Scrollable Project List
                    ScrollArea::vertical()
                        .id_salt("new_chat_projects")
                        .max_height(250.0)
                        .auto_shrink([false, false])
                        .show(ui, |ui| {
                            if filtered.is_empty() {
                                ui.add_space(20.0);
                                ui.vertical_centered(|ui| {
                                    ui.label(
                                        RichText::new("No matching projects")
                                            .size(12.5)
                                            .color(theme::TEXT_DIM),
                                    );
                                });
                            }
                            for (idx, p) in filtered.iter().enumerate() {
                                let sel = idx == m.project_idx;
                                let row_frame = egui::Frame::new()
                                    .fill(if sel {
                                        theme::BG_ELEVATED
                                    } else {
                                        Color32::TRANSPARENT
                                    })
                                    .corner_radius(CornerRadius::same(8))
                                    .inner_margin(Margin::symmetric(10, 7))
                                    .show(ui, |ui| {
                                        ui.set_width(ui.available_width());
                                        ui.horizontal(|ui| {
                                            ui.spacing_mut().item_spacing.x = 9.0;
                                            icons::draw_icon(
                                                ui,
                                                15.0,
                                                if sel { theme::ACCENT } else { theme::TEXT_DIM },
                                                icons::paint_folder,
                                            );
                                            ui.vertical(|ui| {
                                                ui.spacing_mut().item_spacing.y = 1.0;
                                                ui.label(
                                                    RichText::new(&p.name)
                                                        .size(13.0)
                                                        .strong()
                                                        .color(if sel {
                                                            theme::TEXT_PRIMARY
                                                        } else {
                                                            theme::TEXT_BODY
                                                        }),
                                                );
                                                ui.add(
                                                    egui::Label::new(
                                                        RichText::new(shorten_home(&p.path))
                                                            .size(11.0)
                                                            .color(theme::TEXT_DIM),
                                                    )
                                                    .truncate(),
                                                );
                                            });
                                        });
                                    });

                                if sel {
                                    let r = row_frame.response.rect;
                                    let bar = egui::Rect::from_min_max(
                                        pos2(r.left() + 1.0, r.top() + 6.0),
                                        pos2(r.left() + 3.5, r.bottom() - 6.0),
                                    );
                                    ui.painter().rect_filled(
                                        bar,
                                        CornerRadius::same(2),
                                        theme::ACCENT,
                                    );
                                }

                                let resp = row_frame.response.interact(Sense::click());
                                if resp.hovered() {
                                    ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
                                    m.project_idx = idx;
                                }
                                if sel && moved_selection {
                                    resp.scroll_to_me(Some(Align::Center));
                                }
                                if resp.clicked() {
                                    start_session = Some((
                                        m.agent,
                                        p.path.clone(),
                                        ClaudePermissionMode::ALL[m.permission_idx],
                                    ));
                                }
                            }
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
                            let can_start = !filtered.is_empty();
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
                                .corner_radius(CornerRadius::same(255))
                                .inner_margin(Margin::symmetric(16, 7))
                                .show(ui, |ui| {
                                    ui.label(
                                        RichText::new("Start Chat")
                                            .size(12.5)
                                            .strong()
                                            .color(if can_start {
                                                Color32::WHITE
                                            } else {
                                                theme::TEXT_DIM
                                            }),
                                    );
                                })
                                .response
                                .interact(Sense::click());
                            ui.ctx().data_mut(|d| d.insert_temp(cta_id, cta.rect));
                            if can_start && cta.hovered() {
                                ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
                            }
                            if can_start && cta.clicked() {
                                if let Some(p) =
                                    filtered.get(m.project_idx).or_else(|| filtered.first())
                                {
                                    start_session = Some((
                                        m.agent,
                                        p.path.clone(),
                                        ClaudePermissionMode::ALL[m.permission_idx],
                                    ));
                                }
                            }
                        });
                    });
                });

            if let Some((agent, cwd, perm)) = start_session {
                app.modal = None;
                app.create_new_session(agent, cwd, Some(perm));
            } else if let Some(ag) = open_ext_agent {
                app.open_extensions_modal(ag);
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
                    egui::Frame::new()
                        .fill(theme::BG_BASE)
                        .stroke(Stroke::new(1.0_f32, theme::ACCENT))
                        .corner_radius(CornerRadius::same(9))
                        .inner_margin(Margin::symmetric(10, 7))
                        .show(ui, |ui| {
                            ui.horizontal(|ui| {
                                ui.spacing_mut().item_spacing.x = 7.0;
                                icons::draw_icon(ui, 14.0, theme::ACCENT, icons::paint_search);
                                let resp = ui.add(
                                    TextEdit::singleline(&mut p.query)
                                        .frame(false)
                                        .desired_width(f32::INFINITY)
                                        .hint_text("Jump to conversation or start new chat in project..."),
                                );
                                if p.focus_input {
                                    resp.request_focus();
                                    p.focus_input = false;
                                }
                                if resp.changed() {
                                    p.selected = 0;
                                }
                            });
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
                        })
                        .take(8)
                        .cloned()
                        .collect();
                    let projs: Vec<_> = app
                        .filtered_projects(&p.query)
                        .into_iter()
                        .take(6)
                        .cloned()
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
                                new_proj = Some(pr.path.clone());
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
                                    .fill(if sel {
                                        theme::BG_ELEVATED
                                    } else {
                                        Color32::TRANSPARENT
                                    })
                                    .corner_radius(CornerRadius::same(7))
                                    .inner_margin(Margin::symmetric(10, 6))
                                    .show(ui, |ui| {
                                        ui.set_width(ui.available_width());
                                        ui.horizontal(|ui| {
                                            ui.label(
                                                RichText::new(c.agent.label())
                                                    .size(11.0)
                                                    .strong()
                                                    .color(if c.agent == AgentType::Agy {
                                                        theme::AGY
                                                    } else {
                                                        theme::CLAUDE
                                                    }),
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
                                    .fill(if sel {
                                        theme::BG_ELEVATED
                                    } else {
                                        Color32::TRANSPARENT
                                    })
                                    .corner_radius(CornerRadius::same(7))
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
                                                RichText::new(&pr.name).color(theme::TEXT_PRIMARY),
                                            );
                                            ui.add(
                                                egui::Label::new(
                                                    RichText::new(shorten_home(&pr.path))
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
                                    new_proj = Some(pr.path.clone());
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
        Modal::ModelPicker(mut picker) => {
            let mut close = backdrop_clicked;
            let mut chosen: Option<String> = None;
            let current_model = app
                .active_session
                .as_ref()
                .and_then(|s| s.model.clone());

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
                            RichText::new("Select Model")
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
                        if !picker.models.is_empty() {
                            if i.key_pressed(Key::ArrowDown) || i.key_pressed(Key::J) {
                                picker.selected = (picker.selected + 1).min(picker.models.len() - 1);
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
                                picker.selected = picker.models.len() - 1;
                                moved = true;
                            }
                            if i.key_pressed(Key::Enter) {
                                if let Some(opt) = picker.models.get(picker.selected) {
                                    chosen = Some(opt.value.clone());
                                }
                            }
                        }
                    });

                    if picker.loading {
                        ui.horizontal(|ui| {
                            ui.spinner();
                            ui.label(
                                RichText::new("Loading models...").color(theme::TEXT_MUTED),
                            );
                        });
                    } else if let Some(ref err) = picker.error {
                        ui.label(RichText::new(err).color(theme::RED));
                    } else {
                        ScrollArea::vertical().max_height(320.0).show(ui, |ui| {
                            for (idx, opt) in picker.models.iter().enumerate() {
                                let is_cur =
                                    current_model.as_deref() == Some(opt.value.as_str());
                                let is_sel = idx == picker.selected;
                                let resp = egui::Frame::new()
                                    .fill(if is_sel {
                                        theme::BG_ELEVATED
                                    } else {
                                        Color32::TRANSPARENT
                                    })
                                    .stroke(if is_cur {
                                        Stroke::new(1.0_f32, theme::ACCENT)
                                    } else {
                                        Stroke::NONE
                                    })
                                    .corner_radius(CornerRadius::same(8))
                                    .inner_margin(Margin::symmetric(10, 8))
                                    .show(ui, |ui| {
                                        ui.set_width(ui.available_width());
                                        ui.horizontal(|ui| {
                                            ui.label(
                                                RichText::new(&opt.label)
                                                    .strong()
                                                    .color(theme::TEXT_PRIMARY),
                                            );
                                            if !opt.group.is_empty() {
                                                egui::Frame::new()
                                                    .fill(theme::CLAUDE_BG)
                                                    .corner_radius(CornerRadius::same(4))
                                                    .inner_margin(Margin::symmetric(5, 1))
                                                    .show(ui, |ui| {
                                                        ui.label(
                                                            RichText::new(&opt.group)
                                                                .size(10.5)
                                                                .color(theme::CLAUDE),
                                                        );
                                                    });
                                            }
                                            if is_cur {
                                                ui.with_layout(
                                                    Layout::right_to_left(Align::Center),
                                                    |ui| {
                                                        icons::draw_icon(
                                                            ui,
                                                            13.0,
                                                            theme::EMERALD,
                                                            icons::paint_check,
                                                        );
                                                    },
                                                );
                                            }
                                        });
                                        if let Some(ref d) = opt.description {
                                            ui.label(
                                                RichText::new(d)
                                                    .size(11.5)
                                                    .color(theme::TEXT_DIM),
                                            );
                                        }
                                    })
                                    .response
                                    .interact(Sense::click());
                                if resp.hovered() {
                                    ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
                                    picker.selected = idx;
                                }
                                if is_sel && moved {
                                    resp.scroll_to_me(Some(Align::Center));
                                }
                                if resp.clicked() {
                                    chosen = Some(opt.value.clone());
                                }
                            }
                        });
                    }
                });

            if let Some(model) = chosen {
                app.modal = None;
                app.apply_model(model);
            } else if close {
                app.modal = None;
            } else {
                app.modal = Some(Modal::ModelPicker(picker));
            }
        }
        Modal::Extensions(mut ext) => {
            let mut close = backdrop_clicked || ctx.input(|i| i.key_pressed(Key::Escape));
            let mut pending_toggle: Option<(AgentType, &'static str, String, bool)> = None;
            let mut pending_session_update: Option<UpdateSessionRequest> = None;
            let mut switch_agent: Option<AgentType> = None;

            egui::Window::new("extensions_modal")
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
                    // Header
                    ui.horizontal(|ui| {
                        ui.label(
                            RichText::new("Credit Saver · MCP, Skills & Plugins")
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

                    // Agent tabs (agy / claude)
                    ui.horizontal(|ui| {
                        ui.spacing_mut().item_spacing.x = 6.0;
                        for (ag, label, accent, bg) in [
                            (AgentType::Agy, "agy", theme::AGY, theme::AGY_BG),
                            (AgentType::Claude, "claude", theme::CLAUDE, theme::CLAUDE_BG),
                        ] {
                            let sel = ext.agent == ag;
                            let resp = egui::Frame::new()
                                .fill(if sel { bg } else { theme::BG_BASE })
                                .stroke(Stroke::new(
                                    1.0_f32,
                                    if sel { accent } else { theme::BORDER },
                                ))
                                .corner_radius(CornerRadius::same(255))
                                .inner_margin(Margin::symmetric(14, 4))
                                .show(ui, |ui| {
                                    ui.label(
                                        RichText::new(label)
                                            .size(12.0)
                                            .strong()
                                            .color(if sel { accent } else { theme::TEXT_MUTED }),
                                    );
                                })
                                .response
                                .interact(Sense::click());
                            if resp.hovered() {
                                ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
                            }
                            if resp.clicked() && !sel {
                                switch_agent = Some(ag);
                            }
                        }
                    });

                    if let Some(ref err) = ext.error {
                        ui.add_space(6.0);
                        ui.label(RichText::new(err).size(11.5).color(theme::RED));
                    }

                    ui.add_space(10.0);

                    // Determine whether we are editing the active session or next-launch defaults
                    let editing_active = app
                        .active_session
                        .as_ref()
                        .map(|s| s.agent == ext.agent)
                        .unwrap_or(false);

                    let ext_data = app.extensions_for(ext.agent).cloned();

                    ScrollArea::vertical()
                        .id_salt("extensions_modal_scroll")
                        .max_height(460.0)
                        .show(ui, |ui| {
                            // 1) Session Options (applies to current session or next new chat)
                            egui::Frame::new()
                                .fill(theme::BG_BASE)
                                .stroke(Stroke::new(1.0_f32, theme::BORDER))
                                .corner_radius(CornerRadius::same(10))
                                .inner_margin(Margin::same(12))
                                .show(ui, |ui| {
                                    ui.set_width(ui.available_width());
                                    ui.label(
                                        RichText::new(if editing_active {
                                            "Current Session Overrides (applies on next message)"
                                        } else {
                                            "Next New Chat Options"
                                        })
                                        .size(12.0)
                                        .strong()
                                        .color(theme::TEXT_PRIMARY),
                                    );
                                    ui.add_space(8.0);

                                    if editing_active {
                                        let s = app.active_session.as_ref().unwrap().clone();
                                        // Presets
                                        ui.horizontal(|ui| {
                                            ui.label(
                                                RichText::new("Preset")
                                                    .size(11.5)
                                                    .color(theme::TEXT_DIM),
                                            );
                                            if pill_button(ui, "Full", false) {
                                                pending_session_update = Some(UpdateSessionRequest {
                                                    effort: Some(None),
                                                    disable_skills: Some(false),
                                                    safe_mode: Some(false),
                                                    enabled_mcps: Some(None),
                                                    ..Default::default()
                                                });
                                            }
                                            if pill_button(ui, "Lite (Risparmio)", false) {
                                                pending_session_update = Some(UpdateSessionRequest {
                                                    effort: Some(Some(EffortLevel::Low)),
                                                    disable_skills: Some(true),
                                                    safe_mode: Some(false),
                                                    enabled_mcps: Some(Some(Vec::new())),
                                                    ..Default::default()
                                                });
                                            }
                                        });
                                        ui.add_space(6.0);
                                        // Effort pills
                                        ui.horizontal(|ui| {
                                            ui.label(
                                                RichText::new("Effort")
                                                    .size(11.5)
                                                    .color(theme::TEXT_DIM),
                                            );
                                            for (lvl, lbl) in [
                                                (None, "Auto"),
                                                (Some(EffortLevel::Low), "Low"),
                                                (Some(EffortLevel::Medium), "Med"),
                                                (Some(EffortLevel::High), "High"),
                                            ] {
                                                if pill_button(ui, lbl, s.effort == lvl) {
                                                    pending_session_update =
                                                        Some(UpdateSessionRequest {
                                                            effort: Some(lvl),
                                                            ..Default::default()
                                                        });
                                                }
                                            }
                                        });
                                        ui.add_space(6.0);
                                        ui.horizontal(|ui| {
                                            let mut ds = s.disable_skills;
                                            if ui
                                                .checkbox(&mut ds, "Disable skills")
                                                .changed()
                                            {
                                                pending_session_update =
                                                    Some(UpdateSessionRequest {
                                                        disable_skills: Some(ds),
                                                        ..Default::default()
                                                    });
                                            }
                                            let mut sm = s.safe_mode;
                                            if ui.checkbox(&mut sm, "Safe mode").changed() {
                                                pending_session_update =
                                                    Some(UpdateSessionRequest {
                                                        safe_mode: Some(sm),
                                                        ..Default::default()
                                                    });
                                            }
                                        });
                                        ui.add_space(6.0);
                                        ui.horizontal(|ui| {
                                            ui.label(
                                                RichText::new("Session MCPs")
                                                    .size(11.5)
                                                    .color(theme::TEXT_DIM),
                                            );
                                            if pill_button(
                                                ui,
                                                "Global default",
                                                s.enabled_mcps.is_none(),
                                            ) {
                                                pending_session_update =
                                                    Some(UpdateSessionRequest {
                                                        enabled_mcps: Some(None),
                                                        ..Default::default()
                                                    });
                                            }
                                            if pill_button(
                                                ui,
                                                "None (0)",
                                                matches!(s.enabled_mcps.as_deref(), Some([])),
                                            ) {
                                                pending_session_update =
                                                    Some(UpdateSessionRequest {
                                                        enabled_mcps: Some(Some(Vec::new())),
                                                        ..Default::default()
                                                    });
                                            }
                                        });
                                        if let Some(ref data) = ext_data
                                            && !data.mcps.is_empty()
                                        {
                                            ui.add_space(6.0);
                                            ui.horizontal_wrapped(|ui| {
                                                for mcp in &data.mcps {
                                                    let mut checked = match &s.enabled_mcps {
                                                        None => mcp.enabled,
                                                        Some(list) => list.contains(&mcp.id),
                                                    };
                                                    if ui.checkbox(&mut checked, &mcp.name).changed()
                                                    {
                                                        let mut next: Vec<String> =
                                                            match &s.enabled_mcps {
                                                                Some(list) => list.clone(),
                                                                None => data
                                                                    .mcps
                                                                    .iter()
                                                                    .filter(|m| m.enabled)
                                                                    .map(|m| m.id.clone())
                                                                    .collect(),
                                                            };
                                                        if checked {
                                                            if !next.contains(&mcp.id) {
                                                                next.push(mcp.id.clone());
                                                            }
                                                        } else {
                                                            next.retain(|x| x != &mcp.id);
                                                        }
                                                        pending_session_update =
                                                            Some(UpdateSessionRequest {
                                                                enabled_mcps: Some(Some(next)),
                                                                ..Default::default()
                                                            });
                                                    }
                                                }
                                            });
                                        }
                                    } else {
                                        // Editing launch_opts for next new chat
                                        ui.horizontal(|ui| {
                                            ui.label(
                                                RichText::new("Preset")
                                                    .size(11.5)
                                                    .color(theme::TEXT_DIM),
                                            );
                                            for p in [LaunchPreset::Full, LaunchPreset::Lite] {
                                                if pill_button(
                                                    ui,
                                                    p.label(),
                                                    app.launch_opts.preset == p,
                                                ) {
                                                    app.launch_opts.apply_preset(p);
                                                }
                                            }
                                        });
                                        ui.add_space(6.0);
                                        ui.horizontal(|ui| {
                                            ui.label(
                                                RichText::new("Effort")
                                                    .size(11.5)
                                                    .color(theme::TEXT_DIM),
                                            );
                                            for (lvl, lbl) in [
                                                (None, "Auto"),
                                                (Some(EffortLevel::Low), "Low"),
                                                (Some(EffortLevel::Medium), "Med"),
                                                (Some(EffortLevel::High), "High"),
                                            ] {
                                                if pill_button(
                                                    ui,
                                                    lbl,
                                                    app.launch_opts.effort == lvl,
                                                ) {
                                                    app.launch_opts.effort = lvl;
                                                    app.launch_opts.preset = LaunchPreset::Custom;
                                                }
                                            }
                                        });
                                        ui.add_space(6.0);
                                        ui.horizontal(|ui| {
                                            if ui
                                                .checkbox(
                                                    &mut app.launch_opts.disable_skills,
                                                    "Disable skills",
                                                )
                                                .changed()
                                            {
                                                app.launch_opts.preset = LaunchPreset::Custom;
                                            }
                                            if ui
                                                .checkbox(
                                                    &mut app.launch_opts.safe_mode,
                                                    "Safe mode",
                                                )
                                                .changed()
                                            {
                                                app.launch_opts.preset = LaunchPreset::Custom;
                                            }
                                        });
                                        ui.add_space(6.0);
                                        ui.horizontal(|ui| {
                                            ui.label(
                                                RichText::new("Session MCPs")
                                                    .size(11.5)
                                                    .color(theme::TEXT_DIM),
                                            );
                                            if pill_button(
                                                ui,
                                                "Global default",
                                                app.launch_opts.mcp_mode
                                                    == McpSelectionMode::Default,
                                            ) {
                                                app.launch_opts.mcp_mode =
                                                    McpSelectionMode::Default;
                                                app.launch_opts.preset = LaunchPreset::Custom;
                                            }
                                            if pill_button(
                                                ui,
                                                "None (0)",
                                                app.launch_opts.mcp_mode == McpSelectionMode::None,
                                            ) {
                                                app.launch_opts.mcp_mode = McpSelectionMode::None;
                                                app.launch_opts.preset = LaunchPreset::Custom;
                                            }
                                        });
                                        if let Some(ref data) = ext_data
                                            && !data.mcps.is_empty()
                                        {
                                            ui.add_space(6.0);
                                            ui.horizontal_wrapped(|ui| {
                                                for mcp in &data.mcps {
                                                    let mut checked = match &app.launch_opts.mcp_mode
                                                    {
                                                        McpSelectionMode::Default => mcp.enabled,
                                                        McpSelectionMode::None => false,
                                                        McpSelectionMode::Custom(set) => {
                                                            set.contains(&mcp.id)
                                                        }
                                                    };
                                                    if ui.checkbox(&mut checked, &mcp.name).changed()
                                                    {
                                                        let mut set: std::collections::HashSet<
                                                            String,
                                                        > = match &app.launch_opts.mcp_mode {
                                                            McpSelectionMode::Custom(s) => {
                                                                s.clone()
                                                            }
                                                            McpSelectionMode::Default => data
                                                                .mcps
                                                                .iter()
                                                                .filter(|m| m.enabled)
                                                                .map(|m| m.id.clone())
                                                                .collect(),
                                                            McpSelectionMode::None => {
                                                                std::collections::HashSet::new()
                                                            }
                                                        };
                                                        if checked {
                                                            set.insert(mcp.id.clone());
                                                        } else {
                                                            set.remove(&mcp.id);
                                                        }
                                                        app.launch_opts.mcp_mode =
                                                            McpSelectionMode::Custom(set);
                                                        app.launch_opts.preset =
                                                            LaunchPreset::Custom;
                                                    }
                                                }
                                            });
                                        }
                                    }
                                });

                            ui.add_space(10.0);

                            // 2) Global Plugins & MCPs (persisted on disk)
                            match ext_data {
                                None => {
                                    ui.label(
                                        RichText::new("Loading extensions...")
                                            .size(12.0)
                                            .color(theme::TEXT_MUTED),
                                    );
                                }
                                Some(data) => {
                                    // Plugins
                                    egui::Frame::new()
                                        .fill(theme::BG_BASE)
                                        .stroke(Stroke::new(1.0_f32, theme::BORDER))
                                        .corner_radius(CornerRadius::same(10))
                                        .inner_margin(Margin::same(12))
                                        .show(ui, |ui| {
                                            ui.set_width(ui.available_width());
                                            ui.label(
                                                RichText::new(format!(
                                                    "Global Plugins ({}) — saved on disk",
                                                    data.plugins.len()
                                                ))
                                                .size(12.0)
                                                .strong()
                                                .color(theme::TEXT_PRIMARY),
                                            );
                                            ui.add_space(6.0);
                                            if data.plugins.is_empty() {
                                                ui.label(
                                                    RichText::new("No plugins installed")
                                                        .size(11.5)
                                                        .color(theme::TEXT_DIM),
                                                );
                                            } else {
                                                for item in &data.plugins {
                                                    let busy = ext.toggling_id.as_deref()
                                                        == Some(item.id.as_str());
                                                    ui.horizontal(|ui| {
                                                        let mut en = item.enabled;
                                                        let resp = ui.add_enabled(
                                                            !busy,
                                                            egui::Checkbox::new(&mut en, &item.name),
                                                        );
                                                        if resp.changed() {
                                                            pending_toggle = Some((
                                                                ext.agent,
                                                                "plugin",
                                                                item.id.clone(),
                                                                en,
                                                            ));
                                                        }
                                                        if let Some(ref sum) = item.summary {
                                                            ui.label(
                                                                RichText::new(sum)
                                                                    .size(11.0)
                                                                    .color(theme::TEXT_DIM),
                                                            );
                                                        }
                                                    });
                                                }
                                            }
                                        });

                                    ui.add_space(10.0);

                                    // Global MCPs
                                    egui::Frame::new()
                                        .fill(theme::BG_BASE)
                                        .stroke(Stroke::new(1.0_f32, theme::BORDER))
                                        .corner_radius(CornerRadius::same(10))
                                        .inner_margin(Margin::same(12))
                                        .show(ui, |ui| {
                                            ui.set_width(ui.available_width());
                                            ui.label(
                                                RichText::new(format!(
                                                    "Global MCP Servers ({}) — saved on disk",
                                                    data.mcps.len()
                                                ))
                                                .size(12.0)
                                                .strong()
                                                .color(theme::TEXT_PRIMARY),
                                            );
                                            ui.add_space(6.0);
                                            if data.mcps.is_empty() {
                                                ui.label(
                                                    RichText::new("No MCP servers configured")
                                                        .size(11.5)
                                                        .color(theme::TEXT_DIM),
                                                );
                                            } else {
                                                ui.horizontal_wrapped(|ui| {
                                                    for item in &data.mcps {
                                                        let busy = ext.toggling_id.as_deref()
                                                            == Some(item.id.as_str());
                                                        let mut en = item.enabled;
                                                        let resp = ui.add_enabled(
                                                            !busy,
                                                            egui::Checkbox::new(
                                                                &mut en,
                                                                &item.name,
                                                            ),
                                                        );
                                                        if resp.changed() {
                                                            pending_toggle = Some((
                                                                ext.agent,
                                                                "mcp",
                                                                item.id.clone(),
                                                                en,
                                                            ));
                                                        }
                                                    }
                                                });
                                            }
                                        });
                                }
                            }
                        });
                });

            if let Some(ag) = switch_agent {
                ext.agent = ag;
                ext.error = None;
                app.fetch_extensions(ag);
            }
            if close {
                app.modal = None;
            } else {
                app.modal = Some(Modal::Extensions(ext));
            }
            if let Some(req) = pending_session_update {
                app.update_session_settings(req);
            }
            if let Some((ag, kind, id, en)) = pending_toggle {
                app.toggle_global_extension(ag, kind, id, en);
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
                            theme::AGY_BG,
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
                                theme::CLAUDE_BG,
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
                            theme::CLAUDE_BG,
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
        Modal::SystemDetail => {
            let mut close = backdrop_clicked;
            let mut do_refresh = false;

            egui::Window::new("system_detail_modal")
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
                            RichText::new("System & Energy")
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
                                "Refresh (r)",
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
                    ui.add_space(12.0);

                    if let Some(ref s) = app.system {
                        let cpu = s
                            .cpu
                            .usage_percent
                            .map(|v| format!("{v:.1}%"))
                            .unwrap_or_else(|| "n/a".into());
                        let ram_used = s.memory.used_bytes as f64 / (1024.0 * 1024.0 * 1024.0);
                        let ram_tot = s.memory.total_bytes as f64 / (1024.0 * 1024.0 * 1024.0);

                        ui.label(
                            RichText::new(format!(
                                "{}  ·  uptime {}h {}m",
                                s.hostname,
                                s.uptime_seconds / 3600,
                                (s.uptime_seconds % 3600) / 60
                            ))
                            .size(12.5)
                            .color(theme::TEXT_MUTED),
                        );
                        ui.add_space(8.0);

                        egui::Frame::new()
                            .fill(theme::BG_BASE)
                            .corner_radius(CornerRadius::same(10))
                            .inner_margin(Margin::same(12))
                            .show(ui, |ui| {
                                ui.set_width(ui.available_width());
                                ui.label(format!(
                                    "CPU: {cpu} ({} cores)  ·  Load: {:.2}, {:.2}, {:.2}",
                                    s.cpu.cores,
                                    s.cpu.load_avg[0],
                                    s.cpu.load_avg[1],
                                    s.cpu.load_avg[2]
                                ));
                                ui.label(format!(
                                    "RAM: {ram_used:.2} / {ram_tot:.2} GiB ({:.1}%)",
                                    s.memory.used_percent
                                ));
                                let cpu_t = s
                                    .temperatures
                                    .cpu_c
                                    .map(|v| format!("{v:.1}C"))
                                    .unwrap_or_else(|| "-".into());
                                let gpu_t = s
                                    .temperatures
                                    .gpu_c
                                    .map(|v| format!("{v:.1}C"))
                                    .unwrap_or_else(|| "-".into());
                                let nvme_t = s
                                    .temperatures
                                    .nvme_c
                                    .map(|v| format!("{v:.1}C"))
                                    .unwrap_or_else(|| "-".into());
                                ui.label(format!(
                                    "Temps: CPU {cpu_t}  ·  GPU {gpu_t}  ·  NVMe {nvme_t}"
                                ));
                            });

                        ui.add_space(8.0);

                        egui::Frame::new()
                            .fill(theme::BG_BASE)
                            .corner_radius(CornerRadius::same(10))
                            .inner_margin(Margin::same(12))
                            .show(ui, |ui| {
                                ui.set_width(ui.available_width());
                                ui.label(
                                    RichText::new(format!(
                                        "Power: {:.1} W  ({})",
                                        s.power.current_watts, s.power.source
                                    ))
                                    .strong()
                                    .color(theme::AMBER_SOFT),
                                );
                                ui.label(format!(
                                    "Today: {:.3} kWh  ->  EUR {:.3}  (proj EUR {:.2}/day)",
                                    s.energy.today_kwh,
                                    s.energy.today_cost_eur,
                                    s.energy.projected_day_cost_eur
                                ));
                                ui.label(format!(
                                    "Month: {:.3} kWh  ->  EUR {:.2}  (proj EUR {:.2}/mo)",
                                    s.energy.month_kwh,
                                    s.energy.month_cost_eur,
                                    s.energy.projected_month_cost_eur
                                ));
                            });
                    } else {
                        ui.label(
                            RichText::new("Loading metrics...").color(theme::TEXT_DIM),
                        );
                    }
                });

            if do_refresh {
                app.fetch_system();
            }
            if close {
                app.modal = None;
            }
        }
        Modal::Help => {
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
                            RichText::new("LazyHelm Keybindings")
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
                                ui.label(
                                    RichText::new(*desc)
                                        .size(12.2)
                                        .color(theme::TEXT_MUTED),
                                );
                            });
                        }
                        ui.add_space(10.0);
                    };

                    section(
                        ui,
                        "NAVIGATION",
                        &[
                            ("h / l  ·  Ctrl+w", "Switch panes (Sidebar / Chat / Composer)"),
                            ("Tab / Shift+Tab", "Cycle focus across panes"),
                            ("j / k  ·  Up/Down", "Move selection or scroll chat"),
                            ("Ctrl+d / Ctrl+u", "Half-page jump down / up"),
                            ("Ctrl+f / Ctrl+b", "Full-page scroll down / up"),
                            ("gg / G", "Jump to top / bottom"),
                            ("/  ·  Esc", "Filter conversations / clear search"),
                        ],
                    );

                    section(
                        ui,
                        "COMPOSER & CLIPBOARD",
                        &[
                            ("i / a / o", "Focus composer (INSERT mode)"),
                            ("Esc", "Return to NORMAL navigation mode"),
                            ("Enter / Shift+Enter", "Send message / insert newline"),
                            ("Ctrl+v / Ctrl+x", "Paste image / remove last image"),
                            ("y / Y", "Copy last reply / last code block"),
                        ],
                    );

                    section(
                        ui,
                        "ACTIONS",
                        &[
                            ("n / Ctrl+N", "New chat modal"),
                            ("Ctrl+K / Ctrl+P", "Quick command palette"),
                            ("b / Ctrl+B / Alt+E", "Toggle sidebar"),
                            ("f", "Cycle agent filter (All / agy / claude)"),
                            ("m / Ctrl+M", "Switch model"),
                            ("c", "Toggle Claude Chrome"),
                            ("t", "Toggle all thinking & tool details"),
                            ("1..9", "Send quick reply option"),
                            ("x", "Cancel running turn"),
                            ("r / Ctrl+R", "Refresh sessions, quota & system"),
                            ("u", "All subscriptions & quotas overview"),
                            ("s", "System & Energy monitor"),
                            ("q / ZZ", "Quit Helm"),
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
    badge_bg: Color32,
    five_h: Option<f64>,
    five_h_resets: Option<&str>,
    weekly: Option<f64>,
    weekly_resets: Option<&str>,
    error: Option<&str>,
) {
    egui::Frame::new()
        .fill(theme::BG_BASE)
        .stroke(Stroke::new(1.0_f32, theme::BORDER))
        .corner_radius(CornerRadius::same(10))
        .inner_margin(Margin::same(12))
        .show(ui, |ui| {
            ui.set_width(ui.available_width());
            ui.horizontal(|ui| {
                ui.spacing_mut().item_spacing.x = 7.0;
                egui::Frame::new()
                    .fill(badge_bg)
                    .corner_radius(CornerRadius::same(4))
                    .inner_margin(Margin::symmetric(6, 1))
                    .show(ui, |ui| {
                        ui.label(RichText::new(badge).size(10.0).strong().color(badge_fg));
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
    let (rect, _) = ui.allocate_exact_size(vec2(ui.available_width(), 6.0), Sense::hover());
    if ui.is_rect_visible(rect) {
        let p = ui.painter();
        p.rect_filled(rect, CornerRadius::same(3), theme::BG_ELEVATED);
        if let Some(v) = pct {
            let frac = (v as f32 / 100.0).clamp(0.0, 1.0);
            let fill_w = (rect.width() * frac).max(if frac > 0.0 { 4.0 } else { 0.0 });
            let fill_rect = egui::Rect::from_min_size(rect.min, vec2(fill_w, rect.height()));
            p.rect_filled(fill_rect, CornerRadius::same(3), color);
        }
    }
}

fn pill_button(ui: &mut Ui, label: &str, selected: bool) -> bool {
    let resp = egui::Frame::new()
        .fill(if selected {
            theme::ACCENT
        } else {
            theme::BG_SURFACE
        })
        .stroke(if selected {
            Stroke::NONE
        } else {
            Stroke::new(1.0_f32, theme::BORDER)
        })
        .corner_radius(CornerRadius::same(255))
        .inner_margin(Margin::symmetric(10, 3))
        .show(ui, |ui| {
            ui.add(
                egui::Label::new(
                    RichText::new(label)
                        .size(11.0)
                        .strong()
                        .color(if selected {
                            Color32::WHITE
                        } else {
                            theme::TEXT_MUTED
                        }),
                )
                .wrap_mode(egui::TextWrapMode::Extend)
                .selectable(false),
            );
        })
        .response
        .interact(Sense::click());
    if resp.hovered() {
        ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
    }
    resp.clicked()
}

fn draw_launch_options_bar(ui: &mut Ui, opts: &mut LaunchOptions, open_extensions: &mut bool) {
    egui::Frame::new()
        .fill(theme::BG_BASE)
        .stroke(Stroke::new(1.0_f32, theme::BORDER))
        .corner_radius(CornerRadius::same(10))
        .inner_margin(Margin::symmetric(12, 9))
        .show(ui, |ui| {
            ui.set_width(ui.available_width());
            ui.horizontal_wrapped(|ui| {
                ui.spacing_mut().item_spacing = vec2(6.0, 6.0);
                ui.add(
                    egui::Label::new(RichText::new("Mode").size(11.0).color(theme::TEXT_DIM))
                        .wrap_mode(egui::TextWrapMode::Extend)
                        .selectable(false),
                );
                if pill_button(ui, "Full", opts.preset == LaunchPreset::Full) {
                    opts.apply_preset(LaunchPreset::Full);
                }
                if pill_button(ui, "Lite", opts.preset == LaunchPreset::Lite) {
                    opts.apply_preset(LaunchPreset::Lite);
                }
                if opts.preset == LaunchPreset::Custom {
                    let _ = pill_button(ui, "Custom", true);
                }

                ui.label(RichText::new("·").size(11.0).color(theme::TEXT_DIM));

                let effort_lbl = match opts.effort {
                    Some(e) => format!("Effort: {}", e.label()),
                    None => "Effort: Auto".to_string(),
                };
                if pill_button(ui, &effort_lbl, opts.effort.is_some()) {
                    opts.effort = EffortLevel::cycle_next(opts.effort);
                    opts.preset = LaunchPreset::Custom;
                }

                let skills_lbl = if opts.disable_skills {
                    "Skills: Off"
                } else {
                    "Skills: On"
                };
                if pill_button(ui, skills_lbl, opts.disable_skills) {
                    opts.disable_skills = !opts.disable_skills;
                    opts.preset = LaunchPreset::Custom;
                }

                if pill_button(ui, "Safe", opts.safe_mode) {
                    opts.safe_mode = !opts.safe_mode;
                    opts.preset = LaunchPreset::Custom;
                }

                let mcp_lbl = format!("MCP: {}", opts.mcp_summary());
                let mcp_active = opts.mcp_mode != McpSelectionMode::Default;
                if pill_button(ui, &mcp_lbl, mcp_active) {
                    opts.mcp_mode = match opts.mcp_mode {
                        McpSelectionMode::Default => McpSelectionMode::None,
                        McpSelectionMode::None | McpSelectionMode::Custom(_) => {
                            McpSelectionMode::Default
                        }
                    };
                    opts.preset = LaunchPreset::Custom;
                }

                if pill_button(ui, "Configure...", false) {
                    *open_extensions = true;
                }
            });
        });
}
