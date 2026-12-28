import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { Composer } from './Composer';
import {
  bindCascadeResizeListeners,
  CASCADE_AGENT_DEFAULT_WIDTH,
  CASCADE_AGENT_MAX_WIDTH,
  CASCADE_AGENT_MIN_WIDTH,
  CASCADE_DEFAULT_MAX_HEIGHT,
  CASCADE_MAX_HEIGHT,
  CASCADE_MIN_HEIGHT,
  CASCADE_MODEL_MIN_WIDTH,
  CASCADE_PICKER_SIZE_STORAGE_KEY,
  CASCADE_REASONING_DEFAULT_WIDTH,
  CASCADE_REASONING_MAX_WIDTH,
  CASCADE_REASONING_MIN_WIDTH,
  CASCADE_VARIANT_WIDTH_BOUNDS,
  clampCascadeHeight,
  clampCascadeWidth,
  computeCascadeDragUpdate,
  computeCascadeKeyNudge,
  getCascadeResizeCursor,
  readCascadePickerSize,
  resetCascadeHandleSize,
  resolveCascadeColumnWidths,
  resolveCascadeLayoutVariant,
  resolveEmbeddedCascadePopoverRect,
  sanitizeCascadePickerSize,
  writeCascadePickerSize,
  type CascadeStorageLike
} from './composer-cascade-resize';
import { ComposerModelCascadePicker } from './ComposerModelCascadePicker';
import { TooltipProvider } from './HoverTooltip';
import { I18nProvider, setLocalePreference } from './i18n';

class MemoryStorage implements CascadeStorageLike {
  private map = new Map<string, string>();
  getItem(key: string): string | null { return this.map.get(key) ?? null; }
  setItem(key: string, value: string): void { this.map.set(key, value); }
  removeItem(key: string): void { this.map.delete(key); }
  raw(key: string): string | undefined { return this.map.get(key); }
}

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

function makeComposerProps(overrides: Record<string, unknown> = {}) {
  return {
    sessionId: 'ses_resize_test',
    state: 'idle',
    value: '',
    references: [],
    sending: false,
    mode: 'queue' as const,
    queuedTasks: [],
    skills: [],
    models: [
      { id: 'gemini-4-neon', name: 'Gemini Neon' },
      { id: 'gemini-pro-orchestrator-carbon', name: 'Orchestrator (Carbon)' }
    ],
    reasoningEfforts: [
      { id: 'low', name: 'Low' },
      { id: 'medium', name: 'Medium' },
      { id: 'high', name: 'High' },
      { id: 'xhigh', name: 'Extra' }
    ],
    currentModel: 'gemini-4-neon',
    currentReasoningEffort: 'xhigh',
    advertisedCommands: [],
    modelReadiness: { kind: 'ready' as const },
    switchingModel: false,
    switchingReasoningEffort: false,
    refreshingModels: false,
    agents: [
      { id: 'codex', name: 'Codex' },
      { id: 'cursor', name: 'Cursor Agent' },
      { id: 'antigravity', name: 'Google Antigravity' },
      { id: 'deepseek', name: 'DeepSeek Helper' }
    ],
    currentAgentId: 'antigravity',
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

describe('Composer cascade picker sizing & clamping math', () => {
  it('resolves all 4 layout variants cleanly and applies generous defaults so long Agent/Model names fit without truncation', () => {
    expect(resolveCascadeLayoutVariant({ hasAgentLevel: true, hasReasoningLevel: true })).toBe('3-col');
    expect(resolveCascadeLayoutVariant({ hasAgentLevel: true, hasReasoningLevel: false })).toBe('2-col-agent');
    expect(resolveCascadeLayoutVariant({ hasAgentLevel: false, hasReasoningLevel: true })).toBe('2-col-reasoning');
    expect(resolveCascadeLayoutVariant({ hasAgentLevel: false, hasReasoningLevel: false })).toBe('1-col');

    expect(clampCascadeWidth('3-col', undefined)).toEqual({
      width: 720,
      minWidth: 540,
      maxWidth: 980
    });
    expect(clampCascadeWidth('2-col-agent', undefined).width).toBe(580);
    expect(clampCascadeWidth('2-col-reasoning', undefined).width).toBe(560);
    expect(clampCascadeWidth('1-col', undefined).width).toBe(400);
    expect(CASCADE_AGENT_DEFAULT_WIDTH).toBeGreaterThanOrEqual(220);
    expect(CASCADE_REASONING_DEFAULT_WIDTH).toBeGreaterThanOrEqual(184);
  });

  it('clamps widths and heights strictly to min/max and dynamic viewport bounds without overflowing narrow screens', () => {
    // Hard bounds clamping
    expect(clampCascadeWidth('3-col', 200).width).toBe(CASCADE_VARIANT_WIDTH_BOUNDS['3-col'].minWidth);
    expect(clampCascadeWidth('3-col', 2400).width).toBe(CASCADE_VARIANT_WIDTH_BOUNDS['3-col'].maxWidth);
    expect(clampCascadeWidth('3-col', Number.NaN).width).toBe(CASCADE_VARIANT_WIDTH_BOUNDS['3-col'].defaultWidth);

    // Viewport smaller than preferred saved width
    expect(clampCascadeWidth('3-col', 900, 680)).toEqual({
      width: 680,
      minWidth: 540,
      maxWidth: 680
    });
    // Narrow tablet viewport smaller than variant minWidth still clamps safely
    expect(clampCascadeWidth('3-col', 720, 480)).toEqual({
      width: 480,
      minWidth: 480,
      maxWidth: 480
    });

    // Default auto-fit height vs custom resized height
    expect(clampCascadeHeight(undefined)).toEqual({
      height: undefined,
      maxHeight: CASCADE_DEFAULT_MAX_HEIGHT,
      minHeight: CASCADE_MIN_HEIGHT,
      effectiveMaxHeight: CASCADE_MAX_HEIGHT
    });
    expect(clampCascadeHeight(undefined, 310)).toEqual({
      height: undefined,
      maxHeight: 310,
      minHeight: CASCADE_MIN_HEIGHT,
      effectiveMaxHeight: 310
    });
    expect(clampCascadeHeight(120)).toMatchObject({ height: CASCADE_MIN_HEIGHT });
    expect(clampCascadeHeight(999)).toMatchObject({ height: CASCADE_MAX_HEIGHT });
    expect(clampCascadeHeight(520, 420)).toMatchObject({ height: 420, effectiveMaxHeight: 420 });
  });

  it('protects Model column minimum width when total width shrinks or side columns are wide', () => {
    const normal = resolveCascadeColumnWidths({
      totalWidth: 720,
      hasAgentLevel: true,
      hasReasoningLevel: true
    });
    expect(normal.agentWidth).toBe(CASCADE_AGENT_DEFAULT_WIDTH);
    expect(normal.reasoningWidth).toBe(CASCADE_REASONING_DEFAULT_WIDTH);
    expect(720 - normal.agentWidth - normal.reasoningWidth).toBeGreaterThanOrEqual(CASCADE_MODEL_MIN_WIDTH);

    // Narrow total width trims side panes proportionally while keeping Model >= CASCADE_MODEL_MIN_WIDTH
    const tight = resolveCascadeColumnWidths({
      totalWidth: 560,
      hasAgentLevel: true,
      hasReasoningLevel: true,
      preferredAgentWidth: 320,
      preferredReasoningWidth: 260
    });
    expect(tight.agentWidth).toBeGreaterThanOrEqual(CASCADE_AGENT_MIN_WIDTH);
    expect(tight.reasoningWidth).toBeGreaterThanOrEqual(CASCADE_REASONING_MIN_WIDTH);
    expect(560 - tight.agentWidth - tight.reasoningWidth).toBeGreaterThanOrEqual(CASCADE_MODEL_MIN_WIDTH);

    // Extreme narrow viewport (< 520px) stays positive and within totalWidth
    const extreme = resolveCascadeColumnWidths({
      totalWidth: 440,
      hasAgentLevel: true,
      hasReasoningLevel: true,
      preferredAgentWidth: 260,
      preferredReasoningWidth: 220
    });
    expect(extreme.agentWidth + extreme.reasoningWidth).toBeLessThanOrEqual(440 - CASCADE_MODEL_MIN_WIDTH + 1);
    expect(extreme.agentWidth).toBeGreaterThanOrEqual(104);
    expect(extreme.reasoningWidth).toBeGreaterThanOrEqual(96);
  });

  it('computes safe viewport-clamped portal rect for embedded composers', () => {
    const rect = resolveEmbeddedCascadePopoverRect({
      anchorLeft: 900,
      anchorTop: 600,
      desiredWidth: 720,
      desiredHeight: 460,
      desiredMaxHeight: 680,
      viewportWidth: 1280,
      viewportHeight: 800
    });
    expect(rect.width).toBe(720);
    // Shifted left so right edge stays 8px inside 1280px viewport
    expect(rect.left).toBe(1280 - 720 - 8);
    expect(rect.left + rect.width).toBeLessThanOrEqual(1272);
    expect(rect.height).toBe(460);
    expect(rect.bottom).toBe(800 - 600 + 8);
  });
});

describe('Composer cascade picker persistence & corruption resilience', () => {
  it('round-trips persisted dimensions cleanly and deletes storage key when reset to empty', () => {
    const storage = new MemoryStorage();
    expect(readCascadePickerSize(storage)).toEqual({});

    writeCascadePickerSize({
      widths: { '3-col': 840.4, '1-col': 460 },
      height: 492,
      agentWidth: 260,
      reasoningWidth: 210
    }, storage);

    expect(readCascadePickerSize(storage)).toEqual({
      widths: { '3-col': 840, '1-col': 460 },
      height: 492,
      agentWidth: 260,
      reasoningWidth: 210
    });

    writeCascadePickerSize({}, storage);
    expect(storage.raw(CASCADE_PICKER_SIZE_STORAGE_KEY)).toBeUndefined();
    expect(readCascadePickerSize(storage)).toEqual({});
  });

  it('recovers gracefully from malformed JSON, invalid field types, out-of-range values, and throwing storage', () => {
    const storage = new MemoryStorage();
    storage.setItem(CASCADE_PICKER_SIZE_STORAGE_KEY, '{not-valid-json');
    expect(readCascadePickerSize(storage)).toEqual({});

    storage.setItem(CASCADE_PICKER_SIZE_STORAGE_KEY, 'null');
    expect(readCascadePickerSize(storage)).toEqual({});

    storage.setItem(CASCADE_PICKER_SIZE_STORAGE_KEY, '[1,2,3]');
    expect(readCascadePickerSize(storage)).toEqual({});

    // Mixed valid + corrupted/out-of-range fields are sanitized without throwing
    expect(sanitizeCascadePickerSize({
      widths: { '3-col': 99999, '2-col-agent': -10, '1-col': 'bad', unknown: 500 },
      height: 50,
      agentWidth: 9999,
      reasoningWidth: Number.NaN
    })).toEqual({
      widths: { '3-col': CASCADE_VARIANT_WIDTH_BOUNDS['3-col'].maxWidth },
      height: CASCADE_MIN_HEIGHT,
      agentWidth: CASCADE_AGENT_MAX_WIDTH
    });

    const throwingStorage: CascadeStorageLike = {
      getItem: () => { throw new Error('SecurityError'); },
      setItem: () => { throw new Error('QuotaExceededError'); },
      removeItem: () => { throw new Error('SecurityError'); }
    };
    expect(readCascadePickerSize(throwingStorage)).toEqual({});
    expect(() => writeCascadePickerSize({ height: 420 }, throwingStorage)).not.toThrow();
    expect(() => writeCascadePickerSize({}, throwingStorage)).not.toThrow();
  });
});

describe('Composer cascade picker drag math, double-click reset, keyboard nudge & pointer lifecycle', () => {
  it('computes accurate updates for all 5 handles (right, top, corner, agent-col, reasoning-col)', () => {
    const base = {
      current: {},
      variant: '3-col' as const,
      startWidth: 720,
      startHeight: 380,
      startAgentWidth: 224,
      startReasoningWidth: 188,
      hasAgentLevel: true,
      hasReasoningLevel: true,
      availableMaxWidth: 960,
      availableMaxHeight: 620
    };

    // Right handle: drag right +120px -> 840px
    expect(computeCascadeDragUpdate({ ...base, handle: 'right', dx: 120, dy: 40 })).toEqual({
      widths: { '3-col': 840 }
    });

    // Top handle: drag up (dy = -100px) -> taller by 100px (480px)
    expect(computeCascadeDragUpdate({ ...base, handle: 'top', dx: 50, dy: -100 })).toEqual({
      height: 480
    });

    // Corner handle: drag up-right (+100, -80) -> width 820 & height 460
    expect(computeCascadeDragUpdate({ ...base, handle: 'corner', dx: 100, dy: -80 })).toEqual({
      widths: { '3-col': 820 },
      height: 460
    });

    // Agent column divider: drag right +50px -> 274px; extreme drag clamps to keep Model >= 220px
    expect(computeCascadeDragUpdate({ ...base, handle: 'agent-col', dx: 50, dy: 0 })).toEqual({
      agentWidth: 274
    });
    expect(computeCascadeDragUpdate({ ...base, handle: 'agent-col', dx: 400, dy: 0 })).toEqual({
      agentWidth: 720 - 188 - CASCADE_MODEL_MIN_WIDTH
    });

    // Reasoning column divider: drag left (dx = -40px) widens Reasoning pane -> 228px
    expect(computeCascadeDragUpdate({ ...base, handle: 'reasoning-col', dx: -40, dy: 0 })).toEqual({
      reasoningWidth: 228
    });
  });

  it('resets targeted dimensions on double-click and supports keyboard nudging + Home reset', () => {
    const custom = {
      widths: { '3-col': 860, '1-col': 480 },
      height: 500,
      agentWidth: 280,
      reasoningWidth: 230
    };

    // Double-clicking right handle only resets current variant width
    expect(resetCascadeHandleSize(custom, 'right', '3-col')).toEqual({
      widths: { '1-col': 480 },
      height: 500,
      agentWidth: 280,
      reasoningWidth: 230
    });
    expect(resetCascadeHandleSize(custom, 'top', '3-col').height).toBeUndefined();
    expect(resetCascadeHandleSize(custom, 'agent-col', '3-col').agentWidth).toBeUndefined();
    expect(resetCascadeHandleSize(custom, 'reasoning-col', '3-col').reasoningWidth).toBeUndefined();
    // Double-clicking corner resets width of current variant + height + both column widths
    expect(resetCascadeHandleSize(custom, 'corner', '3-col')).toEqual({
      widths: { '1-col': 480 }
    });

    // Keyboard nudging
    const nudged = computeCascadeKeyNudge({
      key: 'ArrowRight',
      current: {},
      handle: 'right',
      variant: '3-col',
      currentWidth: 720,
      currentHeight: 380,
      currentAgentWidth: 224,
      currentReasoningWidth: 188,
      hasAgentLevel: true,
      hasReasoningLevel: true
    });
    expect(nudged).toEqual({ widths: { '3-col': 740 } });

    const homeReset = computeCascadeKeyNudge({
      key: 'Home',
      current: { widths: { '3-col': 840 }, height: 500 },
      handle: 'corner',
      variant: '3-col',
      currentWidth: 840,
      currentHeight: 500,
      currentAgentWidth: 224,
      currentReasoningWidth: 188,
      hasAgentLevel: true,
      hasReasoningLevel: true
    });
    expect(homeReset).toEqual({});
  });

  it('locks body userSelect/cursor during drag, ignores sub-pixel jitter, and cleans up on pointerup / pointercancel / blur', () => {
    expect(getCascadeResizeCursor('right')).toBe('col-resize');
    expect(getCascadeResizeCursor('agent-col')).toBe('col-resize');
    expect(getCascadeResizeCursor('reasoning-col')).toBe('col-resize');
    expect(getCascadeResizeCursor('top')).toBe('row-resize');
    expect(getCascadeResizeCursor('corner')).toBe('nesw-resize');

    const win = new FakeEventTarget();
    const bodyStyle = { userSelect: 'text', cursor: 'auto' };
    const moves: Array<[number, number]> = [];
    const onEnd = vi.fn();

    const cleanup = bindCascadeResizeListeners({
      win,
      handle: 'corner',
      startX: 500,
      startY: 300,
      onMove: (dx, dy) => moves.push([dx, dy]),
      onEnd,
      bodyStyle
    });

    expect(bodyStyle).toEqual({ userSelect: 'none', cursor: 'nesw-resize' });

    // Sub-pixel jitter (< 1px) is ignored so double-clicking does not dirty custom size
    win.dispatch('pointermove', { clientX: 500.4, clientY: 299.6 });
    expect(moves).toEqual([]);

    win.dispatch('pointermove', { clientX: 580, clientY: 240 });
    expect(moves).toEqual([[80, -60]]);

    win.dispatch('pointerup');
    expect(onEnd).toHaveBeenCalledWith(true);

    // Events after drag end are ignored
    win.dispatch('pointermove', { clientX: 640, clientY: 200 });
    expect(moves).toEqual([[80, -60]]);

    cleanup();
    expect(bodyStyle).toEqual({ userSelect: 'text', cursor: 'auto' });
    expect(win.listenerCount('pointermove')).toBe(0);
    expect(win.listenerCount('pointerup')).toBe(0);
    expect(win.listenerCount('pointercancel')).toBe(0);
    expect(win.listenerCount('blur')).toBe(0);

    // Clicking without dragging reports hasMoved = false on blur / pointercancel
    for (const signal of ['pointercancel', 'blur'] as const) {
      const target = new FakeEventTarget();
      const endSpy = vi.fn();
      const off = bindCascadeResizeListeners({
        win: target,
        handle: 'top',
        startX: 100,
        startY: 100,
        onMove: () => undefined,
        onEnd: endSpy
      });
      target.dispatch(signal);
      expect(endSpy).toHaveBeenCalledWith(false);
      off();
    }
  });
});

describe('Composer cascade popover desktop & mobile SSR markup', () => {
  it('renders resizable desktop shell with generous default widths, all 5 resize handles in 3-col mode, and full agent names', () => {
    setLocalePreference('zh-CN');
    const html = renderToStaticMarkup(
      createElement(I18nProvider, { locale: 'zh-CN' },
        createElement(TooltipProvider, null,
          createElement(Composer, makeComposerProps({
            draft: true,
            initialPanel: 'models'
          }))
        )
      )
    );

    expect(html).toContain('data-testid="composer-cascade-popover-shell"');
    expect(html).toContain('data-cascade-variant="3-col"');
    expect(html).toContain('data-cascade-width="720"');
    expect(html).toContain('data-cascade-height="auto"');
    expect(html).toContain('data-testid="cascade-resize-top"');
    expect(html).toContain('data-testid="cascade-resize-right"');
    expect(html).toContain('data-testid="cascade-resize-corner"');
    expect(html).toContain('data-testid="cascade-resize-agent-col"');
    expect(html).toContain('data-testid="cascade-resize-reasoning-col"');
    expect(html).toContain('cursor-col-resize');
    expect(html).toContain('cursor-row-resize');
    expect(html).toContain('cursor-nesw-resize');
    expect(html).toContain('Google Antigravity');
    expect(html).toContain('Cursor Agent');
    expect(html).toContain('DeepSeek Helper');
    // Generous column widths applied via inline style
    expect(html).toContain(`width:${CASCADE_AGENT_DEFAULT_WIDTH}px`);
    expect(html).toContain(`width:${CASCADE_REASONING_DEFAULT_WIDTH}px`);
  });

  it('omits unused column dividers in 2-col and 1-col modes and omits all desktop resize handles in mobileSheet mode (with zero en-US CJK leaks)', () => {
    try {
      setLocalePreference('en-US');
      const oneColHtml = renderToStaticMarkup(
        createElement(I18nProvider, { locale: 'en-US' },
          createElement(TooltipProvider, null,
            createElement(Composer, makeComposerProps({
              draft: false,
              reasoningEfforts: [],
              currentReasoningEffort: undefined,
              initialPanel: 'models'
            }))
          )
        )
      );
      expect(oneColHtml).toContain('data-cascade-variant="1-col"');
      expect(oneColHtml).toContain('data-cascade-width="400"');
      expect(oneColHtml).toContain('data-testid="cascade-resize-right"');
      expect(oneColHtml).toContain('data-testid="cascade-resize-top"');
      expect(oneColHtml).toContain('data-testid="cascade-resize-corner"');
      expect(oneColHtml).not.toContain('data-testid="cascade-resize-agent-col"');
      expect(oneColHtml).not.toContain('data-testid="cascade-resize-reasoning-col"');
      expect(/[\u4e00-\u9fff]/.test(oneColHtml)).toBe(false);

      const mobileHtml = renderToStaticMarkup(
        createElement(I18nProvider, { locale: 'en-US' },
          createElement(TooltipProvider, null,
            createElement(ComposerModelCascadePicker, {
              showAgentColumn: true,
              agents: [
                { id: 'codex', name: 'Codex' },
                { id: 'antigravity', name: 'Google Antigravity' }
              ],
              activeAgentId: 'antigravity',
              switchingAgent: false,
              models: [{ id: 'gemini-4-neon', name: 'Gemini Neon' }],
              modelQuery: '',
              onModelQueryChange: () => undefined,
              activeModelId: 'gemini-4-neon',
              switchingModel: false,
              refreshingModels: false,
              allowCustomModel: true,
              effectiveEngine: 'acpx',
              modelReadiness: { kind: 'ready' },
              onModelChange: () => undefined,
              onRefreshModels: () => undefined,
              reasoningEfforts: [{ id: 'high', name: 'High' }],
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
      expect(mobileHtml).not.toContain('cascade-resize-');
      expect(mobileHtml).not.toContain('cursor-col-resize');
      expect(mobileHtml).not.toContain('cursor-row-resize');
      expect(mobileHtml).not.toContain('cursor-nesw-resize');
      expect(/[\u4e00-\u9fff]/.test(mobileHtml)).toBe(false);
    } finally {
      setLocalePreference('zh-CN');
    }
  });

  it('keeps HoverTooltip content stable during drag so resize handle DOM nodes never remount mid-pointerdown or mid-dblclick', () => {
    const dir = dirname(fileURLToPath(import.meta.url));
    for (const rel of ['ComposerCascadePopover.tsx', 'ComposerModelCascadePicker.tsx']) {
      const src = readFileSync(join(dir, rel), 'utf8');
      expect(src).not.toMatch(/content=\{draggingHandle\s*\?\s*undefined/);
    }
  });
});
