use anyhow::{Context, Result, bail};
use clap::Parser;
use serde::Deserialize;
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Debug, Parser)]
#[command(
    name = "tillr",
    version,
    about = "Helm Desktop — Fast native Rust GUI for the Helm daemon"
)]
pub struct CliArgs {
    /// Daemon base URL (e.g. http://127.0.0.1:7890)
    #[arg(long, env = "HELM_URL")]
    pub url: Option<String>,

    /// Do not auto-start a local tillr-daemon when none is running
    #[arg(long, env = "HELM_NO_AUTOSTART")]
    pub no_autostart: bool,

    /// Bearer auth token
    #[arg(long, env = "HELM_TOKEN")]
    pub token: Option<String>,

    /// Path to daemon config.json (defaults to ~/.config/helm/config.json)
    #[arg(long, env = "HELM_CONFIG")]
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
    /// Fills unset options from the pre-rename `SHELLGUI_*` env vars (`HELM_*` wins via clap).
    pub fn with_legacy_env(mut self) -> Self {
        self.apply_legacy_env(|k| std::env::var(k).ok());
        self
    }

    fn apply_legacy_env(&mut self, get: impl Fn(&str) -> Option<String>) {
        if self.url.is_none() {
            self.url = get("SHELLGUI_URL");
        }
        if self.token.is_none() {
            self.token = get("SHELLGUI_TOKEN");
        }
        if self.config.is_none() {
            self.config = get("SHELLGUI_CONFIG").map(PathBuf::from);
        }
    }
}

/// `~/.config/helm/config.json`, or the legacy `~/.config/shellgui/config.json` when only that exists.
fn daemon_config_path_in(home: &Path) -> PathBuf {
    let new = home.join(".config").join("helm").join("config.json");
    let legacy = home.join(".config").join("shellgui").join("config.json");
    if !new.exists() && legacy.exists() {
        legacy
    } else {
        new
    }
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
            "No daemon URL provided and ~/.config/helm/config.json not found. Pass --url and --token."
        );
    };

    let auth_token = if let Some(t) = token_override {
        t.to_string()
    } else if let Some(ref cfg) = file_cfg {
        cfg.auth_token.clone()
    } else {
        bail!("No auth token provided and ~/.config/helm/config.json not found. Pass --token.");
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
    fn legacy_env_fills_only_unset_options() {
        let mut a = CliArgs::try_parse_from(["x", "--url", "http://a"]).unwrap();
        a.apply_legacy_env(|k| Some(format!("legacy-{k}")));
        assert_eq!(a.url.as_deref(), Some("http://a"));
        assert_eq!(a.token.as_deref(), Some("legacy-SHELLGUI_TOKEN"));
        assert_eq!(a.config, Some(PathBuf::from("legacy-SHELLGUI_CONFIG")));
    }

    #[test]
    fn config_path_prefers_new_dir_and_falls_back_to_legacy() {
        let home = std::env::temp_dir().join(format!("helm-cfg-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&home);
        let new = home.join(".config/helm/config.json");
        let legacy = home.join(".config/shellgui/config.json");
        assert_eq!(daemon_config_path_in(&home), new);
        fs::create_dir_all(legacy.parent().unwrap()).unwrap();
        fs::write(&legacy, "{}").unwrap();
        assert_eq!(daemon_config_path_in(&home), legacy);
        fs::create_dir_all(new.parent().unwrap()).unwrap();
        fs::write(&new, "{}").unwrap();
        assert_eq!(daemon_config_path_in(&home), new);
        let _ = fs::remove_dir_all(&home);
    }
}
