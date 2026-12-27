import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { WorkstreamView } from '@agent-dock/agent-dock-shared';
import { beforeEach, describe, expect, it } from 'vitest';
import { TooltipProvider } from '../HoverTooltip';
import { I18nProvider, resetLocaleForTest } from '../i18n';
import { BoardViewTabs } from './BoardViewTabs';
import { useHubStore } from './hub-store';
import {
  buildTaskWorkstreamIndex,
  linkedWorkstreamStatusLabel,
  openLinkedTasksOf,
  resolveWorkspaceDefaultView,
  resolveWorkstreamCloseGuard
} from './ia-model';

const CJK_RE = /[\u4e00-\u9fff]/;

function makeWorkstream(id: string, patch: Partial<WorkstreamView> = {}): WorkstreamView {
  return {
    id,
    title: `事项 ${id}`,
    titleLocked: false,
    status: 'open',
    ball: 'ai_working',
    stage: '执行',
    stageTrail: ['调研', '执行'],
    stageIndex: 1,
    progress: '',
    nextAction: '',
    pinned: false,
    deliverables: [],
    cardIds: [],
    completionProposed: false,
    lastActivityAt: '2026-12-24T10:00:00.000Z',
    createdAt: '2026-12-24T09:00:00.000Z',
    updatedAt: '2026-12-24T10:00:00.000Z',
    tasks: [],
    sessions: [],
    pendingCards: [],
    ...patch
  };
}

beforeEach(() => {
  resetLocaleForTest('system', 'zh-CN');
  useHubStore.setState({
    boardView: 'lanes',
    boardViewExplicit: false,
    pendingWorkstreamFocus: undefined
  });
});

describe('Issue #177：工作台 / 事项 / 便签心智模型与防回归守卫', () => {
  it('resolveWorkspaceDefaultView：管家未开且无事项默认落「实时看板」防空屏，有事项或已开管家默认落「事项总览」，显式选择恒优先', () => {
    expect(resolveWorkspaceDefaultView({ stewardEnabled: false, workstreamCount: 0 })).toBe('lanes');
    expect(resolveWorkspaceDefaultView({ stewardEnabled: true, workstreamCount: 0 })).toBe('workstreams');
    expect(resolveWorkspaceDefaultView({ stewardEnabled: false, workstreamCount: 2 })).toBe('workstreams');
    expect(resolveWorkspaceDefaultView({ explicitView: 'lanes', stewardEnabled: true, workstreamCount: 5 })).toBe('lanes');
    expect(resolveWorkspaceDefaultView({ explicitView: 'workstreams', stewardEnabled: false, workstreamCount: 0 })).toBe('workstreams');
  });

  it('buildTaskWorkstreamIndex：为便签建立所属事项反向索引，优先 open 且最近活跃事项并忽略 dismissed', () => {
    const wsDoneOld = makeWorkstream('ws_done', {
      title: '历史已完结事项',
      status: 'done',
      ball: 'done',
      lastActivityAt: '2026-12-24T11:00:00.000Z',
      tasks: [{ id: 'atask_shared', title: '共享便签', state: 'closed', outcome: 'accepted', updatedAt: '2026-12-24T11:00:00.000Z' }]
    });
    const wsOpenActive = makeWorkstream('ws_open', {
      title: '当前进行中事项',
      status: 'open',
      ball: 'user_decision',
      lastActivityAt: '2026-12-24T10:30:00.000Z',
      tasks: [
        { id: 'atask_shared', title: '共享便签', state: 'running', updatedAt: '2026-12-24T10:30:00.000Z' },
        { id: 'atask_solo', title: '独立便签', state: 'review', updatedAt: '2026-12-24T10:20:00.000Z' }
      ]
    });
    const wsDismissed = makeWorkstream('ws_dismissed', {
      title: '已忽略事项',
      status: 'dismissed',
      ball: 'done',
      tasks: [{ id: 'atask_ignored', title: '忽略项', state: 'closed', updatedAt: '2026-12-24T12:00:00.000Z' }]
    });

    const index = buildTaskWorkstreamIndex([wsDoneOld, wsOpenActive, wsDismissed]);
    expect(index.get('atask_shared')).toEqual({
      id: 'ws_open',
      title: '当前进行中事项',
      status: 'open',
      ball: 'user_decision'
    });
    expect(index.get('atask_solo')?.id).toBe('ws_open');
    expect(index.has('atask_ignored')).toBe(false);
    expect(buildTaskWorkstreamIndex(undefined).size).toBe(0);
  });

  it('resolveWorkstreamCloseGuard 与 openLinkedTasksOf：准确识别未合入分支与未关闭关联便签护栏条件', () => {
    const cleanWs = makeWorkstream('ws_clean', {
      tasks: [{ id: 'atask_1', title: '已验收', state: 'closed', outcome: 'accepted', updatedAt: '2026-12-24T09:00:00.000Z' }]
    });
    expect(openLinkedTasksOf(cleanWs)).toEqual([]);
    expect(resolveWorkstreamCloseGuard(cleanWs)).toEqual({
      unmerged: undefined,
      openTasks: [],
      needsPrompt: false
    });

    const openTaskWs = makeWorkstream('ws_open_tasks', {
      tasks: [
        { id: 'atask_1', title: '已完成', state: 'closed', outcome: 'accepted', updatedAt: '2026-12-24T09:00:00.000Z' },
        { id: 'atask_2', title: '待验收便签', state: 'review', updatedAt: '2026-12-24T10:00:00.000Z' }
      ]
    });
    const guard = resolveWorkstreamCloseGuard(openTaskWs);
    expect(guard.needsPrompt).toBe(true);
    expect(guard.unmerged).toBeUndefined();
    expect(guard.openTasks.map(t => t.id)).toEqual(['atask_2']);

    const unmergedWs = makeWorkstream('ws_unmerged', {
      deliverables: [{ kind: 'branch', label: 'feat/issue-177', unmerged: true, aheadCount: 3 }]
    });
    expect(resolveWorkstreamCloseGuard(unmergedWs).needsPrompt).toBe(true);
    expect(resolveWorkstreamCloseGuard(unmergedWs).unmerged?.label).toBe('feat/issue-177');
  });

  it('hub-store：applyAutoBoardView 绝不覆写用户显式选择，且支持一次性消费 pendingWorkstreamFocus', () => {
    useHubStore.getState().applyAutoBoardView('workstreams');
    expect(useHubStore.getState().boardView).toBe('workstreams');
    expect(useHubStore.getState().boardViewExplicit).toBe(false);

    useHubStore.getState().setBoardView('lanes');
    expect(useHubStore.getState().boardViewExplicit).toBe(true);
    useHubStore.getState().applyAutoBoardView('workstreams');
    expect(useHubStore.getState().boardView).toBe('lanes');

    useHubStore.getState().requestWorkstreamFocus('ws_target_1');
    const pending = useHubStore.getState().pendingWorkstreamFocus;
    expect(pending?.workstreamId).toBe('ws_target_1');
    useHubStore.getState().consumeWorkstreamFocus(pending!.nonce);
    expect(useHubStore.getState().pendingWorkstreamFocus).toBeUndefined();
  });

  it('双语零中文泄漏：BoardViewTabs 与 linkedWorkstreamStatusLabel 在 zh-CN / en-US 下文案准确', () => {
    const renderTabs = (locale: 'zh-CN' | 'en-US') => renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale },
        createElement(TooltipProvider, null, createElement(BoardViewTabs))
      )
    );
    const zhHtml = renderTabs('zh-CN');
    expect(zhHtml).toContain('事项总览');
    expect(zhHtml).toContain('实时看板');

    const enHtml = renderTabs('en-US');
    expect(enHtml).toContain('Workstreams');
    expect(enHtml).toContain('Live Board');
    expect(CJK_RE.test(enHtml), `BoardViewTabs en-US leaked CJK: ${enHtml}`).toBe(false);

    const LEn = (_zh: string, en: string) => en;
    const LZh = (zh: string) => zh;
    expect(linkedWorkstreamStatusLabel({ status: 'open', ball: 'user_decision' }, LZh)).toBe('轮到你');
    expect(linkedWorkstreamStatusLabel({ status: 'open', ball: 'ready_to_close' }, LZh)).toBe('可收尾');
    expect(linkedWorkstreamStatusLabel({ status: 'done', ball: 'done' }, LZh)).toBe('已完结');
    expect(linkedWorkstreamStatusLabel({ status: 'open', ball: 'ai_working' }, LZh)).toBe('AI 推进中');

    for (const sample of [
      { status: 'open' as const, ball: 'user_decision' as const },
      { status: 'open' as const, ball: 'ready_to_close' as const },
      { status: 'open' as const, ball: 'ai_working' as const },
      { status: 'done' as const, ball: 'done' as const }
    ]) {
      const label = linkedWorkstreamStatusLabel(sample, LEn);
      expect(label.length).toBeGreaterThan(0);
      expect(CJK_RE.test(label)).toBe(false);
    }
  });

  it('关键 IA 术语、双向直达、无原生 checkbox 守卫覆盖桌面端与移动端核心入口', () => {
    const read = (rel: string) => readFileSync(resolve(__dirname, rel), 'utf8');

    const appSrc = read('../App.tsx');
    expect(appSrc).toContain("L('工作台', 'Workspace')");
    expect(appSrc).toContain("L('便签会话', 'Note Sessions')");
    expect(appSrc).toContain('resolveWorkspaceDefaultView');

    const stickyDrawerSrc = read('../companion/StickyDrawer.tsx');
    expect(stickyDrawerSrc).toContain("nav.openBoard(undefined, { view: 'lanes' })");
    expect(stickyDrawerSrc).toContain('buildTaskWorkstreamIndex');
    expect(stickyDrawerSrc).toContain('sticky-drawer-open-board');

    const stickyNoteSrc = read('../companion/StickyNote.tsx');
    expect(stickyNoteSrc).toContain('sticky-note-workstream-');
    expect(stickyNoteSrc).toContain('focusWorkstreamId: linkedWorkstream.id');
    // 暗色主题靠 html[data-theme="dark"] 自动反转 zinc 变量，禁止叠加 dark:bg-zinc-900 导致双重反转灰白底。
    expect(stickyNoteSrc).not.toContain('dark:bg-zinc-900');

    const workstreamsViewSrc = read('./WorkstreamsView.tsx');
    expect(workstreamsViewSrc).toContain('ws-goto-live-board-cta');
    expect(workstreamsViewSrc).toContain('ws-close-linked-tasks-toggle');
    expect(workstreamsViewSrc).toContain('ws-reveal-note-');
    expect(workstreamsViewSrc).not.toMatch(/type="checkbox"/i);
    expect(workstreamsViewSrc).not.toContain('dark:text-zinc-300');

    const mobileDetailSrc = read('../mobile/MobileWorkstreamDetailPage.tsx');
    expect(mobileDetailSrc).toContain('mobile-workstream-close-linked-toggle');
    expect(mobileDetailSrc).toContain('resolveWorkstreamCloseGuard');
    expect(mobileDetailSrc).not.toMatch(/type="checkbox"/i);

    const mobileWorkSrc = read('../mobile/MobileWorkPage.tsx');
    expect(mobileWorkSrc).toContain("L('工作台', 'Workspace')");
    expect(mobileWorkSrc).toContain("L('实时看板', 'Live Board')");
    expect(mobileWorkSrc).toContain('mobile-work-goto-lanes');

    const boardCardSrc = read('../board/BoardCard.tsx');
    expect(boardCardSrc).toContain('L("备忘卡", "Memo")');
  });
});
