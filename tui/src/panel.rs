//! Frame, rows, tabs and footer hints shared by Options, Extensions and the install catalog.

use crate::popup::{ItemKind, Mark, Popup};
use crate::theme;
use ratatui::Frame;
use ratatui::layout::Rect;
use ratatui::style::{Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{Block, Borders, Clear, Paragraph};
use unicode_width::{UnicodeWidthChar, UnicodeWidthStr};

/// Widest a panel gets; it fills an 80 column terminal but for one column per side.
pub const WIDTH: u16 = 78;
/// Widest the label column of rows with a description gets.
const LABEL_MAX: usize = 32;

/// Cuts `text` to `width` terminal columns, marking the cut with `…`.
pub fn truncate(text: &str, width: usize) -> String {
    if text.width() <= width {
        return text.to_string();
    }
    let mut out = String::new();
    let mut used = 0;
    for c in text.chars() {
        used += c.width().unwrap_or(0);
        if used + 1 > width {
            break;
        }
        out.push(c);
    }
    if width > 0 {
        out.push('…');
    }
    out
}

fn pad(text: &str, width: usize) -> String {
    let text = truncate(text, width);
    let fill = width.saturating_sub(text.width());
    format!("{text}{}", " ".repeat(fill))
}

/// Drops hints until they fit; the first and the last (`esc back`) are kept.
pub fn fit_hint(hint: &str, width: usize) -> String {
    let mut parts: Vec<&str> = hint.split(" · ").collect();
    while parts.len() > 2 && parts.join(" · ").width() > width {
        parts.remove(parts.len() - 2);
    }
    truncate(&parts.join(" · "), width)
}

/// The panel frame: title on the top border, key hints on the bottom one.
pub fn block(title: &str, hint: &str, width: u16) -> Block<'static> {
    let room = usize::from(width.saturating_sub(4));
    Block::default()
        .title(format!(" {} ", truncate(title, room)))
        .title_bottom(Line::styled(
            format!(" {} ", fit_hint(hint, room)),
            Style::default().fg(theme::TEXT_DIM),
        ))
        .borders(Borders::ALL)
        .border_style(Style::default().fg(theme::ACCENT))
        .style(Style::default().bg(theme::BG_POPUP).fg(theme::TEXT_BODY))
}

/// View switcher, the selected view in brackets.
pub fn tabs_line(tabs: &[(String, bool)]) -> Line<'static> {
    let spans = tabs.iter().map(|(name, on)| {
        if *on {
            Span::styled(
                format!("[{name}]"),
                Style::default()
                    .fg(theme::ACCENT)
                    .add_modifier(Modifier::BOLD),
            )
        } else {
            Span::styled(format!(" {name} "), Style::default().fg(theme::TEXT_DIM))
        }
    });
    let mut line = vec![Span::raw(" ")];
    line.extend(spans);
    Line::from(line)
}

#[derive(Debug, Clone, Copy)]
pub struct Row<'a> {
    pub label: &'a str,
    pub desc: Option<&'a str>,
    pub value: &'a str,
    pub mark: Option<Mark>,
    pub arrow: bool,
}

/// `> label  description        value › [x]`, exactly `width` columns wide.
/// `label_w` aligns the descriptions of one list.
pub fn row_line(row: Row, label_w: usize, width: usize, selected: bool) -> Line<'static> {
    let mut style = Style::default().fg(theme::TEXT_BODY);
    if selected {
        style = style.bg(theme::ACCENT_SOFT).add_modifier(Modifier::BOLD);
    }
    // TEXT_DIM is too faint on the selected fill.
    let dim_fg = if selected {
        theme::TEXT_MUTED
    } else {
        theme::TEXT_DIM
    };
    let dim = style.fg(dim_fg).remove_modifier(Modifier::BOLD);
    let room = width.saturating_sub(4);
    let mark = match row.mark {
        Some(Mark::On) => "[x]",
        Some(Mark::Off) => "[ ]",
        Some(Mark::Fixed) => " - ",
        None => "",
    };
    let suffix = [if row.arrow { "›" } else { "" }, mark]
        .into_iter()
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    // A long value yields to the label, down to half of the row.
    let taken = suffix.width() + usize::from(!suffix.is_empty()) + 2;
    let value_room = room.saturating_sub(row.label.width().min(room / 2) + taken);
    let value = truncate(row.value, value_room);
    let gap = usize::from(!value.is_empty() && !suffix.is_empty());
    let right = format!("{value}{}{suffix}", " ".repeat(gap));
    let left = room.saturating_sub(right.width() + 2);
    let marker = if selected { " > " } else { "   " };
    let mut spans = vec![Span::styled(marker, style)];
    match row.desc {
        Some(desc) => {
            let label_w = label_w.min(left);
            spans.push(Span::styled(pad(row.label, label_w), style));
            let desc_w = left.saturating_sub(label_w + 2);
            let gap = left.saturating_sub(label_w + desc_w);
            spans.push(Span::styled(" ".repeat(gap), dim));
            spans.push(Span::styled(pad(desc, desc_w), dim));
        }
        None => spans.push(Span::styled(pad(row.label, left), style)),
    }
    let accent = row.mark == Some(Mark::On) || row.value == "✓";
    spans.push(Span::styled(
        format!("  {right} "),
        style.fg(if accent {
            theme::TEXT_ACCENT
        } else {
            theme::TEXT_DIM
        }),
    ));
    Line::from(spans)
}

/// Draws a popup with `/` search (Options, Settings and Extensions), centered.
pub fn draw_popup(frame: &mut Frame, popup: &Popup) -> Rect {
    let items = popup.visible_items();
    let screen = frame.area();
    let width = WIDTH.min(screen.width);
    let mut header = Vec::new();
    if let Some(tabs) = popup.current_tabs() {
        header.push(tabs_line(tabs));
    }
    if let Some(q) = popup.filter() {
        header.push(Line::from(vec![
            Span::styled(" / ", Style::default().fg(theme::ACCENT)),
            Span::styled(q.to_string(), Style::default().fg(theme::TEXT_BODY)),
            Span::styled("▌", Style::default().fg(theme::ACCENT)),
        ]));
    }
    let height = ((items.len().max(1) + header.len() + 2) as u16)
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
    let inner = usize::from(width.saturating_sub(2));
    let visible = usize::from(height).saturating_sub(2 + header.len()).max(1);
    let sel = popup.selected.min(items.len().saturating_sub(1));
    let offset = (sel + 1).saturating_sub(visible);
    let label_w = items
        .iter()
        .filter(|i| i.desc.is_some())
        .map(|i| i.label.width())
        .max()
        .unwrap_or(0)
        .min(LABEL_MAX);
    let mut lines = header;
    if items.is_empty() {
        lines.push(Line::styled(
            "   No matches",
            Style::default().fg(theme::TEXT_DIM),
        ));
    }
    for (i, it) in items.iter().enumerate().skip(offset).take(visible) {
        if matches!(it.kind, ItemKind::Separator) {
            lines.push(Line::styled(
                format!(" {}", "─".repeat(inner.saturating_sub(2))),
                Style::default().fg(theme::TEXT_DIM),
            ));
            continue;
        }
        let value = match it.value.as_deref() {
            Some("current") => "✓",
            v => v.unwrap_or(""),
        };
        let row = Row {
            label: &it.label,
            desc: it.desc.as_deref(),
            value,
            mark: match it.kind {
                ItemKind::Toggle { on, .. } => Some(if on { Mark::On } else { Mark::Off }),
                _ => it.mark,
            },
            arrow: matches!(it.kind, ItemKind::Submenu(_)),
        };
        lines.push(row_line(row, label_w, inner, i == sel));
    }
    frame.render_widget(
        Paragraph::new(lines).block(block(&popup.current_title(), &popup.footer_hint(), width)),
        area,
    );
    area
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn truncate_counts_display_columns() {
        assert_eq!(truncate("abc", 3), "abc");
        assert_eq!(truncate("abcd", 3), "ab…");
        assert_eq!(truncate("漢字漢字", 5), "漢字…");
        assert_eq!(truncate("abc", 0), "");
    }

    #[test]
    fn fit_hint_keeps_the_first_and_last_hints() {
        let hint = "enter open · space toggle · / search · esc back";
        assert_eq!(fit_hint(hint, 80), hint);
        assert_eq!(fit_hint(hint, 24), "enter open · esc back");
    }

    fn text(row: Row, width: usize) -> String {
        let line = row_line(row, 0, width, false);
        line.spans.iter().map(|s| s.content.as_ref()).collect()
    }

    #[test]
    fn row_line_fills_the_width_and_drops_the_gap_of_an_empty_value() {
        let row = Row {
            label: "label",
            desc: None,
            value: "value",
            mark: Some(Mark::On),
            arrow: false,
        };
        assert!(text(row, 30).ends_with("value [x] "));
        assert_eq!(text(row, 30).width(), 30);
        // No room for the value: nothing is left of its separating space.
        assert_eq!(text(row, 10), "   …  [x] ");
    }
}
