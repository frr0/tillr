use crate::connection::Mode;
use crate::protocol::AgentType;
use anyhow::{Context, Result, bail};
use clap::Parser;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Debug, Parser)]
#[command(
    name = "lazytillr",
    version,
    about = "lazytillr — Terminal UI for the tillr daemon"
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

    /// Subscription for the initial draft chat (agy, claude, opencode, codex, copilot);
    /// overrides the last used one
    #[arg(short = 'a', long, value_parser = parse_agent_arg)]
    pub agent: Option<AgentType>,

    /// Directory to open (defaults to current working directory)
    pub path: Option<PathBuf>,
}

/// Validates the `-a/--agent` value.
pub fn parse_agent_arg(s: &str) -> Result<AgentType, String> {
    AgentType::parse(s).ok_or_else(|| {
        format!(
            "unknown agent '{s}' (expected one of: {})",
            AgentType::ALL.map(|a| a.as_str()).join(", ")
        )
    })
}

/// Local lazytillr state file (`~/.config/lazytillr/state.json`); reads fall back to the
/// pre-rename `~/.config/lazyhelm/state.json` (see `load_state`), writes always go here.
pub fn default_state_path() -> Option<PathBuf> {
    dirs::home_dir().map(|h| h.join(".config").join("lazytillr").join("state.json"))
}

/// Pre-rename location of a `~/.config/lazytillr/state.json` path.
fn legacy_state_path(path: &Path) -> Option<PathBuf> {
    let dir = path.parent()?;
    if dir.file_name()? != "lazytillr" {
        return None;
    }
    Some(dir.with_file_name("lazyhelm").join(path.file_name()?))
}

/// Maximum number of submitted composer commands kept in `state.json`.
pub const MAX_COMMAND_HISTORY: usize = 200;

/// Maximum UTF-8 byte length of a single command history entry.
pub const MAX_COMMAND_HISTORY_ENTRY_BYTES: usize = 16 * 1024;

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StateFile {
    #[serde(default)]
    pub last_agent: Option<AgentType>,
    #[serde(default)]
    pub mode: Mode,
    #[serde(default)]
    pub remote_url: String,
    #[serde(default)]
    pub remote_token: String,
    #[serde(default)]
    pub command_history: Vec<String>,
    #[serde(default)]
    pub vim_mode: bool,
}

/// Drops oversized entries and trims oldest items past `MAX_COMMAND_HISTORY`.
pub fn truncate_command_history(history: &mut Vec<String>) {
    history.retain(|entry| entry.len() <= MAX_COMMAND_HISTORY_ENTRY_BYTES);
    if history.len() > MAX_COMMAND_HISTORY {
        let excess = history.len() - MAX_COMMAND_HISTORY;
        history.drain(..excess);
    }
}

/// Appends a trimmed non-empty entry within `MAX_COMMAND_HISTORY_ENTRY_BYTES`,
/// skipping consecutive duplicates and enforcing `MAX_COMMAND_HISTORY`.
/// Returns `true` when the history was modified.
pub fn push_command_history(history: &mut Vec<String>, text: &str) -> bool {
    let entry = text.trim();
    if entry.is_empty() || entry.len() > MAX_COMMAND_HISTORY_ENTRY_BYTES {
        return false;
    }
    if history.last().map(String::as_str) == Some(entry) {
        return false;
    }
    history.push(entry.to_string());
    truncate_command_history(history);
    true
}

/// The whole state file; missing or unreadable files yield the defaults.
pub fn load_state(path: &Path) -> StateFile {
    let mut state: StateFile = fs::read_to_string(path)
        .or_else(|e| match legacy_state_path(path) {
            Some(legacy) => fs::read_to_string(legacy),
            None => Err(e),
        })
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default();
    truncate_command_history(&mut state.command_history);
    state
}

/// Atomically writes the state file (0600 temp file, then rename).
pub fn save_state(path: &Path, state: &StateFile) -> Result<()> {
    use std::io::Write;
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir)?;
    }
    let tmp = path.with_extension("json.tmp");
    let write = || -> Result<()> {
        let mut opts = fs::OpenOptions::new();
        opts.write(true).create(true).truncate(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut opts, 0o600);
        let mut file = opts.open(&tmp)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            file.set_permissions(fs::Permissions::from_mode(0o600))?;
        }
        file.write_all(serde_json::to_string_pretty(state)?.as_bytes())?;
        file.sync_all()?;
        fs::rename(&tmp, path)?;
        Ok(())
    };
    write().inspect_err(|_| {
        let _ = fs::remove_file(&tmp);
    })?;
    Ok(())
}

/// Last used subscription; `None` when the file is missing or unreadable.
#[cfg(test)]
pub fn load_last_agent(path: &Path) -> Option<AgentType> {
    load_state(path).last_agent
}

/// Persists the last used subscription, keeping the saved connection (best effort).
pub fn save_last_agent(path: &Path, agent: AgentType) -> Result<()> {
    let mut state = load_state(path);
    state.last_agent = Some(agent);
    save_state(path, &state)
}

/// Persists the composer vim-mode setting, keeping the rest of the state.
pub fn save_vim_mode(path: &Path, on: bool) -> Result<()> {
    let mut state = load_state(path);
    state.vim_mode = on;
    save_state(path, &state)
}

/// Appends a command to the on-disk history by merging with the latest `state.json`,
/// preserving entries written by concurrent instances and returning the synced list.
pub fn append_command_history(path: &Path, entry: &str) -> Result<Vec<String>> {
    let mut state = load_state(path);
    if push_command_history(&mut state.command_history, entry) {
        save_state(path, &state)?;
    }
    Ok(state.command_history)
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
pub struct TuiConfig {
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

pub fn load_config(args: &CliArgs) -> Result<TuiConfig> {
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
) -> Result<TuiConfig> {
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

    Ok(TuiConfig {
        base_url,
        auth_token,
        projects_root: file_cfg.and_then(|c| c.projects_root),
    })
}

#[cfg(test)]
mod tests {

    #[test]
    fn vim_mode_defaults_off_and_round_trips() {
        let dir = std::env::temp_dir().join(format!("lazytillr-vimcfg-{}", std::process::id()));
        let path = dir.join("state.json");
        fs::create_dir_all(&dir).unwrap();
        fs::write(&path, r#"{"commandHistory":["a"]}"#).unwrap();
        assert!(!load_state(&path).vim_mode);
        save_vim_mode(&path, true).unwrap();
        let state = load_state(&path);
        assert!(state.vim_mode);
        assert_eq!(state.command_history, ["a"]);
        let _ = fs::remove_dir_all(dir);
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
    fn state_falls_back_to_lazyhelm_but_saves_to_lazytillr() {
        let root = std::env::temp_dir().join(format!("lazytillr-state-fb-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let legacy = root.join("lazyhelm").join("state.json");
        save_last_agent(&legacy, AgentType::Opencode).unwrap();
        let path = root.join("lazytillr").join("state.json");
        assert_eq!(load_last_agent(&path), Some(AgentType::Opencode));
        save_last_agent(&path, AgentType::Claude).unwrap();
        assert_eq!(load_last_agent(&path), Some(AgentType::Claude));
        assert_eq!(load_last_agent(&legacy), Some(AgentType::Opencode));
        let _ = fs::remove_dir_all(&root);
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
    #[test]
    fn agent_flag_is_validated() {
        let a = CliArgs::try_parse_from(["lazyhelm", "-a", "Claude"]).unwrap();
        assert_eq!(a.agent, Some(AgentType::Claude));
        let a = CliArgs::try_parse_from(["lazyhelm", "--agent", "codex", "/tmp"]).unwrap();
        assert_eq!(a.agent, Some(AgentType::Codex));
        assert_eq!(CliArgs::try_parse_from(["lazyhelm"]).unwrap().agent, None);
        let err = CliArgs::try_parse_from(["lazyhelm", "-a", "gpt"]).unwrap_err();
        assert!(err.to_string().contains("unknown agent 'gpt'"));
    }

    #[test]
    fn command_history_persists_truncates_and_loads_legacy_state() {
        let dir = std::env::temp_dir().join(format!(
            "lazytillr-history-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let path = dir.join("state.json");
        fs::create_dir_all(&dir).unwrap();

        // Legacy state.json lacking commandHistory deserializes cleanly.
        fs::write(
            &path,
            r#"{"lastAgent":"claude","mode":"remote","remoteUrl":"http://x","remoteToken":"tok"}"#,
        )
        .unwrap();
        let legacy = load_state(&path);
        assert_eq!(legacy.last_agent, Some(AgentType::Claude));
        assert_eq!(legacy.remote_url, "http://x");
        assert!(legacy.command_history.is_empty());

        // Appending command history preserves other fields and returns synced list.
        assert_eq!(
            append_command_history(&path, "first").unwrap(),
            vec!["first"]
        );
        assert_eq!(
            append_command_history(&path, "  /help  ").unwrap(),
            vec!["first", "/help"]
        );
        // Consecutive duplicate is skipped.
        assert_eq!(
            append_command_history(&path, "/help").unwrap(),
            vec!["first", "/help"]
        );
        let history = vec!["first".to_string(), "/help".to_string()];
        let loaded = load_state(&path);
        assert_eq!(loaded.last_agent, Some(AgentType::Claude));
        assert_eq!(loaded.remote_url, "http://x");
        assert_eq!(loaded.remote_token, "tok");
        assert_eq!(loaded.command_history, history);

        // Oversized entry is skipped on append and dropped on load.
        let huge = "x".repeat(MAX_COMMAND_HISTORY_ENTRY_BYTES + 1);
        assert_eq!(append_command_history(&path, &huge).unwrap(), history);

        // Saving last agent preserves command history.
        save_last_agent(&path, AgentType::Opencode).unwrap();
        let loaded = load_state(&path);
        assert_eq!(loaded.last_agent, Some(AgentType::Opencode));
        assert_eq!(loaded.command_history, history);

        // Oversized history is truncated from the front on load and on append.
        let mut oversized: Vec<String> = (0..(MAX_COMMAND_HISTORY + 25))
            .map(|i| format!("cmd-{i}"))
            .collect();
        oversized.push(huge);
        let raw_oversized = serde_json::to_string(&StateFile {
            command_history: oversized,
            ..Default::default()
        })
        .unwrap();
        fs::write(&path, raw_oversized).unwrap();
        let loaded = load_state(&path);
        assert_eq!(loaded.command_history.len(), MAX_COMMAND_HISTORY);
        assert_eq!(loaded.command_history[0], "cmd-25");
        assert_eq!(
            loaded.command_history.last().map(String::as_str),
            Some("cmd-224")
        );

        let appended = append_command_history(&path, "cmd-225").unwrap();
        assert_eq!(appended.len(), MAX_COMMAND_HISTORY);
        assert_eq!(appended[0], "cmd-26");
        assert_eq!(appended.last().map(String::as_str), Some("cmd-225"));

        // Concurrent instance write on disk is preserved on next append.
        let mut external = load_state(&path);
        external.command_history.push("from-other-instance".into());
        save_state(&path, &external).unwrap();
        let synced = append_command_history(&path, "from-this-instance").unwrap();
        assert_eq!(synced.len(), MAX_COMMAND_HISTORY);
        assert_eq!(
            synced[synced.len() - 2..],
            ["from-other-instance", "from-this-instance"]
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn last_agent_roundtrip_and_missing_file() {
        let dir = std::env::temp_dir().join(format!(
            "lazyhelm-state-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let path = dir.join("nested").join("state.json");
        assert_eq!(load_last_agent(&path), None);
        save_last_agent(&path, AgentType::Opencode).unwrap();
        assert_eq!(load_last_agent(&path), Some(AgentType::Opencode));
        save_last_agent(&path, AgentType::Claude).unwrap();
        assert_eq!(load_last_agent(&path), Some(AgentType::Claude));
        fs::write(&path, "garbage").unwrap();
        assert_eq!(load_last_agent(&path), None);
        let _ = fs::remove_dir_all(&dir);
    }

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
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_config_file(contents: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let path = std::env::temp_dir().join(format!("tillr-tui-test-{nanos}.json"));
        fs::write(&path, contents).unwrap();
        path
    }

    #[test]
    fn loads_from_daemon_config_file() {
        let path = temp_config_file(
            r#"{
              "host": "100.64.0.1",
              "port": 7890,
              "authToken": "secret-123",
              "projectsRoot": "/home/user/projects"
            }"#,
        );
        let cfg = load_config_from_path(None, None, Some(&path)).unwrap();
        let _ = fs::remove_file(&path);

        assert_eq!(cfg.base_url, "http://100.64.0.1:7890");
        assert_eq!(cfg.auth_token, "secret-123");
        assert_eq!(cfg.projects_root.as_deref(), Some("/home/user/projects"));
    }

    #[test]
    fn normalizes_wildcard_host_and_allows_cli_overrides() {
        let path = temp_config_file(
            r#"{
              "host": "0.0.0.0",
              "port": 7890,
              "authToken": "file-token"
            }"#,
        );
        let cfg_default = load_config_from_path(None, None, Some(&path)).unwrap();
        assert_eq!(cfg_default.base_url, "http://127.0.0.1:7890");

        let cfg_override = load_config_from_path(
            Some("http://127.0.0.1:9000/"),
            Some("cli-token"),
            Some(&path),
        )
        .unwrap();
        let _ = fs::remove_file(&path);

        assert_eq!(cfg_override.base_url, "http://127.0.0.1:9000");
        assert_eq!(cfg_override.auth_token, "cli-token");
    }
}
