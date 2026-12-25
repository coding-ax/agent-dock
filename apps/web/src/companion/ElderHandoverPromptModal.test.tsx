import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AssistantLifecycleLight } from '../api';
import { I18nProvider, resetLocaleForTest } from '../i18n';
import { ElderHandoverPromptModal } from './ElderHandoverPromptModal';
import { useCompanionStore } from './companion-store';

const CJK_RE = /[\u4e00-\u9fff]/;
const companionDir = dirname(fileURLToPath(import.meta.url));

const elderLifecycle: AssistantLifecycleLight = {
  cat: {
    id: 'acat_elder_1',
    familyId: 'afam_1',
    generation: 2,
    name: 'Milo',
    lifeStage: 'elder',
    peakAgeScore: 0.94,
    rounds: 180,
    adoptedAt: '2026-12-01T08:00:00.000Z'
  },
  level: 'handoff',
  metrics: {
    rounds: 180,
    totalTurns: 1240,
    ownerTurns: 165,
    compactions: 5,
    contextPercent: 22,
    totalTokens: 1_520_000_000,
    uptimeDays: 18.5
  },
  reasons: [
    { metric: 'totalTokens', level: 'handoff', value: 1_520_000_000, threshold: 1_000_000_000 },
    { metric: 'totalTurns', level: 'handoff', value: 1240, threshold: 1000 }
  ],
  elderNag: {
    active: true,
    shouldPrompt: true,
    snoozed: false,
    remainingSnoozeTurns: 0,
    windowTurns: 10,
    ownerTurns: 165,
    executingHandoff: false,
    reasons: [
      { metric: 'totalTokens', level: 'handoff', value: 1_520_000_000, threshold: 1_000_000_000 },
      { metric: 'totalTurns', level: 'handoff', value: 1240, threshold: 1000 }
    ]
  },
  handoff: null,
  lastHandoff: null,
  maintenance: null,
  ancestorSessionIds: []
};

afterEach(() => {
  useCompanionStore.getState().closeCeremony();
  resetLocaleForTest('zh-CN');
});

describe('ElderHandoverPromptModal & SessionPane pre-turn elder interception', () => {
  it('renders elder reasons, memory-preservation reassurance, 10-turn AntD checkbox, and Skip/Handover actions in zh-CN', () => {
    const html = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh-CN' },
        createElement(ElderHandoverPromptModal, {
          open: true,
          catName: '橘座',
          lifecycle: elderLifecycle,
          onHandover: vi.fn(),
          onSkip: vi.fn(),
          onDismiss: vi.fn()
        })
      )
    );
    expect(html).toContain('「橘座」已进入老年，建议先交接');
    expect(html).toContain('第 2 代 · 老年');
    expect(html).toContain('老化度 94%');
    expect(html).toContain('累计 Token 1520.0m/1000.0m');
    expect(html).toContain('保留并提炼之前的信息');
    expect(html).toContain('任务、便签、文件引用、要点与对话摘要都会进入交接包');
    expect(html).toContain('最近 10 轮主人消息不再提醒（含本轮，系统与定时任务不计入，第 11 轮恢复）');
    expect(html).toContain('这次跳过');
    expect(html).toContain('立即交接');
    expect(html).toContain('ant-checkbox');
  });

  it('renders en-US modal with zero CJK leakage', () => {
    resetLocaleForTest('en-US');
    const html = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en-US' },
        createElement(ElderHandoverPromptModal, {
          open: true,
          catName: 'Milo',
          lifecycle: elderLifecycle,
          onHandover: vi.fn(),
          onSkip: vi.fn(),
          onDismiss: vi.fn()
        })
      )
    );
    expect(html).toContain('is in Elder stage');
    expect(html).toContain('Handover preserves and distills prior context');
    expect(html).toContain('next 10 owner messages');
    expect(html).toContain('Skip This Turn');
    expect(html).toContain('Hand Over Now');
    expect(CJK_RE.test(html)).toBe(false);
  });

  it('stores onSkipTurn callback on companion ceremony store so open proposed handoff avoids double modals', () => {
    const onSkipTurn = vi.fn();
    useCompanionStore.getState().openCeremony('ahand_open_1', { onSkipTurn });
    const ceremony = useCompanionStore.getState().ceremony;
    expect(ceremony?.handoffId).toBe('ahand_open_1');
    expect(ceremony?.onSkipTurn).toBe(onSkipTurn);

    ceremony?.onSkipTurn?.();
    expect(onSkipTurn).toHaveBeenCalledTimes(1);

    useCompanionStore.getState().closeCeremony();
    expect(useCompanionStore.getState().ceremony).toBeUndefined();
  });

  it('enforces SessionPane pre-turn intercept contract: main-only, skips /btw, preserves draft, and delegates to HandoffCeremony when proposed handoff exists', () => {
    const sessionPaneSource = readFileSync(join(companionDir, '..', 'SessionPane.tsx'), 'utf8');
    const submitStart = sessionPaneSource.indexOf('const submit = (submittedValue: string) => {');
    const submitBlock = sessionPaneSource.slice(submitStart, submitStart + 3600);
    // /btw check runs BEFORE elder interception
    const btwIdx = submitBlock.indexOf('matchSideChatTrigger');
    const nagIdx = submitBlock.indexOf('elderNag?.shouldPrompt');
    expect(btwIdx).toBeGreaterThan(-1);
    expect(nagIdx).toBeGreaterThan(btwIdx);
    // Only main non-secondary session intercepts
    expect(submitBlock).toContain('if (isMain && !secondary)');
    // Delegates directly to HandoffCeremony with onSkipTurn when proposedHandoffId exists (zero duplicate modals)
    expect(submitBlock).toContain('if (elderNag.proposedHandoffId)');
    expect(submitBlock).toContain('openCeremony(elderNag.proposedHandoffId');
    expect(submitBlock).toContain('onSkipTurn: () => executeSubmit(submittedValue)');
    // Never clears draft before interception
    const clearInSubmit = submitBlock.indexOf("composerTextarea.current?.setValue('')");
    const btwEnd = submitBlock.indexOf('return;\n      }\n    }');
    expect(clearInSubmit).toBeLessThan(btwEnd);

    const ceremonySource = readFileSync(join(companionDir, 'HandoffCeremony.tsx'), 'utf8');
    expect(ceremonySource).toContain('ceremony-snooze-10-checkbox');
    expect(ceremonySource).toContain('ceremony-skip-turn-btn');
    expect(ceremonySource).toContain('assistantSnoozeElderNag');
    expect(ceremonySource).toContain('保留并提炼之前的信息');
  });
});
