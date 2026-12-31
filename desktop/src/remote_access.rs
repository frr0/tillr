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

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct TunnelStatus {
    /// One of `unsupported | not_installed | downloading | stopped | starting | publishing | ready | failed`,
    /// or any future unknown string from a newer daemon.
    pub state: String,
    pub url: Option<String>,
    pub error: Option<String>,
    pub download_bytes: u64,
    pub downloaded_bytes: u64,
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
    /// Active transport: `"tailscale" | "custom" | "cloudflare"`, or `None` on older daemons.
    pub transport: Option<String>,
    /// Cloudflare quick-tunnel status, or `None` on older daemons.
    pub tunnel: Option<TunnelStatus>,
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

    /// True when the daemon reports both `transport` and `tunnel`.
    pub fn supports_transport_selector(&self) -> bool {
        self.transport.is_some() && self.tunnel.is_some()
    }

    /// Active transport reported by the daemon, if any.
    pub fn active_transport(&self) -> Option<&str> {
        self.transport.as_deref()
    }
}

/// Known transport options in display order.
pub const TRANSPORT_OPTIONS: [(&str, &str); 3] = [
    ("tailscale", "Tailscale"),
    ("cloudflare", "Cloudflare (beta)"),
    ("custom", "Custom address"),
];

pub const CLOUDFLARE_BETA_NOTE: &str = "Beta: a new address can take up to 20 minutes to work.";
pub const CLOUDFLARE_PUBLISHING_NOTE: &str =
    "Waiting for Cloudflare to publish the address. A new address can take up to 20 minutes.";
pub const CLOUDFLARE_WARNING: &str = "Temporary address: if it changes, pair your phone again.\nTraffic passes through Cloudflare, which terminates TLS.";

/// Action to take when the user selects a transport option.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TransportAction {
    /// Keep the selection locally without sending a request.
    SelectLocal,
    /// Send `POST /api/remote-access` with `{"transport": ...}`.
    SendTransport(&'static str),
}

/// Follow-up action after a status or tunnel update while a cloudflared download is pending.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DownloadFollowup {
    None,
    /// Download finished while Cloudflare is still selected: send `{"transport":"cloudflare"}` once.
    ActivateCloudflare,
    /// Download failed, was cancelled, or user switched away: disarm without retrying.
    Disarm,
}

/// What the Cloudflare tunnel section should render.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TunnelPanel {
    Hidden,
    NeedsDownload {
        download_bytes: u64,
        error: Option<String>,
    },
    Downloading {
        downloaded_bytes: u64,
        download_bytes: u64,
    },
    Starting,
    Publishing,
    Failed {
        error: String,
    },
    Ready {
        url: String,
    },
}

/// True if `host_or_url` points to a loopback address (`localhost`, `*.localhost`, `127.0.0.0/8`, `::1`).
pub fn is_loopback_host(host_or_url: &str) -> bool {
    let s = host_or_url.trim();
    if s.is_empty() {
        return false;
    }
    let url_str = if s.contains("://") {
        s.to_string()
    } else if s.parse::<std::net::Ipv6Addr>().is_ok() {
        // Bare IPv6 address (e.g. "::1").
        format!("http://[{s}]")
    } else {
        format!("http://{s}")
    };
    let Ok(u) = url::Url::parse(&url_str) else {
        return false;
    };
    match u.host() {
        Some(url::Host::Domain(d)) => {
            let host = d.trim_end_matches('.').to_ascii_lowercase();
            host == "localhost" || host.ends_with(".localhost")
        }
        Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
        Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
        None => false,
    }
}

/// Transport currently shown as selected in the UI.
pub fn effective_transport<'a>(selected: Option<&'a str>, s: &'a RemoteAccessStatus) -> &'a str {
    selected.or(s.active_transport()).unwrap_or("tailscale")
}

/// Whether the Cloudflare option may be clicked.
/// Disabled when `unsupported`, unless Cloudflare is already the active transport.
pub fn cloudflare_option_enabled(s: &RemoteAccessStatus) -> bool {
    let state = s.tunnel.as_ref().map(|t| t.state.as_str());
    state != Some("unsupported") || s.active_transport() == Some("cloudflare")
}

/// Decides whether clicking `target` sends a request or stays as a local selection.
pub fn select_transport_action(target: &str, s: &RemoteAccessStatus) -> TransportAction {
    match target {
        "tailscale" => TransportAction::SendTransport("tailscale"),
        "custom" => {
            if s.remote_address().is_some() {
                TransportAction::SendTransport("custom")
            } else {
                TransportAction::SelectLocal
            }
        }
        "cloudflare" => match s.tunnel.as_ref().map(|t| t.state.as_str()) {
            Some("not_installed" | "downloading") => TransportAction::SelectLocal,
            _ => TransportAction::SendTransport("cloudflare"),
        },
        _ => TransportAction::SelectLocal,
    }
}

/// Decides what to do when `tunnel.state` changes while `pending_cloudflare` is armed.
pub fn download_followup(
    prev_tunnel_state: Option<&str>,
    next_tunnel_state: Option<&str>,
    pending_cloudflare: bool,
    selected_transport: Option<&str>,
    daemon_transport: Option<&str>,
) -> DownloadFollowup {
    if !pending_cloudflare {
        return DownloadFollowup::None;
    }
    if selected_transport.or(daemon_transport) != Some("cloudflare") {
        return DownloadFollowup::Disarm;
    }
    match (prev_tunnel_state, next_tunnel_state) {
        (Some("downloading"), Some("stopped" | "starting" | "publishing" | "ready")) => {
            DownloadFollowup::ActivateCloudflare
        }
        (Some("downloading"), Some("not_installed" | "failed" | "unsupported"))
        | (_, Some("failed" | "unsupported")) => DownloadFollowup::Disarm,
        _ => DownloadFollowup::None,
    }
}

/// Whether the view should auto-refresh while visible.
pub fn should_poll(visible: bool, status: Option<&RemoteAccessStatus>) -> bool {
    if !visible {
        return false;
    }
    matches!(
        status
            .and_then(|s| s.tunnel.as_ref())
            .map(|t| t.state.as_str()),
        Some("downloading" | "starting" | "publishing")
    )
}

/// Whether the address input row should be shown.
pub fn show_address_field(s: &RemoteAccessStatus, selected_transport: Option<&str>) -> bool {
    if !s.supports_transport_selector() {
        return s.address.is_some();
    }
    effective_transport(selected_transport, s) == "custom"
}

/// Formats the cloudflared download button label from the expected asset size.
pub fn download_button_label(download_bytes: u64) -> String {
    if download_bytes == 0 {
        "Download".to_string()
    } else {
        format!("Download ({:.0} MB)", download_bytes as f64 / 1_000_000.0)
    }
}

/// Formats the download progress text.
pub fn download_progress_text(downloaded_bytes: u64, total_bytes: u64) -> String {
    let done = format!("{:.0} MB", downloaded_bytes as f64 / 1_000_000.0);
    if total_bytes == 0 {
        format!("Downloading cloudflared… {done}")
    } else {
        let total = format!("{:.0} MB", total_bytes as f64 / 1_000_000.0);
        let pct = (downloaded_bytes as f64 / total_bytes as f64 * 100.0).clamp(0.0, 100.0);
        format!("Downloading cloudflared… {done} / {total} ({pct:.0}%)")
    }
}

/// Computes what the Cloudflare tunnel section should display.
pub fn tunnel_panel(s: &RemoteAccessStatus, selected_transport: Option<&str>) -> TunnelPanel {
    if !s.supports_transport_selector()
        || effective_transport(selected_transport, s) != "cloudflare"
    {
        return TunnelPanel::Hidden;
    }
    let Some(tunnel) = s.tunnel.as_ref() else {
        return TunnelPanel::Hidden;
    };
    match tunnel.state.as_str() {
        "not_installed" => {
            return TunnelPanel::NeedsDownload {
                download_bytes: tunnel.download_bytes,
                error: tunnel.error.clone().filter(|e| !e.trim().is_empty()),
            };
        }
        "downloading" => {
            return TunnelPanel::Downloading {
                downloaded_bytes: tunnel.downloaded_bytes,
                download_bytes: tunnel.download_bytes,
            };
        }
        _ => {}
    }
    if !is_on(s) || s.active_transport() != Some("cloudflare") {
        return TunnelPanel::Hidden;
    }
    match tunnel.state.as_str() {
        "starting" => TunnelPanel::Starting,
        "publishing" => TunnelPanel::Publishing,
        "failed" => TunnelPanel::Failed {
            error: tunnel
                .error
                .clone()
                .filter(|e| !e.trim().is_empty())
                .unwrap_or_else(|| "Unknown error".to_string()),
        },
        "ready" => match tunnel.url.as_deref().map(str::trim) {
            Some(url) if !url.is_empty() && !is_loopback_host(url) => TunnelPanel::Ready {
                url: url.to_string(),
            },
            _ => TunnelPanel::Hidden,
        },
        _ => TunnelPanel::Hidden,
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
    /// Local transport selection before it is sent to the daemon (e.g. Custom without address,
    /// or Cloudflare while cloudflared is not installed / downloading).
    pub selected_transport: Option<String>,
    /// Armed when cloudflared is downloading for a pending Cloudflare selection.
    pub pending_cloudflare_activation: bool,
    /// A transport or address change was sent and the daemon has not answered yet.
    pub saving: bool,
    /// A tunnel action (`install`, `cancel`, `retry`) is in flight.
    pub tunnel_busy: bool,
    /// When `GET /api/remote-access` was last dispatched (used to throttle transient polling).
    pub last_fetch: Option<Instant>,
}

impl RemoteAccessUi {
    /// Stores a fresh status without overwriting an address being edited.
    /// Returns `true` when a pending cloudflared download just completed and the caller
    /// should send `{"transport":"cloudflare"}` once (already disarmed).
    pub fn set_status(&mut self, st: RemoteAccessStatus) -> bool {
        let prev_tunnel_state = self
            .status
            .as_ref()
            .and_then(|s| s.tunnel.as_ref())
            .map(|t| t.state.as_str());
        let next_tunnel_state = st.tunnel.as_ref().map(|t| t.state.as_str());
        let followup = download_followup(
            prev_tunnel_state,
            next_tunnel_state,
            self.pending_cloudflare_activation,
            self.selected_transport.as_deref(),
            st.active_transport(),
        );
        let activate = match followup {
            DownloadFollowup::ActivateCloudflare => {
                self.pending_cloudflare_activation = false;
                true
            }
            DownloadFollowup::Disarm => {
                self.pending_cloudflare_activation = false;
                false
            }
            DownloadFollowup::None => false,
        };
        match self.selected_transport.as_deref() {
            Some(selected) if st.active_transport() == Some(selected) => {
                self.selected_transport = None;
            }
            Some("cloudflare")
                if !activate
                    && !self.pending_cloudflare_activation
                    && !matches!(
                        st.tunnel.as_ref().map(|t| t.state.as_str()),
                        Some("not_installed" | "downloading")
                    ) =>
            {
                self.selected_transport = None;
            }
            Some("custom") if st.remote_address().is_some() => {
                self.selected_transport = None;
            }
            _ => {}
        }
        let stored = st.remote_address().unwrap_or_default().to_string();
        if self.address_input == self.address_synced {
            self.address_input = stored.clone();
        }
        self.address_synced = stored;
        self.status = Some(st);
        activate
    }

    /// Applies a `POST /api/remote-access/tunnel` response directly so transient state
    /// transitions are tracked accurately even before the next GET completes.
    /// Returns `true` if Cloudflare should be activated immediately.
    pub fn apply_tunnel_status(&mut self, action: &str, tunnel: TunnelStatus) -> bool {
        let next_state = tunnel.state.clone();
        if let Some(st) = self.status.as_mut() {
            st.tunnel = Some(tunnel);
        }
        match action {
            "install" => match next_state.as_str() {
                "downloading" => false,
                "stopped" | "starting" | "publishing" | "ready" => {
                    let activate = self.pending_cloudflare_activation
                        && self.status.as_ref().is_some_and(|s| {
                            effective_transport(self.selected_transport.as_deref(), s)
                                == "cloudflare"
                        });
                    self.pending_cloudflare_activation = false;
                    activate
                }
                _ => {
                    self.pending_cloudflare_activation = false;
                    false
                }
            },
            "cancel" => {
                self.pending_cloudflare_activation = false;
                false
            }
            _ => false,
        }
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
#[cfg(test)]
pub fn disabled_reason(s: &RemoteAccessStatus) -> Option<&'static str> {
    disabled_reason_for(s, None)
}

/// Why the toggle cannot be used for the effective transport (`selected` overrides daemon state).
pub fn disabled_reason_for(
    s: &RemoteAccessStatus,
    selected_transport: Option<&str>,
) -> Option<&'static str> {
    if !s.supported {
        Some("Unsupported on this OS")
    } else if s.service == ServiceState::External {
        Some("Managed externally")
    } else if !s.enabled {
        if s.supports_transport_selector()
            && let Some(reason) = unsaved_transport_reason(s, selected_transport)
        {
            return Some(reason);
        }
        let transport = if s.supports_transport_selector() {
            Some(effective_transport(selected_transport, s))
        } else {
            None
        };
        match transport {
            // Tailscale is not required when Cloudflare or Custom is selected.
            Some("cloudflare" | "custom") => None,
            _ if s.remote_address().is_none()
                && s.tailscale_ip.as_deref().is_none_or(str::is_empty) =>
            {
                Some("Tailscale not detected")
            }
            _ => None,
        }
    } else {
        None
    }
}

/// Blocks enabling remote access while the UI holds an unsaved local transport selection.
fn unsaved_transport_reason(
    s: &RemoteAccessStatus,
    selected_transport: Option<&str>,
) -> Option<&'static str> {
    match selected_transport {
        Some("cloudflare") if s.active_transport() != Some("cloudflare") => {
            match s.tunnel.as_ref().map(|t| t.state.as_str()) {
                Some("not_installed") => Some("Install cloudflared first"),
                Some("downloading") => Some("Waiting for cloudflared download"),
                Some("unsupported") => Some("Quick tunnels are not supported on this platform"),
                _ => None,
            }
        }
        Some("custom")
            if s.active_transport() != Some("custom") && s.remote_address().is_none() =>
        {
            Some("Save a custom address first")
        }
        _ => None,
    }
}

/// Address line shown under the title while the daemon is reachable beyond this computer.
pub fn address_text(s: &RemoteAccessStatus) -> Option<String> {
    if !is_on(s) {
        return None;
    }
    if s.supports_transport_selector() && s.active_transport() == Some("cloudflare") {
        let tunnel = s.tunnel.as_ref()?;
        if tunnel.state != "ready" {
            return None;
        }
        let url = tunnel.url.as_deref().map(str::trim)?;
        if url.is_empty() || is_loopback_host(url) {
            return None;
        }
        return Some(format!("Reachable at {url}"));
    }
    if let Some(a) = s.remote_address() {
        if is_loopback_host(a) {
            return None;
        }
        return Some(if a.starts_with("https://") {
            format!("Reachable at {a}")
        } else if a.contains(':') {
            format!("Reachable at http://[{a}]:{}", s.port)
        } else {
            format!("Reachable at http://{a}:{}", s.port)
        });
    }
    if s.supports_transport_selector() && s.active_transport() == Some("custom") {
        return None;
    }
    s.tailscale_ip
        .as_deref()
        .filter(|ip| !ip.is_empty() && !is_loopback_host(ip))
        .map(|ip| format!("Reachable via Tailscale \u{b7} {ip}:{}", s.port))
}

/// Whether remote access is shown as on: enabled by tillr, or served by an external service.
pub fn is_on(s: &RemoteAccessStatus) -> bool {
    s.enabled || (s.service == ServiceState::External && pairing_visible(s))
}

/// Description of the current state, including why the toggle is disabled.
#[cfg(test)]
pub fn summary_text(s: &RemoteAccessStatus) -> String {
    summary_text_for(s, None)
}

/// Description of the current state for the effective transport.
pub fn summary_text_for(s: &RemoteAccessStatus, selected_transport: Option<&str>) -> String {
    if let Some(reason) = disabled_reason_for(s, selected_transport) {
        return match reason {
            "Managed externally" => {
                "A tillr-daemon.service (or legacy helm-daemon.service) not created by tillr is installed; it is left untouched."
                    .to_string()
            }
            other => format!("{other}. This computer only."),
        };
    }
    if s.supports_transport_selector() {
        match effective_transport(selected_transport, s) {
            "cloudflare" => return CLOUDFLARE_BETA_NOTE.to_string(),
            "custom" if s.remote_address().is_none() => {
                return if s.enabled {
                    "Enter a custom address and save it to connect.".to_string()
                } else {
                    "This computer only. Enter a custom address and save it.".to_string()
                };
            }
            _ => {}
        }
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
#[cfg(test)]
pub fn header_lines(s: &RemoteAccessStatus, remote_managed: bool) -> Vec<String> {
    header_lines_for(s, None, remote_managed)
}

/// Lines shown under the title, top to bottom, accounting for a local pending transport selection.
pub fn header_lines_for(
    s: &RemoteAccessStatus,
    selected_transport: Option<&str>,
    remote_managed: bool,
) -> Vec<String> {
    if s.supports_transport_selector() && effective_transport(selected_transport, s) == "cloudflare"
    {
        let mut lines = Vec::new();
        if remote_managed {
            lines.push("Managed on the remote machine".to_string());
        } else if s.service == ServiceState::External {
            lines.push(
                "A tillr-daemon.service (or legacy helm-daemon.service) not created by tillr is installed; it is left untouched."
                    .to_string(),
            );
        }
        let panel = tunnel_panel(s, selected_transport);
        if matches!(
            panel,
            TunnelPanel::Hidden
                | TunnelPanel::NeedsDownload { .. }
                | TunnelPanel::Downloading { .. }
        ) {
            lines.push(CLOUDFLARE_BETA_NOTE.to_string());
        }
        return lines;
    }
    let mut lines: Vec<String> = if remote_managed {
        let note = "Managed on the remote machine".to_string();
        address_text(s).into_iter().chain([note]).collect()
    } else if s.service == ServiceState::External {
        address_text(s)
            .into_iter()
            .chain([summary_text_for(s, selected_transport)])
            .collect()
    } else {
        vec![summary_text_for(s, selected_transport)]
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

/// Pairing visibility gated for the effective transport (for Cloudflare, only when remote access
/// is on and the tunnel is `ready` with a non-loopback URL).
pub fn pairing_visible_for(s: &RemoteAccessStatus, selected_transport: Option<&str>) -> bool {
    if !pairing_visible(s) {
        return false;
    }
    if !s.supports_transport_selector() {
        return true;
    }
    if effective_transport(selected_transport, s) == "cloudflare" {
        return is_on(s)
            && s.active_transport() == Some("cloudflare")
            && s.tunnel.as_ref().is_some_and(|t| t.state == "ready")
            && s.tunnel
                .as_ref()
                .and_then(|t| t.url.as_deref())
                .is_some_and(|u| !u.trim().is_empty() && !is_loopback_host(u));
    }
    true
}

/// Fallback download link shown when no local APK is available on this PC.
pub const APK_FALLBACK_URL: &str = "https://github.com/frr0/tillr/releases/latest";

/// Android APK download link to display in the Remote Access settings card.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ApkLink {
    pub url: String,
    pub is_fallback: bool,
}

pub fn apk_line(s: &RemoteAccessStatus) -> Option<ApkLink> {
    if !pairing_visible(s) {
        return None;
    }
    if s.apk_available
        && let Some(url) = s.apk_url.as_deref()
        && !url.trim().is_empty()
        && !is_loopback_host(url)
    {
        return Some(ApkLink {
            url: url.trim().to_string(),
            is_fallback: false,
        });
    }
    Some(ApkLink {
        url: APK_FALLBACK_URL.to_string(),
        is_fallback: true,
    })
}

pub fn apk_line_for(s: &RemoteAccessStatus, selected_transport: Option<&str>) -> Option<ApkLink> {
    if !pairing_visible_for(s, selected_transport) {
        return None;
    }
    apk_line(s)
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

/// Human message for a failed remote access or tunnel request.
pub fn error_message(code: Option<&str>, fallback: &str) -> String {
    match code {
        Some("unsupported-platform") => "Unsupported on this OS".to_string(),
        Some("tailscale-not-detected") => "Tailscale not detected".to_string(),
        Some("managed-externally") => {
            "Managed externally: the existing service is not touched".to_string()
        }
        Some("busy") => "Another change is in progress, try again in a few seconds".to_string(),
        Some("tunnel-not-installed") if fallback.trim().is_empty() => {
            "Install cloudflared first.".to_string()
        }
        Some("tunnel-not-selected") if fallback.trim().is_empty() => {
            "Turn on remote access with the Cloudflare tunnel first.".to_string()
        }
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
            Some(ApkLink {
                url: APK_FALLBACK_URL.to_string(),
                is_fallback: true,
            })
        );
        s.apk_available = true;
        assert_eq!(
            apk_line(&s),
            Some(ApkLink {
                url: "http://a/api/apk".to_string(),
                is_fallback: false,
            })
        );
        s.apk_url = None;
        assert_eq!(
            apk_line(&s),
            Some(ApkLink {
                url: APK_FALLBACK_URL.to_string(),
                is_fallback: true,
            })
        );
        for bad in [
            "",
            "   ",
            "http://127.0.0.1:4123/api/apk",
            "https://localhost/api/apk",
            "http://[::1]:4123/api/apk",
        ] {
            s.apk_url = Some(bad.to_string());
            assert_eq!(
                apk_line(&s),
                Some(ApkLink {
                    url: APK_FALLBACK_URL.to_string(),
                    is_fallback: true,
                }),
                "{bad}"
            );
        }
        s.apk_url = Some("  http://a/api/apk  ".to_string());
        assert_eq!(
            apk_line(&s),
            Some(ApkLink {
                url: "http://a/api/apk".to_string(),
                is_fallback: false,
            })
        );
        s.apk_url = Some("http://a/api/apk".to_string());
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
        assert_eq!(
            error_message(Some("tunnel-not-installed"), ""),
            "Install cloudflared first."
        );
        assert_eq!(
            error_message(Some("tunnel-not-installed"), "Server msg"),
            "Server msg"
        );
        assert_eq!(
            error_message(Some("tunnel-not-selected"), ""),
            "Turn on remote access with the Cloudflare tunnel first."
        );
        assert_eq!(
            error_message(
                Some("weak-token"),
                "Use an auth token of at least 32 characters."
            ),
            "Use an auth token of at least 32 characters."
        );
        assert_eq!(error_message(None, "boom"), "boom");
    }

    #[test]
    fn old_daemon_and_unknown_transport_or_tunnel_state() {
        let old = status(
            r#"{"supported":true,"service":"inactive","enabled":false,"port":7777,"address":null}"#,
        );
        assert!(!old.supports_transport_selector());
        assert_eq!(old.transport, None);
        assert_eq!(old.tunnel, None);
        assert!(show_address_field(&old, None));
        assert_eq!(tunnel_panel(&old, None), TunnelPanel::Hidden);

        let unknown = status(
            r#"{"supported":true,"enabled":false,"transport":"wireguard",
            "tunnel":{"state":"future_state","url":null,"downloadBytes":0,"downloadedBytes":0}}"#,
        );
        assert!(unknown.supports_transport_selector());
        assert_eq!(unknown.active_transport(), Some("wireguard"));
        assert_eq!(unknown.tunnel.as_ref().unwrap().state, "future_state");
        assert!(cloudflare_option_enabled(&unknown));
        assert_eq!(
            tunnel_panel(&unknown, Some("cloudflare")),
            TunnelPanel::Hidden
        );
    }

    #[test]
    fn transport_selector_decisions() {
        let mut s = status(
            r#"{"supported":true,"enabled":false,"address":null,"transport":"tailscale",
            "tunnel":{"state":"not_installed","url":null,"downloadBytes":40000000,"downloadedBytes":0}}"#,
        );
        // Custom without saved address stays local.
        assert_eq!(
            select_transport_action("custom", &s),
            TransportAction::SelectLocal
        );
        assert!(show_address_field(&s, Some("custom")));
        assert!(!show_address_field(&s, Some("tailscale")));
        assert!(!show_address_field(&s, Some("cloudflare")));
        // Custom with saved address sends transport change.
        s.address = Some(Some("https://a.example".into()));
        assert_eq!(
            select_transport_action("custom", &s),
            TransportAction::SendTransport("custom")
        );
        // Tailscale always sends.
        assert_eq!(
            select_transport_action("tailscale", &s),
            TransportAction::SendTransport("tailscale")
        );
        // Cloudflare when not_installed or downloading stays local.
        assert_eq!(
            select_transport_action("cloudflare", &s),
            TransportAction::SelectLocal
        );
        s.tunnel.as_mut().unwrap().state = "downloading".into();
        assert_eq!(
            select_transport_action("cloudflare", &s),
            TransportAction::SelectLocal
        );
        // Cloudflare when installed sends transport change.
        s.tunnel.as_mut().unwrap().state = "stopped".into();
        assert_eq!(
            select_transport_action("cloudflare", &s),
            TransportAction::SendTransport("cloudflare")
        );
        // Unsupported disables Cloudflare unless it is already active.
        s.tunnel.as_mut().unwrap().state = "unsupported".into();
        assert!(!cloudflare_option_enabled(&s));
        s.transport = Some("cloudflare".into());
        assert!(cloudflare_option_enabled(&s));
    }

    #[test]
    fn tailscale_does_not_block_cloudflare_or_custom() {
        let cf = status(
            r#"{"supported":true,"service":"inactive","enabled":false,"tailscaleIp":null,
            "address":null,"transport":"cloudflare",
            "tunnel":{"state":"stopped","url":null,"downloadBytes":40000000,"downloadedBytes":0}}"#,
        );
        assert_eq!(disabled_reason_for(&cf, None), None);
        assert_eq!(header_lines_for(&cf, None, false), [CLOUDFLARE_BETA_NOTE]);

        let custom = status(
            r#"{"supported":true,"service":"inactive","enabled":false,"tailscaleIp":null,
            "address":"https://a.example","transport":"custom",
            "tunnel":{"state":"not_installed","url":null,"downloadBytes":40000000,"downloadedBytes":0}}"#,
        );
        assert_eq!(disabled_reason_for(&custom, None), None);

        // Unsaved local selections block enabling while off, with transport-specific reasons.
        let mut ts = status(
            r#"{"supported":true,"service":"inactive","enabled":false,"tailscaleIp":null,
            "address":null,"transport":"tailscale",
            "tunnel":{"state":"not_installed","url":null,"downloadBytes":40000000,"downloadedBytes":0}}"#,
        );
        assert_eq!(
            disabled_reason_for(&ts, None),
            Some("Tailscale not detected")
        );
        assert_eq!(
            disabled_reason_for(&ts, Some("cloudflare")),
            Some("Install cloudflared first")
        );
        ts.tunnel.as_mut().unwrap().state = "downloading".into();
        assert_eq!(
            disabled_reason_for(&ts, Some("cloudflare")),
            Some("Waiting for cloudflared download")
        );
        ts.tunnel.as_mut().unwrap().state = "unsupported".into();
        assert_eq!(
            disabled_reason_for(&ts, Some("cloudflare")),
            Some("Quick tunnels are not supported on this platform")
        );
        assert_eq!(
            disabled_reason_for(&ts, Some("custom")),
            Some("Save a custom address first")
        );
        assert_eq!(
            header_lines_for(&ts, Some("cloudflare"), false),
            [CLOUDFLARE_BETA_NOTE]
        );

        // Turning off when already on must always remain allowed.
        ts.enabled = true;
        assert_eq!(disabled_reason_for(&ts, Some("cloudflare")), None);
        assert_eq!(disabled_reason_for(&ts, Some("custom")), None);
    }

    #[test]
    fn tunnel_states_on_and_off() {
        let base = |enabled: bool, state: &str, url: Option<&str>, err: Option<&str>| {
            let mut s = status(
                r#"{"supported":true,"service":"active","localOnly":false,"pairingUri":"tillr://p",
                "apkUrl":"https://abc.trycloudflare.com/api/apk","apkAvailable":true,
                "transport":"cloudflare",
                "tunnel":{"state":"stopped","url":null,"downloadBytes":40000000,"downloadedBytes":10000000}}"#,
            );
            s.enabled = enabled;
            let t = s.tunnel.as_mut().unwrap();
            t.state = state.into();
            t.url = url.map(str::to_string);
            t.error = err.map(str::to_string);
            s
        };

        // Download UI shows even when remote access is off.
        let s = base(false, "not_installed", None, Some("network down"));
        assert_eq!(
            tunnel_panel(&s, None),
            TunnelPanel::NeedsDownload {
                download_bytes: 40_000_000,
                error: Some("network down".into()),
            }
        );
        assert!(!pairing_visible_for(&s, None));
        assert_eq!(apk_line_for(&s, None), None);
        assert_eq!(download_button_label(40_000_000), "Download (40 MB)");
        assert_eq!(download_button_label(0), "Download");

        let s = base(false, "downloading", None, None);
        assert_eq!(
            tunnel_panel(&s, None),
            TunnelPanel::Downloading {
                downloaded_bytes: 10_000_000,
                download_bytes: 40_000_000,
            }
        );
        assert_eq!(
            download_progress_text(10_000_000, 40_000_000),
            "Downloading cloudflared… 10 MB / 40 MB (25%)"
        );

        // Remote access off: no active tunnel state lines and no QR.
        for state in ["stopped", "starting", "publishing", "failed", "ready"] {
            let s = base(
                false,
                state,
                Some("https://abc-def.trycloudflare.com"),
                Some("boom"),
            );
            assert_eq!(tunnel_panel(&s, None), TunnelPanel::Hidden);
            assert!(!pairing_visible_for(&s, None));
            assert_eq!(header_lines_for(&s, None, false), [CLOUDFLARE_BETA_NOTE]);
        }

        // Remote access on: each active state.
        let s = base(true, "starting", None, None);
        assert_eq!(tunnel_panel(&s, None), TunnelPanel::Starting);
        assert!(!pairing_visible_for(&s, None));

        let s = base(true, "publishing", None, None);
        assert_eq!(tunnel_panel(&s, None), TunnelPanel::Publishing);
        assert!(!pairing_visible_for(&s, None));
        assert_eq!(apk_line_for(&s, None), None);

        let s = base(true, "failed", None, Some("connection reset"));
        assert_eq!(
            tunnel_panel(&s, None),
            TunnelPanel::Failed {
                error: "connection reset".into()
            }
        );
        assert!(!pairing_visible_for(&s, None));

        let s = base(
            true,
            "ready",
            Some("https://abc-def.trycloudflare.com"),
            None,
        );
        assert_eq!(
            tunnel_panel(&s, None),
            TunnelPanel::Ready {
                url: "https://abc-def.trycloudflare.com".into()
            }
        );
        assert_eq!(
            address_text(&s).as_deref(),
            Some("Reachable at https://abc-def.trycloudflare.com")
        );
        assert!(pairing_visible_for(&s, None));
        assert_eq!(
            apk_line_for(&s, None),
            Some(ApkLink {
                url: "https://abc.trycloudflare.com/api/apk".into(),
                is_fallback: false,
            })
        );
        assert!(header_lines_for(&s, None, false).is_empty());
    }

    #[test]
    fn pending_cloudflare_activation_fires_once_and_never_loops() {
        let mut ui = RemoteAccessUi::default();
        let make = |transport: &str, state: &str, err: Option<&str>| {
            let mut s = status(
                r#"{"supported":true,"enabled":false,"address":null,
                "tunnel":{"state":"not_installed","url":null,"downloadBytes":40000000,"downloadedBytes":0}}"#,
            );
            s.transport = Some(transport.into());
            let t = s.tunnel.as_mut().unwrap();
            t.state = state.into();
            t.error = err.map(str::to_string);
            s
        };

        assert!(!ui.set_status(make("tailscale", "not_installed", None)));
        ui.selected_transport = Some("cloudflare".into());
        ui.pending_cloudflare_activation = true;
        // Start downloading: stays armed.
        assert!(!ui.set_status(make("tailscale", "downloading", None)));
        assert!(ui.pending_cloudflare_activation);
        // Download completes: activates once and disarms.
        assert!(ui.set_status(make("tailscale", "stopped", None)));
        assert!(!ui.pending_cloudflare_activation);
        // Subsequent status polls never re-trigger.
        assert!(!ui.set_status(make("tailscale", "stopped", None)));

        // Failure disarms without activating or looping.
        ui.pending_cloudflare_activation = true;
        assert!(!ui.set_status(make("tailscale", "downloading", None)));
        assert!(!ui.set_status(make("tailscale", "not_installed", Some("download failed"))));
        assert!(!ui.pending_cloudflare_activation);
        assert!(!ui.set_status(make("tailscale", "stopped", None)));

        // Cancel disarms via apply_tunnel_status.
        ui.pending_cloudflare_activation = true;
        assert!(!ui.apply_tunnel_status(
            "cancel",
            TunnelStatus {
                state: "not_installed".into(),
                ..Default::default()
            }
        ));
        assert!(!ui.pending_cloudflare_activation);

        // Switching away disarms.
        ui.selected_transport = Some("tailscale".into());
        ui.pending_cloudflare_activation = true;
        assert!(!ui.set_status(make("tailscale", "downloading", None)));
        assert!(!ui.pending_cloudflare_activation);

        // Settled cloudflare tunnel (not downloading/not_installed) clears stale local selection
        // when activation is not pending.
        ui.selected_transport = Some("cloudflare".into());
        ui.pending_cloudflare_activation = false;
        assert!(!ui.set_status(make("tailscale", "stopped", None)));
        assert_eq!(ui.selected_transport, None);

        // Saved custom address clears stale local custom selection.
        ui.selected_transport = Some("custom".into());
        let mut with_addr = make("tailscale", "not_installed", None);
        with_addr.address = Some(Some("https://saved.example".into()));
        assert!(!ui.set_status(with_addr));
        assert_eq!(ui.selected_transport, None);
    }

    #[test]
    fn loopback_hosts_are_never_shown_as_reachable() {
        for h in [
            "127.0.0.1",
            "127.0.1.1:7777",
            "http://127.0.0.1:7777",
            "https://localhost",
            "localhost",
            "sub.localhost",
            "APP.LOCALHOST.:8080",
            "http://a.b.localhost",
            "::1",
            "http://[::1]:7777",
        ] {
            assert!(is_loopback_host(h), "expected loopback for {h}");
        }
        assert!(!is_loopback_host("notlocalhost"));
        assert!(!is_loopback_host("https://abc-def.trycloudflare.com"));
        assert!(!is_loopback_host("100.64.1.2"));

        let s = status(
            r#"{"supported":true,"enabled":true,"port":7777,"host":"127.0.0.1",
            "transport":"cloudflare","localOnly":false,"pairingUri":"tillr://p",
            "tunnel":{"state":"ready","url":"https://127.0.0.1:7777","downloadBytes":0,"downloadedBytes":0}}"#,
        );
        assert_eq!(address_text(&s), None);
        assert_eq!(tunnel_panel(&s, None), TunnelPanel::Hidden);
        assert!(!pairing_visible_for(&s, None));

        let custom_loopback = status(
            r#"{"supported":true,"enabled":true,"port":7777,"address":"127.0.0.1",
            "tailscaleIp":"100.64.1.2","transport":"custom",
            "tunnel":{"state":"not_installed","url":null,"downloadBytes":0,"downloadedBytes":0}}"#,
        );
        assert_eq!(address_text(&custom_loopback), None);
    }

    #[test]
    fn polling_predicate() {
        let with_state = |state: &str| {
            let mut s = status(
                r#"{"supported":true,"transport":"cloudflare","tunnel":{"state":"stopped","downloadBytes":0,"downloadedBytes":0}}"#,
            );
            s.tunnel.as_mut().unwrap().state = state.into();
            s
        };
        assert!(!should_poll(false, Some(&with_state("downloading"))));
        assert!(!should_poll(true, None));
        for active in ["downloading", "starting", "publishing"] {
            assert!(should_poll(true, Some(&with_state(active))));
        }
        for idle in ["unsupported", "not_installed", "stopped", "ready", "failed"] {
            assert!(!should_poll(true, Some(&with_state(idle))));
        }
    }
}
