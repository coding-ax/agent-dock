import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ShortcutKeys } from './ShortcutKeys';

describe('ShortcutKeys', () => {
  it('renders macOS individual keycaps with native symbols and canonical order', () => {
    const html = renderToStaticMarkup(
      createElement(ShortcutKeys, {
        shortcut: { mod: true, shift: true, key: 'b' },
        platform: 'mac',
        testId: 'ws-shortcut'
      })
    );
    expect(html).toContain('data-testid="ws-shortcut"');
    expect(html).toContain('data-shortcut-platform="mac"');
    expect(html).toContain('class="ui-shortcut"');
    expect(html).toContain('<kbd class="ui-kbd">⇧</kbd><kbd class="ui-kbd">⌘</kbd><kbd class="ui-kbd">B</kbd>');
  });

  it('renders Windows and Linux keycaps with wide modifier padding', () => {
    for (const platform of ['windows', 'linux'] as const) {
      const html = renderToStaticMarkup(
        createElement(ShortcutKeys, {
          shortcut: { mod: true, shift: true, key: 'b' },
          platform
        })
      );
      expect(html).toContain(`data-shortcut-platform="${platform}"`);
      expect(html).toContain('<kbd class="ui-kbd ui-kbd-wide">Ctrl</kbd>');
      expect(html).toContain('<kbd class="ui-kbd ui-kbd-wide">Shift</kbd>');
      expect(html).toContain('<kbd class="ui-kbd">B</kbd>');
    }
  });

  it('renders Enter / Backspace / Esc per platform and supports on-accent / sm variants', () => {
    const macEnter = renderToStaticMarkup(
      createElement(ShortcutKeys, {
        shortcut: { mod: true, key: 'enter' },
        platform: 'mac',
        tone: 'on-accent',
        size: 'sm'
      })
    );
    expect(macEnter).toContain('<kbd class="ui-kbd ui-kbd-sm ui-kbd-on-accent">⌘</kbd>');
    expect(macEnter).toContain('<kbd class="ui-kbd ui-kbd-sm ui-kbd-on-accent">↩</kbd>');

    const winEnter = renderToStaticMarkup(
      createElement(ShortcutKeys, {
        shortcut: { mod: true, key: 'enter' },
        platform: 'windows',
        tone: 'on-accent',
        size: 'sm'
      })
    );
    expect(winEnter).toContain('<kbd class="ui-kbd ui-kbd-sm ui-kbd-wide ui-kbd-on-accent">Ctrl</kbd>');
    expect(winEnter).toContain('<kbd class="ui-kbd ui-kbd-sm ui-kbd-wide ui-kbd-on-accent">Enter</kbd>');

    const winBack = renderToStaticMarkup(
      createElement(ShortcutKeys, {
        shortcut: { key: 'backspace' },
        platform: 'windows'
      })
    );
    expect(winBack).toContain('<kbd class="ui-kbd ui-kbd-wide">Backspace</kbd>');
  });

  it('splits pre-formatted labels and explicit key arrays cleanly', () => {
    const fromLabel = renderToStaticMarkup(
      createElement(ShortcutKeys, { label: 'Ctrl+Shift+S', platform: 'windows' })
    );
    expect(fromLabel).toContain('<kbd class="ui-kbd ui-kbd-wide">Ctrl</kbd><kbd class="ui-kbd ui-kbd-wide">Shift</kbd><kbd class="ui-kbd">S</kbd>');

    const fromKeys = renderToStaticMarkup(
      createElement(ShortcutKeys, { keys: ['↑', '↓'], size: 'sm' })
    );
    expect(fromKeys).toContain('<kbd class="ui-kbd ui-kbd-sm">↑</kbd><kbd class="ui-kbd ui-kbd-sm">↓</kbd>');

    const empty = renderToStaticMarkup(createElement(ShortcutKeys, { label: '   ' }));
    expect(empty).toBe('');
  });
});
