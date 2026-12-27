import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import {
  GLOBAL_DECISION_INBOX_SESSION_ID,
  STEWARD_PROPOSAL_PLUGIN_ID,
  type DecisionInboxCard,
  type DecisionInboxSnapshot,
  type InboxReviewItem,
  type StewardActionProposal
} from '@agent-dock/agent-dock-shared';
import { TooltipProvider } from '../HoverTooltip';
import { I18nProvider } from '../i18n';
import { MobileDecisionsPage } from '../mobile/MobileDecisionsPage';
import { MobileTabBar } from '../mobile/MobileTabBar';
import { DecisionInboxCapsule, DecisionInboxPanel } from './DecisionInboxPanel';
import {
  applyReviewOpenedOptimistic,
  applyReviewsAckOptimistic,
  applyReviewsRestoreOptimistic,
  archivableSessionCountForSelection,
  canAnswerInline,
  cardKey,
  deduplicateReviewRefs,
  emptyDraft,
  filterReviewItemsByScope,
  findTimelineCard,
  formatReviewRelativeTime,
  isDraftComplete,
  keyQuestionId,
  pickOption,
  resolveInitialInboxTab,
  reviewItemKey,
  reviewSignalLabel,
  selectedProposalRisk,
  selectedProposalWorkstreamIds,
  toBatchItem
} from './inbox-model';
import type { DecisionInboxController } from './useDecisionInbox';

const testDir = dirname(fileURLToPath(import.meta.url));

const base = { taskId: 'task_1', turnIndex: 1, distance: 0, staleAfter: 6, createdAt: '2026-12-01T00:00:00.000Z' };

const askCard: DecisionInboxCard = {
  ...base,
  pluginId: 'builtin:ask-user-question',
  instanceId: 'q_db',
  kind: 'ask',
  title: '选择数据库',
  spec: {
    id: 'q_db',
    questions: [
      { id: 'engine', prompt: '用哪个引擎？', multi: false, allowOther: true, options: [{ value: 'sqlite', label: 'SQLite' }, { value: 'pg', label: 'PostgreSQL' }] },
      { id: 'extras', prompt: '附加能力？', multi: true, allowOther: false, options: [{ value: 'fts', label: '全文检索' }, { value: 'wal', label: 'WAL' }] }
    ]
  }
};

const confirmCard: DecisionInboxCard = {
  ...base,
  pluginId: 'builtin:confirm-action',
  instanceId: 'c_deploy',
  kind: 'confirm',
  title: '发布到生产',
  risk: 'high',
  spec: { id: 'c_deploy', title: '发布到生产', summary: '推送 beta', risk: 'high', confirmLabel: '立即发布', cancelLabel: '先不发', details: [], allowComment: true }
};

const declarative = (fields: unknown[]): DecisionInboxCard => ({
  ...base,
  pluginId: 'local:deploy-approval',
  instanceId: 'd_1',
  kind: 'declarative',
  title: '发布审批',
  spec: { id: 'd_1', fields, actions: [{ value: 'approve', label: '批准' }, { value: 'reject', label: '驳回' }] }
});

describe('决策收件箱草稿模型', () => {
  it('卡片键与输出插件实例键同格式，询问卡按题依次作答，多选可切换', () => {
    expect(cardKey(askCard)).toBe('builtin:ask-user-question:q_db');
    let draft = emptyDraft();
    expect(isDraftComplete(askCard, draft)).toBe(false);
    expect(keyQuestionId(askCard, draft)).toBe('engine');

    draft = pickOption(askCard, draft, 'engine', 'sqlite');
    draft = pickOption(askCard, draft, 'engine', 'pg');
    expect(draft.answers.engine).toEqual(['pg']);
    expect(keyQuestionId(askCard, draft)).toBe('extras');

    draft = pickOption(askCard, draft, 'extras', 'fts');
    draft = pickOption(askCard, draft, 'extras', 'wal');
    draft = pickOption(askCard, draft, 'extras', 'fts');
    expect(draft.answers.extras).toEqual(['wal']);
    expect(isDraftComplete(askCard, draft)).toBe(true);
    expect(keyQuestionId(askCard, draft)).toBe('extras');

    const item = toBatchItem(askCard, { ...draft, other: { engine: '  自建  ' } });
    expect(item).toMatchObject({ pluginId: 'builtin:ask-user-question', instanceId: 'q_db', title: '选择数据库' });
    expect(item.answers).toEqual([
      { questionId: 'engine', prompt: '用哪个引擎？', selectedValues: ['pg'], selectedLabels: ['PostgreSQL'], otherText: '自建' },
      { questionId: 'extras', prompt: '附加能力？', selectedValues: ['wal'], selectedLabels: ['WAL'] }
    ]);
  });

  it('「其他」文本也算作答', () => {
    const draft = { ...emptyDraft(), other: { engine: '自建', extras: ' ' }, answers: { extras: ['fts'] } };
    expect(isDraftComplete(askCard, draft)).toBe(true);
    expect(isDraftComplete(askCard, undefined)).toBe(false);
  });

  it('确认卡带决策文案、风险与批注', () => {
    expect(isDraftComplete(confirmCard, emptyDraft())).toBe(false);
    const item = toBatchItem(confirmCard, { ...emptyDraft(), decision: 'cancel', comment: '  等周一  ' });
    expect(item).toEqual({
      pluginId: 'builtin:confirm-action', instanceId: 'c_deploy', title: '发布到生产',
      decision: 'cancel', decisionLabel: '先不发', risk: 'high', comment: '等周一'
    });
  });

  it('声明式卡片只有纯按钮时才能就地作答', () => {
    const buttons = declarative([]);
    const form = declarative([{ name: 'env', label: '环境', type: 'text' }]);
    expect(canAnswerInline(buttons)).toBe(true);
    expect(canAnswerInline(form)).toBe(false);
    expect(canAnswerInline(askCard)).toBe(true);
    expect(isDraftComplete(form, { ...emptyDraft(), action: 'approve' })).toBe(false);
    expect(isDraftComplete(buttons, { ...emptyDraft(), action: 'approve' })).toBe(true);
    expect(toBatchItem(buttons, { ...emptyDraft(), action: 'reject' })).toEqual({
      pluginId: 'local:deploy-approval', instanceId: 'd_1', title: '发布审批', actionValue: 'reject', actionLabel: '驳回'
    });
  });

  it('定位原卡：三类卡片属性都能命中，同一实例取最后一张', () => {
    const nodes = [{ id: 'old' }, { id: 'new' }];
    let selector = '';
    const root = {
      querySelectorAll: (query: string) => {
        selector = query;
        return nodes;
      }
    } as unknown as ParentNode;
    expect(findTimelineCard(root, 'q_db')).toBe(nodes[1]);
    expect(selector).toContain('[data-ask-card-id="q_db"]');
    expect(selector).toContain('[data-confirm-card-id="q_db"]');
    expect(selector).toContain('[data-output-plugin-instance="q_db"]');
    const empty = { querySelectorAll: () => [] } as unknown as ParentNode;
    expect(findTimelineCard(empty, 'x')).toBeNull();
  });

  it('管家 Agentic 完结提案卡：支持逐项勾选、剔除未合入项后动态降级风险、空选阻断与联动归档计数', () => {
    const proposal: StewardActionProposal = {
      id: 'sprop_1',
      kind: 'close_workstreams',
      summary: '完结 2 个事项',
      workstreamIds: ['ws_clean', 'ws_unmerged'],
      risk: 'high',
      status: 'pending',
      createdAt: '2026-12-01T00:00:00.000Z',
      items: [
        {
          id: 'ws_clean',
          title: '已完成文档整理',
          status: 'open',
          ball: 'ready_to_close',
          stage: '建议完结',
          unmerged: false,
          activeTaskCount: 0,
          activeSessionCount: 0,
          archivableSessionIds: ['ses_1', 'ses_2'],
          lastActivityAt: '2026-12-01T00:00:00.000Z',
          inactiveHours: 52,
          riskReasons: []
        },
        {
          id: 'ws_unmerged',
          title: '未合入分支实验',
          status: 'open',
          ball: 'user_review_merge',
          stage: '合入 main',
          branch: 'feat/exp',
          unmerged: true,
          aheadCount: 3,
          activeTaskCount: 0,
          activeSessionCount: 0,
          archivableSessionIds: ['ses_2', 'ses_3'],
          lastActivityAt: '2026-12-01T00:00:00.000Z',
          inactiveHours: 4,
          riskReasons: ['分支 feat/exp 还有 3 个提交未合入']
        }
      ]
    };
    const stewardCard: DecisionInboxCard = {
      ...base,
      pluginId: STEWARD_PROPOSAL_PLUGIN_ID,
      instanceId: proposal.id,
      kind: 'confirm',
      source: 'steward',
      title: proposal.summary,
      risk: 'high',
      spec: { id: proposal.id, title: proposal.summary, summary: '确认完结', risk: 'high', confirmLabel: '确认完结', cancelLabel: '暂不执行', details: [], allowComment: true },
      stewardProposal: proposal
    };

    expect(selectedProposalWorkstreamIds(proposal)).toEqual(['ws_clean', 'ws_unmerged']);
    expect(selectedProposalRisk(proposal)).toBe('high');
    expect(archivableSessionCountForSelection(proposal)).toBe(3);

    // 取消勾选未合入项后：风险立刻降级为 low，且可归档会话数动态重算为 2
    expect(selectedProposalRisk(proposal, ['ws_clean'])).toBe('low');
    expect(selectedProposalRisk(proposal, ['ws_clean'], true)).toBe('medium');
    expect(archivableSessionCountForSelection(proposal, ['ws_clean'])).toBe(2);

    // 空勾选时不能提交确认，但允许选「暂不执行」
    expect(isDraftComplete(stewardCard, { ...emptyDraft(), decision: 'confirm', selectedWorkstreamIds: [] })).toBe(false);
    expect(isDraftComplete(stewardCard, { ...emptyDraft(), decision: 'cancel', selectedWorkstreamIds: [] })).toBe(true);
    expect(isDraftComplete(stewardCard, { ...emptyDraft(), decision: 'confirm', selectedWorkstreamIds: ['ws_clean'] })).toBe(true);
  });
});

describe('收件箱「待查看结论」前端模型、紧迫度分层与双语渲染 (Issue #176)', () => {
  const sampleReviews: InboxReviewItem[] = [
    {
      sessionId: 'ses_main',
      sessionTitle: '主会话小猫',
      taskId: 't_main_2',
      turnId: 'turn-t_main_2',
      turnIndex: 2,
      title: '架构方案对比结论',
      excerpt: '推荐采用双分段收件箱与双轨防噪收录策略，零额外提示词开销。',
      signal: 'structured_report',
      state: 'pending',
      createdAt: '2026-12-20T10:05:00.000Z'
    },
    {
      sessionId: 'ses_worker',
      sessionTitle: '性能优化排查',
      taskId: 't_worker_1',
      turnId: 'turn-t_worker_1',
      turnIndex: 4,
      title: '虚拟滚动压测指标',
      excerpt: '首屏渲染耗时降至 19ms，滚动掉帧率 0%。',
      signal: 'rich_blocks',
      state: 'opened',
      openedAt: '2026-12-20T10:07:00.000Z',
      createdAt: '2026-12-20T10:06:00.000Z',
      workstreamId: 'ws_perf',
      workstreamTitle: '长会话性能治理'
    }
  ];

  const sampleRecent: InboxReviewItem[] = [
    {
      sessionId: 'ses_done',
      sessionTitle: '发版预检',
      taskId: 't_done_1',
      turnId: 'turn-t_done_1',
      turnIndex: 1,
      title: 'v0.4.46 预检通过',
      excerpt: '全部 11 个包构建和单测全绿。',
      signal: 'info_card',
      state: 'reviewed',
      reviewedAt: '2026-12-20T10:09:00.000Z',
      createdAt: '2026-12-20T10:00:00.000Z'
    }
  ];

  it('紧迫度分层默认 Tab、跨会话/单会话作用域筛选与双语信号/相对时间', () => {
    expect(resolveInitialInboxTab(2, 3)).toBe('decisions');
    expect(resolveInitialInboxTab(0, 3)).toBe('reviews');
    expect(resolveInitialInboxTab(0, 0)).toBe('decisions');

    expect(reviewItemKey(sampleReviews[0]!)).toBe('ses_main:t_main_2');
    expect(filterReviewItemsByScope(sampleReviews, 'all', 'ses_main')).toHaveLength(2);
    expect(filterReviewItemsByScope(sampleReviews, 'current', 'ses_main').map(i => i.taskId)).toEqual(['t_main_2']);
    expect(filterReviewItemsByScope(sampleReviews, 'current', GLOBAL_DECISION_INBOX_SESSION_ID)).toHaveLength(2);

    const zh = (z: string) => z;
    const en = (_z: string, e: string) => e;
    expect(reviewSignalLabel('rich_blocks', zh)).toBe('富文本结果');
    expect(reviewSignalLabel('rich_blocks', en)).toBe('Rich blocks');
    expect(reviewSignalLabel('task_delivery', en)).toBe('Task delivery');

    const nowMs = Date.parse('2026-12-20T10:10:00.000Z');
    expect(formatReviewRelativeTime('2026-12-20T10:09:40.000Z', nowMs, zh)).toBe('刚刚');
    expect(formatReviewRelativeTime('2026-12-20T10:05:00.000Z', nowMs, en)).toBe('5m ago');
    expect(formatReviewRelativeTime('2026-12-20T08:05:00.000Z', nowMs, zh)).toBe('2 小时前');
  });

  it('胶囊与移动端 TabBar 严格按紧迫度分层：数字琥珀角标专属于待拍板，纯待查看走柔和中性提示', () => {
    const reviewOnlyCapsuleZh = renderToStaticMarkup(
      createElement(I18nProvider, { locale: 'zh-CN' },
        createElement(TooltipProvider, null,
          createElement(DecisionInboxCapsule, {
            activeCount: 0,
            reviewCount: 2,
            readyCount: 0,
            sending: false,
            onOpen: vi.fn(),
            onSend: vi.fn()
          })
        )
      )
    );
    expect(reviewOnlyCapsuleZh).toContain('data-capsule-kind="reviews"');
    expect(reviewOnlyCapsuleZh).toContain('ui-review-dot');
    expect(reviewOnlyCapsuleZh).not.toContain('ui-attn-dot');
    expect(reviewOnlyCapsuleZh).toContain('条待查看结论');

    const bothCapsuleEn = renderToStaticMarkup(
      createElement(I18nProvider, { locale: 'en-US' },
        createElement(TooltipProvider, null,
          createElement(DecisionInboxCapsule, {
            activeCount: 1,
            reviewCount: 3,
            readyCount: 0,
            sending: false,
            onOpen: vi.fn(),
            onSend: vi.fn()
          })
        )
      )
    );
    expect(bothCapsuleEn).toContain('data-capsule-kind="decisions"');
    expect(bothCapsuleEn).toContain('ui-attn-dot');
    expect(bothCapsuleEn).toContain('3 to review');

    // 移动端 TabBar：无待拍板但有待查看时仅显示柔和圆点，绝不显示琥珀数字角标
    const mobileReviewOnly = renderToStaticMarkup(
      createElement(I18nProvider, { locale: 'zh-CN' },
        createElement(MobileTabBar, {
          activeTab: 'chat',
          mainBusy: false,
          workNeedsUser: false,
          pendingDecisionCount: 0,
          pendingReviewCount: 4,
          onSelectTab: vi.fn()
        })
      )
    );
    expect(mobileReviewOnly).toContain('data-testid="mobile-tab-inbox-review-dot"');
    expect(mobileReviewOnly).not.toContain('data-testid="mobile-tab-inbox-badge"');

    // 移动端 TabBar：有待拍板时保留唯一琥珀数字角标（不混入待查看计数）
    const mobileWithDecisions = renderToStaticMarkup(
      createElement(I18nProvider, { locale: 'en-US' },
        createElement(MobileTabBar, {
          activeTab: 'chat',
          mainBusy: false,
          workNeedsUser: false,
          pendingDecisionCount: 2,
          pendingReviewCount: 5,
          onSelectTab: vi.fn()
        })
      )
    );
    expect(mobileWithDecisions).toContain('data-testid="mobile-tab-inbox-badge"');
    expect(mobileWithDecisions).toContain('>2<');
    expect(mobileWithDecisions).not.toContain('data-testid="mobile-tab-inbox-review-dot"');
  });

  it('Desktop 与 Mobile 双分段「待查看」视图中英双语渲染完整，呈现具体作用域且无虚拟默认项', () => {
    const controller = {
      query: { isFetching: false },
      snapshot: {
        sessionId: 'ses_main',
        currentTurn: 4,
        staleAfterTurns: 6,
        active: [],
        possiblyStale: [],
        invalidated: [],
        reviewItems: sampleReviews,
        recentlyReviewed: sampleRecent
      },
      active: [],
      stale: [],
      reviewItems: sampleReviews,
      recentlyReviewed: sampleRecent,
      drafts: {},
      setDraft: vi.fn(),
      ready: [],
      batch: { isPending: false, mutate: vi.fn(), mutateAsync: vi.fn() },
      batchProgress: null,
      failedCardErrors: {},
      clearCardError: vi.fn(),
      dismiss: { mutate: vi.fn() },
      restore: { mutate: vi.fn() },
      markReviewOpened: { mutate: vi.fn() },
      ackReviews: { isPending: false, mutate: vi.fn() },
      restoreReviews: { mutate: vi.fn() },
      refresh: vi.fn()
    } as unknown as DecisionInboxController;

    const desktopZh = renderToStaticMarkup(
      createElement(I18nProvider, { locale: 'zh-CN' },
        createElement(TooltipProvider, null,
          createElement(DecisionInboxPanel, {
            mode: 'docked',
            inbox: controller,
            currentSessionId: 'ses_main',
            activeTab: 'reviews',
            onFocusKeyChange: vi.fn(),
            onClose: vi.fn(),
            onLocate: vi.fn(),
            onSkip: vi.fn(),
            onSkipAll: vi.fn(),
            onSendOne: vi.fn(),
            onSendBatch: vi.fn(),
            onLocateReview: vi.fn(),
            onAckReviews: vi.fn(),
            onRestoreReview: vi.fn()
          })
        )
      )
    );
    expect(desktopZh).toContain('data-inbox-tab="reviews"');
    expect(desktopZh).toContain('data-testid="inbox-review-scope-all"');
    expect(desktopZh).toContain('data-testid="inbox-review-scope-current"');
    expect(desktopZh).toContain('全部会话');
    expect(desktopZh).toContain('当前会话');
    expect(desktopZh).not.toContain('跟随默认');
    expect(desktopZh).toContain('架构方案对比结论');
    expect(desktopZh).toContain('虚拟滚动压测指标');
    expect(desktopZh).toContain('已打开');
    expect(desktopZh).toContain('直达轮次');
    expect(desktopZh).toContain('全部已查收');
    expect(desktopZh).toContain('最近已查收');

    const desktopEn = renderToStaticMarkup(
      createElement(I18nProvider, { locale: 'en-US' },
        createElement(TooltipProvider, null,
          createElement(DecisionInboxPanel, {
            mode: 'docked',
            inbox: controller,
            currentSessionId: 'ses_main',
            activeTab: 'reviews',
            onFocusKeyChange: vi.fn(),
            onClose: vi.fn(),
            onLocate: vi.fn(),
            onSkip: vi.fn(),
            onSkipAll: vi.fn(),
            onSendOne: vi.fn(),
            onSendBatch: vi.fn(),
            onLocateReview: vi.fn(),
            onAckReviews: vi.fn(),
            onRestoreReview: vi.fn()
          })
        )
      )
    );
    expect(desktopEn).toContain('To review');
    expect(desktopEn).toContain('All sessions');
    expect(desktopEn).toContain('This session');
    expect(desktopEn).toContain('Go to turn');
    expect(desktopEn).toContain('Mark all reviewed');
    expect(desktopEn).toContain('Recently reviewed');

    const mobileEn = renderToStaticMarkup(
      createElement(I18nProvider, { locale: 'en-US' },
        createElement(MobileDecisionsPage, {
          sessionId: 'ses_main',
          inbox: controller,
          activeTab: 'reviews',
          recentAnswered: [],
          onGoChat: vi.fn(),
          onLocateCard: vi.fn(),
          onSkipCard: vi.fn(),
          onSkipAllCards: vi.fn(),
          onSendBatch: vi.fn(),
          onDirectApplySteward: vi.fn(),
          onLocateReview: vi.fn(),
          onAckReviews: vi.fn(),
          onRestoreReview: vi.fn()
        })
      )
    );
    expect(mobileEn).toContain('data-inbox-tab="reviews"');
    expect(mobileEn).toContain('data-testid="mobile-inbox-review-card"');
    expect(mobileEn).toContain('Go to turn');
    expect(mobileEn).toContain('Mark all reviewed');
  });

  it('待查看结论乐观查收 / 全部已查收 / 恢复与防回弹守卫：5 条可干净清零且去重无残留', () => {
    const fiveItems: InboxReviewItem[] = Array.from({ length: 5 }, (_, index) => {
      const turn = 71 - index;
      return {
        sessionId: 'ses_main',
        sessionTitle: '小A同学',
        taskId: `task_${turn}`,
        turnId: `turn-task_${turn}`,
        turnIndex: turn,
        title: `结论 #${turn}`,
        excerpt: `第 ${turn} 轮摘要`,
        signal: 'structured_report',
        state: index === 2 ? 'opened' : 'pending',
        createdAt: `2026-12-27T08:${String(20 - index).padStart(2, '0')}:00.000Z`,
        ...(index === 2 ? { openedAt: '2026-12-27T08:19:07.000Z' } : {})
      };
    });
    const baseSnapshot: DecisionInboxSnapshot = {
      sessionId: 'ses_main',
      currentTurn: 71,
      staleAfterTurns: 6,
      active: [],
      possiblyStale: [],
      invalidated: [],
      reviewItems: fiveItems,
      recentlyReviewed: []
    };

    // 单条已查收：5 -> 4
    const afterOne = applyReviewsAckOptimistic(baseSnapshot, [fiveItems[0]!], '2026-12-27T08:25:00.000Z');
    expect(afterOne.reviewItems?.map(i => i.taskId)).toEqual(['task_70', 'task_69', 'task_68', 'task_67']);
    expect(afterOne.recentlyReviewed?.map(i => i.taskId)).toEqual(['task_71']);

    // 标记打开：仅切换 opened 不移除
    const afterOpen = applyReviewOpenedOptimistic(afterOne, fiveItems[1]!, '2026-12-27T08:25:10.000Z');
    expect(afterOpen.reviewItems?.find(i => i.taskId === 'task_70')?.state).toBe('opened');
    expect(afterOpen.reviewItems).toHaveLength(4);

    // 全部已查收剩余 4 条：4 -> 0
    const afterAll = applyReviewsAckOptimistic(afterOpen, afterOpen.reviewItems!, '2026-12-27T08:25:20.000Z');
    expect(afterAll.reviewItems).toEqual([]);
    expect(afterAll.recentlyReviewed?.map(i => i.taskId)).toEqual(['task_70', 'task_69', 'task_68', 'task_67', 'task_71']);

    // 恢复此前 opened 的项：回到待查看且保留 opened 态
    const openedReviewed = afterAll.recentlyReviewed!.find(i => i.taskId === 'task_69')!;
    const afterRestore = applyReviewsRestoreOptimistic(afterAll, [openedReviewed]);
    expect(afterRestore.reviewItems?.map(i => `${i.taskId}:${i.state}`)).toEqual(['task_69:opened']);
    expect(afterRestore.recentlyReviewed?.some(i => i.taskId === 'task_69')).toBe(false);

    // 引用去重与空白清洗
    expect(deduplicateReviewRefs([
      { sessionId: ' ses_main ', taskId: ' task_71 ' },
      { sessionId: 'ses_main', taskId: 'task_71' },
      { sessionId: '', taskId: 'task_bad' },
      { sessionId: 'ses_main', taskId: 'task_70' }
    ])).toEqual([
      { sessionId: 'ses_main', taskId: 'task_71' },
      { sessionId: 'ses_main', taskId: 'task_70' }
    ]);

    // Hook 静态守卫：查收/恢复前必须先取消在途轮询防旧快照覆写，并在失败时回滚
    const hookSrc = readFileSync(resolve(testDir, './useDecisionInbox.ts'), 'utf8');
    expect(hookSrc).toContain('reviewMutationsInFlightRef');
    expect(hookSrc).toContain('applyReviewsAckOptimistic');
    expect(hookSrc).toContain('applyReviewsRestoreOptimistic');
    expect(hookSrc).toContain('deduplicateReviewRefs');
    expect(hookSrc.match(/await qc\.cancelQueries\(\{ queryKey: \['decision-inbox'\] \}\)/g)?.length).toBeGreaterThanOrEqual(3);
  });
});
