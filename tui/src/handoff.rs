//! Client-side `/handoff`: carry the last exchange of a chat over to a new chat with
//! another subscription. Ports the context/prompt builders of `desktop/src/state.rs`
//! (same output text); no daemon endpoint is involved.

use crate::protocol::{AgentType, ChatMessage, MessageRole};

const HANDOFF_MAX_REQUEST_CHARS: usize = 2_000;
const HANDOFF_MAX_REPLY_CHARS: usize = 4_000;
const HANDOFF_REQUEST_HEADING: &str = "Last user request";
const HANDOFF_REPLY_HEADING: &str = "Last assistant reply";
const HANDOFF_HEADINGS: [&str; 2] = [HANDOFF_REQUEST_HEADING, HANDOFF_REPLY_HEADING];

/// State of the second handoff step (preview + next request).
#[derive(Debug, Clone)]
pub struct HandoffModal {
    pub source: AgentType,
    pub cwd: String,
    /// Compact last-exchange summary sent to the new session.
    pub context: String,
    pub target: AgentType,
    /// Next request appended after the summary when confirming.
    pub next_request: String,
    /// First visible line of the preview.
    pub scroll: usize,
}

impl HandoffModal {
    /// First message the handoff sends: summary + next request (default if empty).
    pub fn prompt(&self) -> String {
        build_handoff_prompt(
            self.source,
            &self.cwd,
            &self.context,
            self.next_request.trim(),
        )
    }

    /// Number of preview lines (headings, bodies and blank separators).
    pub fn preview_lines(&self) -> Vec<(bool, String)> {
        let mut out = Vec::new();
        for (heading, body) in parse_handoff_context(&self.context) {
            if !heading.is_empty() {
                out.push((true, heading));
            }
            out.extend(body.lines().map(|l| (false, l.to_string())));
            out.push((false, String::new()));
        }
        out
    }
}

/// Harnesses a chat can be handed off to, in picker order, excluding `source`.
pub fn handoff_targets(source: AgentType) -> Vec<AgentType> {
    AgentType::ALL
        .into_iter()
        .filter(|agent| *agent != source)
        .collect()
}

/// Subscription / product one-liner shown next to the agent name in the picker.
pub fn subscription_subtitle(agent: AgentType) -> &'static str {
    match agent {
        AgentType::Agy => "Google Antigravity · Gemini subscription",
        AgentType::Claude => "Claude subscription · Claude Code",
        AgentType::Opencode => "OpenCode free · GitHub Copilot",
        AgentType::Codex => "ChatGPT / OpenAI",
    }
}

fn head_chars(text: &str, max: usize) -> String {
    match text.char_indices().nth(max) {
        Some((i, _)) => format!("{}\n[...truncated]", &text[..i]),
        None => text.to_string(),
    }
}

fn tail_chars(text: &str, max: usize) -> String {
    let n = text.chars().count();
    if n <= max {
        return text.to_string();
    }
    let start = text
        .char_indices()
        .nth(n - max)
        .map(|(i, _)| i)
        .unwrap_or(0);
    format!("[...truncated]\n{}", &text[start..])
}

/// Formats the last user request and last assistant reply (empty parts skipped).
pub fn build_handoff_context(request: &str, reply: &str) -> String {
    let mut parts = Vec::new();
    if !request.is_empty() {
        parts.push(format!(
            "## {}\n\n{}",
            HANDOFF_REQUEST_HEADING,
            head_chars(request, HANDOFF_MAX_REQUEST_CHARS)
        ));
    }
    if !reply.is_empty() {
        parts.push(format!(
            "## {}\n\n{}",
            HANDOFF_REPLY_HEADING,
            tail_chars(reply, HANDOFF_MAX_REPLY_CHARS)
        ));
    }
    parts.join("\n\n")
}

/// Splits a handoff context into `(heading, body)` sections, for a readable preview.
///
/// Only the top-level headings written by [`build_handoff_context`] start a section, and
/// each at most once, so markdown headings inside the reply stay part of its body.
pub fn parse_handoff_context(context: &str) -> Vec<(String, String)> {
    let mut sections: Vec<(String, String)> = Vec::new();
    let mut heading = String::new();
    let mut body = String::new();
    let mut seen: Vec<&str> = Vec::new();
    for line in context.lines() {
        let known = HANDOFF_HEADINGS
            .iter()
            .find(|h| line.trim_end() == format!("## {h}"));
        if let Some(h) = known
            && !seen.contains(h)
        {
            seen.push(h);
            let text = body.trim();
            if !text.is_empty() {
                sections.push((heading.clone(), text.to_string()));
            }
            heading = (*h).to_string();
            body.clear();
        } else {
            body.push_str(line);
            body.push('\n');
        }
    }
    let text = body.trim();
    if !text.is_empty() {
        sections.push((heading, text.to_string()));
    }
    sections
}

/// Limit errors from the CLIs are a line or two; longer replies are normal answers.
const USAGE_LIMIT_MAX_CHARS: usize = 400;

/// Heuristic match for the "out of quota / credits" replies of the agent CLIs.
pub fn looks_like_usage_limit(text: &str) -> bool {
    let text = text.trim();
    if text.chars().count() > USAGE_LIMIT_MAX_CHARS {
        return false;
    }
    let t = text.to_lowercase();
    [
        "usage limit",
        "hit your limit",
        "limit reached",
        "quota exceeded",
        "exceeded your current quota",
        "resource_exhausted",
        "resource exhausted",
        "credit balance is too low",
        "out of credits",
        "insufficient credits",
        "limit will reset",
        "limit resets",
    ]
    .iter()
    .any(|needle| t.contains(needle))
}

/// Handoff context of a chat: last user message + last non-empty, non-usage-limit reply.
pub fn handoff_context_from_messages(messages: &[ChatMessage]) -> String {
    let last = |role: MessageRole, skip_limit: bool| {
        messages
            .iter()
            .rev()
            .filter(|m| m.role == role)
            .map(|m| m.text.trim())
            .find(|t| !t.is_empty() && !(skip_limit && looks_like_usage_limit(t)))
            .unwrap_or("")
    };
    build_handoff_context(
        last(MessageRole::User, false),
        last(MessageRole::Assistant, true),
    )
}

/// Builds the first message of a session that continues a chat started with another agent.
pub fn build_handoff_prompt(from: AgentType, cwd: &str, context: &str, next: &str) -> String {
    let mut out = format!(
        "[Handoff] This conversation was started with another coding agent ({from}) in `{cwd}`, \
         which ran out of usage/credits. Only the last exchange is included below to save tokens. \
         Any file changes are already on disk: rebuild the rest of the context from the repository \
         (`git status`, `git diff`, `git log -5 --oneline`) instead of redoing work.\n",
        from = from.label()
    );
    out.push_str("\n<previous_conversation>\n");
    out.push_str(context);
    out.push_str("\n</previous_conversation>\n\n");
    if next.is_empty() {
        out.push_str(
            "Briefly confirm what was being done and what is left, then continue the unfinished \
             task. If nothing is left, wait for my next request.",
        );
    } else {
        out.push_str("My next request:\n\n");
        out.push_str(next);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn msg(role: MessageRole, text: &str) -> ChatMessage {
        ChatMessage {
            id: "m".into(),
            role,
            text: text.into(),
            images: None,
            thinking: None,
            tool_calls: None,
            question_options: None,
            usage: None,
            created_at: String::new(),
        }
    }

    #[test]
    fn context_truncates_head_of_request_and_tail_of_reply() {
        let long = format!("{}TAIL", "é".repeat(HANDOFF_MAX_REPLY_CHARS + 10));
        let c = build_handoff_context("req", &long);
        assert!(c.starts_with("## Last user request\n\nreq\n\n## Last assistant reply"));
        assert!(c.contains("[...truncated]"));
        assert!(c.ends_with("TAIL"));
        assert!(!c.contains(&"é".repeat(HANDOFF_MAX_REPLY_CHARS + 1)));
        let req = format!("HEAD{}", "x".repeat(HANDOFF_MAX_REQUEST_CHARS + 10));
        let c = build_handoff_context(&req, "");
        assert!(c.contains("HEAD") && c.ends_with("[...truncated]"));
        assert_eq!(build_handoff_context("", ""), "");
    }

    #[test]
    fn parse_roundtrip_keeps_reply_headings_in_body() {
        let reply = "Done.\n\n## Changes\n\n- a\n- b";
        let s = parse_handoff_context(&build_handoff_context("fix it", reply));
        assert_eq!(s.len(), 2);
        assert_eq!(
            s[0],
            ("Last user request".to_string(), "fix it".to_string())
        );
        assert_eq!(s[1].0, "Last assistant reply");
        assert!(s[1].1.contains("## Changes"));
    }

    #[test]
    fn prompt_default_vs_next_request() {
        let ctx = build_handoff_context("a", "b");
        let p = build_handoff_prompt(AgentType::Claude, "/p", &ctx, "");
        assert!(p.starts_with("[Handoff]") && p.contains("(claude) in `/p`"));
        assert!(p.contains("<previous_conversation>\n## Last user request"));
        assert!(p.ends_with("wait for my next request."));
        let p = build_handoff_prompt(AgentType::Claude, "/p", &ctx, "go on");
        assert!(p.ends_with("My next request:\n\ngo on"));
    }

    #[test]
    fn usage_limit_replies_are_skipped() {
        let msgs = vec![
            msg(MessageRole::User, "do it"),
            msg(MessageRole::Assistant, "real answer"),
            msg(MessageRole::User, "more"),
            msg(MessageRole::Assistant, "You've hit your limit, resets 5pm"),
        ];
        let c = handoff_context_from_messages(&msgs);
        assert!(c.contains("more") && c.contains("real answer"));
        assert!(!c.contains("hit your limit"));
        assert_eq!(handoff_context_from_messages(&[]), "");
    }

    #[test]
    fn targets_exclude_current_agent() {
        let t = handoff_targets(AgentType::Claude);
        assert_eq!(t.len(), 3);
        assert!(!t.contains(&AgentType::Claude));
    }
}
