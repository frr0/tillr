//! macOS: apps launched from Finder/Dock get a minimal `PATH` (`/usr/bin:/bin:...`), so the
//! daemon would not find `claude`, `agy` or `opencode`. When started without a terminal we import
//! the login shell's `PATH` once, before spawning the daemon (which inherits our environment).
#![cfg_attr(not(target_os = "macos"), allow(dead_code))]

const MARKER: &str = "__TILLR_PATH__";

/// Extracts the PATH printed between two markers, ignoring any noise from shell rc files.
pub fn parse_login_path(output: &str) -> Option<String> {
    let start = output.find(MARKER)? + MARKER.len();
    let rest = &output[start..];
    let end = rest.find(MARKER)?;
    let path = rest[..end].trim();
    (!path.is_empty() && !path.contains('\0')).then(|| path.to_string())
}

/// Appends the entries of `extra` missing from `current`, keeping `current` first.
pub fn merge_paths(current: &str, extra: &str) -> String {
    let mut parts: Vec<&str> = current.split(':').filter(|p| !p.is_empty()).collect();
    for p in extra.split(':').filter(|p| !p.is_empty()) {
        if !parts.contains(&p) {
            parts.push(p);
        }
    }
    parts.join(":")
}

/// Program and arguments that print the shell's `PATH` between markers. The shell runs as an
/// interactive login shell so that `.zprofile` and `.zshrc`/`.bashrc` exports (nvm, ...) apply.
/// fish expands `$PATH` as a list, so it needs `string join`; unknown shells fall back to zsh.
pub fn login_command(shell: Option<&str>) -> (String, Vec<String>) {
    let shell = shell.filter(|s| s.starts_with('/')).unwrap_or("/bin/zsh");
    let name = shell.rsplit('/').next().unwrap_or("");
    let (shell, script) = match name {
        "fish" => (
            shell,
            format!("printf '{MARKER}%s{MARKER}' (string join : $PATH)"),
        ),
        "zsh" | "bash" | "sh" | "dash" | "ksh" => {
            (shell, format!("printf '{MARKER}%s{MARKER}' \"$PATH\""))
        }
        _ => ("/bin/zsh", format!("printf '{MARKER}%s{MARKER}' \"$PATH\"")),
    };
    let flags: [&str; 3] = ["-i", "-l", "-c"];
    let mut args: Vec<String> = flags.iter().map(|f| f.to_string()).collect();
    args.push(script);
    (shell.to_string(), args)
}

/// Runs `cmd` and returns the marked PATH from its stdout. The whole operation, reading
/// included, is bounded by `timeout`: the child is killed on expiry, and we stop reading as soon as
/// the closing marker arrives, so a background process holding the pipe open cannot hang us.
pub fn run_for_path(
    mut cmd: std::process::Command,
    timeout: std::time::Duration,
) -> Option<String> {
    use std::io::Read;
    use std::process::Stdio;
    use std::sync::mpsc;
    use std::time::Instant;

    let mut child = cmd
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let mut stdout = child.stdout.take()?;
    let (tx, rx) = mpsc::channel::<Vec<u8>>();
    std::thread::spawn(move || {
        let mut buf = [0u8; 4096];
        while let Ok(n) = stdout.read(&mut buf) {
            if n == 0 || tx.send(buf[..n].to_vec()).is_err() {
                break;
            }
        }
    });
    let deadline = Instant::now() + timeout;
    let mut out = Vec::new();
    let mut result = None;
    while let Some(left) = deadline.checked_duration_since(Instant::now()) {
        match rx.recv_timeout(left) {
            Ok(chunk) => {
                out.extend_from_slice(&chunk);
                result = parse_login_path(&String::from_utf8_lossy(&out));
                if result.is_some() {
                    break;
                }
            }
            Err(_) => break, // EOF (sender dropped) or timeout
        }
    }
    let _ = child.kill();
    let _ = child.wait();
    result
}

/// Imports the login shell `PATH` when running without a terminal (Finder/Dock launch).
/// Call once, after argument parsing and only in the process that spawns the daemon (the
/// re-exec'd `--foreground` child inherits the result), before any other thread exists.
pub fn import_if_gui_launch() {
    #[cfg(target_os = "macos")]
    {
        use std::io::IsTerminal;
        if std::io::stdin().is_terminal() {
            return;
        }
        let (prog, args) = login_command(std::env::var("SHELL").ok().as_deref());
        let mut cmd = std::process::Command::new(prog);
        cmd.args(args);
        if let Some(login) = run_for_path(cmd, std::time::Duration::from_secs(3)) {
            let current = std::env::var("PATH").unwrap_or_default();
            // SAFETY: called early in `main` before other threads start; the only extra thread
            // (the shell reader in `run_for_path`) never touches the environment.
            unsafe { std::env::set_var("PATH", merge_paths(&login, &current)) };
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_path_between_markers_ignoring_rc_noise() {
        let out = "Welcome!\n__TILLR_PATH__/opt/homebrew/bin:/usr/bin__TILLR_PATH__";
        assert_eq!(
            parse_login_path(out).as_deref(),
            Some("/opt/homebrew/bin:/usr/bin")
        );
    }

    #[test]
    fn rejects_missing_or_empty_output() {
        assert_eq!(parse_login_path(""), None);
        assert_eq!(parse_login_path("__TILLR_PATH__"), None);
        assert_eq!(parse_login_path("__TILLR_PATH____TILLR_PATH__"), None);
    }

    #[cfg(unix)]
    fn sh(script: &str) -> std::process::Command {
        let mut c = std::process::Command::new("/bin/sh");
        c.args(["-c", script]);
        c
    }

    #[cfg(unix)]
    #[test]
    fn run_for_path_reads_marked_output() {
        let t = std::time::Duration::from_secs(5);
        let got = run_for_path(
            sh("echo noise; printf '__TILLR_PATH__/x:/y__TILLR_PATH__'"),
            t,
        );
        assert_eq!(got.as_deref(), Some("/x:/y"));
    }

    #[cfg(unix)]
    #[test]
    fn run_for_path_times_out_on_hung_child() {
        let start = std::time::Instant::now();
        let got = run_for_path(sh("sleep 30"), std::time::Duration::from_millis(300));
        assert_eq!(got, None);
        assert!(start.elapsed() < std::time::Duration::from_secs(5));
    }

    #[cfg(unix)]
    #[test]
    fn run_for_path_not_blocked_by_background_pipe_holder() {
        let start = std::time::Instant::now();
        let got = run_for_path(
            sh("printf '__TILLR_PATH__/z__TILLR_PATH__'; sleep 30 & exit 0"),
            std::time::Duration::from_secs(10),
        );
        assert_eq!(got.as_deref(), Some("/z"));
        assert!(start.elapsed() < std::time::Duration::from_secs(5));
    }

    #[test]
    fn command_is_interactive_login_posix_by_default() {
        let (prog, args) = login_command(Some("/bin/bash"));
        assert_eq!(prog, "/bin/bash");
        assert_eq!(&args[..3], ["-i", "-l", "-c"]);
        assert!(args[3].contains("\"$PATH\""));
    }

    #[test]
    fn command_uses_string_join_for_fish() {
        let (prog, args) = login_command(Some("/opt/homebrew/bin/fish"));
        assert_eq!(prog, "/opt/homebrew/bin/fish");
        assert!(args[3].contains("string join : $PATH"));
    }

    #[test]
    fn command_falls_back_to_zsh_for_unknown_or_relative_shell() {
        for sh in [Some("/usr/local/bin/nu"), Some("zsh"), None] {
            let (prog, args) = login_command(sh);
            assert_eq!(prog, "/bin/zsh");
            assert!(args[3].contains("\"$PATH\""));
        }
    }

    #[test]
    fn merge_keeps_login_order_and_dedupes() {
        assert_eq!(merge_paths("/a:/b", "/b:/c"), "/a:/b:/c");
        assert_eq!(merge_paths("", "/c"), "/c");
    }
}
