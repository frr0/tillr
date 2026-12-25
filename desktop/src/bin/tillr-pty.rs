//! `tillr-pty`: PTY helper used by the daemon's remote terminals on platforms without a Python
//! `openpty` (Windows/ConPTY), usable on any platform.
//!
//! Usage: `tillr-pty --cols N --rows N [--cwd DIR] -- <program> [args...]`
//!
//! PTY output is copied raw to stdout. Stdin carries frames: 1 type byte, a big-endian u32 payload
//! length, then the payload. `D` writes the payload to the PTY; `R` resizes (u16 BE rows, u16 BE
//! cols). On stdin EOF the child is killed. The exit code is the child's.

use portable_pty::{CommandBuilder, PtySize, native_pty_system};
use std::io::{Read, Write};
use std::sync::mpsc;
use std::time::Duration;

const MAX_FRAME: usize = 1 << 20;

#[derive(Debug, PartialEq, Eq)]
enum Frame {
    Data(Vec<u8>),
    Resize { rows: u16, cols: u16 },
    Unknown,
}

/// Reads one frame; `Ok(None)` on EOF while reading the header (clean or partial: either way the
/// peer is gone). A truncated payload is an error.
fn read_frame<R: Read>(r: &mut R) -> std::io::Result<Option<Frame>> {
    let mut head = [0u8; 5];
    match r.read_exact(&mut head) {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(e) => return Err(e),
    }
    let len = u32::from_be_bytes([head[1], head[2], head[3], head[4]]) as usize;
    if len > MAX_FRAME {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "frame too large",
        ));
    }
    let mut payload = vec![0u8; len];
    r.read_exact(&mut payload)?;
    Ok(Some(match head[0] {
        b'D' => Frame::Data(payload),
        b'R' if len == 4 => Frame::Resize {
            rows: u16::from_be_bytes([payload[0], payload[1]]),
            cols: u16::from_be_bytes([payload[2], payload[3]]),
        },
        _ => Frame::Unknown,
    }))
}

struct Args {
    cols: u16,
    rows: u16,
    cwd: Option<String>,
    command: Vec<String>,
}

fn parse_args(argv: &[String]) -> Result<Args, String> {
    let (mut cols, mut rows, mut cwd) = (80u16, 24u16, None);
    let mut i = 0;
    while i < argv.len() {
        let flag = argv[i].as_str();
        if flag == "--" {
            let command = argv[i + 1..].to_vec();
            if command.is_empty() {
                return Err("missing command after --".into());
            }
            return Ok(Args {
                cols,
                rows,
                cwd,
                command,
            });
        }
        let val = argv
            .get(i + 1)
            .ok_or_else(|| format!("{flag} needs a value"))?;
        match flag {
            "--cols" => cols = val.parse().map_err(|_| "invalid --cols")?,
            "--rows" => rows = val.parse().map_err(|_| "invalid --rows")?,
            "--cwd" => cwd = Some(val.clone()),
            _ => return Err(format!("unknown option {flag}")),
        }
        i += 2;
    }
    Err("usage: tillr-pty --cols N --rows N [--cwd DIR] -- <program> [args...]".into())
}

fn size(rows: u16, cols: u16) -> PtySize {
    PtySize {
        rows: rows.max(1),
        cols: cols.max(1),
        pixel_width: 0,
        pixel_height: 0,
    }
}

fn run() -> Result<i32, Box<dyn std::error::Error>> {
    let argv: Vec<String> = std::env::args().skip(1).collect();
    let args = parse_args(&argv)?;
    let pair = native_pty_system().openpty(size(args.rows, args.cols))?;
    let mut cmd = CommandBuilder::new(&args.command[0]);
    cmd.args(&args.command[1..]);
    if let Some(cwd) = &args.cwd {
        cmd.cwd(cwd);
    }
    let mut child = pair.slave.spawn_command(cmd)?;
    drop(pair.slave);
    let mut reader = pair.master.try_clone_reader()?;
    let mut writer = pair.master.take_writer()?;
    let mut killer = child.clone_killer();
    let master = pair.master;

    let (done_tx, done_rx) = mpsc::channel::<()>();
    std::thread::spawn(move || {
        let mut out = std::io::stdout().lock();
        let mut buf = [0u8; 16384];
        loop {
            match reader.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    if out.write_all(&buf[..n]).is_err() || out.flush().is_err() {
                        break;
                    }
                }
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(_) => break,
            }
        }
        let _ = done_tx.send(());
    });

    std::thread::spawn(move || {
        let mut stdin = std::io::stdin().lock();
        while let Ok(Some(frame)) = read_frame(&mut stdin) {
            match frame {
                Frame::Data(d) => {
                    if writer.write_all(&d).is_err() || writer.flush().is_err() {
                        break;
                    }
                }
                Frame::Resize { rows, cols } => {
                    let _ = master.resize(size(rows, cols));
                }
                Frame::Unknown => {}
            }
        }
        let _ = killer.kill();
    });

    let status = child.wait()?;
    // Let the reader drain what the child printed last; ConPTY may not signal EOF on its own.
    let _ = done_rx.recv_timeout(Duration::from_millis(500));
    Ok(status.exit_code().min(255) as i32)
}

fn main() {
    match run() {
        Ok(code) => std::process::exit(code),
        Err(e) => {
            eprintln!("tillr-pty: {e}");
            std::process::exit(127);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn frame(t: u8, payload: &[u8]) -> Vec<u8> {
        let mut v = vec![t];
        v.extend((payload.len() as u32).to_be_bytes());
        v.extend(payload);
        v
    }

    #[test]
    fn parses_data_resize_and_eof() {
        let mut bytes = frame(b'D', b"ls\r");
        bytes.extend(frame(b'R', &[0, 30, 0, 100]));
        bytes.extend(frame(b'X', b"?"));
        let mut r = &bytes[..];
        assert_eq!(
            read_frame(&mut r).unwrap(),
            Some(Frame::Data(b"ls\r".to_vec()))
        );
        assert_eq!(
            read_frame(&mut r).unwrap(),
            Some(Frame::Resize {
                rows: 30,
                cols: 100
            })
        );
        assert_eq!(read_frame(&mut r).unwrap(), Some(Frame::Unknown));
        assert_eq!(read_frame(&mut r).unwrap(), None);
    }

    #[test]
    fn rejects_oversized_and_truncated_frames() {
        let mut big = vec![b'D'];
        big.extend(u32::MAX.to_be_bytes());
        assert!(read_frame(&mut &big[..]).is_err());
        let mut short = frame(b'D', b"abcd");
        short.truncate(7);
        assert!(read_frame(&mut &short[..]).is_err());
    }

    #[test]
    fn parses_args() {
        let a = |s: &[&str]| parse_args(&s.iter().map(|x| x.to_string()).collect::<Vec<_>>());
        let ok = a(&[
            "--cols", "90", "--rows", "30", "--cwd", "/tmp", "--", "sh", "-i",
        ])
        .unwrap();
        assert_eq!(
            (ok.cols, ok.rows, ok.cwd.as_deref()),
            (90, 30, Some("/tmp"))
        );
        assert_eq!(ok.command, ["sh", "-i"]);
        assert!(a(&["--cols", "x", "--", "sh"]).is_err());
        assert!(a(&["--cols", "80"]).is_err());
        assert!(a(&["--"]).is_err());
    }
}
