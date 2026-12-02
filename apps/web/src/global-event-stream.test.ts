import { describe, expect, it, vi } from 'vitest';
import {
  createGlobalEventStreamManager,
  type BroadcastChannelLike,
  type EventSourceLike,
  type GlobalEventFrame,
  type LockManagerLike
} from './global-event-stream';
import { createVisibilitySuspendController, type VisibilityDocumentLike } from './visibility-suspend';

class FakeEventSource implements EventSourceLike {
  readonly listeners = new Map<string, Set<EventListenerOrEventListenerObject>>();
  closed = false;

  constructor(readonly url: string) {}

  addEventListener(type: string, listener: EventListenerOrEventListenerObject): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: EventListenerOrEventListenerObject): void {
    this.listeners.get(type)?.delete(listener);
  }

  emit(type: string, data: unknown): void {
    if (this.closed) return;
    const event = { data: JSON.stringify(data) } as MessageEvent<string>;
    for (const listener of [...(this.listeners.get(type) ?? [])]) {
      if (typeof listener === 'function') listener(event as unknown as Event);
      else listener.handleEvent(event as unknown as Event);
    }
  }

  close(): void {
    this.closed = true;
  }
}

function createFakeOriginBus() {
  const peers = new Set<FakeBroadcastChannel>();

  class FakeBroadcastChannel implements BroadcastChannelLike {
    readonly handlers = new Set<(event: { data: unknown }) => void>();
    closed = false;

    constructor(readonly name: string) {
      peers.add(this);
    }

    addEventListener(_type: 'message', listener: (event: { data: unknown }) => void): void {
      this.handlers.add(listener);
    }

    removeEventListener(_type: 'message', listener: (event: { data: unknown }) => void): void {
      this.handlers.delete(listener);
    }

    postMessage(message: unknown): void {
      if (this.closed) return;
      for (const peer of [...peers]) {
        if (peer === this || peer.closed || peer.name !== this.name) continue;
        for (const handler of [...peer.handlers]) {
          handler({ data: structuredClone(message) });
        }
      }
    }

    close(): void {
      this.closed = true;
      peers.delete(this);
      this.handlers.clear();
    }
  }

  return {
    createBroadcastChannel: (name: string) => new FakeBroadcastChannel(name)
  };
}

function createFakeLockManager(): LockManagerLike {
  let held = false;
  const queue: Array<{
    signal?: AbortSignal;
    callback: () => Promise<void>;
    resolve: () => void;
    reject: (err: unknown) => void;
  }> = [];

  const pump = () => {
    if (held) return;
    while (queue.length) {
      const next = queue.shift()!;
      if (next.signal?.aborted) {
        const abortErr = new Error('Aborted');
        abortErr.name = 'AbortError';
        next.reject(abortErr);
        continue;
      }
      held = true;
      void Promise.resolve()
        .then(() => next.callback())
        .then(
          () => {
            held = false;
            next.resolve();
            pump();
          },
          error => {
            held = false;
            next.reject(error);
            pump();
          }
        );
      return;
    }
  };

  return {
    request(_name, options, callback) {
      return new Promise<void>((resolve, reject) => {
        if (options.signal?.aborted) {
          const abortErr = new Error('Aborted');
          abortErr.name = 'AbortError';
          reject(abortErr);
          return;
        }
        const entry = { signal: options.signal, callback, resolve, reject };
        options.signal?.addEventListener('abort', () => {
          const idx = queue.indexOf(entry);
          if (idx >= 0) {
            queue.splice(idx, 1);
            const abortErr = new Error('Aborted');
            abortErr.name = 'AbortError';
            reject(abortErr);
          }
        });
        queue.push(entry);
        pump();
      });
    }
  };
}

class FakeWindowTarget {
  readonly listeners = new Map<string, Set<EventListenerOrEventListenerObject>>();
  addEventListener(type: string, listener: EventListenerOrEventListenerObject): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }
  removeEventListener(type: string, listener: EventListenerOrEventListenerObject): void {
    this.listeners.get(type)?.delete(listener);
  }
  dispatch(type: string, event: Partial<Event> = {}): void {
    for (const listener of [...(this.listeners.get(type) ?? [])]) {
      if (typeof listener === 'function') listener(event as Event);
      else listener.handleEvent(event as Event);
    }
  }
}

describe('global-event-stream (#25)', () => {
  it('multiplexes notifications, themes, and locale over 1 EventSource in direct fallback mode', () => {
    const sources: FakeEventSource[] = [];
    const manager = createGlobalEventStreamManager({
      createEventSource: url => {
        const es = new FakeEventSource(url);
        sources.push(es);
        return es;
      },
      locks: null,
      windowTarget: new FakeWindowTarget() as unknown as Window
    });

    const receivedNotif: GlobalEventFrame[] = [];
    const receivedTheme: GlobalEventFrame[] = [];
    const receivedLocale: GlobalEventFrame[] = [];

    const unsub1 = manager.subscribe('notifications', frame => receivedNotif.push(frame));
    const unsub2 = manager.subscribe('themes', frame => receivedTheme.push(frame));
    const unsub3 = manager.subscribe('locale', frame => receivedLocale.push(frame));

    expect(sources).toHaveLength(1);
    expect(sources[0]!.url).toBe('/api/events/stream?channels=notifications,themes,locale');
    expect(manager.getDiagnostics()).toMatchObject({
      role: 'direct',
      globalEventSources: 1,
      totalEventSources: 1,
      subscriberCount: 3
    });

    sources[0]!.emit('mux', { channel: 'notifications', event: 'notification', data: { id: 'n1' } });
    sources[0]!.emit('mux', { channel: 'themes', event: 'theme.updated', data: { revision: 2 } });
    sources[0]!.emit('mux', { channel: 'locale', event: 'locale.updated', data: { locale: 'en-US' } });

    expect(receivedNotif).toHaveLength(1);
    expect(receivedTheme).toHaveLength(1);
    expect(receivedLocale).toHaveLength(1);

    unsub1();
    unsub2();
    expect(sources[0]!.closed).toBe(false);
    unsub3();
    expect(sources[0]!.closed).toBe(true);
    expect(manager.getDiagnostics().globalEventSources).toBe(0);
  });

  it('elects 1 leader across 3 tabs, fans out via BroadcastChannel, and fails over cleanly', async () => {
    const bus = createFakeOriginBus();
    const locks = createFakeLockManager();
    const openSources: FakeEventSource[] = [];

    const makeTab = () =>
      createGlobalEventStreamManager({
        createEventSource: url => {
          const es = new FakeEventSource(url);
          openSources.push(es);
          return es;
        },
        createBroadcastChannel: bus.createBroadcastChannel,
        locks,
        windowTarget: new FakeWindowTarget() as unknown as Window
      });

    const tab1 = makeTab();
    const tab2 = makeTab();
    const tab3 = makeTab();

    const got1: GlobalEventFrame[] = [];
    const got2: GlobalEventFrame[] = [];
    const got3: GlobalEventFrame[] = [];

    const unsub1 = tab1.subscribe('themes', f => got1.push(f));
    const unsub2 = tab2.subscribe('themes', f => got2.push(f));
    const unsub3 = tab3.subscribe('themes', f => got3.push(f));

    await Promise.resolve();
    await Promise.resolve();

    // Only Tab 1 opens an HTTP EventSource! Tab 2 & Tab 3 are followers with 0 EventSources.
    expect(openSources).toHaveLength(1);
    expect(tab1.getDiagnostics()).toMatchObject({ role: 'leader', globalEventSources: 1 });
    expect(tab2.getDiagnostics()).toMatchObject({ role: 'follower', globalEventSources: 0 });
    expect(tab3.getDiagnostics()).toMatchObject({ role: 'follower', globalEventSources: 0 });

    openSources[0]!.emit('mux', { channel: 'themes', event: 'theme.updated', data: { revision: 7 } });

    expect(got1).toHaveLength(1);
    expect(got2).toHaveLength(1);
    expect(got3).toHaveLength(1);
    expect((got3[0]!.data as { revision: number }).revision).toBe(7);

    // Close Tab 1 -> Tab 2 seamlessly acquires leadership and opens 1 replacement EventSource.
    unsub1();
    await new Promise(resolve => setTimeout(resolve, 10));

    expect(openSources[0]!.closed).toBe(true);
    expect(openSources).toHaveLength(2);
    expect(tab2.getDiagnostics()).toMatchObject({ role: 'leader', globalEventSources: 1 });
    expect(tab3.getDiagnostics()).toMatchObject({ role: 'follower', globalEventSources: 0 });

    openSources[1]!.emit('mux', { channel: 'themes', event: 'theme.updated', data: { revision: 8 } });
    expect(got2).toHaveLength(2);
    expect(got3).toHaveLength(2);
    expect((got3[1]!.data as { revision: number }).revision).toBe(8);

    unsub2();
    unsub3();
    expect(openSources[1]!.closed).toBe(true);
  });

  it('stops leader and notifies followers on agentdock:web-access-denied without triggering a 401 failover storm', async () => {
    const bus = createFakeOriginBus();
    const locks = createFakeLockManager();
    const openSources: FakeEventSource[] = [];
    const win1 = new FakeWindowTarget();
    const win2 = new FakeWindowTarget();

    const tab1 = createGlobalEventStreamManager({
      createEventSource: url => { const es = new FakeEventSource(url); openSources.push(es); return es; },
      createBroadcastChannel: bus.createBroadcastChannel,
      locks,
      windowTarget: win1 as unknown as Window
    });
    const tab2 = createGlobalEventStreamManager({
      createEventSource: url => { const es = new FakeEventSource(url); openSources.push(es); return es; },
      createBroadcastChannel: bus.createBroadcastChannel,
      locks,
      windowTarget: win2 as unknown as Window
    });

    const unsub1 = tab1.subscribe('locale', () => undefined);
    const unsub2 = tab2.subscribe('locale', () => undefined);
    await Promise.resolve();
    await Promise.resolve();

    expect(openSources).toHaveLength(1);
    win1.dispatch('agentdock:web-access-denied');
    await new Promise(resolve => setTimeout(resolve, 10));

    // Neither tab should open a second EventSource after denial
    expect(openSources).toHaveLength(1);
    expect(openSources[0]!.closed).toBe(true);
    expect(tab1.getDiagnostics().denied).toBe(true);
    expect(tab2.getDiagnostics().denied).toBe(true);

    unsub1();
    unsub2();
  });
});

describe('createVisibilitySuspendController (#25)', () => {
  it('suspends after hidden grace period and resumes when tab becomes visible again', () => {
    vi.useFakeTimers();
    try {
      let state: DocumentVisibilityState = 'visible';
      const listeners = new Set<() => void>();
      const fakeDoc: VisibilityDocumentLike = {
        get visibilityState() { return state; },
        addEventListener: (_type, fn) => { listeners.add(fn); },
        removeEventListener: (_type, fn) => { listeners.delete(fn); }
      };
      const setVisibility = (next: DocumentVisibilityState) => {
        state = next;
        for (const fn of [...listeners]) fn();
      };

      const onSuspend = vi.fn();
      const onResume = vi.fn();
      const controller = createVisibilitySuspendController({
        graceMs: 15_000,
        doc: fakeDoc,
        onSuspend,
        onResume
      });

      // Brief hide & quick return (< 15s) does NOT suspend
      setVisibility('hidden');
      vi.advanceTimersByTime(10_000);
      setVisibility('visible');
      vi.advanceTimersByTime(10_000);
      expect(onSuspend).not.toHaveBeenCalled();
      expect(onResume).not.toHaveBeenCalled();

      // Hide past grace window -> suspends
      setVisibility('hidden');
      vi.advanceTimersByTime(15_000);
      expect(onSuspend).toHaveBeenCalledTimes(1);
      expect(controller.isSuspended()).toBe(true);

      // Return visible -> resumes immediately
      setVisibility('visible');
      expect(onResume).toHaveBeenCalledTimes(1);
      expect(controller.isSuspended()).toBe(false);

      controller.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});
