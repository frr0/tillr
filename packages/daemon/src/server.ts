import {
  configuredManagedMcp,
  MANAGED_MCP_ENGINES,
  redactManagedMcp,
  setManagedMcpEnabled,
  validateManagedMcp,
} from './managedMcp.js';
import { listSharedExtensionItems, managedSummary, stillLoadsMcpReason, stillLoadsNativeMcp } from './sharedExtensions.js';
import { createSharedSkill, linkClaudeSkills, SHARED_SKILLS_ORIGIN, SharedSkillError } from './sharedSkills.js';
import { BrowseError, type BrowseFetcher } from './browseGithub.js';
import { McpBrowser } from './browseMcp.js';
import { SkillBrowser } from './browseSkills.js';
import { DAEMON_VERSION } from './version.js';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { TerminalManager } from './terminals.js';
import Fastify, { type FastifyError, type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import cors from '@fastify/cors';
import websocket from '@fastify/websocket';
import type {
  AgentType,
  AuthTicketRequest,
  CreateScheduleRequest,
  DecideExternalApprovalRequest,
  CreateSessionRequest,
  CreateTerminalRequest,
  TerminalClientMessage,
  TerminalInfoResponse,
  TerminalServerMessage,
  EffortLevel,
  ExecPromptResponse,
  ExecRequest,
  ExecResponse,
  HandoffConfig,
  HandoffConfigResponse,
  TranscribeResponse,
  UpdateTranscriptionConfigRequest,
  HandoffRequest,
  HandoffResponse,
  HealthResponse,
  HeldIssuesResponse,
  ProjectInfo,
  ProviderKeysResponse,
  ReleaseHeldIssueRequest,
  ReleaseHeldIssueResponse,
  SetProjectPinnedRequest,
  ImageAttachment,
  MarkNotificationsReadRequest,
  NativeBillingMode,
  NativeConfigInfo,
  NotificationsResponse,
  OpenObsidianRequest,
  ScheduleGithubReposResponse,
  ScheduleListResponse,
  ScheduleRunsResponse,
  SendMessageRequest,
  SetProviderKeyRequest,
  ToggleExtensionRequest,
  ToggleSharedExtensionRequest,
  SharedExtensionsResponse,
  UpdateEnergySettingsRequest,
  UpdateKeepAwakeRequest,
  UpdateNativeConfigRequest,
  UpdateScheduleRequest,
  UpdateSessionRequest,
  SessionSupervisorSettings,
} from '@tillr/shared';
import { NATIVE_BILLING_MODES, type ExtensionItem, type ExtensionsCatalog } from '@tillr/shared';
import {
  defaultConfigPath,
  isTranscriptionLanguage,
  normalizeHandoffConfig,
  normalizeTranscriptionConfig,
  saveConfigAtomic,
  type DaemonConfig,
  type NativeConfig,
} from './config.js';
import { MAX_WAV_BYTES, MAX_DURATION_SEC, TranscriptionError, TranscriptionManager } from './transcription.js';
import { isAllowedOrigin, MIN_UNGUESSABLE_TOKEN_LENGTH, TicketStore, verifyBearerToken } from './auth.js';
import { isValidExtensionId, isValidSkillId, listExtensions, toggleExtension } from './extensions.js';
import { InvalidCwdError, createProject, listProjects, validateProjectCwd } from './projects.js';
import {
  isValidConversationId,
  readCodexConversation,
  readOpencodeConversation,
  listAllConversations,
  readAgyParentIds,
  readAgyConversation,
  readClaudeConversation,
} from './history/index.js';
import {
  SessionBusyError,
  BrowserUnavailableError,
  BrowserGrantSaveError,
  InvalidMessageError,
  SessionManager,
  SessionNotFoundError,
  TooManySessionsError,
  type SessionEventContext,
} from './sessions/sessionManager.js';
import { ProjectPinStore } from './projectPins.js';
import { WorktreeProjectStore } from './worktreeProjects.js';
import { VerifyStore } from './verifyStore.js';
import { Supervisor, SupervisorConflictError } from './supervisor.js';
import { HandoffConflictError, HandoffManager } from './handoff.js';
import { isAgentType } from './agents.js';
import { createRemoteAccessController, RemoteAccessError, resolveApkPath, type RemoteAccessController } from './remoteAccess.js';
import { TunnelError, type TunnelManager } from './tunnel.js';
import { NativeConfigError, resolveNativeConfig } from './native/nativeAdapter.js';
import { createDefaultModelFetchers, ModelService, ModelsUnavailableError, NATIVE_MODEL_ID_RE } from './models.js';
import { CompletionNotifier } from './completionNotifier.js';
import { NotificationStore } from './notifications.js';
import { RequestNotifier } from './requestNotifier.js';
import {
  ObsidianFileNotFoundError,
  ObsidianValidationError,
  ObsidianVaultNotFoundError,
  openInObsidian,
} from './obsidian.js';
import {
  applyProviderKey,
  buildProviderEnv,
  getProviderKeysResponse,
  validateProviderKey,
} from './providerKeys.js';
import { createDefaultQuotaFetchers, QuotaService } from './quota.js';
import { CliLoginService } from './cliLogin.js';
import { SystemMonitor } from './systemMonitor.js';
import { KeepAwakeController } from './keepAwake.js';
import type { HarnessEventLog } from './harnessLog.js';
import { defaultWorktreesRoot, UnbornGitRepositoryError } from './checkpoints.js';
import type { TillrMcpHost } from './tillrMcp/host.js';
import type { ExternalDecisionStore, GithubIdentity } from './githubGuard/index.js';
import type { DelegationManager } from './delegation/delegationManager.js';
import type { SideAgentManager } from './delegation/sideAgentManager.js';
import { orphanedSides, stripSideReports, withSideClosureLock } from './delegation/sideContext.js';
import type { BrowserBridge } from './browserBridge.js';
import type { McpResolution } from './tillrMcp/requestRegistry.js';
import {
  ScheduleBusyError,
  ScheduleNotFoundError,
  SchedulerService,
  ScheduleValidationError,
} from './scheduler/index.js';

export interface ServerDeps {
  config: DaemonConfig;
  /** Path to config.json for atomic persistence (e.g. provider API keys). */
  configPath?: string;
  sessionManager: SessionManager;
  notificationStore?: NotificationStore;
  systemMonitor?: SystemMonitor;
  keepAwake?: KeepAwakeController;
  modelService?: ModelService;
  projectPinStore?: ProjectPinStore;
  worktreeProjects?: WorktreeProjectStore;
  verifyStore?: VerifyStore;
  brainDir?: string;
  claudeProjectsDir?: string;
  opencodeDbPath?: string;
  codexSessionsDir?: string;
  /** Antigravity `conversation_summaries.db`, which records subagent parentage. */
  agySummariesDbPath?: string;
  /** Home directory whose agent configs back `/api/extensions`. Defaults to os.homedir(). */
  extensionsHomeDir?: string;
  /** Network access of `/api/browse` (tests). */
  browseFetcher?: BrowseFetcher;
  /** Chats whose cwd is inside it count as automated probes. Defaults to os.tmpdir(). */
  tmpDir?: string;
  maxAuthFailuresPerMin?: number;
  maxConcurrentExec?: number;
  worktreesRoot?: string;
  terminalManager?: TerminalManager;
  /** Canonical event log served by `/api/conversations/:agent/:id/events`. */
  harnessLog?: Pick<HarnessEventLog, 'read'> & Partial<Pick<HarnessEventLog, 'resolveHead' | 'append'>>;
  /** Daemon-hosted `helm` MCP server; its pending requests are resolved through the REST API. */
  tillrMcp?: Pick<TillrMcpHost, 'registry'>;
  /** True when this process serves loopback only (`--local-only` or remote access disabled). */
  localOnly?: boolean;
  /** Graceful shutdown hook for remote-access handoff (avoids abrupt SIGTERM termination on Windows). */
  onExit?: () => void;
  /** Overrides the remote-access controller (tests). */
  remoteAccess?: RemoteAccessController;
  /** Override APK candidate path(s) checked by remote access and served by `/api/apk` (tests). */
  apkPath?: string;
  apkPaths?: readonly string[];
  /** Shared with `serve`, which starts it on startup and closes it on shutdown. */
  tunnel?: TunnelManager;
  quotaService?: QuotaService;
  cliLoginService?: Pick<CliLoginService, 'getStatuses' | 'invalidate'>;
  delegationManager?: Pick<DelegationManager, 'cancel' | 'log' | 'diff' | 'discard'>;
  sideAgentManager?: Pick<SideAgentManager, 'start' | 'cancel' | 'diff' | 'discard' | 'knows'>;
  browserBridge?: BrowserBridge;
  handoffManager?: HandoffManager;
  transcriptionManager?: TranscriptionManager;
  schedulerService?: SchedulerService;
  /** Shared with the runtime GitHub gate; used by the default SchedulerService. */
  githubIdentity?: GithubIdentity;
  externalDecisions?: ExternalDecisionStore;
  /** When true, a default SchedulerService is not started automatically on buildServer(). */
  disableScheduler?: boolean;
}

/**
 * Builds the `-c` script for a terminal command (read from `$TILLR_CMD`). The user's rc file is
 * sourced non-interactively so aliases/functions work, and `eval` parses the command after them.
 * `-i` is avoided on purpose: interactive rc files often `exec tmux` or expect a tty.
 */
export function buildInteractiveShellScript(shellPath: string): string {
  const cwdTrap = `trap 'pwd > "$TILLR_CWD_FILE" 2>/dev/null' EXIT`;
  const name = path.basename(shellPath);
  const rc =
    name === 'zsh'
      ? '[[ -f ~/.zshrc ]] && source ~/.zshrc >/dev/null 2>&1 </dev/null\n'
      : name === 'bash'
        ? 'shopt -s expand_aliases\n[ -f ~/.bashrc ] && source ~/.bashrc >/dev/null 2>&1 </dev/null\n'
        : '';
  return `${rc}${cwdTrap}\neval "$TILLR_CMD"`;
}

export function buildServer(deps: ServerDeps): FastifyInstance {
  const app = Fastify({ logger: false, bodyLimit: 20 * 1024 * 1024 });
  const { config, sessionManager, harnessLog, brainDir, claudeProjectsDir, opencodeDbPath, codexSessionsDir } = deps;
  const configPath = deps.configPath ?? defaultConfigPath();
  const { agySummariesDbPath, tmpDir, extensionsHomeDir } = deps;
  const worktreesRoot = deps.worktreesRoot ?? defaultWorktreesRoot();
  const validateCwd = (cwd: string) =>
    validateProjectCwd(cwd, config.projectsRoot, config.generalDir, worktreesRoot);
  const maxAuthFailures = deps.maxAuthFailuresPerMin ?? 20;
  const maxConcurrentExec = deps.maxConcurrentExec ?? 4;
  const quotaService = deps.quotaService ?? new QuotaService(
    60_000,
    createDefaultQuotaFetchers((agent) => buildProviderEnv(agent, config)),
  );
  const cliLoginService = deps.cliLoginService ?? new CliLoginService();
  const providerKeysResponse = async (): Promise<ProviderKeysResponse> => {
    type Statuses = Awaited<ReturnType<CliLoginService['getStatuses']>>;
    let statuses: Statuses = {};
    let timer: NodeJS.Timeout | undefined;
    try {
      const pending = cliLoginService.getStatuses();
      // Login detection is informational: don't stall the settings screen on a slow CLI.
      const timeout = new Promise<Statuses>((resolve) => {
        timer = setTimeout(() => resolve({}), 1_500);
        timer.unref?.();
      });
      statuses = await Promise.race([pending, timeout]);
    } catch {
      // Login detection is informational only; never fail the key listing because of it.
    } finally {
      if (timer) clearTimeout(timer);
    }
    return getProviderKeysResponse(config, process.env, statuses);
  };
  const systemMonitor = deps.systemMonitor ?? new SystemMonitor();
  const keepAwake = deps.keepAwake ?? new KeepAwakeController();
  const modelService =
    deps.modelService ??
    new ModelService(createDefaultModelFetchers((agent) => buildProviderEnv(agent, config)));
  const notificationStore = deps.notificationStore ?? new NotificationStore();
  const projectPinStore = deps.projectPinStore ?? new ProjectPinStore();
  const verifyStore = deps.verifyStore ?? new VerifyStore();
  const worktreeProjects = deps.worktreeProjects ?? new WorktreeProjectStore(worktreesRoot);
  const pushCompletion = (ctx: SessionEventContext, preview: string) => {
    notificationStore.push({
      sessionId: ctx.sessionId,
      conversationId: ctx.conversationId,
      agent: ctx.agent,
      cwd: ctx.cwd,
      projectCwd: ctx.projectCwd,
      preview,
      kind: 'turn_complete',
    });
  };
  const hasPendingFollowUp = (id: string) => supervisor.isBusy(id) || handoffManager.isInProgress(id);
  const completionNotifier = new CompletionNotifier({
    hasPendingWork: (id) => sessionManager.hasPendingWork(id),
    hasPendingFollowUp,
    notify: pushCompletion,
  });
  const supervisor = new Supervisor({
    manager: sessionManager,
    verifyStore,
    quotaService,
    notify: (ctx, preview) => {
      // A fix turn that stalled may never end: report it now. Otherwise the outcome is the chat's completion.
      if (sessionManager.getSupervisorContext(ctx.sessionId).running) pushCompletion(ctx, preview);
      else completionNotifier.complete(ctx, preview);
    },
  });
  const handoffManager = deps.handoffManager ?? new HandoffManager({ manager: sessionManager, getConfig: () => config });
  const transcriptionManager = deps.transcriptionManager ?? new TranscriptionManager({
    getConfig: () => normalizeTranscriptionConfig(config.transcription),
  });
  // Before the server waits for open requests to end, so a running transcription does not delay shutdown.
  app.addHook('preClose', async () => {
    await transcriptionManager.close();
  });
  const ownsScheduler = !deps.schedulerService;
  const schedulerService = deps.schedulerService ?? new SchedulerService({
    storePath: path.join(path.dirname(configPath), 'schedules.json'),
    quotaService,
    sessionManager,
    hasPendingFollowUp,
    abortHandoff: (id) => handoffManager.abort(id),
    notificationStore,
    validateCwd,
    githubIdentity: deps.githubIdentity,
    externalDecisions: deps.externalDecisions,
  });
  handoffManager.setStopsChatOnHandoff((id) => schedulerService.stopsChatOnHandoff(id));
  if (ownsScheduler && !deps.disableScheduler) {
    schedulerService.start();
  }
  const ticketStore = new TicketStore();
  /** Browser stream requests authenticated by a ticket. */
  const browserStreams = new WeakSet<object>();
  if (deps.browserBridge) {
    sessionManager.attachBrowser(deps.browserBridge);
  }
  app.addHook('onClose', async () => {
    completionNotifier.dispose();
    supervisor.dispose();
    if (!deps.handoffManager) handoffManager.dispose();
    if (ownsScheduler) schedulerService.stop();
  });
  const terminalManager = deps.terminalManager ?? new TerminalManager();

  const requestNotifier = new RequestNotifier(notificationStore);
  const removeCompletionHook = sessionManager.addSessionRemovedHook((id) => {
    completionNotifier.discard(id);
    requestNotifier.discard(id);
  });
  const removeSessionHook = sessionManager.addEventHook((ctx, ev) => {
    completionNotifier.onEvent(ctx, ev);
    if (ev.type === 'user_message') {
      notificationStore.markRead({
        sessionId: ctx.sessionId,
        conversationId: ctx.conversationId,
      });
    } else if (ev.type === 'error') {
      notificationStore.push({
        sessionId: ctx.sessionId,
        conversationId: ctx.conversationId,
        agent: ctx.agent,
        cwd: ctx.cwd,
        projectCwd: ctx.projectCwd,
        preview: ev.message,
        kind: 'error',
      });
    }
    requestNotifier.onEvent(ctx, ev);
  });
  const authFailures = new Map<string, number[]>();
  let activeExecCount = 0;

  const isAuthRateLimited = (ip: string): boolean => {
    const now = Date.now();
    const recent = (authFailures.get(ip) ?? []).filter((ts) => now - ts < 60_000);
    if (recent.length === 0) {
      authFailures.delete(ip);
      return false;
    }
    authFailures.set(ip, recent);
    return recent.length >= maxAuthFailures;
  };

  const recordAuthFailure = (ip: string): void => {
    const now = Date.now();
    const recent = (authFailures.get(ip) ?? []).filter((ts) => now - ts < 60_000);
    recent.push(now);
    authFailures.set(ip, recent);
  };

  const rejectRateLimited = (reply: FastifyReply): FastifyReply =>
    reply.code(429).header('Retry-After', '60').send({ error: 'Too many failed auth attempts' });

  const rejectUnauthorized = (request: FastifyRequest, reply: FastifyReply): FastifyReply => {
    const clientIp = request.ip || 'unknown';
    if (isAuthRateLimited(clientIp)) return rejectRateLimited(reply);
    recordAuthFailure(clientIp);
    return reply.code(401).send({ error: 'Unauthorized' });
  };

  app.register(cors, {
    origin: (origin, cb) => {
      cb(null, isAllowedOrigin(origin));
    },
  });
  app.register(websocket);

  app.addHook('onRequest', async (request, reply) => {
    if (!isAllowedOrigin(request.headers.origin)) {
      return reply.code(403).send({ error: 'Forbidden origin' });
    }

    // Behind a tunnel or reverse proxy every client shares one IP, so blocking before the credential
    // check would let anyone lock out authenticated clients. Generated tokens (256-bit) and tickets
    // cannot be guessed, so only a short, hand-written token needs that block.
    if (config.authToken.length < MIN_UNGUESSABLE_TOKEN_LENGTH && isAuthRateLimited(request.ip || 'unknown')) {
      return rejectRateLimited(reply);
    }

    // The raw path, as routed: URL normalization would let a ticket open another route.
    const pathname = request.url.split('?')[0];
    const query = request.query as Record<string, unknown>;
    // Only a ticket opens the link, so it is consumed even next to a bearer token.
    if (pathname === '/api/browser/stream' && ticketStore.consume(query?.ticket, 'browser')) {
      browserStreams.add(request.raw);
      return;
    }

    if (verifyBearerToken(config.authToken, request.headers.authorization)) {
      return;
    }

    const streamMatch = /^\/api\/sessions\/([^/]+)\/stream$/.exec(pathname);
    if (streamMatch) {
      let sessionId: string;
      try {
        sessionId = decodeURIComponent(streamMatch[1]);
      } catch {
        return rejectUnauthorized(request, reply);
      }
      if (ticketStore.consume(query?.ticket, 'stream', sessionId)) {
        return;
      }
    } else if (/^\/api\/terminals\/[^/]+\/stream$/.test(pathname)) {
      const terminalId = pathname.split('/')[3];
      if (ticketStore.consume(query?.ticket, 'terminal', terminalId)) {
        return;
      }
    } else if (pathname === '/api/apk') {
      if (ticketStore.consume(query?.ticket, 'apk')) {
        return;
      }
    } else if (pathname === '/api/notifications/stream') {
      if (ticketStore.consume(query?.ticket, 'notifications')) {
        return;
      }
    } else if (pathname === '/api/schedules/stream') {
      if (ticketStore.consume(query?.ticket, 'schedules')) {
        return;
      }
    }

    return rejectUnauthorized(request, reply);
  });

  app.post('/api/auth/ticket', async (request, reply) => {
    const body = request.body as Partial<AuthTicketRequest> | undefined;
    if (
      !body ||
      (body.purpose !== 'stream' &&
        body.purpose !== 'apk' &&
        body.purpose !== 'notifications' &&
        body.purpose !== 'schedules' &&
        body.purpose !== 'terminal' &&
        body.purpose !== 'browser')
    ) {
      return reply.code(400).send({ error: 'Invalid ticket purpose' });
    }
    if (body.purpose === 'terminal') {
      if (typeof body.sessionId !== 'string' || !terminalManager.get(body.sessionId.trim())) {
        return reply.code(400).send({ error: 'A valid terminal id is required for terminal tickets' });
      }
      return reply.code(201).send(ticketStore.issue('terminal', body.sessionId.trim()));
    }
    // A browser ticket opens the browser link: it never names a session.
    if (body.purpose === 'browser' && body.sessionId !== undefined) {
      return reply.code(400).send({ error: 'Browser tickets take no sessionId' });
    }
    if (body.purpose === 'stream') {
      if (typeof body.sessionId !== 'string' || !body.sessionId.trim()) {
        return reply.code(400).send({ error: 'sessionId is required for stream tickets' });
      }
      return reply.code(201).send(ticketStore.issue('stream', body.sessionId.trim()));
    }
    return reply.code(201).send(ticketStore.issue(body.purpose));
  });

  app.get('/api/health', async (): Promise<HealthResponse> => ({
    ok: true,
    version: DAEMON_VERSION,
    projectsRoot: config.projectsRoot,
    generalDir: config.generalDir,
  }));

  const listProjectsWithPins = async (): Promise<ProjectInfo[]> => {
    const [projects, pins] = await Promise.all([
      listProjects(config.projectsRoot),
      // An unreadable pin file must not hide the projects.
      projectPinStore.list().catch(() => new Set<string>()),
    ]);
    return projects.map((p) => (pins.has(p.path) ? { ...p, pinned: true } : p));
  };

  app.get('/api/projects', async () => listProjectsWithPins());

  app.get('/api/projects/verify', async (request, reply) => {
    const query = request.query as { path?: unknown };
    if (typeof query?.path !== 'string' || !query.path.trim()) {
      return reply.code(400).send({ error: 'path query param is required' });
    }
    try {
      const validPath = await validateCwd(query.path);
      return await verifyStore.get(validPath);
    } catch (err) {
      if (err instanceof InvalidCwdError) return reply.code(400).send({ error: err.message });
      throw err;
    }
  });

  app.put('/api/projects/verify', async (request, reply) => {
    const query = request.query as { path?: unknown };
    const body = request.body as { checks?: unknown; defaultEnabled?: unknown; path?: unknown } | undefined;
    const projectPath = typeof query?.path === 'string' ? query.path : body?.path;
    if (typeof projectPath !== 'string' || !projectPath.trim()) {
      return reply.code(400).send({ error: 'path query param is required' });
    }
    if (
      !body || typeof body.defaultEnabled !== 'boolean' || !Array.isArray(body.checks) ||
      body.checks.length > 20 ||
      body.checks.some((check) => !check || typeof check !== 'object' ||
        typeof (check as { command?: unknown }).command !== 'string' ||
        !(check as { command: string }).command.trim() ||
        (check as { command: string }).command.length > 1000 ||
        typeof (check as { enabled?: unknown }).enabled !== 'boolean')
    ) {
      return reply.code(400).send({ error: 'checks and defaultEnabled are required' });
    }
    try {
      const validPath = await validateCwd(projectPath);
      return await verifyStore.set(validPath, {
        checks: body.checks as Array<{ command: string; enabled: boolean }>,
        defaultEnabled: body.defaultEnabled,
      });
    } catch (err) {
      if (err instanceof InvalidCwdError) return reply.code(400).send({ error: err.message });
      throw err;
    }
  });

  app.put('/api/projects/pinned', async (request, reply) => {
    const body = request.body as Partial<SetProjectPinnedRequest> | undefined;
    if (!body || typeof body.path !== 'string' || typeof body.pinned !== 'boolean') {
      return reply.code(400).send({ error: 'path and pinned are required' });
    }
    // Unpinning stays allowed for projects that no longer exist.
    if (body.pinned) {
      const projects = await listProjects(config.projectsRoot);
      if (!projects.some((p) => p.path === body.path)) {
        return reply.code(400).send({ error: 'Unknown project' });
      }
    }
    await projectPinStore.set(body.path, body.pinned);
    return listProjectsWithPins();
  });

  app.post('/api/projects', async (request, reply) => {
    const body = request.body as { name?: unknown } | undefined;
    if (!body || typeof body.name !== 'string') {
      return reply.code(400).send({ error: 'Project name is required' });
    }
    try {
      const created = await createProject(config.projectsRoot, body.name);
      return reply.code(201).send(created);
    } catch (err) {
      if (err instanceof InvalidCwdError) {
        return reply.code(400).send({ error: err.message });
      }
      throw err;
    }
  });

  app.get('/api/quota', async (request) => {
    const query = request.query as { refresh?: string };
    return quotaService.getQuota(query.refresh === '1' || query.refresh === 'true');
  });

  app.get('/api/system', async () => {
    const metrics = await systemMonitor.getMetrics();
    return { ...metrics, keepAwake: keepAwake.getStatus() };
  });

  app.patch('/api/system/energy', async (request, reply) => {
    const body = request.body as Partial<UpdateEnergySettingsRequest> | undefined;
    if (!body || typeof body !== 'object') {
      return reply.code(400).send({ error: 'Invalid energy settings payload' });
    }
    if (
      body.pricePerKwh !== undefined &&
      (typeof body.pricePerKwh !== 'number' ||
        !Number.isFinite(body.pricePerKwh) ||
        body.pricePerKwh < 0 ||
        body.pricePerKwh > 100)
    ) {
      return reply.code(400).send({ error: 'Invalid pricePerKwh' });
    }
    if (
      body.overheadWatts !== undefined &&
      (typeof body.overheadWatts !== 'number' ||
        !Number.isFinite(body.overheadWatts) ||
        body.overheadWatts < 0 ||
        body.overheadWatts > 500)
    ) {
      return reply.code(400).send({ error: 'Invalid overheadWatts' });
    }
    if (
      body.reset !== undefined &&
      body.reset !== 'today' &&
      body.reset !== 'month' &&
      body.reset !== 'all'
    ) {
      return reply.code(400).send({ error: 'Invalid reset scope' });
    }
    const metrics = await systemMonitor.updateSettings(body);
    return { ...metrics, keepAwake: keepAwake.getStatus() };
  });

  app.patch('/api/system/keep-awake', async (request, reply) => {
    const body = request.body as Partial<UpdateKeepAwakeRequest> | undefined;
    if (!body || typeof body !== 'object' || typeof body.enabled !== 'boolean') {
      return reply.code(400).send({ error: 'enabled must be a boolean' });
    }
    const status = await keepAwake.setEnabled(body.enabled);
    const metrics = await systemMonitor.getMetrics();
    return { ...metrics, keepAwake: status };
  });

  app.get('/api/models', async (request, reply) => {
    const { agent, billingMode } = request.query as { agent?: string; billingMode?: string };
    if (!isAgentType(agent)) {
      return reply.code(400).send({ error: 'Invalid agent' });
    }
    let mode: NativeBillingMode | undefined;
    if (billingMode !== undefined) {
      if (agent !== 'native' || !NATIVE_BILLING_MODES.includes(billingMode as NativeBillingMode)) {
        return reply.code(400).send({ error: 'Invalid billingMode (native agent only: api-key | local)' });
      }
      mode = billingMode as NativeBillingMode;
    }
    try {
      return await modelService.getModels(agent, mode ? { billingMode: mode } : undefined);
    } catch (err) {
      if (err instanceof ModelsUnavailableError) {
        return reply.code(503).send({ error: err.message });
      }
      throw err;
    }
  });

  const nativeConfigInfo = (): NativeConfigInfo => {
    const cfg = config.native ?? {};
    return {
      billingMode: cfg.billingMode ?? 'api-key',
      ...(cfg.baseUrl ? { baseUrl: cfg.baseUrl } : {}),
      ...(cfg.model ? { model: cfg.model } : {}),
      ...(cfg.localBaseUrl ? { localBaseUrl: cfg.localBaseUrl } : {}),
      ...(cfg.localModel ? { localModel: cfg.localModel } : {}),
    };
  };

  app.get('/api/native/config', async () => nativeConfigInfo());

  const handoffConfigInfo = (): HandoffConfigResponse => ({
    ...handoffManager.getConfig(),
    vaultPath: handoffManager.getVaultPath(),
  });

  app.get('/api/handoff/config', async () => handoffConfigInfo());

  app.put('/api/handoff/config', async (request, reply) => {
    const body = request.body as Partial<HandoffConfig> | undefined;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return reply.code(400).send({ error: 'Body must be an object' });
    }
    const unknown = Object.keys(body).filter((k) => k !== 'mode' && k !== 'thresholdPct' && k !== 'thresholdTokens');
    if (unknown.length > 0) return reply.code(400).send({ error: `Unknown field: ${unknown[0]}` });
    if (body.mode !== undefined && body.mode !== 'off' && body.mode !== 'ask' && body.mode !== 'auto') {
      return reply.code(400).send({ error: 'Invalid mode (off | ask | auto)' });
    }
    if (
      body.thresholdPct !== undefined &&
      (typeof body.thresholdPct !== 'number' || !Number.isFinite(body.thresholdPct) || body.thresholdPct < 10 || body.thresholdPct > 95)
    ) {
      return reply.code(400).send({ error: 'Invalid thresholdPct (10-95)' });
    }
    if (
      body.thresholdTokens !== undefined &&
      (typeof body.thresholdTokens !== 'number' || !Number.isFinite(body.thresholdTokens) || body.thresholdTokens < 20_000 || body.thresholdTokens > 2_000_000)
    ) {
      return reply.code(400).send({ error: 'Invalid thresholdTokens (20000-2000000)' });
    }
    const next = normalizeHandoffConfig({ ...handoffManager.getConfig(), ...body });
    saveConfigAtomic(configPath, { ...config, handoff: next });
    config.handoff = next;
    return handoffConfigInfo();
  });

  app.get('/api/transcription', async () => transcriptionManager.info());

  app.put('/api/transcription/config', async (request, reply) => {
    const body = request.body as Partial<UpdateTranscriptionConfigRequest> | undefined;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return reply.code(400).send({ error: 'Body must be an object' });
    }
    const unknown = Object.keys(body).filter((k) => k !== 'model' && k !== 'language' && k !== 'autoSend');
    if (unknown.length > 0) return reply.code(400).send({ error: `Unknown field: ${unknown[0]}` });
    if (body.model !== undefined && body.model !== 'base' && body.model !== 'small') {
      return reply.code(400).send({ error: 'Invalid model (base | small)' });
    }
    if (body.language !== undefined && !isTranscriptionLanguage(body.language)) {
      return reply.code(400).send({ error: 'Invalid language (auto or a Whisper language code)' });
    }
    if (body.autoSend !== undefined && typeof body.autoSend !== 'boolean') {
      return reply.code(400).send({ error: 'Invalid autoSend (boolean)' });
    }
    const current = normalizeTranscriptionConfig(config.transcription);
    if (body.model !== undefined && body.model !== current.model && transcriptionManager.downloading) {
      return reply.code(409).send({ error: 'Cancel the running download before changing the model.' });
    }
    const next = normalizeTranscriptionConfig({ ...current, ...body, autoSend: body.autoSend ?? current.autoSend });
    saveConfigAtomic(configPath, { ...config, transcription: next });
    config.transcription = next;
    return transcriptionManager.info();
  });

  app.post('/api/transcription/install', async (_request, reply) => {
    try {
      return transcriptionManager.install();
    } catch (err) {
      if (!(err instanceof TranscriptionError)) throw err;
      return reply.code(err.statusCode).send({ error: err.message });
    }
  });

  app.delete('/api/transcription/install', async (_request, reply) => {
    try {
      return await transcriptionManager.remove();
    } catch (err) {
      if (!(err instanceof TranscriptionError)) throw err;
      return reply.code(err.statusCode).send({ error: err.message });
    }
  });

  // Encapsulated so that only this route accepts raw audio bodies.
  app.register(async (audioApp) => {
    audioApp.addContentTypeParser('audio/wav', { parseAs: 'buffer' }, (_request, body, done) => done(null, body));
    audioApp.post(
      '/api/transcribe',
      {
        bodyLimit: MAX_WAV_BYTES,
        errorHandler: (err: FastifyError, _request, reply) => {
          const status = err.statusCode ?? 500;
          const message =
            status === 413
              ? `The recording is too long (maximum ${MAX_DURATION_SEC} seconds).`
              : status < 500
                ? 'Invalid audio: send a WAV file as audio/wav.'
                : 'Transcription failed.';
          return reply.code(status).send({ error: message });
        },
      },
      async (request, reply): Promise<TranscribeResponse | FastifyReply> => {
        if (!Buffer.isBuffer(request.body)) {
          return reply.code(400).send({ error: 'Invalid audio: send a WAV file as audio/wav.' });
        }
        // The request 'close' event fires once the body is read, so watch the response instead.
        const abort = new AbortController();
        const onClose = () => {
          if (!reply.raw.writableFinished) abort.abort();
        };
        reply.raw.once('close', onClose);
        if (reply.raw.destroyed || request.raw.socket.destroyed) abort.abort();
        try {
          return { text: await transcriptionManager.transcribe(request.body, abort.signal) };
        } catch (err) {
          if (!(err instanceof TranscriptionError)) throw err;
          return reply.code(err.statusCode).send({ error: err.message });
        } finally {
          reply.raw.off('close', onClose);
        }
      },
    );
  });

  app.put('/api/native/config', async (request, reply) => {
    const body = request.body as Partial<UpdateNativeConfigRequest> | undefined;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return reply.code(400).send({ error: 'Body must be an object' });
    }
    const allowed = ['billingMode', 'baseUrl', 'model', 'localBaseUrl', 'localModel'];
    const unknown = Object.keys(body).filter((k) => !allowed.includes(k));
    if (unknown.length > 0) {
      return reply.code(400).send({ error: `Unknown field: ${unknown[0]}` });
    }
    const next: NativeConfig = { ...(config.native ?? {}) };
    if (body.billingMode !== undefined) {
      if (!NATIVE_BILLING_MODES.includes(body.billingMode)) {
        return reply.code(400).send({ error: 'Invalid billingMode (api-key | local)' });
      }
      next.billingMode = body.billingMode;
    }
    for (const key of ['baseUrl', 'localBaseUrl'] as const) {
      const value = body[key];
      if (value === undefined) continue;
      if (value === null || (typeof value === 'string' && value.trim() === '')) {
        delete next[key];
        continue;
      }
      let parsed: URL | undefined;
      try {
        // WHATWG URL silently strips control characters, but the config loader rejects them.
        parsed = typeof value === 'string' && !/[\r\n\0]/.test(value) ? new URL(value.trim()) : undefined;
      } catch {
        parsed = undefined;
      }
      if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
        return reply.code(400).send({ error: `Invalid ${key} (must be an http or https URL)` });
      }
      if (parsed.username || parsed.password) {
        return reply.code(400).send({ error: `Invalid ${key} (credentials in URL are not allowed)` });
      }
      next[key] = value.trim();
    }
    for (const key of ['model', 'localModel'] as const) {
      const value = body[key];
      if (value === undefined) continue;
      if (value === null || (typeof value === 'string' && value.trim() === '')) {
        delete next[key];
        continue;
      }
      if (typeof value !== 'string' || !NATIVE_MODEL_ID_RE.test(value.trim())) {
        return reply.code(400).send({ error: `Invalid ${key}` });
      }
      next[key] = value.trim();
    }
    const nextConfig: DaemonConfig = { ...config };
    if (Object.keys(next).length > 0) nextConfig.native = next;
    else delete nextConfig.native;
    saveConfigAtomic(configPath, nextConfig);
    if (nextConfig.native) config.native = nextConfig.native;
    else delete config.native;
    modelService.invalidate('native');
    return nativeConfigInfo();
  });

  app.get('/api/providers/keys', async () => providerKeysResponse());

  app.put('/api/providers/keys/:agent', async (request, reply) => {
    const { agent } = request.params as { agent: string };
    if (!isAgentType(agent)) {
      return reply.code(400).send({ error: 'Invalid agent' });
    }
    const body = request.body as Partial<SetProviderKeyRequest> | undefined;
    if (!body || typeof body !== 'object' || !('apiKey' in body)) {
      return reply.code(400).send({ error: 'apiKey is required (string or null)' });
    }
    const validated = validateProviderKey(body.apiKey);
    if (!validated.ok) {
      return reply.code(400).send({ error: validated.error });
    }
    const nextConfig: DaemonConfig = {
      ...config,
      ...(config.providerKeys ? { providerKeys: { ...config.providerKeys } } : {}),
    };
    applyProviderKey(nextConfig, agent, validated.value);
    saveConfigAtomic(configPath, nextConfig);
    if (nextConfig.providerKeys) {
      config.providerKeys = nextConfig.providerKeys;
    } else {
      delete config.providerKeys;
    }
    modelService.invalidate(agent);
    if (agent === 'agy' || agent === 'claude') {
      quotaService.invalidate();
    }
    return providerKeysResponse();
  });

  app.get('/api/mcp/servers', async () => redactManagedMcp(config.mcpServers));

  app.put('/api/mcp/servers', async (request, reply) => {
    const validated = validateManagedMcp(request.body, config.mcpServers);
    if (!validated.ok) return reply.code(400).send({ error: validated.error });
    saveMcpServers(validated.value);
    return redactManagedMcp(config.mcpServers);
  });

  /** Persists validated MCP servers. Synchronous, so writers of the config cannot interleave. */
  function saveMcpServers(value: DaemonConfig['mcpServers']): void {
    const nextConfig: DaemonConfig = { ...config };
    if (value) nextConfig.mcpServers = value;
    else delete nextConfig.mcpServers;
    saveConfigAtomic(configPath, nextConfig);
    if (value) config.mcpServers = value;
    else delete config.mcpServers;
  }

  /**
   * Every configured server of the engine, disabled ones included. Common ones are shared rows:
   * `enabled` is their global switch and engine-specific state goes in `inactive`.
   */
  function managedExtensionItems(agent: AgentType): ExtensionItem[] {
    if (!MANAGED_MCP_ENGINES.includes(agent)) return [];
    return Object.entries(configuredManagedMcp(config.mcpServers, agent)).map(([id, server]) => {
      const common = config.mcpServers?.common?.[id];
      const enabled = (common ?? server).enabled !== false;
      const off = server.enabled === false;
      const reason =
        off && stillLoadsNativeMcp(agent, id, extensionsHomeDir)
          ? stillLoadsMcpReason(agent)
          : off && enabled
            ? `Turned off for ${agent} by its engine override.`
            : !off && !enabled
              ? `Still on for ${agent} by its engine override.`
              : undefined;
      return {
        id,
        name: id,
        enabled,
        summary: managedSummary(server),
        managed: true,
        source: 'tillr',
        origin: 'tillr',
        ...(common ? { shared: true } : { toggleable: false }),
        ...(reason ? { inactive: true, inactiveReason: reason } : {}),
      };
    });
  }

  /** Marks the skills of the shared folder, whose toggle goes through `/api/extensions/shared/toggle`. */
  function asSharedSkill(item: ExtensionItem): ExtensionItem {
    if (item.source !== 'tillr' || item.origin !== SHARED_SKILLS_ORIGIN) return item;
    // Name conflict: the row only reports it.
    const conflict = item.id.startsWith('shared:');
    const enabled = !config.disabledSharedSkills?.includes(item.name);
    const { toggleable: _toggleable, ...rest } = item;
    const offHere = enabled && !item.enabled && !item.inactive;
    return {
      ...rest,
      enabled,
      shared: true,
      ...(conflict ? { toggleable: false } : {}),
      ...(offHere ? { inactive: true, inactiveReason: 'Turned off in the engine\'s own settings.' } : {}),
    };
  }

  app.get('/api/extensions', async (request, reply) => {
    const { agent, skills } = request.query as { agent?: string; skills?: string };
    if (!isAgentType(agent)) {
      return reply.code(400).send({ error: 'Invalid agent' });
    }
    const result = await listExtensions(agent, extensionsHomeDir, buildProviderEnv(agent, config), {
      // agy lists skills by spawning its CLI, so only on request; for claude this would create links.
      ...(agent === 'agy' && skills === '1' ? { includeSkills: true } : {}),
      disabledSkills: config.disabledSharedSkills,
    });
    const managed = managedExtensionItems(agent);
    if (managed.length === 0) return result;
    // Empty when all are disabled: the native list must not come back.
    const usable = configuredManagedMcp(config.mcpServers, agent);
    return { ...result, mcps: managed.filter((m) => usable[m.id]?.enabled !== false).map((m) => ({ ...m, enabled: true })) };
  });

  app.get('/api/extensions/catalog', async (request, reply) => {
    const { agent } = request.query as { agent?: string };
    if (!isAgentType(agent)) {
      return reply.code(400).send({ error: 'Invalid agent' });
    }
    const result = await listExtensions(agent, extensionsHomeDir, buildProviderEnv(agent, config), {
      includeSkills: true,
      disabledSkills: config.disabledSharedSkills,
    });
    const managed = managedExtensionItems(agent);
    // Claude runs in replace mode (--strict-mcp-config) when tillr-managed servers are configured.
    const replaced = agent === 'claude' && managed.length > 0;
    const managedIds = new Set(managed.map((m) => m.id));
    const native: ExtensionItem[] = result.mcps
      .filter((m) => !managedIds.has(m.id))
      .map((m) =>
        replaced
          ? { ...m, inactive: true, inactiveReason: 'tillr-managed MCPs replace native ones for this engine' }
          : m,
      );
    const skills = (result.skills ?? []).map(asSharedSkill);
    const catalog: ExtensionsCatalog = {
      ...result,
      mcps: [...managed, ...native],
      skills,
      ...(replaced ? { replacesNativeMcps: true } : {}),
    };
    return catalog;
  });

  function sharedExtensionsResponse(): SharedExtensionsResponse {
    return {
      items: listSharedExtensionItems(config.mcpServers, config.disabledSharedSkills, extensionsHomeDir),
      browser: { connected: deps.browserBridge?.hasClient() ?? false },
    };
  }

  function setSkillDisabled(name: string, disabled: boolean): void {
    const names = new Set(config.disabledSharedSkills);
    if (disabled) names.add(name);
    else names.delete(name);
    const nextConfig: DaemonConfig = { ...config };
    if (names.size > 0) nextConfig.disabledSharedSkills = [...names];
    else delete nextConfig.disabledSharedSkills;
    saveConfigAtomic(configPath, nextConfig);
    if (names.size > 0) config.disabledSharedSkills = [...names];
    else delete config.disabledSharedSkills;
  }

  app.get('/api/extensions/shared', async () => sharedExtensionsResponse());

  app.post('/api/extensions/shared/toggle', async (request, reply) => {
    const body = request.body as Partial<ToggleSharedExtensionRequest> | undefined;
    if (
      !body ||
      (body.kind !== 'mcp' && body.kind !== 'skill') ||
      typeof body.id !== 'string' ||
      !body.id ||
      typeof body.enabled !== 'boolean'
    ) {
      return reply.code(400).send({ error: 'Invalid shared extension toggle payload' });
    }
    const { kind, id, enabled } = body;
    if (!sharedExtensionsResponse().items.some((i) => i.kind === kind && i.id === id)) {
      return reply.code(404).send({ error: 'Shared extension not found' });
    }
    if (kind === 'skill') {
      setSkillDisabled(id, !enabled);
    } else {
      const mcpServers = setManagedMcpEnabled(config.mcpServers ?? {}, id, enabled);
      saveConfigAtomic(configPath, { ...config, mcpServers });
      config.mcpServers = mcpServers;
    }
    return sharedExtensionsResponse();
  });

  app.post('/api/skills', async (request, reply) => {
    try {
      const name = createSharedSkill(request.body, extensionsHomeDir);
      // A leftover switch of a deleted skill must not apply to the new one.
      if (config.disabledSharedSkills?.includes(name)) setSkillDisabled(name, false);
    } catch (err) {
      if (err instanceof SharedSkillError) return reply.code(err.status).send({ error: err.message });
      throw err;
    }
    return sharedExtensionsResponse();
  });

  const skillBrowser = new SkillBrowser({ fetcher: deps.browseFetcher, homeDir: extensionsHomeDir });
  const mcpBrowser = new McpBrowser({ fetcher: deps.browseFetcher, servers: () => config.mcpServers });
  const browserFor = (params: unknown) => ((params as { kind: string }).kind === 'mcp' ? mcpBrowser : skillBrowser);
  const browse = async (request: { params: unknown }, reply: FastifyReply, run: () => unknown) => {
    if (!['skill', 'mcp'].includes((request.params as { kind: string }).kind)) {
      return reply.code(404).send({ error: 'Nothing to browse for this kind' });
    }
    try {
      return await run();
    } catch (err) {
      if (err instanceof BrowseError || err instanceof SharedSkillError) {
        return reply.code(err.status).send({ error: err.message });
      }
      throw err;
    }
  };

  app.get('/api/browse/:kind', async (request, reply) =>
    browse(request, reply, () => {
      const { q = '', offset = '0', limit = '50' } = request.query as Record<string, unknown>;
      const count = (v: unknown) => (typeof v === 'string' && /^\d{1,9}$/.test(v) ? Number(v) : NaN);
      if (typeof q !== 'string' || q.length > 200) throw new BrowseError(400, 'q must be at most 200 characters');
      if (Number.isNaN(count(offset))) throw new BrowseError(400, 'offset must be a non-negative integer');
      if (!(count(limit) >= 1 && count(limit) <= 100)) throw new BrowseError(400, 'limit must be between 1 and 100');
      return browserFor(request.params).search(q, count(offset), count(limit));
    }),
  );

  app.post('/api/browse/:kind/preview', async (request, reply) =>
    browse(request, reply, () => {
      const id = (request.body as { id?: unknown } | null | undefined)?.id;
      if (typeof id !== 'string' || !id) throw new BrowseError(400, 'id is required');
      return browserFor(request.params).preview(id);
    }),
  );

  app.post('/api/browse/:kind/install', async (request, reply) =>
    browse(request, reply, () => {
      if (browserFor(request.params) === mcpBrowser) {
        mcpBrowser.install(request.body, (id, server) => {
          const current = config.mcpServers;
          const validated = validateManagedMcp({ ...current, common: { ...current?.common, [id]: server } }, current);
          if (!validated.ok) throw new BrowseError(400, validated.error);
          saveMcpServers(validated.value);
        });
        return sharedExtensionsResponse();
      }
      const name = skillBrowser.install(request.body);
      if (config.disabledSharedSkills?.includes(name)) setSkillDisabled(name, false);
      linkClaudeSkills(extensionsHomeDir, process.platform, config.disabledSharedSkills);
      return sharedExtensionsResponse();
    }),
  );

  app.post('/api/extensions/toggle', async (request, reply) => {
    const body = request.body as Partial<ToggleExtensionRequest> | undefined;
    if (
      !body ||
      !isAgentType(body.agent) ||
      (body.kind !== 'mcp' && body.kind !== 'plugin' && body.kind !== 'skill') ||
      typeof body.id !== 'string' ||
      !isValidExtensionId(body.id) ||
      typeof body.enabled !== 'boolean'
    ) {
      return reply.code(400).send({ error: 'Invalid extension toggle payload' });
    }
    try {
      const result = await toggleExtension(
        {
          agent: body.agent,
          kind: body.kind,
          id: body.id,
          enabled: body.enabled,
        },
        extensionsHomeDir,
        buildProviderEnv(body.agent, config),
        { disabledSkills: config.disabledSharedSkills },
      );
      return result.skills ? { ...result, skills: result.skills.map(asSharedSkill) } : result;
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  const remoteAccess =
    deps.remoteAccess ??
    createRemoteAccessController({
      config,
      configPath,
      localOnly: deps.localOnly ?? false,
      onExit: deps.onExit,
      tunnel: deps.tunnel,
      apkPath: deps.apkPath,
      apkPaths: deps.apkPaths,
      port: () => {
        const address = app.server.address();
        return address && typeof address === 'object' ? address.port : config.port;
      },
    });
  const sendRemoteAccessError = (reply: FastifyReply, err: unknown): FastifyReply => {
    if (err instanceof RemoteAccessError) {
      return reply.code(err.status).send({ error: err.message, code: err.code });
    }
    const status = err instanceof TunnelError ? err.statusCode : 500;
    return reply.code(status).send({ error: err instanceof Error ? err.message : String(err) });
  };

  const APK_LINK_TTL_MS = 10 * 60_000;
  const APK_LINK_MIN_REMAINING_MS = 2 * 60_000;
  const isLocalApkUrl = (raw: string): boolean => {
    try {
      const parsed = new URL(raw);
      return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.pathname === '/api/apk';
    } catch {
      return false;
    }
  };
  let apkLink: { ticket: string; expiresAt: number } | null = null;
  app.get('/api/remote-access', async () => {
    const status = await remoteAccess.status();
    if (!status.apkAvailable || !status.apkUrl || !isLocalApkUrl(status.apkUrl)) return status;
    const now = Date.now();
    if (!apkLink || apkLink.expiresAt - now <= APK_LINK_MIN_REMAINING_MS) {
      const issued = ticketStore.issue('apk', undefined, { ttlMs: APK_LINK_TTL_MS, reusable: true });
      apkLink = { ticket: issued.ticket, expiresAt: now + issued.expiresInMs };
    }
    const sep = status.apkUrl.includes('?') ? '&' : '?';
    return {
      ...status,
      apkUrl: `${status.apkUrl}${sep}ticket=${apkLink.ticket}`,
      apkUrlExpiresInMs: apkLink.expiresAt - now,
    };
  });

  app.post('/api/remote-access', async (request, reply) => {
    const body = (request.body ?? {}) as { enabled?: unknown; address?: unknown; transport?: unknown };
    const { enabled, address, transport } = body;
    if (
      [enabled, address, transport].filter((v) => v !== undefined).length !== 1 ||
      (enabled !== undefined && typeof enabled !== 'boolean')
    ) {
      return reply.code(400).send({ error: 'Exactly one of enabled (boolean), address (string or null) or transport is required' });
    }
    if (address !== undefined && address !== null && typeof address !== 'string') {
      return reply.code(400).send({ error: 'address must be a string or null', code: 'invalid-address' });
    }
    if (transport !== undefined && transport !== 'tailscale' && transport !== 'custom' && transport !== 'cloudflare') {
      return reply.code(400).send({ error: 'transport must be tailscale, custom or cloudflare' });
    }
    try {
      const result = transport !== undefined
        ? await remoteAccess.setTransport(transport)
        : address !== undefined
          ? await remoteAccess.setAddress(address)
          : enabled ? await remoteAccess.enable() : await remoteAccess.disable();
      return reply.code(202).send(result);
    } catch (err) {
      return sendRemoteAccessError(reply, err);
    }
  });

  app.post('/api/remote-access/tunnel', async (request, reply) => {
    const { action } = (request.body ?? {}) as { action?: unknown };
    if (action !== 'install' && action !== 'cancel' && action !== 'retry') {
      return reply.code(400).send({ error: 'action must be install, cancel or retry' });
    }
    try {
      return await remoteAccess.tunnelAction(action);
    } catch (err) {
      return sendRemoteAccessError(reply, err);
    }
  });

  app.get('/api/apk', async (_request, reply) => {
    const apkPath = resolveApkPath(deps.apkPath ? [deps.apkPath] : deps.apkPaths);
    if (!apkPath) {
      return reply.code(404).send({ error: 'APK not built yet on PC' });
    }
    try {
      const data = await fs.readFile(apkPath);
      return reply
        .header('Content-Type', 'application/vnd.android.package-archive')
        .header('Content-Disposition', 'attachment; filename="tillr.apk"')
        .send(data);
    } catch {
      return reply.code(404).send({ error: 'APK not built yet on PC' });
    }
  });

  const detectShell = (): string => {
    const envShell = process.env.SHELL?.trim();
    if (envShell) return envShell;
    return 'bash';
  };

  const shortenHome = (p: string): string => {
    const home = os.homedir();
    if (p === home) return '~';
    if (p.startsWith(`${home}/`)) return `~${p.slice(home.length)}`;
    return p;
  };

  const renderShellPrompt = (cwd: string, status = 0, durationMs = 0): Promise<string> =>
    new Promise((resolve) => {
      const fallback = `\x1b[1;36m${shortenHome(cwd)}\x1b[0m \x1b[1;32m❯\x1b[0m `;
      execFile(
        'starship',
        ['prompt', `--status=${status}`, `--cmd-duration=${durationMs}`],
        {
          cwd,
          timeout: 2_500,
          maxBuffer: 64 * 1024,
          env: { ...process.env, TERM: 'xterm-256color' },
        },
        (err, stdout) => {
          if (!err && stdout && stdout.trim()) {
            resolve(stdout);
          } else {
            resolve(fallback);
          }
        },
      );
    });

  app.post('/api/terminals', async (request, reply) => {
    const body = request.body as Partial<CreateTerminalRequest> | undefined;
    if (!body || typeof body.cwd !== 'string' || !body.cwd.trim()) {
      return reply.code(400).send({ error: 'cwd is required' });
    }
    let validCwd: string;
    try {
      validCwd = await validateCwd(body.cwd);
    } catch (err) {
      if (err instanceof InvalidCwdError) {
        return reply.code(400).send({ error: err.message });
      }
      throw err;
    }
    try {
      const info: TerminalInfoResponse = terminalManager.create(
        validCwd,
        Number(body.cols),
        Number(body.rows),
      );
      return reply.code(201).send(info);
    } catch (err) {
      return reply.code(429).send({ error: (err as Error).message });
    }
  });

  app.get('/api/terminals/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const info = terminalManager.get(id);
    if (!info) return reply.code(404).send({ error: 'Terminal not found' });
    return info satisfies TerminalInfoResponse;
  });

  app.delete('/api/terminals/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!terminalManager.kill(id)) return reply.code(404).send({ error: 'Terminal not found' });
    return { ok: true };
  });

  app.get('/api/exec/prompt', async (request, reply) => {
    const query = request.query as { cwd?: string } | undefined;
    if (!query || typeof query.cwd !== 'string' || !query.cwd.trim()) {
      return reply.code(400).send({ error: 'cwd query param is required' });
    }
    let validCwd: string;
    try {
      validCwd = await validateCwd(query.cwd);
    } catch (err) {
      if (err instanceof InvalidCwdError) {
        return reply.code(400).send({ error: err.message });
      }
      throw err;
    }
    const shellPath = detectShell();
    const prompt = await renderShellPrompt(validCwd, 0, 0);
    const res: ExecPromptResponse = {
      cwd: validCwd,
      prompt,
      shell: path.basename(shellPath),
    };
    return res;
  });

  app.post('/api/exec', async (request, reply) => {
    const body = request.body as Partial<ExecRequest> | undefined;
    if (!body || typeof body.cwd !== 'string' || !body.cwd.trim()) {
      return reply.code(400).send({ error: 'cwd must be a non-empty string' });
    }
    if (typeof body.command !== 'string' || !body.command.trim()) {
      return reply.code(400).send({ error: 'command is required' });
    }

    let validCwd: string;
    try {
      validCwd = await validateCwd(body.cwd);
    } catch (err) {
      if (err instanceof InvalidCwdError) {
        return reply.code(400).send({ error: err.message });
      }
      throw err;
    }

    if (activeExecCount >= maxConcurrentExec) {
      return reply.code(429).send({ error: 'Too many concurrent shell commands' });
    }
    activeExecCount++;
    const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '');
    const wantAnsi = Boolean(body.ansi);
    const shellPath = wantAnsi ? detectShell() : 'bash';
    const cwdFile = wantAnsi
      ? path.join(os.tmpdir(), `helm-exec-cwd-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.txt`)
      : '';
    const script = wantAnsi ? buildInteractiveShellScript(shellPath) : body.command!;
    const shellArgs = wantAnsi ? ['-c', script] : ['-lc', script];
    const start = Date.now();
    return new Promise<ExecResponse>((resolve) => {
      execFile(
        shellPath,
        shellArgs,
        {
          cwd: validCwd,
          timeout: 30_000,
          maxBuffer: 512 * 1024,
          env: wantAnsi
            ? {
                ...process.env,
                TILLR_CWD_FILE: cwdFile,
                TILLR_CMD: body.command!,
                TERM: 'xterm-256color',
                CLICOLOR_FORCE: '1',
                FORCE_COLOR: '1',
                PAGER: 'cat',
                GIT_PAGER: 'cat',
              }
            : { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1', PYTHON_COLORS: '0' },
        },
        async (err, stdout, stderr) => {
          activeExecCount = Math.max(0, activeExecCount - 1);
          const durationMs = Date.now() - start;
          const exitCode =
            err && typeof (err as { code?: unknown }).code === 'number'
              ? ((err as { code: number }).code)
              : err
                ? 1
                : 0;
          if (!wantAnsi) {
            resolve({
              stdout: stripAnsi(stdout ?? ''),
              stderr: stripAnsi(stderr || (err && !stderr ? err.message : '')),
              exitCode,
              durationMs,
            });
            return;
          }

          let effectiveCwd = validCwd;
          try {
            const rawCwd = (await fs.readFile(cwdFile, 'utf8')).trim();
            if (rawCwd) {
              effectiveCwd = await validateCwd(rawCwd);
            }
          } catch {
            // Keep previous validCwd if file missing or outside projectsRoot
          } finally {
            await fs.unlink(cwdFile).catch(() => {});
          }

          const prompt = await renderShellPrompt(effectiveCwd, exitCode, durationMs);
          resolve({
            stdout: stdout ?? '',
            stderr: stderr || (err && !stderr ? err.message : ''),
            exitCode,
            durationMs,
            cwd: effectiveCwd,
            prompt,
            shell: path.basename(shellPath),
          });
        },
      );
    });
  });

  app.get('/api/conversations', async (request) => {
    const query = request.query as { agent?: AgentType; project?: string };
    const chats = await sessionManager.getTillrChats();
    const activeIds = sessionManager.getActiveConversationIds();
    const list = await listAllConversations({
      agent: query.agent,
      project: query.project,
      projectsRoot: config.projectsRoot,
      generalDir: config.generalDir,
      brainDir,
      claudeProjectsDir,
      opencodeDbPath,
      codexSessionsDir,
      activeIds,
      worktreeProjects,
      // Computed per request, outside the transcript summary caches, so it cannot go stale.
      automation: {
        registered: chats.ids,
        since: chats.since,
        live: activeIds,
        agyParents: readAgyParentIds(agySummariesDbPath),
        tmpDir: tmpDir ?? os.tmpdir(),
      },
    });
    const counts = sessionManager.getRunningSubagentCounts();
    const background = sessionManager.getBackgroundTaskCounts();
    if (counts.size === 0 && background.size === 0) return list;
    return list.map((c) => {
      const n = counts.get(c.id);
      const b = background.get(c.id);
      if (!n && !b) return c;
      return { ...c, ...(n ? { runningSubagents: n } : {}), ...(b ? { backgroundTasks: b } : {}) };
    });
  });

  app.get('/api/conversations/:agent/:id', async (request, reply) => {
    const params = request.params as { agent: string; id: string };
    if (!isValidConversationId(params.id)) {
      return reply.code(400).send({ error: 'Invalid conversation ID' });
    }
    const read =
      params.agent === 'agy' ? () => readAgyConversation(params.id, brainDir)
      : params.agent === 'claude' ? () => readClaudeConversation(params.id, claudeProjectsDir)
      : params.agent === 'opencode' ? () => readOpencodeConversation(params.id, opencodeDbPath)
      : params.agent === 'codex' ? () => readCodexConversation(params.id, codexSessionsDir)
      : params.agent === 'copilot' || params.agent === 'kimi' || params.agent === 'grok' || params.agent === 'mistral' ? async () => []
      : null;
    if (!read) return reply.code(400).send({ error: 'Invalid agent' });
    // Engine transcripts hold the side agent reports tillr prepended; the user never wrote them.
    return (await read()).map((message) =>
      message.role === 'user' ? { ...message, text: stripSideReports(message.text) } : message);
  });

  /** Writes the missing finish events, so they get real sequence numbers. */
  const closeOrphanedSides = (agent: AgentType, logId: string): Promise<void> =>
    withSideClosureLock(`${agent}:${logId}`, async () => {
      const events = await harnessLog!.read(agent, logId, { hydrateImages: false });
      for (const side of orphanedSides(events, knowsSide)) {
        await harnessLog!.append!(agent, logId, side.sessionId, { type: 'side_finished', side });
      }
    });
  const knowsSide = (id: string) => deps.sideAgentManager?.knows(id) ?? false;

  app.get('/api/conversations/:agent/:id/events', async (request, reply) => {
    const params = request.params as { agent: string; id: string };
    const query = request.query as { sinceSeq?: string; limit?: string };
    if (!isAgentType(params.agent)) return reply.code(400).send({ error: 'Invalid agent' });
    if (!isValidConversationId(params.id)) {
      return reply.code(400).send({ error: 'Invalid conversation ID' });
    }
    const num = (v: string | undefined): number | null | undefined => {
      if (v === undefined) return undefined;
      return /^\d+$/.test(v) ? Number(v) : null;
    };
    const sinceSeq = num(query.sinceSeq);
    const limit = num(query.limit);
    if (sinceSeq === null || limit === null || limit === 0) {
      return reply.code(400).send({ error: 'sinceSeq must be a non-negative integer and limit a positive integer' });
    }
    if (!harnessLog) return { events: [] };
    // A rewound native chat continues in a forked log; serve the current branch, not the abandoned one.
    const logId = params.agent === 'native' && harnessLog.resolveHead
      ? await harnessLog.resolveHead(params.agent, params.id)
      : params.id;
    let events = await harnessLog.read(params.agent, logId, { sinceSeq, limit });
    // A truncated page may simply not reach the finish event.
    if ((limit === undefined || events.length < limit) && harnessLog.append && orphanedSides(events, knowsSide).length > 0) {
      await closeOrphanedSides(params.agent, logId);
      events = await harnessLog.read(params.agent, logId, { sinceSeq, limit });
    }
    return { events };
  });

  const isValidSupervisorSettings = (body: unknown): body is Partial<SessionSupervisorSettings> => {
    if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
    const s = body as Partial<SessionSupervisorSettings>;
    return !(
      (s.enabled !== undefined && typeof s.enabled !== 'boolean') ||
      (s.maxRetries !== undefined && (!Number.isInteger(s.maxRetries) || s.maxRetries < 1 || s.maxRetries > 10)) ||
      (s.quotaThresholdPct !== undefined && (!Number.isFinite(s.quotaThresholdPct) || s.quotaThresholdPct < 0 || s.quotaThresholdPct > 100))
    );
  };

  app.post('/api/sessions', async (request, reply) => {
    const body = request.body as Partial<CreateSessionRequest> | undefined;
    if (!body || !isAgentType(body.agent)) {
      return reply.code(400).send({ error: 'Invalid agent' });
    }
    if (typeof body.cwd !== 'string' || !body.cwd.trim()) {
      return reply.code(400).send({ error: 'cwd must be a non-empty string' });
    }
    if (
      body.permissionMode !== undefined &&
      body.permissionMode !== 'auto' &&
      body.permissionMode !== 'bypassPermissions' &&
      body.permissionMode !== 'plan'
    ) {
      return reply.code(400).send({ error: 'Invalid permissionMode' });
    }
    if (
      body.conversationId !== undefined &&
      (typeof body.conversationId !== 'string' || !isValidConversationId(body.conversationId))
    ) {
      return reply.code(400).send({ error: 'Invalid conversationId' });
    }
    if (
      body.model !== undefined &&
      (typeof body.model !== 'string' || body.model.startsWith('-') || !body.model.trim())
    ) {
      return reply.code(400).send({ error: 'Invalid model' });
    }
    const validEfforts: EffortLevel[] = ['low', 'medium', 'high', 'xhigh', 'max'];
    if (body.effort !== undefined && !validEfforts.includes(body.effort)) {
      return reply.code(400).send({ error: 'Invalid effort' });
    }
    if (body.disableSkills !== undefined && typeof body.disableSkills !== 'boolean') {
      return reply.code(400).send({ error: 'Invalid disableSkills' });
    }
    if (body.worktree !== undefined && typeof body.worktree !== 'boolean') {
      return reply.code(400).send({ error: 'Invalid worktree setting' });
    }
    if (body.safeMode !== undefined && typeof body.safeMode !== 'boolean') {
      return reply.code(400).send({ error: 'Invalid safeMode' });
    }
    if (
      body.billingMode !== undefined &&
      (!NATIVE_BILLING_MODES.includes(body.billingMode) || body.agent !== 'native')
    ) {
      return reply.code(400).send({ error: 'Invalid billingMode (native agent only: api-key | local)' });
    }
    if (body.requireApprovals !== undefined && typeof body.requireApprovals !== 'boolean') {
      return reply.code(400).send({ error: 'Invalid requireApprovals' });
    }
    if (
      body.requireApprovalForExternalGithub !== undefined &&
      typeof body.requireApprovalForExternalGithub !== 'boolean'
    ) {
      return reply.code(400).send({ error: 'Invalid requireApprovalForExternalGithub' });
    }
    if (body.handoffFromSessionId !== undefined && typeof body.handoffFromSessionId !== 'string') {
      return reply.code(400).send({ error: 'Invalid handoffFromSessionId' });
    }
    if (body.browserTools !== undefined && typeof body.browserTools !== 'boolean') {
      return reply.code(400).send({ error: 'Invalid browserTools' });
    }
    if (
      body.browserTools &&
      !body.requireApprovals &&
      !(body.handoffFromSessionId && sessionManager.requiresApprovals(body.handoffFromSessionId))
    ) {
      return reply.code(400).send({ error: 'browserTools requires requireApprovals' });
    }
    if (body.chrome !== undefined && typeof body.chrome !== 'boolean') {
      return reply.code(400).send({ error: 'Invalid chrome setting' });
    }
    if (body.supervisor !== undefined && !isValidSupervisorSettings(body.supervisor)) {
      return reply.code(400).send({ error: 'Invalid supervisor settings' });
    }
    if (body.chrome && body.agent !== 'claude') {
      return reply.code(400).send({ error: 'Chrome is only available for claude' });
    }
    if (
      body.enabledMcps !== undefined &&
      (!Array.isArray(body.enabledMcps) ||
        body.enabledMcps.some((m) => typeof m !== 'string' || !isValidExtensionId(m)))
    ) {
      return reply.code(400).send({ error: 'Invalid enabledMcps' });
    }
    if (
      body.disabledSkillIds !== undefined &&
      (!Array.isArray(body.disabledSkillIds) || !body.disabledSkillIds.every(isValidSkillId))
    ) {
      return reply.code(400).send({ error: 'Invalid disabledSkillIds' });
    }
    if (body.agent === 'native') {
      // Fail fast: surface a missing API key now instead of on the first message.
      try {
        resolveNativeConfig(config, body.billingMode);
      } catch (err) {
        if (err instanceof NativeConfigError || err instanceof InvalidMessageError) return reply.code(400).send({ error: err.message });
        throw err;
      }
    }
    try {
      const validCwd = await validateCwd(body.cwd);
      if (body.model !== undefined && !(await modelService.isAvailable(body.agent, body.model))) {
        return reply.code(400).send({ error: `Model not available for ${body.agent}` });
      }
      // Presets set an effort regardless of the model: fall back to its default when unsupported.
      const dropEffort =
        body.model !== undefined &&
        body.effort !== undefined &&
        !(await modelService.supportsEffort(body.agent, body.model, body.effort));
      const session = await sessionManager.createSession({
        ...(body as CreateSessionRequest),
        ...(dropEffort ? { effort: undefined } : {}),
        cwd: validCwd,
      });
      const projectCwd = sessionManager.getSupervisorContext(session.sessionId).projectCwd;
      const supervisorSettings = body.supervisor
        ? await supervisor.setSettings(session.sessionId, projectCwd, body.supervisor)
        : await supervisor.getSettings(session.sessionId, projectCwd);
      return reply.code(201).send({ ...session, supervisor: supervisorSettings });
    } catch (err) {
      if (err instanceof ModelsUnavailableError) {
        return reply.code(503).send({ error: err.message });
      }
      if (err instanceof InvalidCwdError || err instanceof UnbornGitRepositoryError) {
        return reply.code(400).send({ error: err.message });
      }
      throw err;
    }
  });

  app.post('/api/sessions/:id/handoff', async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as Partial<HandoffRequest>;
    if (typeof body !== 'object' || Array.isArray(body)) return reply.code(400).send({ error: 'Body must be an object' });
    if (body.agent !== undefined && !isAgentType(body.agent)) return reply.code(400).send({ error: 'Invalid agent' });
    if (body.model !== undefined && (typeof body.model !== 'string' || body.model.startsWith('-') || !body.model.trim())) {
      return reply.code(400).send({ error: 'Invalid model' });
    }
    if (body.effort !== undefined && !['low', 'medium', 'high', 'xhigh', 'max'].includes(body.effort)) {
      return reply.code(400).send({ error: 'Invalid effort' });
    }
    if (body.billingMode !== undefined && !NATIVE_BILLING_MODES.includes(body.billingMode)) {
      return reply.code(400).send({ error: 'Invalid billingMode' });
    }
    if (body.note !== undefined && (typeof body.note !== 'string' || body.note.length > 20_000)) {
      return reply.code(400).send({ error: 'Invalid note' });
    }
    if (body.nextRequest !== undefined && (typeof body.nextRequest !== 'string' || body.nextRequest.length > 20_000)) {
      return reply.code(400).send({ error: 'Invalid nextRequest' });
    }
    try {
      const info = sessionManager.getHandoffInfo(id);
      const agent = body.agent ?? info.agent;
      if (body.billingMode !== undefined && agent !== 'native') {
        return reply.code(400).send({ error: 'Invalid billingMode (native agent only: api-key | local)' });
      }
      if (body.model !== undefined && !(await modelService.isAvailable(agent, body.model))) {
        return reply.code(400).send({ error: `Model not available for ${agent}` });
      }
      // Presets set an effort regardless of the model: fall back to its default when unsupported.
      const dropEffort =
        body.model !== undefined &&
        body.effort !== undefined &&
        !(await modelService.supportsEffort(agent, body.model, body.effort));
      handoffManager.start(id, { ...body, ...(dropEffort ? { effort: undefined } : {}) });
      return reply.code(202).send({ status: 'started' } satisfies HandoffResponse);
    } catch (err) {
      if (err instanceof SessionNotFoundError) return reply.code(404).send({ error: err.message });
      if (err instanceof ModelsUnavailableError) return reply.code(503).send({ error: err.message });
      if (err instanceof HandoffConflictError) return reply.code(409).send({ error: err.message });
      throw err;
    }
  });

  app.patch('/api/sessions/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = request.body as UpdateSessionRequest | undefined;
    if (!body || typeof body !== 'object') {
      return reply.code(400).send({ error: 'Invalid session settings' });
    }
    const { model, chrome, effort, disableSkills, safeMode, enabledMcps, disabledSkillIds } = body;
    const validEfforts: EffortLevel[] = ['low', 'medium', 'high', 'xhigh', 'max'];
    if (
      model !== undefined &&
      model !== null &&
      (typeof model !== 'string' || model.startsWith('-') || !model.trim())
    ) {
      return reply.code(400).send({ error: 'Invalid model' });
    }
    if (chrome !== undefined && typeof chrome !== 'boolean') {
      return reply.code(400).send({ error: 'Invalid chrome setting' });
    }
    if (effort !== undefined && effort !== null && !validEfforts.includes(effort)) {
      return reply.code(400).send({ error: 'Invalid effort' });
    }
    if (disableSkills !== undefined && typeof disableSkills !== 'boolean') {
      return reply.code(400).send({ error: 'Invalid disableSkills' });
    }
    if (safeMode !== undefined && typeof safeMode !== 'boolean') {
      return reply.code(400).send({ error: 'Invalid safeMode' });
    }
    if (
      enabledMcps !== undefined &&
      enabledMcps !== null &&
      (!Array.isArray(enabledMcps) ||
        enabledMcps.some((m) => typeof m !== 'string' || !isValidExtensionId(m)))
    ) {
      return reply.code(400).send({ error: 'Invalid enabledMcps' });
    }
    if (
      disabledSkillIds !== undefined &&
      disabledSkillIds !== null &&
      (!Array.isArray(disabledSkillIds) || !disabledSkillIds.every(isValidSkillId))
    ) {
      return reply.code(400).send({ error: 'Invalid disabledSkillIds' });
    }
    try {
      const { agent } = sessionManager.getLaunchSettings(id);
      if (chrome && agent !== 'claude') {
        return reply.code(400).send({ error: 'Chrome is only available for claude' });
      }
      if (typeof model === 'string' && !(await modelService.isAvailable(agent, model))) {
        return reply.code(400).send({ error: `Model not available for ${agent}` });
      }
      let nextEffort: typeof effort;
      // The checks await: redo them if model or effort changed meanwhile.
      for (;;) {
        const current = sessionManager.getLaunchSettings(id);
        nextEffort = effort;
        const nextModel = model === undefined ? current.model : model;
        if (effort) {
          if (nextModel && !(await modelService.supportsEffort(agent, nextModel, effort))) {
            return reply.code(400).send({ error: `Effort ${effort} is not available for ${nextModel}` });
          }
        } else if (effort === undefined && model !== undefined && current.effort) {
          // The effort chosen for the previous model may not exist on the new one.
          const keep = nextModel
            ? await modelService.supportsEffort(agent, nextModel, current.effort)
            : ['low', 'medium', 'high'].includes(current.effort);
          if (!keep) nextEffort = null;
        }
        const latest = sessionManager.getLaunchSettings(id);
        if (latest.model === current.model && latest.effort === current.effort) break;
      }
      const updated = sessionManager.updateSession(id, {
        model,
        chrome,
        effort: nextEffort,
        disableSkills,
        safeMode,
        enabledMcps,
        disabledSkillIds,
      });
      const supervisorSettings = await supervisor.getSettings(id, sessionManager.getSupervisorContext(id).projectCwd);
      return { ...updated, supervisor: supervisorSettings };
    } catch (err) {
      if (err instanceof SessionNotFoundError) {
        return reply.code(404).send({ error: err.message });
      }
      if (err instanceof SessionBusyError) {
        return reply.code(409).send({ error: err.message });
      }
      if (err instanceof ModelsUnavailableError) {
        return reply.code(503).send({ error: err.message });
      }
      throw err;
    }
  });

  app.get('/api/sessions/:id/supervisor', async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      const context = sessionManager.getSupervisorContext(id);
      return await supervisor.getSettings(id, context.projectCwd);
    } catch (err) {
      if (err instanceof SessionNotFoundError) return reply.code(404).send({ error: err.message });
      throw err;
    }
  });

  app.post('/api/sessions/:id/supervisor/run', async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      await supervisor.runNow(id);
      return reply.code(202).send({ started: true });
    } catch (err) {
      if (err instanceof SessionNotFoundError) return reply.code(404).send({ error: err.message });
      if (err instanceof SupervisorConflictError) return reply.code(409).send({ error: err.message });
      throw err;
    }
  });

  app.post('/api/sessions/:id/supervisor/cancel', async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      sessionManager.getSupervisorContext(id);
      if (!supervisor.cancelChecks(id)) return reply.code(409).send({ error: 'No checks are running' });
      return { cancelled: true };
    } catch (err) {
      if (err instanceof SessionNotFoundError) return reply.code(404).send({ error: err.message });
      throw err;
    }
  });

  app.patch('/api/sessions/:id/supervisor', async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = request.body as Partial<SessionSupervisorSettings> | undefined;
    if (!isValidSupervisorSettings(body)) {
      return reply.code(400).send({ error: 'Invalid supervisor settings' });
    }
    try {
      const context = sessionManager.getSupervisorContext(id);
      return await supervisor.setSettings(id, context.projectCwd, body);
    } catch (err) {
      if (err instanceof SessionNotFoundError) return reply.code(404).send({ error: err.message });
      throw err;
    }
  });

  const validateImages = (images: unknown): string | null => {
    if (images === undefined) return null;
    if (!Array.isArray(images) || images.length > 10) {
      return 'Invalid images payload';
    }
    for (const img of images as Partial<ImageAttachment>[]) {
      if (
        !img ||
        typeof img !== 'object' ||
        typeof img.name !== 'string' ||
        typeof img.mimeType !== 'string' ||
        typeof img.dataBase64 !== 'string' ||
        !img.mimeType.startsWith('image/')
      ) {
        return 'Invalid image attachment';
      }
    }
    return null;
  };

  app.post('/api/sessions/:id/messages', async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = request.body as SendMessageRequest;
    const hasText = typeof body?.text === 'string' && body.text.trim().length > 0;
    const hasImages = Array.isArray(body?.images) && body.images.length > 0;
    if (!body || (!hasText && !hasImages)) {
      return reply.code(400).send({ error: 'Message text or image is required' });
    }
    const imgErr = validateImages(body.images);
    if (imgErr) return reply.code(400).send({ error: imgErr });
    try {
      sessionManager.sendMessage(id, body.text ?? '', body.images);
      return reply.code(202).send({ ok: true });
    } catch (err) {
      if (err instanceof SessionNotFoundError) {
        return reply.code(404).send({ error: err.message });
      }
      if (err instanceof TooManySessionsError) {
        return reply.code(429).send({ error: err.message });
      }
      if (err instanceof NativeConfigError || err instanceof InvalidMessageError) return reply.code(400).send({ error: err.message });
      if (err instanceof SessionBusyError) return reply.code(409).send({ error: err.message });
      throw err;
    }
  });

  app.post('/api/sessions/:id/queue', async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = request.body as SendMessageRequest;
    const hasText = typeof body?.text === 'string' && body.text.trim().length > 0;
    const hasImages = Array.isArray(body?.images) && body.images.length > 0;
    if (!body || (!hasText && !hasImages)) {
      return reply.code(400).send({ error: 'Message text or image is required' });
    }
    const imgErr = validateImages(body.images);
    if (imgErr) return reply.code(400).send({ error: imgErr });
    try {
      const result = sessionManager.enqueueMessage(id, body.text ?? '', body.images);
      return reply.code(202).send(result);
    } catch (err) {
      if (err instanceof SessionNotFoundError) {
        return reply.code(404).send({ error: err.message });
      }
      if (err instanceof TooManySessionsError) {
        return reply.code(429).send({ error: err.message });
      }
      if (err instanceof NativeConfigError || err instanceof InvalidMessageError) return reply.code(400).send({ error: err.message });
      if (err instanceof SessionBusyError) return reply.code(409).send({ error: err.message });
      throw err;
    }
  });

  app.delete('/api/sessions/:id/queue/:queueId', async (request, reply) => {
    const { id, queueId } = request.params as { id: string; queueId: string };
    try {
      const result = sessionManager.removeQueuedMessage(id, queueId);
      return reply.code(200).send(result);
    } catch (err) {
      if (err instanceof SessionNotFoundError) {
        return reply.code(404).send({ error: err.message });
      }
      if (err instanceof SessionBusyError) return reply.code(409).send({ error: err.message });
      throw err;
    }
  });

  app.post('/api/sessions/:id/interrupt-send', async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = (request.body as Partial<SendMessageRequest> | undefined) ?? {};
    if (body.text !== undefined && typeof body.text !== 'string') {
      return reply.code(400).send({ error: 'Invalid text' });
    }
    const imgErr = validateImages(body.images);
    if (imgErr) return reply.code(400).send({ error: imgErr });
    try {
      const result = sessionManager.interruptAndSendNow(id, body.text, body.images);
      return reply.code(202).send(result);
    } catch (err) {
      if (err instanceof SessionNotFoundError) {
        return reply.code(404).send({ error: err.message });
      }
      if (err instanceof TooManySessionsError) {
        return reply.code(429).send({ error: err.message });
      }
      if (err instanceof NativeConfigError || err instanceof InvalidMessageError) return reply.code(400).send({ error: err.message });
      if (err instanceof SessionBusyError) return reply.code(409).send({ error: err.message });
      throw err;
    }
  });

  app.post('/api/sessions/:id/side', async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = request.body as SendMessageRequest | undefined;
    const hasText = typeof body?.text === 'string' && body.text.trim().length > 0;
    const hasImages = Array.isArray(body?.images) && body.images.length > 0;
    if (!body || (!hasText && !hasImages)) {
      return reply.code(400).send({ error: 'Message text or image is required' });
    }
    const imgErr = validateImages(body.images);
    if (imgErr) return reply.code(400).send({ error: imgErr });
    if (!deps.sideAgentManager) return reply.code(503).send({ error: 'Parallel agents are unavailable' });
    try {
      return reply.code(202).send(await deps.sideAgentManager.start(id, body.text ?? '', body.images));
    } catch (err) {
      if (err instanceof SessionNotFoundError) return reply.code(404).send({ error: err.message });
      if (err instanceof TooManySessionsError) return reply.code(429).send({ error: err.message });
      if (err instanceof NativeConfigError || err instanceof InvalidMessageError) return reply.code(400).send({ error: err.message });
      if (err instanceof SessionBusyError) return reply.code(409).send({ error: err.message });
      throw err;
    }
  });

  app.get('/api/sessions/:id/checkpoints', async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      return { checkpoints: await sessionManager.listCheckpoints(id) };
    } catch (err) {
      if (err instanceof SessionNotFoundError) return reply.code(404).send({ error: err.message });
      throw err;
    }
  });

  app.post('/api/sessions/:id/rewind', async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = request.body as { seq?: unknown } | undefined;
    if (!body || !Number.isSafeInteger(body.seq) || (body.seq as number) < 0) {
      return reply.code(400).send({ error: 'seq must be a non-negative integer' });
    }
    try {
      supervisor.cancel(id);
      const result = await sessionManager.rewindSession(id, body.seq as number);
      if (!result) return reply.code(404).send({ error: 'Checkpoint not found' });
      return reply.code(200).send(result);
    } catch (err) {
      if (err instanceof SessionNotFoundError) return reply.code(404).send({ error: err.message });
      if (err instanceof SessionBusyError) return reply.code(409).send({ error: err.message });
      throw err;
    }
  });

  app.post('/api/sessions/:id/cancel', async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      supervisor.cancel(id);
      const cancelled = sessionManager.cancelTurn(id);
      return reply.code(200).send({ cancelled });
    } catch (err) {
      if (err instanceof SessionNotFoundError) {
        return reply.code(404).send({ error: err.message });
      }
      if (err instanceof SessionBusyError) return reply.code(409).send({ error: err.message });
      throw err;
    }
  });

  const validRouteId = (id: string) => /^[A-Za-z0-9._-]{1,128}$/.test(id);
  const validDelegationId = (id: string) => /^[a-f0-9]{12}$/.test(id);

  const delegationRoute = async (
    request: { params: unknown },
    reply: FastifyReply,
    run: (manager: NonNullable<ServerDeps['delegationManager']>, id: string, delegationId: string) => Promise<unknown>,
  ) => {
    const { id, delegationId } = request.params as { id: string; delegationId: string };
    if (!validRouteId(id) || !validDelegationId(delegationId)) return reply.code(400).send({ error: 'Invalid session or delegation id' });
    if (!sessionManager.getSessionCwd(id)) return reply.code(404).send({ error: 'Session not found' });
    const manager = deps.delegationManager;
    if (!manager) return reply.code(503).send({ error: 'Delegation is unavailable' });
    try {
      return await run(manager, id, delegationId);
    } catch (error) {
      return reply.code(409).send({ error: `Delegation worktree unavailable: ${(error as Error).message}` });
    }
  };

  app.post('/api/sessions/:id/delegations/:delegationId/cancel', (request, reply) =>
    delegationRoute(request, reply, async (m, id, d) => ({ cancelled: await m.cancel(id, d) })));

  app.get('/api/sessions/:id/delegations/:delegationId/log', (request, reply) =>
    delegationRoute(request, reply, async (m, id, d) => {
      const events = await m.log(id, d);
      return events ? { events } : reply.code(404).send({ error: 'Delegation not found' });
    }));

  app.get('/api/sessions/:id/delegations/:delegationId/diff', (request, reply) =>
    delegationRoute(request, reply, async (m, id, d) => {
      const diff = await m.diff(id, d);
      return diff !== null && diff !== undefined ? { diff } : reply.code(404).send({ error: 'Delegation not found' });
    }));

  app.delete('/api/sessions/:id/delegations/:delegationId/worktree', (request, reply) =>
    delegationRoute(request, reply, async (m, id, d) => {
      const discarded = await m.discard(id, d);
      return discarded ? { discarded: true } : reply.code(404).send({ error: 'Finished delegation not found' });
    }));

  const sideRoute = async (
    request: { params: unknown },
    reply: FastifyReply,
    run: (manager: NonNullable<ServerDeps['sideAgentManager']>, id: string, sideId: string) => Promise<unknown>,
    failure = 'Side agent worktree unavailable',
  ) => {
    const { id, sideId } = request.params as { id: string; sideId: string };
    if (!validRouteId(id) || !validDelegationId(sideId)) return reply.code(400).send({ error: 'Invalid session or side agent id' });
    if (!sessionManager.getSessionCwd(id)) return reply.code(404).send({ error: 'Session not found' });
    if (!deps.sideAgentManager) return reply.code(503).send({ error: 'Parallel agents are unavailable' });
    try {
      return await run(deps.sideAgentManager, id, sideId);
    } catch (error) {
      return reply.code(409).send({ error: `${failure}: ${(error as Error).message}` });
    }
  };

  app.post('/api/sessions/:id/side/:sideId/cancel', (request, reply) =>
    sideRoute(request, reply, async (m, id, s) => ({ cancelled: await m.cancel(id, s) }), 'Could not cancel the side agent'));

  app.get('/api/sessions/:id/side/:sideId/diff', (request, reply) =>
    sideRoute(request, reply, async (m, id, s) => {
      const diff = await m.diff(id, s);
      return diff !== null ? { diff } : reply.code(404).send({ error: 'Side agent worktree not found' });
    }));

  app.delete('/api/sessions/:id/side/:sideId/worktree', (request, reply) =>
    sideRoute(request, reply, async (m, id, s) => {
      const discarded = await m.discard(id, s);
      return discarded ? { discarded: true } : reply.code(404).send({ error: 'Finished side agent worktree not found' });
    }));

  app.get('/api/sessions/:id/browser', async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      return sessionManager.getBrowserStatus(id);
    } catch (err) {
      if (err instanceof SessionNotFoundError) return reply.code(404).send({ error: err.message });
      throw err;
    }
  });

  app.put('/api/sessions/:id/browser', async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = request.body as Record<string, unknown> | null | undefined;
    if (
      !body || typeof body !== 'object' || Array.isArray(body) ||
      typeof body.enabled !== 'boolean' || Object.keys(body).length !== 1
    ) {
      return reply.code(400).send({ error: 'Expected { enabled: boolean }' });
    }
    try {
      return await sessionManager.setBrowserGrant(id, body.enabled);
    } catch (err) {
      if (err instanceof SessionNotFoundError) return reply.code(404).send({ error: err.message });
      if (err instanceof BrowserUnavailableError || err instanceof SessionBusyError) {
        return reply.code(409).send({ error: err.message });
      }
      if (err instanceof BrowserGrantSaveError) return reply.code(500).send({ error: err.message });
      throw err;
    }
  });

  app.post('/api/sessions/:id/mcp-requests/:requestId', async (request, reply) => {
    const { id, requestId } = request.params as { id: string; requestId: string };
    const body = (request.body ?? {}) as {
      decision?: unknown;
      reason?: unknown;
      answer?: unknown;
    };
    let payload: McpResolution;
    if (typeof body.answer === 'string') {
      payload = { outcome: 'answered', answer: body.answer };
    } else if (
      body.decision === 'approve' ||
      body.decision === 'approve_session' ||
      body.decision === 'deny'
    ) {
      if (body.reason !== undefined && typeof body.reason !== 'string') {
        return reply.code(400).send({ error: 'reason must be a string' });
      }
      payload = {
        outcome: body.decision === 'deny' ? 'denied' : 'approved',
        ...(body.decision !== 'deny' ? { scope: body.decision === 'approve_session' ? 'session' : 'once' } : {}),
        ...(body.reason !== undefined ? { reason: body.reason as string } : {}),
      };
    } else {
      return reply.code(400).send({
        error: 'Expected { decision: "approve" | "approve_session" | "deny" } or { answer: string }',
      });
    }
    const result = deps.tillrMcp?.registry.resolve(id, requestId, payload) ?? 'unknown';
    if (result === 'unknown') return reply.code(404).send({ error: 'Unknown or already resolved request' });
    if (result === 'wrong_kind') {
      const kind = deps.tillrMcp!.registry.kindOf(id, requestId);
      return reply.code(400).send({ error: `Request expects ${kind === 'approval' ? 'a decision' : 'an answer'}` });
    }
    return reply.code(200).send({ ok: true });
  });

  app.post('/api/obsidian/open', async (request, reply) => {
    const body = request.body as Partial<OpenObsidianRequest> | undefined;
    if (!body || typeof body.path !== 'string' || !body.path.trim()) {
      return reply.code(400).send({ error: 'path is required' });
    }
    if (body.project !== undefined && typeof body.project !== 'string') {
      return reply.code(400).send({ error: 'project must be a string' });
    }
    try {
      const result = await openInObsidian(
        { path: body.path, project: body.project },
        config,
      );
      return reply.code(200).send(result);
    } catch (err) {
      if (err instanceof ObsidianValidationError) {
        return reply.code(400).send({ error: err.message });
      }
      if (err instanceof ObsidianFileNotFoundError) {
        return reply.code(404).send({ error: err.message });
      }
      if (err instanceof ObsidianVaultNotFoundError) {
        return reply.code(500).send({ error: err.message });
      }
      throw err;
    }
  });

  app.get('/api/notifications', async (): Promise<NotificationsResponse> => ({
    notifications: notificationStore.list(),
  }));

  app.post('/api/notifications/read', async (request, reply) => {
    const body = (request.body as Partial<MarkNotificationsReadRequest> | undefined) ?? {};
    if (typeof body !== 'object') {
      return reply.code(400).send({ error: 'Invalid request body' });
    }
    const ids = notificationStore.markRead({
      ids: Array.isArray(body.ids) ? body.ids.filter((x): x is string => typeof x === 'string') : undefined,
      conversationId: typeof body.conversationId === 'string' ? body.conversationId : undefined,
      sessionId: typeof body.sessionId === 'string' ? body.sessionId : undefined,
      all: Boolean(body.all),
    });
    return { ok: true, ids };
  });

  const handleScheduleError = (err: unknown, reply: FastifyReply) => {
    if (err instanceof ScheduleValidationError || err instanceof InvalidCwdError) {
      return reply.code(400).send({ error: err.message });
    }
    if (err instanceof ScheduleNotFoundError) {
      return reply.code(404).send({ error: err.message });
    }
    if (err instanceof ScheduleBusyError) {
      return reply.code(409).send({
        error: err.message,
        ...(err.code ? { code: err.code } : {}),
        ...(err.detail ? { detail: err.detail } : {}),
      });
    }
    throw err;
  };

  app.get('/api/schedules', async (): Promise<ScheduleListResponse> => ({
    jobs: schedulerService.listJobs(),
  }));

  app.post('/api/schedules', async (request, reply) => {
    try {
      const job = await schedulerService.createJob(request.body as CreateScheduleRequest);
      return reply.code(201).send(job);
    } catch (err) {
      return handleScheduleError(err, reply);
    }
  });

  // Read-only lookup for the schedule forms: which repos an issue worker in `cwd` may use.
  app.get('/api/schedules/github-repos', async (request, reply) => {
    const { cwd } = request.query as { cwd?: unknown };
    if (typeof cwd !== 'string' || !cwd.trim()) {
      return reply.code(400).send({ error: 'cwd query param is required' });
    }
    try {
      const validCwd = await validateCwd(cwd);
      const repos = await schedulerService.listGithubRepos(validCwd);
      return { repos, cwd: validCwd } satisfies ScheduleGithubReposResponse;
    } catch (err) {
      return handleScheduleError(err, reply);
    }
  });

  app.get('/api/schedules/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const job = schedulerService.getJob(id);
    if (!job) return reply.code(404).send({ error: `Schedule "${id}" not found` });
    return job;
  });

  app.patch('/api/schedules/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      return await schedulerService.updateJob(id, request.body as UpdateScheduleRequest);
    } catch (err) {
      return handleScheduleError(err, reply);
    }
  });

  app.delete('/api/schedules/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      schedulerService.deleteJob(id);
      return { ok: true, id };
    } catch (err) {
      return handleScheduleError(err, reply);
    }
  });

  app.post('/api/schedules/:id/pause', async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      return schedulerService.pauseJob(id);
    } catch (err) {
      return handleScheduleError(err, reply);
    }
  });

  app.post('/api/schedules/:id/resume', async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      return await schedulerService.resumeJob(id);
    } catch (err) {
      return handleScheduleError(err, reply);
    }
  });

  app.post('/api/schedules/:id/run', async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      const run = await schedulerService.runNow(id);
      return reply.code(202).send(run);
    } catch (err) {
      return handleScheduleError(err, reply);
    }
  });

  app.post('/api/schedules/:id/external-approval', async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      return await schedulerService.decideExternalApproval(id, request.body as DecideExternalApprovalRequest);
    } catch (err) {
      return handleScheduleError(err, reply);
    }
  });

  app.get('/api/schedules/:id/runs', async (request, reply): Promise<ScheduleRunsResponse | void> => {
    const { id } = request.params as { id: string };
    try {
      return { runs: schedulerService.getRuns(id) };
    } catch (err) {
      return handleScheduleError(err, reply);
    }
  });

  app.get(
    '/api/schedules/:id/held-issues',
    async (request, reply): Promise<HeldIssuesResponse | void> => {
      const { id } = request.params as { id: string };
      const result = await schedulerService.getHeldIssues(id);
      if (!result) {
        return reply.code(404).send({ error: `Schedule "${id}" not found` });
      }
      return result;
    },
  );

  app.post(
    '/api/schedules/:id/held-issues/:issueNumber/release',
    async (request, reply): Promise<ReleaseHeldIssueResponse | void> => {
      const { id, issueNumber: rawIssueNumber } = request.params as {
        id: string;
        issueNumber: string;
      };
      if (!/^[1-9]\d*$/.test(rawIssueNumber)) {
        return reply.code(400).send({ error: 'Issue number must be a positive integer' });
      }
      const issueNumber = Number(rawIssueNumber);
      if (!Number.isSafeInteger(issueNumber)) {
        return reply.code(400).send({ error: 'Issue number must be a positive integer' });
      }
      const body = request.body;
      let confirmUnpublished: boolean | undefined;
      if (body !== undefined && body !== null) {
        if (typeof body !== 'object' || Array.isArray(body)) {
          return reply.code(400).send({ error: 'Request body must be an object' });
        }
        const rawConfirm = (body as ReleaseHeldIssueRequest).confirmUnpublished;
        if (rawConfirm !== undefined && typeof rawConfirm !== 'boolean') {
          return reply.code(400).send({ error: 'confirmUnpublished must be a boolean' });
        }
        confirmUnpublished = rawConfirm;
      }
      try {
        return await schedulerService.releaseHeldIssue(id, issueNumber, { confirmUnpublished });
      } catch (err) {
        return handleScheduleError(err, reply);
      }
    },
  );

  app.register(async (wsApp) => {
    const MAX_SCHEDULE_WS_BUFFERED_BYTES = 1024 * 1024;
    wsApp.get('/api/schedules/stream', { websocket: true }, (socket) => {
      const unsubscribe = schedulerService.subscribe((ev) => {
        if (socket.readyState === 1 && socket.bufferedAmount < MAX_SCHEDULE_WS_BUFFERED_BYTES) {
          socket.send(JSON.stringify(ev));
        }
      });
      socket.on('close', () => {
        unsubscribe();
      });
      socket.on('error', () => {
        unsubscribe();
      });
    });

    wsApp.get('/api/notifications/stream', { websocket: true }, (socket) => {
      const unsubscribe = notificationStore.subscribe((ev) => {
        if (socket.readyState === 1) {
          socket.send(JSON.stringify(ev));
        }
      });
      socket.on('close', () => {
        unsubscribe();
      });
    });

    wsApp.get('/api/terminals/:id/stream', { websocket: true }, (socket, request) => {
      const { id } = request.params as { id: string };
      const sendControl = (msg: TerminalServerMessage) => {
        if (socket.readyState === 1) socket.send(JSON.stringify(msg));
      };
      sendControl({ type: 'replay' });
      const attachment = terminalManager.attach(id, {
        onData: (chunk) => {
          if (socket.readyState === 1) socket.send(chunk, { binary: true });
        },
        onExit: (code) => sendControl({ type: 'exit', code }),
      });
      if (!attachment) {
        socket.close(1008, 'Terminal not found');
        return;
      }
      socket.on('message', (raw: Buffer) => {
        let msg: TerminalClientMessage;
        try {
          msg = JSON.parse(raw.toString('utf8')) as TerminalClientMessage;
        } catch {
          return;
        }
        if (msg.type === 'input' && typeof msg.data === 'string') {
          attachment.write(msg.data);
        } else if (msg.type === 'resize') {
          attachment.resize(Number(msg.cols), Number(msg.rows));
        }
      });
      socket.on('close', () => attachment.detach());
    });

    wsApp.get('/api/browser/stream', { websocket: true }, (socket, request) => {
      if (!browserStreams.has(request.raw) || !deps.browserBridge) {
        socket.close(1008, 'Browser tools unavailable');
        return;
      }
      const query = request.query as { clientId?: unknown; takeover?: unknown };
      deps.browserBridge.attachLink(socket, query.clientId, query.takeover === '1');
    });

    wsApp.get('/api/sessions/:id/stream', { websocket: true }, (socket, request) => {
      const { id } = request.params as { id: string };
      const query = request.query as { sinceSeq?: string };
      const sinceSeq = Number(query.sinceSeq ?? '0') || 0;

      let unsubscribe: (() => void) | null = null;
      try {
        unsubscribe = sessionManager.subscribe(id, sinceSeq, (ev) => {
          if (socket.readyState === 1) {
            socket.send(JSON.stringify(ev));
          }
        });
      } catch {
        socket.close(1008, 'Session not found');
        return;
      }

      console.info(`[stream] ${id}: client connected, sinceSeq=${sinceSeq}`);
      socket.on('close', (code: number) => {
        console.info(`[stream] ${id}: client disconnected, code=${code}`);
        unsubscribe?.();
      });
    });
  });

  app.addHook('onClose', async () => {
    removeSessionHook();
    removeCompletionHook();
    sessionManager.shutdownAll();
    terminalManager.shutdownAll();
    await systemMonitor.stop();
    await keepAwake.dispose();
  });

  return app;
}
