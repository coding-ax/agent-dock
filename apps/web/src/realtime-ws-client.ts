/**
 * 单标签页多路复用实时事件 WebSocket 客户端 + 自动协议识别 + 无感降级 SSE 控制器：
 *
 * 1. 自动协议识别（零人工配置）：
 *    - `https:` -> `wss:`，`http:` -> `ws:`；
 *    - 自动兼容局域网 IP、localhost、IPv6、自定义端口、反代子路径（`<base href>` / Vite `BASE_URL` / 显式 `basePath`）、
 *      Tailscale、Cloudflare Tunnel 与桌面端；
 *    - 无 `WebSocket` 或非 HTTP(S) 协议（如 `file:`）直接判定不可用并走 SSE。
 * 2. 单条多路复用 WS：
 *    - 同标签页内的 `global`（notifications/themes/locale/nodes）、`session`（含分屏多会话）与 `board` 订阅
 *      全部复用同一条 WebSocket，彻底绕开 HTTP/1.1 6 连接池上限，零抢占 `/uploads`、`/send`、`/presence`。
 * 3. 智能降级与自愈：
 *    - 首次握手失败（反代未转发 `Upgrade: websocket`、400/502、建连超时或未 `open` 即关闭）立即静默降级至
 *      `#211` 加固后的 SSE 通道，并进入冷却期（60s -> 120s -> 300s）防止死循环狂试；
 *    - 已成功建连后的网络抖动/服务重启优先走退避重连（1s -> 2s -> 4s -> 8s）并携带最新 `after` 游标无缝续传，
 *      仅在连续多次握手失败（默认 3 次）后才降级 SSE；
 *    - 冷却期满后后台静默探活一次 WS（期间绝不打断正在工作的 SSE），探活成功再平滑切回 WS。
 * 4. 双向心跳保活：
 *    - 定期发送应用层 `ping` 并校验 `pong` 超时，快速识别 Wi-Fi 切换/休眠唤醒造成的半开死连接。
 */

import type { GlobalEventChannel, GlobalEventFrame, StorageLike } from './global-event-stream';

export const DEFAULT_REALTIME_WS_PATH = '/api/events/ws';

export const WS_READY_CONNECTING = 0;
export const WS_READY_OPEN = 1;
export const WS_READY_CLOSING = 2;
export const WS_READY_CLOSED = 3;

const DEFAULT_HANDSHAKE_TIMEOUT_MS = 4_000;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 25_000;
const DEFAULT_PONG_TIMEOUT_MS = 10_000;
const DEFAULT_INITIAL_RECONNECT_DELAY_MS = 1_000;
const DEFAULT_MAX_RECONNECT_DELAY_MS = 8_000;
const DEFAULT_MAX_RECONNECT_HANDSHAKE_FAILURES = 3;
const DEFAULT_MAX_UNSTABLE_DROPS = 3;
const DEFAULT_MIN_HEALTHY_CONNECTION_MS = 5_000;
const DEFAULT_FALLBACK_COOLDOWN_MS = 60_000;
const DEFAULT_MAX_FALLBACK_COOLDOWN_MS = 300_000;
const DEFAULT_COOLDOWN_STORAGE_KEY = 'agentdock:realtime-ws-cooldown:v1';

export type RealtimeTransportMode =
  | 'idle'
  | 'ws-connecting'
  | 'ws'
  | 'ws-reconnecting'
  | 'sse-fallback';

export type RealtimeWsFallbackReason =
  | 'unsupported'
  | 'invalid_url'
  | 'handshake_failed'
  | 'handshake_timeout'
  | 'reconnect_exhausted'
  | 'unstable_connection'
  | 'cooldown_cached'
  | null;

export interface WebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: string, listener: EventListenerOrEventListenerObject): void;
  removeEventListener(type: string, listener: EventListenerOrEventListenerObject): void;
}

export interface RealtimeWsLocationLike {
  protocol?: string;
  host?: string;
  pathname?: string;
  origin?: string;
  href?: string;
}

export interface RealtimeWsDocumentLike {
  visibilityState?: DocumentVisibilityState;
  querySelector?: (selector: string) => { getAttribute(name: string): string | null } | null;
}

export interface RealtimeWsWindowLike {
  addEventListener(type: string, listener: EventListenerOrEventListenerObject): void;
  removeEventListener(type: string, listener: EventListenerOrEventListenerObject): void;
  location?: RealtimeWsLocationLike;
  WebSocket?: new (url: string) => WebSocketLike;
  localStorage?: StorageLike;
}

export interface ResolveRealtimeWsUrlOptions {
  path?: string;
  location?: RealtimeWsLocationLike | null;
  basePath?: string;
  baseHref?: string | null;
  doc?: RealtimeWsDocumentLike | null;
}

function normalizePathPrefix(raw: string | null | undefined): string {
  if (!raw) return '';
  const trimmed = raw.trim();
  if (!trimmed || trimmed === '/' || trimmed === './') return '';
  const withoutQuery = trimmed.split(/[?#]/)[0] ?? '';
  if (!withoutQuery || withoutQuery === '/' || withoutQuery === './') return '';
  const collapsed = withoutQuery.replace(/\/+$/, '');
  if (!collapsed || collapsed === '/') return '';
  return collapsed.startsWith('/') ? collapsed : `/${collapsed}`;
}

function extractBasePathFromHref(baseHref: string, fallbackOrigin: string): string {
  try {
    const parsed = new URL(baseHref, fallbackOrigin);
    let pathname = parsed.pathname || '/';
    if (!pathname.endsWith('/')) {
      const lastSlash = pathname.lastIndexOf('/');
      pathname = lastSlash >= 0 ? pathname.slice(0, lastSlash + 1) : '/';
    }
    return normalizePathPrefix(pathname);
  } catch {
    return '';
  }
}

function readViteBaseUrl(): string {
  try {
    const meta = import.meta as unknown as { env?: { BASE_URL?: string } };
    return typeof meta?.env?.BASE_URL === 'string' ? meta.env.BASE_URL : '';
  } catch {
    return '';
  }
}

/**
 * 根据当前页面协议与地址自动推导实时事件 WebSocket URL：
 * - `https:` -> `wss:`，`http:` -> `ws:`；
 * - 完整保留主机名、端口、IPv6 字面量与反代子路径前缀；
 * - 非 HTTP(S) 环境（如 `file:` / 缺少 location）返回 `null`，调用方自动降级 SSE。
 */
export function resolveRealtimeWsUrl(options: ResolveRealtimeWsUrlOptions = {}): string | null {
  const rawPath = (options.path ?? DEFAULT_REALTIME_WS_PATH).trim() || DEFAULT_REALTIME_WS_PATH;

  if (/^wss?:\/\//i.test(rawPath)) {
    try {
      return new URL(rawPath).toString();
    } catch {
      return null;
    }
  }

  if (/^https?:\/\//i.test(rawPath)) {
    try {
      const parsed = new URL(rawPath);
      parsed.protocol = parsed.protocol === 'https:' ? 'wss:' : 'ws:';
      return parsed.toString();
    } catch {
      return null;
    }
  }

  const loc = options.location !== undefined
    ? options.location
    : (typeof window !== 'undefined' ? window.location : null);
  if (!loc) return null;

  let protocol = loc.protocol?.trim().toLowerCase() ?? '';
  let host = loc.host?.trim() ?? '';
  let pathname = loc.pathname ?? '/';

  if (!protocol || !host) {
    const fallbackUrl = loc.href || loc.origin;
    if (!fallbackUrl) return null;
    try {
      const parsed = new URL(fallbackUrl);
      protocol = protocol || parsed.protocol.toLowerCase();
      host = host || parsed.host;
      if (!loc.pathname) pathname = parsed.pathname;
    } catch {
      return null;
    }
  }

  if (protocol !== 'http:' && protocol !== 'https:') return null;
  if (!host) return null;

  const wsProtocol = protocol === 'https:' ? 'wss:' : 'ws:';
  const httpOrigin = `${protocol}//${host}`;

  let prefix = '';
  if (options.basePath !== undefined) {
    prefix = normalizePathPrefix(options.basePath);
  } else {
    const explicitBaseHref = options.baseHref !== undefined
      ? options.baseHref
      : (() => {
          const doc = options.doc !== undefined
            ? options.doc
            : (typeof document !== 'undefined' ? (document as unknown as RealtimeWsDocumentLike) : null);
          try {
            return doc?.querySelector?.('base[href]')?.getAttribute('href') ?? null;
          } catch {
            return null;
          }
        })();
    if (explicitBaseHref) {
      prefix = extractBasePathFromHref(explicitBaseHref, `${httpOrigin}/`);
    } else {
      prefix = normalizePathPrefix(readViteBaseUrl());
    }
  }

  if (rawPath.startsWith('/')) {
    const finalPath = prefix && rawPath !== prefix && !rawPath.startsWith(`${prefix}/`)
      ? `${prefix}${rawPath}`
      : rawPath;
    return `${wsProtocol}//${host}${finalPath}`;
  }

  const baseDir = prefix
    ? `${httpOrigin}${prefix}/`
    : `${httpOrigin}${pathname.endsWith('/') ? pathname : pathname.replace(/[^/]*$/, '')}`;
  try {
    const resolved = new URL(rawPath, baseDir);
    resolved.protocol = wsProtocol;
    return resolved.toString();
  } catch {
    return null;
  }
}

export interface GlobalWsSubscriptionOptions {
  channels?: GlobalEventChannel[];
  onFrame(frame: GlobalEventFrame): void;
  onSubscribed?(channels: GlobalEventChannel[]): void;
  onReconnect?(): void;
}

export interface SessionWsSubscriptionOptions {
  sessionId: string;
  nodeId?: string;
  getAfter(): number;
  onEvent(eventName: string, data: unknown, seq?: number): void;
  onSubscribed?(after: number): void;
  onReconnect?(): void;
  onError?(code: string, message: string): void;
}

export interface BoardWsSubscriptionOptions {
  boardId?: string;
  getAfter(): number | undefined;
  onEvent(eventName: string, data: unknown, id?: string, seq?: number): void;
  onSubscribed?(): void;
  onReconnect?(): void;
  onError?(code: string, message: string): void;
}

export interface RealtimeWsDiagnostics {
  mode: RealtimeTransportMode;
  available: boolean;
  connected: boolean;
  wsUrl: string | null;
  everSucceeded: boolean;
  fallbackReason: RealtimeWsFallbackReason;
  cooldownUntil: number | null;
  activeSubscriptions: number;
  reconnectAttempts: number;
  consecutiveHandshakeFailures: number;
  framesReceived: number;
  denied: boolean;
}

export interface RealtimeWsClientDeps {
  createWebSocket?: ((url: string) => WebSocketLike) | null;
  wsPath?: string;
  basePath?: string;
  baseHref?: string | null;
  location?: RealtimeWsLocationLike | null;
  win?: RealtimeWsWindowLike | null;
  doc?: RealtimeWsDocumentLike | null;
  storage?: StorageLike | null;
  cooldownStorageKey?: string;
  handshakeTimeoutMs?: number;
  heartbeatIntervalMs?: number;
  pongTimeoutMs?: number;
  initialReconnectDelayMs?: number;
  maxReconnectDelayMs?: number;
  maxReconnectHandshakeFailures?: number;
  maxUnstableDrops?: number;
  minHealthyConnectionMs?: number;
  fallbackCooldownMs?: number;
  maxFallbackCooldownMs?: number;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (timer: ReturnType<typeof setTimeout>) => void;
  setIntervalFn?: (fn: () => void, ms: number) => ReturnType<typeof setInterval>;
  clearIntervalFn?: (timer: ReturnType<typeof setInterval>) => void;
}

export interface RealtimeWsClient {
  isAvailable(): boolean;
  getMode(): RealtimeTransportMode;
  getDiagnostics(): RealtimeWsDiagnostics;
  onModeChange(listener: (mode: RealtimeTransportMode) => void): () => void;
  subscribeGlobal(options: GlobalWsSubscriptionOptions): () => void;
  subscribeSession(options: SessionWsSubscriptionOptions): () => void;
  subscribeBoard(options: BoardWsSubscriptionOptions): () => void;
  reconnectNow(): void;
  dispose(): void;
}

type InternalSubscription =
  | {
      subId: string;
      topic: 'global';
      channels: GlobalEventChannel[];
      hasBeenSubscribed: boolean;
      options: GlobalWsSubscriptionOptions;
    }
  | {
      subId: string;
      topic: 'session';
      sessionId: string;
      nodeId?: string;
      hasBeenSubscribed: boolean;
      options: SessionWsSubscriptionOptions;
    }
  | {
      subId: string;
      topic: 'board';
      boardId?: string;
      hasBeenSubscribed: boolean;
      options: BoardWsSubscriptionOptions;
    };

interface ServerFrame {
  type?: string;
  subId?: string;
  topic?: string;
  channel?: GlobalEventChannel;
  channels?: GlobalEventChannel[];
  event?: string;
  id?: string;
  seq?: number;
  after?: number;
  data?: unknown;
  heartbeatMs?: number;
  code?: string;
  message?: string;
}

const ALL_GLOBAL_CHANNELS: GlobalEventChannel[] = ['notifications', 'themes', 'locale', 'nodes'];

export function createRealtimeWsClient(deps: RealtimeWsClientDeps = {}): RealtimeWsClient {
  const handshakeTimeoutMs = Math.max(200, deps.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS);
  const defaultHeartbeatMs = Math.max(0, deps.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS);
  const pongTimeoutMs = Math.max(200, deps.pongTimeoutMs ?? DEFAULT_PONG_TIMEOUT_MS);
  const initialReconnectDelayMs = Math.max(50, deps.initialReconnectDelayMs ?? DEFAULT_INITIAL_RECONNECT_DELAY_MS);
  const maxReconnectDelayMs = Math.max(initialReconnectDelayMs, deps.maxReconnectDelayMs ?? DEFAULT_MAX_RECONNECT_DELAY_MS);
  const maxReconnectHandshakeFailures = Math.max(1, deps.maxReconnectHandshakeFailures ?? DEFAULT_MAX_RECONNECT_HANDSHAKE_FAILURES);
  const maxUnstableDrops = Math.max(1, deps.maxUnstableDrops ?? DEFAULT_MAX_UNSTABLE_DROPS);
  const minHealthyConnectionMs = Math.max(0, deps.minHealthyConnectionMs ?? DEFAULT_MIN_HEALTHY_CONNECTION_MS);
  const initialFallbackCooldownMs = Math.max(500, deps.fallbackCooldownMs ?? DEFAULT_FALLBACK_COOLDOWN_MS);
  const maxFallbackCooldownMs = Math.max(initialFallbackCooldownMs, deps.maxFallbackCooldownMs ?? DEFAULT_MAX_FALLBACK_COOLDOWN_MS);
  const cooldownStorageKey = deps.cooldownStorageKey ?? DEFAULT_COOLDOWN_STORAGE_KEY;

  const now = () => (deps.now ? deps.now() : Date.now());
  const setTimer = (fn: () => void, ms: number) => (deps.setTimer ? deps.setTimer(fn, ms) : setTimeout(fn, ms));
  const clearTimer = (timer: ReturnType<typeof setTimeout>) => {
    if (deps.clearTimer) deps.clearTimer(timer);
    else clearTimeout(timer);
  };
  const setIntervalFn = (fn: () => void, ms: number) => (
    deps.setIntervalFn ? deps.setIntervalFn(fn, ms) : setInterval(fn, ms)
  );
  const clearIntervalFn = (timer: ReturnType<typeof setInterval>) => {
    if (deps.clearIntervalFn) deps.clearIntervalFn(timer);
    else clearInterval(timer);
  };

  const resolveWin = (): RealtimeWsWindowLike | null => (
    deps.win !== undefined
      ? deps.win
      : (typeof window !== 'undefined' ? (window as unknown as RealtimeWsWindowLike) : null)
  );

  const resolveDoc = (): RealtimeWsDocumentLike | null => (
    deps.doc !== undefined
      ? deps.doc
      : (typeof document !== 'undefined' ? (document as unknown as RealtimeWsDocumentLike) : null)
  );

  const resolveCreateWs = (): ((url: string) => WebSocketLike) | null => {
    if (deps.createWebSocket !== undefined) return deps.createWebSocket;
    const win = resolveWin();
    if (win && typeof win.WebSocket === 'function') {
      const Ctor = win.WebSocket;
      return (url: string) => new Ctor(url);
    }
    return null;
  };

  const resolveUrl = (): string | null => resolveRealtimeWsUrl({
    path: deps.wsPath ?? DEFAULT_REALTIME_WS_PATH,
    location: deps.location !== undefined ? deps.location : (resolveWin()?.location ?? null),
    basePath: deps.basePath,
    baseHref: deps.baseHref,
    doc: resolveDoc()
  });

  const resolveStorage = (): StorageLike | null => {
    if (deps.storage !== undefined) return deps.storage;
    try {
      const win = resolveWin();
      if (win && win.localStorage) return win.localStorage;
    } catch {
      return null;
    }
    return null;
  };

  const readPersistedCooldownRemaining = (url: string): { remainingMs: number; reason: RealtimeWsFallbackReason } | null => {
    const storage = resolveStorage();
    if (!storage) return null;
    try {
      const raw = storage.getItem(cooldownStorageKey);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as { wsUrl?: unknown; until?: unknown; reason?: unknown } | null;
      if (!parsed || typeof parsed !== 'object' || parsed.wsUrl !== url) return null;
      if (typeof parsed.until !== 'number' || !Number.isFinite(parsed.until)) return null;
      const remainingMs = parsed.until - now();
      if (remainingMs <= 0) {
        storage.removeItem(cooldownStorageKey);
        return null;
      }
      const clampedRemaining = Math.min(remainingMs, maxFallbackCooldownMs);
      const reason = typeof parsed.reason === 'string'
        ? (parsed.reason as RealtimeWsFallbackReason)
        : 'cooldown_cached';
      return { remainingMs: clampedRemaining, reason };
    } catch {
      return null;
    }
  };

  const persistCooldown = (url: string | null, until: number, reason: RealtimeWsFallbackReason) => {
    if (!url) return;
    const storage = resolveStorage();
    if (!storage) return;
    try {
      storage.setItem(cooldownStorageKey, JSON.stringify({ wsUrl: url, until, reason }));
    } catch {
      /* ignore storage quota / privacy errors */
    }
  };

  const clearPersistedCooldown = () => {
    const storage = resolveStorage();
    if (!storage) return;
    try {
      storage.removeItem(cooldownStorageKey);
    } catch {
      /* ignore */
    }
  };

  const subscriptions = new Map<string, InternalSubscription>();
  const modeListeners = new Set<(mode: RealtimeTransportMode) => void>();

  let nextSubSeq = 1;
  let disposed = false;
  let denied = false;
  let suspendedByPageHide = false;
  let mode: RealtimeTransportMode = 'idle';
  let everSucceeded = false;
  let fallbackReason: RealtimeWsFallbackReason = null;
  let currentCooldownMs = initialFallbackCooldownMs;
  let cooldownUntil: number | null = null;
  let reconnectAttempts = 0;
  let consecutiveHandshakeFailures = 0;
  let consecutiveUnhealthyDrops = 0;
  let activeOpenedAt = 0;
  let receivedFrameOnActiveSocket = false;
  let framesReceived = 0;
  let activeHeartbeatMs = defaultHeartbeatMs;

  let socket: WebSocketLike | null = null;
  let socketCleanup: (() => void) | null = null;
  let probeSocket: WebSocketLike | null = null;
  let probeCleanup: (() => void) | null = null;

  let handshakeTimer: ReturnType<typeof setTimeout> | null = null;
  let probeHandshakeTimer: ReturnType<typeof setTimeout> | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let cooldownTimer: ReturnType<typeof setTimeout> | null = null;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  let pongTimer: ReturnType<typeof setTimeout> | null = null;
  let attachedWin: RealtimeWsWindowLike | null = null;

  const setMode = (next: RealtimeTransportMode) => {
    if (mode === next) return;
    mode = next;
    for (const listener of [...modeListeners]) {
      try {
        listener(next);
      } catch {
        /* 单个监听方异常不得影响其他订阅方切换传输通道 */
      }
    }
  };

  const clearHandshakeTimer = () => {
    if (handshakeTimer !== null) {
      clearTimer(handshakeTimer);
      handshakeTimer = null;
    }
  };

  const clearProbeHandshakeTimer = () => {
    if (probeHandshakeTimer !== null) {
      clearTimer(probeHandshakeTimer);
      probeHandshakeTimer = null;
    }
  };

  const clearReconnectTimer = () => {
    if (reconnectTimer !== null) {
      clearTimer(reconnectTimer);
      reconnectTimer = null;
    }
  };

  const clearCooldownTimer = () => {
    if (cooldownTimer !== null) {
      clearTimer(cooldownTimer);
      cooldownTimer = null;
    }
    cooldownUntil = null;
  };

  const clearPongTimer = () => {
    if (pongTimer !== null) {
      clearTimer(pongTimer);
      pongTimer = null;
    }
  };

  const stopHeartbeat = () => {
    if (heartbeatTimer !== null) {
      clearIntervalFn(heartbeatTimer);
      heartbeatTimer = null;
    }
    clearPongTimer();
  };

  const closeActiveSocket = (code = 1000, reason = 'client_closed') => {
    clearHandshakeTimer();
    stopHeartbeat();
    const cleanup = socketCleanup;
    const current = socket;
    socketCleanup = null;
    socket = null;
    cleanup?.();
    if (current) {
      try {
        if (current.readyState === WS_READY_CONNECTING || current.readyState === WS_READY_OPEN) {
          current.close(code, reason);
        }
      } catch {
        /* ignore */
      }
    }
  };

  const closeProbeSocket = () => {
    clearProbeHandshakeTimer();
    const cleanup = probeCleanup;
    const current = probeSocket;
    probeCleanup = null;
    probeSocket = null;
    cleanup?.();
    if (current) {
      try {
        if (current.readyState === WS_READY_CONNECTING || current.readyState === WS_READY_OPEN) {
          current.close(1000, 'probe_aborted');
        }
      } catch {
        /* ignore */
      }
    }
  };

  const sendJson = (ws: WebSocketLike | null, payload: unknown): boolean => {
    if (!ws || ws.readyState !== WS_READY_OPEN) return false;
    try {
      ws.send(JSON.stringify(payload));
      return true;
    } catch {
      if (ws === socket) {
        handleActiveDisconnect(true, false);
      }
      return false;
    }
  };

  const buildSubscribePayload = (sub: InternalSubscription) => {
    if (sub.topic === 'global') {
      return {
        type: 'subscribe',
        subId: sub.subId,
        topic: 'global',
        channels: sub.channels
      };
    }
    if (sub.topic === 'session') {
      const after = sub.options.getAfter();
      const safeAfter = Number.isFinite(after) && after > 0 ? Math.trunc(after) : 0;
      return {
        type: 'subscribe',
        subId: sub.subId,
        topic: 'session',
        sessionId: sub.sessionId,
        ...(sub.nodeId ? { nodeId: sub.nodeId } : {}),
        after: safeAfter
      };
    }
    const after = sub.options.getAfter();
    const safeAfter = after !== undefined && Number.isFinite(after) && after >= 0 ? Math.floor(after) : undefined;
    return {
      type: 'subscribe',
      subId: sub.subId,
      topic: 'board',
      ...(sub.boardId ? { boardId: sub.boardId } : {}),
      ...(safeAfter !== undefined ? { after: safeAfter } : {})
    };
  };

  const sendSubscribe = (sub: InternalSubscription, isReconnectCycle: boolean) => {
    if (!socket || socket.readyState !== WS_READY_OPEN) return;
    const wasSubscribed = sub.hasBeenSubscribed;
    if (sendJson(socket, buildSubscribePayload(sub))) {
      sub.hasBeenSubscribed = true;
      if (isReconnectCycle && wasSubscribed) {
        try {
          sub.options.onReconnect?.();
        } catch {
          /* ignore */
        }
      }
    }
  };

  const startHeartbeat = () => {
    stopHeartbeat();
    const interval = activeHeartbeatMs;
    if (interval <= 0 || !socket || disposed || denied) return;
    heartbeatTimer = setIntervalFn(() => {
      if (!socket || socket.readyState !== WS_READY_OPEN || disposed || denied) {
        stopHeartbeat();
        return;
      }
      if (pongTimer !== null) return;
      if (!sendJson(socket, { type: 'ping', ts: now() })) return;
      pongTimer = setTimer(() => {
        pongTimer = null;
        if (!socket || disposed || denied) return;
        const stale = socket;
        try {
          stale.close(4000, 'heartbeat_timeout');
        } catch {
          /* ignore */
        }
        // 某些受限实现中对半开 socket 调用 close 不会立即触发 close 事件，主动推进重连
        if (socket === stale) {
          handleActiveDisconnect(true);
        }
      }, pongTimeoutMs);
    }, interval);
  };

  const handleServerMessage = (rawData: unknown) => {
    clearPongTimer();
    if (typeof rawData !== 'string' || !rawData) return;
    let frame: ServerFrame;
    try {
      frame = JSON.parse(rawData) as ServerFrame;
    } catch {
      return;
    }
    if (!frame || typeof frame !== 'object' || typeof frame.type !== 'string') return;
    receivedFrameOnActiveSocket = true;

    if (frame.type === 'hello') {
      if (typeof frame.heartbeatMs === 'number' && Number.isFinite(frame.heartbeatMs) && frame.heartbeatMs > 0) {
        // 客户端应用层 ping 略宽于服务端原生 ping，确保双向保活又不产生冗余流量
        const nextInterval = Math.max(1_000, Math.min(60_000, frame.heartbeatMs));
        if (defaultHeartbeatMs === DEFAULT_HEARTBEAT_INTERVAL_MS && nextInterval !== activeHeartbeatMs) {
          activeHeartbeatMs = Math.max(nextInterval, DEFAULT_HEARTBEAT_INTERVAL_MS);
        }
      }
      return;
    }

    if (frame.type === 'pong' || frame.type === 'unsubscribed') return;

    const subId = typeof frame.subId === 'string' ? frame.subId : '';
    if (!subId) return;
    const sub = subscriptions.get(subId);
    if (!sub) return;

    if (frame.type === 'subscribed') {
      if (sub.topic === 'global') {
        sub.options.onSubscribed?.(Array.isArray(frame.channels) ? frame.channels : sub.channels);
      } else if (sub.topic === 'session') {
        sub.options.onSubscribed?.(typeof frame.after === 'number' ? frame.after : 0);
      } else if (sub.topic === 'board') {
        sub.options.onSubscribed?.();
      }
      return;
    }

    if (frame.type === 'error') {
      if (sub.topic === 'session' || sub.topic === 'board') {
        sub.options.onError?.(frame.code ?? 'WS_ERROR', frame.message ?? 'WebSocket subscription error');
      }
      return;
    }

    if (frame.type === 'event') {
      framesReceived += 1;
      if (sub.topic === 'global' && typeof frame.channel === 'string' && typeof frame.event === 'string') {
        sub.options.onFrame({
          channel: frame.channel,
          event: frame.event,
          ...(typeof frame.id === 'string' ? { id: frame.id } : {}),
          data: frame.data
        });
      } else if (sub.topic === 'session' && typeof frame.event === 'string') {
        sub.options.onEvent(
          frame.event,
          frame.data,
          typeof frame.seq === 'number' ? frame.seq : undefined
        );
      } else if (sub.topic === 'board' && typeof frame.event === 'string') {
        sub.options.onEvent(
          frame.event,
          frame.data,
          typeof frame.id === 'string' ? frame.id : undefined,
          typeof frame.seq === 'number' ? frame.seq : undefined
        );
      }
    }
  };

  const scheduleCooldownProbe = (overrideDelayMs?: number) => {
    clearCooldownTimer();
    if (disposed || denied || suspendedByPageHide || subscriptions.size === 0) return;
    const createWs = resolveCreateWs();
    const url = resolveUrl();
    if (!createWs || !url) return;

    const delay = Math.max(500, overrideDelayMs ?? currentCooldownMs);
    cooldownUntil = now() + delay;
    if (overrideDelayMs === undefined) {
      persistCooldown(url, cooldownUntil, fallbackReason);
    }
    cooldownTimer = setTimer(() => {
      cooldownTimer = null;
      cooldownUntil = null;
      if (disposed || denied || suspendedByPageHide || subscriptions.size === 0 || mode !== 'sse-fallback') return;
      const doc = resolveDoc();
      if (doc?.visibilityState === 'hidden') {
        // 后台页不在冷却到期时盲目探活，延后一轮以免无谓消耗
        scheduleCooldownProbe();
        return;
      }
      runCooldownProbe();
    }, delay);
  };

  const enterSseFallback = (
    reason: RealtimeWsFallbackReason,
    scheduleProbe: boolean,
    overrideCooldownMs?: number
  ) => {
    closeActiveSocket(1000, 'sse_fallback');
    closeProbeSocket();
    clearReconnectTimer();
    fallbackReason = reason;
    setMode('sse-fallback');
    if (scheduleProbe) {
      scheduleCooldownProbe(overrideCooldownMs);
    } else {
      clearCooldownTimer();
    }
  };

  const scheduleReconnect = () => {
    clearReconnectTimer();
    if (disposed || denied || suspendedByPageHide || subscriptions.size === 0) {
      if (subscriptions.size === 0) setMode('idle');
      return;
    }
    const delay = Math.min(initialReconnectDelayMs * 2 ** reconnectAttempts, maxReconnectDelayMs);
    reconnectAttempts += 1;
    setMode('ws-reconnecting');
    reconnectTimer = setTimer(() => {
      reconnectTimer = null;
      if (disposed || denied || suspendedByPageHide || subscriptions.size === 0) return;
      openPrimarySocket(true);
    }, delay);
  };

  const handleActiveDisconnect = (wasOpen: boolean, timeoutFailure = false) => {
    const aliveMs = wasOpen && activeOpenedAt > 0 ? Math.max(0, now() - activeOpenedAt) : 0;
    const gotServerFrame = receivedFrameOnActiveSocket;
    activeOpenedAt = 0;
    receivedFrameOnActiveSocket = false;
    closeActiveSocket(1000, 'disconnected');
    if (disposed || denied || suspendedByPageHide) return;
    if (subscriptions.size === 0) {
      setMode('idle');
      return;
    }

    if (!wasOpen) {
      consecutiveHandshakeFailures += 1;
      if (!everSucceeded) {
        // 首次建连即握手失败（如老旧反代未开启 Upgrade: websocket）：立即静默降级至 #211 SSE！
        enterSseFallback(timeoutFailure ? 'handshake_timeout' : 'handshake_failed', true);
        return;
      }
      if (consecutiveHandshakeFailures >= maxReconnectHandshakeFailures) {
        // 曾经可用但连续多次重连握手失败：降级至 SSE 并进入冷却期
        enterSseFallback('reconnect_exhausted', true);
        return;
      }
    } else {
      // 防反代「先 101 建连后立即踢断 / 黑洞不回帧」死循环：
      // 若连接未收到任何协议帧或存活短于 minHealthyConnectionMs，则计入不稳定断连次数，达到上限自动退化为 #211 SSE。
      const healthy = gotServerFrame && (minHealthyConnectionMs === 0 || aliveMs >= minHealthyConnectionMs);
      if (healthy) {
        consecutiveUnhealthyDrops = 0;
      } else {
        consecutiveUnhealthyDrops += 1;
        if (consecutiveUnhealthyDrops >= maxUnstableDrops) {
          enterSseFallback('unstable_connection', true);
          return;
        }
      }
    }

    scheduleReconnect();
  };

  const bindActiveSocket = (ws: WebSocketLike, alreadyOpen: boolean, isReconnectCycle: boolean) => {
    let opened = alreadyOpen;
    let settledClose = false;

    const onOpen = () => {
      if (socket !== ws || disposed || denied) return;
      opened = true;
      activeOpenedAt = now();
      receivedFrameOnActiveSocket = false;
      clearHandshakeTimer();
      everSucceeded = true;
      fallbackReason = null;
      reconnectAttempts = 0;
      consecutiveHandshakeFailures = 0;
      currentCooldownMs = initialFallbackCooldownMs;
      clearCooldownTimer();
      clearPersistedCooldown();
      setMode('ws');
      for (const sub of [...subscriptions.values()]) {
        sendSubscribe(sub, isReconnectCycle);
      }
      startHeartbeat();
    };

    const onMessage = (event: Event) => {
      if (socket !== ws || disposed || denied) return;
      handleServerMessage((event as MessageEvent).data);
    };

    const onClose = () => {
      if (settledClose || socket !== ws) return;
      settledClose = true;
      handleActiveDisconnect(opened, false);
    };

    const onError = () => {
      if (settledClose || socket !== ws) return;
      if (!opened) {
        // 握手阶段报错：某些实现紧接着触发 close，这里直接收敛为一次握手失败处理
        settledClose = true;
        handleActiveDisconnect(false, false);
      }
    };

    ws.addEventListener('open', onOpen);
    ws.addEventListener('message', onMessage);
    ws.addEventListener('close', onClose);
    ws.addEventListener('error', onError);

    socket = ws;
    socketCleanup = () => {
      ws.removeEventListener('open', onOpen);
      ws.removeEventListener('message', onMessage);
      ws.removeEventListener('close', onClose);
      ws.removeEventListener('error', onError);
    };

    if (alreadyOpen) {
      onOpen();
    } else {
      clearHandshakeTimer();
      handshakeTimer = setTimer(() => {
        handshakeTimer = null;
        if (settledClose || socket !== ws || opened) return;
        settledClose = true;
        handleActiveDisconnect(false, true);
      }, handshakeTimeoutMs);
    }
  };

  const openPrimarySocket = (isReconnectCycle: boolean) => {
    if (disposed || denied || suspendedByPageHide || subscriptions.size === 0) return;
    closeActiveSocket(1000, 'replacing');
    closeProbeSocket();
    clearReconnectTimer();

    const createWs = resolveCreateWs();
    if (!createWs) {
      enterSseFallback('unsupported', false);
      return;
    }
    const url = resolveUrl();
    if (!url) {
      enterSseFallback('invalid_url', false);
      return;
    }

    // 若同源另一标签页刚探测到 WS 被代理拦截/不可用且仍在冷却期内，本标签页零延迟直接走 #211 SSE，避免重复卡顿握手
    if (!isReconnectCycle) {
      const persisted = readPersistedCooldownRemaining(url);
      if (persisted) {
        enterSseFallback(persisted.reason, true, persisted.remainingMs);
        return;
      }
    }

    setMode(isReconnectCycle ? 'ws-reconnecting' : 'ws-connecting');
    let ws: WebSocketLike;
    try {
      ws = createWs(url);
    } catch {
      handleActiveDisconnect(false, false);
      return;
    }
    bindActiveSocket(ws, ws.readyState === WS_READY_OPEN, isReconnectCycle);
  };

  const runCooldownProbe = () => {
    if (disposed || denied || suspendedByPageHide || subscriptions.size === 0 || mode !== 'sse-fallback') return;
    closeProbeSocket();
    const createWs = resolveCreateWs();
    const url = resolveUrl();
    if (!createWs || !url) return;

    let ws: WebSocketLike;
    try {
      ws = createWs(url);
    } catch {
      currentCooldownMs = Math.min(currentCooldownMs * 2, maxFallbackCooldownMs);
      scheduleCooldownProbe();
      return;
    }

    let settled = false;
    const failProbe = () => {
      if (settled || probeSocket !== ws) return;
      settled = true;
      closeProbeSocket();
      currentCooldownMs = Math.min(currentCooldownMs * 2, maxFallbackCooldownMs);
      scheduleCooldownProbe();
    };

    const succeedProbe = () => {
      if (settled || probeSocket !== ws) return;
      settled = true;
      clearProbeHandshakeTimer();
      const cleanup = probeCleanup;
      probeCleanup = null;
      probeSocket = null;
      cleanup?.();
      // 探活成功：平滑升级回 WS，SSE 订阅方收到 modeChange('ws') 后自动关闭 EventSource
      bindActiveSocket(ws, true, true);
    };

    ws.addEventListener('open', succeedProbe);
    ws.addEventListener('error', failProbe);
    ws.addEventListener('close', failProbe);

    probeSocket = ws;
    probeCleanup = () => {
      ws.removeEventListener('open', succeedProbe);
      ws.removeEventListener('error', failProbe);
      ws.removeEventListener('close', failProbe);
    };

    if (ws.readyState === WS_READY_OPEN) {
      succeedProbe();
      return;
    }

    probeHandshakeTimer = setTimer(() => {
      probeHandshakeTimer = null;
      failProbe();
    }, handshakeTimeoutMs);
  };

  const onAccessDenied = () => {
    denied = true;
    clearReconnectTimer();
    clearCooldownTimer();
    closeProbeSocket();
    closeActiveSocket(1000, 'access_denied');
    setMode('idle');
  };

  const onOnline = () => {
    if (disposed || denied || suspendedByPageHide || subscriptions.size === 0) return;
    if (mode === 'ws-reconnecting') {
      reconnectAttempts = 0;
      openPrimarySocket(true);
    }
  };

  const onPageHide = () => {
    suspendedByPageHide = true;
    clearReconnectTimer();
    clearCooldownTimer();
    closeProbeSocket();
    closeActiveSocket(1000, 'pagehide');
  };

  const onPageShow = (event: Event) => {
    const persisted = Boolean((event as PageTransitionEvent).persisted);
    if (!suspendedByPageHide && !persisted) return;
    suspendedByPageHide = false;
    if (disposed || denied || subscriptions.size === 0) return;
    if (mode === 'sse-fallback') {
      scheduleCooldownProbe();
    } else {
      openPrimarySocket(true);
    }
  };

  const attachWindowListeners = () => {
    const win = resolveWin();
    if (attachedWin || !win) return;
    attachedWin = win;
    win.addEventListener('agentdock:web-access-denied', onAccessDenied);
    win.addEventListener('online', onOnline);
    win.addEventListener('pagehide', onPageHide);
    win.addEventListener('pageshow', onPageShow);
  };

  const detachWindowListeners = () => {
    suspendedByPageHide = false;
    if (!attachedWin) return;
    const win = attachedWin;
    attachedWin = null;
    win.removeEventListener('agentdock:web-access-denied', onAccessDenied);
    win.removeEventListener('online', onOnline);
    win.removeEventListener('pagehide', onPageHide);
    win.removeEventListener('pageshow', onPageShow);
  };

  const ensureStarted = () => {
    if (disposed || denied || suspendedByPageHide || subscriptions.size === 0) return;
    attachWindowListeners();
    if (mode === 'ws' || mode === 'ws-connecting' || mode === 'ws-reconnecting') return;
    if (mode === 'sse-fallback') {
      if (cooldownTimer === null && probeSocket === null && fallbackReason !== 'unsupported' && fallbackReason !== 'invalid_url') {
        scheduleCooldownProbe();
      }
      return;
    }
    openPrimarySocket(false);
  };

  const registerSubscription = (sub: InternalSubscription): (() => void) => {
    subscriptions.set(sub.subId, sub);
    if (mode === 'ws' && socket && socket.readyState === WS_READY_OPEN) {
      sendSubscribe(sub, false);
    } else {
      ensureStarted();
    }

    let unsubscribed = false;
    return () => {
      if (unsubscribed) return;
      unsubscribed = true;
      subscriptions.delete(sub.subId);
      if (socket && socket.readyState === WS_READY_OPEN) {
        sendJson(socket, { type: 'unsubscribe', subId: sub.subId });
      }
      if (subscriptions.size === 0) {
        clearReconnectTimer();
        clearCooldownTimer();
        closeProbeSocket();
        closeActiveSocket(1000, 'no_subscribers');
        detachWindowListeners();
        if (mode !== 'sse-fallback') {
          setMode('idle');
        }
      }
    };
  };

  return {
    isAvailable() {
      return Boolean(resolveCreateWs() && resolveUrl());
    },

    getMode: () => mode,

    getDiagnostics(): RealtimeWsDiagnostics {
      const wsUrl = resolveUrl();
      const available = Boolean(resolveCreateWs() && wsUrl);
      return {
        mode,
        available,
        connected: Boolean(socket && socket.readyState === WS_READY_OPEN),
        wsUrl,
        everSucceeded,
        fallbackReason,
        cooldownUntil,
        activeSubscriptions: subscriptions.size,
        reconnectAttempts,
        consecutiveHandshakeFailures,
        framesReceived,
        denied
      };
    },

    onModeChange(listener) {
      modeListeners.add(listener);
      return () => {
        modeListeners.delete(listener);
      };
    },

    subscribeGlobal(options) {
      const subId = `global_${nextSubSeq++}`;
      const channels = options.channels?.length ? [...options.channels] : [...ALL_GLOBAL_CHANNELS];
      return registerSubscription({
        subId,
        topic: 'global',
        channels,
        hasBeenSubscribed: false,
        options
      });
    },

    subscribeSession(options) {
      const subId = `session_${nextSubSeq++}`;
      return registerSubscription({
        subId,
        topic: 'session',
        sessionId: options.sessionId,
        ...(options.nodeId ? { nodeId: options.nodeId } : {}),
        hasBeenSubscribed: false,
        options
      });
    },

    subscribeBoard(options) {
      const subId = `board_${nextSubSeq++}`;
      return registerSubscription({
        subId,
        topic: 'board',
        ...(options.boardId ? { boardId: options.boardId } : {}),
        hasBeenSubscribed: false,
        options
      });
    },

    reconnectNow() {
      if (disposed || denied || subscriptions.size === 0) return;
      suspendedByPageHide = false;
      currentCooldownMs = initialFallbackCooldownMs;
      reconnectAttempts = 0;
      consecutiveHandshakeFailures = 0;
      consecutiveUnhealthyDrops = 0;
      clearCooldownTimer();
      clearPersistedCooldown();
      openPrimarySocket(everSucceeded);
    },

    dispose() {
      if (disposed) return;
      disposed = true;
      subscriptions.clear();
      modeListeners.clear();
      clearReconnectTimer();
      clearCooldownTimer();
      closeProbeSocket();
      closeActiveSocket(1000, 'disposed');
      detachWindowListeners();
      mode = 'idle';
    }
  };
}

let singleton: RealtimeWsClient | null = null;

export function getRealtimeWsClient(): RealtimeWsClient {
  if (!singleton) {
    singleton = createRealtimeWsClient();
    if (typeof window !== 'undefined') {
      (window as unknown as { __agentdockRealtimeDiagnostics?: () => RealtimeWsDiagnostics }).__agentdockRealtimeDiagnostics = () =>
        singleton!.getDiagnostics();
    }
  }
  return singleton;
}

/** 仅测试用：重置模块级单例，避免跨用例污染状态。 */
export function resetRealtimeWsClientForTest(): void {
  if (singleton) {
    singleton.dispose();
    singleton = null;
  }
}
