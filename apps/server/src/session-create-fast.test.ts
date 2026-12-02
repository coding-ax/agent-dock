import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentConfig } from '@agent-dock/agent-dock-shared';
import { createRepositories } from '@agent-dock/agent-dock-storage';
import { AgentDockRuntime, type NormalizedDriverEvent } from '@agent-dock/agent-dock-runtime';
import { buildApp } from './app.js';

const apps: Array<{ close(): Promise<void> }> = [];
const runtimes: AgentDockRuntime[] = [];
const repositories: Array<{ close(): void }> = [];

afterEach(async () => {
  await Promise.all(apps.splice(0).map(app => app.close()));
  await Promise.all(runtimes.splice(0).map(rt => rt.shutdown()));
  for (const repo of repositories.splice(0)) repo.close();
});

const mockAgent: AgentConfig = {
  id: 'mock',
  name: 'Mock Agent',
  command: process.execPath,
  args: [],
  protocol: 'acp',
  cwd: process.cwd(),
  model: 'mock-1',
  env: {},
  permissionMode: 'full-trust',
  timeout: 600,
  capabilities: { pause: false, resume: true },
  builtin: false
};

describe('POST /api/sessions fast deferred creation with initialPrompt', () => {
  it('validates deferStart and initialPrompt and forwards combined create + dispatch cleanly', async () => {
    const session = { id: 'ses_fast', agentId: 'mock', state: 'starting', cwd: '/tmp', permissionMode: 'full-trust', runId: 'r1', createdAt: '2026-12-02T00:00:00.000Z', updatedAt: '2026-12-02T00:00:00.000Z' };
    const task = { id: 'task_1', sessionId: 'ses_fast', prompt: 'hello world', status: 'queued', createdAt: '2026-12-02T00:00:00.000Z', updatedAt: '2026-12-02T00:00:00.000Z' };
    const runtime: any = {
      start: vi.fn(async () => session),
      dispatch: vi.fn(async () => task),
      getSessionWithTitle: vi.fn(async () => ({ ...session, title: 'hello world', titleSource: 'first_prompt' }))
    };
    const app = await buildApp(runtime);
    apps.push(app);

    const badDefer = await app.inject({ method: 'POST', url: '/api/sessions', payload: { agentId: 'mock', deferStart: 'yes' } });
    expect(badDefer.statusCode).toBe(400);
    expect(badDefer.json().error.code).toBe('INVALID_DEFER_START');

    const badPrompt = await app.inject({ method: 'POST', url: '/api/sessions', payload: { agentId: 'mock', initialPrompt: 123 } });
    expect(badPrompt.statusCode).toBe(400);
    expect(badPrompt.json().error.code).toBe('INVALID_PROMPT');

    const res = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      payload: {
        agentId: 'mock',
        deferStart: true,
        initialPrompt: '  hello world  ',
        clientMessageId: 'cmsg-fast-1'
      }
    });
    expect(res.statusCode).toBe(200);
    expect(runtime.start).toHaveBeenCalledWith(expect.objectContaining({
      agentId: 'mock',
      deferStart: true
    }));
    expect(runtime.dispatch).toHaveBeenCalledWith(
      'ses_fast',
      'hello world',
      'queue',
      'hello world',
      undefined,
      undefined,
      'cmsg-fast-1'
    );
    expect(res.json()).toMatchObject({
      id: 'ses_fast',
      state: 'starting',
      title: 'hello world',
      initialTask: task
    });
  });

  it('returns HTTP 200 before slow driver cold-start completes and finishes the initial task in background', async () => {
    const repos = createRepositories(':memory:');
    repositories.push(repos);
    await repos.agents.save(mockAgent);

    let releaseStart!: () => void;
    let emitEvent!: (event: NormalizedDriverEvent) => void;
    const runtime = new AgentDockRuntime(repos, {
      probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true }),
      driverFactory: (_agent, _protocol, onEvent) => {
        emitEvent = onEvent;
        return {
          start: () => new Promise<void>(resolve => { releaseStart = resolve; }),
          send: async (prompt: string) => {
            emitEvent({ type: 'text', data: { text: `done:${prompt}` } });
            emitEvent({ type: 'completed', data: { reason: 'end_turn' } });
          },
          interrupt: async () => undefined,
          resume: async () => undefined,
          stop: async () => undefined
        };
      }
    });
    runtimes.push(runtime);
    const app = await buildApp(runtime);
    apps.push(app);

    const t0 = Date.now();
    const created = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      payload: {
        agentId: 'mock',
        deferStart: true,
        initialPrompt: 'Check latency',
        clientMessageId: 'cmsg-e2e-1'
      }
    });
    const elapsedMs = Date.now() - t0;
    expect(created.statusCode).toBe(200);
    expect(elapsedMs).toBeLessThan(200);

    const body = created.json();
    expect(body.state).toBe('starting');
    expect(body.title).toBe('Check latency');
    expect(body.initialTask).toMatchObject({
      sessionId: body.id,
      prompt: 'Check latency',
      status: 'queued'
    });

    // Release slow cold start and verify the initial task finishes cleanly.
    releaseStart();
    const deadline = Date.now() + 2_000;
    while (Date.now() < deadline) {
      const tasksRes = await app.inject({ method: 'GET', url: `/api/sessions/${body.id}/tasks` });
      if (tasksRes.json()[0]?.status === 'completed') break;
      await new Promise(resolve => setTimeout(resolve, 15));
    }
    const finalTasks = (await app.inject({ method: 'GET', url: `/api/sessions/${body.id}/tasks` })).json();
    expect(finalTasks).toHaveLength(1);
    expect(finalTasks[0].status).toBe('completed');
  });
});
