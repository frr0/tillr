import { useEffect, useMemo, useState } from 'react';
import { TillrClient, type ClientOptions, type ConnectionConfig } from '@tillr/shared/client';
import { ChatView } from './components/ChatView';
import { PairingScreen } from './components/PairingScreen';
import { unpair } from './pairing';
import { loadConnection } from './storage';

export function App({ clientOptions }: { clientOptions?: ClientOptions }) {
  // undefined while storage is being read.
  const [config, setConfig] = useState<ConnectionConfig | null>();

  useEffect(() => {
    void loadConnection().then(setConfig);
  }, []);

  const client = useMemo(() => (config ? new TillrClient(config, clientOptions) : null), [config, clientOptions]);

  if (config === undefined) return null;
  if (!config || !client) return <PairingScreen onPaired={setConfig} clientOptions={clientOptions} />;
  return <ChatView client={client} onDisconnect={() => void unpair(config).then(() => setConfig(null))} />;
}
