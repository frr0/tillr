//! "Remote access / Android app" settings detail: pure view logic plus the modal state.

use crate::protocol::RemoteAccessStatus;
use std::path::PathBuf;

/// How a toggle request / refresh should behave for a given status.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ToggleState {
    On,
    Off,
    /// Toggling is not possible; the string is shown to the user.
    Blocked(&'static str),
}

impl ToggleState {
    pub fn can_toggle(&self) -> bool {
        !matches!(self, ToggleState::Blocked(_))
    }
}

pub fn toggle_state(s: &RemoteAccessStatus) -> ToggleState {
    if !s.supported {
        return ToggleState::Blocked("Unsupported on this OS");
    }
    if s.service == "external" {
        return ToggleState::Blocked("Managed externally (read-only)");
    }
    if !s.enabled && s.tailscale_ip.is_none() {
        return ToggleState::Blocked("Tailscale not detected");
    }
    if s.enabled {
        ToggleState::On
    } else {
        ToggleState::Off
    }
}

/// Short value shown next to the settings row.
pub fn row_value(s: Option<&RemoteAccessStatus>) -> String {
    match s.map(toggle_state) {
        None => "...".to_string(),
        Some(ToggleState::On) => "ON".to_string(),
        Some(ToggleState::Off) => "OFF".to_string(),
        Some(ToggleState::Blocked(why)) => match s {
            Some(s) if s.enabled => "ON".to_string(),
            _ => why.split(" (").next().unwrap_or(why).to_string(),
        },
    }
}

/// Human message for a `POST /api/remote-access` 409 code.
pub fn code_message(code: Option<&str>, fallback: &str) -> String {
    match code {
        Some("unsupported-platform") => "Unsupported on this OS".to_string(),
        Some("tailscale-not-detected") => "Tailscale not detected".to_string(),
        Some("managed-externally") => "Managed externally (read-only)".to_string(),
        Some("busy") => "Daemon is busy, try again in a moment".to_string(),
        _ => fallback.to_string(),
    }
}

/// True when the QR block fits in `width` x `height` cells.
pub fn qr_fits(qr: &str, width: usize, height: usize) -> bool {
    let lines = qr.lines().count();
    let widest = qr.lines().map(|l| l.chars().count()).max().unwrap_or(0);
    lines > 0 && widest <= width && lines <= height
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Tone {
    Normal,
    Dim,
    Warn,
    Qr,
}

/// Rows reserved below the QR (separator, URI, APK, status, hint).
const RESERVED_ROWS: usize = 8;

/// Body of the detail popup (everything below the toggle line).
pub fn body_lines(s: &RemoteAccessStatus, width: usize, height: usize) -> Vec<(Tone, String)> {
    let mut out = Vec::new();
    if let ToggleState::Blocked(why) = toggle_state(s) {
        out.push((Tone::Warn, why.to_string()));
        if !s.enabled {
            return out;
        }
    }
    if !s.enabled {
        out.push((
            Tone::Dim,
            "Local only (127.0.0.1). Enable to use the Android app.".to_string(),
        ));
        return out;
    }
    if let Some(qr) = s.qr_text.as_deref().filter(|q| !q.trim().is_empty()) {
        if qr_fits(qr, width, height.saturating_sub(RESERVED_ROWS)) {
            out.extend(qr.lines().map(|l| (Tone::Qr, l.to_string())));
        } else {
            out.push((
                Tone::Warn,
                "Enlarge the terminal to show the QR".to_string(),
            ));
        }
    }
    match s.pairing_uri.as_deref() {
        Some(u) => out.push((Tone::Normal, format!("Pair URI: {u}"))),
        None => out.push((Tone::Dim, "Pair URI: not available".to_string())),
    }
    out.push((
        Tone::Normal,
        match (s.apk_available, s.apk_url.as_deref()) {
            (true, Some(u)) => format!("APK:      {u}"),
            _ => "APK not built - run npm run build:apk".to_string(),
        },
    ));
    out
}

/// What the modal is currently doing.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Phase {
    Idle,
    /// Request in flight.
    Sending,
    /// Accepted; waiting for the daemon to restart.
    Restarting(bool),
}

#[derive(Debug, Clone)]
pub struct RemoteModal {
    pub status: Option<RemoteAccessStatus>,
    pub error: Option<String>,
    pub phase: Phase,
    /// Settings popup position to return to.
    pub back: (Vec<usize>, usize),
}

impl RemoteModal {
    pub fn new(back: (Vec<usize>, usize)) -> Self {
        Self {
            status: None,
            error: None,
            phase: Phase::Idle,
            back,
        }
    }

    /// Header line: label plus ON/OFF badge.
    pub fn toggle_line(&self) -> String {
        match &self.status {
            None => "Loading...".to_string(),
            Some(s) => format!(" Remote access / Android app   [{}]", row_value(Some(s))),
        }
    }
}

/// Inputs needed to re-run the local auto-start after the daemon went away.
#[derive(Debug, Clone)]
pub struct AutostartParams {
    pub url_given: bool,
    pub no_autostart: bool,
    pub config_explicit: bool,
    pub config_path: Option<PathBuf>,
}

#[cfg(test)]
mod tests {
    use super::*;

    fn status() -> RemoteAccessStatus {
        RemoteAccessStatus {
            supported: true,
            service: "active".into(),
            enabled: true,
            tailscale_ip: Some("100.64.1.2".into()),
            host: "100.64.1.2".into(),
            port: 7777,
            pairing_uri: Some("helm://pair?x=1".into()),
            qr_text: Some("##\n##".into()),
            apk_url: Some("http://100.64.1.2:7777/api/apk".into()),
            apk_available: true,
            local_only: false,
        }
    }

    #[test]
    fn toggle_states() {
        let mut s = status();
        assert_eq!(toggle_state(&s), ToggleState::On);
        s.enabled = false;
        assert_eq!(toggle_state(&s), ToggleState::Off);
        s.tailscale_ip = None;
        assert_eq!(
            toggle_state(&s),
            ToggleState::Blocked("Tailscale not detected")
        );
        assert_eq!(row_value(Some(&s)), "Tailscale not detected");
        s.service = "external".into();
        assert!(!toggle_state(&s).can_toggle());
        assert_eq!(row_value(Some(&s)), "Managed externally");
        s.supported = false;
        assert_eq!(row_value(Some(&s)), "Unsupported on this OS");
        assert_eq!(row_value(None), "...");
    }

    #[test]
    fn enabled_without_tailscale_can_still_turn_off() {
        let mut s = status();
        s.tailscale_ip = None;
        assert_eq!(toggle_state(&s), ToggleState::On);
    }

    #[test]
    fn code_messages() {
        assert_eq!(
            code_message(Some("tailscale-not-detected"), "x"),
            "Tailscale not detected"
        );
        assert_eq!(
            code_message(Some("busy"), "x"),
            "Daemon is busy, try again in a moment"
        );
        assert_eq!(code_message(Some("???"), "boom"), "boom");
        assert_eq!(code_message(None, "boom"), "boom");
    }

    #[test]
    fn qr_fit_check() {
        assert!(qr_fits("abc\nabc", 3, 2));
        assert!(!qr_fits("abc\nabc", 2, 2));
        assert!(!qr_fits("abc\nabc", 3, 1));
        assert!(!qr_fits("", 10, 10));
    }

    #[test]
    fn body_on_shows_qr_uri_apk() {
        let b = body_lines(&status(), 40, 30);
        assert_eq!(b.iter().filter(|(t, _)| *t == Tone::Qr).count(), 2);
        assert!(b.iter().any(|(_, l)| l == "Pair URI: helm://pair?x=1"));
        assert!(
            b.iter()
                .any(|(_, l)| l.starts_with("APK:") && l.contains("/api/apk"))
        );
    }

    #[test]
    fn body_small_terminal_keeps_uri() {
        let b = body_lines(&status(), 40, 9);
        assert!(
            b.iter()
                .any(|(_, l)| l == "Enlarge the terminal to show the QR")
        );
        assert!(b.iter().all(|(t, _)| *t != Tone::Qr));
        assert!(b.iter().any(|(_, l)| l.starts_with("Pair URI:")));
    }

    #[test]
    fn body_off_and_no_apk() {
        let mut s = status();
        s.apk_available = false;
        let b = body_lines(&s, 40, 30);
        assert!(b.iter().any(|(_, l)| l.contains("npm run build:apk")));
        s.enabled = false;
        let b = body_lines(&s, 40, 30);
        assert_eq!(b.len(), 1);
        assert!(b[0].1.starts_with("Local only (127.0.0.1)"));
    }
}
