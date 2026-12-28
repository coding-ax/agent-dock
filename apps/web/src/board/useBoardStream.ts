import { useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { AggregatedBoardsResponse, BoardItemLiveDigest, HydratedBoard } from '../api';
import { trackExternalEventSource } from '../global-event-stream';
import { buildBoardStreamUrl, isRemoteNodeId, LOCAL_NODE_ID } from '../nodes/node-routing';
import { createVisibilitySuspendController } from '../visibility-suspend';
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
 * 看板单连接多路复用 SSE（本机 `/api/boards/stream` 或远端 `/api/nodes/:nodeId/proxy/api/boards/stream`）：
 * - card.progress：直接原地合并进对应节点的看板缓存（及聚合看板的对应节点快照），300ms 节流实时更新单行工具步与耗时，零闪屏；
 * - board.mutated：CLI / 主小猫 / 另一标签页改动看板时实时刷新，并触发主小猫「整理看板」动效与提示条；
 * - task.updated：便签验收通过时触发主小猫庆祝特效；
 * - 切换目标节点时干净关闭旧流并重置 `lastEventId`，严格保证全站最多同时保持 1 条看板 SSE 连接。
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
    if (!enabled || typeof EventSource === 'undefined') return;
    let closed = false;
    let denied = false;
    let suspended = false;
    let lastEventId: string | undefined;
    let source: EventSource | null = null;
    let reconnectTimer: number | undefined;

    const recordLastEventId = (event: Event) => {
      const id = (event as MessageEvent).lastEventId;
      if (typeof id === 'string' && id) lastEventId = id;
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

    const invalidateScope = (extraBoardId?: string) => {
      void qc.invalidateQueries({ queryKey: boardListQueryKey(scopeNodeId) });
      const curId = activeIdRef.current;
      if (curId) void qc.invalidateQueries({ queryKey: boardQueryKey(curId, scopeNodeId) });
      if (extraBoardId && extraBoardId !== curId) {
        void qc.invalidateQueries({ queryKey: boardQueryKey(extraBoardId, scopeNodeId) });
      }
      void qc.invalidateQueries({ queryKey: NODES_BOARDS_QUERY_KEY });
    };

    const connect = () => {
      if (closed || denied || suspended || source) return;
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
          const payload = JSON.parse((event as MessageEvent<string>).data) as BoardProgressEvent;
          if (!payload.items?.length) return;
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
        } catch {
          /* ignore malformed SSE frames */
        }
      });

      nextSource.addEventListener('board.mutated', event => {
        recordLastEventId(event);
        try {
          const payload = JSON.parse((event as MessageEvent<string>).data) as BoardMutatedEvent;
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
        } catch {
          /* ignore */
        }
      });

      nextSource.addEventListener('task.updated', event => {
        recordLastEventId(event);
        try {
          const payload = JSON.parse((event as MessageEvent<string>).data) as BoardTaskUpdatedEvent;
          invalidateScope();
          void qc.invalidateQueries({
            queryKey: isRemoteScope ? ['assistant-state', scopeNodeId] : ['assistant-state']
          });
          if (payload.state === 'closed') {
            useBoardStore.getState().triggerCelebrate('任务已验收完成！');
          }
        } catch {
          /* ignore */
        }
      });

      nextSource.addEventListener('kitten.state', event => {
        recordLastEventId(event);
        try {
          const payload = JSON.parse((event as MessageEvent<string>).data) as BoardKittenStateEvent;
          if (payload.mood) {
            useBoardStore.getState().flashKitten(payload.mood as never, payload.text ?? payload.message, 3_600);
          }
        } catch {
          /* ignore */
        }
      });

      nextSource.onerror = () => {
        if (closed || denied || suspended) return;
        setStatus('reconnecting');
        closeSource();
        reconnectTimer = window.setTimeout(connect, 2_200);
      };
    };

    const closeOnDenied = () => {
      denied = true;
      closeSource();
    };
    window.addEventListener('agentdock:web-access-denied', closeOnDenied);

    // 后台标签页挂起看板 SSE 释放连接槽位，切回前台时带 after 增量续连并刷新看板快照（#25）。
    const visibility = createVisibilitySuspendController({
      onSuspend: () => {
        suspended = true;
        closeSource();
      },
      onResume: () => {
        suspended = false;
        if (closed || denied) return;
        connect();
        invalidateScope();
      }
    });

    connect();
    return () => {
      closed = true;
      visibility.dispose();
      window.removeEventListener('agentdock:web-access-denied', closeOnDenied);
      closeSource();
    };
  }, [enabled, qc, scopeNodeId, isRemoteScope]);

  return status;
}
