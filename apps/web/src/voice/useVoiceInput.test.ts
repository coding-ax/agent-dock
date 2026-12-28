import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../api';
import { useVoiceInput, type UseVoiceInputOptions, type VoiceInputHandle } from './useVoiceInput';

class MiniNode {
  nodeType = 1;
  tagName = 'DIV';
  nodeName = 'DIV';
  childNodes: MiniNode[] = [];
  parentNode: MiniNode | null = null;
  ownerDocument: MiniDocument | null = null;
  textContent = '';

  constructor(ownerDocument: MiniDocument | null = null) {
    this.ownerDocument = ownerDocument;
  }

  appendChild(child: MiniNode): MiniNode {
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }

  removeChild(child: MiniNode): MiniNode {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) this.childNodes.splice(idx, 1);
    child.parentNode = null;
    return child;
  }

  insertBefore(child: MiniNode, ref: MiniNode | null): MiniNode {
    child.parentNode = this;
    if (!ref) {
      this.childNodes.push(child);
      return child;
    }
    const idx = this.childNodes.indexOf(ref);
    if (idx >= 0) this.childNodes.splice(idx, 0, child);
    else this.childNodes.push(child);
    return child;
  }

  addEventListener() {}
  removeEventListener() {}
}

class MiniDocument {
  nodeType = 9;
  defaultView: Record<string, unknown> = {};
  body = new MiniNode(this);
  createElement(tag: string): MiniNode {
    const el = new MiniNode(this);
    el.tagName = tag.toUpperCase();
    el.nodeName = el.tagName;
    return el;
  }
  createTextNode(text: string): MiniNode {
    const node = new MiniNode(this);
    node.nodeType = 3;
    node.nodeName = '#text';
    node.textContent = text;
    return node;
  }
  createComment(): MiniNode {
    const node = new MiniNode(this);
    node.nodeType = 8;
    node.nodeName = '#comment';
    return node;
  }
  addEventListener() {}
  removeEventListener() {}
}

class FakeMediaRecorder {
  static instances: FakeMediaRecorder[] = [];
  static isTypeSupported = () => true;

  state: 'inactive' | 'recording' = 'inactive';
  mimeType = 'audio/webm;codecs=opus';
  ondataavailable: ((event: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  readonly stream: MediaStream;

  constructor(stream: MediaStream) {
    this.stream = stream;
    FakeMediaRecorder.instances.push(this);
  }

  start(): void {
    this.state = 'recording';
    // Seed a valid chunk (> MIN_AUDIO_BLOB_BYTES) so transcription triggers on stop
    this.ondataavailable?.({ data: new Blob([new Uint8Array(1024)], { type: this.mimeType }) });
  }

  stop(): void {
    if (this.state === 'inactive') return;
    this.state = 'inactive';
    this.onstop?.();
  }
}

class FakeFileReader {
  result: string | null = null;
  error: Error | null = null;
  onloadend: (() => void) | null = null;
  onerror: (() => void) | null = null;
  readAsDataURL(): void {
    this.result = 'data:audio/webm;base64,RkFLRV9BVURJTw==';
    queueMicrotask(() => this.onloadend?.());
  }
}

describe('useVoiceInput hands-free continuous conversation state machine', () => {
  let root: Root | null = null;
  let currentRms = 0;
  let rafQueue = new Map<number, FrameRequestCallback>();
  let nextRafId = 1;
  let nowMs = 1000;
  let trackStopCount = 0;
  let audioCtxCloseCount = 0;
  let fakeStream: MediaStream;

  const advanceFrame = async (deltaMs: number, rms: number) => {
    currentRms = rms;
    nowMs += deltaMs;
    const entries = [...rafQueue.entries()];
    rafQueue.clear();
    await act(async () => {
      for (const [, cb] of entries) cb(nowMs);
    });
  };

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    FakeMediaRecorder.instances = [];
    currentRms = 0;
    rafQueue = new Map();
    nextRafId = 1;
    nowMs = 1000;
    trackStopCount = 0;
    audioCtxCloseCount = 0;

    const fakeTrack = {
      stop: () => { trackStopCount += 1; }
    };
    fakeStream = {
      getTracks: () => [fakeTrack]
    } as unknown as MediaStream;

    class FakeAudioContext {
      state = 'running';
      createMediaStreamSource() {
        return { connect: () => undefined };
      }
      createAnalyser() {
        return {
          fftSize: 16,
          getFloatTimeDomainData: (arr: Float32Array) => {
            arr.fill(currentRms);
          }
        };
      }
      async close() {
        this.state = 'closed';
        audioCtxCloseCount += 1;
      }
    }

    const doc = new MiniDocument();
    const fakeWindow: Record<string, unknown> = {
      document: doc,
      AudioContext: FakeAudioContext,
      HTMLIFrameElement: class HTMLIFrameElement {}
    };
    doc.defaultView = fakeWindow;

    vi.stubGlobal('document', doc);
    vi.stubGlobal('window', fakeWindow);
    vi.stubGlobal('navigator', {
      mediaDevices: {
        getUserMedia: vi.fn(async () => fakeStream)
      }
    });
    vi.stubGlobal('MediaRecorder', FakeMediaRecorder);
    vi.stubGlobal('FileReader', FakeFileReader);
    vi.spyOn(performance, 'now').mockImplementation(() => nowMs);
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      const id = nextRafId++;
      rafQueue.set(id, cb);
      return id;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => {
      rafQueue.delete(id);
    });
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount();
      });
      root = null;
    }
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('keeps mic/AudioContext/VAD continuously alive across turns, supports barge-in & commitNow(), and releases only on stop()', async () => {
    let latestHandle: VoiceInputHandle | null = null;
    const transcripts: string[] = [];
    let bargeInCount = 0;
    let assistantSpeaking = false;

    const sttSpy = vi.spyOn(api, 'transcribeVoiceStt')
      .mockResolvedValueOnce({ text: '第一轮问题' })
      .mockResolvedValueOnce({ text: '第二轮插话' });

    function Harness({ speaking }: { speaking: boolean }) {
      const opts: UseVoiceInputOptions = {
        locale: 'zh-CN',
        serverSttConfigured: true,
        sttProvider: 'volcengine',
        handsFree: true,
        silenceCommitMs: 2400,
        bargeInSensitivity: 'balanced',
        isAssistantSpeaking: speaking,
        onBargeIn: () => { bargeInCount += 1; },
        onTranscript: text => { transcripts.push(text); }
      };
      latestHandle = useVoiceInput(opts);
      return createElement('div', null, latestHandle.status);
    }

    const host = document.createElement('div');
    root = createRoot(host as unknown as Element);
    await act(async () => {
      root!.render(createElement(Harness, { speaking: false }));
    });

    // 1. Start hands-free call
    await act(async () => {
      await latestHandle!.start();
    });
    expect(latestHandle!.callActive).toBe(true);
    expect(latestHandle!.status).toBe('listening');
    expect(FakeMediaRecorder.instances).toHaveLength(1);

    // 2. Speak (>1s so hesitation grace isn't added) then pause 2.45s -> auto-commits turn 1
    for (let i = 0; i < 6; i += 1) {
      await advanceFrame(200, 0.08);
    }
    expect(latestHandle!.status).toBe('speaking');
    expect(latestHandle!.hasCapturedSpeech).toBe(true);

    // 1.4s pause must NOT commit yet
    for (let i = 0; i < 7; i += 1) {
      await advanceFrame(200, 0.004);
    }
    expect(sttSpy).toHaveBeenCalledTimes(0);

    // Complete remaining silence (>=2.4s total)
    for (let i = 0; i < 6; i += 1) {
      await advanceFrame(200, 0.004);
    }

    await vi.waitFor(() => {
      expect(transcripts).toEqual(['第一轮问题']);
    });
    await act(async () => {
      await Promise.resolve();
    });

    // CORE FIX VERIFICATION: mic was NEVER torn down, AudioContext stays open, 2nd recorder segment is live, status resumes listening!
    expect(trackStopCount).toBe(0);
    expect(audioCtxCloseCount).toBe(0);
    expect(FakeMediaRecorder.instances).toHaveLength(2);
    expect(FakeMediaRecorder.instances[1]!.stream).toBe(fakeStream);
    expect(FakeMediaRecorder.instances[1]!.state).toBe('recording');
    expect(latestHandle!.callActive).toBe(true);
    expect(latestHandle!.status).toBe('listening');

    // 3. Assistant starts speaking TTS -> user speaks at normal volume -> triggers Barge-in AND captures turn 2
    assistantSpeaking = true;
    await act(async () => {
      root!.render(createElement(Harness, { speaking: assistantSpeaking }));
    });
    await advanceFrame(100, 0.05);
    await advanceFrame(100, 0.05);
    expect(bargeInCount).toBe(1);

    // 4. User clicks explicit "Send now" (`commitNow()`) without waiting 2.4s
    await act(async () => {
      latestHandle!.commitNow();
    });
    await vi.waitFor(() => {
      expect(transcripts).toEqual(['第一轮问题', '第二轮插话']);
    });
    expect(trackStopCount).toBe(0);
    expect(audioCtxCloseCount).toBe(0);
    expect(FakeMediaRecorder.instances).toHaveLength(3);
    expect(latestHandle!.callActive).toBe(true);

    // 5. Explicit hang up (`stop()`) releases microphone tracks + AudioContext cleanly
    await act(async () => {
      latestHandle!.stop();
    });
    expect(trackStopCount).toBe(1);
    expect(audioCtxCloseCount).toBe(1);
    expect(latestHandle!.callActive).toBe(false);
    expect(latestHandle!.status).toBe('idle');
  });
});
