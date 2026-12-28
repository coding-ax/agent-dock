export interface SelectionRect {
  top: number;
  bottom: number;
  left: number;
  right: number;
  width: number;
  height: number;
}

export interface SelectionPopoverPosition {
  left: number;
  top: number;
  placement: 'top' | 'bottom';
}

export interface SelectionQuoteTarget {
  text: string;
  rect: SelectionRect;
}

export type SelectionSourceKind = 'assistant' | 'thinking' | 'user';

export interface TimelineSelectionTarget extends SelectionQuoteTarget {
  sourceKind: SelectionSourceKind;
  canQuote: boolean;
  canExportImage: boolean;
  canTranslate: boolean;
}

/** 选区归属标记：只有挂了此属性的 Agent 正文区域才触发批注/导出图片能力。 */
export const ASSISTANT_OUTPUT_SELECTOR = '[data-assistant-output]';
/** 模型思维链（ThinkingStep / ThinkingMarkdown）选区归属标记。 */
export const THINKING_OUTPUT_SELECTOR = '[data-thinking-output]';
/** 模型思维链内部滚动容器标记（max-h-80 overflow-y-auto），用于精准裁切可见锚点矩形。 */
export const THINKING_SCROLL_SELECTOR = '[data-thinking-scroll]';
/** 用户消息气泡选区归属标记。 */
export const USER_MESSAGE_SELECTOR = '.ui-user-bubble';
/** 不应触发划词工具条的交互元素或浮层自身。 */
const EXCLUDED_SELECTION_SELECTOR = [
  'input',
  'textarea',
  '[contenteditable="true"]',
  '[contenteditable=""]',
  '[data-confirm-card]',
  '[data-ask-card]',
  '[data-selection-translate-popover]',
  '[data-testid="selection-quote-popover"]'
].join(', ');

/**
 * 规范化选中的引用文本：统一换行符、裁剪首尾空白，并压缩连续 3 个及以上换行。
 */
export function normalizeQuotedText(raw: string): string {
  return raw
    .replace(/\r\n?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * 将引用文本格式化为标准 Markdown blockquote。
 * 空行保留为 `>`，避免多段引用被拆成多个不连续的 blockquote 块。
 */
export function formatQuoteBlock(quote: string): string {
  const normalized = normalizeQuotedText(quote);
  if (!normalized) return '';
  return normalized
    .split('\n')
    .map(line => (line.length > 0 ? `> ${line}` : '>'))
    .join('\n');
}

/**
 * 将引用块与用户回复正文组合成发送文本。
 */
export function composeQuotedMessage(quote: string | undefined, message: string): string {
  const quoteBlock = quote ? formatQuoteBlock(quote) : '';
  const body = message.trim();
  if (!quoteBlock) return body;
  if (!body) return quoteBlock;
  return `${quoteBlock}\n\n${body}`;
}

function clamp(value: number, min: number, max: number): number {
  if (max < min) return min;
  return Math.min(Math.max(value, min), max);
}

/**
 * 计算划词浮层在视口中的 fixed 坐标：
 * - 优先放在选区正上方居中；
 * - 若上方空间不足（低于视口安全边距或容器顶边），自动翻转到选区下方；
 * - 左右做视口 clamp，防止超出屏幕边缘。
 */
export function computeSelectionPopoverPosition({
  selectionRect,
  popoverSize,
  viewport,
  bounds,
  preferPlacement = 'top',
  gap = 8,
  margin = 12
}: {
  selectionRect: SelectionRect;
  popoverSize: { width: number; height: number };
  viewport: { width: number; height: number };
  bounds?: Pick<SelectionRect, 'top' | 'bottom' | 'left' | 'right'>;
  /** Touch/mobile prefers `'bottom'` so the popover never collides with iOS's native top callout bubble. */
  preferPlacement?: 'top' | 'bottom';
  gap?: number;
  margin?: number;
}): SelectionPopoverPosition {
  const minLeft = margin;
  const maxLeft = Math.max(minLeft, viewport.width - popoverSize.width - margin);
  const idealLeft = selectionRect.left + selectionRect.width / 2 - popoverSize.width / 2;
  const left = Math.round(clamp(idealLeft, minLeft, maxLeft));

  const minTop = Math.max(margin, bounds ? bounds.top + 4 : 0);
  const maxTop = Math.max(minTop, viewport.height - popoverSize.height - margin);
  const aboveTop = selectionRect.top - popoverSize.height - gap;
  const belowTop = selectionRect.bottom + gap;

  if (preferPlacement === 'bottom') {
    if (belowTop <= maxTop) {
      return { left, top: Math.round(clamp(belowTop, minTop, maxTop)), placement: 'bottom' };
    }
    return { left, top: Math.round(clamp(aboveTop, minTop, maxTop)), placement: 'top' };
  }

  if (aboveTop >= minTop) {
    return { left, top: Math.round(clamp(aboveTop, minTop, maxTop)), placement: 'top' };
  }

  return { left, top: Math.round(clamp(belowTop, minTop, maxTop)), placement: 'bottom' };
}

function elementOf(node: Node | null): Element | null {
  if (!node) return null;
  return node.nodeType === 1 ? (node as Element) : node.parentElement;
}

/**
 * 检查当前浏览器选区是否落在指定时间线容器内的 Agent 输出区域中。
 * 仅当起止点均位于容器内的 `[data-assistant-output]` 中且选中文本非空、矩形可见时返回目标信息。
 */
export function resolveAssistantSelection(
  selection: Selection | null,
  container: HTMLElement | null
): SelectionQuoteTarget | null {
  if (!selection || selection.isCollapsed || selection.rangeCount === 0 || !container) return null;

  const text = normalizeQuotedText(selection.toString());
  if (!text) return null;

  const range = selection.getRangeAt(0);
  const startEl = elementOf(range.startContainer);
  const endEl = elementOf(range.endContainer);
  if (!startEl || !endEl) return null;
  if (!container.contains(startEl) || !container.contains(endEl)) return null;

  const startAssistant = startEl.closest(ASSISTANT_OUTPUT_SELECTOR);
  const endAssistant = endEl.closest(ASSISTANT_OUTPUT_SELECTOR);
  if (!startAssistant || !endAssistant) return null;
  if (!container.contains(startAssistant) || !container.contains(endAssistant)) return null;

  const rect = range.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0) return null;

  const containerRect = container.getBoundingClientRect();
  const visibleVertically = rect.bottom > containerRect.top && rect.top < containerRect.bottom;
  if (!visibleVertically) return null;

  return {
    text,
    rect: {
      top: rect.top,
      bottom: rect.bottom,
      left: rect.left,
      right: rect.right,
      width: rect.width,
      height: rect.height
    }
  };
}

function intersectRects(
  a: Pick<SelectionRect, 'top' | 'bottom' | 'left' | 'right'>,
  b: Pick<SelectionRect, 'top' | 'bottom' | 'left' | 'right'>
): SelectionRect | null {
  const top = Math.max(a.top, b.top);
  const bottom = Math.min(a.bottom, b.bottom);
  if (bottom <= top) return null;
  const left = Math.max(a.left, b.left);
  const right = Math.max(left, Math.min(a.right, b.right));
  return {
    top,
    bottom,
    left,
    right,
    width: Math.max(0, right - left),
    height: bottom - top
  };
}

/**
 * 解析时间线内可交互的文本选区（覆盖助手正文、思维链与用户消息气泡）：
 * - 助手正文（`[data-assistant-output]`）：支持原地批注、划词翻译、导出图片；
 * - 思维链（`[data-thinking-output]`）：支持划词翻译，并与外层 `[data-thinking-scroll]` 滚动视口求交集防锚点漂移；
 * - 用户消息（`.ui-user-bubble`）：支持划词翻译；
 * - 自动排除输入框、交互卡片与浮层自身。
 */
export function resolveTimelineSelection(
  selection: Selection | null,
  container: HTMLElement | null
): TimelineSelectionTarget | null {
  if (!selection || selection.isCollapsed || selection.rangeCount === 0 || !container) return null;

  const text = normalizeQuotedText(selection.toString());
  if (!text) return null;

  const range = selection.getRangeAt(0);
  const startEl = elementOf(range.startContainer);
  const endEl = elementOf(range.endContainer);
  if (!startEl || !endEl) return null;
  if (!container.contains(startEl) || !container.contains(endEl)) return null;
  if (startEl.closest(EXCLUDED_SELECTION_SELECTOR) || endEl.closest(EXCLUDED_SELECTION_SELECTOR)) return null;

  let sourceKind: SelectionSourceKind | null = null;
  let canQuote = false;
  let canExportImage = false;

  const startAssistant = startEl.closest(ASSISTANT_OUTPUT_SELECTOR);
  const endAssistant = endEl.closest(ASSISTANT_OUTPUT_SELECTOR);
  if (startAssistant && endAssistant && container.contains(startAssistant) && container.contains(endAssistant)) {
    sourceKind = 'assistant';
    canQuote = true;
    canExportImage = true;
  } else {
    const startThinking = startEl.closest(THINKING_OUTPUT_SELECTOR);
    const endThinking = endEl.closest(THINKING_OUTPUT_SELECTOR);
    if (startThinking && endThinking && container.contains(startThinking) && container.contains(endThinking)) {
      sourceKind = 'thinking';
    } else {
      const startUser = startEl.closest(USER_MESSAGE_SELECTOR);
      const endUser = endEl.closest(USER_MESSAGE_SELECTOR);
      if (startUser && endUser && container.contains(startUser) && container.contains(endUser)) {
        sourceKind = 'user';
      }
    }
  }

  if (!sourceKind) return null;

  const rawRect = range.getBoundingClientRect();
  if (rawRect.width === 0 && rawRect.height === 0) return null;

  let clipRect: SelectionRect | null = intersectRects(rawRect, container.getBoundingClientRect());
  if (!clipRect) return null;

  if (sourceKind === 'thinking') {
    const thinkingScroll = startEl.closest(THINKING_SCROLL_SELECTOR);
    if (thinkingScroll && container.contains(thinkingScroll)) {
      clipRect = intersectRects(clipRect, thinkingScroll.getBoundingClientRect());
      if (!clipRect) return null;
    }
  }

  return {
    text,
    rect: clipRect,
    sourceKind,
    canQuote,
    canExportImage,
    canTranslate: true
  };
}
