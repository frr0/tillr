use crate::protocol::{McpOutcome, StreamEventPayload};
use std::collections::{HashMap, HashSet};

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
    /// Daemon-provided preview of the tool input, already limited for display.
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
    /// Request ids already closed; replays must not resurrect them.
    closed: HashSet<String>,
    /// Requests answered from this client whose `mcp_request_resolved` has not arrived yet
    /// (request id -> subject), kept so the summary row can still be produced.
    answered: HashMap<String, String>,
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

    /// The pending request to show: the oldest one (lowest seq).
    pub fn current(&self) -> Option<&PendingApproval> {
        self.pending.iter().min_by_key(|p| p.seq)
    }

    pub fn close(&mut self, request_id: &str) {
        self.closed.insert(request_id.to_string());
        self.pending.retain(|p| p.request_id != request_id);
        self.answered.remove(request_id);
        if self.submitting.as_deref() == Some(request_id) {
            self.submitting = None;
        }
        if self.error.as_ref().is_some_and(|(id, _)| id == request_id) {
            self.error = None;
        }
    }

    /// The daemon accepted our answer: drop the card now, remember the request for its summary.
    pub fn mark_answered(&mut self, request_id: &str) {
        if let Some(p) = self.pending.iter().find(|p| p.request_id == request_id) {
            self.answered
                .insert(request_id.to_string(), p.title_subject().to_string());
        }
        self.pending.retain(|p| p.request_id != request_id);
        if self.submitting.as_deref() == Some(request_id) {
            self.submitting = None;
        }
        self.error = None;
    }

    /// The daemon no longer knows the request (404): close it and return a notice line.
    pub fn close_unknown(&mut self, request_id: &str) -> Option<String> {
        let subject = self
            .pending
            .iter()
            .find(|p| p.request_id == request_id)
            .map(|p| p.title_subject().to_string())
            .or_else(|| self.answered.get(request_id).cloned());
        self.close(request_id);
        subject.map(|s| format!("{s} · already resolved"))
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
                preview,
            } => {
                if self.closed.contains(request_id)
                    || self.answered.contains_key(request_id)
                    || self.pending.iter().any(|p| &p.request_id == request_id)
                {
                    return None;
                }
                self.pending.push(PendingApproval {
                    request_id: request_id.clone(),
                    seq,
                    action: action.clone(),
                    details: details.clone().filter(|d| !d.trim().is_empty()),
                    tool: tool.clone(),
                    session_grantable: session_grantable.unwrap_or(false),
                    preview: preview.as_deref().and_then(display_preview),
                });
                None
            }
            StreamEventPayload::McpRequestResolved {
                request_id,
                outcome,
                scope,
                reason,
                ..
            } => {
                if self.closed.contains(request_id) {
                    return None;
                }
                let subject = self
                    .pending
                    .iter()
                    .find(|p| &p.request_id == request_id)
                    .map(|p| p.title_subject().to_string())
                    .or_else(|| self.answered.get(request_id).cloned());
                self.close(request_id);
                // Only requests this client knew about get a summary line.
                let subject = subject?;
                let what = match outcome {
                    McpOutcome::Approved if scope.as_deref() == Some("session") => {
                        "allowed for session"
                    }
                    // A one-off approval is what the user just clicked: a separator per call
                    // only floods the transcript, so it leaves no trace.
                    McpOutcome::Approved => return None,
                    McpOutcome::Denied => "denied",
                    McpOutcome::Answered => "answered",
                    McpOutcome::Timeout => "timed out",
                    McpOutcome::Cancelled => "cancelled",
                    McpOutcome::Other => "closed",
                };
                let reason = reason
                    .as_deref()
                    .map(str::trim)
                    .filter(|r| !r.is_empty() && *outcome == McpOutcome::Denied);
                Some(match reason {
                    Some(r) => format!("{subject} · {what} ({})", truncate_chars(r, 80)),
                    None => format!("{subject} · {what}"),
                })
            }
            _ => None,
        }
    }
}

fn truncate_chars(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        return text.to_string();
    }
    let mut out: String = text.chars().take(max).collect();
    out.push('…');
    out
}

/// Limits the daemon's preview for display: at most 2 lines / ~200 chars, char-boundary safe.
pub fn display_preview(raw: &str) -> Option<String> {
    let raw = raw.trim();
    if raw.is_empty() {
        return None;
    }
    let out = raw
        .lines()
        .take(PREVIEW_MAX_LINES)
        .collect::<Vec<_>>()
        .join("\n");
    let lines_cut = raw.lines().count() > PREVIEW_MAX_LINES;
    if out.chars().count() > PREVIEW_MAX_CHARS {
        return Some(truncate_chars(&out, PREVIEW_MAX_CHARS));
    }
    Some(if lines_cut { format!("{out}…") } else { out })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn requested(id: &str, grantable: Option<bool>) -> StreamEventPayload {
        requested_with(id, grantable, None)
    }

    fn requested_with(
        id: &str,
        grantable: Option<bool>,
        preview: Option<&str>,
    ) -> StreamEventPayload {
        StreamEventPayload::ApprovalRequested {
            request_id: id.into(),
            action: "run".into(),
            details: Some("This operation requires approval.".into()),
            tool: Some("Bash".into()),
            session_grantable: grantable,
            preview: preview.map(str::to_string),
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
        assert!(
            st.apply(&requested_with("r1", None, Some("ls -la")), 5)
                .is_none()
        );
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
        let mut st = ApprovalState::default();
        st.apply(&requested("r", None), 1);
        assert!(
            st.apply(&resolved("r", McpOutcome::Approved, None), 2)
                .is_none()
        );
        assert!(st.pending.is_empty());
        for (o, text) in [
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
    fn display_preview_limits_lines_and_chars() {
        let long = "é".repeat(300);
        let p = display_preview(&long).unwrap();
        assert_eq!(p.chars().count(), PREVIEW_MAX_CHARS + 1);
        assert_eq!(display_preview("a\nb\nc").as_deref(), Some("a\nb…"));
        assert_eq!(display_preview("  /a/b.rs ").as_deref(), Some("/a/b.rs"));
        assert!(display_preview("   ").is_none());
    }

    #[test]
    fn no_preview_means_none() {
        let mut st = ApprovalState::default();
        st.apply(&requested("r1", None), 1);
        assert!(st.current().unwrap().preview.is_none());
    }

    #[test]
    fn answered_card_closes_but_resolution_still_summarises() {
        let mut st = ApprovalState::default();
        st.apply(&requested("r1", None), 1);
        st.submitting = Some("r1".into());
        st.mark_answered("r1");
        assert!(st.pending.is_empty());
        assert!(st.submitting.is_none());
        // Replay must not bring it back.
        st.apply(&requested("r1", None), 1);
        assert!(st.pending.is_empty());
        let line = st.apply(&resolved("r1", McpOutcome::Denied, None), 2);
        assert_eq!(line.as_deref(), Some("Bash · denied"));
        assert!(
            st.apply(&resolved("r1", McpOutcome::Denied, None), 2)
                .is_none()
        );
    }

    #[test]
    fn unknown_request_closes_with_notice() {
        let mut st = ApprovalState::default();
        st.apply(&requested("r1", None), 1);
        assert_eq!(
            st.close_unknown("r1").as_deref(),
            Some("Bash · already resolved")
        );
        assert!(st.pending.is_empty());
        assert!(st.close_unknown("r1").is_none());
    }

    #[test]
    fn denial_reason_is_appended_and_truncated() {
        let mut st = ApprovalState::default();
        st.apply(&requested("r1", None), 1);
        let ev = StreamEventPayload::McpRequestResolved {
            request_id: "r1".into(),
            outcome: McpOutcome::Denied,
            answer: None,
            reason: Some("x".repeat(100)),
            scope: None,
        };
        let line = st.apply(&ev, 2).unwrap();
        assert_eq!(line, format!("Bash · denied ({}…)", "x".repeat(80)));
    }
}
