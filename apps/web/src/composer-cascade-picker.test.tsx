import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Composer, ComposerModelPanel } from './Composer';
import { ComposerModelCascadePicker, resolveCascadePickerLayout, resolveReasoningEffortLevel } from './ComposerModelCascadePicker';
import { TooltipProvider } from './HoverTooltip';
import { I18nProvider, setLocalePreference } from './i18n';
import { localizeModelProbeWarning } from './ModelProbeWarningBanner';

const SAMPLE_AGENTS = [
  { id: 'codex', name: 'Codex' },
  { id: 'claude', name: 'Claude Code' },
  { id: 'antigravity', name: 'Google Antigravity' }
] as const;

const CODEX_MODELS = [
  { id: 'openai/gpt-5.3-codex', name: 'GPT-5.3 Codex' },
  { id: 'openai/o3', name: 'o3' }
] as const;

const CLAUDE_MODELS = [
  { id: 'claude-opus-4-6', name: 'Claude Opus 4.6' },
  { id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6' }
] as const;

const EFFORTS = [
  { id: 'low', name: 'Low' },
  { id: 'medium', name: 'Medium' },
  { id: 'high', name: 'High' }
] as const;

function makeBaseComposerProps(overrides: Record<string, unknown> = {}) {
  return {
    sessionId: 'ses_cascade_test',
    state: 'idle',
    value: '',
    references: [],
    sending: false,
    mode: 'queue' as const,
    queuedTasks: [],
    skills: [],
    models: [...CODEX_MODELS],
    reasoningEfforts: [...EFFORTS],
    currentModel: 'openai/gpt-5.3-codex',
    currentReasoningEffort: 'high',
    advertisedCommands: [],
    modelReadiness: { kind: 'ready' as const },
    switchingModel: false,
    switchingReasoningEffort: false,
    refreshingModels: false,
    agents: [...SAMPLE_AGENTS],
    currentAgentId: 'codex',
    onAgentChange: () => undefined,
    engine: 'acpx' as const,
    onEngineChange: () => undefined,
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
  };
}

describe('Codex-style unified cascading model picker & graceful degradation', () => {
  it('computes 3-level, 2-level, and 1-level layouts cleanly based on Agent column & reasoning effort availability', () => {
    // Draft + Codex (has reasoning efforts) -> 3 levels: Agent -> Model -> Reasoning
    expect(resolveCascadePickerLayout({
      showAgentColumn: true,
      agentCount: 3,
      reasoningEffortsCount: 3,
      reasoningCatalogLoading: false,
      switchingReasoningEffort: false,
      liveReasoningSwitchDisabled: false
    })).toEqual({ hasAgentLevel: true, hasReasoningLevel: true, levelCount: 3 });

    // Draft + Claude (no independent reasoning efforts) -> graceful 2 levels: Agent -> Model
    expect(resolveCascadePickerLayout({
      showAgentColumn: true,
      agentCount: 3,
      reasoningEffortsCount: 0,
      reasoningCatalogLoading: false,
      switchingReasoningEffort: false,
      liveReasoningSwitchDisabled: false
    })).toEqual({ hasAgentLevel: true, hasReasoningLevel: false, levelCount: 2 });

    // Active session + Codex (has reasoning efforts) -> 2 levels: Model -> Reasoning
    expect(resolveCascadePickerLayout({
      showAgentColumn: false,
      agentCount: 3,
      reasoningEffortsCount: 3,
      reasoningCatalogLoading: false,
      switchingReasoningEffort: false,
      liveReasoningSwitchDisabled: false
    })).toEqual({ hasAgentLevel: false, hasReasoningLevel: true, levelCount: 2 });

    // Active session + Claude (no independent reasoning efforts) -> graceful 1 level: Model only
    expect(resolveCascadePickerLayout({
      showAgentColumn: false,
      agentCount: 3,
      reasoningEffortsCount: 0,
      reasoningCatalogLoading: false,
      switchingReasoningEffort: false,
      liveReasoningSwitchDisabled: false
    })).toEqual({ hasAgentLevel: false, hasReasoningLevel: false, levelCount: 1 });

    // Catalog loading with zero efforts must not show an empty placeholder reasoning column
    expect(resolveCascadePickerLayout({
      showAgentColumn: true,
      agentCount: 3,
      reasoningEffortsCount: 0,
      reasoningCatalogLoading: true,
      switchingReasoningEffort: false,
      liveReasoningSwitchDisabled: false
    })).toEqual({ hasAgentLevel: true, hasReasoningLevel: false, levelCount: 2 });
  });

  it('renders unified 3-level desktop cascade (Agent -> Model -> Reasoning) with ModelVendorLogo on capsule and options', () => {
    setLocalePreference('zh-CN');
    const html = renderToStaticMarkup(
      createElement(I18nProvider, { locale: 'zh-CN' },
        createElement(TooltipProvider, null,
          createElement(Composer, makeBaseComposerProps({
            draft: true,
            initialPanel: 'models'
          }))
        )
      )
    );
    expect(html).toContain('data-testid="composer-model-capsule"');
    expect(html).toContain('data-cascade-levels="3"');
    expect(html).toContain('data-has-reasoning="true"');
    expect(html).toContain('data-testid="composer-model-cascade-popover"');
    expect(html).toContain('data-testid="composer-cascade-agent-pane"');
    expect(html).toContain('data-testid="composer-cascade-model-pane"');
    expect(html).toContain('data-testid="composer-cascade-reasoning-pane"');
    expect(html).toContain('data-testid="model-vendor-logo-openai"');
    expect(html).toContain('data-vendor="openai"');
    expect(html).toContain('data-testid="composer-reasoning-trigger"');
  });

  it('gracefully degrades to 2-level (draft) and 1-level (active session) without empty reasoning column for Claude / custom models', () => {
    setLocalePreference('zh-CN');
    // Draft + Claude (no reasoning efforts)
    const draftClaude = renderToStaticMarkup(
      createElement(I18nProvider, { locale: 'zh-CN' },
        createElement(TooltipProvider, null,
          createElement(Composer, makeBaseComposerProps({
            draft: true,
            currentAgentId: 'claude',
            models: [...CLAUDE_MODELS],
            currentModel: 'claude-opus-4-6',
            reasoningEfforts: [],
            currentReasoningEffort: undefined,
            initialPanel: 'models'
          }))
        )
      )
    );
    expect(draftClaude).toContain('data-cascade-levels="2"');
    expect(draftClaude).toContain('data-has-reasoning="false"');
    expect(draftClaude).toContain('data-testid="composer-cascade-agent-pane"');
    expect(draftClaude).toContain('data-testid="composer-cascade-model-pane"');
    expect(draftClaude).not.toContain('data-testid="composer-cascade-reasoning-pane"');
    expect(draftClaude).not.toContain('data-testid="composer-reasoning-trigger"');
    expect(draftClaude).toContain('data-vendor="anthropic"');

    // Active session + Claude (no reasoning efforts) -> 1 level, capsule shows only [Anthropic Logo] ModelName
    const sessionClaude = renderToStaticMarkup(
      createElement(I18nProvider, { locale: 'zh-CN' },
        createElement(TooltipProvider, null,
          createElement(Composer, makeBaseComposerProps({
            draft: false,
            currentAgentId: 'claude',
            models: [...CLAUDE_MODELS],
            currentModel: 'claude-opus-4-6',
            reasoningEfforts: [],
            currentReasoningEffort: undefined,
            initialPanel: 'models'
          }))
        )
      )
    );
    expect(sessionClaude).toContain('data-cascade-levels="1"');
    expect(sessionClaude).toContain('data-has-reasoning="false"');
    expect(sessionClaude).not.toContain('data-testid="composer-cascade-agent-pane"');
    expect(sessionClaude).toContain('data-testid="composer-cascade-model-pane"');
    expect(sessionClaude).not.toContain('data-testid="composer-cascade-reasoning-pane"');
    expect(sessionClaude).not.toContain('data-testid="composer-reasoning-trigger"');
    expect(sessionClaude).toContain('data-vendor="anthropic"');
  });

  it('renders mobile stepped Sheet with 3 steps for Codex and omits Reasoning step for Claude (zero en-US CJK leaks)', () => {
    try {
      setLocalePreference('en-US');
      const mobileCodex = renderToStaticMarkup(
        createElement(I18nProvider, { locale: 'en-US' },
          createElement(TooltipProvider, null,
            createElement(ComposerModelCascadePicker, {
              showAgentColumn: true,
              agents: [...SAMPLE_AGENTS],
              activeAgentId: 'codex',
              switchingAgent: false,
              models: [...CODEX_MODELS],
              modelQuery: '',
              onModelQueryChange: () => undefined,
              activeModelId: 'openai/gpt-5.3-codex',
              switchingModel: false,
              refreshingModels: false,
              allowCustomModel: true,
              effectiveEngine: 'acpx',
              modelReadiness: { kind: 'ready' },
              onModelChange: () => undefined,
              onRefreshModels: () => undefined,
              reasoningEfforts: [...EFFORTS],
              activeReasoningId: 'high',
              switchingReasoningEffort: false,
              reasoningCatalogLoading: false,
              liveReasoningSwitchDisabled: false,
              onReasoningEffortChange: () => undefined,
              onClose: () => undefined,
              autoFocusSearch: false,
              mobileSheet: true
            })
          )
        )
      );
      expect(mobileCodex).toContain('data-testid="composer-cascade-mobile-steps"');
      expect(mobileCodex).toContain('data-testid="composer-cascade-step-agent"');
      expect(mobileCodex).toContain('data-testid="composer-cascade-step-model"');
      expect(mobileCodex).toContain('data-testid="composer-cascade-step-reasoning"');
      expect(/[\u4e00-\u9fff]/.test(mobileCodex)).toBe(false);

      const mobileClaude = renderToStaticMarkup(
        createElement(I18nProvider, { locale: 'en-US' },
          createElement(TooltipProvider, null,
            createElement(ComposerModelCascadePicker, {
              showAgentColumn: false,
              agents: [...SAMPLE_AGENTS],
              activeAgentId: 'claude',
              switchingAgent: false,
              models: [...CLAUDE_MODELS],
              modelQuery: '',
              onModelQueryChange: () => undefined,
              activeModelId: 'claude-opus-4-6',
              switchingModel: false,
              refreshingModels: false,
              allowCustomModel: true,
              effectiveEngine: 'acpx',
              modelReadiness: { kind: 'ready' },
              onModelChange: () => undefined,
              onRefreshModels: () => undefined,
              reasoningEfforts: [],
              activeReasoningId: undefined,
              switchingReasoningEffort: false,
              reasoningCatalogLoading: false,
              liveReasoningSwitchDisabled: false,
              onReasoningEffortChange: () => undefined,
              onClose: () => undefined,
              autoFocusSearch: false,
              mobileSheet: true
            })
          )
        )
      );
      expect(mobileClaude).toContain('data-cascade-levels="1"');
      expect(mobileClaude).not.toContain('data-testid="composer-cascade-mobile-steps"');
      expect(mobileClaude).not.toContain('data-testid="composer-cascade-step-reasoning"');
      expect(/[\u4e00-\u9fff]/.test(mobileClaude)).toBe(false);
    } finally {
      setLocalePreference('zh-CN');
    }
  });

  it('renders reasoning effort signal-bar icons and full-color model brand marks in desktop cascade picker', () => {
    setLocalePreference('zh-CN');
    const html = renderToStaticMarkup(
      createElement(I18nProvider, { locale: 'zh-CN' },
        createElement(TooltipProvider, null,
          createElement(ComposerModelCascadePicker, {
            showAgentColumn: true,
            agents: [...SAMPLE_AGENTS],
            activeAgentId: 'antigravity',
            switchingAgent: false,
            models: [
              { id: 'gemini-3-pro', name: 'Gemini 3 Pro' },
              { id: 'claude-opus-4-6', name: 'Claude Opus 4.6' }
            ],
            modelQuery: '',
            onModelQueryChange: () => undefined,
            activeModelId: 'gemini-3-pro',
            switchingModel: false,
            refreshingModels: false,
            allowCustomModel: true,
            effectiveEngine: 'acpx',
            modelReadiness: { kind: 'ready' },
            onModelChange: () => undefined,
            onRefreshModels: () => undefined,
            reasoningEfforts: [...EFFORTS],
            activeReasoningId: 'high',
            switchingReasoningEffort: false,
            reasoningCatalogLoading: false,
            liveReasoningSwitchDisabled: false,
            onReasoningEffortChange: () => undefined,
            onClose: () => undefined,
            autoFocusSearch: false
          })
        )
      )
    );
    expect(html).toContain('data-brand="gemini"');
    expect(html).toContain('data-brand="claude"');
    expect(html).toContain('data-color-mode="brand"');
    expect(html).toContain('data-testid="reasoning-effort-bars"');
    expect(html).toContain('data-level="1"');
    expect(html).toContain('data-level="2"');
    expect(html).toContain('data-level="3"');
  });

  it('shows explicit warning banner, cached indicator, error summary preview, retry button, and trigger dot when probe fails with cached models (Issue #207)', () => {
    setLocalePreference('zh-CN');
    const html = renderToStaticMarkup(
      createElement(I18nProvider, { locale: 'zh-CN' },
        createElement(TooltipProvider, null,
          createElement(Composer, makeBaseComposerProps({
            draft: true,
            initialPanel: 'models',
            modelWarning: 'Agent 配置加载失败，请检查配置格式与 CLI 版本是否兼容后重新读取。 正在显示上次成功读取的选项。',
            modelWarningDetail: "failed to parse model_catalog_json: missing field 'description' at line 12"
          }))
        )
      )
    );
    expect(html).toContain('data-testid="composer-model-warning-dot"');
    expect(html).toContain('data-warning="true"');
    expect(html).toContain('data-testid="composer-model-warning"');
    expect(html).toContain('data-using-cached="true"');
    expect(html).toContain('实时探测失败 · 当前为上次缓存');
    expect(html).toContain('data-testid="composer-model-warning-retry"');
    expect(html).toContain('data-testid="composer-model-warning-detail-toggle"');
    expect(html).toContain('data-testid="composer-model-warning-detail-preview"');
    expect(html).toContain('failed to parse model_catalog_json');
    // Cached model list stays selectable beneath the warning banner
    expect(html).toContain('GPT-5.3 Codex');
  });

  it('auto-expands error detail with copy affordance and hides misleading empty copy when probe fails with zero models', () => {
    setLocalePreference('zh-CN');
    const html = renderToStaticMarkup(
      createElement(I18nProvider, { locale: 'zh-CN' },
        createElement(TooltipProvider, null,
          createElement(ComposerModelCascadePicker, {
            showAgentColumn: true,
            agents: [...SAMPLE_AGENTS],
            activeAgentId: 'codex',
            switchingAgent: false,
            models: [],
            modelQuery: '',
            onModelQueryChange: () => undefined,
            activeModelId: undefined,
            switchingModel: false,
            refreshingModels: false,
            allowCustomModel: false,
            effectiveEngine: 'acpx',
            modelReadiness: { kind: 'ready' },
            modelWarning: '未能通过 ACP 读取 Agent 配置，暂时使用备用信息，可重新读取。',
            modelWarningDetail: "failed to parse model_catalog_json: missing field 'description'",
            onModelChange: () => undefined,
            onRefreshModels: () => undefined,
            reasoningEfforts: [],
            activeReasoningId: undefined,
            switchingReasoningEffort: false,
            reasoningCatalogLoading: false,
            liveReasoningSwitchDisabled: false,
            onReasoningEffortChange: () => undefined,
            onClose: () => undefined,
            autoFocusSearch: false
          })
        )
      )
    );
    expect(html).toContain('data-testid="composer-model-warning"');
    expect(html).toContain('data-using-cached="false"');
    expect(html).toContain('模型列表探测失败');
    expect(html).toContain('data-testid="composer-model-warning-detail"');
    expect(html).toContain('data-testid="composer-model-warning-copy"');
    expect(html).toContain('failed to parse model_catalog_json');
    expect(html).not.toContain('当前 Agent 暂无可切换模型');
  });

  it('localizes server probe warnings cleanly in en-US with zero CJK leaks on mobile sheet and ComposerModelPanel', () => {
    try {
      setLocalePreference('en-US');
      expect(localizeModelProbeWarning('Agent 配置加载失败，请检查配置格式与 CLI 版本是否兼容后重新读取。', 'en-US'))
        .toContain('Failed to load Agent configuration');
      expect(/[\u4e00-\u9fff]/.test(localizeModelProbeWarning('Agent 配置探测连续超时，已暂缓自动探测。', 'en-US'))).toBe(false);

      const mobileHtml = renderToStaticMarkup(
        createElement(I18nProvider, { locale: 'en-US' },
          createElement(TooltipProvider, null,
            createElement(ComposerModelCascadePicker, {
              showAgentColumn: true,
              agents: [...SAMPLE_AGENTS],
              activeAgentId: 'codex',
              switchingAgent: false,
              models: [...CODEX_MODELS],
              modelQuery: '',
              onModelQueryChange: () => undefined,
              activeModelId: 'openai/gpt-5.3-codex',
              switchingModel: false,
              refreshingModels: false,
              allowCustomModel: true,
              effectiveEngine: 'acpx',
              modelReadiness: { kind: 'ready' },
              modelWarning: 'Agent 配置加载失败，请检查配置格式与 CLI 版本是否兼容后重新读取。',
              modelWarningDetail: "failed to parse model_catalog_json: missing field 'description'",
              onModelChange: () => undefined,
              onRefreshModels: () => undefined,
              reasoningEfforts: [...EFFORTS],
              activeReasoningId: 'high',
              switchingReasoningEffort: false,
              reasoningCatalogLoading: false,
              liveReasoningSwitchDisabled: false,
              onReasoningEffortChange: () => undefined,
              onClose: () => undefined,
              autoFocusSearch: false,
              mobileSheet: true
            })
          )
        )
      );
      expect(mobileHtml).toContain('data-testid="composer-model-warning"');
      expect(mobileHtml).toContain('data-testid="composer-cascade-step-model-warning-dot"');
      expect(mobileHtml).toContain('Live check failed · Cached list');
      expect(/[\u4e00-\u9fff]/.test(mobileHtml)).toBe(false);

      const panelHtml = renderToStaticMarkup(
        createElement(I18nProvider, { locale: 'en-US' },
          createElement(TooltipProvider, null,
            createElement(ComposerModelPanel, {
              models: [...CODEX_MODELS],
              modelQuery: '',
              onModelQueryChange: () => undefined,
              activeModelId: 'openai/gpt-5.3-codex',
              switchingModel: false,
              refreshingModels: false,
              allowCustomModel: true,
              effectiveEngine: 'acpx',
              modelReadiness: { kind: 'ready' },
              modelWarning: '未能通过 ACP 读取 Agent 配置，暂时使用备用信息，可重新读取。',
              modelWarningDetail: "failed to parse model_catalog_json: missing field 'description'",
              onModelChange: () => undefined,
              onRefreshModels: () => undefined,
              onClose: () => undefined
            })
          )
        )
      );
      expect(panelHtml).toContain('data-testid="composer-model-warning"');
      expect(panelHtml).toContain('failed to parse model_catalog_json');
      expect(/[\u4e00-\u9fff]/.test(panelHtml)).toBe(false);
    } finally {
      setLocalePreference('zh-CN');
    }
  });

  it('renders cohesive rounded micro-square topbar pills (plugins + ACPX) and translucent iridescent Extra thinking styling', () => {
    expect(resolveReasoningEffortLevel('low', 'Low')).toBe(1);
    expect(resolveReasoningEffortLevel('medium', 'Medium')).toBe(2);
    expect(resolveReasoningEffortLevel('high', 'High')).toBe(3);
    expect(resolveReasoningEffortLevel('extra', 'Extra')).toBe(4);
    expect(resolveReasoningEffortLevel('xhigh', 'XHigh')).toBe(4);
    expect(resolveReasoningEffortLevel('max', 'Max')).toBe(4);

    setLocalePreference('zh-CN');
    const htmlExtra = renderToStaticMarkup(
      createElement(I18nProvider, { locale: 'zh-CN' },
        createElement(TooltipProvider, null,
          createElement(Composer, makeBaseComposerProps({
            draft: false,
            initialPanel: 'models',
            reasoningEfforts: [
              { id: 'low', name: 'Low' },
              { id: 'medium', name: 'Medium' },
              { id: 'high', name: 'High' },
              { id: 'extra', name: 'Extra' }
            ],
            currentReasoningEffort: 'extra',
            outputPlugins: [
              { id: 'ask-user-question', name: 'Ask', description: 'Ask', builtin: true, enabled: true, globalEnabled: true },
              { id: 'confirm-action', name: 'Confirm', description: 'Confirm', builtin: true, enabled: true, globalEnabled: true }
            ],
            onSetOutputPlugin: () => undefined
          }))
        )
      )
    );
    expect(htmlExtra).toContain('data-testid="composer-output-plugins-trigger"');
    expect(htmlExtra).toContain('border-accent/25 bg-accent/[0.08]');
    expect(htmlExtra).toContain('data-testid="composer-session-engine-badge"');
    expect(htmlExtra).toContain('border-zinc-200/85 bg-zinc-100/70');
    expect(htmlExtra).toContain('data-testid="composer-reasoning-trigger"');
    expect(htmlExtra).toContain('data-reasoning-level="4"');
    expect(htmlExtra).toContain('ui-reasoning-badge');
    expect(htmlExtra).toContain('ui-reasoning-extra-text');
    expect(htmlExtra).toContain('data-variant="prismatic"');
    expect(htmlExtra).toContain('ui-reasoning-option-extra');
    expect(htmlExtra).not.toContain('border-accent bg-accent text-accent-fg');
  });

  it('hides reasoning column, divider, and stale reasoning capsule when switching to a model without reasoning support (e.g. Orchestrator (Neon))', () => {
    setLocalePreference('zh-CN');
    const agyModels = [
      {
        id: 'gemini-4-neon',
        name: 'Gemini Neon',
        reasoningEfforts: [
          { id: 'low', name: 'Low' },
          { id: 'medium', name: 'Medium' },
          { id: 'high', name: 'High' },
          { id: 'xhigh', name: 'Extra' }
        ]
      },
      {
        id: 'gemini-pro-orchestrator-neon',
        name: 'Orchestrator (Neon)',
        reasoningEfforts: []
      }
    ];

    // Active session switched to Orchestrator (Neon) with a stale currentReasoningEffort="high"
    const sessionOrchestrator = renderToStaticMarkup(
      createElement(I18nProvider, { locale: 'zh-CN' },
        createElement(TooltipProvider, null,
          createElement(Composer, makeBaseComposerProps({
            draft: false,
            currentAgentId: 'antigravity',
            models: agyModels,
            currentModel: 'gemini-pro-orchestrator-neon',
            reasoningEfforts: [],
            currentReasoningEffort: 'high',
            initialPanel: 'models'
          }))
        )
      )
    );
    expect(sessionOrchestrator).toContain('data-cascade-variant="1-col"');
    expect(sessionOrchestrator).toContain('data-cascade-levels="1"');
    expect(sessionOrchestrator).toContain('data-has-reasoning="false"');
    expect(sessionOrchestrator).not.toContain('data-testid="composer-cascade-reasoning-pane"');
    expect(sessionOrchestrator).not.toContain('data-testid="cascade-resize-reasoning-col"');
    expect(sessionOrchestrator).not.toContain('data-testid="composer-reasoning-trigger"');
    expect(sessionOrchestrator).toContain('Orchestrator (Neon)');

    // Draft mode with Orchestrator (Neon) collapses cleanly to 2-col-agent (Agent | Model) even with stale depth
    const draftOrchestrator = renderToStaticMarkup(
      createElement(I18nProvider, { locale: 'zh-CN' },
        createElement(TooltipProvider, null,
          createElement(Composer, makeBaseComposerProps({
            draft: true,
            currentAgentId: 'antigravity',
            models: agyModels,
            currentModel: 'gemini-pro-orchestrator-neon',
            reasoningEfforts: [],
            currentReasoningEffort: 'high',
            initialPanel: 'models'
          }))
        )
      )
    );
    expect(draftOrchestrator).toContain('data-cascade-variant="2-col-agent"');
    expect(draftOrchestrator).toContain('data-cascade-levels="2"');
    expect(draftOrchestrator).toContain('data-has-reasoning="false"');
    expect(draftOrchestrator).toContain('data-testid="composer-cascade-agent-pane"');
    expect(draftOrchestrator).toContain('data-testid="composer-cascade-model-pane"');
    expect(draftOrchestrator).not.toContain('data-testid="composer-cascade-reasoning-pane"');
    expect(draftOrchestrator).not.toContain('data-testid="cascade-resize-reasoning-col"');
    expect(draftOrchestrator).not.toContain('data-testid="composer-reasoning-trigger"');

    // Draft mode where per-model metadata says Orchestrator (Neon) has [] while top-level list still has efforts
    const pickerFocusedOrchestrator = renderToStaticMarkup(
      createElement(I18nProvider, { locale: 'zh-CN' },
        createElement(TooltipProvider, null,
          createElement(ComposerModelCascadePicker, {
            showAgentColumn: true,
            agents: [...SAMPLE_AGENTS],
            activeAgentId: 'antigravity',
            switchingAgent: false,
            models: agyModels,
            modelQuery: '',
            onModelQueryChange: () => undefined,
            activeModelId: 'gemini-4-neon',
            focusedModelId: 'gemini-pro-orchestrator-neon',
            switchingModel: false,
            refreshingModels: false,
            allowCustomModel: true,
            effectiveEngine: 'acpx',
            modelReadiness: { kind: 'ready' },
            onModelChange: () => undefined,
            onRefreshModels: () => undefined,
            reasoningEfforts: agyModels[0]!.reasoningEfforts!,
            activeReasoningId: 'xhigh',
            switchingReasoningEffort: false,
            reasoningCatalogLoading: false,
            liveReasoningSwitchDisabled: false,
            onReasoningEffortChange: () => undefined,
            onClose: () => undefined,
            autoFocusSearch: false
          })
        )
      )
    );
    expect(pickerFocusedOrchestrator).toContain('data-cascade-levels="2"');
    expect(pickerFocusedOrchestrator).toContain('data-has-reasoning="false"');
    expect(pickerFocusedOrchestrator).not.toContain('data-testid="composer-cascade-reasoning-pane"');
    expect(pickerFocusedOrchestrator).not.toContain('data-testid="cascade-resize-reasoning-col"');

    // Switching back to Gemini Neon restores 3-col layout and prismatic Extra option
    const draftNeon = renderToStaticMarkup(
      createElement(I18nProvider, { locale: 'zh-CN' },
        createElement(TooltipProvider, null,
          createElement(Composer, makeBaseComposerProps({
            draft: true,
            currentAgentId: 'antigravity',
            models: agyModels,
            currentModel: 'gemini-4-neon',
            reasoningEfforts: agyModels[0]!.reasoningEfforts!,
            currentReasoningEffort: 'xhigh',
            initialPanel: 'models'
          }))
        )
      )
    );
    expect(draftNeon).toContain('data-cascade-variant="3-col"');
    expect(draftNeon).toContain('data-cascade-levels="3"');
    expect(draftNeon).toContain('data-has-reasoning="true"');
    expect(draftNeon).toContain('data-testid="composer-cascade-reasoning-pane"');
    expect(draftNeon).toContain('data-testid="cascade-resize-reasoning-col"');
    expect(draftNeon).toContain('data-testid="composer-reasoning-trigger"');
    expect(draftNeon).toContain('ui-reasoning-option-extra');
  });
});
