//! Per-chat Browser grant of the open chat (`/api/sessions/:id/browser`, `browser_status`).

use crate::protocol::SessionBrowserStatus;

/// Ticket of an in-flight GET; only the latest one may apply, and only over unchanged state.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct GetTicket {
    revision: u64,
    seq: u64,
}

/// Ticket of an in-flight PUT.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PutTicket {
    revision: u64,
    seq: u64,
}

#[derive(Debug, Default)]
pub struct BrowserGrant {
    session_id: String,
    status: Option<SessionBrowserStatus>,
    /// Bumped whenever the state is replaced: older responses are stale.
    revision: u64,
    get_seq: u64,
    put_seq: u64,
    pending: bool,
    error: Option<String>,
}

impl BrowserGrant {
    /// Forgets everything and binds to `session_id`; in-flight responses become stale.
    pub fn reset(&mut self, session_id: &str) {
        self.session_id = session_id.to_string();
        self.status = None;
        self.error = None;
        self.pending = false;
        self.revision += 1;
        self.get_seq += 1;
        self.put_seq += 1;
    }

    fn bind(&mut self, session_id: &str) {
        if self.session_id != session_id {
            self.reset(session_id);
        }
    }

    /// `None` when unknown: not loaded yet, another chat, or a daemon without the API.
    pub fn status(&self, session_id: &str) -> Option<&SessionBrowserStatus> {
        self.status
            .as_ref()
            .filter(|_| self.session_id == session_id)
    }

    pub fn pending(&self) -> bool {
        self.pending
    }

    pub fn error(&self) -> Option<&str> {
        self.error.as_deref()
    }

    fn replace(&mut self, status: Option<SessionBrowserStatus>) {
        let was_active = self.status.as_ref().is_some_and(|s| s.active.is_some());
        // An old Stop failure must not reappear the next time the browser is used.
        if was_active && status.as_ref().is_none_or(|s| s.active.is_none()) {
            self.error = None;
        }
        self.status = status;
        self.revision += 1;
    }

    /// Live `browser_status` event.
    pub fn apply_event(&mut self, session_id: &str, status: SessionBrowserStatus) {
        self.bind(session_id);
        self.replace(Some(status));
    }

    pub fn begin_get(&mut self, session_id: &str) -> GetTicket {
        self.bind(session_id);
        self.get_seq += 1;
        GetTicket {
            revision: self.revision,
            seq: self.get_seq,
        }
    }

    /// `Ok(None)` is a 404. Other failures keep what is already known.
    pub fn finish_get(
        &mut self,
        ticket: GetTicket,
        result: Result<Option<SessionBrowserStatus>, String>,
    ) {
        if ticket.seq != self.get_seq || ticket.revision != self.revision {
            return;
        }
        if let Ok(status) = result {
            self.replace(status);
        }
    }

    /// `None` while another change is in flight.
    pub fn begin_put(&mut self, session_id: &str) -> Option<PutTicket> {
        self.bind(session_id);
        if self.pending {
            return None;
        }
        self.pending = true;
        self.error = None;
        self.put_seq += 1;
        Some(PutTicket {
            revision: self.revision,
            seq: self.put_seq,
        })
    }

    /// Returns true when newer state arrived meanwhile, so the status must be read again.
    pub fn finish_put(
        &mut self,
        ticket: PutTicket,
        result: Result<SessionBrowserStatus, String>,
    ) -> bool {
        if ticket.seq != self.put_seq {
            return false;
        }
        self.pending = false;
        match result {
            Ok(status) if ticket.revision == self.revision => {
                self.replace(Some(status));
                false
            }
            Ok(_) => true,
            Err(err) => {
                self.error = Some(err);
                false
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn status(enabled: bool) -> SessionBrowserStatus {
        SessionBrowserStatus {
            available: true,
            enabled,
            ..Default::default()
        }
    }

    fn enabled(g: &BrowserGrant, id: &str) -> Option<bool> {
        g.status(id).map(|s| s.enabled)
    }

    #[test]
    fn late_get_does_not_overwrite_a_newer_event() {
        let mut g = BrowserGrant::default();
        let ticket = g.begin_get("a");
        g.apply_event("a", status(true));
        g.finish_get(ticket, Ok(Some(status(false))));
        assert_eq!(enabled(&g, "a"), Some(true));
    }

    #[test]
    fn responses_of_another_chat_are_dropped() {
        let mut g = BrowserGrant::default();
        let get = g.begin_get("a");
        let put = g.begin_put("a").unwrap();
        g.reset("b");
        g.finish_get(get, Ok(Some(status(true))));
        assert!(!g.finish_put(put, Err("boom".into())));
        assert_eq!(enabled(&g, "b"), None);
        assert_eq!(g.error(), None);
        assert!(!g.pending());
    }

    #[test]
    fn put_failure_keeps_server_state_and_allows_retry() {
        let mut g = BrowserGrant::default();
        g.apply_event("a", status(true));
        let put = g.begin_put("a").unwrap();
        assert!(g.begin_put("a").is_none());
        g.finish_put(put, Err("HTTP 500".into()));
        assert_eq!(enabled(&g, "a"), Some(true));
        assert_eq!(g.error(), Some("HTTP 500"));
        assert!(g.begin_put("a").is_some());
        assert_eq!(g.error(), None);
    }

    #[test]
    fn put_overtaken_by_an_event_asks_for_a_reload() {
        let mut g = BrowserGrant::default();
        g.apply_event("a", status(false));
        let put = g.begin_put("a").unwrap();
        g.apply_event("a", status(false));
        assert!(g.finish_put(put, Ok(status(true))));
        assert_eq!(enabled(&g, "a"), Some(false));
    }

    #[test]
    fn missing_api_leaves_the_status_unknown_and_errors_keep_it() {
        let mut g = BrowserGrant::default();
        let t = g.begin_get("a");
        g.finish_get(t, Ok(None));
        assert_eq!(enabled(&g, "a"), None);
        g.apply_event("a", status(true));
        let t = g.begin_get("a");
        g.finish_get(t, Err("offline".into()));
        assert_eq!(enabled(&g, "a"), Some(true));
    }
}
