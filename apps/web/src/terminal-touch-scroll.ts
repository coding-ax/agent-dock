/**
 * 为 @xterm/xterm v6 补充移动端触摸滚动支持（含惯性滚动与备用屏兼容）。
 *
 * 根因：xterm.js v6 用虚拟 SmoothScrollableElement 替换了原生的 .xterm-scroll-area，
 * 仅监听 wheel 事件与滚动条拖拽，未注册触摸手势目标，导致触屏设备上无法上下滑动查看历史输出。
 */

export interface TouchScrollTerminal {
  rows: number;
  element?: HTMLElement | null;
  buffer: {
    active: {
      type: 'normal' | 'alternate';
      baseY: number;
      viewportY: number;
    };
  };
  scrollLines(amount: number): void;
}

export interface AttachTerminalTouchScrollOptions {
  /** 无法从 DOM 测得行高时的兜底单行像素高度（默认 16px，对应 12.5px * 1.25）。 */
  fallbackLineHeightPx?: number;
  /** 判定进入滚动手势的最小位移阈值（px），避免误拦截轻点聚焦。 */
  lockThresholdPx?: number;
  /** 可注入时钟与帧调度器，便于单测精确验证惯性衰减。 */
  now?: () => number;
  requestFrame?: (cb: FrameRequestCallback) => number;
  cancelFrame?: (id: number) => void;
}

interface TouchSample {
  y: number;
  t: number;
}

const DEFAULT_FALLBACK_LINE_HEIGHT_PX = 16;
const DEFAULT_LOCK_THRESHOLD_PX = 6;
const SAMPLE_WINDOW_MS = 100;
const MIN_INERTIA_VELOCITY_PX_PER_MS = 0.18;
const STOP_INERTIA_VELOCITY_PX_PER_MS = 0.04;
const INERTIA_TIME_CONSTANT_MS = 325;
const MAX_FRAME_DT_MS = 50;

function findTouch(list: TouchList, identifier: number): Touch | null {
  for (let i = 0; i < list.length; i += 1) {
    const item = list.item(i);
    if (item && item.identifier === identifier) return item;
  }
  return null;
}

function isScrollbarTarget(target: EventTarget | null): boolean {
  const candidate = target as { closest?: (selector: string) => unknown } | null;
  return Boolean(candidate && typeof candidate.closest === 'function' && candidate.closest('.scrollbar'));
}

export function attachTerminalTouchScroll(
  host: HTMLElement,
  term: TouchScrollTerminal,
  options: AttachTerminalTouchScrollOptions = {}
): () => void {
  const fallbackLineHeightPx = options.fallbackLineHeightPx ?? DEFAULT_FALLBACK_LINE_HEIGHT_PX;
  const lockThresholdPx = options.lockThresholdPx ?? DEFAULT_LOCK_THRESHOLD_PX;
  const now = options.now ?? (() => performance.now());
  const requestFrame = options.requestFrame ?? (cb => window.requestAnimationFrame(cb));
  const cancelFrame = options.cancelFrame ?? (id => window.cancelAnimationFrame(id));

  let activeTouchId: number | null = null;
  let startX = 0;
  let startY = 0;
  let lastX = 0;
  let lastY = 0;
  let axis: 'undecided' | 'vertical' | 'horizontal' = 'undecided';
  let residualPx = 0;
  let samples: TouchSample[] = [];
  let inertiaRafId: number | null = null;

  const getLineHeightPx = (): number => {
    const screen = term.element?.querySelector('.xterm-screen') as HTMLElement | null;
    if (screen && screen.clientHeight > 0 && term.rows > 0) {
      return Math.max(8, screen.clientHeight / term.rows);
    }
    return Math.max(8, fallbackLineHeightPx);
  };

  const stopInertia = () => {
    if (inertiaRafId !== null) {
      cancelFrame(inertiaRafId);
      inertiaRafId = null;
    }
  };

  const resetGesture = () => {
    activeTouchId = null;
    axis = 'undecided';
    residualPx = 0;
    samples = [];
  };

  const scrollTerminalByLines = (lines: number, clientX: number, clientY: number) => {
    if (lines === 0) return;
    if (term.buffer.active.type === 'alternate') {
      // 备用屏（vim / less / tmux / TUI）无 scrollback，转发合成 wheel 事件交给 xterm 自身的鼠标协议或方向键映射。
      const target = term.element?.querySelector('.xterm-screen') ?? term.element ?? host;
      const lineHeight = getLineHeightPx();
      const wheelEvent = new WheelEvent('wheel', {
        deltaY: lines * lineHeight,
        deltaMode: 0,
        bubbles: true,
        cancelable: true,
        clientX,
        clientY
      });
      target.dispatchEvent(wheelEvent);
      return;
    }
    term.scrollLines(lines);
  };

  const applyScrollDelta = (deltaY: number, clientX: number, clientY: number) => {
    // 手指向下拖（deltaY > 0）= 拉出更早的历史输出 = scrollLines 负方向。
    residualPx += -deltaY;
    const lineHeight = getLineHeightPx();
    const lines = Math.trunc(residualPx / lineHeight);
    if (lines !== 0) {
      residualPx -= lines * lineHeight;
      scrollTerminalByLines(lines, clientX, clientY);
    }
  };

  const computeVelocity = (): number => {
    if (samples.length < 2) return 0;
    const first = samples[0];
    const last = samples[samples.length - 1];
    const dt = last.t - first.t;
    if (dt < 8 || dt > 150) return 0;
    return (last.y - first.y) / dt;
  };

  const startInertia = (initialVelocity: number, clientX: number, clientY: number) => {
    stopInertia();
    let velocity = initialVelocity;
    let prevTime = now();

    const step = () => {
      const currentTime = now();
      const dt = Math.min(Math.max(currentTime - prevTime, 1), MAX_FRAME_DT_MS);
      prevTime = currentTime;

      const active = term.buffer.active;
      if (active.type !== 'normal') {
        inertiaRafId = null;
        return;
      }
      // 触顶或触底时立即停止惯性，避免无效重绘。
      if ((velocity > 0 && active.viewportY <= 0) || (velocity < 0 && active.viewportY >= active.baseY)) {
        inertiaRafId = null;
        return;
      }

      applyScrollDelta(velocity * dt, clientX, clientY);
      velocity *= Math.exp(-dt / INERTIA_TIME_CONSTANT_MS);

      if (Math.abs(velocity) < STOP_INERTIA_VELOCITY_PX_PER_MS) {
        inertiaRafId = null;
        return;
      }
      inertiaRafId = requestFrame(step);
    };

    inertiaRafId = requestFrame(step);
  };

  const onTouchStart = (event: TouchEvent) => {
    stopInertia();
    if (event.touches.length !== 1 || isScrollbarTarget(event.target)) {
      resetGesture();
      return;
    }
    const touch = event.touches.item(0);
    if (!touch) {
      resetGesture();
      return;
    }
    activeTouchId = touch.identifier;
    startX = lastX = touch.clientX;
    startY = lastY = touch.clientY;
    axis = 'undecided';
    residualPx = 0;
    samples = [{ y: touch.clientY, t: now() }];
  };

  const onTouchMove = (event: TouchEvent) => {
    if (activeTouchId === null) return;
    if (event.touches.length !== 1) {
      resetGesture();
      return;
    }
    const touch = findTouch(event.touches, activeTouchId);
    if (!touch) {
      resetGesture();
      return;
    }

    if (axis === 'undecided') {
      const totalDx = touch.clientX - startX;
      const totalDy = touch.clientY - startY;
      if (Math.hypot(totalDx, totalDy) < lockThresholdPx) return;
      if (Math.abs(totalDx) > Math.abs(totalDy) * 1.2) {
        axis = 'horizontal';
        return;
      }
      axis = 'vertical';
    }

    if (axis !== 'vertical') return;

    if (event.cancelable) event.preventDefault();

    const deltaY = touch.clientY - lastY;
    lastX = touch.clientX;
    lastY = touch.clientY;

    const t = now();
    samples.push({ y: touch.clientY, t });
    while (samples.length > 2 && t - samples[0].t > SAMPLE_WINDOW_MS) {
      samples.shift();
    }

    applyScrollDelta(deltaY, touch.clientX, touch.clientY);
  };

  const onTouchEndOrCancel = (event: TouchEvent) => {
    if (activeTouchId === null) return;
    const ended = findTouch(event.changedTouches, activeTouchId) !== null || event.touches.length === 0;
    if (!ended) return;

    const shouldLaunchInertia =
      event.type === 'touchend' &&
      axis === 'vertical' &&
      term.buffer.active.type === 'normal';
    const velocity = shouldLaunchInertia ? computeVelocity() : 0;
    const endX = lastX;
    const endY = lastY;

    resetGesture();

    if (shouldLaunchInertia && Math.abs(velocity) >= MIN_INERTIA_VELOCITY_PX_PER_MS) {
      startInertia(velocity, endX, endY);
    }
  };

  const onWheel = () => {
    stopInertia();
  };

  host.addEventListener('touchstart', onTouchStart, { passive: true });
  host.addEventListener('touchmove', onTouchMove, { passive: false });
  host.addEventListener('touchend', onTouchEndOrCancel, { passive: true });
  host.addEventListener('touchcancel', onTouchEndOrCancel, { passive: true });
  host.addEventListener('wheel', onWheel, { passive: true });

  return () => {
    stopInertia();
    resetGesture();
    host.removeEventListener('touchstart', onTouchStart);
    host.removeEventListener('touchmove', onTouchMove);
    host.removeEventListener('touchend', onTouchEndOrCancel);
    host.removeEventListener('touchcancel', onTouchEndOrCancel);
    host.removeEventListener('wheel', onWheel);
  };
}
