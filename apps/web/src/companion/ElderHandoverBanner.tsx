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

const DISMISS_PREFIX = 'agentdock:elder-banner-dismissed:';

function readDismissed(catId: string | undefined): boolean {
  if (!catId || typeof window === 'undefined') return false;
  try {
    return window.sessionStorage.getItem(`${DISMISS_PREFIX}${catId}`) === '1';
  } catch {
    return false;
  }
}

function writeDismissed(catId: string | undefined) {
  if (!catId || typeof window === 'undefined') return;
  try {
    window.sessionStorage.setItem(`${DISMISS_PREFIX}${catId}`, '1');
  } catch {
    // 隐私模式等受限存储仅退回内存态
  }
}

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
 * - 复用服务端 10 轮主人消息免打扰机制，并支持本次会话内轻收起（收起后仍可点徽标随时交接）。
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
  const lifecycle = lifecycleOverride ?? info.lifecycle;
  const model = elderBannerState(lifecycle);
  const catId = model.catId;
  const [dismissedCatId, setDismissedCatId] = useState<string | undefined>(() => (
    catId && readDismissed(catId) ? catId : undefined
  ));
  const [error, setError] = useState<string>();

  useEffect(() => {
    setDismissedCatId(catId && readDismissed(catId) ? catId : undefined);
    setError(undefined);
  }, [catId]);

  const snooze = useMutation({
    mutationFn: () => api.assistantSnoozeElderNag({ turns: model.snoozeTurns }),
    onSuccess: result => {
      setError(undefined);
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

  const isDismissed = Boolean(catId && dismissedCatId === catId && model.mode !== 'running');
  const open = model.visible && !isDismissed;

  if (!model.visible && !catId) return null;

  return (
    <ElderHandoverBannerView
      catName={info.name}
      model={model}
      open={open}
      snoozing={snooze.isPending}
      error={error}
      onOpenCeremony={() => useCompanionStore.getState().openCeremony(model.handoffId)}
      onSnooze={model.canSnooze ? () => snooze.mutate() : undefined}
      onDismiss={model.mode !== 'running' ? () => {
        writeDismissed(catId);
        setDismissedCatId(catId);
      } : undefined}
    />
  );
}
