use anyhow::{Context, Result, bail};
use clap::Parser;
use serde::Deserialize;
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Debug, Parser)]
#[command(
    name = "helm",
    version,
    about = "Helm Desktop — Fast native Rust GUI for ShellGUI daemon"
)]
pub struct CliArgs {
    /// Daemon base URL (e.g. http://127.0.0.1:7890)
    #[arg(long, env = "SHELLGUI_URL")]
    pub url: Option<String>,

    /// Bearer auth token
    #[arg(long, env = "SHELLGUI_TOKEN")]
    pub token: Option<String>,

    /// Path to daemon config.json (defaults to ~/.config/shellgui/config.json)
    #[arg(long, env = "SHELLGUI_CONFIG")]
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

pub fn default_daemon_config_path() -> Option<PathBuf> {
    dirs::home_dir().map(|h| h.join(".config").join("shellgui").join("config.json"))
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

pub fn load_config(args: &CliArgs) -> Result<AppConfig> {
    let config_path = args.config.clone().or_else(default_daemon_config_path);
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
            "No daemon URL provided and ~/.config/shellgui/config.json not found. Pass --url and --token."
        );
    };

    let auth_token = if let Some(t) = token_override {
        t.to_string()
    } else if let Some(ref cfg) = file_cfg {
        cfg.auth_token.clone()
    } else {
        bail!("No auth token provided and ~/.config/shellgui/config.json not found. Pass --token.");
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
