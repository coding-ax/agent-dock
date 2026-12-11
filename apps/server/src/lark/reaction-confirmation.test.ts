import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRepositories } from '@agent-dock/agent-dock-storage';
import {
  BUILTIN_ASK_USER_QUESTION_PLUGIN_ID,
  BUILTIN_CONFIRM_ACTION_PLUGIN_ID,
  CONFIRM_ACTION_INTERACTION_ORIGIN,
  type AgentEvent,
  type AskUserQuestionSpec,
  type ConfirmActionSpec,
  type RepositoryBundle,
  type Session,
  type TaskRecoveryRecord
} from '@agent-dock/agent-dock-shared';
import { setActiveServerLocaleForTest } from '../locale-service.js';
import { OutputPluginService } from '../output-plugins/service.js';
import { TaskRecoveryService } from '../task-recovery/service.js';
import { LarkAvatarService, type LarkAvatarRuntime } from '../lark-avatar/service.js';
import { LarkAvatarStore } from '../lark-avatar/store.js';
import {
  defaultHighRiskPattern,
  saveLarkConfig,
  type StoredLarkConfig
} from './config.js';
import {
  LarkMessageCoordinator,
  parseLarkReactionEvent,
  type LarkListenerPool,
  type LarkReactionEvent,
  type LarkRuntime
} from './listener.js';
import {
  defaultLarkReactionConfirmationConfig,
  evaluateReactionConfirmationPreflight,
  formatReactionConfirmationAckText,
  normalizeConfirmationEmoji,
  resolveAskUserQuestionReactionAction,
  resolveReactionConfirmationIntent,
  validateLarkReactionConfirmationConfigInput
} from './reaction-confirmation.js';
import { registerLarkRoutes } from './routes.js';
import type { LarkCardService } from './service.js';
import { LarkTurnTracker, larkSyncCardChannel } from './turn-tracker.js';

const bundles: RepositoryBundle[] = [];
const coordinators: LarkMessageCoordinator[] = [];
const avatarStores: LarkAvatarStore[] = [];
const avatarServices: LarkAvatarService[] = [];
const recoveryServices: TaskRecoveryService[] = [];
const fastifyApps: ReturnType<typeof Fastify>[] = [];

function createBundle(): RepositoryBundle {
  const bundle = createRepositories(':memory:');
  bundles.push(bundle);
  return bundle;
}

afterEach(async () => {
  setActiveServerLocaleForTest(undefined);
  vi.restoreAllMocks();
  for (const app of fastifyApps.splice(0)) await app.close();
  for (const coordinator of coordinators.splice(0)) coordinator.stop();
  for (const svc of recoveryServices.splice(0)) await svc.close();
  for (const svc of avatarServices.splice(0)) await svc.close();
  for (const store of avatarStores.splice(0)) store.close();
  for (const bundle of bundles.splice(0)) bundle.close();
});

const silentLog = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn()
};

const baseConfig = (overrides: Partial<StoredLarkConfig> = {}): StoredLarkConfig => ({
  appId: 'cli_test_bot',
  appSecret: 'secret_test',
  name: '测试机器人',
  preInjectPrompt: '',
  listening: true,
  groupToolsEnabled: false,
  groupToolsAllowSend: false,
  groupSessionScope: 'chat',
  pushIntervalMs: 1_000,
  hideTraceOnComplete: true,
  quietReply: false,
  mentionOnProgressCard: false,
  allowedUsers: [],
  allowedEmails: [],
  allowedBots: [],
  peerBotsAllowed: true,
  highRiskAllowedUsers: [],
  highRiskAllowedEmails: [],
  highRiskPattern: defaultHighRiskPattern,
  gateEnabled: false,
  softGateEnabled: false,
  hardGateEnabled: false,
  hookTrustConfirmed: false,
  ...overrides
});

const sampleConfirmSpec: ConfirmActionSpec = {
  id: 'confirm_deploy_1',
  title: '确认发布到生产环境',
  summary: '将构建产物推送到生产集群',
  risk: 'high',
  confirmLabel: '确认执行',
  cancelLabel: '取消',
  allowComment: true,
  details: [{ label: '目标环境', value: 'production' }],
  command: 'pnpm run deploy:prod'
};

const sampleRecommendedAskSpec: AskUserQuestionSpec = {
  id: 'ask_branch_1',
  title: '确认合并策略',
  questions: [
    {
      id: 'q1',
      prompt: '是否使用 Squash Merge 合并？',
      multi: false,
      allowOther: false,
      options: [
        { value: 'squash', label: 'Squash Merge', recommended: true },
        { value: 'rebase', label: 'Rebase Merge', recommended: false }
      ]
    }
  ]
};

const sampleAmbiguousAskSpec: AskUserQuestionSpec = {
  id: 'ask_ambiguous_1',
  title: '选择数据库',
  questions: [
    {
      id: 'q1',
      prompt: '请选择目标数据库',
      multi: false,
      allowOther: false,
      options: [
        { value: 'pg', label: 'PostgreSQL', recommended: false },
        { value: 'mysql', label: 'MySQL', recommended: false }
      ]
    }
  ]
};

function createFakeRuntime(initialSession?: Partial<Session>) {
  const session: Session = {
    id: initialSession?.id ?? 'ses_confirm_1',
    runId: initialSession?.runId ?? 'run_confirm_1',
    title: '飞书测试会话',
    agentId: 'codex',
    cwd: '/tmp/work',
    state: 'idle',
    permissionMode: 'full-trust',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...initialSession
  };
  const sessions = new Map<string, Session>([[session.id, session]]);
  const listeners = new Map<string, Set<(event: AgentEvent) => void>>();
  const dispatched: Array<{
    sessionId: string;
    prompt: string;
    mode?: string;
    agentPrompt?: string;
    origin?: string;
    clientMessageId?: string;
  }> = [];
  const resolvedPermissions: Array<{ sessionId: string; permissionId: string; approved: boolean }> = [];
  let seq = 0;

  const runtime: LarkRuntime = {
    async listAgents() { return []; },
    async listSessions() { return [...sessions.values()]; },
    async getSession(id: string) { return sessions.get(id); },
    async start(input) {
      const created: Session = {
        id: `ses_${++seq}`,
        title: '新建会话',
        agentId: input.agentId,
        cwd: input.cwd ?? '/tmp',
        state: 'idle',
        permissionMode: input.permissionMode ?? 'full-trust',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      };
      sessions.set(created.id, created);
      return created;
    },
    async send() { return {}; },
    async dispatch(sessionId, prompt, mode, agentPrompt, _risk, origin, clientMessageId) {
      const taskId = `task_${++seq}`;
      dispatched.push({ sessionId, prompt, mode, agentPrompt, origin, clientMessageId });
      return { id: taskId, status: 'queued' };
    },
    async interrupt() {},
    async resolvePermission(sessionId, permissionId, approved) {
      resolvedPermissions.push({ sessionId, permissionId, approved });
      return { ok: true };
    },
    subscribe(sessionId, listener) {
      let set = listeners.get(sessionId);
      if (!set) { set = new Set(); listeners.set(sessionId, set); }
      set.add(listener);
      return () => { set?.delete(listener); };
    }
  };

  return {
    session,
    sessions,
    runtime,
    dispatched,
    resolvedPermissions,
    emit(sessionId: string, event: AgentEvent) {
      for (const listener of listeners.get(sessionId) ?? []) {
        listener(event);
      }
    }
  };
}

function createFakeLarkService() {
  const sentCards: Array<Record<string, unknown>> = [];
  const updatedCards: Array<{ messageId: string; card: Record<string, unknown> }> = [];
  const ackReplies: Array<{ messageId: string; sentMessageId: string; text: string; replyInThread?: boolean; idempotencyKey?: string }> = [];
  let msgSeq = 0;

  const service = {
    async send() { return { messageId: `om_card_${++msgSeq}`, chatId: 'oc_group_1' }; },
    async reply() { return { messageId: `om_reply_card_${++msgSeq}`, chatId: 'oc_group_1' }; },
    async update() {},
    async sendInteractiveCard(input: { card: Record<string, unknown>; chatId?: string }) {
      const messageId = `om_interactive_${++msgSeq}`;
      sentCards.push({ messageId, ...input });
      return { messageId, chatId: input.chatId ?? 'oc_group_1' };
    },
    async replyInteractiveCard(input: { messageId: string; card: Record<string, unknown> }) {
      const messageId = `om_interactive_${++msgSeq}`;
      sentCards.push({ messageId, ...input });
      return { messageId, chatId: 'oc_group_1' };
    },
    async updateInteractiveCard(input: { messageId: string; card: Record<string, unknown> }) {
      updatedCards.push({ messageId: input.messageId, card: input.card });
    },
    async sendText() { return { messageId: `om_text_${++msgSeq}`, chatId: 'oc_group_1' }; },
    replyText: vi.fn(async (input: { messageId: string; text: string; replyInThread?: boolean; idempotencyKey?: string }) => {
      const sentMessageId = `om_ack_${++msgSeq}`;
      ackReplies.push({ ...input, sentMessageId });
      return { messageId: sentMessageId, chatId: 'oc_group_1' };
    }),
    async addReaction() { return { messageId: 'om_1', reactionId: 'react_1', emojiType: 'OK' }; },
    async deleteReaction() {},
    async getUserName(openId: string) {
      return openId === 'ou_alice' ? '张三' : openId === 'ou_bob' ? '李四' : openId;
    },
    async getUserEmails() { return []; },
    async resolveChatUsersByNames() { return []; }
  } as unknown as LarkCardService & { replyText: ReturnType<typeof vi.fn> };

  return { service, sentCards, updatedCards, ackReplies };
}

describe('Reaction confirmation pure logic (Issue #76)', () => {
  it('parses im.message.reaction.created_v1 events cleanly for users, bots, and incomplete payloads', () => {
    expect(parseLarkReactionEvent({
      message_id: 'om_bot_1',
      reaction_type: { emoji_type: 'DONE' },
      operator_type: 'user',
      user_id: { open_id: 'ou_alice' },
      action_time: '1767225600000'
    })).toEqual({
      messageId: 'om_bot_1',
      emojiType: 'DONE',
      operatorType: 'user',
      operatorId: 'ou_alice',
      operatorIdentity: 'open_id',
      actionTime: '1767225600000'
    });

    expect(parseLarkReactionEvent({
      message_id: 'om_bot_1',
      reaction_type: { emoji_type: 'CROSS' },
      operator_type: 'app',
      app_id: 'cli_self'
    })).toMatchObject({
      messageId: 'om_bot_1',
      emojiType: 'CROSS',
      operatorType: 'app',
      operatorId: 'cli_self',
      operatorIdentity: 'app_id'
    });

    expect(parseLarkReactionEvent({ message_id: 'om_only' })).toBeUndefined();
    expect(parseLarkReactionEvent(null)).toBeUndefined();
  });

  it('normalizes and maps default affirmative and negative emojis (including case variants and Unicode)', () => {
    expect(normalizeConfirmationEmoji(':done:')).toBe('DONE');
    expect(normalizeConfirmationEmoji('thumbsup')).toBe('THUMBSUP');
    expect(normalizeConfirmationEmoji('checkmark')).toBe('CheckMark');
    expect(normalizeConfirmationEmoji('cross')).toBe('CROSS');
    expect(normalizeConfirmationEmoji('no')).toBe('NO');
    expect(normalizeConfirmationEmoji('👎')).toBe('ThumbsDown');
    expect(normalizeConfirmationEmoji('🚫')).toBe('NO');
    expect(normalizeConfirmationEmoji('❌')).toBe('CrossMark');

    for (const code of ['DONE', 'done', 'THUMBSUP', '👍', 'OK', '👌', 'CheckMark', '✔️']) {
      expect(resolveReactionConfirmationIntent(code), code).toMatchObject({ intent: 'confirm' });
    }
    for (const code of ['CrossMark', '❌', 'CROSS', 'cross', 'NO', 'no', 'ThumbsDown', '👎', '🚫']) {
      expect(resolveReactionConfirmationIntent(code), code).toMatchObject({ intent: 'reject' });
    }
    for (const code of ['SMILE', 'LAUGH', 'HEART', 'Fire', 'CLAP', 'WOW']) {
      expect(resolveReactionConfirmationIntent(code), code).toBeUndefined();
    }
  });

  it('supports custom emoji configs and disabling negative emojis', () => {
    const custom = validateLarkReactionConfirmationConfigInput({
      confirmEmojis: ['DONE'],
      rejectEmojis: []
    });
    expect(resolveReactionConfirmationIntent('DONE', custom)).toEqual({ intent: 'confirm', emoji: 'DONE' });
    expect(resolveReactionConfirmationIntent('THUMBSUP', custom)).toBeUndefined();
    expect(resolveReactionConfirmationIntent('CROSS', custom)).toBeUndefined();
  });

  it('filters disabled config, bot/app reactions, self-bot open_id, and unmapped emojis in preflight', () => {
    const userEvent: LarkReactionEvent = {
      messageId: 'om_1',
      emojiType: 'DONE',
      operatorType: 'user',
      operatorId: 'ou_alice',
      operatorIdentity: 'open_id'
    };

    expect(evaluateReactionConfirmationPreflight({
      event: userEvent,
      config: { ...defaultLarkReactionConfirmationConfig, enabled: false }
    })).toEqual({ ok: false, reason: 'disabled' });

    expect(evaluateReactionConfirmationPreflight({
      event: { ...userEvent, operatorType: 'bot' }
    })).toEqual({ ok: false, reason: 'bot_reaction' });

    expect(evaluateReactionConfirmationPreflight({
      event: { ...userEvent, operatorType: 'app' }
    })).toEqual({ ok: false, reason: 'bot_reaction' });

    expect(evaluateReactionConfirmationPreflight({
      event: { ...userEvent, operatorId: 'ou_bot_self' },
      botOpenId: 'ou_bot_self'
    })).toEqual({ ok: false, reason: 'self_bot_reaction' });

    expect(evaluateReactionConfirmationPreflight({
      event: { ...userEvent, emojiType: 'SMILE' }
    })).toEqual({ ok: false, reason: 'emoji_not_mapped' });

    expect(evaluateReactionConfirmationPreflight({ event: userEvent })).toMatchObject({
      ok: true,
      intent: 'confirm',
      emoji: 'DONE'
    });
  });

  it('maps unambiguous AskUserQuestion cards safely without guessing on multi-option cards', () => {
    expect(resolveAskUserQuestionReactionAction(sampleRecommendedAskSpec, 'confirm')).toEqual({
      ok: true,
      interaction: {
        answers: [{
          questionId: 'q1',
          prompt: '是否使用 Squash Merge 合并？',
          selectedValues: ['squash'],
          selectedLabels: ['Squash Merge']
        }]
      }
    });
    expect(resolveAskUserQuestionReactionAction(sampleAmbiguousAskSpec, 'confirm')).toEqual({
      ok: false,
      reason: 'ambiguous_question_card'
    });
    expect(resolveAskUserQuestionReactionAction(sampleAmbiguousAskSpec, 'reject')).toEqual({
      ok: true,
      interaction: { skip: true }
    });
  });

  it('formats bilingual thread acknowledgment messages cleanly', () => {
    expect(formatReactionConfirmationAckText({ actorName: '张三', intent: 'confirm', emoji: 'DONE', locale: 'zh-CN' }))
      .toBe('✅ 张三 已确认（DONE）');
    expect(formatReactionConfirmationAckText({ actorName: 'Alice', intent: 'confirm', emoji: 'DONE', locale: 'en-US' }))
      .toBe('✅ Alice confirmed (DONE).');
    expect(formatReactionConfirmationAckText({ actorName: 'Alice', intent: 'reject', emoji: 'CROSS', locale: 'en-US' }))
      .toBe('❌ Alice cancelled (CROSS).');
  });
});

describe('LarkMessageCoordinator.handleReaction end-to-end confirmation flows', () => {
  it('resolves a pending builtin:confirm-action card via DONE reaction, locks the card, dispatches turn, posts thread ack, and ignores duplicates', async () => {
    setActiveServerLocaleForTest('zh-CN');
    const bundle = createBundle();
    const { session, runtime, dispatched } = createFakeRuntime();
    const { service, updatedCards, ackReplies } = createFakeLarkService();
    const outputPlugins = new OutputPluginService({
      config: bundle.config,
      channelMappings: bundle.channelMappings,
      runtime: {
        async getSession(id) { return runtime.getSession(id); },
        async dispatch(id, prompt, mode, agentPrompt, riskPolicy, origin, clientMessageId) {
          return runtime.dispatch!(id, prompt, mode, agentPrompt, riskPolicy, origin, clientMessageId);
        }
      }
    });
    const turnTracker = new LarkTurnTracker();
    const coordinator = new LarkMessageCoordinator(
      runtime,
      service,
      silentLog,
      Math.random,
      'ou_bot_self',
      async () => false,
      bundle.channelMappings,
      undefined,
      undefined,
      outputPlugins,
      undefined,
      turnTracker,
      0
    );
    coordinators.push(coordinator);
    const config = baseConfig();

    const pushed = await coordinator.pushOutputPluginCard({
      config,
      sessionId: session.id,
      chatId: 'oc_group_1',
      chatType: 'group',
      pluginId: BUILTIN_CONFIRM_ACTION_PLUGIN_ID,
      spec: sampleConfirmSpec
    });
    expect(pushed?.messageId).toBeTruthy();

    const first = await coordinator.handleReaction({
      messageId: pushed!.messageId,
      emojiType: 'DONE',
      operatorType: 'user',
      operatorId: 'ou_alice',
      operatorIdentity: 'open_id',
      actionTime: '1767225600001'
    }, config);

    expect(first).toMatchObject({
      handled: true,
      outcome: 'confirmed',
      targetKind: 'confirm_action_card',
      intent: 'confirm',
      emoji: 'DONE',
      messageId: pushed!.messageId,
      sessionId: session.id,
      acked: true
    });
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]).toMatchObject({
      sessionId: session.id,
      origin: CONFIRM_ACTION_INTERACTION_ORIGIN
    });
    expect(dispatched[0]!.prompt).toContain('"decision":"confirm"');
    expect(updatedCards).toHaveLength(1);
    expect(updatedCards[0]!.messageId).toBe(pushed!.messageId);
    expect(ackReplies).toHaveLength(1);
    expect(ackReplies[0]).toMatchObject({
      messageId: pushed!.messageId,
      text: '✅ 张三 已确认（DONE）',
      replyInThread: true
    });
    // 回执消息本身不进入可确认机器人消息映射，防止对回执再次加表情形成循环
    const ackMessageId = ackReplies[0]!.sentMessageId;
    expect(turnTracker.isOutboundMessage(ackMessageId)).toBe(true);
    expect(turnTracker.getBotMessage(ackMessageId)).toBeUndefined();

    // 重复反应（同人同表情、同人换表情、他人补表情）均必须幂等忽略，不重复派发、不重复回执
    const dupSame = await coordinator.handleReaction({
      messageId: pushed!.messageId,
      emojiType: 'DONE',
      operatorType: 'user',
      operatorId: 'ou_alice',
      operatorIdentity: 'open_id',
      actionTime: '1767225600002'
    }, config);
    expect(dupSame).toMatchObject({ handled: true, outcome: 'ignored', reason: 'already_resolved' });

    const dupOther = await coordinator.handleReaction({
      messageId: pushed!.messageId,
      emojiType: 'CROSS',
      operatorType: 'user',
      operatorId: 'ou_bob',
      operatorIdentity: 'open_id',
      actionTime: '1767225600003'
    }, config);
    expect(dupOther).toMatchObject({ handled: true, outcome: 'ignored', reason: 'already_resolved' });
    expect(dispatched).toHaveLength(1);
    expect(ackReplies).toHaveLength(1);

    // 卡片按钮后置点击也同样命中幂等锁定，不重复派发
    const laterButton = await coordinator.handleAction({
      action: 'confirm_action_decide',
      plugin_id: BUILTIN_CONFIRM_ACTION_PLUGIN_ID,
      card_id: pushed!.cardId,
      decision: 'cancel'
    }, 'ou_bob');
    expect(laterButton.type).toBe('info');
    expect(dispatched).toHaveLength(1);

    // 对回执消息本身加表情必须被忽略（非目标消息）
    const reactToAck = await coordinator.handleReaction({
      messageId: ackMessageId,
      emojiType: 'DONE',
      operatorType: 'user',
      operatorId: 'ou_alice',
      operatorIdentity: 'open_id'
    }, config);
    expect(reactToAck).toMatchObject({ handled: false, outcome: 'ignored', reason: 'not_target_message' });
  });

  it('resolves a builtin:confirm-action card as cancelled via negative emoji (CROSS/NO) and survives coordinator restart via cardMappings', async () => {
    setActiveServerLocaleForTest('en-US');
    const bundle = createBundle();
    const { session, runtime, dispatched } = createFakeRuntime();
    const { service, updatedCards, ackReplies } = createFakeLarkService();
    const outputPlugins = new OutputPluginService({ config: bundle.config, channelMappings: bundle.channelMappings });

    const firstCoordinator = new LarkMessageCoordinator(
      runtime,
      service,
      silentLog,
      Math.random,
      'ou_bot_self',
      async () => false,
      bundle.channelMappings,
      undefined,
      undefined,
      outputPlugins,
      undefined,
      new LarkTurnTracker(),
      0
    );
    coordinators.push(firstCoordinator);
    const config = baseConfig();
    const pushed = await firstCoordinator.pushOutputPluginCard({
      config,
      sessionId: session.id,
      chatId: 'oc_group_1',
      chatType: 'group',
      pluginId: BUILTIN_CONFIRM_ACTION_PLUGIN_ID,
      spec: sampleConfirmSpec
    });
    firstCoordinator.stop();

    // 模拟进程重启：新建空内存缓存的 coordinator，从 SQLite cardMappings 反查卡片并响应负向表情
    const restartedCoordinator = new LarkMessageCoordinator(
      runtime,
      service,
      silentLog,
      Math.random,
      'ou_bot_self',
      async () => false,
      bundle.channelMappings,
      undefined,
      undefined,
      outputPlugins,
      undefined,
      new LarkTurnTracker(),
      0
    );
    coordinators.push(restartedCoordinator);

    const res = await restartedCoordinator.handleReaction({
      messageId: pushed!.messageId,
      emojiType: 'CROSS',
      operatorType: 'user',
      operatorId: 'ou_alice',
      operatorIdentity: 'open_id'
    }, config);

    expect(res).toMatchObject({
      handled: true,
      outcome: 'rejected',
      targetKind: 'confirm_action_card',
      intent: 'reject',
      emoji: 'CROSS',
      acked: true
    });
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]!.prompt).toContain('"decision":"cancel"');
    expect(updatedCards).toHaveLength(1);
    expect(ackReplies[0]!.text).toBe('❌ 张三 cancelled (CROSS).');
  });

  it('prevents concurrent duplicate reactions on the same confirm-action card', async () => {
    const bundle = createBundle();
    const { session, runtime, dispatched } = createFakeRuntime();
    const { service, ackReplies } = createFakeLarkService();
    const outputPlugins = new OutputPluginService({ config: bundle.config, channelMappings: bundle.channelMappings });
    const coordinator = new LarkMessageCoordinator(
      runtime,
      service,
      silentLog,
      Math.random,
      'ou_bot_self',
      async () => false,
      bundle.channelMappings,
      undefined,
      undefined,
      outputPlugins,
      undefined,
      new LarkTurnTracker(),
      0
    );
    coordinators.push(coordinator);
    const config = baseConfig();
    const pushed = await coordinator.pushOutputPluginCard({
      config,
      sessionId: session.id,
      chatId: 'oc_group_1',
      chatType: 'group',
      pluginId: BUILTIN_CONFIRM_ACTION_PLUGIN_ID,
      spec: sampleConfirmSpec
    });

    const [r1, r2] = await Promise.all([
      coordinator.handleReaction({
        messageId: pushed!.messageId,
        emojiType: 'DONE',
        operatorType: 'user',
        operatorId: 'ou_alice',
        operatorIdentity: 'open_id'
      }, config),
      coordinator.handleReaction({
        messageId: pushed!.messageId,
        emojiType: 'THUMBSUP',
        operatorType: 'user',
        operatorId: 'ou_bob',
        operatorIdentity: 'open_id'
      }, config)
    ]);

    const outcomes = [r1.outcome, r2.outcome].sort();
    expect(outcomes).toEqual(['confirmed', 'ignored']);
    expect(dispatched).toHaveLength(1);
    expect(ackReplies).toHaveLength(1);
  });

  it('enforces operator allowlist & fail-closed non-open_id filtering without consuming the confirmation lock', async () => {
    const bundle = createBundle();
    const { session, runtime, dispatched } = createFakeRuntime();
    const { service, ackReplies } = createFakeLarkService();
    const outputPlugins = new OutputPluginService({ config: bundle.config, channelMappings: bundle.channelMappings });
    const coordinator = new LarkMessageCoordinator(
      runtime,
      service,
      silentLog,
      Math.random,
      'ou_bot_self',
      async () => false,
      bundle.channelMappings,
      undefined,
      undefined,
      outputPlugins,
      undefined,
      new LarkTurnTracker(),
      0
    );
    coordinators.push(coordinator);
    const restrictedConfig = baseConfig({
      allowedUsers: [{ openId: 'ou_alice', name: '张三' }]
    });

    const pushed = await coordinator.pushOutputPluginCard({
      config: restrictedConfig,
      sessionId: session.id,
      chatId: 'oc_group_1',
      chatType: 'group',
      pluginId: BUILTIN_CONFIRM_ACTION_PLUGIN_ID,
      spec: sampleConfirmSpec
    });

    // 非白名单用户被拦截
    const stranger = await coordinator.handleReaction({
      messageId: pushed!.messageId,
      emojiType: 'DONE',
      operatorType: 'user',
      operatorId: 'ou_stranger',
      operatorIdentity: 'open_id'
    }, restrictedConfig);
    expect(stranger).toMatchObject({ handled: true, outcome: 'ignored', reason: 'operator_not_allowed' });

    // 非 open_id（仅 user_id）在受限白名单下必须 fail-closed
    const unresolved = await coordinator.handleReaction({
      messageId: pushed!.messageId,
      emojiType: 'DONE',
      operatorType: 'user',
      operatorId: 'u_12345',
      operatorIdentity: 'user_id'
    }, restrictedConfig);
    expect(unresolved).toMatchObject({ handled: true, outcome: 'ignored', reason: 'operator_not_allowed' });
    expect(dispatched).toHaveLength(0);
    expect(ackReplies).toHaveLength(0);

    // 白名单授权用户随后仍可正常确认
    const authorized = await coordinator.handleReaction({
      messageId: pushed!.messageId,
      emojiType: 'OK',
      operatorType: 'user',
      operatorId: 'ou_alice',
      operatorIdentity: 'open_id'
    }, restrictedConfig);
    expect(authorized).toMatchObject({ handled: true, outcome: 'confirmed', emoji: 'OK' });
    expect(dispatched).toHaveLength(1);
  });

  it('handles AskUserQuestion cards safely: picks unique recommended option on confirm, skips on reject, ignores ambiguous multi-option confirm', async () => {
    const bundle = createBundle();
    const { session, runtime, dispatched } = createFakeRuntime();
    const { service, ackReplies } = createFakeLarkService();
    const outputPlugins = new OutputPluginService({ config: bundle.config, channelMappings: bundle.channelMappings });
    const coordinator = new LarkMessageCoordinator(
      runtime,
      service,
      silentLog,
      Math.random,
      'ou_bot_self',
      async () => false,
      bundle.channelMappings,
      undefined,
      undefined,
      outputPlugins,
      undefined,
      new LarkTurnTracker(),
      0
    );
    coordinators.push(coordinator);
    const config = baseConfig();

    const recCard = await coordinator.pushOutputPluginCard({
      config,
      sessionId: session.id,
      chatId: 'oc_group_1',
      chatType: 'group',
      pluginId: BUILTIN_ASK_USER_QUESTION_PLUGIN_ID,
      spec: sampleRecommendedAskSpec
    });
    const recRes = await coordinator.handleReaction({
      messageId: recCard!.messageId,
      emojiType: 'THUMBSUP',
      operatorType: 'user',
      operatorId: 'ou_alice',
      operatorIdentity: 'open_id'
    }, config);
    expect(recRes).toMatchObject({ handled: true, outcome: 'confirmed', targetKind: 'ask_user_question_card' });
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]!.prompt).toContain('"squash"');

    const ambCard = await coordinator.pushOutputPluginCard({
      config,
      sessionId: session.id,
      chatId: 'oc_group_1',
      chatType: 'group',
      pluginId: BUILTIN_ASK_USER_QUESTION_PLUGIN_ID,
      spec: sampleAmbiguousAskSpec
    });
    const ambConfirm = await coordinator.handleReaction({
      messageId: ambCard!.messageId,
      emojiType: 'THUMBSUP',
      operatorType: 'user',
      operatorId: 'ou_alice',
      operatorIdentity: 'open_id'
    }, config);
    expect(ambConfirm).toMatchObject({ handled: true, outcome: 'ignored', reason: 'ambiguous_question_card' });
    expect(dispatched).toHaveLength(1);

    // 同一卡片加负向表情 NO → 跳过询问卡，不触发额外轮次
    const ambSkip = await coordinator.handleReaction({
      messageId: ambCard!.messageId,
      emojiType: 'NO',
      operatorType: 'user',
      operatorId: 'ou_alice',
      operatorIdentity: 'open_id'
    }, config);
    expect(ambSkip).toMatchObject({ handled: true, outcome: 'rejected', targetKind: 'ask_user_question_card', acked: true });
    expect(dispatched).toHaveLength(1);
    expect(ackReplies).toHaveLength(2);
  });

  it('resolves pending Herder semantic permissions on a running task card and ignores duplicate reactions', async () => {
    const bundle = createBundle();
    const { session, runtime, resolvedPermissions } = createFakeRuntime();
    const { service, ackReplies } = createFakeLarkService();
    const coordinator = new LarkMessageCoordinator(
      runtime,
      service,
      silentLog,
      Math.random,
      'ou_bot_self',
      async () => false,
      bundle.channelMappings,
      undefined,
      undefined,
      undefined,
      undefined,
      new LarkTurnTracker(),
      0
    );
    coordinators.push(coordinator);
    const config = baseConfig();

    // 注入一条带有 pending 语义权限确认的运行中任务卡片
    (coordinator as any).tasks.set('lark_perm_1', {
      id: 'lark_perm_1',
      group: { tail: Promise.resolve() },
      event: { messageId: 'om_user_1', chatId: 'oc_group_1', chatType: 'group', messageType: 'text', content: '{}', mentions: [] },
      prompt: 'run',
      resources: [],
      config,
      state: 'running',
      sessionId: session.id,
      runtimeTaskId: 'rt_1',
      cardMessageId: 'om_running_perm_card',
      turn: 1,
      events: [{
        id: 'ev_perm_1',
        sessionId: session.id,
        sequence: 1,
        type: 'permission_request',
        timestamp: new Date().toISOString(),
        data: {
          id: 'perm_trust_1',
          status: 'pending',
          title: 'Do you trust the files in this folder?',
          preview: 'Do you trust the files in this folder?\n/tmp/work\n1. Yes, proceed'
        }
      }]
    });

    const first = await coordinator.handleReaction({
      messageId: 'om_running_perm_card',
      emojiType: 'CheckMark',
      operatorType: 'user',
      operatorId: 'ou_alice',
      operatorIdentity: 'open_id'
    }, config);
    expect(first).toMatchObject({
      handled: true,
      outcome: 'confirmed',
      targetKind: 'herder_permission',
      sessionId: session.id,
      acked: true
    });
    expect(resolvedPermissions).toEqual([{ sessionId: session.id, permissionId: 'perm_trust_1', approved: true }]);
    expect(ackReplies).toHaveLength(1);

    const dup = await coordinator.handleReaction({
      messageId: 'om_running_perm_card',
      emojiType: 'DONE',
      operatorType: 'user',
      operatorId: 'ou_bob',
      operatorIdentity: 'open_id'
    }, config);
    expect(dup).toMatchObject({ handled: true, outcome: 'ignored', reason: 'duplicate', targetKind: 'herder_permission' });
    expect(resolvedPermissions).toHaveLength(1);
  });

  it('forwards emoji confirmations on tracked completed bot reply messages (including persisted sync cards) and respects targetScope, ackReply fallback & dedupe', async () => {
    setActiveServerLocaleForTest('zh-CN');
    const bundle = createBundle();
    const { session, runtime, dispatched } = createFakeRuntime();
    const { service, ackReplies } = createFakeLarkService();
    // 模拟首次线程回复失败，验证自动降级为普通引用回复
    let replyAttempt = 0;
    service.replyText.mockImplementation(async (input: { messageId: string; text: string; replyInThread?: boolean; idempotencyKey?: string }) => {
      replyAttempt += 1;
      if (replyAttempt === 1 && input.replyInThread) {
        throw new Error('thread reply unsupported');
      }
      const sentMessageId = `om_ack_${replyAttempt}`;
      ackReplies.push({ ...input, sentMessageId });
      return { messageId: sentMessageId, chatId: 'oc_group_1' };
    });

    const turnTracker = new LarkTurnTracker();
    turnTracker.trackBotMessage({
      messageId: 'om_bot_status_1',
      appId: 'cli_test_bot',
      sessionId: session.id,
      chatId: 'oc_group_1',
      chatType: 'group',
      kind: 'task_card',
      confirmable: true
    });
    // 同时写入一条持久化同步卡片，验证重启后也能识别
    await bundle.channelMappings.save({
      id: `${larkSyncCardChannel('cli_test_bot')}:sync_task_1`,
      channel: larkSyncCardChannel('cli_test_bot'),
      externalId: 'sync_task_1',
      sessionId: session.id,
      extra: JSON.stringify({
        app_id: 'cli_test_bot',
        chat_id: 'oc_group_1',
        receive_id_type: 'chat_id',
        chat_type: 'group',
        card_message_id: 'om_synced_done_1',
        task_id: 'sync_task_1',
        session_id: session.id,
        task_name: 'Feature changes',
        state: 'completed',
        started_at: Date.now()
      }),
      createdAt: new Date().toISOString()
    });

    const coordinator = new LarkMessageCoordinator(
      runtime,
      service,
      silentLog,
      Math.random,
      'ou_bot_self',
      async () => false,
      bundle.channelMappings,
      undefined,
      undefined,
      undefined,
      undefined,
      turnTracker,
      0
    );
    coordinators.push(coordinator);

    // 1. targetScope=pending_only 时忽略普通机器人消息
    const pendingOnlyConfig = baseConfig({
      reactionConfirmation: {
        ...defaultLarkReactionConfirmationConfig,
        targetScope: 'pending_only'
      }
    });
    const skippedByScope = await coordinator.handleReaction({
      messageId: 'om_bot_status_1',
      emojiType: 'DONE',
      operatorType: 'user',
      operatorId: 'ou_alice',
      operatorIdentity: 'open_id'
    }, pendingOnlyConfig);
    expect(skippedByScope).toMatchObject({ handled: false, outcome: 'ignored', reason: 'not_target_message' });
    expect(dispatched).toHaveLength(0);

    // 2. 默认 bot_messages 模式确认普通机器人回复消息，含线程回执自动降级
    const defaultConfig = baseConfig();
    const confirmed = await coordinator.handleReaction({
      messageId: 'om_bot_status_1',
      emojiType: 'DONE',
      operatorType: 'user',
      operatorId: 'ou_alice',
      operatorIdentity: 'open_id'
    }, defaultConfig);
    expect(confirmed).toMatchObject({
      handled: true,
      outcome: 'confirmed',
      targetKind: 'bot_reply_message',
      sessionId: session.id,
      acked: true
    });
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]).toMatchObject({
      sessionId: session.id,
      origin: 'emoji'
    });
    expect(dispatched[0]!.agentPrompt).toContain('om_bot_status_1');
    expect(dispatched[0]!.agentPrompt).toContain('DONE');
    expect(ackReplies).toHaveLength(1);
    expect(ackReplies[0]!.replyInThread).toBe(false);

    // 3. 跨实例重启后对同一消息重复加表情 → 命中持久化去重，不重复派发
    const restarted = new LarkMessageCoordinator(
      runtime,
      service,
      silentLog,
      Math.random,
      'ou_bot_self',
      async () => false,
      bundle.channelMappings,
      undefined,
      undefined,
      undefined,
      undefined,
      turnTracker,
      0
    );
    coordinators.push(restarted);
    const dupAfterRestart = await restarted.handleReaction({
      messageId: 'om_bot_status_1',
      emojiType: 'THUMBSUP',
      operatorType: 'user',
      operatorId: 'ou_bob',
      operatorIdentity: 'open_id'
    }, defaultConfig);
    expect(dupAfterRestart).toMatchObject({ handled: true, outcome: 'ignored', reason: 'duplicate' });
    expect(dispatched).toHaveLength(1);

    // 4. 持久化同步卡片在 ackReply=false 时只派发不发回执
    const syncRes = await restarted.handleReaction({
      messageId: 'om_synced_done_1',
      emojiType: 'NO',
      operatorType: 'user',
      operatorId: 'ou_alice',
      operatorIdentity: 'open_id'
    }, baseConfig({
      reactionConfirmation: {
        ...defaultLarkReactionConfirmationConfig,
        ackReply: false
      }
    }));
    expect(syncRes).toMatchObject({
      handled: true,
      outcome: 'rejected',
      targetKind: 'bot_reply_message',
      emoji: 'NO',
      acked: false
    });
    expect(dispatched).toHaveLength(2);
    expect(ackReplies).toHaveLength(1);

    // 5. 非机器人消息直接放行（handled: false）
    const nonBot = await restarted.handleReaction({
      messageId: 'om_unrelated_human_msg',
      emojiType: 'DONE',
      operatorType: 'user',
      operatorId: 'ou_alice',
      operatorIdentity: 'open_id'
    }, defaultConfig);
    expect(nonBot).toMatchObject({ handled: false, outcome: 'ignored', reason: 'not_target_message' });
  });
});

describe('registerLarkRoutes integration: TaskRecovery, LarkAvatar coexistence & sandbox route', () => {
  it('resolves TaskRecovery confirmation cards via emoji reaction and skips duplicates', async () => {
    const bundle = createBundle();
    const { session, runtime, dispatched } = createFakeRuntime({ state: 'interrupted', interruptIntent: 'daemon_restart' });
    await bundle.sessions.save(session);
    const recoveryRecord: TaskRecoveryRecord = {
      id: 'rec_emoji_1',
      sessionId: session.id,
      interruptedTaskId: 'task_prev_1',
      rootTaskId: 'task_prev_1',
      originalPrompt: '继续完成发布检查',
      originalOrigin: 'lark',
      interruptReason: 'daemon_restart',
      mode: 'confirm',
      status: 'pending_confirm',
      attemptCount: 0,
      interruptedAt: new Date().toISOString(),
      detectedAt: new Date().toISOString(),
      larkAppId: 'cli_test_bot',
      larkChatId: 'oc_group_1',
      larkMessageId: 'om_recovery_card_1',
      larkCardId: 'recc_1',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    await bundle.taskRecoveries.save(recoveryRecord);

    const taskRecovery = new TaskRecoveryService({
      repos: bundle,
      runtime: {
        async getSession(id) { return runtime.getSession(id); },
        async getTasks() { return []; },
        async dispatch(id, prompt, mode, agentPrompt, riskPolicy, origin, clientMessageId) {
          return runtime.dispatch!(id, prompt, mode, agentPrompt, riskPolicy, origin, clientMessageId);
        }
      },
      initialDelayMs: 0,
      postCallbackLarkSyncDelayMs: 0
    });
    recoveryServices.push(taskRecovery);
    const updatedRecoveryCards: string[] = [];
    taskRecovery.setLarkPort({
      async sendConfirmCard() { return undefined; },
      async updateCard(record) { updatedRecoveryCards.push(`${record.id}:${record.status}`); }
    });

    await saveLarkConfig(bundle.config, undefined, { appId: 'cli_test_bot', appSecret: 'secret_test' });
    const app = Fastify();
    fastifyApps.push(app);
    await registerLarkRoutes(app, {
      config: bundle.config,
      cardMappings: bundle.channelMappings,
      runtime: runtime as any,
      taskRecovery,
      listeningDisabled: true,
      allowReactionTest: true
    });

    const firstRes = await app.inject({
      method: 'POST',
      url: '/api/lark/reaction-confirm-test',
      payload: {
        appId: 'cli_test_bot',
        messageId: 'om_recovery_card_1',
        emojiType: 'DONE',
        operatorId: 'ou_sandbox_user'
      }
    });
    expect(firstRes.statusCode).toBe(200);
    expect(firstRes.json()).toMatchObject({
      handled: true,
      outcome: 'confirmed',
      targetKind: 'task_recovery_card',
      sessionId: session.id,
      acked: true
    });
    expect(dispatched).toHaveLength(1);
    expect(updatedRecoveryCards).toEqual(['rec_emoji_1:resumed']);

    // 重复反应同一恢复卡 → already_resolved
    const dupRes = await app.inject({
      method: 'POST',
      url: '/api/lark/reaction-confirm-test',
      payload: {
        appId: 'cli_test_bot',
        messageId: 'om_recovery_card_1',
        emojiType: 'NO',
        operatorId: 'ou_sandbox_user'
      }
    });
    expect(dupRes.statusCode).toBe(200);
    expect(dupRes.json()).toMatchObject({
      handled: true,
      outcome: 'ignored',
      reason: 'already_resolved',
      targetKind: 'task_recovery_card'
    });
    expect(dispatched).toHaveLength(1);

    // 另一张恢复确认卡用负向表情 NO → 放弃恢复（dismissed），不派发新轮次
    await bundle.taskRecoveries.save({
      ...recoveryRecord,
      id: 'rec_emoji_2',
      interruptedTaskId: 'task_prev_2',
      larkMessageId: 'om_recovery_card_2',
      larkCardId: 'recc_2'
    });
    const dismissRes = await app.inject({
      method: 'POST',
      url: '/api/lark/reaction-confirm-test',
      payload: {
        appId: 'cli_test_bot',
        messageId: 'om_recovery_card_2',
        emojiType: 'NO',
        operatorId: 'ou_sandbox_user'
      }
    });
    expect(dismissRes.statusCode).toBe(200);
    expect(dismissRes.json()).toMatchObject({
      handled: true,
      outcome: 'rejected',
      targetKind: 'task_recovery_card',
      acked: true
    });
    expect(dispatched).toHaveLength(1);
    expect(updatedRecoveryCards).toEqual(['rec_emoji_1:resumed', 'rec_emoji_2:dismissed']);
  });

  it('resolves LarkAvatar sent reply messages via emoji reaction while gating reaction-confirm-test to sandbox only', async () => {
    const bundle = createBundle();
    const { session, runtime, dispatched } = createFakeRuntime({ id: 'ses_avatar_1' });
    const avatarStore = new LarkAvatarStore(':memory:');
    avatarStores.push(avatarStore);
    const avatarRuntime: LarkAvatarRuntime = {
      async getSession(id) { return runtime.getSession(id); },
      async listSessions() { return runtime.listSessions(); },
      async start(opts) { return runtime.start(opts); },
      async dispatch(id, prompt, mode, agentPrompt, riskPolicy, origin, clientMessageId) {
        return runtime.dispatch!(id, prompt, mode, agentPrompt, riskPolicy, origin, clientMessageId);
      },
      subscribe(id, listener) { return runtime.subscribe(id, listener); }
    };
    const larkAvatar = new LarkAvatarService({
      databaseUrl: ':memory:',
      store: avatarStore,
      runtime: avatarRuntime
    });
    avatarServices.push(larkAvatar);
    larkAvatar.rememberSentReplyMessage({
      messageId: 'om_avatar_sent_1',
      sessionId: session.id,
      chatId: 'oc_group_1',
      chatType: 'group',
      sentAt: new Date().toISOString()
    });

    await saveLarkConfig(bundle.config, undefined, { appId: 'cli_test_bot', appSecret: 'secret_test' });

    // 正式环境（未开 allowReactionTest）必须 404
    const prodApp = Fastify();
    fastifyApps.push(prodApp);
    await registerLarkRoutes(prodApp, {
      config: bundle.config,
      cardMappings: bundle.channelMappings,
      runtime: runtime as any,
      larkAvatar,
      listeningDisabled: true
    });
    const blockedRes = await prodApp.inject({
      method: 'POST',
      url: '/api/lark/reaction-confirm-test',
      payload: { appId: 'cli_test_bot', messageId: 'om_avatar_sent_1', emojiType: 'DONE' }
    });
    expect(blockedRes.statusCode).toBe(404);

    // 沙箱环境放行并确认替身回复消息 + 二次幂等去重
    const sandboxApp = Fastify();
    fastifyApps.push(sandboxApp);
    const fakeListener: LarkListenerPool = {
      listening: false,
      activeAppIds: [],
      async sync() {},
      stop() {}
    };
    await registerLarkRoutes(sandboxApp, {
      config: bundle.config,
      cardMappings: bundle.channelMappings,
      runtime: runtime as any,
      larkAvatar,
      listener: fakeListener,
      listeningDisabled: true,
      allowReactionTest: true
    });

    const okRes = await sandboxApp.inject({
      method: 'POST',
      url: '/api/lark/reaction-confirm-test',
      payload: {
        appId: 'cli_test_bot',
        messageId: 'om_avatar_sent_1',
        emojiType: 'THUMBSUP',
        operatorId: 'ou_sandbox_user'
      }
    });
    expect(okRes.statusCode).toBe(200);
    expect(okRes.json()).toMatchObject({
      handled: true,
      outcome: 'confirmed',
      targetKind: 'avatar_reply_message',
      sessionId: session.id,
      acked: true
    });
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]!.origin).toBe('emoji');

    const dupRes = await sandboxApp.inject({
      method: 'POST',
      url: '/api/lark/reaction-confirm-test',
      payload: {
        appId: 'cli_test_bot',
        messageId: 'om_avatar_sent_1',
        emojiType: 'DONE',
        operatorId: 'ou_sandbox_user'
      }
    });
    expect(dupRes.statusCode).toBe(200);
    expect(dupRes.json()).toMatchObject({
      handled: true,
      outcome: 'ignored',
      reason: 'duplicate',
      targetKind: 'avatar_reply_message'
    });
    expect(dispatched).toHaveLength(1);
  });
});
