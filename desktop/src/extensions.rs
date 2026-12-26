//! Settings › Extensions: unified catalog rows and managed-MCP editing (pure logic).

use crate::protocol::{
    AgentType, ExtensionItem, ExtensionsResponse, ManagedMcpConfig, ManagedMcpServer,
};
use std::collections::{BTreeMap, HashMap};

/// Engines that accept tillr-managed MCP servers (scope choices besides `common`).
pub const MCP_ENGINES: [AgentType; 7] = [
    AgentType::Claude,
    AgentType::Agy,
    AgentType::Opencode,
    AgentType::Codex,
    AgentType::Copilot,
    AgentType::Kimi,
    AgentType::Native,
];

/// UI state of the Settings › Extensions section.
#[derive(Debug, Clone)]
pub struct ExtSettings {
    pub agent: AgentType,
    pub catalog: HashMap<AgentType, ExtensionsResponse>,
    pub loading: bool,
    pub error: Option<String>,
    /// `kind:id` of the row whose toggle request is in flight.
    pub toggling: Option<String>,
    pub mcp: Option<ManagedMcpConfig>,
    pub mcp_error: Option<String>,
    pub saving: bool,
    pub draft: Option<McpDraft>,
    /// The in-flight save was the open draft's (not a delete).
    pub saving_draft: bool,
}

impl ExtSettings {
    /// Managed-MCP edits need the server config loaded and no save in flight.
    pub fn can_edit_mcp(&self) -> bool {
        self.mcp.is_some() && !self.saving
    }
}

impl Default for ExtSettings {
    fn default() -> Self {
        Self {
            agent: AgentType::Claude,
            catalog: HashMap::new(),
            loading: false,
            error: None,
            toggling: None,
            mcp: None,
            mcp_error: None,
            saving: false,
            draft: None,
            saving_draft: false,
        }
    }
}

pub const SCOPE_COMMON: &str = "common";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RowKind {
    Mcp,
    Skill,
    Plugin,
}

impl RowKind {
    pub fn label(self) -> &'static str {
        match self {
            RowKind::Mcp => "MCP",
            RowKind::Skill => "Skill",
            RowKind::Plugin => "Plugin",
        }
    }

    /// Kind string expected by `POST /api/extensions/toggle`.
    pub fn api_kind(self) -> &'static str {
        match self {
            RowKind::Mcp => "mcp",
            RowKind::Skill => "skill",
            RowKind::Plugin => "plugin",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExtRow {
    pub kind: RowKind,
    pub id: String,
    pub name: String,
    /// Scope or source: `common`, an engine id, `native`, `plugin`, `claude.ai`, ...
    pub scope: String,
    pub enabled: bool,
    pub toggleable: bool,
    /// tillr-managed MCP server: edited/removed instead of toggled.
    pub managed: bool,
    /// Overridden by tillr-managed MCPs: listed but not used by new chats.
    pub inactive: bool,
    /// Command/URL line for managed servers.
    pub subtitle: Option<String>,
}

fn item_row(kind: RowKind, it: &ExtensionItem) -> ExtRow {
    ExtRow {
        kind,
        id: it.id.clone(),
        name: it.name.clone(),
        scope: it.source.clone().unwrap_or_else(|| "native".to_string()),
        enabled: it.enabled,
        toggleable: it.toggleable.unwrap_or(true) && !it.managed && !it.inactive,
        managed: false,
        inactive: it.inactive,
        subtitle: None,
    }
}

/// Single flat list: managed MCPs (from the managed config, scoped to `agent`), then native
/// MCPs, skills and plugins from the catalog. Managed catalog entries are replaced by the
/// config entries so they can be edited.
pub fn build_rows(
    cat: Option<&ExtensionsResponse>,
    cfg: Option<&ManagedMcpConfig>,
    agent: AgentType,
) -> Vec<ExtRow> {
    let mut rows = Vec::new();
    if let Some(cfg) = cfg {
        for (scope, id, server) in managed_entries(cfg, agent) {
            rows.push(ExtRow {
                subtitle: Some(server_subtitle(&server)),
                inactive: false,
                kind: RowKind::Mcp,
                name: id.clone(),
                id,
                scope,
                enabled: true,
                toggleable: false,
                managed: true,
            });
        }
    }
    if let Some(cat) = cat {
        let skip_managed = cfg.is_some() && MCP_ENGINES.contains(&agent);
        for it in &cat.mcps {
            if skip_managed && (it.managed || it.source.as_deref() == Some("tillr")) {
                continue;
            }
            rows.push(item_row(RowKind::Mcp, it));
        }
        rows.extend(cat.skills.iter().map(|i| item_row(RowKind::Skill, i)));
        rows.extend(cat.plugins.iter().map(|i| item_row(RowKind::Plugin, i)));
    }
    rows
}

/// Managed servers visible to `agent`: common ones, plus the agent's own overrides.
/// An engine override with the same id wins over the common one.
pub fn managed_entries(
    cfg: &ManagedMcpConfig,
    agent: AgentType,
) -> Vec<(String, String, ManagedMcpServer)> {
    if !MCP_ENGINES.contains(&agent) {
        return Vec::new();
    }
    let engine = cfg.engines.get(agent.as_str());
    let mut out: Vec<(String, String, ManagedMcpServer)> = cfg
        .common
        .iter()
        .filter(|(id, _)| engine.is_none_or(|e| !e.contains_key(*id)))
        .map(|(id, s)| (SCOPE_COMMON.to_string(), id.clone(), s.clone()))
        .collect();
    if let Some(e) = engine {
        out.extend(
            e.iter()
                .map(|(id, s)| (agent.as_str().to_string(), id.clone(), s.clone())),
        );
    }
    out.sort_by(|a, b| a.1.cmp(&b.1));
    out
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct McpDraft {
    /// `(scope, id)` of the server being edited; `None` when adding.
    pub original: Option<(String, String)>,
    pub id: String,
    pub scope: String,
    pub http: bool,
    pub command: String,
    /// One argument per line.
    pub args: String,
    /// `KEY=VALUE` per line (env for stdio, headers for http as `Name=value`).
    pub pairs: String,
    pub url: String,
    pub auto_allow: bool,
    pub error: Option<String>,
}

impl McpDraft {
    pub fn new(scope: &str) -> Self {
        Self {
            scope: scope.to_string(),
            ..Self::default()
        }
    }

    /// Switches transport; env and headers are different secrets, so they never carry over.
    pub fn set_http(&mut self, http: bool) {
        if self.http != http {
            self.http = http;
            self.pairs.clear();
        }
    }

    pub fn from_server(scope: &str, id: &str, server: &ManagedMcpServer) -> Self {
        let mut d = Self::new(scope);
        d.original = Some((scope.to_string(), id.to_string()));
        d.id = id.to_string();
        match server {
            ManagedMcpServer::Stdio {
                command,
                args,
                env,
                auto_allow,
            } => {
                d.command = command.clone();
                d.args = args.join("\n");
                d.pairs = pairs_to_text(env);
                d.auto_allow = *auto_allow;
            }
            ManagedMcpServer::Http {
                url,
                headers,
                auto_allow,
            } => {
                d.http = true;
                d.url = url.clone();
                d.pairs = pairs_to_text(headers);
                d.auto_allow = *auto_allow;
            }
        }
        d
    }

    pub fn to_server(&self) -> Result<ManagedMcpServer, String> {
        validate_id(self.id.trim())?;
        let pairs = parse_pairs(&self.pairs)?;
        if self.http {
            let url = self.url.trim();
            if !(url.starts_with("http://") || url.starts_with("https://")) {
                return Err("URL must start with http:// or https://".into());
            }
            Ok(ManagedMcpServer::Http {
                url: url.to_string(),
                headers: pairs,
                auto_allow: self.auto_allow,
            })
        } else {
            let command = self.command.trim();
            if command.is_empty() {
                return Err("Command is required".into());
            }
            Ok(ManagedMcpServer::Stdio {
                command: command.to_string(),
                args: self
                    .args
                    .lines()
                    .filter(|l| !l.trim().is_empty())
                    .map(String::from)
                    .collect(),
                env: pairs,
                auto_allow: self.auto_allow,
            })
        }
    }
}

/// Mirrors the daemon's server id rules (`validateServers` in managedMcp.ts).
pub fn validate_id(id: &str) -> Result<(), String> {
    let ok_chars = !id.is_empty()
        && id.len() <= 64
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-');
    if !ok_chars {
        return Err("Name must be 1-64 letters, digits, '-' or '_'".into());
    }
    if id.contains("__") {
        return Err("Name cannot contain \"__\"".into());
    }
    if id == "tillr" || id == "helm" {
        return Err(format!("\"{id}\" is reserved"));
    }
    Ok(())
}

pub fn pairs_to_text(m: &BTreeMap<String, String>) -> String {
    m.iter()
        .map(|(k, v)| format!("{k}={v}"))
        .collect::<Vec<_>>()
        .join("\n")
}

pub fn parse_pairs(text: &str) -> Result<BTreeMap<String, String>, String> {
    let mut out = BTreeMap::new();
    for line in text.lines().map(str::trim).filter(|l| !l.is_empty()) {
        let Some((k, v)) = line.split_once('=') else {
            return Err(format!("Expected KEY=VALUE, got \"{line}\""));
        };
        let k = k.trim();
        if k.is_empty() {
            return Err(format!("Missing key in \"{line}\""));
        }
        out.insert(k.to_string(), v.trim().to_string());
    }
    Ok(out)
}

fn scope_map<'a>(
    cfg: &'a mut ManagedMcpConfig,
    scope: &str,
) -> &'a mut BTreeMap<String, ManagedMcpServer> {
    if scope == SCOPE_COMMON {
        &mut cfg.common
    } else {
        cfg.engines.entry(scope.to_string()).or_default()
    }
}

/// Returns `cfg` with the draft applied (moving it when its scope or name changed).
pub fn apply_upsert(cfg: &ManagedMcpConfig, draft: &McpDraft) -> Result<ManagedMcpConfig, String> {
    let server = draft.to_server()?;
    // Renaming would make the daemon resolve redacted placeholders by the new id.
    let id = match &draft.original {
        Some((_, orig)) => orig.clone(),
        None => draft.id.trim().to_string(),
    };
    let mut next = cfg.clone();
    let target = (draft.scope.clone(), id.clone());
    if draft.original.as_ref() != Some(&target) {
        if scope_map(&mut next, &draft.scope).contains_key(&id) {
            return Err(format!("\"{id}\" already exists in {}", draft.scope));
        }
        if let Some((s, i)) = &draft.original {
            scope_map(&mut next, s).remove(i);
        }
    }
    scope_map(&mut next, &draft.scope).insert(id, server);
    next.engines.retain(|_, v| !v.is_empty());
    Ok(next)
}

pub fn apply_delete(cfg: &ManagedMcpConfig, scope: &str, id: &str) -> ManagedMcpConfig {
    let mut next = cfg.clone();
    scope_map(&mut next, scope).remove(id);
    next.engines.retain(|_, v| !v.is_empty());
    next
}

/// Short one-line description of a managed server for the list subtitle.
pub fn server_subtitle(s: &ManagedMcpServer) -> String {
    match s {
        ManagedMcpServer::Http { url, .. } => url.clone(),
        ManagedMcpServer::Stdio { command, args, .. } => std::iter::once(command.as_str())
            .chain(args.iter().map(String::as_str))
            .collect::<Vec<_>>()
            .join(" "),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::MANAGED_MCP_REDACTED;

    fn item(id: &str, source: &str, managed: bool) -> ExtensionItem {
        serde_json::from_value(serde_json::json!({
            "id": id, "name": id, "enabled": true, "source": source, "managed": managed
        }))
        .unwrap()
    }

    fn stdio(cmd: &str) -> ManagedMcpServer {
        ManagedMcpServer::Stdio {
            command: cmd.into(),
            args: vec![],
            env: BTreeMap::new(),
            auto_allow: false,
        }
    }

    #[test]
    fn parses_catalog_and_managed_config() {
        let cat: ExtensionsResponse = serde_json::from_str(
            r#"{"agent":"claude","mcps":[{"id":"a","name":"a","enabled":true,"source":"native"}],
                "plugins":[],"skills":[{"id":"s","name":"s","enabled":false,"source":"plugin","toggleable":false}]}"#,
        )
        .unwrap();
        assert_eq!(cat.skills.len(), 1);
        assert_eq!(cat.skills[0].toggleable, Some(false));
        let cfg: ManagedMcpConfig = serde_json::from_str(
            r#"{"common":{"x":{"type":"stdio","command":"npx","args":["-y","p"],"env":{"K":"********"},"autoAllow":true}},
                "engines":{"claude":{"h":{"type":"http","url":"http://u"}}}}"#,
        )
        .unwrap();
        match &cfg.common["x"] {
            ManagedMcpServer::Stdio {
                env, auto_allow, ..
            } => {
                assert_eq!(env["K"], MANAGED_MCP_REDACTED);
                assert!(*auto_allow);
            }
            _ => panic!("expected stdio"),
        }
        let out = serde_json::to_value(&cfg).unwrap();
        assert_eq!(out["common"]["x"]["autoAllow"], true);
        assert!(out["engines"]["claude"]["h"].get("autoAllow").is_none());
    }

    #[test]
    fn rows_group_managed_native_skills_plugins() {
        let cat = ExtensionsResponse {
            agent: AgentType::Claude,
            mcps: vec![item("n", "native", false), item("m", "tillr", true)],
            plugins: vec![item("p", "plugin", false)],
            skills: vec![item("s", "native", false)],
        };
        let mut cfg = ManagedMcpConfig::default();
        cfg.common.insert("m".into(), stdio("c"));
        cfg.engines
            .entry("agy".into())
            .or_default()
            .insert("other".into(), stdio("c"));
        let rows = build_rows(Some(&cat), Some(&cfg), AgentType::Claude);
        let kinds: Vec<_> = rows.iter().map(|r| (r.kind, r.id.as_str())).collect();
        assert_eq!(
            kinds,
            vec![
                (RowKind::Mcp, "m"),
                (RowKind::Mcp, "n"),
                (RowKind::Skill, "s"),
                (RowKind::Plugin, "p"),
            ]
        );
        assert!(rows[0].managed && !rows[0].toggleable);
        assert_eq!(rows[0].scope, "common");
        assert!(rows[1].toggleable);
    }

    #[test]
    fn engine_override_wins_over_common() {
        let mut cfg = ManagedMcpConfig::default();
        cfg.common.insert("m".into(), stdio("c"));
        cfg.engines
            .entry("claude".into())
            .or_default()
            .insert("m".into(), stdio("e"));
        let e = managed_entries(&cfg, AgentType::Claude);
        assert_eq!(e.len(), 1);
        assert_eq!(e[0].0, "claude");
    }

    #[test]
    fn draft_validation_and_roundtrip() {
        let mut d = McpDraft::new("common");
        assert!(d.to_server().is_err());
        d.id = "my srv".into();
        d.command = "npx".into();
        assert!(d.to_server().is_err());
        d.id = "srv".into();
        d.args = "-y\n pkg \n".into();
        d.pairs = "A=1\nB = two=2".into();
        let s = d.to_server().unwrap();
        let back = McpDraft::from_server("common", "srv", &s);
        assert_eq!(back.args, "-y\n pkg ");
        assert_eq!(back.pairs, "A=1\nB=two=2");
        assert_eq!(back.to_server().unwrap(), s);
        d.pairs = "oops".into();
        assert!(d.to_server().is_err());
        d.pairs.clear();
        d.http = true;
        assert!(d.to_server().is_err());
        d.url = "http://x".into();
        assert!(matches!(d.to_server(), Ok(ManagedMcpServer::Http { .. })));
    }

    #[test]
    fn native_lists_managed_entries_once() {
        let mut cfg = ManagedMcpConfig::default();
        cfg.common.insert("m".into(), stdio("c"));
        assert_eq!(managed_entries(&cfg, AgentType::Native).len(), 1);
        assert_eq!(managed_entries(&cfg, AgentType::Kimi).len(), 1);
        let cat = ExtensionsResponse {
            agent: AgentType::Native,
            mcps: vec![item("m", "tillr", true)],
            plugins: vec![],
            skills: vec![],
        };
        let rows = build_rows(Some(&cat), Some(&cfg), AgentType::Native);
        assert_eq!(rows.len(), 1);
        assert!(rows[0].managed);
    }

    #[test]
    fn inactive_rows_are_not_toggleable_and_subtitles_precomputed() {
        let mut inactive = item("n", "native", false);
        inactive.inactive = true;
        let cat = ExtensionsResponse {
            agent: AgentType::Claude,
            mcps: vec![inactive],
            plugins: vec![],
            skills: vec![],
        };
        let mut cfg = ManagedMcpConfig::default();
        cfg.common.insert("m".into(), stdio("cmd"));
        let rows = build_rows(Some(&cat), Some(&cfg), AgentType::Claude);
        assert_eq!(rows[0].subtitle.as_deref(), Some("cmd"));
        assert!(rows[1].inactive && !rows[1].toggleable);
    }

    #[test]
    fn switching_transport_clears_pairs() {
        let mut d = McpDraft::new("common");
        d.pairs = "K=********".into();
        d.set_http(true);
        assert!(d.pairs.is_empty());
        d.pairs = "H=v".into();
        d.set_http(true);
        assert_eq!(d.pairs, "H=v");
    }

    #[test]
    fn id_rules_match_daemon() {
        for bad in ["", "a b", "a__b", "tillr", "helm", "a.b", &"x".repeat(65)] {
            assert!(validate_id(bad).is_err(), "{bad:?}");
        }
        for ok in ["a", "my-srv_1", "A9"] {
            assert!(validate_id(ok).is_ok(), "{ok:?}");
        }
    }

    #[test]
    fn args_with_spaces_roundtrip() {
        let s = ManagedMcpServer::Stdio {
            command: "c".into(),
            args: vec!["--msg".into(), "hello world".into(), " lead".into()],
            env: BTreeMap::new(),
            auto_allow: false,
        };
        let d = McpDraft::from_server("common", "x", &s);
        assert_eq!(d.to_server().unwrap(), s);
    }

    #[test]
    fn edit_cannot_rename_and_keeps_redacted_values() {
        let mut cfg = ManagedMcpConfig::default();
        let mut env = BTreeMap::new();
        env.insert("K".to_string(), MANAGED_MCP_REDACTED.to_string());
        cfg.common.insert(
            "a".into(),
            ManagedMcpServer::Stdio {
                command: "c".into(),
                args: vec![],
                env,
                auto_allow: false,
            },
        );
        let mut d = McpDraft::from_server("common", "a", &cfg.common["a"].clone());
        d.id = "renamed".into();
        let next = apply_upsert(&cfg, &d).unwrap();
        assert!(next.common.contains_key("a"));
        assert!(!next.common.contains_key("renamed"));
    }

    #[test]
    fn upsert_moves_and_rejects_duplicates() {
        let mut cfg = ManagedMcpConfig::default();
        cfg.common.insert("a".into(), stdio("c"));
        cfg.common.insert("b".into(), stdio("c"));
        let mut d = McpDraft::from_server("common", "a", &cfg.common["a"].clone());
        d.scope = "claude".into();
        let next = apply_upsert(&cfg, &d).unwrap();
        assert!(!next.common.contains_key("a"));
        assert!(next.engines["claude"].contains_key("a"));
        let mut cfg2 = cfg.clone();
        cfg2.engines
            .entry("claude".into())
            .or_default()
            .insert("a".into(), stdio("c"));
        assert!(apply_upsert(&cfg2, &d).is_err());
        let mut add = McpDraft::new("common");
        add.id = "a".into();
        add.command = "x".into();
        assert!(apply_upsert(&cfg, &add).is_err());
    }

    #[test]
    fn delete_prunes_empty_engine_scopes() {
        let mut cfg = ManagedMcpConfig::default();
        cfg.engines
            .entry("claude".into())
            .or_default()
            .insert("a".into(), stdio("c"));
        let next = apply_delete(&cfg, "claude", "a");
        assert!(next.engines.is_empty());
    }
}
