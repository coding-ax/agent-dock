import { useEffect, useRef } from 'react';
import { useMemoizedFn } from 'ahooks';
import { api, type NotificationStreamPayload } from './api';
import { useCompanionStore } from './companion/companion-store';
import { subscribeGlobalChannel } from './global-event-stream';
import {
  claimNotificationDelivery,
  desktopNotificationsApi,
  detectBrowserNotificationEnv,
  evaluateLocalDelivery,
  formatClientNotificationText,
  playNotificationSound,
  readLocalNotificationPrefs,
  useUnreadNotificationsStore
} from './notifications-local';

const CLIENT_ID_KEY = 'agentdock:notify-client-id';

function getOrCreateClientId(): string {
  try {
    const existing = window.sessionStorage.getItem(CLIENT_ID_KEY);
    if (existing) return existing;
    const next = `cli_${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36)}`;
    window.sessionStorage.setItem(CLIENT_ID_KEY, next);
    return next;
  } catch {
    return `cli_${Math.random().toString(36).slice(2, 10)}`;
  }
}

/**
 * 全局通知消费中心（挂载在 App 根部）：
 * 1. 订阅轻量 SSE `/api/notifications/stream`；
 * 2. 结合 Electron / 浏览器窗口焦点与当前阅读会话执行防打扰抑制；
 * 3. 自动互斥：桌面客户端走 Electron 原生 Notification，浏览器走 Web Notification + 提示音；
 * 4. 点击通知拉起窗口并精准切换到对应会话；
 * 5. 向服务端上报聚焦心跳，支撑「仅离开电脑时再推飞书 / Webhook」。
 */
export function useNotificationCenter(options: {
  enabled: boolean;
  primarySessionId?: string;
  secondaryActiveSessionId?: string;
  activeSessionIds?: ReadonlySet<string>;
  onNavigateSession(sessionId: string): void;
}) {
  const { enabled, primarySessionId, secondaryActiveSessionId, activeSessionIds, onNavigateSession } = options;
  const navigate = useMemoizedFn(onNavigateSession);
  const desktopFocusedRef = useRef<boolean | undefined>(undefined);
  const handoffByNotificationIdRef = useRef<Map<string, string>>(new Map());
  const viewRef = useRef({ primarySessionId, secondaryActiveSessionId });
  viewRef.current = { primarySessionId, secondaryActiveSessionId };

  // 自动裁剪已归档或已删除会话在未读红点与标题提醒中的残留记录，杜绝幽灵未读计数
  useEffect(() => {
    if (!activeSessionIds) return;
    const prevCount = Object.keys(useUnreadNotificationsStore.getState().unreadBySession).length;
    useUnreadNotificationsStore.getState().pruneSessions(activeSessionIds);
    const nextCount = Object.keys(useUnreadNotificationsStore.getState().unreadBySession).length;
    if (nextCount !== prevCount) {
      void desktopNotificationsApi()?.setBadge(nextCount).catch(() => undefined);
    }
  }, [activeSessionIds]);

  // 查看会话或回到窗口/标签页时，立即确认并清零页签标题提醒，同时清除当前可见会话的未读红点与 Dock 角标
  useEffect(() => {
    const syncDesktopBadge = () => {
      const remaining = Object.keys(useUnreadNotificationsStore.getState().unreadBySession).length;
      void desktopNotificationsApi()?.setBadge(remaining).catch(() => undefined);
    };
    const clearVisible = () => {
      const visible = typeof document !== 'undefined' && document.visibilityState === 'visible' && document.hasFocus();
      const desktopFocused = desktopFocusedRef.current;
      if (desktopFocused === false || (!desktopFocused && !visible)) return;
      const store = useUnreadNotificationsStore.getState();
      store.clearTabTitleAlerts();
      if (viewRef.current.primarySessionId) store.clearSession(viewRef.current.primarySessionId);
      if (viewRef.current.secondaryActiveSessionId) store.clearSession(viewRef.current.secondaryActiveSessionId);
      syncDesktopBadge();
    };
    const onVisibilityChange = () => {
      if (typeof document === 'undefined' || document.visibilityState !== 'visible') return;
      // 切回浏览器标签页时即便焦点仍在地址栏或 DevTools、或 focus 事件稍晚到达，也立即清除页签标题角标；侧边栏未读红点继续保留。
      if (desktopFocusedRef.current !== false) {
        useUnreadNotificationsStore.getState().clearTabTitleAlerts();
      }
      clearVisible();
    };
    clearVisible();
    window.addEventListener('focus', clearVisible);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      window.removeEventListener('focus', clearVisible);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [primarySessionId, secondaryActiveSessionId]);

  // 订阅 Electron 通知点击与焦点事件、Service Worker 通知点击
  useEffect(() => {
    const desktop = desktopNotificationsApi();
    let clickId: number | undefined;
    let focusId: number | undefined;
    if (desktop) {
      void desktop.isWindowFocused().then(focused => { desktopFocusedRef.current = focused; }).catch(() => undefined);
      clickId = desktop.onClick(payload => {
        const store = useUnreadNotificationsStore.getState();
        store.clearTabTitleAlerts();
        if (payload.sessionId) {
          store.clearSession(payload.sessionId);
          navigate(payload.sessionId);
        }
        const handoffId = payload.id ? handoffByNotificationIdRef.current.get(payload.id) : undefined;
        if (handoffId) {
          useCompanionStore.getState().openCeremony(handoffId);
        }
      });
      focusId = desktop.onFocusChange(payload => {
        desktopFocusedRef.current = payload.focused;
        if (payload.focused) {
          const store = useUnreadNotificationsStore.getState();
          store.clearTabTitleAlerts();
          if (viewRef.current.primarySessionId) store.clearSession(viewRef.current.primarySessionId);
          if (viewRef.current.secondaryActiveSessionId) store.clearSession(viewRef.current.secondaryActiveSessionId);
          const remaining = Object.keys(useUnreadNotificationsStore.getState().unreadBySession).length;
          void desktop.setBadge(remaining).catch(() => undefined);
        }
      });
    }

    const onSwMessage = (event: MessageEvent) => {
      if (event.data?.type === 'agentdock:notification-click' && typeof event.data.sessionId === 'string') {
        const store = useUnreadNotificationsStore.getState();
        store.clearTabTitleAlerts();
        store.clearSession(event.data.sessionId);
        navigate(event.data.sessionId);
      }
    };
    navigator.serviceWorker?.addEventListener('message', onSwMessage);

    return () => {
      if (desktop && clickId !== undefined) desktop.offClick(clickId);
      if (desktop && focusId !== undefined) desktop.offFocusChange(focusId);
      navigator.serviceWorker?.removeEventListener('message', onSwMessage);
    };
  }, [navigate]);

  // 周期性上报活跃心跳（供服务端「仅离开电脑时推远程」使用）：
  // - 严格单在途（in-flight guard）+ 10s 超时中止，阻断网络/连接池抖动时的队列堆积（#211）；
  // - 失焦/后台标签页状态变化立即上报一次 `focused: false`，之后不再每 15s 空转重复心跳；
  // - 仅卸载/关闭前最终离焦信标使用 `keepalive: true`。
  useEffect(() => {
    if (!enabled) return;
    const clientId = getOrCreateClientId();
    type PresenceBody = { clientId: string; focused: boolean; activeSessionId?: string };
    const samePresence = (a: PresenceBody | null, b: PresenceBody | null) => Boolean(
      a && b && a.focused === b.focused && a.activeSessionId === b.activeSessionId
    );

    let disposed = false;
    let inFlight = false;
    let inFlightBody: PresenceBody | null = null;
    let inFlightAbort: AbortController | null = null;
    let inFlightTimeout: ReturnType<typeof setTimeout> | null = null;
    let pendingBody: PresenceBody | null = null;

    const clearInFlightTimeout = () => {
      if (inFlightTimeout !== null) {
        clearTimeout(inFlightTimeout);
        inFlightTimeout = null;
      }
    };

    const buildBody = (focused: boolean): PresenceBody => ({
      clientId,
      focused,
      ...(viewRef.current.primarySessionId ? { activeSessionId: viewRef.current.primarySessionId } : {})
    });

    const flush = (body: PresenceBody) => {
      if (disposed) return;
      inFlight = true;
      inFlightBody = body;
      const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
      inFlightAbort = controller;
      clearInFlightTimeout();
      if (controller) {
        inFlightTimeout = setTimeout(() => {
          inFlightTimeout = null;
          try { controller.abort(); } catch { /* ignore */ }
        }, 10_000);
      }

      void Promise.resolve(
        api.reportNotificationPresence(body, controller ? { signal: controller.signal } : undefined)
      )
        .catch(() => undefined)
        .finally(() => {
          if (inFlightAbort === controller) {
            clearInFlightTimeout();
            inFlightAbort = null;
          }
          const finishedBody = inFlightBody;
          inFlight = false;
          inFlightBody = null;
          if (disposed) return;
          const next = pendingBody;
          pendingBody = null;
          if (next && !samePresence(next, finishedBody)) {
            flush(next);
          }
        });
    };

    const report = (focusedOverride?: boolean, periodic = false) => {
      const focused = focusedOverride ?? (
        desktopFocusedRef.current ?? (document.visibilityState === 'visible' && document.hasFocus())
      );
      if (periodic && !focused) return;
      const body = buildBody(focused);
      if (inFlight) {
        if (!periodic) {
          pendingBody = samePresence(body, inFlightBody) ? null : body;
        }
        return;
      }
      flush(body);
    };

    const sendUnloadAway = () => {
      pendingBody = null;
      clearInFlightTimeout();
      if (inFlightAbort) {
        try { inFlightAbort.abort(); } catch { /* ignore */ }
        inFlightAbort = null;
      }
      const alreadySendingAway = inFlight && inFlightBody?.focused === false;
      inFlight = false;
      inFlightBody = null;
      if (!alreadySendingAway) {
        void api.reportNotificationPresence(buildBody(false), { keepalive: true });
      }
    };

    report();
    const timer = window.setInterval(() => report(undefined, true), 15_000);
    const onFocus = () => report(true);
    const onBlur = () => report(false);
    const onVisibility = () => report(document.visibilityState === 'visible' && document.hasFocus());
    const onPageHide = () => sendUnloadAway();
    window.addEventListener('focus', onFocus);
    window.addEventListener('blur', onBlur);
    window.addEventListener('pagehide', onPageHide);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      disposed = true;
      window.clearInterval(timer);
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('blur', onBlur);
      window.removeEventListener('pagehide', onPageHide);
      document.removeEventListener('visibilitychange', onVisibility);
      sendUnloadAway();
    };
  }, [enabled]);

  // 订阅多路复用全局 SSE 的 notifications 通道（单连接 / 跨标签页共享）
  useEffect(() => {
    if (!enabled) return;

    const handleNotification = async (payload: NotificationStreamPayload) => {
      if (!payload || typeof payload !== 'object' || typeof payload.id !== 'string') return;

      const prefs = readLocalNotificationPrefs();
      const desktop = desktopNotificationsApi();
      const windowFocused = desktop
        ? await desktop.isWindowFocused().catch(() => document.visibilityState === 'visible' && document.hasFocus())
        : (document.visibilityState === 'visible' && document.hasFocus());
      const viewingSession = Boolean(payload.sessionId)
        && (viewRef.current.primarySessionId === payload.sessionId || viewRef.current.secondaryActiveSessionId === payload.sessionId);

      const env = detectBrowserNotificationEnv();
      const canShowPopup = env.status === 'desktop' || env.status === 'granted';
      const decision = evaluateLocalDelivery({ windowFocused, viewingSession, prefs, canShowPopup });
      const store = useUnreadNotificationsStore.getState();

      if (decision.markUnread && payload.sessionId) {
        store.markUnread({
          sessionId: payload.sessionId,
          kind: payload.kind,
          at: payload.timestamp,
          title: payload.sessionTitle,
          summary: payload.error || payload.summary
        });
      }

      if (decision.updateTabTitle) {
        store.markTabTitleAlert({
          key: payload.sessionId || payload.id || 'global',
          ...(payload.sessionId ? { sessionId: payload.sessionId } : {}),
          kind: payload.kind,
          at: payload.timestamp
        });
      }

      const unreadCount = Object.keys(useUnreadNotificationsStore.getState().unreadBySession).length;
      if (desktop && prefs.desktopBounceAndBadge && !windowFocused) {
        void desktop.setBadge(unreadCount).catch(() => undefined);
      }

      // 跨标签防重：多个浏览器标签页打开时只允许一个标签页发声和弹窗
      if (!claimNotificationDelivery(payload.id)) return;

      if (decision.playSound) {
        void playNotificationSound(prefs.soundTheme, payload.kind, prefs.soundVolume);
      }

      if (decision.showPopup) {
        const { title, body } = formatClientNotificationText(payload);
        if (payload.kind === 'lifecycle_handoff' && payload.handoffId) {
          handoffByNotificationIdRef.current.set(payload.id, payload.handoffId);
          if (handoffByNotificationIdRef.current.size > 50) {
            const firstKey = handoffByNotificationIdRef.current.keys().next().value;
            if (firstKey) handoffByNotificationIdRef.current.delete(firstKey);
          }
        }
        if (desktop) {
          void desktop.show({
            id: payload.id,
            sessionId: payload.sessionId,
            title,
            body,
            urgency: payload.kind === 'waiting_approval' || payload.kind === 'failed' || payload.kind === 'lifecycle_handoff' ? 'critical' : 'normal',
            // 已经由 Web Audio 播放自定义提示音时，系统弹窗保持静默避免双重响声
            silent: decision.playSound,
            badgeCount: prefs.desktopBounceAndBadge ? unreadCount : undefined,
            bounce: prefs.desktopBounceAndBadge
          }).catch(() => undefined);
        } else if (env.status === 'granted' && typeof window.Notification === 'function') {
          try {
            const notification = new window.Notification(title, {
              body,
              icon: '/pwa-192.png',
              tag: payload.handoffId ? `agentdock:handoff:${payload.handoffId}` : payload.sessionId ? `agentdock:${payload.sessionId}` : payload.id,
              silent: decision.playSound
            });
            notification.onclick = () => {
              window.focus();
              notification.close();
              const currentStore = useUnreadNotificationsStore.getState();
              currentStore.clearTabTitleAlerts();
              if (payload.sessionId) {
                currentStore.clearSession(payload.sessionId);
                navigate(payload.sessionId);
              }
              if (payload.kind === 'lifecycle_handoff' && payload.handoffId) {
                useCompanionStore.getState().openCeremony(payload.handoffId);
              }
            };
          } catch { /* 部分移动浏览器禁止页面直接 new Notification，降级静默 */ }
        }
      }
    };

    return subscribeGlobalChannel('notifications', frame => {
      if (frame.event !== 'notification') return;
      void handleNotification(frame.data as NotificationStreamPayload);
    });
  }, [enabled, navigate]);
}
