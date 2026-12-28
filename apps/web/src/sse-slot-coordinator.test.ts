import { describe, expect, it, vi } from 'vitest';
import type { BroadcastChannelLike, StorageLike } from './global-event-stream';
import {
  createManagedStreamLifecycle,
  MAX_HTTP1_EXTERNAL_SSE_SLOTS,
  type ManagedStreamDocumentLike,
  type ManagedStreamWindowLike
} from './sse-slot-coordinator';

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

class FakeWindow implements ManagedStreamWindowLike {
  readonly listeners = new Map<string, Set<EventListenerOrEventListenerObject>>();
  readonly location: { protocol: string };

  constructor(protocol: 'http:' | 'https:' = 'http:') {
    this.location = { protocol };
  }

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

function createSharedOriginStorage() {
  const map = new Map<string, string>();
  const windows = new Set<FakeWindow>();

  return {
    attach(win: FakeWindow): StorageLike {
      windows.add(win);
      return {
        getItem: key => map.get(key) ?? null,
        setItem: (key, value) => {
          const oldValue = map.get(key) ?? null;
          map.set(key, value);
          for (const peer of windows) {
            if (peer === win) continue;
            peer.dispatch('storage', { key, oldValue, newValue: value } as unknown as Event);
          }
        },
        removeItem: key => {
          const oldValue = map.get(key) ?? null;
          map.delete(key);
          for (const peer of windows) {
            if (peer === win) continue;
            peer.dispatch('storage', { key, oldValue, newValue: null } as unknown as Event);
          }
        }
      };
    }
  };
}

function createFakeTabEnv(
  bus: ReturnType<typeof createFakeOriginBus>,
  originStorage: ReturnType<typeof createSharedOriginStorage>,
  opts: {
    slotId: string;
    protocol?: 'http:' | 'https:';
    visible?: boolean;
    focused?: boolean;
    kind?: 'session' | 'board';
    clock: { now: number };
  }
) {
  let visibilityState: DocumentVisibilityState = opts.visible === false ? 'hidden' : 'visible';
  let focused = opts.focused ?? (visibilityState === 'visible');
  const docListeners = new Set<() => void>();
  const doc: ManagedStreamDocumentLike = {
    get visibilityState() { return visibilityState; },
    hasFocus: () => focused,
    addEventListener: (_t, fn) => { docListeners.add(fn); },
    removeEventListener: (_t, fn) => { docListeners.delete(fn); }
  };
  const win = new FakeWindow(opts.protocol ?? 'http:');
  const storage = originStorage.attach(win);
  const onSuspend = vi.fn();
  const onResume = vi.fn();

  const lifecycle = createManagedStreamLifecycle({
    kind: opts.kind ?? 'session',
    slotId: opts.slotId,
    doc,
    win,
    storage,
    createBroadcastChannel: bus.createBroadcastChannel,
    now: () => opts.clock.now,
    onSuspend,
    onResume
  });

  return {
    lifecycle,
    onSuspend,
    onResume,
    setHidden() {
      visibilityState = 'hidden';
      focused = false;
      win.dispatch('blur');
      for (const fn of [...docListeners]) fn();
    },
    setVisible(isFocused = true) {
      visibilityState = 'visible';
      focused = isFocused;
      for (const fn of [...docListeners]) fn();
      if (isFocused) win.dispatch('focus');
    },
    setFocused(next: boolean) {
      focused = next;
      win.dispatch(next ? 'focus' : 'blur');
    }
  };
}

describe('createManagedStreamLifecycle (#211)', () => {
  it('preserves full 15s hidden grace for a single tab when no peer tab is competing', () => {
    vi.useFakeTimers();
    try {
      const bus = createFakeOriginBus();
      const storage = createSharedOriginStorage();
      const clock = { now: 1_000 };

      const tab1 = createFakeTabEnv(bus, storage, { slotId: 'slot-1', clock });
      expect(tab1.lifecycle.isActive()).toBe(true);

      tab1.setHidden();
      vi.advanceTimersByTime(10_000);
      expect(tab1.lifecycle.isActive()).toBe(true);
      expect(tab1.onSuspend).not.toHaveBeenCalled();

      vi.advanceTimersByTime(5_000);
      expect(tab1.lifecycle.isActive()).toBe(false);
      expect(tab1.onSuspend).toHaveBeenCalledTimes(1);

      tab1.setVisible(true);
      expect(tab1.lifecycle.isActive()).toBe(true);
      expect(tab1.onResume).toHaveBeenCalledTimes(1);

      tab1.lifecycle.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('immediately suspends hidden peer tab when a new tab activates, keeping active external SSEs at 1 across rapid tab opens', () => {
    vi.useFakeTimers();
    try {
      const bus = createFakeOriginBus();
      const storage = createSharedOriginStorage();
      const clock = { now: 1_000 };

      const tab1 = createFakeTabEnv(bus, storage, { slotId: 'slot-1', clock });
      expect(tab1.lifecycle.isActive()).toBe(true);

      // User opens Tab 2 (Tab 1 becomes hidden, Tab 2 becomes visible)
      clock.now += 500;
      tab1.setHidden();
      const tab2 = createFakeTabEnv(bus, storage, { slotId: 'slot-2', clock });

      // Tab 1 yields immediately without waiting 15s!
      expect(tab1.lifecycle.isActive()).toBe(false);
      expect(tab1.onSuspend).toHaveBeenCalledTimes(1);
      expect(tab2.lifecycle.isActive()).toBe(true);

      // User middle-clicks Tab 3 & Tab 4 in the background: neither opens a session SSE while hidden
      clock.now += 500;
      const tab3Bg = createFakeTabEnv(bus, storage, { slotId: 'slot-3', visible: false, focused: false, clock });
      const tab4Bg = createFakeTabEnv(bus, storage, { slotId: 'slot-4', visible: false, focused: false, clock });
      expect(tab3Bg.lifecycle.isActive()).toBe(false);
      expect(tab4Bg.lifecycle.isActive()).toBe(false);

      // Switching to Tab 3 suspends Tab 2 and activates Tab 3 immediately
      clock.now += 500;
      tab2.setHidden();
      tab3Bg.setVisible(true);
      expect(tab2.lifecycle.isActive()).toBe(false);
      expect(tab3Bg.lifecycle.isActive()).toBe(true);
      expect(tab3Bg.onResume).toHaveBeenCalledTimes(1);

      const totalActive = [tab1, tab2, tab3Bg, tab4Bg].filter(t => t.lifecycle.isActive()).length;
      expect(totalActive).toBe(1);

      tab1.lifecycle.dispose();
      tab2.lifecycle.dispose();
      tab3Bg.lifecycle.dispose();
      tab4Bg.lifecycle.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('caps simultaneously visible tabs on plain http: to MAX_HTTP1_EXTERNAL_SSE_SLOTS (3) and reclaims seamlessly on focus or close', () => {
    vi.useFakeTimers();
    try {
      const bus = createFakeOriginBus();
      const storage = createSharedOriginStorage();
      const clock = { now: 1_000 };

      const w1 = createFakeTabEnv(bus, storage, { slotId: 'win-1', visible: true, focused: true, clock });
      clock.now += 1_000;
      w1.setFocused(false);
      const w2 = createFakeTabEnv(bus, storage, { slotId: 'win-2', visible: true, focused: true, clock });
      clock.now += 1_000;
      w2.setFocused(false);
      const w3 = createFakeTabEnv(bus, storage, { slotId: 'win-3', visible: true, focused: true, clock });

      expect([w1, w2, w3].filter(w => w.lifecycle.isActive())).toHaveLength(MAX_HTTP1_EXTERNAL_SSE_SLOTS);

      // Open 4th & 5th simultaneously visible windows on plain http:
      clock.now += 1_000;
      w3.setFocused(false);
      const w4 = createFakeTabEnv(bus, storage, { slotId: 'win-4', visible: true, focused: true, clock });
      expect(w1.lifecycle.isActive()).toBe(false); // oldest unfocused window evicted
      expect(w1.onSuspend).toHaveBeenCalledTimes(1);
      expect([w1, w2, w3, w4].filter(w => w.lifecycle.isActive())).toHaveLength(3);

      clock.now += 1_000;
      w4.setFocused(false);
      const w5 = createFakeTabEnv(bus, storage, { slotId: 'win-5', visible: true, focused: true, clock });
      expect(w2.lifecycle.isActive()).toBe(false);
      expect([w1, w2, w3, w4, w5].filter(w => w.lifecycle.isActive())).toHaveLength(3);

      // Focusing w1 immediately reclaims a slot and evicts w3 (oldest active unfocused)
      clock.now += 1_000;
      w5.setFocused(false);
      w1.setFocused(true);
      expect(w1.lifecycle.isActive()).toBe(true);
      expect(w1.onResume).toHaveBeenCalledTimes(1);
      expect(w3.lifecycle.isActive()).toBe(false);
      expect([w1, w2, w3, w4, w5].filter(w => w.lifecycle.isActive())).toHaveLength(3);

      // Closing w5 frees a slot -> one of the yielded visible windows automatically reclaims it
      w5.lifecycle.dispose();
      expect([w1, w2, w3, w4].filter(w => w.lifecycle.isActive())).toHaveLength(3);

      w1.lifecycle.dispose();
      w2.lifecycle.dispose();
      w3.lifecycle.dispose();
      w4.lifecycle.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not cap simultaneously visible windows over https: (HTTP/2 multiplexing)', () => {
    vi.useFakeTimers();
    try {
      const bus = createFakeOriginBus();
      const storage = createSharedOriginStorage();
      const clock = { now: 1_000 };

      const tabs = [1, 2, 3, 4, 5].map(i => {
        clock.now += 100;
        return createFakeTabEnv(bus, storage, {
          slotId: `https-${i}`,
          protocol: 'https:',
          visible: true,
          focused: i === 5,
          clock
        });
      });

      expect(tabs.filter(t => t.lifecycle.isActive())).toHaveLength(5);
      for (const tab of tabs) tab.lifecycle.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});
