//! Linux app-menu entry, registered on launch because the shell, npm and brew
//! installers only ship binaries. Everything here is best effort.

use std::ffi::OsString;
use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};

const TEMPLATE: &str = include_str!("../tillr.desktop");
const ICON_PNG: &[u8] = include_bytes!("../assets/tillr-icon-256.png");
const ICON_SVG: &[u8] = include_bytes!("../assets/tillr-icon.svg");
/// SHA-256 of every icon ever installed, current one last. Append the new hash
/// when an icon changes: older ones are how outdated copies are told from
/// icons customised by the user.
const SHIPPED_PNG: &[&str] = &[
    "7b3f7a202a54b7b65b75dba7608d6bfd5f8f08818d7f41b0ad61f5b84b2f547c",
    "effd4f24bd2eac444fc49e7d3f9014e6640f3d232fba4612380ad2666212e9c1",
];
const SHIPPED_SVG: &[&str] = &[
    "f5351e8e949f414d1b4b73bf3dfc99ae60970a0463236972eaab7f0d15eb6576",
    "4f0666a021430fb182b11f2e081f5415643681a3bac494ffbcb3624aa63c352e",
];
const MARKER: &str = "X-Tillr-Generated=true";
const OPT_OUT_ENV: &str = "TILLR_NO_DESKTOP_ENTRY";
const ENTRY: &str = "applications/tillr.desktop";

struct Paths {
    data_home: PathBuf,
    data_dirs: Vec<PathBuf>,
    path_dirs: Vec<PathBuf>,
    exe: PathBuf,
}

/// Registers or refreshes the app-menu entry of the running client.
pub fn register() {
    if cfg!(debug_assertions) || std::env::var_os(OPT_OUT_ENV).is_some_and(|v| !v.is_empty()) {
        return;
    }
    if let Some(paths) = paths_from_env() {
        // A missing menu entry must never affect startup.
        let _ = install(&paths);
    }
}

fn paths_from_env() -> Option<Paths> {
    let absolute = |v: Option<OsString>| v.map(PathBuf::from).filter(|p| p.is_absolute());
    let split = |v: &OsString| -> Vec<PathBuf> {
        std::env::split_paths(v)
            .filter(|p| p.is_absolute())
            .collect()
    };
    let data_home = absolute(std::env::var_os("XDG_DATA_HOME"))
        .or_else(|| absolute(std::env::var_os("HOME")).map(|h| h.join(".local/share")))?;
    let data_dirs = std::env::var_os("XDG_DATA_DIRS")
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| "/usr/local/share:/usr/share".into());
    Some(Paths {
        data_home,
        data_dirs: split(&data_dirs),
        path_dirs: std::env::var_os("PATH")
            .map(|v| split(&v))
            .unwrap_or_default(),
        exe: std::env::current_exe().ok()?,
    })
}

fn install(paths: &Paths) -> io::Result<()> {
    if usable_exe(&paths.exe).is_none() {
        return Ok(());
    }
    let entry = paths.data_home.join(ENTRY);
    let existing = match fs::symlink_metadata(&entry) {
        // Symlinks and other special files belong to someone else.
        Ok(meta) if !meta.is_file() => return Ok(()),
        Ok(_) => {
            let content = fs::read(&entry)?;
            let ours = content
                .split(|&b| b == b'\n')
                .any(|line| line == MARKER.as_bytes());
            if !ours {
                return Ok(());
            }
            Some(content)
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => {
            // Already provided system-wide, e.g. by a distro package.
            if paths.data_dirs.iter().any(|d| d.join(ENTRY).exists()) {
                return Ok(());
            }
            None
        }
        Err(e) => return Err(e),
    };

    let Some(exec) = exec_path(paths, existing.as_deref()) else {
        return Ok(());
    };
    let content = render(&exec);
    let stale = existing.as_deref() != Some(content.as_bytes());

    let icons = paths.data_home.join("icons/hicolor");
    for (path, bytes, shipped) in [
        (icons.join("256x256/apps/tillr.png"), ICON_PNG, SHIPPED_PNG),
        (icons.join("scalable/apps/tillr.svg"), ICON_SVG, SHIPPED_SVG),
    ] {
        let _ = sync_icon(&path, bytes, shipped, stale);
    }
    if stale {
        write_atomic(&entry, content.as_bytes())?;
    }
    Ok(())
}

/// The path as a string, if it is worth writing into a menu entry.
fn usable_exe(exe: &Path) -> Option<&str> {
    let s = exe.to_str()?;
    // The spec forbids '=' in the program path of an Exec line.
    if s.chars().any(|c| c.is_control() || c == '=') || s.ends_with(" (deleted)") {
        return None;
    }
    if exe.components().any(|c| c.as_os_str() == "_npx") {
        return None;
    }
    // target/{release,debug} and target/<triple>/{release,debug}
    let mut dirs = exe.ancestors().skip(1).map(|d| d.file_name());
    let profile = dirs.next().flatten()?;
    if (profile == "release" || profile == "debug")
        && dirs.take(2).flatten().any(|name| name == "target")
    {
        return None;
    }
    Some(s)
}

/// Picks a path that survives upgrades: a `tillr` in `$PATH` pointing at the
/// running binary (e.g. Homebrew's `bin/`), else the one already registered if
/// it still does (menu launches may have a shorter `$PATH`), else the binary.
fn exec_path(paths: &Paths, existing: Option<&[u8]>) -> Option<String> {
    let target = fs::canonicalize(&paths.exe).ok();
    let same = |p: &Path| target.is_some() && fs::canonicalize(p).ok() == target;
    let in_path = paths.path_dirs.iter().map(|d| d.join("tillr"));
    let registered = existing
        .and_then(|c| std::str::from_utf8(c).ok())
        .and_then(|c| c.lines().find_map(|l| l.strip_prefix("TryExec=")))
        .map(|v| PathBuf::from(v.replace("\\\\", "\\")));
    in_path
        .chain(registered)
        .filter(|p| p.is_absolute() && same(p))
        .find_map(|p| usable_exe(&p).map(str::to_owned))
        .or_else(|| usable_exe(&paths.exe).map(str::to_owned))
}

/// Escaping shared by all values of type string.
fn escape_string(value: &str) -> String {
    value.replace('\\', "\\\\")
}

/// A quoted `Exec` argument: quoting rules first, then string escaping; `%` is
/// doubled so it is not read as a field code.
fn quote_exec(path: &str) -> String {
    let mut quoted = String::from("\"");
    for c in path.chars() {
        match c {
            '"' | '`' | '$' | '\\' => quoted.push('\\'),
            '%' => quoted.push('%'),
            _ => {}
        }
        quoted.push(c);
    }
    quoted.push('"');
    escape_string(&quoted)
}

fn render(exe: &str) -> String {
    let mut out = String::new();
    for line in TEMPLATE.lines() {
        if line.starts_with("Exec=") {
            out.push_str(&format!(
                "Exec={}\nTryExec={}\n{MARKER}\n",
                quote_exec(exe),
                escape_string(exe)
            ));
        } else {
            out.push_str(line);
            out.push('\n');
        }
    }
    out
}

/// Creates `path`, or replaces it when it differs and either `overwrite` is set
/// or its content is one of the `shipped` icons, i.e. not customised.
fn sync_icon(path: &Path, bytes: &[u8], shipped: &[&str], overwrite: bool) -> io::Result<()> {
    match fs::symlink_metadata(path) {
        Ok(meta) if !meta.is_file() => Ok(()),
        Ok(_) => {
            let current = fs::read(path)?;
            if current != bytes && (overwrite || shipped.contains(&sha256(&current).as_str())) {
                write_atomic(path, bytes)?;
            }
            Ok(())
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => write_atomic(path, bytes),
        Err(e) => Err(e),
    }
}

fn sha256(bytes: &[u8]) -> String {
    ring::digest::digest(&ring::digest::SHA256, bytes)
        .as_ref()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

fn write_atomic(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let (Some(dir), Some(name)) = (path.parent(), path.file_name()) else {
        return Err(io::ErrorKind::InvalidInput.into());
    };
    fs::create_dir_all(dir)?;
    let tmp = dir.join(format!(
        ".{}.{}.tmp",
        name.to_string_lossy(),
        std::process::id()
    ));
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&tmp)?;
    let result = file.write_all(bytes).and_then(|()| fs::rename(&tmp, path));
    if result.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;

    struct Fixture {
        root: PathBuf,
        paths: Paths,
    }

    impl Fixture {
        fn new(name: &str) -> Self {
            let root = std::env::temp_dir()
                .join(format!("tillr-desktop-entry-{name}-{}", std::process::id()));
            let _ = fs::remove_dir_all(&root);
            let exe = root.join("opt/tillr");
            touch(&exe, b"bin");
            let paths = Paths {
                data_home: root.join("home"),
                data_dirs: vec![root.join("system")],
                path_dirs: Vec::new(),
                exe,
            };
            Self { root, paths }
        }

        fn entry(&self) -> PathBuf {
            self.paths.data_home.join(ENTRY)
        }

        fn png(&self) -> PathBuf {
            self.paths
                .data_home
                .join("icons/hicolor/256x256/apps/tillr.png")
        }

        fn svg(&self) -> PathBuf {
            self.paths
                .data_home
                .join("icons/hicolor/scalable/apps/tillr.svg")
        }

        fn run(&self) {
            install(&self.paths).unwrap();
        }

        fn text(&self) -> String {
            fs::read_to_string(self.entry()).unwrap()
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.root);
        }
    }

    fn touch(path: &Path, bytes: &[u8]) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, bytes).unwrap();
    }

    fn exec_line(exe: &Path) -> String {
        format!("\nExec=\"{}\"\n", exe.display())
    }

    #[test]
    fn creates_entry_and_icons_on_first_run() {
        let f = Fixture::new("create");
        f.run();
        let text = f.text();
        assert!(text.starts_with("[Desktop Entry]\n"));
        assert!(text.contains(&exec_line(&f.paths.exe)));
        assert!(text.contains(&format!("\nTryExec={}\n", f.paths.exe.display())));
        assert!(text.contains("\nX-Tillr-Generated=true\n"));
        assert_eq!(fs::read(f.png()).unwrap(), ICON_PNG);
        assert_eq!(fs::read(f.svg()).unwrap(), ICON_SVG);
    }

    #[test]
    fn second_run_rewrites_nothing() {
        use std::os::unix::fs::MetadataExt;
        let f = Fixture::new("idempotent");
        f.run();
        let inode = fs::metadata(f.entry()).unwrap().ino();
        touch(&f.png(), b"custom");
        f.run();
        assert_eq!(fs::metadata(f.entry()).unwrap().ino(), inode);
        assert_eq!(fs::read(f.png()).unwrap(), b"custom");
        let apps = fs::read_dir(f.entry().parent().unwrap()).unwrap();
        assert_eq!(apps.count(), 1);
    }

    #[test]
    fn previously_shipped_icons_are_refreshed() {
        let f = Fixture::new("outdated");
        f.run();
        touch(
            &f.png(),
            include_bytes!("../tests/fixtures/tillr-icon-256-v0.3.0.png"),
        );
        touch(
            &f.svg(),
            include_bytes!("../tests/fixtures/tillr-icon-v0.3.0.svg"),
        );
        f.run();
        assert_eq!(fs::read(f.png()).unwrap(), ICON_PNG);
        assert_eq!(fs::read(f.svg()).unwrap(), ICON_SVG);
    }

    #[test]
    fn customised_icons_are_untouched() {
        let f = Fixture::new("customised");
        f.run();
        touch(&f.png(), b"custom png");
        touch(&f.svg(), b"custom svg");
        f.run();
        assert_eq!(fs::read(f.png()).unwrap(), b"custom png");
        assert_eq!(fs::read(f.svg()).unwrap(), b"custom svg");
    }

    #[test]
    fn bundled_icons_are_listed_as_shipped() {
        let hint = "icon changed: append its SHA-256 to the SHIPPED_* list";
        assert_eq!(
            SHIPPED_PNG.last(),
            Some(&sha256(ICON_PNG).as_str()),
            "{hint}"
        );
        assert_eq!(
            SHIPPED_SVG.last(),
            Some(&sha256(ICON_SVG).as_str()),
            "{hint}"
        );
    }

    #[test]
    fn unmarked_user_entry_is_untouched() {
        let f = Fixture::new("unmarked");
        touch(&f.entry(), b"[Desktop Entry]\nExec=mine\n");
        f.run();
        assert_eq!(f.text(), "[Desktop Entry]\nExec=mine\n");
        assert!(!f.png().exists());
    }

    #[test]
    fn system_entry_prevents_creation() {
        let f = Fixture::new("system");
        touch(&f.root.join("system").join(ENTRY), b"packaged");
        f.run();
        assert!(!f.entry().exists());
        assert!(!f.png().exists());
    }

    #[test]
    fn marked_entry_follows_a_moved_binary() {
        let mut f = Fixture::new("moved");
        f.run();
        touch(&f.png(), b"old icon");
        f.paths.exe = f.root.join("new/tillr");
        touch(&f.paths.exe, b"bin");
        f.run();
        assert!(f.text().contains(&exec_line(&f.paths.exe)));
        assert_eq!(fs::read(f.png()).unwrap(), ICON_PNG);
    }

    #[test]
    fn symlinks_are_not_written_through() {
        let f = Fixture::new("symlink");
        let other = f.root.join("other");
        let content = format!("{MARKER}\n");
        touch(&other, content.as_bytes());
        fs::create_dir_all(f.entry().parent().unwrap()).unwrap();
        symlink(&other, f.entry()).unwrap();
        f.run();
        assert!(fs::symlink_metadata(f.entry()).unwrap().is_symlink());
        assert_eq!(fs::read_to_string(&other).unwrap(), content);

        fs::remove_file(f.entry()).unwrap();
        fs::create_dir_all(f.png().parent().unwrap()).unwrap();
        symlink(&other, f.png()).unwrap();
        f.run();
        assert!(f.entry().is_file());
        assert!(fs::symlink_metadata(f.png()).unwrap().is_symlink());
        assert_eq!(fs::read_to_string(&other).unwrap(), content);
    }

    #[test]
    fn transient_binaries_are_skipped() {
        let mut f = Fixture::new("skipped");
        for exe in [
            "npm/_npx/abc/tillr",
            "repo/target/release/tillr",
            "repo/target/debug/tillr",
            "repo/target/x86_64-unknown-linux-gnu/release/tillr",
            "opt/tillr (deleted)",
            "opt/til\nlr",
        ] {
            f.paths.exe = f.root.join(exe);
            f.run();
            assert!(!f.entry().exists(), "{exe}");
        }
    }

    #[test]
    fn path_symlink_is_preferred_and_kept() {
        let mut f = Fixture::new("path");
        let bin = f.root.join("bin");
        fs::create_dir_all(&bin).unwrap();
        let link = bin.join("tillr");
        symlink(&f.paths.exe, &link).unwrap();
        // An unrelated `tillr` earlier in PATH must not win.
        touch(&f.root.join("shim/tillr"), b"shim");
        f.paths.path_dirs = vec![f.root.join("shim"), bin];
        f.run();
        assert!(f.text().contains(&exec_line(&link)));
        // A later launch with a shorter PATH keeps the stable path.
        f.paths.path_dirs.clear();
        f.run();
        assert!(f.text().contains(&exec_line(&link)));
    }

    #[test]
    fn escapes_exec_and_try_exec() {
        let path = r#"/a b/"q"/\/$/`/%/tillr"#;
        assert_eq!(quote_exec(path), r#""/a b/\\"q\\"/\\\\/\\$/\\`/%%/tillr""#);
        assert_eq!(escape_string(path), r#"/a b/"q"/\\/$/`/%/tillr"#);
    }
}
