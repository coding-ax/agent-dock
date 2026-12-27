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

  it('renders restrained icon-only SuperAgent switch in composer-top-bar adjacent to engine in draft & session modes (zh-CN & en-US)', () => {
    // Migrated to v2 §3.4: default composer renders NO composer-top-bar; SuperAgent lives inside ⚙︎ tools popover with 6px accent dot when non-default.
    const draftOffClosed = renderComposer({ draft: true, orchestratorMode: 'off' }, { locale: 'zh-CN' });
    expect(draftOffClosed).not.toContain('data-testid="composer-top-bar"');
    expect(draftOffClosed).toContain('data-testid="composer-tools-trigger"');
    expect(draftOffClosed).toContain('data-state="default"');
    expect(draftOffClosed).toContain('data-testid="composer-model-capsule"');
    expect(draftOffClosed).toContain('data-testid="composer-agent-trigger"');
    expect(draftOffClosed).toContain('data-testid="composer-model-trigger"');

    // 1. Draft off with tools open: SuperAgent segmented control + engine trigger live inside composer-tools-popover
    const draftOffZh = renderComposer({ draft: true, orchestratorMode: 'off', initialPanel: 'tools' }, { locale: 'zh-CN' });
    expect(draftOffZh).toContain('data-testid="composer-tools-popover"');
    expect(draftOffZh).toContain('data-testid="composer-superagent-trigger"');
    expect(draftOffZh).toContain('data-orchestrator-mode="off"');
    expect(draftOffZh).toContain('data-testid="composer-engine-trigger"');

    // 2. Draft on: tools trigger shows customized dot (NO colored strip above editor!) + draft SuperAgent placeholder
    const draftOnZh = renderComposer({ draft: true, orchestratorMode: 'on', initialPanel: 'tools' }, { locale: 'zh-CN' });
    expect(draftOnZh).toContain('data-state="customized"');
    expect(draftOnZh).toContain('data-testid="composer-tools-dot"');
    expect(draftOnZh).toContain('data-orchestrator-mode="on"');
    expect(draftOnZh).toContain('直接以编排模式创建会话');

    const draftOnEn = renderComposer({ draft: true, orchestratorMode: 'on', initialPanel: 'tools' }, { locale: 'en-US' });
    expect(draftOnEn).toContain('data-orchestrator-mode="on"');
    expect(draftOnEn).toContain('creates an orchestrator session on send');
    expect(CJK_RE.test(draftOnEn)).toBe(false);

    // 3. Draft once: customized dot + 1-turn draft placeholder
    const draftOnceZh = renderComposer({ draft: true, orchestratorMode: 'once', initialPanel: 'tools' }, { locale: 'zh-CN' });
    expect(draftOnceZh).toContain('data-orchestrator-mode="once"');
    expect(draftOnceZh).toContain('data-state="customized"');
    expect(draftOnceZh).toContain('首条消息将自动拆活派发子会话');

    const draftOnceEn = renderComposer({ draft: true, orchestratorMode: 'once', initialPanel: 'tools' }, { locale: 'en-US' });
    expect(draftOnceEn).toContain('first message will delegate side tasks');
    expect(CJK_RE.test(draftOnceEn)).toBe(false);

    // 4. Draft submitting locks the tools trigger, model trigger, and send button
    const draftBusy = renderComposer({ draft: true, sending: true, orchestratorMode: 'on' }, { locale: 'zh-CN' });
    expect(draftBusy).toMatch(/data-testid="composer-tools-trigger"[^>]*disabled/);
    expect(draftBusy).toMatch(/data-testid="composer-model-trigger"[^>]*disabled/);
    expect(draftBusy).toContain('data-testid="composer-submit-loading"');

    // 5. Existing session mode: SuperAgent inside tools popover reflects switching spinner & active placeholder
    const sessionOnEn = renderComposer({
      draft: false,
      engine: 'acpx',
      onEngineChange: undefined,
      orchestratorMode: 'on',
      onOrchestratorModeChange: () => undefined,
      initialPanel: 'tools'
    }, { locale: 'en-US' });
    expect(sessionOnEn).toContain('data-testid="composer-superagent-trigger"');
    expect(sessionOnEn).toContain('SuperAgent active: complex tasks will dispatch side sessions');
    expect(CJK_RE.test(sessionOnEn)).toBe(false);

    const sessionSwitching = renderComposer({
      draft: false,
      engine: 'acpx',
      onEngineChange: undefined,
      orchestratorMode: 'on',
      switchingOrchestrator: true,
      onOrchestratorModeChange: () => undefined,
      initialPanel: 'tools'
    }, { locale: 'zh-CN' });
    expect(sessionSwitching).toMatch(/data-testid="composer-superagent-trigger"[^>]*aria-busy="true"/);

    // 6. Hidden for companion lockedTarget or when session cannot toggle SuperAgent (main/worker)
    const companionLocked = renderComposer({
      draft: true,
      lockedTarget: createElement('span', null, '团子 · 主会话'),
      onEngineChange: undefined,
      onOrchestratorModeChange: undefined,
      initialPanel: 'tools'
    }, { locale: 'zh-CN' });
    expect(companionLocked).not.toContain('composer-superagent-trigger');
    expect(companionLocked).not.toContain('data-testid="composer-top-bar"');
  });

  it('renders restrained inline SuperAgent trigger and placeholder in Phone Shell (390px mobile)', () => {
    const phoneOff = renderComposer({ draft: true, orchestratorMode: 'off' }, { locale: 'zh-CN', shellMode: 'phone' });
    expect(phoneOff).toContain('data-testid="phone-composer-wrap"');
    expect(phoneOff).toContain('data-testid="phone-composer-add-btn"');
    expect(phoneOff).toContain('data-state="default"');

    const phoneOnEn = renderComposer({ draft: true, orchestratorMode: 'on' }, { locale: 'en-US', shellMode: 'phone' });
    expect(phoneOnEn).toContain('data-testid="phone-composer-add-btn"');
    expect(phoneOnEn).toContain('data-state="customized"');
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
    expect(draftZh).toContain('data-testid="composer-tools-trigger"');
    expect(draftZh).toContain('data-testid="composer-model-capsule"');
    expect(draftZh).not.toContain('data-testid="composer-top-bar"');

    const draftEn = renderDraft('en-US');
    expect(draftEn).toContain('data-testid="composer-tools-trigger"');
    expect(CJK_RE.test(draftEn)).toBe(false);

    // SessionPane no longer duplicates the bulky header SuperAgent button; it passes orchestratorMode to Composer
    const sessionPaneSrc = readFileSync(join(sourceDir, 'SessionPane.tsx'), 'utf8');
    expect(sessionPaneSrc).not.toContain('data-testid="session-superagent-toggle"');
    expect(sessionPaneSrc).toContain('onOrchestratorModeChange: handleSetOrchestratorMode');
  });

  it('G8: keeps model capsule triggers grouped, limits bottom bar density (<=6 session / <=7 draft), and never shifts editor on plain-text toggle', () => {
    const sessionHtml = renderComposer({
      draft: false,
      reasoningEfforts: [{ id: 'high', name: 'High' }],
      currentReasoningEffort: 'high',
      onEngineChange: undefined
    });
    expect(sessionHtml).not.toContain('data-testid="composer-top-bar"');
    const capsuleStart = sessionHtml.indexOf('data-testid="composer-model-capsule"');
    const bottomStart = sessionHtml.indexOf('data-testid="composer-bottom-bar"');
    expect(capsuleStart).toBeGreaterThan(bottomStart);
    const capsuleSlice = sessionHtml.slice(capsuleStart, sessionHtml.indexOf('data-testid="composer-tools-trigger"'));
    expect(capsuleSlice).toContain('data-testid="composer-model-trigger"');
    expect(capsuleSlice).toContain('data-testid="composer-reasoning-trigger"');

    // Bottom bar direct interactive item budget: session <= 6, draft <= 7
    // (In session mode: attach, model-capsule, tools, send = 4 direct interactive groups; draft adds workspace = 5 <= 7)
    const draftHtml = renderComposer({
      draft: true,
      reasoningEfforts: [{ id: 'high', name: 'High' }],
      currentReasoningEffort: 'high'
    });
    const draftCapsuleSlice = draftHtml.slice(
      draftHtml.indexOf('data-testid="composer-model-capsule"'),
      draftHtml.indexOf('data-testid="composer-workspace-trigger"')
    );
    expect(draftCapsuleSlice).toContain('data-testid="composer-agent-trigger"');
    expect(draftCapsuleSlice).toContain('data-testid="composer-model-trigger"');
    expect(draftCapsuleSlice).toContain('data-testid="composer-reasoning-trigger"');

    const sessionBarSlice = sessionHtml.slice(bottomStart);
    const sessionInteractiveSlots = [
      'composer-attach-trigger',
      'composer-model-capsule',
      'composer-workspace-trigger',
      'composer-tools-trigger',
      'composer-ai-assist',
      'composer-voice-toggle',
      'composer-send-mode-toggle',
      'composer-send-trigger'
    ].filter(id => sessionBarSlice.includes(`data-testid="${id}"`));
    expect(sessionInteractiveSlots.length).toBeLessThanOrEqual(6);

    const draftBarSlice = draftHtml.slice(draftHtml.indexOf('data-testid="composer-bottom-bar"'));
    const draftInteractiveSlots = [
      'composer-attach-trigger',
      'composer-model-capsule',
      'composer-workspace-trigger',
      'composer-tools-trigger',
      'composer-ai-assist',
      'composer-voice-toggle',
      'composer-send-mode-toggle',
      'composer-send-trigger'
    ].filter(id => draftBarSlice.includes(`data-testid="${id}"`));
    expect(draftInteractiveSlots.length).toBeLessThanOrEqual(7);

    // Tools popover exposes all 5 migrated controls when opened
    const toolsOpen = renderComposer({
      draft: true,
      reasoningEfforts: [{ id: 'high', name: 'High' }],
      currentReasoningEffort: 'high',
      onSystemPromptChange: () => undefined,
      askUserQuestionEnabled: true,
      onToggleAskUserQuestion: () => undefined,
      initialPanel: 'tools'
    });
    expect(toolsOpen).toContain('data-testid="composer-superagent-trigger"');
    expect(toolsOpen).toContain('data-testid="composer-output-plugins-trigger"');
    expect(toolsOpen).toContain('data-testid="draft-system-prompt-trigger"');
    expect(toolsOpen).toContain('data-testid="composer-editor-mode-toggle"');
    expect(toolsOpen).toContain('data-testid="composer-engine-trigger"');
    // Zero status banner strip inserted above editor
    expect(toolsOpen).not.toContain('data-has-top-bar="true"');
  });
});
