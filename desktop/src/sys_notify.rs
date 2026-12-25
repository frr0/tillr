//! Cross-platform desktop notification command builder.
//!
//! Linux uses `notify-send`; macOS uses `osascript` with the text passed as argv so no
//! AppleScript escaping is needed; Windows uses `powershell.exe` with a constant WinRT toast
//! script that reads XML-escaped text from environment variables.

use std::process::{Child, Command, Stdio};

/// Target OS notification backend.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Platform {
    Linux,
    MacOs,
    Windows,
}

impl Platform {
    fn current() -> Self {
        if cfg!(target_os = "macos") {
            Self::MacOs
        } else if cfg!(target_os = "windows") {
            Self::Windows
        } else {
            Self::Linux
        }
    }
}

const WINDOWS_TOAST_SCRIPT: &str = "\
[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] > $null; \
[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom, ContentType = WindowsRuntime] > $null; \
$t = [System.Security.SecurityElement]::Escape($env:TILLR_NOTIFY_TITLE); \
$b = [System.Security.SecurityElement]::Escape($env:TILLR_NOTIFY_BODY); \
$xml = New-Object Windows.Data.Xml.Dom.XmlDocument; \
$xml.LoadXml(\"<toast><visual><binding template='ToastGeneric'><text>$t</text><text>$b</text></binding></visual></toast>\"); \
$toast = [Windows.UI.Notifications.ToastNotification]::new($xml); \
[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe').Show($toast)";

const WINDOWS_TITLE_ENV: &str = "TILLR_NOTIFY_TITLE";
const WINDOWS_BODY_ENV: &str = "TILLR_NOTIFY_BODY";

fn strip_xml_illegal_controls(s: &str) -> String {
    s.chars()
        .filter(|&c| !c.is_control() || matches!(c, '\t' | '\n' | '\r'))
        .collect()
}

/// Builds `(program, args, envs)` for a desktop notification on the given platform.
/// `sync_id` replaces an earlier notification with the same id (Linux only);
/// `urgency` and `sync_id` are ignored on macOS and Windows.
pub fn build_command(
    platform: Platform,
    title: &str,
    body: &str,
    urgency: &str,
    sync_id: Option<&str>,
) -> (&'static str, Vec<String>, Vec<(&'static str, String)>) {
    match platform {
        Platform::MacOs => {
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
            (
                "osascript",
                args.iter().map(|s| s.to_string()).collect(),
                Vec::new(),
            )
        }
        Platform::Windows => {
            let args = vec![
                "-NoProfile".to_string(),
                "-NonInteractive".to_string(),
                "-Command".to_string(),
                WINDOWS_TOAST_SCRIPT.to_string(),
            ];
            let envs = vec![
                (WINDOWS_TITLE_ENV, strip_xml_illegal_controls(title)),
                (WINDOWS_BODY_ENV, strip_xml_illegal_controls(body)),
            ];
            ("powershell.exe", args, envs)
        }
        Platform::Linux => {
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
            ("notify-send", args, Vec::new())
        }
    }
}

#[cfg(windows)]
fn hide_console_window(cmd: &mut Command) {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    cmd.creation_flags(CREATE_NO_WINDOW);
}

#[cfg(not(windows))]
fn hide_console_window(_cmd: &mut Command) {}

/// Spawns the platform notification command.
pub fn send(
    title: &str,
    body: &str,
    urgency: &str,
    sync_id: Option<&str>,
) -> std::io::Result<Child> {
    let (prog, args, envs) = build_command(Platform::current(), title, body, urgency, sync_id);
    let mut cmd = Command::new(prog);
    cmd.args(args)
        .envs(envs)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    hide_console_window(&mut cmd);
    cmd.spawn()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn linux_uses_notify_send_with_sync_hint() {
        let (prog, args, envs) = build_command(Platform::Linux, "T", "B", "critical", Some("7"));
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
        assert!(envs.is_empty());
    }

    #[test]
    fn linux_without_sync_id_omits_hint() {
        let (_, args, envs) = build_command(Platform::Linux, "T", "B", "normal", None);
        assert_eq!(args, ["--app-name=tillr", "-u", "normal", "--", "T", "B"]);
        assert!(envs.is_empty());
    }

    #[test]
    fn macos_passes_text_as_argv() {
        let (prog, args, envs) =
            build_command(Platform::MacOs, "a\"b", "c\\d", "normal", Some("1"));
        assert_eq!(prog, "osascript");
        assert_eq!(args[args.len() - 3], "--");
        assert_eq!(args[args.len() - 2], "a\"b");
        assert_eq!(args[args.len() - 1], "c\\d");
        assert!(!args.iter().any(|a| a.contains("canonical")));
        assert!(envs.is_empty());
    }

    #[test]
    fn windows_uses_constant_script_and_env_vars() {
        let evil_title = "hi'; $(Invoke-Expression 'bad') <tag>&\"";
        let evil_body = "line1\n</text><script>evil</script>";
        let (prog, args, envs) = build_command(
            Platform::Windows,
            evil_title,
            evil_body,
            "normal",
            Some("9"),
        );
        assert_eq!(prog, "powershell.exe");
        assert_eq!(
            args,
            [
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                WINDOWS_TOAST_SCRIPT
            ]
        );
        assert!(!args.iter().any(|a| a.contains(evil_title)));
        assert!(!args.iter().any(|a| a.contains(evil_body)));
        assert!(WINDOWS_TOAST_SCRIPT.contains("[System.Security.SecurityElement]::Escape"));
        assert_eq!(
            envs,
            [
                (WINDOWS_TITLE_ENV, evil_title.to_string()),
                (WINDOWS_BODY_ENV, evil_body.to_string()),
            ]
        );
    }

    #[test]
    fn windows_strips_xml_illegal_control_chars() {
        let (_, _, envs) = build_command(
            Platform::Windows,
            "a\x00b\x1bc\x7fd",
            "ok\tline1\r\nline2\x07!",
            "critical",
            Some("3"),
        );
        assert_eq!(
            envs,
            [
                (WINDOWS_TITLE_ENV, "abcd".to_string()),
                (WINDOWS_BODY_ENV, "ok\tline1\r\nline2!".to_string()),
            ]
        );
    }

    #[test]
    fn leading_dash_text_follows_end_of_options() {
        for platform in [Platform::MacOs, Platform::Linux] {
            let (_, args, _) = build_command(platform, "-e", "-u", "normal", None);
            let n = args.len();
            assert_eq!(&args[n - 3..], ["--", "-e", "-u"]);
        }
    }
}
