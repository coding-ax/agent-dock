import { describe, expect, it } from 'vitest';
import type { AgentConfig } from '@agent-dock/agent-dock-shared';
import { ACP_CONTROL_TIMEOUT_MS, AcpControlTimeoutError, AcpxAdapter } from './index.js';

const testAgent: AgentConfig = {
  id: 'codex',
  name: 'Codex',
  command: process.execPath,
  args: [],
  protocol: 'acp',
  cwd: process.cwd(),
  env: {},
  permissionMode: 'full-trust',
  timeout: 600,
  capabilities: { pause: false, resume: true },
  builtin: false
};

describe('AcpxAdapter bounded control timeout (#26)', () => {
  it('caps default controlTimeoutMs at 20s even when agent.timeout is 600s', () => {
    const adapter = new AcpxAdapter(testAgent, { onEvent: () => undefined });
    const resolved = (adapter as unknown as { controlTimeoutMs: number }).controlTimeoutMs;
    expect(resolved).toBe(ACP_CONTROL_TIMEOUT_MS);
    expect(resolved).toBe(20_000);
  });

  it('aborts and rejects hanging setConfigOption calls within controlTimeoutMs', async () => {
    const adapter = new AcpxAdapter(testAgent, {
      onEvent: () => undefined,
      controlTimeoutMs: 60
    });
    let observedSignal: AbortSignal | undefined;
    const fakeRuntime = {
      getStatus: async () => ({
        details: {
          configOptions: [
            { id: 'model', category: 'model', currentValue: 'gpt-5', options: [{ value: 'gpt-5', name: 'GPT-5' }] }
          ]
        }
      }),
      setConfigOption: async ({ signal }: { signal?: AbortSignal }) => {
        observedSignal = signal;
        return await new Promise<void>(() => undefined);
      }
    };
    const internal = adapter as unknown as { runtime: unknown; handle: unknown };
    internal.runtime = fakeRuntime;
    internal.handle = { sessionKey: 'k', backend: 'acpx', runtimeSessionName: 'r' };

    const started = Date.now();
    await expect(adapter.setModel('gpt-5.4')).rejects.toBeInstanceOf(AcpControlTimeoutError);
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(observedSignal?.aborted).toBe(true);
  });

  it('aborts and rejects hanging getStatus calls within controlTimeoutMs', async () => {
    const adapter = new AcpxAdapter(testAgent, {
      onEvent: () => undefined,
      controlTimeoutMs: 50
    });
    let aborted = false;
    const fakeRuntime = {
      getStatus: async ({ signal }: { signal?: AbortSignal }) => {
        signal?.addEventListener('abort', () => { aborted = true; });
        return await new Promise(() => undefined);
      }
    };
    const internal = adapter as unknown as { runtime: unknown; handle: unknown };
    internal.runtime = fakeRuntime;
    internal.handle = { sessionKey: 'k', backend: 'acpx', runtimeSessionName: 'r' };

    await expect(adapter.setReasoningEffort('high')).rejects.toBeInstanceOf(AcpControlTimeoutError);
    expect(aborted).toBe(true);
  });
});
