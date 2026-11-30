import { EventEmitter } from 'node:events';
import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRepositories } from '@agent-dock/agent-dock-storage';
import type {
  AgentEvent,
  RepositoryBundle,
  RuntimeTurnEvent,
  RuntimeTurnStartedEvent,
  Session,
  TaskRecord
} from '@agent-dock/agent-dock-shared';
import { AssistantStore } from '../assistant/store.js';
import { deliverLarkNotification } from '../notifications/delivery.js';
import { initWebAccess } from '../web-access.js';
import { buildLarkAskUserQuestionCard } from './ask-user-question-card.js';
import { saveLarkConfig } from './config.js';
import { larkHandoverChannel } from './handover-binding.js';
import { LarkMessageCoordinator } from './listener.js';
import { confirmActionLarkAdapter } from './output-plugins/confirm-action-adapter.js';
import { registerLarkRoutes } from './routes.js';
import {
  buildLarkRunningTasksElement,
  buildRunningTaskSessionUrl,
  createMainSessionRunningTasksProvider,
  formatRunningTaskTitle,
  LARK_RUNNING_TASKS_COLLAPSE_THRESHOLD,
  LARK_RUNNING_TASKS_ELEMENT_ID,
  LARK_RUNNING_TASKS_MAX_VISIBLE,
  normalizeSafeRunningTaskBaseUrl,
  resolveRunningTasksSafely,
  withLarkCardRunningTasks,
  type LarkRunningTask
} from './running-tasks.js';
import {
  buildLarkCard,
  LarkCardService,
  larkCardSafeLimits,
  type LarkCardInput,
  type LarkSendInput,
  type LarkUpdateInput
} from './service.js';
import { LarkTurnTracker } from './turn-tracker.js';
import {
  LarkTurnSyncService,
  type LarkTurnSyncCardPort,
  type LarkTurnSyncRuntime
} from './turn-sync.js';

const bundles: RepositoryBundle[] = [];
const stores: AssistantStore[] = [];
const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length) {
    const fn = cleanups.pop()!;
    await fn();
  }
  bundles.splice(0).forEach(b => b.close());
  stores.splice(0).forEach(s => s.close());
  initWebAccess('');
});

function findByElementId(value: unknown, elementId: string): Record<string, unknown> | undefined {
  if (Array.isArray(value)) {
    for (const item of value) {
      const hit = findByElementId(item, elementId);
      if (hit) return hit;
    }
    return undefined;
  }
  if (!value || typeof value !== 'object') return undefined;
  const record = value as Record<string, unknown>;
  if (record.element_id === elementId) return record;
  for (const child of Object.values(record)) {
    const hit = findByElementId(child, elementId);
    if (hit) return hit;
  }
  return undefined;
}

function countCardComponents(value: unknown): number {
  if (Array.isArray(value)) return value.reduce((sum, item) => sum + countCardComponents(item), 0);
  if (!value || typeof value !== 'object') return 0;
  const record = value as Record<string, unknown>;
  return (typeof record.tag === 'string' ? 1 : 0)
    + Object.values(record).reduce<number>((sum, item) => sum + countCardComponents(item), 0);
}

const noopLog = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

describe('buildLarkRunningTasksElement & buildLarkCard running tasks block', () => {
  it('omits the block completely when there are 0 running tasks', () => {
    expect(buildLarkRunningTasksElement(undefined, { webBaseUrl: 'https://dock.example.com' })).toBeUndefined();
    expect(buildLarkRunningTasksElement([], { webBaseUrl: 'https://dock.example.com' })).toBeUndefined();

    const card = buildLarkCard({
      state: 'completed',
      taskId: 't0',
      sessionId: 'ses_main',
      webBaseUrl: 'https://dock.example.com',
      markdown: '已完成汇报。',
      runningTasks: [],
      locale: 'zh-CN'
    });
    expect(findByElementId(card, LARK_RUNNING_TASKS_ELEMENT_ID)).toBeUndefined();
    expect(JSON.stringify(card)).not.toContain('任务执行中');
  });

  it('expands by default for 1 or 2 running tasks with clickable session links', () => {
    const oneTask: LarkRunningTask[] = [
      { id: 'atask_1', title: '排查飞书卡片进度问题', sessionId: 'ses_side_1' }
    ];
    const card1 = buildLarkCard({
      state: 'completed',
      taskId: 't1',
      sessionId: 'ses_main',
      webBaseUrl: 'https://dock.example.com/',
      markdown: '正在跟进。',
      runningTasks: oneTask,
      locale: 'zh-CN'
    });
    const panel1 = findByElementId(card1, LARK_RUNNING_TASKS_ELEMENT_ID) as any;
    expect(panel1).toBeDefined();
    expect(panel1.tag).toBe('collapsible_panel');
    expect(panel1.expanded).toBe(true);
    expect(panel1.header.title.content).toContain('1 个任务执行中');
    expect(panel1.elements[0].content).toBe('• [排查飞书卡片进度问题](https://dock.example.com/sessions/ses_side_1)');
    // 不污染卡片会话列表摘要
    expect((card1 as any).config.summary.content).not.toContain('任务执行中');

    const twoTasks: LarkRunningTask[] = [
      { id: 'atask_1', title: '修复 Trace 卡片', sessionId: 'ses_side_1' },
      { id: 'atask_2', title: '补充单测覆盖', sessionId: 'ses_side_2' }
    ];
    const card2 = buildLarkCard({
      state: 'running',
      taskId: 't2',
      sessionId: 'ses_main',
      webBaseUrl: 'https://dock.example.com',
      markdown: '正在思考中…',
      runningTasks: twoTasks,
      locale: 'zh-CN'
    });
    const panel2 = findByElementId(card2, LARK_RUNNING_TASKS_ELEMENT_ID) as any;
    expect(panel2.expanded).toBe(true);
    expect(panel2.header.title.content).toContain('2 个任务执行中');
    expect(panel2.elements[0].content).toBe([
      '• [修复 Trace 卡片](https://dock.example.com/sessions/ses_side_1)',
      '• [补充单测覆盖](https://dock.example.com/sessions/ses_side_2)'
    ].join('\n'));
    // 位于正文之后、底部页脚之前
    const bodyElements = (card2 as any).body.elements as Array<Record<string, unknown>>;
    expect(bodyElements.at(-2)?.element_id).toBe(LARK_RUNNING_TASKS_ELEMENT_ID);
    expect(bodyElements.at(-1)?.tag).toBe('column_set');
  });

  it('collapses by default when > 2 running tasks and displays "x 个任务执行中" in header', () => {
    expect(LARK_RUNNING_TASKS_COLLAPSE_THRESHOLD).toBe(2);
    const threeTasks: LarkRunningTask[] = [
      { id: 'atask_1', title: '任务一', sessionId: 'ses_1' },
      { id: 'atask_2', title: '任务二', sessionId: 'ses_2' },
      { id: 'atask_3', title: '任务三', sessionId: 'ses_3' }
    ];
    const card = buildLarkCard({
      state: 'completed',
      taskId: 't3',
      sessionId: 'ses_main',
      webBaseUrl: 'https://dock.example.com',
      markdown: '收到，三件事并行推进中。',
      runningTasks: threeTasks,
      locale: 'zh-CN'
    });
    const panel = findByElementId(card, LARK_RUNNING_TASKS_ELEMENT_ID) as any;
    expect(panel).toBeDefined();
    expect(panel.tag).toBe('collapsible_panel');
    expect(panel.expanded).toBe(false);
    expect(panel.header.title.content).toContain('3 个任务执行中');
    expect(panel.elements[0].content).toContain('• [任务一](https://dock.example.com/sessions/ses_1)');
    expect(panel.elements[0].content).toContain('• [任务二](https://dock.example.com/sessions/ses_2)');
    expect(panel.elements[0].content).toContain('• [任务三](https://dock.example.com/sessions/ses_3)');

    // 英文 locale 同样正确切换且不泄漏任何 CJK 字符
    const enCard = buildLarkCard({
      state: 'completed',
      taskId: 't_en',
      sessionId: 'ses_main',
      webBaseUrl: 'https://dock.example.com',
      markdown: 'Status summary.',
      runningTasks: [
        { id: 'atask_1', title: 'Task One', sessionId: 'ses_1' },
        { id: 'atask_2', title: 'Task Two', sessionId: 'ses_2' },
        { id: 'atask_3', title: 'Task Three', sessionId: 'ses_3' }
      ],
      locale: 'en-US'
    });
    const enPanel = findByElementId(enCard, LARK_RUNNING_TASKS_ELEMENT_ID) as any;
    expect(enPanel.expanded).toBe(false);
    expect(enPanel.header.title.content).toContain('3 running task(s)');
    expect(/[\u4e00-\u9fff]/.test(JSON.stringify(enPanel))).toBe(false);
  });

  it('strictly never appends ?t= access tokens or any credentials into running task hyperlinks', () => {
    initWebAccess('ultra-secret-master-key-for-test', 3_600_000);

    const card = buildLarkCard({
      state: 'completed',
      taskId: 't_sec',
      sessionId: 'ses_main',
      webBaseUrl: 'https://dock.example.com',
      markdown: '主会话回复。',
      runningTasks: [
        { id: 'atask_1', title: '敏感任务 A', sessionId: 'ses_side_secret_a' },
        { id: 'atask_2', title: '敏感任务 B', sessionId: 'ses_side_secret_b' }
      ],
      locale: 'zh-CN'
    });

    // 底部原有「查看详情」保留既有行为（带 ?t=）
    const footer = (card as any).body.elements.at(-1);
    expect(JSON.stringify(footer)).toContain('?t=');

    // 在途任务区块严禁出现任何 ?t= 或 token
    const panel = findByElementId(card, LARK_RUNNING_TASKS_ELEMENT_ID) as any;
    const panelJson = JSON.stringify(panel);
    expect(panelJson).toContain('https://dock.example.com/sessions/ses_side_secret_a');
    expect(panelJson).toContain('https://dock.example.com/sessions/ses_side_secret_b');
    expect(panelJson).not.toContain('?t=');
    expect(panelJson).not.toContain('token=');
    expect(panelJson).not.toContain('v1.');

    // 即便传入带 query/hash 的 webBaseUrl，也会严格剥离 query 与 hash
    expect(normalizeSafeRunningTaskBaseUrl('https://dock.example.com/sub/?t=leaked#hash')).toBe('https://dock.example.com/sub');
    expect(buildRunningTaskSessionUrl('https://dock.example.com/?t=leaked', 'ses_1')).toBe('https://dock.example.com/sessions/ses_1');
  });

  it('gracefully degrades to plain text when webBaseUrl is missing/unsafe or sessionId is missing', () => {
    expect(normalizeSafeRunningTaskBaseUrl(undefined)).toBeUndefined();
    expect(normalizeSafeRunningTaskBaseUrl('')).toBeUndefined();
    expect(normalizeSafeRunningTaskBaseUrl('javascript:alert(1)')).toBeUndefined();
    expect(normalizeSafeRunningTaskBaseUrl('ftp://files.example.com')).toBeUndefined();
    expect(normalizeSafeRunningTaskBaseUrl('https://admin:pass@dock.example.com')).toBeUndefined();
    expect(normalizeSafeRunningTaskBaseUrl('not-a-valid-url')).toBeUndefined();

    // 非法 webBaseUrl 全部降级为纯文本标题
    const invalidUrlPanel = buildLarkRunningTasksElement(
      [{ id: 'atask_1', title: '无合法外链任务', sessionId: 'ses_1' }],
      { webBaseUrl: 'javascript:alert(1)', locale: 'zh-CN' }
    ) as any;
    expect(invalidUrlPanel.elements[0].content).toBe('• 无合法外链任务');
    expect(invalidUrlPanel.elements[0].content).not.toContain('javascript:');
    expect(invalidUrlPanel.elements[0].content).not.toContain('](');

    // 部分任务缺 sessionId 时仅该条降级纯文本，其余保留超链接
    const mixedPanel = buildLarkRunningTasksElement(
      [
        { id: 'atask_1', title: '有会话的任务', sessionId: 'ses_valid_1' },
        { id: 'atask_2', title: '尚未建会话的任务' }
      ],
      { webBaseUrl: 'http://127.0.0.1:4310', locale: 'zh-CN' }
    ) as any;
    expect(mixedPanel.elements[0].content).toBe([
      '• [有会话的任务](http://127.0.0.1:4310/sessions/ses_valid_1)',
      '• 尚未建会话的任务'
    ].join('\n'));
  });

  it('escapes Markdown/Feishu special characters and safely truncates long or surrogate-pair titles', () => {
    const nastyTitle = '修复 [紧急](https://evil.com)\n第二行 <font color="red">hi</font> & `cmd` *star* _u_ ~s~ |p| \\end';
    const escaped = formatRunningTaskTitle(nastyTitle, 'zh-CN', 200);
    expect(escaped).not.toContain('\n');
    expect(escaped).not.toContain('\r');
    expect(escaped).toContain('\\[紧急\\]\\(https://evil.com\\)');
    expect(escaped).toContain('&lt;font color="red"&gt;hi&lt;/font&gt;');
    expect(escaped).toContain('&amp;');
    expect(escaped).toContain('\\`cmd\\`');
    expect(escaped).toContain('\\*star\\*');
    expect(escaped).toContain('\\_u\\_');
    expect(escaped).toContain('\\~s\\~');
    expect(escaped).toContain('\\|p\\|');
    expect(escaped).toContain('\\\\end');

    // URL 中的括号与特殊字符也会被安全编码，不破坏 Markdown 链接
    const url = buildRunningTaskSessionUrl('https://dock.example.com', 'ses_(a)/b?x=1');
    expect(url).toBe('https://dock.example.com/sessions/ses_%28a%29%2Fb%3Fx%3D1');

    // 超长标题与 emoji 代理对安全截断（不出现孤立高代理码元）
    const emojiTitle = `${'测'.repeat(78)}🚀额外内容超过八十个字符`;
    const truncated = formatRunningTaskTitle(emojiTitle, 'zh-CN', 80);
    expect(truncated.endsWith('…')).toBe(true);
    for (let i = 0; i < truncated.length; i++) {
      const code = truncated.charCodeAt(i);
      if (code >= 0xd800 && code <= 0xdbff) {
        const next = truncated.charCodeAt(i + 1);
        expect(next).toBeGreaterThanOrEqual(0xdc00);
        expect(next).toBeLessThanOrEqual(0xdfff);
      }
    }

    // 空标题兜底
    expect(formatRunningTaskTitle('   \n\t ', 'zh-CN')).toBe('未命名任务');
    expect(formatRunningTaskTitle('', 'en-US')).toBe('Untitled task');
  });

  it('caps massive concurrent task lists and keeps buildLarkCard within Feishu safe limits', () => {
    const manyTasks: LarkRunningTask[] = Array.from({ length: LARK_RUNNING_TASKS_MAX_VISIBLE + 5 }, (_, idx) => ({
      id: `atask_${idx + 1}`,
      title: `并发任务 ${idx + 1} ${'详情'.repeat(20)}`,
      sessionId: `ses_many_${idx + 1}`
    }));

    const card = buildLarkCard({
      state: 'completed',
      taskId: 't_many',
      sessionId: 'ses_main',
      webBaseUrl: 'https://dock.example.com',
      elements: [
        ...Array.from({ length: 12 }, (_, idx) => ({
          tag: 'collapsible_panel',
          element_id: `trace_group_${idx}`,
          expanded: false,
          elements: [{ tag: 'markdown', content: `日志 ${idx} ${'x'.repeat(2_000)}` }]
        })),
        { tag: 'markdown', element_id: 'final_output', content: '最终答复：' + 'a'.repeat(5_000) }
      ],
      runningTasks: manyTasks,
      locale: 'zh-CN'
    });

    const bytes = Buffer.byteLength(JSON.stringify(card), 'utf8');
    const components = countCardComponents(card);
    expect(bytes).toBeLessThanOrEqual(larkCardSafeLimits.bytes);
    expect(components).toBeLessThanOrEqual(larkCardSafeLimits.components);

    const panel = findByElementId(card, LARK_RUNNING_TASKS_ELEMENT_ID) as any;
    expect(panel).toBeDefined();
    expect(panel.expanded).toBe(false);
    expect(panel.header.title.content).toContain(`${manyTasks.length} 个任务执行中`);
    expect(panel.elements[0].content).toContain(`… 等共 ${manyTasks.length} 个任务执行中`);
  });
});

describe('withLarkCardRunningTasks on interactive cards (AskUserQuestion / ConfirmAction)', () => {
  it('attaches running tasks above the web footer without disturbing interactive forms/buttons and refreshes idempotently', () => {
    const askCard = buildLarkAskUserQuestionCard({
      cardId: 'askc_1',
      sessionId: 'ses_main',
      webBaseUrl: 'https://dock.example.com',
      locale: 'zh-CN',
      spec: {
        id: 'q_main',
        title: '需要你拍板',
        questions: [{
          id: 'q1',
          prompt: '是否发版？',
          multi: false,
          allowOther: true,
          options: [
            { value: 'yes', label: '立即发版', recommended: true },
            { value: 'no', label: '暂缓', recommended: false }
          ]
        }]
      }
    });

    const withTwo = withLarkCardRunningTasks(
      askCard,
      [
        { id: 'atask_1', title: '任务 A', sessionId: 'ses_a' },
        { id: 'atask_2', title: '任务 B', sessionId: 'ses_b' }
      ],
      { webBaseUrl: 'https://dock.example.com', locale: 'zh-CN' }
    );
    const elements = (withTwo as any).body.elements as Array<Record<string, unknown>>;
    // 插在 web footer 之前，且未放进 form 内部
    expect(elements.at(-2)?.element_id).toBe(LARK_RUNNING_TASKS_ELEMENT_ID);
    expect((elements.at(-2) as any).expanded).toBe(true);
    expect(String(elements.at(-1)?.content)).toContain('/sessions/ses_main');
    const form = elements.find(el => el.tag === 'form') as any;
    expect(findByElementId(form, LARK_RUNNING_TASKS_ELEMENT_ID)).toBeUndefined();

    // 幂等刷新为 3 个任务（收起态）不重复叠加
    const withThree = withLarkCardRunningTasks(
      withTwo,
      [
        { id: 'atask_1', title: '任务 A', sessionId: 'ses_a' },
        { id: 'atask_2', title: '任务 B', sessionId: 'ses_b' },
        { id: 'atask_3', title: '任务 C', sessionId: 'ses_c' }
      ],
      { webBaseUrl: 'https://dock.example.com', locale: 'zh-CN' }
    );
    const matches = ((withThree as any).body.elements as Array<Record<string, unknown>>)
      .filter(el => el.element_id === LARK_RUNNING_TASKS_ELEMENT_ID);
    expect(matches).toHaveLength(1);
    expect((matches[0] as any).expanded).toBe(false);

    // ConfirmAction 卡片同样无损附带
    const confirmCard = confirmActionLarkAdapter.buildCard({
      cardId: 'outpc_1',
      plugin: { id: 'builtin:confirm-action', name: 'Confirm Action' } as any,
      sessionId: 'ses_main',
      webBaseUrl: 'https://dock.example.com',
      locale: 'zh-CN',
      spec: {
        id: 'act_1',
        title: '确认重启',
        risk: 'high',
        summary: '将重启沙箱服务',
        details: [],
        confirmLabel: '确认',
        cancelLabel: '取消',
        allowComment: true
      }
    });
    const confirmWithTask = withLarkCardRunningTasks(
      confirmCard,
      [{ id: 'atask_9', title: '回归验证', sessionId: 'ses_9' }],
      { webBaseUrl: 'https://dock.example.com', locale: 'zh-CN' }
    );
    const confirmEls = (confirmWithTask as any).body.elements as Array<Record<string, unknown>>;
    expect(confirmEls.at(-2)?.element_id).toBe(LARK_RUNNING_TASKS_ELEMENT_ID);
    expect(confirmEls.find(el => el.element_id === 'confirm_action_ok')).toBeDefined();

    // 刷新为 0 个任务时移除旧区块
    const cleared = withLarkCardRunningTasks(withThree, [], { webBaseUrl: 'https://dock.example.com', locale: 'zh-CN' });
    expect(findByElementId(cleared, LARK_RUNNING_TASKS_ELEMENT_ID)).toBeUndefined();
  });
});

describe('createMainSessionRunningTasksProvider & error degradation', () => {
  it('returns only running non-archived tasks for main sessions and empty for normal sessions', async () => {
    const listTasks = vi.fn(() => [
      { id: 'atask_r1', title: '运行中 1', state: 'running' as const, sessionId: 'ses_s1' },
      { id: 'atask_r2', title: '运行中 2', state: 'running' as const, sessionId: 'ses_s2' },
      { id: 'atask_rev', title: '待验收', state: 'review' as const, sessionId: 'ses_s3' },
      { id: 'atask_nu', title: '待用户', state: 'needs_user' as const, sessionId: 'ses_s4' },
      { id: 'atask_cl', title: '已关闭', state: 'closed' as const, sessionId: 'ses_s5' },
      { id: 'atask_ar', title: '归档异常', state: 'running' as const, sessionId: 'ses_s6', archivedAt: '2026-12-01T00:00:00Z' }
    ]);
    const getSession = vi.fn(async (id: string) => {
      if (id === 'ses_main_lookup') return { id, source: 'assistant-main' };
      return { id, source: 'lark' };
    });

    const provider = createMainSessionRunningTasksProvider({
      listTasks,
      getMainSessionId: () => 'ses_main_pointer',
      getSession
    });

    // 1. hint.sessionSource === 'assistant-main' 命中
    const byHint = await provider('ses_any_main', { sessionSource: 'assistant-main' });
    expect(byHint).toEqual([
      { id: 'atask_r1', title: '运行中 1', sessionId: 'ses_s1' },
      { id: 'atask_r2', title: '运行中 2', sessionId: 'ses_s2' }
    ]);

    // 2. mainSessionId 指针命中（即便 source 为 web）
    const byPointer = await provider('ses_main_pointer', { sessionSource: 'web' });
    expect(byPointer).toHaveLength(2);

    // 3. 未传 hint 时按 runtime.getSession 反查 source === 'assistant-main'
    const byLookup = await provider('ses_main_lookup');
    expect(byLookup).toHaveLength(2);

    // 4. 普通会话（lark / web / side-chat）绝不附带，也不触发 listTasks
    listTasks.mockClear();
    expect(await provider('ses_normal_lark', { sessionSource: 'lark' })).toEqual([]);
    expect(await provider('ses_normal_side', { sessionSource: 'side-chat' })).toEqual([]);
    expect(await provider('ses_normal_lookup')).toEqual([]);
    expect(listTasks).not.toHaveBeenCalled();
  });

  it('silently degrades to empty array when listTasks / getSession / provider throws or rejects', async () => {
    const syncThrowProvider = createMainSessionRunningTasksProvider({
      listTasks: () => { throw new Error('db locked'); },
      getMainSessionId: () => 'ses_main'
    });
    expect(await syncThrowProvider('ses_main')).toEqual([]);

    const asyncRejectProvider = createMainSessionRunningTasksProvider({
      listTasks: async () => { throw new Error('io failure'); },
      getMainSessionId: () => 'ses_main'
    });
    expect(await asyncRejectProvider('ses_main')).toEqual([]);

    const sessionLookupReject = createMainSessionRunningTasksProvider({
      listTasks: () => [{ id: 'a1', title: 't', state: 'running', sessionId: 's1' }],
      getSession: async () => { throw new Error('runtime down'); }
    });
    expect(await sessionLookupReject('ses_unknown')).toEqual([]);

    expect(await resolveRunningTasksSafely(() => { throw new Error('sync boom'); }, 'ses_main')).toEqual([]);
    expect(await resolveRunningTasksSafely(async () => { throw new Error('async boom'); }, 'ses_main')).toEqual([]);
  });
});

describe('Integration: LarkMessageCoordinator inbound reply path', () => {
  async function createCoordinatorHarness(input: {
    sessionSource: string;
    sessionId: string;
    runningTasksRef: { current: LarkRunningTask[]; shouldThrow?: boolean };
  }) {
    const listeners = new Map<string, Set<(event: AgentEvent) => void>>();
    const emit = (event: AgentEvent) => {
      for (const fn of listeners.get(event.sessionId) ?? []) fn(event);
    };
    const session: Session = {
      id: input.sessionId,
      agentId: 'claude',
      state: 'idle',
      cwd: '/tmp/ws',
      source: input.sessionSource,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    const sentCards: Array<{ method: string; input: LarkCardInput; card: Record<string, unknown> }> = [];
    const interactiveCards: Array<{ method: string; card: Record<string, unknown> }> = [];

    const service = {
      send: vi.fn(async (payload: LarkSendInput) => {
        sentCards.push({ method: 'send', input: payload, card: buildLarkCard({ ...payload, locale: 'zh-CN' }) });
        return { messageId: `om_send_${sentCards.length}`, chatId: payload.chatId ?? 'oc_group' };
      }),
      reply: vi.fn(async (payload: LarkCardInput & { messageId: string }) => {
        sentCards.push({ method: 'reply', input: payload, card: buildLarkCard({ ...payload, locale: 'zh-CN' }) });
        return { messageId: `om_reply_${sentCards.length}`, chatId: 'oc_group' };
      }),
      update: vi.fn(async (payload: LarkUpdateInput) => {
        sentCards.push({ method: 'update', input: payload, card: buildLarkCard({ ...payload, locale: 'zh-CN' }) });
        return { messageId: payload.messageId, chatId: 'oc_group' };
      }),
      sendInteractiveCard: vi.fn(async (payload: { card: Record<string, unknown> }) => {
        interactiveCards.push({ method: 'sendInteractiveCard', card: payload.card });
        return { messageId: `om_ic_${interactiveCards.length}`, chatId: 'oc_group' };
      }),
      replyInteractiveCard: vi.fn(async (payload: { card: Record<string, unknown> }) => {
        interactiveCards.push({ method: 'replyInteractiveCard', card: payload.card });
        return { messageId: `om_ic_reply_${interactiveCards.length}`, chatId: 'oc_group' };
      }),
      updateInteractiveCard: vi.fn(async (payload: { messageId: string; card: Record<string, unknown> }) => {
        interactiveCards.push({ method: 'updateInteractiveCard', card: payload.card });
        return { messageId: payload.messageId, chatId: 'oc_group' };
      }),
      addReaction: vi.fn(async () => ({ messageId: 'om_in', reactionId: 'r_1', emojiType: 'OK' })),
      deleteReaction: vi.fn(async () => undefined),
      getUserName: vi.fn(async () => '暮雪离歌'),
      getChat: vi.fn(async () => ({ chatId: 'oc_group', name: '测试群', userCount: 2 })),
      listChats: vi.fn(async () => ({ items: [], hasMore: false }))
    };

    const repos = createRepositories(':memory:');
    bundles.push(repos);
    const savedConfig = (await saveLarkConfig(repos.config, undefined, {
      appId: 'cli_bot',
      appSecret: 'secret_value_123456',
      name: '小猫机器人',
      webBaseUrl: 'https://dock.example.com',
      defaultAgentId: 'claude',
      listening: true,
      pushIntervalMs: 500
    }))[0]!;

    const runtime = {
      getSession: vi.fn(async (id: string) => (id === session.id ? session : undefined)),
      findSessionBySource: vi.fn(async () => session),
      start: vi.fn(async () => session),
      getEvents: vi.fn(async () => []),
      getRecentEvents: vi.fn(async () => []),
      subscribe: vi.fn((sessionId: string, fn: (event: AgentEvent) => void) => {
        if (!listeners.has(sessionId)) listeners.set(sessionId, new Set());
        listeners.get(sessionId)!.add(fn);
        return () => listeners.get(sessionId)?.delete(fn);
      }),
      send: vi.fn(async () => undefined),
      dispatch: vi.fn(async () => ({ id: 'rtask_1', status: 'running' as const })),
      interrupt: vi.fn(async () => undefined)
    };

    const provider = createMainSessionRunningTasksProvider({
      listTasks: () => {
        if (input.runningTasksRef.shouldThrow) throw new Error('simulated sqlite error');
        return input.runningTasksRef.current.map(item => ({
          id: item.id ?? 'atask_x',
          title: item.title,
          state: 'running' as const,
          ...(item.sessionId ? { sessionId: item.sessionId } : {})
        }));
      },
      getSession: id => runtime.getSession(id)
    });

    return { repos, savedConfig, runtime, service, sentCards, interactiveCards, emit, provider, session };
  }

  it('attaches live running tasks snapshot on initial, heartbeat, terminal, and AskUserQuestion cards for main session only', async () => {
    const runningTasksRef: { current: LarkRunningTask[]; shouldThrow?: boolean } = {
      current: [{ id: 'atask_1', title: '侧边任务一', sessionId: 'ses_side_1' }]
    };
    const harness = await createCoordinatorHarness({
      sessionSource: 'assistant-main',
      sessionId: 'ses_main_1',
      runningTasksRef
    });
    const config = harness.savedConfig;
    await harness.repos.channelMappings.save({
      id: `${larkHandoverChannel(config.appId)}:oc_main_group`,
      channel: larkHandoverChannel(config.appId),
      externalId: 'oc_main_group',
      sessionId: 'ses_main_1',
      extra: JSON.stringify({ appId: config.appId, chatId: 'oc_main_group', sessionId: 'ses_main_1', name: '小猫主群' }),
      createdAt: new Date().toISOString()
    });

    const coordinator = new LarkMessageCoordinator(
      harness.runtime as any,
      harness.service as any,
      noopLog,
      Math.random,
      'ou_bot',
      undefined,
      harness.repos.channelMappings,
      harness.repos.config,
      undefined,
      undefined,
      undefined,
      undefined,
      0,
      undefined,
      harness.provider
    );
    cleanups.push(() => coordinator.stop());

    // 模拟轮次执行：首帧 1 个任务 -> 心跳变 3 个任务 -> 终态变 2 个任务 + 附带 AskUserQuestion 卡片
    let seq = 1;
    harness.runtime.dispatch.mockImplementationOnce(async () => {
      setTimeout(() => {
        runningTasksRef.current = [
          { id: 'atask_1', title: '侧边任务一', sessionId: 'ses_side_1' },
          { id: 'atask_2', title: '侧边任务二', sessionId: 'ses_side_2' },
          { id: 'atask_3', title: '侧边任务三', sessionId: 'ses_side_3' }
        ];
        harness.emit({
          id: 'ev_start',
          sessionId: 'ses_main_1',
          sequence: seq++,
          type: 'task',
          timestamp: new Date().toISOString(),
          data: { task: { id: 'rtask_1', status: 'running' } }
        });
        harness.emit({
          id: 'ev_1',
          sessionId: 'ses_main_1',
          sequence: seq++,
          type: 'thinking',
          timestamp: new Date().toISOString(),
          data: { text: '先检查进度' }
        });
      }, 20);
      setTimeout(() => {
        runningTasksRef.current = [
          { id: 'atask_1', title: '侧边任务一', sessionId: 'ses_side_1' },
          { id: 'atask_2', title: '侧边任务二', sessionId: 'ses_side_2' }
        ];
        harness.emit({
          id: 'ev_2',
          sessionId: 'ses_main_1',
          sequence: seq++,
          type: 'text',
          timestamp: new Date().toISOString(),
          data: {
            role: 'assistant',
            text: [
              '请拍板下一步：',
              '<agentdock-ask-user-question id="q_live" title="决策">',
              '  <question id="q1" multi="false" allow-other="false">',
              '    <prompt>是否继续？</prompt>',
              '    <option value="go" recommended="true">继续</option>',
              '  </question>',
              '</agentdock-ask-user-question>'
            ].join('\n')
          }
        });
        harness.emit({
          id: 'ev_3',
          sessionId: 'ses_main_1',
          sequence: seq++,
          type: 'task',
          timestamp: new Date().toISOString(),
          data: { task: { id: 'rtask_1', status: 'completed' } }
        });
      }, 150);
      return { id: 'rtask_1', status: 'running' as const };
    });

    await coordinator.handle({
      messageId: 'om_user_1',
      chatId: 'oc_main_group',
      chatType: 'group',
      messageType: 'text',
      content: JSON.stringify({ text: '@_user_1 看看进展' }),
      senderOpenId: 'ou_user_1',
      senderType: 'user',
      mentions: [{ openId: 'ou_bot', name: '小猫机器人', key: '@_user_1' }]
    }, config);

    await vi.waitFor(() => {
      expect(harness.sentCards.some(item => item.input.state === 'completed')).toBe(true);
      expect(harness.interactiveCards.length).toBeGreaterThanOrEqual(1);
    }, { timeout: 3_000 });

    // 1. 首帧运行卡：1 个任务 -> 默认展开
    const initial = harness.sentCards[0]!;
    const initialPanel = findByElementId(initial.card, LARK_RUNNING_TASKS_ELEMENT_ID) as any;
    expect(initialPanel).toBeDefined();
    expect(initialPanel.expanded).toBe(true);
    expect(initialPanel.header.title.content).toContain('1 个任务执行中');
    expect(initialPanel.elements[0].content).toContain('[侧边任务一](https://dock.example.com/sessions/ses_side_1)');

    // 2. 流式心跳更新卡：3 个任务 -> 默认收起
    const heartbeat = harness.sentCards.find(
      item => item.method === 'update' && item.input.state === 'running' && (item.input.runningTasks?.length ?? 0) === 3
    );
    expect(heartbeat).toBeDefined();
    const hbPanel = findByElementId(heartbeat!.card, LARK_RUNNING_TASKS_ELEMENT_ID) as any;
    expect(hbPanel.expanded).toBe(false);
    expect(hbPanel.header.title.content).toContain('3 个任务执行中');

    // 3. 终态完成卡：2 个任务 -> 默认展开
    const terminal = harness.sentCards.find(item => item.input.state === 'completed')!;
    const termPanel = findByElementId(terminal.card, LARK_RUNNING_TASKS_ELEMENT_ID) as any;
    expect(termPanel).toBeDefined();
    expect(termPanel.expanded).toBe(true);
    expect(termPanel.header.title.content).toContain('2 个任务执行中');
    expect(JSON.stringify(termPanel)).not.toContain('?t=');

    // 4. 伴随交互卡片（AskUserQuestion）同样轻巧附带且不破坏按钮结构
    const askCard = harness.interactiveCards[0]!.card;
    const askPanel = findByElementId(askCard, LARK_RUNNING_TASKS_ELEMENT_ID) as any;
    expect(askPanel).toBeDefined();
    expect(askPanel.expanded).toBe(true);
    expect(findByElementId(askCard, 'askq_opt_0')).toBeDefined();
  });

  it('does NOT attach running tasks for normal sessions and degrades silently on provider errors', async () => {
    const runningTasksRef: { current: LarkRunningTask[]; shouldThrow?: boolean } = {
      current: [
        { id: 'atask_1', title: '主会话后台任务', sessionId: 'ses_side_1' },
        { id: 'atask_2', title: '主会话后台任务 2', sessionId: 'ses_side_2' },
        { id: 'atask_3', title: '主会话后台任务 3', sessionId: 'ses_side_3' }
      ]
    };

    // Case A: 普通会话（source: 'lark'）绝不附带
    const normalHarness = await createCoordinatorHarness({
      sessionSource: 'lark',
      sessionId: 'ses_normal_1',
      runningTasksRef
    });
    const config = normalHarness.savedConfig;
    const normalCoord = new LarkMessageCoordinator(
      normalHarness.runtime as any,
      normalHarness.service as any,
      noopLog,
      Math.random,
      'ou_bot',
      undefined,
      normalHarness.repos.channelMappings,
      normalHarness.repos.config,
      undefined,
      undefined,
      undefined,
      undefined,
      0,
      undefined,
      normalHarness.provider
    );
    cleanups.push(() => normalCoord.stop());
    normalHarness.runtime.dispatch.mockImplementationOnce(async () => {
      setTimeout(() => {
        normalHarness.emit({
          id: 'ev_n0',
          sessionId: 'ses_normal_1',
          sequence: 1,
          type: 'task',
          timestamp: new Date().toISOString(),
          data: { task: { id: 'rtask_1', status: 'running' } }
        });
        normalHarness.emit({
          id: 'ev_n1',
          sessionId: 'ses_normal_1',
          sequence: 2,
          type: 'text',
          timestamp: new Date().toISOString(),
          data: { role: 'assistant', text: '普通会话回复' }
        });
        normalHarness.emit({
          id: 'ev_n2',
          sessionId: 'ses_normal_1',
          sequence: 3,
          type: 'task',
          timestamp: new Date().toISOString(),
          data: { task: { id: 'rtask_1', status: 'completed' } }
        });
      }, 15);
      return { id: 'rtask_1', status: 'running' as const };
    });

    await normalCoord.handle({
      messageId: 'om_normal_1',
      chatId: 'oc_normal_group',
      chatType: 'group',
      messageType: 'text',
      content: JSON.stringify({ text: '@_user_1 普通提问' }),
      senderOpenId: 'ou_user_1',
      senderType: 'user',
      mentions: [{ openId: 'ou_bot', name: '小猫机器人', key: '@_user_1' }]
    }, config);

    await vi.waitFor(() => {
      expect(normalHarness.sentCards.some(item => item.input.state === 'completed')).toBe(true);
    }, { timeout: 3_000 });
    for (const pushed of normalHarness.sentCards) {
      expect(pushed.input.runningTasks).toBeUndefined();
      expect(findByElementId(pushed.card, LARK_RUNNING_TASKS_ELEMENT_ID)).toBeUndefined();
    }

    // Case B: 主会话查询抛异常时静默降级，卡片正常发送与终态收口
    runningTasksRef.shouldThrow = true;
    const errorHarness = await createCoordinatorHarness({
      sessionSource: 'assistant-main',
      sessionId: 'ses_main_err',
      runningTasksRef
    });
    const errConfig = errorHarness.savedConfig;
    await errorHarness.repos.channelMappings.save({
      id: `${larkHandoverChannel(errConfig.appId)}:oc_err_group`,
      channel: larkHandoverChannel(errConfig.appId),
      externalId: 'oc_err_group',
      sessionId: 'ses_main_err',
      extra: JSON.stringify({ appId: errConfig.appId, chatId: 'oc_err_group', sessionId: 'ses_main_err', name: '异常群' }),
      createdAt: new Date().toISOString()
    });
    const errCoord = new LarkMessageCoordinator(
      errorHarness.runtime as any,
      errorHarness.service as any,
      noopLog,
      Math.random,
      'ou_bot',
      undefined,
      errorHarness.repos.channelMappings,
      errorHarness.repos.config,
      undefined,
      undefined,
      undefined,
      undefined,
      0,
      undefined,
      errorHarness.provider
    );
    cleanups.push(() => errCoord.stop());
    errorHarness.runtime.dispatch.mockImplementationOnce(async () => {
      setTimeout(() => {
        errorHarness.emit({
          id: 'ev_e0',
          sessionId: 'ses_main_err',
          sequence: 1,
          type: 'task',
          timestamp: new Date().toISOString(),
          data: { task: { id: 'rtask_1', status: 'running' } }
        });
        errorHarness.emit({
          id: 'ev_e1',
          sessionId: 'ses_main_err',
          sequence: 2,
          type: 'text',
          timestamp: new Date().toISOString(),
          data: { role: 'assistant', text: '查询异常但回复正常送达' }
        });
        errorHarness.emit({
          id: 'ev_e2',
          sessionId: 'ses_main_err',
          sequence: 3,
          type: 'task',
          timestamp: new Date().toISOString(),
          data: { task: { id: 'rtask_1', status: 'completed' } }
        });
      }, 15);
      return { id: 'rtask_1', status: 'running' as const };
    });

    await errCoord.handle({
      messageId: 'om_err_1',
      chatId: 'oc_err_group',
      chatType: 'group',
      messageType: 'text',
      content: JSON.stringify({ text: '@_user_1 测试异常降级' }),
      senderOpenId: 'ou_user_1',
      senderType: 'user',
      mentions: [{ openId: 'ou_bot', name: '小猫机器人', key: '@_user_1' }]
    }, errConfig);

    await vi.waitFor(() => {
      expect(errorHarness.sentCards.some(item => item.input.state === 'completed')).toBe(true);
    }, { timeout: 3_000 });
    const completed = errorHarness.sentCards.find(item => item.input.state === 'completed')!;
    expect(findByElementId(completed.card, LARK_RUNNING_TASKS_ELEMENT_ID)).toBeUndefined();
    expect(JSON.stringify(completed.card)).toContain('查询异常但回复正常送达');

    // Case C: 主会话当前 0 个在途任务时不显示区块
    runningTasksRef.shouldThrow = false;
    runningTasksRef.current = [];
    const emptyHarness = await createCoordinatorHarness({
      sessionSource: 'assistant-main',
      sessionId: 'ses_main_empty',
      runningTasksRef
    });
    const emptyConfig = emptyHarness.savedConfig;
    await emptyHarness.repos.channelMappings.save({
      id: `${larkHandoverChannel(emptyConfig.appId)}:oc_empty_group`,
      channel: larkHandoverChannel(emptyConfig.appId),
      externalId: 'oc_empty_group',
      sessionId: 'ses_main_empty',
      extra: JSON.stringify({ appId: emptyConfig.appId, chatId: 'oc_empty_group', sessionId: 'ses_main_empty', name: '空任务群' }),
      createdAt: new Date().toISOString()
    });
    const emptyCoord = new LarkMessageCoordinator(
      emptyHarness.runtime as any,
      emptyHarness.service as any,
      noopLog,
      Math.random,
      'ou_bot',
      undefined,
      emptyHarness.repos.channelMappings,
      emptyHarness.repos.config,
      undefined,
      undefined,
      undefined,
      undefined,
      0,
      undefined,
      emptyHarness.provider
    );
    cleanups.push(() => emptyCoord.stop());
    emptyHarness.runtime.dispatch.mockImplementationOnce(async () => {
      setTimeout(() => {
        emptyHarness.emit({
          id: 'ev_z0',
          sessionId: 'ses_main_empty',
          sequence: 1,
          type: 'task',
          timestamp: new Date().toISOString(),
          data: { task: { id: 'rtask_1', status: 'running' } }
        });
        emptyHarness.emit({
          id: 'ev_z1',
          sessionId: 'ses_main_empty',
          sequence: 2,
          type: 'text',
          timestamp: new Date().toISOString(),
          data: { role: 'assistant', text: '当前无在途任务' }
        });
        emptyHarness.emit({
          id: 'ev_z2',
          sessionId: 'ses_main_empty',
          sequence: 3,
          type: 'task',
          timestamp: new Date().toISOString(),
          data: { task: { id: 'rtask_1', status: 'completed' } }
        });
      }, 15);
      return { id: 'rtask_1', status: 'running' as const };
    });

    await emptyCoord.handle({
      messageId: 'om_empty_1',
      chatId: 'oc_empty_group',
      chatType: 'group',
      messageType: 'text',
      content: JSON.stringify({ text: '@_user_1 检查空态' }),
      senderOpenId: 'ou_user_1',
      senderType: 'user',
      mentions: [{ openId: 'ou_bot', name: '小猫机器人', key: '@_user_1' }]
    }, emptyConfig);

    await vi.waitFor(() => {
      expect(emptyHarness.sentCards.some(item => item.input.state === 'completed')).toBe(true);
    }, { timeout: 3_000 });
    for (const pushed of emptyHarness.sentCards) {
      expect(findByElementId(pushed.card, LARK_RUNNING_TASKS_ELEMENT_ID)).toBeUndefined();
    }
  });
});

describe('Integration: LarkTurnSyncService full-turn sync path', () => {
  class FakeSyncRuntime implements LarkTurnSyncRuntime {
    private readonly emitter = new EventEmitter();
    private readonly sessions = new Map<string, Session>();
    private readonly tasks = new Map<string, TaskRecord[]>();
    private readonly events = new Map<string, AgentEvent[]>();

    addSession(session: Partial<Session> & { id: string }) {
      const full: Session = {
        agentId: 'claude',
        state: 'idle',
        cwd: '/tmp/ws',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        ...session
      };
      this.sessions.set(full.id, full);
      return full;
    }

    async getSession(id: string) { return this.sessions.get(id); }
    async getTasks(id: string) { return this.tasks.get(id) ?? []; }
    async getEvents(id: string) { return this.events.get(id) ?? []; }
    async getRecentEvents(id: string, limit: number) { return (this.events.get(id) ?? []).slice(-limit); }
    subscribe(sessionId: string, listener: (event: AgentEvent) => void) {
      this.emitter.on(`ev:${sessionId}`, listener);
      return () => { this.emitter.off(`ev:${sessionId}`, listener); };
    }
    onTurnStart(listener: (event: RuntimeTurnStartedEvent) => void) {
      this.emitter.on('start', listener);
      return () => { this.emitter.off('start', listener); };
    }
    onTurnEvent(listener: (event: RuntimeTurnEvent) => void) {
      this.emitter.on('turn', listener);
      return () => { this.emitter.off('turn', listener); };
    }
    emitAgentEvent(event: AgentEvent) {
      const list = this.events.get(event.sessionId) ?? [];
      list.push(event);
      this.events.set(event.sessionId, list);
      this.emitter.emit(`ev:${event.sessionId}`, event);
    }
  }

  async function setupTurnSync(input: {
    sessionId: string;
    sessionSource: string;
    runningTasksRef: { current: LarkRunningTask[]; shouldThrow?: boolean };
  }) {
    const repos = createRepositories(':memory:');
    bundles.push(repos);
    await saveLarkConfig(repos.config, undefined, {
      appId: 'cli_bot',
      appSecret: 'secret_value_123456',
      name: '小猫机器人',
      webBaseUrl: 'https://dock.example.com',
      defaultAgentId: 'claude',
      listening: true,
      pushIntervalMs: 500
    });
    await repos.channelMappings.save({
      id: `${larkHandoverChannel('cli_bot')}:oc_sync_group`,
      channel: larkHandoverChannel('cli_bot'),
      externalId: 'oc_sync_group',
      sessionId: input.sessionId,
      extra: JSON.stringify({ appId: 'cli_bot', chatId: 'oc_sync_group', sessionId: input.sessionId, name: '托管群' }),
      createdAt: new Date().toISOString()
    });

    const runtime = new FakeSyncRuntime();
    runtime.addSession({ id: input.sessionId, source: input.sessionSource });

    const pushedCards: Array<{ method: string; input: LarkCardInput; card: Record<string, unknown> }> = [];
    const interactiveCards: Array<Record<string, unknown>> = [];
    const cardPort: LarkTurnSyncCardPort = {
      send: vi.fn(async payload => {
        pushedCards.push({ method: 'send', input: payload, card: buildLarkCard({ ...payload, locale: 'zh-CN' }) });
        return { messageId: `om_sync_${pushedCards.length}`, chatId: payload.chatId ?? 'oc_sync_group' };
      }),
      update: vi.fn(async payload => {
        pushedCards.push({ method: 'update', input: payload, card: buildLarkCard({ ...payload, locale: 'zh-CN' }) });
        return { messageId: payload.messageId, chatId: 'oc_sync_group' };
      }),
      sendText: vi.fn(async () => ({ messageId: 'om_txt_1', chatId: 'oc_sync_group' })),
      sendInteractiveCard: vi.fn(async payload => {
        interactiveCards.push(payload.card);
        return { messageId: `om_ic_${interactiveCards.length}`, chatId: 'oc_sync_group' };
      })
    };

    const provider = createMainSessionRunningTasksProvider({
      listTasks: () => {
        if (input.runningTasksRef.shouldThrow) throw new Error('sync store unavailable');
        return input.runningTasksRef.current.map(item => ({
          id: item.id ?? 'atask_s',
          title: item.title,
          state: 'running' as const,
          ...(item.sessionId ? { sessionId: item.sessionId } : {})
        }));
      },
      getSession: id => runtime.getSession(id)
    });

    const syncService = new LarkTurnSyncService({
      runtime,
      configRepository: repos.config,
      cardMappings: repos.channelMappings,
      turnTracker: new LarkTurnTracker(),
      resolveService: async () => cardPort,
      log: noopLog,
      resolveRunningTasks: provider
    });
    cleanups.push(() => syncService.close());
    return { repos, runtime, cardPort, pushedCards, interactiveCards, syncService };
  }

  it('attaches live running tasks across streaming start, heartbeat, terminal, and ConfirmAction cards for main session', async () => {
    const runningTasksRef: { current: LarkRunningTask[]; shouldThrow?: boolean } = {
      current: [{ id: 'atask_1', title: '同步流式任务 1', sessionId: 'ses_t1' }]
    };
    const h = await setupTurnSync({
      sessionId: 'ses_main_sync',
      sessionSource: 'assistant-main',
      runningTasksRef
    });

    await h.syncService.handleTurnStart({
      sessionId: 'ses_main_sync',
      sessionSource: 'assistant-main',
      taskId: 'rtask_sync_1',
      prompt: '汇总一下进展',
      taskOrigin: 'web',
      timestamp: new Date().toISOString()
    });

    h.runtime.emitAgentEvent({
      id: 'sev_1',
      sessionId: 'ses_main_sync',
      sequence: 1,
      type: 'thinking',
      timestamp: new Date().toISOString(),
      data: { text: '分析在途任务' }
    });

    // 等首帧流式卡片发出（1 个任务，展开态）
    await vi.waitFor(() => {
      expect(h.pushedCards.length).toBeGreaterThanOrEqual(1);
    }, { timeout: 2_000 });
    const firstPanel = findByElementId(h.pushedCards[0]!.card, LARK_RUNNING_TASKS_ELEMENT_ID) as any;
    expect(firstPanel).toBeDefined();
    expect(firstPanel.expanded).toBe(true);
    expect(firstPanel.header.title.content).toContain('1 个任务执行中');

    // 并发任务涨到 4 个 -> 等下一次心跳刷新（收起态）
    runningTasksRef.current = [
      { id: 'atask_1', title: '任务 1', sessionId: 'ses_t1' },
      { id: 'atask_2', title: '任务 2', sessionId: 'ses_t2' },
      { id: 'atask_3', title: '任务 3', sessionId: 'ses_t3' },
      { id: 'atask_4', title: '任务 4', sessionId: 'ses_t4' }
    ];
    await vi.waitFor(() => {
      expect(h.pushedCards.some(item => item.method === 'update' && item.input.runningTasks?.length === 4)).toBe(true);
    }, { timeout: 2_000 });
    const hb4 = h.pushedCards.find(item => item.method === 'update' && item.input.runningTasks?.length === 4)!;
    const hb4Panel = findByElementId(hb4.card, LARK_RUNNING_TASKS_ELEMENT_ID) as any;
    expect(hb4Panel.expanded).toBe(false);
    expect(hb4Panel.header.title.content).toContain('4 个任务执行中');

    // 终态时减到 2 个任务 + 附带 ConfirmAction 卡片
    runningTasksRef.current = [
      { id: 'atask_1', title: '任务 1', sessionId: 'ses_t1' },
      { id: 'atask_2', title: '任务 2', sessionId: 'ses_t2' }
    ];
    const finalText = [
      '请确认是否执行清理：',
      '<agentdock-confirm-action id="cfm_sync_1" title="确认清理" risk="medium">',
      '  <summary>清理临时缓存</summary>',
      '</agentdock-confirm-action>'
    ].join('\n');
    await h.syncService.handleTurnEvent({
      id: 'te_1',
      kind: 'completed',
      sessionId: 'ses_main_sync',
      sessionSource: 'assistant-main',
      taskId: 'rtask_sync_1',
      taskOrigin: 'web',
      summary: finalText,
      timestamp: new Date().toISOString()
    });

    const terminal = h.pushedCards.find(item => item.input.state === 'completed')!;
    const termPanel = findByElementId(terminal.card, LARK_RUNNING_TASKS_ELEMENT_ID) as any;
    expect(termPanel).toBeDefined();
    expect(termPanel.expanded).toBe(true);
    expect(termPanel.header.title.content).toContain('2 个任务执行中');
    expect(JSON.stringify(termPanel)).not.toContain('?t=');

    expect(h.interactiveCards).toHaveLength(1);
    const confirmPanel = findByElementId(h.interactiveCards[0]!, LARK_RUNNING_TASKS_ELEMENT_ID) as any;
    expect(confirmPanel).toBeDefined();
    expect(confirmPanel.expanded).toBe(true);
  });

  it('omits running tasks for normal sessions and degrades cleanly when provider throws on direct terminal sync', async () => {
    const runningTasksRef: { current: LarkRunningTask[]; shouldThrow?: boolean } = {
      current: [
        { id: 'atask_1', title: 'A', sessionId: 'ses_1' },
        { id: 'atask_2', title: 'B', sessionId: 'ses_2' },
        { id: 'atask_3', title: 'C', sessionId: 'ses_3' }
      ]
    };

    // 普通 web 会话不附带
    const normal = await setupTurnSync({
      sessionId: 'ses_normal_web',
      sessionSource: 'web',
      runningTasksRef
    });
    await normal.syncService.handleTurnEvent({
      id: 'te_n1',
      kind: 'completed',
      sessionId: 'ses_normal_web',
      sessionSource: 'web',
      taskId: 'rtask_n1',
      taskOrigin: 'web',
      summary: '普通会话同步结果',
      timestamp: new Date().toISOString()
    });
    expect(normal.pushedCards).toHaveLength(1);
    expect(findByElementId(normal.pushedCards[0]!.card, LARK_RUNNING_TASKS_ELEMENT_ID)).toBeUndefined();

    // 主会话查询异常时静默降级不阻塞
    runningTasksRef.shouldThrow = true;
    const errMain = await setupTurnSync({
      sessionId: 'ses_main_err_sync',
      sessionSource: 'assistant-main',
      runningTasksRef
    });
    await errMain.syncService.handleTurnEvent({
      id: 'te_e1',
      kind: 'completed',
      sessionId: 'ses_main_err_sync',
      sessionSource: 'assistant-main',
      taskId: 'rtask_e1',
      taskOrigin: 'injected',
      summary: '督办总结正常送达',
      timestamp: new Date().toISOString()
    });
    expect(errMain.pushedCards).toHaveLength(1);
    expect(findByElementId(errMain.pushedCards[0]!.card, LARK_RUNNING_TASKS_ELEMENT_ID)).toBeUndefined();
    expect(JSON.stringify(errMain.pushedCards[0]!.card)).toContain('督办总结正常送达');
  });
});

describe('Integration: registerLarkRoutes + AssistantStore + Lark notification card wiring', () => {
  it('wires options.assistant automatically to attach running tasks for main session cards and omit for normal sessions', async () => {
    const store = new AssistantStore(':memory:');
    stores.push(store);
    store.createTask({ title: '运行任务一', state: 'running', sessionId: 'ses_sub_1' });
    store.createTask({ title: '运行任务二', state: 'running', sessionId: 'ses_sub_2' });
    store.createTask({ title: '运行任务三', state: 'running', sessionId: 'ses_sub_3' });
    store.createTask({ title: '待验收任务', state: 'review', sessionId: 'ses_sub_4' });
    store.createTask({ title: '已关闭任务', state: 'closed', sessionId: 'ses_sub_5' });

    const sentPayloads: Array<Record<string, unknown>> = [];
    const fetcher: typeof globalThis.fetch = vi.fn(async (url, init) => {
      const urlStr = String(url);
      if (urlStr.includes('/auth/v3/tenant_access_token/internal')) {
        return new Response(JSON.stringify({ code: 0, tenant_access_token: 't_mock', expire: 7200 }));
      }
      if (urlStr.includes('/im/v1/messages')) {
        const body = JSON.parse(String(init?.body ?? '{}'));
        sentPayloads.push(JSON.parse(body.content));
        return new Response(JSON.stringify({ code: 0, data: { message_id: `om_${sentPayloads.length}`, chat_id: 'oc_1' } }));
      }
      return new Response(JSON.stringify({ code: 0, data: {} }));
    }) as any;

    const larkService = new LarkCardService(
      { appId: 'cli_bot', appSecret: 'sec_123456', defaultReceiveIdType: 'chat_id', defaultAgentName: 'AgentDock', baseUrl: 'https://open.feishu.cn' },
      fetcher
    );
    const app = Fastify();
    cleanups.push(() => app.close());

    await registerLarkRoutes(app, {
      listeningDisabled: true,
      service: larkService,
      assistant: {
        mainSessionId: 'ses_main_real',
        listTasks: () => store.listTasks(),
        lifecycle: { lineage: () => [] }
      } as any,
      runtime: {
        getSession: async (id: string) => (id === 'ses_main_real'
          ? { id, source: 'assistant-main' }
          : { id, source: 'web' })
      } as any
    });

    // 主会话发卡 -> 附带 3 个进行中任务（默认收起）
    const resMain = await app.inject({
      method: 'POST',
      url: '/api/lark/send',
      payload: {
        chatId: 'oc_1',
        state: 'completed',
        sessionId: 'ses_main_real',
        webBaseUrl: 'https://dock.example.com',
        markdown: '主会话卡片正文'
      }
    });
    expect(resMain.statusCode).toBe(200);
    const mainCard = sentPayloads[0]!;
    const mainPanel = findByElementId(mainCard, LARK_RUNNING_TASKS_ELEMENT_ID) as any;
    expect(mainPanel).toBeDefined();
    expect(mainPanel.expanded).toBe(false);
    expect(mainPanel.header.title.content).toContain('3 个任务执行中');
    expect(mainPanel.elements[0].content).not.toContain('待验收任务');
    expect(mainPanel.elements[0].content).not.toContain('已关闭任务');
    expect(JSON.stringify(mainPanel)).not.toContain('?t=');

    // 普通会话发卡 -> 不附带
    const resNormal = await app.inject({
      method: 'POST',
      url: '/api/lark/send',
      payload: {
        chatId: 'oc_1',
        state: 'completed',
        sessionId: 'ses_normal_real',
        webBaseUrl: 'https://dock.example.com',
        markdown: '普通会话卡片正文'
      }
    });
    expect(resNormal.statusCode).toBe(200);
    expect(findByElementId(sentPayloads[1]!, LARK_RUNNING_TASKS_ELEMENT_ID)).toBeUndefined();

    // 通知卡片通道（deliverLarkNotification）对主会话同样自动附带且无 ?t=
    const repos = createRepositories(':memory:');
    bundles.push(repos);
    await saveLarkConfig(repos.config, undefined, {
      appId: 'cli_bot',
      appSecret: 'sec_123456',
      name: '小猫机器人',
      webBaseUrl: 'https://dock.example.com',
      defaultAgentId: 'claude',
      listening: true
    });
    const notifyProvider = createMainSessionRunningTasksProvider({
      listTasks: () => store.listTasks(),
      getMainSessionId: () => 'ses_main_real'
    });
    const delivered = await deliverLarkNotification(
      {
        enabled: true,
        appId: 'cli_bot',
        mode: 'chat',
        fallbackReceiveId: 'oc_1',
        fallbackReceiveIdType: 'chat_id',
        skipOriginalLarkChat: false,
        includeSummary: true
      },
      {
        id: 'ntf_main_1',
        kind: 'notify',
        sessionId: 'ses_main_real',
        agentId: 'claude',
        sessionTitle: '小猫主会话',
        sessionSource: 'assistant-main',
        summary: '提醒你验收啦',
        timestamp: new Date().toISOString()
      },
      {
        configRepo: repos.config,
        channelMappings: repos.channelMappings,
        resolveRunningTasks: notifyProvider,
        fetcher
      }
    );
    expect(delivered.ok).toBe(true);
    const notifyPanel = findByElementId(sentPayloads[2]!, LARK_RUNNING_TASKS_ELEMENT_ID) as any;
    expect(notifyPanel).toBeDefined();
    expect(notifyPanel.expanded).toBe(false);
    expect(notifyPanel.header.title.content).toContain('3 个任务执行中');
    expect(JSON.stringify(notifyPanel)).not.toContain('?t=');
  });
});
