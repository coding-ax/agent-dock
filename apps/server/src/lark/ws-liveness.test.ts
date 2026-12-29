import { EventEmitter } from 'node:events';
import { createServer, type AddressInfo, type Socket } from 'node:net';
import protobuf from 'protobufjs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import { EventDispatcher, WSClient } from './sdk.js';

const frameProto = `
syntax = "proto2";
package pbbp2;
message Header {
  required string key = 1;
  required string value = 2;
}
message Frame {
  required uint64 SeqID = 1;
  required uint64 LogID = 2;
  required int32 service = 3;
  required int32 method = 4;
  repeated Header headers = 5;
  optional string payload_encoding = 6;
  optional string payload_type = 7;
  optional bytes payload = 8;
  optional string LogIDNew = 9;
}
`;

const FrameType = protobuf.parse(frameProto, { keepCase: true }).root.lookupType('pbbp2.Frame');

function encodeFrame(input: {
  method: 0 | 1;
  service?: number;
  headers: Array<{ key: string; value: string }>;
  payload?: Uint8Array;
}): Buffer {
  return Buffer.from(FrameType.encode(FrameType.create({
    SeqID: 0,
    LogID: 0,
    service: input.service ?? 1,
    method: input.method,
    headers: input.headers,
    ...(input.payload !== undefined ? { payload: input.payload } : {})
  })).finish());
}

function decodeFrame(raw: Buffer | Uint8Array): {
  method: number;
  headers: Array<{ key: string; value: string }>;
  payload?: Uint8Array;
} {
  return FrameType.decode(raw) as unknown as {
    method: number;
    headers: Array<{ key: string; value: string }>;
    payload?: Uint8Array;
  };
}

class MockSocket extends EventEmitter {
  readyState: number = WebSocket.OPEN;
  sentFrames: Buffer[] = [];
  terminateCount = 0;
  closeCount = 0;
  emitCloseOnTerminate = true;

  send(data: Buffer | Uint8Array, cb?: (err?: Error) => void) {
    this.sentFrames.push(Buffer.from(data));
    cb?.();
  }

  terminate() {
    this.terminateCount += 1;
    this.readyState = WebSocket.CLOSED;
    if (this.emitCloseOnTerminate) {
      this.emit('close');
    }
  }

  close() {
    this.closeCount += 1;
    this.readyState = WebSocket.CLOSED;
    this.emit('close');
  }
}

type WSClientInternals = {
  wsConfig: {
    getWS: (key?: string) => any;
    updateWs: (patch: Record<string, unknown>) => void;
    getWSInstance: () => MockSocket | WebSocket | null;
    setWSInstance: (instance: MockSocket | WebSocket | null) => void;
  };
  pingLoop: (ownerWs?: unknown) => void;
  armLiveness: (wsInstance?: unknown) => void;
  clearLiveness: (wsInstance?: unknown) => void;
  communicate: () => void;
  connect: (expectedGeneration?: number) => Promise<boolean>;
  pullConnectConfig: (expectedGeneration?: number) => Promise<{ ok: boolean; retryable?: boolean; cancelled?: boolean }>;
  reConnect: (isStart?: boolean) => Promise<void>;
  livenessTimer?: NodeJS.Timeout;
  pingInterval?: NodeJS.Timeout;
  reconnectInterval?: NodeJS.Timeout;
  cancelHandshake?: () => void;
  reconnectGeneration: number;
};

const silentLogger = {
  error: vi.fn(),
  warn: vi.fn(),
  info: vi.fn(),
  debug: vi.fn(),
  trace: vi.fn()
};

describe('Lark SDK WSClient heartbeat liveness, ownership & handshake cancellation (Issue #218)', () => {
  const tcpServers: Array<ReturnType<typeof createServer>> = [];
  const wsServers: WebSocketServer[] = [];
  const rawSockets = new Set<Socket>();

  afterEach(async () => {
    vi.useRealTimers();
    for (const sock of rawSockets) sock.destroy();
    rawSockets.clear();
    await Promise.all([
      ...wsServers.splice(0).map(server => new Promise<void>(resolve => server.close(() => resolve()))),
      ...tcpServers.splice(0).map(server => new Promise<void>(resolve => server.close(() => resolve())))
    ]);
  });

  function createClient(wsConfig: NonNullable<ConstructorParameters<typeof WSClient>[0]['wsConfig']>, extra?: Partial<ConstructorParameters<typeof WSClient>[0]>) {
    return new WSClient({
      appId: 'cli_a1b2c3d4e5f60708',
      appSecret: 'test-secret',
      logger: silentLogger,
      autoReconnect: true,
      wsConfig,
      ...extra
    });
  }

  it('fires liveness timeout from the first unanswered ping even when pingInterval < pingTimeout, then terminates and reconnects', async () => {
    vi.useFakeTimers();
    const client = createClient({ pingTimeout: 25, maxPingInterval: 120 });
    const internal = client as unknown as WSClientInternals;
    const reconnectSpy = vi.spyOn(internal, 'reConnect').mockResolvedValue(undefined);

    const ws = new MockSocket();
    internal.wsConfig.updateWs({ serviceId: '1', pingInterval: 10_000 });
    internal.wsConfig.setWSInstance(ws);
    internal.communicate();
    internal.pingLoop(ws);

    // t=0: first ping sent, liveness deadline set to t=25s
    expect(ws.sentFrames).toHaveLength(1);
    expect(internal.livenessTimer).toBeDefined();

    // t=10s: second ping sent — must NOT postpone deadline
    await vi.advanceTimersByTimeAsync(10_000);
    expect(ws.sentFrames).toHaveLength(2);
    expect(ws.terminateCount).toBe(0);

    // t=20s: third ping sent — must NOT postpone deadline
    await vi.advanceTimersByTimeAsync(10_000);
    expect(ws.sentFrames).toHaveLength(3);
    expect(ws.terminateCount).toBe(0);

    // t=24.9s: still right before deadline
    await vi.advanceTimersByTimeAsync(4_900);
    expect(ws.terminateCount).toBe(0);

    // t=25s: first unanswered ping deadline expires -> socket terminated -> close handler triggers reconnect
    await vi.advanceTimersByTimeAsync(100);
    expect(ws.terminateCount).toBe(1);
    expect(reconnectSpy).toHaveBeenCalledTimes(1);
    expect(internal.livenessTimer).toBeUndefined();
    expect(internal.pingInterval).toBeUndefined();

    client.close({ force: true });
  });

  it('keeps healthy idle connections alive when pong or business data frames arrive and pingTimeout < pingInterval', async () => {
    vi.useFakeTimers();
    const client = createClient({ pingTimeout: 10, maxPingInterval: 120 });
    const internal = client as unknown as WSClientInternals;
    const reconnectSpy = vi.spyOn(internal, 'reConnect').mockResolvedValue(undefined);

    const ws = new MockSocket();
    internal.wsConfig.updateWs({ serviceId: '1', pingInterval: 60_000 });
    internal.wsConfig.setWSInstance(ws);
    internal.communicate();
    internal.pingLoop(ws);

    // Cycle 1: pong arrives at t=2s, clears liveness timer; idle until t=60s without false timeout
    await vi.advanceTimersByTimeAsync(2_000);
    ws.emit('message', encodeFrame({
      method: 0,
      headers: [{ key: 'type', value: 'pong' }],
      payload: Buffer.from(JSON.stringify({ PingInterval: 60, ReconnectCount: -1, ReconnectInterval: 120, ReconnectNonce: 30 }))
    }));
    await Promise.resolve();
    expect(internal.livenessTimer).toBeUndefined();

    // Advance well past pingTimeout (58s idle until next ping at t=60s)
    await vi.advanceTimersByTimeAsync(58_000);
    expect(ws.terminateCount).toBe(0);
    expect(reconnectSpy).not.toHaveBeenCalled();
    expect(ws.sentFrames).toHaveLength(2);
    expect(internal.livenessTimer).toBeDefined();

    // Cycle 2: a non-pong inbound business frame arrives at t=63s -> clears liveness timer too
    await vi.advanceTimersByTimeAsync(3_000);
    ws.emit('message', encodeFrame({
      method: 1,
      headers: [
        { key: 'type', value: 'event' },
        { key: 'message_id', value: 'm1' },
        { key: 'sum', value: '2' },
        { key: 'seq', value: '0' },
        { key: 'trace_id', value: 'tr1' }
      ],
      payload: Buffer.from('{"partial":')
    }));
    await Promise.resolve();
    expect(internal.livenessTimer).toBeUndefined();

    // Advance 55s more (t=118s) — still alive
    await vi.advanceTimersByTimeAsync(55_000);
    expect(ws.terminateCount).toBe(0);
    expect(reconnectSpy).not.toHaveBeenCalled();

    client.close({ force: true });
  });

  it('caps server-pushed PingInterval with maxPingInterval on both pullConnectConfig and pong updates', async () => {
    const httpInstance = {
      request: vi.fn(async () => ({
        code: 0,
        data: {
          URL: 'wss://example.feishu.cn/ws?device_id=dev1&service_id=7',
          ClientConfig: {
            PingInterval: 600,
            ReconnectCount: -1,
            ReconnectInterval: 120,
            ReconnectNonce: 30
          }
        }
      }))
    };
    const client = createClient(
      {
        pingTimeout: 30,
        maxPingInterval: 120,
        reconnectMaxAttempts: 5,
        reconnectBaseIntervalMs: 1_000
      },
      { httpInstance: httpInstance as any }
    );
    const internal = client as unknown as WSClientInternals;

    // pullConnectConfig pushes 600s -> capped to 120s
    const pull = await internal.pullConnectConfig();
    expect(pull.ok).toBe(true);
    expect(internal.wsConfig.getWS('pingInterval')).toBe(120_000);
    expect(internal.wsConfig.getWS('reconnectCount')).toBe(5);

    const ws = new MockSocket();
    internal.wsConfig.setWSInstance(ws);
    internal.communicate();

    // pong pushes 45s (< 120s) -> accepted as 45s
    ws.emit('message', encodeFrame({
      method: 0,
      headers: [{ key: 'type', value: 'pong' }],
      payload: Buffer.from(JSON.stringify({ PingInterval: 45, ReconnectCount: -1, ReconnectInterval: 120, ReconnectNonce: 30 }))
    }));
    await Promise.resolve();
    expect(internal.wsConfig.getWS('pingInterval')).toBe(45_000);

    // pong pushes 900s (> 120s) -> capped to 120s
    ws.emit('message', encodeFrame({
      method: 0,
      headers: [{ key: 'type', value: 'pong' }],
      payload: Buffer.from(JSON.stringify({ PingInterval: 900, ReconnectCount: -1, ReconnectInterval: 120, ReconnectNonce: 30 }))
    }));
    await Promise.resolve();
    expect(internal.wsConfig.getWS('pingInterval')).toBe(120_000);

    client.close({ force: true });
  });

  it('ignores bare or malformed JSON pong payloads without throwing while still treating them as liveness proof', async () => {
    vi.useFakeTimers();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);

    try {
      const warnSpy = vi.fn();
      const client = createClient(
        { pingTimeout: 10, maxPingInterval: 120 },
        { logger: { ...silentLogger, warn: warnSpy } }
      );
      const internal = client as unknown as WSClientInternals;
      const ws = new MockSocket();
      internal.wsConfig.updateWs({ serviceId: '1', pingInterval: 30_000 });
      internal.wsConfig.setWSInstance(ws);
      internal.communicate();

      // Bare pong (empty Uint8Array(0))
      internal.armLiveness(ws);
      expect(internal.livenessTimer).toBeDefined();
      ws.emit('message', encodeFrame({
        method: 0,
        headers: [{ key: 'type', value: 'pong' }],
        payload: new Uint8Array(0)
      }));
      await vi.advanceTimersByTimeAsync(10);
      expect(internal.livenessTimer).toBeUndefined();
      expect(internal.wsConfig.getWS('pingInterval')).toBe(30_000);
      expect(warnSpy).not.toHaveBeenCalled();

      // Bare pong (omitted payload)
      internal.armLiveness(ws);
      ws.emit('message', encodeFrame({
        method: 0,
        headers: [{ key: 'type', value: 'pong' }]
      }));
      await vi.advanceTimersByTimeAsync(10);
      expect(internal.livenessTimer).toBeUndefined();
      expect(internal.wsConfig.getWS('pingInterval')).toBe(30_000);
      expect(warnSpy).not.toHaveBeenCalled();

      // Malformed JSON pong
      internal.armLiveness(ws);
      ws.emit('message', encodeFrame({
        method: 0,
        headers: [{ key: 'type', value: 'pong' }],
        payload: Buffer.from('{not-valid-json')
      }));
      await vi.advanceTimersByTimeAsync(10);
      expect(internal.livenessTimer).toBeUndefined();
      expect(internal.wsConfig.getWS('pingInterval')).toBe(30_000);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(warnSpy.mock.calls[0])).toContain('ignore invalid pong payload JSON');

      // Partial/invalid numeric fields in pong JSON must not turn pingInterval into NaN
      internal.armLiveness(ws);
      ws.emit('message', encodeFrame({
        method: 0,
        headers: [{ key: 'type', value: 'pong' }],
        payload: Buffer.from(JSON.stringify({ PingInterval: 0 }))
      }));
      await vi.advanceTimersByTimeAsync(10);
      expect(internal.livenessTimer).toBeUndefined();
      expect(internal.wsConfig.getWS('pingInterval')).toBe(30_000);
      expect(warnSpy).toHaveBeenCalledTimes(1);

      expect(unhandled).toEqual([]);
      client.close({ force: true });
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('guards liveness timeout, scheduled pings, and socket listeners by owning wsInstance identity', async () => {
    vi.useFakeTimers();
    const client = createClient({ pingTimeout: 10, maxPingInterval: 120 });
    const internal = client as unknown as WSClientInternals;
    const reconnectSpy = vi.spyOn(internal, 'reConnect').mockResolvedValue(undefined);

    const ws1 = new MockSocket();
    const ws2 = new MockSocket();
    internal.wsConfig.updateWs({ serviceId: '1', pingInterval: 15_000 });
    internal.wsConfig.setWSInstance(ws1);
    internal.communicate();
    internal.pingLoop(ws1);

    // Replace active socket with ws2 WITHOUT removing ws1's listeners (simulates late stale events)
    internal.wsConfig.setWSInstance(ws2);
    internal.communicate();

    // Stale message on ws1 must NOT clear ws2's liveness timer
    internal.armLiveness(ws2);
    expect(internal.livenessTimer).toBeDefined();
    ws1.emit('message', encodeFrame({
      method: 0,
      headers: [{ key: 'type', value: 'pong' }],
      payload: Buffer.from(JSON.stringify({ PingInterval: 5 }))
    }));
    await Promise.resolve();
    expect(internal.livenessTimer).toBeDefined();
    expect(internal.wsConfig.getWS('pingInterval')).toBe(15_000);

    // Stale close on ws1 must NOT trigger reconnect or clear ws2's liveness
    ws1.emit('close');
    expect(reconnectSpy).not.toHaveBeenCalled();
    expect(internal.wsConfig.getWSInstance()).toBe(ws2);
    expect(internal.livenessTimer).toBeDefined();

    // Stale liveness callback for ws1 cannot terminate ws2; advancing to ws1's original pingLoop at 15s
    // must NOT send a ping via ws1's timer onto ws2 either.
    internal.clearLiveness();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(ws2.sentFrames).toHaveLength(0);
    expect(ws2.terminateCount).toBe(0);
    expect(reconnectSpy).not.toHaveBeenCalled();

    client.close({ force: true });
  });

  it('clears all timers on close() with zero timer leaks', async () => {
    vi.useFakeTimers();
    const client = createClient({ pingTimeout: 5, maxPingInterval: 120 });
    const internal = client as unknown as WSClientInternals;
    const reconnectSpy = vi.spyOn(internal, 'reConnect').mockResolvedValue(undefined);

    const ws = new MockSocket();
    internal.wsConfig.updateWs({ serviceId: '1', pingInterval: 3_000 });
    internal.wsConfig.setWSInstance(ws);
    internal.communicate();
    internal.pingLoop(ws);

    expect(internal.livenessTimer).toBeDefined();
    expect(internal.pingInterval).toBeDefined();

    client.close({ force: true });
    expect(internal.livenessTimer).toBeUndefined();
    expect(internal.pingInterval).toBeUndefined();
    expect(internal.reconnectInterval).toBeUndefined();
    expect(internal.wsConfig.getWSInstance()).toBeNull();

    const pingsBefore = ws.sentFrames.length;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(ws.sentFrames.length).toBe(pingsBefore);
    expect(reconnectSpy).not.toHaveBeenCalled();
  });

  it('cancels an in-flight CONNECTING handshake via cancelHandshake on close() without unhandled error', async () => {
    const server = createServer(socket => {
      rawSockets.add(socket);
      socket.on('close', () => rawSockets.delete(socket));
      // Intentionally hang TCP without completing WebSocket Upgrade.
    });
    tcpServers.push(server);
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const port = (server.address() as AddressInfo).port;

    const uncaught: Error[] = [];
    const onUncaught = (err: Error) => { uncaught.push(err); };
    process.on('uncaughtException', onUncaught);

    try {
      const client = createClient(
        { pingTimeout: 5, maxPingInterval: 120 },
        { handshakeTimeoutMs: 30_000 }
      );
      const internal = client as unknown as WSClientInternals;
      internal.wsConfig.updateWs({ connectUrl: `ws://127.0.0.1:${port}/ws` });

      const connectPromise = internal.connect();
      expect(typeof internal.cancelHandshake).toBe('function');

      // Calling close() while CONNECTING must immediately abort the handshake and resolve connect() to false.
      client.close({ force: true });
      const connected = await connectPromise;
      expect(connected).toBe(false);
      expect(internal.cancelHandshake).toBeUndefined();
      expect(internal.wsConfig.getWSInstance()).toBeNull();

      await new Promise(resolve => setTimeout(resolve, 100));
      expect(uncaught).toEqual([]);
    } finally {
      process.off('uncaughtException', onUncaught);
    }
  });

  it('terminates a real stalled WebSocket server connection and reconnects cleanly when pingInterval < pingTimeout', async () => {
    let connectionCount = 0;
    const serverSockets: WebSocket[] = [];
    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    wsServers.push(wss);
    await new Promise<void>(resolve => wss.once('listening', () => resolve()));
    const port = (wss.address() as AddressInfo).port;

    let firstSocketPings = 0;
    let firstSocketClosed = false;
    wss.on('connection', socket => {
      connectionCount += 1;
      const idx = connectionCount;
      serverSockets.push(socket);
      socket.on('close', () => {
        if (idx === 1) firstSocketClosed = true;
      });
      socket.on('message', raw => {
        const frame = decodeFrame(raw as Buffer);
        const typeHeader = frame.headers.find(h => h.key === 'type')?.value;
        if (typeHeader === 'ping') {
          if (idx === 1) {
            firstSocketPings += 1;
            // First connection is stalled: intentionally never send pong.
            return;
          }
          // Second connection is healthy: reply with bare pong.
          socket.send(encodeFrame({
            method: 0,
            headers: [{ key: 'type', value: 'pong' }]
          }));
        }
      });
    });

    let readyCount = 0;
    let reconnectingCount = 0;
    let reconnectedCount = 0;
    const httpInstance = {
      request: vi.fn(async () => ({
        code: 0,
        data: {
          URL: `ws://127.0.0.1:${port}/ws?device_id=dev_int&service_id=1`,
          ClientConfig: {
            PingInterval: 0.15, // 150ms < pingTimeout 400ms
            ReconnectCount: 5,
            ReconnectInterval: 0.05,
            ReconnectNonce: 0
          }
        }
      }))
    };

    const client = createClient(
      {
        pingTimeout: 0.4,
        maxPingInterval: 10,
        reconnectMaxAttempts: 5,
        reconnectBaseIntervalMs: 50,
        reconnectMaxIntervalMs: 200,
        reconnectMultiplier: 2
      },
      {
        httpInstance: httpInstance as any,
        onReady: () => { readyCount += 1; },
        onReconnecting: () => { reconnectingCount += 1; },
        onReconnected: () => { reconnectedCount += 1; }
      }
    );

    try {
      await client.start({ eventDispatcher: new EventDispatcher({}) });
      await vi.waitFor(() => expect(reconnectedCount).toBe(1), { timeout: 5_000 });
      expect(readyCount).toBe(1);
      expect(reconnectingCount).toBe(1);
      expect(firstSocketClosed).toBe(true);
      expect(firstSocketPings).toBeGreaterThanOrEqual(2);
      expect(connectionCount).toBe(2);
    } finally {
      client.close({ force: true });
      for (const s of serverSockets) s.terminate();
    }
  });
});
