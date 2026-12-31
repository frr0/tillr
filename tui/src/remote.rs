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
    toggle_state_for(s, s.transport.as_deref().unwrap_or("tailscale"))
}

pub fn toggle_state_for(s: &RemoteAccessStatus, selected: &str) -> ToggleState {
    if !s.supported {
        return ToggleState::Blocked("Unsupported on this OS");
    }
    if s.service == "external" {
        return ToggleState::Blocked("Managed externally (read-only)");
    }
    if !s.enabled {
        match selected {
            "cloudflare" => {
                if s.tunnel.as_ref().is_some_and(|t| t.state == "unsupported") {
                    return ToggleState::Blocked("Unsupported on this OS");
                }
                if s.tunnel
                    .as_ref()
                    .is_some_and(|t| matches!(t.state.as_str(), "not_installed" | "downloading"))
                {
                    return ToggleState::Blocked("Install cloudflared first");
                }
            }
            "custom" => {
                if !matches!(s.address, Some(Some(_))) {
                    return ToggleState::Blocked("Save a custom address first");
                }
            }
            _ => {
                if s.tailscale_ip.is_none() && !matches!(s.address, Some(Some(_))) {
                    return ToggleState::Blocked("Tailscale not detected");
                }
            }
        }
    }
    if s.enabled {
        ToggleState::On
    } else {
        ToggleState::Off
    }
}

/// Supported remote access transports in selector display order.
pub const TRANSPORTS: [&str; 3] = ["tailscale", "cloudflare", "custom"];

/// True when the daemon exposes both `transport` and `tunnel`.
pub fn supports_transports(s: &RemoteAccessStatus) -> bool {
    s.transport.is_some() && s.tunnel.is_some()
}

pub fn transport_label(transport: &str) -> &str {
    match transport {
        "tailscale" => "Tailscale",
        "cloudflare" => "Cloudflare (beta)",
        "custom" => "Custom address",
        other => other,
    }
}

/// Cloudflare is selectable unless the tunnel is `unsupported` (still shown when currently active).
pub fn cloudflare_selectable(s: &RemoteAccessStatus) -> bool {
    let unsupported = s.tunnel.as_ref().is_some_and(|t| t.state == "unsupported");
    !unsupported || s.transport.as_deref() == Some("cloudflare")
}

/// Effective transport shown in the selector.
pub fn effective_transport<'a>(s: &'a RemoteAccessStatus, selected: Option<&'a str>) -> &'a str {
    if !supports_transports(s) {
        return "tailscale";
    }
    selected.or(s.transport.as_deref()).unwrap_or("tailscale")
}

/// Next/previous selectable transport when cycling with Left/Right/Tab.
pub fn next_transport(s: &RemoteAccessStatus, current: &str, forward: bool) -> &'static str {
    let available: Vec<&'static str> = TRANSPORTS
        .into_iter()
        .filter(|t| *t != "cloudflare" || cloudflare_selectable(s))
        .collect();
    if available.is_empty() {
        return "tailscale";
    }
    let idx = available.iter().position(|t| *t == current);
    match idx {
        Some(i) if forward => available[(i + 1) % available.len()],
        Some(i) => available[(i + available.len() - 1) % available.len()],
        None if forward => available[0],
        None => available[available.len() - 1],
    }
}

/// What selecting a transport option should do.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TransportDecision {
    /// Send `POST /api/remote-access {"transport": target}`.
    Send(&'static str),
    /// Keep `"custom"` selected locally and open the address editor until saved.
    LocalCustomPrompt,
    /// Keep `"cloudflare"` selected locally; arm auto-activation when already downloading.
    LocalCloudflarePending { arm_activation: bool },
    /// Selection is not allowed (e.g. unsupported platform).
    Ignore,
}

pub fn select_transport_decision(s: &RemoteAccessStatus, target: &str) -> TransportDecision {
    match target {
        "tailscale" => TransportDecision::Send("tailscale"),
        "custom" => {
            if matches!(s.address, Some(Some(_))) {
                TransportDecision::Send("custom")
            } else {
                TransportDecision::LocalCustomPrompt
            }
        }
        "cloudflare" => {
            if !cloudflare_selectable(s) {
                return TransportDecision::Ignore;
            }
            match s.tunnel.as_ref().map(|t| t.state.as_str()) {
                Some("not_installed") => TransportDecision::LocalCloudflarePending {
                    arm_activation: false,
                },
                Some("downloading") => TransportDecision::LocalCloudflarePending {
                    arm_activation: true,
                },
                _ => TransportDecision::Send("cloudflare"),
            }
        }
        _ => TransportDecision::Ignore,
    }
}

/// Action to take for a pending Cloudflare activation when a new status arrives.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DownloadTransition {
    None,
    /// Download finished while Cloudflare is still selected: disarm and activate once.
    ActivateCloudflare,
    /// Download failed, was cancelled, or user switched away: disarm without looping.
    Disarm,
}

pub fn download_transition(
    prev_tunnel_state: Option<&str>,
    next: &RemoteAccessStatus,
    selected: &str,
    pending_activation: bool,
) -> DownloadTransition {
    if !pending_activation {
        return DownloadTransition::None;
    }
    if selected != "cloudflare" {
        return DownloadTransition::Disarm;
    }
    let Some(tunnel) = &next.tunnel else {
        return DownloadTransition::Disarm;
    };
    match tunnel.state.as_str() {
        "downloading" => DownloadTransition::None,
        "stopped" | "starting" | "publishing" | "ready" => {
            if matches!(prev_tunnel_state, Some("downloading" | "not_installed"))
                && next.transport.as_deref() != Some("cloudflare")
            {
                DownloadTransition::ActivateCloudflare
            } else {
                DownloadTransition::Disarm
            }
        }
        _ => DownloadTransition::Disarm,
    }
}

/// True only while the modal is open and the tunnel is in a transient state.
pub fn should_poll(modal_open: bool, s: Option<&RemoteAccessStatus>) -> bool {
    if !modal_open {
        return false;
    }
    matches!(
        s.and_then(|s| s.tunnel.as_ref()).map(|t| t.state.as_str()),
        Some("downloading" | "starting" | "publishing")
    )
}

fn url_host(url: &str) -> Option<&str> {
    let rest = url.split_once("://").map(|(_, r)| r)?;
    let authority = rest.split(['/', '?', '#']).next()?;
    let host_port = authority.rsplit_once('@').map_or(authority, |(_, h)| h);
    if let Some(ipv6) = host_port.strip_prefix('[') {
        ipv6.split_once(']').map(|(h, _)| h)
    } else {
        Some(host_port.split_once(':').map_or(host_port, |(h, _)| h))
    }
}

/// True when `host` refers to loopback (`127.x.x.x`, `::1`, `localhost`, `*.localhost`).
pub fn is_loopback_host(host: &str) -> bool {
    let bare = host
        .trim()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .trim_end_matches('.')
        .to_ascii_lowercase();
    if bare == "localhost" || bare.ends_with(".localhost") {
        return true;
    }
    bare.parse::<std::net::IpAddr>()
        .is_ok_and(|ip| ip.is_loopback())
}

/// Returns `Some(url)` only when its host is not loopback.
pub fn non_loopback_url(url: &str) -> Option<&str> {
    let host = url_host(url)?;
    (!is_loopback_host(host)).then_some(url)
}

/// Formats a byte count in decimal megabytes (e.g. `40 MB`, `4.2 MB`).
pub fn format_mb(bytes: u64) -> String {
    let mb = bytes as f64 / 1_000_000.0;
    if mb >= 10.0 || mb == 0.0 {
        format!("{:.0} MB", mb.round())
    } else {
        format!("{mb:.1} MB")
    }
}

/// Transport radio selector line.
pub fn selector_line(s: &RemoteAccessStatus, selected: &str) -> String {
    let mut parts = Vec::new();
    for t in TRANSPORTS {
        if t == "cloudflare" && !cloudflare_selectable(s) {
            continue;
        }
        let mark = if selected == t { "•" } else { " " };
        parts.push(format!("({mark}) {}", transport_label(t)));
    }
    format!("Connect via   {}", parts.join("  "))
}

/// Short value shown next to the settings row.
pub fn row_value(s: Option<&RemoteAccessStatus>) -> String {
    row_value_for(s, None)
}

/// Short value for the settings row or modal header, respecting a local transport selection.
pub fn row_value_for(s: Option<&RemoteAccessStatus>, selected: Option<&str>) -> String {
    let Some(s) = s else {
        return "...".to_string();
    };
    let sel = effective_transport(s, selected);
    match toggle_state_for(s, sel) {
        ToggleState::On => "ON".to_string(),
        ToggleState::Off => "OFF".to_string(),
        ToggleState::Blocked(_) if s.enabled => "ON".to_string(),
        ToggleState::Blocked(why) => why.split(" (").next().unwrap_or(why).to_string(),
    }
}

/// Human message for a `POST /api/remote-access` (or tunnel) error code.
pub fn code_message(code: Option<&str>, fallback: &str) -> String {
    match code {
        Some("unsupported-platform") => "Unsupported on this OS".to_string(),
        Some("tailscale-not-detected") => "Tailscale not detected".to_string(),
        Some("managed-externally") => "Managed externally (read-only)".to_string(),
        Some("busy") => "Daemon is busy, try again in a moment".to_string(),
        Some("tunnel-not-installed") => {
            if fallback.is_empty() {
                "Install cloudflared first.".to_string()
            } else {
                fallback.to_string()
            }
        }
        Some("tunnel-not-selected") => {
            if fallback.is_empty() {
                "Turn on remote access with the Cloudflare tunnel first.".to_string()
            } else {
                fallback.to_string()
            }
        }
        Some("weak-token") => fallback.to_string(),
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
const APK_FALLBACK_URL: &str = "https://github.com/frr0/tillr/releases/latest";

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

/// Single source of truth for the APK URL shown in the pairing section and copied with `a`.
fn display_apk_url(s: &RemoteAccessStatus) -> &str {
    if s.apk_available
        && let Some(u) = s.apk_url.as_deref().and_then(non_loopback_url)
    {
        return u;
    }
    APK_FALLBACK_URL
}

fn push_pairing_section(
    out: &mut Vec<(Tone, String)>,
    s: &RemoteAccessStatus,
    width: usize,
    height: usize,
) {
    // The QR goes after the warning and address rows, before the URI.
    let at = out.len();
    let pairing_uri = s.pairing_uri.as_deref().and_then(non_loopback_url);
    let pairing_filtered = s.pairing_uri.is_some() && pairing_uri.is_none();
    match pairing_uri {
        Some(u) => out.push((Tone::Normal, format!("Pair URI: {u}"))),
        None => out.push((Tone::Dim, "Pair URI: not available".to_string())),
    }
    out.push((Tone::Normal, format!("APK:      {}", display_apk_url(s))));
    if !pairing_filtered && let Some(qr) = s.qr_text.as_deref().filter(|q| !q.trim().is_empty()) {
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
}

/// Body of the detail popup (everything below the toggle line). `height` is the total rows
/// available to the whole modal; the QR is dropped when it would push the footer out.
#[cfg(test)]
pub fn body_lines(s: &RemoteAccessStatus, width: usize, height: usize) -> Vec<(Tone, String)> {
    body_lines_for(s, effective_transport(s, None), width, height)
}

/// Same as `body_lines`, using `selected` for the local transport selector state.
pub fn body_lines_for(
    s: &RemoteAccessStatus,
    selected: &str,
    width: usize,
    height: usize,
) -> Vec<(Tone, String)> {
    let mut out = Vec::new();
    if !supports_transports(s) {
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
        push_pairing_section(&mut out, s, width, height);
        return out;
    }

    out.push((Tone::Normal, selector_line(s, selected)));
    if !s.supported {
        out.push((Tone::Warn, "Unsupported on this OS".to_string()));
    } else if s.service == "external" {
        out.push((Tone::Warn, "Managed externally (read-only)".to_string()));
    } else if selected == "tailscale"
        && !s.enabled
        && s.tailscale_ip.is_none()
        && !matches!(s.address, Some(Some(_)))
    {
        out.push((Tone::Warn, "Tailscale not detected".to_string()));
    }

    match selected {
        "cloudflare" => {
            let Some(tunnel) = &s.tunnel else {
                return out;
            };
            let active = s.enabled && s.transport.as_deref() == Some("cloudflare");
            let state = tunnel.state.as_str();
            match state {
                "unsupported" => {
                    out.push((
                        Tone::Warn,
                        "Quick tunnels are not supported on this platform.".to_string(),
                    ));
                }
                "not_installed" => {
                    if let Some(err) = tunnel.error.as_deref().filter(|e| !e.is_empty()) {
                        out.push((Tone::Warn, format!("Download failed: {err}")));
                    }
                    let dl = if tunnel.download_bytes > 0 {
                        format!("Download ({})", format_mb(tunnel.download_bytes))
                    } else {
                        "Download".to_string()
                    };
                    out.push((Tone::Normal, format!("cloudflared is required.   [d {dl}]")));
                    if !active {
                        out.push((
                            Tone::Dim,
                            "Beta: a new address can take up to 20 minutes to work.".to_string(),
                        ));
                    }
                }
                "downloading" => {
                    let progress = if let Some(pct) = tunnel
                        .downloaded_bytes
                        .saturating_mul(100)
                        .checked_div(tunnel.download_bytes)
                    {
                        let pct = pct.min(100);
                        format!(
                            "Downloading cloudflared… {} / {} ({pct}%)   [c Cancel]",
                            format_mb(tunnel.downloaded_bytes),
                            format_mb(tunnel.download_bytes)
                        )
                    } else {
                        format!(
                            "Downloading cloudflared… {}   [c Cancel]",
                            format_mb(tunnel.downloaded_bytes)
                        )
                    };
                    out.push((Tone::Dim, progress));
                    if !active {
                        out.push((
                            Tone::Dim,
                            "Beta: a new address can take up to 20 minutes to work.".to_string(),
                        ));
                    }
                }
                _ if !active => {
                    out.push((
                        Tone::Dim,
                        "Beta: a new address can take up to 20 minutes to work.".to_string(),
                    ));
                }
                "starting" => {
                    out.push((Tone::Dim, "Starting tunnel…".to_string()));
                }
                "stopped" => {
                    out.push((Tone::Warn, "Tunnel stopped.".to_string()));
                }
                "publishing" => {
                    out.push((
                        Tone::Dim,
                        "Waiting for Cloudflare to publish the address. A new address can take up to 20 minutes.".to_string(),
                    ));
                }
                "failed" => {
                    let err = tunnel
                        .error
                        .as_deref()
                        .filter(|e| !e.is_empty())
                        .unwrap_or("unknown error");
                    out.push((Tone::Warn, format!("Tunnel failed: {err}")));
                }
                "ready" => {
                    if let Some(url) = tunnel.url.as_deref().and_then(non_loopback_url) {
                        out.push((Tone::Normal, format!("● Reachable at {url}")));
                        out.push((
                            Tone::Warn,
                            "Temporary address: if it changes, pair your phone again.".to_string(),
                        ));
                        out.push((
                            Tone::Warn,
                            "Traffic passes through Cloudflare, which terminates TLS.".to_string(),
                        ));
                        push_pairing_section(&mut out, s, width, height);
                    } else {
                        out.push((Tone::Dim, "Waiting for tunnel address…".to_string()));
                    }
                }
                other => {
                    out.push((Tone::Dim, format!("Tunnel state: {other}")));
                }
            }
        }
        "custom" => {
            let value = s
                .address
                .as_ref()
                .and_then(|a| a.as_deref())
                .unwrap_or("(not set)");
            out.push((Tone::Normal, address_row(value, width)));
            let has_address = matches!(s.address, Some(Some(_)));
            if !has_address {
                out.push((
                    Tone::Dim,
                    "Save a custom address to switch to it.".to_string(),
                ));
                return out;
            }
            if !shows_pairing(s) {
                if s.supported && s.service != "external" {
                    out.push((
                        Tone::Dim,
                        "Local only (127.0.0.1). Enable to use the Android app.".to_string(),
                    ));
                }
                let https = matches!(&s.address, Some(Some(a)) if a.starts_with("https://"));
                if !s.enabled && https {
                    out.push((
                        Tone::Dim,
                        "A proxy or tunnel on this computer can still reach the daemon."
                            .to_string(),
                    ));
                }
                return out;
            }
            push_pairing_section(&mut out, s, width, height);
        }
        _ => {
            let is_blocked = !toggle_state_for(s, selected).can_toggle();
            if !shows_pairing(s) {
                if !is_blocked {
                    out.push((
                        Tone::Dim,
                        "Local only (127.0.0.1). Enable to use the Android app.".to_string(),
                    ));
                }
                return out;
            }
            push_pairing_section(&mut out, s, width, height);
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
    /// Short non-error status feedback (e.g. link copied).
    pub notice: Option<String>,
    pub phase: Phase,
    /// Local transport selection while pending (custom without address, cloudflare downloading).
    pub selected_transport: Option<String>,
    /// Armed while downloading `cloudflared` so completion activates Cloudflare once.
    pub pending_cloudflare_activation: bool,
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
            notice: None,
            phase: Phase::Idle,
            selected_transport: None,
            pending_cloudflare_activation: false,
            edit: None,
            back,
        }
    }

    pub fn selected_transport(&self) -> &str {
        match &self.status {
            Some(s) => effective_transport(s, self.selected_transport.as_deref()),
            None => "tailscale",
        }
    }

    pub fn can_edit_address(&self) -> bool {
        let Some(s) = &self.status else {
            return false;
        };
        if supports_transports(s) {
            self.selected_transport() == "custom"
        } else {
            s.address.is_some()
        }
    }

    fn pairing_visible(&self) -> bool {
        let Some(s) = &self.status else {
            return false;
        };
        if !supports_transports(s) {
            return shows_pairing(s);
        }
        match self.selected_transport() {
            "cloudflare" => {
                s.enabled
                    && s.transport.as_deref() == Some("cloudflare")
                    && s.tunnel.as_ref().is_some_and(|t| {
                        t.state == "ready" && t.url.as_deref().and_then(non_loopback_url).is_some()
                    })
            }
            "custom" => matches!(s.address, Some(Some(_))) && shows_pairing(s),
            _ => shows_pairing(s),
        }
    }

    pub fn copyable_pairing_uri(&self) -> Option<&str> {
        if !self.pairing_visible() {
            return None;
        }
        self.status
            .as_ref()?
            .pairing_uri
            .as_deref()
            .and_then(non_loopback_url)
    }

    pub fn copyable_apk_url(&self) -> Option<&str> {
        if !self.pairing_visible() {
            return None;
        }
        Some(display_apk_url(self.status.as_ref()?))
    }

    /// Body rows, with the address row replaced by the editor when open.
    pub fn body(&self, width: usize, height: usize) -> Vec<(Tone, String)> {
        let Some(s) = &self.status else {
            return Vec::new();
        };
        let mut rows = body_lines_for(s, self.selected_transport(), width, height);
        if let Some(edit) = &self.edit
            && let Some(row) = rows.iter_mut().find(|r| r.1.starts_with(ADDRESS_LABEL))
        {
            row.1 = edit_row(&edit.buf, width);
        }
        rows
    }

    pub fn footer(&self) -> String {
        if self.edit.is_some() {
            if self.status.as_ref().is_some_and(supports_transports) {
                return " Enter save · Esc cancel".to_string();
            }
            return " Enter save · Esc cancel · empty uses Tailscale".to_string();
        }
        let s = self.status.as_ref();
        let selected = self.selected_transport();
        let with_transports = s.is_some_and(supports_transports);
        let mut keys = Vec::new();
        if with_transports {
            keys.push("←/→ transport");
        }
        if s.is_some_and(|s| toggle_state_for(s, selected).can_toggle()) {
            keys.push("Enter toggle");
        }
        if with_transports && selected == "cloudflare" {
            let tstate = s.and_then(|s| s.tunnel.as_ref()).map(|t| t.state.as_str());
            match tstate {
                Some("not_installed") => keys.push("d download"),
                Some("downloading") => keys.push("c cancel"),
                Some("failed" | "stopped")
                    if s.is_some_and(|s| {
                        s.enabled && s.transport.as_deref() == Some("cloudflare")
                    }) =>
                {
                    keys.push("t retry");
                }
                _ => {}
            }
        }
        if self.can_edit_address() {
            keys.push("e edit address");
        }
        if with_transports && self.copyable_pairing_uri().is_some() {
            keys.push("p copy link");
        }
        if with_transports && self.copyable_apk_url().is_some() {
            keys.push("a copy APK");
        }
        keys.extend(["r refresh", "Esc back"]);
        format!(" {}", keys.join(" · "))
    }

    /// Header line: label plus ON/OFF badge.
    pub fn toggle_line(&self) -> String {
        match &self.status {
            None => "Loading...".to_string(),
            Some(s) => format!(
                " Remote access / Android app   [{}]",
                row_value_for(Some(s), Some(self.selected_transport()))
            ),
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
            transport: None,
            tunnel: None,
        }
    }

    fn tunnel(state: &str) -> crate::protocol::TunnelStatus {
        crate::protocol::TunnelStatus {
            state: state.into(),
            url: None,
            error: None,
            download_bytes: 40_000_000,
            downloaded_bytes: 0,
        }
    }

    fn cf_status(enabled: bool, state: &str) -> RemoteAccessStatus {
        let mut s = status();
        s.enabled = enabled;
        s.local_only = !enabled;
        s.tailscale_ip = None;
        s.host = "127.0.0.1".into();
        s.transport = Some("cloudflare".into());
        s.tunnel = Some(tunnel(state));
        s.pairing_uri = None;
        s.qr_text = None;
        s.apk_url = None;
        s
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
    fn apk_display_and_copy_agree() {
        let assert_agrees = |mut s: RemoteAccessStatus, expected: &str| {
            s.transport = Some("tailscale".into());
            s.tunnel = Some(tunnel("stopped"));
            let mut m = RemoteModal::new((vec![], 0));
            m.status = Some(s.clone());
            assert_eq!(m.copyable_apk_url(), Some(expected));
            assert!(
                m.body(80, 30)
                    .iter()
                    .any(|(_, l)| l == &format!("APK:      {expected}"))
            );
            assert!(m.footer().contains("a copy APK"));
        };

        let mut s = status();
        s.apk_available = true;
        s.apk_url = None;
        assert_agrees(s.clone(), APK_FALLBACK_URL);

        for bad in [
            "http://127.0.0.1:7777/api/apk",
            "https://localhost/api/apk",
            "http://[::1]:7777/api/apk",
        ] {
            s.apk_url = Some(bad.into());
            assert_agrees(s.clone(), APK_FALLBACK_URL);
        }

        s.apk_available = false;
        s.apk_url = Some("http://100.64.1.2:7777/api/apk".into());
        assert_agrees(s, APK_FALLBACK_URL);
    }

    #[test]
    fn body_off_and_no_apk() {
        let mut s = status();
        s.apk_available = false;
        let b = body_lines(&s, 40, 30);
        assert!(
            b.iter()
                .any(|(_, l)| l == &format!("APK:      {APK_FALLBACK_URL}"))
        );
        assert!(!b.iter().any(|(_, l)| l.contains("npm run build:apk")));
        let mut m = RemoteModal::new((vec![], 0));
        m.status = Some(s.clone());
        assert_eq!(m.copyable_apk_url(), Some(APK_FALLBACK_URL));
        let mut with_t = s.clone();
        with_t.transport = Some("tailscale".into());
        with_t.tunnel = Some(tunnel("stopped"));
        m.status = Some(with_t);
        assert_eq!(m.copyable_apk_url(), Some(APK_FALLBACK_URL));
        assert!(m.footer().contains("a copy APK"));
        s.enabled = false;
        s.pairing_uri = None;
        let b = body_lines(&s, 40, 30);
        assert_eq!(b.len(), 1);
        assert!(b[0].1.starts_with("Local only (127.0.0.1)"));
        m.status = Some(s);
        assert_eq!(m.copyable_apk_url(), None);
        assert!(!m.footer().contains("a copy APK"));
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

    #[test]
    fn old_daemon_hides_selector_and_unknown_values_do_not_break() {
        let old = status();
        assert!(!supports_transports(&old));
        let lines = body_lines(&old, 70, 30);
        assert!(lines.iter().all(|(_, l)| !l.starts_with("Connect via")));

        let mut unknown = status();
        unknown.transport = Some("future-vpn".into());
        unknown.tunnel = Some(tunnel("initializing"));
        assert!(supports_transports(&unknown));
        let lines = body_lines(&unknown, 70, 30);
        assert!(lines[0].1.starts_with("Connect via"));
        assert_eq!(next_transport(&unknown, "future-vpn", true), "tailscale");
        assert_eq!(next_transport(&unknown, "future-vpn", false), "custom");

        let mut cf_unknown = cf_status(true, "initializing");
        cf_unknown.tunnel.as_mut().unwrap().state = "warming-up".into();
        let cf_lines = body_lines(&cf_unknown, 70, 30);
        assert!(cf_lines.iter().any(|(_, l)| l.contains("warming-up")));
    }

    #[test]
    fn cloudflare_states_with_remote_off_and_on() {
        // Not installed: Download with size, error when present, beta note when off.
        let mut s = cf_status(false, "not_installed");
        s.tunnel.as_mut().unwrap().error = Some("checksum failed".into());
        let lines = body_lines_for(&s, "cloudflare", 70, 30);
        assert!(
            lines
                .iter()
                .any(|(_, l)| l.contains("Download failed: checksum failed"))
        );
        assert!(
            lines
                .iter()
                .any(|(_, l)| l.contains("cloudflared is required.") && l.contains("40 MB"))
        );
        assert!(lines.iter().any(|(_, l)| l.contains("Beta: a new address")));
        assert!(lines.iter().all(|(t, _)| *t != Tone::Qr));
        assert!(lines.iter().skip(1).all(|(_, l)| !l.contains("Tailscale")));

        // Downloading: progress + cancel.
        let mut s = cf_status(false, "downloading");
        s.tunnel.as_mut().unwrap().downloaded_bytes = 20_000_000;
        let lines = body_lines_for(&s, "cloudflare", 70, 30);
        assert!(
            lines
                .iter()
                .any(|(_, l)| l.contains("20 MB / 40 MB (50%)") && l.contains("Cancel"))
        );

        // Remote off with cloudflare ready: no tunnel state lines, no QR, beta note shown.
        let mut s = cf_status(false, "ready");
        s.tunnel.as_mut().unwrap().url = Some("https://abc-def.trycloudflare.com".into());
        s.qr_text = Some("##\n##".into());
        s.pairing_uri = Some("tillr://abc-def.trycloudflare.com:443?token=x".into());
        let lines = body_lines_for(&s, "cloudflare", 70, 30);
        assert!(lines.iter().any(|(_, l)| l.contains("Beta: a new address")));
        assert!(lines.iter().all(|(_, l)| !l.contains("Reachable at")));
        assert!(lines.iter().all(|(t, _)| *t != Tone::Qr));

        // Remote on: starting / publishing / failed / ready.
        let starting = body_lines_for(&cf_status(true, "starting"), "cloudflare", 70, 30);
        assert!(starting.iter().any(|(_, l)| l == "Starting tunnel…"));

        let publishing = body_lines_for(&cf_status(true, "publishing"), "cloudflare", 70, 30);
        assert!(
            publishing
                .iter()
                .any(|(_, l)| l.contains("Waiting for Cloudflare to publish"))
        );
        assert!(publishing.iter().all(|(t, _)| *t != Tone::Qr));

        let mut failed = cf_status(true, "failed");
        failed.tunnel.as_mut().unwrap().error = Some("edge timeout".into());
        let lines = body_lines_for(&failed, "cloudflare", 70, 30);
        assert!(
            lines
                .iter()
                .any(|(_, l)| l == "Tunnel failed: edge timeout")
        );

        let mut ready = cf_status(true, "ready");
        ready.tunnel.as_mut().unwrap().url = Some("https://abc-def.trycloudflare.com".into());
        ready.pairing_uri = Some("tillr://abc-def.trycloudflare.com:443?token=x".into());
        ready.apk_url = Some("https://abc-def.trycloudflare.com/api/apk".into());
        ready.qr_text = Some("##\n##".into());
        let lines = body_lines_for(&ready, "cloudflare", 70, 30);
        assert!(
            lines
                .iter()
                .any(|(_, l)| l == "● Reachable at https://abc-def.trycloudflare.com")
        );
        assert!(
            lines
                .iter()
                .any(|(_, l)| l.contains("Temporary address: if it changes"))
        );
        assert!(
            lines
                .iter()
                .any(|(_, l)| l.contains("Traffic passes through Cloudflare"))
        );
        assert!(lines.iter().any(|(t, _)| *t == Tone::Qr));

        let mut m = RemoteModal::new((vec![], 0));
        m.status = Some(ready);
        assert!(m.footer().contains("p copy link"));
        assert!(m.footer().contains("a copy APK"));
    }

    #[test]
    fn cloudflare_unsupported_is_skipped_unless_active() {
        let mut s = status();
        s.transport = Some("tailscale".into());
        s.tunnel = Some(tunnel("unsupported"));
        assert!(!cloudflare_selectable(&s));
        assert_eq!(next_transport(&s, "tailscale", true), "custom");
        assert_eq!(next_transport(&s, "custom", false), "tailscale");
        assert_eq!(
            select_transport_decision(&s, "cloudflare"),
            TransportDecision::Ignore
        );
        assert!(!selector_line(&s, "tailscale").contains("Cloudflare"));

        s.transport = Some("cloudflare".into());
        assert!(cloudflare_selectable(&s));
        assert!(selector_line(&s, "cloudflare").contains("Cloudflare"));
    }

    #[test]
    fn download_transition_activates_once_and_never_loops() {
        let stopped = cf_status(false, "stopped");
        let mut ts_stopped = stopped.clone();
        ts_stopped.transport = Some("tailscale".into());
        let mut ts_failed = cf_status(false, "not_installed");
        ts_failed.transport = Some("tailscale".into());
        ts_failed.tunnel.as_mut().unwrap().error = Some("network down".into());

        assert_eq!(
            download_transition(Some("downloading"), &ts_stopped, "cloudflare", true),
            DownloadTransition::ActivateCloudflare
        );
        // Once disarmed it must not re-fire.
        assert_eq!(
            download_transition(Some("downloading"), &ts_stopped, "cloudflare", false),
            DownloadTransition::None
        );
        // Already on cloudflare -> just disarm.
        assert_eq!(
            download_transition(Some("downloading"), &stopped, "cloudflare", true),
            DownloadTransition::Disarm
        );
        // Failed / cancelled -> disarm without looping.
        assert_eq!(
            download_transition(Some("downloading"), &ts_failed, "cloudflare", true),
            DownloadTransition::Disarm
        );
        // User switched away -> disarm.
        assert_eq!(
            download_transition(Some("downloading"), &ts_stopped, "tailscale", true),
            DownloadTransition::Disarm
        );
        // Still downloading -> stay armed.
        let mut ts_dl = cf_status(false, "downloading");
        ts_dl.transport = Some("tailscale".into());
        assert_eq!(
            download_transition(Some("downloading"), &ts_dl, "cloudflare", true),
            DownloadTransition::None
        );
    }

    #[test]
    fn custom_without_address_and_tailscale_does_not_block_cloudflare() {
        let mut s = status();
        s.tailscale_ip = None;
        s.enabled = false;
        s.local_only = true;
        s.transport = Some("tailscale".into());
        s.address = Some(None);
        s.tunnel = Some(tunnel("stopped"));

        // Custom without saved address stays local only.
        assert_eq!(
            select_transport_decision(&s, "custom"),
            TransportDecision::LocalCustomPrompt
        );
        let custom_lines = body_lines_for(&s, "custom", 70, 30);
        assert!(custom_lines.iter().any(|(_, l)| l.contains("Address:")));
        assert!(
            custom_lines
                .iter()
                .all(|(_, l)| !l.contains("Tailscale not detected"))
        );

        // Custom with saved address sends transport switch.
        s.address = Some(Some("https://my.host".into()));
        assert_eq!(
            select_transport_decision(&s, "custom"),
            TransportDecision::Send("custom")
        );

        // Tailscale missing must NOT block Cloudflare toggle when cloudflared is installed.
        s.address = Some(None);
        assert_eq!(
            toggle_state_for(&s, "tailscale"),
            ToggleState::Blocked("Tailscale not detected")
        );
        assert_eq!(toggle_state_for(&s, "cloudflare"), ToggleState::Off);
        s.transport = Some("cloudflare".into());
        assert_eq!(row_value(Some(&s)), "OFF");
        assert!(!row_value(Some(&s)).contains("Tailscale"));

        // Missing/downloading cloudflared keeps Cloudflare pending locally.
        s.tunnel = Some(tunnel("not_installed"));
        assert_eq!(
            select_transport_decision(&s, "cloudflare"),
            TransportDecision::LocalCloudflarePending {
                arm_activation: false
            }
        );
        s.tunnel = Some(tunnel("downloading"));
        assert_eq!(
            select_transport_decision(&s, "cloudflare"),
            TransportDecision::LocalCloudflarePending {
                arm_activation: true
            }
        );
    }

    #[test]
    fn loopback_hosts_are_never_shown_as_reachable() {
        for bad in [
            "127.0.0.1",
            "127.0.0.2",
            "localhost",
            "a.localhost",
            "::1",
            "[::1]",
        ] {
            assert!(is_loopback_host(bad), "{bad}");
        }
        assert!(!is_loopback_host("100.64.1.2"));
        assert!(!is_loopback_host("abc.trycloudflare.com"));

        let mut s = cf_status(true, "ready");
        for bad in [
            "http://127.0.0.1:7777",
            "https://localhost:443",
            "http://[::1]:7777",
        ] {
            s.tunnel.as_mut().unwrap().url = Some(bad.into());
            s.pairing_uri = Some(format!("{bad}?token=x"));
            s.apk_url = Some(format!("{bad}/api/apk"));
            let lines = body_lines_for(&s, "cloudflare", 70, 30);
            assert!(
                lines.iter().all(|(_, l)| !l.contains("Reachable at")),
                "{bad}: {lines:?}"
            );
            let mut m = RemoteModal::new((vec![], 0));
            m.status = Some(s.clone());
            assert_eq!(m.copyable_pairing_uri(), None);
            assert_eq!(m.copyable_apk_url(), None);
        }
    }

    #[test]
    fn polling_predicate_and_error_codes() {
        for state in ["downloading", "starting", "publishing"] {
            let s = cf_status(true, state);
            assert!(should_poll(true, Some(&s)));
            assert!(!should_poll(false, Some(&s)));
        }
        for state in [
            "unsupported",
            "not_installed",
            "stopped",
            "ready",
            "failed",
            "unknown",
        ] {
            let s = cf_status(true, state);
            assert!(!should_poll(true, Some(&s)), "{state}");
        }
        assert!(!should_poll(true, None));
        assert_eq!(
            code_message(Some("weak-token"), "Use at least 32 characters"),
            "Use at least 32 characters"
        );
        assert_eq!(
            code_message(Some("tunnel-not-installed"), ""),
            "Install cloudflared first."
        );
        assert_eq!(
            code_message(Some("tunnel-not-selected"), ""),
            "Turn on remote access with the Cloudflare tunnel first."
        );
    }

    #[test]
    fn toggle_line_uses_selected_transport_and_stopped_offers_retry() {
        let mut s = status();
        s.enabled = false;
        s.local_only = true;
        s.tailscale_ip = None;
        s.transport = Some("tailscale".into());
        s.tunnel = Some(tunnel("stopped"));
        let mut m = RemoteModal::new((vec![], 0));
        m.status = Some(s.clone());
        assert!(m.toggle_line().contains("[Tailscale not detected]"));
        m.selected_transport = Some("cloudflare".into());
        assert!(m.toggle_line().contains("[OFF]"));
        assert!(!m.toggle_line().contains("Tailscale"));

        s.enabled = true;
        s.local_only = false;
        s.transport = Some("cloudflare".into());
        m.selected_transport = None;
        m.status = Some(s.clone());
        let lines = body_lines_for(&s, "cloudflare", 70, 30);
        assert!(lines.iter().any(|(_, l)| l == "Tunnel stopped."));
        assert!(lines.iter().all(|(_, l)| l != "Starting tunnel…"));
        assert!(m.footer().contains("t retry"));
    }

    #[test]
    fn loopback_pairing_uri_suppresses_qr_and_matches_mixed_case_localhost() {
        assert!(is_loopback_host("SUB.LOCALHOST"));
        assert!(is_loopback_host("LocalHost."));
        assert!(is_loopback_host("foo.localhost."));

        let mut s = status();
        s.pairing_uri = Some("tillr://sub.LOCALHOST:17891?token=x".into());
        s.qr_text = Some("##\n##".into());
        let lines = body_lines(&s, 70, 30);
        assert!(lines.iter().any(|(_, l)| l == "Pair URI: not available"));
        assert!(lines.iter().all(|(t, _)| *t != Tone::Qr));
    }
}
