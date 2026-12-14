import { useState } from 'react';
import { parsePairingUri } from '@shellgui/shared';
import { CheckCircle2, AlertCircle, Wifi } from 'lucide-react';
import { ShellGuiClient, type ConnectionConfig } from '../api/client';

interface SetupScreenProps {
  initialConfig: ConnectionConfig | null;
  onConnected: (config: ConnectionConfig) => void;
}

export function SetupScreen({ initialConfig, onConnected }: SetupScreenProps) {
  const [pairingUri, setPairingUri] = useState('');
  const [host, setHost] = useState(initialConfig?.host ?? '');
  const [port, setPort] = useState(String(initialConfig?.port ?? 7890));
  const [token, setToken] = useState(initialConfig?.token ?? '');
  const [testing, setTesting] = useState(false);
  const [status, setStatus] = useState<{ ok: boolean; message: string } | null>(null);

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
      setStatus({ ok: true, message: `Connected (v${res.version})` });
      onConnected(cfg);
    } catch (err) {
      setStatus({ ok: false, message: (err as Error).message || 'Connection failed' });
    } finally {
      setTesting(false);
    }
  };

  return (
    <div className="min-h-full flex flex-col justify-center px-5 py-8 safe-top safe-bottom bg-[#171715]">
      <div className="max-w-md w-full mx-auto space-y-6">
        <div className="space-y-2">
          <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-[#d97757]/15 text-[#e8967a] text-xs font-medium ring-1 ring-inset ring-[#d97757]/25">
            <Wifi className="w-3.5 h-3.5" />
            Tailscale Agent Client
          </div>
          <h1 className="text-2xl font-semibold tracking-tight text-[#f4f3ee]">ShellGUI</h1>
          <p className="text-sm text-zinc-400">
            Connect to your PC daemon over Tailscale to run <span className="text-zinc-200">agy</span> and{' '}
            <span className="text-zinc-200">claude</span> sessions.
          </p>
        </div>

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
                className="w-full rounded-xl bg-[#1e1e1c] border border-zinc-800 px-3.5 py-3 text-sm text-zinc-100 focus:outline-none focus:border-amber-500/60"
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
              className={`flex items-center gap-2 rounded-xl px-3.5 py-2.5 text-sm ${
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
            className="w-full rounded-2xl bg-[#d97757] hover:bg-[#e08364] active:scale-[0.99] disabled:opacity-50 py-3.5 text-sm font-semibold text-white transition-all"
          >
            {testing ? 'Connecting...' : 'Test & Connect'}
          </button>
        </form>
      </div>
    </div>
  );
}
