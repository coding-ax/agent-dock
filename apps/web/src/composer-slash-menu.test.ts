import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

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

type ComposerProps = Parameters<typeof Composer>[0];

const baseProps: ComposerProps = {
  sessionId: 'sess_slash_test',
  state: 'completed',
  value: '/',
  references: [],
  sending: false,
  mode: 'queue',
  queuedTasks: [],
  skills: [
    {
      name: 'short-skill',
      description: 'Short description',
      path: '/skills/short-skill/SKILL.md',
      source: 'workspace'
    },
    {
      name: 'long-skill',
      description: 'This is a very long skill description that easily exceeds the slash menu row width and must truncate cleanly without shrinking the square icon box on the left',
      path: '/skills/long-skill/SKILL.md',
      source: 'workspace'
    }
  ],
  models: [{ id: 'default', name: 'Default' }],
  reasoningEfforts: [],
  currentModel: 'default',
  advertisedCommands: [
    {
      name: 'plan',
      description: 'Plan mode with a very long description that should also truncate cleanly without shrinking the slash icon box'
    }
  ],
  modelReadiness: { kind: 'ready' },
  switchingModel: false,
  switchingReasoningEffort: false,
  refreshingModels: false,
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

describe('Composer slash menu icon layout (#79)', () => {
  it('keeps shrink-0 on skill and command icon wrappers so long descriptions cannot squeeze them', () => {
    const html = renderToStaticMarkup(
      createElement(TooltipProvider, null, createElement(Composer, baseProps))
    );

    expect(html).toContain('data-testid="composer-slash-menu"');

    const skillButtons = html.match(/<button[^>]*data-testid="composer-skill-item"[\s\S]*?<\/button>/g) ?? [];
    expect(skillButtons).toHaveLength(2);
    for (const buttonHtml of skillButtons) {
      expect(buttonHtml).toContain('grid h-7 w-7 shrink-0 place-items-center rounded-lg bg-amber-50 text-amber-700');
      expect(buttonHtml).toContain('min-w-0 flex-1');
      expect(buttonHtml).toContain('block truncate text-[12px] text-zinc-500');
    }

    const commandButtons = html.match(/<button[^>]*data-testid="composer-command-item"[\s\S]*?<\/button>/g) ?? [];
    expect(commandButtons).toHaveLength(1);
    for (const buttonHtml of commandButtons) {
      expect(buttonHtml).toContain('grid h-7 w-7 shrink-0 place-items-center rounded-lg bg-zinc-100 font-mono text-[13px] text-zinc-700');
      expect(buttonHtml).toContain('min-w-0 flex-1');
      expect(buttonHtml).toContain('block truncate text-[12px] text-zinc-500');
    }
  });
});
