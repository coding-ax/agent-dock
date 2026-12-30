import { ArrowUpRight, Hourglass, LoaderCircle } from 'lucide-react';
import type { AssistantLifecycleLight } from '../api';
import { HoverTooltip } from '../HoverTooltip';
import { generationLabel, handoffFlagVisible, handoffInvite, stageChipPresentation, stageLabel } from './lifecycle-model';
import { useCompanionStore } from './companion-store';
import { useBi } from '../i18n';

/**
 * 「第 2 代 · 资深」：主会话标题栏用完整写法；侧栏卡片地方窄，compact 只写阶段（「资深」），代数放进提示。
 * 进入老年阶段（含历史峰值无提议态）或存在待确认/进行中交接时，徽标本身升级为可键盘聚焦的直达按钮，
 * 点击直接打开交接仪式确认页（不会跳过确认直接归档）；旧服务端没有血缘时只显示 role。
 */
export function StageChip({
  lifecycle,
  role,
  compact = false,
  narrow = false,
  interactive = true,
  showActionHint = true,
  testId,
  onAction
}: {
  lifecycle?: AssistantLifecycleLight;
  role?: string;
  compact?: boolean;
  /** 侧栏窄卡场景：英文态下省略重复阶段词，优先把宽度留给小猫名字与「Handover」动作。 */
  narrow?: boolean;
  interactive?: boolean;
  showActionHint?: boolean;
  testId?: string;
  onAction?: (handoffId?: string) => void;
}) {
  const cat = lifecycle?.cat;
  if (!cat) return role ? <span data-testid={testId} className="ui-stage-chip">{role}</span> : null;
  const presentation = stageChipPresentation(lifecycle, role);
  const label = compact ? stageLabel[cat.lifeStage] : `${generationLabel(cat.generation)} · ${stageLabel[cat.lifeStage]}`;
  const isButton = interactive && presentation.actionable;
  const showHint = isButton && showActionHint && Boolean(presentation.actionHint);
  // 侧栏窄卡在英文下 `Elder · Handover` 约 122px 会挤截小猫名字；直接展示动作词 `Handover ↗`（72px），阶段仍由紫色样式、aria-label 与 tooltip 承载。
  const compactActionOnly = Boolean(narrow && showHint && presentation.actionHint && /^[A-Za-z\s]+$/.test(presentation.actionHint));

  const inner = <>
    {presentation.pendingProposal && <span className="ui-stage-chip-dot" aria-hidden="true"/>}
    {presentation.runningHandoff && <LoaderCircle size={10} className="shrink-0 animate-spin" aria-hidden="true"/>}
    {compactActionOnly ? (
      <>
        <span className="ui-stage-chip-cta">{presentation.actionHint}</span>
        <ArrowUpRight size={10} className="ui-stage-chip-arrow" aria-hidden="true"/>
      </>
    ) : (
      <>
        <span>{label}</span>
        {showHint && <>
          <span className="ui-stage-chip-sep" aria-hidden="true">·</span>
          <span className="ui-stage-chip-cta">{presentation.actionHint}</span>
          <ArrowUpRight size={10} className="ui-stage-chip-arrow" aria-hidden="true"/>
        </>}
      </>
    )}
  </>;

  if (isButton) {
    return <HoverTooltip content={presentation.tooltip}>
      <button
        type="button"
        data-testid={testId}
        className="ui-stage-chip ui-stage-chip-action"
        data-stage={cat.lifeStage}
        data-actionable="true"
        data-handoff-pending={presentation.pendingProposal ? 'true' : undefined}
        data-handoff-running={presentation.runningHandoff ? 'true' : undefined}
        data-peak-only={presentation.peakElderWithoutProposal ? 'true' : undefined}
        aria-label={presentation.ariaLabel}
        onClick={event => {
          event.stopPropagation();
          if (onAction) onAction(presentation.ceremonyHandoffId);
          else useCompanionStore.getState().openCeremony(presentation.ceremonyHandoffId);
        }}
        onKeyDown={event => {
          if (event.key === 'Enter' || event.key === ' ') event.stopPropagation();
        }}
      >
        {inner}
      </button>
    </HoverTooltip>;
  }

  return <HoverTooltip content={presentation.tooltip}>
    <span
      data-testid={testId}
      className="ui-stage-chip"
      data-stage={cat.lifeStage}
      data-handoff-pending={presentation.pendingProposal ? 'true' : undefined}
      data-peak-only={presentation.peakElderWithoutProposal ? 'true' : undefined}
    >
      {inner}
    </span>
  </HoverTooltip>;
}

/** 指标真到了交接档、有提议摆在用户面前：角标「该交接了」，点开交接仪式。用户自己提前发起的不算。 */
export function HandoffFlag({ lifecycle, name, compact = false, className }: { lifecycle?: AssistantLifecycleLight; name: string; compact?: boolean; className?: string }) {
  const L = useBi();
  const handoff = lifecycle?.handoff;
  if (!handoff || !handoffFlagVisible(handoff)) return null;
  return <HoverTooltip content={handoffInvite(lifecycle?.cat?.lifeStage, name)}>
    <button
      type="button"
      className={className ? `ui-handoff-flag ${className}` : 'ui-handoff-flag'}
      data-compact={compact || undefined}
      onClick={event => { event.stopPropagation(); useCompanionStore.getState().openCeremony(handoff.id); }}
      onKeyDown={event => { if (event.key === 'Enter' || event.key === ' ') event.stopPropagation(); }}
      aria-label={L("该交接了：打开交接仪式", "Ready for handover: open ceremony")}
    >
      <Hourglass size={10}/>{compact ? null : L("该交接了", "Handover Due")}
    </button>
  </HoverTooltip>;
}
