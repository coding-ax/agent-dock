import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import {
  ASK_USER_QUESTION_ANSWER_ORIGIN,
  BUILTIN_ASK_USER_QUESTION_PLUGIN_ID,
  BUILTIN_CONFIRM_ACTION_PLUGIN_ID,
  CONFIRM_ACTION_INTERACTION_ORIGIN,
  createDeclarativeOutputPlugin,
  createDefaultOutputPluginRegistry,
  outputPluginInstanceKey,
  serializeAskUserQuestionAnswer,
  serializeConfirmActionInteraction,
  TASK_RECOVERY_ORIGIN,
  type AskUserQuestionAnswerPayload,
  type ConfirmActionInteractionPayload,
  type DeclarativeOutputPluginInteractionPayload
} from '@agent-dock/agent-dock-shared';
import type { Task } from './api';
import { I18nProvider } from './i18n';
import {
  buildOptimisticInteractionPreview,
  collectPluginInteractions,
  describeQueuedTask,
  type OptimisticPluginInteraction
} from './queued-task-display';
import {
  bindOptimisticTask,
  buildTimeline,
  EMOJI_TRIGGER_ORIGIN,
  waitingQueuedTasks,
  type OptimisticMessage,
  type QueuedTask
} from './timeline';

vi.mock('./ComposerEditor', () => ({
  ComposerEditor: () => createElement('div', { 'data-testid': 'composer-editor-mock' })
}));

import { QueuedTasks } from './Composer';

const CJK_RE = /[\u4e00-\u9fff]/;
const noop = () => undefined;

const askPayloadZh: AskUserQuestionAnswerPayload = {
  version: 1,
  questionId: 'ask_storage',
  title: '选择存储方案',
  source: 'web',
  answeredAt: '2026-12-01T00:00:01.000Z',
  answers: [{
    questionId: 'q1',
    prompt: '使用哪种数据库？',
    selectedValues: ['sqlite'],
    selectedLabels: ['SQLite'],
    otherText: '开启 WAL 模式'
  }]
};

const askPayloadEn: AskUserQuestionAnswerPayload = {
  version: 1,
  questionId: 'ask_storage_en',
  title: 'Storage Plan',
  source: 'web',
  answeredAt: '2026-12-01T00:00:01.000Z',
  answers: [{
    questionId: 'q1',
    prompt: 'Which database?',
    selectedValues: ['sqlite'],
    selectedLabels: ['SQLite'],
    otherText: 'Enable WAL mode'
  }]
};

const confirmPayloadZh: ConfirmActionInteractionPayload = {
  version: 1,
  pluginId: BUILTIN_CONFIRM_ACTION_PLUGIN_ID,
  actionId: 'confirm_prod',
  title: '发布到生产环境',
  risk: 'high',
  decision: 'confirm',
  decisionLabel: '确认执行',
  comment: '先灰度 1 个节点',
  source: 'web',
  decidedAt: '2026-12-01T00:00:02.000Z'
};

const confirmPayloadEn: ConfirmActionInteractionPayload = {
  version: 1,
  pluginId: BUILTIN_CONFIRM_ACTION_PLUGIN_ID,
  actionId: 'confirm_prod_en',
  title: 'Deploy to Production',
  risk: 'high',
  decision: 'confirm',
  // 模拟服务端默认中文 decisionLabel：在 en-US 下必须零 CJK 泄漏
  decisionLabel: '确认执行',
  comment: 'Canary 1 node first',
  source: 'web',
  decidedAt: '2026-12-01T00:00:02.000Z'
};

const cancelConfirmPayloadEn: ConfirmActionInteractionPayload = {
  version: 1,
  pluginId: BUILTIN_CONFIRM_ACTION_PLUGIN_ID,
  actionId: 'confirm_drop_en',
  risk: 'high',
  decision: 'cancel',
  decisionLabel: '取消',
  source: 'web',
  decidedAt: '2026-12-01T00:00:03.000Z'
};

const makeTask = (overrides: Partial<Task> & Pick<Task, 'id' | 'prompt' | 'status'>): Task => ({
  sessionId: 'ses_1',
  createdAt: '2026-12-01T00:00:01.000Z',
  updatedAt: '2026-12-01T00:00:01.000Z',
  ...overrides
});

describe('describeQueuedTask bilingual formatting & safety', () => {
  it('formats AskUserQuestion answers cleanly in zh-CN and en-US with zero CJK leaks in en-US', () => {
    const zh = describeQueuedTask({
      origin: ASK_USER_QUESTION_ANSWER_ORIGIN,
      prompt: serializeAskUserQuestionAnswer(askPayloadZh)
    }, 'zh-CN');
    expect(zh.kind).toBe('ask_user_question');
    expect(zh.isInteraction).toBe(true);
    expect(zh.editable).toBe(false);
    expect(zh.badge).toBe('回答询问');
    expect(zh.summary).toBe('选择存储方案 · SQLite、开启 WAL 模式');
    expect(zh.fullText).toBe('回答询问：选择存储方案 · SQLite、开启 WAL 模式');

    const en = describeQueuedTask({
      origin: ASK_USER_QUESTION_ANSWER_ORIGIN,
      prompt: serializeAskUserQuestionAnswer(askPayloadEn)
    }, 'en-US');
    expect(en.badge).toBe('Answer');
    expect(en.summary).toBe('Storage Plan · SQLite, Enable WAL mode');
    expect(en.fullText).toBe('Answer Question: Storage Plan · SQLite, Enable WAL mode');
    expect(CJK_RE.test(en.badge ?? '')).toBe(false);
    expect(CJK_RE.test(en.summary)).toBe(false);
    expect(CJK_RE.test(en.fullText)).toBe(false);
  });

  it('formats ConfirmAction confirm/cancel responses without leaking default Chinese decision labels in en-US', () => {
    const zh = describeQueuedTask({
      origin: CONFIRM_ACTION_INTERACTION_ORIGIN,
      prompt: serializeConfirmActionInteraction(confirmPayloadZh)
    }, 'zh-CN');
    expect(zh.kind).toBe('confirm_action');
    expect(zh.editable).toBe(false);
    expect(zh.badge).toBe('确认操作');
    expect(zh.tone).toBe('emerald');
    expect(zh.summary).toBe('发布到生产环境 · 先灰度 1 个节点');

    const enConfirm = describeQueuedTask({
      origin: CONFIRM_ACTION_INTERACTION_ORIGIN,
      prompt: serializeConfirmActionInteraction(confirmPayloadEn)
    }, 'en-US');
    expect(enConfirm.badge).toBe('Confirm');
    expect(enConfirm.summary).toBe('Deploy to Production · Canary 1 node first');
    expect(CJK_RE.test(enConfirm.badge ?? '')).toBe(false);
    expect(CJK_RE.test(enConfirm.summary)).toBe(false);
    expect(CJK_RE.test(enConfirm.fullText)).toBe(false);

    const enCancel = describeQueuedTask({
      origin: CONFIRM_ACTION_INTERACTION_ORIGIN,
      prompt: serializeConfirmActionInteraction(cancelConfirmPayloadEn)
    }, 'en-US');
    expect(enCancel.badge).toBe('Cancel');
    expect(enCancel.tone).toBe('zinc');
    expect(enCancel.iconName).toBe('shield-off');
    expect(enCancel.summary).toBe('Cancel this action');
    expect(CJK_RE.test(enCancel.summary)).toBe(false);
    expect(CJK_RE.test(enCancel.fullText)).toBe(false);
  });

  it('formats local declarative output plugins and safely falls back on malformed interaction JSON', () => {
    const registry = createDefaultOutputPluginRegistry();
    const deployPlugin = createDeclarativeOutputPlugin({
      id: 'local:deploy-approval',
      name: 'Deploy Approval',
      description: 'Approve prod deploy',
      icon: 'shield-check',
      tagName: 'agentdock-deploy-approval',
      version: '1.0.0',
      defaultEnabled: false,
      kind: 'action-card',
      card: {
        accentTone: 'amber',
        allowNote: true,
        actions: [{ value: 'approve', label: 'Approve', style: 'primary' }]
      }
    });
    registry.register(deployPlugin);

    const payload: DeclarativeOutputPluginInteractionPayload = {
      version: 1,
      pluginId: 'local:deploy-approval',
      pluginName: 'Deploy Approval',
      instanceId: 'dep_1',
      title: 'Release v0.3.35',
      source: 'web',
      actedAt: '2026-12-01T00:00:04.000Z',
      actionValue: 'approve',
      actionLabel: 'Approve',
      fields: [],
      note: 'LGTM'
    };
    const decl = describeQueuedTask({
      origin: deployPlugin.interactionOrigin,
      prompt: JSON.stringify(payload)
    }, 'en-US', registry);
    expect(decl.kind).toBe('output_plugin');
    expect(decl.editable).toBe(false);
    expect(decl.badge).toBe('Deploy Approval');
    expect(decl.summary).toBe('Release v0.3.35 · Approve / LGTM');

    const malformed = describeQueuedTask({
      origin: ASK_USER_QUESTION_ANSWER_ORIGIN,
      prompt: '{broken json'
    }, 'en-US', registry);
    expect(malformed.isInteraction).toBe(true);
    expect(malformed.editable).toBe(false);
    expect(malformed.summary).not.toContain('{broken');

    const plain = describeQueuedTask({ prompt: 'Run full test suite' }, 'en-US', registry);
    expect(plain.kind).toBe('prompt');
    expect(plain.isInteraction).toBe(false);
    expect(plain.editable).toBe(true);
    expect(plain.summary).toBe('Run full test suite');
  });
});

describe('Queued interaction card lifecycle & lock consistency', () => {
  const hidden = new Set([EMOJI_TRIGGER_ORIGIN, 'maintenance', 'handoff', TASK_RECOVERY_ORIGIN]);

  it('shows optimistic interaction immediately while busy, deduplicates SSE arrival across timestamp skew, and dequeues smoothly on running', () => {
    const running = makeTask({ id: 't_run', prompt: 'working', status: 'running', createdAt: '2026-12-01T00:00:00.000Z' });
    const registry = createDefaultOutputPluginRegistry();
    const askPlugin = registry.get(BUILTIN_ASK_USER_QUESTION_PLUGIN_ID)!;

    const preview = buildOptimisticInteractionPreview({
      plugin: askPlugin,
      registry,
      instanceId: 'ask_storage',
      title: '选择存储方案',
      createdAt: '2026-12-01T00:00:01.000Z',
      input: { answers: askPayloadZh.answers }
    })!;
    expect(preview.origin).toBe(ASK_USER_QUESTION_ANSWER_ORIGIN);

    const optimistic: OptimisticMessage = {
      id: 'opt_ask_1',
      prompt: preview.prompt,
      origin: preview.origin,
      interactionKey: preview.interactionKey,
      createdAt: '2026-12-01T00:00:01.000Z',
      placement: 'queue'
    };

    // 1. 请求在途：队列立刻出现 pending 交互卡片行，origin 完整保留
    const pendingRows = waitingQueuedTasks([running], true, [optimistic], hidden);
    expect(pendingRows).toHaveLength(1);
    expect(pendingRows[0]!.pending).toBe(true);
    expect(pendingRows[0]!.origin).toBe(ASK_USER_QUESTION_ANSWER_ORIGIN);

    // 2. SSE task(queued) 先于 HTTP 202 到达，且服务端 answeredAt 与本机差 250ms -> 仍精准认领不重复
    const serverPayload: AskUserQuestionAnswerPayload = {
      ...askPayloadZh,
      answeredAt: '2026-12-01T00:00:01.250Z'
    };
    const queuedFromServer = makeTask({
      id: 't_ask_1',
      prompt: serializeAskUserQuestionAnswer(serverPayload),
      origin: ASK_USER_QUESTION_ANSWER_ORIGIN,
      status: 'queued',
      createdAt: '2026-12-01T00:00:01.250Z',
      updatedAt: '2026-12-01T00:00:01.250Z'
    });
    const sseRows = waitingQueuedTasks([running, queuedFromServer], true, [optimistic], hidden);
    expect(sseRows.map(r => [r.id, r.pending ?? false])).toEqual([['t_ask_1', false]]);

    const bound = bindOptimisticTask([optimistic], queuedFromServer);
    expect(bound[0]!.taskId).toBe('t_ask_1');
    expect(bound[0]!.settled).toBeUndefined();

    // 3. 上一轮结束 -> 该卡片任务变为 running -> 从队列平滑出队，同时在时间线恰好出现一次
    const runningAsk: Task = { ...queuedFromServer, status: 'running', updatedAt: '2026-12-01T00:00:05.000Z' };
    const settled = bindOptimisticTask(bound, runningAsk);
    expect(settled[0]!.settled).toBe(true);
    expect(waitingQueuedTasks([running, runningAsk], true, settled, hidden)).toEqual([]);

    const timeline = buildTimeline([], [{ ...running, status: 'completed' }, runningAsk], settled);
    const askTimelineRows = timeline.filter(row => row.data.origin === ASK_USER_QUESTION_ANSWER_ORIGIN);
    expect(askTimelineRows).toHaveLength(1);
  });

  it('keeps card locked across refresh while queued, unlocks immediately when cancelled, and stays locked when running', () => {
    const key = outputPluginInstanceKey(BUILTIN_ASK_USER_QUESTION_PLUGIN_ID, 'ask_storage');
    const queuedTask = makeTask({
      id: 't_ask_1',
      prompt: serializeAskUserQuestionAnswer(askPayloadZh),
      origin: ASK_USER_QUESTION_ANSWER_ORIGIN,
      status: 'queued'
    });

    // 模拟刷新页面（optimistic 为空、timeline 里尚无事件），但 tasks.data 有 queued 任务 -> 卡片保持锁定
    const lockedOnRefresh = collectPluginInteractions({
      timeline: [],
      tasks: [queuedTask],
      optimistic: {}
    });
    expect(lockedOnRefresh.get(key)).toMatchObject({ questionId: 'ask_storage' });

    // 取消排队后（task 变为 cancelled 且 optimistic 已清理）-> 卡片立即解锁
    const cancelledTask: Task = { ...queuedTask, status: 'cancelled' };
    const unlockedAfterCancel = collectPluginInteractions({
      timeline: [],
      tasks: [cancelledTask],
      optimistic: {}
    });
    expect(unlockedAfterCancel.has(key)).toBe(false);

    // 重新提交新任务 t_ask_2，即使历史 tasks 仍含旧 t_ask_1(cancelled)，卡片仍由 t_ask_2 正确锁定
    const retriedOptimistic: Record<string, OptimisticPluginInteraction> = {
      [key]: { payload: askPayloadZh, taskId: 't_ask_2' }
    };
    const relocked = collectPluginInteractions({
      timeline: [],
      tasks: [cancelledTask],
      optimistic: retriedOptimistic
    });
    expect(relocked.get(key)).toMatchObject({ questionId: 'ask_storage' });
  });
});

describe('QueuedTasks SSR rendering for interactive cards', () => {
  const renderQueue = (tasks: QueuedTask[], locale: 'zh-CN' | 'en-US', steeringTaskId?: string) =>
    renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale },
        createElement(QueuedTasks, {
          tasks,
          steeringTaskId,
          onCancel: noop,
          onSteer: noop,
          onEdit: noop
        })
      )
    );

  it('renders friendly Chinese badges and summaries, hides edit button on interactive cards, and preserves steer/cancel controls', () => {
    const tasks: QueuedTask[] = [
      makeTask({ id: 't_plain', prompt: '普通排队消息', status: 'queued' }),
      makeTask({
        id: 't_ask',
        prompt: serializeAskUserQuestionAnswer(askPayloadZh),
        origin: ASK_USER_QUESTION_ANSWER_ORIGIN,
        status: 'queued'
      }),
      makeTask({
        id: 't_confirm',
        prompt: serializeConfirmActionInteraction(confirmPayloadZh),
        origin: CONFIRM_ACTION_INTERACTION_ORIGIN,
        status: 'queued'
      })
    ];

    const html = renderQueue(tasks, 'zh-CN');
    expect(html).toContain('data-testid="queued-tasks-panel"');
    expect(html).toContain('data-queue-kind="ask_user_question"');
    expect(html).toContain('data-queue-kind="confirm_action"');
    expect(html).toContain('回答询问');
    expect(html).toContain('选择存储方案 · SQLite、开启 WAL 模式');
    expect(html).toContain('确认操作');
    expect(html).toContain('发布到生产环境 · 先灰度 1 个节点');
    // 绝不泄露底层 JSON 字段
    expect(html).not.toContain('selectedValues');
    expect(html).not.toContain('&quot;version&quot;:1');

    // 普通消息保留编辑按钮，交互卡片不渲染编辑按钮
    expect(html).toContain('aria-label="编辑：普通排队消息"');
    expect(html).not.toContain('aria-label="编辑：回答询问');
    expect(html).not.toContain('aria-label="编辑：确认操作');

    // 交互卡片保留「立即发送」和「取消排队并解锁卡片」
    expect(html).toContain('取消排队并解锁卡片：回答询问：选择存储方案 · SQLite、开启 WAL 模式');
    expect(html).toContain('取消排队并解锁卡片：确认操作：发布到生产环境 · 先灰度 1 个节点');
    expect(html.match(/>立即发送<\/button>/g)?.length).toBe(3);

    // steering 态依然展示友好摘要与徽标，绝不回退裸 JSON
    const steeringHtml = renderQueue(tasks, 'zh-CN', 't_ask');
    expect(steeringHtml).toContain('正在打断…');
    expect(steeringHtml).toContain('选择存储方案 · SQLite、开启 WAL 模式');
    expect(steeringHtml).not.toContain('selectedValues');
  });

  it('renders en-US queue rows with zero CJK characters', () => {
    const tasks: QueuedTask[] = [
      makeTask({ id: 't_plain', prompt: 'Follow-up check', status: 'queued' }),
      makeTask({
        id: 't_ask',
        prompt: serializeAskUserQuestionAnswer(askPayloadEn),
        origin: ASK_USER_QUESTION_ANSWER_ORIGIN,
        status: 'queued'
      }),
      makeTask({
        id: 't_confirm',
        prompt: serializeConfirmActionInteraction(confirmPayloadEn),
        origin: CONFIRM_ACTION_INTERACTION_ORIGIN,
        status: 'queued'
      }),
      makeTask({
        id: 't_cancel',
        prompt: serializeConfirmActionInteraction(cancelConfirmPayloadEn),
        origin: CONFIRM_ACTION_INTERACTION_ORIGIN,
        status: 'queued'
      })
    ];

    const html = renderQueue(tasks, 'en-US');
    expect(html).toContain('Waiting to send');
    expect(html).toContain('Answer');
    expect(html).toContain('Storage Plan · SQLite, Enable WAL mode');
    expect(html).toContain('Confirm');
    expect(html).toContain('Deploy to Production · Canary 1 node first');
    expect(html).toContain('Cancel');
    expect(html).toContain('Cancel this action');
    expect(html).toContain('Send now');
    expect(html).toContain('aria-label="Edit: Follow-up check"');
    expect(html).not.toContain('aria-label="Edit: Answer');
    expect(html).not.toContain('aria-label="Edit: Confirm');
    expect(CJK_RE.test(html), `en-US QueuedTasks HTML leaked CJK: ${html}`).toBe(false);
  });

  it('merges persisted skipped AskUserQuestion states without timeline events/tasks and never creates optimistic queue previews on skip', () => {
    const skippedPayload: AskUserQuestionAnswerPayload = {
      version: 1,
      questionId: 'ask_persisted_skip',
      title: 'Release Choice',
      status: 'skipped',
      skipped: true,
      source: 'web',
      answeredAt: '2026-12-01T07:10:00.000Z',
      answers: []
    };

    const collected = collectPluginInteractions({
      timeline: [],
      tasks: [],
      persisted: [{
        pluginId: BUILTIN_ASK_USER_QUESTION_PLUGIN_ID,
        instanceId: 'ask_persisted_skip',
        payload: skippedPayload
      }]
    });
    expect(collected.get(outputPluginInstanceKey(BUILTIN_ASK_USER_QUESTION_PLUGIN_ID, 'ask_persisted_skip'))).toEqual(skippedPayload);

    const registry = createDefaultOutputPluginRegistry();
    const askPlugin = registry.get(BUILTIN_ASK_USER_QUESTION_PLUGIN_ID)!;
    const preview = buildOptimisticInteractionPreview({
      plugin: askPlugin,
      registry,
      instanceId: 'ask_persisted_skip',
      title: 'Release Choice',
      createdAt: '2026-12-01T07:10:00.000Z',
      input: { skip: true }
    });
    expect(preview).toBeUndefined();
  });
});
