//! Settings › Extensions: one list of MCP servers, plugins and skills for an engine, plus
//! management of the tillr-managed MCP servers. Pure builders and parsers; the app wires I/O.

use crate::popup::{ItemKind, Mark, Popup, PopupItem};
use crate::protocol::{
    AgentType, ExtensionItem, ExtensionsCatalog, ManagedMcpConfig, ManagedMcpServer,
    SharedExtensionItem, SharedExtensionsResponse,
};
use crossterm::event::{KeyCode, KeyEvent, KeyModifiers};
use std::collections::BTreeMap;

/// Scope of servers shared by every engine.
pub const COMMON: &str = "common";

pub struct ExtensionsData<'a> {
    /// The "All" view is selected; `agent` is the engine view otherwise.
    pub all: bool,
    pub agent: AgentType,
    pub catalog: Option<&'a ExtensionsCatalog>,
    pub config: Option<&'a ManagedMcpConfig>,
    pub shared: Option<&'a SharedExtensionsResponse>,
    /// The daemon has no shared extensions API.
    pub shared_unsupported: bool,
    pub shared_error: Option<&'a str>,
}

/// Scope holding `name` for `agent`: the engine override wins over the common set.
#[cfg(test)]
pub fn find_scope(cfg: &ManagedMcpConfig, agent: AgentType, name: &str) -> Option<String> {
    let in_engine = cfg
        .engines
        .as_ref()
        .and_then(|e| e.get(agent.as_str()))
        .is_some_and(|s| s.contains_key(name));
    if in_engine {
        return Some(agent.as_str().to_string());
    }
    cfg.common
        .as_ref()
        .is_some_and(|s| s.contains_key(name))
        .then(|| COMMON.to_string())
}

/// Server `name` stored in `scope`.
pub fn get_server(cfg: &ManagedMcpConfig, scope: &str, name: &str) -> Option<ManagedMcpServer> {
    let servers = if scope == COMMON {
        cfg.common.as_ref()
    } else {
        cfg.engines.as_ref().and_then(|e| e.get(scope))
    };
    servers.and_then(|s| s.get(name)).cloned()
}

fn scope_servers<'a>(
    cfg: &'a mut ManagedMcpConfig,
    scope: &str,
) -> &'a mut BTreeMap<String, ManagedMcpServer> {
    if scope == COMMON {
        cfg.common.get_or_insert_with(BTreeMap::new)
    } else {
        cfg.engines
            .get_or_insert_with(BTreeMap::new)
            .entry(scope.to_string())
            .or_default()
    }
}

/// Drops empty scopes so the daemon config does not keep empty maps around.
fn prune(cfg: &mut ManagedMcpConfig) {
    if let Some(e) = cfg.engines.as_mut() {
        e.retain(|_, s| !s.is_empty());
    }
    if cfg.engines.as_ref().is_some_and(BTreeMap::is_empty) {
        cfg.engines = None;
    }
    if cfg.common.as_ref().is_some_and(BTreeMap::is_empty) {
        cfg.common = None;
    }
}

pub fn remove_server(cfg: &ManagedMcpConfig, scope: &str, name: &str) -> ManagedMcpConfig {
    let mut next = cfg.clone();
    scope_servers(&mut next, scope).remove(name);
    prune(&mut next);
    next
}

/// Adds `name` to `scope`, or edits it in place (`edit`: the name never changes, because the daemon
/// resolves redacted placeholders by server id). Env / headers / auto-allow carry over on edit.
pub fn upsert_server(
    cfg: &ManagedMcpConfig,
    scope: &str,
    edit: bool,
    name: &str,
    mut server: ManagedMcpServer,
) -> Result<ManagedMcpConfig, String> {
    let mut next = cfg.clone();
    let servers = scope_servers(&mut next, scope);
    if !edit && servers.contains_key(name) {
        return Err(format!("{name} already exists in {scope}"));
    }
    if let Some(prev) = edit.then(|| servers.get(name)).flatten().cloned() {
        if prev.kind == server.kind {
            server.env = prev.env;
            server.headers = prev.headers;
        }
        server.auto_allow = prev.auto_allow;
        server.enabled = prev.enabled;
    }
    servers.insert(name.to_string(), server);
    prune(&mut next);
    Ok(next)
}

/// Same rule as the daemon: lowercase letters, digits, single hyphens, at most 64 characters.
pub fn valid_skill_name(name: &str) -> bool {
    name.len() <= 64
        && name.split('-').all(|part| {
            !part.is_empty()
                && part
                    .chars()
                    .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
        })
}

fn valid_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 64
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
        && !name.contains("__")
        && !matches!(name, "tillr" | "helm")
}

/// Splits on whitespace; `'...'` and `"..."` group words (no escapes).
fn split_words(line: &str) -> Result<Vec<String>, String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut quote: Option<char> = None;
    let mut started = false;
    for c in line.chars() {
        match (quote, c) {
            (Some(q), c) if c == q => quote = None,
            (Some(_), c) => cur.push(c),
            (None, '\'' | '"') => {
                quote = Some(c);
                started = true;
            }
            (None, c) if c.is_whitespace() => {
                if started {
                    out.push(std::mem::take(&mut cur));
                    started = false;
                }
            }
            (None, c) => {
                cur.push(c);
                started = true;
            }
        }
    }
    if quote.is_some() {
        return Err("Unclosed quote".to_string());
    }
    if started {
        out.push(cur);
    }
    Ok(out)
}

fn quote_word(w: &str) -> String {
    if !w.is_empty() && !w.contains(|c: char| c.is_whitespace() || c == '\'' || c == '"') {
        w.to_string()
    } else if !w.contains('"') {
        format!("\"{w}\"")
    } else {
        format!("'{w}'")
    }
}

/// Parses `command [args...]` (quotes group words) or `https://url`.
pub fn parse_target(line: &str) -> Result<ManagedMcpServer, String> {
    let mut words = split_words(line)?.into_iter();
    let first = words.next().ok_or("Enter a command or a URL")?;
    if first.starts_with("http://") || first.starts_with("https://") {
        if words.next().is_some() {
            return Err("A URL server takes no extra arguments".to_string());
        }
        return Ok(ManagedMcpServer {
            kind: "http".into(),
            url: Some(first),
            ..Default::default()
        });
    }
    let args: Vec<String> = words.collect();
    Ok(ManagedMcpServer {
        kind: "stdio".into(),
        command: Some(first),
        args: (!args.is_empty()).then_some(args),
        ..Default::default()
    })
}

/// Parses `name command [args...]` or `name https://url`.
pub fn parse_server_line(line: &str) -> Result<(String, ManagedMcpServer), String> {
    let line = line.trim_start();
    let (name, rest) = line.split_once(char::is_whitespace).unwrap_or((line, ""));
    if !valid_name(name) {
        return Err("Name: letters, digits, _ and - (no __, not tillr/helm)".to_string());
    }
    if rest.trim().is_empty() {
        return Err("Add a command or a URL after the name".to_string());
    }
    Ok((name.to_string(), parse_target(rest)?))
}

/// Inverse of `parse_target`, used to prefill the edit modal.
pub fn format_target(s: &ManagedMcpServer) -> String {
    match s.kind.as_str() {
        "http" => s.url.clone().unwrap_or_default(),
        _ => std::iter::once(s.command.clone().unwrap_or_default())
            .chain(s.args.iter().flatten().cloned())
            .map(|w| quote_word(&w))
            .collect::<Vec<_>>()
            .join(" "),
    }
}

fn redacted_rows(label: &str, map: &Option<BTreeMap<String, String>>) -> Vec<PopupItem> {
    map.iter()
        .flatten()
        .map(|(k, v)| PopupItem::action(format!("{label} {k}"), "noop").with_value(v.clone()))
        .collect()
}

pub fn engine_title(agent: AgentType) -> &'static str {
    match agent {
        AgentType::Agy => "Agy",
        AgentType::Claude => "Claude",
        AgentType::Opencode => "Opencode",
        AgentType::Codex => "Codex",
        AgentType::Copilot => "Copilot",
    }
}

/// Engine names the daemon reports, in display order.
const AGENT_ORDER: [&str; 9] = [
    "agy", "claude", "opencode", "codex", "copilot", "kimi", "grok", "mistral", "native",
];

/// Availability wording, plus `engine: reason` lines for the engines called out.
pub fn availability(item: &SharedExtensionItem) -> (String, Vec<String>) {
    let mut names = Vec::new();
    let mut reasons = Vec::new();
    for a in AGENT_ORDER {
        let Some(state) = item.engines.get(a) else {
            continue;
        };
        // Enabled: engines missing it. Disabled: engines still using it.
        if state.active != item.enabled {
            names.push(a);
            if let Some(r) = &state.reason {
                reasons.push(format!("{a}: {r}"));
            }
        }
    }
    let text = match (item.enabled, names.is_empty()) {
        (true, true) => "all engines".to_string(),
        (true, false) => format!("not on {}", names.join(", ")),
        (false, true) => "off for all engines".to_string(),
        (false, false) => format!("still on {}", names.join(", ")),
    };
    (text, reasons)
}

/// Which switch a row has.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Switch {
    None,
    /// Per-engine default.
    Engine,
    /// Global, for every engine.
    Shared,
}

#[derive(Debug, Clone)]
struct ExtRow {
    kind: &'static str,
    id: String,
    name: String,
    enabled: bool,
    switch: Switch,
    /// Config scope of a tillr-managed MCP server, which can be edited and removed.
    scope: Option<String>,
    /// Availability (shared rows) or origin (engine-only rows).
    info: String,
    /// Why the item is not (or still is) used.
    notes: Vec<String>,
}

fn shared_kind(kind: &str) -> Option<&'static str> {
    match kind {
        "mcp" => Some("mcp"),
        "skill" => Some("skill"),
        _ => None,
    }
}

fn shared_row(
    kind: &'static str,
    it: &SharedExtensionItem,
    cfg: Option<&ManagedMcpConfig>,
) -> ExtRow {
    let managed = kind == "mcp" && cfg.is_some_and(|c| get_server(c, COMMON, &it.id).is_some());
    let (info, notes) = availability(it);
    ExtRow {
        kind,
        id: it.id.clone(),
        name: it.name.clone(),
        enabled: it.enabled,
        switch: Switch::Shared,
        scope: managed.then(|| COMMON.to_string()),
        info,
        notes,
    }
}

/// Rows of the "All" view: MCP servers first, then skills.
fn all_rows(shared: &SharedExtensionsResponse, cfg: Option<&ManagedMcpConfig>) -> Vec<ExtRow> {
    let mut rows: Vec<ExtRow> = Vec::new();
    for kind in ["mcp", "skill"] {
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

fn item_row(kind: &'static str, it: &ExtensionItem, agent: AgentType) -> ExtRow {
    let mut info = match it.source.as_deref() {
        None | Some("native") => format!("{} only", engine_title(agent)),
        Some(other) => other.to_string(),
    };
    // The daemon refuses to toggle these, e.g. a shared skill hidden by a name conflict.
    let fixed = it.toggleable == Some(false);
    let switch = if fixed {
        Switch::None
    } else if it.shared {
        Switch::Shared
    } else if it.inactive || it.managed {
        Switch::None
    } else {
        Switch::Engine
    };
    if it.shared {
        info = "shared".to_string();
    }
    if it.inactive && (!it.shared || fixed) {
        info.push_str(" (inactive)");
    }
    let note = it
        .inactive_reason
        .clone()
        .or_else(|| it.inactive.then(|| "overridden by tillr MCP".to_string()))
        // A switched-off shared item is not "unsupported".
        .filter(|_| !it.shared || it.enabled || fixed);
    ExtRow {
        kind,
        id: it.id.clone(),
        name: it.name.clone(),
        enabled: it.enabled,
        switch,
        scope: None,
        info,
        notes: note.into_iter().collect(),
    }
}

/// Managed servers visible to `agent`: `(scope, name, server)`, the engine override winning.
fn managed_entries(
    cfg: &ManagedMcpConfig,
    agent: AgentType,
) -> Vec<(String, String, ManagedMcpServer)> {
    let engine = cfg.engines.as_ref().and_then(|e| e.get(agent.as_str()));
    let mut out: Vec<_> = cfg
        .common
        .iter()
        .flatten()
        .filter(|(id, _)| engine.is_none_or(|e| !e.contains_key(*id)))
        .map(|(id, s)| (COMMON.to_string(), id.clone(), s.clone()))
        .collect();
    out.extend(
        engine
            .into_iter()
            .flatten()
            .map(|(id, s)| (agent.as_str().to_string(), id.clone(), s.clone())),
    );
    out.sort_by(|a, b| a.1.cmp(&b.1));
    out
}

/// Engine view: `(shared, engine only)`. A native MCP server with the id of a tillr one is
/// folded into the tillr row. `shared` is `None` on older daemons.
fn engine_rows(
    cat: Option<&ExtensionsCatalog>,
    cfg: Option<&ManagedMcpConfig>,
    shared: Option<&SharedExtensionsResponse>,
    agent: AgentType,
) -> (Vec<ExtRow>, Vec<ExtRow>) {
    let mut common_rows: Vec<ExtRow> = Vec::new();
    let mut only: Vec<ExtRow> = Vec::new();
    let managed = cfg.map_or_else(Vec::new, |c| managed_entries(c, agent));
    // A common server stays shared when the engine overrides it; edits act on the override.
    let overrides_common = |id: &str| cfg.is_some_and(|c| get_server(c, COMMON, id).is_some());

    for it in shared.map_or(&[][..], |s| &s.items) {
        let Some(kind) = shared_kind(&it.kind) else {
            continue;
        };
        if common_rows.iter().any(|r| r.kind == kind && r.id == it.id) {
            continue;
        }
        let mut row = shared_row(kind, it, cfg);
        row.notes = it
            .engines
            .get(agent.as_str())
            .filter(|e| e.active != it.enabled)
            .and_then(|e| e.reason.clone())
            .into_iter()
            .collect();
        if let Some((scope, _, _)) = managed
            .iter()
            .find(|(_, id, _)| kind == "mcp" && *id == it.id)
        {
            row.scope = Some(scope.clone());
        }
        common_rows.push(row);
    }

    for (scope, id, server) in &managed {
        let common = scope == COMMON || overrides_common(id);
        if common && common_rows.iter().any(|r| r.kind == "mcp" && r.id == *id) {
            continue;
        }
        let enabled = server.enabled != Some(false);
        let row = ExtRow {
            kind: "mcp",
            id: id.clone(),
            name: id.clone(),
            enabled,
            switch: if common && shared.is_some() {
                Switch::Shared
            } else {
                Switch::None
            },
            scope: Some(scope.clone()),
            info: if common {
                "tillr".to_string()
            } else {
                format!("{} only", engine_title(agent))
            },
            notes: Vec::new(),
        };
        if common {
            common_rows.push(row);
        } else {
            only.push(row);
        }
    }

    let Some(cat) = cat else {
        return (common_rows, only);
    };
    for (kind, items) in [
        ("mcp", &cat.mcps),
        ("skill", &cat.skills),
        ("plugin", &cat.plugins),
    ] {
        for it in items {
            let listed = common_rows
                .iter()
                .chain(&only)
                .any(|r| r.kind == kind && r.id == it.id && (r.scope.is_some() || it.shared));
            let managed_copy = kind == "mcp"
                && cfg.is_some()
                && (it.managed || it.source.as_deref() == Some("tillr"));
            if listed || managed_copy {
                continue;
            }
            // A conflict row (`shared:<name>`) stands in for the shared item on this engine.
            if let Some(name) = it.id.strip_prefix("shared:").filter(|_| it.shared) {
                common_rows.retain(|r| r.kind != kind || r.id != name);
            }
            let row = item_row(kind, it, agent);
            // Plugins always stay engine-only.
            if it.shared && kind != "plugin" {
                common_rows.push(row);
            } else {
                only.push(row);
            }
        }
    }
    (common_rows, only)
}

/// Splits long text into lines that fit a popup row.
fn wrap(text: &str) -> Vec<String> {
    const WIDTH: usize = 64;
    let mut lines = vec![String::new()];
    for word in text.split_whitespace() {
        let last = lines.last_mut().expect("never empty");
        if !last.is_empty() && last.chars().count() + word.chars().count() >= WIDTH {
            lines.push(word.to_string());
        } else {
            if !last.is_empty() {
                last.push(' ');
            }
            last.push_str(word);
        }
    }
    lines
}

/// A plain toggle, or a submenu when the row also has actions or reasons to show.
fn popup_row(row: &ExtRow, cfg: Option<&ManagedMcpConfig>) -> PopupItem {
    let mark = match (row.switch, row.enabled) {
        (Switch::None, _) => Mark::Fixed,
        (_, true) => Mark::On,
        (_, false) => Mark::Off,
    };
    let desc = match row.kind {
        "mcp" => "MCP",
        kind => kind,
    };
    let toggle_id = match row.switch {
        Switch::None => None,
        Switch::Engine => Some(format!("ext:{}:{}", row.kind, row.id)),
        Switch::Shared => Some(format!("extshared:{}:{}", row.kind, row.id)),
    };
    let toggle = |label: &str, id: String| {
        let on = row.enabled;
        PopupItem::new(label, ItemKind::Toggle { id, on })
    };
    let mut kids = Vec::new();
    if let Some(scope) = &row.scope {
        kids.push(PopupItem::action(
            "Edit",
            format!("ext:edit:{scope}:{}", row.id),
        ));
        kids.push(PopupItem::action(
            "Remove",
            format!("ext:rm:{scope}:{}", row.id),
        ));
        if let Some(srv) = cfg.and_then(|c| get_server(c, scope, &row.id)) {
            kids.extend(redacted_rows("env", &srv.env));
            kids.extend(redacted_rows("header", &srv.headers));
        }
    }
    kids.extend(
        row.notes
            .iter()
            .flat_map(|n| wrap(n))
            .map(|line| PopupItem::action(line, "noop")),
    );
    if kids.is_empty() {
        let item = match toggle_id {
            Some(id) => toggle(&row.name, id),
            None => PopupItem {
                mark: Some(mark),
                ..PopupItem::action(&row.name, "noop")
            },
        };
        return item.with_desc(desc).with_value(row.info.clone());
    }
    if let Some(id) = toggle_id {
        kids.insert(0, toggle("Enabled", id));
    }
    PopupItem {
        mark: Some(mark),
        key_hint: row.scope.is_some().then_some("e edit"),
        ..PopupItem::new(&row.name, ItemKind::Submenu(kids))
    }
    .with_desc(desc)
    .with_value(row.info.clone())
}

pub const OLD_DAEMON: &str = "Update the daemon to see shared extensions.";

/// Footer of the Extensions list.
pub const LIST_HINT: &str = "enter open · space toggle · tab view · / search · esc back";

/// Views of `/extensions`; the install catalog is its own modal, not a view.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExtView {
    All,
    Engine,
}

/// Title of the Extensions panel; every switch there applies to all chats.
pub const TITLE: &str = "Extensions · all chats";

/// Title of the catalog modal and label of the action row that opens it.
pub const INSTALL_TITLE: &str = "Install skills & MCP servers";

/// View switcher of Extensions, with the selected view flagged.
pub fn view_tabs(view: ExtView, agent: AgentType) -> Vec<(String, bool)> {
    std::iter::once(("All", view == ExtView::All))
        .chain(
            AgentType::ALL
                .iter()
                .map(|a| (a.as_str(), view == ExtView::Engine && *a == agent)),
        )
        .map(|(name, on)| (name.to_string(), on))
        .collect()
}

/// Tab order: All, then each engine, then All again.
pub fn cycle_view(view: ExtView, agent: AgentType, back: bool) -> (ExtView, AgentType) {
    let n = AgentType::ALL.len() + 1;
    let current = match view {
        ExtView::All => 0,
        ExtView::Engine => 1 + AgentType::ALL.iter().position(|a| *a == agent).unwrap_or(0),
    };
    let next = (current + if back { n - 1 } else { 1 }) % n;
    match next {
        0 => (ExtView::All, agent),
        i => (ExtView::Engine, AgentType::ALL[i - 1]),
    }
}

/// The `Extensions` submenu of the settings popup.
pub fn extensions_menu(d: &ExtensionsData) -> PopupItem {
    let message = |text: &str| PopupItem::action(text, "noop");
    let shared = d.shared.filter(|_| !d.shared_unsupported);
    let mut items = Vec::new();
    let mut count = 0;
    if d.all {
        match shared {
            Some(s) => {
                let rows = all_rows(s, d.config);
                count = rows.len();
                items.extend(rows.iter().map(|r| popup_row(r, d.config)));
                if rows.is_empty() {
                    items.push(message("No shared extensions"));
                }
            }
            None if d.shared_unsupported => items.push(message(OLD_DAEMON)),
            None => match d.shared_error {
                Some(e) => items.extend(wrap(e).iter().map(|l| message(l))),
                None => items.push(message("Loading...")),
            },
        }
    } else {
        let catalog = d.catalog.filter(|c| c.agent == d.agent);
        let (common, only) = engine_rows(catalog, d.config, shared, d.agent);
        count = common.len() + only.len();
        for (title, rows) in [
            ("Shared".to_string(), common),
            (format!("{} only", engine_title(d.agent)), only),
        ] {
            if !rows.is_empty() {
                items.push(message(&title));
                items.extend(rows.iter().map(|r| popup_row(r, d.config)));
            }
        }
        if catalog.is_none() {
            items.push(message("Loading..."));
        } else if items.is_empty() {
            items.push(message("No extensions"));
        }
    }
    let view = if d.all { "All" } else { d.agent.as_str() };
    items.push(PopupItem::separator());
    items.push(PopupItem::action(INSTALL_TITLE, INSTALL_ID).with_value("i"));
    let add_common = PopupItem::action("Add MCP server (all engines)", format!("ext:add:{COMMON}"));
    items.push(if d.all {
        PopupItem {
            label: ADD_MCP.to_string(),
            ..add_common
        }
        .with_value("a")
    } else {
        let scopes = vec![
            add_common,
            PopupItem::action(
                format!("Add MCP server ({} only)", d.agent.as_str()),
                format!("ext:add:{}", d.agent.as_str()),
            ),
        ];
        PopupItem::new(ADD_MCP, ItemKind::Submenu(scopes)).with_value("a")
    });
    items.push(PopupItem::action("+ Custom skill", "ext:skill").with_value("s"));
    PopupItem::new("Extensions", ItemKind::Submenu(items)).with_value(format!("{view} · {count}"))
}

/// First item row of the Extensions list, skipping headers; 0 when there is none.
pub fn first_row(items: &[PopupItem]) -> usize {
    // Headers and messages have no value; the actions follow the separator.
    items
        .iter()
        .take_while(|i| !matches!(i.kind, ItemKind::Separator))
        .position(|i| i.value.is_some())
        .unwrap_or(0)
}

const ADD_MCP: &str = "+ Custom MCP server";

/// Action id of the row that opens the install catalog.
pub const INSTALL_ID: &str = "ext:install";

/// Shortcut of the Extensions list that the generic popup does not handle.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ListKey {
    View {
        back: bool,
    },
    Run(String),
    Toggle(String, bool),
    /// Open the submenu at this row.
    Open(usize),
    Message(&'static str),
}

/// Maps `key` while the Extensions list is open; `None` leaves it to the popup.
pub fn list_key(popup: &Popup, key: KeyEvent) -> Option<ListKey> {
    if key
        .modifiers
        .intersects(KeyModifiers::CONTROL | KeyModifiers::ALT)
    {
        return None;
    }
    // While searching, letters and spaces belong to the query.
    if popup.filter().is_some() && !matches!(key.code, KeyCode::Tab | KeyCode::BackTab) {
        return None;
    }
    let items = popup.items();
    let children = || match popup.selected_item().map(|i| &i.kind) {
        Some(ItemKind::Submenu(c)) => c.as_slice(),
        _ => &[],
    };
    match key.code {
        KeyCode::Tab => Some(ListKey::View { back: false }),
        KeyCode::BackTab => Some(ListKey::View { back: true }),
        // Plain toggle rows are handled by the popup itself.
        KeyCode::Char(' ') => children().iter().find_map(|c| match &c.kind {
            ItemKind::Toggle { id, on } => Some(ListKey::Toggle(id.clone(), !on)),
            _ => None,
        }),
        KeyCode::Char('e') => Some(
            children()
                .iter()
                .find_map(|c| match &c.kind {
                    ItemKind::Action(id) if id.starts_with("ext:edit:") => {
                        Some(ListKey::Run(id.clone()))
                    }
                    _ => None,
                })
                .unwrap_or(ListKey::Message(
                    "Only tillr-managed MCP servers can be edited",
                )),
        ),
        KeyCode::Char('a') => items.iter().enumerate().find_map(|(i, it)| match &it.kind {
            ItemKind::Submenu(_) if it.label == ADD_MCP => Some(ListKey::Open(i)),
            ItemKind::Action(id) if id.starts_with("ext:add:") => Some(ListKey::Run(id.clone())),
            _ => None,
        }),
        KeyCode::Char('s') => Some(ListKey::Run("ext:skill".to_string())),
        KeyCode::Char('i') => Some(ListKey::Run(INSTALL_ID.to_string())),
        _ => None,
    }
}

/// `extshared:<kind>:<id>` toggle id -> (`kind`, `id`).
pub fn parse_shared_toggle_id(id: &str) -> Option<(&str, &str)> {
    let (kind, rest) = id.strip_prefix("extshared:")?.split_once(':')?;
    matches!(kind, "mcp" | "skill").then_some((kind, rest))
}

/// Mirrors the shared switches into the cached MCP config, so a later save does not send a
/// stale `enabled`.
pub fn mirror_enabled(cfg: &mut ManagedMcpConfig, shared: &SharedExtensionsResponse) {
    for it in shared.items.iter().filter(|i| i.kind == "mcp") {
        if let Some(server) = cfg.common.as_mut().and_then(|c| c.get_mut(&it.id)) {
            server.enabled = (!it.enabled).then_some(false);
        }
    }
}

/// `ext:<kind>:<id>` toggle id -> (`kind`, `id`).
pub fn parse_toggle_id(id: &str) -> Option<(&str, &str)> {
    let (kind, rest) = id.strip_prefix("ext:")?.split_once(':')?;
    matches!(kind, "mcp" | "plugin" | "skill").then_some((kind, rest))
}

/// `<scope>:<name>` tail of `ext:edit:` / `ext:rm:` ids.
pub fn parse_scoped(rest: &str) -> Option<(&str, &str)> {
    rest.split_once(':')
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::popup::PopupOutcome;
    use crate::protocol::SharedExtensionEngineState;

    fn item(id: &str, enabled: bool, source: &str) -> ExtensionItem {
        ExtensionItem {
            id: id.into(),
            name: id.into(),
            enabled,
            source: Some(source.into()),
            ..Default::default()
        }
    }

    fn key(c: KeyCode) -> KeyEvent {
        KeyEvent::new(c, KeyModifiers::NONE)
    }

    fn cfg() -> ManagedMcpConfig {
        let (_, s) = parse_server_line("gh npx -y gh-mcp").unwrap();
        ManagedMcpConfig {
            common: Some(BTreeMap::from([("gh".to_string(), s)])),
            engines: None,
        }
    }

    #[test]
    fn catalog_json_parses_with_defaults() {
        let c: ExtensionsCatalog = serde_json::from_str(
            r#"{"agent":"claude","mcps":[{"id":"a","name":"a","enabled":true,"source":"tillr","toggleable":false}],"plugins":[],"skills":[{"id":"s","name":"s","enabled":false}]}"#,
        )
        .unwrap();
        assert_eq!(c.mcps[0].toggleable, Some(false));
        assert_eq!(c.skills[0].source, None);
        let old: ExtensionsCatalog = serde_json::from_str(r#"{"agent":"agy"}"#).unwrap();
        assert!(old.mcps.is_empty() && old.skills.is_empty());
    }

    #[test]
    fn managed_config_roundtrips_redacted_secrets() {
        let raw = r#"{"common":{"x":{"type":"http","url":"https://h/?k=********","headers":{"A":"********"},"autoAllow":true}}}"#;
        let c: ManagedMcpConfig = serde_json::from_str(raw).unwrap();
        let back: serde_json::Value = serde_json::to_value(&c).unwrap();
        assert_eq!(
            back,
            serde_json::from_str::<serde_json::Value>(raw).unwrap()
        );
    }

    fn data<'a>(
        all: bool,
        catalog: Option<&'a ExtensionsCatalog>,
        config: Option<&'a ManagedMcpConfig>,
        shared: Option<&'a SharedExtensionsResponse>,
    ) -> ExtensionsData<'a> {
        ExtensionsData {
            all,
            agent: AgentType::Claude,
            catalog,
            config,
            shared,
            shared_unsupported: false,
            shared_error: None,
        }
    }

    fn shared_item(kind: &str, id: &str, enabled: bool, off: &[&str]) -> SharedExtensionItem {
        let engines = AGENT_ORDER
            .iter()
            .take(5)
            .map(|a| {
                let differs = off.contains(a);
                (
                    a.to_string(),
                    SharedExtensionEngineState {
                        active: enabled != differs,
                        reason: differs.then(|| format!("{a} cannot")),
                    },
                )
            })
            .collect();
        SharedExtensionItem {
            kind: kind.into(),
            id: id.into(),
            name: id.into(),
            enabled,
            engines,
        }
    }

    fn shared(items: Vec<SharedExtensionItem>) -> SharedExtensionsResponse {
        SharedExtensionsResponse { items }
    }

    fn children(menu: &PopupItem) -> &[PopupItem] {
        match &menu.kind {
            ItemKind::Submenu(c) => c,
            _ => panic!("not a submenu"),
        }
    }

    /// `(mark label kind, value)` of each row.
    fn rows(menu: &PopupItem) -> Vec<(String, String)> {
        children(menu)
            .iter()
            .map(|i| {
                let mark = match (&i.kind, i.mark) {
                    (ItemKind::Toggle { on: true, .. }, _) | (_, Some(Mark::On)) => "● ",
                    (ItemKind::Toggle { on: false, .. }, _) | (_, Some(Mark::Off)) => "○ ",
                    _ => "",
                };
                let desc = i.desc.as_deref().map(|d| format!(" {d}"));
                (
                    format!("{mark}{}{}", i.label, desc.unwrap_or_default()),
                    i.value.clone().unwrap_or_default(),
                )
            })
            .collect()
    }

    fn pair(a: &str, b: &str) -> (String, String) {
        (a.to_string(), b.to_string())
    }

    fn open_list(menu: PopupItem) -> Popup {
        let mut p = Popup::new("Settings", vec![menu]);
        p.handle_key(key(KeyCode::Enter));
        p
    }

    #[test]
    fn availability_wording() {
        let text = |i| availability(&i).0;
        assert_eq!(text(shared_item("mcp", "a", true, &[])), "all engines");
        assert_eq!(
            text(shared_item("mcp", "a", true, &["codex", "copilot"])),
            "not on codex, copilot"
        );
        assert_eq!(
            text(shared_item("mcp", "a", false, &[])),
            "off for all engines"
        );
        let (t, reasons) = availability(&shared_item("skill", "a", false, &["agy"]));
        assert_eq!(t, "still on agy");
        assert_eq!(reasons, ["agy: agy cannot"]);
    }

    #[test]
    fn shared_json_parses_and_skill_names_are_validated() {
        let r: SharedExtensionsResponse = serde_json::from_str(
            r#"{"items":[{"kind":"skill","id":"s","name":"s","enabled":true,"engines":{"kimi":{"active":false,"reason":"no"}}}],"browser":{"connected":false}}"#,
        )
        .unwrap();
        assert_eq!(availability(&r.items[0]).0, "not on kimi");
        let r_grok: SharedExtensionsResponse = serde_json::from_str(
            r#"{"items":[{"kind":"skill","id":"s","name":"s","enabled":true,"engines":{"grok":{"active":false,"reason":"no"}}}],"browser":{"connected":false}}"#,
        )
        .unwrap();
        assert_eq!(availability(&r_grok.items[0]).0, "not on grok");
        let r_mistral: SharedExtensionsResponse = serde_json::from_str(
            r#"{"items":[{"kind":"skill","id":"s","name":"s","enabled":true,"engines":{"mistral":{"active":false,"reason":"no"}}}],"browser":{"connected":false}}"#,
        )
        .unwrap();
        assert_eq!(availability(&r_mistral.items[0]).0, "not on mistral");
        let i: ExtensionItem = serde_json::from_str(
            r#"{"id":"s","name":"s","enabled":true,"shared":true,"inactiveReason":"x"}"#,
        )
        .unwrap();
        assert!(i.shared && i.inactive_reason.as_deref() == Some("x"));
        for ok in ["a", "team-lead", "x2", &"a".repeat(64)] {
            assert!(valid_skill_name(ok), "{ok}");
        }
        for bad in ["", "A", "a_b", "-a", "a-", "a--b", "a b", &"a".repeat(65)] {
            assert!(!valid_skill_name(bad), "{bad}");
        }
    }

    #[test]
    fn all_view_lists_mcps_then_skills_with_marks() {
        let s = shared(vec![
            shared_item("skill", "team-lead", true, &["codex"]),
            shared_item("mcp", "context7", true, &[]),
            shared_item("mcp", "playwright", false, &[]),
        ]);
        let menu = extensions_menu(&data(true, None, None, Some(&s)));
        assert_eq!(menu.value.as_deref(), Some("All · 3"));
        assert_eq!(
            rows(&menu)[..3],
            [
                pair("● context7 MCP", "all engines"),
                pair("○ playwright MCP", "off for all engines"),
                pair("● team-lead skill", "not on codex"),
            ]
        );
        // Reasons are reachable in the row's submenu, next to its switch.
        let kids = children(&children(&menu)[2]);
        assert!(
            matches!(&kids[0].kind, ItemKind::Toggle { id, .. } if id == "extshared:skill:team-lead")
        );
        assert_eq!(kids[1].label, "codex: codex cannot");
    }

    #[test]
    fn kind_column_lines_up_with_long_names() {
        let s = shared(vec![
            shared_item("mcp", "context7", true, &[]),
            shared_item("skill", "verification-before-completion", true, &[]),
        ]);
        let menu = extensions_menu(&data(true, None, None, Some(&s)));
        let p = open_list(menu).with_slash_search();
        let mut term = ratatui::Terminal::new(ratatui::backend::TestBackend::new(80, 24)).unwrap();
        term.draw(|f| {
            crate::panel::draw_popup(f, &p);
        })
        .unwrap();
        let buf = term.backend().buffer();
        let column = |word: &str| {
            (0..24).find_map(|y| {
                let line: String = (0..80).map(|x| buf[(x, y)].symbol()).collect();
                line.find(word).map(|b| line[..b].chars().count())
            })
        };
        assert!(column("MCP").is_some());
        assert_eq!(column("MCP"), column("skill"));
    }

    #[test]
    fn all_view_reports_loading_errors_and_old_daemons() {
        let first = |d: &ExtensionsData| children(&extensions_menu(d))[0].label.clone();
        let mut d = data(true, None, None, None);
        assert_eq!(first(&d), "Loading...");
        d.shared_error = Some("boom");
        assert_eq!(first(&d), "boom");
        d.shared_unsupported = true;
        assert_eq!(first(&d), OLD_DAEMON);
    }

    #[test]
    fn engine_view_splits_shared_and_engine_only() {
        let mut shared_skill = item("sk", true, "native");
        shared_skill.shared = true;
        let cat = ExtensionsCatalog {
            agent: AgentType::Claude,
            mcps: vec![item("gh", true, "tillr"), item("fs", false, "native")],
            plugins: vec![item("p", true, "plugin")],
            skills: vec![shared_skill],
        };
        let config = cfg();
        let s = shared(vec![
            shared_item("mcp", "gh", true, &[]),
            shared_item("skill", "sk", true, &[]),
        ]);
        let menu = extensions_menu(&data(false, Some(&cat), Some(&config), Some(&s)));
        assert_eq!(
            rows(&menu)[..6],
            [
                pair("Shared", ""),
                pair("● gh MCP", "all engines"),
                pair("● sk skill", "all engines"),
                pair("Claude only", ""),
                pair("○ fs MCP", "Claude only"),
                pair("● p plugin", "plugin"),
            ]
        );
        let toggle_id = |i: usize| match &children(&menu)[i].kind {
            ItemKind::Toggle { id, .. } => id.clone(),
            _ => panic!("no switch at {i}"),
        };
        assert_eq!(toggle_id(2), "extshared:skill:sk");
        assert_eq!(toggle_id(4), "ext:mcp:fs");
    }

    #[test]
    fn older_daemon_keeps_engine_rows_and_name_conflicts_have_no_switch() {
        let mut conflict = item("shared:sk", false, "native");
        conflict.shared = true;
        conflict.toggleable = Some(false);
        conflict.inactive = true;
        conflict.inactive_reason = Some("name conflict".into());
        let cat = ExtensionsCatalog {
            agent: AgentType::Claude,
            mcps: vec![],
            plugins: vec![],
            skills: vec![item("sk", true, "native"), conflict],
        };
        let config = cfg();
        let s = shared(vec![shared_item("skill", "sk", true, &[])]);
        let (common, only) = engine_rows(Some(&cat), Some(&config), Some(&s), AgentType::Claude);
        let ids: Vec<_> = common.iter().map(|r| (r.id.as_str(), r.switch)).collect();
        assert_eq!(ids, [("gh", Switch::Shared), ("shared:sk", Switch::None)]);
        assert_eq!(only[0].switch, Switch::Engine);
        let (common, _) = engine_rows(Some(&cat), Some(&config), None, AgentType::Claude);
        assert_eq!(
            (common[0].id.as_str(), common[0].switch),
            ("gh", Switch::None)
        );
    }

    #[test]
    fn empty_engine_view_does_not_start_with_a_separator() {
        let cat = ExtensionsCatalog {
            agent: AgentType::Claude,
            mcps: vec![],
            plugins: vec![],
            skills: vec![],
        };
        let menu = extensions_menu(&data(false, Some(&cat), None, None));
        let items = children(&menu);
        assert_eq!(items[0].label, "No extensions");
        let mut popup = open_list(menu.clone());
        popup.restore(vec![0], first_row(items));
        let selected = popup.selected_item().expect("a row is selected");
        assert!(!matches!(selected.kind, ItemKind::Separator));
    }

    #[test]
    fn view_cycle_and_title() {
        let mut view = (ExtView::All, AgentType::Claude);
        let mut seen = Vec::new();
        for _ in 0..AgentType::ALL.len() + 1 {
            view = cycle_view(view.0, view.1, false);
            seen.push(view.0);
        }
        assert_eq!(seen.first(), Some(&ExtView::Engine), "right after All");
        assert_eq!(seen.last(), Some(&ExtView::All));
        assert_eq!(
            seen.iter().filter(|v| **v == ExtView::Engine).count(),
            AgentType::ALL.len()
        );
        assert_eq!(
            cycle_view(ExtView::All, AgentType::Claude, true),
            (ExtView::Engine, *AgentType::ALL.last().unwrap())
        );
        assert_eq!(
            cycle_view(ExtView::Engine, AgentType::ALL[0], true).0,
            ExtView::All
        );
        let names = |view, agent| {
            view_tabs(view, agent)
                .into_iter()
                .map(|(n, on)| if on { format!("[{n}]") } else { n })
                .collect::<Vec<_>>()
                .join(" ")
        };
        assert!(names(ExtView::All, AgentType::Claude).starts_with("[All] agy"));
        assert!(
            names(ExtView::Engine, AgentType::Codex).starts_with("All agy claude opencode [codex]")
        );
        assert!(!names(ExtView::All, AgentType::Claude).contains("Browse"));
    }

    #[test]
    fn every_view_ends_with_the_three_action_rows() {
        for all in [true, false] {
            let menu = extensions_menu(&data(all, None, None, None));
            let items = children(&menu);
            let tail = &rows(&menu)[items.len() - 3..];
            assert_eq!(
                tail,
                [
                    pair(INSTALL_TITLE, "i"),
                    pair("+ Custom MCP server", "a"),
                    pair("+ Custom skill", "s"),
                ]
            );
            assert!(matches!(items[items.len() - 4].kind, ItemKind::Separator));
        }
    }

    #[test]
    fn install_key_is_left_to_the_search_query() {
        let mut p = open_list(extensions_menu(&data(true, None, None, None))).with_slash_search();
        let install = Some(ListKey::Run(INSTALL_ID.into()));
        assert_eq!(list_key(&p, key(KeyCode::Char('i'))), install);
        p.handle_key(key(KeyCode::Char('/')));
        assert_eq!(p.filter(), Some(""));
        assert_eq!(list_key(&p, key(KeyCode::Char('i'))), None);
    }

    #[test]
    fn list_keys_map_to_actions() {
        let config = cfg();
        let s = shared(vec![
            shared_item("mcp", "gh", true, &[]),
            shared_item("skill", "sk", false, &[]),
        ]);
        let mut p = open_list(extensions_menu(&data(true, None, Some(&config), Some(&s))));
        let k = |p: &Popup, c| list_key(p, key(c));
        assert_eq!(k(&p, KeyCode::Tab), Some(ListKey::View { back: false }));
        assert_eq!(k(&p, KeyCode::BackTab), Some(ListKey::View { back: true }));
        assert_eq!(
            k(&p, KeyCode::Char(' ')),
            Some(ListKey::Toggle("extshared:mcp:gh".into(), false))
        );
        assert_eq!(
            k(&p, KeyCode::Char('e')),
            Some(ListKey::Run("ext:edit:common:gh".into()))
        );
        assert_eq!(
            k(&p, KeyCode::Char('a')),
            Some(ListKey::Run("ext:add:common".into()))
        );
        assert_eq!(
            k(&p, KeyCode::Char('s')),
            Some(ListKey::Run("ext:skill".into()))
        );
        assert_eq!(k(&p, KeyCode::Down), None);
        p.handle_key(key(KeyCode::Down));
        // A plain toggle row is left to the popup.
        assert_eq!(k(&p, KeyCode::Char(' ')), None);
        assert!(matches!(
            k(&p, KeyCode::Char('e')),
            Some(ListKey::Message(_))
        ));
        assert_eq!(
            p.handle_key(key(KeyCode::Char(' '))),
            PopupOutcome::Toggled("extshared:skill:sk".into(), true)
        );
    }

    #[test]
    fn engine_view_add_offers_both_scopes() {
        let p = open_list(extensions_menu(&data(false, None, None, None)));
        let Some(ListKey::Open(row)) = list_key(&p, key(KeyCode::Char('a'))) else {
            panic!("expected the scope chooser")
        };
        let ids: Vec<_> = match &p.items()[row].kind {
            ItemKind::Submenu(c) => c
                .iter()
                .map(|i| match &i.kind {
                    ItemKind::Action(id) => id.as_str(),
                    _ => "",
                })
                .collect(),
            _ => panic!(),
        };
        assert_eq!(ids, ["ext:add:common", "ext:add:claude"]);
    }

    #[test]
    fn mirrored_switch_survives_a_later_edit() {
        let mut config = cfg();
        mirror_enabled(
            &mut config,
            &shared(vec![shared_item("mcp", "gh", false, &[])]),
        );
        let next = upsert_server(
            &config,
            COMMON,
            true,
            "gh",
            parse_target("npx other").unwrap(),
        )
        .unwrap();
        assert_eq!(next.common.unwrap()["gh"].enabled, Some(false));
    }

    #[test]
    fn parses_stdio_and_http_lines() {
        let (n, s) = parse_server_line("fs  npx -y server /tmp").unwrap();
        assert_eq!((n.as_str(), s.kind.as_str()), ("fs", "stdio"));
        assert_eq!(s.args.as_deref().unwrap(), ["-y", "server", "/tmp"]);
        assert_eq!(format_target(&s), "npx -y server /tmp");
        let (_, h) = parse_server_line("web https://x.dev/mcp").unwrap();
        assert_eq!(h.url.as_deref(), Some("https://x.dev/mcp"));
        assert!(parse_server_line("web").is_err());
        assert!(parse_server_line("bad!name cmd").is_err());
        assert!(parse_server_line("tillr cmd").is_err());
        assert!(parse_server_line("a__b cmd").is_err());
        assert!(parse_server_line("w https://x extra").is_err());
    }

    #[test]
    fn quoted_args_roundtrip_through_edit_prefill() {
        let (_, s) = parse_server_line(r#"fs node "my server.js" --root '/a b' "" x"#).unwrap();
        assert_eq!(s.command.as_deref(), Some("node"));
        assert_eq!(
            s.args.as_deref().unwrap(),
            ["my server.js", "--root", "/a b", "", "x"]
        );
        assert_eq!(parse_target(&format_target(&s)).unwrap(), s);
        assert!(parse_target("node 'oops").is_err());
    }

    #[test]
    fn edit_keeps_name_and_secrets_and_add_rejects_duplicates() {
        let mut c = cfg();
        c.common.as_mut().unwrap().get_mut("gh").unwrap().env =
            Some(BTreeMap::from([("T".into(), "********".into())]));
        let s = parse_target("npx other").unwrap();
        let n = upsert_server(&c, COMMON, true, "gh", s.clone()).unwrap();
        let common = n.common.unwrap();
        assert_eq!(common.keys().collect::<Vec<_>>(), ["gh"]);
        assert_eq!(common["gh"].env.as_ref().unwrap()["T"], "********");
        assert!(upsert_server(&c, COMMON, false, "gh", s).is_err());
        let e = parse_target("https://u").unwrap();
        let n = upsert_server(&ManagedMcpConfig::default(), "claude", false, "e", e).unwrap();
        assert_eq!(
            find_scope(&n, AgentType::Claude, "e").as_deref(),
            Some("claude")
        );
        assert_eq!(find_scope(&n, AgentType::Agy, "e"), None);
        let n = remove_server(&n, "claude", "e");
        assert_eq!(n, ManagedMcpConfig::default());
    }
}
