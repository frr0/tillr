use crate::protocol::StreamEventPayload;
use std::collections::HashSet;
use std::time::{Duration, Instant};

/// Delay after a question first appears during which answer-producing input is ignored.
pub const QUESTION_ARM_MS: u64 = 700;

/// One `user_question` waiting for the user's answer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PendingQuestion {
    pub request_id: String,
    pub seq: u64,
    pub question: String,
    pub options: Vec<String>,
    pub multi_select: bool,
    pub question_index: Option<u32>,
    pub question_total: Option<u32>,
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
    /// Selected option labels for the active `multi_select` question.
    pub selected: HashSet<String>,
    /// Request id of the front question and when it was first shown.
    shown: Option<(String, Instant)>,
}

impl QuestionState {
    pub fn clear(&mut self) {
        *self = Self::default();
    }

    /// The question to show: the oldest one (lowest seq).
    pub fn current(&self) -> Option<&PendingQuestion> {
        self.pending.iter().min_by_key(|p| p.seq)
    }

    /// Records the first time the current question is visible; call once per frame.
    pub fn note_shown(&mut self, now: Instant) {
        let Some(id) = self.current().map(|p| p.request_id.clone()) else {
            self.shown = None;
            return;
        };
        if self.shown.as_ref().is_none_or(|(s, _)| *s != id) {
            self.shown = Some((id, now));
        }
    }

    /// Time left before the current question accepts answer-producing input.
    pub fn arm_remaining(&self, now: Instant) -> Duration {
        let Some((_, at)) = &self.shown else {
            return Duration::from_millis(QUESTION_ARM_MS);
        };
        Duration::from_millis(QUESTION_ARM_MS).saturating_sub(now.saturating_duration_since(*at))
    }

    pub fn is_armed(&self, now: Instant) -> bool {
        self.arm_remaining(now).is_zero()
    }

    pub fn is_selected(&self, option: &str) -> bool {
        self.selected.contains(option)
    }

    pub fn toggle_option(&mut self, option: &str) {
        if !self.selected.remove(option) {
            self.selected.insert(option.to_string());
        }
    }

    pub fn can_send(&self) -> bool {
        let Some(current) = self.current() else {
            return false;
        };
        if self.submitting.is_some() {
            return false;
        }
        let has_text = !self.input.trim().is_empty();
        if current.multi_select {
            !self.selected.is_empty() || has_text
        } else {
            has_text
        }
    }

    /// Builds the final answer string to submit from the Send button or Enter key.
    pub fn composed_answer(&self) -> Option<String> {
        let current = self.current()?;
        let other = self.input.trim();
        if !current.multi_select {
            return (!other.is_empty()).then(|| other.to_string());
        }
        let mut parts: Vec<&str> = current
            .options
            .iter()
            .filter(|o| self.selected.contains(o.as_str()))
            .map(String::as_str)
            .collect();
        if !other.is_empty() {
            parts.push(other);
        }
        (!parts.is_empty()).then(|| parts.join(", "))
    }

    pub fn close(&mut self, request_id: &str) {
        self.closed.insert(request_id.to_string());
        let was_current = self.current().is_some_and(|p| p.request_id == request_id);
        self.pending.retain(|p| p.request_id != request_id);
        if was_current {
            self.input.clear();
            self.selected.clear();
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
                multi_select,
                question_index,
                question_total,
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
                    multi_select: *multi_select,
                    question_index: *question_index,
                    question_total: *question_total,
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
        asked_mode(id, options, false)
    }

    fn asked_mode(id: &str, options: Option<Vec<&str>>, multi_select: bool) -> StreamEventPayload {
        StreamEventPayload::UserQuestion {
            request_id: id.into(),
            question: "Which one?".into(),
            options: options.map(|o| o.into_iter().map(String::from).collect()),
            multi_select,
            question_index: None,
            question_total: None,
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

    #[test]
    fn multi_select_toggle_and_composed_answer() {
        let mut s = QuestionState::default();
        s.apply(
            &asked_mode("q1", Some(vec!["Alpha", "Beta", "Gamma"]), true),
            1,
        );
        assert!(!s.can_send());
        assert_eq!(s.composed_answer(), None);

        s.toggle_option("Gamma");
        s.toggle_option("Alpha");
        assert!(s.is_selected("Alpha"));
        assert!(s.is_selected("Gamma"));
        assert!(s.can_send());
        // Order follows the option list, not toggle order.
        assert_eq!(s.composed_answer().as_deref(), Some("Alpha, Gamma"));

        s.input = "  Delta  ".into();
        assert_eq!(s.composed_answer().as_deref(), Some("Alpha, Gamma, Delta"));

        s.toggle_option("Alpha");
        assert_eq!(s.composed_answer().as_deref(), Some("Gamma, Delta"));

        s.submitting = Some("q1".into());
        assert!(!s.can_send());

        s.close("q1");
        assert!(s.selected.is_empty());
        assert!(s.input.is_empty());
    }

    #[test]
    fn single_select_ignores_selected_set_and_uses_trimmed_input() {
        let mut s = QuestionState::default();
        s.apply(&asked("q1", Some(vec!["A", "B"])), 1);
        s.input = "   ".into();
        assert!(!s.can_send());
        assert_eq!(s.composed_answer(), None);
        s.input = "  custom  ".into();
        assert!(s.can_send());
        assert_eq!(s.composed_answer().as_deref(), Some("custom"));
    }

    #[test]
    fn preserves_question_index_and_total() {
        let mut s = QuestionState::default();
        s.apply(
            &StreamEventPayload::UserQuestion {
                request_id: "q1".into(),
                question: "First".into(),
                options: Some(vec!["A".into()]),
                multi_select: false,
                question_index: Some(1),
                question_total: Some(3),
            },
            1,
        );
        let current = s.current().unwrap();
        assert_eq!(current.question_index, Some(1));
        assert_eq!(current.question_total, Some(3));
    }

    #[test]
    fn question_arms_after_delay_and_rearms_for_next_question() {
        let t0 = Instant::now();
        let mut st = QuestionState::default();
        assert!(!st.is_armed(t0));
        st.apply(&asked("r1", Some(vec!["a"])), 1);
        st.apply(&asked("r2", Some(vec!["b"])), 2);
        st.note_shown(t0);
        assert!(!st.is_armed(t0));
        assert!(!st.is_armed(t0 + Duration::from_millis(QUESTION_ARM_MS - 1)));
        assert!(st.is_armed(t0 + Duration::from_millis(QUESTION_ARM_MS)));
        // Later frames do not restart the clock for the same question.
        st.note_shown(t0 + Duration::from_secs(5));
        assert!(st.is_armed(t0 + Duration::from_secs(5)));
        // Next question starts its own delay.
        let t1 = t0 + Duration::from_secs(6);
        st.close("r1");
        st.note_shown(t1);
        assert!(!st.is_armed(t1));
        assert_eq!(st.arm_remaining(t1), Duration::from_millis(QUESTION_ARM_MS));
        assert!(st.is_armed(t1 + Duration::from_millis(QUESTION_ARM_MS)));
    }
}
