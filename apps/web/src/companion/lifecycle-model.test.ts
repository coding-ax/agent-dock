import { describe, expect, it, vi } from 'vitest';
import type { AssistantLifecycleLight, HandoffState, HandoffSummary, HandoffTransfer } from '../api';
import {
  agePercent, archiveSourceLabel, ceremonyPhase, ceremonySteps, diffLifecycle, earlyHandoffEntry, elderBannerState, elderCueState, formatMetricValue, formatReason, formatThresholdInput, handoffFlagVisible,
  handoffInvite, isCeremonyFinal, isCeremonyRunning, isLineageSource, isSystemRoundOrigin, LIFE_STAGES, lifecycleBubble, nextStage,
  openRetireCeremony, parseThresholdInput, proposeEarlyHandoff, retireEntry, shouldNotifyElderCrossing, stageBadge, stageChipPresentation, STAGE_FLOORS, stageCatLabel, systemRoundCopy, transferKindLabel, transferSummary
} from './lifecycle-model';

const summary = (patch: Partial<HandoffSummary> & { id: string; state: HandoffState }): HandoffSummary => ({
  outcome: null, trigger: 'user', reason: null, reasons: [], fromSessionId: 'ses_old', toSessionId: null, successorName: null,
  error: null, createdAt: '2026-11-12T08:00:00.000Z', confirmedAt: null, completedAt: null, ...patch
});

const light = (patch: Partial<AssistantLifecycleLight> = {}): AssistantLifecycleLight => ({
  cat: { id: 'acat_1', familyId: 'afam_1', generation: 1, name: '团子', lifeStage: 'adult', peakAgeScore: 0.3, rounds: 120, adoptedAt: '2026-11-01T08:00:00.000Z' },
  level: 'ok', handoff: null, lastHandoff: null, maintenance: null, ancestorSessionIds: [], ...patch
});

const transfer = (status: HandoffTransfer['status'], id: string = status): HandoffTransfer => ({
  id, handoffId: 'ahand_1', kind: 'task', itemId: `atask_${id}`, title: id, status, createdAt: '2026-11-12T08:00:00.000Z', updatedAt: '2026-11-12T08:00:00.000Z'
});

describe('cat aging copy', () => {
  it('labels stages, age bars and the next stage the same way as the server', () => {
    expect(stageCatLabel.kitten).toBe('幼猫');
    expect(stageCatLabel.senior).toBe('资深猫');
    expect(stageBadge({ generation: 2, lifeStage: 'senior' })).toBe('第 2 代 · 资深');
    expect(stageBadge(null)).toBe('');
    expect(STAGE_FLOORS).toEqual({ kitten: 0, adult: 0.15, senior: 0.45, elder: 0.8 });
    expect(agePercent(undefined)).toBe(0);
    expect(agePercent(0.456)).toBe(46);
    expect(agePercent(1.4)).toBe(100);
    expect(agePercent(Number.NaN)).toBe(0);
    expect(nextStage('kitten')).toBe('adult');
    expect(nextStage('elder')).toBeUndefined();
  });

  it('formats metrics and reasons with their units', () => {
    expect(formatMetricValue('contextPercent', 91.6)).toBe('92%');
    expect(formatMetricValue('uptimeDays', 14.26)).toBe('14.3 天');
    expect(formatMetricValue('rounds', 640)).toBe('640');
    expect(formatMetricValue('totalTurns', 1250)).toBe('1250');
    expect(formatMetricValue('totalTokens', 4_507_000_000)).toBe('4507.0m');
    expect(formatMetricValue('totalTokens', 250_000)).toBe('250k');
    expect(formatMetricValue('contextPercent', undefined)).toBe('—');
    expect(formatReason({ metric: 'closedNotes', level: 'tidy', value: 45, threshold: 40 })).toBe('已完成便签 45/40');
    expect(formatReason({ metric: 'totalTokens', level: 'handoff', value: 4_507_000_000, threshold: 1_000_000_000 })).toBe('累计 Token 4507.0m/1000.0m');
    expect(formatThresholdInput('totalTokens', 200_000_000)).toBe('200m');
    expect(formatThresholdInput('totalTokens', 1_000_000_000)).toBe('1000m');
    expect(parseThresholdInput('200m')).toBe(200_000_000);
    expect(parseThresholdInput('1b')).toBe(1_000_000_000);
    expect(parseThresholdInput('')).toBeNull();
  });

  it('distinguishes historical peak elder stage from an active pending handover proposal', () => {
    const elderNoProposal = light({
      cat: { id: 'acat_1', familyId: 'afam_1', generation: 1, name: '团子', lifeStage: 'elder', peakAgeScore: 0.92, rounds: 120, adoptedAt: '2026-11-01T08:00:00.000Z' },
      metrics: { rounds: 120, totalTurns: 980, compactions: 3, contextPercent: 18, totalTokens: 450_000_000, uptimeDays: 12.5 }
    });
    const peakOnly = stageChipPresentation(elderNoProposal, '主会话');
    expect(peakOnly.pendingProposal).toBe(false);
    expect(peakOnly.peakElderWithoutProposal).toBe(true);
    expect(peakOnly.actionable).toBe(true);
    expect(peakOnly.dotTone).toBe('amber');
    expect(peakOnly.dotPulse).toBe(true);
    expect(peakOnly.cue.kind).toBe('elder_new');
    expect(peakOnly.ceremonyHandoffId).toBeUndefined();
    expect(peakOnly.actionHint).toBe('交接');
    expect(peakOnly.ariaLabel).toContain('老年');
    expect(peakOnly.tooltip).toContain('历史峰值');
    expect(peakOnly.tooltip).toContain('暂无待处理交接提议');
    expect(peakOnly.tooltip).toContain('点击打开交接仪式');
    expect(peakOnly.tooltip).toContain('450.0m');
    expect(peakOnly.tooltip).toContain('含系统 980');

    const elderWithProposal = light({
      cat: elderNoProposal.cat,
      metrics: elderNoProposal.metrics,
      handoff: summary({
        id: 'ahand_pending',
        state: 'proposed',
        trigger: 'threshold',
        reasons: [{ metric: 'totalTokens', level: 'handoff', value: 4_507_000_000, threshold: 1_000_000_000 }]
      })
    });
    const pending = stageChipPresentation(elderWithProposal, '主会话');
    expect(pending.pendingProposal).toBe(true);
    expect(pending.peakElderWithoutProposal).toBe(false);
    expect(pending.actionable).toBe(true);
    expect(pending.dotTone).toBe('urgent');
    expect(pending.cue.kind).toBe('proposal_pending');
    expect(pending.ceremonyHandoffId).toBe('ahand_pending');
    expect(pending.actionHint).toBeUndefined();
    expect(pending.tooltip).toContain('待确认交接提议');
    expect(pending.tooltip).toContain('4507.0m');

    const userProposal = light({
      cat: elderNoProposal.cat,
      handoff: summary({ id: 'ahand_manual', state: 'proposed', trigger: 'user' })
    });
    expect(stageChipPresentation(userProposal, '主会话')).toMatchObject({
      pendingProposal: true,
      actionable: true,
      dotTone: 'urgent',
      ceremonyHandoffId: 'ahand_manual',
      actionHint: '去交接'
    });

    const running = light({
      cat: elderNoProposal.cat,
      handoff: summary({ id: 'ahand_run', state: 'packing', trigger: 'user' })
    });
    expect(stageChipPresentation(running, '主会话')).toMatchObject({
      runningHandoff: true,
      actionable: true,
      dotTone: 'none',
      ceremonyHandoffId: 'ahand_run',
      actionHint: '交接中'
    });

    const healthyAdult = stageChipPresentation(light(), '主会话');
    expect(healthyAdult.actionable).toBe(false);
    expect(healthyAdult.dotTone).toBe('none');
    expect(healthyAdult.actionHint).toBeUndefined();
  });

  it('distinguishes elder_new, elder_acknowledged, elder_snoozed, and proposal_pending (snooze never suppresses proposal cues)', () => {
    expect(elderBannerState(light()).visible).toBe(false);
    expect(elderCueState(light())).toMatchObject({ kind: 'none', dotTone: 'none', actionable: false });

    const elderCat = { id: 'acat_elder', familyId: 'afam_1', generation: 2, name: '团子', lifeStage: 'elder' as const, peakAgeScore: 0.91, rounds: 180, adoptedAt: '2026-11-01T08:00:00.000Z' };
    const elderNoProposal = light({ cat: elderCat });
    expect(elderCueState(elderNoProposal)).toMatchObject({
      kind: 'elder_new',
      dotTone: 'amber',
      dotPulse: true,
      showBanner: true,
      actionable: true
    });
    expect(elderBannerState(elderNoProposal)).toMatchObject({
      visible: true,
      mode: 'elder',
      cueKind: 'elder_new',
      catId: 'acat_elder',
      canSnooze: true,
      snoozeTurns: 10
    });

    // Acknowledged for this catId clears unread dot & banner while keeping actionable entry; a new generation resets cleanly
    expect(elderCueState(elderNoProposal, { acknowledgedCatId: 'acat_elder' })).toMatchObject({
      kind: 'elder_acknowledged',
      dotTone: 'none',
      dotPulse: false,
      showBanner: false,
      actionable: true,
      acknowledged: true
    });
    expect(elderCueState(elderNoProposal, { acknowledgedCatId: 'acat_prev_gen' })).toMatchObject({
      kind: 'elder_new',
      dotTone: 'amber'
    });

    // 10-turn snooze quiets elder-no-proposal dot & banner, documents remaining turns in tooltip, and keeps entry clickable
    const snoozed = light({
      cat: elderCat,
      elderNag: { active: true, shouldPrompt: false, snoozed: true, remainingSnoozeTurns: 7, windowTurns: 10, ownerTurns: 15, executingHandoff: false, reasons: [] }
    });
    expect(elderCueState(snoozed)).toMatchObject({
      kind: 'elder_snoozed',
      dotTone: 'none',
      showBanner: false,
      snoozed: true,
      remainingSnoozeTurns: 7,
      actionable: true
    });
    expect(elderBannerState(snoozed).visible).toBe(false);
    const snoozedChip = stageChipPresentation(snoozed, '主会话');
    expect(snoozedChip.actionable).toBe(true);
    expect(snoozedChip.dotTone).toBe('none');
    expect(snoozedChip.tooltip).toContain('剩余 7 轮');

    // CRITICAL (#226): proposal_pending MUST NOT be suppressed by 10-turn snooze or elder ack
    const proposedWhileSnoozed = light({
      cat: elderCat,
      elderNag: snoozed.elderNag,
      handoff: summary({ id: 'ahand_prop', state: 'proposed', trigger: 'threshold' })
    });
    expect(elderCueState(proposedWhileSnoozed, { acknowledgedCatId: 'acat_elder' })).toMatchObject({
      kind: 'proposal_pending',
      dotTone: 'urgent',
      dotPulse: true,
      showBanner: true,
      handoffId: 'ahand_prop'
    });
    expect(elderBannerState(proposedWhileSnoozed, { acknowledgedCatId: 'acat_elder' })).toMatchObject({
      visible: true,
      mode: 'proposed',
      handoffId: 'ahand_prop',
      canSnooze: false
    });

    const proposedNotSnoozed = light({
      cat: elderCat,
      handoff: summary({ id: 'ahand_prop2', state: 'proposed', trigger: 'threshold' })
    });
    expect(elderBannerState(proposedNotSnoozed)).toMatchObject({
      visible: true,
      mode: 'proposed',
      handoffId: 'ahand_prop2',
      canSnooze: true
    });

    const running = light({
      cat: elderCat,
      handoff: summary({ id: 'ahand_exec', state: 'transferring', trigger: 'threshold' }),
      elderNag: snoozed.elderNag
    });
    expect(elderBannerState(running)).toMatchObject({
      visible: true,
      mode: 'running',
      handoffId: 'ahand_exec',
      canSnooze: false
    });
  });

  it('deduplicates elder-crossing notifications against proposal, snooze, ack, and per-cat notified guard', () => {
    const elderCat = { id: 'acat_elder_n1', familyId: 'afam_1', generation: 2, name: '团子', lifeStage: 'elder' as const, peakAgeScore: 0.85, rounds: 120, adoptedAt: '2026-11-01T08:00:00.000Z' };
    const base = light({ cat: elderCat });

    expect(shouldNotifyElderCrossing({ lifecycle: base })).toBe(true);
    expect(shouldNotifyElderCrossing({ lifecycle: light() })).toBe(false);
    expect(shouldNotifyElderCrossing({ lifecycle: base, hasProposedEventInBatch: true })).toBe(false);
    expect(shouldNotifyElderCrossing({
      lifecycle: light({ cat: elderCat, handoff: summary({ id: 'h1', state: 'proposed' }) })
    })).toBe(false);
    expect(shouldNotifyElderCrossing({
      lifecycle: light({
        cat: elderCat,
        elderNag: { active: true, shouldPrompt: false, snoozed: true, remainingSnoozeTurns: 5, windowTurns: 10, ownerTurns: 10, executingHandoff: false, reasons: [] }
      })
    })).toBe(false);
    expect(shouldNotifyElderCrossing({ lifecycle: base, acknowledgedCatId: 'acat_elder_n1' })).toBe(false);
    expect(shouldNotifyElderCrossing({ lifecycle: base, notifiedCatId: 'acat_elder_n1' })).toBe(false);
    // New generation catId is eligible again
    expect(shouldNotifyElderCrossing({ lifecycle: base, notifiedCatId: 'acat_elder_prev' })).toBe(true);
  });

  it('gets more direct about handing off as the cat ages', () => {
    expect(handoffInvite('elder', '团子')).toContain('有点累了');
    expect(handoffInvite('senior', '团子')).toContain('记忆有点沉');
    expect(handoffInvite(undefined, '团子')).toContain('该交接一下');
  });
});

describe('handoff ceremony', () => {
  it('maps every server state onto a ceremony scene', () => {
    const scenes: Record<HandoffState, string> = {
      proposed: 'invite', confirmed: 'farewell', packing: 'farewell', spawning: 'newborn', transferring: 'transfer', switching: 'transfer',
      retiring: 'closing', briefing: 'closing', done: 'done', rolling_back: 'rolled_back', rolled_back: 'rolled_back', cancelled: 'cancelled'
    };
    for (const [state, scene] of Object.entries(scenes)) expect(ceremonyPhase(state as HandoffState)).toBe(scene);
    expect(ceremonyPhase(undefined)).toBe('invite');
  });

  it('tells running from final states', () => {
    expect(isCeremonyRunning('spawning')).toBe(true);
    expect(isCeremonyRunning('rolling_back')).toBe(true);
    expect(isCeremonyRunning('proposed')).toBe(false);
    expect(isCeremonyRunning(undefined)).toBe(false);
    expect(isCeremonyFinal('done')).toBe(true);
    expect(isCeremonyFinal('rolled_back')).toBe(true);
    expect(isCeremonyFinal('cancelled')).toBe(true);
    expect(isCeremonyFinal('rolling_back')).toBe(false);
  });

  it('derives the paw progress from step records, including a failed step', () => {
    const running = ceremonySteps({ state: 'transferring', steps: [
      { step: 'packing', at: 't1', ok: true, detail: '交接包：2 件事项' },
      { step: 'spawning', at: 't2', ok: true }
    ] });
    expect(running.map(step => step.status)).toEqual(['done', 'done', 'active', 'pending', 'pending', 'pending']);
    expect(running[0]).toMatchObject({ label: '打包交接包', detail: '交接包：2 件事项' });

    const failed = ceremonySteps({ state: 'rolled_back', steps: [
      { step: 'packing', at: 't1', ok: true },
      { step: 'spawning', at: 't2', ok: false, detail: 'agent 起不来' }
    ] });
    expect(failed.map(step => step.status)).toEqual(['done', 'failed', 'pending', 'pending', 'pending', 'pending']);
    expect(failed[1]?.detail).toBe('agent 起不来');

    // 重发交接说明：先失败、后成功，以最后一次成功为准。
    const resent = ceremonySteps({ state: 'done', steps: [
      { step: 'briefing', at: 't1', ok: false, detail: '发送失败' },
      { step: 'briefing', at: 't2', ok: true, detail: '已重发' }
    ] });
    expect(resent[5]).toMatchObject({ status: 'done', detail: '已重发' });
    expect(ceremonySteps(undefined).every(step => step.status === 'pending')).toBe(true);
  });

  it('counts transfers by status for the success / partial / needs-confirmation summary', () => {
    expect(transferSummary([transfer('transferred', 'a'), transfer('transferred', 'b'), transfer('needs_confirmation'), transfer('failed'), transfer('reverted')]))
      .toEqual({ total: 5, transferred: 2, needsConfirmation: 1, failed: 1, reverted: 1 });
    expect(transferKindLabel.lark_handover).toBe('飞书托管群');
    expect(archiveSourceLabel.ttl).toBe('超时自动折叠');
  });
});

describe('lifecycle reactions', () => {
  it('does not replay old events on the first load', () => {
    expect(diffLifecycle(undefined, light({ handoff: summary({ id: 'ahand_1', state: 'proposed' }) }))).toEqual([]);
    expect(diffLifecycle(light(), light())).toEqual([]);
  });

  it('bubbles a new handoff proposal once, with the ceremony as its action', () => {
    const proposed = light({ handoff: summary({ id: 'ahand_1', state: 'proposed' }) });
    expect(diffLifecycle(light(), proposed)).toEqual([{ kind: 'handoff_proposed', handoffId: 'ahand_1' }]);
    expect(diffLifecycle(proposed, proposed)).toEqual([]);
  });

  it('reports maintenance start and finish', () => {
    const running = light({ maintenance: { id: 'amaint_1', trigger: 'auto', createdAt: '2026-11-12T08:00:00.000Z', reasons: [] } });
    expect(diffLifecycle(light(), running)).toEqual([{ kind: 'maintenance_started', trigger: 'auto' }]);
    expect(diffLifecycle(running, light())).toEqual([{ kind: 'maintenance_finished' }]);
  });

  it('reports a finished or rolled back handoff, but not an old one seen again', () => {
    const before = light({ handoff: summary({ id: 'ahand_1', state: 'switching' }) });
    const done = summary({ id: 'ahand_1', state: 'done', outcome: 'needs_confirmation', completedAt: '2026-11-12T08:05:00.000Z' });
    expect(diffLifecycle(before, light({ lastHandoff: done }))).toEqual([{ kind: 'handoff_done', handoffId: 'ahand_1', outcome: 'needs_confirmation' }]);
    expect(diffLifecycle(light({ lastHandoff: done }), light({ lastHandoff: done }))).toEqual([]);

    const rolled = summary({ id: 'ahand_2', state: 'rolled_back', completedAt: '2026-11-12T09:00:00.000Z' });
    expect(diffLifecycle(light({ lastHandoff: done, handoff: summary({ id: 'ahand_2', state: 'spawning' }) }), light({ lastHandoff: rolled })))
      .toEqual([{ kind: 'handoff_rolled_back', handoffId: 'ahand_2' }]);
    const older = summary({ id: 'ahand_0', state: 'done', outcome: 'succeeded', completedAt: '2026-11-01T09:00:00.000Z' });
    expect(diffLifecycle(light({ lastHandoff: done }), light({ lastHandoff: older }))).toEqual([]);
  });

  it('notices the same cat growing up, but not a new generation starting as a kitten', () => {
    const adult = light();
    const senior = light({ cat: { ...adult.cat!, lifeStage: 'senior' } });
    expect(diffLifecycle(adult, senior)).toEqual([{ kind: 'aged', from: 'adult', to: 'senior' }]);
    expect(diffLifecycle(senior, adult)).toEqual([]);
    const successor = light({ cat: { ...adult.cat!, id: 'acat_2', generation: 2, lifeStage: 'kitten' } });
    expect(diffLifecycle(senior, successor)).toEqual([]);
  });

  it('turns events into short bubbles with a fitting tone', () => {
    expect(lifecycleBubble({ kind: 'handoff_proposed', handoffId: 'ahand_1' }, '团子', 'elder')).toEqual({ text: '团子有点累了，要不要交接给下一代？', tone: 'alert' });
    expect(lifecycleBubble({ kind: 'maintenance_started', trigger: 'manual' }, '团子').tone).toBe('muted');
    expect(lifecycleBubble({ kind: 'handoff_done', handoffId: 'h', outcome: 'succeeded' }, '豆豆')).toEqual({ text: '新猫豆豆接班啦，喵！', tone: 'success' });
    expect(lifecycleBubble({ kind: 'handoff_done', handoffId: 'h', outcome: 'partial' }, '豆豆').tone).toBe('alert');
    expect(lifecycleBubble({ kind: 'handoff_rolled_back', handoffId: 'h' }, '团子').text).toContain('旧主会话完好');
    expect(lifecycleBubble({ kind: 'aged', from: 'kitten', to: 'adult' }, '团子').text).toBe('团子长大了：现在是成年猫');
    expect(lifecycleBubble({ kind: 'aged', from: 'senior', to: 'elder' }, '团子')).toEqual({
      text: '团子已进入老年，点这里随时交接给下一代',
      tone: 'alert'
    });
  });
});

describe('system rounds on the timeline', () => {
  it('recognises maintenance and handoff origins only', () => {
    expect(isSystemRoundOrigin('maintenance')).toBe(true);
    expect(isSystemRoundOrigin('handoff')).toBe(true);
    expect(isSystemRoundOrigin('injected')).toBe(false);
    expect(isSystemRoundOrigin(undefined)).toBe(false);
  });

  it('splits the visible prompt into a title and subtitle', () => {
    expect(systemRoundCopy('maintenance', '🧹 整理轮次 · 已完成便签 45/40')).toEqual({ title: '整理轮次', subtitle: '已完成便签 45/40' });
    expect(systemRoundCopy('handoff', '🐾 交接说明 · 第 2 代豆豆接班（前任：第 1 代团子）')).toEqual({ title: '交接说明', subtitle: '第 2 代豆豆接班（前任：第 1 代团子）' });
    expect(systemRoundCopy('maintenance', undefined)).toEqual({ title: '整理轮次', subtitle: '' });
  });

  it('keeps side sessions from earlier generations on the cat\'s note wall', () => {
    expect(isLineageSource('ses_main', 'ses_main')).toBe(true);
    expect(isLineageSource('ses_old', 'ses_main', ['ses_old'])).toBe(true);
    expect(isLineageSource('ses_other', 'ses_main', ['ses_old'])).toBe(false);
    expect(isLineageSource(undefined, 'ses_main')).toBe(false);
  });
});

describe('early handoff entry', () => {
  it('stays visible in every life stage, not only in old age', () => {
    for (const stage of LIFE_STAGES) {
      const entry = earlyHandoffEntry({ adopted: true, stage });
      expect(entry.visible).toBe(true);
      expect(entry.mode).toBe('confirm');
      expect(entry.label).toBe('提前交接…');
      expect(entry.note).toContain('不用等到老年');
    }
    expect(earlyHandoffEntry({ adopted: false, stage: 'adult' }).visible).toBe(false);
  });

  it('shows the open handoff instead of asking again, and mentions a busy main session', () => {
    expect(earlyHandoffEntry({ adopted: true, stage: 'adult', handoff: { id: 'h1', state: 'proposed' } }))
      .toMatchObject({ mode: 'progress', label: '查看交接提议…' });
    expect(earlyHandoffEntry({ adopted: true, stage: 'kitten', handoff: { id: 'h2', state: 'spawning' } }))
      .toMatchObject({ mode: 'progress', label: '查看交接进度…' });
    expect(earlyHandoffEntry({ adopted: true, stage: 'adult', handoff: { id: 'h3', state: 'done' } }).mode).toBe('confirm');
    expect(earlyHandoffEntry({ adopted: true, stage: 'adult', busy: true }).note).toContain('等它停下来');
  });

  it('only proposes when the entry is used, leaving confirmation to the ceremony', async () => {
    const propose = vi.fn(async () => ({ handoff: { id: 'ahand_early' } }));
    await expect(proposeEarlyHandoff(propose)).resolves.toBe('ahand_early');
    expect(propose).toHaveBeenCalledTimes(1);
  });

  it('does not show 「该交接了」 for a user-initiated early proposal', () => {
    expect(handoffFlagVisible(null)).toBe(false);
    expect(handoffFlagVisible(summary({ id: 'h1', state: 'proposed' }))).toBe(false);
    expect(handoffFlagVisible(summary({
      id: 'h2', state: 'proposed', trigger: 'threshold',
      reasons: [{ metric: 'rounds', level: 'handoff', value: 600, threshold: 600 }]
    }))).toBe(true);
    expect(handoffFlagVisible(summary({ id: 'h3', state: 'done', trigger: 'threshold' }))).toBe(false);
  });
});

describe('main-session retire entry', () => {
  it('is only visible on the main session', () => {
    expect(retireEntry({ isMain: false }).visible).toBe(false);
    expect(retireEntry({ isMain: false, handoff: { id: 'h1', state: 'packing' } }).visible).toBe(false);
    expect(retireEntry({ isMain: true })).toMatchObject({ visible: true, label: '退休', progress: false });
  });

  it('shows the open handoff as progress instead of starting another one', () => {
    expect(retireEntry({ isMain: true, handoff: { id: 'h1', state: 'proposed' } }))
      .toMatchObject({ label: '交接待确认', progress: true, handoffId: 'h1' });
    expect(retireEntry({ isMain: true, handoff: { id: 'h2', state: 'spawning' } }))
      .toMatchObject({ label: '交接进度', progress: true, handoffId: 'h2' });
    expect(retireEntry({ isMain: true, handoff: { id: 'h3', state: 'done' } }))
      .toMatchObject({ label: '退休', progress: false });
  });

  it('opens the existing ceremony with or without an in-progress handoff', () => {
    const open = vi.fn();
    openRetireCeremony(retireEntry({ isMain: true }), open);
    expect(open).toHaveBeenLastCalledWith(undefined);
    openRetireCeremony(retireEntry({ isMain: true, handoff: { id: 'h1', state: 'proposed' } }), open);
    expect(open).toHaveBeenLastCalledWith('h1');
  });
});
