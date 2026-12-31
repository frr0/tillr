//! Collapsible chat items (thinking blocks and tool calls) and tool input previews.

use crate::protocol::{ChatMessage, MessagePart, MessageRole, ToolCallBlock};
use serde_json::Value;
use std::collections::{HashMap, HashSet};

/// Stable identity of a collapsible item: the message id plus a slot
/// (`0` = thinking block, `i + 1` = tool call `i`).
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct ItemKey {
    pub msg_id: String,
    pub slot: usize,
}

impl ItemKey {
    pub fn thinking(msg_id: &str) -> Self {
        Self {
            msg_id: msg_id.to_string(),
            slot: 0,
        }
    }

    /// Parallel side-agent card; shares the cursor with tool rows.
    pub fn side(id: &str) -> Self {
        Self {
            msg_id: id.to_string(),
            slot: usize::MAX,
        }
    }

    pub fn is_side(&self) -> bool {
        self.slot == usize::MAX
    }

    pub fn tool(msg_id: &str, idx: usize) -> Self {
        Self {
            msg_id: msg_id.to_string(),
            slot: idx + 1,
        }
    }
}

/// Maximum number of body lines shown for an expanded item.
pub const BODY_MAX_LINES: usize = 12;

/// Body lines of an expanded tool call: a `-`/`+` diff for edits, otherwise the output.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BodyLine {
    Removed(String),
    Added(String),
    Plain(String),
    More(usize),
}

pub fn tool_body(tool: &ToolCallBlock) -> Vec<BodyLine> {
    let mut out: Vec<BodyLine> = Vec::new();
    let str_field = |k: &str| {
        tool.input
            .get(k)
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
    };
    let old = str_field("old_string").or_else(|| str_field("oldString"));
    let new = str_field("new_string").or_else(|| str_field("newString"));
    if old.is_some() || new.is_some() {
        let mut all: Vec<BodyLine> = Vec::new();
        for l in old.unwrap_or("").lines() {
            all.push(BodyLine::Removed(l.to_string()));
        }
        for l in new.unwrap_or("").lines() {
            all.push(BodyLine::Added(l.to_string()));
        }
        let total = all.len();
        out.extend(all.into_iter().take(BODY_MAX_LINES));
        if total > BODY_MAX_LINES {
            out.push(BodyLine::More(total - BODY_MAX_LINES));
        }
        return out;
    }
    if let Some(output) = tool.output.as_deref() {
        let lines: Vec<&str> = output.lines().collect();
        for l in lines.iter().take(BODY_MAX_LINES) {
            out.push(BodyLine::Plain((*l).to_string()));
        }
        if lines.len() > BODY_MAX_LINES {
            out.push(BodyLine::More(lines.len() - BODY_MAX_LINES));
        }
    }
    out
}

pub fn has_thinking(msg: &ChatMessage) -> bool {
    msg.role == MessageRole::Assistant
        && msg
            .thinking
            .as_deref()
            .is_some_and(|t| !t.trim().is_empty())
}

/// One block of an assistant reply body, in display order.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Segment<'a> {
    Text(&'a str),
    /// Index into `msg.tool_calls`.
    Tool(usize),
}

pub fn is_subagent_tool_name(name: &str) -> bool {
    matches!(name, "Agent" | "invoke_subagent" | "Task")
}

pub fn is_delegate_tool_name(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    if lower == "delegate" {
        return true;
    }
    lower.strip_suffix("delegate").is_some_and(|prefix| {
        prefix
            .chars()
            .last()
            .is_some_and(|c| !c.is_ascii_alphanumeric())
    })
}

/// Groups child tool calls (those with `parent_tool_use_id`) under their parent id,
/// deduplicated by child tool id.
pub fn collect_child_tools(messages: &[ChatMessage]) -> HashMap<String, Vec<&ToolCallBlock>> {
    let mut by_parent: HashMap<String, Vec<&ToolCallBlock>> = HashMap::new();
    let mut seen: HashSet<&str> = HashSet::new();
    for msg in messages {
        if let Some(tools) = &msg.tool_calls {
            for tool in tools {
                if let Some(parent_id) = tool.parent_tool_use_id.as_deref()
                    && seen.insert(tool.id.as_str())
                {
                    by_parent
                        .entry(parent_id.to_string())
                        .or_default()
                        .push(tool);
                }
            }
        }
    }
    by_parent
}

/// Display order of an assistant reply body. With `parts`, text and tool calls
/// interleave chronologically (tools not referenced by any part go last);
/// without, all tool calls come first, then the text.
/// Child tools (`parent_tool_use_id.is_some()`) are never emitted top-level.
pub fn segments(msg: &ChatMessage) -> Vec<Segment<'_>> {
    let tools = msg.tool_calls.as_deref().unwrap_or(&[]);
    let mut out = Vec::new();
    match msg.parts.as_deref() {
        Some(parts) if !parts.is_empty() => {
            let mut used = vec![false; tools.len()];
            for p in parts {
                match p {
                    MessagePart::Text { text } => out.push(Segment::Text(text)),
                    MessagePart::Tool { tool_id } => {
                        if let Some(i) = tools.iter().position(|t| t.id == *tool_id)
                            && !used[i]
                            && tools[i].parent_tool_use_id.is_none()
                        {
                            used[i] = true;
                            out.push(Segment::Tool(i));
                        }
                    }
                }
            }
            for (i, u) in used.iter().enumerate() {
                if !u && tools[i].parent_tool_use_id.is_none() {
                    out.push(Segment::Tool(i));
                }
            }
        }
        _ => {
            out.extend(
                tools
                    .iter()
                    .enumerate()
                    .filter(|(_, t)| t.parent_tool_use_id.is_none())
                    .map(|(i, _)| Segment::Tool(i)),
            );
            out.push(Segment::Text(&msg.text));
        }
    }
    out
}

/// All collapsible items of the conversation, in display order.
pub fn collapsible_items(messages: &[ChatMessage]) -> Vec<ItemKey> {
    let children = collect_child_tools(messages);
    let mut out = Vec::new();
    for m in messages {
        if m.role != MessageRole::Assistant {
            continue;
        }
        if has_thinking(m) {
            out.push(ItemKey::thinking(&m.id));
        }
        if let Some(tools) = &m.tool_calls {
            for seg in segments(m) {
                if let Segment::Tool(i) = seg {
                    let tool = &tools[i];
                    if !tool_body(tool).is_empty()
                        || children.get(&tool.id).is_some_and(|c| !c.is_empty())
                    {
                        out.push(ItemKey::tool(&m.id, i));
                    }
                }
            }
        }
    }
    out
}

/// An item is expanded when the global flag (`t`) says so, flipped by a per-item toggle.
pub fn is_expanded(show_all: bool, toggled: &HashSet<ItemKey>, key: &ItemKey) -> bool {
    show_all != toggled.contains(key)
}

/// Item after (`forward`) or before `current` in `items`, clamped at the ends.
/// Without a (valid) current item, starts from the first (forward) or last item.
pub fn step_cursor(items: &[ItemKey], current: Option<&ItemKey>, forward: bool) -> Option<ItemKey> {
    if items.is_empty() {
        return None;
    }
    let pos = current.and_then(|c| items.iter().position(|k| k == c));
    let next = match (pos, forward) {
        (None, true) => 0,
        (None, false) => items.len() - 1,
        (Some(p), true) => (p + 1).min(items.len() - 1),
        (Some(p), false) => p.saturating_sub(1),
    };
    Some(items[next].clone())
}

/// Replaces a leading `home` prefix with `~`.
pub fn shorten_home_with(path: &str, home: Option<&str>) -> String {
    if let Some(h) = home.filter(|h| !h.is_empty() && *h != "/")
        && let Some(rest) = path.strip_prefix(h)
        && (rest.is_empty() || rest.starts_with('/'))
    {
        return format!("~{rest}");
    }
    path.to_string()
}

pub fn shorten_home(path: &str) -> String {
    shorten_home_with(path, std::env::var("HOME").ok().as_deref())
}

/// Tool-name-aware one-line preview (prioritizes description/Role for subagents and task for delegate).
pub fn summarize_tool_input_for(
    tool_name: &str,
    input: &Value,
    max_chars: usize,
) -> Option<String> {
    let obj = input.as_object()?;
    let keys: &[&str] = if is_subagent_tool_name(tool_name) {
        &[
            "description",
            "Role",
            "subagent_type",
            "CommandLine",
            "command",
            "Path",
            "path",
            "file_path",
            "filePath",
            "pattern",
            "Query",
            "query",
            "url",
        ]
    } else if is_delegate_tool_name(tool_name) {
        &[
            "task",
            "description",
            "agent",
            "CommandLine",
            "command",
            "Path",
            "path",
            "file_path",
            "filePath",
            "pattern",
            "Query",
            "query",
            "url",
        ]
    } else {
        &[
            "CommandLine",
            "command",
            "Path",
            "path",
            "file_path",
            "filePath",
            "pattern",
            "Query",
            "query",
            "url",
        ]
    };
    for key in keys {
        if let Some(s) = obj.get(*key).and_then(Value::as_str) {
            let first_line = s.trim().lines().next().unwrap_or("").trim();
            if !first_line.is_empty() {
                return Some(cut_end(&shorten_home(first_line), max_chars));
            }
        }
    }
    None
}

/// Keeps the start of `s`, ending with `…` when cut.
pub fn cut_end(s: &str, max_chars: usize) -> String {
    let n = s.chars().count();
    if n <= max_chars {
        return s.to_string();
    }
    if max_chars == 0 {
        return String::new();
    }
    let mut cut: String = s.chars().take(max_chars - 1).collect();
    cut.push('…');
    cut
}

/// Keeps the end of `s`, starting with `…` when cut.
pub fn cut_start(s: &str, max_chars: usize) -> String {
    let n = s.chars().count();
    if n <= max_chars {
        return s.to_string();
    }
    if max_chars == 0 {
        return String::new();
    }
    let tail: String = s.chars().skip(n - (max_chars - 1)).collect();
    format!("…{tail}")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::ToolStatus;
    use serde_json::json;

    fn tool(input: Value, output: Option<&str>) -> ToolCallBlock {
        ToolCallBlock {
            id: "t".into(),
            name: "Edit".into(),
            input,
            output: output.map(str::to_string),
            status: ToolStatus::Done,
            parent_tool_use_id: None,
        }
    }

    #[test]
    fn summarizes_command_path_and_pattern() {
        assert_eq!(
            summarize_tool_input_for("", &json!({"command": "cargo test"}), 50).as_deref(),
            Some("cargo test")
        );
        assert_eq!(
            summarize_tool_input_for("", &json!({"file_path": "src/ui.rs", "x": 1}), 50).as_deref(),
            Some("src/ui.rs")
        );
        assert_eq!(
            summarize_tool_input_for("", &json!({"pattern": "fn main"}), 50).as_deref(),
            Some("fn main")
        );
    }

    #[test]
    fn summary_is_none_for_unknown_or_empty_input() {
        assert_eq!(
            summarize_tool_input_for("", &json!({"foo": "bar"}), 50),
            None
        );
        assert_eq!(
            summarize_tool_input_for("", &json!({"command": "  "}), 50),
            None
        );
        assert_eq!(summarize_tool_input_for("", &Value::Null, 50), None);
    }

    #[test]
    fn summary_uses_first_line_and_truncates() {
        assert_eq!(
            summarize_tool_input_for("", &json!({"command": "echo a\necho b"}), 50).as_deref(),
            Some("echo a")
        );
        assert_eq!(
            summarize_tool_input_for("", &json!({"command": "abcdefghij"}), 5).as_deref(),
            Some("abcd…")
        );
    }

    #[test]
    fn shortens_home_only_on_path_boundary() {
        assert_eq!(shorten_home_with("/home/f/proj", Some("/home/f")), "~/proj");
        assert_eq!(shorten_home_with("/home/f", Some("/home/f")), "~");
        assert_eq!(
            shorten_home_with("/home/fx/proj", Some("/home/f")),
            "/home/fx/proj"
        );
        assert_eq!(shorten_home_with("/a", None), "/a");
    }

    #[test]
    fn cuts_keep_requested_side() {
        assert_eq!(cut_end("abcdef", 4), "abc…");
        assert_eq!(cut_start("abcdef", 4), "…def");
        assert_eq!(cut_end("abc", 4), "abc");
        assert_eq!(cut_start("abc", 0), "");
    }

    #[test]
    fn tool_body_prefers_diff_then_output() {
        let t = tool(json!({"old_string": "a\nb", "new_string": "c"}), Some("ok"));
        assert_eq!(
            tool_body(&t),
            vec![
                BodyLine::Removed("a".into()),
                BodyLine::Removed("b".into()),
                BodyLine::Added("c".into())
            ]
        );
        let t = tool(json!({}), Some("one\ntwo"));
        assert_eq!(
            tool_body(&t),
            vec![BodyLine::Plain("one".into()), BodyLine::Plain("two".into())]
        );
        assert!(tool_body(&tool(json!({}), None)).is_empty());
    }

    #[test]
    fn tool_body_caps_lines() {
        let out = (0..20)
            .map(|i| i.to_string())
            .collect::<Vec<_>>()
            .join("\n");
        let body = tool_body(&tool(json!({}), Some(&out)));
        assert_eq!(body.len(), BODY_MAX_LINES + 1);
        assert_eq!(body.last(), Some(&BodyLine::More(8)));
    }

    #[test]
    fn expansion_is_global_flag_xor_toggle() {
        let k = ItemKey::tool("m", 0);
        let mut toggled = HashSet::new();
        assert!(!is_expanded(false, &toggled, &k));
        assert!(is_expanded(true, &toggled, &k));
        toggled.insert(k.clone());
        assert!(is_expanded(false, &toggled, &k));
        assert!(!is_expanded(true, &toggled, &k));
    }

    #[test]
    fn cursor_steps_and_clamps() {
        let items = vec![
            ItemKey::thinking("m"),
            ItemKey::tool("m", 0),
            ItemKey::tool("m", 1),
        ];
        assert_eq!(step_cursor(&items, None, true), Some(items[0].clone()));
        assert_eq!(step_cursor(&items, None, false), Some(items[2].clone()));
        assert_eq!(
            step_cursor(&items, Some(&items[0]), true),
            Some(items[1].clone())
        );
        assert_eq!(
            step_cursor(&items, Some(&items[2]), true),
            Some(items[2].clone())
        );
        assert_eq!(
            step_cursor(&items, Some(&items[0]), false),
            Some(items[0].clone())
        );
        assert_eq!(step_cursor(&[], None, true), None);
    }

    #[test]
    fn child_tools_are_nested_deduped_and_never_flat() {
        let parent = ToolCallBlock {
            id: "p1".into(),
            name: "Agent".into(),
            input: json!({"description": "Explore codebase"}),
            output: None,
            status: ToolStatus::Running,
            parent_tool_use_id: None,
        };
        let child1 = ToolCallBlock {
            id: "c1".into(),
            name: "Read".into(),
            input: json!({"file_path": "src/main.rs"}),
            output: Some("ok".into()),
            status: ToolStatus::Done,
            parent_tool_use_id: Some("p1".into()),
        };
        let child1_dup = child1.clone();
        let msg = ChatMessage {
            id: "m1".into(),
            role: MessageRole::Assistant,
            text: "Working".into(),
            images: None,
            thinking: None,
            tool_calls: Some(vec![parent, child1, child1_dup]),
            parts: Some(vec![
                MessagePart::Tool {
                    tool_id: "p1".into(),
                },
                MessagePart::Tool {
                    tool_id: "c1".into(),
                },
            ]),
            question_options: None,
            usage: None,
            context_tokens: None,
            context_window: None,
            created_at: String::new(),
            source: None,
        };
        let segs = segments(&msg);
        assert_eq!(segs, vec![Segment::Tool(0)]);
        let by_parent = collect_child_tools(std::slice::from_ref(&msg));
        assert_eq!(by_parent.get("p1").unwrap().len(), 1);
        assert_eq!(collapsible_items(&[msg]), vec![ItemKey::tool("m1", 0)]);
        assert_eq!(
            summarize_tool_input_for("Agent", &json!({"description": "Scan", "path": "/x"}), 40)
                .as_deref(),
            Some("Scan")
        );
        assert!(is_delegate_tool_name("delegate"));
        assert!(is_delegate_tool_name("mcp__tillr__delegate"));
        assert!(!is_delegate_tool_name("undelegate"));
    }
}
