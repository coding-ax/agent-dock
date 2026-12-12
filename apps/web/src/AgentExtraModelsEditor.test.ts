import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { AgentExtraModelsEditor } from './AgentExtraModelsEditor.js';

describe('AgentExtraModelsEditor SSR rendering', () => {
  it('renders empty guidance, input, and mode switcher when no extraModels configured', () => {
    const html = renderToStaticMarkup(createElement(AgentExtraModelsEditor, {
      resetKey: 'claude:0',
      models: [],
      onChange: () => {}
    }));

    expect(html).toContain('data-testid="agent-extra-models-editor"');
    expect(html).toContain('data-testid="agent-extra-models-input"');
    expect(html).toContain('data-testid="agent-extra-models-add-btn"');
    expect(html).toContain('data-testid="agent-extra-models-mode-list"');
    expect(html).toContain('data-testid="agent-extra-models-mode-bulk"');
    expect(html).not.toContain('data-testid="agent-extra-models-count-badge"');
    expect(html).not.toContain('data-testid="agent-extra-models-clear-btn"');
  });

  it('renders deduplicated extra model tags, count badge, and clear action', () => {
    const html = renderToStaticMarkup(createElement(AgentExtraModelsEditor, {
      resetKey: 'claude:1',
      models: ['provider-a/model-x', 'provider-b/model-y', 'provider-a/model-x'],
      onChange: () => {}
    }));

    expect(html).toContain('data-testid="agent-extra-models-count-badge"');
    expect(html).toContain('2 个');
    expect(html).toContain('data-testid="agent-extra-models-clear-btn"');
    expect(html).toContain('data-model-id="provider-a/model-x"');
    expect(html).toContain('data-model-id="provider-b/model-y"');
    expect(html).toContain('data-testid="agent-extra-model-remove"');
  });
});
