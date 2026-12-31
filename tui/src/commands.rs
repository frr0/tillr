//! Slash-command registry: Tillr commands (run locally) and per-agent quick
//! commands (sent to the agent, mirroring `desktop/src/commands.rs`).

use crate::protocol::AgentType;

/// Commands handled by lazytillr itself.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TillrCommand {
    Model,
    Sub,
    Handoff,
    HandoffNew,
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
    /// TUI-local: manage parallel side agents (stop, diff, discard).
    Side,
    /// TUI-local: explicitly interrupt the running turn and send a message.
    StopSend,
    /// TUI-local: view, create, edit, pause, resume, run, and delete schedules (alias `/sched`).
    Schedules,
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
    ("handoff-note", TillrCommand::HandoffNew),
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

/// Commands implemented locally in the TUI without altering the shared registry.
const LOCAL_COMMANDS: [(&str, &str, TillrCommand); 3] = [
    (
        "side",
        "Manage parallel side agents (stop, diff, discard)",
        TillrCommand::Side,
    ),
    (
        "stop-send",
        "Stop the running turn and send message now",
        TillrCommand::StopSend,
    ),
    (
        "schedules",
        "Manage scheduled runs and quota triggers (/sched)",
        TillrCommand::Schedules,
    ),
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
            .filter(|e| e.clients.iter().any(|c| c == "tui"))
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
pub enum AgentCommandMode {
    /// Sent to the agent right away.
    Send,
    /// Inserted into the composer so the user can add arguments.
    Insert,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AgentCommand {
    pub id: &'static str,
    pub text: &'static str,
    pub description: &'static str,
    pub mode: AgentCommandMode,
}

const fn send(id: &'static str, text: &'static str, description: &'static str) -> AgentCommand {
    AgentCommand {
        id,
        text,
        description,
        mode: AgentCommandMode::Send,
    }
}

const fn ins(id: &'static str, text: &'static str, description: &'static str) -> AgentCommand {
    AgentCommand {
        id,
        text,
        description,
        mode: AgentCommandMode::Insert,
    }
}

const SUBAGENT: AgentCommand = ins(
    "subagent",
    "Use a subagent to ",
    "Delegate an isolated task to a subagent",
);

const CLAUDE_COMMANDS: [AgentCommand; 12] = [
    send(
        "compact",
        "/compact",
        "Compact conversation to free context window",
    ),
    send(
        "context",
        "/context",
        "Inspect current context window usage",
    ),
    send("usage", "/usage", "Show plan usage and rate limits"),
    send("cost", "/cost", "Show token usage and session cost"),
    send(
        "permissions",
        "/permissions",
        "View or update tool permissions",
    ),
    send(
        "status",
        "/status",
        "Show session, model, and account status",
    ),
    ins(
        "btw",
        "/btw ",
        "Ask a quick side question without derailing",
    ),
    ins("plan", "/plan ", "Plan a complex task step-by-step"),
    ins("review", "/review ", "Review current diff or pull request"),
    ins(
        "team-lead",
        "/team-lead ",
        "Orchestrate multi-model tasks with subagents",
    ),
    ins(
        "artifact",
        "/artifact ",
        "Create or update a structured artifact",
    ),
    SUBAGENT,
];

const AGY_COMMANDS: [AgentCommand; 14] = [
    send(
        "compact",
        "/compact",
        "Compact conversation to free context window",
    ),
    send("usage", "/usage", "Show account usage and quota"),
    send("context", "/context", "Inspect current context usage"),
    send(
        "permissions",
        "/permissions",
        "View or update tool permissions",
    ),
    ins("btw", "/btw ", "Ask a quick side question"),
    ins("plan", "/plan ", "Step-by-step planning before execution"),
    ins(
        "artifact",
        "/artifact ",
        "Create or update a structured artifact",
    ),
    ins(
        "boost",
        "/boost ",
        "Deep thinking, strategic plan, and rigorous verification",
    ),
    ins(
        "teamwork",
        "/teamwork ",
        "Delegate across a team of autonomous agents",
    ),
    ins(
        "grill-me",
        "/grill-me ",
        "Interactive interview to resolve design decisions",
    ),
    ins("goal", "/goal ", "Autonomous long-running goal loop"),
    ins(
        "learn",
        "/learn ",
        "Persist a setup or correction for future tasks",
    ),
    ins(
        "schedule",
        "/schedule ",
        "Set a one-shot timer or recurring schedule",
    ),
    SUBAGENT,
];

pub fn agent_commands(agent: AgentType) -> &'static [AgentCommand] {
    match agent {
        AgentType::Claude => &CLAUDE_COMMANDS,
        AgentType::Agy => &AGY_COMMANDS,
        AgentType::Opencode | AgentType::Codex | AgentType::Copilot => &[],
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EntryAction {
    Tillr(TillrCommand),
    Agent(AgentCommand),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommandEntry {
    /// Display name, e.g. `/model`.
    pub label: String,
    pub description: &'static str,
    pub action: EntryAction,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommandGroup {
    /// `TILLR` or the upper-cased agent name.
    pub title: String,
    pub entries: Vec<CommandEntry>,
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

fn rank_sorted(mut v: Vec<(u8, CommandEntry)>) -> Vec<CommandEntry> {
    v.sort_by_key(|(r, _)| *r); // stable: registry order kept within a rank
    v.into_iter().map(|(_, e)| e).collect()
}

/// Filters the registry by `query` (the text after the leading `/`). Tillr group first, then
/// the agent group. Tillr names win on clashes. Empty groups are omitted.
pub fn filter_commands(agent: Option<AgentType>, query: &str) -> Vec<CommandGroup> {
    let mut groups = Vec::new();
    let tillr = rank_sorted(
        tillr_commands()
            .iter()
            .copied()
            .chain(LOCAL_COMMANDS.iter().copied())
            .filter(|(name, _, _)| !is_hidden(name) || name.eq_ignore_ascii_case(query))
            .filter_map(|(name, desc, cmd)| {
                match_rank(name, query).map(|r| {
                    (
                        r,
                        CommandEntry {
                            label: format!("/{name}"),
                            description: desc,
                            action: EntryAction::Tillr(cmd),
                        },
                    )
                })
            })
            .collect(),
    );
    if !tillr.is_empty() {
        groups.push(CommandGroup {
            title: "TILLR".to_string(),
            entries: tillr,
        });
    }
    if let Some(agent) = agent {
        let entries = rank_sorted(
            agent_commands(agent)
                .iter()
                .filter(|c| {
                    !tillr_commands().iter().any(|(n, _, _)| *n == c.id)
                        && !LOCAL_COMMANDS.iter().any(|(n, _, _)| *n == c.id)
                })
                .filter_map(|c| {
                    match_rank(c.id, query).map(|r| {
                        (
                            r,
                            CommandEntry {
                                label: if c.text.starts_with('/') {
                                    format!("/{}", c.id)
                                } else {
                                    "Subagent".to_string()
                                },
                                description: c.description,
                                action: EntryAction::Agent(*c),
                            },
                        )
                    })
                })
                .collect(),
        );
        if !entries.is_empty() {
            groups.push(CommandGroup {
                title: agent.label().to_uppercase(),
                entries,
            });
        }
    }
    groups
}

/// Flat view of grouped results, in display order.
pub fn flatten(groups: &[CommandGroup]) -> Vec<&CommandEntry> {
    groups.iter().flat_map(|g| g.entries.iter()).collect()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Parsed {
    Tillr(TillrCommand),
    /// Not a Tillr command: send to the agent unchanged.
    Passthrough,
}

/// Classifies a composer submission. Only the first token is looked at.
pub fn parse_submission(text: &str) -> Parsed {
    let t = text.trim();
    let Some(rest) = t.strip_prefix('/') else {
        return Parsed::Passthrough;
    };
    let name = rest.split_whitespace().next().unwrap_or("");
    if name.eq_ignore_ascii_case("sched") {
        return Parsed::Tillr(TillrCommand::Schedules);
    }
    tillr_commands()
        .iter()
        .copied()
        .chain(LOCAL_COMMANDS.iter().copied())
        .find(|(n, _, _)| n.eq_ignore_ascii_case(name))
        .map(|(_, _, c)| Parsed::Tillr(c))
        .unwrap_or(Parsed::Passthrough)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn listed_count() -> usize {
        tillr_commands()
            .iter()
            .filter(|(n, _, _)| !is_hidden(n))
            .count()
    }

    fn tillr_labels(query: &str) -> Vec<String> {
        filter_commands(Some(AgentType::Claude), query)
            .iter()
            .filter(|g| g.title == "TILLR")
            .flat_map(|g| g.entries.iter().map(|e| e.label.clone()))
            .collect()
    }

    #[test]
    fn handoff_note_is_a_hidden_alias() {
        for q in ["", "h", "hand", "handoff", "handoff-", "note"] {
            assert!(
                !tillr_labels(q).contains(&"/handoff-note".to_string()),
                "{q}"
            );
        }
        for q in ["handoff-note", "Handoff-Note"] {
            assert_eq!(tillr_labels(q), vec!["/handoff-note"]);
        }
        assert_eq!(
            parse_submission("/handoff-note"),
            Parsed::Tillr(TillrCommand::HandoffNew)
        );
    }

    #[test]
    fn consolidated_descriptions() {
        let desc = |name: &str| {
            tillr_commands()
                .iter()
                .find(|(n, _, _)| *n == name)
                .map(|(_, d, _)| *d)
        };
        assert_eq!(desc("handoff"), Some("Continue in a new chat with context"));
        assert_eq!(
            desc("sub"),
            Some("Change subscription (opens Handoff in an active chat)")
        );
    }

    #[test]
    fn empty_query_lists_tillr_then_agent_group() {
        let g = filter_commands(Some(AgentType::Claude), "");
        assert_eq!(g.len(), 2);
        assert_eq!(g[0].title, "TILLR");
        assert_eq!(g[1].title, "CLAUDE");
        assert_eq!(g[0].entries.len(), listed_count() + LOCAL_COMMANDS.len());
        assert_eq!(g[1].entries.len(), 12);
    }

    #[test]
    fn registry_includes_options_and_extensions() {
        assert_eq!(
            parse_submission("/options"),
            Parsed::Tillr(TillrCommand::Options)
        );
        assert_eq!(
            parse_submission("/extensions"),
            Parsed::Tillr(TillrCommand::Extensions)
        );
    }

    #[test]
    fn no_agent_means_only_tillr_group() {
        let g = filter_commands(None, "");
        assert_eq!(g.len(), 1);
        assert_eq!(g[0].title, "TILLR");
    }

    #[test]
    fn prefix_beats_substring_and_fuzzy() {
        let g = filter_commands(Some(AgentType::Claude), "co");
        let tillr: Vec<_> = g[0].entries.iter().map(|e| e.label.as_str()).collect();
        assert_eq!(tillr, vec!["/copy"]);
        let agent: Vec<_> = g[1].entries.iter().map(|e| e.label.as_str()).collect();
        assert_eq!(agent[0], "/compact");
        assert_eq!(agent[1], "/context");
        assert!(agent.contains(&"/cost"));
        // fuzzy subsequence: "cpt" -> compact
        let g = filter_commands(Some(AgentType::Claude), "cpt");
        assert!(
            g.iter()
                .any(|g| g.entries.iter().any(|e| e.label == "/compact"))
        );
    }

    #[test]
    fn tillr_wins_on_name_clash() {
        // A fake clash: the tillr "model" must never be duplicated by an agent entry.
        for agent in [AgentType::Claude, AgentType::Agy] {
            let g = filter_commands(Some(agent), "");
            let agent_group = &g[1];
            for e in &agent_group.entries {
                assert!(
                    !tillr_commands()
                        .iter()
                        .any(|(n, _, _)| format!("/{n}") == e.label)
                );
            }
        }
        let g = filter_commands(Some(AgentType::Claude), "model");
        assert_eq!(g.len(), 1);
        assert_eq!(
            g[0].entries[0].action,
            EntryAction::Tillr(TillrCommand::Model)
        );
    }

    #[test]
    fn agent_insert_commands_keep_mode() {
        let g = filter_commands(Some(AgentType::Agy), "sub");
        let e = &g.last().unwrap().entries[0];
        match e.action {
            EntryAction::Agent(c) => {
                assert_eq!(c.mode, AgentCommandMode::Insert);
                assert_eq!(c.text, "Use a subagent to ");
            }
            _ => panic!("expected agent command"),
        }
    }

    #[test]
    fn opencode_has_no_agent_group() {
        let g = filter_commands(Some(AgentType::Opencode), "");
        assert_eq!(g.len(), 1);
    }

    #[test]
    fn parser_distinguishes_tillr_from_passthrough() {
        assert_eq!(
            parse_submission("/model"),
            Parsed::Tillr(TillrCommand::Model)
        );
        assert_eq!(
            parse_submission("/handoff"),
            Parsed::Tillr(TillrCommand::Handoff)
        );
        assert_eq!(
            parse_submission("  /Copy  "),
            Parsed::Tillr(TillrCommand::Copy)
        );
        assert_eq!(
            parse_submission("/new foo"),
            Parsed::Tillr(TillrCommand::New)
        );
        assert_eq!(
            parse_submission("/quota"),
            Parsed::Tillr(TillrCommand::Quota)
        );
        assert_eq!(
            parse_submission("/Settings x"),
            Parsed::Tillr(TillrCommand::Settings)
        );
        assert_eq!(
            parse_submission("/queue"),
            Parsed::Tillr(TillrCommand::Queue)
        );
        assert_eq!(
            parse_submission("/resume"),
            Parsed::Tillr(TillrCommand::Resume)
        );
        assert_eq!(parse_submission("/side"), Parsed::Tillr(TillrCommand::Side));
        assert_eq!(
            parse_submission("/stop-send fix it"),
            Parsed::Tillr(TillrCommand::StopSend)
        );
        assert_eq!(
            parse_submission("/schedules"),
            Parsed::Tillr(TillrCommand::Schedules)
        );
        assert_eq!(
            parse_submission("/sched list"),
            Parsed::Tillr(TillrCommand::Schedules)
        );
        assert_eq!(
            parse_submission("/SCHED add --every 1h ping"),
            Parsed::Tillr(TillrCommand::Schedules)
        );
        assert_eq!(parse_submission("/schedule"), Parsed::Passthrough);
        assert!(
            agent_commands(AgentType::Agy)
                .iter()
                .any(|c| c.id == "schedule")
        );
        let g = filter_commands(Some(AgentType::Agy), "sched");
        let tillr_labels: Vec<_> = g[0].entries.iter().map(|e| e.label.as_str()).collect();
        assert_eq!(tillr_labels, vec!["/schedules"]);
        assert_eq!(parse_submission("/compact"), Parsed::Passthrough);
        assert_eq!(parse_submission("/xyz arg"), Parsed::Passthrough);
        assert_eq!(parse_submission("/"), Parsed::Passthrough);
        assert_eq!(parse_submission("hello /model"), Parsed::Passthrough);
        assert_eq!(parse_submission("/models"), Parsed::Passthrough);
    }

    #[test]
    fn registry_and_handlers_are_in_parity() {
        let reg: Vec<RegistryEntry> = serde_json::from_str(REGISTRY_JSON).unwrap();
        let names: Vec<&str> = reg
            .iter()
            .filter(|e| e.clients.iter().any(|c| c == "tui"))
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
