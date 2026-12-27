import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRepositories } from '@agent-dock/agent-dock-storage';
import {
  DEFAULT_HERDR_ENGINE_SETTINGS,
  EXECUTION_ENGINE_CONFIG_KEY,
  TASK_RECOVERY_ORIGIN,
  type ExecutionEngineSettings
} from '@agent-dock/agent-dock-shared';
import { SshSessionDetachedError } from '@agent-dock/agent-dock-acp-client';
import { AgentDockRuntime } from '@agent-dock/agent-dock-runtime';
import { MockHerdrServer } from '../../../packages/herder-client/src/mock-server.js';
import { createDeferred, createL1RuntimeHarness, makeMockAgent } from './_deterministic-harness.js';

describe('L1 RT-09: unified multi-engine contracts (ACPX / Herdr / SSH Detached)', () => {
  let mockHerdr: MockHerdrServer | undefined;

  afterEach(async () => {
    if (mockHerdr) {
      await mockHerdr.close();
      mockHerdr = undefined;
    }
  });

  it('executes ACPX and Herdr sessions side-by-side through ExecutionEngineRegistry with distinct capabilities', async () => {
    mockHerdr = new MockHerdrServer({
      onPrompt: (pane, text, helpers) => {
        setTimeout(() => {
          helpers.appendOutput(pane.pane.pane_id, `Herdr OK: ${text}`);
          helpers.setStatus(pane.pane.pane_id, 'done');
        }, 15);
      }
    });
    const socketPath = await mockHerdr.listen();
    const repos = createRepositories(':memory:');

    const settings: ExecutionEngineSettings = {
      defaultEngine: 'acpx',
      herder: {
        ...DEFAULT_HERDR_ENGINE_SETTINGS,
        socketPath,
        autoStartServer: false,
        enableTranscriptSidecar: false
      }
    };
    await repos.config.set(EXECUTION_ENGINE_CONFIG_KEY, JSON.stringify(settings));

    const runtime = new AgentDockRuntime(repos, {
      probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true }),
      driverFactory: (_agent, _protocol, onEvent) => ({
        async start() {},
        async send(prompt: string) {
          onEvent({ type: 'text', data: { text: `ACPX OK: ${prompt}` } });
          onEvent({ type: 'completed', data: { stopReason: 'end_turn' } });
        },
        async interrupt() {},
        async resume() {},
        async stop() {}
      })
    });

    try {
      await runtime.initialize([
        makeMockAgent({ id: 'kimi', name: 'Kimi', command: 'node' }),
        makeMockAgent({ id: 'qwen', name: 'Qwen', command: 'node', engine: 'herder' })
      ]);

      const acpxSession = await runtime.start({ agentId: 'kimi' });
      const herdrSession = await runtime.start({ agentId: 'qwen' });
      expect(acpxSession.engine).toBe('acpx');
      expect(herdrSession.engine).toBe('herder');
      expect(acpxSession.engineCapabilities?.liveModelSwitch).toBe(true);
      expect(herdrSession.engineCapabilities?.liveTerminalAttach).toBe(true);

      const tAcpx = await runtime.send(acpxSession.id, 'hello-acpx');
      const tHerdr = await runtime.send(herdrSession.id, 'hello-herdr');
      expect(tAcpx.status).toBe('completed');
      expect(tAcpx.finalText).toContain('ACPX OK: hello-acpx');
      expect(tHerdr.status).toBe('completed');
      expect(tHerdr.finalText).toContain('Herdr OK: hello-herdr');
    } finally {
      await runtime.shutdown();
      repos.close();
    }
  });

  it('detaches SSH detached session on local shutdown without cancelling task (task remains running for restart replay)', async () => {
    const turnStarted = createDeferred<void>();
    const sendGate = createDeferred<void>();
    const repos = createRepositories(':memory:');

    const runtime = new AgentDockRuntime(repos, {
      probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true }),
      driverFactory: (_agent, _protocol, onEvent) => ({
        async start() {},
        async send() {
          onEvent({ type: 'text', data: { text: 'remote-part-1' } });
          turnStarted.resolve();
          await sendGate.promise;
          throw new SshSessionDetachedError('Detached on local daemon shutdown');
        },
        async interrupt() {},
        async resume() {},
        async stop() {},
        async detach() {
          sendGate.resolve();
        },
        getEngineMeta: () => ({ sshDetached: true, remoteSeq: 7, remoteHostPid: 99999 })
      })
    });

    try {
      await runtime.initialize([makeMockAgent({ id: 'ssh-agent', name: 'SSH Agent' })]);
      const session = await runtime.start({ agentId: 'ssh-agent', sshHost: 'dev-box' });

      const inFlight = runtime.send(session.id, 'remote build');
      await turnStarted.promise;

      await runtime.shutdown();
      await inFlight;

      // Task MUST remain 'running' and engineMeta MUST preserve remoteSeq + sshDetached=true
      const savedTasks = await repos.tasks.listBySession(session.id);
      expect(savedTasks[0]?.status).toBe('running');
      const savedSession = await repos.sessions.get(session.id);
      expect(savedSession?.engineMeta?.sshDetached).toBe(true);
      expect(savedSession?.engineMeta?.remoteSeq).toBe(7);
    } finally {
      repos.close();
    }
  });
});

describe('L1 RT-10: daemon restart recovery, starting-session archival & orphan discard', () => {
  it('marks leftover running tasks as interrupted(daemon_restart), preserves lastActiveAt, archives stale starting sessions & discards orphans idempotently', async () => {
    const repos = createRepositories(':memory:');
    try {
      const agent = makeMockAgent();
      await repos.agents.save(agent);

      // Seed a session stuck in 'running' with an older last event timestamp
      const lastEventTs = '2026-12-20T08:30:00.000Z';
      await repos.sessions.save({
        id: 'ses-running-crash',
        agentId: agent.id,
        agentName: agent.name,
        title: 'Interrupted by crash',
        cwd: process.cwd(),
        protocol: 'acp',
        state: 'running',
        permissionMode: 'full-trust',
        runId: 'run-crash-1',
        createdAt: '2026-12-20T08:00:00.000Z',
        updatedAt: '2026-12-20T08:30:00.000Z'
      });
      await repos.tasks.save({
        id: 'task-running-crash',
        sessionId: 'ses-running-crash',
        prompt: 'long task before crash',
        status: 'running',
        createdAt: '2026-12-20T08:01:00.000Z',
        updatedAt: '2026-12-20T08:01:00.000Z'
      });
      await repos.events.append({
        id: 'ev-last-active',
        sessionId: 'ses-running-crash',
        sequence: 1,
        type: 'text',
        data: { role: 'assistant', text: 'partial progress' },
        timestamp: lastEventTs
      });

      // Seed an unfinished 'starting' session that should be archived on boot
      await repos.sessions.save({
        id: 'ses-unfinished-start',
        agentId: agent.id,
        agentName: agent.name,
        title: 'Never finished starting',
        cwd: process.cwd(),
        protocol: 'acp',
        state: 'starting',
        permissionMode: 'full-trust',
        runId: 'run-start-1',
        createdAt: '2026-12-20T08:00:00.000Z',
        updatedAt: '2026-12-20T08:00:00.000Z'
      });

      const runtime = new AgentDockRuntime(repos, {
        probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true }),
        driverFactory: (_agent, _protocol, onEvent) => ({
          start: vi.fn(async () => undefined),
          send: vi.fn(async () => {
            onEvent({ type: 'text', data: { text: 'recovered ok' } });
            onEvent({ type: 'completed', data: { stopReason: 'end_turn' } });
          }),
          interrupt: vi.fn(async () => undefined),
          resume: vi.fn(async () => undefined),
          stop: vi.fn(async () => undefined)
        })
      });

      await runtime.initialize([agent]);

      // 1. Running task marked interrupted with daemon_restart candidate preserving lastActiveAt
      const candidates = runtime.getStartupInterruptedTasks();
      expect(candidates).toHaveLength(1);
      expect(candidates[0]?.sessionId).toBe('ses-running-crash');
      expect(candidates[0]?.taskId).toBe('task-running-crash');
      expect(candidates[0]?.lastActiveAt).toBe(lastEventTs);

      const recoveredTask = (await repos.tasks.listBySession('ses-running-crash'))[0];
      expect(recoveredTask?.status).toBe('interrupted');
      expect((await repos.sessions.get('ses-running-crash'))?.interruptIntent).toBe('daemon_restart');

      // 2. Unfinished 'starting' session archived automatically
      const staleStart = await repos.sessions.get('ses-unfinished-start');
      expect(staleStart?.archivedAt).toBeTruthy();

      // 3. Recovery origin anchor preserves detail on user text event
      await runtime.dispatch(
        'ses-running-crash',
        'Resume previous task',
        'queue',
        'Resume previous task full prompt',
        undefined,
        TASK_RECOVERY_ORIGIN
      );
      await new Promise(resolve => setTimeout(resolve, 40));
      const events = await runtime.getEvents('ses-running-crash');
      const recoveryAnchor = events.find(e => e.type === 'text' && (e.data as any)?.origin === TASK_RECOVERY_ORIGIN);
      expect(recoveryAnchor).toBeDefined();

      // 4. Orphan session creation & discard by idempotencyKey
      const orphan = await runtime.start({ agentId: 'mock', idempotencyKey: 'idem-orphan-1' });
      const discardResult = await runtime.discardOrphanSessionByIdempotencyKey('idem-orphan-1');
      expect(discardResult.discarded).toBe(true);
      expect(discardResult.sessionId).toBe(orphan.id);
      const afterDiscard = await repos.sessions.get(orphan.id);
      expect(afterDiscard).toBeUndefined();

      // Second discard call is safely idempotent
      const secondDiscard = await runtime.discardOrphanSession(orphan.id);
      expect(secondDiscard.discarded).toBe(false);

      await runtime.shutdown();
    } finally {
      repos.close();
    }
  });
});
