//! Choice between the local daemon and a remote one, persisted in `~/.config/tillr/client.json` (read falls back to `~/.config/helm/client.json`).

use crate::client::DaemonClient;
use crate::config::{AppConfig, load_config_from_path};
use crate::remote_access::AutostartParams;
use crate::state::{AppAction, TillrApp};
use crate::theme;
use crate::ui::{settings_button, settings_field};
use anyhow::{Context, Result, anyhow, bail};
use egui::{Align, Layout, RichText, Stroke, TextWrapMode, Ui, vec2};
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

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct ClientSettings {
    pub mode: Mode,
    pub remote_url: String,
    pub remote_token: String,
    /// Vim keys in the prompt composer.
    pub vim_mode: bool,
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

pub fn settings_path() -> Option<PathBuf> {
    dirs::home_dir().map(|h| h.join(".config").join("tillr").join("client.json"))
}

/// Pre-rename location (`~/.config/helm/client.json`) of a `~/.config/tillr/client.json` path.
fn legacy_settings_path(path: &Path) -> Option<PathBuf> {
    let dir = path.parent()?;
    if dir.file_name()? != "tillr" {
        return None;
    }
    Some(dir.with_file_name("helm").join(path.file_name()?))
}

impl ClientSettings {
    pub fn load_from(path: &Path) -> Self {
        std::fs::read_to_string(path)
            .or_else(|e| match legacy_settings_path(path) {
                Some(legacy) => std::fs::read_to_string(legacy),
                None => Err(e),
            })
            .ok()
            .and_then(|raw| serde_json::from_str(&raw).ok())
            .unwrap_or_default()
    }

    pub fn load() -> Self {
        settings_path().map_or_else(Self::default, |p| Self::load_from(&p))
    }

    /// Atomically writes the file (0600 temp file, then rename).
    pub fn save_to(&self, path: &Path) -> Result<()> {
        use std::io::Write;
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let tmp = path.with_extension("json.tmp");
        let write = || -> Result<()> {
            let mut opts = std::fs::OpenOptions::new();
            opts.write(true).create(true).truncate(true);
            #[cfg(unix)]
            std::os::unix::fs::OpenOptionsExt::mode(&mut opts, 0o600);
            let mut file = opts.open(&tmp)?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                file.set_permissions(std::fs::Permissions::from_mode(0o600))?;
            }
            file.write_all(serde_json::to_string_pretty(self)?.as_bytes())?;
            file.sync_all()?;
            std::fs::rename(&tmp, path)?;
            Ok(())
        };
        write().inspect_err(|_| {
            let _ = std::fs::remove_file(&tmp);
        })?;
        Ok(())
    }

    /// Saves the connection fields, keeping preferences changed on disk since `self`
    /// was snapshotted.
    pub fn save_connection_to(&mut self, path: &Path) -> Result<()> {
        if path.exists() {
            self.vim_mode = Self::load_from(path).vim_mode;
        }
        self.save_to(path)
    }

    pub fn save_connection(&mut self) -> Result<()> {
        self.save_connection_to(
            &settings_path().ok_or_else(|| anyhow!("Cannot determine the home directory"))?,
        )
    }

    /// The saved remote target, when remote mode is selected and complete.
    pub fn remote_config(&self) -> Option<AppConfig> {
        (self.mode == Mode::Remote
            && !self.remote_url.trim().is_empty()
            && !self.remote_token.trim().is_empty())
        .then(|| AppConfig {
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

/// True for an `http://` URL whose traffic leaves this computer outside Tailscale.
pub fn is_unencrypted_url(input: &str) -> bool {
    use url::Host;
    let input = input.trim();
    let Ok(u) = url::Url::parse(input) else {
        return false;
    };
    let Some((_, rest)) = input.split_once("://").filter(|_| u.scheme() == "http") else {
        return false;
    };
    match u.host() {
        Some(Host::Domain(d)) => {
            let d = d.trim_end_matches('.').to_ascii_lowercase();
            d != "localhost" && !d.ends_with(".ts.net")
        }
        Some(Host::Ipv4(ip)) => {
            // The parser also accepts partial and octal forms, so check what was typed.
            let authority = rest.split(['/', '?', '#']).next().unwrap_or_default();
            let host = authority.rsplit('@').next().unwrap_or_default();
            let host = host.split(':').next().unwrap_or_default();
            let parts: Vec<&str> = host.split('.').collect();
            if parts.len() != 4 || parts.iter().any(|p| p.is_empty()) {
                return false;
            }
            let [a, b, ..] = ip.octets();
            let tailscale = a == 100 && (64..128).contains(&b);
            let octal = parts.iter().any(|p| p.len() > 1 && p.starts_with('0'));
            octal || !(ip.is_loopback() || tailscale)
        }
        Some(Host::Ipv6(ip)) => !ip.is_loopback(),
        None => false,
    }
}

/// `Ok(version)` or the user-facing failure text.
pub async fn test_connection(url: &str, token: &str) -> Result<String, String> {
    let cfg = AppConfig {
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

/// UI state of the Connection settings.
#[derive(Debug)]
pub struct ConnectionUi {
    pub source: Source,
    pub settings: ClientSettings,
    pub remote: bool,
    pub pairing: String,
    pub url: String,
    pub token: String,
    pub show_token: bool,
    pub busy: bool,
    pub req_id: u64,
    /// (ok, text)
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
            pairing: String::new(),
            show_token: false,
            busy: false,
            req_id: 0,
            result: None,
        }
    }

    pub fn finish(&mut self, req_id: u64, ok: bool, text: String) {
        if req_id == self.req_id {
            self.busy = false;
            self.result = Some((ok, text));
        }
    }
}

impl TillrApp {
    pub fn set_vim_mode(&mut self, on: bool) {
        match settings_path() {
            Some(path) => self.set_vim_mode_at(on, &path),
            None => self.status_text = "Cannot determine the home directory".to_string(),
        }
    }

    /// Applies the preference immediately and rewrites only that field on disk.
    fn set_vim_mode_at(&mut self, on: bool, path: &Path) {
        self.connection.settings.vim_mode = on;
        if !on {
            self.composer_vim.enter_insert();
        }
        let mut saved = if path.exists() {
            ClientSettings::load_from(path)
        } else {
            self.connection.settings.clone()
        };
        saved.vim_mode = on;
        if let Err(e) = saved.save_to(path) {
            self.status_text = format!("Cannot save settings: {e}");
        }
    }

    fn begin_connection_op(&mut self) -> u64 {
        self.connection.req_id = self.connection.req_id.wrapping_add(1);
        self.connection.busy = true;
        self.connection.result = None;
        self.connection.req_id
    }

    pub fn test_remote_connection(&mut self, ctx: egui::Context) {
        let req_id = self.begin_connection_op();
        let (url, token) = (self.connection.url.clone(), self.connection.token.clone());
        let tx = self.action_tx.clone();
        self.rt.spawn(async move {
            let r = test_connection(url.trim().trim_end_matches('/'), token.trim()).await;
            let _ = tx.send(AppAction::ConnectionTested(req_id, r));
            ctx.request_repaint();
        });
    }

    /// Tests (remote) or starts (local) the target; only on success is it saved and swapped in.
    pub fn apply_connection(&mut self, ctx: egui::Context) {
        let req_id = self.begin_connection_op();
        let mut settings = self.connection.settings.clone();
        let autostart: Option<AutostartParams> = self.autostart.clone();
        let remote = self.connection.remote;
        let (url, token) = (
            self.connection.url.trim().trim_end_matches('/').to_string(),
            self.connection.token.trim().to_string(),
        );
        let tx = self.action_tx.clone();
        self.rt.spawn(async move {
            let result: Result<(AppConfig, ClientSettings), String> = async {
                if remote {
                    if url.is_empty() {
                        return Err("URL and token are required".to_string());
                    }
                    let target = parse_target(&url).map_err(|e| e.to_string())?;
                    let url = target.url;
                    let token = target.token.unwrap_or(token);
                    if token.is_empty() {
                        return Err("URL and token are required".to_string());
                    }
                    test_connection(&url, &token).await?;
                    settings.mode = Mode::Remote;
                    settings.remote_url = url.clone();
                    settings.remote_token = token.clone();
                    let cfg = AppConfig {
                        base_url: url,
                        auth_token: token,
                        projects_root: None,
                    };
                    settings
                        .save_connection()
                        .map_err(|e| format!("Cannot save settings: {e}"))?;
                    return Ok((cfg, settings));
                }
                let cfg = tokio::task::spawn_blocking(move || -> Result<AppConfig> {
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
                .map_err(|e| format!("{e:#}"))?;
                test_connection(&cfg.base_url, &cfg.auth_token).await?;
                settings.mode = Mode::Local;
                settings
                    .save_connection()
                    .map_err(|e| format!("Cannot save settings: {e}"))?;
                Ok((cfg, settings))
            }
            .await;
            let _ = tx.send(AppAction::ConnectionApplied(req_id, result));
            ctx.request_repaint();
        });
    }
}

pub fn draw_controls(ui: &mut Ui, app: &mut TillrApp) {
    let flag = matches!(app.connection.source, Source::Flag | Source::Config);
    let ctx = ui.ctx().clone();
    let (mut test_remote, mut test_local, mut apply, mut fill) = (false, false, false, false);
    if flag {
        ui.add(
            egui::Label::new(
                RichText::new(format!("Overridden by {}", app.connection.source.label()))
                    .size(11.0)
                    .color(theme::TEXT_MUTED),
            )
            .wrap(),
        );
        ui.add_space(6.0);
    }
    let controls_enabled = !flag && !app.connection.busy;
    let testing_local = app.right_sidebar.testing_connection;
    ui.add_enabled_ui(controls_enabled, |ui| {
        let c = &mut app.connection;
        ui.horizontal_wrapped(|ui| {
            ui.spacing_mut().item_spacing = vec2(12.0, 4.0);
            ui.radio_value(&mut c.remote, false, "Local daemon");
            ui.radio_value(&mut c.remote, true, "Remote daemon");
        });
        if c.remote {
            ui.add_space(8.0);
            ui.label(
                RichText::new("Pairing URI")
                    .size(10.5)
                    .color(theme::TEXT_MUTED),
            );
            ui.add_space(2.0);
            ui.horizontal(|ui| {
                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                    fill = ui
                        .add(
                            settings_button(
                                RichText::new("Fill").size(11.5).color(theme::TEXT_BODY),
                            )
                            .wrap_mode(TextWrapMode::Extend)
                            .fill(theme::BG_ELEVATED)
                            .stroke(Stroke::new(1.0_f32, theme::BORDER_STRONG)),
                        )
                        .clicked();
                    ui.add(theme::Field(
                        settings_field(egui::TextEdit::singleline(&mut c.pairing))
                            .hint_text("tillr://host:7890?token=... or tillrs://host?token=...")
                            .desired_width(f32::INFINITY),
                    ));
                });
            });
            ui.add_space(6.0);
            ui.label(RichText::new("URL").size(10.5).color(theme::TEXT_MUTED));
            ui.add_space(2.0);
            ui.add(theme::Field(
                settings_field(egui::TextEdit::singleline(&mut c.url))
                    .hint_text("http://host:7890")
                    .desired_width(f32::INFINITY),
            ));
            if is_unencrypted_url(&c.url) {
                ui.add_space(4.0);
                ui.add(
                    egui::Label::new(
                        RichText::new("Not encrypted: your token can be read on the network.")
                            .size(11.0)
                            .color(theme::AMBER),
                    )
                    .wrap(),
                );
            }
            ui.add_space(6.0);
            ui.label(RichText::new("Token").size(10.5).color(theme::TEXT_MUTED));
            ui.add_space(2.0);
            ui.horizontal(|ui| {
                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                    let label = if c.show_token { "Hide" } else { "Show" };
                    if ui
                        .add(
                            settings_button(
                                RichText::new(label).size(11.5).color(theme::TEXT_BODY),
                            )
                            .wrap_mode(TextWrapMode::Extend)
                            .fill(theme::BG_ELEVATED)
                            .stroke(Stroke::new(1.0_f32, theme::BORDER_STRONG)),
                        )
                        .clicked()
                    {
                        c.show_token = !c.show_token;
                    }
                    ui.add(theme::Field(
                        settings_field(egui::TextEdit::singleline(&mut c.token))
                            .password(!c.show_token)
                            .desired_width(f32::INFINITY),
                    ));
                });
            });
        }
    });
    ui.add_space(8.0);
    let is_remote = app.connection.remote;
    ui.horizontal_wrapped(|ui| {
        ui.spacing_mut().item_spacing = vec2(6.0, 6.0);
        let apply_btn = ui.add_enabled(
            controls_enabled,
            settings_button(
                RichText::new("Apply & reconnect")
                    .size(11.5)
                    .color(theme::TEXT_PRIMARY),
            )
            .wrap_mode(TextWrapMode::Extend)
            .fill(theme::BG_ELEVATED)
            .stroke(Stroke::new(1.0_f32, theme::BORDER_STRONG)),
        );
        if apply_btn.hovered() && controls_enabled {
            ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
        }
        apply = apply_btn.clicked();

        let test_enabled = if is_remote {
            controls_enabled
        } else {
            !testing_local
        };
        let test_label = if !is_remote && testing_local {
            "Checking..."
        } else {
            "Test connection"
        };
        let test_btn = ui.add_enabled(
            test_enabled,
            settings_button(RichText::new(test_label).size(11.5).color(theme::TEXT_BODY))
                .wrap_mode(TextWrapMode::Extend)
                .fill(theme::BG_ELEVATED)
                .stroke(Stroke::new(1.0_f32, theme::BORDER_STRONG)),
        );
        if test_btn.hovered() && test_enabled {
            ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
        }
        if test_btn.clicked() {
            if is_remote {
                test_remote = true;
            } else {
                test_local = true;
            }
        }
    });
    let c = &mut app.connection;
    if fill {
        match parse_target(&c.pairing) {
            Ok(t) => {
                c.url = t.url;
                if let Some(tok) = t.token {
                    c.token = tok;
                }
                c.result = None;
            }
            Err(e) => c.result = Some((false, format!("✗ {e}"))),
        }
    }
    if c.busy {
        ui.add_space(6.0);
        ui.label(
            RichText::new("Working...")
                .size(11.0)
                .color(theme::TEXT_MUTED),
        );
    } else if let Some((ok, msg)) = &c.result {
        ui.add_space(6.0);
        let col = if *ok { theme::EMERALD } else { theme::RED };
        ui.add(egui::Label::new(RichText::new(msg).size(11.0).color(col)).wrap());
    }
    ui.add_space(6.0);
    ui.add(
        egui::Label::new(
            RichText::new(format!(
                "Active: {} · source: {}",
                app.client.base_url(),
                app.connection.source.label()
            ))
            .size(10.5)
            .color(theme::TEXT_MUTED),
        )
        .wrap(),
    );
    if test_remote {
        app.test_remote_connection(ctx);
    } else if test_local {
        app.test_daemon_connection();
    } else if apply {
        app.apply_connection(ctx);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("tillr-conn-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        d
    }

    fn remote() -> ClientSettings {
        ClientSettings {
            mode: Mode::Remote,
            remote_url: "http://100.1.2.3:7890".into(),
            remote_token: "tok".into(),
            vim_mode: false,
        }
    }

    #[test]
    fn load_falls_back_to_legacy_helm_dir_but_saves_to_tillr() {
        let home = tmp("legacy");
        let legacy = home.join("helm").join("client.json");
        remote().save_to(&legacy).unwrap();
        let path = home.join("tillr").join("client.json");
        assert_eq!(ClientSettings::load_from(&path), remote());
        let other = ClientSettings {
            remote_token: "new".into(),
            ..remote()
        };
        other.save_to(&path).unwrap();
        assert_eq!(ClientSettings::load_from(&path), other);
        assert_eq!(ClientSettings::load_from(&legacy), remote());
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn settings_round_trip_with_0600() {
        let dir = tmp("rt");
        let path = dir.join("client.json");
        remote().save_to(&path).unwrap();
        assert_eq!(ClientSettings::load_from(&path), remote());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            // A pre-existing loose file is tightened too.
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
        assert_eq!(t.token.as_deref(), Some("x"));
        let t = parse_target("https://example.com/").unwrap();
        assert_eq!((t.url.as_str(), t.token), ("https://example.com", None));
    }

    #[test]
    fn rejects_invalid_targets() {
        for bad in [
            "",
            "helm://host:7890",
            "helm://?token=x",
            "helm://h:99999?token=x",
            "ftp://h",
            "nonsense",
        ] {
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
        let local_mode = ClientSettings {
            mode: Mode::Local,
            ..remote()
        };
        assert_eq!(resolve_source(None, false, &local_mode), Source::Local);
    }

    #[test]
    fn target_edge_cases() {
        let t = parse_target("HELM://h?token=x").unwrap();
        assert_eq!(t.url, "http://h:7890");
        let t = parse_target("http://host:7890?a=b#frag").unwrap();
        assert_eq!(t.url, "http://host:7890");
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

    #[test]
    fn health_errors_map_to_messages() {
        assert_eq!(map_health_error("HTTP 401: nope"), "Auth failed (401)");
        assert_eq!(map_health_error("HTTP 429: slow"), "Rate limited");
        assert!(map_health_error("connection refused").starts_with("Unreachable: "));
    }

    #[test]
    fn stale_results_are_ignored() {
        let mut c = ConnectionUi::new(ClientSettings::default(), Source::Local);
        c.req_id = 2;
        c.busy = true;
        c.finish(1, true, "old".into());
        assert!(c.busy && c.result.is_none());
        c.finish(2, false, "new".into());
        assert!(!c.busy && c.result == Some((false, "new".into())));
    }

    #[test]
    fn unencrypted_url_warning() {
        for url in [
            "http://192.168.1.5:7890",
            "HTTP://Example.COM",
            "http://user:pw@10.0.0.2/x",
            "http://[fd00::1]:7890",
            "http://100.63.0.1",
            "http://100.128.0.1",
            "http://100.063.0.1",
            "http://100.0100.0.1",
            "http://localhost@192.168.1.5",
            "http://evil-ts.net",
        ] {
            assert!(is_unencrypted_url(url), "{url}");
        }
        for url in [
            "",
            "http://",
            "http://192.168.",
            "http://[fd00::",
            "192.168.1.5",
            "https://192.168.1.5",
            "tillr://192.168.1.5",
            "http://LocalHost:7890",
            "http://127.0.0.1",
            "http://[::1]:7890",
            "http://100.64.0.1:7890",
            "http://100.127.255.254",
            "http://Box.Tail1234.TS.NET:7890",
            "http://192.168.1.5@100.64.0.1",
        ] {
            assert!(!is_unencrypted_url(url), "{url}");
        }
    }

    #[test]
    fn loopback_detection() {
        assert!(is_loopback_url("http://127.0.0.5:7890"));
        assert!(is_loopback_url("http://[::1]:7890"));
        assert!(is_loopback_url("http://127.0.0.1:7890"));
        assert!(!is_loopback_url("http://100.1.2.3:7890"));
    }

    #[test]
    fn vim_mode_defaults_off_and_round_trips() {
        assert!(!ClientSettings::default().vim_mode);
        let old: ClientSettings = serde_json::from_str(r#"{"mode":"remote"}"#).unwrap();
        assert!(!old.vim_mode);
        let on = ClientSettings {
            vim_mode: true,
            ..remote()
        };
        let raw = serde_json::to_string(&on).unwrap();
        assert_eq!(serde_json::from_str::<ClientSettings>(&raw).unwrap(), on);
    }

    #[test]
    fn connection_save_keeps_vim_mode_from_disk() {
        let dir = std::env::temp_dir().join(format!("tillr-vim-conn-{}", std::process::id()));
        let path = dir.join("client.json");
        let mut snapshot = remote();
        ClientSettings {
            vim_mode: true,
            ..ClientSettings::default()
        }
        .save_to(&path)
        .unwrap();
        snapshot.save_connection_to(&path).unwrap();
        let saved = ClientSettings::load_from(&path);
        assert!(saved.vim_mode && snapshot.vim_mode);
        assert_eq!(saved.remote_url, remote().remote_url);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn toggling_vim_mode_saves_only_that_field() {
        let dir = std::env::temp_dir().join(format!("tillr-vim-toggle-{}", std::process::id()));
        let path = dir.join("client.json");
        remote().save_to(&path).unwrap();
        let cfg = AppConfig {
            base_url: "http://127.0.0.1:7890".into(),
            auth_token: "test".into(),
            projects_root: None,
        };
        let client = crate::client::DaemonClient::new(&cfg).unwrap();
        let mut app = TillrApp::new(
            tokio::runtime::Handle::current(),
            client,
            "/tmp".into(),
            None,
            None,
        );
        app.set_vim_mode_at(true, &path);
        let mut expected = remote();
        expected.vim_mode = true;
        assert_eq!(ClientSettings::load_from(&path), expected);

        app.composer_vim.enter_normal("ab", 1);
        app.composer_vim.apply('d', "ab", 0);
        app.set_vim_mode_at(false, &path);
        assert!(!app.composer_vim.is_normal() && !app.composer_vim.has_pending());
        assert!(!ClientSettings::load_from(&path).vim_mode);

        // A connection swap built from an older snapshot keeps the current preference.
        app.connection.settings.vim_mode = true;
        app.swap_client(&cfg, ClientSettings::default());
        assert!(app.connection.settings.vim_mode);
        let _ = std::fs::remove_dir_all(dir);
    }
}
