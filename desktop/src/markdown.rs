use crate::icons;
use crate::theme;
use egui::text::LayoutJob;
use egui::{
    Align, Color32, CornerRadius, FontFamily, FontId, Frame, Margin, Pos2, RichText, Sense, Stroke,
    StrokeKind, TextFormat, TextWrapMode, Ui, Vec2,
};

#[derive(Debug, Clone, PartialEq)]
enum MdBlock {
    Heading {
        level: usize,
        text: String,
    },
    Paragraph(String),
    BulletItem {
        indent: usize,
        text: String,
        task: Option<bool>,
    },
    OrderedItem {
        indent: usize,
        number: String,
        text: String,
    },
    Quote(String),
    CodeBlock {
        lang: String,
        code: String,
    },
    Table {
        header: Vec<String>,
        aligns: Vec<Align>,
        rows: Vec<Vec<String>>,
    },
    Rule,
}

// ---------------------------------------------------------------------------
// Block parsing
// ---------------------------------------------------------------------------

fn is_rule(trimmed: &str) -> bool {
    let compact: String = trimmed.chars().filter(|c| !c.is_whitespace()).collect();
    compact.len() >= 3
        && (compact.chars().all(|c| c == '-')
            || compact.chars().all(|c| c == '*')
            || compact.chars().all(|c| c == '_'))
}

/// Splits a table row into trimmed cells, honouring `\|` escapes and inline code spans.
fn split_table_row(line: &str) -> Vec<String> {
    let mut s = line.trim();
    if let Some(rest) = s.strip_prefix('|') {
        s = rest;
    }
    if s.ends_with('|') && !s.ends_with("\\|") {
        s = &s[..s.len() - 1];
    }
    let mut cells = Vec::new();
    let mut cur = String::new();
    let mut in_code = false;
    let mut chars = s.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '\\' if chars.peek() == Some(&'|') => {
                cur.push('|');
                chars.next();
            }
            '`' => {
                in_code = !in_code;
                cur.push(c);
            }
            '|' if !in_code => {
                cells.push(cur.trim().to_string());
                cur.clear();
            }
            _ => cur.push(c),
        }
    }
    cells.push(cur.trim().to_string());
    cells
}

/// Parses a GFM delimiter row (`|---|:---:|--:|`) into column alignments.
fn parse_delimiter_row(line: &str) -> Option<Vec<Align>> {
    let t = line.trim();
    if !t.contains('-') || !(t.contains('|') || t.starts_with(':') || t.starts_with('-')) {
        return None;
    }
    let cells = split_table_row(t);
    let mut aligns = Vec::with_capacity(cells.len());
    for cell in cells {
        let c = cell.trim();
        if c.is_empty() {
            return None;
        }
        let left = c.starts_with(':');
        let right = c.ends_with(':');
        let dashes = c.trim_matches(':');
        if dashes.is_empty() || !dashes.chars().all(|ch| ch == '-') {
            return None;
        }
        aligns.push(match (left, right) {
            (true, true) => Align::Center,
            (false, true) => Align::Max,
            _ => Align::Min,
        });
    }
    Some(aligns)
}

fn looks_like_table_row(line: &str) -> bool {
    let t = line.trim();
    !t.is_empty() && t.contains('|')
}

/// Returns `(number, rest)` for ordered list items such as `1. foo` or `2) bar`.
fn strip_ordered_marker(trimmed: &str) -> Option<(&str, &str)> {
    let digits = trimmed.chars().take_while(|c| c.is_ascii_digit()).count();
    if digits == 0 || digits > 9 {
        return None;
    }
    let rest = &trimmed[digits..];
    let after = rest
        .strip_prefix(". ")
        .or_else(|| rest.strip_prefix(") "))?;
    Some((&trimmed[..digits], after))
}

fn parse_blocks(md: &str) -> Vec<MdBlock> {
    let lines: Vec<&str> = md.lines().collect();
    let mut blocks = Vec::new();
    let mut para_lines: Vec<&str> = Vec::new();

    let flush_para = |para_lines: &mut Vec<&str>, blocks: &mut Vec<MdBlock>| {
        if !para_lines.is_empty() {
            blocks.push(MdBlock::Paragraph(para_lines.join("\n")));
            para_lines.clear();
        }
    };

    let mut i = 0;
    while i < lines.len() {
        let line = lines[i];
        let trimmed = line.trim_start();

        // Fenced code block (``` or ~~~)
        let fence = if trimmed.starts_with("```") {
            Some("```")
        } else if trimmed.starts_with("~~~") {
            Some("~~~")
        } else {
            None
        };
        if let Some(fence) = fence {
            flush_para(&mut para_lines, &mut blocks);
            let lang = trimmed[fence.len()..].trim().to_string();
            let mut code_lines = Vec::new();
            i += 1;
            while i < lines.len() && !lines[i].trim_start().starts_with(fence) {
                code_lines.push(lines[i]);
                i += 1;
            }
            blocks.push(MdBlock::CodeBlock {
                lang,
                code: code_lines.join("\n"),
            });
            i += 1; // skip closing fence (or EOF)
            continue;
        }

        if trimmed.is_empty() {
            flush_para(&mut para_lines, &mut blocks);
            i += 1;
            continue;
        }

        // GFM table: header row followed by delimiter row
        if looks_like_table_row(trimmed)
            && i + 1 < lines.len()
            && let Some(aligns) = parse_delimiter_row(lines[i + 1])
        {
            let header = split_table_row(trimmed);
            if header.len() == aligns.len() {
                flush_para(&mut para_lines, &mut blocks);
                let mut rows = Vec::new();
                i += 2;
                while i < lines.len() && looks_like_table_row(lines[i]) {
                    rows.push(split_table_row(lines[i]));
                    i += 1;
                }
                blocks.push(MdBlock::Table {
                    header,
                    aligns,
                    rows,
                });
                continue;
            }
        }

        if is_rule(trimmed) {
            flush_para(&mut para_lines, &mut blocks);
            blocks.push(MdBlock::Rule);
            i += 1;
            continue;
        }

        let hashes = trimmed.chars().take_while(|&c| c == '#').count();
        if (1..=6).contains(&hashes) {
            let rest = &trimmed[hashes..];
            if rest.is_empty() || rest.starts_with(' ') {
                flush_para(&mut para_lines, &mut blocks);
                let text = rest.trim().trim_end_matches('#').trim_end().to_string();
                blocks.push(MdBlock::Heading {
                    level: hashes,
                    text,
                });
                i += 1;
                continue;
            }
        }

        if trimmed.starts_with('>') {
            flush_para(&mut para_lines, &mut blocks);
            let mut quote_lines = Vec::new();
            while i < lines.len() {
                let t = lines[i].trim_start();
                let Some(q) = t.strip_prefix('>') else { break };
                quote_lines.push(q.strip_prefix(' ').unwrap_or(q));
                i += 1;
            }
            blocks.push(MdBlock::Quote(quote_lines.join("\n")));
            continue;
        }

        let leading_spaces = line.len() - trimmed.len();
        if let Some(item) = trimmed
            .strip_prefix("- ")
            .or_else(|| trimmed.strip_prefix("* "))
            .or_else(|| trimmed.strip_prefix("+ "))
            .or_else(|| trimmed.strip_prefix("• "))
        {
            flush_para(&mut para_lines, &mut blocks);
            let (task, text) = if let Some(r) = item.strip_prefix("[ ] ") {
                (Some(false), r)
            } else if let Some(r) = item
                .strip_prefix("[x] ")
                .or_else(|| item.strip_prefix("[X] "))
            {
                (Some(true), r)
            } else {
                (None, item)
            };
            blocks.push(MdBlock::BulletItem {
                indent: leading_spaces / 2,
                text: text.to_string(),
                task,
            });
            i += 1;
            continue;
        }

        if let Some((number, text)) = strip_ordered_marker(trimmed) {
            flush_para(&mut para_lines, &mut blocks);
            blocks.push(MdBlock::OrderedItem {
                indent: leading_spaces / 2,
                number: number.to_string(),
                text: text.to_string(),
            });
            i += 1;
            continue;
        }

        para_lines.push(line);
        i += 1;
    }

    flush_para(&mut para_lines, &mut blocks);
    blocks
}

// ---------------------------------------------------------------------------
// Inline parsing
// ---------------------------------------------------------------------------

#[derive(Clone, Copy)]
struct InlineStyle {
    size: f32,
    color: Color32,
    bold: bool,
    italic: bool,
    strike: bool,
}

impl InlineStyle {
    fn format(&self) -> TextFormat {
        let family = match (self.bold, self.italic) {
            (true, _) => theme::bold_family(),
            (false, true) => theme::italic_family(),
            _ => FontFamily::Proportional,
        };
        TextFormat {
            font_id: FontId::new(self.size, family),
            color: if self.bold {
                theme::TEXT_PRIMARY
            } else {
                self.color
            },
            italics: self.italic && self.bold,
            strikethrough: if self.strike {
                Stroke::new(1.0_f32, self.color)
            } else {
                Stroke::NONE
            },
            ..Default::default()
        }
    }
}

/// Inline `code`: a quiet chip — subtle background, soft text, slim padding
/// (the padding uses a small proportional space so it is narrower than a monospace one).
fn append_inline_code(job: &mut LayoutJob, code: &str, base_size: f32) {
    let pad = TextFormat {
        font_id: FontId::new(base_size * 0.5, FontFamily::Proportional),
        background: theme::BG_INLINE_CODE,
        valign: Align::Center,
        ..Default::default()
    };
    job.append(" ", 0.0, pad.clone());
    job.append(
        code,
        0.0,
        TextFormat {
            font_id: FontId::new(base_size - 1.5, FontFamily::Monospace),
            color: theme::TEXT_INLINE_CODE,
            background: theme::BG_INLINE_CODE,
            valign: Align::Center,
            ..Default::default()
        },
    );
    job.append(" ", 0.0, pad);
}

fn find_seq(chars: &[char], from: usize, seq: &[char]) -> Option<usize> {
    if seq.is_empty() || chars.len() < seq.len() {
        return None;
    }
    (from..=chars.len() - seq.len()).find(|&j| chars[j..j + seq.len()] == *seq)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MarkdownAction {
    CopyCode(String),
    OpenLink(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct LinkSpan {
    start_char: usize,
    end_char: usize,
    url: String,
}

fn link_at_char_index(links: &[LinkSpan], idx: usize) -> Option<&str> {
    links
        .iter()
        .find(|span| idx >= span.start_char && idx < span.end_char)
        .map(|span| span.url.as_str())
}

fn find_link_close_paren(chars: &[char], start: usize) -> Option<usize> {
    let mut depth = 1usize;
    let mut in_angle = false;
    let mut i = start;
    while i < chars.len() {
        let ch = chars[i];
        if i == start && ch == '<' {
            in_angle = true;
            i += 1;
            continue;
        }
        if in_angle {
            if ch == '>' {
                in_angle = false;
            }
            i += 1;
            continue;
        }
        match ch {
            '(' => depth += 1,
            ')' => {
                depth -= 1;
                if depth == 0 {
                    return Some(i);
                }
            }
            _ => {}
        }
        i += 1;
    }
    None
}

pub(crate) fn try_match_autolink(chars: &[char], start: usize) -> Option<usize> {
    const SCHEMES: [&str; 4] = ["obsidian://", "https://", "http://", "file://"];
    if start > 0 && chars[start - 1].is_alphanumeric() {
        return None;
    }
    let matched_len = SCHEMES.iter().find_map(|scheme| {
        let s_len = scheme.len();
        if start + s_len <= chars.len()
            && scheme
                .chars()
                .zip(&chars[start..start + s_len])
                .all(|(a, b)| a == b.to_ascii_lowercase())
        {
            Some(s_len)
        } else {
            None
        }
    })?;
    let mut end = start + matched_len;
    while end < chars.len() {
        let ch = chars[end];
        if ch.is_whitespace() || matches!(ch, '<' | '>' | '"' | '`') {
            break;
        }
        end += 1;
    }
    while end > start + matched_len {
        let slice = &chars[start..end];
        let last = chars[end - 1];
        let unbalanced = |open: char| {
            slice.iter().filter(|&&c| c == last).count()
                > slice.iter().filter(|&&c| c == open).count()
        };
        let drop = match last {
            '.' | ',' | ';' | ':' | '!' | '?' | '\'' | '*' => true,
            ')' => unbalanced('('),
            ']' => unbalanced('['),
            '}' => unbalanced('{'),
            _ => false,
        };
        if !drop {
            break;
        }
        end -= 1;
    }
    if end > start + matched_len {
        Some(end)
    } else {
        None
    }
}

fn append_inline(
    job: &mut LayoutJob,
    chars: &[char],
    style: InlineStyle,
    links: &mut Vec<LinkSpan>,
) {
    let len = chars.len();
    let mut i = 0;
    let mut buf = String::new();

    let flush = |job: &mut LayoutJob, buf: &mut String| {
        if !buf.is_empty() {
            job.append(buf, 0.0, style.format());
            buf.clear();
        }
    };

    while i < len {
        let c = chars[i];

        // Backslash escapes: \* \_ \` \| etc.
        if c == '\\' && i + 1 < len && chars[i + 1].is_ascii_punctuation() {
            buf.push(chars[i + 1]);
            i += 2;
            continue;
        }

        // Inline code `...`
        if c == '`'
            && let Some(end) = (i + 1..len).find(|&j| chars[j] == '`')
        {
            flush(job, &mut buf);
            let code: String = chars[i + 1..end].iter().collect();
            append_inline_code(job, &code, style.size);
            i = end + 1;
            continue;
        }

        // Bold **...** / __...__
        if i + 1 < len && (c == '*' || c == '_') && chars[i + 1] == c {
            let marker = [c, c];
            if let Some(end) = find_seq(chars, i + 2, &marker)
                && end > i + 2
            {
                flush(job, &mut buf);
                append_inline(
                    job,
                    &chars[i + 2..end],
                    InlineStyle {
                        bold: true,
                        ..style
                    },
                    links,
                );
                i = end + 2;
                continue;
            }
        }

        // Strikethrough ~~...~~
        if i + 1 < len
            && c == '~'
            && chars[i + 1] == '~'
            && let Some(end) = find_seq(chars, i + 2, &['~', '~'])
            && end > i + 2
        {
            flush(job, &mut buf);
            append_inline(
                job,
                &chars[i + 2..end],
                InlineStyle {
                    strike: true,
                    ..style
                },
                links,
            );
            i = end + 2;
            continue;
        }

        // Italic *...* (and _..._ only at word boundaries)
        if (c == '*' || c == '_')
            && i + 1 < len
            && !chars[i + 1].is_whitespace()
            && (c == '*' || i == 0 || !chars[i - 1].is_alphanumeric())
        {
            let end = (i + 1..len).find(|&j| {
                chars[j] == c
                    && !chars[j - 1].is_whitespace()
                    && (j + 1 >= len || chars[j + 1] != c)
                    && (c == '*' || j + 1 >= len || !chars[j + 1].is_alphanumeric())
            });
            if let Some(end) = end
                && end > i + 1
            {
                flush(job, &mut buf);
                append_inline(
                    job,
                    &chars[i + 1..end],
                    InlineStyle {
                        italic: true,
                        ..style
                    },
                    links,
                );
                i = end + 1;
                continue;
            }
        }

        // Markdown link [label](url) -> show label in accent color and record span
        if c == '['
            && let Some(close_bracket) = (i + 1..len).find(|&j| chars[j] == ']')
            && close_bracket + 1 < len
            && chars[close_bracket + 1] == '('
            && let Some(close_paren) = find_link_close_paren(chars, close_bracket + 2)
        {
            flush(job, &mut buf);
            let label: String = chars[i + 1..close_bracket].iter().collect();
            let raw_url: String = chars[close_bracket + 2..close_paren].iter().collect();
            let trimmed_url = raw_url.trim();
            let url = trimmed_url
                .strip_prefix('<')
                .and_then(|s| s.strip_suffix('>'))
                .unwrap_or(trimmed_url)
                .trim()
                .to_string();
            let mut fmt = style.format();
            fmt.color = theme::TEXT_ACCENT;
            fmt.underline = Stroke::new(1.0_f32, theme::TEXT_ACCENT);
            let start_char = job.text.chars().count();
            job.append(&label, 0.0, fmt);
            let end_char = job.text.chars().count();
            if end_char > start_char && !url.is_empty() {
                links.push(LinkSpan {
                    start_char,
                    end_char,
                    url,
                });
            }
            i = close_paren + 1;
            continue;
        }

        // Bare autolink (obsidian://, https://, http://, file://)
        if let Some(end) = try_match_autolink(chars, i) {
            flush(job, &mut buf);
            let url: String = chars[i..end].iter().collect();
            let mut fmt = style.format();
            fmt.color = theme::TEXT_ACCENT;
            fmt.underline = Stroke::new(1.0_f32, theme::TEXT_ACCENT);
            let start_char = job.text.chars().count();
            job.append(&url, 0.0, fmt);
            let end_char = job.text.chars().count();
            if end_char > start_char {
                links.push(LinkSpan {
                    start_char,
                    end_char,
                    url,
                });
            }
            i = end;
            continue;
        }

        buf.push(c);
        i += 1;
    }

    flush(job, &mut buf);
}

fn build_inline_job_styled(
    text: &str,
    base_size: f32,
    base_color: Color32,
    bold: bool,
) -> (LayoutJob, Vec<LinkSpan>) {
    let mut job = LayoutJob::default();
    let mut links = Vec::new();
    let chars: Vec<char> = text.chars().collect();
    append_inline(
        &mut job,
        &chars,
        InlineStyle {
            size: base_size,
            color: base_color,
            bold,
            italic: false,
            strike: false,
        },
        &mut links,
    );
    (job, links)
}

fn build_inline_job(text: &str, base_size: f32, base_color: Color32) -> (LayoutJob, Vec<LinkSpan>) {
    build_inline_job_styled(text, base_size, base_color, false)
}

/// Lays out `text` literally (no markdown), underlining bare URLs in the text color.
fn build_linkified_job(text: &str, font: FontId, color: Color32) -> (LayoutJob, Vec<LinkSpan>) {
    let plain = TextFormat {
        font_id: font,
        color,
        ..Default::default()
    };
    let link = TextFormat {
        underline: Stroke::new(1.0_f32, color),
        ..plain.clone()
    };
    let chars: Vec<char> = text.chars().collect();
    let mut job = LayoutJob::default();
    let mut links = Vec::new();
    let (mut plain_from, mut i) = (0, 0);
    while i < chars.len() {
        let Some(end) = try_match_autolink(&chars, i) else {
            i += 1;
            continue;
        };
        if plain_from < i {
            let before: String = chars[plain_from..i].iter().collect();
            job.append(&before, 0.0, plain.clone());
        }
        let url: String = chars[i..end].iter().collect();
        job.append(&url, 0.0, link.clone());
        links.push(LinkSpan {
            start_char: i,
            end_char: end,
            url,
        });
        plain_from = end;
        i = end;
    }
    if plain_from < chars.len() || chars.is_empty() {
        let rest: String = chars[plain_from..].iter().collect();
        job.append(&rest, 0.0, plain);
    }
    (job, links)
}

/// Selectable plain-text label with clickable URLs; returns the clicked URL.
/// Wrapping follows the surrounding `Ui`, like a plain `egui::Label`.
pub fn linkified_label(ui: &mut Ui, text: &str, font: FontId, color: Color32) -> Option<String> {
    linkified_label_response(ui, text, font, color).1
}

/// Like [`linkified_label`], also returning the label's response so a clickable parent can
/// union it into its own (the label sits on top and receives the pointer).
pub fn linkified_label_response(
    ui: &mut Ui,
    text: &str,
    font: FontId,
    color: Color32,
) -> (egui::Response, Option<String>) {
    let (job, links) = build_linkified_job(text, font, color);
    let wrap_mode = ui.wrap_mode();
    render_inline_label(ui, job, &links, wrap_mode)
}

fn render_inline_label(
    ui: &mut Ui,
    mut job: LayoutJob,
    links: &[LinkSpan],
    wrap_mode: TextWrapMode,
) -> (egui::Response, Option<String>) {
    if links.is_empty() {
        let resp = ui.add(egui::Label::new(job).wrap_mode(wrap_mode).selectable(true));
        return (resp, None);
    }
    job.wrap.max_width = match wrap_mode {
        TextWrapMode::Extend => f32::INFINITY,
        TextWrapMode::Wrap | TextWrapMode::Truncate => ui.available_width().max(1.0),
    };
    let galley = ui.fonts(|f| f.layout_job(job));
    // Click opens links, drag selects the text like any other paragraph.
    let (rect, resp) = ui.allocate_exact_size(galley.size(), Sense::click_and_drag());
    egui::text_selection::LabelSelectionState::label_text_selection(
        ui,
        &resp,
        rect.min,
        galley.clone(),
        theme::TEXT_BODY,
        egui::Stroke::NONE,
    );

    let link_at = |pos: Pos2| {
        let local = pos - rect.min;
        let idx = galley.cursor_from_pos(local).ccursor.index;
        link_at_char_index(links, idx)
    };

    let hovered_url = resp.hover_pos().and_then(link_at);
    let clicked_url = if resp.clicked() {
        resp.interact_pointer_pos()
            .or_else(|| resp.hover_pos())
            .and_then(link_at)
            .map(str::to_string)
    } else {
        None
    };

    let resp = match hovered_url {
        Some(url) => {
            ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
            resp.on_hover_text(url)
        }
        None => resp,
    };

    (resp, clicked_url)
}

// ---------------------------------------------------------------------------
// Table rendering
// ---------------------------------------------------------------------------

/// Distributes `avail` width across columns: narrow columns keep their natural width,
/// wide ones share what remains (never below `min_w`).
fn fit_column_widths(natural: &[f32], avail: f32, min_w: f32) -> Vec<f32> {
    let total: f32 = natural.iter().sum();
    if total <= avail {
        return natural.to_vec();
    }
    let mut widths = vec![0.0_f32; natural.len()];
    let mut open: Vec<usize> = (0..natural.len()).collect();
    let mut remaining = avail;
    loop {
        if open.is_empty() {
            break;
        }
        let share = remaining / open.len() as f32;
        let (fixed, rest): (Vec<usize>, Vec<usize>) =
            open.iter().partition(|&&c| natural[c] <= share);
        if fixed.is_empty() {
            for &c in &rest {
                widths[c] = share.max(min_w).min(natural[c]);
            }
            break;
        }
        for &c in &fixed {
            widths[c] = natural[c];
            remaining -= natural[c];
        }
        open = rest;
    }
    widths
}

fn render_table(
    ui: &mut Ui,
    header: &[String],
    aligns: &[Align],
    rows: &[Vec<String>],
) -> Option<String> {
    const PAD_X: f32 = 10.0;
    const PAD_Y: f32 = 6.0;
    const FONT: f32 = 13.5;
    let radius: u8 = theme::RADIUS_BOX;

    let ncols = rows
        .iter()
        .map(|r| r.len())
        .chain([header.len()])
        .max()
        .unwrap_or(0);
    if ncols == 0 {
        return None;
    }

    let cell_job = |text: &str, is_header: bool, wrap: f32| {
        let (mut job, links) = if is_header {
            build_inline_job_styled(text, FONT, theme::TEXT_PRIMARY, true)
        } else {
            build_inline_job(text, FONT, theme::TEXT_BODY)
        };
        job.wrap.max_width = wrap;
        (job, links)
    };

    let all_rows: Vec<(&[String], bool)> = std::iter::once((header, true))
        .chain(rows.iter().map(|r| (r.as_slice(), false)))
        .collect();

    // Natural (unwrapped) widths per column
    let mut natural = vec![2.0 * PAD_X; ncols];
    for (cells, is_header) in &all_rows {
        for (c, nat) in natural.iter_mut().enumerate() {
            let text = cells.get(c).map(String::as_str).unwrap_or("");
            let (job, _) = cell_job(text, *is_header, f32::INFINITY);
            let galley = ui.fonts(|f| f.layout_job(job));
            *nat = nat.max(galley.size().x.ceil() + 2.0 * PAD_X);
        }
    }

    let avail = ui.available_width().max(100.0);
    let widths = fit_column_widths(&natural, avail, 70.0);
    let table_w: f32 = widths.iter().sum();
    let mut clicked_link: Option<String> = None;

    ui.add_space(4.0);
    egui::ScrollArea::horizontal()
        .id_salt(ui.next_auto_id())
        .show(ui, |ui| {
            ui.spacing_mut().item_spacing.y = 0.0;
            let mut top: Option<Pos2> = None;
            let mut bottom = 0.0_f32;
            let n_rows = all_rows.len();

            for (r, (cells, is_header)) in all_rows.iter().enumerate() {
                let galleys: Vec<_> = (0..ncols)
                    .map(|c| {
                        let text = cells.get(c).map(String::as_str).unwrap_or("");
                        let wrap = (widths[c] - 2.0 * PAD_X).max(10.0);
                        let (job, links) = cell_job(text, *is_header, wrap);
                        let galley = ui.fonts(|f| f.layout_job(job));
                        (galley, links)
                    })
                    .collect();
                let row_h =
                    galleys.iter().map(|(g, _)| g.size().y).fold(0.0, f32::max) + 2.0 * PAD_Y;
                let (rect, _) = ui.allocate_exact_size(Vec2::new(table_w, row_h), Sense::hover());
                let painter = ui.painter().clone();
                top.get_or_insert(rect.min);
                bottom = rect.max.y;

                let is_last = r + 1 == n_rows;
                let bg = if *is_header {
                    Some(theme::BG_ELEVATED)
                } else if r % 2 == 0 {
                    Some(theme::BG_SUBTLE)
                } else {
                    None
                };
                if let Some(bg) = bg {
                    let cr = if *is_header {
                        CornerRadius {
                            nw: radius,
                            ne: radius,
                            sw: 0,
                            se: 0,
                        }
                    } else if is_last {
                        CornerRadius {
                            nw: 0,
                            ne: 0,
                            sw: radius,
                            se: radius,
                        }
                    } else {
                        CornerRadius::ZERO
                    };
                    painter.rect_filled(rect, cr, bg);
                }

                let mut x = rect.min.x;
                for (c, (galley, links)) in galleys.into_iter().enumerate() {
                    let w = widths[c];
                    let align = aligns.get(c).copied().unwrap_or(Align::Min);
                    let gx = match align {
                        Align::Min => x + PAD_X,
                        Align::Center => x + (w - galley.size().x) / 2.0,
                        Align::Max => x + w - PAD_X - galley.size().x,
                    };
                    let origin = Pos2::new(gx, rect.min.y + PAD_Y);
                    if !links.is_empty() {
                        let cell_rect = egui::Rect::from_min_size(origin, galley.size());
                        let cell_id = ui.id().with(("md_table_link", r, c));
                        let resp = ui.interact(cell_rect, cell_id, Sense::click());
                        let link_at = |pos: Pos2| {
                            let local = pos - origin;
                            let idx = galley.cursor_from_pos(local).ccursor.index;
                            link_at_char_index(&links, idx)
                        };
                        if let Some(url) = resp.hover_pos().and_then(link_at) {
                            ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
                            resp.clone().on_hover_text(url);
                        }
                        if resp.clicked()
                            && let Some(url) = resp
                                .interact_pointer_pos()
                                .or_else(|| resp.hover_pos())
                                .and_then(link_at)
                        {
                            clicked_link = Some(url.to_string());
                        }
                    }
                    painter.galley(origin, galley, theme::TEXT_BODY);
                    if c > 0 {
                        painter.vline(x, rect.y_range(), Stroke::new(1.0_f32, theme::BORDER));
                    }
                    x += w;
                }

                if !is_last {
                    let color = if *is_header {
                        theme::BORDER_STRONG
                    } else {
                        theme::BORDER
                    };
                    painter.hline(rect.x_range(), rect.max.y, Stroke::new(1.0_f32, color));
                }
            }

            if let Some(top) = top {
                let outer = egui::Rect::from_min_max(top, Pos2::new(top.x + table_w, bottom));
                ui.painter().rect_stroke(
                    outer,
                    CornerRadius::same(radius),
                    Stroke::new(1.0_f32, theme::BORDER_STRONG),
                    StrokeKind::Inside,
                );
            }
        });
    ui.add_space(4.0);
    clicked_link
}

// ---------------------------------------------------------------------------
// Public entry point
// ---------------------------------------------------------------------------

/// Renders markdown inside an `egui::Ui`. Returns an action if the user clicked Copy or a link.
pub fn render_markdown(ui: &mut Ui, md: &str) -> Option<MarkdownAction> {
    let mut action: Option<MarkdownAction> = None;
    let blocks = parse_blocks(md);

    for block in blocks {
        match block {
            MdBlock::Heading { level, text } => {
                ui.add_space(4.0);
                let size = match level {
                    1 => 18.0,
                    2 => 16.0,
                    3 => 14.5,
                    _ => 14.0,
                };
                let color = if level <= 2 {
                    theme::TEXT_ACCENT
                } else {
                    theme::TEXT_PRIMARY
                };
                let (mut job, links) = build_inline_job_styled(&text, size, color, true);
                if level <= 2 {
                    for section in &mut job.sections {
                        section.format.color = color;
                    }
                }
                if let Some(url) = render_inline_label(ui, job, &links, TextWrapMode::Wrap).1 {
                    action = Some(MarkdownAction::OpenLink(url));
                }
            }
            MdBlock::Paragraph(text) => {
                let (job, links) = build_inline_job(&text, 14.0, theme::TEXT_BODY);
                if let Some(url) = render_inline_label(ui, job, &links, TextWrapMode::Wrap).1 {
                    action = Some(MarkdownAction::OpenLink(url));
                }
            }
            MdBlock::BulletItem { indent, text, task } => {
                ui.horizontal_top(|ui| {
                    ui.add_space((indent as f32) * 14.0 + 4.0);
                    match task {
                        Some(true) => ui.label(RichText::new("☑").color(theme::EMERALD)),
                        Some(false) => ui.label(RichText::new("☐").color(theme::TEXT_MUTED)),
                        None => {
                            let bullet = if indent == 0 { "•" } else { "◦" };
                            ui.label(RichText::new(bullet).size(14.0).color(theme::TEXT_MUTED))
                        }
                    };
                    ui.add_space(6.0);
                    let (job, links) = build_inline_job(&text, 14.0, theme::TEXT_BODY);
                    if let Some(url) = render_inline_label(ui, job, &links, TextWrapMode::Wrap).1 {
                        action = Some(MarkdownAction::OpenLink(url));
                    }
                });
            }
            MdBlock::OrderedItem {
                indent,
                number,
                text,
            } => {
                ui.horizontal_top(|ui| {
                    ui.add_space((indent as f32) * 14.0 + 4.0);
                    ui.label(
                        RichText::new(format!("{number}."))
                            .size(14.0)
                            .color(theme::TEXT_MUTED),
                    );
                    ui.add_space(6.0);
                    let (job, links) = build_inline_job(&text, 14.0, theme::TEXT_BODY);
                    if let Some(url) = render_inline_label(ui, job, &links, TextWrapMode::Wrap).1 {
                        action = Some(MarkdownAction::OpenLink(url));
                    }
                });
            }
            MdBlock::Quote(text) => {
                Frame::new()
                    .fill(theme::BG_SURFACE)
                    .stroke(Stroke::new(1.0_f32, theme::BORDER))
                    .corner_radius(CornerRadius::same(theme::RADIUS_CARD))
                    .inner_margin(Margin::symmetric(10, 6))
                    .show(ui, |ui| {
                        ui.set_max_width(ui.available_width());
                        let (job, links) = build_inline_job(&text, 13.5, theme::TEXT_MUTED);
                        if let Some(url) =
                            render_inline_label(ui, job, &links, TextWrapMode::Wrap).1
                        {
                            action = Some(MarkdownAction::OpenLink(url));
                        }
                    });
            }
            MdBlock::Table {
                header,
                aligns,
                rows,
            } => {
                if let Some(url) = render_table(ui, &header, &aligns, &rows) {
                    action = Some(MarkdownAction::OpenLink(url));
                }
            }
            MdBlock::Rule => {
                ui.add_space(4.0);
                ui.separator();
                ui.add_space(4.0);
            }
            MdBlock::CodeBlock { lang, code } => {
                ui.add_space(4.0);
                let max_w = ui.available_width();
                Frame::new()
                    .fill(theme::BG_CODE)
                    .stroke(Stroke::new(1.0_f32, theme::BORDER))
                    .corner_radius(CornerRadius::same(theme::RADIUS_BOX))
                    .show(ui, |ui| {
                        ui.set_max_width(max_w);
                        // Header bar (language + Copy button with vector icon)
                        Frame::new()
                            .fill(theme::BG_CODE_HEADER)
                            .corner_radius(CornerRadius {
                                nw: theme::RADIUS_BOX,
                                ne: theme::RADIUS_BOX,
                                sw: 0,
                                se: 0,
                            })
                            .inner_margin(Margin::symmetric(12, 6))
                            .show(ui, |ui| {
                                ui.horizontal(|ui| {
                                    let label = if lang.is_empty() {
                                        "code"
                                    } else {
                                        lang.as_str()
                                    };
                                    ui.label(
                                        RichText::new(label)
                                            .monospace()
                                            .size(11.5)
                                            .color(theme::TEXT_MUTED),
                                    );
                                    ui.with_layout(
                                        egui::Layout::right_to_left(egui::Align::Center),
                                        |ui| {
                                            if icons::icon_button(
                                                ui,
                                                22.0,
                                                theme::BG_ELEVATED,
                                                "Copy code",
                                                icons::paint_copy,
                                                theme::TEXT_MUTED,
                                                theme::TEXT_PRIMARY,
                                            )
                                            .clicked()
                                            {
                                                action =
                                                    Some(MarkdownAction::CopyCode(code.clone()));
                                            }
                                        },
                                    );
                                });
                            });

                        Frame::new()
                            .inner_margin(Margin::symmetric(14, 10))
                            .show(ui, |ui| {
                                egui::ScrollArea::horizontal()
                                    .id_salt(ui.next_auto_id())
                                    .show(ui, |ui| {
                                        if let Some(url) = linkified_label(
                                            ui,
                                            &code,
                                            FontId::monospace(12.5),
                                            theme::TEXT_PRIMARY,
                                        ) {
                                            action = Some(MarkdownAction::OpenLink(url));
                                        }
                                    });
                            });
                    });
                ui.add_space(4.0);
            }
        }
    }

    action
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_gfm_table() {
        let md = "Intro.\n\n| Fonte | Attività | Periodo |\n|---|:---:|--:|\n| Archivio | 588 | 2018 |\n| API | 20 | dic |\n\nFine.";
        let blocks = parse_blocks(md);
        assert_eq!(blocks.len(), 3);
        match &blocks[1] {
            MdBlock::Table {
                header,
                aligns,
                rows,
            } => {
                assert_eq!(header, &["Fonte", "Attività", "Periodo"]);
                assert_eq!(aligns, &[Align::Min, Align::Center, Align::Max]);
                assert_eq!(rows.len(), 2);
                assert_eq!(rows[0], ["Archivio", "588", "2018"]);
            }
            other => panic!("expected table, got {other:?}"),
        }
    }

    #[test]
    fn table_directly_after_paragraph() {
        let blocks = parse_blocks("Testo\n| a | b |\n|---|---|\n| 1 | 2 |");
        assert!(matches!(blocks[0], MdBlock::Paragraph(_)));
        assert!(matches!(blocks[1], MdBlock::Table { .. }));
    }

    #[test]
    fn pipe_text_without_delimiter_is_paragraph() {
        let blocks = parse_blocks("a | b\nc | d");
        assert_eq!(blocks, vec![MdBlock::Paragraph("a | b\nc | d".into())]);
    }

    #[test]
    fn escaped_pipe_and_code_in_cells() {
        assert_eq!(
            split_table_row("| a \\| b | `x|y` |"),
            vec!["a | b", "`x|y`"]
        );
    }

    #[test]
    fn ordered_lists_headings_and_rules() {
        let blocks = parse_blocks("#### Titolo\n1. uno\n2) due\n- [x] fatto\n---");
        assert_eq!(
            blocks[0],
            MdBlock::Heading {
                level: 4,
                text: "Titolo".into()
            }
        );
        assert!(matches!(&blocks[1], MdBlock::OrderedItem { number, .. } if number == "1"));
        assert!(matches!(&blocks[2], MdBlock::OrderedItem { number, .. } if number == "2"));
        assert!(matches!(
            &blocks[3],
            MdBlock::BulletItem {
                task: Some(true),
                ..
            }
        ));
        assert_eq!(blocks[4], MdBlock::Rule);
    }

    #[test]
    fn column_fitting() {
        assert_eq!(
            fit_column_widths(&[50.0, 60.0], 500.0, 70.0),
            vec![50.0, 60.0]
        );
        let w = fit_column_widths(&[50.0, 400.0, 400.0], 450.0, 70.0);
        assert_eq!(w[0], 50.0);
        assert!((w[1] - 200.0).abs() < 0.01 && (w[2] - 200.0).abs() < 0.01);
    }

    #[test]
    fn markdown_links_track_char_ranges_with_multibyte_utf8() {
        let text = "Perch\u{e8} \u{2014} \u{1f680} vedi [la nota](obsidian://open?vault=Obsidian%20Vault&file=plan.md) e [file](file:///home/user/plan.md).";
        let (job, links) = build_inline_job(text, 14.0, theme::TEXT_BODY);
        assert_eq!(links.len(), 2);

        let chars: Vec<char> = job.text.chars().collect();
        let label1: String = chars[links[0].start_char..links[0].end_char]
            .iter()
            .collect();
        let label2: String = chars[links[1].start_char..links[1].end_char]
            .iter()
            .collect();
        assert_eq!(label1, "la nota");
        assert_eq!(
            links[0].url,
            "obsidian://open?vault=Obsidian%20Vault&file=plan.md"
        );
        assert_eq!(label2, "file");
        assert_eq!(links[1].url, "file:///home/user/plan.md");

        assert_eq!(
            link_at_char_index(&links, links[0].start_char),
            Some("obsidian://open?vault=Obsidian%20Vault&file=plan.md")
        );
        assert_eq!(
            link_at_char_index(&links, links[0].end_char - 1),
            Some("obsidian://open?vault=Obsidian%20Vault&file=plan.md")
        );
        assert_eq!(link_at_char_index(&links, links[0].end_char), None);
        assert_eq!(link_at_char_index(&links, 0), None);
    }

    #[test]
    fn bare_autolinks_strip_trailing_punctuation() {
        let text = "Apri obsidian://open?vault=Obsidian%20Vault&file=test.md, poi (https://example.com/path?a=1) e https://en.wikipedia.org/wiki/Foo_(bar).";
        let (job, links) = build_inline_job(text, 14.0, theme::TEXT_BODY);
        assert_eq!(links.len(), 3);

        let chars: Vec<char> = job.text.chars().collect();
        let rendered0: String = chars[links[0].start_char..links[0].end_char]
            .iter()
            .collect();
        let rendered1: String = chars[links[1].start_char..links[1].end_char]
            .iter()
            .collect();
        let rendered2: String = chars[links[2].start_char..links[2].end_char]
            .iter()
            .collect();
        assert_eq!(
            rendered0,
            "obsidian://open?vault=Obsidian%20Vault&file=test.md"
        );
        assert_eq!(links[0].url, rendered0);
        assert_eq!(rendered1, "https://example.com/path?a=1");
        assert_eq!(links[1].url, rendered1);
        assert_eq!(rendered2, "https://en.wikipedia.org/wiki/Foo_(bar)");
        assert_eq!(links[2].url, rendered2);
    }

    #[test]
    fn inline_code_skips_autolinks() {
        let text = "Usa `obsidian://open?file=ignored.md` oppure https://example.com!";
        let (_, links) = build_inline_job(text, 14.0, theme::TEXT_BODY);
        assert_eq!(links.len(), 1);
        assert_eq!(links[0].url, "https://example.com");
    }

    #[test]
    fn markdown_links_support_balanced_parens_and_angle_brackets() {
        let text = "Vedi [Foo](https://en.wikipedia.org/wiki/Foo_(bar)) e [plan](<my plan.md>).";
        let (job, links) = build_inline_job(text, 14.0, theme::TEXT_BODY);
        assert_eq!(links.len(), 2);

        let chars: Vec<char> = job.text.chars().collect();
        let label0: String = chars[links[0].start_char..links[0].end_char]
            .iter()
            .collect();
        let label1: String = chars[links[1].start_char..links[1].end_char]
            .iter()
            .collect();
        assert_eq!(label0, "Foo");
        assert_eq!(links[0].url, "https://en.wikipedia.org/wiki/Foo_(bar)");
        assert_eq!(label1, "plan");
        assert_eq!(links[1].url, "my plan.md");
    }

    #[test]
    fn linkified_job_keeps_literal_text_and_color() {
        let text = "**è** [a](https://a.dev/x), then\nobsidian://open?file=b.";
        let (job, links) =
            build_linkified_job(text, FontId::proportional(14.0), theme::TEXT_PRIMARY);
        assert_eq!(job.text, text);
        let urls: Vec<&str> = links.iter().map(|l| l.url.as_str()).collect();
        assert_eq!(urls, ["https://a.dev/x", "obsidian://open?file=b"]);
        let chars: Vec<char> = text.chars().collect();
        for link in &links {
            let span: String = chars[link.start_char..link.end_char].iter().collect();
            assert_eq!(span, link.url);
        }
        assert!(
            job.sections
                .iter()
                .all(|s| s.format.color == theme::TEXT_PRIMARY)
        );
    }

    #[test]
    fn autolink_trailing_punctuation_matches_tui() {
        let url = |text: &str| {
            let chars: Vec<char> = text.chars().collect();
            try_match_autolink(&chars, 0).map(|end| chars[..end].iter().collect::<String>())
        };
        assert_eq!(url("http://a.dev/x'*").as_deref(), Some("http://a.dev/x"));
        assert_eq!(url("http://a.dev/x]}).").as_deref(), Some("http://a.dev/x"));
        assert_eq!(
            url("http://a.dev/[1]{2}").as_deref(),
            Some("http://a.dev/[1]{2}")
        );
    }

    const BUBBLE_URL: &str = "https://example.com/a/long/path";

    /// Replays a press and release on a link inside a bubble that senses clicks underneath
    /// its label, as user messages do. Returns the opened URL and whether the bubble got a
    /// secondary click.
    fn click_bubble(
        press: Pos2,
        release: Pos2,
        button: egui::PointerButton,
        modifiers: egui::Modifiers,
    ) -> (Option<String>, bool) {
        let ctx = egui::Context::default();
        let event = |pos, pressed| egui::Event::PointerButton {
            pos,
            button,
            pressed,
            modifiers,
        };
        let frames = [
            // Extra hover frames let the URL tooltip finish sizing and move off the pointer.
            vec![egui::Event::PointerMoved(press)],
            vec![],
            vec![],
            vec![],
            vec![event(press, true)],
            vec![egui::Event::PointerMoved(release)],
            vec![event(release, false)],
        ];
        let (mut clicked, mut menu) = (None, false);
        for events in frames {
            let input = egui::RawInput {
                screen_rect: Some(egui::Rect::from_min_size(
                    Pos2::ZERO,
                    egui::vec2(600.0, 400.0),
                )),
                events,
                modifiers,
                ..Default::default()
            };
            let _ = ctx.run(input, |ctx| {
                egui::CentralPanel::default().show(ctx, |ui| {
                    let sense = egui::UiBuilder::new().sense(Sense::click());
                    let mut label = None;
                    let bubble = ui.scope_builder(sense, |ui| {
                        Frame::new().inner_margin(10).show(ui, |ui| {
                            let (resp, url) = linkified_label_response(
                                ui,
                                BUBBLE_URL,
                                FontId::proportional(14.0),
                                theme::TEXT_PRIMARY,
                            );
                            label = Some(resp);
                            clicked = clicked.take().or(url);
                        });
                    });
                    let response = bubble.response.union(label.expect("label drawn"));
                    menu |= response.secondary_clicked();
                });
            });
        }
        (clicked, menu)
    }

    #[test]
    fn plain_and_ctrl_click_open_link_inside_clickable_bubble() {
        let on_link = Pos2::new(40.0, 25.0);
        for modifiers in [egui::Modifiers::NONE, egui::Modifiers::COMMAND] {
            let (url, _) = click_bubble(on_link, on_link, egui::PointerButton::Primary, modifiers);
            assert_eq!(url.as_deref(), Some(BUBBLE_URL));
        }
    }

    #[test]
    fn press_outside_link_and_release_inside_does_not_open() {
        let (url, _) = click_bubble(
            Pos2::new(400.0, 200.0),
            Pos2::new(40.0, 25.0),
            egui::PointerButton::Primary,
            egui::Modifiers::NONE,
        );
        assert_eq!(url, None);
    }

    #[test]
    fn secondary_click_on_link_or_padding_reaches_the_bubble_menu() {
        for pos in [Pos2::new(40.0, 25.0), Pos2::new(12.0, 12.0)] {
            let (url, menu) = click_bubble(
                pos,
                pos,
                egui::PointerButton::Secondary,
                egui::Modifiers::NONE,
            );
            assert!(menu, "no context click at {pos:?}");
            assert_eq!(url, None);
        }
    }
}
