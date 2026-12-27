import { useSyncExternalStore } from 'react';
import type { Locale } from '@agent-dock/agent-dock-shared';

export type VoicePlaybackStatus = 'idle' | 'loading' | 'speaking';

export interface VoicePlaybackSnapshot {
  status: VoicePlaybackStatus;
  activeMessageId: string | null;
  activeSentence: string;
  queueLength: number;
  error: string | null;
}

export interface AudioPlayerLike {
  src: string;
  onended: ((...args: never[]) => unknown) | null;
  onerror: ((...args: never[]) => unknown) | null;
  play(): Promise<void>;
  pause(): void;
  currentTime: number;
}

export interface VoiceTtsFetchInput {
  text: string;
  locale: Locale;
  signal: AbortSignal;
}

export interface VoicePlaybackControllerOptions {
  fetchAudio?: (input: VoiceTtsFetchInput) => Promise<Blob>;
  createAudio?: () => AudioPlayerLike;
  createObjectUrl?: (blob: Blob) => string;
  revokeObjectUrl?: (url: string) => void;
  maxCacheEntries?: number;
  channelName?: string;
}

interface QueuedSentence {
  id: number;
  text: string;
  locale: Locale;
  messageId: string | null;
  cacheKey: string;
  controller: AbortController;
  blobPromise?: Promise<Blob>;
}

const DEFAULT_CHANNEL_NAME = 'agentdock:voice-playback';

function defaultFetchAudio(input: VoiceTtsFetchInput): Promise<Blob> {
  return fetch('/api/system/voice/tts', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: input.text, locale: input.locale, filter: false }),
    signal: input.signal
  }).then(async response => {
    if (!response.ok) {
      let msg = `TTS HTTP ${response.status}`;
      try {
        const json = await response.json() as { error?: { message?: string }; message?: string };
        msg = json.error?.message ?? json.message ?? msg;
      } catch { /* fallback */ }
      throw new Error(msg);
    }
    return response.blob();
  });
}

function defaultCreateAudio(): AudioPlayerLike {
  const audio = new Audio();
  audio.preload = 'auto';
  return audio;
}

function defaultCreateObjectUrl(blob: Blob): string {
  return URL.createObjectURL(blob);
}

function defaultRevokeObjectUrl(url: string): void {
  try {
    URL.revokeObjectURL(url);
  } catch { /* ignore */ }
}

/**
 * Low-latency streaming TTS playback queue with dual-sentence prefetch,
 * short-sentence LRU cache, cross-tab anti-echo BroadcastChannel, and millisecond Barge-in abort.
 */
export class VoicePlaybackController {
  private readonly fetchAudio: (input: VoiceTtsFetchInput) => Promise<Blob>;
  private readonly createAudio: () => AudioPlayerLike;
  private readonly createObjectUrl: (blob: Blob) => string;
  private readonly revokeObjectUrl: (url: string) => void;
  private readonly maxCacheEntries: number;
  private readonly tabId = `tab_${Math.random().toString(36).slice(2, 10)}`;

  private queue: QueuedSentence[] = [];
  private activeItem: QueuedSentence | null = null;
  private activeAudio: AudioPlayerLike | null = null;
  private activeObjectUrl: string | null = null;
  private activePlayResolve: (() => void) | null = null;
  private loopRunning = false;
  private epoch = 0;
  private nextItemId = 1;
  private cacheEpoch = 'default';
  private readonly blobCache = new Map<string, Blob>();
  private readonly listeners = new Set<() => void>();
  private channel: BroadcastChannel | null = null;

  private snapshot: VoicePlaybackSnapshot = {
    status: 'idle',
    activeMessageId: null,
    activeSentence: '',
    queueLength: 0,
    error: null
  };

  constructor(options: VoicePlaybackControllerOptions = {}) {
    this.fetchAudio = options.fetchAudio ?? defaultFetchAudio;
    this.createAudio = options.createAudio ?? defaultCreateAudio;
    this.createObjectUrl = options.createObjectUrl ?? defaultCreateObjectUrl;
    this.revokeObjectUrl = options.revokeObjectUrl ?? defaultRevokeObjectUrl;
    this.maxCacheEntries = options.maxCacheEntries ?? 32;

    if (typeof window !== 'undefined' && typeof BroadcastChannel !== 'undefined') {
      try {
        this.channel = new BroadcastChannel(options.channelName ?? DEFAULT_CHANNEL_NAME);
        this.channel.onmessage = event => {
          const data = event.data as { type?: string; tabId?: string } | undefined;
          if (data?.type === 'claim' && data.tabId && data.tabId !== this.tabId) {
            this.interrupt({ broadcast: false });
          }
        };
      } catch {
        this.channel = null;
      }
    }
  }

  /** Invalidate cached TTS blobs whenever provider/voice/speed changes in Settings. */
  setVoiceProfileFingerprint(fingerprint: string): void {
    if (this.cacheEpoch === fingerprint) return;
    this.cacheEpoch = fingerprint;
    this.blobCache.clear();
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): VoicePlaybackSnapshot => this.snapshot;

  private emit(partial?: Partial<VoicePlaybackSnapshot>): void {
    const next: VoicePlaybackSnapshot = {
      ...this.snapshot,
      ...(partial ?? {}),
      queueLength: this.queue.length
    };
    if (
      next.status === this.snapshot.status
      && next.activeMessageId === this.snapshot.activeMessageId
      && next.activeSentence === this.snapshot.activeSentence
      && next.queueLength === this.snapshot.queueLength
      && next.error === this.snapshot.error
    ) {
      return;
    }
    this.snapshot = next;
    for (const listener of this.listeners) {
      try {
        listener();
      } catch { /* ignore subscriber errors */ }
    }
  }

  clearError(): void {
    if (this.snapshot.error) this.emit({ error: null });
  }

  /** Enqueue one or more ready-to-speak sentences without interrupting already queued items. */
  enqueue(sentences: string | readonly string[], options: { locale?: Locale; messageId?: string | null } = {}): void {
    const list = (typeof sentences === 'string' ? [sentences] : sentences)
      .map(s => s.trim())
      .filter(Boolean);
    if (!list.length) return;

    const locale = options.locale ?? 'zh-CN';
    const messageId = options.messageId ?? null;
    this.broadcastClaim();

    for (const text of list) {
      const cacheKey = `${this.cacheEpoch}:${locale}:${text}`;
      this.queue.push({
        id: this.nextItemId++,
        text,
        locale,
        messageId,
        cacheKey,
        controller: new AbortController()
      });
    }

    this.emit({ error: null });
    this.prefetchHead();
    if (!this.loopRunning) {
      void this.drainLoop();
    }
  }

  /** Replace any ongoing speech with a specific message (e.g. clicking the speaker button on a timeline bubble). */
  speakMessage(messageId: string, sentences: readonly string[], locale: Locale = 'zh-CN'): void {
    if (this.snapshot.activeMessageId === messageId && this.snapshot.status !== 'idle') {
      this.interrupt();
      return;
    }
    this.interrupt();
    this.enqueue(sentences, { locale, messageId });
  }

  /**
   * Millisecond Barge-in: immediately halts audio playback, aborts all in-flight TTS requests
   * (current + prefetched), and flushes the pending sentence queue.
   */
  interrupt(options: { broadcast?: boolean } = {}): void {
    this.epoch += 1;
    if (this.activeItem) {
      this.activeItem.controller.abort();
      this.activeItem = null;
    }
    for (const pending of this.queue) {
      pending.controller.abort();
    }
    this.queue = [];

    if (this.activeAudio) {
      const audio = this.activeAudio;
      this.activeAudio = null;
      audio.onended = null;
      audio.onerror = null;
      try {
        audio.pause();
        audio.currentTime = 0;
        audio.src = '';
      } catch { /* ignore */ }
    }
    if (this.activeObjectUrl) {
      this.revokeObjectUrl(this.activeObjectUrl);
      this.activeObjectUrl = null;
    }
    if (this.activePlayResolve) {
      const resolve = this.activePlayResolve;
      this.activePlayResolve = null;
      resolve();
    }
    if (options.broadcast !== false) {
      // No-op broadcast on stop; only claim broadcasts on start so other tabs stop.
    }
    this.emit({
      status: 'idle',
      activeMessageId: null,
      activeSentence: '',
      queueLength: 0
    });
  }

  private broadcastClaim(): void {
    try {
      this.channel?.postMessage({ type: 'claim', tabId: this.tabId });
    } catch { /* ignore */ }
  }

  private startFetch(item: QueuedSentence): Promise<Blob> {
    if (item.blobPromise) return item.blobPromise;
    const cached = this.blobCache.get(item.cacheKey);
    if (cached) {
      // Refresh LRU recency
      this.blobCache.delete(item.cacheKey);
      this.blobCache.set(item.cacheKey, cached);
      item.blobPromise = Promise.resolve(cached);
      return item.blobPromise;
    }
    item.blobPromise = this.fetchAudio({
      text: item.text,
      locale: item.locale,
      signal: item.controller.signal
    }).then(blob => {
      if (item.text.length <= 160 && blob.size > 0 && blob.size <= 512 * 1024) {
        this.blobCache.set(item.cacheKey, blob);
        while (this.blobCache.size > this.maxCacheEntries) {
          const oldest = this.blobCache.keys().next().value;
          if (oldest !== undefined) this.blobCache.delete(oldest);
          else break;
        }
      }
      return blob;
    });
    // Prevent unhandled rejection when prefetched item is aborted by Barge-in before consumption
    item.blobPromise.catch(() => undefined);
    return item.blobPromise;
  }

  /** Prefetch next queued sentence in parallel while current sentence plays. */
  private prefetchHead(): void {
    const next = this.queue[0];
    if (next && !next.blobPromise && !next.controller.signal.aborted) {
      void this.startFetch(next);
    }
  }

  private async drainLoop(): Promise<void> {
    if (this.loopRunning) return;
    this.loopRunning = true;
    try {
      while (this.queue.length > 0) {
        const myEpoch = this.epoch;
        const item = this.queue.shift()!;
        this.activeItem = item;
        // Immediately kick off prefetch for the following sentence (2-stage pipeline)
        this.prefetchHead();
        this.emit({
          status: 'loading',
          activeMessageId: item.messageId,
          activeSentence: item.text,
          error: null
        });

        let blob: Blob;
        try {
          blob = await this.startFetch(item);
        } catch (error) {
          if (this.epoch !== myEpoch || item.controller.signal.aborted) {
            break;
          }
          const msg = error instanceof Error ? error.message : String(error);
          this.activeItem = null;
          // Clear remaining queue on fatal config/auth error so we don't spam upstream
          for (const rest of this.queue) rest.controller.abort();
          this.queue = [];
          this.emit({
            status: 'idle',
            activeMessageId: null,
            activeSentence: '',
            error: msg
          });
          break;
        }

        if (this.epoch !== myEpoch || item.controller.signal.aborted) {
          break;
        }

        // Prefetch again in case new items arrived while awaiting fetch
        this.prefetchHead();
        this.emit({
          status: 'speaking',
          activeMessageId: item.messageId,
          activeSentence: item.text
        });

        try {
          await this.playBlob(blob, myEpoch);
        } catch (error) {
          if (this.epoch !== myEpoch) break;
          const msg = error instanceof Error ? error.message : String(error);
          this.emit({ error: msg });
        } finally {
          if (this.activeItem === item) {
            this.activeItem = null;
          }
        }
      }
    } finally {
      this.loopRunning = false;
      if (this.queue.length === 0 && !this.activeItem && this.snapshot.status !== 'idle') {
        this.emit({
          status: 'idle',
          activeMessageId: null,
          activeSentence: ''
        });
      }
    }
  }

  private playBlob(blob: Blob, expectedEpoch: number): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      if (this.epoch !== expectedEpoch) {
        resolve();
        return;
      }
      const audio = this.createAudio();
      const url = this.createObjectUrl(blob);
      this.activeAudio = audio;
      this.activeObjectUrl = url;

      const finish = (err?: Error) => {
        if (this.activeAudio === audio) this.activeAudio = null;
        if (this.activeObjectUrl === url) {
          this.revokeObjectUrl(url);
          this.activeObjectUrl = null;
        }
        if (this.activePlayResolve === finishResolve) {
          this.activePlayResolve = null;
        }
        audio.onended = null;
        audio.onerror = null;
        if (err && this.epoch === expectedEpoch) reject(err);
        else resolve();
      };

      const finishResolve = () => finish();
      this.activePlayResolve = finishResolve;

      audio.onended = () => finish();
      audio.onerror = () => finish(new Error('音频播放失败，请检查浏览器播放权限或音频格式。'));
      audio.src = url;
      Promise.resolve(audio.play()).catch(error => {
        finish(error instanceof Error ? error : new Error(String(error)));
      });
    });
  }

  dispose(): void {
    this.interrupt({ broadcast: false });
    this.blobCache.clear();
    this.listeners.clear();
    try {
      this.channel?.close();
    } catch { /* ignore */ }
    this.channel = null;
  }
}

export const voicePlaybackController = new VoicePlaybackController();

export function useVoicePlaybackState(): VoicePlaybackSnapshot {
  return useSyncExternalStore(
    voicePlaybackController.subscribe,
    voicePlaybackController.getSnapshot,
    voicePlaybackController.getSnapshot
  );
}
