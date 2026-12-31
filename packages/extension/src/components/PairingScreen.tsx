import { useState, type FormEvent } from 'react';
import { checkHost, isHttpsInput, parsePairingUri } from '@tillr/shared';
import type { ClientOptions, ConnectionConfig } from '@tillr/shared/client';
import { pair, readPairingForm } from '../pairing';

export function PairingScreen({
  onPaired,
  clientOptions,
}: {
  onPaired: (config: ConnectionConfig) => void;
  clientOptions?: ClientOptions;
}) {
  const [form, setForm] = useState({ uri: '', host: '', port: '', token: '' });
  const [consent, setConsent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  let needsConsent = false;
  if (form.uri.trim()) {
    try {
      const target = parsePairingUri(form.uri);
      needsConsent = checkHost(target.host, target.scheme) === 'needs-consent';
    } catch {
      // Reported on Connect.
    }
  } else {
    needsConsent = !isHttpsInput(form.host) && checkHost(form.host.trim()) === 'needs-consent';
  }

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError(undefined);
    setBusy(true);
    try {
      const parsed = readPairingForm(form);
      const config = needsConsent && consent ? { ...parsed, allowInsecure: true } : parsed;
      await pair(config, clientOptions);
      onPaired(config);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Pairing failed');
      setBusy(false);
    }
  };

  const field = (key: keyof typeof form, label: string, type = 'text', placeholder?: string) => (
    <label className="flex flex-col gap-1 text-xs">
      {label}
      <input
        className="field"
        type={type}
        placeholder={placeholder}
        autoComplete="off"
        spellCheck={false}
        value={form[key]}
        onChange={(e) => {
          setForm({ ...form, [key]: e.target.value });
          if (key === 'uri' || key === 'host') setConsent(false);
        }}
      />
    </label>
  );

  return (
    <form className="flex flex-col gap-3 p-4" onSubmit={(e) => void submit(e)}>
      <h1 className="text-base font-semibold text-primary">Pair with your tillr daemon</h1>
      {/* The URI carries the token, so it is masked like the token itself. */}
      {field('uri', 'Pairing URI', 'password')}
      <p className="text-center text-xs text-dim">or</p>
      {field('host', 'Host', 'text', '100.x.y.z or https://host')}
      {field('port', 'Port', 'text', isHttpsInput(form.host) ? '443' : '7890')}
      {field('token', 'Token', 'password')}
      {needsConsent && (
        <div className="flex flex-col gap-2 text-xs text-body">
          <p className="dot before:bg-warning">
            Unencrypted connection: anyone on this network could read your token and chats. Use it only on a
            network you trust, or connect over HTTPS.
          </p>
          <label className="flex items-center gap-2">
            <input type="checkbox" checked={consent} onChange={(e) => setConsent(e.target.checked)} />
            Connect anyway
          </label>
        </div>
      )}
      {error && <p role="alert" className="text-xs text-danger">{error}</p>}
      <button type="submit" className="btn-primary" disabled={busy || (needsConsent && !consent)}>
        {busy ? 'Connecting…' : 'Connect'}
      </button>
    </form>
  );
}
