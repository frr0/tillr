use crate::config::AppConfig;
use crate::protocol::*;
use crate::schedules::{
    CreateScheduleRequest, ScheduleJob, ScheduleListResponse, ScheduleRun, ScheduleRunStatus,
    ScheduleRunsResponse, ScheduleStreamEvent, UpdateScheduleRequest,
};
use anyhow::{Context, Result, anyhow};
use futures_util::StreamExt;
use reqwest::header::{AUTHORIZATION, HeaderMap, HeaderValue};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use tokio::sync::mpsc;
use tokio_tungstenite::connect_async;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use tokio_tungstenite::tungstenite::{Error as WsError, Message};
use url::Url;

#[derive(Debug, Clone)]
pub struct DaemonClient {
    base_url: String,
    token: String,
    http: reqwest::Client,
}

#[derive(Debug)]
#[allow(clippy::large_enum_variant)]
pub enum StreamSignal {
    Event {
        session_id: String,
        event: SequencedEvent,
    },
    Connected {
        session_id: String,
    },
    /// Transient failure: the stream retries on its own.
    Reconnecting {
        session_id: String,
        reason: String,
    },
    /// The daemon no longer knows the session (it restarted): the chat can be reopened.
    SessionLost {
        session_id: String,
        reason: String,
    },
    /// The stream is gone for good for another reason (credentials rejected, bad URL).
    Disconnected {
        session_id: String,
        reason: String,
    },
}

/// Why a single stream connection ended.
enum StreamEnd {
    Retry(String),
    Fatal(String),
    SessionLost(String),
    ReceiverGone,
}

/// 1.5s growing by 1.5x per attempt up to 10s, same policy as the mobile client.
fn reconnect_delay(attempt: u32) -> std::time::Duration {
    let ms = 1500.0 * 1.5_f64.powi(attempt.min(16) as i32);
    std::time::Duration::from_millis(ms.min(10_000.0) as u64)
}

/// Runs one stream connection, advancing `last_seq` so the next one resumes without gaps.
async fn run_stream_once(
    base_url: &str,
    token: &str,
    session_id: &str,
    last_seq: &mut u64,
    attempt: &mut u32,
    emit: &impl Fn(StreamSignal) -> bool,
) -> StreamEnd {
    let mut request = match build_ws_url(base_url, session_id, *last_seq)
        .and_then(|url| Ok(url.into_client_request()?))
    {
        Ok(r) => r,
        Err(err) => return StreamEnd::Fatal(err.to_string()),
    };
    if let Ok(val) = format!("Bearer {token}").parse() {
        request.headers_mut().insert("Authorization", val);
    }

    let mut stream = match connect_async(request).await {
        Ok((stream, _)) => stream,
        Err(WsError::Http(resp)) if matches!(resp.status().as_u16(), 401 | 403) => {
            return StreamEnd::Fatal(format!("Daemon rejected stream: {}", resp.status()));
        }
        Err(err) => return StreamEnd::Retry(format!("WS connect failed: {err}")),
    };
    if !emit(StreamSignal::Connected {
        session_id: session_id.to_string(),
    }) {
        return StreamEnd::ReceiverGone;
    }

    while let Some(msg) = stream.next().await {
        match msg {
            Ok(Message::Text(text)) => {
                // Reset only once data flows, so an accept-then-drop daemon still backs off.
                *attempt = 0;
                if let Ok(event) = serde_json::from_str::<SequencedEvent>(&text) {
                    *last_seq = (*last_seq).max(event.seq);
                    if !emit(StreamSignal::Event {
                        session_id: session_id.to_string(),
                        event,
                    }) {
                        return StreamEnd::ReceiverGone;
                    }
                }
            }
            Ok(Message::Close(Some(frame))) if frame.code == CloseCode::Policy => {
                return StreamEnd::SessionLost(frame.reason.to_string());
            }
            Ok(Message::Close(_)) => break,
            Ok(_) => {}
            Err(err) => return StreamEnd::Retry(format!("WS error: {err}")),
        }
    }
    StreamEnd::Retry("Stream closed".to_string())
}

/// The first catalog load and a preview can take about a minute.
const BROWSE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(90);

/// Transcribing a long clip on a slow CPU takes minutes.
const TRANSCRIBE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(300);

/// A failed browse or transcription call; `status` is absent when the daemon did not answer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BrowseError {
    pub status: Option<u16>,
    pub message: String,
}

impl BrowseError {
    async fn send<T: DeserializeOwned>(req: reqwest::RequestBuilder) -> Result<T, Self> {
        Self::send_within(req, BROWSE_TIMEOUT).await
    }

    async fn send_within<T: DeserializeOwned>(
        req: reqwest::RequestBuilder,
        timeout: std::time::Duration,
    ) -> Result<T, Self> {
        let resp = req.timeout(timeout).send().await.map_err(|e| Self {
            status: None,
            message: e.to_string(),
        })?;
        let status = resp.status().as_u16();
        DaemonClient::parse_response(resp).await.map_err(|e| Self {
            status: Some(status),
            message: e.to_string(),
        })
    }
}

impl DaemonClient {
    pub async fn get_transcription(&self) -> Result<TranscriptionInfo, BrowseError> {
        BrowseError::send(self.http.get(self.url("/api/transcription"))).await
    }

    pub async fn update_transcription_config(
        &self,
        req: &UpdateTranscriptionConfigRequest,
    ) -> Result<TranscriptionInfo, BrowseError> {
        let req = self
            .http
            .put(self.url("/api/transcription/config"))
            .json(req);
        BrowseError::send(req).await
    }

    pub async fn install_transcription(&self) -> Result<TranscriptionInfo, BrowseError> {
        BrowseError::send(self.http.post(self.url("/api/transcription/install"))).await
    }

    /// Cancels a running download, or removes the downloaded engine and models.
    pub async fn remove_transcription(&self) -> Result<TranscriptionInfo, BrowseError> {
        BrowseError::send(self.http.delete(self.url("/api/transcription/install"))).await
    }

    /// `wav` is 16 kHz mono 16-bit PCM. Dropping the future stops the transcription.
    pub async fn transcribe(&self, wav: Vec<u8>) -> Result<TranscribeResponse, BrowseError> {
        let req = self
            .http
            .post(self.url("/api/transcribe"))
            .header(reqwest::header::CONTENT_TYPE, "audio/wav")
            .body(wav);
        BrowseError::send_within(req, TRANSCRIBE_TIMEOUT).await
    }

    pub async fn browse_extensions(
        &self,
        kind: BrowseKind,
        query: &str,
        offset: usize,
    ) -> Result<BrowseResponse, BrowseError> {
        let mut req = self
            .http
            .get(self.url(&format!("/api/browse/{}", kind.as_str())));
        if !query.is_empty() {
            req = req.query(&[("q", query)]);
        }
        if offset > 0 {
            req = req.query(&[("offset", offset)]);
        }
        BrowseError::send(req).await
    }

    pub async fn preview_extension(
        &self,
        kind: BrowseKind,
        id: &str,
    ) -> Result<BrowsePreview, BrowseError> {
        let req = self
            .http
            .post(self.url(&format!("/api/browse/{}/preview", kind.as_str())))
            .json(&serde_json::json!({ "id": id }));
        BrowseError::send(req).await
    }

    /// Call only after the user has seen the preview and explicitly agreed.
    pub async fn install_extension(
        &self,
        kind: BrowseKind,
        preview_id: &str,
        values: Option<std::collections::BTreeMap<String, String>>,
    ) -> Result<SharedExtensionsResponse, BrowseError> {
        let body = BrowseInstallRequest {
            preview_id: preview_id.to_string(),
            confirm: true,
            values: values.filter(|m| !m.is_empty()),
        };
        let req = self
            .http
            .post(self.url(&format!("/api/browse/{}/install", kind.as_str())))
            .json(&body);
        BrowseError::send(req).await
    }

    pub fn new(config: &AppConfig) -> Result<Self> {
        let mut headers = HeaderMap::new();
        let bearer = format!("Bearer {}", config.auth_token);
        headers.insert(
            AUTHORIZATION,
            HeaderValue::from_str(&bearer).context("Invalid auth token header")?,
        );
        let http = reqwest::Client::builder()
            .default_headers(headers)
            .timeout(std::time::Duration::from_secs(35))
            .build()
            .context("Failed to build HTTP client")?;
        Ok(Self {
            base_url: config.base_url.trim_end_matches('/').to_string(),
            token: config.auth_token.clone(),
            http,
        })
    }

    pub fn base_url(&self) -> &str {
        &self.base_url
    }

    fn url(&self, path: &str) -> String {
        format!("{}{}", self.base_url, path)
    }

    /// Builds an API URL with every dynamic path segment percent-encoded and dot segments rejected.
    fn api_url(&self, segments: &[&str]) -> Result<Url> {
        let mut url = Url::parse(&self.base_url)?;
        for seg in segments {
            if seg.is_empty() || *seg == "." || *seg == ".." {
                return Err(anyhow!("Invalid path segment: {seg:?}"));
            }
        }
        url.path_segments_mut()
            .map_err(|_| anyhow!("Base URL cannot be a base: {}", self.base_url))?
            .pop_if_empty()
            .extend(segments.iter().copied());
        Ok(url)
    }

    async fn parse_response<T: DeserializeOwned>(resp: reqwest::Response) -> Result<T> {
        let status = resp.status();
        if !status.is_success() {
            let body = resp.text().await.unwrap_or_default();
            if let Ok(v) = serde_json::from_str::<serde_json::Value>(&body)
                && let Some(msg) = v.get("error").and_then(|e| e.as_str())
            {
                return Err(anyhow!("HTTP {}: {}", status.as_u16(), msg));
            }
            return Err(anyhow!("HTTP {}: {}", status.as_u16(), body));
        }
        resp.json::<T>()
            .await
            .context("Failed to decode JSON response")
    }

    pub async fn health(&self) -> Result<HealthResponse> {
        let resp = self.http.get(self.url("/api/health")).send().await?;
        Self::parse_response(resp).await
    }

    pub async fn list_projects(&self) -> Result<Vec<ProjectInfo>> {
        let resp = self.http.get(self.url("/api/projects")).send().await?;
        Self::parse_response(resp).await
    }

    pub async fn set_project_pinned(&self, path: &str, pinned: bool) -> Result<Vec<ProjectInfo>> {
        let resp = self
            .http
            .put(self.url("/api/projects/pinned"))
            .json(&serde_json::json!({ "path": path, "pinned": pinned }))
            .send()
            .await?;
        Self::parse_response(resp).await
    }

    pub async fn list_conversations(
        &self,
        agent: Option<AgentType>,
    ) -> Result<Vec<ConversationSummary>> {
        let mut req = self.http.get(self.url("/api/conversations"));
        if let Some(a) = agent {
            req = req.query(&[("agent", a.as_str())]);
        }
        let resp = req.send().await?;
        Self::parse_response(resp).await
    }

    pub async fn read_conversation(&self, agent: AgentType, id: &str) -> Result<Vec<ChatMessage>> {
        let path = format!("/api/conversations/{}/{}", agent.as_str(), id);
        let resp = self.http.get(self.url(&path)).send().await?;
        Self::parse_response(resp).await
    }

    pub async fn create_session(
        &self,
        payload: &CreateSessionRequest,
    ) -> Result<CreateSessionResponse> {
        let resp = self
            .http
            .post(self.url("/api/sessions"))
            .json(payload)
            .send()
            .await?;
        Self::parse_response(resp).await
    }

    pub async fn list_checkpoints(&self, session_id: &str) -> Result<ListCheckpointsResponse> {
        let path = format!("/api/sessions/{session_id}/checkpoints");
        let resp = self.http.get(self.url(&path)).send().await?;
        Self::parse_response(resp).await
    }

    pub async fn rewind_session(&self, session_id: &str, seq: u64) -> Result<RewindResponse> {
        let path = format!("/api/sessions/{session_id}/rewind");
        let resp = self
            .http
            .post(self.url(&path))
            .json(&serde_json::json!({ "seq": seq }))
            .send()
            .await?;
        Self::parse_response(resp).await
    }

    pub async fn update_session(
        &self,
        session_id: &str,
        payload: &UpdateSessionRequest,
    ) -> Result<SessionSettingsResponse> {
        let path = format!("/api/sessions/{session_id}");
        let resp = self
            .http
            .patch(self.url(&path))
            .json(payload)
            .send()
            .await?;
        Self::parse_response(resp).await
    }

    /// `None` when the daemon answers 404 (it predates the browser grant, or lost the session).
    pub async fn get_session_browser(
        &self,
        session_id: &str,
    ) -> Result<Option<SessionBrowserStatus>> {
        let path = format!("/api/sessions/{session_id}/browser");
        let resp = self.http.get(self.url(&path)).send().await?;
        if resp.status() == reqwest::StatusCode::NOT_FOUND {
            return Ok(None);
        }
        Self::parse_response(resp).await.map(Some)
    }

    pub async fn set_session_browser(
        &self,
        session_id: &str,
        enabled: bool,
    ) -> Result<SessionBrowserStatus> {
        let path = format!("/api/sessions/{session_id}/browser");
        let resp = self
            .http
            .put(self.url(&path))
            .json(&serde_json::json!({ "enabled": enabled }))
            .send()
            .await?;
        Self::parse_response(resp).await
    }

    pub async fn send_message(
        &self,
        session_id: &str,
        text: String,
        images: Option<Vec<ImageAttachment>>,
    ) -> Result<()> {
        let path = format!("/api/sessions/{session_id}/messages");
        let payload = SendMessageRequest { text, images };
        let resp = self
            .http
            .post(self.url(&path))
            .json(&payload)
            .send()
            .await?;
        let status = resp.status();
        if !status.is_success() {
            let body = resp.text().await.unwrap_or_default();
            return Err(anyhow!("HTTP {}: {}", status.as_u16(), body));
        }
        Ok(())
    }

    /// Starts a daemon-driven handoff; the result arrives as stream events on the session.
    pub async fn start_handoff(&self, session_id: &str, req: &HandoffRequest) -> Result<()> {
        let path = format!("/api/sessions/{session_id}/handoff");
        let resp = self.http.post(self.url(&path)).json(req).send().await?;
        let _: serde_json::Value = Self::parse_response(resp).await?;
        Ok(())
    }

    pub async fn get_handoff_config(&self) -> Result<HandoffConfigInfo> {
        let resp = self
            .http
            .get(self.url("/api/handoff/config"))
            .send()
            .await?;
        Self::parse_response(resp).await
    }

    pub async fn update_handoff_config(
        &self,
        req: &UpdateHandoffConfigRequest,
    ) -> Result<HandoffConfigInfo> {
        let resp = self
            .http
            .put(self.url("/api/handoff/config"))
            .json(req)
            .send()
            .await?;
        Self::parse_response(resp).await
    }

    pub async fn get_remote_access(&self) -> Result<crate::remote_access::RemoteAccessStatus> {
        let resp = self
            .http
            .get(self.url("/api/remote-access"))
            .timeout(std::time::Duration::from_secs(3))
            .send()
            .await?;
        Self::parse_response(resp).await
    }

    pub async fn set_remote_access(
        &self,
        enabled: bool,
    ) -> std::result::Result<(), crate::remote_access::RemoteAccessFailure> {
        self.post_remote_access(serde_json::json!({ "enabled": enabled }))
            .await
            .map(|_| ())
    }

    /// Sets or clears the remote address. Returns whether the daemon is restarting.
    pub async fn set_remote_address(
        &self,
        address: Option<&str>,
    ) -> std::result::Result<bool, crate::remote_access::RemoteAccessFailure> {
        let v = self
            .post_remote_access(serde_json::json!({ "address": address }))
            .await?;
        Ok(v.get("restarting").and_then(|r| r.as_bool()) == Some(true))
    }

    /// Selects the remote access transport (`"tailscale"`, `"custom"`, or `"cloudflare"`).
    /// Returns whether the daemon is restarting.
    pub async fn set_remote_transport(
        &self,
        transport: &str,
    ) -> std::result::Result<bool, crate::remote_access::RemoteAccessFailure> {
        let v = self
            .post_remote_access(serde_json::json!({ "transport": transport }))
            .await?;
        Ok(v.get("restarting").and_then(|r| r.as_bool()) == Some(true))
    }

    /// Runs a tunnel action (`"install"`, `"cancel"`, or `"retry"`).
    pub async fn post_tunnel_action(
        &self,
        action: &str,
    ) -> std::result::Result<
        crate::remote_access::TunnelStatus,
        crate::remote_access::RemoteAccessFailure,
    > {
        use crate::remote_access::RemoteAccessFailure;
        let resp = self
            .http
            .post(self.url("/api/remote-access/tunnel"))
            .json(&serde_json::json!({ "action": action }))
            .send()
            .await
            .map_err(|e| RemoteAccessFailure {
                code: None,
                message: e.to_string(),
            })?;
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        if status.is_success() {
            return serde_json::from_str(&body).map_err(|e| RemoteAccessFailure {
                code: None,
                message: e.to_string(),
            });
        }
        let v: serde_json::Value = serde_json::from_str(&body).unwrap_or_default();
        Err(RemoteAccessFailure {
            code: v.get("code").and_then(|c| c.as_str()).map(str::to_string),
            message: v
                .get("error")
                .and_then(|e| e.as_str())
                .map(str::to_string)
                .unwrap_or_else(|| format!("HTTP {}: {body}", status.as_u16())),
        })
    }

    async fn post_remote_access(
        &self,
        request: serde_json::Value,
    ) -> std::result::Result<serde_json::Value, crate::remote_access::RemoteAccessFailure> {
        use crate::remote_access::RemoteAccessFailure;
        let resp = self
            .http
            .post(self.url("/api/remote-access"))
            .json(&request)
            .send()
            .await
            .map_err(|e| RemoteAccessFailure {
                code: None,
                message: e.to_string(),
            })?;
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        let v: serde_json::Value = serde_json::from_str(&body).unwrap_or_default();
        if status.is_success() {
            return Ok(v);
        }
        Err(RemoteAccessFailure {
            code: v.get("code").and_then(|c| c.as_str()).map(str::to_string),
            message: v
                .get("error")
                .and_then(|e| e.as_str())
                .map(str::to_string)
                .unwrap_or_else(|| format!("HTTP {}: {body}", status.as_u16())),
        })
    }

    pub async fn cancel_turn(&self, session_id: &str) -> Result<bool> {
        let path = format!("/api/sessions/{session_id}/cancel");
        let resp = self.http.post(self.url(&path)).send().await?;
        let val: serde_json::Value = Self::parse_response(resp).await?;
        Ok(val
            .get("cancelled")
            .and_then(|v| v.as_bool())
            .unwrap_or(false))
    }

    pub async fn cancel_delegation(&self, session_id: &str, delegation_id: &str) -> Result<bool> {
        let path = format!("/api/sessions/{session_id}/delegations/{delegation_id}/cancel");
        let resp = self.http.post(self.url(&path)).send().await?;
        let val: serde_json::Value = Self::parse_response(resp).await?;
        Ok(val
            .get("cancelled")
            .and_then(|v| v.as_bool())
            .unwrap_or(false))
    }

    /// Answers a pending permission request. `Ok(false)` means the daemon no longer knows it (404).
    pub async fn resolve_mcp_request(
        &self,
        session_id: &str,
        request_id: &str,
        decision: &str,
    ) -> Result<bool> {
        let path = format!("/api/sessions/{session_id}/mcp-requests/{request_id}");
        let resp = self
            .http
            .post(self.url(&path))
            .json(&serde_json::json!({ "decision": decision }))
            .send()
            .await?;
        if resp.status() == reqwest::StatusCode::NOT_FOUND {
            return Ok(false);
        }
        let _: serde_json::Value = Self::parse_response(resp).await?;
        Ok(true)
    }

    /// Answers a pending agent question. `Ok(false)` means the daemon no longer knows it (404).
    pub async fn answer_user_question(
        &self,
        session_id: &str,
        request_id: &str,
        answer: &str,
    ) -> Result<bool> {
        let path = format!("/api/sessions/{session_id}/mcp-requests/{request_id}");
        let resp = self
            .http
            .post(self.url(&path))
            .json(&serde_json::json!({ "answer": answer }))
            .send()
            .await?;
        if resp.status() == reqwest::StatusCode::NOT_FOUND {
            return Ok(false);
        }
        let _: serde_json::Value = Self::parse_response(resp).await?;
        Ok(true)
    }

    pub async fn enqueue_message(
        &self,
        session_id: &str,
        text: String,
        images: Option<Vec<ImageAttachment>>,
    ) -> Result<Vec<QueuedMessageItem>> {
        let path = format!("/api/sessions/{session_id}/queue");
        let payload = SendMessageRequest { text, images };
        let resp = self
            .http
            .post(self.url(&path))
            .json(&payload)
            .send()
            .await?;
        let val: serde_json::Value = Self::parse_response(resp).await?;
        let queue = val
            .get("queue")
            .cloned()
            .map(serde_json::from_value)
            .transpose()?
            .unwrap_or_default();
        Ok(queue)
    }

    pub async fn remove_queued_message(
        &self,
        session_id: &str,
        queue_id: &str,
    ) -> Result<Vec<QueuedMessageItem>> {
        Ok(self
            .remove_queued_message_status(session_id, queue_id)
            .await?
            .queue)
    }

    pub async fn remove_queued_message_status(
        &self,
        session_id: &str,
        queue_id: &str,
    ) -> Result<RemoveQueuedResponse> {
        let url = self.api_url(&["api", "sessions", session_id, "queue", queue_id])?;
        let resp = self.http.delete(url).send().await?;
        Self::parse_response(resp).await
    }

    /// Runs the message in a parallel agent without interrupting the active turn.
    pub async fn send_side(
        &self,
        session_id: &str,
        text: String,
        images: Option<Vec<ImageAttachment>>,
    ) -> Result<SendSideResponse> {
        let url = self.api_url(&["api", "sessions", session_id, "side"])?;
        let payload = SendMessageRequest { text, images };
        let resp = self.http.post(url).json(&payload).send().await?;
        Self::parse_response(resp).await
    }

    pub async fn cancel_side(&self, session_id: &str, side_id: &str) -> Result<CancelSideResponse> {
        let url = self.api_url(&["api", "sessions", session_id, "side", side_id, "cancel"])?;
        let resp = self.http.post(url).send().await?;
        Self::parse_response(resp).await
    }

    pub async fn side_diff(&self, session_id: &str, side_id: &str) -> Result<SideDiffResponse> {
        let url = self.api_url(&["api", "sessions", session_id, "side", side_id, "diff"])?;
        let resp = self.http.get(url).send().await?;
        Self::parse_response(resp).await
    }

    pub async fn discard_side_worktree(
        &self,
        session_id: &str,
        side_id: &str,
    ) -> Result<DiscardSideWorktreeResponse> {
        let url = self.api_url(&["api", "sessions", session_id, "side", side_id, "worktree"])?;
        let resp = self.http.delete(url).send().await?;
        Self::parse_response(resp).await
    }

    pub async fn interrupt_and_send(
        &self,
        session_id: &str,
        text: Option<String>,
        images: Option<Vec<ImageAttachment>>,
    ) -> Result<Vec<QueuedMessageItem>> {
        let path = format!("/api/sessions/{session_id}/interrupt-send");
        let mut body = serde_json::Map::new();
        if let Some(t) = text {
            body.insert("text".into(), serde_json::Value::String(t));
        }
        if let Some(imgs) = images {
            body.insert("images".into(), serde_json::to_value(imgs)?);
        }
        let resp = self.http.post(self.url(&path)).json(&body).send().await?;
        let val: serde_json::Value = Self::parse_response(resp).await?;
        let queue = val
            .get("queue")
            .cloned()
            .map(serde_json::from_value)
            .transpose()?
            .unwrap_or_default();
        Ok(queue)
    }

    pub async fn get_models(
        &self,
        agent: AgentType,
        billing_mode: Option<NativeBillingMode>,
    ) -> Result<ModelsResponse> {
        let mut req = self
            .http
            .get(self.url("/api/models"))
            .query(&[("agent", agent.as_str())]);
        // The daemon rejects billingMode for non-native agents.
        if let (AgentType::Native, Some(mode)) = (agent, billing_mode) {
            req = req.query(&[("billingMode", mode.as_str())]);
        }
        Self::parse_response(req.send().await?).await
    }

    pub async fn get_native_config(&self) -> Result<NativeConfigInfo> {
        let resp = self.http.get(self.url("/api/native/config")).send().await?;
        Self::parse_response(resp).await
    }

    pub async fn update_native_config(
        &self,
        req: &UpdateNativeConfigRequest,
    ) -> Result<NativeConfigInfo> {
        let resp = self
            .http
            .put(self.url("/api/native/config"))
            .json(req)
            .send()
            .await?;
        Self::parse_response(resp).await
    }

    pub async fn get_provider_keys(&self) -> Result<ProviderKeysResponse> {
        let resp = self
            .http
            .get(self.url("/api/providers/keys"))
            .send()
            .await?;
        Self::parse_response(resp).await
    }

    pub async fn set_provider_key(
        &self,
        agent: AgentType,
        api_key: Option<&str>,
    ) -> Result<ProviderKeysResponse> {
        let path = format!("/api/providers/keys/{}", agent.as_str());
        let body = serde_json::json!({ "apiKey": api_key });
        let resp = self.http.put(self.url(&path)).json(&body).send().await?;
        Self::parse_response(resp).await
    }

    pub async fn get_extensions(&self, agent: AgentType) -> Result<ExtensionsResponse> {
        let resp = self
            .http
            .get(self.url("/api/extensions"))
            // `skills=1` adds the agy skills; other agents and older daemons ignore it.
            .query(&[("agent", agent.as_str()), ("skills", "1")])
            .send()
            .await?;
        Self::parse_response(resp).await
    }

    pub async fn get_extensions_catalog(&self, agent: AgentType) -> Result<ExtensionsResponse> {
        let resp = self
            .http
            .get(self.url("/api/extensions/catalog"))
            .query(&[("agent", agent.as_str())])
            .send()
            .await?;
        Self::parse_response(resp).await
    }

    /// `None` when the daemon predates the shared extensions API.
    pub async fn get_shared_extensions(&self) -> Result<Option<SharedExtensionsResponse>> {
        let resp = self
            .http
            .get(self.url("/api/extensions/shared"))
            .send()
            .await?;
        if resp.status() == reqwest::StatusCode::NOT_FOUND {
            return Ok(None);
        }
        Self::parse_response(resp).await.map(Some)
    }

    pub async fn toggle_shared_extension(
        &self,
        payload: &ToggleSharedExtensionRequest,
    ) -> Result<SharedExtensionsResponse> {
        let resp = self
            .http
            .post(self.url("/api/extensions/shared/toggle"))
            .json(payload)
            .send()
            .await?;
        Self::parse_response(resp).await
    }

    pub async fn create_shared_skill(
        &self,
        payload: &CreateSharedSkillRequest,
    ) -> Result<SharedExtensionsResponse> {
        let resp = self
            .http
            .post(self.url("/api/skills"))
            .json(payload)
            .send()
            .await?;
        Self::parse_response(resp).await
    }

    pub async fn get_mcp_servers(&self) -> Result<ManagedMcpConfig> {
        let resp = self.http.get(self.url("/api/mcp/servers")).send().await?;
        Self::parse_response(resp).await
    }

    pub async fn put_mcp_servers(&self, cfg: &ManagedMcpConfig) -> Result<ManagedMcpConfig> {
        let resp = self
            .http
            .put(self.url("/api/mcp/servers"))
            .json(cfg)
            .send()
            .await?;
        Self::parse_response(resp).await
    }

    pub async fn toggle_extension(
        &self,
        payload: &ToggleExtensionRequest,
    ) -> Result<ExtensionsResponse> {
        let resp = self
            .http
            .post(self.url("/api/extensions/toggle"))
            .json(payload)
            .send()
            .await?;
        Self::parse_response(resp).await
    }

    pub async fn get_quota(&self, refresh: bool) -> Result<QuotaResponse> {
        let mut req = self.http.get(self.url("/api/quota"));
        if refresh {
            req = req.query(&[("refresh", "1")]);
        }
        let resp = req.send().await?;
        Self::parse_response(resp).await
    }

    pub async fn get_system(&self) -> Result<SystemMetricsResponse> {
        let resp = self.http.get(self.url("/api/system")).send().await?;
        Self::parse_response(resp).await
    }

    pub async fn update_energy_settings(
        &self,
        req: &UpdateEnergySettingsRequest,
    ) -> Result<SystemMetricsResponse> {
        let resp = self
            .http
            .patch(self.url("/api/system/energy"))
            .json(req)
            .send()
            .await?;
        Self::parse_response(resp).await
    }

    pub async fn update_keep_awake(&self, enabled: bool) -> Result<SystemMetricsResponse> {
        let resp = self
            .http
            .patch(self.url("/api/system/keep-awake"))
            .json(&UpdateKeepAwakeRequest { enabled })
            .send()
            .await?;
        Self::parse_response(resp).await
    }

    pub async fn mark_notifications_read(&self, req: &MarkNotificationsReadRequest) -> Result<()> {
        let resp = self
            .http
            .post(self.url("/api/notifications/read"))
            .json(req)
            .send()
            .await?;
        let status = resp.status();
        if !status.is_success() {
            let txt = resp.text().await.unwrap_or_default();
            return Err(anyhow!("HTTP {}: {}", status.as_u16(), txt));
        }
        Ok(())
    }

    pub async fn open_in_obsidian(
        &self,
        path: &str,
        project: Option<&str>,
    ) -> Result<OpenObsidianResponse> {
        let payload = OpenObsidianRequest {
            path: path.to_string(),
            project: project.map(str::to_string),
        };
        let resp = self
            .http
            .post(self.url("/api/obsidian/open"))
            .json(&payload)
            .send()
            .await?;
        Self::parse_response(resp).await
    }

    pub async fn list_schedules(&self) -> Result<Vec<ScheduleJob>> {
        let resp = self.http.get(self.url("/api/schedules")).send().await?;
        let parsed: ScheduleListResponse = Self::parse_response(resp).await?;
        Ok(parsed.jobs)
    }

    #[allow(dead_code)]
    pub async fn get_schedule(&self, id: &str) -> Result<ScheduleJob> {
        let url = self.api_url(&["api", "schedules", id])?;
        let resp = self.http.get(url).send().await?;
        Self::parse_response(resp).await
    }

    /// GitHub repos behind the remotes of a folder; `None` when the daemon is too old to tell.
    pub async fn schedule_github_repos(&self, cwd: &str) -> Result<Option<Vec<String>>> {
        #[derive(serde::Deserialize)]
        struct Response {
            repos: Vec<String>,
        }
        let mut url = self.api_url(&["api", "schedules", "github-repos"])?;
        url.query_pairs_mut().append_pair("cwd", cwd);
        let resp = self.http.get(url).send().await?;
        // Older daemons take the path for a schedule id and answer 404.
        if resp.status() == reqwest::StatusCode::NOT_FOUND {
            return Ok(None);
        }
        let parsed: Response = Self::parse_response(resp).await?;
        Ok(Some(parsed.repos))
    }

    pub async fn create_schedule(&self, req: &CreateScheduleRequest) -> Result<ScheduleJob> {
        let resp = self
            .http
            .post(self.url("/api/schedules"))
            .json(req)
            .send()
            .await?;
        Self::parse_response(resp).await
    }

    pub async fn update_schedule(
        &self,
        id: &str,
        req: &UpdateScheduleRequest,
    ) -> Result<ScheduleJob> {
        let url = self.api_url(&["api", "schedules", id])?;
        let resp = self.http.patch(url).json(req).send().await?;
        Self::parse_response(resp).await
    }

    pub async fn delete_schedule(&self, id: &str) -> Result<()> {
        let url = self.api_url(&["api", "schedules", id])?;
        let resp = self.http.delete(url).send().await?;
        let status = resp.status();
        if !status.is_success() {
            let body = resp.text().await.unwrap_or_default();
            if let Ok(v) = serde_json::from_str::<serde_json::Value>(&body)
                && let Some(msg) = v.get("error").and_then(|e| e.as_str())
            {
                return Err(anyhow!("HTTP {}: {}", status.as_u16(), msg));
            }
            return Err(anyhow!("HTTP {}: {}", status.as_u16(), body));
        }
        Ok(())
    }

    pub async fn pause_schedule(&self, id: &str) -> Result<ScheduleJob> {
        let url = self.api_url(&["api", "schedules", id, "pause"])?;
        let resp = self.http.post(url).send().await?;
        Self::parse_response(resp).await
    }

    pub async fn resume_schedule(&self, id: &str) -> Result<ScheduleJob> {
        let url = self.api_url(&["api", "schedules", id, "resume"])?;
        let resp = self.http.post(url).send().await?;
        Self::parse_response(resp).await
    }

    /// Approves or rejects the pending external GitHub item of a schedule.
    pub async fn decide_external_approval(
        &self,
        id: &str,
        key: &str,
        approve: bool,
    ) -> std::result::Result<ScheduleJob, ExternalApprovalFailure> {
        let fail = |e: anyhow::Error| ExternalApprovalFailure::Error(e.to_string());
        let url = self
            .api_url(&["api", "schedules", id, "external-approval"])
            .map_err(fail)?;
        let decision = if approve { "approve" } else { "reject" };
        let resp = self
            .http
            .post(url)
            .json(&serde_json::json!({ "key": key, "decision": decision }))
            .send()
            .await
            .map_err(|e| fail(e.into()))?;
        let conflict = resp.status().as_u16() == 409;
        Self::parse_response(resp).await.map_err(|e| {
            if conflict {
                ExternalApprovalFailure::NoLongerPending
            } else {
                fail(e)
            }
        })
    }

    /// Triggers a schedule. A benign preflight outcome (nothing eligible to run) is
    /// reported as [`RunNowFailure::NothingToRun`] rather than as an error.
    pub async fn run_schedule(&self, id: &str) -> std::result::Result<ScheduleRun, RunNowFailure> {
        let url = self
            .api_url(&["api", "schedules", id, "run"])
            .map_err(|e| RunNowFailure::Error(e.to_string()))?;
        let resp = self
            .http
            .post(url)
            .send()
            .await
            .map_err(|e| RunNowFailure::Error(e.to_string()))?;
        let status = resp.status();
        if !status.is_success() {
            let body = resp.text().await.unwrap_or_default();
            return Err(classify_run_failure(status.as_u16(), &body));
        }
        resp.json::<ScheduleRun>()
            .await
            .map_err(|e| RunNowFailure::Error(e.to_string()))
    }

    pub async fn list_schedule_runs(&self, id: &str) -> Result<Vec<ScheduleRun>> {
        let url = self.api_url(&["api", "schedules", id, "runs"])?;
        let resp = self.http.get(url).send().await?;
        let parsed: ScheduleRunsResponse = Self::parse_response(resp).await?;
        Ok(parsed.runs)
    }

    pub async fn get_schedule_held_issues(&self, id: &str) -> Result<Vec<HeldIssue>> {
        let url = self.api_url(&["api", "schedules", id, "held-issues"])?;
        let resp = self.http.get(url).send().await?;
        let parsed: HeldIssuesResponse = Self::parse_response(resp).await?;
        Ok(parsed.held_issues)
    }

    pub async fn release_schedule_held_issue(
        &self,
        id: &str,
        issue_number: u64,
        confirm_unpublished: bool,
    ) -> std::result::Result<ReleaseHeldIssueResponse, ReleaseHeldIssueFailure> {
        let issue = issue_number.to_string();
        let url = self
            .api_url(&["api", "schedules", id, "held-issues", &issue, "release"])
            .map_err(|e| ReleaseHeldIssueFailure::Error(e.to_string()))?;
        let resp = self
            .http
            .post(url)
            .json(&serde_json::json!({ "confirmUnpublished": confirm_unpublished }))
            .send()
            .await
            .map_err(|e| ReleaseHeldIssueFailure::Error(e.to_string()))?;
        let status = resp.status();
        if !status.is_success() {
            let body = resp.text().await.unwrap_or_default();
            return Err(classify_release_held_issue_failure(status.as_u16(), &body));
        }
        resp.json::<ReleaseHeldIssueResponse>()
            .await
            .map_err(|e| ReleaseHeldIssueFailure::Error(e.to_string()))
    }

    pub fn spawn_schedules_stream(
        &self,
        rt: &tokio::runtime::Handle,
        tx: mpsc::UnboundedSender<ScheduleStreamEvent>,
        repaint: Option<egui::Context>,
    ) -> tokio::task::JoinHandle<()> {
        let base_url = self.base_url.clone();
        let token = self.token.clone();

        rt.spawn(async move {
            let notify = |ctx: &Option<egui::Context>| {
                if let Some(c) = ctx {
                    c.request_repaint();
                }
            };
            let mut backoff_secs = 1u64;
            loop {
                if let Ok(ws_url) = build_schedules_ws_url(&base_url)
                    && let Ok(mut request) = ws_url.into_client_request()
                {
                    if let Ok(val) = format!("Bearer {token}").parse() {
                        request.headers_mut().insert("Authorization", val);
                    }
                    if let Ok((ws_stream, _)) = connect_async(request).await {
                        backoff_secs = 1;
                        let (_, mut read) = ws_stream.split();
                        while let Some(msg) = read.next().await {
                            match msg {
                                Ok(Message::Text(text)) => {
                                    if let Ok(ev) =
                                        serde_json::from_str::<ScheduleStreamEvent>(&text)
                                    {
                                        if tx.send(ev).is_err() {
                                            return;
                                        }
                                        notify(&repaint);
                                    }
                                }
                                Ok(Message::Close(_)) | Err(_) => break,
                                Ok(_) => {}
                            }
                        }
                    }
                }
                if tx.is_closed() {
                    return;
                }
                tokio::time::sleep(std::time::Duration::from_secs(backoff_secs)).await;
                backoff_secs = (backoff_secs.saturating_mul(2)).min(15);
            }
        })
    }

    pub fn spawn_notifications_stream(
        &self,
        rt: &tokio::runtime::Handle,
        tx: mpsc::UnboundedSender<NotificationStreamEvent>,
        repaint: Option<egui::Context>,
    ) -> tokio::task::JoinHandle<()> {
        let base_url = self.base_url.clone();
        let token = self.token.clone();

        rt.spawn(async move {
            let notify = |ctx: &Option<egui::Context>| {
                if let Some(c) = ctx {
                    c.request_repaint();
                }
            };
            loop {
                if let Ok(ws_url) = build_notifications_ws_url(&base_url)
                    && let Ok(mut request) = ws_url.into_client_request()
                {
                    if let Ok(val) = format!("Bearer {token}").parse() {
                        request.headers_mut().insert("Authorization", val);
                    }
                    if let Ok((ws_stream, _)) = connect_async(request).await {
                        let (_, mut read) = ws_stream.split();
                        while let Some(msg) = read.next().await {
                            match msg {
                                Ok(Message::Text(text)) => {
                                    if let Ok(ev) =
                                        serde_json::from_str::<NotificationStreamEvent>(&text)
                                    {
                                        if tx.send(ev).is_err() {
                                            return;
                                        }
                                        notify(&repaint);
                                    }
                                }
                                Ok(Message::Close(_)) | Err(_) => break,
                                Ok(_) => {}
                            }
                        }
                    }
                }
                if tx.is_closed() {
                    return;
                }
                tokio::time::sleep(std::time::Duration::from_secs(3)).await;
            }
        })
    }

    pub fn spawn_stream(
        &self,
        rt: &tokio::runtime::Handle,
        session_id: String,
        since_seq: u64,
        tx: mpsc::UnboundedSender<StreamSignal>,
        repaint: Option<egui::Context>,
    ) -> tokio::task::JoinHandle<()> {
        let base_url = self.base_url.clone();
        let token = self.token.clone();

        rt.spawn(async move {
            let emit = |signal: StreamSignal| {
                let ok = tx.send(signal).is_ok();
                if let Some(ref ctx) = repaint {
                    ctx.request_repaint();
                }
                ok
            };
            let mut last_seq = since_seq;
            let mut attempt = 0;
            loop {
                match run_stream_once(
                    &base_url,
                    &token,
                    &session_id,
                    &mut last_seq,
                    &mut attempt,
                    &emit,
                )
                .await
                {
                    StreamEnd::ReceiverGone => return,
                    StreamEnd::Fatal(reason) => {
                        emit(StreamSignal::Disconnected { session_id, reason });
                        return;
                    }
                    StreamEnd::SessionLost(reason) => {
                        emit(StreamSignal::SessionLost { session_id, reason });
                        return;
                    }
                    StreamEnd::Retry(reason) => {
                        if !emit(StreamSignal::Reconnecting {
                            session_id: session_id.clone(),
                            reason,
                        }) {
                            return;
                        }
                    }
                }
                tokio::time::sleep(reconnect_delay(attempt)).await;
                attempt += 1;
            }
        })
    }
}

pub fn build_ws_url(base_url: &str, session_id: &str, since_seq: u64) -> Result<String> {
    let mut url = Url::parse(base_url).context("Invalid daemon base URL")?;
    let ws_scheme = match url.scheme() {
        "https" => "wss".to_string(),
        "http" => "ws".to_string(),
        other => other.to_string(),
    };
    url.set_scheme(&ws_scheme)
        .map_err(|_| anyhow!("Failed to convert scheme to websocket"))?;
    url.set_path(&format!("/api/sessions/{session_id}/stream"));
    url.set_query(Some(&format!("sinceSeq={since_seq}")));
    Ok(url.to_string())
}

pub fn build_notifications_ws_url(base_url: &str) -> Result<String> {
    let mut url = Url::parse(base_url).context("Invalid daemon base URL")?;
    let ws_scheme = match url.scheme() {
        "https" => "wss".to_string(),
        "http" => "ws".to_string(),
        other => other.to_string(),
    };
    url.set_scheme(&ws_scheme)
        .map_err(|_| anyhow!("Failed to convert scheme to websocket"))?;
    url.set_path("/api/notifications/stream");
    url.set_query(None);
    Ok(url.to_string())
}

pub fn build_schedules_ws_url(base_url: &str) -> Result<String> {
    let mut url = Url::parse(base_url).context("Invalid daemon base URL")?;
    let ws_scheme = match url.scheme() {
        "https" => "wss".to_string(),
        "http" => "ws".to_string(),
        other => other.to_string(),
    };
    url.set_scheme(&ws_scheme)
        .map_err(|_| anyhow!("Failed to convert scheme to websocket"))?;
    url.set_path("/api/schedules/stream");
    url.set_query(None);
    Ok(url.to_string())
}

#[derive(Debug, Clone, PartialEq)]
pub enum ExternalApprovalFailure {
    /// HTTP 409: the item was already decided or replaced.
    NoLongerPending,
    Error(String),
}

/// Why an issue is currently held by an issue-worker run.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HeldIssueReason {
    InProgress,
    CompletedWorktree,
    UnpublishedWork,
    LiveChat,
}

/// An issue currently held from being picked up again by an issue-worker schedule.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HeldIssue {
    pub issue_number: u64,
    /// "pr" for pull requests; absent means issue.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub item_kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub issue_title: Option<String>,
    pub run_id: String,
    pub job_id: String,
    pub job_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    pub run_status: ScheduleRunStatus,
    pub started_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub finished_at: Option<i64>,
    pub reason: HeldIssueReason,
    pub has_unpublished_work: bool,
    pub releasable: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree_path: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HeldIssuesResponse {
    pub held_issues: Vec<HeldIssue>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReleaseHeldIssueResponse {
    pub released: bool,
    pub issue_number: u64,
    pub held_issues: Vec<HeldIssue>,
}

/// Daemon error code returned when a held issue cannot be released because a run is active.
const HELD_ISSUE_IN_PROGRESS_CODE: &str = "in_progress";
/// Daemon error code returned when releasing requires confirmation of unpublished work.
const HELD_ISSUE_UNPUBLISHED_CONFIRM_CODE: &str = "unpublished_work_confirmation_required";

/// Structured failure for `POST /api/schedules/:id/held-issues/:issueNumber/release`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ReleaseHeldIssueFailure {
    /// 409 `in_progress`
    InProgress(String),
    /// 409 `unpublished_work_confirmation_required`
    UnpublishedWorkConfirmationRequired(String),
    /// Any other failure; never exposes a raw `HTTP <code>:` prefix.
    Error(String),
}

/// Maps a non-2xx release response to a structured [`ReleaseHeldIssueFailure`].
pub fn classify_release_held_issue_failure(status: u16, body: &str) -> ReleaseHeldIssueFailure {
    let parsed: serde_json::Value = serde_json::from_str(body).unwrap_or_default();
    let field = |name: &str| {
        parsed
            .get(name)
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    };
    let message = field("error");
    if status == 409 {
        match field("code").as_deref() {
            Some(HELD_ISSUE_IN_PROGRESS_CODE) => {
                return ReleaseHeldIssueFailure::InProgress(
                    message.unwrap_or_else(|| "Cannot release while a run is in progress.".into()),
                );
            }
            Some(HELD_ISSUE_UNPUBLISHED_CONFIRM_CODE) => {
                return ReleaseHeldIssueFailure::UnpublishedWorkConfirmationRequired(
                    message.unwrap_or_else(|| {
                        "This worktree has uncommitted or unpushed changes.".into()
                    }),
                );
            }
            _ => {}
        }
    }
    ReleaseHeldIssueFailure::Error(message.unwrap_or_else(|| {
        let text = body.trim();
        if text.is_empty() || text.starts_with('<') {
            format!("The daemon could not release the issue (status {status}).")
        } else {
            text.to_string()
        }
    }))
}

/// Daemon error code for "the issue-worker preflight found nothing to work on".
const NO_ELIGIBLE_ISSUES_CODE: &str = "no_eligible_issues";

/// Why a manual "Run now" did not start a run.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RunNowFailure {
    /// Expected outcome (e.g. no eligible issues); shown as an informational notice.
    NothingToRun(String),
    /// Real failure; shown as an error.
    Error(String),
}

/// Maps a non-2xx `POST /api/schedules/:id/run` response to a user-facing failure,
/// never exposing the raw `HTTP <code>:` prefix.
pub fn classify_run_failure(status: u16, body: &str) -> RunNowFailure {
    let parsed: serde_json::Value = serde_json::from_str(body).unwrap_or_default();
    let field = |name: &str| {
        parsed
            .get(name)
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    };
    let message = field("error");
    if field("code").as_deref() == Some(NO_ELIGIBLE_ISSUES_CODE) {
        let base = message.unwrap_or_else(|| "No eligible open issues".to_string());
        return RunNowFailure::NothingToRun(match field("detail") {
            Some(detail) => format!("{base}. Skipped: {detail}."),
            None => format!("{base}."),
        });
    }
    RunNowFailure::Error(message.unwrap_or_else(|| {
        let text = body.trim();
        if text.is_empty() || text.starts_with('<') {
            format!("The daemon could not start the run (status {status}).")
        } else {
            text.to_string()
        }
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn run_failure_without_eligible_issues_is_informational() {
        let body = r#"{"error":"No eligible open issues (checked 6, skipped 6)","code":"no_eligible_issues","detail":"4 with an open PR, 2 not matching labels"}"#;
        assert_eq!(
            classify_run_failure(409, body),
            RunNowFailure::NothingToRun(
                "No eligible open issues (checked 6, skipped 6). Skipped: 4 with an open PR, 2 not matching labels."
                    .to_string()
            )
        );
        let no_detail = r#"{"error":"No eligible open issues (checked 0, skipped 0)","code":"no_eligible_issues"}"#;
        assert_eq!(
            classify_run_failure(409, no_detail),
            RunNowFailure::NothingToRun("No eligible open issues (checked 0, skipped 0).".into())
        );
    }

    #[test]
    fn run_failure_messages_never_expose_http_prefix() {
        let busy = r#"{"error":"Schedule \"a\" is already running"}"#;
        assert_eq!(
            classify_run_failure(409, busy),
            RunNowFailure::Error("Schedule \"a\" is already running".into())
        );
        for failure in [
            classify_run_failure(502, ""),
            classify_run_failure(500, "<html>boom</html>"),
        ] {
            let RunNowFailure::Error(msg) = failure else {
                panic!("expected an error");
            };
            assert!(!msg.starts_with("HTTP"), "{msg}");
        }
        assert_eq!(
            classify_run_failure(500, "plain failure"),
            RunNowFailure::Error("plain failure".into())
        );
    }

    #[test]
    fn held_issue_types_deserialize_and_classify_conflicts() {
        let parsed: HeldIssuesResponse = serde_json::from_value(serde_json::json!({
            "heldIssues": [
                {
                    "issueNumber": 42,
                    "issueTitle": "Fix race condition",
                    "runId": "r1",
                    "jobId": "j1",
                    "jobName": "Issue worker",
                    "sessionId": "s1",
                    "runStatus": "completed",
                    "startedAt": 1_700_000_000_000i64,
                    "finishedAt": 1_700_000_060_000i64,
                    "reason": "completed_worktree",
                    "hasUnpublishedWork": true,
                    "releasable": true,
                    "worktreePath": "/tmp/wt-42"
                }
            ]
        }))
        .unwrap();
        assert_eq!(parsed.held_issues.len(), 1);
        assert_eq!(parsed.held_issues[0].issue_number, 42);
        assert_eq!(
            parsed.held_issues[0].reason,
            HeldIssueReason::CompletedWorktree
        );
        assert!(parsed.held_issues[0].has_unpublished_work);
        assert!(parsed.held_issues[0].releasable);

        let release_resp: ReleaseHeldIssueResponse = serde_json::from_value(serde_json::json!({
            "released": true,
            "issueNumber": 42,
            "heldIssues": []
        }))
        .unwrap();
        assert!(release_resp.released);
        assert_eq!(release_resp.issue_number, 42);
        assert!(release_resp.held_issues.is_empty());

        for (raw, expected) in [
            (r#""in_progress""#, HeldIssueReason::InProgress),
            (
                r#""completed_worktree""#,
                HeldIssueReason::CompletedWorktree,
            ),
            (r#""unpublished_work""#, HeldIssueReason::UnpublishedWork),
            (r#""live_chat""#, HeldIssueReason::LiveChat),
        ] {
            assert_eq!(
                serde_json::from_str::<HeldIssueReason>(raw).unwrap(),
                expected
            );
        }

        assert_eq!(
            classify_release_held_issue_failure(
                409,
                r#"{"error":"Run is active","code":"in_progress"}"#
            ),
            ReleaseHeldIssueFailure::InProgress("Run is active".into())
        );
        assert_eq!(
            classify_release_held_issue_failure(
                409,
                r#"{"error":"Worktree is dirty","code":"unpublished_work_confirmation_required"}"#
            ),
            ReleaseHeldIssueFailure::UnpublishedWorkConfirmationRequired(
                "Worktree is dirty".into()
            )
        );
        assert_eq!(
            classify_release_held_issue_failure(409, r#"{"error":"Other conflict"}"#),
            ReleaseHeldIssueFailure::Error("Other conflict".into())
        );
        assert_eq!(
            classify_release_held_issue_failure(500, "<html>boom</html>"),
            ReleaseHeldIssueFailure::Error(
                "The daemon could not release the issue (status 500).".into()
            )
        );
    }

    #[tokio::test]
    async fn release_held_issue_posts_confirm_flag_and_preserves_409_codes() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let mut requests = Vec::new();
            for (status, body) in [
                ("200 OK", r#"{"heldIssues":[]}"#),
                (
                    "409 Conflict",
                    r#"{"error":"Dirty worktree","code":"unpublished_work_confirmation_required"}"#,
                ),
                (
                    "200 OK",
                    r#"{"released":true,"issueNumber":7,"heldIssues":[]}"#,
                ),
            ] {
                let (mut sock, _) = listener.accept().await.unwrap();
                let mut buf = vec![0u8; 4096];
                let n = sock.read(&mut buf).await.unwrap();
                requests.push(String::from_utf8_lossy(&buf[..n]).to_string());
                let resp = format!(
                    "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                sock.write_all(resp.as_bytes()).await.unwrap();
            }
            requests
        });

        let client = DaemonClient::new(&AppConfig {
            base_url: format!("http://{addr}"),
            auth_token: "test".into(),
            projects_root: None,
        })
        .unwrap();

        let listed = client.get_schedule_held_issues("job-1").await.unwrap();
        assert!(listed.is_empty());

        let err = client
            .release_schedule_held_issue("job-1", 7, false)
            .await
            .unwrap_err();
        assert_eq!(
            err,
            ReleaseHeldIssueFailure::UnpublishedWorkConfirmationRequired("Dirty worktree".into())
        );

        let ok = client
            .release_schedule_held_issue("job-1", 7, true)
            .await
            .unwrap();
        assert!(ok.released);
        assert_eq!(ok.issue_number, 7);

        let reqs = server.await.unwrap();
        assert!(reqs[0].starts_with("GET /api/schedules/job-1/held-issues "));
        assert!(reqs[1].starts_with("POST /api/schedules/job-1/held-issues/7/release "));
        assert!(
            reqs[1].contains(r#""confirmUnpublished":false"#),
            "{}",
            reqs[1]
        );
        assert!(
            reqs[2].contains(r#""confirmUnpublished":true"#),
            "{}",
            reqs[2]
        );
    }

    use futures_util::SinkExt;
    use tokio::net::TcpListener;
    use tokio_tungstenite::tungstenite::handshake::server::{Request, Response};
    use tokio_tungstenite::tungstenite::protocol::CloseFrame;

    #[test]
    fn reconnect_delay_backs_off_up_to_ten_seconds() {
        assert_eq!(reconnect_delay(0).as_millis(), 1500);
        assert_eq!(reconnect_delay(1).as_millis(), 2250);
        assert_eq!(reconnect_delay(50).as_millis(), 10_000);
    }

    #[tokio::test]
    async fn stream_resumes_from_last_seq_and_stops_when_session_is_lost() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let mut uris = Vec::new();
            while uris.len() < 2 {
                let (tcp, _) = listener.accept().await.unwrap();
                #[allow(clippy::result_large_err)]
                let on_request = |req: &Request, resp: Response| {
                    uris.push(req.uri().to_string());
                    Ok(resp)
                };
                // Local port scanners may hit the listener with plain HTTP: skip them.
                let Ok(mut ws) = tokio_tungstenite::accept_hdr_async(tcp, on_request).await else {
                    continue;
                };
                if uris.len() == 1 {
                    let event =
                        r#"{"seq":7,"timestamp":"t","event":{"type":"text_delta","text":"hi"}}"#;
                    ws.send(Message::text(event)).await.unwrap();
                    // Dropped without a close frame, like a daemon crash.
                } else {
                    let frame = CloseFrame {
                        code: CloseCode::Policy,
                        reason: "Session not found".into(),
                    };
                    ws.close(Some(frame)).await.unwrap();
                    while ws.next().await.is_some() {}
                }
            }
            uris
        });

        let client = DaemonClient::new(&AppConfig {
            base_url: format!("http://{addr}"),
            auth_token: "test".into(),
            projects_root: None,
        })
        .unwrap();
        let (tx, mut rx) = mpsc::unbounded_channel();
        client.spawn_stream(&tokio::runtime::Handle::current(), "s1".into(), 3, tx, None);

        let mut seen = Vec::new();
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(8);
        while let Some(signal) = tokio::time::timeout_at(deadline, rx.recv())
            .await
            .unwrap_or_else(|_| panic!("stream stalled after {seen:?}"))
        {
            seen.push(match signal {
                StreamSignal::Connected { .. } => "connected".to_string(),
                StreamSignal::Event { event, .. } => format!("event {}", event.seq),
                StreamSignal::Reconnecting { .. } => "reconnecting".to_string(),
                StreamSignal::SessionLost { reason, .. } => format!("lost: {reason}"),
                StreamSignal::Disconnected { reason, .. } => format!("gone: {reason}"),
            });
        }
        assert_eq!(
            seen,
            [
                "connected",
                "event 7",
                "reconnecting",
                "connected",
                "lost: Session not found"
            ]
        );
        let uris = server.await.unwrap();
        assert!(uris[0].ends_with("sinceSeq=3"));
        assert!(uris[1].ends_with("sinceSeq=7"));
    }

    #[test]
    fn api_url_percent_encodes_special_path_segments() {
        let client = DaemonClient::new(&AppConfig {
            base_url: "http://127.0.0.1:7890/".into(),
            auth_token: "test".into(),
            projects_root: None,
        })
        .unwrap();
        let url = client
            .api_url(&["api", "sessions", "a/b?c#d", "side", "id 1%2", "cancel"])
            .unwrap();
        assert_eq!(
            url.as_str(),
            "http://127.0.0.1:7890/api/sessions/a%2Fb%3Fc%23d/side/id%201%252/cancel"
        );
        let q_url = client
            .api_url(&["api", "sessions", "s1", "queue", "q/1?x#y"])
            .unwrap();
        assert_eq!(
            q_url.as_str(),
            "http://127.0.0.1:7890/api/sessions/s1/queue/q%2F1%3Fx%23y"
        );
        // Dot segments are rejected instead of traversing paths.
        assert!(client.api_url(&["api", "sessions", "..", "side"]).is_err());
        assert!(client.api_url(&["api", "sessions", ".", "side"]).is_err());
    }

    #[test]
    fn schedules_ws_and_rest_urls() {
        assert_eq!(
            build_schedules_ws_url("http://127.0.0.1:7890").unwrap(),
            "ws://127.0.0.1:7890/api/schedules/stream"
        );
        assert_eq!(
            build_schedules_ws_url("https://tillr.example.com/").unwrap(),
            "wss://tillr.example.com/api/schedules/stream"
        );
        let client = DaemonClient::new(&AppConfig {
            base_url: "http://127.0.0.1:7890/".into(),
            auth_token: "test".into(),
            projects_root: None,
        })
        .unwrap();
        assert_eq!(
            client
                .api_url(&["api", "schedules", "job/1?a#b", "runs"])
                .unwrap()
                .as_str(),
            "http://127.0.0.1:7890/api/schedules/job%2F1%3Fa%23b/runs"
        );
    }
}
