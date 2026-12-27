import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('./ComposerEditor', () => ({
  ComposerEditor: () => createElement('div', { 'data-testid': 'mock-composer-editor' })
}));
vi.mock('./AiTextAssist', () => ({
  AiTextAssistControl: () => null,
  AiUndoCapsule: () => null,
  useAiFlash: () => ({ flashClass: '', triggerFlash: () => undefined })
}));

import type { DockEvent, Session, Task } from './api';
import { Composer } from './Composer';
import { TooltipProvider } from './HoverTooltip';
import { I18nProvider, resetLocaleForTest, setLocalePreference } from './i18n';
import {
  mergePendingOptimisticMessages,
  resolveActivityPendingLabel,
  resolveDraftSubmitLabel,
  shouldShowTimelineSkeleton,
  upsertSessionSnapshot
} from './new-session-handoff';
import { useDockStore } from './store';
import {
  awaitsFirstOutput,
  bindOptimisticTask,
  buildTimeline,
  optimisticRowKeys,
  timelineRowKey,
  waitingQueuedTasks,
  type OptimisticMessage
} from './timeline';
import { ActivityPanel } from './TimelineItems';

const CJK_RE = /[\u4e00-\u9fff]/;

type ComposerProps = Parameters<typeof Composer>[0];

const baseDraftComposerProps: ComposerProps = {
  draft: true,
  sessionId: '',
  state: 'idle',
  value: '你好，帮我查一下日志',
  references: [],
  sending: false,
  mode: 'queue',
  queuedTasks: [],
  skills: [],
  models: [{ id: 'claude-sonnet-4-5', name: 'Sonnet 4.5' }],
  reasoningEfforts: [{ id: 'high', name: 'High' }],
  currentModel: 'claude-sonnet-4-5',
  currentReasoningEffort: 'high',
  advertisedCommands: [],
  modelReadiness: { kind: 'ready' },
  switchingModel: false,
  switchingReasoningEffort: false,
  refreshingModels: false,
  agents: [{ id: 'claude', name: 'Claude', command: 'claude', args: [], protocol: 'acp', env: {}, permissionMode: 'full-trust', timeout: 600, capabilities: { pause: false, resume: true }, builtin: true }],
  currentAgentId: 'claude',
  engine: 'acpx',
  onEngineChange: () => undefined,
  systemPrompt: '',
  onSystemPromptChange: () => undefined,
  onChange: () => undefined,
  onReferencesChange: () => undefined,
  onModeChange: () => undefined,
  onSubmit: () => undefined,
  onInterrupt: () => undefined,
  onCancelQueued: () => undefined,
  onSteerQueued: () => undefined,
  onEditQueued: () => undefined,
  onModelChange: () => undefined,
  onReasoningEffortChange: () => undefined,
  onRefreshModels: () => undefined
};

function renderDraftComposer(overrides: Partial<ComposerProps> = {}, locale: 'zh-CN' | 'en-US' = 'zh-CN') {
  setLocalePreference(locale);
  const props = { ...baseDraftComposerProps, ...overrides } as ComposerProps;
  return renderToStaticMarkup(
    createElement(
      I18nProvider,
      { locale },
      createElement(TooltipProvider, null, createElement(Composer, props))
    )
  );
}

afterEach(() => {
  resetLocaleForTest();
  useDockStore.getState().clearPendingSessionMessages('ses_1');
});

describe('New session sending UX: instant loading pill & bilingual copy', () => {
  it('renders instant spinner pill, aria-busy, data-submitting, and locks controls when draft Composer is sending (zh-CN)', () => {
    const html = renderDraftComposer({
      sending: true,
      sendingLabel: resolveDraftSubmitLabel('creating', false, 'zh-CN'),
      initialPanel: 'tools'
    }, 'zh-CN');

    expect(html).toContain('data-testid="composer-submit-loading"');
    expect(html).toContain('aria-busy="true"');
    expect(html).toContain('data-submitting=""');
    expect(html).toContain('animate-spin');
    expect(html).toContain('创建中…');
    // Toolbar controls (tools, model, engine, system prompt) must ALL be disabled during submission
    expect(html).toMatch(/data-testid="composer-tools-trigger"[^>]*disabled/);
    expect(html).toMatch(/data-testid="composer-model-trigger"[^>]*disabled/);
    expect(html).toMatch(/data-testid="composer-engine-trigger"[^>]*disabled/);
    expect(html).toMatch(/data-testid="draft-system-prompt-trigger"[^>]*disabled/);
  });

  it('renders clean English loading states with zero CJK leaks in en-US', () => {
    for (const phase of ['creating', 'uploading', 'sending'] as const) {
      const label = resolveDraftSubmitLabel(phase, false, 'en-US');
      expect(CJK_RE.test(label)).toBe(false);
    }

    const html = renderDraftComposer({
      value: 'Inspect startup latency',
      sending: true,
      sendingLabel: resolveDraftSubmitLabel('creating', false, 'en-US')
    }, 'en-US');

    expect(html).toContain('data-testid="composer-submit-loading"');
    expect(html).toContain('Creating…');
    expect(CJK_RE.test(html)).toBe(false);
  });

  it('renders ActivityPanel starting Agent indicator in both zh-CN and en-US without CJK leaks', () => {
    setLocalePreference('zh-CN');
    const zhHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh-CN' },
        createElement(ActivityPanel, {
          groups: [],
          ongoing: true,
          sessionId: 'ses_1',
          sessionState: 'starting',
          modelLabel: 'Claude'
        })
      )
    );
    expect(zhHtml).toContain('正在启动 Agent');
    expect(zhHtml).toContain('ui-shimmer-text');

    setLocalePreference('en-US');
    const enHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en-US' },
        createElement(ActivityPanel, {
          groups: [],
          ongoing: true,
          sessionId: 'ses_1',
          sessionState: 'starting',
          modelLabel: 'Claude'
        })
      )
    );
    expect(enHtml).toContain('Starting Agent');
    expect(CJK_RE.test(enHtml)).toBe(false);

    expect(resolveActivityPendingLabel('thinking', '3s', 'zh-CN')).toBe('处理中 · 3s');
    expect(resolveActivityPendingLabel('thinking', '3s', 'en-US')).toBe('Running · 3s');
  });
});

describe('New session cache seeding & zero-flash optimistic handoff', () => {
  const mkSession = (id: string, state = 'starting'): Session => ({
    id,
    agentId: 'claude',
    state,
    cwd: '/tmp/repo',
    runId: 'run_1',
    createdAt: '2026-12-02T10:00:00.000Z',
    updatedAt: '2026-12-02T10:00:00.000Z'
  });

  it('upserts newly created session into sessions cache immediately without duplicating', () => {
    const existing = [mkSession('ses_old', 'completed')];
    const created = mkSession('ses_new', 'starting');
    const inserted = upsertSessionSnapshot(existing, created);
    expect(inserted.map(s => s.id)).toEqual(['ses_new', 'ses_old']);

    const updated = upsertSessionSnapshot(inserted, { ...created, state: 'thinking', title: 'Hello' });
    expect(updated).toHaveLength(2);
    expect(updated[0]?.state).toBe('thinking');
    expect(updated[0]?.title).toBe('Hello');
  });

  it('dedupes pending optimistic handoff messages across StrictMode double-effects and store writes', () => {
    const msg: OptimisticMessage = {
      id: 'opt_1',
      prompt: 'First question',
      createdAt: '2026-12-02T10:00:00.000Z',
      placement: 'timeline',
      taskId: 'task_1'
    };
    const store = useDockStore.getState();
    store.addPendingSessionMessage('ses_1', msg);
    store.addPendingSessionMessage('ses_1', { ...msg, id: 'opt_dup_same_task' });
    expect(useDockStore.getState().pendingSessionMessages['ses_1']).toHaveLength(1);

    const mergedOnce = mergePendingOptimisticMessages([], useDockStore.getState().pendingSessionMessages['ses_1']);
    const mergedTwice = mergePendingOptimisticMessages(mergedOnce, useDockStore.getState().pendingSessionMessages['ses_1']);
    expect(mergedTwice).toBe(mergedOnce);
    expect(mergedTwice).toHaveLength(1);

    store.clearPendingSessionMessages('ses_1');
    expect(useDockStore.getState().pendingSessionMessages['ses_1']).toBeUndefined();
  });

  it('never flashes skeleton, empty state, queued panel duplicate, or double user bubble from create -> starting -> running -> real event', () => {
    const createdAt = '2026-12-02T10:00:00.000Z';
    const queuedTask: Task = {
      id: 'task_1',
      sessionId: 'ses_1',
      prompt: 'First question',
      status: 'queued',
      createdAt,
      updatedAt: createdAt
    };
    let optimistic: OptimisticMessage[] = [{
      id: 'opt_first',
      prompt: 'First question',
      createdAt,
      placement: 'timeline',
      taskId: 'task_1'
    }];

    // Frame 1: Right after POST /api/sessions returns (events=[], task=queued, session=starting)
    const timeline1 = buildTimeline([], [queuedTask], optimistic);
    expect(timeline1).toHaveLength(1);
    expect(timeline1[0]?.data.role).toBe('user');
    expect(timeline1[0]?.data.text).toBe('First question');
    expect(shouldShowTimelineSkeleton(true, timeline1.length)).toBe(false);
    expect(waitingQueuedTasks([queuedTask], true, optimistic)).toEqual([]);
    expect(awaitsFirstOutput(timeline1[0], [queuedTask], true, false)).toBe(true);
    const key1 = timelineRowKey(timeline1[0]!, optimisticRowKeys(optimistic));
    expect(key1).toBe('opt_first');

    // Frame 2: Task transitions to running before real text event arrives
    const runningTask: Task = { ...queuedTask, status: 'running', updatedAt: '2026-12-02T10:00:02.000Z' };
    optimistic = bindOptimisticTask(optimistic, runningTask);
    const timeline2 = buildTimeline([], [runningTask], optimistic);
    expect(timeline2).toHaveLength(1);
    expect(timeline2[0]?.data.role).toBe('user');
    expect(timelineRowKey(timeline2[0]!, optimisticRowKeys(optimistic))).toBe('opt_first');
    expect(awaitsFirstOutput(timeline2[0], [runningTask], true, false)).toBe(true);

    // Frame 3: Real server user text event arrives via SSE
    const realUserEvent: DockEvent = {
      id: 'evt_user_1',
      sequence: 2,
      type: 'text',
      timestamp: '2026-12-02T10:00:02.010Z',
      data: { text: 'First question', role: 'user', taskId: 'task_1' }
    };
    const timeline3 = buildTimeline([realUserEvent], [runningTask], optimistic);
    expect(timeline3).toHaveLength(1);
    expect(timeline3[0]?.id).toBe('evt_user_1');
    expect(timelineRowKey(timeline3[0]!, optimisticRowKeys(optimistic))).toBe('opt_first');

    // Out-of-order case: real user text event arrives BEFORE task snapshot updates from queued
    const freshOptimistic: OptimisticMessage[] = [{
      id: 'opt_first',
      prompt: 'First question',
      createdAt,
      placement: 'timeline',
      taskId: 'task_1'
    }];
    const timelineOutOfOrder = buildTimeline([realUserEvent], [queuedTask], freshOptimistic);
    expect(timelineOutOfOrder).toHaveLength(1);
    expect(timelineRowKey(timelineOutOfOrder[0]!, optimisticRowKeys(freshOptimistic))).toBe('opt_first');
  });
});
