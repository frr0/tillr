use crate::app::{App, ComposerMode, Focus, Modal};
use crate::items::{
    BodyLine, ItemKey, cut_end, cut_start, has_thinking, is_expanded, shorten_home,
    summarize_tool_input, tool_body,
};
use crate::markdown::render_markdown;
use crate::protocol::{
    AgentType, ChatMessage, ClaudePermissionMode, MessageRole, SessionStatus, ToolStatus,
};
use ratatui::Frame;
use ratatui::layout::{Constraint, Direction, Layout, Position, Rect};
use ratatui::style::{Color, Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{
    Block, Borders, Clear, List, ListItem, ListState, Padding, Paragraph, Wrap,
};
use std::collections::HashSet;

use crate::theme;

pub fn draw(frame: &mut Frame, app: &mut App) {
    // Paint deep obsidian canvas background (#0a0a0b) across the entire viewport
    let bg = Block::default().style(Style::default().bg(theme::BG_BASE).fg(theme::TEXT_BODY));
    frame.render_widget(bg, frame.area());

    let root = Layout::default()
        .direction(Direction::Vertical)
        .constraints([
            Constraint::Length(2), // Top bar: Helm wordmark + session info + bottom rule
            Constraint::Min(6),    // Main workspace (sidebar + chat + composer)
            Constraint::Length(2), // Bottom bar: top rule + status / model / quota / keys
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
            Modal::Rewind(ref m) => draw_rewind_modal(frame, m),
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

const SPINNER_FRAMES: [&str; 10] = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

fn spinner_frame(tick: usize) -> &'static str {
    SPINNER_FRAMES[tick % SPINNER_FRAMES.len()]
}

fn text_width(spans: &[Span]) -> usize {
    spans.iter().map(|s| s.content.chars().count()).sum()
}

/// Everything the top bar shows, so it can be built and tested without an `App`.
#[derive(Debug, Clone)]
struct HeaderInfo {
    folder: String,
    title: String,
    online: bool,
    agent: Option<AgentType>,
    model: String,
    chrome: bool,
    /// Branch of the session's isolated worktree.
    branch: Option<String>,
}

/// Fits folder and title into `avail` columns: the title is cut first,
/// then the folder is cut from the left.
fn fit_header(avail: usize, folder: &str, title: &str) -> (String, Option<String>) {
    const SEP: usize = 3; // " / "
    let folder_w = folder.chars().count();
    let title_w = title.chars().count();
    if title.is_empty() {
        return (cut_start(folder, avail), None);
    }
    if folder_w + SEP + title_w <= avail {
        return (folder.to_string(), Some(title.to_string()));
    }
    let budget = avail.saturating_sub(folder_w + SEP);
    if folder_w + SEP < avail && budget >= 4 {
        return (folder.to_string(), Some(cut_end(title, budget)));
    }
    (cut_start(folder, avail), None)
}

fn header_line(info: &HeaderInfo, width: usize) -> Line<'static> {
    let dim = Style::default().fg(theme::TEXT_DIM);
    let mut right: Vec<Span<'static>> = Vec::new();
    if info.online {
        right.push(Span::styled("●", Style::default().fg(theme::EMERALD)));
    } else {
        right.push(Span::styled(
            "● offline",
            Style::default().fg(theme::RED).add_modifier(Modifier::BOLD),
        ));
    }
    if let Some(branch) = &info.branch {
        right.push(Span::raw(" "));
        right.push(Span::styled(
            format!("⎇ {branch}"),
            Style::default().fg(theme::EMERALD_SOFT),
        ));
    }
    if let Some(agent) = info.agent {
        right.push(Span::raw(" "));
        right.push(Span::styled(
            agent.label().to_string(),
            Style::default()
                .fg(theme::agent_color(agent))
                .add_modifier(Modifier::BOLD),
        ));
        right.push(Span::styled(" · ", dim));
        right.push(Span::styled(
            info.model.clone(),
            Style::default().fg(theme::TEXT_MUTED),
        ));
        if info.chrome {
            right.push(Span::styled(
                " · chrome",
                Style::default().fg(theme::EMERALD),
            ));
        }
    }
    right.push(Span::raw(" "));
    let right_w = text_width(&right);

    let prefix_w = 1 + 4 + 2; // " " + "Helm" + "  "
    let used = prefix_w + right_w + 1;
    let avail = width.saturating_sub(used);
    let (folder, title) = fit_header(avail, &info.folder, &info.title);

    let mut spans = vec![
        Span::raw(" "),
        Span::styled(
            "H",
            Style::default()
                .fg(theme::BRAND_TERRACOTTA)
                .add_modifier(Modifier::BOLD),
        ),
        Span::styled("elm", Style::default().fg(theme::TEXT_DIM)),
        Span::raw("  "),
        Span::styled(folder, Style::default().fg(theme::TEXT_MUTED)),
    ];
    if let Some(title) = title {
        spans.push(Span::styled(" / ", dim));
        spans.push(Span::styled(
            title,
            Style::default()
                .fg(theme::TEXT_PRIMARY)
                .add_modifier(Modifier::BOLD),
        ));
    }
    let pad = width.saturating_sub(text_width(&spans) + right_w).max(1);
    spans.push(Span::raw(" ".repeat(pad)));
    spans.extend(right);
    Line::from(spans)
}

fn draw_top_bar(frame: &mut Frame, app: &App, area: Rect) {
    let (title, agent, model, chrome) = match app.active_session.as_ref() {
        Some(s) => (
            if s.draft {
                "new chat".to_string()
            } else {
                s.title.clone()
            },
            Some(s.agent),
            s.model.clone().unwrap_or_else(|| "default".to_string()),
            s.agent == AgentType::Claude && s.chrome,
        ),
        None => ("no chat — press n".to_string(), None, String::new(), false),
    };
    let info = HeaderInfo {
        folder: shorten_home(&app.active_cwd()),
        title,
        online: app.daemon_online,
        agent,
        model,
        chrome,
        branch: app
            .active_session
            .as_ref()
            .and_then(|s| s.worktree_branch.clone()),
    };
    let p = Paragraph::new(header_line(&info, area.width as usize)).block(
        Block::default()
            .borders(Borders::BOTTOM)
            .border_style(Style::default().fg(theme::BORDER))
            .style(Style::default().bg(theme::BG_BASE).fg(theme::TEXT_PRIMARY)),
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
            .style(Style::default().bg(theme::BG_SIDEBAR)),
    );
    frame.render_widget(header, chunks[0]);

    let mut items: Vec<ListItem> = filtered
        .iter()
        .map(|conv| {
            let badge_color = theme::agent_color(conv.agent);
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
                    cut_end(&conv.title, 19),
                    Style::default().fg(theme::TEXT_PRIMARY),
                ),
            ]);
            let line2 = Line::from(vec![
                Span::raw("  "),
                Span::styled(cut_end(proj, 23), Style::default().fg(theme::TEXT_DIM)),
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
                .style(Style::default().bg(theme::BG_SIDEBAR)),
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

    // Queued / interrupted banners sit between the messages and the composer; the
    // messages always keep at least 4 rows.
    let mut banner = app
        .active_session
        .as_ref()
        .map(|s| chat_banner_lines(&s.queue, s.interrupted.as_ref(), area.width as usize))
        .unwrap_or_default();
    let spare = area.height.saturating_sub(4 + composer_height) as usize;
    banner.truncate(spare);
    let banner_height = banner.len() as u16;

    let chunks = Layout::default()
        .direction(Direction::Vertical)
        .constraints([
            Constraint::Min(4),                  // Messages stream
            Constraint::Length(banner_height),   // Queued / interrupted banners
            Constraint::Length(composer_height), // Dynamic 1-line -> auto-growing command input
        ])
        .split(area);
    let chunks = [chunks[0], chunks[1], chunks[2]];

    app.layout.chat = chunks[0];
    app.layout.composer = chunks[2];

    draw_messages(frame, app, chunks[0]);
    if banner_height > 0 {
        frame.render_widget(
            Paragraph::new(banner).style(Style::default().bg(theme::BG_BASE)),
            chunks[1],
        );
    }
    let scroll_y = composer_scroll.min(u16::MAX as usize) as u16;
    frame.render_widget(composer_para.scroll((scroll_y, 0)), chunks[2]);

    draw_slash_autocomplete(frame, app, chunks[0], chunks[2]);

    // Position the real hardware terminal cursor inside the composer (no fake inserted char!)
    if app.focus == Focus::Composer && app.modal.is_none() {
        let (cx, cy) = compute_composer_cursor_pos(app, chunks[2], composer_scroll);
        frame.set_cursor_position(Position::new(cx, cy));
    }
}

/// Queued-messages block (dashed header + up to 3 rows) and the interrupted notice.
fn chat_banner_lines(
    queue: &[crate::protocol::QueuedMessageItem],
    interrupted: Option<&crate::protocol::TurnInterruption>,
    width: usize,
) -> Vec<Line<'static>> {
    let dim = Style::default().fg(theme::TEXT_DIM);
    let mut lines = Vec::new();
    if !queue.is_empty() {
        let head = format!(" ┄ Queued ({}) ", queue.len());
        let fill = width.saturating_sub(head.chars().count());
        lines.push(Line::from(Span::styled(
            format!("{head}{}", "┄".repeat(fill)),
            dim,
        )));
        let shown = if queue.len() > 3 { 2 } else { queue.len() };
        for (i, q) in queue.iter().take(shown).enumerate() {
            let flat = q.text.split_whitespace().collect::<Vec<_>>().join(" ");
            let body = if flat.is_empty() {
                format!("[{} image(s)]", q.images.as_ref().map_or(0, Vec::len))
            } else {
                flat
            };
            let text = cut_end(&format!("   {} {body}", i + 1), width.saturating_sub(1));
            lines.push(Line::from(Span::styled(text, dim)));
        }
        if queue.len() > 3 {
            lines.push(Line::from(Span::styled(
                format!("   … +{} more", queue.len() - 2),
                dim,
            )));
        }
    }
    if let Some(i) = interrupted {
        let text = format!(" ⚠ Session interrupted ({}) · /resume", i.reason.label());
        lines.push(Line::from(Span::styled(
            cut_end(&text, width.saturating_sub(1)),
            Style::default().fg(theme::AMBER),
        )));
    }
    lines
}

/// Inputs of the message stream, so it can be built and tested without an `App`.
struct ChatView<'a> {
    messages: &'a [ChatMessage],
    agent: AgentType,
    /// Inner width in columns.
    width: usize,
    show_all: bool,
    toggled: &'a HashSet<ItemKey>,
    cursor: Option<&'a ItemKey>,
    running: bool,
    spinner: usize,
    /// Message id -> checkpoint seq of the user turns that can be rewound.
    checkpoints: &'a std::collections::HashMap<String, u64>,
}

/// Splits a trailing `[Error: ...]` marker off a reply text.
fn split_error(text: &str) -> (&str, Option<&str>) {
    let trimmed = text.trim_end();
    if let Some(idx) = trimmed.rfind("[Error: ")
        && trimmed.ends_with(']')
        && (idx == 0 || trimmed[..idx].ends_with('\n'))
    {
        let msg = &trimmed["[Error: ".len() + idx..trimmed.len() - 1];
        if !msg.contains(']') {
            return (text[..idx].trim_end(), Some(msg));
        }
    }
    (text, None)
}

fn with_bg(mut spans: Vec<Span<'static>>, bg: Color, width: usize) -> Vec<Span<'static>> {
    let used = text_width(&spans);
    for s in &mut spans {
        s.style = s.style.bg(bg);
    }
    if used < width {
        spans.push(Span::styled(
            " ".repeat(width - used),
            Style::default().bg(bg),
        ));
    }
    spans
}

fn push_item_line(
    lines: &mut Vec<Line<'static>>,
    selected_line: &mut Option<usize>,
    spans: Vec<Span<'static>>,
    selected: bool,
    width: usize,
) {
    if selected {
        *selected_line = Some(lines.len());
        lines.push(Line::from(with_bg(spans, theme::BG_ELEVATED, width)));
    } else {
        lines.push(Line::from(spans));
    }
}

fn push_body_gutter(lines: &mut Vec<Line<'static>>, text: String, color: Color) {
    lines.push(Line::from(vec![
        Span::styled("      │ ", Style::default().fg(theme::TEXT_DIM)),
        Span::styled(text, Style::default().fg(color)),
    ]));
}

/// Builds the chat lines plus the line index of the selected item, if visible.
fn build_chat_lines(v: &ChatView) -> (Vec<Line<'static>>, Option<usize>) {
    let width = v.width;
    let mut lines: Vec<Line<'static>> = Vec::new();
    let mut selected_line: Option<usize> = None;
    let agent_color = theme::agent_color(v.agent);
    let agent_name = theme::agent_display_name(v.agent);
    let bar = || Span::styled("  ▌ ", Style::default().fg(theme::ACCENT));
    let marker = |expanded: bool| if expanded { "▾ " } else { "▸ " };

    for msg in v.messages {
        match msg.role {
            MessageRole::User => {
                lines.push(Line::from(vec![
                    bar(),
                    Span::styled(
                        "You",
                        Style::default()
                            .fg(theme::ACCENT)
                            .add_modifier(Modifier::BOLD),
                    ),
                    Span::styled(
                        if v.checkpoints.contains_key(&msg.id) {
                            " ↺"
                        } else {
                            ""
                        },
                        Style::default().fg(theme::TEXT_DIM),
                    ),
                ]));
                if let Some(ref imgs) = msg.images
                    && !imgs.is_empty()
                {
                    let mut spans = vec![bar()];
                    for img in imgs {
                        spans.push(Span::styled(
                            format!(" 🖼 {} ", img.name),
                            Style::default().fg(theme::AGY).bg(theme::BG_SURFACE),
                        ));
                        spans.push(Span::raw(" "));
                    }
                    lines.push(Line::from(spans));
                }
                let user_wrap_width = width.saturating_sub(6).max(10);
                for l in msg.text.lines() {
                    let trimmed = l.trim();
                    if let Some(img_name) = parse_attached_image_marker(trimmed) {
                        lines.push(Line::from(vec![
                            bar(),
                            Span::styled(
                                format!(" 🖼 {img_name} "),
                                Style::default().fg(theme::AGY).bg(theme::BG_SURFACE),
                            ),
                        ]));
                        continue;
                    }
                    if trimmed.is_empty() {
                        lines.push(Line::from(bar()));
                        continue;
                    }
                    for wrapped in wrap_line(l, user_wrap_width) {
                        lines.push(Line::from(vec![
                            bar(),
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
                        agent_name,
                        Style::default()
                            .fg(theme::TEXT_PRIMARY)
                            .add_modifier(Modifier::BOLD),
                    ),
                ]));

                if has_thinking(msg) {
                    let thinking = msg.thinking.as_deref().unwrap_or("");
                    let key = ItemKey::thinking(&msg.id);
                    let expanded = is_expanded(v.show_all, v.toggled, &key);
                    let selected = v.cursor == Some(&key);
                    let spans = vec![
                        Span::styled("    ", Style::default()),
                        Span::styled(marker(expanded), Style::default().fg(theme::TEXT_DIM)),
                        Span::styled(
                            format!("Thinking · {} chars", thinking.chars().count()),
                            Style::default()
                                .fg(theme::TEXT_DIM)
                                .add_modifier(Modifier::ITALIC),
                        ),
                    ];
                    push_item_line(&mut lines, &mut selected_line, spans, selected, width);
                    if expanded {
                        for l in thinking.lines() {
                            for w in wrap_line(l, width.saturating_sub(8).max(10)) {
                                push_body_gutter(&mut lines, w, theme::TEXT_MUTED);
                            }
                        }
                    }
                }

                if let Some(ref tools) = msg.tool_calls {
                    for (i, tool) in tools.iter().enumerate() {
                        let key = ItemKey::tool(&msg.id, i);
                        let body = tool_body(tool);
                        let collapsible = !body.is_empty();
                        let expanded = collapsible && is_expanded(v.show_all, v.toggled, &key);
                        let selected = collapsible && v.cursor == Some(&key);
                        let (icon, color) = match tool.status {
                            ToolStatus::Running => (spinner_frame(v.spinner), theme::ACCENT),
                            ToolStatus::Done => ("✓", theme::EMERALD),
                            ToolStatus::Error => ("✗", theme::RED),
                        };
                        let mark = if collapsible { marker(expanded) } else { "  " };
                        let mut spans = vec![
                            Span::styled("    ", Style::default()),
                            Span::styled(mark, Style::default().fg(theme::TEXT_DIM)),
                            Span::styled(format!("{icon} "), Style::default().fg(color)),
                            Span::styled(
                                tool.name.clone(),
                                Style::default()
                                    .fg(theme::TEXT_PRIMARY)
                                    .add_modifier(Modifier::BOLD),
                            ),
                        ];
                        let used = text_width(&spans) + 2;
                        if let Some(preview) =
                            summarize_tool_input(&tool.input, width.saturating_sub(used))
                            && width.saturating_sub(used) >= 6
                        {
                            spans.push(Span::styled(
                                format!("  {preview}"),
                                Style::default().fg(theme::TEXT_DIM),
                            ));
                        }
                        push_item_line(&mut lines, &mut selected_line, spans, selected, width);
                        if expanded {
                            let max = width.saturating_sub(8).max(10);
                            for b in body {
                                match b {
                                    BodyLine::Removed(t) => push_body_gutter(
                                        &mut lines,
                                        format!("- {}", cut_end(&t, max.saturating_sub(2))),
                                        theme::RED,
                                    ),
                                    BodyLine::Added(t) => push_body_gutter(
                                        &mut lines,
                                        format!("+ {}", cut_end(&t, max.saturating_sub(2))),
                                        theme::EMERALD,
                                    ),
                                    BodyLine::Plain(t) => push_body_gutter(
                                        &mut lines,
                                        cut_end(&t, max),
                                        theme::TEXT_MUTED,
                                    ),
                                    BodyLine::More(n) => push_body_gutter(
                                        &mut lines,
                                        format!("… {n} more lines"),
                                        theme::TEXT_DIM,
                                    ),
                                }
                            }
                        }
                    }
                }

                let (body_text, error) = split_error(&msg.text);
                if !body_text.trim().is_empty() {
                    lines.push(Line::from(""));
                    lines.extend(render_markdown(body_text, "    ", width));
                }

                if let Some(err) = error {
                    lines.push(Line::from(vec![
                        Span::raw("    "),
                        Span::styled(
                            "✗ Error",
                            Style::default().fg(theme::RED).add_modifier(Modifier::BOLD),
                        ),
                    ]));
                    for l in err.lines() {
                        for w in wrap_line(l, width.saturating_sub(8).max(10)) {
                            lines.push(Line::from(vec![
                                Span::styled("    │ ", Style::default().fg(theme::RED)),
                                Span::styled(w, Style::default().fg(theme::TEXT_BODY)),
                            ]));
                        }
                    }
                }

                if let Some(ref usage) = msg.usage {
                    let usage = usage.trim();
                    let w = usage.chars().count();
                    let pad = if w + 4 <= width { width - w } else { 4 };
                    lines.push(Line::from(Span::styled(
                        format!("{}{usage}", " ".repeat(pad)),
                        Style::default().fg(theme::TEXT_DIM),
                    )));
                }

                if let Some(ref opts) = msg.question_options
                    && !opts.is_empty()
                {
                    lines.push(Line::from(""));
                    lines.push(Line::from(Span::styled(
                        "    Quick replies (press 1..9):",
                        Style::default().fg(theme::AMBER_SOFT),
                    )));
                    for (idx, opt) in opts.iter().take(9).enumerate() {
                        lines.push(Line::from(vec![
                            Span::styled(
                                format!("      [{}] ", idx + 1),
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

    if v.running {
        // Current tool: the last still-running call of the last reply.
        let current = v
            .messages
            .last()
            .filter(|m| m.role == MessageRole::Assistant)
            .and_then(|m| m.tool_calls.as_ref())
            .and_then(|t| t.iter().rev().find(|t| t.status == ToolStatus::Running));
        let mut spans = vec![
            Span::styled(
                "  ◆ ",
                Style::default()
                    .fg(agent_color)
                    .add_modifier(Modifier::BOLD),
            ),
            Span::styled(
                agent_name,
                Style::default()
                    .fg(theme::TEXT_PRIMARY)
                    .add_modifier(Modifier::BOLD),
            ),
            Span::styled(
                format!("  {} running", spinner_frame(v.spinner)),
                Style::default().fg(theme::ACCENT),
            ),
        ];
        if let Some(tool) = current {
            spans.push(Span::styled(
                format!(" · {}", tool.name),
                Style::default().fg(theme::TEXT_MUTED),
            ));
            let used = text_width(&spans) + 2;
            let budget = width.saturating_sub(used);
            if budget >= 6
                && let Some(preview) = summarize_tool_input(&tool.input, budget)
            {
                spans.push(Span::styled(
                    format!("  {preview}"),
                    Style::default().fg(theme::TEXT_DIM),
                ));
            }
        }
        lines.push(Line::from(spans));
        lines.push(Line::from(""));
    }

    (lines, selected_line)
}

/// 7-row Unicode block-art `"Helm"` wordmark with a terracotta `H` crossbar.
const EMPTY_WORDMARK_WIDTH: usize = 36;
const EMPTY_WORDMARK_HEIGHT: usize = 7;

fn empty_wordmark_lines(width: usize, height: usize) -> Vec<Line<'static>> {
    let dim = Style::default().fg(theme::TEXT_DIM);
    let terra = Style::default().fg(theme::BRAND_TERRACOTTA);

    if width < EMPTY_WORDMARK_WIDTH || height < EMPTY_WORDMARK_HEIGHT {
        let top_pad = height.saturating_sub(1) / 2;
        let left_pad = width.saturating_sub(4) / 2;
        let mut lines = vec![Line::from(""); top_pad];
        lines.push(Line::from(vec![
            Span::raw(" ".repeat(left_pad)),
            Span::styled("H", terra.add_modifier(Modifier::BOLD)),
            Span::styled("elm", dim),
        ]));
        return lines;
    }

    let top_pad = height.saturating_sub(EMPTY_WORDMARK_HEIGHT) / 2;
    let left_pad = width.saturating_sub(EMPTY_WORDMARK_WIDTH) / 2;
    let pad = || Span::raw(" ".repeat(left_pad));

    // H (10) + 2 + e (8) + 2 + l (2) + 2 + m (10) = 36 columns.
    const ROWS: [&str; EMPTY_WORDMARK_HEIGHT] = [
        "██      ██            ██            ",
        "██      ██            ██            ",
        "██      ██   ██████   ██  ██████████",
        "", // crossbar row, built below
        "██      ██  ████████  ██  ██  ██  ██",
        "██      ██  ██        ██  ██  ██  ██",
        "██      ██   ██████   ██  ██  ██  ██",
    ];

    let mut lines = vec![Line::from(""); top_pad];
    for (i, row) in ROWS.iter().enumerate() {
        if i == 3 {
            lines.push(Line::from(vec![
                pad(),
                Span::styled("██", dim),
                Span::styled("██████", terra),
                Span::styled("██  ██    ██  ██  ██  ██  ██", dim),
            ]));
        } else {
            lines.push(Line::from(vec![pad(), Span::styled(*row, dim)]));
        }
    }
    lines
}

fn draw_empty_wordmark(frame: &mut Frame, area: Rect) {
    let lines = empty_wordmark_lines(area.width as usize, area.height as usize);
    let para = Paragraph::new(lines).style(Style::default().bg(theme::BG_BASE));
    frame.render_widget(para, area);
}

fn draw_messages(frame: &mut Frame, app: &mut App, area: Rect) {
    if app.messages.is_empty()
        && app
            .active_session
            .as_ref()
            .is_none_or(|s| s.status != SessionStatus::Running)
    {
        app.chat_max_scroll = 0;
        app.chat_scroll = 0;
        draw_empty_wordmark(frame, area);
        return;
    }

    let inner_width = area.width.saturating_sub(2);
    let inner_height = area.height as usize;

    let agent = app
        .active_session
        .as_ref()
        .map(|s| s.agent)
        .unwrap_or(app.last_agent);
    let view = ChatView {
        messages: &app.messages,
        agent,
        width: inner_width as usize,
        show_all: app.show_details,
        toggled: &app.toggled_items,
        cursor: app.item_cursor.as_ref(),
        running: app
            .active_session
            .as_ref()
            .is_some_and(|s| s.status == SessionStatus::Running),
        spinner: app.spinner_tick,
        checkpoints: &app.msg_checkpoint,
    };
    let (lines, selected_line) = build_chat_lines(&view);
    let reveal = std::mem::take(&mut app.reveal_item_cursor);
    let prefix = match selected_line {
        Some(line) if reveal => Some(lines[..line].to_vec()),
        _ => None,
    };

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

    // Keep the selected item on screen after `[` / `]` / toggle.
    if let Some(prefix) = prefix {
        let visual_line = Paragraph::new(prefix)
            .block(Block::default().padding(Padding::horizontal(1)))
            .wrap(Wrap { trim: false })
            .line_count(inner_width);
        if visual_line < app.chat_scroll {
            app.auto_scroll = false;
            app.chat_scroll = visual_line.saturating_sub(1);
        } else if visual_line + 1 >= app.chat_scroll + inner_height {
            app.auto_scroll = false;
            app.chat_scroll = (visual_line + 2)
                .saturating_sub(inner_height)
                .min(max_scroll);
        }
    }

    let scroll_y = app.chat_scroll.min(u16::MAX as usize) as u16;
    frame.render_widget(paragraph.scroll((scroll_y, 0)), area);
}

/// Everything the statusline shows, so it can be built and tested without an `App`.
#[derive(Debug, Clone)]
struct StatusInfo {
    /// Optional transient badge shown only for `SEARCH` or `SELECT` mode.
    mode_badge: Option<(&'static str, Color)>,
    agent: AgentType,
    model: String,
    effort: Option<String>,
    permission: Option<String>,
    /// (5h remaining, weekly remaining) of the current subscription, if tracked.
    quota: Option<(Option<f64>, Option<f64>)>,
    running: bool,
    /// Messages waiting in the daemon queue.
    queued: usize,
    spinner: usize,
    unread: usize,
    /// Small never-dropped notes after the model metadata (e.g. attached images).
    extras: Vec<(String, Color)>,
    banner: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum StatusItem {
    Keys,
    Quota,
    Permission,
    Effort,
}

/// Items dropped on narrow terminals, in this order.
const STATUS_DROP_ORDER: [StatusItem; 4] = [
    StatusItem::Keys,
    StatusItem::Quota,
    StatusItem::Permission,
    StatusItem::Effort,
];

fn status_left(info: &StatusInfo, show_effort: bool, show_perm: bool) -> Vec<Span<'static>> {
    let dim = Style::default().fg(theme::TEXT_DIM);
    let mut spans = vec![Span::raw(" ")];
    if let Some((label, bg)) = info.mode_badge {
        spans.push(Span::styled(
            label,
            Style::default()
                .fg(theme::BG_BASE)
                .bg(bg)
                .add_modifier(Modifier::BOLD),
        ));
        spans.push(Span::raw(" "));
    }
    if info.running {
        spans.push(Span::styled(
            format!("{} running", spinner_frame(info.spinner)),
            Style::default().fg(theme::ACCENT),
        ));
        if info.queued > 0 {
            spans.push(Span::styled(
                format!(" · ⏸ {}", info.queued),
                Style::default().fg(theme::AMBER),
            ));
        }
    } else if info.queued > 0 {
        spans.push(Span::styled(
            format!("⏸ {} queued", info.queued),
            Style::default().fg(theme::AMBER),
        ));
    } else {
        spans.push(Span::styled("●", Style::default().fg(theme::EMERALD)));
        spans.push(Span::styled(
            " idle",
            Style::default().fg(theme::TEXT_MUTED),
        ));
    }
    spans.push(Span::raw("  "));
    spans.push(Span::styled(
        info.agent.label().to_string(),
        Style::default()
            .fg(theme::agent_color(info.agent))
            .add_modifier(Modifier::BOLD),
    ));
    spans.push(Span::styled(" · ", dim));
    spans.push(Span::styled(
        info.model.clone(),
        Style::default().fg(theme::TEXT_MUTED),
    ));
    if show_effort && let Some(e) = &info.effort {
        spans.push(Span::styled(" · ", dim));
        spans.push(Span::styled(
            e.clone(),
            Style::default().fg(theme::TEXT_MUTED),
        ));
    }
    if show_perm && let Some(p) = &info.permission {
        spans.push(Span::styled(" · ", dim));
        spans.push(Span::styled(
            p.clone(),
            Style::default().fg(theme::TEXT_MUTED),
        ));
    }
    for (text, color) in &info.extras {
        spans.push(Span::styled(
            format!(" {text}"),
            Style::default().fg(*color),
        ));
    }
    spans
}

fn status_right(info: &StatusInfo, show_quota: bool, show_keys: bool) -> Vec<Span<'static>> {
    let dim = Style::default().fg(theme::TEXT_DIM);
    let pct = |v: Option<f64>| {
        Span::styled(
            v.map(|v| format!("{v:.0}%")).unwrap_or_else(|| "--".into()),
            Style::default().fg(quota_color(v)),
        )
    };
    let mut spans: Vec<Span<'static>> = Vec::new();
    if show_quota && let Some((five_h, weekly)) = info.quota {
        spans.push(Span::styled("5h ", dim));
        spans.push(pct(five_h));
        spans.push(Span::styled(" · wk ", dim));
        spans.push(pct(weekly));
    }
    if info.unread > 0 {
        if !spans.is_empty() {
            spans.push(Span::raw("   "));
        }
        spans.push(Span::styled(
            format!("✉ {}", info.unread),
            Style::default()
                .fg(theme::AMBER)
                .add_modifier(Modifier::BOLD),
        ));
    }
    if show_keys {
        if !spans.is_empty() {
            spans.push(Span::raw("   "));
        }
        spans.push(Span::styled("? keys", dim));
    }
    spans.push(Span::raw(" "));
    spans
}

fn build_statusline(info: &StatusInfo, width: usize) -> Line<'static> {
    let (mut effort, mut perm, mut quota, mut keys) = (true, true, true, true);
    let mut drops = STATUS_DROP_ORDER.iter();
    loop {
        let left = status_left(info, effort, perm);
        let right = status_right(info, quota, keys);
        let (lw, rw) = (text_width(&left), text_width(&right));
        let fits = lw + rw < width;
        let Some(next) = (if fits { None } else { drops.next() }) else {
            let mut spans = left;
            let gap = width.saturating_sub(lw + rw).max(1);
            if gap >= 8 && !info.banner.is_empty() {
                let text = cut_end(&info.banner, gap - 4);
                let used = text.chars().count() + 2;
                spans.push(Span::styled(
                    format!("  {text}"),
                    Style::default().fg(theme::TEXT_MUTED),
                ));
                spans.push(Span::raw(" ".repeat(gap - used)));
            } else {
                spans.push(Span::raw(" ".repeat(gap)));
            }
            spans.extend(right);
            return Line::from(spans);
        };
        match next {
            StatusItem::Keys => keys = false,
            StatusItem::Quota => quota = false,
            StatusItem::Permission => perm = false,
            StatusItem::Effort => effort = false,
        }
    }
}

fn draw_statusline(frame: &mut Frame, app: &App, area: Rect) {
    let mode_badge = if app.searching {
        Some((" SEARCH ", theme::AMBER))
    } else if !app.mouse_captured {
        Some((" SELECT ", theme::AMBER_SOFT))
    } else {
        None
    };
    let session = app.active_session.as_ref();
    let agent = session.map(|s| s.agent).unwrap_or(app.last_agent);
    let quota = app.quota.as_ref().and_then(|q| match agent {
        AgentType::Agy => Some((q.agy.five_hour_remaining, q.agy.weekly_remaining)),
        AgentType::Claude => Some((q.claude.five_hour_remaining, q.claude.weekly_remaining)),
        AgentType::Opencode | AgentType::Codex => None,
    });
    let mut extras = Vec::new();
    if !app.pending_images.is_empty() {
        extras.push((format!("· {} img", app.pending_images.len()), theme::CLAUDE));
    }
    let info = StatusInfo {
        mode_badge,
        agent,
        model: session
            .and_then(|s| s.model.clone())
            .unwrap_or_else(|| "default".to_string()),
        effort: session
            .and_then(|s| s.effort)
            .map(|e| e.as_str().to_string()),
        permission: session
            .and_then(|s| s.permission_mode)
            .map(|p| p.label().to_string()),
        quota,
        running: session.is_some_and(|s| s.status == SessionStatus::Running),
        queued: session.map_or(0, |s| s.queue.len()),
        spinner: app.spinner_tick,
        unread: app.unread_notifications.len(),
        extras,
        banner: app.status_banner.clone(),
    };
    frame.render_widget(
        Paragraph::new(build_statusline(&info, area.width as usize)).block(
            Block::default()
                .borders(Borders::TOP)
                .border_style(Style::default().fg(theme::BORDER))
                .style(Style::default().bg(theme::BG_SIDEBAR)),
        ),
        area,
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

    const QUEUE_HINT: &str = "Enter queue · Alt+Enter send now · /queue manage";
    if app.composer.is_empty() && is_focused && app.can_queue() && app.pending_images.is_empty() {
        let inner = (width as usize).saturating_sub(2);
        let gap = inner.saturating_sub(2 + QUEUE_HINT.chars().count());
        let mut spans = vec![prompt_span];
        if gap >= 2 {
            spans.push(Span::raw(" ".repeat(gap)));
            spans.push(Span::styled(
                QUEUE_HINT,
                Style::default().fg(theme::TEXT_DIM),
            ));
        }
        content.push(Line::from(spans));
    } else if app.composer.is_empty() && !is_focused {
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

fn draw_rewind_modal(frame: &mut Frame, m: &crate::app::RewindModal) -> Rect {
    let screen = frame.area();
    let width = 64
        .min(screen.width.saturating_sub(2))
        .max(20)
        .min(screen.width);
    let inner_w = width.saturating_sub(4) as usize;
    let muted = Style::default().fg(theme::TEXT_MUTED);
    let mut lines: Vec<Line> = vec![Line::from(Span::styled(
        "Files to restore",
        Style::default()
            .fg(theme::ACCENT)
            .add_modifier(Modifier::BOLD),
    ))];
    if m.files.is_empty() {
        lines.push(Line::from(Span::styled(
            "No changed files reported.",
            muted,
        )));
    } else {
        for f in m.files.iter().take(6) {
            lines.push(Line::from(Span::styled(
                format!("  {}", cut_start(f, inner_w.saturating_sub(2))),
                muted,
            )));
        }
        if m.files.len() > 6 {
            lines.push(Line::from(Span::styled(
                format!("  … and {} more", m.files.len() - 6),
                muted,
            )));
        }
    }
    lines.push(Line::from(Span::styled(
        if m.conversation_rewound {
            "Conversation: rewound too"
        } else {
            "Files only — the conversation continues"
        },
        Style::default().fg(theme::TEXT_BODY),
    )));
    lines.push(Line::from(Span::styled(
        "A safety snapshot is taken first.",
        Style::default().fg(theme::TEXT_DIM),
    )));
    lines.push(Line::from(Span::styled(
        "y/Enter Rewind · n/Esc Cancel",
        Style::default().fg(theme::TEXT_DIM),
    )));
    let height = ((lines.len() + 2) as u16)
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
    let block = Block::default()
        .title(format!(" Rewind to this turn? (#{}) ", m.seq))
        .borders(Borders::ALL)
        .border_style(Style::default().fg(theme::ACCENT))
        .style(Style::default().bg(theme::BG_SURFACE).fg(theme::TEXT_BODY));
    let inner = block.inner(area);
    frame.render_widget(block, area);
    frame.render_widget(Paragraph::new(lines), inner);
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
        Line::from(
            "   ] / [ · Enter / Space   Select next / previous tool or thinking · expand / collapse it",
        ),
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
        Line::from("   Enter                   Send (queue while the agent is running)"),
        Line::from("   Alt+Enter               Send now, interrupting (else newline)"),
        Line::from("   Shift+Enter / Ctrl+j    Insert newline"),
        Line::from("   /queue  /resume         Manage queued messages / continue"),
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
            "   b / Alt+e  Sidebar · n  New chat · N  New chat in folder · f  Filter agent · m  Model · c  Chrome · t  Expand/collapse all",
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

    use crate::protocol::ToolCallBlock;
    use ratatui::Terminal;
    use ratatui::backend::TestBackend;
    use ratatui::buffer::Buffer;
    use serde_json::json;

    fn row(buf: &Buffer, y: u16) -> String {
        (0..buf.area.width)
            .map(|x| buf[(x, y)].symbol().to_string())
            .collect()
    }

    fn render_line(line: Line<'static>, width: u16) -> String {
        let mut term = Terminal::new(TestBackend::new(width, 1)).unwrap();
        term.draw(|f| f.render_widget(Paragraph::new(line), f.area()))
            .unwrap();
        row(term.backend().buffer(), 0)
    }

    fn header(online: bool, title: &str) -> HeaderInfo {
        HeaderInfo {
            folder: "~/Progetti/shellgui".into(),
            title: title.into(),
            online,
            agent: Some(AgentType::Claude),
            model: "Opus 5.5".into(),
            chrome: false,
            branch: None,
        }
    }

    #[test]
    fn header_shows_folder_title_and_right_aligned_subscription() {
        let line = header_line(&header(true, "Fix duplicated header"), 80);
        let r = render_line(line.clone(), 80);
        assert!(r.starts_with(" Helm  "), "{r:?}");
        assert!(
            r.contains("~/Progetti/shellgui / Fix duplicated header"),
            "{r:?}"
        );
        assert!(r.trim_end().ends_with("● claude · Opus 5.5"), "{r:?}");
        assert_eq!(r.chars().count(), 80);
        assert!(
            line.spans
                .iter()
                .any(|s| s.content == "H" && s.style.fg == Some(theme::BRAND_TERRACOTTA))
        );
        let wide = render_line(header_line(&header(true, "t"), 160), 160);
        assert!(wide.trim_end().ends_with("● claude · Opus 5.5"));
    }

    #[test]
    fn header_shows_offline_in_red() {
        let line = header_line(&header(false, "x"), 80);
        assert!(render_line(line.clone(), 80).contains("● offline"));
        assert!(line.spans.iter().any(|s| s.style.fg == Some(theme::RED)));
    }

    #[test]
    fn header_cuts_title_first_then_folder_from_the_left() {
        let (f, t) = fit_header(30, "~/Progetti/shellgui", "A very long chat title here");
        assert_eq!(f, "~/Progetti/shellgui");
        let t = t.unwrap();
        assert!(t.ends_with('…') && 19 + 3 + t.chars().count() <= 30, "{t}");
        let (f, t) = fit_header(12, "~/Progetti/shellgui", "title");
        assert_eq!(t, None);
        assert_eq!(f.chars().count(), 12);
        assert!(f.starts_with('…') && f.ends_with("shellgui"), "{f}");
        let (f, t) = fit_header(60, "~/p", "short");
        assert_eq!((f.as_str(), t.as_deref()), ("~/p", Some("short")));
    }

    fn status(running: bool) -> StatusInfo {
        StatusInfo {
            mode_badge: None,
            agent: AgentType::Claude,
            model: "Opus 5.5".into(),
            effort: Some("high".into()),
            permission: Some("auto".into()),
            quota: Some((Some(42.0), Some(18.0))),
            running,
            queued: 0,
            spinner: 2,
            unread: 0,
            extras: vec![],
            banner: String::new(),
        }
    }

    #[test]
    fn statusline_at_80_cols_shows_everything_in_order() {
        let r = render_line(build_statusline(&status(false), 80), 80);
        assert!(
            r.starts_with(" ● idle  claude · Opus 5.5 · high · auto"),
            "{r:?}"
        );
        assert!(r.contains("5h 42% · wk 18%"), "{r:?}");
        assert!(r.trim_end().ends_with("? keys"), "{r:?}");
        assert!(!r.contains("CPU") && !r.contains('€'));
    }

    #[test]
    fn statusline_shows_queued_count_at_80_and_160_cols() {
        let mut idle = status(false);
        idle.queued = 2;
        for w in [80, 160] {
            let r = render_line(build_statusline(&idle, w), w as u16);
            assert!(r.contains("⏸ 2 queued"), "{r:?}");
            assert!(!r.contains("idle"), "{r:?}");
        }
        let mut running = status(true);
        running.queued = 3;
        for w in [80, 160] {
            let r = render_line(build_statusline(&running, w), w as u16);
            assert!(r.contains("running · ⏸ 3"), "{r:?}");
        }
    }

    #[test]
    fn statusline_hides_mode_pills_in_normal_insert_chat_and_sidebar_focus() {
        let cfg = crate::config::TuiConfig {
            base_url: "http://127.0.0.1:7890".into(),
            auth_token: "test".into(),
            projects_root: None,
        };
        let client = crate::DaemonClient::new(&cfg).unwrap();
        let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
        let (stx, _srx) = tokio::sync::mpsc::unbounded_channel();
        let mut app = crate::app::App::new(client, tx, stx, String::new(), None);
        let cases = [
            (Focus::Composer, ComposerMode::Insert),
            (Focus::Composer, ComposerMode::Normal),
            (Focus::Chat, ComposerMode::Normal),
            (Focus::Sidebar, ComposerMode::Normal),
        ];
        for (focus, mode) in cases {
            app.focus = focus;
            app.composer_mode = mode;
            let mut term = Terminal::new(TestBackend::new(80, 2)).unwrap();
            term.draw(|f| draw_statusline(f, &app, f.area())).unwrap();
            let line = row(term.backend().buffer(), 1);
            for forbidden in ["INSERT", "NORMAL", "CHAT", "SIDEBAR"] {
                assert!(
                    !line.contains(forbidden),
                    "unexpected mode pill {forbidden:?} in {line:?} ({focus:?}/{mode:?})"
                );
            }
        }
    }

    #[test]
    fn empty_chat_renders_centered_helm_wordmark_with_terracotta_crossbar() {
        let lines = empty_wordmark_lines(60, 15);
        assert!(
            lines.iter().any(|l| l
                .spans
                .iter()
                .any(|s| s.content == "██████" && s.style.fg == Some(theme::BRAND_TERRACOTTA))),
            "missing terracotta H crossbar"
        );
        let mut term = Terminal::new(TestBackend::new(60, 15)).unwrap();
        term.draw(|f| draw_empty_wordmark(f, f.area())).unwrap();
        let buf = term.backend().buffer();
        let mid_row = row(buf, 7);
        assert!(
            mid_row.contains("██████████  ██    ██  ██  ██  ██  ██"),
            "{mid_row:?}"
        );
        let start_col = mid_row.find("██████████").unwrap();
        assert!((10..=14).contains(&start_col), "not centered: {start_col}");
    }

    #[test]
    fn empty_chat_wordmark_falls_back_on_small_terminal() {
        let lines = empty_wordmark_lines(16, 3);
        let mut term = Terminal::new(TestBackend::new(16, 3)).unwrap();
        term.draw(|f| f.render_widget(Paragraph::new(lines), f.area()))
            .unwrap();
        let r = row(term.backend().buffer(), 1);
        assert!(r.contains("Helm"), "{r:?}");
    }

    #[test]
    fn queued_banner_renders_at_80_cols_and_caps_rows() {
        use crate::protocol::{InterruptionReason, QueuedMessageItem, TurnInterruption};
        let item = |t: &str| QueuedMessageItem {
            id: "i".into(),
            text: t.into(),
            images: None,
            created_at: String::new(),
        };
        let two = vec![
            item("also update the mobile client"),
            item("then run npm test"),
        ];
        let lines = chat_banner_lines(&two, None, 80);
        assert_eq!(lines.len(), 3);
        let mut term = Terminal::new(TestBackend::new(80, 3)).unwrap();
        term.draw(|f| f.render_widget(Paragraph::new(lines), f.area()))
            .unwrap();
        let buf = term.backend().buffer();
        assert!(
            row(buf, 0).starts_with(" ┄ Queued (2) ┄┄"),
            "{:?}",
            row(buf, 0)
        );
        assert_eq!(row(buf, 0).chars().count(), 80);
        assert!(row(buf, 1).contains("1 also update the mobile client"));
        assert!(row(buf, 2).contains("2 then run npm test"));

        let five: Vec<_> = (0..5).map(|i| item(&format!("m{i}"))).collect();
        let irq = TurnInterruption {
            reason: InterruptionReason::ProcessExit,
            at: "t".into(),
        };
        let lines = chat_banner_lines(&five, Some(&irq), 80);
        assert_eq!(lines.len(), 5); // header + 2 items + "+3 more" + interrupted
        let flat: Vec<String> = lines
            .iter()
            .map(|l| l.spans.iter().map(|s| s.content.to_string()).collect())
            .collect();
        assert!(flat[3].contains("… +3 more"), "{flat:?}");
        assert!(flat[4].contains("⚠ Session interrupted (agent process exited) · /resume"));
    }

    #[test]
    fn statusline_at_160_cols_right_aligns_and_shows_banner() {
        let mut info = status(true);
        info.banner = "Copied last reply".into();
        info.unread = 3;
        let r = render_line(build_statusline(&info, 160), 160);
        assert_eq!(r.chars().count(), 160);
        assert!(r.contains("Copied last reply"), "{r:?}");
        assert!(r.contains("⠹ running"), "{r:?}");
        assert!(r.trim_end().ends_with("✉ 3   ? keys"), "{r:?}");
    }

    #[test]
    fn statusline_drops_keys_then_quota_then_permission_then_effort() {
        let info = status(false);
        let at = |w: usize| render_line(build_statusline(&info, w as u16 as usize), w as u16);
        let full = text_width(&status_left(&info, true, true))
            + text_width(&status_right(&info, true, true));
        let no_keys = text_width(&status_left(&info, true, true))
            + text_width(&status_right(&info, true, false));
        let r = at(full - 1);
        assert!(
            !r.contains("keys") && r.contains("5h") && r.contains("auto"),
            "{r:?}"
        );
        let r = at(no_keys - 1);
        assert!(
            !r.contains("5h") && r.contains("auto") && r.contains("high"),
            "{r:?}"
        );
        let base = text_width(&status_right(&info, false, false));
        let r = at(text_width(&status_left(&info, true, true)) + base);
        assert!(!r.contains("auto") && r.contains("high"), "{r:?}");
        let r = at(text_width(&status_left(&info, true, false)) + base);
        assert!(
            !r.contains("high") && r.contains("claude · Opus 5.5") && r.contains("idle"),
            "{r:?}"
        );
    }

    #[test]
    fn statusline_hides_quota_when_untracked() {
        let mut info = status(false);
        info.quota = None;
        assert!(!render_line(build_statusline(&info, 100), 100).contains("5h"));
    }

    #[test]
    fn splits_error_marker_from_reply_text() {
        assert_eq!(
            split_error("partial\n[Error: boom]"),
            ("partial", Some("boom"))
        );
        assert_eq!(split_error("[Error: boom]"), ("", Some("boom")));
        assert_eq!(split_error("use [Error: x]"), ("use [Error: x]", None));
        assert_eq!(
            split_error("[Error: a] and [b]"),
            ("[Error: a] and [b]", None)
        );
        assert_eq!(split_error("plain text"), ("plain text", None));
        assert_eq!(
            split_error("see [Error: x] above"),
            ("see [Error: x] above", None)
        );
    }

    fn assistant_with_tools() -> ChatMessage {
        let tool = |id: &str, name: &str, input, output: Option<&str>, status| ToolCallBlock {
            id: id.into(),
            name: name.into(),
            input,
            output: output.map(str::to_string),
            status,
        };
        ChatMessage {
            id: "m1".into(),
            role: MessageRole::Assistant,
            text: "I fixed `ui.rs`.".into(),
            images: None,
            thinking: Some("x".repeat(420)),
            tool_calls: Some(vec![
                tool(
                    "a",
                    "Read",
                    json!({"file_path": "desktop/src/ui.rs"}),
                    None,
                    ToolStatus::Done,
                ),
                tool(
                    "b",
                    "Edit",
                    json!({"file_path": "desktop/src/ui.rs", "old_string": "draw_header(ui);", "new_string": "// once"}),
                    Some("ok"),
                    ToolStatus::Done,
                ),
                tool(
                    "c",
                    "Bash",
                    json!({"command": "cargo test"}),
                    Some("boom"),
                    ToolStatus::Error,
                ),
            ]),
            question_options: None,
            usage: Some("1.2k in · 340 out · 12s".into()),
            created_at: String::new(),
        }
    }

    fn render_chat(view: &ChatView, w: u16, h: u16) -> Vec<String> {
        let (lines, _) = build_chat_lines(view);
        let mut term = Terminal::new(TestBackend::new(w, h)).unwrap();
        term.draw(|f| f.render_widget(Paragraph::new(lines).wrap(Wrap { trim: false }), f.area()))
            .unwrap();
        let buf = term.backend().buffer().clone();
        (0..h)
            .map(|y| row(&buf, y).trim_end().to_string())
            .collect()
    }

    #[test]
    fn message_with_tools_shows_agent_name_previews_and_usage() {
        let msgs = vec![assistant_with_tools()];
        let toggled = HashSet::new();
        let view = ChatView {
            messages: &msgs,
            agent: AgentType::Claude,
            width: 78,
            show_all: false,
            toggled: &toggled,
            cursor: None,
            running: false,
            spinner: 0,
            checkpoints: &std::collections::HashMap::new(),
        };
        let rows = render_chat(&view, 78, 12);
        assert_eq!(rows[0], "  ◆ Claude");
        assert_eq!(rows[1], "    ▸ Thinking · 420 chars");
        assert_eq!(rows[2], "      ✓ Read  desktop/src/ui.rs");
        assert_eq!(rows[3], "    ▸ ✓ Edit  desktop/src/ui.rs");
        assert_eq!(rows[4], "    ▸ ✗ Bash  cargo test");
        assert!(rows.iter().any(|r| r.contains("I fixed")));
        assert!(
            rows.iter()
                .any(|r| r.ends_with("1.2k in · 340 out · 12s") && r.starts_with(' '))
        );
        assert!(!rows.iter().any(|r| r.contains("Assistant")));
    }

    #[test]
    fn toggling_one_item_expands_only_that_item_with_gutter() {
        let msgs = vec![assistant_with_tools()];
        let mut toggled = HashSet::new();
        toggled.insert(ItemKey::tool("m1", 1));
        let key = ItemKey::tool("m1", 1);
        let view = ChatView {
            messages: &msgs,
            agent: AgentType::Claude,
            width: 78,
            show_all: false,
            toggled: &toggled,
            cursor: Some(&key),
            running: false,
            spinner: 0,
            checkpoints: &std::collections::HashMap::new(),
        };
        let (lines, selected) = build_chat_lines(&view);
        assert_eq!(selected, Some(3));
        let rows = render_chat(&view, 78, 12);
        assert_eq!(rows[3], "    ▾ ✓ Edit  desktop/src/ui.rs");
        assert_eq!(rows[4], "      │ - draw_header(ui);");
        assert_eq!(rows[5], "      │ + // once");
        assert_eq!(rows[6], "    ▸ ✗ Bash  cargo test");
        assert_eq!(
            lines[3].spans.last().unwrap().style.bg,
            Some(theme::BG_ELEVATED)
        );
    }

    #[test]
    fn running_turn_shows_spinner_line_with_current_tool() {
        let mut m = assistant_with_tools();
        m.tool_calls.as_mut().unwrap()[2].status = ToolStatus::Running;
        m.text.clear();
        m.usage = None;
        let msgs = vec![m];
        let toggled = HashSet::new();
        let view = ChatView {
            messages: &msgs,
            agent: AgentType::Agy,
            width: 78,
            show_all: false,
            toggled: &toggled,
            cursor: None,
            running: true,
            spinner: 2,
            checkpoints: &std::collections::HashMap::new(),
        };
        let rows = render_chat(&view, 78, 12);
        assert!(
            rows.iter()
                .any(|r| r == "  ◆ Antigravity  ⠹ running · Bash  cargo test"),
            "{rows:#?}"
        );
        assert!(!rows.iter().any(|r| r.contains("Thinking...")));
    }

    #[test]
    fn error_reply_renders_red_error_block() {
        let mut m = assistant_with_tools();
        m.tool_calls = None;
        m.thinking = None;
        m.text = "[Error: rate limited]".into();
        m.usage = None;
        let msgs = vec![m];
        let toggled = HashSet::new();
        let view = ChatView {
            messages: &msgs,
            agent: AgentType::Claude,
            width: 78,
            show_all: false,
            toggled: &toggled,
            cursor: None,
            running: false,
            spinner: 0,
            checkpoints: &std::collections::HashMap::new(),
        };
        let rows = render_chat(&view, 78, 6);
        assert_eq!(rows[1], "    ✗ Error");
        assert_eq!(rows[2], "    │ rate limited");
        assert!(!rows.iter().any(|r| r.contains("[Error")));
    }

    #[test]
    fn no_separator_between_messages() {
        let mut msgs = vec![assistant_with_tools(), assistant_with_tools()];
        msgs[1].id = "m2".into();
        let toggled = HashSet::new();
        let view = ChatView {
            messages: &msgs,
            agent: AgentType::Claude,
            width: 40,
            show_all: false,
            toggled: &toggled,
            cursor: None,
            running: false,
            spinner: 0,
            checkpoints: &std::collections::HashMap::new(),
        };
        let (lines, _) = build_chat_lines(&view);
        assert!(
            !lines
                .iter()
                .any(|l| l.spans.iter().any(|s| s.content.contains('─')))
        );
    }
    #[test]
    fn user_turn_with_checkpoint_gets_rewind_marker_and_header_shows_branch() {
        let user = |id: &str| ChatMessage {
            id: id.into(),
            role: MessageRole::User,
            text: "hello".into(),
            images: None,
            thinking: None,
            tool_calls: None,
            question_options: None,
            usage: None,
            created_at: String::new(),
        };
        let msgs = vec![user("u1"), user("u2")];
        let toggled = HashSet::new();
        let cps = std::collections::HashMap::from([("u1".to_string(), 4u64)]);
        let view = ChatView {
            messages: &msgs,
            agent: AgentType::Claude,
            width: 78,
            show_all: false,
            toggled: &toggled,
            cursor: None,
            running: false,
            spinner: 0,
            checkpoints: &cps,
        };
        let (lines, _) = build_chat_lines(&view);
        let text: Vec<String> = lines
            .iter()
            .map(|l| l.spans.iter().map(|s| s.content.as_ref()).collect())
            .collect();
        assert_eq!(text.iter().filter(|l| l.ends_with("You ↺")).count(), 1);
        assert_eq!(text.iter().filter(|l| l.ends_with("You")).count(), 1);

        let mut info = header(true, "t");
        info.branch = Some("helm/ab12cd".into());
        let line: String = header_line(&info, 100)
            .spans
            .iter()
            .map(|s| s.content.as_ref())
            .collect();
        assert!(line.contains("⎇ helm/ab12cd"));
    }
}
