//! State and reducer helpers for parallel side agents ("Send now").

use crate::protocol::{ChatMessage, SideAgentInfo, SideAgentStatus};
use chrono::{DateTime, Utc};
use std::collections::{HashMap, HashSet};

/// A side agent tracked by the client, anchored in the chat timeline.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SideEntry {
    pub info: SideAgentInfo,
    pub discarded: bool,
    /// Number of chat messages that precede this card.
    pub after_message_count: usize,
}

impl SideEntry {
    pub fn has_worktree(&self) -> bool {
        self.info.files_changed.unwrap_or(0) > 0 && !self.discarded && self.info.branch.is_some()
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SideState {
    pub entries: Vec<SideEntry>,
    /// Output deltas that arrived before the corresponding `side_started` event.
    pub early: HashMap<String, String>,
}

/// Counts messages whose timestamp is not strictly after `started_at`.
/// Falls back to `messages.len()` when `started_at` cannot be parsed.
fn anchor_index(started_at: &str, messages: &[ChatMessage]) -> usize {
    let Ok(started) = DateTime::parse_from_rfc3339(started_at) else {
        return messages.len();
    };
    messages
        .iter()
        .filter(|m| {
            DateTime::parse_from_rfc3339(&m.created_at)
                .map(|ts| ts <= started)
                .unwrap_or(true)
        })
        .count()
}

/// Initializes side-agent state from session replay data, anchoring each card
/// after the messages that preceded it.
pub fn init_side_state(sides: &[SideAgentInfo], messages: &[ChatMessage]) -> SideState {
    let mut entries = Vec::new();
    for side in sides {
        if entries.iter().any(|e: &SideEntry| e.info.id == side.id) {
            continue;
        }
        let after_message_count = anchor_index(&side.started_at, messages);
        entries.push(SideEntry {
            info: side.clone(),
            discarded: false,
            after_message_count,
        });
    }
    SideState {
        entries,
        early: HashMap::new(),
    }
}

/// Recomputes `after_message_count` for existing entries once chat history finishes loading.
pub fn reanchor_side_entries(state: &mut SideState, messages: &[ChatMessage]) {
    for entry in &mut state.entries {
        entry.after_message_count = anchor_index(&entry.info.started_at, messages);
    }
}

/// Applies a `side_started` event. Duplicate/replayed starts never overwrite an existing card.
pub fn apply_side_started(
    state: &mut SideState,
    mut side: SideAgentInfo,
    after_message_count: usize,
) {
    if state.entries.iter().any(|e| e.info.id == side.id) {
        return;
    }
    let early = state.early.remove(&side.id);
    if side.output.is_empty()
        && let Some(buf) = early
    {
        side.output = buf;
    }
    state.entries.push(SideEntry {
        info: side,
        discarded: false,
        after_message_count,
    });
}

/// Applies a `side_progress` event, buffering output that arrives before `side_started`.
pub fn apply_side_progress(state: &mut SideState, id: &str, output: &str) {
    if let Some(entry) = state.entries.iter_mut().find(|e| e.info.id == id) {
        if entry.info.status == SideAgentStatus::Running {
            entry.info.output = output.to_string();
        }
        return;
    }
    state.early.insert(id.to_string(), output.to_string());
}

/// Applies a `side_finished` event. Settled cards are never reopened or rewritten.
pub fn apply_side_finished(
    state: &mut SideState,
    mut side: SideAgentInfo,
    after_message_count: usize,
) {
    if let Some(entry) = state.entries.iter_mut().find(|e| e.info.id == side.id) {
        if entry.info.status != SideAgentStatus::Running {
            return;
        }
        if side.output.is_empty() && !entry.info.output.is_empty() {
            side.output = std::mem::take(&mut entry.info.output);
        }
        entry.info = side;
        return;
    }
    let early = state.early.remove(&side.id);
    if side.output.is_empty()
        && let Some(buf) = early
    {
        side.output = buf;
    }
    state.entries.push(SideEntry {
        info: side,
        discarded: false,
        after_message_count,
    });
}

/// Marks every still-running side agent as failed after a daemon restart / disconnect.
pub fn fail_running_sides(state: &mut SideState) {
    let now = Utc::now().to_rfc3339();
    for entry in &mut state.entries {
        if entry.info.status == SideAgentStatus::Running {
            entry.info.status = SideAgentStatus::Failed;
            entry.info.error = Some("Daemon restarted".to_string());
            entry.info.ended_at = Some(now.clone());
        }
    }
}

/// Marks a side agent's worktree as discarded.
pub fn mark_side_discarded(state: &mut SideState, id: &str) {
    if let Some(entry) = state.entries.iter_mut().find(|e| e.info.id == id) {
        entry.discarded = true;
    }
}

/// Formats elapsed duration between RFC 3339 timestamps (e.g. `0s`, `42s`, `2m 05s`).
pub fn format_elapsed(started_at: &str, ended_at: Option<&str>, now: DateTime<Utc>) -> String {
    let Ok(start) = DateTime::parse_from_rfc3339(started_at) else {
        return "0s".to_string();
    };
    let end = ended_at
        .and_then(|s| DateTime::parse_from_rfc3339(s).ok())
        .map(|dt| dt.with_timezone(&Utc))
        .unwrap_or(now);
    let secs = (end - start.with_timezone(&Utc)).num_seconds().max(0);
    if secs < 60 {
        format!("{secs}s")
    } else if secs < 3600 {
        format!("{}m {:02}s", secs / 60, secs % 60)
    } else {
        format!("{}h {:02}m", secs / 3600, (secs % 3600) / 60)
    }
}

/// Single-line truncated prompt snippet for headers and popup rows.
pub fn prompt_snippet(text: &str, max_chars: usize) -> String {
    let flat = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if flat.is_empty() {
        return "[image]".to_string();
    }
    crate::items::cut_end(&flat, max_chars)
}

/// Scrollable overlay showing a side agent's git diff.
#[derive(Debug, Clone)]
pub struct SideDiffModal {
    pub side_id: String,
    pub branch: Option<String>,
    /// `None` while loading (and `error` is `None`).
    pub diff: Option<String>,
    pub error: Option<String>,
    pub scroll: usize,
}

/// Confirmation prompt before discarding a side agent's worktree.
#[derive(Debug, Clone)]
pub struct SideDiscardConfirm {
    pub side_id: String,
    pub branch: Option<String>,
    pub files_changed: u64,
}

/// Collapse state of the side cards. Cards are expanded while running and collapsed
/// once settled; only manual toggles are remembered. Lives outside `SideState` so it
/// survives re-initialisation on reconnect or session reopen.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SideCollapse {
    collapsed_running: HashSet<String>,
    expanded_settled: HashSet<String>,
}

impl SideCollapse {
    pub fn is_expanded(&self, id: &str, status: SideAgentStatus) -> bool {
        if status == SideAgentStatus::Running {
            !self.collapsed_running.contains(id)
        } else {
            self.expanded_settled.contains(id)
        }
    }

    pub fn toggle(&mut self, id: &str, status: SideAgentStatus) {
        let set = if status == SideAgentStatus::Running {
            &mut self.collapsed_running
        } else {
            &mut self.expanded_settled
        };
        if !set.remove(id) {
            set.insert(id.to_string());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::{AgentType, MessageRole};

    fn mk_msg(id: &str, created_at: &str) -> ChatMessage {
        ChatMessage {
            id: id.into(),
            role: MessageRole::User,
            text: id.into(),
            images: None,
            thinking: None,
            tool_calls: None,
            parts: None,
            question_options: None,
            usage: None,
            context_tokens: None,
            context_window: None,
            created_at: created_at.into(),
            source: None,
        }
    }

    fn mk_side(id: &str, status: SideAgentStatus, started_at: &str) -> SideAgentInfo {
        SideAgentInfo {
            id: id.into(),
            session_id: "s1".into(),
            agent: AgentType::Claude,
            text: "check tests".into(),
            status,
            started_at: started_at.into(),
            ended_at: None,
            output: String::new(),
            error: None,
            isolated: true,
            branch: Some("side/abc".into()),
            worktree_path: Some("/tmp/wt".into()),
            files_changed: Some(2),
        }
    }

    #[test]
    fn side_card_expanded_while_running_and_collapses_once_settled() {
        let c = SideCollapse::default();
        assert!(c.is_expanded("a", SideAgentStatus::Running));
        for status in [
            SideAgentStatus::Done,
            SideAgentStatus::Failed,
            SideAgentStatus::Cancelled,
        ] {
            assert!(!c.is_expanded("a", status));
        }
    }

    #[test]
    fn side_card_collapsed_while_running_stays_collapsed() {
        let mut c = SideCollapse::default();
        c.toggle("a", SideAgentStatus::Running);
        assert!(!c.is_expanded("a", SideAgentStatus::Running));
        assert!(!c.is_expanded("a", SideAgentStatus::Done));
        c.toggle("a", SideAgentStatus::Running);
        assert!(c.is_expanded("a", SideAgentStatus::Running));
        assert!(!c.is_expanded("a", SideAgentStatus::Done));
    }

    #[test]
    fn side_card_manual_expand_of_settled_card_persists_until_collapsed() {
        let mut c = SideCollapse::default();
        c.toggle("a", SideAgentStatus::Done);
        assert!(c.is_expanded("a", SideAgentStatus::Done));
        assert!(!c.is_expanded("b", SideAgentStatus::Done));
        c.toggle("a", SideAgentStatus::Done);
        assert!(!c.is_expanded("a", SideAgentStatus::Done));
    }

    #[test]
    fn init_anchors_and_deduplicates_history() {
        let msgs = vec![
            mk_msg("m1", "2026-12-26T10:00:00Z"),
            mk_msg("m2", "2026-12-26T10:01:00Z"),
            mk_msg("m3", "2026-12-26T10:05:00Z"),
        ];
        let s1 = mk_side("a", SideAgentStatus::Done, "2026-12-26T10:02:00Z");
        let s1_dup = mk_side("a", SideAgentStatus::Running, "2026-12-26T10:02:00Z");
        let s0 = mk_side("b", SideAgentStatus::Done, "2026-12-26T09:59:00Z");

        let state = init_side_state(&[s1, s1_dup, s0], &msgs);
        assert_eq!(state.entries.len(), 2);
        assert_eq!(state.entries[0].info.id, "a");
        assert_eq!(state.entries[0].after_message_count, 2);
        assert_eq!(state.entries[1].info.id, "b");
        assert_eq!(state.entries[1].after_message_count, 0);
    }

    #[test]
    fn early_progress_is_buffered_and_settled_cards_never_reopen() {
        let mut state = SideState::default();
        apply_side_progress(&mut state, "x", "partial output");
        assert_eq!(
            state.early.get("x").map(String::as_str),
            Some("partial output")
        );

        let started = mk_side("x", SideAgentStatus::Running, "2026-12-26T10:00:00Z");
        apply_side_started(&mut state, started.clone(), 1);
        assert!(state.early.is_empty());
        assert_eq!(state.entries[0].info.output, "partial output");

        // Duplicate start does not overwrite.
        let mut dup = started;
        dup.output = "wrong".into();
        apply_side_started(&mut state, dup, 5);
        assert_eq!(state.entries[0].info.output, "partial output");
        assert_eq!(state.entries[0].after_message_count, 1);

        // Finish keeps accumulated output when finish payload omits it.
        let mut fin = mk_side("x", SideAgentStatus::Done, "2026-12-26T10:00:00Z");
        fin.ended_at = Some("2026-12-26T10:00:10Z".into());
        apply_side_finished(&mut state, fin, 3);
        assert_eq!(state.entries[0].info.status, SideAgentStatus::Done);
        assert_eq!(state.entries[0].info.output, "partial output");

        // Progress or replayed start/finish cannot mutate a settled card.
        apply_side_progress(&mut state, "x", "late delta");
        assert_eq!(state.entries[0].info.output, "partial output");
        let reopen = mk_side("x", SideAgentStatus::Running, "2026-12-26T10:00:00Z");
        apply_side_finished(&mut state, reopen, 9);
        assert_eq!(state.entries[0].info.status, SideAgentStatus::Done);
    }

    #[test]
    fn fail_running_and_discard_worktree() {
        let mut state = init_side_state(
            &[
                mk_side("r", SideAgentStatus::Running, "2026-12-26T10:00:00Z"),
                mk_side("d", SideAgentStatus::Done, "2026-12-26T10:00:00Z"),
            ],
            &[],
        );
        assert!(state.entries[1].has_worktree());
        fail_running_sides(&mut state);
        assert_eq!(state.entries[0].info.status, SideAgentStatus::Failed);
        assert_eq!(
            state.entries[0].info.error.as_deref(),
            Some("Daemon restarted")
        );
        assert!(state.entries[0].info.ended_at.is_some());
        assert_eq!(state.entries[1].info.status, SideAgentStatus::Done);

        mark_side_discarded(&mut state, "d");
        assert!(!state.entries[1].has_worktree());
    }

    #[test]
    fn format_elapsed_and_prompt_snippet() {
        let now = DateTime::parse_from_rfc3339("2026-12-26T10:02:05Z")
            .unwrap()
            .with_timezone(&Utc);
        assert_eq!(format_elapsed("2026-12-26T10:01:55Z", None, now), "10s");
        assert_eq!(format_elapsed("2026-12-26T10:00:00Z", None, now), "2m 05s");
        assert_eq!(
            format_elapsed("2026-12-26T10:00:00Z", Some("2026-12-26T10:00:07Z"), now),
            "7s"
        );
        assert_eq!(prompt_snippet("   \n\t ", 20), "[image]");
        assert_eq!(prompt_snippet("hello\n  world", 20), "hello world");
    }
}
