//! Host-wide claim so a desktop notification is fired by a single client.
//!
//! Every connected client (TUI and desktop, possibly several instances) receives the
//! same notification event. Each one tries to claim the notification id by creating a
//! file atomically; only the first one succeeds and fires `notify-send`.
//! Keep this file identical in `tui/` and `desktop/`.

use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

const MAX_AGE: Duration = Duration::from_secs(10 * 60);

fn claim_dir() -> PathBuf {
    let base = std::env::var_os("XDG_RUNTIME_DIR")
        .map(PathBuf::from)
        .filter(|p| p.is_dir())
        .map(|p| p.join("tillr-notify"));
    // Without XDG_RUNTIME_DIR, fall back to a per-user directory in the shared temp dir so
    // another user cannot own it (or pre-create claims) and silence our notifications.
    base.unwrap_or_else(|| {
        let user = std::env::var("USER").unwrap_or_else(|_| "unknown".into());
        std::env::temp_dir().join(format!("tillr-notify-{}", sanitize(&user)))
    })
}

fn sanitize(id: &str) -> String {
    let s: String = id
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .take(128)
        .collect();
    if s.is_empty() { "_".into() } else { s }
}

fn cleanup(dir: &Path) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let now = SystemTime::now();
    for e in entries.flatten() {
        let old = e
            .metadata()
            .and_then(|m| m.modified())
            .ok()
            .and_then(|t| now.duration_since(t).ok())
            .is_some_and(|age| age > MAX_AGE);
        if old {
            let _ = std::fs::remove_file(e.path());
        }
    }
}

/// Returns true if the caller is the first to claim `id` in `dir` (or if the claim
/// could not be made for an unexpected IO reason: fail open so the user still gets notified).
pub fn claim_in(dir: &Path, id: &str) -> bool {
    if std::fs::create_dir_all(dir).is_err() {
        return true;
    }
    cleanup(dir);
    match std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(dir.join(sanitize(id)))
    {
        Ok(_) => true,
        Err(e) => e.kind() != ErrorKind::AlreadyExists,
    }
}

/// Claims the notification id on this host. True means "you may fire it".
///
/// The client that is focused on the chat also calls this (and then does not fire),
/// so nobody notifies for a chat the user is looking at. Racy if another client
/// claims first; accepted.
pub fn claim_notification(id: &str) -> bool {
    claim_in(&claim_dir(), id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn first_claim_wins_second_loses() {
        let dir = std::env::temp_dir().join(format!("tillr-notify-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        assert!(claim_in(&dir, "abc/1"));
        assert!(!claim_in(&dir, "abc/1"));
        assert!(claim_in(&dir, "other"));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
