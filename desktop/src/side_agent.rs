use std::collections::{HashMap, HashSet};

use crate::protocol::{ChatMessage, SideAgentInfo, SideAgentStatus, StreamEventPayload};

/// One parallel "Send now" agent shown inline in the chat timeline.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SideEntry {
    pub info: SideAgentInfo,
    pub discarded: bool,
    pub after_message_count: usize,
}

/// Modal state for viewing a side agent's worktree diff.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SideDiffModal {
    pub side_id: String,
    pub branch: Option<String>,
    pub loading: bool,
    pub diff: Option<String>,
    pub error: Option<String>,
}

/// All parallel side agents of the active chat plus buffered early progress.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SideState {
    pub entries: Vec<SideEntry>,
    /// Output received before `side_started` arrived for that side agent id.
    early: HashMap<String, String>,
}

/// Counts messages whose `created_at` does not follow `started_at`.
/// Mirrors mobile `messages.filter((m) => !(Date.parse(m.createdAt) > startedAt)).length`.
fn anchor_after_message_count(started_at: &str, messages: &[ChatMessage]) -> usize {
    let started_ms = parse_rfc3339_ms(started_at);
    let Some(started_ms) = started_ms else {
        return messages.len();
    };
    messages
        .iter()
        .filter(|message| match parse_rfc3339_ms(&message.created_at) {
            Some(created_ms) => created_ms <= started_ms,
            None => true,
        })
        .count()
}

fn parse_rfc3339_ms(raw: &str) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(raw)
        .ok()
        .map(|dt| dt.timestamp_millis())
}

impl SideState {
    /// Initializes side entries from a session create/reopen response, anchored against `messages`.
    pub fn init(sides: &[SideAgentInfo], messages: &[ChatMessage]) -> Self {
        let mut entries = Vec::new();
        for side in sides {
            if entries.iter().any(|e: &SideEntry| e.info.id == side.id) {
                continue;
            }
            let after_message_count = anchor_after_message_count(&side.started_at, messages);
            entries.push(SideEntry {
                info: side.clone(),
                discarded: false,
                after_message_count,
            });
        }
        Self {
            entries,
            early: HashMap::new(),
        }
    }

    /// Recomputes message anchors when chat history arrives after session reopen.
    pub fn reanchor(&mut self, messages: &[ChatMessage]) {
        for entry in &mut self.entries {
            entry.after_message_count =
                anchor_after_message_count(&entry.info.started_at, messages);
        }
    }

    /// Reduces a `side_started | side_progress | side_finished` stream event.
    /// Buffers early progress before `side_started`, dedupes by id, and never reopens
    /// or rewrites a settled (`Done`/`Failed`/`Cancelled`) side agent.
    pub fn apply_event(&mut self, event: &StreamEventPayload, after_message_count: usize) {
        match event {
            StreamEventPayload::SideProgress { id, output } => {
                if let Some(current) = self.entries.iter_mut().find(|e| e.info.id == *id) {
                    if current.info.status == SideAgentStatus::Running {
                        current.info.output = output.clone();
                    }
                } else {
                    self.early.insert(id.clone(), output.clone());
                }
            }
            StreamEventPayload::SideStarted { side } => {
                if self.entries.iter().any(|e| e.info.id == side.id) {
                    return;
                }
                let buffered = self.early.remove(&side.id);
                let mut info = side.clone();
                if info.output.is_empty()
                    && let Some(early_out) = buffered
                {
                    info.output = early_out;
                }
                self.entries.push(SideEntry {
                    info,
                    discarded: false,
                    after_message_count,
                });
            }
            StreamEventPayload::SideFinished { side } => {
                if let Some(current) = self.entries.iter_mut().find(|e| e.info.id == side.id) {
                    if current.info.status != SideAgentStatus::Running {
                        return;
                    }
                    let preserved_output = if side.output.is_empty() {
                        current.info.output.clone()
                    } else {
                        side.output.clone()
                    };
                    current.info = side.clone();
                    current.info.output = preserved_output;
                    self.early.remove(&side.id);
                    return;
                }
                let buffered = self.early.remove(&side.id);
                let mut info = side.clone();
                if info.output.is_empty()
                    && let Some(early_out) = buffered
                {
                    info.output = early_out;
                }
                self.entries.push(SideEntry {
                    info,
                    discarded: false,
                    after_message_count,
                });
            }
            _ => {}
        }
    }

    /// Marks all still-running side agents as failed on stream disconnect or daemon restart.
    pub fn fail_running(&mut self, ended_at: String) {
        for entry in &mut self.entries {
            if entry.info.status == SideAgentStatus::Running {
                entry.info.status = SideAgentStatus::Failed;
                entry.info.error = Some("Daemon restarted".to_string());
                entry.info.ended_at = Some(ended_at.clone());
            }
        }
    }

    pub fn mark_discarded(&mut self, id: &str) {
        if let Some(entry) = self.entries.iter_mut().find(|e| e.info.id == id) {
            entry.discarded = true;
        }
    }

    pub fn clear(&mut self) {
        self.entries.clear();
        self.early.clear();
    }

    pub fn find(&self, id: &str) -> Option<&SideEntry> {
        self.entries.iter().find(|e| e.info.id == id)
    }

    /// Returns entries anchored at message slot `pos`. When `pos == message_count`,
    /// also yields any entries anchored past the end so no card is ever hidden.
    pub fn entries_at(&self, pos: usize, message_count: usize) -> impl Iterator<Item = &SideEntry> {
        self.entries.iter().filter(move |entry| {
            if pos >= message_count {
                entry.after_message_count >= message_count
            } else {
                entry.after_message_count == pos
            }
        })
    }
}

/// Elapsed time of a side agent in milliseconds; `now` is used while still running.
pub fn side_elapsed_ms(entry: &SideEntry, now: chrono::DateTime<chrono::Utc>) -> f64 {
    let Some(start) = chrono::DateTime::parse_from_rfc3339(&entry.info.started_at).ok() else {
        return f64::NAN;
    };
    let end_ms = match (entry.info.status, entry.info.ended_at.as_deref()) {
        (SideAgentStatus::Running, _) | (_, None) => now.timestamp_millis() as f64,
        (_, Some(ended)) => chrono::DateTime::parse_from_rfc3339(ended)
            .map(|d| d.timestamp_millis() as f64)
            .unwrap_or(f64::NAN),
    };
    end_ms - start.timestamp_millis() as f64
}

/// True when a `POST /side` error is an HTTP 404 without `"session"` (outdated daemon).
pub fn is_outdated_daemon_side_error(err: &str) -> bool {
    err.starts_with("HTTP 404:") && !err.to_lowercase().contains("session")
}

pub const OUTDATED_DAEMON_SIDE_MESSAGE: &str = "This daemon does not support Send now yet. Update the tillr daemon, or use Queue or Stop & send.";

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
    use crate::delegation::format_elapsed_ms;
    use crate::protocol::{AgentType, MessageRole};

    fn side_info(id: &str, status: SideAgentStatus, started_at: &str) -> SideAgentInfo {
        SideAgentInfo {
            id: id.into(),
            session_id: "s1".into(),
            agent: AgentType::Claude,
            text: "Check logs".into(),
            status,
            started_at: started_at.into(),
            ended_at: (status != SideAgentStatus::Running)
                .then(|| "2026-12-26T10:02:00.000Z".into()),
            output: String::new(),
            error: None,
            isolated: true,
            branch: Some(format!("helm/side-{id}")),
            worktree_path: Some(format!("/wt/{id}")),
            files_changed: Some(2),
        }
    }

    fn msg(id: &str, created_at: &str) -> ChatMessage {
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
            created_at: created_at.into(),
            source: None,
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
    fn buffers_early_progress_before_side_started() {
        let mut state = SideState::default();
        state.apply_event(
            &StreamEventPayload::SideProgress {
                id: "s1".into(),
                output: "partial output".into(),
            },
            1,
        );
        assert!(state.entries.is_empty());

        state.apply_event(
            &StreamEventPayload::SideStarted {
                side: side_info("s1", SideAgentStatus::Running, "2026-12-26T10:00:00.000Z"),
            },
            2,
        );
        assert_eq!(state.entries.len(), 1);
        assert_eq!(state.entries[0].info.output, "partial output");
        assert_eq!(state.entries[0].after_message_count, 2);

        state.apply_event(
            &StreamEventPayload::SideProgress {
                id: "s1".into(),
                output: "updated output".into(),
            },
            2,
        );
        assert_eq!(state.entries[0].info.output, "updated output");
    }

    #[test]
    fn never_reopens_or_rewrites_settled_side_agent() {
        let mut state = SideState::default();
        state.apply_event(
            &StreamEventPayload::SideStarted {
                side: side_info("s1", SideAgentStatus::Running, "2026-12-26T10:00:00.000Z"),
            },
            0,
        );
        state.apply_event(
            &StreamEventPayload::SideProgress {
                id: "s1".into(),
                output: "streamed".into(),
            },
            0,
        );
        let mut finished = side_info("s1", SideAgentStatus::Done, "2026-12-26T10:00:00.000Z");
        finished.output = String::new();
        state.apply_event(&StreamEventPayload::SideFinished { side: finished }, 0);
        assert_eq!(state.entries[0].info.status, SideAgentStatus::Done);
        // Preserves streamed output when finished event carries empty output.
        assert_eq!(state.entries[0].info.output, "streamed");

        // Replayed started / progress / failed must not reopen or overwrite.
        state.apply_event(
            &StreamEventPayload::SideStarted {
                side: side_info("s1", SideAgentStatus::Running, "2026-12-26T10:00:00.000Z"),
            },
            5,
        );
        state.apply_event(
            &StreamEventPayload::SideProgress {
                id: "s1".into(),
                output: "late".into(),
            },
            5,
        );
        let mut late_fail = side_info("s1", SideAgentStatus::Failed, "2026-12-26T10:00:00.000Z");
        late_fail.error = Some("stale".into());
        state.apply_event(&StreamEventPayload::SideFinished { side: late_fail }, 5);

        assert_eq!(state.entries.len(), 1);
        assert_eq!(state.entries[0].info.status, SideAgentStatus::Done);
        assert_eq!(state.entries[0].info.output, "streamed");
        assert!(state.entries[0].info.error.is_none());
        assert_eq!(state.entries[0].after_message_count, 0);
    }

    #[test]
    fn anchors_history_and_reanchors_after_load() {
        let msgs = vec![
            msg("m1", "2026-12-26T10:00:00.000Z"),
            msg("m2", "2026-12-26T10:01:00.000Z"),
            msg("m3", "2026-12-26T10:03:00.000Z"),
        ];
        let s1 = side_info("a1", SideAgentStatus::Done, "2026-12-26T10:01:00.000Z");
        let s2 = side_info("a2", SideAgentStatus::Running, "2026-12-26T10:05:00.000Z");
        // Dedupes duplicate ids too.
        let mut state = SideState::init(&[s1.clone(), s1, s2], &[]);
        assert_eq!(state.entries.len(), 2);
        assert_eq!(state.entries[0].after_message_count, 0);
        assert_eq!(state.entries[1].after_message_count, 0);

        state.reanchor(&msgs);
        assert_eq!(state.entries[0].after_message_count, 2);
        assert_eq!(state.entries[1].after_message_count, 3);
        assert_eq!(state.entries_at(2, msgs.len()).count(), 1);
        assert_eq!(state.entries_at(3, msgs.len()).count(), 1);
        assert_eq!(state.entries_at(0, msgs.len()).count(), 0);
    }

    #[test]
    fn fail_running_marks_only_running_entries_and_mark_discarded_persists() {
        let mut state = SideState::init(
            &[
                side_info("r1", SideAgentStatus::Running, "2026-12-26T10:00:00.000Z"),
                side_info("d1", SideAgentStatus::Done, "2026-12-26T10:00:00.000Z"),
            ],
            &[],
        );
        state.fail_running("2026-12-26T10:05:00.000Z".into());
        assert_eq!(state.entries[0].info.status, SideAgentStatus::Failed);
        assert_eq!(
            state.entries[0].info.error.as_deref(),
            Some("Daemon restarted")
        );
        assert_eq!(
            state.entries[0].info.ended_at.as_deref(),
            Some("2026-12-26T10:05:00.000Z")
        );
        assert_eq!(state.entries[1].info.status, SideAgentStatus::Done);
        assert!(state.entries[1].info.error.is_none());

        state.mark_discarded("d1");
        assert!(state.entries[1].discarded);
        assert!(!state.entries[0].discarded);
    }

    #[test]
    fn elapsed_and_outdated_daemon_error_detection() {
        let entry = SideEntry {
            info: side_info("s1", SideAgentStatus::Running, "2026-12-26T10:00:00.000Z"),
            discarded: false,
            after_message_count: 0,
        };
        let now = chrono::DateTime::parse_from_rfc3339("2026-12-26T10:01:25.000Z")
            .unwrap()
            .with_timezone(&chrono::Utc);
        assert_eq!(format_elapsed_ms(side_elapsed_ms(&entry, now)), "01:25");

        assert!(is_outdated_daemon_side_error("HTTP 404: Route not found"));
        assert!(!is_outdated_daemon_side_error(
            "HTTP 404: Session not found"
        ));
        assert!(!is_outdated_daemon_side_error(
            "HTTP 404: unknown session id"
        ));
        assert!(!is_outdated_daemon_side_error("HTTP 500: internal error"));
    }
}
