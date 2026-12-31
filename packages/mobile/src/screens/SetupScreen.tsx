import { useEffect, useState } from 'react';
import {
  checkHost,
  defaultPort,
  formatHostForUrl,
  isHttpsInput,
  parseHostInput,
  parsePairingUri,
  type AgentType,
} from '@tillr/shared';
import {
  Activity,
  AlertCircle,
  ArrowLeft,
  ArrowRightLeft,
  Bell,
  CheckCircle2,
  ChevronRight,
  Cpu,
  Download,
  Plug,
  Smartphone,
  Mic,
  Wifi,
  X,
} from 'lucide-react';
import { AGENT_META } from '../agents';
import { TillrClient, type ConnectionConfig } from '../api/client';
import { TillrWordmark } from '../components/TillrLogo';
import { ExtensionsSettingsCard, catalogCount } from '../components/ExtensionsSettingsCard';
import { ModelsSettingsCard } from '../components/ModelsSettingsCard';
import { HandoffSettingsCard } from '../components/HandoffSettingsCard';
import { VoiceDictationSettingsCard } from '../components/VoiceDictationSettingsCard';
import { SystemStatusCard } from '../components/SystemStatusCard';
import { getNotificationPermission, sendTestNotification } from '../notifications';
import { countServers } from '../mcpServers';
import { formatAppVersion } from '../version';
import { BOX_RADIUS, CARD_RADIUS, COMPACT_BUTTON, CONTROL, CONTROL_RADIUS, FIELD } from '../components/shapes';

export type SettingsSection = 'models' | 'extensions' | 'handoff' | 'voice' | 'system' | 'remote' | 'notifications' | 'app';

const SETTINGS_SECTIONS: ReadonlyArray<{
  id: SettingsSection;
  label: string;
  icon: typeof Cpu;
}> = [
  { id: 'models', label: 'Models', icon: Cpu },
  { id: 'extensions', label: 'Extensions', icon: Plug },
  { id: 'handoff', label: 'Handoff', icon: ArrowRightLeft },
  { id: 'voice', label: 'Voice dictation', icon: Mic },
  { id: 'system', label: 'System', icon: Activity },
  { id: 'remote', label: 'Remote access', icon: Wifi },
  { id: 'notifications', label: 'Notifications', icon: Bell },
  { id: 'app', label: 'App', icon: Smartphone },
];

interface SetupScreenProps {
  initialConfig: ConnectionConfig | null;
  onConnected: (config: ConnectionConfig) => void;
  onClose?: () => void;
  /** Section to open directly (e.g. /extensions from chat). */
  initialSection?: SettingsSection | null;
  onBackHandlerChange?: (handler: (() => boolean) | null) => void;
}

export function SetupScreen({
  initialConfig,
  onConnected,
  onClose,
  initialSection,
  onBackHandlerChange,
}: SetupScreenProps) {
  const [activeSection, setActiveSection] = useState<SettingsSection | null>(() =>
    initialSection ?? (onClose ? null : 'remote'),
  );
  const [modelsAgent, setModelsAgent] = useState<AgentType | null>(null);
  const [pairingUri, setPairingUri] = useState('');
  const [host, setHost] = useState(() =>
    initialConfig?.scheme === 'https' ? `https://${formatHostForUrl(initialConfig.host)}` : (initialConfig?.host ?? ''),
  );
  // null means the default of the scheme; `typed` marks a port the user entered in the Port field.
  const [port, setPort] = useState<{ value: string; typed: boolean } | null>(() =>
    initialConfig && initialConfig.port !== defaultPort(initialConfig.scheme)
      ? { value: String(initialConfig.port), typed: false }
      : null,
  );
  const [consent, setConsent] = useState(initialConfig?.allowInsecure === true);
  const [token, setToken] = useState(initialConfig?.token ?? '');
  const [testing, setTesting] = useState(false);
  const [downloadingApk, setDownloadingApk] = useState(false);
  const [status, setStatus] = useState<{ ok: boolean; message: string } | null>(null);
  const [apkError, setApkError] = useState<string | null>(null);
  const [notifPerm, setNotifPerm] = useState<string>('...');
  const [notifStatus, setNotifStatus] = useState<{ ok: boolean; message: string } | null>(null);
  const [daemonVersion, setDaemonVersion] = useState<string | null>(null);
  const [mcpCount, setMcpCount] = useState<number | null>(null);
  // The catalog sub-view brings its own back control and title.
  const [catalogOpen, setCatalogOpen] = useState(false);

  const https = isHttpsInput(host);
  let urlPort: number | undefined;
  try {
    urlPort = parseHostInput(host).port;
  } catch {
    // Reported on Connect.
  }
  const shownPort = urlPort !== undefined ? String(urlPort) : (port?.value ?? String(defaultPort(https ? 'https' : 'http')));
  const needsConsent = !https && checkHost(host.trim()) === 'needs-consent';

  const handleHostChange = (value: string) => {
    if (isHttpsInput(value) !== https) setPort((p) => (p?.typed ? p : null));
    setHost(value);
    setConsent(false);
  };

  const handlePortChange = (value: string) => {
    // The Port field wins over a port written in the URL.
    if (urlPort !== undefined) setHost((h) => h.trim().replace(/:\d+\/?$/, ''));
    setPort({ value, typed: true });
  };

  const buildConfig = (): ConnectionConfig => {
    const target = parseHostInput(host);
    return {
      host: target.host,
      port: target.port ?? (Number(shownPort) || defaultPort(target.scheme)),
      token: token.trim(),
      ...(target.scheme ? { scheme: target.scheme } : {}),
      ...(needsConsent && consent ? { allowInsecure: true } : {}),
    };
  };

  useEffect(() => {
    getNotificationPermission().then(setNotifPerm);
  }, []);

  useEffect(() => {
    if (!initialConfig?.host || !initialConfig?.token) return;
    let cancelled = false;
    try {
      const client = new TillrClient(initialConfig);
      client
        .health()
        .then((res) => {
          if (!cancelled) setDaemonVersion(res.version);
        })
        .catch(() => {
          if (!cancelled) setDaemonVersion(null);
        });
      client
        .getExtensionsCatalog('claude')
        .then((c) => catalogCount(c))
        .catch(() => client.getMcpServers().then((cfg) => countServers(cfg)))
        .then((n) => {
          if (!cancelled) setMcpCount(n);
        })
        .catch(() => {
          if (!cancelled) setMcpCount(null);
        });
    } catch {
      // Ignore invalid host until user connects
    }
    return () => {
      cancelled = true;
    };
  }, [initialConfig]);

  const handleTestNotification = async () => {
    const res = await sendTestNotification(3);
    setNotifStatus(res);
    setNotifPerm(await getNotificationPermission());
  };

  const handlePairingPaste = (value: string) => {
    setPairingUri(value);
    setConsent(false);
    if (/^(tillrs|tillr|helm|shellgui):\/\//i.test(value.trim())) {
      try {
        const parsed = parsePairingUri(value);
        setHost(parsed.scheme === 'https' ? `https://${parsed.host}` : parsed.host);
        setPort({ value: String(parsed.port), typed: false });
        setToken(parsed.token);
        setStatus({ ok: true, message: 'Pairing URI parsed. Tap Connect to verify.' });
      } catch (err) {
        setStatus({ ok: false, message: (err as Error).message });
      }
    }
  };

  const handleConnect = async (e: React.FormEvent) => {
    e.preventDefault();
    setTesting(true);
    setStatus(null);
    try {
      const cfg = buildConfig();
      const client = new TillrClient(cfg);
      const res = await client.health();
      setDaemonVersion(res.version);
      setStatus({ ok: true, message: `Connected (v${res.version})` });
      onConnected(cfg);
    } catch (err) {
      setStatus({ ok: false, message: (err as Error).message || 'Connection failed' });
    } finally {
      setTesting(false);
    }
  };

  const handleDownloadApk = async () => {
    setDownloadingApk(true);
    setApkError(null);
    try {
      const client = new TillrClient(buildConfig());
      const url = await client.getApkDownloadUrl();
      window.open(url, '_blank', 'noopener,noreferrer');
    } catch (err) {
      setApkError((err as Error).message || 'APK download failed');
    } finally {
      setDownloadingApk(false);
    }
  };

  const currentSectionMeta = activeSection
    ? SETTINGS_SECTIONS.find((s) => s.id === activeSection) ?? null
    : null;

  const inSubscriptionPage = activeSection === 'models' && modelsAgent !== null;

  return (
    <div className="h-full overflow-y-auto px-5 py-6 safe-top safe-bottom bg-base">
      <div className="max-w-md w-full mx-auto space-y-5">
        <div className={catalogOpen ? 'hidden' : 'flex items-center justify-between gap-2 min-h-[36px]'}>
          {currentSectionMeta ? (
            <button
              type="button"
              onClick={() => {
                if (inSubscriptionPage) {
                  setModelsAgent(null);
                } else {
                  setActiveSection(null);
                }
              }}
              aria-label={inSubscriptionPage ? 'Back to subscriptions' : 'Back to settings'}
              className={`inline-flex items-center gap-2 -ml-1.5 px-1.5 py-1 ${CONTROL_RADIUS} text-primary hover:bg-elevated active:scale-[0.98] transition-all`}
            >
              <ArrowLeft className="w-5 h-5 text-body" />
              <span className="text-lg font-semibold">
                {inSubscriptionPage && modelsAgent
                  ? AGENT_META[modelsAgent].label
                  : currentSectionMeta.label}
              </span>
            </button>
          ) : (
            <div className="flex items-center gap-2.5 min-w-0">
              <h1 className="text-xl leading-none">
                <TillrWordmark />
              </h1>
              <span className="text-xs font-medium text-dim uppercase tracking-wider">
                Settings
              </span>
            </div>
          )}

          {onClose && (
            <button
              type="button"
              onClick={onClose}
              aria-label="Close settings"
              className={`w-9 h-9 flex items-center justify-center ${CONTROL_RADIUS} text-muted hover:text-primary hover:bg-elevated active:scale-95 transition-all shrink-0`}
            >
              <X className="w-5 h-5" />
            </button>
          )}
        </div>

        {activeSection === null && (
          <nav aria-label="Settings sections" className="space-y-2.5">
            {SETTINGS_SECTIONS.map(({ id, label, icon: Icon }) => (
              <button
                key={id}
                type="button"
                onClick={() => setActiveSection(id)}
                className={`w-full flex items-center justify-between gap-3 ${CARD_RADIUS} bg-surface hover:bg-elevated border border-default px-4 py-3.5 text-left active:scale-[0.99] transition-all`}
              >
                <span className="flex items-center gap-3 min-w-0">
                  <span className="w-8 h-8 rounded-full bg-elevated text-body flex items-center justify-center shrink-0">
                    <Icon className="w-4 h-4" />
                  </span>
                  <span className="text-sm font-medium text-primary truncate">{label}</span>
                </span>
                <span className="flex items-center gap-2 shrink-0">
                  {id === 'extensions' && mcpCount !== null && (
                    <span
                      aria-label={`${mcpCount} items`}
                      className="text-xs text-dim"
                    >
                      {mcpCount}
                    </span>
                  )}
                  <ChevronRight className="w-4 h-4 text-dim" />
                </span>
              </button>
            ))}
          </nav>
        )}

        {activeSection === 'models' && (
          <ModelsSettingsCard
            config={initialConfig}
            selectedAgent={modelsAgent}
            onSelectedAgentChange={setModelsAgent}
          />
        )}

        {activeSection === 'extensions' && (
          <ExtensionsSettingsCard
            config={initialConfig}
            onCountChange={setMcpCount}
            onCatalogOpenChange={setCatalogOpen}
            onBackHandlerChange={onBackHandlerChange}
          />
        )}

        {activeSection === 'handoff' && <HandoffSettingsCard config={initialConfig} />}

        {activeSection === 'voice' && <VoiceDictationSettingsCard config={initialConfig} />}

        {activeSection === 'system' &&
          (initialConfig?.host && initialConfig?.token ? (
            <SystemStatusCard config={initialConfig} />
          ) : (
            <p className="text-sm text-muted">
              Connect to your daemon to view system status and energy metrics.
            </p>
          ))}

        {activeSection === 'remote' && (
          <div className="space-y-5">
            <div className="space-y-2">
              <div className="inline-flex items-center gap-1.5 text-[11px] font-medium uppercase tracking-wider text-dim">
                <Wifi className="w-3.5 h-3.5" />
                Tailscale Agent Client
              </div>
              {!onClose && (
                <h1 className="text-2xl leading-none pt-1">
                  <TillrWordmark />
                </h1>
              )}
              <p className="text-sm text-muted">
                Connect to your PC daemon over Tailscale to run{' '}
                <span className="text-body">agy</span>,{' '}
                <span className="text-body">claude</span> and{' '}
                <span className="text-body">opencode</span> sessions.
              </p>
            </div>

            <form onSubmit={handleConnect} className="space-y-4">
              <div>
                <label className="block text-xs font-medium text-muted mb-1.5">
                  Quick Pair (paste tillr:// URI from PC terminal)
                </label>
                <input
                  type="text"
                  value={pairingUri}
                  onChange={(e) => handlePairingPaste(e.target.value)}
                  placeholder="tillr://100.x.y.z:7890?token=..."
                  className={`w-full ${FIELD}`}
                />
              </div>

              <div className="grid grid-cols-3 gap-3">
                <div className="col-span-2">
                  <label className="block text-xs font-medium text-muted mb-1.5">
                    Tailscale Host / IP
                  </label>
                  <input
                    type="text"
                    required
                    value={host}
                    onChange={(e) => handleHostChange(e.target.value)}
                    placeholder="100.x.y.z or https://host"
                    className={`w-full ${FIELD}`}
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-muted mb-1.5">Port</label>
                  <input
                    type="number"
                    required
                    value={shownPort}
                    onChange={(e) => handlePortChange(e.target.value)}
                    className={`w-full ${FIELD}`}
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium text-muted mb-1.5">Auth Token</label>
                <input
                  type="password"
                  required
                  value={token}
                  onChange={(e) => setToken(e.target.value)}
                  placeholder="64-char token from ~/.config/tillr/config.json"
                  className={`w-full ${FIELD}`}
                />
              </div>

              {needsConsent && (
                <div
                  className={`space-y-2 ${BOX_RADIUS} px-3.5 py-2.5 text-sm bg-surface text-body border border-default`}
                >
                  <p className="dot before:bg-warning">
                    Unencrypted connection: anyone on this network could read your token and chats. Use it
                    only on a network you trust, or connect over HTTPS.
                  </p>
                  <label className="flex items-center gap-2">
                    <input type="checkbox" checked={consent} onChange={(e) => setConsent(e.target.checked)} />
                    <span>Connect anyway</span>
                  </label>
                </div>
              )}

              {status && (
                <div
                  className={`flex items-center justify-center gap-2 ${BOX_RADIUS} px-3.5 py-2.5 text-sm text-center ${
                    status.ok ? '[&>svg]:text-success' : '[&>svg]:text-danger'
                  } bg-surface border border-default text-body`}
                >
                  {status.ok ? (
                    <CheckCircle2 className="w-4 h-4 shrink-0" />
                  ) : (
                    <AlertCircle className="w-4 h-4 shrink-0" />
                  )}
                  <span>{status.message}</span>
                </div>
              )}

              <button
                type="submit"
                disabled={testing || (needsConsent && !consent)}
                className={`w-full ${CONTROL} bg-accent hover:bg-accent-hover active:scale-[0.99] disabled:opacity-50 py-3 text-sm font-semibold text-on-accent transition-all`}
              >
                {testing ? 'Connecting...' : 'Test & Connect'}
              </button>
            </form>
          </div>
        )}

        {activeSection === 'notifications' && (
          <div className="space-y-3">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Bell className="w-4 h-4 text-body" />
                <span className="text-sm font-medium text-primary">Notifications</span>
                <span className="text-xs font-mono text-dim">({notifPerm})</span>
              </div>
              <button
                type="button"
                onClick={handleTestNotification}
                className={`${COMPACT_BUTTON} bg-elevated hover:bg-accent-soft border-default font-medium text-body`}
              >
                Test (3s)
              </button>
            </div>
            {notifStatus && (
              <p className={`text-xs text-body dot ${notifStatus.ok ? 'before:bg-success' : 'before:bg-danger'}`}>
                {notifStatus.message}
              </p>
            )}
            <p className="text-xs text-dim border-t border-default pt-3">
              For background alerts when the screen is off, set tillr Battery usage to Unrestricted in
              Android Settings.
            </p>
          </div>
        )}

        {activeSection === 'app' && (
          <div className="space-y-4">
            {host.trim() && token.trim() && (
              <button
                type="button"
                disabled={downloadingApk}
                onClick={handleDownloadApk}
                className={`w-full inline-flex items-center justify-center gap-2 ${CONTROL} bg-elevated hover:bg-accent-soft disabled:opacity-50 border border-default py-3 text-sm font-medium text-body transition-colors`}
              >
                <Download className="w-4 h-4 text-body" />
                {downloadingApk ? 'Preparing APK download...' : 'Download Latest APK'}
              </button>
            )}

            {apkError && (
              <div className={`flex items-center justify-center gap-2 ${BOX_RADIUS} px-3.5 py-2.5 text-sm bg-surface text-body border border-default [&>svg]:text-danger`}>
                <AlertCircle className="w-4 h-4 shrink-0" />
                <span>{apkError}</span>
              </div>
            )}

            <div
              data-testid="version-info"
              className="border-t border-default pt-4 flex flex-col items-center gap-1 text-xs font-mono text-muted"
            >
              <span>App {formatAppVersion()}</span>
              {daemonVersion && <span className="text-dim">Daemon v{daemonVersion}</span>}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
