/**
 * 标签页可见性感知挂起控制器（#25）：
 *
 * 用于会话事件流（/api/sessions/:id/stream）与看板事件流（/api/boards/stream）：
 * - 标签页切到后台超过 graceMs（默认 15s）后，自动断开高带宽/非全局 SSE 连接释放连接池槽位；
 * - 标签页重新变为可见时，立刻取消挂起计时器，如已挂起则调用 onResume 增量续连（after=<lastSeq>）并刷新状态。
 */

export const DEFAULT_HIDDEN_SUSPEND_GRACE_MS = 15_000;

export interface VisibilityDocumentLike {
  readonly visibilityState: DocumentVisibilityState | string;
  addEventListener(type: 'visibilitychange', listener: () => void): void;
  removeEventListener(type: 'visibilitychange', listener: () => void): void;
}

export interface VisibilitySuspendControllerOptions {
  graceMs?: number;
  doc?: VisibilityDocumentLike | null;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (timer: ReturnType<typeof setTimeout>) => void;
  onSuspend: () => void;
  onResume: () => void;
}

export interface VisibilitySuspendController {
  isSuspended(): boolean;
  dispose(): void;
}

export function createVisibilitySuspendController(
  options: VisibilitySuspendControllerOptions
): VisibilitySuspendController {
  const graceMs = options.graceMs ?? DEFAULT_HIDDEN_SUSPEND_GRACE_MS;
  const doc = options.doc !== undefined
    ? options.doc
    : (typeof document !== 'undefined' ? document : null);
  const setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = options.clearTimer ?? (timer => clearTimeout(timer));

  let suspended = false;
  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const clearPendingTimer = () => {
    if (timer !== null) {
      clearTimer(timer);
      timer = null;
    }
  };

  const scheduleSuspend = () => {
    if (disposed || suspended || timer !== null) return;
    timer = setTimer(() => {
      timer = null;
      if (disposed || suspended) return;
      if (doc && doc.visibilityState !== 'hidden') return;
      suspended = true;
      options.onSuspend();
    }, graceMs);
  };

  const handleVisibilityChange = () => {
    if (disposed || !doc) return;
    if (doc.visibilityState === 'hidden') {
      scheduleSuspend();
    } else {
      clearPendingTimer();
      if (suspended) {
        suspended = false;
        options.onResume();
      }
    }
  };

  if (doc) {
    doc.addEventListener('visibilitychange', handleVisibilityChange);
    if (doc.visibilityState === 'hidden') {
      scheduleSuspend();
    }
  }

  return {
    isSuspended: () => suspended,
    dispose() {
      if (disposed) return;
      disposed = true;
      clearPendingTimer();
      doc?.removeEventListener('visibilitychange', handleVisibilityChange);
    }
  };
}
