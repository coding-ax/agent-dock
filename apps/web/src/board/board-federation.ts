import type {
  AggregatedBoardsResponse,
  HydratedBoardColumn,
  HydratedBoardItem,
  NodeDescriptor,
  NodeStatus,
  Session
} from '../api';
import { isRemoteNodeId, LOCAL_NODE_ID } from '../nodes/node-routing';
import { NODES_BOARDS_QUERY_KEY } from '../nodes/useNodes';

export { NODES_BOARDS_QUERY_KEY };

/** 按节点作用域构造看板列表查询键（本机保持 ['boards'] 100% 兼容既有缓存失效逻辑）。 */
export function boardListQueryKey(nodeId?: string | null): readonly unknown[] {
  return isRemoteNodeId(nodeId) ? (['boards', nodeId] as const) : (['boards'] as const);
}

/** 按节点作用域构造单个看板水合态查询键（本机保持 ['board', boardId] 兼容既有缓存逻辑）。 */
export function boardQueryKey(boardId: string, nodeId?: string | null): readonly unknown[] {
  return isRemoteNodeId(nodeId) ? (['board', nodeId, boardId] as const) : (['board', boardId] as const);
}

export interface BoardNodeScopeState {
  /** 'local'：本机可编辑看板；'remote'：指定远端节点可编辑看板；'all'：全部在线节点聚合看板。 */
  mode: 'local' | 'remote' | 'all';
  /** 当前展示的节点范围键：'local' | 'all' | <remoteNodeId> */
  scopeKey: string;
  /** 当 mode === 'remote' 时为具体远端 nodeId；否则为 undefined（本机直连）。 */
  effectiveNodeId?: string;
  activeNode?: NodeDescriptor;
  isOffline: boolean;
}

/** 根据多节点状态与当前节点筛选解析看板目标作用域（单机 0 远端节点恒落 local，零额外噪音）。 */
export function resolveBoardNodeScope(input: {
  hasRemote: boolean;
  nodeFilter?: string | null;
  nodes?: readonly NodeDescriptor[];
}): BoardNodeScopeState {
  if (!input.hasRemote) {
    const localNode = input.nodes?.find(node => node.isLocal || node.id === LOCAL_NODE_ID);
    return {
      mode: 'local',
      scopeKey: LOCAL_NODE_ID,
      effectiveNodeId: undefined,
      activeNode: localNode,
      isOffline: false
    };
  }
  const normalized = input.nodeFilter?.trim();
  if (!normalized || normalized === 'all') {
    return {
      mode: 'all',
      scopeKey: 'all',
      effectiveNodeId: undefined,
      activeNode: undefined,
      isOffline: false
    };
  }
  if (normalized === LOCAL_NODE_ID) {
    const localNode = input.nodes?.find(node => node.isLocal || node.id === LOCAL_NODE_ID);
    return {
      mode: 'local',
      scopeKey: LOCAL_NODE_ID,
      effectiveNodeId: undefined,
      activeNode: localNode,
      isOffline: false
    };
  }
  const matched = input.nodes?.find(node => node.id === normalized);
  if (!matched || matched.isLocal) {
    const localNode = input.nodes?.find(node => node.isLocal || node.id === LOCAL_NODE_ID);
    return {
      mode: 'local',
      scopeKey: LOCAL_NODE_ID,
      effectiveNodeId: undefined,
      activeNode: localNode,
      isOffline: false
    };
  }
  return {
    mode: 'remote',
    scopeKey: matched.id,
    effectiveNodeId: matched.id,
    activeNode: matched,
    isOffline: matched.status !== 'online'
  };
}

const CANONICAL_COLUMN_MERGE_KEYS: Record<string, string> = {
  '需要你': 'needs_you',
  'needs you': 'needs_you',
  '进行中': 'running',
  'running': 'running',
  '待验收': 'review',
  'review': 'review',
  'in review': 'review',
  '近期完成': 'recent_done',
  'recent done': 'recent_done',
  '近期会话': 'recent_sessions',
  'recent sessions': 'recent_sessions',
  '待处理': 'todo',
  'to do': 'todo',
  '已完成': 'done',
  'done': 'done'
};

/** 归一化内置列名称（中英文互通），使多机默认状态列在「全部节点」聚合视图中自然对齐。 */
export function normalizeColumnMergeKey(name: string): string {
  const cleaned = name.trim().toLowerCase();
  return CANONICAL_COLUMN_MERGE_KEYS[cleaned] ?? cleaned;
}

export interface BoardItemProvenance {
  /** 跨节点聚合视图下的复合卡片 ID（`${nodeId}::${rawItemId}`） */
  federatedId: string;
  /** 源节点上的真实卡片 ID */
  rawItemId: string;
  /** 源节点 ID（本机为 'local'，远端为真实 nodeId） */
  nodeId: string;
  /** 源节点展示名 */
  nodeName: string;
  isLocal: boolean;
  /** 源节点上的真实看板 ID */
  boardId: string;
  /** 源节点上的真实列 ID */
  columnId: string;
  /** 源节点该看板的原始列列表（供详情抽屉按源节点真实列切换） */
  sourceColumns: HydratedBoardColumn[];
}

export interface DegradedBoardNode {
  nodeId: string;
  nodeName: string;
  status: NodeStatus;
  error?: string;
}

export interface MergedFederatedBoard {
  columns: HydratedBoardColumn[];
  summary: {
    totalItems: number;
    running: number;
    needsAttention: number;
    review: number;
    done: number;
  };
  onlineNodeCount: number;
  totalNodeCount: number;
  degradedNodes: DegradedBoardNode[];
  provenanceByItemId: Map<string, BoardItemProvenance>;
  /** 聚合列 ID -> 各节点源看板列映射（跨节点聚合视图下拖拽/快捷移列时按卡片源节点精准映射目标列）。 */
  sourceColumnByMergedId: Map<string, Record<string, { boardId: string; columnId: string }>>;
}

/**
 * 将 `/api/nodes/boards?hydrated=1` 返回的多节点默认看板合并为单一跨节点聚合列视图：
 * - 以本机列顺序为主骨架，同语义列（含中英文内置别名）自动汇聚；远端独有列追加在末尾；
 * - 每张卡片赋予全局唯一复合 `id = ${nodeId}::${rawItem.id}` 防止多机 `brd_status_default` 虚拟卡 ID 冲突；
 * - 完整保留每张卡片的源 `(nodeId, boardId, columnId, rawItemId, sourceColumns)` 溯源，详情抽屉/验收/移列/跳会话全链路精准路由。
 */
export function mergeFederatedBoards(aggregated: AggregatedBoardsResponse | undefined): MergedFederatedBoard {
  const provenanceByItemId = new Map<string, BoardItemProvenance>();
  const sourceColumnByMergedId = new Map<string, Record<string, { boardId: string; columnId: string }>>();
  const degradedNodes: DegradedBoardNode[] = [];

  if (!aggregated || !aggregated.nodes.length) {
    return {
      columns: [],
      summary: { totalItems: 0, running: 0, needsAttention: 0, review: 0, done: 0 },
      onlineNodeCount: 0,
      totalNodeCount: 0,
      degradedNodes,
      provenanceByItemId,
      sourceColumnByMergedId
    };
  }

  // 本机排首位，其余按节点列表顺序
  const orderedNodes = [...aggregated.nodes].sort((a, b) => (a.isLocal === b.isLocal ? 0 : a.isLocal ? -1 : 1));
  const mergedOrder: string[] = [];
  const mergedByKey = new Map<string, HydratedBoardColumn>();
  let onlineNodeCount = 0;

  for (const node of orderedNodes) {
    if (node.degraded || !node.hydrated) {
      if (!node.isLocal || node.degraded) {
        degradedNodes.push({
          nodeId: node.nodeId,
          nodeName: node.nodeName,
          status: node.status,
          ...(node.error ? { error: node.error } : {})
        });
      }
      continue;
    }
    onlineNodeCount += 1;
    const sourceBoardId = node.hydrated.board.id;
    const sourceColumns = node.hydrated.columns;

    for (const col of sourceColumns) {
      const mergeKey = normalizeColumnMergeKey(col.name);
      const mergedColId = `agg:${mergeKey}`;
      let target = mergedByKey.get(mergeKey);
      if (!target) {
        target = {
          ...col,
          id: mergedColId,
          boardId: 'all',
          items: []
        };
        mergedByKey.set(mergeKey, target);
        mergedOrder.push(mergeKey);
        sourceColumnByMergedId.set(mergedColId, {});
      } else if (target.collapsed && !col.collapsed && col.items.length > 0) {
        // 若远端该列有活跃项且未折叠，沿用未折叠展示避免遗漏待处理卡片
        target.collapsed = false;
      }

      const mapForCol = sourceColumnByMergedId.get(mergedColId)!;
      if (!mapForCol[node.nodeId]) {
        mapForCol[node.nodeId] = { boardId: sourceBoardId, columnId: col.id };
      }

      for (const item of col.items) {
        const federatedId = `${node.nodeId}::${item.id}`;
        const federatedItem: HydratedBoardItem = {
          ...item,
          id: federatedId,
          boardId: 'all',
          columnId: mergedColId
        };
        target.items.push(federatedItem);
        provenanceByItemId.set(federatedId, {
          federatedId,
          rawItemId: item.id,
          nodeId: node.nodeId,
          nodeName: node.nodeName,
          isLocal: node.isLocal,
          boardId: sourceBoardId,
          columnId: col.id,
          sourceColumns
        });
      }
    }
  }

  let totalItems = 0;
  let running = 0;
  let needsAttention = 0;
  let review = 0;
  let done = 0;

  const columns: HydratedBoardColumn[] = mergedOrder.map(key => {
    const col = mergedByKey.get(key)!;
    col.items.sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      const timeA = a.live.updatedAt || a.updatedAt;
      const timeB = b.live.updatedAt || b.updatedAt;
      return timeB.localeCompare(timeA);
    });
    for (const item of col.items) {
      totalItems += 1;
      if (item.live.visualState === 'running' || item.live.visualState === 'thinking') running += 1;
      else if (
        item.live.visualState === 'waiting_approval'
        || item.live.visualState === 'needs_user'
        || item.live.visualState === 'failed'
        || item.live.visualState === 'plan'
      ) {
        needsAttention += 1;
      } else if (item.live.visualState === 'review') review += 1;
      else if (item.live.visualState === 'done') done += 1;
    }
    return col;
  });

  return {
    columns,
    summary: { totalItems, running, needsAttention, review, done },
    onlineNodeCount,
    totalNodeCount: orderedNodes.length,
    degradedNodes,
    provenanceByItemId,
    sourceColumnByMergedId
  };
}

/**
 * 当远端看板卡片关联的会话尚未进入最近一次 `/api/nodes/sessions` 轮询（如刚创建或已归档会话）时，
 * 从卡片实时摘要构建轻量兜底 `Session`，确保点击卡片即可直接打开详情抽屉或跳入完整会话而不 404。
 */
export function buildFallbackRemoteSession(
  item: HydratedBoardItem,
  nodeId: string,
  nodeName: string,
  offline = false
): Session | undefined {
  const sessionId = item.live.sessionId;
  if (!sessionId || !isRemoteNodeId(nodeId)) return undefined;
  const stamp = item.live.updatedAt || item.updatedAt;
  return {
    id: sessionId,
    agentId: item.live.agentId ?? 'codex',
    state: item.live.sessionState ?? 'idle',
    cwd: item.live.cwd ?? '',
    ...(item.live.model ? { model: item.live.model } : {}),
    ...(item.live.source ? { source: item.live.source } : {}),
    ...(item.live.archived ? { archivedAt: stamp } : {}),
    title: item.live.title,
    lastMessageAt: stamp,
    runId: `remote:${nodeId}:${sessionId}`,
    createdAt: item.live.startedAt || item.createdAt,
    updatedAt: stamp,
    nodeId,
    nodeName: nodeName || nodeId,
    nodeOffline: offline,
    nodeStale: offline
  };
}
