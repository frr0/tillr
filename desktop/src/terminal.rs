use crate::icons;
use crate::theme;
use egui::text::LayoutJob;
use egui::{
    Align, Color32, CornerRadius, FontFamily, FontId, Frame, Key, Layout, Margin, RichText,
    ScrollArea, Sense, Stroke, TextEdit, TextFormat, Ui,
};
use std::collections::HashMap;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Instant;
use tokio::io::AsyncReadExt;
use tokio::sync::mpsc;

const MAX_LINES: usize = 2000;
const MAX_HISTORY: usize = 200;

fn detect_shell() -> String {
    if let Ok(sh) = std::env::var("SHELL")
        && !sh.trim().is_empty()
        && Path::new(&sh).exists()
    {
        return sh;
    }
    if Path::new("/usr/bin/zsh").exists() {
        "/usr/bin/zsh".to_string()
    } else if Path::new("/bin/zsh").exists() {
        "/bin/zsh".to_string()
    } else {
        "bash".to_string()
    }
}

/// Terminal key used when no chat session exists yet (home screen with a selected folder).
pub fn folder_terminal_key(cwd: &str) -> String {
    format!("folder:{cwd}")
}

/// Builds the `-c` script for a user command (passed via `$HELM_CMD`).
///
/// The user's rc file is sourced non-interactively so aliases and functions work, and the
/// command goes through `eval` so it is parsed after those aliases are defined. We avoid `-i`
/// on purpose: interactive rc files often `exec tmux` or poke at the (missing) tty.
fn shell_script(shell_path: &str) -> String {
    const CWD_TRAP: &str = "trap 'pwd > \"$HELM_CWD_FILE\" 2>/dev/null' EXIT";
    let rc = match shell_label(shell_path).as_str() {
        "zsh" => "[[ -f ~/.zshrc ]] && source ~/.zshrc >/dev/null 2>&1 </dev/null\n",
        "bash" => {
            "shopt -s expand_aliases\n[ -f ~/.bashrc ] && source ~/.bashrc >/dev/null 2>&1 </dev/null\n"
        }
        _ => "",
    };
    format!("{rc}{CWD_TRAP}\neval \"$HELM_CMD\"")
}

fn shell_label(shell_path: &str) -> String {
    Path::new(shell_path)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("shell")
        .to_string()
}

fn fallback_prompt(cwd: &str) -> String {
    let dir = shorten_home(cwd);
    format!("\x1b[1;36m{dir}\x1b[0m \x1b[1;32m❯\x1b[0m ")
}

/// Splits a rendered prompt into `(optional_top_lines, last_inline_prefix)`.
fn split_prompt_lines(prompt: &str) -> (Option<&str>, &str) {
    let trimmed = prompt.trim_start_matches('\n');
    match trimmed.rfind('\n') {
        Some(idx) => {
            let top = &trimmed[..idx];
            let last = &trimmed[idx + 1..];
            (if top.is_empty() { None } else { Some(top) }, last)
        }
        None => (None, trimmed),
    }
}

async fn fetch_prompt(cwd: &str, status: i32, duration_ms: u128) -> String {
    // 1. Prefer Starship if installed (matches user's ~/.zshrc setup, outputs pure ANSI SGR)
    let starship_out = tokio::process::Command::new("starship")
        .arg("prompt")
        .arg(format!("--status={status}"))
        .arg(format!("--cmd-duration={duration_ms}"))
        .current_dir(cwd)
        .env("TERM", "xterm-256color")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .output()
        .await;

    if let Ok(out) = starship_out
        && out.status.success()
    {
        let s = String::from_utf8_lossy(&out.stdout).to_string();
        if !s.trim().is_empty() {
            return s;
        }
    }

    // 2. Fallback: styled cwd + zsh prompt
    fallback_prompt(cwd)
}

#[derive(Debug, Clone)]
pub enum TermLine {
    CommandHeader {
        prompt: String,
        cmd: String,
        cmd_id: u64,
        exit_code: Option<i32>,
    },
    Output {
        text: String,
        is_stderr: bool,
    },
}

#[derive(Debug, Clone)]
pub struct RunningCmd {
    pub cmd_id: u64,
    pub pgid: Arc<Mutex<Option<u32>>>,
    pub started_at: Instant,
}

#[derive(Debug)]
pub struct SessionTerminal {
    pub cwd: String,
    pub prompt: String,
    pub prompt_requested: bool,
    pub input: String,
    pub history: Vec<String>,
    pub history_idx: Option<usize>,
    pub history_draft: String,
    pub lines: Vec<TermLine>,
    pub running: Option<RunningCmd>,
    pub scroll_to_bottom: bool,
    /// Pending partial line buffer (no trailing newline yet) for stdout/stderr streaming.
    partial_out: String,
    partial_is_stderr: bool,
}

impl SessionTerminal {
    fn new(cwd: String) -> Self {
        let prompt = fallback_prompt(&cwd);
        Self {
            cwd,
            prompt,
            prompt_requested: false,
            input: String::new(),
            history: Vec::new(),
            history_idx: None,
            history_draft: String::new(),
            lines: Vec::new(),
            running: None,
            scroll_to_bottom: false,
            partial_out: String::new(),
            partial_is_stderr: false,
        }
    }

    fn push_output_chunk(&mut self, chunk: &str, is_stderr: bool) {
        if chunk.is_empty() {
            return;
        }
        // If stream switched while a partial line is open, flush the partial line first.
        if !self.partial_out.is_empty() && self.partial_is_stderr != is_stderr {
            let flushed = std::mem::take(&mut self.partial_out);
            self.push_completed_line(flushed, self.partial_is_stderr);
        }
        self.partial_is_stderr = is_stderr;

        for ch in chunk.chars() {
            match ch {
                '\n' => {
                    let line = std::mem::take(&mut self.partial_out);
                    self.push_completed_line(line, is_stderr);
                }
                '\r' => {
                    // Carriage return resets current partial line (handles progress bars).
                    self.partial_out.clear();
                }
                _ => {
                    self.partial_out.push(ch);
                }
            }
        }
        self.scroll_to_bottom = true;
    }

    fn flush_partial(&mut self) {
        if !self.partial_out.is_empty() {
            let line = std::mem::take(&mut self.partial_out);
            self.push_completed_line(line, self.partial_is_stderr);
        }
    }

    fn push_completed_line(&mut self, text: String, is_stderr: bool) {
        self.lines.push(TermLine::Output { text, is_stderr });
        if self.lines.len() > MAX_LINES {
            let excess = self.lines.len() - MAX_LINES;
            self.lines.drain(0..excess);
        }
    }

    fn history_up(&mut self) {
        if self.history.is_empty() {
            return;
        }
        match self.history_idx {
            None => {
                self.history_draft = self.input.clone();
                let idx = self.history.len() - 1;
                self.history_idx = Some(idx);
                self.input = self.history[idx].clone();
            }
            Some(idx) if idx > 0 => {
                let next = idx - 1;
                self.history_idx = Some(next);
                self.input = self.history[next].clone();
            }
            _ => {}
        }
    }

    fn history_down(&mut self) {
        let Some(idx) = self.history_idx else {
            return;
        };
        if idx + 1 < self.history.len() {
            let next = idx + 1;
            self.history_idx = Some(next);
            self.input = self.history[next].clone();
        } else {
            self.history_idx = None;
            self.input = std::mem::take(&mut self.history_draft);
        }
    }
}

enum TermEvent {
    Output {
        session_id: String,
        text: String,
        is_stderr: bool,
    },
    Finished {
        session_id: String,
        cmd_id: u64,
        exit_code: i32,
        new_cwd: Option<String>,
        new_prompt: Option<String>,
    },
    PromptReady {
        session_id: String,
        prompt: String,
    },
}

pub struct TerminalManager {
    shell: String,
    sessions: HashMap<String, SessionTerminal>,
    next_cmd_id: u64,
    tx: mpsc::UnboundedSender<TermEvent>,
    rx: mpsc::UnboundedReceiver<TermEvent>,
}

impl Default for TerminalManager {
    fn default() -> Self {
        Self::new()
    }
}

impl TerminalManager {
    pub fn new() -> Self {
        let (tx, rx) = mpsc::unbounded_channel();
        Self {
            shell: detect_shell(),
            sessions: HashMap::new(),
            next_cmd_id: 1,
            tx,
            rx,
        }
    }

    /// Moves the terminal stored under `from` to `to` (unless `to` already has one), so a
    /// folder terminal opened before the chat existed survives the session creation.
    pub fn adopt(&mut self, from: &str, to: &str) {
        if from == to || self.sessions.contains_key(to) {
            return;
        }
        if let Some(term) = self.sessions.remove(from) {
            if term.running.is_some() {
                // Output events of the running command are routed by key; keep it in place.
                self.sessions.insert(from.to_string(), term);
                return;
            }
            self.sessions.insert(to.to_string(), term);
        }
    }

    pub fn ensure(&mut self, session_id: &str, default_cwd: &str) -> &mut SessionTerminal {
        self.sessions
            .entry(session_id.to_string())
            .or_insert_with(|| SessionTerminal::new(default_cwd.to_string()))
    }

    pub fn ensure_prompt(
        &mut self,
        rt: &tokio::runtime::Handle,
        session_id: &str,
        default_cwd: &str,
    ) {
        let term = self.ensure(session_id, default_cwd);
        if term.prompt_requested {
            return;
        }
        term.prompt_requested = true;
        let cwd = term.cwd.clone();
        let tx = self.tx.clone();
        let sid = session_id.to_string();
        rt.spawn(async move {
            if Path::new(&cwd).is_dir() {
                let prompt = fetch_prompt(&cwd, 0, 0).await;
                let _ = tx.send(TermEvent::PromptReady {
                    session_id: sid,
                    prompt,
                });
            }
        });
    }

    pub fn any_running(&self) -> bool {
        self.sessions.values().any(|s| s.running.is_some())
    }

    /// Drains pending terminal output/completion events. Returns `true` if anything changed.
    pub fn poll(&mut self) -> bool {
        let mut changed = false;
        while let Ok(ev) = self.rx.try_recv() {
            changed = true;
            match ev {
                TermEvent::Output {
                    session_id,
                    text,
                    is_stderr,
                } => {
                    if let Some(term) = self.sessions.get_mut(&session_id) {
                        term.push_output_chunk(&text, is_stderr);
                    }
                }
                TermEvent::PromptReady { session_id, prompt } => {
                    if let Some(term) = self.sessions.get_mut(&session_id) {
                        term.prompt = prompt;
                    }
                }
                TermEvent::Finished {
                    session_id,
                    cmd_id,
                    exit_code,
                    new_cwd,
                    new_prompt,
                } => {
                    if let Some(term) = self.sessions.get_mut(&session_id) {
                        term.flush_partial();
                        if let Some(cwd) = new_cwd
                            && !cwd.is_empty()
                            && Path::new(&cwd).is_dir()
                        {
                            term.cwd = cwd;
                        }
                        if let Some(p) = new_prompt {
                            term.prompt = p;
                        }
                        for line in term.lines.iter_mut().rev() {
                            if let TermLine::CommandHeader {
                                cmd_id: id,
                                exit_code: ec,
                                ..
                            } = line
                                && *id == cmd_id
                            {
                                *ec = Some(exit_code);
                                break;
                            }
                        }
                        if term.running.as_ref().map(|r| r.cmd_id) == Some(cmd_id) {
                            term.running = None;
                        }
                        term.scroll_to_bottom = true;
                    }
                }
            }
        }
        changed
    }

    pub fn clear(&mut self, session_id: &str) {
        if let Some(term) = self.sessions.get_mut(session_id) {
            term.lines.clear();
            term.partial_out.clear();
            term.scroll_to_bottom = true;
        }
    }

    pub fn kill_running(&mut self, session_id: &str) {
        let Some(term) = self.sessions.get_mut(session_id) else {
            return;
        };
        let pgid_opt = term
            .running
            .as_ref()
            .and_then(|r| r.pgid.lock().ok().and_then(|g| *g));
        if let Some(pgid) = pgid_opt {
            let _ = std::process::Command::new("kill")
                .args(["-INT", &format!("-{pgid}")])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status();
            term.push_output_chunk("^C\n", true);
        }
    }

    pub fn run_command(
        &mut self,
        rt: &tokio::runtime::Handle,
        session_id: &str,
        default_cwd: &str,
        raw_cmd: String,
    ) {
        let cmd = raw_cmd.trim().to_string();
        if cmd.is_empty() {
            return;
        }

        let cmd_id = self.next_cmd_id;
        self.next_cmd_id += 1;

        let shell = self.shell.clone();
        let term = self.ensure(session_id, default_cwd);
        if term.running.is_some() {
            return;
        }

        // Record in history (skip consecutive duplicates)
        if term.history.last().map(|s| s.as_str()) != Some(cmd.as_str()) {
            term.history.push(cmd.clone());
            if term.history.len() > MAX_HISTORY {
                term.history.remove(0);
            }
        }
        term.history_idx = None;
        term.history_draft.clear();

        if cmd == "clear" || cmd == "cls" {
            term.lines.clear();
            term.partial_out.clear();
            term.scroll_to_bottom = true;
            return;
        }

        let cwd = if Path::new(&term.cwd).is_dir() {
            term.cwd.clone()
        } else if Path::new(default_cwd).is_dir() {
            term.cwd = default_cwd.to_string();
            default_cwd.to_string()
        } else {
            dirs::home_dir()
                .map(|p| p.to_string_lossy().to_string())
                .unwrap_or_else(|| "/".to_string())
        };

        let prompt_snapshot = term.prompt.clone();
        term.lines.push(TermLine::CommandHeader {
            prompt: prompt_snapshot,
            cmd: cmd.clone(),
            cmd_id,
            exit_code: None,
        });
        if term.lines.len() > MAX_LINES {
            let excess = term.lines.len() - MAX_LINES;
            term.lines.drain(0..excess);
        }
        term.scroll_to_bottom = true;

        let started_at = Instant::now();
        let pgid_slot: Arc<Mutex<Option<u32>>> = Arc::new(Mutex::new(None));
        term.running = Some(RunningCmd {
            cmd_id,
            pgid: pgid_slot.clone(),
            started_at,
        });

        let tx = self.tx.clone();
        let sid = session_id.to_string();
        rt.spawn(async move {
            let cwd_file = std::env::temp_dir().join(format!(
                "helm-term-cwd-{}-{}.txt",
                std::process::id(),
                cmd_id
            ));
            let script = shell_script(&shell);

            let mut std_cmd = std::process::Command::new(&shell);
            std_cmd
                .arg("-c")
                .arg(&script)
                .current_dir(&cwd)
                .env("HELM_CWD_FILE", &cwd_file)
                .env("HELM_CMD", &cmd)
                .env("TERM", "xterm-256color")
                .env("CLICOLOR_FORCE", "1")
                .env("FORCE_COLOR", "1")
                .env("PAGER", "cat")
                .env("GIT_PAGER", "cat")
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .process_group(0);

            let mut tokio_cmd = tokio::process::Command::from(std_cmd);
            let mut child = match tokio_cmd.spawn() {
                Ok(c) => c,
                Err(e) => {
                    let _ = tx.send(TermEvent::Output {
                        session_id: sid.clone(),
                        text: format!("Failed to spawn {shell}: {e}\n"),
                        is_stderr: true,
                    });
                    let _ = tx.send(TermEvent::Finished {
                        session_id: sid,
                        cmd_id,
                        exit_code: 127,
                        new_cwd: None,
                        new_prompt: None,
                    });
                    return;
                }
            };

            if let Some(pid) = child.id()
                && let Ok(mut guard) = pgid_slot.lock()
            {
                *guard = Some(pid);
            }

            let stdout_task = child.stdout.take().map(|mut out| {
                let tx = tx.clone();
                let sid = sid.clone();
                tokio::spawn(async move {
                    let mut buf = [0u8; 4096];
                    loop {
                        match out.read(&mut buf).await {
                            Ok(0) | Err(_) => break,
                            Ok(n) => {
                                let text = String::from_utf8_lossy(&buf[..n]).to_string();
                                let _ = tx.send(TermEvent::Output {
                                    session_id: sid.clone(),
                                    text,
                                    is_stderr: false,
                                });
                            }
                        }
                    }
                })
            });

            let stderr_task = child.stderr.take().map(|mut err| {
                let tx = tx.clone();
                let sid = sid.clone();
                tokio::spawn(async move {
                    let mut buf = [0u8; 4096];
                    loop {
                        match err.read(&mut buf).await {
                            Ok(0) | Err(_) => break,
                            Ok(n) => {
                                let text = String::from_utf8_lossy(&buf[..n]).to_string();
                                let _ = tx.send(TermEvent::Output {
                                    session_id: sid.clone(),
                                    text,
                                    is_stderr: true,
                                });
                            }
                        }
                    }
                })
            });

            let exit_code = match child.wait().await {
                Ok(status) => status.code().unwrap_or(130),
                Err(_) => 1,
            };
            let duration_ms = started_at.elapsed().as_millis();

            if let Some(t) = stdout_task {
                let _ = t.await;
            }
            if let Some(t) = stderr_task {
                let _ = t.await;
            }

            let new_cwd = std::fs::read_to_string(&cwd_file)
                .ok()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());
            let _ = std::fs::remove_file(&cwd_file);

            let effective_cwd = new_cwd.as_deref().unwrap_or(&cwd);
            let new_prompt = if Path::new(effective_cwd).is_dir() {
                Some(fetch_prompt(effective_cwd, exit_code, duration_ms).await)
            } else {
                None
            };

            let _ = tx.send(TermEvent::Finished {
                session_id: sid,
                cmd_id,
                exit_code,
                new_cwd,
                new_prompt,
            });
        });
    }

    /// Simple Tab completion for the last path token in the current `cwd`.
    pub fn complete_path(&mut self, session_id: &str) {
        let Some(term) = self.sessions.get_mut(session_id) else {
            return;
        };
        if let Some(completed) = complete_token_in_dir(&term.input, Path::new(&term.cwd)) {
            term.input = completed;
        }
    }
}

fn complete_token_in_dir(input: &str, cwd: &Path) -> Option<String> {
    let split_idx = input
        .rfind(|c: char| c.is_whitespace())
        .map(|i| i + 1)
        .unwrap_or(0);
    let prefix = &input[..split_idx];
    let token = &input[split_idx..];

    let (dir_part, file_prefix) = match token.rfind('/') {
        Some(idx) => (&token[..=idx], &token[idx + 1..]),
        None => ("", token),
    };

    let search_dir: PathBuf = if dir_part.is_empty() {
        cwd.to_path_buf()
    } else if let Some(rest) = dir_part.strip_prefix("~/") {
        dirs::home_dir()?.join(rest)
    } else if dir_part.starts_with('/') {
        PathBuf::from(dir_part)
    } else {
        cwd.join(dir_part)
    };

    let entries = std::fs::read_dir(&search_dir).ok()?;
    let mut matches: Vec<(String, bool)> = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if !file_prefix.starts_with('.') && name.starts_with('.') {
            continue;
        }
        if name.starts_with(file_prefix) {
            let is_dir = entry.file_type().map(|t| t.is_dir()).unwrap_or(false);
            matches.push((name, is_dir));
        }
    }
    if matches.is_empty() {
        return None;
    }
    matches.sort_by(|a, b| a.0.cmp(&b.0));

    if matches.len() == 1 {
        let (name, is_dir) = &matches[0];
        let suffix = if *is_dir { "/" } else { " " };
        return Some(format!("{prefix}{dir_part}{name}{suffix}"));
    }

    // Multiple matches: extend to longest common prefix
    let mut lcp = matches[0].0.clone();
    for (name, _) in &matches[1..] {
        let common_len = lcp
            .chars()
            .zip(name.chars())
            .take_while(|(a, b)| a == b)
            .map(|(a, _)| a.len_utf8())
            .sum();
        lcp.truncate(common_len);
    }
    if lcp.len() > file_prefix.len() {
        Some(format!("{prefix}{dir_part}{lcp}"))
    } else {
        None
    }
}

pub fn shorten_home(path: &str) -> String {
    if let Some(home) = dirs::home_dir() {
        let home_str = home.to_string_lossy();
        if let Some(rest) = path.strip_prefix(home_str.as_ref()) {
            return if rest.is_empty() {
                "~".to_string()
            } else {
                format!("~{rest}")
            };
        }
    }
    path.to_string()
}

// ---------------------------------------------------------------------------
// ANSI SGR -> egui LayoutJob
// ---------------------------------------------------------------------------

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
        let r = idx / 36;
        let g = (idx % 36) / 6;
        let b = idx % 6;
        let map = |v: u8| if v == 0 { 0 } else { 55 + v * 40 };
        return Color32::from_rgb(map(r), map(g), map(b));
    }
    let gray = 8 + (n - 232) * 10;
    Color32::from_rgb(gray, gray, gray)
}

pub fn ansi_to_layout_job(text: &str, default_color: Color32, font_size: f32) -> LayoutJob {
    let mut job = LayoutJob::default();
    let bytes = text.as_bytes();
    let len = bytes.len();
    let mut i = 0;
    let mut seg_start = 0;

    let mut fg = default_color;
    let mut dim = false;
    let mut italic = false;
    let mut underline = false;

    let push_seg = |job: &mut LayoutJob,
                    slice: &str,
                    fg: Color32,
                    dim: bool,
                    italic: bool,
                    underline: bool| {
        if slice.is_empty() {
            return;
        }
        let color = if dim {
            Color32::from_rgba_unmultiplied(fg.r(), fg.g(), fg.b(), 170)
        } else {
            fg
        };
        job.append(
            slice,
            0.0,
            TextFormat {
                font_id: FontId::new(font_size, FontFamily::Monospace),
                color,
                italics: italic,
                underline: if underline {
                    Stroke::new(1.0_f32, color)
                } else {
                    Stroke::NONE
                },
                ..Default::default()
            },
        );
    };

    while i < len {
        if bytes[i] == 0x1b && i + 1 < len {
            push_seg(&mut job, &text[seg_start..i], fg, dim, italic, underline);
            if bytes[i + 1] == b'[' {
                // CSI sequence: \x1b[ <params> <final byte 0x40..=0x7E>
                let mut j = i + 2;
                while j < len && !(0x40..=0x7e).contains(&bytes[j]) {
                    j += 1;
                }
                if j < len {
                    if bytes[j] == b'm' {
                        let params = &text[i + 2..j];
                        let nums: Vec<u16> = if params.is_empty() {
                            vec![0]
                        } else {
                            params
                                .split(';')
                                .map(|p| p.parse::<u16>().unwrap_or(0))
                                .collect()
                        };
                        let mut k = 0;
                        while k < nums.len() {
                            match nums[k] {
                                0 => {
                                    fg = default_color;
                                    dim = false;
                                    italic = false;
                                    underline = false;
                                }
                                1 => {
                                    dim = false;
                                    if fg == default_color {
                                        fg = theme::TEXT_PRIMARY;
                                    }
                                }
                                2 => dim = true,
                                3 => italic = true,
                                4 => underline = true,
                                22 => dim = false,
                                23 => italic = false,
                                24 => underline = false,
                                30..=37 => fg = ansi_base_color((nums[k] - 30) as u8, false),
                                39 => fg = default_color,
                                90..=97 => fg = ansi_base_color((nums[k] - 90) as u8, true),
                                38 if k + 2 < nums.len() && nums[k + 1] == 5 => {
                                    fg = ansi_256_color(nums[k + 2].min(255) as u8);
                                    k += 2;
                                }
                                38 if k + 4 < nums.len() && nums[k + 1] == 2 => {
                                    fg = Color32::from_rgb(
                                        nums[k + 2].min(255) as u8,
                                        nums[k + 3].min(255) as u8,
                                        nums[k + 4].min(255) as u8,
                                    );
                                    k += 4;
                                }
                                _ => {}
                            }
                            k += 1;
                        }
                    }
                    i = j + 1;
                    seg_start = i;
                    continue;
                }
            } else if bytes[i + 1] == b']' {
                // OSC sequence terminated by BEL (\x07) or ST (\x1b\\)
                let mut j = i + 2;
                while j < len {
                    if bytes[j] == 0x07 {
                        j += 1;
                        break;
                    }
                    if bytes[j] == 0x1b && j + 1 < len && bytes[j + 1] == b'\\' {
                        j += 2;
                        break;
                    }
                    j += 1;
                }
                i = j;
                seg_start = i;
                continue;
            }
        }
        i += 1;
    }

    push_seg(&mut job, &text[seg_start..], fg, dim, italic, underline);
    job
}

// ---------------------------------------------------------------------------
// Bottom Drawer UI (VS Code / IntelliJ style, inline native prompt)
// ---------------------------------------------------------------------------

pub struct DrawerOutcome {
    pub close_requested: bool,
    pub escape_pressed: bool,
}

pub fn draw_terminal_drawer(
    ui: &mut Ui,
    rt: &tokio::runtime::Handle,
    manager: &mut TerminalManager,
    session_id: &str,
    default_cwd: &str,
    focus_input: &mut bool,
) -> DrawerOutcome {
    let mut outcome = DrawerOutcome {
        close_requested: false,
        escape_pressed: false,
    };

    manager.ensure_prompt(rt, session_id, default_cwd);

    let term_id = ui.make_persistent_id(("helm_term_input", session_id));
    let mut run_cmd: Option<String> = None;
    let mut do_kill = false;
    let mut do_clear = false;
    let mut do_tab = false;

    let sh_name = shell_label(&manager.shell);
    let (cwd_full, is_running, elapsed_secs) = {
        let term = manager.ensure(session_id, default_cwd);
        let running_elapsed = term.running.as_ref().map(|r| r.started_at.elapsed().as_secs());
        (term.cwd.clone(), term.running.is_some(), running_elapsed)
    };
    let cwd_short = shorten_home(&cwd_full);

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
                    RichText::new(sh_name.to_uppercase())
                        .size(11.0)
                        .strong()
                        .color(theme::TEXT_PRIMARY),
                );

                // Current folder pill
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

                if let Some(secs) = elapsed_secs {
                    let t = ui.input(|i| i.time);
                    icons::draw_icon(ui, 12.0, theme::ACCENT, |p, r, c| {
                        icons::paint_spinner_arc(p, r, c, t);
                    });
                    ui.label(
                        RichText::new(format!("{secs}s"))
                            .monospace()
                            .size(11.0)
                            .color(theme::AMBER_SOFT),
                    );
                }

                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                    ui.spacing_mut().item_spacing.x = 4.0;

                    if icons::icon_button(
                        ui,
                        22.0,
                        theme::BG_ELEVATED,
                        "Close terminal (Alt+T)",
                        icons::paint_close,
                        theme::TEXT_MUTED,
                        theme::TEXT_PRIMARY,
                    )
                    .clicked()
                    {
                        outcome.close_requested = true;
                    }

                    let clear_btn = ui
                        .add(
                            egui::Button::new(
                                RichText::new("Clear")
                                    .size(11.0)
                                    .color(theme::TEXT_MUTED),
                            )
                            .fill(Color32::TRANSPARENT)
                            .stroke(Stroke::NONE)
                            .corner_radius(CornerRadius::same(6)),
                        )
                        .on_hover_text("Clear output (Ctrl+L)");
                    if clear_btn.hovered() {
                        ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
                    }
                    if clear_btn.clicked() {
                        do_clear = true;
                    }

                    if is_running {
                        let stop_btn = ui
                            .add(
                                egui::Button::new(
                                    RichText::new("Stop")
                                        .size(11.0)
                                        .color(theme::RED),
                                )
                                .fill(Color32::from_rgb(46, 24, 24))
                                .stroke(Stroke::new(1.0_f32, Color32::from_rgb(95, 42, 42)))
                                .corner_radius(CornerRadius::same(theme::RADIUS_PILL)),
                            )
                            .on_hover_text("Interrupt running command (Ctrl+C)");
                        if stop_btn.hovered() {
                            ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
                        }
                        if stop_btn.clicked() {
                            do_kill = true;
                        }
                    }
                });
            });
        });

    // While a command is running, allow Ctrl+C to interrupt when no other text field is focused
    if is_running && !ui.ctx().wants_keyboard_input() {
        ui.input_mut(|i| {
            if i.modifiers.ctrl && i.key_pressed(Key::C) {
                do_kill = true;
                i.consume_key(egui::Modifiers::CTRL, Key::C);
            }
        });
    }

    // 2. Native-style scrollable terminal canvas (output + inline live prompt at the cursor)
    // NOTE: a nested `CentralPanel::show_inside` does not grow the parent panel's ui, so the
    // resizable drawer would persist only its minimum height. Use a frame that claims all space.
    Frame::new()
        .fill(theme::BG_CODE)
        .inner_margin(Margin::symmetric(12, 8))
        .show(ui, |ui| {
            ui.set_min_size(ui.available_size());
            let has_focus = ui.memory(|m| m.has_focus(term_id));
            let mut enter_pressed = false;
            let mut up_pressed = false;
            let mut down_pressed = false;
            let mut ctrl_c = false;
            let mut ctrl_l = false;

            if has_focus {
                ui.input_mut(|i| {
                    if i.key_pressed(Key::Enter) {
                        enter_pressed = true;
                        i.consume_key(egui::Modifiers::NONE, Key::Enter);
                    }
                    if i.key_pressed(Key::ArrowUp) {
                        up_pressed = true;
                        i.consume_key(egui::Modifiers::NONE, Key::ArrowUp);
                    }
                    if i.key_pressed(Key::ArrowDown) {
                        down_pressed = true;
                        i.consume_key(egui::Modifiers::NONE, Key::ArrowDown);
                    }
                    if i.key_pressed(Key::Tab) {
                        do_tab = true;
                        i.consume_key(egui::Modifiers::NONE, Key::Tab);
                    }
                    if i.modifiers.ctrl && i.key_pressed(Key::C) {
                        ctrl_c = true;
                        i.consume_key(egui::Modifiers::CTRL, Key::C);
                    }
                    if i.modifiers.ctrl && i.key_pressed(Key::L) {
                        ctrl_l = true;
                        i.consume_key(egui::Modifiers::CTRL, Key::L);
                    }
                    if i.key_pressed(Key::Escape) {
                        outcome.escape_pressed = true;
                        i.consume_key(egui::Modifiers::NONE, Key::Escape);
                    }
                });
            }

            let term = manager.ensure(session_id, default_cwd);
            if up_pressed {
                term.history_up();
            } else if down_pressed {
                term.history_down();
            }
            if ctrl_l {
                do_clear = true;
            }
            if ctrl_c {
                if is_running {
                    do_kill = true;
                } else {
                    term.input.clear();
                    term.history_idx = None;
                }
            }

            let stick = term.scroll_to_bottom;
            term.scroll_to_bottom = false;

            ScrollArea::vertical()
                .id_salt(("helm_term_scroll", session_id))
                .auto_shrink([false, false])
                .stick_to_bottom(true)
                .show(ui, |ui| {
                    ui.spacing_mut().item_spacing.y = 2.0;

                    for (idx, line) in term.lines.iter().enumerate() {
                        match line {
                            TermLine::CommandHeader {
                                prompt,
                                cmd,
                                exit_code,
                                ..
                            } => {
                                if idx > 0 {
                                    ui.add_space(6.0);
                                }
                                let (top_lines, inline_prefix) = split_prompt_lines(prompt);
                                if let Some(top) = top_lines {
                                    let job = ansi_to_layout_job(top, theme::TEXT_BODY, 12.5);
                                    ui.add(egui::Label::new(job).wrap().selectable(true));
                                }
                                ui.horizontal_wrapped(|ui| {
                                    ui.spacing_mut().item_spacing.x = 0.0;
                                    let pjob =
                                        ansi_to_layout_job(inline_prefix, theme::TEXT_BODY, 12.5);
                                    ui.add(egui::Label::new(pjob).selectable(true));
                                    ui.add(
                                        egui::Label::new(
                                            RichText::new(cmd)
                                                .monospace()
                                                .size(12.5)
                                                .color(theme::TEXT_PRIMARY),
                                        )
                                        .selectable(true),
                                    );
                                    if let Some(code) = exit_code
                                        && *code != 0
                                    {
                                        ui.add_space(8.0);
                                        ui.label(
                                            RichText::new(format!("exit {code}"))
                                                .monospace()
                                                .size(10.5)
                                                .color(theme::RED),
                                        );
                                    }
                                });
                            }
                            TermLine::Output { text, is_stderr } => {
                                let base = if *is_stderr {
                                    Color32::from_rgb(235, 165, 155)
                                } else {
                                    theme::TEXT_BODY
                                };
                                let job = ansi_to_layout_job(text, base, 12.0);
                                ui.add(egui::Label::new(job).wrap().selectable(true));
                            }
                        }
                    }

                    if !term.partial_out.is_empty() {
                        let base = if term.partial_is_stderr {
                            Color32::from_rgb(235, 165, 155)
                        } else {
                            theme::TEXT_BODY
                        };
                        let job = ansi_to_layout_job(&term.partial_out, base, 12.0);
                        ui.add(egui::Label::new(job).wrap().selectable(true));
                    }

                    // Inline live shell prompt (right at the top when empty, or right after output)
                    if !is_running {
                        if !term.lines.is_empty() {
                            ui.add_space(6.0);
                        }
                        let prompt_str = term.prompt.clone();
                        let (top_lines, inline_prefix) = split_prompt_lines(&prompt_str);
                        if let Some(top) = top_lines {
                            let job = ansi_to_layout_job(top, theme::TEXT_BODY, 12.5);
                            ui.add(egui::Label::new(job).wrap().selectable(true));
                        }

                        let resp = ui
                            .horizontal(|ui| {
                                ui.spacing_mut().item_spacing.x = 0.0;
                                let pjob =
                                    ansi_to_layout_job(inline_prefix, theme::TEXT_BODY, 12.5);
                                ui.add(egui::Label::new(pjob));

                                ui.add_sized(
                                    [ui.available_width().max(40.0), 18.0],
                                    TextEdit::singleline(&mut term.input)
                                        .id(term_id)
                                        .frame(false)
                                        .font(FontId::new(12.5, FontFamily::Monospace))
                                        .text_color(theme::TEXT_PRIMARY),
                                )
                            })
                            .inner;

                        if *focus_input {
                            resp.request_focus();
                            *focus_input = false;
                        }
                        if outcome.escape_pressed {
                            resp.surrender_focus();
                        }
                        if enter_pressed {
                            let cmd = std::mem::take(&mut term.input);
                            if !cmd.trim().is_empty() {
                                run_cmd = Some(cmd);
                            }
                            *focus_input = true;
                        }

                        // Clicking empty space below the prompt focuses the input like a real terminal
                        let rem = ui.available_size();
                        if rem.y > 4.0 {
                            let (_, bg_resp) = ui.allocate_exact_size(rem, Sense::click());
                            if bg_resp.clicked() {
                                resp.request_focus();
                            }
                        }
                    }

                    if stick {
                        ui.scroll_to_cursor(Some(Align::BOTTOM));
                    }
                });
        });

    if do_tab {
        manager.complete_path(session_id);
        *focus_input = true;
    }
    if do_clear {
        manager.clear(session_id);
        *focus_input = true;
    }
    if do_kill {
        manager.kill_running(session_id);
    }
    if let Some(cmd) = run_cmd {
        manager.run_command(rt, session_id, default_cwd, cmd);
        *focus_input = true;
    }

    outcome
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ansi_strips_and_colors_sgr() {
        let job = ansi_to_layout_job("\x1b[32mok\x1b[0m plain", theme::TEXT_BODY, 12.0);
        assert_eq!(job.text, "ok plain");
        assert_eq!(job.sections.len(), 2);
        assert_eq!(job.sections[0].format.color, ansi_base_color(2, false));
        assert_eq!(job.sections[1].format.color, theme::TEXT_BODY);
    }

    #[test]
    fn splits_multiline_starship_prompt() {
        let p = "\n\x1b[1;36mshellgui\x1b[0m on main\n\x1b[1;32m❯\x1b[0m ";
        let (top, last) = split_prompt_lines(p);
        assert_eq!(top, Some("\x1b[1;36mshellgui\x1b[0m on main"));
        assert_eq!(last, "\x1b[1;32m❯\x1b[0m ");
    }

    #[test]
    fn shell_script_sources_rc_and_evals_command() {
        let zsh = shell_script("/usr/bin/zsh");
        assert!(zsh.starts_with("[[ -f ~/.zshrc ]] && source ~/.zshrc"));
        assert!(zsh.ends_with("eval \"$HELM_CMD\""));
        assert!(!zsh.contains(" -i"));
        let bash = shell_script("/bin/bash");
        assert!(bash.starts_with("shopt -s expand_aliases"));
        assert!(bash.contains("source ~/.bashrc"));
        let sh = shell_script("/bin/sh");
        assert!(sh.starts_with("trap "));
    }

    #[test]
    fn adopt_moves_folder_terminal_to_session() {
        let mut m = TerminalManager::new();
        let key = folder_terminal_key("/tmp");
        m.ensure(&key, "/tmp").history.push("ls".into());
        m.adopt(&key, "sess-1");
        assert!(!m.sessions.contains_key(&key));
        assert_eq!(m.sessions["sess-1"].history, vec!["ls".to_string()]);

        // An existing session terminal is never overwritten.
        m.ensure(&key, "/tmp").history.push("pwd".into());
        m.adopt(&key, "sess-1");
        assert_eq!(m.sessions["sess-1"].history, vec!["ls".to_string()]);
        assert!(m.sessions.contains_key(&key));
    }

    #[test]
    fn carriage_return_replaces_partial_line() {
        let mut t = SessionTerminal::new("/tmp".into());
        t.push_output_chunk("10%\r50%\r100%\n", false);
        assert_eq!(t.lines.len(), 1);
        match &t.lines[0] {
            TermLine::Output { text, .. } => assert_eq!(text, "100%"),
            other => panic!("unexpected {other:?}"),
        }
    }

    #[test]
    fn history_navigation_preserves_draft() {
        let mut t = SessionTerminal::new("/tmp".into());
        t.history = vec!["ls".into(), "git status".into()];
        t.input = "car".into();
        t.history_up();
        assert_eq!(t.input, "git status");
        t.history_up();
        assert_eq!(t.input, "ls");
        t.history_down();
        assert_eq!(t.input, "git status");
        t.history_down();
        assert_eq!(t.input, "car");
    }
}
