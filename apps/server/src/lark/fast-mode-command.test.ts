import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AcpxAdapter, findFastModeConfigOption, parseFastModeOptionValue, resolveFastModeTargetValue } from '@agent-dock/agent-dock-acp-client';
import { AgentDockRuntime, type AgentDriver } from '@agent-dock/agent-dock-runtime';
import { createRepositories } from '@agent-dock/agent-dock-storage';
import { buildApp } from '../app.js';
import { LarkMessageCoordinator, type LarkMessageEvent, type LarkRuntime } from './listener.js';
import type { StoredLarkConfig } from './config.js';
import { parseFastModeCommand } from './fast-mode-command.js';
import { LarkAvatarService, type LarkAvatarRuntime } from '../lark-avatar/service.js';
import { LarkAvatarStore } from '../lark-avatar/store.js';
import type { LarkProtocolClientLike } from '../lark-avatar/protocol/client.js';
import type { LarkIncomingMessage } from '../lark-avatar/protocol/proto.js';

const noopLog = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn()
};

function makeBotConfig(overrides: Partial<StoredLarkConfig> = {}): StoredLarkConfig {
  return {
    appId: 'cli_codex_bot',
    appSecret: 'sec_test',
    name: 'Codex 助手',
    workspace: '/tmp/workspace',
    defaultAgentId: 'codex',
    defaultModel: 'gpt-5.4',
    defaultReasoningEffort: 'high',
    preInjectPrompt: '请始终先给结论，再用要点说明。',
    listening: true,
    groupToolsEnabled: false,
    groupToolsAllowSend: false,
    groupSessionScope: 'chat',
    pushIntervalMs: 1_000,
    traceLimit: 50,
    hideTraceOnComplete: true,
    quietReply: false,
    allowedUsers: [],
    allowedUserNames: [],
    allowedEmails: [],
    allowedBots: [],
    allowedBotNames: [],
    peerBotsAllowed: true,
    highRiskAllowedUsers: [],
    highRiskAllowedUserNames: [],
    highRiskAllowedEmails: [],
    highRiskPattern: 'sudo',
    gateEnabled: false,
    softGateEnabled: false,
    hardGateEnabled: false,
    hookTrustConfirmed: false,
    ...overrides
  };
}

describe('#31 Codex fast mode (parser, ACP adapter, runtime persistence, Lark bot, and /ai)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length) {
      await cleanups.pop()!();
    }
  });

  it('parses /fast commands accurately across toggle, on/off, status, follow-up tasks, and invalid arguments', () => {
    expect(parseFastModeCommand('/fast')).toEqual({ kind: 'toggle' });
    expect(parseFastModeCommand('  /FAST  ')).toEqual({ kind: 'toggle' });
    expect(parseFastModeCommand('/fast on')).toEqual({ kind: 'set', enabled: true });
    expect(parseFastModeCommand('/fast fast')).toEqual({ kind: 'set', enabled: true });
    expect(parseFastModeCommand('/fast 开启')).toEqual({ kind: 'set', enabled: true });
    expect(parseFastModeCommand('/fast off')).toEqual({ kind: 'set', enabled: false });
    expect(parseFastModeCommand('/fast standard')).toEqual({ kind: 'set', enabled: false });
    expect(parseFastModeCommand('/fast 关')).toEqual({ kind: 'set', enabled: false });
    expect(parseFastModeCommand('/fast status')).toEqual({ kind: 'status' });
    expect(parseFastModeCommand('/fast 状态')).toEqual({ kind: 'status' });
    expect(parseFastModeCommand('/fast on 请帮我分析一下测试失败')).toEqual({
      kind: 'set',
      enabled: true,
      followUpPrompt: '请帮我分析一下测试失败'
    });
    expect(parseFastModeCommand('/fast off 详细审查 PR')).toEqual({
      kind: 'set',
      enabled: false,
      followUpPrompt: '详细审查 PR'
    });
    expect(parseFastModeCommand('/fast turbo')).toEqual({ kind: 'help', invalidArg: 'turbo' });
    expect(parseFastModeCommand('请使用 fast 模式回答')).toBeUndefined();
    expect(parseFastModeCommand('/faster')).toBeUndefined();
  });

  it('maps Codex ACP fast-mode config option cleanly and replays fastMode on reconnect', async () => {
    const fastOpt = findFastModeConfigOption([
      { id: 'model', currentValue: 'gpt-5.4' },
      { id: 'fast-mode', type: 'select', currentValue: 'off', options: [{ value: 'off' }, { value: 'fast' }] }
    ]);
    expect(fastOpt?.id).toBe('fast-mode');
    expect(parseFastModeOptionValue(fastOpt)).toBe(false);
    expect(resolveFastModeTargetValue(fastOpt!, true)).toBe('fast');
    expect(resolveFastModeTargetValue(fastOpt!, false)).toBe('off');
    // 向后兼容旧版 codex-acp (<2.16.0) 仅通告 on/off 的目录
    const legacyFastOpt = { id: 'fast-mode', type: 'select', currentValue: 'off', options: [{ value: 'off' }, { value: 'on' }] };
    expect(resolveFastModeTargetValue(legacyFastOpt, true)).toBe('on');

    let currentFastValue = 'off';
    const setConfigCalls: Array<{ key: string; value: string }> = [];
    const savedRecords = new Map<string, any>();
    const fakeAcpxRuntime = {
      async ensureSession(input: any) {
        return { sessionKey: input.sessionKey, backend: 'acpx', runtimeSessionName: input.sessionKey };
      },
      async getStatus() {
        return {
          details: {
            configOptions: [
              { id: 'model', currentValue: 'gpt-5.4' },
              {
                id: 'fast-mode',
                type: 'select',
                currentValue: currentFastValue,
                options: [{ value: 'off', name: 'Standard' }, { value: 'fast', name: 'Fast' }]
              }
            ]
          }
        };
      },
      async setMode() { return undefined; },
      async setConfigOption(input: { key: string; value: string }) {
        setConfigCalls.push({ key: input.key, value: input.value });
        if (input.key === 'fast-mode') currentFastValue = input.value;
        return {
          configOptions: [
            { id: 'model', currentValue: 'gpt-5.4' },
            {
              id: 'fast-mode',
              type: 'select',
              currentValue: currentFastValue,
              options: [{ value: 'off', name: 'Standard' }, { value: 'fast', name: 'Fast' }]
            }
          ]
        };
      },
      async *runTurn() { yield { type: 'done', stopReason: 'end_turn' }; },
      async cancel() { return undefined; },
      async close() { return undefined; }
    };
    const sessionStore = {
      async load(key: string) { return savedRecords.get(key); },
      async save(record: any) { savedRecords.set(record.acpxRecordId ?? 'ses_fast', record); }
    };

    const adapter = new AcpxAdapter(
      {
        id: 'codex',
        name: 'Codex',
        command: 'node',
        args: ['codex-acp'],
        protocol: 'acp',
        model: 'gpt-5.4',
        env: {},
        permissionMode: 'full-trust',
        timeout: 600,
        capabilities: { pause: false, resume: true },
        builtin: true
      },
      {
        sessionKey: 'ses_fast',
        onEvent: () => undefined,
        onExit: () => undefined
      }
    );
    (adapter as any).runtime = fakeAcpxRuntime;
    (adapter as any).sessionStore = sessionStore;

    await adapter.start();
    expect(await adapter.getFastModeStatus()).toEqual({ supported: true, enabled: false });
    await adapter.setFastMode(true);
    expect(setConfigCalls).toContainEqual({ key: 'fast-mode', value: 'fast' });
    expect(await adapter.getFastModeStatus()).toEqual({ supported: true, enabled: true });

    // 模拟重连：新实例携带持久化的 fastMode: true，启动后自动将 fast-mode 重放为 fast
    currentFastValue = 'off';
    const reconnected = new AcpxAdapter(
      {
        id: 'codex',
        name: 'Codex',
        command: 'node',
        args: ['codex-acp'],
        protocol: 'acp',
        model: 'gpt-5.4',
        fastMode: true,
        env: {},
        permissionMode: 'full-trust',
        timeout: 600,
        capabilities: { pause: false, resume: true },
        builtin: true
      },
      {
        sessionKey: 'ses_fast',
        onEvent: () => undefined,
        onExit: () => undefined
      }
    );
    (reconnected as any).runtime = fakeAcpxRuntime;
    (reconnected as any).sessionStore = sessionStore;
    await reconnected.start();
    expect(currentFastValue).toBe('fast');
    expect(await reconnected.getFastModeStatus()).toEqual({ supported: true, enabled: true });
  });

  it('persists fastMode in AgentRuntime + SQLite, rejects non-Codex cleanly, and exposes HTTP endpoints', async () => {
    const repos = createRepositories(':memory:');
    cleanups.push(() => repos.close());
    await repos.agents.save({
      id: 'codex',
      name: 'Codex',
      command: 'codex',
      args: [],
      protocol: 'acp',
      model: 'gpt-5.4',
      env: {},
      permissionMode: 'full-trust',
      timeout: 600,
      capabilities: { pause: false, resume: true },
      builtin: true
    });
    await repos.agents.save({
      id: 'claude',
      name: 'Claude',
      command: 'claude',
      args: [],
      protocol: 'acp',
      model: 'claude-sonnet-4-5',
      env: {},
      permissionMode: 'full-trust',
      timeout: 600,
      capabilities: { pause: false, resume: true },
      builtin: true
    });

    const driverFastStates = new Map<string, boolean>();
    const hydratedAgents: Array<{ sessionId: string; fastMode?: boolean }> = [];
    const runtime = new AgentDockRuntime(repos, {
      probe: () => ({ available: true, protocol: 'acp' }),
      driverFactory: (agent, _protocol, _onEvent, _onExit, sessionId): AgentDriver => {
        hydratedAgents.push({ sessionId, fastMode: agent.fastMode });
        if (typeof agent.fastMode === 'boolean') driverFastStates.set(sessionId, agent.fastMode);
        return {
          async start() { return undefined; },
          async send() { return undefined; },
          async interrupt() { return undefined; },
          async resume() { return undefined; },
          async stop() { return undefined; },
          async setFastMode(enabled: boolean) {
            if (agent.id !== 'codex') throw new Error(`当前 Agent（${agent.id}）不支持 Codex fast 模式。`);
            driverFastStates.set(sessionId, enabled);
          },
          async getFastModeStatus() {
            if (agent.id !== 'codex') return { supported: false, enabled: false, reason: `当前 Agent（${agent.id}）不支持 Codex fast 模式。` };
            return { supported: true, enabled: Boolean(driverFastStates.get(sessionId)) };
          }
        };
      }
    });
    cleanups.push(() => runtime.shutdown());

    const codexSession = await runtime.start({ agentId: 'codex', cwd: '/tmp' });
    const claudeSession = await runtime.start({ agentId: 'claude', cwd: '/tmp' });

    const app = await buildApp(runtime);
    cleanups.push(() => app.close());

    // Codex 会话通过 HTTP API 启用 fastMode 并落库
    const patchOk = await app.inject({
      method: 'PATCH',
      url: `/api/sessions/${codexSession.id}/config`,
      payload: { fastMode: true }
    });
    expect(patchOk.statusCode).toBe(200);
    expect(patchOk.json().fastMode).toBe(true);
    expect((await repos.sessions.get(codexSession.id))?.fastMode).toBe(true);

    const statusOk = await app.inject({
      method: 'GET',
      url: `/api/sessions/${codexSession.id}/fast-mode?probe=1`
    });
    expect(statusOk.statusCode).toBe(200);
    expect(statusOk.json()).toMatchObject({ supported: true, enabled: true, agentId: 'codex' });

    // 非 Codex 会话返回 422 诚实不支持原因
    const patchDenied = await app.inject({
      method: 'PATCH',
      url: `/api/sessions/${claudeSession.id}/config`,
      payload: { fastMode: true }
    });
    expect(patchDenied.statusCode).toBe(422);
    expect(patchDenied.json().error.code).toBe('FAST_MODE_UNSUPPORTED');
  });

  it('intercepts /fast in Lark Bot before pre-inject prompt wrapping and handles on/off/status/follow-up/unsupported cleanly', async () => {
    const dispatches: Array<{ id: string; prompt: string; agentPrompt?: string }> = [];
    const fastState = new Map<string, boolean>();
    const sessions = new Map<string, any>();
    let seq = 0;

    const runtime: LarkRuntime = {
      async start(input) {
        seq += 1;
        const session = {
          id: `ses_${seq}`,
          agentId: input.agentId,
          cwd: input.cwd ?? '/tmp',
          model: input.model,
          state: 'idle',
          source: input.source,
          sourceId: input.sourceId,
          runId: `run_${seq}`,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        };
        sessions.set(session.id, session);
        return session;
      },
      async getSession(id) { return sessions.get(id); },
      async listSessions() { return [...sessions.values()]; },
      async send() { return undefined; },
      async dispatch(id, prompt, _mode, agentPrompt) {
        dispatches.push({ id, prompt, agentPrompt });
        return { id: `task_${dispatches.length}`, status: 'running' };
      },
      async interrupt() { return undefined; },
      subscribe() { return () => undefined; },
      async setFastMode(id, enabled) {
        const s = sessions.get(id);
        if (s.agentId !== 'codex') throw new Error(`当前会话 Agent（${s.agentId}）不是 Codex，不支持 Codex fast 模式。`);
        fastState.set(id, enabled);
        s.fastMode = enabled;
        return s;
      },
      async getFastModeStatus(id) {
        const s = sessions.get(id);
        if (s.agentId !== 'codex') {
          return { supported: false, enabled: false, agentId: s.agentId, reason: `当前会话 Agent（${s.agentId}）不是 Codex，不支持 Codex fast 模式。` };
        }
        return { supported: true, enabled: Boolean(fastState.get(id)), agentId: s.agentId, model: s.model };
      }
    };

    const reply = vi.fn(async () => ({ messageId: 'om_card_fast', chatId: 'oc_group' }));
    const service = {
      reply,
      send: vi.fn(async () => ({ messageId: 'om_send', chatId: 'oc_group' })),
      update: vi.fn(async () => ({ messageId: 'om_card_fast', chatId: 'oc_group' })),
      addReaction: vi.fn(async () => ({ messageId: 'om_1', reactionId: 'r1', emojiType: 'OK' })),
      deleteReaction: vi.fn(async () => undefined),
      getUserName: vi.fn(async () => '张三'),
      getChat: vi.fn(async () => ({ chatId: 'oc_group', name: '研发群', userCount: 5 })),
      listChats: vi.fn(async () => ({ items: [], hasMore: false }))
    } as any;

    const botConfig = makeBotConfig();
    const coordinator = new LarkMessageCoordinator(runtime, service, noopLog, () => 0, 'ou_bot');

    // 1. 即使配置了 preInjectPrompt，`/fast on` 也会在上下文注入前拦截并直接生效，绝不当普通文本 dispatch
    await coordinator.handle({
      messageId: 'om_fast_on',
      chatId: 'oc_group',
      chatType: 'group',
      messageType: 'text',
      content: JSON.stringify({ text: '@_user_1 /fast on' }),
      senderOpenId: 'ou_user',
      senderType: 'user',
      mentions: [{ key: '@_user_1', name: 'Codex 助手', openId: 'ou_bot' }]
    }, botConfig);
    await vi.waitFor(() => expect(reply).toHaveBeenCalledTimes(1));
    expect(dispatches).toHaveLength(0);
    expect(fastState.get('ses_1')).toBe(true);
    expect((reply.mock.calls[0] as any)[0].markdown).toContain('Codex fast 模式已开启');

    // 2. `/fast status` 查询状态不触发模型
    await coordinator.handle({
      messageId: 'om_fast_status',
      chatId: 'oc_group',
      chatType: 'group',
      messageType: 'text',
      content: JSON.stringify({ text: '@_user_1 /fast status' }),
      senderOpenId: 'ou_user',
      senderType: 'user',
      mentions: [{ key: '@_user_1', name: 'Codex 助手', openId: 'ou_bot' }]
    }, botConfig);
    await vi.waitFor(() => expect(reply).toHaveBeenCalledTimes(2));
    expect(dispatches).toHaveLength(0);
    expect((reply.mock.calls[1] as any)[0].markdown).toContain('已开启');

    // 3. `/fast on <task>` 先确保开启再仅派发剥离命令后的正文（保留预注入 Prompt）
    await coordinator.handle({
      messageId: 'om_fast_followup',
      chatId: 'oc_group',
      chatType: 'group',
      messageType: 'text',
      content: JSON.stringify({ text: '@_user_1 /fast on 帮我检查最新构建' }),
      senderOpenId: 'ou_user',
      senderType: 'user',
      mentions: [{ key: '@_user_1', name: 'Codex 助手', openId: 'ou_bot' }]
    }, botConfig);
    await vi.waitFor(() => expect(dispatches).toHaveLength(1));
    expect(dispatches[0].prompt).toBe('张三: 帮我检查最新构建');
    expect(dispatches[0].agentPrompt).toContain('[AgentDock 预注入 Prompt]');
    expect(dispatches[0].agentPrompt).not.toContain('/fast');

    // 4. 非 Codex 机器人发送 `/fast on` 时，诚实反馈不支持原因，绝不误发给模型
    const claudeBot = makeBotConfig({ appId: 'cli_claude_bot', defaultAgentId: 'claude', defaultModel: 'claude-sonnet-4-5' });
    await coordinator.handle({
      messageId: 'om_fast_claude',
      chatId: 'oc_claude',
      chatType: 'group',
      messageType: 'text',
      content: JSON.stringify({ text: '@_user_1 /fast on' }),
      senderOpenId: 'ou_user',
      senderType: 'user',
      mentions: [{ key: '@_user_1', name: 'Claude', openId: 'ou_bot' }]
    }, claudeBot);
    await vi.waitFor(() => expect(reply.mock.calls.some((call: any) => String(call[0]?.markdown ?? '').includes('不是 Codex'))).toBe(true));
    expect(dispatches).toHaveLength(1);
  });

  it('intercepts /ai /fast commands in LarkAvatarService before buildAgentPrompt context wrapping', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agentdock-fast-avatar-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const dbPath = join(dir, 'avatar.db');
    const store = new LarkAvatarStore(dbPath);
    cleanups.push(() => store.close());

    const dispatched: Array<{ prompt: string; agentPrompt?: string }> = [];
    const fastState = new Map<string, boolean>();
    const sessions = new Map<string, any>();
    const runtime: LarkAvatarRuntime = {
      async getSession(id) { return sessions.get(id); },
      async listSessions() { return [...sessions.values()]; },
      async start(input) {
        const s = { id: `av_${sessions.size + 1}`, agentId: input.agentId, model: input.model, source: input.source, sourceId: input.sourceId, state: 'idle' };
        sessions.set(s.id, s);
        return s;
      },
      async dispatch(_id, prompt, _mode, agentPrompt) {
        dispatched.push({ prompt, agentPrompt });
        return { id: `t_${dispatched.length}`, status: 'completed' };
      },
      async setFastMode(id, enabled) {
        const s = sessions.get(id);
        fastState.set(id, enabled);
        s.fastMode = enabled;
        return s;
      },
      async getFastModeStatus(id) {
        const s = sessions.get(id);
        return { supported: true, enabled: Boolean(fastState.get(id)), agentId: s.agentId, model: s.model };
      }
    };

    const sentTexts: string[] = [];
    let handlers: any;
    const fakeClient: LarkProtocolClientLike = {
      connect: vi.fn(async () => undefined),
      stop: vi.fn(),
      sendText: vi.fn(async (input: { text: string }) => {
        sentTexts.push(input.text);
        return { messageId: `out_${sentTexts.length}` };
      }),
      lookup: vi.fn(async () => ({ chats: new Map(), chatters: new Map() })),
      history: vi.fn(async () => [])
    } as any;

    const avatar = new LarkAvatarService({
      databaseUrl: dbPath,
      runtime,
      store,
      agentId: 'codex',
      workspace: '/tmp',
      clientFactory: () => fakeClient
    });
    cleanups.push(() => avatar.close());
    await avatar.saveConfig({
      agentId: 'codex',
      model: 'gpt-5.4',
      triggerPrefix: '/ai',
      listening: true,
      replyForwardMode: 'all',
      replySignature: ''
    });

    // 注入运行态 credentials & client，直接驱动私聊触发路径验证 `/ai /fast`
    (avatar as any).credentials = { userId: 'u_me', cookie: 'session=ok', region: 'feishu' };
    (avatar as any).client = fakeClient;
    handlers = avatar;

    const makeIncoming = (id: string, content: string): LarkIncomingMessage => ({
      messageId: id,
      type: 4,
      fromId: 'u_me',
      chatId: 'chat_1',
      chatType: 1,
      createTime: 1_767_225_600,
      content,
      rootId: '',
      parentId: '',
      threadId: '',
      position: 1,
      cid: '',
      atUserIds: [],
      atMe: false,
      raw: {}
    });

    await (handlers as any).handleIncomingMessage(makeIncoming('m_ai_fast_on', '/ai /fast on'));
    await vi.waitFor(() => expect(sentTexts.length).toBe(1));
    expect(dispatched).toHaveLength(0);
    expect(fastState.get('av_1')).toBe(true);
    expect(sentTexts[0]).toContain('Codex fast 模式已开启');
    expect(sentTexts[0]).toContain('/ai /fast off');

    await (handlers as any).handleIncomingMessage(makeIncoming('m_ai_fast_status', '/ai /fast status'));
    await vi.waitFor(() => expect(sentTexts.length).toBe(2));
    expect(dispatched).toHaveLength(0);
    expect(sentTexts[1]).toContain('已开启');
  });
});
