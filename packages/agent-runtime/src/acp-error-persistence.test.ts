import { describe, expect, it, vi } from 'vitest';
import type { AgentConfig } from '@agent-dock/agent-dock-shared';
import { createRepositories } from '@agent-dock/agent-dock-storage';
import { AgentDockRuntime } from './index.js';

const mockAgent: AgentConfig = {
  id: 'codex',
  name: 'Codex',
  command: 'codex',
  args: [],
  protocol: 'acp',
  env: {},
  permissionMode: 'full-trust',
  timeout: 10,
  capabilities: { pause: false, resume: true },
  builtin: true
};

function createHarness() {
  const repos = createRepositories(':memory:');
  const saveErrorSpy = vi.spyOn(repos.artifacts, 'saveError');
  let emitEvent: ((event: { type: any; data: any }) => void) | undefined;
  const driver = {
    start: vi.fn(async () => undefined),
    send: vi.fn(async () => {
      emitEvent?.({ type: 'text', data: { text: 'ok' } });
      emitEvent?.({ type: 'completed', data: { stopReason: 'end_turn' } });
    }),
    attachTurn: vi.fn(async () => undefined),
    interrupt: vi.fn(async () => undefined),
    resume: vi.fn(async () => undefined),
    stop: vi.fn(async () => undefined)
  };
  const runtime = new AgentDockRuntime(repos, {
    probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true }),
    driverFactory: (_agent, _protocol, onEvent) => {
      emitEvent = onEvent;
      return driver;
    }
  });
  return {
    repos,
    runtime,
    driver,
    saveErrorSpy,
    emit: (event: { type: any; data: any }) => emitEvent?.(event)
  };
}

describe('AgentDockRuntime saveError() preserves JSON-RPC error.data.details (#230)', () => {
  it('persists error.data.details and actionable message on synchronous start() failure', async () => {
    const h = createHarness();
    try {
      await h.runtime.initialize([mockAgent]);
      const rpcErr = Object.assign(new Error('Internal error'), {
        code: -32603,
        data: { details: 'Codex did not return any models' }
      });
      h.driver.start.mockRejectedValueOnce(rpcErr);

      await expect(h.runtime.start({ agentId: 'codex' })).rejects.toMatchObject({
        code: 'START_FAILED',
        statusCode: 503,
        message: 'Codex did not return any models'
      });

      expect(h.saveErrorSpy).toHaveBeenCalledTimes(1);
      const [sessionId, savedMessage, savedDetails] = h.saveErrorSpy.mock.calls[0]!;
      expect(savedMessage).toBe('Codex did not return any models');
      expect(savedDetails).toBe('Codex did not return any models');

      const [session] = await h.runtime.listSessions();
      expect(session?.id).toBe(sessionId);
      expect(session?.error).toBe('Codex did not return any models');

      const events = await h.runtime.getEvents(sessionId);
      const errEvent = events.find(e => e.type === 'error');
      expect(errEvent?.data).toMatchObject({
        message: 'Codex did not return any models',
        details: 'Codex did not return any models'
      });
    } finally {
      await h.runtime.shutdown();
      h.repos.close();
    }
  });

  it('persists error.data.details on deferStart background boot failure', async () => {
    const h = createHarness();
    try {
      await h.runtime.initialize([mockAgent]);
      const rpcErr = Object.assign(new Error('Internal error'), {
        code: -32603,
        data: { details: 'Codex did not return any models' }
      });
      h.driver.start.mockRejectedValueOnce(rpcErr);

      const session = await h.runtime.start({ agentId: 'codex', deferStart: true });
      await vi.waitFor(async () => {
        expect(h.saveErrorSpy).toHaveBeenCalledTimes(1);
        const latest = await h.runtime.getSession(session.id);
        expect(latest?.state).toBe('failed');
        expect(latest?.error).toBe('连接 Agent 失败：Codex did not return any models');
      });

      const [, savedMessage, savedDetails] = h.saveErrorSpy.mock.calls[0]!;
      expect(savedMessage).toBe('连接 Agent 失败：Codex did not return any models');
      expect(savedDetails).toBe('Codex did not return any models');
    } finally {
      await h.runtime.shutdown();
      h.repos.close();
    }
  });

  it('persists error.data.details on runTask reconnect failure', async () => {
    const h = createHarness();
    try {
      await h.runtime.initialize([mockAgent]);
      const session = await h.runtime.start({ agentId: 'codex' });
      // Simulate lost driver so next send() triggers reconnect()
      await h.runtime.stop(session.id);
      const stored = await h.repos.sessions.get(session.id);
      if (stored) {
        stored.state = 'idle';
        await h.repos.sessions.save(stored);
      }

      const rpcErr = Object.assign(new Error('Internal error'), {
        code: -32603,
        data: { details: 'thread ext-99 already has an active writer' }
      });
      const wrapped = new Error('ACP session init failed', { cause: rpcErr });
      h.driver.start.mockRejectedValueOnce(wrapped);

      await expect(h.runtime.send(session.id, 'ping')).rejects.toThrow('ACP session init failed');

      expect(h.saveErrorSpy).toHaveBeenCalledTimes(1);
      const [, savedMessage, savedDetails] = h.saveErrorSpy.mock.calls[0]!;
      expect(savedMessage).toBe('连接 Agent 失败：thread ext-99 already has an active writer');
      expect(savedDetails).toBe('thread ext-99 already has an active writer');
    } finally {
      await h.runtime.shutdown();
      h.repos.close();
    }
  });

  it('persists acp.data.details on runTask turn execution failure (AcpxAdapter.sendTurn shape)', async () => {
    const h = createHarness();
    try {
      await h.runtime.initialize([mockAgent]);
      const session = await h.runtime.start({ agentId: 'codex' });
      const turnErr = Object.assign(new Error('Internal error'), {
        code: 'RUNTIME',
        acp: {
          code: -32603,
          message: 'Internal error',
          data: { details: 'Codex did not return any models' }
        }
      });
      h.driver.send.mockRejectedValueOnce(turnErr);

      await expect(h.runtime.send(session.id, 'hello')).rejects.toThrow('Internal error');

      expect(h.saveErrorSpy).toHaveBeenCalledTimes(1);
      const [, savedMessage, savedDetails] = h.saveErrorSpy.mock.calls[0]!;
      expect(savedMessage).toBe('Codex did not return any models');
      expect(savedDetails).toBe('Codex did not return any models');

      const events = await h.runtime.getEvents(session.id);
      const errEvent = events.find(e => e.type === 'error');
      expect(errEvent?.data).toMatchObject({
        message: 'Codex did not return any models',
        details: 'Codex did not return any models'
      });
    } finally {
      await h.runtime.shutdown();
      h.repos.close();
    }
  });

  it('redacts secrets and handles non-object/circular details safely in handleDriverEvent and start()', async () => {
    const h = createHarness();
    try {
      await h.runtime.initialize([mockAgent]);
      const session = await h.runtime.start({ agentId: 'codex' });

      h.emit({
        type: 'error',
        data: {
          message: 'Internal error',
          detail: {
            type: 'error',
            message: 'Internal error',
            acp: {
              code: -32603,
              message: 'Internal error',
              data: {
                details: 'Gateway 401 Authorization: Bearer sk-secret-token-1234567890'
              }
            }
          }
        }
      });

      await vi.waitFor(() => {
        expect(h.saveErrorSpy).toHaveBeenCalledTimes(1);
      });

      const [, savedMessage, savedDetails] = h.saveErrorSpy.mock.calls[0]!;
      expect(savedMessage).toBe('Gateway 401 Authorization: Bearer [REDACTED]');
      expect(savedDetails).toBe('Gateway 401 Authorization: Bearer [REDACTED]');
      expect(JSON.stringify(h.saveErrorSpy.mock.calls[0])).not.toContain('sk-secret-token-1234567890');

      const events = await h.runtime.getEvents(session.id);
      const errEvent = events.find(e => e.type === 'error');
      expect(JSON.stringify(errEvent)).not.toContain('sk-secret-token-1234567890');
      expect(errEvent?.data).toMatchObject({
        message: 'Gateway 401 Authorization: Bearer [REDACTED]',
        details: 'Gateway 401 Authorization: Bearer [REDACTED]'
      });

      // Circular + oversized object details on start() must still save cleanly without throwing
      const circular: Record<string, unknown> = {
        reason: 'upstream_boom',
        api_key: 'sk-must-redact-9999999999',
        blob: 'a'.repeat(5_000)
      };
      circular.self = circular;
      h.driver.start.mockRejectedValueOnce(
        Object.assign(new Error('Internal error'), { code: -32603, data: { details: circular } })
      );

      await expect(h.runtime.start({ agentId: 'codex' })).rejects.toMatchObject({ code: 'START_FAILED' });
      expect(h.saveErrorSpy).toHaveBeenCalledTimes(2);
      const [, , secondDetails] = h.saveErrorSpy.mock.calls[1]!;
      expect(secondDetails).toMatchObject({
        reason: 'upstream_boom',
        api_key: '[REDACTED]',
        self: '[Circular]'
      });
      expect(JSON.stringify(secondDetails)).not.toContain('sk-must-redact-9999999999');
      expect(JSON.stringify(secondDetails)).toContain('[truncated]');
    } finally {
      await h.runtime.shutdown();
      h.repos.close();
    }
  });

  it('persists error.data.details on detached SSH reattach failure during startup recovery', async () => {
    const h = createHarness();
    try {
      await h.repos.agents.save(mockAgent);
      const createdAt = new Date().toISOString();
      await h.repos.sessions.save({
        id: 'ses-ssh-reattach-230',
        agentId: 'codex',
        cwd: process.cwd(),
        protocol: 'acp',
        engine: 'acpx',
        sshHost: 'dev-box',
        state: 'thinking',
        runId: 'run-1',
        createdAt,
        updatedAt: createdAt,
        engineMeta: {
          sshDetached: true,
          remoteHostId: 'ses-ssh-reattach-230',
          remoteTurnId: 'task-ssh-230',
          remoteConnectionState: 'detached',
          remoteSeq: 0
        }
      });
      await h.repos.tasks.save({
        id: 'task-ssh-230',
        sessionId: 'ses-ssh-reattach-230',
        prompt: 'check remote models',
        status: 'running',
        createdAt,
        updatedAt: createdAt
      });

      const attachErr = Object.assign(new Error('Internal error'), {
        code: -32603,
        data: { details: 'Codex did not return any models' }
      });
      h.driver.attachTurn.mockRejectedValueOnce(attachErr);

      await h.runtime.initialize([mockAgent]);
      await vi.waitFor(() => {
        expect(h.saveErrorSpy).toHaveBeenCalledTimes(1);
      });

      const [sessionId, savedMessage, savedDetails] = h.saveErrorSpy.mock.calls[0]!;
      expect(sessionId).toBe('ses-ssh-reattach-230');
      expect(savedMessage).toBe('Codex did not return any models');
      expect(savedDetails).toBe('Codex did not return any models');
    } finally {
      await h.runtime.shutdown();
      h.repos.close();
    }
  });
});
