import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { createRepositories } from '@agent-dock/agent-dock-storage';
import { AgentDockRuntime } from '@agent-dock/agent-dock-runtime';
import { buildApp } from './app.js';
import { LocaleService } from './locale-service.js';
import { NodeService } from './nodes/service.js';
import { NotificationService } from './notifications/service.js';
import { ThemeService } from './themes/service.js';
import { issueSessionToken } from './web-access.js';
import { parseGlobalEventChannels, type GlobalEventsMuxFrame } from './events-stream.js';

interface ParsedSseMessage {
  id?: string;
  event?: string;
  data?: string;
}

async function openSseReader(url: string, headers: Record<string, string> = {}) {
  const controller = new AbortController();
  const response = await fetch(url, { headers, signal: controller.signal });
  if (!response.ok || !response.body) {
    throw new Error(`SSE connect failed: ${response.status}`);
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const queue: ParsedSseMessage[] = [];
  const waiters: Array<(msg: ParsedSseMessage) => void> = [];

  const pump = (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let idx = buffer.indexOf('\n\n');
        while (idx >= 0) {
          const block = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          const msg: ParsedSseMessage = {};
          const dataLines: string[] = [];
          for (const rawLine of block.split('\n')) {
            const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
            if (!line || line.startsWith(':')) continue;
            const colon = line.indexOf(':');
            const field = colon < 0 ? line : line.slice(0, colon);
            const val = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '');
            if (field === 'id') msg.id = val;
            else if (field === 'event') msg.event = val;
            else if (field === 'data') dataLines.push(val);
          }
          if (dataLines.length) {
            msg.data = dataLines.join('\n');
            const waiter = waiters.shift();
            if (waiter) waiter(msg);
            else queue.push(msg);
          }
          idx = buffer.indexOf('\n\n');
        }
      }
    } catch {
      /* aborted on close */
    }
  })();

  const nextEvent = (timeoutMs = 3_000): Promise<ParsedSseMessage> => {
    if (queue.length) return Promise.resolve(queue.shift()!);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const i = waiters.indexOf(onMsg);
        if (i >= 0) waiters.splice(i, 1);
        reject(new Error(`Timed out waiting for SSE event after ${timeoutMs}ms`));
      }, timeoutMs);
      const onMsg = (msg: ParsedSseMessage) => {
        clearTimeout(timer);
        resolve(msg);
      };
      waiters.push(onMsg);
    });
  };

  const close = async () => {
    controller.abort();
    await reader.cancel().catch(() => undefined);
    await pump.catch(() => undefined);
  };

  return { response, nextEvent, close };
}

describe('GET /api/events/stream multiplexed global SSE (#25)', () => {
  const dirs: string[] = [];
  const apps: Array<{ close(): Promise<void> }> = [];

  afterEach(async () => {
    while (apps.length) {
      await apps.pop()!.close().catch(() => undefined);
    }
    while (dirs.length) {
      await rm(dirs.pop()!, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('parses channel lists with defaults and ignores unknown names', () => {
    expect(parseGlobalEventChannels()).toEqual(['notifications', 'themes', 'locale']);
    expect(parseGlobalEventChannels('themes, locale, themes, unknown')).toEqual(['themes', 'locale']);
  });

  it('multiplexes notifications, themes, and locale over a single SSE connection and cleans up on close', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agentdock-mux-sse-'));
    dirs.push(dir);
    const repos = createRepositories(join(dir, 'agentdock.db'));
    const runtime = new AgentDockRuntime(repos, { workspaceRoot: dir, builtinAgents: [] });
    const notifications = new NotificationService({ repos, runtime });
    const themes = new ThemeService({ config: repos.config });
    const locale = new LocaleService({ config: repos.config });

    const app = await buildApp(runtime, {
      notifications,
      themes,
      system: { locale }
    });
    apps.push(app);
    await app.listen({ host: '127.0.0.1', port: 0 });
    const { port } = app.server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;

    const sse = await openSseReader(`${baseUrl}/api/events/stream?channels=notifications,themes,locale`);
    const ready = await sse.nextEvent();
    expect(ready.event).toBe('ready');
    expect(JSON.parse(ready.data!)).toEqual({ channels: ['notifications', 'themes', 'locale'] });

    // 1. Trigger locale update
    await locale.setLocale({ preference: 'en-US' });
    const localeMsg = await sse.nextEvent();
    expect(localeMsg.event).toBe('mux');
    const localeFrame = JSON.parse(localeMsg.data!) as GlobalEventsMuxFrame;
    expect(localeFrame.channel).toBe('locale');
    expect(localeFrame.event).toBe('locale.updated');
    expect((localeFrame.data as { locale: string }).locale).toBe('en-US');

    // 2. Trigger theme update
    await themes.activate({ modePreference: 'dark' });
    const themeMsg = await sse.nextEvent();
    expect(themeMsg.event).toBe('mux');
    const themeFrame = JSON.parse(themeMsg.data!) as GlobalEventsMuxFrame;
    expect(themeFrame.channel).toBe('themes');
    expect(themeFrame.event).toBe('theme.updated');

    // 3. Trigger notification broadcast
    const emitter = (notifications as unknown as { emitter: import('node:events').EventEmitter }).emitter;
    expect(emitter.listenerCount('notification')).toBe(1);
    emitter.emit('notification', {
      id: 'notif-1',
      kind: 'completed',
      sessionId: 'sess-1',
      sessionTitle: 'Demo',
      timestamp: new Date().toISOString()
    });
    const notifMsg = await sse.nextEvent();
    expect(notifMsg.event).toBe('mux');
    expect(notifMsg.id).toBe('notifications:notif-1');
    const notifFrame = JSON.parse(notifMsg.data!) as GlobalEventsMuxFrame;
    expect(notifFrame.channel).toBe('notifications');
    expect(notifFrame.event).toBe('notification');
    expect((notifFrame.data as { id: string }).id).toBe('notif-1');

    // Verify legacy single-channel endpoint still works backward-compatibly
    const legacyLocale = await openSseReader(`${baseUrl}/api/system/locale/stream`);
    await locale.setLocale({ preference: 'zh-CN' });
    const legacyMsg = await legacyLocale.nextEvent();
    expect(legacyMsg.event).toBe('locale.updated');
    await legacyLocale.close();

    // Closing the multiplexed stream releases listeners cleanly
    await sse.close();
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(emitter.listenerCount('notification')).toBe(0);
    await runtime.shutdown();
  });

  it('scopes notifications on /api/events/stream when authenticated with a session token', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agentdock-mux-auth-'));
    dirs.push(dir);
    const repos = createRepositories(join(dir, 'agentdock.db'));
    const runtime = new AgentDockRuntime(repos, { workspaceRoot: dir, builtinAgents: [] });
    const notifications = new NotificationService({ repos, runtime });
    const themes = new ThemeService({ config: repos.config });
    const locale = new LocaleService({ config: repos.config });
    const secret = 'test-secret-for-mux-stream';

    const app = await buildApp(runtime, {
      notifications,
      themes,
      system: { locale },
      webAuth: { enabled: true, secret }
    });
    apps.push(app);
    await app.listen({ host: '127.0.0.1', port: 0 });
    const { port } = app.server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;

    const sessionToken = issueSessionToken('sess-allowed', secret);
    const sse = await openSseReader(
      `${baseUrl}/api/events/stream?channels=notifications,themes&t=${encodeURIComponent(sessionToken)}`,
      { 'x-forwarded-for': '203.0.113.10' }
    );
    const ready = await sse.nextEvent();
    expect(ready.event).toBe('ready');

    const emitter = (notifications as unknown as { emitter: import('node:events').EventEmitter }).emitter;
    // Emit a notification for another session (must be filtered out) followed by the allowed session
    emitter.emit('notification', { id: 'notif-other', kind: 'completed', sessionId: 'sess-other', timestamp: new Date().toISOString() });
    emitter.emit('notification', { id: 'notif-allowed', kind: 'completed', sessionId: 'sess-allowed', timestamp: new Date().toISOString() });

    const received = await sse.nextEvent();
    const frame = JSON.parse(received.data!) as GlobalEventsMuxFrame;
    expect(frame.channel).toBe('notifications');
    expect((frame.data as { id: string }).id).toBe('notif-allowed');

    await sse.close();
    await runtime.shutdown();
  });

  it('multiplexes nodes events on /api/events/stream?channels=...,nodes and hides nodes from session-scoped tokens (#211)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agentdock-mux-nodes-'));
    dirs.push(dir);
    const repos = createRepositories(join(dir, 'agentdock.db'));
    const runtime = new AgentDockRuntime(repos, { workspaceRoot: dir, builtinAgents: [] });
    const notifications = new NotificationService({ repos, runtime });
    const themes = new ThemeService({ config: repos.config });
    const locale = new LocaleService({ config: repos.config });
    const nodes = new NodeService({ repos, runtime, port: 0, version: '0.4.56' });
    const secret = 'test-secret-for-mux-nodes';

    const app = await buildApp(runtime, {
      notifications,
      themes,
      nodes,
      system: { locale },
      webAuth: { enabled: true, secret }
    });
    apps.push(app);
    await app.listen({ host: '127.0.0.1', port: 0 });
    const { port } = app.server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;

    // Full-access localhost stream gets nodes channel
    const fullSse = await openSseReader(`${baseUrl}/api/events/stream?channels=notifications,themes,locale,nodes`);
    const fullReady = await fullSse.nextEvent();
    expect(fullReady.event).toBe('ready');
    expect(JSON.parse(fullReady.data!)).toEqual({ channels: ['notifications', 'themes', 'locale', 'nodes'] });

    // Trigger real nodes events via NodeService.emitChange
    const emitNodeChange = (nodes as unknown as { emitChange(type: 'node.updated' | 'node.removed' | 'hub_link.updated', nodeId?: string): void }).emitChange.bind(nodes);
    emitNodeChange('node.updated', 'node-remote-1');
    const nodeMsg = await fullSse.nextEvent();
    expect(nodeMsg.event).toBe('mux');
    const nodeFrame = JSON.parse(nodeMsg.data!) as GlobalEventsMuxFrame;
    expect(nodeFrame.channel).toBe('nodes');
    expect(nodeFrame.event).toBe('node.updated');

    emitNodeChange('hub_link.updated', 'hub-link-1');
    const linkMsg = await fullSse.nextEvent();
    expect(linkMsg.event).toBe('mux');
    const linkFrame = JSON.parse(linkMsg.data!) as GlobalEventsMuxFrame;
    expect(linkFrame.channel).toBe('nodes');
    expect(linkFrame.event).toBe('hub_link.updated');

    // Session-scoped token must NOT receive nodes channel
    const sessionToken = issueSessionToken('sess-scoped-only', secret);
    const scopedSse = await openSseReader(
      `${baseUrl}/api/events/stream?channels=notifications,themes,locale,nodes&t=${encodeURIComponent(sessionToken)}`,
      { 'x-forwarded-for': '203.0.113.10' }
    );
    const scopedReady = await scopedSse.nextEvent();
    expect(scopedReady.event).toBe('ready');
    expect(JSON.parse(scopedReady.data!)).toEqual({ channels: ['notifications', 'themes', 'locale'] });

    await scopedSse.close();
    await fullSse.close();
    await nodes.close().catch(() => undefined);
    await runtime.shutdown();
  });
});
