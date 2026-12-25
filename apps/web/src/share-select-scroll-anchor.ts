export interface ShareSelectAnchorHint {
  anchorItemId?: string;
  anchorTurnId?: string;
  preferredItemIds?: readonly string[];
  /**
   * 仅从导出弹窗返回对话重新勾选时按需开启：若目标锚点不在当前视口内，将其带入视口中上部；
   * 若目标锚点已在视口内，始终锁定当前视觉位置，保持零跳动。
   */
  scrollToOffscreenAnchor?: boolean;
}

export interface ShareSelectScrollAnchorSnapshot {
  /** 优先匹配的节标识（对应 DOM `[data-share-section-id]`）。 */
  sectionId?: string;
  /** 备选轮次标识（对应 DOM `[data-timeline-turn]`）。 */
  turnId?: string;
  /** 切换前锚点元素顶部相对滚动容器顶部的偏移量（`elRect.top - containerRect.top`）。 */
  offsetFromContainerTop: number;
  /** 切换前滚动容器的 `scrollTop`。 */
  previousScrollTop: number;
}

function escapeAttrValue(value: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return CSS.escape(value);
  }
  return value.replace(/["\\]/g, '\\$&');
}

export function queryShareSelectAnchorElement(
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

function isElementVisibleInContainer(
  elRect: Pick<DOMRect, 'top' | 'bottom' | 'height'>,
  containerRect: Pick<DOMRect, 'top' | 'bottom'>
): boolean {
  if (elRect.height <= 0) return false;
  const viewportHeight = Math.max(0, containerRect.bottom - containerRect.top);
  const edgeMargin = Math.min(4, viewportHeight * 0.05);
  return elRect.bottom > containerRect.top + edgeMargin && elRect.top < containerRect.bottom - edgeMargin;
}

function readTurnId(el: HTMLElement): string | undefined {
  if (el.dataset?.timelineTurn) return el.dataset.timelineTurn;
  const directAttr = el.getAttribute('data-timeline-turn');
  if (directAttr) return directAttr;
  const turnAncestor = typeof el.closest === 'function' ? el.closest<HTMLElement>('[data-timeline-turn]') : null;
  return turnAncestor?.dataset?.timelineTurn || turnAncestor?.getAttribute('data-timeline-turn') || undefined;
}

function readSectionId(el: HTMLElement): string | undefined {
  return el.dataset?.shareSectionId || el.getAttribute('data-share-section-id') || undefined;
}

/**
 * 在进入或退出「在时间线上勾选（shareSelectMode）」前捕获视觉锚点快照：
 * 1. 若触发导出的消息或已勾选项当前位于视口内，优先锁定该消息的精确视口相对位置；
 * 2. 若显式开启 `scrollToOffscreenAnchor` 且目标锚点不在视口内，则预设将其定位到视口中上部；
 * 3. 否则锁定视口内首条可见消息（优先 `[data-share-section-id]`，兜底 `[data-timeline-turn]`）。
 */
export function captureShareSelectScrollAnchor(
  container: HTMLElement,
  hint?: ShareSelectAnchorHint
): ShareSelectScrollAnchorSnapshot | null {
  const containerRect = container.getBoundingClientRect();
  const viewportHeight = container.clientHeight > 0 ? container.clientHeight : containerRect.height;
  if (viewportHeight <= 0) return null;

  const makeSnapshot = (
    el: HTMLElement,
    overrideOffset?: number
  ): ShareSelectScrollAnchorSnapshot => {
    const rect = el.getBoundingClientRect();
    return {
      sectionId: readSectionId(el),
      turnId: readTurnId(el),
      offsetFromContainerTop: overrideOffset ?? (rect.top - containerRect.top),
      previousScrollTop: container.scrollTop
    };
  };

  const candidateSectionIds: string[] = [];
  if (hint?.anchorItemId) candidateSectionIds.push(hint.anchorItemId);
  if (hint?.preferredItemIds?.length) {
    for (const id of hint.preferredItemIds) {
      if (id && !candidateSectionIds.includes(id)) candidateSectionIds.push(id);
    }
  }

  for (const sectionId of candidateSectionIds) {
    const el = queryShareSelectAnchorElement(container, { sectionId });
    if (el && isElementVisibleInContainer(el.getBoundingClientRect(), containerRect)) {
      return makeSnapshot(el);
    }
  }
  if (hint?.anchorTurnId) {
    const turnEl = queryShareSelectAnchorElement(container, { turnId: hint.anchorTurnId });
    if (turnEl && isElementVisibleInContainer(turnEl.getBoundingClientRect(), containerRect)) {
      return makeSnapshot(turnEl);
    }
  }

  if (hint?.scrollToOffscreenAnchor) {
    const comfortableOffset = Math.max(20, Math.round(viewportHeight * 0.25));
    for (const sectionId of candidateSectionIds) {
      const el = queryShareSelectAnchorElement(container, { sectionId });
      if (el && el.getBoundingClientRect().height > 0) {
        return makeSnapshot(el, comfortableOffset);
      }
    }
    if (hint.anchorTurnId) {
      const turnEl = queryShareSelectAnchorElement(container, { turnId: hint.anchorTurnId });
      if (turnEl && turnEl.getBoundingClientRect().height > 0) {
        return makeSnapshot(turnEl, comfortableOffset);
      }
    }
  }

  const sections = container.querySelectorAll<HTMLElement>('[data-share-section-id]');
  for (let i = 0; i < sections.length; i++) {
    const el = sections[i]!;
    if (isElementVisibleInContainer(el.getBoundingClientRect(), containerRect)) {
      return makeSnapshot(el);
    }
  }

  const turns = container.querySelectorAll<HTMLElement>('[data-timeline-turn]');
  for (let i = 0; i < turns.length; i++) {
    const el = turns[i]!;
    if (isElementVisibleInContainer(el.getBoundingClientRect(), containerRect)) {
      return makeSnapshot(el);
    }
  }

  return null;
}

/**
 * 布局变更后按最新 DOM 中同标识锚点元素的位置差值同步补偿 `container.scrollTop`，
 * 消除勾选栏插入、行宽收缩折行及 `content-visibility` 切换引起的滚动条漂移。
 */
export function compensateShareSelectScrollAnchor(
  container: HTMLElement,
  snapshot: ShareSelectScrollAnchorSnapshot
): { applied: boolean; delta: number; nextScrollTop: number } {
  const el = queryShareSelectAnchorElement(container, snapshot);
  if (!el) {
    return { applied: false, delta: 0, nextScrollTop: container.scrollTop };
  }
  const containerRect = container.getBoundingClientRect();
  const elRect = el.getBoundingClientRect();
  if (elRect.height <= 0) {
    return { applied: false, delta: 0, nextScrollTop: container.scrollTop };
  }
  const afterOffset = elRect.top - containerRect.top;
  const delta = afterOffset - snapshot.offsetFromContainerTop;
  if (Math.abs(delta) < 0.5) {
    return { applied: false, delta: 0, nextScrollTop: container.scrollTop };
  }
  const maxScrollTop = Math.max(0, container.scrollHeight - container.clientHeight);
  const nextScrollTop = Math.max(0, Math.min(container.scrollTop + delta, maxScrollTop));
  container.scrollTop = nextScrollTop;
  return { applied: true, delta, nextScrollTop };
}
