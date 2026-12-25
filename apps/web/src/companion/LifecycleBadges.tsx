import { Hourglass } from 'lucide-react';
import type { AssistantLifecycleLight } from '../api';
import { HoverTooltip } from '../HoverTooltip';
import { generationLabel, handoffFlagVisible, handoffInvite, stageChipPresentation, stageLabel } from './lifecycle-model';
import { useCompanionStore } from './companion-store';
import { useBi } from '../i18n';

/**
 * 「第 2 代 · 资深」：主会话标题栏用完整写法；侧栏卡片地方窄，compact 只写阶段（「资深」），代数放进提示。
 * 区分「历史峰值老年（无待处理提议）」与「当前存在待确认交接提议」（徽章带轻提示点与明确 tooltip）。
 * 旧服务端没有血缘时只显示 role。
 */
export function StageChip({ lifecycle, role, compact = false }: { lifecycle?: AssistantLifecycleLight; role?: string; compact?: boolean }) {
  const cat = lifecycle?.cat;
  if (!cat) return role ? <span className="ui-stage-chip">{role}</span> : null;
  const presentation = stageChipPresentation(lifecycle, role);
  const label = compact ? stageLabel[cat.lifeStage] : `${generationLabel(cat.generation)} · ${stageLabel[cat.lifeStage]}`;
  return <HoverTooltip content={presentation.tooltip}>
    <span
      className="ui-stage-chip"
      data-stage={cat.lifeStage}
      data-handoff-pending={presentation.pendingProposal ? 'true' : undefined}
      data-peak-only={presentation.peakElderWithoutProposal ? 'true' : undefined}
    >
      {presentation.pendingProposal && <span className="ui-stage-chip-dot" aria-hidden="true"/>}
      {label}
    </span>
  </HoverTooltip>;
}

/** 指标真到了交接档、有提议摆在用户面前：角标「该交接了」，点开交接仪式。用户自己提前发起的不算。 */
export function HandoffFlag({ lifecycle, name, compact = false, className }: { lifecycle?: AssistantLifecycleLight; name: string; compact?: boolean; className?: string }) {
  const L = useBi();
  const handoff = lifecycle?.handoff;
  if (!handoff || !handoffFlagVisible(handoff)) return null;
  return <HoverTooltip content={handoffInvite(lifecycle?.cat?.lifeStage, name)}>
    <button type="button" className={className ? `ui-handoff-flag ${className}` : 'ui-handoff-flag'} data-compact={compact || undefined} onClick={event => { event.stopPropagation(); useCompanionStore.getState().openCeremony(handoff.id); }} onKeyDown={event => event.stopPropagation()} aria-label={L("该交接了：打开交接仪式", "Ready for handover: open ceremony")}>
      <Hourglass size={10}/>{compact ? null : L("该交接了", "Handover Due")}
    </button>
  </HoverTooltip>;
}
