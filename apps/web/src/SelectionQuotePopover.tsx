import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { ImageDown, Languages, MessageSquarePlus } from 'lucide-react';
import {
  computeSelectionPopoverPosition,
  resolveTimelineSelection,
  type SelectionPopoverPosition,
  type SelectionRect,
  type SelectionSourceKind,
  type TimelineSelectionTarget
} from './selection-quote';
import { captureSelectionAnchor } from './inline-annotations';
import type { QuoteAnchor } from './multi-quote';
import {
  extractSelectionMarkdown,
  type SelectionExportPayload
} from './selection-image-export';
import { useBi } from './i18n';
import { CONTEXT_MENU_OPEN_EVENT } from './context-menu/ContextMenuProvider';
import { useActiveShellMode } from './mobile/shell-mode';

function estimatePopoverSize(actionCount: number, isPhoneShell: boolean): { width: number; height: number } {
  const height = isPhoneShell ? 46 : 36;
  if (actionCount >= 3) return { width: isPhoneShell ? 286 : 268, height };
  if (actionCount === 2) return { width: isPhoneShell ? 210 : 196, height };
  return { width: isPhoneShell ? 112 : 96, height };
}

/**
 * 时间线划词浮动操作条：
 * - 助手正文（`[data-assistant-output]`）选中文本时，按能力展示「原地批注」「翻译」「导出为图片」；
 * - 模型思维链（`[data-thinking-output]`，含 `max-h-80 overflow-y-auto` 容器内）与用户消息气泡选中文本时，展示轻量「翻译」按钮；
 * - 点击外部、选区清空、按 Esc、打开右键菜单或内外滚动容器滚动时立即收起，不干扰原生复制与右键菜单。
 */
export function SelectionQuotePopover({
  containerRef,
  enabled = true,
  suppressed = false,
  canQuote = true,
  quoteCount = 0,
  onQuote,
  onTranslate,
  onExportImage
}: {
  containerRef: RefObject<HTMLElement | null>;
  enabled?: boolean;
  /** 翻译结果浮层等强焦点弹层打开期间暂停弹出划词条，避免点击弹层内按钮误把划词条重新顶出。 */
  suppressed?: boolean;
  canQuote?: boolean;
  /** 已累加的引用段数：> 0 时按钮提示「添加批注 · #N」，强化累加不覆盖与原地批注心智。 */
  quoteCount?: number;
  onQuote(text: string, anchor?: QuoteAnchor): void;
  onTranslate?(payload: { text: string; rect: SelectionRect; sourceKind: SelectionSourceKind }): void;
  onExportImage?(payload: SelectionExportPayload): void;
}) {
  const L = useBi();
  const isPhoneShell = useActiveShellMode() === 'phone';
  const hasAnyAction = canQuote || Boolean(onTranslate) || Boolean(onExportImage);
  const active = enabled && !suppressed && hasAnyAction;
  const [target, setTarget] = useState<TimelineSelectionTarget | null>(null);
  const [position, setPosition] = useState<SelectionPopoverPosition | null>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const pointerDownRef = useRef(false);
  const rafRef = useRef<number | undefined>(undefined);

  const dismiss = useCallback(() => {
    setTarget(null);
    setPosition(null);
  }, []);

  const syncFromSelection = useCallback(() => {
    if (!active) {
      dismiss();
      return;
    }
    const next = resolveTimelineSelection(window.getSelection(), containerRef.current);
    if (!next) {
      dismiss();
      return;
    }
    const canShowAny = (canQuote && next.canQuote)
      || (Boolean(onTranslate) && next.canTranslate)
      || (Boolean(onExportImage) && next.canExportImage);
    if (!canShowAny) {
      dismiss();
      return;
    }
    setTarget(next);
  }, [active, canQuote, containerRef, dismiss, onExportImage, onTranslate]);

  const scheduleSync = useCallback(() => {
    if (rafRef.current !== undefined) window.cancelAnimationFrame(rafRef.current);
    rafRef.current = window.requestAnimationFrame(() => {
      rafRef.current = undefined;
      syncFromSelection();
    });
  }, [syncFromSelection]);

  useEffect(() => {
    if (!active) dismiss();
  }, [active, dismiss]);

  useEffect(() => {
    if (!active) return;

    const isInsideFloatingPopover = (node: EventTarget | null) => {
      if (!(node instanceof Node)) return false;
      if (popoverRef.current?.contains(node)) return true;
      const el = node instanceof Element ? node : node.parentElement;
      return Boolean(el?.closest('[data-selection-translate-popover]'));
    };

    const onPointerDown = (event: PointerEvent) => {
      if (isInsideFloatingPopover(event.target)) return;
      // 鼠标左键开始拖拽选词期间暂不闪烁弹出，等松手后统一计算。
      if (event.pointerType === 'mouse' && event.button === 0) {
        pointerDownRef.current = true;
      }
      dismiss();
    };

    const onPointerUp = (event: PointerEvent) => {
      if (isInsideFloatingPopover(event.target)) return;
      pointerDownRef.current = false;
      // 右键松开交给原生上下文菜单，不弹划词浮层遮挡。
      if (event.pointerType === 'mouse' && event.button === 2) return;
      scheduleSync();
    };

    const onSelectionChange = () => {
      const selection = window.getSelection();
      if (!selection || selection.isCollapsed) {
        dismiss();
        return;
      }
      // 鼠标拖拽中不频繁重算；触摸屏调整选区手柄或键盘 Shift+方向键扩选时跟进。
      if (!pointerDownRef.current) scheduleSync();
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') dismiss();
    };

    const onKeyUp = (event: KeyboardEvent) => {
      if (event.shiftKey || event.key === 'Shift') scheduleSync();
    };

    const onWindowResize = () => dismiss();
    const onContextMenuOpen = () => dismiss();

    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('pointerup', onPointerUp, true);
    document.addEventListener('selectionchange', onSelectionChange);
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('keyup', onKeyUp);
    window.addEventListener('resize', onWindowResize);
    window.addEventListener(CONTEXT_MENU_OPEN_EVENT, onContextMenuOpen);

    return () => {
      if (rafRef.current !== undefined) window.cancelAnimationFrame(rafRef.current);
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('pointerup', onPointerUp, true);
      document.removeEventListener('selectionchange', onSelectionChange);
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('resize', onWindowResize);
      window.removeEventListener(CONTEXT_MENU_OPEN_EVENT, onContextMenuOpen);
    };
  }, [active, dismiss, scheduleSync]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container || !active) return;
    const onScroll = () => dismiss();
    // 使用 capture 阶段：思维链内部 max-h-80 overflow-y-auto 滚动时不冒泡，捕获阶段可同步收起浮条。
    container.addEventListener('scroll', onScroll, { passive: true, capture: true });
    return () => container.removeEventListener('scroll', onScroll, true);
  }, [active, containerRef, dismiss]);

  const showQuote = Boolean(target && canQuote && target.canQuote);
  const showTranslate = Boolean(target && onTranslate && target.canTranslate);
  const showExportImage = Boolean(target && onExportImage && target.canExportImage);
  const actionCount = (showQuote ? 1 : 0) + (showTranslate ? 1 : 0) + (showExportImage ? 1 : 0);
  const estimatedPopoverSize = estimatePopoverSize(actionCount, isPhoneShell);

  useLayoutEffect(() => {
    if (!target || actionCount === 0) {
      setPosition(null);
      return;
    }
    const popoverRect = popoverRef.current?.getBoundingClientRect();
    const popoverSize = popoverRect && popoverRect.width > 0 && popoverRect.height > 0
      ? { width: popoverRect.width, height: popoverRect.height }
      : estimatedPopoverSize;
    const containerRect = containerRef.current?.getBoundingClientRect();
    setPosition(
      computeSelectionPopoverPosition({
        selectionRect: target.rect,
        popoverSize,
        viewport: { width: window.innerWidth, height: window.innerHeight },
        preferPlacement: isPhoneShell ? 'bottom' : 'top',
        gap: isPhoneShell ? 14 : 8,
        bounds: containerRect
          ? {
              top: containerRect.top,
              bottom: containerRect.bottom,
              left: containerRect.left,
              right: containerRect.right
            }
          : undefined
      })
    );
  }, [actionCount, containerRef, estimatedPopoverSize.height, estimatedPopoverSize.width, isPhoneShell, target]);

  if (!target || actionCount === 0 || typeof document === 'undefined') return null;

  const fallback = computeSelectionPopoverPosition({
    selectionRect: target.rect,
    popoverSize: estimatedPopoverSize,
    viewport: { width: window.innerWidth, height: window.innerHeight },
    preferPlacement: isPhoneShell ? 'bottom' : 'top',
    gap: isPhoneShell ? 14 : 8
  });
  const coords = position ?? fallback;
  const buttonPaddingClass = isPhoneShell
    ? (actionCount >= 3 ? 'h-9 px-2.5 text-caption' : 'h-10 px-3.5 text-body')
    : 'h-7 px-2.5 text-caption';

  return createPortal(
    <div
      ref={popoverRef}
      role="toolbar"
      aria-label={L("选中文本操作", "Selection actions")}
      data-testid="selection-quote-popover"
      data-source-kind={target.sourceKind}
      data-placement={coords.placement}
      style={{ left: `${coords.left}px`, top: `${coords.top}px` }}
      className="ui-popover fixed z-50 flex max-w-[calc(100vw-24px)] items-center gap-0.5 rounded-full border border-zinc-200/90 bg-elevated/95 p-1 shadow-2 backdrop-blur-sm"
    >
      {showQuote && (
        <button
          type="button"
          data-testid="selection-quote-button"
          onMouseDown={event => event.preventDefault()}
          onClick={() => {
            const quoted = target.text;
            const anchor = captureSelectionAnchor(window.getSelection(), containerRef.current);
            dismiss();
            window.getSelection()?.removeAllRanges();
            onQuote(quoted, anchor);
          }}
          className={`flex items-center gap-1.5 whitespace-nowrap rounded-full font-medium text-zinc-700 transition-colors hover:bg-zinc-100 hover:text-zinc-900 active:scale-[0.98] ${buttonPaddingClass}`}
        >
          <MessageSquarePlus size={13} className="shrink-0 text-amber-600" />
          <span>{quoteCount > 0 ? L(`添加批注 · #${quoteCount + 1}`, `Annotate · #${quoteCount + 1}`) : L("原地批注", "Annotate")}</span>
        </button>
      )}
      {showQuote && showTranslate && (
        <span aria-hidden="true" className="h-3.5 w-px shrink-0 bg-zinc-200/90" />
      )}
      {showTranslate && onTranslate && (
        <button
          type="button"
          data-testid="selection-translate-button"
          onMouseDown={event => event.preventDefault()}
          onClick={() => {
            const payload = {
              text: target.text,
              rect: target.rect,
              sourceKind: target.sourceKind
            };
            dismiss();
            onTranslate(payload);
          }}
          className={`flex items-center gap-1.5 whitespace-nowrap rounded-full font-medium text-zinc-700 transition-colors hover:bg-zinc-100 hover:text-zinc-900 active:scale-[0.98] ${buttonPaddingClass}`}
        >
          <Languages size={13} className="shrink-0 text-info" />
          <span>{L("翻译", "Translate")}</span>
        </button>
      )}
      {(showQuote || showTranslate) && showExportImage && (
        <span aria-hidden="true" className="h-3.5 w-px shrink-0 bg-zinc-200/90" />
      )}
      {showExportImage && onExportImage && (
        <button
          type="button"
          data-testid="selection-export-image-button"
          onMouseDown={event => event.preventDefault()}
          onClick={() => {
            const payload = extractSelectionMarkdown(window.getSelection(), target.text);
            dismiss();
            window.getSelection()?.removeAllRanges();
            if (payload.plainText) onExportImage(payload);
          }}
          className={`flex items-center gap-1.5 whitespace-nowrap rounded-full font-medium text-zinc-700 transition-colors hover:bg-zinc-100 hover:text-zinc-900 active:scale-[0.98] ${buttonPaddingClass}`}
        >
          <ImageDown size={13} className="shrink-0 text-zinc-500" />
          <span>{isPhoneShell && actionCount >= 3 ? L("导出图片", "Export") : L("导出为图片", "Export as Image")}</span>
        </button>
      )}
    </div>,
    document.body
  );
}
