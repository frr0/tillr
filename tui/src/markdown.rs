use ratatui::style::{Color, Modifier, Style};
use ratatui::text::{Line, Span};

const BG_CODE: Color = Color::Rgb(15, 15, 14); // #0f0f0e (same as APK CodeBlock)
const BG_INLINE_CODE: Color = Color::Rgb(42, 41, 38); // #2a2926
const BORDER: Color = Color::Rgb(62, 60, 56);
const ACCENT: Color = Color::Rgb(217, 119, 87); // #d97757
const CLAUDE: Color = Color::Rgb(232, 150, 122); // #e8967a
const SKY: Color = Color::Rgb(125, 211, 252); // #7dd3fc
const TEXT_PRIMARY: Color = Color::Rgb(244, 243, 238); // #f4f3ee
const TEXT_BODY: Color = Color::Rgb(236, 235, 230); // #ecebe6
const TEXT_MUTED: Color = Color::Rgb(161, 161, 170); // zinc-400
const TEXT_DIM: Color = Color::Rgb(113, 113, 122); // zinc-500

/// Render Markdown text into styled Ratatui `Line`s with clean headings, lists,
/// blockquotes, inline formatting, and full-width fenced code blocks.
pub fn render_markdown(text: &str, indent: &str, max_width: usize) -> Vec<Line<'static>> {
    let mut out: Vec<Line<'static>> = Vec::new();
    let mut in_code_block = false;
    let mut code_lang = String::new();
    let box_width = max_width.saturating_sub(indent.chars().count() + 2).max(24);

    for raw_line in text.lines() {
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
                Span::styled("│ ", Style::default().fg(BORDER).bg(BG_CODE)),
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

        // Horizontal rule
        if is_horizontal_rule(trimmed) {
            out.push(Line::from(vec![
                Span::raw(indent.to_string()),
                Span::styled("─".repeat(box_width), Style::default().fg(BORDER)),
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
                        .fg(ACCENT)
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
                    Style::default().fg(ACCENT).add_modifier(Modifier::BOLD),
                ),
            ];
            let cont_prefix = vec![Span::raw(format!("{indent}{sub_indent}  "))];
            let body = parse_inline(item, Style::default().fg(TEXT_BODY));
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
                    Style::default().fg(ACCENT).add_modifier(Modifier::BOLD),
                ),
            ];
            let cont_prefix = vec![Span::raw(format!("{indent}{sub_indent}{cont_spaces}"))];
            let body = parse_inline(item, Style::default().fg(TEXT_BODY));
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
        let body = parse_inline(raw_line, Style::default().fg(TEXT_BODY));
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

/// Parses inline markdown: `code`, **bold**, *italic*, [label](url).
fn parse_inline(text: &str, base: Style) -> Vec<Span<'static>> {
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
            spans.push(Span::styled(
                format!(" {code} "),
                Style::default().fg(CLAUDE).bg(BG_INLINE_CODE),
            ));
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
            spans.extend(parse_inline(&bold, bold_style));
            i = end + 2;
            continue;
        }

        // Markdown link: [label](url)
        if chars[i] == '['
            && let Some(close_bracket) = (i + 1..len).find(|&j| chars[j] == ']')
            && close_bracket + 1 < len
            && chars[close_bracket + 1] == '('
            && let Some(close_paren) = (close_bracket + 2..len).find(|&j| chars[j] == ')')
        {
            flush(&mut buf, &mut spans);
            let label: String = chars[i + 1..close_bracket].iter().collect();
            spans.push(Span::styled(
                label,
                Style::default().fg(SKY).add_modifier(Modifier::UNDERLINED),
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

    // Split into styled tokens (either a whitespace run or a non-whitespace word;
    // inline-code pills with background stay atomic unless wider than `avail`).
    let mut tokens: Vec<(String, Style, bool)> = Vec::new();
    for span in body {
        let style = span.style;
        let is_code_pill = style.bg == Some(BG_INLINE_CODE);
        if is_code_pill {
            tokens.push((span.content.into_owned(), style, false));
            continue;
        }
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
                      used: &mut usize| {
        lines.push(Line::from(std::mem::take(current)));
        current.extend(cont_prefix.iter().cloned());
        *used = 0;
    };

    for (tok, style, is_ws) in tokens {
        let tlen = tok.chars().count();
        if is_ws {
            if used == 0 {
                continue; // Don't start wrapped lines with leading spaces
            }
            if used + tlen <= avail {
                current.push(Span::styled(tok, style));
                used += tlen;
            } else {
                flush_line(&mut lines, &mut current, &cont_prefix, &mut used);
            }
            continue;
        }

        if used > 0 && used + tlen > avail {
            flush_line(&mut lines, &mut current, &cont_prefix, &mut used);
        }

        if tlen <= avail {
            current.push(Span::styled(tok, style));
            used += tlen;
        } else {
            // Break overlong token cleanly across lines
            let chars: Vec<char> = tok.chars().collect();
            for chunk in chars.chunks(avail) {
                if used > 0 {
                    flush_line(&mut lines, &mut current, &cont_prefix, &mut used);
                }
                let piece: String = chunk.iter().collect();
                let plen = chunk.len();
                current.push(Span::styled(piece, style));
                used += plen;
                if used >= avail {
                    flush_line(&mut lines, &mut current, &cont_prefix, &mut used);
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
}
