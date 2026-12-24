//! Remote access / Android app settings: daemon API types, view-model and toggle workflow.

use crate::client::DaemonClient;
use serde::Deserialize;
use std::path::PathBuf;
use std::time::{Duration, Instant};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Default)]
#[serde(rename_all = "kebab-case")]
pub enum ServiceState {
    #[default]
    NotInstalled,
    Active,
    Inactive,
    External,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct RemoteAccessStatus {
    pub supported: bool,
    pub service: ServiceState,
    pub enabled: bool,
    pub tailscale_ip: Option<String>,
    pub host: String,
    pub port: u16,
    pub pairing_uri: Option<String>,
    pub qr_png: Option<String>,
    pub qr_text: Option<String>,
    pub apk_url: Option<String>,
    pub apk_available: bool,
    pub local_only: bool,
}

/// Failure of `POST /api/remote-access`: optional machine code plus a message.
#[derive(Debug, Clone)]
pub struct RemoteAccessFailure {
    pub code: Option<String>,
    pub message: String,
}

/// Inputs needed to re-run the local auto-start once the daemon is gone.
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

/// UI-side state of the section.
#[derive(Debug, Default)]
pub struct RemoteAccessUi {
    pub req_id: u64,
    pub status: Option<RemoteAccessStatus>,
    pub loading: bool,
    /// A toggle is in flight (request sent, waiting for the daemon to come back).
    pub toggling: bool,
    pub error: Option<String>,
}

/// Why the toggle cannot be used, if so.
pub fn disabled_reason(s: &RemoteAccessStatus) -> Option<&'static str> {
    if !s.supported {
        Some("Unsupported on this OS")
    } else if s.service == ServiceState::External {
        Some("Managed externally")
    } else if !s.enabled && s.tailscale_ip.as_deref().is_none_or(str::is_empty) {
        Some("Tailscale not detected")
    } else {
        None
    }
}

/// Description line next to the toggle.
pub fn summary_text(s: &RemoteAccessStatus) -> String {
    if let Some(reason) = disabled_reason(s) {
        return match reason {
            "Managed externally" => {
                "A tillr-daemon.service (or legacy helm-daemon.service) not created by tillr is installed; it is left untouched."
                    .to_string()
            }
            other => format!("{other}. Local only (127.0.0.1)."),
        };
    }
    if s.enabled {
        match s.tailscale_ip.as_deref().filter(|ip| !ip.is_empty()) {
            Some(ip) => format!(
                "Daemon runs as a systemd service, reachable via Tailscale at {ip}:{}",
                s.port
            ),
            None => "Daemon runs as a systemd service.".to_string(),
        }
    } else {
        "Local only (127.0.0.1). Enable to use the Android app.".to_string()
    }
}

/// Pairing details are shown whenever the daemon serves a pairing URI beyond loopback,
/// including an externally managed service (which reports `enabled: false`).
pub fn pairing_visible(s: &RemoteAccessStatus) -> bool {
    !s.local_only && s.pairing_uri.is_some()
}

pub fn apk_line(s: &RemoteAccessStatus) -> Option<Result<String, &'static str>> {
    if !pairing_visible(s) {
        return None;
    }
    if !s.apk_available {
        return Some(Err("APK not built — run npm run build:apk"));
    }
    s.apk_url.clone().map(Ok)
}

/// Shortens `s` to at most `max` chars, replacing the middle with an ellipsis.
#[allow(dead_code)]
pub fn truncate_middle(s: &str, max: usize) -> String {
    let chars: Vec<char> = s.chars().collect();
    if chars.len() <= max || max < 3 {
        return s.to_string();
    }
    let keep = max - 1;
    let head = keep.div_ceil(2);
    let tail = keep - head;
    let mut out: String = chars[..head].iter().collect();
    out.push('…');
    out.extend(chars[chars.len() - tail..].iter());
    out
}

/// Human message for a failed toggle request.
pub fn error_message(code: Option<&str>, fallback: &str) -> String {
    match code {
        Some("unsupported-platform") => "Unsupported on this OS".to_string(),
        Some("tailscale-not-detected") => "Tailscale not detected".to_string(),
        Some("managed-externally") => {
            "Managed externally: the existing service is not touched".to_string()
        }
        Some("busy") => "Another change is in progress, try again in a few seconds".to_string(),
        _ => fallback.to_string(),
    }
}

/// Toggle workflow, run off the UI thread. Returns the final status or an error message.
///
/// After a 202 the daemon exits and is restarted (by systemd when turning ON, by the
/// local auto-start when turning OFF). We wait for it to disappear, relaunch if needed and
/// poll the status for up to 15 seconds.
pub async fn toggle_flow(
    client: DaemonClient,
    enabled: bool,
    autostart: Option<AutostartParams>,
) -> Result<RemoteAccessStatus, String> {
    client
        .set_remote_access(enabled)
        .await
        .map_err(|f| error_message(f.code.as_deref(), &f.message))?;

    let mut saw_gone = false;
    let gone_deadline = Instant::now() + Duration::from_secs(8);
    while Instant::now() < gone_deadline {
        tokio::time::sleep(Duration::from_millis(400)).await;
        if client.get_remote_access().await.is_err() {
            saw_gone = true;
            break;
        }
    }

    if !enabled && let Some(p) = autostart {
        let res = tokio::task::spawn_blocking(move || {
            crate::daemon_launcher::ensure_local_daemon(
                p.url_given,
                p.no_autostart,
                p.config_explicit,
                p.config_path().as_deref(),
            )
        })
        .await;
        if let Ok(Err(e)) = res {
            return Err(format!("Could not restart the local daemon: {e}"));
        }
    }

    let deadline = Instant::now() + Duration::from_secs(15);
    let mut last_err = "Daemon did not come back".to_string();
    while Instant::now() < deadline {
        match client.get_remote_access().await {
            Ok(st) if saw_gone || st.enabled == enabled => return Ok(st),
            Ok(_) => {}
            Err(e) => last_err = e.to_string(),
        }
        tokio::time::sleep(Duration::from_secs(1)).await;
    }
    if saw_gone {
        Err(format!("Daemon did not come back in time: {last_err}"))
    } else {
        Err("The daemon stayed reachable but the change was not applied".to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn truncate_middle_keeps_short_and_shortens_long() {
        assert_eq!(truncate_middle("short", 10), "short");
        let t = truncate_middle("abcdefghijklmnopqrstuvwxyz", 10);
        assert_eq!(t.chars().count(), 10);
        assert!(t.starts_with("abcde") && t.ends_with("wxyz") && t.contains('…'));
        assert_eq!(truncate_middle("àèìòùàèìòù", 6).chars().count(), 6);
    }

    fn status(json: &str) -> RemoteAccessStatus {
        serde_json::from_str(json).unwrap()
    }

    #[test]
    fn parses_daemon_payload() {
        let s = status(
            r#"{"supported":true,"service":"not-installed","enabled":false,"tailscaleIp":null,
            "host":"127.0.0.1","port":7777,"pairingUri":null,"qrPng":null,"qrText":null,
            "apkUrl":null,"apkAvailable":false,"localOnly":true}"#,
        );
        assert_eq!(s.service, ServiceState::NotInstalled);
        assert_eq!(s.port, 7777);
        assert!(s.local_only);
    }

    #[test]
    fn disabled_reasons() {
        let mut s = status(r#"{"supported":true,"service":"inactive","tailscaleIp":"100.64.1.2"}"#);
        assert_eq!(disabled_reason(&s), None);
        s.tailscale_ip = None;
        assert_eq!(disabled_reason(&s), Some("Tailscale not detected"));
        s.enabled = true;
        assert_eq!(disabled_reason(&s), None, "can always turn off");
        s.service = ServiceState::External;
        assert_eq!(disabled_reason(&s), Some("Managed externally"));
        s.supported = false;
        assert_eq!(disabled_reason(&s), Some("Unsupported on this OS"));
    }

    #[test]
    fn summaries() {
        let on = status(
            r#"{"supported":true,"service":"active","enabled":true,"tailscaleIp":"100.64.1.2","port":7777}"#,
        );
        assert_eq!(
            summary_text(&on),
            "Daemon runs as a systemd service, reachable via Tailscale at 100.64.1.2:7777"
        );
        let off = status(r#"{"supported":true,"service":"inactive","tailscaleIp":"100.64.1.2"}"#);
        assert_eq!(
            summary_text(&off),
            "Local only (127.0.0.1). Enable to use the Android app."
        );
    }

    #[test]
    fn pairing_and_apk() {
        let mut s = status(
            r#"{"supported":true,"enabled":true,"localOnly":false,"pairingUri":"helm://pair?x","apkUrl":"http://a/api/apk"}"#,
        );
        assert!(pairing_visible(&s));
        assert_eq!(
            apk_line(&s),
            Some(Err("APK not built — run npm run build:apk"))
        );
        s.apk_available = true;
        assert_eq!(apk_line(&s), Some(Ok("http://a/api/apk".to_string())));
        // Externally managed service: reports enabled=false but still serves pairing data.
        s.enabled = false;
        s.service = ServiceState::External;
        assert!(pairing_visible(&s));
        assert_eq!(disabled_reason(&s), Some("Managed externally"));
        s.local_only = true;
        assert!(!pairing_visible(&s));
        assert_eq!(apk_line(&s), None);
    }

    #[test]
    fn error_codes() {
        assert_eq!(
            error_message(Some("tailscale-not-detected"), "x"),
            "Tailscale not detected"
        );
        assert!(error_message(Some("busy"), "x").contains("in progress"));
        assert_eq!(error_message(None, "boom"), "boom");
    }
}
