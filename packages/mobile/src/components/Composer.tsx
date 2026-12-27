import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { ImageAttachment } from '@tillr/shared';
import { ArrowUp, Clock, Mic, Plus, Square, X, Zap } from 'lucide-react';
import { SendOptionsMenu } from './SendOptionsMenu';
import { slashQuery, type SlashEntry } from '../slashCommands';
import { insertTranscript } from '../voice/insertTranscript';
import { useVoiceDictation, type VoiceApi } from '../voice/useVoiceDictation';

export interface QueuedComposerMessage {
  id: string;
  text: string;
  images?: ImageAttachment[];
}

export interface ComposerDraft {
  text: string;
  images: ImageAttachment[];
}

// 44px tap targets.
const ROUND_BUTTON =
  'shrink-0 w-11 h-11 rounded-full flex items-center justify-center disabled:opacity-40 transition-colors';
const GHOST_BUTTON = `${ROUND_BUTTON} text-zinc-400 hover:text-zinc-100 hover:bg-white/[0.06]`;

interface ComposerProps {
  /** Enables voice dictation. */
  voiceApi?: VoiceApi;
  /** Draft to start with, e.g. carried over when the chat is reopened. */
  initialDraft?: ComposerDraft;
  /** Reports every change of the unsent draft. */
  onDraftChange?: (draft: ComposerDraft) => void;
  running: boolean;
  disabled?: boolean;
  /** Disables sending/queueing while still allowing typing and attachments. */
  sendDisabled?: boolean;
  queuedMessages?: QueuedComposerMessage[];
  draftInsert?: { text: string; seq: number } | null;
  onSend: (text: string, images?: ImageAttachment[]) => void;
  /** "Stop & send": interrupts the turn. Resolves false to get the draft back. */
  onInterruptSend?: (text: string, images?: ImageAttachment[]) => Promise<boolean>;
  /** "Send now": parallel agent. Resolves false to get the draft back. */
  onSendSide?: (text: string, images?: ImageAttachment[]) => Promise<boolean>;
  onQueuedSendSide?: (id: string) => void;
  onQueuedInterruptSend?: (id: string) => void;
  /** Content to put back into the draft after a failed send. */
  restoreDraft?: (ComposerDraft & { seq: number }) | null;
  onRemoveQueued?: (id: string) => void;
  onStop: () => void;
  /** Optional controls rendered inside the card, below the input row. */
  footer?: ReactNode;
  /** Opens the schedule form pre-populated with the current draft text. */
  onSchedule?: (draft: string) => void;
  /** Inline action chip shown when the active agent's quota is depleted. */
  quotaDepletedAction?: { label: string; onClick: (draft: string) => void } | null;
  /** Increment to clear the composer input and focus it (e.g. on /new in NewChatPage). */
  resetSeq?: number;
  /** Returns slash-command suggestions for the text after the leading `/`. */
  getSlashEntries?: (query: string) => SlashEntry[];
  /** Runs a selected slash entry; the composer clears its draft for tillr and send entries. */
  onSlashSelect?: (entry: SlashEntry) => void;
  /** Return false to ignore an entry (the draft is then left untouched). */
  canRunSlash?: (entry: SlashEntry) => boolean;
}

async function fileToAttachment(file: File): Promise<ImageAttachment> {
  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });

  // Resize large mobile photos client-side to keep Tailscale uploads snappy
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = reject;
      el.src = dataUrl;
    });
    const maxDim = 1600;
    if (img.width > maxDim || img.height > maxDim) {
      const scale = maxDim / Math.max(img.width, img.height);
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(img.width * scale);
      canvas.height = Math.round(img.height * scale);
      const ctx = canvas.getContext('2d');
      if (ctx) {
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        const compressed = canvas.toDataURL('image/jpeg', 0.85);
        const base64 = compressed.split(',')[1] ?? '';
        return { name: file.name || 'photo.jpg', mimeType: 'image/jpeg', dataBase64: base64 };
      }
    }
  } catch {
    // Fall back to original file bytes if canvas resize unavailable (e.g. jsdom).
  }

  const base64 = dataUrl.split(',')[1] ?? '';
  return {
    name: file.name || 'image.png',
    mimeType: file.type || 'image/jpeg',
    dataBase64: base64,
  };
}

export function Composer({
  voiceApi,
  running,
  disabled,
  sendDisabled = false,
  queuedMessages = [],
  draftInsert = null,
  initialDraft,
  onDraftChange,
  onSend,
  onInterruptSend,
  onSendSide,
  onQueuedSendSide,
  onQueuedInterruptSend,
  restoreDraft = null,
  onRemoveQueued,
  onStop,
  footer,
  onSchedule,
  quotaDepletedAction,
  resetSeq = 0,
  getSlashEntries,
  onSlashSelect,
  canRunSlash,
}: ComposerProps) {
  const [text, setText] = useState(initialDraft?.text ?? '');
  const [images, setImages] = useState<ImageAttachment[]>(initialDraft?.images ?? []);
  const onDraftChangeRef = useRef(onDraftChange);
  onDraftChangeRef.current = onDraftChange;
  useEffect(() => {
    onDraftChangeRef.current?.({ text, images });
  }, [text, images]);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [slashIndex, setSlashIndex] = useState(0);
  const [slashNavigated, setSlashNavigated] = useState(false);
  const [dismissedText, setDismissedText] = useState<string | null>(null);
  const pendingFocusRef = useRef(false);
  const textRef = useRef(text);
  textRef.current = text;
  const imagesRef = useRef(images);
  imagesRef.current = images;
  const disabledRef = useRef(disabled);
  disabledRef.current = disabled;
  const sendDisabledRef = useRef(sendDisabled);
  sendDisabledRef.current = sendDisabled;
  const onSendRef = useRef(onSend);
  onSendRef.current = onSend;

  useEffect(() => {
    if (!draftInsert || !draftInsert.text) return;
    pendingFocusRef.current = true;
    const prev = textRef.current;
    const next = !prev
      ? draftInsert.text
      : prev.startsWith(draftInsert.text)
        ? prev
        : `${draftInsert.text}${prev}`;
    // An inserted command (e.g. /compact) should not reopen the slash popup.
    setDismissedText(next);
    setText(next);
  }, [draftInsert]);

  const restore = (lostText: string, lostImages: ImageAttachment[]) => {
    pendingFocusRef.current = true;
    // Never overwrite what was typed in the meantime.
    setText((prev) => [lostText, prev].filter(Boolean).join('\n'));
    setImages((prev) => [...lostImages, ...prev].slice(0, 4));
  };

  useEffect(() => {
    if (restoreDraft) restore(restoreDraft.text, restoreDraft.images);
  }, [restoreDraft]);

  const caretRef = useRef<number | null>(null);
  const textareaUsedRef = useRef(false);
  const clearDraftText = () => {
    setText('');
    if (textareaRef.current) textareaRef.current.style.height = 'auto';
  };

  const clearDraft = () => {
    setText('');
    setImages([]);
    if (textareaRef.current) {
      textareaRef.current.style.height = 'auto';
    }
  };

  const voice = useVoiceDictation(voiceApi, (transcript, meta) => {
    const trimmed = transcript.trim();
    if (
      meta.autoSend === true &&
      meta.stopReason === 'manual' &&
      trimmed.length > 0 &&
      textRef.current.trim().length === 0 &&
      imagesRef.current.length === 0 &&
      !disabledRef.current &&
      !sendDisabledRef.current
    ) {
      // Bypass voice.justEnded() because the user intentionally confirmed send on stop.
      onSendRef.current(trimmed, undefined);
      if (textRef.current.length > 0) clearDraft();
      return;
    }
    const value = textRef.current;
    const el = textareaRef.current;
    // A never focused textarea reports the caret at 0: append instead.
    const start = el && textareaUsedRef.current ? el.selectionStart : value.length;
    const end = el && textareaUsedRef.current ? el.selectionEnd : value.length;
    const next = insertTranscript(value, start, end, transcript);
    caretRef.current = next.caret;
    setDismissedText(next.text);
    setText(next.text);
  });
  const voiceBusy = voice.phase !== 'idle';
  const willAutoSend =
    voice.autoSend && text.trim().length === 0 && images.length === 0 && !disabled && !sendDisabled;

  useEffect(() => {
    const caret = caretRef.current;
    const el = textareaRef.current;
    if (caret === null || voiceBusy || !el) return;
    caretRef.current = null;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
    el.focus();
    el.setSelectionRange(caret, caret);
  }, [text, voiceBusy]);

  useEffect(() => {
    if (resetSeq === 0) return;
    voice.cancel();
    setText('');
    setImages([]);
    const el = textareaRef.current;
    if (el) {
      el.style.height = 'auto';
      el.focus();
    }
  }, [resetSeq]);

  useEffect(() => {
    if (!pendingFocusRef.current) return;
    pendingFocusRef.current = false;
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  }, [text]);

  const query = getSlashEntries ? slashQuery(text) : null;
  const slashEntries =
    query !== null && !voiceBusy && dismissedText !== text && getSlashEntries ? getSlashEntries(query) : [];
  const slashOpen = slashEntries.length > 0;
  const activeSlash = Math.min(slashIndex, Math.max(slashEntries.length - 1, 0));

  const resizeTextarea = () => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
  };

  const completeSlash = (entry: SlashEntry) => {
    pendingFocusRef.current = true;
    setText(entry.kind === 'agent' ? entry.command : `/${entry.id}`);
  };

  const runSlash = (entry: SlashEntry) => {
    if (canRunSlash && !canRunSlash(entry)) return;
    setSlashIndex(0);
    setSlashNavigated(false);
    if (entry.kind === 'agent' && entry.mode === 'insert') {
      pendingFocusRef.current = true;
      setText(entry.command);
      return;
    }
    clearDraftText();
    onSlashSelect?.(entry);
  };

  const canSend =
    (text.trim().length > 0 || images.length > 0) && !disabled && !sendDisabled && !voiceBusy;

  const submit = () => {
    if (!canSend || voice.justEnded()) return;
    onSend(text.trim(), images.length > 0 ? images : undefined);
    clearDraft();
  };

  const submitVia = (send: ComposerProps['onSendSide']) => {
    if (!send || !canSend || voice.justEnded()) return;
    const sentText = text.trim();
    const sentImages = images;
    clearDraft();
    void send(sentText, sentImages.length > 0 ? sentImages : undefined).then((ok) => {
      if (!ok) restore(sentText, sentImages);
    });
  };

  const handleInput = (value: string) => {
    setText(value);
    setSlashIndex(0);
    setSlashNavigated(false);
    resizeTextarea();
  };

  const handleFiles = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    const picked = await Promise.all(Array.from(fileList).slice(0, 4).map(fileToAttachment));
    setImages((prev) => [...prev, ...picked].slice(0, 4));
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  return (
    <div className="bg-[#0a0a0b]/95 backdrop-blur-md px-3 pt-1 pb-3 safe-bottom space-y-2">
      {queuedMessages.length > 0 && (
        <div className="rounded-[24px] bg-[#141417] border border-white/[0.08] px-3.5 py-2 space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-semibold text-amber-300">
              Queued ({queuedMessages.length})
            </span>
          </div>
          <div className="space-y-1">
            {queuedMessages.map((q, idx) => (
              <div key={q.id} className="flex items-center justify-between gap-2 text-xs text-zinc-300">
                <span className="min-w-0 truncate">
                  {idx + 1}. {q.text || `[${q.images?.length ?? 0} image(s)]`}
                </span>
                <div className="flex items-center gap-1 shrink-0 ml-auto">
                {onQueuedSendSide && (
                  <button
                    type="button"
                    disabled={q.id.startsWith('pending-')}
                    onClick={() => onQueuedSendSide(q.id)}
                    className="h-8 inline-flex items-center gap-1 rounded-full bg-zinc-200/15 border border-white/[0.2] px-2.5 text-[11px] font-semibold text-zinc-200 whitespace-nowrap active:scale-95 disabled:opacity-50 transition-all"
                  >
                    <Zap aria-hidden="true" className="w-3 h-3" />
                    Send now
                  </button>
                )}
                {onQueuedInterruptSend && (
                  <SendOptionsMenu
                    compact
                    disabled={q.id.startsWith('pending-')}
                    onStopAndSend={() => onQueuedInterruptSend(q.id)}
                  />
                )}
                {onRemoveQueued && (
                  <button
                    type="button"
                    aria-label="Remove queued message"
                    onClick={() => onRemoveQueued(q.id)}
                    className="w-8 h-8 rounded-full flex items-center justify-center text-zinc-500 hover:text-red-400 hover:bg-white/[0.06] shrink-0"
                  >
                    <X className="w-3 h-3" />
                  </button>
                )}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {images.length > 0 && (
        <div className="flex items-center gap-2 overflow-x-auto pb-1">
          {images.map((img, idx) => (
            <div
              key={`${img.name}-${idx}`}
              className="relative w-16 h-16 rounded-[20px] overflow-hidden border border-white/10 shrink-0 bg-[#17171a]"
            >
              <img
                src={`data:${img.mimeType};base64,${img.dataBase64}`}
                alt={img.name}
                className="w-full h-full object-cover"
              />
              <button
                type="button"
                aria-label="Remove image"
                onClick={() => setImages((prev) => prev.filter((_, i) => i !== idx))}
                className="absolute top-1 right-1 w-5 h-5 rounded-full bg-black/75 text-white flex items-center justify-center"
              >
                <X className="w-3 h-3" />
              </button>
            </div>
          ))}
        </div>
      )}

      {slashOpen && (
        <div
          role="listbox"
          aria-label="Slash commands"
          className="max-h-56 overflow-y-auto rounded-[20px] bg-[#141417] border border-white/[0.08] py-1 shadow-lg shadow-black/40"
        >
          {slashEntries.map((entry, idx) => (
            <button
              key={`${entry.kind}:${entry.id}`}
              type="button"
              role="option"
              aria-selected={idx === activeSlash}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => runSlash(entry)}
              className={`w-full flex items-baseline gap-2 px-3.5 py-2 text-left ${
                idx === activeSlash ? 'bg-white/[0.08]' : 'hover:bg-white/[0.04]'
              }`}
            >
              <span className="font-mono text-sm font-semibold text-emerald-300 shrink-0">
                {entry.label}
              </span>
              <span className="min-w-0 truncate text-xs text-zinc-400">{entry.description}</span>
            </button>
          ))}
        </div>
      )}

      <div className="rounded-[29px] bg-[#17171a] border border-white/[0.08] focus-within:border-white/[0.2] p-2 shadow-lg shadow-black/30 transition-colors">
        <div className="flex items-center gap-0.5">
          <input
            ref={fileInputRef}
            type="file"
            accept="image/*"
            multiple
            onChange={(e) => handleFiles(e.target.files)}
            className="hidden"
          />
          {voice.phase === 'starting' || voice.phase === 'recording' ? (
            <button
              type="button"
              onClick={voice.cancel}
              aria-label="Cancel recording"
              className={GHOST_BUTTON}
            >
              <X className="w-5 h-5" />
            </button>
          ) : (
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              disabled={disabled}
              aria-label="Attach image"
              title="Attach image"
              className={GHOST_BUTTON}
            >
              <Plus className="w-5 h-5" />
            </button>
          )}

          {voiceBusy && (
            <div className="flex-1 min-w-0 flex items-center gap-2 px-1 text-[15px] text-zinc-300">
              {voice.phase === 'recording' ? (
                <>
                  <span aria-hidden="true" className="w-2.5 h-2.5 shrink-0 rounded-full bg-red-500 animate-pulse" />
                  <span aria-label="Recording time" className="shrink-0 tabular-nums">
                    {Math.floor(voice.elapsed / 60)}:{String(voice.elapsed % 60).padStart(2, '0')}
                  </span>
                  <span aria-hidden="true" className="flex-1 min-w-0 h-6 flex items-center gap-[3px] overflow-hidden">
                    {voice.levels.map((level, i) => (
                      <span
                        key={i}
                        className="w-[3px] shrink-0 rounded-full bg-zinc-400"
                        style={{ height: `${Math.max(12, level * 100)}%` }}
                      />
                    ))}
                  </span>
                </>
              ) : (
                <span className="truncate">{voice.phase === 'starting' ? 'Starting...' : 'Transcribing...'}</span>
              )}
            </div>
          )}

          <textarea
            ref={textareaRef}
            onFocus={() => {
              textareaUsedRef.current = true;
            }}
            rows={1}
            value={text}
            onChange={(e) => handleInput(e.target.value)}
            enterKeyHint={slashOpen ? 'go' : 'enter'}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return;
              if (slashOpen) {
                const entry = slashEntries[activeSlash];
                if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                  e.preventDefault();
                  const n = slashEntries.length;
                  setSlashIndex((activeSlash + (e.key === 'ArrowDown' ? 1 : n - 1)) % n);
                  setSlashNavigated(true);
                  return;
                }
                if (
                  e.key === 'Enter' &&
                  !e.shiftKey &&
                  !e.ctrlKey &&
                  !e.metaKey &&
                  (slashNavigated || entry.id.toLowerCase().startsWith((query ?? '').toLowerCase()))
                ) {
                  // Only a prefix match (or an explicit selection) runs; otherwise Enter behaves normally.
                  e.preventDefault();
                  runSlash(entry);
                  return;
                }
                if (e.key === 'Tab') {
                  e.preventDefault();
                  completeSlash(entry);
                  return;
                }
                if (e.key === 'Escape') {
                  e.preventDefault();
                  setDismissedText(text);
                  return;
                }
              }
              if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                e.preventDefault();
                if (running) {
                  const first = queuedMessages[0];
                  if (canSend) submitVia(onSendSide);
                  else if (first && !first.id.startsWith('pending-')) onQueuedSendSide?.(first.id);
                } else {
                  submit();
                }
              }
            }}
            placeholder={running ? 'Queue message...' : 'Message agent...'}
            // Hidden rather than unmounted, so the caret and selection survive dictation.
            className={`${voiceBusy ? 'hidden' : ''} flex-1 min-w-0 bg-transparent resize-none text-[15px] leading-snug text-[#f4f4f5] placeholder:text-zinc-500 placeholder:whitespace-nowrap placeholder:overflow-hidden placeholder:text-ellipsis max-[340px]:placeholder:text-xs focus:outline-none max-h-40 py-2`}
          />

          {!voiceBusy && voiceApi && (
            <button
              type="button"
              onClick={() => void voice.start()}
              disabled={disabled}
              aria-label="Dictate message"
              title="Dictate message"
              className={GHOST_BUTTON}
            >
              <Mic className="w-5 h-5" />
            </button>
          )}

          {!voiceBusy && onSchedule && (
            <button
              type="button"
              onClick={() => onSchedule(text.trim())}
              disabled={disabled || !text.trim()}
              aria-label="Schedule message"
              title="Schedule message"
              className={GHOST_BUTTON}
            >
              <Clock className="w-4 h-4" />
            </button>
          )}

          {voice.phase === 'transcribing' ? (
            <button
              type="button"
              onClick={() => {
                // Ignore the second tap of a double tap on the stop button.
                if (!voice.justEnded()) voice.cancel();
              }}
              aria-label="Cancel transcription"
              className={GHOST_BUTTON}
            >
              <X className="w-5 h-5" />
            </button>
          ) : voiceBusy ? (
            voice.phase === 'recording' && willAutoSend ? (
              running || (queuedMessages?.length ?? 0) > 0 ? (
                <button
                  type="button"
                  onClick={() => void voice.stop('manual')}
                  aria-label="Stop and queue"
                  title="Stop and queue"
                  className={`${ROUND_BUTTON} border border-white/[0.12] text-zinc-100 hover:bg-white/[0.06] active:scale-95`}
                >
                  <ArrowUp className="w-5 h-5 stroke-[2.25]" />
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => void voice.stop('manual')}
                  aria-label="Stop and send"
                  title="Stop and send"
                  className="shrink-0 w-11 h-11 rounded-full bg-zinc-100 hover:bg-white active:scale-95 disabled:bg-zinc-800 disabled:text-zinc-600 flex items-center justify-center text-[#0a0a0b] transition-all"
                >
                  <ArrowUp className="w-5 h-5 stroke-[2.25]" />
                </button>
              )
            ) : (
              <button
                type="button"
                onClick={() => void voice.stop('manual')}
                disabled={voice.phase !== 'recording'}
                aria-label="Stop recording"
                className={`${ROUND_BUTTON} bg-zinc-100 hover:bg-white text-[#0a0a0b] active:scale-95`}
              >
                <Square className="w-3.5 h-3.5 fill-current" />
              </button>
            )
          ) : running ? (
            <button
              type="button"
              onClick={() => {
                if (!voice.justEnded()) onStop();
              }}
              aria-label="Stop"
              className={`${ROUND_BUTTON} bg-red-500/90 hover:bg-red-500 active:scale-95 text-white`}
            >
              <Square className="w-3.5 h-3.5 fill-current" />
            </button>
          ) : (
            <button
              type="button"
              onClick={submit}
              disabled={!canSend}
              aria-label="Send"
              className="shrink-0 w-11 h-11 rounded-full bg-zinc-100 hover:bg-white active:scale-95 disabled:bg-zinc-800 disabled:text-zinc-600 flex items-center justify-center text-[#0a0a0b] transition-all"
            >
              <ArrowUp className="w-5 h-5 stroke-[2.25]" />
            </button>
          )}
        </div>
        {voiceApi && (
          <span aria-live="polite" aria-atomic="true" className="sr-only">
            {{ idle: '', starting: 'Starting', recording: 'Recording', transcribing: 'Transcribing' }[voice.phase]}
          </span>
        )}
        {voice.error && (
          <div role="alert" className="flex items-center gap-1 pl-2 pt-1 text-xs text-amber-200">
            <p className="flex-1 min-w-0 break-words">{voice.error}</p>
            <button type="button" onClick={voice.dismissError} aria-label="Dismiss" className={GHOST_BUTTON}>
              <X className="w-4 h-4" />
            </button>
          </div>
        )}
        {running && canSend && (
          <div className="flex items-center justify-end gap-1.5 pt-1.5">
            <button
              type="button"
              onClick={submit}
              aria-label="Queue message"
              className="h-10 inline-flex items-center gap-1.5 rounded-full border border-white/[0.12] px-4 text-sm font-medium text-zinc-100 hover:bg-white/[0.06] active:scale-95 transition-all"
            >
              <ArrowUp aria-hidden="true" className="w-4 h-4" />
              Queue
            </button>
            {onSendSide && (
              <button
                type="button"
                onClick={() => submitVia(onSendSide)}
                title="Run in a parallel agent without stopping the current turn"
                className="h-10 inline-flex items-center gap-1.5 rounded-full bg-zinc-100 hover:bg-white px-4 text-sm font-semibold text-[#0a0a0b] whitespace-nowrap active:scale-95 transition-all"
              >
                <Zap aria-hidden="true" className="w-4 h-4" />
                Send now
              </button>
            )}
            {onInterruptSend && <SendOptionsMenu onStopAndSend={() => submitVia(onInterruptSend)} />}
          </div>
        )}
        {quotaDepletedAction && (
          <div className="flex items-center px-1 pt-1.5">
            <button
              type="button"
              onClick={() => quotaDepletedAction.onClick(text.trim())}
              className="min-h-8 inline-flex items-center gap-1.5 rounded-full bg-amber-500/15 hover:bg-amber-500/25 border border-amber-500/35 px-3 py-1 text-[11px] font-medium text-amber-200 transition-colors"
            >
              <Clock className="w-3 h-3 shrink-0" />
              <span>{quotaDepletedAction.label}</span>
            </button>
          </div>
        )}
        {footer && <div className="pt-1.5">{footer}</div>}
      </div>
    </div>
  );
}
