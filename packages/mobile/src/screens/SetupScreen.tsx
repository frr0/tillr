import { useEffect, useState } from 'react';
import { parsePairingUri } from '@shellgui/shared';
import { CheckCircle2, AlertCircle, Wifi, Bell, Download, X } from 'lucide-react';
import { ShellGuiClient, type ConnectionConfig } from '../api/client';
import { SystemStatusCard } from '../components/SystemStatusCard';
import { getNotificationPermission, sendTestNotification } from '../notifications';
import { formatAppVersion } from '../version';
import { HelmWordmark } from '../components/HelmLogo';

interface SetupScreenProps {
  initialConfig: ConnectionConfig | null;
  onConnected: (config: ConnectionConfig) => void;
  onClose?: () => void;
}

export function SetupScreen({ initialConfig, onConnected, onClose }: SetupScreenProps) {
  const [pairingUri, setPairingUri] = useState('');
  const [host, setHost] = useState(initialConfig?.host ?? '');
  const [port, setPort] = useState(String(initialConfig?.port ?? 7890));
  const [token, setToken] = useState(initialConfig?.token ?? '');
  const [testing, setTesting] = useState(false);
  const [downloadingApk, setDownloadingApk] = useState(false);
  const [status, setStatus] = useState<{ ok: boolean; message: string } | null>(null);
  const [notifPerm, setNotifPerm] = useState<string>('...');
  const [notifStatus, setNotifStatus] = useState<{ ok: boolean; message: string } | null>(null);
  const [daemonVersion, setDaemonVersion] = useState<string | null>(null);

  useEffect(() => {
    getNotificationPermission().then(setNotifPerm);
  }, []);

  useEffect(() => {
    if (!initialConfig?.host || !initialConfig?.token) return;
    let cancelled = false;
    try {
      const client = new ShellGuiClient(initialConfig);
      client
        .health()
        .then((res) => {
          if (!cancelled) setDaemonVersion(res.version);
        })
        .catch(() => {
          if (!cancelled) setDaemonVersion(null);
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
    if (value.trim().startsWith('shellgui://')) {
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
      const client = new ShellGuiClient(cfg);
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
    setStatus(null);
    try {
      const client = new ShellGuiClient({
        host: host.trim(),
        port: Number(port) || 7890,
        token: token.trim(),
      });
      const url = await client.getApkDownloadUrl();
      window.open(url, '_blank', 'noopener,noreferrer');
    } catch (err) {
      setStatus({ ok: false, message: (err as Error).message || 'APK download failed' });
    } finally {
      setDownloadingApk(false);
    }
  };

  return (
    <div className="h-full overflow-y-auto px-5 py-8 safe-top safe-bottom bg-[#171715]">
      <div className="max-w-md w-full mx-auto space-y-6">
        <div className="space-y-2">
          <div className="flex items-center justify-between gap-2">
            <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-[#d97757]/15 text-[#e8967a] text-xs font-medium ring-1 ring-inset ring-[#d97757]/25">
              <Wifi className="w-3.5 h-3.5" />
              Tailscale Agent Client
            </div>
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
          <h1 className="text-2xl leading-none">
            <HelmWordmark />
          </h1>
          <p className="text-sm text-zinc-400">
            Connect to your PC daemon over Tailscale to run <span className="text-zinc-200">agy</span>,{' '}
            <span className="text-zinc-200">claude</span> and{' '}
            <span className="text-zinc-200">opencode</span> sessions.
          </p>
        </div>

        {initialConfig?.host && initialConfig?.token && (
          <SystemStatusCard config={initialConfig} />
        )}

        <form onSubmit={handleConnect} className="space-y-4">
          <div>
            <label className="block text-xs font-medium text-zinc-400 mb-1.5">
              Quick Pair (paste shellgui:// URI from PC terminal)
            </label>
            <input
              type="text"
              value={pairingUri}
              onChange={(e) => handlePairingPaste(e.target.value)}
              placeholder="shellgui://100.x.y.z:7890?token=..."
              className="w-full rounded-xl bg-[#1e1e1c] border border-zinc-800 px-3.5 py-3 text-sm text-zinc-100 placeholder:text-zinc-600 focus:outline-none focus:border-amber-500/60"
            />
          </div>

          <div className="grid grid-cols-3 gap-3">
            <div className="col-span-2">
              <label className="block text-xs font-medium text-zinc-400 mb-1.5">Tailscale Host / IP</label>
              <input
                type="text"
                required
                value={host}
                onChange={(e) => setHost(e.target.value)}
                placeholder="100.x.y.z or pc.tail.ts.net"
                className="w-full rounded-xl bg-[#1e1e1c] border border-zinc-800 px-3.5 py-3 text-sm text-zinc-100 placeholder:text-zinc-600 focus:outline-none focus:border-amber-500/60"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-zinc-400 mb-1.5">Port</label>
              <input
                type="number"
                required
                value={port}
                onChange={(e) => setPort(e.target.value)}
                className="w-full rounded-full bg-[#1e1e1c] border border-zinc-800 px-3.5 py-3 text-sm text-zinc-100 focus:outline-none focus:border-amber-500/60"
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
              placeholder="64-char token from ~/.config/shellgui/config.json"
              className="w-full rounded-xl bg-[#1e1e1c] border border-zinc-800 px-3.5 py-3 text-sm text-zinc-100 placeholder:text-zinc-600 focus:outline-none focus:border-amber-500/60"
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
              {status.ok ? <CheckCircle2 className="w-4 h-4 shrink-0" /> : <AlertCircle className="w-4 h-4 shrink-0" />}
              <span>{status.message}</span>
            </div>
          )}

          <button
            type="submit"
            disabled={testing}
            className="w-full rounded-xl bg-[#d97757] hover:bg-[#e08364] active:scale-[0.99] disabled:opacity-50 py-3.5 text-sm font-semibold text-white transition-all"
          >
            {testing ? 'Connecting...' : 'Test & Connect'}
          </button>
        </form>

        <div className="rounded-xl bg-[#21201e] border border-white/[0.06] p-4 space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Bell className="w-4 h-4 text-[#d97757]" />
              <span className="text-sm font-medium text-[#f4f3ee]">Notifications</span>
              <span className="text-[11px] font-mono text-zinc-400">({notifPerm})</span>
            </div>
            <button
              type="button"
              onClick={handleTestNotification}
              className="rounded-lg bg-[#2a2926] hover:bg-[#33322e] border border-white/[0.08] px-3 py-1.5 text-xs font-medium text-zinc-200"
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
            For background alerts when the screen is off, set Helm Battery usage to Unrestricted in Android Settings.
          </p>
        </div>

        {host.trim() && token.trim() && (
          <button
            type="button"
            disabled={downloadingApk}
            onClick={handleDownloadApk}
            className="w-full inline-flex items-center justify-center gap-2 rounded-xl bg-[#21201e] hover:bg-[#2a2926] disabled:opacity-50 border border-white/[0.08] py-3 text-sm font-medium text-zinc-200 transition-colors"
          >
            <Download className="w-4 h-4 text-[#d97757]" />
            {downloadingApk ? 'Preparing APK download...' : 'Download Latest APK'}
          </button>
        )}

        <div
          data-testid="version-info"
          className="pt-2 flex flex-col items-center gap-0.5 text-[11px] font-mono text-zinc-500"
        >
          <span>App {formatAppVersion()}</span>
          {daemonVersion && <span>Daemon v{daemonVersion}</span>}
        </div>
      </div>
    </div>
  );
}
