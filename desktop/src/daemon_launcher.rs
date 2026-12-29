//! Auto-start of a local `tillr-daemon` for the desktop and TUI clients.
//!
//! This file is intentionally identical in `desktop/src` and `tui/src`.

use anyhow::{Context, Result, anyhow, bail};
use std::ffi::OsStr;
use std::fs::{self, File, OpenOptions};
use std::net::{IpAddr, Ipv4Addr, SocketAddr, TcpStream, UdpSocket};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

const DEFAULT_PORT: u16 = 7890;
const PROBE_TIMEOUT: Duration = Duration::from_millis(300);
const LOCK_TIMEOUT: Duration = Duration::from_secs(15);
const STARTUP_TIMEOUT: Duration = Duration::from_secs(10);
const CONFIG_WAIT: Duration = Duration::from_secs(5);
const POLL_INTERVAL: Duration = Duration::from_millis(100);

#[cfg(windows)]
const DAEMON_BIN_NAME: &str = "tillr-daemon.exe";
#[cfg(not(windows))]
const DAEMON_BIN_NAME: &str = "tillr-daemon";

/// True when `host` designates this machine: loopback, unspecified, or an address we can bind.
pub fn is_local_host(host: &str) -> bool {
    let host = host.trim();
    if host.eq_ignore_ascii_case("localhost") {
        return true;
    }
    let Ok(ip) = host.trim_matches(['[', ']']).parse::<IpAddr>() else {
        return false;
    };
    ip.is_loopback() || ip.is_unspecified() || UdpSocket::bind((ip, 0)).is_ok()
}

/// Port of the local daemon to auto-start, or `None` when the target is remote or explicit.
pub fn local_target_port(url_given: bool, config_path: Option<&Path>) -> Option<u16> {
    if url_given {
        return None;
    }
    let env_port = ["TILLR_PORT", "HELM_PORT", "SHELLGUI_PORT"]
        .iter()
        .find_map(|k| {
            std::env::var(k)
                .ok()
                .and_then(|p| p.trim().parse::<u16>().ok())
        });
    local_target_port_from(config_path, env_port)
}

fn local_target_port_from(config_path: Option<&Path>, env_port: Option<u16>) -> Option<u16> {
    let parsed = config_path
        .filter(|p| p.exists())
        .and_then(|p| fs::read_to_string(p).ok())
        .and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok());
    let Some(cfg) = parsed else {
        // Missing or unreadable config: the daemon will create it on first run.
        return Some(env_port.unwrap_or(DEFAULT_PORT));
    };
    let host = cfg.get("host").and_then(|h| h.as_str()).unwrap_or("");
    if !is_local_host(host) {
        return None;
    }
    let port = cfg
        .get("port")
        .and_then(|p| p.as_u64())
        .and_then(|p| u16::try_from(p).ok());
    Some(port.or(env_port).unwrap_or(DEFAULT_PORT))
}

/// Base URL to use for a local daemon (always loopback, even if config says Tailscale IP).
pub fn local_base_url(port: u16) -> String {
    format!("http://127.0.0.1:{port}")
}

pub fn is_listening(port: u16) -> bool {
    let addr = SocketAddr::from((Ipv4Addr::LOCALHOST, port));
    TcpStream::connect_timeout(&addr, PROBE_TIMEOUT).is_ok()
}

fn parse_major_minor(v: &str) -> Option<(u64, u64)> {
    let v = v.trim().trim_start_matches('v');
    let mut it = v.split(['.', '-', '+']);
    let major = it.next()?.parse().ok()?;
    let minor = it.next()?.parse().ok()?;
    Some((major, minor))
}

/// 0.x requires equal major.minor, >=1 requires equal major. Unparseable versions are accepted.
pub fn versions_compatible(client: &str, daemon: &str) -> bool {
    let (Some((cm, cn)), Some((dm, dn))) = (parse_major_minor(client), parse_major_minor(daemon))
    else {
        return true;
    };
    if cm != dm {
        return false;
    }
    cm >= 1 || cn == dn
}

/// Warning text when the daemon version is incompatible with this client.
pub fn version_warning(client: &str, daemon: &str) -> Option<String> {
    if versions_compatible(client, daemon) {
        None
    } else {
        Some(format!(
            "tillr-daemon {daemon} may be incompatible with this client ({client}); run `tillr-daemon update` (or reinstall) so both are on the same release."
        ))
    }
}

/// Looks for the daemon binary: env override, next to the client, `~/.local/bin`, then `PATH`.
pub fn find_daemon_bin(
    env_bin: Option<&OsStr>,
    exe_dir: Option<&Path>,
    home: Option<&Path>,
    path_var: Option<&OsStr>,
) -> Option<PathBuf> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Some(p) = env_bin.filter(|p| !p.is_empty()) {
        candidates.push(PathBuf::from(p));
    }
    if let Some(dir) = exe_dir {
        candidates.push(dir.join(DAEMON_BIN_NAME));
    }
    if let Some(h) = home {
        candidates.push(h.join(".local").join("bin").join(DAEMON_BIN_NAME));
    }
    if let Some(pv) = path_var {
        candidates.extend(std::env::split_paths(pv).map(|d| d.join(DAEMON_BIN_NAME)));
    }
    candidates.into_iter().find(|p| p.is_file())
}

/// First non-empty override: an empty `TILLR_DAEMON_BIN` must not shadow `HELM_DAEMON_BIN`.
fn daemon_bin_override(
    tillr: Option<std::ffi::OsString>,
    legacy: Option<std::ffi::OsString>,
) -> Option<std::ffi::OsString> {
    tillr.filter(|v| !v.is_empty()).or(legacy)
}

fn locate_daemon_bin() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok();
    find_daemon_bin(
        daemon_bin_override(
            std::env::var_os("TILLR_DAEMON_BIN"),
            std::env::var_os("HELM_DAEMON_BIN"),
        )
        .as_deref(),
        exe.as_deref().and_then(Path::parent),
        dirs::home_dir().as_deref(),
        std::env::var_os("PATH").as_deref(),
    )
}

fn tillr_config_dir() -> Option<PathBuf> {
    dirs::home_dir().map(|h| h.join(".config").join("tillr"))
}

pub fn lock_path() -> Option<PathBuf> {
    tillr_config_dir().map(|d| d.join("daemon.lock"))
}

pub fn log_path() -> Option<PathBuf> {
    dirs::state_dir()
        .map(|d| d.join("tillr"))
        .or_else(tillr_config_dir)
        .map(|d| d.join("daemon.log"))
}

/// Takes an exclusive lock on `path`, polling until `timeout`. Released when the file drops.
fn acquire_lock(path: &Path, timeout: Duration) -> Result<File> {
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir).with_context(|| format!("Failed to create {}", dir.display()))?;
    }
    let file = OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(path)
        .with_context(|| format!("Failed to open {}", path.display()))?;
    let deadline = Instant::now() + timeout;
    loop {
        match file.try_lock() {
            Ok(()) => return Ok(file),
            Err(std::fs::TryLockError::WouldBlock) => {
                if Instant::now() >= deadline {
                    bail!(
                        "Timed out waiting for the daemon start lock {}",
                        path.display()
                    );
                }
                std::thread::sleep(POLL_INTERVAL);
            }
            Err(std::fs::TryLockError::Error(e)) => {
                return Err(e).context("Failed to lock the daemon start lock");
            }
        }
    }
}

/// Makes sure something listens on `port`, spawning via `spawn` under the lock if needed.
fn ensure_port_up(
    port: u16,
    lock: &Path,
    lock_timeout: Duration,
    startup_timeout: Duration,
    spawn: impl FnOnce() -> Result<Option<Child>>,
) -> Result<()> {
    if is_listening(port) {
        return Ok(());
    }
    let _guard = acquire_lock(lock, lock_timeout)?;
    // Another client may have started the daemon while we waited for the lock.
    if is_listening(port) {
        return Ok(());
    }
    let mut child = spawn()?;
    let deadline = Instant::now() + startup_timeout;
    loop {
        if is_listening(port) {
            return Ok(());
        }
        if let Some(c) = child.as_mut()
            && let Some(status) = c.try_wait()?
        {
            bail!("tillr-daemon exited early ({status})");
        }
        if Instant::now() >= deadline {
            bail!("tillr-daemon did not open port {port} within {startup_timeout:?}");
        }
        std::thread::sleep(POLL_INTERVAL);
    }
}

fn create_private_dir(dir: &Path) -> Result<()> {
    let mut b = fs::DirBuilder::new();
    b.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        b.mode(0o700);
    }
    b.create(dir)
        .with_context(|| format!("Failed to create {}", dir.display()))
}

fn spawn_daemon(bin: &Path, log: &Path) -> Result<Option<Child>> {
    // The daemon prints the pairing URI (with the token) to stdout: keep the log private.
    if let Some(dir) = log.parent() {
        create_private_dir(dir)?;
    }
    let mut opts = OpenOptions::new();
    opts.create(true).append(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let out = opts
        .open(log)
        .with_context(|| format!("Failed to open {}", log.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        out.set_permissions(fs::Permissions::from_mode(0o600))
            .with_context(|| format!("Failed to chmod {}", log.display()))?;
    }
    let err = out.try_clone()?;
    let mut cmd = Command::new(bin);
    cmd.args(["serve", "--local-only"])
        .stdin(Stdio::null())
        .stdout(out)
        .stderr(err);
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const DETACHED_PROCESS: u32 = 0x0000_0008;
        const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
        cmd.creation_flags(DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP);
    }
    let child = cmd
        .spawn()
        .with_context(|| format!("Failed to spawn {}", bin.display()))?;
    Ok(Some(child))
}

fn wait_for_file(path: &Path, timeout: Duration) {
    let deadline = Instant::now() + timeout;
    while !path.exists() && Instant::now() < deadline {
        std::thread::sleep(POLL_INTERVAL);
    }
}

/// Starts a local daemon if the target is local and nothing listens yet.
/// Returns the loopback base URL to use when the target is local, `None` otherwise.
/// An explicit `--config` disables auto-start: the daemon always uses `~/.config/tillr/config.json`.
pub fn ensure_local_daemon(
    url_given: bool,
    no_autostart: bool,
    config_explicit: bool,
    config_path: Option<&Path>,
) -> Result<Option<String>> {
    if no_autostart || config_explicit {
        return Ok(None);
    }
    let Some(port) = local_target_port(url_given, config_path) else {
        return Ok(None);
    };
    if is_listening(port) {
        return Ok(Some(local_base_url(port)));
    }
    // Only wait for the config the daemon creates when none (new or legacy) exists yet;
    // a legacy-only config is migrated by the daemon and still loads meanwhile.
    let wait_for_config = config_path.is_none_or(|p| !p.exists());
    let log = log_path().ok_or_else(|| anyhow!("Cannot determine the home directory"))?;
    let lock = lock_path().ok_or_else(|| anyhow!("Cannot determine the home directory"))?;
    let result = ensure_port_up(port, &lock, LOCK_TIMEOUT, STARTUP_TIMEOUT, || {
        let bin = locate_daemon_bin().ok_or_else(|| {
            anyhow!(
                "tillr-daemon binary not found (looked at $TILLR_DAEMON_BIN, next to this executable, ~/.local/bin and PATH).\n\
                 Build it with `npm run build:daemon-bin` and copy it to ~/.local/bin, set TILLR_DAEMON_BIN, \
                 pass --url/--token for a remote daemon, or use --no-autostart."
            )
        })?;
        spawn_daemon(&bin, &log)
    });
    result
        .with_context(|| format!("Failed to auto-start tillr-daemon (log: {})", log.display()))?;
    if wait_for_config && let Some(dir) = tillr_config_dir() {
        wait_for_file(&dir.join("config.json"), CONFIG_WAIT);
    }
    Ok(Some(local_base_url(port)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn empty_tillr_daemon_bin_does_not_shadow_legacy() {
        use std::ffi::OsString;
        let o = |s: &str| Some(OsString::from(s));
        assert_eq!(daemon_bin_override(o(""), o("/old")), o("/old"));
        assert_eq!(daemon_bin_override(o("/new"), o("/old")), o("/new"));
        assert_eq!(daemon_bin_override(None, o("/old")), o("/old"));
    }
    use socket2::{Domain, Socket, Type};
    use std::net::TcpListener;

    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("tillr-launcher-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        d
    }

    /// Generous upper bound for waits that are expected to succeed.
    const PATIENCE: Duration = Duration::from_secs(60);

    /// Reserves a port that refuses connections until `listen` is called on the socket.
    ///
    /// Binding a `TcpListener` and dropping it is racy: a process forked meanwhile by another
    /// test holds a copy of the listening socket until it execs, so the port still looks up,
    /// and once released the port can be handed to someone else.
    fn reserve_port() -> (Socket, u16) {
        let socket = Socket::new(Domain::IPV4, Type::STREAM, None).unwrap();
        let addr = SocketAddr::from((Ipv4Addr::LOCALHOST, 0));
        socket.bind(&addr.into()).unwrap();
        let port = socket.local_addr().unwrap().as_socket().unwrap().port();
        (socket, port)
    }

    #[test]
    fn semver_compat_rules() {
        assert!(versions_compatible("0.1.0", "0.1.7"));
        assert!(!versions_compatible("0.1.0", "0.2.0"));
        assert!(!versions_compatible("0.1.0", "1.1.0"));
        assert!(versions_compatible("1.2.0", "1.9.3"));
        assert!(!versions_compatible("1.2.0", "2.2.0"));
        assert!(versions_compatible("0.1.0", "garbage"));
        assert!(versions_compatible("0.1.0", "0.1.0-beta.1"));
        assert!(version_warning("0.1.0", "0.2.0").is_some());
        assert!(version_warning("0.1.0", "0.1.1").is_none());
    }

    #[test]
    fn local_host_detection() {
        assert!(is_local_host("127.0.0.1"));
        assert!(is_local_host("0.0.0.0"));
        assert!(is_local_host("localhost"));
        assert!(is_local_host("::1"));
        assert!(!is_local_host("203.0.113.5"));
        assert!(!is_local_host("example.com"));
        assert!(!is_local_host(""));
    }

    #[test]
    fn target_port_resolution() {
        let d = tmp("target");
        let cfg = d.join("config.json");
        assert_eq!(local_target_port_from(Some(&cfg), None), Some(7890));
        assert_eq!(local_target_port_from(Some(&cfg), Some(9000)), Some(9000));
        fs::write(&cfg, r#"{"host":"0.0.0.0","port":8123,"authToken":"x"}"#).unwrap();
        assert_eq!(local_target_port_from(Some(&cfg), None), Some(8123));
        fs::write(
            &cfg,
            r#"{"host":"203.0.113.5","port":8123,"authToken":"x"}"#,
        )
        .unwrap();
        assert_eq!(local_target_port_from(Some(&cfg), None), None);
        assert_eq!(local_target_port(true, None), None);
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn bin_lookup_order() {
        let d = tmp("bin");
        let mk = |p: &Path| {
            fs::create_dir_all(p.parent().unwrap()).unwrap();
            fs::write(p, "").unwrap();
        };
        let env_bin = d.join("env").join("custom-daemon");
        let exe_dir = d.join("exe");
        let home = d.join("home");
        let path_dir = d.join("pathdir");
        let path_var = std::env::join_paths([&path_dir]).unwrap();
        assert_eq!(
            find_daemon_bin(None, Some(&exe_dir), Some(&home), Some(&path_var)),
            None
        );
        mk(&path_dir.join(DAEMON_BIN_NAME));
        let found = |env: Option<&OsStr>| {
            find_daemon_bin(env, Some(&exe_dir), Some(&home), Some(&path_var))
        };
        assert_eq!(found(None), Some(path_dir.join(DAEMON_BIN_NAME)));
        mk(&home.join(".local/bin").join(DAEMON_BIN_NAME));
        assert_eq!(
            found(None),
            Some(home.join(".local/bin").join(DAEMON_BIN_NAME))
        );
        mk(&exe_dir.join(DAEMON_BIN_NAME));
        assert_eq!(found(None), Some(exe_dir.join(DAEMON_BIN_NAME)));
        mk(&env_bin);
        assert_eq!(found(Some(env_bin.as_os_str())), Some(env_bin.clone()));
        // A missing env override falls through to the next candidate.
        assert_eq!(
            found(Some(OsStr::new("/nonexistent/tillr-daemon"))),
            Some(exe_dir.join(DAEMON_BIN_NAME))
        );
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn already_listening_skips_spawn() {
        let d = tmp("running");
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        ensure_port_up(
            port,
            &d.join("daemon.lock"),
            Duration::from_secs(1),
            Duration::from_secs(1),
            || panic!("must not spawn"),
        )
        .unwrap();
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn spawns_once_when_down_and_waits_for_port() {
        let d = tmp("spawn");
        let (socket, port) = reserve_port();
        let mut spawned = 0;
        let mut daemon = None;
        ensure_port_up(port, &d.join("daemon.lock"), PATIENCE, PATIENCE, || {
            spawned += 1;
            let socket = socket.try_clone().unwrap();
            daemon = Some(std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(300));
                socket.listen(16).unwrap();
            }));
            Ok(None)
        })
        .unwrap();
        assert!(is_listening(port), "returned before the port was up");
        assert_eq!(spawned, 1);
        daemon.unwrap().join().unwrap();
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn early_exit_is_reported() {
        let d = tmp("early");
        let (_socket, port) = reserve_port();
        #[cfg(unix)]
        let child = Command::new("true").spawn().unwrap();
        #[cfg(windows)]
        let child = Command::new("cmd").args(["/C", "exit 0"]).spawn().unwrap();
        let err = ensure_port_up(port, &d.join("daemon.lock"), PATIENCE, PATIENCE, || {
            Ok(Some(child))
        })
        .unwrap_err();
        assert!(err.to_string().contains("exited early"));
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn concurrent_callers_spawn_once() {
        use std::sync::Arc;
        use std::sync::atomic::{AtomicUsize, Ordering};
        let d = tmp("concurrent");
        let lock = d.join("daemon.lock");
        let (socket, port) = reserve_port();
        let socket = Arc::new(socket);
        let spawns = Arc::new(AtomicUsize::new(0));
        let handles: Vec<_> = (0..2)
            .map(|_| {
                let (lock, spawns, socket) = (lock.clone(), spawns.clone(), socket.clone());
                std::thread::spawn(move || {
                    ensure_port_up(port, &lock, PATIENCE, PATIENCE, || {
                        spawns.fetch_add(1, Ordering::SeqCst);
                        socket.listen(16).unwrap();
                        Ok(None)
                    })
                })
            })
            .collect();
        for h in handles {
            h.join().unwrap().unwrap();
        }
        assert_eq!(spawns.load(Ordering::SeqCst), 1);
        let _ = fs::remove_dir_all(&d);
    }

    #[cfg(unix)]
    #[test]
    fn log_is_private() {
        use std::os::unix::fs::PermissionsExt;
        let d = tmp("log");
        let log = d.join("state").join("daemon.log");
        let missing = d.join("nope-tillr-daemon");
        // Pre-existing permissive log gets tightened even if the spawn fails.
        fs::create_dir_all(log.parent().unwrap()).unwrap();
        fs::write(&log, "x").unwrap();
        fs::set_permissions(&log, fs::Permissions::from_mode(0o644)).unwrap();
        assert!(spawn_daemon(&missing, &log).is_err());
        let mode = |p: &Path| fs::metadata(p).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode(&log), 0o600);
        let fresh = d.join("new").join("daemon.log");
        assert!(spawn_daemon(&missing, &fresh).is_err());
        assert_eq!(mode(&fresh), 0o600);
        assert_eq!(mode(fresh.parent().unwrap()), 0o700);
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn startup_timeout_errors() {
        let d = tmp("timeout");
        let (_socket, port) = reserve_port();
        let err = ensure_port_up(
            port,
            &d.join("daemon.lock"),
            PATIENCE,
            Duration::from_millis(300),
            || Ok(None),
        )
        .unwrap_err();
        assert!(err.to_string().contains("did not open port"));
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn lock_times_out_when_held() {
        let d = tmp("lock");
        let path = d.join("daemon.lock");
        let _held = acquire_lock(&path, Duration::from_secs(1)).unwrap();
        let err = acquire_lock(&path, Duration::from_millis(250)).unwrap_err();
        assert!(err.to_string().contains("Timed out"));
        let _ = fs::remove_dir_all(&d);
    }
}
