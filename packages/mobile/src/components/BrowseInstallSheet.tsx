import type { ReactNode } from 'react';
import type { BrowseKind, BrowsePreview } from '@tillr/shared';
import { BottomSheet } from './BottomSheet';
import { isHttps, KIND_NOUN, openHttps, PRIMARY_BUTTON, SECONDARY_BUTTON } from './browseShared';

const WRAP = 'min-w-0 [overflow-wrap:anywhere]';

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section aria-label={title} className="min-w-0 space-y-1">
      <h3 className="text-[11px] font-semibold uppercase tracking-wide text-zinc-500">{title}</h3>
      {children}
    </section>
  );
}

function PreviewDetails({ preview }: { preview: BrowsePreview }) {
  const { source, files, commands, variables, warnings } = preview;
  const total = files.reduce((sum, f) => sum + f.size, 0);
  return (
    <div className="space-y-4 text-xs text-zinc-300">
      <p className={`text-sm font-semibold text-[#f4f4f5] ${WRAP}`}>{preview.name}</p>
      {preview.summary && <p className={`text-zinc-400 ${WRAP}`}>{preview.summary}</p>}
      {preview.blocked && (
        <p role="alert" className={`rounded-md border border-red-400/30 bg-red-400/10 p-3 text-red-300 ${WRAP}`}>
          {preview.blocked}
        </p>
      )}
      {warnings.length > 0 && (
        <ul aria-label="Warnings" className="space-y-1 rounded-md border border-amber-300/30 bg-amber-300/10 p-3">
          {warnings.map((w, i) => (
            <li key={i} className={`text-amber-200 ${WRAP}`}>
              {w}
            </li>
          ))}
        </ul>
      )}
      {preview.kind === 'skill' && (
        <p className="font-medium text-amber-300">
          Skills are instructions your agents will follow. Install only what you trust.
        </p>
      )}
      <Section title="Source">
        {source.repo && <p className={WRAP}>Repository: {source.repo}</p>}
        {source.commit && <p className={WRAP}>Commit: {source.commit.slice(0, 7)}</p>}
        {source.path && <p className={WRAP}>Path: {source.path}</p>}
        {isHttps(source.url) ? (
          <button type="button" onClick={() => openHttps(source.url)} className={`text-left underline ${SECONDARY_BUTTON}`}>
            View source
          </button>
        ) : (
          <p className={`text-zinc-500 ${WRAP}`}>{source.url}</p>
        )}
      </Section>
      {preview.destination && (
        <Section title="Destination">
          <p className={`font-mono ${WRAP}`}>{preview.destination}</p>
        </Section>
      )}
      <Section title="Commands">
        {commands.length === 0 ? (
          <p>Nothing runs by itself</p>
        ) : (
          commands.map((c, i) => (
            <pre key={i} className={`whitespace-pre-wrap rounded-md bg-[#0a0a0b] p-2 font-mono ${WRAP}`}>
              {c}
            </pre>
          ))
        )}
      </Section>
      <Section title="Files">
        <p>
          {files.length} {files.length === 1 ? 'file' : 'files'}, {formatSize(total)}
        </p>
        {files.length > 0 && (
          <ul tabIndex={0} aria-label="File list" className="max-h-40 overflow-y-auto rounded-md bg-[#0a0a0b] p-2">
            {files.map((f) => (
              <li key={f.path} className="flex items-start gap-2 py-0.5">
                <span className={`flex-1 font-mono ${WRAP}`}>{f.path}</span>
                {f.executable && <span className="shrink-0 text-amber-300">executable</span>}
                <span className="shrink-0 text-zinc-500">{formatSize(f.size)}</span>
              </li>
            ))}
          </ul>
        )}
      </Section>
      <Section title="Variables">
        {variables.length === 0 ? (
          <p>None found</p>
        ) : (
          <ul className="space-y-1">
            {variables.map((v) => (
              <li key={v.name} className={WRAP}>
                <span className="font-mono text-[#f4f4f5]">{v.name}</span>
                {v.required && <span className="ml-2 text-amber-300">required</span>}
                {v.secret && <span className="ml-2 text-amber-300">secret</span>}
                {v.description && <p className="text-zinc-400">{v.description}</p>}
              </li>
            ))}
          </ul>
        )}
      </Section>
    </div>
  );
}

/** Confirmation panel: the only place an install can be started from. */
export function BrowseInstallSheet({
  kind,
  itemUrl,
  preview,
  error,
  previewing,
  installing,
  onCancel,
  onInstall,
  onRetry,
}: {
  kind: BrowseKind;
  itemUrl: string;
  preview?: BrowsePreview;
  error?: string;
  previewing: boolean;
  installing: boolean;
  onCancel: () => void;
  onInstall: (previewId: string) => void;
  onRetry: () => void;
}) {
  const previewId = preview && !preview.blocked ? preview.previewId : undefined;
  return (
    <BottomSheet
      open
      onClose={onCancel}
      title={`Install ${KIND_NOUN[kind]}`}
      footer={
        <div className="flex flex-wrap justify-end gap-2">
          <button type="button" onClick={onCancel} disabled={installing} className={SECONDARY_BUTTON}>
            Cancel
          </button>
          {preview && !previewId && isHttps(itemUrl) && (
            <button type="button" onClick={() => openHttps(itemUrl)} className={SECONDARY_BUTTON}>
              Open repo
            </button>
          )}
          {error && (
            <button type="button" onClick={onRetry} aria-disabled={previewing} className={PRIMARY_BUTTON}>
              {previewing ? 'Loading preview…' : 'Preview again'}
            </button>
          )}
          {previewId && (
            <button type="button" onClick={() => onInstall(previewId)} disabled={installing} className={PRIMARY_BUTTON}>
              {installing ? 'Installing…' : 'Install'}
            </button>
          )}
        </div>
      }
    >
      {error && (
        <p role="alert" className={`text-xs text-red-400 ${WRAP}`}>
          {error}
        </p>
      )}
      {preview && <PreviewDetails preview={preview} />}
      {preview && !previewId && !preview.blocked && (
        <p role="alert" className="mt-4 text-xs text-red-400">
          This item cannot be installed.
        </p>
      )}
    </BottomSheet>
  );
}
