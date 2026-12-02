/**
 * 全局多路复用 SSE 连接管理器（#25）：
 *
 * - 将 notifications / themes / locale 3 条常驻流合并为单条 `/api/events/stream?channels=...` 连接；
 * - 支持同源跨标签页共享（Web Locks + BroadcastChannel 选主）：同一浏览器里打开多个标签页时，
 *   只有 1 个 leader 标签页维持 HTTP SSE 连接，并通过 BroadcastChannel 实时扇出给所有 follower；
 *   leader 关闭或释放锁后，浏览器自动把锁移交给下一个等待中的 follower 实现无缝接管；
 * - 在不支持 Web Locks / BroadcastChannel 的环境自动降级为「单标签页内引用计数共享 1 条 SSE」；
 * - 汇总本标签页所有活跃 EventSource 计数（global / session / board），供排障与验收观测。
 */

export type GlobalEventChannel = 'notifications' | 'themes' | 'locale';

export interface GlobalEventFrame {
  channel: GlobalEventChannel;
  event: string;
  id?: string;
  data: unknown;
}

export type GlobalEventListener = (frame: GlobalEventFrame) => void;
export type GlobalStreamRole = 'idle' | 'leader' | 'follower' | 'direct';

export interface GlobalEventStreamDiagnostics {
  role: GlobalStreamRole;
  globalEventSources: number;
  sessionEventSources: number;
  boardEventSources: number;
  totalEventSources: number;
  subscriberCount: number;
  channels: GlobalEventChannel[];
  framesReceived: number;
  denied: boolean;
}

export interface EventSourceLike {
  addEventListener(type: string, listener: EventListenerOrEventListenerObject): void;
  removeEventListener(type: string, listener: EventListenerOrEventListenerObject): void;
  close(): void;
}

export interface BroadcastChannelLike {
  postMessage(message: unknown): void;
  close(): void;
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void;
  removeEventListener(type: 'message', listener: (event: { data: unknown }) => void): void;
}

export interface LockManagerLike {
  request(
    name: string,
    options: { mode?: 'exclusive' | 'shared'; signal?: AbortSignal },
    callback: () => Promise<void>
  ): Promise<void>;
}

export interface GlobalEventStreamDeps {
  createEventSource?: (url: string) => EventSourceLike;
  createBroadcastChannel?: (name: string) => BroadcastChannelLike;
  locks?: LockManagerLike | null;
  windowTarget?: Pick<Window, 'addEventListener' | 'removeEventListener'> | null;
  streamUrl?: string;
  channelName?: string;
  lockName?: string;
}

type BroadcastMessage =
  | { type: 'frame'; frame: GlobalEventFrame }
  | { type: 'denied' };

const DEFAULT_STREAM_URL = '/api/events/stream?channels=notifications,themes,locale';
const DEFAULT_CHANNEL_NAME = 'agentdock:global-sse:v1';
const DEFAULT_LOCK_NAME = 'agentdock:global-sse-leader:v1';

export interface GlobalEventStreamManager {
  subscribe(channel: GlobalEventChannel, listener: GlobalEventListener): () => void;
  trackExternalStream(kind: 'session' | 'board', delta: 1 | -1): void;
  getDiagnostics(): GlobalEventStreamDiagnostics;
  dispose(): void;
}

export function createGlobalEventStreamManager(deps: GlobalEventStreamDeps = {}): GlobalEventStreamManager {
  const listeners = new Map<GlobalEventChannel, Set<GlobalEventListener>>();
  const streamUrl = deps.streamUrl ?? DEFAULT_STREAM_URL;
  const channelName = deps.channelName ?? DEFAULT_CHANNEL_NAME;
  const lockName = deps.lockName ?? DEFAULT_LOCK_NAME;

  const resolveWin = () => (deps.windowTarget !== undefined
    ? deps.windowTarget
    : (typeof window !== 'undefined' ? window : null));

  const resolveCreateEs = (): ((url: string) => EventSourceLike) | undefined => (deps.createEventSource
    ?? (typeof EventSource !== 'undefined' ? (url: string) => new EventSource(url) : undefined));

  const resolveCreateBc = (): ((name: string) => BroadcastChannelLike) | undefined => (deps.createBroadcastChannel
    ?? (typeof BroadcastChannel !== 'undefined' ? (name: string) => new BroadcastChannel(name) : undefined));

  const resolveLocks = (): LockManagerLike | null => (deps.locks !== undefined
    ? deps.locks
    : (typeof navigator !== 'undefined' && navigator.locks && typeof navigator.locks.request === 'function'
        ? (navigator.locks as unknown as LockManagerLike)
        : null));

  let active = false;
  let denied = false;
  let role: GlobalStreamRole = 'idle';
  let eventSource: EventSourceLike | null = null;
  let channel: BroadcastChannelLike | null = null;
  let lockAbort: AbortController | null = null;
  let releaseLeader: (() => void) | null = null;
  let framesReceived = 0;
  let sessionEventSources = 0;
  let boardEventSources = 0;
  let attachedWin: Pick<Window, 'addEventListener' | 'removeEventListener'> | null = null;

  const totalSubscribers = () => {
    let count = 0;
    for (const set of listeners.values()) count += set.size;
    return count;
  };

  const dispatchFrame = (frame: GlobalEventFrame) => {
    if (!frame || typeof frame !== 'object' || typeof frame.channel !== 'string') return;
    framesReceived += 1;
    const set = listeners.get(frame.channel);
    if (!set || set.size === 0) return;
    for (const listener of [...set]) {
      try {
        listener(frame);
      } catch {
        /* 单个订阅方异常不得阻断其他通道分发 */
      }
    }
  };

  const closeEventSource = () => {
    if (!eventSource) return;
    try { eventSource.close(); } catch { /* ignore */ }
    eventSource = null;
  };

  const openEventSource = (broadcastToPeers: boolean) => {
    closeEventSource();
    const createEs = resolveCreateEs();
    if (!createEs || !active || denied) return;
    const es = createEs(streamUrl);
    eventSource = es;

    const onMux = (rawEvent: Event) => {
      const data = (rawEvent as MessageEvent<string>).data;
      if (typeof data !== 'string' || !data) return;
      let frame: GlobalEventFrame;
      try {
        frame = JSON.parse(data) as GlobalEventFrame;
      } catch {
        return;
      }
      dispatchFrame(frame);
      if (broadcastToPeers && channel) {
        try {
          channel.postMessage({ type: 'frame', frame } satisfies BroadcastMessage);
        } catch {
          /* ignore closed BroadcastChannel */
        }
      }
    };

    es.addEventListener('mux', onMux as EventListener);
  };

  const onBroadcastMessage = (event: { data: unknown }) => {
    const msg = event.data as BroadcastMessage | undefined;
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'frame' && msg.frame) {
      dispatchFrame(msg.frame);
    } else if (msg.type === 'denied') {
      denied = true;
      stopTransport();
    }
  };

  const stopTransport = () => {
    active = false;
    role = 'idle';
    closeEventSource();

    if (lockAbort) {
      try { lockAbort.abort(); } catch { /* ignore */ }
      lockAbort = null;
    }
    if (releaseLeader) {
      const done = releaseLeader;
      releaseLeader = null;
      done();
    }
    if (channel) {
      try {
        channel.removeEventListener('message', onBroadcastMessage);
        channel.close();
      } catch {
        /* ignore */
      }
      channel = null;
    }
  };

  const onAccessDenied = () => {
    denied = true;
    if (channel) {
      try {
        channel.postMessage({ type: 'denied' } satisfies BroadcastMessage);
      } catch {
        /* ignore */
      }
    }
    stopTransport();
  };

  const onPageHide = () => {
    if (active) stopTransport();
  };

  const onPageShow = (event: Event) => {
    const persisted = Boolean((event as PageTransitionEvent).persisted);
    if (persisted && !active && !denied && totalSubscribers() > 0) {
      startTransport();
    }
  };

  const attachWindowListeners = () => {
    const win = resolveWin();
    if (attachedWin || !win) return;
    attachedWin = win;
    win.addEventListener('agentdock:web-access-denied', onAccessDenied);
    win.addEventListener('pagehide', onPageHide);
    win.addEventListener('pageshow', onPageShow);
  };

  const detachWindowListeners = () => {
    if (!attachedWin) return;
    const win = attachedWin;
    attachedWin = null;
    win.removeEventListener('agentdock:web-access-denied', onAccessDenied);
    win.removeEventListener('pagehide', onPageHide);
    win.removeEventListener('pageshow', onPageShow);
  };

  const startDirect = () => {
    role = 'direct';
    openEventSource(false);
  };

  const startTransport = () => {
    const createEs = resolveCreateEs();
    if (active || denied || !createEs) return;
    active = true;
    attachWindowListeners();

    const createBc = resolveCreateBc();
    const locks = resolveLocks();
    if (createBc && locks) {
      try {
        channel = createBc(channelName);
        channel.addEventListener('message', onBroadcastMessage);
      } catch {
        channel = null;
        startDirect();
        return;
      }

      role = 'follower';
      const controller = new AbortController();
      lockAbort = controller;

      void locks
        .request(lockName, { mode: 'exclusive', signal: controller.signal }, () => {
          if (!active || denied || controller.signal.aborted) {
            return Promise.resolve();
          }
          role = 'leader';
          openEventSource(true);
          return new Promise<void>(resolve => {
            releaseLeader = resolve;
          });
        })
        .catch(error => {
          // 主动取消等待锁（例如组件卸载或 pagehide）属于正常退出。
          const name = (error as { name?: string } | null)?.name;
          if (name === 'AbortError' || controller.signal.aborted || !active || denied) return;
          // 某些受限上下文（如沙箱 iframe / 不可信源）下 Web Locks 可能抛 SecurityError：
          // 优雅回落到标签页内单连接模式，保证功能不受影响。
          if (channel) {
            try {
              channel.removeEventListener('message', onBroadcastMessage);
              channel.close();
            } catch { /* ignore */ }
            channel = null;
          }
          startDirect();
        });
      return;
    }

    startDirect();
  };

  return {
    subscribe(channelKey, listener) {
      let set = listeners.get(channelKey);
      if (!set) {
        set = new Set();
        listeners.set(channelKey, set);
      }
      set.add(listener);
      if (!active && !denied) startTransport();

      let unsubscribed = false;
      return () => {
        if (unsubscribed) return;
        unsubscribed = true;
        set?.delete(listener);
        if (set && set.size === 0) listeners.delete(channelKey);
        if (totalSubscribers() === 0) {
          denied = false;
          stopTransport();
          detachWindowListeners();
        }
      };
    },

    trackExternalStream(kind, delta) {
      if (kind === 'session') {
        sessionEventSources = Math.max(0, sessionEventSources + delta);
      } else {
        boardEventSources = Math.max(0, boardEventSources + delta);
      }
    },

    getDiagnostics() {
      const globalEventSources = eventSource ? 1 : 0;
      return {
        role,
        globalEventSources,
        sessionEventSources,
        boardEventSources,
        totalEventSources: globalEventSources + sessionEventSources + boardEventSources,
        subscriberCount: totalSubscribers(),
        channels: [...listeners.keys()],
        framesReceived,
        denied
      };
    },

    dispose() {
      listeners.clear();
      denied = false;
      stopTransport();
      detachWindowListeners();
      sessionEventSources = 0;
      boardEventSources = 0;
    }
  };
}

let singleton: GlobalEventStreamManager | null = null;

function getSingleton(): GlobalEventStreamManager {
  if (!singleton) {
    singleton = createGlobalEventStreamManager();
    if (typeof window !== 'undefined') {
      (window as unknown as { __agentdockSseDiagnostics?: () => GlobalEventStreamDiagnostics }).__agentdockSseDiagnostics = () =>
        singleton!.getDiagnostics();
    }
  }
  return singleton;
}

export function subscribeGlobalChannel(
  channel: GlobalEventChannel,
  listener: GlobalEventListener
): () => void {
  return getSingleton().subscribe(channel, listener);
}

export function trackExternalEventSource(kind: 'session' | 'board', delta: 1 | -1): void {
  getSingleton().trackExternalStream(kind, delta);
}

export function getGlobalEventStreamDiagnostics(): GlobalEventStreamDiagnostics {
  return getSingleton().getDiagnostics();
}
