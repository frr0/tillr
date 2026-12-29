//! Settings › Extensions › Browse: public catalogs and the preview-then-confirm install flow.

use crate::client::BrowseError;
use crate::protocol::{BrowseItem, BrowseSource};
use crate::protocol::{BrowseKind, BrowsePreview, BrowseResponse, SharedExtensionsResponse};
use crate::state::{AppAction, Modal, SettingsSection, TillrApp};
use std::collections::{BTreeMap, BTreeSet};
use std::time::{Duration, Instant};

pub const SEARCH_DEBOUNCE: Duration = Duration::from_millis(300);
/// Matches `MAX_VALUE` in `packages/daemon/src/browseMcp.ts`.
pub const MAX_VAR_VALUE: usize = 4096;

/// The catalog entry an install was asked for.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Target {
    /// Sent back to the daemon unchanged.
    pub id: String,
    /// Page offered by "Open repo".
    pub url: String,
}

/// An install error inside the confirmation modal.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InstallError {
    pub message: String,
    /// Terminal errors (`409`, `410`) invalidate the preview and require previewing again.
    pub terminal: bool,
}

/// Whether an install HTTP status invalidates the active preview.
pub fn is_terminal_install_status(status: Option<u16>) -> bool {
    matches!(status, Some(409 | 410))
}

#[derive(Debug, Clone, Default)]
pub enum InstallStep {
    #[default]
    Idle,
    Previewing(Target),
    PreviewFailed(Target, String),
    /// The confirmation modal. Terminal errors (`409`/`410`) require a new preview;
    /// recoverable errors (`400`, network) keep variable values editable for retry.
    Confirm {
        target: Target,
        preview: Box<BrowsePreview>,
        error: Option<InstallError>,
    },
}

#[derive(Debug, Clone, Default)]
pub struct BrowseState {
    /// The install catalog covers the current Extensions view (`All` or an engine).
    pub open: bool,
    pub kind: BrowseKind,
    pub query: String,
    /// When the debounced search fires.
    pub search_due: Option<Instant>,
    /// Latest catalog request; older answers are ignored.
    pub seq: u64,
    pub items: Vec<BrowseItem>,
    pub total: u64,
    pub source: Option<BrowseSource>,
    pub stale: bool,
    pub loading: bool,
    pub error: Option<BrowseError>,
    pub step: InstallStep,
    pub preview_seq: u64,
    /// User-entered values for editable MCP variables of the active preview.
    pub var_values: BTreeMap<String, String>,
    /// Secret editable variable names temporarily revealed in the preview modal.
    pub var_reveal: BTreeSet<String>,
    /// Id being installed: the only install request in flight.
    pub installing: Option<String>,
}

/// Names of editable required variables that currently have no value.
pub fn missing_required_vars<'a>(
    preview: &'a BrowsePreview,
    values: &BTreeMap<String, String>,
) -> Vec<&'a str> {
    preview
        .variables
        .iter()
        .filter(|v| v.editable && v.required)
        .filter(|v| values.get(&v.name).is_none_or(String::is_empty))
        .map(|v| v.name.as_str())
        .collect()
}

/// Editable non-empty variable values to send in `BrowseInstallRequest.values`.
pub fn collect_install_values(
    preview: &BrowsePreview,
    values: &BTreeMap<String, String>,
) -> Option<BTreeMap<String, String>> {
    let map: BTreeMap<String, String> = preview
        .variables
        .iter()
        .filter(|v| v.editable)
        .filter_map(|v| {
            let val = values.get(&v.name)?;
            (!val.is_empty()).then(|| (v.name.clone(), val.clone()))
        })
        .collect();
    (!map.is_empty()).then_some(map)
}

impl BrowseState {
    pub fn init_var_values(&mut self, preview: &BrowsePreview) {
        self.var_values.clear();
        self.var_reveal.clear();
        for v in &preview.variables {
            if v.editable {
                let initial = v
                    .default
                    .as_ref()
                    .filter(|def| v.choices.is_empty() || v.choices.contains(def))
                    .cloned()
                    .unwrap_or_default();
                self.var_values.insert(v.name.clone(), initial);
            }
        }
    }

    pub fn clear_var_values(&mut self) {
        self.var_values.clear();
        self.var_reveal.clear();
    }
    /// The daemon has no catalog of this kind.
    pub fn unsupported(&self) -> bool {
        self.error.as_ref().is_some_and(|e| e.status == Some(404))
    }

    pub fn has_more(&self) -> bool {
        (self.items.len() as u64) < self.total
    }

    /// Another preview or install must wait for the current one.
    pub fn busy(&self) -> bool {
        self.installing.is_some() || matches!(self.step, InstallStep::Previewing(_))
    }

    fn reset_list(&mut self) {
        self.seq += 1;
        self.search_due = None;
        self.items.clear();
        self.total = 0;
        self.source = None;
        self.stale = false;
        self.loading = false;
        self.error = None;
    }

    fn apply_page(&mut self, offset: usize, result: Result<BrowseResponse, BrowseError>) {
        self.loading = false;
        match result {
            Ok(mut resp) => {
                clean_response(&mut resp);
                if offset == 0 {
                    self.items.clear();
                }
                self.items.append(&mut resp.items);
                self.total = resp.total;
                self.source = resp.source;
                self.stale = resp.stale;
                self.error = None;
            }
            Err(mut e) => {
                e.message = clean(&e.message);
                if offset == 0 {
                    self.items.clear();
                    self.total = 0;
                }
                self.error = Some(e);
            }
        }
    }
}

#[derive(Debug)]
pub enum BrowseAction {
    Loaded {
        seq: u64,
        offset: usize,
        result: Result<BrowseResponse, BrowseError>,
    },
    Previewed {
        seq: u64,
        result: Result<Box<BrowsePreview>, BrowseError>,
    },
    Installed {
        kind: BrowseKind,
        id: String,
        name: String,
        result: Result<SharedExtensionsResponse, BrowseError>,
    },
}

/// Characters that are invisible or reorder the surrounding text.
fn is_deceptive(c: char) -> bool {
    c.is_control()
        || matches!(c,
            '\u{00AD}' | '\u{061C}' | '\u{180E}' | '\u{200B}'..='\u{200F}'
            | '\u{2028}'..='\u{202E}' | '\u{2060}'..='\u{2069}' | '\u{FEFF}'
            | '\u{E0000}'..='\u{E007F}')
}

/// One line of untrusted text: line breaks and tabs become spaces.
pub fn clean(text: &str) -> String {
    text.chars()
        .map(|c| {
            if matches!(c, '\n' | '\r' | '\t') {
                ' '
            } else {
                c
            }
        })
        .filter(|c| !is_deceptive(*c))
        .collect()
}

/// Like [`clean`] but keeps line breaks and tabs, for commands shown verbatim.
pub fn clean_block(text: &str) -> String {
    text.chars()
        .filter(|c| matches!(c, '\n' | '\t') || !is_deceptive(*c))
        .collect()
}

fn clean_opt(text: &mut Option<String>) {
    *text = text.take().map(|t| clean(&t)).filter(|t| !t.is_empty());
}

/// The URL to open, only when it is a plain `https://` one.
pub fn safe_url(raw: &str) -> Option<String> {
    if raw.chars().any(|c| is_deceptive(c) || c.is_whitespace())
        || !raw
            .get(..8)
            .is_some_and(|p| p.eq_ignore_ascii_case("https://"))
    {
        return None;
    }
    let url = url::Url::parse(raw).ok()?;
    let plain = url.scheme() == "https"
        && url.host_str().is_some()
        && url.username().is_empty()
        && url.password().is_none();
    plain.then(|| url.to_string())
}

pub fn format_size(bytes: u64) -> String {
    match bytes {
        0..1024 => format!("{bytes} B"),
        1024..1_048_576 => format!("{:.1} KB", bytes as f64 / 1024.0),
        _ => format!("{:.1} MB", bytes as f64 / 1_048_576.0),
    }
}

/// Cleans the displayed fields; `id` stays as received.
fn clean_response(resp: &mut BrowseResponse) {
    for it in &mut resp.items {
        it.name = clean(&it.name);
        clean_opt(&mut it.summary);
        clean_opt(&mut it.category);
        clean_opt(&mut it.repo);
    }
    if let Some(source) = resp.source.as_mut() {
        source.name = clean(&source.name);
    }
}

/// Cleans the displayed fields; `preview_id` stays as received.
fn clean_preview(p: &mut BrowsePreview) {
    p.name = clean(&p.name);
    clean_opt(&mut p.summary);
    clean_opt(&mut p.source.repo);
    clean_opt(&mut p.source.commit);
    clean_opt(&mut p.source.path);
    clean_opt(&mut p.destination);
    clean_opt(&mut p.blocked);
    for c in &mut p.commands {
        *c = clean_block(c);
    }
    for f in &mut p.files {
        f.path = clean(&f.path);
    }
    for v in &mut p.variables {
        // Keep `name`, `choices`, and `default` raw for exact daemon round-tripping;
        // sanitize only at display time.
        clean_opt(&mut v.description);
    }
    for w in &mut p.warnings {
        *w = clean(w);
    }
}

impl TillrApp {
    pub fn select_ext_browse(&mut self) {
        self.ext_settings.draft = None;
        self.ext_settings.skill = None;
        self.ext_settings.browse.open = true;
        self.reload_browse();
    }

    /// Hides the catalog and drops a pending preview, so it cannot pop up later.
    pub fn leave_browse(&mut self) {
        self.cancel_browse_install();
        self.ext_settings.browse.open = false;
    }

    /// Back from the catalog to the view it was opened from, with fresh lists.
    pub fn close_ext_browse(&mut self) {
        self.leave_browse();
        self.fetch_ext_shared();
        self.fetch_ext_mcp();
        if !self.ext_settings.all {
            self.fetch_ext_catalog(self.ext_settings.agent);
        }
    }

    /// Forgets the preview. A running install cannot be cancelled.
    pub fn cancel_browse_install(&mut self) {
        let browse = &mut self.ext_settings.browse;
        if browse.installing.is_some() {
            return;
        }
        browse.preview_seq += 1;
        browse.step = InstallStep::Idle;
        browse.clear_var_values();
        if matches!(self.modal, Some(Modal::BrowseInstall)) {
            self.modal = None;
        }
    }

    pub fn select_browse_kind(&mut self, kind: BrowseKind) {
        if self.ext_settings.browse.kind == kind {
            return;
        }
        self.cancel_browse_install();
        self.ext_settings.browse.kind = kind;
        self.reload_browse();
    }

    pub fn reload_browse(&mut self) {
        self.ext_settings.browse.reset_list();
        self.fetch_browse(0);
    }

    /// The search text changed: answers to the previous one are already stale.
    pub fn browse_query_changed(&mut self) {
        let browse = &mut self.ext_settings.browse;
        browse.seq += 1;
        browse.loading = true;
        browse.error = None;
        browse.search_due = Some(Instant::now() + SEARCH_DEBOUNCE);
    }

    /// Runs the debounced search once due; returns the time still to wait.
    pub fn poll_browse_search(&mut self, now: Instant) -> Option<Duration> {
        let due = self.ext_settings.browse.search_due?;
        if now < due {
            return Some(due - now);
        }
        self.ext_settings.browse.search_due = None;
        self.fetch_browse(0);
        None
    }

    pub fn load_more_browse(&mut self) {
        let browse = &self.ext_settings.browse;
        if !browse.loading && browse.has_more() {
            self.fetch_browse(browse.items.len());
        }
    }

    fn fetch_browse(&mut self, offset: usize) {
        let browse = &mut self.ext_settings.browse;
        browse.loading = true;
        browse.error = None;
        let (seq, kind) = (browse.seq, browse.kind);
        let query = browse.query.trim().to_string();
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        let repaint = self.repaint_ctx.clone();
        self.rt.spawn(async move {
            let result = client.browse_extensions(kind, &query, offset).await;
            let action = BrowseAction::Loaded {
                seq,
                offset,
                result,
            };
            Self::send_action(&tx, &repaint, AppAction::Browse(action));
        });
    }

    /// First half of an install: nothing is written until the user confirms.
    pub fn preview_browse(&mut self, target: Target) {
        let browse = &mut self.ext_settings.browse;
        if browse.busy() {
            return;
        }
        browse.preview_seq += 1;
        let (seq, kind, id) = (browse.preview_seq, browse.kind, target.id.clone());
        browse.step = InstallStep::Previewing(target);
        browse.clear_var_values();
        if matches!(self.modal, Some(Modal::BrowseInstall)) {
            self.modal = None;
        }
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        let repaint = self.repaint_ctx.clone();
        self.rt.spawn(async move {
            let result = client.preview_extension(kind, &id).await.map(Box::new);
            let action = BrowseAction::Previewed { seq, result };
            Self::send_action(&tx, &repaint, AppAction::Browse(action));
        });
    }

    /// The only path that installs: the modal's "Install" button.
    pub fn confirm_browse_install(&mut self) {
        if self.ext_settings.shared_busy() || self.ext_settings.saving {
            return;
        }
        if !matches!(self.modal, Some(Modal::BrowseInstall)) {
            return;
        }
        let browse = &mut self.ext_settings.browse;
        let Some((kind, id, name, preview_id, values)) = ({
            let InstallStep::Confirm {
                target,
                preview,
                error,
            } = &browse.step
            else {
                return;
            };
            if error.as_ref().is_some_and(|e| e.terminal) {
                return;
            }
            let Some(preview_id) = preview
                .preview_id
                .clone()
                .filter(|_| preview.blocked.is_none())
            else {
                return;
            };
            if !missing_required_vars(preview, &browse.var_values).is_empty() {
                return;
            }
            let values = collect_install_values(preview, &browse.var_values);
            Some((
                browse.kind,
                target.id.clone(),
                preview.name.clone(),
                preview_id,
                values,
            ))
        }) else {
            return;
        };
        if let InstallStep::Confirm { error, .. } = &mut browse.step {
            *error = None;
        }
        browse.installing = Some(id.clone());
        let client = self.client.clone();
        let tx = self.action_tx.clone();
        let repaint = self.repaint_ctx.clone();
        self.rt.spawn(async move {
            let result = client.install_extension(kind, &preview_id, values).await;
            let action = BrowseAction::Installed {
                kind,
                id,
                name,
                result,
            };
            Self::send_action(&tx, &repaint, AppAction::Browse(action));
        });
    }

    fn browse_visible(&self) -> bool {
        self.ext_settings.browse.open
            && self.show_right_sidebar
            && self.settings_section == Some(SettingsSection::Extensions)
    }

    pub fn handle_browse(&mut self, action: BrowseAction) {
        match action {
            BrowseAction::Loaded {
                seq,
                offset,
                result,
            } => {
                if seq == self.ext_settings.browse.seq {
                    self.ext_settings.browse.apply_page(offset, result);
                }
            }
            BrowseAction::Previewed { seq, result } => self.apply_preview(seq, result),
            BrowseAction::Installed {
                kind,
                id,
                name,
                result,
            } => self.apply_install(kind, &id, &name, result),
        }
    }

    fn apply_preview(&mut self, seq: u64, result: Result<Box<BrowsePreview>, BrowseError>) {
        let visible = self.browse_visible() && self.modal.is_none();
        let browse = &mut self.ext_settings.browse;
        if seq != browse.preview_seq {
            return;
        }
        let InstallStep::Previewing(target) = std::mem::take(&mut browse.step) else {
            return;
        };
        if !visible {
            browse.clear_var_values();
            return;
        }
        match result {
            Ok(mut preview) => {
                clean_preview(&mut preview);
                browse.init_var_values(&preview);
                browse.step = InstallStep::Confirm {
                    target,
                    preview,
                    error: None,
                };
                self.modal = Some(Modal::BrowseInstall);
            }
            Err(e) => {
                browse.clear_var_values();
                browse.step = InstallStep::PreviewFailed(target, clean(&e.message));
            }
        }
    }

    fn apply_install(
        &mut self,
        kind: BrowseKind,
        id: &str,
        name: &str,
        result: Result<SharedExtensionsResponse, BrowseError>,
    ) {
        self.ext_settings.browse.installing = None;
        match result {
            Ok(resp) => {
                // Shared requests sent before the install would bring back the old list.
                self.ext_settings.shared_seq += 1;
                self.ext_settings.apply_shared(resp);
                let browse = &mut self.ext_settings.browse;
                if browse.kind == kind {
                    for it in browse.items.iter_mut().filter(|i| i.id == id) {
                        it.installed = true;
                    }
                }
                self.cancel_browse_install();
                if kind == BrowseKind::Mcp {
                    // Saving the cached config would drop the server that was just added.
                    self.ext_settings.mcp = None;
                    self.fetch_ext_mcp();
                }
                self.invalidate_extensions();
                self.refresh_ext_engine_tab();
                self.status_text = format!("Installed {name}. Available in new chats.");
            }
            Err(e) => {
                let message = clean(&e.message);
                let terminal = is_terminal_install_status(e.status);
                match &mut self.ext_settings.browse.step {
                    InstallStep::Confirm { error, .. }
                        if matches!(self.modal, Some(Modal::BrowseInstall)) =>
                    {
                        *error = Some(InstallError { message, terminal })
                    }
                    _ => self.status_text = format!("Install failed: {message}"),
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::client::DaemonClient;

    fn app() -> TillrApp {
        let cfg = crate::config::AppConfig {
            base_url: "http://127.0.0.1:1".into(),
            auth_token: "test".into(),
            projects_root: None,
        };
        let mut app = TillrApp::new(
            tokio::runtime::Handle::current(),
            DaemonClient::new(&cfg).unwrap(),
            "/tmp".into(),
            None,
            None,
        );
        app.show_right_sidebar = true;
        app.settings_section = Some(SettingsSection::Extensions);
        app.select_ext_browse();
        app
    }

    fn target() -> Target {
        Target {
            id: "a".into(),
            url: "https://github.com/o/r".into(),
        }
    }

    fn preview() -> Box<BrowsePreview> {
        Box::new(
            serde_json::from_value(serde_json::json!({
                "previewId": "p1", "kind": "skill", "name": "a"
            }))
            .unwrap(),
        )
    }

    fn page(names: &[&str], total: u64) -> BrowseResponse {
        let items: Vec<_> = names
            .iter()
            .map(|n| serde_json::json!({ "id": n, "name": n }))
            .collect();
        serde_json::from_value(serde_json::json!({ "items": items, "total": total })).unwrap()
    }

    fn load(app: &mut TillrApp, seq: u64, offset: usize, resp: BrowseResponse) {
        app.handle_browse(BrowseAction::Loaded {
            seq,
            offset,
            result: Ok(resp),
        });
    }

    fn previewed(app: &mut TillrApp) {
        app.preview_browse(target());
        let seq = app.ext_settings.browse.preview_seq;
        app.handle_browse(BrowseAction::Previewed {
            seq,
            result: Ok(preview()),
        });
    }

    fn failure(status: u16) -> BrowseError {
        BrowseError {
            status: Some(status),
            message: format!("HTTP {status}: gone"),
        }
    }

    #[test]
    fn parses_minimal_and_full_payloads() {
        let resp = page(&["x"], 1);
        assert!(!resp.items[0].installable && resp.source.is_none() && !resp.stale);
        let p: BrowsePreview = serde_json::from_value(serde_json::json!({
            "kind": "mcp", "name": "n", "blocked": "no",
            "files": [{ "path": "a.sh", "size": 3, "executable": true }],
            "variables": [
                { "name": "KEY", "secret": true },
                {
                    "name": "MODE",
                    "description": "mode",
                    "required": true,
                    "editable": true,
                    "default": "fast",
                    "choices": ["fast", "safe"]
                }
            ]
        }))
        .unwrap();
        assert!(p.preview_id.is_none() && p.commands.is_empty());
        assert_eq!(p.kind, BrowseKind::Mcp);
        assert!(p.files[0].executable && p.variables[0].secret);
        assert!(!p.variables[0].editable && p.variables[0].default.is_none());
        assert!(p.variables[0].choices.is_empty());
        let mode = &p.variables[1];
        assert!(mode.editable && mode.required);
        assert_eq!(mode.default.as_deref(), Some("fast"));
        assert_eq!(mode.choices, vec!["fast", "safe"]);
    }

    #[test]
    fn serializes_install_request_values_conditionally() {
        use crate::protocol::BrowseInstallRequest;
        let without = serde_json::to_value(BrowseInstallRequest {
            preview_id: "p1".into(),
            confirm: true,
            values: None,
        })
        .unwrap();
        assert_eq!(
            without,
            serde_json::json!({ "previewId": "p1", "confirm": true })
        );
        let mut values = BTreeMap::new();
        values.insert("API_KEY".into(), "sk-123".into());
        let with = serde_json::to_value(BrowseInstallRequest {
            preview_id: "p2".into(),
            confirm: true,
            values: Some(values),
        })
        .unwrap();
        assert_eq!(
            with,
            serde_json::json!({
                "previewId": "p2",
                "confirm": true,
                "values": { "API_KEY": "sk-123" }
            })
        );
    }

    #[tokio::test]
    async fn editable_vars_init_gate_and_collect() {
        let mut app = app();
        let mcp_preview: Box<BrowsePreview> = Box::new(
            serde_json::from_value(serde_json::json!({
                "previewId": "p-mcp",
                "kind": "mcp",
                "name": "srv",
                "variables": [
                    { "name": "API_KEY", "required": true, "secret": true, "editable": true },
                    { "name": "REGION", "required": true, "editable": true, "default": "eu", "choices": ["eu", "us"] },
                    { "name": "OPT", "required": false, "editable": true },
                    { "name": "FIXED", "required": true, "editable": false, "default": "const" }
                ]
            }))
            .unwrap(),
        );
        app.preview_browse(target());
        let seq = app.ext_settings.browse.preview_seq;
        app.handle_browse(BrowseAction::Previewed {
            seq,
            result: Ok(mcp_preview.clone()),
        });

        // Defaults populate editable entries; fixed vars are excluded.
        let b = &app.ext_settings.browse;
        assert_eq!(b.var_values.get("API_KEY").map(String::as_str), Some(""));
        assert_eq!(b.var_values.get("REGION").map(String::as_str), Some("eu"));
        assert_eq!(b.var_values.get("OPT").map(String::as_str), Some(""));
        assert!(!b.var_values.contains_key("FIXED"));
        assert_eq!(
            missing_required_vars(&mcp_preview, &b.var_values),
            vec!["API_KEY"]
        );

        // Install is blocked while editable required variable is empty.
        app.confirm_browse_install();
        assert!(app.ext_settings.browse.installing.is_none());

        // Filling the required variable unblocks install and omits empty/fixed vars.
        app.ext_settings
            .browse
            .var_values
            .insert("API_KEY".into(), "secret-val".into());
        app.ext_settings.browse.var_reveal.insert("API_KEY".into());
        let collected =
            collect_install_values(&mcp_preview, &app.ext_settings.browse.var_values).unwrap();
        assert_eq!(collected.len(), 2);
        assert_eq!(
            collected.get("API_KEY").map(String::as_str),
            Some("secret-val")
        );
        assert_eq!(collected.get("REGION").map(String::as_str), Some("eu"));
        assert!(!collected.contains_key("OPT"));
        assert!(!collected.contains_key("FIXED"));
        assert!(
            missing_required_vars(&mcp_preview, &app.ext_settings.browse.var_values).is_empty()
        );

        app.confirm_browse_install();
        assert_eq!(app.ext_settings.browse.installing.as_deref(), Some("a"));

        // Completing install clears editable values and reveal toggles.
        app.handle_browse(BrowseAction::Installed {
            kind: BrowseKind::Mcp,
            id: "a".into(),
            name: "srv".into(),
            result: Ok(Default::default()),
        });
        assert!(app.ext_settings.browse.var_values.is_empty());
        assert!(app.ext_settings.browse.var_reveal.is_empty());

        // Starting a new preview or cancelling resets previous values.
        app.preview_browse(target());
        let seq2 = app.ext_settings.browse.preview_seq;
        app.handle_browse(BrowseAction::Previewed {
            seq: seq2,
            result: Ok(mcp_preview),
        });
        app.ext_settings
            .browse
            .var_values
            .insert("API_KEY".into(), "temp".into());
        app.ext_settings.browse.var_reveal.insert("API_KEY".into());
        app.cancel_browse_install();
        assert!(app.ext_settings.browse.var_values.is_empty());
        assert!(app.ext_settings.browse.var_reveal.is_empty());
    }

    #[test]
    fn filters_urls_and_text() {
        assert!(safe_url("https://github.com/o/r").is_some());
        assert!(safe_url("HTTPS://github.com/o/r").is_some());
        for bad in [
            "http://x.test",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "obsidian://open",
            "https://",
            "https:x.test",
            "https://user@x.test",
            "https://x.test/\u{202E}gpj",
            "https://x.test/a b",
        ] {
            assert!(safe_url(bad).is_none(), "{bad:?}");
        }
        assert_eq!(clean("a\u{202E}b\u{200B}\u{1b}[0m\nc"), "ab[0m c");
        assert_eq!(clean_block("a\n\tb\u{2066}\r"), "a\n\tb");
        assert_eq!(format_size(10), "10 B");
        assert_eq!(format_size(2048), "2.0 KB");
    }

    #[tokio::test]
    async fn stale_answers_are_ignored_and_pages_append() {
        let mut app = app();
        let old = app.ext_settings.browse.seq;
        app.ext_settings.browse.query = "q".into();
        app.browse_query_changed();
        load(&mut app, old, 0, page(&["old"], 1));
        assert!(app.ext_settings.browse.items.is_empty() && app.ext_settings.browse.loading);

        assert!(app.poll_browse_search(Instant::now()).is_some());
        let later = Instant::now() + SEARCH_DEBOUNCE;
        assert!(app.poll_browse_search(later).is_none());
        let seq = app.ext_settings.browse.seq;
        load(&mut app, seq, 0, page(&["a"], 2));
        assert!(app.ext_settings.browse.has_more());
        app.load_more_browse();
        load(&mut app, seq, 1, page(&["b"], 2));
        assert_eq!(app.ext_settings.browse.items.len(), 2);
        assert!(!app.ext_settings.browse.has_more());
    }

    #[tokio::test]
    async fn missing_kind_is_reported_as_unsupported() {
        let mut app = app();
        let seq = app.ext_settings.browse.seq;
        app.handle_browse(BrowseAction::Loaded {
            seq,
            offset: 0,
            result: Err(failure(404)),
        });
        assert!(app.ext_settings.browse.unsupported());
        app.select_browse_kind(BrowseKind::Mcp);
        assert!(!app.ext_settings.browse.unsupported());
    }

    #[tokio::test]
    async fn late_preview_does_not_pop_up() {
        let leave: [fn(&mut TillrApp); 5] = [
            |a| a.cancel_browse_install(),
            |a| a.select_browse_kind(BrowseKind::Mcp),
            |a| a.select_ext_all(),
            |a| a.close_right_sidebar(),
            |a| a.modal = Some(Modal::Help),
        ];
        for act in leave {
            let mut app = app();
            app.preview_browse(target());
            let seq = app.ext_settings.browse.preview_seq;
            act(&mut app);
            app.handle_browse(BrowseAction::Previewed {
                seq,
                result: Ok(preview()),
            });
            assert!(!matches!(app.modal, Some(Modal::BrowseInstall)));
            assert!(matches!(app.ext_settings.browse.step, InstallStep::Idle));
        }
    }

    #[tokio::test]
    async fn installs_only_on_confirm_and_only_once() {
        let mut app = app();
        let seq = app.ext_settings.browse.seq;
        load(&mut app, seq, 0, page(&["a"], 1));
        app.preview_browse(target());
        let first = app.ext_settings.browse.preview_seq;
        // A second click while previewing does nothing.
        app.preview_browse(target());
        assert_eq!(app.ext_settings.browse.preview_seq, first);
        app.confirm_browse_install();
        assert!(app.ext_settings.browse.installing.is_none());

        app.handle_browse(BrowseAction::Previewed {
            seq: first,
            result: Ok(preview()),
        });
        assert!(matches!(app.modal, Some(Modal::BrowseInstall)));
        assert!(app.ext_settings.browse.installing.is_none());
        app.confirm_browse_install();
        app.confirm_browse_install();
        assert_eq!(app.ext_settings.browse.installing.as_deref(), Some("a"));
        assert!(app.ext_settings.shared_busy());
        // Neither Esc nor leaving the tab drops a running install.
        app.cancel_browse_install();
        assert!(matches!(app.modal, Some(Modal::BrowseInstall)));

        app.handle_browse(BrowseAction::Installed {
            kind: BrowseKind::Skill,
            id: "a".into(),
            name: "a".into(),
            result: Ok(Default::default()),
        });
        assert!(app.modal.is_none() && app.ext_settings.browse.installing.is_none());
        assert!(app.ext_settings.browse.items[0].installed);
        assert!(app.ext_settings.shared.is_some());
        assert_eq!(app.status_text, "Installed a. Available in new chats.");
    }

    #[tokio::test]
    async fn install_drops_the_lists_cached_for_chat_options() {
        let mut app = app();
        for agent in crate::extensions::MCP_ENGINES {
            app.handle_action(AppAction::ExtensionsLoaded {
                agent,
                result: Ok(crate::protocol::ExtensionsResponse {
                    agent,
                    mcps: vec![],
                    plugins: vec![],
                    skills: vec![],
                    replaces_native_mcps: false,
                    skill_selection: None,
                }),
            });
            assert!(app.extensions_for(agent).is_some(), "{agent:?}");
        }
        // The user moved to an engine tab while the install was running.
        app.ext_settings.all = false;
        app.ext_settings.loading = false;
        app.ext_settings.browse.installing = Some("srv".into());
        app.handle_browse(BrowseAction::Installed {
            kind: BrowseKind::Mcp,
            id: "srv".into(),
            name: "srv".into(),
            result: Ok(Default::default()),
        });
        for agent in crate::extensions::MCP_ENGINES {
            assert!(app.should_auto_fetch_extensions(agent), "{agent:?}");
        }
        assert!(app.ext_settings.loading, "the engine tab reloads too");
    }

    #[tokio::test]
    async fn blocked_or_expired_previews_cannot_be_installed() {
        let mut app = app();
        previewed(&mut app);
        app.confirm_browse_install();
        app.handle_browse(BrowseAction::Installed {
            kind: BrowseKind::Skill,
            id: "a".into(),
            name: "a".into(),
            result: Err(failure(410)),
        });
        assert!(matches!(
            &app.ext_settings.browse.step,
            InstallStep::Confirm { error: Some(e), .. } if e.terminal && e.message.contains("410")
        ));
        app.confirm_browse_install();
        assert!(app.ext_settings.browse.installing.is_none());
        // "Preview again" starts over.
        app.preview_browse(target());
        assert!(app.modal.is_none());
        let seq = app.ext_settings.browse.preview_seq;
        let mut blocked = preview();
        blocked.blocked = Some("too large".into());
        app.handle_browse(BrowseAction::Previewed {
            seq,
            result: Ok(blocked),
        });
        app.confirm_browse_install();
        assert!(app.ext_settings.browse.installing.is_none());
    }

    #[tokio::test]
    async fn recoverable_400_and_network_errors_keep_values_and_allow_retry() {
        let mut app = app();
        let mcp_preview: Box<BrowsePreview> = Box::new(
            serde_json::from_value(serde_json::json!({
                "previewId": "p-mcp",
                "kind": "mcp",
                "name": "srv",
                "variables": [
                    { "name": "API_KEY", "required": true, "editable": true }
                ]
            }))
            .unwrap(),
        );
        app.preview_browse(target());
        let seq = app.ext_settings.browse.preview_seq;
        app.handle_browse(BrowseAction::Previewed {
            seq,
            result: Ok(mcp_preview),
        });
        app.ext_settings
            .browse
            .var_values
            .insert("API_KEY".into(), "bad-val".into());
        app.confirm_browse_install();

        // HTTP 400 keeps preview alive and values intact for editing and retry.
        app.handle_browse(BrowseAction::Installed {
            kind: BrowseKind::Mcp,
            id: "a".into(),
            name: "srv".into(),
            result: Err(failure(400)),
        });
        assert!(matches!(
            &app.ext_settings.browse.step,
            InstallStep::Confirm { error: Some(e), .. } if !e.terminal && e.message.contains("400")
        ));
        assert_eq!(
            app.ext_settings
                .browse
                .var_values
                .get("API_KEY")
                .map(String::as_str),
            Some("bad-val")
        );

        // User fixes the value and retries: error clears and install starts.
        app.ext_settings
            .browse
            .var_values
            .insert("API_KEY".into(), "good-val".into());
        app.confirm_browse_install();
        assert_eq!(app.ext_settings.browse.installing.as_deref(), Some("a"));
        assert!(matches!(
            &app.ext_settings.browse.step,
            InstallStep::Confirm { error: None, .. }
        ));

        // Network error (status None) is also recoverable.
        app.handle_browse(BrowseAction::Installed {
            kind: BrowseKind::Mcp,
            id: "a".into(),
            name: "srv".into(),
            result: Err(BrowseError {
                status: None,
                message: "timeout".into(),
            }),
        });
        assert!(matches!(
            &app.ext_settings.browse.step,
            InstallStep::Confirm { error: Some(e), .. } if !e.terminal
        ));
        app.confirm_browse_install();
        assert_eq!(app.ext_settings.browse.installing.as_deref(), Some("a"));

        // HTTP 409 is terminal and blocks retry until re-preview.
        app.handle_browse(BrowseAction::Installed {
            kind: BrowseKind::Mcp,
            id: "a".into(),
            name: "srv".into(),
            result: Err(failure(409)),
        });
        assert!(matches!(
            &app.ext_settings.browse.step,
            InstallStep::Confirm { error: Some(e), .. } if e.terminal
        ));
        app.confirm_browse_install();
        assert!(app.ext_settings.browse.installing.is_none());
    }

    #[tokio::test]
    async fn raw_var_names_and_choices_round_trip_and_invalid_default_skipped() {
        let mut app = app();
        let raw_choice = "a\u{200B}b";
        let raw_name = "VAR\u{200B}_X";
        let mcp_preview: Box<BrowsePreview> = Box::new(
            serde_json::from_value(serde_json::json!({
                "previewId": "p-raw",
                "kind": "mcp",
                "name": "srv",
                "variables": [
                    {
                        "name": raw_name,
                        "required": true,
                        "editable": true,
                        "default": raw_choice,
                        "choices": [raw_choice, "other"]
                    },
                    {
                        "name": "BAD_DEF",
                        "required": true,
                        "editable": true,
                        "default": "not-a-choice",
                        "choices": ["x", "y"]
                    }
                ]
            }))
            .unwrap(),
        );
        app.preview_browse(target());
        let seq = app.ext_settings.browse.preview_seq;
        app.handle_browse(BrowseAction::Previewed {
            seq,
            result: Ok(mcp_preview),
        });
        let InstallStep::Confirm { preview, .. } = &app.ext_settings.browse.step else {
            panic!("expected Confirm");
        };
        // `name` and `choices` remain raw so round-trip matches the daemon.
        assert_eq!(preview.variables[0].name, raw_name);
        assert_eq!(preview.variables[0].choices[0], raw_choice);
        // Valid raw default is prefilled unchanged.
        assert_eq!(
            app.ext_settings
                .browse
                .var_values
                .get(raw_name)
                .map(String::as_str),
            Some(raw_choice)
        );
        // Invalid default outside `choices` is NOT prefilled.
        assert_eq!(
            app.ext_settings
                .browse
                .var_values
                .get("BAD_DEF")
                .map(String::as_str),
            Some("")
        );
        assert_eq!(
            missing_required_vars(preview, &app.ext_settings.browse.var_values),
            vec!["BAD_DEF"]
        );
        let collected =
            collect_install_values(preview, &app.ext_settings.browse.var_values).unwrap();
        assert_eq!(
            collected.get(raw_name).map(String::as_str),
            Some(raw_choice)
        );
    }
}
