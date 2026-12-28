import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AcpRuntime } from 'acpx/runtime';
import type { AgentConfig } from '@agent-dock/agent-dock-shared';
import {
  ACP_MODEL_BREAKER_COOLDOWN_MS,
  ACP_MODEL_NEGATIVE_CACHE_TTL_MS,
  AgentModelProbeTimeoutError,
  discoverAgentModels,
  probeModelsThroughAcpRuntime,
  resetAgentModelsProbeStateForTests
} from './agent-models.js';

const makeAgent = (id: string): AgentConfig => ({
  id,
  name: id,
  command: '/nonexistent-probe-bin',
  args: [],
  protocol: 'acp',
  cwd: '/tmp/probe-guard',
  model: `${id}-fallback`,
  env: {},
  permissionMode: 'deny-all',
  timeout: 60,
  capabilities: { pause: false, resume: true },
  builtin: false
});

describe('agent-models probe pressure guard (#26)', () => {
  afterEach(() => {
    resetAgentModelsProbeStateForTests();
  });

  it('explicitly calls runtime.shutdown() when ensureSession times out before returning a handle', async () => {
    const shutdown = vi.fn(async () => undefined);
    const runtime = {
      ensureSession: () => new Promise(() => undefined),
      startTurn: () => { throw new Error('unused'); },
      runTurn: async function* () { /* unused */ },
      cancel: async () => undefined,
      close: async () => undefined,
      shutdown
    } as unknown as AcpRuntime;

    await expect(
      probeModelsThroughAcpRuntime(runtime, { sessionKey: 'k', agent: 'codex', mode: 'oneshot', cwd: '/tmp' }, 40)
    ).rejects.toBeInstanceOf(AgentModelProbeTimeoutError);

    expect(shutdown).toHaveBeenCalledTimes(1);
  });

  it('caps concurrent cold ACP probes across agents to maxConcurrency=2', async () => {
    let active = 0;
    let peak = 0;
    const probeAcp = async (agent: AgentConfig) => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise(resolve => setTimeout(resolve, 40));
      active -= 1;
      return {
        models: [{ id: `${agent.id}-m1`, name: `${agent.id}-m1` }],
        defaultModel: `${agent.id}-m1`,
        reasoningEfforts: [],
        source: 'acp' as const
      };
    };

    const results = await Promise.all([
      discoverAgentModels(makeAgent('a1'), undefined, false, 'acpx', { probeAcp, maxConcurrency: 2 }),
      discoverAgentModels(makeAgent('a2'), undefined, false, 'acpx', { probeAcp, maxConcurrency: 2 }),
      discoverAgentModels(makeAgent('a3'), undefined, false, 'acpx', { probeAcp, maxConcurrency: 2 }),
      discoverAgentModels(makeAgent('a4'), undefined, false, 'acpx', { probeAcp, maxConcurrency: 2 })
    ]);

    expect(peak).toBe(2);
    expect(results.map(r => r.defaultModel)).toEqual(['a1-m1', 'a2-m1', 'a3-m1', 'a4-m1']);
  });

  it('reuses active session configOptions without spawning a cold ACP probe', async () => {
    const probeAcp = vi.fn(async () => undefined);
    const agent = makeAgent('live-reuse');
    const result = await discoverAgentModels(agent, 'gpt-5.4', false, 'acpx', {
      probeAcp,
      getActiveConfigOptions: () => [
        { id: 'model', category: 'model', currentValue: 'gpt-5.4', options: [{ value: 'gpt-5.4', name: 'GPT-5.4' }] }
      ]
    });

    expect(probeAcp).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      source: 'acp',
      defaultModel: 'gpt-5.4',
      models: [{ id: 'gpt-5.4', name: 'GPT-5.4' }]
    });
  });

  it('keeps negative cache for 90s and opens a 120s circuit breaker after consecutive timeouts serving last-good models', async () => {
    let clock = 1_000_000;
    const now = () => clock;
    const agent = makeAgent('breaker-agent');
    let mode: 'ok' | 'timeout' = 'ok';
    const probeAcp = vi.fn(async () => {
      if (mode === 'ok') {
        return {
          models: [{ id: 'good-model', name: 'Good Model' }],
          defaultModel: 'good-model',
          reasoningEfforts: [],
          source: 'acp' as const
        };
      }
      throw new AgentModelProbeTimeoutError('ensureSession', 30_000);
    });
    const probeCli = vi.fn(async () => []);

    // 1. Seed a good result first
    const good = await discoverAgentModels(agent, undefined, false, 'acpx', { probeAcp, probeCli, now });
    expect(good.models).toEqual([{ id: 'good-model', name: 'Good Model' }]);
    expect(probeAcp).toHaveBeenCalledTimes(1);

    // 2. Expire positive cache (5m+) and suffer timeout #1 -> returns last-good models + warning
    clock += 6 * 60_000;
    mode = 'timeout';
    const fail1 = await discoverAgentModels(agent, undefined, false, 'acpx', { probeAcp, probeCli, now });
    expect(probeAcp).toHaveBeenCalledTimes(2);
    expect(fail1.models).toEqual([{ id: 'good-model', name: 'Good Model' }]);
    expect(fail1.warning).toBeTruthy();
    expect(fail1.warningDetail).toContain('timed out after 30000ms');

    // 3. Within 90s negative TTL (e.g. +30s, previously would have expired at 15s!), cache hit without spawning
    clock += 30_000;
    await discoverAgentModels(agent, undefined, false, 'acpx', { probeAcp, probeCli, now });
    expect(probeAcp).toHaveBeenCalledTimes(2);

    // 4. Advance past 90s negative TTL -> timeout #2 opens 120s circuit breaker
    clock += ACP_MODEL_NEGATIVE_CACHE_TTL_MS;
    const fail2 = await discoverAgentModels(agent, undefined, false, 'acpx', { probeAcp, probeCli, now });
    expect(probeAcp).toHaveBeenCalledTimes(3);
    expect(fail2.models).toEqual([{ id: 'good-model', name: 'Good Model' }]);

    // 5. Even after negative TTL expires on a different model key for the SAME agent, breaker is open -> skips spawning!
    clock += ACP_MODEL_NEGATIVE_CACHE_TTL_MS + 1_000;
    // Still inside 120s breaker cooldown (91s < 120s)
    const duringBreaker = await discoverAgentModels(agent, undefined, false, 'acpx', { probeAcp, probeCli, now });
    expect(probeAcp).toHaveBeenCalledTimes(3);
    expect(duringBreaker.models).toEqual([{ id: 'good-model', name: 'Good Model' }]);
    expect(duringBreaker.warning).toContain('连续超时');
    expect(duringBreaker.warningDetail).toContain('timed out after 30000ms');

    // 6. Advance past 120s breaker cooldown + negative cache -> recovers when probe succeeds again
    clock += ACP_MODEL_BREAKER_COOLDOWN_MS + ACP_MODEL_NEGATIVE_CACHE_TTL_MS;
    mode = 'ok';
    const recovered = await discoverAgentModels(agent, undefined, false, 'acpx', { probeAcp, probeCli, now });
    expect(probeAcp).toHaveBeenCalledTimes(4);
    expect(recovered.warning).toBeUndefined();
    expect(recovered.warningDetail).toBeUndefined();
    expect(recovered.models).toEqual([{ id: 'good-model', name: 'Good Model' }]);
  });
});
