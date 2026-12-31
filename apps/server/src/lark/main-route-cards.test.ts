import { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRepositories } from '@agent-dock/agent-dock-storage';
import {
  BUILTIN_ASK_USER_QUESTION_PLUGIN_ID,
  BUILTIN_CONFIRM_ACTION_PLUGIN_ID,
  now,
  type AgentEvent,
  type ChannelReplyContext,
  type RepositoryBundle,
  type RuntimeTurnEvent,
  type RuntimeTurnStartedEvent,
  type Session,
  type TaskRecord
} from '@agent-dock/agent-dock-shared';
import { AssistantService } from '../assistant/service.js';
import type { AssistantTask } from '../assistant/types.js';
import { OutputPluginService } from '../output-plugins/service.js';
import { LARK_ASK_ACTION_PICK, LARK_ASK_CARD_CHANNEL } from './ask-user-question-card.js';
import { saveLarkConfig, type SaveLarkConfigInput } from './config.js';
import { larkHandoverChannel, saveSessionTurnSyncOverride } from './handover-binding.js';
import { LarkMessageCoordinator } from './listener.js';
import { LARK_CONFIRM_ACTION_DECIDE } from './output-plugins/confirm-action-adapter.js';
import { LARK_OUTPUT_PLUGIN_CARD_CHANNEL } from './output-plugins/declarative-adapter.js';
import { LarkServiceError } from './service.js';
import { LARK_TURN_REPLY_CONTEXT_CHANNEL, LarkTurnTracker } from './turn-tracker.js';
import { LarkTurnSyncService, type LarkTurnSyncCardPort, type LarkTurnSyncRuntime } from './turn-sync.js';

const bundles: RepositoryBundle[] = [];
const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length) {
    await cleanups.pop()!();
  }
  await new Promise(resolve => setTimeout(resolve, 25));
  for (const bundle of bundles.splice(0)) bundle.close();
});

function createTestRepos() {
  const bundle = createRepositories(':memory:');
  bundles.push(bundle);
  return bundle;
}

async function seedMainRouteBot(repos: RepositoryBundle, overrides: SaveLarkConfigInput = {}) {
  const targetAppId = overrides.appId ?? 'cli_main_route_229';
  const saved = await saveLarkConfig(repos.config, undefined, {
    appId: targetAppId,
    appSecret: 'secret_main_route_229',
    name: '主会话路由测试机器人',
    defaultAgentId: 'claude',
    listening: true,
    sessionRoute: 'main',
    mainRouteFallback: 'isolated',
    groupToolsEnabled: true,
    groupToolsAllowSend: true,
    pushIntervalMs: 500,
    ...overrides
  });
  return saved.find(bot => bot.appId === targetAppId) ?? saved[0]!;
}

async function bindHandoverGroup(
  repos: RepositoryBundle,
  input: { appId: string; chatId: string; sessionId: string; name?: string }
) {
  await repos.channelMappings.save({
    id: `${larkHandoverChannel(input.appId)}:${input.chatId}`,
    channel: larkHandoverChannel(input.appId),
    externalId: input.chatId,
    sessionId: input.sessionId,
    extra: JSON.stringify({
      appId: input.appId,
      chatId: input.chatId,
      sessionId: input.sessionId,
      name: input.name ?? '其他托管群'
    }),
    createdAt: now()
  });
}

const TEST_CWD = tmpdir();

function makeMainSession(id = 'ses_assistant_main', overrides: Partial<Session> = {}): Session {
  return {
    id,
    agentId: 'claude',
    state: 'idle',
    cwd: TEST_CWD,
    permissionMode: 'full-trust',
    source: 'assistant-main',
    orchestratorMode: 'on',
    runId: `run_${id}`,
    createdAt: now(),
    updatedAt: now(),
    ...overrides
  };
}

function makeAskXml(id: string, prompt = '请选择执行方案？') {
  return [
    '请确认方案：',
    `<agentdock-ask-user-question id="${id}" title="方案选择">`,
    `  <question id="q1"><prompt>${prompt}</prompt><option value="opt_a" recommended="true">方案 A</option><option value="opt_b">方案 B</option></question>`,
    '</agentdock-ask-user-question>'
  ].join('\n');
}

function makeConfirmXml(id: string, summary = '确认发布到预发环境') {
  return [
    '请确认以下操作：',
    `<agentdock-confirm-action id="${id}" title="操作确认" risk="medium"><summary>${summary}</summary></agentdock-confirm-action>`
  ].join('\n');
}

class FakeSyncRuntime implements LarkTurnSyncRuntime {
  private readonly emitter = new EventEmitter();
  private readonly sessions = new Map<string, Session>();
  private readonly tasks = new Map<string, TaskRecord[]>();
  private readonly events = new Map<string, AgentEvent[]>();

  addSession(session: Partial<Session> & { id: string }) {
    const full: Session = {
      agentId: 'claude',
      state: 'idle',
      cwd: TEST_CWD,
      permissionMode: 'full-trust',
      runId: `run_${session.id}`,
      createdAt: now(),
      updatedAt: now(),
      ...session
    };
    this.sessions.set(full.id, full);
    return full;
  }

  addTask(task: TaskRecord) {
    this.tasks.set(task.sessionId, [...(this.tasks.get(task.sessionId) ?? []), task]);
  }

  pushSessionEvent(sessionId: string, event: AgentEvent) {
    this.events.set(sessionId, [...(this.events.get(sessionId) ?? []), event]);
    this.emitter.emit(`session:${sessionId}`, event);
  }

  emitStart(event: RuntimeTurnStartedEvent) {
    this.emitter.emit('turn_start', event);
  }

  emitTurn(event: RuntimeTurnEvent) {
    this.emitter.emit('turn', event);
  }

  async getSession(id: string) { return this.sessions.get(id); }
  async getTasks(id: string) { return this.tasks.get(id) ?? []; }
  async getRecentEvents(id: string, limit: number) { return (this.events.get(id) ?? []).slice(-limit); }
  async getEvents(id: string) { return this.events.get(id) ?? []; }

  subscribe(sessionId: string, listener: (event: AgentEvent) => void) {
    this.emitter.on(`session:${sessionId}`, listener);
    return () => this.emitter.off(`session:${sessionId}`, listener);
  }

  onTurnStart(listener: (event: RuntimeTurnStartedEvent) => void) {
    this.emitter.on('turn_start', listener);
    return () => this.emitter.off('turn_start', listener);
  }

  onTurnEvent(listener: (event: RuntimeTurnEvent) => void) {
    this.emitter.on('turn', listener);
    return () => this.emitter.off('turn', listener);
  }
}

describe('Issue #229: sessionRoute=main AskUserQuestion & ConfirmAction echo, cross-chat isolation, and callbacks', () => {
  it('echoes root-turn AskUserQuestion & ConfirmAction cards to originating group, DM, and thread; handles quietReply+card override, finalText fallback, and non-thread reply fallback', async () => {
    const repos = createTestRepos();
    const bot = await seedMainRouteBot(repos, {
      allowedUsers: ['ou_owner'],
      quietReply: true,
      superagent: {
        defaultMode: 'on',
        deliveryFormat: 'card',
        orchestratorReplyMode: 'all',
        subtaskVisibility: 'silent',
        threadCollapse: false
      }
    });
    const mainSession = makeMainSession();
    await repos.sessions.save(mainSession);

    const tracker = new LarkTurnTracker();
    const subscribers = new Map<string, Set<(ev: AgentEvent) => void>>();
    const allEvents = new Map<string, AgentEvent[]>();
    const persistedTasks = new Map<string, TaskRecord[]>();
    const emitEvent = (sid: string, ev: AgentEvent) => {
      allEvents.set(sid, [...(allEvents.get(sid) ?? []), ev]);
      for (const fn of subscribers.get(sid) ?? []) fn(ev);
    };

    const scriptedReplies: Array<{ text: string; omitTextEvent?: boolean }> = [
      { text: makeAskXml('ask_root_group', '群聊方案选择？') },
      { text: makeConfirmXml('cfm_root_dm', '私聊确认发布？') },
      { text: makeAskXml('ask_root_thread', '话题方案选择？') },
      { text: makeAskXml('ask_root_final_fallback', '长轮次 finalText 兜底？'), omitTextEvent: true },
      { text: makeAskXml('ask_root_reply_fallback', '原消息已删回退直发？') }
    ];
    let turnIdx = 0;

    const runtime = {
      start: vi.fn(async () => { throw new Error('sessionRoute=main must not start isolated session for allowed user'); }),
      getSession: vi.fn(async (id: string) => id === mainSession.id ? mainSession : undefined),
      getTasks: vi.fn(async (id: string) => persistedTasks.get(id) ?? []),
      getEvents: vi.fn(async (id: string) => allEvents.get(id) ?? []),
      getRecentEvents: vi.fn(async (id: string) => allEvents.get(id) ?? []),
      subscribe: vi.fn((id: string, fn: (ev: AgentEvent) => void) => {
        if (!subscribers.has(id)) subscribers.set(id, new Set());
        subscribers.get(id)!.add(fn);
        return () => subscribers.get(id)?.delete(fn);
      }),
      dispatch: vi.fn(async (id: string, prompt: string) => {
        const idx = turnIdx++;
        const taskId = `rt_main_${idx + 1}`;
        const script = scriptedReplies[idx]!;
        const record: TaskRecord = {
          id: taskId,
          sessionId: id,
          prompt,
          status: 'completed',
          finalText: script.text,
          createdAt: now(),
          updatedAt: now()
        };
        persistedTasks.set(id, [...(persistedTasks.get(id) ?? []), record]);
        setTimeout(() => {
          emitEvent(id, { id: `ev_u_${idx}`, sessionId: id, taskId, sequence: idx * 4 + 1, type: 'text', timestamp: now(), data: { role: 'user', text: prompt, taskId } });
          emitEvent(id, { id: `ev_r_${idx}`, sessionId: id, taskId, sequence: idx * 4 + 2, type: 'task', timestamp: now(), data: { task: { id: taskId, status: 'running' } } });
          if (!script.omitTextEvent) {
            emitEvent(id, { id: `ev_t_${idx}`, sessionId: id, taskId, sequence: idx * 4 + 3, type: 'text', timestamp: now(), data: { role: 'assistant', text: script.text, taskId } });
          }
          emitEvent(id, { id: `ev_c_${idx}`, sessionId: id, taskId, sequence: idx * 4 + 4, type: 'task', timestamp: now(), data: { task: { id: taskId, status: 'completed', finalText: script.text } } });
        }, 5);
        return { id: taskId, status: 'running' };
      }),
      send: vi.fn(async () => {}),
      interrupt: vi.fn(async () => {})
    };

    let mSeq = 0;
    const reactions: Array<{ messageId: string; emojiType?: string }> = [];
    const cardUpdates: Array<Record<string, unknown>> = [];
    const sendPluginCalls: Array<Record<string, unknown>> = [];
    const replyPluginCalls: Array<Record<string, unknown>> = [];
    let failNextReplyInteractive = false;

    const msgChatMap: Record<string, string> = {
      om_grp_1: 'oc_group_a',
      om_dm_1: 'oc_dm_1',
      om_thr_1: 'oc_group_b',
      om_grp_4: 'oc_group_a',
      om_grp_5: 'oc_group_c'
    };

    const service = {
      addReaction: vi.fn(async (messageId: string, emojiType?: string) => {
        reactions.push({ messageId, emojiType });
        return { reactionId: `rx_${++mSeq}` };
      }),
      deleteReaction: vi.fn(async () => {}),
      send: vi.fn(async (input: Record<string, unknown>) => ({ messageId: `om_card_${++mSeq}`, chatId: String(input.chatId ?? '') })),
      reply: vi.fn(async (input: Record<string, unknown>) => ({ messageId: `om_rcard_${++mSeq}`, chatId: msgChatMap[String(input.messageId ?? '')] ?? 'oc_any' })),
      update: vi.fn(async (input: Record<string, unknown>) => {
        cardUpdates.push(input);
        return { messageId: String(input.messageId), chatId: 'oc_any' };
      }),
      sendText: vi.fn(async () => ({ messageId: `om_st_${++mSeq}`, chatId: 'oc_any' })),
      replyText: vi.fn(async () => ({ messageId: `om_rt_${++mSeq}`, chatId: 'oc_any' })),
      sendInteractiveCard: vi.fn(async (input: Record<string, unknown>) => {
        sendPluginCalls.push(input);
        return { messageId: `om_sp_${++mSeq}`, chatId: String(input.chatId ?? '') };
      }),
      replyInteractiveCard: vi.fn(async (input: Record<string, unknown>) => {
        if (failNextReplyInteractive) {
          failNextReplyInteractive = false;
          throw new LarkServiceError('LARK_REPLY_FAILED', 'message withdrawn', 400, { upstreamCode: 230011 });
        }
        replyPluginCalls.push(input);
        return { messageId: `om_rp_${++mSeq}`, chatId: msgChatMap[String(input.messageId ?? '')] ?? 'oc_any' };
      }),
      updateInteractiveCard: vi.fn(async (input: { messageId: string }) => ({ messageId: input.messageId, chatId: 'oc_any' })),
      getUserName: vi.fn(async () => 'Owner'),
      getChat: vi.fn(async (chatId: string) => ({ chatId, name: `群-${chatId}`, userCount: 3 })),
      listChats: vi.fn(async () => ({ items: [], hasMore: false })),
      getAppOwner: vi.fn(async () => ({ openId: 'ou_owner' }))
    };

    const coordinator = new LarkMessageCoordinator(
      runtime as any,
      service as any,
      { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      () => 0,
      'ou_bot',
      undefined,
      repos.channelMappings,
      repos.config,
      undefined,
      undefined,
      undefined,
      tracker,
      0,
      undefined,
      undefined,
      undefined,
      undefined,
      async () => mainSession
    );
    cleanups.push(() => coordinator.stop());

    // 1) Group main stream AskUserQuestion (also verifies quietReply=true + superagent.deliveryFormat='card' updates card instead of freezing!)
    await coordinator.handle({
      messageId: 'om_grp_1',
      chatId: 'oc_group_a',
      chatType: 'group',
      messageType: 'text',
      content: JSON.stringify({ text: '@bot 请给群 A 出方案' }),
      senderOpenId: 'ou_owner',
      mentions: [{ key: '@bot', name: '主会话路由测试机器人', openId: 'ou_bot' }]
    }, bot);

    await vi.waitFor(() => expect(replyPluginCalls).toHaveLength(1));
    expect(replyPluginCalls[0]).toMatchObject({ messageId: 'om_grp_1', replyInThread: false });
    expect(cardUpdates.some(item => item.state === 'completed')).toBe(true);
    // Default ack reaction remains single OnIt
    expect(reactions[0]).toEqual({ messageId: 'om_grp_1', emojiType: 'OnIt' });

    // 2) DM (p2p) ConfirmAction
    await coordinator.handle({
      messageId: 'om_dm_1',
      chatId: 'oc_dm_1',
      chatType: 'p2p',
      messageType: 'text',
      content: JSON.stringify({ text: '请私聊确认发布' }),
      senderOpenId: 'ou_owner',
      mentions: []
    }, bot);

    await vi.waitFor(() => expect(replyPluginCalls).toHaveLength(2));
    expect(replyPluginCalls[1]).toMatchObject({ messageId: 'om_dm_1', replyInThread: false });

    // 3) Group thread AskUserQuestion
    await coordinator.handle({
      messageId: 'om_thr_1',
      threadId: 'omt_thread_1',
      rootId: 'om_thr_root_1',
      chatId: 'oc_group_b',
      chatType: 'group',
      messageType: 'text',
      content: JSON.stringify({ text: '@bot 话题内确认方案' }),
      senderOpenId: 'ou_owner',
      mentions: [{ key: '@bot', name: '主会话路由测试机器人', openId: 'ou_bot' }]
    }, bot);

    await vi.waitFor(() => expect(replyPluginCalls).toHaveLength(3));
    expect(replyPluginCalls[2]).toMatchObject({ messageId: 'om_thr_1', replyInThread: true });

    // 4) Long-running main session turn where events miss assistant text -> finalText fallback rescues AskUserQuestion
    await coordinator.handle({
      messageId: 'om_grp_4',
      chatId: 'oc_group_a',
      chatType: 'group',
      messageType: 'text',
      content: JSON.stringify({ text: '@bot 长轮次兜底' }),
      senderOpenId: 'ou_owner',
      mentions: [{ key: '@bot', name: '主会话路由测试机器人', openId: 'ou_bot' }]
    }, bot);

    await vi.waitFor(() => expect(replyPluginCalls).toHaveLength(4));
    expect(replyPluginCalls[3]).toMatchObject({ messageId: 'om_grp_4', replyInThread: false });

    // 5) Non-thread replyInteractiveCard fails (e.g. withdrawn trigger message) -> gracefully falls back to sendInteractiveCard in originating chat
    failNextReplyInteractive = true;
    await coordinator.handle({
      messageId: 'om_grp_5',
      chatId: 'oc_group_c',
      chatType: 'group',
      messageType: 'text',
      content: JSON.stringify({ text: '@bot 撤回消息兜底' }),
      senderOpenId: 'ou_owner',
      mentions: [{ key: '@bot', name: '主会话路由测试机器人', openId: 'ou_bot' }]
    }, bot);

    await vi.waitFor(() => expect(sendPluginCalls).toHaveLength(1));
    expect(sendPluginCalls[0]).toMatchObject({ chatId: 'oc_group_c' });

    // Verify ask-user-question:lark-card & output-plugin:lark-card records were persisted with exact originating chatIds
    const askRecords = (await repos.channelMappings.list(LARK_ASK_CARD_CHANNEL)).map(m => JSON.parse(m.extra ?? '{}'));
    expect(askRecords.find(r => r.questionId === 'ask_root_group')?.chatId).toBe('oc_group_a');
    expect(askRecords.find(r => r.questionId === 'ask_root_thread')).toMatchObject({
      chatId: 'oc_group_b',
      threadId: 'omt_thread_1',
      replyInThread: true
    });
    expect(askRecords.find(r => r.questionId === 'ask_root_final_fallback')?.chatId).toBe('oc_group_a');
    const fallbackRecord = askRecords.find(r => r.questionId === 'ask_root_reply_fallback');
    expect(fallbackRecord?.chatId).toBe('oc_group_c');
    expect(fallbackRecord?.replyInThread).toBeUndefined();
    expect(fallbackRecord?.replyToMessageId).toBeUndefined();
    const confirmRecords = (await repos.channelMappings.list(LARK_OUTPUT_PLUGIN_CARD_CHANNEL)).map(m => JSON.parse(m.extra ?? '{}'));
    expect(confirmRecords.find(r => r.instanceId === 'cfm_root_dm')).toMatchObject({
      pluginId: BUILTIN_CONFIRM_ACTION_PLUGIN_ID,
      chatId: 'oc_dm_1',
      chatType: 'p2p'
    });
  });

  it('delivers async supervision AskUserQuestion/ConfirmAction cards to originating group/DM/thread despite dispatch-vs-onTurnStart race, without leaking to another handover group or inheriting its turnSyncOverride', async () => {
    const repos = createTestRepos();
    const bot = await seedMainRouteBot(repos, {
      appId: 'cli_sup_race_229',
      allowedUsers: ['ou_owner'],
      quietReply: false
    });
    const mainSession = makeMainSession('ses_main_race');
    await repos.sessions.save(mainSession);

    // Bind a DIFFERENT handover group with turnSync disabled on ses_main_race to prove zero hijacking/suppression
    await bindHandoverGroup(repos, { appId: bot.appId, chatId: 'oc_other_handover', sessionId: mainSession.id });
    await saveSessionTurnSyncOverride(repos.channelMappings, mainSession.id, { enabled: false });

    const tracker = new LarkTurnTracker();
    const syncRuntime = new FakeSyncRuntime();
    syncRuntime.addSession(mainSession);

    let sideSeq = 0;
    let supSeq = 0;
    let startOutcomePromise: Promise<{ tracked: boolean; reason?: string }> | undefined;

    const assistantRuntime = {
      onStatus: () => () => undefined,
      getSession: vi.fn(async (id: string) => repos.sessions.get(id)),
      start: vi.fn(async (input: { agentId: string; cwd?: string; source?: string; sourceId?: string }) => {
        const created = makeMainSession(`ses_side_race_${++sideSeq}`, {
          source: input.source ?? 'side-chat',
          sourceId: input.sourceId,
          orchestratorMode: 'off'
        });
        await repos.sessions.save(created);
        return created;
      }),
      dispatch: vi.fn(async (id: string, prompt: string, _mode?: string, agentPrompt?: string, _risk?: unknown, origin?: string) => {
        const taskId = `rt_sup_race_${++supSeq}`;
        const task: TaskRecord = {
          id: taskId,
          sessionId: id,
          prompt,
          sentPrompt: agentPrompt ?? prompt,
          status: 'running',
          origin,
          createdAt: now(),
          updatedAt: now()
        };
        syncRuntime.addTask(task);
        // Simulate real AgentDockRuntime race: emit onTurnStart BEFORE dispatch() resolves and BEFORE onSupervisionDispatched runs!
        if (id === mainSession.id && origin === 'injected') {
          startOutcomePromise = turnSync.handleTurnStart({
            sessionId: id,
            sessionSource: 'assistant-main',
            taskId,
            taskOrigin: 'injected',
            prompt,
            timestamp: now()
          });
          // Give microtasks a chance to run while dispatch is still in flight
          await new Promise(resolve => setTimeout(resolve, 15));
        }
        return task;
      }),
      getTasks: vi.fn(async (id: string) => syncRuntime.getTasks(id)),
      getEvents: vi.fn(async (id: string) => syncRuntime.getEvents(id)),
      stop: vi.fn(async () => undefined)
    };

    const sendCardCalls: Array<Record<string, unknown>> = [];
    const replyCardCalls: Array<Record<string, unknown>> = [];
    const sendPluginCalls: Array<Record<string, unknown>> = [];
    const replyPluginCalls: Array<Record<string, unknown>> = [];
    let msgId = 0;

    const larkService: LarkTurnSyncCardPort = {
      send: vi.fn(async (input: any) => { sendCardCalls.push(input); return { messageId: `om_sc_${++msgId}`, chatId: input.chatId ?? '' }; }),
      reply: vi.fn(async (input: any) => { replyCardCalls.push(input); return { messageId: `om_rc_${++msgId}`, chatId: '' }; }),
      update: vi.fn(async (input: any) => ({ messageId: input.messageId, chatId: '' })),
      sendText: vi.fn(async () => ({ messageId: `om_st_${++msgId}`, chatId: '' })),
      replyText: vi.fn(async () => ({ messageId: `om_rt_${++msgId}`, chatId: '' })),
      sendInteractiveCard: vi.fn(async (input: any) => { sendPluginCalls.push(input); return { messageId: `om_sp_${++msgId}`, chatId: input.chatId ?? '' }; }),
      replyInteractiveCard: vi.fn(async (input: any) => { replyPluginCalls.push(input); return { messageId: `om_rp_${++msgId}`, chatId: '' }; })
    };

    const assistant = new AssistantService({
      databaseUrl: ':memory:',
      runtime: assistantRuntime as never,
      repos,
      notify: vi.fn(async () => true),
      resolveActiveReplyContext: sid => tracker.getActiveSessionReplyContext(sid),
      beginSupervisionDispatch: sid => tracker.beginSupervisionDispatch(sid),
      onSupervisionDispatched: info => {
        if (info.replyContext?.channel === 'lark') {
          tracker.recordTurnReplyContext(info.runtimeTaskId, info.replyContext, info.taskIds);
          void repos.channelMappings.save({
            id: `${LARK_TURN_REPLY_CONTEXT_CHANNEL}:${info.runtimeTaskId}`,
            channel: LARK_TURN_REPLY_CONTEXT_CHANNEL,
            externalId: info.runtimeTaskId,
            sessionId: info.ownerSessionId,
            extra: JSON.stringify({ replyContext: info.replyContext, taskIds: info.taskIds }),
            createdAt: now()
          });
        }
      }
    });
    cleanups.push(() => assistant.close());

    const turnSync = new LarkTurnSyncService({
      runtime: syncRuntime,
      configRepository: repos.config,
      cardMappings: repos.channelMappings,
      turnTracker: tracker,
      assistant,
      resolveService: async () => larkService,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    });
    turnSync.start();
    cleanups.push(() => turnSync.close());

    // Case A: Group main stream root turn starts side task -> supervision emits AskUserQuestion
    const groupACtx: ChannelReplyContext = {
      channel: 'lark',
      appId: bot.appId,
      chatId: 'oc_origin_group_a',
      chatType: 'group',
      triggerMessageId: 'om_root_a',
      replyInThread: false,
      requesterOpenId: 'ou_owner',
      rootTurnTaskId: 'rt_root_a'
    };
    tracker.recordTurnReplyContext('rt_root_a', groupACtx);
    tracker.markTurnActive(mainSession.id, 'rt_root_a');

    const taskA = await assistant.startTask({
      ownerSessionId: mainSession.id,
      title: '调研群 A 问题',
      agentId: 'claude',
      cwd: TEST_CWD,
      prompt: '调研'
    });
    expect(taskA.replyContext).toMatchObject({ chatId: 'oc_origin_group_a', replyInThread: false });
    tracker.clearTurnActive(mainSession.id, 'rt_root_a');

    // Side task completes -> triggers supervision dispatch with race against onTurnStart
    await assistant.reportTask(taskA.sessionId!, 'done', '调研完成，需要用户二选一');
    await assistant.flushNow();
    await vi.waitFor(() => expect(startOutcomePromise).toBeDefined());
    const startOutcome = await startOutcomePromise!;
    expect(startOutcome).toEqual({ tracked: true });

    const supTaskIdA = 'rt_sup_race_2'; // #1 was side task dispatch, #2 is supervision dispatch
    const askTextA = makeAskXml('ask_sup_group_a', '督办轮需要群 A 拍板？');
    syncRuntime.pushSessionEvent(mainSession.id, {
      id: 'ev_sup_a_u',
      sessionId: mainSession.id,
      sequence: 1,
      type: 'text',
      timestamp: now(),
      data: { role: 'user', text: '督办信号', taskId: supTaskIdA }
    });
    syncRuntime.pushSessionEvent(mainSession.id, {
      id: 'ev_sup_a_t',
      sessionId: mainSession.id,
      sequence: 2,
      type: 'text',
      timestamp: now(),
      data: { role: 'assistant', text: askTextA, taskId: supTaskIdA }
    });
    const supOutcomeA = await turnSync.handleTurnEvent({
      id: 'te_sup_a',
      sessionId: mainSession.id,
      sessionSource: 'assistant-main',
      taskId: supTaskIdA,
      taskOrigin: 'injected',
      kind: 'completed',
      summary: askTextA,
      timestamp: now()
    });
    expect(supOutcomeA).toMatchObject({ action: 'synced_card', chatId: 'oc_origin_group_a' });
    expect(sendPluginCalls).toHaveLength(1);
    expect(sendPluginCalls[0]).toMatchObject({ chatId: 'oc_origin_group_a' });
    // Handover group MUST NEVER receive anything
    expect(sendCardCalls.every(c => c.chatId === 'oc_origin_group_a')).toBe(true);
    expect(sendPluginCalls.every(c => c.chatId !== 'oc_other_handover')).toBe(true);

    // Case B: DM thread (p2p + replyInThread) supervision emits ConfirmAction -> replies inside originating DM thread
    const dmThreadCtx: ChannelReplyContext = {
      channel: 'lark',
      appId: bot.appId,
      chatId: 'oc_dm_thread_chat',
      chatType: 'p2p',
      triggerMessageId: 'om_dm_thr_anchor',
      threadId: 'omt_dm_thr_1',
      replyInThread: true,
      requesterOpenId: 'ou_owner',
      rootTurnTaskId: 'rt_root_dm_thr'
    };
    tracker.recordTurnReplyContext('rt_sup_dm_thr', dmThreadCtx, [taskA.id]);
    const confirmDmText = makeConfirmXml('cfm_sup_dm_thr', '私聊话题内确认发布');
    syncRuntime.pushSessionEvent(mainSession.id, {
      id: 'ev_sup_dm_u',
      sessionId: mainSession.id,
      sequence: 10,
      type: 'text',
      timestamp: now(),
      data: { role: 'user', text: '私聊话题督办', taskId: 'rt_sup_dm_thr' }
    });
    syncRuntime.pushSessionEvent(mainSession.id, {
      id: 'ev_sup_dm_t',
      sessionId: mainSession.id,
      sequence: 11,
      type: 'text',
      timestamp: now(),
      data: { role: 'assistant', text: confirmDmText, taskId: 'rt_sup_dm_thr' }
    });
    const supOutcomeDm = await turnSync.handleTurnEvent({
      id: 'te_sup_dm',
      sessionId: mainSession.id,
      sessionSource: 'assistant-main',
      taskId: 'rt_sup_dm_thr',
      taskOrigin: 'injected',
      kind: 'completed',
      summary: confirmDmText,
      timestamp: now()
    });
    expect(supOutcomeDm).toMatchObject({
      action: 'synced_card',
      chatId: 'oc_dm_thread_chat',
      chatType: 'p2p',
      threadId: 'omt_dm_thr_1'
    });
    expect(replyCardCalls.some(c => c.messageId === 'om_dm_thr_anchor' && c.replyInThread === true)).toBe(true);
    expect(replyPluginCalls.some(c => c.messageId === 'om_dm_thr_anchor' && c.replyInThread === true)).toBe(true);
  });

  it('propagates replyContext across multi-hop task families & watches, recovers across tracker restarts, and fails closed on mixed-chat / Web / non-Lark turns', async () => {
    const repos = createTestRepos();
    const bot = await seedMainRouteBot(repos, { appId: 'cli_multihop_229', quietReply: true });
    const mainSession = makeMainSession('ses_main_hop');
    await repos.sessions.save(mainSession);

    const tracker = new LarkTurnTracker();
    const syncRuntime = new FakeSyncRuntime();
    syncRuntime.addSession(mainSession);

    let sideSeq = 0;
    const dispatchedSupervisions: Array<{ runtimeTaskId: string; replyContext?: ChannelReplyContext; taskIds: string[] }> = [];
    const assistantRuntime = {
      onStatus: () => () => undefined,
      getSession: vi.fn(async (id: string) => repos.sessions.get(id)),
      start: vi.fn(async (input: { agentId: string; cwd?: string; source?: string; sourceId?: string }) => {
        const created = makeMainSession(`ses_hop_side_${++sideSeq}`, {
          source: input.source ?? 'side-chat',
          sourceId: input.sourceId,
          orchestratorMode: 'off'
        });
        await repos.sessions.save(created);
        return created;
      }),
      dispatch: vi.fn(async (id: string, prompt: string, _mode?: string, agentPrompt?: string, _risk?: unknown, origin?: string) => ({
        id: `rt_hop_${++sideSeq}`,
        sessionId: id,
        prompt,
        sentPrompt: agentPrompt ?? prompt,
        status: 'queued',
        origin,
        createdAt: now(),
        updatedAt: now()
      })),
      getTasks: vi.fn(async () => []),
      getEvents: vi.fn(async () => []),
      stop: vi.fn(async () => undefined)
    };

    const assistant = new AssistantService({
      databaseUrl: ':memory:',
      runtime: assistantRuntime as never,
      repos,
      notify: vi.fn(async () => true),
      resolveActiveReplyContext: sid => tracker.getActiveSessionReplyContext(sid),
      beginSupervisionDispatch: sid => tracker.beginSupervisionDispatch(sid),
      onSupervisionDispatched: info => {
        dispatchedSupervisions.push({
          runtimeTaskId: info.runtimeTaskId,
          replyContext: info.replyContext,
          taskIds: info.taskIds
        });
        if (info.replyContext?.channel === 'lark') {
          tracker.recordTurnReplyContext(info.runtimeTaskId, info.replyContext, info.taskIds);
        }
      }
    });
    cleanups.push(() => assistant.close());

    // Hop 1: Supervision turn 1 is active on mainSession with Group A's replyContext (no listener running!)
    const groupACtx: ChannelReplyContext = {
      channel: 'lark',
      appId: bot.appId,
      chatId: 'oc_hop_group_a',
      chatType: 'group',
      triggerMessageId: 'om_hop_root_a',
      replyInThread: false,
      requesterOpenId: 'ou_owner',
      rootTurnTaskId: 'rt_hop_root_a'
    };
    tracker.recordTurnReplyContext('rt_sup_hop_1', groupACtx);
    tracker.markTurnActive(mainSession.id, 'rt_sup_hop_1');

    // During supervision turn 1, main agent spawns Hop-2 Task AND registers a Watch
    const hop2Task = await assistant.startTask({
      ownerSessionId: mainSession.id,
      title: '第二跳子任务',
      agentId: 'claude',
      cwd: TEST_CWD,
      prompt: '继续深挖'
    });
    expect(hop2Task.replyContext).toMatchObject({ chatId: 'oc_hop_group_a', appId: bot.appId });

    const watchRecord = assistant.addWatch({
      ownerSessionId: mainSession.id,
      name: '监听群 A 指标',
      command: 'echo ok',
      cwd: TEST_CWD,
      every: '5m'
    });
    expect(watchRecord.replyContext).toMatchObject({ chatId: 'oc_hop_group_a', appId: bot.appId });

    // Also create a task from Group B and a Web task (no replyContext) for fail-closed tests
    const groupBCtx: ChannelReplyContext = {
      channel: 'lark',
      appId: bot.appId,
      chatId: 'oc_hop_group_b',
      chatType: 'group',
      triggerMessageId: 'om_hop_root_b',
      replyInThread: false,
      requesterOpenId: 'ou_owner',
      rootTurnTaskId: 'rt_hop_root_b'
    };
    tracker.recordTurnReplyContext('rt_sup_hop_b', groupBCtx);
    tracker.markTurnActive(mainSession.id, 'rt_sup_hop_b');
    const taskB = await assistant.startTask({
      ownerSessionId: mainSession.id,
      title: '群 B 子任务',
      agentId: 'claude',
      cwd: TEST_CWD,
      prompt: '群 B 任务'
    });
    expect(taskB.replyContext).toMatchObject({ chatId: 'oc_hop_group_b' });

    // Web turn active (no Lark replyContext recorded for rt_web_turn) -> strictly undefined even if legacy context existed
    tracker.markTurnActive(mainSession.id, 'rt_web_turn');
    expect(tracker.getActiveSessionReplyContext(mainSession.id)).toBeUndefined();
    const webTask = await assistant.startTask({
      ownerSessionId: mainSession.id,
      title: 'Web 任务',
      agentId: 'claude',
      cwd: TEST_CWD,
      prompt: 'Web 发起'
    });
    expect(webTask.replyContext).toBeUndefined();
    tracker.clearTurnActive(mainSession.id, 'rt_web_turn');

    // Simulate daemon restart: brand-new empty LarkTurnTracker!
    const restartedTracker = new LarkTurnTracker();
    const sendPluginCalls: Array<Record<string, unknown>> = [];
    const sendTextCalls: Array<Record<string, unknown>> = [];
    let msgSeq = 0;
    const larkService: LarkTurnSyncCardPort = {
      send: vi.fn(async () => ({ messageId: `om_s_${++msgSeq}`, chatId: '' })),
      update: vi.fn(async (i: any) => ({ messageId: i.messageId, chatId: '' })),
      sendText: vi.fn(async (i: any) => { sendTextCalls.push(i); return { messageId: `om_t_${++msgSeq}`, chatId: i.chatId ?? '' }; }),
      sendInteractiveCard: vi.fn(async (i: any) => { sendPluginCalls.push(i); return { messageId: `om_p_${++msgSeq}`, chatId: i.chatId ?? '' }; })
    };

    const restartedSync = new LarkTurnSyncService({
      runtime: syncRuntime,
      configRepository: repos.config,
      cardMappings: repos.channelMappings,
      turnTracker: restartedTracker,
      assistant,
      resolveService: async () => larkService,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    });

    // (1) Persisted LARK_TURN_REPLY_CONTEXT_CHANNEL restores routing after restart
    await repos.channelMappings.save({
      id: `${LARK_TURN_REPLY_CONTEXT_CHANNEL}:rt_persisted_after_restart`,
      channel: LARK_TURN_REPLY_CONTEXT_CHANNEL,
      externalId: 'rt_persisted_after_restart',
      sessionId: mainSession.id,
      extra: JSON.stringify({ replyContext: groupACtx, taskIds: [hop2Task.id] }),
      createdAt: now()
    });
    const askRestart = makeAskXml('ask_after_restart', '重启后恢复投递？');
    const resRestart = await restartedSync.handleTurnEvent({
      id: 'te_restart_1',
      sessionId: mainSession.id,
      sessionSource: 'assistant-main',
      taskId: 'rt_persisted_after_restart',
      taskOrigin: 'injected',
      kind: 'completed',
      summary: askRestart,
      timestamp: now()
    });
    expect(resRestart).toMatchObject({ action: 'synced_text', chatId: 'oc_hop_group_a' });
    expect(sendPluginCalls).toHaveLength(1);
    expect(sendPluginCalls[0]).toMatchObject({ chatId: 'oc_hop_group_a' });

    // (2) Unambiguous atask_* fallback restores routing when persisted mapping is absent
    syncRuntime.addTask({
      id: 'rt_inferred_hop2',
      sessionId: mainSession.id,
      prompt: `后台事项有新进展：${hop2Task.id}`,
      sentPrompt: `[AgentDock 自动督办信号]\n事项 ${hop2Task.id}`,
      status: 'completed',
      origin: 'injected',
      createdAt: now(),
      updatedAt: now()
    });
    const askInferred = makeAskXml('ask_inferred_hop2', '反查无歧义恢复？');
    const resInferred = await restartedSync.handleTurnEvent({
      id: 'te_inferred_1',
      sessionId: mainSession.id,
      sessionSource: 'assistant-main',
      taskId: 'rt_inferred_hop2',
      taskOrigin: 'injected',
      kind: 'completed',
      summary: askInferred,
      timestamp: now()
    });
    expect(resInferred).toMatchObject({ action: 'synced_text', chatId: 'oc_hop_group_a' });
    expect(sendPluginCalls).toHaveLength(2);
    expect(sendPluginCalls[1]).toMatchObject({ chatId: 'oc_hop_group_a' });

    // (3) Fail-closed: mixed-chat supervision prompt (Group A + Group B) MUST return unbound & send nothing!
    syncRuntime.addTask({
      id: 'rt_mixed_chats',
      sessionId: mainSession.id,
      prompt: `后台事项有新进展：${hop2Task.id} 与 ${taskB.id}`,
      sentPrompt: `[AgentDock 自动督办信号]\n${hop2Task.id}\n${taskB.id}`,
      status: 'completed',
      origin: 'injected',
      createdAt: now(),
      updatedAt: now()
    });
    const resMixed = await restartedSync.handleTurnEvent({
      id: 'te_mixed',
      sessionId: mainSession.id,
      sessionSource: 'assistant-main',
      taskId: 'rt_mixed_chats',
      taskOrigin: 'injected',
      kind: 'completed',
      summary: makeAskXml('ask_mixed_must_not_send', '绝不跨群发送'),
      timestamp: now()
    });
    expect(resMixed).toEqual({ action: 'skipped', reason: 'unbound' });
    expect(sendPluginCalls).toHaveLength(2);

    // (4) Fail-closed: Web-originated supervision prompt MUST return unbound & send nothing!
    syncRuntime.addTask({
      id: 'rt_web_sup',
      sessionId: mainSession.id,
      prompt: `后台事项有新进展：${webTask.id}`,
      sentPrompt: `[AgentDock 自动督办信号]\n${webTask.id}`,
      status: 'completed',
      origin: 'injected',
      createdAt: now(),
      updatedAt: now()
    });
    const resWeb = await restartedSync.handleTurnEvent({
      id: 'te_web',
      sessionId: mainSession.id,
      sessionSource: 'assistant-main',
      taskId: 'rt_web_sup',
      taskOrigin: 'injected',
      kind: 'completed',
      summary: makeAskXml('ask_web_must_not_send', 'Web 督办绝不泄漏'),
      timestamp: now()
    });
    expect(resWeb).toEqual({ action: 'skipped', reason: 'unbound' });
    expect(sendPluginCalls).toHaveLength(2);

    // (5) Non-Lark / avatar channel replyContext is strictly ignored (PR #220 compatibility)
    restartedTracker.recordTurnReplyContext('rt_avatar_turn', {
      channel: 'lark-avatar' as any,
      appId: bot.appId,
      chatId: 'oc_hop_group_a',
      chatType: 'group'
    });
    const resAvatar = await restartedSync.handleTurnEvent({
      id: 'te_avatar',
      sessionId: mainSession.id,
      sessionSource: 'assistant-main',
      taskId: 'rt_avatar_turn',
      taskOrigin: 'injected',
      kind: 'completed',
      summary: makeAskXml('ask_avatar_ignored', '替身轮次不走普通飞书同步'),
      timestamp: now()
    });
    expect(resAvatar).toEqual({ action: 'skipped', reason: 'unbound' });
    expect(sendPluginCalls).toHaveLength(2);
  });

  it('prevents multi-chat concurrent replyContext clobbering, queued-cancel clearing, and cross-chat supervision batch merging', async () => {
    const repos = createTestRepos();
    const bot = await seedMainRouteBot(repos, {
      appId: 'cli_concurrent_229',
      allowedUsers: ['ou_owner'],
      quietReply: true
    });
    const mainSession = makeMainSession('ses_main_concurrent');
    await repos.sessions.save(mainSession);

    const tracker = new LarkTurnTracker();
    const subscribers = new Map<string, Set<(ev: AgentEvent) => void>>();
    const allEvents = new Map<string, AgentEvent[]>();
    const emitEvent = (sid: string, ev: AgentEvent) => {
      allEvents.set(sid, [...(allEvents.get(sid) ?? []), ev]);
      for (const fn of subscribers.get(sid) ?? []) fn(ev);
    };

    let dispSeq = 0;
    const runtime = {
      start: vi.fn(async () => mainSession),
      getSession: vi.fn(async (id: string) => id === mainSession.id ? mainSession : undefined),
      getEvents: vi.fn(async (id: string) => allEvents.get(id) ?? []),
      getRecentEvents: vi.fn(async (id: string) => allEvents.get(id) ?? []),
      subscribe: vi.fn((id: string, fn: (ev: AgentEvent) => void) => {
        if (!subscribers.has(id)) subscribers.set(id, new Set());
        subscribers.get(id)!.add(fn);
        return () => subscribers.get(id)?.delete(fn);
      }),
      dispatch: vi.fn(async () => {
        const idx = ++dispSeq;
        if (idx === 1) {
          mainSession.state = 'thinking';
          return { id: 'rt_conc_a', status: 'running', queuedAhead: 0 };
        }
        return { id: `rt_conc_${idx}`, status: 'queued', queuedAhead: idx - 1 };
      }),
      send: vi.fn(async () => {}),
      interrupt: vi.fn(async () => {})
    };

    const replyPluginCalls: Array<Record<string, unknown>> = [];
    let mSeq = 0;
    const service = {
      addReaction: vi.fn(async () => ({ reactionId: `rx_${++mSeq}` })),
      deleteReaction: vi.fn(async () => {}),
      send: vi.fn(async () => ({ messageId: `om_s_${++mSeq}`, chatId: '' })),
      reply: vi.fn(async () => ({ messageId: `om_r_${++mSeq}`, chatId: '' })),
      update: vi.fn(async (i: any) => ({ messageId: i.messageId, chatId: '' })),
      sendText: vi.fn(async () => ({ messageId: `om_st_${++mSeq}`, chatId: '' })),
      replyText: vi.fn(async () => ({ messageId: `om_rt_${++mSeq}`, chatId: '' })),
      sendInteractiveCard: vi.fn(async () => ({ messageId: `om_sp_${++mSeq}`, chatId: '' })),
      replyInteractiveCard: vi.fn(async (i: any) => { replyPluginCalls.push(i); return { messageId: `om_rp_${++mSeq}`, chatId: '' }; }),
      getUserName: vi.fn(async () => 'Owner'),
      getChat: vi.fn(async (chatId: string) => ({ chatId, name: chatId, userCount: 2 })),
      listChats: vi.fn(async () => ({ items: [], hasMore: false })),
      getAppOwner: vi.fn(async () => ({ openId: 'ou_owner' }))
    };

    const coordinator = new LarkMessageCoordinator(
      runtime as any,
      service as any,
      { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      () => 0,
      'ou_bot',
      undefined,
      repos.channelMappings,
      repos.config,
      undefined,
      undefined,
      undefined,
      tracker,
      0,
      undefined,
      undefined,
      undefined,
      undefined,
      async () => mainSession
    );
    cleanups.push(() => coordinator.stop());

    // Group A starts running
    await coordinator.handle({
      messageId: 'om_conc_a',
      chatId: 'oc_conc_a',
      chatType: 'group',
      messageType: 'text',
      content: JSON.stringify({ text: '@bot 群 A 正在跑' }),
      senderOpenId: 'ou_owner',
      mentions: [{ key: '@bot', name: '主会话路由测试机器人', openId: 'ou_bot' }]
    }, bot);
    await vi.waitFor(() => expect(runtime.dispatch).toHaveBeenCalledTimes(1));
    expect(tracker.getActiveSessionReplyContext(mainSession.id)).toMatchObject({ chatId: 'oc_conc_a', rootTurnTaskId: 'rt_conc_a' });

    // Group B and Group C arrive while Group A is still running -> queued!
    await coordinator.handle({
      messageId: 'om_conc_b',
      chatId: 'oc_conc_b',
      chatType: 'group',
      messageType: 'text',
      content: JSON.stringify({ text: '@bot 群 B 排队' }),
      senderOpenId: 'ou_owner',
      mentions: [{ key: '@bot', name: '主会话路由测试机器人', openId: 'ou_bot' }]
    }, bot);
    await coordinator.handle({
      messageId: 'om_conc_c',
      chatId: 'oc_conc_c',
      chatType: 'group',
      messageType: 'text',
      content: JSON.stringify({ text: '@bot 群 C 排队' }),
      senderOpenId: 'ou_owner',
      mentions: [{ key: '@bot', name: '主会话路由测试机器人', openId: 'ou_bot' }]
    }, bot);
    await vi.waitFor(() => expect(runtime.dispatch).toHaveBeenCalledTimes(3));

    // Active reply context MUST still be Group A (never clobbered by queued Group B / C)
    expect(tracker.getActiveSessionReplyContext(mainSession.id)).toMatchObject({ chatId: 'oc_conc_a', rootTurnTaskId: 'rt_conc_a' });

    // Cancel queued Group B -> MUST NOT clear Group A's active reply context!
    emitEvent(mainSession.id, {
      id: 'ev_b_cancel',
      sessionId: mainSession.id,
      taskId: 'rt_conc_2',
      sequence: 1,
      type: 'task',
      timestamp: now(),
      data: { task: { id: 'rt_conc_2', status: 'cancelled' } }
    });
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(tracker.getActiveSessionReplyContext(mainSession.id)).toMatchObject({ chatId: 'oc_conc_a', rootTurnTaskId: 'rt_conc_a' });

    // Complete Group A -> emits AskUserQuestion strictly to om_conc_a
    emitEvent(mainSession.id, {
      id: 'ev_a_text',
      sessionId: mainSession.id,
      taskId: 'rt_conc_a',
      sequence: 2,
      type: 'text',
      timestamp: now(),
      data: { role: 'assistant', text: makeAskXml('ask_conc_a', '群 A 选项？'), taskId: 'rt_conc_a' }
    });
    emitEvent(mainSession.id, {
      id: 'ev_a_done',
      sessionId: mainSession.id,
      taskId: 'rt_conc_a',
      sequence: 3,
      type: 'task',
      timestamp: now(),
      data: { task: { id: 'rt_conc_a', status: 'completed' } }
    });
    await vi.waitFor(() => expect(replyPluginCalls).toHaveLength(1));
    expect(replyPluginCalls[0]).toMatchObject({ messageId: 'om_conc_a' });

    // Now Group C transitions to running -> active reply context switches strictly to Group C!
    emitEvent(mainSession.id, {
      id: 'ev_c_run',
      sessionId: mainSession.id,
      taskId: 'rt_conc_3',
      sequence: 4,
      type: 'task',
      timestamp: now(),
      data: { task: { id: 'rt_conc_3', status: 'running' } }
    });
    expect(tracker.getActiveSessionReplyContext(mainSession.id)).toMatchObject({ chatId: 'oc_conc_c', rootTurnTaskId: 'rt_conc_3' });

    emitEvent(mainSession.id, {
      id: 'ev_c_text',
      sessionId: mainSession.id,
      taskId: 'rt_conc_3',
      sequence: 5,
      type: 'text',
      timestamp: now(),
      data: { role: 'assistant', text: makeAskXml('ask_conc_c', '群 C 选项？'), taskId: 'rt_conc_3' }
    });
    emitEvent(mainSession.id, {
      id: 'ev_c_done',
      sessionId: mainSession.id,
      taskId: 'rt_conc_3',
      sequence: 6,
      type: 'task',
      timestamp: now(),
      data: { task: { id: 'rt_conc_3', status: 'completed' } }
    });
    await vi.waitFor(() => expect(replyPluginCalls).toHaveLength(2));
    expect(replyPluginCalls[1]).toMatchObject({ messageId: 'om_conc_c' });

    // Part 2: AssistantService queued supervision batch coalescing MUST NEVER merge across chats!
    const queuedTasks: TaskRecord[] = [];
    const replacedPrompts: Array<{ taskId: string; prompt: string }> = [];
    const supDispatches: Array<{ runtimeTaskId: string; chatId?: string; taskIds: string[] }> = [];
    let qSideSeq = 0;

    const busyMain = makeMainSession('ses_main_busy_q', { state: 'thinking' });
    await repos.sessions.save(busyMain);
    const busyRuntime = {
      onStatus: () => () => undefined,
      getSession: vi.fn(async (id: string) => id === busyMain.id ? busyMain : repos.sessions.get(id)),
      start: vi.fn(async (input: { agentId: string; cwd?: string; source?: string }) => {
        const s = makeMainSession(`ses_q_side_${++qSideSeq}`, { source: input.source ?? 'side-chat', orchestratorMode: 'off' });
        await repos.sessions.save(s);
        return s;
      }),
      dispatch: vi.fn(async (id: string, prompt: string, _mode?: string, agentPrompt?: string, _risk?: unknown, origin?: string) => {
        const rec: TaskRecord = {
          id: `rt_q_${++qSideSeq}`,
          sessionId: id,
          prompt,
          sentPrompt: agentPrompt ?? prompt,
          status: 'queued',
          origin,
          createdAt: now(),
          updatedAt: now()
        };
        if (id === busyMain.id) queuedTasks.push(rec);
        return rec;
      }),
      updateQueued: vi.fn(async (_sid: string, taskId: string, prompt: string, agentPrompt?: string) => {
        replacedPrompts.push({ taskId, prompt });
        const target = queuedTasks.find(t => t.id === taskId);
        if (target) {
          target.prompt = prompt;
          if (agentPrompt) target.sentPrompt = agentPrompt;
        }
        return target;
      }),
      getTasks: vi.fn(async (id: string) => id === busyMain.id ? [...queuedTasks] : []),
      getEvents: vi.fn(async () => []),
      stop: vi.fn(async () => undefined)
    };

    const busyAssistant = new AssistantService({
      databaseUrl: ':memory:',
      runtime: busyRuntime as never,
      repos,
      notify: vi.fn(async () => true),
      resolveActiveReplyContext: sid => tracker.getActiveSessionReplyContext(sid),
      onSupervisionDispatched: info => {
        supDispatches.push({
          runtimeTaskId: info.runtimeTaskId,
          chatId: info.replyContext?.chatId,
          taskIds: info.taskIds
        });
      }
    });
    cleanups.push(() => busyAssistant.close());

    // Spawn 2 tasks for Group A and 1 task for Group B
    tracker.recordTurnReplyContext('rt_ga', { channel: 'lark', appId: bot.appId, chatId: 'oc_q_a', chatType: 'group', replyInThread: false });
    tracker.markTurnActive(busyMain.id, 'rt_ga');
    const qa1 = await busyAssistant.startTask({ ownerSessionId: busyMain.id, title: '群 A-1', agentId: 'claude', cwd: TEST_CWD, prompt: 'a1' });
    const qa2 = await busyAssistant.startTask({ ownerSessionId: busyMain.id, title: '群 A-2', agentId: 'claude', cwd: TEST_CWD, prompt: 'a2' });

    tracker.recordTurnReplyContext('rt_gb', { channel: 'lark', appId: bot.appId, chatId: 'oc_q_b', chatType: 'group', replyInThread: false });
    tracker.markTurnActive(busyMain.id, 'rt_gb');
    const qb1 = await busyAssistant.startTask({ ownerSessionId: busyMain.id, title: '群 B-1', agentId: 'claude', cwd: TEST_CWD, prompt: 'b1' });
    tracker.clearTurnActive(busyMain.id, 'rt_gb');

    // 1) Signal from Group A -> creates queued supervision task for Group A
    await busyAssistant.reportTask(qa1.sessionId!, 'done', 'A1 完成');
    await busyAssistant.flushNow();
    // 2) Signal from Group B -> MUST create a SEPARATE queued supervision task for Group B (never merge into Group A!)
    await busyAssistant.reportTask(qb1.sessionId!, 'done', 'B1 完成');
    await busyAssistant.flushNow();
    // 3) Second signal from Group A -> MUST coalesce ONLY into Group A's queued supervision task (NOT Group B's!)
    await busyAssistant.reportTask(qa2.sessionId!, 'done', 'A2 完成');
    await busyAssistant.flushNow();

    const groupADispatch = supDispatches.find(d => d.chatId === 'oc_q_a');
    const groupBDispatch = supDispatches.find(d => d.chatId === 'oc_q_b');
    expect(groupADispatch).toBeDefined();
    expect(groupBDispatch).toBeDefined();
    expect(groupADispatch!.runtimeTaskId).not.toBe(groupBDispatch!.runtimeTaskId);
    // Coalescing replaced Group A's queued task, never Group B's
    expect(replacedPrompts.length).toBeGreaterThanOrEqual(1);
    expect(replacedPrompts.every(r => r.taskId === groupADispatch!.runtimeTaskId)).toBe(true);
    // And Group B's dispatch only ever contained qb1
    expect(supDispatches.filter(d => d.chatId === 'oc_q_b').every(d => d.taskIds.every(id => id === qb1.id))).toBe(true);
  });

  it('writes card callback answers back to shared main session idempotently, enforces owner guardrail without allowlist, and preserves isolated sessionRoute behavior', async () => {
    const repos = createTestRepos();
    // Main-route bot with NO allowlist -> only app owner (ou_owner) is allowed to interact with assistant-main!
    const mainBot = await seedMainRouteBot(repos, {
      appId: 'cli_cb_main_229',
      allowedUsers: [],
      allowedEmails: [],
      quietReply: false,
      reactionConfirmation: { enabled: true }
    });
    const isolatedBot = await seedMainRouteBot(repos, {
      appId: 'cli_cb_iso_229',
      sessionRoute: 'isolated',
      allowedUsers: [],
      quietReply: true
    });
    const mainSession = makeMainSession('ses_main_cb');
    await repos.sessions.save(mainSession);

    const outputPlugins = new OutputPluginService({
      config: repos.config,
      channelMappings: repos.channelMappings
    });

    const tracker = new LarkTurnTracker();
    const subscribers = new Map<string, Set<(ev: AgentEvent) => void>>();
    const allEvents = new Map<string, AgentEvent[]>();
    const emitEvent = (sid: string, ev: AgentEvent) => {
      allEvents.set(sid, [...(allEvents.get(sid) ?? []), ev]);
      for (const fn of subscribers.get(sid) ?? []) fn(ev);
    };

    const startedSessions: Session[] = [];
    const dispatchedCalls: Array<{ sessionId: string; prompt: string; agentPrompt?: string; origin?: string }> = [];
    let turnNo = 0;

    const runtime = {
      start: vi.fn(async (input: { agentId: string; source?: string; sourceId?: string }) => {
        const iso = makeMainSession(`ses_iso_${startedSessions.length + 1}`, {
          source: input.source ?? 'lark',
          sourceId: input.sourceId,
          orchestratorMode: 'off'
        });
        startedSessions.push(iso);
        await repos.sessions.save(iso);
        return iso;
      }),
      getSession: vi.fn(async (id: string) => {
        if (id === mainSession.id) return mainSession;
        return startedSessions.find(s => s.id === id);
      }),
      getEvents: vi.fn(async (id: string) => allEvents.get(id) ?? []),
      getRecentEvents: vi.fn(async (id: string) => allEvents.get(id) ?? []),
      subscribe: vi.fn((id: string, fn: (ev: AgentEvent) => void) => {
        if (!subscribers.has(id)) subscribers.set(id, new Set());
        subscribers.get(id)!.add(fn);
        return () => subscribers.get(id)?.delete(fn);
      }),
      dispatch: vi.fn(async (id: string, prompt: string, _mode?: string, agentPrompt?: string, _risk?: unknown, origin?: string) => {
        const idx = ++turnNo;
        const taskId = `rt_cb_${idx}`;
        dispatchedCalls.push({ sessionId: id, prompt, agentPrompt, origin });
        const replyText = idx === 1
          ? makeAskXml('ask_cb_root', '主会话第一问？')
          : idx === 2
            ? makeConfirmXml('cfm_cb_followup', '确认应用方案 A？')
            : idx === 3
              ? '已执行确认操作！'
              : makeAskXml('ask_iso_1', '独立会话问题？');
        setTimeout(() => {
          emitEvent(id, { id: `e_u_${idx}`, sessionId: id, taskId, sequence: idx * 4 + 1, type: 'text', timestamp: now(), data: { role: 'user', text: prompt, taskId } });
          emitEvent(id, { id: `e_r_${idx}`, sessionId: id, taskId, sequence: idx * 4 + 2, type: 'task', timestamp: now(), data: { task: { id: taskId, status: 'running' } } });
          emitEvent(id, { id: `e_t_${idx}`, sessionId: id, taskId, sequence: idx * 4 + 3, type: 'text', timestamp: now(), data: { role: 'assistant', text: replyText, taskId } });
          emitEvent(id, { id: `e_c_${idx}`, sessionId: id, taskId, sequence: idx * 4 + 4, type: 'task', timestamp: now(), data: { task: { id: taskId, status: 'completed', finalText: replyText } } });
        }, 5);
        return { id: taskId, status: 'running' };
      }),
      send: vi.fn(async () => {}),
      interrupt: vi.fn(async () => {})
    };

    const replyPluginCalls: Array<Record<string, unknown>> = [];
    const updatedInteractiveCards: Array<Record<string, unknown>> = [];
    let mSeq = 0;

    const service = {
      addReaction: vi.fn(async () => ({ reactionId: `rx_${++mSeq}` })),
      deleteReaction: vi.fn(async () => {}),
      send: vi.fn(async () => ({ messageId: `om_s_${++mSeq}`, chatId: 'oc_cb_group' })),
      reply: vi.fn(async () => ({ messageId: `om_r_${++mSeq}`, chatId: 'oc_cb_group' })),
      update: vi.fn(async (i: any) => ({ messageId: i.messageId, chatId: 'oc_cb_group' })),
      sendText: vi.fn(async () => ({ messageId: `om_st_${++mSeq}`, chatId: 'oc_cb_group' })),
      replyText: vi.fn(async () => ({ messageId: `om_rt_${++mSeq}`, chatId: 'oc_cb_group' })),
      sendInteractiveCard: vi.fn(async () => ({ messageId: `om_sp_${++mSeq}`, chatId: 'oc_cb_group' })),
      replyInteractiveCard: vi.fn(async (i: any) => { replyPluginCalls.push(i); return { messageId: `om_rp_${++mSeq}`, chatId: 'oc_cb_group' }; }),
      updateInteractiveCard: vi.fn(async (i: any) => { updatedInteractiveCards.push(i); return { messageId: i.messageId, chatId: 'oc_cb_group' }; }),
      getUserName: vi.fn(async () => 'Owner'),
      getChat: vi.fn(async (chatId: string) => ({ chatId, name: '协作群', userCount: 5 })),
      listChats: vi.fn(async () => ({ items: [], hasMore: false })),
      getAppOwner: vi.fn(async () => ({ openId: 'ou_owner' }))
    };

    const coordinator = new LarkMessageCoordinator(
      runtime as any,
      service as any,
      { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      () => 0,
      'ou_bot',
      undefined,
      repos.channelMappings,
      repos.config,
      undefined,
      outputPlugins,
      undefined,
      tracker,
      0,
      undefined,
      undefined,
      undefined,
      undefined,
      async () => mainSession
    );
    cleanups.push(() => coordinator.stop());

    // 1) Owner triggers main session in group thread -> receives AskUserQuestion card
    await coordinator.handle({
      messageId: 'om_cb_root',
      threadId: 'omt_cb_1',
      rootId: 'om_cb_root',
      chatId: 'oc_cb_group',
      chatType: 'group',
      messageType: 'text',
      content: JSON.stringify({ text: '@bot 启动方案评估' }),
      senderOpenId: 'ou_owner',
      mentions: [{ key: '@bot', name: '主会话路由测试机器人', openId: 'ou_bot' }]
    }, mainBot);

    await vi.waitFor(() => expect(replyPluginCalls).toHaveLength(1));
    const askCards = (await repos.channelMappings.list(LARK_ASK_CARD_CHANNEL)).map(m => JSON.parse(m.extra ?? '{}'));
    const askCard = askCards.find(c => c.questionId === 'ask_cb_root');
    expect(askCard).toBeDefined();

    // 2) Non-owner member tries to click card button -> REJECTED, zero dispatch to assistant-main!
    const strangerClick = await coordinator.handleAction(
      { action: LARK_ASK_ACTION_PICK, card_id: askCard.cardId, question_id: 'q1', option_value: 'opt_a' },
      'ou_stranger',
      { openMessageId: askCard.messageId, openChatId: 'oc_cb_group' }
    );
    expect(strangerClick.type).toBe('warning');
    expect(dispatchedCalls).toHaveLength(1);

    // 2b) Non-owner member tries to confirm via emoji reaction -> REJECTED, zero dispatch!
    const strangerReact = await coordinator.handleReaction({
      messageId: askCard.messageId,
      emojiType: 'THUMBSUP',
      operatorType: 'user',
      operatorId: 'ou_stranger',
      operatorIdentity: 'open_id'
    }, mainBot);
    expect(strangerReact).toMatchObject({ handled: true, outcome: 'ignored', reason: 'operator_not_allowed' });
    expect(dispatchedCalls).toHaveLength(1);

    // 3) App owner clicks option A -> writes back to ses_main_cb, locks card, routes follow-up ConfirmAction card back to same thread!
    const ownerClick = await coordinator.handleAction(
      { action: LARK_ASK_ACTION_PICK, card_id: askCard.cardId, question_id: 'q1', option_value: 'opt_a' },
      'ou_owner',
      { openMessageId: askCard.messageId, openChatId: 'oc_cb_group' }
    );
    expect(ownerClick.type).toBe('success');
    await vi.waitFor(() => expect(replyPluginCalls).toHaveLength(2));
    expect(dispatchedCalls[1]?.sessionId).toBe(mainSession.id);
    expect(replyPluginCalls[1]).toMatchObject({ messageId: 'om_cb_root', replyInThread: true });
    expect(updatedInteractiveCards.some(c => c.messageId === askCard.messageId)).toBe(true);

    // 4) Duplicate click on already-answered card -> idempotent (no 3rd dispatch!)
    const duplicateClick = await coordinator.handleAction(
      { action: LARK_ASK_ACTION_PICK, card_id: askCard.cardId, question_id: 'q1', option_value: 'opt_b' },
      'ou_owner',
      { openMessageId: askCard.messageId, openChatId: 'oc_cb_group' }
    );
    expect(duplicateClick.type).toBe('info');
    expect(dispatchedCalls).toHaveLength(2);

    // 5) Owner clicks ConfirmAction card -> writes decision back to ses_main_cb & locks card
    const confirmCards = (await repos.channelMappings.list(LARK_OUTPUT_PLUGIN_CARD_CHANNEL)).map(m => JSON.parse(m.extra ?? '{}'));
    const confirmCard = confirmCards.find(c => c.instanceId === 'cfm_cb_followup');
    expect(confirmCard).toBeDefined();
    const confirmClick = await coordinator.handleAction(
      { action: LARK_CONFIRM_ACTION_DECIDE, card_id: confirmCard.cardId, plugin_id: BUILTIN_CONFIRM_ACTION_PLUGIN_ID, decision: 'confirm' },
      'ou_owner',
      { openMessageId: confirmCard.messageId, openChatId: 'oc_cb_group' }
    );
    expect(confirmClick.type).toBe('success');
    await vi.waitFor(() => expect(dispatchedCalls).toHaveLength(3));
    expect(dispatchedCalls[2]?.sessionId).toBe(mainSession.id);

    // 6) Isolated sessionRoute continues to create its own session and deliver AskUserQuestion without touching mainSession
    await coordinator.handle({
      messageId: 'om_iso_1',
      chatId: 'oc_iso_group',
      chatType: 'group',
      messageType: 'text',
      content: JSON.stringify({ text: '@bot 独立会话测试' }),
      senderOpenId: 'ou_stranger',
      mentions: [{ key: '@bot', name: '主会话路由测试机器人', openId: 'ou_bot' }]
    }, isolatedBot);

    await vi.waitFor(() => expect(replyPluginCalls).toHaveLength(3));
    expect(startedSessions).toHaveLength(1);
    expect(dispatchedCalls[3]?.sessionId).toBe(startedSessions[0]!.id);
    expect(replyPluginCalls[2]).toMatchObject({ messageId: 'om_iso_1', replyInThread: false });
  });

  it('handles callbacks on supervision-emitted AskUserQuestion cards and concurrent multi-chat callbacks on shared assistant-main without cross-chat leakage', async () => {
    const repos = createTestRepos();
    const bot = await seedMainRouteBot(repos, {
      appId: 'cli_sup_cb_229',
      allowedUsers: ['ou_owner'],
      quietReply: true
    });
    const mainSession = makeMainSession('ses_main_sup_cb');
    await repos.sessions.save(mainSession);

    const outputPlugins = new OutputPluginService({
      config: repos.config,
      channelMappings: repos.channelMappings
    });
    const tracker = new LarkTurnTracker();
    const syncRuntime = new FakeSyncRuntime();
    syncRuntime.addSession(mainSession);

    const sentSyncPlugins: Array<Record<string, unknown>> = [];
    const sentFollowUpTexts: Array<Record<string, unknown>> = [];
    const replyFollowUpTexts: Array<Record<string, unknown>> = [];
    const sendFollowUpPlugins: Array<Record<string, unknown>> = [];
    const replyFollowUpPlugins: Array<Record<string, unknown>> = [];
    let msgId = 0;

    const larkService = {
      addReaction: vi.fn(async () => ({ reactionId: `rx_${++msgId}` })),
      deleteReaction: vi.fn(async () => {}),
      send: vi.fn(async (i: any) => ({ messageId: `om_sc_${++msgId}`, chatId: i.chatId ?? '' })),
      reply: vi.fn(async () => ({ messageId: `om_rc_${++msgId}`, chatId: '' })),
      update: vi.fn(async (i: any) => ({ messageId: i.messageId, chatId: '' })),
      sendText: vi.fn(async (i: any) => { sentFollowUpTexts.push(i); return { messageId: `om_st_${++msgId}`, chatId: i.chatId ?? '' }; }),
      replyText: vi.fn(async (i: any) => { replyFollowUpTexts.push(i); return { messageId: `om_rt_${++msgId}`, chatId: '' }; }),
      sendInteractiveCard: vi.fn(async (i: any) => {
        sentSyncPlugins.push(i);
        sendFollowUpPlugins.push(i);
        return { messageId: `om_sp_${++msgId}`, chatId: i.chatId ?? '' };
      }),
      replyInteractiveCard: vi.fn(async (i: any) => {
        replyFollowUpPlugins.push(i);
        return { messageId: `om_rp_${++msgId}`, chatId: '' };
      }),
      updateInteractiveCard: vi.fn(async (i: any) => ({ messageId: i.messageId, chatId: '' })),
      getUserName: vi.fn(async () => 'Owner'),
      getChat: vi.fn(async (chatId: string) => ({ chatId, name: `群-${chatId}`, userCount: 2 })),
      listChats: vi.fn(async () => ({ items: [], hasMore: false })),
      getAppOwner: vi.fn(async () => ({ openId: 'ou_owner' }))
    };

    const turnSync = new LarkTurnSyncService({
      runtime: syncRuntime,
      configRepository: repos.config,
      cardMappings: repos.channelMappings,
      turnTracker: tracker,
      outputPlugins,
      resolveService: async () => larkService as unknown as LarkTurnSyncCardPort,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    });

    // Two supervision turns on the SAME shared main session emit AskUserQuestion cards to Group A and Group B respectively
    tracker.recordTurnReplyContext('rt_sup_ga', {
      channel: 'lark',
      appId: bot.appId,
      chatId: 'oc_sup_cb_a',
      chatType: 'group',
      triggerMessageId: 'om_root_ga',
      replyInThread: false,
      requesterOpenId: 'ou_owner'
    });
    tracker.recordTurnReplyContext('rt_sup_gb', {
      channel: 'lark',
      appId: bot.appId,
      chatId: 'oc_sup_cb_b',
      chatType: 'group',
      triggerMessageId: 'om_root_gb',
      replyInThread: false,
      requesterOpenId: 'ou_owner'
    });

    await turnSync.handleTurnEvent({
      id: 'te_ga',
      sessionId: mainSession.id,
      sessionSource: 'assistant-main',
      taskId: 'rt_sup_ga',
      taskOrigin: 'injected',
      kind: 'completed',
      summary: makeAskXml('ask_sup_cb_a', '群 A 督办选择？'),
      timestamp: now()
    });
    await turnSync.handleTurnEvent({
      id: 'te_gb',
      sessionId: mainSession.id,
      sessionSource: 'assistant-main',
      taskId: 'rt_sup_gb',
      taskOrigin: 'injected',
      kind: 'completed',
      summary: makeAskXml('ask_sup_cb_b', '群 B 督办选择？'),
      timestamp: now()
    });

    expect(sentSyncPlugins).toHaveLength(2);
    expect(sentSyncPlugins[0]).toMatchObject({ chatId: 'oc_sup_cb_a' });
    expect(sentSyncPlugins[1]).toMatchObject({ chatId: 'oc_sup_cb_b' });

    const persistedAsk = (await repos.channelMappings.list(LARK_ASK_CARD_CHANNEL)).map(m => JSON.parse(m.extra ?? '{}'));
    const cardA = persistedAsk.find(c => c.questionId === 'ask_sup_cb_a');
    const cardB = persistedAsk.find(c => c.questionId === 'ask_sup_cb_b');
    expect(cardA?.chatId).toBe('oc_sup_cb_a');
    expect(cardB?.chatId).toBe('oc_sup_cb_b');

    // Now wire LarkMessageCoordinator to handle callbacks from BOTH cards!
    const subscribers = new Map<string, Set<(ev: AgentEvent) => void>>();
    const allEvents = new Map<string, AgentEvent[]>();
    const emitEvent = (sid: string, ev: AgentEvent) => {
      allEvents.set(sid, [...(allEvents.get(sid) ?? []), ev]);
      for (const fn of subscribers.get(sid) ?? []) fn(ev);
    };
    const dispatchedAgentPrompts: string[] = [];
    let cbSeq = 0;

    const coordRuntime = {
      start: vi.fn(async () => mainSession),
      getSession: vi.fn(async (id: string) => id === mainSession.id ? mainSession : undefined),
      getEvents: vi.fn(async (id: string) => allEvents.get(id) ?? []),
      getRecentEvents: vi.fn(async (id: string) => allEvents.get(id) ?? []),
      subscribe: vi.fn((id: string, fn: (ev: AgentEvent) => void) => {
        if (!subscribers.has(id)) subscribers.set(id, new Set());
        subscribers.get(id)!.add(fn);
        return () => subscribers.get(id)?.delete(fn);
      }),
      dispatch: vi.fn(async (id: string, prompt: string, _mode?: string, agentPrompt?: string) => {
        const idx = ++cbSeq;
        const taskId = `rt_sup_followup_${idx}`;
        dispatchedAgentPrompts.push(agentPrompt ?? prompt);
        const text = `收到回调 #${idx}`;
        setTimeout(() => {
          emitEvent(id, { id: `ef_u_${idx}`, sessionId: id, taskId, sequence: idx * 4 + 1, type: 'text', timestamp: now(), data: { role: 'user', text: prompt, taskId } });
          emitEvent(id, { id: `ef_r_${idx}`, sessionId: id, taskId, sequence: idx * 4 + 2, type: 'task', timestamp: now(), data: { task: { id: taskId, status: 'running' } } });
          emitEvent(id, { id: `ef_t_${idx}`, sessionId: id, taskId, sequence: idx * 4 + 3, type: 'text', timestamp: now(), data: { role: 'assistant', text, taskId } });
          emitEvent(id, { id: `ef_c_${idx}`, sessionId: id, taskId, sequence: idx * 4 + 4, type: 'task', timestamp: now(), data: { task: { id: taskId, status: 'completed', finalText: text } } });
        }, 5);
        return { id: taskId, status: 'running' };
      }),
      send: vi.fn(async () => {}),
      interrupt: vi.fn(async () => {})
    };

    const coordinator = new LarkMessageCoordinator(
      coordRuntime as any,
      larkService as any,
      { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      () => 0,
      'ou_bot',
      undefined,
      repos.channelMappings,
      repos.config,
      undefined,
      outputPlugins,
      undefined,
      tracker,
      0,
      undefined,
      undefined,
      undefined,
      undefined,
      async () => mainSession
    );
    cleanups.push(() => coordinator.stop());

    // Click card A in Group A, then click card B in Group B
    sentFollowUpTexts.length = 0;
    replyFollowUpTexts.length = 0;
    const clickA = await coordinator.handleAction(
      { action: LARK_ASK_ACTION_PICK, card_id: cardA.cardId, question_id: 'q1', option_value: 'opt_a' },
      'ou_owner',
      { openMessageId: cardA.messageId, openChatId: 'oc_sup_cb_a' }
    );
    expect(clickA.type).toBe('success');
    await vi.waitFor(() => expect(replyFollowUpTexts.length + sentFollowUpTexts.length).toBeGreaterThanOrEqual(1));

    const clickB = await coordinator.handleAction(
      { action: LARK_ASK_ACTION_PICK, card_id: cardB.cardId, question_id: 'q1', option_value: 'opt_b' },
      'ou_owner',
      { openMessageId: cardB.messageId, openChatId: 'oc_sup_cb_b' }
    );
    expect(clickB.type).toBe('success');
    await vi.waitFor(() => expect(replyFollowUpTexts.length + sentFollowUpTexts.length).toBeGreaterThanOrEqual(2));

    // Each group's callback MUST have injected its OWN chat_id (separate groupKey cache, zero cross-chat prompt clobbering!)
    expect(dispatchedAgentPrompts[0]).toContain('oc_sup_cb_a');
    expect(dispatchedAgentPrompts[1]).toContain('oc_sup_cb_b');
    // And quiet reply follow-ups targeted each card's own message/chat (never cross-sent)
    const allReplyTargets = [
      ...replyFollowUpTexts.map(r => r.messageId),
      ...sentFollowUpTexts.map(s => s.chatId)
    ];
    expect(allReplyTargets.some(target => target === cardA.messageId || target === 'oc_sup_cb_a')).toBe(true);
    expect(allReplyTargets.some(target => target === cardB.messageId || target === 'oc_sup_cb_b')).toBe(true);
    expect(sendFollowUpPlugins.length + replyFollowUpPlugins.length).toBeGreaterThanOrEqual(2);
  });
});
