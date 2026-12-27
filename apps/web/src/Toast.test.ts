import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { dismissGlobalToast, getGlobalToastSnapshot, showGlobalToast, useToast } from './Toast';
import { useHubToast } from './copilot-hub/HubToast';

afterEach(() => {
  dismissGlobalToast();
});

describe('unified global Toast channel', () => {
  it('assigns distinct React keys to sibling useToast() holders for compatibility', () => {
    const keys: Array<string | null> = [];
    function DualToastHost() {
      const a = useToast(1_800);
      const b = useToast(2_200);
      keys.push((a.toast as { key?: string | null })?.key ?? null);
      keys.push((b.toast as { key?: string | null })?.key ?? null);
      return createElement('div', null, a.toast, b.toast);
    }
    renderToStaticMarkup(createElement(DualToastHost));
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBeTruthy();
    expect(keys[1]).toBeTruthy();
    expect(keys[0]).not.toBe(keys[1]);
  });

  it('converges useToast and useHubToast onto one global single-slot queue', () => {
    let hubShow: ((text: string, options?: { undo?: () => void; tone?: 'info' | 'error' }) => void) | undefined;
    let plainShow: ((text: string | undefined, tone?: 'error' | 'info' | 'success') => void) | undefined;

    function Probe() {
      const t = useToast();
      const h = useHubToast();
      plainShow = t.show;
      hubShow = h.show;
      expect(h.node).toBeNull();
      return null;
    }

    renderToStaticMarkup(createElement(Probe));
    plainShow?.('Model updated', 'success');
    expect(getGlobalToastSnapshot()?.text).toBe('Model updated');
    expect(getGlobalToastSnapshot()?.tone).toBe('success');

    const undo = () => undefined;
    hubShow?.('Cleared 2 quotes', { undo });
    expect(getGlobalToastSnapshot()?.text).toBe('Cleared 2 quotes');
    expect(getGlobalToastSnapshot()?.undo).toBe(undo);

    showGlobalToast(undefined);
    expect(getGlobalToastSnapshot()).toBeNull();
  });
});
