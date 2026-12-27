import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BUILTIN_ASK_USER_QUESTION_PLUGIN_ID, type SessionOrchestratorMode } from '@agent-dock/agent-dock-shared';

vi.mock('./ComposerEditor', () => ({
  ComposerEditor: ({ placeholder, hasTopBar }: { placeholder?: unknown; hasTopBar?: boolean }) =>
    createElement(
      'div',
      { className: 'composer-editor', 'data-has-top-bar': hasTopBar ? 'true' : undefined },
      placeholder as any
    )
}));
vi.mock('./AiTextAssist', () => ({
  AiTextAssistControl: () => null,
  AiUndoCapsule: () => null,
  useAiFlash: () => ({ flashClass: '', triggerFlash: () => undefined })
}));

import { Composer } from './Composer';
import { buildDraftSessionCreatePayload, DraftComposer } from './DraftComposer';
import { TooltipProvider } from './HoverTooltip';
import { I18nProvider, resetLocaleForTest, setLocalePreference } from './i18n';
import { ShellModeContext } from './mobile/shell-mode';
import { getSuperagentModeOptions, getSuperagentShortStatus, getSuperagentTooltip } from './composer-superagent';
import type { Agent } from './api';

const sourceDir = dirname(fileURLToPath(import.meta.url));
const CJK_RE = /[\u4e00-\u9fff]/;

const sampleAgents: Agent[] = [{
  id: 'codex',
  name: 'Codex',
  command: 'codex',
  args: [],
  protocol: 'acp',
  cwd: '/Users/codeax/workspace/agent-dock',
  env: {},
  permissionMode: 'full-trust',
  timeout: 60_000,
  capabilities: { pause: false, resume: true },
  builtin: true
}];

type ComposerProps = Parameters<typeof Composer>[0];

const baseProps: ComposerProps = {
  sessionId: 'ses_1',
  state: 'idle',
  draft: true,
  value: '',
  references: [],
  sending: false,
  mode: 'queue',
  queuedTasks: [],
  skills: [],
  models: [{ id: 'default', name: 'Default' }],
  reasoningEfforts: [],
  currentModel: 'default',
  advertisedCommands: [],
  modelReadiness: { kind: 'ready' },
  switchingModel: false,
  switchingReasoningEffort: false,
  refreshingModels: false,
  agents: sampleAgents,
  currentAgentId: 'codex',
  engine: 'acpx',
  onEngineChange: () => undefined,
  orchestratorMode: 'off',
  onOrchestratorModeChange: () => undefined,
  onChange: () => undefined,
  onReferencesChange: () => undefined,
  onModeChange: () => undefined,
  onSubmit: () => undefined,
  onInterrupt: () => undefined,
  onCancelQueued: () => undefined,
  onSteerQueued: () => undefined,
  onEditQueued: () => undefined,
  onModelChange: () => undefined,
  onReasoningEffortChange: () => undefined,
  onRefreshModels: () => undefined
};

function renderComposer(
  overrides: Partial<ComposerProps> = {},
  options: { locale?: 'zh-CN' | 'en-US'; shellMode?: 'desktop' | 'phone' } = {}
) {
  const locale = options.locale ?? 'zh-CN';
  const shellMode = options.shellMode ?? 'desktop';
  setLocalePreference(locale);
  const props = { ...baseProps, ...overrides } as ComposerProps;
  return renderToStaticMarkup(
    createElement(
      ShellModeContext.Provider,
      { value: shellMode },
      createElement(
        I18nProvider,
        { locale },
        createElement(TooltipProvider, null, createElement(Composer, props))
      )
    )
  );
}

afterEach(() => {
  resetLocaleForTest('system', 'zh-CN');
});

describe('Composer SuperAgent top-right restrained icon toggle & DraftComposer creation (Issue #178)', () => {
  it('provides strictly concrete off/on/once options with bilingual copy and zero CJK leakage in en-US', () => {
    const zh = (z: string, _e: string) => z;
    const en = (_z: string, e: string) => e;

    for (const draft of [true, false]) {
      const zhOpts = getSuperagentModeOptions(zh, draft);
      const enOpts = getSuperagentModeOptions(en, draft);
      expect(zhOpts.map(o => o.value)).toEqual(['off', 'on', 'once']);
      expect(enOpts.map(o => o.value)).toEqual(['off', 'on', 'once']);
      for (const opt of enOpts) {
        expect(CJK_RE.test(opt.title)).toBe(false);
        expect(CJK_RE.test(opt.desc)).toBe(false);
      }
      for (const mode of ['off', 'on', 'once'] as SessionOrchestratorMode[]) {
        expect(getSuperagentTooltip(zh, mode, draft).length).toBeGreaterThan(10);
        const enTip = getSuperagentTooltip(en, mode, draft);
        expect(enTip.length).toBeGreaterThan(10);
        expect(CJK_RE.test(enTip)).toBe(false);
        expect(CJK_RE.test(getSuperagentShortStatus(en, mode))).toBe(false);
      }
    }
  });

  it('builds draft session creation payload with orchestratorMode only when active (on/once), preserving off compatibility', () => {
    const offPayload = buildDraftSessionCreatePayload({
      agentId: 'codex',
      engine: 'acpx',
      cwd: '/tmp/ws',
      orchestratorMode: 'off'
    });
    expect(offPayload).toEqual({
      agentId: 'codex',
      engine: 'acpx',
      deferStart: true,
      cwd: '/tmp/ws'
    });
    expect('orchestratorMode' in offPayload).toBe(false);

    const onPayload = buildDraftSessionCreatePayload({
      agentId: 'codex',
      engine: 'herder',
      model: 'gpt-5',
      reasoningEffort: 'high',
      systemPrompt: '  Act carefully  ',
      outputPluginOverrides: { [BUILTIN_ASK_USER_QUESTION_PLUGIN_ID]: false },
      orchestratorMode: 'on'
    });
    expect(onPayload).toEqual({
      agentId: 'codex',
      engine: 'herder',
      deferStart: true,
      model: 'gpt-5',
      reasoningEffort: 'high',
      systemPrompt: 'Act carefully',
      outputPlugins: { [BUILTIN_ASK_USER_QUESTION_PLUGIN_ID]: false },
      askUserQuestionEnabled: false,
      orchestratorMode: 'on'
    });

    const oncePayload = buildDraftSessionCreatePayload({
      agentId: 'codex',
      engine: 'acpx',
      orchestratorMode: 'once'
    });
    expect(oncePayload).toMatchObject({
      agentId: 'codex',
      engine: 'acpx',
      deferStart: true,
      orchestratorMode: 'once'
    });
  });

  it('folds SuperAgent into the composer + menu when off and surfaces an active status pill when on/once (zh-CN & en-US)', () => {
    // 1. Draft off (default): clean zero-top-bar Composer with + menu carrying orchestrator metadata
    const draftOffZh = renderComposer({ draft: true, orchestratorMode: 'off' }, { locale: 'zh-CN' });
    expect(draftOffZh).not.toContain('data-testid="composer-top-bar"');
    expect(draftOffZh).toContain('data-testid="composer-more-trigger"');
    expect(draftOffZh).toContain('data-orchestrator-mode="off"');

    // 2. Draft on: sky active status pill in composer-top-bar + draft SuperAgent placeholder
    const draftOnZh = renderComposer({ draft: true, orchestratorMode: 'on' }, { locale: 'zh-CN' });
    expect(draftOnZh).toContain('data-testid="composer-top-bar"');
    expect(draftOnZh).toContain('data-testid="composer-superagent-trigger"');
    expect(draftOnZh).toContain('data-orchestrator-mode="on"');
    expect(draftOnZh).toContain('bg-sky-50/90');
    expect(draftOnZh).toContain('fill-current');
    expect(draftOnZh).toContain('直接以编排模式创建会话');

    const draftOnEn = renderComposer({ draft: true, orchestratorMode: 'on' }, { locale: 'en-US' });
    expect(draftOnEn).toContain('data-orchestrator-mode="on"');
    expect(draftOnEn).toContain('creates an orchestrator session on send');
    expect(CJK_RE.test(draftOnEn)).toBe(false);

    // 3. Draft once: amber active state + 1-turn draft placeholder
    const draftOnceZh = renderComposer({ draft: true, orchestratorMode: 'once' }, { locale: 'zh-CN' });
    expect(draftOnceZh).toContain('data-orchestrator-mode="once"');
    expect(draftOnceZh).toContain('bg-amber-50/90');
    expect(draftOnceZh).toContain('首条消息将自动拆活派发子会话');

    const draftOnceEn = renderComposer({ draft: true, orchestratorMode: 'once' }, { locale: 'en-US' });
    expect(draftOnceEn).toContain('first message will delegate side tasks');
    expect(CJK_RE.test(draftOnceEn)).toBe(false);

    // 4. Draft submitting locks the active SuperAgent trigger
    const draftBusy = renderComposer({ draft: true, sending: true, orchestratorMode: 'on' }, { locale: 'zh-CN' });
    expect(draftBusy).toMatch(/data-testid="composer-superagent-trigger"[^>]*disabled/);

    // 5. Existing session mode: no permanent technical engine badge, shows active SuperAgent status pill
    const sessionOnEn = renderComposer({
      draft: false,
      engine: 'acpx',
      onEngineChange: undefined,
      orchestratorMode: 'on',
      onOrchestratorModeChange: () => undefined
    }, { locale: 'en-US' });
    expect(sessionOnEn).not.toContain('data-testid="session-engine-badge"');
    expect(sessionOnEn).toContain('data-testid="composer-superagent-trigger"');
    expect(sessionOnEn).toContain('SuperAgent active: complex tasks will dispatch side sessions');
    expect(CJK_RE.test(sessionOnEn)).toBe(false);

    const sessionSwitching = renderComposer({
      draft: false,
      engine: 'acpx',
      onEngineChange: undefined,
      orchestratorMode: 'on',
      switchingOrchestrator: true,
      onOrchestratorModeChange: () => undefined
    }, { locale: 'zh-CN' });
    expect(sessionSwitching).toMatch(/data-testid="composer-superagent-trigger"[^>]*aria-busy="true"/);
    expect(sessionSwitching).toMatch(/data-testid="composer-superagent-trigger"[^>]*disabled/);

    // 6. Hidden for companion lockedTarget or when session cannot toggle SuperAgent (main/worker)
    const companionLocked = renderComposer({
      draft: true,
      lockedTarget: createElement('span', null, '团子 · 主会话'),
      onEngineChange: undefined,
      onOrchestratorModeChange: undefined
    }, { locale: 'zh-CN' });
    expect(companionLocked).not.toContain('composer-superagent-trigger');
    expect(companionLocked).not.toContain('data-testid="composer-top-bar"');
  });

  it('renders restrained inline SuperAgent trigger and placeholder in Phone Shell (390px mobile)', () => {
    const phoneOff = renderComposer({ draft: true, orchestratorMode: 'off' }, { locale: 'zh-CN', shellMode: 'phone' });
    expect(phoneOff).toContain('data-testid="phone-composer-wrap"');
    expect(phoneOff).toContain('data-testid="composer-superagent-trigger"');
    expect(phoneOff).toContain('data-orchestrator-mode="off"');

    const phoneOnEn = renderComposer({ draft: true, orchestratorMode: 'on' }, { locale: 'en-US', shellMode: 'phone' });
    expect(phoneOnEn).toContain('data-testid="composer-superagent-trigger"');
    expect(phoneOnEn).toContain('data-orchestrator-mode="on"');
    expect(phoneOnEn).toContain('bg-sky-50/90');
    expect(phoneOnEn).toContain('SuperAgent mode active');
    expect(CJK_RE.test(phoneOnEn)).toBe(false);
  });

  it('mounts DraftComposer with the top-right SuperAgent trigger in zh-CN & en-US and converges SessionPane header', () => {
    const renderDraft = (locale: 'zh-CN' | 'en-US') => {
      setLocalePreference(locale);
      const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      return renderToStaticMarkup(
        createElement(
          QueryClientProvider,
          { client: qc },
          createElement(
            I18nProvider,
            { locale },
            createElement(
              TooltipProvider,
              null,
              createElement(DraftComposer, {
                agents: sampleAgents,
                sessions: [],
                onCreated: () => undefined
              })
            )
          )
        )
      );
    };

    const draftZh = renderDraft('zh-CN');
    expect(draftZh).toContain('data-testid="composer-more-trigger"');
    expect(draftZh).toContain('data-orchestrator-mode="off"');

    const draftEn = renderDraft('en-US');
    expect(draftEn).toContain('data-testid="composer-more-trigger"');
    expect(CJK_RE.test(draftEn)).toBe(false);

    // SessionPane no longer duplicates the bulky header SuperAgent button; it passes orchestratorMode to Composer
    const sessionPaneSrc = readFileSync(join(sourceDir, 'SessionPane.tsx'), 'utf8');
    expect(sessionPaneSrc).not.toContain('data-testid="session-superagent-toggle"');
    expect(sessionPaneSrc).toContain('onOrchestratorModeChange: handleSetOrchestratorMode');
  });
});
