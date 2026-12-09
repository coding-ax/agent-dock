import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('./ComposerEditor', () => ({
  ComposerEditor: () => createElement('div', { 'data-testid': 'mock-composer-editor' })
}));
vi.mock('./AiTextAssist', () => ({
  AiTextAssistControl: () => null,
  AiUndoCapsule: () => null,
  useAiFlash: () => ({ flashClass: '', triggerFlash: () => undefined })
}));

import { Composer } from './Composer';
import { TooltipProvider } from './HoverTooltip';
import { I18nProvider, resetLocaleForTest } from './i18n';

const sourceDir = dirname(fileURLToPath(import.meta.url));
const CJK_RE = /[\u4e00-\u9fff]/;

type ComposerProps = Parameters<typeof Composer>[0];

const baseDraftProps: ComposerProps = {
  sessionId: 'draft',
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
  agents: [{
    id: 'codex',
    name: 'Codex',
    command: 'codex',
    args: [],
    protocol: 'acp',
    cwd: '/Users/codeax',
    env: {},
    permissionMode: 'approve-reads',
    timeout: 60_000,
    capabilities: { pause: false, resume: false },
    builtin: true
  }],
  currentAgentId: 'codex',
  workspace: '/Users/codeax',
  workspaceOptions: ['/Users/codeax', '/Users/codeax/workspace/agent-dock'],
  homeDirectory: '/Users/codeax',
  onWorkspaceChange: () => undefined,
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

afterEach(() => {
  resetLocaleForTest('system', 'zh-CN');
});

describe('Composer workspace directory popover wiring & i18n', () => {
  it('renders localized draft workspace trigger in zh-CN and en-US with zero CJK leakage in en-US', () => {
    const zhHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh-CN' },
        createElement(TooltipProvider, null, createElement(Composer, baseDraftProps))
      )
    );
    expect(zhHtml).toContain('data-testid="composer-workspace-trigger"');
    expect(zhHtml).toContain('主目录');

    const enHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en-US' },
        createElement(TooltipProvider, null, createElement(Composer, baseDraftProps))
      )
    );
    expect(enHtml).toContain('data-testid="composer-workspace-trigger"');
    expect(enHtml).toContain('Home');
    expect(CJK_RE.test(enHtml)).toBe(false);
  });

  it('wires workspace filtering, pinned default directory, bilingual empty state, and Enter guard in Composer.tsx', () => {
    const source = readFileSync(join(sourceDir, 'Composer.tsx'), 'utf8');
    expect(source).toContain('filterWorkspaceOptions(allWorkspaceOptions, wsDraft, homeDirectory, locale)');
    expect(source).toContain('resolveWorkspaceEnterTarget(wsDraft, visibleWorkspaces)');
    expect(source).toContain('isExplicitWorkspacePath(trimmedWorkspaceDraft)');
    expect(source).toContain('data-testid="composer-workspace-default"');
    expect(source).toContain('data-testid="composer-workspace-empty"');
    expect(source).toContain('L("没有匹配的目录", "No matching directories")');
    expect(source).toContain('L("筛选最近目录或输入 /绝对路径", "Filter recent directories or enter /absolute/path")');
    expect(source).toContain('if (panel !== \'workspace\') setWsDraft(\'\')');
  });
});
