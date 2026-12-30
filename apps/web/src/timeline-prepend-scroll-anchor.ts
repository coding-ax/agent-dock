export interface TimelinePrependAnchorSnapshot {
  /** 优先匹配的节标识（对应 DOM `[data-share-section-id]`）。 */
  sectionId?: string;
  /** 备选轮次标识（对应 DOM `[data-timeline-turn]`）。 */
  turnId?: string;
  /** 锚点元素顶部相对滚动容器顶部的偏移量（`elRect.top - containerRect.top`）。 */
  offsetFromContainerTop?: number;
  /** 捕获前滚动容器的 `scrollHeight`（无可见锚点元素时的降级兜底）。 */
  previousScrollHeight: number;
  /** 捕获前滚动容器的 `scrollTop`。 */
  previousScrollTop: number;
  /** 捕获前可见窗口首轮 ID，用于确认本次 commit 确实发生了头部前置插入。 */
  previousFirstTurnId?: string;
  /** 捕获时间戳（ms），防止异常未消费快照滞留过久后误触发。 */
  capturedAt: number;
}

export interface TimelinePrependAnchorCompensation {
  applied: boolean;
  mode: 'element' | 'scrollHeight' | 'noop';
  delta: number;
  nextScrollTop: number;
}

const DEFAULT_EDGE_MARGIN_PX = 4;
const ANCHOR_EPSILON_PX = 0.5;

function escapeAttrValue(value: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return CSS.escape(value);
  }
  return value.replace(/["\\]/g, '\\$&');
}

function isElementVisibleInContainer(
  elRect: Pick<DOMRect, 'top' | 'bottom' | 'height'>,
  containerRect: Pick<DOMRect, 'top' | 'bottom'>
): boolean {
  if (elRect.height <= 0) return false;
  const viewportHeight = Math.max(0, containerRect.bottom - containerRect.top);
  const edgeMargin = Math.min(DEFAULT_EDGE_MARGIN_PX, viewportHeight * 0.05);
  return elRect.bottom > containerRect.top + edgeMargin && elRect.top < containerRect.bottom - edgeMargin;
}

function queryAnchorElement(
  container: ParentNode,
  ref: { sectionId?: string; turnId?: string }
): HTMLElement | null {
  if (ref.sectionId) {
    const bySection = container.querySelector<HTMLElement>(
      `[data-share-section-id="${escapeAttrValue(ref.sectionId)}"]`
    );
    if (bySection) return bySection;
  }
  if (ref.turnId) {
    const byTurn = container.querySelector<HTMLElement>(
      `[data-timeline-turn="${escapeAttrValue(ref.turnId)}"]`
    );
    if (byTurn) return byTurn;
  }
  return null;
}

function readTurnId(el: HTMLElement): string | undefined {
  const direct = el.dataset?.timelineTurn || el.getAttribute('data-timeline-turn');
  if (direct) return direct;
  const ancestor = typeof el.closest === 'function' ? el.closest<HTMLElement>('[data-timeline-turn]') : null;
  return ancestor?.dataset?.timelineTurn || ancestor?.getAttribute('data-timeline-turn') || undefined;
}

function readSectionId(el: HTMLElement): string | undefined {
  return el.dataset?.shareSectionId || el.getAttribute('data-share-section-id') || undefined;
}

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

/**
 * 在头部前置展开本地隐藏轮次或追加服务端更早分页前，捕获当前视口内首条可见内容的视觉位置快照。
 *
 * 相比仅记录 `scrollHeight`：
 * - 忽略视口下方同时发生的高度变化（如底部仍在流式输出）；
 * - 自动兼容 `timeline-load-older-bar` 消失等负向高度差；
 * - 若浏览器原生 CSS Scroll Anchoring（`overflow-anchor: auto`）已先行补偿，后续计算出的偏移差为 0，天然杜绝双重补偿；
 * - 在 `scrollTop === 0`（规范禁用浏览器原生 scroll anchoring）或 Safari/WebKit（不支持 `overflow-anchor`）下仍保证 0px 跳变。
 */
export function captureTimelinePrependAnchor(
  container: HTMLElement,
  meta?: { previousFirstTurnId?: string; now?: number }
): TimelinePrependAnchorSnapshot {
  const containerRect = container.getBoundingClientRect();
  const base: TimelinePrependAnchorSnapshot = {
    previousScrollHeight: container.scrollHeight,
    previousScrollTop: container.scrollTop,
    ...(meta?.previousFirstTurnId !== undefined ? { previousFirstTurnId: meta.previousFirstTurnId } : {}),
    capturedAt: meta?.now ?? nowMs()
  };

  const viewportHeight = container.clientHeight > 0 ? container.clientHeight : containerRect.height;
  if (viewportHeight <= 0) {
    return base;
  }

  const sections = container.querySelectorAll<HTMLElement>('[data-share-section-id]');
  for (let i = 0; i < sections.length; i++) {
    const el = sections[i]!;
    const rect = el.getBoundingClientRect();
    if (isElementVisibleInContainer(rect, containerRect)) {
      return {
        ...base,
        sectionId: readSectionId(el),
        turnId: readTurnId(el),
        offsetFromContainerTop: rect.top - containerRect.top
      };
    }
  }

  const turns = container.querySelectorAll<HTMLElement>('[data-timeline-turn]');
  for (let i = 0; i < turns.length; i++) {
    const el = turns[i]!;
    const rect = el.getBoundingClientRect();
    if (isElementVisibleInContainer(rect, containerRect)) {
      return {
        ...base,
        turnId: readTurnId(el),
        offsetFromContainerTop: rect.top - containerRect.top
      };
    }
  }

  return base;
}

/**
 * 头部前置插入更早历史提交到 DOM 后，按捕获的同标识锚点元素相对视口位置差值同步补偿 `container.scrollTop`。
 */
export function compensateTimelinePrependAnchor(
  container: HTMLElement,
  snapshot: TimelinePrependAnchorSnapshot
): TimelinePrependAnchorCompensation {
  const maxScrollTop = Math.max(0, container.scrollHeight - container.clientHeight);

  if (snapshot.offsetFromContainerTop !== undefined && (snapshot.sectionId || snapshot.turnId)) {
    const el = queryAnchorElement(container, snapshot);
    if (el) {
      const containerRect = container.getBoundingClientRect();
      const elRect = el.getBoundingClientRect();
      if (elRect.height > 0) {
        const afterOffset = elRect.top - containerRect.top;
        const delta = afterOffset - snapshot.offsetFromContainerTop;
        if (Math.abs(delta) < ANCHOR_EPSILON_PX) {
          return { applied: false, mode: 'element', delta: 0, nextScrollTop: container.scrollTop };
        }
        const nextScrollTop = Math.max(0, Math.min(container.scrollTop + delta, maxScrollTop));
        container.scrollTop = nextScrollTop;
        return { applied: true, mode: 'element', delta, nextScrollTop };
      }
    }
  }

  // 兜底路径：仅当无法定位原 DOM 锚点且浏览器尚未自行调整 scrollTop 时，按 scrollHeight 差值补偿。
  const delta = container.scrollHeight - snapshot.previousScrollHeight;
  const browserAlreadyAdjusted = Math.abs(container.scrollTop - snapshot.previousScrollTop) >= ANCHOR_EPSILON_PX;
  if (browserAlreadyAdjusted || Math.abs(delta) < ANCHOR_EPSILON_PX) {
    return { applied: false, mode: 'noop', delta: 0, nextScrollTop: container.scrollTop };
  }
  const nextScrollTop = Math.max(0, Math.min(snapshot.previousScrollTop + delta, maxScrollTop));
  container.scrollTop = nextScrollTop;
  return { applied: true, mode: 'scrollHeight', delta, nextScrollTop };
}
