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

/// Rows outside the body: borders (2), toggle, separator, spacer, status and footer.
const FIXED_ROWS: usize = 7;

/// Rows `text` occupies when wrapped to `width` columns (plus the 1-column left margin).
fn wrapped_rows(text: &str, width: usize) -> usize {
    let rows = (text.chars().count() + 1).div_ceil(width.max(1)).max(1);
    // Word wrap can break at a space before the URI/link and waste part of a row.
    if rows > 1 && text.contains(' ') {
        rows + 1
    } else {
        rows
    }
}

/// Whether the pairing section (QR, URI, APK) applies. An externally managed unit reports
/// `enabled: false` while still serving on Tailscale, so a usable URI alone is enough.
fn shows_pairing(s: &RemoteAccessStatus) -> bool {
    s.enabled || (s.pairing_uri.is_some() && !s.local_only)
}

/// Body of the detail popup (everything below the toggle line). `height` is the total rows
/// available to the whole modal; the QR is dropped when it would push the footer out.
pub fn body_lines(s: &RemoteAccessStatus, width: usize, height: usize) -> Vec<(Tone, String)> {
    let mut out = Vec::new();
    let blocked = toggle_state(s);
    let is_blocked = !blocked.can_toggle();
    if let ToggleState::Blocked(why) = blocked {
        out.push((Tone::Warn, why.to_string()));
    }
    if !shows_pairing(s) {
        if !is_blocked {
            out.push((
                Tone::Dim,
                "Local only (127.0.0.1). Enable to use the Android app.".to_string(),
            ));
        }
        return out;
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
    if let Some(qr) = s.qr_text.as_deref().filter(|q| !q.trim().is_empty()) {
        let used: usize = FIXED_ROWS
            + out
                .iter()
                .map(|(_, t)| wrapped_rows(t, width))
                .sum::<usize>();
        // The QR goes right after the optional warning, before the URI.
        let at = usize::from(is_blocked);
        if qr_fits(qr, width, height.saturating_sub(used)) {
            let rows: Vec<_> = qr.lines().map(|l| (Tone::Qr, l.to_string())).collect();
            out.splice(at..at, rows);
        } else {
            out.insert(
                at,
                (
                    Tone::Warn,
                    "Enlarge the terminal to show the QR".to_string(),
                ),
            );
        }
    }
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

impl Phase {
    pub fn is_idle(&self) -> bool {
        *self == Phase::Idle
    }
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

impl AutostartParams {
    /// Config path to use right now. Re-resolved when not explicit, because starting the daemon
    /// can migrate `~/.config/helm/config.json` to `~/.config/tillr/` after this was captured.
    pub fn config_path(&self) -> Option<PathBuf> {
        if self.config_explicit {
            self.config_path.clone()
        } else {
            crate::config::default_daemon_config_path()
        }
    }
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
        // 7 fixed + URI + wrapped APK with slack = 11 rows leave no room for the 2-row QR.
        let b = body_lines(&status(), 40, 12);
        assert!(
            b.iter()
                .any(|(_, l)| l == "Enlarge the terminal to show the QR")
        );
        assert!(b.iter().all(|(t, _)| *t != Tone::Qr));
        assert!(b.iter().any(|(_, l)| l.starts_with("Pair URI:")));
        assert!(
            body_lines(&status(), 40, 13)
                .iter()
                .any(|(t, _)| *t == Tone::Qr)
        );
    }

    #[test]
    fn body_wrapped_uri_shrinks_qr_budget() {
        let mut s = status();
        s.pairing_uri = Some(format!("helm://pair?{}", "x".repeat(100)));
        assert!(body_lines(&s, 130, 11).iter().any(|(t, _)| *t == Tone::Qr));
        assert!(body_lines(&s, 40, 11).iter().all(|(t, _)| *t != Tone::Qr));
    }

    #[test]
    fn body_external_unit_still_shows_pairing() {
        let mut s = status();
        s.enabled = false;
        s.service = "external".into();
        let b = body_lines(&s, 40, 30);
        assert_eq!(
            b[0],
            (Tone::Warn, "Managed externally (read-only)".to_string())
        );
        assert!(b.iter().any(|(t, _)| *t == Tone::Qr));
        assert!(b.iter().any(|(_, l)| l.starts_with("Pair URI:")));
        s.local_only = true;
        assert_eq!(body_lines(&s, 40, 30).len(), 1);
    }

    #[test]
    fn body_off_and_no_apk() {
        let mut s = status();
        s.apk_available = false;
        let b = body_lines(&s, 40, 30);
        assert!(b.iter().any(|(_, l)| l.contains("npm run build:apk")));
        s.enabled = false;
        s.pairing_uri = None;
        let b = body_lines(&s, 40, 30);
        assert_eq!(b.len(), 1);
        assert!(b[0].1.starts_with("Local only (127.0.0.1)"));
    }
}
