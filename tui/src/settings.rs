//! `/quota` and `/settings`: pure popup builders and the small text-input modal.

use crate::popup::{ItemKind, Popup, PopupItem};
use crate::protocol::{
    AgentQuota, HandoffConfigResponse, ProviderKeyInfo, QuotaResponse, SystemMetricsResponse,
    UpdateEnergySettingsRequest, UpdateHandoffConfigRequest,
};
use crossterm::event::{KeyCode, KeyEvent, KeyModifiers};

/// Id of rows that only display information.
pub const NOOP: &str = "noop";

fn info(label: impl Into<String>, value: impl Into<String>) -> PopupItem {
    PopupItem::action(label, NOOP).with_value(value)
}

fn submenu(label: &str, value: Option<String>, children: Vec<PopupItem>) -> PopupItem {
    PopupItem {
        value,
        ..PopupItem::new(label, ItemKind::Submenu(children))
    }
}

/// `42% (14:30)`, `42%`, or `--` when the daemon has no value. Values are *remaining* percent,
/// the same convention as the header quota pills.
fn window(pct: Option<f64>, resets: Option<&str>) -> String {
    let Some(p) = pct else {
        return "--".to_string();
    };
    match resets.map(str::trim).filter(|r| !r.is_empty()) {
        Some(r) => format!("{p:.0}% ({r})"),
        None => format!("{p:.0}%"),
    }
}

fn quota_value(q: &AgentQuota) -> String {
    format!(
        "5h {} · wk {}",
        window(q.five_hour_remaining, q.five_hour_resets.as_deref()),
        window(q.weekly_remaining, q.weekly_resets.as_deref())
    )
}

fn push_agent_quota(items: &mut Vec<PopupItem>, name: &str, q: &AgentQuota) {
    items.push(info(name, quota_value(q)));
    if let Some(s) = &q.secondary {
        items.push(info(
            format!("  + {}", s.label),
            format!(
                "5h {} · wk {}",
                window(s.five_hour_remaining, s.five_hour_resets.as_deref()),
                window(s.weekly_remaining, s.weekly_resets.as_deref())
            ),
        ));
    }
    if let Some(e) = q.error.as_deref().map(str::trim).filter(|e| !e.is_empty()) {
        items.push(info(format!("  ⚠ {name}: {e}"), ""));
    }
}

/// Read-only `/quota` popup.
pub fn quota_popup(q: Option<&QuotaResponse>) -> Popup {
    let mut items = Vec::new();
    match q {
        None => items.push(info("Loading quota...", "")),
        Some(q) => {
            push_agent_quota(&mut items, "agy", &q.agy);
            push_agent_quota(&mut items, "claude", &q.claude);
            items.push(info("codex / opencode", "n/a"));
        }
    }
    Popup::new("Quota (% remaining)", items).with_hint(" R refresh · Esc close")
}

fn hms(secs: u64) -> String {
    format!("{}h {}m", secs / 3600, (secs % 3600) / 60)
}

fn key_status(k: &ProviderKeyInfo) -> String {
    let masked = k.masked_key.as_deref().unwrap_or("");
    match k.source.as_str() {
        "config" => format!("configured {masked}").trim().to_string(),
        "env" => format!("env {masked}").trim().to_string(),
        _ if k.agent == "native" => "API key / Local".to_string(),
        _ => match k.cli_login.as_deref() {
            Some("logged-in") => "subscription, CLI signed in".to_string(),
            Some("logged-out") => "CLI signed out".to_string(),
            _ => "subscription / CLI".to_string(),
        },
    }
}

/// Actions for one provider: "Clear key" only exists for keys stored in the daemon config;
/// env-provided keys are shown as a read-only hint.
fn provider_key_actions(k: &ProviderKeyInfo) -> Vec<PopupItem> {
    let mut v = vec![PopupItem::action("Set key", format!("key:set:{}", k.agent))];
    match k.source.as_str() {
        "config" => v.push(PopupItem::action(
            "Clear key",
            format!("key:clear:{}", k.agent),
        )),
        "env" => v.push(info(format!("From env ({})", k.env_var), "")),
        _ => {}
    }
    v
}

/// Everything the `/settings` popup displays.
pub struct SettingsData<'a> {
    pub system: Option<&'a SystemMetricsResponse>,
    pub online: bool,
    pub url: &'a str,
    pub projects_root: Option<&'a str>,
    pub unread: usize,
    pub keys: Option<&'a [ProviderKeyInfo]>,
    pub handoff: Option<&'a HandoffConfigResponse>,
    pub remote: Option<&'a crate::protocol::RemoteAccessStatus>,
    pub conn: &'a crate::connection::ConnectionUi,
    pub ext: crate::extensions::ExtensionsData<'a>,
    pub vim_mode: bool,
}

/// Position of the Extensions entry in the settings root.
pub const EXTENSIONS_INDEX: usize = 1;

pub fn settings_popup(d: &SettingsData) -> Popup {
    let system = match d.system {
        None => submenu(
            "System",
            Some("loading...".into()),
            vec![info("Loading...", "")],
        ),
        Some(s) => {
            let cpu = s
                .cpu
                .usage_percent
                .map(|v| format!("{v:.0}%"))
                .unwrap_or_else(|| "n/a".into());
            let reset =
                |label: &str, id: &str| PopupItem::action(label, format!("energy:reset:{id}"));
            let keep_awake_row = match &s.keep_awake {
                Some(ka) if !ka.supported => {
                    let desc = match &ka.error {
                        Some(err) => format!("Prevent sleep and hibernation · {err}"),
                        None => "Prevent sleep and hibernation".to_string(),
                    };
                    info("Keep awake", "[unsupported]").with_desc(desc)
                }
                Some(ka) => {
                    let desc = match &ka.error {
                        Some(err) => format!("Prevent sleep and hibernation · {err}"),
                        None => "Prevent sleep and hibernation".to_string(),
                    };
                    PopupItem::action("Keep awake", "system:keep-awake")
                        .with_value(if ka.enabled { "[on]" } else { "[off]" })
                        .with_desc(desc)
                }
                None => {
                    info("Keep awake", "[unavailable]").with_desc("Prevent sleep and hibernation")
                }
            };
            submenu(
                "System",
                Some(s.hostname.clone()),
                vec![
                    info(
                        "Host",
                        format!("{} · up {}", s.hostname, hms(s.uptime_seconds)),
                    ),
                    keep_awake_row,
                    info(
                        "CPU / RAM",
                        format!("{cpu} · {:.0}%", s.memory.used_percent),
                    ),
                    PopupItem::action("Price per kWh", "energy:price")
                        .with_value(format!("€{:.3}", s.energy.price_per_kwh)),
                    PopupItem::action("Extra watts", "energy:watts")
                        .with_value(format!("{:.0} W", s.power.overhead_watts)),
                    submenu(
                        "Reset energy",
                        None,
                        vec![
                            reset("Today", "today"),
                            reset("This month", "month"),
                            reset("All time", "all"),
                        ],
                    ),
                ],
            )
        }
    };
    let kind = if crate::connection::is_loopback_url(d.url) {
        "local"
    } else {
        "remote"
    };
    let status = format!(
        "{} · {kind} ({})",
        if d.online { "connected" } else { "offline" },
        d.conn.source.label()
    );
    let mut conn_items = vec![info("Status", status.clone())];
    if d.conn.overridden() {
        conn_items.push(info("Daemon URL", d.url));
        conn_items.push(info(
            "Remote connection",
            format!("Overridden by {}", d.conn.source.label()),
        ));
    } else {
        let c = d.conn;
        let mode = if c.remote {
            "Remote daemon"
        } else {
            "Local daemon"
        };
        let url = if c.url.is_empty() { "not set" } else { &c.url };
        let token = if c.token.is_empty() {
            "not set".to_string()
        } else {
            "•".repeat(6)
        };
        conn_items.push(PopupItem::action("Mode", "conn:mode").with_value(mode));
        if c.remote {
            conn_items.push(PopupItem::action("Remote URL", "conn:url").with_value(url));
            conn_items.push(PopupItem::action("Remote token", "conn:token").with_value(token));
            conn_items.push(PopupItem::action("Paste pairing URI…", "conn:pair"));
        }
        if let Some((ok, text)) = &c.result {
            conn_items.push(info(if *ok { "Result" } else { "Error" }, text));
        }
        let busy = |label: &str, id: &str| {
            if c.busy {
                info(label, "working…")
            } else {
                PopupItem::action(label, id)
            }
        };
        conn_items.push(busy("Test connection", "conn:test"));
        conn_items.push(busy("Apply & reconnect", "conn:apply"));
    }
    // The Android app / pairing entry lives with the rest of remote access.
    conn_items.push(if kind == "remote" {
        info("Android app", "Managed on the remote machine")
    } else {
        PopupItem::action("Android app / pairing", "remote:open")
            .with_value(crate::remote::row_value(d.remote))
    });
    // Last row, so it never moves the other rows under the cursor.
    let c = d.conn;
    if !c.overridden() && c.remote && crate::connection::is_cleartext_remote(&c.url) {
        conn_items.push(info(
            "⚠ Not encrypted: your token can be read on the network.",
            "",
        ));
    }
    let connection = submenu("Remote access", Some(status), conn_items);
    let app = submenu(
        "App",
        None,
        vec![
            info("Projects folder", d.projects_root.unwrap_or("unknown")),
            PopupItem::action("Vim mode in prompt (Esc: NORMAL)", "app:vim")
                .with_value(if d.vim_mode { "On" } else { "Off" }),
        ],
    );
    let notifications = submenu(
        "Notifications",
        Some(format!("{} unread", d.unread)),
        vec![
            info("Unread", d.unread.to_string()),
            PopupItem::action("Mark all read", "notif:all"),
        ],
    );
    // Models: per-provider API keys (the model itself is chosen with /model).
    let keys = match d.keys {
        None => submenu(
            "Models",
            Some("loading...".into()),
            vec![info("Loading...", "")],
        ),
        Some([]) => submenu("Models", None, vec![info("No providers", "")]),
        Some(keys) => submenu(
            "Models",
            Some("provider keys".into()),
            keys.iter()
                .map(|k| submenu(&k.agent, Some(key_status(k)), provider_key_actions(k)))
                .collect(),
        ),
    };
    let handoff = match d.handoff {
        None => submenu(
            "Handoff",
            Some("loading...".into()),
            vec![info("Loading...", "")],
        ),
        Some(h) => submenu(
            "Handoff",
            Some(format!("{} · {}%", h.mode.label(), h.threshold_pct.round())),
            vec![
                PopupItem::action("Mode (off / ask / auto)", "handoff:mode")
                    .with_value(h.mode.label()),
                PopupItem::action("Threshold %", "handoff:threshold")
                    .with_value(format!("{}%", h.threshold_pct.round())),
                info("Vault", &h.vault_path),
            ],
        ),
    };
    let ext_tabs = crate::extensions::view_tabs(
        if d.ext.all {
            crate::extensions::ExtView::All
        } else {
            crate::extensions::ExtView::Engine
        },
        d.ext.agent,
    );
    Popup::new(
        "Settings",
        vec![
            keys,
            crate::extensions::extensions_menu(&d.ext),
            handoff,
            system,
            connection,
            notifications,
            app,
        ],
    )
    .with_level_header(
        vec![EXTENSIONS_INDEX],
        crate::extensions::TITLE,
        crate::extensions::LIST_HINT,
    )
    .with_tabs(ext_tabs)
    .with_scope(vec![EXTENSIONS_INDEX], "all chats")
    .with_slash_search()
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum InputKind {
    Price,
    Watts,
    ProviderKey(String),
    HandoffThreshold,
    RemoteUrl,
    RemoteToken,
    Pairing,
    /// Add (`edit: None`) or edit a tillr-managed MCP server in `scope`.
    McpServer {
        scope: String,
        edit: Option<String>,
    },
    SkillName,
    SkillDescription {
        name: String,
    },
    SkillInstructions {
        name: String,
        description: String,
    },
}

/// What a confirmed input asks the app to send.
#[derive(Debug, Clone, PartialEq)]
pub enum InputSubmit {
    Energy(UpdateEnergySettingsRequest),
    Key {
        agent: String,
        key: String,
    },
    Handoff(UpdateHandoffConfigRequest),
    RemoteUrl(String),
    RemoteToken(String),
    Pairing(String),
    Mcp {
        scope: String,
        edit: bool,
        name: String,
        server: crate::protocol::ManagedMcpServer,
    },
    SkillName(String),
    SkillDescription {
        name: String,
        description: String,
    },
    Skill(crate::protocol::CreateSharedSkillRequest),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum InputOutcome {
    None,
    Cancel,
    Submit,
}

/// Single-line text input shown over the settings popup.
#[derive(Debug, Clone)]
pub struct InputModal {
    pub kind: InputKind,
    pub title: String,
    pub prompt: String,
    pub buf: String,
    pub masked: bool,
    pub error: Option<String>,
    /// Id of the settings mutation this modal submitted, while it is in flight.
    pub req_id: Option<u64>,
    /// Settings popup position to return to.
    pub back: (Vec<usize>, usize),
}

impl InputModal {
    pub fn new(kind: InputKind, initial: &str, back: (Vec<usize>, usize)) -> Self {
        let (title, prompt, masked) = match &kind {
            InputKind::Price => (
                "Energy price",
                "Price per kWh in EUR (0 - 100)".to_string(),
                false,
            ),
            InputKind::Watts => (
                "Extra watts",
                "Extra power draw in W (0 - 500)".to_string(),
                false,
            ),
            InputKind::ProviderKey(a) => ("Provider key", format!("API key for {a}"), true),
            InputKind::RemoteUrl => (
                "Remote URL",
                "Daemon URL (http://host:7890)".to_string(),
                false,
            ),
            InputKind::RemoteToken => (
                "Remote token",
                "Bearer token of the remote daemon".to_string(),
                true,
            ),
            InputKind::Pairing => (
                "Pairing URI",
                "tillr://host:7890?token=..., tillrs://host?token=... or a URL".to_string(),
                true,
            ),
            InputKind::McpServer { scope, edit } => (
                if edit.is_some() {
                    "Edit MCP server"
                } else {
                    "Add MCP server"
                },
                if edit.is_some() {
                    format!("command [args...] | https://url  ({scope})")
                } else {
                    format!("name command [args...] | name https://url  ({scope})")
                },
                false,
            ),
            InputKind::SkillName => (
                "New skill (1/3)",
                "Name: lowercase letters, digits, single hyphens".to_string(),
                false,
            ),
            InputKind::SkillDescription { name } => (
                "New skill (2/3)",
                format!("Description of {name}: when to use it"),
                false,
            ),
            InputKind::SkillInstructions { name, .. } => (
                "New skill (3/3)",
                format!("Instructions of {name} (Markdown, paste keeps lines)"),
                false,
            ),
            InputKind::HandoffThreshold => (
                "Handoff threshold",
                "Context usage % that triggers a handoff (10 - 95)".to_string(),
                false,
            ),
        };
        Self {
            kind,
            title: title.to_string(),
            prompt,
            buf: initial.to_string(),
            masked,
            error: None,
            req_id: None,
            back,
        }
    }

    pub fn push_str(&mut self, text: &str) {
        // Only the skill body is multi-line.
        let multiline = matches!(self.kind, InputKind::SkillInstructions { .. });
        let text = text.replace("\r\n", "\n").replace('\r', "\n");
        self.buf.extend(
            text.chars()
                .filter(|&c| !c.is_control() || (multiline && c == '\n')),
        );
        self.error = None;
    }

    pub fn handle_key(&mut self, key: KeyEvent) -> InputOutcome {
        match (key.code, key.modifiers) {
            (KeyCode::Esc, _) => return InputOutcome::Cancel,
            (KeyCode::Enter, _) => return InputOutcome::Submit,
            (KeyCode::Backspace, _) => {
                self.buf.pop();
                self.error = None;
            }
            (KeyCode::Char('u'), KeyModifiers::CONTROL) => {
                self.buf.clear();
                self.error = None;
            }
            (KeyCode::Char(c), m) if !m.intersects(KeyModifiers::CONTROL | KeyModifiers::ALT) => {
                self.push_str(&c.to_string());
            }
            _ => {}
        }
        InputOutcome::None
    }

    /// Validates the buffer into the request to send.
    pub fn validate(&self) -> Result<InputSubmit, String> {
        let num = |max: f64| -> Result<f64, String> {
            let v: f64 = self
                .buf
                .trim()
                .replace(',', ".")
                .parse()
                .map_err(|_| "Enter a number".to_string())?;
            if !v.is_finite() || !(0.0..=max).contains(&v) {
                return Err(format!("Must be between 0 and {max}"));
            }
            Ok(v)
        };
        let required = || match self.buf.trim() {
            "" => Err("Value cannot be empty".to_string()),
            v => Ok(v.to_string()),
        };
        match &self.kind {
            InputKind::SkillName => {
                let name = self.buf.trim();
                if !crate::extensions::valid_skill_name(name) {
                    return Err("Lowercase letters, digits, single hyphens, max 64".to_string());
                }
                Ok(InputSubmit::SkillName(name.to_string()))
            }
            InputKind::SkillDescription { name } => Ok(InputSubmit::SkillDescription {
                name: name.clone(),
                description: required()?,
            }),
            InputKind::SkillInstructions { name, description } => Ok(InputSubmit::Skill(
                crate::protocol::CreateSharedSkillRequest {
                    name: name.clone(),
                    description: description.clone(),
                    instructions: required()?,
                },
            )),
            InputKind::McpServer { scope, edit } => {
                // Editing never renames: the daemon keys redacted secrets by server id.
                let (name, server) = match edit {
                    Some(name) => (name.clone(), crate::extensions::parse_target(&self.buf)?),
                    None => crate::extensions::parse_server_line(&self.buf)?,
                };
                Ok(InputSubmit::Mcp {
                    scope: scope.clone(),
                    edit: edit.is_some(),
                    name,
                    server,
                })
            }
            InputKind::Price => Ok(InputSubmit::Energy(UpdateEnergySettingsRequest {
                price_per_kwh: Some(num(100.0)?),
                ..Default::default()
            })),
            InputKind::Watts => Ok(InputSubmit::Energy(UpdateEnergySettingsRequest {
                overhead_watts: Some(num(500.0)?),
                ..Default::default()
            })),
            InputKind::HandoffThreshold => {
                let v: u32 = self
                    .buf
                    .trim()
                    .parse()
                    .map_err(|_| "Enter a whole number".to_string())?;
                if !(10..=95).contains(&v) {
                    return Err("Must be between 10 and 95".to_string());
                }
                Ok(InputSubmit::Handoff(UpdateHandoffConfigRequest {
                    threshold_pct: Some(v),
                    ..Default::default()
                }))
            }
            InputKind::RemoteUrl | InputKind::RemoteToken | InputKind::Pairing => {
                let v = self.buf.trim().to_string();
                if v.is_empty() {
                    return Err("Value cannot be empty".to_string());
                }
                Ok(match self.kind {
                    InputKind::RemoteUrl => InputSubmit::RemoteUrl(v),
                    InputKind::RemoteToken => InputSubmit::RemoteToken(v),
                    _ => InputSubmit::Pairing(v),
                })
            }
            InputKind::ProviderKey(agent) => {
                let key = self.buf.trim();
                if key.is_empty() {
                    return Err("Key cannot be empty".to_string());
                }
                Ok(InputSubmit::Key {
                    agent: agent.clone(),
                    key: key.to_string(),
                })
            }
        }
    }

    /// Text shown in the input line (masked keys are drawn as bullets).
    pub fn display(&self) -> String {
        if self.masked {
            "•".repeat(self.buf.chars().count())
        } else {
            self.buf.replace('\n', "↵")
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::connection::Source;
    use crate::protocol::QuotaBreakdown;

    fn agent_quota() -> AgentQuota {
        AgentQuota {
            five_hour_remaining: Some(42.0),
            weekly_remaining: Some(18.0),
            five_hour_resets: Some("14:30".into()),
            weekly_resets: Some("Mon".into()),
            secondary: None,
            updated_at: String::new(),
            error: None,
        }
    }

    fn labels(p: &Popup) -> Vec<(String, Option<String>)> {
        p.items()
            .iter()
            .map(|i| (i.label.clone(), i.value.clone()))
            .collect()
    }

    #[test]
    fn quota_rows_cover_secondary_error_and_na() {
        let mut agy = agent_quota();
        agy.secondary = Some(QuotaBreakdown {
            label: "Claude via agy".into(),
            five_hour_remaining: Some(60.0),
            weekly_remaining: Some(30.0),
            five_hour_resets: None,
            weekly_resets: None,
        });
        let mut claude = agent_quota();
        claude.five_hour_remaining = None;
        claude.error = Some("boom".into());
        let q = QuotaResponse { agy, claude };
        let rows = labels(&quota_popup(Some(&q)));
        assert_eq!(rows[0].0, "agy");
        assert_eq!(rows[0].1.as_deref(), Some("5h 42% (14:30) · wk 18% (Mon)"));
        assert_eq!(rows[1].0, "  + Claude via agy");
        assert_eq!(rows[1].1.as_deref(), Some("5h 60% · wk 30%"));
        assert_eq!(rows[2].1.as_deref(), Some("5h -- · wk 18% (Mon)"));
        assert!(rows[3].0.contains("⚠ claude: boom"));
        assert_eq!(rows[4], ("codex / opencode".into(), Some("n/a".into())));
        assert_eq!(quota_popup(None).items().len(), 1);
    }

    #[test]
    fn connection_rows_follow_source_and_mode() {
        let rows = |url: &str, c: &crate::connection::ConnectionUi| {
            let p = settings_popup(&SettingsData {
                system: None,
                online: true,
                url,
                projects_root: None,
                unread: 0,
                keys: None,
                handoff: None,
                remote: None,
                conn: c,
                ext: crate::extensions::ExtensionsData {
                    all: true,
                    shared: None,
                    shared_unsupported: false,
                    shared_error: None,
                    agent: crate::protocol::AgentType::Claude,
                    catalog: None,
                    config: None,
                },
                vim_mode: false,
            });
            let ItemKind::Submenu(items) = &p.items()[4].kind else {
                panic!("remote access submenu");
            };
            let remote = items
                .iter()
                .find(|i| i.label.starts_with("Android app"))
                .unwrap()
                .clone();
            (
                items.iter().map(|i| i.label.clone()).collect::<Vec<_>>(),
                remote,
            )
        };
        let flag = crate::connection::ConnectionUi::new(Default::default(), Source::Config);
        assert_eq!(flag.source.label(), "--config");
        let (labels, _) = rows("http://127.0.0.1:1", &flag);
        assert!(labels.contains(&"Remote connection".to_string()));
        assert!(!labels.contains(&"Apply & reconnect".to_string()));
        let mut c = crate::connection::ConnectionUi::new(Default::default(), Source::Local);
        c.remote = true;
        let warned = |url: &str, c: &mut crate::connection::ConnectionUi| {
            c.url = url.into();
            let (labels, _) = rows("http://127.0.0.1:1", c);
            labels.last().unwrap().contains("Not encrypted")
        };
        assert!(warned("http://192.168.1.5:7890", &mut c));
        assert!(!warned("http://100.64.0.1:7890", &mut c));
        assert!(!warned("", &mut c));
        c.url.clear();
        let (labels, remote) = rows("http://100.1.2.3:7890", &c);
        for l in [
            "Remote URL",
            "Remote token",
            "Paste pairing URI…",
            "Apply & reconnect",
        ] {
            assert!(labels.contains(&l.to_string()), "{l}");
        }
        assert_eq!(
            remote.value.as_deref(),
            Some("Managed on the remote machine")
        );
    }

    #[test]
    fn settings_popup_has_four_sections_and_key_actions() {
        let keys = vec![
            ProviderKeyInfo {
                agent: "claude".into(),
                env_var: "X".into(),
                configured: true,
                source: "config".into(),
                masked_key: Some("sk-…abcd".into()),
                cli_login: None,
            },
            ProviderKeyInfo {
                agent: "codex".into(),
                env_var: "Y".into(),
                configured: false,
                source: "none".into(),
                masked_key: None,
                cli_login: None,
            },
        ];
        let p = settings_popup(&SettingsData {
            system: None,
            online: true,
            url: "http://x:1",
            projects_root: Some("/p"),
            unread: 3,
            keys: Some(&keys),
            handoff: Some(&HandoffConfigResponse {
                mode: crate::protocol::HandoffMode::Ask,
                threshold_pct: 70.0,
                vault_path: "/v".into(),
            }),
            remote: None,
            conn: &crate::connection::ConnectionUi::new(Default::default(), Source::Local),
            ext: crate::extensions::ExtensionsData {
                all: true,
                shared: None,
                shared_unsupported: false,
                shared_error: None,
                agent: crate::protocol::AgentType::Claude,
                catalog: None,
                config: None,
            },
            vim_mode: false,
        });
        let names: Vec<_> = p.items().iter().map(|i| i.label.as_str()).collect();
        assert_eq!(
            names,
            [
                "Models",
                "Extensions",
                "Handoff",
                "System",
                "Remote access",
                "Notifications",
                "App"
            ]
        );
        assert_eq!(p.items()[2].value.as_deref(), Some("ask · 70%"));
        assert_eq!(
            p.items()[4].value.as_deref(),
            Some("connected · remote (local)")
        );
        assert_eq!(p.items()[5].value.as_deref(), Some("3 unread"));
        let ItemKind::Submenu(agents) = &p.items()[0].kind else {
            panic!("keys submenu");
        };
        assert_eq!(agents[0].value.as_deref(), Some("configured sk-…abcd"));
        assert_eq!(agents[1].value.as_deref(), Some("subscription / CLI"));
        let ItemKind::Submenu(acts) = &agents[0].kind else {
            panic!("agent submenu");
        };
        assert!(matches!(&acts[0].kind, ItemKind::Action(id) if id == "key:set:claude"));
        assert!(matches!(&acts[1].kind, ItemKind::Action(id) if id == "key:clear:claude"));
        // Unconfigured keys have nothing to clear.
        let ItemKind::Submenu(acts) = &agents[1].kind else {
            panic!("agent submenu");
        };
        assert_eq!(acts.len(), 1);
        // Env keys show a read-only hint instead of a clear action.
        let env = ProviderKeyInfo {
            agent: "agy".into(),
            env_var: "AGY_KEY".into(),
            configured: true,
            source: "env".into(),
            masked_key: None,
            cli_login: None,
        };
        let acts = provider_key_actions(&env);
        assert_eq!(acts.len(), 2);
        assert_eq!(acts[1].label, "From env (AGY_KEY)");
        assert!(matches!(&acts[1].kind, ItemKind::Action(id) if id == NOOP));

        // Keyless providers surface the CLI login state.
        let signed_in = ProviderKeyInfo {
            agent: "codex".into(),
            env_var: "OPENAI_API_KEY".into(),
            configured: false,
            source: "none".into(),
            masked_key: None,
            cli_login: Some("logged-in".into()),
        };
        assert_eq!(key_status(&signed_in), "subscription, CLI signed in");
        let signed_out = ProviderKeyInfo {
            cli_login: Some("logged-out".into()),
            ..signed_in
        };
        assert_eq!(key_status(&signed_out), "CLI signed out");
    }

    #[test]
    fn energy_request_serializes_only_set_fields() {
        let price = UpdateEnergySettingsRequest {
            price_per_kwh: Some(0.25),
            ..Default::default()
        };
        assert_eq!(
            serde_json::to_string(&price).unwrap(),
            r#"{"pricePerKwh":0.25}"#
        );
        let reset = UpdateEnergySettingsRequest {
            reset: Some("month".into()),
            ..Default::default()
        };
        assert_eq!(
            serde_json::to_string(&reset).unwrap(),
            r#"{"reset":"month"}"#
        );
        let w = UpdateEnergySettingsRequest {
            overhead_watts: Some(12.0),
            ..Default::default()
        };
        assert_eq!(
            serde_json::to_string(&w).unwrap(),
            r#"{"overheadWatts":12.0}"#
        );
    }

    #[test]
    fn provider_key_body_is_null_when_clearing() {
        use crate::protocol::SetProviderKeyRequest;
        let clear = SetProviderKeyRequest { api_key: None };
        assert_eq!(serde_json::to_string(&clear).unwrap(), r#"{"apiKey":null}"#);
        let set = SetProviderKeyRequest {
            api_key: Some("k".into()),
        };
        assert_eq!(serde_json::to_string(&set).unwrap(), r#"{"apiKey":"k"}"#);
    }

    fn input(kind: InputKind, text: &str) -> InputModal {
        let mut m = InputModal::new(kind, "", (vec![], 0));
        m.push_str(text);
        m
    }

    #[test]
    fn input_validates_ranges_and_empty_keys() {
        assert_eq!(
            input(InputKind::Price, "0,25").validate(),
            Ok(InputSubmit::Energy(UpdateEnergySettingsRequest {
                price_per_kwh: Some(0.25),
                ..Default::default()
            }))
        );
        assert!(input(InputKind::Price, "101").validate().is_err());
        assert!(input(InputKind::Price, "-1").validate().is_err());
        assert!(input(InputKind::Price, "abc").validate().is_err());
        assert!(input(InputKind::Watts, "500").validate().is_ok());
        assert!(input(InputKind::Watts, "501").validate().is_err());
        assert!(
            input(InputKind::ProviderKey("claude".into()), "  ")
                .validate()
                .is_err()
        );
        assert_eq!(
            input(InputKind::ProviderKey("claude".into()), " sk-1 ").validate(),
            Ok(InputSubmit::Key {
                agent: "claude".into(),
                key: "sk-1".into()
            })
        );
    }

    #[test]
    fn input_keys_edit_submit_cancel_and_mask() {
        let k = |c| KeyEvent::new(c, KeyModifiers::NONE);
        let mut m = InputModal::new(InputKind::ProviderKey("agy".into()), "", (vec![], 0));
        assert!(m.masked);
        m.handle_key(k(KeyCode::Char('a')));
        m.handle_key(k(KeyCode::Char('b')));
        m.handle_key(k(KeyCode::Backspace));
        assert_eq!(m.buf, "a");
        assert_eq!(m.display(), "•");
        m.push_str("x\ny");
        assert_eq!(m.buf, "axy");
        assert_eq!(m.handle_key(k(KeyCode::Enter)), InputOutcome::Submit);
        assert_eq!(m.handle_key(k(KeyCode::Esc)), InputOutcome::Cancel);
    }

    #[test]
    fn handoff_threshold_input_validates_range() {
        let mut m = InputModal::new(InputKind::HandoffThreshold, "80", (vec![4], 1));
        assert_eq!(
            m.validate(),
            Ok(InputSubmit::Handoff(UpdateHandoffConfigRequest {
                threshold_pct: Some(80),
                ..Default::default()
            }))
        );
        m.buf = "5".into();
        assert!(m.validate().is_err());
        m.buf = "abc".into();
        assert!(m.validate().is_err());
    }

    fn system_with_keep_awake(
        keep_awake: Option<crate::protocol::KeepAwakeStatus>,
    ) -> SystemMetricsResponse {
        serde_json::from_value(serde_json::json!({
            "timestamp": "t",
            "hostname": "host",
            "uptimeSeconds": 100,
            "cpu": {"usagePercent": 5.0, "cores": 4, "loadAvg": [0.1, 0.2, 0.3]},
            "memory": {"usedBytes": 1000, "totalBytes": 4000, "usedPercent": 25.0},
            "temperatures": {"cpuC": 40.0, "gpuC": null, "nvmeC": null},
            "fanRpm": null,
            "battery": {"present": false, "acOnline": true, "status": "Unknown", "capacityPercent": null, "powerWatts": null},
            "power": {"currentWatts": 10.0, "apuWatts": 4.0, "overheadWatts": 6.0, "source": "est"},
            "energy": {
                "pricePerKwh": 0.25, "todayKey": "d", "todayKwh": 0.1, "todayCostEur": 0.025,
                "todaySeconds": 60, "monthKey": "m", "monthKwh": 1.0, "monthCostEur": 0.25,
                "monthSeconds": 600, "projectedDayCostEur": 0.1, "projectedMonthCostEur": 3.0
            },
            "keepAwake": keep_awake.map(|ka| serde_json::json!({
                "enabled": ka.enabled,
                "active": ka.active,
                "supported": ka.supported,
                "backend": ka.backend,
                "error": ka.error,
            })),
        }))
        .unwrap()
    }

    #[test]
    fn system_submenu_shows_keep_awake_states_and_action() {
        let make_popup = |sys: &SystemMetricsResponse| {
            let conn = crate::connection::ConnectionUi::new(Default::default(), Source::Local);
            settings_popup(&SettingsData {
                system: Some(sys),
                online: true,
                url: "http://x:1",
                projects_root: Some("/p"),
                unread: 0,
                keys: None,
                handoff: None,
                remote: None,
                conn: &conn,
                ext: crate::extensions::ExtensionsData {
                    all: true,
                    shared: None,
                    shared_unsupported: false,
                    shared_error: None,
                    agent: crate::protocol::AgentType::Claude,
                    catalog: None,
                    config: None,
                },
                vim_mode: false,
            })
        };
        let find_ka = |p: &Popup| -> PopupItem {
            let sys_item = p.items().iter().find(|i| i.label == "System").unwrap();
            let ItemKind::Submenu(items) = &sys_item.kind else {
                panic!("System submenu");
            };
            items
                .iter()
                .find(|i| i.label == "Keep awake")
                .unwrap()
                .clone()
        };

        let on_sys = system_with_keep_awake(Some(crate::protocol::KeepAwakeStatus {
            enabled: true,
            active: true,
            supported: true,
            backend: Some("systemd-inhibit".into()),
            error: Some("warn".into()),
        }));
        let on_item = find_ka(&make_popup(&on_sys));
        assert_eq!(on_item.value.as_deref(), Some("[on]"));
        assert!(matches!(on_item.kind, ItemKind::Action(ref a) if a == "system:keep-awake"));
        assert_eq!(
            on_item.desc.as_deref(),
            Some("Prevent sleep and hibernation · warn")
        );

        let unsup_sys = system_with_keep_awake(Some(crate::protocol::KeepAwakeStatus {
            enabled: false,
            active: false,
            supported: false,
            backend: None,
            error: None,
        }));
        let unsup_item = find_ka(&make_popup(&unsup_sys));
        assert_eq!(unsup_item.value.as_deref(), Some("[unsupported]"));
        assert!(matches!(unsup_item.kind, ItemKind::Action(ref a) if a == NOOP));
    }
}
