//! Minimal vim normal-mode subset for the chat composer.
//!
//! Pure logic: operates on a `&str` plus a char-index cursor and returns the new
//! text and cursor. The UI feeds typed characters and mirrors the result into
//! the egui `TextEdit` state.

#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
pub enum Mode {
    #[default]
    Insert,
    Normal,
}

#[derive(Clone, Debug, Default)]
pub struct Vim {
    pub mode: Mode,
    pending: Option<char>,
    /// Linewise register (line content without trailing newline).
    register: Option<String>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Class {
    Space,
    Word,
    Punct,
}

fn class(c: char) -> Class {
    if c.is_whitespace() {
        Class::Space
    } else if c.is_alphanumeric() || c == '_' {
        Class::Word
    } else {
        Class::Punct
    }
}

fn line_start(ch: &[char], cur: usize) -> usize {
    ch[..cur.min(ch.len())]
        .iter()
        .rposition(|&c| c == '\n')
        .map_or(0, |i| i + 1)
}

fn line_end(ch: &[char], cur: usize) -> usize {
    let cur = cur.min(ch.len());
    ch[cur..]
        .iter()
        .position(|&c| c == '\n')
        .map_or(ch.len(), |i| cur + i)
}

/// Last valid normal-mode cursor position on the line containing `cur`.
fn last_col(ch: &[char], cur: usize) -> usize {
    let s = line_start(ch, cur);
    let e = line_end(ch, cur);
    if e > s { e - 1 } else { s }
}

/// Moves one line up/down keeping the column (clamped to the target line's
/// last column). Returns `cur` unchanged on the first/last line.
fn vertical(ch: &[char], cur: usize, delta: i32) -> usize {
    let cur = cur.min(ch.len());
    let s = line_start(ch, cur);
    let col = cur - s;
    let (ts, te) = if delta < 0 {
        if s == 0 {
            return cur;
        }
        (line_start(ch, s - 1), s - 1)
    } else {
        let e = line_end(ch, cur);
        if e >= ch.len() {
            return cur;
        }
        (e + 1, line_end(ch, e + 1))
    };
    let max = if te > ts { te - 1 } else { ts };
    (ts + col).min(max)
}

fn first_non_blank(ch: &[char], cur: usize) -> usize {
    let s = line_start(ch, cur);
    let e = line_end(ch, cur);
    (s..e).find(|&i| !ch[i].is_whitespace()).unwrap_or(s)
}

fn next_word_start(ch: &[char], cur: usize) -> usize {
    let n = ch.len();
    if cur >= n {
        return n.saturating_sub(1);
    }
    let mut i = cur;
    let c0 = class(ch[i]);
    if c0 != Class::Space {
        while i < n && class(ch[i]) == c0 {
            i += 1;
        }
    }
    while i < n && class(ch[i]) == Class::Space {
        i += 1;
    }
    if i >= n { n.saturating_sub(1) } else { i }
}

fn prev_word_start(ch: &[char], cur: usize) -> usize {
    let mut i = cur.min(ch.len());
    while i > 0 && class(ch[i - 1]) == Class::Space {
        i -= 1;
    }
    if i == 0 {
        return 0;
    }
    let c0 = class(ch[i - 1]);
    while i > 0 && class(ch[i - 1]) == c0 {
        i -= 1;
    }
    i
}

fn word_end(ch: &[char], cur: usize) -> usize {
    let n = ch.len();
    if n == 0 {
        return 0;
    }
    let mut i = cur + 1;
    while i < n && class(ch[i]) == Class::Space {
        i += 1;
    }
    if i >= n {
        return n - 1;
    }
    let c0 = class(ch[i]);
    while i + 1 < n && class(ch[i + 1]) == c0 {
        i += 1;
    }
    i
}

fn line_index(ch: &[char], cur: usize) -> usize {
    ch[..cur.min(ch.len())]
        .iter()
        .filter(|&&c| c == '\n')
        .count()
}

fn s(ch: &[char]) -> String {
    ch.iter().collect()
}

fn current_line(ch: &[char], cur: usize) -> String {
    s(&ch[line_start(ch, cur)..line_end(ch, cur)])
}

fn start_of_line_idx(lines: &[&str], idx: usize) -> usize {
    lines[..idx].iter().map(|l| l.chars().count() + 1).sum()
}

impl Vim {
    pub fn is_normal(&self) -> bool {
        self.mode == Mode::Normal
    }

    /// Enters normal mode; the cursor moves back one column like vim does.
    pub fn enter_normal(&mut self, text: &str, cursor: usize) -> usize {
        self.mode = Mode::Normal;
        self.pending = None;
        let ch: Vec<char> = text.chars().collect();
        let cur = cursor.min(ch.len());
        let s0 = line_start(&ch, cur);
        if cur > s0 { cur - 1 } else { cur }
    }

    /// True while an operator (`d`, `y`, `g`...) waits for its second key.
    #[cfg(test)]
    pub fn has_pending(&self) -> bool {
        self.pending.is_some()
    }

    /// Drops a pending operator without touching the mode or the cursor.
    pub fn clear_pending(&mut self) {
        self.pending = None;
    }

    pub fn enter_insert(&mut self) {
        self.mode = Mode::Insert;
        self.pending = None;
    }

    /// Applies one typed character in normal mode; returns the new text and cursor.
    /// In insert mode the input is returned unchanged.
    pub fn apply(&mut self, key: char, text: &str, cursor: usize) -> (String, usize) {
        if self.mode != Mode::Normal {
            return (text.to_string(), cursor);
        }
        let mut ch: Vec<char> = text.chars().collect();
        let cur = cursor.min(ch.len());
        let pending = self.pending.take();

        match (pending, key) {
            (Some('d'), 'd') => return self.delete_line(&ch, cur),
            (Some('y'), 'y') => {
                self.register = Some(current_line(&ch, cur));
                return (s(&ch), cur);
            }
            (Some('g'), 'g') => return (s(&ch), 0),
            (Some(_), _) => return (s(&ch), cur), // cancelled
            _ => {}
        }

        let mut new_cur = cur;
        match key {
            'd' | 'y' | 'g' => self.pending = Some(key),
            'i' => self.mode = Mode::Insert,
            'a' => {
                if cur < line_end(&ch, cur) {
                    new_cur = cur + 1;
                }
                self.mode = Mode::Insert;
            }
            'I' => {
                new_cur = first_non_blank(&ch, cur);
                self.mode = Mode::Insert;
            }
            'A' => {
                new_cur = line_end(&ch, cur);
                self.mode = Mode::Insert;
            }
            'o' => {
                let e = line_end(&ch, cur);
                ch.insert(e, '\n');
                new_cur = e + 1;
                self.mode = Mode::Insert;
            }
            'O' => {
                let st = line_start(&ch, cur);
                ch.insert(st, '\n');
                new_cur = st;
                self.mode = Mode::Insert;
            }
            'h' => {
                if cur > line_start(&ch, cur) {
                    new_cur = cur - 1;
                }
            }
            'l' => {
                if cur < last_col(&ch, cur) {
                    new_cur = cur + 1;
                }
            }
            'j' => new_cur = vertical(&ch, cur, 1),
            'k' => new_cur = vertical(&ch, cur, -1),
            'G' => new_cur = line_start(&ch, ch.len()),
            '0' => new_cur = line_start(&ch, cur),
            '^' => new_cur = first_non_blank(&ch, cur),
            '$' => new_cur = last_col(&ch, cur),
            'w' => new_cur = next_word_start(&ch, cur),
            'b' => new_cur = prev_word_start(&ch, cur),
            'e' => new_cur = word_end(&ch, cur),
            'x' => {
                if cur < line_end(&ch, cur) {
                    ch.remove(cur);
                    new_cur = cur.min(last_col(&ch, cur));
                }
            }
            'D' | 'C' => {
                let e = line_end(&ch, cur);
                ch.drain(cur..e);
                if key == 'C' {
                    self.mode = Mode::Insert;
                } else {
                    new_cur = cur.min(last_col(&ch, cur));
                }
            }
            'p' | 'P' => {
                if let Some(reg) = self.register.clone() {
                    if ch.is_empty() {
                        ch = reg.chars().collect();
                        return (s(&ch), 0);
                    }
                    if key == 'p' {
                        let e = line_end(&ch, cur);
                        let ins: Vec<char> = std::iter::once('\n').chain(reg.chars()).collect();
                        ch.splice(e..e, ins);
                        new_cur = e + 1;
                    } else {
                        let st = line_start(&ch, cur);
                        let ins: Vec<char> = reg.chars().chain(std::iter::once('\n')).collect();
                        ch.splice(st..st, ins);
                        new_cur = st;
                    }
                    new_cur = first_non_blank(&ch, new_cur);
                }
            }
            _ => {}
        }
        (s(&ch), new_cur)
    }

    fn delete_line(&mut self, ch: &[char], cur: usize) -> (String, usize) {
        let text = s(ch);
        let idx = line_index(ch, cur);
        let mut lines: Vec<&str> = text.split('\n').collect();
        self.register = Some(lines[idx].to_string());
        lines.remove(idx);
        if lines.is_empty() {
            return (String::new(), 0);
        }
        let idx = idx.min(lines.len() - 1);
        let start = start_of_line_idx(&lines, idx);
        let out = lines.join("\n");
        let och: Vec<char> = out.chars().collect();
        (out, first_non_blank(&och, start))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(text: &str, cursor: usize, keys: &str) -> (String, usize, Mode) {
        let mut v = Vim::default();
        let mut cur = v.enter_normal(text, cursor);
        let mut t = text.to_string();
        for k in keys.chars() {
            let (nt, nc) = v.apply(k, &t, cur);
            t = nt;
            cur = nc;
        }
        (t, cur, v.mode)
    }

    #[test]
    fn enter_normal_moves_back_one() {
        let mut v = Vim::default();
        assert_eq!(v.enter_normal("abc", 3), 2);
        assert_eq!(v.enter_normal("abc", 0), 0);
        assert_eq!(v.enter_normal("ab\ncd", 3), 3);
    }

    #[test]
    fn insert_commands() {
        assert_eq!(run("abc", 1, "i"), ("abc".into(), 0, Mode::Insert));
        assert_eq!(run("abc", 1, "a"), ("abc".into(), 1, Mode::Insert));
        assert_eq!(run("  abc", 3, "I"), ("  abc".into(), 2, Mode::Insert));
        assert_eq!(run("abc\nd", 1, "A"), ("abc\nd".into(), 3, Mode::Insert));
        assert_eq!(run("ab\ncd", 1, "o"), ("ab\n\ncd".into(), 3, Mode::Insert));
        assert_eq!(run("ab\ncd", 4, "O"), ("ab\n\ncd".into(), 3, Mode::Insert));
    }

    #[test]
    fn vertical_motions_keep_column() {
        let t = "abcd\nef\ngh";
        assert_eq!(run(t, 3, "j").1, 6); // clamped to last char of "ef"
        assert_eq!(run(t, 3, "jj").1, 9);
        assert_eq!(run(t, 3, "jjj").1, 9); // last line: no-op
        assert_eq!(run(t, 10, "k").1, 6);
        assert_eq!(run(t, 10, "kk").1, 1);
        assert_eq!(run(t, 1, "k").1, 0); // first line: no-op
        assert_eq!(run("ab\n\ncd", 1, "jj").1, 4);
    }

    #[test]
    fn g_and_big_g() {
        let t = "abc\ndef\nghi";
        assert_eq!(run(t, 10, "gg").1, 0);
        assert_eq!(run(t, 1, "G").1, 8);
        assert_eq!(run(t, 5, "gx").1, 4); // cancelled
        assert_eq!(run(t, 5, "gxG").1, 8);
    }

    #[test]
    fn line_bounded_horizontal_and_line_anchors() {
        let t = "ab\ncd";
        assert_eq!(run(t, 1, "l").1, 1);
        assert_eq!(run(t, 3, "h").1, 3);
        assert_eq!(run(t, 4, "0").1, 3);
        assert_eq!(run(t, 3, "$").1, 4);
        assert_eq!(run("ab\n  cd", 6, "^").1, 5);
    }

    #[test]
    fn horizontal_motions() {
        assert_eq!(run("abc", 3, "h").1, 1);
        assert_eq!(run("abc", 3, "l").1, 2);
        assert_eq!(run("abc", 3, "ll").1, 2);
        assert_eq!(run("ab\ncd", 2, "l").1, 1);
        assert_eq!(run("abc def", 5, "0").1, 0);
        assert_eq!(run("abc\ndef", 0, "$").1, 2);
        assert_eq!(run("a\n\nb", 2, "$").1, 2);
    }

    #[test]
    fn word_motions() {
        assert_eq!(run("foo bar.baz", 0, "w").1, 4);
        assert_eq!(run("foo bar.baz", 0, "ww").1, 7);
        assert_eq!(run("foo bar.baz", 0, "www").1, 8);
        assert_eq!(run("foo bar", 0, "ww").1, 6);
        assert_eq!(run("foo bar.baz", 10, "b").1, 8);
        assert_eq!(run("foo bar.baz", 10, "bb").1, 7);
        assert_eq!(run("foo bar", 6, "bb").1, 0);
        assert_eq!(run("foo bar", 0, "e").1, 2);
        assert_eq!(run("foo bar", 0, "ee").1, 6);
        assert_eq!(run("foo\nbar", 0, "w").1, 4);
    }

    #[test]
    fn delete_commands() {
        assert_eq!(run("abc", 0, "x").0, "bc");
        assert_eq!(run("abc", 3, "x"), ("ab".into(), 1, Mode::Normal));
        assert_eq!(run("", 0, "x").0, "");
        assert_eq!(run("a\nb", 0, "x").0, "\nb");
        assert_eq!(run("abc def", 3, "D"), ("ab".into(), 1, Mode::Normal));
        assert_eq!(run("abc\ndef", 2, "C"), ("a\ndef".into(), 1, Mode::Insert));
    }

    #[test]
    fn delete_line() {
        assert_eq!(
            run("one\ntwo\nthree", 5, "dd"),
            ("one\nthree".into(), 4, Mode::Normal)
        );
        assert_eq!(run("one\ntwo", 5, "dd"), ("one".into(), 0, Mode::Normal));
        assert_eq!(run("one", 0, "dd"), (String::new(), 0, Mode::Normal));
        assert_eq!(run("one\n  two", 0, "dd").1, 2);
    }

    #[test]
    fn yank_and_put() {
        assert_eq!(
            run("one\ntwo", 0, "yyp"),
            ("one\none\ntwo".into(), 4, Mode::Normal)
        );
        assert_eq!(
            run("one\ntwo", 4, "yyP"),
            ("one\ntwo\ntwo".into(), 4, Mode::Normal)
        );
        assert_eq!(
            run("one\ntwo", 0, "ddp"),
            ("two\none".into(), 4, Mode::Normal)
        );
        assert_eq!(run("one", 0, "p").0, "one");
        assert_eq!(run("one", 0, "ddp"), ("one".into(), 0, Mode::Normal));
        assert_eq!(run("one", 0, "ddP").0, "one");
    }

    #[test]
    fn pending_cancel() {
        assert_eq!(run("abc", 0, "dx").0, "abc");
        assert_eq!(run("abc", 0, "dh").0, "abc");
        assert_eq!(run("abc", 0, "d").0, "abc");
    }

    #[test]
    fn insert_mode_is_passthrough() {
        let mut v = Vim::default();
        assert_eq!(v.apply('x', "abc", 1), ("abc".into(), 1));
    }
}
