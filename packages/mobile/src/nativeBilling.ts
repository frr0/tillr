import { useEffect, useRef, useState } from 'react';
import type {
  AgentType,
  NativeBillingMode,
  NativeConfigInfo,
  ProviderKeysResponse,
} from '@shellgui/shared';

export const NATIVE_NO_KEY_WARNING = 'No API key — add it in Settings › Models';

export function nativeBillingLabel(mode: NativeBillingMode | undefined): string {
  return mode === 'local' ? 'Local' : 'API key';
}

export interface NativeBillingOptions {
  agent: AgentType;
  onGetNativeConfig?: () => Promise<NativeConfigInfo>;
  onGetProviderKeys?: () => Promise<ProviderKeysResponse>;
}

export interface NativeBillingState {
  billingMode: NativeBillingMode;
  selectBillingMode: (mode: NativeBillingMode) => void;
  config: NativeConfigInfo | null;
  keyConfigured: boolean | null;
  /** True when api-key mode is selected but the daemon reports no native key. */
  blocked: boolean;
}

/**
 * Loads the daemon's default native billing mode and provider-key status for the new-chat UI.
 * Optional callbacks keep legacy/standalone renderings (e.g. tests) working unchanged.
 */
export function useNativeBilling({
  agent,
  onGetNativeConfig,
  onGetProviderKeys,
}: NativeBillingOptions): NativeBillingState {
  const [billingMode, setBillingMode] = useState<NativeBillingMode>('api-key');
  const [config, setConfig] = useState<NativeConfigInfo | null>(null);
  const [keyConfigured, setKeyConfigured] = useState<boolean | null>(null);
  const touchedRef = useRef(false);
  const configRequestedRef = useRef(false);
  const getConfigRef = useRef(onGetNativeConfig);
  const getKeysRef = useRef(onGetProviderKeys);
  getConfigRef.current = onGetNativeConfig;
  getKeysRef.current = onGetProviderKeys;

  useEffect(() => {
    if (agent !== 'native') return;
    let cancelled = false;

    if (!configRequestedRef.current && getConfigRef.current) {
      configRequestedRef.current = true;
      getConfigRef.current()
        .then((cfg) => {
          if (cancelled) return;
          setConfig(cfg);
          if (!touchedRef.current) setBillingMode(cfg.billingMode);
        })
        .catch(() => {
          configRequestedRef.current = false;
        });
    }

    const getKeys = getKeysRef.current;
    if (getKeys) {
      setKeyConfigured(null);
      getKeys()
        .then((res) => {
          if (cancelled) return;
          const info = res.keys?.find((key) => key.agent === 'native');
          setKeyConfigured(
            info && typeof info.configured === 'boolean' ? info.configured : null,
          );
        })
        .catch(() => {
          if (!cancelled) setKeyConfigured(null);
        });
    } else {
      setKeyConfigured(null);
    }

    return () => {
      cancelled = true;
    };
  }, [agent]);

  return {
    billingMode,
    selectBillingMode: (mode) => {
      touchedRef.current = true;
      setBillingMode(mode);
    },
    config,
    keyConfigured,
    blocked: agent === 'native' && billingMode === 'api-key' && keyConfigured === false,
  };
}
