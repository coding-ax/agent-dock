import { afterEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRepositories } from '@agent-dock/agent-dock-storage';
import {
  now,
  type AgentEvent,
  type ChannelMapping,
  type RepositoryBundle,
  type Session,
  type TaskRecord
} from '@agent-dock/agent-dock-shared';
import { AssistantService } from '../assistant/service.js';
import { saveLarkConfig, type StoredLarkConfig } from './config.js';
import {
  healRetiredMainHandoverBindings,
  LARK_SESSION_TURN_SYNC_CHANNEL,
  larkHandoverChannel,
  migrateHandoverBindingsForSession,
  parseHandoverMappingExtra,
  resolveInboundHandoverSession,
  resolveLineageActiveMainSession
} from './handover-binding.js';
import {
  DEFAULT_POST_CALLBACK_CARD_PATCH_DELAY_MS,
  LarkMessageCoordinator,
  type LarkMessageEvent
} from './listener.js';
import { LarkTurnSyncService } from './turn-sync.js';
import { LarkTurnTracker } from './turn-tracker.js';
import { registerLarkRoutes } from './routes.js';
import { LarkAgentToolCapabilityRegistry } from './agent-tools.js';
import { deliverLarkNotification } from '../notifications/delivery.js';
import type { HandoverCatLike } from './kitten-handover.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

function createIntegratedRuntime(repos: RepositoryBundle) {
  const tasks = new Map<string, TaskRecord[]>();
  const statusListeners: Array<(event: { sessionId: string; state: Session['state']; error?: string }) => void> = [];
  const sessionSubscribers = new Map<string, Set<(event: AgentEvent) => void>>();
  let sessionCounter = 0;
  let taskCounter = 0;

  const listTasks = (id: string) => {
    if (!tasks.has(id)) tasks.set(id, []);
    return tasks.get(id)!;
  };

  const emitEvent = (sessionId: string, event: AgentEvent) => {
    for (const listener of sessionSubscribers.get(sessionId) ?? []) listener(event);
  };

  const runtime = {
    tasks,
    listTasks,
    onStatus: (listener: (event: { sessionId: string; state: Session['state']; error?: string }) => void) => {
      statusListeners.push(listener);
      return () => {
        const idx = statusListeners.indexOf(listener);
        if (idx >= 0) statusListeners.splice(idx, 1);
      };
    },
    start: vi.fn(async (input: {
      agentId: string;
      cwd?: string;
      model?: string;
      reasoningEffort?: string;
      source?: string;
      sourceId?: string;
      systemPrompt?: string;
      permissionMode?: Session['permissionMode'];
    }) => {
      sessionCounter += 1;
      const prefix = input.source === 'assistant-main'
        ? 'ses_main'
        : input.source === 'side-chat'
          ? 'ses_btw'
          : input.source === 'lark'
            ? 'ses_lark'
            : 'ses_web';
      const session: Session = {
        id: `${prefix}_${sessionCounter}`,
        agentId: input.agentId,
        state: 'idle',
        cwd: input.cwd ?? '/work/dock',
        runId: `run_${sessionCounter}`,
        permissionMode: input.permissionMode ?? 'full-trust',
        ...(input.model ? { model: input.model } : {}),
        ...(input.reasoningEffort ? { reasoningEffort: input.reasoningEffort } : {}),
        ...(input.source ? { source: input.source } : {}),
        ...(input.sourceId ? { sourceId: input.sourceId } : {}),
        ...(input.systemPrompt ? { systemPrompt: input.systemPrompt } : {}),
        createdAt: now(),
        updatedAt: now()
      };
      await repos.sessions.save(session);
      return session;
    }),
    getSession: vi.fn(async (id: string) => repos.sessions.get(id)),
    listSessions: vi.fn(async () => repos.sessions.list()),
    getTasks: vi.fn(async (id: string) => [...listTasks(id)]),
    getEvents: vi.fn(async () => [] as AgentEvent[]),
    getRecentEvents: vi.fn(async () => [] as AgentEvent[]),
    subscribe: vi.fn((sessionId: string, listener: (event: AgentEvent) => void) => {
      const bucket = sessionSubscribers.get(sessionId) ?? new Set();
      bucket.add(listener);
      sessionSubscribers.set(sessionId, bucket);
      return () => {
        bucket.delete(listener);
      };
    }),
    setPermissionMode: vi.fn(async (id: string, mode: Session['permissionMode']) => {
      const session = (await repos.sessions.get(id))!;
      session.permissionMode = mode;
      await repos.sessions.save(session);
      return session;
    }),
    send: vi.fn(async (id: string, prompt: string, agentPrompt?: string) => {
      const stamp = now();
      emitEvent(id, { id: `evt_${++taskCounter}`, sessionId: id, sequence: taskCounter, type: 'text', timestamp: stamp, data: { role: 'assistant', text: `ok:${id}` } });
      emitEvent(id, { id: `evt_${++taskCounter}`, sessionId: id, sequence: taskCounter, type: 'completed', timestamp: stamp, data: {} });
      return { id, prompt, agentPrompt };
    }),
    dispatch: vi.fn(async (id: string, prompt: string, _mode: string = 'queue', agentPrompt: string = prompt, _risk?: unknown, origin?: string) => {
      taskCounter += 1;
      const taskId = `rt_${taskCounter}`;
      const stamp = now();
      const task: TaskRecord = {
        id: taskId,
        sessionId: id,
        prompt,
        sentPrompt: agentPrompt,
        status: 'completed',
        finalText: `handled by ${id}`,
        ...(origin ? { origin } : {}),
        createdAt: stamp,
        updatedAt: stamp
      };
      listTasks(id).push(task);
      queueMicrotask(() => {
        emitEvent(id, { id: `evt_run_${taskId}`, sessionId: id, sequence: taskCounter * 10, type: 'task', timestamp: stamp, data: { task: { ...task, status: 'running' } } });
        emitEvent(id, { id: `evt_txt_${taskId}`, sessionId: id, sequence: taskCounter * 10 + 1, type: 'text', timestamp: stamp, data: { role: 'assistant', text: `handled by ${id}` } });
        emitEvent(id, { id: `evt_done_${taskId}`, sessionId: id, sequence: taskCounter * 10 + 2, type: 'task', timestamp: stamp, data: { task: { ...task, status: 'completed' } } });
      });
      return { id: taskId, status: 'running' };
    }),
    interrupt: vi.fn(async () => undefined),
    stop: vi.fn(async (id: string) => {
      const session = await repos.sessions.get(id);
      if (session) {
        session.state = 'stopped';
        await repos.sessions.save(session);
      }
    }),
    archive: vi.fn(async (id: string) => {
      const session = await repos.sessions.get(id);
      if (!session) throw new Error(`会话不存在：${id}`);
      session.state = 'stopped';
      session.archivedAt = now();
      await repos.sessions.save(session);
      return session;
    }),
    restart: vi.fn(async (id: string) => {
      const session = await repos.sessions.get(id);
      if (!session) throw new Error(`会话不存在：${id}`);
      session.state = 'idle';
      await repos.sessions.save(session);
      return session;
    })
  };
  return runtime;
}

function makeBotConfig(overrides: Partial<StoredLarkConfig> = {}): StoredLarkConfig {
  return {
    appId: 'cli_bot_main',
    appSecret: 'sec_test_only',
    name: 'GitHub 大管家',
    defaultAgentId: 'codex',
    workspace: '/work/fallback',
    listening: true,
    groupToolsEnabled: true,
    groupToolsAllowSend: true,
    groupSessionScope: 'chat',
    pushIntervalMs: 50,
    hideTraceOnComplete: false,
    quietReply: false,
    allowedUsers: [],
    allowedEmails: [],
    allowedBots: [],
    peerBotsAllowed: true,
    highRiskAllowedUsers: [],
    highRiskAllowedEmails: [],
    highRiskPattern: 'rm -rf',
    gateEnabled: false,
    softGateEnabled: false,
    hardGateEnabled: false,
    hookTrustConfirmed: false,
    preInjectPrompt: '',
    turnSync: {
      enabled: true,
      sources: { supervision: true, web: true, schedule: true, maintenance: false },
      filterSilentSchedule: true
    },
    ...overrides
  };
}

function makeCardService(userCountByChat: Record<string, number> = { oc_kitten: 1 }) {
  let seq = 0;
  return {
    addReaction: vi.fn(async () => ({ reactionId: `rx_${++seq}` })),
    deleteReaction: vi.fn(async () => undefined),
    send: vi.fn(async (input: { chatId?: string }) => ({ messageId: `om_card_${++seq}`, chatId: input.chatId ?? 'oc_kitten' })),
    reply: vi.fn(async () => ({ messageId: `om_reply_${++seq}`, chatId: 'oc_kitten' })),
    update: vi.fn(async (input: { messageId: string }) => ({ messageId: input.messageId })),
    sendText: vi.fn(async () => ({ messageId: `om_txt_${++seq}` })),
    replyText: vi.fn(async () => ({ messageId: `om_rtxt_${++seq}` })),
    getChat: vi.fn(async (chatId: string) => ({
      chatId,
      name: chatId === 'oc_kitten' ? '小A同学 · AgentDock' : '普通讨论群',
      userCount: userCountByChat[chatId] ?? 3
    })),
    listChats: vi.fn(async () => ({ items: [{ chatId: 'oc_kitten', name: '小A同学 · AgentDock' }], hasMore: false })),
    getUserName: vi.fn(async () => '暮雪离歌')
  };
}

function makeGroupMessage(overrides: Partial<LarkMessageEvent> & { messageId: string; chatId: string; text: string }): LarkMessageEvent {
  const { text, ...rest } = overrides;
  return {
    chatType: 'group',
    messageType: 'text',
    content: JSON.stringify({ text }),
    senderOpenId: 'ou_owner',
    senderType: 'user',
    mentions: [{ key: '@_user_1', name: 'GitHub 大管家', openId: 'ou_bot' }],
    ...rest
  };
}

async function seedBot(repos: RepositoryBundle, botConfig: StoredLarkConfig) {
  if (botConfig.defaultAgentId) {
    await repos.agents.save({
      id: botConfig.defaultAgentId,
      name: botConfig.defaultAgentId,
      command: 'echo',
      args: [],
      cwd: botConfig.workspace ?? '/work/fallback'
    });
  }
  await saveLarkConfig(repos.config, repos.agents, {
    stage: 'lark',
    appId: botConfig.appId,
    appSecret: botConfig.appSecret,
    name: botConfig.name,
    listening: true,
    turnSync: botConfig.turnSync
  });
  if (botConfig.defaultAgentId) {
    await saveLarkConfig(repos.config, repos.agents, {
      stage: 'agent',
      originalAppId: botConfig.appId,
      defaultAgentId: botConfig.defaultAgentId,
      ...(botConfig.workspace ? { workspace: botConfig.workspace } : {}),
      groupSessionScope: botConfig.groupSessionScope
    });
  }
}

async function seedHandoverMapping(
  repos: RepositoryBundle,
  input: { appId: string; chatId: string; sessionId: string; name?: string; turnSync?: StoredLarkConfig['turnSync'] }
) {
  const channel = larkHandoverChannel(input.appId);
  await repos.channelMappings.save({
    id: `${channel}:${input.chatId}`,
    channel,
    externalId: input.chatId,
    sessionId: input.sessionId,
    extra: JSON.stringify({
      appId: input.appId,
      chatId: input.chatId,
      sessionId: input.sessionId,
      ...(input.name ? { name: input.name } : {}),
      ...(input.turnSync ? { turnSync: input.turnSync } : {})
    }),
    createdAt: now()
  });
}

describe('main-session handoff Lark handover-group migration & self-healing', () => {
  it('migrates channel_mappings + in-memory cache on handoff and keeps @mention, solo-user mentionless, and /btw routed to successor', async () => {
    const repos = createRepositories(':memory:');
    cleanups.push(() => repos.close());
    const botConfig = makeBotConfig();
    await seedBot(repos, botConfig);

    const runtime = createIntegratedRuntime(repos);
    const capabilities = new LarkAgentToolCapabilityRegistry(repos.sessions, 'http://127.0.0.1:4310', 'secret');
    let coordinator!: LarkMessageCoordinator;

    const assistant = new AssistantService({
      databaseUrl: ':memory:',
      runtime: runtime as never,
      repos,
      notify: vi.fn(async () => true),
      onHandoverBindingsChanged: change => {
        for (const oldId of change.fromSessionIds) capabilities.evictSession(oldId);
        coordinator.rebindHandoverSession(change);
      }
    });
    cleanups.push(() => assistant.close());
    capabilities.useHandoverLookup(async sessionId => {
      const mapping = (await repos.channelMappings.list(larkHandoverChannel(botConfig.appId))).find(item => item.sessionId === sessionId);
      return mapping ? { appId: botConfig.appId, chatId: mapping.externalId } : undefined;
    });

    await assistant.initialize();
    const gen1 = await assistant.createMainSession({ agentId: 'antigravity', cwd: '/work/dock', name: '小A同学' });
    const customTurnSync = {
      enabled: true,
      sources: { supervision: true, web: true, schedule: false, maintenance: true },
      filterSilentSchedule: false
    };
    await seedHandoverMapping(repos, {
      appId: botConfig.appId,
      chatId: 'oc_kitten',
      sessionId: gen1.id,
      name: '小A同学 · AgentDock',
      turnSync: customTurnSync
    });

    const cardService = makeCardService({ oc_kitten: 1 });
    coordinator = new LarkMessageCoordinator(
      runtime as never,
      cardService as never,
      { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      () => 0,
      'ou_bot',
      undefined,
      repos.channelMappings,
      repos.config,
      undefined,
      undefined,
      undefined,
      undefined,
      DEFAULT_POST_CALLBACK_CARD_PATCH_DELAY_MS,
      () => assistant.lifecycle.lineage()
    );
    cleanups.push(() => coordinator.stop());

    // 交接前：@机器人 与 单人群免 @ 均命中第 1 代主会话（同时把 gen1 写入内存缓存 groups）
    await coordinator.handle(makeGroupMessage({ messageId: 'om_pre_at', chatId: 'oc_kitten', text: '@_user_1 看看今天状态' }), botConfig);
    await vi.waitFor(() => expect(runtime.dispatch.mock.calls.filter(c => c[0] === gen1.id)).toHaveLength(1));

    await coordinator.handle(makeGroupMessage({ messageId: 'om_pre_solo', chatId: 'oc_kitten', text: '免at追问一下', mentions: [] }), botConfig);
    await vi.waitFor(() => expect(runtime.dispatch.mock.calls.filter(c => c[0] === gen1.id)).toHaveLength(2));
    expect(runtime.start).toHaveBeenCalledTimes(1); // 只有建主会话那 1 次，绝没建普通群会话

    // 签发第 1 代群工具能力（验证交接后会被逐出，且第 2 代可正常签发）
    const gen1Cap = await capabilities.issueFor(gen1.id);
    expect(gen1Cap.agentdock_group_tools_token).toBeTruthy();

    // 发起并完成第 1 代 → 第 2 代主会话交接
    const proposal = await assistant.lifecycle.proposeHandoff({ trigger: 'user', reason: '换代验证' });
    await assistant.lifecycle.confirmHandoff(proposal.id, { name: '小A同学' });
    await assistant.lifecycle.settle();

    const gen2Id = assistant.mainSessionId!;
    expect(gen2Id).not.toBe(gen1.id);
    expect((await repos.sessions.get(gen1.id))?.archivedAt).toBeTruthy();

    // 持久化映射已原子迁移到第 2 代，且保留群名与单群 turnSync 覆写
    const migrated = await repos.channelMappings.get(larkHandoverChannel(botConfig.appId), 'oc_kitten');
    expect(migrated?.sessionId).toBe(gen2Id);
    expect(parseHandoverMappingExtra(migrated?.extra)).toMatchObject({
      appId: botConfig.appId,
      chatId: 'oc_kitten',
      sessionId: gen2Id,
      name: '小A同学 · AgentDock',
      turnSync: customTurnSync
    });
    const handoffView = assistant.lifecycle.getHandoff(proposal.id);
    expect(handoffView.transfers).toContainEqual(expect.objectContaining({
      kind: 'lark_handover',
      itemId: `${larkHandoverChannel(botConfig.appId)}:oc_kitten`,
      title: '小A同学 · AgentDock',
      status: 'transferred'
    }));

    // 群工具能力：第 1 代旧 token 失效，第 2 代可直接签发
    await expect(capabilities.resolve(gen1Cap.agentdock_group_tools_token)).rejects.toMatchObject({ code: 'GROUP_TOOL_UNAUTHORIZED' });
    const gen2Cap = await capabilities.issueFor(gen2Id);
    expect(gen2Cap.agentdock_group_tools_token).toBeTruthy();

    const startCountAfterHandoff = runtime.start.mock.calls.length;

    // 交接后：不重启 coordinator，@机器人消息直接路由到第 2 代主会话（不退化成 codex 普通群！）
    await coordinator.handle(makeGroupMessage({ messageId: 'om_post_at', chatId: 'oc_kitten', text: '@_user_1 把标签会话 icon 换成小猫' }), botConfig);
    await vi.waitFor(() => {
      const gen2UserCalls = runtime.dispatch.mock.calls.filter(c => c[0] === gen2Id && c[5] !== 'handoff');
      expect(gen2UserCalls).toHaveLength(1);
    });
    const firstGen2AgentPrompt = runtime.dispatch.mock.calls.find(c => c[0] === gen2Id && c[5] !== 'handoff')?.[3] as string;
    expect(firstGen2AgentPrompt).toContain('当前群聊：小A同学 · AgentDock');

    // 交接后：单人群免 @ 消息同样直接路由到第 2 代主会话
    await coordinator.handle(makeGroupMessage({ messageId: 'om_post_solo', chatId: 'oc_kitten', text: '再顺便查下构建', mentions: [] }), botConfig);
    await vi.waitFor(() => {
      const gen2UserCalls = runtime.dispatch.mock.calls.filter(c => c[0] === gen2Id && c[5] !== 'handoff');
      expect(gen2UserCalls).toHaveLength(2);
    });
    // 绝没有因为退化而新建普通 source='lark' 会话
    expect(runtime.start).toHaveBeenCalledTimes(startCountAfterHandoff);
    expect((await repos.sessions.list()).filter(s => s.source === 'lark')).toHaveLength(0);

    // 交接后：托管群内触发 /btw 侧边对话，父会话正确指向第 2 代主会话
    await coordinator.handle(makeGroupMessage({ messageId: 'om_post_btw', chatId: 'oc_kitten', text: '@_user_1 /btw 顺便看下这个配置' }), botConfig);
    await vi.waitFor(() => {
      const sideCall = runtime.start.mock.calls.find(c => c[0]?.source === 'side-chat');
      expect(sideCall?.[0]).toMatchObject({ source: 'side-chat', sourceId: gen2Id, agentId: 'antigravity' });
    });
  });

  it('preserves handover binding, custom turnSync overrides, HTTP APIs, turn sync, and notifications across consecutive Gen 1 -> Gen 2 -> Gen 3 -> Gen 4 handoffs', async () => {
    const repos = createRepositories(':memory:');
    cleanups.push(() => repos.close());
    const botConfig = makeBotConfig();
    await seedBot(repos, botConfig);

    const runtime = createIntegratedRuntime(repos);
    let cacheSync: ((change: { fromSessionIds: readonly string[]; toSessionId: string; chatIds?: readonly string[] }) => void) | undefined;
    const assistant = new AssistantService({
      databaseUrl: ':memory:',
      runtime: runtime as never,
      repos,
      notify: vi.fn(async () => true),
      onHandoverBindingsChanged: change => cacheSync?.(change)
    });
    cleanups.push(() => assistant.close());
    await assistant.initialize();

    const gen1 = await assistant.createMainSession({ agentId: 'antigravity', cwd: '/work/dock', name: '小A同学' });
    const app = Fastify();
    cleanups.push(() => app.close());

    let larkChatCounter = 0;
    const fetcher = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/auth/v3/tenant_access_token/internal')) {
        return new Response(JSON.stringify({ code: 0, tenant_access_token: 'tok', expire: 7200 }));
      }
      if (url.includes('/im/v1/chats')) {
        larkChatCounter += 1;
        return new Response(JSON.stringify({ code: 0, data: { chat_id: `oc_multi_${larkChatCounter}` } }));
      }
      if (url.includes('/im/v1/messages')) {
        return new Response(JSON.stringify({ code: 0, data: { message_id: 'om_ntf_1' } }));
      }
      return new Response(JSON.stringify({ code: 0, data: {} }));
    }) as unknown as typeof globalThis.fetch;

    await registerLarkRoutes(app, {
      config: repos.config,
      cardMappings: repos.channelMappings,
      runtime: runtime as never,
      assistant,
      listeningDisabled: true,
      fetcher,
      onHandoverCacheSyncReady: sync => { cacheSync = sync; }
    });

    // Gen 1 建托管群并写入自定义 turnSync 覆写（开 maintenance、关 schedule）
    const createRes = await app.inject({
      method: 'POST',
      url: `/api/sessions/${gen1.id}/handover`,
      payload: {
        appId: botConfig.appId,
        name: '小A同学 · AgentDock',
        syncBotProfile: false,
        turnSync: { enabled: true, sources: { supervision: true, web: true, schedule: false, maintenance: true }, filterSilentSchedule: false }
      }
    });
    expect(createRes.statusCode).toBe(200);
    const chatId = createRes.json().chatId as string;

    const handoffOnce = async (nextName = '小A同学') => {
      const prop = await assistant.lifecycle.proposeHandoff({ trigger: 'user' });
      await assistant.lifecycle.confirmHandoff(prop.id, { name: nextName });
      await assistant.lifecycle.settle();
      return assistant.mainSessionId!;
    };

    // Gen 1 -> Gen 2
    const gen2Id = await handoffOnce();
    const getGen2 = await app.inject({ method: 'GET', url: `/api/sessions/${gen2Id}/handover` });
    expect(getGen2.statusCode).toBe(200);
    expect(getGen2.json().handover).toMatchObject({
      chatId,
      name: '小A同学 · AgentDock',
      effectiveTurnSync: {
        enabled: true,
        sources: { supervision: true, web: true, schedule: false, maintenance: true },
        filterSilentSchedule: false
      }
    });
    // 禁止对已继承托管群的新一代主会话重复建第二群
    const dupGen2 = await app.inject({
      method: 'POST',
      url: `/api/sessions/${gen2Id}/handover`,
      payload: { appId: botConfig.appId, syncBotProfile: false }
    });
    expect(dupGen2.statusCode).toBe(409);

    // 在 Gen 2 调整单群同步覆写（开 schedule、关 maintenance）
    const patchGen2 = await app.inject({
      method: 'PATCH',
      url: `/api/sessions/${gen2Id}/handover`,
      payload: { turnSync: { sources: { schedule: true, maintenance: false } } }
    });
    expect(patchGen2.statusCode).toBe(200);

    // 连续换代：Gen 2 -> Gen 3 -> Gen 4
    const gen3Id = await handoffOnce();
    const gen4Id = await handoffOnce();

    // 验证 channel_mappings 精确落在 Gen 4，且保留 Gen 2 修改过的单群 turnSync 覆写
    const mapping = await repos.channelMappings.get(larkHandoverChannel(botConfig.appId), chatId);
    expect(mapping?.sessionId).toBe(gen4Id);
    expect(parseHandoverMappingExtra(mapping?.extra)).toMatchObject({
      sessionId: gen4Id,
      name: '小A同学 · AgentDock',
      turnSync: {
        enabled: true,
        sources: { supervision: true, web: true, schedule: true, maintenance: false },
        filterSilentSchedule: false
      }
    });

    // 已退休的 Gen 1/2/3 不再误显示活跃托管群，Gen 4 精确展示
    expect((await app.inject({ method: 'GET', url: `/api/sessions/${gen3Id}/handover` })).json().handover).toBeNull();
    expect((await app.inject({ method: 'GET', url: `/api/sessions/${gen4Id}/handover` })).json().handover).toMatchObject({
      chatId,
      effectiveTurnSync: {
        enabled: true,
        sources: { supervision: true, web: true, schedule: true, maintenance: false },
        filterSilentSchedule: false
      }
    });

    // 验证 LarkTurnSyncService 在 Gen 4 按继承覆写同步（schedule 同步、maintenance 跳过）
    const syncCardService = makeCardService({ [chatId]: 1 });
    const turnSync = new LarkTurnSyncService({
      runtime: {
        getSession: id => runtime.getSession(id),
        getTasks: id => runtime.getTasks(id),
        getRecentEvents: () => Promise.resolve([]),
        subscribe: (id, listener) => runtime.subscribe(id, listener),
        onTurnEvent: () => () => {}
      },
      configRepository: repos.config,
      cardMappings: repos.channelMappings,
      turnTracker: new LarkTurnTracker(),
      resolveService: async () => syncCardService as never,
      getLineage: () => assistant.lifecycle.lineage(),
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    });
    cleanups.push(() => turnSync.close());

    const schedOutcome = await turnSync.handleTurnEvent({
      id: 'te_gen4_sched',
      kind: 'completed',
      sessionId: gen4Id,
      taskId: 'task_gen4_sched',
      agentId: 'antigravity',
      taskOrigin: 'schedule',
      summary: '巡检发现 1 项待处理更新。',
      timestamp: now()
    });
    expect(schedOutcome).toMatchObject({ action: 'synced_card', chatId, category: 'schedule' });

    const maintOutcome = await turnSync.handleTurnEvent({
      id: 'te_gen4_maint',
      kind: 'completed',
      sessionId: gen4Id,
      taskId: 'task_gen4_maint',
      agentId: 'antigravity',
      taskOrigin: 'maintenance',
      summary: '整理完成。',
      timestamp: now()
    });
    expect(maintOutcome).toEqual({ action: 'skipped', reason: 'category_disabled:maintenance' });

    // 验证 NotificationService 智能跟随（auto_handover_then_fallback）在 Gen 4 仍精准投递到该托管群
    const delivery = await deliverLarkNotification(
      {
        enabled: true,
        appId: botConfig.appId,
        mode: 'auto_handover_then_fallback',
        fallbackReceiveIdType: 'open_id'
      },
      {
        id: 'ntf_gen4',
        kind: 'completed',
        sessionId: gen4Id,
        agentId: 'antigravity',
        sessionTitle: '小A同学',
        summary: '第 4 代完成任务',
        timestamp: now()
      },
      {
        configRepo: repos.config,
        channelMappings: repos.channelMappings,
        getLineage: () => assistant.lifecycle.lineage(),
        fetcher
      }
    );
    expect(delivery.ok).toBe(true);
    const sendCall = (fetcher as ReturnType<typeof vi.fn>).mock.calls.find(call => String(call[0]).includes('/im/v1/messages'));
    expect(String(sendCall?.[0])).toContain('receive_id_type=chat_id');
    expect(JSON.parse(String((sendCall?.[1] as RequestInit)?.body)).receive_id).toBe(chatId);
  });

  it('atomically rolls back channel_mappings, lark-turn-sync override, and coordinator in-memory cache when handoff fails before commit or daemon restarts mid-handoff', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agentdock-handoff-rb-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const dbPath = join(dir, 'agentdock.db');
    const repos = createRepositories(dbPath);
    cleanups.push(() => repos.close());
    const botConfig = makeBotConfig();
    await seedBot(repos, botConfig);

    const runtime = createIntegratedRuntime(repos);
    let coordinator!: LarkMessageCoordinator;
    const assistant = new AssistantService({
      databaseUrl: dbPath,
      runtime: runtime as never,
      repos,
      notify: vi.fn(async () => true),
      onHandoverBindingsChanged: change => coordinator.rebindHandoverSession(change)
    });
    cleanups.push(() => assistant.close());
    await assistant.initialize();

    const gen1 = await assistant.createMainSession({ agentId: 'antigravity', cwd: '/work/dock', name: '小A同学' });
    const customTurnSync = {
      enabled: true,
      sources: { supervision: true, web: false, schedule: true, maintenance: true },
      filterSilentSchedule: false
    };
    await seedHandoverMapping(repos, {
      appId: botConfig.appId,
      chatId: 'oc_kitten',
      sessionId: gen1.id,
      name: '小A同学 · AgentDock',
      turnSync: customTurnSync
    });
    // 同时写入一条会话级 lark-turn-sync 覆写，验证回滚时一并清理
    await repos.channelMappings.save({
      id: `${LARK_SESSION_TURN_SYNC_CHANNEL}:${gen1.id}`,
      channel: LARK_SESSION_TURN_SYNC_CHANNEL,
      externalId: gen1.id,
      sessionId: gen1.id,
      extra: JSON.stringify({ turnSync: customTurnSync }),
      createdAt: now()
    });

    const cardService = makeCardService({ oc_kitten: 1 });
    coordinator = new LarkMessageCoordinator(
      runtime as never,
      cardService as never,
      { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      () => 0,
      'ou_bot',
      undefined,
      repos.channelMappings,
      repos.config,
      undefined,
      undefined,
      undefined,
      undefined,
      DEFAULT_POST_CALLBACK_CARD_PATCH_DELAY_MS,
      () => assistant.lifecycle.lineage()
    );
    cleanups.push(() => coordinator.stop());

    // 先热身内存缓存
    await coordinator.handle(makeGroupMessage({ messageId: 'om_rb_pre', chatId: 'oc_kitten', text: '@_user_1 预热' }), botConfig);
    await vi.waitFor(() => expect(runtime.dispatch.mock.calls.filter(c => c[0] === gen1.id)).toHaveLength(1));

    // 场景 A：提交点（归档旧主会话）失败 → 自动回滚 channel_mappings、lark-turn-sync 与内存缓存
    runtime.archive.mockRejectedValueOnce(new Error('磁盘满了'));
    const prop1 = await assistant.lifecycle.proposeHandoff({ trigger: 'user' });
    await assistant.lifecycle.confirmHandoff(prop1.id, { name: '新猫' });
    await assistant.lifecycle.settle();

    const view1 = assistant.lifecycle.getHandoff(prop1.id);
    expect(view1.state).toBe('rolled_back');
    expect(assistant.mainSessionId).toBe(gen1.id);
    expect(view1.transfers.filter(t => t.kind === 'lark_handover').every(t => t.status === 'reverted')).toBe(true);

    const restoredMapping = await repos.channelMappings.get(larkHandoverChannel(botConfig.appId), 'oc_kitten');
    expect(restoredMapping?.sessionId).toBe(gen1.id);
    expect(parseHandoverMappingExtra(restoredMapping?.extra)).toMatchObject({
      sessionId: gen1.id,
      name: '小A同学 · AgentDock',
      turnSync: customTurnSync
    });
    expect(await repos.channelMappings.get(LARK_SESSION_TURN_SYNC_CHANNEL, view1.toSessionId!)).toBeUndefined();

    // 回滚后入站消息仍稳稳回到第 1 代主会话
    await coordinator.handle(makeGroupMessage({ messageId: 'om_rb_after', chatId: 'oc_kitten', text: '@_user_1 回滚后继续聊' }), botConfig);
    await vi.waitFor(() => expect(runtime.dispatch.mock.calls.filter(c => c[0] === gen1.id)).toHaveLength(2));

    // 场景 B：transferring 阶段迁移 channel_mappings 抛错 → 立即失败回滚，旧绑定完好
    const origSaveMany = repos.channelMappings.saveMany!;
    repos.channelMappings.saveMany = vi.fn(async () => { throw new Error('SQLITE_BUSY'); });
    const prop2 = await assistant.lifecycle.proposeHandoff({ trigger: 'user' });
    await assistant.lifecycle.confirmHandoff(prop2.id);
    await assistant.lifecycle.settle();
    repos.channelMappings.saveMany = origSaveMany;

    const view2 = assistant.lifecycle.getHandoff(prop2.id);
    expect(view2.state).toBe('rolled_back');
    expect(view2.error).toContain('迁移飞书托管群绑定失败');
    expect((await repos.channelMappings.get(larkHandoverChannel(botConfig.appId), 'oc_kitten'))?.sessionId).toBe(gen1.id);

    // 场景 C：模拟 daemon 在 switching 阶段崩溃重启（DB 已迁到 toSessionId，尚未归档旧会话）
    const store = (assistant.lifecycle as unknown as { store: { saveHandoff(r: unknown): void; saveTransfer(r: unknown): void } }).store;
    const crashTarget = await runtime.start({ agentId: 'antigravity', cwd: '/work/dock', source: 'assistant-main' });
    const prevSnapshot = { ...(await repos.channelMappings.get(larkHandoverChannel(botConfig.appId), 'oc_kitten'))! };
    await migrateHandoverBindingsForSession({
      mappings: repos.channelMappings,
      configs: repos.config,
      fromSessionId: gen1.id,
      toSessionId: crashTarget.id
    });
    expect((await repos.channelMappings.get(larkHandoverChannel(botConfig.appId), 'oc_kitten'))?.sessionId).toBe(crashTarget.id);

    const activeCat = assistant.lifecycle.lineage().find(c => c.sessionId === gen1.id)!;
    store.saveHandoff({
      id: 'ahand_crash',
      state: 'switching',
      trigger: 'user',
      fromCatId: activeCat.id,
      fromSessionId: gen1.id,
      toSessionId: crashTarget.id,
      metrics: {},
      reasons: [],
      steps: [],
      createdAt: now(),
      updatedAt: now()
    });
    store.saveTransfer({
      id: 'atransfer_crash_lark',
      handoffId: 'ahand_crash',
      kind: 'lark_handover',
      itemId: prevSnapshot.id,
      title: '小A同学 · AgentDock',
      status: 'transferred',
      previous: { mapping: prevSnapshot, appId: botConfig.appId, chatId: 'oc_kitten', fromSessionId: gen1.id, toSessionId: crashTarget.id },
      createdAt: now(),
      updatedAt: now()
    });

    await assistant.close();
    const restarted = new AssistantService({
      databaseUrl: dbPath,
      runtime: runtime as never,
      repos,
      notify: vi.fn(async () => true)
    });
    cleanups.push(() => restarted.close());
    await restarted.initialize();

    expect(restarted.lifecycle.getHandoff('ahand_crash').state).toBe('rolled_back');
    expect((await repos.channelMappings.get(larkHandoverChannel(botConfig.appId), 'oc_kitten'))?.sessionId).toBe(gen1.id);
  });

  it('self-heals stranded retired-main bindings on startup and inbound without ever touching ordinary sessions or released families', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agentdock-heal-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const dbPath = join(dir, 'agentdock.db');
    const repos = createRepositories(dbPath);
    cleanups.push(() => repos.close());
    const botConfig = makeBotConfig();
    await seedBot(repos, botConfig);

    const runtime = createIntegratedRuntime(repos);
    const assistant = new AssistantService({
      databaseUrl: dbPath,
      runtime: runtime as never,
      repos,
      notify: vi.fn(async () => true)
    });
    cleanups.push(() => assistant.close());
    await assistant.initialize();

    // 复现真实故障现场：Gen 1 -> Gen 2 -> Gen 3（退休归档）-> Gen 4（在岗），
    // 且把 oc_037fad... 强行拨回指向已退休的 Gen 3，同时库里已存在退化产生的普通 codex 群会话
    const gen1 = await assistant.createMainSession({ agentId: 'antigravity', cwd: '/work/dock', name: '小A同学' });
    const doHandoff = async () => {
      const p = await assistant.lifecycle.proposeHandoff({ trigger: 'user' });
      await assistant.lifecycle.confirmHandoff(p.id, { name: '小A同学' });
      await assistant.lifecycle.settle();
      return assistant.mainSessionId!;
    };
    const gen2Id = await doHandoff();
    const gen3Id = await doHandoff();
    const gen4Id = await doHandoff();
    expect(gen1.id && gen2Id && gen3Id && gen4Id).toBeTruthy();

    // 模拟真实线上遗留：oc_stranded 指向已退休的 Gen 3，并带有自定义 turnSync
    const legacyTurnSync = {
      enabled: true,
      sources: { supervision: true, web: true, schedule: false, maintenance: false },
      filterSilentSchedule: true
    };
    await seedHandoverMapping(repos, {
      appId: botConfig.appId,
      chatId: 'oc_stranded',
      sessionId: gen3Id,
      name: '小A同学 · AgentDock',
      turnSync: legacyTurnSync
    });
    // 模拟已退化生成的普通飞书群 codex 会话（如线上 ses_00b74610）
    const rogueLarkSession = await runtime.start({
      agentId: 'codex',
      cwd: '/work/fallback',
      source: 'lark',
      sourceId: `${botConfig.appId}:oc_stranded:group:chat`
    });

    // 普通活跃会话与普通已归档会话的托管群（不在 assistant_lineage 中，绝不能被误迁！）
    const ordinaryActive = await runtime.start({ agentId: 'claude', cwd: '/work/other', source: 'web' });
    const ordinaryArchived = await runtime.start({ agentId: 'claude', cwd: '/work/other', source: 'web' });
    await runtime.archive(ordinaryArchived.id);
    await seedHandoverMapping(repos, { appId: botConfig.appId, chatId: 'oc_ord_active', sessionId: ordinaryActive.id, name: '普通需求群' });
    await seedHandoverMapping(repos, { appId: botConfig.appId, chatId: 'oc_ord_archived', sessionId: ordinaryArchived.id, name: '旧普通需求群' });

    // 另一支已「让它休息」（无 active 猫）的旧家族：也不应被误迁到当前活跃家族！
    const store = (assistant.lifecycle as unknown as { store: { saveCat(c: unknown): void } }).store;
    const restedOld = await runtime.start({ agentId: 'claude', cwd: '/work/old', source: 'assistant-main' });
    await runtime.archive(restedOld.id);
    store.saveCat({
      id: 'acat_rested_1',
      familyId: 'afam_rested',
      generation: 1,
      sessionId: restedOld.id,
      name: '老猫',
      state: 'retired',
      lifeStage: 'elder',
      peakAgeScore: 0.9,
      rounds: 50,
      adoptedAt: now(),
      retiredAt: now(),
      createdAt: now(),
      updatedAt: now()
    });
    store.saveCat({
      id: 'acat_rested_2',
      familyId: 'afam_rested',
      generation: 2,
      sessionId: 'ses_rested_2',
      name: '老猫二代',
      state: 'released',
      lifeStage: 'kitten',
      peakAgeScore: 0,
      rounds: 0,
      adoptedAt: now(),
      retiredAt: now(),
      createdAt: now(),
      updatedAt: now()
    });
    await seedHandoverMapping(repos, { appId: botConfig.appId, chatId: 'oc_rested', sessionId: restedOld.id, name: '已休息家族群' });

    // 1) 启动期存量自愈：重新 initialize()
    await assistant.close();
    const restarted = new AssistantService({
      databaseUrl: dbPath,
      runtime: runtime as never,
      repos,
      notify: vi.fn(async () => true)
    });
    cleanups.push(() => restarted.close());
    await restarted.initialize();

    const healed = await repos.channelMappings.get(larkHandoverChannel(botConfig.appId), 'oc_stranded');
    expect(healed?.sessionId).toBe(gen4Id);
    expect(parseHandoverMappingExtra(healed?.extra)).toMatchObject({
      sessionId: gen4Id,
      name: '小A同学 · AgentDock',
      turnSync: legacyTurnSync
    });
    // 幂等性：再次执行自愈为 no-op
    expect(await restarted.lifecycle.healRetiredHandoverBindings()).toEqual([]);

    // 普通会话与已休息家族 100% 未被误迁
    expect((await repos.channelMappings.get(larkHandoverChannel(botConfig.appId), 'oc_ord_active'))?.sessionId).toBe(ordinaryActive.id);
    expect((await repos.channelMappings.get(larkHandoverChannel(botConfig.appId), 'oc_ord_archived'))?.sessionId).toBe(ordinaryArchived.id);
    expect((await repos.channelMappings.get(larkHandoverChannel(botConfig.appId), 'oc_rested'))?.sessionId).toBe(restedOld.id);

    // 2) 入站路由验证：即使 DB 中已存在退化产生的 rogueLarkSession，入站消息仍精准回到 Gen 4 主会话
    const cardService = makeCardService({ oc_stranded: 1, oc_normal_group: 3, oc_ord_active: 2 });
    const coordinator = new LarkMessageCoordinator(
      runtime as never,
      cardService as never,
      { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      () => 0,
      'ou_bot',
      undefined,
      repos.channelMappings,
      repos.config,
      undefined,
      undefined,
      undefined,
      undefined,
      DEFAULT_POST_CALLBACK_CARD_PATCH_DELAY_MS,
      () => restarted.lifecycle.lineage()
    );
    cleanups.push(() => coordinator.stop());

    await coordinator.handle(makeGroupMessage({ messageId: 'om_healed_1', chatId: 'oc_stranded', text: '@_user_1 升级后第一句话' }), botConfig);
    await vi.waitFor(() => {
      expect(runtime.dispatch.mock.calls.some(c => c[0] === gen4Id && String(c[1]).includes('升级后第一句话'))).toBe(true);
    });
    expect(runtime.dispatch.mock.calls.some(c => c[0] === rogueLarkSession.id)).toBe(false);

    // 3) 入站实时自愈兜底：即便未经启动自愈、映射还停在 Gen 1，单条入站消息也会自动自愈并落到 Gen 4
    await seedHandoverMapping(repos, {
      appId: botConfig.appId,
      chatId: 'oc_stranded',
      sessionId: gen1.id,
      name: '小A同学 · AgentDock',
      turnSync: legacyTurnSync
    });
    await coordinator.handle(makeGroupMessage({ messageId: 'om_live_heal', chatId: 'oc_stranded', text: '免at直接触发实时自愈', mentions: [] }), botConfig);
    await vi.waitFor(() => {
      expect(runtime.dispatch.mock.calls.some(c => c[0] === gen4Id && String(c[1]).includes('免at直接触发实时自愈'))).toBe(true);
    });
    expect((await repos.channelMappings.get(larkHandoverChannel(botConfig.appId), 'oc_stranded'))?.sessionId).toBe(gen4Id);

    // 4) 普通群聊与普通托管群行为 100% 不受影响
    await coordinator.handle(makeGroupMessage({ messageId: 'om_ord_grp', chatId: 'oc_normal_group', text: '@_user_1 普通群测试' }), botConfig);
    await vi.waitFor(() => {
      const normalSession = runtime.start.mock.calls.find(c => c[0]?.source === 'lark' && String(c[0]?.sourceId).includes('oc_normal_group'));
      expect(normalSession).toBeTruthy();
    });
    await coordinator.handle(makeGroupMessage({ messageId: 'om_ord_ho', chatId: 'oc_ord_active', text: '@_user_1 普通托管群测试' }), botConfig);
    await vi.waitFor(() => {
      expect(runtime.dispatch.mock.calls.some(c => c[0] === ordinaryActive.id && String(c[1]).includes('普通托管群测试'))).toBe(true);
    });
    // 普通已归档托管群绝不会误路由到主会话
    await coordinator.handle(makeGroupMessage({ messageId: 'om_ord_arch_msg', chatId: 'oc_ord_archived', text: '@_user_1 归档普通群测试' }), botConfig);
    await vi.waitFor(() => {
      expect(runtime.dispatch.mock.calls.some(c => String(c[1]).includes('归档普通群测试'))).toBe(true);
    });
    const archCall = runtime.dispatch.mock.calls.find(c => String(c[1]).includes('归档普通群测试'));
    expect(archCall?.[0]).not.toBe(gen4Id);
  });

  it('guards in-flight queued turns during handoff and never degenerates when active main session is temporarily stopped', async () => {
    const repos = createRepositories(':memory:');
    cleanups.push(() => repos.close());
    const botConfig = makeBotConfig();
    await seedBot(repos, botConfig);

    const runtime = createIntegratedRuntime(repos);
    const gen1 = await runtime.start({ agentId: 'antigravity', cwd: '/work/dock', source: 'assistant-main' });
    const gen2 = await runtime.start({ agentId: 'antigravity', cwd: '/work/dock', source: 'assistant-main' });
    await seedHandoverMapping(repos, { appId: botConfig.appId, chatId: 'oc_race', sessionId: gen1.id, name: '小A同学 · AgentDock' });

    const lineage: HandoverCatLike[] = [
      { id: 'acat_1', familyId: 'afam_r', generation: 1, sessionId: gen1.id, name: '小A同学', state: 'active' }
    ];
    const cardService = makeCardService({ oc_race: 1 });
    const coordinator = new LarkMessageCoordinator(
      runtime as never,
      cardService as never,
      { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      () => 0,
      'ou_bot',
      undefined,
      repos.channelMappings,
      repos.config,
      undefined,
      undefined,
      undefined,
      undefined,
      DEFAULT_POST_CALLBACK_CARD_PATCH_DELAY_MS,
      () => lineage
    );
    cleanups.push(() => coordinator.stop());

    // 模拟第 1 代正在解析用户名（排队窗口内完成换代并归档第 1 代）
    let releaseName!: () => void;
    cardService.getUserName.mockImplementationOnce(() => new Promise<string>(resolve => {
      releaseName = () => resolve('暮雪离歌');
    }));

    const handling = coordinator.handle(makeGroupMessage({ messageId: 'om_race_1', chatId: 'oc_race', text: '@_user_1 竞态消息' }), botConfig);
    await vi.waitFor(() => expect(releaseName).toBeTypeOf('function'));

    // 在任务进入 sessionFor 前完成换代：gen1 退休归档，gen2 上岗
    lineage[0]!.state = 'retired';
    lineage.push({ id: 'acat_2', familyId: 'afam_r', generation: 2, sessionId: gen2.id, name: '小A同学', state: 'active' });
    await runtime.archive(gen1.id);
    releaseName();
    await handling;

    await vi.waitFor(() => {
      expect(runtime.dispatch.mock.calls.some(c => c[0] === gen2.id && String(c[1]).includes('竞态消息'))).toBe(true);
    });
    expect((await repos.sessions.list()).filter(s => s.source === 'lark')).toHaveLength(0);

    // 若当前在岗主会话临时 stopped（未归档），尝试自动重启而不退化成普通群
    await runtime.stop(gen2.id);
    expect((await repos.sessions.get(gen2.id))?.state).toBe('stopped');
    await coordinator.handle(makeGroupMessage({ messageId: 'om_restart_main', chatId: 'oc_race', text: '@_user_1 重启后继续' }), botConfig);
    await vi.waitFor(() => {
      expect(runtime.restart).toHaveBeenCalledWith(gen2.id);
      expect(runtime.dispatch.mock.calls.some(c => c[0] === gen2.id && String(c[1]).includes('重启后继续'))).toBe(true);
    });
    expect((await repos.sessions.list()).filter(s => s.source === 'lark')).toHaveLength(0);
  });

  it('skips self-heal when active successor already explicitly owns a different handover group', async () => {
    const repos = createRepositories(':memory:');
    cleanups.push(() => repos.close());
    const botConfig = makeBotConfig();
    await seedBot(repos, botConfig);

    const runtime = createIntegratedRuntime(repos);
    const gen1 = await runtime.start({ agentId: 'antigravity', cwd: '/work/dock', source: 'assistant-main' });
    const gen2 = await runtime.start({ agentId: 'antigravity', cwd: '/work/dock', source: 'assistant-main' });
    await runtime.archive(gen1.id);

    await seedHandoverMapping(repos, { appId: botConfig.appId, chatId: 'oc_old', sessionId: gen1.id, name: '旧群' });
    await seedHandoverMapping(repos, { appId: botConfig.appId, chatId: 'oc_new', sessionId: gen2.id, name: '新群' });

    const lineage: HandoverCatLike[] = [
      { id: 'acat_1', familyId: 'afam_c', generation: 1, sessionId: gen1.id, name: '小A同学', state: 'retired' },
      { id: 'acat_2', familyId: 'afam_c', generation: 2, sessionId: gen2.id, name: '小A同学', state: 'active' }
    ];

    expect(resolveLineageActiveMainSession(lineage, gen1.id)?.activeCat.sessionId).toBe(gen2.id);
    const healed = await healRetiredMainHandoverBindings({
      mappings: repos.channelMappings,
      configs: repos.config,
      lineage,
      getSession: id => repos.sessions.get(id)
    });
    expect(healed).toEqual([]);
    expect((await repos.channelMappings.get(larkHandoverChannel(botConfig.appId), 'oc_old'))?.sessionId).toBe(gen1.id);
    expect((await repos.channelMappings.get(larkHandoverChannel(botConfig.appId), 'oc_new'))?.sessionId).toBe(gen2.id);

    const inbound = await resolveInboundHandoverSession({
      mappings: repos.channelMappings,
      appId: botConfig.appId,
      chatId: 'oc_old',
      lineage,
      getSession: id => repos.sessions.get(id)
    });
    expect(inbound?.sessionId).toBe(gen1.id);
  });

  it('heals legacy binding on PATCH /api/sessions/:id/handover and propagates cache sync via registerLarkRoutes -> listener pool', async () => {
    const repos = createRepositories(':memory:');
    cleanups.push(() => repos.close());
    const botConfig = makeBotConfig();
    await seedBot(repos, botConfig);

    const runtime = createIntegratedRuntime(repos);
    const gen1 = await runtime.start({ agentId: 'antigravity', cwd: '/work/dock', source: 'assistant-main' });
    const gen2 = await runtime.start({ agentId: 'antigravity', cwd: '/work/dock', source: 'assistant-main' });
    await runtime.archive(gen1.id);

    await seedHandoverMapping(repos, {
      appId: botConfig.appId,
      chatId: 'oc_patch_heal',
      sessionId: gen1.id,
      name: '小A同学 · AgentDock'
    });

    const lineage: HandoverCatLike[] = [
      { id: 'acat_1', familyId: 'afam_p', generation: 1, sessionId: gen1.id, name: '小A同学', state: 'retired' },
      { id: 'acat_2', familyId: 'afam_p', generation: 2, sessionId: gen2.id, name: '小A同学', state: 'active' }
    ];

    const rebindSpy = vi.fn();
    let cacheSync: ((change: { fromSessionIds: readonly string[]; toSessionId: string; chatIds?: readonly string[] }) => void) | undefined;
    const app = Fastify();
    cleanups.push(() => app.close());

    await registerLarkRoutes(app, {
      config: repos.config,
      cardMappings: repos.channelMappings,
      runtime: runtime as never,
      assistant: { lifecycle: { lineage: () => lineage } } as never,
      listeningDisabled: true,
      listener: {
        listening: true,
        activeAppIds: [botConfig.appId],
        sync: vi.fn(async () => undefined),
        stop: vi.fn(),
        rebindHandoverSession: rebindSpy
      },
      onHandoverCacheSyncReady: sync => { cacheSync = sync; }
    });

    // 通过 onHandoverCacheSyncReady 下发的缓存同步会广播到 listener pool
    expect(cacheSync).toBeTypeOf('function');
    cacheSync!({ fromSessionIds: [gen1.id], toSessionId: gen2.id, chatIds: ['oc_patch_heal'] });
    expect(rebindSpy).toHaveBeenCalledWith({ fromSessionIds: [gen1.id], toSessionId: gen2.id, chatIds: ['oc_patch_heal'] });

    // Gen 2 对尚未迁移的遗留托管群调用 PATCH 更新同步策略时，顺手自愈 sessionId + extra.sessionId
    const patchRes = await app.inject({
      method: 'PATCH',
      url: `/api/sessions/${gen2.id}/handover`,
      payload: { turnSync: { sources: { maintenance: true } } }
    });
    expect(patchRes.statusCode).toBe(200);
    const healed = await repos.channelMappings.get(larkHandoverChannel(botConfig.appId), 'oc_patch_heal');
    expect(healed?.sessionId).toBe(gen2.id);
    expect(parseHandoverMappingExtra(healed?.extra)).toMatchObject({
      sessionId: gen2.id,
      name: '小A同学 · AgentDock',
      turnSync: {
        enabled: true,
        sources: { supervision: true, web: true, schedule: true, maintenance: true },
        filterSilentSchedule: true
      }
    });
  });
});
