//! "Remote access / Android app" settings detail: pure view logic plus the modal state.

use crate::protocol::RemoteAccessStatus;
use crate::settings::InputModal;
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
    if !s.enabled && s.tailscale_ip.is_none() && !matches!(s.address, Some(Some(_))) {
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

const ADDRESS_LABEL: &str = "Address: ";

/// Single row with the stored address, cut at the end when it does not fit.
fn address_row(value: &str, width: usize) -> String {
    let room = width.saturating_sub(ADDRESS_LABEL.len() + 1);
    if value.chars().count() <= room {
        return format!("{ADDRESS_LABEL}{value}");
    }
    let head: String = value.chars().take(room.saturating_sub(1)).collect();
    format!("{ADDRESS_LABEL}{head}…")
}

/// Same row while editing: keeps the tail so the cursor stays visible.
fn edit_row(buf: &str, width: usize) -> String {
    let room = width.saturating_sub(ADDRESS_LABEL.len() + 2);
    let len = buf.chars().count();
    let tail: String = buf.chars().skip(len.saturating_sub(room)).collect();
    format!("{ADDRESS_LABEL}{tail}▌")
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
    if let Some(address) = &s.address {
        let value = address.as_deref().unwrap_or("Tailscale");
        out.push((Tone::Normal, address_row(value, width)));
    }
    if !shows_pairing(s) {
        if !is_blocked {
            out.push((
                Tone::Dim,
                "Local only (127.0.0.1). Enable to use the Android app.".to_string(),
            ));
        }
        let https = matches!(&s.address, Some(Some(a)) if a.starts_with("https://"));
        if !s.enabled && https {
            out.push((
                Tone::Dim,
                "A proxy or tunnel on this computer can still reach the daemon.".to_string(),
            ));
        }
        return out;
    }
    // The QR goes after the warning and address rows, before the URI.
    let at = out.len();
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
    /// Inline address editor, open while `Some`.
    pub edit: Option<InputModal>,
    /// Settings popup position to return to.
    pub back: (Vec<usize>, usize),
}

impl RemoteModal {
    pub fn new(back: (Vec<usize>, usize)) -> Self {
        Self {
            status: None,
            error: None,
            phase: Phase::Idle,
            edit: None,
            back,
        }
    }

    /// Body rows, with the address row replaced by the editor when open.
    pub fn body(&self, width: usize, height: usize) -> Vec<(Tone, String)> {
        let Some(s) = &self.status else {
            return Vec::new();
        };
        let mut rows = body_lines(s, width, height);
        if let Some(edit) = &self.edit
            && let Some(row) = rows.iter_mut().find(|r| r.1.starts_with(ADDRESS_LABEL))
        {
            row.1 = edit_row(&edit.buf, width);
        }
        rows
    }

    pub fn footer(&self) -> String {
        if self.edit.is_some() {
            return " Enter save · Esc cancel · empty uses Tailscale".to_string();
        }
        let s = self.status.as_ref();
        let mut keys = Vec::new();
        if s.is_some_and(|s| toggle_state(s).can_toggle()) {
            keys.push("Enter toggle");
        }
        if s.is_some_and(|s| s.address.is_some()) {
            keys.push("e edit address");
        }
        keys.extend(["r refresh", "Esc back"]);
        format!(" {}", keys.join(" · "))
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
            address: None,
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

    #[test]
    fn address_row_per_state() {
        let row = |s: &RemoteAccessStatus| {
            body_lines(s, 40, 30)
                .into_iter()
                .find(|(_, l)| l.starts_with("Address:"))
                .map(|(_, l)| l)
        };
        let mut s = status();
        assert_eq!(row(&s), None);
        s.address = Some(None);
        assert_eq!(row(&s).as_deref(), Some("Address: Tailscale"));
        s.address = Some(Some(format!("https://{}", "a".repeat(60))));
        let long = row(&s).unwrap();
        assert!(long.ends_with('…') && long.chars().count() == 39, "{long}");
        let b = body_lines(&s, 40, 30);
        assert!(b[0].1.starts_with("Address:"));
        assert_eq!(b[1].0, Tone::Qr);
    }

    #[test]
    fn off_with_address_toggles_without_tailscale_and_warns_about_proxies() {
        let mut s = status();
        s.enabled = false;
        s.local_only = true;
        s.tailscale_ip = None;
        s.address = Some(Some("https://t.example".into()));
        assert_eq!(toggle_state(&s), ToggleState::Off);
        let b = body_lines(&s, 70, 30);
        assert_eq!(b.len(), 3);
        assert!(b[1].1.starts_with("Local only (127.0.0.1)"));
        assert!(b[2].1.contains("proxy or tunnel"));
        s.address = Some(Some("192.168.1.2".into()));
        assert_eq!(body_lines(&s, 70, 30).len(), 2);
        s.address = Some(None);
        assert!(!toggle_state(&s).can_toggle());
    }

    #[test]
    fn footer_and_editor_row() {
        let mut m = RemoteModal::new((vec![], 0));
        let mut s = status();
        m.status = Some(s.clone());
        assert_eq!(m.footer(), " Enter toggle · r refresh · Esc back");
        s.address = Some(None);
        m.status = Some(s);
        assert_eq!(
            m.footer(),
            " Enter toggle · e edit address · r refresh · Esc back"
        );
        let text = format!("https://{}end", "a".repeat(60));
        m.edit = Some(InputModal::new(
            crate::settings::InputKind::RemoteUrl,
            &text,
            (vec![], 0),
        ));
        assert!(m.footer().contains("empty uses Tailscale"));
        let row = m.body(40, 30).remove(0).1;
        assert!(row.ends_with("end▌") && row.chars().count() == 39, "{row}");
    }
}
