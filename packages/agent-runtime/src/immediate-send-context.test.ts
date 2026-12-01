import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRepositories } from '@agent-dock/agent-dock-storage';
import type { AgentConfig } from '@agent-dock/agent-dock-shared';
import { AgentDockRuntime, type AgentDriver } from './index.js';

const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

function deferred() {
  let resolvePromise!: () => void;
  const promise = new Promise<void>(done => { resolvePromise = done; });
  return { promise, resolve: resolvePromise };
}

function readJsonLines(raw: string): Array<Record<string, any>> {
  return raw.trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
}

describe('immediate send preserves persistent ACP session context (Issue #22)', () => {
  it('stops the active driver without discardSession on both queued immediate send and interrupt-mode dispatch', async () => {
    const mockAgent: AgentConfig = {
      id: 'mock',
      name: 'Mock',
      command: process.execPath,
      args: [],
      protocol: 'acp',
      cwd: '/tmp',
      env: {},
      permissionMode: 'full-trust',
      timeout: 10,
      capabilities: { pause: false, resume: true },
      builtin: false
    };

    const runCase = async (trigger: (runtime: AgentDockRuntime, sessionId: string) => Promise<void>) => {
      const repos = createRepositories(':memory:');
      const gate = deferred();
      let emit!: (event: any) => void;
      const stop = vi.fn(async () => { gate.resolve(); });
      const driver: AgentDriver = {
        start: vi.fn(async () => {}),
        send: vi.fn(async prompt => {
          if (prompt === 'hold') await gate.promise;
          emit({ type: 'text', data: { text: `ok:${prompt}` } });
        }),
        interrupt: vi.fn(async () => {}),
        resume: vi.fn(async () => {}),
        stop
      };
      const runtime = new AgentDockRuntime(repos, {
        probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true }),
        driverFactory: (_a, _p, onEvent) => { emit = onEvent; return driver; }
      });
      try {
        await runtime.initialize([mockAgent]);
        const session = await runtime.start({ agentId: 'mock' });
        await runtime.dispatch(session.id, 'hold');
        await vi.waitFor(() => expect(driver.send).toHaveBeenCalledWith('hold'));
        await trigger(runtime, session.id);
        await vi.waitFor(() => expect(driver.send).toHaveBeenCalledWith('immediate'));
        expect(stop).toHaveBeenCalledTimes(1);
        expect(stop).toHaveBeenCalledWith();
      } finally {
        await runtime.shutdown();
        repos.close();
      }
    };

    await runCase(async (runtime, sessionId) => {
      const queued = await runtime.dispatch(sessionId, 'immediate', 'queue');
      await runtime.steerQueued(sessionId, queued.id);
    });

    await runCase(async (runtime, sessionId) => {
      await runtime.dispatch(sessionId, 'immediate', 'interrupt');
    });
  });

  it('preserves the ACP session ID and prompt history across queued Send immediately through real ACPX', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'agentdock-issue22-steer-'));
    tempDirs.push(cwd);
    const stateFile = join(cwd, 'acp-session-state.json');
    const requestLog = join(cwd, 'acp-requests.jsonl');
    const fixture = resolve('tests/fixtures/persistent-context-acp-agent.mjs');

    const agent: AgentConfig = {
      id: 'persistent-mock',
      name: 'Persistent Mock ACP',
      command: process.execPath,
      args: [fixture],
      protocol: 'acp',
      cwd,
      env: {
        mock_acp_state_file: stateFile,
        mock_request_log: requestLog,
        mock_acp_hold_prompt_ms: '10000'
      },
      permissionMode: 'full-trust',
      timeout: 15,
      capabilities: { pause: false, resume: true },
      builtin: false
    };

    const repos = createRepositories(':memory:');
    const runtime = new AgentDockRuntime(repos, {
      probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true })
    });

    try {
      await runtime.initialize([agent]);
      const session = await runtime.start({ agentId: agent.id, cwd });

      const first = await runtime.send(session.id, 'previous context');
      expect(first.status).toBe('completed');
      expect(JSON.parse(first.finalText ?? '[]')).toEqual(['previous context']);

      const held = await runtime.dispatch(session.id, 'hold', 'queue');
      await vi.waitFor(async () => {
        const events = await runtime.getEvents(session.id);
        expect(events.some(event => event.type === 'thinking' && String((event.data as any)?.text ?? '').includes('Holding turn: hold'))).toBe(true);
      }, { timeout: 10_000 });

      const later = await runtime.dispatch(session.id, 'later', 'queue');
      const immediate = await runtime.dispatch(session.id, 'immediate', 'queue');

      const promoted = await runtime.steerQueued(session.id, immediate.id);
      expect(promoted.id).toBe(immediate.id);

      await vi.waitFor(async () => {
        const tasks = await runtime.getTasks(session.id);
        expect(tasks.find(task => task.id === later.id)?.status).toBe('completed');
      }, { timeout: 15_000 });

      const tasks = await runtime.getTasks(session.id);
      expect(tasks.find(task => task.id === held.id)?.status).toBe('interrupted');
      expect(tasks.find(task => task.id === immediate.id)).toMatchObject({
        id: immediate.id,
        status: 'completed'
      });
      expect(JSON.parse(tasks.find(task => task.id === immediate.id)?.finalText ?? '[]')).toEqual([
        'previous context',
        'hold',
        'immediate'
      ]);
      expect(JSON.parse(tasks.find(task => task.id === later.id)?.finalText ?? '[]')).toEqual([
        'previous context',
        'hold',
        'immediate',
        'later'
      ]);

      const requests = readJsonLines(await readFile(requestLog, 'utf8'));
      const newSessionRequests = requests.filter(entry => entry.method === 'session/new');
      const loadOrResumeRequests = requests.filter(entry => entry.method === 'session/load' || entry.method === 'session/resume');
      const promptRequests = requests.filter(entry => entry.method === 'session/prompt');

      expect(newSessionRequests).toHaveLength(1);
      const originalSessionId = newSessionRequests[0]!.sessionId;
      expect(loadOrResumeRequests.length).toBeGreaterThanOrEqual(1);
      expect(loadOrResumeRequests.every(entry => entry.sessionId === originalSessionId)).toBe(true);
      expect(promptRequests.map(entry => entry.prompt)).toEqual(['previous context', 'hold', 'immediate', 'later']);
      expect(promptRequests.every(entry => entry.sessionId === originalSessionId)).toBe(true);

      const recordPath = join(cwd, '.agentdock', 'acpx', 'sessions', `${encodeURIComponent(session.id)}.json`);
      const record = JSON.parse(await readFile(recordPath, 'utf8'));
      expect(record?.acp_session_id ?? record?.acpSessionId).toBe(originalSessionId);
      expect(record?.acpx?.reset_on_next_ensure).not.toBe(true);
    } finally {
      await runtime.shutdown();
      repos.close();
    }
  }, 30_000);

  it('preserves the ACP session ID and prompt history across interrupt-mode dispatch through real ACPX', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'agentdock-issue22-interrupt-'));
    tempDirs.push(cwd);
    const stateFile = join(cwd, 'acp-session-state.json');
    const requestLog = join(cwd, 'acp-requests.jsonl');
    const fixture = resolve('tests/fixtures/persistent-context-acp-agent.mjs');

    const agent: AgentConfig = {
      id: 'persistent-mock',
      name: 'Persistent Mock ACP',
      command: process.execPath,
      args: [fixture],
      protocol: 'acp',
      cwd,
      env: {
        mock_acp_state_file: stateFile,
        mock_request_log: requestLog,
        mock_acp_hold_prompt_ms: '10000'
      },
      permissionMode: 'full-trust',
      timeout: 15,
      capabilities: { pause: false, resume: true },
      builtin: false
    };

    const repos = createRepositories(':memory:');
    const runtime = new AgentDockRuntime(repos, {
      probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true })
    });

    try {
      await runtime.initialize([agent]);
      const session = await runtime.start({ agentId: agent.id, cwd });

      const first = await runtime.send(session.id, 'previous context');
      expect(first.status).toBe('completed');
      expect(JSON.parse(first.finalText ?? '[]')).toEqual(['previous context']);

      const held = await runtime.dispatch(session.id, 'hold', 'queue');
      await vi.waitFor(async () => {
        const events = await runtime.getEvents(session.id);
        expect(events.some(event => event.type === 'thinking' && String((event.data as any)?.text ?? '').includes('Holding turn: hold'))).toBe(true);
      }, { timeout: 10_000 });

      const later = await runtime.dispatch(session.id, 'later', 'queue');
      const immediate = await runtime.dispatch(session.id, 'immediate', 'interrupt');

      await vi.waitFor(async () => {
        const tasks = await runtime.getTasks(session.id);
        expect(tasks.find(task => task.id === later.id)?.status).toBe('completed');
      }, { timeout: 15_000 });

      const tasks = await runtime.getTasks(session.id);
      expect(tasks.find(task => task.id === held.id)?.status).toBe('interrupted');
      expect(tasks.find(task => task.id === immediate.id)?.status).toBe('completed');
      expect(JSON.parse(tasks.find(task => task.id === immediate.id)?.finalText ?? '[]')).toEqual([
        'previous context',
        'hold',
        'immediate'
      ]);
      expect(JSON.parse(tasks.find(task => task.id === later.id)?.finalText ?? '[]')).toEqual([
        'previous context',
        'hold',
        'immediate',
        'later'
      ]);

      const requests = readJsonLines(await readFile(requestLog, 'utf8'));
      const newSessionRequests = requests.filter(entry => entry.method === 'session/new');
      const loadOrResumeRequests = requests.filter(entry => entry.method === 'session/load' || entry.method === 'session/resume');
      const promptRequests = requests.filter(entry => entry.method === 'session/prompt');

      expect(newSessionRequests).toHaveLength(1);
      const originalSessionId = newSessionRequests[0]!.sessionId;
      expect(loadOrResumeRequests.length).toBeGreaterThanOrEqual(1);
      expect(loadOrResumeRequests.every(entry => entry.sessionId === originalSessionId)).toBe(true);
      expect(promptRequests.map(entry => entry.prompt)).toEqual(['previous context', 'hold', 'immediate', 'later']);
      expect(promptRequests.every(entry => entry.sessionId === originalSessionId)).toBe(true);
    } finally {
      await runtime.shutdown();
      repos.close();
    }
  }, 30_000);
});
