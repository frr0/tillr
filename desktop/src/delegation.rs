use crate::protocol::{AgentType, DelegationStatus, StreamEventPayload, ToolCallBlock};

/// Lifecycle of one cross-agent delegation shown in the parent chat.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DelegationPhase {
    Running,
    Done,
    Failed,
    Cancelled,
}

/// One delegation on the parent session, built from its `delegation_*` events.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DelegationEntry {
    pub id: String,
    /// Seq of the last event applied (used to ignore replayed events).
    pub seq: u64,
    pub agent: AgentType,
    pub task: String,
    pub branch: String,
    pub worktree_path: String,
    pub started_at: String,
    pub phase: DelegationPhase,
    pub activity: Option<String>,
    pub summary: Option<String>,
    pub error: Option<String>,
    pub changed_files: Vec<String>,
    pub ended_at: Option<String>,
}

/// Reduces a `delegation_started|progress|finished` event into the session's delegation list.
/// Mirrors the mobile `applyDelegationEvent` reducer: dedupes by id, ignores unknown ids and
/// replayed seqs, and never lets late progress reopen a finished delegation.
pub fn apply_delegation_event(
    entries: &mut Vec<DelegationEntry>,
    event: &StreamEventPayload,
    seq: u64,
) {
    match event {
        StreamEventPayload::DelegationStarted {
            delegation_id,
            agent,
            task,
            branch,
            worktree_path,
            started_at,
        } => {
            if entries.iter().any(|entry| entry.id == *delegation_id) {
                return;
            }
            entries.push(DelegationEntry {
                id: delegation_id.clone(),
                seq,
                agent: *agent,
                task: task.clone(),
                branch: branch.clone(),
                worktree_path: worktree_path.clone(),
                started_at: started_at.clone(),
                phase: DelegationPhase::Running,
                activity: None,
                summary: None,
                error: None,
                changed_files: Vec::new(),
                ended_at: None,
            });
        }
        StreamEventPayload::DelegationProgress {
            delegation_id,
            activity,
        } => {
            let Some(entry) = entries.iter_mut().find(|entry| entry.id == *delegation_id) else {
                return;
            };
            if entry.seq >= seq {
                return;
            }
            entry.seq = seq;
            if entry.phase == DelegationPhase::Running {
                entry.activity = Some(activity.clone());
            }
        }
        StreamEventPayload::DelegationFinished {
            delegation_id,
            status,
            summary,
            error,
            changed_files,
            ended_at,
        } => {
            let Some(entry) = entries.iter_mut().find(|entry| entry.id == *delegation_id) else {
                return;
            };
            if entry.seq >= seq {
                return;
            }
            entry.seq = seq;
            entry.phase = match status {
                DelegationStatus::Done => DelegationPhase::Done,
                DelegationStatus::Failed => DelegationPhase::Failed,
                DelegationStatus::Cancelled => DelegationPhase::Cancelled,
            };
            entry.summary = summary.clone();
            entry.error = error.clone();
            entry.changed_files = changed_files.clone();
            entry.ended_at = Some(ended_at.clone());
        }
        _ => {}
    }
}

/// True for the tillr (or legacy helm) `delegate` tool call, whatever MCP prefix the agent CLI adds.
/// Same semantics as mobile `isDelegateTool`: `/(^|[^a-z0-9])delegate$/i`.
pub fn is_delegate_tool(name: &str) -> bool {
    const SUFFIX: &[u8] = b"delegate";
    let bytes = name.as_bytes();
    if bytes.len() < SUFFIX.len() {
        return false;
    }
    let split = bytes.len() - SUFFIX.len();
    if !bytes[split..].eq_ignore_ascii_case(SUFFIX) {
        return false;
    }
    split == 0 || !bytes[split - 1].is_ascii_alphanumeric()
}

/// The generic tool card is redundant when a delegation card exists for the same call.
pub fn is_delegate_tool_covered(tool: &ToolCallBlock, entries: &[DelegationEntry]) -> bool {
    if entries.is_empty() || !is_delegate_tool(&tool.name) {
        return false;
    }
    let Some(agent) = tool.input.get("agent").and_then(|v| v.as_str()) else {
        return false;
    };
    let Some(task) = tool.input.get("task").and_then(|v| v.as_str()) else {
        return false;
    };
    entries
        .iter()
        .any(|entry| entry.agent.as_str() == agent && entry.task == task)
}

/// Formats a duration in milliseconds as `mm:ss` (clamped at zero, NaN treated as zero).
pub fn format_elapsed_ms(ms: f64) -> String {
    let safe = if ms.is_finite() { ms } else { 0.0 };
    let total = (safe.max(0.0) / 1000.0).floor() as i64;
    let minutes = total / 60;
    let seconds = total % 60;
    format!("{minutes:02}:{seconds:02}")
}

/// Elapsed time of a delegation in milliseconds; `now` is used while it is still running.
pub fn delegation_elapsed_ms(entry: &DelegationEntry, now: chrono::DateTime<chrono::Utc>) -> f64 {
    let Some(start) = chrono::DateTime::parse_from_rfc3339(&entry.started_at).ok() else {
        return f64::NAN;
    };
    let end_ms = match (entry.phase, entry.ended_at.as_deref()) {
        (DelegationPhase::Running, _) | (_, None) => now.timestamp_millis() as f64,
        (_, Some(ended)) => chrono::DateTime::parse_from_rfc3339(ended)
            .map(|d| d.timestamp_millis() as f64)
            .unwrap_or(f64::NAN),
    };
    end_ms - start.timestamp_millis() as f64
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::ToolStatus;
    use serde_json::Value;

    fn started(id: &str) -> StreamEventPayload {
        StreamEventPayload::DelegationStarted {
            delegation_id: id.into(),
            agent: AgentType::Codex,
            task: "Add tests for quota.ts".into(),
            branch: format!("helm/delegate-{id}"),
            worktree_path: format!("/wt/{id}"),
            started_at: "2026-12-21T10:00:00.000Z".into(),
        }
    }

    fn progress(id: &str, activity: &str) -> StreamEventPayload {
        StreamEventPayload::DelegationProgress {
            delegation_id: id.into(),
            activity: activity.into(),
        }
    }

    fn finished(id: &str, status: DelegationStatus) -> StreamEventPayload {
        StreamEventPayload::DelegationFinished {
            delegation_id: id.into(),
            status,
            summary: Some("added 4 tests".into()),
            error: None,
            changed_files: vec!["a.ts".into(), "b.ts".into(), "c.ts".into()],
            ended_at: "2026-12-21T10:03:10.000Z".into(),
        }
    }

    fn entry() -> DelegationEntry {
        DelegationEntry {
            id: "a1b2".into(),
            seq: 1,
            agent: AgentType::Codex,
            task: "Add tests for quota.ts".into(),
            branch: "helm/delegate-a1b2".into(),
            worktree_path: "/wt/a1b2".into(),
            started_at: "2026-12-21T10:00:00.000Z".into(),
            phase: DelegationPhase::Done,
            activity: None,
            summary: Some("added 4 tests".into()),
            error: None,
            changed_files: vec!["a.ts".into(), "b.ts".into(), "c.ts".into()],
            ended_at: Some("2026-12-21T10:03:10.000Z".into()),
        }
    }

    #[test]
    fn reduces_started_progress_finished() {
        let mut list = Vec::new();
        apply_delegation_event(&mut list, &started("d1"), 1);
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].phase, DelegationPhase::Running);
        apply_delegation_event(&mut list, &progress("d1", "running vitest"), 2);
        assert_eq!(list[0].activity.as_deref(), Some("running vitest"));
        apply_delegation_event(&mut list, &finished("d1", DelegationStatus::Done), 3);
        assert_eq!(list[0].phase, DelegationPhase::Done);
        assert_eq!(list[0].summary.as_deref(), Some("added 4 tests"));
        assert_eq!(list[0].changed_files.len(), 3);
        assert_eq!(list[0].seq, 3);
    }

    #[test]
    fn tracks_multiple_delegations_independently() {
        let mut list = Vec::new();
        apply_delegation_event(&mut list, &started("d1"), 1);
        apply_delegation_event(
            &mut list,
            &StreamEventPayload::DelegationFinished {
                delegation_id: "d1".into(),
                status: DelegationStatus::Failed,
                summary: None,
                error: Some("quota".into()),
                changed_files: Vec::new(),
                ended_at: "2026-12-21T10:00:30.000Z".into(),
            },
            2,
        );
        apply_delegation_event(
            &mut list,
            &StreamEventPayload::DelegationStarted {
                delegation_id: "d2".into(),
                agent: AgentType::Agy,
                task: "Add tests for quota.ts".into(),
                branch: "helm/delegate-d2".into(),
                worktree_path: "/wt/d2".into(),
                started_at: "2026-12-21T10:01:00.000Z".into(),
            },
            3,
        );
        apply_delegation_event(&mut list, &progress("d2", "editing"), 4);
        assert_eq!(list[0].id, "d1");
        assert_eq!(list[0].phase, DelegationPhase::Failed);
        assert!(list[0].activity.is_none());
        assert_eq!(list[0].error.as_deref(), Some("quota"));
        assert_eq!(list[1].id, "d2");
        assert_eq!(list[1].phase, DelegationPhase::Running);
        assert_eq!(list[1].activity.as_deref(), Some("editing"));
    }

    #[test]
    fn ignores_unknown_ids_and_replayed_events() {
        let mut list = Vec::new();
        apply_delegation_event(&mut list, &started("d1"), 5);
        let snapshot = list.clone();
        apply_delegation_event(&mut list, &progress("nope", "x"), 6);
        apply_delegation_event(&mut list, &finished("nope", DelegationStatus::Done), 6);
        apply_delegation_event(&mut list, &progress("d1", "old"), 5);
        apply_delegation_event(&mut list, &started("d1"), 9);
        assert_eq!(list, snapshot);
    }

    #[test]
    fn late_progress_does_not_reopen_finished_delegation() {
        let mut list = Vec::new();
        apply_delegation_event(&mut list, &started("d1"), 1);
        apply_delegation_event(&mut list, &finished("d1", DelegationStatus::Done), 2);
        apply_delegation_event(&mut list, &progress("d1", "late"), 3);
        assert_eq!(list[0].phase, DelegationPhase::Done);
        assert!(list[0].activity.is_none());
        assert_eq!(list[0].seq, 3);
    }

    #[test]
    fn cancelled_and_failed_keep_reason_and_file_list() {
        let mut list = Vec::new();
        apply_delegation_event(&mut list, &started("d1"), 1);
        apply_delegation_event(
            &mut list,
            &StreamEventPayload::DelegationFinished {
                delegation_id: "d1".into(),
                status: DelegationStatus::Cancelled,
                summary: None,
                error: Some("Delegation cancelled".into()),
                changed_files: vec!["x.ts".into()],
                ended_at: "2026-12-21T10:01:00.000Z".into(),
            },
            2,
        );
        assert_eq!(list[0].phase, DelegationPhase::Cancelled);
        assert_eq!(list[0].error.as_deref(), Some("Delegation cancelled"));
        assert_eq!(list[0].changed_files, vec!["x.ts".to_string()]);
    }

    #[test]
    fn matches_delegate_tool_names_with_mcp_prefixes() {
        let tool = |name: &str, input: Value| ToolCallBlock {
            id: "t".into(),
            name: name.into(),
            input,
            output: None,
            status: ToolStatus::Done,
            parent_tool_use_id: None,
        };
        let input = serde_json::json!({"agent": "codex", "task": "Add tests for quota.ts"});
        let entries = vec![entry()];
        assert!(is_delegate_tool("delegate"));
        assert!(is_delegate_tool("mcp__helm__delegate"));
        assert!(is_delegate_tool("mcp__tillr__delegate"));
        assert!(is_delegate_tool("DELEGATE"));
        assert!(!is_delegate_tool("mydelegate"));
        assert!(!is_delegate_tool("delegate_tool"));
        assert!(!is_delegate_tool("Bash"));

        assert!(!is_delegate_tool_covered(
            &tool("mcp__helm__delegate", input.clone()),
            &[]
        ));
        assert!(is_delegate_tool_covered(
            &tool("mcp__helm__delegate", input.clone()),
            &entries
        ));
        assert!(!is_delegate_tool_covered(
            &tool("Bash", input.clone()),
            &entries
        ));
        assert!(!is_delegate_tool_covered(
            &tool(
                "mcp__helm__delegate",
                serde_json::json!({"agent": "agy", "task": "x"})
            ),
            &entries
        ));
        assert!(!is_delegate_tool_covered(
            &tool("mcp__helm__delegate", serde_json::json!({})),
            &entries
        ));
    }

    #[test]
    fn formats_elapsed_mm_ss() {
        assert_eq!(format_elapsed_ms(102_000.0), "01:42");
        assert_eq!(format_elapsed_ms(-5.0), "00:00");
        assert_eq!(format_elapsed_ms(f64::NAN), "00:00");
        assert_eq!(format_elapsed_ms(3_000_000.0), "50:00");
    }

    #[test]
    fn computes_delegation_elapsed_from_timestamps() {
        let now = chrono::DateTime::parse_from_rfc3339("2026-12-21T10:01:42.000Z")
            .unwrap()
            .with_timezone(&chrono::Utc);
        let mut running = entry();
        running.phase = DelegationPhase::Running;
        running.ended_at = None;
        assert_eq!(
            format_elapsed_ms(delegation_elapsed_ms(&running, now)),
            "01:42"
        );
        assert_eq!(
            format_elapsed_ms(delegation_elapsed_ms(&entry(), now)),
            "03:10"
        );
    }
}
