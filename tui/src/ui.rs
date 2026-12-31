use crate::app::{App, ComposerMode, Modal};
use crate::items::{
    BodyLine, ItemKey, Segment, collect_child_tools, cut_end, cut_start, has_thinking,
    is_delegate_tool_name, is_expanded, is_subagent_tool_name, segments, shorten_home,
    summarize_tool_input_for, tool_body,
};
use crate::markdown::render_markdown_linked;
use crate::protocol::{
    ActivityKind, AgentType, ChatMessage, ClaudePermissionMode, DEFAULT_MODEL_LABEL, EffortLevel,
    MessageRole, SessionStatus, SubagentInfo, SubagentStatus, ToolCallBlock, ToolStatus,
    default_model_description,
};
use ratatui::Frame;
use ratatui::layout::{Constraint, Direction, Layout, Position, Rect};
use ratatui::style::{Color, Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{
    Block, Borders, Clear, List, ListItem, ListState, Padding, Paragraph, Wrap,
};
use std::collections::HashSet;

use crate::browser::draw_approval_overlay;
use crate::selection::{ChatText, soft_marker, wrap_markers};
use crate::theme;

pub fn draw(frame: &mut Frame, app: &mut App) {
    // Paint deep obsidian canvas background across the entire viewport
    let bg = Block::default().style(Style::default().bg(theme::BG_BASE).fg(theme::TEXT_BODY));
    frame.render_widget(bg, frame.area());

    let root = Layout::default()
        .direction(Direction::Vertical)
        .constraints([
            Constraint::Min(6),    // Main workspace (chat + composer)
            Constraint::Length(1), // Statusline: folder / status / quota / model / keys
        ])
        .split(frame.area());

    // Set by `draw_statusline` to the model/effort/permission block.
    app.layout.session_bar = Rect::default();
    app.layout.session_agent = Rect::default();

    draw_chat_area(frame, app, root[0]);

    app.layout.header = root[1];
    (app.layout.session_bar, app.layout.session_agent) = draw_statusline(frame, app, root[1]);

    app.layout.modal = None;
    if let Some(modal) = app.modal.clone() {
        let modal_rect = match modal {
            Modal::Question(ref m) => draw_question_overlay(frame, app, m),
            Modal::Approval(ref m) => draw_approval_overlay(frame, app, m),
            Modal::NewChat(ref m) => draw_new_chat_modal(frame, app, m),
            Modal::ModelPicker(ref m) => draw_model_picker_modal(
                frame,
                m,
                app.active_session.as_ref().and_then(|s| s.model.as_deref()),
            ),
            Modal::Popup(ref st) if st.popup.has_slash_search() => {
                crate::panel::draw_popup(frame, &st.popup)
            }
            Modal::Popup(ref st) => draw_popup_modal(frame, &st.popup),
            Modal::SystemDetail => draw_system_modal(frame, app),
            Modal::Help => draw_help_modal(frame, app.vim_mode, &mut app.modal_scroll),
            Modal::Handoff(ref m) => draw_handoff_modal(frame, m),
            Modal::Input(ref m) => draw_input_modal(frame, m),
            Modal::Rewind(ref m) => draw_rewind_modal(frame, m),
            Modal::Remote(ref m) => draw_remote_modal(frame, m),
            Modal::SideDiff(mut m) => {
                let rect = draw_side_diff_modal(frame, &mut m);
                if let Some(Modal::SideDiff(ref mut real)) = app.modal {
                    real.scroll = m.scroll;
                }
                rect
            }
            Modal::SideDiscard(ref m) => draw_side_discard_modal(frame, m),
            Modal::Browse(ref m) => crate::browse::draw(frame, m, &mut app.modal_scroll),
            Modal::Schedules(ref m) => crate::schedules_ui::draw(frame, m, &app.schedules),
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

/// Terminal columns taken by `spans` (wide characters count twice).
fn text_width(spans: &[Span]) -> usize {
    spans.iter().map(Span::width).sum()
}

fn draw_chat_area(frame: &mut Frame, app: &mut App, area: Rect) {
    let (composer_para, composer_lines) = build_composer_paragraph(app, area.width);
    let max_composer = (area.height.saturating_sub(6) as usize).clamp(1, 8);
    let visible_composer_lines = composer_lines.clamp(1, max_composer);
    let composer_height = (visible_composer_lines + 2) as u16; // +2 for top and bottom rules
    let composer_max_scroll = composer_lines.saturating_sub(visible_composer_lines);
    // A view pinned by the wheel or a click holds until the text or cursor changes.
    app.composer_pin = app
        .composer_pin
        .filter(|p| p.cursor == app.composer_cursor && p.len == app.composer.len());
    let composer_scroll = if let Some(pin) = app.composer_pin {
        pin.scroll.min(composer_max_scroll)
    } else {
        let inner_w = (area.width as usize).saturating_sub(2).max(1);
        let (cursor_row, _) = composer_cursor_row_col(app, inner_w);
        composer_scroll_for(cursor_row, composer_lines, visible_composer_lines)
    };
    app.composer_scroll = composer_scroll;
    app.composer_max_scroll = composer_max_scroll;

    // Queued / interrupted banners sit between the messages and the composer; the
    // messages always keep at least 4 rows.
    let mut banner = app
        .active_session
        .as_ref()
        .map(|s| chat_banner_lines(&s.queue, s.interrupted.as_ref(), area.width as usize))
        .unwrap_or_default();
    // Listed first so a short terminal drops the other banners before these.
    let mut browser: Vec<Line> = app
        .browser_banner()
        .iter()
        .map(|l| {
            Line::from(Span::styled(
                cut_end(&format!(" {l}"), (area.width as usize).saturating_sub(1)),
                Style::default().fg(theme::AMBER),
            ))
        })
        .collect();
    browser.append(&mut banner);
    let mut banner = browser;
    if app.handoff_busy {
        banner.push(Line::from(Span::styled(
            " ⏳ Preparing handoff note…",
            Style::default().fg(theme::AMBER),
        )));
    } else if app.handoff_continued.is_some() {
        banner.push(Line::from(Span::styled(
            " ⤳ Continued in a new chat — Alt+o open · Alt+d dismiss",
            Style::default().fg(theme::AMBER),
        )));
    } else if let Some(h) = app.handoff_suggestion.as_ref() {
        banner.push(Line::from(Span::styled(
            cut_end(
                &format!(" ⤳ {} · Alt+h continue · Alt+d dismiss", h.text()),
                (area.width as usize).saturating_sub(1),
            ),
            Style::default().fg(theme::AMBER),
        )));
    }
    let spare = area.height.saturating_sub(4 + composer_height) as usize;
    banner.truncate(spare);
    let banner_height = banner.len() as u16;
    let max_panel = area
        .height
        .saturating_sub(4 + composer_height + banner_height)
        .min(12) as usize;
    let panel_lines = app
        .active_session
        .as_ref()
        .map(|s| {
            activity_panel_lines(
                &s.subagents,
                app.activity_panel_open,
                app.activity_selected,
                &app.activity_expanded_ids,
                chrono::Utc::now(),
                app.spinner_tick,
                area.width as usize,
                max_panel,
            )
        })
        .unwrap_or_default();
    let panel_height = panel_lines.len() as u16;

    let chunks = Layout::default()
        .direction(Direction::Vertical)
        .constraints([
            Constraint::Min(4),                  // Messages stream
            Constraint::Length(banner_height),   // Queued / interrupted banners
            Constraint::Length(panel_height),    // Unified activity panel (hidden when empty)
            Constraint::Length(composer_height), // Dynamic 1-line -> auto-growing command input
        ])
        .split(area);
    let chunks = [chunks[0], chunks[1], chunks[3], chunks[2]];

    app.layout.chat = chunks[0];
    app.layout.composer = chunks[2];
    app.activity_area = if app.activity_panel_open {
        chunks[3]
    } else {
        Rect::default()
    };

    draw_messages(frame, app, chunks[0]);
    if banner_height > 0 {
        frame.render_widget(
            Paragraph::new(banner).style(Style::default().bg(theme::BG_BASE)),
            chunks[1],
        );
    }
    if panel_height > 0 {
        frame.render_widget(
            Paragraph::new(panel_lines).style(Style::default().bg(theme::BG_BASE)),
            chunks[3],
        );
    }
    let scroll_y = composer_scroll.min(u16::MAX as usize) as u16;
    frame.render_widget(composer_para.scroll((scroll_y, 0)), chunks[2]);

    app.slash_area = draw_slash_autocomplete(frame, app, chunks[0], chunks[2]);

    // Position the real hardware terminal cursor inside the composer (no fake inserted char!)
    let cursor_row = composer_cursor_row_col(app, (area.width as usize).saturating_sub(2)).0;
    let cursor_shown =
        (composer_scroll..composer_scroll + visible_composer_lines).contains(&cursor_row);
    if app.modal.is_none() && cursor_shown {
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
    /// Inner width in columns.
    width: usize,
    show_all: bool,
    toggled: &'a HashSet<ItemKey>,
    cursor: Option<&'a ItemKey>,
    running: bool,
    /// Whether the last message's quick-reply list may be shown.
    quick_replies: bool,
    spinner: usize,
    /// Message id -> checkpoint seq of the user turns that can be rewound.
    checkpoints: &'a std::collections::HashMap<String, u64>,
    /// Active/finished items in the Activity panel, used to suppress duplicate spinners.
    subagents: &'a [SubagentInfo],
    /// Parallel "Send now" side agents, interleaved into the chat timeline.
    side_entries: &'a [crate::side_agent::SideEntry],
    side_collapse: &'a crate::side_agent::SideCollapse,
}

/// Renders one inline parallel side-agent card into `lines`.
fn render_side_card(
    urls: &mut Vec<String>,
    lines: &mut Vec<Line<'static>>,
    selected_line: &mut Option<usize>,
    headers: &mut Vec<(usize, String)>,
    entry: &crate::side_agent::SideEntry,
    v: &ChatView,
    now: chrono::DateTime<chrono::Utc>,
) {
    use crate::protocol::SideAgentStatus;
    let info = &entry.info;
    let width = v.width;
    let expanded = v.side_collapse.is_expanded(&info.id, info.status);
    let selected = v.cursor == Some(&ItemKey::side(&info.id));
    let elapsed =
        crate::side_agent::format_elapsed(&info.started_at, info.ended_at.as_deref(), now);
    let (icon, icon_color) = match info.status {
        SideAgentStatus::Running => ("●", theme::ACCENT),
        SideAgentStatus::Done => ("✓", theme::EMERALD),
        SideAgentStatus::Failed | SideAgentStatus::Cancelled => ("✕", theme::RED),
    };
    let failure = matches!(
        info.status,
        SideAgentStatus::Failed | SideAgentStatus::Cancelled
    )
    .then(|| {
        info.error
            .as_deref()
            .filter(|e| !e.trim().is_empty())
            .unwrap_or(if info.status == SideAgentStatus::Cancelled {
                "Cancelled"
            } else {
                "Parallel agent failed"
            })
    });
    let files = info.files_changed.unwrap_or(0);
    let bar = Span::styled(" │ ", Style::default().fg(theme::BORDER_STRONG));
    let inner_w = width.saturating_sub(4).max(10);

    push_block_gap(lines);
    let dim = Style::default().fg(theme::TEXT_DIM);
    let mut right = vec![Span::styled(elapsed, dim)];
    if !expanded {
        if let Some(reason) = failure {
            let first = reason.lines().next().unwrap_or_default();
            right.push(Span::styled(" · ", dim));
            right.push(Span::styled(
                cut_end(first, (width / 3).max(8)),
                Style::default().fg(theme::RED),
            ));
        } else if info.status == SideAgentStatus::Done && files > 0 {
            let word = if files == 1 { "file" } else { "files" };
            right.push(Span::styled(format!(" · {files} {word}"), dim));
        }
    }
    let right_w = text_width(&right);
    // " ▸ ✓ " before the preview, two spaces before the right side, one trailing.
    let budget = width.saturating_sub(5 + right_w + 3);
    let mut max_chars = budget;
    let mut preview = crate::side_agent::prompt_snippet(&info.text, max_chars);
    while max_chars > 1 && unicode_width::UnicodeWidthStr::width(preview.as_str()) > budget {
        max_chars -= 1;
        preview = crate::side_agent::prompt_snippet(&info.text, max_chars);
    }
    let chevron = if expanded { "▾" } else { "▸" };
    let mut spans = vec![
        Span::styled(format!(" {chevron} "), dim),
        Span::styled(format!("{icon} "), Style::default().fg(icon_color)),
        Span::styled(preview, Style::default().fg(theme::TEXT_PRIMARY)),
    ];
    let gap = width
        .saturating_sub(text_width(&spans) + right_w + 1)
        .max(2);
    spans.push(Span::raw(" ".repeat(gap)));
    spans.extend(right);
    headers.push((lines.len(), info.id.clone()));
    push_item_line(lines, selected_line, spans, selected, width);
    if !expanded {
        push_block_gap(lines);
        return;
    }

    for p_line in info.text.trim().lines() {
        let rows = wrap_line(p_line, inner_w);
        let markers = wrap_markers(p_line, &rows);
        for (row, marker) in rows.into_iter().zip(markers) {
            let mut spans = vec![bar.clone()];
            spans.extend(marker);
            spans.push(Span::styled(row, Style::default().fg(theme::TEXT_MUTED)));
            lines.push(Line::from(spans));
        }
    }

    if !info.output.is_empty() {
        lines.push(Line::from(vec![bar.clone()]));
        for mut line in render_markdown_linked(&info.output, "", inner_w, urls) {
            line.spans.insert(0, bar.clone());
            lines.push(line);
        }
    }

    if let Some(err_msg) = failure {
        let rows = wrap_line(err_msg, inner_w);
        let markers = wrap_markers(err_msg, &rows);
        for (row, marker) in rows.into_iter().zip(markers) {
            let mut spans = vec![bar.clone()];
            spans.extend(marker);
            spans.push(Span::styled(row, Style::default().fg(theme::RED)));
            lines.push(Line::from(spans));
        }
    }

    if info.status != SideAgentStatus::Running && files > 0 {
        let word = if files == 1 { "file" } else { "files" };
        let badge = if entry.discarded || info.branch.is_none() {
            format!("{files} {word} changed · discarded")
        } else {
            format!(
                "{files} {word} changed · {}",
                info.branch.as_deref().unwrap_or("")
            )
        };
        lines.push(Line::from(vec![
            bar.clone(),
            Span::styled(
                cut_end(&badge, inner_w),
                Style::default().fg(theme::TEXT_DIM),
            ),
        ]));
    }

    if info.status == SideAgentStatus::Running || entry.has_worktree() {
        lines.push(Line::from(vec![
            bar,
            Span::styled(
                "/side to stop, diff, discard",
                Style::default().fg(theme::TEXT_DIM),
            ),
        ]));
    }
    push_block_gap(lines);
}

/// Longest input preview shown on a collapsed tool row; keeps the row short.
const TOOL_PREVIEW_MAX: usize = 40;

/// Columns available for a collapsed tool row's input preview: whatever is left
/// after the `used` prefix, with room for the " …" marker, capped well before
/// the right edge.
fn tool_preview_budget(width: usize, used: usize) -> usize {
    width.saturating_sub(used + 4).min(TOOL_PREVIEW_MAX)
}

fn delegate_matches_tool(a: &SubagentInfo, tool: &ToolCallBlock) -> bool {
    if a.tool_use_id.is_some() {
        return a.tool_use_id.as_deref() == Some(tool.id.as_str());
    }
    let input_agent = tool.input.get("agent").and_then(serde_json::Value::as_str);
    match (input_agent, a.engine.as_deref()) {
        (Some(ia), Some(ae)) => ia.eq_ignore_ascii_case(ae),
        _ => true,
    }
}

/// True when a running Activity panel entry already represents this tool call.
fn is_tool_tracked_in_panel(tool: &ToolCallBlock, subagents: &[SubagentInfo]) -> bool {
    if tool.status != ToolStatus::Running {
        return false;
    }
    let running: Vec<&SubagentInfo> = subagents
        .iter()
        .filter(|a| a.status == SubagentStatus::Running)
        .collect();
    if running.is_empty() {
        return false;
    }
    if running
        .iter()
        .any(|a| a.tool_use_id.as_deref() == Some(tool.id.as_str()))
    {
        return true;
    }
    if is_subagent_tool_name(&tool.name)
        && running
            .iter()
            .any(|a| a.effective_kind() == ActivityKind::Subagent && a.tool_use_id.is_none())
    {
        return true;
    }
    if is_delegate_tool_name(&tool.name)
        && running.iter().any(|a| {
            a.effective_kind() == ActivityKind::Delegation && delegate_matches_tool(a, tool)
        })
    {
        return true;
    }
    false
}

struct ToolRow<'a> {
    msg_id: &'a str,
    index: usize,
    tool: &'a ToolCallBlock,
    children: &'a [&'a ToolCallBlock],
}

/// Renders one tool-call row (plus its expanded body and nested child tools) for tool `i` of message `msg_id`.
fn render_tool_item(
    lines: &mut Vec<Line<'static>>,
    selected_line: &mut Option<usize>,
    row: ToolRow<'_>,
    v: &ChatView,
    width: usize,
) {
    let ToolRow {
        msg_id,
        index: i,
        tool,
        children,
    } = row;
    let key = ItemKey::tool(msg_id, i);
    let body = tool_body(tool);
    let has_children = !children.is_empty();
    let collapsible = !body.is_empty() || has_children;
    let expanded = collapsible && is_expanded(v.show_all, v.toggled, &key);
    let selected = collapsible && v.cursor == Some(&key);
    let tracked = is_tool_tracked_in_panel(tool, v.subagents);
    let (icon, color) = match tool.status {
        ToolStatus::Running if tracked => ("•", theme::TEXT_MUTED),
        ToolStatus::Running => (spinner_frame(v.spinner), theme::ACCENT),
        ToolStatus::Done => ("✓", theme::EMERALD),
        ToolStatus::Error => ("✗", theme::RED),
    };
    let mut spans = vec![
        Span::raw(" "),
        Span::styled(format!("{icon} "), Style::default().fg(color)),
        Span::styled(
            tool.name.clone(),
            Style::default()
                .fg(theme::TEXT_PRIMARY)
                .add_modifier(Modifier::BOLD),
        ),
    ];
    let used = text_width(&spans) + 2;
    let badge_text = if has_children {
        if children.len() == 1 {
            Some("1 tool".to_string())
        } else {
            Some(format!("{} tools", children.len()))
        }
    } else {
        None
    };
    let badge_len = badge_text
        .as_ref()
        .map(|b| b.chars().count() + 2)
        .unwrap_or(0);
    let budget = tool_preview_budget(width.saturating_sub(badge_len), used);
    let mut preview_cut = false;
    if budget >= 6
        && let Some(preview) = summarize_tool_input_for(&tool.name, &tool.input, budget)
    {
        preview_cut = preview.ends_with('…');
        spans.push(Span::styled(
            format!("  {preview}"),
            Style::default().fg(theme::TEXT_DIM),
        ));
    }
    if let Some(badge) = badge_text {
        spans.push(Span::styled(
            format!("  {badge}"),
            Style::default().fg(theme::TEXT_DIM),
        ));
    }
    if collapsible && !expanded && !preview_cut {
        spans.push(Span::styled(" …", Style::default().fg(theme::TEXT_DIM)));
    }
    push_item_line(lines, selected_line, spans, selected, width);
    if expanded {
        let max = width.saturating_sub(5).max(10);
        if has_children {
            for child in children {
                let (c_icon, c_color) = match child.status {
                    ToolStatus::Running => ("•", theme::TEXT_MUTED),
                    ToolStatus::Done => ("✓", theme::EMERALD),
                    ToolStatus::Error => ("✗", theme::RED),
                };
                let mut cspans = vec![
                    Span::raw("   "),
                    Span::styled(format!("{c_icon} "), Style::default().fg(c_color)),
                    Span::styled(child.name.clone(), Style::default().fg(theme::TEXT_BODY)),
                ];
                let c_used = text_width(&cspans) + 2;
                let c_budget = width.saturating_sub(c_used).min(TOOL_PREVIEW_MAX);
                if c_budget >= 6
                    && let Some(preview) =
                        summarize_tool_input_for(&child.name, &child.input, c_budget)
                {
                    cspans.push(Span::styled(
                        format!("  {preview}"),
                        Style::default().fg(theme::TEXT_DIM),
                    ));
                }
                lines.push(Line::from(cspans));
            }
        }
        for b in body {
            match b {
                BodyLine::Removed(t) => push_body_gutter(
                    lines,
                    format!("- {}", cut_end(&t, max.saturating_sub(2))),
                    theme::RED,
                ),
                BodyLine::Added(t) => push_body_gutter(
                    lines,
                    format!("+ {}", cut_end(&t, max.saturating_sub(2))),
                    theme::EMERALD,
                ),
                BodyLine::Plain(t) => push_body_gutter(lines, cut_end(&t, max), theme::TEXT_DIM),
                BodyLine::More(n) => {
                    push_body_gutter(lines, format!("… {n} more lines"), theme::TEXT_DIM)
                }
            }
        }
    }
}

/// Renders the red error block of a failed turn.
fn render_error(lines: &mut Vec<Line<'static>>, err: &str, width: usize) {
    {
        push_block_gap(lines);
        let red = Style::default().fg(theme::RED);
        let wrap_w = width.saturating_sub(4).max(10);
        let mut first = true;
        for l in err.lines() {
            // The first row also carries the " Error: " lead.
            let w_here = if first {
                width.saturating_sub(9).max(10)
            } else {
                wrap_w
            };
            let rows = wrap_line(l, w_here);
            let markers = wrap_markers(l, &rows);
            for (w, marker) in rows.into_iter().zip(markers) {
                let lead = if first { " Error: " } else { "   " };
                first = false;
                let mut spans = vec![Span::styled(lead, red)];
                spans.extend(marker);
                spans.push(Span::styled(w, red));
                lines.push(Line::from(spans));
            }
        }
        if first {
            lines.push(Line::from(Span::styled(" Error", red)));
        }
    }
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

/// Pushes one indented body line (tool output, expanded thinking): no gutter, just spaces.
fn push_body_gutter(lines: &mut Vec<Line<'static>>, text: String, color: Color) {
    lines.push(Line::from(vec![
        Span::raw("   "),
        Span::styled(text, Style::default().fg(color)),
    ]));
}

/// Ensures exactly one blank line separates the next block from the previous one.
fn push_block_gap(lines: &mut Vec<Line<'static>>) {
    if lines.last().is_some_and(|l| !is_blank_line(l)) {
        lines.push(Line::from(""));
    }
}

fn is_blank_line(line: &Line<'_>) -> bool {
    line.spans.iter().all(|s| s.content.trim().is_empty())
}

/// Chat lines, line index of the selected item, `(line, side id)` of card headers,
/// and the link destinations tagged in the lines.
type ChatLines = (
    Vec<Line<'static>>,
    Option<usize>,
    Vec<(usize, String)>,
    Vec<String>,
);

/// Builds the chat lines plus the line index of the selected item, if visible.
#[cfg(test)]
fn build_chat_lines(v: &ChatView) -> (Vec<Line<'static>>, Option<usize>) {
    let (lines, selected_line, ..) = build_chat(v);
    (lines, selected_line)
}

fn build_chat(v: &ChatView) -> ChatLines {
    let width = v.width;
    let mut lines: Vec<Line<'static>> = Vec::new();
    let mut selected_line: Option<usize> = None;
    let mut headers: Vec<(usize, String)> = Vec::new();
    let mut urls: Vec<String> = Vec::new();
    let child_tools_by_parent = collect_child_tools(v.messages);
    let user_style = Style::default().fg(theme::TEXT_MUTED);
    let marker = || Span::styled(" › ", Style::default().fg(theme::TEXT_DIM));
    let indent = || Span::raw("   ");

    let now = chrono::Utc::now();
    for entry in v.side_entries.iter().filter(|e| e.after_message_count == 0) {
        render_side_card(
            &mut urls,
            &mut lines,
            &mut selected_line,
            &mut headers,
            entry,
            v,
            now,
        );
    }

    for (msg_idx, msg) in v.messages.iter().enumerate() {
        match msg.role {
            MessageRole::User => {
                push_block_gap(&mut lines);
                let mut first = true;
                let lead = |first: &mut bool| {
                    if *first {
                        *first = false;
                        marker()
                    } else {
                        indent()
                    }
                };
                let has_checkpoint = v.checkpoints.contains_key(&msg.id);
                if let Some(ref imgs) = msg.images
                    && !imgs.is_empty()
                {
                    let mut spans = vec![lead(&mut first)];
                    for img in imgs {
                        spans.push(Span::styled(
                            format!(" 🖼 {} ", img.name),
                            Style::default().fg(theme::AGY).bg(theme::BG_SURFACE),
                        ));
                        spans.push(Span::raw(" "));
                    }
                    if has_checkpoint && msg.text.trim().is_empty() {
                        spans.push(Span::styled(" ↺", Style::default().fg(theme::TEXT_DIM)));
                    }
                    lines.push(Line::from(spans));
                }
                // Leave room for the trailing " ↺" checkpoint mark.
                let user_wrap_width = width
                    .saturating_sub(if has_checkpoint { 6 } else { 4 })
                    .max(10);
                let mut text_lines: Vec<Line<'static>> = Vec::new();
                for l in msg.text.lines() {
                    let trimmed = l.trim();
                    if let Some(img_name) = parse_attached_image_marker(trimmed) {
                        text_lines.push(Line::from(vec![
                            lead(&mut first),
                            Span::styled(
                                format!(" 🖼 {img_name} "),
                                Style::default().fg(theme::AGY).bg(theme::BG_SURFACE),
                            ),
                        ]));
                        continue;
                    }
                    if trimmed.is_empty() {
                        text_lines.push(Line::from(lead(&mut first)));
                        continue;
                    }
                    let rows = wrap_line(l, user_wrap_width);
                    let markers = wrap_markers(l, &rows);
                    for (wrapped, marker) in rows.into_iter().zip(markers) {
                        let mut spans = vec![lead(&mut first)];
                        spans.extend(marker);
                        spans.push(Span::styled(wrapped, user_style));
                        text_lines.push(Line::from(spans));
                    }
                }
                if text_lines.is_empty() && first {
                    text_lines.push(Line::from(marker()));
                }
                if has_checkpoint
                    && !text_lines.is_empty()
                    && let Some(last) = text_lines.last_mut()
                {
                    last.spans
                        .push(Span::styled(" ↺", Style::default().fg(theme::TEXT_DIM)));
                }
                lines.extend(text_lines);
                lines.push(Line::from(""));
            }
            MessageRole::Assistant => {
                if has_thinking(msg) {
                    let thinking = msg.thinking.as_deref().unwrap_or("");
                    let key = ItemKey::thinking(&msg.id);
                    let expanded = is_expanded(v.show_all, v.toggled, &key);
                    let selected = v.cursor == Some(&key);
                    let style = Style::default()
                        .fg(theme::TEXT_DIM)
                        .add_modifier(Modifier::ITALIC);
                    let wrap_w = width.saturating_sub(4).max(10);
                    let mut rows: Vec<(String, Option<Span<'static>>)> = thinking
                        .lines()
                        .flat_map(|l| {
                            let rows = wrap_line(l, wrap_w);
                            let markers = wrap_markers(l, &rows);
                            rows.into_iter().zip(markers)
                        })
                        .filter(|(l, _)| !l.trim().is_empty())
                        .collect();
                    if !rows.is_empty() {
                        push_block_gap(&mut lines);
                        let truncated = !expanded && rows.len() > 2;
                        // Glued when a word is cut, so a partial URL is not linked.
                        let cut_word = truncated
                            && rows[..2].iter().any(|r| r.0.contains("://"))
                            && rows[2].1.as_ref().is_some_and(|m| *m == soft_marker(false));
                        if !expanded {
                            rows.truncate(2);
                        }
                        let n = rows.len();
                        for (i, (row, marker)) in rows.into_iter().enumerate() {
                            let mut spans = vec![Span::raw(" ")];
                            spans.extend(marker);
                            spans.push(Span::styled(row, style));
                            if truncated && i + 1 == n {
                                let more = if cut_word { "…" } else { " …" };
                                spans
                                    .push(Span::styled(more, Style::default().fg(theme::TEXT_DIM)));
                            }
                            if i == 0 {
                                push_item_line(
                                    &mut lines,
                                    &mut selected_line,
                                    spans,
                                    selected,
                                    width,
                                );
                            } else if selected {
                                lines.push(Line::from(with_bg(spans, theme::BG_ELEVATED, width)));
                            } else {
                                lines.push(Line::from(spans));
                            }
                        }
                    }
                }

                let mut error: Option<&str> = None;
                let mut prev_tool = false;
                for seg in segments(msg) {
                    match seg {
                        Segment::Tool(i) => {
                            if !prev_tool {
                                push_block_gap(&mut lines);
                            }
                            prev_tool = true;
                            let tool = &msg.tool_calls.as_deref().unwrap_or(&[])[i];
                            let children = child_tools_by_parent
                                .get(&tool.id)
                                .map(Vec::as_slice)
                                .unwrap_or(&[]);
                            render_tool_item(
                                &mut lines,
                                &mut selected_line,
                                ToolRow {
                                    msg_id: &msg.id,
                                    index: i,
                                    tool,
                                    children,
                                },
                                v,
                                width,
                            );
                        }
                        Segment::Text(t) => {
                            prev_tool = false;
                            let (body_text, err) = split_error(t);
                            if err.is_some() {
                                error = err;
                            }
                            if !body_text.trim().is_empty() {
                                push_block_gap(&mut lines);
                                lines.extend(render_markdown_linked(
                                    body_text, " ", width, &mut urls,
                                ));
                            }
                        }
                    }
                }
                // Streamed parts may not carry the error suffix of the flat text.
                if error.is_none() {
                    error = split_error(&msg.text).1;
                }

                if let Some(err) = error {
                    render_error(&mut lines, err, width);
                }

                if let Some(ref usage) = msg.usage {
                    let usage = usage.trim();
                    let w = usage.chars().count();
                    let pad = if w + 4 <= width { width - w } else { 4 };
                    lines.push(Line::from(vec![
                        Span::raw(" ".repeat(pad)),
                        Span::styled(usage.to_string(), Style::default().fg(theme::TEXT_DIM)),
                    ]));
                }

                if let Some(ref opts) = msg.question_options
                    && v.quick_replies
                    && !opts.is_empty()
                {
                    push_block_gap(&mut lines);
                    lines.push(Line::from(Span::styled(
                        " Quick replies (Alt+1..9):",
                        Style::default().fg(theme::AMBER_SOFT),
                    )));
                    for (idx, opt) in opts.iter().take(9).enumerate() {
                        lines.push(Line::from(vec![
                            Span::styled(
                                format!("   [{}] ", idx + 1),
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

                push_block_gap(&mut lines);
            }
        }
        let after = msg_idx + 1;
        for entry in v
            .side_entries
            .iter()
            .filter(|e| e.after_message_count == after)
        {
            render_side_card(
                &mut urls,
                &mut lines,
                &mut selected_line,
                &mut headers,
                entry,
                v,
                now,
            );
        }
    }

    for entry in v
        .side_entries
        .iter()
        .filter(|e| e.after_message_count > v.messages.len())
    {
        render_side_card(
            &mut urls,
            &mut lines,
            &mut selected_line,
            &mut headers,
            entry,
            v,
            now,
        );
    }

    if v.running {
        // Show Thinking… only when no main-thread tool and no Activity panel entry is running.
        let has_running_main_tool = v
            .messages
            .last()
            .filter(|m| m.role == MessageRole::Assistant)
            .and_then(|m| m.tool_calls.as_ref())
            .is_some_and(|t| {
                t.iter()
                    .any(|t| t.status == ToolStatus::Running && t.parent_tool_use_id.is_none())
            });
        let has_running_activity = v
            .subagents
            .iter()
            .any(|a| a.status == SubagentStatus::Running);
        if !has_running_main_tool && !has_running_activity {
            push_block_gap(&mut lines);
            lines.push(Line::from(vec![
                Span::styled(
                    format!(" {}", spinner_frame(v.spinner)),
                    Style::default().fg(theme::ACCENT),
                ),
                Span::styled(" Thinking…", Style::default().fg(theme::TEXT_MUTED)),
            ]));
            lines.push(Line::from(""));
        }
    }

    (lines, selected_line, headers, urls)
}

/// 7-row Unicode block-art `"tillr"` wordmark with a terracotta `T` crossbar.
const EMPTY_WORDMARK_WIDTH: usize = 26;
const EMPTY_WORDMARK_HEIGHT: usize = 7;

fn empty_wordmark_lines(width: usize, height: usize) -> Vec<Line<'static>> {
    let dim = Style::default().fg(theme::TEXT_DIM);
    let terra = Style::default().fg(theme::BRAND_ACCENT);

    if width < EMPTY_WORDMARK_WIDTH || height < EMPTY_WORDMARK_HEIGHT {
        let top_pad = height.saturating_sub(1) / 2;
        let left_pad = width.saturating_sub(5) / 2;
        let mut lines = vec![Line::from(""); top_pad];
        lines.push(Line::from(vec![
            Span::raw(" ".repeat(left_pad)),
            Span::styled("t", terra.add_modifier(Modifier::BOLD)),
            Span::styled("\u{0131}llr", dim),
        ]));
        return lines;
    }

    let top_pad = height.saturating_sub(EMPTY_WORDMARK_HEIGHT) / 2;
    let left_pad = width.saturating_sub(EMPTY_WORDMARK_WIDTH) / 2;
    let pad = || Span::raw(" ".repeat(left_pad));

    // T (10, dotless ı tucked under its right end) + 2 + l (2) + 2 + l (2) + 2 + r (6) = 26 columns.
    // The T crossbar (row 0) is terracotta, like the app icon.
    const T_ROWS: [&str; EMPTY_WORDMARK_HEIGHT] = [
        "██████████",
        "          ",
        "    ██  ██",
        "    ██  ██",
        "    ██  ██",
        "    ██  ██",
        "    ██  ██",
    ];
    const ILLR_ROWS: [&str; EMPTY_WORDMARK_HEIGHT] = [
        "  ██  ██        ",
        "  ██  ██        ",
        "  ██  ██  ██████",
        "  ██  ██  ██    ",
        "  ██  ██  ██    ",
        "  ██  ██  ██    ",
        "  ██  ██  ██    ",
    ];

    let mut lines = vec![Line::from(""); top_pad];
    for (i, (t, rest)) in T_ROWS.iter().zip(ILLR_ROWS.iter()).enumerate() {
        let t_style = if i == 0 { terra } else { dim };
        lines.push(Line::from(vec![
            pad(),
            Span::styled(*t, t_style),
            Span::styled(*rest, dim),
        ]));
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
            .is_none_or(|s| s.status != SessionStatus::Running && s.side_agents.entries.is_empty())
    {
        app.chat_max_scroll = 0;
        app.chat_scroll = 0;
        app.chat_text = ChatText::default();
        app.side_header_rows.clear();
        app.selection = None;
        draw_empty_wordmark(frame, area);
        return;
    }

    let inner_width = area.width.saturating_sub(2);
    let inner_height = area.height as usize;

    let empty_subs: &[SubagentInfo] = &[];
    let empty_sides: &[crate::side_agent::SideEntry] = &[];
    let view = ChatView {
        messages: &app.messages,
        width: inner_width as usize,
        show_all: app.show_details,
        toggled: &app.toggled_items,
        cursor: app.item_cursor.as_ref(),
        running: app
            .active_session
            .as_ref()
            .is_some_and(|s| s.status == SessionStatus::Running),
        quick_replies: app.quick_replies_available(),
        spinner: app.spinner_tick,
        checkpoints: &app.msg_checkpoint,
        subagents: app
            .active_session
            .as_ref()
            .map(|s| s.subagents.as_slice())
            .unwrap_or(empty_subs),
        side_entries: app
            .active_session
            .as_ref()
            .map(|s| s.side_agents.entries.as_slice())
            .unwrap_or(empty_sides),
        side_collapse: &app.side_collapse,
    };
    let (lines, selected_line, headers, urls) = build_chat(&view);
    let reveal = std::mem::take(&mut app.reveal_item_cursor);
    let prefix = match selected_line {
        Some(line) if reveal => Some(lines[..line].to_vec()),
        _ => None,
    };

    let block = Block::default()
        .padding(Padding::horizontal(1))
        .style(Style::default().bg(theme::BG_BASE));

    app.chat_text = ChatText::with_links(lines, inner_width, &urls);
    let lines = app.chat_text.lines().to_vec();
    app.side_header_rows = headers
        .into_iter()
        .map(|(line, id)| (app.chat_text.row_of(line), id))
        .collect();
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

    let text_area = Rect {
        x: area.x + 1,
        width: inner_width,
        ..area
    };
    app.chat_text
        .paint_links(frame.buffer_mut(), text_area, app.chat_scroll);

    if let Some(sel) = app.selection.as_ref().filter(|s| s.dragged) {
        let (start, end) = sel.range();
        if app.chat_text.extract(start, end) != sel.text {
            app.selection = None;
            return;
        }
        app.chat_text
            .highlight(frame.buffer_mut(), text_area, app.chat_scroll, start, end);
    }
}

/// Compact token count for the context indicator: `850`, `1.2k`, `45k`, `1M`.
fn format_tokens(n: u64) -> String {
    fn trim(v: f64, suffix: &str) -> String {
        let s = format!("{v:.1}");
        format!("{}{suffix}", s.strip_suffix(".0").unwrap_or(&s))
    }
    if n >= 1_000_000 {
        trim(n as f64 / 1_000_000.0, "M")
    } else if n >= 999_500 {
        "1M".to_string()
    } else if n >= 10_000 {
        format!("{}k", (n as f64 / 1000.0).round() as u64)
    } else if n >= 1000 {
        trim(n as f64 / 1000.0, "k")
    } else {
        n.to_string()
    }
}

/// Statusline label for the context usage (`ctx 45k/200k 23%` or `ctx 45k`) and its color:
/// dim normally, amber from 70%, red from 90%.
fn context_label(tokens: u64, window: Option<u64>) -> (String, Color) {
    match window.filter(|w| *w > 0) {
        Some(w) => {
            let pct = tokens as f64 * 100.0 / w as f64;
            let color = if pct >= 90.0 {
                theme::RED
            } else if pct >= 70.0 {
                theme::AMBER
            } else {
                theme::TEXT_DIM
            };
            (
                format!(
                    "ctx {}/{} {}%",
                    format_tokens(tokens),
                    format_tokens(w),
                    pct.round() as u64
                ),
                color,
            )
        }
        None => (format!("ctx {}", format_tokens(tokens)), theme::TEXT_DIM),
    }
}

/// Project folder of the current chat, marked when it runs in a worktree.
pub(crate) fn statusline_folder(app: &App) -> String {
    let folder = shorten_home(&app.active_label_path());
    if app.active_session.as_ref().is_some_and(|s| s.is_worktree()) {
        format!("{folder} (worktree)")
    } else {
        folder
    }
}

/// Context usage of the latest assistant reply that reported it.
fn context_extra(
    messages: &[ChatMessage],
    fallback_window: Option<u64>,
) -> Option<(String, Color)> {
    messages
        .iter()
        .rev()
        .find_map(|m| {
            (m.role == MessageRole::Assistant)
                .then_some(m.context_tokens)
                .flatten()
                .map(|t| (t, m.context_window))
        })
        .map(|(t, w)| context_label(t, w.or(fallback_window)))
}

/// Everything the statusline shows, so it can be built and tested without an `App`.
#[derive(Debug, Clone)]
struct StatusInfo {
    /// Working directory, already shortened with `~`.
    folder: String,
    /// Chat title ("new chat" for drafts, "no chat — press Alt+n" without a session).
    title: String,
    /// Claude Chrome integration enabled for the session.
    chrome: bool,
    /// Daemon connection state; offline is always shown.
    online: bool,
    /// Branch of the session's isolated worktree.
    branch: Option<String>,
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
    unread: usize,
    /// Small never-dropped notes after the left block (e.g. attached images).
    extras: Vec<(String, Color)>,
    banner: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum StatusItem {
    Title,
    Keys,
    Folder,
    Quota,
    Branch,
    Permission,
    Effort,
}

/// Items dropped on narrow terminals, in this order. The model is never dropped.
const STATUS_DROP_ORDER: [StatusItem; 7] = [
    StatusItem::Title,
    StatusItem::Keys,
    StatusItem::Folder,
    StatusItem::Quota,
    StatusItem::Branch,
    StatusItem::Permission,
    StatusItem::Effort,
];

#[derive(Debug, Clone, Copy)]
struct StatusShow {
    title: bool,
    keys: bool,
    folder: bool,
    /// Max columns the folder may take (it is shortened before being dropped).
    folder_cap: usize,
    quota: bool,
    branch: bool,
    permission: bool,
    effort: bool,
}

fn status_left(info: &StatusInfo, show: StatusShow) -> Vec<Span<'static>> {
    let dim = Style::default().fg(theme::TEXT_DIM);
    let sep = || Span::styled(" · ", dim);
    let pct = |v: Option<f64>| {
        Span::styled(
            v.map(|v| format!("{v:.0}%")).unwrap_or_else(|| "--".into()),
            Style::default().fg(quota_color(v)),
        )
    };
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
    let mut first = true;
    let mut push_sep = |spans: &mut Vec<Span<'static>>| {
        if !first {
            spans.push(sep());
        }
        first = false;
    };
    if show.folder && !info.folder.is_empty() {
        push_sep(&mut spans);
        spans.push(Span::styled(
            cut_start(&info.folder, show.folder_cap),
            Style::default().fg(theme::TEXT_MUTED),
        ));
    }
    if show.title && !info.title.is_empty() {
        push_sep(&mut spans);
        spans.push(Span::styled(cut_end(&info.title, 32), dim));
    }
    if !info.online {
        push_sep(&mut spans);
        spans.push(Span::styled(
            "● offline",
            Style::default().fg(theme::RED).add_modifier(Modifier::BOLD),
        ));
    }
    if show.branch
        && let Some(branch) = &info.branch
    {
        push_sep(&mut spans);
        spans.push(Span::styled(
            format!("⎇ {branch}"),
            Style::default().fg(theme::EMERALD_SOFT),
        ));
    }
    if info.queued > 0 {
        push_sep(&mut spans);
        spans.push(Span::styled(
            format!("⏸ {} queued", info.queued),
            Style::default().fg(theme::AMBER),
        ));
    } else if !info.running {
        push_sep(&mut spans);
        spans.push(Span::styled("idle", Style::default().fg(theme::TEXT_DIM)));
    }
    if show.quota
        && let Some((five_h, weekly)) = info.quota
    {
        push_sep(&mut spans);
        spans.push(Span::styled("5h ", dim));
        spans.push(pct(five_h));
        spans.push(Span::styled(" · wk ", dim));
        spans.push(pct(weekly));
    }
    if info.unread > 0 {
        push_sep(&mut spans);
        spans.push(Span::styled(
            format!("✉ {}", info.unread),
            Style::default()
                .fg(theme::AMBER)
                .add_modifier(Modifier::BOLD),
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

fn status_right(info: &StatusInfo, show: StatusShow) -> Vec<Span<'static>> {
    let dim = Style::default().fg(theme::TEXT_DIM);
    let mut spans = vec![
        Span::styled(
            info.agent.label().to_string(),
            Style::default()
                .fg(theme::agent_color(info.agent))
                .add_modifier(Modifier::BOLD),
        ),
        Span::styled(" · ", dim),
        Span::styled(info.model.clone(), Style::default().fg(theme::TEXT_MUTED)),
    ];
    if info.chrome && info.agent == AgentType::Claude {
        spans.push(Span::styled(" · ", dim));
        spans.push(Span::styled("chrome", dim));
    }
    if show.effort
        && let Some(e) = &info.effort
    {
        spans.push(Span::styled(" · ", dim));
        spans.push(Span::styled(
            e.clone(),
            Style::default().fg(theme::TEXT_MUTED),
        ));
    }
    if show.permission
        && let Some(p) = &info.permission
    {
        spans.push(Span::styled(" · ", dim));
        spans.push(Span::styled(
            p.clone(),
            Style::default().fg(theme::TEXT_MUTED),
        ));
    }
    if show.keys {
        spans.push(Span::styled("   Alt+? keys", dim));
    }
    spans.push(Span::raw(" "));
    spans
}

/// Minimum columns the folder is shortened to before it is dropped.
const MIN_FOLDER_COLS: usize = 12;

#[cfg(test)]
fn build_statusline(info: &StatusInfo, width: usize) -> Line<'static> {
    build_statusline_parts(info, width).0
}

/// The statusline plus the (x offset, width) of its right-hand model block.
fn build_statusline_parts(info: &StatusInfo, width: usize) -> (Line<'static>, (usize, usize)) {
    let mut show = StatusShow {
        title: true,
        keys: true,
        folder: true,
        folder_cap: usize::MAX,
        quota: true,
        branch: true,
        permission: true,
        effort: true,
    };
    let mut next_drop = 0;
    loop {
        let left = status_left(info, show);
        let right = status_right(info, show);
        let (lw, rw) = (text_width(&left), text_width(&right));
        let fits = lw + rw < width;
        let item = if fits {
            None
        } else {
            STATUS_DROP_ORDER.get(next_drop).copied()
        };
        let Some(item) = item else {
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
            let right_x = text_width(&spans);
            spans.extend(right);
            return (Line::from(spans), (right_x, rw));
        };
        if item == StatusItem::Folder && show.folder {
            let cur = info.folder.chars().count().min(show.folder_cap);
            if !info.folder.is_empty() && cur > MIN_FOLDER_COLS {
                let overflow = (lw + rw + 1).saturating_sub(width).max(1);
                show.folder_cap = cur.saturating_sub(overflow).max(MIN_FOLDER_COLS);
                continue;
            }
        }
        next_drop += 1;
        match item {
            StatusItem::Title => show.title = false,
            StatusItem::Keys => show.keys = false,
            StatusItem::Folder => show.folder = false,
            StatusItem::Quota => show.quota = false,
            StatusItem::Branch => show.branch = false,
            StatusItem::Permission => show.permission = false,
            StatusItem::Effort => show.effort = false,
        }
    }
}

/// Status line text of the effort; the dot marks a value the running turn does not use yet.
fn effort_label(effort: Option<EffortLevel>, pending: bool) -> Option<String> {
    match (effort, pending) {
        (Some(e), false) => Some(e.as_str().to_string()),
        (e, true) => Some(format!("{} •", e.map_or("auto", |e| e.as_str()))),
        (None, false) => None,
    }
}

/// Draws the statusline and returns the screen rects of its right block
/// (model/effort/permission) and of the agent label at the block's start.
fn draw_statusline(frame: &mut Frame, app: &App, area: Rect) -> (Rect, Rect) {
    let mode_badge = if !app.mouse_captured {
        Some((" SELECT ", theme::AMBER_SOFT))
    } else {
        None
    };
    let session = app.active_session.as_ref();
    let agent = session.map(|s| s.agent).unwrap_or(app.last_agent);
    let quota = app.quota.as_ref().and_then(|q| match agent {
        AgentType::Agy => Some((q.agy.five_hour_remaining, q.agy.weekly_remaining)),
        AgentType::Claude => Some((q.claude.five_hour_remaining, q.claude.weekly_remaining)),
        AgentType::Opencode | AgentType::Codex | AgentType::Copilot => None,
    });
    let mut extras = Vec::new();
    if !app.pending_images.is_empty() {
        extras.push((format!("· {} img", app.pending_images.len()), theme::CLAUDE));
    }
    if let Some(ctx) = context_extra(
        &app.messages,
        app.context_windows.get(&app.context_window_key()).copied(),
    ) {
        extras.push(ctx);
    }
    let info = StatusInfo {
        folder: statusline_folder(app),
        title: match session {
            Some(s) if s.draft => "new chat".to_string(),
            Some(s) => s.title.clone(),
            None => "no chat — press Alt+n".to_string(),
        },
        chrome: session.is_some_and(|s| s.chrome),
        online: app.daemon_online,
        branch: session.and_then(|s| s.worktree_branch.clone()),
        mode_badge,
        agent,
        model: session
            .and_then(|s| s.model.clone())
            .unwrap_or_else(|| DEFAULT_MODEL_LABEL.to_string()),
        effort: session.and_then(|s| effort_label(s.effort, s.effort_pending)),
        permission: session
            .and_then(|s| s.permission_mode)
            .map(|p| p.label().to_string()),
        quota,
        running: session.is_some_and(|s| s.status == SessionStatus::Running),
        queued: session.map_or(0, |s| s.queue.len()),
        unread: app.unread_notifications.len(),
        extras,
        banner: app.status_banner.clone(),
    };
    let (line, (right_x, right_w)) = build_statusline_parts(&info, area.width as usize);
    frame.render_widget(
        Paragraph::new(line).style(Style::default().bg(theme::BG_BASE)),
        area,
    );
    let x = area.x.saturating_add(right_x.min(u16::MAX as usize) as u16);
    let w = (right_w.min(u16::MAX as usize) as u16).min(area.right().saturating_sub(x));
    let aw = (info.agent.label().chars().count().min(u16::MAX as usize) as u16).min(w);
    (
        Rect::new(x, area.y, w, area.height),
        Rect::new(x, area.y, aw, area.height),
    )
}

fn build_composer_paragraph(app: &App, width: u16) -> (Paragraph<'static>, usize) {
    let mut content: Vec<Line<'static>> = Vec::new();
    if !app.pending_images.is_empty() {
        let mut chip_spans = vec![Span::raw("  ")];
        for (idx, (img, bytes_len)) in app.pending_images.iter().enumerate() {
            let kb = (*bytes_len as f64 / 1024.0).max(0.1);
            chip_spans.push(Span::styled(
                format!(" {}:{} ({:.0}KB) ", idx + 1, img.name, kb),
                Style::default()
                    .fg(theme::TEXT_ACCENT)
                    .add_modifier(Modifier::BOLD),
            ));
            chip_spans.push(Span::raw(" "));
        }
        content.push(Line::from(chip_spans));
    }

    const QUEUE_HINT: &str =
        "Enter queue · Ctrl+Enter/Alt+Shift+S parallel · Alt+Shift+I stop & send · /queue /side";
    if app.composer.is_empty() && app.can_queue() && app.pending_images.is_empty() {
        let inner = (width as usize).saturating_sub(2);
        let gap = inner.saturating_sub(QUEUE_HINT.chars().count());
        let mut spans = Vec::new();
        if gap >= 2 {
            spans.push(Span::raw(" ".repeat(gap)));
            spans.push(Span::styled(
                QUEUE_HINT,
                Style::default().fg(theme::TEXT_DIM),
            ));
        }
        content.push(Line::from(spans));
    } else if app.composer.is_empty() && app.composer_mode == ComposerMode::Normal {
        content.push(Line::from(Span::styled(
            "i to type…",
            Style::default().fg(theme::TEXT_DIM),
        )));
    } else {
        let inner_w = (width as usize).saturating_sub(2).max(1);
        let base = Style::default().fg(theme::TEXT_PRIMARY);
        let layout = composer_layout(&app.composer, inner_w);
        let sel = app.composer_selection();
        // Char index of the first char of each row (rows hold exactly their chars,
        // separated by one char for a hard newline).
        let mut idx = 0usize;
        for (r, l) in layout.rows.iter().enumerate() {
            let n = l.chars().count();
            match sel {
                Some((s, e)) if s < idx + n.max(1) && e > idx => {
                    let a = s.saturating_sub(idx).min(n);
                    let b = e.saturating_sub(idx).min(n);
                    let part =
                        |x: usize, y: usize| -> String { l.chars().skip(x).take(y - x).collect() };
                    content.push(Line::from(vec![
                        Span::styled(part(0, a), base),
                        Span::styled(part(a, b), base.add_modifier(Modifier::REVERSED)),
                        Span::styled(part(b, n), base),
                    ]));
                }
                _ => content.push(Line::from(Span::styled(l.clone(), base))),
            }
            idx += n;
            // Hard newline consumes one char index if the next row starts a new line.
            if r + 1 < layout.rows.len()
                && layout.positions.get(idx).is_some_and(|&(pr, _)| pr == r)
            {
                idx += 1;
            }
        }
    }

    // The mode is only worth showing when vim offers two of them.
    let (border_color, mode_label) = match app.composer_mode {
        ComposerMode::Insert => (theme::AMBER_MUTED, " INSERT "),
        ComposerMode::Normal => (theme::GRAY_MODE, " NORMAL "),
    };
    // Rows are pre-wrapped by `composer_layout`, so one `Line` is one screen row.
    let content_lines = content.len().max(1);
    let mut block = Block::default()
        .borders(Borders::TOP | Borders::BOTTOM)
        .border_style(Style::default().fg(border_color))
        .padding(Padding::horizontal(1))
        .style(Style::default().bg(theme::BG_BASE));
    if app.vim_mode {
        block = block.title(mode_label);
    }
    let para = Paragraph::new(content).block(block);
    (para, content_lines)
}

/// Char-wrapped composer text: one entry per visual row plus the (row, col) of
/// every char index (and of the end-of-text position, last).
struct ComposerLayout {
    rows: Vec<String>,
    positions: Vec<(usize, usize)>,
}

fn composer_layout(text: &str, inner_w: usize) -> ComposerLayout {
    use unicode_width::UnicodeWidthChar;
    let inner_w = inner_w.max(1);
    let mut rows: Vec<String> = vec![String::new()];
    let mut positions = Vec::with_capacity(text.len() + 1);
    let mut row = 0usize;
    let mut col = 0usize;
    for ch in text.chars() {
        if ch == '\n' {
            positions.push((row, col));
            rows.push(String::new());
            row += 1;
            col = 0;
            continue;
        }
        let w = ch.width().unwrap_or(0);
        if col > 0 && col + w > inner_w {
            rows.push(String::new());
            row += 1;
            col = 0;
        }
        positions.push((row, col));
        rows[row].push(ch);
        col += w;
    }
    // The end-of-text cursor needs a free cell; open a new row if the line is full.
    if col >= inner_w {
        rows.push(String::new());
        row += 1;
        col = 0;
    }
    positions.push((row, col));
    ComposerLayout { rows, positions }
}

/// Cursor (row, col) inside the composer content, counting the image-chip row.
fn composer_cursor_row_col(app: &App, inner_w: usize) -> (usize, usize) {
    let img_rows = usize::from(!app.pending_images.is_empty());
    let layout = composer_layout(&app.composer, inner_w);
    let cursor = app.composer_cursor.min(layout.positions.len() - 1);
    let (r, c) = layout.positions[cursor];
    (r + img_rows, c)
}

/// Char index of the composer text shown at a screen cell (clamped to the text).
pub(crate) fn composer_index_at(app: &App, x: u16, y: u16) -> usize {
    let area = app.layout.composer;
    let inner_w = area.width.saturating_sub(2).max(1) as usize;
    let layout = composer_layout(&app.composer, inner_w);
    let img_rows = usize::from(!app.pending_images.is_empty());
    let max_y = area.y + area.height.saturating_sub(2);
    let shown = y.clamp(area.y + 1, max_y.max(area.y + 1)) - area.y - 1;
    let Some(row) = (shown as usize + app.composer_scroll).checked_sub(img_rows) else {
        return 0;
    };
    let col = x.saturating_sub(area.x + 1) as usize;
    let len = layout.positions.len() - 1;
    if row > layout.positions[len].0 {
        return len;
    }
    layout
        .positions
        .iter()
        .rposition(|&(r, c)| r == row && c <= col)
        .or_else(|| layout.positions.iter().position(|&(r, _)| r == row))
        .unwrap_or(len)
}

/// First visible composer row so the cursor row stays on screen.
fn composer_scroll_for(cursor_row: usize, total: usize, visible: usize) -> usize {
    let max_scroll = total.saturating_sub(visible);
    (cursor_row + 1).saturating_sub(visible).min(max_scroll)
}

fn compute_composer_cursor_pos(app: &App, area: Rect, scroll_y: usize) -> (u16, u16) {
    let inner_w = area.width.saturating_sub(2).max(1) as usize;
    let (row, col) = composer_cursor_row_col(app, inner_w);

    let max_x = area.x.saturating_add(area.width.saturating_sub(2));
    // Last row above the bottom rule.
    let max_y = area.y.saturating_add(area.height.saturating_sub(2));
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
    let mut area = centered_rect(60, 65, frame.area());
    // The agent row needs 56 columns; keep the modal wide enough on narrow terminals.
    let full = frame.area();
    let min_w = 60.min(full.width);
    if area.width < min_w {
        area.width = min_w;
        area.x = full.x + (full.width - min_w) / 2;
    }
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
        .style(Style::default().bg(theme::BG_POPUP).fg(theme::TEXT_PRIMARY));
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

    let copilot_style = if m.agent == AgentType::Copilot {
        Style::default()
            .fg(theme::BG_BASE)
            .bg(theme::COPILOT)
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
            Span::raw("  "),
            Span::styled(" copilot ", copilot_style),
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
                        Style::default().fg(theme::TEXT_MUTED),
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
                .bg(theme::ACCENT_SOFT)
                .add_modifier(Modifier::BOLD),
        );
    frame.render_stateful_widget(list, chunks[3], &mut state);
    area
}

fn draw_model_picker_modal(
    frame: &mut Frame,
    m: &crate::app::ModelPickerModal,
    current: Option<&str>,
) -> Rect {
    let area = centered_rect(60, 60, frame.area());
    frame.render_widget(Clear, area);

    let block = Block::default()
        .title(" Select Model (j/k · Enter Apply · Esc Cancel) ")
        .borders(Borders::ALL)
        .border_style(Style::default().fg(theme::ACCENT))
        .style(Style::default().bg(theme::BG_POPUP).fg(theme::TEXT_PRIMARY));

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
            let active = opt.value == current.unwrap_or("");
            let mut spans = vec![
                Span::styled(
                    if active { " ✓ " } else { "   " },
                    Style::default().fg(theme::TEXT_ACCENT),
                ),
                Span::styled(
                    opt.label.clone(),
                    Style::default()
                        .fg(theme::TEXT_PRIMARY)
                        .add_modifier(Modifier::BOLD),
                ),
            ];
            let muted = [opt.group.as_str(), desc]
                .into_iter()
                .filter(|t| !t.is_empty())
                .collect::<Vec<_>>()
                .join(" · ");
            // The default entry keeps its description on a second line.
            if opt.value.is_empty() {
                let second = Span::styled(
                    format!("     {muted}"),
                    Style::default().fg(theme::TEXT_MUTED),
                );
                return ListItem::new(vec![Line::from(spans), Line::from(second)]);
            }
            if !muted.is_empty() {
                spans.push(Span::styled(
                    format!(" · {muted}"),
                    Style::default().fg(theme::TEXT_MUTED),
                ));
            }
            ListItem::new(Line::from(spans))
        })
        .collect();
    let mut state = ListState::default();
    if !items.is_empty() {
        state.select(Some(m.selected.min(items.len() - 1)));
    }
    let list = List::new(items)
        .block(block)
        .highlight_style(Style::default().bg(theme::ACCENT_SOFT));
    frame.render_stateful_widget(list, area, &mut state);
    area
}

/// Inline slash-command autocomplete, drawn just above the composer.
fn draw_slash_autocomplete(frame: &mut Frame, app: &App, chat: Rect, composer: Rect) -> Rect {
    let groups = app.slash_entries();
    if groups.is_empty() {
        return Rect::default();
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
                    .bg(theme::ACCENT_SOFT)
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
                .style(Style::default().bg(theme::BG_POPUP).fg(theme::TEXT_BODY)),
        ),
        area,
    );
    area
}

/// Maximum visible item rows in a popup before it scrolls.
const POPUP_MAX_ROWS: usize = 12;

/// Generic nested popup menu, centered.
fn draw_popup_modal(frame: &mut Frame, popup: &crate::popup::Popup) -> Rect {
    use crate::popup::ItemKind;
    let items = popup.visible_items();
    let filter = popup.filter();
    let filter_rows = usize::from(filter.is_some());
    let screen = frame.area();
    let max_width = if popup.current_hint().is_some() {
        76
    } else {
        64
    };
    let width = max_width
        .min(screen.width.saturating_sub(2))
        .max(20)
        .min(screen.width);
    let rows = items.len().clamp(1, POPUP_MAX_ROWS);
    let height = ((rows + filter_rows + 4) as u16)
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
    // Always keep at least one item row, even on very short terminals.
    let visible = (height as usize).saturating_sub(4 + filter_rows).max(1);
    let sel = popup.selected.min(items.len().saturating_sub(1));
    let offset = (sel + 1).saturating_sub(visible);
    let mut lines: Vec<Line> = Vec::new();
    if let Some(q) = filter {
        lines.push(Line::from(vec![
            Span::styled(" / ", Style::default().fg(theme::ACCENT)),
            Span::styled(q.to_string(), Style::default().fg(theme::TEXT_BODY)),
            Span::styled("▌", Style::default().fg(theme::ACCENT)),
        ]));
    }
    if items.is_empty() {
        lines.push(Line::from(Span::styled(
            "   No matches",
            Style::default().fg(theme::TEXT_DIM),
        )));
    }
    for (i, it) in items.iter().enumerate().skip(offset).take(visible) {
        let is_sel = i == sel;
        let style = if is_sel {
            Style::default()
                .fg(theme::TEXT_BODY)
                .bg(theme::ACCENT_SOFT)
                .add_modifier(Modifier::BOLD)
        } else {
            Style::default().fg(theme::TEXT_BODY)
        };
        let value = match (&it.kind, &it.value) {
            (ItemKind::Toggle { on, .. }, None) => (if *on { "[on]" } else { "[off]" }).to_string(),
            (_, Some(v)) if v == "current" => "✓".to_string(),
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
        let mut spans = vec![Span::styled(if is_sel { " ▶ " } else { "   " }, style)];
        // Running chats carry a leading `● `: paint the dot emerald.
        if let Some(rest) = label.strip_prefix("● ") {
            spans.push(Span::styled("●", style.fg(theme::EMERALD)));
            spans.push(Span::styled(format!(" {rest}"), style));
        } else if let Some((name, desc)) = label.split_once(" · ") {
            // `name · description`: the description is secondary text.
            spans.push(Span::styled(name.to_string(), style));
            spans.push(Span::styled(
                format!(" · {desc}"),
                style
                    .fg(theme::row_dim(is_sel))
                    .remove_modifier(Modifier::BOLD),
            ));
        } else {
            spans.push(Span::styled(label, style));
        }
        let accent = match &it.kind {
            ItemKind::Toggle { on, .. } => *on,
            _ => it.value.as_deref() == Some("current"),
        };
        spans.push(Span::styled(
            format!("  {right}"),
            Style::default().fg(if accent {
                theme::TEXT_ACCENT
            } else {
                theme::TEXT_DIM
            }),
        ));
        lines.push(Line::from(spans));
    }
    lines.push(Line::from(""));
    lines.push(Line::from(Span::styled(
        popup
            .current_hint()
            .unwrap_or(" ↑↓ move · Enter/→ open · Space toggle · Esc back")
            .to_string(),
        Style::default().fg(theme::TEXT_DIM),
    )));
    frame.render_widget(
        Paragraph::new(lines).block(
            Block::default()
                .title(format!(" {} ", popup.current_title()))
                .borders(Borders::ALL)
                .border_style(Style::default().fg(theme::ACCENT))
                .style(Style::default().bg(theme::BG_POPUP).fg(theme::TEXT_BODY)),
        ),
        area,
    );
    area
}

/// Compact elapsed time: `45s`, `3m 12s`, `1h 02m`.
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

/// Seconds an activity has been running (or total runtime when finished).
fn activity_elapsed_secs(a: &SubagentInfo, now: chrono::DateTime<chrono::Utc>) -> Option<i64> {
    let start = chrono::DateTime::parse_from_rfc3339(&a.started_at)
        .ok()?
        .with_timezone(&chrono::Utc);
    let end = if a.status == SubagentStatus::Running {
        now
    } else if let Some(ref ended) = a.ended_at {
        chrono::DateTime::parse_from_rfc3339(ended)
            .ok()
            .map(|dt| dt.with_timezone(&chrono::Utc))
            .unwrap_or(now)
    } else {
        now
    };
    Some((end - start).num_seconds().max(0))
}

/// Total wall-clock elapsed seconds across all entries.
fn total_activity_elapsed_secs(
    agents: &[SubagentInfo],
    now: chrono::DateTime<chrono::Utc>,
) -> Option<i64> {
    let mut min_start: Option<chrono::DateTime<chrono::Utc>> = None;
    let mut max_end: Option<chrono::DateTime<chrono::Utc>> = None;
    for a in agents {
        let Ok(start) = chrono::DateTime::parse_from_rfc3339(&a.started_at) else {
            continue;
        };
        let start = start.with_timezone(&chrono::Utc);
        let end = if a.status == SubagentStatus::Running {
            now
        } else if let Some(ref ended) = a.ended_at {
            chrono::DateTime::parse_from_rfc3339(ended)
                .ok()
                .map(|dt| dt.with_timezone(&chrono::Utc))
                .unwrap_or(now)
        } else {
            now
        };
        min_start = Some(min_start.map_or(start, |cur| cur.min(start)));
        max_end = Some(max_end.map_or(end, |cur| cur.max(end)));
    }
    Some((max_end? - min_start?).num_seconds().max(0))
}

fn activity_badge(a: &SubagentInfo) -> String {
    match a.effective_kind() {
        ActivityKind::Subagent => "[subagent]".to_string(),
        ActivityKind::Delegation => match a.engine.as_deref().filter(|e| !e.is_empty()) {
            Some(engine) => format!("[worker·{engine}]"),
            None => "[worker]".to_string(),
        },
        ActivityKind::Background => "[bg]".to_string(),
    }
}

fn format_grouped_activity_summary(agents: &[SubagentInfo]) -> String {
    let mut sub_count = 0usize;
    let mut bg_count = 0usize;
    let mut workers: Vec<&SubagentInfo> = Vec::new();
    for a in agents
        .iter()
        .filter(|a| a.status == SubagentStatus::Running)
    {
        match a.effective_kind() {
            ActivityKind::Subagent => sub_count += 1,
            ActivityKind::Delegation => workers.push(a),
            ActivityKind::Background => bg_count += 1,
        }
    }
    let mut parts = Vec::new();
    if sub_count > 0 {
        parts.push(if sub_count == 1 {
            "1 subagent".to_string()
        } else {
            format!("{sub_count} subagents")
        });
    }
    if !workers.is_empty() {
        let label = if workers.len() == 1 {
            "1 worker".to_string()
        } else {
            format!("{} workers", workers.len())
        };
        let mut engines: Vec<&str> = Vec::new();
        for w in &workers {
            if let Some(e) = w.engine.as_deref().filter(|e| !e.is_empty())
                && !engines.contains(&e)
            {
                engines.push(e);
            }
        }
        if engines.is_empty() {
            parts.push(label);
        } else {
            parts.push(format!("{label} ({})", engines.join(", ")));
        }
    }
    if bg_count > 0 {
        parts.push(format!("{bg_count} bg"));
    }
    if parts.is_empty() {
        return "Activity".to_string();
    }
    parts.join(" · ")
}

fn format_activity_header(agents: &[SubagentInfo]) -> String {
    let mut active = 0usize;
    let mut done = 0usize;
    let mut failed = 0usize;
    for a in agents {
        match a.status {
            SubagentStatus::Running => active += 1,
            SubagentStatus::Done => done += 1,
            SubagentStatus::Error => failed += 1,
        }
    }
    let mut counts = Vec::new();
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

fn activity_status_text(a: &SubagentInfo) -> String {
    match a.status {
        SubagentStatus::Running => a.activity.clone().unwrap_or_else(|| "working".to_string()),
        SubagentStatus::Done => a.summary.clone().unwrap_or_else(|| "finished".to_string()),
        SubagentStatus::Error => a.error.clone().unwrap_or_else(|| "failed".to_string()),
    }
}

/// Renders the unified Activity panel above the composer.
/// - Empty `agents`: returns no lines.
/// - Collapsed (`!open`): 1 summary line with 1 spinner if any running (else ✓/✗),
///   grouped counts, active name/elapsed, and `[Alt+p]`.
/// - Expanded (`open`): STATIC header (zero spinner), rows with spinner only on `Running`
///   entries, expanded row details for ids in `expanded_ids`, bounded to `max_height`.
#[allow(clippy::too_many_arguments)]
fn activity_panel_lines(
    agents: &[SubagentInfo],
    open: bool,
    selected: usize,
    expanded_ids: &HashSet<String>,
    now: chrono::DateTime<chrono::Utc>,
    spinner: usize,
    width: usize,
    max_height: usize,
) -> Vec<Line<'static>> {
    if agents.is_empty() || width < 4 || max_height == 0 {
        return Vec::new();
    }
    let muted = Style::default().fg(theme::TEXT_MUTED);
    let dim = Style::default().fg(theme::TEXT_DIM);
    let body = Style::default().fg(theme::TEXT_BODY);

    let running: Vec<&SubagentInfo> = agents
        .iter()
        .filter(|a| a.status == SubagentStatus::Running)
        .collect();
    let has_running = !running.is_empty();
    let has_error = agents.iter().any(|a| a.status == SubagentStatus::Error);

    if !open {
        let (icon, icon_color) = if has_running {
            (spinner_frame(spinner), theme::ACCENT)
        } else if has_error {
            ("✗", theme::RED)
        } else {
            ("✓", theme::EMERALD)
        };
        let hint = "  [Alt+p]";
        let hint_w = hint.chars().count();
        let show_hint = width > hint_w + 8;
        let avail_total = if show_hint { width - hint_w } else { width };

        let mut spans = vec![
            Span::styled(format!(" {icon}"), Style::default().fg(icon_color)),
            Span::styled(
                format!(" {}", format_grouped_activity_summary(agents)),
                muted,
            ),
        ];
        let mut used = text_width(&spans);

        if let Some(primary) = running.first() {
            let elapsed = activity_elapsed_secs(primary, now)
                .map(|s| format!(" {}", format_elapsed(s)))
                .unwrap_or_default();
            let sep = " · ";
            let fixed = sep.chars().count() + elapsed.chars().count();
            if avail_total > used + fixed + 2 {
                let name_avail = avail_total - used - fixed;
                let name = cut_end(&primary.name, name_avail);
                let name_w = name.chars().count();
                spans.push(Span::styled(sep, muted));
                spans.push(Span::styled(name, body));
                spans.push(Span::styled(elapsed.clone(), dim));
                used += fixed + name_w;
            } else if avail_total > used + elapsed.chars().count() && !elapsed.is_empty() {
                spans.push(Span::styled(elapsed.clone(), dim));
                used += elapsed.chars().count();
            }
        } else if let Some(total_secs) = total_activity_elapsed_secs(agents, now) {
            let elapsed = format!(" · {}", format_elapsed(total_secs));
            if avail_total >= used + elapsed.chars().count() {
                spans.push(Span::styled(elapsed.clone(), dim));
                used += elapsed.chars().count();
            }
        }

        if show_hint && width >= used + hint_w {
            let pad = width.saturating_sub(used + hint_w);
            if pad > 0 {
                spans.push(Span::raw(" ".repeat(pad)));
            }
            spans.push(Span::styled(hint, dim));
        }

        return vec![Line::from(spans)];
    }

    // Expanded view: static header (ZERO braille spinner).
    let header_left = format!(" {}", format_activity_header(agents));
    let header_hint = "  [↑/↓ Enter Esc]";
    let header_style = Style::default()
        .fg(theme::TEXT_PRIMARY)
        .add_modifier(Modifier::BOLD);
    let mut header_spans = vec![Span::styled(
        cut_end(&header_left, width.saturating_sub(1)),
        header_style,
    )];
    let h_used = text_width(&header_spans);
    let h_hint_w = header_hint.chars().count();
    if width >= h_used + h_hint_w {
        let pad = width.saturating_sub(h_used + h_hint_w);
        if pad > 0 {
            header_spans.push(Span::raw(" ".repeat(pad)));
        }
        header_spans.push(Span::styled(header_hint, dim));
    }
    let header = Line::from(with_bg(header_spans, theme::BG_ELEVATED, width));
    if max_height == 1 {
        return vec![header];
    }

    let sel = selected.min(agents.len() - 1);
    let mut body_lines: Vec<Line<'static>> = Vec::new();
    let mut selected_range = (0usize, 0usize);

    for (idx, a) in agents.iter().enumerate() {
        let is_sel = idx == sel;
        let row_start = body_lines.len();
        let marker = if is_sel { "▸ " } else { "  " };
        let (icon, icon_color) = match a.status {
            SubagentStatus::Running => (spinner_frame(spinner), theme::ACCENT),
            SubagentStatus::Done => ("✓", theme::EMERALD),
            SubagentStatus::Error => ("✗", theme::RED),
        };
        let badge = activity_badge(a);
        let elapsed = activity_elapsed_secs(a, now)
            .map(format_elapsed)
            .unwrap_or_default();
        let tools_badge = match a.tool_count.unwrap_or(0) {
            0 => String::new(),
            1 => "1 tool".to_string(),
            n => format!("{n} tools"),
        };

        let mut right_parts = Vec::new();
        if !tools_badge.is_empty() {
            right_parts.push(tools_badge);
        }
        if !elapsed.is_empty() {
            right_parts.push(elapsed);
        }
        let right_text = if right_parts.is_empty() {
            String::new()
        } else {
            format!("  {}", right_parts.join(" · "))
        };
        let right_w = right_text.chars().count();

        let mut spans = vec![
            Span::styled(
                format!(" {marker}"),
                Style::default().fg(if is_sel {
                    theme::ACCENT
                } else {
                    theme::TEXT_DIM
                }),
            ),
            Span::styled(format!("{icon} "), Style::default().fg(icon_color)),
            Span::styled(format!("{badge} "), Style::default().fg(theme::TEXT_DIM)),
        ];
        let prefix_w = text_width(&spans);
        let mid_budget = width.saturating_sub(prefix_w + right_w);
        let name_budget = mid_budget
            .min(a.name.chars().count().max(1))
            .min(mid_budget / 2 + 8);
        let name_str = cut_end(&a.name, name_budget.max(4).min(mid_budget));
        let name_w = name_str.chars().count();
        spans.push(Span::styled(
            name_str,
            Style::default()
                .fg(theme::TEXT_PRIMARY)
                .add_modifier(if is_sel {
                    Modifier::BOLD
                } else {
                    Modifier::empty()
                }),
        ));

        let status_budget = mid_budget.saturating_sub(name_w + 2);
        if status_budget >= 4 {
            let st = activity_status_text(a);
            let st_color = if a.status == SubagentStatus::Error {
                theme::RED
            } else {
                theme::TEXT_MUTED
            };
            spans.push(Span::styled(
                format!("  {}", cut_end(&st, status_budget)),
                Style::default().fg(st_color),
            ));
        }

        let used_mid = text_width(&spans);
        if !right_text.is_empty() && width >= used_mid + right_w {
            let pad = width.saturating_sub(used_mid + right_w);
            if pad > 0 {
                spans.push(Span::raw(" ".repeat(pad)));
            }
            spans.push(Span::styled(right_text, dim));
        }

        if is_sel {
            body_lines.push(Line::from(with_bg(spans, theme::BG_ELEVATED, width)));
        } else {
            body_lines.push(Line::from(spans));
        }

        if expanded_ids.contains(&a.id) {
            let detail_max = width.saturating_sub(7).max(8);
            if a.effective_kind() == ActivityKind::Delegation {
                if let Some(ref branch) = a.branch {
                    body_lines.push(Line::from(Span::styled(
                        format!(
                            "     branch: {}",
                            cut_end(branch, detail_max.saturating_sub(8))
                        ),
                        dim,
                    )));
                }
                if let Some(ref files) = a.changed_files
                    && !files.is_empty()
                {
                    let joined = files.join(", ");
                    body_lines.push(Line::from(Span::styled(
                        format!(
                            "     files ({}): {}",
                            files.len(),
                            cut_end(&joined, detail_max.saturating_sub(12))
                        ),
                        dim,
                    )));
                }
                if let Some(ref summary) = a.summary
                    && !summary.trim().is_empty()
                {
                    body_lines.push(Line::from(Span::styled(
                        format!(
                            "     {}",
                            cut_end(summary.trim().lines().next().unwrap_or(""), detail_max)
                        ),
                        muted,
                    )));
                }
                if let Some(ref error) = a.error
                    && !error.trim().is_empty()
                {
                    body_lines.push(Line::from(Span::styled(
                        format!(
                            "     {}",
                            cut_end(error.trim().lines().next().unwrap_or(""), detail_max)
                        ),
                        Style::default().fg(theme::RED),
                    )));
                }
            }
            if let Some(ref recent) = a.recent_tools {
                for t in recent {
                    let (t_icon, t_color) = match t.status {
                        SubagentStatus::Running => ("•", theme::TEXT_MUTED),
                        SubagentStatus::Done => ("✓", theme::EMERALD),
                        SubagentStatus::Error => ("✗", theme::RED),
                    };
                    let mut tspans = vec![
                        Span::raw("     "),
                        Span::styled(format!("{t_icon} "), Style::default().fg(t_color)),
                        Span::styled(t.name.clone(), body),
                    ];
                    let t_used = text_width(&tspans) + 2;
                    let t_budget = width.saturating_sub(t_used);
                    if let Some(ref s) = t.summary
                        && t_budget >= 4
                    {
                        tspans.push(Span::styled(format!("  {}", cut_end(s, t_budget)), dim));
                    }
                    body_lines.push(Line::from(tspans));
                }
            }
        }

        if is_sel {
            selected_range = (row_start, body_lines.len());
        }
    }

    let body_cap = max_height - 1;
    let total_body = body_lines.len();
    let window_start = if total_body <= body_cap {
        0
    } else if selected_range.1 > body_cap {
        selected_range
            .1
            .saturating_sub(body_cap)
            .min(total_body - body_cap)
    } else {
        0
    };
    let mut out = Vec::with_capacity(max_height);
    out.push(header);
    out.extend(body_lines.into_iter().skip(window_start).take(body_cap));
    out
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
/// Selectable agent-question overlay anchored just above the composer.
fn draw_question_overlay(frame: &mut Frame, app: &App, m: &crate::app::QuestionModal) -> Rect {
    let screen = frame.area();
    let comp = app.layout.composer;
    let Some(q) = app.current_question() else {
        return Rect::default();
    };
    let width = comp.width.clamp(20.min(screen.width), screen.width);
    let inner = (width as usize).saturating_sub(4);
    // The full question is wrapped inside the box (never truncated in the title).
    let prefix = match (q.question_index, q.question_total) {
        (Some(idx), Some(total)) if total > 1 => format!("? ({idx}/{total}) "),
        _ => "? ".to_string(),
    };
    let header: Vec<String> = q
        .question
        .lines()
        .enumerate()
        .flat_map(|(i, l)| {
            let l = if i == 0 {
                format!("{prefix}{l}")
            } else {
                l.to_string()
            };
            wrap_line(&l, inner.saturating_sub(1).max(1))
        })
        .collect();
    let rows = q.options.len() + 1;
    let want = (header.len() + rows) as u16 + 2 + u16::from(m.typing.is_some());
    let avail = comp.y.saturating_sub(screen.y).max(3);
    let height = want.min(avail).min(screen.height);
    let area = Rect {
        x: comp.x.min(screen.x + screen.width.saturating_sub(width)),
        y: comp.y.saturating_sub(height).max(screen.y),
        width,
        height,
    };
    frame.render_widget(Clear, area);
    let mut lines: Vec<Line> = Vec::new();
    let row = |selected: bool, text: String| {
        let (mark, style) = if selected {
            (
                "▶ ",
                Style::default()
                    .fg(theme::ACCENT)
                    .add_modifier(Modifier::BOLD),
            )
        } else {
            ("  ", Style::default().fg(theme::TEXT_BODY))
        };
        Line::from(Span::styled(format!(" {mark}{text}"), style))
    };
    for (i, opt) in q.options.iter().enumerate() {
        let check = if q.multi_select {
            if m.checked.contains(&i) {
                "[x] "
            } else {
                "[ ] "
            }
        } else {
            ""
        };
        let label = if i < 9 {
            format!("{check}{}. {opt}", i + 1)
        } else {
            format!("{check}{opt}")
        };
        lines.push(row(
            m.selected == i && m.typing.is_none(),
            truncate_one_line(&label, inner),
        ));
    }
    lines.push(row(
        m.selected == q.options.len() && m.typing.is_none(),
        "✎ free answer (Tab)".to_string(),
    ));
    // Scroll the options so the selected row stays visible; the question keeps
    // as many lines as fit while leaving room for at least one option row.
    let body = (height as usize).saturating_sub(2 + usize::from(m.typing.is_some()));
    let header_shown = header.len().min(body.saturating_sub(1));
    let visible = body.saturating_sub(header_shown).max(1);
    let offset = (m.selected.min(rows - 1) + 1).saturating_sub(visible);
    lines.drain(..offset.min(lines.len()));
    let head_style = Style::default()
        .fg(theme::TEXT_PRIMARY)
        .add_modifier(Modifier::BOLD);
    for (i, l) in header.into_iter().take(header_shown).enumerate() {
        lines.insert(i, Line::from(Span::styled(format!(" {l}"), head_style)));
    }
    if let Some(buf) = &m.typing {
        let n = buf.chars().count();
        let tail: String = buf
            .chars()
            .skip(n.saturating_sub(inner.saturating_sub(4)))
            .collect();
        lines.push(Line::from(vec![
            Span::styled(" > ", Style::default().fg(theme::ACCENT)),
            Span::styled(tail, Style::default().fg(theme::TEXT_BODY)),
            Span::styled("▏", Style::default().fg(theme::ACCENT)),
        ]));
    }
    let hint = if m.typing.is_some() {
        " ⏎ send  Esc back "
    } else if q.multi_select {
        " j/k move  Space/1-9 toggle  ⏎ send  Esc later (Alt+Q reopens) "
    } else {
        " j/k·1-9 choose  ⏎ send  Esc later (Alt+Q reopens) "
    };
    let block = Block::default()
        .title_bottom(hint)
        .borders(Borders::ALL)
        .border_style(Style::default().fg(theme::ACCENT))
        .style(Style::default().bg(theme::BG_POPUP).fg(theme::TEXT_BODY));
    frame.render_widget(Paragraph::new(lines).block(block), area);
    area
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
                .style(Style::default().bg(theme::BG_POPUP).fg(theme::TEXT_BODY)),
        ),
        area,
    );
    area
}

/// "Remote access / Android app" detail: toggle state, pairing QR, pair URI and APK link.
/// Rows taken by `text` when wrapped at word boundaries to `width` columns.
fn word_rows(text: &str, width: usize) -> usize {
    use unicode_width::UnicodeWidthStr;
    let width = width.max(1);
    let (mut rows, mut used) = (1, 0);
    for word in text.split_inclusive(' ') {
        let len = word.trim_end().width();
        if used > 0 && used + len > width {
            rows += 1;
            used = 0;
        }
        rows += len.saturating_sub(1) / width;
        used = if len > width {
            (len - 1) % width + 1
        } else {
            used + len
        };
        used += word.width() - len;
    }
    rows
}

fn draw_remote_modal(frame: &mut Frame, m: &crate::remote::RemoteModal) -> Rect {
    use crate::remote::{Phase, Tone};
    let screen = frame.area();
    let width = 72
        .min(screen.width.saturating_sub(2))
        .max(20)
        .min(screen.width);
    let inner_w = (width as usize).saturating_sub(2);
    let max_h = screen.height.saturating_sub(2).max(3);
    let mut lines = vec![
        Line::from(Span::styled(
            m.toggle_line(),
            Style::default().fg(theme::TEXT_PRIMARY),
        )),
        Line::from(Span::styled(
            "─".repeat(inner_w),
            Style::default().fg(theme::BORDER_STRONG),
        )),
    ];
    let footer = m.footer();
    let (notice, notice_style) = match (&m.phase, &m.error, &m.notice) {
        (Phase::Sending, _, _) => (
            " Sending...".to_string(),
            Style::default().fg(theme::TEXT_DIM),
        ),
        (Phase::Restarting(on), _, _) => (
            format!(
                " Daemon restarting ({})...",
                if *on { "enabling" } else { "disabling" }
            ),
            Style::default().fg(theme::AMBER_SOFT),
        ),
        (_, Some(e), _) => (format!(" ⚠ {e}"), Style::default().fg(theme::RED)),
        (_, None, Some(n)) => (format!(" {n}"), Style::default().fg(theme::TEXT_DIM)),
        _ => (String::new(), Style::default()),
    };
    // A wrapped notice or footer takes rows away from the QR.
    let extra = word_rows(&notice, inner_w) + word_rows(&footer, inner_w) - 2;
    for (tone, text) in m.body(
        inner_w.saturating_sub(1),
        (max_h as usize).saturating_sub(extra),
    ) {
        let style = match tone {
            Tone::Normal => Style::default().fg(theme::TEXT_BODY),
            Tone::Dim => Style::default().fg(theme::TEXT_DIM),
            Tone::Warn => Style::default().fg(theme::AMBER_SOFT),
            Tone::Qr => Style::default().fg(theme::TEXT_PRIMARY),
        };
        if text.contains("://") {
            // Cut links by hand: word wrapping would take more rows than the QR budget expects.
            let chars: Vec<char> = text.chars().collect();
            for part in chars.chunks(inner_w.saturating_sub(1).max(1)) {
                let part: String = part.iter().collect();
                lines.push(Line::from(Span::styled(format!(" {part}"), style)));
            }
        } else {
            // Without trailing spaces: the wrapping turns a row of only spaces, like the QR margin,
            // into two.
            let row = format!(" {text}");
            lines.push(Line::from(Span::styled(row.trim_end().to_string(), style)));
        }
    }
    lines.push(Line::from(""));
    lines.push(Line::from(Span::styled(notice, notice_style)));
    lines.push(Line::from(Span::styled(
        footer,
        Style::default().fg(theme::TEXT_DIM),
    )));
    let rows: usize = lines
        .iter()
        .map(|l| word_rows(&l.to_string(), inner_w))
        .sum();
    let height = (rows as u16)
        .saturating_add(2)
        .min(max_h)
        .min(screen.height);
    let area = Rect {
        x: screen.x + screen.width.saturating_sub(width) / 2,
        y: screen.y + screen.height.saturating_sub(height) / 2,
        width,
        height,
    };
    frame.render_widget(Clear, area);
    frame.render_widget(
        Paragraph::new(lines).wrap(Wrap { trim: false }).block(
            Block::default()
                .title(" Remote access ")
                .borders(Borders::ALL)
                .border_style(Style::default().fg(theme::ACCENT))
                .style(Style::default().bg(theme::BG_POPUP).fg(theme::TEXT_BODY)),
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
            " {} → {} ({}) ",
            if m.daemon {
                "New chat with handoff"
            } else {
                "Handoff"
            },
            m.target.label(),
            crate::handoff::subscription_subtitle(m.target)
        ))
        .borders(Borders::ALL)
        .border_style(Style::default().fg(theme::ACCENT))
        .style(Style::default().bg(theme::BG_POPUP).fg(theme::TEXT_BODY));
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
    if m.list_open {
        draw_handoff_model_list(frame, m, chunks[0]);
    } else {
        frame.render_widget(Paragraph::new(lines), chunks[0]);
    }

    frame.render_widget(
        Paragraph::new(Span::styled(
            if m.daemon {
                "The agent writes the note"
            } else {
                "Next request (empty: continue the unfinished task)"
            },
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
    let mut model_row = vec![
        Span::styled("Model: ", Style::default().fg(theme::TEXT_DIM)),
        Span::styled(
            format!("{} ▾", m.model_label),
            Style::default()
                .fg(theme::ACCENT)
                .add_modifier(Modifier::BOLD),
        ),
    ];
    if m.models_loading {
        model_row.push(Span::styled(
            "  Loading models…",
            Style::default().fg(theme::TEXT_DIM),
        ));
    } else if let Some(ref err) = m.models_error {
        model_row.push(Span::styled(
            format!("  Models error: {err} (using default)"),
            Style::default().fg(theme::RED),
        ));
    }
    frame.render_widget(Paragraph::new(Line::from(model_row)), chunks[3]);
    let hint = if m.list_open {
        "Type to filter · ↑/↓ select · Enter choose · Esc/Tab close list"
    } else {
        "Enter send · Tab model · Shift/Alt+Enter newline · PgUp/PgDn scroll · Esc back"
    };
    frame.render_widget(
        Paragraph::new(Span::styled(hint, Style::default().fg(theme::TEXT_DIM))),
        chunks[4],
    );
    area
}

/// Inline model list of the handoff modal: filter line + scrolling rows.
fn draw_handoff_model_list(frame: &mut Frame, m: &crate::handoff::HandoffModal, area: Rect) {
    let rows = m.model_rows();
    let mut lines = vec![Line::from(vec![
        Span::styled("Filter: ", Style::default().fg(theme::TEXT_DIM)),
        Span::styled(
            format!("{}▏", m.filter),
            Style::default().fg(theme::TEXT_PRIMARY),
        ),
    ])];
    if m.models_loading {
        lines.push(Line::from(Span::styled(
            "Loading models…",
            Style::default().fg(theme::TEXT_DIM),
        )));
    }
    // The default entry (empty value) takes a second line for its description.
    let extra = usize::from(rows.first().is_some_and(|(v, _)| v.is_empty()));
    let visible = (area.height as usize)
        .saturating_sub(lines.len() + extra)
        .max(1);
    let sel = m.selected.min(rows.len().saturating_sub(1));
    let start = sel.saturating_sub(visible - 1);
    for (i, (value, label)) in rows.iter().enumerate().skip(start).take(visible) {
        let style = if i == sel {
            Style::default()
                .fg(theme::TEXT_PRIMARY)
                .bg(theme::ACCENT_SOFT)
        } else {
            Style::default().fg(theme::TEXT_MUTED)
        };
        lines.push(Line::from(Span::styled(format!(" {label}"), style)));
        if value.is_empty() {
            let desc = default_model_description(m.default_model.as_ref());
            lines.push(Line::from(Span::styled(
                format!("   {desc}"),
                Style::default().fg(theme::TEXT_DIM),
            )));
        }
    }
    frame.render_widget(Paragraph::new(lines), area);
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
        .style(Style::default().bg(theme::BG_POPUP).fg(theme::TEXT_BODY));
    let inner = block.inner(area);
    frame.render_widget(block, area);
    frame.render_widget(Paragraph::new(lines), inner);
    area
}

fn draw_side_discard_modal(frame: &mut Frame, m: &crate::side_agent::SideDiscardConfirm) -> Rect {
    let screen = frame.area();
    let width = 60
        .min(screen.width.saturating_sub(2))
        .max(24)
        .min(screen.width);
    let inner_w = width.saturating_sub(4) as usize;
    let word = if m.files_changed == 1 {
        "file"
    } else {
        "files"
    };
    let branch = m.branch.as_deref().unwrap_or("worktree");
    let lines = vec![
        Line::from(Span::styled(
            cut_end(
                &format!("Branch: {branch} ({} {word} changed)", m.files_changed),
                inner_w,
            ),
            Style::default().fg(theme::TEXT_BODY),
        )),
        Line::from(Span::styled(
            "This removes the side agent's worktree and uncommitted changes.",
            Style::default().fg(theme::TEXT_MUTED),
        )),
        Line::from(Span::styled(
            "y/Enter Discard · n/Esc Keep",
            Style::default().fg(theme::TEXT_DIM),
        )),
    ];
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
        .title(" Discard side agent worktree? ")
        .borders(Borders::ALL)
        .border_style(Style::default().fg(theme::RED))
        .style(Style::default().bg(theme::BG_POPUP).fg(theme::TEXT_BODY));
    let inner = block.inner(area);
    frame.render_widget(block, area);
    frame.render_widget(Paragraph::new(lines).wrap(Wrap { trim: false }), inner);
    area
}

fn draw_side_diff_modal(frame: &mut Frame, m: &mut crate::side_agent::SideDiffModal) -> Rect {
    let screen = frame.area();
    let width = screen
        .width
        .saturating_sub(6)
        .clamp(32, 110)
        .min(screen.width);
    let height = screen
        .height
        .saturating_sub(4)
        .clamp(8, 40)
        .min(screen.height);
    let area = Rect {
        x: screen.x + screen.width.saturating_sub(width) / 2,
        y: screen.y + screen.height.saturating_sub(height) / 2,
        width,
        height,
    };
    let inner_w = width.saturating_sub(2).max(1) as usize;
    let title = match m.branch.as_deref() {
        Some(b) => format!(" Parallel agent diff · {b} (Esc / q close) "),
        None => " Parallel agent diff (Esc / q close) ".to_string(),
    };
    let lines: Vec<Line<'static>> = if let Some(ref err) = m.error {
        wrap_line(err, inner_w)
            .into_iter()
            .map(|r| Line::from(Span::styled(r, Style::default().fg(theme::RED))))
            .collect()
    } else if let Some(ref diff) = m.diff {
        if diff.trim().is_empty() {
            vec![Line::from(Span::styled(
                "No diff output.",
                Style::default().fg(theme::TEXT_DIM),
            ))]
        } else {
            diff.lines()
                .flat_map(|l| {
                    let color = if l.starts_with("+++") || l.starts_with("---") {
                        theme::TEXT_PRIMARY
                    } else if l.starts_with('+') {
                        theme::EMERALD_SOFT
                    } else if l.starts_with('-') {
                        theme::RED
                    } else if l.starts_with("@@") {
                        theme::AGY
                    } else {
                        theme::TEXT_BODY
                    };
                    wrap_line(l, inner_w)
                        .into_iter()
                        .map(move |r| Line::from(Span::styled(r, Style::default().fg(color))))
                })
                .collect()
        }
    } else {
        vec![Line::from(Span::styled(
            "Loading diff…",
            Style::default().fg(theme::TEXT_DIM),
        ))]
    };
    let max_scroll = lines
        .len()
        .saturating_sub(height.saturating_sub(2) as usize)
        .min(usize::from(u16::MAX));
    m.scroll = m.scroll.min(max_scroll);
    let scroll = m.scroll as u16;
    frame.render_widget(Clear, area);
    let block = Block::default()
        .title(cut_end(&title, width.saturating_sub(2) as usize))
        .borders(Borders::ALL)
        .border_style(Style::default().fg(theme::BORDER_STRONG))
        .style(Style::default().bg(theme::BG_POPUP).fg(theme::TEXT_BODY));
    let p = Paragraph::new(lines).scroll((scroll, 0)).block(block);
    frame.render_widget(p, area);
    area
}

fn draw_system_modal(frame: &mut Frame, app: &mut App) -> Rect {
    let area = centered_rect(65, 65, frame.area());
    frame.render_widget(Clear, area);

    let block = Block::default()
        .title(" System & Energy Monitor (r Refresh · Esc Close) ")
        .borders(Borders::ALL)
        .border_style(Style::default().fg(theme::ACCENT))
        .style(Style::default().bg(theme::BG_POPUP).fg(theme::TEXT_PRIMARY));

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

    let paragraph = Paragraph::new(lines).wrap(Wrap { trim: false });
    let inner = block.inner(area);
    let max = paragraph
        .line_count(inner.width)
        .saturating_sub(inner.height as usize);
    app.modal_scroll = app.modal_scroll.min(max);
    frame.render_widget(block, area);
    frame.render_widget(paragraph.scroll((app.modal_scroll as u16, 0)), inner);
    area
}

fn draw_help_modal(frame: &mut Frame, vim: bool, scroll: &mut usize) -> Rect {
    let area = centered_rect(68, 84, frame.area());
    frame.render_widget(Clear, area);

    let heading = |title: &'static str| {
        Line::from(Span::styled(
            title,
            Style::default()
                .fg(theme::ACCENT)
                .add_modifier(Modifier::BOLD),
        ))
    };
    let mut lines = vec![
        heading(" Chat"),
        Line::from("   Alt+j/k · Alt+Up/Down   Scroll chat down / up"),
        Line::from("   PgDn / PgUp             Full page down / up (also with Alt, or Alt+f)"),
        Line::from("   Alt+d / Alt+u           Half page down / up (Alt+d dismisses handoff)"),
        Line::from("   Alt+gg / Alt+Home       Jump to top (Alt+g then g also works)"),
        Line::from("   Alt+G / Alt+End         Jump to bottom"),
        Line::from(
            "   Alt+] / Alt+[ · Alt+v   Select tool or thinking block · expand / collapse it",
        ),
        Line::from(""),
        heading(" Composer"),
        Line::from("   Typing                  Always goes to the composer"),
        Line::from("   Esc                     Close popup/menu, else clear the selection"),
    ];
    if vim {
        lines.extend([
            Line::from("   Esc (in INSERT)         Vim NORMAL mode (after closing any popup)"),
            Line::from("   Esc (in NORMAL)         Cancel a pending d/y/g, selection or item"),
            Line::from("   i / a / I / A / o / O   Back to INSERT mode (or click the prompt)"),
            Line::from("   h/j/k/l/w/b/e/0/$       Move cursor in NORMAL mode"),
            Line::from("   x / dd / D / C          Delete char / line / delete or change to end"),
        ]);
    }
    lines.extend([
        Line::from("   Ctrl+a                  Select all"),
        Line::from("   Ctrl+z / Ctrl+y         Undo / redo (also Ctrl+Shift+z)"),
        Line::from("   Ctrl+Home / Ctrl+End    Start / end of the text"),
        Line::from("   Ctrl+w / Ctrl+u         Delete word / clear to start "),
        Line::from("   Ctrl+v / Ctrl+x         Paste image from clipboard / remove last image"),
        Line::from("   Enter                   Send (queue while the agent is running)"),
        Line::from("   Ctrl+Enter / Alt+Shift+S Send now in a parallel agent (does not interrupt)"),
        Line::from("   Alt+Shift+I / /stop-send Stop & send (interrupts the running turn)"),
        Line::from("   Shift/Alt+Enter, Ctrl+j Insert newline"),
        Line::from("   Up / Down               Move lines · ↑/↓ history at top/bottom"),
        Line::from("   /queue  /side  /resume  Manage queue / parallel agents / continue"),
        Line::from(""),
        heading(" Commands & Mouse"),
        Line::from(
            "   /                       Commands: /model /sub /handoff /copy /chats /new /new-in /system /help /cancel /quit",
        ),
        Line::from(
            "                           Agent commands (/compact, /plan...) are sent to the agent",
        ),
        Line::from("   Up/Down · Tab · Enter   Autocomplete: move / complete / run (Esc closes)"),
        Line::from("   Alt+b / Alt+/ / Alt+e   Switch chat (type to search)"),
        Line::from("   Alt+n / Alt+N           New chat / in folder"),
        Line::from("   Alt+m  Model · Alt+c  Chrome · Alt+t  Expand/collapse all"),
        Line::from("   Alt+i                   Cycle reasoning effort (Auto, then model levels)"),
        Line::from("   Alt+y / Alt+Y           Copy last reply / last code block to clipboard"),
        Line::from(
            "   Alt+p / Alt+a           Activity panel (↑/↓ move · Enter/Space details · Esc close)",
        ),
        Line::from("   Alt+Q  Reopen question · Alt+1..9  Quick replies"),
        Line::from("   Alt+P  Reopen permission request · Alt+w  Stop browser control"),
        Line::from("   Alt+s  System/Energy · Alt+r  Refresh · Alt+?  Help"),
        Line::from("   Alt+x  Cancel turn · Ctrl+C  Cancel turn or quit"),
        Line::from("   Drag                    Select text in chat or composer and copy it"),
        Line::from("   Ctrl+Click              Open link"),
        Line::from("   Click / Scroll          Place cursor, scroll under the pointer, close modals"),
        Line::from("   Alt+M                   Toggle mouse capture (off: terminal selection)"),
    ]);

    let max = lines
        .len()
        .saturating_sub(area.height.saturating_sub(2) as usize);
    *scroll = (*scroll).min(max);
    let p = Paragraph::new(lines).scroll((*scroll as u16, 0)).block(
        Block::default()
            .title(" lazytillr Keybindings (Esc / q to close) ")
            .borders(Borders::ALL)
            .border_style(Style::default().fg(theme::ACCENT))
            .style(Style::default().bg(theme::BG_POPUP).fg(theme::TEXT_BODY)),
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
    fn remote_modal_always_shows_the_error_and_the_keys() {
        let token = "a".repeat(64);
        let mut m = crate::remote::RemoteModal::new((vec![], 0));
        m.status = Some(
            serde_json::from_value(json!({
                "supported": true, "service": "active", "enabled": true,
                "tailscaleIp": "100.120.184.62", "host": "100.120.184.62", "port": 17891,
                "pairingUri": format!("tillr://100.120.184.62:17891?token={token}"),
                "apkUrl": format!("http://100.120.184.62:17891/api/apk?ticket={token}"),
                "apkAvailable": true, "localOnly": false, "address": null
            }))
            .unwrap(),
        );
        let error = "Invalid remote address: use https://host[:port] or a private or Tailscale \
                     IP address (no http:// URL, port, path or public address).";
        // Real QR codes have a blank margin.
        let blank = " ".repeat(45);
        let mut qr = vec![blank.clone(), blank.clone()];
        qr.extend(vec!["█".repeat(45); 25]);
        qr.extend([blank.clone(), blank]);
        m.status.as_mut().unwrap().qr_text = Some(qr.join("\n"));
        let mut qr_shown = false;
        for error in [None, Some(error.to_string())] {
            m.error = error;
            for (width, height) in [(80, 24), (80, 40), (80, 45), (80, 50), (80, 60), (50, 30)] {
                let mut term = Terminal::new(TestBackend::new(width, height)).unwrap();
                term.draw(|f| {
                    draw_remote_modal(f, &m);
                })
                .unwrap();
                let text = term.backend().to_string();
                assert!(text.contains("Esc back"), "{width}x{height}\n{text}");
                if m.error.is_some() {
                    assert!(
                        text.contains("public address)."),
                        "{width}x{height}\n{text}"
                    );
                }
                qr_shown |= text.contains("███");
            }
        }
        assert!(qr_shown);
    }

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
        let m = "[Attached image: /home/user/.cache/tillr/uploads/123-clipboard-1.png — inspect this image file with read_file]";
        assert_eq!(
            parse_attached_image_marker(m).as_deref(),
            Some("123-clipboard-1.png")
        );
        assert_eq!(parse_attached_image_marker("normal text"), None);
    }

    use crate::protocol::MessagePart;
    use ratatui::Terminal;
    use ratatui::backend::TestBackend;
    use ratatui::buffer::Buffer;
    use serde_json::json;

    fn row(buf: &Buffer, y: u16) -> String {
        (0..buf.area.width)
            .map(|x| buf[(x, y)].symbol().to_string())
            .collect()
    }

    fn render_popup(popup: &crate::popup::Popup) -> (Rect, Buffer) {
        let mut term = Terminal::new(TestBackend::new(100, 40)).unwrap();
        let mut area = Rect::default();
        term.draw(|f| area = draw_popup_modal(f, popup)).unwrap();
        (area, term.backend().buffer().clone())
    }

    #[test]
    fn chats_popup_height_is_capped_and_shows_filter_and_empty_state() {
        use crate::popup::{Popup, PopupItem};
        let items: Vec<PopupItem> = (0..40)
            .map(|i| {
                PopupItem::action(format!("Chat {i}"), format!("c{i}")).with_value("claude · x")
            })
            .collect();
        let popup = Popup::new("Chats", items).with_filter();
        let (area, buf) = render_popup(&popup);
        // 12 rows + filter + blank + hint + 2 borders
        assert_eq!(area.height, 12 + 1 + 4);
        assert_eq!(area.width, 64);
        assert!(row(&buf, area.y + 1).contains("/ "));

        let mut popup = popup;
        for c in "zzz".chars() {
            popup.handle_key(crossterm::event::KeyEvent::new(
                crossterm::event::KeyCode::Char(c),
                crossterm::event::KeyModifiers::NONE,
            ));
        }
        let (area, buf) = render_popup(&popup);
        let text: String = (area.y..area.y + area.height)
            .map(|y| row(&buf, y))
            .collect();
        assert!(text.contains("No matches"));
    }

    #[test]
    fn extensions_list_shows_header_availability_and_hint() {
        use crate::popup::{ItemKind, Popup, PopupItem};
        let item = PopupItem::new(
            "context7",
            ItemKind::Toggle {
                id: "extshared:mcp:context7".into(),
                on: true,
            },
        )
        .with_desc("MCP")
        .with_value("all engines");
        let tabs = crate::extensions::view_tabs(
            crate::extensions::ExtView::All,
            crate::protocol::AgentType::Claude,
        );
        let popup = Popup::new("Settings", vec![item])
            .with_level_header(
                Vec::new(),
                crate::extensions::TITLE,
                crate::extensions::LIST_HINT,
            )
            .with_tabs(tabs)
            .with_slash_search();
        let mut term = Terminal::new(TestBackend::new(80, 24)).unwrap();
        let mut area = Rect::default();
        term.draw(|f| area = crate::panel::draw_popup(f, &popup))
            .unwrap();
        let buf = term.backend().buffer();
        let text: String = (area.y..area.y + area.height)
            .map(|y| row(buf, y))
            .collect();
        for expected in [
            crate::extensions::TITLE,
            "[All]",
            "context7  MCP",
            "all engines [x]",
            crate::extensions::LIST_HINT,
        ] {
            assert!(text.contains(expected), "{expected}: {text}");
        }
        assert!(!text.contains("[on]"));
    }

    fn sub(name: &str, status: SubagentStatus, start: &str) -> SubagentInfo {
        SubagentInfo {
            id: name.into(),
            name: name.into(),
            status,
            kind: None,
            engine: None,
            tool_use_id: None,
            activity: None,
            tool_count: None,
            recent_tools: None,
            branch: None,
            changed_files: None,
            summary: None,
            error: None,
            started_at: start.into(),
            ended_at: None,
        }
    }

    fn sub_now() -> chrono::DateTime<chrono::Utc> {
        chrono::DateTime::parse_from_rfc3339("2026-01-01T00:00:12Z")
            .unwrap()
            .with_timezone(&chrono::Utc)
    }

    #[test]
    fn activity_panel_hidden_when_empty_and_summarizes_when_done() {
        let none: Vec<SubagentInfo> = vec![];
        let empty = HashSet::new();
        assert!(activity_panel_lines(&none, false, 0, &empty, sub_now(), 0, 80, 12).is_empty());

        let mut finished = sub("a", SubagentStatus::Done, "2026-01-01T00:00:00Z");
        finished.ended_at = Some("2026-01-01T00:00:09Z".into());
        let done = vec![finished];
        let lines = activity_panel_lines(&done, false, 0, &empty, sub_now(), 0, 80, 12);
        assert_eq!(lines.len(), 1);
        let text = render_line(lines[0].clone(), 80);
        assert!(text.contains("✓ Activity · 9s"), "{text:?}");
        assert!(text.contains("[Alt+p]"), "{text:?}");
        assert!(!SPINNER_FRAMES.iter().any(|f| text.contains(f)));
    }

    #[test]
    fn activity_panel_collapsed_shows_grouped_counts_and_single_spinner() {
        let mut worker = sub("fix auth", SubagentStatus::Running, "2026-01-01T00:00:08Z");
        worker.kind = Some(ActivityKind::Delegation);
        worker.engine = Some("claude".into());
        let mut bg = sub("build", SubagentStatus::Running, "2026-01-01T00:00:05Z");
        bg.kind = Some(ActivityKind::Background);
        let list = vec![
            sub("Explore", SubagentStatus::Running, "2026-01-01T00:00:00Z"),
            sub("old", SubagentStatus::Done, "2026-01-01T00:00:00Z"),
            worker,
            bg,
        ];
        let empty = HashSet::new();
        let lines = activity_panel_lines(&list, false, 0, &empty, sub_now(), 0, 80, 12);
        assert_eq!(lines.len(), 1);
        let text = render_line(lines[0].clone(), 80);
        assert!(
            text.contains("1 subagent · 1 worker (claude) · 1 bg"),
            "{text:?}"
        );
        assert!(text.contains("Explore 12s"), "{text:?}");
        assert!(text.contains("[Alt+p]"), "{text:?}");
        let spinner_count: usize = SPINNER_FRAMES.iter().map(|f| text.matches(f).count()).sum();
        assert_eq!(spinner_count, 1, "{text:?}");
    }

    #[test]
    fn activity_panel_counts_only_running_items_when_collapsed() {
        let delegation = |name: &str, engine: &str, status| {
            let mut w = sub(name, status, "2026-01-01T00:00:00Z");
            w.kind = Some(ActivityKind::Delegation);
            w.engine = Some(engine.into());
            w
        };
        let mut old_bg = sub("old build", SubagentStatus::Done, "2026-01-01T00:00:00Z");
        old_bg.kind = Some(ActivityKind::Background);
        let list = vec![
            sub("Explore", SubagentStatus::Running, "2026-01-01T00:00:00Z"),
            sub("old", SubagentStatus::Done, "2026-01-01T00:00:00Z"),
            delegation("fix auth", "claude", SubagentStatus::Running),
            delegation("old fix", "codex", SubagentStatus::Done),
            old_bg,
            sub("broken", SubagentStatus::Error, "2026-01-01T00:00:00Z"),
        ];
        let empty = HashSet::new();
        let lines = activity_panel_lines(&list, false, 0, &empty, sub_now(), 0, 80, 12);
        let text = render_line(lines[0].clone(), 80);
        assert!(
            text.contains("1 subagent · 1 worker (claude) · "),
            "{text:?}"
        );
        assert!(!text.contains("codex"), "{text:?}");
        assert!(!text.contains(" bg"), "{text:?}");

        let lines = activity_panel_lines(&list, true, 0, &empty, sub_now(), 0, 80, 20);
        let text: Vec<String> = lines.iter().map(|l| render_line(l.clone(), 80)).collect();
        let text = text.join("\n");
        assert!(
            text.contains("Activity · 2 active, 3 done, 1 failed"),
            "{text}"
        );
        for agent in &list {
            assert!(text.contains(&agent.name), "{}: {text}", agent.name);
        }
    }

    #[test]
    fn activity_panel_truncates_to_width() {
        let list = vec![
            sub(
                "Explore very long subagent name",
                SubagentStatus::Running,
                "2026-01-01T00:00:00Z",
            ),
            sub("executor", SubagentStatus::Running, "2026-01-01T00:00:08Z"),
        ];
        let empty = HashSet::new();
        for w in [20u16, 30, 40, 44] {
            let lines = activity_panel_lines(&list, false, 0, &empty, sub_now(), 0, w as usize, 12);
            let text: String = lines[0].spans.iter().map(|s| s.content.as_ref()).collect();
            assert!(text.chars().count() <= w as usize, "{w}: {text:?}");
        }
    }

    #[test]
    fn format_elapsed_values() {
        assert_eq!(format_elapsed(-5), "0s");
        assert_eq!(format_elapsed(192), "3m 12s");
        assert_eq!(format_elapsed(3720), "1h 02m");
    }

    #[test]
    fn busy_without_tool_shows_thinking() {
        let msgs: Vec<ChatMessage> = vec![];
        let toggled = HashSet::new();
        let view = ChatView {
            messages: &msgs,
            width: 78,
            show_all: false,
            toggled: &toggled,
            cursor: None,
            running: true,
            quick_replies: true,
            spinner: 2,
            checkpoints: &std::collections::HashMap::new(),
            subagents: &[],
            side_entries: &[],
            side_collapse: &Default::default(),
        };
        let rows = render_chat(&view, 78, 6);
        assert!(rows.iter().any(|r| r == " ⠹ Thinking…"), "{rows:#?}");
    }

    fn render_line(line: Line<'static>, width: u16) -> String {
        let mut term = Terminal::new(TestBackend::new(width, 1)).unwrap();
        term.draw(|f| f.render_widget(Paragraph::new(line), f.area()))
            .unwrap();
        row(term.backend().buffer(), 0)
    }

    fn status(running: bool) -> StatusInfo {
        StatusInfo {
            folder: "~/Progetti/shellgui".into(),
            title: String::new(),
            chrome: false,
            online: true,
            branch: None,
            mode_badge: None,
            agent: AgentType::Claude,
            model: "Opus 5.5".into(),
            effort: Some("high".into()),
            permission: Some("auto".into()),
            quota: Some((Some(42.0), Some(18.0))),
            running,
            queued: 0,
            unread: 0,
            extras: vec![],
            banner: String::new(),
        }
    }

    #[test]
    fn format_tokens_is_compact() {
        assert_eq!(format_tokens(850), "850");
        assert_eq!(format_tokens(1200), "1.2k");
        assert_eq!(format_tokens(45_300), "45k");
        assert_eq!(format_tokens(200_000), "200k");
        assert_eq!(format_tokens(999_600), "1M");
        assert_eq!(format_tokens(999_400), "999k");
        assert_eq!(format_tokens(1_000_000), "1M");
    }

    #[test]
    fn context_label_formats_and_colors_by_threshold() {
        assert_eq!(
            context_label(45_000, Some(200_000)),
            ("ctx 45k/200k 23%".to_string(), theme::TEXT_DIM)
        );
        assert_eq!(context_label(140_000, Some(200_000)).1, theme::AMBER);
        assert_eq!(context_label(139_000, Some(200_000)).1, theme::TEXT_DIM);
        assert_eq!(context_label(180_000, Some(200_000)).1, theme::RED);
        assert_eq!(
            context_label(45_000, None),
            ("ctx 45k".to_string(), theme::TEXT_DIM)
        );
        assert_eq!(context_label(45_000, Some(0)).0, "ctx 45k");
    }

    #[test]
    fn context_extra_uses_latest_reply_with_context() {
        let mut a = ChatMessage {
            id: "a".into(),
            role: MessageRole::Assistant,
            text: String::new(),
            images: None,
            thinking: None,
            tool_calls: None,
            parts: None,
            question_options: None,
            usage: None,
            context_tokens: Some(1000),
            context_window: Some(2000),
            created_at: String::new(),
        };
        let mut b = a.clone();
        b.id = "b".into();
        b.context_tokens = None;
        assert!(context_extra(&[], None).is_none());
        assert_eq!(
            context_extra(&[a.clone(), b.clone()], None).unwrap().0,
            "ctx 1k/2k 50%"
        );
        a.context_tokens = None;
        assert!(context_extra(&[a.clone(), b.clone()], None).is_none());
    }

    #[test]
    fn context_extra_falls_back_to_known_window() {
        let m = ChatMessage {
            id: "a".into(),
            role: MessageRole::Assistant,
            text: String::new(),
            images: None,
            thinking: None,
            tool_calls: None,
            parts: None,
            question_options: None,
            usage: None,
            context_tokens: Some(50_000),
            context_window: None,
            created_at: String::new(),
        };
        assert_eq!(
            context_extra(std::slice::from_ref(&m), None).unwrap().0,
            "ctx 50k"
        );
        assert_eq!(
            context_extra(&[m], Some(200_000)).unwrap().0,
            "ctx 50k/200k 25%"
        );
    }

    #[test]
    fn statusline_at_100_cols_shows_everything_in_order() {
        let r = render_line(build_statusline(&status(false), 100), 100);
        assert!(
            r.starts_with(" ~/Progetti/shellgui · idle · 5h 42% · wk 18%"),
            "{r:?}"
        );
        assert!(r.contains("claude · Opus 5.5 · high · auto"), "{r:?}");
        assert!(r.trim_end().ends_with("Alt+? keys"), "{r:?}");
        assert!(!r.contains("CPU") && !r.contains('€') && !r.contains('●'));
    }

    #[test]
    fn statusline_keeps_offline_marker_and_branch() {
        let mut info = status(false);
        info.online = false;
        info.branch = Some("feat/x".into());
        let r = render_line(build_statusline(&info, 120), 120);
        assert!(r.contains("● offline") && r.contains("⎇ feat/x"), "{r:?}");
        let narrow = render_line(build_statusline(&info, 50), 50);
        assert!(
            narrow.contains("● offline") && !narrow.contains("⎇"),
            "{narrow:?}"
        );
    }

    #[test]
    fn statusline_running_without_folder_has_no_leading_separator() {
        let mut info = status(true);
        info.folder = String::new();
        info.unread = 2;
        let r = render_line(build_statusline(&info, 120), 120);
        assert!(r.starts_with(" 5h 42%"), "{r:?}");
        info.quota = None;
        let r = render_line(build_statusline(&info, 120), 120);
        assert!(r.starts_with(" ✉ 2"), "{r:?}");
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
            assert!(r.contains("⏸ 3 queued"), "{r:?}");
            assert!(!r.contains("⠹"), "{r:?}");
        }
    }

    #[test]
    fn statusline_hides_mode_pills_in_normal_and_insert() {
        let cfg = crate::config::TuiConfig {
            base_url: "http://127.0.0.1:7890".into(),
            auth_token: "test".into(),
            projects_root: None,
        };
        let client = crate::DaemonClient::new(&cfg).unwrap();
        let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
        let (stx, _srx) = tokio::sync::mpsc::unbounded_channel();
        let mut app = crate::app::App::new(client, tx, stx, String::new(), None);
        for mode in [ComposerMode::Insert, ComposerMode::Normal] {
            app.composer_mode = mode;
            let mut term = Terminal::new(TestBackend::new(80, 1)).unwrap();
            term.draw(|f| {
                draw_statusline(f, &app, f.area());
            })
            .unwrap();
            let line = row(term.backend().buffer(), 0);
            for forbidden in ["INSERT", "NORMAL", "CHAT"] {
                assert!(
                    !line.contains(forbidden),
                    "unexpected mode pill {forbidden:?} in {line:?} ({mode:?})"
                );
            }
        }
    }

    #[test]
    fn empty_chat_renders_centered_tillr_wordmark_with_terracotta_crossbar() {
        let lines = empty_wordmark_lines(60, 15);
        assert!(
            lines.iter().any(|l| l
                .spans
                .iter()
                .any(|s| s.content == "██████████" && s.style.fg == Some(theme::BRAND_ACCENT))),
            "missing terracotta T crossbar"
        );
        let mut term = Terminal::new(TestBackend::new(60, 15)).unwrap();
        term.draw(|f| draw_empty_wordmark(f, f.area())).unwrap();
        let buf = term.backend().buffer();
        let top_row = row(buf, 4);
        let start_col = top_row.find("██████████").unwrap();
        assert!((15..=19).contains(&start_col), "not centered: {start_col}");
        let x_row = row(buf, 6);
        assert!(x_row.contains("    ██  ██  ██  ██  ██████"), "{x_row:?}");
    }

    #[test]
    fn empty_chat_wordmark_r_has_shoulder() {
        let text: Vec<String> = empty_wordmark_lines(26, 7)
            .iter()
            .map(|l| l.spans.iter().map(|s| s.content.as_ref()).collect())
            .collect();
        // The "r" occupies columns 20..26: full shoulder row, then a single stem.
        let r = |i: usize| text[i].chars().skip(20).take(6).collect::<String>();
        assert_eq!(r(1), "      ");
        assert_eq!(r(2), "██████");
        assert_eq!(r(3), "██    ");
        assert_eq!(r(6), "██    ");
    }

    #[test]
    fn empty_chat_wordmark_falls_back_on_small_terminal() {
        let lines = empty_wordmark_lines(16, 3);
        let mut term = Terminal::new(TestBackend::new(16, 3)).unwrap();
        term.draw(|f| f.render_widget(Paragraph::new(lines), f.area()))
            .unwrap();
        let r = row(term.backend().buffer(), 1);
        assert!(r.contains("t\u{0131}llr"), "{r:?}");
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
        assert!(!r.contains("⠹") && r.contains("✉ 3"), "{r:?}");
        assert!(r.trim_end().ends_with("auto   Alt+? keys"), "{r:?}");
    }

    #[test]
    fn statusline_drops_keys_then_folder_then_quota_then_permission_then_effort() {
        let info = status(false);
        let full = |show: StatusShow| {
            text_width(&status_left(&info, show)) + text_width(&status_right(&info, show))
        };
        let mut show = StatusShow {
            title: true,
            keys: true,
            folder: true,
            folder_cap: usize::MAX,
            quota: true,
            branch: true,
            permission: true,
            effort: true,
        };
        let at = |w: usize| render_line(build_statusline(&info, w), w as u16);
        let r = at(full(show) - 1);
        assert!(
            !r.contains("keys") && r.contains("~/Progetti") && r.contains("5h"),
            "{r:?}"
        );
        show.keys = false;
        let r = at(full(show) - 1);
        assert!(
            !r.contains("~/Progetti") && r.contains("5h") && r.contains("auto"),
            "{r:?}"
        );
        show.folder = false;
        let r = at(full(show) - 1);
        assert!(
            !r.contains("5h") && r.contains("auto") && r.contains("high"),
            "{r:?}"
        );
        show.quota = false;
        let r = at(full(show) - 1);
        assert!(!r.contains("auto") && r.contains("high"), "{r:?}");
        show.permission = false;
        let r = at(full(show) - 1);
        assert!(
            !r.contains("high") && r.contains("claude · Opus 5.5") && r.contains("idle"),
            "{r:?}"
        );
    }

    #[test]
    fn statusline_shows_chrome_only_for_claude() {
        let mut info = status(false);
        info.chrome = true;
        assert!(render_line(build_statusline(&info, 100), 100).contains("Opus 5.5 · chrome"));
        info.agent = AgentType::Agy;
        assert!(!render_line(build_statusline(&info, 100), 100).contains("chrome"));
    }

    #[test]
    fn statusline_title_is_first_dropped_and_shown_after_folder() {
        let mut info = status(false);
        info.title = "my chat".into();
        let r = render_line(build_statusline(&info, 120), 120);
        assert!(r.contains("~/Progetti/shellgui · my chat"), "{r:?}");
        let (_, (x, w)) = build_statusline_parts(&info, 120);
        let full = text_width(&status_left(
            &info,
            StatusShow {
                title: true,
                keys: true,
                folder: true,
                folder_cap: usize::MAX,
                quota: true,
                branch: true,
                permission: true,
                effort: true,
            },
        )) + w;
        let r = render_line(build_statusline(&info, full - 1), (full - 1) as u16);
        assert!(!r.contains("my chat") && r.contains("~/Progetti"), "{r:?}");
        assert!(x > 0);
    }

    #[test]
    fn statusline_shortens_folder_before_dropping_it() {
        let mut info = status(false);
        info.folder = "~/Progetti/a-very-long-project-name".into();
        let show = StatusShow {
            title: true,
            keys: false,
            folder: true,
            folder_cap: usize::MAX,
            quota: true,
            branch: true,
            permission: true,
            effort: true,
        };
        let full = text_width(&status_left(&info, show)) + text_width(&status_right(&info, show));
        let r = render_line(build_statusline(&info, full - 5), (full - 5) as u16);
        assert!(r.contains('…') && r.contains("project-name"), "{r:?}");
        assert!(r.contains("5h"), "{r:?}");
        // Far too narrow: the folder is dropped entirely.
        let r = render_line(build_statusline(&info, 50), 50);
        assert!(!r.contains("project-name"), "{r:?}");
    }

    #[test]
    fn statusline_right_block_rect_covers_model() {
        let info = status(false);
        let (line, (x, w)) = build_statusline_parts(&info, 100);
        let r = render_line(line, 100);
        let block: String = r.chars().skip(x).take(w).collect();
        assert!(block.starts_with("claude · Opus 5.5"), "{block:?}");
        assert_eq!(x + w, 100);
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
            parent_tool_use_id: None,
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
            parts: None,
            question_options: None,
            usage: Some("1.2k in · 340 out · 12s".into()),
            context_tokens: None,
            context_window: None,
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
    fn tool_preview_budget_is_capped_well_before_right_edge() {
        assert_eq!(tool_preview_budget(200, 10), TOOL_PREVIEW_MAX);
        assert_eq!(tool_preview_budget(30, 10), 16);
        assert_eq!(tool_preview_budget(10, 10), 0);
    }

    #[test]
    fn collapsed_tool_row_is_one_short_line_for_long_input() {
        let mut msg = assistant_with_tools();
        msg.thinking = None;
        let long = format!("cargo test {}", "very-long-argument ".repeat(20));
        msg.tool_calls.as_mut().unwrap()[2].input = json!({ "command": long });
        let msgs = vec![msg];
        let toggled = HashSet::new();
        let view = ChatView {
            messages: &msgs,
            width: 120,
            show_all: false,
            toggled: &toggled,
            cursor: None,
            running: false,
            quick_replies: true,
            spinner: 0,
            checkpoints: &std::collections::HashMap::new(),
            subagents: &[],
            side_entries: &[],
            side_collapse: &Default::default(),
        };
        let (lines, _) = build_chat_lines(&view);
        let row_text: Vec<String> = lines
            .iter()
            .map(|l| l.spans.iter().map(|s| s.content.as_ref()).collect())
            .collect();
        let bash = row_text
            .iter()
            .find(|t| t.contains("✗ Bash"))
            .expect("bash row");
        assert!(bash.chars().count() <= 60, "too long: {bash:?}");
        assert!(bash.trim_end().ends_with('…'), "{bash:?}");
        assert!(!bash.contains("… …"), "double ellipsis: {bash:?}");
    }

    #[test]
    fn message_with_tools_shows_agent_name_previews_and_usage() {
        let msgs = vec![assistant_with_tools()];
        let toggled = HashSet::new();
        let view = ChatView {
            messages: &msgs,
            width: 78,
            show_all: false,
            toggled: &toggled,
            cursor: None,
            running: false,
            quick_replies: true,
            spinner: 0,
            checkpoints: &std::collections::HashMap::new(),
            subagents: &[],
            side_entries: &[],
            side_collapse: &Default::default(),
        };
        let rows = render_chat(&view, 78, 12);
        // Thinking is collapsed to two dim lines with a trailing hint.
        assert!(rows[0].starts_with(" xxx") && !rows[0].ends_with('…'));
        assert!(rows[1].starts_with(" xxx") && rows[1].ends_with(" …"));
        assert_eq!(rows[2], "");
        assert_eq!(rows[3], " ✓ Read  desktop/src/ui.rs");
        assert_eq!(rows[4], " ✓ Edit  desktop/src/ui.rs …");
        assert_eq!(rows[5], " ✗ Bash  cargo test …");
        assert!(!rows.iter().any(|r| r.contains('◆') || r.contains('▸')));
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
            width: 78,
            show_all: false,
            toggled: &toggled,
            cursor: Some(&key),
            running: false,
            quick_replies: true,
            spinner: 0,
            checkpoints: &std::collections::HashMap::new(),
            subagents: &[],
            side_entries: &[],
            side_collapse: &Default::default(),
        };
        let (lines, selected) = build_chat_lines(&view);
        assert_eq!(selected, Some(4));
        let rows = render_chat(&view, 78, 12);
        assert_eq!(rows[4], " ✓ Edit  desktop/src/ui.rs");
        assert_eq!(rows[5], "   - draw_header(ui);");
        assert_eq!(rows[6], "   + // once");
        assert_eq!(rows[7], " ✗ Bash  cargo test …");
        assert!(!rows.iter().any(|r| r.contains('│')));
        assert_eq!(
            lines[4].spans.last().unwrap().style.bg,
            Some(theme::BG_ELEVATED)
        );
    }

    fn rows_of(m: ChatMessage) -> Vec<String> {
        let msgs = vec![m];
        let toggled = HashSet::new();
        let view = ChatView {
            messages: &msgs,
            width: 78,
            show_all: false,
            toggled: &toggled,
            cursor: None,
            running: false,
            quick_replies: true,
            spinner: 0,
            checkpoints: &std::collections::HashMap::new(),
            subagents: &[],
            side_entries: &[],
            side_collapse: &Default::default(),
        };
        render_chat(&view, 78, 20)
    }

    fn pos(rows: &[String], needle: &str) -> usize {
        rows.iter()
            .position(|r| r.contains(needle))
            .unwrap_or_else(|| panic!("{needle} missing in {rows:#?}"))
    }

    #[test]
    fn parts_render_text_before_tool_chronologically() {
        let mut m = assistant_with_tools();
        m.thinking = None;
        m.usage = None;
        m.text = "Before tools. After tools.".into();
        m.parts = Some(vec![
            MessagePart::Text {
                text: "Before tools.".into(),
            },
            MessagePart::Tool {
                tool_id: "a".into(),
            },
            MessagePart::Text {
                text: "Middle text.".into(),
            },
            MessagePart::Tool {
                tool_id: "b".into(),
            },
        ]);
        let rows = rows_of(m);
        let (before, read, middle, edit, bash) = (
            pos(&rows, "Before tools."),
            pos(&rows, "Read"),
            pos(&rows, "Middle text."),
            pos(&rows, "Edit"),
            pos(&rows, "Bash"),
        );
        assert!(before < read && read < middle && middle < edit && edit < bash);
    }

    #[test]
    fn without_parts_tools_render_before_text() {
        let mut m = assistant_with_tools();
        m.thinking = None;
        m.usage = None;
        assert!(m.parts.is_none());
        let rows = rows_of(m);
        assert!(pos(&rows, "Bash") < pos(&rows, "I fixed"));
    }

    #[test]
    fn parts_order_drives_cursor_navigation_and_error_stays_last() {
        let mut m = assistant_with_tools();
        m.text = "hi\n[Error: boom]".into();
        m.parts = Some(vec![
            MessagePart::Tool {
                tool_id: "c".into(),
            },
            MessagePart::Text { text: "hi".into() },
            MessagePart::Tool {
                tool_id: "a".into(),
            },
        ]);
        let items = crate::items::collapsible_items(std::slice::from_ref(&m));
        // thinking, tool c (2), then unreferenced b (1) appended last; `a` has no body.
        assert_eq!(items.len(), 3);
        assert_eq!(items[1], ItemKey::tool("m1", 2));
        assert_eq!(items[2], ItemKey::tool("m1", 1));
        let rows = rows_of(m);
        assert!(pos(&rows, "Edit") < pos(&rows, "Error: boom"));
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
            width: 78,
            show_all: false,
            toggled: &toggled,
            cursor: None,
            running: true,
            quick_replies: true,
            spinner: 2,
            checkpoints: &std::collections::HashMap::new(),
            subagents: &[],
            side_entries: &[],
            side_collapse: &Default::default(),
        };
        let rows = render_chat(&view, 78, 12);
        assert!(
            rows.iter().any(|r| r == " ⠹ Bash  cargo test …"),
            "{rows:#?}"
        );
        assert!(!rows.iter().any(|r| r.contains("running ·")));
        assert!(!rows.iter().any(|r| r.contains("Thinking")));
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
            width: 78,
            show_all: false,
            toggled: &toggled,
            cursor: None,
            running: false,
            quick_replies: true,
            spinner: 0,
            checkpoints: &std::collections::HashMap::new(),
            subagents: &[],
            side_entries: &[],
            side_collapse: &Default::default(),
        };
        let rows = render_chat(&view, 78, 6);
        assert_eq!(rows[0], " Error: rate limited");
        assert!(!rows.iter().any(|r| r.contains('│') || r.contains('✗')));
        assert!(!rows.iter().any(|r| r.contains("[Error")));
    }

    #[test]
    fn no_separator_between_messages() {
        let mut msgs = vec![assistant_with_tools(), assistant_with_tools()];
        msgs[1].id = "m2".into();
        let toggled = HashSet::new();
        let view = ChatView {
            messages: &msgs,
            width: 40,
            show_all: false,
            toggled: &toggled,
            cursor: None,
            running: false,
            quick_replies: true,
            spinner: 0,
            checkpoints: &std::collections::HashMap::new(),
            subagents: &[],
            side_entries: &[],
            side_collapse: &Default::default(),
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
            parts: None,
            question_options: None,
            usage: None,
            context_tokens: None,
            context_window: None,
            created_at: String::new(),
        };
        let msgs = vec![user("u1"), user("u2")];
        let toggled = HashSet::new();
        let cps = std::collections::HashMap::from([("u1".to_string(), 4u64)]);
        let view = ChatView {
            messages: &msgs,
            width: 78,
            show_all: false,
            toggled: &toggled,
            cursor: None,
            running: false,
            quick_replies: true,
            spinner: 0,
            checkpoints: &cps,
            subagents: &[],
            side_entries: &[],
            side_collapse: &Default::default(),
        };
        let (lines, _) = build_chat_lines(&view);
        let text: Vec<String> = lines
            .iter()
            .map(|l| l.spans.iter().map(|s| s.content.as_ref()).collect())
            .collect();
        assert_eq!(text.iter().filter(|l| l.ends_with(" ↺")).count(), 1);
        assert_eq!(text.iter().filter(|l| l.starts_with(" › ")).count(), 2);

        let mut info = status(false);
        info.branch = Some("helm/ab12cd".into());
        let line = render_line(build_statusline(&info, 120), 120);
        assert!(line.contains("⎇ helm/ab12cd"));
    }

    fn test_app() -> crate::app::App {
        let cfg = crate::config::TuiConfig {
            base_url: "http://127.0.0.1:7890".into(),
            auth_token: "test".into(),
            projects_root: None,
        };
        let client = crate::DaemonClient::new(&cfg).unwrap();
        let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
        let (stx, _srx) = tokio::sync::mpsc::unbounded_channel();
        crate::app::App::new(client, tx, stx, String::new(), None)
    }

    #[test]
    fn question_overlay_renders_options_and_free_row_above_composer() {
        let mut app = test_app();
        app.layout.composer = Rect::new(0, 30, 80, 6);
        app.pending_questions
            .push_back(crate::app::PendingQuestion {
                session_id: "s".into(),
                request_id: "r".into(),
                question: "Which branch?".into(),
                options: vec!["feat/a".into(), "main".into()],
                multi_select: false,
                question_index: None,
                question_total: None,
                draft: None,
            });
        let m = crate::app::QuestionModal::default();
        let mut term = Terminal::new(TestBackend::new(80, 40)).unwrap();
        let mut area = Rect::default();
        term.draw(|f| area = draw_question_overlay(f, &app, &m))
            .unwrap();
        assert_eq!(area.y + area.height, 30);
        let buf = term.backend().buffer().clone();
        let text: String = (area.y..area.y + area.height)
            .map(|y| row(&buf, y))
            .collect();
        assert!(text.contains("? Which branch?"));
        assert!(text.contains("▶ 1. feat/a"));
        assert!(text.contains("2. main"));
        assert!(text.contains("free answer"));
        assert!(text.contains("Esc later"));
    }

    #[test]
    fn question_overlay_renders_multi_select_and_counter() {
        let mut app = test_app();
        app.layout.composer = Rect::new(0, 30, 80, 6);
        app.pending_questions
            .push_back(crate::app::PendingQuestion {
                session_id: "s".into(),
                request_id: "r".into(),
                question: "Pick many".into(),
                options: vec!["Alpha".into(), "Beta".into()],
                multi_select: true,
                question_index: Some(2),
                question_total: Some(3),
                draft: None,
            });
        let mut m = crate::app::QuestionModal::default();
        m.checked.insert(1);
        let mut term = Terminal::new(TestBackend::new(80, 40)).unwrap();
        let mut area = Rect::default();
        term.draw(|f| area = draw_question_overlay(f, &app, &m))
            .unwrap();
        let buf = term.backend().buffer().clone();
        let text: String = (area.y..area.y + area.height)
            .map(|y| row(&buf, y))
            .collect();
        assert!(text.contains("? (2/3) Pick many"));
        assert!(text.contains("[ ] 1. Alpha"));
        assert!(text.contains("[x] 2. Beta"));
        assert!(text.contains("Space/1-9 toggle"));
    }

    #[test]
    fn question_overlay_wraps_long_question_without_truncating() {
        let mut app = test_app();
        app.layout.composer = Rect::new(0, 30, 40, 6);
        app.pending_questions
            .push_back(crate::app::PendingQuestion {
                session_id: "s".into(),
                request_id: "r".into(),
                question: "May I edit the alacritty config outside the repo to add the Shift+Enter binding END".into(),
                options: vec!["Yes".into(), "No".into()],
                multi_select: false,
                question_index: None,
                question_total: None,
                draft: None,
            });
        let m = crate::app::QuestionModal::default();
        let mut term = Terminal::new(TestBackend::new(40, 40)).unwrap();
        let mut area = Rect::default();
        term.draw(|f| area = draw_question_overlay(f, &app, &m))
            .unwrap();
        let buf = term.backend().buffer().clone();
        let text: String = (area.y..area.y + area.height)
            .map(|y| row(&buf, y))
            .collect();
        assert!(text.contains("END"));
        assert!(!text.contains('…'));
        assert!(text.contains("▶ 1. Yes"));
        assert!(text.contains("free answer"));
    }

    #[test]
    fn question_overlay_scrolls_to_selected_row() {
        let mut app = test_app();
        app.layout.composer = Rect::new(0, 6, 80, 6);
        app.pending_questions
            .push_back(crate::app::PendingQuestion {
                session_id: "s".into(),
                request_id: "r".into(),
                question: "Q".into(),
                options: (1..=9).map(|i| format!("opt{i}")).collect(),
                multi_select: false,
                question_index: None,
                question_total: None,
                draft: None,
            });
        let m = crate::app::QuestionModal {
            selected: 8,
            checked: Default::default(),
            typing: None,
        };
        let mut term = Terminal::new(TestBackend::new(80, 20)).unwrap();
        let mut area = Rect::default();
        term.draw(|f| area = draw_question_overlay(f, &app, &m))
            .unwrap();
        let buf = term.backend().buffer().clone();
        let text: String = (area.y..area.y + area.height)
            .map(|y| row(&buf, y))
            .collect();
        assert!(text.contains("▶ 9. opt9"));
        assert!(!text.contains("1. opt1"));
    }

    #[test]
    fn user_message_uses_dim_chevron_marker_without_label() {
        let msgs = vec![ChatMessage {
            id: "u1".into(),
            role: MessageRole::User,
            text: "hello there".into(),
            thinking: None,
            images: None,
            tool_calls: None,
            parts: None,
            question_options: None,
            usage: None,
            context_tokens: None,
            context_window: None,
            created_at: String::new(),
        }];
        let toggled = HashSet::new();
        let view = ChatView {
            messages: &msgs,
            width: 78,
            show_all: false,
            toggled: &toggled,
            cursor: None,
            running: false,
            quick_replies: true,
            spinner: 0,
            checkpoints: &std::collections::HashMap::new(),
            subagents: &[],
            side_entries: &[],
            side_collapse: &Default::default(),
        };
        let rows = render_chat(&view, 78, 3);
        assert_eq!(rows[0], " › hello there");
        let (lines, _) = build_chat_lines(&view);
        assert_eq!(lines[0].spans[0].content, " › ");
        assert_eq!(lines[0].spans[0].style.fg, Some(theme::TEXT_DIM));
        assert!(!rows.iter().any(|r| r.contains("You") || r.contains('▌')));
        let (lines, _) = build_chat_lines(&view);
        assert!(lines[0].spans.iter().all(|s| s.style.bg.is_none()));
    }

    #[test]
    fn full_screen_has_no_top_bar_and_one_row_statusline() {
        let mut app = test_app();
        let mut term = Terminal::new(TestBackend::new(100, 20)).unwrap();
        term.draw(|f| draw(f, &mut app)).unwrap();
        let buf = term.backend().buffer().clone();
        assert!(!row(&buf, 0).contains("tillr  "), "{:?}", row(&buf, 0));
        let last = row(&buf, 19);
        assert!(
            last.contains("idle") && last.contains("Alt+? keys"),
            "{last:?}"
        );
        // Composer: rule above and below, no prompt glyph.
        assert_eq!(app.layout.composer.height, 3);
        assert_eq!(app.layout.composer.y + 3, 19);
        let top = row(&buf, app.layout.composer.y);
        let bottom = row(&buf, app.layout.composer.y + 2);
        assert!(top.chars().all(|c| c == '─'), "{top:?}");
        assert!(bottom.chars().all(|c| c == '─'), "{bottom:?}");
        assert!(!(0..20).any(|y| row(&buf, y).contains('❯')));
    }

    #[test]
    fn composer_cursor_sits_between_the_rules() {
        let mut app = test_app();
        app.composer = "ab\ncd".into();
        app.composer_cursor = 4; // after "c"
        let area = Rect::new(0, 10, 40, 4);
        let (x, y) = compute_composer_cursor_pos(&app, area, 0);
        assert_eq!((x, y), (2, 12));
        // Never lands on the bottom rule.
        app.composer_cursor = 5;
        let (_, y) = compute_composer_cursor_pos(&app, Rect::new(0, 10, 40, 3), 5);
        assert_eq!(y, 11);
    }

    #[test]
    fn composer_cursor_follows_char_wrap_and_wide_chars() {
        let mut app = test_app();
        // inner width 6: "abcdef" fills a row, the cursor wraps to the next one.
        app.composer = "abcdefgh".into();
        app.composer_cursor = 8;
        assert_eq!(composer_cursor_row_col(&app, 6), (1, 2));
        app.composer_cursor = 6;
        assert_eq!(composer_cursor_row_col(&app, 6), (1, 0));
        app.composer_cursor = 3;
        assert_eq!(composer_cursor_row_col(&app, 6), (0, 3));
        // End of a full row opens a fresh row so the cursor has a cell.
        app.composer = "abcdef".into();
        app.composer_cursor = 6;
        assert_eq!(composer_cursor_row_col(&app, 6), (1, 0));
        // Wide chars take two cells.
        app.composer = "你好吗".into();
        app.composer_cursor = 3;
        assert_eq!(composer_layout(&app.composer, 4).rows, vec!["你好", "吗"]);
        assert_eq!(composer_cursor_row_col(&app, 4), (1, 2));
        assert_eq!(composer_scroll_for(9, 12, 8), 2);
        assert_eq!(composer_scroll_for(1, 12, 8), 0);
    }

    #[test]
    fn popups_use_the_popup_background() {
        use crate::popup::{Popup, PopupItem};
        let popup = Popup::new("Chats", vec![PopupItem::action("A", "a")]);
        let (area, buf) = render_popup(&popup);
        // Selected row is lighter than the popup body.
        assert_eq!(buf[(area.x + 2, area.y + 1)].bg, theme::ACCENT_SOFT);
        assert_eq!(buf[(area.x + 30, area.y + 2)].bg, theme::BG_POPUP);
    }

    #[test]
    fn expanded_activity_panel_has_static_header_single_spinner_per_running_row_and_details() {
        let mut s1 = sub("Explore", SubagentStatus::Running, "2026-01-01T00:00:00Z");
        s1.tool_count = Some(2);
        s1.activity = Some("reading ui.rs".into());
        s1.recent_tools = Some(vec![crate::protocol::ActivityToolSummary {
            id: "rt1".into(),
            name: "Read".into(),
            summary: Some("tui/src/ui.rs".into()),
            status: SubagentStatus::Running,
        }]);
        let mut d1 = sub("Fix bug", SubagentStatus::Done, "2026-01-01T00:00:00Z");
        d1.kind = Some(ActivityKind::Delegation);
        d1.engine = Some("claude".into());
        d1.branch = Some("feat/fix".into());
        d1.changed_files = Some(vec!["src/a.rs".into()]);
        d1.summary = Some("Patched bug".into());
        d1.ended_at = Some("2026-01-01T00:00:10Z".into());

        let mut expanded = HashSet::new();
        expanded.insert("Explore".into());
        expanded.insert("Fix bug".into());
        let lines = activity_panel_lines(&[s1, d1], true, 0, &expanded, sub_now(), 1, 90, 12);
        let rendered: Vec<String> = lines
            .iter()
            .map(|l| l.spans.iter().map(|s| s.content.as_ref()).collect())
            .collect();

        // Header must have zero braille spinner.
        assert!(
            rendered[0].contains("Activity · 1 active, 1 done"),
            "{rendered:#?}"
        );
        assert!(!SPINNER_FRAMES.iter().any(|f| rendered[0].contains(f)));

        // Exactly 1 spinner total (on the single running row).
        let joined = rendered.join("\n");
        let spinner_count: usize = SPINNER_FRAMES
            .iter()
            .map(|f| joined.matches(f).count())
            .sum();
        assert_eq!(spinner_count, 1, "{rendered:#?}");

        // Details show static dot on running recent_tool and delegation branch/files/summary.
        assert!(
            rendered
                .iter()
                .any(|r| r.contains("• Read") && r.contains("tui/src/ui.rs"))
        );
        assert!(rendered.iter().any(|r| r.contains("[worker·claude]")));
        assert!(rendered.iter().any(|r| r.contains("branch: feat/fix")));
        assert!(rendered.iter().any(|r| r.contains("files (1): src/a.rs")));
        assert!(rendered.iter().any(|r| r.contains("Patched bug")));
    }

    #[test]
    fn tracked_subagent_tool_suppresses_duplicate_spinner_and_nests_children() {
        let parent = ToolCallBlock {
            id: "tu-agent".into(),
            name: "Agent".into(),
            input: json!({"description": "Scan repo"}),
            output: None,
            status: ToolStatus::Running,
            parent_tool_use_id: None,
        };
        let child = ToolCallBlock {
            id: "tu-child".into(),
            name: "Read".into(),
            input: json!({"file_path": "Cargo.toml"}),
            output: None,
            status: ToolStatus::Running,
            parent_tool_use_id: Some("tu-agent".into()),
        };
        let msg = ChatMessage {
            id: "m1".into(),
            role: MessageRole::Assistant,
            text: String::new(),
            images: None,
            thinking: None,
            tool_calls: Some(vec![parent, child]),
            parts: Some(vec![MessagePart::Tool {
                tool_id: "tu-agent".into(),
            }]),
            question_options: None,
            usage: None,
            context_tokens: None,
            context_window: None,
            created_at: String::new(),
        };
        let mut tracked = sub("Scan repo", SubagentStatus::Running, "2026-01-01T00:00:00Z");
        tracked.tool_use_id = Some("tu-agent".into());
        let msgs = vec![msg];
        let subs = vec![tracked];
        let mut toggled = HashSet::new();
        toggled.insert(ItemKey::tool("m1", 0));
        let view = ChatView {
            messages: &msgs,
            width: 80,
            show_all: false,
            toggled: &toggled,
            cursor: None,
            running: true,
            quick_replies: false,
            spinner: 2,
            checkpoints: &std::collections::HashMap::new(),
            subagents: &subs,
            side_entries: &[],
            side_collapse: &Default::default(),
        };
        let rows = render_chat(&view, 80, 10);
        let joined = rows.join("\n");
        // No braille spinners in timeline (tracked parent + static child + no Thinking…).
        assert!(
            !SPINNER_FRAMES.iter().any(|f| joined.contains(f)),
            "{rows:#?}"
        );
        assert!(
            rows.iter()
                .any(|r| r.contains("• Agent  Scan repo  1 tool")),
            "{rows:#?}"
        );
        assert!(
            rows.iter().any(|r| r.contains("• Read  Cargo.toml")),
            "{rows:#?}"
        );
        assert!(!rows.iter().any(|r| r.contains("Thinking")), "{rows:#?}");
    }

    #[test]
    fn renders_side_agent_cards_anchored_in_timeline() {
        use crate::protocol::{SideAgentInfo, SideAgentStatus};
        use crate::side_agent::SideEntry;
        let msgs = vec![
            ChatMessage {
                id: "m1".into(),
                role: MessageRole::User,
                text: "first user".into(),
                images: None,
                thinking: None,
                tool_calls: None,
                parts: None,
                question_options: None,
                usage: None,
                context_tokens: None,
                context_window: None,
                created_at: "2026-12-26T10:00:00Z".into(),
            },
            ChatMessage {
                id: "m2".into(),
                role: MessageRole::Assistant,
                text: "second assistant".into(),
                images: None,
                thinking: None,
                tool_calls: None,
                parts: None,
                question_options: None,
                usage: None,
                context_tokens: None,
                context_window: None,
                created_at: "2026-12-26T10:02:00Z".into(),
            },
        ];
        let side_entries = vec![
            SideEntry {
                info: SideAgentInfo {
                    id: "s1".into(),
                    session_id: "sess".into(),
                    agent: AgentType::Claude,
                    text: "side done".into(),
                    status: SideAgentStatus::Done,
                    started_at: "2026-12-26T10:01:00Z".into(),
                    ended_at: Some("2026-12-26T10:01:12Z".into()),
                    output: "all good".into(),
                    error: None,
                    isolated: true,
                    branch: Some("tillr/side-1".into()),
                    worktree_path: Some("/tmp/wt".into()),
                    files_changed: Some(2),
                },
                discarded: false,
                after_message_count: 1,
            },
            SideEntry {
                info: SideAgentInfo {
                    id: "s2".into(),
                    session_id: "sess".into(),
                    agent: AgentType::Claude,
                    text: "side fail".into(),
                    status: SideAgentStatus::Failed,
                    started_at: "2026-12-26T10:03:00Z".into(),
                    ended_at: Some("2026-12-26T10:03:05Z".into()),
                    output: String::new(),
                    error: Some("Daemon restarted".into()),
                    isolated: true,
                    branch: Some("tillr/side-2".into()),
                    worktree_path: None,
                    files_changed: Some(1),
                },
                discarded: true,
                after_message_count: 2,
            },
        ];
        let toggled = HashSet::new();
        let mut side_collapse = crate::side_agent::SideCollapse::default();
        side_collapse.toggle("s1", SideAgentStatus::Done);
        side_collapse.toggle("s2", SideAgentStatus::Failed);
        let view = ChatView {
            messages: &msgs,
            width: 80,
            show_all: false,
            toggled: &toggled,
            cursor: None,
            running: false,
            quick_replies: false,
            spinner: 0,
            checkpoints: &std::collections::HashMap::new(),
            subagents: &[],
            side_entries: &side_entries,
            side_collapse: &side_collapse,
        };
        let (lines, _) = build_chat_lines(&view);
        let text: String = lines
            .iter()
            .map(|l| {
                l.spans
                    .iter()
                    .map(|s| s.content.as_ref())
                    .collect::<String>()
            })
            .collect::<Vec<_>>()
            .join("\n");
        let idx_m1 = text.find("first user").unwrap();
        let idx_s1 = text.find("side done").unwrap();
        let idx_m2 = text.find("second assistant").unwrap();
        let idx_s2 = text.find("side fail").unwrap();
        assert!(
            idx_m1 < idx_s1 && idx_s1 < idx_m2 && idx_m2 < idx_s2,
            "{text}"
        );
        assert!(text.contains("▾ ✓ side done"), "{text}");
        assert!(text.contains("12s"), "{text}");
        assert!(text.contains("2 files changed · tillr/side-1"), "{text}");
        assert!(text.contains("/side to stop, diff, discard"), "{text}");
        assert!(text.contains("▾ ✕ side fail"), "{text}");
        assert!(text.contains("5s"), "{text}");
        assert!(text.contains("Daemon restarted"), "{text}");
        assert!(text.contains("1 file changed · discarded"), "{text}");
    }

    fn side_entry(
        status: crate::protocol::SideAgentStatus,
        error: Option<&str>,
    ) -> crate::side_agent::SideEntry {
        crate::side_agent::SideEntry {
            info: crate::protocol::SideAgentInfo {
                id: "s1".into(),
                session_id: "sess".into(),
                agent: AgentType::Claude,
                text: "look at\nthe logs".into(),
                status,
                started_at: "2026-12-26T10:00:00Z".into(),
                ended_at: Some("2026-12-26T10:00:42Z".into()),
                output: "**bold** answer".into(),
                error: error.map(Into::into),
                isolated: true,
                branch: Some("tillr/side-1".into()),
                worktree_path: None,
                files_changed: Some(3),
            },
            discarded: false,
            after_message_count: 0,
        }
    }

    fn side_card_rows(
        entry: crate::side_agent::SideEntry,
        collapse: &crate::side_agent::SideCollapse,
    ) -> Vec<String> {
        let entries = [entry];
        let toggled = HashSet::new();
        let view = ChatView {
            messages: &[],
            width: 80,
            show_all: false,
            toggled: &toggled,
            cursor: None,
            running: false,
            quick_replies: false,
            spinner: 0,
            checkpoints: &std::collections::HashMap::new(),
            subagents: &[],
            side_entries: &entries,
            side_collapse: collapse,
        };
        build_chat_lines(&view)
            .0
            .iter()
            .map(|l| l.spans.iter().map(|s| s.content.as_ref()).collect())
            .filter(|row: &String| !row.is_empty())
            .collect()
    }

    #[test]
    fn settled_side_card_is_one_collapsed_row() {
        use crate::protocol::SideAgentStatus;
        let rows = side_card_rows(side_entry(SideAgentStatus::Done, None), &Default::default());
        assert_eq!(rows.len(), 1, "{rows:?}");
        assert!(rows[0].starts_with(" ▸ ✓ look at the logs"), "{rows:?}");
        assert!(rows[0].ends_with("42s · 3 files"), "{rows:?}");

        let rows = side_card_rows(
            side_entry(SideAgentStatus::Failed, Some("npm ci failed")),
            &Default::default(),
        );
        assert_eq!(rows.len(), 1, "{rows:?}");
        assert!(rows[0].starts_with(" ▸ ✕ "), "{rows:?}");
        assert!(rows[0].ends_with("42s · npm ci failed"), "{rows:?}");
    }

    #[test]
    fn collapsed_side_card_with_wide_characters_fits_the_width() {
        use crate::protocol::SideAgentStatus;
        let mut entry = side_entry(SideAgentStatus::Failed, Some("失敗しました 🚨"));
        entry.info.text = "修正 🚀 ".repeat(20);
        let rows = side_card_rows(entry, &Default::default());
        assert_eq!(rows.len(), 1, "{rows:?}");
        let columns = unicode_width::UnicodeWidthStr::width(rows[0].as_str());
        assert!(columns <= 80, "{columns}: {rows:?}");
    }

    #[test]
    fn running_side_card_is_expanded_with_markdown_and_can_be_collapsed() {
        use crate::protocol::SideAgentStatus;
        let mut collapse = crate::side_agent::SideCollapse::default();
        let rows = side_card_rows(side_entry(SideAgentStatus::Running, None), &collapse);
        assert!(rows[0].starts_with(" ▾ ● "), "{rows:?}");
        let text = rows.join("\n");
        assert!(text.contains("bold answer"), "{text}");
        assert!(!text.contains("**bold**"), "{text}");
        assert!(text.contains("/side to stop"), "{text}");

        collapse.toggle("s1", SideAgentStatus::Running);
        let rows = side_card_rows(side_entry(SideAgentStatus::Running, None), &collapse);
        assert_eq!(rows.len(), 1, "{rows:?}");
        assert!(rows[0].starts_with(" ▸ ● "), "{rows:?}");
    }

    #[test]
    fn side_diff_modal_clamps_scroll_and_wraps_long_lines() {
        let backend = ratatui::backend::TestBackend::new(40, 12);
        let mut modal = crate::side_agent::SideDiffModal {
            side_id: "s1".into(),
            branch: Some("side/1".into()),
            diff: Some(format!(
                "+{}\n+line2\n+line3\n+line4\n+line5\n+line6\n+line7\n+line8\n+line9\n+line10",
                "a".repeat(80)
            )),
            error: None,
            scroll: usize::from(u16::MAX),
        };
        let mut term = ratatui::Terminal::new(backend).unwrap();
        term.draw(|f| {
            draw_side_diff_modal(f, &mut modal);
        })
        .unwrap();
        // 3 wrapped lines for 80 'a's at inner_w=32 + 9 more lines = 12 total; height=8 -> inner=6 -> max_scroll=6.
        assert_eq!(modal.scroll, 6);
        assert!(modal.scroll < usize::from(u16::MAX));
    }

    #[test]
    fn effort_label_marks_a_pending_value() {
        assert_eq!(
            effort_label(Some(EffortLevel::High), true).as_deref(),
            Some("high •")
        );
        assert_eq!(effort_label(None, true).as_deref(), Some("auto •"));
        assert_eq!(effort_label(None, false), None);
    }

    #[test]
    fn help_modal_lists_alt_i() {
        let mut terminal =
            ratatui::Terminal::new(ratatui::backend::TestBackend::new(140, 70)).unwrap();
        terminal
            .draw(|f| {
                draw_help_modal(f, false, &mut 0);
            })
            .unwrap();
        let text: String = terminal
            .backend()
            .buffer()
            .content()
            .iter()
            .map(|c| c.symbol())
            .collect();
        assert!(text.contains("Alt+i") && text.contains("Cycle reasoning effort"));
    }
}
