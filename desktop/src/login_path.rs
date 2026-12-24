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

#[cfg(target_os = "macos")]
fn login_shell_path(timeout: std::time::Duration) -> Option<String> {
    use std::io::Read;
    use std::process::{Command, Stdio};
    use std::time::Instant;

    let shell = std::env::var("SHELL")
        .ok()
        .filter(|s| s.starts_with('/'))
        .unwrap_or_else(|| "/bin/zsh".to_string());
    let mut child = Command::new(shell)
        .args([
            "-l",
            "-c",
            &format!("printf '{MARKER}%s{MARKER}' \"$PATH\""),
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let mut stdout = child.stdout.take()?;
    let reader = std::thread::spawn(move || {
        let mut buf = String::new();
        let _ = stdout.read_to_string(&mut buf);
        buf
    });
    let deadline = Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if Instant::now() < deadline => {
                std::thread::sleep(std::time::Duration::from_millis(20))
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
    parse_login_path(&reader.join().ok()?)
}

/// Imports the login shell `PATH` when running without a terminal (Finder/Dock launch).
/// Must be called at the start of `main`, before any other thread exists.
pub fn import_if_gui_launch() {
    #[cfg(target_os = "macos")]
    {
        use std::io::IsTerminal;
        if std::io::stdin().is_terminal() {
            return;
        }
        if let Some(login) = login_shell_path(std::time::Duration::from_secs(3)) {
            let current = std::env::var("PATH").unwrap_or_default();
            // SAFETY: called first thing in `main`, while the process is still single-threaded.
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

    #[test]
    fn merge_keeps_login_order_and_dedupes() {
        assert_eq!(merge_paths("/a:/b", "/b:/c"), "/a:/b:/c");
        assert_eq!(merge_paths("", "/c"), "/c");
    }
}
