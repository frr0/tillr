//! Settings › Extensions: unified catalog rows and managed-MCP editing (pure logic).

use crate::protocol::{
    AGENT_ORDER, AgentType, ExtensionItem, ExtensionsResponse, ManagedMcpConfig, ManagedMcpServer,
    SharedExtensionItem, SharedExtensionsResponse,
};
use std::collections::{BTreeMap, HashMap};

/// Engines that accept tillr-managed MCP servers (scope choices besides `common`), in the
/// order of the Extensions tabs.
pub const MCP_ENGINES: [AgentType; 9] = [
    AgentType::Claude,
    AgentType::Agy,
    AgentType::Opencode,
    AgentType::Codex,
    AgentType::Copilot,
    AgentType::Kimi,
    AgentType::Grok,
    AgentType::Mistral,
    AgentType::Native,
];

/// UI state of the Settings › Extensions section.
#[derive(Debug, Clone)]
pub struct ExtSettings {
    /// The "All" tab is selected; `agent` is the engine tab otherwise.
    pub all: bool,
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
    pub shared: Option<SharedExtensionsResponse>,
    /// The daemon has no shared extensions API.
    pub shared_unsupported: bool,
    pub shared_error: Option<String>,
    /// Latest shared request; older answers are ignored.
    pub shared_seq: u64,
    pub skill: Option<SkillDraft>,
    pub skill_saving: bool,
    pub browse: crate::browse::BrowseState,
}

impl ExtSettings {
    /// Managed-MCP edits need the server config loaded and no save in flight.
    pub fn can_edit_mcp(&self) -> bool {
        self.mcp.is_some()
            && !self.saving
            && self.toggling.is_none()
            && self.browse.installing.is_none()
    }

    /// A shared write is in flight; its answer carries the fresh list.
    pub fn shared_busy(&self) -> bool {
        self.toggling.is_some() || self.skill_saving || self.browse.installing.is_some()
    }

    /// Stores a fresh shared list and mirrors its switches into the cached MCP config, so a
    /// later save does not send a stale `enabled`.
    pub fn apply_shared(&mut self, resp: SharedExtensionsResponse) {
        if let Some(cfg) = self.mcp.as_mut() {
            for it in resp.items.iter().filter(|i| i.kind == "mcp") {
                if let Some(server) = cfg.common.get_mut(&it.id) {
                    server.set_enabled((!it.enabled).then_some(false));
                }
            }
        }
        self.shared = Some(resp);
        self.shared_unsupported = false;
    }
}

impl Default for ExtSettings {
    fn default() -> Self {
        Self {
            all: true,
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
            shared: None,
            shared_unsupported: false,
            shared_error: None,
            shared_seq: 0,
            skill: None,
            skill_saving: false,
            browse: Default::default(),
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

/// Form of `+ Skill`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SkillDraft {
    pub name: String,
    pub description: String,
    pub instructions: String,
    pub error: Option<String>,
}

/// Which switch a row shows.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Switch {
    Hidden,
    /// Shown but not clickable.
    Locked,
    /// Per-engine default.
    Engine,
    /// Global, for every engine.
    Shared,
}

/// Short text with an optional longer explanation on hover.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Label {
    pub text: String,
    pub hover: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExtRow {
    pub kind: RowKind,
    pub id: String,
    pub name: String,
    /// Config scope of a managed server (`common` or an engine id), for edit and remove.
    pub scope: String,
    /// Availability (shared rows) or origin (engine-only rows).
    pub label: Option<Label>,
    pub enabled: bool,
    pub switch: Switch,
    /// tillr-managed MCP server: can be edited and removed.
    pub managed: bool,
    /// Not used by new chats of this engine: dimmed.
    pub inactive: bool,
    /// Why the row is not (or still is) used by this engine.
    pub note: Option<String>,
    /// Command/URL line for managed servers, or the shared item's summary.
    pub subtitle: Option<String>,
}

/// Rows of an engine tab.
#[derive(Debug, Default)]
pub struct Sections {
    pub shared: Vec<ExtRow>,
    pub only: Vec<ExtRow>,
}

pub fn engine_title(agent: AgentType) -> &'static str {
    match agent {
        AgentType::Agy => "Agy",
        AgentType::Claude => "Claude",
        AgentType::Opencode => "Opencode",
        AgentType::Codex => "Codex",
        AgentType::Copilot => "Copilot",
        AgentType::Kimi => "Kimi",
        AgentType::Grok => "Grok",
        AgentType::Mistral => "Mistral",
        AgentType::Native => "Native",
    }
}

/// "all engines", or which engines do not get the item (reasons on hover). A disabled item
/// is just "off"; only engines that ignore the switch are called out.
pub fn availability(item: &SharedExtensionItem) -> Label {
    let mut names = Vec::new();
    let mut reasons = Vec::new();
    for a in AGENT_ORDER {
        let Some(state) = item.engines.get(a.as_str()) else {
            continue;
        };
        // Enabled: engines missing it. Disabled: engines still using it.
        if state.active != item.enabled {
            names.push(a.as_str());
            if let Some(r) = &state.reason {
                reasons.push(format!("{}: {r}", a.as_str()));
            }
        }
    }
    let text = match (item.enabled, names.is_empty()) {
        (true, true) => "all engines".to_string(),
        (true, false) => format!("not on {}", names.join(", ")),
        (false, true) => "off".to_string(),
        (false, false) => format!("off, still on {}", names.join(", ")),
    };
    Label {
        text,
        hover: (!reasons.is_empty()).then(|| reasons.join("\n")),
    }
}

fn shared_kind(kind: &str) -> Option<RowKind> {
    match kind {
        "mcp" => Some(RowKind::Mcp),
        "skill" => Some(RowKind::Skill),
        _ => None,
    }
}

fn shared_row(kind: RowKind, it: &SharedExtensionItem, cfg: Option<&ManagedMcpConfig>) -> ExtRow {
    let server = cfg
        .filter(|_| kind == RowKind::Mcp)
        .and_then(|c| c.common.get(&it.id));
    ExtRow {
        kind,
        id: it.id.clone(),
        name: it.name.clone(),
        scope: SCOPE_COMMON.to_string(),
        label: Some(availability(it)),
        enabled: it.enabled,
        switch: Switch::Shared,
        managed: server.is_some(),
        inactive: false,
        note: None,
        subtitle: server.map(server_subtitle).or_else(|| it.summary.clone()),
    }
}

/// Rows of the "All" tab: MCP servers first, then skills.
pub fn build_all_rows(
    shared: &SharedExtensionsResponse,
    cfg: Option<&ManagedMcpConfig>,
) -> Vec<ExtRow> {
    let mut rows: Vec<ExtRow> = Vec::new();
    for kind in [RowKind::Mcp, RowKind::Skill] {
        for it in &shared.items {
            if shared_kind(&it.kind) == Some(kind)
                && !rows.iter().any(|r| r.kind == kind && r.id == it.id)
            {
                rows.push(shared_row(kind, it, cfg));
            }
        }
    }
    rows
}

fn item_row(kind: RowKind, it: &ExtensionItem, agent: AgentType) -> ExtRow {
    let origin = match it.source.as_deref() {
        None | Some("native") => format!("{} only", engine_title(agent)),
        Some(other) => other.to_string(),
    };
    // The daemon refuses to toggle these, e.g. a shared skill hidden by a name conflict.
    let fixed = it.toggleable == Some(false);
    let switch = if fixed {
        Switch::Hidden
    } else if it.shared {
        Switch::Shared
    } else if it.inactive {
        Switch::Hidden
    } else if it.managed {
        Switch::Locked
    } else {
        Switch::Engine
    };
    let note = it
        .inactive_reason
        .clone()
        .or_else(|| it.inactive.then(|| "overridden by tillr MCP".to_string()));
    ExtRow {
        kind,
        id: it.id.clone(),
        name: it.name.clone(),
        scope: SCOPE_COMMON.to_string(),
        label: (!it.shared).then_some(Label {
            text: origin,
            hover: None,
        }),
        enabled: it.enabled,
        switch,
        managed: false,
        inactive: it.inactive && (!it.shared || fixed),
        // A switched-off shared item is not "unsupported".
        note: note.filter(|_| !it.shared || it.enabled || fixed),
        subtitle: None,
    }
}

/// Engine tab: shared items first, then the engine's own ones. A native MCP server with the
/// id of a tillr one is folded into the tillr row. `shared` is `None` on older daemons.
pub fn build_engine_rows(
    cat: Option<&ExtensionsResponse>,
    cfg: Option<&ManagedMcpConfig>,
    shared: Option<&SharedExtensionsResponse>,
    agent: AgentType,
) -> Sections {
    let mut out = Sections::default();
    let managed = cfg.map_or_else(Vec::new, |c| managed_entries(c, agent));
    // A common server stays shared when the engine overrides it; edits act on the override.
    let overrides_common = |id: &str| cfg.is_some_and(|c| c.common.contains_key(id));

    for it in shared.map_or(&[][..], |s| &s.items) {
        let Some(kind) = shared_kind(&it.kind) else {
            continue;
        };
        if out.shared.iter().any(|r| r.kind == kind && r.id == it.id) {
            continue;
        }
        let mut row = shared_row(kind, it, cfg);
        row.note = it
            .engines
            .get(agent.as_str())
            .filter(|e| e.active != it.enabled)
            .and_then(|e| e.reason.clone());
        row.inactive = it.enabled && it.engines.get(agent.as_str()).is_some_and(|e| !e.active);
        if let Some((scope, _, server)) = managed
            .iter()
            .find(|(_, id, _)| kind == RowKind::Mcp && *id == it.id)
        {
            row.scope = scope.clone();
            row.subtitle = Some(server_subtitle(server));
            row.managed = true;
        }
        out.shared.push(row);
    }

    for (scope, id, server) in &managed {
        let common = scope == SCOPE_COMMON || overrides_common(id);
        if common
            && out
                .shared
                .iter()
                .any(|r| r.kind == RowKind::Mcp && r.id == *id)
        {
            continue;
        }
        let enabled = server.enabled() != Some(false);
        let row = ExtRow {
            kind: RowKind::Mcp,
            id: id.clone(),
            name: id.clone(),
            scope: scope.clone(),
            label: (!common).then(|| Label {
                text: format!("{} only", engine_title(agent)),
                hover: None,
            }),
            enabled,
            switch: if common && shared.is_some() {
                Switch::Shared
            } else {
                Switch::Hidden
            },
            managed: true,
            inactive: false,
            note: (!enabled && shared.is_none()).then(|| "off".to_string()),
            subtitle: Some(server_subtitle(server)),
        };
        if common {
            out.shared.push(row);
        } else {
            out.only.push(row);
        }
    }

    let Some(cat) = cat else {
        return out;
    };
    let skip_managed = cfg.is_some() && MCP_ENGINES.contains(&agent);
    let lists = [
        (RowKind::Mcp, &cat.mcps),
        (RowKind::Skill, &cat.skills),
        (RowKind::Plugin, &cat.plugins),
    ];
    for (kind, items) in lists {
        for it in items {
            let listed = out
                .shared
                .iter()
                .chain(&out.only)
                .any(|r| r.kind == kind && r.id == it.id && (r.managed || it.shared));
            let managed_copy = kind == RowKind::Mcp
                && skip_managed
                && (it.managed || it.source.as_deref() == Some("tillr"));
            if listed || managed_copy {
                continue;
            }
            let row = item_row(kind, it, agent);
            // A conflict row (`shared:<name>`) stands in for the shared item on this engine.
            if let Some(name) = it.id.strip_prefix("shared:").filter(|_| it.shared) {
                out.shared.retain(|r| r.kind != kind || r.id != name);
            }
            // Plugins always stay engine-only.
            if it.shared && kind != RowKind::Plugin {
                out.shared.push(row);
            } else {
                out.only.push(row);
            }
        }
    }
    out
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
                ..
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
                ..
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
                enabled: None,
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
                enabled: None,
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
    let mut server = draft.to_server()?;
    // Editing keeps the on/off state of the stored server.
    if let Some((scope, id)) = &draft.original {
        let stored = if scope == SCOPE_COMMON {
            cfg.common.get(id)
        } else {
            cfg.engines.get(scope).and_then(|m| m.get(id))
        };
        server.set_enabled(stored.and_then(ManagedMcpServer::enabled));
    }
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
            enabled: None,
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

    fn cat(agent: AgentType, mcps: Vec<ExtensionItem>) -> ExtensionsResponse {
        ExtensionsResponse {
            agent,
            mcps,
            plugins: vec![],
            skills: vec![],
            replaces_native_mcps: false,
            skill_selection: None,
        }
    }

    fn shared_item(kind: &str, id: &str, enabled: bool, off: &[&str]) -> SharedExtensionItem {
        let engines: serde_json::Map<String, serde_json::Value> = AGENT_ORDER
            .iter()
            .map(|a| {
                let active = enabled && !off.contains(&a.as_str());
                let reason = off.contains(&a.as_str()).then_some("no support");
                let state = serde_json::json!({ "active": active, "reason": reason });
                (a.as_str().to_string(), state)
            })
            .collect();
        serde_json::from_value(serde_json::json!({
            "kind": kind, "id": id, "name": id, "enabled": enabled, "engines": engines
        }))
        .unwrap()
    }

    fn ids(rows: &[ExtRow]) -> Vec<(RowKind, &str)> {
        rows.iter().map(|r| (r.kind, r.id.as_str())).collect()
    }

    #[test]
    fn engine_tab_splits_shared_and_engine_only() {
        let mut shared_skill = item("s", "native", false);
        shared_skill.shared = true;
        let mut c = cat(
            AgentType::Claude,
            vec![item("n", "native", false), item("m", "tillr", true)],
        );
        c.plugins = vec![item("p", "plugin", false)];
        c.skills = vec![shared_skill, item("own", "native", false)];
        let mut cfg = ManagedMcpConfig::default();
        cfg.common.insert("m".into(), stdio("c"));
        cfg.engines
            .entry("claude".into())
            .or_default()
            .insert("mine".into(), stdio("c"));
        let shared = SharedExtensionsResponse {
            items: vec![shared_item("mcp", "m", true, &[])],
            ..Default::default()
        };
        let out = build_engine_rows(Some(&c), Some(&cfg), Some(&shared), AgentType::Claude);
        assert_eq!(
            ids(&out.shared),
            vec![(RowKind::Mcp, "m"), (RowKind::Skill, "s")]
        );
        assert_eq!(
            ids(&out.only),
            vec![
                (RowKind::Mcp, "mine"),
                (RowKind::Mcp, "n"),
                (RowKind::Skill, "own"),
                (RowKind::Plugin, "p"),
            ]
        );
        assert!(out.shared[0].managed && out.shared[0].switch == Switch::Shared);
        assert_eq!(out.shared[1].switch, Switch::Shared);
        assert!(out.only[0].managed && out.only[0].switch == Switch::Hidden);
        assert_eq!(out.only[1].switch, Switch::Engine);
        assert_eq!(out.only[1].label.as_ref().unwrap().text, "Claude only");
        assert_eq!(out.only[3].label.as_ref().unwrap().text, "plugin");
    }

    #[test]
    fn name_conflict_row_has_no_switch_and_keeps_the_own_skill() {
        let mut conflict = item("shared:s", "tillr", false);
        conflict.name = "s".into();
        conflict.shared = true;
        conflict.toggleable = Some(false);
        conflict.inactive = true;
        conflict.enabled = false;
        conflict.inactive_reason = Some("name taken".into());
        let mut c = cat(AgentType::Claude, vec![]);
        c.skills = vec![item("s", "native", false), conflict];
        let response = SharedExtensionsResponse {
            items: vec![shared_item("skill", "s", true, &["claude"])],
            ..Default::default()
        };
        for shared in [None, Some(&response)] {
            let out = build_engine_rows(Some(&c), None, shared, AgentType::Claude);
            assert_eq!(ids(&out.shared), vec![(RowKind::Skill, "shared:s")]);
            assert_eq!(out.shared[0].switch, Switch::Hidden);
            assert_eq!(out.shared[0].note.as_deref(), Some("name taken"));
            assert_eq!(ids(&out.only), vec![(RowKind::Skill, "s")]);
            assert_eq!(out.only[0].switch, Switch::Engine);
        }
    }

    #[test]
    fn overridden_common_server_is_shared_but_edits_the_override() {
        let mut cfg = ManagedMcpConfig::default();
        cfg.common.insert("m".into(), stdio("common"));
        cfg.engines
            .entry("claude".into())
            .or_default()
            .insert("m".into(), stdio("override"));
        let mut copy = item("m", "tillr", true);
        copy.shared = true;
        let c = cat(AgentType::Claude, vec![copy]);
        let response = SharedExtensionsResponse {
            items: vec![shared_item("mcp", "m", true, &[])],
            ..Default::default()
        };
        for shared in [None, Some(&response)] {
            let out = build_engine_rows(Some(&c), Some(&cfg), shared, AgentType::Claude);
            assert_eq!(ids(&out.shared), vec![(RowKind::Mcp, "m")]);
            assert!(out.only.is_empty());
            let row = &out.shared[0];
            assert!(row.managed);
            assert_eq!(row.scope, "claude");
            assert_eq!(row.subtitle.as_deref(), Some("override"));
        }
        let all = build_all_rows(&response, Some(&cfg));
        assert_eq!(all[0].scope, "common");
        assert_eq!(all[0].subtitle.as_deref(), Some("common"));
    }

    #[test]
    fn native_duplicate_is_folded_into_the_shared_row() {
        let c = cat(AgentType::Agy, vec![item("m", "native", false)]);
        let mut cfg = ManagedMcpConfig::default();
        cfg.common.insert("m".into(), stdio("c"));
        let shared = SharedExtensionsResponse {
            items: vec![
                shared_item("mcp", "m", true, &[]),
                shared_item("mcp", "m", true, &[]),
            ],
            ..Default::default()
        };
        let out = build_engine_rows(Some(&c), Some(&cfg), Some(&shared), AgentType::Agy);
        assert_eq!(ids(&out.shared), vec![(RowKind::Mcp, "m")]);
        assert!(out.only.is_empty());
        assert_eq!(build_all_rows(&shared, Some(&cfg)).len(), 1);
    }

    #[test]
    fn older_daemon_keeps_engine_rows_without_shared_switch() {
        let mut cfg = ManagedMcpConfig::default();
        cfg.common.insert("m".into(), stdio("c"));
        let out = build_engine_rows(None, Some(&cfg), None, AgentType::Kimi);
        assert_eq!(out.shared[0].switch, Switch::Hidden);
        assert!(out.shared[0].managed);
    }

    #[test]
    fn availability_labels() {
        let all = availability(&shared_item("mcp", "a", true, &[]));
        assert_eq!((all.text.as_str(), all.hover), ("all engines", None));
        let some = availability(&shared_item("mcp", "a", true, &["kimi", "codex"]));
        assert_eq!(some.text, "not on codex, kimi");
        assert_eq!(
            some.hover.as_deref(),
            Some("codex: no support\nkimi: no support")
        );
        let grok = availability(&shared_item("mcp", "a", true, &["grok", "codex"]));
        assert_eq!(grok.text, "not on codex, grok");
        let mistral = availability(&shared_item("mcp", "a", true, &["mistral", "codex"]));
        assert_eq!(mistral.text, "not on codex, mistral");
        assert_eq!(
            availability(&shared_item("mcp", "a", false, &[])).text,
            "off"
        );
        let mut stuck = shared_item("skill", "a", false, &[]);
        stuck.engines.get_mut("agy").unwrap().active = true;
        assert_eq!(availability(&stuck).text, "off, still on agy");
    }

    #[test]
    fn engine_reason_shown_only_while_enabled() {
        let shared = SharedExtensionsResponse {
            items: vec![
                shared_item("mcp", "on", true, &["codex"]),
                shared_item("mcp", "off", false, &["codex"]),
            ],
            ..Default::default()
        };
        let out = build_engine_rows(None, None, Some(&shared), AgentType::Codex);
        assert!(out.shared[0].inactive);
        assert_eq!(out.shared[0].note.as_deref(), Some("no support"));
        assert!(!out.shared[1].inactive && out.shared[1].note.is_none());
    }

    #[test]
    fn enabled_round_trips_and_survives_edits() {
        let json = r#"{"common":{"a":{"type":"stdio","command":"c","enabled":false},
            "b":{"type":"http","url":"http://u"}},"engines":{}}"#;
        let cfg: ManagedMcpConfig = serde_json::from_str(json).unwrap();
        let out = serde_json::to_value(&cfg).unwrap();
        assert_eq!(out["common"]["a"]["enabled"], false);
        assert!(out["common"]["b"].get("enabled").is_none());
        let mut d = McpDraft::from_server("common", "a", &cfg.common["a"]);
        d.command = "other".into();
        let next = apply_upsert(&cfg, &d).unwrap();
        assert_eq!(next.common["a"].enabled(), Some(false));
        d.scope = "claude".into();
        let moved = apply_upsert(&cfg, &d).unwrap();
        assert_eq!(moved.engines["claude"]["a"].enabled(), Some(false));
    }

    #[test]
    fn shared_answer_updates_cached_switches() {
        let mut ext = ExtSettings::default();
        let mut cfg = ManagedMcpConfig::default();
        cfg.common.insert("m".into(), stdio("c"));
        ext.mcp = Some(cfg);
        ext.apply_shared(SharedExtensionsResponse {
            items: vec![shared_item("mcp", "m", false, &[])],
            ..Default::default()
        });
        assert_eq!(ext.mcp.as_ref().unwrap().common["m"].enabled(), Some(false));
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
        assert_eq!(managed_entries(&cfg, AgentType::Grok).len(), 1);
        assert_eq!(managed_entries(&cfg, AgentType::Mistral).len(), 1);
        let c = cat(AgentType::Native, vec![item("m", "tillr", true)]);
        let out = build_engine_rows(Some(&c), Some(&cfg), None, AgentType::Native);
        assert_eq!((out.shared.len(), out.only.len()), (1, 0));
        assert!(out.shared[0].managed);
    }

    #[test]
    fn inactive_rows_show_the_reason_and_have_no_switch() {
        let mut inactive = item("n", "native", false);
        inactive.inactive = true;
        let mut reasoned = item("r", "native", false);
        reasoned.inactive = true;
        reasoned.inactive_reason = Some("why".into());
        let c = cat(AgentType::Claude, vec![inactive, reasoned]);
        let out = build_engine_rows(Some(&c), None, None, AgentType::Claude);
        assert_eq!(out.only[0].note.as_deref(), Some("overridden by tillr MCP"));
        assert_eq!(out.only[1].note.as_deref(), Some("why"));
        assert!(
            out.only
                .iter()
                .all(|r| r.inactive && r.switch == Switch::Hidden)
        );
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
            enabled: None,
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
                enabled: None,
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
