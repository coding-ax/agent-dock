import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BUILTIN_ASK_USER_QUESTION_PLUGIN_ID,
  BUILTIN_CONFIRM_ACTION_PLUGIN_ID,
  defaultOutputPluginRegistry,
  type AgentEvent,
  type AskUserQuestionAnswerPayload,
  type AskUserQuestionSpec,
  type ChannelMapping,
  type ChannelMappingRepository,
  type ConfirmActionSpec,
  type OutputPluginDefinition,
  type Session
} from '@agent-dock/agent-dock-shared';
import { createRepositories } from '@agent-dock/agent-dock-storage';
import {
  buildLarkAskUserQuestionAnsweredCard,
  buildLarkAskUserQuestionCard,
  buildLarkAskUserQuestionFallbackCard
} from './ask-user-question-card.js';
import {
  LARK_COMPACT_BODY_PADDING,
  LARK_COMPACT_BODY_VERTICAL_SPACING,
  LARK_COMPACT_HEADER_PADDING
} from './card-layout.js';
import { LarkMessageCoordinator, type LarkRuntime } from './listener.js';
import {
  buildLarkMentionElement,
  cardHasLarkMention,
  clearLarkMentionCacheForTest,
  formatLarkAtTag,
  isLarkProgressCardState,
  LARK_CARD_MENTION_ELEMENT_ID,
  LARK_SESSION_INITIATOR_CHANNEL,
  normalizeLarkMentionOpenId,
  readLarkSessionInitiator,
  recordLarkSessionInitiator,
  resolveLarkMentionOpenId,
  shouldMentionLarkCard,
  withLarkCardMention
} from './mention.js';
import {
  confirmActionLarkAdapter,
  createDeclarativeLarkAdapter,
  defaultLarkOutputPluginAdapterRegistry
} from './output-plugins/index.js';
import {
  buildChoiceCard,
  buildChoiceResolvedCard,
  buildLarkCard,
  buildLarkOriginSourceBadge,
  createLarkCardService,
  type LarkCardService
} from './service.js';
import { LarkTurnSyncService } from './turn-sync.js';
import { LarkTurnTracker } from './turn-tracker.js';
import type { StoredLarkConfig } from './config.js';
import {
  buildTaskRecoveryConfirmCard,
  buildTaskRecoveryResolvedCard
} from '../task-recovery/lark-card.js';
import {
  buildWebhookRequest,
  deliverLarkNotification,
  type NotificationPayload
} from '../notifications/delivery.js';

const VALID_SCHEMA2_TAG_COLORS = new Set([
  'neutral', 'blue', 'wathet', 'turquoise', 'green', 'lime',
  'yellow', 'orange', 'red', 'carmine', 'violet', 'purple', 'indigo'
]);

const CJK_RE = /[\u4e00-\u9fff]/;

function countAtTags(card: unknown): number {
  const raw = JSON.stringify(card);
  return (raw.match(/<at\s+id=ou_[A-Za-z0-9_-]+><\/at>/g) ?? []).length;
}

function collectButtons(node: unknown, out: Array<Record<string, unknown>> = []): Array<Record<string, unknown>> {
  if (Array.isArray(node)) {
    for (const item of node) collectButtons(item, out);
    return out;
  }
  if (!node || typeof node !== 'object') return out;
  const rec = node as Record<string, unknown>;
  if (rec.tag === 'button') out.push(rec);
  for (const key of ['elements', 'columns'] as const) {
    if (Array.isArray(rec[key])) collectButtons(rec[key], out);
  }
  return out;
}

function createMemoryCardMappings(): ChannelMappingRepository {
  const store = new Map<string, ChannelMapping>();
  return {
    async get(channel, externalId) {
      return store.get(`${channel}:${externalId}`);
    },
    async list(channel) {
      return [...store.values()].filter(item => item.channel === channel);
    },
    async save(mapping) {
      store.set(`${mapping.channel}:${mapping.externalId}`, mapping);
    },
    async delete(channel, externalId) {
      store.delete(`${channel}:${externalId}`);
    }
  };
}

function makeBotConfig(overrides: Partial<StoredLarkConfig> = {}): StoredLarkConfig {
  return {
    appId: 'cli_test_bot_1',
    appSecret: 'sec_test_secret_123456',
    name: '测试小猫',
    defaultAgentId: 'codex',
    listening: true,
    groupToolsEnabled: false,
    groupToolsAllowSend: false,
    groupSessionScope: 'chat',
    pushIntervalMs: 1_000,
    hideTraceOnComplete: false,
    quietReply: false,
    allowedUsers: [],
    allowedEmails: [],
    allowedBots: [],
    peerBotsAllowed: true,
    highRiskAllowedUsers: [],
    highRiskAllowedEmails: [],
    highRiskPattern: '',
    gateEnabled: false,
    softGateEnabled: false,
    hardGateEnabled: false,
    hookTrustConfirmed: false,
    preInjectPrompt: '',
    webBaseUrl: 'https://dock.example.com',
    ...overrides
  };
}

beforeEach(() => {
  clearLarkMentionCacheForTest();
});

describe('Lark AskUserQuestion Card 2.0 refined styling', () => {
  it('renders refined single-select quick-pick card with header pill, deduped recommendation, compact inline other form, concise skip button, and @mention', () => {
    const spec: AskUserQuestionSpec = {
      id: 'ask-deploy',
      title: '部署策略确认',
      description: '发布前需要你确认本次灰度范围。',
      questions: [
        {
          id: 'q1',
          prompt: '请选择发布环境',
          multi: false,
          allowOther: true,
          options: [
            { value: 'canary', label: '灰度环境（推荐）', recommended: true, description: '先放量 10% 观察 15 分钟' },
            { value: 'prod', label: '全量生产', description: '直接全量发布到所有节点' }
          ]
        }
      ]
    };

    const card = buildLarkAskUserQuestionCard({
      cardId: 'card-ask-1',
      spec,
      sessionId: 'ses_1',
      webBaseUrl: 'https://dock.example.com',
      sourceBadge: buildLarkOriginSourceBadge('zh-CN'),
      mentionOpenId: 'ou_alice_001',
      locale: 'zh-CN'
    }) as any;

    expect(card.schema).toBe('2.0');
    expect(card.config.update_multi).toBe(true);
    expect(card.header.padding).toBe(LARK_COMPACT_HEADER_PADDING);
    expect(card.header.subtitle).toBeUndefined();
    expect(card.header.text_tag_list).toEqual([
      { tag: 'text_tag', text: { tag: 'plain_text', content: '单选' }, color: 'wathet' }
    ]);
    expect(card.body.padding).toBe(LARK_COMPACT_BODY_PADDING);
    expect(card.body.vertical_spacing).toBe(LARK_COMPACT_BODY_VERTICAL_SPACING);

    // 顶部徽标紧跟唯一合法 @用户 元素
    expect(card.body.elements[0].element_id).toBe('task_source_badge');
    expect(card.body.elements[1]).toMatchObject({
      tag: 'markdown',
      element_id: LARK_CARD_MENTION_ELEMENT_ID,
      content: '<at id=ou_alice_001></at>',
      text_size: 'notation'
    });
    expect(countAtTags(card)).toBe(1);

    // 推荐标签去重：无「★」、无「（推荐） · 推荐」重复叠加
    const optButtons = card.body.elements.filter((el: any) => el.tag === 'button' && String(el.element_id ?? '').startsWith('askq_opt_'));
    expect(optButtons).toHaveLength(2);
    expect(optButtons[0].type).toBe('primary');
    expect(optButtons[0].text.content).toBe('灰度环境 · 推荐');
    expect(optButtons[0].text.content).not.toContain('★');
    expect(optButtons[0].text.content).not.toContain('（推荐）');
    expect(optButtons[1].type).toBe('default');
    expect(optButtons[1].text.content).toBe('全量生产');

    // 选项说明 Markdown 去重，不重复出现「（推荐）」+「[推荐]」
    const descEl = card.body.elements.find((el: any) => el.tag === 'markdown' && typeof el.content === 'string' && el.content.includes('先放量'));
    expect(descEl?.content).toContain("**灰度环境** <text_tag color='blue'>推荐</text_tag>");
    expect(descEl?.content).not.toContain('（推荐）');

    // 内联自定义表单去掉了冗余顶部标题行，仅包含 input + submit 按钮
    const otherForm = card.body.elements.find((el: any) => el.tag === 'form' && el.element_id === 'askq_other_form');
    expect(otherForm).toBeDefined();
    expect(otherForm.elements).toHaveLength(2);
    expect(otherForm.elements[0].tag).toBe('input');
    expect(otherForm.elements[1].tag).toBe('button');

    // 跳过按钮克制简洁，且位于 form 外部
    const skipRow = card.body.elements.find((el: any) => el.element_id === 'askq_skip_row');
    expect(skipRow.columns[0].elements[0].text.content).toBe('跳过');
    expect(skipRow.columns[0].elements[0].type).toBe('text');

    // 全部按钮均为 small
    for (const btn of collectButtons(card.body)) {
      expect(btn.size).toBe('small');
    }
  });

  it('deduplicates leading question numbers in multi-question form and uses valid Schema 2.0 header/inline tag colors', () => {
    const spec: AskUserQuestionSpec = {
      id: 'ask-multi',
      title: '上线配置',
      questions: [
        {
          id: 'q1',
          prompt: '1. 选择目标集群',
          multi: false,
          allowOther: false,
          options: [
            { value: 'cn', label: '华东集群 [推荐]', recommended: true },
            { value: 'us', label: '美西集群' }
          ]
        },
        {
          id: 'q2',
          prompt: 'Q2：勾选附加检查项',
          multi: true,
          allowOther: true,
          options: [
            { value: 'smoke', label: '冒烟测试' },
            { value: 'perf', label: '压测对比' }
          ]
        }
      ]
    };

    const card = buildLarkAskUserQuestionCard({
      cardId: 'card-multi',
      spec,
      mentionOpenId: 'ou_bob_002',
      locale: 'zh-CN'
    }) as any;

    expect(card.header.text_tag_list).toEqual([
      { tag: 'text_tag', text: { tag: 'plain_text', content: '共 2 题' }, color: 'wathet' }
    ]);
    expect(countAtTags(card)).toBe(1);

    const form = card.body.elements.find((el: any) => el.tag === 'form' && el.element_id === 'askq_form');
    expect(form).toBeDefined();
    const prompts = form.elements.filter((el: any) => el.tag === 'markdown' && String(el.content).includes('**'));
    expect(prompts[0].content).toContain("<font color='grey'>1.</font> **选择目标集群**");
    expect(prompts[0].content).not.toContain('1. **1.');
    expect(prompts[1].content).toContain("<font color='grey'>2.</font> **勾选附加检查项**");
    expect(prompts[1].content).not.toContain('Q2');

    // 推荐单选自动预填 initial_option 且文案去重
    const selectEl = form.elements.find((el: any) => el.tag === 'select_static');
    expect(selectEl.initial_option).toBe('cn');
    expect(selectEl.options[0].text.content).toBe('华东集群 · 推荐');

    // 全部 <text_tag color='...'> 均为合法 Schema 2.0 枚举，严禁 grey
    const raw = JSON.stringify(card);
    for (const match of raw.matchAll(/<text_tag\s+color='([^']+)'>/g)) {
      expect(VALID_SCHEMA2_TAG_COLORS.has(match[1]!)).toBe(true);
    }
    for (const tag of card.header.text_tag_list ?? []) {
      expect(VALID_SCHEMA2_TAG_COLORS.has(tag.color)).toBe(true);
    }
  });

  it('renders clean answered & skipped locked cards and leaks zero CJK characters in en-US locale', () => {
    const answeredPayload: AskUserQuestionAnswerPayload = {
      version: 1,
      questionId: 'ask-en',
      title: 'Release Target',
      source: 'lark',
      answeredBy: 'Alice',
      answeredAt: '2026-12-02T05:00:00.000Z',
      answers: [
        {
          questionId: 'q1',
          prompt: '1. Pick environment',
          selectedValues: ['canary'],
          selectedLabels: ['Canary'],
          otherText: 'Hold 10 minutes'
        },
        {
          questionId: 'q2',
          prompt: '2. Confirm checks',
          selectedValues: ['smoke'],
          selectedLabels: ['Smoke suite']
        }
      ]
    };

    const skippedPayload: AskUserQuestionAnswerPayload = {
      version: 1,
      questionId: 'ask-en-skip',
      title: 'Optional Tuning',
      status: 'skipped',
      skipped: true,
      source: 'lark',
      answeredBy: 'Alice',
      answeredAt: '2026-12-02T05:05:00.000Z',
      answers: []
    };

    const pendingEn = buildLarkAskUserQuestionCard({
      cardId: 'c-en-1',
      spec: {
        id: 'ask-en',
        title: 'Release Target',
        questions: [{
          id: 'q1',
          prompt: 'Pick environment',
          multi: false,
          allowOther: true,
          options: [{ value: 'canary', label: 'Canary (Recommended)', recommended: true, description: '10% rollout' }]
        }]
      },
      mentionOpenId: 'ou_alice_en',
      locale: 'en-US'
    }) as any;

    const answeredEn = buildLarkAskUserQuestionAnsweredCard({
      payload: answeredPayload,
      mentionOpenId: 'ou_alice_en',
      webBaseUrl: 'https://dock.example.com',
      sessionId: 'ses_en',
      locale: 'en-US'
    }) as any;

    const skippedEn = buildLarkAskUserQuestionAnsweredCard({
      payload: skippedPayload,
      mentionOpenId: 'ou_alice_en',
      webBaseUrl: 'https://dock.example.com',
      sessionId: 'ses_en',
      locale: 'en-US'
    }) as any;

    const fallbackEn = buildLarkAskUserQuestionFallbackCard({
      cardId: 'c-en-fb',
      spec: {
        id: 'ask-en',
        title: 'Release Target',
        questions: [{ id: 'q1', prompt: 'Pick environment', multi: false, allowOther: false, options: [{ value: 'a', label: 'A' }] }]
      },
      mentionOpenId: 'ou_alice_en',
      locale: 'en-US'
    }) as any;

    expect(pendingEn.header.text_tag_list[0].text.content).toBe('Single-select');
    expect(answeredEn.header).toBeUndefined();
    const answeredStatusRow = answeredEn.body.elements.find((el: any) => el.element_id === 'card_status_header');
    expect(answeredStatusRow?.columns[0].elements[0].content).toBe('**Release Target**');
    expect(answeredStatusRow?.columns[1].elements[0].content).toBe("<text_tag color='green'>Answered</text_tag>");
    expect(skippedEn.header).toBeUndefined();
    const skippedStatusRow = skippedEn.body.elements.find((el: any) => el.element_id === 'card_status_header');
    expect(skippedStatusRow?.columns[0].elements[0].content).toBe('**Optional Tuning**');
    expect(skippedStatusRow?.columns[1].elements[0].content).toBe("<text_tag color='neutral'>Skipped</text_tag>");
    expect(collectButtons(answeredEn.body)).toHaveLength(0);
    expect(collectButtons(skippedEn.body)).toHaveLength(0);

    for (const card of [pendingEn, answeredEn, skippedEn, fallbackEn]) {
      expect(countAtTags(card)).toBe(1);
      expect(JSON.stringify(card)).toContain('<at id=ou_alice_en></at>');
      expect(CJK_RE.test(JSON.stringify(card))).toBe(false);
    }
  });
});

describe('Lark @mention normalization, idempotency, and streaming stability', () => {
  it('strictly accepts valid ou_* open_ids and rejects cli_* appId, oc_*, all, empty, and botOpenId', () => {
    expect(normalizeLarkMentionOpenId('ou_abc123_XYZ-9')).toBe('ou_abc123_XYZ-9');
    expect(formatLarkAtTag('  ou_user_1  ')).toBe('<at id=ou_user_1></at>');

    for (const bad of ['', '   ', null, undefined, 'cli_a1b2c3', 'oc_chat_1', 'om_msg_1', 'all', '@all', 'ou_', 'ou_has space', 'ou_bad<tag>']) {
      expect(normalizeLarkMentionOpenId(bad as any)).toBeUndefined();
      expect(formatLarkAtTag(bad as any)).toBeUndefined();
      expect(buildLarkMentionElement(bad as any)).toBeUndefined();
    }

    expect(normalizeLarkMentionOpenId('ou_bot_self', { excludeOpenId: 'ou_bot_self' })).toBeUndefined();
    expect(normalizeLarkMentionOpenId('ou_human_1', { excludeOpenId: 'ou_bot_self' })).toBe('ou_human_1');
  });

  it('injects @mention idempotently without stacking across repeated withLarkCardMention or streaming buildLarkCard frames', () => {
    const base = {
      schema: '2.0',
      body: {
        elements: [
          { tag: 'markdown', element_id: 'task_source_badge', content: "<text_tag color='turquoise'>飞书</text_tag>" },
          { tag: 'markdown', content: 'hello' }
        ]
      }
    };
    const once = withLarkCardMention(base, 'ou_user_a');
    const twice = withLarkCardMention(once, 'ou_user_a');
    const differentTarget = withLarkCardMention(once, 'ou_user_b');

    expect(countAtTags(once)).toBe(1);
    expect(cardHasLarkMention(once)).toBe(true);
    expect((once.body as any).elements[1].element_id).toBe(LARK_CARD_MENTION_ELEMENT_ID);
    expect(twice).toEqual(once);
    expect(differentTarget).toEqual(once);
    expect(countAtTags(differentTarget)).toBe(1);

    // 卡片正文中已显式 @ 过合法用户时，不再重复叠加顶部 @
    const alreadyHasAt = {
      schema: '2.0',
      body: {
        elements: [{ tag: 'markdown', content: '请 <at id=ou_user_a></at> 查看' }]
      }
    };
    expect(withLarkCardMention(alreadyHasAt, 'ou_user_a')).toBe(alreadyHasAt);

    // 流式卡片多帧刷新 + 重复调用均严格保持 1 个 @
    const frames = [
      buildLarkCard({ state: 'queued', taskId: 't1', taskName: '部署', markdown: '排队中', mentionOpenId: 'ou_user_a' }),
      buildLarkCard({ state: 'running', taskId: 't1', taskName: '部署', markdown: '执行步骤 1', mentionOpenId: 'ou_user_a' }),
      buildLarkCard({ state: 'running', taskId: 't1', taskName: '部署', markdown: '执行步骤 2', mentionOpenId: 'ou_user_a' }),
      buildLarkCard({ state: 'completed', taskId: 't1', taskName: '部署', markdown: '已完成部署', mentionOpenId: 'ou_user_a' })
    ];
    for (const frame of frames) {
      expect(countAtTags(frame)).toBe(1);
      expect(JSON.stringify(frame)).toContain('<at id=ou_user_a></at>');
    }

    // 非法 cli_* 或未传时安全省略，零 @ 残留
    const noMention = buildLarkCard({ state: 'completed', taskId: 't2', taskName: '测试', markdown: 'done', mentionOpenId: 'cli_bot_app' });
    expect(countAtTags(noMention)).toBe(0);
    expect(JSON.stringify(noMention)).not.toContain('<at');
  });

  it('gates @mention on progress states by mentionOnProgressCard while always mentioning terminal & confirmation cards', () => {
    expect(isLarkProgressCardState('queued')).toBe(true);
    expect(isLarkProgressCardState('running')).toBe(true);
    expect(isLarkProgressCardState('completed')).toBe(false);
    expect(isLarkProgressCardState('failed')).toBe(false);
    expect(isLarkProgressCardState('interrupted')).toBe(false);
    expect(isLarkProgressCardState('steered')).toBe(false);

    // 默认（false / undefined）：过程态不 @，终态或需确认才 @
    expect(shouldMentionLarkCard({ state: 'queued' })).toBe(false);
    expect(shouldMentionLarkCard({ state: 'running', mentionOnProgressCard: false })).toBe(false);
    expect(shouldMentionLarkCard({ state: 'running', mentionOnProgressCard: false, needsConfirmation: true })).toBe(true);
    for (const terminal of ['completed', 'failed', 'interrupted', 'steered'] as const) {
      expect(shouldMentionLarkCard({ state: terminal, mentionOnProgressCard: false })).toBe(true);
    }

    // 开启 mentionOnProgressCard: true：过程态与终态均 @
    for (const state of ['queued', 'running', 'completed', 'failed', 'interrupted', 'steered'] as const) {
      expect(shouldMentionLarkCard({ state, mentionOnProgressCard: true })).toBe(true);
    }
  });
});

describe('resolveLarkMentionOpenId priority chain & safety guardrails', () => {
  it('prioritizes explicit > taskInitiator > binding owner / single member / user scope > session initiator (with lineage) > solo group member; omits on multi-human group', async () => {
    const tracker = new LarkTurnTracker();
    const mappings = createMemoryCardMappings();

    // 1. 显式发起人优先级最高（覆盖绑定 owner）
    await expect(resolveLarkMentionOpenId({
      explicitOpenId: 'ou_explicit_1',
      binding: { ownerOpenId: 'ou_owner_2' },
      turnTracker: tracker,
      cardMappings: mappings
    })).resolves.toBe('ou_explicit_1');

    // 2. taskId 登记发起人
    tracker.recordTaskInitiator('task_from_lark', 'ou_task_initiator');
    await expect(resolveLarkMentionOpenId({
      taskId: 'task_from_lark',
      binding: { ownerOpenId: 'ou_owner_2' },
      turnTracker: tracker
    })).resolves.toBe('ou_task_initiator');

    // 3. 托管群 ownerOpenId / 唯一人类成员 / user:ou_* scope / 私聊 open_id
    await expect(resolveLarkMentionOpenId({
      binding: { ownerOpenId: 'ou_handover_owner', memberOpenIds: ['ou_handover_owner', 'ou_other'] }
    })).resolves.toBe('ou_handover_owner');

    await expect(resolveLarkMentionOpenId({
      binding: { memberOpenIds: ['ou_only_invited'] }
    })).resolves.toBe('ou_only_invited');

    await expect(resolveLarkMentionOpenId({
      binding: { scope: 'user:ou_scoped_user' }
    })).resolves.toBe('ou_scoped_user');

    await expect(resolveLarkMentionOpenId({
      receiveIdType: 'open_id',
      chatId: 'ou_p2p_direct'
    })).resolves.toBe('ou_p2p_direct');

    // 4. 会话最近飞书发起人 + 主会话多代血缘继承（gen1 -> gen2）
    await recordLarkSessionInitiator({
      sessionId: 'ses_gen1',
      openId: 'ou_main_owner',
      appId: 'cli_bot',
      chatId: 'oc_group_main',
      turnTracker: tracker,
      cardMappings: mappings
    });
    const persisted = await mappings.get(LARK_SESSION_INITIATOR_CHANNEL, 'ses_gen1');
    expect(persisted?.extra).toContain('ou_main_owner');

    await expect(readLarkSessionInitiator({
      sessionId: 'ses_gen2',
      turnTracker: new LarkTurnTracker(), // 模拟进程重启后内存为空，走持久化 + 血缘
      cardMappings: mappings,
      lineage: [
        { sessionId: 'ses_gen1', familyId: 'fam_1', generation: 1, state: 'handed_off' },
        { sessionId: 'ses_gen2', familyId: 'fam_1', generation: 2, state: 'active' }
      ]
    })).resolves.toBe('ou_main_owner');

    // 5. 单人人类群兜底（listChatMembers 仅 1 位人类）
    const soloService = {
      listChatMembers: vi.fn(async () => ({
        items: [{ memberId: 'ou_solo_human', openId: 'ou_solo_human', memberType: 'user' as const }],
        hasMore: false,
        memberTotal: 1
      }))
    };
    await expect(resolveLarkMentionOpenId({
      appId: 'cli_bot',
      chatId: 'oc_solo_group',
      chatType: 'group',
      service: soloService
    })).resolves.toBe('ou_solo_human');

    // 6. 多人群安全省略，绝不 @all
    const multiService = {
      listChatMembers: vi.fn(async () => ({
        items: [
          { memberId: 'ou_person_1', openId: 'ou_person_1', memberType: 'user' as const },
          { memberId: 'ou_person_2', openId: 'ou_person_2', memberType: 'user' as const }
        ],
        hasMore: false,
        memberTotal: 2
      }))
    };
    await expect(resolveLarkMentionOpenId({
      appId: 'cli_bot',
      chatId: 'oc_multi_group',
      chatType: 'group',
      service: multiService
    })).resolves.toBeUndefined();
  });
});

describe('Lark-initiated turn end-to-end @initiator propagation', () => {
  it('propagates exact initiator open_id to result card, AskUserQuestion card, ConfirmAction card, persisted mappings, and restart reconcile', async () => {
    const tracker = new LarkTurnTracker();
    const mappings = createMemoryCardMappings();
    const sentCards: Array<Record<string, unknown>> = [];
    const updatedCards: Array<Record<string, unknown>> = [];
    const interactiveCards: Array<Record<string, unknown>> = [];

    const service = {
      getUserName: vi.fn(async (id: string) => id),
      addReaction: vi.fn(async () => ({ reactionId: 'r1' })),
      deleteReaction: vi.fn(async () => {}),
      send: vi.fn(async (input: any) => {
        sentCards.push(input);
        return { messageId: `om_card_${sentCards.length}` };
      }),
      reply: vi.fn(async (input: any) => {
        sentCards.push(input);
        return { messageId: `om_card_${sentCards.length}` };
      }),
      update: vi.fn(async (input: any) => {
        updatedCards.push(input);
      }),
      sendInteractiveCard: vi.fn(async (input: any) => {
        interactiveCards.push(input);
        return { messageId: `om_inter_${interactiveCards.length}` };
      }),
      replyInteractiveCard: vi.fn(async (input: any) => {
        interactiveCards.push(input);
        return { messageId: `om_inter_${interactiveCards.length}` };
      }),
      updateInteractiveCard: vi.fn(async () => {})
    } as unknown as LarkCardService;

    let subscribed: ((event: AgentEvent) => void) | undefined;
    const session: Session = {
      id: 'ses_lark_1',
      agentId: 'codex',
      title: 'Test',
      cwd: '/tmp',
      state: 'idle',
      permissionMode: 'default',
      source: 'lark',
      sourceId: 'cli_test_bot_1:oc_group_1:chat',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };

    const askReplyXml = [
      '请先确认发布方案：',
      '<agentdock-ask-user-question id="ask_initiator_1" title="发布确认">',
      '  <question id="q1" multi="false" allow-other="true">',
      '    <prompt>选择发布策略</prompt>',
      '    <option value="canary" recommended="true" description="10% 灰度">灰度发布（推荐）</option>',
      '    <option value="full">全量发布</option>',
      '  </question>',
      '</agentdock-ask-user-question>'
    ].join('\n');

    const confirmReplyXml = [
      '即将执行生产变更：',
      '<agentdock-confirm-action id="confirm_initiator_1" title="执行生产迁移" risk="high">',
      '  <summary>将对生产库执行 schema 迁移</summary>',
      '</agentdock-confirm-action>'
    ].join('\n');

    let turnCount = 0;
    const runtime: LarkRuntime = {
      start: vi.fn(async () => session),
      getSession: vi.fn(async () => session),
      send: vi.fn(async () => {}),
      dispatch: vi.fn(async (_sid, _prompt) => {
        turnCount += 1;
        const runtimeTaskId = `rt_task_${turnCount}`;
        const replyXml = turnCount === 1 ? askReplyXml : confirmReplyXml;
        queueMicrotask(() => {
          subscribed?.({ id: `ev_run_${turnCount}`, sessionId: session.id, sequence: turnCount * 10 + 1, type: 'task', timestamp: new Date().toISOString(), data: { task: { id: runtimeTaskId, status: 'running' } } });
          subscribed?.({ id: `ev_txt_${turnCount}`, sessionId: session.id, sequence: turnCount * 10 + 2, type: 'text', timestamp: new Date().toISOString(), data: { role: 'assistant', text: replyXml } });
          subscribed?.({ id: `ev_done_${turnCount}`, sessionId: session.id, sequence: turnCount * 10 + 3, type: 'task', timestamp: new Date().toISOString(), data: { task: { id: runtimeTaskId, status: 'completed' } } });
        });
        return { id: runtimeTaskId, status: 'running' };
      }),
      interrupt: vi.fn(async () => {}),
      subscribe: vi.fn((_sid, listener) => {
        subscribed = listener;
        return () => { subscribed = undefined; };
      })
    };

    const coordinator = new LarkMessageCoordinator(
      runtime,
      service,
      { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      () => 0,
      'ou_bot_self',
      undefined,
      mappings,
      undefined,
      undefined,
      undefined,
      undefined,
      tracker,
      10
    );

    const botConfig = makeBotConfig();

    // Turn 1: Alice 在群里发起 -> 结果卡 + AskUserQuestion 卡都 @ou_alice
    await coordinator.handle({
      messageId: 'om_msg_alice',
      chatId: 'oc_group_1',
      chatType: 'group',
      messageType: 'text',
      content: JSON.stringify({ text: '@_user_1 帮我准备发布' }),
      senderOpenId: 'ou_alice',
      senderType: 'user',
      mentions: [{ key: '@_user_1', name: '测试小猫', openId: 'ou_bot_self' }]
    }, botConfig);
    await vi.waitFor(() => expect(interactiveCards).toHaveLength(1));

    // 默认关闭 mentionOnProgressCard：过程卡（running）不 @，终态结果卡与 AskUserQuestion 卡才 @ou_alice
    expect(sentCards[0]?.state).toBe('running');
    expect(sentCards[0]?.mentionOpenId).toBeUndefined();
    expect(updatedCards.at(-1)?.state).toBe('completed');
    expect(updatedCards.at(-1)?.mentionOpenId).toBe('ou_alice');
    expect(interactiveCards[0]?.mentionOpenId).toBe('ou_alice');
    expect(JSON.stringify(interactiveCards[0]?.card)).toContain('<at id=ou_alice></at>');
    expect(countAtTags(interactiveCards[0]?.card)).toBe(1);
    expect(tracker.getSessionInitiator(session.id)).toBe('ou_alice');
    expect(tracker.getTaskInitiator('rt_task_1')).toBe('ou_alice');

    // 点击 AskUserQuestion「跳过」按钮后，同步返回的锁定卡片保留 @ou_alice
    const askCardRecords = await mappings.list('ask-user-question:lark-card');
    expect(askCardRecords).toHaveLength(1);
    const askCardMeta = JSON.parse(askCardRecords[0]!.extra!);
    expect(askCardMeta.mentionOpenId).toBe('ou_alice');
    const skipRes = await coordinator.handleAction(
      { action: 'ask_user_question_skip', card_id: askCardMeta.cardId },
      'ou_alice'
    );
    expect(skipRes.type).toBe('success');
    expect(skipRes.card).toBeDefined();
    expect(JSON.stringify(skipRes.card)).toContain('<at id=ou_alice></at>');
    expect(countAtTags(skipRes.card)).toBe(1);

    // Turn 2: Bob 在同一群里发起 -> 结果卡 + ConfirmAction 卡精确切换为 @ou_bob
    await coordinator.handle({
      messageId: 'om_msg_bob',
      chatId: 'oc_group_1',
      chatType: 'group',
      messageType: 'text',
      content: JSON.stringify({ text: '@_user_1 帮我执行迁移' }),
      senderOpenId: 'ou_bob',
      senderType: 'user',
      mentions: [{ key: '@_user_1', name: '测试小猫', openId: 'ou_bot_self' }]
    }, botConfig);
    await vi.waitFor(() => expect(interactiveCards).toHaveLength(2));

    // 默认关闭 mentionOnProgressCard：过程卡不 @，终态结果卡与 ConfirmAction 卡精确切换为 @ou_bob
    expect(sentCards.at(-1)?.state).toBe('running');
    expect(sentCards.at(-1)?.mentionOpenId).toBeUndefined();
    expect(updatedCards.at(-1)?.state).toBe('completed');
    expect(updatedCards.at(-1)?.mentionOpenId).toBe('ou_bob');
    expect(interactiveCards).toHaveLength(2);
    expect(interactiveCards[1]?.mentionOpenId).toBe('ou_bob');
    expect(JSON.stringify(interactiveCards[1]?.card)).toContain('<at id=ou_bob></at>');
    expect(countAtTags(interactiveCards[1]?.card)).toBe(1);

    // 验证持久化映射中已保存 mention_open_id
    const persistedCards = await mappings.list(`lark-card:${botConfig.appId}`);
    expect(persistedCards.some(item => item.extra?.includes('"mention_open_id":"ou_alice"'))).toBe(true);
    expect(persistedCards.some(item => item.extra?.includes('"mention_open_id":"ou_bob"'))).toBe(true);

    // 模拟重启对账：未终态卡片对账补刷时应沿用 persisted.mention_open_id
    await mappings.save({
      id: `lark-card:${botConfig.appId}:reconcile_task_1`,
      channel: `lark-card:${botConfig.appId}`,
      externalId: 'reconcile_task_1',
      sessionId: session.id,
      extra: JSON.stringify({
        app_id: botConfig.appId,
        chat_id: 'oc_group_1',
        card_message_id: 'om_old_card_1',
        runtime_task_id: 'rt_reconcile_1',
        task_name: '重启前任务',
        prompt: '跑检查',
        mention_open_id: 'ou_alice',
        state: 'running',
        started_at: Date.now() - 5_000
      }),
      createdAt: new Date().toISOString()
    });
    const reconcileRuntime: LarkRuntime = {
      ...runtime,
      getTasks: vi.fn(async () => [{
        id: 'rt_reconcile_1',
        sessionId: session.id,
        prompt: '跑检查',
        status: 'completed',
        createdAt: new Date(Date.now() - 5_000).toISOString(),
        updatedAt: new Date().toISOString()
      }]),
      getEvents: vi.fn(async () => [
        { id: 'r1', sessionId: session.id, sequence: 1, type: 'task', timestamp: new Date().toISOString(), data: { task: { id: 'rt_reconcile_1', status: 'running' } } },
        { id: 'r2', sessionId: session.id, sequence: 2, type: 'text', timestamp: new Date().toISOString(), data: { role: 'assistant', text: '对账完成' } }
      ])
    };
    const reconcileUpdates: Array<Record<string, unknown>> = [];
    const reconcileSvc = {
      ...service,
      update: vi.fn(async (input: any) => { reconcileUpdates.push(input); })
    } as unknown as LarkCardService;
    const reconcileCoordinator = new LarkMessageCoordinator(
      reconcileRuntime,
      reconcileSvc,
      { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      () => 0,
      'ou_bot_self',
      undefined,
      mappings
    );
    await reconcileCoordinator.reconcile(botConfig);
    expect(reconcileUpdates).toHaveLength(1);
    expect(reconcileUpdates[0]?.mentionOpenId).toBe('ou_alice');
    reconcileCoordinator.stop();

    // 机器人发消息（senderType=app 且 senderOpenId=cli_*）：过程卡不 @，终态卡绝不注入 cli_*，而是回落到最近人类发起人 ou_bob
    await coordinator.handle({
      messageId: 'om_msg_from_bot',
      chatId: 'oc_group_1',
      chatType: 'group',
      messageType: 'text',
      content: JSON.stringify({ text: '@_user_1 协作消息' }),
      senderOpenId: 'cli_peer_bot_xyz',
      senderType: 'app',
      mentions: [{ key: '@_user_1', name: '测试小猫', openId: 'ou_bot_self' }]
    }, botConfig);
    await vi.waitFor(() => expect(updatedCards.filter(c => c.state === 'completed')).toHaveLength(3));
    expect(sentCards.at(-1)?.state).toBe('running');
    expect(sentCards.at(-1)?.mentionOpenId).toBeUndefined();
    expect(updatedCards.at(-1)?.state).toBe('completed');
    expect(updatedCards.at(-1)?.mentionOpenId).toBe('ou_bob');
    expect(updatedCards.at(-1)?.mentionOpenId).not.toBe('cli_peer_bot_xyz');

    coordinator.stop();
  });

  it('mentions user on progress cards when mentionOnProgressCard is true, and always mentions pending permission confirmation cards even when false', async () => {
    const tracker = new LarkTurnTracker();
    const mappings = createMemoryCardMappings();
    const sentCards: Array<Record<string, unknown>> = [];
    const updatedCards: Array<Record<string, unknown>> = [];

    const service = {
      getUserName: vi.fn(async (id: string) => id),
      addReaction: vi.fn(async () => ({ reactionId: 'r1' })),
      deleteReaction: vi.fn(async () => {}),
      send: vi.fn(async (input: any) => {
        sentCards.push(input);
        return { messageId: `om_prog_${sentCards.length}` };
      }),
      reply: vi.fn(async (input: any) => {
        sentCards.push(input);
        return { messageId: `om_prog_${sentCards.length}` };
      }),
      update: vi.fn(async (input: any) => {
        updatedCards.push(input);
      }),
      sendInteractiveCard: vi.fn(async () => ({ messageId: 'om_inter_1' })),
      replyInteractiveCard: vi.fn(async () => ({ messageId: 'om_inter_1' })),
      updateInteractiveCard: vi.fn(async () => {})
    } as unknown as LarkCardService;

    let subscribed: ((event: AgentEvent) => void) | undefined;
    const session: Session = {
      id: 'ses_lark_prog_1',
      agentId: 'codex',
      title: 'Progress Mention Test',
      cwd: '/tmp',
      state: 'idle',
      permissionMode: 'default',
      source: 'lark',
      sourceId: 'cli_test_bot_1:oc_group_prog:chat',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };

    let mode: 'normal' | 'permission' = 'normal';
    let turnIndex = 0;
    const runtime: LarkRuntime = {
      start: vi.fn(async () => session),
      getSession: vi.fn(async () => session),
      send: vi.fn(async () => {}),
      resolvePermission: vi.fn(async () => {}),
      dispatch: vi.fn(async () => {
        turnIndex += 1;
        const runtimeTaskId = `rt_prog_${turnIndex}`;
        const currentMode = mode;
        queueMicrotask(() => {
          subscribed?.({ id: `ev_r_${turnIndex}`, sessionId: session.id, sequence: turnIndex * 10 + 1, type: 'task', timestamp: new Date().toISOString(), data: { task: { id: runtimeTaskId, status: 'running' } } });
          if (currentMode === 'permission') {
            subscribed?.({
              id: `ev_perm_${turnIndex}`,
              sessionId: session.id,
              sequence: turnIndex * 10 + 2,
              type: 'permission_request',
              timestamp: new Date().toISOString(),
              data: { id: 'perm_1', source: 'herder_blocked', status: 'pending', title: '确认执行命令', tool: 'Bash', command: 'rm -rf /tmp/demo' }
            });
          } else {
            subscribed?.({ id: `ev_t_${turnIndex}`, sessionId: session.id, sequence: turnIndex * 10 + 2, type: 'text', timestamp: new Date().toISOString(), data: { role: 'assistant', text: '处理完成' } });
            subscribed?.({ id: `ev_d_${turnIndex}`, sessionId: session.id, sequence: turnIndex * 10 + 3, type: 'task', timestamp: new Date().toISOString(), data: { task: { id: runtimeTaskId, status: 'completed' } } });
          }
        });
        return { id: runtimeTaskId, status: 'running' };
      }),
      interrupt: vi.fn(async () => {}),
      subscribe: vi.fn((_sid, listener) => {
        subscribed = listener;
        return () => { subscribed = undefined; };
      })
    };

    const coordinator = new LarkMessageCoordinator(
      runtime,
      service,
      { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      () => 0,
      'ou_bot_self',
      undefined,
      mappings,
      undefined,
      undefined,
      undefined,
      undefined,
      tracker,
      10
    );

    // 1. 开启 mentionOnProgressCard: true -> 过程卡与终态卡都 @ou_alice
    mode = 'normal';
    await coordinator.handle({
      messageId: 'om_msg_on',
      chatId: 'oc_group_prog',
      chatType: 'group',
      messageType: 'text',
      content: JSON.stringify({ text: '@_user_1 帮我查状态' }),
      senderOpenId: 'ou_alice',
      senderType: 'user',
      mentions: [{ key: '@_user_1', name: '测试小猫', openId: 'ou_bot_self' }]
    }, makeBotConfig({ mentionOnProgressCard: true }));
    await vi.waitFor(() => expect(updatedCards.some(c => c.state === 'completed')).toBe(true));

    expect(sentCards[0]?.state).toBe('running');
    expect(sentCards[0]?.mentionOpenId).toBe('ou_alice');
    const runningUpdatesOn = updatedCards.filter(c => c.state === 'running');
    for (const frame of runningUpdatesOn) {
      expect(frame.mentionOpenId).toBe('ou_alice');
    }
    expect(updatedCards.at(-1)?.state).toBe('completed');
    expect(updatedCards.at(-1)?.mentionOpenId).toBe('ou_alice');

    // 2. 默认关闭 mentionOnProgressCard: false，但运行中遇到 herder_blocked 待确认卡 -> 必须 @ou_bob 提醒确认
    mode = 'permission';
    const beforeSent = sentCards.length;
    const beforeUpdates = updatedCards.length;
    await coordinator.handle({
      messageId: 'om_msg_perm',
      chatId: 'oc_group_prog',
      chatType: 'group',
      messageType: 'text',
      content: JSON.stringify({ text: '@_user_1 执行高危命令' }),
      senderOpenId: 'ou_bob',
      senderType: 'user',
      mentions: [{ key: '@_user_1', name: '测试小猫', openId: 'ou_bot_self' }]
    }, makeBotConfig({ mentionOnProgressCard: false }));
    await vi.waitFor(() => {
      const permUpdate = updatedCards.slice(beforeUpdates).find(card =>
        Array.isArray(card.elements) && card.elements.some((el: any) => el?.element_id === 'herder_blocked_notice')
      );
      expect(permUpdate).toBeDefined();
    });

    // 初始纯 running 过程卡不 @
    expect(sentCards[beforeSent]?.state).toBe('running');
    expect(sentCards[beforeSent]?.mentionOpenId).toBeUndefined();
    // 出现待确认权限拦截通知的 running 卡片必须 @ou_bob
    const permUpdate = updatedCards.slice(beforeUpdates).find(card =>
      Array.isArray(card.elements) && card.elements.some((el: any) => el?.element_id === 'herder_blocked_notice')
    );
    expect(permUpdate?.state).toBe('running');
    expect(permUpdate?.mentionOpenId).toBe('ou_bob');

    coordinator.stop();
  });
});

describe('Non-Lark synced turn @mention resolution (LarkTurnSyncService)', () => {
  it('resolves handover ownerOpenId for web/supervision turns and includes @mention on both synced result card and trailing AskUserQuestion card', async () => {
    const repos = createRepositories(':memory:');
    try {
      const botConfig = makeBotConfig();
      await repos.config.set('lark.bots', JSON.stringify([botConfig]));
      await repos.channelMappings.save({
        id: `lark-handover:${botConfig.appId}:oc_handover_1`,
        channel: `lark-handover:${botConfig.appId}`,
        externalId: 'oc_handover_1',
        sessionId: 'ses_web_1',
        extra: JSON.stringify({
          appId: botConfig.appId,
          chatId: 'oc_handover_1',
          sessionId: 'ses_web_1',
          name: '项目托管群',
          ownerOpenId: 'ou_owner_muxue',
          memberOpenIds: ['ou_owner_muxue']
        }),
        createdAt: new Date().toISOString()
      });

      const sentCards: Array<Record<string, unknown>> = [];
      const sentInteractiveCards: Array<Record<string, unknown>> = [];
      const tracker = new LarkTurnTracker();
      const session: Session = {
        id: 'ses_web_1',
        agentId: 'codex',
        title: 'Web Session',
        cwd: '/tmp',
        state: 'idle',
        permissionMode: 'default',
        source: 'web',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      };

      const syncService = new LarkTurnSyncService({
        runtime: {
          getSession: async id => (id === session.id ? session : undefined),
          subscribe: () => () => {},
          onTurnEvent: () => () => {}
        },
        configRepository: repos.config,
        cardMappings: repos.channelMappings,
        turnTracker: tracker,
        resolveService: async () => ({
          send: async input => {
            sentCards.push(input as unknown as Record<string, unknown>);
            return { messageId: `om_sync_${sentCards.length}` };
          },
          update: async () => {},
          sendText: async () => ({ messageId: 'om_txt' }),
          sendInteractiveCard: async input => {
            sentInteractiveCards.push(input as unknown as Record<string, unknown>);
            return { messageId: `om_sync_ask_${sentInteractiveCards.length}` };
          }
        }),
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
      });

      const outcome = await syncService.handleTurnEvent({
        id: 'te_1',
        kind: 'completed',
        sessionId: session.id,
        sessionTitle: session.title,
        sessionSource: 'web',
        agentId: 'codex',
        taskId: 'task_web_1',
        taskOrigin: 'web',
        durationMs: 1_200,
        summary: [
          '调研完成，请拍板：',
          '<agentdock-ask-user-question id="ask_sync_1" title="方案选择">',
          '  <question id="q1" multi="false" allow-other="false">',
          '    <prompt>使用哪种缓存方案？</prompt>',
          '    <option value="redis" recommended="true">Redis</option>',
          '    <option value="mem">内存缓存</option>',
          '  </question>',
          '</agentdock-ask-user-question>'
        ].join('\n'),
        timestamp: new Date().toISOString()
      });

      expect(outcome.action).toBe('synced_card');
      expect(sentCards).toHaveLength(1);
      expect(sentCards[0]?.mentionOpenId).toBe('ou_owner_muxue');
      expect(sentInteractiveCards).toHaveLength(1);
      expect(sentInteractiveCards[0]?.mentionOpenId).toBe('ou_owner_muxue');
      expect(JSON.stringify(sentInteractiveCards[0]?.card)).toContain('<at id=ou_owner_muxue></at>');
      expect(countAtTags(sentInteractiveCards[0]?.card)).toBe(1);
    } finally {
      repos.close();
    }
  });

  it('respects mentionOnProgressCard for streaming frames in LarkTurnSyncService (off by default, on when enabled)', async () => {
    const runScenario = async (mentionOnProgressCard: boolean) => {
      vi.useFakeTimers();
      const repos = createRepositories(':memory:');
      try {
        const botConfig = makeBotConfig({ pushIntervalMs: 500, mentionOnProgressCard });
        await repos.config.set('lark.bots', JSON.stringify([botConfig]));
        await repos.channelMappings.save({
          id: `lark-handover:${botConfig.appId}:oc_handover_stream`,
          channel: `lark-handover:${botConfig.appId}`,
          externalId: 'oc_handover_stream',
          sessionId: 'ses_web_stream',
          extra: JSON.stringify({
            appId: botConfig.appId,
            chatId: 'oc_handover_stream',
            sessionId: 'ses_web_stream',
            name: '流式同步测试群',
            ownerOpenId: 'ou_owner_stream',
            memberOpenIds: ['ou_owner_stream']
          }),
          createdAt: new Date().toISOString()
        });

        const sentCards: Array<Record<string, unknown>> = [];
        const updatedCards: Array<Record<string, unknown>> = [];
        let subscribed: ((event: AgentEvent) => void) | undefined;
        const session: Session = {
          id: 'ses_web_stream',
          agentId: 'codex',
          title: 'Web Stream Session',
          cwd: '/tmp',
          state: 'thinking',
          permissionMode: 'default',
          source: 'web',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        };

        const syncService = new LarkTurnSyncService({
          runtime: {
            getSession: async id => (id === session.id ? session : undefined),
            subscribe: (_sid, listener) => {
              subscribed = listener;
              return () => { subscribed = undefined; };
            },
            onTurnEvent: () => () => {}
          },
          configRepository: repos.config,
          cardMappings: repos.channelMappings,
          turnTracker: new LarkTurnTracker(),
          resolveService: async () => ({
            send: async input => {
              sentCards.push(input as unknown as Record<string, unknown>);
              return { messageId: `om_sync_s_${sentCards.length}` };
            },
            update: async input => {
              updatedCards.push(input as unknown as Record<string, unknown>);
            },
            sendText: async () => ({ messageId: 'om_txt' })
          }),
          nowMs: () => Date.now(),
          log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
        });

        await syncService.handleTurnStart({
          sessionId: session.id,
          taskId: 'task_stream_1',
          prompt: '运行检查',
          agentId: 'codex',
          taskOrigin: 'web',
          timestamp: new Date().toISOString()
        });

        subscribed?.({
          id: 'ev_step_1',
          sessionId: session.id,
          sequence: 1,
          type: 'thinking',
          timestamp: new Date().toISOString(),
          data: { text: '正在检查中...' }
        });

        await vi.advanceTimersByTimeAsync(550);
        await syncService.flushPending();
        expect(sentCards).toHaveLength(1);

        // 验证即使默认过程卡不 @，持久化记录依然保留 mention_open_id 供重启对账终态补刷使用
        const syncRows = await repos.channelMappings.list(`lark-sync-card:${botConfig.appId}`);
        expect(syncRows).toHaveLength(1);
        expect(JSON.parse(syncRows[0]!.extra ?? '{}')).toMatchObject({
          mention_open_id: 'ou_owner_stream',
          state: 'running'
        });

        await syncService.handleTurnEvent({
          id: 'te_done',
          kind: 'completed',
          sessionId: session.id,
          sessionTitle: session.title,
          sessionSource: 'web',
          agentId: 'codex',
          taskId: 'task_stream_1',
          taskOrigin: 'web',
          durationMs: 1_500,
          summary: '检查已全部通过',
          timestamp: new Date().toISOString()
        });

        await syncService.close();
        return { sentCards, updatedCards };
      } finally {
        vi.useRealTimers();
        repos.close();
      }
    };

    const whenOff = await runScenario(false);
    expect(whenOff.sentCards[0]?.state).toBe('running');
    expect(whenOff.sentCards[0]?.mentionOpenId).toBeUndefined();
    expect(whenOff.updatedCards.at(-1)?.state).toBe('completed');
    expect(whenOff.updatedCards.at(-1)?.mentionOpenId).toBe('ou_owner_stream');

    const whenOn = await runScenario(true);
    expect(whenOn.sentCards[0]?.state).toBe('running');
    expect(whenOn.sentCards[0]?.mentionOpenId).toBe('ou_owner_stream');
    expect(whenOn.updatedCards.at(-1)?.state).toBe('completed');
    expect(whenOn.updatedCards.at(-1)?.mentionOpenId).toBe('ou_owner_stream');
  });
});

describe('All outbound Lark card types carry clean @mention', () => {
  it('renders @mention on ConfirmAction, Declarative plugin, TaskRecovery, AI Avatar Choice, NotificationCard, and lark_webhook', async () => {
    const confirmPlugin = defaultOutputPluginRegistry.get(BUILTIN_CONFIRM_ACTION_PLUGIN_ID)!;
    const confirmSpec: ConfirmActionSpec = {
      id: 'cf_1',
      title: '确认回滚',
      risk: 'high',
      summary: '将回滚到上一个稳定版本',
      details: [{ label: '版本', value: 'v1.2.3' }],
      confirmLabel: '确认回滚',
      cancelLabel: '取消',
      allowComment: true
    };
    const confirmCard = confirmActionLarkAdapter.buildCard({
      plugin: confirmPlugin,
      cardId: 'card_cf_1',
      spec: confirmSpec,
      mentionOpenId: 'ou_user_all',
      locale: 'zh-CN'
    });
    expect(countAtTags(confirmCard)).toBe(1);
    expect(JSON.stringify(confirmCard)).toContain('<at id=ou_user_all></at>');

    const declarativePlugin = {
      id: 'custom:release-note',
      name: 'Release Note',
      capabilities: { web: true, lark: true, interactive: true, streamingPlaceholder: true }
    } as OutputPluginDefinition;
    const declAdapter = createDeclarativeLarkAdapter(declarativePlugin);
    const declCard = declAdapter.buildCard({
      plugin: declarativePlugin,
      cardId: 'card_decl_1',
      spec: {
        id: 'rn_1',
        kind: 'action-card',
        title: '发布完成',
        tone: 'blue',
        status: '待确认',
        summary: '全部节点已就绪',
        fields: [{ name: 'version', label: '版本', type: 'text', value: 'v2.0.0', required: false, options: [] }],
        actions: [{ value: 'ack', label: '已阅', style: 'primary' }],
        links: [],
        allowNote: false
      },
      mentionOpenId: 'ou_user_all',
      locale: 'zh-CN'
    });
    expect(countAtTags(declCard)).toBe(1);
    expect(JSON.stringify(declCard)).toContain('<at id=ou_user_all></at>');

    const recoveryRecord = {
      id: 'rec_1',
      sessionId: 'ses_rec_1',
      sessionTitle: '核心会话',
      interruptedTaskId: 't_int_1',
      interruptedPrompt: '继续迁移任务',
      status: 'pending' as const,
      decision: null,
      decidedSource: null,
      decidedBy: null,
      resumedTaskId: null,
      larkAppId: 'cli_bot',
      larkChatId: 'oc_1',
      larkMessageId: 'om_1',
      larkCardId: 'card_rec_1',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      decidedAt: null,
      expiresAt: new Date(Date.now() + 60_000).toISOString()
    };
    const recoveryConfirm = buildTaskRecoveryConfirmCard({ record: recoveryRecord, cardId: 'card_rec_1', mentionOpenId: 'ou_user_all' });
    const recoveryResolved = buildTaskRecoveryResolvedCard({ record: { ...recoveryRecord, status: 'resumed' }, mentionOpenId: 'ou_user_all' });
    expect(countAtTags(recoveryConfirm)).toBe(1);
    expect(countAtTags(recoveryResolved)).toBe(1);

    const choiceCard = buildChoiceCard({
      title: 'AI 替身 · 表情触发',
      markdown: '这一轮交给谁处理？',
      buttons: [{ action: 'avatar_reaction_route', label: '发到主会话', style: 'primary', value: { trigger_id: 'tr_1', route: 'main' } }],
      mentionOpenId: 'ou_user_all'
    });
    const choiceResolved = buildChoiceResolvedCard({ text: '✅ 已发到主会话处理。', mentionOpenId: 'ou_user_all' });
    expect(countAtTags(choiceCard)).toBe(1);
    expect(countAtTags(choiceResolved)).toBe(1);

    const notifPayload: NotificationPayload = {
      id: 'notif_1',
      kind: 'completed',
      sessionId: 'ses_n_1',
      agentId: 'codex',
      sessionTitle: '构建任务',
      summary: '全部检查已通过',
      mentionOpenId: 'ou_user_all',
      timestamp: new Date().toISOString()
    };
    const webhookReq = buildWebhookRequest('lark_webhook', notifPayload);
    const webhookCard = JSON.parse(webhookReq.body).card;
    expect(countAtTags(webhookCard)).toBe(1);
    expect(JSON.stringify(webhookCard)).toContain('<at id=ou_user_all></at>');

    // deliverLarkNotification 解析托管群 ownerOpenId 并注入 sendNotificationCard
    const repos = createRepositories(':memory:');
    try {
      await repos.config.set('lark.bots', JSON.stringify([makeBotConfig()]));
      await repos.channelMappings.save({
        id: 'lark-handover:cli_test_bot_1:oc_notify_grp',
        channel: 'lark-handover:cli_test_bot_1',
        externalId: 'oc_notify_grp',
        sessionId: 'ses_notify_handover',
        extra: JSON.stringify({
          appId: 'cli_test_bot_1',
          chatId: 'oc_notify_grp',
          sessionId: 'ses_notify_handover',
          ownerOpenId: 'ou_notify_owner'
        }),
        createdAt: new Date().toISOString()
      });

      const postedPayloads: Array<Record<string, unknown>> = [];
      const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('tenant_access_token')) {
          return new Response(JSON.stringify({ code: 0, tenant_access_token: 'tok_1', expire: 7200 }), { status: 200 });
        }
        if (url.includes('/im/v1/messages')) {
          const body = JSON.parse(String(init?.body ?? '{}'));
          postedPayloads.push(JSON.parse(body.content));
          return new Response(JSON.stringify({ code: 0, data: { message_id: 'om_notif_sent', chat_id: 'oc_notify_grp' } }), { status: 200 });
        }
        return new Response(JSON.stringify({ code: 0, data: {} }), { status: 200 });
      }) as typeof globalThis.fetch;

      const delivered = await deliverLarkNotification(
        {
          enabled: true,
          appId: 'cli_test_bot_1',
          mode: 'auto_handover_then_fallback',
          fallbackReceiveIdType: 'open_id',
          skipOriginalLarkChat: true,
          includeSummary: true
        },
        { ...notifPayload, sessionId: 'ses_notify_handover', mentionOpenId: undefined },
        { configRepo: repos.config, channelMappings: repos.channelMappings, fetcher: mockFetch }
      );
      expect(delivered.ok).toBe(true);
      expect(postedPayloads).toHaveLength(1);
      expect(countAtTags(postedPayloads[0])).toBe(1);
      expect(JSON.stringify(postedPayloads[0])).toContain('<at id=ou_notify_owner></at>');

      // 直接调 createLarkCardService.sendNotificationCard 也支持 mentionOpenId
      const cardSvc = createLarkCardService({}, mockFetch, { appId: 'cli_test_bot_1', appSecret: 'sec_1' });
      await cardSvc.sendNotificationCard({
        receiveId: 'oc_notify_grp',
        receiveIdType: 'chat_id',
        title: '测试通知',
        markdown: '内容',
        mentionOpenId: 'ou_direct_user'
      });
      expect(countAtTags(postedPayloads[1])).toBe(1);
      expect(JSON.stringify(postedPayloads[1])).toContain('<at id=ou_direct_user></at>');
    } finally {
      repos.close();
    }

    // 确认 defaultLarkOutputPluginAdapterRegistry 涵盖内置 AskUserQuestion
    expect(defaultLarkOutputPluginAdapterRegistry.resolve(defaultOutputPluginRegistry.get(BUILTIN_ASK_USER_QUESTION_PLUGIN_ID)!)).toBeDefined();
  });
});
