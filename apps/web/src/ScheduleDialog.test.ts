import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Agent, Schedule, ScheduleRun, Session } from './api';
import { I18nProvider, resetLocaleForTest, setLocalePreference } from './i18n';
import { TooltipProvider } from './HoverTooltip';

const CJK_RE = /[\u4e00-\u9fff]/;

const mockAgents: Agent[] = [
  {
    id: 'claude',
    name: 'Claude Code',
    command: 'claude',
    args: [],
    protocol: 'acp',
    model: 'claude-sonnet-4',
    env: {},
    permissionMode: 'full-trust',
    timeout: 60_000,
    capabilities: { pause: true, resume: true },
    builtin: true
  },
  {
    id: 'codex',
    name: 'Codex',
    command: 'codex',
    args: [],
    protocol: 'acp',
    model: 'gpt-5',
    env: {},
    permissionMode: 'full-trust',
    timeout: 60_000,
    capabilities: { pause: true, resume: true },
    builtin: true
  }
];

const mockSessions: Session[] = [
  {
    id: 'ses_main',
    agentId: 'claude',
    state: 'idle',
    cwd: '/workspace/agent-dock',
    model: 'claude-opus-4-6[effort=high]',
    title: 'Main Desk',
    runId: 'run_1',
    createdAt: '2026-10-14T00:00:00Z',
    updatedAt: '2026-10-14T00:00:00Z'
  },
  {
    id: 'ses_lark',
    agentId: 'codex',
    state: 'idle',
    cwd: '/workspace/lark-ops',
    model: 'gpt-5',
    source: 'lark',
    sourceId: 'cli_bot:oc_group_1:group',
    title: 'Ops On-Call Group',
    runId: 'run_2',
    createdAt: '2026-10-14T00:00:00Z',
    updatedAt: '2026-10-14T00:00:00Z'
  }
];

const futureIso = new Date(Date.now() + 25 * 60_000).toISOString();
const pastIso = new Date(Date.now() - 40 * 60_000).toISOString();

const mockSchedules: Schedule[] = [
  {
    id: 'sch_main',
    name: 'Morning Digest',
    sessionId: 'main',
    delivery: 'append',
    sessionTemplate: null,
    cron: '0 9 * * 1-5',
    runAt: null,
    intervalMinutes: null,
    timezone: 'Asia/Shanghai',
    prompt: 'Summarize unread tasks and system health',
    enabled: true,
    nextRunAt: futureIso,
    lastRunAt: pastIso,
    lastStatus: 'delivered',
    runCount: 12,
    createdAt: '2026-10-10T00:00:00Z',
    updatedAt: '2026-10-14T00:00:00Z',
    resolvedTarget: {
      kind: 'main_session',
      followsMain: true,
      boundSessionId: 'main',
      resolvedSessionId: 'ses_main',
      sessionTitle: 'Main Desk',
      companionName: 'Mochi',
      sessionExists: true,
      agentId: 'claude',
      agentName: 'Claude Code',
      model: 'claude-opus-4-6[effort=high]',
      lark: { kind: 'handover', appId: 'cli_bot', botName: 'MochiBot', chatId: 'oc_handover', chatName: 'Main Ops Group' }
    },
    lastRun: {
      id: 'run_1',
      scheduleId: 'sch_main',
      fireAt: pastIso,
      status: 'delivered',
      sessionId: 'ses_main',
      createdAt: pastIso
    },
    recentRuns: [
      { id: 'run_1', scheduleId: 'sch_main', fireAt: pastIso, status: 'delivered', sessionId: 'ses_main', createdAt: pastIso }
    ]
  },
  {
    id: 'sch_monthly',
    name: 'Monthly Audit',
    sessionId: null,
    delivery: 'new_session',
    sessionTemplate: JSON.stringify({ agentId: 'codex', cwd: '/workspace/audit', model: 'gpt-5' }),
    cron: '0 9 1 * *',
    runAt: null,
    intervalMinutes: null,
    timezone: 'UTC',
    prompt: 'Audit dependency licenses and report findings',
    enabled: false,
    nextRunAt: null,
    lastRunAt: pastIso,
    lastStatus: 'failed',
    runCount: 2,
    createdAt: '2026-10-01T00:00:00Z',
    updatedAt: '2026-10-14T00:00:00Z',
    resolvedTarget: {
      kind: 'standalone',
      followsMain: false,
      agentId: 'codex',
      agentName: 'Codex',
      model: 'gpt-5',
      cwd: '/workspace/audit'
    },
    lastRun: {
      id: 'run_2',
      scheduleId: 'sch_monthly',
      fireAt: pastIso,
      status: 'failed',
      reason: 'Agent process timed out',
      createdAt: pastIso
    },
    recentRuns: [
      { id: 'run_2', scheduleId: 'sch_monthly', fireAt: pastIso, status: 'failed', reason: 'Agent process timed out', createdAt: pastIso }
    ]
  }
];

const mockRecentRuns: ScheduleRun[] = mockSchedules.flatMap(item => item.recentRuns ?? []);

vi.mock('./DeferredMount', () => ({
  DeferredMount: ({ children }: { children: unknown }) => children,
  DeferredSkeleton: () => null
}));

vi.mock('./useModalFocusTrap', () => ({
  useModalFocusTrap: () => undefined
}));

vi.mock('@tanstack/react-query', async importOriginal => ({
  ...(await importOriginal<typeof import('@tanstack/react-query')>()),
  useQuery: (opts: { queryKey?: unknown[] }) => {
    const key = Array.isArray(opts.queryKey) ? opts.queryKey.join(':') : '';
    if (key === 'agents') return { data: mockAgents, isLoading: false, isFetching: false, error: null };
    if (key.startsWith('schedules:recent-runs')) return { data: mockRecentRuns, isLoading: false, isFetching: false, error: null };
    if (key.startsWith('schedules:')) return { data: mockSchedules, isLoading: false, isFetching: false, error: null };
    return { data: undefined, isLoading: false, isFetching: false, error: null };
  }
}));

import { ScheduleDialog } from './ScheduleDialog';

afterEach(() => {
  resetLocaleForTest('system', 'zh-CN');
});

describe('ScheduleDialog rendering & clarity', () => {
  const renderPanel = (embedded = false, locale: 'zh-CN' | 'en-US' = 'zh-CN') => {
    setLocalePreference(locale, { syncServer: false });
    const qc = new QueryClient();
    return renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(
          I18nProvider,
          { locale },
          createElement(
            TooltipProvider,
            null,
            createElement(ScheduleDialog, {
              embedded,
              sessions: mockSessions,
              mainSessionId: 'ses_main',
              onClose: () => undefined,
              onOpenSession: () => undefined
            })
          )
        )
      )
    );
  };

  it('renders human-readable schedule rules, main-session target, model badges, and failure alerts in Chinese', () => {
    const html = renderPanel(false, 'zh-CN');
    expect(html).toContain('data-testid="schedules-panel"');
    expect(html).toContain('工作日 09:00');
    expect(html).toContain('0 9 * * 1-5');
    expect(html).toContain('每月 1 日 09:00');
    expect(html).toContain('0 9 1 * *');
    expect(html).toContain('跟随主会话 · 自动换代');
    expect(html).toContain('Mochi');
    expect(html).toContain('Main Ops Group');
    expect(html).toContain('claude-opus-4-6 · high');
    expect(html).toContain('Agent process timed out');
    expect(html).toContain('运行计划中');
    expect(html).toContain('已暂停与已结束');
  });

  it('omits the duplicate modal title bar when embedded in Settings Center', () => {
    const embeddedHtml = renderPanel(true, 'zh-CN');
    expect(embeddedHtml).toContain('data-testid="schedule-new-btn"');
    expect(embeddedHtml).not.toContain('role="dialog"');
  });

  it('renders cleanly in en-US mode without stray Chinese text', () => {
    const enHtml = renderPanel(false, 'en-US');
    expect(enHtml).toContain('Weekdays at 09:00');
    expect(enHtml).toContain('Monthly on day 1 at 09:00');
    expect(enHtml).toContain('Follow Main · Auto-handoff');
    expect(CJK_RE.test(enHtml)).toBe(false);
  });
});
