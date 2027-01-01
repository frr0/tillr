use crate::config::TuiConfig;
use crate::protocol::*;
use crate::schedules::{
    ApprovalFailure, CreateScheduleRequest, HeldIssue, HeldIssuesResponse, ScheduleJob,
    ScheduleListResponse, ScheduleRun, ScheduleRunsResponse, ScheduleStreamEvent,
    UpdateScheduleRequest,
};
use anyhow::{Context, Result, anyhow};
use futures_util::StreamExt;
use reqwest::header::{AUTHORIZATION, HeaderMap, HeaderValue};
use serde::de::DeserializeOwned;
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

/// A failed browse call; the status tells an old daemon (404) or an expired preview (410) apart.
#[derive(Debug, Clone)]
pub struct BrowseError {
    pub status: Option<u16>,
    pub message: String,
}

#[derive(Debug)]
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
    SessionLost,
    ReceiverGone,
}

/// 1.5s growing by 1.5x per attempt up to 10s, same policy as the desktop and mobile clients.
pub fn reconnect_delay(attempt: u32) -> std::time::Duration {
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
    tx: &mpsc::UnboundedSender<StreamSignal>,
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
    if tx
        .send(StreamSignal::Connected {
            session_id: session_id.to_string(),
        })
        .is_err()
    {
        return StreamEnd::ReceiverGone;
    }

    while let Some(msg) = stream.next().await {
        match msg {
            Ok(Message::Text(text)) => {
                // Reset only once data flows, so an accept-then-drop daemon still backs off.
                *attempt = 0;
                if let Ok(event) = serde_json::from_str::<SequencedEvent>(&text) {
                    *last_seq = (*last_seq).max(event.seq);
                    if tx
                        .send(StreamSignal::Event {
                            session_id: session_id.to_string(),
                            event,
                        })
                        .is_err()
                    {
                        return StreamEnd::ReceiverGone;
                    }
                }
            }
            Ok(Message::Close(Some(frame))) if frame.code == CloseCode::Policy => {
                return StreamEnd::SessionLost;
            }
            Ok(Message::Close(_)) => break,
            Ok(_) => {}
            Err(err) => return StreamEnd::Retry(format!("WS error: {err}")),
        }
    }
    StreamEnd::Retry("Stream closed".to_string())
}

impl DaemonClient {
    pub fn new(config: &TuiConfig) -> Result<Self> {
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

    fn api_url(&self, segments: &[&str]) -> Result<Url> {
        let mut url = Url::parse(&self.base_url).context("Invalid daemon base URL")?;
        {
            let mut segs = url
                .path_segments_mut()
                .map_err(|_| anyhow!("Daemon base URL cannot be a base"))?;
            segs.pop_if_empty();
            for segment in segments {
                segs.push(segment);
            }
        }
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

    pub async fn list_checkpoints(&self, session_id: &str) -> Result<Vec<Checkpoint>> {
        let path = format!("/api/sessions/{session_id}/checkpoints");
        let resp = self.http.get(self.url(&path)).send().await?;
        let r: CheckpointsResponse = Self::parse_response(resp).await?;
        Ok(r.checkpoints)
    }

    pub async fn rewind_session(&self, session_id: &str, seq: u64) -> Result<RewindResponse> {
        let path = format!("/api/sessions/{session_id}/rewind");
        let resp = self
            .http
            .post(self.url(&path))
            .json(&RewindRequest { seq })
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

    pub async fn cancel_turn(&self, session_id: &str) -> Result<bool> {
        let path = format!("/api/sessions/{session_id}/cancel");
        let resp = self.http.post(self.url(&path)).send().await?;
        let val: serde_json::Value = Self::parse_response(resp).await?;
        Ok(val
            .get("cancelled")
            .and_then(|v| v.as_bool())
            .unwrap_or(false))
    }

    /// Answers a pending agent question. A 404 means it was already resolved elsewhere,
    /// which is treated as success.
    pub async fn resolve_mcp_request(
        &self,
        session_id: &str,
        request_id: &str,
        answer: &str,
    ) -> Result<()> {
        let path = format!("/api/sessions/{session_id}/mcp-requests/{request_id}");
        let resp = self
            .http
            .post(self.url(&path))
            .json(&serde_json::json!({ "answer": answer }))
            .send()
            .await?;
        let status = resp.status();
        if status.is_success() || status.as_u16() == 404 {
            return Ok(());
        }
        let body = resp.text().await.unwrap_or_default();
        Err(anyhow!("HTTP {}: {}", status.as_u16(), body))
    }

    fn session_url(&self, session_id: &str, tail: &[&str]) -> Result<Url> {
        let mut url = Url::parse(&self.base_url).context("Invalid daemon base URL")?;
        {
            let mut segs = url
                .path_segments_mut()
                .map_err(|_| anyhow!("Daemon base URL cannot be a base"))?;
            segs.pop_if_empty();
            segs.push("api");
            segs.push("sessions");
            segs.push(session_id);
            for segment in tail {
                segs.push(segment);
            }
        }
        Ok(url)
    }

    /// Sends a permission decision; `false` when the request is no longer pending.
    pub async fn decide_mcp_request(
        &self,
        session_id: &str,
        request_id: &str,
        decision: ApprovalDecision,
    ) -> Result<bool> {
        let url = self.session_url(session_id, &["mcp-requests", request_id])?;
        let resp = self
            .http
            .post(url)
            .json(&serde_json::json!({ "decision": decision }))
            .send()
            .await?;
        if resp.status().as_u16() == 404 {
            return Ok(false);
        }
        Self::parse_response::<serde_json::Value>(resp).await?;
        Ok(true)
    }

    /// `None` on a daemon without browser support (404).
    pub async fn get_session_browser(
        &self,
        session_id: &str,
    ) -> Result<Option<SessionBrowserStatus>> {
        let url = self.session_url(session_id, &["browser"])?;
        let resp = self.http.get(url).send().await?;
        if resp.status().as_u16() == 404 {
            return Ok(None);
        }
        Self::parse_response(resp).await.map(Some)
    }

    pub async fn set_session_browser(
        &self,
        session_id: &str,
        enabled: bool,
    ) -> Result<SessionBrowserStatus> {
        let url = self.session_url(session_id, &["browser"])?;
        let resp = self
            .http
            .put(url)
            .json(&serde_json::json!({ "enabled": enabled }))
            .send()
            .await?;
        Self::parse_response(resp).await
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
        let r: EnqueueResponse = Self::parse_response(resp).await?;
        Ok(r.queue)
    }

    /// Returns `(removed, queue)`; `removed == false` means the daemon no longer had the
    /// item (it was already dispatched).
    pub async fn remove_queued_message(
        &self,
        session_id: &str,
        queue_id: &str,
    ) -> Result<(bool, Vec<QueuedMessageItem>)> {
        let path = format!("/api/sessions/{session_id}/queue/{queue_id}");
        let resp = self.http.delete(self.url(&path)).send().await?;
        let r: RemoveResponse = Self::parse_response(resp).await?;
        Ok((r.removed, r.queue))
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
        let r: InterruptSendResponse = Self::parse_response(resp).await?;
        Ok(r.queue)
    }

    fn side_url(&self, session_id: &str, side_id: Option<&str>, tail: Option<&str>) -> Result<Url> {
        let mut url = Url::parse(&self.base_url).context("Invalid daemon base URL")?;
        {
            let mut segs = url
                .path_segments_mut()
                .map_err(|_| anyhow!("Daemon base URL cannot be a base"))?;
            segs.pop_if_empty();
            segs.push("api");
            segs.push("sessions");
            segs.push(session_id);
            segs.push("side");
            if let Some(sid) = side_id {
                segs.push(sid);
            }
            if let Some(t) = tail {
                segs.push(t);
            }
        }
        Ok(url)
    }

    /// Runs the message in a parallel side agent, leaving the main turn alone.
    pub async fn send_side(
        &self,
        session_id: &str,
        text: String,
        images: Option<Vec<ImageAttachment>>,
    ) -> Result<SendSideResponse> {
        let url = self.side_url(session_id, None, None)?;
        let mut body = serde_json::Map::new();
        body.insert("text".into(), serde_json::Value::String(text));
        if let Some(imgs) = images
            && !imgs.is_empty()
        {
            body.insert("images".into(), serde_json::to_value(imgs)?);
        }
        let resp = self.http.post(url).json(&body).send().await?;
        Self::parse_response(resp).await
    }

    pub async fn cancel_side(&self, session_id: &str, side_id: &str) -> Result<CancelSideResponse> {
        let url = self.side_url(session_id, Some(side_id), Some("cancel"))?;
        let resp = self.http.post(url).send().await?;
        Self::parse_response(resp).await
    }

    pub async fn side_diff(&self, session_id: &str, side_id: &str) -> Result<SideDiffResponse> {
        let url = self.side_url(session_id, Some(side_id), Some("diff"))?;
        let resp = self.http.get(url).send().await?;
        Self::parse_response(resp).await
    }

    pub async fn discard_side_worktree(
        &self,
        session_id: &str,
        side_id: &str,
    ) -> Result<DiscardSideWorktreeResponse> {
        let url = self.side_url(session_id, Some(side_id), Some("worktree"))?;
        let resp = self.http.delete(url).send().await?;
        Self::parse_response(resp).await
    }

    pub async fn get_models(&self, agent: AgentType) -> Result<ModelsResponse> {
        let resp = self
            .http
            .get(self.url("/api/models"))
            .query(&[("agent", agent.as_str())])
            .send()
            .await?;
        Self::parse_response(resp).await
    }

    pub async fn get_extensions(&self, agent: AgentType) -> Result<ExtensionsResponse> {
        let resp = self
            .http
            .get(self.url("/api/extensions"))
            .query(&[("agent", agent.as_str())])
            .send()
            .await?;
        Self::parse_response(resp).await
    }

    pub async fn get_extensions_catalog(&self, agent: AgentType) -> Result<ExtensionsCatalog> {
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

    async fn parse_browse<T: DeserializeOwned>(
        req: reqwest::RequestBuilder,
    ) -> std::result::Result<T, BrowseError> {
        // A first catalog load or a preview can take about a minute.
        let resp = req
            .timeout(std::time::Duration::from_secs(90))
            .send()
            .await
            .map_err(|e| BrowseError {
                status: None,
                message: e.to_string(),
            })?;
        let status = resp.status().as_u16();
        Self::parse_response(resp).await.map_err(|e| BrowseError {
            status: Some(status),
            message: e.to_string(),
        })
    }

    pub async fn browse_extensions(
        &self,
        kind: BrowseKind,
        q: &str,
        offset: usize,
        limit: usize,
    ) -> std::result::Result<BrowseResponse, BrowseError> {
        let mut params = vec![("limit", limit.to_string())];
        if !q.is_empty() {
            params.push(("q", q.to_string()));
        }
        if offset > 0 {
            params.push(("offset", offset.to_string()));
        }
        let url = self.url(&format!("/api/browse/{}", kind.as_str()));
        Self::parse_browse(self.http.get(url).query(&params)).await
    }

    pub async fn preview_extension(
        &self,
        kind: BrowseKind,
        id: &str,
    ) -> std::result::Result<BrowsePreview, BrowseError> {
        let url = self.url(&format!("/api/browse/{}/preview", kind.as_str()));
        let body = serde_json::json!({ "id": id });
        Self::parse_browse(self.http.post(url).json(&body)).await
    }

    pub async fn install_extension(
        &self,
        kind: BrowseKind,
        req: &BrowseInstallRequest,
    ) -> std::result::Result<SharedExtensionsResponse, BrowseError> {
        let url = self.url(&format!("/api/browse/{}/install", kind.as_str()));
        Self::parse_browse(self.http.post(url).json(req)).await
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
        agent: &str,
        api_key: Option<String>,
    ) -> Result<ProviderKeysResponse> {
        let resp = self
            .http
            .put(self.url(&format!("/api/providers/keys/{agent}")))
            .json(&SetProviderKeyRequest { api_key })
            .send()
            .await?;
        Self::parse_response(resp).await
    }

    pub async fn get_remote_access(&self) -> Result<RemoteAccessStatus> {
        let resp = self.http.get(self.url("/api/remote-access")).send().await?;
        Self::parse_response(resp).await
    }

    /// `POST /api/remote-access`; the error string is already user-facing (409 codes mapped).
    pub async fn set_remote_access(&self, enabled: bool) -> Result<(), String> {
        let resp = self
            .http
            .post(self.url("/api/remote-access"))
            .json(&SetRemoteAccessRequest { enabled })
            .send()
            .await
            .map_err(|e| e.to_string())?;
        if resp.status().is_success() {
            return Ok(());
        }
        let (code, message) = Self::remote_access_error(resp).await;
        Err(crate::remote::code_message(code.as_deref(), &message))
    }

    /// The daemon's error code and text.
    async fn remote_access_error(resp: reqwest::Response) -> (Option<String>, String) {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        let v = serde_json::from_str::<serde_json::Value>(&body).ok();
        let field = |k: &str| {
            v.as_ref()
                .and_then(|v| v.get(k))
                .and_then(|e| e.as_str())
                .map(str::to_string)
        };
        let message = field("error").unwrap_or_else(|| format!("HTTP {}", status.as_u16()));
        (field("code"), message)
    }

    /// Changes the remote address; errors carry the daemon's own text.
    pub async fn set_remote_address(
        &self,
        address: Option<String>,
    ) -> Result<SetRemoteAddressResponse, String> {
        let resp = self
            .http
            .post(self.url("/api/remote-access"))
            .json(&SetRemoteAddressRequest { address })
            .send()
            .await
            .map_err(|e| e.to_string())?;
        if !resp.status().is_success() {
            return Err(Self::remote_access_error(resp).await.1);
        }
        resp.json().await.map_err(|e| e.to_string())
    }

    /// Changes the remote access transport; errors carry user-facing messages.
    pub async fn set_remote_transport(
        &self,
        transport: &str,
    ) -> Result<SetRemoteAddressResponse, String> {
        let resp = self
            .http
            .post(self.url("/api/remote-access"))
            .json(&SetRemoteTransportRequest {
                transport: transport.to_string(),
            })
            .send()
            .await
            .map_err(|e| e.to_string())?;
        if !resp.status().is_success() {
            let (code, message) = Self::remote_access_error(resp).await;
            return Err(crate::remote::code_message(code.as_deref(), &message));
        }
        resp.json().await.map_err(|e| e.to_string())
    }

    /// Triggers a Cloudflare tunnel action (`install` | `cancel` | `retry`).
    pub async fn post_tunnel_action(&self, action: &str) -> Result<TunnelStatus, String> {
        let resp = self
            .http
            .post(self.url("/api/remote-access/tunnel"))
            .json(&TunnelActionRequest {
                action: action.to_string(),
            })
            .send()
            .await
            .map_err(|e| e.to_string())?;
        if !resp.status().is_success() {
            let (code, message) = Self::remote_access_error(resp).await;
            return Err(crate::remote::code_message(code.as_deref(), &message));
        }
        resp.json().await.map_err(|e| e.to_string())
    }

    pub async fn start_handoff(&self, session_id: &str, req: &HandoffRequest) -> Result<()> {
        let resp = self
            .http
            .post(self.url(&format!("/api/sessions/{session_id}/handoff")))
            .json(req)
            .send()
            .await?;
        Self::parse_response::<HandoffResponse>(resp)
            .await
            .map(|_| ())
    }

    pub async fn get_handoff_config(&self) -> Result<HandoffConfigResponse> {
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
    ) -> Result<HandoffConfigResponse> {
        let resp = self
            .http
            .put(self.url("/api/handoff/config"))
            .json(req)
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

    pub async fn list_schedules(&self) -> Result<ScheduleListResponse> {
        let resp = self.http.get(self.url("/api/schedules")).send().await?;
        Self::parse_response(resp).await
    }

    #[allow(dead_code)]
    pub async fn get_schedule(&self, id: &str) -> Result<ScheduleJob> {
        let url = self.api_url(&["api", "schedules", id])?;
        let resp = self.http.get(url).send().await?;
        Self::parse_response(resp).await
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
    ) -> std::result::Result<ScheduleJob, ApprovalFailure> {
        let fail = |e: anyhow::Error| ApprovalFailure::Error(e.to_string());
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
        if resp.status().as_u16() == 409 {
            let fresh = self.get_schedule(id).await.ok().map(Box::new);
            return Err(ApprovalFailure::NoLongerPending { fresh });
        }
        Self::parse_response(resp).await.map_err(fail)
    }

    pub async fn run_schedule(&self, id: &str) -> Result<ScheduleRun> {
        let url = self.api_url(&["api", "schedules", id, "run"])?;
        let resp = self.http.post(url).send().await?;
        Self::parse_response(resp).await
    }

    pub async fn list_schedule_runs(&self, id: &str) -> Result<Vec<ScheduleRun>> {
        let url = self.api_url(&["api", "schedules", id, "runs"])?;
        let resp = self.http.get(url).send().await?;
        let parsed: ScheduleRunsResponse = Self::parse_response(resp).await?;
        Ok(parsed.runs)
    }

    /// `None` when the daemon predates the lookup.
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

    pub async fn list_schedule_held_issues(&self, id: &str) -> Result<Vec<HeldIssue>> {
        let url = self.api_url(&["api", "schedules", id, "held-issues"])?;
        let resp = self.http.get(url).send().await?;
        let parsed: HeldIssuesResponse = Self::parse_response(resp).await?;
        Ok(parsed.held_issues)
    }

    pub fn spawn_schedules_stream(
        &self,
        tx: mpsc::UnboundedSender<ScheduleStreamEvent>,
    ) -> tokio::task::JoinHandle<()> {
        let base_url = self.base_url.clone();
        let token = self.token.clone();

        tokio::spawn(async move {
            loop {
                if let Ok(ws_url) = build_schedules_ws_url(&base_url)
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
                                        serde_json::from_str::<ScheduleStreamEvent>(&text)
                                        && tx.send(ev).is_err()
                                    {
                                        return;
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

    pub fn spawn_notifications_stream(
        &self,
        tx: mpsc::UnboundedSender<NotificationStreamEvent>,
    ) -> tokio::task::JoinHandle<()> {
        let base_url = self.base_url.clone();
        let token = self.token.clone();

        tokio::spawn(async move {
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
                                        && tx.send(ev).is_err()
                                    {
                                        return;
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
        session_id: String,
        since_seq: u64,
        tx: mpsc::UnboundedSender<StreamSignal>,
    ) -> tokio::task::JoinHandle<()> {
        let base_url = self.base_url.clone();
        let token = self.token.clone();

        tokio::spawn(async move {
            let mut last_seq = since_seq;
            let mut attempt = 0;
            loop {
                match run_stream_once(
                    &base_url,
                    &token,
                    &session_id,
                    &mut last_seq,
                    &mut attempt,
                    &tx,
                )
                .await
                {
                    StreamEnd::ReceiverGone => return,
                    StreamEnd::Fatal(reason) => {
                        let _ = tx.send(StreamSignal::Disconnected { session_id, reason });
                        return;
                    }
                    StreamEnd::SessionLost => {
                        let _ = tx.send(StreamSignal::SessionLost { session_id });
                        return;
                    }
                    StreamEnd::Retry(reason) => {
                        if tx
                            .send(StreamSignal::Reconnecting {
                                session_id: session_id.clone(),
                                reason,
                            })
                            .is_err()
                        {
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn converts_http_and_https_to_ws_urls() {
        assert_eq!(
            build_ws_url("http://127.0.0.1:7890", "sess-1", 12).unwrap(),
            "ws://127.0.0.1:7890/api/sessions/sess-1/stream?sinceSeq=12"
        );
        assert_eq!(
            build_ws_url("https://example.ts.net", "sess-2", 0).unwrap(),
            "wss://example.ts.net/api/sessions/sess-2/stream?sinceSeq=0"
        );
    }

    #[test]
    fn reconnect_delay_backs_off_up_to_ten_seconds() {
        use std::time::Duration;
        assert_eq!(reconnect_delay(0), Duration::from_millis(1500));
        assert_eq!(reconnect_delay(1), Duration::from_millis(2250));
        assert!(reconnect_delay(3) > reconnect_delay(2));
        assert_eq!(reconnect_delay(6), Duration::from_secs(10));
        assert_eq!(reconnect_delay(u32::MAX), Duration::from_secs(10));
    }

    #[test]
    fn side_url_percent_encodes_segments() {
        let client = DaemonClient::new(&crate::config::TuiConfig {
            base_url: "http://127.0.0.1:7890".into(),
            auth_token: "t".into(),
            projects_root: None,
        })
        .unwrap();
        assert_eq!(
            client
                .side_url("sess/1?a=b", Some("id#2/.."), Some("diff"))
                .unwrap()
                .as_str(),
            "http://127.0.0.1:7890/api/sessions/sess%2F1%3Fa=b/side/id%232%2F../diff"
        );
        assert_eq!(
            client.side_url("s 1", None, None).unwrap().as_str(),
            "http://127.0.0.1:7890/api/sessions/s%201/side"
        );
        assert_eq!(
            client
                .side_url("s1", Some("side/x"), Some("worktree"))
                .unwrap()
                .as_str(),
            "http://127.0.0.1:7890/api/sessions/s1/side/side%2Fx/worktree"
        );
    }

    #[test]
    fn session_url_percent_encodes_segments() {
        let client = DaemonClient::new(&crate::config::TuiConfig {
            base_url: "http://127.0.0.1:7890".into(),
            auth_token: "t".into(),
            projects_root: None,
        })
        .unwrap();
        assert_eq!(
            client
                .session_url("sess/1?a=b", &["mcp-requests", "req#2/.."])
                .unwrap()
                .as_str(),
            "http://127.0.0.1:7890/api/sessions/sess%2F1%3Fa=b/mcp-requests/req%232%2F.."
        );
        assert_eq!(
            client.session_url("s 1/2", &["browser"]).unwrap().as_str(),
            "http://127.0.0.1:7890/api/sessions/s%201%2F2/browser"
        );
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
        let client = DaemonClient::new(&crate::config::TuiConfig {
            base_url: "http://127.0.0.1:7890".into(),
            auth_token: "t".into(),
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
        assert_eq!(
            client
                .api_url(&["api", "schedules", "id 2/pause", "pause"])
                .unwrap()
                .as_str(),
            "http://127.0.0.1:7890/api/schedules/id%202%2Fpause/pause"
        );
    }
}
