import { Fragment, useCallback, useId, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import { ExitGate } from './ExitGate';
import { useBi } from './i18n';

export type ToastTone = 'info' | 'success' | 'error';

export interface ToastOptions {
  tone?: ToastTone;
  undo?: () => void;
  durationMs?: number;
}

export interface ToastItem {
  id: number;
  text: string;
  tone: ToastTone;
  undo?: () => void;
  durationMs: number | null;
}

interface ToastSnapshot {
  active: ToastItem | null;
  queue: readonly ToastItem[];
}

const DEFAULT_INFO_DURATION_MS = 2_500;
const DEFAULT_UNDO_DURATION_MS = 5_000;
export const TOAST_EXIT_MS = 135;
const MAX_QUEUED = 3;

let nextToastId = 1;
let activeToast: ToastItem | null = null;
let queuedToasts: ToastItem[] = [];
let dismissTimer: ReturnType<typeof setTimeout> | undefined;
let transitionTimer: ReturnType<typeof setTimeout> | undefined;
let snapshot: ToastSnapshot = { active: null, queue: [] };
const listeners = new Set<() => void>();

function emit(): void {
  snapshot = { active: activeToast, queue: [...queuedToasts] };
  for (const listener of listeners) listener();
}

function clearTimers(): void {
  if (dismissTimer !== undefined) {
    clearTimeout(dismissTimer);
    dismissTimer = undefined;
  }
  if (transitionTimer !== undefined) {
    clearTimeout(transitionTimer);
    transitionTimer = undefined;
  }
}

function scheduleActiveAutoDismiss(item: ToastItem): void {
  if (dismissTimer !== undefined) {
    clearTimeout(dismissTimer);
    dismissTimer = undefined;
  }
  if (item.durationMs === null) return;
  dismissTimer = setTimeout(() => {
    dismissTimer = undefined;
    dismissToast(item.id);
  }, item.durationMs);
}

function promoteNext(): void {
  if (activeToast || queuedToasts.length === 0) return;
  const next = queuedToasts.shift()!;
  activeToast = next;
  emit();
  scheduleActiveAutoDismiss(next);
}

/**
 * 全局单一 FIFO 队列 Toast 入口（同时最多显示 1 条，排队上限 3 条）。
 * - info / success 默认 2.5s 自动关闭
 * - 带 undo 默认 5s 自动关闭
 * - error 不自动消失，需手动点 × 关闭
 */
export function showToast(text: string | undefined, options: ToastOptions = {}): number | undefined {
  const normalized = text?.trim();
  if (!normalized) {
    dismissToast();
    return undefined;
  }
  const tone: ToastTone = options.tone ?? 'info';
  const durationMs: number | null =
    tone === 'error'
      ? null
      : (options.durationMs ?? (options.undo ? DEFAULT_UNDO_DURATION_MS : DEFAULT_INFO_DURATION_MS));

  const item: ToastItem = {
    id: nextToastId++,
    text: normalized,
    tone,
    ...(options.undo ? { undo: options.undo } : {}),
    durationMs
  };

  if (!activeToast && transitionTimer === undefined) {
    activeToast = item;
    emit();
    scheduleActiveAutoDismiss(item);
    return item.id;
  }

  if (queuedToasts.length >= MAX_QUEUED) {
    const oldestInfoIdx = queuedToasts.findIndex(entry => entry.tone === 'info');
    if (oldestInfoIdx >= 0) {
      queuedToasts.splice(oldestInfoIdx, 1);
    } else {
      queuedToasts.shift();
    }
  }
  queuedToasts.push(item);
  emit();
  return item.id;
}

export function dismissToast(id?: number): void {
  if (!activeToast) return;
  if (id !== undefined && activeToast.id !== id) {
    const idx = queuedToasts.findIndex(item => item.id === id);
    if (idx >= 0) {
      queuedToasts.splice(idx, 1);
      emit();
    }
    return;
  }
  if (dismissTimer !== undefined) {
    clearTimeout(dismissTimer);
    dismissTimer = undefined;
  }
  activeToast = null;
  emit();
  if (queuedToasts.length > 0) {
    if (transitionTimer !== undefined) clearTimeout(transitionTimer);
    transitionTimer = setTimeout(() => {
      transitionTimer = undefined;
      promoteNext();
    }, TOAST_EXIT_MS);
  }
}

export function clearToasts(): void {
  clearTimers();
  activeToast = null;
  queuedToasts = [];
  emit();
}

export function getToastSnapshot(): ToastSnapshot {
  return snapshot;
}

function subscribeToast(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function triggerToastUndo(id?: number): boolean {
  if (!activeToast) return false;
  if (id !== undefined && activeToast.id !== id) return false;
  const fn = activeToast.undo;
  if (!fn) return false;
  activeToast.undo = undefined;
  dismissToast(activeToast.id);
  fn();
  return true;
}

export function ToastPill({
  item,
  onUndo,
  onDismiss
}: {
  item: ToastItem;
  onUndo(item: ToastItem): void;
  onDismiss(id: number): void;
}) {
  const L = useBi();
  return (
    <div
      key={item.id}
      role={item.tone === 'error' ? 'alert' : 'status'}
      aria-live={item.tone === 'error' ? 'assertive' : 'polite'}
      data-testid="global-toast"
      data-toast-id={item.id}
      data-tone={item.tone}
      className="ui-global-toast pointer-events-auto inline-flex h-9 max-w-[min(520px,calc(100vw-32px))] items-center gap-2.5 rounded-full bg-zinc-900 px-4 text-body text-zinc-50 shadow-3"
    >
      {item.tone === 'error' && (
        <span
          aria-hidden="true"
          data-testid="toast-error-dot"
          className="h-1.5 w-1.5 shrink-0 rounded-full bg-danger"
        />
      )}
      <span className="min-w-0 truncate">{item.text}</span>
      {item.undo && (
        <button
          type="button"
          data-testid="toast-undo"
          onClick={() => onUndo(item)}
          className="ui-press shrink-0 font-medium text-zinc-50 underline underline-offset-2 hover:opacity-85"
        >
          {L('撤销', 'Undo')}
        </button>
      )}
      {item.tone === 'error' && (
        <button
          type="button"
          data-testid="toast-close"
          aria-label={L('关闭提示', 'Dismiss notification')}
          onClick={() => onDismiss(item.id)}
          className="ui-press -mr-1 inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-zinc-50 opacity-80 hover:opacity-100"
        >
          <X size={14} strokeWidth={1.75}/>
        </button>
      )}
    </div>
  );
}

/**
 * 全局唯一的 Toast 渲染宿主（全仓仅挂载一次）。
 * 桌面底部居中位于 Composer 上方（bottom: 112px），移动端位于底部 Tab 栏上方 12px。
 */
export function ToastHost() {
  const { active } = useSyncExternalStore(subscribeToast, getToastSnapshot, getToastSnapshot);

  const handleUndo = useCallback((item: ToastItem) => {
    triggerToastUndo(item.id);
  }, []);

  if (typeof document === 'undefined') return null;

  return createPortal(
    <div
      data-testid="global-toast-host"
      className="pointer-events-none fixed inset-x-4 bottom-[calc(var(--m-tab,50px)+var(--m-sab,0px)+12px)] z-[80] flex justify-center md:bottom-[112px]"
    >
      <ExitGate open={Boolean(active)} ms={TOAST_EXIT_MS}>
        {active && <ToastPill item={active} onUndo={handleUndo} onDismiss={dismissToast}/>}
      </ExitGate>
    </div>,
    document.body
  );
}

/**
 * 兼容旧调用方的薄适配 Hook：全部转发至全局单一 FIFO 队列 ToastHost，不再挂载独立 contextHolder。
 * 保留唯一 Fragment key，兼容同组件内多次调用 useToast() 的隔离约束。
 */
export function useToast(durationMs?: number) {
  const holderId = useId();
  const toast = <Fragment key={holderId}/>;
  return {
    toast,
    show: (text: string | undefined, tone: ToastTone = 'error') => {
      if (!text) {
        dismissToast();
        return;
      }
      showToast(text, {
        tone,
        ...(tone !== 'error' && durationMs !== undefined ? { durationMs } : {})
      });
    },
    clear: () => dismissToast()
  };
}
