import { formatPairingUri } from '@tillr/shared';
import {
  activeRemoteTunnel,
  bindHostFor,
  defaultGeneralDir,
  loadOrCreateConfigWithStatus,
  resolveEndpoint,
} from './config.js';
import { migrateLegacyConfigDir } from './legacy.js';
import { ensureGeneralDir } from './projects.js';
import { AgyAdapter } from './adapters/agyAdapter.js';
import { ensureAgyHooks } from './extensions.js';
import { ClaudeAdapter } from './adapters/claudeAdapter.js';
import { CodexAdapter } from './adapters/codexAdapter.js';
import { NativeAdapter } from './native/nativeAdapter.js';
import { CopilotAdapter } from './adapters/copilotAdapter.js';
import { GrokAdapter } from './adapters/grokAdapter.js';
import { KimiAdapter } from './adapters/kimiAdapter.js';
import { MistralAdapter } from './adapters/mistralAdapter.js';
import { OpencodeAdapter } from './adapters/opencodeAdapter.js';
import { createDefaultModelFetchers, ModelService } from './models.js';
import { buildProviderEnv } from './providerKeys.js';
import { ChromeChatStore } from './chromeChats.js';
import { ModelResetStore } from './modelReset.js';
import { BrowserGrantStore } from './browserGrants.js';
import { TurnStore } from './turnStore.js';
import { HarnessEventLog } from './harnessLog.js';
import { CheckpointStore } from './checkpoints.js';
import { TillrChatRegistry } from './tillrChats.js';
import { SessionManager } from './sessions/sessionManager.js';
import { ExternalGateStore } from './sessions/externalGateStore.js';
import {
  buildExternalGithubGuardrail,
  createGithubIdentity,
  ExternalGithubGuard,
  FileExternalDecisionStore,
} from './githubGuard/index.js';
import { TillrMcpHost } from './tillrMcp/host.js';
import { createDefaultQuotaFetchers, QuotaService } from './quota.js';
import { claudeQuotaFile } from './platformDirs.js';
import { DelegationManager } from './delegation/delegationManager.js';
import { SideAgentManager } from './delegation/sideAgentManager.js';
import { SystemMonitor } from './systemMonitor.js';
import { KeepAwakeController } from './keepAwake.js';
import { HandoffManager } from './handoff.js';
import { buildServer } from './server.js';
import { syncTunnel } from './remoteAccess.js';
import { TunnelManager } from './tunnel.js';
import { WorktreeProjectStore } from './worktreeProjects.js';
import { defaultWorktreesRoot } from './checkpoints.js';
import { listenExtraWithRetry, selectBindHosts } from './bind.js';

export interface ServeOptions {
  localOnly: boolean;
  showPairing: boolean;
}

export async function serve(options: ServeOptions): Promise<void> {
  migrateLegacyConfigDir();
  const { config, created, configPath } = await loadOrCreateConfigWithStatus();
  try {
    config.generalDir = await ensureGeneralDir(config.generalDir ?? defaultGeneralDir());
  } catch (err) {
    console.warn('General folder unavailable:', (err as Error).message);
    config.generalDir = undefined;
  }
  let nativeAdapter: NativeAdapter | undefined;
  const modelService = new ModelService(
    createDefaultModelFetchers(
      (agent) => buildProviderEnv(agent, config),
      async (billingMode) => (nativeAdapter ? nativeAdapter.listModels(billingMode) : []),
      (billingMode) => nativeAdapter?.defaultModel(billingMode),
    ),
  );
  const harnessLog = new HarnessEventLog();
  const checkpoints = new CheckpointStore();
  const quotaService = new QuotaService(
    60_000,
    createDefaultQuotaFetchers((agent) => buildProviderEnv(agent, config)),
    { claudeCacheFile: claudeQuotaFile() },
  );
  quotaService.listenForClaudeLimits();
  let sessionManager: SessionManager;
  let delegationManager: DelegationManager | undefined;
  let handoffManager: HandoffManager | undefined;
  const externalDecisions = new FileExternalDecisionStore();
  const githubIdentity = createGithubIdentity();
  const externalGuard = new ExternalGithubGuard({ identity: githubIdentity, store: externalDecisions });
  const taskGuardrail = async (sessionId: string): Promise<string | undefined> => {
    if (!sessionManager.isExternalGithubGated(sessionId)) return undefined;
    const cwd = sessionManager.getSessionCwd(sessionId);
    return buildExternalGithubGuardrail(cwd ? await githubIdentity.login(cwd) : null);
  };
  let tillrMcp: TillrMcpHost | undefined = new TillrMcpHost({
    externalGithub: { isGated: (id) => sessionManager.isExternalGithubGated(id), guard: externalGuard },
    emit: (sessionId, event) => sessionManager.emitSessionEvent(sessionId, event),
    checkpoint: (sessionId, label) => sessionManager.createCheckpoint(sessionId, label),
    delegate: (sessionId, agent, task, signal) =>
      delegationManager
        ? delegationManager.delegate(sessionId, agent, task, signal)
        : Promise.reject(new Error('Delegation is unavailable.')),
    handoff: (sessionId, note) =>
      handoffManager
        ? handoffManager.recordNote(sessionId, note)
        : Promise.reject(new Error('Handoff is unavailable.')),
    interactiveApprovals: true,
  });
  try {
    await tillrMcp.start();
    console.log(`tillr MCP server on ${tillrMcp.url}`);
  } catch (err) {
    console.warn('tillr MCP server unavailable, continuing without it:', (err as Error).message);
    tillrMcp = undefined;
  }
  const adapters = {
    agy: new AgyAdapter(() => buildProviderEnv('agy', config), undefined, () => ensureAgyHooks()),
    claude: new ClaudeAdapter(() => buildProviderEnv('claude', config)),
    opencode: new OpencodeAdapter(
      () => modelService.opencodeDefaultModel(),
      () => buildProviderEnv('opencode', config),
    ),
    codex: new CodexAdapter(() => buildProviderEnv('codex', config)),
    copilot: new CopilotAdapter(() => buildProviderEnv('copilot', config)),
    kimi: new KimiAdapter(() => buildProviderEnv('kimi', config)),
    grok: new GrokAdapter(() => buildProviderEnv('grok', config)),
    mistral: new MistralAdapter(() => buildProviderEnv('mistral', config)),
    native: (nativeAdapter = new NativeAdapter(
      () => config,
      () => tillrMcp,
      undefined,
      () => harnessLog,
    )),
  };
  const worktreeProjects = new WorktreeProjectStore(defaultWorktreesRoot());
  sessionManager = new SessionManager(adapters, {
    worktreeProjects,
    projectsRoot: config.projectsRoot,
    generalDir: config.generalDir,
    chromeStore: new ChromeChatStore(),
    modelResetStore: new ModelResetStore(),
    browserStore: new BrowserGrantStore(),
    turnStore: new TurnStore(),
    externalGateStore: new ExternalGateStore(),
    harnessLog,
    checkpoints,
    tillrChats: new TillrChatRegistry(),
    tillrMcp,
    permissions: config.permissions,
    managedMcp: () => config.mcpServers,
    disabledSharedSkills: () => config.disabledSharedSkills,
  });
  let sideAgentManager: SideAgentManager | undefined;
  delegationManager = new DelegationManager({
    isAgySideBusy: () => sideAgentManager?.agyBusy ?? false,
    adapters,
    quota: quotaService,
    getParentCwd: (sessionId) => sessionManager.getSessionCwd(sessionId),
    getParentPermissions: (sessionId, agent) => sessionManager.getSessionPermissions(sessionId, agent),
    getSideContext: (sessionId) => sessionManager.getResolvedSideContext(sessionId),
    tillrMcp,
    getTaskGuardrail: taskGuardrail,
    reserveProcess: () => sessionManager.reserveExternalProcess(),
    emit: (sessionId, event) => sessionManager.emitSessionEvent(sessionId, event),
    updateSubagent: (sessionId, id, subagent) => sessionManager.updateExternalSubagent(sessionId, id, subagent),
  });
  sideAgentManager = new SideAgentManager({
    adapters,
    sessions: sessionManager,
    tillrMcp,
    checkpoints,
    getTaskGuardrail: taskGuardrail,
    isAgyBusy: () => delegationManager?.agyBusy ?? false,
  });
  handoffManager = new HandoffManager({ manager: sessionManager, getConfig: () => config });
  sessionManager.onSessionRemoved((sessionId) => delegationManager?.forgetSession(sessionId));

  const systemMonitor = new SystemMonitor();
  systemMonitor.start();
  const keepAwake = new KeepAwakeController();

  let shutdown: () => Promise<void> = async () => {};
  const localOnly = options.localOnly || config.remoteAccess === false;
  const tunnel = new TunnelManager();
  const server = buildServer({ tunnel, config, worktreeProjects, configPath, sessionManager, systemMonitor, keepAwake, modelService, harnessLog, tillrMcp, browserBridge: tillrMcp?.browser, quotaService, delegationManager, sideAgentManager, handoffManager, githubIdentity, externalDecisions, localOnly, onExit: () => void shutdown() });
  const bind = selectBindHosts(bindHostFor(config), localOnly);
  await server.listen({ host: bind.primary, port: config.port });
  const extra = bind.extra ? listenExtraWithRetry(server.server, bind.extra, config.port) : undefined;

  console.log(`tillr daemon listening on http://${bind.primary}:${config.port}`);
  if (bind.extra) console.log(`Also serving http://${bind.extra}:${config.port} (retrying in the background if unavailable)`);
  console.log(`Projects root: ${config.projectsRoot}`);
  const address = server.server.address();
  const port = address && typeof address === 'object' ? address.port : config.port;
  // A --local-only daemon must not be exposed by a leftover tunnel, but leaves one to another port alone.
  if (options.localOnly) void tunnel.stopIfServing(port).catch((err: Error) => console.warn(`[tunnel] ${err.message}`));
  else void syncTunnel(config, tunnel, port);
  if (activeRemoteTunnel(config) && options.showPairing) {
    console.log('Cloudflare tunnel selected: get the pairing URI from GET /api/remote-access.');
  } else if (created || options.showPairing) {
    const pairingUri = formatPairingUri({
      ...resolveEndpoint(config, config.host)!,
      token: config.authToken,
    });
    console.log(`Pairing URI:   ${pairingUri}`);
  } else {
    console.log(`Config loaded: ${configPath} (pass --show-pairing to print Pairing URI)`);
  }

  let shuttingDown = false;
  shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    delegationManager?.cancelAll();
    await tunnel.close();
    await server.close();
    await keepAwake.dispose();
    await extra?.close();
    await tillrMcp?.close();
    await harnessLog.flush();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
