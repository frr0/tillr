//! `/extensions` › Browse: public skill and MCP catalogs. State, keys, drawing and the URL opener;
//! the app wires the daemon calls. Catalog text is untrusted and is cleaned before drawing.

use crate::client::BrowseError;
use crate::extensions::{ExtView, view_title};
use crate::protocol::{
    AgentType, BrowseItem, BrowseKind, BrowsePreview, BrowsePreviewVariable, BrowseResponse,
};
use crate::theme;
use crossterm::event::{KeyCode, KeyEvent, KeyModifiers};
use ratatui::Frame;
use ratatui::layout::Rect;
use ratatui::style::{Color, Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{Block, Borders, Clear, Paragraph};
use std::collections::BTreeMap;
use unicode_width::UnicodeWidthChar;

pub const PAGE: usize = 50;
const MAX_WIDTH: u16 = 80;
/// Matches daemon `q.length > 200` (`server.ts`).
const MAX_QUERY_UTF16: usize = 200;
/// Matches daemon `MAX_VALUE` (`browseMcp.ts`).
const MAX_VAR_UTF16: usize = 4096;
/// Matches `MANAGED_MCP_REDACTED` (`packages/shared/src/protocol.ts`).
const REDACTED: &str = "********";
const TRUST_NOTE: &str =
    "Skills are instructions your agents will follow. Install only what you trust.";
const NOTHING_RUNS: &str = "Nothing runs by itself";

/// The button highlighted on the confirmation screen.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum Choice {
    /// Always the initial one, so a held or repeated Enter can never install.
    #[default]
    Cancel,
    /// "Install", or "Open repo" when it cannot be installed.
    Proceed,
}

#[derive(Debug, Clone)]
pub struct ConfirmResume {
    pub id: String,
    pub preview: Box<BrowsePreview>,
    pub choice: Choice,
    pub values: BTreeMap<String, String>,
    pub var_selected: Option<usize>,
}

#[derive(Debug, Clone, Default)]
pub enum Screen {
    #[default]
    List,
    Previewing {
        seq: u64,
        id: String,
        name: String,
    },
    Confirm {
        id: String,
        preview: Box<BrowsePreview>,
        choice: Choice,
        /// Current values for `editable` variables, keyed by variable name.
        values: BTreeMap<String, String>,
        /// Focused editable variable index (into editable variables), or `None` when buttons are focused.
        var_selected: Option<usize>,
        /// Whether inline text input is active on the focused non-choices editable variable.
        var_editing: bool,
        /// Validation hint shown in the confirm footer when install is blocked.
        error: Option<String>,
    },
    Installing {
        seq: u64,
        name: String,
        /// Preserved confirm state so recoverable errors (e.g. HTTP 400) keep entered values.
        resume: Option<Box<ConfirmResume>>,
    },
    /// A preview or install failed; the preview can be requested again.
    Failed {
        id: String,
        name: String,
        message: String,
    },
}

#[derive(Debug, Clone, Default)]
pub struct BrowseState {
    pub kind: BrowseKind,
    pub query: String,
    /// The search entry has the keyboard.
    pub editing: bool,
    pub items: Vec<BrowseItem>,
    pub total: usize,
    pub source_name: String,
    pub source_url: String,
    pub stale: bool,
    pub loading: bool,
    pub error: Option<String>,
    /// The daemon answered 404: it cannot browse this kind.
    pub unsupported: bool,
    /// Sequence of the latest list request; older answers are dropped.
    pub seq: u64,
    appending: bool,
    pub selected: usize,
    pub screen: Screen,
    pub notice: Option<String>,
}

/// What the app has to do after a key.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Effect {
    None,
    /// Leave Browse for the settings.
    Close,
    View {
        back: bool,
    },
    Load {
        seq: u64,
        offset: usize,
    },
    Preview {
        seq: u64,
        id: String,
    },
    /// The user explicitly chose Install; the app calls `start_install` when it sends it.
    Install {
        id: String,
        name: String,
        preview_id: String,
        values: Option<BTreeMap<String, String>>,
    },
    Open(String),
    Message(&'static str),
}

fn next(seq: &mut u64) -> u64 {
    *seq += 1;
    *seq
}

pub fn installable(p: &BrowsePreview) -> bool {
    p.blocked.is_none() && p.preview_id.as_deref().is_some_and(|i| !i.is_empty())
}

fn push_capped_utf16(target: &mut String, ch: char, cap: usize) {
    if target.encode_utf16().count() + ch.len_utf16() <= cap {
        target.push(ch);
    }
}

fn push_str_capped_utf16(target: &mut String, text: &str, cap: usize) {
    let mut used = target.encode_utf16().count();
    for c in text.chars() {
        let len = c.len_utf16();
        if used + len > cap {
            break;
        }
        target.push(c);
        used += len;
    }
}

fn is_valid_default(v: &BrowsePreviewVariable, val: &str) -> bool {
    if val.is_empty() {
        return true;
    }
    val.encode_utf16().count() <= MAX_VAR_UTF16
        && val != REDACTED
        && !val.chars().any(is_hidden)
        && (v.choices.is_empty() || v.choices.iter().any(|c| c == val))
}

/// Initializes editable variable values from their declared defaults when valid for daemon `checkValues`.
pub fn initial_values(p: &BrowsePreview) -> BTreeMap<String, String> {
    let mut values = BTreeMap::new();
    for v in &p.variables {
        if v.editable {
            let def = v
                .default
                .as_deref()
                .filter(|d| is_valid_default(v, d))
                .unwrap_or("");
            values.insert(v.name.clone(), def.to_string());
        }
    }
    values
}

/// Returns the non-empty values of editable variables to send in `BrowseInstallRequest.values`.
/// Non-editable variables and empty values are omitted to match daemon `checkValues`.
pub fn build_install_values(
    p: &BrowsePreview,
    values: &BTreeMap<String, String>,
) -> Option<BTreeMap<String, String>> {
    let map: BTreeMap<String, String> = p
        .variables
        .iter()
        .filter(|v| v.editable)
        .filter_map(|v| {
            let val = values.get(&v.name)?.as_str();
            (!val.is_empty()).then(|| (v.name.clone(), val.to_string()))
        })
        .collect();
    (!map.is_empty()).then_some(map)
}

/// Validates editable variable values against daemon `checkValues` rules.
fn validate_values(
    p: &BrowsePreview,
    values: &BTreeMap<String, String>,
) -> Option<(usize, String)> {
    p.variables
        .iter()
        .filter(|v| v.editable)
        .enumerate()
        .find_map(|(idx, v)| {
            let val = values.get(&v.name).map_or("", String::as_str);
            let name = clean(&v.name);
            if val.is_empty() {
                return v.required.then(|| (idx, format!("{name} is required")));
            }
            if val.encode_utf16().count() > MAX_VAR_UTF16 {
                return Some((idx, format!("{name} is too long (max {MAX_VAR_UTF16})")));
            }
            if val == REDACTED || val.chars().any(is_hidden) {
                return Some((idx, format!("Invalid value for {name}")));
            }
            if !v.choices.is_empty() && !v.choices.iter().any(|c| c == val) {
                let allowed = v
                    .choices
                    .iter()
                    .map(|c| clean(c))
                    .collect::<Vec<_>>()
                    .join(", ");
                return Some((idx, format!("{name} must be one of: {allowed}")));
            }
            None
        })
}

fn cycle_choice(choices: &[String], current: &str, required: bool, forward: bool) -> String {
    if choices.is_empty() {
        return current.to_string();
    }
    let n = choices.len();
    let found = choices.iter().position(|c| c == current);
    if required {
        let next_idx = match found {
            Some(i) if forward => (i + 1) % n,
            Some(i) => (i + n - 1) % n,
            None if forward => 0,
            None => n - 1,
        };
        return choices[next_idx].clone();
    }
    // Optional choice variables cycle through "" (unset) and each declared choice.
    let next_pos = if current.is_empty() {
        if forward { 1 } else { n }
    } else if let Some(i) = found {
        let pos = i + 1;
        if forward {
            (pos + 1) % (n + 1)
        } else {
            (pos + n) % (n + 1)
        }
    } else if forward {
        1
    } else {
        n
    };
    if next_pos == 0 {
        String::new()
    } else {
        choices[next_pos - 1].clone()
    }
}

fn mask_secret(val: &str) -> String {
    "*".repeat(val.chars().count())
}

fn editable_var(p: &BrowsePreview, idx: usize) -> Option<&BrowsePreviewVariable> {
    p.variables.iter().filter(|v| v.editable).nth(idx)
}

fn plural_kind(kind: BrowseKind) -> &'static str {
    match kind {
        BrowseKind::Skill => "skills",
        BrowseKind::Mcp => "MCP servers",
    }
}

impl BrowseState {
    /// Starts a list request; `offset == 0` replaces the rows.
    pub fn begin_load(&mut self, seq: &mut u64, offset: usize) -> Effect {
        self.appending = offset > 0;
        if !self.appending {
            self.items.clear();
            self.total = 0;
            self.selected = 0;
            self.stale = false;
            self.source_name.clear();
            self.source_url.clear();
        }
        self.loading = true;
        self.error = None;
        self.unsupported = false;
        self.seq = next(seq);
        Effect::Load {
            seq: self.seq,
            offset,
        }
    }

    pub fn apply_list(&mut self, seq: u64, result: Result<BrowseResponse, BrowseError>) {
        if seq != self.seq {
            return;
        }
        self.loading = false;
        match result {
            Ok(resp) => {
                let empty = resp.items.is_empty();
                if self.appending {
                    self.items.extend(resp.items);
                } else {
                    self.items = resp.items;
                }
                // An empty page ends the list whatever the daemon counted.
                self.total = if empty { self.items.len() } else { resp.total };
                self.source_name = resp.source.name;
                self.source_url = resp.source.url;
                self.stale = resp.stale;
                self.selected = self.selected.min(self.rows().saturating_sub(1));
            }
            Err(err) if err.status == Some(404) => self.unsupported = true,
            Err(err) => self.error = Some(err.message),
        }
    }

    pub fn apply_preview(&mut self, seq: u64, result: Result<BrowsePreview, BrowseError>) {
        let Screen::Previewing {
            seq: want,
            id,
            name,
        } = &self.screen
        else {
            return;
        };
        if *want != seq {
            return;
        }
        let (id, name) = (id.clone(), name.clone());
        self.screen = match result {
            Ok(preview) => {
                let values = initial_values(&preview);
                Screen::Confirm {
                    id,
                    preview: Box::new(preview),
                    choice: Choice::Cancel,
                    values,
                    var_selected: None,
                    var_editing: false,
                    error: None,
                }
            }
            Err(err) => Screen::Failed {
                id,
                name,
                message: err.message,
            },
        };
    }

    pub fn start_install(&mut self, seq: u64, name: String) {
        let resume = match std::mem::take(&mut self.screen) {
            Screen::Confirm {
                id,
                preview,
                choice,
                values,
                var_selected,
                ..
            } => Some(Box::new(ConfirmResume {
                id,
                preview,
                choice,
                values,
                var_selected,
            })),
            _ => None,
        };
        self.screen = Screen::Installing { seq, name, resume };
    }

    pub fn finish_install(
        &mut self,
        seq: u64,
        kind: BrowseKind,
        id: &str,
        error: Option<&BrowseError>,
    ) {
        if error.is_none() && kind == self.kind {
            for item in self.items.iter_mut().filter(|i| i.id == id) {
                item.installed = true;
            }
        }
        let Screen::Installing { seq: want, .. } = &self.screen else {
            return;
        };
        if *want != seq {
            return;
        }
        let Screen::Installing { name, resume, .. } = std::mem::take(&mut self.screen) else {
            unreachable!()
        };
        match error {
            None => {
                self.notice = Some(format!(
                    "Installed {}. Available in new chats.",
                    clean(&name)
                ));
                self.screen = Screen::List;
            }
            // HTTP 400 validation errors and transient transport errors leave `previewId` alive;
            // restore Confirm so the user does not lose entered variable values.
            Some(err)
                if matches!(err.status, Some(400) | None)
                    && let Some(r) = resume =>
            {
                self.screen = Screen::Confirm {
                    id: r.id,
                    preview: r.preview,
                    choice: r.choice,
                    values: r.values,
                    var_selected: r.var_selected,
                    var_editing: false,
                    error: Some(clean(&err.message)),
                };
            }
            Some(err) => {
                self.screen = Screen::Failed {
                    id: id.to_string(),
                    name,
                    message: err.message.clone(),
                };
            }
        }
    }

    fn has_more(&self) -> bool {
        !self.items.is_empty() && self.items.len() < self.total
    }

    /// Selectable rows: the items, plus "Load more".
    fn rows(&self) -> usize {
        self.items.len() + usize::from(self.has_more())
    }

    pub fn paste(&mut self, text: &str) {
        if self.editing {
            push_str_capped_utf16(&mut self.query, &clean(text), MAX_QUERY_UTF16);
            return;
        }
        if let Screen::Confirm {
            preview,
            values,
            var_selected: Some(idx),
            var_editing: true,
            error,
            ..
        } = &mut self.screen
            && installable(preview)
            && let Some(v) = editable_var(preview, *idx)
            && v.choices.is_empty()
        {
            let cleaned = clean_value_paste(text);
            let entry = values.entry(v.name.clone()).or_default();
            push_str_capped_utf16(entry, &cleaned, MAX_VAR_UTF16);
            *error = None;
        }
    }

    pub fn handle_key(&mut self, key: KeyEvent, seq: &mut u64, scroll: &mut usize) -> Effect {
        if key
            .modifiers
            .intersects(KeyModifiers::CONTROL | KeyModifiers::ALT)
        {
            return Effect::None;
        }
        match self.screen {
            Screen::List if self.editing => self.search_key(key, seq),
            Screen::List => self.list_key(key, seq, scroll),
            Screen::Previewing { .. } | Screen::Installing { .. } => match key.code {
                KeyCode::Esc => {
                    self.screen = Screen::List;
                    Effect::None
                }
                KeyCode::Tab | KeyCode::BackTab
                    if matches!(self.screen, Screen::Previewing { .. }) =>
                {
                    Effect::View {
                        back: key.code == KeyCode::BackTab,
                    }
                }
                _ => Effect::None,
            },
            Screen::Confirm { .. } => self.confirm_key(key, scroll),
            Screen::Failed { ref id, .. } => match key.code {
                KeyCode::Esc => {
                    self.screen = Screen::List;
                    Effect::None
                }
                KeyCode::Enter | KeyCode::Char('r') => {
                    let id = id.clone();
                    self.begin_preview(seq, id)
                }
                _ => Effect::None,
            },
        }
    }

    fn begin_preview(&mut self, seq: &mut u64, id: String) -> Effect {
        let name = self
            .items
            .iter()
            .find(|i| i.id == id)
            .map_or_else(|| id.clone(), |i| i.name.clone());
        let seq = next(seq);
        self.notice = None;
        self.screen = Screen::Previewing {
            seq,
            id: id.clone(),
            name,
        };
        Effect::Preview { seq, id }
    }

    fn search_key(&mut self, key: KeyEvent, seq: &mut u64) -> Effect {
        match key.code {
            KeyCode::Enter => {
                self.editing = false;
                return self.begin_load(seq, 0);
            }
            KeyCode::Esc => self.editing = false,
            KeyCode::Backspace => {
                self.query.pop();
            }
            KeyCode::Char(c) if !is_hidden(c) => {
                push_capped_utf16(&mut self.query, c, MAX_QUERY_UTF16);
            }
            _ => {}
        }
        Effect::None
    }

    fn list_key(&mut self, key: KeyEvent, seq: &mut u64, scroll: &mut usize) -> Effect {
        match key.code {
            KeyCode::Esc => Effect::Close,
            KeyCode::Tab => Effect::View { back: false },
            KeyCode::BackTab => Effect::View { back: true },
            KeyCode::Down | KeyCode::Char('j') => {
                self.selected = (self.selected + 1).min(self.rows().saturating_sub(1));
                Effect::None
            }
            KeyCode::Up | KeyCode::Char('k') => {
                self.selected = self.selected.saturating_sub(1);
                Effect::None
            }
            KeyCode::Char('/') => {
                self.editing = true;
                self.notice = None;
                Effect::None
            }
            KeyCode::Char('t') => {
                self.kind = match self.kind {
                    BrowseKind::Skill => BrowseKind::Mcp,
                    BrowseKind::Mcp => BrowseKind::Skill,
                };
                self.notice = None;
                *scroll = 0;
                self.begin_load(seq, 0)
            }
            KeyCode::Char('r') if !self.loading => {
                let offset = if self.error.is_some() && !self.items.is_empty() {
                    self.items.len()
                } else {
                    0
                };
                self.begin_load(seq, offset)
            }
            KeyCode::Char('o') => match self.items.get(self.selected) {
                Some(item) => open_effect(&item.url),
                None => Effect::None,
            },
            KeyCode::Enter => {
                if self.items.is_empty() {
                    return if self.error.is_some() {
                        self.begin_load(seq, 0)
                    } else {
                        Effect::None
                    };
                }
                let Some(item) = self.items.get(self.selected) else {
                    return if self.loading {
                        Effect::None
                    } else {
                        self.begin_load(seq, self.items.len())
                    };
                };
                if item.installed {
                    Effect::Message("Already installed")
                } else if !item.installable {
                    open_effect(&item.url)
                } else {
                    let id = item.id.clone();
                    *scroll = 0;
                    self.begin_preview(seq, id)
                }
            }
            _ => Effect::None,
        }
    }

    fn confirm_key(&mut self, key: KeyEvent, scroll: &mut usize) -> Effect {
        let Screen::Confirm {
            id,
            preview,
            choice,
            values,
            var_selected,
            var_editing,
            error,
        } = &mut self.screen
        else {
            return Effect::None;
        };
        let can_edit = installable(preview);
        if !can_edit {
            *var_selected = None;
            *var_editing = false;
        }
        if *var_editing {
            let Some(idx) = *var_selected else {
                *var_editing = false;
                return Effect::None;
            };
            let Some(v) = editable_var(preview, idx) else {
                *var_editing = false;
                return Effect::None;
            };
            match key.code {
                KeyCode::Enter | KeyCode::Esc => *var_editing = false,
                KeyCode::Backspace => {
                    values.entry(v.name.clone()).or_default().pop();
                    *error = None;
                }
                KeyCode::Char(c) if !is_hidden(c) => {
                    let entry = values.entry(v.name.clone()).or_default();
                    push_capped_utf16(entry, c, MAX_VAR_UTF16);
                    *error = None;
                }
                _ => {}
            }
            return Effect::None;
        }
        let edit_count = if can_edit {
            preview.variables.iter().filter(|v| v.editable).count()
        } else {
            0
        };
        match key.code {
            KeyCode::Tab if edit_count > 0 => {
                *var_selected = match *var_selected {
                    None => Some(0),
                    Some(i) if i + 1 < edit_count => Some(i + 1),
                    Some(_) => None,
                };
                return Effect::None;
            }
            KeyCode::BackTab if edit_count > 0 => {
                *var_selected = match *var_selected {
                    None => Some(edit_count - 1),
                    Some(0) => None,
                    Some(i) => Some(i - 1),
                };
                return Effect::None;
            }
            KeyCode::Esc => {
                self.screen = Screen::List;
                return Effect::None;
            }
            KeyCode::PageDown => {
                *scroll = scroll.saturating_add(10);
                return Effect::None;
            }
            KeyCode::PageUp => {
                *scroll = scroll.saturating_sub(10);
                return Effect::None;
            }
            _ => {}
        }
        if let Some(idx) = *var_selected {
            let Some(v) = editable_var(preview, idx) else {
                *var_selected = None;
                return Effect::None;
            };
            match key.code {
                KeyCode::Down | KeyCode::Char('j') => {
                    *var_selected = (idx + 1 < edit_count).then_some(idx + 1);
                }
                KeyCode::Up | KeyCode::Char('k') => {
                    *var_selected = idx.checked_sub(1);
                }
                KeyCode::Right | KeyCode::Enter if !v.choices.is_empty() => {
                    let cur = values.get(&v.name).map_or("", String::as_str);
                    let next_val = cycle_choice(&v.choices, cur, v.required, true);
                    values.insert(v.name.clone(), next_val);
                    *error = None;
                }
                KeyCode::Left if !v.choices.is_empty() => {
                    let cur = values.get(&v.name).map_or("", String::as_str);
                    let next_val = cycle_choice(&v.choices, cur, v.required, false);
                    values.insert(v.name.clone(), next_val);
                    *error = None;
                }
                KeyCode::Backspace if !v.choices.is_empty() && !v.required => {
                    values.insert(v.name.clone(), String::new());
                    *error = None;
                }
                KeyCode::Enter if v.choices.is_empty() => {
                    *var_editing = true;
                    *error = None;
                }
                KeyCode::Backspace if v.choices.is_empty() => {
                    values.entry(v.name.clone()).or_default().pop();
                    *error = None;
                }
                _ => {}
            }
            return Effect::None;
        }
        match key.code {
            KeyCode::Down | KeyCode::Char('j') => *scroll = scroll.saturating_add(1),
            KeyCode::Up | KeyCode::Char('k') => *scroll = scroll.saturating_sub(1),
            KeyCode::Left => *choice = Choice::Cancel,
            KeyCode::Right => *choice = Choice::Proceed,
            KeyCode::Char('o') => return open_effect(&preview.source.url),
            KeyCode::Enter => match choice {
                Choice::Cancel => self.screen = Screen::List,
                Choice::Proceed => {
                    if !installable(preview) {
                        return open_effect(&preview.source.url);
                    }
                    if let Some((idx, msg)) = validate_values(preview, values) {
                        *error = Some(msg);
                        *var_selected = Some(idx);
                        return Effect::None;
                    }
                    return Effect::Install {
                        id: id.clone(),
                        name: preview.name.clone(),
                        preview_id: preview.preview_id.clone().unwrap_or_default(),
                        values: build_install_values(preview, values),
                    };
                }
            },
            _ => {}
        }
        Effect::None
    }
}

fn open_effect(url: &str) -> Effect {
    if allowed_url(url) {
        Effect::Open(url.to_string())
    } else {
        Effect::Message("Only https links can be opened")
    }
}

// ---------------------------------------------------------------------------
// URL opener

/// Only plain `https://` links are handed to the system opener.
pub fn allowed_url(url: &str) -> bool {
    url.strip_prefix("https://").is_some_and(|rest| {
        !rest.is_empty() && !url.chars().any(|c| c.is_whitespace() || is_hidden(c))
    })
}

/// Opens `url` in the system browser, without a shell and without touching the terminal.
pub fn open_url(url: &str) -> anyhow::Result<()> {
    use std::process::{Command, Stdio};
    anyhow::ensure!(allowed_url(url), "not an https link");
    let mut cmd = if cfg!(target_os = "macos") {
        Command::new("open")
    } else if cfg!(windows) {
        let mut c = Command::new("rundll32");
        c.arg("url.dll,FileProtocolHandler");
        c
    } else {
        Command::new("xdg-open")
    };
    cmd.arg(url)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    // A terminal browser in a background group cannot take over the TUI.
    #[cfg(unix)]
    std::os::unix::process::CommandExt::process_group(&mut cmd, 0);
    let mut child = cmd.spawn()?;
    // Reap it so no zombie stays behind.
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(())
}

// ---------------------------------------------------------------------------
// Untrusted text

fn is_hidden(c: char) -> bool {
    c.is_control()
        || matches!(
            c,
            '\u{00ad}'
                | '\u{061c}'
                | '\u{180e}'
                | '\u{200b}'..='\u{200f}'
                | '\u{2028}'..='\u{202e}'
                | '\u{2060}'..='\u{206f}'
                | '\u{feff}'
                | '\u{fff9}'..='\u{fffb}'
                | '\u{e0000}'..='\u{e007f}'
        )
}

/// Prose: drops ANSI escapes, control and bidi characters; converts line breaks and tabs to spaces.
pub fn clean(text: &str) -> String {
    clean_inner(text, true)
}

/// Variable value paste: strips ANSI escapes, line breaks, tabs, and hidden chars without inserting spaces.
fn clean_value_paste(text: &str) -> String {
    clean_inner(text, false)
}

fn clean_inner(text: &str, breaks_to_space: bool) -> String {
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        let introducer = match c {
            '\u{1b}' => chars.next(),
            '\u{9b}' => Some('['),
            '\u{9d}' => Some(']'),
            '\n' | '\r' | '\t' => {
                if breaks_to_space {
                    out.push(' ');
                }
                continue;
            }
            c => {
                if !is_hidden(c) {
                    out.push(c);
                }
                continue;
            }
        };
        match introducer {
            // CSI: parameters up to the final byte.
            Some('[') => {
                for c in chars.by_ref() {
                    if ('\u{40}'..='\u{7e}').contains(&c) {
                        break;
                    }
                }
            }
            // OSC and the other strings: up to BEL or ST.
            Some(']' | 'P' | 'X' | '^' | '_') => {
                while let Some(c) = chars.next() {
                    if c == '\u{7}' || c == '\u{9c}' {
                        break;
                    }
                    if c == '\u{1b}' {
                        chars.next_if_eq(&'\\');
                        break;
                    }
                }
            }
            _ => {}
        }
    }
    out
}

/// Commands and paths: nothing is removed, hidden characters are shown as escapes.
fn visible(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for c in text.chars() {
        if c == '\t' {
            out.push_str("    ");
        } else if is_hidden(c) {
            out.extend(c.escape_default());
        } else {
            out.push(c);
        }
    }
    out
}

/// Splits into rows of at most `width` columns, at a space when there is one, keeping all text.
fn wrap(text: &str, width: usize) -> Vec<String> {
    let width = width.max(2);
    let mut out = Vec::new();
    let mut row = String::new();
    let mut used = 0;
    for c in text.chars() {
        let w = c.width().unwrap_or(0);
        if used + w > width {
            let cut = row.rfind(' ').map(|i| i + 1).filter(|&i| i > width / 2);
            let rest = cut.map(|i| row.split_off(i)).unwrap_or_default();
            out.push(std::mem::replace(&mut row, rest));
            used = row.chars().map(|c| c.width().unwrap_or(0)).sum();
        }
        row.push(c);
        used += w;
    }
    out.push(row);
    out
}

fn truncate(text: &str, width: usize) -> String {
    let total: usize = text.chars().map(|c| c.width().unwrap_or(0)).sum();
    if total <= width {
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
    out.push('…');
    out
}

fn size_label(bytes: u64) -> String {
    match bytes {
        0..1024 => format!("{bytes} B"),
        1024..1_048_576 => format!("{:.1} KB", bytes as f64 / 1024.0),
        _ => format!("{:.1} MB", bytes as f64 / 1_048_576.0),
    }
}

// ---------------------------------------------------------------------------
// Drawing

fn fg(color: Color) -> Style {
    Style::default().fg(color)
}

fn bold(color: Color) -> Style {
    fg(color).add_modifier(Modifier::BOLD)
}

fn push(lines: &mut Vec<Line<'static>>, text: &str, width: usize, indent: &str, style: Style) {
    let room = width.saturating_sub(indent.len());
    for row in wrap(text, room) {
        lines.push(Line::from(Span::styled(format!("{indent}{row}"), style)));
    }
}

/// Everything the user must read before installing, plus editable variable controls.
fn preview_lines(
    p: &BrowsePreview,
    values: &BTreeMap<String, String>,
    var_selected: Option<usize>,
    var_editing: bool,
    width: usize,
) -> (Vec<Line<'static>>, Option<(usize, usize)>) {
    let body = fg(theme::TEXT_BODY);
    let dim = fg(theme::TEXT_DIM);
    let head = bold(theme::ACCENT);
    let mut l = Vec::new();
    let mut focus_range = None;
    push(&mut l, &clean(&p.name), width, "", bold(theme::TEXT_BODY));
    if let Some(s) = &p.summary {
        push(&mut l, &clean(s), width, "", body);
    }
    if !p.warnings.is_empty() {
        push(&mut l, "WARNINGS", width, "", bold(theme::RED));
        for w in &p.warnings {
            push(
                &mut l,
                &format!("! {}", clean(w)),
                width,
                " ",
                bold(theme::RED),
            );
        }
    }
    if !installable(p) {
        let why = p
            .blocked
            .as_deref()
            .map_or_else(|| "the daemon returned no preview".to_string(), clean);
        let text = format!("Cannot be installed: {why}");
        push(&mut l, &text, width, "", bold(theme::RED));
    }
    if p.kind == BrowseKind::Skill {
        push(&mut l, TRUST_NOTE, width, "", bold(theme::AMBER_SOFT));
    }
    push(&mut l, "Source", width, "", head);
    let src = &p.source;
    let commit = src.commit.as_ref().map(|c| c.chars().take(8).collect());
    for (label, value) in [
        ("repo", src.repo.clone()),
        ("commit", commit),
        ("path", src.path.clone()),
        ("url", Some(src.url.clone())),
    ] {
        if let Some(v) = value.filter(|v| !v.is_empty()) {
            push(
                &mut l,
                &format!("{label}: {}", visible(&v)),
                width,
                "  ",
                body,
            );
        }
    }
    push(&mut l, "Destination", width, "", head);
    let destination = match &p.destination {
        Some(d) => visible(d),
        None if p.kind == BrowseKind::Mcp => "tillr MCP server configuration".to_string(),
        None => "Not reported".to_string(),
    };
    push(&mut l, &destination, width, "  ", body);
    push(&mut l, "Commands", width, "", head);
    if p.commands.is_empty() {
        push(&mut l, NOTHING_RUNS, width, "  ", dim);
    }
    for command in &p.commands {
        for (i, part) in command.split('\n').enumerate() {
            let marker = if i == 0 { "$ " } else { "  " };
            push(
                &mut l,
                &format!("{marker}{}", visible(part)),
                width,
                "  ",
                body,
            );
        }
    }
    let total: u64 = p.files.iter().fold(0, |a, f| a.saturating_add(f.size));
    let files = format!("Files: {}, {}", p.files.len(), size_label(total));
    push(&mut l, &files, width, "", head);
    for f in &p.files {
        let mark = if f.executable { "  [executable]" } else { "" };
        let row = format!("{}  {}{mark}", visible(&f.path), size_label(f.size));
        push(&mut l, &row, width, "  ", body);
    }
    push(&mut l, "Variables", width, "", head);
    if p.variables.is_empty() {
        push(&mut l, "None found", width, "  ", dim);
    }
    let can_edit = installable(p);
    let mut edit_idx = 0usize;
    for v in &p.variables {
        let tags: Vec<&str> = [(v.required, "required"), (v.secret, "secret")]
            .iter()
            .filter_map(|(on, t)| on.then_some(*t))
            .collect();
        if v.editable && can_edit {
            let is_sel = var_selected == Some(edit_idx);
            let is_edit = is_sel && var_editing;
            let start = l.len();
            let raw = values.get(&v.name).map_or("", String::as_str);
            let shown_val = if v.secret {
                mask_secret(raw)
            } else {
                visible(raw)
            };
            let cursor = if is_edit { "▌" } else { "" };
            let val_part = if !v.choices.is_empty() {
                let inner = if shown_val.is_empty() {
                    "(unset)".to_string()
                } else {
                    shown_val
                };
                format!("‹ {inner} ›")
            } else if shown_val.is_empty() {
                if is_edit {
                    "▌".to_string()
                } else {
                    "(empty)".to_string()
                }
            } else {
                format!("{shown_val}{cursor}")
            };
            let marker = if is_sel { "▸ " } else { "  " };
            let mut label = visible(&v.name);
            if !tags.is_empty() {
                label.push_str(&format!(" ({})", tags.join(", ")));
            }
            let style = if is_sel {
                bold(theme::TEXT_BODY).bg(theme::BG_SURFACE)
            } else if v.required && raw.is_empty() {
                fg(theme::AMBER_SOFT)
            } else {
                body
            };
            push(
                &mut l,
                &format!("{label}: {val_part}"),
                width,
                marker,
                style,
            );
            if !v.choices.is_empty() {
                let opts = v
                    .choices
                    .iter()
                    .map(|c| visible(c))
                    .collect::<Vec<_>>()
                    .join(" | ");
                push(&mut l, &format!("choices: {opts}"), width, "    ", dim);
            }
            if let Some(d) = &v.description {
                push(&mut l, &clean(d), width, "    ", dim);
            }
            if is_sel {
                focus_range = Some((start, l.len()));
            }
            edit_idx += 1;
        } else {
            let mut row = visible(&v.name);
            if !tags.is_empty() {
                row.push_str(&format!(" ({})", tags.join(", ")));
            }
            if let Some(def) = &v.default {
                let shown = if v.secret {
                    mask_secret(def)
                } else {
                    visible(def)
                };
                row.push_str(&format!(" = {shown}"));
            }
            if let Some(d) = &v.description {
                row.push_str(&format!(" - {}", clean(d)));
            }
            push(&mut l, &row, width, "  ", dim);
        }
    }
    (l, focus_range)
}

fn action_label(item: &BrowseItem) -> &'static str {
    if item.installed {
        "Installed"
    } else if item.installable {
        "Install"
    } else {
        "Open repo"
    }
}

fn list_header(s: &BrowseState, width: usize) -> Vec<Line<'static>> {
    let tab = |label: &str, on: bool| {
        if on {
            Span::styled(format!("[{label}]"), bold(theme::ACCENT))
        } else {
            Span::styled(format!(" {label} "), fg(theme::TEXT_DIM))
        }
    };
    let mut tabs = vec![
        tab("Skills", s.kind == BrowseKind::Skill),
        tab("MCP", s.kind == BrowseKind::Mcp),
    ];
    if s.editing || !s.query.is_empty() {
        let cursor = if s.editing { "▌" } else { "" };
        let q = truncate(&clean(&s.query), width.saturating_sub(20));
        tabs.push(Span::styled(
            format!("  / {q}{cursor}"),
            fg(theme::TEXT_BODY),
        ));
    }
    let mut lines = vec![Line::from(tabs)];
    if !s.source_name.is_empty() || !s.source_url.is_empty() {
        let source = format!(
            "Source: {} ({})",
            clean(&s.source_name),
            clean(&s.source_url)
        );
        lines.push(Line::from(Span::styled(
            truncate(&source, width),
            fg(theme::TEXT_DIM),
        )));
    }
    if s.stale {
        lines.push(Line::from(Span::styled(
            "Could not refresh: showing the previous copy",
            fg(theme::AMBER_SOFT),
        )));
    }
    lines
}

/// Rows of the list, with the line range of the selected one.
fn list_lines(s: &BrowseState, width: usize) -> (Vec<Line<'static>>, (usize, usize)) {
    let mut lines = Vec::new();
    let mut selected = (0, 0);
    let dim = fg(theme::TEXT_DIM);
    if s.unsupported {
        let text = format!("This daemon cannot browse {} yet.", plural_kind(s.kind));
        push(&mut lines, &text, width, "", fg(theme::TEXT_MUTED));
        return (lines, selected);
    }
    for (i, item) in s.items.iter().enumerate() {
        let start = lines.len();
        let is_sel = i == s.selected;
        let action = action_label(item);
        let room = width.saturating_sub(action.len() + 4);
        let mut title = clean(&item.name);
        if let Some(c) = &item.category {
            title.push_str(&format!(" · {}", clean(c)));
        }
        let title = truncate(&title, room);
        let used: usize = title.chars().map(|c| c.width().unwrap_or(0)).sum();
        let style = if is_sel {
            bold(theme::TEXT_BODY).bg(theme::BG_SURFACE)
        } else {
            fg(theme::TEXT_BODY)
        };
        let marker = if is_sel { "▶ " } else { "  " };
        let pad = " ".repeat(room.saturating_sub(used) + 2);
        lines.push(Line::from(Span::styled(
            format!("{marker}{title}{pad}{action}"),
            style,
        )));
        for text in [&item.summary, &item.repo].into_iter().flatten() {
            let text = truncate(&clean(text), width.saturating_sub(4));
            lines.push(Line::from(Span::styled(format!("    {text}"), dim)));
        }
        if is_sel {
            selected = (start, lines.len());
        }
    }
    if s.loading {
        push(&mut lines, "Loading...", width, "  ", dim);
    } else if let Some(err) = &s.error {
        let start = lines.len();
        push(&mut lines, &clean(err), width, "  ", fg(theme::RED));
        push(&mut lines, "enter/r retry", width, "  ", dim);
        if s.items.is_empty() {
            selected = (start, lines.len());
        }
    } else if s.items.is_empty() {
        push(&mut lines, "Nothing found", width, "  ", dim);
    }
    if s.has_more() {
        let is_sel = s.selected == s.items.len();
        let marker = if is_sel { "▶ " } else { "  " };
        let text = format!("{marker}Load more ({} of {})", s.items.len(), s.total);
        lines.push(Line::from(Span::styled(text, bold(theme::ACCENT))));
        if is_sel {
            selected = (lines.len().saturating_sub(1), lines.len());
        }
    }
    (lines, selected)
}

/// Draws the Browse modal; `scroll` is clamped to the confirmation text.
pub fn draw(frame: &mut Frame, s: &BrowseState, agent: AgentType, scroll: &mut usize) -> Rect {
    let screen = frame.area();
    let width = MAX_WIDTH.min(screen.width);
    let height = screen.height.saturating_sub(2).max(5).min(screen.height);
    let area = Rect {
        x: screen.x + screen.width.saturating_sub(width) / 2,
        y: screen.y + screen.height.saturating_sub(height) / 2,
        width,
        height,
    };
    frame.render_widget(Clear, area);
    let title = match s.screen {
        Screen::Confirm { .. } => " Review before installing ".to_string(),
        _ => format!(" {} ", view_title(ExtView::Browse, agent)),
    };
    let block = Block::default()
        .title(title)
        .borders(Borders::ALL)
        .border_style(fg(theme::ACCENT))
        .style(Style::default().bg(theme::BG_POPUP).fg(theme::TEXT_BODY));
    let inner = block.inner(area);
    frame.render_widget(block, area);
    let w = inner.width as usize;
    let h = inner.height as usize;
    let dim = fg(theme::TEXT_DIM);
    let mut header = Vec::new();
    let mut footer = Vec::new();
    let mut body = Vec::new();
    let mut offset = 0;
    match &s.screen {
        Screen::List => {
            header = list_header(s, w);
            if let Some(n) = &s.notice {
                push(&mut footer, n, w, "", fg(theme::EMERALD_SOFT));
            }
            // The URL is always readable: the TUI may run over SSH, with no browser to open.
            if let Some(item) = s.items.get(s.selected) {
                push(&mut footer, &visible(&item.url), w, "", dim);
            }
            let hint = if s.editing {
                "enter search · esc cancel"
            } else {
                "enter open · t skills/mcp · / search · o repo · tab view · esc back"
            };
            push(&mut footer, hint, w, "", dim);
            let (lines, (start, end)) = list_lines(s, w);
            let room = h.saturating_sub(header.len() + footer.len());
            offset = end.saturating_sub(room).min(start);
            body = lines;
        }
        Screen::Previewing { name, .. } => {
            let text = format!("Preparing the preview of {}...", clean(name));
            push(&mut body, &text, w, "", fg(theme::TEXT_BODY));
            push(&mut footer, "This can take a minute · esc back", w, "", dim);
        }
        Screen::Installing { name, .. } => {
            let text = format!("Installing {}...", clean(name));
            push(&mut body, &text, w, "", fg(theme::TEXT_BODY));
            push(&mut footer, "esc back", w, "", dim);
        }
        Screen::Failed { name, message, .. } => {
            push(&mut body, &clean(name), w, "", bold(theme::TEXT_BODY));
            push(&mut body, &clean(message), w, "", fg(theme::RED));
            push(&mut footer, "enter/r preview again · esc back", w, "", dim);
        }
        Screen::Confirm {
            preview,
            choice,
            values,
            var_selected,
            var_editing,
            error,
            ..
        } => {
            let (lines, focus_range) =
                preview_lines(preview, values, *var_selected, *var_editing, w);
            body = lines;
            let has_editable = installable(preview) && preview.variables.iter().any(|v| v.editable);
            if let Some(msg) = error {
                push(&mut footer, &clean(msg), w, "", bold(theme::RED));
            }
            let proceed = if installable(preview) {
                "Install"
            } else {
                "Open repo"
            };
            let button = |label: &str, on: bool| {
                if on {
                    Span::styled(format!("▶[{label}]  "), bold(theme::ACCENT))
                } else {
                    Span::styled(format!("  {label}   "), fg(theme::TEXT_BODY))
                }
            };
            let on_buttons = var_selected.is_none();
            footer.push(Line::from(vec![
                button("Cancel", on_buttons && *choice == Choice::Cancel),
                button(proceed, on_buttons && *choice == Choice::Proceed),
            ]));
            let hint = if *var_editing {
                "enter done · esc stop editing"
            } else if let Some(idx) = *var_selected {
                if editable_var(preview, idx).is_some_and(|v| !v.choices.is_empty()) {
                    "←/→/enter cycle · tab next · esc back"
                } else {
                    "enter edit · tab next · esc back"
                }
            } else if has_editable {
                "←/→ choose · enter select · tab variables · ↑/↓ scroll · o repo · esc back"
            } else {
                "←/→ choose · enter select · ↑/↓ scroll · o repo · esc back"
            };
            push(&mut footer, hint, w, "", dim);
            // One footer line is reserved for the "more below" marker.
            let room = h.saturating_sub(footer.len() + 1).max(1);
            let max = body.len().saturating_sub(room);
            if let Some((start, end)) = focus_range {
                if start < *scroll {
                    *scroll = start;
                } else if end > *scroll + room {
                    *scroll = end.saturating_sub(room);
                }
            }
            *scroll = (*scroll).min(max);
            offset = *scroll;
            let more = if *scroll < max {
                format!("↓ {} more lines", max - *scroll)
            } else {
                String::new()
            };
            footer.insert(0, Line::from(Span::styled(more, fg(theme::AMBER_SOFT))));
        }
    }
    let footer_h = footer.len().min(h);
    let header_h = header.len().min(h - footer_h);
    let body_h = h - footer_h - header_h;
    let part = |y: usize, rows: usize| Rect {
        x: inner.x,
        y: inner.y + y as u16,
        width: inner.width,
        height: rows as u16,
    };
    let body: Vec<Line> = body.into_iter().skip(offset).take(body_h).collect();
    frame.render_widget(Paragraph::new(header), part(0, header_h));
    frame.render_widget(Paragraph::new(body), part(header_h, body_h));
    frame.render_widget(Paragraph::new(footer), part(h - footer_h, footer_h));
    area
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::{BrowsePreviewSource, BrowseSource};

    fn press(s: &mut BrowseState, code: KeyCode, seq: &mut u64) -> Effect {
        s.handle_key(KeyEvent::new(code, KeyModifiers::NONE), seq, &mut 0)
    }

    fn item(id: &str) -> BrowseItem {
        BrowseItem {
            id: id.into(),
            name: id.into(),
            url: format!("https://example.com/{id}"),
            installable: true,
            ..Default::default()
        }
    }

    fn page(ids: &[&str], total: usize) -> BrowseResponse {
        BrowseResponse {
            items: ids.iter().map(|i| item(i)).collect(),
            total,
            source: BrowseSource::default(),
            stale: false,
        }
    }

    fn preview() -> BrowsePreview {
        BrowsePreview {
            preview_id: Some("p1".into()),
            name: "a".into(),
            source: BrowsePreviewSource {
                url: "https://example.com/a".into(),
                ..Default::default()
            },
            ..Default::default()
        }
    }

    fn error(status: u16) -> BrowseError {
        BrowseError {
            status: Some(status),
            message: format!("HTTP {status}: gone"),
        }
    }

    fn loaded(ids: &[&str], total: usize) -> (BrowseState, u64) {
        let mut s = BrowseState::default();
        let mut seq = 0;
        s.begin_load(&mut seq, 0);
        s.apply_list(seq, Ok(page(ids, total)));
        (s, seq)
    }

    fn text(lines: &[Line]) -> String {
        lines
            .iter()
            .map(|l| l.spans.iter().map(|s| s.content.as_ref()).collect())
            .collect::<Vec<String>>()
            .join("\n")
    }

    fn confirm_screen(id: &str, preview: BrowsePreview, choice: Choice) -> Screen {
        let values = initial_values(&preview);
        Screen::Confirm {
            id: id.into(),
            preview: Box::new(preview),
            choice,
            values,
            var_selected: None,
            var_editing: false,
            error: None,
        }
    }

    fn mcp_preview_with_vars() -> BrowsePreview {
        BrowsePreview {
            preview_id: Some("pmcp".into()),
            kind: BrowseKind::Mcp,
            name: "demo-mcp".into(),
            source: BrowsePreviewSource {
                url: "https://example.com/demo-mcp".into(),
                ..Default::default()
            },
            variables: vec![
                BrowsePreviewVariable {
                    name: "FIXED_ENV".into(),
                    default: Some("prod".into()),
                    editable: false,
                    ..Default::default()
                },
                BrowsePreviewVariable {
                    name: "API_KEY".into(),
                    description: Some("Service token".into()),
                    required: true,
                    secret: true,
                    editable: true,
                    ..Default::default()
                },
                BrowsePreviewVariable {
                    name: "MODE".into(),
                    description: Some("Execution mode".into()),
                    required: true,
                    editable: true,
                    default: Some("read".into()),
                    choices: vec!["read".into(), "write".into()],
                    ..Default::default()
                },
                BrowsePreviewVariable {
                    name: "LOG_LEVEL".into(),
                    editable: true,
                    choices: vec!["info".into(), "debug".into()],
                    ..Default::default()
                },
            ],
            ..Default::default()
        }
    }

    #[test]
    fn json_parses_with_missing_optional_fields() {
        let r: BrowseResponse =
            serde_json::from_str(r#"{"items":[{"id":"1","name":"n"}]}"#).unwrap();
        assert!(!r.items[0].installable && r.total == 0 && !r.stale);
        let p: BrowsePreview = serde_json::from_str(
            r#"{"kind":"mcp","name":"n","files":[{"path":"a"}],"blocked":"no","variables":[{"name":"A"},{"name":"B","editable":true,"default":"d","choices":["d","e"],"required":true,"secret":true}]}"#,
        )
        .unwrap();
        assert!(!installable(&p) && p.kind == BrowseKind::Mcp && !p.files[0].executable);
        assert!(
            !p.variables[0].editable
                && p.variables[0].default.is_none()
                && p.variables[0].choices.is_empty()
        );
        assert!(p.variables[1].editable && p.variables[1].required && p.variables[1].secret);
        assert_eq!(p.variables[1].default.as_deref(), Some("d"));
        assert_eq!(p.variables[1].choices, vec!["d", "e"]);

        let req_none = crate::protocol::BrowseInstallRequest {
            preview_id: "p1".into(),
            values: None,
            confirm: true,
        };
        let json_none = serde_json::to_value(&req_none).unwrap();
        assert!(json_none.get("values").is_none());

        let req_some = crate::protocol::BrowseInstallRequest {
            preview_id: "p1".into(),
            values: Some(BTreeMap::from([("API_KEY".into(), "sk-123".into())])),
            confirm: true,
        };
        let json_some = serde_json::to_value(&req_some).unwrap();
        assert_eq!(json_some["values"]["API_KEY"], "sk-123");
        assert_eq!(json_some["previewId"], "p1");
        assert_eq!(json_some["confirm"], true);
    }

    #[test]
    fn stale_list_answers_are_ignored_and_load_more_appends() {
        let (mut s, mut seq) = loaded(&["a"], 2);
        press(&mut s, KeyCode::Down, &mut seq);
        let Effect::Load { offset, .. } = press(&mut s, KeyCode::Enter, &mut seq) else {
            panic!("load more")
        };
        assert_eq!(offset, 1);
        assert_eq!(press(&mut s, KeyCode::Enter, &mut seq), Effect::None);
        s.apply_list(seq - 1, Ok(page(&["old"], 9)));
        assert_eq!(s.items.len(), 1);
        s.apply_list(seq, Ok(page(&["b"], 2)));
        assert_eq!(s.items.len(), 2);
        assert!(!s.has_more());
    }

    #[test]
    fn search_replaces_the_rows() {
        let (mut s, mut seq) = loaded(&["a"], 1);
        press(&mut s, KeyCode::Char('/'), &mut seq);
        press(&mut s, KeyCode::Char('t'), &mut seq);
        assert_eq!(s.kind, BrowseKind::Skill, "typed, not a shortcut");
        assert!(matches!(
            press(&mut s, KeyCode::Enter, &mut seq),
            Effect::Load { offset: 0, .. }
        ));
        assert!(s.query == "t" && s.items.is_empty() && s.loading);
    }

    #[test]
    fn not_found_means_unsupported_and_other_errors_retry() {
        let mut s = BrowseState {
            kind: BrowseKind::Mcp,
            ..Default::default()
        };
        let mut seq = 0;
        s.begin_load(&mut seq, 0);
        s.apply_list(seq, Err(error(404)));
        assert!(s.unsupported);
        assert!(text(&list_lines(&s, 70).0).contains("cannot browse MCP servers yet"));
        s.begin_load(&mut seq, 0);
        s.apply_list(seq, Err(error(500)));
        assert!(!s.unsupported && s.error.is_some());
        assert!(matches!(
            press(&mut s, KeyCode::Enter, &mut seq),
            Effect::Load { .. }
        ));
    }

    #[test]
    fn enter_previews_and_only_an_explicit_choice_installs() {
        let (mut s, mut seq) = loaded(&["a"], 1);
        assert!(matches!(
            press(&mut s, KeyCode::Enter, &mut seq),
            Effect::Preview { .. }
        ));
        // Double Enter while busy does nothing.
        assert_eq!(press(&mut s, KeyCode::Enter, &mut seq), Effect::None);
        s.apply_preview(seq, Ok(preview()));
        // Enter on the default choice only cancels, however often it is repeated.
        for _ in 0..6 {
            let effect = press(&mut s, KeyCode::Enter, &mut seq);
            assert!(!matches!(effect, Effect::Install { .. }));
            if let Effect::Preview { seq, .. } = effect {
                s.apply_preview(seq, Ok(preview()));
            }
        }
        s.screen = confirm_screen("a", preview(), Choice::Cancel);
        press(&mut s, KeyCode::Right, &mut seq);
        assert!(matches!(
            press(&mut s, KeyCode::Enter, &mut seq),
            Effect::Install { values: None, .. }
        ));
        s.start_install(99, "a".into());
        assert_eq!(press(&mut s, KeyCode::Enter, &mut seq), Effect::None);
        s.finish_install(99, BrowseKind::Skill, "a", None);
        assert!(s.items[0].installed && matches!(s.screen, Screen::List));
    }

    #[test]
    fn a_preview_after_leaving_does_not_pop_up() {
        let (mut s, mut seq) = loaded(&["a"], 1);
        press(&mut s, KeyCode::Enter, &mut seq);
        let old = seq;
        press(&mut s, KeyCode::Esc, &mut seq);
        s.apply_preview(old, Ok(preview()));
        assert!(matches!(s.screen, Screen::List));
    }

    #[test]
    fn expired_preview_offers_a_new_one() {
        let (mut s, mut seq) = loaded(&["a"], 1);
        press(&mut s, KeyCode::Enter, &mut seq);
        s.start_install(seq, "a".into());
        let err = error(410);
        s.finish_install(seq, BrowseKind::Skill, "a", Some(&err));
        assert!(matches!(&s.screen, Screen::Failed { message, .. } if message.contains("410")));
        assert!(matches!(
            press(&mut s, KeyCode::Enter, &mut seq),
            Effect::Preview { .. }
        ));
    }

    #[test]
    fn blocked_previews_cannot_install() {
        let blocked = BrowsePreview {
            blocked: Some("too big".into()),
            ..preview()
        };
        let mut s = BrowseState {
            screen: confirm_screen("a", blocked.clone(), Choice::Proceed),
            ..Default::default()
        };
        assert_eq!(
            press(&mut s, KeyCode::Enter, &mut 0),
            Effect::Open("https://example.com/a".into())
        );
        assert!(
            text(&preview_lines(&blocked, &BTreeMap::new(), None, false, 70).0).contains("too big")
        );
    }

    #[test]
    fn confirmation_shows_everything() {
        let mut p = preview();
        let shown = text(&preview_lines(&p, &BTreeMap::new(), None, false, 100).0);
        for part in [
            TRUST_NOTE,
            NOTHING_RUNS,
            "Files: 0",
            "None found",
            "Destination",
        ] {
            assert!(shown.contains(part), "{part}");
        }
        p.commands = vec!["x\u{1b}[2J".into()];
        p.warnings = vec!["careful".into()];
        let shown = text(&preview_lines(&p, &BTreeMap::new(), None, false, 70).0);
        assert!(shown.contains("$ x\\u{1b}[2J") && shown.contains("! careful"));
    }

    #[test]
    fn mcp_variables_prefill_edit_cycle_mask_and_validate() {
        let (mut s, mut seq) = loaded(&["demo"], 1);
        press(&mut s, KeyCode::Enter, &mut seq);
        s.apply_preview(seq, Ok(mcp_preview_with_vars()));

        // Defaults prefilled for editable vars only; fixed var excluded.
        let Screen::Confirm { values, .. } = &s.screen else {
            panic!("expected confirm")
        };
        assert_eq!(values.get("MODE").map(String::as_str), Some("read"));
        assert_eq!(values.get("API_KEY").map(String::as_str), Some(""));
        assert!(!values.contains_key("FIXED_ENV"));

        // Attempting to install with empty required editable variable is blocked with hint & focus.
        press(&mut s, KeyCode::Right, &mut seq);
        assert_eq!(press(&mut s, KeyCode::Enter, &mut seq), Effect::None);
        let Screen::Confirm {
            var_selected,
            error,
            ..
        } = &s.screen
        else {
            panic!("expected confirm")
        };
        assert_eq!(*var_selected, Some(0), "focuses missing API_KEY");
        assert_eq!(error.as_deref(), Some("API_KEY is required"));

        // Enter inline edit on API_KEY, type and paste secret text, verify masked rendering.
        press(&mut s, KeyCode::Enter, &mut seq);
        press(&mut s, KeyCode::Char('s'), &mut seq);
        press(&mut s, KeyCode::Char('k'), &mut seq);
        s.paste("-99");
        press(&mut s, KeyCode::Enter, &mut seq);
        let Screen::Confirm {
            preview,
            values,
            var_selected,
            var_editing,
            error,
            ..
        } = &s.screen
        else {
            panic!("expected confirm")
        };
        assert!(!*var_editing && error.is_none());
        let shown = text(&preview_lines(preview, values, *var_selected, *var_editing, 80).0);
        assert!(
            shown.contains("FIXED_ENV = prod"),
            "read-only default shown"
        );
        assert!(shown.contains("Service token"), "description shown");
        assert!(shown.contains("required") && shown.contains("secret"));
        assert!(shown.contains("*****"), "secret masked with asterisks");
        assert!(!shown.contains("sk-99"), "secret plaintext never rendered");

        // Tab to MODE (required choices): cycle with Right, Left, Enter.
        press(&mut s, KeyCode::Tab, &mut seq);
        press(&mut s, KeyCode::Right, &mut seq); // read -> write
        let Screen::Confirm { values, .. } = &s.screen else {
            panic!("expected confirm")
        };
        assert_eq!(values.get("MODE").map(String::as_str), Some("write"));
        press(&mut s, KeyCode::Left, &mut seq); // write -> read
        press(&mut s, KeyCode::Enter, &mut seq); // read -> write
        let Screen::Confirm { values, .. } = &s.screen else {
            panic!("expected confirm")
        };
        assert_eq!(values.get("MODE").map(String::as_str), Some("write"));

        // Tab to LOG_LEVEL (optional choices): Right -> info, Right -> debug, Right -> unset.
        press(&mut s, KeyCode::Tab, &mut seq);
        press(&mut s, KeyCode::Right, &mut seq);
        let Screen::Confirm { values, .. } = &s.screen else {
            panic!("expected confirm")
        };
        assert_eq!(values.get("LOG_LEVEL").map(String::as_str), Some("info"));
        press(&mut s, KeyCode::Backspace, &mut seq);
        let Screen::Confirm { values, .. } = &s.screen else {
            panic!("expected confirm")
        };
        assert_eq!(values.get("LOG_LEVEL").map(String::as_str), Some(""));

        // Tab back to buttons (Choice::Proceed preserved) and install with editable values only.
        press(&mut s, KeyCode::Tab, &mut seq);
        let Effect::Install {
            preview_id, values, ..
        } = press(&mut s, KeyCode::Enter, &mut seq)
        else {
            panic!("expected install")
        };
        assert_eq!(preview_id, "pmcp");
        let sent = values.expect("values present");
        assert_eq!(
            sent,
            BTreeMap::from([
                ("API_KEY".into(), "sk-99".into()),
                ("MODE".into(), "write".into()),
            ])
        );
        assert!(!sent.contains_key("FIXED_ENV"));
        assert!(!sent.contains_key("LOG_LEVEL"));
    }

    #[test]
    fn untrusted_text_is_cleaned() {
        let dirty = "a\u{1b}[31mb\u{1b}]0;title\u{7}c\u{202e}d\ne\u{8}\u{200b}f\u{9b}2Jg";
        assert_eq!(clean(dirty), "abcd efg");
        assert!(wrap(&"x".repeat(200), 76).iter().all(|r| r.len() <= 76));
        assert_eq!(wrap("aaa bbb", 5).concat(), "aaa bbb");
        assert_eq!(truncate("abcdef", 4), "abc…");
    }

    #[test]
    fn only_https_urls_are_opened() {
        assert!(allowed_url("https://github.com/a/b"));
        for bad in [
            "http://x",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "https://",
            "https://a b",
            "https://a\u{1b}",
            "-h",
        ] {
            assert!(!allowed_url(bad), "{bad}");
            assert!(open_url(bad).is_err());
        }
    }

    #[test]
    fn variable_paste_strips_whitespace_control_and_caps_utf16() {
        let (mut s, mut seq) = loaded(&["demo"], 1);
        press(&mut s, KeyCode::Enter, &mut seq);
        s.apply_preview(seq, Ok(mcp_preview_with_vars()));
        press(&mut s, KeyCode::Tab, &mut seq);
        press(&mut s, KeyCode::Enter, &mut seq);

        s.paste("\tsk-\u{1b}[31m123\r\n\u{200b}456\n");
        let Screen::Confirm { values, .. } = &s.screen else {
            panic!("expected confirm")
        };
        assert_eq!(values.get("API_KEY").map(String::as_str), Some("sk-123456"));

        // Clear and test 4096 UTF-16 code unit cap with surrogate pairs (2 UTF-16 units each).
        values_mut_clear(&mut s, "API_KEY");
        let many = format!("{}{}", "a".repeat(4095), "😀");
        s.paste(&many);
        let Screen::Confirm { values, .. } = &s.screen else {
            panic!("expected confirm")
        };
        assert_eq!(values["API_KEY"].encode_utf16().count(), 4095);
        assert!(values["API_KEY"].chars().all(|c| c == 'a'));

        // Exact fit reaches 4096 and blocks further typing.
        press(&mut s, KeyCode::Char('z'), &mut seq);
        press(&mut s, KeyCode::Char('!'), &mut seq);
        let Screen::Confirm { values, .. } = &s.screen else {
            panic!("expected confirm")
        };
        assert_eq!(values["API_KEY"].encode_utf16().count(), MAX_VAR_UTF16);
        assert!(values["API_KEY"].ends_with('z'));
    }

    fn values_mut_clear(s: &mut BrowseState, key: &str) {
        if let Screen::Confirm { values, .. } = &mut s.screen {
            values.insert(key.to_string(), String::new());
        }
    }

    #[test]
    fn variable_validation_rejects_redacted_and_invalid_choices_and_defaults() {
        let mut p = mcp_preview_with_vars();
        p.variables[2].default = Some("invalid-choice".into());
        let init = initial_values(&p);
        assert_eq!(
            init.get("MODE").map(String::as_str),
            Some(""),
            "invalid default is not prefilled"
        );

        let (mut s, mut seq) = loaded(&["demo"], 1);
        s.screen = confirm_screen("demo", p, Choice::Proceed);

        // Enter REDACTED placeholder into API_KEY.
        press(&mut s, KeyCode::Tab, &mut seq);
        press(&mut s, KeyCode::Enter, &mut seq);
        s.paste(REDACTED);
        press(&mut s, KeyCode::Enter, &mut seq);
        // Tab back to Proceed button and try installing.
        press(&mut s, KeyCode::Tab, &mut seq);
        press(&mut s, KeyCode::Tab, &mut seq);
        press(&mut s, KeyCode::Tab, &mut seq);
        assert_eq!(press(&mut s, KeyCode::Enter, &mut seq), Effect::None);
        let Screen::Confirm {
            var_selected,
            error,
            ..
        } = &s.screen
        else {
            panic!("expected confirm")
        };
        assert_eq!(*var_selected, Some(0));
        assert_eq!(error.as_deref(), Some("Invalid value for API_KEY"));

        // Fix API_KEY and force an invalid choice value in MODE.
        if let Screen::Confirm {
            values,
            var_selected,
            ..
        } = &mut s.screen
        {
            values.insert("API_KEY".into(), "real-key".into());
            values.insert("MODE".into(), "bogus".into());
            *var_selected = None;
        }
        assert_eq!(press(&mut s, KeyCode::Enter, &mut seq), Effect::None);
        let Screen::Confirm {
            var_selected,
            error,
            ..
        } = &s.screen
        else {
            panic!("expected confirm")
        };
        assert_eq!(*var_selected, Some(1));
        assert_eq!(error.as_deref(), Some("MODE must be one of: read, write"));
    }

    #[test]
    fn recoverable_install_error_restores_confirm_with_values() {
        let (mut s, _seq) = loaded(&["demo"], 1);
        s.screen = confirm_screen("demo", mcp_preview_with_vars(), Choice::Proceed);
        if let Screen::Confirm {
            values,
            var_selected,
            ..
        } = &mut s.screen
        {
            values.insert("API_KEY".into(), "my-secret".into());
            *var_selected = Some(0);
        }

        s.start_install(42, "demo-mcp".into());
        let bad_req = BrowseError {
            status: Some(400),
            message: "HTTP 400: bad value".into(),
        };
        s.finish_install(42, BrowseKind::Mcp, "demo", Some(&bad_req));
        let Screen::Confirm {
            values,
            choice,
            var_selected,
            var_editing,
            error: err_msg,
            ..
        } = &s.screen
        else {
            panic!("400 should restore confirm")
        };
        assert_eq!(values.get("API_KEY").map(String::as_str), Some("my-secret"));
        assert_eq!(*choice, Choice::Proceed);
        assert_eq!(*var_selected, Some(0));
        assert!(!*var_editing);
        assert_eq!(err_msg.as_deref(), Some("HTTP 400: bad value"));

        // Non-recoverable 410 still transitions to Failed.
        s.start_install(43, "demo-mcp".into());
        let gone = error(410);
        s.finish_install(43, BrowseKind::Mcp, "demo", Some(&gone));
        assert!(matches!(&s.screen, Screen::Failed { message, .. } if message.contains("410")));
    }

    #[test]
    fn blocked_preview_disables_variable_editing() {
        let mut blocked = mcp_preview_with_vars();
        blocked.blocked = Some("policy blocked".into());
        let mut s = BrowseState {
            screen: confirm_screen("demo", blocked.clone(), Choice::Cancel),
            ..Default::default()
        };
        let mut seq = 0;
        press(&mut s, KeyCode::Tab, &mut seq);
        let Screen::Confirm {
            var_selected,
            var_editing,
            ..
        } = &s.screen
        else {
            panic!("expected confirm")
        };
        assert_eq!(*var_selected, None);
        assert!(!*var_editing);
        let shown = text(&preview_lines(&blocked, &initial_values(&blocked), None, false, 80).0);
        assert!(shown.contains("MODE (required) = read"));
        assert!(!shown.contains("‹ read ›"));
    }

    #[test]
    fn search_query_is_capped_at_200_utf16_units() {
        let (mut s, mut seq) = loaded(&["a"], 1);
        press(&mut s, KeyCode::Char('/'), &mut seq);
        s.paste(&format!("{}{}", "q".repeat(199), "😀"));
        assert_eq!(s.query.encode_utf16().count(), 199);
        press(&mut s, KeyCode::Char('x'), &mut seq);
        press(&mut s, KeyCode::Char('y'), &mut seq);
        assert_eq!(s.query.encode_utf16().count(), MAX_QUERY_UTF16);
        assert!(s.query.ends_with('x'));
    }
}
