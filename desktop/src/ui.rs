use crate::markdown::render_markdown;
use crate::protocol::{AgentType, ClaudePermissionMode, MessageRole, SessionStatus, ToolStatus};
use crate::state::{AgentFilter, HelmApp, Modal};
use crate::theme;
use egui::{
    Align, Color32, CornerRadius, Key, Layout, Margin, RichText, ScrollArea, Stroke, TextEdit, Ui,
    Vec2,
};

impl eframe::App for HelmApp {
    fn update(&mut self, ctx: &egui::Context, _frame: &mut eframe::Frame) {
        self.poll_channels();
        handle_global_shortcuts(self, ctx);
        handle_dropped_files(self, ctx);

        // 1. VS Code-style bottom Status Bar (full width)
        egui::TopBottomPanel::bottom("status_bar")
            .exact_height(26.0)
            .frame(
                egui::Frame::new()
                    .fill(theme::BG_SURFACE)
                    .stroke(Stroke::new(1.0_f32, theme::BORDER))
                    .inner_margin(Margin::symmetric(10, 3)),
            )
            .show(ctx, |ui| draw_status_bar(self, ui));

        // 2. Collapsible Left Sidebar (VS Code Explorer / Sessions)
        if self.show_sidebar {
            egui::SidePanel::left("sidebar")
                .resizable(true)
                .default_width(275.0)
                .width_range(210.0..=420.0)
                .frame(
                    egui::Frame::new()
                        .fill(theme::BG_SIDEBAR)
                        .stroke(Stroke::new(1.0_f32, theme::BORDER))
                        .inner_margin(Margin::symmetric(10, 10)),
                )
                .show(ctx, |ui| draw_sidebar(self, ui));
        }

        // 3. Main Workspace (Session Header + Chat + Optional Terminal + Composer)
        egui::CentralPanel::default()
            .frame(egui::Frame::new().fill(theme::BG_BASE))
            .show(ctx, |ui| {
                // Top session header bar
                egui::TopBottomPanel::top("session_header")
                    .exact_height(44.0)
                    .frame(
                        egui::Frame::new()
                            .fill(theme::BG_BASE)
                            .stroke(Stroke::new(1.0_f32, theme::BORDER))
                            .inner_margin(Margin::symmetric(14, 6)),
                    )
                    .show_inside(ui, |ui| draw_session_header(self, ui));

                // Bottom Composer (auto-growing, Android-styled rounded bar)
                egui::TopBottomPanel::bottom("composer_panel")
                    .frame(
                        egui::Frame::new()
                            .fill(theme::BG_BASE)
                            .inner_margin(Margin {
                                left: 16,
                                right: 16,
                                top: 6,
                                bottom: 10,
                            }),
                    )
                    .show_inside(ui, |ui| draw_composer(self, ui));

                // Optional VS Code bottom Quick Terminal drawer
                if self.show_terminal {
                    egui::TopBottomPanel::bottom("terminal_drawer")
                        .resizable(true)
                        .default_height(190.0)
                        .height_range(110.0..=420.0)
                        .frame(
                            egui::Frame::new()
                                .fill(theme::BG_CODE)
                                .stroke(Stroke::new(1.0_f32, theme::BORDER))
                                .inner_margin(Margin::symmetric(12, 8)),
                        )
                        .show_inside(ui, |ui| draw_terminal_drawer(self, ui));
                }

                // Chat message stream
                egui::CentralPanel::default()
                    .frame(
                        egui::Frame::new()
                            .fill(theme::BG_BASE)
                            .inner_margin(Margin::symmetric(16, 8)),
                    )
                    .show_inside(ui, |ui| draw_chat_messages(self, ui));
            });

        // 4. Floating Modals (New Chat, Command Palette, Model Picker, System Monitor)
        draw_modals(self, ctx);
    }
}

fn handle_global_shortcuts(app: &mut HelmApp, ctx: &egui::Context) {
    let mut toggle_sidebar = false;
    let mut open_new = false;
    let mut open_palette = false;
    let mut open_model = false;
    let mut toggle_term = false;
    let mut refresh = false;
    let mut try_paste_img = false;
    let mut escape = false;

    ctx.input(|i| {
        if i.modifiers.command && i.key_pressed(Key::B) {
            toggle_sidebar = true;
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
        if i.modifiers.command && i.key_pressed(Key::Backtick) {
            toggle_term = true;
        }
        if i.modifiers.command && i.key_pressed(Key::R) {
            refresh = true;
        }
        if i.modifiers.command && i.key_pressed(Key::V) {
            try_paste_img = true;
        }
        if i.key_pressed(Key::Escape) {
            escape = true;
        }
    });

    if escape && app.modal.is_some() {
        app.modal = None;
        return;
    }
    if toggle_sidebar {
        app.show_sidebar = !app.show_sidebar;
    }
    if open_new {
        app.open_new_chat_modal();
    }
    if open_palette {
        app.open_command_palette();
    }
    if open_model {
        app.open_model_picker();
    }
    if toggle_term {
        app.show_terminal = !app.show_terminal;
        if app.show_terminal {
            app.focus_terminal = true;
        }
    }
    if refresh {
        app.status_text = "Refreshing...".to_string();
        app.fetch_conversations();
        app.fetch_quota(true);
        app.fetch_system();
    }
    if try_paste_img && app.modal.is_none() {
        app.paste_image_from_clipboard();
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
    // Top row: Brand + New Chat button
    ui.horizontal(|ui| {
        egui::Frame::new()
            .fill(theme::ACCENT)
            .corner_radius(CornerRadius::same(6))
            .inner_margin(Margin::symmetric(8, 3))
            .show(ui, |ui| {
                ui.label(
                    RichText::new("HELM")
                        .strong()
                        .size(12.0)
                        .color(theme::BG_BASE),
                );
            });
        ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
            let new_btn = egui::Button::new(
                RichText::new("+ New")
                    .strong()
                    .size(12.5)
                    .color(theme::BG_BASE),
            )
            .fill(theme::ACCENT)
            .corner_radius(CornerRadius::same(6));
            if ui
                .add(new_btn)
                .on_hover_text("New Chat (Ctrl+N)")
                .clicked()
            {
                app.open_new_chat_modal();
            }
            if ui
                .button(RichText::new("↻").size(13.0).color(theme::TEXT_MUTED))
                .on_hover_text("Refresh (Ctrl+R)")
                .clicked()
            {
                app.fetch_conversations();
                app.fetch_quota(true);
            }
        });
    });

    ui.add_space(6.0);

    // Instant Search Input
    let search_edit = TextEdit::singleline(&mut app.sidebar_search)
        .hint_text("Search chats or projects...")
        .desired_width(f32::INFINITY)
        .margin(Margin::symmetric(8, 5));
    ui.add(search_edit);

    ui.add_space(6.0);

    // Agent filter pills
    ui.horizontal(|ui| {
        for (filter, label, active_color) in [
            (AgentFilter::All, "All", theme::ACCENT),
            (AgentFilter::Agy, "agy", theme::AGY),
            (AgentFilter::Claude, "claude", theme::CLAUDE),
        ] {
            let selected = app.agent_filter == filter;
            let btn = egui::Button::new(
                RichText::new(label)
                    .size(11.5)
                    .strong()
                    .color(if selected {
                        theme::BG_BASE
                    } else {
                        theme::TEXT_MUTED
                    }),
            )
            .fill(if selected {
                active_color
            } else {
                theme::BG_SURFACE
            })
            .stroke(Stroke::new(
                1.0,
                if selected { active_color } else { theme::BORDER },
            ))
            .corner_radius(CornerRadius::same(12));
            if ui.add(btn).clicked() {
                app.agent_filter = filter;
            }
        }
    });

    ui.add_space(6.0);
    ui.separator();
    ui.add_space(4.0);

    // Conversations list
    let active_cid = app
        .active_session
        .as_ref()
        .and_then(|s| s.conversation_id.clone());
    let filtered: Vec<_> = app.filtered_conversations().into_iter().cloned().collect();
    let mut clicked_conv = None;

    ScrollArea::vertical()
        .id_salt("sidebar_convs")
        .auto_shrink([false, false])
        .show(ui, |ui| {
            if filtered.is_empty() {
                ui.add_space(16.0);
                ui.label(
                    RichText::new("No matching conversations")
                        .size(12.5)
                        .color(theme::TEXT_DIM),
                );
            }
            for conv in &filtered {
                let is_active = active_cid.as_deref() == Some(conv.id.as_str());
                let fill = if is_active {
                    theme::BG_ELEVATED
                } else {
                    Color32::TRANSPARENT
                };
                let stroke = if is_active {
                    Stroke::new(1.0_f32, theme::ACCENT)
                } else {
                    Stroke::NONE
                };

                let resp = egui::Frame::new()
                    .fill(fill)
                    .stroke(stroke)
                    .corner_radius(CornerRadius::same(8))
                    .inner_margin(Margin::symmetric(8, 6))
                    .show(ui, |ui| {
                        ui.set_width(ui.available_width());
                        ui.horizontal(|ui| {
                            if conv.running {
                                ui.label(RichText::new("●").size(10.0).color(theme::EMERALD));
                            }
                            let (badge_fg, badge_bg) = match conv.agent {
                                AgentType::Agy => (theme::AGY, theme::AGY_BG),
                                AgentType::Claude => (theme::CLAUDE, theme::CLAUDE_BG),
                            };
                            egui::Frame::new()
                                .fill(badge_bg)
                                .corner_radius(CornerRadius::same(4))
                                .inner_margin(Margin::symmetric(5, 1))
                                .show(ui, |ui| {
                                    ui.label(
                                        RichText::new(conv.agent.label())
                                            .size(10.5)
                                            .strong()
                                            .color(badge_fg),
                                    );
                                });
                            ui.add(
                                egui::Label::new(
                                    RichText::new(&conv.title)
                                        .size(13.0)
                                        .color(if is_active {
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
                        ui.add(
                            egui::Label::new(
                                RichText::new(proj).size(11.0).color(theme::TEXT_DIM),
                            )
                            .truncate(),
                        );
                    })
                    .response
                    .interact(egui::Sense::click());

                if resp.hovered() {
                    ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
                }
                if resp.clicked() {
                    clicked_conv = Some(conv.clone());
                }
                ui.add_space(2.0);
            }
        });

    if let Some(conv) = clicked_conv {
        app.open_conversation(&conv);
    }
}

fn draw_session_header(app: &mut HelmApp, ui: &mut Ui) {
    ui.horizontal_centered(|ui| {
        if let Some(ref s) = app.active_session.clone() {
            let (badge_fg, badge_bg) = match s.agent {
                AgentType::Agy => (theme::AGY, theme::AGY_BG),
                AgentType::Claude => (theme::CLAUDE, theme::CLAUDE_BG),
            };
            egui::Frame::new()
                .fill(badge_bg)
                .corner_radius(CornerRadius::same(10))
                .inner_margin(Margin::symmetric(8, 2))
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
                // Terminal drawer toggle
                let term_btn = egui::Button::new(
                    RichText::new(">_")
                        .monospace()
                        .size(12.0)
                        .color(if app.show_terminal {
                            theme::ACCENT
                        } else {
                            theme::TEXT_MUTED
                        }),
                )
                .fill(if app.show_terminal {
                    theme::ACCENT_SOFT
                } else {
                    theme::BG_SURFACE
                });
                if ui
                    .add(term_btn)
                    .on_hover_text("Toggle Quick Terminal (Ctrl+`)")
                    .clicked()
                {
                    app.show_terminal = !app.show_terminal;
                    if app.show_terminal {
                        app.focus_terminal = true;
                    }
                }

                // Details toggle
                let det_btn = egui::Button::new(
                    RichText::new(if app.show_all_details {
                        "Details: ON"
                    } else {
                        "Details"
                    })
                    .size(11.5)
                    .color(if app.show_all_details {
                        theme::AMBER_SOFT
                    } else {
                        theme::TEXT_MUTED
                    }),
                )
                .fill(theme::BG_SURFACE);
                if ui.add(det_btn).clicked() {
                    app.show_all_details = !app.show_all_details;
                }

                // Claude Chrome toggle
                if s.agent == AgentType::Claude {
                    let chr_btn = egui::Button::new(
                        RichText::new(if s.chrome { "Chrome: ON" } else { "Chrome" })
                            .size(11.5)
                            .color(if s.chrome {
                                theme::EMERALD
                            } else {
                                theme::TEXT_MUTED
                            }),
                    )
                    .fill(theme::BG_SURFACE);
                    if ui.add(chr_btn).clicked() {
                        app.toggle_claude_chrome();
                    }
                }

                // Model picker pill
                let model_label = s.model.as_deref().unwrap_or("Default model");
                let model_btn = egui::Button::new(
                    RichText::new(format!("{model_label} ▾"))
                        .size(12.0)
                        .color(theme::CLAUDE),
                )
                .fill(theme::BG_SURFACE)
                .corner_radius(CornerRadius::same(12));
                if ui
                    .add(model_btn)
                    .on_hover_text("Switch model (Ctrl+M)")
                    .clicked()
                {
                    app.open_model_picker();
                }

                // Quota pill (matching Android ChatQuotaPill)
                if let Some(ref q) = app.quota {
                    let aq = match s.agent {
                        AgentType::Agy => &q.agy,
                        AgentType::Claude => &q.claude,
                    };
                    draw_quota_pill(ui, aq.five_hour_remaining, aq.weekly_remaining);
                }
            });
        } else {
            ui.label(
                RichText::new("No active session — select a chat or press Ctrl+N")
                    .size(13.0)
                    .color(theme::TEXT_DIM),
            );
            ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                if ui
                    .button(RichText::new("Ctrl+K Palette").size(12.0).color(theme::TEXT_MUTED))
                    .clicked()
                {
                    app.open_command_palette();
                }
            });
        }
    });
}

fn draw_quota_pill(ui: &mut Ui, five_h: Option<f64>, weekly: Option<f64>) {
    egui::Frame::new()
        .fill(theme::BG_SURFACE)
        .stroke(Stroke::new(1.0_f32, theme::BORDER))
        .corner_radius(CornerRadius::same(12))
        .inner_margin(Margin::symmetric(8, 3))
        .show(ui, |ui| {
            ui.horizontal(|ui| {
                ui.spacing_mut().item_spacing.x = 4.0;
                ui.label(RichText::new("5h").size(11.0).color(theme::TEXT_DIM));
                ui.label(
                    RichText::new(
                        five_h
                            .map(|v| format!("{v:.0}%"))
                            .unwrap_or_else(|| "--".into()),
                    )
                    .size(11.5)
                    .strong()
                    .color(theme::quota_color(five_h)),
                );
                ui.label(RichText::new("·").size(11.0).color(theme::TEXT_DIM));
                ui.label(RichText::new("7d").size(11.0).color(theme::TEXT_DIM));
                ui.label(
                    RichText::new(
                        weekly
                            .map(|v| format!("{v:.0}%"))
                            .unwrap_or_else(|| "--".into()),
                    )
                    .size(11.5)
                    .strong()
                    .color(theme::quota_color(weekly)),
                );
            });
        });
}

fn draw_chat_messages(app: &mut HelmApp, ui: &mut Ui) {
    let mut selected_option: Option<String> = None;
    let mut copied_code: Option<String> = None;
    let is_running = app
        .active_session
        .as_ref()
        .map(|s| s.status == SessionStatus::Running)
        .unwrap_or(false);

    let scroll = ScrollArea::vertical()
        .id_salt("chat_messages")
        .auto_shrink([false, false])
        .stick_to_bottom(true);

    scroll.show(ui, |ui| {
        if app.messages.is_empty() && !is_running {
            ui.add_space(60.0);
            ui.vertical_centered(|ui| {
                ui.label(
                    RichText::new("Helm")
                        .size(22.0)
                        .strong()
                        .color(theme::TEXT_PRIMARY),
                );
                ui.add_space(6.0);
                ui.label(
                    RichText::new("Type a prompt below, Ctrl+N for New Chat, or Ctrl+K for Command Palette.")
                        .size(13.5)
                        .color(theme::TEXT_DIM),
                );
            });
            return;
        }

        let max_bubble_w = (ui.available_width() * 0.78).min(820.0);

        for msg in &app.messages {
            match msg.role {
                MessageRole::User => {
                    ui.with_layout(Layout::right_to_left(Align::TOP), |ui| {
                        egui::Frame::new()
                            .fill(theme::BG_ELEVATED)
                            .stroke(Stroke::new(1.0_f32, theme::BORDER))
                            .corner_radius(CornerRadius::same(16))
                            .inner_margin(Margin::symmetric(14, 9))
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
                                                    .inner_margin(Margin::symmetric(6, 2))
                                                    .show(ui, |ui| {
                                                        ui.label(
                                                            RichText::new(format!("🖼 {}", img.name))
                                                                .size(11.5)
                                                                .color(theme::AGY),
                                                        );
                                                    });
                                            }
                                        });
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
                        // Collapsible Thinking block
                        if let Some(ref thinking) = msg.thinking
                            && !thinking.trim().is_empty()
                        {
                            let open = app.show_all_details || app.expanded_thinking.contains(&msg.id);
                            egui::Frame::new()
                                .fill(theme::BG_SIDEBAR)
                                .stroke(Stroke::new(1.0_f32, theme::BORDER))
                                .corner_radius(CornerRadius::same(8))
                                .inner_margin(Margin::symmetric(10, 6))
                                .show(ui, |ui| {
                                    let arrow = if open { "▾" } else { "▸" };
                                    if ui
                                        .add(
                                            egui::Button::new(
                                                RichText::new(format!(
                                                    "{arrow} Thinking ({} chars)",
                                                    thinking.len()
                                                ))
                                                .size(12.0)
                                                .color(theme::TEXT_MUTED),
                                            )
                                            .frame(false),
                                        )
                                        .clicked()
                                    {
                                        if app.expanded_thinking.contains(&msg.id) {
                                            app.expanded_thinking.remove(&msg.id);
                                        } else {
                                            app.expanded_thinking.insert(msg.id.clone());
                                        }
                                    }
                                    if open {
                                        ui.separator();
                                        ui.add(
                                            egui::Label::new(
                                                RichText::new(thinking)
                                                    .size(12.5)
                                                    .color(theme::TEXT_MUTED),
                                            )
                                            .wrap()
                                            .selectable(true),
                                        );
                                    }
                                });
                        }

                        // Collapsible Tool Calls
                        if let Some(ref tools) = msg.tool_calls {
                            for tool in tools {
                                let open = app.show_all_details || app.expanded_tools.contains(&tool.id);
                                let (icon, color) = match tool.status {
                                    ToolStatus::Running => ("⟳", theme::AMBER),
                                    ToolStatus::Done => ("✓", theme::EMERALD),
                                    ToolStatus::Error => ("✗", theme::RED),
                                };
                                egui::Frame::new()
                                    .fill(theme::BG_SURFACE)
                                    .stroke(Stroke::new(1.0_f32, theme::BORDER))
                                    .corner_radius(CornerRadius::same(8))
                                    .inner_margin(Margin::symmetric(10, 5))
                                    .show(ui, |ui| {
                                        let arrow = if open { "▾" } else { "▸" };
                                        ui.horizontal(|ui| {
                                            if ui
                                                .add(
                                                    egui::Button::new(
                                                        RichText::new(format!("{arrow} {icon} {}", tool.name))
                                                            .monospace()
                                                            .size(12.0)
                                                            .color(color),
                                                    )
                                                    .frame(false),
                                                )
                                                .clicked()
                                            {
                                                if app.expanded_tools.contains(&tool.id) {
                                                    app.expanded_tools.remove(&tool.id);
                                                } else {
                                                    app.expanded_tools.insert(tool.id.clone());
                                                }
                                            }
                                        });
                                        if open {
                                            if let Some(ref out) = tool.output
                                                && !out.trim().is_empty()
                                            {
                                                ui.separator();
                                                let preview: String =
                                                    out.lines().take(24).collect::<Vec<_>>().join("\n");
                                                ui.add(
                                                    egui::Label::new(
                                                        RichText::new(preview)
                                                            .monospace()
                                                            .size(11.5)
                                                            .color(theme::TEXT_MUTED),
                                                    )
                                                    .wrap()
                                                    .selectable(true),
                                                );
                                            }
                                        }
                                    });
                            }
                        }

                        // Markdown Body
                        if !msg.text.trim().is_empty() {
                            ui.add_space(2.0);
                            if let Some(code) = render_markdown(ui, &msg.text) {
                                copied_code = Some(code);
                            }
                        }

                        // Quick Reply chips
                        if let Some(ref opts) = msg.question_options
                            && !opts.is_empty()
                        {
                            ui.add_space(4.0);
                            ui.horizontal_wrapped(|ui| {
                                for opt in opts {
                                    let btn = egui::Button::new(
                                        RichText::new(&opt.label)
                                            .size(12.5)
                                            .color(theme::AMBER_SOFT),
                                    )
                                    .fill(theme::ACCENT_SOFT)
                                    .stroke(Stroke::new(1.0_f32, theme::ACCENT))
                                    .corner_radius(CornerRadius::same(12));
                                    if ui.add(btn).clicked() {
                                        selected_option = Some(opt.value.clone());
                                    }
                                }
                            });
                        }
                    });
                }
            }
            ui.add_space(10.0);
        }

        if is_running {
            egui::Frame::new()
                .fill(theme::BG_SURFACE)
                .stroke(Stroke::new(1.0_f32, theme::BORDER))
                .corner_radius(CornerRadius::same(14))
                .inner_margin(Margin::symmetric(12, 6))
                .show(ui, |ui| {
                    ui.horizontal(|ui| {
                        ui.spinner();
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
    });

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

    // Pending image chips
    if !app.pending_images.is_empty() {
        let mut remove_idx = None;
        ui.horizontal_wrapped(|ui| {
            for (idx, (img, bytes_len)) in app.pending_images.iter().enumerate() {
                let kb = (*bytes_len as f64 / 1024.0).max(0.1);
                egui::Frame::new()
                    .fill(theme::BG_ELEVATED)
                    .stroke(Stroke::new(1.0_f32, theme::CLAUDE))
                    .corner_radius(CornerRadius::same(8))
                    .inner_margin(Margin::symmetric(8, 3))
                    .show(ui, |ui| {
                        ui.horizontal(|ui| {
                            ui.label(
                                RichText::new(format!("🖼 {} ({:.0}KB)", img.name, kb))
                                    .size(11.5)
                                    .color(theme::TEXT_PRIMARY),
                            );
                            if ui
                                .add(
                                    egui::Button::new(
                                        RichText::new("×").size(12.0).color(theme::RED),
                                    )
                                    .frame(false),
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
        ui.add_space(4.0);
    }

    // Rounded Android-inspired Composer container
    egui::Frame::new()
        .fill(theme::BG_SURFACE)
        .stroke(Stroke::new(1.0_f32, theme::BORDER_STRONG))
        .corner_radius(CornerRadius::same(16))
        .inner_margin(Margin::symmetric(10, 6))
        .show(ui, |ui| {
            ui.horizontal(|ui| {
                if ui
                    .add(
                        egui::Button::new(RichText::new("📎").size(14.0).color(theme::TEXT_MUTED))
                            .frame(false),
                    )
                    .on_hover_text("Paste image from clipboard (Ctrl+V) or drag & drop image")
                    .clicked()
                {
                    if !app.paste_image_from_clipboard() {
                        app.status_text = "No image in clipboard".to_string();
                    }
                }

                // Auto-growing multiline input: Enter sends, Shift+Enter inserts newline
                let enter_send = ui.input(|i| {
                    i.key_pressed(Key::Enter) && !i.modifiers.shift && !i.modifiers.alt
                });
                let desired_rows = app.composer.lines().count().clamp(1, 6);
                let input_w = (ui.available_width() - 44.0).max(100.0);

                // Consume plain Enter before TextEdit inserts a newline when composer has focus
                let id = ui.make_persistent_id("helm_composer_input");
                let has_focus = ui.memory(|m| m.has_focus(id));
                let should_send = has_focus && enter_send && app.modal.is_none();
                if should_send {
                    ui.input_mut(|i| {
                        i.consume_key(egui::Modifiers::NONE, Key::Enter);
                    });
                }

                let resp = ui.add_sized(
                    Vec2::new(input_w, (desired_rows as f32) * 20.0 + 8.0),
                    TextEdit::multiline(&mut app.composer)
                        .id(id)
                        .frame(false)
                        .hint_text("Message agent... (Enter send · Shift+Enter newline · Ctrl+V image)")
                        .desired_rows(desired_rows),
                );
                if app.focus_composer {
                    resp.request_focus();
                    app.focus_composer = false;
                }

                if should_send && !is_running {
                    app.send_composer();
                }

                // Send / Stop button
                if is_running {
                    let stop = egui::Button::new(
                        RichText::new("■").size(13.0).color(theme::TEXT_PRIMARY),
                    )
                    .fill(theme::RED)
                    .corner_radius(CornerRadius::same(14))
                    .min_size(Vec2::new(30.0, 30.0));
                    if ui.add(stop).on_hover_text("Stop turn").clicked() {
                        app.cancel_active_turn();
                    }
                } else {
                    let can_send = !app.composer.trim().is_empty() || !app.pending_images.is_empty();
                    let send = egui::Button::new(
                        RichText::new("↑")
                            .strong()
                            .size(15.0)
                            .color(if can_send {
                                theme::BG_BASE
                            } else {
                                theme::TEXT_DIM
                            }),
                    )
                    .fill(if can_send {
                        theme::ACCENT
                    } else {
                        theme::BG_ELEVATED
                    })
                    .corner_radius(CornerRadius::same(14))
                    .min_size(Vec2::new(30.0, 30.0));
                    if ui.add_enabled(can_send, send).on_hover_text("Send (Enter)").clicked() {
                        app.send_composer();
                    }
                }
            });
        });
}

fn draw_terminal_drawer(app: &mut HelmApp, ui: &mut Ui) {
    ui.horizontal(|ui| {
        ui.label(
            RichText::new(format!("TERMINAL  {}", app.active_cwd()))
                .monospace()
                .size(11.5)
                .strong()
                .color(theme::ACCENT),
        );
        ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
            if ui
                .add(egui::Button::new(RichText::new("×").color(theme::TEXT_MUTED)).frame(false))
                .clicked()
            {
                app.show_terminal = false;
            }
        });
    });

    ui.horizontal(|ui| {
        ui.label(RichText::new("$").monospace().color(theme::ACCENT));
        let resp = ui.add(
            TextEdit::singleline(&mut app.terminal_cmd)
                .desired_width(ui.available_width() - 60.0)
                .font(egui::TextStyle::Monospace)
                .hint_text("Run command in project folder..."),
        );
        if app.focus_terminal {
            resp.request_focus();
            app.focus_terminal = false;
        }
        let enter = resp.lost_focus() && ui.input(|i| i.key_pressed(Key::Enter));
        if (enter || ui.button("Run").clicked()) && !app.terminal_running {
            app.run_terminal_command();
        }
    });

    ui.separator();

    ScrollArea::vertical()
        .id_salt("terminal_out")
        .auto_shrink([false, false])
        .show(ui, |ui| {
            if app.terminal_running {
                ui.label(RichText::new("Running...").monospace().color(theme::AMBER));
            } else if let Some(ref err) = app.terminal_error {
                ui.label(RichText::new(err).monospace().color(theme::RED));
            } else if let Some(ref res) = app.terminal_result {
                let color = if res.exit_code == 0 {
                    theme::EMERALD
                } else {
                    theme::RED
                };
                ui.label(
                    RichText::new(format!("exit={} ({}ms)", res.exit_code, res.duration_ms))
                        .monospace()
                        .size(11.5)
                        .color(color),
                );
                if !res.stdout.is_empty() {
                    ui.add(
                        egui::Label::new(
                            RichText::new(&res.stdout)
                                .monospace()
                                .size(12.0)
                                .color(theme::TEXT_BODY),
                        )
                        .selectable(true),
                    );
                }
                if !res.stderr.is_empty() {
                    ui.add(
                        egui::Label::new(
                            RichText::new(&res.stderr)
                                .monospace()
                                .size(12.0)
                                .color(theme::RED),
                        )
                        .selectable(true),
                    );
                }
            }
        });
}

fn draw_status_bar(app: &mut HelmApp, ui: &mut Ui) {
    ui.horizontal_centered(|ui| {
        // Sidebar toggle
        if ui
            .add(
                egui::Button::new(RichText::new("☰").size(12.0).color(theme::TEXT_MUTED))
                    .frame(false),
            )
            .on_hover_text("Toggle Sidebar (Ctrl+B)")
            .clicked()
        {
            app.show_sidebar = !app.show_sidebar;
        }

        let dot_color = if app.daemon_online {
            theme::EMERALD
        } else {
            theme::RED
        };
        ui.label(RichText::new("●").size(10.0).color(dot_color));
        ui.label(RichText::new(&app.status_text).size(11.5).color(theme::TEXT_MUTED));

        ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
            // System & Energy clickable badge
            if let Some(ref sys) = app.system {
                let cpu = sys
                    .cpu
                    .usage_percent
                    .map(|v| format!("{v:.0}%"))
                    .unwrap_or_else(|| "-".into());
                let temp = sys
                    .temperatures
                    .cpu_c
                    .map(|v| format!("{v:.0}°"))
                    .unwrap_or_else(|| "-".into());
                let ram = sys.memory.used_bytes as f64 / (1024.0 * 1024.0 * 1024.0);
                let tot = sys.memory.total_bytes as f64 / (1024.0 * 1024.0 * 1024.0);
                let txt = format!(
                    "CPU {cpu} {temp} · {ram:.1}/{tot:.0}G · {:.0}W · €{:.2}/d",
                    sys.power.current_watts, sys.energy.today_cost_eur
                );
                if ui
                    .add(
                        egui::Button::new(RichText::new(txt).size(11.5).color(theme::TEXT_DIM))
                            .frame(false),
                    )
                    .on_hover_text("System & Energy Monitor")
                    .clicked()
                {
                    app.fetch_system();
                    app.modal = Some(Modal::SystemDetail);
                }
            }

            if ui
                .add(
                    egui::Button::new(
                        RichText::new("Ctrl+K Palette")
                            .size(11.5)
                            .color(theme::TEXT_DIM),
                    )
                    .frame(false),
                )
                .clicked()
            {
                app.open_command_palette();
            }
        });
    });
}

fn draw_modals(app: &mut HelmApp, ctx: &egui::Context) {
    let Some(modal) = app.modal.clone() else {
        return;
    };

    match modal {
        Modal::NewChat(mut m) => {
            let mut keep_open = true;
            let mut start_session: Option<(AgentType, String, ClaudePermissionMode)> = None;

            egui::Window::new("New Chat")
                .collapsible(false)
                .resizable(false)
                .anchor(egui::Align2::CENTER_CENTER, [0.0, 0.0])
                .fixed_size([460.0, 420.0])
                .open(&mut keep_open)
                .show(ctx, |ui| {
                    // Agent selector
                    ui.horizontal(|ui| {
                        ui.label(RichText::new("Agent:").color(theme::TEXT_MUTED));
                        for (ag, label, color) in [
                            (AgentType::Agy, "agy", theme::AGY),
                            (AgentType::Claude, "claude", theme::CLAUDE),
                        ] {
                            let sel = m.agent == ag;
                            let btn = egui::Button::new(
                                RichText::new(label)
                                    .strong()
                                    .color(if sel { theme::BG_BASE } else { theme::TEXT_MUTED }),
                            )
                            .fill(if sel { color } else { theme::BG_ELEVATED });
                            if ui.add(btn).clicked() {
                                m.agent = ag;
                            }
                        }
                    });

                    // Permission mode for Claude
                    if m.agent == AgentType::Claude {
                        ui.horizontal(|ui| {
                            ui.label(RichText::new("Permission:").color(theme::TEXT_MUTED));
                            for (idx, perm) in ClaudePermissionMode::ALL.iter().enumerate() {
                                let sel = m.permission_idx == idx;
                                let btn = egui::Button::new(
                                    RichText::new(perm.label()).size(12.0).color(if sel {
                                        theme::BG_BASE
                                    } else {
                                        theme::TEXT_MUTED
                                    }),
                                )
                                .fill(if sel {
                                    theme::AMBER_SOFT
                                } else {
                                    theme::BG_ELEVATED
                                });
                                if ui.add(btn).clicked() {
                                    m.permission_idx = idx;
                                }
                            }
                        });
                    }

                    ui.add_space(6.0);

                    // Instant project search
                    let search_resp = ui.add(
                        TextEdit::singleline(&mut m.query)
                            .desired_width(f32::INFINITY)
                            .hint_text("Search projects..."),
                    );
                    if m.focus_search {
                        search_resp.request_focus();
                        m.focus_search = false;
                    }
                    if search_resp.changed() {
                        m.project_idx = 0;
                    }

                    let filtered: Vec<_> =
                        app.filtered_projects(&m.query).into_iter().cloned().collect();
                    if ui.input(|i| i.key_pressed(Key::ArrowDown)) && !filtered.is_empty() {
                        m.project_idx = (m.project_idx + 1).min(filtered.len() - 1);
                    }
                    if ui.input(|i| i.key_pressed(Key::ArrowUp)) {
                        m.project_idx = m.project_idx.saturating_sub(1);
                    }
                    if ui.input(|i| i.key_pressed(Key::Enter)) {
                        if let Some(p) = filtered.get(m.project_idx).or_else(|| filtered.first()) {
                            start_session = Some((
                                m.agent,
                                p.path.clone(),
                                ClaudePermissionMode::ALL[m.permission_idx],
                            ));
                        }
                    }

                    ui.add_space(6.0);
                    ScrollArea::vertical()
                        .max_height(260.0)
                        .show(ui, |ui| {
                            if filtered.is_empty() {
                                ui.label(
                                    RichText::new("No matching projects")
                                        .color(theme::TEXT_DIM),
                                );
                            }
                            for (idx, p) in filtered.iter().enumerate() {
                                let sel = idx == m.project_idx;
                                let resp = egui::Frame::new()
                                    .fill(if sel {
                                        theme::BG_ELEVATED
                                    } else {
                                        Color32::TRANSPARENT
                                    })
                                    .stroke(if sel {
                                        Stroke::new(1.0_f32, theme::ACCENT)
                                    } else {
                                        Stroke::NONE
                                    })
                                    .corner_radius(CornerRadius::same(6))
                                    .inner_margin(Margin::symmetric(8, 5))
                                    .show(ui, |ui| {
                                        ui.set_width(ui.available_width());
                                        ui.label(
                                            RichText::new(&p.name)
                                                .strong()
                                                .color(theme::TEXT_PRIMARY),
                                        );
                                        ui.label(
                                            RichText::new(&p.path)
                                                .size(11.0)
                                                .color(theme::TEXT_DIM),
                                        );
                                    })
                                    .response
                                    .interact(egui::Sense::click());
                                if resp.clicked() {
                                    start_session = Some((
                                        m.agent,
                                        p.path.clone(),
                                        ClaudePermissionMode::ALL[m.permission_idx],
                                    ));
                                }
                            }
                        });
                });

            if let Some((agent, cwd, perm)) = start_session {
                app.modal = None;
                app.create_new_session(agent, cwd, Some(perm));
            } else if keep_open {
                app.modal = Some(Modal::NewChat(m));
            } else {
                app.modal = None;
            }
        }
        Modal::CommandPalette(mut p) => {
            let keep_open = true;
            let mut open_conv: Option<crate::protocol::ConversationSummary> = None;
            let mut new_proj: Option<String> = None;

            egui::Window::new("Command Palette")
                .title_bar(false)
                .collapsible(false)
                .resizable(false)
                .anchor(egui::Align2::CENTER_TOP, [0.0, 60.0])
                .fixed_size([520.0, 380.0])
                .show(ctx, |ui| {
                    let resp = ui.add(
                        TextEdit::singleline(&mut p.query)
                            .desired_width(f32::INFINITY)
                            .hint_text("Jump to chat or start new chat in project... (Esc to close)"),
                    );
                    if p.focus_input {
                        resp.request_focus();
                        p.focus_input = false;
                    }
                    if resp.changed() {
                        p.selected = 0;
                    }

                    ui.separator();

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

                    if ui.input(|i| i.key_pressed(Key::ArrowDown)) && total > 0 {
                        p.selected = (p.selected + 1).min(total - 1);
                    }
                    if ui.input(|i| i.key_pressed(Key::ArrowUp)) {
                        p.selected = p.selected.saturating_sub(1);
                    }
                    if ui.input(|i| i.key_pressed(Key::Enter)) && total > 0 {
                        if p.selected < convs.len() {
                            open_conv = Some(convs[p.selected].clone());
                        } else if let Some(pr) = projs.get(p.selected - convs.len()) {
                            new_proj = Some(pr.path.clone());
                        }
                    }

                    ScrollArea::vertical().max_height(310.0).show(ui, |ui| {
                        if !convs.is_empty() {
                            ui.label(
                                RichText::new("RECENT CHATS")
                                    .size(10.5)
                                    .strong()
                                    .color(theme::TEXT_DIM),
                            );
                            for (i, c) in convs.iter().enumerate() {
                                let sel = i == p.selected;
                                let r = egui::Frame::new()
                                    .fill(if sel { theme::BG_ELEVATED } else { Color32::TRANSPARENT })
                                    .corner_radius(CornerRadius::same(6))
                                    .inner_margin(Margin::symmetric(8, 5))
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
                                            ui.label(
                                                RichText::new(&c.title).color(theme::TEXT_PRIMARY),
                                            );
                                        });
                                    })
                                    .response
                                    .interact(egui::Sense::click());
                                if r.clicked() {
                                    open_conv = Some(c.clone());
                                }
                            }
                        }

                        if !projs.is_empty() {
                            ui.add_space(6.0);
                            ui.label(
                                RichText::new("NEW CHAT IN PROJECT")
                                    .size(10.5)
                                    .strong()
                                    .color(theme::TEXT_DIM),
                            );
                            for (j, pr) in projs.iter().enumerate() {
                                let idx = convs.len() + j;
                                let sel = idx == p.selected;
                                let r = egui::Frame::new()
                                    .fill(if sel { theme::BG_ELEVATED } else { Color32::TRANSPARENT })
                                    .corner_radius(CornerRadius::same(6))
                                    .inner_margin(Margin::symmetric(8, 5))
                                    .show(ui, |ui| {
                                        ui.set_width(ui.available_width());
                                        ui.horizontal(|ui| {
                                            ui.label(RichText::new("+").color(theme::ACCENT).strong());
                                            ui.label(
                                                RichText::new(&pr.name).color(theme::TEXT_PRIMARY),
                                            );
                                            ui.label(
                                                RichText::new(&pr.path)
                                                    .size(11.0)
                                                    .color(theme::TEXT_DIM),
                                            );
                                        });
                                    })
                                    .response
                                    .interact(egui::Sense::click());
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
            } else if keep_open {
                app.modal = Some(Modal::CommandPalette(p));
            } else {
                app.modal = None;
            }
        }
        Modal::ModelPicker(picker) => {
            let mut keep_open = true;
            let mut chosen: Option<String> = None;
            let current_model = app
                .active_session
                .as_ref()
                .and_then(|s| s.model.clone());

            egui::Window::new("Select Model")
                .collapsible(false)
                .resizable(false)
                .anchor(egui::Align2::CENTER_CENTER, [0.0, 0.0])
                .fixed_size([460.0, 380.0])
                .open(&mut keep_open)
                .show(ctx, |ui| {
                    if picker.loading {
                        ui.horizontal(|ui| {
                            ui.spinner();
                            ui.label("Loading models...");
                        });
                    } else if let Some(ref err) = picker.error {
                        ui.label(RichText::new(err).color(theme::RED));
                    } else {
                        ScrollArea::vertical().show(ui, |ui| {
                            for opt in &picker.models {
                                let is_cur = current_model.as_deref() == Some(opt.value.as_str());
                                let resp = egui::Frame::new()
                                    .fill(if is_cur {
                                        theme::BG_ELEVATED
                                    } else {
                                        Color32::TRANSPARENT
                                    })
                                    .stroke(if is_cur {
                                        Stroke::new(1.0_f32, theme::ACCENT)
                                    } else {
                                        Stroke::NONE
                                    })
                                    .corner_radius(CornerRadius::same(6))
                                    .inner_margin(Margin::symmetric(8, 6))
                                    .show(ui, |ui| {
                                        ui.set_width(ui.available_width());
                                        ui.horizontal(|ui| {
                                            ui.label(
                                                RichText::new(&opt.label)
                                                    .strong()
                                                    .color(theme::TEXT_PRIMARY),
                                            );
                                            if !opt.group.is_empty() {
                                                ui.label(
                                                    RichText::new(format!("[{}]", opt.group))
                                                        .size(11.5)
                                                        .color(theme::CLAUDE),
                                                );
                                            }
                                        });
                                        if let Some(ref d) = opt.description {
                                            ui.label(
                                                RichText::new(d).size(11.5).color(theme::TEXT_DIM),
                                            );
                                        }
                                    })
                                    .response
                                    .interact(egui::Sense::click());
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
            } else if !keep_open {
                app.modal = None;
            }
        }
        Modal::SystemDetail => {
            let mut keep_open = true;
            egui::Window::new("System & Energy Monitor")
                .collapsible(false)
                .resizable(false)
                .anchor(egui::Align2::CENTER_CENTER, [0.0, 0.0])
                .fixed_size([460.0, 290.0])
                .open(&mut keep_open)
                .show(ctx, |ui| {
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
                                "{}  (uptime {}h {}m)",
                                s.hostname,
                                s.uptime_seconds / 3600,
                                (s.uptime_seconds % 3600) / 60
                            ))
                            .strong()
                            .color(theme::TEXT_PRIMARY),
                        );
                        ui.separator();
                        ui.label(format!(
                            "CPU: {cpu} ({} cores) · Load: {:.2}, {:.2}, {:.2}",
                            s.cpu.cores, s.cpu.load_avg[0], s.cpu.load_avg[1], s.cpu.load_avg[2]
                        ));
                        ui.label(format!(
                            "RAM: {ram_used:.2} / {ram_tot:.2} GiB ({:.1}%)",
                            s.memory.used_percent
                        ));
                        let cpu_t = s.temperatures.cpu_c.map(|v| format!("{v:.1}°C")).unwrap_or_else(|| "-".into());
                        let gpu_t = s.temperatures.gpu_c.map(|v| format!("{v:.1}°C")).unwrap_or_else(|| "-".into());
                        let nvme_t = s.temperatures.nvme_c.map(|v| format!("{v:.1}°C")).unwrap_or_else(|| "-".into());
                        ui.label(format!("Temps: CPU {cpu_t} · GPU {gpu_t} · NVMe {nvme_t}"));
                        ui.add_space(6.0);
                        ui.label(
                            RichText::new(format!(
                                "Power: {:.1} W (source: {})",
                                s.power.current_watts, s.power.source
                            ))
                            .color(theme::AMBER_SOFT),
                        );
                        ui.label(format!(
                            "Today: {:.3} kWh → €{:.3} (proj €{:.2}/day)",
                            s.energy.today_kwh,
                            s.energy.today_cost_eur,
                            s.energy.projected_day_cost_eur
                        ));
                        ui.label(format!(
                            "Month: {:.3} kWh → €{:.2} (proj €{:.2}/mo)",
                            s.energy.month_kwh,
                            s.energy.month_cost_eur,
                            s.energy.projected_month_cost_eur
                        ));
                    } else {
                        ui.label("Loading metrics...");
                    }
                });
            if !keep_open {
                app.modal = None;
            }
        }
    }
}
