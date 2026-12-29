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
    /// Configured remote address: `None` if the daemon is too old to report it,
    /// `Some(None)` if unset (Tailscale).
    #[serde(deserialize_with = "present")]
    pub address: Option<Option<String>>,
}

/// Keeps an explicit `null` apart from a missing field.
fn present<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<Option<String>>, D::Error> {
    Deserialize::deserialize(d).map(Some)
}

impl RemoteAccessStatus {
    /// The configured remote address, if any.
    pub fn remote_address(&self) -> Option<&str> {
        self.address.as_ref()?.as_deref().filter(|a| !a.is_empty())
    }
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
    /// Text of the address field.
    pub address_input: String,
    /// Field text that counts as unedited, so a newer status may replace it.
    pub address_synced: String,
    /// An address change was sent and the daemon has not answered yet.
    pub saving: bool,
}

impl RemoteAccessUi {
    /// Stores a fresh status without overwriting an address being edited.
    pub fn set_status(&mut self, st: RemoteAccessStatus) {
        let stored = st.remote_address().unwrap_or_default().to_string();
        if self.address_input == self.address_synced {
            self.address_input = stored.clone();
        }
        self.address_synced = stored;
        self.status = Some(st);
    }

    /// Payload of a Save: `None` if there is nothing to save, `Some(None)` to clear the address.
    pub fn address_change(&self) -> Option<Option<String>> {
        let st = self.status.as_ref()?;
        st.address.as_ref()?;
        let text = self.address_input.trim();
        (text != st.remote_address().unwrap_or_default())
            .then(|| (!text.is_empty()).then(|| text.to_string()))
    }
}

/// Why the toggle cannot be used, if so.
pub fn disabled_reason(s: &RemoteAccessStatus) -> Option<&'static str> {
    if !s.supported {
        Some("Unsupported on this OS")
    } else if s.service == ServiceState::External {
        Some("Managed externally")
    } else if !s.enabled
        && s.remote_address().is_none()
        && s.tailscale_ip.as_deref().is_none_or(str::is_empty)
    {
        Some("Tailscale not detected")
    } else {
        None
    }
}

/// Address line shown under the title while the daemon is reachable beyond this computer.
pub fn address_text(s: &RemoteAccessStatus) -> Option<String> {
    if !is_on(s) {
        return None;
    }
    if let Some(a) = s.remote_address() {
        return Some(if a.starts_with("https://") {
            format!("Reachable at {a}")
        } else if a.contains(':') {
            format!("Reachable at http://[{a}]:{}", s.port)
        } else {
            format!("Reachable at http://{a}:{}", s.port)
        });
    }
    s.tailscale_ip
        .as_deref()
        .filter(|ip| !ip.is_empty())
        .map(|ip| format!("Reachable via Tailscale \u{b7} {ip}:{}", s.port))
}

/// Whether remote access is shown as on: enabled by tillr, or served by an external service.
pub fn is_on(s: &RemoteAccessStatus) -> bool {
    s.enabled || (s.service == ServiceState::External && pairing_visible(s))
}

/// Description of the current state, including why the toggle is disabled.
pub fn summary_text(s: &RemoteAccessStatus) -> String {
    if let Some(reason) = disabled_reason(s) {
        return match reason {
            "Managed externally" => {
                "A tillr-daemon.service (or legacy helm-daemon.service) not created by tillr is installed; it is left untouched."
                    .to_string()
            }
            other => format!("{other}. This computer only."),
        };
    }
    if s.enabled {
        address_text(s).unwrap_or_else(|| "On, but no Tailscale address detected.".to_string())
    } else if pairing_visible(s) {
        "Served beyond this computer. Turn on to run it as a service.".to_string()
    } else {
        "This computer only. Turn on to use the app.".to_string()
    }
}

/// Lines shown under the title, top to bottom.
pub fn header_lines(s: &RemoteAccessStatus, remote_managed: bool) -> Vec<String> {
    let mut lines: Vec<String> = if remote_managed {
        let note = "Managed on the remote machine".to_string();
        address_text(s).into_iter().chain([note]).collect()
    } else if s.service == ServiceState::External {
        address_text(s)
            .into_iter()
            .chain([summary_text(s)])
            .collect()
    } else {
        vec![summary_text(s)]
    };
    if !is_on(s)
        && s.remote_address()
            .is_some_and(|a| a.starts_with("https://"))
    {
        lines.push("A proxy or tunnel on this computer can still reach the daemon.".to_string());
    }
    lines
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

/// Light border around the QR code, in modules (the size required by the QR specification).
const QR_QUIET_MODULES: usize = 4;

/// Module grid recovered from the daemon's QR image, so it can be redrawn without blur.
#[derive(Debug, PartialEq, Eq)]
pub struct QrMatrix {
    pub modules: usize,
    dark: Vec<bool>,
}

impl QrMatrix {
    /// Reads a clean, axis-aligned QR image given as one luma byte per pixel.
    pub fn from_luma(luma: &[u8], width: usize) -> Option<Self> {
        if width == 0 || !luma.len().is_multiple_of(width) {
            return None;
        }
        let is_dark = |x: usize, y: usize| luma[y * width + x] < 128;
        let height = luma.len() / width;
        let (mut x0, mut y0, mut x1, mut y1) = (width, height, 0, 0);
        for y in 0..height {
            for x in (0..width).filter(|&x| is_dark(x, y)) {
                (x0, y0) = (x0.min(x), y0.min(y));
                (x1, y1) = (x1.max(x), y1.max(y));
            }
        }
        if x1 <= x0 || y1 <= y0 {
            return None;
        }
        let (w, h) = (x1 - x0 + 1, y1 - y0 + 1);
        // The top edge of the top-left finder pattern is 7 dark modules.
        let run = (x0..=x1).take_while(|&x| is_dark(x, y0)).count();
        if run == 0 || w.abs_diff(h) > 2 {
            return None;
        }
        // QR sizes are 17 + 4 * version: snap the estimate to the nearest one.
        let estimate = w as f32 * 7.0 / run as f32;
        let version = ((estimate - 17.0) / 4.0).round();
        if !(1.0..=40.0).contains(&version) {
            return None;
        }
        let modules = 17 + 4 * version as usize;
        if modules > w.min(h) {
            return None;
        }
        let at = |start: usize, len: usize, i: usize| start + (2 * i + 1) * len / (2 * modules);
        let dark = (0..modules * modules)
            .map(|i| is_dark(at(x0, w, i % modules), at(y0, h, i / modules)))
            .collect();
        Some(Self { modules, dark })
    }

    /// One luma byte per module, dark on light, with the quiet zone. Returns `(side, pixels)`.
    pub fn to_luma(&self) -> (usize, Vec<u8>) {
        let side = self.modules + 2 * QR_QUIET_MODULES;
        let mut pixels = vec![255; side * side];
        for (i, _) in self.dark.iter().enumerate().filter(|(_, d)| **d) {
            let (x, y) = (i % self.modules, i / self.modules);
            pixels[(y + QR_QUIET_MODULES) * side + x + QR_QUIET_MODULES] = 0;
        }
        (side, pixels)
    }
}

/// On-screen size in points for a QR texture of `side` pixels: the largest size up to `max`
/// that gives every texel a whole number of physical pixels, or `max` if none fits.
pub fn qr_display_size(side: usize, pixels_per_point: f32, max: f32) -> f32 {
    let scale = (max * pixels_per_point / side as f32).floor();
    if scale >= 1.0 {
        side as f32 * scale / pixels_per_point
    } else {
        max
    }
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
    let relaunch = if enabled { None } else { autostart };
    wait_for_restart(client, relaunch, move |st| st.enabled == enabled).await
}

/// Waits for the daemon to go away and come back. `applied` recognizes the new state in
/// case the restart was too quick to be noticed.
pub async fn wait_for_restart(
    client: DaemonClient,
    relaunch: Option<AutostartParams>,
    applied: impl Fn(&RemoteAccessStatus) -> bool,
) -> Result<RemoteAccessStatus, String> {
    let mut saw_gone = false;
    let gone_deadline = Instant::now() + Duration::from_secs(8);
    while Instant::now() < gone_deadline {
        tokio::time::sleep(Duration::from_millis(400)).await;
        if client.get_remote_access().await.is_err() {
            saw_gone = true;
            break;
        }
    }

    if let Some(p) = relaunch {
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
            Ok(st) if saw_gone || applied(&st) => return Ok(st),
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
            "Reachable via Tailscale \u{b7} 100.64.1.2:7777"
        );
        let off = status(r#"{"supported":true,"service":"inactive","tailscaleIp":"100.64.1.2"}"#);
        assert_eq!(
            summary_text(&off),
            "This computer only. Turn on to use the app."
        );
        assert_eq!(address_text(&off), None);
        assert!(!is_on(&off));
    }

    #[test]
    fn header_lines_cover_managed_and_disabled_states() {
        let address = "Reachable via Tailscale \u{b7} 100.64.1.2:7777";
        let mut s = status(
            r#"{"supported":true,"service":"active","enabled":true,"tailscaleIp":"100.64.1.2",
            "port":7777,"pairingUri":"helm://pair?x"}"#,
        );
        assert_eq!(header_lines(&s, false), [address]);
        assert_eq!(
            header_lines(&s, true),
            [address, "Managed on the remote machine"]
        );
        s.enabled = false;
        s.service = ServiceState::External;
        assert!(is_on(&s));
        let lines = header_lines(&s, false);
        assert_eq!(lines[0], address);
        assert!(lines[1].contains("left untouched"));
        s.service = ServiceState::Inactive;
        s.pairing_uri = None;
        s.tailscale_ip = None;
        assert_eq!(
            header_lines(&s, false),
            ["Tailscale not detected. This computer only."]
        );
        assert_eq!(header_lines(&s, true), ["Managed on the remote machine"]);
    }

    /// Renders a version 1 sized grid with a finder pattern at `scale` pixels per module.
    fn qr_image(scale: usize) -> (usize, Vec<u8>) {
        let side = 23 * scale;
        let mut luma = vec![255; side * side];
        for my in 0..21usize {
            for mx in 0..21usize {
                let finder =
                    |x: usize, y: usize| x < 7 && y < 7 && (x.abs_diff(3).max(y.abs_diff(3)) != 2);
                if finder(mx, my) || finder(20 - mx, my) || finder(mx, 20 - my) || mx == 10 {
                    for y in 0..scale {
                        for x in 0..scale {
                            luma[((my + 1) * scale + y) * side + (mx + 1) * scale + x] = 0;
                        }
                    }
                }
            }
        }
        (side, luma)
    }

    #[test]
    fn qr_matrix_is_recovered_with_quiet_zone() {
        let (side, luma) = qr_image(7);
        let m = QrMatrix::from_luma(&luma, side).unwrap();
        assert_eq!(m.modules, 21);
        let (out, pixels) = m.to_luma();
        assert_eq!(out, 29);
        assert!(pixels[..4 * out].iter().all(|&p| p == 255));
        assert_eq!(pixels[4 * out + 4], 0, "finder corner");
        assert_eq!(pixels[5 * out + 5], 255, "finder ring");
        let (side1, luma1) = qr_image(1);
        assert_eq!(QrMatrix::from_luma(&luma1, side1), Some(m));
        assert_eq!(QrMatrix::from_luma(&[255; 100], 10), None);
        assert_eq!(QrMatrix::from_luma(&[0; 10], 3), None);
    }

    #[test]
    fn qr_display_size_keeps_whole_pixels() {
        assert_eq!(qr_display_size(53, 1.0, 168.0), 159.0);
        assert_eq!(qr_display_size(53, 2.0, 168.0), 159.0);
        assert_eq!(qr_display_size(320, 1.0, 168.0), 168.0);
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
    fn address_parsing_and_texts() {
        assert_eq!(status(r#"{}"#).address, None);
        assert_eq!(status(r#"{"address":null}"#).address, Some(None));
        let mut s = status(
            r#"{"supported":true,"service":"inactive","enabled":true,"port":7777,
            "address":"https://tillr.example.com"}"#,
        );
        assert_eq!(s.remote_address(), Some("https://tillr.example.com"));
        assert_eq!(
            header_lines(&s, false),
            ["Reachable at https://tillr.example.com"]
        );
        s.address = Some(Some("192.168.1.5".into()));
        assert_eq!(summary_text(&s), "Reachable at http://192.168.1.5:7777");
        s.address = Some(Some("fd00::1".into()));
        assert_eq!(summary_text(&s), "Reachable at http://[fd00::1]:7777");
        // Off: no Tailscale needed, and the proxy note only applies to https.
        s.enabled = false;
        assert_eq!(disabled_reason(&s), None);
        assert_eq!(header_lines(&s, false).len(), 1);
        s.address = Some(Some("https://t.example".into()));
        assert!(header_lines(&s, false)[1].starts_with("A proxy or tunnel"));
        assert!(header_lines(&s, true)[1].starts_with("A proxy or tunnel"));
        s.address = Some(None);
        assert_eq!(disabled_reason(&s), Some("Tailscale not detected"));
    }

    #[test]
    fn address_editing_and_save_payload() {
        let mut ui = RemoteAccessUi::default();
        ui.set_status(status(r#"{}"#));
        ui.address_input = "x".into();
        assert_eq!(ui.address_change(), None, "old daemon");
        ui.address_input.clear();
        ui.set_status(status(r#"{"address":"https://a.example"}"#));
        assert_eq!(ui.address_input, "https://a.example");
        assert_eq!(ui.address_change(), None);
        ui.address_input = " https://a.example ".into();
        assert_eq!(ui.address_change(), None);
        ui.address_input = "  ".into();
        assert_eq!(ui.address_change(), Some(None));
        ui.address_input = " https://b.example ".into();
        assert_eq!(ui.address_change(), Some(Some("https://b.example".into())));
        ui.set_status(status(r#"{"address":"https://c.example"}"#));
        assert_eq!(ui.address_input, " https://b.example ", "edit is kept");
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
