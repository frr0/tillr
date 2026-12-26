import { useState, type FormEvent } from 'react';
import type { ClientOptions, ConnectionConfig } from '@tillr/shared/client';
import { pair, readPairingForm } from '../pairing';

export function PairingScreen({
  onPaired,
  clientOptions,
}: {
  onPaired: (config: ConnectionConfig) => void;
  clientOptions?: ClientOptions;
}) {
  const [form, setForm] = useState({ uri: '', host: '', port: '7890', token: '' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError(undefined);
    setBusy(true);
    try {
      const config = readPairingForm(form);
      await pair(config, clientOptions);
      onPaired(config);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Pairing failed');
      setBusy(false);
    }
  };

  const field = (key: keyof typeof form, label: string, type = 'text') => (
    <label className="flex flex-col gap-1 text-xs">
      {label}
      <input
        className="field"
        type={type}
        autoComplete="off"
        spellCheck={false}
        value={form[key]}
        onChange={(e) => setForm({ ...form, [key]: e.target.value })}
      />
    </label>
  );

  return (
    <form className="flex flex-col gap-3 p-4" onSubmit={(e) => void submit(e)}>
      <h1 className="text-base font-semibold">Pair with your tillr daemon</h1>
      {/* The URI carries the token, so it is masked like the token itself. */}
      {field('uri', 'Pairing URI', 'password')}
      <p className="text-center text-xs text-zinc-500">or</p>
      {field('host', 'Host')}
      {field('port', 'Port')}
      {field('token', 'Token', 'password')}
      {error && <p role="alert" className="text-xs text-red-500">{error}</p>}
      <button type="submit" className="btn-primary" disabled={busy}>
        {busy ? 'Connecting…' : 'Connect'}
      </button>
    </form>
  );
}
