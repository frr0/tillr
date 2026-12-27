use crate::links::{is_url_end, link_destination, starts_with_scheme, url_len_at};
use crate::selection::soft_marker;
use crate::theme::*;
use ratatui::style::{Color, Modifier, Style};
use ratatui::text::{Line, Span};
use unicode_width::{UnicodeWidthChar, UnicodeWidthStr};

/// Render Markdown text into styled Ratatui `Line`s with clean headings, lists,
/// blockquotes, GFM tables (box-drawn, aligned, wrapped), inline formatting, and
/// full-width fenced code blocks.
#[cfg(test)]
fn render_markdown(text: &str, indent: &str, max_width: usize) -> Vec<Line<'static>> {
    let mut links = Vec::new();
    let mut lines = render_markdown_linked(text, indent, max_width, &mut links);
    for span in lines.iter_mut().flat_map(|l| l.spans.iter_mut()) {
        span.style.underline_color = None;
    }
    lines
}

/// Like [`render_markdown`], but link spans carry a [`link_tag`] indexing into `links`.
pub fn render_markdown_linked(
    text: &str,
    indent: &str,
    max_width: usize,
    links: &mut Vec<String>,
) -> Vec<Line<'static>> {
    let mut out: Vec<Line<'static>> = Vec::new();
    let mut in_code_block = false;
    let mut code_lang = String::new();
    let box_width = max_width.saturating_sub(indent.chars().count() + 2).max(24);

    let all_lines: Vec<&str> = text.lines().collect();
    let mut idx = 0;
    while idx < all_lines.len() {
        let raw_line = all_lines[idx];
        idx += 1;
        let trimmed = raw_line.trim();

        // Fenced code block toggle (```lang)
        if let Some(rest) = trimmed.strip_prefix("```") {
            if !in_code_block {
                in_code_block = true;
                code_lang = rest.trim().to_string();
                let label = if code_lang.is_empty() {
                    "code".to_string()
                } else {
                    code_lang.clone()
                };
                let prefix = format!("╭─ {label} ");
                let fill = box_width.saturating_sub(prefix.chars().count() + 1);
                out.push(Line::from(vec![
                    Span::raw(indent.to_string()),
                    Span::styled(
                        format!("{prefix}{}╮", "─".repeat(fill)),
                        Style::default().fg(TEXT_DIM).bg(BG_CODE),
                    ),
                ]));
            } else {
                in_code_block = false;
                code_lang.clear();
                let fill = box_width.saturating_sub(2);
                out.push(Line::from(vec![
                    Span::raw(indent.to_string()),
                    Span::styled(
                        format!("╰{}╯", "─".repeat(fill)),
                        Style::default().fg(TEXT_DIM).bg(BG_CODE),
                    ),
                ]));
            }
            continue;
        }

        if in_code_block {
            let content_w = box_width.saturating_sub(3);
            let line_chars = raw_line.chars().count();
            let padded = if line_chars < content_w {
                format!("{raw_line}{}", " ".repeat(content_w - line_chars))
            } else {
                raw_line.to_string()
            };
            out.push(Line::from(vec![
                Span::raw(indent.to_string()),
                Span::styled("│ ", Style::default().fg(BORDER_STRONG).bg(BG_CODE)),
                Span::styled(
                    format!("{padded} "),
                    Style::default().fg(TEXT_PRIMARY).bg(BG_CODE),
                ),
            ]));
            continue;
        }

        if trimmed.is_empty() {
            out.push(Line::from(""));
            continue;
        }

        // GFM table: header row followed by a separator row
        if let Some(header) = split_table_row(trimmed)
            && let Some(sep) = all_lines
                .get(idx)
                .and_then(|l| parse_table_separator(l.trim()))
            && sep.len() == header.len()
        {
            idx += 1; // consume separator row
            let mut rows: Vec<Vec<String>> = Vec::new();
            while idx < all_lines.len() {
                let l = all_lines[idx].trim();
                if l.is_empty() || l.starts_with("```") || !l.contains('|') {
                    break;
                }
                let Some(cells) = split_table_row(l) else {
                    break;
                };
                rows.push(cells);
                idx += 1;
            }
            out.extend(render_table(&header, &sep, &rows, indent, max_width, links));
            continue;
        }

        // Horizontal rule
        if is_horizontal_rule(trimmed) {
            out.push(Line::from(vec![
                Span::raw(indent.to_string()),
                Span::styled("─".repeat(box_width), Style::default().fg(BORDER_STRONG)),
            ]));
            continue;
        }

        // Headings (#, ##, ###)
        if let Some(h) = trimmed.strip_prefix("### ") {
            out.push(Line::from(vec![
                Span::raw(indent.to_string()),
                Span::styled(
                    strip_simple_inline(h),
                    Style::default().fg(CLAUDE).add_modifier(Modifier::BOLD),
                ),
            ]));
            continue;
        }
        if let Some(h) = trimmed.strip_prefix("## ") {
            out.push(Line::from(vec![
                Span::raw(indent.to_string()),
                Span::styled(
                    strip_simple_inline(h),
                    Style::default()
                        .fg(TEXT_PRIMARY)
                        .add_modifier(Modifier::BOLD | Modifier::UNDERLINED),
                ),
            ]));
            continue;
        }
        if let Some(h) = trimmed.strip_prefix("# ") {
            out.push(Line::from(vec![
                Span::raw(indent.to_string()),
                Span::styled(
                    strip_simple_inline(h),
                    Style::default()
                        .fg(TEXT_ACCENT)
                        .add_modifier(Modifier::BOLD | Modifier::UNDERLINED),
                ),
            ]));
            continue;
        }

        // Blockquote (> ...)
        if let Some(q) = trimmed.strip_prefix("> ") {
            let prefix = vec![
                Span::raw(indent.to_string()),
                Span::styled("▎ ", Style::default().fg(TEXT_DIM)),
            ];
            let body = parse_inline(
                q,
                Style::default()
                    .fg(TEXT_MUTED)
                    .add_modifier(Modifier::ITALIC),
                links,
            );
            out.extend(wrap_styled_spans(prefix.clone(), prefix, body, max_width));
            continue;
        }

        // Bullet list (- or * with optional leading spaces)
        let leading_spaces = raw_line.len() - raw_line.trim_start().len();
        let ltrimmed = raw_line.trim_start();
        if let Some(item) = ltrimmed
            .strip_prefix("- ")
            .or_else(|| ltrimmed.strip_prefix("* "))
        {
            let sub_indent = " ".repeat((leading_spaces / 2) * 2);
            let first_prefix = vec![
                Span::raw(format!("{indent}{sub_indent}")),
                Span::styled(
                    "• ",
                    Style::default()
                        .fg(TEXT_ACCENT)
                        .add_modifier(Modifier::BOLD),
                ),
            ];
            let cont_prefix = vec![Span::raw(format!("{indent}{sub_indent}  "))];
            let body = parse_inline(item, Style::default().fg(TEXT_BODY), links);
            out.extend(wrap_styled_spans(
                first_prefix,
                cont_prefix,
                body,
                max_width,
            ));
            continue;
        }

        // Ordered list (1. item)
        if let Some((num, item)) = split_ordered_list(ltrimmed) {
            let sub_indent = " ".repeat((leading_spaces / 2) * 2);
            let marker = format!("{num}. ");
            let cont_spaces = " ".repeat(marker.chars().count());
            let first_prefix = vec![
                Span::raw(format!("{indent}{sub_indent}")),
                Span::styled(
                    marker,
                    Style::default()
                        .fg(TEXT_ACCENT)
                        .add_modifier(Modifier::BOLD),
                ),
            ];
            let cont_prefix = vec![Span::raw(format!("{indent}{sub_indent}{cont_spaces}"))];
            let body = parse_inline(item, Style::default().fg(TEXT_BODY), links);
            out.extend(wrap_styled_spans(
                first_prefix,
                cont_prefix,
                body,
                max_width,
            ));
            continue;
        }

        // Normal paragraph line with inline markdown
        let prefix = vec![Span::raw(indent.to_string())];
        let body = parse_inline(raw_line, Style::default().fg(TEXT_BODY), links);
        out.extend(wrap_styled_spans(prefix.clone(), prefix, body, max_width));
    }

    // Close unclosed code block gracefully while streaming
    if in_code_block {
        let fill = box_width.saturating_sub(4);
        out.push(Line::from(vec![
            Span::raw(indent.to_string()),
            Span::styled(
                format!("╰─ …{}", "─".repeat(fill)),
                Style::default().fg(TEXT_DIM).bg(BG_CODE),
            ),
        ]));
    }

    out
}

#[derive(Clone, Copy, PartialEq)]
enum Align {
    Left,
    Center,
    Right,
}

/// Splits a table row into trimmed cells; `\|` stays a literal pipe.
/// Returns `None` when the line has no unescaped pipe.
fn split_table_row(line: &str) -> Option<Vec<String>> {
    let mut cells: Vec<String> = Vec::new();
    let mut cur = String::new();
    let mut seen_pipe = false;
    let mut last_was_pipe = false;
    let mut chars = line.trim().chars().peekable();
    while let Some(c) = chars.next() {
        last_was_pipe = false;
        if c == '\\' && chars.peek() == Some(&'|') {
            cur.push('|');
            chars.next();
        } else if c == '\\' && chars.peek() == Some(&'\\') {
            // Escaped backslash: keep both, so a following pipe stays a delimiter.
            cur.push_str("\\\\");
            chars.next();
        } else if c == '|' {
            seen_pipe = true;
            last_was_pipe = true;
            cells.push(std::mem::take(&mut cur));
        } else {
            cur.push(c);
        }
    }
    if !seen_pipe {
        return None;
    }
    cells.push(cur);
    // Drop empty edge cells produced by leading/trailing pipes.
    if line.trim().starts_with('|') {
        cells.remove(0);
    }
    if last_was_pipe && !cells.is_empty() {
        cells.pop();
    }
    if cells.is_empty() {
        return None;
    }
    Some(cells.into_iter().map(|c| c.trim().to_string()).collect())
}

fn parse_table_separator(line: &str) -> Option<Vec<Align>> {
    if !line.contains('|') {
        return None;
    }
    let cells = split_table_row(line)?;
    cells
        .iter()
        .map(|c| {
            let left = c.starts_with(':');
            let right = c.ends_with(':');
            let core = c.trim_matches(':');
            if core.is_empty() || !core.chars().all(|ch| ch == '-') {
                return None;
            }
            Some(match (left, right) {
                (true, true) => Align::Center,
                (false, true) => Align::Right,
                _ => Align::Left,
            })
        })
        .collect()
}

fn span_width(spans: &[Span<'_>]) -> usize {
    spans
        .iter()
        .map(|s| UnicodeWidthStr::width(s.content.as_ref()))
        .sum()
}

/// Wraps styled spans into lines of at most `width` display columns.
fn wrap_cell(spans: Vec<Span<'static>>, width: usize) -> Vec<Vec<Span<'static>>> {
    let width = width.max(1);
    let mut lines: Vec<Vec<Span<'static>>> = vec![Vec::new()];
    let mut used = 0usize;
    for span in spans {
        let style = span.style;
        // Split into words and whitespace runs.
        let mut tokens: Vec<(String, bool)> = Vec::new();
        for ch in span.content.chars() {
            let ws = ch.is_whitespace();
            match tokens.last_mut() {
                Some((t, w)) if *w == ws => t.push(ch),
                _ => tokens.push((ch.to_string(), ws)),
            }
        }
        for (tok, ws) in tokens {
            let tw = UnicodeWidthStr::width(tok.as_str());
            if ws {
                if used > 0 && used + tw <= width {
                    lines.last_mut().unwrap().push(Span::styled(tok, style));
                    used += tw;
                } else if used > 0 {
                    lines.push(Vec::new());
                    used = 0;
                }
                continue;
            }
            if used > 0 && used + tw > width {
                lines.push(Vec::new());
                used = 0;
            }
            if tw <= width {
                lines.last_mut().unwrap().push(Span::styled(tok, style));
                used += tw;
            } else {
                for ch in tok.chars() {
                    let cw = UnicodeWidthChar::width(ch).unwrap_or(0);
                    if used + cw > width && used > 0 {
                        lines.push(Vec::new());
                        used = 0;
                    }
                    lines
                        .last_mut()
                        .unwrap()
                        .push(Span::styled(ch.to_string(), style));
                    used += cw;
                }
            }
        }
    }
    // Trim trailing whitespace spans on each line.
    for l in &mut lines {
        while l.last().is_some_and(|s| s.content.trim().is_empty()) {
            l.pop();
        }
    }
    lines
}

fn render_table(
    header: &[String],
    aligns: &[Align],
    rows: &[Vec<String>],
    indent: &str,
    max_width: usize,
    links: &mut Vec<String>,
) -> Vec<Line<'static>> {
    const MIN_COL: usize = 3;
    let n = header.len();
    let head_style = Style::default()
        .fg(TEXT_PRIMARY)
        .add_modifier(Modifier::BOLD);
    let body_style = Style::default().fg(TEXT_BODY);
    let border = Style::default().fg(BORDER_STRONG);

    let mut parse = |t: &str, st: Style| parse_inline(t, st, links);
    let head_cells: Vec<Vec<Span<'static>>> = header.iter().map(|c| parse(c, head_style)).collect();
    let body_cells: Vec<Vec<Vec<Span<'static>>>> = rows
        .iter()
        .map(|r| {
            (0..n)
                .map(|i| parse(r.get(i).map(String::as_str).unwrap_or(""), body_style))
                .collect()
        })
        .collect();

    let mut widths: Vec<usize> = (0..n)
        .map(|i| {
            let mut w = span_width(&head_cells[i]);
            for r in &body_cells {
                w = w.max(span_width(&r[i]));
            }
            w.max(1)
        })
        .collect();

    // Shrink widest columns until the table fits. Columns never go below MIN_COL,
    // so with very narrow widths the table may overflow `max_width` rather than
    // become unreadable.
    let budget = max_width.saturating_sub(UnicodeWidthStr::width(indent));
    let overhead = 3 * n + 1;
    while widths.iter().sum::<usize>() + overhead > budget {
        let (i, &w) = widths.iter().enumerate().max_by_key(|(_, w)| **w).unwrap();
        if w <= MIN_COL {
            break;
        }
        widths[i] -= 1;
    }

    let rule = |l: &str, m: &str, r: &str| -> Line<'static> {
        let body = widths
            .iter()
            .map(|w| "─".repeat(w + 2))
            .collect::<Vec<_>>()
            .join(m);
        Line::from(vec![
            Span::raw(indent.to_string()),
            Span::styled(format!("{l}{body}{r}"), border),
        ])
    };

    let emit_row = |out: &mut Vec<Line<'static>>, cells: &[Vec<Span<'static>>]| {
        let wrapped: Vec<Vec<Vec<Span<'static>>>> = cells
            .iter()
            .zip(&widths)
            .map(|(c, &w)| wrap_cell(c.clone(), w))
            .collect();
        let height = wrapped.iter().map(Vec::len).max().unwrap_or(1);
        for k in 0..height {
            let mut spans = vec![Span::raw(indent.to_string()), Span::styled("│", border)];
            for (i, w) in widths.iter().enumerate() {
                let content = wrapped[i].get(k).cloned().unwrap_or_default();
                let pad = w.saturating_sub(span_width(&content));
                let (l, r) = match aligns[i] {
                    Align::Left => (0, pad),
                    Align::Right => (pad, 0),
                    Align::Center => (pad / 2, pad - pad / 2),
                };
                spans.push(Span::raw(" ".repeat(l + 1)));
                spans.extend(content);
                spans.push(Span::raw(" ".repeat(r + 1)));
                spans.push(Span::styled("│", border));
            }
            out.push(Line::from(spans));
        }
    };

    let mut out = vec![rule("┌", "┬", "┐")];
    emit_row(&mut out, &head_cells);
    out.push(rule("├", "┼", "┤"));
    for r in &body_cells {
        emit_row(&mut out, r);
    }
    out.push(rule("└", "┴", "┘"));
    out
}

fn is_horizontal_rule(s: &str) -> bool {
    s.len() >= 3
        && (s.chars().all(|c| c == '-' || c == ' ')
            || s.chars().all(|c| c == '*' || c == ' ')
            || s.chars().all(|c| c == '_' || c == ' '))
        && s.chars().any(|c| !c.is_whitespace())
}

fn split_ordered_list(s: &str) -> Option<(&str, &str)> {
    let dot = s.find(". ")?;
    let num = &s[..dot];
    if !num.is_empty() && num.len() <= 3 && num.chars().all(|c| c.is_ascii_digit()) {
        Some((num, &s[dot + 2..]))
    } else {
        None
    }
}

fn strip_simple_inline(s: &str) -> String {
    s.replace("**", "").replace('`', "")
}

/// Style tag marking a span as part of link `id`. It travels through wrapping and is
/// removed before drawing.
pub fn link_tag(id: usize) -> Color {
    let [_, r, g, b] = (id as u32).to_be_bytes();
    Color::Rgb(r, g, b)
}

pub fn link_tag_id(color: Color) -> Option<usize> {
    match color {
        Color::Rgb(r, g, b) => Some(u32::from_be_bytes([0, r, g, b]) as usize),
        _ => None,
    }
}

fn tagged(text: String, style: Style, url: &str, links: &mut Vec<String>) -> Span<'static> {
    let style = style.underline_color(link_tag(links.len()));
    links.push(url.to_string());
    Span::styled(text, style)
}

/// Index of the `)` closing the link destination that starts at `from`.
fn closing_paren(chars: &[char], from: usize) -> Option<usize> {
    let mut depth = 0usize;
    for (j, c) in chars.iter().enumerate().skip(from) {
        match c {
            '(' => depth += 1,
            ')' if depth == 0 => return Some(j),
            ')' => depth -= 1,
            _ => {}
        }
    }
    None
}

/// Parses inline markdown: `code`, **bold**, *italic*, [label](url), bare URLs.
fn parse_inline(text: &str, base: Style, links: &mut Vec<String>) -> Vec<Span<'static>> {
    let mut spans: Vec<Span<'static>> = Vec::new();
    let mut buf = String::new();
    let chars: Vec<char> = text.chars().collect();
    let len = chars.len();
    let mut i = 0;

    let flush = |buf: &mut String, spans: &mut Vec<Span<'static>>| {
        if !buf.is_empty() {
            spans.push(Span::styled(std::mem::take(buf), base));
        }
    };

    while i < len {
        // Inline code: `...`
        if chars[i] == '`'
            && let Some(end) = (i + 1..len).find(|&j| chars[j] == '`')
        {
            flush(&mut buf, &mut spans);
            let code: String = chars[i + 1..end].iter().collect();
            spans.push(Span::styled(code, Style::default().fg(TEXT_ACCENT)));
            i = end + 1;
            continue;
        }

        // Bold: **...** (recursively parses inline code/links inside bold)
        if i + 1 < len
            && chars[i] == '*'
            && chars[i + 1] == '*'
            && let Some(end) =
                (i + 2..len.saturating_sub(1)).find(|&j| chars[j] == '*' && chars[j + 1] == '*')
        {
            flush(&mut buf, &mut spans);
            let bold: String = chars[i + 2..end].iter().collect();
            let bold_style = base.fg(TEXT_PRIMARY).add_modifier(Modifier::BOLD);
            spans.extend(parse_inline(&bold, bold_style, links));
            i = end + 2;
            continue;
        }

        // Markdown link: [label](url)
        if chars[i] == '['
            && let Some(close_bracket) = (i + 1..len).find(|&j| chars[j] == ']')
            && close_bracket + 1 < len
            && chars[close_bracket + 1] == '('
            && let Some(close_paren) = closing_paren(&chars, close_bracket + 2)
        {
            flush(&mut buf, &mut spans);
            let label: String = chars[i + 1..close_bracket].iter().collect();
            let dest: String = chars[close_bracket + 2..close_paren].iter().collect();
            spans.push(tagged(
                label,
                Style::default().fg(AGY).add_modifier(Modifier::UNDERLINED),
                link_destination(&dest),
                links,
            ));
            i = close_paren + 1;
            continue;
        }

        // Italic: *...* (only when not surrounded by spaces)
        if chars[i] == '*'
            && i + 1 < len
            && !chars[i + 1].is_whitespace()
            && let Some(end) = (i + 1..len).find(|&j| chars[j] == '*')
            && end > i + 1
        {
            flush(&mut buf, &mut spans);
            let italic: String = chars[i + 1..end].iter().collect();
            spans.push(Span::styled(italic, base.add_modifier(Modifier::ITALIC)));
            i = end + 1;
            continue;
        }

        // Bare URL: consumed whole so its characters are not read as markdown.
        if starts_with_scheme(&chars[i..]) && !(i > 0 && chars[i - 1].is_ascii_alphanumeric()) {
            let rest: String = chars[i..].iter().take_while(|c| !is_url_end(**c)).collect();
            if let Some(n) = url_len_at(&rest) {
                flush(&mut buf, &mut spans);
                let url = &rest[..n];
                spans.push(tagged(url.to_string(), base, url, links));
                i += url.chars().count();
                continue;
            }
        }

        buf.push(chars[i]);
        i += 1;
    }

    flush(&mut buf, &mut spans);
    spans
}

fn spans_char_len(spans: &[Span<'_>]) -> usize {
    spans.iter().map(|s| s.content.chars().count()).sum()
}

/// Word-wraps styled spans into multiple `Line`s with proper hanging indentation so
/// continuation lines never fall back to column 0.
fn wrap_styled_spans(
    first_prefix: Vec<Span<'static>>,
    cont_prefix: Vec<Span<'static>>,
    body: Vec<Span<'static>>,
    max_width: usize,
) -> Vec<Line<'static>> {
    let prefix_w = spans_char_len(&first_prefix).max(spans_char_len(&cont_prefix));
    let avail = max_width.saturating_sub(prefix_w).max(12);

    // Split into styled tokens (either a whitespace run or a non-whitespace word).
    let mut tokens: Vec<(String, Style, bool)> = Vec::new();
    for span in body {
        let style = span.style;
        let mut buf = String::new();
        let mut in_ws: Option<bool> = None;
        for ch in span.content.chars() {
            let ws = ch.is_whitespace();
            if let Some(prev_ws) = in_ws
                && prev_ws != ws
            {
                tokens.push((std::mem::take(&mut buf), style, prev_ws));
            }
            buf.push(ch);
            in_ws = Some(ws);
        }
        if let Some(ws) = in_ws {
            tokens.push((buf, style, ws));
        }
    }

    let mut lines: Vec<Line<'static>> = Vec::new();
    let mut current: Vec<Span<'static>> = first_prefix;
    let mut used = 0usize;

    let flush_line = |lines: &mut Vec<Line<'static>>,
                      current: &mut Vec<Span<'static>>,
                      cont_prefix: &[Span<'static>],
                      used: &mut usize,
                      spaced: bool| {
        lines.push(Line::from(std::mem::take(current)));
        current.extend(cont_prefix.iter().cloned());
        current.push(soft_marker(spaced));
        *used = 0;
    };
    let ends_spaced = |current: &[Span<'static>]| {
        current
            .last()
            .is_some_and(|s| s.content.ends_with(char::is_whitespace))
    };

    for (tok, style, is_ws) in tokens {
        let tlen = tok.chars().count();
        if is_ws {
            if used == 0 {
                // A hard break that turns out to precede whitespace joins with a space.
                if let Some(last) = current.last_mut()
                    && *last == soft_marker(false)
                {
                    *last = soft_marker(true);
                }
                continue; // Don't start wrapped lines with leading spaces
            }
            if used + tlen <= avail {
                current.push(Span::styled(tok, style));
                used += tlen;
            } else {
                flush_line(&mut lines, &mut current, &cont_prefix, &mut used, true);
            }
            continue;
        }

        if used > 0 && used + tlen > avail {
            let spaced = ends_spaced(&current);
            flush_line(&mut lines, &mut current, &cont_prefix, &mut used, spaced);
        }

        if tlen <= avail {
            current.push(Span::styled(tok, style));
            used += tlen;
        } else {
            // Break overlong token cleanly across lines
            let chars: Vec<char> = tok.chars().collect();
            for chunk in chars.chunks(avail) {
                if used > 0 {
                    let spaced = ends_spaced(&current);
                    flush_line(&mut lines, &mut current, &cont_prefix, &mut used, spaced);
                }
                let piece: String = chunk.iter().collect();
                let plen = chunk.len();
                current.push(Span::styled(piece, style));
                used += plen;
                if used >= avail {
                    flush_line(&mut lines, &mut current, &cont_prefix, &mut used, false);
                }
            }
        }
    }

    if used > 0 || lines.is_empty() {
        lines.push(Line::from(current));
    }
    lines
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exact_multiple_overlong_word_keeps_the_following_space() {
        let body = vec![Span::raw(format!("{} tail", "a".repeat(24)))];
        let lines = wrap_styled_spans(Vec::new(), Vec::new(), body, 12);
        let text = crate::selection::ChatText::new(lines, 40);
        let start = crate::selection::Point { row: 0, col: 0 };
        let end = crate::selection::Point {
            row: text.rows(),
            col: 0,
        };
        assert_eq!(text.extract(start, end), format!("{} tail", "a".repeat(24)));
    }

    #[test]
    fn renders_headings_lists_inline_and_code_blocks() {
        let md = "# Title\n\n- **Bold** and `code` and [link](https://example.com)\n\n```rust\nfn main() {}\n```";
        let lines = render_markdown(md, "  ", 70);
        assert!(lines.len() >= 6);
        let rendered: Vec<String> = lines
            .iter()
            .map(|l| {
                l.spans
                    .iter()
                    .map(|s| s.content.as_ref())
                    .collect::<String>()
            })
            .collect();
        assert!(rendered[0].contains("Title"));
        assert!(!rendered[0].contains("# "));
        assert!(rendered.iter().any(|l| l.contains("• ")
            && l.contains("Bold")
            && l.contains("code")
            && l.contains("link")));
        assert!(rendered.iter().any(|l| l.contains("╭─ rust")));
        assert!(rendered.iter().any(|l| l.contains("fn main() {}")));
    }

    #[test]
    fn wraps_bullets_and_paragraphs_with_hanging_indent() {
        let md = "- **Prima riga** con testo abbastanza lungo da andare a capo in modo pulito";
        let lines = render_markdown(md, "  ", 32);
        assert!(lines.len() >= 3);
        let rendered: Vec<String> = lines
            .iter()
            .map(|l| {
                l.spans
                    .iter()
                    .map(|s| s.content.as_ref())
                    .collect::<String>()
            })
            .collect();
        assert!(rendered[0].starts_with("  • "));
        for cont in &rendered[1..] {
            assert!(
                cont.starts_with("    "),
                "continuation missing hanging indent: {cont:?}"
            );
            assert!(
                cont.chars().count() <= 32,
                "continuation exceeded width: {cont:?}"
            );
        }
    }

    fn plain(lines: &[Line<'_>]) -> Vec<String> {
        lines
            .iter()
            .map(|l| {
                l.spans
                    .iter()
                    .map(|s| s.content.as_ref())
                    .collect::<String>()
            })
            .collect()
    }

    #[test]
    fn renders_basic_table() {
        let md = "| Ora | Evento |\n|---|---|\n| 14:04:45 | invii \"puoi aggiungere copilot?\" |\n| 14:05:07 | riavvio del daemon |";
        let r = plain(&render_markdown(md, "", 80));
        assert_eq!(r.len(), 6, "{r:#?}");
        assert!(r[0].starts_with('┌') && r[0].contains('┬') && r[0].ends_with('┐'));
        assert!(r[1].starts_with("│ Ora") && r[1].contains("Evento"));
        assert!(r[2].starts_with('├') && r[2].contains('┼'));
        assert!(r[3].contains("14:04:45") && r[3].contains("copilot?"));
        assert!(r[5].starts_with('└') && r[5].ends_with('┘'));
        assert!(!r.iter().any(|l| l.contains("---")));
        let w = r[0].chars().count();
        assert!(r.iter().all(|l| l.chars().count() == w));
    }

    #[test]
    fn table_honors_alignment() {
        let md = "| left | center | right |\n|:--|:-:|--:|\n| a | b | c |";
        let r = plain(&render_markdown(md, "", 80));
        assert_eq!(r[3], "│ a    │   b    │     c │");
    }

    #[test]
    fn table_cells_use_inline_styles() {
        let md = "| h |\n|---|\n| **bold** `code` |";
        let lines = render_markdown(md, "", 80);
        let row = &lines[3];
        assert!(
            row.spans
                .iter()
                .any(|s| s.content == "bold" && s.style.add_modifier.contains(Modifier::BOLD))
        );
        assert!(row.spans.iter().any(|s| s.content == "code"));
        assert!(!plain(&lines)[3].contains("**"));
        assert!(
            lines[1]
                .spans
                .iter()
                .any(|s| s.content == "h" && s.style.add_modifier.contains(Modifier::BOLD))
        );
    }

    #[test]
    fn narrow_table_wraps_cells() {
        let md = "| Ora | Evento |\n|---|---|\n| 14:05:07 | riavvio del daemon; la risposta era già finita |";
        let r = plain(&render_markdown(md, "  ", 36));
        assert!(r.len() > 6, "{r:#?}");
        assert!(r.iter().all(|l| l.chars().count() <= 36), "{r:#?}");
        assert!(r.iter().all(|l| l.starts_with("  ")));
    }

    #[test]
    fn table_handles_escaped_pipes_and_ragged_rows() {
        let md = "| a | b |\n|---|---|\n| x \\| y |\n| 1 | 2 | 3 |";
        let r = plain(&render_markdown(md, "", 80));
        assert!(r[3].contains("x | y"), "{r:#?}");
        assert_eq!(r.len(), 6);
        assert!(!r[4].contains('3'));
        let w = r[0].chars().count();
        assert!(r.iter().all(|l| l.chars().count() == w));
    }

    #[test]
    fn table_in_code_fence_is_not_rendered() {
        let md = "```\n| a | b |\n|---|---|\n| 1 | 2 |\n```";
        let r = plain(&render_markdown(md, "", 60));
        assert!(!r.iter().any(|l| l.starts_with('┌')));
        assert!(r.iter().any(|l| l.contains("|---|---|")));
    }

    #[test]
    fn pipes_without_separator_stay_paragraph() {
        let md = "a | b | c\nplain text";
        let r = plain(&render_markdown(md, "", 60));
        assert_eq!(r, vec!["a | b | c", "plain text"]);
    }

    #[test]
    fn table_ends_at_line_with_only_escaped_pipe_or_lone_pipe() {
        for tail in ["foo \\| bar", "|"] {
            let md = format!("| a | b |\n|---|---|\n| 1 | 2 |\n{tail}");
            let r = plain(&render_markdown(&md, "", 80));
            assert_eq!(r.len(), 6, "{r:#?}");
            assert_eq!(r[5], tail);
        }
    }

    #[test]
    fn escaped_backslash_before_pipe_is_a_delimiter() {
        let cells = split_table_row("| a\\\\| b |").unwrap();
        assert_eq!(cells, vec!["a\\\\", "b"]);
        let cells = split_table_row("| a \\| b |").unwrap();
        assert_eq!(cells, vec!["a | b"]);
    }
}
