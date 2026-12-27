import { useEffect, useRef, useState } from 'react';
import { App as CapacitorApp } from '@capacitor/app';
import type { TranscriptionState } from '@tillr/shared';
import type { TillrClient } from '../api/client';
import { startRecorder, VoiceError, type Recorder } from './recorder';

export type VoiceApi = Pick<TillrClient, 'getTranscription' | 'transcribe'>;

/** `starting` covers the daemon check and the Android permission dialog. */
export type VoicePhase = 'idle' | 'starting' | 'recording' | 'transcribing';

const LEVEL_BARS = 16;

const NOT_READY: Record<Exclude<TranscriptionState, 'ready'>, string> = {
  not_installed: 'Voice dictation is not installed. Download it in Settings > Voice dictation.',
  downloading: 'Voice dictation is still downloading. See Settings > Voice dictation.',
  failed: 'The voice dictation download failed. Retry it in Settings > Voice dictation.',
  unsupported: 'Voice dictation is not supported on this PC. See Settings > Voice dictation.',
};

function describeError(err: unknown): string {
  if ((err as { status?: number }).status === 404) {
    return 'Update the tillr daemon on your PC to use voice dictation.';
  }
  return (err as Error).message || 'Voice dictation failed.';
}

export type DictationStopReason = 'manual' | 'maxDuration';

export interface DictationMeta {
  autoSend: boolean;
  stopReason: DictationStopReason;
}

interface Run {
  abort: AbortController;
  recorder: Recorder | null;
  autoSend: boolean;
}

export function useVoiceDictation(
  api: VoiceApi | undefined,
  onText: (text: string, meta: DictationMeta) => void,
) {
  const [phase, setPhase] = useState<VoicePhase>('idle');
  const [elapsed, setElapsed] = useState(0);
  const [levels, setLevels] = useState<number[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [autoSend, setAutoSend] = useState(false);
  const phaseRef = useRef<VoicePhase>('idle');
  const runRef = useRef<Run | null>(null);
  const endedAtRef = useRef(0);
  const onTextRef = useRef(onText);
  onTextRef.current = onText;

  const enter = (next: VoicePhase) => {
    phaseRef.current = next;
    setPhase(next);
  };

  const finish = (message: string | null = null) => {
    runRef.current = null;
    endedAtRef.current = Date.now();
    setAutoSend(false);
    setError(message);
    enter('idle');
  };

  const cancel = () => {
    const run = runRef.current;
    if (!run) return;
    run.abort.abort();
    run.recorder?.cancel();
    finish();
  };

  const stop = async (reason: DictationStopReason = 'manual') => {
    const run = runRef.current;
    if (!run?.recorder || !api || phaseRef.current !== 'recording') return;
    endedAtRef.current = Date.now();
    enter('transcribing');
    try {
      const wav = run.recorder.stop();
      const { text } = await api.transcribe(wav, run.abort.signal);
      if (runRef.current !== run) return;
      if (!text.trim()) throw new VoiceError('No speech detected.');
      onTextRef.current(text.trim(), { autoSend: run.autoSend, stopReason: reason });
      finish();
    } catch (err) {
      if (runRef.current === run) finish(describeError(err));
    }
  };

  const start = async () => {
    if (!api || runRef.current) return;
    const run: Run = { abort: new AbortController(), recorder: null, autoSend: false };
    runRef.current = run;
    setError(null);
    setElapsed(0);
    setLevels([]);
    setAutoSend(false);
    enter('starting');
    try {
      const info = await api.getTranscription();
      if (runRef.current !== run) return;
      if (info.state !== 'ready') throw new VoiceError(NOT_READY[info.state]);
      run.autoSend = info.autoSend === true;
      setAutoSend(run.autoSend);
      const recorder = await startRecorder({
        maxDurationSec: info.maxDurationSec,
        signal: run.abort.signal,
        onProgress: (sec, level) => {
          if (runRef.current !== run) return;
          setElapsed(Math.floor(sec));
          setLevels((prev) => [...prev.slice(1 - LEVEL_BARS), level]);
        },
        // Deferred: the callback runs inside audio processing.
        onMaxDuration: () => queueMicrotask(() => runRef.current === run && void stopRef.current('maxDuration')),
      });
      if (!recorder) return;
      if (runRef.current !== run) return recorder.cancel();
      run.recorder = recorder;
      enter('recording');
      // The app may have been backgrounded while we were still starting.
      if (document.visibilityState === 'hidden') cancel();
    } catch (err) {
      if (runRef.current === run) finish(describeError(err));
    }
  };

  const stopRef = useRef(stop);
  stopRef.current = stop;
  const cancelRef = useRef(cancel);
  cancelRef.current = cancel;

  useEffect(() => {
    // Not while starting: the Android permission dialog itself pauses the app.
    const onBackground = () => {
      if (phaseRef.current === 'recording') cancelRef.current();
    };
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') onBackground();
    };
    document.addEventListener('visibilitychange', onVisibility);
    let disposed = false;
    let handle: { remove: () => Promise<void> } | undefined;
    Promise.resolve(
      CapacitorApp.addListener('appStateChange', ({ isActive }) => {
        if (!isActive) onBackground();
      }),
    )
      .then((h) => {
        if (disposed) void h?.remove();
        else handle = h;
      })
      .catch(() => {});
    return () => {
      disposed = true;
      void handle?.remove();
      document.removeEventListener('visibilitychange', onVisibility);
      cancelRef.current();
    };
  }, []);

  return {
    phase,
    elapsed,
    levels,
    error,
    autoSend,
    /** True just after recording or transcribing, to swallow double taps landing on another button. */
    justEnded: () => Date.now() - endedAtRef.current < 400,
    start,
    stop,
    cancel,
    dismissError: () => setError(null),
  };
}
