import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NotificationStreamPayload } from './api';

interface EffectRecord {
  deps: readonly unknown[] | undefined;
  cleanup: (() => void) | void;
}

const hookRuntime = {
  effectIndex: 0,
  refIndex: 0,
  effects: [] as EffectRecord[],
  refs: [] as Array<{ current: unknown }>,
  pending: [] as Array<() => void>,
  reset() {
    this.unmount();
    this.effectIndex = 0;
    this.refIndex = 0;
    this.effects = [];
    this.refs = [];
    this.pending = [];
  },
  render(fn: () => void) {
    this.effectIndex = 0;
    this.refIndex = 0;
    this.pending = [];
    fn();
    for (const run of this.pending) run();
    this.pending = [];
  },
  unmount() {
    for (const record of this.effects) {
      if (typeof record.cleanup === 'function') record.cleanup();
      record.cleanup = undefined;
    }
    this.effects = [];
    this.refs = [];
  }
};

function depsChanged(prev: readonly unknown[] | undefined, next: readonly unknown[] | undefined): boolean {
  if (!prev || !next) return true;
  if (prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i++) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

vi.mock('react', async importOriginal => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useRef<T>(initialValue: T) {
      const idx = hookRuntime.refIndex++;
      if (!hookRuntime.refs[idx]) {
        hookRuntime.refs[idx] = { current: initialValue };
      }
      return hookRuntime.refs[idx] as { current: T };
    },
    useEffect(effect: () => (() => void) | void, deps?: readonly unknown[]) {
      const idx = hookRuntime.effectIndex++;
      const prev = hookRuntime.effects[idx];
      if (!prev) {
        const record: EffectRecord = { deps, cleanup: undefined };
        hookRuntime.effects[idx] = record;
        hookRuntime.pending.push(() => {
          record.cleanup = effect();
        });
      } else if (depsChanged(prev.deps, deps)) {
        const prevCleanup = prev.cleanup;
        prev.deps = deps;
        hookRuntime.pending.push(() => {
          if (typeof prevCleanup === 'function') prevCleanup();
          prev.cleanup = effect();
        });
      }
    }
  };
});

vi.mock('ahooks', () => ({
  useMemoizedFn: <T extends (...args: never[]) => unknown>(fn: T): T => {
    const idx = hookRuntime.refIndex++;
    if (!hookRuntime.refs[idx]) {
      const box = { fn, stable: ((...args: never[]) => box.fn(...args)) as T };
      hookRuntime.refs[idx] = { current: box };
    }
    const box = hookRuntime.refs[idx]!.current as { fn: T; stable: T };
    box.fn = fn;
    return box.stable;
  }
}));

const reportNotificationPresenceMock = vi.fn(async (_input?: unknown, _options?: unknown) => ({ ok: true }));

vi.mock('./api', () => ({
  api: {
    reportNotificationPresence: (input: unknown, options?: unknown) => reportNotificationPresenceMock(input, options)
  }
}));

import {
  collectActiveSessionIds,
  resetLocalNotificationPrefsCache,
  updateLocalNotificationPrefs,
  useUnreadNotificationsStore,
  type DesktopNotificationsApi
} from './notifications-local';
import { BASE_DOCUMENT_TITLE, useDocumentTitle } from './useDocumentTitle';
import { useNotificationCenter } from './useNotificationCenter';
import { useCompanionStore } from './companion/companion-store';

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  readonly url: string;
  closed = false;
  private listeners = new Map<string, Set<(event: MessageEvent<string>) => void>>();

  constructor(url: string) {
    this.url = url;
    FakeEventSource.instances.push(this);
  }

  addEventListener(type: string, listener: (event: MessageEvent<string>) => void) {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: (event: MessageEvent<string>) => void) {
    this.listeners.get(type)?.delete(listener);
  }

  emitNotification(payload: NotificationStreamPayload) {
    const muxFrame = {
      channel: 'notifications',
      event: 'notification',
      id: payload.id,
      data: payload
    };
    const muxEvent = { data: JSON.stringify(muxFrame) } as MessageEvent<string>;
    for (const listener of this.listeners.get('mux') ?? []) {
      listener(muxEvent);
    }
    const legacyEvent = { data: JSON.stringify(payload) } as MessageEvent<string>;
    for (const listener of this.listeners.get('notification') ?? []) {
      listener(legacyEvent);
    }
  }

  close() {
    this.closed = true;
  }
}

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() { return map.size; },
    clear() { map.clear(); },
    getItem(key: string) { return map.get(key) ?? null; },
    key(index: number) { return [...map.keys()][index] ?? null; },
    removeItem(key: string) { map.delete(key); },
    setItem(key: string, value: string) { map.set(key, String(value)); }
  };
}

function createBrowserEnv(options?: { desktop?: DesktopNotificationsApi }) {
  let visibilityState: DocumentVisibilityState = 'visible';
  let focused = true;
  let currentTitle = BASE_DOCUMENT_TITLE;
  const titleWrites: string[] = [];
  const docListeners = new Map<string, Set<() => void>>();
  const winListeners = new Map<string, Set<() => void>>();
  const localStorage = createMemoryStorage();
  const sessionStorage = createMemoryStorage();

  const doc = {
    get visibilityState() { return visibilityState; },
    hasFocus: () => focused,
    addEventListener(type: string, listener: () => void) {
      let set = docListeners.get(type);
      if (!set) { set = new Set(); docListeners.set(type, set); }
      set.add(listener);
    },
    removeEventListener(type: string, listener: () => void) {
      docListeners.get(type)?.delete(listener);
    }
  };
  Object.defineProperty(doc, 'title', {
    configurable: true,
    enumerable: true,
    get() { return currentTitle; },
    set(value: string) {
      currentTitle = value;
      titleWrites.push(value);
    }
  });

  const win = {
    isSecureContext: true,
    location: { origin: 'http://127.0.0.1:4447' },
    localStorage,
    sessionStorage,
    setInterval: globalThis.setInterval.bind(globalThis),
    clearInterval: globalThis.clearInterval.bind(globalThis),
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    focus: vi.fn(() => {
      focused = true;
      for (const fn of winListeners.get('focus') ?? []) fn();
    }),
    addEventListener(type: string, listener: () => void) {
      let set = winListeners.get(type);
      if (!set) { set = new Set(); winListeners.set(type, set); }
      set.add(listener);
    },
    removeEventListener(type: string, listener: () => void) {
      winListeners.get(type)?.delete(listener);
    },
    ...(options?.desktop ? { agentdockDesktop: { notifications: options.desktop } } : {})
  };

  vi.stubGlobal('document', doc);
  vi.stubGlobal('window', win);
  vi.stubGlobal('EventSource', FakeEventSource);

  return {
    doc: doc as unknown as Document,
    win,
    titleWrites,
    setBackgroundTab() {
      visibilityState = 'hidden';
      focused = false;
      for (const fn of winListeners.get('blur') ?? []) fn();
      for (const fn of docListeners.get('visibilitychange') ?? []) fn();
    },
    setForegroundTab(withFocus = true) {
      visibilityState = 'visible';
      focused = withFocus;
      for (const fn of docListeners.get('visibilitychange') ?? []) fn();
      if (withFocus) {
        for (const fn of winListeners.get('focus') ?? []) fn();
      }
    },
    setFocus(nextFocused: boolean) {
      focused = nextFocused;
      for (const fn of winListeners.get(nextFocused ? 'focus' : 'blur') ?? []) fn();
    }
  };
}

function makePayload(overrides: Partial<NotificationStreamPayload> & { id: string; sessionId: string }): NotificationStreamPayload {
  return {
    kind: 'completed',
    agentId: 'codex',
    sessionTitle: '后台任务',
    summary: '已完成本轮执行',
    timestamp: '2026-12-02T02:00:00.000Z',
    ...overrides
  };
}

async function flushMicrotasks() {
  await Promise.resolve();
  await Promise.resolve();
}

describe('useNotificationCenter + useDocumentTitle: 解耦页签标题提醒、侧边栏红点与自动裁剪', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    hookRuntime.reset();
    FakeEventSource.instances = [];
    reportNotificationPresenceMock.mockClear();
    resetLocalNotificationPrefsCache();
    useUnreadNotificationsStore.getState().clearAll();
  });

  afterEach(() => {
    hookRuntime.reset();
    useUnreadNotificationsStore.getState().clearAll();
    resetLocalNotificationPrefsCache();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('后台收到通知显示静态 (N) 标题且不闪烁；切回前台清除标题提醒但保留侧边栏红点；再次切后台不复发', async () => {
    const env = createBrowserEnv();
    updateLocalNotificationPrefs({ tabTitleBadge: true, sidebarUnreadDot: true, soundEnabled: false, systemPopup: false });

    const renderApp = (props: {
      primarySessionId?: string;
      sessionName?: string;
      activeSessionIds?: ReadonlySet<string>;
    }) => {
      hookRuntime.render(() => {
        const { tabTitleAlerts } = useUnreadNotificationsStore.getState();
        useDocumentTitle(props.sessionName, {
          unreadCount: Object.keys(tabTitleAlerts).length,
          badgeEnabled: true
        });
        useNotificationCenter({
          enabled: true,
          primarySessionId: props.primarySessionId,
          activeSessionIds: props.activeSessionIds,
          onNavigateSession: vi.fn()
        });
      });
    };

    const activeIds = new Set(['ses-a', 'ses-b', 'ses-c', 'ses-d']);
    renderApp({ primarySessionId: 'ses-a', sessionName: '会话 A', activeSessionIds: activeIds });
    await flushMicrotasks();
    expect(env.doc.title).toBe('会话 A - AgentDock');

    const sse = FakeEventSource.instances[0]!;
    expect(sse.url).toBe('/api/events/stream?channels=notifications,themes,locale,nodes');

    // 1. 切到后台标签页，此时没有后台通知 → 标题保持清爽
    env.setBackgroundTab();
    renderApp({ primarySessionId: 'ses-a', sessionName: '会话 A', activeSessionIds: activeIds });
    expect(env.doc.title).toBe('会话 A - AgentDock');

    // 2. 后台收到会话 B 完成通知 → 侧边栏红点 + 页签静态 (1) 徽标
    sse.emitNotification(makePayload({ id: 'evt-1', sessionId: 'ses-b', kind: 'completed' }));
    await flushMicrotasks();
    renderApp({ primarySessionId: 'ses-a', sessionName: '会话 A', activeSessionIds: activeIds });

    expect(Object.keys(useUnreadNotificationsStore.getState().unreadBySession)).toEqual(['ses-b']);
    expect(Object.keys(useUnreadNotificationsStore.getState().tabTitleAlerts)).toEqual(['ses-b']);
    expect(env.doc.title).toBe('(1) 会话 A - AgentDock');

    // 等待 30 秒：绝不发生 1600ms 交替闪烁
    const writesBeforeWait = env.titleWrites.length;
    vi.advanceTimersByTime(30_000);
    expect(env.doc.title).toBe('(1) 会话 A - AgentDock');
    expect(env.titleWrites.length).toBe(writesBeforeWait);

    // 3. 后台再收到会话 C 审批通知 → 直接从 (1) 变为 (2)，中间绝不闪回 base
    sse.emitNotification(makePayload({ id: 'evt-2', sessionId: 'ses-c', kind: 'waiting_approval' }));
    await flushMicrotasks();
    renderApp({ primarySessionId: 'ses-a', sessionName: '会话 A', activeSessionIds: activeIds });

    expect(env.doc.title).toBe('(2) 会话 A - AgentDock');
    expect(env.titleWrites.slice(-2)).toEqual([
      '(1) 会话 A - AgentDock',
      '(2) 会话 A - AgentDock'
    ]);

    // 4. 用户切回 AgentDock 标签页（仍停留在会话 A，未点开 B/C）
    // → 标签页标题提醒立刻清零恢复清爽，但侧边栏 B/C 红点完整保留
    env.setForegroundTab(true);
    renderApp({ primarySessionId: 'ses-a', sessionName: '会话 A', activeSessionIds: activeIds });

    expect(useUnreadNotificationsStore.getState().tabTitleAlerts).toEqual({});
    expect(Object.keys(useUnreadNotificationsStore.getState().unreadBySession)).toEqual(['ses-b', 'ses-c']);
    expect(env.doc.title).toBe('会话 A - AgentDock');

    // 5. 用户再次切去其他标签页（仍未点开 B/C）→ 标题绝不复显 (2)、绝不复闪
    env.setBackgroundTab();
    renderApp({ primarySessionId: 'ses-a', sessionName: '会话 A', activeSessionIds: activeIds });
    vi.advanceTimersByTime(30_000);
    expect(env.doc.title).toBe('会话 A - AgentDock');
    expect(useUnreadNotificationsStore.getState().tabTitleAlerts).toEqual({});
    expect(Object.keys(useUnreadNotificationsStore.getState().unreadBySession)).toEqual(['ses-b', 'ses-c']);

    // 6. 直到后台有新通知（会话 D）到来，才显示 (1)（仅计新后台提醒），侧边栏保留 B/C/D
    sse.emitNotification(makePayload({ id: 'evt-3', sessionId: 'ses-d', kind: 'failed' }));
    await flushMicrotasks();
    renderApp({ primarySessionId: 'ses-a', sessionName: '会话 A', activeSessionIds: activeIds });

    expect(env.doc.title).toBe('(1) 会话 A - AgentDock');
    expect(Object.keys(useUnreadNotificationsStore.getState().tabTitleAlerts)).toEqual(['ses-d']);
    expect(Object.keys(useUnreadNotificationsStore.getState().unreadBySession)).toEqual(['ses-b', 'ses-c', 'ses-d']);
  });

  it('切回标签页时即便焦点仍在地址栏或 DevTools（visibility=visible, hasFocus=false），也立即清除页签标题角标且保留侧边栏红点', async () => {
    const env = createBrowserEnv();
    updateLocalNotificationPrefs({ tabTitleBadge: true, sidebarUnreadDot: true, soundEnabled: false, systemPopup: false });

    const renderApp = () => {
      hookRuntime.render(() => {
        const { tabTitleAlerts } = useUnreadNotificationsStore.getState();
        useDocumentTitle('会话 A', { unreadCount: Object.keys(tabTitleAlerts).length, badgeEnabled: true });
        useNotificationCenter({ enabled: true, primarySessionId: 'ses-a', onNavigateSession: vi.fn() });
      });
    };

    renderApp();
    await flushMicrotasks();
    const sse = FakeEventSource.instances[0]!;
    env.setBackgroundTab();

    sse.emitNotification(makePayload({ id: 'evt-vis', sessionId: 'ses-b' }));
    await flushMicrotasks();
    renderApp();
    expect(env.doc.title).toBe('(1) 会话 A - AgentDock');

    // 标签页切回可见但 hasFocus 仍为 false（例如 DevTools 持焦）
    env.setForegroundTab(false);
    renderApp();
    expect(useUnreadNotificationsStore.getState().tabTitleAlerts).toEqual({});
    expect(env.doc.title).toBe('会话 A - AgentDock');
    expect(Object.keys(useUnreadNotificationsStore.getState().unreadBySession)).toEqual(['ses-b']);
  });

  it('前台聚焦时收到其他会话通知：仅标侧边栏红点，不触发 tab 标题未读警报，切去后台也不改标题', async () => {
    const env = createBrowserEnv();
    updateLocalNotificationPrefs({ tabTitleBadge: true, sidebarUnreadDot: true, soundEnabled: false, systemPopup: false });

    const renderApp = (primarySessionId?: string) => {
      hookRuntime.render(() => {
        const { tabTitleAlerts } = useUnreadNotificationsStore.getState();
        useDocumentTitle(primarySessionId ? '主会话' : undefined, {
          unreadCount: Object.keys(tabTitleAlerts).length,
          badgeEnabled: true
        });
        useNotificationCenter({ enabled: true, primarySessionId, onNavigateSession: vi.fn() });
      });
    };

    // 前台停留在首页（无 primarySessionId）
    renderApp(undefined);
    await flushMicrotasks();
    const sse = FakeEventSource.instances[0]!;
    expect(env.doc.title).toBe('AgentDock');

    // 收到其他会话完成通知：windowFocused=true → decision.updateTabTitle=false
    sse.emitNotification(makePayload({ id: 'evt-fg-1', sessionId: 'ses-bg' }));
    await flushMicrotasks();
    renderApp(undefined);

    expect(Object.keys(useUnreadNotificationsStore.getState().unreadBySession)).toEqual(['ses-bg']);
    expect(useUnreadNotificationsStore.getState().tabTitleAlerts).toEqual({});
    expect(env.doc.title).toBe('AgentDock');

    // 随后切到其他标签页：标题仍保持清爽，不冒出 (1)
    env.setBackgroundTab();
    renderApp(undefined);
    vi.advanceTimersByTime(10_000);
    expect(env.doc.title).toBe('AgentDock');
  });

  it('已归档或已删除的会话自动从 unreadBySession 与 tabTitleAlerts 裁剪并同步清除标题与桌面角标', async () => {
    const setBadgeMock = vi.fn(async (count: number) => ({ count }));
    let desktopFocused = false;
    let focusListener: ((payload: { focused: boolean }) => void) | undefined;
    const desktop: DesktopNotificationsApi = {
      getCapabilities: vi.fn(async () => ({ supported: true, platform: 'darwin' })),
      isWindowFocused: vi.fn(async () => desktopFocused),
      show: vi.fn(async () => ({ shown: true })),
      setBadge: setBadgeMock,
      onClick: vi.fn(() => 1),
      offClick: vi.fn(),
      onFocusChange: vi.fn(listener => { focusListener = listener; return 2; }),
      offFocusChange: vi.fn()
    };
    const env = createBrowserEnv({ desktop });
    updateLocalNotificationPrefs({
      tabTitleBadge: true,
      sidebarUnreadDot: true,
      desktopBounceAndBadge: true,
      soundEnabled: false,
      systemPopup: false
    });

    const renderApp = (sessions: Array<{ id: string; archivedAt?: string | null }>) => {
      const activeIds = collectActiveSessionIds(sessions);
      hookRuntime.render(() => {
        const { tabTitleAlerts } = useUnreadNotificationsStore.getState();
        useDocumentTitle('工作区', { unreadCount: Object.keys(tabTitleAlerts).length, badgeEnabled: true });
        useNotificationCenter({
          enabled: true,
          primarySessionId: 'ses-main',
          activeSessionIds: activeIds,
          onNavigateSession: vi.fn()
        });
      });
    };

    const initialSessions = [
      { id: 'ses-main', archivedAt: null },
      { id: 'ses-arch', archivedAt: null },
      { id: 'ses-del', archivedAt: null }
    ];
    renderApp(initialSessions);
    await flushMicrotasks();

    const sse = FakeEventSource.instances[0]!;
    env.setBackgroundTab();

    sse.emitNotification(makePayload({ id: 'evt-a', sessionId: 'ses-arch' }));
    sse.emitNotification(makePayload({ id: 'evt-d', sessionId: 'ses-del' }));
    await flushMicrotasks();
    renderApp(initialSessions);

    expect(Object.keys(useUnreadNotificationsStore.getState().unreadBySession)).toEqual(['ses-arch', 'ses-del']);
    expect(env.doc.title).toBe('(2) 工作区 - AgentDock');

    // ses-arch 被归档、ses-del 被删除
    setBadgeMock.mockClear();
    const afterPruneSessions = [
      { id: 'ses-main', archivedAt: null },
      { id: 'ses-arch', archivedAt: '2026-12-02T03:00:00.000Z' }
    ];
    renderApp(afterPruneSessions);
    // Zustand store 被 prune effect 更新后触发 React 重渲染，useDocumentTitle 同步到 0
    renderApp(afterPruneSessions);

    expect(useUnreadNotificationsStore.getState().unreadBySession).toEqual({});
    expect(useUnreadNotificationsStore.getState().tabTitleAlerts).toEqual({});
    expect(env.doc.title).toBe('工作区 - AgentDock');
    expect(setBadgeMock).toHaveBeenCalledWith(0);

    // Electron 窗口切回前台也会清空页签提醒
    sse.emitNotification(makePayload({ id: 'evt-main', sessionId: 'ses-main' }));
    await flushMicrotasks();
    expect(Object.keys(useUnreadNotificationsStore.getState().tabTitleAlerts)).toEqual(['ses-main']);
    desktopFocused = true;
    focusListener?.({ focused: true });
    expect(useUnreadNotificationsStore.getState().tabTitleAlerts).toEqual({});
    expect(useUnreadNotificationsStore.getState().unreadBySession).toEqual({});
  });

  it('sidebarUnreadDot 与 tabTitleBadge 开关完全解耦独立生效', async () => {
    const env = createBrowserEnv();

    const renderApp = (badgeEnabled: boolean) => {
      hookRuntime.render(() => {
        const { tabTitleAlerts } = useUnreadNotificationsStore.getState();
        useDocumentTitle('工作区', { unreadCount: Object.keys(tabTitleAlerts).length, badgeEnabled });
        useNotificationCenter({ enabled: true, primarySessionId: 'ses-a', onNavigateSession: vi.fn() });
      });
    };

    // 场景 A：关闭侧边栏红点，仅开启标签页标题角标
    updateLocalNotificationPrefs({ sidebarUnreadDot: false, tabTitleBadge: true, soundEnabled: false, systemPopup: false });
    renderApp(true);
    await flushMicrotasks();
    const sse = FakeEventSource.instances[0]!;
    env.setBackgroundTab();

    sse.emitNotification(makePayload({ id: 'evt-only-tab', sessionId: 'ses-b' }));
    await flushMicrotasks();
    renderApp(true);

    expect(useUnreadNotificationsStore.getState().unreadBySession).toEqual({});
    expect(Object.keys(useUnreadNotificationsStore.getState().tabTitleAlerts)).toEqual(['ses-b']);
    expect(env.doc.title).toBe('(1) 工作区 - AgentDock');

    // 场景 B：切回清零后改为开启侧边栏红点、关闭标签页标题角标
    env.setForegroundTab(true);
    updateLocalNotificationPrefs({ sidebarUnreadDot: true, tabTitleBadge: false, soundEnabled: false, systemPopup: false });
    renderApp(false);
    env.setBackgroundTab();

    sse.emitNotification(makePayload({ id: 'evt-only-dot', sessionId: 'ses-c' }));
    await flushMicrotasks();
    renderApp(false);

    expect(Object.keys(useUnreadNotificationsStore.getState().unreadBySession)).toEqual(['ses-c']);
    expect(useUnreadNotificationsStore.getState().tabTitleAlerts).toEqual({});
    expect(env.doc.title).toBe('工作区 - AgentDock');
  });

  it('lifecycle_handoff 桌面通知在授权时弹出，点击通知同时切回主会话并打开交接仪式', async () => {
    const env = createBrowserEnv();
    const navigate = vi.fn();
    useCompanionStore.getState().closeCeremony();
    updateLocalNotificationPrefs({ systemPopup: true, popupWhen: 'inactive_session', soundEnabled: false, sidebarUnreadDot: true, tabTitleBadge: true });

    const createdNotifications: Array<{ title: string; options?: any; onclick?: () => void; close: ReturnType<typeof vi.fn> }> = [];
    class FakeNotification {
      static permission: NotificationPermission = 'granted';
      onclick?: () => void;
      close = vi.fn();
      constructor(public title: string, public options?: any) {
        createdNotifications.push(this);
      }
    }
    Object.defineProperty(globalThis.window, 'Notification', { value: FakeNotification, configurable: true });
    Object.defineProperty(globalThis.window, 'isSecureContext', { value: true, configurable: true });
    Object.defineProperty(globalThis.window, 'focus', { value: vi.fn(), configurable: true });

    hookRuntime.render(() => {
      useNotificationCenter({ enabled: true, primarySessionId: 'ses-other', onNavigateSession: navigate });
    });
    await flushMicrotasks();
    const sse = FakeEventSource.instances[0]!;
    env.setBackgroundTab();

    sse.emitNotification(makePayload({
      id: 'ntf_handoff_ahand_99',
      kind: 'lifecycle_handoff',
      sessionId: 'ses-main',
      handoffId: 'ahand_99',
      sessionTitle: '橘座',
      summary: '已达到交接阈值（累计 Token 4507.0m/1000.0m）'
    }));
    await flushMicrotasks();

    expect(createdNotifications).toHaveLength(1);
    expect(createdNotifications[0]!.title).toContain('橘座');
    expect(createdNotifications[0]!.title).toContain('建议交接退休');
    expect(createdNotifications[0]!.options?.body).toContain('4507.0m');

    createdNotifications[0]!.onclick?.();
    expect(navigate).toHaveBeenCalledWith('ses-main');
    expect(useCompanionStore.getState().ceremony?.handoffId).toBe('ahand_99');
    useCompanionStore.getState().closeCeremony();
  });

  it('guards reportNotificationPresence with single in-flight limit, coalesces state changes, and skips unfocused periodic polls (#211)', async () => {
    const env = createBrowserEnv();
    const deferredResolvers: Array<() => void> = [];
    reportNotificationPresenceMock.mockImplementation(() => new Promise<{ ok: true }>(resolve => {
      deferredResolvers.push(() => resolve({ ok: true }));
    }));

    hookRuntime.render(() => {
      useNotificationCenter({ enabled: true, primarySessionId: 'ses-a', onNavigateSession: vi.fn() });
    });

    // Initial mount sends exactly 1 presence POST
    expect(reportNotificationPresenceMock).toHaveBeenCalledTimes(1);
    expect(reportNotificationPresenceMock.mock.calls[0]?.[0]).toMatchObject({ focused: true, activeSessionId: 'ses-a' });
    expect((reportNotificationPresenceMock.mock.calls[0]?.[1] as { keepalive?: boolean } | undefined)?.keepalive).toBeUndefined();

    // While the first request is stalled in-flight: 60s of 15s ticks + rapid focus/blur events must NOT pile up requests!
    vi.advanceTimersByTime(60_000);
    env.setFocus(false);
    env.setFocus(true);
    env.setFocus(false);
    expect(reportNotificationPresenceMock).toHaveBeenCalledTimes(1);

    // Once the first request settles, at most 1 coalesced latest state (focused: false) is sent
    deferredResolvers.shift()?.();
    await flushMicrotasks();
    expect(reportNotificationPresenceMock).toHaveBeenCalledTimes(2);
    expect(reportNotificationPresenceMock.mock.calls[1]?.[0]).toMatchObject({ focused: false });

    // Settle the away report, then advance 45s while unfocused: background tab must NOT spam periodic focused:false POSTs
    deferredResolvers.shift()?.();
    await flushMicrotasks();
    vi.advanceTimersByTime(45_000);
    expect(reportNotificationPresenceMock).toHaveBeenCalledTimes(2);

    // Unmount uses keepalive:true for final unload beacon
    hookRuntime.reset();
    expect(reportNotificationPresenceMock).toHaveBeenCalledTimes(3);
    expect(reportNotificationPresenceMock.mock.calls[2]?.[1]).toMatchObject({ keepalive: true });
  });
});
