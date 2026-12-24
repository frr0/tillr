import { useEffect, useState } from 'react';
import { parsePairingUri, type AgentType } from '@tillr/shared';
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
  Wifi,
  X,
} from 'lucide-react';
import { AGENT_META } from '../agents';
import { TillrClient, type ConnectionConfig } from '../api/client';
import { TillrWordmark } from '../components/TillrLogo';
import { ExtensionsSettingsCard, catalogCount } from '../components/ExtensionsSettingsCard';
import { ModelsSettingsCard } from '../components/ModelsSettingsCard';
import { HandoffSettingsCard } from '../components/HandoffSettingsCard';
import { SystemStatusCard } from '../components/SystemStatusCard';
import { getNotificationPermission, sendTestNotification } from '../notifications';
import { countServers } from '../mcpServers';
import { formatAppVersion } from '../version';

export type SettingsSection = 'models' | 'extensions' | 'handoff' | 'system' | 'remote' | 'notifications' | 'app';

const SETTINGS_SECTIONS: ReadonlyArray<{
  id: SettingsSection;
  label: string;
  icon: typeof Cpu;
}> = [
  { id: 'models', label: 'Models', icon: Cpu },
  { id: 'extensions', label: 'Extensions', icon: Plug },
  { id: 'handoff', label: 'Handoff', icon: ArrowRightLeft },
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
}

export function SetupScreen({ initialConfig, onConnected, onClose, initialSection }: SetupScreenProps) {
  const [activeSection, setActiveSection] = useState<SettingsSection | null>(() =>
    initialSection ?? (onClose ? null : 'remote'),
  );
  const [modelsAgent, setModelsAgent] = useState<AgentType | null>(null);
  const [pairingUri, setPairingUri] = useState('');
  const [host, setHost] = useState(initialConfig?.host ?? '');
  const [port, setPort] = useState(String(initialConfig?.port ?? 7890));
  const [token, setToken] = useState(initialConfig?.token ?? '');
  const [testing, setTesting] = useState(false);
  const [downloadingApk, setDownloadingApk] = useState(false);
  const [status, setStatus] = useState<{ ok: boolean; message: string } | null>(null);
  const [apkError, setApkError] = useState<string | null>(null);
  const [notifPerm, setNotifPerm] = useState<string>('...');
  const [notifStatus, setNotifStatus] = useState<{ ok: boolean; message: string } | null>(null);
  const [daemonVersion, setDaemonVersion] = useState<string | null>(null);
  const [mcpCount, setMcpCount] = useState<number | null>(null);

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
    if (/^(tillr|helm|shellgui):\/\//.test(value.trim())) {
      try {
        const parsed = parsePairingUri(value);
        setHost(parsed.host);
        setPort(String(parsed.port));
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
      const cfg: ConnectionConfig = {
        host: host.trim(),
        port: Number(port) || 7890,
        token: token.trim(),
      };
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
      const client = new TillrClient({
        host: host.trim(),
        port: Number(port) || 7890,
        token: token.trim(),
      });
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
    <div className="h-full overflow-y-auto px-5 py-6 safe-top safe-bottom bg-surface-base">
      <div className="max-w-md w-full mx-auto space-y-5">
        <div className="flex items-center justify-between gap-2 min-h-[36px]">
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
              className="inline-flex items-center gap-2 -ml-1.5 px-1.5 py-1 rounded-lg text-[#f4f4f5] hover:bg-white/[0.06] active:scale-[0.98] transition-all"
            >
              <ArrowLeft className="w-5 h-5 text-zinc-300" />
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
              <span className="text-xs font-medium text-zinc-500 uppercase tracking-wider">
                Settings
              </span>
            </div>
          )}

          {onClose && (
            <button
              type="button"
              onClick={onClose}
              aria-label="Close settings"
              className="w-9 h-9 flex items-center justify-center rounded-full text-zinc-400 hover:text-zinc-100 hover:bg-white/[0.06] active:scale-95 transition-all shrink-0"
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
                className="w-full flex items-center justify-between gap-3 rounded-xl bg-surface-card hover:bg-[#222226] border border-white/[0.06] px-4 py-3.5 text-left active:scale-[0.99] transition-all"
              >
                <span className="flex items-center gap-3 min-w-0">
                  <span className="w-8 h-8 rounded-lg bg-white/[0.08] text-zinc-200 flex items-center justify-center shrink-0">
                    <Icon className="w-4 h-4" />
                  </span>
                  <span className="text-sm font-medium text-[#f4f4f5] truncate">{label}</span>
                </span>
                <span className="flex items-center gap-2 shrink-0">
                  {id === 'extensions' && mcpCount !== null && (
                    <span
                      aria-label={`${mcpCount} items`}
                      className="text-[11px] px-1.5 py-0.5 rounded-full bg-white/[0.08] text-zinc-300"
                    >
                      {mcpCount}
                    </span>
                  )}
                  <ChevronRight className="w-4 h-4 text-zinc-500" />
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
          <ExtensionsSettingsCard config={initialConfig} onCountChange={setMcpCount} />
        )}

        {activeSection === 'handoff' && <HandoffSettingsCard config={initialConfig} />}

        {activeSection === 'system' &&
          (initialConfig?.host && initialConfig?.token ? (
            <SystemStatusCard config={initialConfig} />
          ) : (
            <div className="rounded-xl bg-surface-card border border-white/[0.06] p-4 text-sm text-zinc-400">
              Connect to your daemon to view system status and energy metrics.
            </div>
          ))}

        {activeSection === 'remote' && (
          <div className="space-y-5">
            <div className="space-y-2">
              <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-white/[0.1] text-zinc-100 text-xs font-medium ring-1 ring-inset ring-white/[0.16]">
                <Wifi className="w-3.5 h-3.5" />
                Tailscale Agent Client
              </div>
              {!onClose && (
                <h1 className="text-2xl leading-none pt-1">
                  <TillrWordmark />
                </h1>
              )}
              <p className="text-sm text-zinc-400">
                Connect to your PC daemon over Tailscale to run{' '}
                <span className="text-zinc-200">agy</span>,{' '}
                <span className="text-zinc-200">claude</span> and{' '}
                <span className="text-zinc-200">opencode</span> sessions.
              </p>
            </div>

            <form onSubmit={handleConnect} className="space-y-4">
              <div>
                <label className="block text-xs font-medium text-zinc-400 mb-1.5">
                  Quick Pair (paste tillr:// URI from PC terminal)
                </label>
                <input
                  type="text"
                  value={pairingUri}
                  onChange={(e) => handlePairingPaste(e.target.value)}
                  placeholder="tillr://100.x.y.z:7890?token=..."
                  className="w-full rounded-xl bg-[#141417] border border-zinc-800 px-3.5 py-3 text-sm text-zinc-100 placeholder:text-zinc-600 focus:outline-none focus:border-white/[0.2]"
                />
              </div>

              <div className="grid grid-cols-3 gap-3">
                <div className="col-span-2">
                  <label className="block text-xs font-medium text-zinc-400 mb-1.5">
                    Tailscale Host / IP
                  </label>
                  <input
                    type="text"
                    required
                    value={host}
                    onChange={(e) => setHost(e.target.value)}
                    placeholder="100.x.y.z or pc.tail.ts.net"
                    className="w-full rounded-xl bg-[#141417] border border-zinc-800 px-3.5 py-3 text-sm text-zinc-100 placeholder:text-zinc-600 focus:outline-none focus:border-white/[0.2]"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-zinc-400 mb-1.5">Port</label>
                  <input
                    type="number"
                    required
                    value={port}
                    onChange={(e) => setPort(e.target.value)}
                    className="w-full rounded-full bg-[#141417] border border-zinc-800 px-3.5 py-3 text-sm text-zinc-100 focus:outline-none focus:border-white/[0.2]"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium text-zinc-400 mb-1.5">Auth Token</label>
                <input
                  type="password"
                  required
                  value={token}
                  onChange={(e) => setToken(e.target.value)}
                  placeholder="64-char token from ~/.config/tillr/config.json"
                  className="w-full rounded-xl bg-[#141417] border border-zinc-800 px-3.5 py-3 text-sm text-zinc-100 placeholder:text-zinc-600 focus:outline-none focus:border-white/[0.2]"
                />
              </div>

              {status && (
                <div
                  className={`flex items-center justify-center gap-2 rounded-xl px-3.5 py-2.5 text-sm text-center ${
                    status.ok
                      ? 'bg-emerald-500/10 text-emerald-300 border border-emerald-500/20'
                      : 'bg-red-500/10 text-red-300 border border-red-500/20'
                  }`}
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
                disabled={testing}
                className="w-full rounded-xl bg-zinc-100 hover:bg-white active:scale-[0.99] disabled:opacity-50 py-3.5 text-sm font-semibold text-surface-base transition-all"
              >
                {testing ? 'Connecting...' : 'Test & Connect'}
              </button>
            </form>
          </div>
        )}

        {activeSection === 'notifications' && (
          <div className="rounded-xl bg-surface-card border border-white/[0.06] p-4 space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Bell className="w-4 h-4 text-zinc-300" />
                <span className="text-sm font-medium text-[#f4f4f5]">Notifications</span>
                <span className="text-[11px] font-mono text-zinc-400">({notifPerm})</span>
              </div>
              <button
                type="button"
                onClick={handleTestNotification}
                className="rounded-lg bg-[#222226] hover:bg-[#27272a] border border-white/[0.08] px-3 py-1.5 text-xs font-medium text-zinc-200"
              >
                Test (3s)
              </button>
            </div>
            {notifStatus && (
              <p className={`text-xs ${notifStatus.ok ? 'text-emerald-300' : 'text-red-300'}`}>
                {notifStatus.message}
              </p>
            )}
            <p className="text-[11px] text-zinc-500">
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
                className="w-full inline-flex items-center justify-center gap-2 rounded-xl bg-surface-card hover:bg-[#222226] disabled:opacity-50 border border-white/[0.08] py-3 text-sm font-medium text-zinc-200 transition-colors"
              >
                <Download className="w-4 h-4 text-zinc-300" />
                {downloadingApk ? 'Preparing APK download...' : 'Download Latest APK'}
              </button>
            )}

            {apkError && (
              <div className="flex items-center justify-center gap-2 rounded-xl px-3.5 py-2.5 text-sm bg-red-500/10 text-red-300 border border-red-500/20">
                <AlertCircle className="w-4 h-4 shrink-0" />
                <span>{apkError}</span>
              </div>
            )}

            <div
              data-testid="version-info"
              className="rounded-xl bg-surface-card border border-white/[0.06] p-4 flex flex-col items-center gap-1 text-xs font-mono text-zinc-400"
            >
              <span>App {formatAppVersion()}</span>
              {daemonVersion && <span className="text-zinc-500">Daemon v{daemonVersion}</span>}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
