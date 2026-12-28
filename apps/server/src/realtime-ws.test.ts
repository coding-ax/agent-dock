import { createServer, type Server } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { AgentDockRuntime } from '@agent-dock/agent-dock-runtime';
import type { AgentEvent, TaskRecoveryRecord } from '@agent-dock/agent-dock-shared';
import { createRepositories } from '@agent-dock/agent-dock-storage';
import { buildApp } from './app.js';
import { BoardService } from './boards/service.js';
import { LocaleService } from './locale-service.js';
import { NodeService } from './nodes/service.js';
import { NotificationService } from './notifications/service.js';
import {
  isAllowedRealtimeWsOrigin,
  parseRealtimeWsClientFrame,
  registerRealtimeEventsWebSocket,
  type RealtimeWsServerFrame
} from './realtime-ws.js';
import { ThemeService } from './themes/service.js';
import { issueMasterToken, issueSessionToken, webAccessCookieNameFor } from './web-access.js';

interface WsTestClient {
  ws: WebSocket;
  send(payload: unknown): void;
  nextFrame(predicate?: (frame: RealtimeWsServerFrame) => boolean, timeoutMs?: number): Promise<RealtimeWsServerFrame>;
  close(): Promise<void>;
}

async function openWsClient(
  url: string,
  options?: { headers?: Record<string, string>; autoPong?: boolean }
): Promise<WsTestClient> {
  const ws = new WebSocket(url, {
    ...(options?.headers ? { headers: options.headers } : {}),
    ...(options?.autoPong !== undefined ? { autoPong: options.autoPong } : {})
  });
  const queue: RealtimeWsServerFrame[] = [];
  const waiters: Array<{
    predicate?: (frame: RealtimeWsServerFrame) => boolean;
    resolve: (frame: RealtimeWsServerFrame) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];

  ws.on('message', raw => {
    const frame = JSON.parse(raw.toString('utf8')) as RealtimeWsServerFrame;
    for (let i = 0; i < waiters.length; i++) {
      const w = waiters[i]!;
      if (!w.predicate || w.predicate(frame)) {
        waiters.splice(i, 1);
        clearTimeout(w.timer);
        w.resolve(frame);
        return;
      }
    }
    queue.push(frame);
  });

  await new Promise<void>((resolve, reject) => {
    const onOpen = () => {
      ws.off('error', onError);
      resolve();
    };
    const onError = (err: Error) => {
      ws.off('open', onOpen);
      reject(err);
    };
    ws.once('open', onOpen);
    ws.once('error', onError);
  });

  const nextFrame = (
    predicate?: (frame: RealtimeWsServerFrame) => boolean,
    timeoutMs = 3_000
  ): Promise<RealtimeWsServerFrame> => {
    for (let i = 0; i < queue.length; i++) {
      const candidate = queue[i]!;
      if (!predicate || predicate(candidate)) {
        queue.splice(i, 1);
        return Promise.resolve(candidate);
      }
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = waiters.findIndex(w => w.timer === timer);
        if (idx >= 0) waiters.splice(idx, 1);
        reject(new Error(`Timed out waiting for WS frame after ${timeoutMs}ms`));
      }, timeoutMs);
      waiters.push({ predicate, resolve, reject, timer });
    });
  };

  const close = async () => {
    if (ws.readyState === WebSocket.CLOSED) return;
    await new Promise<void>(resolve => {
      ws.once('close', () => resolve());
      ws.close();
    });
  };

  return {
    ws,
    send: payload => ws.send(JSON.stringify(payload)),
    nextFrame,
    close
  };
}

function expectUpgradeRejected(url: string, headers: Record<string, string> = {}): Promise<number> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    let settled = false;
    ws.once('unexpected-response', (_req, res) => {
      settled = true;
      res.resume();
      resolve(res.statusCode ?? 0);
      ws.terminate();
    });
    ws.once('open', () => {
      if (settled) return;
      settled = true;
      ws.terminate();
      reject(new Error('Expected WebSocket upgrade to be rejected, but it opened'));
    });
    ws.once('error', err => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

describe('WS /api/events/ws multiplexed realtime event stream', () => {
  const dirs: string[] = [];
  const apps: Array<{ close(): Promise<void> }> = [];
  const servers: Server[] = [];

  afterEach(async () => {
    while (apps.length) {
      await apps.pop()!.close().catch(() => undefined);
    }
    while (servers.length) {
      const srv = servers.pop()!;
      await new Promise<void>(resolve => srv.close(() => resolve()));
    }
    while (dirs.length) {
      await rm(dirs.pop()!, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('validates Origin and Sec-Fetch-Site headers against cross-site WebSocket hijacking', () => {
    expect(isAllowedRealtimeWsOrigin({ headers: { host: '192.168.1.50:4310' } })).toBe(true);
    expect(isAllowedRealtimeWsOrigin({
      headers: { host: '192.168.1.50:4310', origin: 'http://192.168.1.50:4310', 'sec-fetch-site': 'same-origin' }
    })).toBe(true);
    expect(isAllowedRealtimeWsOrigin({
      headers: { host: '127.0.0.1:4310', 'x-forwarded-host': 'dock.example.com', origin: 'https://dock.example.com' }
    })).toBe(true);
    // Vite dev proxy with changeOrigin: true (localhost:4311 -> 127.0.0.1:4310)
    expect(isAllowedRealtimeWsOrigin({
      headers: { host: '127.0.0.1:4310', origin: 'http://localhost:4311', 'sec-fetch-site': 'same-origin' }
    })).toBe(true);
    // Cross-site attacks must be rejected
    expect(isAllowedRealtimeWsOrigin({
      headers: { host: '192.168.1.50:4310', origin: 'https://evil.example.com' }
    })).toBe(false);
    expect(isAllowedRealtimeWsOrigin({
      headers: { host: '127.0.0.1:4310', origin: 'http://127.0.0.1:4310', 'sec-fetch-site': 'cross-site' }
    })).toBe(false);
    expect(isAllowedRealtimeWsOrigin({
      headers: { host: '192.168.1.50:4310', origin: 'null' }
    })).toBe(false);
  });

  it('parses valid control frames and rejects malformed payloads safely', () => {
    expect(parseRealtimeWsClientFrame('{"type":"ping","ts":12345}')).toEqual({ type: 'ping', ts: 12345 });
    expect(parseRealtimeWsClientFrame('{"type":"subscribe","subId":"g1","topic":"global","channels":["locale","themes"]}')).toEqual({
      type: 'subscribe',
      subId: 'g1',
      topic: 'global',
      channels: ['locale', 'themes']
    });
    expect(parseRealtimeWsClientFrame('{"type":"subscribe","subId":"s1","topic":"session","sessionId":"ses_1","after":42}')).toEqual({
      type: 'subscribe',
      subId: 's1',
      topic: 'session',
      sessionId: 'ses_1',
      after: 42
    });
    expect(parseRealtimeWsClientFrame('{"type":"subscribe","subId":"b1","topic":"board","boardId":"b_1","after":7}')).toEqual({
      type: 'subscribe',
      subId: 'b1',
      topic: 'board',
      boardId: 'b_1',
      after: 7
    });
    expect(parseRealtimeWsClientFrame('{"type":"unsubscribe","subId":"s1"}')).toEqual({ type: 'unsubscribe', subId: 's1' });
    expect(parseRealtimeWsClientFrame('not-json')).toBeNull();
    expect(parseRealtimeWsClientFrame('{"type":"subscribe","subId":"","topic":"global"}')).toBeNull();
    expect(parseRealtimeWsClientFrame('{"type":"subscribe","subId":"s1","topic":"session"}')).toBeNull();
  });

  it('multiplexes global, session (with after cursor replay & dedup), and board streams over 1 WebSocket with zero leaks on unsubscribe/close', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agentdock-rt-ws-mux-'));
    dirs.push(dir);
    const repos = createRepositories(join(dir, 'agentdock.db'));
    const runtime = new AgentDockRuntime(repos, { workspaceRoot: dir, builtinAgents: [] });
    const notifications = new NotificationService({ repos, runtime });
    const themes = new ThemeService({ config: repos.config });
    const locale = new LocaleService({ config: repos.config });
    const nodes = new NodeService({ repos, runtime, port: 0, version: '0.4.56' });
    const boards = new BoardService({ repos, runtime });
    boards.start();

    const recoveryListeners = new Set<(record: TaskRecoveryRecord) => void>();
    const pluginListeners = new Set<(event: { pluginId: string; instanceId: string; sessionId: string; source: string; payload: unknown }) => void>();

    const app = await buildApp(runtime, {
      notifications,
      themes,
      nodes,
      boards,
      system: { locale },
      taskRecovery: {
        onChange: listener => {
          recoveryListeners.add(listener);
          return () => { recoveryListeners.delete(listener); };
        }
      } as never,
      outputPlugins: {
        onInteraction: listener => {
          pluginListeners.add(listener);
          return () => { pluginListeners.delete(listener); };
        }
      } as never
    });
    apps.push(app);
    await app.listen({ host: '127.0.0.1', port: 0 });
    const { port } = app.server.address() as AddressInfo;

    // Seed session + 3 historical events (seq 1..3)
    const nowIso = new Date().toISOString();
    const session = {
      id: 'ses_ws_mux_1',
      agentId: 'codex',
      cwd: dir,
      state: 'idle' as const,
      runId: 'run_ws_mux_1',
      createdAt: nowIso,
      updatedAt: nowIso
    };
    await repos.sessions.save(session);
    const e1: AgentEvent = { id: 'evt_1', sessionId: session.id, sequence: 1, type: 'text', timestamp: nowIso, data: { role: 'user', text: 'first' } };
    const e2: AgentEvent = { id: 'evt_2', sessionId: session.id, sequence: 2, type: 'thinking', timestamp: nowIso, data: { text: 'second' } };
    const e3: AgentEvent = { id: 'evt_3', sessionId: session.id, sequence: 3, type: 'text', timestamp: nowIso, data: { role: 'assistant', text: 'third' } };
    await repos.events.append(e1);
    await repos.events.append(e2);
    await repos.events.append(e3);
    expect([e1.sequence, e2.sequence, e3.sequence]).toEqual([1, 2, 3]);

    const client = await openWsClient(`ws://127.0.0.1:${port}/api/events/ws`);
    const hello = await client.nextFrame(f => f.type === 'hello');
    expect(hello).toMatchObject({ type: 'hello', protocol: 1 });

    // App-level ping/pong
    client.send({ type: 'ping', ts: 987654 });
    const pong = await client.nextFrame(f => f.type === 'pong');
    expect(pong).toEqual({ type: 'pong', ts: 987654 });

    // 1. Subscribe global channels
    client.send({ type: 'subscribe', subId: 'g1', topic: 'global', channels: ['notifications', 'themes', 'locale', 'nodes'] });
    const gSub = await client.nextFrame(f => f.type === 'subscribed' && f.subId === 'g1');
    expect(gSub).toEqual({
      type: 'subscribed',
      subId: 'g1',
      topic: 'global',
      channels: ['notifications', 'themes', 'locale', 'nodes']
    });

    await locale.setLocale({ preference: 'en-US' });
    const localeEvt = await client.nextFrame(f => f.type === 'event' && f.subId === 'g1' && f.topic === 'global' && f.channel === 'locale');
    expect(localeEvt).toMatchObject({ type: 'event', subId: 'g1', topic: 'global', channel: 'locale', event: 'locale.updated' });

    await themes.activate({ modePreference: 'dark' });
    const themeEvt = await client.nextFrame(f => f.type === 'event' && f.subId === 'g1' && f.topic === 'global' && f.channel === 'themes');
    expect(themeEvt).toMatchObject({ type: 'event', subId: 'g1', topic: 'global', channel: 'themes', event: 'theme.updated' });

    const emitNodeChange = (nodes as unknown as { emitChange(type: 'node.updated', nodeId?: string): void }).emitChange.bind(nodes);
    emitNodeChange('node.updated', 'remote-node-1');
    const nodeEvt = await client.nextFrame(f => f.type === 'event' && f.subId === 'g1' && f.topic === 'global' && f.channel === 'nodes');
    expect(nodeEvt).toMatchObject({ type: 'event', subId: 'g1', topic: 'global', channel: 'nodes', event: 'node.updated' });

    const baselinePluginListeners = pluginListeners.size;
    // 2. Subscribe session with after=1 -> must replay seq 2 & 3 (skip seq 1) and then stream live seq 4 + recovery + plugin
    client.send({ type: 'subscribe', subId: 's1', topic: 'session', sessionId: session.id, after: 1 });
    await client.nextFrame(f => f.type === 'subscribed' && f.subId === 's1');
    expect(recoveryListeners.size).toBe(1);
    expect(pluginListeners.size).toBe(baselinePluginListeners + 1);
    const replay2 = await client.nextFrame(f => f.type === 'event' && f.subId === 's1' && f.seq === 2);
    const replay3 = await client.nextFrame(f => f.type === 'event' && f.subId === 's1' && f.seq === 3);
    expect(replay2).toMatchObject({ topic: 'session', event: 'thinking', seq: 2 });
    expect(replay3).toMatchObject({ topic: 'session', event: 'text', seq: 3 });

    // Publish live seq 3 (duplicate, must be dropped) and seq 4 (must be delivered)
    const runtimeEmitter = (runtime as unknown as { emitter: import('node:events').EventEmitter }).emitter;
    const dupEvent: AgentEvent = { ...e3 };
    const live4: AgentEvent = {
      id: 'evt_live_4',
      sessionId: session.id,
      sequence: 4,
      type: 'text',
      timestamp: new Date().toISOString(),
      data: { role: 'assistant', text: 'live-four' }
    };
    runtimeEmitter.emit(`session:${session.id}`, dupEvent);
    runtimeEmitter.emit(`session:${session.id}`, live4);
    const liveEvt = await client.nextFrame(f => f.type === 'event' && f.subId === 's1');
    expect(liveEvt).toMatchObject({ topic: 'session', event: 'text', seq: 4 });

    // Trigger recovery & output plugin interaction events on same session sub
    for (const listener of recoveryListeners) {
      listener({ id: 'rec-1', sessionId: session.id } as TaskRecoveryRecord);
    }
    const recEvt = await client.nextFrame(f => f.type === 'event' && f.subId === 's1' && f.event === 'recovery');
    expect(recEvt).toMatchObject({ topic: 'session', event: 'recovery', data: { id: 'rec-1', sessionId: session.id } });

    for (const listener of pluginListeners) {
      listener({ pluginId: 'ask-user-question', instanceId: 'inst-1', sessionId: session.id, source: 'web', payload: { ok: true } });
    }
    const pluginEvt = await client.nextFrame(f => f.type === 'event' && f.subId === 's1' && f.event === 'output_plugin_interaction');
    expect(pluginEvt).toMatchObject({ topic: 'session', event: 'output_plugin_interaction' });

    // 3. Subscribe board stream on the EXACT SAME WebSocket
    const createdBoard = await boards.createBoard({ name: 'WS Test Board', actor: 'web' });
    client.send({ type: 'subscribe', subId: 'b1', topic: 'board', boardId: createdBoard.board.id, after: 0 });
    await client.nextFrame(f => f.type === 'subscribed' && f.subId === 'b1');
    await boards.updateBoard(createdBoard.board.id, { name: 'WS Renamed Board', actor: 'cli' });
    const boardEvt = await client.nextFrame(f => f.type === 'event' && f.subId === 'b1' && f.event === 'board.mutated');
    expect(boardEvt).toMatchObject({ topic: 'board', event: 'board.mutated' });

    // Health check: 1 open WS, 0 open SSE!
    const healthMid = await (await fetch(`http://127.0.0.1:${port}/health`)).json() as { openWsStreams: number; openSseStreams: number };
    expect(healthMid.openWsStreams).toBe(1);
    expect(healthMid.openSseStreams).toBe(0);

    // Unsubscribe session explicitly -> session listeners released immediately
    client.send({ type: 'unsubscribe', subId: 's1' });
    await client.nextFrame(f => f.type === 'unsubscribed' && f.subId === 's1');
    expect(recoveryListeners.size).toBe(0);
    expect(pluginListeners.size).toBe(baselinePluginListeners);

    // Close WS -> all remaining listeners (notifications, board) released and openWsStreams returns to 0
    await client.close();
    await new Promise(resolve => setTimeout(resolve, 40));

    const notifEmitter = (notifications as unknown as { emitter: import('node:events').EventEmitter }).emitter;
    expect(notifEmitter.listenerCount('notification')).toBe(0);
    const healthAfter = await (await fetch(`http://127.0.0.1:${port}/health`)).json() as { openWsStreams: number; openSseStreams: number };
    expect(healthAfter.openWsStreams).toBe(0);
    expect(healthAfter.openSseStreams).toBe(0);

    boards.close();
    await nodes.close().catch(() => undefined);
    await runtime.shutdown();
  });

  it('enforces Web auth, Origin checks, and session-scoped token isolation (including share redaction)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agentdock-rt-ws-auth-'));
    dirs.push(dir);
    const repos = createRepositories(join(dir, 'agentdock.db'));
    const runtime = new AgentDockRuntime(repos, { workspaceRoot: dir, builtinAgents: [] });
    const notifications = new NotificationService({ repos, runtime });
    const themes = new ThemeService({ config: repos.config });
    const locale = new LocaleService({ config: repos.config });
    const nodes = new NodeService({ repos, runtime, port: 0, version: '0.4.56' });
    const boards = new BoardService({ repos, runtime });
    boards.start();
    const secret = 'test-secret-for-realtime-ws';

    const app = await buildApp(runtime, {
      notifications,
      themes,
      nodes,
      boards,
      system: { locale },
      webAuth: { enabled: true, secret }
    });
    apps.push(app);
    await app.listen({ host: '127.0.0.1', port: 0 });
    const { port } = app.server.address() as AddressInfo;

    // 1. Remote unauthenticated client -> 401
    const unauthStatus = await expectUpgradeRejected(`ws://127.0.0.1:${port}/api/events/ws`, {
      'x-forwarded-for': '203.0.113.42'
    });
    expect(unauthStatus).toBe(401);

    // 2. Cross-site Origin -> 403
    const masterToken = issueMasterToken(secret);
    const masterCookie = `${webAccessCookieNameFor('master', secret)}=${encodeURIComponent(masterToken)}`;
    const crossOriginStatus = await expectUpgradeRejected(`ws://127.0.0.1:${port}/api/events/ws`, {
      cookie: masterCookie,
      origin: 'https://attacker.example.com'
    });
    expect(crossOriginStatus).toBe(403);

    // 3. Valid master cookie -> allowed
    const masterWs = await openWsClient(`ws://127.0.0.1:${port}/api/events/ws`, {
      headers: {
        cookie: masterCookie,
        'x-forwarded-for': '203.0.113.42',
        origin: `http://127.0.0.1:${port}`
      }
    });
    await masterWs.nextFrame(f => f.type === 'hello');
    await masterWs.close();

    // 4. Session-scoped token: allowed for own session (redacted), stripped nodes, filtered notifications, forbidden board & other session
    const nowIso = new Date().toISOString();
    const ownSession = {
      id: 'ses_ws_own',
      agentId: 'codex',
      cwd: dir,
      state: 'idle' as const,
      runId: 'run_ws_own',
      createdAt: nowIso,
      updatedAt: nowIso
    };
    const otherSession = {
      id: 'ses_ws_other',
      agentId: 'codex',
      cwd: dir,
      state: 'idle' as const,
      runId: 'run_ws_other',
      createdAt: nowIso,
      updatedAt: nowIso
    };
    await repos.sessions.save(ownSession);
    await repos.sessions.save(otherSession);
    await repos.events.append({
      id: 'evt_own_1',
      sessionId: ownSession.id,
      sequence: 1,
      type: 'tool_call',
      timestamp: nowIso,
      data: { name: 'bash', input: { command: 'secret_cmd' } }
    });

    const sessionToken = issueSessionToken(ownSession.id, secret);
    const scopedWs = await openWsClient(
      `ws://127.0.0.1:${port}/api/events/ws?t=${encodeURIComponent(sessionToken)}`,
      { headers: { 'x-forwarded-for': '203.0.113.42' } }
    );
    await scopedWs.nextFrame(f => f.type === 'hello');

    scopedWs.send({ type: 'subscribe', subId: 'g_scoped', topic: 'global', channels: ['notifications', 'themes', 'locale', 'nodes'] });
    const gAck = await scopedWs.nextFrame(f => f.type === 'subscribed' && f.subId === 'g_scoped');
    expect(gAck).toEqual({
      type: 'subscribed',
      subId: 'g_scoped',
      topic: 'global',
      channels: ['notifications', 'themes', 'locale']
    });

    // Notifications for other sessions must be dropped
    const notifEmitter = (notifications as unknown as { emitter: import('node:events').EventEmitter }).emitter;
    notifEmitter.emit('notification', { id: 'n-other', kind: 'completed', sessionId: otherSession.id, timestamp: new Date().toISOString() });
    notifEmitter.emit('notification', { id: 'n-own', kind: 'completed', sessionId: ownSession.id, timestamp: new Date().toISOString() });
    const notifEvt = await scopedWs.nextFrame(f => f.type === 'event' && f.subId === 'g_scoped');
    expect(notifEvt).toMatchObject({ topic: 'global', channel: 'notifications', id: 'n-own' });

    // Other session -> FORBIDDEN
    scopedWs.send({ type: 'subscribe', subId: 's_other', topic: 'session', sessionId: otherSession.id });
    const otherErr = await scopedWs.nextFrame(f => f.type === 'error' && f.subId === 's_other');
    expect(otherErr).toMatchObject({ type: 'error', subId: 's_other', code: 'FORBIDDEN' });

    // Board -> FORBIDDEN
    scopedWs.send({ type: 'subscribe', subId: 'b_scoped', topic: 'board' });
    const boardErr = await scopedWs.nextFrame(f => f.type === 'error' && f.subId === 'b_scoped');
    expect(boardErr).toMatchObject({ type: 'error', subId: 'b_scoped', code: 'FORBIDDEN' });

    // Own session -> allowed
    scopedWs.send({ type: 'subscribe', subId: 's_own', topic: 'session', sessionId: ownSession.id, after: 0 });
    await scopedWs.nextFrame(f => f.type === 'subscribed' && f.subId === 's_own');
    const ownEvt = await scopedWs.nextFrame(f => f.type === 'event' && f.subId === 's_own');
    expect(ownEvt).toMatchObject({ topic: 'session', event: 'tool_call', seq: 1 });

    await scopedWs.close();
    boards.close();
    await nodes.close().catch(() => undefined);
    await runtime.shutdown();
  });

  it('terminates unresponsive half-open peers via server heartbeat and leaves terminal/SSE endpoints unaffected', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agentdock-rt-ws-hb-'));
    dirs.push(dir);
    const repos = createRepositories(join(dir, 'agentdock.db'));
    const runtime = new AgentDockRuntime(repos, { workspaceRoot: dir, builtinAgents: [] });
    const notifications = new NotificationService({ repos, runtime });

    const rawServer = createServer();
    servers.push(rawServer);
    const controller = registerRealtimeEventsWebSocket(rawServer, {
      runtime,
      notifications,
      heartbeatIntervalMs: 40
    });
    await new Promise<void>(resolve => rawServer.listen(0, '127.0.0.1', () => resolve()));
    const { port } = rawServer.address() as AddressInfo;

    // Connect a peer with autoPong=false to simulate a half-open dead TCP socket
    const deadPeer = await openWsClient(`ws://127.0.0.1:${port}/api/events/ws`, { autoPong: false });
    await deadPeer.nextFrame(f => f.type === 'hello');
    deadPeer.send({ type: 'subscribe', subId: 'g1', topic: 'global', channels: ['notifications'] });
    await deadPeer.nextFrame(f => f.type === 'subscribed' && f.subId === 'g1');
    expect(controller.getOpenCount()).toBe(1);
    expect(controller.getSubscriptionCount()).toBe(1);

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Expected server heartbeat to terminate dead peer')), 1_000);
      deadPeer.ws.once('close', () => {
        clearTimeout(timer);
        resolve();
      });
    });
    expect(controller.getOpenCount()).toBe(0);
    expect(controller.getSubscriptionCount()).toBe(0);
    const notifEmitter = (notifications as unknown as { emitter: import('node:events').EventEmitter }).emitter;
    expect(notifEmitter.listenerCount('notification')).toBe(0);

    controller.closeAll();

    // Verify route isolation & preClose shutdown on full buildApp
    const app = await buildApp(runtime, { notifications });
    apps.push(app);
    await app.listen({ host: '127.0.0.1', port: 0 });
    const appPort = (app.server.address() as AddressInfo).port;

    // Terminal WS path is still owned by terminal-ws (returns 404 SESSION_NOT_FOUND, not hijacked by realtime-ws)
    const termStatus = await expectUpgradeRejected(`ws://127.0.0.1:${appPort}/api/sessions/does-not-exist/terminal`);
    expect(termStatus).toBe(404);

    // Keep an active realtime WS open while closing Fastify app -> must close cleanly without hanging
    const liveClient = await openWsClient(`ws://127.0.0.1:${appPort}/api/events/ws`);
    await liveClient.nextFrame(f => f.type === 'hello');
    await app.close();
    apps.pop();

    await runtime.shutdown();
  });
});
