//! Quick CLI commands mirroring `QUICK_COMMANDS` in
//! `packages/mobile/src/components/ChatSettingsBar.tsx`.

use crate::protocol::AgentType;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CommandMode {
    Send,
    Insert,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CommandGroup {
    SessionStatus,
    WorkflowsAgents,
}

impl CommandGroup {
    pub const ALL: [CommandGroup; 2] = [CommandGroup::SessionStatus, CommandGroup::WorkflowsAgents];

    pub const fn label(self) -> &'static str {
        match self {
            CommandGroup::SessionStatus => "Session & Status",
            CommandGroup::WorkflowsAgents => "Workflows & Agents",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct QuickCommand {
    pub id: &'static str,
    pub label: &'static str,
    pub command: &'static str,
    pub description: &'static str,
    pub group: CommandGroup,
    pub mode: CommandMode,
}

const CLAUDE_COMMANDS: [QuickCommand; 12] = [
    QuickCommand {
        id: "compact",
        label: "/compact",
        command: "/compact",
        description: "Compact conversation to free context window",
        group: CommandGroup::SessionStatus,
        mode: CommandMode::Send,
    },
    QuickCommand {
        id: "context",
        label: "/context",
        command: "/context",
        description: "Inspect current context window usage",
        group: CommandGroup::SessionStatus,
        mode: CommandMode::Send,
    },
    QuickCommand {
        id: "usage",
        label: "/usage",
        command: "/usage",
        description: "Show plan usage and rate limits",
        group: CommandGroup::SessionStatus,
        mode: CommandMode::Send,
    },
    QuickCommand {
        id: "cost",
        label: "/cost",
        command: "/cost",
        description: "Show token usage and session cost",
        group: CommandGroup::SessionStatus,
        mode: CommandMode::Send,
    },
    QuickCommand {
        id: "permissions",
        label: "/permissions",
        command: "/permissions",
        description: "View or update tool permissions",
        group: CommandGroup::SessionStatus,
        mode: CommandMode::Send,
    },
    QuickCommand {
        id: "status",
        label: "/status",
        command: "/status",
        description: "Show session, model, and account status",
        group: CommandGroup::SessionStatus,
        mode: CommandMode::Send,
    },
    QuickCommand {
        id: "btw",
        label: "/btw",
        command: "/btw ",
        description: "Ask a quick side question without derailing",
        group: CommandGroup::WorkflowsAgents,
        mode: CommandMode::Insert,
    },
    QuickCommand {
        id: "plan",
        label: "/plan",
        command: "/plan ",
        description: "Plan a complex task step-by-step",
        group: CommandGroup::WorkflowsAgents,
        mode: CommandMode::Insert,
    },
    QuickCommand {
        id: "review",
        label: "/review",
        command: "/review ",
        description: "Review current diff or pull request",
        group: CommandGroup::WorkflowsAgents,
        mode: CommandMode::Insert,
    },
    QuickCommand {
        id: "team-lead",
        label: "/team-lead",
        command: "/team-lead ",
        description: "Orchestrate multi-model tasks with subagents",
        group: CommandGroup::WorkflowsAgents,
        mode: CommandMode::Insert,
    },
    QuickCommand {
        id: "artifact",
        label: "/artifact",
        command: "/artifact ",
        description: "Create or update a structured artifact",
        group: CommandGroup::WorkflowsAgents,
        mode: CommandMode::Insert,
    },
    QuickCommand {
        id: "subagent",
        label: "Subagent",
        command: "Use a subagent to ",
        description: "Delegate an isolated task to a subagent",
        group: CommandGroup::WorkflowsAgents,
        mode: CommandMode::Insert,
    },
];

const AGY_COMMANDS: [QuickCommand; 14] = [
    QuickCommand {
        id: "compact",
        label: "/compact",
        command: "/compact",
        description: "Compact conversation to free context window",
        group: CommandGroup::SessionStatus,
        mode: CommandMode::Send,
    },
    QuickCommand {
        id: "usage",
        label: "/usage",
        command: "/usage",
        description: "Show account usage and quota",
        group: CommandGroup::SessionStatus,
        mode: CommandMode::Send,
    },
    QuickCommand {
        id: "context",
        label: "/context",
        command: "/context",
        description: "Inspect current context usage",
        group: CommandGroup::SessionStatus,
        mode: CommandMode::Send,
    },
    QuickCommand {
        id: "permissions",
        label: "/permissions",
        command: "/permissions",
        description: "View or update tool permissions",
        group: CommandGroup::SessionStatus,
        mode: CommandMode::Send,
    },
    QuickCommand {
        id: "btw",
        label: "/btw",
        command: "/btw ",
        description: "Ask a quick side question",
        group: CommandGroup::WorkflowsAgents,
        mode: CommandMode::Insert,
    },
    QuickCommand {
        id: "plan",
        label: "/plan",
        command: "/plan ",
        description: "Step-by-step planning before execution",
        group: CommandGroup::WorkflowsAgents,
        mode: CommandMode::Insert,
    },
    QuickCommand {
        id: "artifact",
        label: "/artifact",
        command: "/artifact ",
        description: "Create or update a structured artifact",
        group: CommandGroup::WorkflowsAgents,
        mode: CommandMode::Insert,
    },
    QuickCommand {
        id: "boost",
        label: "/boost",
        command: "/boost ",
        description: "Deep thinking, strategic plan, and rigorous verification",
        group: CommandGroup::WorkflowsAgents,
        mode: CommandMode::Insert,
    },
    QuickCommand {
        id: "teamwork",
        label: "/teamwork",
        command: "/teamwork ",
        description: "Delegate across a team of autonomous agents",
        group: CommandGroup::WorkflowsAgents,
        mode: CommandMode::Insert,
    },
    QuickCommand {
        id: "grill-me",
        label: "/grill-me",
        command: "/grill-me ",
        description: "Interactive interview to resolve design decisions",
        group: CommandGroup::WorkflowsAgents,
        mode: CommandMode::Insert,
    },
    QuickCommand {
        id: "goal",
        label: "/goal",
        command: "/goal ",
        description: "Autonomous long-running goal loop",
        group: CommandGroup::WorkflowsAgents,
        mode: CommandMode::Insert,
    },
    QuickCommand {
        id: "learn",
        label: "/learn",
        command: "/learn ",
        description: "Persist a setup or correction for future tasks",
        group: CommandGroup::WorkflowsAgents,
        mode: CommandMode::Insert,
    },
    QuickCommand {
        id: "schedule",
        label: "/schedule",
        command: "/schedule ",
        description: "Set a one-shot timer or recurring schedule",
        group: CommandGroup::WorkflowsAgents,
        mode: CommandMode::Insert,
    },
    QuickCommand {
        id: "subagent",
        label: "Subagent",
        command: "Use a subagent to ",
        description: "Delegate an isolated task to a subagent",
        group: CommandGroup::WorkflowsAgents,
        mode: CommandMode::Insert,
    },
];

pub fn quick_commands_for_agent(agent: AgentType) -> &'static [QuickCommand] {
    match agent {
        AgentType::Claude => &CLAUDE_COMMANDS,
        AgentType::Agy => &AGY_COMMANDS,
        AgentType::Opencode
        | AgentType::Codex
        | AgentType::Copilot
        | AgentType::Kimi
        | AgentType::Grok
        | AgentType::Mistral
        | AgentType::Native => &[],
    }
}

/// Inserts a quick command cleanly at the start of `current` without duplicating it.
pub fn insert_command_text(current: &str, command: &str) -> String {
    if current.trim().is_empty() {
        return command.to_string();
    }
    let trimmed_cmd = command.trim_end();
    if current == trimmed_cmd
        || current.starts_with(command)
        || current
            .strip_prefix(trimmed_cmd)
            .is_some_and(|rest| rest.starts_with(char::is_whitespace))
    {
        return current.to_string();
    }
    if command.ends_with(char::is_whitespace) {
        format!("{command}{current}")
    } else {
        format!("{command} {current}")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    #[test]
    fn claude_commands_match_expected_counts_groups_and_modes() {
        let cmds = quick_commands_for_agent(AgentType::Claude);
        assert_eq!(cmds.len(), 12);

        let session_cmds: Vec<_> = cmds
            .iter()
            .filter(|c| c.group == CommandGroup::SessionStatus)
            .collect();
        let workflow_cmds: Vec<_> = cmds
            .iter()
            .filter(|c| c.group == CommandGroup::WorkflowsAgents)
            .collect();
        assert_eq!(session_cmds.len(), 6);
        assert_eq!(workflow_cmds.len(), 6);
        assert!(session_cmds.iter().all(|c| c.mode == CommandMode::Send));
        assert!(workflow_cmds.iter().all(|c| c.mode == CommandMode::Insert));

        let ids: HashSet<_> = cmds.iter().map(|c| c.id).collect();
        assert_eq!(ids.len(), cmds.len());
        assert!(ids.contains("cost"));
        assert!(ids.contains("status"));
        assert!(ids.contains("review"));
        assert!(ids.contains("team-lead"));
        assert!(!ids.contains("boost"));
        assert!(!ids.contains("grill-me"));
    }

    #[test]
    fn agy_commands_match_expected_counts_groups_and_modes() {
        let cmds = quick_commands_for_agent(AgentType::Agy);
        assert_eq!(cmds.len(), 14);

        let session_cmds: Vec<_> = cmds
            .iter()
            .filter(|c| c.group == CommandGroup::SessionStatus)
            .collect();
        let workflow_cmds: Vec<_> = cmds
            .iter()
            .filter(|c| c.group == CommandGroup::WorkflowsAgents)
            .collect();
        assert_eq!(session_cmds.len(), 4);
        assert_eq!(workflow_cmds.len(), 10);
        assert!(session_cmds.iter().all(|c| c.mode == CommandMode::Send));
        assert!(workflow_cmds.iter().all(|c| c.mode == CommandMode::Insert));

        let ids: HashSet<_> = cmds.iter().map(|c| c.id).collect();
        assert_eq!(ids.len(), cmds.len());
        assert!(ids.contains("boost"));
        assert!(ids.contains("teamwork"));
        assert!(ids.contains("grill-me"));
        assert!(ids.contains("goal"));
        assert!(ids.contains("learn"));
        assert!(ids.contains("schedule"));
        assert!(!ids.contains("cost"));
        assert!(!ids.contains("review"));
    }

    #[test]
    fn group_labels_are_expected() {
        assert_eq!(CommandGroup::ALL.len(), 2);
        assert_eq!(CommandGroup::SessionStatus.label(), "Session & Status");
        assert_eq!(CommandGroup::WorkflowsAgents.label(), "Workflows & Agents");
    }

    #[test]
    fn insert_command_text_handles_empty_duplicate_and_prefix() {
        assert_eq!(insert_command_text("", "/plan "), "/plan ");
        assert_eq!(insert_command_text("   ", "/compact"), "/compact");
        assert_eq!(insert_command_text("fix bug", "/plan "), "/plan fix bug");
        assert_eq!(
            insert_command_text("/plan fix bug", "/plan "),
            "/plan fix bug"
        );
        assert_eq!(insert_command_text("/plan", "/plan "), "/plan");
        assert_eq!(
            insert_command_text("/planner task", "/plan "),
            "/plan /planner task"
        );
        assert_eq!(
            insert_command_text("check this", "/compact"),
            "/compact check this"
        );
        assert_eq!(insert_command_text("/compact", "/compact"), "/compact");
        assert_eq!(
            insert_command_text("refactor auth", "Use a subagent to "),
            "Use a subagent to refactor auth"
        );
    }
}
