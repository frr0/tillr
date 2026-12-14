use crate::app::{App, ComposerMode, Focus, Modal, char_to_byte_idx};
use crate::markdown::render_markdown;
use crate::protocol::{AgentType, ClaudePermissionMode, MessageRole, SessionStatus, ToolStatus};
use ratatui::Frame;
use ratatui::layout::{Constraint, Direction, Layout, Rect};
use ratatui::style::{Color, Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{Block, Borders, Clear, List, ListItem, ListState, Paragraph, Wrap};

/// Exact color palette from Helm mobile APK (`packages/mobile`).
mod theme {
    use ratatui::style::Color;

    pub const BG_BASE: Color = Color::Rgb(23, 23, 21); // #171715
    pub const BG_SURFACE: Color = Color::Rgb(33, 32, 30); // #21201e
    pub const BG_ELEVATED: Color = Color::Rgb(42, 41, 38); // #2a2926
    pub const BORDER: Color = Color::Rgb(54, 53, 49); // subtle white/[0.06] on #171715
    pub const ACCENT: Color = Color::Rgb(217, 119, 87); // #d97757 Helm terracotta
    pub const AGY: Color = Color::Rgb(125, 211, 252); // sky-300 #7dd3fc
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
            Constraint::Length(3), // Top telemetry + quota bar
            Constraint::Min(10),   // Main workspace
            Constraint::Length(1), // Footer status + key hints
        ])
        .split(frame.area());

    app.layout.header = root[0];
    draw_header(frame, app, root[0]);

    if app.show_sidebar {
        let body = Layout::default()
            .direction(Direction::Horizontal)
            .constraints([Constraint::Length(34), Constraint::Min(40)])
            .split(root[1]);

        app.layout.sidebar = body[0];
        draw_sidebar(frame, app, body[0]);
        draw_chat_area(frame, app, body[1]);
    } else {
        app.layout.sidebar = Rect::default();
        draw_chat_area(frame, app, root[1]);
    }
    draw_footer(frame, app, root[2]);

    app.layout.modal = None;
    if let Some(modal) = app.modal.clone() {
        let modal_rect = match modal {
            Modal::NewChat(ref m) => draw_new_chat_modal(frame, app, m),
            Modal::ModelPicker(ref m) => draw_model_picker_modal(frame, m),
            Modal::QuickTerminal(ref m) => draw_quick_terminal_modal(frame, app, m),
            Modal::SystemDetail => draw_system_modal(frame, app),
            Modal::Help => draw_help_modal(frame),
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

fn draw_header(frame: &mut Frame, app: &App, area: Rect) {
    let status_dot = if app.daemon_online {
        Span::styled(
            "● ONLINE",
            Style::default()
                .fg(theme::EMERALD)
                .add_modifier(Modifier::BOLD),
        )
    } else {
        Span::styled(
            "● OFFLINE",
            Style::default().fg(theme::RED).add_modifier(Modifier::BOLD),
        )
    };

    let mut spans = vec![
        Span::styled(
            " LazyHelm ",
            Style::default()
                .fg(theme::BG_BASE)
                .bg(theme::ACCENT)
                .add_modifier(Modifier::BOLD),
        ),
        Span::raw(" "),
        status_dot,
        Span::styled("  │  ", Style::default().fg(theme::BORDER)),
    ];

    if let Some(ref q) = app.quota {
        push_quota_spans(
            &mut spans,
            "AGY",
            theme::AGY,
            q.agy.five_hour_remaining,
            q.agy.weekly_remaining,
        );
        if let Some(ref sec) = q.agy.secondary
            && (sec.five_hour_remaining.is_some() || sec.weekly_remaining.is_some())
        {
            spans.push(Span::styled(" (+", Style::default().fg(theme::TEXT_DIM)));
            push_quota_spans(
                &mut spans,
                &sec.label,
                theme::CLAUDE,
                sec.five_hour_remaining,
                sec.weekly_remaining,
            );
            spans.push(Span::styled(")", Style::default().fg(theme::TEXT_DIM)));
        }
        spans.push(Span::raw("  "));
        push_quota_spans(
            &mut spans,
            "CLAUDE",
            theme::CLAUDE,
            q.claude.five_hour_remaining,
            q.claude.weekly_remaining,
        );
    } else {
        spans.push(Span::styled(
            "quota: ...",
            Style::default().fg(theme::TEXT_DIM),
        ));
    }

    spans.push(Span::styled("  │  ", Style::default().fg(theme::BORDER)));

    if let Some(ref sys) = app.system {
        let cpu = sys
            .cpu
            .usage_percent
            .map(|v| format!("{v:.0}%"))
            .unwrap_or_else(|| "-".into());
        let temp = sys
            .temperatures
            .cpu_c
            .map(|v| format!("{v:.0}°C"))
            .unwrap_or_else(|| "-".into());
        let ram_gb = sys.memory.used_bytes as f64 / (1024.0 * 1024.0 * 1024.0);
        let tot_gb = sys.memory.total_bytes as f64 / (1024.0 * 1024.0 * 1024.0);
        spans.push(Span::styled(
            format!(
                "CPU {cpu} ({temp})  RAM {ram_gb:.1}/{tot_gb:.0}G  {:.1}W  €{:.2}/d",
                sys.power.current_watts, sys.energy.today_cost_eur
            ),
            Style::default().fg(theme::TEXT_MUTED),
        ));
    } else {
        spans.push(Span::styled(
            "sys: ...",
            Style::default().fg(theme::TEXT_DIM),
        ));
    }

    let block = Block::default()
        .borders(Borders::ALL)
        .border_style(Style::default().fg(theme::BORDER))
        .style(Style::default().bg(theme::BG_SURFACE).fg(theme::TEXT_PRIMARY));
    let p = Paragraph::new(Line::from(spans)).block(block);
    frame.render_widget(p, area);
}

fn draw_sidebar(frame: &mut Frame, app: &mut App, area: Rect) {
    let border_style = if app.focus == Focus::Sidebar {
        Style::default().fg(theme::ACCENT)
    } else {
        Style::default().fg(theme::BORDER)
    };

    let filtered = app.filtered_conversations();
    let title = if app.searching {
        format!(" /{}█ ", app.search_query)
    } else if !app.search_query.is_empty() {
        format!(
            " Sessions [{}] /{} ({}) ",
            app.agent_filter.label(),
            app.search_query,
            filtered.len()
        )
    } else {
        format!(
            " Sessions [{}] ({}) [f · /] ",
            app.agent_filter.label(),
            filtered.len()
        )
    };

    let items: Vec<ListItem> = filtered
        .iter()
        .map(|conv| {
            let badge_color = match conv.agent {
                AgentType::Agy => theme::AGY,
                AgentType::Claude => theme::CLAUDE,
            };
            let run_dot = if conv.running {
                Span::styled("● ", Style::default().fg(theme::EMERALD))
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
                    format!("[{}] ", conv.agent.label()),
                    Style::default()
                        .fg(badge_color)
                        .add_modifier(Modifier::BOLD),
                ),
                Span::styled(
                    truncate(&conv.title, 22),
                    Style::default().fg(theme::TEXT_PRIMARY),
                ),
            ]);
            let line2 = Line::from(vec![
                Span::raw("    "),
                Span::styled(truncate(proj, 26), Style::default().fg(theme::TEXT_DIM)),
            ]);
            ListItem::new(vec![line1, line2])
        })
        .collect();

    let list = List::new(items)
        .block(
            Block::default()
                .title(Span::styled(
                    title,
                    Style::default()
                        .fg(if app.focus == Focus::Sidebar {
                            theme::TEXT_PRIMARY
                        } else {
                            theme::TEXT_MUTED
                        })
                        .add_modifier(Modifier::BOLD),
                ))
                .borders(Borders::ALL)
                .border_style(border_style)
                .style(Style::default().bg(theme::BG_SURFACE)),
        )
        .highlight_style(
            Style::default()
                .bg(theme::BG_ELEVATED)
                .add_modifier(Modifier::BOLD),
        );

    let mut state = ListState::default();
    *state.offset_mut() = app.sidebar_offset;
    if !filtered.is_empty() {
        state.select(Some(app.selected_conv_idx.min(filtered.len() - 1)));
    }
    frame.render_stateful_widget(list, area, &mut state);
    app.sidebar_offset = state.offset();
}

fn draw_chat_area(frame: &mut Frame, app: &mut App, area: Rect) {
    let chunks = Layout::default()
        .direction(Direction::Vertical)
        .constraints([
            Constraint::Length(3), // Session settings bar
            Constraint::Min(6),    // Messages stream
            Constraint::Length(5), // Composer
        ])
        .split(area);

    app.layout.session_bar = chunks[0];
    app.layout.chat = chunks[1];
    app.layout.composer = chunks[2];

    draw_session_bar(frame, app, chunks[0]);
    draw_messages(frame, app, chunks[1]);
    draw_composer(frame, app, chunks[2]);
}

fn draw_session_bar(frame: &mut Frame, app: &App, area: Rect) {
    let line = if let Some(ref s) = app.active_session {
        let status_span = match s.status {
            SessionStatus::Running => Span::styled(
                " RUNNING ",
                Style::default()
                    .fg(theme::BG_BASE)
                    .bg(theme::ACCENT)
                    .add_modifier(Modifier::BOLD),
            ),
            SessionStatus::Idle => Span::styled(
                " IDLE ",
                Style::default()
                    .fg(theme::BG_BASE)
                    .bg(theme::EMERALD)
                    .add_modifier(Modifier::BOLD),
            ),
        };
        let model = s.model.as_deref().unwrap_or("default");
        let agent_color = match s.agent {
            AgentType::Agy => theme::AGY,
            AgentType::Claude => theme::CLAUDE,
        };
        let mut spans = vec![
            status_span,
            Span::raw(" "),
            Span::styled(
                format!("[{}] ", s.agent.label()),
                Style::default()
                    .fg(agent_color)
                    .add_modifier(Modifier::BOLD),
            ),
            Span::styled(
                &s.title,
                Style::default()
                    .fg(theme::TEXT_PRIMARY)
                    .add_modifier(Modifier::BOLD),
            ),
            Span::styled("  │  model: ", Style::default().fg(theme::TEXT_DIM)),
            Span::styled(model, Style::default().fg(theme::CLAUDE)),
            Span::styled(" [m]", Style::default().fg(theme::TEXT_DIM)),
        ];
        if s.agent == AgentType::Claude {
            spans.push(Span::styled("  │  chrome: ", Style::default().fg(theme::TEXT_DIM)));
            spans.push(Span::styled(
                if s.chrome { "ON" } else { "OFF" },
                Style::default().fg(if s.chrome {
                    theme::EMERALD
                } else {
                    theme::TEXT_DIM
                }),
            ));
            spans.push(Span::styled(" [c]", Style::default().fg(theme::TEXT_DIM)));
        }
        spans.push(Span::styled("  │  details: ", Style::default().fg(theme::TEXT_DIM)));
        spans.push(Span::styled(
            if app.show_details { "ON" } else { "OFF" },
            Style::default().fg(if app.show_details {
                theme::AMBER
            } else {
                theme::TEXT_DIM
            }),
        ));
        spans.push(Span::styled(" [t]", Style::default().fg(theme::TEXT_DIM)));
        Line::from(spans)
    } else {
        Line::from(Span::styled(
            " No active session — select one from the sidebar or press 'n' for New Chat",
            Style::default().fg(theme::TEXT_DIM),
        ))
    };

    let p = Paragraph::new(line).block(
        Block::default()
            .borders(Borders::ALL)
            .border_style(Style::default().fg(theme::BORDER))
            .style(Style::default().bg(theme::BG_SURFACE)),
    );
    frame.render_widget(p, area);
}

fn draw_messages(frame: &mut Frame, app: &mut App, area: Rect) {
    let border_style = if app.focus == Focus::Chat {
        Style::default().fg(theme::ACCENT)
    } else {
        Style::default().fg(theme::BORDER)
    };

    let inner_width = area.width.saturating_sub(2);
    let inner_height = area.height.saturating_sub(2) as usize;
    let sep_width = (inner_width as usize).saturating_sub(4).clamp(10, 80);
    let divider = "─".repeat(sep_width);

    let agent_color = app
        .active_session
        .as_ref()
        .map(|s| match s.agent {
            AgentType::Agy => theme::AGY,
            AgentType::Claude => theme::CLAUDE,
        })
        .unwrap_or(theme::CLAUDE);

    let mut lines: Vec<Line> = Vec::new();
    if app.messages.is_empty() {
        lines.push(Line::from(""));
        lines.push(Line::from(Span::styled(
            "  No messages yet. Press 'i' to type a prompt or 'n' to start a new chat.",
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
                        let mut spans = vec![Span::styled("  ┃ ", Style::default().fg(theme::ACCENT))];
                        for img in imgs {
                            spans.push(Span::styled(
                                format!(" 🖼 {} ", img.name),
                                Style::default()
                                    .fg(theme::AGY)
                                    .bg(theme::BG_SURFACE),
                            ));
                            spans.push(Span::raw(" "));
                        }
                        lines.push(Line::from(spans));
                    }
                    for l in msg.text.lines() {
                        lines.push(Line::from(vec![
                            Span::styled("  ┃ ", Style::default().fg(theme::ACCENT)),
                            Span::styled(
                                format!(" {l} "),
                                Style::default()
                                    .fg(theme::TEXT_PRIMARY)
                                    .bg(theme::BG_ELEVATED),
                            ),
                        ]));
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

    let block = Block::default()
        .title(Span::styled(
            " Chat (j/k scroll · G bottom · t details) ",
            Style::default().fg(if app.focus == Focus::Chat {
                theme::TEXT_PRIMARY
            } else {
                theme::TEXT_MUTED
            }),
        ))
        .borders(Borders::ALL)
        .border_style(border_style)
        .style(Style::default().bg(theme::BG_BASE));

    let paragraph = Paragraph::new(lines)
        .block(block)
        .wrap(Wrap { trim: false });

    // Compute exact wrapped visual height so auto-scroll always reaches the true bottom
    let total_visual_lines = paragraph.line_count(inner_width);
    let max_scroll = total_visual_lines.saturating_sub(inner_height);
    app.chat_max_scroll = max_scroll;
    if app.auto_scroll {
        app.chat_scroll = max_scroll;
    } else if app.chat_scroll > max_scroll {
        app.chat_scroll = max_scroll;
    }

    let scroll_y = app.chat_scroll.min(u16::MAX as usize) as u16;
    frame.render_widget(paragraph.scroll((scroll_y, 0)), area);
}

fn draw_composer(frame: &mut Frame, app: &App, area: Rect) {
    let is_focused = app.focus == Focus::Composer;
    let border_style = if !is_focused {
        Style::default().fg(theme::BORDER)
    } else if app.composer_mode == ComposerMode::Insert {
        Style::default().fg(theme::ACCENT)
    } else {
        Style::default().fg(theme::AMBER)
    };
    let title = if !is_focused {
        " Composer (i/a/A/o insert · Ctrl+v paste img) ".to_string()
    } else if app.composer_mode == ComposerMode::Insert {
        if app.pending_images.is_empty() {
            " Composer [INSERT] (Enter send · Ctrl+v img · Alt+Enter newline · Esc NORMAL) ".to_string()
        } else {
            format!(
                " Composer [INSERT] · {} img (Ctrl+v add · Ctrl+x remove · Enter send) ",
                app.pending_images.len()
            )
        }
    } else {
        " Composer [NORMAL] (h/l/w/b/0/$/x/dd/D/C · i insert · k/Esc chat) ".to_string()
    };

    let mut content: Vec<Line> = Vec::new();
    if !app.pending_images.is_empty() {
        let mut chip_spans = Vec::new();
        for (idx, (img, bytes_len)) in app.pending_images.iter().enumerate() {
            let kb = (*bytes_len as f64 / 1024.0).max(0.1);
            chip_spans.push(Span::styled(
                format!(" 🖼 {}:{} ({:.0}KB) ", idx + 1, img.name, kb),
                Style::default()
                    .fg(theme::BG_BASE)
                    .bg(theme::CLAUDE)
                    .add_modifier(Modifier::BOLD),
            ));
            chip_spans.push(Span::raw(" "));
        }
        content.push(Line::from(chip_spans));
    }

    if app.composer.is_empty() && !is_focused {
        if content.is_empty() {
            content.push(Line::from(Span::styled(
                "Type a prompt or press Ctrl+v to paste an image...",
                Style::default().fg(theme::TEXT_DIM),
            )));
        }
    } else if is_focused {
        let len = app.composer.chars().count();
        let cursor = app.composer_cursor.min(len);
        let split_b = char_to_byte_idx(&app.composer, cursor);
        let (before, after) = app.composer.split_at(split_b);
        let cursor_char = if app.composer_mode == ComposerMode::Insert {
            "▏"
        } else {
            "█"
        };
        let combined = format!("{before}{cursor_char}{after}");
        for l in combined.lines() {
            content.push(Line::from(Span::styled(
                l.to_string(),
                Style::default().fg(theme::TEXT_PRIMARY),
            )));
        }
    } else {
        for l in app.composer.lines() {
            content.push(Line::from(Span::styled(
                l.to_string(),
                Style::default().fg(theme::TEXT_BODY),
            )));
        }
    }

    let p = Paragraph::new(content)
        .block(
            Block::default()
                .title(Span::styled(
                    title,
                    Style::default().fg(if is_focused {
                        theme::TEXT_PRIMARY
                    } else {
                        theme::TEXT_MUTED
                    }),
                ))
                .borders(Borders::ALL)
                .border_style(border_style)
                .style(Style::default().bg(theme::BG_SURFACE)),
        )
        .wrap(Wrap { trim: false });
    frame.render_widget(p, area);
}

fn draw_footer(frame: &mut Frame, app: &App, area: Rect) {
    let mouse_badge = if app.mouse_captured {
        "Mouse:ON [M]"
    } else {
        "Select:ON [M]"
    };
    let line = Line::from(vec![
        Span::styled(
            format!(" {} ", app.status_banner),
            Style::default().fg(theme::TEXT_PRIMARY),
        ),
        Span::styled(
            format!("  │  [b] Sidebar  [y/Y] Copy  [{mouse_badge}]  [n] New  [m] Model  [!] Exec  [s] Sys  [?] Help  [q] Quit"),
            Style::default().fg(theme::TEXT_DIM),
        ),
    ]);
    frame.render_widget(
        Paragraph::new(line).style(Style::default().bg(theme::BG_BASE)),
        area,
    );
}

fn draw_new_chat_modal(frame: &mut Frame, app: &App, m: &crate::app::NewChatModal) -> Rect {
    let area = centered_rect(60, 65, frame.area());
    frame.render_widget(Clear, area);

    let block = Block::default()
        .title(" New Chat (h/l Agent · j/k Project · p Permission · Enter Start · Esc Cancel) ")
        .borders(Borders::ALL)
        .border_style(Style::default().fg(theme::ACCENT))
        .style(Style::default().bg(theme::BG_SURFACE).fg(theme::TEXT_PRIMARY));
    let inner = block.inner(area);
    frame.render_widget(block, area);

    let chunks = Layout::default()
        .direction(Direction::Vertical)
        .constraints([
            Constraint::Length(2),
            Constraint::Length(2),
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

    frame.render_widget(
        Paragraph::new(Line::from(vec![
            Span::styled(" Agent:  ", Style::default().fg(theme::TEXT_MUTED)),
            Span::styled(" agy ", agy_style),
            Span::raw("  "),
            Span::styled(" claude ", claude_style),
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

    let items: Vec<ListItem> = app
        .projects
        .iter()
        .map(|p| {
            ListItem::new(Line::from(vec![
                Span::styled(format!("  {}  ", p.name), Style::default().fg(theme::TEXT_PRIMARY)),
                Span::styled(format!("({})", p.path), Style::default().fg(theme::TEXT_DIM)),
            ]))
        })
        .collect();
    let mut state = ListState::default();
    if !items.is_empty() {
        state.select(Some(m.project_idx.min(items.len() - 1)));
    }
    let list = List::new(items)
        .block(
            Block::default()
                .title(" Project ")
                .borders(Borders::TOP)
                .border_style(Style::default().fg(theme::BORDER)),
        )
        .highlight_style(
            Style::default()
                .bg(theme::BG_ELEVATED)
                .add_modifier(Modifier::BOLD),
        );
    frame.render_stateful_widget(list, chunks[2], &mut state);
    area
}

fn draw_model_picker_modal(frame: &mut Frame, m: &crate::app::ModelPickerModal) -> Rect {
    let area = centered_rect(60, 60, frame.area());
    frame.render_widget(Clear, area);

    let block = Block::default()
        .title(" Select Model (j/k · Enter Apply · Esc Cancel) ")
        .borders(Borders::ALL)
        .border_style(Style::default().fg(theme::ACCENT))
        .style(Style::default().bg(theme::BG_SURFACE).fg(theme::TEXT_PRIMARY));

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
                Span::styled(format!("[{}] ", opt.group), Style::default().fg(theme::CLAUDE)),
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

fn draw_quick_terminal_modal(frame: &mut Frame, app: &App, m: &crate::app::QuickTerminalModal) -> Rect {
    let area = centered_rect(75, 70, frame.area());
    frame.render_widget(Clear, area);

    let block = Block::default()
        .title(format!(" Quick Terminal ({}) — Enter Run · Esc Close ", app.active_cwd()))
        .borders(Borders::ALL)
        .border_style(Style::default().fg(theme::ACCENT))
        .style(Style::default().bg(theme::BG_SURFACE).fg(theme::TEXT_PRIMARY));
    let inner = block.inner(area);
    frame.render_widget(block, area);

    let chunks = Layout::default()
        .direction(Direction::Vertical)
        .constraints([Constraint::Length(3), Constraint::Min(4)])
        .split(inner);

    let prompt = Paragraph::new(format!("$ {}█", m.command)).block(
        Block::default()
            .borders(Borders::ALL)
            .border_style(Style::default().fg(theme::BORDER))
            .style(Style::default().bg(theme::BG_BASE).fg(theme::TEXT_PRIMARY)),
    );
    frame.render_widget(prompt, chunks[0]);

    let mut out_lines = Vec::new();
    if m.running {
        out_lines.push(Line::from(Span::styled(
            "Running...",
            Style::default().fg(theme::AMBER),
        )));
    } else if let Some(ref err) = m.error {
        out_lines.push(Line::from(Span::styled(
            format!("Error: {err}"),
            Style::default().fg(theme::RED),
        )));
    } else if let Some(ref res) = m.result {
        let code_color = if res.exit_code == 0 {
            theme::EMERALD
        } else {
            theme::RED
        };
        out_lines.push(Line::from(Span::styled(
            format!("exit={}  ({}ms)", res.exit_code, res.duration_ms),
            Style::default().fg(code_color).add_modifier(Modifier::BOLD),
        )));
        for l in res.stdout.lines() {
            out_lines.push(Line::from(Span::styled(
                l.to_string(),
                Style::default().fg(theme::TEXT_BODY),
            )));
        }
        for l in res.stderr.lines() {
            out_lines.push(Line::from(Span::styled(
                l.to_string(),
                Style::default().fg(theme::RED),
            )));
        }
    }

    frame.render_widget(
        Paragraph::new(out_lines)
            .style(Style::default().bg(theme::BG_SURFACE))
            .wrap(Wrap { trim: false }),
        chunks[1],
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
        .style(Style::default().bg(theme::BG_SURFACE).fg(theme::TEXT_PRIMARY));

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
    let cpu_t = s.temperatures.cpu_c.map(|v| format!("{v:.1}°C")).unwrap_or_else(|| "-".into());
    let gpu_t = s.temperatures.gpu_c.map(|v| format!("{v:.1}°C")).unwrap_or_else(|| "-".into());
    let nvme_t = s.temperatures.nvme_c.map(|v| format!("{v:.1}°C")).unwrap_or_else(|| "-".into());
    let fan = s.fan_rpm.map(|v| format!("{v} RPM")).unwrap_or_else(|| "-".into());

    let mut lines = vec![
        Line::from(Span::styled(
            format!(" Host: {}  (uptime: {}h {}m)", s.hostname, s.uptime_seconds / 3600, (s.uptime_seconds % 3600) / 60),
            Style::default().fg(theme::TEXT_PRIMARY).add_modifier(Modifier::BOLD),
        )),
        Line::from(""),
        Line::from(format!(" CPU: {} ({} cores)  Load: {:.2}, {:.2}, {:.2}", cpu, s.cpu.cores, s.cpu.load_avg[0], s.cpu.load_avg[1], s.cpu.load_avg[2])),
        Line::from(format!(" RAM: {:.2} / {:.2} GiB ({:.1}%)", ram_used, ram_tot, s.memory.used_percent)),
        Line::from(format!(" Temps: CPU {cpu_t}  │  GPU {gpu_t}  │  NVMe {nvme_t}  │  Fan: {fan}")),
    ];
    if s.battery.present {
        let cap = s.battery.capacity_percent.map(|v| format!("{v:.0}%")).unwrap_or_else(|| "-".into());
        let st = s.battery.status.as_deref().unwrap_or("-");
        lines.push(Line::from(format!(" Battery: {cap} ({st})")));
    }
    lines.extend([
        Line::from(""),
        Line::from(Span::styled(
            format!(" Power: {:.1} W  (source: {}, overhead: {:.1} W)", s.power.current_watts, s.power.source, s.power.overhead_watts),
            Style::default().fg(theme::AMBER_SOFT),
        )),
        Line::from(format!(" Energy price: €{:.3}/kWh", s.energy.price_per_kwh)),
        Line::from(format!(" Today ({}): {:.3} kWh  →  €{:.3}  (proj: €{:.2}/day)", s.energy.today_key, s.energy.today_kwh, s.energy.today_cost_eur, s.energy.projected_day_cost_eur)),
        Line::from(format!(" Month ({}): {:.3} kWh  →  €{:.2}  (proj: €{:.2}/mo)", s.energy.month_key, s.energy.month_kwh, s.energy.month_cost_eur, s.energy.projected_month_cost_eur)),
    ]);

    frame.render_widget(Paragraph::new(lines).block(block).wrap(Wrap { trim: false }), area);
    area
}

fn draw_help_modal(frame: &mut Frame) -> Rect {
    let area = centered_rect(64, 72, frame.area());
    frame.render_widget(Clear, area);

    let lines = vec![
        Line::from(Span::styled(" Vim Navigation", Style::default().fg(theme::ACCENT).add_modifier(Modifier::BOLD))),
        Line::from("   h / l · Ctrl+w h/j/k/l  Switch panes (Sidebar / Chat / Composer)"),
        Line::from("   j / k                   Move selection / scroll chat"),
        Line::from("   Ctrl+d / Ctrl+u         Half-page down / up"),
        Line::from("   Ctrl+f / Ctrl+b         Full-page down / up"),
        Line::from("   gg / G                  Jump to top / bottom"),
        Line::from("   /                       Filter sessions (Esc to clear)"),
        Line::from(""),
        Line::from(Span::styled(" Vim Composer", Style::default().fg(theme::ACCENT).add_modifier(Modifier::BOLD))),
        Line::from("   i / a / I / A / o       Enter Composer in INSERT mode"),
        Line::from("   Esc (in INSERT)         Switch to Composer NORMAL mode"),
        Line::from("   h/l/w/b/e/0/$           Move cursor in NORMAL mode"),
        Line::from("   x / dd / D / C          Delete char / clear / delete or change to end"),
        Line::from("   Ctrl+w / Ctrl+u         Delete word / clear to start (INSERT)"),
        Line::from("   Ctrl+v / Ctrl+x         Paste image from clipboard / remove last image"),
        Line::from("   Enter / Alt+Enter       Send message / insert newline"),
        Line::from(""),
        Line::from(Span::styled(" Mouse & Actions", Style::default().fg(theme::ACCENT).add_modifier(Modifier::BOLD))),
        Line::from("   y / Y                   Copy last reply / last code block to clipboard"),
        Line::from("   M · Shift+Drag          Toggle mouse capture / select text directly"),
        Line::from("   Click / Scroll          Select chats, focus panes, scroll, close modals"),
        Line::from("   b  Sidebar · n  New chat · f  Filter agent · m  Model · c  Chrome · t  Details"),
        Line::from("   1..9  Quick replies · !  Quick Terminal · s  System/Energy"),
        Line::from("   x / Ctrl+C  Cancel turn · r  Refresh · q  Quit"),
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
