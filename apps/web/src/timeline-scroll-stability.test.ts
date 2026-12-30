import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  captureTimelinePrependAnchor,
  compensateTimelinePrependAnchor
} from './timeline-prepend-scroll-anchor';

const sourceDir = dirname(fileURLToPath(import.meta.url));

interface FakeTurnSpec {
  turnId: string;
  sectionId: string;
  height: number;
}

/**
 * 模拟长会话时间线滚动容器（支持任意超长轮次、头部前置插入、顶部横幅显隐、底部流式增高，
 * 以及可选模拟浏览器原生 `overflow-anchor: auto` 先行补偿行为）。
 */
function createFakeScrollableTimeline(input: {
  turns: FakeTurnSpec[];
  topBannerHeight?: number;
  viewportHeight?: number;
  initialScrollTop?: number;
}) {
  let turns = input.turns.map(t => ({ ...t }));
  let topBannerHeight = input.topBannerHeight ?? 48;
  const clientHeight = input.viewportHeight ?? 736;
  const containerTop = 64;

  let scrollTop = input.initialScrollTop ?? 0;
  let scrollHeight = 0;

  interface FakeNode {
    dataset: Record<string, string>;
    getAttribute(name: string): string | null;
    getBoundingClientRect(): DOMRect;
    closest(selector: string): FakeNode | null;
  }

  let turnNodes: FakeNode[] = [];
  let sectionNodes: FakeNode[] = [];
  const turnTopById = new Map<string, number>();
  const turnHeightById = new Map<string, number>();

  const recomputeLayout = () => {
    turnTopById.clear();
    turnHeightById.clear();
    let cursor = topBannerHeight;
    for (const t of turns) {
      turnTopById.set(t.turnId, cursor);
      turnHeightById.set(t.turnId, t.height);
      cursor += t.height + 40; // mb-10
    }
    scrollHeight = cursor;
    const maxScrollTop = Math.max(0, scrollHeight - clientHeight);
    if (scrollTop > maxScrollTop) scrollTop = maxScrollTop;
    if (scrollTop < 0) scrollTop = 0;
  };

  const rebuildNodes = () => {
    turnNodes = [];
    sectionNodes = [];
    for (const t of turns) {
      const turnNode: FakeNode = {
        dataset: { timelineTurn: t.turnId },
        getAttribute(name: string) {
          return name === 'data-timeline-turn' ? t.turnId : null;
        },
        getBoundingClientRect() {
          const docY = turnTopById.get(t.turnId) ?? 0;
          const h = turnHeightById.get(t.turnId) ?? 0;
          const top = containerTop + docY - scrollTop;
          return { top, bottom: top + h, height: h, left: 0, right: 760, width: 760, x: 0, y: top, toJSON() {} } as DOMRect;
        },
        closest(selector: string) {
          return selector === '[data-timeline-turn]' ? turnNode : null;
        }
      };
      const sectionNode: FakeNode = {
        dataset: { shareSectionId: t.sectionId },
        getAttribute(name: string) {
          return name === 'data-share-section-id' ? t.sectionId : null;
        },
        getBoundingClientRect() {
          return turnNode.getBoundingClientRect();
        },
        closest(selector: string) {
          return selector === '[data-timeline-turn]' ? turnNode : null;
        }
      };
      turnNodes.push(turnNode);
      sectionNodes.push(sectionNode);
    }
  };

  recomputeLayout();
  rebuildNodes();

  const container = {
    get clientHeight() {
      return clientHeight;
    },
    get scrollHeight() {
      return scrollHeight;
    },
    get scrollTop() {
      return scrollTop;
    },
    set scrollTop(value: number) {
      const maxScrollTop = Math.max(0, scrollHeight - clientHeight);
      scrollTop = Math.max(0, Math.min(value, maxScrollTop));
    },
    getBoundingClientRect() {
      return {
        top: containerTop,
        bottom: containerTop + clientHeight,
        height: clientHeight,
        left: 0,
        right: 1200,
        width: 1200,
        x: 0,
        y: containerTop,
        toJSON() {}
      } as DOMRect;
    },
    querySelector(selector: string) {
      const secMatch = /^\[data-share-section-id="(.+)"\]$/.exec(selector);
      if (secMatch) {
        const id = secMatch[1]!.replace(/\\/g, '');
        return sectionNodes.find(n => n.dataset.shareSectionId === id) ?? null;
      }
      const turnMatch = /^\[data-timeline-turn="(.+)"\]$/.exec(selector);
      if (turnMatch) {
        const id = turnMatch[1]!.replace(/\\/g, '');
        return turnNodes.find(n => n.dataset.timelineTurn === id) ?? null;
      }
      return null;
    },
    querySelectorAll(selector: string) {
      if (selector === '[data-share-section-id]') return sectionNodes;
      if (selector === '[data-timeline-turn]') return turnNodes;
      return [];
    }
  } as unknown as HTMLElement;

  return {
    container,
    getTurnViewportTop(turnId: string): number {
      const node = turnNodes.find(n => n.dataset.timelineTurn === turnId);
      if (!node) throw new Error(`Turn not found: ${turnId}`);
      return node.getBoundingClientRect().top - containerTop;
    },
    prependTurns(
      older: FakeTurnSpec[],
      options?: {
        removeTopBanner?: boolean;
        growLastTurnBy?: number;
        simulateBrowserOverflowAnchor?: boolean;
      }
    ) {
      const addedHeightAbove = older.reduce((sum, item) => sum + item.height + 40, 0)
        - (options?.removeTopBanner ? topBannerHeight : 0);
      if (options?.removeTopBanner) {
        topBannerHeight = 0;
      }
      if (options?.growLastTurnBy && turns.length > 0) {
        turns[turns.length - 1]!.height += options.growLastTurnBy;
      }
      turns = [...older.map(t => ({ ...t })), ...turns];
      recomputeLayout();
      rebuildNodes();
      // 按 CSS Scroll Anchoring 规范：仅当 scrollTop > 0 且浏览器支持 overflow-anchor 时自动先行补偿。
      if (options?.simulateBrowserOverflowAnchor && scrollTop > 0) {
        scrollTop = Math.max(0, Math.min(scrollTop + addedHeightAbove, Math.max(0, scrollHeight - clientHeight)));
      }
    }
  };
}

function makeMixedTurns(startIndex: number, count: number): FakeTurnSpec[] {
  return Array.from({ length: count }, (_, idx) => {
    const num = startIndex + idx;
    const isLong = num % 4 === 0;
    return {
      turnId: `turn-${num}`,
      sectionId: `event:a-${num}`,
      height: isLong ? 4_590 : 276
    };
  });
}

describe('Issue #222: long-conversation upward scroll stability & prepend anchoring', () => {
  it('anchors mid-turn reading position with 0px visual drift when prepending dozens of long turns (including Safari / no overflow-anchor)', () => {
    // 初始已挂载第 26..55 轮；用户正停在第 28 轮（4590px 超长回复）的正文中段阅读
    const sim = createFakeScrollableTimeline({
      turns: makeMixedTurns(26, 30),
      initialScrollTop: 1_850
    });

    const anchorBefore = captureTimelinePrependAnchor(sim.container, {
      previousFirstTurnId: 'turn-26',
      now: 1_000
    });
    expect(anchorBefore.turnId).toBe('turn-28');
    const topBefore = sim.getTurnViewportTop('turn-28');
    // 确认该超长轮次横跨整个视口（top < 0 且 bottom > viewportHeight）
    expect(topBefore).toBeLessThan(0);

    // 服务端前置插入第 1..25 轮（含多条 4590px 超长回复，共增高 > 33,000px）并移除顶部「加载更早对话」条
    sim.prependTurns(makeMixedTurns(1, 25), { removeTopBanner: true });
    const result = compensateTimelinePrependAnchor(sim.container, anchorBefore);

    expect(result.applied).toBe(true);
    expect(result.mode).toBe('element');
    expect(result.delta).toBeGreaterThan(30_000);
    // 补偿后用户当前阅读的第 28 轮段落相对视口位置严格保持 0px 偏差
    expect(Math.abs(sim.getTurnViewportTop('turn-28') - topBefore)).toBeLessThan(0.5);
  });

  it('produces zero double-compensation when Chromium overflow-anchor: auto already anchored scrollTop', () => {
    const sim = createFakeScrollableTimeline({
      turns: makeMixedTurns(26, 30),
      initialScrollTop: 1_850
    });

    const anchorBefore = captureTimelinePrependAnchor(sim.container, {
      previousFirstTurnId: 'turn-26',
      now: 1_000
    });
    const topBefore = sim.getTurnViewportTop('turn-28');

    // 模拟 Chromium 原生 CSS Scroll Anchoring 在读取布局时已自动把 scrollTop 补偿到位
    sim.prependTurns(makeMixedTurns(1, 25), {
      removeTopBanner: true,
      simulateBrowserOverflowAnchor: true
    });
    const scrollTopAfterBrowserAnchor = sim.container.scrollTop;

    const result = compensateTimelinePrependAnchor(sim.container, anchorBefore);
    expect(result.applied).toBe(false);
    expect(result.mode).toBe('element');
    expect(result.delta).toBe(0);
    expect(sim.container.scrollTop).toBe(scrollTopAfterBrowserAnchor);
    expect(Math.abs(sim.getTurnViewportTop('turn-28') - topBefore)).toBeLessThan(0.5);
  });

  it('keeps 0px visual drift at scrollTop === 0 (where CSS Scroll Anchoring is disabled by spec) and ignores concurrent bottom streaming growth', () => {
    const sim = createFakeScrollableTimeline({
      turns: makeMixedTurns(32, 24),
      initialScrollTop: 0
    });

    const anchorBefore = captureTimelinePrependAnchor(sim.container, {
      previousFirstTurnId: 'turn-32',
      now: 1_000
    });
    expect(anchorBefore.turnId).toBe('turn-32');
    const topBefore = sim.getTurnViewportTop('turn-32');

    // 头部前置 6 轮的同时，底部最新轮正流式输出增高 +840px
    sim.prependTurns(makeMixedTurns(26, 6), {
      growLastTurnBy: 840,
      simulateBrowserOverflowAnchor: true // scrollTop === 0 时按规范不触发浏览器锚定
    });

    const result = compensateTimelinePrependAnchor(sim.container, anchorBefore);
    expect(result.applied).toBe(true);
    expect(result.mode).toBe('element');
    // 补偿量严格等于头部新增高度，不受底部 +840px 流式增高干扰
    const expectedAddedAbove = makeMixedTurns(26, 6).reduce((sum, item) => sum + item.height + 40, 0);
    expect(result.delta).toBe(expectedAddedAbove);
    expect(Math.abs(sim.getTurnViewportTop('turn-32') - topBefore)).toBeLessThan(0.5);
  });

  it('compensates negative top-bar height removal without jumping', () => {
    const sim = createFakeScrollableTimeline({
      turns: makeMixedTurns(1, 20),
      topBannerHeight: 52,
      initialScrollTop: 120
    });

    const anchorBefore = captureTimelinePrependAnchor(sim.container, {
      previousFirstTurnId: 'turn-1',
      now: 1_000
    });
    const topBefore = sim.getTurnViewportTop(anchorBefore.turnId!);

    // 仅移除 52px 顶部按钮条（无新增轮次）
    sim.prependTurns([], { removeTopBanner: true });
    const result = compensateTimelinePrependAnchor(sim.container, anchorBefore);
    expect(result.applied).toBe(true);
    expect(result.delta).toBe(-52);
    expect(Math.abs(sim.getTurnViewportTop(anchorBefore.turnId!) - topBefore)).toBeLessThan(0.5);
  });

  it('enforces CSS and SessionPane invariants preventing content-visibility: auto jump explosions and [overflow-anchor:none] regressions', () => {
    const indexCss = readFileSync(join(sourceDir, 'index.css'), 'utf8');
    const virtualRule = /\.ui-timeline-turn-virtual\s*\{([^}]*)\}/.exec(indexCss);
    expect(virtualRule).toBeTruthy();
    const ruleBody = virtualRule![1]!;
    expect(ruleBody).toMatch(/contain:\s*layout\s+style/);
    expect(ruleBody).not.toMatch(/content-visibility:\s*auto/);
    expect(ruleBody).not.toMatch(/contain-intrinsic-size/);

    const sessionPaneSrc = readFileSync(join(sourceDir, 'SessionPane.tsx'), 'utf8');
    expect(sessionPaneSrc).not.toContain('[overflow-anchor:none]');
    expect(sessionPaneSrc).toContain('captureTimelinePrependAnchor(');
    expect(sessionPaneSrc).toContain('compensateTimelinePrependAnchor(');
  });
});
