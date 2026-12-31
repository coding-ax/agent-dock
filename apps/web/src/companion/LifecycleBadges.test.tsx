import { createElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AssistantLifecycleLight, AssistantState, HandoffSummary, Session } from '../api';
import { TooltipProvider } from '../HoverTooltip';
import { I18nProvider, resetLocaleForTest } from '../i18n';
import { CompanionCard, CompanionStripButton } from './CompanionCard';
import { CompanionHeader } from './CompanionHeader';
import { ElderHandoverBannerView } from './ElderHandoverBanner';
import { HandoffFlag, StageChip } from './LifecycleBadges';
import { useCompanionStore } from './companion-store';
import { elderBannerState } from './lifecycle-model';

const CJK_RE = /[\u4e00-\u9fff]/;
const companionDir = dirname(fileURLToPath(import.meta.url));

function makeHandoff(patch: Partial<HandoffSummary> & { id: string; state: HandoffSummary['state'] }): HandoffSummary {
  return {
    outcome: null,
    trigger: 'threshold',
    reason: null,
    reasons: [],
    fromSessionId: 'ses_main',
    toSessionId: null,
    successorName: null,
    error: null,
    createdAt: '2026-12-30T08:00:00.000Z',
    confirmedAt: null,
    completedAt: null,
    ...patch
  };
}

function makeLifecycle(patch: Partial<AssistantLifecycleLight> = {}): AssistantLifecycleLight {
  return {
    cat: {
      id: 'acat_elder_226',
      familyId: 'afam_226',
      generation: 2,
      name: 'Milo',
      lifeStage: 'elder',
      peakAgeScore: 0.91,
      rounds: 220,
      adoptedAt: '2026-12-01T08:00:00.000Z'
    },
    level: 'ok',
    metrics: {
      rounds: 220,
      totalTurns: 980,
      ownerTurns: 180,
      compactions: 4,
      contextPercent: 28,
      totalTokens: 540_000_000,
      uptimeDays: 14.5
    },
    reasons: [],
    elderNag: {
      active: true,
      shouldPrompt: true,
      snoozed: false,
      remainingSnoozeTurns: 0,
      windowTurns: 10,
      ownerTurns: 180,
      executingHandoff: false,
      reasons: []
    },
    handoff: null,
    lastHandoff: null,
    maintenance: null,
    ancestorSessionIds: [],
    ...patch
  };
}

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    id: 'ses_main',
    agentId: 'codex',
    model: 'gpt-5.4-codex',
    cwd: '/repo',
    state: 'idle',
    createdAt: '2026-12-01T08:00:00.000Z',
    updatedAt: '2026-12-30T08:00:00.000Z',
    ...overrides
  } as Session;
}

function render(element: ReactElement, locale: 'zh-CN' | 'en-US' = 'zh-CN', qc?: QueryClient): string {
  resetLocaleForTest(locale);
  const tree = createElement(
    I18nProvider,
    { locale },
    createElement(TooltipProvider, null, element)
  );
  return renderToStaticMarkup(
    qc ? createElement(QueryClientProvider, { client: qc }, tree) : tree
  );
}

afterEach(() => {
  useCompanionStore.getState().closeCeremony();
  useCompanionStore.getState().clearElderCueAck();
  resetLocaleForTest('zh-CN');
});

describe('LifecycleBadges & Issue #226 elder handover discoverability', () => {
  it('renders passive span for non-elder stages without open handoff', () => {
    const adult = makeLifecycle({
      cat: { ...makeLifecycle().cat!, lifeStage: 'adult', peakAgeScore: 0.32 }
    });
    const html = render(createElement(StageChip, { lifecycle: adult, role: '主会话', compact: true, testId: 'chip' }), 'zh-CN');
    expect(html).toContain('<span');
    expect(html).not.toContain('<button');
    expect(html).toContain('data-stage="adult"');
    expect(html).not.toContain('data-actionable="true"');
    expect(html).toContain('成年');
  });

  it('renders peak-elder (no proposal) StageChip as an accessible clickable button with handover wording in zh-CN & en-US', () => {
    const peakElder = makeLifecycle();
    const zhHtml = render(
      createElement(StageChip, { lifecycle: peakElder, role: '主会话', compact: true, testId: 'elder-chip' }),
      'zh-CN'
    );
    expect(zhHtml).toContain('<button');
    expect(zhHtml).toContain('type="button"');
    expect(zhHtml).toContain('data-testid="elder-chip"');
    expect(zhHtml).toContain('data-stage="elder"');
    expect(zhHtml).toContain('data-actionable="true"');
    expect(zhHtml).toContain('data-cue="elder_new"');
    expect(zhHtml).toContain('data-peak-only="true"');
    expect(zhHtml).toContain('data-testid="elder-cue-dot"');
    expect(zhHtml).toContain('data-tone="amber"');
    expect(zhHtml).toContain('data-pulse="true"');
    expect(zhHtml).toContain('aria-label="已进入老年阶段：点击发起交接"');
    expect(zhHtml).toContain('老年');
    expect(zhHtml).toContain('交接');
    expect(zhHtml).not.toMatch(/\btitle="/);

    const enHtml = render(
      createElement(StageChip, { lifecycle: peakElder, role: 'Main', compact: true, testId: 'elder-chip' }),
      'en-US'
    );
    expect(enHtml).toContain('<button');
    expect(enHtml).toContain('aria-label="Elder stage reached: click to start handover"');
    expect(enHtml).toContain('Elder');
    expect(enHtml).toContain('Handover');
    expect(CJK_RE.test(enHtml), `StageChip en-US leaked CJK: ${enHtml}`).toBe(false);
  });

  it('renders pending threshold proposal without duplicating handover CTA next to HandoffFlag, and shows CTA for manual proposals and running ceremonies', () => {
    const thresholdProposed = makeLifecycle({
      handoff: makeHandoff({
        id: 'ahand_threshold',
        state: 'proposed',
        trigger: 'threshold',
        reasons: [{ metric: 'rounds', level: 'handoff', value: 620, threshold: 600 }]
      })
    });
    const chipHtml = render(createElement(StageChip, { lifecycle: thresholdProposed, compact: true }), 'zh-CN');
    expect(chipHtml).toContain('<button');
    expect(chipHtml).toContain('data-cue="proposal_pending"');
    expect(chipHtml).toContain('data-handoff-pending="true"');
    expect(chipHtml).toContain('data-tone="urgent"');
    expect(chipHtml).toContain('ui-stage-chip-dot');
    expect(chipHtml).not.toContain('ui-stage-chip-cta');

    // Snoozed elder-no-proposal hides the unread dot while staying clickable in both zh-CN and en-US
    const snoozedElder = makeLifecycle({
      elderNag: {
        active: true,
        shouldPrompt: false,
        snoozed: true,
        remainingSnoozeTurns: 6,
        windowTurns: 10,
        ownerTurns: 184,
        executingHandoff: false,
        reasons: []
      }
    });
    const snoozedZh = render(createElement(StageChip, { lifecycle: snoozedElder, compact: true }), 'zh-CN');
    expect(snoozedZh).toContain('<button');
    expect(snoozedZh).toContain('data-cue="elder_snoozed"');
    expect(snoozedZh).toContain('data-elder-snoozed="true"');
    expect(snoozedZh).not.toContain('data-testid="elder-cue-dot"');
    expect(snoozedZh).toContain('已暂缓 6 轮');

    const snoozedEn = render(createElement(StageChip, { lifecycle: snoozedElder, compact: true }), 'en-US');
    expect(snoozedEn).toContain('snoozed 6 turn(s)');
    expect(snoozedEn).not.toContain('data-testid="elder-cue-dot"');
    expect(CJK_RE.test(snoozedEn), `Snoozed StageChip en-US leaked CJK: ${snoozedEn}`).toBe(false);

    // Acknowledged elder-no-proposal hides dot while staying clickable
    const ackedHtml = render(
      createElement(StageChip, { lifecycle: makeLifecycle(), compact: true, acknowledgedCatId: 'acat_elder_226' }),
      'zh-CN'
    );
    expect(ackedHtml).toContain('<button');
    expect(ackedHtml).toContain('data-cue="elder_acknowledged"');
    expect(ackedHtml).not.toContain('data-testid="elder-cue-dot"');

    // Stronger proposal-pending cue is NEVER suppressed by snooze or elder ack
    const proposedAndSnoozed = makeLifecycle({
      elderNag: snoozedElder.elderNag,
      handoff: makeHandoff({ id: 'ahand_urgent', state: 'proposed', trigger: 'threshold' })
    });
    const urgentHtml = render(
      createElement(StageChip, { lifecycle: proposedAndSnoozed, compact: true, acknowledgedCatId: 'acat_elder_226' }),
      'zh-CN'
    );
    expect(urgentHtml).toContain('data-cue="proposal_pending"');
    expect(urgentHtml).toContain('data-tone="urgent"');

    const flagHtml = render(createElement(HandoffFlag, { lifecycle: thresholdProposed, name: '团子' }), 'zh-CN');
    expect(flagHtml).toContain('该交接了');

    const manualProposed = makeLifecycle({
      handoff: makeHandoff({ id: 'ahand_manual', state: 'proposed', trigger: 'user', reasons: [] })
    });
    const manualHtml = render(createElement(StageChip, { lifecycle: manualProposed, compact: true }), 'zh-CN');
    expect(manualHtml).toContain('<button');
    expect(manualHtml).toContain('去交接');

    const running = makeLifecycle({
      handoff: makeHandoff({ id: 'ahand_running', state: 'transferring', trigger: 'threshold' })
    });
    const runningHtml = render(createElement(StageChip, { lifecycle: running, compact: true }), 'zh-CN');
    expect(runningHtml).toContain('<button');
    expect(runningHtml).toContain('data-handoff-running="true"');
    expect(runningHtml).toContain('交接中');
  });

  it('supports static non-interactive mode when explicitly disabled', () => {
    const peakElder = makeLifecycle();
    const html = render(createElement(StageChip, { lifecycle: peakElder, interactive: false }), 'zh-CN');
    expect(html).toContain('<span');
    expect(html).not.toContain('<button');
  });

  it('wires StageChip click handler to open ceremony directly with stopPropagation (no instant archive) and safe Enter/Space handling', () => {
    const src = readFileSync(join(companionDir, 'LifecycleBadges.tsx'), 'utf8');
    expect(src).toContain('event.stopPropagation()');
    expect(src).toContain('useCompanionStore.getState().openCeremony(presentation.ceremonyHandoffId)');
    expect(src).toContain("if (event.key === 'Enter' || event.key === ' ') event.stopPropagation()");
    expect(src).not.toContain('assistantConfirmHandoff');
    expect(src).not.toContain('archive');

    // Store opens ceremony invite (handoffId undefined for peak-elder; explicit id for proposed)
    useCompanionStore.getState().openCeremony(undefined);
    expect(useCompanionStore.getState().ceremony).toMatchObject({ nonce: expect.any(Number) });
    expect(useCompanionStore.getState().ceremony?.handoffId).toBeUndefined();

    useCompanionStore.getState().openCeremony('ahand_226');
    expect(useCompanionStore.getState().ceremony?.handoffId).toBe('ahand_226');
  });

  it('surfaces clickable elder StageChip in both sidebar CompanionCard and main-session CompanionHeader across zh-CN & en-US', () => {
    const makeClient = (name: string) => {
      const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const state: AssistantState = {
        mainSessionId: 'ses_main',
        mainSession: makeSession(),
        companion: { name, adoptedAt: '2026-12-01T08:00:00.000Z' },
        tasks: [],
        watches: [],
        drafts: [],
        lifecycle: makeLifecycle()
      };
      qc.setQueryData(['assistant-state'], state);
      qc.setQueryData(['sessions'], [makeSession()]);
      return qc;
    };

    const zhCard = render(createElement(CompanionCard, { active: true }), 'zh-CN', makeClient('团子'));
    expect(zhCard).toContain('data-testid="companion-card-stage-chip"');
    expect(zhCard).toContain('data-actionable="true"');
    expect(zhCard).toContain('老年');
    expect(zhCard).toContain('交接');

    const enCard = render(createElement(CompanionCard, { active: true }), 'en-US', makeClient('Milo'));
    expect(enCard).toContain('data-testid="companion-card-stage-chip"');
    expect(enCard).toContain('data-stage="elder"');
    expect(enCard).toContain('aria-label="Elder stage reached: click to start handover"');
    expect(enCard).toContain('Handover');
    expect(CJK_RE.test(enCard), `CompanionCard en-US leaked CJK: ${enCard}`).toBe(false);

    const zhHeader = render(createElement(CompanionHeader, { agentId: 'codex', agentName: 'Codex' }), 'zh-CN', makeClient('团子'));
    expect(zhHeader).toContain('data-testid="companion-header-stage-chip"');
    expect(zhHeader).toContain('data-actionable="true"');
    expect(zhHeader).toContain('老年');
    expect(zhHeader).toContain('交接');

    const enHeader = render(createElement(CompanionHeader, { agentId: 'codex', agentName: 'Codex' }), 'en-US', makeClient('Milo'));
    expect(enHeader).toContain('data-testid="companion-header-stage-chip"');
    expect(enHeader).toContain('Elder');
    expect(enHeader).toContain('Handover');
    expect(CJK_RE.test(enHeader), `CompanionHeader en-US leaked CJK: ${enHeader}`).toBe(false);

    const cardSource = readFileSync(join(companionDir, 'CompanionCard.tsx'), 'utf8');
    expect(cardSource).toContain("testId: 'companion-card-menu-handover'");
    expect(cardSource).toContain('useContextMenuTrigger');

    // Collapsed sidebar strip button shows amber dot for elder_new and hides dot when snoozed
    const stripElder = render(createElement(CompanionStripButton), 'zh-CN', makeClient('团子'));
    expect(stripElder).toContain('data-testid="companion-strip-elder-dot"');
    expect(stripElder).toContain('data-tone="amber"');

    useCompanionStore.getState().acknowledgeElderCue('acat_elder_226');
    expect(useCompanionStore.getState().acknowledgedElderCatId).toBe('acat_elder_226');
    const stripAcked = render(createElement(CompanionStripButton, { acknowledgedCatId: 'acat_elder_226' }), 'zh-CN', makeClient('团子'));
    expect(stripAcked).not.toContain('data-testid="companion-strip-elder-dot"');
    useCompanionStore.getState().clearElderCueAck();
    expect(useCompanionStore.getState().acknowledgedElderCatId).toBeUndefined();

    // Mobile session list promotes first-level elder handover pill and App phone shell mounts HandoffCeremony
    const mobileSessionsSrc = readFileSync(join(companionDir, '..', 'mobile', 'MobileSessionsPage.tsx'), 'utf8');
    expect(mobileSessionsSrc).toContain('data-testid="mobile-kitten-handover-btn"');
    expect(mobileSessionsSrc).toContain('data-testid="mobile-elder-cue-dot"');
    const appSrc = readFileSync(join(companionDir, '..', 'App.tsx'), 'utf8');
    expect(appSrc).toContain('<HandoffCeremony/>');
  });

  it('renders ElderHandoverBanner cleanly for peak-elder, pending proposal, and running ceremony in zh-CN & en-US without native controls', () => {
    const peakModel = elderBannerState(makeLifecycle());
    const zhPeak = render(
      createElement(ElderHandoverBannerView, {
        catName: '团子',
        model: peakModel,
        open: true,
        onOpenCeremony: vi.fn(),
        onSnooze: vi.fn(),
        onDismiss: vi.fn()
      }),
      'zh-CN'
    );
    expect(zhPeak).toContain('data-testid="elder-handover-banner"');
    expect(zhPeak).toContain('data-mode="elder"');
    expect(zhPeak).toContain('「团子」已进入老年，建议交接给下一代');
    expect(zhPeak).toContain('交接给下一代');
    expect(zhPeak).toContain('10 轮后再提醒');
    expect(zhPeak).toContain('data-testid="elder-banner-dismiss-btn"');
    expect(zhPeak).not.toMatch(/<select\b|<input\b|\btitle="/);

    const enPeak = render(
      createElement(ElderHandoverBannerView, {
        catName: 'Milo',
        model: peakModel,
        open: true,
        onOpenCeremony: vi.fn(),
        onSnooze: vi.fn(),
        onDismiss: vi.fn()
      }),
      'en-US'
    );
    expect(enPeak).toContain('reached Elder stage — ready for handover');
    expect(enPeak).toContain('Hand Over');
    expect(enPeak).toContain('Snooze 10 turns');
    expect(CJK_RE.test(enPeak), `ElderHandoverBanner en-US leaked CJK: ${enPeak}`).toBe(false);

    const proposedModel = elderBannerState(makeLifecycle({
      handoff: makeHandoff({
        id: 'ahand_p1',
        state: 'proposed',
        reasons: [{ metric: 'totalTokens', level: 'handoff', value: 1_200_000_000, threshold: 1_000_000_000 }]
      })
    }));
    const zhProposed = render(
      createElement(ElderHandoverBannerView, {
        catName: '团子',
        model: proposedModel,
        open: true,
        onOpenCeremony: vi.fn(),
        onSnooze: vi.fn(),
        onDismiss: vi.fn()
      }),
      'zh-CN'
    );
    expect(zhProposed).toContain('data-mode="proposed"');
    expect(zhProposed).toContain('查看交接提议');
    expect(zhProposed).toContain('累计 Token 1200.0m/1000.0m');

    const runningModel = elderBannerState(makeLifecycle({
      handoff: makeHandoff({ id: 'ahand_r1', state: 'spawning' })
    }));
    const zhRunning = render(
      createElement(ElderHandoverBannerView, {
        catName: '团子',
        model: runningModel,
        open: true,
        onOpenCeremony: vi.fn()
      }),
      'zh-CN'
    );
    expect(zhRunning).toContain('data-mode="running"');
    expect(zhRunning).toContain('查看进度');
    expect(zhRunning).not.toContain('elder-banner-snooze-btn');
    expect(zhRunning).not.toContain('elder-banner-dismiss-btn');

    const closedHtml = render(
      createElement(ElderHandoverBannerView, {
        catName: '团子',
        model: peakModel,
        open: false,
        onOpenCeremony: vi.fn()
      }),
      'zh-CN'
    );
    expect(closedHtml).not.toContain('data-testid="elder-handover-banner"');
  });

  it('provides keyboard focus-visible, dark-mode parity, mobile 44px touch targets, GPU-only unread dot ping, and reduced-motion rules in lifecycle.css', () => {
    const css = readFileSync(join(companionDir, 'lifecycle.css'), 'utf8');
    expect(css).toContain('.ui-stage-chip-action:focus-visible');
    expect(css).toContain('html[data-theme="dark"] .ui-stage-chip-action');
    expect(css).toContain('.ui-elder-dot[data-tone="amber"]');
    expect(css).toContain('.ui-elder-dot[data-tone="urgent"]');
    expect(css).toContain('html[data-theme="dark"] .ui-elder-dot[data-tone="amber"]');
    expect(css).toContain('html[data-theme="dark"] .ui-elder-dot[data-tone="urgent"]');
    expect(css).toContain('@keyframes ui-elder-dot-ping');
    expect(css).toContain('.ui-mobile-elder-btn');
    expect(css).toContain('.ui-handoff-flag:focus-visible');
    expect(css).toContain('.ui-elder-banner');
    expect(css).toContain('html[data-theme="dark"] .ui-elder-banner');
    expect(css).toContain('min-height: 44px');
    const reduceStart = css.indexOf('@media (prefers-reduced-motion: reduce)');
    expect(reduceStart).toBeGreaterThan(-1);
    const reduceBlock = css.slice(reduceStart, reduceStart + 600);
    expect(reduceBlock).toContain('.ui-elder-dot[data-pulse="true"]::after');
    expect(reduceBlock).toContain('.ui-stage-chip-action');
  });
});
