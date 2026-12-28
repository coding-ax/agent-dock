export type CascadeLayoutVariant = '3-col' | '2-col-agent' | '2-col-reasoning' | '1-col';

export type CascadeResizeHandleKind = 'right' | 'top' | 'corner' | 'agent-col' | 'reasoning-col';

export interface CascadePickerPersistedSize {
  widths?: Partial<Record<CascadeLayoutVariant, number>>;
  height?: number;
  agentWidth?: number;
  reasoningWidth?: number;
}

export interface CascadeWidthBounds {
  defaultWidth: number;
  minWidth: number;
  maxWidth: number;
}

export interface CascadeViewportBounds {
  availableMaxWidth?: number;
  availableMaxHeight?: number;
  anchorLeft?: number;
  anchorTop?: number;
  anchorWidth?: number;
  viewportWidth?: number;
  viewportHeight?: number;
}

export interface CascadeStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export const CASCADE_PICKER_SIZE_STORAGE_KEY = 'agentdock:composer-cascade-size';

export const CASCADE_VARIANT_WIDTH_BOUNDS: Readonly<Record<CascadeLayoutVariant, CascadeWidthBounds>> = {
  '3-col': { defaultWidth: 720, minWidth: 540, maxWidth: 980 },
  '2-col-agent': { defaultWidth: 580, minWidth: 420, maxWidth: 860 },
  '2-col-reasoning': { defaultWidth: 560, minWidth: 400, maxWidth: 840 },
  '1-col': { defaultWidth: 400, minWidth: 280, maxWidth: 720 }
};

export const CASCADE_DEFAULT_MAX_HEIGHT = 380;
export const CASCADE_MIN_HEIGHT = 240;
export const CASCADE_MAX_HEIGHT = 680;

export const CASCADE_AGENT_DEFAULT_WIDTH = 224;
export const CASCADE_AGENT_MIN_WIDTH = 156;
export const CASCADE_AGENT_MAX_WIDTH = 360;

export const CASCADE_REASONING_DEFAULT_WIDTH = 188;
export const CASCADE_REASONING_MIN_WIDTH = 144;
export const CASCADE_REASONING_MAX_WIDTH = 300;

export const CASCADE_MODEL_MIN_WIDTH = 220;

const MIN_VIEWPORT_FLOOR_WIDTH = 260;
const MIN_VIEWPORT_FLOOR_HEIGHT = 180;
const KEYBOARD_RESIZE_STEP_PX = 20;
const VALID_VARIANTS: readonly CascadeLayoutVariant[] = ['3-col', '2-col-agent', '2-col-reasoning', '1-col'];

export function resolveCascadeLayoutVariant(input: {
  hasAgentLevel: boolean;
  hasReasoningLevel: boolean;
}): CascadeLayoutVariant {
  if (input.hasAgentLevel && input.hasReasoningLevel) return '3-col';
  if (input.hasAgentLevel) return '2-col-agent';
  if (input.hasReasoningLevel) return '2-col-reasoning';
  return '1-col';
}

export function getCascadeResizeCursor(handle: CascadeResizeHandleKind): 'col-resize' | 'row-resize' | 'nesw-resize' {
  if (handle === 'top') return 'row-resize';
  if (handle === 'corner') return 'nesw-resize';
  return 'col-resize';
}

function isFinitePositive(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

export function clampCascadeWidth(
  variant: CascadeLayoutVariant,
  preferredWidth: number | undefined,
  availableMaxWidth?: number
): { width: number; minWidth: number; maxWidth: number } {
  const bounds = CASCADE_VARIANT_WIDTH_BOUNDS[variant];
  const hasViewportCap = isFinitePositive(availableMaxWidth);
  const maxWidth = hasViewportCap
    ? Math.max(MIN_VIEWPORT_FLOOR_WIDTH, Math.min(bounds.maxWidth, Math.floor(availableMaxWidth)))
    : bounds.maxWidth;
  const minWidth = Math.min(bounds.minWidth, maxWidth);
  const raw = isFinitePositive(preferredWidth) ? Math.round(preferredWidth) : bounds.defaultWidth;
  const width = Math.min(maxWidth, Math.max(minWidth, raw));
  return { width, minWidth, maxWidth };
}

export function clampCascadeHeight(
  preferredHeight: number | undefined,
  availableMaxHeight?: number
): { height: number | undefined; maxHeight: number; minHeight: number; effectiveMaxHeight: number } {
  const hasViewportCap = isFinitePositive(availableMaxHeight);
  const effectiveMaxHeight = hasViewportCap
    ? Math.max(MIN_VIEWPORT_FLOOR_HEIGHT, Math.min(CASCADE_MAX_HEIGHT, Math.floor(availableMaxHeight)))
    : CASCADE_MAX_HEIGHT;
  const minHeight = Math.min(CASCADE_MIN_HEIGHT, effectiveMaxHeight);
  if (!isFinitePositive(preferredHeight)) {
    return {
      height: undefined,
      maxHeight: Math.min(CASCADE_DEFAULT_MAX_HEIGHT, effectiveMaxHeight),
      minHeight,
      effectiveMaxHeight
    };
  }
  const height = Math.min(effectiveMaxHeight, Math.max(minHeight, Math.round(preferredHeight)));
  return {
    height,
    maxHeight: effectiveMaxHeight,
    minHeight,
    effectiveMaxHeight
  };
}

export interface ResolvedCascadeColumns {
  agentWidth: number;
  reasoningWidth: number;
  agentMin: number;
  agentMax: number;
  reasoningMin: number;
  reasoningMax: number;
}

export function resolveCascadeColumnWidths(input: {
  totalWidth: number;
  hasAgentLevel: boolean;
  hasReasoningLevel: boolean;
  preferredAgentWidth?: number;
  preferredReasoningWidth?: number;
}): ResolvedCascadeColumns {
  const totalWidth = isFinitePositive(input.totalWidth) ? Math.round(input.totalWidth) : CASCADE_VARIANT_WIDTH_BOUNDS['3-col'].defaultWidth;

  let agentWidth = isFinitePositive(input.preferredAgentWidth)
    ? Math.min(CASCADE_AGENT_MAX_WIDTH, Math.max(CASCADE_AGENT_MIN_WIDTH, Math.round(input.preferredAgentWidth)))
    : CASCADE_AGENT_DEFAULT_WIDTH;

  let reasoningWidth = isFinitePositive(input.preferredReasoningWidth)
    ? Math.min(CASCADE_REASONING_MAX_WIDTH, Math.max(CASCADE_REASONING_MIN_WIDTH, Math.round(input.preferredReasoningWidth)))
    : CASCADE_REASONING_DEFAULT_WIDTH;

  if (input.hasAgentLevel && input.hasReasoningLevel) {
    const reservedModel = CASCADE_MODEL_MIN_WIDTH;
    const maxCombinedSides = Math.max(200, totalWidth - reservedModel);
    if (agentWidth + reasoningWidth > maxCombinedSides) {
      const excess = agentWidth + reasoningWidth - maxCombinedSides;
      const agentSlack = Math.max(0, agentWidth - CASCADE_AGENT_MIN_WIDTH);
      const reasoningSlack = Math.max(0, reasoningWidth - CASCADE_REASONING_MIN_WIDTH);
      const totalSlack = agentSlack + reasoningSlack;
      if (totalSlack >= excess && totalSlack > 0) {
        const agentTrim = Math.round((excess * agentSlack) / totalSlack);
        const reasoningTrim = excess - agentTrim;
        agentWidth = Math.max(CASCADE_AGENT_MIN_WIDTH, agentWidth - agentTrim);
        reasoningWidth = Math.max(CASCADE_REASONING_MIN_WIDTH, reasoningWidth - reasoningTrim);
      } else {
        agentWidth = CASCADE_AGENT_MIN_WIDTH;
        reasoningWidth = CASCADE_REASONING_MIN_WIDTH;
        const minSum = agentWidth + reasoningWidth;
        if (minSum > maxCombinedSides) {
          const scale = maxCombinedSides / minSum;
          agentWidth = Math.max(104, Math.floor(agentWidth * scale));
          reasoningWidth = Math.max(96, Math.floor(maxCombinedSides - agentWidth));
        }
      }
    }
    const agentMax = Math.max(
      Math.min(CASCADE_AGENT_MIN_WIDTH, agentWidth),
      Math.min(CASCADE_AGENT_MAX_WIDTH, Math.floor(totalWidth - reasoningWidth - reservedModel))
    );
    const reasoningMax = Math.max(
      Math.min(CASCADE_REASONING_MIN_WIDTH, reasoningWidth),
      Math.min(CASCADE_REASONING_MAX_WIDTH, Math.floor(totalWidth - agentWidth - reservedModel))
    );
    return {
      agentWidth,
      reasoningWidth,
      agentMin: Math.min(CASCADE_AGENT_MIN_WIDTH, agentMax),
      agentMax,
      reasoningMin: Math.min(CASCADE_REASONING_MIN_WIDTH, reasoningMax),
      reasoningMax
    };
  }

  if (input.hasAgentLevel) {
    const agentMax = Math.max(
      110,
      Math.min(CASCADE_AGENT_MAX_WIDTH, Math.floor(totalWidth - CASCADE_MODEL_MIN_WIDTH))
    );
    const agentMin = Math.min(CASCADE_AGENT_MIN_WIDTH, agentMax);
    agentWidth = Math.min(agentMax, Math.max(agentMin, agentWidth));
    return {
      agentWidth,
      reasoningWidth,
      agentMin,
      agentMax,
      reasoningMin: CASCADE_REASONING_MIN_WIDTH,
      reasoningMax: CASCADE_REASONING_MAX_WIDTH
    };
  }

  if (input.hasReasoningLevel) {
    const reasoningMax = Math.max(
      104,
      Math.min(CASCADE_REASONING_MAX_WIDTH, Math.floor(totalWidth - CASCADE_MODEL_MIN_WIDTH))
    );
    const reasoningMin = Math.min(CASCADE_REASONING_MIN_WIDTH, reasoningMax);
    reasoningWidth = Math.min(reasoningMax, Math.max(reasoningMin, reasoningWidth));
    return {
      agentWidth,
      reasoningWidth,
      agentMin: CASCADE_AGENT_MIN_WIDTH,
      agentMax: CASCADE_AGENT_MAX_WIDTH,
      reasoningMin,
      reasoningMax
    };
  }

  return {
    agentWidth,
    reasoningWidth,
    agentMin: CASCADE_AGENT_MIN_WIDTH,
    agentMax: CASCADE_AGENT_MAX_WIDTH,
    reasoningMin: CASCADE_REASONING_MIN_WIDTH,
    reasoningMax: CASCADE_REASONING_MAX_WIDTH
  };
}

function getDefaultStorage(): CascadeStorageLike | undefined {
  try {
    if (typeof window !== 'undefined' && window.localStorage) return window.localStorage;
    if (typeof localStorage !== 'undefined') return localStorage;
  } catch {
    return undefined;
  }
  return undefined;
}

export function sanitizeCascadePickerSize(raw: unknown): CascadePickerPersistedSize {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const record = raw as Record<string, unknown>;
  const result: CascadePickerPersistedSize = {};

  if (record.widths && typeof record.widths === 'object' && !Array.isArray(record.widths)) {
    const widthsRecord = record.widths as Record<string, unknown>;
    const cleanWidths: Partial<Record<CascadeLayoutVariant, number>> = {};
    for (const variant of VALID_VARIANTS) {
      const value = widthsRecord[variant];
      if (isFinitePositive(value)) {
        const bounds = CASCADE_VARIANT_WIDTH_BOUNDS[variant];
        cleanWidths[variant] = Math.min(bounds.maxWidth, Math.max(bounds.minWidth, Math.round(value)));
      }
    }
    if (Object.keys(cleanWidths).length > 0) {
      result.widths = cleanWidths;
    }
  }

  if (isFinitePositive(record.height)) {
    result.height = Math.min(CASCADE_MAX_HEIGHT, Math.max(CASCADE_MIN_HEIGHT, Math.round(record.height)));
  }

  if (isFinitePositive(record.agentWidth)) {
    result.agentWidth = Math.min(CASCADE_AGENT_MAX_WIDTH, Math.max(CASCADE_AGENT_MIN_WIDTH, Math.round(record.agentWidth)));
  }

  if (isFinitePositive(record.reasoningWidth)) {
    result.reasoningWidth = Math.min(CASCADE_REASONING_MAX_WIDTH, Math.max(CASCADE_REASONING_MIN_WIDTH, Math.round(record.reasoningWidth)));
  }

  return result;
}

export function readCascadePickerSize(storage: CascadeStorageLike | undefined = getDefaultStorage()): CascadePickerPersistedSize {
  if (!storage) return {};
  try {
    const raw = storage.getItem(CASCADE_PICKER_SIZE_STORAGE_KEY);
    if (!raw) return {};
    return sanitizeCascadePickerSize(JSON.parse(raw));
  } catch {
    return {};
  }
}

export function writeCascadePickerSize(
  size: CascadePickerPersistedSize,
  storage: CascadeStorageLike | undefined = getDefaultStorage()
): void {
  if (!storage) return;
  const clean = sanitizeCascadePickerSize(size);
  try {
    if (Object.keys(clean).length === 0) {
      storage.removeItem(CASCADE_PICKER_SIZE_STORAGE_KEY);
    } else {
      storage.setItem(CASCADE_PICKER_SIZE_STORAGE_KEY, JSON.stringify(clean));
    }
  } catch {
    // 忽略无痕模式或存储配额异常，保障拖拽交互零中断
  }
}

export function resetCascadeHandleSize(
  current: CascadePickerPersistedSize,
  handle: CascadeResizeHandleKind,
  variant: CascadeLayoutVariant
): CascadePickerPersistedSize {
  const nextWidths = current.widths ? { ...current.widths } : {};
  if (handle === 'right') {
    delete nextWidths[variant];
    return sanitizeCascadePickerSize({
      ...current,
      widths: Object.keys(nextWidths).length > 0 ? nextWidths : undefined
    });
  }
  if (handle === 'top') {
    return sanitizeCascadePickerSize({
      ...current,
      height: undefined
    });
  }
  if (handle === 'agent-col') {
    return sanitizeCascadePickerSize({
      ...current,
      agentWidth: undefined
    });
  }
  if (handle === 'reasoning-col') {
    return sanitizeCascadePickerSize({
      ...current,
      reasoningWidth: undefined
    });
  }
  // corner：恢复当前视图宽度、高度与各列默认尺寸
  delete nextWidths[variant];
  return sanitizeCascadePickerSize({
    ...current,
    widths: Object.keys(nextWidths).length > 0 ? nextWidths : undefined,
    height: undefined,
    agentWidth: undefined,
    reasoningWidth: undefined
  });
}

export function computeCascadeDragUpdate(input: {
  current: CascadePickerPersistedSize;
  handle: CascadeResizeHandleKind;
  variant: CascadeLayoutVariant;
  dx: number;
  dy: number;
  startWidth: number;
  startHeight: number;
  startAgentWidth: number;
  startReasoningWidth: number;
  hasAgentLevel: boolean;
  hasReasoningLevel: boolean;
  availableMaxWidth?: number;
  availableMaxHeight?: number;
}): CascadePickerPersistedSize {
  const {
    current,
    handle,
    variant,
    dx,
    dy,
    startWidth,
    startHeight,
    startAgentWidth,
    startReasoningWidth,
    hasAgentLevel,
    hasReasoningLevel,
    availableMaxWidth,
    availableMaxHeight
  } = input;

  if (handle === 'right') {
    const nextWidth = clampCascadeWidth(variant, startWidth + dx, availableMaxWidth).width;
    return {
      ...current,
      widths: { ...current.widths, [variant]: nextWidth }
    };
  }

  if (handle === 'top') {
    const nextHeight = clampCascadeHeight(startHeight - dy, availableMaxHeight).height;
    return {
      ...current,
      height: nextHeight
    };
  }

  if (handle === 'corner') {
    const nextWidth = clampCascadeWidth(variant, startWidth + dx, availableMaxWidth).width;
    const nextHeight = clampCascadeHeight(startHeight - dy, availableMaxHeight).height;
    return {
      ...current,
      widths: { ...current.widths, [variant]: nextWidth },
      height: nextHeight
    };
  }

  if (handle === 'agent-col') {
    const cols = resolveCascadeColumnWidths({
      totalWidth: startWidth,
      hasAgentLevel,
      hasReasoningLevel,
      preferredAgentWidth: startAgentWidth,
      preferredReasoningWidth: startReasoningWidth
    });
    const nextAgent = Math.min(cols.agentMax, Math.max(cols.agentMin, Math.round(startAgentWidth + dx)));
    return {
      ...current,
      agentWidth: nextAgent
    };
  }

  const cols = resolveCascadeColumnWidths({
    totalWidth: startWidth,
    hasAgentLevel,
    hasReasoningLevel,
    preferredAgentWidth: startAgentWidth,
    preferredReasoningWidth: startReasoningWidth
  });
  const nextReasoning = Math.min(cols.reasoningMax, Math.max(cols.reasoningMin, Math.round(startReasoningWidth - dx)));
  return {
    ...current,
    reasoningWidth: nextReasoning
  };
}

export function computeCascadeKeyNudge(input: {
  key: string;
  current: CascadePickerPersistedSize;
  handle: CascadeResizeHandleKind;
  variant: CascadeLayoutVariant;
  currentWidth: number;
  currentHeight: number;
  currentAgentWidth: number;
  currentReasoningWidth: number;
  hasAgentLevel: boolean;
  hasReasoningLevel: boolean;
  availableMaxWidth?: number;
  availableMaxHeight?: number;
}): CascadePickerPersistedSize | null {
  const { key, handle } = input;
  if (key === 'Home' || key === '0') {
    return resetCascadeHandleSize(input.current, handle, input.variant);
  }
  let dx = 0;
  let dy = 0;
  if (handle === 'right' || handle === 'agent-col' || handle === 'reasoning-col' || handle === 'corner') {
    if (key === 'ArrowRight') dx = KEYBOARD_RESIZE_STEP_PX;
    else if (key === 'ArrowLeft') dx = -KEYBOARD_RESIZE_STEP_PX;
  }
  if (handle === 'top' || handle === 'corner') {
    if (key === 'ArrowUp') dy = -KEYBOARD_RESIZE_STEP_PX;
    else if (key === 'ArrowDown') dy = KEYBOARD_RESIZE_STEP_PX;
  }
  if (dx === 0 && dy === 0) return null;
  return computeCascadeDragUpdate({
    current: input.current,
    handle,
    variant: input.variant,
    dx,
    dy,
    startWidth: input.currentWidth,
    startHeight: input.currentHeight,
    startAgentWidth: input.currentAgentWidth,
    startReasoningWidth: input.currentReasoningWidth,
    hasAgentLevel: input.hasAgentLevel,
    hasReasoningLevel: input.hasReasoningLevel,
    availableMaxWidth: input.availableMaxWidth,
    availableMaxHeight: input.availableMaxHeight
  });
}

export function resolveEmbeddedCascadePopoverRect(input: {
  anchorLeft: number;
  anchorTop: number;
  desiredWidth: number;
  desiredHeight?: number;
  desiredMaxHeight: number;
  viewportWidth: number;
  viewportHeight: number;
}): { left: number; bottom: number; width: number; height?: number; maxHeight: number } {
  const safeViewportW = Math.max(MIN_VIEWPORT_FLOOR_WIDTH + 16, Math.floor(input.viewportWidth));
  const safeViewportH = Math.max(MIN_VIEWPORT_FLOOR_HEIGHT + 32, Math.floor(input.viewportHeight));
  const width = Math.max(MIN_VIEWPORT_FLOOR_WIDTH, Math.min(Math.round(input.desiredWidth), safeViewportW - 16));
  const left = Math.max(8, Math.min(Math.round(input.anchorLeft), safeViewportW - width - 8));
  const bottom = Math.max(12, Math.round(safeViewportH - input.anchorTop + 8));
  const availableTop = Math.max(MIN_VIEWPORT_FLOOR_HEIGHT, Math.floor(input.anchorTop - 16));
  const maxHeight = Math.min(Math.round(input.desiredMaxHeight), availableTop);
  const height = input.desiredHeight !== undefined
    ? Math.min(availableTop, Math.max(Math.min(CASCADE_MIN_HEIGHT, availableTop), Math.round(input.desiredHeight)))
    : undefined;
  return { left, bottom, width, height, maxHeight };
}

export function measureCascadeViewportBounds(
  anchorEl: HTMLElement | null,
  embedded: boolean
): CascadeViewportBounds {
  if (typeof window === 'undefined' || !anchorEl) return {};
  const viewportWidth = window.innerWidth;
  const viewportHeight = window.innerHeight;
  if (!isFinitePositive(viewportWidth) || !isFinitePositive(viewportHeight)) return {};

  const anchorRect = anchorEl.getBoundingClientRect();
  if (anchorRect.width <= 0 && anchorRect.height <= 0) {
    return { viewportWidth, viewportHeight };
  }

  if (embedded) {
    return {
      availableMaxWidth: Math.max(MIN_VIEWPORT_FLOOR_WIDTH, Math.floor(viewportWidth - 16)),
      availableMaxHeight: Math.max(MIN_VIEWPORT_FLOOR_HEIGHT, Math.floor(anchorRect.top - 16)),
      anchorLeft: anchorRect.left,
      anchorTop: anchorRect.top,
      anchorWidth: anchorRect.width,
      viewportWidth,
      viewportHeight
    };
  }

  let boundsRight = viewportWidth - 16;
  let boundsTop = 12;

  let node: HTMLElement | null = anchorEl.parentElement;
  while (node && node !== document.body && node !== document.documentElement) {
    const style = window.getComputedStyle(node);
    const rect = node.getBoundingClientRect();
    if (rect.width > 0) {
      if (style.overflowX === 'hidden' || style.overflowX === 'clip' || style.overflowX === 'auto' || style.overflowX === 'scroll') {
        boundsRight = Math.min(boundsRight, rect.right - 12);
      }
      if (style.overflowY === 'hidden' || style.overflowY === 'clip') {
        boundsTop = Math.max(boundsTop, rect.top + 8);
      }
    }
    node = node.parentElement;
  }

  const availableMaxWidth = Math.max(MIN_VIEWPORT_FLOOR_WIDTH, Math.floor(boundsRight - anchorRect.left));
  const availableMaxHeight = Math.max(MIN_VIEWPORT_FLOOR_HEIGHT, Math.floor(anchorRect.top - 8 - boundsTop));

  return {
    availableMaxWidth,
    availableMaxHeight,
    anchorLeft: anchorRect.left,
    anchorTop: anchorRect.top,
    anchorWidth: anchorRect.width,
    viewportWidth,
    viewportHeight
  };
}

export interface CascadeResizeEventTarget {
  addEventListener(type: string, listener: (event: any) => void): void;
  removeEventListener(type: string, listener: (event: any) => void): void;
}

/**
 * 绑定桌面端级联选择器拖拽的全局指针监听：
 * - 锁定 body 的 userSelect 与对应方向光标，防止拖拽时误选正文或光标闪烁；
 * - 任意 pointerup / pointercancel / window blur 立即结束拖拽并释放指针捕获与监听；
 * - 零像素抖动不触发尺寸写入（保障双击恢复默认时不会先写入中间尺寸）。
 */
export function bindCascadeResizeListeners(input: {
  win: CascadeResizeEventTarget;
  handle: CascadeResizeHandleKind;
  startX: number;
  startY: number;
  onMove(dx: number, dy: number): void;
  onEnd(hasMoved: boolean): void;
  bodyStyle?: { userSelect: string; cursor: string };
}): () => void {
  let active = true;
  let hasMoved = false;
  const { win, handle, startX, startY, onMove, onEnd, bodyStyle } = input;
  const prevUserSelect = bodyStyle?.userSelect;
  const prevCursor = bodyStyle?.cursor;

  if (bodyStyle) {
    bodyStyle.userSelect = 'none';
    bodyStyle.cursor = getCascadeResizeCursor(handle);
  }

  const onPointerMove = (event: { clientX: number; clientY: number }) => {
    if (!active) return;
    const dx = event.clientX - startX;
    const dy = event.clientY - startY;
    if (!hasMoved && Math.abs(dx) < 1 && Math.abs(dy) < 1) return;
    hasMoved = true;
    onMove(dx, dy);
  };

  const finish = () => {
    if (!active) return;
    active = false;
    onEnd(hasMoved);
  };

  win.addEventListener('pointermove', onPointerMove);
  win.addEventListener('pointerup', finish);
  win.addEventListener('pointercancel', finish);
  win.addEventListener('blur', finish);

  return () => {
    active = false;
    win.removeEventListener('pointermove', onPointerMove);
    win.removeEventListener('pointerup', finish);
    win.removeEventListener('pointercancel', finish);
    win.removeEventListener('blur', finish);
    if (bodyStyle) {
      bodyStyle.userSelect = prevUserSelect ?? '';
      bodyStyle.cursor = prevCursor ?? '';
    }
  };
}

