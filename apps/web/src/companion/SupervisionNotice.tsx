import { useContext, useMemo, useState } from 'react';
import { QueryClientContext, useMutation, useQuery } from '@tanstack/react-query';
import {
  Bell,
  Check,
  ChevronRight,
  PanelRightOpen,
  RotateCcw,
  StickyNote
} from 'lucide-react';
import { api, type Agent, type AssistantState, type AssistantTask, type Session } from '../api';
import { Disclosure } from '../Disclosure';
import { useBi, useLocale } from '../i18n';
import { useDockStore } from '../store';
import {
  parseSupervisionDetail,
  supervisionNoticeMode,
  taskDisplayTitle,
  type SupervisionItem
} from './companion-model';
import { useCompanionStore } from './companion-store';
import { useCompanionNav } from './useCompanion';
import {
  buildActorIdentity,
  formatDurationClock,
  handoffStateLabel,
  liveSessionActionCopy,
  resolveHandoffElapsedMs,
  resolveSupervisionCardState,
  sanitizeHumanSummary,
  sortSupervisionItemsByPriority,
  type HandoffActorIdentity,
  type HandoffAnimKind,
  type HandoffCardState
} from './handoff-model';
import { HandoffActorAvatar, HandoffRelayCard, type HandoffMilestone } from './HandoffRelayCard';
import './companion.css';

function formatShortTime(timestamp: string | undefined, locale: string): string {
  if (!timestamp) return '';
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleTimeString(locale === 'en-US' ? 'en-US' : 'zh-CN', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  });
}

function batchPriorityKey(kind: string, state: HandoffCardState): 'needs' | 'review' | 'failed' | 'rework' | 'done' {
  if (state === 'succeeded' || state === 'cancelled') return 'done';
  if (kind === 'needs_you' || kind === 'stale_waiting' || state === 'needs') return 'needs';
  if (kind === 'failed' || state === 'failed') return 'failed';
  if (kind === 'interrupted' || state === 'rework') return 'rework';
  return 'review';
}

/**
 * v5 灵动督办统一组件：
 * - 单条督办：复用精密光学交接卡（1px 流光描边 + 全息环 + 原位验收/打回返工/查看证据），彻底淘汰旧双层灰盒与歪斜纸条；
 * - 多条并发督办：单卡玻璃态优先级聚合（待拍板 > 异常 > 待验收），点击弹簧原地展开直达处理动作；
 * - 无子项系统提醒：极简单行微卡片，绝不向普通用户甩内部 ID 或协议黑话。
 */
export function SupervisionNotice({
  text,
  detail,
  timestamp,
  sessionId,
  sessionAgentId,
  sessionModel,
  replay = true
}: {
  text?: string;
  detail: string;
  timestamp?: string;
  sessionId?: string;
  sessionAgentId?: string;
  sessionModel?: string;
  replay?: boolean;
}) {
  const qc = useContext(QueryClientContext);
  if (!qc) {
    return (
      <SupervisionNoticeInner
        text={text}
        detail={detail}
        timestamp={timestamp}
        sessionId={sessionId}
        sessionAgentId={sessionAgentId}
        sessionModel={sessionModel}
        replay={replay}
      />
    );
  }
  return (
    <SupervisionNoticeConnected
      text={text}
      detail={detail}
      timestamp={timestamp}
      sessionId={sessionId}
      sessionAgentId={sessionAgentId}
      sessionModel={sessionModel}
      replay={replay}
    />
  );
}

function SupervisionNoticeConnected(props: {
  text?: string;
  detail: string;
  timestamp?: string;
  sessionId?: string;
  sessionAgentId?: string;
  sessionModel?: string;
  replay?: boolean;
}) {
  const L = useBi();
  const qc = useContext(QueryClientContext)!;
  const assistantData = useQuery<AssistantState>({
    queryKey: ['assistant-state'],
    queryFn: api.assistantState,
    enabled: false
  }).data;
  const sessionsData = useQuery<Session[]>({
    queryKey: ['sessions'],
    queryFn: api.sessions,
    enabled: false
  }).data;
  const agentsData = useQuery<Agent[]>({
    queryKey: ['agents'],
    queryFn: () => api.agents(),
    enabled: false
  }).data;

  const [singleAnim, setSingleAnim] = useState<HandoffAnimKind | null>(null);
  const [actionError, setActionError] = useState<string>();

  const triggerAnim = (kind: HandoffAnimKind, ms = 1050) => {
    setSingleAnim(kind);
    window.setTimeout(() => setSingleAnim(null), ms);
  };

  const invalidate = () => {
    void qc.invalidateQueries({ queryKey: ['assistant-state'] });
    void qc.invalidateQueries({ queryKey: ['sessions'] });
    void qc.invalidateQueries({ queryKey: ['boards'] });
    void qc.invalidateQueries({ queryKey: ['board'] });
  };

  const approveTask = useMutation({
    mutationFn: (task: AssistantTask) => api.assistantReviewTask(task.id, { verdict: 'accepted' }, task.nodeId),
    onMutate: () => setActionError(undefined),
    onSuccess: () => {
      triggerAnim('approve-sweep', 860);
      invalidate();
    },
    onError: err => setActionError(err instanceof Error ? err.message : L('验收失败', 'Approve failed'))
  });

  const reworkTask = useMutation({
    mutationFn: ({ task, note }: { task: AssistantTask; note: string }) =>
      api.assistantReviewTask(task.id, { verdict: 'rework', note }, task.nodeId),
    onMutate: () => setActionError(undefined),
    onSuccess: () => {
      triggerAnim('rework', 1050);
      invalidate();
    },
    onError: err => setActionError(err instanceof Error ? err.message : L('打回返工失败', 'Rework failed'))
  });

  return (
    <SupervisionNoticeInner
      {...props}
      assistantData={assistantData}
      sessions={sessionsData}
      agents={agentsData}
      canMutate
      busy={approveTask.isPending || reworkTask.isPending}
      singleAnim={singleAnim}
      actionError={actionError}
      onApproveTask={task => approveTask.mutate(task)}
      onReworkTask={(task, note) => reworkTask.mutate({ task, note })}
    />
  );
}

function SupervisionNoticeInner({
  text,
  detail,
  timestamp,
  sessionId,
  sessionAgentId,
  sessionModel,
  replay = true,
  assistantData,
  sessions,
  agents,
  canMutate = false,
  busy = false,
  singleAnim = null,
  actionError,
  onApproveTask,
  onReworkTask
}: {
  text?: string;
  detail: string;
  timestamp?: string;
  sessionId?: string;
  sessionAgentId?: string;
  sessionModel?: string;
  replay?: boolean;
  assistantData?: AssistantState;
  sessions?: Session[];
  agents?: Agent[];
  canMutate?: boolean;
  busy?: boolean;
  singleAnim?: HandoffAnimKind | null;
  actionError?: string;
  onApproveTask?: (task: AssistantTask) => void;
  onReworkTask?: (task: AssistantTask, note: string) => void;
}) {
  const L = useBi();
  const locale = useLocale();
  const nav = useCompanionNav();
  const items = useMemo(() => parseSupervisionDetail(detail), [detail]);
  const noticeMode = supervisionNoticeMode(items.map(item => item.kind));
  const time = formatShortTime(timestamp, locale);

  const allTasks = assistantData?.tasks ?? [];
  const mainId = assistantData?.mainSessionId ?? undefined;
  const ancestorIds = assistantData?.lifecycle?.ancestorSessionIds;
  const isMainSession = Boolean(
    mainId ? (!sessionId || sessionId === mainId || ancestorIds?.includes(sessionId)) : !sessionId
  );
  const hostSession = sessionId ? sessions?.find(s => s.id === sessionId) : assistantData?.mainSession ?? undefined;
  const kittenName = assistantData?.companion?.name?.trim()
    || assistantData?.mainSession?.customTitle?.trim()
    || undefined;

  const sourceActor: HandoffActorIdentity = useMemo(() => buildActorIdentity({
    isKitten: isMainSession && Boolean(mainId || !sessionAgentId),
    kittenName,
    agentId: hostSession?.agentId ?? sessionAgentId,
    model: hostSession?.model ?? sessionModel,
    agents,
    locale
  }), [isMainSession, mainId, kittenName, hostSession?.agentId, hostSession?.model, sessionAgentId, sessionModel, agents, locale]);

  const [fallbackOpen, setFallbackOpen] = useState(false);

  const resolveItemContext = (item: SupervisionItem) => {
    const task = item.taskId ? allTasks.find(candidate => candidate.id === item.taskId) : undefined;
    const targetSession = task?.sessionId ? sessions?.find(s => s.id === task.sessionId) : undefined;
    const targetActor = buildActorIdentity({
      isKitten: false,
      agentId: task?.agentId ?? targetSession?.agentId ?? hostSession?.agentId ?? sessionAgentId,
      model: task?.model ?? targetSession?.model,
      agents,
      locale
    });
    const state = resolveSupervisionCardState(item.kind, task);
    const displayTitle = sanitizeHumanSummary(task ? taskDisplayTitle(task) : item.title)
      || (task ? taskDisplayTitle(task) : item.title);
    const cleanSummary = sanitizeHumanSummary(item.detail)
      || liveSessionActionCopy({
        state,
        targetName: targetActor.name,
        targetSessionState: targetSession?.state,
        task,
        locale
      });
    return { task, targetSession, targetActor, state, displayTitle, cleanSummary };
  };

  const openNote = (task: AssistantTask) => {
    useCompanionStore.getState().openDrawer({
      highlight: task.id,
      ...(isMainSession || !sessionId ? {} : { scope: { kind: 'session', sessionId } })
    });
  };

  const replyForTask = (task: AssistantTask, displayTitle: string) => {
    const draft = L(`关于「${displayTitle}」：`, `Regarding "${displayTitle}": `);
    if (!isMainSession && sessionId) {
      useDockStore.getState().setSessionDraft(sessionId, draft);
      nav.openSession(sessionId);
      return;
    }
    useCompanionStore.getState().draftForMain(draft);
    nav.openMain();
  };

  // 形态 1：单条督办回报 → 复用精密光学交接卡（与派出便签 100% 同源设计语言）
  if (items.length === 1) {
    const item = items[0]!;
    const { task, targetActor, state, displayTitle, cleanSummary } = resolveItemContext(item);
    const milestones: HandoffMilestone[] = [];
    if (task?.doneWhen?.length) {
      milestones.push({
        label: state === 'succeeded'
          ? L(`${task.doneWhen.length}/${task.doneWhen.length} 项达标`, `${task.doneWhen.length}/${task.doneWhen.length} met`)
          : L(`${task.doneWhen.length} 项核验要点`, `${task.doneWhen.length} criteria`),
        tone: state === 'succeeded' ? 'done' : state === 'failed' ? 'error' : 'neutral'
      });
    }
    const showNoticeBadge = noticeMode === 'notice';
    if (showNoticeBadge) {
      milestones.push({ label: L('用户主动停止', 'Stopped by user'), tone: 'neutral' });
    }
    const round = Math.max(1, (task?.round ?? 0) + 1);

    return (
      <div className="ui-supervision" data-supervision-mode="single">
        <HandoffRelayCard
          id={task?.id ?? `sup-${timestamp ?? 'single'}`}
          state={state}
          source={sourceActor}
          target={targetActor}
          title={displayTitle}
          summary={cleanSummary}
          round={round}
          anim={singleAnim}
          reverse={state !== 'rework' && state !== 'running'}
          compactDone={state === 'succeeded'}
          milestones={milestones}
          checks={task?.doneWhen ?? []}
          rawDetail={sanitizeHumanSummary(detail) || undefined}
          task={task}
          fallbackTime={time}
          busy={busy}
          actionError={actionError}
          onApprove={canMutate && task && state === 'review' && onApproveTask ? () => onApproveTask(task) : undefined}
          onRework={canMutate && task && state === 'review' && onReworkTask ? note => onReworkTask(task, note) : undefined}
          onOpenSidePane={task?.sessionId ? () => nav.openTask(task, 'pane') : undefined}
          onOpenNoteDrawer={task ? () => openNote(task) : undefined}
          onReplyInMain={task && state === 'needs' ? () => replyForTask(task, displayTitle) : undefined}
        />
      </div>
    );
  }

  // 形态 2：多条并行任务并发督办聚合卡（优先级分区 + 弹簧原位展开）
  if (items.length >= 2) {
    return (
      <BatchSupervisionDigest
        items={items}
        sourceActor={sourceActor}
        time={time}
        noticeMode={noticeMode}
        replay={replay}
        resolveItemContext={resolveItemContext}
        canMutate={canMutate}
        busy={busy}
        actionError={actionError}
        onApprove={task => onApproveTask?.(task)}
        onRework={(task, note) => onReworkTask?.(task, note)}
        onOpenSidePane={task => nav.openTask(task, 'pane')}
        onOpenNote={openNote}
        onReply={replyForTask}
      />
    );
  }

  // 形态 3：无结构化子项的轻盈系统提醒微卡
  const cleanHeadline = sanitizeHumanSummary((text ?? '').replace(/^[📋⏸]\s*/u, ''))
    || (noticeMode === 'notice'
      ? L('侧边任务已由用户停止', 'Side session stopped by user')
      : L('收到侧边任务督办更新', 'Supervision update received'));
  const cleanBody = sanitizeHumanSummary(detail);

  return (
    <div className="ui-timeline-item ui-supervision" data-supervision-mode="compact">
      <div className="ui-digest-card">
        <div className="ui-digest-head">
          <div className="ui-digest-title-wrap">
            <Bell size={14} className="shrink-0 text-zinc-500" aria-hidden="true"/>
            <span className="ui-digest-title">{cleanHeadline}</span>
          </div>
          <div className="inline-flex items-center gap-2">
            {time && <span className="ui-handoff-elapsed">{time}</span>}
            {cleanBody && (
              <button
                type="button"
                onClick={() => setFallbackOpen(v => !v)}
                aria-expanded={fallbackOpen}
                className="ui-handoff-expand-btn"
              >
                <span>{fallbackOpen ? L('收起', 'Hide') : L('详情', 'Details')}</span>
                <span className="ui-handoff-chev" data-open={fallbackOpen ? 'true' : 'false'}>
                  <ChevronRight size={13}/>
                </span>
              </button>
            )}
          </div>
        </div>
        {cleanBody && (
          <Disclosure open={fallbackOpen}>
            <div className="ui-handoff-drawer">
              <pre className="ui-handoff-raw-pre font-sans">{cleanBody}</pre>
            </div>
          </Disclosure>
        )}
      </div>
    </div>
  );
}

function BatchSupervisionDigest({
  items,
  sourceActor,
  time,
  noticeMode,
  replay,
  resolveItemContext,
  canMutate,
  busy,
  actionError,
  onApprove,
  onRework,
  onOpenSidePane,
  onOpenNote,
  onReply
}: {
  items: SupervisionItem[];
  sourceActor: HandoffActorIdentity;
  time: string;
  noticeMode: 'supervision' | 'notice';
  replay: boolean;
  resolveItemContext: (item: SupervisionItem) => {
    task?: AssistantTask;
    targetSession?: Session;
    targetActor: HandoffActorIdentity;
    state: HandoffCardState;
    displayTitle: string;
    cleanSummary: string;
  };
  canMutate: boolean;
  busy: boolean;
  actionError?: string;
  onApprove: (task: AssistantTask) => void;
  onRework: (task: AssistantTask, note: string) => void;
  onOpenSidePane: (task: AssistantTask) => void;
  onOpenNote: (task: AssistantTask) => void;
  onReply: (task: AssistantTask, title: string) => void;
}) {
  const L = useBi();
  const locale = useLocale();

  const resolvedRows = useMemo(() => {
    const mapped = items.map((item, idx) => {
      const ctx = resolveItemContext(item);
      const isResolved = ctx.state === 'succeeded' || ctx.state === 'cancelled';
      const prio = batchPriorityKey(item.kind, ctx.state);
      return { key: item.taskId ?? `${item.kind}-${idx}`, item, ctx, isResolved, prio };
    });
    const sortedItems = sortSupervisionItemsByPriority(
      mapped.map(m => m.item),
      it => {
        const entry = mapped.find(m => m.item === it);
        return entry ? entry.isResolved : false;
      }
    );
    return sortedItems.map(it => mapped.find(m => m.item === it)!);
  }, [items, resolveItemContext]);

  const initialOpenKey = !replay
    ? resolvedRows.find(row => !row.isResolved && (row.prio === 'needs' || row.prio === 'failed'))?.key
    : undefined;
  const [openMap, setOpenMap] = useState<Record<string, boolean>>(() => (
    initialOpenKey ? { [initialOpenKey]: true } : {}
  ));
  const [reworkRowKey, setReworkRowKey] = useState<string | null>(null);
  const [reworkNote, setReworkNote] = useState('');

  const needsN = resolvedRows.filter(r => !r.isResolved && r.prio === 'needs').length;
  const reviewN = resolvedRows.filter(r => !r.isResolved && r.prio === 'review').length;
  const failN = resolvedRows.filter(r => !r.isResolved && r.prio === 'failed').length;
  const pendingN = resolvedRows.filter(r => !r.isResolved).length;

  const headline = noticeMode === 'notice'
    ? L(`${items.length} 项侧边任务已由用户停止`, `${items.length} side tasks stopped by user`)
    : pendingN > 0
      ? L(`收到 ${pendingN} 条并行督办回报`, `${pendingN} supervision update${pendingN > 1 ? 's' : ''}`)
      : L(`本批 ${items.length} 条督办已全部处理`, `All ${items.length} updates resolved`);

  return (
    <section
      className="ui-timeline-item ui-supervision"
      data-supervision-mode="batch"
      aria-label={L('并行督办聚合卡', 'Batch supervision digest')}
    >
      <div className="ui-digest-card">
        <div className="ui-digest-head">
          <div className="ui-digest-title-wrap">
            <HandoffActorAvatar actor={sourceActor} size={16}/>
            <span className="ui-digest-title">{headline}</span>
            <span className="ui-digest-counts">
              {needsN > 0 && <span className="ui-digest-chip" data-prio="needs">{L(`${needsN} 待拍板`, `${needsN} needs input`)}</span>}
              {reviewN > 0 && <span className="ui-digest-chip" data-prio="review">{L(`${reviewN} 待验收`, `${reviewN} in review`)}</span>}
              {failN > 0 && <span className="ui-digest-chip" data-prio="failed">{L(`${failN} 异常`, `${failN} failed`)}</span>}
              {pendingN === 0 && (
                <span className="ui-digest-chip" data-prio="done">
                  <Check size={11} strokeWidth={2.5} aria-hidden="true"/>
                  <span>{L('全部处理', 'All handled')}</span>
                </span>
              )}
            </span>
          </div>
          {time && <span className="ui-handoff-elapsed">{time}</span>}
        </div>

        <div className="ui-digest-list">
          {resolvedRows.map(({ key, item, ctx, isResolved, prio }) => {
            const isOpen = Boolean(openMap[key]);
            const elapsedText = formatDurationClock(resolveHandoffElapsedMs({
              task: ctx.task,
              state: ctx.state
            }));
            const pillLabel = handoffStateLabel(ctx.state, locale);

            return (
              <div
                key={key}
                className="ui-digest-item"
                data-prio={prio}
                data-resolved={isResolved ? 'true' : 'false'}
              >
                <button
                  type="button"
                  onClick={() => setOpenMap(prev => ({ ...prev, [key]: !prev[key] }))}
                  aria-expanded={isOpen}
                  className="ui-digest-row"
                >
                  <HandoffActorAvatar actor={ctx.targetActor} size={16}/>
                  <span className="ui-digest-row-main">
                    <span className="ui-digest-row-title">{ctx.displayTitle}</span>
                    <span className="ui-digest-row-sub">
                      {isOpen
                        ? `${ctx.targetActor.name}${ctx.targetActor.modelLabel ? ` · ${ctx.targetActor.modelLabel}` : ''}`
                        : `${ctx.targetActor.name} · ${ctx.cleanSummary}`}
                    </span>
                  </span>
                  <span className="ui-digest-row-meta">
                    <span className="ui-handoff-pill" data-state={ctx.state}>{pillLabel}</span>
                    {elapsedText && <span className="ui-handoff-elapsed">{elapsedText}</span>}
                    <span className="ui-handoff-chev" data-open={isOpen ? 'true' : 'false'}>
                      <ChevronRight size={13}/>
                    </span>
                  </span>
                </button>

                <Disclosure open={isOpen}>
                  <div className="ui-digest-expand-body">
                    <p className="text-caption leading-5 text-zinc-700">{ctx.cleanSummary}</p>
                    {ctx.task?.doneWhen && ctx.task.doneWhen.length > 0 && (
                      <div className="ui-handoff-checks">
                        {ctx.task.doneWhen.map((criterion, idx) => (
                          <div key={idx} className="ui-handoff-check-row">
                            <span className="ui-handoff-check-icon" aria-hidden="true">
                              <Check size={12} strokeWidth={2.4}/>
                            </span>
                            <span>{criterion}</span>
                          </div>
                        ))}
                      </div>
                    )}

                    {reworkRowKey === key && ctx.task && canMutate ? (
                      <div className="ui-handoff-composer">
                        <div className="ui-handoff-composer-row">
                          <input
                            type="text"
                            value={reworkNote}
                            onChange={event => setReworkNote(event.target.value)}
                            onKeyDown={event => {
                              if (event.key === 'Enter' && reworkNote.trim()) {
                                onRework(ctx.task!, reworkNote.trim());
                                setReworkRowKey(null);
                                setReworkNote('');
                              }
                            }}
                            placeholder={L('输入返工意见…', 'Enter rework feedback…')}
                            aria-label={L('返工意见', 'Rework feedback')}
                            className="ui-field ui-handoff-input"
                          />
                          <button
                            type="button"
                            disabled={busy || !reworkNote.trim()}
                            onClick={() => {
                              onRework(ctx.task!, reworkNote.trim());
                              setReworkRowKey(null);
                              setReworkNote('');
                            }}
                            data-variant="primary"
                            className="ui-handoff-btn"
                          >
                            {L('发送返工', 'Send Rework')}
                          </button>
                          <button
                            type="button"
                            onClick={() => { setReworkRowKey(null); setReworkNote(''); }}
                            className="ui-handoff-btn"
                          >
                            {L('取消', 'Cancel')}
                          </button>
                        </div>
                      </div>
                    ) : (
                      <div className="ui-handoff-actions">
                        {canMutate && ctx.task && ctx.state === 'review' && (
                          <>
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => onApprove(ctx.task!)}
                              data-variant="success"
                              className="ui-handoff-btn"
                            >
                              <Check size={12} strokeWidth={2.5}/>
                              <span>{L('验收通过', 'Approve')}</span>
                            </button>
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => { setReworkRowKey(key); setReworkNote(''); }}
                              data-variant="rework"
                              className="ui-handoff-btn"
                            >
                              <RotateCcw size={12}/>
                              <span>{L('打回返工', 'Rework')}</span>
                            </button>
                          </>
                        )}
                        {ctx.task && ctx.state === 'needs' && (
                          <button
                            type="button"
                            onClick={() => onReply(ctx.task!, ctx.displayTitle)}
                            data-variant="primary"
                            className="ui-handoff-btn"
                          >
                            {L('回复指示', 'Respond')}
                          </button>
                        )}
                        {ctx.task?.sessionId && (
                          <button
                            type="button"
                            onClick={() => onOpenSidePane(ctx.task!)}
                            className="ui-handoff-btn"
                          >
                            <PanelRightOpen size={12}/>
                            <span>{L('侧边打开', 'Side Pane')}</span>
                          </button>
                        )}
                        {ctx.task && (
                          <button
                            type="button"
                            onClick={() => onOpenNote(ctx.task!)}
                            className="ui-handoff-btn"
                          >
                            <StickyNote size={12}/>
                            <span>{L('定位便签', 'Sticky Note')}</span>
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                </Disclosure>
              </div>
            );
          })}
        </div>
        {actionError && (
          <p role="alert" className="px-3.5 pb-2.5 text-caption text-danger">{actionError}</p>
        )}
      </div>
    </section>
  );
}
