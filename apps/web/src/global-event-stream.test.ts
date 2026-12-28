import { describe, expect, it, vi } from 'vitest';
import {
  createGlobalEventStreamManager,
  DEFAULT_GLOBAL_EVENT_STREAM_URL,
  type BroadcastChannelLike,
  type EventSourceLike,
  type GlobalEventFrame,
  type LockManagerLike,
  type StorageLike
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
      createBroadcastChannel: null,
      locks: null,
      windowTarget: new FakeWindowTarget() as unknown as Window
    });

    const receivedNotif: GlobalEventFrame[] = [];
    const receivedTheme: GlobalEventFrame[] = [];
    const receivedLocale: GlobalEventFrame[] = [];
    const receivedNodes: GlobalEventFrame[] = [];

    const unsub1 = manager.subscribe('notifications', frame => receivedNotif.push(frame));
    const unsub2 = manager.subscribe('themes', frame => receivedTheme.push(frame));
    const unsub3 = manager.subscribe('locale', frame => receivedLocale.push(frame));
    const unsub4 = manager.subscribe('nodes', frame => receivedNodes.push(frame));

    expect(sources).toHaveLength(1);
    expect(sources[0]!.url).toBe(DEFAULT_GLOBAL_EVENT_STREAM_URL);
    expect(sources[0]!.url).toBe('/api/events/stream?channels=notifications,themes,locale,nodes');
    expect(manager.getDiagnostics()).toMatchObject({
      role: 'direct',
      electionMode: 'direct',
      globalEventSources: 1,
      totalEventSources: 1,
      subscriberCount: 4
    });

    sources[0]!.emit('mux', { channel: 'notifications', event: 'notification', data: { id: 'n1' } });
    sources[0]!.emit('mux', { channel: 'themes', event: 'theme.updated', data: { revision: 2 } });
    sources[0]!.emit('mux', { channel: 'locale', event: 'locale.updated', data: { locale: 'en-US' } });
    sources[0]!.emit('mux', { channel: 'nodes', event: 'node.updated', data: { revision: 3 } });

    expect(receivedNotif).toHaveLength(1);
    expect(receivedTheme).toHaveLength(1);
    expect(receivedLocale).toHaveLength(1);
    expect(receivedNodes).toHaveLength(1);

    unsub1();
    unsub2();
    unsub3();
    expect(sources[0]!.closed).toBe(false);
    unsub4();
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

function createSharedOriginStorage() {
  const data = new Map<string, string>();
  const windows = new Set<FakeWindowTarget>();

  const attachWindow = (win: FakeWindowTarget) => {
    windows.add(win);
    return {
      getItem(key: string) { return data.get(key) ?? null; },
      setItem(key: string, value: string) {
        const oldValue = data.get(key) ?? null;
        data.set(key, value);
        for (const peer of windows) {
          if (peer === win) continue;
          peer.dispatch('storage', { key, oldValue, newValue: value } as unknown as Event);
        }
      },
      removeItem(key: string) {
        const oldValue = data.get(key) ?? null;
        data.delete(key);
        for (const peer of windows) {
          if (peer === win) continue;
          peer.dispatch('storage', { key, oldValue, newValue: null } as unknown as Event);
        }
      }
    } satisfies StorageLike;
  };

  return { data, attachWindow };
}

function createFakeVisibilityDoc(initial: DocumentVisibilityState = 'visible') {
  let state: DocumentVisibilityState = initial;
  const listeners = new Set<() => void>();
  const doc: VisibilityDocumentLike = {
    get visibilityState() { return state; },
    addEventListener: (_type, fn) => { listeners.add(fn); },
    removeEventListener: (_type, fn) => { listeners.delete(fn); }
  };
  return {
    doc,
    setVisibility(next: DocumentVisibilityState) {
      state = next;
      for (const fn of [...listeners]) fn();
    }
  };
}

describe('global-event-stream non-Secure Context lease election (#211)', () => {
  it('elects exactly 1 leader across 4 tabs without navigator.locks and fans out all 4 channels including nodes', () => {
    vi.useFakeTimers();
    try {
      const bus = createFakeOriginBus();
      const originStorage = createSharedOriginStorage();
      const openSources: FakeEventSource[] = [];

      const makeTab = (tabId: string, initialVis: DocumentVisibilityState = 'visible') => {
        const win = new FakeWindowTarget();
        const storage = originStorage.attachWindow(win);
        const vis = createFakeVisibilityDoc(initialVis);
        const mgr = createGlobalEventStreamManager({
          tabId,
          createEventSource: url => {
            const es = new FakeEventSource(url);
            openSources.push(es);
            return es;
          },
          createBroadcastChannel: bus.createBroadcastChannel,
          locks: null,
          storage,
          doc: vis.doc,
          windowTarget: win as unknown as Window
        });
        return { mgr, win, vis };
      };

      const t1 = makeTab('tab-1', 'visible');
      const t2 = makeTab('tab-2', 'visible');
      const t3 = makeTab('tab-3', 'hidden');
      const t4 = makeTab('tab-4', 'hidden');

      const framesByTab: GlobalEventFrame[][] = [[], [], [], []];
      const u1 = t1.mgr.subscribe('nodes', f => framesByTab[0]!.push(f));
      const u2 = t2.mgr.subscribe('nodes', f => framesByTab[1]!.push(f));
      const u3 = t3.mgr.subscribe('notifications', f => framesByTab[2]!.push(f));
      const u4 = t4.mgr.subscribe('themes', f => framesByTab[3]!.push(f));

      // Only 1 EventSource is opened across all 4 tabs even with locks === null!
      expect(openSources).toHaveLength(1);
      expect(t1.mgr.getDiagnostics()).toMatchObject({ role: 'leader', electionMode: 'lease', globalEventSources: 1 });
      expect(t2.mgr.getDiagnostics()).toMatchObject({ role: 'follower', electionMode: 'lease', globalEventSources: 0 });
      expect(t3.mgr.getDiagnostics()).toMatchObject({ role: 'follower', electionMode: 'lease', globalEventSources: 0 });
      expect(t4.mgr.getDiagnostics()).toMatchObject({ role: 'follower', electionMode: 'lease', globalEventSources: 0 });

      openSources[0]!.emit('mux', { channel: 'nodes', event: 'node.updated', data: { revision: 11 } });
      openSources[0]!.emit('mux', { channel: 'notifications', event: 'notification', data: { id: 'n1' } });
      openSources[0]!.emit('mux', { channel: 'themes', event: 'theme.updated', data: { revision: 4 } });

      expect(framesByTab[0]).toHaveLength(1);
      expect(framesByTab[1]).toHaveLength(1);
      expect(framesByTab[2]).toHaveLength(1);
      expect(framesByTab[3]).toHaveLength(1);

      // Keep running for 30s across multiple heartbeats: active open SSE count never exceeds 1
      vi.advanceTimersByTime(30_000);
      const activeOpen = openSources.filter(s => !s.closed);
      expect(activeOpen).toHaveLength(1);

      u1(); u2(); u3(); u4();
      expect(openSources.every(s => s.closed)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('fails over rapidly on leader pagehide/close and prefers visible follower over hidden follower', () => {
    vi.useFakeTimers();
    try {
      const bus = createFakeOriginBus();
      const originStorage = createSharedOriginStorage();
      const openSources: FakeEventSource[] = [];

      const makeTab = (tabId: string, initialVis: DocumentVisibilityState) => {
        const win = new FakeWindowTarget();
        const storage = originStorage.attachWindow(win);
        const vis = createFakeVisibilityDoc(initialVis);
        const mgr = createGlobalEventStreamManager({
          tabId,
          createEventSource: url => {
            const es = new FakeEventSource(url);
            openSources.push(es);
            return es;
          },
          createBroadcastChannel: bus.createBroadcastChannel,
          locks: null,
          storage,
          doc: vis.doc,
          windowTarget: win as unknown as Window
        });
        return { mgr, win, vis };
      };

      const t1 = makeTab('tab-1', 'visible');
      const t2Hidden = makeTab('tab-2-hidden', 'hidden');
      const t3Visible = makeTab('tab-3-visible', 'visible');

      const got3: GlobalEventFrame[] = [];
      const u1 = t1.mgr.subscribe('nodes', () => undefined);
      const u2 = t2Hidden.mgr.subscribe('nodes', () => undefined);
      const u3 = t3Visible.mgr.subscribe('nodes', f => got3.push(f));

      expect(openSources).toHaveLength(1);
      expect(t1.mgr.getDiagnostics().role).toBe('leader');

      // Tab 1 closes via pagehide -> visible Tab 3 immediately takes over ahead of hidden Tab 2
      t1.win.dispatch('pagehide');
      vi.advanceTimersByTime(10);

      expect(openSources[0]!.closed).toBe(true);
      expect(openSources.filter(s => !s.closed)).toHaveLength(1);
      expect(t3Visible.mgr.getDiagnostics()).toMatchObject({ role: 'leader', globalEventSources: 1 });
      expect(t2Hidden.mgr.getDiagnostics()).toMatchObject({ role: 'follower', globalEventSources: 0 });

      // Advance past hidden delay to ensure Tab 2 stays follower and never opens a second SSE
      vi.advanceTimersByTime(200);
      expect(openSources.filter(s => !s.closed)).toHaveLength(1);
      expect(t2Hidden.mgr.getDiagnostics().role).toBe('follower');

      openSources[1]!.emit('mux', { channel: 'nodes', event: 'hub_link.updated', data: { revision: 2 } });
      expect(got3).toHaveLength(1);

      u1(); u2(); u3();
    } finally {
      vi.useRealTimers();
    }
  });

  it('hands off leadership from hidden leader to newly visible follower to stay immune to background timer throttling', () => {
    vi.useFakeTimers();
    try {
      const bus = createFakeOriginBus();
      const originStorage = createSharedOriginStorage();
      const openSources: FakeEventSource[] = [];

      const makeTab = (tabId: string, initialVis: DocumentVisibilityState) => {
        const win = new FakeWindowTarget();
        const storage = originStorage.attachWindow(win);
        const vis = createFakeVisibilityDoc(initialVis);
        const mgr = createGlobalEventStreamManager({
          tabId,
          createEventSource: url => {
            const es = new FakeEventSource(url);
            openSources.push(es);
            return es;
          },
          createBroadcastChannel: bus.createBroadcastChannel,
          locks: null,
          storage,
          doc: vis.doc,
          windowTarget: win as unknown as Window
        });
        return { mgr, win, vis };
      };

      const t1 = makeTab('tab-1', 'visible');
      const t2 = makeTab('tab-2', 'hidden');

      const u1 = t1.mgr.subscribe('themes', () => undefined);
      const u2 = t2.mgr.subscribe('themes', () => undefined);
      expect(t1.mgr.getDiagnostics().role).toBe('leader');
      expect(openSources.filter(s => !s.closed)).toHaveLength(1);

      // User switches from Tab 1 to Tab 2: Tab 1 becomes hidden, Tab 2 becomes visible
      t1.vis.setVisibility('hidden');
      t2.vis.setVisibility('visible');
      vi.advanceTimersByTime(20);

      // Hidden Tab 1 abdicated cleanly and visible Tab 2 took over; still strictly 1 active SSE
      expect(t1.mgr.getDiagnostics()).toMatchObject({ role: 'follower', globalEventSources: 0 });
      expect(t2.mgr.getDiagnostics()).toMatchObject({ role: 'leader', globalEventSources: 1 });
      expect(openSources.filter(s => !s.closed)).toHaveLength(1);

      u1(); u2();
    } finally {
      vi.useRealTimers();
    }
  });

  it('recovers from abrupt leader crash (stale localStorage lease with no release message) via ping timeout failover', () => {
    vi.useFakeTimers();
    try {
      const bus = createFakeOriginBus();
      const originStorage = createSharedOriginStorage();
      const openSources: FakeEventSource[] = [];

      // Seed a stale/crashed leader lease still within TTL (e.g. crashed 1s ago without pagehide)
      originStorage.data.set('agentdock:global-sse-lease:v1', JSON.stringify({
        tabId: 'dead-tab-99',
        epoch: 5,
        visible: true,
        updatedAt: Date.now(),
        expiresAt: Date.now() + 9_000
      }));

      const win = new FakeWindowTarget();
      const storage = originStorage.attachWindow(win);
      const vis = createFakeVisibilityDoc('visible');

      const tab = createGlobalEventStreamManager({
        tabId: 'survivor-tab',
        createEventSource: url => {
          const es = new FakeEventSource(url);
          openSources.push(es);
          return es;
        },
        createBroadcastChannel: bus.createBroadcastChannel,
        locks: null,
        storage,
        doc: vis.doc,
        windowTarget: win as unknown as Window
      });

      const unsub = tab.subscribe('notifications', () => undefined);
      // Initially respects valid lease and probes dead leader
      expect(tab.getDiagnostics().role).toBe('follower');
      expect(openSources).toHaveLength(0);

      // No pong within pingTimeoutMs (600ms) -> survivor takes over promptly without waiting full 9s TTL!
      vi.advanceTimersByTime(650);
      expect(tab.getDiagnostics()).toMatchObject({ role: 'leader', globalEventSources: 1 });
      expect(openSources).toHaveLength(1);

      unsub();
    } finally {
      vi.useRealTimers();
    }
  });

  it('prevents split-brain when an isolated/throttled old leader wakes up after a higher-epoch leader took over', () => {
    vi.useFakeTimers();
    try {
      const bus = createFakeOriginBus();
      const originStorage = createSharedOriginStorage();
      const openSources: FakeEventSource[] = [];

      const win1 = new FakeWindowTarget();
      const storage1 = originStorage.attachWindow(win1);
      const vis1 = createFakeVisibilityDoc('hidden');

      const tab1 = createGlobalEventStreamManager({
        tabId: 'tab-old',
        createEventSource: url => {
          const es = new FakeEventSource(url);
          openSources.push(es);
          return es;
        },
        createBroadcastChannel: bus.createBroadcastChannel,
        locks: null,
        storage: storage1,
        doc: vis1.doc,
        windowTarget: win1 as unknown as Window
      });

      const u1 = tab1.subscribe('locale', () => undefined);
      expect(tab1.getDiagnostics().role).toBe('leader');
      expect(openSources).toHaveLength(1);

      // Simulate tab-new claiming epoch 4 directly in storage while tab-old was frozen
      originStorage.data.set('agentdock:global-sse-lease:v1', JSON.stringify({
        tabId: 'tab-new',
        epoch: 4,
        visible: true,
        updatedAt: Date.now(),
        expiresAt: Date.now() + 9_000
      }));

      // When tab-old's heartbeat timer wakes up, it detects higher-epoch lease and immediately demotes + closes its ES
      vi.advanceTimersByTime(2_600);
      expect(tab1.getDiagnostics()).toMatchObject({ role: 'follower', globalEventSources: 0 });
      expect(openSources[0]!.closed).toBe(true);

      u1();
    } finally {
      vi.useRealTimers();
    }
  });

  it('converges to 1 active EventSource even when 3 tabs cold-start simultaneously without seeing each other in storage', () => {
    vi.useFakeTimers();
    try {
      const bus = createFakeOriginBus();
      const openSources: FakeEventSource[] = [];

      // Deliberately give each tab a throwing localStorage so all 3 rely purely on BroadcastChannel election
      const brokenStorage: StorageLike = {
        getItem() { throw new Error('storage disabled'); },
        setItem() { throw new Error('storage disabled'); },
        removeItem() { throw new Error('storage disabled'); }
      };

      const makeTab = (tabId: string) => createGlobalEventStreamManager({
        tabId,
        createEventSource: url => {
          const es = new FakeEventSource(url);
          openSources.push(es);
          return es;
        },
        createBroadcastChannel: bus.createBroadcastChannel,
        locks: null,
        storage: brokenStorage,
        doc: createFakeVisibilityDoc('visible').doc,
        windowTarget: new FakeWindowTarget() as unknown as Window
      });

      const tA = makeTab('tab-a');
      const tB = makeTab('tab-b');
      const tC = makeTab('tab-c');

      const uA = tA.subscribe('notifications', () => undefined);
      const uB = tB.subscribe('notifications', () => undefined);
      const uC = tC.subscribe('notifications', () => undefined);

      vi.advanceTimersByTime(250);

      const leaders = [tA, tB, tC].filter(t => t.getDiagnostics().role === 'leader');
      expect(leaders).toHaveLength(1);
      expect(tA.getDiagnostics().role).toBe('leader'); // lexicographically smallest tabId wins deterministically
      expect(openSources.filter(s => !s.closed)).toHaveLength(1);

      uA(); uB(); uC();
    } finally {
      vi.useRealTimers();
    }
  });

  it('propagates agentdock:web-access-denied in lease mode without triggering a 401 failover storm', () => {
    vi.useFakeTimers();
    try {
      const bus = createFakeOriginBus();
      const originStorage = createSharedOriginStorage();
      const openSources: FakeEventSource[] = [];
      const win1 = new FakeWindowTarget();
      const win2 = new FakeWindowTarget();

      const tab1 = createGlobalEventStreamManager({
        tabId: 'tab-1',
        createEventSource: url => { const es = new FakeEventSource(url); openSources.push(es); return es; },
        createBroadcastChannel: bus.createBroadcastChannel,
        locks: null,
        storage: originStorage.attachWindow(win1),
        doc: createFakeVisibilityDoc('visible').doc,
        windowTarget: win1 as unknown as Window
      });
      const tab2 = createGlobalEventStreamManager({
        tabId: 'tab-2',
        createEventSource: url => { const es = new FakeEventSource(url); openSources.push(es); return es; },
        createBroadcastChannel: bus.createBroadcastChannel,
        locks: null,
        storage: originStorage.attachWindow(win2),
        doc: createFakeVisibilityDoc('visible').doc,
        windowTarget: win2 as unknown as Window
      });

      const u1 = tab1.subscribe('nodes', () => undefined);
      const u2 = tab2.subscribe('nodes', () => undefined);
      expect(openSources).toHaveLength(1);

      win1.dispatch('agentdock:web-access-denied');
      vi.advanceTimersByTime(10_000);

      expect(openSources).toHaveLength(1);
      expect(openSources[0]!.closed).toBe(true);
      expect(tab1.getDiagnostics().denied).toBe(true);
      expect(tab2.getDiagnostics().denied).toBe(true);

      u1(); u2();
    } finally {
      vi.useRealTimers();
    }
  });

  it('suspends direct fallback EventSource when hidden past grace window and resumes when visible again', () => {
    vi.useFakeTimers();
    try {
      const sources: FakeEventSource[] = [];
      const vis = createFakeVisibilityDoc('visible');
      const manager = createGlobalEventStreamManager({
        createEventSource: url => { const es = new FakeEventSource(url); sources.push(es); return es; },
        createBroadcastChannel: null,
        locks: null,
        doc: vis.doc,
        directHiddenSuspendGraceMs: 60_000,
        windowTarget: new FakeWindowTarget() as unknown as Window
      });

      const unsub = manager.subscribe('notifications', () => undefined);
      expect(sources).toHaveLength(1);
      expect(sources[0]!.closed).toBe(false);

      vis.setVisibility('hidden');
      vi.advanceTimersByTime(30_000);
      expect(sources[0]!.closed).toBe(false);

      vi.advanceTimersByTime(30_000);
      expect(sources[0]!.closed).toBe(true);
      expect(manager.getDiagnostics().globalEventSources).toBe(0);

      vis.setVisibility('visible');
      expect(sources).toHaveLength(2);
      expect(sources[1]!.closed).toBe(false);
      expect(manager.getDiagnostics().globalEventSources).toBe(1);

      unsub();
    } finally {
      vi.useRealTimers();
    }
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
