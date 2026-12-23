//! Slash-command registry: Helm commands (run locally) and per-agent quick
//! commands (sent to the agent, mirroring `desktop/src/commands.rs`).

use crate::protocol::AgentType;

/// Commands handled by lazyhelm itself.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HelmCommand {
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
}

pub const HELM_COMMANDS: [(&str, &str, HelmCommand); 19] = [
    ("model", "Change model", HelmCommand::Model),
    (
        "sub",
        "Change subscription or hand off chat",
        HelmCommand::Sub,
    ),
    (
        "handoff",
        "Switch subscription, carrying context over",
        HelmCommand::Handoff,
    ),
    (
        "handoff-note",
        "New chat with a handoff note",
        HelmCommand::HandoffNew,
    ),
    ("copy", "Copy chat, reply or code block", HelmCommand::Copy),
    ("chats", "Switch chat", HelmCommand::Chats),
    (
        "options",
        "Effort, MCP, skills and presets",
        HelmCommand::Options,
    ),
    (
        "extensions",
        "Enable MCP servers and plugins",
        HelmCommand::Extensions,
    ),
    ("new", "Start a new chat", HelmCommand::New),
    (
        "new-in",
        "Start a new chat in another folder",
        HelmCommand::NewIn,
    ),
    ("help", "Show keybindings and commands", HelmCommand::Help),
    ("cancel", "Stop the running turn", HelmCommand::Cancel),
    ("quit", "Quit lazytillr", HelmCommand::Quit),
    ("system", "System and energy details", HelmCommand::System),
    (
        "quota",
        "Subscription quota (5h / weekly)",
        HelmCommand::Quota,
    ),
    (
        "settings",
        "System, connection, notifications, provider keys",
        HelmCommand::Settings,
    ),
    ("queue", "Manage queued messages", HelmCommand::Queue),
    (
        "resume",
        "Continue an interrupted turn",
        HelmCommand::Resume,
    ),
    (
        "rewind",
        "Rewind files (and chat) to an earlier turn",
        HelmCommand::Rewind,
    ),
];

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
        AgentType::Opencode | AgentType::Codex => &[],
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EntryAction {
    Helm(HelmCommand),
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
    /// `HELM` or the upper-cased agent name.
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

/// Filters the registry by `query` (the text after the leading `/`). Helm group first, then
/// the agent group. Helm names win on clashes. Empty groups are omitted.
pub fn filter_commands(agent: Option<AgentType>, query: &str) -> Vec<CommandGroup> {
    let mut groups = Vec::new();
    let helm = rank_sorted(
        HELM_COMMANDS
            .iter()
            .filter_map(|(name, desc, cmd)| {
                match_rank(name, query).map(|r| {
                    (
                        r,
                        CommandEntry {
                            label: format!("/{name}"),
                            description: desc,
                            action: EntryAction::Helm(*cmd),
                        },
                    )
                })
            })
            .collect(),
    );
    if !helm.is_empty() {
        groups.push(CommandGroup {
            title: "TILLR".to_string(),
            entries: helm,
        });
    }
    if let Some(agent) = agent {
        let entries = rank_sorted(
            agent_commands(agent)
                .iter()
                .filter(|c| !HELM_COMMANDS.iter().any(|(n, _, _)| *n == c.id))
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
    Helm(HelmCommand),
    /// Not a Helm command: send to the agent unchanged.
    Passthrough,
}

/// Classifies a composer submission. Only the first token is looked at.
pub fn parse_submission(text: &str) -> Parsed {
    let t = text.trim();
    let Some(rest) = t.strip_prefix('/') else {
        return Parsed::Passthrough;
    };
    let name = rest.split_whitespace().next().unwrap_or("");
    HELM_COMMANDS
        .iter()
        .find(|(n, _, _)| n.eq_ignore_ascii_case(name))
        .map(|(_, _, c)| Parsed::Helm(*c))
        .unwrap_or(Parsed::Passthrough)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn empty_query_lists_helm_then_agent_group() {
        let g = filter_commands(Some(AgentType::Claude), "");
        assert_eq!(g.len(), 2);
        assert_eq!(g[0].title, "TILLR");
        assert_eq!(g[1].title, "CLAUDE");
        assert_eq!(g[0].entries.len(), HELM_COMMANDS.len());
        assert_eq!(g[1].entries.len(), 12);
    }

    #[test]
    fn registry_includes_options_and_extensions() {
        assert_eq!(
            parse_submission("/options"),
            Parsed::Helm(HelmCommand::Options)
        );
        assert_eq!(
            parse_submission("/extensions"),
            Parsed::Helm(HelmCommand::Extensions)
        );
    }

    #[test]
    fn no_agent_means_only_helm_group() {
        let g = filter_commands(None, "");
        assert_eq!(g.len(), 1);
        assert_eq!(g[0].title, "TILLR");
    }

    #[test]
    fn prefix_beats_substring_and_fuzzy() {
        let g = filter_commands(Some(AgentType::Claude), "co");
        let helm: Vec<_> = g[0].entries.iter().map(|e| e.label.as_str()).collect();
        assert_eq!(helm, vec!["/copy"]);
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
    fn helm_wins_on_name_clash() {
        // A fake clash: the helm "model" must never be duplicated by an agent entry.
        for agent in [AgentType::Claude, AgentType::Agy] {
            let g = filter_commands(Some(agent), "");
            let agent_group = &g[1];
            for e in &agent_group.entries {
                assert!(
                    !HELM_COMMANDS
                        .iter()
                        .any(|(n, _, _)| format!("/{n}") == e.label)
                );
            }
        }
        let g = filter_commands(Some(AgentType::Claude), "model");
        assert_eq!(g.len(), 1);
        assert_eq!(
            g[0].entries[0].action,
            EntryAction::Helm(HelmCommand::Model)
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
    fn parser_distinguishes_helm_from_passthrough() {
        assert_eq!(parse_submission("/model"), Parsed::Helm(HelmCommand::Model));
        assert_eq!(
            parse_submission("/handoff"),
            Parsed::Helm(HelmCommand::Handoff)
        );
        assert_eq!(
            parse_submission("  /Copy  "),
            Parsed::Helm(HelmCommand::Copy)
        );
        assert_eq!(parse_submission("/new foo"), Parsed::Helm(HelmCommand::New));
        assert_eq!(parse_submission("/quota"), Parsed::Helm(HelmCommand::Quota));
        assert_eq!(
            parse_submission("/Settings x"),
            Parsed::Helm(HelmCommand::Settings)
        );
        assert_eq!(parse_submission("/queue"), Parsed::Helm(HelmCommand::Queue));
        assert_eq!(
            parse_submission("/resume"),
            Parsed::Helm(HelmCommand::Resume)
        );
        assert_eq!(parse_submission("/compact"), Parsed::Passthrough);
        assert_eq!(parse_submission("/xyz arg"), Parsed::Passthrough);
        assert_eq!(parse_submission("/"), Parsed::Passthrough);
        assert_eq!(parse_submission("hello /model"), Parsed::Passthrough);
        assert_eq!(parse_submission("/models"), Parsed::Passthrough);
    }
}
