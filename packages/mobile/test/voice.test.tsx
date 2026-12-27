import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import type { TranscriptionInfo } from '@tillr/shared';
import { Composer } from '../src/components/Composer';
import { VoiceDictationSettingsCard } from '../src/components/VoiceDictationSettingsCard';
import type { TillrClient } from '../src/api/client';
import { insertTranscript } from '../src/voice/insertTranscript';
import { downsample, encodeWav } from '../src/voice/wav';

const appState: Array<(s: { isActive: boolean }) => void> = [];
vi.mock('@capacitor/app', () => ({
  App: {
    addListener: (_: string, cb: (s: { isActive: boolean }) => void) => {
      appState.push(cb);
      return Promise.resolve({ remove: async () => {} });
    },
  },
}));

const info = (over: Partial<TranscriptionInfo> = {}): TranscriptionInfo => ({
  state: 'ready',
  model: 'small',
  language: 'auto',
  downloadBytes: 0,
  downloadedBytes: 0,
  maxDurationSec: 60,
  ...over,
});

let processor: { onaudioprocess: ((e: unknown) => void) | null };
const stopTrack = vi.fn();
const closeContext = vi.fn(async () => {});
const getUserMedia = vi.fn();
const stream = { getTracks: () => [{ stop: stopTrack }] };

class FakeAudioContext {
  sampleRate = 48000;
  state = 'running';
  destination = {};
  createMediaStreamSource = () => ({ connect() {}, disconnect() {} });
  createScriptProcessor() {
    processor = { onaudioprocess: null, connect() {}, disconnect() {} } as typeof processor;
    return processor;
  }
  close = closeContext;
}

function feed(seconds: number, amplitude = 0.5) {
  const data = new Float32Array(Math.round(seconds * 48000)).fill(amplitude);
  act(() => processor.onaudioprocess?.({ inputBuffer: { getChannelData: () => data } }));
}

const flush = () => act(async () => {});

function setup(api: { getTranscription?: () => Promise<TranscriptionInfo>; transcribe?: unknown } = {}) {
  const onSend = vi.fn();
  const voiceApi = {
    getTranscription: vi.fn(api.getTranscription ?? (async () => info())),
    transcribe: (api.transcribe ?? vi.fn(async () => ({ text: 'dictated' }))) as TillrClient['transcribe'],
  };
  const drafts: string[] = [];
  const view = render(
    <Composer
      voiceApi={voiceApi}
      running={false}
      onSend={onSend}
      onStop={() => {}}
      onDraftChange={(d) => drafts.push(d.text)}
    />,
  );
  return { ...view, voiceApi, onSend, drafts };
}

const click = async (name: string) => {
  fireEvent.click(screen.getByRole('button', { name }));
  await flush();
};
const textarea = () => screen.getByPlaceholderText('Message agent...') as HTMLTextAreaElement;
const background = () => act(() => appState.forEach((cb) => cb({ isActive: false })));

beforeEach(() => {
  appState.length = 0;
  getUserMedia.mockReset().mockResolvedValue(stream);
  stopTrack.mockClear();
  closeContext.mockClear();
  vi.stubGlobal('AudioContext', FakeAudioContext);
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia } });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('wav', () => {
  it('averages down to 16 kHz', () => {
    expect([...downsample(new Float32Array([0, 0.3, 0.6, 1, 1, 1]), 48000)].map((v) => +v.toFixed(3))).toEqual([0.3, 1]);
    expect(downsample(new Float32Array(44100), 44100)).toHaveLength(16000);
  });

  it('writes a 16 kHz mono 16-bit header and clamps samples', () => {
    const view = new DataView(encodeWav(new Float32Array([2, -2])));
    expect(String.fromCharCode(...new Uint8Array(view.buffer, 0, 4))).toBe('RIFF');
    expect([view.getUint16(22, true), view.getUint32(24, true), view.getUint16(34, true)]).toEqual([1, 16000, 16]);
    expect([view.getUint32(40, true), view.getInt16(44, true), view.getInt16(46, true)]).toEqual([4, 32767, -32768]);
  });
});

describe('insertTranscript', () => {
  it('adds spaces only where needed and replaces the selection', () => {
    expect(insertTranscript('', 0, 0, 'hi')).toEqual({ text: 'hi', caret: 2 });
    expect(insertTranscript('ab cd', 2, 2, 'x')).toEqual({ text: 'ab x cd', caret: 4 });
    expect(insertTranscript('fix the bug', 4, 7, 'that')).toEqual({ text: 'fix that bug', caret: 8 });
    expect(insertTranscript('end.', 3, 3, 'now').text).toBe('end now.');
  });
});

describe('Composer dictation', () => {
  it('records, transcribes and inserts at the caret without sending', async () => {
    let resolve!: (v: { text: string }) => void;
    const transcribe = vi.fn(() => new Promise<{ text: string }>((r) => (resolve = r)));
    const { onSend, drafts } = setup({ transcribe });
    expect(getUserMedia).not.toHaveBeenCalled();
    fireEvent.focus(textarea());
    fireEvent.change(textarea(), { target: { value: 'hello world' } });
    textarea().setSelectionRange(5, 5);

    await click('Dictate message');
    expect(screen.getByRole('button', { name: 'Stop recording' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'Send' })).not.toBeInTheDocument();
    feed(2);
    expect(screen.getByLabelText('Recording time')).toHaveTextContent('0:02');

    await click('Stop recording');
    expect(screen.getAllByText(/Transcribing/).length).toBeGreaterThan(0);
    expect(screen.queryByRole('button', { name: 'Send' })).not.toBeInTheDocument();
    expect(stopTrack).toHaveBeenCalled();
    expect(closeContext).toHaveBeenCalled();
    expect((transcribe.mock.calls[0] as unknown[])[0]).toHaveProperty('byteLength', 44 + 2 * 16000 * 2);

    await act(async () => resolve({ text: ' big ' }));
    expect(textarea().value).toBe('hello big world');
    expect(textarea().selectionStart).toBe(9);
    expect(drafts.at(-1)).toBe('hello big world');
    expect(onSend).not.toHaveBeenCalled();
  });

  it('does not stop the agent with a tap meant for cancelling the transcription', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const onStop = vi.fn();
    render(
      <Composer
        voiceApi={{ getTranscription: async () => info(), transcribe: async () => ({ text: 'x' }) }}
        running
        onSend={() => {}}
        onStop={onStop}
      />,
    );
    await click('Dictate message');
    feed(1);
    await click('Stop recording');
    await click('Stop');
    expect(onStop).not.toHaveBeenCalled();
    vi.advanceTimersByTime(500);
    await click('Stop');
    expect(onStop).toHaveBeenCalledTimes(1);
  });

  it('hides the slash commands while dictating', async () => {
    render(
      <Composer
        voiceApi={{ getTranscription: async () => info(), transcribe: () => new Promise(() => {}) }}
        running={false}
        onSend={() => {}}
        onStop={() => {}}
        getSlashEntries={() => [{ kind: 'tillr', id: 'new', label: '/new', description: 'New chat' } as never]}
      />,
    );
    fireEvent.change(screen.getByPlaceholderText('Message agent...'), { target: { value: '/' } });
    expect(screen.getByRole('listbox')).toBeInTheDocument();
    await click('Dictate message');
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
    feed(1);
    await click('Stop recording');
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
  });

  it('auto-stops at the maximum duration', async () => {
    const transcribe = vi.fn(async () => ({ text: 'capped' }));
    setup({ getTranscription: async () => info({ maxDurationSec: 1 }), transcribe });
    await click('Dictate message');
    feed(3);
    await flush();
    expect((transcribe.mock.calls[0] as unknown[])[0]).toHaveProperty('byteLength', 44 + 16000 * 2);
    expect(textarea().value).toBe('capped');
  });

  it('cancels a recording', async () => {
    const { voiceApi } = setup();
    await click('Dictate message');
    feed(1);
    await click('Cancel recording');
    expect(stopTrack).toHaveBeenCalled();
    expect(voiceApi.transcribe).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Dictate message' })).toBeInTheDocument();
  });

  it('cancels a transcription and ignores the late result', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    let resolve!: (v: { text: string }) => void;
    let signal: AbortSignal | undefined;
    setup({
      transcribe: (_: ArrayBuffer, s: AbortSignal) => {
        signal = s;
        return new Promise((r) => (resolve = r));
      },
    });
    await click('Dictate message');
    feed(1);
    await click('Stop recording');
    vi.advanceTimersByTime(500);
    await click('Cancel transcription');
    expect(signal?.aborted).toBe(true);
    await act(async () => resolve({ text: 'late' }));
    expect(textarea().value).toBe('');
  });

  it.each([
    [async () => info({ state: 'not_installed' }), /Settings > Voice dictation/],
    [async () => Promise.reject(Object.assign(new Error('HTTP 404'), { status: 404 })), /Update the tillr daemon/],
  ])('does not open the microphone when unavailable', async (getTranscription, message) => {
    setup({ getTranscription });
    await click('Dictate message');
    expect(screen.getByRole('alert')).toHaveTextContent(message);
    expect(getUserMedia).not.toHaveBeenCalled();
  });

  it.each([
    ['NotAllowedError', /permission denied/],
    ['NotFoundError', /No microphone/],
  ])('reports %s and keeps typing usable', async (name, message) => {
    getUserMedia.mockRejectedValue(Object.assign(new Error(), { name }));
    setup();
    await click('Dictate message');
    expect(screen.getByRole('alert')).toHaveTextContent(message);
    fireEvent.change(textarea(), { target: { value: 'typed' } });
    expect(textarea().value).toBe('typed');
  });

  it.each([
    [0.2, 0.5, /too short/],
    [1, 0, /No speech/],
  ])('rejects short or silent clips', async (seconds, amplitude, message) => {
    const { voiceApi } = setup();
    await click('Dictate message');
    feed(seconds, amplitude);
    await click('Stop recording');
    expect(screen.getByRole('alert')).toHaveTextContent(message);
    expect(voiceApi.transcribe).not.toHaveBeenCalled();
  });

  it('shows the server error', async () => {
    setup({ transcribe: async () => Promise.reject(new Error('engine crashed')) });
    await click('Dictate message');
    feed(1);
    await click('Stop recording');
    expect(screen.getByRole('alert')).toHaveTextContent('engine crashed');
  });

  it('cancels when backgrounded while recording, but not during the permission dialog', async () => {
    let grant!: (s: unknown) => void;
    getUserMedia.mockReturnValue(new Promise((r) => (grant = r)));
    setup();
    await click('Dictate message');
    background();
    await act(async () => grant(stream));
    expect(screen.getByRole('button', { name: 'Stop recording' })).toBeEnabled();
    background();
    expect(stopTrack).toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Dictate message' })).toBeInTheDocument();
  });

  it('releases the microphone on unmount, also when granted late', async () => {
    const view = setup();
    await click('Dictate message');
    view.unmount();
    expect(stopTrack).toHaveBeenCalledTimes(1);

    let grant!: (s: unknown) => void;
    getUserMedia.mockReturnValue(new Promise((r) => (grant = r)));
    const second = setup();
    await click('Dictate message');
    second.unmount();
    await act(async () => grant(stream));
    expect(stopTrack).toHaveBeenCalledTimes(2);
  });
});

describe('VoiceDictationSettingsCard', () => {
  const card = (client: Partial<Record<keyof TillrClient, unknown>>) =>
    render(<VoiceDictationSettingsCard config={null} client={client as unknown as TillrClient} />);

  it('downloads, polls while downloading and stops when unmounted', async () => {
    vi.useFakeTimers();
    const downloading = info({ state: 'downloading', downloadBytes: 200_000_000, downloadedBytes: 50_000_000 });
    const getTranscription = vi
      .fn()
      .mockResolvedValueOnce(info({ state: 'not_installed', downloadBytes: 200_000_000 }))
      .mockResolvedValue(downloading);
    const view = card({ getTranscription, installTranscription: async () => downloading });
    await flush();
    await click('Download (200 MB)');
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '25');
    await act(() => vi.advanceTimersByTimeAsync(1000));
    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(getTranscription).toHaveBeenCalledTimes(3);
    view.unmount();
    await vi.advanceTimersByTimeAsync(5000);
    expect(getTranscription).toHaveBeenCalledTimes(3);
  });

  it('saves model and language and shows an unknown code as is', async () => {
    const updateTranscriptionConfig = vi.fn(async () => info({ language: 'sv' }));
    card({ getTranscription: async () => info({ language: 'sv' }), updateTranscriptionConfig });
    await flush();
    expect(screen.getByLabelText('Language')).toHaveValue('sv');
    fireEvent.click(screen.getByRole('radio', { name: 'Base' }));
    await flush();
    expect(updateTranscriptionConfig).toHaveBeenCalledWith({ model: 'base' });
    fireEvent.change(screen.getByLabelText('Language'), { target: { value: 'it' } });
    await flush();
    expect(updateTranscriptionConfig).toHaveBeenCalledWith({ language: 'it' });
    expect(screen.getByRole('button', { name: 'Remove download' })).toBeInTheDocument();
    expect(screen.getByText(/deleted afterwards/)).toBeInTheDocument();
  });

  it('explains an unsupported PC', async () => {
    card({ getTranscription: async () => info({ state: 'unsupported' }) });
    await flush();
    expect(screen.getByText(/dictation cannot be used/)).toBeInTheDocument();
    expect(screen.queryByRole('radiogroup')).not.toBeInTheDocument();
  });
});
