use crate::protocol::ImageAttachment;
use anyhow::{Result, anyhow};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

const MAX_IMAGE_BYTES: usize = 15 * 1024 * 1024;

#[derive(Debug, Clone)]
#[allow(dead_code)]
pub enum ClipboardContent {
    Image {
        attachment: ImageAttachment,
        bytes_len: usize,
    },
    Text(String),
}

const IMAGE_MIMES: [(&str, &str); 4] = [
    ("image/png", "png"),
    ("image/jpeg", "jpg"),
    ("image/webp", "webp"),
    ("image/gif", "gif"),
];

/// Clipboard tooling family for the current OS.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Backend {
    /// `pbcopy`/`pbpaste` (macOS). Text only: image paste is unsupported there.
    MacOs,
    /// `powershell.exe` `Get-Clipboard`/`Set-Clipboard` (Windows). Text only.
    Windows,
    /// `wl-clipboard` with an `xclip` fallback.
    Linux,
}

const WINDOWS_READ_SCRIPT: &str = "[Console]::OutputEncoding = (New-Object System.Text.UTF8Encoding $false); $t = Get-Clipboard -Raw; if ($null -ne $t) { [Console]::Out.Write($t) }";
const WINDOWS_WRITE_SCRIPT: &str = "[Console]::InputEncoding = (New-Object System.Text.UTF8Encoding $false); Set-Clipboard -Value ([Console]::In.ReadToEnd())";

fn normalize_windows_clipboard_text(raw: &str) -> String {
    raw.strip_prefix('\u{FEFF}')
        .unwrap_or(raw)
        .replace("\r\n", "\n")
}

fn backend_for(macos: bool, windows: bool) -> Backend {
    if macos {
        Backend::MacOs
    } else if windows {
        Backend::Windows
    } else {
        Backend::Linux
    }
}

fn backend() -> Backend {
    backend_for(cfg!(target_os = "macos"), cfg!(target_os = "windows"))
}

#[cfg(windows)]
fn hide_console_window(cmd: &mut Command) {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    cmd.creation_flags(CREATE_NO_WINDOW);
}

#[cfg(not(windows))]
fn hide_console_window(_cmd: &mut Command) {}

fn windows_command_args(script: &'static str) -> [&'static str; 4] {
    ["-NoProfile", "-NonInteractive", "-Command", script]
}

fn build_windows_read_command() -> Command {
    let mut cmd = Command::new("powershell.exe");
    cmd.args(windows_command_args(WINDOWS_READ_SCRIPT));
    hide_console_window(&mut cmd);
    cmd
}

fn build_windows_write_command() -> Command {
    let mut cmd = Command::new("powershell.exe");
    cmd.args(windows_command_args(WINDOWS_WRITE_SCRIPT))
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    hide_console_window(&mut cmd);
    cmd
}

fn read_windows_text() -> Result<ClipboardContent> {
    let out = build_windows_read_command()
        .output()
        .map_err(|e| anyhow!("powershell.exe unavailable: {e}"))?;
    if !out.status.success() {
        return Err(anyhow!("Get-Clipboard failed ({})", out.status));
    }
    let text = normalize_windows_clipboard_text(&String::from_utf8_lossy(&out.stdout));
    if let Some((attachment, bytes_len)) = try_load_image_from_text(&text) {
        return Ok(ClipboardContent::Image {
            attachment,
            bytes_len,
        });
    }
    if text.is_empty() {
        Err(anyhow!("Clipboard is empty"))
    } else {
        Ok(ClipboardContent::Text(text))
    }
}

fn copy_windows_text(text: &str) -> Result<()> {
    let mut child = build_windows_write_command()
        .spawn()
        .map_err(|e| anyhow!("powershell.exe unavailable: {e}"))?;
    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(text.as_bytes());
    }
    if child.wait().map(|s| s.success()).unwrap_or(false) {
        Ok(())
    } else {
        Err(anyhow!("Set-Clipboard failed"))
    }
}

fn read_mac_text() -> Result<ClipboardContent> {
    let out = Command::new("pbpaste")
        .output()
        .map_err(|e| anyhow!("pbpaste unavailable: {e}"))?;
    if !out.status.success() {
        return Err(anyhow!("pbpaste failed ({})", out.status));
    }
    let text = normalize_windows_clipboard_text(&String::from_utf8_lossy(&out.stdout));
    if let Some((attachment, bytes_len)) = try_load_image_from_text(&text) {
        return Ok(ClipboardContent::Image {
            attachment,
            bytes_len,
        });
    }
    if text.is_empty() {
        Err(anyhow!("Clipboard is empty"))
    } else {
        Ok(ClipboardContent::Text(text))
    }
}

fn copy_mac_text(text: &str) -> Result<()> {
    let mut child = Command::new("pbcopy")
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| anyhow!("pbcopy unavailable: {e}"))?;
    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(text.as_bytes());
    }
    if child.wait().map(|s| s.success()).unwrap_or(false) {
        Ok(())
    } else {
        Err(anyhow!("pbcopy failed"))
    }
}

pub fn read_clipboard(image_index: usize) -> Result<ClipboardContent> {
    match backend() {
        Backend::MacOs => return read_mac_text(),
        Backend::Windows => return read_windows_text(),
        Backend::Linux => {}
    }
    // 1. Try Wayland wl-paste first
    if let Ok(types_out) = Command::new("wl-paste").arg("--list-types").output()
        && types_out.status.success()
    {
        let types = String::from_utf8_lossy(&types_out.stdout);
        for (mime, ext) in IMAGE_MIMES {
            if types.lines().any(|line| line.trim() == mime) {
                let img_out = Command::new("wl-paste")
                    .args(["--no-newline", "--type", mime])
                    .output()?;
                if img_out.status.success() && !img_out.stdout.is_empty() {
                    return build_image_result(
                        format!("clipboard-{image_index}.{ext}"),
                        mime.to_string(),
                        &img_out.stdout,
                    );
                }
            }
        }

        // Check text/uri-list or plain text (e.g. copied file in Dolphin/Nautilus or path)
        if let Ok(txt_out) = Command::new("wl-paste").arg("--no-newline").output()
            && txt_out.status.success()
        {
            let text = String::from_utf8_lossy(&txt_out.stdout).to_string();
            if let Some((attachment, bytes_len)) = try_load_image_from_text(&text) {
                return Ok(ClipboardContent::Image {
                    attachment,
                    bytes_len,
                });
            }
            if !text.is_empty() {
                return Ok(ClipboardContent::Text(text));
            }
        }
        return Err(anyhow!("Clipboard is empty"));
    }

    // 2. Fallback to X11 xclip
    if let Ok(targets_out) = Command::new("xclip")
        .args(["-selection", "clipboard", "-t", "TARGETS", "-o"])
        .output()
        && targets_out.status.success()
    {
        let targets = String::from_utf8_lossy(&targets_out.stdout);
        for (mime, ext) in IMAGE_MIMES {
            if targets.lines().any(|line| line.trim() == mime) {
                let img_out = Command::new("xclip")
                    .args(["-selection", "clipboard", "-t", mime, "-o"])
                    .output()?;
                if img_out.status.success() && !img_out.stdout.is_empty() {
                    return build_image_result(
                        format!("clipboard-{image_index}.{ext}"),
                        mime.to_string(),
                        &img_out.stdout,
                    );
                }
            }
        }
        if let Ok(txt_out) = Command::new("xclip")
            .args(["-selection", "clipboard", "-o"])
            .output()
            && txt_out.status.success()
        {
            let text = String::from_utf8_lossy(&txt_out.stdout).to_string();
            if let Some((attachment, bytes_len)) = try_load_image_from_text(&text) {
                return Ok(ClipboardContent::Image {
                    attachment,
                    bytes_len,
                });
            }
            if !text.is_empty() {
                return Ok(ClipboardContent::Text(text));
            }
        }
        return Err(anyhow!("Clipboard is empty"));
    }

    Err(anyhow!(
        "No clipboard tool found (install wl-clipboard or xclip)"
    ))
}

fn build_image_result(name: String, mime_type: String, bytes: &[u8]) -> Result<ClipboardContent> {
    if bytes.len() > MAX_IMAGE_BYTES {
        return Err(anyhow!(
            "Image too large ({:.1} MB, max 15 MB)",
            bytes.len() as f64 / (1024.0 * 1024.0)
        ));
    }
    Ok(ClipboardContent::Image {
        attachment: ImageAttachment {
            name,
            mime_type,
            data_base64: encode_base64(bytes),
        },
        bytes_len: bytes.len(),
    })
}

/// If pasted text (e.g. drag-and-drop or copied file URI) points to a local image file,
/// read and encode it as an `ImageAttachment`.
pub fn try_load_image_from_text(raw: &str) -> Option<(ImageAttachment, usize)> {
    let first_line = raw.lines().find(|l| !l.trim().is_empty())?.trim();
    let unquoted = first_line.trim_matches('\'').trim_matches('"').trim();

    let path_str = if let Some(rest) = unquoted.strip_prefix("file://") {
        percent_decode(rest)
    } else if let Some(rest) = unquoted.strip_prefix("~/") {
        let home = dirs::home_dir()?;
        home.join(rest).to_string_lossy().to_string()
    } else {
        unquoted.to_string()
    };

    let path = PathBuf::from(&path_str);
    if !path.is_file() {
        return None;
    }
    let mime_type = mime_from_extension(&path)?;
    let bytes = fs::read(&path).ok()?;
    if bytes.is_empty() || bytes.len() > MAX_IMAGE_BYTES {
        return None;
    }
    let name = path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("image.png")
        .to_string();

    Some((
        ImageAttachment {
            name,
            mime_type: mime_type.to_string(),
            data_base64: encode_base64(&bytes),
        },
        bytes.len(),
    ))
}

fn mime_from_extension(path: &Path) -> Option<&'static str> {
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    match ext.as_str() {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "webp" => Some("image/webp"),
        "gif" => Some("image/gif"),
        _ => None,
    }
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && i + 2 < bytes.len()
            && let (Some(hi), Some(lo)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2]))
        {
            out.push((hi << 4) | lo);
            i += 3;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).to_string()
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

pub fn encode_base64(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((n >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((n >> 12) & 0x3f) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((n >> 6) & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[(n & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

pub fn copy_to_clipboard(text: &str) -> Result<()> {
    match backend() {
        Backend::MacOs => return copy_mac_text(text),
        Backend::Windows => return copy_windows_text(text),
        Backend::Linux => {}
    }
    // 1. Wayland wl-copy
    if let Ok(mut child) = Command::new("wl-copy")
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
    {
        if let Some(mut stdin) = child.stdin.take() {
            let _ = stdin.write_all(text.as_bytes());
        }
        if child.wait().map(|s| s.success()).unwrap_or(false) {
            return Ok(());
        }
    }

    // 2. X11 xclip fallback
    if let Ok(mut child) = Command::new("xclip")
        .args(["-selection", "clipboard"])
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
    {
        if let Some(mut stdin) = child.stdin.take() {
            let _ = stdin.write_all(text.as_bytes());
        }
        if child.wait().map(|s| s.success()).unwrap_or(false) {
            return Ok(());
        }
    }

    Err(anyhow!(
        "No clipboard copy tool found (install wl-clipboard or xclip)"
    ))
}

/// Extracts the last fenced code block (```...```) from a markdown message.
pub fn extract_last_code_block(md: &str) -> Option<String> {
    let mut in_block = false;
    let mut current = Vec::new();
    let mut last_block: Option<String> = None;

    for line in md.lines() {
        if line.trim_start().starts_with("```") {
            if !in_block {
                in_block = true;
                current.clear();
            } else {
                in_block = false;
                last_block = Some(current.join("\n"));
            }
        } else if in_block {
            current.push(line);
        }
    }
    if in_block && !current.is_empty() {
        last_block = Some(current.join("\n"));
    }
    last_block
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn encodes_base64_rfc4648() {
        assert_eq!(encode_base64(b""), "");
        assert_eq!(encode_base64(b"f"), "Zg==");
        assert_eq!(encode_base64(b"fo"), "Zm8=");
        assert_eq!(encode_base64(b"foo"), "Zm9v");
        assert_eq!(encode_base64(b"hello world"), "aGVsbG8gd29ybGQ=");
    }

    #[test]
    fn loads_image_from_quoted_and_file_uri_paths() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let path = std::env::temp_dir().join(format!("lazytillr test {nanos}.png"));
        fs::write(&path, b"\x89PNG\r\n\x1a\nfake").unwrap();

        let quoted = format!("'{}'", path.display());
        let (att1, len1) = try_load_image_from_text(&quoted).unwrap();
        assert_eq!(att1.mime_type, "image/png");
        assert_eq!(len1, 12);

        let uri = format!("file://{}", path.display().to_string().replace(' ', "%20"));
        let (att2, _) = try_load_image_from_text(&uri).unwrap();
        assert_eq!(att2.data_base64, att1.data_base64);

        let _ = fs::remove_file(&path);
    }

    #[test]
    fn extracts_last_fenced_code_block() {
        let md = "First:\n```bash\necho 1\n```\nSecond:\n```rust\nfn main() {}\n```\nDone";
        assert_eq!(extract_last_code_block(md).as_deref(), Some("fn main() {}"));
        assert_eq!(extract_last_code_block("no code here"), None);
    }
}

#[cfg(test)]
mod backend_tests {
    use super::*;

    #[test]
    fn backend_selected_by_os() {
        assert_eq!(backend_for(true, false), Backend::MacOs);
        assert_eq!(backend_for(false, true), Backend::Windows);
        assert_eq!(backend_for(false, false), Backend::Linux);
    }

    #[test]
    fn windows_read_command_uses_utf8_powershell_without_interpolation() {
        let cmd = build_windows_read_command();
        assert_eq!(cmd.get_program(), "powershell.exe");
        let args: Vec<_> = cmd.get_args().collect();
        assert_eq!(
            args,
            [
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                WINDOWS_READ_SCRIPT
            ]
        );
        assert!(WINDOWS_READ_SCRIPT.contains("(New-Object System.Text.UTF8Encoding $false)"));
        assert!(WINDOWS_READ_SCRIPT.contains("Get-Clipboard -Raw"));
    }

    #[test]
    fn windows_write_command_reads_utf8_from_stdin() {
        let cmd = build_windows_write_command();
        assert_eq!(cmd.get_program(), "powershell.exe");
        let args: Vec<_> = cmd.get_args().collect();
        assert_eq!(
            args,
            [
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                WINDOWS_WRITE_SCRIPT
            ]
        );
        assert!(WINDOWS_WRITE_SCRIPT.contains("(New-Object System.Text.UTF8Encoding $false)"));
        assert!(WINDOWS_WRITE_SCRIPT.contains("Set-Clipboard -Value ([Console]::In.ReadToEnd())"));
    }

    #[test]
    fn normalizes_windows_clipboard_bom_and_crlf() {
        assert_eq!(
            normalize_windows_clipboard_text("\u{FEFF}line1\r\nline2\nline3\r\n"),
            "line1\nline2\nline3\n"
        );
        assert_eq!(normalize_windows_clipboard_text("\u{FEFF}"), "");
        assert_eq!(normalize_windows_clipboard_text("plain"), "plain");
    }
}
