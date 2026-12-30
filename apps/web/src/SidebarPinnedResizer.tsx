import { useCallback, useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react';
import { HoverTooltip } from './HoverTooltip';
import { useBi } from './i18n';
import {
  computePinnedHeightFromPointer,
  resolveSidebarPinnedResizeKeyAction
} from './sidebar-split-layout';

export interface PinnedResizeWindowLike {
  addEventListener(type: string, listener: (event: any) => void): void;
  removeEventListener(type: string, listener: (event: any) => void): void;
}

export interface PinnedResizeBodyStyleLike {
  cursor: string;
  userSelect: string;
}

/**
 * 绑定置顶区拖拽期间的全局 Pointer 监听与光标/选字锁，并在结束或卸载时完整清理。
 */
export function bindSidebarPinnedResizeListeners(input: {
  win: PinnedResizeWindowLike;
  pointerId: number;
  startY: number;
  bodyStyle?: PinnedResizeBodyStyleLike | null;
  onMove: (pointerY: number) => void;
  onEnd: (hasMoved: boolean) => void;
}): () => void {
  const prevCursor = input.bodyStyle?.cursor ?? '';
  const prevUserSelect = input.bodyStyle?.userSelect ?? '';
  if (input.bodyStyle) {
    input.bodyStyle.cursor = 'row-resize';
    input.bodyStyle.userSelect = 'none';
  }

  let finished = false;
  let hasMoved = false;

  const cleanup = () => {
    input.win.removeEventListener('pointermove', handleMove);
    input.win.removeEventListener('pointerup', handleEnd);
    input.win.removeEventListener('pointercancel', handleEnd);
    input.win.removeEventListener('blur', handleBlur);
    if (input.bodyStyle) {
      input.bodyStyle.cursor = prevCursor;
      input.bodyStyle.userSelect = prevUserSelect;
    }
  };

  const finish = () => {
    if (finished) return;
    finished = true;
    cleanup();
    input.onEnd(hasMoved);
  };

  const handleMove = (event: { pointerId?: number; clientY: number }) => {
    if (typeof event.pointerId === 'number' && event.pointerId !== input.pointerId) return;
    if (Math.abs(event.clientY - input.startY) >= 1) {
      hasMoved = true;
    }
    input.onMove(event.clientY);
  };

  const handleEnd = (event: { pointerId?: number }) => {
    if (typeof event.pointerId === 'number' && event.pointerId !== input.pointerId) return;
    finish();
  };

  const handleBlur = () => {
    finish();
  };

  input.win.addEventListener('pointermove', handleMove);
  input.win.addEventListener('pointerup', handleEnd);
  input.win.addEventListener('pointercancel', handleEnd);
  input.win.addEventListener('blur', handleBlur);

  return () => {
    if (!finished) {
      finished = true;
      cleanup();
    }
  };
}

interface DragSession {
  pointerId: number;
  handleEl: HTMLDivElement;
  startY: number;
  startHeightPx: number;
  latestHeightPx: number;
}

export interface SidebarPinnedResizerProps {
  currentHeightPx: number;
  minHeightPx: number;
  maxHeightPx: number;
  rowHeightPx?: number;
  onChangeHeight: (heightPx: number, options: { commit: boolean }) => void;
  onResetHeight: () => void;
  onDragStart?: () => void;
}

/**
 * 桌面侧栏置顶会话区底部拖拽分割线（Issue #227）。
 *
 * - 平时克制低噪音（细分割线 + 柔和居中小横条），hover / 键盘聚焦 / 拖拽时以主题色平滑高亮；
 * - Pointer Events + `setPointerCapture` 防止快拖丢失，并锁定光标禁选字；
 * - 支持键盘 `ArrowUp` / `ArrowDown`（半行步进）、`Home`（恢复 2.5 行默认）、`End`（展开最大）及双击重置。
 */
export function SidebarPinnedResizer({
  currentHeightPx,
  minHeightPx,
  maxHeightPx,
  rowHeightPx = 34,
  onChangeHeight,
  onResetHeight,
  onDragStart
}: SidebarPinnedResizerProps) {
  const L = useBi();
  const [resizing, setResizing] = useState(false);
  const dragSessionRef = useRef<DragSession | null>(null);
  const boundsRef = useRef({ currentHeightPx, minHeightPx, maxHeightPx, rowHeightPx });
  boundsRef.current = { currentHeightPx, minHeightPx, maxHeightPx, rowHeightPx };
  const callbacksRef = useRef({ onChangeHeight, onResetHeight, onDragStart });
  callbacksRef.current = { onChangeHeight, onResetHeight, onDragStart };

  const handlePointerDown = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    callbacksRef.current.onDragStart?.();
    const handleEl = event.currentTarget;
    try {
      handleEl.setPointerCapture?.(event.pointerId);
    } catch {
      // 合成事件环境不支持 pointerId 捕获时由 window 监听兜底
    }
    dragSessionRef.current = {
      pointerId: event.pointerId,
      handleEl,
      startY: event.clientY,
      startHeightPx: boundsRef.current.currentHeightPx,
      latestHeightPx: boundsRef.current.currentHeightPx
    };
    setResizing(true);
  }, []);

  useEffect(() => {
    const active = dragSessionRef.current;
    if (!resizing || !active || typeof window === 'undefined') return;
    const unbind = bindSidebarPinnedResizeListeners({
      win: window,
      pointerId: active.pointerId,
      startY: active.startY,
      bodyStyle: document.body?.style,
      onMove: pointerY => {
        const session = dragSessionRef.current;
        if (!session) return;
        const { minHeightPx: minH, maxHeightPx: maxH } = boundsRef.current;
        const nextHeight = computePinnedHeightFromPointer({
          startHeightPx: session.startHeightPx,
          startPointerY: session.startY,
          pointerY,
          minHeightPx: minH,
          maxHeightPx: maxH
        });
        session.latestHeightPx = nextHeight;
        callbacksRef.current.onChangeHeight(nextHeight, { commit: false });
      },
      onEnd: hasMoved => {
        const session = dragSessionRef.current;
        dragSessionRef.current = null;
        if (session) {
          try {
            if (session.handleEl.hasPointerCapture?.(session.pointerId)) {
              session.handleEl.releasePointerCapture?.(session.pointerId);
            }
          } catch {
            // 忽略释放失败
          }
          if (hasMoved) {
            callbacksRef.current.onChangeHeight(session.latestHeightPx, { commit: true });
          }
        }
        setResizing(false);
      }
    });

    return () => {
      unbind();
      const pending = dragSessionRef.current;
      if (pending) {
        dragSessionRef.current = null;
        try {
          if (pending.handleEl.hasPointerCapture?.(pending.pointerId)) {
            pending.handleEl.releasePointerCapture?.(pending.pointerId);
          }
        } catch {
          // 忽略卸载时释放失败
        }
      }
    };
  }, [resizing]);

  const handleDoubleClick = useCallback(() => {
    callbacksRef.current.onResetHeight();
  }, []);

  const handleKeyDown = useCallback((event: ReactKeyboardEvent<HTMLDivElement>) => {
    const { currentHeightPx: curH, minHeightPx: minH, maxHeightPx: maxH, rowHeightPx: rowH } = boundsRef.current;
    const action = resolveSidebarPinnedResizeKeyAction({
      key: event.key,
      currentHeightPx: curH,
      minHeightPx: minH,
      maxHeightPx: maxH,
      rowHeightPx: rowH
    });
    if (!action) return;
    event.preventDefault();
    if (action.kind === 'reset') {
      callbacksRef.current.onResetHeight();
    } else {
      callbacksRef.current.onChangeHeight(action.heightPx, { commit: true });
    }
  }, []);

  return (
    <HoverTooltip
      content={L('拖拽调整高度 · 双击恢复默认', 'Drag to resize · Double-click to reset')}
      side="right"
      hoverOnly
    >
      <div
        role="separator"
        aria-orientation="horizontal"
        aria-label={L('调整置顶会话区高度（双击恢复默认）', 'Resize pinned sessions height (double-click to reset)')}
        aria-valuemin={minHeightPx}
        aria-valuemax={maxHeightPx}
        aria-valuenow={currentHeightPx}
        tabIndex={0}
        data-testid="sidebar-pinned-resizer"
        data-resizing={resizing ? 'true' : undefined}
        onPointerDown={handlePointerDown}
        onDoubleClick={handleDoubleClick}
        onKeyDown={handleKeyDown}
        className="group/pinned-split relative flex h-2.5 shrink-0 cursor-row-resize touch-none select-none items-center justify-center focus-visible:outline-none"
      >
        <span
          aria-hidden="true"
          className={`h-px w-full transition-colors duration-150 ${
            resizing
              ? 'bg-info'
              : 'bg-zinc-200/75 group-hover/pinned-split:bg-info/45 group-focus-visible/pinned-split:bg-info'
          }`}
        />
        <span
          aria-hidden="true"
          className={`absolute h-[3px] rounded-full transition-all duration-150 ${
            resizing
              ? 'w-10 bg-info'
              : 'w-7 bg-zinc-300/80 group-hover/pinned-split:w-9 group-hover/pinned-split:bg-info group-focus-visible/pinned-split:w-9 group-focus-visible/pinned-split:bg-info'
          }`}
        />
      </div>
    </HoverTooltip>
  );
}
