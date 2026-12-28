import { QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DockEvent } from './api';
import {
  createGlobalEventStreamManager,
  type EventSourceLike,
  type GlobalEventFrame
} from './global-event-stream';
import {
  createRealtimeWsClient,
  DEFAULT_REALTIME_WS_PATH,
  resetRealtimeWsClientForTest,
  resolveRealtimeWsUrl,
  WS_READY_CLOSED,
  WS_READY_CONNECTING,
  WS_READY_OPEN,
  type RealtimeTransportMode,
  type RealtimeWsWindowLike,
  type WebSocketLike
} from './realtime-ws-client';

class FakeWebSocket implements WebSocketLike {
  readyState: number = WS_READY_CONNECTING;
  readonly sent: unknown[] = [];
  closedWith: Array<{ code?: number; reason?: string }> = [];
  private readonly listeners = new Map<string, Set<EventListenerOrEventListenerObject>>();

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

  send(data: string): void {
    this.sent.push(JSON.parse(data));
  }

  close(code?: number, reason?: string): void {
    if (this.readyState === WS_READY_CLOSED) return;
    this.readyState = WS_READY_CLOSED;
    this.closedWith.push({ code, reason });
    this.dispatch('close', { code: code ?? 1000, reason: reason ?? '' });
  }

  /** 模拟半开死连接：调用 close 不触发 close 事件 */
  closeSilently(): void {
    this.readyState = WS_READY_CLOSED;
  }

  triggerOpen(): void {
    this.readyState = WS_READY_OPEN;
    this.dispatch('open', {});
  }

  triggerMessage(payload: unknown): void {
    this.dispatch('message', { data: JSON.stringify(payload) });
  }

  triggerError(): void {
    this.dispatch('error', {});
  }

  triggerClose(code = 1006, reason = ''): void {
    this.readyState = WS_READY_CLOSED;
    this.dispatch('close', { code, reason });
  }

  private dispatch(type: string, event: Record<string, unknown>): void {
    for (const listener of [...(this.listeners.get(type) ?? [])]) {
      if (typeof listener === 'function') listener(event as unknown as Event);
      else listener.handleEvent(event as unknown as Event);
    }
  }
}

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

class FakeWindow implements RealtimeWsWindowLike {
  readonly listeners = new Map<string, Set<EventListenerOrEventListenerObject>>();
  location?: RealtimeWsWindowLike['location'];
  WebSocket?: new (url: string) => WebSocketLike;

  constructor(location?: RealtimeWsWindowLike['location']) {
    this.location = location;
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

  dispatch(type: string, event: Record<string, unknown> = {}): void {
    for (const listener of [...(this.listeners.get(type) ?? [])]) {
      if (typeof listener === 'function') listener(event as unknown as Event);
      else listener.handleEvent(event as unknown as Event);
    }
  }
}

describe('resolveRealtimeWsUrl automatic protocol & subpath detection', () => {
  it('maps http: -> ws: and https: -> wss: across LAN IP, localhost, IPv6, custom ports, Tailscale, and Cloudflare Tunnel', () => {
    expect(resolveRealtimeWsUrl({
      location: { protocol: 'http:', host: '192.168.1.50:4310', pathname: '/sessions/ses_1' }
    })).toBe('ws://192.168.1.50:4310/api/events/ws');

    expect(resolveRealtimeWsUrl({
      location: { protocol: 'https:', host: '192.168.1.50:8443', pathname: '/' }
    })).toBe('wss://192.168.1.50:8443/api/events/ws');

    expect(resolveRealtimeWsUrl({
      location: { protocol: 'http:', host: 'localhost:4310', pathname: '/' }
    })).toBe('ws://localhost:4310/api/events/ws');

    expect(resolveRealtimeWsUrl({
      location: { protocol: 'http:', host: '[::1]:4310', pathname: '/' }
    })).toBe('ws://[::1]:4310/api/events/ws');

    expect(resolveRealtimeWsUrl({
      location: { protocol: 'https:', host: 'macbook.tail1234.ts.net', pathname: '/boards/default' }
    })).toBe('wss://macbook.tail1234.ts.net/api/events/ws');

    expect(resolveRealtimeWsUrl({
      location: { protocol: 'https:', host: 'bright-fox.trycloudflare.com', pathname: '/' }
    })).toBe('wss://bright-fox.trycloudflare.com/api/events/ws');
  });

  it('supports reverse-proxy subpaths via basePath, <base href>, and relative paths', () => {
    expect(resolveRealtimeWsUrl({
      location: { protocol: 'https:', host: 'proxy.corp.local', pathname: '/agentdock/sessions/s1' },
      basePath: '/agentdock/'
    })).toBe('wss://proxy.corp.local/agentdock/api/events/ws');

    expect(resolveRealtimeWsUrl({
      location: { protocol: 'http:', host: '192.168.1.88:8080', pathname: '/dock/boards/b1' },
      baseHref: '/dock/'
    })).toBe('ws://192.168.1.88:8080/dock/api/events/ws');

    expect(resolveRealtimeWsUrl({
      location: { protocol: 'https:', host: 'proxy.corp.local', pathname: '/sub/index.html' },
      path: 'api/events/ws'
    })).toBe('wss://proxy.corp.local/sub/api/events/ws');

    expect(resolveRealtimeWsUrl({ path: 'https://edge.example.com:8443/prefix/api/events/ws' })).toBe(
      'wss://edge.example.com:8443/prefix/api/events/ws'
    );
  });

  it('returns null on non-HTTP(S) protocols or missing location so callers fall back cleanly to SSE', () => {
    expect(resolveRealtimeWsUrl({ location: { protocol: 'file:', host: '', pathname: '/app/index.html' } })).toBeNull();
    expect(resolveRealtimeWsUrl({ location: { protocol: 'chrome-extension:', host: 'abc', pathname: '/' } })).toBeNull();
    expect(resolveRealtimeWsUrl({ location: null })).toBeNull();
    expect(DEFAULT_REALTIME_WS_PATH).toBe('/api/events/ws');
  });
});

describe('createRealtimeWsClient multiplexing, heartbeat, reconnect, and SSE fallback', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetRealtimeWsClientForTest();
  });

  afterEach(() => {
    resetRealtimeWsClientForTest();
    vi.useRealTimers();
  });

  it('multiplexes global, multiple split-screen sessions, and board over 1 WebSocket and closes cleanly when last subscriber leaves', () => {
    const sockets: FakeWebSocket[] = [];
    const win = new FakeWindow({ protocol: 'http:', host: '192.168.1.25:4310', pathname: '/' });
    const client = createRealtimeWsClient({
      win,
      createWebSocket: url => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws;
      }
    });

    const globalFrames: GlobalEventFrame[] = [];
    const s1Events: Array<{ event: string; seq?: number }> = [];
    const s2Events: Array<{ event: string; seq?: number }> = [];
    const boardEvents: string[] = [];

    const unsubGlobal = client.subscribeGlobal({
      channels: ['notifications', 'themes', 'locale', 'nodes'],
      onFrame: frame => globalFrames.push(frame)
    });
    const unsubS1 = client.subscribeSession({
      sessionId: 'ses_1',
      getAfter: () => 10,
      onEvent: (event, _data, seq) => s1Events.push({ event, seq })
    });
    const unsubS2 = client.subscribeSession({
      sessionId: 'ses_2',
      getAfter: () => 5,
      onEvent: (event, _data, seq) => s2Events.push({ event, seq })
    });
    const unsubBoard = client.subscribeBoard({
      boardId: 'b_main',
      getAfter: () => 2,
      onEvent: event => boardEvents.push(event)
    });

    // Strictly ONE WebSocket created for all 4 subscriptions
    expect(sockets).toHaveLength(1);
    const ws = sockets[0]!;
    expect(ws.url).toBe('ws://192.168.1.25:4310/api/events/ws');
    expect(client.getMode()).toBe('ws-connecting');

    ws.triggerOpen();
    expect(client.getMode()).toBe('ws');
    expect(ws.sent).toHaveLength(4);
    const subGlobalId = (ws.sent[0] as { subId: string }).subId;
    const subS1Id = (ws.sent[1] as { subId: string }).subId;
    const subS2Id = (ws.sent[2] as { subId: string }).subId;
    const subBoardId = (ws.sent[3] as { subId: string }).subId;

    expect(ws.sent[1]).toMatchObject({ type: 'subscribe', topic: 'session', sessionId: 'ses_1', after: 10 });
    expect(ws.sent[2]).toMatchObject({ type: 'subscribe', topic: 'session', sessionId: 'ses_2', after: 5 });
    expect(ws.sent[3]).toMatchObject({ type: 'subscribe', topic: 'board', boardId: 'b_main', after: 2 });

    // Deliver multiplexed frames to each target subscriber
    ws.triggerMessage({ type: 'event', subId: subGlobalId, topic: 'global', channel: 'locale', event: 'locale.updated', data: { locale: 'en-US' } });
    ws.triggerMessage({ type: 'event', subId: subS1Id, topic: 'session', event: 'text', seq: 11, data: { sequence: 11 } });
    ws.triggerMessage({ type: 'event', subId: subS2Id, topic: 'session', event: 'thinking', seq: 6, data: { sequence: 6 } });
    ws.triggerMessage({ type: 'event', subId: subBoardId, topic: 'board', event: 'board.mutated', id: '3', seq: 3, data: { seq: 3 } });

    expect(globalFrames).toHaveLength(1);
    expect(s1Events).toEqual([{ event: 'text', seq: 11 }]);
    expect(s2Events).toEqual([{ event: 'thinking', seq: 6 }]);
    expect(boardEvents).toEqual(['board.mutated']);

    // Unsubscribing one sends unsubscribe without closing WS
    unsubS2();
    expect(ws.sent.at(-1)).toEqual({ type: 'unsubscribe', subId: subS2Id });
    expect(ws.readyState).toBe(WS_READY_OPEN);

    // Unsubscribing all remaining cleanly closes WS
    unsubGlobal();
    unsubS1();
    unsubBoard();
    expect(ws.readyState).toBe(WS_READY_CLOSED);
    expect(client.getMode()).toBe('idle');
    expect(client.getDiagnostics().activeSubscriptions).toBe(0);
    client.dispose();
  });

  it('immediately falls back to SSE on initial handshake failure (proxy reject / timeout) with cooldown preventing retry storms', () => {
    const sockets: FakeWebSocket[] = [];
    const modes: RealtimeTransportMode[] = [];
    const win = new FakeWindow({ protocol: 'http:', host: '192.168.1.25:4310', pathname: '/' });

    const client = createRealtimeWsClient({
      win,
      handshakeTimeoutMs: 2_000,
      fallbackCooldownMs: 30_000,
      createWebSocket: url => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws;
      }
    });
    client.onModeChange(m => modes.push(m));

    const unsub1 = client.subscribeGlobal({ onFrame: () => {} });
    expect(sockets).toHaveLength(1);

    // Reverse proxy rejects HTTP Upgrade (400/502) -> close before open
    sockets[0]!.triggerError();
    sockets[0]!.triggerClose(1006);

    expect(client.getMode()).toBe('sse-fallback');
    expect(client.getDiagnostics().fallbackReason).toBe('handshake_failed');
    expect(modes).toEqual(['ws-connecting', 'sse-fallback']);

    // Additional subscriptions during cooldown MUST NOT retry WS
    const unsub2 = client.subscribeSession({ sessionId: 'ses_cool', getAfter: () => 0, onEvent: () => {} });
    expect(sockets).toHaveLength(1);

    // Even after 20s (< 30s cooldown), still no WS spam
    vi.advanceTimersByTime(20_000);
    expect(sockets).toHaveLength(1);
    expect(client.getMode()).toBe('sse-fallback');

    // At 30s cooldown expiry, a silent background probe runs WITHOUT leaving sse-fallback
    vi.advanceTimersByTime(10_000);
    expect(sockets).toHaveLength(2);
    expect(client.getMode()).toBe('sse-fallback');

    // If probe ALSO fails (proxy still doesn't support WS), SSE stays completely uninterrupted and cooldown backs off to 60s
    sockets[1]!.triggerClose(1006);
    expect(client.getMode()).toBe('sse-fallback');
    vi.advanceTimersByTime(59_000);
    expect(sockets).toHaveLength(2);
    vi.advanceTimersByTime(1_000);
    expect(sockets).toHaveLength(3);

    // If proxy is fixed and 3rd probe opens, seamlessly promotes back to WS!
    sockets[2]!.triggerOpen();
    expect(client.getMode()).toBe('ws');
    expect(client.getDiagnostics().fallbackReason).toBeNull();
    expect(sockets[2]!.sent.some(msg => (msg as { topic?: string }).topic === 'session')).toBe(true);

    unsub1();
    unsub2();
    client.dispose();
  });

  it('falls back on handshake timeout when proxy hangs HTTP Upgrade', () => {
    const sockets: FakeWebSocket[] = [];
    const win = new FakeWindow({ protocol: 'https:', host: 'proxy.example.com', pathname: '/' });
    const client = createRealtimeWsClient({
      win,
      handshakeTimeoutMs: 1_500,
      fallbackCooldownMs: 60_000,
      createWebSocket: url => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws;
      }
    });

    const unsub = client.subscribeGlobal({ onFrame: () => {} });
    expect(sockets[0]!.url).toBe('wss://proxy.example.com/api/events/ws');
    expect(client.getMode()).toBe('ws-connecting');

    vi.advanceTimersByTime(1_500);
    expect(client.getMode()).toBe('sse-fallback');
    expect(client.getDiagnostics().fallbackReason).toBe('handshake_timeout');

    unsub();
    client.dispose();
  });

  it('reconnects with exponential backoff and latest after cursor after post-open drops, falling back to SSE only after consecutive handshake failures', () => {
    const sockets: FakeWebSocket[] = [];
    const win = new FakeWindow({ protocol: 'http:', host: '192.168.1.99:4310', pathname: '/' });
    const client = createRealtimeWsClient({
      win,
      initialReconnectDelayMs: 500,
      maxReconnectDelayMs: 4_000,
      maxReconnectHandshakeFailures: 3,
      heartbeatIntervalMs: 0,
      createWebSocket: url => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws;
      }
    });

    let cursor = 10;
    const onReconnect = vi.fn();
    const unsub = client.subscribeSession({
      sessionId: 'ses_resume',
      getAfter: () => cursor,
      onEvent: (_evt, _data, seq) => {
        if (typeof seq === 'number') cursor = Math.max(cursor, seq);
      },
      onReconnect
    });

    // Initial open succeeds
    sockets[0]!.triggerOpen();
    expect(onReconnect).not.toHaveBeenCalled();
    const subId = (sockets[0]!.sent[0] as { subId: string }).subId;
    sockets[0]!.triggerMessage({ type: 'event', subId, topic: 'session', event: 'text', seq: 15, data: { sequence: 15 } });
    expect(cursor).toBe(15);

    // Network blip drops established WS -> enters ws-reconnecting (NOT sse-fallback!)
    sockets[0]!.triggerClose(1006);
    expect(client.getMode()).toBe('ws-reconnecting');

    vi.advanceTimersByTime(500);
    expect(sockets).toHaveLength(2);
    sockets[1]!.triggerOpen();
    expect(client.getMode()).toBe('ws');
    expect(onReconnect).toHaveBeenCalledTimes(1);
    expect(sockets[1]!.sent[0]).toMatchObject({ type: 'subscribe', topic: 'session', sessionId: 'ses_resume', after: 15 });

    // Now simulate server/proxy breaking WS Upgrade: 3 consecutive handshake failures -> sse-fallback
    sockets[1]!.triggerClose(1006);
    vi.advanceTimersByTime(500); // attempt 1
    sockets[2]!.triggerClose(1006);
    expect(client.getMode()).toBe('ws-reconnecting');

    vi.advanceTimersByTime(1_000); // attempt 2
    sockets[3]!.triggerClose(1006);
    expect(client.getMode()).toBe('ws-reconnecting');

    vi.advanceTimersByTime(2_000); // attempt 3
    sockets[4]!.triggerClose(1006);
    expect(client.getMode()).toBe('sse-fallback');
    expect(client.getDiagnostics().fallbackReason).toBe('reconnect_exhausted');

    unsub();
    client.dispose();
  });

  it('detects half-open connections via client ping/pong heartbeat and forces reconnect', () => {
    const sockets: FakeWebSocket[] = [];
    const win = new FakeWindow({ protocol: 'http:', host: '192.168.1.99:4310', pathname: '/' });
    const client = createRealtimeWsClient({
      win,
      heartbeatIntervalMs: 5_000,
      pongTimeoutMs: 2_000,
      initialReconnectDelayMs: 500,
      createWebSocket: url => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws;
      }
    });

    const unsub = client.subscribeGlobal({ onFrame: () => {} });
    sockets[0]!.triggerOpen();

    // First ping answered with pong -> stays connected
    vi.advanceTimersByTime(5_000);
    expect(sockets[0]!.sent.at(-1)).toMatchObject({ type: 'ping' });
    sockets[0]!.triggerMessage({ type: 'pong' });
    vi.advanceTimersByTime(2_000);
    expect(client.getMode()).toBe('ws');

    // Second ping goes unanswered (half-open dead link) -> closed & reconnect scheduled
    vi.advanceTimersByTime(3_000);
    expect(sockets[0]!.sent.at(-1)).toMatchObject({ type: 'ping' });
    vi.advanceTimersByTime(2_000);
    expect(client.getMode()).toBe('ws-reconnecting');

    vi.advanceTimersByTime(500);
    expect(sockets).toHaveLength(2);
    sockets[1]!.triggerOpen();
    expect(client.getMode()).toBe('ws');

    unsub();
    client.dispose();
  });

  it('stops cleanly on access denied and pagehide without triggering SSE fallback, and resumes on pageshow(persisted)', () => {
    const sockets: FakeWebSocket[] = [];
    const win = new FakeWindow({ protocol: 'http:', host: '192.168.1.10:4310', pathname: '/' });
    const client = createRealtimeWsClient({
      win,
      heartbeatIntervalMs: 0,
      createWebSocket: url => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws;
      }
    });

    const unsub = client.subscribeGlobal({ onFrame: () => {} });
    sockets[0]!.triggerOpen();
    expect(client.getMode()).toBe('ws');

    // Tab enters bfcache / closes -> WS closed immediately, does NOT switch to SSE fallback
    win.dispatch('pagehide', { persisted: true });
    expect(sockets[0]!.readyState).toBe(WS_READY_CLOSED);
    expect(client.getMode()).not.toBe('sse-fallback');

    // Restoring from bfcache reconnects WS cleanly
    win.dispatch('pageshow', { persisted: true });
    expect(sockets).toHaveLength(2);
    sockets[1]!.triggerOpen();
    expect(client.getMode()).toBe('ws');

    // 401/403 denied stops WS and refuses to open SSE fallback
    win.dispatch('agentdock:web-access-denied');
    expect(sockets[1]!.readyState).toBe(WS_READY_CLOSED);
    expect(client.getDiagnostics().denied).toBe(true);
    expect(client.getMode()).toBe('idle');

    unsub();
    client.dispose();
  });

  it('integrates with createGlobalEventStreamManager: WS-first (0 EventSources) -> handshake fail -> seamless SSE fallback -> cooldown WS recovery', () => {
    const sockets: FakeWebSocket[] = [];
    const sources: FakeEventSource[] = [];
    const win = new FakeWindow({ protocol: 'http:', host: '192.168.1.77:4310', pathname: '/' });

    const wsClient = createRealtimeWsClient({
      win,
      fallbackCooldownMs: 10_000,
      heartbeatIntervalMs: 0,
      createWebSocket: url => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws;
      }
    });

    const globalMgr = createGlobalEventStreamManager({
      realtimeClient: wsClient,
      createEventSource: url => {
        const es = new FakeEventSource(url);
        sources.push(es);
        return es;
      },
      createBroadcastChannel: null,
      locks: null,
      doc: null,
      windowTarget: win as unknown as Window
    });

    const received: GlobalEventFrame[] = [];
    const unsub = globalMgr.subscribe('notifications', frame => received.push(frame));

    // WS-first: 1 WS connecting, 0 EventSources!
    expect(sockets).toHaveLength(1);
    expect(sources).toHaveLength(0);
    expect(globalMgr.getDiagnostics()).toMatchObject({
      transport: 'ws',
      role: 'ws',
      globalEventSources: 0,
      totalEventSources: 0
    });

    // WS handshake rejected -> seamlessly activates SSE fallback!
    sockets[0]!.triggerClose(1006);
    expect(sources).toHaveLength(1);
    expect(globalMgr.getDiagnostics()).toMatchObject({
      transport: 'sse',
      globalEventSources: 1,
      totalEventSources: 1
    });

    // Events delivered via SSE fallback work identically
    sources[0]!.emit('mux', { channel: 'notifications', event: 'notification', id: 'n1', data: { id: 'n1' } });
    expect(received).toHaveLength(1);
    expect(received[0]!.id).toBe('n1');

    // After cooldown expires and WS probe succeeds -> closes SSE and returns to WS (0 EventSources)!
    vi.advanceTimersByTime(10_000);
    expect(sockets).toHaveLength(2);
    sockets[1]!.triggerOpen();
    expect(sources[0]!.closed).toBe(true);
    expect(globalMgr.getDiagnostics()).toMatchObject({
      transport: 'ws',
      role: 'ws',
      globalEventSources: 0,
      totalEventSources: 0
    });

    const subId = (sockets[1]!.sent[0] as { subId: string }).subId;
    sockets[1]!.triggerMessage({
      type: 'event',
      subId,
      topic: 'global',
      channel: 'notifications',
      event: 'notification',
      id: 'n2',
      data: { id: 'n2' }
    });
    expect(received.map(f => f.id)).toEqual(['n1', 'n2']);

    unsub();
    globalMgr.dispose();
    wsClient.dispose();
  });

  it('keeps DockEvent sequence continuity when switching a session subscriber from WS to SSE fallback', async () => {
    // Verify pure cursor handoff semantics with QueryClient cache
    const queryClient = new QueryClient();
    const sessionId = 'ses_handoff';
    queryClient.setQueryData<DockEvent[]>(['events', sessionId], [
      { id: 'e1', sequence: 1, type: 'text', timestamp: '2026-12-28T00:00:00Z', data: { text: 'one' } },
      { id: 'e2', sequence: 2, type: 'text', timestamp: '2026-12-28T00:00:01Z', data: { text: 'two' } }
    ]);

    const sockets: FakeWebSocket[] = [];
    const win = new FakeWindow({ protocol: 'http:', host: '192.168.1.50:4310', pathname: '/' });
    const client = createRealtimeWsClient({
      win,
      maxReconnectHandshakeFailures: 1,
      initialReconnectDelayMs: 100,
      heartbeatIntervalMs: 0,
      createWebSocket: url => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws;
      }
    });

    let lastSeq = 2;
    const seen: number[] = [];
    let fallbackTriggeredAtCursor: number | null = null;

    client.onModeChange(mode => {
      if (mode === 'sse-fallback') {
        fallbackTriggeredAtCursor = lastSeq;
      }
    });

    const unsub = client.subscribeSession({
      sessionId,
      getAfter: () => lastSeq,
      onEvent: (_evt, data) => {
        const seq = (data as { sequence?: number })?.sequence;
        if (typeof seq === 'number') {
          lastSeq = Math.max(lastSeq, seq);
          seen.push(seq);
        }
      }
    });

    sockets[0]!.triggerOpen();
    const subId = (sockets[0]!.sent[0] as { subId: string }).subId;
    sockets[0]!.triggerMessage({ type: 'event', subId, topic: 'session', event: 'text', seq: 3, data: { sequence: 3 } });
    sockets[0]!.triggerMessage({ type: 'event', subId, topic: 'session', event: 'text', seq: 4, data: { sequence: 4 } });
    expect(seen).toEqual([3, 4]);

    // Disconnect + reconnect handshake fails -> fallback cursor starts right at seq 4!
    sockets[0]!.triggerClose(1006);
    vi.advanceTimersByTime(100);
    sockets[1]!.triggerClose(1006);
    expect(client.getMode()).toBe('sse-fallback');
    expect(fallbackTriggeredAtCursor).toBe(4);

    unsub();
    client.dispose();
    queryClient.clear();
  });

  it('degrades to SSE fallback when a proxy accepts 101 open then repeatedly drops or blackholes the connection', () => {
    const sockets: FakeWebSocket[] = [];
    const win = new FakeWindow({ protocol: 'http:', host: '192.168.1.50:4310', pathname: '/' });
    const client = createRealtimeWsClient({
      win,
      initialReconnectDelayMs: 200,
      maxReconnectHandshakeFailures: 3,
      minHealthyConnectionMs: 5_000,
      heartbeatIntervalMs: 0,
      createWebSocket: url => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws;
      }
    });

    const unsub = client.subscribeGlobal({ onFrame: () => {} });

    // Attempt 1: proxy accepts 101 (open) then drops after 100ms with 0 server frames
    sockets[0]!.triggerOpen();
    vi.advanceTimersByTime(100);
    sockets[0]!.triggerClose(1006);
    expect(client.getMode()).toBe('ws-reconnecting');

    // Attempt 2: same immediate post-open drop
    vi.advanceTimersByTime(200);
    sockets[1]!.triggerOpen();
    vi.advanceTimersByTime(100);
    sockets[1]!.triggerClose(1006);
    expect(client.getMode()).toBe('ws-reconnecting');

    // Attempt 3: 3rd rapid unstable drop -> degrades cleanly to SSE fallback instead of flapping forever!
    vi.advanceTimersByTime(200);
    sockets[2]!.triggerOpen();
    vi.advanceTimersByTime(100);
    sockets[2]!.triggerClose(1006);
    expect(client.getMode()).toBe('sse-fallback');
    expect(client.getDiagnostics().fallbackReason).toBe('unstable_connection');

    unsub();
    client.dispose();
  });

  it('immediately degrades to SSE when WebSocket constructor throws (CSP / mixed-content / browser restriction)', () => {
    const win = new FakeWindow({ protocol: 'https:', host: 'strict.corp.local', pathname: '/' });
    const client = createRealtimeWsClient({
      win,
      createWebSocket: () => {
        throw new Error('Blocked by Content Security Policy');
      }
    });

    const unsub = client.subscribeGlobal({ onFrame: () => {} });
    expect(client.getMode()).toBe('sse-fallback');
    expect(client.getDiagnostics().fallbackReason).toBe('handshake_failed');

    unsub();
    client.dispose();
  });

  it('shares fallback cooldown across tabs on the same origin so new tabs enter SSE immediately with zero handshake delay', () => {
    const map = new Map<string, string>();
    const sharedStorage = {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => { map.set(k, v); },
      removeItem: (k: string) => { map.delete(k); }
    };

    const tab1Sockets: FakeWebSocket[] = [];
    const tab2Sockets: FakeWebSocket[] = [];
    const tab3Sockets: FakeWebSocket[] = [];
    const win = new FakeWindow({ protocol: 'http:', host: '192.168.1.80:4310', pathname: '/' });

    const tab1 = createRealtimeWsClient({
      win,
      storage: sharedStorage,
      fallbackCooldownMs: 30_000,
      heartbeatIntervalMs: 0,
      createWebSocket: url => { const ws = new FakeWebSocket(url); tab1Sockets.push(ws); return ws; }
    });
    const unsub1 = tab1.subscribeGlobal({ onFrame: () => {} });
    expect(tab1Sockets).toHaveLength(1);
    tab1Sockets[0]!.triggerClose(1006);
    expect(tab1.getMode()).toBe('sse-fallback');

    // Tab 2 opens 2s later on same origin -> reads persisted cooldown and skips WS completely (0 sockets created)!
    vi.advanceTimersByTime(2_000);
    const tab2 = createRealtimeWsClient({
      win,
      storage: sharedStorage,
      fallbackCooldownMs: 30_000,
      heartbeatIntervalMs: 0,
      createWebSocket: url => { const ws = new FakeWebSocket(url); tab2Sockets.push(ws); return ws; }
    });
    const unsub2 = tab2.subscribeGlobal({ onFrame: () => {} });
    expect(tab2Sockets).toHaveLength(0);
    expect(tab2.getMode()).toBe('sse-fallback');

    // When Tab 1's cooldown expires and WS probe succeeds, persisted cooldown is cleared -> Tab 3 connects via WS!
    vi.advanceTimersByTime(28_000);
    expect(tab1Sockets).toHaveLength(2);
    tab1Sockets[1]!.triggerOpen();
    expect(tab1.getMode()).toBe('ws');

    const tab3 = createRealtimeWsClient({
      win,
      storage: sharedStorage,
      fallbackCooldownMs: 30_000,
      heartbeatIntervalMs: 0,
      createWebSocket: url => { const ws = new FakeWebSocket(url); tab3Sockets.push(ws); return ws; }
    });
    const unsub3 = tab3.subscribeGlobal({ onFrame: () => {} });
    expect(tab3Sockets).toHaveLength(1);
    expect(tab3.getMode()).toBe('ws-connecting');

    unsub1();
    unsub2();
    unsub3();
    tab1.dispose();
    tab2.dispose();
    tab3.dispose();
  });
});
