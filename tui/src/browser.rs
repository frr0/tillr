//! Per-chat Browser grant (`/options` row, chat line, stop shortcut) and the permission
//! approval overlay (`approval_requested`).

use crate::app::{App, AppAction, Modal, QUESTION_ARM_MS};
use crate::popup::{ItemKind, PopupItem};
use crate::protocol::{ApprovalDecision, SessionBrowserStatus};
use crate::theme;
use crossterm::event::{KeyCode, KeyEvent, KeyModifiers};
use ratatui::{
    Frame,
    layout::Rect,
    style::{Modifier, Style},
    text::{Line, Span},
    widgets::{Block, Borders, Clear, Paragraph},
};
use unicode_width::{UnicodeWidthChar, UnicodeWidthStr};

/// A permission request (`approval_requested`) waiting for the user's decision.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PendingApproval {
    pub session_id: String,
    pub request_id: String,
    pub action: String,
    pub details: Option<String>,
    pub tool: Option<String>,
    pub session_grantable: bool,
    pub preview: Option<String>,
    /// Hidden with Esc: not reopened automatically (Alt+P reopens).
    pub hidden: bool,
    /// A decision is on its way to the daemon.
    pub sending: bool,
    /// Why the last decision could not be sent.
    pub error: Option<String>,
}

/// View state of the approval overlay. It names the request it shows, so a decision can
/// never land on another one.
#[derive(Debug, Clone)]
pub struct ApprovalModal {
    pub request_id: String,
    /// Selected button; 0 is always Deny.
    pub selected: usize,
}

/// Browser state of one chat, as last reported by the daemon.
#[derive(Debug, Default)]
pub struct BrowserState {
    status: Option<(String, SessionBrowserStatus)>,
    /// Bumped by every newer source of truth, so late responses are dropped.
    gen_id: u64,
    /// Latest write still unanswered: its `gen_id` and the requested state.
    in_flight: Option<(u64, bool)>,
    /// Writes overlapped, so the status must be read again once the latest one ends.
    reread: bool,
    /// Session the user last asked to stop, until they turn it on again.
    stop_wanted: Option<String>,
}

impl ApprovalModal {
    fn new(request_id: String) -> Self {
        Self {
            request_id,
            selected: 0,
        }
    }
}

fn buttons(grantable: bool, tool: Option<&str>) -> &'static [(&'static str, ApprovalDecision)] {
    const ALL: [(&str, ApprovalDecision); 3] = [
        ("Deny", ApprovalDecision::Deny),
        ("Allow once", ApprovalDecision::Approve),
        ("Allow session", ApprovalDecision::ApproveSession),
    ];
    const BROWSER: [(&str, ApprovalDecision); 3] = [
        ("Deny", ApprovalDecision::Deny),
        ("Allow once", ApprovalDecision::Approve),
        ("Allow on this site", ApprovalDecision::ApproveSession),
    ];
    let set = if matches!(tool, Some("browser_click" | "browser_type")) {
        &BROWSER
    } else {
        &ALL
    };
    if grantable { set } else { &set[..2] }
}

/// Neutralizes control and invisible formatting characters; newlines are kept.
fn clean(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for c in text.replace("\r\n", "\n").chars() {
        match c {
            '\n' => out.push('\n'),
            '\t' => out.push_str("    "),
            c if c.is_control() => out.push('\u{fffd}'),
            // Bidi overrides and zero-width characters can disguise a command.
            '\u{061c}'
            | '\u{200b}'..='\u{200f}'
            | '\u{2028}'..='\u{202e}'
            | '\u{2060}'..='\u{2069}'
            | '\u{feff}' => out.push('\u{fffd}'),
            c => out.push(c),
        }
    }
    out
}

pub(crate) fn clean_line(text: &str) -> String {
    clean(text).replace('\n', " ")
}

/// Wraps to `width` columns without dropping any character (spaces included).
fn wrap_all(text: &str, width: usize) -> Vec<String> {
    let width = width.max(2);
    let mut out = Vec::new();
    for line in clean(text).split('\n') {
        let mut current = String::new();
        for c in line.chars() {
            if current.width() + c.width().unwrap_or(0) > width {
                // Prefer breaking after a space in the second half of the line.
                let rest = match current.rfind(' ') {
                    Some(i) if i >= current.len() / 2 => current.split_off(i + 1),
                    _ => String::new(),
                };
                out.push(std::mem::replace(&mut current, rest));
                if current.width() + c.width().unwrap_or(0) > width {
                    out.push(std::mem::take(&mut current));
                }
            }
            current.push(c);
        }
        out.push(current);
    }
    out
}

impl App {
    fn active_session_id(&self) -> Option<&str> {
        self.active_session
            .as_ref()
            .filter(|s| !s.draft)
            .map(|s| s.session_id.as_str())
    }

    // ---- approvals ----

    /// Pending requests of the active chat that still await a decision.
    fn open_approvals(&self) -> impl Iterator<Item = &PendingApproval> {
        let active = self.active_session.as_ref().map(|s| s.session_id.as_str());
        self.pending_approvals
            .iter()
            .filter(move |a| !a.sending && Some(a.session_id.as_str()) == active)
    }

    fn shown_approval(&self, request_id: &str) -> Option<&PendingApproval> {
        self.open_approvals().find(|a| a.request_id == request_id)
    }

    pub fn has_pending_approval(&self) -> bool {
        self.open_approvals().next().is_some()
    }

    pub fn on_approval_requested(&mut self, request: PendingApproval) {
        if self
            .pending_approvals
            .iter()
            .any(|a| a.request_id == request.request_id)
        {
            return;
        }
        let id = request.request_id.clone();
        self.pending_approvals.push(request);
        if self.modal.is_none() {
            self.show_approval(id);
        } else {
            self.status_banner = "Permission request pending (Alt+P to review)".to_string();
        }
    }

    fn show_approval(&mut self, request_id: String) {
        if self.shown_approval(&request_id).is_none() {
            return;
        }
        if let Some(a) = self
            .pending_approvals
            .iter_mut()
            .find(|a| a.request_id == request_id)
        {
            a.hidden = false;
        }
        self.modal_scroll = 0;
        self.approval_readable = true;
        self.approval_shown_at = Some(std::time::Instant::now());
        self.modal = Some(Modal::Approval(ApprovalModal::new(request_id)));
    }

    /// Alt+P: reopens the oldest pending request of this chat.
    pub fn open_approval_modal(&mut self) {
        let oldest = self.open_approvals().next().map(|a| a.request_id.clone());
        if let Some(id) = oldest {
            self.show_approval(id);
        }
    }

    /// With no overlay open, shows the next request the user has not put aside.
    pub fn open_next_request(&mut self) {
        if self.modal.is_some() {
            return;
        }
        let next = self
            .open_approvals()
            .find(|a| !a.hidden)
            .map(|a| a.request_id.clone());
        if let Some(id) = next {
            self.show_approval(id);
        } else if !self.question_hidden {
            self.open_question_modal();
        }
    }

    /// Esc or a click outside: keeps the request pending without answering it.
    pub fn hide_approval(&mut self, request_id: &str) {
        if let Some(a) = self
            .pending_approvals
            .iter_mut()
            .find(|a| a.request_id == request_id)
        {
            a.hidden = true;
        }
        self.status_banner = "Permission request hidden (Alt+P to review)".to_string();
    }

    /// `mcp_request_resolved`: answered elsewhere, expired or cancelled.
    pub fn on_approval_resolved(&mut self, request_id: &str, outcome: Option<&str>) {
        let Some(pos) = self
            .pending_approvals
            .iter()
            .position(|a| a.request_id == request_id)
        else {
            return;
        };
        // Our own decision in flight reports its result through `ApprovalDecided`.
        if !self.pending_approvals.remove(pos).sending {
            self.status_banner = match outcome {
                Some("approved") => "Permission request already allowed elsewhere",
                Some("denied") => "Permission request already denied elsewhere",
                Some("timeout") => "Permission request expired",
                _ => "Permission request closed",
            }
            .to_string();
        }
        if matches!(&self.modal, Some(Modal::Approval(m)) if m.request_id == request_id) {
            self.modal = None;
            self.open_next_request();
        }
    }

    /// Drops requests that do not belong to the active chat.
    pub fn sync_approvals(&mut self) {
        let active = self.active_session.as_ref().map(|s| s.session_id.clone());
        self.pending_approvals
            .retain(|a| Some(&a.session_id) == active.as_ref());
        let stale = matches!(&self.modal, Some(Modal::Approval(m)) if self.shown_approval(&m.request_id).is_none());
        if stale {
            self.modal = None;
        }
    }

    pub fn clear_approvals(&mut self) {
        self.pending_approvals.clear();
        if matches!(self.modal, Some(Modal::Approval(_))) {
            self.modal = None;
        }
    }

    pub fn handle_approval_key(&mut self, mut m: ApprovalModal, key: KeyEvent) {
        let Some(request) = self.shown_approval(&m.request_id) else {
            self.status_banner =
                "This permission request is no longer pending; nothing was sent".to_string();
            return;
        };
        let buttons = buttons(request.session_grantable, request.tool.as_deref());
        let armed = self
            .approval_shown_at
            .is_none_or(|t| t.elapsed() >= std::time::Duration::from_millis(QUESTION_ARM_MS));
        let plain = !key
            .modifiers
            .intersects(KeyModifiers::CONTROL | KeyModifiers::ALT);
        match key.code {
            KeyCode::Esc => {
                self.hide_approval(&m.request_id);
                return;
            }
            KeyCode::Down | KeyCode::Char('j') if plain => {
                self.modal_scroll = self.modal_scroll.saturating_add(1);
            }
            KeyCode::Up | KeyCode::Char('k') if plain => {
                self.modal_scroll = self.modal_scroll.saturating_sub(1);
            }
            KeyCode::PageDown => self.modal_scroll = self.modal_scroll.saturating_add(10),
            KeyCode::PageUp => self.modal_scroll = self.modal_scroll.saturating_sub(10),
            KeyCode::Home => self.modal_scroll = 0,
            // Clamped to the content on draw.
            KeyCode::End => self.modal_scroll = usize::from(u16::MAX),
            // Unlike questions, moving the selection is ignored too until armed: typed-ahead
            // keys must not pre-select an Allow button.
            KeyCode::Right | KeyCode::Tab if armed && plain => {
                m.selected = (m.selected + 1).min(buttons.len() - 1);
            }
            KeyCode::Left | KeyCode::BackTab if armed && plain => {
                m.selected = m.selected.saturating_sub(1);
            }
            KeyCode::Enter if armed && key.modifiers.is_empty() => {
                let decision = buttons[m.selected.min(buttons.len() - 1)].1;
                if decision != ApprovalDecision::Deny && !self.approval_readable {
                    self.status_banner =
                        "Terminal too small to show the request: enlarge it to allow".to_string();
                } else {
                    self.decide_approval(&m.request_id, decision);
                    return;
                }
            }
            _ => {}
        }
        self.modal = Some(Modal::Approval(m));
    }

    fn decide_approval(&mut self, request_id: &str, decision: ApprovalDecision) {
        let Some(active) = self.active_session_id().map(str::to_string) else {
            return;
        };
        let Some(a) = self
            .pending_approvals
            .iter_mut()
            .find(|a| a.request_id == request_id && a.session_id == active && !a.sending)
        else {
            return;
        };
        a.sending = true;
        a.error = None;
        let (session_id, request_id) = (a.session_id.clone(), a.request_id.clone());
        self.status_banner = "Sending decision...".to_string();
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        tokio::spawn(async move {
            let result = client
                .decide_mcp_request(&session_id, &request_id, decision)
                .await
                .map_err(|e| e.to_string());
            let _ = tx.send(AppAction::ApprovalDecided {
                session_id,
                request_id,
                decision,
                result,
            });
        });
        self.open_next_request();
    }

    /// `Ok(false)`: the daemon no longer knows the request.
    pub fn on_approval_decided(
        &mut self,
        session_id: &str,
        request_id: &str,
        decision: ApprovalDecision,
        result: Result<bool, String>,
    ) {
        let pos = self
            .pending_approvals
            .iter()
            .position(|a| a.request_id == request_id && a.session_id == session_id);
        match result {
            Ok(applied) => {
                if let Some(pos) = pos {
                    self.pending_approvals.remove(pos);
                }
                self.status_banner = if !applied {
                    "Request already resolved or expired: your decision was not applied"
                } else if decision == ApprovalDecision::Deny {
                    "Permission denied"
                } else {
                    "Permission allowed"
                }
                .to_string();
            }
            Err(err) => {
                self.status_banner = format!("Decision not sent: {}", clean_line(&err));
                let Some(pos) = pos else {
                    return;
                };
                let a = &mut self.pending_approvals[pos];
                a.sending = false;
                a.error = Some(err);
                if self.modal.is_none() {
                    self.show_approval(request_id.to_string());
                }
            }
        }
    }

    // ---- browser grant ----

    /// Browser status of the active chat; `None` for drafts and older daemons.
    pub fn browser_status(&self) -> Option<&SessionBrowserStatus> {
        let active = self.active_session_id()?;
        self.browser
            .status
            .as_ref()
            .filter(|(id, _)| id == active)
            .map(|(_, s)| s)
    }

    pub fn reset_browser(&mut self) {
        self.browser.status = None;
        self.browser.gen_id += 1;
        self.browser.in_flight = None;
        self.browser.reread = false;
        self.browser.stop_wanted = None;
    }

    /// Live `browser_status`: always the newest state.
    pub fn on_browser_status(&mut self, session_id: &str, status: SessionBrowserStatus) {
        self.browser.gen_id += 1;
        self.browser.status = Some((session_id.to_string(), status));
    }

    /// The event is never replayed: read the state on chat open and after a reconnect.
    pub fn fetch_browser_status(&mut self) {
        let Some(session_id) = self.active_session_id().map(str::to_string) else {
            return;
        };
        if self.browser.in_flight.is_some() {
            self.browser.reread = true;
            return;
        }
        self.browser.gen_id += 1;
        let gen_id = self.browser.gen_id;
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        tokio::spawn(async move {
            let result = client
                .get_session_browser(&session_id)
                .await
                .map_err(|e| e.to_string());
            let _ = tx.send(AppAction::BrowserStatusLoaded {
                session_id,
                gen_id,
                result,
            });
        });
    }

    pub fn on_browser_loaded(
        &mut self,
        session_id: &str,
        gen_id: u64,
        result: Result<Option<SessionBrowserStatus>, String>,
    ) {
        if gen_id != self.browser.gen_id || self.active_session_id() != Some(session_id) {
            return;
        }
        // `Ok(None)` is a daemon without browser support; errors keep what we know.
        if let Ok(Some(status)) = result {
            self.browser.status = Some((session_id.to_string(), status));
        }
    }

    pub fn set_browser(&mut self, enabled: bool) {
        let Some(session_id) = self.active_session_id().map(str::to_string) else {
            return;
        };
        // Stopping is never held back by an earlier change.
        if enabled && self.browser.in_flight.is_some() {
            self.status_banner = "Updating... wait for the previous change".to_string();
            return;
        }
        self.browser.gen_id += 1;
        let gen_id = self.browser.gen_id;
        self.browser.in_flight = Some((gen_id, enabled));
        self.browser.stop_wanted = (!enabled).then(|| session_id.clone());
        self.status_banner = "Updating browser access...".to_string();
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        tokio::spawn(async move {
            let result = client
                .set_session_browser(&session_id, enabled)
                .await
                .map_err(|e| e.to_string());
            let _ = tx.send(AppAction::BrowserGrantSet {
                session_id,
                gen_id,
                result,
            });
        });
    }

    pub fn on_browser_set(
        &mut self,
        session_id: &str,
        gen_id: u64,
        result: Result<SessionBrowserStatus, String>,
    ) {
        if self.active_session_id() != Some(session_id) {
            return;
        }
        if self.browser.in_flight.map(|(latest, _)| latest) != Some(gen_id) {
            // Superseded. The daemon may have applied it after the newer write.
            if self.browser.in_flight.is_none() {
                self.fetch_browser_status();
            } else {
                self.browser.reread = true;
            }
            return;
        }
        self.browser.in_flight = None;
        match result {
            Ok(status) => {
                self.status_banner = if status.enabled {
                    "Browser on for this chat"
                } else {
                    "Browser off for this chat"
                }
                .to_string();
                if gen_id == self.browser.gen_id {
                    self.browser.status = Some((session_id.to_string(), status));
                }
            }
            Err(err) => {
                self.status_banner = format!("Browser update failed: {}", clean_line(&err));
            }
        }
        if std::mem::take(&mut self.browser.reread) {
            self.fetch_browser_status();
        }
    }

    /// Alt+w: turns the Browser grant off for this chat.
    pub fn stop_browser(&mut self) {
        let enabling = matches!(self.browser.in_flight, Some((_, true)));
        if enabling
            || self
                .browser_status()
                .is_some_and(|b| b.enabled || b.active.is_some())
        {
            self.set_browser(false);
        } else {
            self.status_banner = "Browser is not on for this chat".to_string();
        }
    }

    /// Rows of the `/options` popup; empty when the daemon reports no browser support.
    pub fn browser_option_rows(&self) -> Vec<PopupItem> {
        let item = |label: String, kind: ItemKind| PopupItem {
            label,
            value: None,
            kind,
            search: None,
            hidden_unfiltered: false,
        };
        let info = |label: String| item(label, ItemKind::Action("browser-info".to_string()));
        if self.active_session.as_ref().is_some_and(|s| s.draft) {
            return vec![info("Browser · available after the first message".into())];
        }
        let Some(b) = self.browser_status() else {
            return Vec::new();
        };
        let chrome = if b.connected {
            "Chrome connected"
        } else {
            "Chrome not connected"
        };
        let mut rows = Vec::new();
        if b.available || b.enabled {
            rows.push(item(
                format!("Browser · {chrome}"),
                ItemKind::Toggle {
                    id: "browser".to_string(),
                    on: b.enabled,
                },
            ));
        } else {
            rows.push(info("Browser · unavailable".into()).with_value("off"));
        }
        if !b.available {
            let reason = b.unavailable_reason.as_deref().unwrap_or("Not available");
            rows.extend(
                wrap_all(reason, 48)
                    .into_iter()
                    .map(|l| info(format!("  {}", l.trim_end()))),
            );
        }
        if b.approvals_required {
            rows.push(info("  This chat runs with approvals".into()));
        }
        rows
    }

    /// Lines shown between the messages and the composer.
    pub fn browser_banner(&self) -> Vec<String> {
        let mut lines = Vec::new();
        if self.has_pending_approval() && !matches!(self.modal, Some(Modal::Approval(_))) {
            lines.push("⚠ Permission request pending · Alt+P review".to_string());
        }
        let Some(b) = self.browser_status() else {
            return lines;
        };
        if let Some(site) = &b.waiting_for_site {
            lines.push(format!(
                "Click Allow in Chrome on the computer to open {}.",
                clean_line(site)
            ));
        }
        if let Some(active) = &b.active {
            let what = match &active.site {
                Some(site) => format!("Browser: {}", clean_line(site)),
                None => "Browser active".to_string(),
            };
            // The shortcut comes first so a long site never pushes it off screen.
            lines.push(format!("● Alt+w stop · {what}"));
        } else if b.enabled
            && self.browser.in_flight.is_none()
            && self.browser.stop_wanted.as_deref() == self.active_session_id()
        {
            // A Stop that did not stick must be visible even with no page open.
            lines.push("● Alt+w stop · Browser still on for this chat".to_string());
        }
        lines
    }
}

/// Permission overlay anchored above the composer. Long content scrolls and says so.
pub fn draw_approval_overlay(frame: &mut Frame, app: &mut App, m: &ApprovalModal) -> Rect {
    let screen = frame.area();
    let comp = app.layout.composer;
    let total = app.open_approvals().count();
    let position = app
        .open_approvals()
        .position(|a| a.request_id == m.request_id);
    let Some(a) = app.shown_approval(&m.request_id).cloned() else {
        return Rect::default();
    };
    let width = comp.width.clamp(20.min(screen.width), screen.width);
    let inner = (width as usize).saturating_sub(4).max(2);

    let bold = Style::default()
        .fg(theme::TEXT_PRIMARY)
        .add_modifier(Modifier::BOLD);
    let text = Style::default().fg(theme::TEXT_BODY);
    let mut body: Vec<(String, Style)> = wrap_all(&a.action, inner)
        .into_iter()
        .map(|l| (l, bold))
        .collect();
    if let Some(details) = &a.details {
        body.extend(wrap_all(details, inner).into_iter().map(|l| (l, text)));
    }
    if let Some(preview) = &a.preview {
        body.push((String::new(), text));
        let style = Style::default().fg(theme::AMBER_SOFT);
        body.extend(wrap_all(preview, inner).into_iter().map(|l| (l, style)));
    }
    let mut error: Vec<String> = a
        .error
        .as_deref()
        .map(|e| wrap_all(&format!("Not sent: {e}"), inner))
        .unwrap_or_default();
    error.truncate(3);

    let labels: Vec<String> = buttons(a.session_grantable, a.tool.as_deref())
        .iter()
        .enumerate()
        .map(|(i, (label, _))| {
            let mark = if i == m.selected { "▶" } else { " " };
            format!("{mark}[ {label} ]")
        })
        .collect();
    let stacked = labels.iter().map(|l| l.width() + 1).sum::<usize>() > inner;
    let button_rows = if stacked { labels.len() } else { 1 };
    let fixed = 2 + button_rows + error.len();

    // Stay above the composer unless that leaves too little of the request visible.
    let above = comp.y.saturating_sub(screen.y) as usize;
    let want = fixed + body.len();
    let room = if above >= want.min(fixed + 4) {
        above
    } else {
        screen.height as usize
    };
    let height = want.min(room).min(screen.height as usize);
    let space = height.saturating_sub(fixed);
    let scrolls = body.len() > space;
    let visible = if scrolls {
        space.saturating_sub(1)
    } else {
        space
    };
    app.approval_readable = visible > 0;
    let max_scroll = body.len().saturating_sub(visible.max(1));
    app.modal_scroll = if visible == 0 {
        0
    } else {
        app.modal_scroll.min(max_scroll)
    };
    let offset = app.modal_scroll;

    let area = Rect {
        x: comp.x.min(screen.x + screen.width.saturating_sub(width)),
        y: comp.y.saturating_sub(height as u16).max(screen.y),
        width,
        height: height as u16,
    };
    frame.render_widget(Clear, area);
    let mut lines: Vec<Line> = body
        .iter()
        .skip(offset)
        .take(visible)
        .map(|(l, style)| Line::from(Span::styled(format!(" {l}"), *style)))
        .collect();
    if scrolls {
        let below = body.len().saturating_sub(offset + visible);
        lines.push(Line::from(Span::styled(
            format!(" ↑ {offset} · ↓ {below} more lines (Up/Down)"),
            Style::default()
                .fg(theme::AMBER)
                .add_modifier(Modifier::BOLD),
        )));
    }
    lines.extend(error.into_iter().map(|l| {
        Line::from(Span::styled(
            format!(" {l}"),
            Style::default().fg(theme::RED),
        ))
    }));
    let button = |i: usize, label: &str| {
        let style = if i == m.selected {
            Style::default()
                .fg(theme::ACCENT)
                .add_modifier(Modifier::BOLD)
        } else {
            text
        };
        Span::styled(format!(" {label}"), style)
    };
    let spans = labels.iter().enumerate().map(|(i, l)| button(i, l));
    if stacked {
        lines.extend(spans.map(Line::from));
    } else {
        lines.push(Line::from(spans.collect::<Vec<_>>()));
    }

    let what = clean_line(a.tool.as_deref().unwrap_or(&a.action));
    let counter = match position {
        Some(p) if total > 1 => format!("({}/{total}) ", p + 1),
        _ => String::new(),
    };
    let block = Block::default()
        .title(format!(" Permission request {counter}· {what} "))
        .title_bottom(" ←/→ choose  ⏎ confirm  Esc later (Alt+P reopens) ")
        .borders(Borders::ALL)
        .border_style(Style::default().fg(theme::AMBER))
        .style(Style::default().bg(theme::BG_POPUP).fg(theme::TEXT_BODY));
    frame.render_widget(Paragraph::new(lines).block(block), area);
    area
}

#[cfg(test)]
#[path = "browser_tests.rs"]
mod tests;
