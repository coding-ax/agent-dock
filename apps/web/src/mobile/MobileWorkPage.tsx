import { memo, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Archive, AtSign, ChevronDown, ChevronRight, Columns3, CornerUpLeft, GitBranch, ListFilter, RotateCcw, X } from 'lucide-react';
import type { NodeDescriptor, StewardActionProposal, StewardApplyProposalInput, WorkstreamView } from '@agent-dock/agent-dock-shared';
import { api, type HydratedBoardColumn } from '../api';
import { formatLocalizedRelativeTime, useBi, useLocale } from '../i18n';
import { localizeBoardColumnName } from '../board/board-utils';
import {
  boardListQueryKey,
  boardQueryKey,
  mergeFederatedBoards,
  NODES_BOARDS_QUERY_KEY,
  resolveBoardNodeScope
} from '../board/board-federation';
import { hasRemoteNodes, isRemoteNodeId, LOCAL_NODE_ID, registerSessionNode } from '../nodes/node-routing';
import { useHubStore } from '../copilot-hub/hub-store';
import { StewardProposalCard } from '../copilot-hub/StewardProposalCard';
import type { WorkstreamsController } from '../copilot-hub/useWorkstreams';
import {
  ballTone,
  countWorkstreams,
  formatCompactTokens,
  groupOf,
  groupWorkstreams,
  resolveWorkstreamGroupMeta,
  stewardRuntimeSummary,
  toggleWorkstreamFilter,
  unmergedOf,
  workstreamRemoteNodes,
  type WorkstreamFilter,
  type WorkstreamGroupKey
} from '../copilot-hub/workstream-model';
import { useMobileSheetStore } from './sheet-store';
import { SwipeRow } from './SwipeRow';

/**
 * Mobile Work Tab (`事项`):
 * - iOS Large Header + Steward Status Capsule (pushes MobileStewardPage)
 * - `[事项 | 执行看板]` Segmented control
 * - Filter chips + Live Steward Shimmer Strip (opens live ACP Trace Sheet)
 * - Ball-grouped single-column workstream rows (>=64px) with left-swipe `@追问` / `完结…`
 * - Horizontal `scroll-snap` paginated Execution Board lanes (showing 12px peek of next lane)
 */
export const MobileWorkPage = memo(function MobileWorkPage({
  hub,
  nodes,
  nodeFilter = 'all',
  onNodeFilterChange,
  onOpenSteward,
  onOpenStewardTrace,
  onOpenWorkstream,
  onAskWorkstream,
  onGoInbox,
  onOpenSession,
  onToast
}: {
  hub: WorkstreamsController;
  nodes?: NodeDescriptor[];
  nodeFilter?: string;
  onNodeFilterChange?(next: string): void;
  onOpenSteward(): void;
  onOpenStewardTrace(): void;
  onOpenWorkstream(ws: WorkstreamView): void;
  onAskWorkstream(ws: WorkstreamView): void;
  onGoInbox(): void;
  onOpenSession(sessionId: string): void;
  onToast(text: string, undo?: () => void): void;
}) {
  const L = useBi();
  const locale = useLocale();
  const boardView = useHubStore(state => state.boardView);
  const setBoardView = useHubStore(state => state.setBoardView);

  const [filter, setFilter] = useState<WorkstreamFilter>('all');
  const [doneOpen, setDoneOpen] = useState(false);
  const [laneIdx, setLaneIdx] = useState(0);
  const lanesRef = useRef<HTMLDivElement>(null);

  const snapshot = hub.snapshot;
  const steward = snapshot?.steward;
  const list = useMemo(() => snapshot?.workstreams ?? [], [snapshot]);
  const pendingProposals = useMemo(
    () => (snapshot?.proposals ?? []).filter(item => item.status === 'pending'),
    [snapshot?.proposals]
  );
  const counts = useMemo(() => countWorkstreams(list), [list]);
  const groups = useMemo(() => groupWorkstreams(list, filter), [list, filter]);
  const todayTokens = steward?.usage.todayTotalTokens ?? 0;
  const stewardSummary = steward ? stewardRuntimeSummary(steward, L) : undefined;

  const handleApplyProposal = (proposal: StewardActionProposal, input: StewardApplyProposalInput) => {
    hub.applyProposal.mutate({ id: proposal.id, ...input }, {
      onSuccess: next => {
        const applied = next.applied;
        const closedCount = applied?.closedWorkstreamIds.length ?? 0;
        const logId = applied?.auditLogId;
        onToast(
          closedCount > 0 ? L(`已按确认完结 ${closedCount} 个事项`, `Closed ${closedCount} workstream(s)`) : L('已按确认执行建议', 'Proposal applied'),
          logId ? () => hub.toggleLog.mutate(logId) : undefined
        );
      },
      onError: error => onToast(error instanceof Error ? error.message : String(error))
    });
  };

  const handleDismissProposal = (proposal: StewardActionProposal) => {
    hub.dismissProposal.mutate({ id: proposal.id }, {
      onSuccess: () => onToast(L('已暂不执行建议', 'Proposal dismissed'))
    });
  };

  const handleReopenWorkstream = (ws: WorkstreamView) => {
    hub.reopen.mutate(ws.id, {
      onSuccess: () => onToast(
        L(`已撤回「${ws.title}」的完结状态`, `Reopened "${ws.title}"`),
        () => hub.close.mutate({ id: ws.id, force: true })
      ),
      onError: error => onToast(error instanceof Error ? error.message : String(error))
    });
  };

  const openReworkSheet = (ws: WorkstreamView) => {
    const ReworkSheetBody = () => {
      const [reason, setReason] = useState('');
      const presets = [
        L('请重新核查并补充验证证据', 'Recheck and add evidence'),
        L('边缘场景未覆盖，请再完善', 'Cover remaining edge cases'),
        L('交互细节不够顺手，再打磨一轮', 'Polish UX details')
      ];
      const submit = () => {
        const clean = reason.trim();
        if (!clean || hub.rework.isPending) return;
        hub.rework.mutate({ id: ws.id, reason: clean }, {
          onSuccess: () => {
            useMobileSheetStore.getState().closeSheet();
            onToast(L(`已打回「${ws.title}」重看，回到 AI 推进中`, `Sent "${ws.title}" back for rework`));
          },
          onError: error => onToast(error instanceof Error ? error.message : String(error))
        });
      };
      return (
        <div data-testid="mobile-rework-sheet-body" className="space-y-3 pb-2">
          <div className="text-[13.5px] text-zinc-500">
            {ws.tasks.length > 0
              ? L(`将把返工意见派回「${ws.title}」关联侧边便签重跑。`, `Resumes linked side task of "${ws.title}" with your feedback.`)
              : ws.sessions.length > 0
                ? L(`将把返工意见派回「${ws.title}」关联普通会话重查。`, `Dispatches your feedback to "${ws.title}"'s linked session.`)
                : L(`将重新打开「${ws.title}」并记录返工意见。`, `Reopens "${ws.title}" with your rework note.`)}
          </div>
          <div className="flex flex-wrap gap-1.5">
            {presets.map(preset => (
              <button
                key={preset}
                type="button"
                onClick={() => setReason(preset)}
                className="rounded-full border border-zinc-200 px-3 py-1 text-[12.5px] text-zinc-600 active:bg-zinc-100"
              >
                {preset}
              </button>
            ))}
          </div>
          <textarea
            data-testid="mobile-rework-input"
            data-mobile-keyboard-trigger=""
            rows={3}
            value={reason}
            onChange={event => setReason(event.target.value)}
            placeholder={L('写明需要打回重看或补充修改的原因…', 'Describe what needs to be rechecked or fixed…')}
            className="block w-full resize-none rounded-xl border border-zinc-200 bg-zinc-50/70 px-3 py-2.5 text-[16px] leading-[1.5] text-zinc-900 outline-none placeholder:text-zinc-400 focus:border-zinc-500"
          />
          <div className="flex gap-2.5 pt-1">
            <button
              type="button"
              onClick={() => useMobileSheetStore.getState().closeSheet()}
              className="h-[46px] flex-1 rounded-2xl bg-zinc-100 text-[15px] font-semibold text-zinc-800"
            >
              {L('取消', 'Cancel')}
            </button>
            <button
              type="button"
              data-testid="mobile-rework-submit"
              disabled={!reason.trim() || hub.rework.isPending}
              onClick={submit}
              className="h-[46px] flex-1 rounded-2xl bg-accent text-[15px] font-semibold text-accent-fg disabled:opacity-45"
            >
              {hub.rework.isPending ? L('派发中…', 'Sending…') : L('提交打回重看', 'Send for rework')}
            </button>
          </div>
        </div>
      );
    };
    useMobileSheetStore.getState().openSheet({
      id: `rework-${ws.id}`,
      title: L('打回重看', 'Send for rework'),
      testId: 'mobile-rework-sheet',
      content: <ReworkSheetBody/>
    });
  };

  const hasRemote = useMemo(() => hasRemoteNodes(nodes), [nodes]);
  const boardNodeScope = useMemo(
    () => resolveBoardNodeScope({ hasRemote, nodeFilter, nodes }),
    [hasRemote, nodeFilter, nodes]
  );
  const isAllBoardMode = boardNodeScope.mode === 'all';
  const effectiveBoardNodeId = boardNodeScope.effectiveNodeId;

  // Lazy-fetch real board lanes only when user switches to 执行看板!
  const boardsQuery = useQuery({
    queryKey: boardListQueryKey(effectiveBoardNodeId),
    queryFn: () => api.boards(false, effectiveBoardNodeId),
    enabled: boardView === 'lanes' && !isAllBoardMode && !boardNodeScope.isOffline,
    staleTime: 10_000,
    retry: boardNodeScope.mode === 'remote' ? false : undefined
  });
  const activeBoardId = boardsQuery.data?.defaultBoardId ?? boardsQuery.data?.boards[0]?.id;
  const hydratedBoardQuery = useQuery({
    queryKey: boardQueryKey(activeBoardId ?? 'default', effectiveBoardNodeId),
    queryFn: () => api.board(activeBoardId!, effectiveBoardNodeId),
    enabled: boardView === 'lanes' && !isAllBoardMode && !boardNodeScope.isOffline && Boolean(activeBoardId),
    staleTime: 6_000,
    retry: boardNodeScope.mode === 'remote' ? false : undefined
  });
  const aggregatedBoardsQuery = useQuery({
    queryKey: NODES_BOARDS_QUERY_KEY,
    queryFn: () => api.nodesBoards({ hydrated: true }),
    enabled: boardView === 'lanes' && isAllBoardMode,
    staleTime: 6_000,
    retry: false
  });
  const mergedFederated = useMemo(
    () => (isAllBoardMode ? mergeFederatedBoards(aggregatedBoardsQuery.data) : undefined),
    [isAllBoardMode, aggregatedBoardsQuery.data]
  );
  const columns: HydratedBoardColumn[] = isAllBoardMode
    ? (mergedFederated?.columns ?? [])
    : (hydratedBoardQuery.data?.columns ?? []);

  const groupTitle = (key: WorkstreamGroupKey) => (
    key === 'mine'
      ? L('轮到你', 'Your turn')
      : key === 'ai'
        ? L('AI 推进中', 'AI working')
        : key === 'ready'
          ? L('可以收尾', 'Ready to close')
          : L('已完结', 'Done')
  );

  const filterChips: Array<{ key: WorkstreamFilter; label: string; count: number; amber?: boolean }> = [
    { key: 'all', label: L('进行中', 'Open'), count: counts.open },
    { key: 'mine', label: L('轮到你', 'Your turn'), count: counts.mine, amber: true },
    { key: 'unmerged', label: L('未合入', 'Unmerged'), count: counts.unmerged },
    { key: 'ready', label: L('可收尾', 'Ready'), count: counts.ready },
    { key: 'done', label: L('已完结', 'Done'), count: counts.done }
  ];

  const scrollToLane = (index: number) => {
    setLaneIdx(index);
    const el = lanesRef.current?.children[index] as HTMLElement | undefined;
    el?.scrollIntoView({ inline: 'start', behavior: 'smooth', block: 'nearest' });
  };

  return (
    <section data-testid="mobile-work-page" className="flex h-full min-h-0 flex-col bg-canvas text-zinc-900">
      <header className="ui-phone-large-head shrink-0 bg-canvas px-4 pb-1">
        <div className="flex h-11 items-center gap-2">
          <h1 className="m-0 flex-1 text-[30px] font-bold tracking-[-0.02em] text-zinc-900">
            {L('工作台', 'Workspace')}
          </h1>
          <button
            type="button"
            data-testid="mobile-steward-pill"
            onClick={onOpenSteward}
            className="inline-flex h-9 shrink-0 items-center gap-2 rounded-xl border border-zinc-200 px-3 text-[13.5px] font-medium text-zinc-800 active:bg-zinc-100"
          >
            <i
              aria-hidden="true"
              className={`h-[7px] w-[7px] shrink-0 rounded-full ${
                !steward?.enabled
                  ? 'border-[1.5px] border-zinc-400 bg-transparent'
                  : steward.syncing
                    ? 'ui-hub-breathe ui-attn-dot'
                    : 'bg-zinc-800'
              }`}
            />
            <span>
              {!steward?.enabled
                ? L('管家 · 未开启', 'Steward · Off')
                : steward.syncing
                  ? L('管家 梳理中', 'Steward Syncing')
                  : L('管家', 'Steward')}
            </span>
          </button>
        </div>

        <div
          role="tablist"
          aria-label={L('事项总览与实时看板切换', 'Workstreams and live board switcher')}
          className="mt-1.5 flex h-9 rounded-xl bg-zinc-100 p-0.5"
        >
          <button
            type="button"
            role="tab"
            aria-selected={boardView === 'workstreams'}
            data-testid="mobile-work-seg-list"
            onClick={() => setBoardView('workstreams')}
            className={`flex-1 rounded-[9px] text-[14px] font-medium transition-colors ${
              boardView === 'workstreams'
                ? 'bg-canvas text-zinc-900 shadow-sm'
                : 'text-zinc-500'
            }`}
          >
            {L('事项总览', 'Workstreams')}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={boardView === 'lanes'}
            data-testid="mobile-work-seg-lanes"
            onClick={() => setBoardView('lanes')}
            className={`flex-1 rounded-[9px] text-[14px] font-medium transition-colors ${
              boardView === 'lanes'
                ? 'bg-canvas text-zinc-900 shadow-sm'
                : 'text-zinc-500'
            }`}
          >
            {L('实时看板', 'Live Board')}
          </button>
        </div>
      </header>

      {boardView === 'workstreams' ? (
        <div className="flex min-h-0 flex-1 flex-col">
          <div
            role="toolbar"
            aria-label={L('按状态筛选事项', 'Filter workstreams by status')}
            data-testid="mobile-work-filter-bar"
            className="flex shrink-0 flex-wrap items-center gap-1.5 px-4 pb-2 pt-2.5"
          >
            <ListFilter size={13} aria-hidden="true" className="mr-0.5 shrink-0 text-zinc-400"/>
            {filterChips.map(chip => {
              const active = filter === chip.key;
              const hasAttn = Boolean(chip.amber && chip.count > 0);
              return (
                <button
                  key={chip.key}
                  type="button"
                  data-testid={`mobile-work-filter-${chip.key}`}
                  data-active={active ? 'true' : 'false'}
                  aria-pressed={active}
                  onClick={() => setFilter(cur => toggleWorkstreamFilter(cur, chip.key))}
                  className={`inline-flex h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border px-3 text-[13px] font-medium ${
                    active
                      ? 'ui-ws-pill-active border-transparent bg-accent text-accent-fg'
                      : hasAttn
                        ? 'ui-ws-pill-attn'
                        : chip.count === 0
                          ? 'border-zinc-200 bg-transparent text-zinc-400'
                          : 'border-zinc-300/80 bg-zinc-50/80 text-zinc-700'
                  }`}
                >
                  {hasAttn && <i aria-hidden="true" className="ui-ws-pill-dot-attn h-1.5 w-1.5 shrink-0 rounded-full"/>}
                  <span>{chip.label}</span>
                  <span
                    className={`font-semibold tabular-nums ${
                      active
                        ? 'text-current'
                        : hasAttn
                          ? 'ui-attn-text'
                          : chip.count === 0
                            ? 'text-current'
                            : 'text-zinc-900'
                    }`}
                  >
                    {chip.count}
                  </span>
                </button>
              );
            })}
            {filter !== 'all' && (
              <button
                type="button"
                data-testid="mobile-work-filter-clear"
                onClick={() => setFilter('all')}
                className="inline-flex h-8 shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-2.5 text-[12.5px] font-medium text-zinc-500 active:bg-zinc-100 active:text-zinc-900"
              >
                <X size={12}/>{L('清除', 'Clear')}
              </button>
            )}
          </div>

          {steward?.syncing && (
            <button
              type="button"
              data-testid="mobile-steward-live-strip"
              onClick={onOpenStewardTrace}
              className="mx-4 mt-1.5 flex h-10 shrink-0 items-center gap-2 rounded-xl bg-zinc-100 px-3 text-left text-[13px] text-zinc-700 active:bg-zinc-200"
            >
              <i aria-hidden="true" className="ui-hub-breathe h-2 w-2 shrink-0 rounded-full bg-zinc-500"/>
              <span className="ui-hub-shimmer min-w-0 flex-1 truncate font-medium">
                {L('管家梳理中', 'Steward syncing')}
                {stewardSummary ? ` · ${stewardSummary.agentLabel}${stewardSummary.modelLabel ? ` · ${stewardSummary.modelLabel}` : ''}` : ''}
              </span>
              {todayTokens > 0 && (
                <span className="shrink-0 tabular-nums text-zinc-400">{formatCompactTokens(todayTokens)} tok</span>
              )}
              <span className="inline-flex shrink-0 items-center gap-0.5 text-zinc-500">
                Trace
                <ChevronRight size={14}/>
              </span>
            </button>
          )}

          <div
            className="min-h-0 flex-1 overflow-y-auto overscroll-contain"
            style={{ paddingBottom: 'calc(var(--m-tab) + var(--m-sab) + 16px)' }}
          >
            {pendingProposals.length > 0 && (
              <div data-testid="mobile-work-pending-proposals" className="space-y-2.5 px-4 pt-3">
                <div className="flex items-center justify-between text-[12.5px] font-medium text-zinc-500">
                  <span>{L(`管家待确认提案 · ${pendingProposals.length}`, `Steward pending · ${pendingProposals.length}`)}</span>
                  <button type="button" onClick={onGoInbox} className="text-zinc-600 active:text-zinc-900">
                    {L('去待拍板', 'Open inbox')}
                  </button>
                </div>
                {pendingProposals.map(proposal => (
                  <StewardProposalCard
                    key={proposal.id}
                    proposal={proposal}
                    busy={hub.applyProposal.isPending && hub.applyProposal.variables?.id === proposal.id}
                    mobileHold
                    onApply={handleApplyProposal}
                    onDismiss={handleDismissProposal}
                  />
                ))}
              </div>
            )}
            {list.length === 0 ? (
              <div data-testid="mobile-work-empty" className="px-6 py-16 text-center">
                <p className="text-[15.5px] font-medium text-zinc-800">
                  {steward?.enabled ? L('还没有事项', 'No workstreams yet') : L('看板管家当前默认关闭', 'Board steward is off by default')}
                </p>
                <p className="mt-1.5 text-[13.5px] leading-[1.55] text-zinc-400">
                  {L(
                    '实时看板可直接查看全部便签与会话（0 Token）；开启管家后会自动跨会话与分支汇总事项。',
                    'View all sticky notes & sessions in Live Board (0 tokens), or enable Steward to summarize cross-session workstreams.'
                  )}
                </p>
                <div className="mt-4 flex flex-wrap justify-center gap-2">
                  {!steward?.enabled && (
                    <button
                      type="button"
                      onClick={onOpenSteward}
                      className="inline-flex h-10 items-center gap-1.5 rounded-xl bg-accent px-4 text-[14px] font-medium text-accent-fg active:opacity-85"
                    >
                      {L('开启看板管家…', 'Enable steward…')}
                    </button>
                  )}
                  <button
                    type="button"
                    data-testid="mobile-work-goto-lanes"
                    onClick={() => setBoardView('lanes')}
                    className="inline-flex h-10 items-center gap-1.5 rounded-xl border border-zinc-200 bg-canvas px-4 text-[14px] font-medium text-zinc-700 active:bg-zinc-100"
                  >
                    <Columns3 size={15}/>
                    <span>{L('查看实时看板', 'View Live Board')}</span>
                  </button>
                </div>
              </div>
            ) : groups.length === 0 ? (
              <p data-testid="mobile-work-filter-empty" className="px-4 py-10 text-center text-[13.5px] text-zinc-400">
                {L('没有符合这个筛选的事项。', 'Nothing matches this filter.')}
              </p>
            ) : (
              groups.map((group, groupIndex) => {
                const boundaryClass = groupIndex > 0 ? 'mt-3 border-t border-zinc-200/80 pt-1' : '';
                if (group.key === 'done') {
                  if (filter !== 'all' && filter !== 'done') return null;
                  const showDoneItems = filter === 'done' || doneOpen;
                  return (
                    <div key="done" data-testid="mobile-work-done-group" className={filter === 'done' ? 'mt-1' : boundaryClass || 'mt-2'}>
                      {filter !== 'done' ? (
                        <button
                          type="button"
                          data-testid="mobile-work-done-toggle"
                          aria-expanded={doneOpen}
                          onClick={() => setDoneOpen(v => !v)}
                          className="flex min-h-[44px] w-full items-center gap-2 px-4 text-left text-[13px] font-semibold text-zinc-400 active:bg-zinc-100"
                        >
                          {doneOpen ? <ChevronDown size={14} className="shrink-0"/> : <ChevronRight size={14} className="shrink-0"/>}
                          <span>{groupTitle('done')}</span>
                          <span className="inline-flex h-[18px] min-w-[18px] shrink-0 items-center justify-center rounded-full bg-zinc-100/80 px-1.5 text-[11px] font-medium tabular-nums leading-none text-zinc-400">
                            {group.items.length}
                          </span>
                        </button>
                      ) : (
                        <div className="flex items-center gap-2 px-4 pb-1.5 pt-3 text-[13px] font-semibold text-zinc-500">
                          <i aria-hidden="true" className="ui-ws-dot-done h-[7px] w-[7px] shrink-0 rounded-full"/>
                          <span>{groupTitle('done')}</span>
                          <span className="inline-flex h-[18px] min-w-[18px] shrink-0 items-center justify-center rounded-full bg-zinc-100/80 px-1.5 text-[11px] font-medium tabular-nums leading-none text-zinc-400">
                            {group.items.length}
                          </span>
                        </div>
                      )}
                      {showDoneItems && group.items.map(ws => (
                        <div
                          key={ws.id}
                          data-testid={`mobile-work-done-row-${ws.id}`}
                          className="flex min-h-[60px] w-full items-center gap-2.5 border-t border-zinc-200/70 px-4 py-2.5"
                        >
                          <button
                            type="button"
                            onClick={() => onOpenWorkstream(ws)}
                            className="flex min-w-0 flex-1 items-center gap-2.5 text-left active:opacity-75"
                          >
                            <i aria-hidden="true" className="h-1.5 w-1.5 shrink-0 rounded-full bg-zinc-400"/>
                            <span className="min-w-0 flex-1">
                              <span className="block truncate text-[15px] font-medium text-zinc-800">{ws.title}</span>
                              <span className="block text-[12px] tabular-nums text-zinc-400">
                                {L(`完结于 ${formatLocalizedRelativeTime(ws.closedAt ?? ws.updatedAt, Date.now(), locale)}`, `Closed ${formatLocalizedRelativeTime(ws.closedAt ?? ws.updatedAt, Date.now(), locale)}`)}
                              </span>
                            </span>
                          </button>
                          <button
                            type="button"
                            data-testid={`mobile-work-rework-${ws.id}`}
                            onClick={() => openReworkSheet(ws)}
                            className="inline-flex h-8 shrink-0 items-center gap-1 rounded-lg border border-zinc-200 px-2.5 text-[12.5px] font-medium text-zinc-700 active:bg-zinc-100"
                          >
                            <CornerUpLeft size={12}/>
                            <span>{L('打回', 'Rework')}</span>
                          </button>
                          <button
                            type="button"
                            data-testid={`mobile-work-reopen-${ws.id}`}
                            disabled={hub.reopen.isPending}
                            onClick={() => handleReopenWorkstream(ws)}
                            className="inline-flex h-8 shrink-0 items-center gap-1 rounded-lg border border-zinc-300 px-2.5 text-[12.5px] font-medium text-zinc-900 active:bg-zinc-100 disabled:opacity-45"
                          >
                            <RotateCcw size={12}/>
                            <span>{L('撤回', 'Reopen')}</span>
                          </button>
                        </div>
                      ))}
                    </div>
                  );
                }

                const { blockedCount, allBlocked } = resolveWorkstreamGroupMeta(group.key, group.items);
                return (
                  <div key={group.key} data-testid={`mobile-work-group-${group.key}`} className={boundaryClass}>
                    <div className="flex flex-wrap items-center gap-2 px-4 pb-1.5 pt-3.5 text-[13px] font-semibold">
                      <i
                        aria-hidden="true"
                        className={`h-2 w-2 shrink-0 rounded-full ${
                          group.key === 'mine'
                            ? (allBlocked ? 'ui-ws-dot-danger' : 'ui-ws-dot-attn')
                            : group.key === 'ai'
                              ? 'ui-ws-group-dot-ai'
                              : 'ui-ws-dot-ready'
                        }`}
                      />
                      <span
                        className={
                          group.key === 'mine'
                            ? (allBlocked ? 'ui-danger-text' : 'ui-attn-text')
                            : 'text-zinc-700'
                        }
                      >
                        {groupTitle(group.key)}
                      </span>
                      <span
                        className={`inline-flex h-[18px] min-w-[18px] shrink-0 items-center justify-center rounded-full px-1.5 text-[11px] font-semibold tabular-nums leading-none ${
                          group.key === 'mine'
                            ? (allBlocked ? 'ui-danger-soft ui-danger-text' : 'ui-attn-soft ui-attn-text')
                            : group.key === 'ai'
                              ? 'bg-zinc-100 text-zinc-600'
                              : 'border border-zinc-300 bg-transparent text-zinc-600'
                        }`}
                      >
                        {group.items.length}
                      </span>
                      {group.key === 'mine' && blockedCount > 0 && !allBlocked && (
                        <span className="ui-danger-soft ui-danger-text inline-flex items-center gap-1 rounded-full px-1.5 py-[2px] text-[11px] font-medium tabular-nums leading-none">
                          <i aria-hidden="true" className="ui-ws-dot-danger h-1.5 w-1.5 shrink-0 rounded-full"/>
                          {L(`${blockedCount} 项阻塞`, `${blockedCount} blocked`)}
                        </span>
                      )}
                    </div>
                    {group.items.map(ws => (
                      <MobileWorkstreamRow
                        key={ws.id}
                        workstream={ws}
                        locale={locale}
                        onOpen={() => onOpenWorkstream(ws)}
                        onAsk={() => onAskWorkstream(ws)}
                        onRework={() => openReworkSheet(ws)}
                        onGoInbox={onGoInbox}
                      />
                    ))}
                  </div>
                );
              })
            )}
          </div>
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col">
          {hasRemote && nodes && onNodeFilterChange && (
            <div
              data-testid="mobile-board-node-filter"
              role="tablist"
              aria-label={L('按节点切换看板', 'Switch board by node')}
              className="no-scrollbar flex shrink-0 items-center gap-1.5 overflow-x-auto border-b border-zinc-200/80 px-4 py-2"
            >
              <button
                type="button"
                role="tab"
                aria-selected={boardNodeScope.scopeKey === 'all'}
                onClick={() => { setLaneIdx(0); onNodeFilterChange('all'); }}
                className={`inline-flex h-7 shrink-0 items-center whitespace-nowrap rounded-full px-3 text-[12.5px] font-medium ${
                  boardNodeScope.scopeKey === 'all'
                    ? 'bg-accent text-accent-fg'
                    : 'bg-zinc-100 text-zinc-600'
                }`}
              >
                {L('全部', 'All')}
              </button>
              {nodes.map(node => {
                const active = boardNodeScope.scopeKey === node.id;
                const dotClass = node.isLocal || node.status === 'online'
                  ? 'bg-emerald-500'
                  : node.status === 'connecting'
                    ? 'bg-amber-500'
                    : node.status === 'revoked'
                      ? 'bg-red-500'
                      : 'bg-zinc-400';
                return (
                  <button
                    key={node.id}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    onClick={() => { setLaneIdx(0); onNodeFilterChange(node.id); }}
                    className={`inline-flex h-7 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 text-[12.5px] font-medium ${
                      active
                        ? 'bg-accent text-accent-fg'
                        : 'bg-zinc-100 text-zinc-600'
                    }`}
                  >
                    <span aria-hidden="true" className={`h-1.5 w-1.5 shrink-0 rounded-full ${dotClass}`}/>
                    <span className="max-w-[104px] truncate">{node.isLocal ? L('本机', 'Local') : node.name}</span>
                  </button>
                );
              })}
            </div>
          )}
          {boardNodeScope.mode === 'remote' && boardNodeScope.isOffline ? (
            <div data-testid="mobile-board-remote-offline" className="flex flex-1 flex-col items-center justify-center gap-3 px-6 text-center">
              <p className="text-[14.5px] font-medium text-zinc-800">
                {L(`节点「${boardNodeScope.activeNode?.name ?? effectiveBoardNodeId}」当前离线`, `Node "${boardNodeScope.activeNode?.name ?? effectiveBoardNodeId}" is offline`)}
              </p>
              {onNodeFilterChange && (
                <button
                  type="button"
                  onClick={() => onNodeFilterChange(LOCAL_NODE_ID)}
                  className="inline-flex h-9 items-center rounded-xl bg-accent px-4 text-[13.5px] font-medium text-accent-fg"
                >
                  {L('切回本机看板', 'Switch to Local Board')}
                </button>
              )}
            </div>
          ) : columns.length === 0 ? (
            <div className="flex flex-1 items-center justify-center px-6 text-center text-[14px] text-zinc-400">
              {(isAllBoardMode ? aggregatedBoardsQuery.isLoading : (boardsQuery.isLoading || hydratedBoardQuery.isLoading))
                ? L('正在加载实时看板…', 'Loading live board…')
                : L('暂无看板列', 'No board columns yet')}
            </div>
          ) : (
            <>
              <div
                role="tablist"
                aria-label={L('看板列切换', 'Board lanes')}
                className="no-scrollbar flex shrink-0 gap-5 overflow-x-auto border-b border-zinc-200 px-4 pt-2"
              >
                {columns.map((col, idx) => {
                  const active = idx === laneIdx;
                  const label = localizeBoardColumnName(col.name, locale);
                  const isAmber = col.color === 'amber' || col.color === 'orange';
                  return (
                    <button
                      key={col.id}
                      type="button"
                      role="tab"
                      aria-selected={active}
                      onClick={() => scrollToLane(idx)}
                      className={`relative h-10 shrink-0 whitespace-nowrap text-[14px] font-medium ${
                        active ? 'text-zinc-900' : 'text-zinc-500'
                      }`}
                    >
                      <span>{label}</span>
                      <span className={`ml-1 tabular-nums ${isAmber && col.items.length > 0 ? 'ui-attn-text' : 'text-zinc-400'}`}>
                        {col.items.length}
                      </span>
                      {active && <span aria-hidden="true" className="absolute inset-x-0 bottom-0 h-[2px] rounded-full bg-zinc-900"/>}
                    </button>
                  );
                })}
              </div>
              <div
                ref={lanesRef}
                data-testid="mobile-lanes-pager"
                onScroll={event => {
                  const el = event.currentTarget;
                  const next = Math.round(el.scrollLeft / Math.max(1, el.clientWidth - 20));
                  if (next !== laneIdx && next >= 0 && next < columns.length) {
                    setLaneIdx(next);
                  }
                }}
                className="ui-phone-lanes min-h-0 flex-1"
                style={{ paddingBottom: 'calc(var(--m-tab) + var(--m-sab) + 12px)' }}
              >
                {columns.map(col => (
                  <div key={col.id} className="ui-phone-lane h-full overflow-y-auto overscroll-contain">
                    {col.items.length === 0 ? (
                      <div className="rounded-2xl border border-dashed border-zinc-200 px-4 py-10 text-center text-[13.5px] text-zinc-400">
                        {L('这一列暂时为空', 'No cards in this column')}
                      </div>
                    ) : (
                      col.items.map(item => {
                        const prov = isAllBoardMode ? mergedFederated?.provenanceByItemId.get(item.id) : undefined;
                        const itemNodeId = isAllBoardMode
                          ? (prov && !prov.isLocal ? prov.nodeId : undefined)
                          : effectiveBoardNodeId;
                        const itemNodeName = isAllBoardMode
                          ? (prov && !prov.isLocal ? prov.nodeName : undefined)
                          : (boardNodeScope.mode === 'remote' ? (boardNodeScope.activeNode?.name ?? effectiveBoardNodeId) : undefined);
                        return (
                        <button
                          key={item.id}
                          type="button"
                          onClick={() => {
                            if (item.live.sessionId) {
                              if (itemNodeId && isRemoteNodeId(itemNodeId)) {
                                registerSessionNode(item.live.sessionId, {
                                  nodeId: itemNodeId,
                                  nodeName: itemNodeName || itemNodeId,
                                  nodeStatus: 'online'
                                });
                              }
                              onOpenSession(item.live.sessionId);
                            }
                          }}
                          className="mb-2.5 block w-full rounded-2xl border border-zinc-200/90 bg-[rgb(var(--surface))] p-3.5 text-left active:bg-zinc-100/70"
                        >
                          <div className="flex items-center gap-2 text-[15px] font-semibold text-zinc-900">
                            {item.live.visualState === 'needs_user' && (
                              <i aria-hidden="true" className="ui-attn-dot h-2 w-2 shrink-0 rounded-full"/>
                            )}
                            <span className="min-w-0 flex-1 truncate">{item.live.title || item.id}</span>
                            {isAllBoardMode && itemNodeName && (
                              <span
                                data-testid="mobile-board-card-node-badge"
                                className="max-w-[88px] shrink-0 truncate rounded-md bg-zinc-100 px-1.5 py-0.5 text-[11px] font-medium text-zinc-600"
                              >
                                @{itemNodeName}
                              </span>
                            )}
                          </div>
                          {item.live.activity && (
                            <p className="mt-1 line-clamp-2 text-[13px] leading-[1.45] text-zinc-500">
                              {item.live.activity}
                            </p>
                          )}
                          <div className="mt-2 flex items-center gap-2 text-[12px] tabular-nums text-zinc-400">
                            <span className="rounded bg-zinc-100 px-1.5 py-0.5 text-[10.5px] font-medium text-zinc-500">
                              {item.entityKind === 'task'
                                ? (item.live.adopted ? L('已接管', 'Adopted') : L('便签', 'Note'))
                                : item.entityKind === 'session'
                                  ? L('会话', 'Session')
                                  : L('备忘卡', 'Memo')}
                            </span>
                            <span>{formatLocalizedRelativeTime(item.live.updatedAt ?? item.updatedAt, Date.now(), locale)}</span>
                            {item.live.visualState === 'needs_user' && (
                              <span
                                onClick={event => {
                                  event.stopPropagation();
                                  onGoInbox();
                                }}
                                className="ml-auto font-semibold text-zinc-800"
                              >
                                {L('去拍板 ›', 'Decide ›')}
                              </span>
                            )}
                          </div>
                        </button>
                        );
                      })
                    )}
                  </div>
                ))}
              </div>
            </>
          )}
        </div>
      )}
    </section>
  );
});

const MobileWorkstreamRow = memo(function MobileWorkstreamRow({
  workstream,
  locale,
  onOpen,
  onAsk,
  onRework,
  onGoInbox
}: {
  workstream: WorkstreamView;
  locale: 'zh-CN' | 'en-US';
  onOpen(): void;
  onAsk(): void;
  onRework(): void;
  onGoInbox(): void;
}) {
  const L = useBi();
  const tone = ballTone(workstream.ball);
  const group = groupOf(workstream);
  const unmerged = unmergedOf(workstream);
  const remoteNodes = workstreamRemoteNodes(workstream);
  const rel = formatLocalizedRelativeTime(workstream.updatedAt, Date.now(), locale);

  return (
    <SwipeRow
      rowId={`work:${workstream.id}`}
      actions={[
        {
          id: 'rework',
          label: L('打回', 'Rework'),
          icon: <CornerUpLeft size={18}/>,
          tone: 'ink',
          onSelect: onRework
        },
        {
          id: 'ask',
          label: L('追问', 'Ask'),
          icon: <AtSign size={18}/>,
          tone: 'muted',
          onSelect: onAsk
        },
        {
          id: 'close',
          label: L('完结…', 'Close…'),
          icon: <Archive size={18}/>,
          tone: 'muted',
          onSelect: onOpen
        }
      ]}
    >
      <div
        role="button"
        tabIndex={0}
        data-testid={`mobile-work-row-${workstream.id}`}
        onClick={onOpen}
        onKeyDown={event => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            onOpen();
          }
        }}
        className="relative min-h-[64px] w-full cursor-pointer border-b border-zinc-200/70 bg-canvas px-4 py-3 text-left active:bg-zinc-100/70"
      >
        <div className="flex items-center gap-2">
          <i
            aria-hidden="true"
            className={`h-[7px] w-[7px] shrink-0 rounded-full ${
              tone === 'danger'
                ? 'ui-ws-dot-danger'
                : tone === 'attn'
                  ? 'ui-ws-dot-attn'
                  : group === 'ready'
                    ? 'ui-ws-dot-ready'
                    : 'bg-zinc-400'
            }`}
          />
          <span className="min-w-0 flex-1 truncate text-[16px] font-semibold tracking-[-0.01em] text-zinc-900">
            {workstream.title}
          </span>
          <span className="shrink-0 text-[12.5px] tabular-nums text-zinc-400">{rel}</span>
        </div>

        <div className="mt-1 flex items-center gap-1.5 pl-3.5 text-[13.5px] text-zinc-500">
          <span className="truncate">{workstream.stage}</span>
          {remoteNodes.length > 0 && (
            <span
              data-testid="mobile-ws-node-badge"
              className="inline-flex shrink-0 items-center rounded-md bg-zinc-100 px-1.5 py-0.5 text-[11px] font-medium text-zinc-600"
            >
              @{remoteNodes[0]!.nodeName}{remoteNodes.length > 1 ? ` +${remoteNodes.length - 1}` : ''}
            </span>
          )}
          {unmerged && (
            <>
              <span>·</span>
              <span className="inline-flex shrink-0 items-center gap-1 font-medium text-warning">
                <GitBranch size={13}/>
                <span>{L('未合入', 'Unmerged')}</span>
              </span>
            </>
          )}
        </div>

        {group === 'mine' && workstream.nextAction ? (
          <div className="mt-2 flex items-center gap-2 pl-3.5 text-[14px] leading-[1.4] text-zinc-700">
            <span className="shrink-0 text-zinc-400">{L('下一步', 'Next')}</span>
            <span className="min-w-0 flex-1 line-clamp-2">{workstream.nextAction}</span>
            {workstream.pendingCards.length > 0 && (
              <button
                type="button"
                onClick={event => {
                  event.stopPropagation();
                  onGoInbox();
                }}
                className="h-8 shrink-0 rounded-xl bg-zinc-100 px-3 text-[13px] font-semibold text-zinc-900 active:bg-zinc-200"
              >
                {L(`去拍板 ${workstream.pendingCards.length}`, `Decide ${workstream.pendingCards.length}`)}
              </button>
            )}
          </div>
        ) : workstream.progress ? (
          <div className="mt-1 truncate pl-3.5 text-[13.5px] text-zinc-400">
            {workstream.progress}
          </div>
        ) : null}
      </div>
    </SwipeRow>
  );
});
