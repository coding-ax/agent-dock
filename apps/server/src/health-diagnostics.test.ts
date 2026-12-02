import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { createRepositories } from '@agent-dock/agent-dock-storage';
import { AgentDockRuntime } from '@agent-dock/agent-dock-runtime';
import { buildApp } from './app.js';
import { LocaleService } from './locale-service.js';

describe('GET /health runtime diagnostics (#26)', () => {
  const dirs: string[] = [];
  const apps: Array<{ close(): Promise<void> }> = [];

  afterEach(async () => {
    while (apps.length) await apps.pop()!.close().catch(() => undefined);
    while (dirs.length) await rm(dirs.pop()!, { recursive: true, force: true }).catch(() => undefined);
  });

  it('returns safe lightweight metrics and tracks openSseStreams accurately with zero sensitive fields', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agentdock-health-diag-'));
    dirs.push(dir);
    const repos = createRepositories(join(dir, 'agentdock.db'));
    const runtime = new AgentDockRuntime(repos, { workspaceRoot: dir, builtinAgents: [] });
    const locale = new LocaleService({ config: repos.config });
    const app = await buildApp(runtime, { system: { locale } });
    apps.push(app);
    await app.listen({ host: '127.0.0.1', port: 0 });
    const { port } = app.server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;

    const beforeRes = await fetch(`${baseUrl}/health`);
    expect(beforeRes.status).toBe(200);
    const before = await beforeRes.json() as Record<string, unknown>;
    expect(Object.keys(before).sort()).toEqual([
      'activeDrivers',
      'activeTurns',
      'eventLoopLagMs',
      'ok',
      'openSseStreams',
      'uptimeSec'
    ]);
    expect(before.ok).toBe(true);
    expect(typeof before.uptimeSec).toBe('number');
    expect(typeof before.eventLoopLagMs).toBe('number');
    expect(before.openSseStreams).toBe(0);
    expect(before.activeDrivers).toBe(0);
    expect(before.activeTurns).toBe(0);

    // Open a multiplexed SSE stream and verify openSseStreams increments to 1
    const controller = new AbortController();
    const sse = await fetch(`${baseUrl}/api/events/stream?channels=locale`, { signal: controller.signal });
    const reader = sse.body!.getReader();
    await reader.read();

    const during = await (await fetch(`${baseUrl}/health`)).json() as { openSseStreams: number };
    expect(during.openSseStreams).toBe(1);

    controller.abort();
    await reader.cancel().catch(() => undefined);
    await new Promise(resolve => setTimeout(resolve, 60));

    const after = await (await fetch(`${baseUrl}/health`)).json() as { openSseStreams: number };
    expect(after.openSseStreams).toBe(0);
    await runtime.shutdown();
  });
});
