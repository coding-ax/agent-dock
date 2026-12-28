import { useEffect } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../api';
import { subscribeGlobalChannel } from '../global-event-stream';

export const NODES_QUERY_KEY = ['nodes'] as const;
export const NODES_SESSIONS_QUERY_KEY = ['nodes-sessions'] as const;
export const NODES_AGENTS_QUERY_KEY = ['nodes-agents'] as const;
export const NODES_BOARDS_QUERY_KEY = ['nodes-boards'] as const;
export const NODE_PAIRINGS_QUERY_KEY = ['node-pairings'] as const;
export const NODE_ACCESS_TOKENS_QUERY_KEY = ['node-access-tokens'] as const;
export const NODE_HUB_LINKS_QUERY_KEY = ['node-hub-links'] as const;

export function useNodesOverview(enabled: boolean) {
  return useQuery({
    queryKey: NODES_QUERY_KEY,
    queryFn: api.nodes,
    enabled,
    staleTime: 10_000,
    refetchInterval: enabled ? 15_000 : false,
    refetchOnWindowFocus: true
  });
}

export function useNodesSessions(enabled: boolean) {
  return useQuery({
    queryKey: NODES_SESSIONS_QUERY_KEY,
    queryFn: () => api.nodesSessions(),
    enabled,
    refetchInterval: enabled ? 3_000 : false,
    refetchIntervalInBackground: true
  });
}

export function useNodesAgents(enabled: boolean) {
  return useQuery({
    queryKey: NODES_AGENTS_QUERY_KEY,
    queryFn: api.nodesAgents,
    enabled,
    staleTime: 15_000,
    refetchOnWindowFocus: false
  });
}

/**
 * 订阅全局多路复用 SSE 的 `nodes` 通道（`/api/events/stream?channels=...,nodes`，#211）：
 * - 复用跨标签页单条全局 SSE 连接，不再单独开辟 `/api/nodes/stream`，零额外 HTTP/1.1 连接开销；
 * - 单机态（主界面且无远端节点）不注册监听器；接入远端节点或打开「节点互联」设置面板时自动启用；
 * - 切回前台时顺手失效节点查询，确保休眠恢复后状态即时一致。
 */
export function useNodesStream(enabled: boolean): void {
  const qc = useQueryClient();

  useEffect(() => {
    if (!enabled) return;
    let disposed = false;
    let invalidateTimer: number | undefined;
    let pendingHubLinks = false;

    const scheduleInvalidate = (includeHubLinks: boolean) => {
      if (disposed) return;
      if (includeHubLinks) pendingHubLinks = true;
      if (invalidateTimer !== undefined) return;
      invalidateTimer = window.setTimeout(() => {
        invalidateTimer = undefined;
        const refreshHubLinks = pendingHubLinks;
        pendingHubLinks = false;
        if (disposed) return;
        void qc.invalidateQueries({ queryKey: NODES_QUERY_KEY });
        void qc.invalidateQueries({ queryKey: NODES_SESSIONS_QUERY_KEY });
        void qc.invalidateQueries({ queryKey: NODES_AGENTS_QUERY_KEY });
        void qc.invalidateQueries({ queryKey: NODES_BOARDS_QUERY_KEY });
        void qc.invalidateQueries({ queryKey: NODE_PAIRINGS_QUERY_KEY });
        if (refreshHubLinks) {
          void qc.invalidateQueries({ queryKey: NODE_HUB_LINKS_QUERY_KEY });
        }
      }, 120);
    };

    const unsubscribe = subscribeGlobalChannel('nodes', frame => {
      if (frame.event === 'node.updated' || frame.event === 'node.removed') {
        scheduleInvalidate(false);
      } else if (frame.event === 'hub_link.updated') {
        scheduleInvalidate(true);
      }
    });

    let wasHidden = typeof document !== 'undefined' && document.visibilityState === 'hidden';
    const onVisibilityChange = () => {
      if (typeof document === 'undefined') return;
      const hidden = document.visibilityState === 'hidden';
      if (wasHidden && !hidden) {
        scheduleInvalidate(true);
      }
      wasHidden = hidden;
    };
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange);
    }

    return () => {
      disposed = true;
      unsubscribe();
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
      if (invalidateTimer !== undefined) window.clearTimeout(invalidateTimer);
    };
  }, [enabled, qc]);
}
