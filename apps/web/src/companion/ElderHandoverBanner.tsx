import { useEffect, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { ArrowRight, Hourglass, LoaderCircle, X } from 'lucide-react';
import { api, type AssistantLifecycleLight, type AssistantState } from '../api';
import { Disclosure } from '../Disclosure';
import { HoverTooltip } from '../HoverTooltip';
import { useBi } from '../i18n';
import { useCompanionStore } from './companion-store';
import { elderBannerState, formatReason, type ElderBannerModel } from './lifecycle-model';
import { useCompanion } from './useCompanion';

export interface ElderHandoverBannerViewProps {
  catName: string;
  model: ElderBannerModel;
  open: boolean;
  snoozing?: boolean;
  error?: string;
  onOpenCeremony(): void;
  onSnooze?(): void;
  onDismiss?(): void;
}

/**
 * 主会话顶部轻量交接提示横幅（纯展示视图，便于单测与双语回归）：
 * - 进入老年（含历史峰值无提议态）、有待确认交接提议或交接进行中时单行自然浮现；
 * - 主 CTA 直接打开交接仪式确认页（绝不跳过确认直接归档）；
 * - 复用服务端 10 轮主人消息免打扰机制，并与全站未读圆点共享已读/收起态（绝不压制待确认提议的更强提示）。
 */
export function ElderHandoverBannerView({
  catName,
  model,
  open,
  snoozing = false,
  error,
  onOpenCeremony,
  onSnooze,
  onDismiss
}: ElderHandoverBannerViewProps) {
  const L = useBi();
  const mode = model.mode ?? 'elder';
  const isRunning = mode === 'running';
  const isProposed = mode === 'proposed';

  const message = isRunning
    ? L(`「${catName}」正在进行交接仪式`, `Handover ceremony in progress for "${catName}"`)
    : isProposed
      ? L(`「${catName}」已有待确认的交接提议`, `Handover proposal ready for "${catName}"`)
      : L(`「${catName}」已进入老年，建议交接给下一代`, `"${catName}" reached Elder stage — ready for handover`);

  const ctaLabel = isRunning
    ? L('查看进度', 'View Progress')
    : isProposed
      ? L('查看交接提议', 'Review Proposal')
      : L('交接给下一代', 'Hand Over');

  const topReasons = model.reasons.slice(0, 2);

  return (
    <Disclosure open={open} unmountOnClose>
      <div
        role="region"
        aria-label={L('老年阶段交接入口', 'Elder stage handover banner')}
        data-testid="elder-handover-banner"
        data-mode={mode}
        data-cue={model.cueKind}
        className="ui-elder-banner"
      >
        <div className="ui-elder-banner-lead flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1">
          <span className="ui-elder-banner-icon" aria-hidden="true">
            {isRunning ? <LoaderCircle size={13} className="animate-spin"/> : <Hourglass size={13}/>}
          </span>
          <span className="min-w-0 flex-1 text-[12.5px] font-medium leading-5 text-zinc-800 sm:flex-initial">
            {message}
          </span>
          {topReasons.length > 0 && (
            <span className="hidden items-center gap-1.5 sm:inline-flex">
              {topReasons.map(reason => (
                <span key={reason.metric} className="ui-elder-banner-reason">
                  {formatReason(reason)}
                </span>
              ))}
            </span>
          )}
          {error && (
            <span role="alert" className="text-[12px] text-danger">
              {error}
            </span>
          )}
        </div>
        <div className="ui-elder-banner-actions flex shrink-0 flex-wrap items-center gap-1.5">
          {model.canSnooze && onSnooze && (
            <button
              type="button"
              disabled={snoozing}
              onClick={onSnooze}
              data-testid="elder-banner-snooze-btn"
              className="ui-elder-banner-snooze"
            >
              {snoozing && <LoaderCircle size={12} className="animate-spin"/>}
              <span>{L(`${model.snoozeTurns} 轮后再提醒`, `Snooze ${model.snoozeTurns} turns`)}</span>
            </button>
          )}
          <button
            type="button"
            disabled={snoozing}
            onClick={onOpenCeremony}
            data-testid="elder-banner-handover-btn"
            className="ui-elder-banner-cta"
          >
            <span>{ctaLabel}</span>
            <ArrowRight size={12} aria-hidden="true"/>
          </button>
          {!isRunning && onDismiss && (
            <HoverTooltip content={L('暂时收起（点「老年」徽标仍可随时交接）', 'Hide for now (you can still click the Elder badge anytime)')}>
              <button
                type="button"
                disabled={snoozing}
                onClick={onDismiss}
                data-testid="elder-banner-dismiss-btn"
                aria-label={L('暂时收起交接提示', 'Hide handover banner')}
                className="ui-elder-banner-close"
              >
                <X size={13}/>
              </button>
            </HoverTooltip>
          )}
        </div>
      </div>
    </Disclosure>
  );
}

/**
 * 独立订阅 useCompanion 的主会话交接横幅宿主：
 * 避免轮询把 SessionPane 整条时间线拖着重渲染。
 */
export function ElderHandoverBanner({ lifecycleOverride }: { lifecycleOverride?: AssistantLifecycleLight } = {}) {
  const L = useBi();
  const qc = useQueryClient();
  const info = useCompanion();
  const acknowledgedElderCatId = useCompanionStore(store => store.acknowledgedElderCatId);
  const lifecycle = lifecycleOverride ?? info.lifecycle;
  const model = elderBannerState(lifecycle, { acknowledgedCatId: acknowledgedElderCatId });
  const catId = model.catId;
  // 待确认提议态支持本次会话临时折叠横幅条，但不压制侧栏/顶栏的橙红未读点与「该交接了」角标。
  const [hiddenProposalId, setHiddenProposalId] = useState<string>();
  const [error, setError] = useState<string>();

  useEffect(() => {
    setError(undefined);
  }, [catId, model.handoffId]);

  const snooze = useMutation({
    mutationFn: () => api.assistantSnoozeElderNag({ turns: model.snoozeTurns }),
    onSuccess: result => {
      setError(undefined);
      // 写入服务端 10 轮暂缓后清空本地永久已读，确保第 11 轮暂缓期满时重新浮现未读圆点与横幅。
      useCompanionStore.getState().clearElderCueAck();
      if (result.elderNag) {
        qc.setQueryData<AssistantState>(['assistant-state'], current => current?.lifecycle ? {
          ...current,
          lifecycle: { ...current.lifecycle, elderNag: result.elderNag }
        } : current);
      }
      void qc.invalidateQueries({ queryKey: ['assistant-state'] });
      void qc.invalidateQueries({ queryKey: ['assistant-lifecycle'] });
    },
    onError: err => {
      setError(err instanceof Error ? err.message : L('设置暂缓失败，请重试', 'Failed to snooze. Please retry.'));
    }
  });

  const proposalTemporarilyHidden = Boolean(
    model.mode === 'proposed' && model.handoffId && hiddenProposalId === model.handoffId
  );
  const open = model.visible && !proposalTemporarilyHidden;

  if (!model.visible && !catId) return null;

  return (
    <ElderHandoverBannerView
      catName={info.name}
      model={model}
      open={open}
      snoozing={snooze.isPending}
      error={error}
      onOpenCeremony={() => {
        if (model.mode === 'elder' && catId) {
          useCompanionStore.getState().acknowledgeElderCue(catId);
        }
        useCompanionStore.getState().openCeremony(model.handoffId);
      }}
      onSnooze={model.canSnooze ? () => snooze.mutate() : undefined}
      onDismiss={model.mode === 'running' ? undefined : () => {
        if (model.mode === 'proposed' && model.handoffId) {
          setHiddenProposalId(model.handoffId);
        } else if (catId) {
          useCompanionStore.getState().acknowledgeElderCue(catId);
        }
      }}
    />
  );
}
