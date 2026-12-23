use crate::config::TuiConfig;
use crate::protocol::*;
use anyhow::{Context, Result, anyhow};
use futures_util::StreamExt;
use reqwest::header::{AUTHORIZATION, HeaderMap, HeaderValue};
use serde::de::DeserializeOwned;
use tokio::sync::mpsc;
use tokio_tungstenite::connect_async;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use url::Url;

#[derive(Debug, Clone)]
pub struct DaemonClient {
    base_url: String,
    token: String,
    http: reqwest::Client,
}

#[derive(Debug)]
pub enum StreamSignal {
    Event {
        session_id: String,
        event: SequencedEvent,
    },
    Disconnected {
        session_id: String,
        reason: String,
    },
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
        let status = resp.status();
        if status.is_success() {
            return Ok(());
        }
        let body = resp.text().await.unwrap_or_default();
        let v = serde_json::from_str::<serde_json::Value>(&body).ok();
        let field = |k: &str| {
            v.as_ref()
                .and_then(|v| v.get(k))
                .and_then(|e| e.as_str())
                .map(str::to_string)
        };
        let fallback = field("error").unwrap_or_else(|| format!("HTTP {}", status.as_u16()));
        Err(crate::remote::code_message(
            field("code").as_deref(),
            &fallback,
        ))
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
            let ws_url = match build_ws_url(&base_url, &session_id, since_seq) {
                Ok(u) => u,
                Err(err) => {
                    let _ = tx.send(StreamSignal::Disconnected {
                        session_id,
                        reason: err.to_string(),
                    });
                    return;
                }
            };

            let mut request = match ws_url.into_client_request() {
                Ok(r) => r,
                Err(err) => {
                    let _ = tx.send(StreamSignal::Disconnected {
                        session_id,
                        reason: err.to_string(),
                    });
                    return;
                }
            };

            if let Ok(val) = format!("Bearer {token}").parse() {
                request.headers_mut().insert("Authorization", val);
            }

            let (ws_stream, _) = match connect_async(request).await {
                Ok(pair) => pair,
                Err(err) => {
                    let _ = tx.send(StreamSignal::Disconnected {
                        session_id,
                        reason: format!("WS connect failed: {err}"),
                    });
                    return;
                }
            };

            let (_, mut read) = ws_stream.split();
            while let Some(msg) = read.next().await {
                match msg {
                    Ok(Message::Text(text)) => {
                        if let Ok(ev) = serde_json::from_str::<SequencedEvent>(&text)
                            && tx
                                .send(StreamSignal::Event {
                                    session_id: session_id.clone(),
                                    event: ev,
                                })
                                .is_err()
                        {
                            break;
                        }
                    }
                    Ok(Message::Close(_)) => {
                        let _ = tx.send(StreamSignal::Disconnected {
                            session_id,
                            reason: "Stream closed".to_string(),
                        });
                        return;
                    }
                    Ok(_) => {}
                    Err(err) => {
                        let _ = tx.send(StreamSignal::Disconnected {
                            session_id,
                            reason: format!("WS error: {err}"),
                        });
                        return;
                    }
                }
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
}
