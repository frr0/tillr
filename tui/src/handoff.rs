//! The Handoff modal and the client side of the quick carry-over, which sends the last
//! exchange of a chat to a new one. The context/prompt builders port those of
//! `desktop/src/state.rs` (same output text).

use crate::protocol::{
    AgentType, ChatMessage, DEFAULT_MODEL_LABEL, DefaultModelInfo, MessageRole, ModelOption,
    default_model_description, hides_model,
};
use ratatui::layout::Rect;

const HANDOFF_MAX_REQUEST_CHARS: usize = 2_000;
const HANDOFF_MAX_REPLY_CHARS: usize = 4_000;
const HANDOFF_REQUEST_HEADING: &str = "Last user request";
const HANDOFF_REPLY_HEADING: &str = "Last assistant reply";
const HANDOFF_HEADINGS: [&str; 2] = [HANDOFF_REQUEST_HEADING, HANDOFF_REPLY_HEADING];

/// Longest next request the daemon accepts.
pub const HANDOFF_MAX_NEXT_REQUEST_CHARS: usize = 20_000;

const NEXT_REQUEST_ROWS: usize = 4;

/// How the chat is carried over.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HandoffContext {
    /// The daemon asks the agent for a note and opens a chat from it.
    Note,
    /// The client sends the last request and reply to a new chat.
    Quick,
}

impl HandoffContext {
    pub fn label(self) -> &'static str {
        match self {
            Self::Note => "Summary note",
            Self::Quick => "Quick carry-over",
        }
    }

    pub fn hint(self) -> &'static str {
        match self {
            Self::Note => "The agent writes a short note",
            Self::Quick => "Last request and reply, no extra tokens",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HandoffField {
    Agent,
    Model,
    Context,
    Next,
}

impl HandoffField {
    const ORDER: [Self; 4] = [Self::Agent, Self::Model, Self::Context, Self::Next];

    /// The field `delta` steps away, wrapping around.
    pub fn step(self, delta: isize) -> Self {
        let i = Self::ORDER.iter().position(|f| *f == self).unwrap_or(0) as isize;
        Self::ORDER[(i + delta).rem_euclid(Self::ORDER.len() as isize) as usize]
    }
}

/// What a click on a part of the modal does.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HandoffHit {
    Agent(AgentType),
    Model,
    ModelRow(usize),
    Context(HandoffContext),
    Next,
    Submit,
    Cancel,
}

/// Visual role of a piece of text; `ui.rs` maps it to theme styles.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Tone {
    Label,
    FocusLabel,
    Text,
    Muted,
    Dim,
    Selected,
    Heading,
    Error,
}

#[derive(Debug, Clone)]
pub struct Seg {
    pub text: String,
    pub tone: Tone,
    pub hit: Option<HandoffHit>,
}

fn seg(text: impl Into<String>, tone: Tone) -> Seg {
    Seg {
        text: text.into(),
        tone,
        hit: None,
    }
}

fn hit(text: impl Into<String>, tone: Tone, hit: HandoffHit) -> Seg {
    Seg {
        text: text.into(),
        tone,
        hit: Some(hit),
    }
}

pub type Row = Vec<Seg>;

/// Everything drawn inside the modal border: the body rows and the key hint line.
pub struct HandoffView {
    pub rows: Vec<Row>,
    pub hint: Row,
}

/// State of the handoff modal.
#[derive(Debug, Clone)]
pub struct HandoffModal {
    pub source: AgentType,
    pub cwd: String,
    /// Compact last-exchange summary used by the quick carry-over (empty: nothing to carry).
    pub context: String,
    /// Agent of the new chat (`None`: not chosen yet).
    pub target: Option<AgentType>,
    pub mode: HandoffContext,
    pub focus: HandoffField,
    /// Optional "What to do next" text, used by both modes.
    pub next_request: String,
    /// The text came from the composer, so closing or sending the modal updates it.
    pub from_composer: bool,
    /// First visible line of the carry-over preview.
    pub scroll: usize,
    /// Model chosen for the new chat (`None`: the agent default) and its display label.
    pub model: Option<String>,
    pub model_label: String,
    /// Models of the target subscription (without the default entry), once loaded.
    pub models: Vec<ModelOption>,
    pub models_loading: bool,
    pub models_error: Option<String>,
    pub default_model: Option<DefaultModelInfo>,
    /// Inline model list state: open flag, text filter and highlighted row.
    pub list_open: bool,
    pub filter: String,
    pub selected: usize,
}

impl HandoffModal {
    /// A modal with no agent chosen. Quick carry-over needs something to carry over.
    pub fn new(
        source: AgentType,
        cwd: String,
        context: String,
        mode: HandoffContext,
        next_request: String,
    ) -> Self {
        let mode = if context.is_empty() {
            HandoffContext::Note
        } else {
            mode
        };
        Self {
            source,
            cwd,
            context,
            target: None,
            mode,
            focus: HandoffField::Agent,
            next_request,
            from_composer: true,
            scroll: 0,
            model: None,
            model_label: DEFAULT_MODEL_LABEL.to_string(),
            models: Vec::new(),
            models_loading: false,
            models_error: None,
            default_model: None,
            list_open: false,
            filter: String::new(),
            selected: 0,
        }
    }

    pub fn can_carry_over(&self) -> bool {
        !self.context.is_empty()
    }

    pub fn set_mode(&mut self, mode: HandoffContext) {
        if mode == HandoffContext::Note || self.can_carry_over() {
            self.mode = mode;
        }
    }

    /// Chooses the agent; a different one resets the model. Returns whether it changed.
    pub fn set_target(&mut self, agent: AgentType) -> bool {
        if self.target == Some(agent) {
            return false;
        }
        self.target = Some(agent);
        self.model = None;
        self.model_label = DEFAULT_MODEL_LABEL.to_string();
        self.models.clear();
        self.models_loading = true;
        self.models_error = None;
        self.default_model = None;
        self.close_list();
        true
    }

    /// The agent `delta` places from the chosen one (from an end when none is chosen).
    pub fn neighbour_agent(&self, delta: isize) -> AgentType {
        let n = AgentType::ALL.len() as isize;
        let from = self
            .target
            .and_then(|t| AgentType::ALL.iter().position(|a| *a == t))
            .map(|i| i as isize)
            .unwrap_or(if delta > 0 { -1 } else { 0 });
        AgentType::ALL[(from + delta).rem_euclid(n) as usize]
    }

    /// Opens the model list, once an agent is chosen.
    pub fn open_list(&mut self) {
        self.list_open = self.target.is_some();
    }

    /// Rows of the inline model list: the default entry plus the models matching the filter.
    /// Each row is `(value, label)`; an empty value means the agent default.
    pub fn model_rows(&self) -> Vec<(String, String)> {
        let q = self.filter.trim().to_lowercase();
        let mut rows = vec![(String::new(), DEFAULT_MODEL_LABEL.to_string())];
        rows.extend(
            self.models
                .iter()
                .filter(|m| {
                    !hides_model(self.default_model.as_ref(), &m.value, self.model.as_deref())
                })
                .filter(|m| {
                    q.is_empty()
                        || m.label.to_lowercase().contains(&q)
                        || m.value.to_lowercase().contains(&q)
                })
                .map(|m| (m.value.clone(), m.label.clone())),
        );
        if q.is_empty() || DEFAULT_MODEL_LABEL.to_lowercase().contains(&q) {
            rows
        } else {
            rows.split_off(1)
        }
    }

    /// Stores the loaded models; a failure keeps the default model.
    pub fn set_models(&mut self, res: Result<Vec<ModelOption>, String>) {
        self.models_loading = false;
        match res {
            Ok(models) => {
                self.models = models;
                self.models_error = None;
            }
            Err(e) => self.models_error = Some(e),
        }
    }

    /// Applies the highlighted list row and collapses the list.
    pub fn pick_selected(&mut self) {
        let rows = self.model_rows();
        if let Some((value, label)) = rows.get(self.selected) {
            self.model = (!value.is_empty()).then(|| value.clone());
            self.model_label = label.clone();
        }
        self.close_list();
    }

    pub fn close_list(&mut self) {
        self.list_open = false;
        self.filter.clear();
        self.selected = 0;
    }

    /// First message of a quick carry-over: summary + next request (default if empty).
    pub fn prompt(&self) -> String {
        build_handoff_prompt(
            self.source,
            &self.cwd,
            &self.context,
            self.next_request.trim(),
        )
    }

    /// Preview lines (is_heading, text), hard-wrapped to `width` columns so that the
    /// scroll bounds match exactly what is drawn.
    pub fn preview_lines(&self, width: usize) -> Vec<(bool, String)> {
        let mut out = Vec::new();
        for (heading, body) in parse_handoff_context(&self.context) {
            if !heading.is_empty() {
                out.extend(wrap_hard(&heading, width).into_iter().map(|l| (true, l)));
            }
            for line in body.lines() {
                out.extend(wrap_hard(line, width).into_iter().map(|l| (false, l)));
            }
            out.push((false, String::new()));
        }
        out
    }

    /// Field rows and the range of them the focused field takes.
    fn field_rows(&self, width: usize) -> (Vec<Row>, std::ops::Range<usize>) {
        let label = |field: HandoffField, text: &str| {
            if self.focus == field {
                seg(format!("› {text}"), Tone::FocusLabel)
            } else {
                seg(format!("  {text}"), Tone::Label)
            }
        };
        let mut rows: Vec<Row> = Vec::new();
        let mut focused = 0..0;
        let mut close = |field: HandoffField, start: usize, end: usize| {
            if self.focus == field {
                focused = start..end;
            }
        };

        // Agent chips, wrapped to the width.
        let start = rows.len();
        rows.push(vec![label(HandoffField::Agent, "Agent")]);
        let mut chips: Row = vec![seg("  ", Tone::Text)];
        let mut used = 2;
        for agent in AgentType::ALL {
            let chosen = self.target == Some(agent);
            let text = if chosen {
                format!("[{}]", agent.label())
            } else {
                format!(" {} ", agent.label())
            };
            let len = text.chars().count();
            if used + len > width && used > 2 {
                rows.push(std::mem::replace(&mut chips, vec![seg("  ", Tone::Text)]));
                used = 2;
            }
            used += len + 1;
            let tone = if chosen { Tone::Selected } else { Tone::Muted };
            chips.push(hit(text, tone, HandoffHit::Agent(agent)));
            chips.push(seg(" ", Tone::Text));
        }
        rows.push(chips);
        if let Some(agent) = self.target {
            rows.push(vec![seg(
                format!("  {}", subscription_subtitle(agent)),
                Tone::Dim,
            )]);
        }
        close(HandoffField::Agent, start, rows.len());

        let start = rows.len();
        let mut model = vec![label(HandoffField::Model, "Model  ")];
        if self.target.is_some() {
            model.push(hit(
                format!("{} ▾", self.model_label),
                Tone::Text,
                HandoffHit::Model,
            ));
            if self.models_loading {
                model.push(seg("  Loading models…", Tone::Dim));
            }
        } else {
            model.push(seg("choose an agent first", Tone::Dim));
        }
        rows.push(model);
        if let Some(ref err) = self.models_error {
            rows.push(vec![seg(
                format!("  Models error: {err} (using default)"),
                Tone::Error,
            )]);
        }
        close(HandoffField::Model, start, rows.len());

        let start = rows.len();
        rows.push(vec![label(HandoffField::Context, "Context")]);
        for mode in [HandoffContext::Note, HandoffContext::Quick] {
            let target = HandoffHit::Context(mode);
            let disabled = mode == HandoffContext::Quick && !self.can_carry_over();
            let chosen = self.mode == mode;
            let tone = if disabled {
                Tone::Dim
            } else if chosen {
                Tone::Selected
            } else {
                Tone::Muted
            };
            let mark = if chosen { "(•)" } else { "( )" };
            let name = format!("{mark} {}", mode.label());
            let help = if disabled {
                "Nothing to carry over yet"
            } else {
                mode.hint()
            };
            let inline = 2 + name.chars().count() + 2 + help.chars().count() <= width;
            let mut row = vec![seg("  ", Tone::Text), hit(name, tone, target)];
            if inline {
                row.push(hit(format!("  {help}"), Tone::Dim, target));
                rows.push(row);
            } else {
                rows.push(row);
                for line in wrap_hard(help, width.saturating_sub(6)) {
                    rows.push(vec![hit(format!("      {line}"), Tone::Dim, target)]);
                }
            }
        }
        close(HandoffField::Context, start, rows.len());

        let start = rows.len();
        let mut header = label(HandoffField::Next, "What to do next (optional)");
        header.hit = Some(HandoffHit::Next);
        rows.push(vec![header]);
        // Wrapped input; the last rows stay visible and the cursor sits at the end.
        let text_w = width.saturating_sub(3).max(1);
        let mut input: Vec<String> = self
            .next_request
            .split('\n')
            .flat_map(|l| wrap_hard(l, text_w))
            .collect();
        if self.focus == HandoffField::Next
            && let Some(last) = input.last_mut()
        {
            last.push('▏');
        }
        let skip = input.len().saturating_sub(NEXT_REQUEST_ROWS);
        for line in input.into_iter().skip(skip) {
            let pad = width.saturating_sub(2);
            rows.push(vec![hit(
                format!("  {line:<pad$}"),
                Tone::Text,
                HandoffHit::Next,
            )]);
        }
        close(HandoffField::Next, start, rows.len());
        (rows, focused)
    }

    fn list_rows(&self, height: usize) -> Vec<Row> {
        let rows = self.model_rows();
        let mut lines = vec![vec![
            seg("Filter: ", Tone::Dim),
            seg(format!("{}▏", self.filter), Tone::Text),
        ]];
        if self.models_loading {
            lines.push(vec![seg("Loading models…", Tone::Dim)]);
        }
        // The default entry (empty value) takes a second line for its description.
        let extra = usize::from(rows.first().is_some_and(|(v, _)| v.is_empty()));
        let visible = height.saturating_sub(lines.len() + extra).max(1);
        let sel = self.selected.min(rows.len().saturating_sub(1));
        let start = sel.saturating_sub(visible - 1);
        for (i, (value, label)) in rows.iter().enumerate().skip(start).take(visible) {
            let tone = if i == sel {
                Tone::Selected
            } else {
                Tone::Muted
            };
            lines.push(vec![hit(
                format!(" {label}"),
                tone,
                HandoffHit::ModelRow(i),
            )]);
            if value.is_empty() {
                let desc = default_model_description(self.default_model.as_ref());
                lines.push(vec![hit(
                    format!("   {desc}"),
                    Tone::Dim,
                    HandoffHit::ModelRow(i),
                )]);
            }
        }
        lines.truncate(height);
        lines
    }

    fn hint_row(&self) -> Row {
        if self.list_open {
            return vec![
                seg("Type to filter · ↑/↓ select · Enter choose · ", Tone::Dim),
                hit("Esc/Tab close list", Tone::Dim, HandoffHit::Cancel),
            ];
        }
        let enter = if self.target.is_some() {
            hit("Enter continue", Tone::Muted, HandoffHit::Submit)
        } else {
            seg("Choose an agent", Tone::Muted)
        };
        let field = match self.focus {
            HandoffField::Agent => " · ←/→ agent",
            HandoffField::Model => " · Space models",
            HandoffField::Context => " · ↑/↓ option",
            HandoffField::Next => " · Alt+Enter newline",
        };
        vec![
            enter,
            seg(" · ", Tone::Dim),
            hit("Esc cancel", Tone::Muted, HandoffHit::Cancel),
            seg(format!(" · Tab field{field}"), Tone::Dim),
        ]
    }

    /// Rows available above the hint line, and the text width.
    fn body_size(area: Rect) -> (usize, usize) {
        (
            area.height.saturating_sub(3).max(1) as usize,
            area.width.saturating_sub(2).max(1) as usize,
        )
    }

    /// Preview rows left under the fields (quick carry-over only).
    fn preview_height(&self, area: Rect) -> usize {
        if self.list_open || self.mode != HandoffContext::Quick {
            return 0;
        }
        let (height, width) = Self::body_size(area);
        // One row separates the preview from the fields.
        height.saturating_sub(self.field_rows(width).0.len() + 1)
    }

    /// What is drawn inside the modal placed in `area`. On small terminals the fields
    /// scroll so that the focused one stays visible.
    pub fn view(&self, area: Rect) -> HandoffView {
        let (height, width) = Self::body_size(area);
        let rows = if self.list_open {
            self.list_rows(height)
        } else {
            let (mut rows, focused) = self.field_rows(width);
            let offset = focused.end.saturating_sub(height).min(focused.start);
            rows.drain(..offset);
            rows.truncate(height);
            let preview_h = self.preview_height(area);
            if preview_h > 0 {
                rows.push(Vec::new());
                let preview = self.preview_lines(width);
                let skip = self.scroll.min(preview.len().saturating_sub(preview_h));
                rows.extend(preview.into_iter().skip(skip).take(preview_h).map(
                    |(is_heading, text)| {
                        let tone = if is_heading {
                            Tone::Heading
                        } else {
                            Tone::Muted
                        };
                        vec![seg(text, tone)]
                    },
                ));
            }
            rows
        };
        HandoffView {
            rows,
            hint: self.hint_row(),
        }
    }

    /// The clickable part at screen position `(x, y)` of the modal drawn in `area`.
    pub fn hit_at(&self, area: Rect, x: u16, y: u16) -> Option<HandoffHit> {
        let col = usize::from(x.checked_sub(area.x + 1)?);
        let line = usize::from(y.checked_sub(area.y + 1)?);
        let view = self.view(area);
        let row = if line + 3 == usize::from(area.height) {
            &view.hint
        } else {
            view.rows.get(line)?
        };
        let mut end = 0;
        row.iter()
            .find(|s| {
                end += s.text.chars().count();
                col < end
            })
            .and_then(|s| s.hit)
    }

    /// Largest useful preview scroll offset when the modal is drawn in `area`.
    pub fn max_scroll(&self, area: Rect) -> usize {
        let visible = self.preview_height(area);
        if visible == 0 {
            return 0;
        }
        self.preview_lines(Self::body_size(area).1)
            .len()
            .saturating_sub(visible)
    }

    /// Scrolls the preview by `delta` lines, clamped to the drawn content.
    pub fn scroll_by(&mut self, delta: isize, area: Rect) {
        let max = self.max_scroll(area);
        self.scroll = self.scroll.saturating_add_signed(delta).min(max);
    }
}

/// Hard-wraps `text` into chunks of at most `width` chars (always at least one line).
pub fn wrap_hard(text: &str, width: usize) -> Vec<String> {
    let width = width.max(1);
    let chars: Vec<char> = text.chars().collect();
    if chars.is_empty() {
        return vec![String::new()];
    }
    chars.chunks(width).map(|c| c.iter().collect()).collect()
}

/// Screen rectangle of the handoff modal.
pub fn modal_rect(screen: Rect) -> Rect {
    let width = 72
        .min(screen.width.saturating_sub(2))
        .max(20)
        .min(screen.width);
    let height = 20
        .min(screen.height.saturating_sub(2))
        .max(8)
        .min(screen.height);
    Rect {
        x: screen.x + screen.width.saturating_sub(width) / 2,
        y: screen.y + screen.height.saturating_sub(height) / 2,
        width,
        height,
    }
}

/// Subscription / product one-liner shown under the chosen agent.
pub fn subscription_subtitle(agent: AgentType) -> &'static str {
    match agent {
        AgentType::Agy => "Google Antigravity · Gemini subscription",
        AgentType::Claude => "Claude subscription · Claude Code",
        AgentType::Opencode => "OpenCode free",
        AgentType::Codex => "ChatGPT / OpenAI",
        AgentType::Copilot => "GitHub Copilot",
    }
}

fn head_chars(text: &str, max: usize) -> String {
    match text.char_indices().nth(max) {
        Some((i, _)) => format!("{}\n[...truncated]", &text[..i]),
        None => text.to_string(),
    }
}

fn tail_chars(text: &str, max: usize) -> String {
    let n = text.chars().count();
    if n <= max {
        return text.to_string();
    }
    let start = text
        .char_indices()
        .nth(n - max)
        .map(|(i, _)| i)
        .unwrap_or(0);
    format!("[...truncated]\n{}", &text[start..])
}

/// Formats the last user request and last assistant reply (empty parts skipped).
pub fn build_handoff_context(request: &str, reply: &str) -> String {
    let mut parts = Vec::new();
    if !request.is_empty() {
        parts.push(format!(
            "## {}\n\n{}",
            HANDOFF_REQUEST_HEADING,
            head_chars(request, HANDOFF_MAX_REQUEST_CHARS)
        ));
    }
    if !reply.is_empty() {
        parts.push(format!(
            "## {}\n\n{}",
            HANDOFF_REPLY_HEADING,
            tail_chars(reply, HANDOFF_MAX_REPLY_CHARS)
        ));
    }
    parts.join("\n\n")
}

/// Splits a handoff context into `(heading, body)` sections, for a readable preview.
///
/// Only the top-level headings written by [`build_handoff_context`] start a section, and
/// each at most once, so markdown headings inside the reply stay part of its body.
pub fn parse_handoff_context(context: &str) -> Vec<(String, String)> {
    let mut sections: Vec<(String, String)> = Vec::new();
    let mut heading = String::new();
    let mut body = String::new();
    let mut seen: Vec<&str> = Vec::new();
    for line in context.lines() {
        let known = HANDOFF_HEADINGS
            .iter()
            .find(|h| line.trim_end() == format!("## {h}"));
        if let Some(h) = known
            && !seen.contains(h)
        {
            seen.push(h);
            let text = body.trim();
            if !text.is_empty() {
                sections.push((heading.clone(), text.to_string()));
            }
            heading = (*h).to_string();
            body.clear();
        } else {
            body.push_str(line);
            body.push('\n');
        }
    }
    let text = body.trim();
    if !text.is_empty() {
        sections.push((heading, text.to_string()));
    }
    sections
}

/// Limit errors from the CLIs are a line or two; longer replies are normal answers.
const USAGE_LIMIT_MAX_CHARS: usize = 400;

/// Heuristic match for the "out of quota / credits" replies of the agent CLIs.
pub fn looks_like_usage_limit(text: &str) -> bool {
    let text = text.trim();
    if text.chars().count() > USAGE_LIMIT_MAX_CHARS {
        return false;
    }
    let t = text.to_lowercase();
    [
        "usage limit",
        "hit your limit",
        "limit reached",
        "quota exceeded",
        "exceeded your current quota",
        "resource_exhausted",
        "resource exhausted",
        "credit balance is too low",
        "out of credits",
        "insufficient credits",
        "limit will reset",
        "limit resets",
    ]
    .iter()
    .any(|needle| t.contains(needle))
}

/// Handoff context of a chat: last user message + last non-empty, non-usage-limit reply.
pub fn handoff_context_from_messages(messages: &[ChatMessage]) -> String {
    let last = |role: MessageRole, skip_limit: bool| {
        messages
            .iter()
            .rev()
            .filter(|m| m.role == role)
            .map(|m| m.text.trim())
            .find(|t| !t.is_empty() && !(skip_limit && looks_like_usage_limit(t)))
            .unwrap_or("")
    };
    build_handoff_context(
        last(MessageRole::User, false),
        last(MessageRole::Assistant, true),
    )
}

/// Builds the first message of a session that continues a chat started with another agent.
pub fn build_handoff_prompt(from: AgentType, cwd: &str, context: &str, next: &str) -> String {
    let mut out = format!(
        "[Handoff] This conversation was started with another coding agent ({from}) in `{cwd}`, \
         which ran out of usage/credits. Only the last exchange is included below to save tokens. \
         Any file changes are already on disk: rebuild the rest of the context from the repository \
         (`git status`, `git diff`, `git log -5 --oneline`) instead of redoing work.\n",
        from = from.label()
    );
    out.push_str("\n<previous_conversation>\n");
    out.push_str(context);
    out.push_str("\n</previous_conversation>\n\n");
    if next.is_empty() {
        out.push_str(
            "Briefly confirm what was being done and what is left, then continue the unfinished \
             task. If nothing is left, wait for my next request.",
        );
    } else {
        out.push_str("My next request:\n\n");
        out.push_str(next);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn msg(role: MessageRole, text: &str) -> ChatMessage {
        ChatMessage {
            id: "m".into(),
            role,
            text: text.into(),
            images: None,
            thinking: None,
            tool_calls: None,
            parts: None,
            question_options: None,
            usage: None,
            context_tokens: None,
            context_window: None,
            created_at: String::new(),
        }
    }

    #[test]
    fn context_truncates_head_of_request_and_tail_of_reply() {
        let long = format!("{}TAIL", "é".repeat(HANDOFF_MAX_REPLY_CHARS + 10));
        let c = build_handoff_context("req", &long);
        assert!(c.starts_with("## Last user request\n\nreq\n\n## Last assistant reply"));
        assert!(c.contains("[...truncated]"));
        assert!(c.ends_with("TAIL"));
        assert!(!c.contains(&"é".repeat(HANDOFF_MAX_REPLY_CHARS + 1)));
        let req = format!("HEAD{}", "x".repeat(HANDOFF_MAX_REQUEST_CHARS + 10));
        let c = build_handoff_context(&req, "");
        assert!(c.contains("HEAD") && c.ends_with("[...truncated]"));
        assert_eq!(build_handoff_context("", ""), "");
    }

    #[test]
    fn parse_roundtrip_keeps_reply_headings_in_body() {
        let reply = "Done.\n\n## Changes\n\n- a\n- b";
        let s = parse_handoff_context(&build_handoff_context("fix it", reply));
        assert_eq!(s.len(), 2);
        assert_eq!(
            s[0],
            ("Last user request".to_string(), "fix it".to_string())
        );
        assert_eq!(s[1].0, "Last assistant reply");
        assert!(s[1].1.contains("## Changes"));
    }

    #[test]
    fn prompt_default_vs_next_request() {
        let ctx = build_handoff_context("a", "b");
        let p = build_handoff_prompt(AgentType::Claude, "/p", &ctx, "");
        assert!(p.starts_with("[Handoff]") && p.contains("(claude) in `/p`"));
        assert!(p.contains("<previous_conversation>\n## Last user request"));
        assert!(p.ends_with("wait for my next request."));
        let p = build_handoff_prompt(AgentType::Claude, "/p", &ctx, "go on");
        assert!(p.ends_with("My next request:\n\ngo on"));
    }

    #[test]
    fn usage_limit_replies_are_skipped() {
        let msgs = vec![
            msg(MessageRole::User, "do it"),
            msg(MessageRole::Assistant, "real answer"),
            msg(MessageRole::User, "more"),
            msg(MessageRole::Assistant, "You've hit your limit, resets 5pm"),
        ];
        let c = handoff_context_from_messages(&msgs);
        assert!(c.contains("more") && c.contains("real answer"));
        assert!(!c.contains("hit your limit"));
        assert_eq!(handoff_context_from_messages(&[]), "");
    }

    fn modal_with(context: &str) -> HandoffModal {
        let mut m = HandoffModal::new(
            AgentType::Claude,
            "/p".into(),
            context.into(),
            HandoffContext::Quick,
            String::new(),
        );
        m.set_target(AgentType::Codex);
        m.set_models(Ok(Vec::new()));
        m.focus = HandoffField::Next;
        m
    }

    fn text(view: &HandoffView) -> String {
        view.rows
            .iter()
            .chain([&view.hint])
            .map(|r| r.iter().map(|s| s.text.as_str()).collect::<String>())
            .collect::<Vec<_>>()
            .join("\n")
    }

    #[test]
    fn scroll_clamps_to_wrapped_height() {
        let area = modal_rect(Rect::new(0, 0, 80, 24));
        // One reply line that wraps into many rows.
        let reply = "x".repeat(70 * 40);
        let mut m = modal_with(&build_handoff_context("req", &reply));
        let max = m.max_scroll(area);
        assert!(max >= 30);
        m.scroll_by(10_000, area);
        assert_eq!(m.scroll, max);
        m.scroll_by(-5, area);
        assert_eq!(m.scroll, max - 5);
        m.scroll_by(-10_000, area);
        assert_eq!(m.scroll, 0);
        // Short context never scrolls, and the note mode has no preview.
        let mut short = modal_with(&build_handoff_context("a", "b"));
        short.scroll_by(5, area);
        assert_eq!(short.scroll, 0);
        m.set_mode(HandoffContext::Note);
        assert_eq!(m.max_scroll(area), 0);
    }

    #[test]
    fn view_lists_the_fields_in_order() {
        let area = modal_rect(Rect::new(0, 0, 80, 24));
        let out = text(&modal_with("ctx").view(area));
        let at = |needle: &str| {
            out.find(needle)
                .unwrap_or_else(|| panic!("{needle}: {out}"))
        };
        assert!(at("Agent") < at("Model"));
        assert!(at("Model") < at("Context"));
        assert!(at("Context") < at("Summary note"));
        assert!(at("The agent writes a short note") < at("Quick carry-over"));
        assert!(at("Last request and reply, no extra tokens") < at("What to do next (optional)"));
        assert!(at("Enter continue") < at("Esc cancel"));
        for agent in AgentType::ALL {
            assert!(out.contains(agent.label()), "{out}");
        }
    }

    #[test]
    fn nothing_to_carry_over_disables_the_quick_option() {
        let mut m = modal_with("");
        assert_eq!(m.mode, HandoffContext::Note);
        m.set_mode(HandoffContext::Quick);
        assert_eq!(m.mode, HandoffContext::Note);
        let out = text(&m.view(modal_rect(Rect::new(0, 0, 80, 24))));
        assert!(out.contains("Nothing to carry over yet"), "{out}");
    }

    #[test]
    fn small_terminals_keep_the_focused_field_and_the_hint_visible() {
        for (w, h) in [(80, 10), (30, 12), (40, 8)] {
            let area = modal_rect(Rect::new(0, 0, w, h));
            let mut m = modal_with(&build_handoff_context("a", "b"));
            for (focus, needle) in [
                (HandoffField::Agent, "› Agent"),
                (HandoffField::Model, "› Model"),
                (HandoffField::Context, "› Context"),
                (HandoffField::Next, "▏"),
            ] {
                m.focus = focus;
                let view = m.view(area);
                assert!(view.rows.len() + 3 <= usize::from(area.height));
                let out = text(&view);
                assert!(out.contains(needle), "{w}x{h} {needle}: {out}");
                assert!(out.contains("Esc cancel"), "{out}");
            }
        }
    }

    #[test]
    fn hit_at_finds_chips_options_and_hint_keys() {
        let area = modal_rect(Rect::new(0, 0, 80, 24));
        let m = modal_with("ctx");
        let mut found = Vec::new();
        for y in area.y..area.bottom() {
            for x in area.x..area.right() {
                if let Some(h) = m.hit_at(area, x, y)
                    && !found.contains(&h)
                {
                    found.push(h);
                }
            }
        }
        for h in AgentType::ALL.map(HandoffHit::Agent).into_iter().chain([
            HandoffHit::Model,
            HandoffHit::Context(HandoffContext::Note),
            HandoffHit::Context(HandoffContext::Quick),
            HandoffHit::Next,
            HandoffHit::Submit,
            HandoffHit::Cancel,
        ]) {
            assert!(found.contains(&h), "{h:?} not clickable: {found:?}");
        }
        assert_eq!(m.hit_at(area, area.x, area.y), None);
    }

    #[test]
    fn changing_agent_resets_the_model() {
        let mut m = modal_with("ctx");
        m.model = Some("gpt".into());
        m.model_label = "GPT".into();
        assert!(!m.set_target(AgentType::Codex));
        assert_eq!(m.model.as_deref(), Some("gpt"));
        assert!(m.set_target(AgentType::Agy));
        assert_eq!(
            (m.model, m.model_label.as_str()),
            (None, DEFAULT_MODEL_LABEL)
        );
    }

    #[test]
    fn wrap_hard_splits_long_lines() {
        assert_eq!(wrap_hard("", 5), vec![String::new()]);
        assert_eq!(wrap_hard("abcdef", 4), vec!["abcd", "ef"]);
    }

    #[test]
    fn model_rows_hide_the_default_equivalent_unless_selected() {
        let mut m = modal_with("ctx");
        m.default_model = Some(DefaultModelInfo {
            description: "Currently Opus".into(),
            equivalent_value: Some("default".into()),
        });
        m.set_models(Ok(["default", "opus"]
            .map(|v| ModelOption {
                value: v.into(),
                label: v.into(),
                description: None,
                group: String::new(),
                efforts: None,
            })
            .to_vec()));
        let values =
            |m: &HandoffModal| -> Vec<String> { m.model_rows().into_iter().map(|r| r.0).collect() };
        assert_eq!(values(&m), ["", "opus"]);
        m.model = Some("default".into());
        assert_eq!(values(&m), ["", "default", "opus"]);
    }
}
