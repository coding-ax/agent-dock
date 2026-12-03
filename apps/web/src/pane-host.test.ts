import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from './HoverTooltip';
import { bindPaneResizeListeners, clampPaneWidth, PaneHost } from './PaneHost';
import type { PaneTab } from './store';

class FakeEventTarget {
  private listeners = new Map<string, Set<(event: any) => void>>();

  addEventListener(type: string, listener: (event: any) => void) {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: (event: any) => void) {
    this.listeners.get(type)?.delete(listener);
  }

  dispatch(type: string, event: any = {}) {
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event);
  }

  listenerCount(type: string): number {
    return this.listeners.get(type)?.size ?? 0;
  }
}

function renderPaneHost(tabs: PaneTab[] = [], activeTabId?: string) {
  return renderToStaticMarkup(
    createElement(
      TooltipProvider,
      null,
      createElement(PaneHost, {
        tabs,
        mountedTabs: tabs,
        activeTabId,
        visible: true,
        shortcuts: [],
        onDropSession: () => {},
        onActivate: () => {},
        onClose: () => {},
        onAdd: () => {},
        onPick: () => {},
        onHide: () => {},
        children: Object.fromEntries(tabs.map(tab => [tab.id, createElement('div', null, tab.title)]))
      })
    )
  );
}

describe('PaneHost desktop resize handle and positioning context (#39)', () => {
  it('establishes an explicit desktop positioning context (lg:relative lg:inset-auto) instead of lg:static', () => {
    const emptyHtml = renderPaneHost();
    expect(emptyHtml).toContain('data-pane-host=""');
    expect(emptyHtml).toContain('lg:relative lg:inset-auto');
    expect(emptyHtml).not.toContain('lg:static');
    expect(emptyHtml).toContain('data-pane-resize-handle=""');
    expect(emptyHtml).toContain('role="separator"');
    expect(emptyHtml).toContain('aria-orientation="vertical"');
    expect(emptyHtml).toContain('absolute inset-y-0 left-0 z-20');
    expect(emptyHtml).toContain('cursor-col-resize');

    const tab: PaneTab = { id: 'tab-files', kind: 'files', title: '文件', ownerSessionId: 'ses-1', anchorSessionId: 'ses-1' };
    const withTabHtml = renderPaneHost([tab], tab.id);
    expect(withTabHtml).toContain('lg:relative lg:inset-auto');
    expect(withTabHtml).toContain('data-pane-resize-handle=""');
    expect(withTabHtml).toContain('absolute inset-y-0 left-0 z-20');
  });

  it('clamps pane widths within [320, 900] with 480 fallback', () => {
    expect(clampPaneWidth(undefined)).toBe(480);
    expect(clampPaneWidth(Number.NaN)).toBe(480);
    expect(clampPaneWidth(120)).toBe(320);
    expect(clampPaneWidth(620)).toBe(620);
    expect(clampPaneWidth(1600)).toBe(900);
  });

  it('resizes leftward/rightward on pointermove and cleans up on pointerup', () => {
    const doc = new FakeEventTarget();
    const win = new FakeEventTarget();
    const bodyStyle = { userSelect: 'auto', cursor: 'default' };
    const widths: number[] = [];
    const onEnd = vi.fn();

    const cleanup = bindPaneResizeListeners({
      doc,
      win,
      startX: 900,
      startWidth: 480,
      onResize: next => widths.push(next),
      onEnd,
      bodyStyle
    });

    expect(bodyStyle).toEqual({ userSelect: 'none', cursor: 'col-resize' });
    doc.dispatch('pointermove', { clientX: 780 }); // moved 120px left -> 600px
    doc.dispatch('pointermove', { clientX: 200 }); // clamped to 900px
    doc.dispatch('pointermove', { clientX: 1200 }); // clamped to 320px
    expect(widths).toEqual([600, 900, 320]);

    doc.dispatch('pointerup');
    expect(onEnd).toHaveBeenCalledTimes(1);
    // Subsequent moves after end are ignored even before React runs cleanup
    doc.dispatch('pointermove', { clientX: 700 });
    expect(widths).toEqual([600, 900, 320]);

    cleanup();
    expect(bodyStyle).toEqual({ userSelect: 'auto', cursor: 'default' });
    expect(doc.listenerCount('pointermove')).toBe(0);
    expect(doc.listenerCount('pointerup')).toBe(0);
    expect(doc.listenerCount('pointercancel')).toBe(0);
    expect(win.listenerCount('blur')).toBe(0);
  });

  it('terminates drag and restores state on pointercancel and window blur', () => {
    for (const signal of ['pointercancel', 'blur'] as const) {
      const doc = new FakeEventTarget();
      const win = new FakeEventTarget();
      const bodyStyle = { userSelect: '', cursor: '' };
      const onResize = vi.fn();
      const onEnd = vi.fn();

      const cleanup = bindPaneResizeListeners({
        doc,
        win,
        startX: 800,
        startWidth: 500,
        onResize,
        onEnd,
        bodyStyle
      });

      if (signal === 'pointercancel') doc.dispatch('pointercancel');
      else win.dispatch('blur');

      expect(onEnd).toHaveBeenCalledTimes(1);
      doc.dispatch('pointermove', { clientX: 600 });
      expect(onResize).not.toHaveBeenCalled();

      cleanup();
      expect(bodyStyle).toEqual({ userSelect: '', cursor: '' });
      expect(doc.listenerCount('pointercancel')).toBe(0);
      expect(win.listenerCount('blur')).toBe(0);
    }
  });
});
