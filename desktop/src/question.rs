use crate::protocol::StreamEventPayload;
use std::collections::HashSet;

/// One `user_question` waiting for the user's answer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PendingQuestion {
    pub request_id: String,
    pub seq: u64,
    pub question: String,
    pub options: Vec<String>,
}

/// Agent questions of the active chat, built from `user_question` / `mcp_request_resolved`.
#[derive(Debug, Default)]
pub struct QuestionState {
    pub pending: Vec<PendingQuestion>,
    /// Request ids already closed; replays must not resurrect them.
    closed: HashSet<String>,
    /// Request id whose answer is currently in flight.
    pub submitting: Option<String>,
    /// Inline error keyed by request id.
    pub error: Option<(String, String)>,
    /// Free-text answer buffer of the card.
    pub input: String,
}

impl QuestionState {
    pub fn clear(&mut self) {
        *self = Self::default();
    }

    /// The question to show: the oldest one (lowest seq).
    pub fn current(&self) -> Option<&PendingQuestion> {
        self.pending.iter().min_by_key(|p| p.seq)
    }

    pub fn close(&mut self, request_id: &str) {
        self.closed.insert(request_id.to_string());
        let was_current = self.current().is_some_and(|p| p.request_id == request_id);
        self.pending.retain(|p| p.request_id != request_id);
        if was_current {
            self.input.clear();
        }
        if self.submitting.as_deref() == Some(request_id) {
            self.submitting = None;
        }
        if self.error.as_ref().is_some_and(|(id, _)| id == request_id) {
            self.error = None;
        }
    }

    pub fn apply(&mut self, event: &StreamEventPayload, seq: u64) {
        match event {
            StreamEventPayload::UserQuestion {
                request_id,
                question,
                options,
            } => {
                if self.closed.contains(request_id)
                    || self.pending.iter().any(|p| &p.request_id == request_id)
                {
                    return;
                }
                self.pending.push(PendingQuestion {
                    request_id: request_id.clone(),
                    seq,
                    question: question.clone(),
                    options: options
                        .iter()
                        .flatten()
                        .filter(|o| !o.trim().is_empty())
                        .cloned()
                        .collect(),
                });
            }
            StreamEventPayload::McpRequestResolved { request_id, .. }
                if !self.closed.contains(request_id) =>
            {
                self.close(request_id);
            }
            _ => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn asked(id: &str, options: Option<Vec<&str>>) -> StreamEventPayload {
        StreamEventPayload::UserQuestion {
            request_id: id.into(),
            question: "Which one?".into(),
            options: options.map(|o| o.into_iter().map(String::from).collect()),
        }
    }

    fn resolved(id: &str) -> StreamEventPayload {
        StreamEventPayload::McpRequestResolved {
            request_id: id.into(),
            outcome: Default::default(),
            answer: Some("a".into()),
            reason: None,
            scope: None,
        }
    }

    #[test]
    fn question_lifecycle() {
        let mut s = QuestionState::default();
        s.apply(&asked("q1", Some(vec!["A", " ", "B"])), 5);
        s.apply(&asked("q1", None), 6);
        s.apply(&asked("q2", None), 7);
        assert_eq!(s.pending.len(), 2);
        assert_eq!(s.current().unwrap().options, vec!["A", "B"]);
        s.input = "draft".into();
        s.apply(&resolved("q1"), 8);
        assert_eq!(s.current().unwrap().request_id, "q2");
        assert!(s.input.is_empty());
        // Replay of a closed question must not resurrect it.
        s.apply(&asked("q1", None), 9);
        assert_eq!(s.pending.len(), 1);
        s.clear();
        assert!(s.pending.is_empty());
    }
}
