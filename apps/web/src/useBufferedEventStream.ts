import { useEffect } from 'react';
import { useMemoizedFn } from 'ahooks';
import type { QueryClient } from '@tanstack/react-query';
import type { DockEvent, TaskRecoveryRecord } from './api';
import { mergeEventBatch, prunePendingEvents } from './event-buffer';
import { trackExternalEventSource } from './global-event-stream';
import { buildSessionStreamUrl, getSessionNodeId } from './nodes/node-routing';
import { getRealtimeWsClient, type RealtimeTransportMode } from './realtime-ws-client';
import { createManagedStreamLifecycle, type ManagedStreamLifecycle } from './sse-slot-coordinator';
import {
  createToolCallTracker,
  detectFileMutationFromToolEvent,
  notifySessionFileMutation
} from './file-preview-refresh';

type SnapshotAppliedListener = (upToSequence: number) => void;
const snapshotAppliedListeners = new Map<string, Set<SnapshotAppliedListener>>();

function registerSnapshotAppliedListener(sessionId: string, listener: SnapshotAppliedListener): () => void {
  let set = snapshotAppliedListeners.get(sessionId);
  if (!set) {
    set = new Set();
    snapshotAppliedListeners.set(sessionId, set);
  }
  set.add(listener);
  return () => {
    const current = snapshotAppliedListeners.get(sessionId);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) snapshotAppliedListeners.delete(sessionId);
  };
}

/**
 * 通知所有监听该会话的 SSE 缓冲队列：服务端权威快照已覆盖至 `upToSequence`。
 * 队列会立刻丢弃 `pending` 中 `sequence <= upToSequence` 的未 flush 逐片事件，并抬高水位，
 * 避免 `compact=timeline` 合并后的正文被下一帧 rAF 的末片 SSE 分片覆写丢字或重复。
 */
export function notifyEventSnapshotApplied(sessionId: string, upToSequence: number): void {
  if (!sessionId || !Number.isFinite(upToSequence) || upToSequence <= 0) return;
  const listeners = snapshotAppliedListeners.get(sessionId);
  if (!listeners?.size) return;
  for (const listener of listeners) {
    listener(upToSequence);
  }
}

/**
 * 判断会话 SSE 长连接是否应保持开启：
 * 只要会话已经拉到过事件快照（`isSuccess || hasData`）且远端节点未离线，即保持 SSE 活跃；
 * 后台 `events.refetch()` 偶发瞬时失败时 TanStack Query 会把 `isSuccess` 翻为 `false` 但保留 `data`，
 * 不得因此拆毁 `EventSource` 导致进行中的 `thinking` / `tool_call` / `tool_result` 过程事件断流（Issue #172）。
 */
export function shouldEnableSessionEventStream(input: {
  isSuccess: boolean;
  hasData: boolean;
  isRemoteNodeOffline: boolean;
  active?: boolean;
}): boolean {
  return input.active !== false && (input.isSuccess || input.hasData) && !input.isRemoteNodeOffline;
}

/**
 * 独立的 SSE 事件帧缓冲队列（纯状态机，可脱离 DOM/EventSource 单元测试）：
 * 追踪 `snapshotFloor` 并在权威快照写入时同步裁剪 `pending[]` 中已过期的未 flush 分片。
 */
export function createBufferedEventQueue(options: {
  initialLastSequence?: number;
  onFlush(batch: DockEvent[]): void;
}) {
  let lastSequence = Number.isFinite(options.initialLastSequence) && (options.initialLastSequence ?? 0) > 0
    ? Math.trunc(options.initialLastSequence!)
    : 0;
  let snapshotFloor = 0;
  let pending: DockEvent[] = [];

  return {
    getLastSequence: () => lastSequence,
    getSnapshotFloor: () => snapshotFloor,
    getPendingCount: () => pending.length,
    advanceLastSequence(sequence: number) {
      if (Number.isFinite(sequence) && sequence > lastSequence) {
        lastSequence = Math.trunc(sequence);
      }
    },
    applySnapshotFloor(upToSequence: number) {
      if (!Number.isFinite(upToSequence) || upToSequence <= 0) return;
      const safeSeq = Math.trunc(upToSequence);
      if (safeSeq > snapshotFloor) snapshotFloor = safeSeq;
      if (safeSeq > lastSequence) lastSequence = safeSeq;
      pending = prunePendingEvents(pending, snapshotFloor);
    },
    enqueue(event: DockEvent): boolean {
      const seq = event.sequence;
      if (typeof seq === 'number' && Number.isFinite(seq) && seq > lastSequence) {
        lastSequence = Math.trunc(seq);
      }
      // 已被最新服务端权威快照覆盖的旧分片不再入队，避免下一帧 flush 把合并后的整段正文覆写成末片。
      if (typeof seq === 'number' && Number.isFinite(seq) && seq <= snapshotFloor) {
        return false;
      }
      pending.push(event);
      return true;
    },
    flush() {
      if (!pending.length) return;
      const batch = pending;
      pending = [];
      options.onFlush(batch);
    }
  };
}

/**
 * 把 EventSource 的 open 回调折成「只在重连时通知」：第一次 open 是正常建连，
 * 之后每次 open 都说明断线后自动重连成功，中间的事件可能漏了。
 */
export function createReconnectNotifier(notify: () => void): () => void {
  let connectedBefore = false;
  return () => {
    if (connectedBefore) notify();
    connectedBefore = true;
  };
}

/**
 * 订阅某个 Session 的 SSE 事件流，并按帧合批写入 ['events', sessionId] 缓存。
 *
 * 为什么要合批：流式输出是 token 级的（真实会话 6960 条事件里 5661 条是 thinking），
 * 过去每条事件都单独 setQueryData 一次，每次都要全量扫描 + 全量复制数组，还会触发
 * react-query 的 replaceEqualDeep 深比较，三重 O(n) 叠成 O(n²)——30000 条事件实测
 * 要 32 秒主线程时间。更要命的是每次写入都让 events.data 换引用，timeline、
 * contextStats、raw 等五个派生 memo 全部失效重算，整场会话累计约 4 秒。
 *
 * 合到一帧一次后，一轮对话里的 setQueryData 次数和派生次数都降一个数量级，
 * 而 rAF 的延迟在肉眼上和逐条写入没有区别（本来也要等浏览器绘制这一帧）。
 *
 * status / task 事件不进缓冲：它们量很小，且驱动的是会话状态徽标和任务队列，
 * 迟一帧会让「执行中 / 已完成」的翻转看起来发木，所以保持逐条旁路写入。
 */
export interface OutputPluginInteractionStreamEvent {
  pluginId: string;
  instanceId: string;
  sessionId: string;
  source: string;
  payload: unknown;
}

export function useBufferedEventStream(options: {
  sessionId: string | undefined;
  /** 远端节点 ID（缺省按 sessionNodeRegistry 自动解析；本机会话为 undefined）。 */
  nodeId?: string;
  enabled: boolean;
  runId: string | undefined;
  queryClient: QueryClient;
  onSidecarEvent(event: DockEvent): void;
  /** 会话级断点恢复状态变更推送（例如飞书端点击确认/放弃，或错峰自动恢复已触发）。 */
  onRecoveryEvent?(record: TaskRecoveryRecord): void;
  /** 交互插件卡片状态同步推送（例如其他标签页或飞书端点击「跳过」/「提交」后实时同步）。 */
  onOutputPluginInteraction?(event: OutputPluginInteractionStreamEvent): void;
  /**
   * 断线后 EventSource 自动重连成功时调用。断线期间漏掉的 task/status 事件不会补发，
   * 调用方需要重取一次任务列表（必要时再自愈本轮事件），不能只等下一次轮询。
   */
  onReconnect?(): void;
}) {
  const { sessionId, nodeId, enabled, runId, queryClient, onSidecarEvent, onRecoveryEvent, onOutputPluginInteraction, onReconnect } = options;
  const effectiveNodeId = nodeId ?? getSessionNodeId(sessionId);
  // 回调每次 render 都是新引用，直接进依赖会把 SSE 连接反复重建；
  // useMemoizedFn 给出稳定引用且始终读到最新闭包。
  const sidecar = useMemoizedFn(onSidecarEvent);
  const recoveryHandler = useMemoizedFn(onRecoveryEvent ?? (() => undefined));
  const pluginInteractionHandler = useMemoizedFn(onOutputPluginInteraction ?? (() => undefined));
  const reconnect = useMemoizedFn(onReconnect ?? (() => undefined));

  // 这里保留 useEffect：订阅实时事件流（WS 优先 + SSE 降级）属于「与 React 外部系统同步」，是 Effect 的
  // 正当用途，ahooks 没有语义更贴切的封装（useRequest / useMount 都不匹配长连接生命周期）。
  useEffect(() => {
    if (!sessionId || !enabled) return;
    const wsClient = getRealtimeWsClient();
    const wsAvailable = wsClient.isAvailable();
    const sseAvailable = typeof EventSource !== 'undefined';
    if (!wsAvailable && !sseAvailable) return;

    const queryKey = ['events', sessionId];
    const cached = queryClient.getQueryData<DockEvent[]>(queryKey) ?? [];
    const initialLastSequence = cached.reduce(
      (sequence, event) => (typeof event.sequence === 'number' && Number.isFinite(event.sequence) ? Math.max(sequence, event.sequence) : sequence),
      0
    );
    let stream: EventSource | null = null;
    let lifecycle: ManagedStreamLifecycle | null = null;
    let wsUnsub: (() => void) | null = null;
    let wsModeUnsub: (() => void) | null = null;
    let hadSseFallback = false;
    let disposed = false;
    let denied = false;

    let frame = 0;
    let fsStaleTimer: ReturnType<typeof setTimeout> | null = null;
    const toolTracker = createToolCallTracker();
    // 用缓存尾部少量未终态 tool_call 预热关联表，避免刚建连就收到 tool_result 时缺少工具名与路径。
    for (const event of cached.slice(-40)) {
      if (event.type === 'tool_call') toolTracker.recordCall(event);
      else if (event.type === 'tool_result') toolTracker.consumeForResult(event);
    }

    const scheduleFsCacheStaleMark = () => {
      if (fsStaleTimer !== null || disposed) return;
      fsStaleTimer = setTimeout(() => {
        fsStaleTimer = null;
        if (disposed) return;
        // refetchType: 'none' 仅标记 stale 而不强制拉取未挂载/已隐藏的查询，
        // 活跃副屏由 subscribeSessionFileMutation 按路径匹配 + dirty 守卫平滑刷新。
        void queryClient.invalidateQueries({ queryKey: ['fs-read', sessionId], refetchType: 'none' });
        void queryClient.invalidateQueries({ queryKey: ['fs-list', sessionId], refetchType: 'none' });
      }, 250);
    };

    const queue = createBufferedEventQueue({
      initialLastSequence,
      onFlush: batch => {
        // 用 updater 形式读最新值，不缓存快照：这样即便 refetch 刚写过缓存，
        // 这一批也能正确合并，不会把 refetch 的结果覆盖掉。
        queryClient.setQueryData<DockEvent[]>(queryKey, current => mergeEventBatch(current ?? [], batch));
      }
    });
    const flush = () => {
      frame = 0;
      queue.flush();
    };
    const unregisterSnapshotListener = registerSnapshotAppliedListener(sessionId, upToSequence => {
      queue.applySnapshotFloor(upToSequence);
    });

    const getLatestCursor = (): number => {
      const latestCached = queryClient.getQueryData<DockEvent[]>(queryKey) ?? [];
      for (const event of latestCached) {
        if (typeof event.sequence === 'number') {
          queue.advanceLastSequence(event.sequence);
        }
      }
      return queue.getLastSequence();
    };

    const handleSessionEvent = (event: DockEvent) => {
      const enqueued = queue.enqueue(event);
      if (enqueued && !frame) frame = requestAnimationFrame(flush);
      if (event.type === 'tool_call') {
        toolTracker.recordCall(event);
      } else if (event.type === 'tool_result') {
        const priorCall = toolTracker.consumeForResult(event);
        const mutation = detectFileMutationFromToolEvent(event, priorCall);
        if (mutation) {
          scheduleFsCacheStaleMark();
          notifySessionFileMutation({
            sessionId,
            ...mutation,
            timestamp: Date.now()
          });
        }
      }
      sidecar(event);
    };

    const receive = (message: MessageEvent<string>) => {
      if (typeof message.data !== 'string' || !message.data) return;
      let event: DockEvent;
      try { event = JSON.parse(message.data) as DockEvent; }
      catch { return; }
      handleSessionEvent(event);
    };

    const receiveRecovery = (message: MessageEvent<string>) => {
      if (typeof message.data !== 'string' || !message.data) return;
      try {
        const record = JSON.parse(message.data) as TaskRecoveryRecord;
        if (record && typeof record.id === 'string') recoveryHandler(record);
      } catch {
        return;
      }
    };

    const receiveOutputPluginInteraction = (message: MessageEvent<string>) => {
      if (typeof message.data !== 'string' || !message.data) return;
      try {
        const record = JSON.parse(message.data) as OutputPluginInteractionStreamEvent;
        if (record && typeof record.pluginId === 'string' && typeof record.instanceId === 'string') {
          pluginInteractionHandler(record);
        }
      } catch {
        return;
      }
    };

    const eventNames = ['text', 'thinking', 'tool_call', 'tool_result', 'permission_request', 'status', 'task', 'error', 'completed', 'raw_terminal'] as const;
    let activeOnOpen: (() => void) | null = null;

    const closeStream = () => {
      if (!stream) return;
      const current = stream;
      stream = null;
      if (activeOnOpen) {
        current.removeEventListener('open', activeOnOpen);
        activeOnOpen = null;
      }
      for (const name of eventNames) current.removeEventListener(name, receive as EventListener);
      current.removeEventListener('recovery', receiveRecovery as EventListener);
      current.removeEventListener('output_plugin_interaction', receiveOutputPluginInteraction as EventListener);
      current.close();
      trackExternalEventSource('session', -1);
    };

    const openStream = () => {
      if (disposed || denied || stream || !sseAvailable) return;
      const nextStream = new EventSource(buildSessionStreamUrl(sessionId, getLatestCursor(), effectiveNodeId));
      stream = nextStream;
      trackExternalEventSource('session', 1);
      activeOnOpen = createReconnectNotifier(reconnect);
      nextStream.addEventListener('open', activeOnOpen);
      for (const name of eventNames) nextStream.addEventListener(name, receive as EventListener);
      nextStream.addEventListener('recovery', receiveRecovery as EventListener);
      nextStream.addEventListener('output_plugin_interaction', receiveOutputPluginInteraction as EventListener);
    };

    const stopSseFallback = () => {
      if (lifecycle) {
        lifecycle.dispose();
        lifecycle = null;
      }
      closeStream();
    };

    const startSseFallback = () => {
      if (disposed || denied || !sseAvailable || lifecycle) return;
      // 跨标签页槽位协调 + 后台挂起（#25 / #211）：
      // - 同源新标签页激活时，后台标签页立即让出会话 SSE 槽位；单标签页切去其他应用保留 15s 宽限期；
      // - plain HTTP/1.1 下全源外部 SSE 严格封顶，始终为上传与 /send 留出空闲连接槽位；
      // - 回到前台或重新聚焦时带最新 after 增量续连并触发 onReconnect 同步任务态。
      lifecycle = createManagedStreamLifecycle({
        kind: 'session',
        onSuspend: () => {
          if (frame) {
            cancelAnimationFrame(frame);
            frame = 0;
          }
          flush();
          closeStream();
        },
        onResume: () => {
          if (disposed || denied) return;
          openStream();
          reconnect();
        }
      });

      if (lifecycle.isActive()) {
        openStream();
      }
    };

    const stopWsSubscription = () => {
      if (wsModeUnsub) {
        wsModeUnsub();
        wsModeUnsub = null;
      }
      if (wsUnsub) {
        wsUnsub();
        wsUnsub = null;
      }
    };

    // 访问门拒绝（401/403）后立刻断开：否则 EventSource 会按浏览器内置退避无限重连，
    // 凭证不会凭空恢复，重连只是持续制造 401。拒绝事件由 api 层 fetch 统一派发。
    const closeOnDenied = () => {
      denied = true;
      stopWsSubscription();
      stopSseFallback();
    };
    window.addEventListener('agentdock:web-access-denied', closeOnDenied);

    if (wsAvailable) {
      const syncWithWsMode = (nextMode: RealtimeTransportMode) => {
        if (disposed || denied) return;
        if (nextMode === 'sse-fallback') {
          hadSseFallback = true;
          startSseFallback();
        } else if (nextMode === 'ws') {
          if (hadSseFallback) {
            hadSseFallback = false;
            stopSseFallback();
            reconnect();
          } else {
            stopSseFallback();
          }
        }
      };

      try {
        wsModeUnsub = wsClient.onModeChange(syncWithWsMode);
        wsUnsub = wsClient.subscribeSession({
          sessionId,
          nodeId: effectiveNodeId,
          getAfter: getLatestCursor,
          onEvent: (eventName, data) => {
            if (disposed || denied) return;
            if (eventName === 'recovery') {
              const record = data as TaskRecoveryRecord;
              if (record && typeof record.id === 'string') recoveryHandler(record);
              return;
            }
            if (eventName === 'output_plugin_interaction') {
              const record = data as OutputPluginInteractionStreamEvent;
              if (record && typeof record.pluginId === 'string' && typeof record.instanceId === 'string') {
                pluginInteractionHandler(record);
              }
              return;
            }
            if (data && typeof data === 'object') {
              handleSessionEvent(data as DockEvent);
            }
          },
          onReconnect: () => {
            if (!disposed && !denied) reconnect();
          },
          onError: code => {
            if (disposed || denied) return;
            // 除权限拒绝外，任何单会话 WS 订阅异常（远端流错误/背压溢出/回放异常等）立即无感退化到既有 SSE 链路
            if (code !== 'FORBIDDEN') {
              stopWsSubscription();
              hadSseFallback = true;
              startSseFallback();
              reconnect();
            }
          }
        });
        syncWithWsMode(wsClient.getMode());
      } catch {
        stopWsSubscription();
        hadSseFallback = true;
        startSseFallback();
      }
    } else {
      startSseFallback();
    }

    return () => {
      disposed = true;
      if (fsStaleTimer !== null) {
        clearTimeout(fsStaleTimer);
        fsStaleTimer = null;
      }
      toolTracker.clear();
      unregisterSnapshotListener();
      stopWsSubscription();
      stopSseFallback();
      window.removeEventListener('agentdock:web-access-denied', closeOnDenied);
      if (frame) cancelAnimationFrame(frame);
      // 收尾时把残余事件写进**本次订阅的** queryKey：sessionId 变化时这个 cleanup
      // 先于新 effect 执行，闭包里的 queryKey 仍指向旧会话，不会串台。
      flush();
    };
  }, [sessionId, effectiveNodeId, enabled, runId, queryClient]);
}
