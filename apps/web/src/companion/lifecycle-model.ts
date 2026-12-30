import type {
  AssistantLifecycleLight, HandoffOutcome, HandoffState, HandoffStepRecord, HandoffSummary, HandoffTransfer, LifeStage, LifecycleLevel,
  LifecycleMetricKey, LifecycleReason
} from '../api';
import type { BubbleTone } from './companion-model';
import { bi, localizedRecord } from '../i18n';

/**
 * 小猫的一生在网页这一侧的纯逻辑：阶段文案、仪式画面阶段、步骤进度、生命周期变化 → 气泡。
 * 与服务端 apps/server/src/assistant/lifecycle.ts 的口径一致（网页不能直接引用服务端代码）。
 */

export const LIFE_STAGES: LifeStage[] = ['kitten', 'adult', 'senior', 'elder'];
export const stageLabel: Record<LifeStage, string> = localizedRecord(
  { kitten: '幼猫', adult: '成年', senior: '资深', elder: '老年' },
  { kitten: 'Kitten', adult: 'Adult', senior: 'Senior', elder: 'Elder' }
);
/** 「现在是 X」里的说法：幼猫本身带「猫」字，其余补上。 */
export const stageCatLabel: Record<LifeStage, string> = localizedRecord(
  { kitten: '幼猫', adult: '成年猫', senior: '资深猫', elder: '老年猫' },
  { kitten: 'Kitten', adult: 'Adult Cat', senior: 'Senior Cat', elder: 'Elder Cat' }
);
export const stageBlurb: Record<LifeStage, string> = localizedRecord(
  {
    kitten: '刚接班，精神满满，什么都想试试',
    adult: '状态正好，派活验收都利索',
    senior: '经验老到，就是记忆有点沉了',
    elder: '有点累了，该考虑交接给下一代'
  },
  {
    kitten: 'Freshly adopted and eager to tackle anything',
    adult: 'In peak form — delegating and reviewing smoothly',
    senior: 'Seasoned, though memory is getting a bit heavy',
    elder: 'Getting tired — consider handing over to the next generation'
  }
);
/** 与服务端 STAGE_FLOORS 一致：年龄分到这里就进入该阶段（峰值只升不降）。 */
export const STAGE_FLOORS: Record<LifeStage, number> = { kitten: 0, adult: 0.15, senior: 0.45, elder: 0.8 };

export const generationLabel = (generation?: number) => generation ? bi(`第 ${generation} 代`, `Gen ${generation}`) : '';

export function stageBadge(cat?: { generation: number; lifeStage: LifeStage } | null): string {
  return cat ? `${generationLabel(cat.generation)} · ${stageLabel[cat.lifeStage]}` : '';
}

/** 年龄条：0–100，老年起点 0.8 之后封顶。 */
export function agePercent(peakAgeScore: number | undefined): number {
  if (!peakAgeScore || !Number.isFinite(peakAgeScore)) return 0;
  return Math.round(Math.min(1, Math.max(0, peakAgeScore)) * 100);
}

export function nextStage(stage: LifeStage): LifeStage | undefined {
  return LIFE_STAGES[LIFE_STAGES.indexOf(stage) + 1];
}

/* ---------- 指标 ---------- */

export const METRIC_KEYS: LifecycleMetricKey[] = ['rounds', 'totalTurns', 'compactions', 'events', 'contextPercent', 'totalTokens', 'openNotes', 'closedNotes', 'archivedNotes', 'uptimeDays'];
export const metricLabel: Record<LifecycleMetricKey, string> = localizedRecord(
  {
    rounds: '主会话轮次', totalTurns: '总轮次（含系统）', compactions: '上下文压缩', events: '事件段数', contextPercent: '上下文用量', totalTokens: '累计 Token', openNotes: '未关闭便签',
    closedNotes: '已完成便签', archivedNotes: '归档区便签', uptimeDays: '连续运行天数'
  },
  {
    rounds: 'Main Turns', totalTurns: 'Total Turns (incl. System)', compactions: 'Compactions', events: 'Event Segments', contextPercent: 'Context Usage', totalTokens: 'Cumulative Tokens', openNotes: 'Open Notes',
    closedNotes: 'Done Notes', archivedNotes: 'Archived Notes', uptimeDays: 'Uptime Days'
  }
);

export function formatCompactTokenMetric(value: number): string {
  if (!Number.isFinite(value) || value < 0) return '0';
  if (value < 1_000) return String(Math.round(value));
  if (value < 1_000_000) return `${(value / 1_000).toFixed(value >= 10_000 ? 0 : 1)}k`;
  return `${(value / 1_000_000).toFixed(1)}m`;
}

export function formatMetricValue(metric: LifecycleMetricKey, value: number | undefined): string {
  if (value === undefined || !Number.isFinite(value)) return '—';
  if (metric === 'contextPercent') return `${Math.round(value)}%`;
  if (metric === 'uptimeDays') return bi(`${Math.round(value * 10) / 10} 天`, `${Math.round(value * 10) / 10}d`);
  if (metric === 'compactions') return bi(`${Math.round(value)} 次`, `${Math.round(value)}x`);
  if (metric === 'totalTokens') return formatCompactTokenMetric(value);
  return String(Math.round(value));
}

/** 阈值输入框展示值：对累计 Token 用紧凑单位（如 200m / 1000m），避免长数字挤爆输入框。 */
export function formatThresholdInput(metric: LifecycleMetricKey, value: number | undefined): string {
  if (value === undefined || !Number.isFinite(value)) return '';
  if (metric === 'totalTokens') {
    if (value >= 1_000_000 && value % 100_000 === 0) {
      const millions = value / 1_000_000;
      return `${Number.isInteger(millions) ? millions : Number(millions.toFixed(1))}m`;
    }
    if (value >= 1_000 && value % 1_000 === 0) {
      return `${value / 1_000}k`;
    }
  }
  return String(value);
}

/** 解析阈值输入：支持纯数字及 k/m/b 单位（如 200m / 1b），空串返回 null 表示关闭。 */
export function parseThresholdInput(raw: string): number | null {
  const trimmed = raw.trim().toLowerCase().replace(/[_,]/g, '').replace(/%$/, '');
  if (!trimmed) return null;
  const match = /^([+-]?\d+(?:\.\d+)?)\s*([kmb])?$/i.exec(trimmed);
  if (!match) return Number.NaN;
  const base = Number(match[1]);
  const unit = match[2]?.toLowerCase();
  const multiplier = unit === 'k' ? 1_000 : unit === 'm' ? 1_000_000 : unit === 'b' ? 1_000_000_000 : 1;
  return base * multiplier;
}

/**
 * 区分「历史峰值阶段」「待确认交接提议」与「交接进行中」的统一呈现模型（Issue #194 / #226）：
 * - 存在待确认交接提议时，徽章标记 `pendingProposal = true` 且可直接点击打开交接仪式；
 * - 交接仪式进行中时，徽章标记 `runningHandoff = true` 且可直接点击查看进度；
 * - 历史峰值已达老年但当前无待处理交接时，徽章同样可直接点击进入交接仪式（确认后才会执行），
 *   并在 tooltip 明确注明「历史峰值阶段（当前暂无待处理交接提议）」与当前核心指标。
 */
export interface StageChipPresentation {
  pendingProposal: boolean;
  runningHandoff: boolean;
  peakElderWithoutProposal: boolean;
  actionable: boolean;
  ceremonyHandoffId?: string;
  actionHint?: string;
  ariaLabel?: string;
  tooltip: string;
}

export function stageChipPresentation(
  lifecycle: AssistantLifecycleLight | null | undefined,
  role?: string
): StageChipPresentation {
  const cat = lifecycle?.cat;
  if (!cat) {
    return {
      pendingProposal: false,
      runningHandoff: false,
      peakElderWithoutProposal: false,
      actionable: false,
      tooltip: role ?? ''
    };
  }
  const handoff = lifecycle?.handoff;
  const pendingProposal = handoff?.state === 'proposed';
  const runningHandoff = Boolean(handoff && isCeremonyRunning(handoff.state));
  const peakElderWithoutProposal = cat.lifeStage === 'elder' && !pendingProposal && !runningHandoff;
  const flagVisible = handoffFlagVisible(handoff);
  const predecessor = cat.predecessor
    ? bi(`；前任是第 ${cat.predecessor.generation} 代${cat.predecessor.name}`, `; succeeded Gen ${cat.predecessor.generation} ${cat.predecessor.name}`)
    : '';
  const head = `${role ? `${role} · ` : ''}${generationLabel(cat.generation)}${stageLabel[cat.lifeStage]}：${stageBlurb[cat.lifeStage]}${predecessor}`;

  const metrics = lifecycle?.metrics;
  const metricParts: string[] = [];
  if (metrics) {
    metricParts.push(bi(`轮次 ${metrics.rounds}`, `${metrics.rounds} turns`));
    if (metrics.totalTurns !== undefined && metrics.totalTurns > metrics.rounds) {
      metricParts.push(bi(`含系统 ${metrics.totalTurns}`, `${metrics.totalTurns} total`));
    }
    if (metrics.totalTokens !== undefined && metrics.totalTokens > 0) {
      metricParts.push(bi(`累计 ${formatCompactTokenMetric(metrics.totalTokens)}`, `${formatCompactTokenMetric(metrics.totalTokens)} tokens`));
    }
    if (metrics.contextPercent !== undefined) {
      metricParts.push(bi(`上下文 ${Math.round(metrics.contextPercent)}%`, `ctx ${Math.round(metrics.contextPercent)}%`));
    }
    if (metrics.compactions > 0) {
      metricParts.push(bi(`压缩 ${metrics.compactions} 次`, `${metrics.compactions}x compact`));
    }
    metricParts.push(bi(`运行 ${Math.round(metrics.uptimeDays * 10) / 10} 天`, `${Math.round(metrics.uptimeDays * 10) / 10}d`));
  }
  const metricLine = metricParts.length
    ? bi(`当前指标：${metricParts.join(' · ')}`, `Metrics: ${metricParts.join(' · ')}`)
    : '';

  if (pendingProposal && handoff) {
    const reasons = handoff.reasons?.length
      ? handoff.reasons.slice(0, 3).map(formatReason).join('、')
      : '';
    const proposalLine = reasons
      ? bi(`当前存在待确认交接提议（${reasons}）`, `Pending handover proposal (${reasons})`)
      : bi('当前存在待确认交接提议', 'Pending handover proposal');
    const actionLine = bi('点击打开交接仪式确认或暂缓', 'Click to review or confirm in handover ceremony');
    return {
      pendingProposal: true,
      runningHandoff: false,
      peakElderWithoutProposal: false,
      actionable: true,
      ceremonyHandoffId: handoff.id,
      ...(!flagVisible ? { actionHint: bi('去交接', 'Handover') } : {}),
      ariaLabel: bi('待确认交接：点击打开交接仪式', 'Pending handover: open handover ceremony'),
      tooltip: [head, proposalLine, metricLine, actionLine].filter(Boolean).join('\n')
    };
  }

  if (runningHandoff && handoff) {
    return {
      pendingProposal: false,
      runningHandoff: true,
      peakElderWithoutProposal: false,
      actionable: true,
      ceremonyHandoffId: handoff.id,
      actionHint: bi('交接中', 'Handing over'),
      ariaLabel: bi('交接进行中：点击查看进度', 'Handover in progress: view progress'),
      tooltip: [
        head,
        bi('交接仪式正在进行中', 'Handover ceremony in progress'),
        metricLine,
        bi('点击查看当前交接进度', 'Click to view handover progress')
      ].filter(Boolean).join('\n')
    };
  }

  if (peakElderWithoutProposal) {
    const peakLine = bi(
      '说明：阶段按历史峰值只升不降，当前暂无待处理交接提议。',
      'Note: Stage reflects historical peak (monotonic); no handover proposal is currently pending.'
    );
    const actionLine = bi(
      '点击打开交接仪式（确认后才会执行）',
      'Click to open handover ceremony (confirms before running)'
    );
    return {
      pendingProposal: false,
      runningHandoff: false,
      peakElderWithoutProposal: true,
      actionable: true,
      actionHint: bi('交接', 'Handover'),
      ariaLabel: bi('已进入老年阶段：点击发起交接', 'Elder stage reached: click to start handover'),
      tooltip: [head, peakLine, metricLine, actionLine].filter(Boolean).join('\n')
    };
  }

  return {
    pendingProposal: false,
    runningHandoff: false,
    peakElderWithoutProposal: false,
    actionable: false,
    tooltip: [head, metricLine].filter(Boolean).join('\n')
  };
}

export type ElderBannerMode = 'running' | 'proposed' | 'elder';

export interface ElderBannerModel {
  visible: boolean;
  mode?: ElderBannerMode;
  catId?: string;
  handoffId?: string;
  canSnooze: boolean;
  snoozeTurns: number;
  reasons: LifecycleReason[];
}

/**
 * 主会话顶部轻量交接横幅状态（Issue #226）：
 * - 交接进行中：展示进度直达条（无需免打扰）；
 * - 处于 10 轮免打扰窗口内：静默隐藏（侧栏与顶栏的老年徽标仍可随时点击直达交接）；
 * - 有待确认提议或已进入老年阶段：统一收敛为单条清晰横幅，绝不与提议态叠加双提示。
 */
export function elderBannerState(lifecycle: AssistantLifecycleLight | null | undefined): ElderBannerModel {
  const cat = lifecycle?.cat;
  const snoozeTurns = lifecycle?.elderNag?.windowTurns ?? 10;
  if (!cat) {
    return { visible: false, canSnooze: false, snoozeTurns, reasons: [] };
  }
  const handoff = lifecycle?.handoff;
  if (handoff && isCeremonyRunning(handoff.state)) {
    return {
      visible: true,
      mode: 'running',
      catId: cat.id,
      handoffId: handoff.id,
      canSnooze: false,
      snoozeTurns,
      reasons: []
    };
  }
  if (lifecycle?.elderNag?.snoozed) {
    return { visible: false, catId: cat.id, canSnooze: false, snoozeTurns, reasons: [] };
  }
  if (handoff?.state === 'proposed') {
    const reasons = handoff.reasons?.length
      ? handoff.reasons
      : (lifecycle.reasons ?? []).filter(reason => reason.level === 'handoff');
    return {
      visible: true,
      mode: 'proposed',
      catId: cat.id,
      handoffId: handoff.id,
      canSnooze: cat.lifeStage === 'elder',
      snoozeTurns,
      reasons
    };
  }
  if (cat.lifeStage === 'elder') {
    const reasons = lifecycle?.elderNag?.reasons?.length
      ? lifecycle.elderNag.reasons
      : (lifecycle?.reasons ?? []).filter(reason => reason.level === 'handoff');
    return {
      visible: true,
      mode: 'elder',
      catId: cat.id,
      canSnooze: true,
      snoozeTurns,
      reasons
    };
  }
  return { visible: false, catId: cat.id, canSnooze: false, snoozeTurns, reasons: [] };
}

export function formatReason(reason: LifecycleReason): string {
  return `${metricLabel[reason.metric]} ${formatMetricValue(reason.metric, reason.value)}/${formatMetricValue(reason.metric, reason.threshold)}`;
}

export const levelLabel: Record<LifecycleLevel, string> = localizedRecord(
  { ok: '正常', tidy: '该整理', handoff: '该交接' },
  { ok: 'Healthy', tidy: 'Tidy Due', handoff: 'Handover Due' }
);

/* ---------- 交接仪式 ---------- */

/**
 * 画面跟着服务端状态机走：
 * 邀请（为什么 + 确认 + 起名）→ 老猫告别、打包 → 新猫出生 → 便签飞过去 → 老猫退休、交接说明 → 完成。
 * 失败时服务端自动回滚，画面只负责如实说「旧主会话完好」。
 */
export type CeremonyPhase = 'invite' | 'farewell' | 'newborn' | 'transfer' | 'closing' | 'done' | 'rolled_back' | 'cancelled';

export function ceremonyPhase(state: HandoffState | undefined): CeremonyPhase {
  switch (state) {
    case undefined:
    case 'proposed': return 'invite';
    case 'confirmed':
    case 'packing': return 'farewell';
    case 'spawning': return 'newborn';
    case 'transferring':
    case 'switching': return 'transfer';
    case 'retiring':
    case 'briefing': return 'closing';
    case 'done': return 'done';
    case 'rolling_back':
    case 'rolled_back': return 'rolled_back';
    case 'cancelled': return 'cancelled';
  }
}

export const ceremonyPhaseTitle: Record<CeremonyPhase, string> = localizedRecord(
  {
    invite: '交接仪式',
    farewell: '老猫在收拾行李',
    newborn: '新猫来了',
    transfer: '便签交到新猫手里',
    closing: '老猫退休',
    done: '交接完成',
    rolled_back: '已回滚，旧主会话完好',
    cancelled: '这次先不交接'
  },
  {
    invite: 'Handover Ceremony',
    farewell: 'Packing Handover Package',
    newborn: 'Successor Arriving',
    transfer: 'Transferring Sticky Notes',
    closing: 'Retiring Predecessor',
    done: 'Handover Complete',
    rolled_back: 'Rolled Back — Original Session Intact',
    cancelled: 'Handover Cancelled'
  }
);

export const CEREMONY_STEPS = ['packing', 'spawning', 'transferring', 'switching', 'retiring', 'briefing'] as const;
export type CeremonyStep = (typeof CEREMONY_STEPS)[number];
export const ceremonyStepLabel: Record<CeremonyStep, string> = localizedRecord(
  { packing: '打包交接包', spawning: '新猫出生', transferring: '便签交接', switching: '换主会话', retiring: '老猫退休', briefing: '交接说明' },
  { packing: 'Pack Context', spawning: 'Spawn Successor', transferring: 'Transfer Notes', switching: 'Switch Main', retiring: 'Retire Previous', briefing: 'Send Briefing' }
);

export type StepStatus = 'done' | 'active' | 'pending' | 'failed';

/** 步骤条：服务端每完成一步记一条 ok；失败记一条不 ok，随后回滚。 */
export function ceremonySteps(handoff: { state: HandoffState; steps: HandoffStepRecord[] } | undefined): Array<{ key: CeremonyStep; label: string; status: StepStatus; detail?: string }> {
  return CEREMONY_STEPS.map(key => {
    const records = (handoff?.steps ?? []).filter(step => step.step === key).reverse();
    const ok = records.find(step => step.ok);
    const failed = records.find(step => !step.ok);
    const status: StepStatus = ok ? 'done' : failed ? 'failed' : handoff?.state === key ? 'active' : 'pending';
    const detail = (ok ?? failed)?.detail;
    return { key, label: ceremonyStepLabel[key], status, ...(detail ? { detail } : {}) };
  });
}

const RUNNING_STATES = new Set<HandoffState>(['confirmed', 'packing', 'spawning', 'transferring', 'switching', 'retiring', 'briefing', 'rolling_back']);
export const isCeremonyRunning = (state: HandoffState | undefined) => Boolean(state && RUNNING_STATES.has(state));
export const isCeremonyFinal = (state: HandoffState | undefined) => state === 'done' || state === 'rolled_back' || state === 'cancelled';

export const outcomeLabel: Record<HandoffOutcome, string> = localizedRecord(
  { succeeded: '交接成功', partial: '部分失败', needs_confirmation: '需要你确认' },
  { succeeded: 'Succeeded', partial: 'Partial Failure', needs_confirmation: 'Needs Confirmation' }
);
export const outcomeTone: Record<HandoffOutcome, 'ok' | 'warn' | 'bad'> = { succeeded: 'ok', partial: 'bad', needs_confirmation: 'warn' };
export const triggerLabel: Record<'user' | 'threshold' | 'agent', string> = localizedRecord(
  { user: '你发起的', threshold: '指标到了交接档', agent: '主会话提议' },
  { user: 'User Initiated', threshold: 'Threshold Reached', agent: 'Proposed by Main' }
);

export const transferStatusLabel: Record<HandoffTransfer['status'], string> = localizedRecord(
  { transferred: '已转交', needs_confirmation: '待你确认', failed: '失败', reverted: '已回滚' },
  { transferred: 'Transferred', needs_confirmation: 'Pending', failed: 'Failed', reverted: 'Reverted' }
);
export const transferKindLabel: Record<HandoffTransfer['kind'], string> = localizedRecord(
  { task: '事项', watch: 'watch', draft: '草稿', lark_handover: '飞书托管群' },
  { task: 'Task', watch: 'Watch', draft: 'Draft', lark_handover: 'Lark Group' }
);

export function transferSummary(transfers: HandoffTransfer[]) {
  const count = (status: HandoffTransfer['status']) => transfers.filter(item => item.status === status).length;
  return { total: transfers.length, transferred: count('transferred'), needsConfirmation: count('needs_confirmation'), failed: count('failed'), reverted: count('reverted') };
}

export const archiveSourceLabel: Record<'handoff' | 'maintenance' | 'manual' | 'ttl', string> = localizedRecord(
  { handoff: '交接时折叠', maintenance: '整理轮次折叠', manual: '手动收起', ttl: '超时自动折叠' },
  { handoff: 'Folded at Handover', maintenance: 'Folded at Tidy', manual: 'Folded Manually', ttl: 'Auto-folded (TTL)' }
);

/** 交接邀请的冒泡：年纪越大说得越直接。 */
export function handoffInvite(stage: LifeStage | undefined, name: string): string {
  if (stage === 'elder') return bi(`${name}有点累了，要不要交接给下一代？`, `${name} is getting tired — hand over to the next generation?`);
  if (stage === 'senior') return bi(`${name}的记忆有点沉了，要不要交接？`, `${name}'s memory is getting heavy — ready for a handover?`);
  return bi(`${name}觉得该交接一下了，看看？`, `${name} suggests a handover — take a look?`);
}

/**
 * 小猫档案底部的「提前交接…」入口：只要认领了猫就可见，不要求到老年。
 * 已有一单未结束时先去进度；否则先展开一次确认，再只发起提议（绝不自动确认）。
 */
export function earlyHandoffEntry(input: {
  adopted: boolean;
  stage?: LifeStage;
  handoff?: Pick<HandoffSummary, 'id' | 'state'> | null;
  busy?: boolean;
}): { visible: boolean; mode: 'progress' | 'confirm'; label: string; note: string } {
  const open = input.handoff && !isCeremonyFinal(input.handoff.state) ? input.handoff : undefined;
  const stage = input.stage ? stageLabel[input.stage] : bi('当前', 'current');
  const note = bi(
    `不用等到老年，${stage}阶段也可以主动交接${input.busy ? '；主会话这一轮还没结束，确认后要等它停下来' : ''}。`,
    `You can initiate a handover early during the ${stage} stage${input.busy ? '; the current turn must finish first' : ''}.`
  );
  if (open) return { visible: input.adopted, mode: 'progress', label: open.state === 'proposed' ? bi('查看交接提议…', 'View Handover Proposal…') : bi('查看交接进度…', 'View Handover Progress…'), note };
  return { visible: input.adopted, mode: 'confirm', label: bi('提前交接…', 'Early Handover…'), note };
}

/** 「该交接了」角标只属于指标越线的提议；用户自己提前发起的不打这个角标。 */
export function handoffFlagVisible(handoff?: Pick<HandoffSummary, 'state' | 'trigger' | 'reasons'> | null): boolean {
  if (!handoff || handoff.state !== 'proposed') return false;
  return handoff.trigger === 'threshold' || handoff.reasons.some(reason => reason.level === 'handoff');
}

/** 「提前交接…」只发起提议：返回新的交接 id，确认仍由仪式里的「开始交接」完成。 */
export async function proposeEarlyHandoff(propose: () => Promise<{ handoff: { id: string } }>): Promise<string> {
  const result = await propose();
  return result.handoff.id;
}

/**
 * 主会话顶部的小「退休」入口：只在主会话显示，不抢眼；有未结束的交接时点开就是进度。
 */
export function retireEntry(input: { isMain: boolean; handoff?: Pick<HandoffSummary, 'id' | 'state'> | null }): {
  visible: boolean; label: string; progress: boolean; handoffId?: string;
} {
  const open = input.handoff && !isCeremonyFinal(input.handoff.state) ? input.handoff : undefined;
  return {
    visible: input.isMain,
    label: open ? (open.state === 'proposed' ? bi('交接待确认', 'Handover Pending') : bi('交接进度', 'Handover Progress')) : bi('退休', 'Retire'),
    progress: Boolean(open),
    ...(open ? { handoffId: open.id } : {})
  };
}

/** 退休入口点击后只打开现有仪式；没有进行中的交接就让仪式自己发起提议。 */
export function openRetireCeremony(entry: { handoffId?: string }, open: (handoffId?: string) => void): void {
  open(entry.handoffId);
}

/* ---------- 系统轮次（整理 / 交接说明）在时间线上的样子 ---------- */

export type SystemRoundOrigin = 'maintenance' | 'handoff';
export const isSystemRoundOrigin = (origin: unknown): origin is SystemRoundOrigin => origin === 'maintenance' || origin === 'handoff';

/** 可见文本形如「🧹 整理轮次 · 已完成便签 45/40」「🐾 交接说明 · 第 2 代豆豆接班（…）」：拆出副标题。 */
export function systemRoundCopy(origin: SystemRoundOrigin, text: string | undefined): { title: string; subtitle: string } {
  const raw = (text ?? '').trim();
  const separator = raw.indexOf('·');
  const subtitle = separator >= 0 ? raw.slice(separator + 1).trim() : raw.replace(/^[🧹🐾]\s*/u, '');
  return { title: origin === 'maintenance' ? bi('整理轮次', 'Maintenance Turn') : bi('交接说明', 'Handover Brief'), subtitle };
}

/** 前几代小猫派出的侧边会话，交接后仍然是这只猫家的便签。 */
export function isLineageSource(sourceId: string | undefined, mainId: string | undefined, ancestors: string[] = []): boolean {
  if (!sourceId) return false;
  return sourceId === mainId || ancestors.includes(sourceId);
}

/* ---------- 生命周期变化 → 小猫的反应 ---------- */

export type LifecycleEvent =
  | { kind: 'handoff_proposed'; handoffId: string }
  | { kind: 'maintenance_started'; trigger: 'auto' | 'manual' }
  | { kind: 'maintenance_finished' }
  | { kind: 'handoff_done'; handoffId: string; outcome: HandoffOutcome | null }
  | { kind: 'handoff_rolled_back'; handoffId: string }
  | { kind: 'aged'; from: LifeStage; to: LifeStage };

/** 对比两次轮询。第一次拿到数据时不算变化：刷新页面不该把旧事重播一遍。 */
export function diffLifecycle(previous: AssistantLifecycleLight | null | undefined, next: AssistantLifecycleLight | null | undefined): LifecycleEvent[] {
  if (!previous || !next) return [];
  const events: LifecycleEvent[] = [];
  if (next.handoff?.state === 'proposed' && previous.handoff?.id !== next.handoff.id) events.push({ kind: 'handoff_proposed', handoffId: next.handoff.id });
  if (!previous.maintenance && next.maintenance) events.push({ kind: 'maintenance_started', trigger: next.maintenance.trigger });
  if (previous.maintenance && !next.maintenance) events.push({ kind: 'maintenance_finished' });
  const last = next.lastHandoff;
  if (last && last.id !== previous.lastHandoff?.id && (previous.handoff?.id === last.id || !previous.lastHandoff || Date.parse(last.completedAt ?? last.createdAt) > Date.parse(previous.lastHandoff.completedAt ?? previous.lastHandoff.createdAt))) {
    if (last.state === 'done') events.push({ kind: 'handoff_done', handoffId: last.id, outcome: last.outcome });
    else if (last.state === 'rolled_back') events.push({ kind: 'handoff_rolled_back', handoffId: last.id });
  }
  if (previous.cat && next.cat && previous.cat.id === next.cat.id && LIFE_STAGES.indexOf(next.cat.lifeStage) > LIFE_STAGES.indexOf(previous.cat.lifeStage)) {
    events.push({ kind: 'aged', from: previous.cat.lifeStage, to: next.cat.lifeStage });
  }
  return events;
}

export function lifecycleBubble(event: LifecycleEvent, name: string, stage?: LifeStage): { text: string; tone: BubbleTone } {
  switch (event.kind) {
    case 'handoff_proposed': return { text: handoffInvite(stage, name), tone: 'alert' };
    case 'maintenance_started': return { text: event.trigger === 'manual' ? bi(`${name}开始收拾便签和记忆～`, `${name} is tidying up notes and memory…`) : bi(`${name}自己收拾一下便签和记忆，马上好`, `${name} is auto-tidying notes and memory…`), tone: 'muted' };
    case 'maintenance_finished': return { text: bi(`${name}收拾好了，摘要在主会话里`, `${name} finished tidying — summary in main session`), tone: 'success' };
    case 'handoff_done': return { text: event.outcome === 'succeeded' ? bi(`新猫${name}接班啦，喵！`, `New companion ${name} is on duty!`) : bi(`新猫${name}接班了，有几件事等你看看`, `${name} took over — a few items need your review`), tone: event.outcome === 'partial' ? 'alert' : 'success' };
    case 'handoff_rolled_back': return { text: bi('交接没成功，已经回滚，旧主会话完好', 'Handover failed and rolled back; previous main session is intact'), tone: 'alert' };
    case 'aged':
      if (event.to === 'elder') {
        return {
          text: bi(`${name}已进入老年，点这里随时交接给下一代`, `${name} reached Elder stage — click to hand over`),
          tone: 'alert'
        };
      }
      return { text: bi(`${name}长大了：现在是${stageCatLabel[event.to]}`, `${name} grew up: now ${stageCatLabel[event.to]}`), tone: 'info' };
  }
}
