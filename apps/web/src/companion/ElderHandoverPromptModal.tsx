import { useRef, useState } from 'react';
import { Checkbox } from 'antd';
import { CircleAlert, LoaderCircle, PawPrint, ShieldCheck, X } from 'lucide-react';
import type { AssistantLifecycleLight } from '../api';
import { useBi } from '../i18n';
import { useModalFocusTrap } from '../useModalFocusTrap';
import { Kitten } from './Kitten';
import {
  agePercent,
  formatCompactTokenMetric,
  formatReason,
  generationLabel,
  stageLabel
} from './lifecycle-model';

export interface ElderHandoverPromptModalProps {
  open: boolean;
  catName: string;
  lifecycle: AssistantLifecycleLight;
  submitting?: boolean;
  error?: string;
  onHandover(): void;
  onSkip(options: { snooze10: boolean }): void;
  onDismiss(): void;
}

/**
 * 老年阶段「每轮主人发起前」轻量交接提醒弹窗（Issue #194）：
 * - 在主会话进入老年且不在 10 轮免打扰窗口时，于发送前拦截一次并保留草稿/引用/附件不丢失；
 * - 清晰呈现老年判定依据与记忆保留/提炼定心丸文案；
 * - 提供「立即交接」「这次跳过」及底部「最近 10 轮主人消息不再提醒」勾选（使用 AntD Checkbox，零原生控件）。
 */
export function ElderHandoverPromptModal({
  open,
  catName,
  lifecycle,
  submitting = false,
  error,
  onHandover,
  onSkip,
  onDismiss
}: ElderHandoverPromptModalProps) {
  const L = useBi();
  const [snooze10, setSnooze10] = useState(false);
  const panelRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);

  useModalFocusTrap({
    panel: panelRef,
    initial: closeRef,
    dismissible: open && !submitting,
    onDismiss
  });

  if (!open) return null;

  const cat = lifecycle.cat;
  const elderNag = lifecycle.elderNag;
  const generation = cat?.generation ?? 1;
  const percent = agePercent(cat?.peakAgeScore);
  const windowTurns = elderNag?.windowTurns ?? 10;
  const reasons = elderNag?.reasons?.length
    ? elderNag.reasons
    : (lifecycle.reasons ?? []).filter(reason => reason.level === 'handoff');
  const metrics = lifecycle.metrics;

  const metricPills: string[] = [];
  if (metrics) {
    metricPills.push(L(`主会话 ${metrics.rounds} 轮`, `${metrics.rounds} main turns`));
    if (metrics.totalTurns !== undefined && metrics.totalTurns > metrics.rounds) {
      metricPills.push(L(`总计 ${metrics.totalTurns} 轮（含系统）`, `${metrics.totalTurns} total turns`));
    }
    if (metrics.totalTokens !== undefined && metrics.totalTokens > 0) {
      metricPills.push(L(`累计 ${formatCompactTokenMetric(metrics.totalTokens)}`, `${formatCompactTokenMetric(metrics.totalTokens)} tokens`));
    }
    if (metrics.contextPercent !== undefined) {
      metricPills.push(L(`上下文 ${Math.round(metrics.contextPercent)}%`, `Context ${Math.round(metrics.contextPercent)}%`));
    }
    if (metrics.compactions > 0) {
      metricPills.push(L(`压缩 ${metrics.compactions} 次`, `${metrics.compactions}x compact`));
    }
    metricPills.push(L(`运行 ${Math.round(metrics.uptimeDays * 10) / 10} 天`, `${Math.round(metrics.uptimeDays * 10) / 10}d uptime`));
  }

  return (
    <div
      className="ui-overlay fixed inset-0 z-[70] grid place-items-center bg-scrim/35 p-2 sm:p-4"
      data-testid="elder-handover-prompt-overlay"
      onMouseDown={event => {
        if (event.currentTarget === event.target && !submitting) onDismiss();
      }}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label={L('老年阶段交接提醒', 'Elder Stage Handover Reminder')}
        data-testid="elder-handover-prompt-modal"
        className="ui-dialog flex max-h-[90dvh] w-full max-w-md flex-col overflow-hidden rounded-[16px] border border-zinc-200 bg-white shadow-[0_24px_80px_rgba(24,24,27,.24)]"
      >
        <div className="flex h-12 shrink-0 items-center gap-2 border-b border-zinc-100 px-4">
          <PawPrint size={16} className="shrink-0 text-orange-600" />
          <h2 className="truncate text-[15px] font-semibold text-zinc-900">
            {L(`「${catName}」已进入老年，建议先交接`, `"${catName}" is in Elder stage`)}
          </h2>
          <button
            ref={closeRef}
            type="button"
            disabled={submitting}
            onClick={onDismiss}
            aria-label={L('关闭（草稿会保留）', 'Close (draft stays intact)')}
            className="ml-auto grid h-8 w-8 shrink-0 place-items-center rounded-lg text-zinc-400 hover:bg-zinc-100 hover:text-zinc-800 disabled:opacity-40"
          >
            <X size={16} />
          </button>
        </div>

        <div className="min-h-0 flex-1 space-y-3.5 overflow-y-auto px-5 py-4 text-[13px] leading-6 text-zinc-700">
          <div className="flex items-center gap-3.5">
            <div className="shrink-0">
              <Kitten size={54} stage="elder" mood="idle" collar interactive={false} />
            </div>
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="ui-stage-chip" data-stage="elder">
                  {generationLabel(generation)} · {stageLabel.elder}
                </span>
                <span className="text-[12px] font-medium tabular-nums text-zinc-500">
                  {L(`老化度 ${percent}%`, `${percent}% lifecycle load`)}
                </span>
              </div>
              <p className="mt-1 text-[13px] leading-5 text-zinc-700">
                {L(
                  '当前主会话上下文已较重，趁现在交接给下一代，后续对话和派活会更轻快准确。',
                  'This main session has accumulated heavy history. Handing over now keeps replies and delegation fast and sharp.'
                )}
              </p>
            </div>
          </div>

          {(reasons.length > 0 || metricPills.length > 0) && (
            <div className="space-y-1.5">
              {reasons.length > 0 && (
                <ul className="flex flex-wrap gap-1.5" aria-label={L('判定依据', 'Handover reasons')}>
                  {reasons.map(reason => (
                    <li
                      key={reason.metric}
                      className="rounded-full bg-orange-50 px-2.5 py-0.5 text-[12px] font-medium text-orange-700"
                    >
                      {formatReason(reason)}
                    </li>
                  ))}
                </ul>
              )}
              {metricPills.length > 0 && (
                <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[12px] leading-5 text-zinc-500">
                  {metricPills.map((item, idx) => (
                    <span key={item} className="inline-flex items-center gap-2 whitespace-nowrap">
                      {idx > 0 && <span aria-hidden="true" className="text-zinc-300">·</span>}
                      <span>{item}</span>
                    </span>
                  ))}
                </div>
              )}
            </div>
          )}

          <div
            data-testid="elder-memory-reassurance"
            className="flex items-start gap-2.5 rounded-xl border border-emerald-200/80 bg-emerald-50/70 px-3.5 py-2.5 text-[12.5px] leading-5 text-emerald-900"
          >
            <ShieldCheck size={16} className="mt-0.5 shrink-0 text-emerald-600" />
            <p className="m-0">
              {L(
                '交接会保留并提炼之前的信息：任务、便签、文件引用、要点与对话摘要都会进入交接包，下一代无缝接续；旧主会话归档为只读，随时可回看。',
                'Handover preserves and distills prior context: active tasks, sticky notes, file references, key points, and conversation summaries enter the handover package for seamless continuation, while the previous session stays archived read-only.'
              )}
            </p>
          </div>

          <div className="pt-0.5">
            <Checkbox
              checked={snooze10}
              disabled={submitting}
              onChange={event => setSnooze10(event.target.checked)}
              className="ui-elder-snooze-check"
              data-testid="elder-snooze-10-checkbox"
            >
              <span className="text-[12.5px] text-zinc-700">
                {L(
                  `最近 ${windowTurns} 轮主人消息不再提醒（含本轮，系统与定时任务不计入，第 ${windowTurns + 1} 轮恢复）`,
                  `Don't remind for the next ${windowTurns} owner messages (includes this turn; system & scheduled turns excluded; resumes on turn ${windowTurns + 1})`
                )}
              </span>
            </Checkbox>
          </div>

          {error && (
            <div className="flex items-start gap-1.5 rounded-lg border border-red-200 bg-red-50 px-2.5 py-2 text-[12px] leading-5 text-red-700">
              <CircleAlert size={14} className="mt-0.5 shrink-0" />
              <span>{error}</span>
            </div>
          )}
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-2 border-t border-zinc-100 px-4 py-3">
          <button
            type="button"
            disabled={submitting}
            onClick={() => onSkip({ snooze10 })}
            data-testid="elder-prompt-skip-btn"
            className="inline-flex h-10 items-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-3.5 text-[13px] font-medium text-zinc-700 hover:bg-zinc-50 disabled:opacity-40 sm:h-9"
          >
            {submitting && <LoaderCircle size={13} className="animate-spin" />}
            {L('这次跳过', 'Skip This Turn')}
          </button>
          <button
            type="button"
            disabled={submitting}
            onClick={onHandover}
            data-testid="elder-prompt-handover-btn"
            className="ml-auto inline-flex h-10 items-center gap-1.5 rounded-full bg-zinc-900 px-4 text-[13px] font-medium text-white hover:bg-zinc-700 disabled:opacity-40 sm:h-9"
          >
            <PawPrint size={14} />
            {L('立即交接', 'Hand Over Now')}
          </button>
        </div>
      </div>
    </div>
  );
}
