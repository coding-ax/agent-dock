import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GlobalEventFrame } from '../global-event-stream';

interface EffectRecord {
  deps: readonly unknown[] | undefined;
  cleanup: (() => void) | void;
}

const hookRuntime = {
  effectIndex: 0,
  effects: [] as EffectRecord[],
  pending: [] as Array<() => void>,
  reset() {
    for (const record of this.effects) {
      if (typeof record.cleanup === 'function') record.cleanup();
      record.cleanup = undefined;
    }
    this.effectIndex = 0;
    this.effects = [];
    this.pending = [];
  },
  render(fn: () => void) {
    this.effectIndex = 0;
    this.pending = [];
    fn();
    for (const run of this.pending) run();
    this.pending = [];
  }
};

const invalidateQueriesMock = vi.fn(async () => undefined);
const subscribedListeners = new Map<string, Set<(frame: GlobalEventFrame) => void>>();

vi.mock('react', async importOriginal => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useEffect(effect: () => (() => void) | void, deps?: readonly unknown[]) {
      const idx = hookRuntime.effectIndex++;
      const prev = hookRuntime.effects[idx];
      if (!prev) {
        const record: EffectRecord = { deps, cleanup: undefined };
        hookRuntime.effects[idx] = record;
        hookRuntime.pending.push(() => { record.cleanup = effect(); });
      }
    }
  };
});

vi.mock('@tanstack/react-query', () => ({
  useQuery: vi.fn(),
  useQueryClient: () => ({
    invalidateQueries: invalidateQueriesMock
  })
}));

vi.mock('../global-event-stream', () => ({
  subscribeGlobalChannel: (channel: string, listener: (frame: GlobalEventFrame) => void) => {
    let set = subscribedListeners.get(channel);
    if (!set) {
      set = new Set();
      subscribedListeners.set(channel, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
    };
  }
}));

import {
  NODE_HUB_LINKS_QUERY_KEY,
  NODE_PAIRINGS_QUERY_KEY,
  NODES_AGENTS_QUERY_KEY,
  NODES_QUERY_KEY,
  NODES_SESSIONS_QUERY_KEY,
  useNodesStream
} from './useNodes';

describe('useNodesStream multiplexed global SSE (#211)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    hookRuntime.reset();
    invalidateQueriesMock.mockClear();
    subscribedListeners.clear();
  });

  afterEach(() => {
    hookRuntime.reset();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('subscribes to global nodes channel without opening any standalone /api/nodes/stream EventSource', () => {
    const eventSourceCtor = vi.fn();
    vi.stubGlobal('EventSource', eventSourceCtor);
    vi.stubGlobal('window', {
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis)
    });
    vi.stubGlobal('document', {
      visibilityState: 'visible',
      addEventListener: vi.fn(),
      removeEventListener: vi.fn()
    });

    hookRuntime.render(() => {
      // Simulate both App.tsx and NodesSettingsPanel mounting simultaneously
      useNodesStream(true);
      useNodesStream(true);
    });

    expect(eventSourceCtor).not.toHaveBeenCalled();
    expect(subscribedListeners.get('nodes')?.size).toBe(2);

    // Emit node.updated through multiplexed global stream
    for (const listener of subscribedListeners.get('nodes') ?? []) {
      listener({ channel: 'nodes', event: 'node.updated', id: '1', data: { revision: 1 } });
    }
    vi.advanceTimersByTime(150);

    expect(invalidateQueriesMock).toHaveBeenCalledWith({ queryKey: NODES_QUERY_KEY });
    expect(invalidateQueriesMock).toHaveBeenCalledWith({ queryKey: NODES_SESSIONS_QUERY_KEY });
    expect(invalidateQueriesMock).toHaveBeenCalledWith({ queryKey: NODES_AGENTS_QUERY_KEY });
    expect(invalidateQueriesMock).toHaveBeenCalledWith({ queryKey: NODE_PAIRINGS_QUERY_KEY });
    expect(invalidateQueriesMock).not.toHaveBeenCalledWith({ queryKey: NODE_HUB_LINKS_QUERY_KEY });

    invalidateQueriesMock.mockClear();
    for (const listener of subscribedListeners.get('nodes') ?? []) {
      listener({ channel: 'nodes', event: 'hub_link.updated', id: '2', data: { revision: 2 } });
    }
    vi.advanceTimersByTime(150);
    expect(invalidateQueriesMock).toHaveBeenCalledWith({ queryKey: NODE_HUB_LINKS_QUERY_KEY });

    hookRuntime.reset();
    expect(subscribedListeners.get('nodes')?.size).toBe(0);
  });
});
