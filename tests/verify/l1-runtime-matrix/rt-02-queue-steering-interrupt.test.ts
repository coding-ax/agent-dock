import { describe, expect, it } from 'vitest';
import type { AcpSteerResult } from '@agent-dock/agent-dock-acp-client';
import { createDeferred, createL1RuntimeHarness } from './_deterministic-harness.js';

describe('L1 RT-02: queue FIFO, preemption, idempotency, mid-turn steering & interruptIntent (#189)', () => {
  it('enforces FIFO queue ordering, clientMessageId replay deduplication, queue edit & cancel', async () => {
    const firstTurnGate = createDeferred<void>();
    const firstTurnStarted = createDeferred<void>();
    const executed: string[] = [];

    const h = createL1RuntimeHarness({
      onSend: async ({ prompt, emit }) => {
        executed.push(prompt);
        if (prompt === 'turn-1') {
          firstTurnStarted.resolve();
          await firstTurnGate.promise;
        }
        emit({ type: 'text', data: { text: `done:${prompt}` } });
        emit({ type: 'completed', data: { stopReason: 'end_turn' } });
      }
    });

    try {
      await h.init();
      const session = await h.runtime.start({ agentId: 'mock' });

      const t1 = await h.runtime.dispatch(session.id, 'turn-1', 'queue', 'turn-1', undefined, undefined, 'cmsg-1');
      await firstTurnStarted.promise;

      // Replay with same clientMessageId must deduplicate and return the same task
      const t1Replay = await h.runtime.dispatch(session.id, 'turn-1', 'queue', 'turn-1', undefined, undefined, 'cmsg-1');
      expect(t1Replay.id).toBe(t1.id);

      const t2 = await h.runtime.dispatch(session.id, 'turn-2-orig', 'queue', 'turn-2-orig', undefined, undefined, 'cmsg-2');
      const t3 = await h.runtime.dispatch(session.id, 'turn-3-cancel-me', 'queue', 'turn-3-cancel-me', undefined, undefined, 'cmsg-3');
      const t4 = await h.runtime.dispatch(session.id, 'turn-4', 'queue', 'turn-4', undefined, undefined, 'cmsg-4');

      // Edit queued t2 & cancel queued t3
      const edited = await h.runtime.updateQueued(session.id, t2.id, 'turn-2-edited', 'turn-2-edited');
      expect(edited.prompt).toBe('turn-2-edited');
      await h.runtime.cancelQueued(session.id, t3.id);

      firstTurnGate.resolve();
      await h.waitForCondition(async () => {
        const tasks = await h.runtime.getTasks(session.id);
        return tasks.find(t => t.id === t4.id)?.status === 'completed';
      });

      expect(executed).toEqual(['turn-1', 'turn-2-edited', 'turn-4']);
      const tasks = await h.runtime.getTasks(session.id);
      expect(tasks.find(t => t.id === t3.id)?.status).toBe('cancelled');
    } finally {
      await h.cleanup();
    }
  });

  it('handles steerQueued mid-turn injection (steered:true, no taskId), risk-policy mismatch block, and unsupported/idle fallback branches', async () => {
    let steerBehavior: () => AcpSteerResult = () => ({ outcome: 'injected' });
    let holdGate = createDeferred<void>();
    let turnStarted = createDeferred<void>();
    let stoppedOrInterruptedCount = 0;

    const h = createL1RuntimeHarness({
      supportsMidTurnSteering: true,
      onInterrupt: async () => {
        stoppedOrInterruptedCount += 1;
        holdGate.resolve();
      },
      onStop: async () => {
        stoppedOrInterruptedCount += 1;
        holdGate.resolve();
      },
      onSteerMidTurn: async () => steerBehavior(),
      onSend: async ({ prompt, emit }) => {
        if (prompt.startsWith('hold:')) {
          turnStarted.resolve();
          await holdGate.promise;
          emit({ type: 'completed', data: { stopReason: 'cancelled' } });
          return;
        }
        emit({ type: 'text', data: { text: `ok:${prompt}` } });
        emit({ type: 'completed', data: { stopReason: 'end_turn' } });
      }
    });

    try {
      await h.init();
      const session = await h.runtime.start({ agentId: 'mock' });

      // 1. Successful mid-turn steering: emits user text with steered:true and WITHOUT taskId
      await h.runtime.dispatch(session.id, 'hold:turn-a', 'queue');
      await turnStarted.promise;

      const qSteer = await h.runtime.dispatch(session.id, 'nudge-mid-turn', 'queue');
      const steerRes = await h.runtime.steerQueued(session.id, qSteer.id, { mode: 'mid-turn' });
      expect(steerRes.steerOutcome).toBe('injected');

      // 2. Risk policy mismatch blocks mid-turn steering
      const qRisk = await h.runtime.dispatch(
        session.id,
        'risk-protected',
        'queue',
        'risk-protected',
        { enabled: true, authorized: false, pattern: 'rm -rf' }
      );
      await expect(
        h.runtime.steerQueued(session.id, qRisk.id, { mode: 'mid-turn', fallbackToInterrupt: false })
      ).rejects.toThrow();
      await h.runtime.cancelQueued(session.id, qRisk.id);

      // 3. Unsupported steering with fallbackToInterrupt: false keeps turn running and rejects cleanly
      steerBehavior = () => ({ outcome: 'unsupported', reason: 'not supported' });
      const qUnsup = await h.runtime.dispatch(session.id, 'unsup-nudge', 'queue');
      await expect(
        h.runtime.steerQueued(session.id, qUnsup.id, { mode: 'mid-turn', fallbackToInterrupt: false })
      ).rejects.toThrow();

      // 4. Unsupported steering with fallbackToInterrupt: true falls back to terminating active turn & promoting qUnsup
      const fallbackRes = await h.runtime.steerQueued(session.id, qUnsup.id, { mode: 'mid-turn', fallbackToInterrupt: true });
      expect(fallbackRes.steerOutcome).toBe('fallback_interrupt');
      expect(stoppedOrInterruptedCount).toBeGreaterThanOrEqual(1);

      await h.waitForCondition(async () => {
        const tasks = await h.runtime.getTasks(session.id);
        return tasks.find(t => t.id === qUnsup.id)?.status === 'completed';
      });

      const events = await h.runtime.getEvents(session.id);
      const steeredEvent = events.find(e => e.type === 'text' && (e.data as any)?.steered === true);
      expect(steeredEvent).toBeDefined();
      expect((steeredEvent?.data as any)?.role).toBe('user');
      expect((steeredEvent?.data as any)?.taskId).toBeUndefined();
    } finally {
      await h.cleanup();
    }
  });

  it('distinguishes interruptIntent across user interrupt, agent_cancelled, and daemon_restart, releasing activeTurns cleanly', async () => {
    let gate = createDeferred<void>();
    let started = createDeferred<void>();
    let mode: 'user-interrupt' | 'agent-cancelled' | 'shutdown-restart' | 'normal' = 'user-interrupt';

    const h = createL1RuntimeHarness({
      onInterrupt: async () => {
        gate.resolve();
      },
      onStop: async () => {
        gate.resolve();
      },
      onSend: async ({ prompt, emit }) => {
        started.resolve();
        if (mode === 'agent-cancelled') {
          emit({ type: 'completed', data: { stopReason: 'cancelled' } });
          return;
        }
        if (mode === 'user-interrupt' || mode === 'shutdown-restart') {
          await gate.promise;
          emit({ type: 'completed', data: { stopReason: 'cancelled' } });
          return;
        }
        emit({ type: 'text', data: { text: `ok:${prompt}` } });
        emit({ type: 'completed', data: { stopReason: 'end_turn' } });
      }
    });

    try {
      await h.init();
      const session = await h.runtime.start({ agentId: 'mock' });

      // 1. User interrupt
      const tUser = h.runtime.send(session.id, 'long-work-1');
      await started.promise;
      await h.runtime.interrupt(session.id);
      const resUser = await tUser;
      expect(resUser.status).toBe('interrupted');
      expect((await h.runtime.getSession(session.id))?.interruptIntent).toBe('user');
      expect(h.turnEvents.at(-1)?.interruptIntent).toBe('user');

      // 2. Agent self-cancelled (no user interrupt called) -> activeTurns lock was released!
      mode = 'agent-cancelled';
      started = createDeferred<void>();
      const resAgent = await h.runtime.send(session.id, 'self-cancel');
      expect(resAgent.status).toBe('interrupted');
      expect((await h.runtime.getSession(session.id))?.interruptIntent).toBe('agent_cancelled');

      // 3. Normal turn works immediately after interrupts (proves activeTurns lock released)
      mode = 'normal';
      const resOk = await h.runtime.send(session.id, 'recovery-turn');
      expect(resOk.status).toBe('completed');

      // 4. Daemon shutdown marks running task with daemon_restart intent
      mode = 'shutdown-restart';
      gate = createDeferred<void>();
      started = createDeferred<void>();
      const tShutdown = h.runtime.send(session.id, 'in-flight-at-shutdown');
      await started.promise;
      await h.runtime.shutdown();
      await tShutdown;
      expect((await h.repos.sessions.get(session.id))?.interruptIntent).toBe('daemon_restart');
    } finally {
      await h.cleanup();
    }
  });
});
