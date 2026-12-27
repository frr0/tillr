import { downsample, encodeWav, TARGET_SAMPLE_RATE } from './wav';

const MIN_DURATION_SEC = 0.5;
const SILENCE_PEAK = 0.01;

/** A failure whose message can be shown to the user as is. */
export class VoiceError extends Error {}

export interface Recorder {
  /** Releases the microphone and returns the captured audio as a 16 kHz WAV. */
  stop(): ArrayBuffer;
  cancel(): void;
}

interface RecorderOptions {
  maxDurationSec: number;
  signal: AbortSignal;
  /** Level is 0..1. */
  onProgress: (elapsedSec: number, level: number) => void;
  onMaxDuration: () => void;
}

function describeMicError(err: unknown): string {
  const name = (err as { name?: string } | null)?.name;
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    return 'Microphone permission denied. Allow it in Android Settings > Apps > tillr > Permissions.';
  }
  if (name === 'NotFoundError' || name === 'OverconstrainedError') return 'No microphone found.';
  if (name === 'NotReadableError') return 'The microphone is busy or unavailable.';
  return 'Could not start recording.';
}

/** Resolves null when `signal` aborts while waiting for the microphone. */
export async function startRecorder({
  maxDurationSec,
  signal,
  onProgress,
  onMaxDuration,
}: RecorderOptions): Promise<Recorder | null> {
  if (!navigator.mediaDevices?.getUserMedia || typeof AudioContext === 'undefined') {
    throw new VoiceError('Recording is not supported on this device.');
  }
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
    });
  } catch (err) {
    throw new VoiceError(describeMicError(err));
  }
  const stopTracks = () => stream.getTracks().forEach((t) => t.stop());
  if (signal.aborted) {
    stopTracks();
    return null;
  }

  let context: AudioContext | undefined;
  try {
    context = new AudioContext();
    const ctx = context;
    const source = ctx.createMediaStreamSource(stream);
    // ScriptProcessor instead of an AudioWorklet: no separate module to load in the WebView.
    const processor = ctx.createScriptProcessor(4096, 1, 1);
    const chunks: Float32Array[] = [];
    const maxSamples = Math.floor(maxDurationSec * ctx.sampleRate);
    let length = 0;
    let released = false;

    const release = () => {
      if (released) return;
      released = true;
      processor.onaudioprocess = null;
      source.disconnect();
      processor.disconnect();
      stopTracks();
      void ctx.close().catch(() => {});
    };

    processor.onaudioprocess = (event) => {
      if (released || length >= maxSamples) return;
      const chunk = event.inputBuffer.getChannelData(0).slice(0, maxSamples - length);
      chunks.push(chunk);
      length += chunk.length;
      let squares = 0;
      for (const s of chunk) squares += s * s;
      onProgress(length / ctx.sampleRate, Math.min(1, Math.sqrt(squares / chunk.length) * 5));
      if (length >= maxSamples) onMaxDuration();
    };
    source.connect(processor);
    processor.connect(ctx.destination);
    if (ctx.state === 'suspended') void ctx.resume().catch(() => {});

    return {
      cancel: release,
      stop() {
        release();
        const pcm = new Float32Array(length);
        let offset = 0;
        for (const chunk of chunks) {
          pcm.set(chunk, offset);
          offset += chunk.length;
        }
        if (length < ctx.sampleRate * MIN_DURATION_SEC) {
          throw new VoiceError('Recording too short. Speak a little longer.');
        }
        if (!pcm.some((s) => Math.abs(s) >= SILENCE_PEAK)) {
          throw new VoiceError('No speech detected. Check the microphone and try again.');
        }
        return encodeWav(downsample(pcm, ctx.sampleRate, TARGET_SAMPLE_RATE));
      },
    };
  } catch {
    stopTracks();
    void context?.close().catch(() => {});
    throw new VoiceError('Could not start recording.');
  }
}
