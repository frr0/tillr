//! Embedded terminal drawer backed by a real PTY.
//!
//! Each chat (or the home-screen folder) gets its own interactive login shell running in a
//! pseudo-terminal. Output is fed into a `vt100` screen emulator by a reader thread, and the
//! screen grid is painted cell-by-cell with egui. Keyboard input is translated to the byte
//! sequences a terminal would send, so full-screen programs (vim, htop, less), job control,
//! shell completion and history all work natively.

use crate::icons;
use crate::theme;
use egui::text::LayoutJob;
use egui::{
    Align, Color32, CornerRadius, FontFamily, FontId, Frame, Key, Layout, Margin, Pos2, Rect,
    RichText, Sense, Stroke, TextFormat, Ui, Vec2,
};
use portable_pty::{Child, CommandBuilder, MasterPty, PtySize, native_pty_system};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::num::NonZeroU16;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const SCROLLBACK_LINES: usize = 5000;
const FONT_SIZE: f32 = 13.0;

/// Terminal key used when no chat session exists yet (home screen with a selected folder).
pub fn folder_terminal_key(cwd: &str) -> String {
    format!("folder:{cwd}")
}

/// Stable widget id of the terminal surface (only one drawer is visible at a time).
pub fn surface_id() -> egui::Id {
    egui::Id::new("tillr_pty_terminal_surface")
}

pub fn shorten_home(path: &str) -> String {
    if let Some(home) = dirs::home_dir() {
        let home = home.to_string_lossy();
        if path == home {
            return "~".to_string();
        }
        if let Some(rest) = path.strip_prefix(&format!("{home}/")) {
            return format!("~/{rest}");
        }
    }
    path.to_string()
}

fn shell_name() -> String {
    std::env::var("SHELL")
        .ok()
        .and_then(|s| {
            Path::new(&s)
                .file_name()
                .and_then(|n| n.to_str())
                .map(str::to_string)
        })
        .unwrap_or_else(|| "shell".to_string())
}

fn nz(v: u16) -> NonZeroU16 {
    NonZeroU16::new(v.max(1)).unwrap_or(NonZeroU16::MIN)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum DsrQuery {
    /// `ESC [ 5 n` — Operating Status Report; reply `ESC [ 0 n`.
    Status,
    /// `ESC [ 6 n` — Cursor Position Report; reply `ESC [ row ; col R` (1-indexed).
    CursorPosition,
}

#[derive(Default, Clone, Copy)]
enum DsrState {
    #[default]
    Idle,
    Esc,
    Csi,
    Csi5,
    Csi6,
}

/// Answers `queries` with a single write. ConPTY parses each pipe read on its own, so a reply split
/// into fragments is not recognized and the terminal stays blank forever.
fn write_dsr_replies(
    w: &mut dyn Write,
    queries: &[DsrQuery],
    cursor_pos: Option<(u16, u16)>,
) -> std::io::Result<()> {
    let mut reply = String::new();
    for q in queries {
        match q {
            DsrQuery::Status => reply.push_str("\x1b[0n"),
            DsrQuery::CursorPosition => {
                if let Some((row, col)) = cursor_pos {
                    reply.push_str(&format!(
                        "\x1b[{};{}R",
                        u32::from(row) + 1,
                        u32::from(col) + 1
                    ));
                }
            }
        }
    }
    w.write_all(reply.as_bytes())
}

/// Scans PTY output for Device Status Report queries across chunk boundaries.
#[derive(Default)]
struct DsrScanner {
    state: DsrState,
}

impl DsrScanner {
    fn feed(&mut self, bytes: &[u8]) -> Vec<DsrQuery> {
        let mut out = Vec::new();
        for &b in bytes {
            self.state = match (self.state, b) {
                (_, 0x1b) => DsrState::Esc,
                (DsrState::Esc, b'[') => DsrState::Csi,
                (DsrState::Csi, b'5') => DsrState::Csi5,
                (DsrState::Csi, b'6') => DsrState::Csi6,
                (DsrState::Csi5, b'n') => {
                    out.push(DsrQuery::Status);
                    DsrState::Idle
                }
                (DsrState::Csi6, b'n') => {
                    out.push(DsrQuery::CursorPosition);
                    DsrState::Idle
                }
                _ => DsrState::Idle,
            };
        }
        out
    }
}

/// A running shell inside a PTY plus its emulated screen.
struct PtyShell {
    parser: Arc<Mutex<vt100::Parser>>,
    writer: Arc<Mutex<Box<dyn Write + Send>>>,
    master: Box<dyn MasterPty + Send>,
    child: Box<dyn Child + Send + Sync>,
    exited: Arc<AtomicBool>,
    size: (u16, u16),
}

impl PtyShell {
    /// Starts `$SHELL` as a login shell, like a regular terminal emulator would.
    fn spawn(cwd: &str, rows: u16, cols: u16, ctx: egui::Context) -> anyhow::Result<Self> {
        Self::spawn_cmd(CommandBuilder::new_default_prog(), cwd, rows, cols, ctx)
    }

    fn spawn_cmd(
        mut cmd: CommandBuilder,
        cwd: &str,
        rows: u16,
        cols: u16,
        ctx: egui::Context,
    ) -> anyhow::Result<Self> {
        let pair = native_pty_system().openpty(PtySize {
            rows,
            cols,
            pixel_width: 0,
            pixel_height: 0,
        })?;

        let dir = if Path::new(cwd).is_dir() {
            cwd.to_string()
        } else {
            fallback_cwd()
        };
        cmd.cwd(&dir);
        cmd.env("TERM", "xterm-256color");
        cmd.env("COLORTERM", "truecolor");
        cmd.env("TERM_PROGRAM", "tillr");
        let child = pair.slave.spawn_command(cmd)?;
        drop(pair.slave);

        let parser = Arc::new(Mutex::new(vt100::Parser::new(
            nz(rows),
            nz(cols),
            SCROLLBACK_LINES,
        )));
        let exited = Arc::new(AtomicBool::new(false));
        let mut reader = pair.master.try_clone_reader()?;
        let writer = Arc::new(Mutex::new(pair.master.take_writer()?));

        {
            let parser = parser.clone();
            let writer = writer.clone();
            let exited = exited.clone();
            std::thread::Builder::new()
                .name("tillr-pty-reader".into())
                .spawn(move || {
                    let mut buf = [0u8; 16 * 1024];
                    let mut dsr = DsrScanner::default();
                    loop {
                        match reader.read(&mut buf) {
                            Ok(0) | Err(_) => break,
                            Ok(n) => {
                                let chunk = &buf[..n];
                                let queries = dsr.feed(chunk);
                                // Read cursor position under the parser lock, then drop it before
                                // locking the writer to avoid nested locks.
                                let cursor_pos = if let Ok(mut p) = parser.lock() {
                                    p.process(chunk);
                                    queries
                                        .contains(&DsrQuery::CursorPosition)
                                        .then(|| p.screen().cursor_position())
                                } else {
                                    None
                                };
                                if !queries.is_empty()
                                    && let Ok(mut w) = writer.lock()
                                {
                                    let _ = write_dsr_replies(&mut *w, &queries, cursor_pos);
                                    let _ = w.flush();
                                }
                                ctx.request_repaint();
                            }
                        }
                    }
                    exited.store(true, Ordering::SeqCst);
                    ctx.request_repaint();
                })?;
        }

        Ok(Self {
            parser,
            writer,
            master: pair.master,
            child,
            exited,
            size: (rows, cols),
        })
    }

    fn write(&mut self, bytes: &[u8]) {
        if bytes.is_empty() {
            return;
        }
        if let Ok(mut w) = self.writer.lock() {
            let _ = w.write_all(bytes);
            let _ = w.flush();
        }
    }

    fn resize(&mut self, rows: u16, cols: u16) {
        if self.size == (rows, cols) {
            return;
        }
        self.size = (rows, cols);
        if let Ok(mut p) = self.parser.lock() {
            p.screen_mut().set_size(nz(rows), nz(cols));
        }
        let _ = self.master.resize(PtySize {
            rows,
            cols,
            pixel_width: 0,
            pixel_height: 0,
        });
    }

    fn has_exited(&self) -> bool {
        self.exited.load(Ordering::SeqCst)
    }

    /// Working directory of the foreground process (falls back to the shell itself).
    fn current_dir(&self) -> Option<String> {
        #[cfg(unix)]
        let pid = self
            .master
            .process_group_leader()
            .map(|p| p as u32)
            .or_else(|| self.child.process_id())?;
        #[cfg(not(unix))]
        let pid = self.child.process_id()?;
        process_cwd(pid)
    }
}

fn fallback_cwd() -> String {
    dirs::home_dir()
        .or_else(|| std::env::current_dir().ok())
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_else(|| {
            #[cfg(windows)]
            {
                "C:\\".to_string()
            }
            #[cfg(not(windows))]
            {
                "/".to_string()
            }
        })
}

/// Current working directory of `pid`: `/proc` on Linux, `lsof` on other Unixes (macOS),
/// unavailable on Windows.
fn process_cwd(pid: u32) -> Option<String> {
    #[cfg(target_os = "linux")]
    {
        std::fs::read_link(format!("/proc/{pid}/cwd"))
            .ok()
            .map(|p| p.to_string_lossy().to_string())
    }
    #[cfg(target_os = "windows")]
    {
        let _ = pid;
        None
    }
    #[cfg(not(any(target_os = "linux", target_os = "windows")))]
    {
        let out = std::process::Command::new("lsof")
            .args(["-a", "-d", "cwd", "-Fn", "-p"])
            .arg(pid.to_string())
            .output()
            .ok()?;
        if !out.status.success() {
            return None;
        }
        parse_lsof_cwd(&String::from_utf8_lossy(&out.stdout))
    }
}

/// Extracts the path from `lsof -Fn` output (the line prefixed with `n`).
#[cfg_attr(any(target_os = "linux", target_os = "windows"), allow(dead_code))]
fn parse_lsof_cwd(out: &str) -> Option<String> {
    out.lines()
        .find_map(|l| l.strip_prefix('n'))
        .filter(|p| !p.is_empty())
        .map(str::to_string)
}

impl Drop for PtyShell {
    fn drop(&mut self) {
        let _ = self.child.kill();
    }
}

/// Selection in visible-grid coordinates, `(row, col)`; `end` is inclusive.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Selection {
    anchor: (u16, u16),
    end: (u16, u16),
}

impl Selection {
    fn ordered(&self) -> ((u16, u16), (u16, u16)) {
        if self.anchor <= self.end {
            (self.anchor, self.end)
        } else {
            (self.end, self.anchor)
        }
    }

    fn contains(&self, row: u16, col: u16) -> bool {
        let (s, e) = self.ordered();
        (row, col) >= s && (row, col) <= e
    }

    fn is_empty(&self) -> bool {
        self.anchor == self.end
    }
}

pub struct SessionTerminal {
    pub cwd: String,
    shell: Option<PtyShell>,
    error: Option<String>,
    selection: Option<Selection>,
    scroll_accum: f32,
    live_cwd: Option<String>,
    live_cwd_checked: Option<Instant>,
}

impl SessionTerminal {
    fn new(cwd: String) -> Self {
        Self {
            cwd,
            shell: None,
            error: None,
            selection: None,
            scroll_accum: 0.0,
            live_cwd: None,
            live_cwd_checked: None,
        }
    }

    fn ensure_shell(&mut self, rows: u16, cols: u16, ctx: &egui::Context) {
        if self.shell.is_some() || self.error.is_some() {
            return;
        }
        match PtyShell::spawn(&self.cwd, rows, cols, ctx.clone()) {
            Ok(sh) => self.shell = Some(sh),
            Err(e) => self.error = Some(format!("Failed to start shell: {e}")),
        }
    }

    fn restart(&mut self) {
        self.shell = None;
        self.error = None;
        self.selection = None;
    }

    fn display_cwd(&mut self) -> String {
        let stale = self
            .live_cwd_checked
            .map(|t| t.elapsed() > Duration::from_millis(500))
            .unwrap_or(true);
        if stale {
            self.live_cwd_checked = Some(Instant::now());
            if let Some(dir) = self.shell.as_ref().and_then(|s| s.current_dir()) {
                self.live_cwd = Some(dir);
            }
        }
        self.live_cwd.clone().unwrap_or_else(|| self.cwd.clone())
    }
}

#[derive(Default)]
pub struct TerminalManager {
    sessions: HashMap<String, SessionTerminal>,
}

impl TerminalManager {
    pub fn new() -> Self {
        Self::default()
    }

    /// Registers a terminal for `key`; the shell itself starts lazily on first draw.
    pub fn ensure(&mut self, key: &str, default_cwd: &str) -> &mut SessionTerminal {
        self.sessions
            .entry(key.to_string())
            .or_insert_with(|| SessionTerminal::new(default_cwd.to_string()))
    }

    /// Moves the terminal stored under `from` to `to` (unless `to` already has one), so a
    /// folder terminal opened before the chat existed survives the session creation. The
    /// shell keeps running: output is routed through the shared parser, not by key.
    pub fn adopt(&mut self, from: &str, to: &str) {
        if from == to || self.sessions.contains_key(to) {
            return;
        }
        if let Some(term) = self.sessions.remove(from) {
            self.sessions.insert(to.to_string(), term);
        }
    }
}

pub struct DrawerOutcome {
    pub close_requested: bool,
    /// URL Ctrl+clicked in the terminal. Untrusted: open only through `TillrApp::open_link`.
    pub open_url: Option<String>,
}

struct TermLink {
    url: String,
    cells: Vec<(u16, u16)>,
}

/// URL covering the visible cell `(row, col)`, joining soft-wrapped rows.
/// A URL that continues below the view is ignored rather than opened truncated.
fn link_at_cell(screen: &vt100::Screen, row: u16, col: u16) -> Option<TermLink> {
    let (rows, cols) = screen.size();
    let (rows, cols) = (rows.get(), cols.get());
    let mut first = row;
    while first > 0 && screen.row_wrapped(first - 1) {
        first -= 1;
    }
    let mut chars: Vec<char> = Vec::new();
    let mut cells: Vec<(u16, u16)> = Vec::new();
    let mut r = first;
    let continues = loop {
        let wrapped = screen.row_wrapped(r);
        for c in 0..cols {
            let Some(cell) = screen.cell(r, c) else {
                break;
            };
            if cell.is_wide_continuation() {
                continue;
            }
            // A wide glyph that did not fit leaves a blank last column before wrapping.
            if wrapped
                && c + 1 == cols
                && !cell.has_contents()
                && screen.cell(r + 1, 0).is_some_and(|n| n.is_wide())
            {
                continue;
            }
            let text = if cell.has_contents() {
                cell.contents()
            } else {
                " "
            };
            for ch in text.chars() {
                chars.push(ch);
                cells.push((r, c));
            }
        }
        if !wrapped || r + 1 >= rows {
            break wrapped;
        }
        r += 1;
    };
    // Clicking the second half of a wide glyph targets the glyph itself.
    let col = if screen.cell(row, col)?.is_wide_continuation() {
        col.saturating_sub(1)
    } else {
        col
    };
    let target = cells.iter().position(|&p| p == (row, col))?;
    let mut i = 0;
    while i <= target {
        let Some(end) = crate::markdown::try_match_autolink(&chars, i) else {
            i += 1;
            continue;
        };
        if target < end {
            if continues && end == chars.len() {
                return None;
            }
            let url: String = chars[i..end].iter().collect();
            let lower = url.to_ascii_lowercase();
            if !["http://", "https://", "obsidian://"]
                .iter()
                .any(|s| lower.starts_with(s))
            {
                return None;
            }
            return Some(TermLink {
                url,
                cells: cells[i..end].to_vec(),
            });
        }
        i = end;
    }
    None
}

fn ansi_base_color(code: u8, bright: bool) -> Color32 {
    match (code, bright) {
        (0, false) => Color32::from_rgb(72, 71, 68),
        (1, false) => Color32::from_rgb(235, 111, 111),
        (2, false) => Color32::from_rgb(104, 211, 145),
        (3, false) => Color32::from_rgb(246, 193, 119),
        (4, false) => Color32::from_rgb(116, 179, 255),
        (5, false) => Color32::from_rgb(203, 152, 245),
        (6, false) => Color32::from_rgb(103, 212, 224),
        (7, false) => Color32::from_rgb(228, 227, 221),
        (0, true) => Color32::from_rgb(128, 126, 120),
        (1, true) => Color32::from_rgb(252, 138, 138),
        (2, true) => Color32::from_rgb(134, 239, 172),
        (3, true) => Color32::from_rgb(253, 224, 130),
        (4, true) => Color32::from_rgb(147, 197, 253),
        (5, true) => Color32::from_rgb(221, 182, 252),
        (6, true) => Color32::from_rgb(140, 232, 242),
        _ => Color32::from_rgb(248, 247, 242),
    }
}

fn ansi_256_color(n: u8) -> Color32 {
    if n < 8 {
        return ansi_base_color(n, false);
    }
    if n < 16 {
        return ansi_base_color(n - 8, true);
    }
    if n < 232 {
        let idx = n - 16;
        let map = |v: u8| if v == 0 { 0 } else { 55 + v * 40 };
        return Color32::from_rgb(map(idx / 36), map((idx % 36) / 6), map(idx % 6));
    }
    let gray = 8 + (n - 232) * 10;
    Color32::from_rgb(gray, gray, gray)
}

fn vt_color(c: vt100::Color, default: Color32) -> Color32 {
    match c {
        vt100::Color::Default => default,
        vt100::Color::Idx(n) => ansi_256_color(n),
        vt100::Color::Rgb(r, g, b) => Color32::from_rgb(r, g, b),
    }
}

/// Effective (fg, bg) of a cell, with bold-as-bright and inverse applied.
fn cell_colors(cell: &vt100::Cell, default_fg: Color32, default_bg: Color32) -> (Color32, Color32) {
    let fg_raw = match cell.fgcolor() {
        vt100::Color::Idx(n) if n < 8 && cell.bold() => vt100::Color::Idx(n + 8),
        other => other,
    };
    let mut fg = vt_color(fg_raw, default_fg);
    let mut bg = vt_color(cell.bgcolor(), default_bg);
    if cell.inverse() {
        std::mem::swap(&mut fg, &mut bg);
    }
    if cell.dim() {
        fg = fg.gamma_multiply(0.65);
    }
    (fg, bg)
}

/// Translates an egui key press into the bytes a VT/xterm terminal would send.
fn key_to_bytes(key: Key, mods: egui::Modifiers, app_cursor: bool) -> Option<Vec<u8>> {
    let csi_or_ss3 = |c: char| -> Vec<u8> {
        if mods.ctrl || mods.shift || mods.alt {
            let m = 1 + u8::from(mods.shift) + 2 * u8::from(mods.alt) + 4 * u8::from(mods.ctrl);
            format!("\x1b[1;{m}{c}").into_bytes()
        } else if app_cursor {
            format!("\x1bO{c}").into_bytes()
        } else {
            format!("\x1b[{c}").into_bytes()
        }
    };
    let tilde = |n: u8| -> Vec<u8> {
        let m = 1 + u8::from(mods.shift) + 2 * u8::from(mods.alt) + 4 * u8::from(mods.ctrl);
        if m > 1 {
            format!("\x1b[{n};{m}~").into_bytes()
        } else {
            format!("\x1b[{n}~").into_bytes()
        }
    };

    let bytes = match key {
        Key::Enter => b"\r".to_vec(),
        Key::Tab if mods.shift => b"\x1b[Z".to_vec(),
        Key::Tab => b"\t".to_vec(),
        Key::Backspace if mods.ctrl || mods.alt => b"\x1b\x7f".to_vec(),
        Key::Backspace => b"\x7f".to_vec(),
        Key::Escape => b"\x1b".to_vec(),
        Key::ArrowUp => csi_or_ss3('A'),
        Key::ArrowDown => csi_or_ss3('B'),
        Key::ArrowRight => csi_or_ss3('C'),
        Key::ArrowLeft => csi_or_ss3('D'),
        Key::Home => csi_or_ss3('H'),
        Key::End => csi_or_ss3('F'),
        Key::Insert => tilde(2),
        Key::Delete => tilde(3),
        Key::PageUp => tilde(5),
        Key::PageDown => tilde(6),
        Key::F1 => b"\x1bOP".to_vec(),
        Key::F2 => b"\x1bOQ".to_vec(),
        Key::F3 => b"\x1bOR".to_vec(),
        Key::F4 => b"\x1bOS".to_vec(),
        Key::F5 => tilde(15),
        Key::F6 => tilde(17),
        Key::F7 => tilde(18),
        Key::F8 => tilde(19),
        Key::F9 => tilde(20),
        Key::F10 => tilde(21),
        Key::F11 => tilde(23),
        Key::F12 => tilde(24),
        _ if mods.ctrl && !mods.alt => {
            // Ctrl+letter and the classic Ctrl+punctuation control codes.
            let name = key.name();
            let ch = name.chars().next()?;
            if name.len() == 1 && ch.is_ascii_alphabetic() {
                vec![(ch.to_ascii_lowercase() as u8) - b'a' + 1]
            } else {
                match key {
                    Key::OpenBracket => vec![0x1b],
                    Key::Backslash => vec![0x1c],
                    Key::CloseBracket => vec![0x1d],
                    Key::Space | Key::Num2 => vec![0x00],
                    Key::Slash | Key::Minus => vec![0x1f],
                    _ => return None,
                }
            }
        }
        _ if mods.alt && !mods.ctrl => {
            // Alt+key as Meta (ESC prefix), e.g. Alt+B / Alt+F word motions in readline/zle.
            let name = key.name();
            let ch = name.chars().next()?;
            if name.len() == 1 && ch.is_ascii_alphanumeric() {
                let ch = if mods.shift {
                    ch.to_ascii_uppercase()
                } else {
                    ch.to_ascii_lowercase()
                };
                vec![0x1b, ch as u8]
            } else {
                return None;
            }
        }
        _ => return None,
    };
    Some(bytes)
}

fn selection_text(screen: &vt100::Screen, sel: Selection) -> String {
    let ((sr, sc), (er, ec)) = sel.ordered();
    let text = screen.contents_between(sr, sc, er, ec.saturating_add(1));
    text.lines()
        .map(str::trim_end)
        .collect::<Vec<_>>()
        .join("\n")
}

pub fn draw_terminal_drawer(
    ui: &mut Ui,
    manager: &mut TerminalManager,
    key: &str,
    default_cwd: &str,
    focus_input: &mut bool,
) -> DrawerOutcome {
    let mut outcome = DrawerOutcome {
        close_requested: false,
        open_url: None,
    };
    let term = manager.ensure(key, default_cwd);
    let cwd_full = term.display_cwd();
    let cwd_short = shorten_home(&cwd_full);
    let exited = term.shell.as_ref().map(|s| s.has_exited()).unwrap_or(false);
    let mut do_restart = false;
    let mut do_clear = false;

    // 1. Compact header bar
    Frame::new()
        .fill(theme::BG_CODE_HEADER)
        .stroke(Stroke::new(1.0_f32, theme::BORDER))
        .inner_margin(Margin::symmetric(12, 4))
        .show(ui, |ui| {
            ui.horizontal(|ui| {
                ui.spacing_mut().item_spacing.x = 8.0;
                icons::draw_icon(ui, 13.0, theme::ACCENT, icons::paint_terminal);
                ui.label(
                    RichText::new(shell_name().to_uppercase())
                        .size(11.0)
                        .strong()
                        .color(theme::TEXT_PRIMARY),
                );
                Frame::new()
                    .fill(theme::BG_SURFACE)
                    .stroke(Stroke::new(1.0_f32, theme::BORDER))
                    .corner_radius(CornerRadius::same(theme::RADIUS_PILL))
                    .inner_margin(Margin::symmetric(8, 2))
                    .show(ui, |ui| {
                        ui.label(
                            RichText::new(&cwd_short)
                                .monospace()
                                .size(11.0)
                                .color(theme::TEXT_MUTED),
                        )
                        .on_hover_text(&cwd_full);
                    });

                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                    ui.spacing_mut().item_spacing.x = 4.0;
                    if icons::icon_button(
                        ui,
                        22.0,
                        theme::BG_ELEVATED,
                        "Close terminal (Alt+T) — the shell keeps running",
                        icons::paint_close,
                        theme::TEXT_MUTED,
                        theme::TEXT_PRIMARY,
                    )
                    .clicked()
                    {
                        outcome.close_requested = true;
                    }
                    for (label, hint, flag) in [
                        ("Restart", "Kill and restart the shell", &mut do_restart),
                        ("Clear", "Clear screen and scrollback", &mut do_clear),
                    ] {
                        let btn = ui
                            .add(
                                egui::Button::new(
                                    RichText::new(label).size(11.0).color(theme::TEXT_MUTED),
                                )
                                .fill(Color32::TRANSPARENT)
                                .stroke(Stroke::NONE)
                                .corner_radius(CornerRadius::same(theme::RADIUS_PILL)),
                            )
                            .on_hover_text(hint);
                        if btn.hovered() {
                            ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
                        }
                        if btn.clicked() {
                            *flag = true;
                        }
                    }
                });
            });
        });

    if do_restart {
        term.restart();
        *focus_input = true;
    }

    // 2. Terminal surface: fills the rest of the drawer.
    Frame::new()
        .fill(theme::BG_CODE)
        .inner_margin(Margin::symmetric(10, 6))
        .show(ui, |ui| {
            let avail = ui.available_size();
            let font = FontId::new(FONT_SIZE, FontFamily::Monospace);
            let (cell_w, cell_h) = ui.fonts(|f| (f.glyph_width(&font, 'M'), f.row_height(&font)));
            let cols = ((avail.x / cell_w).floor() as u16).max(10);
            let rows = ((avail.y / cell_h).floor() as u16).max(2);

            let id = surface_id();
            let (rect, _) = ui.allocate_exact_size(avail, Sense::hover());
            let resp = ui
                .interact(rect, id, Sense::click_and_drag())
                .on_hover_cursor(egui::CursorIcon::Text);
            if resp.clicked() || resp.drag_started() || *focus_input {
                ui.memory_mut(|m| m.request_focus(id));
                *focus_input = false;
            }
            // Keep Tab/arrows/Escape inside the terminal instead of moving egui focus.
            ui.memory_mut(|m| {
                m.set_focus_lock_filter(
                    id,
                    egui::EventFilter {
                        tab: true,
                        horizontal_arrows: true,
                        vertical_arrows: true,
                        escape: true,
                    },
                );
            });
            let has_focus = ui.memory(|m| m.has_focus(id));

            term.ensure_shell(rows, cols, ui.ctx());
            if let Some(err) = &term.error {
                ui.painter().text(
                    rect.left_top(),
                    egui::Align2::LEFT_TOP,
                    err,
                    font.clone(),
                    theme::RED,
                );
                return;
            }
            let Some(shell) = term.shell.as_mut() else {
                return;
            };
            shell.resize(rows, cols);

            let to_cell = |p: Pos2| -> (u16, u16) {
                let c = ((p.x - rect.min.x) / cell_w)
                    .floor()
                    .clamp(0.0, (cols - 1) as f32);
                let r = ((p.y - rect.min.y) / cell_h)
                    .floor()
                    .clamp(0.0, (rows - 1) as f32);
                (r as u16, c as u16)
            };

            // Mouse selection (drag) — plain click clears it. Ctrl is reserved for links.
            let ctrl = ui.input(|i| i.modifiers.command);
            if ctrl {
            } else if resp.drag_started()
                && let Some(p) = resp.interact_pointer_pos()
            {
                let c = to_cell(p);
                term.selection = Some(Selection { anchor: c, end: c });
            } else if resp.dragged()
                && let (Some(p), Some(sel)) = (resp.interact_pointer_pos(), term.selection.as_mut())
            {
                sel.end = to_cell(p);
            } else if resp.clicked() {
                term.selection = None;
            }

            let Ok(mut parser) = shell.parser.lock() else {
                return;
            };

            // Ctrl+hover highlights the URL under the pointer, Ctrl+click opens it.
            let link_under = |pos: Option<Pos2>| {
                let (row, col) = to_cell(pos.filter(|p| rect.contains(*p))?);
                link_at_cell(parser.screen(), row, col)
            };
            let hovered_link = if ctrl {
                link_under(resp.hover_pos())
            } else {
                None
            };
            if hovered_link.is_some() {
                ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
            }
            if ctrl && resp.clicked() {
                outcome.open_url = link_under(resp.interact_pointer_pos()).map(|l| l.url);
            }

            // Mouse wheel: scroll through history (normal screen only).
            if resp.hovered() && !parser.screen().alternate_screen() {
                let dy = ui.input(|i| i.raw_scroll_delta.y);
                if dy != 0.0 {
                    term.scroll_accum += dy / cell_h;
                    let lines = term.scroll_accum.trunc() as i64;
                    if lines != 0 {
                        term.scroll_accum -= lines as f32;
                        let cur = parser.screen().scrollback() as i64;
                        let next = (cur + lines).max(0) as usize;
                        parser.screen_mut().set_scrollback(next);
                        term.selection = None;
                    }
                }
            }

            // Keyboard → PTY
            let mut out: Vec<u8> = Vec::new();
            if has_focus {
                let app_cursor = parser.screen().application_cursor();
                let bracketed = parser.screen().bracketed_paste();
                let events = ui.input(|i| i.events.clone());
                for ev in events {
                    match ev {
                        egui::Event::Text(t) => out.extend_from_slice(t.as_bytes()),
                        egui::Event::Paste(t) => {
                            let t = t.replace("\r\n", "\r").replace('\n', "\r");
                            if bracketed {
                                out.extend_from_slice(b"\x1b[200~");
                                out.extend_from_slice(t.as_bytes());
                                out.extend_from_slice(b"\x1b[201~");
                            } else {
                                out.extend_from_slice(t.as_bytes());
                            }
                        }
                        // egui-winit turns Ctrl+C / Ctrl+X into Copy / Cut (no Key event).
                        egui::Event::Copy => match term.selection {
                            Some(sel) if !sel.is_empty() => {
                                ui.ctx().copy_text(selection_text(parser.screen(), sel));
                                term.selection = None;
                            }
                            _ => out.push(0x03),
                        },
                        egui::Event::Cut => out.push(0x18),
                        egui::Event::Key {
                            key,
                            pressed: true,
                            modifiers,
                            ..
                        } => {
                            if let Some(b) = key_to_bytes(key, modifiers, app_cursor) {
                                out.extend_from_slice(&b);
                            }
                        }
                        _ => {}
                    }
                }
            }
            if do_clear {
                parser.screen_mut().clear_scrollback();
                out.push(0x0c); // Ctrl+L: let the shell redraw a clean screen
            }
            if !out.is_empty() {
                parser.screen_mut().set_scrollback(0);
                term.selection = None;
            }

            paint_screen(
                ui,
                rect,
                parser.screen(),
                (cell_w, cell_h),
                &font,
                term.selection,
                has_focus,
            );
            if let Some(link) = &hovered_link {
                let painter = ui.painter_at(rect);
                for &(row, col) in &link.cells {
                    let wide = parser.screen().cell(row, col).is_some_and(|c| c.is_wide());
                    let x = rect.min.x + col as f32 * cell_w;
                    let y = rect.min.y + (row + 1) as f32 * cell_h - 1.0;
                    painter.hline(
                        x..=x + cell_w * if wide { 2.0 } else { 1.0 },
                        y,
                        Stroke::new(1.0_f32, theme::TEXT_BODY),
                    );
                }
            }
            drop(parser);

            if exited {
                ui.painter().text(
                    rect.left_bottom(),
                    egui::Align2::LEFT_BOTTOM,
                    "[process exited — press Enter to restart]",
                    font.clone(),
                    theme::AMBER_SOFT,
                );
                if out.contains(&b'\r') {
                    term.restart();
                    *focus_input = true;
                    ui.ctx().request_repaint();
                }
            } else {
                shell.write(&out);
            }
        });

    outcome
}

fn paint_screen(
    ui: &Ui,
    rect: Rect,
    screen: &vt100::Screen,
    (cell_w, cell_h): (f32, f32),
    font: &FontId,
    selection: Option<Selection>,
    has_focus: bool,
) {
    let painter = ui.painter_at(rect);
    let default_fg = theme::TEXT_BODY;
    let default_bg = theme::BG_CODE;
    let sel_bg = theme::ACCENT_SOFT;
    let (rows, cols) = screen.size();
    let (rows, cols) = (rows.get(), cols.get());

    for row in 0..rows {
        let y = rect.min.y + row as f32 * cell_h;
        let mut job = LayoutJob::default();
        let mut col = 0;
        while col < cols {
            let Some(cell) = screen.cell(row, col) else {
                break;
            };
            if cell.is_wide_continuation() {
                col += 1;
                continue;
            }
            let width = if cell.is_wide() { 2 } else { 1 };
            let (fg, mut bg) = cell_colors(cell, default_fg, default_bg);
            if selection.is_some_and(|s| !s.is_empty() && s.contains(row, col)) {
                bg = sel_bg;
            }
            if bg != default_bg {
                let x = rect.min.x + col as f32 * cell_w;
                painter.rect_filled(
                    Rect::from_min_size(Pos2::new(x, y), Vec2::new(cell_w * width as f32, cell_h)),
                    0.0,
                    bg,
                );
            }
            let text = if cell.has_contents() {
                cell.contents()
            } else {
                " "
            };
            if !text.is_ascii() {
                // Non-ASCII glyphs (box drawing, icons, CJK) may come from a fallback font with a
                // different advance: paint them at their own cell so the grid never drifts.
                job.append(
                    &" ".repeat(width as usize),
                    0.0,
                    TextFormat {
                        font_id: font.clone(),
                        color: fg,
                        ..Default::default()
                    },
                );
                painter.text(
                    Pos2::new(rect.min.x + col as f32 * cell_w, y),
                    egui::Align2::LEFT_TOP,
                    text,
                    font.clone(),
                    fg,
                );
                col += width;
                continue;
            }
            job.append(
                text,
                0.0,
                TextFormat {
                    font_id: font.clone(),
                    color: fg,
                    italics: cell.italic(),
                    underline: if cell.underline() {
                        Stroke::new(1.0_f32, fg)
                    } else {
                        Stroke::NONE
                    },
                    ..Default::default()
                },
            );
            col += width;
        }
        job.wrap.max_width = f32::INFINITY;
        let galley = ui.fonts(|f| f.layout_job(job));
        painter.galley(Pos2::new(rect.min.x, y), galley, default_fg);
    }

    // Cursor (only when viewing the live screen)
    if screen.scrollback() == 0 && !screen.hide_cursor() {
        let (crow, ccol) = screen.cursor_position();
        let r = Rect::from_min_size(
            Pos2::new(
                rect.min.x + ccol as f32 * cell_w,
                rect.min.y + crow as f32 * cell_h,
            ),
            Vec2::new(cell_w, cell_h),
        );
        if has_focus {
            painter.rect_filled(r, 1.0, theme::ACCENT.gamma_multiply(0.75));
            if let Some(cell) = screen.cell(crow, ccol)
                && cell.has_contents()
            {
                painter.text(
                    r.left_top(),
                    egui::Align2::LEFT_TOP,
                    cell.contents(),
                    font.clone(),
                    theme::BG_CODE,
                );
            }
        } else {
            painter.rect_stroke(
                r,
                1.0,
                Stroke::new(1.0_f32, theme::TEXT_MUTED),
                egui::StrokeKind::Inside,
            );
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn url_at(screen: &vt100::Screen, row: u16, col: u16) -> Option<String> {
        link_at_cell(screen, row, col).map(|l| l.url)
    }

    #[test]
    fn links_join_wrapped_rows_and_strip_punctuation() {
        let mut parser = vt100::Parser::new(nz(5), nz(20), 0);
        parser.process(
            "see (https://example.com/a/very/long/path).\r\n世界 obsidian://x, file:///etc"
                .as_bytes(),
        );
        let screen = parser.screen();
        let url = "https://example.com/a/very/long/path";
        let first = link_at_cell(screen, 0, 5).expect("link on first row");
        assert_eq!(first.url, url);
        assert_eq!(first.cells.len(), url.len());
        assert_eq!(url_at(screen, 1, 0).as_deref(), Some(url));
        assert_eq!(url_at(screen, 0, 2), None);
        // The closing paren and dot after the URL are not part of it.
        let (row, col) = *first.cells.last().unwrap();
        assert_eq!(url_at(screen, row, col + 1), None);
        // Wide glyphs before a URL do not shift the hit test.
        assert_eq!(url_at(screen, 3, 5).as_deref(), Some("obsidian://x"));
        assert_eq!(url_at(screen, 3, 4), None);
        assert_eq!(url_at(screen, 3, 1), None);
    }

    #[test]
    fn link_cut_off_below_the_view_is_ignored() {
        let mut parser = vt100::Parser::new(nz(2), nz(10), 100);
        parser.process(b"https://example.com/abcdefghij\r\n\r\n\r\n");
        parser.screen_mut().set_scrollback(100);
        assert_eq!(url_at(parser.screen(), 0, 0), None);
    }

    #[test]
    fn adopt_moves_folder_terminal_to_session() {
        let mut m = TerminalManager::new();
        let key = folder_terminal_key("/tmp");
        m.ensure(&key, "/tmp");
        m.adopt(&key, "sess-1");
        assert!(!m.sessions.contains_key(&key));
        assert_eq!(m.sessions["sess-1"].cwd, "/tmp");

        // An existing session terminal is never overwritten.
        m.ensure(&key, "/var");
        m.adopt(&key, "sess-1");
        assert_eq!(m.sessions["sess-1"].cwd, "/tmp");
        assert!(m.sessions.contains_key(&key));
    }

    /// Regression: the resizable drawer must keep the height it is given instead of
    /// collapsing to its minimum (it used to persist only ~3 rows).
    #[test]
    fn drawer_keeps_its_panel_height() {
        let ctx = egui::Context::default();
        let mut m = TerminalManager::new();
        // A failed shell keeps the test hermetic (no PTY spawn) but still lays out the surface.
        m.ensure("k", "/tmp").error = Some("no shell in tests".into());
        let mut heights = Vec::new();
        for _ in 0..4 {
            let input = egui::RawInput {
                screen_rect: Some(Rect::from_min_size(Pos2::ZERO, Vec2::new(1000.0, 800.0))),
                ..Default::default()
            };
            let _ = ctx.run(input, |ctx| {
                egui::CentralPanel::default().show(ctx, |ui| {
                    let r = egui::TopBottomPanel::bottom("terminal_drawer_test")
                        .resizable(true)
                        .default_height(400.0)
                        .height_range(120.0..=700.0)
                        .show_inside(ui, |ui| {
                            let mut focus = false;
                            draw_terminal_drawer(ui, &mut m, "k", "/tmp", &mut focus);
                        });
                    heights.push(r.response.rect.height());
                });
            });
        }
        for h in heights {
            assert!(h >= 395.0, "drawer collapsed to {h}px");
        }
    }

    #[test]
    fn keys_map_to_terminal_sequences() {
        let none = egui::Modifiers::NONE;
        assert_eq!(key_to_bytes(Key::Enter, none, false), Some(b"\r".to_vec()));
        assert_eq!(key_to_bytes(Key::Backspace, none, false), Some(vec![0x7f]));
        assert_eq!(
            key_to_bytes(Key::ArrowUp, none, false),
            Some(b"\x1b[A".to_vec())
        );
        assert_eq!(
            key_to_bytes(Key::ArrowUp, none, true),
            Some(b"\x1bOA".to_vec())
        );
        assert_eq!(
            key_to_bytes(Key::ArrowLeft, egui::Modifiers::CTRL, false),
            Some(b"\x1b[1;5D".to_vec())
        );
        assert_eq!(
            key_to_bytes(Key::R, egui::Modifiers::CTRL, false),
            Some(vec![0x12])
        );
        assert_eq!(
            key_to_bytes(Key::D, egui::Modifiers::CTRL, false),
            Some(vec![0x04])
        );
        assert_eq!(
            key_to_bytes(Key::B, egui::Modifiers::ALT, false),
            Some(b"\x1bb".to_vec())
        );
        assert_eq!(
            key_to_bytes(Key::Delete, none, false),
            Some(b"\x1b[3~".to_vec())
        );
        assert_eq!(
            key_to_bytes(Key::Delete, egui::Modifiers::CTRL, false),
            Some(b"\x1b[3;5~".to_vec())
        );
        assert_eq!(
            key_to_bytes(Key::Delete, egui::Modifiers::ALT, false),
            Some(b"\x1b[3;3~".to_vec())
        );
        assert_eq!(
            key_to_bytes(Key::Delete, egui::Modifiers::SHIFT, false),
            Some(b"\x1b[3;2~".to_vec())
        );
        assert_eq!(
            key_to_bytes(Key::Backspace, egui::Modifiers::CTRL, false),
            Some(b"\x1b\x7f".to_vec())
        );
        // Plain letters arrive as Text events, not keys.
        assert_eq!(key_to_bytes(Key::A, none, false), None);
    }

    #[test]
    fn selection_is_ordered_and_inclusive() {
        let s = Selection {
            anchor: (2, 5),
            end: (1, 3),
        };
        assert_eq!(s.ordered(), ((1, 3), (2, 5)));
        assert!(s.contains(1, 3));
        assert!(s.contains(2, 5));
        assert!(s.contains(1, 70));
        assert!(!s.contains(2, 6));
    }

    #[test]
    fn selection_text_reads_screen_contents() {
        let mut p = vt100::Parser::new(nz(3), nz(20), 0);
        p.process(b"hello world\r\nsecond line");
        let sel = Selection {
            anchor: (0, 6),
            end: (1, 5),
        };
        assert_eq!(selection_text(p.screen(), sel), "world\nsecond");
    }

    #[test]
    fn colors_apply_bold_bright_and_inverse() {
        let mut p = vt100::Parser::new(nz(1), nz(10), 0);
        p.process(b"\x1b[1;31mA\x1b[0m\x1b[7mB");
        let a = p.screen().cell(0, 0).unwrap();
        assert_eq!(
            cell_colors(a, Color32::WHITE, Color32::BLACK).0,
            ansi_base_color(1, true)
        );
        let b = p.screen().cell(0, 1).unwrap();
        assert_eq!(
            cell_colors(b, Color32::WHITE, Color32::BLACK),
            (Color32::BLACK, Color32::WHITE)
        );
    }

    #[test]
    fn pty_shell_runs_command() {
        let ctx = egui::Context::default();
        let cwd = std::env::temp_dir();
        let cwd = cwd.to_string_lossy();
        #[cfg(windows)]
        let (cmd, input): (CommandBuilder, &[u8]) = {
            // `^` escapes `4` so the echoed command line does not already contain `tillr-pty-42`.
            (CommandBuilder::new("cmd.exe"), b"echo tillr-pty-^42\r")
        };
        #[cfg(not(windows))]
        let (cmd, input): (CommandBuilder, &[u8]) = {
            // Plain `sh`: the user's login shell rc may exec tmux or print banners.
            (CommandBuilder::new("sh"), b"echo tillr-pty-$((40+2))\r")
        };
        let mut sh = PtyShell::spawn_cmd(cmd, &cwd, 10, 60, ctx).expect("spawn shell");
        // Type only once the prompt shows: ConPTY prints nothing until its cursor query is
        // answered properly, and input sent earlier could hide a broken answer.
        let deadline = Instant::now() + Duration::from_secs(10);
        while Instant::now() < deadline
            && sh
                .parser
                .lock()
                .is_ok_and(|p| p.screen().contents().trim().is_empty())
        {
            std::thread::sleep(Duration::from_millis(50));
        }
        sh.write(input);
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            let found = sh
                .parser
                .lock()
                .map(|p| p.screen().contents().contains("tillr-pty-42"))
                .unwrap_or(false);
            if found {
                break;
            }
            if Instant::now() >= deadline {
                let screen = sh
                    .parser
                    .lock()
                    .map(|p| p.screen().contents())
                    .unwrap_or_default();
                let exited = sh.has_exited();
                panic!("shell output not seen (exited={exited}); screen:\n{screen}");
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    #[test]
    fn dsr_replies_are_sent_in_one_write() {
        struct Writes(Vec<Vec<u8>>);
        impl Write for Writes {
            fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
                self.0.push(buf.to_vec());
                Ok(buf.len())
            }
            fn flush(&mut self) -> std::io::Result<()> {
                Ok(())
            }
        }
        let mut w = Writes(Vec::new());
        let queries = [DsrQuery::CursorPosition, DsrQuery::Status];
        write_dsr_replies(&mut w, &queries, Some((2, 11))).unwrap();
        assert_eq!(w.0, [b"\x1b[3;12R\x1b[0n".to_vec()]);
    }

    #[test]
    fn dsr_scanner_handles_split_and_multiple_queries() {
        let mut s = DsrScanner::default();
        assert_eq!(s.feed(b"hello\x1b["), Vec::<DsrQuery>::new());
        assert_eq!(s.feed(b"6"), Vec::<DsrQuery>::new());
        assert_eq!(s.feed(b"n!"), vec![DsrQuery::CursorPosition]);
        assert_eq!(s.feed(b"\x1b[6m\x1b[5"), Vec::<DsrQuery>::new());
        assert_eq!(s.feed(b"n"), vec![DsrQuery::Status]);
        assert_eq!(
            s.feed(b"a\x1b\x1b[6nb\x1b[5nc\x1b[6n"),
            vec![
                DsrQuery::CursorPosition,
                DsrQuery::Status,
                DsrQuery::CursorPosition
            ]
        );
    }
}

#[cfg(test)]
mod lsof_tests {
    use super::parse_lsof_cwd;

    #[test]
    fn parses_lsof_field_output() {
        assert_eq!(
            parse_lsof_cwd("p123\nfcwd\nn/Users/me/proj dir\n").as_deref(),
            Some("/Users/me/proj dir")
        );
        assert_eq!(parse_lsof_cwd("p123\n"), None);
        assert_eq!(parse_lsof_cwd("p123\nn\n"), None);
    }
}
