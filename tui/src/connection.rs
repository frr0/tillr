//! Choice between the local daemon and a remote one (persisted in `state.json`).

use crate::client::DaemonClient;
use crate::config::{StateFile, TuiConfig, load_config_from_path, load_state, save_state};
use crate::remote::AutostartParams;
use anyhow::{Context, Result, anyhow, bail};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::time::Duration;

const DEFAULT_PORT: u16 = 7890;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    #[default]
    Local,
    Remote,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ClientSettings {
    pub mode: Mode,
    pub remote_url: String,
    pub remote_token: String,
}

/// Where the active connection comes from.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Source {
    Flag,
    /// Explicit `--config`/`TILLR_CONFIG`.
    Config,
    Settings,
    Local,
}

impl Source {
    pub fn label(self) -> &'static str {
        match self {
            Source::Flag => "--url",
            Source::Config => "--config",
            Source::Settings => "settings",
            Source::Local => "local",
        }
    }
}

impl ClientSettings {
    pub fn load_from(path: &Path) -> Self {
        let s = load_state(path);
        Self {
            mode: s.mode,
            remote_url: s.remote_url,
            remote_token: s.remote_token,
        }
    }

    /// Saves the connection and keeps the other state (last agent).
    pub fn save_to(&self, path: &Path) -> Result<()> {
        let prev = load_state(path);
        save_state(
            path,
            &StateFile {
                mode: self.mode,
                remote_url: self.remote_url.clone(),
                remote_token: self.remote_token.clone(),
                ..prev
            },
        )
    }

    /// The saved remote target, when remote mode is selected and complete.
    pub fn remote_config(&self) -> Option<TuiConfig> {
        (self.mode == Mode::Remote
            && !self.remote_url.trim().is_empty()
            && !self.remote_token.trim().is_empty())
        .then(|| TuiConfig {
            base_url: self.remote_url.trim().trim_end_matches('/').to_string(),
            auth_token: self.remote_token.trim().to_string(),
            projects_root: None,
        })
    }
}

/// CLI `--url`/`TILLR_URL` > explicit `--config`/`TILLR_CONFIG` > saved remote setting > local daemon.
pub fn resolve_source(
    url_flag: Option<&str>,
    config_flag: bool,
    settings: &ClientSettings,
) -> Source {
    if url_flag.is_some() {
        Source::Flag
    } else if config_flag {
        Source::Config
    } else if settings.remote_config().is_some() {
        Source::Settings
    } else {
        Source::Local
    }
}

/// A connection target and, when the input carried one, its token.
#[derive(Debug, PartialEq, Eq)]
pub struct Target {
    pub url: String,
    pub token: Option<String>,
}

/// Parses `tillr://host[:port]?token=...` (or legacy `helm://`/`shellgui://`, default port 7890),
/// `tillrs://host[:port]?token=...` (TLS, default port 443) or a plain http(s) URL.
pub fn parse_target(input: &str) -> Result<Target> {
    let s = input.trim();
    let (scheme, rest) = s
        .split_once("://")
        .map(|(sc, r)| (sc.to_ascii_lowercase(), r))
        .unwrap_or_default();
    if matches!(scheme.as_str(), "tillr" | "tillrs" | "helm" | "shellgui") {
        let tls = scheme == "tillrs";
        let base = if tls { "https" } else { "http" };
        let u = url::Url::parse(&format!("{base}://{rest}"))
            .map_err(|_| anyhow!("Invalid pairing URI"))?;
        if tls && (!u.username().is_empty() || u.password().is_some() || u.path() != "/") {
            bail!("Invalid pairing URI: expected tillrs://host[:port]?token=...");
        }
        let host = u
            .host_str()
            .filter(|h| !h.is_empty())
            .context("Missing host in pairing URI")?;
        // `port()` is `None` for the default of the scheme, so 443 stays implicit over TLS.
        let url = match u.port() {
            Some(port) => format!("{base}://{host}:{port}"),
            None if tls => format!("{base}://{host}"),
            None => format!("{base}://{host}:{DEFAULT_PORT}"),
        };
        let token = u
            .query_pairs()
            .find(|(k, _)| k == "token")
            .map(|(_, v)| v.trim().to_string())
            .filter(|t| !t.is_empty())
            .context("Missing token in pairing URI")?;
        return Ok(Target {
            url,
            token: Some(token),
        });
    }
    match url::Url::parse(s) {
        Ok(mut u) if matches!(u.scheme(), "http" | "https") && u.host_str().is_some() => {
            u.set_query(None);
            u.set_fragment(None);
            Ok(Target {
                url: u.as_str().trim_end_matches('/').to_string(),
                token: None,
            })
        }
        _ => bail!("Expected a tillr:// or tillrs:// pairing URI, or an http(s) URL"),
    }
}

pub fn is_loopback_url(base_url: &str) -> bool {
    use url::Host;
    match url::Url::parse(base_url)
        .ok()
        .as_ref()
        .and_then(|u| u.host())
    {
        Some(Host::Domain(d)) => d.eq_ignore_ascii_case("localhost"),
        Some(Host::Ipv4(ip)) => ip.is_loopback(),
        Some(Host::Ipv6(ip)) => ip.is_loopback(),
        None => false,
    }
}

/// True for a plain-http URL leaving this machine outside Tailscale: the token travels readable.
pub fn is_cleartext_remote(base_url: &str) -> bool {
    use url::Host;
    let base_url = base_url.trim();
    let Ok(url) = url::Url::parse(base_url) else {
        return false;
    };
    if url.scheme() != "http" || is_loopback_url(base_url) {
        return false;
    }
    match url.host() {
        Some(Host::Domain(d)) => !d.trim_end_matches('.').ends_with(".ts.net"),
        Some(Host::Ipv4(ip)) => {
            let [a, b, ..] = ip.octets();
            // The parser reads leading zeros as octal: only trust an address written plainly.
            let authority = base_url
                .split_once("//")
                .and_then(|(_, rest)| rest.split(['/', '?', '#']).next())
                .unwrap_or_default();
            let host_port = authority.rsplit('@').next().unwrap_or_default();
            let written = host_port.split(':').next().unwrap_or_default();
            !(a == 100 && (64..128).contains(&b) && written == ip.to_string())
        }
        Some(Host::Ipv6(_)) => true,
        None => false,
    }
}

/// `Ok(version)` or the user-facing failure text.
pub async fn test_connection(url: &str, token: &str) -> Result<String, String> {
    let cfg = TuiConfig {
        base_url: url.to_string(),
        auth_token: token.to_string(),
        projects_root: None,
    };
    let client = DaemonClient::new(&cfg).map_err(|e| format!("Unreachable: {e}"))?;
    match tokio::time::timeout(Duration::from_secs(5), client.health()).await {
        Err(_) => Err("Unreachable: timed out".to_string()),
        Ok(Ok(h)) => Ok(h.version),
        Ok(Err(e)) => Err(map_health_error(&e.to_string())),
    }
}

fn map_health_error(msg: &str) -> String {
    if msg.starts_with("HTTP 401") {
        "Auth failed (401)".to_string()
    } else if msg.starts_with("HTTP 429") {
        "Rate limited".to_string()
    } else {
        format!("Unreachable: {msg}")
    }
}

/// UI state of the Connection settings (the draft is applied with "Apply & reconnect").
#[derive(Debug)]
pub struct ConnectionUi {
    pub source: Source,
    pub settings: ClientSettings,
    pub remote: bool,
    pub url: String,
    pub token: String,
    pub busy: bool,
    pub req_id: u64,
    /// (ok, text) of the last test/apply.
    pub result: Option<(bool, String)>,
}

impl ConnectionUi {
    pub fn new(settings: ClientSettings, source: Source) -> Self {
        Self {
            source,
            remote: settings.mode == Mode::Remote,
            url: settings.remote_url.clone(),
            token: settings.remote_token.clone(),
            settings,
            busy: false,
            req_id: 0,
            result: None,
        }
    }

    /// `--url` or `--config` is in charge: the saved connection is not editable.
    pub fn overridden(&self) -> bool {
        matches!(self.source, Source::Flag | Source::Config)
    }

    pub fn begin(&mut self) -> u64 {
        self.req_id = self.req_id.wrapping_add(1);
        self.busy = true;
        self.result = None;
        self.req_id
    }

    /// Ignores results of superseded requests.
    pub fn finish(&mut self, req_id: u64, ok: bool, text: String) -> bool {
        if req_id != self.req_id {
            return false;
        }
        self.busy = false;
        self.result = Some((ok, text));
        true
    }

    /// Fills the draft from a pairing URI or URL.
    pub fn fill_from(&mut self, input: &str) -> Result<()> {
        let t = parse_target(input)?;
        self.url = t.url;
        if let Some(tok) = t.token {
            self.token = tok;
        }
        self.result = None;
        Ok(())
    }
}

/// Starts (when needed) and resolves the local daemon, as at startup.
pub async fn resolve_local(autostart: Option<AutostartParams>) -> Result<TuiConfig, String> {
    tokio::task::spawn_blocking(move || -> Result<TuiConfig> {
        let local = match &autostart {
            Some(a) => crate::daemon_launcher::ensure_local_daemon(
                false,
                a.no_autostart,
                a.config_explicit,
                a.config_path().as_deref(),
            )?,
            None => None,
        };
        let path = autostart.as_ref().and_then(|a| a.config_path());
        let mut cfg = load_config_from_path(None, None, path.as_deref())?;
        if let Some(u) = local {
            cfg.base_url = u;
        }
        Ok(cfg)
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| format!("{e:#}"))
}

/// The remote draft as a config; the token of a pairing URI wins over the typed one.
pub fn remote_target(url: &str, token: &str) -> Result<TuiConfig, String> {
    let url = url.trim().trim_end_matches('/');
    let required = || "URL and token are required".to_string();
    if url.is_empty() {
        return Err(required());
    }
    let target = parse_target(url).map_err(|e| e.to_string())?;
    let token = target.token.unwrap_or_else(|| token.trim().to_string());
    if token.is_empty() {
        return Err(required());
    }
    Ok(TuiConfig {
        base_url: target.url,
        auth_token: token,
        projects_root: None,
    })
}

/// Tests the draft target without saving anything; `Ok(version)`. A local draft
/// may start the local daemon (same path as Apply).
pub async fn test_draft(
    remote: bool,
    url: String,
    token: String,
    autostart: Option<AutostartParams>,
) -> Result<String, String> {
    let cfg = if remote {
        remote_target(&url, &token)?
    } else {
        resolve_local(autostart).await?
    };
    test_connection(&cfg.base_url, &cfg.auth_token).await
}

/// Tests (remote) or starts (local) the target; only on success is it saved.
pub async fn apply(
    remote: bool,
    url: String,
    token: String,
    mut settings: ClientSettings,
    autostart: Option<AutostartParams>,
    state_path: Option<PathBuf>,
) -> Result<(TuiConfig, ClientSettings), String> {
    let cfg = if remote {
        let cfg = remote_target(&url, &token)?;
        settings.mode = Mode::Remote;
        settings.remote_url = cfg.base_url.clone();
        settings.remote_token = cfg.auth_token.clone();
        cfg
    } else {
        settings.mode = Mode::Local;
        resolve_local(autostart).await?
    };
    test_connection(&cfg.base_url, &cfg.auth_token).await?;
    if let Some(p) = state_path {
        settings = tokio::task::spawn_blocking(move || settings.save_to(&p).map(|_| settings))
            .await
            .map_err(|e| e.to_string())?
            .map_err(|e| format!("Cannot save settings: {e}"))?;
    }
    Ok((cfg, settings))
}

#[test]
fn tls_pairing_uris() {
    let t = parse_target("tillrs://host.example.com?token=a%2Bb").unwrap();
    assert_eq!(t.url, "https://host.example.com");
    assert_eq!(t.token.as_deref(), Some("a+b"));
    let t = parse_target("TILLRS://h:443?token=x").unwrap();
    assert_eq!(t.url, "https://h");
    let t = parse_target("tillrs://[fd00::1]:8443?token=x").unwrap();
    assert_eq!(t.url, "https://[fd00::1]:8443");
    for bad in [
        "tillrs://h",
        "tillrs://?token=x",
        "tillrs://a@evil.com?token=x",
        "tillrs://h/base?token=x",
    ] {
        assert!(parse_target(bad).is_err(), "{bad}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("lazytillr-conn-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        d
    }

    fn remote() -> ClientSettings {
        ClientSettings {
            mode: Mode::Remote,
            remote_url: "http://100.1.2.3:7890".into(),
            remote_token: "tok".into(),
        }
    }

    #[test]
    fn state_round_trip_with_0600_keeps_last_agent() {
        use crate::protocol::AgentType;
        let dir = tmp("rt");
        let path = dir.join("state.json");
        crate::config::save_last_agent(&path, AgentType::Claude).unwrap();
        remote().save_to(&path).unwrap();
        assert_eq!(ClientSettings::load_from(&path), remote());
        assert_eq!(
            crate::config::load_last_agent(&path),
            Some(AgentType::Claude)
        );
        // Changing the agent keeps the connection.
        crate::config::save_last_agent(&path, AgentType::Codex).unwrap();
        assert_eq!(ClientSettings::load_from(&path), remote());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).unwrap();
            remote().save_to(&path).unwrap();
            let mode = std::fs::metadata(&path).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600);
        }
        assert_eq!(
            ClientSettings::load_from(&dir.join("missing.json")),
            ClientSettings::default()
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn parses_pairing_uris() {
        let t = parse_target("tillr://100.1.2.3:9000?token=a%2Bb%20c").unwrap();
        assert_eq!(t.url, "http://100.1.2.3:9000");
        assert_eq!(t.token.as_deref(), Some("a+b c"));
        let t = parse_target("helm://100.1.2.3:9000?token=a%2Bb%20c").unwrap();
        assert_eq!(t.url, "http://100.1.2.3:9000");
        let t = parse_target("TILLR://h?token=x").unwrap();
        assert_eq!(t.url, "http://h:7890");
        let t = parse_target(" shellgui://host.ts.net?token=x ").unwrap();
        assert_eq!(t.url, "http://host.ts.net:7890");
        let t = parse_target("HELM://h?token=x").unwrap();
        assert_eq!(t.url, "http://h:7890");
        let t = parse_target("https://example.com/?a=b#f").unwrap();
        assert_eq!((t.url.as_str(), t.token), ("https://example.com", None));
        for bad in ["", "helm://host:7890", "helm://?token=x", "ftp://h", "x"] {
            assert!(parse_target(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn precedence_flag_over_settings_over_local() {
        assert_eq!(
            resolve_source(Some("http://x"), false, &remote()),
            Source::Flag
        );
        assert_eq!(resolve_source(None, false, &remote()), Source::Settings);
        assert_eq!(resolve_source(None, true, &remote()), Source::Config);
        assert_eq!(
            resolve_source(Some("http://x"), true, &remote()),
            Source::Flag
        );
        assert_eq!(
            resolve_source(None, false, &ClientSettings::default()),
            Source::Local
        );
        let incomplete = ClientSettings {
            remote_token: String::new(),
            ..remote()
        };
        assert_eq!(resolve_source(None, false, &incomplete), Source::Local);
    }

    #[test]
    fn cleartext_remote_hosts() {
        for url in [
            "http://192.168.1.5:7890",
            "http://10.0.0.2",
            "HTTP://Example.COM:7890",
            "http://100.63.0.1",
            "http://100.128.0.1",
            "http://100.064.0.1",
            "http://0144.64.0.1",
            "http://100.64.0.1@evil.example:80",
            "http://x.ts.net.evil.example",
            "http://[fd00::1]:7890",
        ] {
            assert!(is_cleartext_remote(url), "{url}");
        }
        for url in [
            "",
            "http://",
            "example.com",
            "https://example.com",
            "http://localhost:7890",
            "http://127.0.0.1",
            "http://[::1]:7890",
            "http://Box.Tail.TS.NET:7890",
            "http://100.64.0.1:7890",
            "http://u:p@100.127.255.254/x",
        ] {
            assert!(!is_cleartext_remote(url), "{url}");
        }
    }

    #[test]
    fn stale_results_and_loopback() {
        let mut c = ConnectionUi::new(ClientSettings::default(), Source::Local);
        let id = c.begin();
        assert!(!c.finish(id.wrapping_sub(1), true, "old".into()));
        assert!(c.busy);
        assert!(c.finish(id, false, "new".into()) && !c.busy);
        assert!(is_loopback_url("http://127.0.0.5:7890"));
        assert!(is_loopback_url("http://[::1]:7890"));
        assert!(!is_loopback_url("http://100.1.2.3:7890"));
        assert_eq!(map_health_error("HTTP 401: x"), "Auth failed (401)");
        assert_eq!(map_health_error("HTTP 429: x"), "Rate limited");
    }

    #[test]
    fn remote_target_requires_url_and_token() {
        assert!(remote_target("", "t").is_err());
        assert!(remote_target("http://h:1", " ").is_err());
        let c = remote_target("helm://h?token=x", "").unwrap();
        assert_eq!(
            (c.base_url.as_str(), c.auth_token.as_str()),
            ("http://h:7890", "x")
        );
    }

    #[tokio::test]
    async fn apply_rejects_empty_token_without_saving() {
        let dir = tmp("apply");
        let path = dir.join("state.json");
        let r = apply(
            true,
            "http://127.0.0.1:1".into(),
            "  ".into(),
            ClientSettings::default(),
            None,
            Some(path.clone()),
        )
        .await;
        assert_eq!(r.unwrap_err(), "URL and token are required");
        assert!(!path.exists());
    }
}
