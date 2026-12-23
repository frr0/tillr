import { formatPairingUri } from '@tillr/shared';
import { defaultGeneralDir, loadOrCreateConfigWithStatus } from './config.js';
import { migrateLegacyConfigDir } from './legacy.js';
import { ensureGeneralDir } from './projects.js';
import { AgyAdapter } from './adapters/agyAdapter.js';
import { ClaudeAdapter } from './adapters/claudeAdapter.js';
import { CodexAdapter } from './adapters/codexAdapter.js';
import { NativeAdapter } from './native/nativeAdapter.js';
import { OpencodeAdapter } from './adapters/opencodeAdapter.js';
import { createDefaultModelFetchers, ModelService } from './models.js';
import { buildProviderEnv } from './providerKeys.js';
import { ChromeChatStore } from './chromeChats.js';
import { TurnStore } from './turnStore.js';
import { HarnessEventLog } from './harnessLog.js';
import { CheckpointStore } from './checkpoints.js';
import { HelmChatRegistry } from './helmChats.js';
import { SessionManager } from './sessions/sessionManager.js';
import { HelmMcpHost } from './helmMcp/host.js';
import { createDefaultQuotaFetchers, QuotaService } from './quota.js';
import { DelegationManager } from './delegation/delegationManager.js';
import { SystemMonitor } from './systemMonitor.js';
import { HandoffManager } from './handoff.js';
import { buildServer } from './server.js';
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
    ),
  );
  const harnessLog = new HarnessEventLog();
  const checkpoints = new CheckpointStore();
  const quotaService = new QuotaService(60_000, createDefaultQuotaFetchers((agent) => buildProviderEnv(agent, config)));
  let sessionManager: SessionManager;
  let delegationManager: DelegationManager | undefined;
  let handoffManager: HandoffManager | undefined;
  let helmMcp: HelmMcpHost | undefined = new HelmMcpHost({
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
    await helmMcp.start();
    console.log(`tillr MCP server on ${helmMcp.url}`);
  } catch (err) {
    console.warn('tillr MCP server unavailable, continuing without it:', (err as Error).message);
    helmMcp = undefined;
  }
  const adapters = {
    agy: new AgyAdapter(() => buildProviderEnv('agy', config)),
    claude: new ClaudeAdapter(() => buildProviderEnv('claude', config)),
    opencode: new OpencodeAdapter(
      () => modelService.opencodeDefaultModel(),
      () => buildProviderEnv('opencode', config),
    ),
    codex: new CodexAdapter(() => buildProviderEnv('codex', config)),
    native: (nativeAdapter = new NativeAdapter(
      () => config,
      () => helmMcp,
      undefined,
      () => harnessLog,
    )),
  };
  sessionManager = new SessionManager(adapters, {
    projectsRoot: config.projectsRoot,
    generalDir: config.generalDir,
    chromeStore: new ChromeChatStore(),
    turnStore: new TurnStore(),
    harnessLog,
    checkpoints,
    helmChats: new HelmChatRegistry(),
    helmMcp,
    permissions: config.permissions,
    managedMcp: () => config.mcpServers,
  });
  delegationManager = new DelegationManager({
    adapters,
    quota: quotaService,
    getParentCwd: (sessionId) => sessionManager.getSessionCwd(sessionId),
    getParentPermissions: (sessionId, agent) => sessionManager.getSessionPermissions(sessionId, agent),
    helmMcp,
    reserveProcess: () => sessionManager.reserveExternalProcess(),
    emit: (sessionId, event) => sessionManager.emitSessionEvent(sessionId, event),
    updateSubagent: (sessionId, id, subagent) => sessionManager.updateExternalSubagent(sessionId, id, subagent),
  });
  handoffManager = new HandoffManager({ manager: sessionManager, getConfig: () => config });
  sessionManager.onSessionRemoved((sessionId) => delegationManager?.forgetSession(sessionId));

  const systemMonitor = new SystemMonitor();
  systemMonitor.start();

  const localOnly = options.localOnly || config.remoteAccess === false;
  const server = buildServer({ config, configPath, sessionManager, systemMonitor, modelService, harnessLog, helmMcp, quotaService, delegationManager, handoffManager, localOnly });
  const bind = selectBindHosts(config.host, localOnly);
  await server.listen({ host: bind.primary, port: config.port });
  const extra = bind.extra ? listenExtraWithRetry(server.server, bind.extra, config.port) : undefined;

  console.log(`tillr daemon listening on http://${bind.primary}:${config.port}`);
  if (bind.extra) console.log(`Also serving http://${bind.extra}:${config.port} (retrying in the background if unavailable)`);
  console.log(`Projects root: ${config.projectsRoot}`);
  if (created || options.showPairing) {
    const pairingUri = formatPairingUri({
      host: config.host,
      port: config.port,
      token: config.authToken,
    });
    console.log(`Pairing URI:   ${pairingUri}`);
  } else {
    console.log(`Config loaded: ${configPath} (pass --show-pairing to print Pairing URI)`);
  }

  const shutdown = async () => {
    delegationManager?.cancelAll();
    await server.close();
    await extra?.close();
    await helmMcp?.close();
    await harnessLog.flush();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
