use crate::protocol::{McpOutcome, StreamEventPayload};
use serde_json::Value;
use std::collections::HashSet;

const PREVIEW_MAX_LINES: usize = 2;
const PREVIEW_MAX_CHARS: usize = 200;

/// One permission request waiting for the user's answer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PendingApproval {
    pub request_id: String,
    pub seq: u64,
    pub action: String,
    pub details: Option<String>,
    pub tool: Option<String>,
    pub session_grantable: bool,
    /// Command / file path of the tool call that triggered the request, if known.
    pub preview: Option<String>,
}

impl PendingApproval {
    /// Tool name when present, otherwise the action text.
    pub fn title_subject(&self) -> &str {
        self.tool
            .as_deref()
            .filter(|t| !t.is_empty())
            .unwrap_or(&self.action)
    }
}

/// Approval requests of the active chat, built from `approval_requested` / `mcp_request_resolved`.
#[derive(Debug, Default)]
pub struct ApprovalState {
    pub pending: Vec<PendingApproval>,
    /// Request ids already answered/closed; replays must not resurrect them.
    closed: HashSet<String>,
    /// Latest `(tool name, preview)` seen, newest last.
    recent_tools: Vec<(String, String)>,
    /// Request id whose answer is currently in flight.
    pub submitting: Option<String>,
    /// Inline error keyed by request id.
    pub error: Option<(String, String)>,
}

/// Decision sent to the daemon.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Decision {
    Deny,
    Approve,
    ApproveSession,
}

impl Decision {
    pub fn wire(self) -> &'static str {
        match self {
            Decision::Deny => "deny",
            Decision::Approve => "approve",
            Decision::ApproveSession => "approve_session",
        }
    }
}

impl ApprovalState {
    pub fn clear(&mut self) {
        *self = Self::default();
    }

    /// Pending requests, oldest first (by seq).
    pub fn current(&self) -> Option<&PendingApproval> {
        self.pending.iter().min_by_key(|p| p.seq)
    }

    pub fn close(&mut self, request_id: &str) {
        self.closed.insert(request_id.to_string());
        self.pending.retain(|p| p.request_id != request_id);
        if self.submitting.as_deref() == Some(request_id) {
            self.submitting = None;
        }
        if self.error.as_ref().is_some_and(|(id, _)| id == request_id) {
            self.error = None;
        }
    }

    /// Records tool calls so a later request can show what it is about.
    pub fn note_tool_use(&mut self, name: &str, input: &Value) {
        if let Some(preview) = tool_preview(name, input) {
            self.recent_tools.push((name.to_string(), preview));
            if self.recent_tools.len() > 32 {
                self.recent_tools.remove(0);
            }
        }
    }

    /// Applies one event. Returns a summary line when a request was resolved.
    pub fn apply(&mut self, event: &StreamEventPayload, seq: u64) -> Option<String> {
        match event {
            StreamEventPayload::ApprovalRequested {
                request_id,
                action,
                details,
                tool,
                session_grantable,
            } => {
                if self.closed.contains(request_id)
                    || self.pending.iter().any(|p| &p.request_id == request_id)
                {
                    return None;
                }
                let preview = tool.as_deref().and_then(|t| {
                    self.recent_tools
                        .iter()
                        .rev()
                        .find(|(name, _)| name == t)
                        .map(|(_, p)| p.clone())
                });
                self.pending.push(PendingApproval {
                    request_id: request_id.clone(),
                    seq,
                    action: action.clone(),
                    details: details.clone().filter(|d| !d.trim().is_empty()),
                    tool: tool.clone(),
                    session_grantable: session_grantable.unwrap_or(false),
                    preview,
                });
                None
            }
            StreamEventPayload::McpRequestResolved {
                request_id,
                outcome,
                scope,
                ..
            } => {
                if self.closed.contains(request_id) {
                    return None;
                }
                let subject = self
                    .pending
                    .iter()
                    .find(|p| &p.request_id == request_id)
                    .map(|p| p.title_subject().to_string());
                self.close(request_id);
                // Only requests this client knew about get a summary line.
                let subject = subject?;
                let what = match outcome {
                    McpOutcome::Approved if scope.as_deref() == Some("session") => {
                        "allowed for session"
                    }
                    McpOutcome::Approved => "allowed once",
                    McpOutcome::Denied => "denied",
                    McpOutcome::Answered => "answered",
                    McpOutcome::Timeout => "timed out",
                    McpOutcome::Cancelled => "cancelled",
                    McpOutcome::Other => "closed",
                };
                Some(format!("{subject} · {what}"))
            }
            _ => None,
        }
    }
}

/// Command / file path of a tool call, truncated to a short preview.
pub fn tool_preview(name: &str, input: &Value) -> Option<String> {
    let key = match name {
        "Bash" => "command",
        "Edit" | "Write" | "MultiEdit" => "file_path",
        _ => return None,
    };
    let raw = input.get(key)?.as_str()?.trim();
    if raw.is_empty() {
        return None;
    }
    let mut out = raw
        .lines()
        .take(PREVIEW_MAX_LINES)
        .collect::<Vec<_>>()
        .join("\n");
    let truncated_lines = raw.lines().count() > PREVIEW_MAX_LINES;
    let mut cut = truncated_lines;
    if out.chars().count() > PREVIEW_MAX_CHARS {
        out = out.chars().take(PREVIEW_MAX_CHARS).collect();
        cut = true;
    }
    if cut {
        out.push('…');
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn requested(id: &str, grantable: Option<bool>) -> StreamEventPayload {
        StreamEventPayload::ApprovalRequested {
            request_id: id.into(),
            action: "run".into(),
            details: Some("This operation requires approval.".into()),
            tool: Some("Bash".into()),
            session_grantable: grantable,
        }
    }

    fn resolved(id: &str, outcome: McpOutcome, scope: Option<&str>) -> StreamEventPayload {
        StreamEventPayload::McpRequestResolved {
            request_id: id.into(),
            outcome,
            answer: None,
            reason: None,
            scope: scope.map(str::to_string),
        }
    }

    #[test]
    fn request_becomes_pending_with_command_preview() {
        let mut st = ApprovalState::default();
        st.note_tool_use("Bash", &json!({"command": "ls -la"}));
        assert!(st.apply(&requested("r1", None), 5).is_none());
        let p = st.current().unwrap();
        assert_eq!(p.preview.as_deref(), Some("ls -la"));
        assert!(!p.session_grantable);
    }

    #[test]
    fn replay_does_not_duplicate() {
        let mut st = ApprovalState::default();
        st.apply(&requested("r1", Some(true)), 5);
        st.apply(&requested("r1", Some(true)), 5);
        assert_eq!(st.pending.len(), 1);
        assert!(st.pending[0].session_grantable);
    }

    #[test]
    fn resolved_removes_and_summarises_then_replay_is_ignored() {
        let mut st = ApprovalState::default();
        st.apply(&requested("r1", None), 5);
        let line = st.apply(&resolved("r1", McpOutcome::Approved, Some("session")), 6);
        assert_eq!(line.as_deref(), Some("Bash · allowed for session"));
        assert!(st.pending.is_empty());
        st.apply(&requested("r1", None), 5);
        assert!(st.pending.is_empty());
        assert!(
            st.apply(&resolved("r1", McpOutcome::Approved, None), 6)
                .is_none()
        );
    }

    #[test]
    fn multiple_requests_are_shown_oldest_first() {
        let mut st = ApprovalState::default();
        st.apply(&requested("r2", None), 9);
        st.apply(&requested("r1", None), 4);
        assert_eq!(st.pending.len(), 2);
        assert_eq!(st.current().unwrap().request_id, "r1");
        st.apply(&resolved("r1", McpOutcome::Denied, None), 10);
        assert_eq!(st.current().unwrap().request_id, "r2");
    }

    #[test]
    fn outcome_words() {
        for (o, text) in [
            (McpOutcome::Approved, "Bash · allowed once"),
            (McpOutcome::Denied, "Bash · denied"),
            (McpOutcome::Cancelled, "Bash · cancelled"),
            (McpOutcome::Timeout, "Bash · timed out"),
        ] {
            let mut st = ApprovalState::default();
            st.apply(&requested("r", None), 1);
            assert_eq!(st.apply(&resolved("r", o, None), 2).as_deref(), Some(text));
        }
    }

    #[test]
    fn preview_truncates_and_handles_files() {
        let long = "x".repeat(300);
        let p = tool_preview("Bash", &json!({ "command": long })).unwrap();
        assert_eq!(p.chars().count(), PREVIEW_MAX_CHARS + 1);
        let p = tool_preview("Bash", &json!({"command": "a\nb\nc"})).unwrap();
        assert_eq!(p, "a\nb…");
        assert_eq!(
            tool_preview("Edit", &json!({"file_path": "/a/b.rs"})).as_deref(),
            Some("/a/b.rs")
        );
        assert!(tool_preview("Read", &json!({"file_path": "/a"})).is_none());
        assert!(tool_preview("Bash", &json!({})).is_none());
    }

    #[test]
    fn unknown_tool_has_no_preview() {
        let mut st = ApprovalState::default();
        st.apply(&requested("r1", None), 1);
        assert!(st.current().unwrap().preview.is_none());
    }
}
