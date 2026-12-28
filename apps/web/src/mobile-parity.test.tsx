import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from './HoverTooltip';
import { I18nProvider, setLocalePreference } from './i18n';

vi.mock('./mobile/shell-mode', () => ({
  useActiveShellMode: () => 'phone'
}));

import { Composer } from './Composer';

const AGENTS = [
  { id: 'codex', name: 'Codex' },
  { id: 'claude', name: 'Claude Code' }
] as const;

function renderPhoneComposer(overrides: Record<string, unknown> = {}, locale: 'zh-CN' | 'en-US' = 'zh-CN') {
  setLocalePreference(locale);
  return renderToStaticMarkup(
    createElement(I18nProvider, { locale },
      createElement(TooltipProvider, null,
        createElement(Composer, {
          sessionId: 'ses_phone_parity',
          state: 'idle',
          value: '',
          references: [],
          sending: false,
          mode: 'queue',
          queuedTasks: [],
          skills: [],
          models: [{ id: 'openai/gpt-5.3-codex', name: 'GPT-5.3 Codex' }],
          reasoningEfforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }],
          currentModel: 'openai/gpt-5.3-codex',
          currentReasoningEffort: 'high',
          advertisedCommands: [],
          modelReadiness: { kind: 'ready' },
          switchingModel: false,
          switchingReasoningEffort: false,
          refreshingModels: false,
          agents: [...AGENTS],
          currentAgentId: 'codex',
          onAgentChange: () => undefined,
          engine: 'acpx',
          onEngineChange: () => undefined,
          orchestratorMode: 'off',
          onOrchestratorModeChange: () => undefined,
          askUserQuestionEnabled: true,
          onToggleAskUserQuestion: () => undefined,
          voiceEnabled: true,
          onToggleVoice: () => undefined,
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
          onRefreshModels: () => undefined,
          ...overrides
        })
      )
    )
  );
}

describe('Mobile 390px visual & functional parity with Desktop', () => {
  it('renders monochrome mobile Composer header (Plugins, SuperAgent, Engine), ModelVendorLogo capsule, AI assist, and Voice toggle', () => {
    const html = renderPhoneComposer({ draft: false });
    expect(html).toContain('data-testid="phone-composer-header"');
    expect(html).toContain('data-testid="phone-header-plugins"');
    expect(html).toContain('data-testid="phone-header-superagent"');
    expect(html).toContain('data-testid="phone-header-engine-badge"');
    expect(html).toContain('data-testid="phone-chip-model"');
    expect(html).toContain('data-cascade-levels="2"');
    expect(html).toContain('data-has-reasoning="true"');
    expect(html).toContain('data-testid="model-vendor-logo-openai"');
    expect(html).toContain('data-testid="phone-chip-reasoning-label"');
    expect(html).toContain('data-testid="phone-composer-voice-toggle"');
    expect(html).toContain('data-testid="phone-composer-attach-btn"');
    expect(html).toContain('data-testid="phone-composer-add-btn"');
  });

  it('gracefully hides reasoning label on mobile capsule for Claude / no-reasoning models and supports draft engine selector with zero en-US CJK leaks', () => {
    try {
      const htmlEn = renderPhoneComposer({
        draft: true,
        currentAgentId: 'claude',
        models: [{ id: 'claude-opus-4-6', name: 'Claude Opus 4.6' }],
        currentModel: 'claude-opus-4-6',
        reasoningEfforts: [],
        currentReasoningEffort: undefined
      }, 'en-US');
      expect(htmlEn).toContain('data-testid="phone-composer-header"');
      expect(htmlEn).toContain('data-testid="phone-header-engine"');
      expect(htmlEn).toContain('data-cascade-levels="2"');
      expect(htmlEn).toContain('data-has-reasoning="false"');
      expect(htmlEn).toContain('data-testid="model-vendor-logo-anthropic"');
      expect(htmlEn).not.toContain('data-testid="phone-chip-reasoning-label"');
      expect(/[\u4e00-\u9fff]/.test(htmlEn)).toBe(false);
    } finally {
      setLocalePreference('zh-CN');
    }
  });

  it('uses icon-first header controls with ACPX/Herdr naming and full-color model brand logo on mobile', () => {
    const html = renderPhoneComposer({
      draft: false,
      engine: 'acpx',
      orchestratorMode: 'off',
      currentModel: 'gemini-3-pro',
      models: [{ id: 'gemini-3-pro', name: 'Gemini 3 Pro' }]
    });
    expect(html).toContain('data-testid="phone-header-engine-badge"');
    expect(html).toContain('>ACPX<');
    expect(html).not.toContain('结构化');
    expect(html).toContain('data-brand="gemini"');
    expect(html).toContain('data-color-mode="brand"');
    // SuperAgent off state is icon-only (no verbose "SuperAgent" label crowding 390px header)
    expect(html).toMatch(/data-testid="phone-header-superagent"[^>]*aria-label=/);
    expect(html).not.toContain('>SuperAgent<');
  });
});
