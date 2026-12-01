import { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  AlertTriangle,
  Clock,
  Download,
  FileCode2,
  FileDown,
  FileText,
  Layers,
  ListChecks,
  LoaderCircle,
  ShieldCheck,
  X
} from 'lucide-react';
import { api, type Agent, type Session } from './api';
import { sessionLabel } from './session-groups';
import { useModalFocusTrap } from './useModalFocusTrap';
import { useBi, useLocale } from './i18n';
import {
  buildTraceTaskOptions,
  isTraceExportInProgress,
  localeToTraceLang,
  type TraceExportFormat,
  type TraceExportScope,
  type TraceTaskOption
} from './trace-export-model';

const statusBadgeTone: Record<string, string> = {
  completed: 'border-emerald-200 bg-emerald-50 text-emerald-700 dark:text-emerald-300',
  failed: 'border-red-200 bg-red-50 text-red-700 dark:text-red-300',
  interrupted: 'border-amber-200 bg-amber-50 text-amber-700 dark:text-amber-300',
  running: 'border-sky-200 bg-sky-50 text-sky-700 dark:text-sky-300',
  queued: 'border-zinc-200 bg-zinc-100 text-zinc-600',
  cancelled: 'border-zinc-200 bg-zinc-100 text-zinc-500'
};

function formatShortClock(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

export function TraceExportDialog({
  session,
  agent,
  initialTaskId,
  onClose,
  onDownloaded
}: {
  session: Session;
  agent?: Agent;
  initialTaskId?: string;
  onClose(): void;
  onDownloaded?(filename: string): void;
}) {
  const L = useBi();
  const locale = useLocale();
  const lang = localeToTraceLang(locale);
  const panelRef = useRef<HTMLDivElement>(null);
  const downloadBtnRef = useRef<HTMLButtonElement>(null);

  const [scope, setScope] = useState<TraceExportScope>(initialTaskId ? 'task' : 'session');
  const [selectedTaskId, setSelectedTaskId] = useState<string | undefined>(initialTaskId);
  const [format, setFormat] = useState<TraceExportFormat>('md');
  const [downloading, setDownloading] = useState(false);
  const [error, setError] = useState<string>();

  const tasksQuery = useQuery({
    queryKey: ['tasks', session.id],
    queryFn: () => api.tasks(session.id),
    staleTime: 2_000
  });

  const taskOptions = useMemo<TraceTaskOption[]>(
    () => buildTraceTaskOptions(tasksQuery.data ?? [], locale),
    [tasksQuery.data, locale]
  );

  // Sync scope & task selection when dialog opens for a different session or target task.
  useEffect(() => {
    setScope(initialTaskId ? 'task' : 'session');
    setSelectedTaskId(initialTaskId);
    setError(undefined);
  }, [session.id, initialTaskId]);

  // If user switches to single-task scope without a selected task, pick the latest task by default.
  useEffect(() => {
    if (scope !== 'task') return;
    if (selectedTaskId && taskOptions.some(item => item.id === selectedTaskId)) return;
    const latest = taskOptions.at(-1);
    if (latest) setSelectedTaskId(latest.id);
  }, [scope, selectedTaskId, taskOptions]);

  useModalFocusTrap({
    panel: panelRef,
    initial: downloadBtnRef,
    dismissible: !downloading,
    onDismiss: onClose
  });

  const selectedTask = useMemo(
    () => taskOptions.find(item => item.id === selectedTaskId),
    [taskOptions, selectedTaskId]
  );

  const inProgress = useMemo(
    () => isTraceExportInProgress({ session, scope, tasks: taskOptions, selectedTaskId }),
    [session, scope, taskOptions, selectedTaskId]
  );

  const title = sessionLabel(session, agent?.name);
  const canDownload = !downloading && (scope === 'session' || Boolean(selectedTaskId));

  const handleDownload = async () => {
    if (!canDownload) return;
    setDownloading(true);
    setError(undefined);
    try {
      const result = await api.downloadSessionTrace({
        sessionId: session.id,
        scope,
        ...(scope === 'task' && selectedTaskId ? { taskId: selectedTaskId } : {}),
        format,
        lang
      });
      const objectUrl = URL.createObjectURL(result.blob);
      const anchor = document.createElement('a');
      anchor.href = objectUrl;
      anchor.download = result.filename;
      anchor.rel = 'noopener';
      document.body.append(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1_500);
      onDownloaded?.(result.filename);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : L('导出失败，请稍后重试', 'Export failed. Please try again.'));
    } finally {
      setDownloading(false);
    }
  };

  // Display newest tasks first in the selector list for fast access to the latest / failed turn.
  const displayedTasks = useMemo(() => [...taskOptions].reverse(), [taskOptions]);

  return (
    <div
      className="ui-overlay fixed inset-0 z-50 grid place-items-center bg-zinc-950/35 p-3 sm:p-4"
      onMouseDown={event => {
        if (!downloading && event.currentTarget === event.target) onClose();
      }}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="trace-export-dialog-title"
        data-testid="trace-export-dialog"
        className="ui-dialog flex max-h-[90dvh] w-full max-w-[540px] flex-col overflow-hidden rounded-[16px] border border-zinc-200 bg-white shadow-[0_28px_90px_rgba(24,24,27,.24)] outline-none"
      >
        {/* Header */}
        <div className="flex shrink-0 items-start gap-3 border-b border-zinc-100 px-4 pb-3.5 pt-4 sm:px-5">
          <span className="mt-0.5 grid h-8 w-8 shrink-0 place-items-center rounded-xl border border-zinc-200 bg-zinc-50 text-zinc-700">
            <FileDown size={16}/>
          </span>
          <div className="min-w-0 flex-1">
            <h2 id="trace-export-dialog-title" className="text-[15.5px] font-semibold leading-snug tracking-[-.01em] text-zinc-900">
              {L('导出执行 Trace', 'Export Execution Trace')}
            </h2>
            <p className="mt-0.5 text-[12px] leading-5 text-zinc-500">
              {L(
                '导出完整持久化诊断记录到本地文件，仅浏览器本地下载，绝不自动上传或发送。',
                'Export full persisted diagnostics as a local download. Never uploaded or sent automatically.'
              )}
            </p>
          </div>
          <button
            type="button"
            disabled={downloading}
            onClick={onClose}
            aria-label={L('关闭弹窗', 'Close dialog')}
            className="grid h-7 w-7 shrink-0 place-items-center rounded-lg text-zinc-400 transition-colors hover:bg-zinc-100 hover:text-zinc-700 disabled:opacity-40"
          >
            <X size={15}/>
          </button>
        </div>

        {/* Scrollable Body */}
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto overflow-x-hidden px-4 py-4 sm:px-5">
          {/* Current Export Scope Summary */}
          <div
            data-testid="trace-export-scope-summary"
            className="rounded-xl border border-zinc-200 bg-zinc-50/80 px-3.5 py-2.5 text-[12px]"
          >
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-zinc-500">
              <span className="font-medium text-zinc-700">{L('当前导出范围', 'Current Export Scope')}</span>
              <span className="text-zinc-300">·</span>
              <span className="min-w-0 truncate font-medium text-zinc-900">
                {scope === 'task'
                  ? (selectedTask
                      ? L(`单轮任务 · 第 ${selectedTask.index} 轮`, `Single Task · Turn #${selectedTask.index}`)
                      : L('单轮任务（请选择任务）', 'Single Task (Select a task)'))
                  : L(`整个会话 · ${title}`, `Full Session · ${title}`)}
              </span>
            </div>
            <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 font-mono text-[11px] text-zinc-500">
              <span className="break-all">{session.id}</span>
              {scope === 'task' && selectedTask && (
                <>
                  <span className="text-zinc-300">/</span>
                  <span className="break-all text-zinc-700">{selectedTask.id}</span>
                  <span className={`inline-flex items-center rounded border px-1.5 py-px font-sans text-[10.5px] font-medium ${statusBadgeTone[selectedTask.status] ?? 'border-zinc-200 bg-zinc-100 text-zinc-600'}`}>
                    {selectedTask.status} · {selectedTask.statusLabel}
                  </span>
                </>
              )}
              {scope === 'session' && (
                <>
                  <span className="text-zinc-300">·</span>
                  <span className="font-sans tabular-nums text-zinc-600">
                    {L(`共 ${taskOptions.length} 轮任务（含失败/中断/已完成与运行中）`, `${taskOptions.length} task(s) total (all persisted states)`)}
                  </span>
                </>
              )}
            </div>
            {inProgress && (
              <div
                data-testid="trace-export-inprogress-notice"
                className="mt-2 flex items-start gap-1.5 rounded-lg border border-sky-200 bg-sky-50 px-2.5 py-1.5 text-[11.5px] leading-4 text-sky-700 dark:text-sky-300"
              >
                <Clock size={13} className="mt-0.5 shrink-0"/>
                <span>
                  {L(
                    '当前任务或会话仍在执行中：导出文件将自动标注导出截止时间，包含截止前全部已持久化事件。',
                    'Execution is still in progress: the exported file will mark the snapshot cutoff timestamp and include all events persisted up to that point.'
                  )}
                </span>
              </div>
            )}
          </div>

          {/* Scope Choice */}
          <div role="radiogroup" aria-labelledby="trace-export-scope-label" className="min-w-0 space-y-2">
            <div id="trace-export-scope-label" className="text-[12px] font-semibold text-zinc-700">{L('导出范围', 'Export Scope')}</div>
            <div className="grid min-w-0 grid-cols-1 gap-2 sm:grid-cols-2">
              <button
                type="button"
                role="radio"
                aria-checked={scope === 'session'}
                data-testid="trace-scope-session"
                onClick={() => setScope('session')}
                className={`flex w-full min-w-0 items-start gap-2.5 rounded-xl border px-3 py-2.5 text-left active:scale-[.99] ${
                  scope === 'session'
                    ? 'border-zinc-900 bg-zinc-50 ring-1 ring-zinc-900/15'
                    : 'border-zinc-200 bg-white hover:border-zinc-300 hover:bg-zinc-50/50'
                }`}
              >
                <Layers size={15} className={`mt-0.5 shrink-0 ${scope === 'session' ? 'text-zinc-900' : 'text-zinc-400'}`}/>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[13px] font-medium text-zinc-900">{L('整个会话', 'Full Session')}</span>
                    <span aria-hidden="true" className={`grid h-3.5 w-3.5 shrink-0 place-items-center rounded-full border ${scope === 'session' ? 'border-zinc-900' : 'border-zinc-300'}`}>
                      {scope === 'session' && <span className="h-1.5 w-1.5 rounded-full bg-zinc-900"/>}
                    </span>
                  </div>
                  <div className="mt-0.5 text-[11.5px] leading-4 text-zinc-500">
                    {L('覆盖全部分页事件与全部轮次，不受折叠影响', 'All paginated events & turns regardless of collapse')}
                  </div>
                </div>
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={scope === 'task'}
                data-testid="trace-scope-task"
                disabled={taskOptions.length === 0 && !tasksQuery.isLoading}
                onClick={() => setScope('task')}
                className={`flex w-full min-w-0 items-start gap-2.5 rounded-xl border px-3 py-2.5 text-left active:scale-[.99] disabled:cursor-not-allowed disabled:opacity-45 ${
                  scope === 'task'
                    ? 'border-zinc-900 bg-zinc-50 ring-1 ring-zinc-900/15'
                    : 'border-zinc-200 bg-white hover:border-zinc-300 hover:bg-zinc-50/50'
                }`}
              >
                <ListChecks size={15} className={`mt-0.5 shrink-0 ${scope === 'task' ? 'text-zinc-900' : 'text-zinc-400'}`}/>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[13px] font-medium text-zinc-900">{L('单轮任务', 'Single Task')}</span>
                    <span aria-hidden="true" className={`grid h-3.5 w-3.5 shrink-0 place-items-center rounded-full border ${scope === 'task' ? 'border-zinc-900' : 'border-zinc-300'}`}>
                      {scope === 'task' && <span className="h-1.5 w-1.5 rounded-full bg-zinc-900"/>}
                    </span>
                  </div>
                  <div className="mt-0.5 text-[11.5px] leading-4 text-zinc-500">
                    {L('严格隔离选定轮次，不混入其他任务', 'Strictly isolated to one turn, no cross-task leakage')}
                  </div>
                </div>
              </button>
            </div>

            {scope === 'task' && (
              <div className="min-w-0 pt-1">
                {tasksQuery.isLoading ? (
                  <div className="flex items-center gap-2 rounded-xl border border-zinc-200 px-3 py-3 text-[12px] text-zinc-500">
                    <LoaderCircle size={13} className="animate-spin"/>
                    <span>{L('加载任务列表…', 'Loading tasks…')}</span>
                  </div>
                ) : displayedTasks.length === 0 ? (
                  <div className="rounded-xl border border-zinc-200 px-3 py-3 text-[12px] text-zinc-500">
                    {L('当前会话尚无任务记录，可切换为「整个会话」导出。', 'No tasks in this session yet. Switch to Full Session to export session metadata.')}
                  </div>
                ) : (
                  <div
                    role="listbox"
                    aria-label={L('选择要导出的单轮任务', 'Select a task turn to export')}
                    data-testid="trace-task-list"
                    className="max-h-44 w-full min-w-0 space-y-1 overflow-y-auto overflow-x-hidden rounded-xl border border-zinc-200 bg-zinc-50/50 p-1.5"
                  >
                    {displayedTasks.map(task => {
                      const active = task.id === selectedTaskId;
                      return (
                        <button
                          key={task.id}
                          type="button"
                          role="option"
                          aria-selected={active}
                          data-testid={`trace-task-option-${task.id}`}
                          onClick={() => setSelectedTaskId(task.id)}
                          className={`flex w-full min-w-0 flex-col gap-0.5 overflow-hidden rounded-lg border px-2.5 py-2 text-left ${
                            active
                              ? 'border-zinc-900 bg-white shadow-sm'
                              : 'border-transparent hover:border-zinc-200 hover:bg-white/80'
                          }`}
                        >
                          <div className="flex w-full min-w-0 flex-wrap items-center gap-1.5 text-[11.5px]">
                            <span className="shrink-0 font-semibold text-zinc-900">
                              {L(`第 ${task.index} 轮`, `Turn #${task.index}`)}
                            </span>
                            <span className={`inline-flex shrink-0 items-center rounded border px-1.5 py-px text-[10.5px] font-medium ${statusBadgeTone[task.status] ?? 'border-zinc-200 bg-zinc-100 text-zinc-600'}`}>
                              {task.status} · {task.statusLabel}
                            </span>
                            <span className="ml-auto shrink-0 tabular-nums text-[11px] text-zinc-400">
                              {formatShortClock(task.createdAt)}
                            </span>
                          </div>
                          <div className="w-full min-w-0 truncate text-[12px] text-zinc-600">{task.promptPreview}</div>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Format Choice */}
          <div role="radiogroup" aria-labelledby="trace-export-format-label" className="min-w-0 space-y-2">
            <div id="trace-export-format-label" className="text-[12px] font-semibold text-zinc-700">{L('导出格式', 'Export Format')}</div>
            <div className="grid min-w-0 grid-cols-1 gap-2 sm:grid-cols-2">
              <button
                type="button"
                role="radio"
                aria-checked={format === 'md'}
                data-testid="trace-format-md"
                onClick={() => setFormat('md')}
                className={`flex w-full min-w-0 items-start gap-2.5 rounded-xl border px-3 py-2.5 text-left active:scale-[.99] ${
                  format === 'md'
                    ? 'border-zinc-900 bg-zinc-50 ring-1 ring-zinc-900/15'
                    : 'border-zinc-200 bg-white hover:border-zinc-300 hover:bg-zinc-50/50'
                }`}
              >
                <FileText size={15} className={`mt-0.5 shrink-0 ${format === 'md' ? 'text-zinc-900' : 'text-zinc-400'}`}/>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[13px] font-medium text-zinc-900">Markdown <span className="font-mono text-[11px] text-zinc-400">.md</span></span>
                    <span aria-hidden="true" className={`grid h-3.5 w-3.5 shrink-0 place-items-center rounded-full border ${format === 'md' ? 'border-zinc-900' : 'border-zinc-300'}`}>
                      {format === 'md' && <span className="h-1.5 w-1.5 rounded-full bg-zinc-900"/>}
                    </span>
                  </div>
                  <div className="mt-0.5 text-[11.5px] leading-4 text-zinc-500">
                    {L('便于阅读，适合直接附到 GitHub Issue', 'Human-readable report ready for GitHub Issues')}
                  </div>
                </div>
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={format === 'json'}
                data-testid="trace-format-json"
                onClick={() => setFormat('json')}
                className={`flex w-full min-w-0 items-start gap-2.5 rounded-xl border px-3 py-2.5 text-left active:scale-[.99] ${
                  format === 'json'
                    ? 'border-zinc-900 bg-zinc-50 ring-1 ring-zinc-900/15'
                    : 'border-zinc-200 bg-white hover:border-zinc-300 hover:bg-zinc-50/50'
                }`}
              >
                <FileCode2 size={15} className={`mt-0.5 shrink-0 ${format === 'json' ? 'text-zinc-900' : 'text-zinc-400'}`}/>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[13px] font-medium text-zinc-900">JSON <span className="font-mono text-[11px] text-zinc-400">.json</span></span>
                    <span aria-hidden="true" className={`grid h-3.5 w-3.5 shrink-0 place-items-center rounded-full border ${format === 'json' ? 'border-zinc-900' : 'border-zinc-300'}`}>
                      {format === 'json' && <span className="h-1.5 w-1.5 rounded-full bg-zinc-900"/>}
                    </span>
                  </div>
                  <div className="mt-0.5 text-[11.5px] leading-4 text-zinc-500">
                    {L('包含 schemaVersion，便于程序分析与对比', 'Includes schemaVersion for programmatic analysis')}
                  </div>
                </div>
              </button>
            </div>
          </div>

          {/* Redaction & Business Review Notice */}
          <div
            data-testid="trace-export-redaction-notice"
            className="rounded-xl border border-amber-200 bg-amber-50/80 px-3.5 py-3 text-[12px] leading-5 text-amber-900 dark:text-amber-200"
          >
            <div className="flex items-start gap-2">
              <ShieldCheck size={15} className="mt-0.5 shrink-0 text-amber-700 dark:text-amber-300"/>
              <div className="min-w-0 flex-1 space-y-1">
                <div className="font-semibold text-amber-950 dark:text-amber-100">
                  {L('已默认脱敏，导出前请自行检查是否包含敏感业务内容', 'Redacted by default — please check for sensitive business content before sharing')}
                </div>
                <p className="m-0 text-[11.5px] leading-4 text-amber-800 dark:text-amber-200/90">
                  {L(
                    '系统会自动移除访问令牌（Bearer / v1. / sk- / ghp_ / 飞书 Token 等）、Authorization、Cookie、App Secret、敏感环境变量及带凭证 URL，并对提示词、嵌套工具入参/输出、错误文本和附件元数据递归生效。导出仅保存至本机浏览器，绝不自动上传或发送。',
                    'Access tokens (Bearer / v1. / sk- / ghp_ / Lark tokens), Authorization, Cookie, App Secret, sensitive env vars, and credentialed URLs are stripped recursively across prompts, nested tool inputs/outputs, errors, and attachment metadata. Files download locally only and are never uploaded or sent automatically.'
                  )}
                </p>
              </div>
            </div>
          </div>

          {error && (
            <div role="alert" className="flex items-start gap-2 rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-[12px] text-red-700 dark:text-red-300">
              <AlertTriangle size={14} className="mt-0.5 shrink-0"/>
              <span className="min-w-0 flex-1 break-words">{error}</span>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-zinc-100 px-4 py-3 sm:px-5">
          <button
            type="button"
            disabled={downloading}
            onClick={onClose}
            className="ui-press inline-flex h-8 items-center rounded-lg border border-zinc-200 bg-white px-3 text-[12.5px] font-medium text-zinc-700 hover:bg-zinc-50 disabled:opacity-40"
          >
            {L('取消', 'Cancel')}
          </button>
          <button
            ref={downloadBtnRef}
            type="button"
            data-testid="trace-export-download-btn"
            disabled={!canDownload}
            onClick={() => void handleDownload()}
            className="ui-press inline-flex h-8 items-center gap-1.5 rounded-lg bg-zinc-900 px-3.5 text-[12.5px] font-medium text-white hover:bg-zinc-700 disabled:cursor-not-allowed disabled:opacity-40"
          >
            {downloading ? <LoaderCircle size={13} className="animate-spin"/> : <Download size={13}/>}
            <span>
              {downloading
                ? L('正在导出…', 'Exporting…')
                : format === 'json'
                  ? L('下载 JSON Trace', 'Download JSON Trace')
                  : L('下载 Markdown Trace', 'Download Markdown Trace')}
            </span>
          </button>
        </div>
      </div>
    </div>
  );
}
