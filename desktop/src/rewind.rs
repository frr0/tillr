//! Checkpoint rewind: turn → checkpoint mapping, rewind bookkeeping and copy strings.
//!
//! Pure logic only (no egui, no I/O) so it stays unit-testable. Copy matches the web/APK client.

use crate::protocol::{AgentType, ChatMessage, CheckpointItem, MessageRole};
use std::collections::{HashMap, HashSet};

/// Max distance between a checkpoint and a history message for the label fallback.
const HISTORY_MATCH_WINDOW_MS: i64 = 2 * 60 * 1000;

pub const CONFLICT_MESSAGE: &str =
    "Can't rewind while the agent is working. Wait for the turn to finish.";

/// Checkpoint labels hold the first 200 chars of the trimmed prompt.
pub fn normalize_checkpoint_prompt(text: &str) -> String {
    text.trim().chars().take(200).collect()
}

/// Strip attachment markers like the stream dedup does so labels compare equal.
fn label_key(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(i) = rest.find("[Attached image:") {
        out.push_str(rest[..i].trim_end_matches('\n'));
        match rest[i..].find(']') {
            Some(j) => rest = &rest[i + j + 1..],
            None => {
                rest = "";
                break;
            }
        }
    }
    out.push_str(rest);
    normalize_checkpoint_prompt(&out)
}

fn parse_ms(ts: &str) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(ts)
        .ok()
        .map(|t| t.timestamp_millis())
}

/// Map user message ids to checkpoints: stream seq first, then label + timestamp for history.
pub fn map_checkpoints(
    messages: &[ChatMessage],
    checkpoints: &[CheckpointItem],
    msg_seq: &mut HashMap<String, u64>,
) -> HashMap<String, CheckpointItem> {
    let mut mapped: HashMap<String, CheckpointItem> = HashMap::new();
    let mut used: HashSet<u64> = HashSet::new();
    for m in messages.iter().filter(|m| m.role == MessageRole::User) {
        if let Some(seq) = msg_seq.get(&m.id)
            && let Some(cp) = checkpoints.iter().find(|c| c.seq == *seq)
        {
            mapped.insert(m.id.clone(), cp.clone());
            used.insert(cp.seq);
        }
    }
    for cp in checkpoints {
        if used.contains(&cp.seq) {
            continue;
        }
        let Some(label) = cp.label.as_deref() else {
            continue;
        };
        let Some(cp_time) = parse_ms(&cp.created_at) else {
            continue;
        };
        let key = normalize_checkpoint_prompt(label);
        let mut best: Option<(&ChatMessage, i64)> = None;
        for m in messages.iter().filter(|m| m.role == MessageRole::User) {
            if mapped.contains_key(&m.id)
                || msg_seq.contains_key(&m.id)
                || label_key(&m.text) != key
            {
                continue;
            }
            let Some(t) = parse_ms(&m.created_at) else {
                continue;
            };
            let dist = (t - cp_time).abs();
            if best.is_none_or(|(_, d)| dist < d) {
                best = Some((m, dist));
            }
        }
        // History carries no stream seq: demand a matching prompt and a close timestamp.
        if let Some((m, dist)) = best
            && dist <= HISTORY_MATCH_WINDOW_MS
        {
            mapped.insert(m.id.clone(), cp.clone());
            msg_seq.insert(m.id.clone(), cp.seq);
            used.insert(cp.seq);
        }
    }
    mapped
}

/// Message id of the user turn that a checkpoint `seq` belongs to.
pub fn message_for_seq(mapped: &HashMap<String, CheckpointItem>, seq: u64) -> Option<String> {
    mapped
        .iter()
        .find(|(_, c)| c.seq == seq)
        .map(|(id, _)| id.clone())
}

/// Id of the user message an incoming `user_message` event ended up as (new or deduplicated).
pub fn user_message_id_for_event(messages: &[ChatMessage], event_text: &str) -> Option<String> {
    let key = label_key(event_text);
    messages
        .iter()
        .rev()
        .find(|m| m.role == MessageRole::User && label_key(&m.text) == key)
        .map(|m| m.id.clone())
}

pub fn files_line(n: usize) -> String {
    format!("{n} file(s) restored")
}

/// Whether the agent keeps its conversation in sync with a rewind (Claude and native).
pub fn rewinds_conversation(agent: AgentType) -> bool {
    matches!(agent, AgentType::Claude | AgentType::Native)
}

pub fn conversation_line(agent: AgentType) -> &'static str {
    if rewinds_conversation(agent) {
        "Conversation: rewound too"
    } else {
        "Files only — the conversation continues"
    }
}

pub fn notice_text(seq: u64, conversation_rewound: bool, restored: usize) -> String {
    let prefix = if conversation_rewound {
        ""
    } else {
        "Files only · "
    };
    format!("{prefix}↺ Rewound to turn {seq} · {}", files_line(restored))
}

pub fn error_text(err: &str) -> String {
    if err.starts_with("HTTP 409") {
        CONFLICT_MESSAGE.to_string()
    } else {
        let msg = err.strip_prefix("HTTP ").unwrap_or(err);
        if msg.trim().is_empty() {
            "Failed to rewind this turn.".to_string()
        } else {
            msg.to_string()
        }
    }
}

/// Inline notice drawn in the transcript at message position `pos`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RewindNotice {
    pub session_id: String,
    pub pos: usize,
    pub text: String,
}

#[derive(Debug, Clone)]
pub struct RewindModal {
    pub session_id: String,
    pub target: CheckpointItem,
    pub error: Option<String>,
}

/// What to do with a rewind response or event.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EventDisposition {
    /// Our own request is in flight: remember the flag, let the HTTP result drive the UI.
    Defer,
    /// Echo of a rewind already handled from the HTTP response.
    Echo,
    /// Rewind by another client.
    External,
}

#[derive(Debug, Default)]
pub struct RewindState {
    pub checkpoints: Vec<CheckpointItem>,
    pub req_id: u64,
    pub msg_seq: HashMap<String, u64>,
    pub mapped: HashMap<String, CheckpointItem>,
    /// Seq of the rewind this client sent and is waiting on.
    pub pending: Option<u64>,
    /// `conversationRewound` of an event that arrived while `pending`.
    pub pending_event: Option<bool>,
    /// Seq of a rewind already applied from the HTTP response (swallows one echo).
    pub processed: Option<u64>,
    pub notices: Vec<RewindNotice>,
    pub worktree_branch: Option<String>,
}

impl RewindState {
    pub fn reset(&mut self) {
        *self = Self {
            req_id: self.req_id,
            ..Self::default()
        };
    }

    pub fn remap(&mut self, messages: &[ChatMessage]) {
        let cps = std::mem::take(&mut self.checkpoints);
        self.mapped = map_checkpoints(messages, &cps, &mut self.msg_seq);
        self.checkpoints = cps;
    }

    pub fn set_checkpoints(&mut self, mut cps: Vec<CheckpointItem>, messages: &[ChatMessage]) {
        cps.sort_by_key(|c| c.seq);
        self.checkpoints = cps;
        self.remap(messages);
    }

    pub fn record_user_message(&mut self, messages: &[ChatMessage], text: &str, seq: u64) {
        if let Some(id) = user_message_id_for_event(messages, text) {
            self.msg_seq.insert(id, seq);
            self.remap(messages);
        }
    }

    pub fn checkpoint_for(&self, msg_id: &str) -> Option<&CheckpointItem> {
        self.mapped.get(msg_id)
    }

    pub fn classify_event(&mut self, seq: u64, conversation_rewound: bool) -> EventDisposition {
        if self.pending == Some(seq) {
            self.pending_event = Some(conversation_rewound);
            return EventDisposition::Defer;
        }
        if self.processed == Some(seq) {
            self.processed = None;
            return EventDisposition::Echo;
        }
        EventDisposition::External
    }

    pub fn notices_at(&self, pos: usize) -> impl Iterator<Item = &RewindNotice> {
        self.notices.iter().filter(move |n| n.pos == pos)
    }
}

/// Drop `messages[idx..]`; returns the removed prompt text.
pub fn truncate_from(messages: &mut Vec<ChatMessage>, msg_id: &str) -> Option<(usize, String)> {
    let idx = messages.iter().position(|m| m.id == msg_id)?;
    let text = messages[idx].text.clone();
    messages.truncate(idx);
    Some((idx, text))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn user(id: &str, text: &str, ts: &str) -> ChatMessage {
        ChatMessage {
            id: id.into(),
            role: MessageRole::User,
            text: text.into(),
            images: None,
            thinking: None,
            tool_calls: None,
            parts: None,
            question_options: None,
            usage: None,
            created_at: ts.into(),
            source: None,
        }
    }

    fn cp(seq: u64, label: Option<&str>, ts: &str) -> CheckpointItem {
        CheckpointItem {
            seq,
            created_at: ts.into(),
            label: label.map(String::from),
            files_changed: Some(vec!["a.rs".into()]),
        }
    }

    #[test]
    fn maps_by_stream_seq() {
        let msgs = vec![user("user-ev-4", "hi", "")];
        let mut seqs = HashMap::from([("user-ev-4".to_string(), 4)]);
        let m = map_checkpoints(&msgs, &[cp(4, None, "x"), cp(9, None, "x")], &mut seqs);
        assert_eq!(m.len(), 1);
        assert_eq!(m["user-ev-4"].seq, 4);
        assert_eq!(message_for_seq(&m, 4).as_deref(), Some("user-ev-4"));
        assert_eq!(message_for_seq(&m, 9), None);
    }

    #[test]
    fn history_fallback_matches_label_within_two_minutes() {
        let msgs = vec![
            user("h1", "refactor the parser", "2026-01-01T10:00:00Z"),
            user("h2", "refactor the parser", "2026-01-01T11:00:00Z"),
            user("h3", "other", "2026-01-01T10:00:10Z"),
        ];
        let mut seqs = HashMap::new();
        let cps = [
            cp(10, Some("refactor the parser"), "2026-01-01T10:00:30Z"),
            cp(20, Some("refactor the parser"), "2026-01-01T12:00:00Z"),
            cp(30, None, "2026-01-01T10:00:00Z"),
        ];
        let m = map_checkpoints(&msgs, &cps, &mut seqs);
        assert_eq!(m.get("h1").map(|c| c.seq), Some(10));
        assert!(!m.contains_key("h2"), "too far from checkpoint 20");
        assert!(!m.contains_key("h3"));
        assert_eq!(seqs.get("h1"), Some(&10));
    }

    #[test]
    fn dedup_branch_message_gets_seq_and_maps() {
        // Optimistic message ("local-1") is kept by the stream dedup; the event seq is recorded.
        let msgs = vec![user("local-1", "do it\n[Attached image: a.png]", "")];
        let mut st = RewindState {
            checkpoints: vec![cp(12, Some("do it"), "t")],
            ..Default::default()
        };
        st.record_user_message(&msgs, "do it", 12);
        assert_eq!(st.msg_seq.get("local-1"), Some(&12));
        st.remap(&msgs);
        assert_eq!(st.checkpoint_for("local-1").map(|c| c.seq), Some(12));
    }

    #[test]
    fn notice_and_error_copy() {
        assert_eq!(
            notice_text(42, true, 3),
            "↺ Rewound to turn 42 · 3 file(s) restored"
        );
        assert_eq!(
            notice_text(42, false, 0),
            "Files only · ↺ Rewound to turn 42 · 0 file(s) restored"
        );
        assert_eq!(error_text("HTTP 409: busy"), CONFLICT_MESSAGE);
        assert_eq!(error_text("HTTP 404: no checkpoint"), "404: no checkpoint");
        assert_eq!(
            conversation_line(AgentType::Claude),
            "Conversation: rewound too"
        );
        assert_eq!(
            conversation_line(AgentType::Codex),
            "Files only — the conversation continues"
        );
        assert!(rewinds_conversation(AgentType::Native));
        assert!(rewinds_conversation(AgentType::Claude));
        assert!(!rewinds_conversation(AgentType::Opencode));
        assert_eq!(
            conversation_line(AgentType::Native),
            "Conversation: rewound too"
        );
    }

    #[test]
    fn truncate_drops_turn_and_returns_prompt() {
        let mut msgs = vec![
            user("a", "one", ""),
            user("b", "two", ""),
            user("c", "three", ""),
        ];
        assert_eq!(truncate_from(&mut msgs, "b"), Some((1, "two".to_string())));
        assert_eq!(msgs.len(), 1);
        assert_eq!(truncate_from(&mut msgs, "zzz"), None);
        assert_eq!(msgs.len(), 1);
    }

    #[test]
    fn event_dedup_against_http_response() {
        let mut st = RewindState {
            pending: Some(5),
            ..Default::default()
        };
        // Our own request in flight: the event is deferred.
        assert_eq!(st.classify_event(5, true), EventDisposition::Defer);
        assert_eq!(st.pending_event, Some(true));
        // HTTP result applied: one echo is swallowed, then events count as external.
        st.pending = None;
        st.processed = Some(5);
        assert_eq!(st.classify_event(5, true), EventDisposition::Echo);
        assert_eq!(st.classify_event(5, true), EventDisposition::External);
        assert_eq!(st.classify_event(6, false), EventDisposition::External);
    }
}
