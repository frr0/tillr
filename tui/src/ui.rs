use crate::app::{App, ComposerMode, Focus, Modal};
use crate::markdown::render_markdown;
use crate::protocol::{AgentType, ClaudePermissionMode, MessageRole, SessionStatus, ToolStatus};
use ratatui::Frame;
use ratatui::layout::{Alignment, Constraint, Direction, Layout, Position, Rect};
use ratatui::style::{Color, Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{
    Block, Borders, Clear, List, ListItem, ListState, Padding, Paragraph, Wrap,
};

/// Exact color palette from Helm mobile APK (`packages/mobile`).
mod theme {
    use ratatui::style::Color;

    pub const BG_BASE: Color = Color::Rgb(23, 23, 21); // #171715
    pub const BG_SURFACE: Color = Color::Rgb(33, 32, 30); // #21201e
    pub const BG_ELEVATED: Color = Color::Rgb(42, 41, 38); // #2a2926
    pub const BORDER: Color = Color::Rgb(54, 53, 49); // subtle white/[0.06] on #171715
    pub const ACCENT: Color = Color::Rgb(217, 119, 87); // #d97757 Helm terracotta
    pub const AGY: Color = Color::Rgb(125, 211, 252); // sky-300 #7dd3fc
    pub const OPENCODE: Color = Color::Rgb(110, 231, 183); // emerald-300 #6ee7b7
    pub const CODEX: Color = Color::Rgb(16, 163, 127); // #10a37f
    pub const CLAUDE: Color = Color::Rgb(232, 150, 122); // #e8967a
    pub const TEXT_PRIMARY: Color = Color::Rgb(244, 243, 238); // #f4f3ee
    pub const TEXT_BODY: Color = Color::Rgb(236, 235, 230); // #ecebe6
    pub const TEXT_MUTED: Color = Color::Rgb(161, 161, 170); // zinc-400
    pub const TEXT_DIM: Color = Color::Rgb(113, 113, 122); // zinc-500
    pub const EMERALD: Color = Color::Rgb(52, 211, 153); // emerald-400
    pub const EMERALD_SOFT: Color = Color::Rgb(110, 231, 183); // emerald-300
    pub const AMBER: Color = Color::Rgb(251, 191, 36); // amber-400
    pub const AMBER_SOFT: Color = Color::Rgb(252, 211, 77); // amber-300
    pub const RED: Color = Color::Rgb(248, 113, 113); // red-400
}

pub fn draw(frame: &mut Frame, app: &mut App) {
    // Paint warm Helm canvas background (#171715) across the entire viewport
    let bg = Block::default().style(Style::default().bg(theme::BG_BASE).fg(theme::TEXT_BODY));
    frame.render_widget(bg, frame.area());

    let root = Layout::default()
        .direction(Direction::Vertical)
        .constraints([
            Constraint::Length(1), // Top bar: lazyhelm pill + active session info
            Constraint::Min(6),    // Main workspace (sidebar + chat + composer)
            Constraint::Length(1), // Global Vim statusline (left: mode/status · right: quota/sys)
        ])
        .split(frame.area());

    app.layout.session_bar = root[0];
    draw_top_bar(frame, app, root[0]);

    if app.show_sidebar {
        let body = Layout::default()
            .direction(Direction::Horizontal)
            .constraints([Constraint::Length(30), Constraint::Min(40)])
            .split(root[1]);

        app.layout.sidebar = body[0];
        draw_sidebar(frame, app, body[0]);
        draw_chat_area(frame, app, body[1]);
    } else {
        app.layout.sidebar = Rect::default();
        draw_chat_area(frame, app, root[1]);
    }

    app.layout.header = root[2];
    draw_statusline(frame, app, root[2]);

    app.layout.modal = None;
    if let Some(modal) = app.modal.clone() {
        let modal_rect = match modal {
            Modal::NewChat(ref m) => draw_new_chat_modal(frame, app, m),
            Modal::ModelPicker(ref m) => draw_model_picker_modal(frame, m),
            Modal::Popup(ref st) => draw_popup_modal(frame, &st.popup),
            Modal::SystemDetail => draw_system_modal(frame, app),
            Modal::Help => draw_help_modal(frame),
            Modal::Handoff(ref m) => draw_handoff_modal(frame, m),
            Modal::Input(ref m) => draw_input_modal(frame, m),
        };
        app.layout.modal = Some(modal_rect);
    }
}

fn quota_color(pct: Option<f64>) -> Color {
    match pct {
        None => theme::TEXT_DIM,
        Some(v) if v <= 15.0 => theme::RED,
        Some(v) if v <= 40.0 => theme::AMBER_SOFT,
        Some(_) => theme::EMERALD_SOFT,
    }
}

fn push_quota_spans<'a>(
    spans: &mut Vec<Span<'a>>,
    label: &'a str,
    label_color: Color,
    five_h: Option<f64>,
    weekly: Option<f64>,
) {
    spans.push(Span::styled(
        format!("{label} "),
        Style::default()
            .fg(label_color)
            .add_modifier(Modifier::BOLD),
    ));
    spans.push(Span::styled("5h:", Style::default().fg(theme::TEXT_DIM)));
    spans.push(Span::styled(
        five_h
            .map(|v| format!("{v:.0}%"))
            .unwrap_or_else(|| "--".into()),
        Style::default().fg(quota_color(five_h)),
    ));
    spans.push(Span::styled(" 7d:", Style::default().fg(theme::TEXT_DIM)));
    spans.push(Span::styled(
        weekly
            .map(|v| format!("{v:.0}%"))
            .unwrap_or_else(|| "--".into()),
        Style::default().fg(quota_color(weekly)),
    ));
}

fn draw_top_bar(frame: &mut Frame, app: &App, area: Rect) {
    let daemon_dot = if app.daemon_online {
        Span::styled("●", Style::default().fg(theme::EMERALD))
    } else {
        Span::styled(
            "● OFFLINE",
            Style::default().fg(theme::RED).add_modifier(Modifier::BOLD),
        )
    };

    let mut spans = vec![
        Span::styled(
            " lazyhelm ",
            Style::default()
                .fg(theme::BG_BASE)
                .bg(theme::ACCENT)
                .add_modifier(Modifier::BOLD),
        ),
        Span::raw(" "),
        daemon_dot,
        Span::styled(" │ ", Style::default().fg(theme::BORDER)),
    ];

    if let Some(ref s) = app.active_session {
        let agent_color = match s.agent {
            AgentType::Agy => theme::AGY,
            AgentType::Claude => theme::CLAUDE,
            AgentType::Opencode => theme::OPENCODE,
            AgentType::Codex => theme::CODEX,
        };
        let model = s.model.as_deref().unwrap_or("default");
        spans.push(Span::styled(
            format!("{} ", s.agent.label()),
            Style::default()
                .fg(agent_color)
                .add_modifier(Modifier::BOLD),
        ));
        spans.push(Span::styled(
            &s.title,
            Style::default()
                .fg(theme::TEXT_PRIMARY)
                .add_modifier(Modifier::BOLD),
        ));
        spans.push(Span::raw("  "));
        spans.push(Span::styled(model, Style::default().fg(theme::CLAUDE)));
        if s.agent == AgentType::Claude && s.chrome {
            spans.push(Span::styled(
                " · chrome",
                Style::default().fg(theme::EMERALD),
            ));
        }
        if app.show_details {
            spans.push(Span::styled(
                " · details",
                Style::default().fg(theme::AMBER),
            ));
        }
    } else {
        spans.push(Span::styled(
            "no session — select from sidebar or press n",
            Style::default().fg(theme::TEXT_DIM),
        ));
    }

    let p = Paragraph::new(Line::from(spans)).style(
        Style::default()
            .bg(theme::BG_SURFACE)
            .fg(theme::TEXT_PRIMARY),
    );
    frame.render_widget(p, area);
}

fn draw_sidebar(frame: &mut Frame, app: &mut App, area: Rect) {
    let border_style = if app.focus == Focus::Sidebar {
        Style::default().fg(theme::ACCENT)
    } else {
        Style::default().fg(theme::BORDER)
    };

    let chunks = Layout::default()
        .direction(Direction::Vertical)
        .constraints([Constraint::Length(1), Constraint::Min(2)])
        .split(area);

    let filtered = app.filtered_conversations();
    let hidden_count = app.hidden_conversations_count();
    let header_text = if app.searching {
        format!(" /{}█", app.search_query)
    } else if !app.search_query.is_empty() {
        format!(" /{} ({})", app.search_query, filtered.len())
    } else if hidden_count > 0 {
        format!(
            " {} ({}/{})",
            app.agent_filter.label(),
            filtered.len(),
            filtered.len() + hidden_count
        )
    } else {
        format!(" {} ({})", app.agent_filter.label(), filtered.len())
    };
    let header = Paragraph::new(Line::from(Span::styled(
        header_text,
        Style::default()
            .fg(if app.focus == Focus::Sidebar {
                theme::ACCENT
            } else {
                theme::TEXT_MUTED
            })
            .add_modifier(Modifier::BOLD),
    )))
    .block(
        Block::default()
            .borders(Borders::RIGHT)
            .border_style(border_style)
            .style(Style::default().bg(theme::BG_BASE)),
    );
    frame.render_widget(header, chunks[0]);

    let mut items: Vec<ListItem> = filtered
        .iter()
        .map(|conv| {
            let badge_color = match conv.agent {
                AgentType::Agy => theme::AGY,
                AgentType::Claude => theme::CLAUDE,
                AgentType::Opencode => theme::OPENCODE,
                AgentType::Codex => theme::CODEX,
            };
            let run_dot = if conv.running {
                Span::styled("● ", Style::default().fg(theme::EMERALD))
            } else if app.has_unread_conversation(&conv.id) {
                Span::styled("● ", Style::default().fg(theme::ACCENT))
            } else {
                Span::raw("  ")
            };
            let proj = std::path::Path::new(&conv.cwd)
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or(&conv.cwd);
            let line1 = Line::from(vec![
                run_dot,
                Span::styled(
                    format!("{} ", conv.agent.label()),
                    Style::default()
                        .fg(badge_color)
                        .add_modifier(Modifier::BOLD),
                ),
                Span::styled(
                    truncate(&conv.title, 19),
                    Style::default().fg(theme::TEXT_PRIMARY),
                ),
            ]);
            let line2 = Line::from(vec![
                Span::raw("  "),
                Span::styled(truncate(proj, 23), Style::default().fg(theme::TEXT_DIM)),
            ]);
            ListItem::new(vec![line1, line2])
        })
        .collect();

    if hidden_count > 0 {
        let line1 = Line::from(vec![
            Span::raw("  "),
            Span::styled(
                format!("Show older ({hidden_count} more)"),
                Style::default()
                    .fg(theme::TEXT_MUTED)
                    .add_modifier(Modifier::BOLD),
            ),
        ]);
        let line2 = Line::from(vec![
            Span::raw("  "),
            Span::styled(
                "Enter / click to expand",
                Style::default().fg(theme::TEXT_DIM),
            ),
        ]);
        items.push(ListItem::new(vec![line1, line2]));
    }

    let total_items = items.len();

    let list = List::new(items)
        .block(
            Block::default()
                .borders(Borders::RIGHT)
                .border_style(border_style)
                .style(Style::default().bg(theme::BG_BASE)),
        )
        .highlight_style(
            Style::default()
                .bg(theme::BG_ELEVATED)
                .add_modifier(Modifier::BOLD),
        );

    let mut state = ListState::default();
    *state.offset_mut() = app.sidebar_offset;
    if total_items > 0 {
        state.select(Some(app.selected_conv_idx.min(total_items - 1)));
    }
    frame.render_stateful_widget(list, chunks[1], &mut state);
    app.sidebar_offset = state.offset();
}

fn draw_chat_area(frame: &mut Frame, app: &mut App, area: Rect) {
    let (composer_para, composer_lines) = build_composer_paragraph(app, area.width);
    let max_composer = (area.height.saturating_sub(6) as usize).clamp(1, 8);
    let visible_composer_lines = composer_lines.clamp(1, max_composer);
    let composer_height = (visible_composer_lines + 1) as u16; // +1 for thin top divider
    let composer_scroll = composer_lines.saturating_sub(visible_composer_lines);

    let chunks = Layout::default()
        .direction(Direction::Vertical)
        .constraints([
            Constraint::Min(4),                  // Messages stream
            Constraint::Length(composer_height), // Dynamic 1-line -> auto-growing command input
        ])
        .split(area);

    app.layout.chat = chunks[0];
    app.layout.composer = chunks[1];

    draw_messages(frame, app, chunks[0]);
    let scroll_y = composer_scroll.min(u16::MAX as usize) as u16;
    frame.render_widget(composer_para.scroll((scroll_y, 0)), chunks[1]);

    draw_slash_autocomplete(frame, app, chunks[0], chunks[1]);

    // Position the real hardware terminal cursor inside the composer (no fake inserted char!)
    if app.focus == Focus::Composer && app.modal.is_none() {
        let (cx, cy) = compute_composer_cursor_pos(app, chunks[1], composer_scroll);
        frame.set_cursor_position(Position::new(cx, cy));
    }
}

fn draw_messages(frame: &mut Frame, app: &mut App, area: Rect) {
    let inner_width = area.width.saturating_sub(2);
    let inner_height = area.height as usize;
    let sep_width = (inner_width as usize).saturating_sub(4).clamp(10, 80);
    let divider = "─".repeat(sep_width);

    let agent_color = app
        .active_session
        .as_ref()
        .map(|s| match s.agent {
            AgentType::Agy => theme::AGY,
            AgentType::Claude => theme::CLAUDE,
            AgentType::Opencode => theme::OPENCODE,
            AgentType::Codex => theme::CODEX,
        })
        .unwrap_or(theme::CLAUDE);

    let mut lines: Vec<Line> = Vec::new();
    if app.messages.is_empty() {
        lines.push(Line::from(""));
        lines.push(Line::from(Span::styled(
            "  Empty — i to write · n new chat · ? help",
            Style::default().fg(theme::TEXT_DIM),
        )));
    } else {
        for (msg_idx, msg) in app.messages.iter().enumerate() {
            if msg_idx > 0 {
                lines.push(Line::from(Span::styled(
                    format!("  {divider}"),
                    Style::default().fg(theme::BORDER),
                )));
                lines.push(Line::from(""));
            }

            match msg.role {
                MessageRole::User => {
                    lines.push(Line::from(vec![
                        Span::styled("  ┃ ", Style::default().fg(theme::ACCENT)),
                        Span::styled(
                            "You",
                            Style::default()
                                .fg(theme::ACCENT)
                                .add_modifier(Modifier::BOLD),
                        ),
                    ]));
                    if let Some(ref imgs) = msg.images
                        && !imgs.is_empty()
                    {
                        let mut spans =
                            vec![Span::styled("  ┃ ", Style::default().fg(theme::ACCENT))];
                        for img in imgs {
                            spans.push(Span::styled(
                                format!(" 🖼 {} ", img.name),
                                Style::default().fg(theme::AGY).bg(theme::BG_SURFACE),
                            ));
                            spans.push(Span::raw(" "));
                        }
                        lines.push(Line::from(spans));
                    }
                    let user_wrap_width = (inner_width as usize).saturating_sub(6).max(10);
                    for l in msg.text.lines() {
                        let trimmed = l.trim();
                        if let Some(img_name) = parse_attached_image_marker(trimmed) {
                            lines.push(Line::from(vec![
                                Span::styled("  ┃ ", Style::default().fg(theme::ACCENT)),
                                Span::styled(
                                    format!(" 🖼 {img_name} "),
                                    Style::default().fg(theme::AGY).bg(theme::BG_SURFACE),
                                ),
                            ]));
                            continue;
                        }
                        if trimmed.is_empty() {
                            lines.push(Line::from(Span::styled(
                                "  ┃ ",
                                Style::default().fg(theme::ACCENT),
                            )));
                            continue;
                        }
                        for wrapped in wrap_line(l, user_wrap_width) {
                            lines.push(Line::from(vec![
                                Span::styled("  ┃ ", Style::default().fg(theme::ACCENT)),
                                Span::styled(
                                    format!(" {wrapped} "),
                                    Style::default()
                                        .fg(theme::TEXT_PRIMARY)
                                        .bg(theme::BG_ELEVATED),
                                ),
                            ]));
                        }
                    }
                    lines.push(Line::from(""));
                }
                MessageRole::Assistant => {
                    lines.push(Line::from(vec![
                        Span::styled(
                            "  ◆ ",
                            Style::default()
                                .fg(agent_color)
                                .add_modifier(Modifier::BOLD),
                        ),
                        Span::styled(
                            "Assistant",
                            Style::default()
                                .fg(theme::TEXT_PRIMARY)
                                .add_modifier(Modifier::BOLD),
                        ),
                    ]));

                    if let Some(ref thinking) = msg.thinking
                        && !thinking.trim().is_empty()
                    {
                        if app.show_details {
                            lines.push(Line::from(Span::styled(
                                "  ╭─ Thinking",
                                Style::default()
                                    .fg(theme::TEXT_DIM)
                                    .add_modifier(Modifier::ITALIC),
                            )));
                            for l in thinking.lines() {
                                lines.push(Line::from(Span::styled(
                                    format!("  │ {l}"),
                                    Style::default().fg(theme::TEXT_MUTED),
                                )));
                            }
                            lines.push(Line::from(Span::styled(
                                "  ╰────────────────",
                                Style::default().fg(theme::TEXT_DIM),
                            )));
                        } else {
                            lines.push(Line::from(Span::styled(
                                format!(
                                    "  ▸ Thinking ({} chars — press 't' to expand)",
                                    thinking.len()
                                ),
                                Style::default().fg(theme::TEXT_DIM),
                            )));
                        }
                    }

                    if let Some(ref tools) = msg.tool_calls {
                        for tool in tools {
                            let (icon, color) = match tool.status {
                                ToolStatus::Running => ("⟳", theme::AMBER),
                                ToolStatus::Done => ("✓", theme::EMERALD),
                                ToolStatus::Error => ("✗", theme::RED),
                            };
                            lines.push(Line::from(vec![
                                Span::raw("  "),
                                Span::styled(
                                    format!(" {icon} {} ", tool.name),
                                    Style::default().fg(color).bg(theme::BG_SURFACE),
                                ),
                            ]));
                            if app.show_details
                                && let Some(ref out) = tool.output
                            {
                                for l in out.lines().take(8) {
                                    lines.push(Line::from(Span::styled(
                                        format!("    │ {l}"),
                                        Style::default().fg(theme::TEXT_DIM),
                                    )));
                                }
                            }
                        }
                    }

                    if !msg.text.trim().is_empty() {
                        lines.push(Line::from(""));
                        lines.extend(render_markdown(&msg.text, "  ", inner_width as usize));
                    }

                    if let Some(ref usage) = msg.usage {
                        lines.push(Line::from(Span::styled(
                            format!("  {usage}"),
                            Style::default().fg(theme::TEXT_DIM),
                        )));
                    }

                    if let Some(ref opts) = msg.question_options
                        && !opts.is_empty()
                    {
                        lines.push(Line::from(""));
                        lines.push(Line::from(Span::styled(
                            "  Quick replies (press 1..9):",
                            Style::default().fg(theme::AMBER_SOFT),
                        )));
                        for (idx, opt) in opts.iter().take(9).enumerate() {
                            lines.push(Line::from(vec![
                                Span::styled(
                                    format!("    [{}] ", idx + 1),
                                    Style::default()
                                        .fg(theme::ACCENT)
                                        .add_modifier(Modifier::BOLD),
                                ),
                                Span::styled(
                                    opt.label.clone(),
                                    Style::default().fg(theme::TEXT_PRIMARY),
                                ),
                            ]));
                        }
                    }

                    lines.push(Line::from(""));
                }
            }
        }
    }

    // Bottom Thinking... indicator pill (matching Helm Android APK & Desktop GUI)
    if app
        .active_session
        .as_ref()
        .map(|s| s.status == SessionStatus::Running)
        .unwrap_or(false)
    {
        let step = app.spinner_tick % 3;
        let dot = |idx: usize| {
            let color = if idx == step {
                theme::ACCENT
            } else {
                theme::TEXT_DIM
            };
            Span::styled("●", Style::default().fg(color).bg(theme::BG_SURFACE))
        };
        lines.push(Line::from(vec![
            Span::raw("  "),
            Span::styled(" ", Style::default().bg(theme::BG_SURFACE)),
            dot(0),
            Span::styled(" ", Style::default().bg(theme::BG_SURFACE)),
            dot(1),
            Span::styled(" ", Style::default().bg(theme::BG_SURFACE)),
            dot(2),
            Span::styled(
                "  Thinking... ",
                Style::default().fg(theme::TEXT_MUTED).bg(theme::BG_SURFACE),
            ),
        ]));
        lines.push(Line::from(""));
    }

    let block = Block::default()
        .padding(Padding::horizontal(1))
        .style(Style::default().bg(theme::BG_BASE));

    let paragraph = Paragraph::new(lines)
        .block(block)
        .wrap(Wrap { trim: false });

    // Compute exact wrapped visual height so auto-scroll always reaches the true bottom
    let total_visual_lines = paragraph.line_count(inner_width);
    let max_scroll = total_visual_lines.saturating_sub(inner_height);
    app.chat_max_scroll = max_scroll;
    if app.auto_scroll || app.chat_scroll > max_scroll {
        app.chat_scroll = max_scroll;
    }

    let scroll_y = app.chat_scroll.min(u16::MAX as usize) as u16;
    frame.render_widget(paragraph.scroll((scroll_y, 0)), area);
}

fn draw_statusline(frame: &mut Frame, app: &App, area: Rect) {
    let (mode_label, mode_bg) = if app.searching {
        (" SEARCH ", theme::AMBER)
    } else {
        match app.focus {
            Focus::Composer if app.composer_mode == ComposerMode::Insert => {
                (" INSERT ", theme::ACCENT)
            }
            Focus::Composer => (" NORMAL ", theme::AMBER),
            Focus::Chat => (" CHAT ", theme::AGY),
            Focus::Sidebar => (" SIDEBAR ", theme::TEXT_MUTED),
        }
    };

    let mut left_spans = vec![
        Span::styled(
            mode_label,
            Style::default()
                .fg(theme::BG_BASE)
                .bg(mode_bg)
                .add_modifier(Modifier::BOLD),
        ),
        Span::raw(" "),
        Span::styled(&app.status_banner, Style::default().fg(theme::TEXT_MUTED)),
    ];

    if !app.pending_images.is_empty() {
        left_spans.push(Span::styled(
            format!(" · {} img", app.pending_images.len()),
            Style::default().fg(theme::CLAUDE),
        ));
    }
    if !app.mouse_captured {
        left_spans.push(Span::styled(
            " · SELECT",
            Style::default().fg(theme::AMBER_SOFT),
        ));
    }
    left_spans.push(Span::styled(
        "  │  n:new m:model b:side ?:help",
        Style::default().fg(theme::TEXT_DIM),
    ));

    // Right side: Quota + System metrics (moved from old top bar)
    let mut right_spans: Vec<Span> = Vec::new();
    if let Some(ref q) = app.quota {
        push_quota_spans(
            &mut right_spans,
            "agy",
            theme::AGY,
            q.agy.five_hour_remaining,
            q.agy.weekly_remaining,
        );
        if let Some(ref sec) = q.agy.secondary
            && (sec.five_hour_remaining.is_some() || sec.weekly_remaining.is_some())
        {
            right_spans.push(Span::styled(" (+", Style::default().fg(theme::TEXT_DIM)));
            push_quota_spans(
                &mut right_spans,
                &sec.label,
                theme::CLAUDE,
                sec.five_hour_remaining,
                sec.weekly_remaining,
            );
            right_spans.push(Span::styled(")", Style::default().fg(theme::TEXT_DIM)));
        }
        right_spans.push(Span::raw("  "));
        push_quota_spans(
            &mut right_spans,
            "claude",
            theme::CLAUDE,
            q.claude.five_hour_remaining,
            q.claude.weekly_remaining,
        );
    }

    if let Some(ref sys) = app.system {
        if !right_spans.is_empty() {
            right_spans.push(Span::styled(" │ ", Style::default().fg(theme::BORDER)));
        }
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
        let ram_gb = sys.memory.used_bytes as f64 / (1024.0 * 1024.0 * 1024.0);
        let tot_gb = sys.memory.total_bytes as f64 / (1024.0 * 1024.0 * 1024.0);
        right_spans.push(Span::styled(
            format!(
                "CPU {cpu} {temp} · {ram_gb:.1}/{tot_gb:.0}G · {:.0}W · €{:.2}/d ",
                sys.power.current_watts, sys.energy.today_cost_eur
            ),
            Style::default().fg(theme::TEXT_DIM),
        ));
    } else if !right_spans.is_empty() {
        right_spans.push(Span::raw(" "));
    }

    let right_line = Line::from(right_spans);
    let right_width = (right_line.width() as u16).min(area.width.saturating_sub(16));

    // Paint statusline background across the entire row
    frame.render_widget(
        Block::default().style(Style::default().bg(theme::BG_SURFACE)),
        area,
    );

    let cols = Layout::default()
        .direction(Direction::Horizontal)
        .constraints([Constraint::Min(10), Constraint::Length(right_width)])
        .split(area);

    frame.render_widget(
        Paragraph::new(Line::from(left_spans)).style(Style::default().bg(theme::BG_SURFACE)),
        cols[0],
    );
    frame.render_widget(
        Paragraph::new(right_line)
            .alignment(Alignment::Right)
            .style(Style::default().bg(theme::BG_SURFACE)),
        cols[1],
    );
}

fn build_composer_paragraph(app: &App, width: u16) -> (Paragraph<'static>, usize) {
    let is_focused = app.focus == Focus::Composer;
    let prompt_color = if !is_focused {
        theme::TEXT_DIM
    } else if app.composer_mode == ComposerMode::Insert {
        theme::ACCENT
    } else {
        theme::AMBER
    };

    let mut content: Vec<Line<'static>> = Vec::new();
    if !app.pending_images.is_empty() {
        let mut chip_spans = vec![Span::raw("  ")];
        for (idx, (img, bytes_len)) in app.pending_images.iter().enumerate() {
            let kb = (*bytes_len as f64 / 1024.0).max(0.1);
            chip_spans.push(Span::styled(
                format!(" {}:{} ({:.0}KB) ", idx + 1, img.name, kb),
                Style::default()
                    .fg(theme::BG_BASE)
                    .bg(theme::CLAUDE)
                    .add_modifier(Modifier::BOLD),
            ));
            chip_spans.push(Span::raw(" "));
        }
        content.push(Line::from(chip_spans));
    }

    let prompt_span = Span::styled(
        "❯ ",
        Style::default()
            .fg(prompt_color)
            .add_modifier(Modifier::BOLD),
    );

    if app.composer.is_empty() && !is_focused {
        content.push(Line::from(vec![
            prompt_span,
            Span::styled("i to type…", Style::default().fg(theme::TEXT_DIM)),
        ]));
    } else {
        let text_color = if is_focused {
            theme::TEXT_PRIMARY
        } else {
            theme::TEXT_BODY
        };
        let mut first = true;
        for l in app.composer.split('\n') {
            let prefix = if first {
                first = false;
                prompt_span.clone()
            } else {
                Span::styled("  ", Style::default().fg(theme::TEXT_DIM))
            };
            content.push(Line::from(vec![
                prefix,
                Span::styled(l.to_string(), Style::default().fg(text_color)),
            ]));
        }
    }

    let border_color = if !is_focused {
        theme::BORDER
    } else if app.composer_mode == ComposerMode::Insert {
        theme::ACCENT
    } else {
        theme::AMBER
    };
    let para = Paragraph::new(content)
        .block(
            Block::default()
                .borders(Borders::TOP)
                .border_style(Style::default().fg(border_color))
                .padding(Padding::horizontal(1))
                .style(Style::default().bg(theme::BG_BASE)),
        )
        .wrap(Wrap { trim: false });
    // `line_count` includes the 1-row top border of `Block`
    let content_lines = para.line_count(width.max(3)).saturating_sub(1).max(1);
    (para, content_lines)
}

fn compute_composer_cursor_pos(app: &App, area: Rect, scroll_y: usize) -> (u16, u16) {
    let inner_w = area.width.saturating_sub(2).max(1) as usize;
    let img_rows = usize::from(!app.pending_images.is_empty());
    let cursor = app.composer_cursor.min(app.composer.chars().count());

    let mut row = img_rows;
    let mut col = 2usize; // "❯ " or "  " prefix width
    for ch in app.composer.chars().take(cursor) {
        if ch == '\n' {
            row += 1;
            col = 2;
        } else {
            col += 1;
            if col >= inner_w {
                row += 1;
                col = 0;
            }
        }
    }

    let max_x = area.x.saturating_add(area.width.saturating_sub(2));
    let max_y = area.y.saturating_add(area.height.saturating_sub(1));
    let screen_x = area
        .x
        .saturating_add(1)
        .saturating_add(col as u16)
        .min(max_x);
    let screen_y = area
        .y
        .saturating_add(1)
        .saturating_add(row.saturating_sub(scroll_y) as u16)
        .min(max_y);
    (screen_x, screen_y)
}

fn draw_new_chat_modal(frame: &mut Frame, app: &App, m: &crate::app::NewChatModal) -> Rect {
    let area = centered_rect(60, 65, frame.area());
    frame.render_widget(Clear, area);

    let title = if m.searching {
        " New Chat — Search (type to filter · ↑/↓ select · Enter confirm · Esc clear) "
    } else {
        " New Chat (h/l Agent · j/k Project · / Search · p Perm · Enter Start · Esc) "
    };
    let block = Block::default()
        .title(title)
        .borders(Borders::ALL)
        .border_style(Style::default().fg(theme::ACCENT))
        .style(
            Style::default()
                .bg(theme::BG_SURFACE)
                .fg(theme::TEXT_PRIMARY),
        );
    let inner = block.inner(area);
    frame.render_widget(block, area);

    let chunks = Layout::default()
        .direction(Direction::Vertical)
        .constraints([
            Constraint::Length(2),
            Constraint::Length(2),
            Constraint::Length(3),
            Constraint::Min(4),
        ])
        .split(inner);

    let agy_style = if m.agent == AgentType::Agy {
        Style::default()
            .fg(theme::BG_BASE)
            .bg(theme::AGY)
            .add_modifier(Modifier::BOLD)
    } else {
        Style::default().fg(theme::TEXT_DIM)
    };
    let claude_style = if m.agent == AgentType::Claude {
        Style::default()
            .fg(theme::BG_BASE)
            .bg(theme::CLAUDE)
            .add_modifier(Modifier::BOLD)
    } else {
        Style::default().fg(theme::TEXT_DIM)
    };

    let opencode_style = if m.agent == AgentType::Opencode {
        Style::default()
            .fg(theme::BG_BASE)
            .bg(theme::OPENCODE)
            .add_modifier(Modifier::BOLD)
    } else {
        Style::default().fg(theme::TEXT_DIM)
    };
    let codex_style = if m.agent == AgentType::Codex {
        Style::default()
            .fg(theme::BG_BASE)
            .bg(theme::CODEX)
            .add_modifier(Modifier::BOLD)
    } else {
        Style::default().fg(theme::TEXT_DIM)
    };

    frame.render_widget(
        Paragraph::new(Line::from(vec![
            Span::styled(" Agent:  ", Style::default().fg(theme::TEXT_MUTED)),
            Span::styled(" agy ", agy_style),
            Span::raw("  "),
            Span::styled(" claude ", claude_style),
            Span::raw("  "),
            Span::styled(" opencode ", opencode_style),
            Span::raw("  "),
            Span::styled(" codex ", codex_style),
        ])),
        chunks[0],
    );

    let perm = ClaudePermissionMode::ALL[m.permission_idx].label();
    let perm_line = if m.agent == AgentType::Claude {
        Line::from(vec![
            Span::styled(" Permission [p]: ", Style::default().fg(theme::TEXT_MUTED)),
            Span::styled(perm, Style::default().fg(theme::AMBER_SOFT)),
        ])
    } else {
        Line::from(Span::styled(
            " Permission: (Claude only)",
            Style::default().fg(theme::TEXT_DIM),
        ))
    };
    frame.render_widget(Paragraph::new(perm_line), chunks[1]);

    let filtered = app.filtered_projects(&m.query);
    let search_border = if m.searching {
        Style::default().fg(theme::ACCENT)
    } else {
        Style::default().fg(theme::BORDER)
    };
    let search_line = if m.searching {
        Line::from(vec![
            Span::styled(
                " / ",
                Style::default()
                    .fg(theme::ACCENT)
                    .add_modifier(Modifier::BOLD),
            ),
            Span::styled(
                format!("{}█", m.query),
                Style::default().fg(theme::TEXT_PRIMARY),
            ),
            Span::styled(
                format!("  ({}/{})", filtered.len(), app.projects.len()),
                Style::default().fg(theme::TEXT_DIM),
            ),
        ])
    } else if !m.query.is_empty() {
        Line::from(vec![
            Span::styled(" / ", Style::default().fg(theme::AMBER_SOFT)),
            Span::styled(m.query.clone(), Style::default().fg(theme::TEXT_PRIMARY)),
            Span::styled(
                format!(
                    "  ({}/{})  [/ edit · Esc clear]",
                    filtered.len(),
                    app.projects.len()
                ),
                Style::default().fg(theme::TEXT_DIM),
            ),
        ])
    } else {
        Line::from(Span::styled(
            format!(
                " / Press '/' to search projects ({})...",
                app.projects.len()
            ),
            Style::default().fg(theme::TEXT_DIM),
        ))
    };
    frame.render_widget(
        Paragraph::new(search_line).block(
            Block::default()
                .borders(Borders::ALL)
                .border_style(search_border)
                .style(Style::default().bg(theme::BG_BASE)),
        ),
        chunks[2],
    );

    let items: Vec<ListItem> = if filtered.is_empty() {
        vec![ListItem::new(Line::from(Span::styled(
            "  No matching projects",
            Style::default().fg(theme::TEXT_DIM),
        )))]
    } else {
        filtered
            .iter()
            .map(|p| {
                ListItem::new(Line::from(vec![
                    Span::styled(
                        format!("  {}  ", p.name),
                        Style::default().fg(theme::TEXT_PRIMARY),
                    ),
                    Span::styled(
                        format!("({})", p.path),
                        Style::default().fg(theme::TEXT_DIM),
                    ),
                ]))
            })
            .collect()
    };
    let mut state = ListState::default();
    if !filtered.is_empty() {
        state.select(Some(m.project_idx.min(filtered.len() - 1)));
    }
    let list = List::new(items)
        .block(
            Block::default()
                .title(format!(
                    " Project ({}/{}) ",
                    filtered.len(),
                    app.projects.len()
                ))
                .borders(Borders::TOP)
                .border_style(Style::default().fg(theme::BORDER)),
        )
        .highlight_style(
            Style::default()
                .bg(theme::BG_ELEVATED)
                .add_modifier(Modifier::BOLD),
        );
    frame.render_stateful_widget(list, chunks[3], &mut state);
    area
}

fn draw_model_picker_modal(frame: &mut Frame, m: &crate::app::ModelPickerModal) -> Rect {
    let area = centered_rect(60, 60, frame.area());
    frame.render_widget(Clear, area);

    let block = Block::default()
        .title(" Select Model (j/k · Enter Apply · Esc Cancel) ")
        .borders(Borders::ALL)
        .border_style(Style::default().fg(theme::ACCENT))
        .style(
            Style::default()
                .bg(theme::BG_SURFACE)
                .fg(theme::TEXT_PRIMARY),
        );

    if m.loading {
        frame.render_widget(Paragraph::new(" Loading models...").block(block), area);
        return area;
    }
    if let Some(ref err) = m.error {
        frame.render_widget(
            Paragraph::new(format!(" Error: {err}"))
                .style(Style::default().fg(theme::RED))
                .block(block),
            area,
        );
        return area;
    }

    let items: Vec<ListItem> = m
        .models
        .iter()
        .map(|opt| {
            let desc = opt.description.as_deref().unwrap_or("");
            ListItem::new(Line::from(vec![
                Span::styled(
                    format!(" {} ", opt.label),
                    Style::default()
                        .fg(theme::TEXT_PRIMARY)
                        .add_modifier(Modifier::BOLD),
                ),
                Span::styled(
                    format!("[{}] ", opt.group),
                    Style::default().fg(theme::CLAUDE),
                ),
                Span::styled(desc, Style::default().fg(theme::TEXT_DIM)),
            ]))
        })
        .collect();
    let mut state = ListState::default();
    if !items.is_empty() {
        state.select(Some(m.selected.min(items.len() - 1)));
    }
    let list = List::new(items)
        .block(block)
        .highlight_style(Style::default().bg(theme::BG_ELEVATED));
    frame.render_stateful_widget(list, area, &mut state);
    area
}

/// Inline slash-command autocomplete, drawn just above the composer.
fn draw_slash_autocomplete(frame: &mut Frame, app: &App, chat: Rect, composer: Rect) {
    let groups = app.slash_entries();
    if groups.is_empty() {
        return;
    }
    let mut rows: Vec<Line> = Vec::new();
    let mut sel_row = 0usize;
    let mut idx = 0usize;
    let selected = app.slash_selected.min(
        groups
            .iter()
            .map(|g| g.entries.len())
            .sum::<usize>()
            .saturating_sub(1),
    );
    for g in &groups {
        rows.push(Line::from(Span::styled(
            format!(" {}", g.title),
            Style::default()
                .fg(theme::ACCENT)
                .add_modifier(Modifier::BOLD),
        )));
        for e in &g.entries {
            let is_sel = idx == selected;
            if is_sel {
                sel_row = rows.len();
            }
            let style = if is_sel {
                Style::default()
                    .fg(theme::TEXT_BODY)
                    .bg(theme::BG_BASE)
                    .add_modifier(Modifier::BOLD)
            } else {
                Style::default().fg(theme::TEXT_BODY)
            };
            rows.push(Line::from(vec![
                Span::styled(if is_sel { " ▶ " } else { "   " }, style),
                Span::styled(format!("{:<14} ", e.label), style),
                Span::styled(e.description, Style::default().fg(theme::TEXT_DIM)),
            ]));
            idx += 1;
        }
    }
    let max_h = chat.height.saturating_sub(1).max(3);
    let height = ((rows.len() + 2) as u16).min(max_h).min(14);
    let inner_h = height.saturating_sub(2) as usize;
    let offset = (sel_row + 1).saturating_sub(inner_h);
    let width = composer.width.min(64);
    let area = Rect {
        x: composer.x,
        y: composer.y.saturating_sub(height).max(chat.y),
        width,
        height: height.min(composer.y.saturating_sub(chat.y).max(3)),
    };
    frame.render_widget(Clear, area);
    let visible: Vec<Line> = rows.into_iter().skip(offset).collect();
    frame.render_widget(
        Paragraph::new(visible).block(
            Block::default()
                .borders(Borders::ALL)
                .border_style(Style::default().fg(theme::ACCENT))
                .style(Style::default().bg(theme::BG_SURFACE).fg(theme::TEXT_BODY)),
        ),
        area,
    );
}

/// Generic nested popup menu, centered.
fn draw_popup_modal(frame: &mut Frame, popup: &crate::popup::Popup) -> Rect {
    use crate::popup::ItemKind;
    let items = popup.items();
    let screen = frame.area();
    let width = 64
        .min(screen.width.saturating_sub(2))
        .max(20)
        .min(screen.width);
    let height = ((items.len() + 4) as u16)
        .min(screen.height.saturating_sub(2))
        .max(5)
        .min(screen.height);
    let area = Rect {
        x: screen.x + screen.width.saturating_sub(width) / 2,
        y: screen.y + screen.height.saturating_sub(height) / 2,
        width,
        height,
    };
    frame.render_widget(Clear, area);
    let inner_w = width.saturating_sub(2) as usize;
    let visible = height.saturating_sub(4) as usize;
    let sel = popup.selected.min(items.len().saturating_sub(1));
    let offset = (sel + 1).saturating_sub(visible);
    let mut lines: Vec<Line> = Vec::new();
    for (i, it) in items.iter().enumerate().skip(offset).take(visible) {
        let is_sel = i == sel;
        let style = if is_sel {
            Style::default()
                .fg(theme::TEXT_BODY)
                .bg(theme::BG_BASE)
                .add_modifier(Modifier::BOLD)
        } else {
            Style::default().fg(theme::TEXT_BODY)
        };
        let value = match (&it.kind, &it.value) {
            (ItemKind::Toggle { on, .. }, _) => (if *on { "on" } else { "off" }).to_string(),
            (_, Some(v)) => v.clone(),
            _ => String::new(),
        };
        let arrow = if matches!(it.kind, ItemKind::Submenu(_)) {
            " ›"
        } else {
            ""
        };
        let right = format!("{value}{arrow}");
        let right_w = right.chars().count();
        let label_w = inner_w.saturating_sub(right_w + 5).max(4);
        let mut label: String = it.label.chars().take(label_w).collect();
        let pad = label_w.saturating_sub(label.chars().count());
        label.push_str(&" ".repeat(pad));
        lines.push(Line::from(vec![
            Span::styled(if is_sel { " ▶ " } else { "   " }, style),
            Span::styled(label, style),
            Span::styled(format!("  {right}"), Style::default().fg(theme::TEXT_DIM)),
        ]));
    }
    lines.push(Line::from(""));
    lines.push(Line::from(Span::styled(
        popup
            .hint
            .clone()
            .unwrap_or_else(|| " ↑↓ move · Enter/→ open · Space toggle · Esc back".to_string()),
        Style::default().fg(theme::TEXT_DIM),
    )));
    frame.render_widget(
        Paragraph::new(lines).block(
            Block::default()
                .title(format!(" {} ", popup.current_title()))
                .borders(Borders::ALL)
                .border_style(Style::default().fg(theme::ACCENT))
                .style(Style::default().bg(theme::BG_SURFACE).fg(theme::TEXT_BODY)),
        ),
        area,
    );
    area
}

fn truncate_one_line(s: &str, max: usize) -> String {
    let flat: String = s
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    if flat.chars().count() <= max {
        return flat;
    }
    let mut out: String = flat.chars().take(max.saturating_sub(1)).collect();
    out.push('…');
    out
}

/// Single-line input (energy price, extra watts, provider key).
fn draw_input_modal(frame: &mut Frame, m: &crate::settings::InputModal) -> Rect {
    let screen = frame.area();
    let width = 60
        .min(screen.width.saturating_sub(2))
        .max(20)
        .min(screen.width);
    let height = 8.min(screen.height);
    let area = Rect {
        x: screen.x + screen.width.saturating_sub(width) / 2,
        y: screen.y + screen.height.saturating_sub(height) / 2,
        width,
        height,
    };
    frame.render_widget(Clear, area);
    // Keep the tail of long input visible, leaving room for "> " and the cursor.
    let room = (width as usize).saturating_sub(6).max(1);
    let shown = m.display();
    let n = shown.chars().count();
    let tail: String = shown.chars().skip(n.saturating_sub(room)).collect();
    let mut lines = vec![
        Line::from(Span::styled(
            format!(" {}", m.prompt),
            Style::default().fg(theme::TEXT_DIM),
        )),
        Line::from(""),
        Line::from(vec![
            Span::styled(" > ", Style::default().fg(theme::ACCENT)),
            Span::styled(tail, Style::default().fg(theme::TEXT_BODY)),
            Span::styled("▏", Style::default().fg(theme::ACCENT)),
        ]),
        Line::from(""),
    ];
    lines.push(match &m.error {
        Some(e) => Line::from(Span::styled(
            truncate_one_line(&format!(" ⚠ {e}"), (width as usize).saturating_sub(2)),
            Style::default().fg(theme::RED),
        )),
        None => Line::from(""),
    });
    lines.push(Line::from(Span::styled(
        " Enter save · Esc cancel",
        Style::default().fg(theme::TEXT_DIM),
    )));
    frame.render_widget(
        Paragraph::new(lines).wrap(Wrap { trim: false }).block(
            Block::default()
                .title(format!(" {} ", m.title))
                .borders(Borders::ALL)
                .border_style(Style::default().fg(theme::ACCENT))
                .style(Style::default().bg(theme::BG_SURFACE).fg(theme::TEXT_BODY)),
        ),
        area,
    );
    area
}

/// Handoff step 2: preview of the carried-over context plus the "Next request" input.
fn draw_handoff_modal(frame: &mut Frame, m: &crate::handoff::HandoffModal) -> Rect {
    let screen = frame.area();
    let area = crate::handoff::modal_rect(screen);
    frame.render_widget(Clear, area);
    let block = Block::default()
        .title(format!(
            " Handoff → {} ({}) ",
            m.target.label(),
            crate::handoff::subscription_subtitle(m.target)
        ))
        .borders(Borders::ALL)
        .border_style(Style::default().fg(theme::ACCENT))
        .style(Style::default().bg(theme::BG_SURFACE).fg(theme::TEXT_BODY));
    let inner = block.inner(area);
    frame.render_widget(block, area);

    let g = crate::handoff::geometry(area, &m.next_request);
    let chunks = Layout::default()
        .direction(Direction::Vertical)
        .constraints([
            Constraint::Min(1),
            Constraint::Length(1),
            Constraint::Length(g.input_h as u16),
            Constraint::Length(1),
        ])
        .split(inner);

    let preview = m.preview_lines(g.inner_w);
    let visible = chunks[0].height as usize;
    let scroll = m.scroll.min(preview.len().saturating_sub(visible.max(1)));
    let lines: Vec<Line> = preview
        .iter()
        .skip(scroll)
        .take(visible)
        .map(|(is_heading, text)| {
            if *is_heading {
                Line::from(Span::styled(
                    text.clone(),
                    Style::default()
                        .fg(theme::ACCENT)
                        .add_modifier(Modifier::BOLD),
                ))
            } else {
                Line::from(Span::styled(
                    text.clone(),
                    Style::default().fg(theme::TEXT_MUTED),
                ))
            }
        })
        .collect();
    frame.render_widget(Paragraph::new(lines), chunks[0]);

    frame.render_widget(
        Paragraph::new(Span::styled(
            "Next request (empty: continue the unfinished task)",
            Style::default().fg(theme::TEXT_DIM),
        )),
        chunks[1],
    );
    // Wrapped input; the last rows stay visible and the cursor sits at the end.
    let mut rows: Vec<String> = m
        .next_request
        .split('\n')
        .flat_map(|l| crate::handoff::wrap_hard(l, g.inner_w.saturating_sub(1).max(1)))
        .collect();
    if let Some(last) = rows.last_mut() {
        last.push('▏');
    }
    let skip = rows.len().saturating_sub(g.input_h);
    let shown: Vec<Line> = rows.into_iter().skip(skip).map(Line::from).collect();
    frame.render_widget(
        Paragraph::new(shown).style(Style::default().fg(theme::TEXT_PRIMARY)),
        chunks[2],
    );
    frame.render_widget(
        Paragraph::new(Span::styled(
            "Enter send · Alt+Enter newline · PgUp/PgDn scroll · Esc back",
            Style::default().fg(theme::TEXT_DIM),
        )),
        chunks[3],
    );
    area
}

fn draw_system_modal(frame: &mut Frame, app: &App) -> Rect {
    let area = centered_rect(65, 65, frame.area());
    frame.render_widget(Clear, area);

    let block = Block::default()
        .title(" System & Energy Monitor (r Refresh · Esc Close) ")
        .borders(Borders::ALL)
        .border_style(Style::default().fg(theme::ACCENT))
        .style(
            Style::default()
                .bg(theme::BG_SURFACE)
                .fg(theme::TEXT_PRIMARY),
        );

    let Some(ref s) = app.system else {
        frame.render_widget(Paragraph::new(" Loading metrics...").block(block), area);
        return area;
    };

    let cpu = s
        .cpu
        .usage_percent
        .map(|v| format!("{v:.1}%"))
        .unwrap_or_else(|| "n/a".into());
    let ram_used = s.memory.used_bytes as f64 / (1024.0 * 1024.0 * 1024.0);
    let ram_tot = s.memory.total_bytes as f64 / (1024.0 * 1024.0 * 1024.0);
    let cpu_t = s
        .temperatures
        .cpu_c
        .map(|v| format!("{v:.1}°C"))
        .unwrap_or_else(|| "-".into());
    let gpu_t = s
        .temperatures
        .gpu_c
        .map(|v| format!("{v:.1}°C"))
        .unwrap_or_else(|| "-".into());
    let nvme_t = s
        .temperatures
        .nvme_c
        .map(|v| format!("{v:.1}°C"))
        .unwrap_or_else(|| "-".into());
    let fan = s
        .fan_rpm
        .map(|v| format!("{v} RPM"))
        .unwrap_or_else(|| "-".into());

    let mut lines = vec![
        Line::from(Span::styled(
            format!(
                " Host: {}  (uptime: {}h {}m)",
                s.hostname,
                s.uptime_seconds / 3600,
                (s.uptime_seconds % 3600) / 60
            ),
            Style::default()
                .fg(theme::TEXT_PRIMARY)
                .add_modifier(Modifier::BOLD),
        )),
        Line::from(""),
        Line::from(format!(
            " CPU: {} ({} cores)  Load: {:.2}, {:.2}, {:.2}",
            cpu, s.cpu.cores, s.cpu.load_avg[0], s.cpu.load_avg[1], s.cpu.load_avg[2]
        )),
        Line::from(format!(
            " RAM: {:.2} / {:.2} GiB ({:.1}%)",
            ram_used, ram_tot, s.memory.used_percent
        )),
        Line::from(format!(
            " Temps: CPU {cpu_t}  │  GPU {gpu_t}  │  NVMe {nvme_t}  │  Fan: {fan}"
        )),
    ];
    if s.battery.present {
        let cap = s
            .battery
            .capacity_percent
            .map(|v| format!("{v:.0}%"))
            .unwrap_or_else(|| "-".into());
        let st = s.battery.status.as_deref().unwrap_or("-");
        lines.push(Line::from(format!(" Battery: {cap} ({st})")));
    }
    lines.extend([
        Line::from(""),
        Line::from(Span::styled(
            format!(
                " Power: {:.1} W  (source: {}, overhead: {:.1} W)",
                s.power.current_watts, s.power.source, s.power.overhead_watts
            ),
            Style::default().fg(theme::AMBER_SOFT),
        )),
        Line::from(format!(" Energy price: €{:.3}/kWh", s.energy.price_per_kwh)),
        Line::from(format!(
            " Today ({}): {:.3} kWh  →  €{:.3}  (proj: €{:.2}/day)",
            s.energy.today_key,
            s.energy.today_kwh,
            s.energy.today_cost_eur,
            s.energy.projected_day_cost_eur
        )),
        Line::from(format!(
            " Month ({}): {:.3} kWh  →  €{:.2}  (proj: €{:.2}/mo)",
            s.energy.month_key,
            s.energy.month_kwh,
            s.energy.month_cost_eur,
            s.energy.projected_month_cost_eur
        )),
    ]);

    frame.render_widget(
        Paragraph::new(lines)
            .block(block)
            .wrap(Wrap { trim: false }),
        area,
    );
    area
}

fn draw_help_modal(frame: &mut Frame) -> Rect {
    let area = centered_rect(64, 72, frame.area());
    frame.render_widget(Clear, area);

    let lines = vec![
        Line::from(Span::styled(
            " Vim Navigation",
            Style::default()
                .fg(theme::ACCENT)
                .add_modifier(Modifier::BOLD),
        )),
        Line::from("   h / l · Ctrl+w h/j/k/l  Switch panes (Sidebar / Chat / Composer)"),
        Line::from("   j / k                   Move selection / scroll chat"),
        Line::from("   Ctrl+d / Ctrl+u         Half-page down / up"),
        Line::from("   Ctrl+f / Ctrl+b         Full-page down / up"),
        Line::from("   gg / G                  Jump to top / bottom"),
        Line::from("   /                       Filter sessions (Esc to clear)"),
        Line::from(""),
        Line::from(Span::styled(
            " Vim Composer",
            Style::default()
                .fg(theme::ACCENT)
                .add_modifier(Modifier::BOLD),
        )),
        Line::from("   i / a / I / A / o       Enter Composer in INSERT mode"),
        Line::from("   Esc (in INSERT)         Switch to Composer NORMAL mode"),
        Line::from("   h/l/w/b/e/0/$           Move cursor in NORMAL mode"),
        Line::from("   x / dd / D / C          Delete char / clear / delete or change to end"),
        Line::from("   Ctrl+w / Ctrl+u         Delete word / clear to start (INSERT)"),
        Line::from("   Ctrl+v / Ctrl+x         Paste image from clipboard / remove last image"),
        Line::from("   Enter / Alt+Enter       Send message / insert newline"),
        Line::from(""),
        Line::from(Span::styled(
            " Mouse & Actions",
            Style::default()
                .fg(theme::ACCENT)
                .add_modifier(Modifier::BOLD),
        )),
        Line::from(
            "   / (in composer)         Commands: /model /sub /handoff /copy /chats /new /new-in /system /help /cancel /quit",
        ),
        Line::from(
            "                           Agent commands (/compact, /plan...) are sent to the agent",
        ),
        Line::from("   Up/Down · Tab · Enter   Autocomplete: move / complete / run (Esc closes)"),
        Line::from("   y / Y                   Copy last reply / last code block to clipboard"),
        Line::from("   M · Shift+Drag          Toggle mouse capture / select text directly"),
        Line::from("   Click / Scroll          Select chats, focus panes, scroll, close modals"),
        Line::from(
            "   b / Alt+e  Sidebar · n  New chat · N  New chat in folder · f  Filter agent · m  Model · c  Chrome · t  Details",
        ),
        Line::from("   1..9  Quick replies · s  System/Energy"),
        Line::from("   x / Ctrl+C  Cancel turn · r  Refresh · q / ZZ  Quit"),
    ];

    let p = Paragraph::new(lines).block(
        Block::default()
            .title(" LazyHelm Keybindings (Esc / q to close) ")
            .borders(Borders::ALL)
            .border_style(Style::default().fg(theme::ACCENT))
            .style(Style::default().bg(theme::BG_SURFACE).fg(theme::TEXT_BODY)),
    );
    frame.render_widget(p, area);
    area
}

fn centered_rect(percent_x: u16, percent_y: u16, r: Rect) -> Rect {
    let popup_layout = Layout::default()
        .direction(Direction::Vertical)
        .constraints([
            Constraint::Percentage((100 - percent_y) / 2),
            Constraint::Percentage(percent_y),
            Constraint::Percentage((100 - percent_y) / 2),
        ])
        .split(r);

    Layout::default()
        .direction(Direction::Horizontal)
        .constraints([
            Constraint::Percentage((100 - percent_x) / 2),
            Constraint::Percentage(percent_x),
            Constraint::Percentage((100 - percent_x) / 2),
        ])
        .split(popup_layout[1])[1]
}

fn truncate(s: &str, max_chars: usize) -> String {
    let count = s.chars().count();
    if count <= max_chars {
        s.to_string()
    } else {
        let truncated: String = s.chars().take(max_chars.saturating_sub(1)).collect();
        format!("{truncated}…")
    }
}

fn parse_attached_image_marker(trimmed: &str) -> Option<String> {
    let rest = trimmed
        .strip_prefix("[Attached image:")?
        .strip_suffix(']')?
        .trim();
    let path_part = rest.split(" — ").next().unwrap_or(rest).trim();
    let name = std::path::Path::new(path_part)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or(path_part);
    Some(name.to_string())
}

fn wrap_line(line: &str, max_chars: usize) -> Vec<String> {
    if max_chars == 0 {
        return vec![line.to_string()];
    }
    let mut out: Vec<String> = Vec::new();
    let mut current = String::new();
    let mut current_len = 0usize;

    for word in line.split_whitespace() {
        let wlen = word.chars().count();
        if current_len == 0 {
            if wlen <= max_chars {
                current.push_str(word);
                current_len = wlen;
            } else {
                // Hard-break words longer than max_chars
                let chars: Vec<char> = word.chars().collect();
                for chunk in chars.chunks(max_chars) {
                    let s: String = chunk.iter().collect();
                    if chunk.len() == max_chars {
                        out.push(s);
                    } else {
                        current = s;
                        current_len = chunk.len();
                    }
                }
            }
        } else if current_len + 1 + wlen <= max_chars {
            current.push(' ');
            current.push_str(word);
            current_len += 1 + wlen;
        } else {
            out.push(std::mem::take(&mut current));
            current_len = 0;
            if wlen <= max_chars {
                current.push_str(word);
                current_len = wlen;
            } else {
                let chars: Vec<char> = word.chars().collect();
                for chunk in chars.chunks(max_chars) {
                    let s: String = chunk.iter().collect();
                    if chunk.len() == max_chars {
                        out.push(s);
                    } else {
                        current = s;
                        current_len = chunk.len();
                    }
                }
            }
        }
    }

    if !current.is_empty() || out.is_empty() {
        out.push(current);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wraps_long_user_lines_within_width() {
        let wrapped = wrap_line("su lazyhelm, dovresti mettere la seconda riga affianco", 20);
        assert!(wrapped.len() >= 3);
        for seg in &wrapped {
            assert!(seg.chars().count() <= 20, "segment too wide: {seg}");
        }
    }

    #[test]
    fn parses_attached_image_marker() {
        let m = "[Attached image: /home/francesco/.cache/shellgui/uploads/123-clipboard-1.png — inspect this image file with read_file]";
        assert_eq!(
            parse_attached_image_marker(m).as_deref(),
            Some("123-clipboard-1.png")
        );
        assert_eq!(parse_attached_image_marker("normal text"), None);
    }
}
