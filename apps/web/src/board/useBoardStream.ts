import { useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { AggregatedBoardsResponse, BoardItemLiveDigest, HydratedBoard } from '../api';
import { trackExternalEventSource } from '../global-event-stream';
import { buildBoardStreamUrl, isRemoteNodeId, LOCAL_NODE_ID } from '../nodes/node-routing';
import { getRealtimeWsClient, type RealtimeTransportMode } from '../realtime-ws-client';
import { createManagedStreamLifecycle, type ManagedStreamLifecycle } from '../sse-slot-coordinator';
import { boardListQueryKey, boardQueryKey, NODES_BOARDS_QUERY_KEY } from './board-federation';
import { useBoardStore } from './board-store';

export type BoardStreamStatus = 'connecting' | 'live' | 'reconnecting';

interface BoardProgressEvent {
  items: Array<{
    sessionId: string;
    state?: BoardItemLiveDigest['sessionState'];
    activity?: string;
    activeToolName?: string;
    activeToolInput?: unknown;
    pendingPermissionTitle?: string;
    updatedAt?: string;
  }>;
}

interface BoardMutatedEvent {
  boardId?: string;
  kind?: string;
  actor?: string;
  clientMutationId?: string;
  summary?: string;
}

interface BoardTaskUpdatedEvent {
  taskId?: string;
  state?: string;
  kind?: string;
}

interface BoardKittenStateEvent {
  mood?: string;
  text?: string;
  message?: string;
}

function patchHydratedBoardProgress(
  current: HydratedBoard | undefined,
  bySession: ReadonlyMap<string, BoardProgressEvent['items'][number]>
): HydratedBoard | undefined {
  if (!current) return current;
  let touched = false;
  const columns = current.columns.map(col => {
    let colTouched = false;
    const items = col.items.map(item => {
      if (!item.live.sessionId) return item;
      const patch = bySession.get(item.live.sessionId);
      if (!patch) return item;
      colTouched = true;
      touched = true;
      const nextLive: BoardItemLiveDigest = {
        ...item.live,
        ...(patch.state ? { sessionState: patch.state } : {}),
        ...(patch.activity ? { activity: patch.activity } : {}),
        ...(patch.activeToolName !== undefined ? { activeToolName: patch.activeToolName } : {}),
        ...(patch.activeToolInput !== undefined ? { activeToolInput: patch.activeToolInput } : {}),
        ...(patch.pendingPermissionTitle !== undefined ? { pendingPermissionTitle: patch.pendingPermissionTitle } : {}),
        updatedAt: patch.updatedAt || item.live.updatedAt
      };
      return {
        ...item,
        live: nextLive
      };
    });
    return colTouched ? { ...col, items } : col;
  });
  return touched ? { ...current, columns } : current;
}

/**
 * 看板实时事件流（本机 WS 优先 + 无感 SSE 降级；远端节点走代理 SSE `/api/nodes/:nodeId/proxy/api/boards/stream`）：
 * - card.progress：直接原地合并进对应节点的看板缓存（及聚合看板的对应节点快照），300ms 节流实时更新单行工具步与耗时，零闪屏；
 * - board.mutated：CLI / 主小猫 / 另一标签页改动看板时实时刷新，并触发主小猫「整理看板」动效与提示条；
 * - task.updated：便签验收通过时触发主小猫庆祝特效；
 * - 切换目标节点时干净关闭旧订阅/旧流并重置游标，本机优先复用全局多路 WS，远端及 WS 降级均受跨标签页 SSE 槽位协调保护。
 */
export function useBoardStream(
  activeBoardId: string | undefined,
  enabled = true,
  nodeId?: string
) {
  const qc = useQueryClient();
  const [status, setStatus] = useState<BoardStreamStatus>('connecting');
  const activeIdRef = useRef(activeBoardId);
  activeIdRef.current = activeBoardId;
  const scopeNodeId = isRemoteNodeId(nodeId) ? nodeId : LOCAL_NODE_ID;
  const isRemoteScope = scopeNodeId !== LOCAL_NODE_ID;

  useEffect(() => {
    if (!enabled) return;
    const wsClient = getRealtimeWsClient();
    const useWs = !isRemoteScope && wsClient.isAvailable();
    const sseAvailable = typeof EventSource !== 'undefined';
    if (!useWs && !sseAvailable) return;

    let closed = false;
    let denied = false;
    let suspended = false;
    let lastEventId: string | undefined;
    let lastSeq: number | undefined;
    let source: EventSource | null = null;
    let lifecycle: ManagedStreamLifecycle | null = null;
    let wsUnsub: (() => void) | null = null;
    let wsModeUnsub: (() => void) | null = null;
    let hadSseFallback = false;
    let reconnectTimer: number | undefined;

    const recordCursor = (id?: string, seq?: number) => {
      if (typeof id === 'string' && id) {
        lastEventId = id;
        const parsed = Number(id);
        if (Number.isFinite(parsed) && parsed >= 0) {
          lastSeq = Math.max(lastSeq ?? 0, Math.floor(parsed));
        }
      }
      if (typeof seq === 'number' && Number.isFinite(seq) && seq >= 0) {
        const floored = Math.floor(seq);
        lastSeq = Math.max(lastSeq ?? 0, floored);
        lastEventId = String(lastSeq);
      }
    };

    const recordLastEventId = (event: Event) => {
      const id = (event as MessageEvent).lastEventId;
      recordCursor(typeof id === 'string' ? id : undefined);
    };

    const invalidateScope = (extraBoardId?: string) => {
      void qc.invalidateQueries({ queryKey: boardListQueryKey(scopeNodeId) });
      const curId = activeIdRef.current;
      if (curId) void qc.invalidateQueries({ queryKey: boardQueryKey(curId, scopeNodeId) });
      if (extraBoardId && extraBoardId !== curId) {
        void qc.invalidateQueries({ queryKey: boardQueryKey(extraBoardId, scopeNodeId) });
      }
      void qc.invalidateQueries({ queryKey: NODES_BOARDS_QUERY_KEY });
    };

    const handleCardProgress = (payload: BoardProgressEvent) => {
      if (!payload?.items?.length) return;
      const bySession = new Map(payload.items.map(item => [item.sessionId, item]));
      const boardKeyId = activeIdRef.current;
      if (boardKeyId) {
        qc.setQueryData<HydratedBoard>(boardQueryKey(boardKeyId, scopeNodeId), current =>
          patchHydratedBoardProgress(current, bySession)
        );
      }
      qc.setQueryData<AggregatedBoardsResponse>(NODES_BOARDS_QUERY_KEY, current => {
        if (!current) return current;
        let touched = false;
        const nodes = current.nodes.map(entry => {
          if (entry.nodeId !== scopeNodeId || !entry.hydrated) return entry;
          const patched = patchHydratedBoardProgress(entry.hydrated, bySession);
          if (patched === entry.hydrated) return entry;
          touched = true;
          return { ...entry, hydrated: patched };
        });
        return touched ? { ...current, nodes } : current;
      });
    };

    const handleBoardMutated = (payload: BoardMutatedEvent) => {
      const store = useBoardStore.getState();
      if (store.consumeOwnMutation(payload.clientMutationId)) return;
      invalidateScope(payload.boardId);
      if (payload.actor === 'kitten') {
        store.flashKitten('tidying', payload.summary || '小猫刚整理了看板', 4_000);
        store.showTidyBanner(payload.summary || '主小猫刚刚调整了看板布局');
      } else if (payload.actor === 'cli') {
        store.flashKitten('tidying', 'CLI 同步了看板改动', 3_200);
        store.showTidyBanner(payload.summary || '已同步 CLI 看板更新');
      }
    };

    const handleTaskUpdated = (payload: BoardTaskUpdatedEvent) => {
      invalidateScope();
      void qc.invalidateQueries({
        queryKey: isRemoteScope ? ['assistant-state', scopeNodeId] : ['assistant-state']
      });
      if (payload.state === 'closed') {
        useBoardStore.getState().triggerCelebrate('任务已验收完成！');
      }
    };

    const handleKittenState = (payload: BoardKittenStateEvent) => {
      if (payload.mood) {
        useBoardStore.getState().flashKitten(payload.mood as never, payload.text ?? payload.message, 3_600);
      }
    };

    const closeSource = () => {
      window.clearTimeout(reconnectTimer);
      reconnectTimer = undefined;
      if (!source) return;
      const current = source;
      source = null;
      current.close();
      trackExternalEventSource('board', -1);
    };

    const connectSse = () => {
      if (closed || denied || suspended || source || !sseAvailable) return;
      setStatus(prev => (prev === 'live' ? 'live' : 'connecting'));
      const url = buildBoardStreamUrl({
        nodeId: scopeNodeId,
        ...(lastEventId ? { after: lastEventId } : {})
      });
      const nextSource = new EventSource(url);
      source = nextSource;
      trackExternalEventSource('board', 1);

      nextSource.addEventListener('ready', event => {
        recordLastEventId(event);
        if (!closed) setStatus('live');
      });
      nextSource.onopen = () => {
        if (!closed) setStatus('live');
      };

      nextSource.addEventListener('card.progress', event => {
        recordLastEventId(event);
        try {
          handleCardProgress(JSON.parse((event as MessageEvent<string>).data) as BoardProgressEvent);
        } catch {
          /* ignore malformed SSE frames */
        }
      });

      nextSource.addEventListener('board.mutated', event => {
        recordLastEventId(event);
        try {
          handleBoardMutated(JSON.parse((event as MessageEvent<string>).data) as BoardMutatedEvent);
        } catch {
          /* ignore */
        }
      });

      nextSource.addEventListener('task.updated', event => {
        recordLastEventId(event);
        try {
          handleTaskUpdated(JSON.parse((event as MessageEvent<string>).data) as BoardTaskUpdatedEvent);
        } catch {
          /* ignore */
        }
      });

      nextSource.addEventListener('kitten.state', event => {
        recordLastEventId(event);
        try {
          handleKittenState(JSON.parse((event as MessageEvent<string>).data) as BoardKittenStateEvent);
        } catch {
          /* ignore */
        }
      });

      nextSource.onerror = () => {
        if (closed || denied || suspended) return;
        setStatus('reconnecting');
        closeSource();
        reconnectTimer = window.setTimeout(connectSse, 2_200);
      };
    };

    const stopSseFallback = () => {
      suspended = false;
      if (lifecycle) {
        lifecycle.dispose();
        lifecycle = null;
      }
      closeSource();
    };

    const startSseFallback = () => {
      if (closed || denied || !sseAvailable || lifecycle) return;
      // 跨标签页槽位协调 + 后台挂起（#25 / #211）：切回前台或重新获得槽位时带 after 增量续连并刷新看板快照。
      lifecycle = createManagedStreamLifecycle({
        kind: 'board',
        onSuspend: () => {
          suspended = true;
          closeSource();
        },
        onResume: () => {
          suspended = false;
          if (closed || denied) return;
          connectSse();
          invalidateScope();
        }
      });

      if (lifecycle.isActive()) {
        suspended = false;
        connectSse();
      } else {
        suspended = true;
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

    const closeOnDenied = () => {
      denied = true;
      stopWsSubscription();
      stopSseFallback();
    };
    window.addEventListener('agentdock:web-access-denied', closeOnDenied);

    if (useWs) {
      const syncWithWsMode = (nextMode: RealtimeTransportMode) => {
        if (closed || denied) return;
        if (nextMode === 'sse-fallback') {
          hadSseFallback = true;
          startSseFallback();
        } else if (nextMode === 'ws') {
          if (hadSseFallback) {
            hadSseFallback = false;
            stopSseFallback();
            invalidateScope();
          } else {
            stopSseFallback();
          }
          setStatus('live');
        } else if (nextMode === 'ws-reconnecting') {
          setStatus('reconnecting');
        } else if (nextMode === 'ws-connecting') {
          setStatus(prev => (prev === 'live' ? 'live' : 'connecting'));
        }
      };

      try {
        wsModeUnsub = wsClient.onModeChange(syncWithWsMode);
        wsUnsub = wsClient.subscribeBoard({
          getAfter: () => lastSeq,
          onSubscribed: () => {
            if (!closed) setStatus('live');
          },
          onReconnect: () => {
            if (!closed && !denied) {
              setStatus('live');
              invalidateScope();
            }
          },
          onEvent: (eventName, data, id, seq) => {
            if (closed || denied) return;
            recordCursor(id, seq ?? (typeof (data as { seq?: unknown })?.seq === 'number' ? (data as { seq: number }).seq : undefined));
            if (!data || typeof data !== 'object') return;
            if (eventName === 'card.progress') handleCardProgress(data as BoardProgressEvent);
            else if (eventName === 'board.mutated') handleBoardMutated(data as BoardMutatedEvent);
            else if (eventName === 'task.updated') handleTaskUpdated(data as BoardTaskUpdatedEvent);
            else if (eventName === 'kitten.state') handleKittenState(data as BoardKittenStateEvent);
          },
          onError: code => {
            if (closed || denied) return;
            // 除权限拒绝外，看板 WS 订阅异常时无感退化到既有 SSE 通道
            if (code !== 'FORBIDDEN') {
              stopWsSubscription();
              hadSseFallback = true;
              startSseFallback();
              invalidateScope();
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
      closed = true;
      stopWsSubscription();
      stopSseFallback();
      window.removeEventListener('agentdock:web-access-denied', closeOnDenied);
    };
  }, [enabled, qc, scopeNodeId, isRemoteScope]);

  return status;
}
