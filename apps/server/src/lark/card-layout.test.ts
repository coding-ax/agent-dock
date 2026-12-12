import { describe, expect, it } from 'vitest';
import {
  BUILTIN_CONFIRM_ACTION_PLUGIN_ID,
  type AskUserQuestionAnswerPayload,
  type AskUserQuestionSpec,
  type ConfirmActionInteractionPayload,
  type ConfirmActionSpec,
  type DeclarativeOutputPluginInteractionPayload,
  type DeclarativeOutputPluginSpec,
  type OutputPluginDefinition,
  type TaskRecoveryRecord
} from '@agent-dock/agent-dock-shared';
import { buildWebhookRequest, type NotificationPayload } from '../notifications/delivery.js';
import { buildTaskRecoveryConfirmCard, buildTaskRecoveryResolvedCard } from '../task-recovery/lark-card.js';
import {
  buildLarkAskUserQuestionAnsweredCard,
  buildLarkAskUserQuestionAnsweredFallbackCard,
  buildLarkAskUserQuestionCard,
  buildLarkAskUserQuestionFallbackCard
} from './ask-user-question-card.js';
import {
  LARK_COMPACT_BODY_PADDING,
  LARK_COMPACT_BODY_VERTICAL_SPACING,
  LARK_COMPACT_FOOTER_ELEMENT_ID,
  LARK_COMPACT_HEADER_PADDING,
  LARK_COMPACT_STATUS_HEADER_ELEMENT_ID,
  LARK_MODERN_HEADERLESS_BODY_PADDING
} from './card-layout.js';
import { confirmActionLarkAdapter } from './output-plugins/confirm-action-adapter.js';
import { createDeclarativeLarkAdapter } from './output-plugins/declarative-adapter.js';
import { LARK_RUNNING_TASKS_ELEMENT_ID, withLarkCardRunningTasks } from './running-tasks.js';
import { buildChoiceCard, buildChoiceResolvedCard } from './service.js';

const SCHEMA2_PX_VALUE_RE = /^(?:[0-9]|[1-9][0-9])px$/;
const SCHEMA2_SPACING_ENUMS = new Set(['small', 'medium', 'large', 'extra_large']);

function assertValidSchema2Padding(value: unknown, label: string) {
  expect(typeof value, `${label} must be a string`).toBe('string');
  const parts = String(value).trim().split(/\s+/);
  expect([1, 2, 4].includes(parts.length), `${label} must have 1, 2, or 4 px tokens: ${value}`).toBe(true);
  for (const part of parts) {
    expect(SCHEMA2_PX_VALUE_RE.test(part), `${label} token out of [0,99]px range: ${part}`).toBe(true);
  }
}

function assertValidSchema2Spacing(value: unknown, label: string) {
  expect(typeof value, `${label} must be a string`).toBe('string');
  const s = String(value).trim();
  const valid = SCHEMA2_SPACING_ENUMS.has(s) || SCHEMA2_PX_VALUE_RE.test(s);
  expect(valid, `${label} is not a valid Schema 2.0 spacing value: ${value}`).toBe(true);
}

function walkNodes(node: unknown, visit: (rec: Record<string, any>) => void) {
  if (Array.isArray(node)) {
    for (const item of node) walkNodes(item, visit);
    return;
  }
  if (!node || typeof node !== 'object') return;
  const rec = node as Record<string, any>;
  visit(rec);
  for (const val of Object.values(rec)) {
    if (val && typeof val === 'object') walkNodes(val, visit);
  }
}

function assertCompactHeaderedCard(card: Record<string, any>, name: string, options: { allowSubtitle?: boolean } = {}) {
  expect(card.schema, `${name}: schema`).toBe('2.0');
  expect(card.header, `${name}: header`).toBeDefined();
  assertValidSchema2Padding(card.header.padding, `${name}.header.padding`);
  expect(card.header.padding, `${name}: compact header padding`).toBe(LARK_COMPACT_HEADER_PADDING);
  if (!options.allowSubtitle) {
    expect(card.header.subtitle, `${name}: redundant header subtitle should be omitted`).toBeUndefined();
  }
  expect(card.body, `${name}: body`).toBeDefined();
  assertValidSchema2Padding(card.body.padding, `${name}.body.padding`);
  expect(card.body.padding, `${name}: compact body padding`).toBe(LARK_COMPACT_BODY_PADDING);
  assertValidSchema2Spacing(card.body.vertical_spacing, `${name}.body.vertical_spacing`);
  expect(card.body.vertical_spacing, `${name}: compact vertical_spacing`).toBe(LARK_COMPACT_BODY_VERTICAL_SPACING);

  // Verify every nested padding / vertical_spacing / margin / button size follows Schema 2.0 compact rules
  walkNodes(card.body, node => {
    if (node.padding !== undefined) assertValidSchema2Padding(node.padding, `${name}.node.padding`);
    if (node.vertical_spacing !== undefined) assertValidSchema2Spacing(node.vertical_spacing, `${name}.node.vertical_spacing`);
    if (node.tag === 'button') {
      expect(node.size, `${name}: interactive button should use compact small size`).toBe('small');
    }
    if (node.element_id === 'task_source_badge') {
      expect(node.margin, `${name}: source badge should not stack extra bottom margin`).toBe('0px');
    }
  });
}

function assertModernHeaderlessResolvedCard(
  card: Record<string, any>,
  name: string,
  expected: { statusColor: string; statusTag: string }
) {
  expect(card.schema, `${name}: schema`).toBe('2.0');
  expect(card.header, `${name}: resolved card must omit legacy colored banner header`).toBeUndefined();
  expect(card.body, `${name}: body`).toBeDefined();
  assertValidSchema2Padding(card.body.padding, `${name}.body.padding`);
  expect(card.body.padding, `${name}: Trace-aligned headerless body padding`).toBe(LARK_MODERN_HEADERLESS_BODY_PADDING);
  assertValidSchema2Spacing(card.body.vertical_spacing, `${name}.body.vertical_spacing`);
  expect(card.body.vertical_spacing, `${name}: compact vertical_spacing`).toBe(LARK_COMPACT_BODY_VERTICAL_SPACING);

  const statusRow = card.body.elements.find((el: any) => el?.element_id === LARK_COMPACT_STATUS_HEADER_ELEMENT_ID);
  expect(statusRow, `${name}: inline status header row`).toBeDefined();
  expect(statusRow.tag).toBe('column_set');
  expect(statusRow.columns).toHaveLength(2);
  expect(statusRow.columns[1].elements[0].content).toBe(`<text_tag color='${expected.statusColor}'>${expected.statusTag}</text_tag>`);

  walkNodes(card.body, node => {
    if (node.padding !== undefined) assertValidSchema2Padding(node.padding, `${name}.node.padding`);
    if (node.vertical_spacing !== undefined) assertValidSchema2Spacing(node.vertical_spacing, `${name}.node.vertical_spacing`);
    if (node.tag === 'button' || node.tag === 'form') {
      throw new Error(`${name}: resolved card must not contain interactive ${node.tag}`);
    }
    if (node.element_id === 'task_source_badge') {
      expect(node.margin, `${name}: source badge should not stack extra bottom margin`).toBe('0px');
    }
  });
}

describe('Feishu Schema 2.0 compact card layout & anti-padding-bloat invariants', () => {
  const askSpecSingle: AskUserQuestionSpec = {
    id: 'ask_metis',
    title: 'Metis 直播数据接入（#3129535）下一步怎么定？',
    questions: [{
      id: 'q1',
      prompt: '3 仓 MR 均已开发测完且 0 冲突，当前卡在下游 Hive/PSM 加白与平台配置。接下来怎么处理？',
      multi: false,
      allowOther: true,
      options: [
        { value: 'merge', label: '合入主干', description: '先合入代码等待配置', recommended: true },
        { value: 'wait', label: '等待加白', description: '配置就绪后一并合入' }
      ]
    }]
  };

  const askSpecMulti: AskUserQuestionSpec = {
    id: 'ask_multi',
    title: '发布配置确认',
    questions: [
      { id: 'q1', prompt: '目标环境', multi: false, allowOther: false, options: [{ value: 'prod', label: '生产', recommended: true }] },
      { id: 'q2', prompt: '附加检查', multi: true, allowOther: true, options: [{ value: 'smoke', label: '冒烟' }] }
    ]
  };

  const askAnsweredPayload: AskUserQuestionAnswerPayload = {
    version: 1,
    questionId: 'ask_metis',
    title: 'Metis 直播数据接入（#3129535）下一步怎么定？',
    source: 'web',
    answeredAt: '2026-12-01T06:54:00.000Z',
    answers: [{
      questionId: 'q1',
      prompt: '3 仓 MR（search_ai_platform!766 / monorepo!7067 / cli!138）均已开发测完且 0 冲突，当前卡在下游 Hive/PSM 加白与平台配置。接下来怎么处理？',
      selectedValues: [],
      selectedLabels: [],
      otherText: '已回复 单纯关个卡'
    }]
  };

  const confirmPlugin = { id: BUILTIN_CONFIRM_ACTION_PLUGIN_ID, name: 'ConfirmAction' } as OutputPluginDefinition;
  const confirmSpec: ConfirmActionSpec = {
    id: 'c1',
    title: '生产发布确认',
    summary: '即将发布 v0.4.60',
    risk: 'high',
    details: [{ label: '目标集群', value: 'prod-cn' }],
    command: 'pnpm release',
    confirmLabel: '确认发布',
    cancelLabel: '取消',
    allowComment: true
  };
  const confirmPayload: ConfirmActionInteractionPayload = {
    version: 1,
    pluginId: BUILTIN_CONFIRM_ACTION_PLUGIN_ID,
    actionId: 'c1',
    title: '生产发布确认',
    decision: 'confirm',
    decisionLabel: '确认发布',
    source: 'web',
    decidedAt: '2026-12-01T06:54:00.000Z'
  };

  const declPlugin = {
    id: 'custom:release',
    name: '发布审批',
    capabilities: { web: true, lark: true, interactive: true, streamingPlaceholder: true }
  } as OutputPluginDefinition;
  const declAdapter = createDeclarativeLarkAdapter(declPlugin);
  const declSpec: DeclarativeOutputPluginSpec = {
    id: 'd1',
    kind: 'action-card',
    title: '灰度审批',
    tone: 'amber',
    status: '待审批',
    summary: '灰度 10% 流量',
    fields: [{ name: 'ver', label: '版本', type: 'text', value: '0.4.60', required: false, options: [] }],
    actions: [{ value: 'approve', label: '批准', style: 'primary' }],
    links: [{ label: '查看变更', href: 'https://example.com/pr/1' }],
    allowNote: true
  };
  const declPayload: DeclarativeOutputPluginInteractionPayload = {
    version: 1,
    pluginId: declPlugin.id,
    pluginName: declPlugin.name,
    instanceId: 'd1',
    title: '灰度审批',
    source: 'web',
    actedAt: '2026-12-01T06:54:00.000Z',
    actionValue: 'approve',
    actionLabel: '批准',
    fields: []
  };

  const recoveryRecord: TaskRecoveryRecord = {
    id: 'rec_1',
    sessionId: 'ses_1',
    interruptedTaskId: 't1',
    rootTaskId: 't1',
    originalPrompt: '跑完测试并汇报',
    interruptReason: 'daemon_restart',
    interruptedAt: '2026-12-01T06:50:00.000Z',
    detectedAt: '2026-12-01T06:51:00.000Z',
    mode: 'confirm',
    status: 'pending_confirm',
    attemptCount: 0,
    createdAt: '2026-12-01T06:51:00.000Z',
    updatedAt: '2026-12-01T06:51:00.000Z'
  };

  it('enforces compact header/body padding, tight vertical spacing, small buttons, and no redundant subtitles across all Schema 2.0 card families', () => {
    const headeredCards: Array<[string, Record<string, any>]> = [
      ['ask-pending-single', buildLarkAskUserQuestionCard({ cardId: 'a1', spec: askSpecSingle, sessionId: 'ses_1', webBaseUrl: 'http://127.0.0.1:4310', locale: 'zh-CN' })],
      ['ask-pending-multi', buildLarkAskUserQuestionCard({ cardId: 'a2', spec: askSpecMulti, sessionId: 'ses_1', webBaseUrl: 'http://127.0.0.1:4310', locale: 'zh-CN' })],
      ['ask-fallback', buildLarkAskUserQuestionFallbackCard({ cardId: 'a3', spec: askSpecSingle, sessionId: 'ses_1', webBaseUrl: 'http://127.0.0.1:4310', locale: 'zh-CN' })],
      ['confirm-pending', confirmActionLarkAdapter.buildCard({ cardId: 'c1', plugin: confirmPlugin, spec: confirmSpec, sessionId: 'ses_1', webBaseUrl: 'http://127.0.0.1:4310', locale: 'zh-CN' })],
      ['declarative-pending', declAdapter.buildCard({ cardId: 'd1', plugin: declPlugin, spec: declSpec, sessionId: 'ses_1', webBaseUrl: 'http://127.0.0.1:4310', locale: 'zh-CN' })],
      ['declarative-answered', declAdapter.buildAnsweredCard!({ plugin: declPlugin, payload: declPayload, sessionId: 'ses_1', webBaseUrl: 'http://127.0.0.1:4310', locale: 'zh-CN' })],
      ['recovery-confirm', buildTaskRecoveryConfirmCard({ record: recoveryRecord, cardId: 'r1', webBaseUrl: 'http://127.0.0.1:4310', locale: 'zh-CN' })],
      ['recovery-resolved', buildTaskRecoveryResolvedCard({ record: { ...recoveryRecord, status: 'resumed', decidedSource: 'web', decidedAt: '2026-12-01T06:55:00.000Z' }, webBaseUrl: 'http://127.0.0.1:4310', locale: 'zh-CN' })],
      ['choice-card', buildChoiceCard({ title: '选择路由', markdown: '发到哪？', sourceBadge: { label: '🕊️ 飞书表情', color: 'turquoise' }, buttons: [{ action: 'route', label: '主会话', style: 'primary' }] })]
    ];

    for (const [name, card] of headeredCards) {
      assertCompactHeaderedCard(card, name);
    }

    const askSkippedPayload: AskUserQuestionAnswerPayload = {
      version: 1,
      questionId: 'ask_metis',
      title: 'Metis 直播数据接入（#3129535）下一步怎么定？',
      status: 'skipped',
      skipped: true,
      source: 'web',
      answeredAt: '2026-12-01T06:54:00.000Z',
      answers: []
    };
    const confirmCancelPayload: ConfirmActionInteractionPayload = {
      ...confirmPayload,
      decision: 'cancel',
      decisionLabel: '取消'
    };

    const resolvedHeaderlessCards: Array<[string, Record<string, any>, { statusColor: string; statusTag: string }]> = [
      ['ask-answered', buildLarkAskUserQuestionAnsweredCard({ payload: askAnsweredPayload, sessionId: 'ses_1', webBaseUrl: 'http://127.0.0.1:4310', locale: 'zh-CN' }), { statusColor: 'green', statusTag: '已回答' }],
      ['ask-answered-fallback', buildLarkAskUserQuestionAnsweredFallbackCard({ payload: askAnsweredPayload, sessionId: 'ses_1', webBaseUrl: 'http://127.0.0.1:4310', locale: 'zh-CN' }), { statusColor: 'green', statusTag: '已回答' }],
      ['ask-skipped', buildLarkAskUserQuestionAnsweredCard({ payload: askSkippedPayload, sessionId: 'ses_1', webBaseUrl: 'http://127.0.0.1:4310', locale: 'zh-CN' }), { statusColor: 'neutral', statusTag: '已跳过' }],
      ['ask-skipped-fallback', buildLarkAskUserQuestionAnsweredFallbackCard({ payload: askSkippedPayload, sessionId: 'ses_1', webBaseUrl: 'http://127.0.0.1:4310', locale: 'zh-CN' }), { statusColor: 'neutral', statusTag: '已跳过' }],
      ['confirm-confirmed', confirmActionLarkAdapter.buildAnsweredCard!({ plugin: confirmPlugin, payload: confirmPayload, sessionId: 'ses_1', webBaseUrl: 'http://127.0.0.1:4310', locale: 'zh-CN' }), { statusColor: 'green', statusTag: '已确认执行' }],
      ['confirm-cancelled', confirmActionLarkAdapter.buildAnsweredCard!({ plugin: confirmPlugin, payload: confirmCancelPayload, sessionId: 'ses_1', webBaseUrl: 'http://127.0.0.1:4310', locale: 'zh-CN' }), { statusColor: 'neutral', statusTag: '已取消操作' }]
    ];

    for (const [name, card, expected] of resolvedHeaderlessCards) {
      assertModernHeaderlessResolvedCard(card, name, expected);
    }

    const choiceResolved = buildChoiceResolvedCard({ text: '已处理', sourceBadge: { label: '🕊️ 飞书表情', color: 'turquoise' } }) as any;
    expect(choiceResolved.body.padding).toBe(LARK_COMPACT_BODY_PADDING);
    expect(choiceResolved.body.vertical_spacing).toBe(LARK_COMPACT_BODY_VERTICAL_SPACING);

    const notifyPayload: NotificationPayload = {
      id: 'n1',
      kind: 'completed',
      sessionId: 'ses_1',
      agentId: 'claude',
      sessionTitle: 'Build',
      sessionSource: 'lark',
      summary: 'All passed',
      timestamp: '2026-12-01T06:54:00Z'
    };
    const webhookCard = JSON.parse(buildWebhookRequest('lark_webhook', notifyPayload).body).card;
    assertCompactHeaderedCard(webhookCard, 'lark-webhook');
  });

  it('uses headerless inline status row, restrained divider, and merged single-row footer on answered and skipped cards while preserving running-tasks insertion order', () => {
    const answered = buildLarkAskUserQuestionAnsweredCard({
      payload: askAnsweredPayload,
      sessionId: 'ses_35d0ac9a',
      webBaseUrl: 'http://127.0.0.1:4310',
      locale: 'zh-CN'
    }) as any;

    // 无顶栏彩色横幅，顶层元素为：来源徽标 + 内联标题状态行 + 细分割线 + 问答正文 + 单行合并页脚
    expect(answered.header).toBeUndefined();
    expect(answered.body.padding).toBe(LARK_MODERN_HEADERLESS_BODY_PADDING);
    expect(answered.body.elements).toHaveLength(5);
    expect(answered.body.elements[0].element_id).toBe('task_source_badge');
    expect(answered.body.elements[1].element_id).toBe(LARK_COMPACT_STATUS_HEADER_ELEMENT_ID);
    expect(answered.body.elements[1].columns[0].elements[0].content).toBe('**Metis 直播数据接入（#3129535）下一步怎么定？**');
    expect(answered.body.elements[1].columns[1].elements[0].content).toBe("<text_tag color='green'>已回答</text_tag>");
    expect(answered.body.elements[2]).toEqual({ tag: 'hr', margin: '4px 0px' });
    expect(answered.body.elements[3].tag).toBe('markdown');
    expect(answered.body.elements[3].content).toContain("<font color='grey'>问题：</font>");
    expect(answered.body.elements[3].content).toContain('**回答：** 已回复 单纯关个卡');

    const footer = answered.body.elements[4];
    expect(footer.tag).toBe('column_set');
    expect(footer.element_id).toBe(LARK_COMPACT_FOOTER_ELEMENT_ID);
    expect(footer.margin).toBe('4px 0px 0px 0px');
    expect(footer.columns).toHaveLength(2);
    expect(footer.columns[0].elements[0].content).toContain('已同步至 AgentDock 会话并继续执行');
    expect(footer.columns[1].elements[0].content).toContain('/sessions/ses_35d0ac9a');

    // 已跳过态：无顶栏、无多余分割线、无重复「已跳过」标签，仅 4 个紧凑元素
    const skipped = buildLarkAskUserQuestionAnsweredCard({
      payload: {
        ...askAnsweredPayload,
        status: 'skipped',
        skipped: true,
        answers: []
      },
      sessionId: 'ses_35d0ac9a',
      webBaseUrl: 'http://127.0.0.1:4310',
      locale: 'zh-CN'
    }) as any;
    expect(skipped.header).toBeUndefined();
    expect(skipped.body.elements).toHaveLength(4);
    expect(skipped.body.elements[1].element_id).toBe(LARK_COMPACT_STATUS_HEADER_ELEMENT_ID);
    expect(skipped.body.elements[1].columns[1].elements[0].content).toBe("<text_tag color='neutral'>已跳过</text_tag>");
    expect(skipped.body.elements[2].tag).toBe('markdown');
    expect(skipped.body.elements[2].content).not.toContain('<text_tag');
    expect(skipped.body.elements[2].content).toContain('已跳过此询问');

    // 无 webBaseUrl 时退化为单条 x-small markdown，不产生空分栏
    const answeredNoUrl = buildLarkAskUserQuestionAnsweredCard({
      payload: askAnsweredPayload,
      locale: 'en-US'
    }) as any;
    const footerNoUrl = answeredNoUrl.body.elements.at(-1);
    expect(footerNoUrl.tag).toBe('markdown');
    expect(footerNoUrl.element_id).toBe(LARK_COMPACT_FOOTER_ELEMENT_ID);
    expect(footerNoUrl.content).toContain('Synced to AgentDock session and continuing');

    // withLarkCardRunningTasks 在回答卡的 column_set 页脚之前插入在途任务面板
    const withRunning = withLarkCardRunningTasks(
      answered,
      [{ id: 'atask_1', title: '并行任务', sessionId: 'ses_side' }],
      { webBaseUrl: 'http://127.0.0.1:4310', locale: 'zh-CN' }
    ) as any;
    expect(withRunning.body.elements.at(-2)?.element_id).toBe(LARK_RUNNING_TASKS_ELEMENT_ID);
    expect(withRunning.body.elements.at(-1)?.element_id).toBe(LARK_COMPACT_FOOTER_ELEMENT_ID);
  });
});
