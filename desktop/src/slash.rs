//! Slash-command registry of the composer autocomplete, mirroring the TUI
//! (`tui/src/commands.rs`): Tillr commands run locally, per-agent quick commands
//! reuse `crate::commands` (send vs insert semantics).

use crate::commands::{QuickCommand, quick_commands_for_agent};
use crate::protocol::AgentType;

/// Commands handled by the desktop app itself.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TillrCommand {
    Model,
    Sub,
    Handoff,
    HandoffNote,
    Copy,
    Chats,
    Options,
    Extensions,
    New,
    NewIn,
    Help,
    Cancel,
    Quit,
    System,
    Quota,
    Settings,
    Queue,
    Resume,
    Rewind,
}

/// Shared registry (`packages/shared/src/commands.json`): name, description and the clients
/// exposing each command. Handlers stay local to this client.
const REGISTRY_JSON: &str = include_str!("../../packages/shared/src/commands.json");

#[derive(serde::Deserialize)]
struct RegistryEntry {
    name: String,
    description: String,
    clients: Vec<String>,
    /// Alias left out of every listing; only its exact name offers it.
    #[serde(default)]
    hidden: bool,
}

/// Whether the registry marks `name` as a hidden alias.
fn is_hidden(name: &str) -> bool {
    static CELL: std::sync::OnceLock<Vec<String>> = std::sync::OnceLock::new();
    CELL.get_or_init(|| {
        let entries: Vec<RegistryEntry> =
            serde_json::from_str(REGISTRY_JSON).expect("valid shared command registry");
        entries
            .into_iter()
            .filter(|e| e.hidden)
            .map(|e| e.name)
            .collect()
    })
    .iter()
    .any(|n| n == name)
}

/// Local handler of every command this client implements.
const HANDLERS: [(&str, TillrCommand); 19] = [
    ("model", TillrCommand::Model),
    ("sub", TillrCommand::Sub),
    ("handoff", TillrCommand::Handoff),
    ("handoff-note", TillrCommand::HandoffNote),
    ("copy", TillrCommand::Copy),
    ("chats", TillrCommand::Chats),
    ("options", TillrCommand::Options),
    ("extensions", TillrCommand::Extensions),
    ("new", TillrCommand::New),
    ("new-in", TillrCommand::NewIn),
    ("help", TillrCommand::Help),
    ("cancel", TillrCommand::Cancel),
    ("quit", TillrCommand::Quit),
    ("system", TillrCommand::System),
    ("quota", TillrCommand::Quota),
    ("settings", TillrCommand::Settings),
    ("queue", TillrCommand::Queue),
    ("resume", TillrCommand::Resume),
    ("rewind", TillrCommand::Rewind),
];

/// Tillr commands exposed to this client, in registry order.
pub fn tillr_commands() -> &'static [(&'static str, &'static str, TillrCommand)] {
    static CELL: std::sync::OnceLock<Vec<(&'static str, &'static str, TillrCommand)>> =
        std::sync::OnceLock::new();
    CELL.get_or_init(|| {
        let entries: Vec<RegistryEntry> =
            serde_json::from_str(REGISTRY_JSON).expect("valid shared command registry");
        entries
            .into_iter()
            .filter(|e| e.clients.iter().any(|c| c == "desktop"))
            .map(|e| {
                let cmd = HANDLERS
                    .iter()
                    .find(|(n, _)| *n == e.name)
                    .map(|(_, c)| *c)
                    .unwrap_or_else(|| panic!("no handler for /{}", e.name));
                let name: &'static str = Box::leak(e.name.into_boxed_str());
                let desc: &'static str = Box::leak(e.description.into_boxed_str());
                (name, desc, cmd)
            })
            .collect()
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SlashAction {
    Tillr(TillrCommand),
    Agent(&'static QuickCommand),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SlashEntry {
    /// Display name, e.g. `/model`.
    pub label: String,
    pub description: &'static str,
    pub action: SlashAction,
}

/// Match rank of `name` for `query` (lower is better); `None` when it does not match.
fn match_rank(name: &str, query: &str) -> Option<u8> {
    if query.is_empty() {
        return Some(0);
    }
    let name = name.to_lowercase();
    let query = query.to_lowercase();
    if name.starts_with(&query) {
        return Some(0);
    }
    if name.contains(&query) {
        return Some(1);
    }
    let mut chars = name.chars();
    if query.chars().all(|q| chars.any(|c| c == q)) {
        return Some(2);
    }
    None
}

/// Whether the composer text should open the slash popup: starts with `/`
/// and contains no whitespace.
pub fn is_slash_query(text: &str) -> bool {
    text.starts_with('/') && !text.contains(char::is_whitespace)
}

/// Filters the registry by composer text (e.g. `/co`). Tillr commands come before the
/// agent's quick commands within the same match rank, and prefix matches are listed
/// before substring and fuzzy ones across both groups. Tillr names win on clashes.
pub fn filter(agent: Option<AgentType>, text: &str) -> Vec<SlashEntry> {
    let query = text.trim_start_matches('/');
    let mut all: Vec<(u8, SlashEntry)> = tillr_commands()
        .iter()
        .filter(|(name, _, _)| !is_hidden(name) || name.eq_ignore_ascii_case(query))
        .filter_map(|(name, desc, cmd)| {
            match_rank(name, query).map(|r| {
                (
                    r,
                    SlashEntry {
                        label: format!("/{name}"),
                        description: desc,
                        action: SlashAction::Tillr(*cmd),
                    },
                )
            })
        })
        .collect();
    if let Some(agent) = agent {
        all.extend(
            quick_commands_for_agent(agent)
                .iter()
                .filter(|c| !tillr_commands().iter().any(|(n, _, _)| *n == c.id))
                .filter_map(|c| {
                    match_rank(c.id, query).map(|r| {
                        (
                            r,
                            SlashEntry {
                                label: c.label.to_string(),
                                description: c.description,
                                action: SlashAction::Agent(c),
                            },
                        )
                    })
                }),
        );
    }
    all.sort_by_key(|(r, _)| *r); // stable: Tillr first, then registry order, within a rank
    all.into_iter().map(|(_, e)| e).collect()
}

/// Entries shown by the popup for `text`, or none when it is not a slash query or
/// was dismissed (Esc, or the text a command just restored into the composer).
pub fn visible_entries(
    agent: Option<AgentType>,
    text: &str,
    dismissed: Option<&str>,
) -> Vec<SlashEntry> {
    if !is_slash_query(text) || dismissed == Some(text) {
        return Vec::new();
    }
    filter(agent, text)
}

/// Row height and spacing of the popup list, and its maximum visible height.
pub const POPUP_ROW_H: f32 = 30.0;
pub const POPUP_ROW_GAP: f32 = 2.0;
pub const POPUP_MAX_H: f32 = 280.0;

/// Height the popup list needs for `n` entries, capped at [`POPUP_MAX_H`].
pub fn popup_list_height(n: usize) -> f32 {
    if n == 0 {
        return 0.0;
    }
    let n = n as f32;
    (n * POPUP_ROW_H + (n - 1.0) * POPUP_ROW_GAP).min(POPUP_MAX_H)
}

/// The dismissed text to keep for this frame: it only applies to the exact text it was
/// set for, so any edit (even retyping the same text later) clears it.
pub fn next_dismissed(
    dismissed: Option<String>,
    last_text: Option<&str>,
    text: &str,
) -> Option<String> {
    if last_text == Some(text) {
        dismissed
    } else {
        None
    }
}

/// Whether Enter should run the selected entry. Exact or prefix matches take over Enter,
/// and so does any entry the user explicitly selected (arrow keys); otherwise the text is
/// sent literally (fuzzy hits, unknown custom commands).
pub fn enter_takes_over(entry: &SlashEntry, text: &str, selection_moved: bool) -> bool {
    selection_moved || entry.label.to_lowercase().starts_with(&text.to_lowercase())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn labels(v: &[SlashEntry]) -> Vec<&str> {
        v.iter().map(|e| e.label.as_str()).collect()
    }

    #[test]
    fn handoff_note_is_a_hidden_alias() {
        for q in ["/", "/h", "/hand", "/handoff", "/handoff-", "/note"] {
            let r = filter(Some(AgentType::Claude), q);
            assert!(!labels(&r).contains(&"/handoff-note"), "{q}");
        }
        for q in ["/handoff-note", "/Handoff-Note"] {
            let r = filter(Some(AgentType::Claude), q);
            assert_eq!(labels(&r)[0], "/handoff-note");
            assert!(matches!(
                r[0].action,
                SlashAction::Tillr(TillrCommand::HandoffNote)
            ));
            assert!(enter_takes_over(&r[0], q, false));
        }
    }

    #[test]
    fn consolidated_descriptions() {
        let desc = |q: &str| filter(None, q)[0].description;
        assert_eq!(desc("/handoff"), "Continue in a new chat with context");
        assert_eq!(
            desc("/sub"),
            "Change subscription (opens Handoff in an active chat)"
        );
    }

    #[test]
    fn dismissed_clears_when_text_changes() {
        let d = Some("/mo".to_string());
        assert_eq!(next_dismissed(d.clone(), Some("/mo"), "/mo"), d);
        assert_eq!(next_dismissed(d.clone(), Some("/mo"), "/m"), None);
        assert_eq!(next_dismissed(d.clone(), Some("/mo"), ""), None);
        assert_eq!(next_dismissed(d, None, "/mo"), None);
    }

    #[test]
    fn popup_height_grows_with_entries_and_is_capped() {
        assert_eq!(popup_list_height(0), 0.0);
        assert_eq!(popup_list_height(1), POPUP_ROW_H);
        assert!(popup_list_height(3) > popup_list_height(2));
        assert_eq!(popup_list_height(100), POPUP_MAX_H);
    }

    #[test]
    fn slash_query_requires_prefix_and_no_whitespace() {
        assert!(is_slash_query("/"));
        assert!(is_slash_query("/mod"));
        assert!(!is_slash_query("/model x"));
        assert!(!is_slash_query("hi /model"));
        assert!(!is_slash_query(""));
    }

    #[test]
    fn empty_query_lists_tillr_then_agent_commands() {
        let all = filter(Some(AgentType::Claude), "/");
        let listed = tillr_commands()
            .iter()
            .filter(|(n, _, _)| !is_hidden(n))
            .count();
        assert!(all.len() > listed);
        assert_eq!(all[0].label, "/model");
        assert!(matches!(
            all[0].action,
            SlashAction::Tillr(TillrCommand::Model)
        ));
        assert!(
            all[listed..]
                .iter()
                .all(|e| matches!(e.action, SlashAction::Agent(_)))
        );
        assert_eq!(filter(None, "/").len(), listed);
    }

    #[test]
    fn prefix_beats_substring_and_fuzzy() {
        let r = filter(Some(AgentType::Claude), "/co");
        let l = labels(&r);
        assert_eq!(l[0], "/copy");
        assert!(l.contains(&"/compact") && l.contains(&"/context"));
        let r = filter(Some(AgentType::Claude), "/cpt");
        assert!(labels(&r).contains(&"/compact"));
        assert!(filter(Some(AgentType::Claude), "/zzzz").is_empty());
    }

    #[test]
    fn prefix_matches_rank_before_fuzzy_across_groups() {
        // "/pl" is a prefix of the agent's /plan but only a substring/fuzzy hit of Tillr names.
        let r = filter(Some(AgentType::Claude), "/pl");
        assert_eq!(r[0].label, "/plan");
    }

    #[test]
    fn enter_only_takes_over_prefix_matches() {
        let r = filter(Some(AgentType::Claude), "/cpt");
        assert!(!r.is_empty());
        assert!(!enter_takes_over(&r[0], "/cpt", false));
        assert!(enter_takes_over(&r[0], "/cpt", true));
        let r = filter(Some(AgentType::Claude), "/compact");
        assert!(enter_takes_over(&r[0], "/compact", false));
        let r = filter(Some(AgentType::Claude), "/mod");
        assert!(enter_takes_over(&r[0], "/mod", false));
        // custom skill that only fuzzy-matches something must be sent literally
        let r = filter(Some(AgentType::Claude), "/my-skill");
        assert!(r.is_empty() || !enter_takes_over(&r[0], "/my-skill", false));
    }

    #[test]
    fn restored_command_text_is_dismissed_so_it_can_be_sent() {
        // run_quick_command restores "/compact" on Home / while busy; the popup must stay
        // closed so Enter sends the composer instead of re-running the entry forever.
        assert!(!visible_entries(Some(AgentType::Claude), "/compact", None).is_empty());
        assert!(visible_entries(Some(AgentType::Claude), "/compact", Some("/compact")).is_empty());
        assert!(!visible_entries(Some(AgentType::Claude), "/compac", Some("/compact")).is_empty());
        assert!(visible_entries(Some(AgentType::Claude), "hello", None).is_empty());
    }

    #[test]
    fn tillr_names_are_not_duplicated_by_agent_commands() {
        for agent in [AgentType::Claude, AgentType::Agy] {
            let r = filter(Some(agent), "/");
            for (n, _, _) in tillr_commands().iter().filter(|(n, _, _)| !is_hidden(n)) {
                assert_eq!(
                    r.iter().filter(|e| e.label == format!("/{n}")).count(),
                    1,
                    "{n}"
                );
            }
        }
    }

    #[test]
    fn agent_commands_keep_send_and_insert_modes() {
        let r = filter(Some(AgentType::Claude), "/compact");
        let SlashAction::Agent(c) = r[0].action else {
            panic!("expected agent command");
        };
        assert_eq!(c.command, "/compact");
        assert_eq!(c.mode, crate::commands::CommandMode::Send);
        let r = filter(Some(AgentType::Claude), "/plan");
        let SlashAction::Agent(c) = r[0].action else {
            panic!("expected agent command");
        };
        assert_eq!(c.mode, crate::commands::CommandMode::Insert);
    }

    #[test]
    fn registry_and_handlers_are_in_parity() {
        let reg: Vec<RegistryEntry> = serde_json::from_str(REGISTRY_JSON).unwrap();
        let names: Vec<&str> = reg
            .iter()
            .filter(|e| e.clients.iter().any(|c| c == "desktop"))
            .map(|e| e.name.as_str())
            .collect();
        // Every registry command has a handler (tillr_commands() panics otherwise)...
        assert_eq!(tillr_commands().len(), names.len());
        // ...and no handler exists outside the registry.
        for (n, _) in HANDLERS {
            assert!(names.contains(&n), "handler /{n} missing from registry");
        }
        assert_eq!(HANDLERS.len(), names.len());
    }
}
