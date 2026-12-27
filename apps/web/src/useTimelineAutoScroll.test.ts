import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { decideScrollAction } from './scroll-decision';
import { canResumeFollowingAfterNavPause, isNearScrollBottom, shouldPinOnResize, useTimelineAutoScroll } from './useTimelineAutoScroll';

const metrics = (scrollTop: number, scrollHeight = 3_000, clientHeight = 400) => ({ scrollHeight, scrollTop, clientHeight });
const atBottom = metrics(2_600);
const readingHistory = metrics(800);

describe('timeline auto-scroll', () => {
  it('follows while the viewport is at or near the latest content', () => {
    expect(isNearScrollBottom({ scrollHeight: 1_000, scrollTop: 600, clientHeight: 400 })).toBe(true);
    expect(isNearScrollBottom({ scrollHeight: 1_000, scrollTop: 540, clientHeight: 400 })).toBe(true);
  });

  it('stops following after the user scrolls far enough into history', () => {
    expect(isNearScrollBottom({ scrollHeight: 1_000, scrollTop: 500, clientHeight: 400 })).toBe(false);
  });

  it('stays following after a block collapses a little above the fold (content height shrinks, delta stays small)', () => {
    // 折叠前：正处于最底部，跟随中。
    expect(isNearScrollBottom({ scrollHeight: 3_000, scrollTop: 2_600, clientHeight: 400 })).toBe(true);
    // 折叠后：上面某块收起来，内容整体变矮，浏览器把 scrollTop 钳到新底部附近，
    // 与底部差距仍小 → 不应被判定为「用户主动翻走」。
    expect(isNearScrollBottom({ scrollHeight: 2_540, scrollTop: 2_140, clientHeight: 400 })).toBe(true);
  });

  it('still stops following when a collapse leaves a genuinely large gap to the bottom', () => {
    // 用户在中上部阅读历史时其上一块又折叠，离底部仍有很大距离 → 保持不跟随。
    expect(isNearScrollBottom({ scrollHeight: 2_540, scrollTop: 1_000, clientHeight: 400 })).toBe(false);
  });

  it('pins inside the resize callback while following, so content growth is painted at the bottom', () => {
    expect(shouldPinOnResize(true, 0, 0, 1_000, atBottom)).toBe(true);
    // 慢一帧也不影响：内容一次长高后仍在底部附近，layoutDriven 直接钉底。
    expect(shouldPinOnResize(true, 0, 0, 1_000, metrics(2_400))).toBe(true);
  });

  it('never yanks history readers: no pin when released or when scrolling up', () => {
    expect(shouldPinOnResize(false, 0, 0, 1_000, readingHistory)).toBe(false);
    expect(shouldPinOnResize(true, 950, 950, 1_000, readingHistory)).toBe(false);
    // 用户正在向下滚且仍在底部：继续钉底，流式输出不中断。
    expect(shouldPinOnResize(true, 950, 0, 1_000, atBottom)).toBe(true);
  });

  it('keeps historical turn pinned after nav jump at 20px and 33px bottom gaps even as new reply grows', () => {
    for (const initialGap of [20, 33]) {
      const clientHeight = 400;
      const initialScrollHeight = 3_000;
      const targetScrollTop = initialScrollHeight - clientHeight - initialGap;
      const navPausedAt = 1_000;

      // 1. 跳转当帧产生 scroll，无用户滚动输入 -> 不得恢复跟随
      const allowOnJumpScroll = canResumeFollowingAfterNavPause({
        navPausedAt,
        lastUserInputAt: 0,
        layoutDriven: false,
        userInteracting: false,
        userScrollUp: false
      });
      expect(allowOnJumpScroll).toBe(false);
      expect(
        decideScrollAction({
          layoutDriven: false,
          following: false,
          userInteracting: false,
          userScrollUp: false,
          allowAutoResume: allowOnJumpScroll,
          metrics: { scrollHeight: initialScrollHeight, scrollTop: targetScrollTop, clientHeight }
        })
      ).toBe('hold');

      // 2. 随后追加一段回复使内容增高（ResizeObserver 触发 layoutDriven）-> 不钉底也不恢复跟随，scrollTop 停留在历史轮次
      const grownScrollHeight = initialScrollHeight + 240;
      expect(
        shouldPinOnResize(false, 0, 0, 1_500, {
          scrollHeight: grownScrollHeight,
          scrollTop: targetScrollTop,
          clientHeight
        })
      ).toBe(false);
      const allowOnGrowth = canResumeFollowingAfterNavPause({
        navPausedAt,
        lastUserInputAt: 0,
        layoutDriven: true,
        userInteracting: false,
        userScrollUp: false
      });
      expect(allowOnGrowth).toBe(false);
      expect(
        decideScrollAction({
          layoutDriven: true,
          following: false,
          userInteracting: false,
          userScrollUp: false,
          allowAutoResume: allowOnGrowth,
          metrics: { scrollHeight: grownScrollHeight, scrollTop: targetScrollTop, clientHeight }
        })
      ).toBe('hold');

      // 3. 用户在跳转后主动滚回底部（lastUserInputAt > navPausedAt）-> 允许恢复跟随
      const allowOnUserScrollBack = canResumeFollowingAfterNavPause({
        navPausedAt,
        lastUserInputAt: 2_000,
        layoutDriven: false,
        userInteracting: true,
        userScrollUp: false
      });
      expect(allowOnUserScrollBack).toBe(true);
      expect(
        decideScrollAction({
          layoutDriven: false,
          following: false,
          userInteracting: true,
          userScrollUp: false,
          allowAutoResume: allowOnUserScrollBack,
          metrics: {
            scrollHeight: grownScrollHeight,
            scrollTop: grownScrollHeight - clientHeight - 10,
            clientHeight
          }
        })
      ).toBe('resume');
    }
  });
});

class MiniEventTarget {
  private listeners = new Map<string, Set<(event: unknown) => void>>();

  addEventListener(type: string, listener: (event: unknown) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  dispatchEvent(event: Record<string, unknown> & { type: string }): boolean {
    const set = this.listeners.get(event.type);
    if (set) {
      for (const listener of [...set]) listener(event);
    }
    return true;
  }
}

class MiniElement extends MiniEventTarget {
  nodeType = 1;
  tagName: string;
  parentNode: MiniElement | null = null;
  childNodes: MiniElement[] = [];
  ownerDocument: MiniDocument;
  clientWidth = 800;
  clientHeight = 400;
  scrollHeight = 3_000;
  scrollTop = 0;

  constructor(tagName: string, ownerDocument: MiniDocument) {
    super();
    this.tagName = tagName.toUpperCase();
    this.ownerDocument = ownerDocument;
  }

  appendChild<T extends MiniElement>(child: T): T {
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }

  insertBefore<T extends MiniElement>(child: T, refNode: MiniElement | null): T {
    if (!refNode) return this.appendChild(child);
    child.parentNode = this;
    const idx = this.childNodes.indexOf(refNode);
    if (idx === -1) this.childNodes.push(child);
    else this.childNodes.splice(idx, 0, child);
    return child;
  }

  removeChild<T extends MiniElement>(child: T): T {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) {
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }

  setAttribute() {}
  getAttribute() { return null; }
  removeAttribute() {}
}

class MiniDocument extends MiniEventTarget {
  body: MiniElement;
  documentElement: MiniElement;
  defaultView: Record<string, unknown> | null = null;

  constructor() {
    super();
    this.documentElement = new MiniElement('html', this);
    this.body = new MiniElement('body', this);
    this.documentElement.appendChild(this.body);
  }

  createElement(tag: string) {
    return new MiniElement(tag, this);
  }

  createElementNS(_ns: string, tag: string) {
    return new MiniElement(tag, this);
  }

  createTextNode() {
    return new MiniElement('#text', this);
  }

  createComment() {
    return new MiniElement('#comment', this);
  }
}

describe('useTimelineAutoScroll rAF invalidation', () => {
  let doc: MiniDocument;
  let root: Root | null = null;
  let nextFrameId = 1;
  let queuedFrames = new Map<number, FrameRequestCallback>();
  let allScheduledCallbacks: FrameRequestCallback[] = [];
  let canceledFrameIds: number[] = [];
  let resizeObservers: Array<{ target: MiniElement | null; cb: () => void }> = [];

  const flushQueuedFrames = () => {
    const entries = [...queuedFrames.entries()];
    queuedFrames.clear();
    for (const [, cb] of entries) cb(performance.now());
  };

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    doc = new MiniDocument();
    nextFrameId = 1;
    queuedFrames = new Map();
    allScheduledCallbacks = [];
    canceledFrameIds = [];
    resizeObservers = [];

    class MockResizeObserver {
      private entry = { target: null as MiniElement | null, cb: () => {} };
      constructor(cb: () => void) {
        this.entry.cb = cb;
        resizeObservers.push(this.entry);
      }
      observe(target: MiniElement) {
        this.entry.target = target;
      }
      disconnect() {
        this.entry.target = null;
      }
    }

    const fakeWindow = new MiniEventTarget() as unknown as Record<string, unknown>;
    fakeWindow.document = doc;
    fakeWindow.HTMLIFrameElement = class HTMLIFrameElement {};
    doc.defaultView = fakeWindow;

    vi.stubGlobal('document', doc);
    vi.stubGlobal('window', fakeWindow);
    vi.stubGlobal('HTMLElement', MiniElement);
    vi.stubGlobal('Element', MiniElement);
    vi.stubGlobal('Node', MiniElement);
    vi.stubGlobal('ResizeObserver', MockResizeObserver);
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      const id = nextFrameId++;
      queuedFrames.set(id, cb);
      allScheduledCallbacks.push(cb);
      return id;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => {
      canceledFrameIds.push(id);
      queuedFrames.delete(id);
    });
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount();
      });
      root = null;
    }
    vi.unstubAllGlobals();
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  function mountHarness(initialScope: string) {
    const mountHost = doc.createElement('div');
    doc.body.appendChild(mountHost);
    let api!: ReturnType<typeof useTimelineAutoScroll>;
    let containerEl: MiniElement | null = null;
    let contentEl: MiniElement | null = null;

    function Harness(props: { scopeKey: string; contentVersion: number; activityVersion: number }) {
      api = useTimelineAutoScroll(props.scopeKey, props.contentVersion, props.activityVersion);
      return createElement(
        'div',
        {
          ref: (el: unknown) => {
            const mini = el as MiniElement | null;
            (api.containerRef as { current: unknown }).current = mini;
            if (mini) {
              containerEl = mini;
              mini.clientHeight = 400;
              mini.scrollHeight = 3_000;
            }
          },
          onScroll: api.onScroll
        },
        createElement('div', {
          ref: (el: unknown) => {
            const mini = el as MiniElement | null;
            (api.contentRef as { current: unknown }).current = mini;
            if (mini) contentEl = mini;
          }
        })
      );
    }

    root = createRoot(mountHost as unknown as HTMLElement);
    const render = async (scopeKey: string, contentVersion = 1, activityVersion = 0) => {
      await act(async () => {
        root!.render(createElement(Harness, { scopeKey, contentVersion, activityVersion }));
      });
    };

    return {
      render,
      getApi: () => api,
      getContainer: () => containerEl!,
      getContent: () => contentEl!,
      initialScope
    };
  }

  it('invalidates pending mount stickToBottomNextFrame(true) rAF when pauseFollowing({ lockUntilUserScroll: true }) runs first', async () => {
    const harness = mountHarness('s-mount');
    await harness.render('s-mount', 1, 0);

    // 挂载后 useLayoutEffect / useEffect 已排队贴底 rAF，尚未执行。
    expect(queuedFrames.size).toBeGreaterThan(0);
    const scheduledBeforePause = [...allScheduledCallbacks];
    const idsBeforePause = [...queuedFrames.keys()];

    // 在首帧 rAF 执行前显式导航暂停并滚到距底 20px 的历史位置。
    await act(async () => {
      harness.getApi().pauseFollowing({ lockUntilUserScroll: true });
      harness.getContainer().scrollTop = 2_580;
      harness.getApi().onScroll();
    });

    expect(harness.getApi().isFollowing).toBe(false);
    // 原先挂起的 stickToBottom rAF 已被 cancelAnimationFrame 取消。
    for (const id of idsBeforePause) {
      expect(canceledFrameIds).toContain(id);
    }

    // 即便旧 rAF 回调已出队或被浏览器强行同步执行，也必须因 generation 失效而放弃覆盖 scrollTop。
    await act(async () => {
      for (const cb of scheduledBeforePause) cb(performance.now());
      flushQueuedFrames();
    });

    expect(harness.getContainer().scrollTop).toBe(2_580);
    expect(harness.getApi().isFollowing).toBe(false);

    // 后续流式内容增长触发 ResizeObserver 仍保持暂停。
    harness.getContainer().scrollHeight = 3_300;
    await act(async () => {
      for (const ro of resizeObservers) {
        if (ro.target === harness.getContent()) ro.cb();
      }
      flushQueuedFrames();
    });

    expect(harness.getContainer().scrollTop).toBe(2_580);
    expect(harness.getApi().isFollowing).toBe(false);
  });

  it('invalidates pending session-switch stickToBottomNextFrame(true) rAF when paused before the frame runs', async () => {
    const harness = mountHarness('s-1');
    await harness.render('s-1', 1, 0);
    await act(async () => {
      flushQueuedFrames();
    });
    expect(harness.getContainer().scrollTop).toBe(3_000);

    // 切换到新会话，触发新的 useLayoutEffect -> stickToBottomNextFrame(true)。
    allScheduledCallbacks = [];
    await harness.render('s-2', 1, 0);
    const switchCallbacks = [...allScheduledCallbacks];
    expect(switchCallbacks.length).toBeGreaterThan(0);

    // 首帧 rAF 尚未触发时暂停跟随并跳转到历史轮次。
    await act(async () => {
      harness.getApi().pauseFollowing({ lockUntilUserScroll: true });
      harness.getContainer().scrollTop = 900;
    });

    await act(async () => {
      for (const cb of switchCallbacks) cb(performance.now());
      flushQueuedFrames();
    });

    expect(harness.getContainer().scrollTop).toBe(900);
    expect(harness.getApi().isFollowing).toBe(false);
  });

  it('invalidates pending stickToBottomNextFrame rAF on ordinary pauseFollowing() as well', async () => {
    const harness = mountHarness('s-plain-pause');
    await harness.render('s-plain-pause', 1, 0);
    const mountCallbacks = [...allScheduledCallbacks];

    await act(async () => {
      harness.getApi().pauseFollowing();
      harness.getContainer().scrollTop = 1_200;
    });

    await act(async () => {
      for (const cb of mountCallbacks) cb(performance.now());
      flushQueuedFrames();
    });

    expect(harness.getContainer().scrollTop).toBe(1_200);
    expect(harness.getApi().isFollowing).toBe(false);
  });

  it('preserves normal mount/switch pinning, streaming follow, and scrollToBottom() resume behavior', async () => {
    const harness = mountHarness('s-normal');
    await harness.render('s-normal', 1, 0);
    expect(harness.getApi().isFollowing).toBe(true);

    // 模拟提交后、rAF 前内容继续长高，rAF 执行后仍正常贴底。
    harness.getContainer().scrollHeight = 3_400;
    await act(async () => {
      flushQueuedFrames();
    });
    expect(harness.getContainer().scrollTop).toBe(3_400);

    // 暂停后点击回到最新消息 -> 立即贴底且恢复跟随，随后的 rAF 继续贴底。
    await act(async () => {
      harness.getApi().pauseFollowing({ lockUntilUserScroll: true });
      harness.getContainer().scrollTop = 600;
    });
    expect(harness.getApi().isFollowing).toBe(false);

    await act(async () => {
      harness.getApi().scrollToBottom();
      harness.getContainer().scrollHeight = 3_600;
      flushQueuedFrames();
    });
    expect(harness.getApi().isFollowing).toBe(true);
    expect(harness.getContainer().scrollTop).toBe(3_600);

    // scrollToBottom 后的 follow-up rAF 同样能被 pauseFollowing 取消。
    await act(async () => {
      harness.getApi().scrollToBottom();
      harness.getContainer().scrollHeight = 3_800;
      harness.getApi().pauseFollowing({ lockUntilUserScroll: true });
      harness.getContainer().scrollTop = 700;
      flushQueuedFrames();
    });
    expect(harness.getApi().isFollowing).toBe(false);
    expect(harness.getContainer().scrollTop).toBe(700);
  });

  it('cancels pending stickToBottomNextFrame and flush frames on unmount', async () => {
    const harness = mountHarness('s-unmount');
    await harness.render('s-unmount', 1, 0);

    await act(async () => {
      harness.getApi().scrollToBottom();
      harness.getApi().onScroll();
    });

    const pendingIds = [...queuedFrames.keys()];
    expect(pendingIds.length).toBeGreaterThan(0);

    await act(async () => {
      root?.unmount();
      root = null;
    });

    for (const id of pendingIds) {
      expect(canceledFrameIds).toContain(id);
    }
    expect(queuedFrames.size).toBe(0);
  });
});

