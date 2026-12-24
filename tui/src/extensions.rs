//! Settings › Extensions: one list of MCP servers, plugins and skills for an engine, plus
//! management of the tillr-managed MCP servers. Pure builders and parsers; the app wires I/O.

use crate::popup::{ItemKind, PopupItem};
use crate::protocol::{
    AgentType, ExtensionItem, ExtensionsCatalog, ManagedMcpConfig, ManagedMcpServer,
};
use std::collections::BTreeMap;

/// Scope of servers shared by every engine.
pub const COMMON: &str = "common";

pub struct ExtensionsData<'a> {
    pub agent: AgentType,
    pub catalog: Option<&'a ExtensionsCatalog>,
    pub config: Option<&'a ManagedMcpConfig>,
}

/// Scope holding `name` for `agent`: the engine override wins over the common set.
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
    }
    servers.insert(name.to_string(), server);
    prune(&mut next);
    Ok(next)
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

fn type_label(kind: &str) -> &'static str {
    match kind {
        "mcp" => "MCP",
        "plugin" => "Plugin",
        _ => "Skill",
    }
}

fn state(on: bool) -> String {
    (if on { "on" } else { "off" }).to_string()
}

fn redacted_rows(label: &str, map: &Option<BTreeMap<String, String>>) -> Vec<PopupItem> {
    map.iter()
        .flatten()
        .map(|(k, v)| PopupItem::action(format!("{label} {k}"), "noop").with_value(v.clone()))
        .collect()
}

fn row(
    kind: &str,
    item: &ExtensionItem,
    agent: AgentType,
    cfg: Option<&ManagedMcpConfig>,
) -> PopupItem {
    let source = item.source.as_deref().unwrap_or("native");
    let managed = if kind == "mcp" && source == "tillr" {
        cfg.and_then(|c| find_scope(c, agent, &item.id).map(|s| (c, s)))
    } else {
        None
    };
    let scope = match &managed {
        Some((_, s)) => format!("tillr/{s}"),
        None => source.to_string(),
    };
    let mut label = format!("{} · {} · {scope}", item.name, type_label(kind));
    if item.inactive {
        label.push_str(" (inactive)");
    }
    let search = item.summary.clone().unwrap_or_default();
    let it = if let Some((c, s)) = managed {
        let server = get_server(c, &s, &item.id);
        let mut kids = vec![
            PopupItem::action("Edit", format!("ext:edit:{s}:{}", item.id)),
            PopupItem::action("Remove", format!("ext:rm:{s}:{}", item.id)),
        ];
        if let Some(srv) = server {
            kids.extend(redacted_rows("env", &srv.env));
            kids.extend(redacted_rows("header", &srv.headers));
        }
        PopupItem {
            label,
            search: None,
            hidden_unfiltered: false,
            value: Some(state(true)),
            kind: ItemKind::Submenu(kids),
        }
    } else if item.toggleable == Some(false) {
        PopupItem::action(label, "noop").with_value(state(item.enabled))
    } else {
        PopupItem {
            label,
            search: None,
            hidden_unfiltered: false,
            value: None,
            kind: ItemKind::Toggle {
                id: format!("ext:{kind}:{}", item.id),
                on: item.enabled,
            },
        }
    };
    it.with_search(search)
}

/// The `Extensions` submenu of the settings popup.
pub fn extensions_menu(d: &ExtensionsData) -> PopupItem {
    let mut items = vec![
        PopupItem::action("Engine (Enter: next)", "ext:agent").with_value(d.agent.as_str()),
        PopupItem::action("Add MCP server (all engines)", format!("ext:add:{COMMON}")),
        PopupItem::action(
            format!("Add MCP server ({} only)", d.agent.as_str()),
            format!("ext:add:{}", d.agent.as_str()),
        ),
    ];
    let mut count = 0;
    match d.catalog.filter(|c| c.agent == d.agent) {
        None => items.push(PopupItem::action("Loading...", "noop")),
        Some(c) => {
            for (kind, list) in [
                ("mcp", &c.mcps),
                ("plugin", &c.plugins),
                ("skill", &c.skills),
            ] {
                count += list.len();
                items.extend(list.iter().map(|i| row(kind, i, d.agent, d.config)));
            }
        }
    }
    PopupItem {
        label: "Extensions".to_string(),
        search: None,
        hidden_unfiltered: false,
        value: Some(format!("{} · {count}", d.agent.as_str())),
        kind: ItemKind::Submenu(items),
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
    use crate::popup::{Popup, PopupOutcome};
    use crossterm::event::{KeyCode, KeyEvent, KeyModifiers};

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

    #[test]
    fn menu_groups_types_and_scopes_in_one_list() {
        let cat = ExtensionsCatalog {
            agent: AgentType::Claude,
            mcps: vec![item("gh", true, "tillr"), item("fs", false, "native")],
            plugins: vec![item("p", true, "plugin")],
            skills: vec![item("sk", true, "native")],
        };
        let config = cfg();
        let menu = extensions_menu(&ExtensionsData {
            agent: AgentType::Claude,
            catalog: Some(&cat),
            config: Some(&config),
        });
        assert_eq!(menu.value.as_deref(), Some("claude · 4"));
        let ItemKind::Submenu(items) = menu.kind else {
            panic!()
        };
        let labels: Vec<_> = items.iter().skip(3).map(|i| i.label.as_str()).collect();
        assert_eq!(
            labels,
            [
                "gh · MCP · tillr/common",
                "fs · MCP · native",
                "p · Plugin · plugin",
                "sk · Skill · native"
            ]
        );
        assert!(matches!(items[3].kind, ItemKind::Submenu(_)));
        assert!(matches!(&items[4].kind, ItemKind::Toggle { id, on: false } if id == "ext:mcp:fs"));
    }

    #[test]
    fn keys_toggle_and_manage() {
        let cat = ExtensionsCatalog {
            agent: AgentType::Agy,
            mcps: vec![item("gh", true, "tillr"), item("fs", false, "native")],
            plugins: vec![],
            skills: vec![],
        };
        let config = cfg();
        let menu = extensions_menu(&ExtensionsData {
            agent: AgentType::Agy,
            catalog: Some(&cat),
            config: Some(&config),
        });
        let mut p = Popup::new("Settings", vec![menu]);
        p.handle_key(key(KeyCode::Enter)); // open Extensions
        assert_eq!(
            p.handle_key(key(KeyCode::Enter)),
            PopupOutcome::Run("ext:agent".into())
        );
        for _ in 0..3 {
            p.handle_key(key(KeyCode::Down));
        }
        p.handle_key(key(KeyCode::Enter)); // open managed row
        p.handle_key(key(KeyCode::Down));
        assert_eq!(
            p.handle_key(key(KeyCode::Enter)),
            PopupOutcome::Run("ext:rm:common:gh".into())
        );
        p.handle_key(key(KeyCode::Esc));
        p.handle_key(key(KeyCode::Down));
        assert_eq!(
            p.handle_key(key(KeyCode::Char(' '))),
            PopupOutcome::Toggled("ext:mcp:fs".into(), true)
        );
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
