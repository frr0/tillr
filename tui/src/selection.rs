//! In-app text selection over the chat transcript, in content coordinates.

use crate::links::find_urls;
use crate::markdown::link_tag_id;
use crate::theme;
use ratatui::buffer::Buffer;
use ratatui::layout::Rect;
use ratatui::style::{Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{Paragraph, Widget, Wrap};
use std::cell::OnceCell;
use std::ops::Range;
use unicode_width::UnicodeWidthStr;

const SOFT_SPACE: Modifier = Modifier::HIDDEN;
const SOFT_DIRECT: Modifier = Modifier::CROSSED_OUT;

/// Invisible (empty) span marking a line the renderer wrapped itself, so copying
/// joins it to the previous one, with or without a space.
pub fn soft_marker(space: bool) -> Span<'static> {
    let modifier = if space { SOFT_SPACE } else { SOFT_DIRECT };
    Span::styled("", Style::default().add_modifier(modifier))
}

/// Markers for the segments `original` was wrapped into (none for the first one).
pub fn wrap_markers(original: &str, segments: &[String]) -> Vec<Option<Span<'static>>> {
    let mut rest = original.chars().peekable();
    let mut markers = Vec::with_capacity(segments.len());
    for (i, segment) in segments.iter().enumerate() {
        let mut spaced = false;
        while rest.next_if(|c| c.is_whitespace()).is_some() {
            spaced = true;
        }
        markers.push((i > 0).then(|| soft_marker(spaced)));
        for _ in segment.chars().filter(|c| !c.is_whitespace()) {
            while rest.next_if(|c| c.is_whitespace()).is_some() {}
            rest.next();
        }
    }
    markers
}

/// A cell of the wrapped transcript: visual row and column of the text area.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct Point {
    pub row: usize,
    pub col: u16,
}

#[derive(Debug, Clone)]
pub struct Selection {
    pub anchor: Point,
    pub head: Point,
    /// False until the pointer leaves the pressed cell (a plain click).
    pub dragged: bool,
    /// Text under the selection when last updated; a mismatch invalidates it.
    pub text: String,
}

impl Selection {
    pub fn new(at: Point) -> Self {
        Self {
            anchor: at,
            head: at,
            dragged: false,
            text: String::new(),
        }
    }

    pub fn range(&self) -> (Point, Point) {
        (self.anchor.min(self.head), self.anchor.max(self.head))
    }
}

/// A selectable cell run: position, width and byte range in the logical line.
struct Glyph {
    at: Point,
    width: u16,
    src: (usize, usize),
}

/// The transcript as last drawn.
#[derive(Debug, Default)]
pub struct ChatText {
    lines: Vec<Line<'static>>,
    width: u16,
    /// First visual row of each line, plus the total row count.
    starts: OnceCell<Vec<usize>>,
    /// Link byte ranges and destinations of each line.
    links: Vec<Vec<(Range<usize>, String)>>,
}

fn wrapped(line: &Line<'static>) -> Paragraph<'static> {
    Paragraph::new(line.clone()).wrap(Wrap { trim: false })
}

fn soft_modifier(line: &Line<'_>) -> Option<Modifier> {
    [SOFT_SPACE, SOFT_DIRECT].into_iter().find(|m| {
        line.spans
            .iter()
            .any(|s| s.content.is_empty() && s.style.add_modifier.contains(*m))
    })
}

fn gutter_len(line: &Line<'_>) -> usize {
    line.spans
        .iter()
        .take_while(|s| is_gutter(s))
        .map(|s| s.content.len())
        .sum()
}

/// Turns link tags into byte ranges (removing them) and finds the bare URLs left,
/// following the lines wrapped by the renderer.
fn collect_links(lines: &mut [Line<'static>], urls: &[String]) -> Vec<Vec<(Range<usize>, String)>> {
    let mut links: Vec<Vec<(Range<usize>, String)>> = vec![Vec::new(); lines.len()];
    for (line, found) in lines.iter_mut().zip(&mut links) {
        let mut pos = 0;
        for span in &mut line.spans {
            let end = pos + span.content.len();
            let tag = span.style.underline_color.take();
            if let Some(url) = tag.and_then(link_tag_id).and_then(|id| urls.get(id)) {
                found.push((pos..end, url.clone()));
            }
            pos = end;
        }
    }

    let mut first = 0;
    while first < lines.len() {
        let mut text = String::new();
        // (line, start in `text`, gutter length, content length)
        let mut parts = Vec::new();
        let mut i = first;
        while i < lines.len() {
            let soft = soft_modifier(&lines[i]);
            if i > first {
                match soft {
                    None => break,
                    Some(SOFT_SPACE) => text.push(' '),
                    Some(_) => {}
                }
            }
            let full: String = lines[i].spans.iter().map(|s| s.content.as_ref()).collect();
            let gutter = gutter_len(&lines[i]);
            parts.push((i, text.len(), gutter, full.len() - gutter));
            text.push_str(&full[gutter..]);
            i += 1;
        }
        first = i;

        for url in find_urls(&text) {
            for &(line, start, gutter, len) in &parts {
                let a = url.start.max(start);
                let b = url.end.min(start + len);
                if a >= b {
                    continue;
                }
                let range = a - start + gutter..b - start + gutter;
                // Tagged (markdown) links win over the text they show.
                if !links[line]
                    .iter()
                    .any(|(r, _)| r.start < range.end && range.start < r.end)
                {
                    links[line].push((range, text[url.clone()].to_string()));
                }
            }
        }
    }
    links
}

fn is_gutter(span: &Span<'_>) -> bool {
    let text = span.content.as_ref();
    text.chars().all(char::is_whitespace) || matches!(text, " › " | " │ " | "│ " | "▎ ")
}

impl ChatText {
    #[cfg(test)]
    pub fn new(lines: Vec<Line<'static>>, width: u16) -> Self {
        Self::with_links(lines, width, &[])
    }

    /// `urls` are the destinations referenced by the link tags of `lines`.
    pub fn with_links(mut lines: Vec<Line<'static>>, width: u16, urls: &[String]) -> Self {
        let links = collect_links(&mut lines, urls);
        Self {
            lines,
            width,
            starts: OnceCell::new(),
            links,
        }
    }

    /// Lines ready to draw, without link tags.
    pub fn lines(&self) -> &[Line<'static>] {
        &self.lines
    }

    /// Destination of the link drawn at `at`, if any.
    pub fn link_at(&self, at: Point) -> Option<&str> {
        if at.row >= self.rows() {
            return None;
        }
        let i = self.starts().partition_point(|&s| s <= at.row) - 1;
        if self.links[i].is_empty() {
            return None;
        }
        let glyph = self
            .layout(i)
            .1
            .into_iter()
            .find(|g| g.at.row == at.row && (g.at.col..g.at.col + g.width).contains(&at.col))?;
        self.links[i]
            .iter()
            .find(|(r, _)| r.contains(&glyph.src.0))
            .map(|(_, url)| url.as_str())
    }

    /// Underlines and colors the links visible in `area` from row `scroll`.
    pub fn paint_links(&self, buf: &mut Buffer, area: Rect, scroll: usize) {
        let bottom = scroll + area.height as usize;
        for (i, links) in self.links.iter().enumerate() {
            if links.is_empty() || self.starts()[i + 1] <= scroll || self.starts()[i] >= bottom {
                continue;
            }
            for g in self.layout(i).1 {
                if g.at.row < scroll
                    || g.at.row >= bottom
                    || !links.iter().any(|(r, _)| r.contains(&g.src.0))
                {
                    continue;
                }
                let y = area.y + (g.at.row - scroll) as u16;
                for x in g.at.col..(g.at.col + g.width).min(area.width) {
                    let cell = &mut buf[(area.x + x, y)];
                    cell.fg = theme::AGY;
                    cell.modifier.insert(Modifier::UNDERLINED);
                }
            }
        }
    }

    pub fn width(&self) -> u16 {
        self.width
    }

    fn starts(&self) -> &[usize] {
        self.starts.get_or_init(|| {
            let mut row = 0;
            let mut starts = vec![0];
            for line in &self.lines {
                row += wrapped(line).line_count(self.width).max(1);
                starts.push(row);
            }
            starts
        })
    }

    /// First visual row of logical line `line`.
    pub fn row_of(&self, line: usize) -> usize {
        self.starts()
            .get(line)
            .copied()
            .unwrap_or_else(|| self.rows())
    }

    pub fn rows(&self) -> usize {
        self.starts().last().copied().unwrap_or(0)
    }

    /// Full text of a logical line and its glyphs, gutters excluded.
    fn layout(&self, index: usize) -> (String, Vec<Glyph>) {
        let line = &self.lines[index];
        let full: String = line.spans.iter().map(|s| s.content.as_ref()).collect();
        let gutter = gutter_len(line);
        let first = self.starts()[index];
        let height = (self.starts()[index + 1] - first).min(u16::MAX as usize) as u16;
        let area = Rect::new(0, 0, self.width, height);
        let mut buf = Buffer::empty(area);
        wrapped(line).render(area, &mut buf);

        let mut glyphs = Vec::new();
        let mut pos = 0;
        for y in 0..height {
            let mut x = 0;
            while x < self.width {
                let symbol = buf[(x, y)].symbol();
                let width = (symbol.width() as u16).max(1);
                let rest = &full[pos..];
                let src = if symbol == " " {
                    rest.chars()
                        .next()
                        .filter(|c| c.is_whitespace())
                        .map(|c| (pos, pos + c.len_utf8()))
                } else {
                    rest.find(symbol).map(|i| (pos + i, pos + i + symbol.len()))
                };
                if let Some(src) = src {
                    pos = src.1;
                    if src.0 >= gutter {
                        glyphs.push(Glyph {
                            at: Point {
                                row: first + y as usize,
                                col: x,
                            },
                            width,
                            src,
                        });
                    }
                }
                x += width;
            }
        }
        (full, glyphs)
    }

    fn lines_between(&self, start: Point, end: Point) -> impl Iterator<Item = usize> + '_ {
        let starts = self.starts();
        (0..self.lines.len()).filter(move |&i| starts[i + 1] > start.row && starts[i] <= end.row)
    }

    fn selected(glyph: &Glyph, start: Point, end: Point) -> bool {
        let last = Point {
            row: glyph.at.row,
            col: glyph.at.col + glyph.width - 1,
        };
        last >= start && glyph.at <= end
    }

    /// Plain text between two cells, both included.
    pub fn extract(&self, start: Point, end: Point) -> String {
        let mut out = String::new();
        let mut any = false;
        for i in self.lines_between(start, end) {
            let (full, glyphs) = self.layout(i);
            // Code block frames are decoration.
            let body = full.strip_prefix(" │ ").unwrap_or(&full);
            if body.trim_start().starts_with(['╭', '╰']) {
                continue;
            }
            let mut range: Option<(usize, usize)> = None;
            for g in glyphs.iter().filter(|g| Self::selected(g, start, end)) {
                let (a, b) = range.unwrap_or(g.src);
                range = Some((a.min(g.src.0), b.max(g.src.1)));
            }
            let piece = range.map_or("", |(a, b)| full[a..b].trim_end());
            if any {
                let modifiers: Vec<Modifier> = self.lines[i]
                    .spans
                    .iter()
                    .filter(|s| s.content.is_empty())
                    .map(|s| s.style.add_modifier)
                    .collect();
                if modifiers.iter().any(|m| m.contains(SOFT_SPACE)) {
                    // Nothing to join to (or with) means no space.
                    if !piece.is_empty() && !out.is_empty() && !out.ends_with('\n') {
                        out.push(' ');
                    }
                } else if !modifiers.iter().any(|m| m.contains(SOFT_DIRECT)) {
                    out.push('\n');
                }
            }
            out.push_str(piece);
            any = true;
        }
        out.trim_matches('\n').to_string()
    }

    /// Reverses the selected cells of the rows visible in `area` from row `scroll`.
    pub fn highlight(&self, buf: &mut Buffer, area: Rect, scroll: usize, start: Point, end: Point) {
        let bottom = scroll + area.height as usize;
        for i in self.lines_between(start, end) {
            if self.starts()[i + 1] <= scroll || self.starts()[i] >= bottom {
                continue;
            }
            for g in self.layout(i).1 {
                if g.at.row < scroll || g.at.row >= bottom || !Self::selected(&g, start, end) {
                    continue;
                }
                let y = area.y + (g.at.row - scroll) as u16;
                for x in g.at.col..(g.at.col + g.width).min(area.width) {
                    buf[(area.x + x, y)].modifier.insert(Modifier::REVERSED);
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(row: usize, col: u16) -> Point {
        Point { row, col }
    }

    fn all(text: &ChatText) -> String {
        text.extract(at(0, 0), at(text.rows(), 0))
    }

    #[test]
    fn soft_wrapped_line_is_copied_without_newlines() {
        let text = ChatText::new(vec![Line::from("alpha beta gamma delta")], 10);
        assert!(text.rows() > 1);
        assert_eq!(all(&text), "alpha beta gamma delta");
        let long = ChatText::new(vec![Line::from("abcdefghijklmnop")], 5);
        assert_eq!(all(&long), "abcdefghijklmnop");
    }

    #[test]
    fn hard_lines_keep_newlines_and_prewrapped_ones_join() {
        let segments = vec!["one two".to_string(), "three".to_string()];
        let markers = wrap_markers("one two three", &segments);
        let lines = segments
            .iter()
            .zip(markers)
            .map(|(s, m)| {
                let mut spans = vec![Span::raw("   ")];
                spans.extend(m);
                spans.push(Span::raw(s.clone()));
                Line::from(spans)
            })
            .chain([Line::from(vec![Span::raw(" "), Span::raw("four")])])
            .collect();
        assert_eq!(all(&ChatText::new(lines, 40)), "one two three\nfour");
    }

    #[test]
    fn empty_first_piece_adds_no_leading_space() {
        let lines = vec![
            Line::from("one"),
            Line::from(vec![soft_marker(true), Span::raw("two")]),
            Line::from(""),
            Line::from("three"),
        ];
        let text = ChatText::new(lines, 20);
        assert_eq!(text.extract(at(0, 10), at(3, 10)), "two\n\nthree");
    }

    #[test]
    fn wide_characters_and_gutters() {
        let lines = vec![Line::from(vec![Span::raw(" › "), Span::raw("a漢字b")])];
        let text = ChatText::new(lines, 20);
        // Starting on the second cell of a wide character still includes it.
        assert_eq!(text.extract(at(0, 5), at(0, 6)), "漢字");
        assert_eq!(all(&text), "a漢字b");
    }

    fn linked(md: &str, width: u16) -> ChatText {
        let mut urls = Vec::new();
        let lines = crate::markdown::render_markdown_linked(md, " ", width as usize, &mut urls);
        ChatText::with_links(lines, width, &urls)
    }

    /// Distinct destinations per visual row.
    fn hits(text: &ChatText) -> Vec<(usize, String)> {
        let mut out: Vec<(usize, String)> = Vec::new();
        for row in 0..text.rows() {
            for col in 0..text.width() {
                if let Some(url) = text.link_at(at(row, col))
                    && !out.iter().any(|(r, u)| *r == row && u == url)
                {
                    out.push((row, url.to_string()));
                }
            }
        }
        out
    }

    #[test]
    fn markdown_label_and_bare_url_spans() {
        let text = linked("go [here](https://a.com/(x)) or https://b.com.", 80);
        assert_eq!(text.link_at(at(0, 4)), Some("https://a.com/(x)"));
        assert_eq!(text.link_at(at(0, 3)), None);
        assert_eq!(text.link_at(at(0, 13)), Some("https://b.com"));
        // The trailing dot is not part of the link.
        assert_eq!(text.link_at(at(0, 26)), None);
        assert!(
            text.lines()
                .iter()
                .flat_map(|l| &l.spans)
                .all(|s| s.style.underline_color.is_none())
        );
    }

    #[test]
    fn wrapped_links_open_the_full_url_from_every_row() {
        let url = "https://example.com/a/very/long/path/that/wraps";
        for md in [
            format!("see {url} now"),
            format!("```\n{url}\n```"),
            format!("| h |\n|---|\n| {url} |"),
        ] {
            let found = hits(&linked(&md, 24));
            assert!(found.len() > 1, "{md}: {found:?}");
            assert!(found.iter().all(|(_, u)| u == url), "{md}: {found:?}");
        }
        // Plain lines wrapped by the widget itself.
        let plain = ChatText::new(vec![Line::from(url)], 12);
        assert_eq!(hits(&plain).len(), plain.rows());
    }

    #[test]
    fn wrapped_url_behind_a_side_card_bar_stays_whole() {
        let url = "https://example.com/a/very/long/path/that/wraps";
        let mut urls = Vec::new();
        let mut lines = crate::markdown::render_markdown_linked(
            &format!("{url}\n\n```\n{url}\n```"),
            "",
            20,
            &mut urls,
        );
        // Prompt and error rows: pre-wrapped bare text behind the bar.
        let segments = vec![url[..20].to_string(), url[20..].to_string()];
        for (row, marker) in segments.iter().zip(wrap_markers(url, &segments)) {
            let mut spans: Vec<Span<'static>> = marker.into_iter().collect();
            spans.push(Span::raw(row.clone()));
            lines.push(Line::from(spans));
        }
        for line in &mut lines {
            line.spans.insert(0, Span::raw(" │ "));
        }
        let text = ChatText::with_links(lines, 27, &urls);
        let found = hits(&text);
        assert!(found.len() > 4, "{found:?}");
        assert!(found.iter().all(|(_, u)| u == url), "{found:?}");
        let copied = all(&text);
        assert!(copied.starts_with(url) && copied.ends_with(url), "{copied}");
        assert!(!copied.contains(['╭', '╰']), "{copied}");
        assert!(!copied.contains(" │ "), "{copied}");
    }

    #[test]
    fn links_after_wide_characters() {
        let text = ChatText::new(vec![Line::from("漢字 https://a.com")], 40);
        assert_eq!(text.link_at(at(0, 4)), None);
        assert_eq!(text.link_at(at(0, 5)), Some("https://a.com"));
        assert_eq!(text.link_at(at(0, 17)), Some("https://a.com"));
        assert_eq!(text.link_at(at(0, 18)), None);
    }

    #[test]
    fn highlight_follows_the_scrolled_content() {
        let lines = vec![Line::from("first"), Line::from("second")];
        let text = ChatText::new(lines, 10);
        let area = Rect::new(0, 0, 10, 1);
        let mut buf = Buffer::empty(area);
        text.highlight(&mut buf, area, 1, at(1, 0), at(1, 2));
        assert!(buf[(2, 0)].modifier.contains(Modifier::REVERSED));
        assert!(!buf[(3, 0)].modifier.contains(Modifier::REVERSED));
    }
}
