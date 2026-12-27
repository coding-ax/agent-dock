import { describe, expect, it } from 'vitest';
import { createRealAcpxHarness, waitForCondition } from './_acpx-harness.js';

describe('L2-A: real stdio _session/steering, Antigravity concurrent steering, cancel & permission matrix', () => {
  it('verifies _session/steering injected, idle(promptRequired), unadvertised, non_injected & Antigravity concurrent steering end-to-end', async () => {
    // 1. Native _session/steering injected through full AgentDockRuntime -> AcpxExecutionEngine -> real acpx
    const hInjected = await createRealAcpxHarness({
      prefix: 'ad-l2a-steer-inj-',
      scenario: {
        capabilities: { loadSession: true, steering: 'injected' },
        defaultTurn: { holdMs: 4_000, replyText: 'Done:{{prompt}}|steered={{steered}}' }
      }
    });
    try {
      const session = await hInjected.runtime.start({ agentId: hInjected.agent.id, cwd: hInjected.dir });
      const active = await hInjected.runtime.dispatch(session.id, 'base-task', 'queue');
      await waitForCondition(async () => (await hInjected.runtime.getEvents(session.id)).some(e => e.type === 'thinking'));

      const queued = await hInjected.runtime.dispatch(session.id, 'check edge cases', 'queue');
      const steerRes = await hInjected.runtime.steerQueued(session.id, queued.id, { mode: 'mid-turn' });
      expect(steerRes.steerOutcome).toBe('injected');

      await waitForCondition(async () => (await hInjected.runtime.getTasks(session.id)).find(t => t.id === active.id)?.status === 'completed');
      const completed = (await hInjected.runtime.getTasks(session.id)).find(t => t.id === active.id);
      expect(completed?.finalText).toContain('steered=check edge cases');
    } finally {
      await hInjected.cleanup();
    }

    // 2. promptRequired (idle) & unadvertised steering
    const hIdle = await createRealAcpxHarness({
      prefix: 'ad-l2a-steer-idle-',
      scenario: {
        capabilities: { loadSession: true, steering: 'idle' },
        defaultTurn: { holdMs: 350, replyText: 'Finished:{{prompt}}' }
      }
    });
    try {
      const session = await hIdle.runtime.start({ agentId: hIdle.agent.id, cwd: hIdle.dir });
      await hIdle.runtime.dispatch(session.id, 'hold-1', 'queue');
      await waitForCondition(async () => (await hIdle.runtime.getEvents(session.id)).some(e => e.type === 'thinking'));
      const q = await hIdle.runtime.dispatch(session.id, 'follow-up', 'queue');
      const res = await hIdle.runtime.steerQueued(session.id, q.id, { mode: 'mid-turn' });
      expect(res.steerOutcome).toBe('requeued');
      await waitForCondition(async () => (await hIdle.runtime.getTasks(session.id)).find(t => t.id === q.id)?.status === 'completed');
    } finally {
      await hIdle.cleanup();
    }

    const hUnadv = await createRealAcpxHarness({
      prefix: 'ad-l2a-steer-unadv-',
      scenario: {
        capabilities: { loadSession: true, steering: 'unadvertised' },
        defaultTurn: { holdMs: 300, replyText: 'Done:{{prompt}}' }
      }
    });
    try {
      const session = await hUnadv.runtime.start({ agentId: hUnadv.agent.id, cwd: hUnadv.dir });
      await hUnadv.runtime.dispatch(session.id, 'hold-unadv', 'queue');
      await waitForCondition(async () => (await hUnadv.runtime.getEvents(session.id)).some(e => e.type === 'thinking'));
      const q = await hUnadv.runtime.dispatch(session.id, 'nudge', 'queue');
      await expect(
        hUnadv.runtime.steerQueued(session.id, q.id, { mode: 'mid-turn', fallbackToInterrupt: false })
      ).rejects.toThrow(/does not support/i);
      await waitForCondition(async () => (await hUnadv.runtime.getTasks(session.id)).find(t => t.id === q.id)?.status === 'completed');
    } finally {
      await hUnadv.cleanup();
    }

    // 3. Antigravity concurrent session/prompt steering
    const hAgy = await createRealAcpxHarness({
      prefix: 'ad-l2a-agy-steer-',
      agentId: 'antigravity',
      scenario: {
        capabilities: { loadSession: true, antigravitySteering: true },
        defaultTurn: { holdMs: 4_000, replyText: 'AgyDone' }
      }
    });
    try {
      const session = await hAgy.runtime.start({ agentId: hAgy.agent.id, cwd: hAgy.dir });
      const active = await hAgy.runtime.dispatch(session.id, 'agy-initial', 'queue');
      await waitForCondition(async () => (await hAgy.runtime.getEvents(session.id)).some(e => e.type === 'thinking'));
      const q = await hAgy.runtime.dispatch(session.id, 'agy-nudge', 'queue');
      const steerRes = await hAgy.runtime.steerQueued(session.id, q.id, { mode: 'mid-turn' });
      expect(steerRes.steerOutcome).toBe('injected');
      await waitForCondition(async () => (await hAgy.runtime.getTasks(session.id)).find(t => t.id === active.id)?.status === 'completed');
      const completed = (await hAgy.runtime.getTasks(session.id)).find(t => t.id === active.id);
      expect(completed?.finalText).toContain('steered:agy-nudge');
    } finally {
      await hAgy.cleanup();
    }
  });

  it('cancels active turn via real session/cancel while retaining session for next turn', async () => {
    const h = await createRealAcpxHarness({
      prefix: 'ad-l2a-cancel-',
      scenario: {
        sessionIdPrefix: 'cancel-keep',
        turns: [
          { match: 'slow-turn', holdMs: 8_000, replyText: 'should not finish' },
          { match: 'after-cancel', replyText: 'Kept:{{sessionId}}' }
        ]
      }
    });
    try {
      const session = await h.runtime.start({ agentId: h.agent.id, cwd: h.dir });
      const t1Promise = h.runtime.send(session.id, 'slow-turn');
      await waitForCondition(async () => (await h.runtime.getEvents(session.id)).some(e => e.type === 'thinking'));

      await h.runtime.interrupt(session.id);
      const t1 = await t1Promise;
      expect(t1.status).toBe('interrupted');

      const t2 = await h.runtime.send(session.id, 'after-cancel');
      expect(t2.status).toBe('completed');
      expect(t2.finalText).toContain('Kept:cancel-keep-1');
    } finally {
      await h.cleanup();
    }
  });

  it('validates real session/request_permission across ask, full-trust, deny-all, high-risk regex block & hard-stop while pending', async () => {
    const permTurn = {
      match: 'need-perm',
      requestPermission: { toolCallId: 'perm-edit-1', title: 'Edit production config', kind: 'edit' }
    };

    // 1. ask mode -> live resolution via runtime.resolvePermission
    const hAsk = await createRealAcpxHarness({
      prefix: 'ad-l2a-perm-ask-',
      agentOverrides: { permissionMode: 'ask' },
      scenario: { turns: [permTurn] }
    });
    try {
      const session = await hAsk.runtime.start({ agentId: hAsk.agent.id, cwd: hAsk.dir });
      await hAsk.runtime.setPermissionMode(session.id, 'ask');
      const turnPromise = hAsk.runtime.send(session.id, 'need-perm');
      await waitForCondition(async () =>
        (await hAsk.runtime.getEvents(session.id)).some(e => e.type === 'permission_request' && (e.data as any)?.id === 'perm-edit-1')
      );
      await hAsk.runtime.resolvePermission(session.id, 'perm-edit-1', true);
      const task = await turnPromise;
      expect(task.status).toBe('completed');
      expect(task.finalText).toContain('Permission:selected:allow');
    } finally {
      await hAsk.cleanup();
    }

    // 2. full-trust auto-approves + risk policy rejects matching high-risk tool before UI
    const hTrust = await createRealAcpxHarness({
      prefix: 'ad-l2a-perm-trust-',
      agentOverrides: { permissionMode: 'full-trust' },
      scenario: { turns: [permTurn] }
    });
    try {
      const session = await hTrust.runtime.start({ agentId: hTrust.agent.id, cwd: hTrust.dir, permissionMode: 'full-trust' });
      const tAuto = await hTrust.runtime.send(session.id, 'need-perm');
      expect(tAuto.status).toBe('completed');
      expect(tAuto.finalText).toContain('Permission:selected:allow');

      // Risk policy blocks matching title even under full-trust
      const tBlocked = await hTrust.runtime.dispatch(
        session.id,
        'need-perm',
        'queue',
        'need-perm',
        { enabled: true, authorized: false, pattern: 'production\\s+config' }
      );
      await waitForCondition(async () => (await hTrust.runtime.getTasks(session.id)).find(t => t.id === tBlocked.id)?.status === 'completed');
      const events = await hTrust.runtime.getEvents(session.id);
      expect(events.some(e => e.type === 'permission_request' && (e.data as any)?.status === 'rejected')).toBe(true);
    } finally {
      await hTrust.cleanup();
    }

    // 3. deny-all auto-denies & hard-stop while pending in ask mode does not hang
    const hDenyAndStop = await createRealAcpxHarness({
      prefix: 'ad-l2a-perm-deny-',
      agentOverrides: { permissionMode: 'deny-all' },
      scenario: { turns: [permTurn] }
    });
    try {
      const sDeny = await hDenyAndStop.runtime.start({ agentId: hDenyAndStop.agent.id, cwd: hDenyAndStop.dir });
      await hDenyAndStop.runtime.setPermissionMode(sDeny.id, 'deny-all');
      const tDeny = await hDenyAndStop.runtime.send(sDeny.id, 'need-perm');
      expect(tDeny.status).toBe('completed');
      expect(tDeny.finalText).toMatch(/Permission:(cancelled|selected:deny)/);

      const sStop = await hDenyAndStop.runtime.start({ agentId: hDenyAndStop.agent.id, cwd: hDenyAndStop.dir });
      await hDenyAndStop.runtime.setPermissionMode(sStop.id, 'ask');
      const pendingTurn = hDenyAndStop.runtime.send(sStop.id, 'need-perm');
      await waitForCondition(async () =>
        (await hDenyAndStop.runtime.getEvents(sStop.id)).some(e => e.type === 'permission_request')
      );
      await expect(hDenyAndStop.runtime.stop(sStop.id)).resolves.toBeUndefined();
      await pendingTurn.catch(() => undefined);
    } finally {
      await hDenyAndStop.cleanup();
    }
  });
});
