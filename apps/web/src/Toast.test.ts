import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from './i18n';
import {
  clearToasts,
  dismissToast,
  getToastSnapshot,
  showToast,
  TOAST_EXIT_MS,
  ToastPill,
  triggerToastUndo,
  useToast
} from './Toast';

const sourceDir = dirname(fileURLToPath(import.meta.url));

function collectSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectSourceFiles(full));
    } else if ((entry.name.endsWith('.tsx') || entry.name.endsWith('.ts')) && !entry.name.includes('.test.')) {
      out.push(full);
    }
  }
  return out;
}

describe('useToast holder key isolation', () => {
  it('assigns distinct React keys to sibling useToast() holders so multiple toasts in one component never collide on antd message-holder', () => {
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
});

describe('G5: global single queued ToastHost', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    clearToasts();
  });

  afterEach(() => {
    clearToasts();
    vi.useRealTimers();
  });

  it('displays 3 consecutive showToast calls in FIFO order with at most 1 active at any moment', () => {
    showToast('第一条提示', { tone: 'info' });
    showToast('第二条提示', { tone: 'success' });
    showToast('第三条提示', { tone: 'info' });

    expect(getToastSnapshot().active?.text).toBe('第一条提示');
    expect(getToastSnapshot().queue.map(i => i.text)).toEqual(['第二条提示', '第三条提示']);

    vi.advanceTimersByTime(2_500);
    expect(getToastSnapshot().active).toBeNull();
    vi.advanceTimersByTime(TOAST_EXIT_MS);
    expect(getToastSnapshot().active?.text).toBe('第二条提示');
    expect(getToastSnapshot().queue.map(i => i.text)).toEqual(['第三条提示']);

    vi.advanceTimersByTime(2_500 + TOAST_EXIT_MS);
    expect(getToastSnapshot().active?.text).toBe('第三条提示');
    expect(getToastSnapshot().queue).toHaveLength(0);

    vi.advanceTimersByTime(2_500 + TOAST_EXIT_MS);
    expect(getToastSnapshot().active).toBeNull();
  });

  it('caps queued toasts at 3 by dropping oldest info item when full', () => {
    showToast('active', { tone: 'info' });
    showToast('q1-info', { tone: 'info' });
    showToast('q2-success', { tone: 'success' });
    showToast('q3-info', { tone: 'info' });
    showToast('q4-new', { tone: 'success' });

    const snap = getToastSnapshot();
    expect(snap.active?.text).toBe('active');
    expect(snap.queue.map(item => item.text)).toEqual(['q2-success', 'q3-info', 'q4-new']);
  });

  it('invokes undo callback exactly once and dismisses immediately', () => {
    const undo = vi.fn();
    const id = showToast('已归档会话', { tone: 'info', undo });
    const active = getToastSnapshot().active!;
    expect(active.durationMs).toBe(5_000);

    const html = renderToStaticMarkup(
      createElement(I18nProvider, null, createElement(ToastPill, { item: active, onUndo: () => {}, onDismiss: () => {} }))
    );
    expect(html).toContain('data-testid="toast-undo"');
    expect(html).toContain('bg-zinc-900');
    expect(html).toContain('shadow-3');

    expect(triggerToastUndo(id)).toBe(true);
    expect(triggerToastUndo(id)).toBe(false);
    expect(undo).toHaveBeenCalledTimes(1);
    expect(getToastSnapshot().active).toBeNull();
  });

  it('keeps error toasts visible indefinitely until manually dismissed and renders danger dot without red background', () => {
    const id = showToast('保存失败，请重试', { tone: 'error' });
    vi.advanceTimersByTime(60_000);

    const active = getToastSnapshot().active;
    expect(active).toBeTruthy();
    expect(active?.id).toBe(id);
    expect(active?.durationMs).toBeNull();

    const html = renderToStaticMarkup(
      createElement(I18nProvider, null, createElement(ToastPill, { item: active!, onUndo: () => {}, onDismiss: () => {} }))
    );
    expect(html).toContain('role="alert"');
    expect(html).toContain('data-testid="toast-error-dot"');
    expect(html).toContain('data-testid="toast-close"');
    expect(html).not.toContain('ui-hub-toast-error');

    dismissToast(id);
    expect(getToastSnapshot().active).toBeNull();
  });

  it('removes dual toast mounts from SessionPane.tsx and renders <ToastHost exactly once across the codebase', () => {
    const sessionPaneSrc = readFileSync(join(sourceDir, 'SessionPane.tsx'), 'utf8');
    expect(sessionPaneSrc).not.toContain('hubToast.node');
    expect(sessionPaneSrc).not.toContain('syncToast.toast');

    const hostLocations: string[] = [];
    for (const file of collectSourceFiles(sourceDir)) {
      const content = readFileSync(file, 'utf8');
      for (const match of content.matchAll(/<ToastHost\b/g)) {
        const line = content.slice(0, match.index).split('\n').length;
        hostLocations.push(`${relative(sourceDir, file)}:${line}`);
      }
    }
    expect(hostLocations).toHaveLength(1);
    expect(hostLocations[0]).toMatch(/^main\.tsx:/);
  });
});
