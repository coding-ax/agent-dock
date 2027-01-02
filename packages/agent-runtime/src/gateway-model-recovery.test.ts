import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRepositories } from '@agent-dock/agent-dock-storage';
import {
  DEFAULT_HERDR_ENGINE_SETTINGS,
  EXECUTION_ENGINE_CONFIG_KEY,
  type AgentConfig
} from '@agent-dock/agent-dock-shared';
import { MockHerdrServer } from '../../herder-client/src/mock-server.js';
import {
  AgentDockRuntime,
  buildSessionContextBridge,
  isRecoverableTurnSessionError,
  prependContextBridge,
  type AgentDriver,
  type RuntimeDriverEvent
} from './index.js';

const baseAgent: AgentConfig = {
  id: 'claude',
  name: 'Claude',
  command: 'claude',
  args: [],
  protocol: 'acp',
  cwd: process.cwd(),
  model: 'claude-opus',
  env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:3425' },
  permissionMode: 'full-trust',
  timeout: 60,
  capabilities: { pause: false, resume: true },
  builtin: false
};

describe('session-context-bridge & error classification', () => {
  it('builds a bounded context bridge from completed history excluding the active task', () => {
    const tasks = [
      { id: 't1', sessionId: 's1', prompt: '请记住项目代号：ORION-7', finalText: '已记住，项目代号为 ORION-7。', status: 'completed', createdAt: '2026-01-01T00:00:01Z', updatedAt: '2026-01-01T00:00:02Z' },
      { id: 't2', sessionId: 's1', prompt: '失败轮次', finalText: null, status: 'failed', createdAt: '2026-01-01T00:00:03Z', updatedAt: '2026-01-01T00:00:04Z' },
      { id: 't3', sessionId: 's1', prompt: '当前正在重试的提问', finalText: null, status: 'running', createdAt: '2026-01-01T00:00:05Z', updatedAt: '2026-01-01T00:00:06Z' }
    ];
    const bridge = buildSessionContextBridge(tasks, { excludeTaskId: 't3' });
    expect(bridge).toContain('ORION-7');
    expect(bridge).not.toContain('失败轮次');
    expect(bridge).not.toContain('当前正在重试的提问');
    const combined = prependContextBridge('下一步做什么？', bridge);
    expect(combined).toContain('[当前用户消息]\n下一步做什么？');
    expect(buildSessionContextBridge([], {})).toBeUndefined();
  });

  it('strips legacy runtime unmanaged-background notices from historical task.finalText before replaying into context bridge (#203)', () => {
    const legacyNotice = '> **⚠ AgentDock 后台任务提醒**：检测到本轮可能依赖宿主内置后台异步通知。ACPX 按轮次收口，本轮结束后该后台任务的退出、报错或完成事件**不会**自动同步到当前会话，也**不会**推送飞书通知。如需长时间无人值守并自动回报，请改用 `agent-dock task start` 或 `agent-dock schedule`，或稍后主动查询日志/进度。';
    const tasks = [
      {
        id: 't-legacy',
        sessionId: 's1',
        prompt: '启动评估脚本',
        finalText: `已在后台启动 eval.py。\n\n${legacyNotice}`,
        status: 'completed',
        createdAt: '2026-01-01T00:00:01Z',
        updatedAt: '2026-01-01T00:00:02Z'
      },
      {
        id: 't-notice-only',
        sessionId: 's1',
        prompt: '仅触发提醒的旧轮次',
        finalText: legacyNotice,
        status: 'interrupted',
        createdAt: '2026-01-01T00:00:03Z',
        updatedAt: '2026-01-01T00:00:04Z'
      },
      {
        id: 't-model-authored-example',
        sessionId: 's1',
        prompt: '帮我写一条提醒示例',
        finalText: '⚠ AgentDock 系统提醒：请先备份，再运行 agent-dock task start。',
        status: 'completed',
        createdAt: '2026-01-01T00:00:05Z',
        updatedAt: '2026-01-01T00:00:06Z'
      }
    ];
    const bridge = buildSessionContextBridge(tasks, {});
    expect(bridge).toContain('[第 1 轮 · 助手]\n已在后台启动 eval.py。');
    expect(bridge).not.toContain('AgentDock 后台任务提醒');
    expect(bridge).not.toContain('ACPX 按轮次收口');
    expect(bridge).not.toContain('仅触发提醒的旧轮次');
    expect(bridge).toContain('⚠ AgentDock 系统提醒：请先备份，再运行 agent-dock task start。');
  });

  it('distinguishes cross-gateway/thinking-signature incompatibility from quota/auth/network errors', () => {
    // 无条件可重建（Claude thinking signature / Codex encrypted_content / provider mismatch / session ended）
    expect(isRecoverableTurnSessionError('400 invalid_request_error: Invalid signature in thinking block', { recentlySwitched: false })).toBe(true);
    expect(isRecoverableTurnSessionError('thinking or redacted_thinking blocks in the latest assistant message cannot be modified', { recentlySwitched: false })).toBe(true);
    expect(isRecoverableTurnSessionError('invalid encrypted_content in reasoning item', { recentlySwitched: false })).toBe(true);
    expect(isRecoverableTurnSessionError('Cannot replay saved model "llmbox/old": the ACP agent did not advertise that model', { recentlySwitched: false })).toBe(true);
    expect(isRecoverableTurnSessionError('Session has ended', { recentlySwitched: false })).toBe(true);

    // 刚切模型/网关后的首次 400 / invalid params 可重建，但未切换时不应误伤普通退出
    expect(isRecoverableTurnSessionError('400 Bad Request: does not support thinking', { recentlySwitched: true })).toBe(true);
    expect(isRecoverableTurnSessionError('Agent exited with code 1', { recentlySwitched: true })).toBe(true);
    expect(isRecoverableTurnSessionError('Agent exited with code 17', { recentlySwitched: false })).toBe(false);

    // 额度耗尽 / 429 / 401 / 网络错误 / 超时 / 取消 绝不可误重建
    expect(isRecoverableTurnSessionError('429 Too Many Requests: rate limit exceeded', { recentlySwitched: true })).toBe(false);
    expect(isRecoverableTurnSessionError('insufficient_quota: credit balance is too low', { recentlySwitched: true })).toBe(false);
    expect(isRecoverableTurnSessionError('401 Unauthorized: invalid_api_key', { recentlySwitched: true })).toBe(false);
    expect(isRecoverableTurnSessionError('fetch failed: ECONNREFUSED', { recentlySwitched: true })).toBe(false);
    expect(isRecoverableTurnSessionError('Agent 连续 60 秒无任何活动，已取消本轮任务', { recentlySwitched: true })).toBe(false);
    expect(isRecoverableTurnSessionError('等待模型首次响应连续 600 秒无任何活动，已取消本轮任务', { recentlySwitched: true })).toBe(false);
    expect(isRecoverableTurnSessionError('工具执行中（Bash）连续 1800 秒无任何活动，已取消本轮任务', { recentlySwitched: true })).toBe(false);
    expect(isRecoverableTurnSessionError('工具已完成（Bash），等待模型响应连续 600 秒无任何活动，已取消本轮任务', { recentlySwitched: true })).toBe(false);
    expect(isRecoverableTurnSessionError('模型输出中断，连续 600 秒无任何活动，已取消本轮任务', { recentlySwitched: true })).toBe(false);
  });
});

describe('AgentDockRuntime never-brick model/gateway recovery', () => {
  let mockHerdr: MockHerdrServer | undefined;
  const tempDirs: string[] = [];

  afterEach(async () => {
    if (mockHerdr) {
      await mockHerdr.close();
      mockHerdr = undefined;
    }
    await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
  });

  it('injects one-time SQLite context bridge on the next turn after setModel rebuilds the native session', async () => {
    const repos = createRepositories(':memory:');
    await repos.agents.save(baseAgent);

    const receivedPrompts: string[] = [];
    let emitEvent!: (event: RuntimeDriverEvent) => void;
    let lastOutcome: 'switched' | 'recycled' | 'rebuilt' | undefined;

    const driver: AgentDriver = {
      start: vi.fn(async () => undefined),
      send: vi.fn(async (prompt: string) => {
        receivedPrompts.push(prompt);
        emitEvent({ type: 'text', data: { text: `ok:${receivedPrompts.length}` } });
        emitEvent({ type: 'completed', data: { stopReason: 'end_turn' } });
      }),
      interrupt: vi.fn(async () => undefined),
      resume: vi.fn(async () => undefined),
      stop: vi.fn(async () => undefined),
      setModel: vi.fn(async () => { lastOutcome = 'rebuilt'; }),
      consumeLastModelSwitchOutcome: () => {
        const out = lastOutcome;
        lastOutcome = undefined;
        return out;
      }
    };

    const runtime = new AgentDockRuntime(repos, {
      probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true }),
      driverFactory: (_agent, _protocol, onEvent) => {
        emitEvent = onEvent;
        return driver;
      }
    });

    try {
      const session = await runtime.start({ agentId: 'claude' });
      await runtime.send(session.id, '记住暗号：BLUE-WHALE');
      expect(receivedPrompts[0]).toBe('记住暗号：BLUE-WHALE');

      const events: any[] = [];
      const unsub = runtime.subscribe(session.id, e => events.push(e));
      const switched = await runtime.setModel(session.id, 'deepseek/deepseek-chat');
      unsub();

      expect(switched.model).toBe('deepseek/deepseek-chat');
      expect(runtime.consumeLastModelSwitchRebuilt(session.id)).toBe(true);
      expect(events.some(e => e.type === 'status' && e.data?.state === 'session_rebuilt')).toBe(true);

      // 下一轮自动携带上下文衔接摘要，且原始气泡只显示用户提问
      await runtime.send(session.id, '暗号是什么？');
      expect(receivedPrompts[1]).toContain('BLUE-WHALE');
      expect(receivedPrompts[1]).toContain('ok:1');
      expect(receivedPrompts[1]).toContain('[当前用户消息]\n暗号是什么？');

      // 第三轮不再重复注入衔接摘要
      await runtime.send(session.id, '继续下一个问题');
      expect(receivedPrompts[2]).toBe('继续下一个问题');
    } finally {
      await runtime.shutdown();
      repos.close();
    }
  });

  it('auto-rebuilds with context bridge and retries once when Claude/Magpie hits thinking-signature mismatch on first turn after model switch', async () => {
    const repos = createRepositories(':memory:');
    await repos.agents.save(baseAgent);

    let driverInstanceCount = 0;
    const stopCalls: Array<{ instance: number; discardSession?: boolean }> = [];
    const sentByInstance: Array<{ instance: number; prompt: string }> = [];

    const runtime = new AgentDockRuntime(repos, {
      probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true }),
      driverFactory: (_agent, _protocol, onEvent) => {
        const instance = ++driverInstanceCount;
        let currentModel = _agent.model;
        return {
          start: vi.fn(async () => undefined),
          send: vi.fn(async (prompt: string) => {
            sentByInstance.push({ instance, prompt });
            // 切换模型后旧原生会话发往新网关时因 thinking block signature 不兼容报 400
            if (instance === 1 && currentModel === 'glm-5.3') {
              throw new Error('400 invalid_request_error: Invalid signature in thinking block');
            }
            onEvent({ type: 'text', data: { text: `reply-from-${instance}-${currentModel}` } });
            onEvent({ type: 'completed', data: { stopReason: 'end_turn' } });
          }),
          interrupt: vi.fn(async () => undefined),
          resume: vi.fn(async () => undefined),
          stop: vi.fn(async opts => { stopCalls.push({ instance, discardSession: opts?.discardSession }); }),
          setModel: vi.fn(async m => { currentModel = m; }),
          consumeLastModelSwitchOutcome: () => 'switched'
        };
      }
    });

    try {
      const session = await runtime.start({ agentId: 'claude' });
      const t1 = await runtime.send(session.id, '帮我排查 magpie 网关');
      expect(t1.status).toBe('completed');

      await runtime.setModel(session.id, 'glm-5.3');
      const t2 = await runtime.send(session.id, '继续分析');
      expect(t2.status).toBe('completed');
      expect(t2.finalText).toBe('reply-from-2-glm-5.3');
      // 旧驱动必须被以 discardSession: true 丢弃
      expect(stopCalls).toContainEqual({ instance: 1, discardSession: true });
      // 重建后的第二实例收到了包含第 1 轮历史的上下文衔接提示词
      const retryPrompt = sentByInstance.find(item => item.instance === 2)?.prompt ?? '';
      expect(retryPrompt).toContain('帮我排查 magpie 网关');
      expect(retryPrompt).toContain('[当前用户消息]\n继续分析');
    } finally {
      await runtime.shutdown();
      repos.close();
    }
  });

  it('does NOT auto-rebuild when a turn fails AFTER already executing tool calls or on quota exhaustion', async () => {
    const repos = createRepositories(':memory:');
    await repos.agents.save(baseAgent);

    let driverCount = 0;
    let mode: 'after_tool' | 'quota' = 'after_tool';
    const runtime = new AgentDockRuntime(repos, {
      probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true }),
      driverFactory: (_agent, _protocol, onEvent) => {
        driverCount += 1;
        return {
          start: vi.fn(async () => undefined),
          send: vi.fn(async () => {
            if (mode === 'after_tool') {
              onEvent({ type: 'tool_call', data: { id: 'tc-1', name: 'edit_file', status: 'running' } });
              onEvent({ type: 'tool_result', data: { id: 'tc-1', name: 'edit_file', status: 'completed', output: 'done' } });
              throw new Error('400 invalid_request_error: Invalid signature in thinking block');
            }
            throw new Error('429 insufficient_quota: credit balance is too low');
          }),
          interrupt: vi.fn(async () => undefined),
          resume: vi.fn(async () => undefined),
          stop: vi.fn(async () => undefined),
          setModel: vi.fn(async () => undefined)
        };
      }
    });

    try {
      const session = await runtime.start({ agentId: 'claude' });
      await runtime.setModel(session.id, 'sonnet');
      await expect(runtime.send(session.id, 'run edit')).rejects.toThrow(/Invalid signature/);
      // 已执行过工具调用，绝不重建重跑避免副作用重复
      expect(driverCount).toBe(1);

      mode = 'quota';
      await expect(runtime.send(session.id, 'hit quota')).rejects.toThrow(/insufficient_quota/);
      // 额度不足绝不误重建
      expect(driverCount).toBe(1);
    } finally {
      await runtime.shutdown();
      repos.close();
    }
  });

  it('revives a failed session to idle when user switches to a backup model so next turn succeeds immediately', async () => {
    const repos = createRepositories(':memory:');
    await repos.agents.save(baseAgent);

    let exitCb!: (code: number | null) => void;
    let instance = 0;
    const runtime = new AgentDockRuntime(repos, {
      probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true }),
      driverFactory: (agent, _protocol, onEvent, onExit) => {
        instance += 1;
        const myId = instance;
        exitCb = onExit;
        return {
          start: vi.fn(async () => undefined),
          send: vi.fn(async () => {
            if (myId === 1) {
              exitCb(1);
              throw new Error('process crashed');
            }
            onEvent({ type: 'text', data: { text: `recovered-with-${agent.model}` } });
            onEvent({ type: 'completed', data: { stopReason: 'end_turn' } });
          }),
          interrupt: vi.fn(async () => undefined),
          resume: vi.fn(async () => undefined),
          stop: vi.fn(async () => undefined),
          setModel: vi.fn(async () => undefined)
        };
      }
    });

    try {
      const session = await runtime.start({ agentId: 'claude' });
      await expect(runtime.send(session.id, 'crash')).rejects.toThrow();
      await vi.waitFor(async () => expect((await runtime.getSession(session.id))?.state).toBe('failed'));

      // 切换备用模型自动复活会话（failed -> idle）
      const revived = await runtime.setModel(session.id, 'backup-model');
      expect(revived.state).toBe('idle');
      expect(revived.error).toBeUndefined();
      expect(revived.model).toBe('backup-model');

      // 立刻可以发起新一轮！
      const nextTurn = await runtime.send(session.id, 'continue');
      expect(nextTurn.status).toBe('completed');
      expect(nextTurn.finalText).toBe('recovered-with-backup-model');
    } finally {
      await runtime.shutdown();
      repos.close();
    }
  });

  it('evicts idle ACPX and Herdr drivers when updateAgent changes gateway env so next turn boots with new env', async () => {
    mockHerdr = new MockHerdrServer({
      onPrompt: (pane, text, helpers) => {
        setTimeout(() => {
          helpers.appendOutput(pane.pane.pane_id, `herdr-env=${pane.env.ANTHROPIC_BASE_URL ?? ''} reply=${text}`);
          helpers.setStatus(pane.pane.pane_id, 'done');
        }, 15);
      }
    });
    const socketPath = await mockHerdr.listen();
    const repos = createRepositories(':memory:');
    await repos.config.set(EXECUTION_ENGINE_CONFIG_KEY, JSON.stringify({
      defaultEngine: 'acpx',
      herder: { ...DEFAULT_HERDR_ENGINE_SETTINGS, socketPath, autoStartServer: false, enableTranscriptSidecar: false }
    }));
    await repos.agents.save(baseAgent);

    const seenBaseUrls: string[] = [];
    const runtime = new AgentDockRuntime(repos, {
      probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true }),
      driverFactory: (agent, _protocol, onEvent) => ({
        start: vi.fn(async () => { seenBaseUrls.push(agent.env.ANTHROPIC_BASE_URL ?? 'none'); }),
        send: vi.fn(async () => {
          onEvent({ type: 'text', data: { text: `acpx-env=${agent.env.ANTHROPIC_BASE_URL ?? 'none'}` } });
          onEvent({ type: 'completed', data: { stopReason: 'end_turn' } });
        }),
        interrupt: vi.fn(async () => undefined),
        resume: vi.fn(async () => undefined),
        stop: vi.fn(async () => undefined)
      })
    });

    try {
      const acpxSession = await runtime.start({ agentId: 'claude', engine: 'acpx' });
      const herdrSession = await runtime.start({ agentId: 'claude', engine: 'herder' });
      const oldPaneId = herdrSession.engineMeta?.paneId;
      expect(oldPaneId).toBeTruthy();
      expect(seenBaseUrls).toEqual(['http://127.0.0.1:3425']);

      // 修改 Agent 网关 env -> 空闲 ACPX 与 Herdr 驱动都必须被回收
      await runtime.updateAgent('claude', { ...baseAgent, env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:4444' } });
      expect(runtime.getDiagnostics().activeDrivers).toBe(0);

      const acpxTurn = await runtime.send(acpxSession.id, 'check acpx');
      expect(acpxTurn.finalText).toBe('acpx-env=http://127.0.0.1:4444');
      expect(seenBaseUrls).toEqual(['http://127.0.0.1:3425', 'http://127.0.0.1:4444']);

      const herdrTurn = await runtime.send(herdrSession.id, 'check herdr');
      expect(herdrTurn.finalText).toContain('herdr-env=http://127.0.0.1:4444');
      const updatedHerdrSession = await runtime.getSession(herdrSession.id);
      expect(updatedHerdrSession?.engineMeta?.paneId).not.toBe(oldPaneId);
    } finally {
      await runtime.shutdown();
      repos.close();
    }
  });

  it('skips stale active session configOptions that omit a newly requested model and persists canonical model/effort on setModel', async () => {
    const repos = createRepositories(':memory:');
    const agyAgent: AgentConfig = {
      ...baseAgent,
      id: 'antigravity',
      name: 'Google Antigravity',
      command: 'agy',
      args: ['acp'],
      model: undefined
    };
    await repos.agents.save(agyAgent);

    let liveModel: string | undefined = 'gemini-4-neon';
    let liveEffort: string | undefined = 'high';
    let advertisedModels = [
      { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
      { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' }
    ];

    const runtime = new AgentDockRuntime(repos, {
      probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true }),
      driverFactory: () => ({
        start: vi.fn(async () => undefined),
        send: vi.fn(async () => undefined),
        interrupt: vi.fn(async () => undefined),
        resume: vi.fn(async () => undefined),
        stop: vi.fn(async () => undefined),
        getConfigOptions: () => [
          { id: 'model', category: 'model', type: 'select', currentValue: liveModel, options: advertisedModels },
          { id: 'thought_level', category: 'thought_level', type: 'select', currentValue: liveEffort, options: [{ value: 'high', name: 'High' }, { value: 'xhigh', name: 'Extra' }] }
        ],
        getCurrentModel: () => liveModel,
        getCurrentReasoningEffort: () => liveEffort,
        setModel: vi.fn(async (requested: string) => {
          if (requested === 'gemini-helium-xhigh') {
            advertisedModels = [...advertisedModels, { value: 'gemini-helium', name: 'Gemini Helium' }];
            liveModel = 'gemini-helium';
            liveEffort = 'xhigh';
            return;
          }
          liveModel = requested;
        })
      })
    });

    try {
      const session = await runtime.start({ agentId: 'antigravity', model: 'gemini-4-neon' });

      // 老活跃会话里没有 gemini-helium -> 请求 model=gemini-helium 时不得返回旧会话的陈旧 configOptions
      await expect(runtime.getActiveSessionConfigOptions('antigravity', 'gemini-helium')).resolves.toBeUndefined();
      // 请求已包含在目录内的模型仍可复用，避免冷启风暴
      const reused = await runtime.getActiveSessionConfigOptions('antigravity', 'gemini-4-neon');
      expect(reused?.find(o => o.id === 'model')?.currentValue).toBe('gemini-4-neon');

      // 切到带 effort 后缀的 gemini-helium-xhigh -> 持久化规范模型 ID 与同步后的思考深度
      const updated = await runtime.setModel(session.id, 'gemini-helium-xhigh');
      expect(updated.model).toBe('gemini-helium');
      expect(updated.reasoningEffort).toBe('xhigh');
      const persisted = await runtime.getSession(session.id);
      expect(persisted?.model).toBe('gemini-helium');
      expect(persisted?.reasoningEffort).toBe('xhigh');

      // 切换刷新目录后，活跃会话已包含 gemini-helium -> 此时可以安全复用
      const reusedHelium = await runtime.getActiveSessionConfigOptions('antigravity', 'gemini-helium');
      expect(reusedHelium?.find(o => o.id === 'model')?.currentValue).toBe('gemini-helium');
    } finally {
      await runtime.shutdown();
      repos.close();
    }
  });

  it('rebuilds with SQLite context bridge on the CURRENT turn (not delayed to next turn) when a dormant real ACPX session is rejected on session/load (#198)', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'agentdock-issue198-acpx-bridge-'));
    tempDirs.push(cwd);
    const requestLog = join(cwd, 'acp-requests.jsonl');
    const fixture = resolve('tests/fixtures/mock-acp-agent.mjs');
    const staleAgent: AgentConfig = {
      id: 'antigravity',
      name: 'Google Antigravity',
      command: process.execPath,
      args: [fixture],
      protocol: 'acp',
      cwd,
      env: {
        mock_acp_reject_unknown_load: '1',
        mock_request_log: requestLog
      },
      permissionMode: 'full-trust',
      timeout: 15,
      capabilities: { pause: false, resume: true },
      builtin: false
    };

    const repos = createRepositories(':memory:');
    await repos.agents.save(staleAgent);

    const runtime1 = new AgentDockRuntime(repos, {
      probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true })
    });
    let sessionId = '';
    try {
      const session = await runtime1.start({ agentId: 'antigravity', cwd });
      sessionId = session.id;
      const t1 = await runtime1.send(sessionId, '请记住暗号：ORION-198');
      expect(t1.status).toBe('completed');
    } finally {
      // 模拟空闲回收/守护进程重启：旧进程退出但持久化 .agentdock/acpx 记录保留在磁盘上。
      await runtime1.shutdown();
    }

    const runtime2 = new AgentDockRuntime(repos, {
      probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true })
    });
    try {
      const turn2Events: any[] = [];
      const unsub = runtime2.subscribe(sessionId, e => turn2Events.push(e));
      const t2 = await runtime2.send(sessionId, '暗号是什么？');
      unsub();

      expect(t2.status).toBe('completed');
      expect(turn2Events.some(e => e.type === 'status' && e.data?.state === 'session_rebuilt')).toBe(true);
      // 关键断言 1：当前轮次（Turn 2）本身就必须收到包含 Turn 1 历史的上下文衔接摘要，绝不能裸跑丢上下文。
      expect(t2.sentPrompt).toContain('<previous-conversation-summary');
      expect(t2.sentPrompt).toContain('ORION-198');
      expect(t2.sentPrompt).toContain('[当前用户消息]\n暗号是什么？');

      // 关键断言 2：下一轮（Turn 3）复用新建好的底层会话，不得再延迟/重复注入上下文摘要。
      const t3 = await runtime2.send(sessionId, '继续下一个问题');
      expect(t3.status).toBe('completed');
      expect(t3.sentPrompt).toBe('继续下一个问题');

      // 核实真实发送到底层 ACP 进程的 session/prompt 载荷与预期完全一致。
      const requests = (await readFile(requestLog, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
      const prompts = requests.filter(r => r.method === 'session/prompt').map(r => r.params.prompt[0].text as string);
      expect(prompts).toHaveLength(3);
      expect(prompts[0]).toBe('请记住暗号：ORION-198');
      expect(prompts[1]).toContain('<previous-conversation-summary');
      expect(prompts[1]).toContain('ORION-198');
      expect(prompts[2]).toBe('继续下一个问题');
    } finally {
      await runtime2.shutdown();
      repos.close();
    }
  }, 30_000);

  it('recovers when a session-incompatible reason is nested inside Error.cause or JSON-RPC data.details (#198)', async () => {
    const repos = createRepositories(':memory:');
    await repos.agents.save(baseAgent);

    let instanceCount = 0;
    const prompts: Array<{ instance: number; prompt: string }> = [];
    const runtime = new AgentDockRuntime(repos, {
      probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true }),
      driverFactory: (_agent, _protocol, onEvent) => {
        const instance = ++instanceCount;
        return {
          start: vi.fn(async () => undefined),
          send: vi.fn(async (prompt: string) => {
            prompts.push({ instance, prompt });
            if (instance === 1 && prompts.length === 2) {
              const cause = Object.assign(new Error('Internal error'), {
                data: { details: 'Resource not found: ACP session expired' }
              });
              throw new Error('ACP request failed', { cause });
            }
            onEvent({ type: 'text', data: { text: `ok-${instance}-${prompts.length}` } });
            onEvent({ type: 'completed', data: { stopReason: 'end_turn' } });
          }),
          interrupt: vi.fn(async () => undefined),
          resume: vi.fn(async () => undefined),
          stop: vi.fn(async () => undefined)
        };
      }
    });

    try {
      const session = await runtime.start({ agentId: 'claude' });
      await runtime.send(session.id, '记住关键词：NEBULA-42');
      const t2 = await runtime.send(session.id, '关键词是什么？');
      expect(t2.status).toBe('completed');
      expect(t2.sentPrompt).toContain('NEBULA-42');
      expect(instanceCount).toBe(2);
    } finally {
      await runtime.shutdown();
      repos.close();
    }
  });

  it('recovers when a session-incompatible reason is nested inside acp.data.details (#198)', async () => {
    const repos = createRepositories(':memory:');
    await repos.agents.save(baseAgent);

    let instanceCount = 0;
    const prompts: Array<{ instance: number; prompt: string }> = [];
    const runtime = new AgentDockRuntime(repos, {
      probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true }),
      driverFactory: (_agent, _protocol, onEvent) => {
        const instance = ++instanceCount;
        return {
          start: vi.fn(async () => undefined),
          send: vi.fn(async (prompt: string) => {
            prompts.push({ instance, prompt });
            if (instance === 1 && prompts.length === 2) {
              const err = Object.assign(new Error('ACP operational error'), {
                acp: {
                  message: 'Internal error',
                  data: { details: 'Resource not found: stale ACP session' }
                }
              });
              throw err;
            }
            onEvent({ type: 'text', data: { text: `ok-${instance}-${prompts.length}` } });
            onEvent({ type: 'completed', data: { stopReason: 'end_turn' } });
          }),
          interrupt: vi.fn(async () => undefined),
          resume: vi.fn(async () => undefined),
          stop: vi.fn(async () => undefined)
        };
      }
    });

    try {
      const session = await runtime.start({ agentId: 'claude' });
      await runtime.send(session.id, '记住关键词：QUASAR-99');
      const t2 = await runtime.send(session.id, '关键词是什么？');
      expect(t2.status).toBe('completed');
      expect(t2.sentPrompt).toContain('QUASAR-99');
      expect(instanceCount).toBe(2);
    } finally {
      await runtime.shutdown();
      repos.close();
    }
  });

  it('disables stale resumeSessionId on imported session rebuild across send(), start(), and setModel() paths (#198)', async () => {
    const repos = createRepositories(':memory:');
    await repos.agents.save(baseAgent);

    const observedResumes = new Map<string, Array<string | undefined>>();
    const instanceCounts = new Map<string, number>();

    const runtime = new AgentDockRuntime(repos, {
      probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true }),
      driverIdleTimeoutMs: 1_000,
      cleanupIntervalMs: 0,
      driverFactory: (_agent, _protocol, onEvent, _onExit, sessionId, options) => {
        const list = observedResumes.get(sessionId) ?? [];
        list.push(options?.resumeSessionId);
        observedResumes.set(sessionId, list);
        const instance = (instanceCounts.get(sessionId) ?? 0) + 1;
        instanceCounts.set(sessionId, instance);
        let rebuiltOnStart = sessionId === startRebuildSessionId && instance === 1;
        let lastSwitchOutcome: 'switched' | 'recycled' | 'rebuilt' | undefined;
        return {
          start: vi.fn(async () => undefined),
          send: vi.fn(async () => {
            if (sessionId === sendRebuildSessionId && instance === 1) {
              throw new Error('Persistent ACP session ext-send-stale could not be resumed: Resource not found');
            }
            onEvent({ type: 'text', data: { text: `ok-${sessionId}-${instance}` } });
            onEvent({ type: 'completed', data: { stopReason: 'end_turn' } });
          }),
          interrupt: vi.fn(async () => undefined),
          resume: vi.fn(async () => undefined),
          stop: vi.fn(async () => undefined),
          consumeSessionRebuilt: () => {
            const val = rebuiltOnStart;
            rebuiltOnStart = false;
            return val;
          },
          setModel: vi.fn(async () => {
            if (sessionId === modelRebuildSessionId) lastSwitchOutcome = 'rebuilt';
          }),
          consumeLastModelSwitchOutcome: () => {
            const out = lastSwitchOutcome;
            lastSwitchOutcome = undefined;
            return out;
          }
        };
      }
    });

    let sendRebuildSessionId = '';
    let startRebuildSessionId = '';
    let modelRebuildSessionId = '';

    try {
      // 1. send() 路径重建：重连不得再携带失效的 ext-send-stale，且当轮注入导入历史摘要。
      const sendSession = await runtime.start({
        agentId: 'claude',
        source: 'import',
        sourceId: 'ext-send-stale',
        resumeSessionId: 'ext-send-stale',
        importTurns: [{ prompt: '导入暗号：TITAN-9', finalText: '已记录 TITAN-9', events: [] }]
      });
      sendRebuildSessionId = sendSession.id;
      const tSend = await runtime.send(sendSession.id, '暗号是什么？');
      expect(tSend.status).toBe('completed');
      expect(tSend.sentPrompt).toContain('<previous-conversation-summary');
      expect(tSend.sentPrompt).toContain('TITAN-9');
      expect(observedResumes.get(sendSession.id)).toEqual(['ext-send-stale', undefined]);

      // 2. start() 路径重建（consumeSessionRebuilt === true）：空闲回收后再次重连不得再携带失效外部 ID。
      const startSession = await runtime.start({
        agentId: 'claude',
        source: 'import',
        sourceId: 'ext-start-stale',
        resumeSessionId: 'ext-start-stale',
        importTurns: [{ prompt: '启动历史：VEGA-2', finalText: '收到 VEGA-2', events: [] }]
      });
      startRebuildSessionId = startSession.id;
      // 模拟空闲回收后重新 start() 触发重建
      await runtime.cleanupIdleDrivers(Date.now() + 60_000);
      // 强制下一实例模拟 start 阶段重建
      instanceCounts.set(startSession.id, 0);
      const tStart1 = await runtime.send(startSession.id, '第一问');
      expect(tStart1.sentPrompt).toContain('VEGA-2');
      await runtime.cleanupIdleDrivers(Date.now() + 120_000);
      await runtime.send(startSession.id, '第二问');
      expect(observedResumes.get(startSession.id)).toEqual(['ext-start-stale', 'ext-start-stale', undefined]);

      // 3. setModel() 路径重建：空闲回收后再次重连同样不再携带失效外部 ID。
      const modelSession = await runtime.start({
        agentId: 'claude',
        source: 'import',
        sourceId: 'ext-model-stale',
        resumeSessionId: 'ext-model-stale'
      });
      modelRebuildSessionId = modelSession.id;
      await runtime.setModel(modelSession.id, 'claude-sonnet');
      await runtime.cleanupIdleDrivers(Date.now() + 180_000);
      await runtime.send(modelSession.id, '切模型后提问');
      expect(observedResumes.get(modelSession.id)).toEqual(['ext-model-stale', undefined]);
    } finally {
      await runtime.shutdown();
      repos.close();
    }
  });

  it('bounds rebuild retry to a single attempt without infinite looping and preserves pendingContextBridge for the next manual turn (#198)', async () => {
    const repos = createRepositories(':memory:');
    await repos.agents.save(baseAgent);

    let instanceCount = 0;
    let sendCalls = 0;
    const runtime = new AgentDockRuntime(repos, {
      probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true }),
      driverFactory: (_agent, _protocol, onEvent) => {
        const instance = ++instanceCount;
        return {
          start: vi.fn(async () => undefined),
          send: vi.fn(async () => {
            sendCalls += 1;
            // Turn 2 首试与重建后的唯一一次重试均报失效，验证绝不死循环。
            if (sendCalls === 2 || sendCalls === 3) {
              throw new Error('Persistent ACP session s1 could not be resumed: Resource not found');
            }
            onEvent({ type: 'text', data: { text: `ok-${instance}-${sendCalls}` } });
            onEvent({ type: 'completed', data: { stopReason: 'end_turn' } });
          }),
          interrupt: vi.fn(async () => undefined),
          resume: vi.fn(async () => undefined),
          stop: vi.fn(async () => undefined)
        };
      }
    });

    try {
      const session = await runtime.start({ agentId: 'claude' });
      const t1 = await runtime.send(session.id, '记住密钥：ATLAS-77');
      expect(t1.status).toBe('completed');

      await expect(runtime.send(session.id, '密钥是什么？')).rejects.toThrow(/Resource not found/);
      expect(instanceCount).toBe(2);
      expect(sendCalls).toBe(3);

      // 重建重试失败后，pendingContextBridge 应保留，用户下一次手动重试仍能拿到 Turn 1 历史摘要（且不含失败的 Turn 2）。
      const t3 = await runtime.send(session.id, '再问一次密钥是什么？');
      expect(t3.status).toBe('completed');
      expect(t3.sentPrompt).toContain('<previous-conversation-summary');
      expect(t3.sentPrompt).toContain('ATLAS-77');
      expect(t3.sentPrompt).not.toContain('密钥是什么？\n');

      // Turn 3 成功后即消费完毕，Turn 4 不再重复注入。
      const t4 = await runtime.send(session.id, '继续下一步');
      expect(t4.status).toBe('completed');
      expect(t4.sentPrompt).toBe('继续下一步');
    } finally {
      await runtime.shutdown();
      repos.close();
    }
  });

  it('clears consumeSessionRebuilt() after rebuild reconnect so Turn N+1 does not duplicate context bridge (#198)', async () => {
    const repos = createRepositories(':memory:');
    await repos.agents.save(baseAgent);

    let instanceCount = 0;
    const runtime = new AgentDockRuntime(repos, {
      probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true }),
      driverFactory: (_agent, _protocol, onEvent) => {
        const instance = ++instanceCount;
        let rebuiltFlag = instance === 2;
        return {
          start: vi.fn(async () => undefined),
          send: vi.fn(async () => {
            if (instance === 1 && sentCount === 1) {
              throw new Error('Persistent ACP session s1 could not be resumed: Resource not found');
            }
            sentCount += 1;
            onEvent({ type: 'text', data: { text: `reply-${instance}-${sentCount}` } });
            onEvent({ type: 'completed', data: { stopReason: 'end_turn' } });
          }),
          interrupt: vi.fn(async () => undefined),
          resume: vi.fn(async () => undefined),
          stop: vi.fn(async () => undefined),
          consumeSessionRebuilt: () => {
            const val = rebuiltFlag;
            rebuiltFlag = false;
            return val;
          }
        };
      }
    });
    let sentCount = 0;

    try {
      const session = await runtime.start({ agentId: 'claude' });
      await runtime.send(session.id, '记住口令：LYRA-5');
      const t2 = await runtime.send(session.id, '口令是什么？');
      expect(t2.status).toBe('completed');
      expect(t2.sentPrompt).toContain('LYRA-5');

      const t3 = await runtime.send(session.id, '普通追问');
      expect(t3.status).toBe('completed');
      expect(t3.sentPrompt).toBe('普通追问');
    } finally {
      await runtime.shutdown();
      repos.close();
    }
  });

  it('aborts session rebuild cleanly without spawning or running a retry driver when stop() races with evictDriver() or reconnect() (#198)', async () => {
    const repos = createRepositories(':memory:');
    await repos.agents.save(baseAgent);

    // 场景 1：stop() 在 evictDriver() 异步窗口内到达，不得拉起新 driver 或发 session_rebuilt。
    let driver1StopEntered!: () => void;
    const driver1StopEnteredPromise = new Promise<void>(resolve => { driver1StopEntered = resolve; });
    let releaseDriver1Stop!: () => void;
    const driver1StopGate = new Promise<void>(resolve => { releaseDriver1Stop = resolve; });
    let count1 = 0;
    const rt1 = new AgentDockRuntime(repos, {
      probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true }),
      driverFactory: (_agent, _protocol, onEvent) => {
        const instance = ++count1;
        let firstTurnDone = false;
        return {
          start: vi.fn(async () => undefined),
          send: vi.fn(async () => {
            if (!firstTurnDone) {
              firstTurnDone = true;
              onEvent({ type: 'text', data: { text: 'ok-1' } });
              onEvent({ type: 'completed', data: { stopReason: 'end_turn' } });
              return;
            }
            throw new Error('Persistent ACP session s1 could not be resumed: Resource not found');
          }),
          interrupt: vi.fn(async () => undefined),
          resume: vi.fn(async () => undefined),
          stop: vi.fn(async opts => {
            if (instance === 1 && opts?.discardSession) {
              driver1StopEntered();
              await driver1StopGate;
            }
          })
        };
      }
    });

    // 场景 2：stop() 在 reconnect() 异步窗口内到达，新 driver 建完即刻被驱逐且绝不执行重试 send()。
    let driver2StartEntered!: () => void;
    const driver2StartEnteredPromise = new Promise<void>(resolve => { driver2StartEntered = resolve; });
    let releaseDriver2Start!: () => void;
    const driver2StartGate = new Promise<void>(resolve => { releaseDriver2Start = resolve; });
    let count2 = 0;
    let driver2SendCalls = 0;
    let driver2StopCalls = 0;
    const rt2 = new AgentDockRuntime(repos, {
      probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true }),
      driverFactory: (_agent, _protocol, onEvent) => {
        const instance = ++count2;
        let firstTurnDone = false;
        return {
          start: vi.fn(async () => {
            if (instance === 2) {
              driver2StartEntered();
              await driver2StartGate;
            }
          }),
          send: vi.fn(async () => {
            if (instance === 2) {
              driver2SendCalls += 1;
            }
            if (instance === 1 && !firstTurnDone) {
              firstTurnDone = true;
              onEvent({ type: 'text', data: { text: 'ok-1' } });
              onEvent({ type: 'completed', data: { stopReason: 'end_turn' } });
              return;
            }
            throw new Error('Persistent ACP session s2 could not be resumed: Resource not found');
          }),
          interrupt: vi.fn(async () => undefined),
          resume: vi.fn(async () => undefined),
          stop: vi.fn(async () => {
            if (instance === 2) driver2StopCalls += 1;
          })
        };
      }
    });

    try {
      const s1 = await rt1.start({ agentId: 'claude' });
      await rt1.send(s1.id, 'turn 1');
      const events1: any[] = [];
      const unsub1 = rt1.subscribe(s1.id, e => events1.push(e));
      const turn1Promise = rt1.send(s1.id, 'turn 2');
      await driver1StopEnteredPromise;
      const stop1Promise = rt1.stop(s1.id);
      releaseDriver1Stop();
      await Promise.all([turn1Promise, stop1Promise]);
      unsub1();
      expect(count1).toBe(1);
      expect(events1.some(e => e.type === 'status' && e.data?.state === 'session_rebuilt')).toBe(false);
      expect((await rt1.getSession(s1.id))?.state).toBe('stopped');

      const s2 = await rt2.start({ agentId: 'claude' });
      await rt2.send(s2.id, 'turn 1');
      const turn2Promise = rt2.send(s2.id, 'turn 2');
      await driver2StartEnteredPromise;
      const stop2Promise = rt2.stop(s2.id);
      releaseDriver2Start();
      await Promise.all([turn2Promise, stop2Promise]);
      expect(count2).toBe(2);
      expect(driver2SendCalls).toBe(0);
      expect(driver2StopCalls).toBeGreaterThanOrEqual(1);
      expect((await rt2.getSession(s2.id))?.state).toBe('stopped');
      expect(rt2.getDiagnostics().activeDrivers).toBe(0);
    } finally {
      await rt1.shutdown();
      await rt2.shutdown();
      repos.close();
    }
  });

  it('recovers a dormant real-ACPX Antigravity session after degraded empty-catalog wake (MODEL_PLACEHOLDER_M556) without discarding native conversation', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'agentdock-agy-m556-e2e-'));
    tempDirs.push(cwd);
    const fixture = join(cwd, 'mock-agy-m556.mjs');
    const counterFile = join(cwd, 'spawn-count.txt');
    const modeFile = join(cwd, 'scenario-mode.txt');
    await writeFile(modeFile, 'executor-text', 'utf8');
    await writeFile(fixture, `import { readFileSync, writeFileSync } from 'node:fs';
import readline from 'node:readline';
const counterFile = ${JSON.stringify(counterFile)};
const modeFile = ${JSON.stringify(modeFile)};
let spawn = 0;
try { spawn = Number(readFileSync(counterFile, 'utf8')) || 0; } catch {}
spawn += 1;
writeFileSync(counterFile, String(spawn), 'utf8');
const scenario = readFileSync(modeFile, 'utf8').trim();
const degraded = spawn === 2;
const send = msg => process.stdout.write(JSON.stringify(msg) + '\\n');
let currentModel = 'gemini-helium';
let currentEffort = 'high';
const fullOptions = () => ([
  { id: 'model', category: 'model', type: 'select', name: 'Model', currentValue: currentModel, options: [{ value: 'gemini-4-neon', name: 'Gemini Neon' }, { value: 'gemini-helium', name: 'Gemini Helium' }] },
  { id: 'thought_level', category: 'thought_level', type: 'select', name: 'Thinking Level', currentValue: currentEffort, options: [{ value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' }] },
  { id: 'mode', category: 'mode', type: 'select', name: 'Mode', currentValue: 'default', options: [{ value: 'default', name: 'Default' }, { value: 'auto', name: 'Auto' }] }
]);
const degradedOptions = () => ([
  { id: 'mode', category: 'mode', type: 'select', name: 'Mode', currentValue: 'default', options: [{ value: 'default', name: 'Default' }, { value: 'plan', name: 'Plan' }] }
]);
readline.createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params = {} } = JSON.parse(line);
  if (method === 'initialize') {
    return send({ jsonrpc: '2.0', id, result: { protocolVersion: params.protocolVersion, agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } }, authMethods: [], agentInfo: { name: 'Antigravity ACP Server', version: '1.6.0' } } });
  }
  if (method === 'session/new') {
    return send({ jsonrpc: '2.0', id, result: { sessionId: 'agy-conv-' + spawn, configOptions: fullOptions() } });
  }
  if (method === 'session/resume' || method === 'session/load') {
    const res = { configOptions: degraded ? degradedOptions() : fullOptions() };
    send({ jsonrpc: '2.0', id, result: res });
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'available_commands_update', availableCommands: degraded ? [{ name: 'usage', description: 'usage' }] : [{ name: 'goal', description: 'goal' }, { name: 'usage', description: 'usage' }] } } });
    return;
  }
  if (method === 'session/set_config_option') {
    if (degraded) {
      return send({ jsonrpc: '2.0', id, error: { code: -32602, message: 'Invalid params: unknown config option ' + params.configId } });
    }
    if (params.configId === 'model') currentModel = params.value;
    if (params.configId === 'thought_level') currentEffort = params.value;
    return send({ jsonrpc: '2.0', id, result: { configOptions: fullOptions() } });
  }
  if (method === 'session/prompt') {
    const text = degraded && scenario === 'executor-text'
      ? '\\n⚠ failed to construct executor: unknown model key MODEL_PLACEHOLDER_M556: model not found\\n'
      : 'recovered-on-' + params.sessionId + '-spawn-' + spawn;
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
    return send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
  }
});`, 'utf8');

    const agyAgent: AgentConfig = {
      id: 'antigravity',
      name: 'Google Antigravity',
      command: process.execPath,
      args: [fixture],
      protocol: 'acp',
      cwd,
      env: {},
      permissionMode: 'full-trust',
      timeout: 15,
      capabilities: { pause: false, resume: true },
      builtin: true
    };

    // 场景 A：无 desired_config_options，降级唤醒后 prompt 吐 ⚠ failed to construct executor -> 自动驱逐并重连保留原会话恢复
    const reposA = createRepositories(':memory:');
    await reposA.agents.save(agyAgent);
    const rtA1 = new AgentDockRuntime(reposA, { probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true }) });
    let sidA = '';
    try {
      const s = await rtA1.start({ agentId: 'antigravity', cwd, model: 'gemini-helium' });
      sidA = s.id;
      const t1 = await rtA1.send(sidA, 'turn 1');
      expect(t1.status).toBe('completed');
      expect(t1.finalText).toBe('recovered-on-agy-conv-1-spawn-1');
    } finally {
      await rtA1.shutdown();
    }

    const rtA2 = new AgentDockRuntime(reposA, { probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true }) });
    try {
      const events: any[] = [];
      const unsub = rtA2.subscribe(sidA, e => events.push(e));
      const t2 = await rtA2.send(sidA, 'turn 2');
      unsub();
      expect(t2.status).toBe('completed');
      expect(t2.finalText).toBe('recovered-on-agy-conv-1-spawn-3');
      expect(events.some(e => e.type === 'status' && e.data?.state === 'session_rebuilt')).toBe(false);
      const recordAfter = JSON.parse(await readFile(join(cwd, '.agentdock', 'acpx', 'sessions', `${sidA}.json`), 'utf8'));
      expect(recordAfter.acp_session_id).toBe('agy-conv-1');
      expect(recordAfter.acpx?.config_options?.some((o: any) => o.id === 'model')).toBe(true);
    } finally {
      await rtA2.shutdown();
      reposA.close();
    }

    // 场景 B：带 reasoningEffort=high，降级唤醒时重放 thought_level 抛 SessionConfigOptionReplayError -> 自动驱逐降级进程重连保留原会话恢复
    await writeFile(counterFile, '0', 'utf8');
    await writeFile(modeFile, 'config-replay', 'utf8');
    const reposB = createRepositories(':memory:');
    await reposB.agents.save(agyAgent);
    const rtB1 = new AgentDockRuntime(reposB, { probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true }) });
    let sidB = '';
    try {
      const s = await rtB1.start({ agentId: 'antigravity', cwd, model: 'gemini-helium', reasoningEffort: 'high' });
      sidB = s.id;
      const t1 = await rtB1.send(sidB, 'turn 1');
      expect(t1.status).toBe('completed');
    } finally {
      await rtB1.shutdown();
    }

    const rtB2 = new AgentDockRuntime(reposB, { probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true }) });
    try {
      const events: any[] = [];
      const unsub = rtB2.subscribe(sidB, e => events.push(e));
      const t2 = await rtB2.send(sidB, 'turn 2');
      unsub();
      expect(t2.status).toBe('completed');
      expect(t2.finalText).toBe('recovered-on-agy-conv-1-spawn-3');
      expect(events.some(e => e.type === 'status' && e.data?.state === 'session_rebuilt')).toBe(false);
      expect(events.some(e => e.type === 'status' && e.data?.state === 'reasoning_effort_fallback')).toBe(false);
      const persisted = await rtB2.getSession(sidB);
      expect(persisted?.model).toBe('gemini-helium');
      expect(persisted?.reasoningEffort).toBe('high');
      const recordAfter = JSON.parse(await readFile(join(cwd, '.agentdock', 'acpx', 'sessions', `${sidB}.json`), 'utf8'));
      expect(recordAfter.acp_session_id).toBe('agy-conv-1');
    } finally {
      await rtB2.shutdown();
      reposB.close();
    }
  }, 30_000);
});
