import { afterEach, describe, expect, it, vi } from 'vitest';
import { attachTerminalTouchScroll, type TouchScrollTerminal } from './terminal-touch-scroll';

type Listener = (event: unknown) => void;

class FakeTarget {
  private listeners = new Map<string, Set<Listener>>();
  public dispatched: unknown[] = [];

  addEventListener(type: string, listener: Listener) {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: Listener) {
    this.listeners.get(type)?.delete(listener);
  }

  dispatchEvent(event: { type?: string }): boolean {
    this.dispatched.push(event);
    const type = event.type ?? '';
    for (const listener of this.listeners.get(type) ?? []) {
      listener(event);
    }
    return true;
  }

  listenerCount(type: string): number {
    return this.listeners.get(type)?.size ?? 0;
  }
}

function makeTouchList(points: Array<{ identifier: number; clientX: number; clientY: number }>): TouchList {
  return {
    length: points.length,
    item: (index: number) => (points[index] ?? null) as unknown as Touch
  } as unknown as TouchList;
}

function makeTouchEvent(
  type: string,
  touches: Array<{ identifier: number; clientX: number; clientY: number }>,
  options: {
    changedTouches?: Array<{ identifier: number; clientX: number; clientY: number }>;
    target?: unknown;
    cancelable?: boolean;
  } = {}
) {
  let defaultPrevented = false;
  return {
    type,
    touches: makeTouchList(touches),
    changedTouches: makeTouchList(options.changedTouches ?? touches),
    target: options.target ?? null,
    cancelable: options.cancelable ?? true,
    preventDefault() {
      defaultPrevented = true;
    },
    get defaultPrevented() {
      return defaultPrevented;
    }
  };
}

function createFakeTerminal(opts: {
  rows?: number;
  screenHeight?: number;
  baseY?: number;
  viewportY?: number;
  bufferType?: 'normal' | 'alternate';
} = {}) {
  const screenEl = new FakeTarget() as unknown as HTMLElement & FakeTarget;
  Object.defineProperty(screenEl, 'clientHeight', { value: opts.screenHeight ?? 320 });

  const rootEl = {
    querySelector: (selector: string) => (selector === '.xterm-screen' ? screenEl : null)
  } as unknown as HTMLElement;

  const active = {
    type: opts.bufferType ?? ('normal' as 'normal' | 'alternate'),
    baseY: opts.baseY ?? 100,
    viewportY: opts.viewportY ?? 100
  };

  const scrollCalls: number[] = [];
  const term: TouchScrollTerminal = {
    rows: opts.rows ?? 20,
    element: rootEl,
    buffer: { active },
    scrollLines(amount: number) {
      scrollCalls.push(amount);
      if (active.type === 'normal') {
        active.viewportY = Math.max(0, Math.min(active.baseY, active.viewportY + amount));
      }
    }
  };

  return { term, active, scrollCalls, screenEl };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('attachTerminalTouchScroll', () => {
  it('手指向下滑动（查看历史输出）会向上滚动终端并阻止页面默认滚动', () => {
    const host = new FakeTarget();
    const { term, active, scrollCalls } = createFakeTerminal({ rows: 20, screenHeight: 320, baseY: 100, viewportY: 100 });
    let clock = 1000;
    const detach = attachTerminalTouchScroll(host as unknown as HTMLElement, term, { now: () => clock });

    const start = makeTouchEvent('touchstart', [{ identifier: 1, clientX: 120, clientY: 200 }]);
    host.dispatchEvent(start);
    expect(start.defaultPrevented).toBe(false);

    clock += 20;
    // 下滑 80px（行高 16px）=> 向上滚动 5 行
    const move = makeTouchEvent('touchmove', [{ identifier: 1, clientX: 120, clientY: 280 }]);
    host.dispatchEvent(move);

    expect(move.defaultPrevented).toBe(true);
    expect(scrollCalls).toEqual([-5]);
    expect(active.viewportY).toBe(95);

    clock += 20;
    // 向上滑 48px => 向下滚动 3 行
    const moveUp = makeTouchEvent('touchmove', [{ identifier: 1, clientX: 120, clientY: 232 }]);
    host.dispatchEvent(moveUp);

    expect(scrollCalls).toEqual([-5, 3]);
    expect(active.viewportY).toBe(98);

    detach();
  });

  it('累计跨帧小数像素位移，慢速拖拽不丢行', () => {
    const host = new FakeTarget();
    const { term, active, scrollCalls } = createFakeTerminal({ rows: 20, screenHeight: 320, baseY: 80, viewportY: 80 });
    let clock = 1000;
    const detach = attachTerminalTouchScroll(host as unknown as HTMLElement, term, { now: () => clock });

    host.dispatchEvent(makeTouchEvent('touchstart', [{ identifier: 1, clientX: 100, clientY: 100 }]));
    // 每次移动 8px，行高 16px：第 1 次 8px 触发锁定但未满 1 行，第 2 次累计 16px 滚动 1 行
    clock += 16;
    host.dispatchEvent(makeTouchEvent('touchmove', [{ identifier: 1, clientX: 100, clientY: 108 }]));
    expect(scrollCalls).toEqual([]);

    clock += 16;
    host.dispatchEvent(makeTouchEvent('touchmove', [{ identifier: 1, clientX: 100, clientY: 116 }]));
    expect(scrollCalls).toEqual([-1]);
    expect(active.viewportY).toBe(79);

    detach();
  });

  it('轻点不拦截默认行为，保留移动端点击聚焦弹键盘', () => {
    const host = new FakeTarget();
    const { term, scrollCalls } = createFakeTerminal();
    const detach = attachTerminalTouchScroll(host as unknown as HTMLElement, term);

    const start = makeTouchEvent('touchstart', [{ identifier: 1, clientX: 150, clientY: 300 }]);
    const move = makeTouchEvent('touchmove', [{ identifier: 1, clientX: 151, clientY: 303 }]);
    const end = makeTouchEvent('touchend', [], { changedTouches: [{ identifier: 1, clientX: 151, clientY: 303 }] });
    host.dispatchEvent(start);
    host.dispatchEvent(move);
    host.dispatchEvent(end);

    expect(start.defaultPrevented).toBe(false);
    expect(move.defaultPrevented).toBe(false);
    expect(scrollCalls).toEqual([]);

    detach();
  });

  it('横向滑动、多指缩放与滚动条拖拽不被劫持', () => {
    const host = new FakeTarget();
    const { term, scrollCalls } = createFakeTerminal();
    const detach = attachTerminalTouchScroll(host as unknown as HTMLElement, term);

    // 1. 横向滑动
    host.dispatchEvent(makeTouchEvent('touchstart', [{ identifier: 1, clientX: 100, clientY: 200 }]));
    const horizMove = makeTouchEvent('touchmove', [{ identifier: 1, clientX: 160, clientY: 210 }]);
    host.dispatchEvent(horizMove);
    expect(horizMove.defaultPrevented).toBe(false);
    host.dispatchEvent(makeTouchEvent('touchend', [], { changedTouches: [{ identifier: 1, clientX: 160, clientY: 210 }] }));

    // 2. 双指手势
    host.dispatchEvent(makeTouchEvent('touchstart', [
      { identifier: 1, clientX: 100, clientY: 200 },
      { identifier: 2, clientX: 180, clientY: 200 }
    ]));
    const pinchMove = makeTouchEvent('touchmove', [
      { identifier: 1, clientX: 100, clientY: 260 },
      { identifier: 2, clientX: 180, clientY: 140 }
    ]);
    host.dispatchEvent(pinchMove);
    expect(pinchMove.defaultPrevented).toBe(false);

    // 3. 命中 .scrollbar
    const scrollbarTarget = { closest: (sel: string) => (sel === '.scrollbar' ? {} : null) };
    host.dispatchEvent(makeTouchEvent('touchstart', [{ identifier: 3, clientX: 380, clientY: 200 }], { target: scrollbarTarget }));
    const sbMove = makeTouchEvent('touchmove', [{ identifier: 3, clientX: 380, clientY: 260 }], { target: scrollbarTarget });
    host.dispatchEvent(sbMove);
    expect(sbMove.defaultPrevented).toBe(false);

    expect(scrollCalls).toEqual([]);
    detach();
  });

  it('快速滑动松手后触发惯性滚动，并在触顶或下一次触摸时停止', () => {
    const host = new FakeTarget();
    const { term, active } = createFakeTerminal({ rows: 20, screenHeight: 320, baseY: 100, viewportY: 100 });
    let clock = 1000;
    const rafQueue = new Map<number, FrameRequestCallback>();
    let nextRafId = 1;

    const detach = attachTerminalTouchScroll(host as unknown as HTMLElement, term, {
      now: () => clock,
      requestFrame: cb => {
        const id = nextRafId++;
        rafQueue.set(id, cb);
        return id;
      },
      cancelFrame: id => {
        rafQueue.delete(id);
      }
    });

    host.dispatchEvent(makeTouchEvent('touchstart', [{ identifier: 1, clientX: 100, clientY: 100 }]));
    clock += 30;
    host.dispatchEvent(makeTouchEvent('touchmove', [{ identifier: 1, clientX: 100, clientY: 164 }]));
    clock += 30;
    host.dispatchEvent(makeTouchEvent('touchmove', [{ identifier: 1, clientX: 100, clientY: 228 }]));
    host.dispatchEvent(makeTouchEvent('touchend', [], { changedTouches: [{ identifier: 1, clientX: 100, clientY: 228 }] }));

    const viewportAfterDrag = active.viewportY;
    expect(viewportAfterDrag).toBeLessThan(100);
    expect(rafQueue.size).toBe(1);

    // 推进 3 帧惯性动画，应继续向上滚
    for (let i = 0; i < 3; i += 1) {
      clock += 16;
      const entries = [...rafQueue.entries()];
      rafQueue.clear();
      for (const [, cb] of entries) cb(clock);
    }
    expect(active.viewportY).toBeLessThan(viewportAfterDrag);
    expect(rafQueue.size).toBe(1);

    // 再次触摸应立刻取消惯性动画
    host.dispatchEvent(makeTouchEvent('touchstart', [{ identifier: 2, clientX: 100, clientY: 200 }]));
    expect(rafQueue.size).toBe(0);

    detach();
  });

  it('备用屏（vim / less / tmux）下转发合成 wheel 事件，且不启动惯性', () => {
    class FakeWheelEvent {
      public readonly type: string;
      public readonly deltaY: number;
      public readonly deltaMode: number;
      public readonly clientX: number;
      public readonly clientY: number;
      constructor(type: string, init: WheelEventInit = {}) {
        this.type = type;
        this.deltaY = init.deltaY ?? 0;
        this.deltaMode = init.deltaMode ?? 0;
        this.clientX = init.clientX ?? 0;
        this.clientY = init.clientY ?? 0;
      }
    }
    vi.stubGlobal('WheelEvent', FakeWheelEvent);

    const host = new FakeTarget();
    const { term, scrollCalls, screenEl } = createFakeTerminal({
      rows: 20,
      screenHeight: 320,
      baseY: 0,
      viewportY: 0,
      bufferType: 'alternate'
    });
    let clock = 1000;
    const rafSpy = vi.fn(() => 1);
    const detach = attachTerminalTouchScroll(host as unknown as HTMLElement, term, {
      now: () => clock,
      requestFrame: rafSpy
    });

    host.dispatchEvent(makeTouchEvent('touchstart', [{ identifier: 1, clientX: 120, clientY: 200 }]));
    clock += 20;
    host.dispatchEvent(makeTouchEvent('touchmove', [{ identifier: 1, clientX: 120, clientY: 264 }]));
    host.dispatchEvent(makeTouchEvent('touchend', [], { changedTouches: [{ identifier: 1, clientX: 120, clientY: 264 }] }));

    expect(scrollCalls).toEqual([]);
    expect(screenEl.dispatched).toHaveLength(1);
    const wheel = screenEl.dispatched[0] as FakeWheelEvent;
    expect(wheel.type).toBe('wheel');
    expect(wheel.deltaY).toBe(-64);
    expect(rafSpy).not.toHaveBeenCalled();

    detach();
  });

  it('detach 后彻底清理全部监听器', () => {
    const host = new FakeTarget();
    const { term } = createFakeTerminal();
    const detach = attachTerminalTouchScroll(host as unknown as HTMLElement, term);

    expect(host.listenerCount('touchstart')).toBe(1);
    expect(host.listenerCount('touchmove')).toBe(1);
    expect(host.listenerCount('touchend')).toBe(1);
    expect(host.listenerCount('touchcancel')).toBe(1);
    expect(host.listenerCount('wheel')).toBe(1);

    detach();

    expect(host.listenerCount('touchstart')).toBe(0);
    expect(host.listenerCount('touchmove')).toBe(0);
    expect(host.listenerCount('touchend')).toBe(0);
    expect(host.listenerCount('touchcancel')).toBe(0);
    expect(host.listenerCount('wheel')).toBe(0);
  });
});
