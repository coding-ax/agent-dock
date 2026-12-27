import { useEffect, useRef, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { ChevronDown, Folder, LoaderCircle, PawPrint, X } from 'lucide-react';
import { Disclosure } from '../Disclosure';
import { api, type Agent, type AssistantTask, type Session } from '../api';
import { AgentIcon } from '../AgentIcon';
import { sessionLabel, workspaceLabel } from '../session-groups';
import { sessionStateLabel, stateTone } from '../session-states';
import { ConfirmDialog } from '../ui-controls';
import { useModalFocusTrap } from '../useModalFocusTrap';
import { useBi, useLocale } from '../i18n';
import { Kitten } from './Kitten';
import { buildAdoptPayload } from './adopt-model';
import { useCompanion } from './useCompanion';
import { useCompanionStore } from './companion-store';

/**
 * 轻量「交给小猫接管」弹窗：
 * - 默认预填会话标题；交接目标与验收标准皆为选填，不填任何内容也能一键接管；
 * - 接管后立即刷新 assistant-state、boards 与 sessions，小猫会在首次督办中读取上下文接手。
 */
export function AdoptSessionDialog({
  session,
  agent,
  onClose,
  onAdopted
}: {
  session: Session;
  agent?: Agent;
  onClose(): void;
  onAdopted?(task: AssistantTask): void;
}) {
  const L = useBi();
  const locale = useLocale();
  const qc = useQueryClient();
  const companion = useCompanion();
  const companionName = companion.name;
  const defaultTitle = sessionLabel(session, agent?.name);
  const [title, setTitle] = useState(defaultTitle);
  const [notes, setNotes] = useState('');
  const [doneWhenText, setDoneWhenText] = useState('');
  const [detailsOpen, setDetailsOpen] = useState(false);
  const panelRef = useRef<HTMLDivElement>(null);
  const submitBtnRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    setTitle(sessionLabel(session, agent?.name));
    setNotes('');
    setDoneWhenText('');
  }, [session.id]);

  const adopt = useMutation({
    mutationFn: () => api.assistantAdoptSession(buildAdoptPayload({
      sessionId: session.id,
      title,
      notes,
      doneWhenText
    })),
    onSuccess: result => {
      void qc.invalidateQueries({ queryKey: ['assistant-state'] });
      void qc.invalidateQueries({ queryKey: ['boards'] });
      void qc.invalidateQueries({ queryKey: ['board'] });
      void qc.invalidateQueries({ queryKey: ['sessions'] });
      useCompanionStore.getState().markRecent('dispatched');
      onAdopted?.(result.task);
      onClose();
    }
  });

  useModalFocusTrap({
    panel: panelRef,
    initial: submitBtnRef,
    dismissible: !adopt.isPending,
    onDismiss: onClose
  });

  const handleSubmit = (event?: React.FormEvent) => {
    event?.preventDefault();
    if (adopt.isPending) return;
    adopt.mutate();
  };

  return (
    <div
      className="ui-overlay fixed inset-0 z-50 grid place-items-center bg-scrim/35 p-3 sm:p-4"
      onMouseDown={event => {
        if (!adopt.isPending && event.currentTarget === event.target) onClose();
      }}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="adopt-session-dialog-title"
        data-testid="adopt-session-dialog"
        className="ui-dialog flex max-h-[90dvh] w-full max-w-[460px] flex-col overflow-hidden rounded-2xl border border-zinc-200 bg-white shadow-[0_28px_90px_rgba(24,24,27,.24)]"
      >
        {/* Header */}
        <div className="flex items-start gap-3 border-b border-zinc-100 px-4 pb-3.5 pt-4 sm:px-5">
          <span className="mt-0.5 shrink-0">
            <Kitten variant="face" size={34} mood="curious" stage={companion.stage} collar interactive={false} label={companionName}/>
          </span>
          <div className="min-w-0 flex-1">
            <h2 id="adopt-session-dialog-title" className="text-[15.5px] font-semibold leading-snug tracking-[-.01em] text-zinc-900">
              {L(`交给 ${companionName} 接管`, `Hand over to ${companionName}`)}
            </h2>
            <p className="mt-0.5 text-[12px] leading-5 text-zinc-500">
              {L(
                `交给 ${companionName} 持续跟进，保留全部对话记录；你仍可随时在这里发言。`,
                `Hands this conversation over to ${companionName} with full history intact. You can still reply anytime.`
              )}
            </p>
          </div>
          <button
            type="button"
            disabled={adopt.isPending}
            onClick={onClose}
            aria-label={L('关闭弹窗', 'Close dialog')}
            className="grid h-7 w-7 shrink-0 place-items-center rounded-lg text-zinc-400 transition-colors hover:bg-zinc-100 hover:text-zinc-700 disabled:opacity-40"
          >
            <X size={15}/>
          </button>
        </div>

        {/* Body */}
        <form onSubmit={handleSubmit} className="flex min-h-0 flex-1 flex-col">
          <div className="min-h-0 flex-1 space-y-3.5 overflow-y-auto px-4 py-4 sm:px-5">
            {/* Session summary strip */}
            <div className="flex min-w-0 items-center gap-2.5 rounded-xl border border-zinc-200/80 bg-zinc-50 px-3 py-2">
              <AgentIcon agentId={session.agentId} agentName={agent?.name} size={16} className="shrink-0"/>
              <div className="min-w-0 flex-1">
                <div className="flex min-w-0 items-center gap-1.5">
                  <span className="truncate text-[13px] font-medium text-zinc-800">{defaultTitle}</span>
                  <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${stateTone[session.state] ?? 'bg-zinc-400'}`}/>
                  <span className="shrink-0 text-[11px] text-zinc-500">{sessionStateLabel(session.state, session.interruptIntent, locale)}</span>
                </div>
                <div className="mt-0.5 flex min-w-0 items-center gap-2 text-[11px] text-zinc-500">
                  <span className="inline-flex min-w-0 items-center gap-1 truncate">
                    <Folder size={11} className="shrink-0"/>
                    <span className="truncate">{workspaceLabel(session.cwd)}</span>
                  </span>
                </div>
              </div>
            </div>

            {/* 按需展开补充交接要求（默认零表单直接一键接管，去掉道歉黄条） */}
            <div>
              <button
                type="button"
                data-testid="adopt-session-details-toggle"
                aria-expanded={detailsOpen}
                disabled={adopt.isPending}
                onClick={() => setDetailsOpen(open => !open)}
                className="inline-flex items-center gap-1 rounded-md py-0.5 text-[12px] font-medium text-zinc-500 transition-colors hover:text-zinc-900 disabled:opacity-50"
              >
                <ChevronDown size={13} className={`transition-transform duration-200 ${detailsOpen ? 'rotate-180' : ''}`}/>
                <span>{L('补充交接要求（可选）', 'Add handover details (optional)')}</span>
              </button>
              <Disclosure open={detailsOpen}>
                <div className="mt-3 space-y-3 border-t border-zinc-100 pt-3">
                  <div>
                    <label htmlFor="adopt-session-title" className="mb-1 block text-[12px] font-medium text-zinc-700">
                      {L('子任务标题', 'Task Title')}
                    </label>
                    <input
                      id="adopt-session-title"
                      data-testid="adopt-session-title-input"
                      type="text"
                      maxLength={120}
                      value={title}
                      disabled={adopt.isPending}
                      onChange={event => setTitle(event.target.value)}
                      placeholder={L('默认沿用当前会话标题', 'Defaults to current session title')}
                      className="ui-field h-9 w-full rounded-lg border border-zinc-200 bg-white px-3 text-[13px] text-zinc-900 outline-none transition-colors placeholder:text-zinc-400 focus:border-zinc-400"
                    />
                  </div>

                  <div>
                    <label htmlFor="adopt-session-notes" className="mb-1 block text-[12px] font-medium text-zinc-700">
                      {L('交接说明', 'Handover Notes')}
                    </label>
                    <textarea
                      id="adopt-session-notes"
                      data-testid="adopt-session-notes-input"
                      rows={3}
                      value={notes}
                      disabled={adopt.isPending}
                      onChange={event => setNotes(event.target.value)}
                      onKeyDown={event => {
                        if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
                          event.preventDefault();
                          handleSubmit();
                        }
                      }}
                      placeholder={L(
                        '补充当前背景、期望结果或注意事项…',
                        'Add goals, context, or constraints…'
                      )}
                      className="ui-field w-full resize-none rounded-lg border border-zinc-200 bg-white px-3 py-2 text-[13px] leading-5 text-zinc-900 outline-none transition-colors placeholder:text-zinc-400 focus:border-zinc-400"
                    />
                  </div>

                  <div>
                    <label htmlFor="adopt-session-done-when" className="mb-1 block text-[12px] font-medium text-zinc-700">
                      {L('验收标准（每行一条）', 'Acceptance Criteria (one per line)')}
                    </label>
                    <textarea
                      id="adopt-session-done-when"
                      data-testid="adopt-session-done-when-input"
                      rows={2}
                      value={doneWhenText}
                      disabled={adopt.isPending}
                      onChange={event => setDoneWhenText(event.target.value)}
                      onKeyDown={event => {
                        if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
                          event.preventDefault();
                          handleSubmit();
                        }
                      }}
                      placeholder={L(
                        '每行写一条可验证的完成标准',
                        'One verifiable criterion per line'
                      )}
                      className="ui-field w-full resize-none rounded-lg border border-zinc-200 bg-white px-3 py-2 text-[13px] leading-5 text-zinc-900 outline-none transition-colors placeholder:text-zinc-400 focus:border-zinc-400"
                    />
                  </div>
                </div>
              </Disclosure>
            </div>

            {adopt.error && (
              <div role="alert" className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-[12px] leading-5 text-red-700">
                {adopt.error instanceof Error ? adopt.error.message : String(adopt.error)}
              </div>
            )}
          </div>

          {/* Footer */}
          <div className="flex items-center justify-end gap-2 border-t border-zinc-100 bg-zinc-50/70 px-4 py-3 sm:px-5">
            <button
              type="button"
              disabled={adopt.isPending}
              onClick={onClose}
              className="ui-press inline-flex h-9 items-center justify-center rounded-lg border border-zinc-200 bg-white px-3.5 text-[13px] font-medium text-zinc-700 transition-colors hover:bg-zinc-100 disabled:opacity-40"
            >
              {L('取消', 'Cancel')}
            </button>
            <button
              ref={submitBtnRef}
              type="submit"
              data-testid="adopt-session-submit"
              disabled={adopt.isPending}
              className="ui-press inline-flex h-9 items-center justify-center gap-1.5 rounded-lg bg-accent px-4 text-[13px] font-medium text-accent-fg transition-opacity hover:opacity-90 disabled:opacity-50"
            >
              {adopt.isPending ? <LoaderCircle size={14} className="animate-spin"/> : <PawPrint size={14}/>}
              <span>{adopt.isPending ? L('接管中…', 'Handing over…') : L(`交给 ${companionName}`, `Hand over to ${companionName}`)}</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

/** 二次确认「解除小猫接管」弹窗：解绑便签回归普通会话，不删历史对话。 */
export function ReleaseSessionDialog({
  open,
  task,
  sessionTitle,
  companionName,
  onClose,
  onReleased
}: {
  open: boolean;
  task?: AssistantTask;
  sessionTitle: string;
  companionName: string;
  onClose(): void;
  onReleased?(): void;
}) {
  const L = useBi();
  const qc = useQueryClient();
  const release = useMutation({
    mutationFn: async () => {
      if (!task) throw new Error(L('没有可解除接管的便签', 'No linked note to release'));
      return api.assistantReleaseTask(task.id);
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['assistant-state'] });
      void qc.invalidateQueries({ queryKey: ['boards'] });
      void qc.invalidateQueries({ queryKey: ['board'] });
      void qc.invalidateQueries({ queryKey: ['sessions'] });
      onReleased?.();
      onClose();
    }
  });

  useEffect(() => {
    if (!open) release.reset();
  }, [open]);

  return (
    <ConfirmDialog
      open={open && Boolean(task)}
      tone="warning"
      title={L('解除小猫接管？', 'Release from Companion?')}
      description={L(
        `确认后，对话「${sessionTitle}」将回归普通对话，不再由 ${companionName} 跟进。原有历史记录与工作目录都会完整保留。`,
        `Returns "${sessionTitle}" to a normal conversation no longer followed by ${companionName}. All history and workspace state remain intact.`
      )}
      confirmLabel={L('确认解除', 'Release')}
      busy={release.isPending}
      error={release.error instanceof Error ? release.error.message : undefined}
      onCancel={() => { if (!release.isPending) onClose(); }}
      onConfirm={() => release.mutate()}
    />
  );
}
