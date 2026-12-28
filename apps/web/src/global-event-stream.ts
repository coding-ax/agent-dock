/**
 * 全局多路复用 SSE 连接管理器（#25 / #211）：
 *
 * - 将 notifications / themes / locale / nodes 4 条常驻流合并为单条 `/api/events/stream?channels=...` 连接；
 * - 支持同源跨标签页共享（仅 1 个 leader 标签页维持 HTTP SSE，并通过 BroadcastChannel 实时扇出给所有 follower）：
 *   1. Secure Context（HTTPS / localhost）：优先使用 Web Locks + BroadcastChannel 选主；
 *   2. 非 Secure Context（如 `http://<LAN-IP>:<port>`，`navigator.locks` 不可用）：自动切换为
 *      BroadcastChannel + localStorage 租约心跳选主（含单调 epoch、可见标签页优先接管、后台节流防脑裂与
 *      leader 关闭/崩溃快速故障转移），彻底避免多标签页静默退化为 direct 模式耗尽 HTTP/1.1 6 连接池；
 *   3. 极端受限环境（既无 Web Locks 又无 BroadcastChannel）：回退为单标签页内引用计数共享，并接入后台挂起释放；
 * - 汇总本标签页所有活跃 EventSource 计数（global / session / board），供排障与验收观测。
 */

import {
  getRealtimeWsClient,
  type RealtimeTransportMode,
  type RealtimeWsClient
} from './realtime-ws-client';
import {
  createVisibilitySuspendController,
  type VisibilityDocumentLike,
  type VisibilitySuspendController
} from './visibility-suspend';

export type GlobalEventChannel = 'notifications' | 'themes' | 'locale' | 'nodes';

export interface GlobalEventFrame {
  channel: GlobalEventChannel;
  event: string;
  id?: string;
  data: unknown;
}

export type GlobalEventListener = (frame: GlobalEventFrame) => void;
export type GlobalStreamRole = 'idle' | 'leader' | 'follower' | 'direct' | 'ws';
export type GlobalStreamElectionMode = 'none' | 'web-locks' | 'lease' | 'direct';
export type GlobalStreamTransport = 'idle' | 'ws' | 'sse';

export interface GlobalEventStreamDiagnostics {
  role: GlobalStreamRole;
  electionMode: GlobalStreamElectionMode;
  transport: GlobalStreamTransport;
  wsMode?: RealtimeTransportMode;
  wsUrl?: string | null;
  wsSubscriptions?: number;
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

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface GlobalEventStreamDeps {
  realtimeClient?: RealtimeWsClient | null;
  createEventSource?: (url: string) => EventSourceLike;
  createBroadcastChannel?: ((name: string) => BroadcastChannelLike) | null;
  locks?: LockManagerLike | null;
  storage?: StorageLike | null;
  doc?: VisibilityDocumentLike | null;
  windowTarget?: Pick<Window, 'addEventListener' | 'removeEventListener'> | null;
  streamUrl?: string;
  channelName?: string;
  lockName?: string;
  leaseKey?: string;
  tabId?: string;
  leaseTtlMs?: number;
  leaseHeartbeatMs?: number;
  claimVerifyMs?: number;
  pingTimeoutMs?: number;
  hiddenFailoverDelayMs?: number;
  directHiddenSuspendGraceMs?: number;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (timer: ReturnType<typeof setTimeout>) => void;
  setIntervalFn?: (fn: () => void, ms: number) => ReturnType<typeof setInterval>;
  clearIntervalFn?: (timer: ReturnType<typeof setInterval>) => void;
}

interface GlobalSseLease {
  tabId: string;
  epoch: number;
  visible: boolean;
  updatedAt: number;
  expiresAt: number;
}

type BroadcastMessage =
  | { type: 'frame'; frame: GlobalEventFrame; senderId?: string; epoch?: number }
  | { type: 'denied'; senderId?: string }
  | { type: 'leader-announce'; tabId: string; epoch: number; visible: boolean; expiresAt: number }
  | { type: 'leader-release'; tabId: string; epoch: number }
  | { type: 'leader-ping'; fromTabId: string; requestId: string; visible: boolean }
  | { type: 'leader-pong'; tabId: string; epoch: number; visible: boolean; expiresAt: number; replyTo?: string }
  | { type: 'yield-request'; fromTabId: string; fromVisible: boolean; currentEpoch: number };

export const DEFAULT_GLOBAL_EVENT_STREAM_URL = '/api/events/stream?channels=notifications,themes,locale,nodes';
const DEFAULT_CHANNEL_NAME = 'agentdock:global-sse:v1';
const DEFAULT_LOCK_NAME = 'agentdock:global-sse-leader:v1';
const DEFAULT_LEASE_KEY = 'agentdock:global-sse-lease:v1';
const DEFAULT_LEASE_HEARTBEAT_MS = 2_500;
const DEFAULT_LEASE_TTL_MS = 9_000;
const DEFAULT_CLAIM_VERIFY_MS = 120;
const DEFAULT_PING_TIMEOUT_MS = 600;
const DEFAULT_HIDDEN_FAILOVER_DELAY_MS = 80;
const DEFAULT_DIRECT_HIDDEN_SUSPEND_GRACE_MS = 60_000;

let nextFallbackTabSeq = 1;

function createTabId(): string {
  const seq = nextFallbackTabSeq++;
  const rand = Math.random().toString(36).slice(2, 10);
  return `tab_${Date.now().toString(36)}_${seq.toString(36)}_${rand}`;
}

function parseLease(raw: string | null): GlobalSseLease | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<GlobalSseLease> | null;
    if (
      !parsed
      || typeof parsed !== 'object'
      || typeof parsed.tabId !== 'string'
      || !parsed.tabId
      || typeof parsed.epoch !== 'number'
      || !Number.isFinite(parsed.epoch)
      || typeof parsed.visible !== 'boolean'
      || typeof parsed.updatedAt !== 'number'
      || !Number.isFinite(parsed.updatedAt)
      || typeof parsed.expiresAt !== 'number'
      || !Number.isFinite(parsed.expiresAt)
    ) {
      return null;
    }
    return {
      tabId: parsed.tabId,
      epoch: Math.trunc(parsed.epoch),
      visible: parsed.visible,
      updatedAt: parsed.updatedAt,
      expiresAt: parsed.expiresAt
    };
  } catch {
    return null;
  }
}

/**
 * 确定性全序比较器：保证并发选主与脑裂收敛时，任意两标签页对胜负得出完全一致结论。
 * 优先级：更大 epoch > 可见标签页 > 字典序更小的 tabId。
 */
function compareLeaderCandidate(
  a: { tabId: string; epoch: number; visible: boolean },
  b: { tabId: string; epoch: number; visible: boolean }
): number {
  if (a.tabId === b.tabId) return 0;
  if (a.epoch !== b.epoch) return a.epoch - b.epoch;
  if (a.visible !== b.visible) return a.visible ? 1 : -1;
  return a.tabId < b.tabId ? 1 : -1;
}

export interface GlobalEventStreamManager {
  subscribe(channel: GlobalEventChannel, listener: GlobalEventListener): () => void;
  trackExternalStream(kind: 'session' | 'board', delta: 1 | -1): void;
  getDiagnostics(): GlobalEventStreamDiagnostics;
  dispose(): void;
}

export function createGlobalEventStreamManager(deps: GlobalEventStreamDeps = {}): GlobalEventStreamManager {
  const listeners = new Map<GlobalEventChannel, Set<GlobalEventListener>>();
  const streamUrl = deps.streamUrl ?? DEFAULT_GLOBAL_EVENT_STREAM_URL;
  const channelName = deps.channelName ?? DEFAULT_CHANNEL_NAME;
  const lockName = deps.lockName ?? DEFAULT_LOCK_NAME;
  const leaseKey = deps.leaseKey ?? DEFAULT_LEASE_KEY;
  const myTabId = deps.tabId ?? createTabId();
  const leaseHeartbeatMs = deps.leaseHeartbeatMs ?? DEFAULT_LEASE_HEARTBEAT_MS;
  const leaseTtlMs = deps.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS;
  const claimVerifyMs = deps.claimVerifyMs ?? DEFAULT_CLAIM_VERIFY_MS;
  const pingTimeoutMs = deps.pingTimeoutMs ?? DEFAULT_PING_TIMEOUT_MS;
  const hiddenFailoverDelayMs = deps.hiddenFailoverDelayMs ?? DEFAULT_HIDDEN_FAILOVER_DELAY_MS;
  const directHiddenSuspendGraceMs = deps.directHiddenSuspendGraceMs ?? DEFAULT_DIRECT_HIDDEN_SUSPEND_GRACE_MS;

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

  const resolveWin = () => (deps.windowTarget !== undefined
    ? deps.windowTarget
    : (typeof window !== 'undefined' ? window : null));

  const resolveDoc = (): VisibilityDocumentLike | null => (deps.doc !== undefined
    ? deps.doc
    : (typeof document !== 'undefined' ? document : null));

  const resolveCreateEs = (): ((url: string) => EventSourceLike) | undefined => (deps.createEventSource
    ?? (typeof EventSource !== 'undefined' ? (url: string) => new EventSource(url) : undefined));

  const resolveCreateBc = (): ((name: string) => BroadcastChannelLike) | null => {
    if (deps.createBroadcastChannel !== undefined) return deps.createBroadcastChannel;
    return typeof BroadcastChannel !== 'undefined' ? (name: string) => new BroadcastChannel(name) : null;
  };

  const resolveLocks = (): LockManagerLike | null => (deps.locks !== undefined
    ? deps.locks
    : (typeof navigator !== 'undefined' && navigator.locks && typeof navigator.locks.request === 'function'
        ? (navigator.locks as unknown as LockManagerLike)
        : null));

  const resolveStorage = (): StorageLike | null => {
    if (deps.storage !== undefined) return deps.storage;
    try {
      if (typeof window !== 'undefined' && window.localStorage) return window.localStorage;
      if (typeof localStorage !== 'undefined') return localStorage;
    } catch {
      return null;
    }
    return null;
  };

  const realtimeClient = deps.realtimeClient ?? null;
  let managedActive = false;
  let active = false;
  let denied = false;
  let role: GlobalStreamRole = 'idle';
  let electionMode: GlobalStreamElectionMode = 'none';
  let transportMode: GlobalStreamTransport = 'idle';
  let wsUnsub: (() => void) | null = null;
  let wsModeUnsub: (() => void) | null = null;
  let eventSource: EventSourceLike | null = null;
  let channel: BroadcastChannelLike | null = null;
  let lockAbort: AbortController | null = null;
  let releaseLeader: (() => void) | null = null;
  let directVisibility: VisibilitySuspendController | null = null;
  let framesReceived = 0;
  let sessionEventSources = 0;
  let boardEventSources = 0;
  let attachedWin: Pick<Window, 'addEventListener' | 'removeEventListener'> | null = null;
  let attachedDoc: VisibilityDocumentLike | null = null;
  let leaseStorage: StorageLike | null = null;
  let storageUsable = false;

  // Lease election runtime state
  let leaderEpoch = 0;
  let highestEpoch = 0;
  let knownLeader: GlobalSseLease | null = null;
  let lastLeaderActivityAt = 0;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  let watchdogTimer: ReturnType<typeof setInterval> | null = null;
  let confirmTimer: ReturnType<typeof setTimeout> | null = null;
  let claimTimer: ReturnType<typeof setTimeout> | null = null;
  let pingTimer: ReturnType<typeof setTimeout> | null = null;
  let pingSeq = 0;

  const isDocVisible = (): boolean => {
    const doc = attachedDoc ?? resolveDoc();
    return !doc || doc.visibilityState !== 'hidden';
  };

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

  const postMessageSafe = (msg: BroadcastMessage) => {
    if (!channel) return;
    try {
      channel.postMessage(msg);
    } catch {
      /* ignore closed BroadcastChannel */
    }
  };

  const readLease = (): GlobalSseLease | null => {
    if (!leaseStorage || !storageUsable) return null;
    try {
      return parseLease(leaseStorage.getItem(leaseKey));
    } catch {
      storageUsable = false;
      return null;
    }
  };

  const writeLease = (lease: GlobalSseLease): boolean => {
    if (!leaseStorage || !storageUsable) return false;
    try {
      leaseStorage.setItem(leaseKey, JSON.stringify(lease));
      return true;
    } catch {
      storageUsable = false;
      return false;
    }
  };

  const clearOwnLease = () => {
    if (!leaseStorage || !storageUsable) return;
    try {
      const current = parseLease(leaseStorage.getItem(leaseKey));
      if (current && current.tabId === myTabId) {
        leaseStorage.removeItem(leaseKey);
      }
    } catch {
      storageUsable = false;
    }
  };

  const clearLeaseTimers = () => {
    if (heartbeatTimer !== null) {
      clearIntervalFn(heartbeatTimer);
      heartbeatTimer = null;
    }
    if (watchdogTimer !== null) {
      clearIntervalFn(watchdogTimer);
      watchdogTimer = null;
    }
    if (confirmTimer !== null) {
      clearTimer(confirmTimer);
      confirmTimer = null;
    }
    if (claimTimer !== null) {
      clearTimer(claimTimer);
      claimTimer = null;
    }
    if (pingTimer !== null) {
      clearTimer(pingTimer);
      pingTimer = null;
    }
  };

  const clearPingTimer = () => {
    if (pingTimer !== null) {
      clearTimer(pingTimer);
      pingTimer = null;
    }
  };

  const clearClaimTimer = () => {
    if (claimTimer !== null) {
      clearTimer(claimTimer);
      claimTimer = null;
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
        postMessageSafe({
          type: 'frame',
          frame,
          senderId: myTabId,
          ...(electionMode === 'lease' ? { epoch: leaderEpoch } : {})
        });
      }
    };

    es.addEventListener('mux', onMux as EventListener);
  };

  const selfCandidate = () => ({
    tabId: myTabId,
    epoch: leaderEpoch,
    visible: isDocVisible()
  });

  const buildSelfLease = (epoch: number): GlobalSseLease => {
    const ts = now();
    return {
      tabId: myTabId,
      epoch,
      visible: isDocVisible(),
      updatedAt: ts,
      expiresAt: ts + leaseTtlMs
    };
  };

  const ensureFollowerWatchdog = () => {
    if (watchdogTimer !== null || !active || denied || electionMode !== 'lease') return;
    watchdogTimer = setIntervalFn(() => {
      if (!active || denied || electionMode !== 'lease' || role !== 'follower') return;
      const currentTs = now();
      const stored = storageUsable ? readLease() : knownLeader;

      if (!stored) {
        if (storageUsable) {
          claimLeadership(highestEpoch + 1);
        } else if (pingTimer === null) {
          sendLeaderProbe(claimVerifyMs);
        }
        return;
      }

      highestEpoch = Math.max(highestEpoch, stored.epoch);
      knownLeader = stored;

      if (stored.expiresAt <= currentTs) {
        if (!isDocVisible() && !stored.visible) {
          // 双方均处后台时先发一次探活：若原 leader 仅是被浏览器节流定时器而非崩溃，
          // BroadcastChannel 会立刻唤醒它续租，避免无谓的 SSE 抖动重连。
          if (pingTimer === null) {
            sendLeaderProbe(pingTimeoutMs, stored.updatedAt, stored.epoch);
          }
        } else {
          claimLeadership(Math.max(highestEpoch, stored.epoch) + 1);
        }
        return;
      }

      if (isDocVisible() && !stored.visible) {
        requestHiddenLeaderYield(stored);
        return;
      }

      if (currentTs - lastLeaderActivityAt > leaseTtlMs && pingTimer === null) {
        sendLeaderProbe(pingTimeoutMs, stored.updatedAt, stored.epoch);
      }
    }, leaseHeartbeatMs);
  };

  const demoteToFollower = (peer?: GlobalSseLease | null) => {
    closeEventSource();
    if (heartbeatTimer !== null) {
      clearIntervalFn(heartbeatTimer);
      heartbeatTimer = null;
    }
    if (confirmTimer !== null) {
      clearTimer(confirmTimer);
      confirmTimer = null;
    }
    clearOwnLease();
    role = 'follower';
    if (peer) {
      knownLeader = peer;
      highestEpoch = Math.max(highestEpoch, peer.epoch);
      lastLeaderActivityAt = now();
    }
    ensureFollowerWatchdog();
  };

  const abdicateLeadership = (keepActive: boolean) => {
    const prevEpoch = leaderEpoch;
    closeEventSource();
    if (heartbeatTimer !== null) {
      clearIntervalFn(heartbeatTimer);
      heartbeatTimer = null;
    }
    if (confirmTimer !== null) {
      clearTimer(confirmTimer);
      confirmTimer = null;
    }
    clearOwnLease();
    postMessageSafe({ type: 'leader-release', tabId: myTabId, epoch: prevEpoch });
    if (keepActive && active && !denied && electionMode === 'lease') {
      role = 'follower';
      knownLeader = null;
      ensureFollowerWatchdog();
    }
  };

  const sendLeaderProbe = (timeoutMs: number, expectedUpdatedAt?: number, observedEpoch = highestEpoch) => {
    if (!active || denied || electionMode !== 'lease' || role !== 'follower') return;
    clearPingTimer();
    const requestId = `${myTabId}:${++pingSeq}`;
    postMessageSafe({
      type: 'leader-ping',
      fromTabId: myTabId,
      requestId,
      visible: isDocVisible()
    });
    pingTimer = setTimer(() => {
      pingTimer = null;
      if (!active || denied || electionMode !== 'lease' || role !== 'follower') return;
      const latest = storageUsable ? readLease() : knownLeader;
      const ts = now();
      if (latest && latest.tabId !== myTabId) {
        highestEpoch = Math.max(highestEpoch, latest.epoch);
        // 若探活期间 lease 已被刷新且未过期（或新 leader 已是可见页），说明有健康 leader 在线，放弃抢占。
        const refreshed = expectedUpdatedAt !== undefined && latest.updatedAt > expectedUpdatedAt;
        if (latest.expiresAt > ts && refreshed && (latest.visible || !isDocVisible())) {
          knownLeader = latest;
          lastLeaderActivityAt = ts;
          return;
        }
      }
      claimLeadership(Math.max(highestEpoch, observedEpoch, latest?.epoch ?? 0) + 1);
    }, timeoutMs);
  };

  const requestHiddenLeaderYield = (target: GlobalSseLease) => {
    if (!active || denied || electionMode !== 'lease' || role !== 'follower') return;
    postMessageSafe({
      type: 'yield-request',
      fromTabId: myTabId,
      fromVisible: true,
      currentEpoch: target.epoch
    });
    if (pingTimer === null) {
      const baselineUpdatedAt = target.updatedAt;
      pingTimer = setTimer(() => {
        pingTimer = null;
        if (!active || denied || electionMode !== 'lease' || role !== 'follower' || !isDocVisible()) return;
        const latest = storageUsable ? readLease() : knownLeader;
        if (latest && latest.tabId !== myTabId && latest.expiresAt > now() && latest.visible) {
          knownLeader = latest;
          lastLeaderActivityAt = now();
          return;
        }
        if (latest && latest.tabId !== myTabId && latest.updatedAt > baselineUpdatedAt && latest.visible) {
          knownLeader = latest;
          lastLeaderActivityAt = now();
          return;
        }
        claimLeadership(Math.max(highestEpoch, target.epoch, latest?.epoch ?? 0) + 1);
      }, pingTimeoutMs);
    }
  };

  const scheduleFailoverClaim = () => {
    if (!active || denied || electionMode !== 'lease' || role !== 'follower') return;
    clearClaimTimer();
    const delay = isDocVisible() ? 0 : hiddenFailoverDelayMs;
    claimTimer = setTimer(() => {
      claimTimer = null;
      if (!active || denied || electionMode !== 'lease' || role !== 'follower') return;
      const stored = storageUsable ? readLease() : knownLeader;
      if (stored && stored.tabId !== myTabId && stored.expiresAt > now()) {
        knownLeader = stored;
        highestEpoch = Math.max(highestEpoch, stored.epoch);
        lastLeaderActivityAt = now();
        if (isDocVisible() && !stored.visible) {
          requestHiddenLeaderYield(stored);
        }
        return;
      }
      claimLeadership(Math.max(highestEpoch, stored?.epoch ?? 0) + 1);
    }, delay);
  };

  const claimLeadership = (nextEpoch: number) => {
    if (!active || denied || electionMode !== 'lease') return;
    clearClaimTimer();
    clearPingTimer();
    if (watchdogTimer !== null) {
      clearIntervalFn(watchdogTimer);
      watchdogTimer = null;
    }

    const epoch = Math.max(1, Math.trunc(nextEpoch), highestEpoch);
    leaderEpoch = epoch;
    highestEpoch = epoch;
    const lease = buildSelfLease(epoch);
    writeLease(lease);

    role = 'leader';
    knownLeader = lease;
    lastLeaderActivityAt = lease.updatedAt;
    openEventSource(true);
    postMessageSafe({
      type: 'leader-announce',
      tabId: myTabId,
      epoch,
      visible: lease.visible,
      expiresAt: lease.expiresAt
    });

    if (heartbeatTimer !== null) clearIntervalFn(heartbeatTimer);
    heartbeatTimer = setIntervalFn(() => {
      if (!active || denied || electionMode !== 'lease' || role !== 'leader') return;
      const stored = readLease();
      if (stored && stored.tabId !== myTabId) {
        if (compareLeaderCandidate(stored, selfCandidate()) > 0) {
          demoteToFollower(stored);
          return;
        }
      }
      const renewed = buildSelfLease(leaderEpoch);
      writeLease(renewed);
      knownLeader = renewed;
      lastLeaderActivityAt = renewed.updatedAt;
    }, leaseHeartbeatMs);

    if (confirmTimer !== null) clearTimer(confirmTimer);
    confirmTimer = setTimer(() => {
      confirmTimer = null;
      if (!active || denied || electionMode !== 'lease' || role !== 'leader') return;
      const stored = readLease();
      if (!stored || stored.tabId === myTabId) return;
      if (compareLeaderCandidate(stored, selfCandidate()) > 0) {
        demoteToFollower(stored);
      } else {
        const renewed = buildSelfLease(leaderEpoch);
        writeLease(renewed);
        postMessageSafe({
          type: 'leader-announce',
          tabId: myTabId,
          epoch: leaderEpoch,
          visible: renewed.visible,
          expiresAt: renewed.expiresAt
        });
      }
    }, claimVerifyMs);
  };

  const onStorageEvent = (event: Event) => {
    if (!active || denied || electionMode !== 'lease') return;
    const storageEvent = event as StorageEvent;
    if (storageEvent.key !== null && storageEvent.key !== leaseKey) return;
    const incoming = parseLease(storageEvent.newValue ?? null);
    if (!incoming) {
      if (role === 'follower') {
        knownLeader = null;
        scheduleFailoverClaim();
      }
      return;
    }
    if (incoming.tabId === myTabId) return;
    highestEpoch = Math.max(highestEpoch, incoming.epoch);
    lastLeaderActivityAt = now();
    clearPingTimer();

    if (role === 'leader') {
      if (compareLeaderCandidate(incoming, selfCandidate()) > 0) {
        demoteToFollower(incoming);
      } else {
        const renewed = buildSelfLease(leaderEpoch);
        writeLease(renewed);
        postMessageSafe({
          type: 'leader-announce',
          tabId: myTabId,
          epoch: leaderEpoch,
          visible: renewed.visible,
          expiresAt: renewed.expiresAt
        });
      }
    } else if (role === 'follower') {
      knownLeader = incoming;
      if (isDocVisible() && !incoming.visible) {
        requestHiddenLeaderYield(incoming);
      }
    }
  };

  const onLeaseVisibilityChange = () => {
    if (!active || denied || electionMode !== 'lease') return;
    if (role === 'leader') {
      const renewed = buildSelfLease(leaderEpoch);
      writeLease(renewed);
      knownLeader = renewed;
      lastLeaderActivityAt = renewed.updatedAt;
      return;
    }
    if (role === 'follower' && isDocVisible()) {
      const current = (storageUsable ? readLease() : knownLeader) ?? knownLeader;
      if (!current || current.expiresAt <= now()) {
        claimLeadership(Math.max(highestEpoch, current?.epoch ?? 0) + 1);
      } else if (!current.visible && current.tabId !== myTabId) {
        requestHiddenLeaderYield(current);
      }
    }
  };

  const onBroadcastMessage = (event: { data: unknown }) => {
    const msg = event.data as BroadcastMessage | undefined;
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'denied') {
      denied = true;
      stopTransport();
      return;
    }

    if (msg.type === 'frame' && msg.frame) {
      if (electionMode === 'lease') {
        lastLeaderActivityAt = now();
        clearPingTimer();
        if (role === 'leader' && msg.senderId && msg.senderId !== myTabId) {
          const peerEpoch = typeof msg.epoch === 'number' ? msg.epoch : 0;
          const peer = { tabId: msg.senderId, epoch: peerEpoch, visible: true };
          if (compareLeaderCandidate(peer, selfCandidate()) > 0) {
            demoteToFollower({
              tabId: msg.senderId,
              epoch: peerEpoch,
              visible: true,
              updatedAt: now(),
              expiresAt: now() + leaseTtlMs
            });
          } else {
            const renewed = buildSelfLease(leaderEpoch);
            writeLease(renewed);
            postMessageSafe({
              type: 'leader-announce',
              tabId: myTabId,
              epoch: leaderEpoch,
              visible: renewed.visible,
              expiresAt: renewed.expiresAt
            });
          }
        }
      }
      dispatchFrame(msg.frame);
      return;
    }

    if (electionMode !== 'lease' || !active || denied) return;

    if (msg.type === 'leader-announce' || msg.type === 'leader-pong') {
      if (msg.tabId === myTabId) return;
      highestEpoch = Math.max(highestEpoch, msg.epoch);
      lastLeaderActivityAt = now();
      clearPingTimer();
      clearClaimTimer();
      const peer: GlobalSseLease = {
        tabId: msg.tabId,
        epoch: msg.epoch,
        visible: msg.visible,
        updatedAt: now(),
        expiresAt: msg.expiresAt
      };
      if (role === 'leader') {
        if (compareLeaderCandidate(peer, selfCandidate()) > 0) {
          demoteToFollower(peer);
        } else if (!isDocVisible() && msg.visible) {
          abdicateLeadership(true);
        } else {
          const renewed = buildSelfLease(leaderEpoch);
          writeLease(renewed);
          postMessageSafe({
            type: 'leader-announce',
            tabId: myTabId,
            epoch: leaderEpoch,
            visible: renewed.visible,
            expiresAt: renewed.expiresAt
          });
        }
      } else if (role === 'follower') {
        knownLeader = peer;
        if (isDocVisible() && !msg.visible) {
          requestHiddenLeaderYield(peer);
        }
      }
      return;
    }

    if (msg.type === 'leader-ping') {
      if (msg.fromTabId === myTabId) return;
      if (role === 'leader') {
        if (!isDocVisible() && msg.visible) {
          abdicateLeadership(true);
          return;
        }
        const renewed = buildSelfLease(leaderEpoch);
        writeLease(renewed);
        knownLeader = renewed;
        lastLeaderActivityAt = renewed.updatedAt;
        postMessageSafe({
          type: 'leader-pong',
          tabId: myTabId,
          epoch: leaderEpoch,
          visible: renewed.visible,
          expiresAt: renewed.expiresAt,
          replyTo: msg.requestId
        });
      }
      return;
    }

    if (msg.type === 'yield-request') {
      if (msg.fromTabId === myTabId) return;
      if (role === 'leader') {
        if (!isDocVisible() && msg.fromVisible) {
          abdicateLeadership(true);
        } else {
          const renewed = buildSelfLease(leaderEpoch);
          writeLease(renewed);
          knownLeader = renewed;
          lastLeaderActivityAt = renewed.updatedAt;
          postMessageSafe({
            type: 'leader-pong',
            tabId: myTabId,
            epoch: leaderEpoch,
            visible: renewed.visible,
            expiresAt: renewed.expiresAt
          });
        }
      }
      return;
    }

    if (msg.type === 'leader-release') {
      if (msg.tabId === myTabId) return;
      highestEpoch = Math.max(highestEpoch, msg.epoch);
      if (role === 'follower') {
        if (knownLeader?.tabId === msg.tabId) knownLeader = null;
        clearPingTimer();
        scheduleFailoverClaim();
      }
    }
  };

  const detachLeaseListeners = () => {
    if (attachedDoc) {
      attachedDoc.removeEventListener('visibilitychange', onLeaseVisibilityChange);
      attachedDoc = null;
    }
    if (attachedWin) {
      attachedWin.removeEventListener('storage', onStorageEvent);
    }
  };

  const stopSseTransport = () => {
    const wasLeaseLeader = electionMode === 'lease' && role === 'leader';
    active = false;
    role = 'idle';

    if (wasLeaseLeader) {
      abdicateLeadership(false);
    } else {
      closeEventSource();
    }

    electionMode = 'none';
    clearLeaseTimers();
    detachLeaseListeners();

    if (directVisibility) {
      directVisibility.dispose();
      directVisibility = null;
    }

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
    leaseStorage = null;
    storageUsable = false;
    knownLeader = null;
  };

  const stopWsTransport = () => {
    if (wsModeUnsub) {
      wsModeUnsub();
      wsModeUnsub = null;
    }
    if (wsUnsub) {
      wsUnsub();
      wsUnsub = null;
    }
  };

  const stopTransport = () => {
    managedActive = false;
    stopWsTransport();
    stopSseTransport();
    transportMode = 'idle';
    role = 'idle';
  };

  const onAccessDenied = () => {
    denied = true;
    postMessageSafe({ type: 'denied', senderId: myTabId });
    stopTransport();
  };

  const onPageHide = () => {
    if (managedActive || active) stopTransport();
  };

  const onPageShow = (event: Event) => {
    const persisted = Boolean((event as PageTransitionEvent).persisted);
    if (persisted && !managedActive && !denied && totalSubscribers() > 0) {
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
    win.removeEventListener('storage', onStorageEvent);
  };

  const startDirect = () => {
    electionMode = 'direct';
    role = 'direct';
    if (directVisibility) {
      directVisibility.dispose();
      directVisibility = null;
    }
    const doc = resolveDoc();
    if (doc && directHiddenSuspendGraceMs > 0) {
      directVisibility = createVisibilitySuspendController({
        graceMs: directHiddenSuspendGraceMs,
        doc,
        setTimer,
        clearTimer,
        onSuspend: () => {
          if (electionMode === 'direct') closeEventSource();
        },
        onResume: () => {
          if (active && !denied && electionMode === 'direct' && !eventSource) {
            openEventSource(false);
          }
        }
      });
    }
    openEventSource(false);
  };

  const startLeaseElection = (existingChannel: BroadcastChannelLike) => {
    channel = existingChannel;
    electionMode = 'lease';
    leaseStorage = resolveStorage();
    storageUsable = Boolean(leaseStorage);
    knownLeader = null;
    lastLeaderActivityAt = now();

    const win = attachedWin ?? resolveWin();
    if (win) {
      win.addEventListener('storage', onStorageEvent);
    }
    const doc = resolveDoc();
    if (doc) {
      attachedDoc = doc;
      doc.addEventListener('visibilitychange', onLeaseVisibilityChange);
    }

    const existing = readLease();
    const currentTs = now();

    if (storageUsable) {
      if (existing && existing.tabId !== myTabId && existing.expiresAt > currentTs) {
        role = 'follower';
        knownLeader = existing;
        highestEpoch = Math.max(highestEpoch, existing.epoch);
        ensureFollowerWatchdog();
        if (isDocVisible() && !existing.visible) {
          requestHiddenLeaderYield(existing);
        } else {
          sendLeaderProbe(pingTimeoutMs, existing.updatedAt, existing.epoch);
        }
        return;
      }

      if (existing && existing.tabId !== myTabId && !isDocVisible() && !existing.visible) {
        role = 'follower';
        knownLeader = existing;
        highestEpoch = Math.max(highestEpoch, existing.epoch);
        ensureFollowerWatchdog();
        sendLeaderProbe(pingTimeoutMs, existing.updatedAt, existing.epoch);
        return;
      }

      claimLeadership(Math.max(highestEpoch, existing?.epoch ?? 0) + 1);
      return;
    }

    // 极端隐私模式下 localStorage 不可用但 BroadcastChannel 可用：先短探测现有 leader，无响应即自举。
    role = 'follower';
    ensureFollowerWatchdog();
    sendLeaderProbe(claimVerifyMs);
  };

  const startSseTransport = () => {
    const createEs = resolveCreateEs();
    if (active || denied || !createEs) return;
    active = true;
    transportMode = 'sse';
    attachWindowListeners();

    const createBc = resolveCreateBc();
    const locks = resolveLocks();

    if (createBc) {
      let openedChannel: BroadcastChannelLike;
      try {
        openedChannel = createBc(channelName);
        openedChannel.addEventListener('message', onBroadcastMessage);
      } catch {
        channel = null;
        startDirect();
        return;
      }

      if (locks) {
        channel = openedChannel;
        electionMode = 'web-locks';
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
            // 某些受限上下文（如沙箱 iframe / 非安全源）下 Web Locks 抛 SecurityError：
            // 自动切换为 BroadcastChannel + localStorage 租约选主，依然保证跨标签页单连接！
            lockAbort = null;
            if (channel) {
              startLeaseElection(channel);
            } else {
              startDirect();
            }
          });
        return;
      }

      // 非 Secure Context（如 http://<LAN-IP>:<port>，navigator.locks === undefined）：
      // 使用 BroadcastChannel + localStorage 租约心跳选主，跨标签页严格共享 1 条全局 SSE。
      startLeaseElection(openedChannel);
      return;
    }

    startDirect();
  };

  const startTransport = () => {
    if (managedActive || denied) return;

    if (realtimeClient && realtimeClient.isAvailable()) {
      managedActive = true;
      attachWindowListeners();

      const syncWithWsMode = (nextMode: RealtimeTransportMode) => {
        if (!managedActive || denied) return;
        if (nextMode === 'sse-fallback') {
          transportMode = 'sse';
          if (!active) startSseTransport();
        } else {
          if (active) stopSseTransport();
          transportMode = 'ws';
          role = 'ws';
        }
      };

      try {
        wsModeUnsub = realtimeClient.onModeChange(syncWithWsMode);
        wsUnsub = realtimeClient.subscribeGlobal({
          channels: ['notifications', 'themes', 'locale', 'nodes'],
          onFrame: dispatchFrame
        });
        syncWithWsMode(realtimeClient.getMode());
      } catch {
        // 兜底防线：任何 WS 初始化异常都静默退回 #211 SSE 链路
        stopWsTransport();
        startSseTransport();
      }
      return;
    }

    const createEs = resolveCreateEs();
    if (!createEs) return;
    managedActive = true;
    startSseTransport();
  };

  return {
    subscribe(channelKey, listener) {
      let set = listeners.get(channelKey);
      if (!set) {
        set = new Set();
        listeners.set(channelKey, set);
      }
      set.add(listener);
      if (!managedActive && !denied) startTransport();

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
      const wsDiag = realtimeClient?.getDiagnostics();
      return {
        role,
        electionMode,
        transport: transportMode,
        ...(wsDiag ? {
          wsMode: wsDiag.mode,
          wsUrl: wsDiag.wsUrl,
          wsSubscriptions: wsDiag.activeSubscriptions
        } : {}),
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
    singleton = createGlobalEventStreamManager({
      realtimeClient: getRealtimeWsClient()
    });
    if (typeof window !== 'undefined') {
      (window as unknown as { __agentdockSseDiagnostics?: () => GlobalEventStreamDiagnostics }).__agentdockSseDiagnostics = () =>
        singleton!.getDiagnostics();
    }
  }
  return singleton;
}

/** 仅测试用：重置全局事件流单例，避免跨用例污染状态。 */
export function resetGlobalEventStreamForTest(): void {
  if (singleton) {
    singleton.dispose();
    singleton = null;
  }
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
