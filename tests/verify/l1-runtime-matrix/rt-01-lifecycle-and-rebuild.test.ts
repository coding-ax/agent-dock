import { describe, expect, it } from 'vitest';
import { createDeferred, createL1RuntimeHarness, makeMockAgent } from './_deterministic-harness.js';

describe('L1 RT-01: lifecycle cold-start, deferStart failure, stale-session rebuild & hasToolCalls guard (#198/#201)', () => {
  it('archives session and calls stop({ discardSession: true }) when cold start fails', async () => {
    const h = createL1RuntimeHarness({
      onStart: async () => {
        throw new Error('cold start handshake failed');
      }
    });
    try {
      await h.init();
      await expect(h.runtime.start({ agentId: 'mock' })).rejects.toThrow('cold start handshake failed');

      const allSessions = await h.repos.sessions.list({ includeArchived: true });
      expect(allSessions).toHaveLength(1);
      expect(allSessions[0]?.archivedAt).toBeTruthy();
      expect(h.latestDriver()?.stopCalls).toContainEqual({ discardSession: true });
    } finally {
      await h.cleanup();
    }
  });

  it('recovers deferStart initial connection failure back to idle/failed and fails queued tasks without stalling in starting', async () => {
    const startGate = createDeferred<void>();
    const h = createL1RuntimeHarness({
      onStart: async () => {
        await startGate.promise;
        throw new Error('deferred cold start timeout');
      }
    });
    try {
      await h.init();
      const session = await h.runtime.start({ agentId: 'mock', deferStart: true });
      expect(session.state).toBe('starting');

      const queued = await h.runtime.dispatch(session.id, 'first prompt while starting', 'queue');
      expect(queued.status).toBe('queued');

      startGate.resolve();
      await h.waitForCondition(async () => {
        const s = await h.runtime.getSession(session.id);
        return s?.state !== 'starting';
      });

      const updatedSession = await h.runtime.getSession(session.id);
      expect(updatedSession?.state).not.toBe('starting');
      expect(['idle', 'failed']).toContain(updatedSession?.state);
      const tasks = await h.runtime.getTasks(session.id);
      expect(tasks[0]?.status).toBe('failed');
      expect(h.runtime.hasQueuedTasks(session.id)).toBe(false);
    } finally {
      await h.cleanup();
    }
  });

  it('rebuilds stale session on the SAME turn with one-time context bridge, preserves Turn N+1 cleanliness, and blocks stale resumeSessionId reuse', async () => {
    let failNextStale = false;
    const h = createL1RuntimeHarness({
      onSend: async ({ prompt, emit }) => {
        if (failNextStale) {
          failNextStale = false;
          // Nested Error.cause + JSON-RPC data.details error chain (#198/#201)
          const inner = Object.assign(new Error('Internal error'), {
            data: { details: 'Resource not found: stale-acp-session-42' }
          });
          throw new Error('ACP session send failed', { cause: inner });
        }
        emit({ type: 'text', data: { text: `answer:${prompt.slice(-24)}` } });
        emit({ type: 'completed', data: { stopReason: 'end_turn' } });
      }
    });

    try {
      await h.init();
      const session = await h.runtime.start({
        agentId: 'mock',
        resumeSessionId: 'external-stale-id-99'
      });
      expect(h.drivers[0]?.resumeSessionId).toBe('external-stale-id-99');

      // Turn 1: establishes history fact in SQLite
      const t1 = await h.runtime.send(session.id, 'Remember secret codename: MERLION-SG');
      expect(t1.status).toBe('completed');

      // Turn 2: underlying session expired; driver throws nested cause Resource not found
      failNextStale = true;
      const t2 = await h.runtime.send(session.id, 'What is the codename?');
      expect(t2.status).toBe('completed');

      // Must have rebuilt on Turn 2, discarded old session, and injected <previous-conversation-summary>
      expect(h.drivers.length).toBeGreaterThanOrEqual(2);
      expect(h.drivers[0]?.stopCalls).toContainEqual({ discardSession: true });
      // Rebuilt driver must NOT carry forward the invalidated external resumeSessionId
      expect(h.drivers[1]?.resumeSessionId).toBeUndefined();

      const retryPrompt = h.drivers[1]?.sentPrompts[0] ?? '';
      expect(retryPrompt).toContain('<previous-conversation-summary');
      expect(retryPrompt).toContain('MERLION-SG');
      expect(retryPrompt).toContain('[当前用户消息]\nWhat is the codename?');

      const events = await h.runtime.getEvents(session.id);
      expect(events.some(e => e.type === 'status' && (e.data as any)?.state === 'session_rebuilt')).toBe(true);

      // Turn 3: context bridge was consumed once on Turn 2; Turn 3 must NOT re-inject summary
      const t3 = await h.runtime.send(session.id, 'Follow-up turn 3');
      expect(t3.status).toBe('completed');
      const turn3Prompt = h.allPrompts.at(-1) ?? '';
      expect(turn3Prompt).toBe('Follow-up turn 3');
      expect(turn3Prompt).not.toContain('<previous-conversation-summary');
    } finally {
      await h.cleanup();
    }
  });

  it('forbids automatic rebuild once tool calls have already executed on the failing turn (hasToolCalls guard)', async () => {
    let turnCount = 0;
    const h = createL1RuntimeHarness({
      agents: [makeMockAgent()],
      onSend: async ({ emit }) => {
        turnCount += 1;
        if (turnCount === 1) {
          emit({ type: 'text', data: { text: 'Initial setup complete.' } });
          emit({ type: 'completed', data: { stopReason: 'end_turn' } });
          return;
        }
        // Emit a real side-effecting tool call BEFORE throwing a session-incompatible error
        emit({ type: 'tool_call', data: { id: 'tc-side-effect', name: 'bash', input: { cmd: 'deploy.sh' }, status: 'running' } });
        emit({ type: 'tool_result', data: { id: 'tc-side-effect', name: 'bash', output: 'deployed', status: 'completed' } });
        throw new Error('Session has ended');
      }
    });

    try {
      await h.init();
      const session = await h.runtime.start({ agentId: 'mock' });
      const t1 = await h.runtime.send(session.id, 'turn 1');
      expect(t1.status).toBe('completed');

      await expect(h.runtime.send(session.id, 'run deploy')).rejects.toThrow('Session has ended');
      const tasks = await h.runtime.getTasks(session.id);
      expect(tasks.at(-1)?.status).toBe('failed');
      // Must NOT have retried or spawned a second driver (would double-execute deploy.sh!)
      expect(h.drivers).toHaveLength(1);
      expect(turnCount).toBe(2);
      const events = await h.runtime.getEvents(session.id);
      expect(events.some(e => e.type === 'status' && (e.data as any)?.state === 'session_rebuilt')).toBe(false);
    } finally {
      await h.cleanup();
    }
  });
});
