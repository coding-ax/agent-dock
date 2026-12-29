import { useContext, useState } from 'react';
import { QueryClientContext, useMutation } from '@tanstack/react-query';
import { ChevronRight, Eye, LoaderCircle, PawPrint, RotateCcw } from 'lucide-react';
import { api, type MaintenanceRun } from '../api';
import { Disclosure } from '../Disclosure';
import { useBi, useLocale } from '../i18n';
import { systemRoundCopy, type SystemRoundOrigin } from './lifecycle-model';
import { sanitizeHumanSummary } from './handoff-model';
import { useCompanionNav, useLifecycleOverview } from './useCompanion';
import './companion.css';
import './lifecycle.css';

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

/**
 * 时间线上的系统轮次：
 * - `origin === 'maintenance'`：收敛为 28px 静默巡检呼吸态微徽章（取代旧 153px 虚线大框），点击弹簧展开明细并支持一键撤销折叠；
 * - `origin === 'handoff'`：轻盈交接说明卡，去黑话、不外泄内部 ses_* 字符串。
 */
export function SystemRoundNotice({
  origin,
  text,
  detail,
  timestamp,
  taskId,
  sessionId
}: {
  origin: SystemRoundOrigin;
  text?: string;
  detail: string;
  timestamp?: string;
  taskId?: string;
  sessionId?: string;
}) {
  if (origin === 'maintenance') {
    return (
      <SilentPatrolPill
        text={text}
        detail={detail}
        timestamp={timestamp}
        taskId={taskId}
      />
    );
  }
  return (
    <HandoffBriefCard
      text={text}
      detail={detail}
      timestamp={timestamp}
      sessionId={sessionId}
    />
  );
}

function SilentPatrolPill({
  text,
  detail,
  timestamp,
  taskId
}: {
  text?: string;
  detail: string;
  timestamp?: string;
  taskId?: string;
}) {
  const qc = useContext(QueryClientContext);
  if (!qc) {
    return <SilentPatrolPillView text={text} detail={detail} timestamp={timestamp}/>;
  }
  return <SilentPatrolPillConnected text={text} detail={detail} timestamp={timestamp} taskId={taskId}/>;
}

function SilentPatrolPillConnected({
  text,
  detail,
  timestamp,
  taskId
}: {
  text?: string;
  detail: string;
  timestamp?: string;
  taskId?: string;
}) {
  const qc = useContext(QueryClientContext)!;
  const overview = useLifecycleOverview(Boolean(taskId));
  const run = taskId
    ? [overview.data?.maintenance, ...(overview.data?.maintenanceRuns ?? [])].find(
        item => item?.runtimeTaskId === taskId
      )
    : undefined;
  const undo = useMutation({
    mutationFn: (batchId: string) => api.assistantUnarchiveNotes({ batchId }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['assistant-lifecycle'] });
      void qc.invalidateQueries({ queryKey: ['assistant-state'] });
      void qc.invalidateQueries({ queryKey: ['assistant-notes-archive'] });
    }
  });
  return (
    <SilentPatrolPillView
      text={text}
      detail={detail}
      timestamp={timestamp}
      run={run ?? undefined}
      undoPending={undo.isPending}
      undoError={undo.isError ? (undo.error instanceof Error ? undo.error.message : undefined) : undefined}
      onUndo={run?.archiveBatchId ? () => undo.mutate(run.archiveBatchId!) : undefined}
    />
  );
}

function SilentPatrolPillView({
  text,
  detail,
  timestamp,
  run,
  undoPending = false,
  undoError,
  onUndo
}: {
  text?: string;
  detail: string;
  timestamp?: string;
  run?: MaintenanceRun;
  undoPending?: boolean;
  undoError?: string;
  onUndo?: () => void;
}) {
  const L = useBi();
  const locale = useLocale();
  const [open, setOpen] = useState(false);
  const [rawOpen, setRawOpen] = useState(false);
  const copy = systemRoundCopy('maintenance', text);
  const time = formatShortTime(timestamp, locale);

  const count = run?.batch?.count;
  const undone = Boolean(run?.batch?.undoneAt);
  const runState: MaintenanceRun['state'] = run?.state ?? 'completed';

  const pillText = (() => {
    const suffix = time ? ` · ${time}` : '';
    if (runState === 'running') {
      return `${L('自动巡检中 · 正在整理已完成便签', 'Silent patrol · Tidying completed notes')}${suffix}`;
    }
    if (runState === 'failed') {
      return `${L('自动整理遇到异常', 'Auto-tidy failed')}${suffix}`;
    }
    if (runState === 'interrupted') {
      return `${L('自动整理已暂停', 'Auto-tidy interrupted')}${suffix}`;
    }
    if (count && count > 0) {
      if (undone) {
        return `${L(`已撤销整理 · ${count} 张便签已恢复`, `Restored · ${count} note${count > 1 ? 's' : ''} unarchived`)}${suffix}`;
      }
      return `${L(`自动整理 · 归档 ${count} 张已完成便签`, `Auto-tidied · Archived ${count} done note${count > 1 ? 's' : ''}`)}${suffix}`;
    }
    const cleanSubtitle = sanitizeHumanSummary(copy.subtitle);
    return cleanSubtitle
      ? `${L('自动巡检', 'Silent patrol')} · ${cleanSubtitle}${suffix}`
      : `${L('自动静默巡检完成', 'Silent patrol complete')}${suffix}`;
  })();

  const cleanDetail = sanitizeHumanSummary(detail);

  return (
    <div
      className="ui-timeline-item ui-patrol-wrap"
      data-kind="maintenance"
      data-patrol-state={runState}
      role="note"
      aria-label={pillText}
    >
      <div className="ui-patrol-line">
        <button
          type="button"
          onClick={() => setOpen(v => !v)}
          aria-expanded={open}
          data-testid="silent-patrol-pill"
          className="ui-patrol-pill"
        >
          {runState === 'running'
            ? <LoaderCircle size={12} className="shrink-0 animate-spin text-info" aria-hidden="true"/>
            : <span className="ui-patrol-dot" data-state={runState} aria-hidden="true"/>}
          <span className="ui-patrol-text">{pillText}</span>
          <span className="ui-handoff-chev" data-open={open ? 'true' : 'false'}>
            <ChevronRight size={12}/>
          </span>
        </button>
      </div>

      <Disclosure open={open}>
        <div className="ui-patrol-drawer">
          {copy.subtitle && (
            <div className="text-caption font-medium text-zinc-800">{sanitizeHumanSummary(copy.subtitle) || copy.subtitle}</div>
          )}
          {run?.summary && (
            <div className="text-caption leading-5 text-zinc-600">{sanitizeHumanSummary(run.summary)}</div>
          )}
          {undoError && (
            <div role="alert" className="text-caption text-danger">{undoError}</div>
          )}
          <div className="ui-handoff-drawer-foot">
            <span>{L('仅折叠已验收便签，未改动工作区文件', 'Only completed notes folded; workspace files untouched')}</span>
            <span className="inline-flex items-center gap-1.5">
              {run?.batch && run.archiveBatchId && (undone ? (
                <span className="text-micro text-zinc-400">{L('已全部恢复', 'All restored')}</span>
              ) : onUndo ? (
                <button
                  type="button"
                  disabled={undoPending}
                  onClick={onUndo}
                  className="ui-handoff-link-btn"
                >
                  <RotateCcw size={12}/>
                  <span>{L('撤销归档', 'Unarchive')}</span>
                </button>
              ) : null)}
              {cleanDetail && (
                <button
                  type="button"
                  onClick={() => setRawOpen(v => !v)}
                  aria-expanded={rawOpen}
                  className="ui-handoff-link-btn"
                >
                  <span>{rawOpen ? L('收起记录', 'Hide details') : L('查看记录', 'Details')}</span>
                </button>
              )}
            </span>
          </div>
          {cleanDetail && (
            <Disclosure open={rawOpen}>
              <pre className="ui-handoff-raw-pre font-sans">{cleanDetail}</pre>
            </Disclosure>
          )}
        </div>
      </Disclosure>
    </div>
  );
}

function HandoffBriefCard({
  text,
  detail,
  timestamp,
  sessionId
}: {
  text?: string;
  detail: string;
  timestamp?: string;
  sessionId?: string;
}) {
  const L = useBi();
  const locale = useLocale();
  const qc = useContext(QueryClientContext);
  const copy = systemRoundCopy('handoff', text);
  const [open, setOpen] = useState(false);
  const time = formatShortTime(timestamp, locale);
  const cleanDetail = sanitizeHumanSummary(detail);

  return (
    <div
      className="ui-timeline-item ui-system-round px-4 py-3"
      data-kind="handoff"
      role="note"
      aria-label={copy.title}
    >
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <PawPrint size={14} className="shrink-0 text-zinc-700" aria-hidden="true"/>
        <span className="text-body font-semibold text-zinc-900">{copy.title}</span>
        <span className="ui-system-badge">{L('代际交接', 'Handover')}</span>
        {time && <span className="ml-auto shrink-0 text-micro tabular-nums text-zinc-400">{time}</span>}
      </div>
      {copy.subtitle && (
        <p className="mt-1 text-caption leading-5 text-zinc-700">{sanitizeHumanSummary(copy.subtitle) || copy.subtitle}</p>
      )}
      <div className="mt-2 flex flex-wrap items-center gap-2">
        {qc && <HandoffLinks sessionId={sessionId}/>}
        {cleanDetail && (
          <button
            type="button"
            onClick={() => setOpen(v => !v)}
            aria-expanded={open}
            className="ui-handoff-expand-btn"
          >
            <span>{open ? L('收起交接摘要', 'Hide brief') : L('查看交接摘要', 'View brief')}</span>
            <span className="ui-handoff-chev" data-open={open ? 'true' : 'false'}>
              <ChevronRight size={12}/>
            </span>
          </button>
        )}
      </div>
      {cleanDetail && (
        <Disclosure open={open}>
          <pre className="ui-handoff-raw-pre mt-2 font-sans">{cleanDetail}</pre>
        </Disclosure>
      )}
    </div>
  );
}

/** 交接说明里给一个回到前任会话（只读）的入口，绝不裸甩 ses_* 内部 ID。 */
function HandoffLinks({ sessionId }: { sessionId?: string }) {
  const L = useBi();
  const nav = useCompanionNav();
  const overview = useLifecycleOverview(Boolean(sessionId));
  const handoff = sessionId ? overview.data?.handoffs.find(item => item.toSessionId === sessionId) : undefined;
  if (!handoff) return null;
  return (
    <button
      type="button"
      onClick={() => nav.openSession(handoff.fromSessionId)}
      className="ui-handoff-link"
    >
      <Eye size={12}/>
      <span>{L('查看前任会话（只读）', 'View Predecessor (Read-only)')}</span>
    </button>
  );
}
