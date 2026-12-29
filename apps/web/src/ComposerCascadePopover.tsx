import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject
} from 'react';
import {
  bindCascadeResizeListeners,
  clampCascadeHeight,
  clampCascadeWidth,
  computeCascadeDragUpdate,
  computeCascadeKeyNudge,
  measureCascadeViewportBounds,
  readCascadePickerSize,
  resetCascadeHandleSize,
  resolveCascadeColumnWidths,
  resolveCascadeLayoutVariant,
  resolveEmbeddedCascadePopoverRect,
  writeCascadePickerSize,
  type CascadePickerPersistedSize,
  type CascadeResizeHandleKind,
  type CascadeViewportBounds
} from './composer-cascade-resize';
import {
  ComposerModelCascadePicker,
  resolveCascadePickerLayout,
  type ComposerModelCascadePickerProps
} from './ComposerModelCascadePicker';
import { HoverTooltip } from './HoverTooltip';
import { useBi } from './i18n';

export interface ComposerCascadePopoverProps {
  popoverRef: RefObject<HTMLDivElement | null>;
  anchorRef: RefObject<HTMLDivElement | null>;
  embedded: boolean;
  popoverPlacement: string;
  hasAgentLevel: boolean;
  hasReasoningLevel: boolean;
  pickerProps: Omit<
    ComposerModelCascadePickerProps,
    | 'mobileSheet'
    | 'hideMobileHeader'
    | 'agentColumnWidth'
    | 'reasoningColumnWidth'
    | 'columnBounds'
    | 'draggingHandle'
    | 'onResizeHandlePointerDown'
    | 'onResizeHandleDoubleClick'
    | 'onResizeHandleKeyDown'
  >;
}

interface ActiveDragSession {
  handle: CascadeResizeHandleKind;
  pointerId: number;
  handleEl: HTMLDivElement;
  startX: number;
  startY: number;
  startWidth: number;
  startHeight: number;
  startAgentWidth: number;
  startReasoningWidth: number;
  hasMoved: boolean;
  latestSize: CascadePickerPersistedSize;
}

/**
 * 桌面端「Agent / 模型 / 深度」多级级联选择器的可拖拽拉伸浮层壳：
 * - 将拖拽状态完全隔离在浮层内部，拖拽过程仅重绘本浮层而不触发外层 Composer / 编辑器重渲染；
 * - 支持右缘调宽、顶缘调高、右上角斜向同时调宽高，以及内部列分隔条调列宽；
 * - 使用 Pointer Events（setPointerCapture）锁光标禁选字、实时钳制在合法视口内，双击恢复默认，并持久化到 localStorage。
 */
export function ComposerCascadePopover({
  popoverRef,
  anchorRef,
  embedded,
  popoverPlacement,
  hasAgentLevel,
  hasReasoningLevel,
  pickerProps
}: ComposerCascadePopoverProps) {
  const L = useBi();
  const [focusedModelId, setFocusedModelId] = useState<string | undefined>(pickerProps.activeModelId);
  useEffect(() => {
    setFocusedModelId(pickerProps.activeModelId);
  }, [pickerProps.activeModelId]);
  const focusedModel = pickerProps.models.find(m => m.id === focusedModelId)
    ?? pickerProps.models.find(m => m.id === pickerProps.activeModelId);
  const effectiveReasoningEfforts = focusedModel?.reasoningEfforts !== undefined
    ? focusedModel.reasoningEfforts
    : pickerProps.reasoningEfforts;
  const effectiveHasReasoningLevel = resolveCascadePickerLayout({
    showAgentColumn: hasAgentLevel,
    agentCount: pickerProps.agents.length,
    reasoningEffortsCount: effectiveReasoningEfforts.length,
    reasoningCatalogLoading: pickerProps.reasoningCatalogLoading,
    switchingReasoningEffort: pickerProps.switchingReasoningEffort,
    liveReasoningSwitchDisabled: pickerProps.liveReasoningSwitchDisabled
  }).hasReasoningLevel;
  const variant = resolveCascadeLayoutVariant({ hasAgentLevel, hasReasoningLevel: effectiveHasReasoningLevel });
  const localShellRef = useRef<HTMLDivElement | null>(null);
  const [persistedSize, setPersistedSize] = useState<CascadePickerPersistedSize>(() => readCascadePickerSize());
  const persistedSizeRef = useRef(persistedSize);
  persistedSizeRef.current = persistedSize;

  const [viewportBounds, setViewportBounds] = useState<CascadeViewportBounds>({});
  const viewportBoundsRef = useRef(viewportBounds);
  viewportBoundsRef.current = viewportBounds;

  const [draggingHandle, setDraggingHandle] = useState<CascadeResizeHandleKind | null>(null);
  const dragSessionRef = useRef<ActiveDragSession | null>(null);

  const setShellRefs = useCallback((node: HTMLDivElement | null) => {
    localShellRef.current = node;
    (popoverRef as { current: HTMLDivElement | null }).current = node;
  }, [popoverRef]);

  const refreshBounds = useCallback(() => {
    const next = measureCascadeViewportBounds(anchorRef.current, embedded);
    setViewportBounds(prev => (
      prev.availableMaxWidth === next.availableMaxWidth
      && prev.availableMaxHeight === next.availableMaxHeight
      && prev.anchorLeft === next.anchorLeft
      && prev.anchorTop === next.anchorTop
      && prev.anchorWidth === next.anchorWidth
      && prev.viewportWidth === next.viewportWidth
      && prev.viewportHeight === next.viewportHeight
        ? prev
        : next
    ));
  }, [anchorRef, embedded]);

  useLayoutEffect(() => {
    refreshBounds();
    if (typeof window === 'undefined') return;
    window.addEventListener('resize', refreshBounds);
    if (embedded) {
      window.addEventListener('scroll', refreshBounds, true);
    }
    let observer: ResizeObserver | undefined;
    if (typeof ResizeObserver !== 'undefined' && anchorRef.current) {
      observer = new ResizeObserver(() => refreshBounds());
      observer.observe(anchorRef.current);
    }
    return () => {
      window.removeEventListener('resize', refreshBounds);
      if (embedded) {
        window.removeEventListener('scroll', refreshBounds, true);
      }
      observer?.disconnect();
    };
  }, [anchorRef, embedded, refreshBounds, variant]);

  const widthState = clampCascadeWidth(
    variant,
    persistedSize.widths?.[variant],
    viewportBounds.availableMaxWidth
  );
  const heightState = clampCascadeHeight(
    persistedSize.height,
    viewportBounds.availableMaxHeight
  );
  const columnWidths = resolveCascadeColumnWidths({
    totalWidth: widthState.width,
    hasAgentLevel,
    hasReasoningLevel: effectiveHasReasoningLevel,
    preferredAgentWidth: persistedSize.agentWidth,
    preferredReasoningWidth: persistedSize.reasoningWidth
  });

  const handleResizePointerDown = useCallback((handle: CascadeResizeHandleKind, event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    const handleEl = event.currentTarget;
    try {
      handleEl.setPointerCapture?.(event.pointerId);
    } catch {
      // 某些合成事件环境不支持 pointerId 捕获，后续由 window 监听兜底
    }
    const measuredRect = localShellRef.current?.getBoundingClientRect();
    const startWidth = measuredRect && measuredRect.width > 0 ? Math.round(measuredRect.width) : widthState.width;
    const startHeight = measuredRect && measuredRect.height > 0
      ? Math.round(measuredRect.height)
      : (heightState.height ?? heightState.maxHeight);

    dragSessionRef.current = {
      handle,
      pointerId: event.pointerId,
      handleEl,
      startX: event.clientX,
      startY: event.clientY,
      startWidth,
      startHeight,
      startAgentWidth: columnWidths.agentWidth,
      startReasoningWidth: columnWidths.reasoningWidth,
      hasMoved: false,
      latestSize: persistedSizeRef.current
    };
    setDraggingHandle(handle);
  }, [columnWidths.agentWidth, columnWidths.reasoningWidth, heightState.height, heightState.maxHeight, widthState.width]);

  const handleResizeDoubleClick = useCallback((handle: CascadeResizeHandleKind) => {
    const next = resetCascadeHandleSize(persistedSizeRef.current, handle, variant);
    persistedSizeRef.current = next;
    setPersistedSize(next);
    writeCascadePickerSize(next);
  }, [variant]);

  const handleResizeKeyDown = useCallback((handle: CascadeResizeHandleKind, event: ReactKeyboardEvent<HTMLDivElement>) => {
    const measuredRect = localShellRef.current?.getBoundingClientRect();
    const currentWidth = measuredRect && measuredRect.width > 0 ? Math.round(measuredRect.width) : widthState.width;
    const currentHeight = measuredRect && measuredRect.height > 0
      ? Math.round(measuredRect.height)
      : (heightState.height ?? heightState.maxHeight);
    const next = computeCascadeKeyNudge({
      key: event.key,
      current: persistedSizeRef.current,
      handle,
      variant,
      currentWidth,
      currentHeight,
      currentAgentWidth: columnWidths.agentWidth,
      currentReasoningWidth: columnWidths.reasoningWidth,
      hasAgentLevel,
      hasReasoningLevel: effectiveHasReasoningLevel,
      availableMaxWidth: viewportBoundsRef.current.availableMaxWidth,
      availableMaxHeight: viewportBoundsRef.current.availableMaxHeight
    });
    if (!next) return;
    event.preventDefault();
    event.stopPropagation();
    persistedSizeRef.current = next;
    setPersistedSize(next);
    writeCascadePickerSize(next);
  }, [
    columnWidths.agentWidth,
    columnWidths.reasoningWidth,
    hasAgentLevel,
    effectiveHasReasoningLevel,
    heightState.height,
    heightState.maxHeight,
    variant,
    widthState.width
  ]);

  useEffect(() => {
    const activeSession = dragSessionRef.current;
    if (!draggingHandle || !activeSession || typeof window === 'undefined') return;
    return bindCascadeResizeListeners({
      win: window,
      handle: draggingHandle,
      startX: activeSession.startX,
      startY: activeSession.startY,
      bodyStyle: document.body?.style,
      onMove: (dx, dy) => {
        const session = dragSessionRef.current;
        if (!session) return;
        session.hasMoved = true;
        const next = computeCascadeDragUpdate({
          current: persistedSizeRef.current,
          handle: session.handle,
          variant,
          dx,
          dy,
          startWidth: session.startWidth,
          startHeight: session.startHeight,
          startAgentWidth: session.startAgentWidth,
          startReasoningWidth: session.startReasoningWidth,
          hasAgentLevel,
          hasReasoningLevel: effectiveHasReasoningLevel,
          availableMaxWidth: viewportBoundsRef.current.availableMaxWidth,
          availableMaxHeight: viewportBoundsRef.current.availableMaxHeight
        });
        session.latestSize = next;
        persistedSizeRef.current = next;
        setPersistedSize(next);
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
          if (hasMoved || session.hasMoved) {
            writeCascadePickerSize(session.latestSize);
          }
        }
        setDraggingHandle(null);
      }
    });
  }, [draggingHandle, hasAgentLevel, effectiveHasReasoningLevel, variant]);

  const shellStyle: CSSProperties = (() => {
    if (embedded) {
      if (
        viewportBounds.anchorLeft !== undefined
        && viewportBounds.anchorTop !== undefined
        && viewportBounds.viewportWidth !== undefined
        && viewportBounds.viewportHeight !== undefined
      ) {
        const rect = resolveEmbeddedCascadePopoverRect({
          anchorLeft: viewportBounds.anchorLeft,
          anchorTop: viewportBounds.anchorTop,
          desiredWidth: widthState.width,
          desiredHeight: heightState.height,
          desiredMaxHeight: heightState.maxHeight,
          viewportWidth: viewportBounds.viewportWidth,
          viewportHeight: viewportBounds.viewportHeight
        });
        return {
          position: 'fixed',
          left: `${rect.left}px`,
          bottom: `${rect.bottom}px`,
          width: `${rect.width}px`,
          ...(rect.height !== undefined ? { height: `${rect.height}px` } : {}),
          maxHeight: `${rect.maxHeight}px`,
          zIndex: 85
        };
      }
      return {
        position: 'fixed',
        left: '-9999px',
        bottom: '0px',
        width: `${widthState.width}px`,
        ...(heightState.height !== undefined ? { height: `${heightState.height}px` } : {}),
        maxHeight: `${heightState.maxHeight}px`,
        zIndex: 85
      };
    }

    return {
      width: `${widthState.width}px`,
      maxWidth: 'calc(100vw - 1.5rem)',
      ...(heightState.height !== undefined ? { height: `${heightState.height}px` } : {}),
      maxHeight: `${heightState.maxHeight}px`
    };
  })();

  const shellClassName = embedded
    ? `ui-popover fixed z-[85] flex flex-col${draggingHandle ? '' : ' transition-[width] duration-150 ease-out'}`
    : `ui-popover absolute bottom-[calc(100%+8px)] left-0 z-40 flex flex-col${draggingHandle ? '' : ' transition-[width] duration-150 ease-out'}`;

  return (
    <div
      ref={setShellRefs}
      data-testid="composer-cascade-popover-shell"
      data-placement={popoverPlacement}
      data-popover-align="start"
      data-cascade-variant={variant}
      data-cascade-width={String(widthState.width)}
      data-cascade-height={heightState.height !== undefined ? String(heightState.height) : 'auto'}
      data-cascade-resizing={draggingHandle ?? undefined}
      style={shellStyle}
      className={shellClassName}
    >
      <div className="flex min-h-0 flex-auto flex-col overflow-hidden rounded-xl border border-zinc-200/80 bg-elevated shadow-2">
        <ComposerModelCascadePicker
          {...pickerProps}
          mobileSheet={false}
          focusedModelId={focusedModelId}
          onFocusedModelChange={setFocusedModelId}
          agentColumnWidth={columnWidths.agentWidth}
          reasoningColumnWidth={columnWidths.reasoningWidth}
          columnBounds={{
            agentMin: columnWidths.agentMin,
            agentMax: columnWidths.agentMax,
            reasoningMin: columnWidths.reasoningMin,
            reasoningMax: columnWidths.reasoningMax
          }}
          draggingHandle={draggingHandle}
          onResizeHandlePointerDown={handleResizePointerDown}
          onResizeHandleDoubleClick={handleResizeDoubleClick}
          onResizeHandleKeyDown={handleResizeKeyDown}
        />
      </div>

      {/* 顶部高度拖拽手柄（桌面端，跨顶边框居中分布，零遮挡内部按钮） */}
      <HoverTooltip
        content={L('拖拽调整高度，双击恢复默认', 'Drag to resize height · Double-click to reset')}
        side="top"
        hoverOnly
      >
        <div
          role="separator"
          tabIndex={0}
          aria-orientation="horizontal"
          aria-label={L('拖拽调整面板高度，双击恢复默认', 'Drag to resize panel height, double-click to reset')}
          aria-valuemin={heightState.minHeight}
          aria-valuemax={heightState.effectiveMaxHeight}
          aria-valuenow={heightState.height ?? heightState.maxHeight}
          data-testid="cascade-resize-top"
          data-resizing={draggingHandle === 'top' ? 'true' : undefined}
          onPointerDown={event => handleResizePointerDown('top', event)}
          onDoubleClick={() => handleResizeDoubleClick('top')}
          onKeyDown={event => handleResizeKeyDown('top', event)}
          className="group/resize-top absolute inset-x-3 -top-1 z-30 hidden h-2.5 cursor-row-resize touch-none select-none items-center justify-center focus-visible:outline-none sm:flex"
        >
          <span
            aria-hidden="true"
            className={`h-[2px] w-full rounded-full transition-colors ${
              draggingHandle === 'top'
                ? 'bg-accent/70'
                : 'bg-transparent group-hover/resize-top:bg-accent/45 group-focus-visible/resize-top:bg-accent/60'
            }`}
          />
        </div>
      </HoverTooltip>

      {/* 右侧宽度拖拽手柄（桌面端，跨右边框居中分布，零冲突滚动条） */}
      <HoverTooltip
        content={L('拖拽调整宽度，双击恢复默认', 'Drag to resize width · Double-click to reset')}
        side="right"
        hoverOnly
      >
        <div
          role="separator"
          tabIndex={0}
          aria-orientation="vertical"
          aria-label={L('拖拽调整面板宽度，双击恢复默认', 'Drag to resize panel width, double-click to reset')}
          aria-valuemin={widthState.minWidth}
          aria-valuemax={widthState.maxWidth}
          aria-valuenow={widthState.width}
          data-testid="cascade-resize-right"
          data-resizing={draggingHandle === 'right' ? 'true' : undefined}
          onPointerDown={event => handleResizePointerDown('right', event)}
          onDoubleClick={() => handleResizeDoubleClick('right')}
          onKeyDown={event => handleResizeKeyDown('right', event)}
          className="group/resize-right absolute inset-y-3 -right-1 z-30 hidden w-2.5 cursor-col-resize touch-none select-none items-center justify-center focus-visible:outline-none sm:flex"
        >
          <span
            aria-hidden="true"
            className={`pointer-events-none absolute inset-y-0 left-1/2 w-[2px] -translate-x-1/2 rounded-full transition-colors ${
              draggingHandle === 'right'
                ? 'bg-accent/70'
                : 'bg-transparent group-hover/resize-right:bg-accent/45 group-focus-visible/resize-right:bg-accent/60'
            }`}
          />
          <span
            aria-hidden="true"
            className={`pointer-events-none h-7 w-[2.5px] rounded-full transition-colors ${
              draggingHandle === 'right'
                ? 'bg-accent'
                : 'bg-zinc-300/80 group-hover/resize-right:bg-accent/75 group-focus-visible/resize-right:bg-accent/80'
            }`}
          />
        </div>
      </HoverTooltip>

      {/* 右上角双向拖拽手柄（桌面端，顺贴圆角弧线，双击恢复默认宽高与列宽） */}
      <HoverTooltip
        content={L('拖拽调节宽高，双击恢复默认', 'Drag to resize · Double-click to reset')}
        side="top"
        hoverOnly
      >
        <div
          role="separator"
          tabIndex={0}
          aria-label={L('拖拽调整面板宽高，双击恢复默认尺寸', 'Drag to resize panel width and height, double-click to reset')}
          data-testid="cascade-resize-corner"
          data-resizing={draggingHandle === 'corner' ? 'true' : undefined}
          onPointerDown={event => handleResizePointerDown('corner', event)}
          onDoubleClick={() => handleResizeDoubleClick('corner')}
          onKeyDown={event => handleResizeKeyDown('corner', event)}
          className="group/resize-corner absolute right-0 top-0 z-30 hidden h-4 w-4 cursor-nesw-resize touch-none select-none items-start justify-end p-[3px] focus-visible:outline-none sm:flex"
        >
          <svg
            aria-hidden="true"
            width="10"
            height="10"
            viewBox="0 0 10 10"
            fill="none"
            className={`pointer-events-none transition-colors ${
              draggingHandle === 'corner'
                ? 'text-accent'
                : 'text-zinc-300/90 group-hover/resize-corner:text-accent/80 group-focus-visible/resize-corner:text-accent'
            }`}
          >
            <path
              d="M2.25 1.5H4.5C6.70914 1.5 8.5 3.29086 8.5 5.5V7.75"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
            />
          </svg>
        </div>
      </HoverTooltip>
    </div>
  );
}
