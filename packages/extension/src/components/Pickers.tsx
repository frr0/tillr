import { useEffect, useState } from 'react';
import type { AgentType, ModelsResponse, NativeBillingMode, ProjectInfo } from '@tillr/shared';
import { DEFAULT_MODEL_TITLE, defaultModelDescription, visibleModels } from '@tillr/shared';
import type { TillrClient } from '@tillr/shared/client';
import { AGENTS } from '../session';
import type { NewChatChoice } from '../storage';

export function Pickers({
  client,
  online,
  choice,
  onChange,
}: {
  client: TillrClient;
  /** Everything is loaded again when the daemon comes back. */
  online: boolean;
  choice: NewChatChoice;
  /** Takes an updater: results that arrive late must build on the choice as it is by then. */
  onChange: (update: (current: NewChatChoice) => NewChatChoice) => void;
}) {
  const [models, setModels] = useState<ModelsResponse | null>(null);
  const [projects, setProjects] = useState<ProjectInfo[]>([]);
  const { agent, billingMode } = choice;

  useEffect(() => {
    if (!online) return;
    let cancelled = false;
    void Promise.all([client.health(), client.listProjects()])
      .then(([health, list]) => {
        if (cancelled) return;
        const all = [{ name: 'General', path: health.generalDir }, ...list].filter((p) => p.path);
        setProjects(all as ProjectInfo[]);
        const fallback = all[0]?.path;
        if (fallback) onChange((c) => (all.some((p) => p.path === c.cwd) ? c : { ...c, cwd: fallback }));
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [client, online]);

  useEffect(() => {
    if (!online) return;
    let cancelled = false;
    setModels(null);
    if (agent === 'native' && !billingMode) {
      void client
        .getNativeConfig()
        .then((cfg) => {
          if (cancelled) return;
          const fallback = cfg.billingMode ?? 'api-key';
          onChange((c) => (c.agent === 'native' && !c.billingMode ? { ...c, billingMode: fallback } : c));
        })
        .catch(() => {});
    } else {
      void client
        .listModels(agent, agent === 'native' ? { billingMode } : undefined)
        .then((res) => {
          if (!cancelled) setModels(res);
        })
        .catch(() => {});
    }
    return () => {
      cancelled = true;
    };
  }, [client, online, agent, billingMode]);

  return (
    <div className="flex flex-wrap gap-1 border-b border-zinc-200 p-2 dark:border-zinc-800">
      <select
        className="field min-w-0 flex-1"
        aria-label="Agent"
        value={agent}
        onChange={(e) => {
          const next = e.target.value as AgentType;
          onChange((c) => ({ agent: next, cwd: c.cwd }));
        }}
      >
        {AGENTS.map((a) => (
          <option key={a} value={a}>{a}</option>
        ))}
      </select>
      {agent === 'native' && (
        <select
          className="field min-w-0 flex-1"
          aria-label="Billing mode"
          value={billingMode ?? 'api-key'}
          onChange={(e) => {
            const next = e.target.value as NativeBillingMode;
            onChange((c) => ({ agent: c.agent, cwd: c.cwd, billingMode: next }));
          }}
        >
          <option value="api-key">API key</option>
          <option value="local">Local</option>
        </select>
      )}
      <select
        className="field min-w-0 flex-1"
        aria-label="Model"
        value={choice.model ?? ''}
        onChange={(e) => {
          const model = e.target.value || undefined;
          onChange((c) => ({ ...c, model }));
        }}
      >
        <option value="">{`${DEFAULT_MODEL_TITLE} — ${defaultModelDescription(models)}`}</option>
        {visibleModels(models, choice.model).map((m) => (
          <option key={m.value} value={m.value}>{m.label}</option>
        ))}
      </select>
      <select
        className="field min-w-0 flex-1"
        aria-label="Project"
        value={choice.cwd}
        onChange={(e) => {
          const cwd = e.target.value;
          onChange((c) => ({ ...c, cwd }));
        }}
      >
        {projects.map((p) => (
          <option key={p.path} value={p.path}>{p.name}</option>
        ))}
      </select>
    </div>
  );
}
