import { checkHost, formatHostForUrl, isAllowedTailscaleHost, type ConnectionScheme } from './hosts.js';
import {
  BROWSER_CLOSE_IN_USE,
  BROWSER_CLOSE_REPLACED,
  BROWSER_PING_INTERVAL_MS,
  type BrowserLinkClientFrame,
  type BrowserLinkServerFrame,
  type SessionBrowserStatus,
  type SetSessionBrowserRequest,
} from './browser.js';
import type {
  BrowseInstallRequest,
  BrowseKind,
  BrowsePreview,
  BrowseResponse,
  AgentType,
  AuthTicketPurpose,
  AuthTicketResponse,
  ChatMessage,
  ConversationSummary,
  CreateScheduleRequest,
  CreateSessionRequest,
  CreateSessionResponse,
  CreateTerminalRequest,
  DecideExternalApprovalRequest,
  EnqueueMessageResponse,
  ExtensionsResponse,
  ExtensionsCatalog,
  HealthResponse,
  HeldIssuesResponse,
  ImageAttachment,
  InterruptSendResponse,
  SendSideResponse,
  MarkNotificationsReadRequest,
  ModelsResponse,
  NotificationStreamEvent,
  NotificationsResponse,
  OpenObsidianRequest,
  OpenObsidianResponse,
  ProjectInfo,
  ProjectVerifySettings,
  SessionSupervisorSettings,
  VerifyCheck,
  ProviderKeysResponse,
  ManagedMcpConfig,
  QuotaResponse,
  ReleaseHeldIssueRequest,
  ReleaseHeldIssueResponse,
  RemoveQueuedResponse,
  ResolveMcpRequestBody,
  ListCheckpointsResponse,
  RewindSessionRequest,
  RewindSessionResponse,
  ScheduleJob,
  ScheduleGithubReposResponse,
  ScheduleListResponse,
  ScheduleRun,
  ScheduleRunsResponse,
  ScheduleStreamEvent,
  SequencedEvent,
  NativeBillingMode,
  HandoffConfig,
  HarnessEvent,
  HandoffConfigResponse,
  HandoffRequest,
  HandoffResponse,
  NativeConfigInfo,
  SetProviderKeyRequest,
  StreamEventPayload,
  UpdateNativeConfigRequest,
  UpdateScheduleRequest,
  SystemMetricsResponse,
  TranscribeResponse,
  TranscriptionInfo,
  UpdateTranscriptionConfigRequest,
  TerminalClientMessage,
  TerminalInfoResponse,
  TerminalServerMessage,
  ToggleExtensionRequest,
  ToggleSharedExtensionRequest,
  CreateSharedSkillRequest,
  SharedExtensionsResponse,
  UpdateEnergySettingsRequest,
  UpdateKeepAwakeRequest,
  SessionSettingsResponse,
  UpdateSessionRequest,
} from './protocol.js';

export interface TerminalHandlers {
  onData: (bytes: Uint8Array) => void;
  onReplay?: () => void;
  onExit?: (code: number | null) => void;
  /** The terminal no longer exists on the daemon (killed, reaped or daemon restarted). */
  onLost?: () => void;
  onStatus?: (status: 'connecting' | 'connected' | 'reconnecting' | 'closed') => void;
}

export interface TerminalConnection {
  write: (data: string) => void;
  resize: (cols: number, rows: number) => void;
  close: () => void;
}

export interface ConnectionConfig {
  host: string;
  port: number;
  token: string;
  /** Missing means http. */
  scheme?: ConnectionScheme;
  /** The user's explicit consent to cleartext HTTP on a private IP. */
  allowInsecure?: boolean;
}

export type StreamConnectionStatus = 'connecting' | 'connected' | 'reconnecting' | 'closed';

export interface StreamHandlers {
  onEvent: (ev: SequencedEvent) => void;
  onStatus?: (status: StreamConnectionStatus) => void;
  onSessionLost?: () => void;
}

export interface ScheduleStreamHandlers {
  onEvent: (ev: ScheduleStreamEvent) => void;
  onStatus?: (status: StreamConnectionStatus) => void;
}

export interface BrowserLinkHandlers {
  /** Every frame but the pongs. `browser_hello` comes first on each connection. */
  onFrame: (frame: BrowserLinkServerFrame) => void;
  /** The socket dropped: pending requests and confirmations will never be replayed. */
  onDisconnect?: () => void;
  /** No more reconnects: replaced, another Chrome holds the link (`takeover` to take it), or refused. */
  onStop?: (reason: 'replaced' | 'in_use' | 'refused') => void;
}

export interface BrowserLinkConnection {
  /** Dropped when the socket is not open. */
  send: (frame: BrowserLinkClientFrame) => void;
  close: () => void;
}

export interface ClientOptions {
  fetchImpl?: typeof fetch;
  wsFactory?: (url: string) => WebSocket;
  reconnectDelayMs?: number;
}

export { isAllowedTailscaleHost };

export class TillrClient {
  private readonly fetchImpl: typeof fetch;
  private readonly wsFactory: (url: string) => WebSocket;
  private readonly reconnectDelayMs: number;

  constructor(
    public readonly config: ConnectionConfig,
    options: ClientOptions = {},
  ) {
    const { scheme } = config;
    if (scheme !== undefined && scheme !== 'http' && scheme !== 'https') {
      throw new Error(`Unknown connection scheme "${String(scheme)}"`);
    }
    const policy = checkHost(config.host, scheme);
    if (policy === 'forbidden') {
      throw new Error(
        scheme === 'https'
          ? `Host "${config.host}" is not a valid hostname or IP address`
          : `Host "${config.host}" is not a Tailscale IP (100.64.0.0/10), *.ts.net domain, localhost or private IP. Use HTTPS (https://host) to reach it`,
      );
    }
    if (policy === 'needs-consent' && config.allowInsecure !== true) {
      throw new Error(
        `Host "${config.host}" would be reached over unencrypted HTTP: confirm it in the connection settings, or use HTTPS`,
      );
    }
    this.fetchImpl = options.fetchImpl ?? ((...args) => fetch(...args));
    this.wsFactory = options.wsFactory ?? ((url) => new WebSocket(url));
    this.reconnectDelayMs = options.reconnectDelayMs ?? 1500;
  }

  private get authority(): string {
    const { host, port, scheme } = this.config;
    const suffix = scheme === 'https' && port === 443 ? '' : `:${port}`;
    return `${formatHostForUrl(host)}${suffix}`;
  }

  private get baseUrl(): string {
    return `${this.config.scheme === 'https' ? 'https' : 'http'}://${this.authority}`;
  }

  private get wsBaseUrl(): string {
    return `${this.config.scheme === 'https' ? 'wss' : 'ws'}://${this.authority}`;
  }

  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.config.token}`,
      ...(init.body ? { 'Content-Type': 'application/json' } : {}),
      ...(init.headers as Record<string, string> | undefined),
    };
    const res = await this.fetchImpl(`${this.baseUrl}${path}`, { ...init, headers });
    if (!res.ok) {
      let msg = `HTTP ${res.status}`;
      let code: string | undefined;
      let detail: string | undefined;
      try {
        const err = (await res.json()) as { error?: string; code?: string; detail?: string };
        if (err.error) msg = err.error;
        if (typeof err.code === 'string') code = err.code;
        if (typeof err.detail === 'string') detail = err.detail;
      } catch {
        // Ignore non-JSON error body.
      }
      throw Object.assign(new Error(msg), {
        status: res.status,
        ...(code ? { code } : {}),
        ...(detail ? { detail } : {}),
      });
    }
    return (await res.json()) as T;
  }

  health(): Promise<HealthResponse> {
    return this.request<HealthResponse>('/api/health');
  }

  listProjects(): Promise<ProjectInfo[]> {
    return this.request<ProjectInfo[]>('/api/projects');
  }

  /** Returns the updated project list. */
  setProjectPinned(path: string, pinned: boolean): Promise<ProjectInfo[]> {
    return this.request<ProjectInfo[]>('/api/projects/pinned', {
      method: 'PUT',
      body: JSON.stringify({ path, pinned }),
    });
  }

  createProject(name: string): Promise<ProjectInfo> {
    return this.request<ProjectInfo>('/api/projects', {
      method: 'POST',
      body: JSON.stringify({ name }),
    });
  }

  getQuota(refresh = false): Promise<QuotaResponse> {
    return this.request<QuotaResponse>(refresh ? '/api/quota?refresh=1' : '/api/quota');
  }

  getTranscription(): Promise<TranscriptionInfo> {
    return this.request<TranscriptionInfo>('/api/transcription');
  }

  updateTranscriptionConfig(req: UpdateTranscriptionConfigRequest): Promise<TranscriptionInfo> {
    return this.request<TranscriptionInfo>('/api/transcription/config', {
      method: 'PUT',
      body: JSON.stringify(req),
    });
  }

  /** Starts the background download of the engine and selected model; poll `getTranscription` for progress. */
  installTranscription(): Promise<TranscriptionInfo> {
    return this.request<TranscriptionInfo>('/api/transcription/install', { method: 'POST' });
  }

  /** Cancels a running download, or removes the downloaded engine and models. */
  removeTranscription(): Promise<TranscriptionInfo> {
    return this.request<TranscriptionInfo>('/api/transcription/install', { method: 'DELETE' });
  }

  /** `wav` must be 16 kHz mono 16-bit PCM. Aborting the signal also stops the transcription. */
  transcribe(wav: ArrayBuffer, signal?: AbortSignal): Promise<TranscribeResponse> {
    return this.request<TranscribeResponse>('/api/transcribe', {
      method: 'POST',
      headers: { 'Content-Type': 'audio/wav' },
      body: wav,
      signal,
    });
  }

  getSystemMetrics(): Promise<SystemMetricsResponse> {
    return this.request<SystemMetricsResponse>('/api/system');
  }

  updateEnergySettings(req: UpdateEnergySettingsRequest): Promise<SystemMetricsResponse> {
    return this.request<SystemMetricsResponse>('/api/system/energy', {
      method: 'PATCH',
      body: JSON.stringify(req),
    });
  }

  updateKeepAwake(req: UpdateKeepAwakeRequest): Promise<SystemMetricsResponse> {
    return this.request<SystemMetricsResponse>('/api/system/keep-awake', {
      method: 'PATCH',
      body: JSON.stringify(req),
    });
  }

  createTerminal(req: CreateTerminalRequest): Promise<TerminalInfoResponse> {
    return this.request<TerminalInfoResponse>('/api/terminals', {
      method: 'POST',
      body: JSON.stringify(req),
    });
  }

  getTerminal(id: string): Promise<TerminalInfoResponse> {
    return this.request<TerminalInfoResponse>(`/api/terminals/${encodeURIComponent(id)}`);
  }

  killTerminal(id: string): Promise<{ ok: boolean }> {
    return this.request<{ ok: boolean }>(`/api/terminals/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  }

  /**
   * Attaches to a daemon PTY. Output arrives as raw bytes; on every (re)connect the daemon first
   * sends `replay` followed by its buffered output, so the caller should reset its screen then.
   * Reconnects automatically until closed or the terminal is gone (close code 1008).
   */
  connectTerminal(id: string, handlers: TerminalHandlers): TerminalConnection {
    let closedByUser = false;
    let socket: WebSocket | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let attempt = 0;
    let lastSize: { cols: number; rows: number } | null = null;

    const send = (msg: TerminalClientMessage) => {
      if (socket && socket.readyState === 1) socket.send(JSON.stringify(msg));
    };

    const scheduleReconnect = () => {
      if (closedByUser) return;
      attempt++;
      handlers.onStatus?.('reconnecting');
      const delay = Math.min(this.reconnectDelayMs * Math.pow(1.5, attempt - 1), 10000);
      retryTimer = setTimeout(() => void open(), delay);
    };

    const open = async () => {
      if (closedByUser) return;
      handlers.onStatus?.(attempt === 0 ? 'connecting' : 'reconnecting');
      let ticket: string;
      try {
        ticket = (await this.createTicket('terminal', id)).ticket;
      } catch (err) {
        if (err instanceof Error && /terminal id/i.test(err.message)) {
          closedByUser = true;
          handlers.onLost?.();
          return;
        }
        scheduleReconnect();
        return;
      }
      if (closedByUser) return;
      const ws = this.wsFactory(
        `${this.wsBaseUrl}/api/terminals/${encodeURIComponent(id)}/stream?ticket=${encodeURIComponent(ticket)}`,
      );
      ws.binaryType = 'arraybuffer';
      socket = ws;
      ws.onopen = () => {
        attempt = 0;
        handlers.onStatus?.('connected');
        if (lastSize) send({ type: 'resize', ...lastSize });
      };
      ws.onmessage = (evt) => {
        if (typeof evt.data === 'string') {
          try {
            const msg = JSON.parse(evt.data) as TerminalServerMessage;
            if (msg.type === 'replay') handlers.onReplay?.();
            else if (msg.type === 'exit') handlers.onExit?.(msg.code);
          } catch {
            // Ignore malformed control frames.
          }
          return;
        }
        handlers.onData(new Uint8Array(evt.data as ArrayBuffer));
      };
      ws.onclose = (evt) => {
        if (evt?.code === 1008) {
          closedByUser = true;
          handlers.onLost?.();
          return;
        }
        scheduleReconnect();
      };
      ws.onerror = () => {
        // onclose triggers the reconnect.
      };
    };

    void open();

    return {
      write: (data: string) => send({ type: 'input', data }),
      resize: (cols: number, rows: number) => {
        lastSize = { cols, rows };
        send({ type: 'resize', cols, rows });
      },
      close: () => {
        closedByUser = true;
        if (retryTimer) clearTimeout(retryTimer);
        socket?.close();
        handlers.onStatus?.('closed');
      },
    };
  }

  listConversations(params?: { agent?: AgentType; project?: string }): Promise<ConversationSummary[]> {
    const qs = new URLSearchParams();
    if (params?.agent) qs.set('agent', params.agent);
    if (params?.project) qs.set('project', params.project);
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return this.request<ConversationSummary[]>(`/api/conversations${suffix}`);
  }

  getConversation(agent: AgentType, id: string): Promise<ChatMessage[]> {
    return this.request<ChatMessage[]>(`/api/conversations/${agent}/${encodeURIComponent(id)}`);
  }

  /** Canonical event log of a conversation run through tillr. */
  getConversationEvents(agent: AgentType, id: string): Promise<{ events: HarnessEvent[] }> {
    return this.request<{ events: HarnessEvent[] }>(`/api/conversations/${agent}/${encodeURIComponent(id)}/events`);
  }

  createSession(req: CreateSessionRequest): Promise<CreateSessionResponse> {
    return this.request<CreateSessionResponse>('/api/sessions', {
      method: 'POST',
      body: JSON.stringify(req),
    });
  }

  /** Starts a daemon-side handoff; the result arrives as handoff_completed / handoff_failed events. */
  handoffSession(sessionId: string, req: HandoffRequest): Promise<HandoffResponse> {
    return this.request<HandoffResponse>(`/api/sessions/${encodeURIComponent(sessionId)}/handoff`, {
      method: 'POST',
      body: JSON.stringify(req),
    });
  }

  getHandoffConfig(): Promise<HandoffConfigResponse> {
    return this.request<HandoffConfigResponse>('/api/handoff/config');
  }

  putHandoffConfig(patch: Partial<HandoffConfig>): Promise<HandoffConfigResponse> {
    return this.request<HandoffConfigResponse>('/api/handoff/config', {
      method: 'PUT',
      body: JSON.stringify(patch),
    });
  }

  listModels(agent: AgentType, opts?: { billingMode?: NativeBillingMode }): Promise<ModelsResponse> {
    const qs = opts?.billingMode ? `&billingMode=${encodeURIComponent(opts.billingMode)}` : '';
    return this.request<ModelsResponse>(`/api/models?agent=${agent}${qs}`);
  }

  getNativeConfig(): Promise<NativeConfigInfo> {
    return this.request<NativeConfigInfo>('/api/native/config');
  }

  updateNativeConfig(req: UpdateNativeConfigRequest): Promise<NativeConfigInfo> {
    return this.request<NativeConfigInfo>('/api/native/config', {
      method: 'PUT',
      body: JSON.stringify(req),
    });
  }

  getProviderKeys(): Promise<ProviderKeysResponse> {
    return this.request<ProviderKeysResponse>('/api/providers/keys');
  }

  setProviderKey(agent: AgentType, apiKey: string | null): Promise<ProviderKeysResponse> {
    const body: SetProviderKeyRequest = { apiKey };
    return this.request<ProviderKeysResponse>(`/api/providers/keys/${agent}`, {
      method: 'PUT',
      body: JSON.stringify(body),
    });
  }

  getMcpServers(): Promise<ManagedMcpConfig> {
    return this.request<ManagedMcpConfig>('/api/mcp/servers');
  }

  setMcpServers(cfg: ManagedMcpConfig): Promise<ManagedMcpConfig> {
    return this.request<ManagedMcpConfig>('/api/mcp/servers', {
      method: 'PUT',
      body: JSON.stringify(cfg),
    });
  }

  getExtensions(agent: AgentType): Promise<ExtensionsResponse> {
    return this.request<ExtensionsResponse>(`/api/extensions?agent=${agent}`);
  }

  getExtensionsCatalog(agent: AgentType): Promise<ExtensionsCatalog> {
    return this.request<ExtensionsCatalog>(`/api/extensions/catalog?agent=${agent}`);
  }

  toggleExtension(req: ToggleExtensionRequest): Promise<ExtensionsResponse> {
    return this.request<ExtensionsResponse>('/api/extensions/toggle', {
      method: 'POST',
      body: JSON.stringify(req),
    });
  }

  getSharedExtensions(): Promise<SharedExtensionsResponse> {
    return this.request<SharedExtensionsResponse>('/api/extensions/shared');
  }

  toggleSharedExtension(req: ToggleSharedExtensionRequest): Promise<SharedExtensionsResponse> {
    return this.request<SharedExtensionsResponse>('/api/extensions/shared/toggle', {
      method: 'POST',
      body: JSON.stringify(req),
    });
  }

  createSharedSkill(req: CreateSharedSkillRequest): Promise<SharedExtensionsResponse> {
    return this.request<SharedExtensionsResponse>('/api/skills', {
      method: 'POST',
      body: JSON.stringify(req),
    });
  }

  browseExtensions(
    kind: BrowseKind,
    opts: { q?: string; offset?: number; limit?: number } = {},
  ): Promise<BrowseResponse> {
    const params = new URLSearchParams();
    if (opts.q) params.set('q', opts.q);
    if (opts.offset) params.set('offset', String(opts.offset));
    if (opts.limit) params.set('limit', String(opts.limit));
    const query = params.toString();
    return this.request<BrowseResponse>(`/api/browse/${kind}${query ? `?${query}` : ''}`);
  }

  previewExtension(kind: BrowseKind, id: string): Promise<BrowsePreview> {
    return this.request<BrowsePreview>(`/api/browse/${kind}/preview`, {
      method: 'POST',
      body: JSON.stringify({ id }),
    });
  }

  installExtension(kind: BrowseKind, req: BrowseInstallRequest): Promise<SharedExtensionsResponse> {
    return this.request<SharedExtensionsResponse>(`/api/browse/${kind}/install`, {
      method: 'POST',
      body: JSON.stringify(req),
    });
  }

  updateSession(sessionId: string, req: UpdateSessionRequest): Promise<SessionSettingsResponse> {
    return this.request<SessionSettingsResponse>(`/api/sessions/${encodeURIComponent(sessionId)}`, {
      method: 'PATCH',
      body: JSON.stringify(req),
    });
  }

  getSessionBrowser(sessionId: string): Promise<SessionBrowserStatus> {
    return this.request<SessionBrowserStatus>(`/api/sessions/${encodeURIComponent(sessionId)}/browser`);
  }

  setSessionBrowser(sessionId: string, enabled: boolean): Promise<SessionBrowserStatus> {
    const body: SetSessionBrowserRequest = { enabled };
    return this.request<SessionBrowserStatus>(`/api/sessions/${encodeURIComponent(sessionId)}/browser`, {
      method: 'PUT',
      body: JSON.stringify(body),
    });
  }

  sendMessage(sessionId: string, text: string, images?: ImageAttachment[]): Promise<{ ok: boolean }> {
    return this.request<{ ok: boolean }>(`/api/sessions/${encodeURIComponent(sessionId)}/messages`, {
      method: 'POST',
      body: JSON.stringify({ text, images }),
    });
  }

  enqueueMessage(
    sessionId: string,
    text: string,
    images?: ImageAttachment[],
  ): Promise<EnqueueMessageResponse> {
    return this.request<EnqueueMessageResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/queue`,
      {
        method: 'POST',
        body: JSON.stringify({ text, images }),
      },
    );
  }

  removeQueuedMessage(sessionId: string, queueId: string): Promise<RemoveQueuedResponse> {
    return this.request<RemoveQueuedResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/queue/${encodeURIComponent(queueId)}`,
      {
        method: 'DELETE',
      },
    );
  }

  interruptAndSend(
    sessionId: string,
    text?: string,
    images?: ImageAttachment[],
  ): Promise<InterruptSendResponse> {
    return this.request<InterruptSendResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/interrupt-send`,
      {
        method: 'POST',
        body: JSON.stringify({
          ...(text !== undefined ? { text } : {}),
          ...(images && images.length > 0 ? { images } : {}),
        }),
      },
    );
  }

  /** Runs the message in a parallel agent, leaving the current turn alone. */
  sendSide(sessionId: string, text: string, images?: ImageAttachment[]): Promise<SendSideResponse> {
    return this.request<SendSideResponse>(`/api/sessions/${encodeURIComponent(sessionId)}/side`, {
      method: 'POST',
      body: JSON.stringify({ text, ...(images && images.length > 0 ? { images } : {}) }),
    });
  }

  cancelSide(sessionId: string, sideId: string): Promise<{ cancelled: boolean }> {
    return this.request<{ cancelled: boolean }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/side/${encodeURIComponent(sideId)}/cancel`,
      { method: 'POST' },
    );
  }

  sideDiff(sessionId: string, sideId: string): Promise<{ diff: string }> {
    return this.request<{ diff: string }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/side/${encodeURIComponent(sideId)}/diff`,
    );
  }

  discardSideWorktree(sessionId: string, sideId: string): Promise<{ discarded: boolean }> {
    return this.request<{ discarded: boolean }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/side/${encodeURIComponent(sideId)}/worktree`,
      { method: 'DELETE' },
    );
  }

  cancelTurn(sessionId: string): Promise<{ cancelled: boolean }> {
    return this.request<{ cancelled: boolean }>(`/api/sessions/${encodeURIComponent(sessionId)}/cancel`, {
      method: 'POST',
    });
  }

  listCheckpoints(sessionId: string): Promise<ListCheckpointsResponse> {
    return this.request<ListCheckpointsResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/checkpoints`,
    );
  }

  rewindSession(sessionId: string, seq: number): Promise<RewindSessionResponse> {
    const body: RewindSessionRequest = { seq };
    return this.request<RewindSessionResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/rewind`,
      { method: 'POST', body: JSON.stringify(body) },
    );
  }

  getProjectVerify(path: string): Promise<ProjectVerifySettings> {
    return this.request<ProjectVerifySettings>(`/api/projects/verify?path=${encodeURIComponent(path)}`);
  }

  putProjectVerify(
    path: string,
    settings: { checks: VerifyCheck[]; defaultEnabled: boolean },
  ): Promise<ProjectVerifySettings> {
    return this.request<ProjectVerifySettings>(`/api/projects/verify?path=${encodeURIComponent(path)}`, {
      method: 'PUT',
      body: JSON.stringify(settings),
    });
  }

  cancelDelegation(sessionId: string, delegationId: string): Promise<{ cancelled: boolean }> {
    return this.request<{ cancelled: boolean }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/delegations/${encodeURIComponent(delegationId)}/cancel`,
      { method: 'POST' },
    );
  }

  getDelegationLog(sessionId: string, delegationId: string): Promise<{ events: Array<{ timestamp: string; event: StreamEventPayload }> }> {
    return this.request(
      `/api/sessions/${encodeURIComponent(sessionId)}/delegations/${encodeURIComponent(delegationId)}/log`,
    );
  }

  getDelegationDiff(sessionId: string, delegationId: string): Promise<{ diff: string }> {
    return this.request<{ diff: string }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/delegations/${encodeURIComponent(delegationId)}/diff`,
    );
  }

  discardDelegation(sessionId: string, delegationId: string): Promise<{ discarded: boolean }> {
    return this.request<{ discarded: boolean }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/delegations/${encodeURIComponent(delegationId)}/worktree`,
      { method: 'DELETE' },
    );
  }

  getSupervisor(sessionId: string): Promise<SessionSupervisorSettings> {
    return this.request<SessionSupervisorSettings>(`/api/sessions/${encodeURIComponent(sessionId)}/supervisor`);
  }

  patchSupervisor(sessionId: string, changes: Partial<SessionSupervisorSettings>): Promise<SessionSupervisorSettings> {
    return this.request<SessionSupervisorSettings>(`/api/sessions/${encodeURIComponent(sessionId)}/supervisor`, {
      method: 'PATCH',
      body: JSON.stringify(changes),
    });
  }

  /** Runs the project's checks now as a fresh cycle (409 if busy or nothing configured). */
  runSupervisor(sessionId: string): Promise<{ started: boolean }> {
    return this.request<{ started: boolean }>(`/api/sessions/${encodeURIComponent(sessionId)}/supervisor/run`, { method: 'POST' });
  }

  /** Cancels pending/running checks only; the agent turn is not interrupted. */
  cancelSupervisor(sessionId: string): Promise<{ cancelled: boolean }> {
    return this.request<{ cancelled: boolean }>(`/api/sessions/${encodeURIComponent(sessionId)}/supervisor/cancel`, { method: 'POST' });
  }

  resolveMcpRequest(
    sessionId: string,
    requestId: string,
    body: ResolveMcpRequestBody,
  ): Promise<{ ok: true }> {
    return this.request<{ ok: true }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/mcp-requests/${encodeURIComponent(requestId)}`,
      { method: 'POST', body: JSON.stringify(body) },
    );
  }

  createTicket(purpose: AuthTicketPurpose, sessionId?: string): Promise<AuthTicketResponse> {
    return this.request<AuthTicketResponse>('/api/auth/ticket', {
      method: 'POST',
      body: JSON.stringify(sessionId ? { purpose, sessionId } : { purpose }),
    });
  }

  getNotifications(): Promise<NotificationsResponse> {
    return this.request<NotificationsResponse>('/api/notifications');
  }

  openInObsidian(path: string, project?: string): Promise<OpenObsidianResponse> {
    const body: OpenObsidianRequest = project ? { path, project } : { path };
    return this.request<OpenObsidianResponse>('/api/obsidian/open', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  markNotificationsRead(req: MarkNotificationsReadRequest): Promise<{ ok: boolean; ids: string[] }> {
    return this.request<{ ok: boolean; ids: string[] }>('/api/notifications/read', {
      method: 'POST',
      body: JSON.stringify(req),
    });
  }

  connectNotifications(onEvent: (ev: NotificationStreamEvent) => void): { close: () => void } {
    let closedByUser = false;
    let activeSocket: WebSocket | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let attempt = 0;

    const scheduleReconnect = () => {
      if (closedByUser) return;
      attempt++;
      const delay = Math.min(this.reconnectDelayMs * Math.pow(1.5, attempt - 1), 10000);
      retryTimer = setTimeout(() => {
        void open();
      }, delay);
    };

    const open = async () => {
      if (closedByUser) return;
      let ticket: string;
      try {
        const res = await this.createTicket('notifications');
        ticket = res.ticket;
      } catch {
        scheduleReconnect();
        return;
      }
      if (closedByUser) return;
      const url = `${this.wsBaseUrl}/api/notifications/stream?ticket=${encodeURIComponent(ticket)}`;
      const ws = this.wsFactory(url);
      activeSocket = ws;

      ws.onopen = () => {
        attempt = 0;
      };
      ws.onmessage = (evt) => {
        try {
          const parsed = JSON.parse(String(evt.data)) as NotificationStreamEvent;
          if (parsed && typeof parsed.type === 'string') {
            onEvent(parsed);
          }
        } catch {
          // Ignore malformed notification frames.
        }
      };
      ws.onclose = () => {
        scheduleReconnect();
      };
      ws.onerror = () => {};
    };

    void open();

    return {
      close: () => {
        closedByUser = true;
        if (retryTimer) clearTimeout(retryTimer);
        activeSocket?.close();
      },
    };
  }

  async getApkDownloadUrl(): Promise<string> {
    const { ticket } = await this.createTicket('apk');
    return `${this.baseUrl}/api/apk?ticket=${encodeURIComponent(ticket)}`;
  }

  listSchedules(): Promise<ScheduleListResponse> {
    return this.request<ScheduleListResponse>('/api/schedules');
  }

  /** Older daemons do not have this route and answer 404. */
  listScheduleGithubRepos(cwd: string): Promise<ScheduleGithubReposResponse> {
    return this.request<ScheduleGithubReposResponse>(
      `/api/schedules/github-repos?cwd=${encodeURIComponent(cwd)}`,
    );
  }

  getSchedule(id: string): Promise<ScheduleJob> {
    return this.request<ScheduleJob>(`/api/schedules/${encodeURIComponent(id)}`);
  }

  createSchedule(req: CreateScheduleRequest): Promise<ScheduleJob> {
    return this.request<ScheduleJob>('/api/schedules', {
      method: 'POST',
      body: JSON.stringify(req),
    });
  }

  updateSchedule(id: string, req: UpdateScheduleRequest): Promise<ScheduleJob> {
    return this.request<ScheduleJob>(`/api/schedules/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(req),
    });
  }

  deleteSchedule(id: string): Promise<{ ok: boolean; id: string }> {
    return this.request<{ ok: boolean; id: string }>(`/api/schedules/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  }

  pauseSchedule(id: string): Promise<ScheduleJob> {
    return this.request<ScheduleJob>(`/api/schedules/${encodeURIComponent(id)}/pause`, {
      method: 'POST',
    });
  }

  resumeSchedule(id: string): Promise<ScheduleJob> {
    return this.request<ScheduleJob>(`/api/schedules/${encodeURIComponent(id)}/resume`, {
      method: 'POST',
    });
  }

  decideExternalApproval(id: string, body: DecideExternalApprovalRequest): Promise<ScheduleJob> {
    return this.request<ScheduleJob>(`/api/schedules/${encodeURIComponent(id)}/external-approval`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  runScheduleNow(id: string): Promise<ScheduleRun> {
    return this.request<ScheduleRun>(`/api/schedules/${encodeURIComponent(id)}/run`, {
      method: 'POST',
    });
  }

  getScheduleRuns(id: string): Promise<ScheduleRunsResponse> {
    return this.request<ScheduleRunsResponse>(`/api/schedules/${encodeURIComponent(id)}/runs`);
  }

  getScheduleHeldIssues(id: string): Promise<HeldIssuesResponse> {
    return this.request<HeldIssuesResponse>(
      `/api/schedules/${encodeURIComponent(id)}/held-issues`,
    );
  }

  releaseScheduleHeldIssue(
    id: string,
    issueNumber: number,
    opts?: ReleaseHeldIssueRequest,
  ): Promise<ReleaseHeldIssueResponse> {
    return this.request<ReleaseHeldIssueResponse>(
      `/api/schedules/${encodeURIComponent(id)}/held-issues/${encodeURIComponent(String(issueNumber))}/release`,
      {
        method: 'POST',
        body: JSON.stringify(opts ?? {}),
      },
    );
  }

  connectSchedulesStream(handlers: ScheduleStreamHandlers): { close: () => void } {
    let closedByUser = false;
    let activeSocket: WebSocket | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let attempt = 0;

    const scheduleReconnect = () => {
      if (closedByUser) return;
      attempt++;
      handlers.onStatus?.('reconnecting');
      const delay = Math.min(this.reconnectDelayMs * Math.pow(1.5, attempt - 1), 10000);
      retryTimer = setTimeout(() => {
        void open();
      }, delay);
    };

    const open = async () => {
      if (closedByUser) return;
      if (attempt === 0) handlers.onStatus?.('connecting');
      let ticket: string;
      try {
        const res = await this.createTicket('schedules');
        ticket = res.ticket;
      } catch {
        scheduleReconnect();
        return;
      }
      if (closedByUser) return;
      const url = `${this.wsBaseUrl}/api/schedules/stream?ticket=${encodeURIComponent(ticket)}`;
      const ws = this.wsFactory(url);
      activeSocket = ws;

      ws.onopen = () => {
        attempt = 0;
        handlers.onStatus?.('connected');
      };
      ws.onmessage = (evt) => {
        try {
          const parsed = JSON.parse(String(evt.data)) as ScheduleStreamEvent;
          if (parsed && typeof parsed.type === 'string') {
            handlers.onEvent(parsed);
          }
        } catch {
          // Ignore malformed schedule stream frames.
        }
      };
      ws.onclose = () => {
        scheduleReconnect();
      };
      ws.onerror = () => {};
    };

    void open();

    return {
      close: () => {
        closedByUser = true;
        if (retryTimer) clearTimeout(retryTimer);
        activeSocket?.close();
        handlers.onStatus?.('closed');
      },
    };
  }

  connectStream(
    sessionId: string,
    initialSinceSeq: number,
    handlers: StreamHandlers,
  ): { close: () => void } {
    let lastSeq = initialSinceSeq;
    let closedByUser = false;
    let activeSocket: WebSocket | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let attempt = 0;

    const scheduleReconnect = () => {
      if (closedByUser) {
        handlers.onStatus?.('closed');
        return;
      }
      attempt++;
      handlers.onStatus?.('reconnecting');
      const delay = Math.min(this.reconnectDelayMs * Math.pow(1.5, attempt - 1), 10000);
      retryTimer = setTimeout(() => {
        void open();
      }, delay);
    };

    const open = async () => {
      if (closedByUser) return;
      handlers.onStatus?.(attempt === 0 ? 'connecting' : 'reconnecting');

      let ticket: string;
      try {
        const res = await this.createTicket('stream', sessionId);
        ticket = res.ticket;
      } catch {
        scheduleReconnect();
        return;
      }

      if (closedByUser) return;
      const url = `${this.wsBaseUrl}/api/sessions/${encodeURIComponent(sessionId)}/stream?sinceSeq=${lastSeq}&ticket=${encodeURIComponent(ticket)}`;
      const ws = this.wsFactory(url);
      activeSocket = ws;

      ws.onopen = () => {
        attempt = 0;
        handlers.onStatus?.('connected');
      };

      ws.onmessage = (evt) => {
        try {
          const parsed = JSON.parse(String(evt.data)) as SequencedEvent;
          if (typeof parsed.seq !== 'number' || parsed.seq <= lastSeq) return;
          lastSeq = parsed.seq;
          handlers.onEvent(parsed);
        } catch {
          // Ignore malformed event frames.
        }
      };

      ws.onclose = (evt) => {
        if (evt?.code === 1008) {
          closedByUser = true;
          handlers.onStatus?.('closed');
          handlers.onSessionLost?.();
          return;
        }
        scheduleReconnect();
      };

      ws.onerror = () => {
        // onclose will trigger reconnect.
      };
    };

    void open();

    return {
      close: () => {
        closedByUser = true;
        if (retryTimer) clearTimeout(retryTimer);
        activeSocket?.close();
        handlers.onStatus?.('closed');
      },
    };
  }

  /**
   * Holds the one browser link of this Chrome. Reconnects until closed, replaced (4000), refused
   * because another Chrome holds it (4009) or by the daemon (1008, or a 4xx to the ticket request).
   */
  connectBrowserLink(
    options: { clientId: string; takeover?: boolean },
    handlers: BrowserLinkHandlers,
  ): BrowserLinkConnection {
    let closedByUser = false;
    let activeSocket: WebSocket | null = null;
    let ready = false;
    // Taking over is a one-time choice: a later reconnect must not steal the link back.
    let takeover = options.takeover === true;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let pingTimer: ReturnType<typeof setInterval> | null = null;
    let attempt = 0;

    const stopPing = () => {
      if (pingTimer) clearInterval(pingTimer);
      pingTimer = null;
    };

    const scheduleReconnect = () => {
      if (closedByUser) return;
      attempt++;
      const delay = Math.min(this.reconnectDelayMs * Math.pow(1.5, attempt - 1), 10000);
      retryTimer = setTimeout(() => {
        void open();
      }, delay);
    };

    const open = async () => {
      if (closedByUser) return;
      let ticket: string;
      try {
        ticket = (await this.createTicket('browser')).ticket;
      } catch (err) {
        const status = (err as { status?: number }).status ?? 0;
        if (status >= 400 && status < 500 && status !== 408 && status !== 429) {
          if (!closedByUser) handlers.onStop?.('refused');
          return;
        }
        scheduleReconnect();
        return;
      }
      if (closedByUser) return;
      const query = `ticket=${encodeURIComponent(ticket)}&clientId=${encodeURIComponent(options.clientId)}`;
      const ws = this.wsFactory(`${this.wsBaseUrl}/api/browser/stream?${query}${takeover ? '&takeover=1' : ''}`);
      activeSocket = ws;
      ws.onopen = () => {
        ready = true;
        stopPing();
        pingTimer = setInterval(() => {
          if (ready && ws.readyState === 1) ws.send(JSON.stringify({ type: 'browser_ping' } satisfies BrowserLinkClientFrame));
        }, BROWSER_PING_INTERVAL_MS);
      };
      ws.onmessage = (evt) => {
        if (closedByUser) return;
        let frame: BrowserLinkServerFrame;
        try {
          frame = JSON.parse(String(evt.data)) as BrowserLinkServerFrame;
        } catch {
          return;
        }
        if (typeof frame?.type !== 'string' || frame.type === 'browser_pong') return;
        if (frame.type === 'browser_hello') {
          attempt = 0;
          takeover = false;
        }
        handlers.onFrame(frame);
      };
      ws.onclose = (evt) => {
        ready = false;
        stopPing();
        handlers.onDisconnect?.();
        if (closedByUser) return;
        if (evt?.code === BROWSER_CLOSE_REPLACED) handlers.onStop?.('replaced');
        else if (evt?.code === BROWSER_CLOSE_IN_USE) handlers.onStop?.('in_use');
        else if (evt?.code === 1008) handlers.onStop?.('refused');
        else scheduleReconnect();
      };
      ws.onerror = () => {};
    };

    void open();

    return {
      send: (frame) => {
        if (ready && !closedByUser) activeSocket?.send(JSON.stringify(frame));
      },
      close: () => {
        closedByUser = true;
        stopPing();
        if (retryTimer) clearTimeout(retryTimer);
        activeSocket?.close();
      },
    };
  }
}
