import { useEffect, useRef, useState } from 'react';
import { TillrClient, type ConnectionConfig } from '../api/client';
import { useReveal } from './useReveal';

const INPUT =
  'w-full min-w-0 px-2.5 py-1.5 rounded-md bg-[#0a0a0b] border border-white/[0.1] text-xs font-mono text-[#f4f4f5] placeholder:text-zinc-500 focus:outline-none focus:border-white/[0.25] disabled:opacity-60';
const LABEL = 'block text-xs font-medium text-zinc-400 mb-1.5';

/** Creates a skill in the shared folder; the typed text is kept when the daemon refuses it. */
export function SharedSkillForm({
  config,
  onCreated,
  onClose,
}: {
  config: ConnectionConfig;
  onCreated: () => void;
  onClose: () => void;
}) {
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [instructions, setInstructions] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const aliveRef = useRef(true);
  const formRef = useRef<HTMLFormElement>(null);
  useReveal(formRef);
  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      await new TillrClient(config).createSharedSkill({
        name: name.trim(),
        description: description.trim(),
        instructions,
      });
      if (aliveRef.current) onCreated();
    } catch (e) {
      if (!aliveRef.current) return;
      setError((e as Error).message || 'Failed to create the skill');
      setSaving(false);
    }
  };

  return (
    <form
      ref={formRef}
      aria-label="Add skill"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
      className="space-y-4 rounded-xl bg-surface-card border border-white/[0.06] p-4"
    >
      <h2 className="text-sm font-semibold text-[#f4f4f5]">Add skill</h2>
      <p className="text-xs text-zinc-400">Saved in the shared folder, for every engine.</p>
      <label className="block">
        <span className={LABEL}>Name</span>
        <input
          value={name}
          onChange={(e) => setName(e.target.value)}
          required
          autoComplete="off"
          autoCapitalize="none"
          placeholder="release-notes"
          className={INPUT}
        />
      </label>
      <label className="block">
        <span className={LABEL}>Description</span>
        <input
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          required
          autoComplete="off"
          className={INPUT}
        />
      </label>
      <label className="block">
        <span className={LABEL}>Instructions</span>
        <textarea
          value={instructions}
          onChange={(e) => setInstructions(e.target.value)}
          required
          rows={6}
          className={INPUT}
        />
      </label>
      {error && (
        <p role="alert" className="text-[11px] text-red-400">
          {error}
        </p>
      )}
      <div className="flex justify-end gap-1.5">
        <button
          type="button"
          onClick={onClose}
          disabled={saving}
          className="text-[11px] px-2.5 py-1.5 rounded-md bg-white/[0.06] hover:bg-white/[0.1] text-zinc-300 disabled:opacity-50"
        >
          Cancel
        </button>
        <button
          type="submit"
          disabled={saving}
          className="text-[11px] font-medium px-2.5 py-1.5 rounded-md bg-accent/20 hover:bg-accent/30 text-accent-soft border border-accent/30 disabled:opacity-50"
        >
          Save
        </button>
      </div>
    </form>
  );
}
