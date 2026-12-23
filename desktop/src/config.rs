use anyhow::{Context, Result, bail};
use clap::Parser;
use serde::Deserialize;
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Debug, Parser)]
#[command(
    name = "tillr",
    version,
    about = "tillr Desktop — Fast native Rust GUI for the tillr daemon"
)]
pub struct CliArgs {
    /// Daemon base URL (e.g. http://127.0.0.1:7890)
    #[arg(long, env = "TILLR_URL")]
    pub url: Option<String>,

    /// Do not auto-start a local tillr-daemon when none is running
    #[arg(long, env = "TILLR_NO_AUTOSTART")]
    pub no_autostart: bool,

    /// Bearer auth token
    #[arg(long, env = "TILLR_TOKEN")]
    pub token: Option<String>,

    /// Path to daemon config.json (defaults to ~/.config/tillr/config.json)
    #[arg(long, env = "TILLR_CONFIG")]
    pub config: Option<PathBuf>,

    /// Directory to open (defaults to current working directory)
    pub path: Option<PathBuf>,

    /// Stay attached to the terminal instead of detaching into the background
    #[arg(short = 'f', long)]
    pub foreground: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DaemonConfigFile {
    host: String,
    port: u16,
    auth_token: String,
    #[serde(default)]
    projects_root: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AppConfig {
    pub base_url: String,
    pub auth_token: String,
    pub projects_root: Option<String>,
}

impl CliArgs {
    /// Fills unset options from the legacy `HELM_*` then `SHELLGUI_*` env vars (`TILLR_*` wins via clap).
    pub fn with_legacy_env(mut self) -> Self {
        self.apply_legacy_env(|k| std::env::var(k).ok());
        self
    }

    fn apply_legacy_env(&mut self, get: impl Fn(&str) -> Option<String>) {
        let first = |name: &str| {
            ["HELM_", "SHELLGUI_"]
                .iter()
                .find_map(|p| get(&format!("{p}{name}")))
        };
        if self.url.is_none() {
            self.url = first("URL");
        }
        if self.token.is_none() {
            self.token = first("TOKEN");
        }
        if self.config.is_none() {
            self.config = first("CONFIG").map(PathBuf::from);
        }
        // An explicit TILLR_NO_AUTOSTART (even "0"/"false") wins over the legacy variables.
        let explicit = get("TILLR_NO_AUTOSTART").is_some_and(|v| !v.trim().is_empty());
        if !self.no_autostart
            && !explicit
            && first("NO_AUTOSTART").is_some_and(|v| {
                matches!(
                    v.trim().to_ascii_lowercase().as_str(),
                    "1" | "true" | "yes" | "on"
                )
            })
        {
            self.no_autostart = true;
        }
    }
}

/// `~/.config/tillr/config.json`, or the first existing legacy one (`helm`, then `shellgui`)
/// when the new one is missing.
fn daemon_config_path_in(home: &Path) -> PathBuf {
    let config = home.join(".config");
    let new = config.join("tillr").join("config.json");
    if new.exists() {
        return new;
    }
    ["helm", "shellgui"]
        .iter()
        .map(|n| config.join(n).join("config.json"))
        .find(|p| p.exists())
        .unwrap_or(new)
}

pub fn default_daemon_config_path() -> Option<PathBuf> {
    dirs::home_dir().map(|h| daemon_config_path_in(&h))
}

pub fn resolve_launch_cwd(path_arg: Option<&Path>) -> String {
    let raw = match path_arg {
        Some(p) => {
            if p.is_absolute() {
                p.to_path_buf()
            } else {
                std::env::current_dir()
                    .map(|cwd| cwd.join(p))
                    .unwrap_or_else(|_| p.to_path_buf())
            }
        }
        None => std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")),
    };
    let dir = if raw.is_file() {
        raw.parent().map(Path::to_path_buf).unwrap_or(raw)
    } else {
        raw
    };
    fs::canonicalize(&dir)
        .unwrap_or(dir)
        .to_string_lossy()
        .to_string()
}

pub fn effective_config_path(args: &CliArgs) -> Option<PathBuf> {
    args.config.clone().or_else(default_daemon_config_path)
}

pub fn load_config(args: &CliArgs) -> Result<AppConfig> {
    let config_path = effective_config_path(args);
    load_config_from_path(
        args.url.as_deref(),
        args.token.as_deref(),
        config_path.as_deref(),
    )
}

pub fn load_config_from_path(
    url_override: Option<&str>,
    token_override: Option<&str>,
    config_path: Option<&Path>,
) -> Result<AppConfig> {
    let file_cfg = match config_path {
        Some(path) if path.exists() => {
            let raw = fs::read_to_string(path)
                .with_context(|| format!("Failed to read {}", path.display()))?;
            let parsed: DaemonConfigFile = serde_json::from_str(&raw)
                .with_context(|| format!("Failed to parse {}", path.display()))?;
            Some(parsed)
        }
        _ => None,
    };

    let base_url = if let Some(u) = url_override {
        u.trim_end_matches('/').to_string()
    } else if let Some(ref cfg) = file_cfg {
        let host = if cfg.host == "0.0.0.0" {
            "127.0.0.1"
        } else {
            cfg.host.as_str()
        };
        format!("http://{}:{}", host, cfg.port)
    } else {
        bail!(
            "No daemon URL provided and ~/.config/tillr/config.json not found. Pass --url and --token."
        );
    };

    let auth_token = if let Some(t) = token_override {
        t.to_string()
    } else if let Some(ref cfg) = file_cfg {
        cfg.auth_token.clone()
    } else {
        bail!("No auth token provided and ~/.config/tillr/config.json not found. Pass --token.");
    };

    if auth_token.trim().is_empty() {
        bail!("Auth token cannot be empty");
    }

    Ok(AppConfig {
        base_url,
        auth_token,
        projects_root: file_cfg.and_then(|c| c.projects_root),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn explicit_tillr_no_autostart_beats_legacy() {
        let mut a = CliArgs::try_parse_from(["x"]).unwrap();
        a.apply_legacy_env(|k| match k {
            "TILLR_NO_AUTOSTART" => Some("0".into()),
            "HELM_NO_AUTOSTART" => Some("1".into()),
            _ => None,
        });
        assert!(!a.no_autostart);
    }

    #[test]
    fn legacy_env_fills_only_unset_options() {
        let mut a = CliArgs::try_parse_from(["x", "--url", "http://a"]).unwrap();
        a.apply_legacy_env(|k| Some(format!("legacy-{k}")));
        assert_eq!(a.url.as_deref(), Some("http://a"));
        assert_eq!(a.token.as_deref(), Some("legacy-HELM_TOKEN"));
        assert_eq!(a.config, Some(PathBuf::from("legacy-HELM_CONFIG")));
    }

    #[test]
    fn legacy_env_prefers_helm_over_shellgui() {
        let mut a = CliArgs::try_parse_from(["x"]).unwrap();
        a.apply_legacy_env(|k| match k {
            "SHELLGUI_URL" => Some("http://old".into()),
            "SHELLGUI_NO_AUTOSTART" => Some("1".into()),
            _ => None,
        });
        assert_eq!(a.url.as_deref(), Some("http://old"));
        assert!(a.no_autostart);
        let mut b = CliArgs::try_parse_from(["x"]).unwrap();
        b.apply_legacy_env(|k| match k {
            "HELM_URL" => Some("http://helm".into()),
            "SHELLGUI_URL" => Some("http://old".into()),
            _ => None,
        });
        assert_eq!(b.url.as_deref(), Some("http://helm"));
        assert!(!b.no_autostart);
    }

    #[test]
    fn config_path_prefers_new_dir_and_falls_back_to_legacy() {
        let home = std::env::temp_dir().join(format!("tillr-cfg-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&home);
        let new = home.join(".config/tillr/config.json");
        let helm = home.join(".config/helm/config.json");
        let legacy = home.join(".config/shellgui/config.json");
        assert_eq!(daemon_config_path_in(&home), new);
        fs::create_dir_all(legacy.parent().unwrap()).unwrap();
        fs::write(&legacy, "{}").unwrap();
        assert_eq!(daemon_config_path_in(&home), legacy);
        fs::create_dir_all(helm.parent().unwrap()).unwrap();
        fs::write(&helm, "{}").unwrap();
        assert_eq!(daemon_config_path_in(&home), helm);
        fs::create_dir_all(new.parent().unwrap()).unwrap();
        fs::write(&new, "{}").unwrap();
        assert_eq!(daemon_config_path_in(&home), new);
        let _ = fs::remove_dir_all(&home);
    }
}
