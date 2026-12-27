import { Fragment, useCallback, useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AlertCircle, CheckCircle2 } from 'lucide-react';
import { useBi } from './i18n';

export type ToastTone = 'info' | 'success' | 'error';

export interface GlobalToastEntry {
  id: number;
  text: string;
  tone: ToastTone;
  undo?: () => void;
  anchorRef?: { current: HTMLElement | null };
}

export interface GlobalToastOptions {
  tone?: ToastTone;
  undo?: () => void;
  durationMs?: number;
  anchorRef?: { current: HTMLElement | null };
}

type Listener = () => void;

const DEFAULT_DURATION_INFO_MS = 2_500;
const DEFAULT_DURATION_UNDO_MS = 4_000;
const DEFAULT_DURATION_ERROR_MS = 5_000;
const EXIT_DURATION_MS = 160;

let activeToast: GlobalToastEntry | null = null;
let dismissTimer: ReturnType<typeof setTimeout> | undefined;
let seq = 0;
const listeners = new Set<Listener>();

function emit() {
  for (const listener of listeners) listener();
}

export function getGlobalToastSnapshot(): GlobalToastEntry | null {
  return activeToast;
}

export function subscribeGlobalToast(listener: Listener): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function dismissGlobalToast() {
  if (dismissTimer) {
    clearTimeout(dismissTimer);
    dismissTimer = undefined;
  }
  if (activeToast !== null) {
    activeToast = null;
    emit();
  }
}

export function showGlobalToast(text: string | undefined, options: GlobalToastOptions = {}) {
  if (!text?.trim()) {
    dismissGlobalToast();
    return;
  }
  if (dismissTimer) {
    clearTimeout(dismissTimer);
    dismissTimer = undefined;
  }
  const tone: ToastTone = options.tone ?? 'info';
  seq += 1;
  activeToast = {
    id: seq,
    text,
    tone,
    ...(options.undo ? { undo: options.undo } : {}),
    ...(options.anchorRef ? { anchorRef: options.anchorRef } : {})
  };
  emit();

  const duration = options.durationMs
    ?? (options.undo ? DEFAULT_DURATION_UNDO_MS : tone === 'error' ? DEFAULT_DURATION_ERROR_MS : DEFAULT_DURATION_INFO_MS);
  if (duration > 0) {
    const targetId = seq;
    dismissTimer = setTimeout(() => {
      if (activeToast?.id === targetId) {
        activeToast = null;
        dismissTimer = undefined;
        emit();
      }
    }, duration);
  }
}

/**
 * 全局唯一 Toast 视口（在应用根部挂载一次）：
 * 收敛原 antd message 与 HubToast 两条并行通道，同一时刻仅展示 1 条，支持撤销动作与对称退场动效。
 */
export function GlobalToastViewport() {
  const L = useBi();
  const [current, setCurrent] = useState<GlobalToastEntry | null>(() => activeToast);
  const [rendered, setRendered] = useState<GlobalToastEntry | null>(() => activeToast);
  const [leaving, setLeaving] = useState(false);
  const [box, setBox] = useState<{ left: number; top: number } | null>(null);
  const leaveTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => subscribeGlobalToast(() => setCurrent(activeToast)), []);

  useEffect(() => {
    if (leaveTimerRef.current) {
      clearTimeout(leaveTimerRef.current);
      leaveTimerRef.current = undefined;
    }
    if (current) {
      setRendered(current);
      setLeaving(false);
      return;
    }
    if (!rendered) return;
    setLeaving(true);
    leaveTimerRef.current = setTimeout(() => {
      setRendered(null);
      setLeaving(false);
      leaveTimerRef.current = undefined;
    }, EXIT_DURATION_MS);
  }, [current]);

  useEffect(() => () => {
    if (leaveTimerRef.current) clearTimeout(leaveTimerRef.current);
  }, []);

  useEffect(() => {
    const anchor = rendered?.anchorRef?.current;
    if (!anchor || !anchor.isConnected) {
      setBox(null);
      return;
    }
    const rect = anchor.getBoundingClientRect();
    if (rect.width <= 0) {
      setBox(null);
      return;
    }
    setBox({ left: rect.left + rect.width / 2, top: Math.max(12, rect.top + 12) });
  }, [rendered]);

  if (typeof document === 'undefined' || !rendered) return null;

  const isError = rendered.tone === 'error';
  const isSuccess = rendered.tone === 'success';

  return createPortal(
    <div
      key={rendered.id}
      role={isError ? 'alert' : 'status'}
      aria-live={isError ? 'assertive' : 'polite'}
      data-testid="hub-toast"
      data-tone={rendered.tone}
      data-leaving={leaving ? 'true' : undefined}
      style={box ? { left: box.left, top: box.top } : undefined}
      className={`ui-hub-toast pointer-events-auto fixed z-[95] inline-flex max-w-[calc(100vw-32px)] -translate-x-1/2 items-center gap-2 rounded-xl py-1.5 pl-3 text-[13px] font-medium ${
        box ? '' : 'left-1/2 top-[calc(58px+env(safe-area-inset-top))]'
      } ${rendered.undo ? 'pr-1.5' : 'pr-3.5'} ${isError ? 'ui-hub-toast-error' : ''}`}
    >
      {isError && <AlertCircle size={14} className="shrink-0 opacity-90" aria-hidden="true"/>}
      {isSuccess && <CheckCircle2 size={14} className="shrink-0 opacity-90" aria-hidden="true"/>}
      <span className="min-w-0 truncate">{rendered.text}</span>
      {rendered.undo && (
        <button
          type="button"
          data-testid="hub-toast-undo"
          onClick={() => {
            const fn = rendered.undo;
            dismissGlobalToast();
            fn?.();
          }}
          className="h-6 shrink-0 rounded-md px-2 text-[12.5px] opacity-80 transition-opacity hover:bg-white/15 hover:opacity-100"
        >
          {L('撤销', 'Undo')}
        </button>
      )}
    </div>,
    document.body
  );
}

/**
 * 统一一次性提示 Hook：所有调用方共享唯一全局 Toast 队列（maxCount = 1），避免多通道互压打架。
 * 默认停留时长：普通/成功 2.5s，报错 5s；显式传入 durationMs 时优先采用。
 */
export function useToast(durationMs?: number) {
  const holderId = useId();
  const toast = <Fragment key={holderId}/>;
  const show = useCallback((text: string | undefined, tone: ToastTone = 'error') => {
    showGlobalToast(text, {
      tone,
      ...(durationMs !== undefined ? { durationMs } : {})
    });
  }, [durationMs]);
  const clear = useCallback(() => dismissGlobalToast(), []);
  return { toast, show, clear };
}
