import { afterEach, describe, expect, it, vi } from 'vitest';
import { RuntimeError, type AgentConfig, type Session } from '@agent-dock/agent-dock-shared';
import { buildApp } from './app.js';
import {
  discoverAgentModels,
  invalidateAgentModelsCache,
  resetAgentModelsProbeStateForTests
} from './agent-models.js';

const testAgent: AgentConfig = {
  id: 'codex',
  name: 'Codex',
  command: '/nonexistent-codex',
  args: [],
  protocol: 'acp',
  cwd: '/tmp/gw-models-sync',
  model: 'llmbox/gpt-6.1-sol',
  env: {},
  permissionMode: 'full-trust',
  timeout: 60,
  capabilities: { pause: false, resume: true },
  builtin: false
};

describe('server gateway model cache sync & PATCH /config feedback', () => {
  afterEach(() => {
    resetAgentModelsProbeStateForTests();
  });

  it('invalidates cached models immediately when external gateway config fingerprint changes', async () => {
    let gatewayModels = [{ id: 'llmbox/gpt-6.1-sol', name: '6.1 Sol' }];
    const probeAcp = vi.fn(async () => ({
      models: gatewayModels,
      defaultModel: gatewayModels[0]!.id,
      reasoningEfforts: [],
      source: 'acp' as const
    }));

    const first = await discoverAgentModels(testAgent, undefined, false, 'acpx', {
      probeAcp,
      externalConfigFingerprint: 'fp-gateway-v1'
    });
    expect(first.models.map(m => m.id)).toEqual(['llmbox/gpt-6.1-sol']);
    expect(probeAcp).toHaveBeenCalledTimes(1);

    // 相同指纹命中缓存，不重复冷探测
    await discoverAgentModels(testAgent, undefined, false, 'acpx', {
      probeAcp,
      externalConfigFingerprint: 'fp-gateway-v1'
    });
    expect(probeAcp).toHaveBeenCalledTimes(1);

    // 外部 Magpie 网关/插件目录变化 -> 指纹变更 -> 立即跳过 5 分钟缓存重新探测
    gatewayModels = [
      { id: 'llmbox/gpt-6.1-sol', name: '6.1 Sol' },
      { id: 'llmbox/gemini-4-neon', name: 'Gemini 4 Neon' }
    ];
    const second = await discoverAgentModels(testAgent, undefined, false, 'acpx', {
      probeAcp,
      externalConfigFingerprint: 'fp-gateway-v2'
    });
    expect(second.models.map(m => m.id)).toEqual(['llmbox/gpt-6.1-sol', 'llmbox/gemini-4-neon']);
    expect(probeAcp).toHaveBeenCalledTimes(2);
  });

  it('clears only the targeted agent cache on invalidateAgentModelsCache(agentId)', async () => {
    const otherAgent: AgentConfig = { ...testAgent, id: 'claude', name: 'Claude' };
    const probeAcp = vi.fn(async (agent: AgentConfig) => ({
      models: [{ id: `${agent.id}-m1`, name: `${agent.id}-m1` }],
      defaultModel: `${agent.id}-m1`,
      reasoningEfforts: [],
      source: 'acp' as const
    }));

    await discoverAgentModels(testAgent, undefined, false, 'acpx', { probeAcp, externalConfigFingerprint: 'fp-1' });
    await discoverAgentModels(otherAgent, undefined, false, 'acpx', { probeAcp, externalConfigFingerprint: 'fp-1' });
    expect(probeAcp).toHaveBeenCalledTimes(2);

    invalidateAgentModelsCache('codex');
    await discoverAgentModels(testAgent, undefined, false, 'acpx', { probeAcp, externalConfigFingerprint: 'fp-1' });
    await discoverAgentModels(otherAgent, undefined, false, 'acpx', { probeAcp, externalConfigFingerprint: 'fp-1' });
    // 只有 codex 重探，claude 保持命中缓存
    expect(probeAcp).toHaveBeenCalledTimes(3);
  });

  it('returns refreshed discoveredModels on 422 MODEL_SWITCH_FAILED and sessionRebuilt on clean rebuild', async () => {
    const session: Session = {
      id: 'ses_gw_1',
      agentId: 'codex',
      state: 'idle',
      cwd: '/tmp/gw-models-sync',
      model: 'gw-a/old',
      permissionMode: 'full-trust',
      protocol: 'acp',
      runId: 'run_1',
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z'
    };
    const freshConfigOptions = [
      {
        id: 'model',
        category: 'model',
        currentValue: 'gw-b/neon',
        options: [
          { value: 'gw-b/neon', name: 'Gemini 4 Neon' },
          { value: 'gw-b/glm', name: 'GLM 5.3' }
        ]
      }
    ];
    let rebuiltFlag = false;
    const mockRuntime = {
      listAgents: vi.fn(async () => [testAgent]),
      updateAgent: vi.fn(async (_id: string, body: AgentConfig) => body),
      getSession: vi.fn(async () => session),
      getSessionConfigOptions: vi.fn(() => freshConfigOptions),
      consumeLastModelSwitchRebuilt: vi.fn(() => {
        const current = rebuiltFlag;
        rebuiltFlag = false;
        return current;
      }),
      setModel: vi.fn(async (_id: string, model: string) => {
        if (model === 'gw-a/deleted') {
          const err = new RuntimeError('MODEL_SWITCH_FAILED', '模型「gw-a/deleted」不在当前网关最新列表中', 422);
          (err as RuntimeError & { configOptions?: Array<Record<string, any>> }).configOptions = freshConfigOptions;
          throw err;
        }
        rebuiltFlag = true;
        session.model = model;
        return { ...session };
      })
    };

    const app = await buildApp(mockRuntime as any);
    try {
      // 1. 目标模型在当前网关不可用 -> 返回 422 同时附带最新 discoveredModels 供前端立刻刷新下拉
      const failed = await app.inject({
        method: 'PATCH',
        url: '/api/sessions/ses_gw_1/config',
        payload: { model: 'gw-a/deleted' }
      });
      expect(failed.statusCode).toBe(422);
      const failedBody = failed.json();
      expect(failedBody.error.code).toBe('MODEL_SWITCH_FAILED');
      expect(failedBody.discoveredModels?.models.map((m: any) => m.id)).toEqual(['gw-b/neon', 'gw-b/glm']);

      // 2. 切到有效模型且底层触发重建 -> 返回 200 带 sessionRebuilt: true + discoveredModels
      const succeeded = await app.inject({
        method: 'PATCH',
        url: '/api/sessions/ses_gw_1/config',
        payload: { model: 'gw-b/neon' }
      });
      expect(succeeded.statusCode).toBe(200);
      const okBody = succeeded.json();
      expect(okBody.model).toBe('gw-b/neon');
      expect(okBody.sessionRebuilt).toBe(true);
      expect(okBody.discoveredModels?.models.map((m: any) => m.id)).toEqual(['gw-b/neon', 'gw-b/glm']);
    } finally {
      await app.close();
    }
  });

  it('passes updated agent.env to model probes and invalidates cache immediately on PUT /api/agents/:id (#70)', async () => {
    const seenEnvs: Array<Record<string, string>> = [];
    const probeAcp = vi.fn(async (agent: AgentConfig) => {
      seenEnvs.push({ ...agent.env });
      const proxy = agent.env.HTTP_PROXY ?? 'direct';
      return {
        models: [{ id: `model-via-${proxy}`, name: `model-via-${proxy}` }],
        defaultModel: `model-via-${proxy}`,
        reasoningEfforts: [],
        source: 'acp' as const
      };
    });

    const before = await discoverAgentModels(testAgent, undefined, false, 'acpx', {
      probeAcp,
      externalConfigFingerprint: 'fp-same'
    });
    expect(before.models.map(m => m.id)).toEqual(['model-via-direct']);

    const withProxy: AgentConfig = {
      ...testAgent,
      env: { HTTP_PROXY: 'http://127.0.0.1:7890' }
    };
    const after = await discoverAgentModels(withProxy, undefined, false, 'acpx', {
      probeAcp,
      externalConfigFingerprint: 'fp-same'
    });
    expect(after.models.map(m => m.id)).toEqual(['model-via-http://127.0.0.1:7890']);
    expect(seenEnvs).toEqual([{}, { HTTP_PROXY: 'http://127.0.0.1:7890' }]);

    // CLI 兜底探测同样接收 agent.env
    const seenCliEnvs: Array<Record<string, string> | undefined> = [];
    const cliResult = await discoverAgentModels(withProxy, undefined, true, 'herder', {
      probeCli: async (_agentId, agentEnv) => {
        seenCliEnvs.push(agentEnv);
        return [{ id: 'cli-proxy-model', name: 'cli-proxy-model' }];
      },
      externalConfigFingerprint: 'fp-same'
    });
    expect(cliResult.models.map(m => m.id)).toEqual(['cli-proxy-model']);
    expect(seenCliEnvs).toEqual([{ HTTP_PROXY: 'http://127.0.0.1:7890' }]);
  });

  it('merges updated extraModels immediately after cache invalidation (#73)', async () => {
    const claudeAgent: AgentConfig = { ...testAgent, id: 'claude', name: 'Claude Code', model: 'sonnet' };
    const probeAcp = vi.fn(async () => ({
      models: [
        { id: 'default', name: 'Default' },
        { id: 'sonnet', name: 'Sonnet' },
        { id: 'opus', name: 'Opus' }
      ],
      defaultModel: 'default',
      reasoningEfforts: [],
      source: 'acp' as const
    }));

    const initial = await discoverAgentModels(claudeAgent, undefined, false, 'acpx', {
      probeAcp,
      externalConfigFingerprint: 'fp-claude-1'
    });
    expect(initial.models.map(m => m.id)).toEqual(['default', 'sonnet', 'opus']);

    invalidateAgentModelsCache('claude');
    const withExtras: AgentConfig = {
      ...claudeAgent,
      extraModels: ['sonnet', 'provider-a/model-x', 'provider-b/model-y']
    };
    const refreshed = await discoverAgentModels(withExtras, undefined, false, 'acpx', {
      probeAcp,
      externalConfigFingerprint: 'fp-claude-1'
    });
    expect(refreshed.models).toEqual([
      { id: 'default', name: 'Default' },
      { id: 'sonnet', name: 'Sonnet' },
      { id: 'opus', name: 'Opus' },
      { id: 'provider-a/model-x', name: 'provider-a/model-x' },
      { id: 'provider-b/model-y', name: 'provider-b/model-y' }
    ]);
  });
});
