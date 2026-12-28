/**
 * 跨标签页外部 SSE（会话流 / 看板流）槽位与可见性协调器（#211）：
 *
 * 解决 plain HTTP/1.1 同源 6 连接上限下的两类剩余风险：
 * 1. 同窗口多标签页快速切换 / 后台新开标签页：
 *    - 单标签页切去外部应用（如 VS Code）时，保留 15s 宽限期，短切换零重连；
 *    - 一旦同源另一个 AgentDock 标签页激活并声明流槽位，所有处于 hidden 的标签页立即让出
 *      会话/看板 SSE（无需干等 15s），从后台新开的标签页若已有活跃前台槽位则延后到切前台再建连；
 * 2. 多可见窗口并排 / 分屏场景（plain HTTP/1.1，即 `http:` 协议）：
 *    - 全源统一约束活跃外部 SSE 上限为 `MAX_HTTP1_EXTERNAL_SSE_SLOTS = 3`（配合全局共享的 1 条
 *      `/api/events/stream`，全源常驻 SSE 硬封顶 <= 4，始终为 `/uploads`、`/send`、`/presence`
 *      等常规 HTTP 请求预留 >= 2 条空闲连接槽位）；
 *    - 超出配额时按确定性优先级（聚焦 > 可见 > 最近活跃 > slotId）让出最久未交互的失焦流，
 *      用户重新聚焦/点击或任意其他槽位释放时自动无缝回收并带 `after=<lastSeq>` 增量续连；
 *    - HTTPS（HTTP/2+ 多路复用）不设可见窗口硬上限，仅保留后台页同行激活让出以节省服务端开销。
 */

import type { BroadcastChannelLike, StorageLike } from './global-event-stream';
import {
  createVisibilitySuspendController,
  DEFAULT_HIDDEN_SUSPEND_GRACE_MS,
  type VisibilityDocumentLike
} from './visibility-suspend';

export type ExternalSseKind = 'session' | 'board';

export const MAX_HTTP1_EXTERNAL_SSE_SLOTS = 3;
const DEFAULT_SLOT_CHANNEL_NAME = 'agentdock:sse-slots:v1';
const DEFAULT_SLOT_STORAGE_KEY = 'agentdock:sse-slots:v1';
const DEFAULT_SLOT_TTL_MS = 12_000;
const DEFAULT_SLOT_RENEW_MS = 4_000;

export interface ManagedStreamDocumentLike extends VisibilityDocumentLike {
  hasFocus?: () => boolean;
}

export interface ManagedStreamWindowLike {
  addEventListener(type: string, listener: EventListenerOrEventListenerObject): void;
  removeEventListener(type: string, listener: EventListenerOrEventListenerObject): void;
  location?: { protocol?: string };
}

export interface ExternalSseSlotRecord {
  slotId: string;
  kind: ExternalSseKind;
  visible: boolean;
  focused: boolean;
  lastActiveAt: number;
  expiresAt: number;
}

type SlotBroadcastMessage =
  | { type: 'slot-claim'; record: ExternalSseSlotRecord }
  | { type: 'slot-release'; slotId: string };

export interface ManagedStreamLifecycleOptions {
  kind: ExternalSseKind;
  hiddenGraceMs?: number;
  maxHttp1Slots?: number;
  enforceSlotBudget?: boolean;
  onSuspend: () => void;
  onResume: () => void;
  doc?: ManagedStreamDocumentLike | null;
  win?: ManagedStreamWindowLike | null;
  storage?: StorageLike | null;
  createBroadcastChannel?: ((name: string) => BroadcastChannelLike) | null;
  channelName?: string;
  storageKey?: string;
  slotId?: string;
  slotTtlMs?: number;
  slotRenewMs?: number;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (timer: ReturnType<typeof setTimeout>) => void;
  setIntervalFn?: (fn: () => void, ms: number) => ReturnType<typeof setInterval>;
  clearIntervalFn?: (timer: ReturnType<typeof setInterval>) => void;
}

export interface ManagedStreamLifecycle {
  isActive(): boolean;
  isSuspended(): boolean;
  dispose(): void;
}

let nextSlotSeq = 1;

function createSlotId(kind: ExternalSseKind): string {
  const seq = nextSlotSeq++;
  const rand = Math.random().toString(36).slice(2, 8);
  return `${kind}_${Date.now().toString(36)}_${seq.toString(36)}_${rand}`;
}

function parseSlots(raw: string | null, currentTs: number): ExternalSseSlotRecord[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const valid: ExternalSseSlotRecord[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Partial<ExternalSseSlotRecord>;
      if (
        typeof rec.slotId !== 'string'
        || !rec.slotId
        || (rec.kind !== 'session' && rec.kind !== 'board')
        || typeof rec.visible !== 'boolean'
        || typeof rec.focused !== 'boolean'
        || typeof rec.lastActiveAt !== 'number'
        || !Number.isFinite(rec.lastActiveAt)
        || typeof rec.expiresAt !== 'number'
        || !Number.isFinite(rec.expiresAt)
      ) {
        continue;
      }
      if (rec.expiresAt <= currentTs) continue;
      valid.push({
        slotId: rec.slotId,
        kind: rec.kind,
        visible: rec.visible,
        focused: rec.focused,
        lastActiveAt: rec.lastActiveAt,
        expiresAt: rec.expiresAt
      });
    }
    return valid;
  } catch {
    return [];
  }
}

/**
 * 确定性槽位优先级排序（靠前优先保留连接）：
 * 1. 聚焦窗口（focused）优先；
 * 2. 可见标签页（visible）优先；
 * 3. 最近交互/打开时间（lastActiveAt）更晚者优先；
 * 4. slotId 字典序兜底打破平局。
 */
export function sortExternalSseSlots(slots: readonly ExternalSseSlotRecord[]): ExternalSseSlotRecord[] {
  return [...slots].sort((a, b) => {
    if (a.focused !== b.focused) return a.focused ? -1 : 1;
    if (a.visible !== b.visible) return a.visible ? -1 : 1;
    if (a.lastActiveAt !== b.lastActiveAt) return b.lastActiveAt - a.lastActiveAt;
    return a.slotId < b.slotId ? -1 : a.slotId > b.slotId ? 1 : 0;
  });
}

export function createManagedStreamLifecycle(
  options: ManagedStreamLifecycleOptions
): ManagedStreamLifecycle {
  const hiddenGraceMs = options.hiddenGraceMs ?? DEFAULT_HIDDEN_SUSPEND_GRACE_MS;
  const maxHttp1Slots = Math.max(1, options.maxHttp1Slots ?? MAX_HTTP1_EXTERNAL_SSE_SLOTS);
  const channelName = options.channelName ?? DEFAULT_SLOT_CHANNEL_NAME;
  const storageKey = options.storageKey ?? DEFAULT_SLOT_STORAGE_KEY;
  const slotId = options.slotId ?? createSlotId(options.kind);
  const slotTtlMs = options.slotTtlMs ?? DEFAULT_SLOT_TTL_MS;
  const slotRenewMs = options.slotRenewMs ?? DEFAULT_SLOT_RENEW_MS;

  const now = () => (options.now ? options.now() : Date.now());
  const setTimer = (fn: () => void, ms: number) => (options.setTimer ? options.setTimer(fn, ms) : setTimeout(fn, ms));
  const clearTimer = (timer: ReturnType<typeof setTimeout>) => {
    if (options.clearTimer) options.clearTimer(timer);
    else clearTimeout(timer);
  };
  const setIntervalFn = (fn: () => void, ms: number) => (
    options.setIntervalFn ? options.setIntervalFn(fn, ms) : setInterval(fn, ms)
  );
  const clearIntervalFn = (timer: ReturnType<typeof setInterval>) => {
    if (options.clearIntervalFn) options.clearIntervalFn(timer);
    else clearInterval(timer);
  };

  const doc: ManagedStreamDocumentLike | null = options.doc !== undefined
    ? options.doc
    : (typeof document !== 'undefined' ? document : null);
  const win: ManagedStreamWindowLike | null = options.win !== undefined
    ? options.win
    : (typeof window !== 'undefined' ? window : null);

  let storage: StorageLike | null = null;
  if (options.storage !== undefined) {
    storage = options.storage;
  } else {
    try {
      if (typeof window !== 'undefined' && window.localStorage) storage = window.localStorage;
      else if (typeof localStorage !== 'undefined') storage = localStorage;
    } catch {
      storage = null;
    }
  }
  let storageUsable = Boolean(storage);

  const enforceBudget = options.enforceSlotBudget !== undefined
    ? options.enforceSlotBudget
    : (win?.location?.protocol === 'http:');

  const createBc = options.createBroadcastChannel !== undefined
    ? options.createBroadcastChannel
    : (typeof BroadcastChannel !== 'undefined' ? (name: string) => new BroadcastChannel(name) : null);

  const isVisible = () => !doc || doc.visibilityState !== 'hidden';
  const isFocused = () => {
    if (!isVisible()) return false;
    if (!doc || typeof doc.hasFocus !== 'function') return true;
    try {
      return Boolean(doc.hasFocus());
    } catch {
      return true;
    }
  };

  let disposed = false;
  let active = true;
  let suspendedByVisibility = false;
  let suspendedBySlot = false;
  let lastActiveAt = now();
  let channel: BroadcastChannelLike | null = null;
  let renewTimer: ReturnType<typeof setInterval> | null = null;
  // 内存态 peer 槽位镜像（兼容无 storage 时的同源 BroadcastChannel 协调）
  const peerSlots = new Map<string, ExternalSseSlotRecord>();

  const postSlotMessage = (msg: SlotBroadcastMessage) => {
    if (!channel) return;
    try {
      channel.postMessage(msg);
    } catch {
      /* ignore closed BroadcastChannel */
    }
  };

  const readAllActiveSlots = (): ExternalSseSlotRecord[] => {
    const currentTs = now();
    const byId = new Map<string, ExternalSseSlotRecord>();
    if (storage && storageUsable) {
      try {
        for (const rec of parseSlots(storage.getItem(storageKey), currentTs)) {
          byId.set(rec.slotId, rec);
        }
      } catch {
        storageUsable = false;
      }
    }
    for (const [id, rec] of [...peerSlots]) {
      if (rec.expiresAt <= currentTs) {
        peerSlots.delete(id);
        continue;
      }
      const existing = byId.get(id);
      if (!existing || rec.expiresAt > existing.expiresAt || rec.lastActiveAt > existing.lastActiveAt) {
        byId.set(id, rec);
      }
    }
    return [...byId.values()];
  };

  const persistSlots = (slots: ExternalSseSlotRecord[]) => {
    if (!storage || !storageUsable) return;
    try {
      if (slots.length === 0) storage.removeItem(storageKey);
      else storage.setItem(storageKey, JSON.stringify(slots));
    } catch {
      storageUsable = false;
    }
  };

  const buildSelfRecord = (): ExternalSseSlotRecord => {
    const ts = now();
    return {
      slotId,
      kind: options.kind,
      visible: isVisible(),
      focused: isFocused(),
      lastActiveAt,
      expiresAt: ts + slotTtlMs
    };
  };

  const upsertSelfSlot = (broadcast: boolean): ExternalSseSlotRecord[] => {
    const selfRecord = buildSelfRecord();
    const others = readAllActiveSlots().filter(item => item.slotId !== slotId);
    const next = [...others, selfRecord];
    persistSlots(next);
    if (broadcast) {
      postSlotMessage({ type: 'slot-claim', record: selfRecord });
    }
    return next;
  };

  const removeSelfSlot = (broadcast: boolean) => {
    const others = readAllActiveSlots().filter(item => item.slotId !== slotId);
    persistSlots(others);
    if (broadcast) {
      postSlotMessage({ type: 'slot-release', slotId });
    }
  };

  const stopRenewTimer = () => {
    if (renewTimer !== null) {
      clearIntervalFn(renewTimer);
      renewTimer = null;
    }
  };

  const startRenewTimer = () => {
    if (renewTimer !== null || disposed) return;
    renewTimer = setIntervalFn(() => {
      if (disposed || !active) return;
      const slots = upsertSelfSlot(false);
      if (enforceBudget && !enforceBudgetIfOverLimit(slots)) {
        suspendForSlot(true);
      }
    }, slotRenewMs);
  };

  const suspendForSlot = (notifyCallback: boolean) => {
    if (!active) return;
    active = false;
    suspendedBySlot = true;
    stopRenewTimer();
    removeSelfSlot(true);
    if (notifyCallback && !disposed) {
      options.onSuspend();
    }
  };

  const enforceBudgetIfOverLimit = (slots: readonly ExternalSseSlotRecord[]): boolean => {
    if (!enforceBudget) return true;
    const sorted = sortExternalSseSlots(slots);
    const rank = sorted.findIndex(item => item.slotId === slotId);
    if (rank >= 0 && rank < maxHttp1Slots) return true;
    return false;
  };

  const tryAcquireOrResume = (triggerResumeCallback: boolean, bumpActivity: boolean) => {
    if (disposed) return;
    if (bumpActivity) lastActiveAt = now();

    // 后台新开标签页且同源已有活跃可见槽位：启动即暂挂，待切到前台再建连，避免中键连开多标签页瞬间打满连接池。
    if (!isVisible()) {
      const existing = readAllActiveSlots().filter(item => item.slotId !== slotId && item.visible);
      if (existing.length > 0) {
        active = false;
        suspendedBySlot = true;
        return;
      }
    }

    const selfRecord = buildSelfRecord();
    const others = readAllActiveSlots().filter(item => item.slotId !== slotId);
    const candidateSlots = [...others, selfRecord];
    if (enforceBudget && !enforceBudgetIfOverLimit(candidateSlots)) {
      removeSelfSlot(false);
      active = false;
      suspendedBySlot = true;
      return;
    }

    persistSlots(candidateSlots);
    postSlotMessage({ type: 'slot-claim', record: selfRecord });

    const wasInactive = !active;
    active = true;
    suspendedByVisibility = false;
    suspendedBySlot = false;
    startRenewTimer();
    if (triggerResumeCallback && wasInactive && !disposed) {
      options.onResume();
    }
  };

  const evaluateSlotPressure = (incomingRecord?: ExternalSseSlotRecord) => {
    if (disposed) return;
    if (incomingRecord && incomingRecord.slotId !== slotId) {
      peerSlots.set(incomingRecord.slotId, incomingRecord);
    }

    if (active) {
      // 同源有其他活跃标签页声明槽位时，已处于 hidden 的流立刻让出连接槽位，不等 15s 宽限期。
      if (!isVisible() && incomingRecord && incomingRecord.slotId !== slotId && incomingRecord.visible) {
        suspendForSlot(true);
        return;
      }
      if (enforceBudget) {
        const selfRecord = buildSelfRecord();
        const others = readAllActiveSlots().filter(item => item.slotId !== slotId);
        if (!enforceBudgetIfOverLimit([...others, selfRecord])) {
          suspendForSlot(true);
        }
      }
      return;
    }

    // 当前因槽位让出而暂挂、且本页可见：检查是否已空出名额
    if (suspendedBySlot && !suspendedByVisibility && isVisible()) {
      const activeOthers = readAllActiveSlots().filter(item => item.slotId !== slotId);
      if (!enforceBudget || activeOthers.length < maxHttp1Slots) {
        tryAcquireOrResume(true, false);
      }
    }
  };

  const onBroadcastMessage = (event: { data: unknown }) => {
    if (disposed) return;
    const msg = event.data as SlotBroadcastMessage | undefined;
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'slot-claim' && msg.record && msg.record.slotId !== slotId) {
      evaluateSlotPressure(msg.record);
    } else if (msg.type === 'slot-release' && msg.slotId !== slotId) {
      peerSlots.delete(msg.slotId);
      evaluateSlotPressure();
    }
  };

  const onStorageEvent = (event: Event) => {
    if (disposed) return;
    const storageEvent = event as StorageEvent;
    if (storageEvent.key !== null && storageEvent.key !== storageKey) return;
    evaluateSlotPressure();
  };

  const onUserActivityReclaim = () => {
    if (disposed || !isVisible()) return;
    lastActiveAt = now();
    if (!active && (suspendedBySlot || suspendedByVisibility)) {
      tryAcquireOrResume(true, true);
    } else if (active) {
      upsertSelfSlot(false);
    }
  };

  const onBlur = () => {
    if (disposed || !active) return;
    upsertSelfSlot(false);
  };

  const onPageHide = () => {
    if (disposed) return;
    if (active) {
      suspendForSlot(true);
    } else {
      removeSelfSlot(true);
    }
  };

  const onPageShow = (event: Event) => {
    if (disposed) return;
    const persisted = Boolean((event as PageTransitionEvent).persisted);
    if (persisted && !active && isVisible()) {
      tryAcquireOrResume(true, true);
    }
  };

  if (createBc) {
    try {
      channel = createBc(channelName);
      channel.addEventListener('message', onBroadcastMessage);
    } catch {
      channel = null;
    }
  }

  if (win) {
    win.addEventListener('storage', onStorageEvent);
    win.addEventListener('focus', onUserActivityReclaim);
    win.addEventListener('blur', onBlur);
    win.addEventListener('pointerdown', onUserActivityReclaim);
    win.addEventListener('keydown', onUserActivityReclaim);
    win.addEventListener('pagehide', onPageHide);
    win.addEventListener('pageshow', onPageShow);
  }

  const onVisibilityChange = () => {
    if (disposed || !doc) return;
    if (doc.visibilityState === 'visible') {
      lastActiveAt = now();
      if (!active && suspendedBySlot && !suspendedByVisibility) {
        tryAcquireOrResume(true, true);
      } else if (active) {
        upsertSelfSlot(true);
      }
    } else if (active) {
      // 刚切到后台：先更新自身 visible=false；若此时已有其他活跃可见槽位则立即让出，否则交由 15s 宽限期处理。
      const othersVisible = readAllActiveSlots().some(item => item.slotId !== slotId && item.visible);
      if (othersVisible) {
        suspendForSlot(true);
      } else {
        upsertSelfSlot(false);
      }
    }
  };

  if (doc) {
    doc.addEventListener('visibilitychange', onVisibilityChange);
  }

  const visibility = createVisibilitySuspendController({
    graceMs: hiddenGraceMs,
    doc,
    setTimer,
    clearTimer,
    onSuspend: () => {
      if (disposed) return;
      suspendedByVisibility = true;
      if (active) {
        active = false;
        stopRenewTimer();
        removeSelfSlot(true);
        options.onSuspend();
      }
    },
    onResume: () => {
      if (disposed) return;
      suspendedByVisibility = false;
      tryAcquireOrResume(true, true);
    }
  });

  // 初始占位（同步完成，正常首标签页零延迟开流）
  tryAcquireOrResume(false, false);

  return {
    isActive: () => active,
    isSuspended: () => !active,
    dispose() {
      if (disposed) return;
      disposed = true;
      active = false;
      stopRenewTimer();
      visibility.dispose();
      if (doc) {
        doc.removeEventListener('visibilitychange', onVisibilityChange);
      }
      if (win) {
        win.removeEventListener('storage', onStorageEvent);
        win.removeEventListener('focus', onUserActivityReclaim);
        win.removeEventListener('blur', onBlur);
        win.removeEventListener('pointerdown', onUserActivityReclaim);
        win.removeEventListener('keydown', onUserActivityReclaim);
        win.removeEventListener('pagehide', onPageHide);
        win.removeEventListener('pageshow', onPageShow);
      }
      removeSelfSlot(true);
      if (channel) {
        try {
          channel.removeEventListener('message', onBroadcastMessage);
          channel.close();
        } catch {
          /* ignore */
        }
        channel = null;
      }
      peerSlots.clear();
    }
  };
}
