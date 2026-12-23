//! Cross-platform desktop notification command builder.
//!
//! Linux uses `notify-send`; macOS uses `osascript` with the text passed as argv so no
//! AppleScript escaping is needed.

use std::process::{Child, Command, Stdio};

/// Builds `(program, args)` for a desktop notification on the given OS.
/// `sync_id` replaces an earlier notification with the same id (Linux only).
pub fn build_command(
    macos: bool,
    title: &str,
    body: &str,
    urgency: &str,
    sync_id: Option<&str>,
) -> (&'static str, Vec<String>) {
    if macos {
        let args = [
            "-e",
            "on run argv",
            "-e",
            "display notification (item 2 of argv) with title (item 1 of argv)",
            "-e",
            "end run",
            "--",
            title,
            body,
        ];
        return ("osascript", args.iter().map(|s| s.to_string()).collect());
    }
    let mut args = vec![
        "--app-name=tillr".to_string(),
        "-u".to_string(),
        urgency.to_string(),
    ];
    if let Some(id) = sync_id {
        args.push("-h".to_string());
        args.push(format!("string:x-canonical-private-synchronous:tillr-{id}"));
    }
    args.push("--".to_string());
    args.push(title.to_string());
    args.push(body.to_string());
    ("notify-send", args)
}

/// Spawns the platform notification command.
pub fn send(
    title: &str,
    body: &str,
    urgency: &str,
    sync_id: Option<&str>,
) -> std::io::Result<Child> {
    let (prog, args) = build_command(cfg!(target_os = "macos"), title, body, urgency, sync_id);
    Command::new(prog)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn linux_uses_notify_send_with_sync_hint() {
        let (prog, args) = build_command(false, "T", "B", "critical", Some("7"));
        assert_eq!(prog, "notify-send");
        assert_eq!(
            args,
            [
                "--app-name=tillr",
                "-u",
                "critical",
                "-h",
                "string:x-canonical-private-synchronous:tillr-7",
                "--",
                "T",
                "B"
            ]
        );
    }

    #[test]
    fn linux_without_sync_id_omits_hint() {
        let (_, args) = build_command(false, "T", "B", "normal", None);
        assert_eq!(args, ["--app-name=tillr", "-u", "normal", "--", "T", "B"]);
    }

    #[test]
    fn macos_passes_text_as_argv() {
        let (prog, args) = build_command(true, "a\"b", "c\\d", "normal", Some("1"));
        assert_eq!(prog, "osascript");
        assert_eq!(args[args.len() - 3], "--");
        assert_eq!(args[args.len() - 2], "a\"b");
        assert_eq!(args[args.len() - 1], "c\\d");
        assert!(!args.iter().any(|a| a.contains("canonical")));
    }

    #[test]
    fn leading_dash_text_follows_end_of_options() {
        for macos in [true, false] {
            let (_, args) = build_command(macos, "-e", "-u", "normal", None);
            let n = args.len();
            assert_eq!(&args[n - 3..], ["--", "-e", "-u"]);
        }
    }
}
