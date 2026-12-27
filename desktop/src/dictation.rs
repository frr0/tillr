//! Voice dictation: microphone capture through an external recorder and the
//! state machine around transcription. Audio is kept in memory only.

use crate::client::{BrowseError, DaemonClient};
use crate::protocol::{TranscriptionInfo, TranscriptionState, UpdateTranscriptionConfigRequest};
use crate::state::{AppAction, TillrApp};
use std::collections::VecDeque;
use std::ffi::OsStr;
use std::io::Read;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

pub const SUPPORTED: bool = cfg!(target_os = "linux");
pub const SAMPLE_RATE: u32 = 16_000;
const BYTES_PER_SEC: usize = SAMPLE_RATE as usize * 2;
/// One level bar per 100 ms of audio.
const LEVEL_WINDOW_BYTES: usize = BYTES_PER_SEC / 10;
pub const LEVEL_BARS: usize = 5;
/// Recording kept going after Stop so the recorder can flush the last word.
// Longer under test so a loaded machine cannot miss the late chunk.
const TAIL: Duration = Duration::from_millis(if cfg!(test) { 1500 } else { 200 });
const MAX_CLIP_SEC: u64 = 600;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RecorderCommand {
    pub program: PathBuf,
    pub args: Vec<String>,
}

/// Every recorder writes raw 16 kHz mono s16le to stdout.
const RECORDERS: [(&str, &[&str]); 3] = [
    (
        "pw-record",
        &["--raw", "--rate=16000", "--channels=1", "--format=s16", "-"],
    ),
    (
        "parecord",
        &[
            "--raw",
            "--rate=16000",
            "--format=s16le",
            "--channels=1",
            "--latency-msec=100",
        ],
    ),
    (
        "arecord",
        &["-q", "-t", "raw", "-f", "S16_LE", "-r", "16000", "-c", "1"],
    ),
];

/// First installed recorder on the given `PATH`, in order of preference.
pub fn select_recorder(path: Option<&OsStr>) -> Option<RecorderCommand> {
    let dirs: Vec<PathBuf> = std::env::split_paths(path?).collect();
    RECORDERS.iter().find_map(|(name, args)| {
        let program = dirs
            .iter()
            .map(|d| d.join(name))
            .find(|p| is_executable(p))?;
        Some(RecorderCommand {
            program,
            args: args.iter().map(|a| a.to_string()).collect(),
        })
    })
}

fn is_executable(path: &std::path::Path) -> bool {
    let Ok(meta) = path.metadata() else {
        return false;
    };
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.is_file() && meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    meta.is_file()
}

/// Wraps raw 16 kHz mono s16le samples in a WAV container.
pub fn wav_bytes(pcm: &[u8]) -> Vec<u8> {
    let data_len = (pcm.len() & !1) as u32;
    let mut out = Vec::with_capacity(44 + data_len as usize);
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&(36 + data_len).to_le_bytes());
    out.extend_from_slice(b"WAVEfmt ");
    out.extend_from_slice(&16u32.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes()); // PCM
    out.extend_from_slice(&1u16.to_le_bytes()); // mono
    out.extend_from_slice(&SAMPLE_RATE.to_le_bytes());
    out.extend_from_slice(&(BYTES_PER_SEC as u32).to_le_bytes());
    out.extend_from_slice(&2u16.to_le_bytes()); // block align
    out.extend_from_slice(&16u16.to_le_bytes()); // bits per sample
    out.extend_from_slice(b"data");
    out.extend_from_slice(&data_len.to_le_bytes());
    out.extend_from_slice(&pcm[..data_len as usize]);
    out
}

/// Inserts `insert` at the char index `cursor`, adding spaces only where words
/// would otherwise touch. Returns the new text and the caret after the insert.
pub fn insert_at_caret(text: &str, cursor: usize, insert: &str) -> (String, usize) {
    let insert = insert.trim();
    let at = text
        .char_indices()
        .nth(cursor)
        .map_or(text.len(), |(i, _)| i);
    let (before, after) = text.split_at(at);
    if insert.is_empty() {
        return (text.to_string(), before.chars().count());
    }
    let closing = |c: char| ",.;:!?)]}".contains(c);
    let lead = before
        .chars()
        .next_back()
        .is_some_and(|c| !c.is_whitespace() && !"([{".contains(c))
        && !insert.starts_with(closing);
    let trail = after
        .chars()
        .next()
        .is_some_and(|c| !c.is_whitespace() && !closing(c));
    let mut out = String::with_capacity(text.len() + insert.len() + 2);
    out.push_str(before);
    if lead {
        out.push(' ');
    }
    out.push_str(insert);
    let caret = out.chars().count();
    if trail {
        out.push(' ');
    }
    out.push_str(after);
    (out, caret)
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Why the reader stopped on its own.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CaptureEnd {
    /// The longest accepted clip was recorded.
    Full,
    /// The recorder closed its output: no microphone or no permission.
    Exited,
}

#[derive(Default)]
struct Shared {
    pcm: Vec<u8>,
    levels: VecDeque<f32>,
    end: Option<CaptureEnd>,
    stopped: bool,
}

fn kill_and_reap(child: &Mutex<Option<Child>>) {
    if let Some(mut child) = lock(child).take() {
        let _ = child.kill();
        let _ = child.wait();
    }
}

/// Kills and reaps the recorder when dropped.
pub struct KillGuard(Arc<Mutex<Option<Child>>>);

impl Drop for KillGuard {
    fn drop(&mut self) {
        kill_and_reap(&self.0);
    }
}

/// A running recorder. Dropping it kills and reaps the process.
pub struct Capture {
    child: Arc<Mutex<Option<Child>>>,
    shared: Arc<Mutex<Shared>>,
    pub started: Instant,
}

impl Capture {
    pub fn start(
        cmd: &RecorderCommand,
        max_bytes: usize,
        on_data: impl Fn() + Send + 'static,
    ) -> std::io::Result<Self> {
        let mut child = Command::new(&cmd.program)
            .args(&cmd.args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()?;
        let stdout = child.stdout.take();
        let capture = Self {
            child: Arc::new(Mutex::new(Some(child))),
            shared: Arc::new(Mutex::new(Shared::default())),
            started: Instant::now(),
        };
        let Some(mut stdout) = stdout else {
            return Err(std::io::Error::other("recorder has no output"));
        };
        let (child, shared) = (capture.child.clone(), capture.shared.clone());
        std::thread::Builder::new()
            .name("dictation-capture".into())
            .spawn(move || {
                let mut buf = [0u8; 4096];
                let mut measured = 0;
                loop {
                    let n = match stdout.read(&mut buf) {
                        Ok(n) => n,
                        Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                        Err(_) => 0,
                    };
                    let full = {
                        let mut s = lock(&shared);
                        if s.stopped {
                            break;
                        }
                        if n == 0 {
                            s.end = Some(CaptureEnd::Exited);
                            break;
                        }
                        let room = max_bytes.saturating_sub(s.pcm.len());
                        s.pcm.extend_from_slice(&buf[..n.min(room)]);
                        while s.pcm.len() - measured >= LEVEL_WINDOW_BYTES {
                            let level = level_of(&s.pcm[measured..measured + LEVEL_WINDOW_BYTES]);
                            measured += LEVEL_WINDOW_BYTES;
                            s.levels.push_back(level);
                            if s.levels.len() > LEVEL_BARS {
                                s.levels.pop_front();
                            }
                        }
                        if s.pcm.len() >= max_bytes {
                            s.end = Some(CaptureEnd::Full);
                        }
                        s.end == Some(CaptureEnd::Full)
                    };
                    on_data();
                    if full {
                        break;
                    }
                }
                kill_and_reap(&child);
                on_data();
            })?;
        Ok(capture)
    }

    pub fn end(&self) -> Option<CaptureEnd> {
        lock(&self.shared).end
    }

    pub fn levels(&self) -> Vec<f32> {
        lock(&self.shared).levels.iter().copied().collect()
    }

    pub fn kill_guard(&self) -> KillGuard {
        KillGuard(self.child.clone())
    }

    /// Stops the recorder and returns what it captured.
    pub fn finish(self) -> Vec<u8> {
        let pcm = {
            let mut s = lock(&self.shared);
            s.stopped = true;
            std::mem::take(&mut s.pcm)
        };
        kill_and_reap(&self.child);
        pcm
    }

    #[cfg(test)]
    pub fn pid(&self) -> Option<u32> {
        lock(&self.child).as_ref().map(Child::id)
    }

    #[cfg(test)]
    pub fn captured(&self) -> usize {
        lock(&self.shared).pcm.len()
    }
}

impl Drop for Capture {
    fn drop(&mut self) {
        lock(&self.shared).stopped = true;
        kill_and_reap(&self.child);
    }
}

/// RMS of s16le samples mapped to 0..=1, with a square root so speech is visible.
fn level_of(pcm: &[u8]) -> f32 {
    let (mut sum, mut n) = (0.0_f64, 0u32);
    for s in pcm.as_chunks::<2>().0 {
        let v = f64::from(i16::from_le_bytes(*s)) / 32768.0;
        sum += v * v;
        n += 1;
    }
    if n == 0 {
        return 0.0;
    }
    ((sum / f64::from(n)).sqrt().sqrt() as f32).min(1.0)
}

/// What the draft belongs to; a change means the user left the chat or project.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ContextKey {
    daemon: String,
    open_req_id: u64,
    session_id: Option<String>,
    cwd: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StopReason {
    Manual,
    MaxDuration,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PendingTranscript {
    pub text: String,
    pub auto_send: bool,
    pub stop_reason: StopReason,
}

pub enum Phase {
    Idle,
    /// Asking the daemon whether transcription is ready.
    Checking,
    Recording {
        capture: Capture,
        max: Duration,
        auto_send: bool,
    },
    Transcribing {
        task: tokio::task::JoinHandle<()>,
        /// Lets Cancel kill a recorder still flushing, without waiting for the task.
        _recorder: KillGuard,
        auto_send: bool,
        stop_reason: StopReason,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Notice {
    pub text: String,
    pub open_settings: bool,
}

/// State of the settings card.
#[derive(Default)]
pub struct DictationSettings {
    pub info: Option<TranscriptionInfo>,
    pub error: Option<String>,
    pub loading: bool,
    /// A change (config, download, removal) is in flight.
    pub saving: bool,
    pub req_id: u64,
    pub last_fetch: Option<Instant>,
}

pub struct Dictation {
    pub phase: Phase,
    /// Bumped on every start and cancel so late results are ignored.
    pub id: u64,
    pub key: Option<ContextKey>,
    /// Transcribed text waiting to be sent or inserted at the caret.
    pub pending: Option<PendingTranscript>,
    pub notice: Option<Notice>,
    pub settings: DictationSettings,
    /// Replaces the `PATH` lookup (tests).
    pub recorder_override: Option<RecorderCommand>,
}

impl Default for Dictation {
    fn default() -> Self {
        Self {
            phase: Phase::Idle,
            id: 0,
            key: None,
            pending: None,
            notice: None,
            settings: DictationSettings::default(),
            recorder_override: None,
        }
    }
}

impl Dictation {
    /// Recording or transcribing: the prompt is replaced and nothing can be sent.
    pub fn is_active(&self) -> bool {
        matches!(
            self.phase,
            Phase::Recording { .. } | Phase::Transcribing { .. }
        )
    }

    pub fn recording_auto_send(&self) -> bool {
        matches!(
            self.phase,
            Phase::Recording {
                auto_send: true,
                ..
            }
        )
    }

    pub fn cancel(&mut self) {
        self.id = self.id.wrapping_add(1);
        self.pending = None;
        if let Phase::Transcribing { task, .. } = std::mem::replace(&mut self.phase, Phase::Idle) {
            // Dropping the request closes the connection, which stops the daemon.
            task.abort();
        }
    }

    pub fn reset_for_connection(&mut self) {
        self.cancel();
        self.notice = None;
        let req_id = self.settings.req_id.wrapping_add(1);
        self.settings = DictationSettings {
            req_id,
            ..Default::default()
        };
    }
}

#[derive(Debug)]
pub enum DictationEvent {
    Checked(u64, Result<TranscriptionInfo, BrowseError>),
    Transcribed(u64, Result<String, BrowseError>),
    NoAudio(u64),
    Settings(u64, Result<TranscriptionInfo, BrowseError>),
}

pub fn error_message(e: &BrowseError) -> String {
    if e.status == Some(404) {
        "Update the tillr daemon to use voice dictation.".to_string()
    } else {
        e.message.clone()
    }
}

fn not_ready_message(state: TranscriptionState) -> &'static str {
    match state {
        TranscriptionState::Unsupported => {
            "Voice dictation is not supported on the daemon's platform. See Settings › Voice dictation."
        }
        TranscriptionState::Downloading => {
            "Voice dictation is still downloading. Check Settings › Voice dictation."
        }
        _ => "Voice dictation is not set up yet. Download it in Settings › Voice dictation.",
    }
}

const NO_RECORDER: &str = "No audio recorder found. Install pw-record (PipeWire), parecord (PulseAudio) or arecord (ALSA).";

impl TillrApp {
    pub fn dictation_context(&self) -> ContextKey {
        ContextKey {
            daemon: self.client.base_url().to_string(),
            open_req_id: self.open_req_id,
            session_id: self.active_session.as_ref().map(|s| s.session_id.clone()),
            cwd: self.active_cwd(),
        }
    }

    fn recorder(&self) -> Option<RecorderCommand> {
        self.dictation
            .recorder_override
            .clone()
            .or_else(|| select_recorder(std::env::var_os("PATH").as_deref()))
    }

    fn dictation_fail(&mut self, text: impl Into<String>, open_settings: bool) {
        self.dictation.cancel();
        self.dictation.notice = Some(Notice {
            text: text.into(),
            open_settings,
        });
    }

    pub fn start_dictation(&mut self) {
        if !matches!(self.dictation.phase, Phase::Idle) {
            return;
        }
        self.dictation.cancel();
        self.dictation.notice = None;
        self.dictation.key = Some(self.dictation_context());
        if self.recorder().is_none() {
            self.dictation_fail(NO_RECORDER, false);
            return;
        }
        self.dictation.phase = Phase::Checking;
        let id = self.dictation.id;
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        let repaint = self.repaint_ctx.clone();
        self.rt.spawn(async move {
            let res = client.get_transcription().await;
            Self::send_action(
                &tx,
                &repaint,
                AppAction::Dictation(DictationEvent::Checked(id, res)),
            );
        });
    }

    fn start_capture(&mut self, max_sec: u64, auto_send: bool) {
        let Some(cmd) = self.recorder() else {
            self.dictation_fail(NO_RECORDER, false);
            return;
        };
        let max_sec = max_sec.clamp(1, MAX_CLIP_SEC);
        let max_bytes = max_sec as usize * BYTES_PER_SEC;
        let repaint = self.repaint_ctx.clone();
        let on_data = move || {
            if let Some(ctx) = &repaint {
                ctx.request_repaint();
            }
        };
        match Capture::start(&cmd, max_bytes, on_data) {
            Ok(capture) => {
                self.dictation.phase = Phase::Recording {
                    capture,
                    max: Duration::from_secs(max_sec),
                    auto_send,
                };
            }
            Err(e) => self.dictation_fail(format!("Could not start the recorder: {e}"), false),
        }
    }

    /// Stops recording and sends the clip for transcription.
    pub fn stop_dictation(&mut self) {
        self.stop_dictation_with_reason(StopReason::Manual);
    }

    /// Stops recording with an explicit reason so max-duration stops stay in the draft.
    pub fn stop_dictation_with_reason(&mut self, stop_reason: StopReason) {
        if !matches!(self.dictation.phase, Phase::Recording { .. }) {
            return;
        }
        let Phase::Recording {
            capture, auto_send, ..
        } = std::mem::replace(&mut self.dictation.phase, Phase::Idle)
        else {
            return;
        };
        let recorder = capture.kill_guard();
        let id = self.dictation.id;
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        let repaint = self.repaint_ctx.clone();
        let task = self.rt.spawn(async move {
            if capture.end().is_none() {
                tokio::time::sleep(TAIL).await;
            }
            let pcm = capture.finish();
            let event = if pcm.len() < 2 {
                DictationEvent::NoAudio(id)
            } else {
                let res = client.transcribe(wav_bytes(&pcm)).await.map(|r| r.text);
                DictationEvent::Transcribed(id, res)
            };
            Self::send_action(&tx, &repaint, AppAction::Dictation(event));
        });
        self.dictation.phase = Phase::Transcribing {
            task,
            _recorder: recorder,
            auto_send,
            stop_reason,
        };
    }

    pub fn handle_dictation_event(&mut self, event: DictationEvent) {
        match event {
            DictationEvent::Checked(id, res) => {
                if id != self.dictation.id || !matches!(self.dictation.phase, Phase::Checking) {
                    return;
                }
                if self.dictation.key.as_ref() != Some(&self.dictation_context()) {
                    self.dictation.cancel();
                    return;
                }
                self.dictation.phase = Phase::Idle;
                match res {
                    Ok(info) if info.state == TranscriptionState::Ready => {
                        let max_sec = info.max_duration_sec;
                        let auto_send = info.auto_send;
                        if !self.dictation.settings.saving {
                            self.dictation.settings.info = Some(info);
                        }
                        self.start_capture(max_sec, auto_send);
                    }
                    Ok(info) => {
                        let msg = not_ready_message(info.state);
                        if !self.dictation.settings.saving {
                            self.dictation.settings.info = Some(info);
                        }
                        self.dictation_fail(msg, true);
                    }
                    Err(e) => self.dictation_fail(error_message(&e), false),
                }
            }
            DictationEvent::Transcribed(id, res) => {
                if id != self.dictation.id
                    || !matches!(self.dictation.phase, Phase::Transcribing { .. })
                {
                    return;
                }
                let Phase::Transcribing {
                    auto_send,
                    stop_reason,
                    ..
                } = std::mem::replace(&mut self.dictation.phase, Phase::Idle)
                else {
                    return;
                };
                match res {
                    Ok(text) if text.trim().is_empty() => {
                        self.dictation_fail("No speech was recognized.", false);
                    }
                    Ok(text) => {
                        self.dictation.pending = Some(PendingTranscript {
                            text,
                            auto_send,
                            stop_reason,
                        });
                    }
                    Err(e) => self.dictation_fail(
                        format!("Transcription failed: {}", error_message(&e)),
                        false,
                    ),
                }
            }
            DictationEvent::NoAudio(id) => {
                if id == self.dictation.id {
                    self.dictation_fail("No audio was captured. Check your microphone.", false);
                }
            }
            DictationEvent::Settings(req_id, res) => {
                let settings = &mut self.dictation.settings;
                if req_id != settings.req_id {
                    return;
                }
                settings.loading = false;
                settings.saving = false;
                match res {
                    Ok(info) => {
                        settings.info = Some(info);
                        settings.error = None;
                    }
                    Err(e) => settings.error = Some(error_message(&e)),
                }
            }
        }
    }

    /// Per-frame upkeep: leaving the chat cancels, recorder end and time limit.
    pub fn dictation_tick(&mut self, minimized: bool) {
        if self.dictation.key.is_some()
            && self.dictation.key.as_ref() != Some(&self.dictation_context())
        {
            self.dictation.cancel();
            self.dictation.notice = None;
            self.dictation.key = None;
            return;
        }
        if minimized
            && matches!(
                self.dictation.phase,
                Phase::Checking | Phase::Recording { .. }
            )
        {
            self.dictation.cancel();
            return;
        }
        let Phase::Recording { capture, max, .. } = &self.dictation.phase else {
            return;
        };
        match capture.end() {
            Some(CaptureEnd::Exited) => self.dictation_fail(
                "The recorder stopped unexpectedly. Check that a microphone is connected and that recording is allowed.",
                false,
            ),
            Some(CaptureEnd::Full) => self.stop_dictation_with_reason(StopReason::MaxDuration),
            None if capture.started.elapsed() >= *max => {
                self.stop_dictation_with_reason(StopReason::MaxDuration)
            }
            None => {}
        }
    }

    fn dictation_settings_request<F, Fut>(&mut self, change: bool, call: F)
    where
        F: FnOnce(DaemonClient) -> Fut,
        Fut: Future<Output = Result<TranscriptionInfo, BrowseError>> + Send + 'static,
    {
        let settings = &mut self.dictation.settings;
        settings.req_id = settings.req_id.wrapping_add(1);
        settings.loading = !change;
        settings.saving = change;
        settings.last_fetch = Some(Instant::now());
        if change {
            settings.error = None;
        }
        let req_id = settings.req_id;
        let request = call(self.client.clone());
        let tx = self.action_tx.clone();
        let repaint = self.repaint_ctx.clone();
        self.rt.spawn(async move {
            let res = request.await;
            Self::send_action(
                &tx,
                &repaint,
                AppAction::Dictation(DictationEvent::Settings(req_id, res)),
            );
        });
    }

    pub fn fetch_transcription(&mut self) {
        if self.dictation.settings.loading || self.dictation.settings.saving {
            return;
        }
        self.dictation_settings_request(false, |c| async move { c.get_transcription().await });
    }

    pub fn update_transcription(&mut self, req: UpdateTranscriptionConfigRequest) {
        self.dictation_settings_request(true, |c| async move {
            c.update_transcription_config(&req).await
        });
    }

    pub fn install_transcription(&mut self) {
        self.dictation_settings_request(true, |c| async move { c.install_transcription().await });
    }

    pub fn remove_transcription(&mut self) {
        self.dictation_settings_request(true, |c| async move { c.remove_transcription().await });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wav_header_and_samples() {
        let wav = wav_bytes(&[1, 2, 3, 4, 5]);
        assert_eq!(wav.len(), 48);
        assert_eq!(&wav[..4], b"RIFF");
        assert_eq!(u32::from_le_bytes(wav[4..8].try_into().unwrap()), 40);
        assert_eq!(&wav[8..16], b"WAVEfmt ");
        assert_eq!(u16::from_le_bytes([wav[20], wav[21]]), 1);
        assert_eq!(u16::from_le_bytes([wav[22], wav[23]]), 1);
        assert_eq!(u32::from_le_bytes(wav[24..28].try_into().unwrap()), 16_000);
        assert_eq!(u32::from_le_bytes(wav[28..32].try_into().unwrap()), 32_000);
        assert_eq!(u16::from_le_bytes([wav[34], wav[35]]), 16);
        assert_eq!(&wav[36..40], b"data");
        assert_eq!(u32::from_le_bytes(wav[40..44].try_into().unwrap()), 4);
        assert_eq!(&wav[44..], &[1, 2, 3, 4]);
    }

    #[test]
    fn insert_adds_spaces_only_where_needed() {
        let ins = |t, c| insert_at_caret(t, c, " hello ");
        assert_eq!(ins("", 0), ("hello".into(), 5));
        assert_eq!(ins("say", 3), ("say hello".into(), 9));
        assert_eq!(ins("say ", 4), ("say hello".into(), 9));
        assert_eq!(ins("world", 0), ("hello world".into(), 5));
        assert_eq!(ins("ab", 1), ("a hello b".into(), 7));
        assert_eq!(ins("a\nb", 2), ("a\nhello b".into(), 7));
        assert_eq!(ins("()", 1), ("(hello)".into(), 6));
        assert_eq!(ins("say.", 3), ("say hello.".into(), 9));
        assert_eq!(ins("x", 99), ("x hello".into(), 7));
        assert_eq!(insert_at_caret("say", 3, ", ok").0, "say, ok");
        assert_eq!(insert_at_caret("say", 1, "  "), ("say".into(), 1));
    }

    #[test]
    fn insert_uses_char_indexes() {
        assert_eq!(
            insert_at_caret("è già 🎤!", 5, "così"),
            ("è già così 🎤!".into(), 10)
        );
    }

    #[test]
    fn recorder_selection_follows_preference() {
        let dir = std::env::temp_dir().join(format!("tillr-recorders-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let _guard = RemoveDir(dir.clone());
        let path = dir.clone().into_os_string();
        assert_eq!(select_recorder(None), None);
        assert_eq!(select_recorder(Some(&path)), None);
        for (name, expected) in [
            ("arecord", "arecord"),
            ("parecord", "parecord"),
            ("pw-record", "pw-record"),
        ] {
            write_mode(&dir.join(name), 0o755);
            let cmd = select_recorder(Some(&path)).unwrap();
            assert_eq!(cmd.program, dir.join(expected));
            assert!(cmd.args.iter().any(|a| a.contains("16000")));
        }
        #[cfg(unix)]
        {
            write_mode(&dir.join("pw-record"), 0o644);
            let cmd = select_recorder(Some(&path)).unwrap();
            assert_eq!(cmd.program, dir.join("parecord"));
        }
    }

    struct RemoveDir(PathBuf);

    impl Drop for RemoveDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn write_mode(path: &std::path::Path, mode: u32) {
        std::fs::write(path, "").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode)).unwrap();
        }
        #[cfg(not(unix))]
        let _ = mode;
    }

    #[cfg(target_os = "linux")]
    pub(crate) fn fake(script: &str) -> RecorderCommand {
        RecorderCommand {
            program: "/bin/sh".into(),
            args: vec!["-c".into(), script.into()],
        }
    }

    #[cfg(target_os = "linux")]
    fn wait_for(mut done: impl FnMut() -> bool) {
        let start = Instant::now();
        while !done() {
            assert!(start.elapsed() < Duration::from_secs(5), "timed out");
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    #[cfg(target_os = "linux")]
    fn alive(pid: u32) -> bool {
        std::path::Path::new(&format!("/proc/{pid}")).exists()
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn child_is_killed_and_reaped_on_finish_and_drop() {
        let cmd = fake("printf abcd; exec sleep 30");
        let capture = Capture::start(&cmd, 1000, || {}).unwrap();
        let pid = capture.pid().unwrap();
        wait_for(|| capture.captured() == 4);
        assert_eq!(capture.finish(), b"abcd");
        assert!(!alive(pid));

        let capture = Capture::start(&cmd, 1000, || {}).unwrap();
        let pid = capture.pid().unwrap();
        drop(capture);
        assert!(!alive(pid));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn capture_stops_at_the_limit_and_reports_early_exit() {
        let capture = Capture::start(&fake("exec cat /dev/zero"), 6400, || {}).unwrap();
        wait_for(|| capture.end() == Some(CaptureEnd::Full) && capture.pid().is_none());
        assert_eq!(capture.levels(), vec![0.0, 0.0]);
        assert_eq!(capture.finish().len(), 6400);

        let capture = Capture::start(&fake("exit 1"), 6400, || {}).unwrap();
        wait_for(|| capture.end() == Some(CaptureEnd::Exited));
        assert!(capture.finish().is_empty());
    }
}
