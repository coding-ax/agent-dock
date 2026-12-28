import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject
} from 'react';
import {
  DndContext,
  DragOverlay,
  KeyboardSensor,
  PointerSensor,
  TouchSensor,
  closestCorners,
  pointerWithin,
  useSensor,
  useSensors,
  type CollisionDetection,
  type DragEndEvent,
  type DragStartEvent
} from '@dnd-kit/core';
import {
  SortableContext,
  horizontalListSortingStrategy,
  sortableKeyboardCoordinates
} from '@dnd-kit/sortable';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  CheckSquare,
  Columns3,
  Download,
  Filter,
  Layers,
  LayoutGrid,
  ListPlus,
  LoaderCircle,
  Menu,
  MoreHorizontal,
  PawPrint,
  Plus,
  RefreshCw,
  Rows3,
  Rows4,
  Search,
  Sparkles,
  Star,
  Trash2,
  WifiOff,
  X,
  Zap
} from 'lucide-react';
import { CustomSelect, type CustomSelectOption } from '../CustomSelect';
import {
  api,
  type Agent,
  type AssistantTask,
  type BoardDensity,
  type BoardTemplatePayload,
  type BoardViewMode,
  type BoardVisualState,
  type HydratedBoard,
  type HydratedBoardColumn,
  type HydratedBoardItem,
  type NodeDescriptor,
  type NodeStatus,
  type Session
} from '../api';
import {
  hasRemoteNodes,
  isNodeOffline,
  isRemoteNodeId,
  LOCAL_NODE_ID,
  matchesProjectNode,
  registerSessionNode
} from '../nodes/node-routing';
import { HoverTooltip } from '../HoverTooltip';
import { IconButton, SlidingSegmented } from '../ui-controls';
import { Disclosure } from '../Disclosure';
import { ExitGate } from '../ExitGate';
import { SessionPane } from '../SessionPane';
import { useCompanion } from '../companion/useCompanion';
import { prefersReducedMotion, springEasing } from '../companion/effects';
import { useToast } from '../Toast';
import { BoardCardSurface, SortableBoardCard, type BoardCardActionHandlers } from './BoardCard';
import { BoardColumn } from './BoardColumn';
import { BoardDetailDrawer } from './BoardDetailDrawer';
import { AddCardModal, ColumnEditorModal, CreateBoardModal, type ColumnEditorPayload, type CreateBoardPayload } from './BoardModals';
import { BoardPopoverMenu } from './BoardPopoverMenu';
import { KITTEN_DOCK_DROPPABLE_ID, KittenBoardDock } from './KittenBoardDock';
import {
  boardListQueryKey,
  boardQueryKey,
  buildFallbackRemoteSession,
  mergeFederatedBoards,
  NODES_BOARDS_QUERY_KEY,
  resolveBoardNodeScope
} from './board-federation';
import { nextClientMutationId, useBoardStore } from './board-store';
import {
  COLUMN_COLOR_STYLES,
  filterBoardColumns,
  isFilterActive,
  localizeBoardColumnName,
  localizeBoardName,
  toMentionedCard,
  type BoardFilterState
} from './board-utils';
import { useBoardStream } from './useBoardStream';
import './board.css';
import { useBi, useLocale } from '../i18n';

/**
 * FLIP 弹簧动画：当 CLI / 主小猫通过 SSE 重排或跨列移动卡片时，
 * 记录上一次渲染位置并弹簧滑到新位置（本地指针拖拽中跳过，避免与 dnd-kit 冲突）。
 */
function useBoardFlip(container: RefObject<HTMLElement | null>, signature: string, disabled: boolean) {
  const prev = useRef(new Map<string, { x: number; y: number }>());
  useLayoutEffect(() => {
    const root = container.current;
    if (!root) return;
    const elements = [...root.querySelectorAll<HTMLElement>('[data-board-flip-id]')];
    const next = new Map<string, { x: number; y: number }>();
    for (const el of elements) {
      const rect = el.getBoundingClientRect();
      next.set(el.dataset.boardFlipId!, { x: rect.left, y: rect.top });
    }
    if (!disabled && !prefersReducedMotion() && prev.current.size) {
      const easing = springEasing('soft');
      for (const el of elements) {
        const before = prev.current.get(el.dataset.boardFlipId!);
        const after = next.get(el.dataset.boardFlipId!);
        if (!before || !after) continue;
        const dx = before.x - after.x;
        const dy = before.y - after.y;
        if (Math.abs(dx) < 2 && Math.abs(dy) < 2) continue;
        if (Math.abs(dx) > 1200 || Math.abs(dy) > 900) continue;
        el.animate(
          [{ transform: `translate(${dx}px, ${dy}px)` }, { transform: 'translate(0, 0)' }],
          { duration: 420, easing }
        );
      }
    }
    prev.current = next;
  }, [container, signature, disabled]);
}

function useIsDesktop(): boolean {
  const [desktop, setDesktop] = useState(() => (typeof window !== 'undefined' ? window.matchMedia('(min-width: 768px)').matches : true));
  useEffect(() => {
    const mq = window.matchMedia('(min-width: 768px)');
    const onChange = () => setDesktop(mq.matches);
    onChange();
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);
  return desktop;
}

export interface BoardRemoteSessionTarget {
  nodeId: string;
  nodeName: string;
  nodeStatus?: NodeStatus;
  stale?: boolean;
}

export interface BoardWorkspaceProps {
  /** URL 显式指定的看板 ID（如 /boards/brd_xxx），为空时使用记忆的默认看板 */
  routeBoardId?: string;
  /** URL 显式指定的节点作用域（如 /boards/brd_xxx?node=node_linux），为空时沿用当前节点筛选 */
  routeNodeId?: string;
  /** 多节点互联时的全部节点清单（单机态为空或仅含本机，零额外 UI 噪音） */
  nodes?: NodeDescriptor[];
  /** 当前选中的节点筛选：'all' | 'local' | <nodeId>（与侧栏节点筛选共享） */
  nodeFilter?: string;
  /** 切换看板节点作用域（联动侧栏节点筛选） */
  onNodeFilterChange?: (next: string) => void;
  /** 按目标节点解析可用 Agent 列表（支持远端节点 Agent 图标与筛选） */
  resolveAgentsForNode?: (nodeId?: string) => Agent[];
  agents: Agent[];
  sessions: Session[];
  tasks: AssistantTask[];
  draggingSidebarSessionId?: string;
  onClearSidebarDrag(): void;
  onBoardRouteChange(boardId?: string, nodeId?: string): void;
  onOpenFullSession(sessionId: string, remoteTarget?: BoardRemoteSessionTarget): void;
  onOpenSidebar(): void;
  /** 顶级视图切换（事项 | 执行看板），渲染在顶栏最左侧，与事项总览保持同一位置。 */
  viewSwitcher?: ReactNode;
}

export function BoardWorkspace({
  viewSwitcher,
  routeBoardId,
  routeNodeId,
  nodes,
  nodeFilter = LOCAL_NODE_ID,
  onNodeFilterChange,
  resolveAgentsForNode,
  agents,
  sessions,
  tasks,
  draggingSidebarSessionId,
  onClearSidebarDrag,
  onBoardRouteChange,
  onOpenFullSession,
  onOpenSidebar
}: BoardWorkspaceProps) {
  const L = useBi();
  const locale = useLocale();
  const qc = useQueryClient();
  const companion = useCompanion();
  const notice = useToast(2_400);
  const isDesktop = useIsDesktop();

  const lastActiveBoardIdByNode = useBoardStore(s => s.lastActiveBoardIdByNode);
  const setLastActiveBoardIdForNode = useBoardStore(s => s.setLastActiveBoardIdForNode);
  const allNodesViewMode = useBoardStore(s => s.allNodesViewMode);
  const setAllNodesViewMode = useBoardStore(s => s.setAllNodesViewMode);
  const allNodesDensity = useBoardStore(s => s.allNodesDensity);
  const setAllNodesDensity = useBoardStore(s => s.setAllNodesDensity);
  const selectedCardIds = useBoardStore(s => s.selectedCardIds);
  const toggleCardSelected = useBoardStore(s => s.toggleCardSelected);
  const clearSelectedCards = useBoardStore(s => s.clearSelectedCards);
  const drawerCardId = useBoardStore(s => s.drawerCardId);
  const openDrawerCard = useBoardStore(s => s.openDrawerCard);
  const kittenChatOpen = useBoardStore(s => s.kittenChatOpen);
  const setKittenChatOpen = useBoardStore(s => s.setKittenChatOpen);
  const landedCardId = useBoardStore(s => s.recentlyLandedId);
  const tidyBanner = useBoardStore(s => s.tidyBanner);
  const mobileColumnByBoard = useBoardStore(s => s.mobileColumnByBoard);
  const setMobileColumn = useBoardStore(s => s.setMobileColumn);

  const hasRemote = useMemo(() => hasRemoteNodes(nodes), [nodes]);
  const nodeScope = useMemo(
    () => resolveBoardNodeScope({ hasRemote, nodeFilter, nodes }),
    [hasRemote, nodeFilter, nodes]
  );
  const isAllMode = nodeScope.mode === 'all';
  const isRemoteMode = nodeScope.mode === 'remote';
  const effectiveNodeId = nodeScope.effectiveNodeId;
  const activeNodeName = isRemoteMode
    ? (nodeScope.activeNode?.name || effectiveNodeId || L('远端节点', 'Remote Node'))
    : L('本机', 'Local');
  const lastActiveBoardId = lastActiveBoardIdByNode[nodeScope.scopeKey]
    ?? (nodeScope.scopeKey === LOCAL_NODE_ID ? useBoardStore.getState().lastActiveBoardId : undefined);

  const [filterOpen, setFilterOpen] = useState(false);
  const [filter, setFilter] = useState<BoardFilterState>({ query: '', agentId: 'all', visualState: 'all', ownerSessionId: 'all' });
  const [createBoardOpen, setCreateBoardOpen] = useState(false);
  const [columnModal, setColumnModal] = useState<{ open: boolean; editing: HydratedBoardColumn | null }>({ open: false, editing: null });
  const [addCardColumn, setAddCardColumn] = useState<HydratedBoardColumn | null>(null);
  const [boardMenuOpen, setBoardMenuOpen] = useState(false);
  const [renamingBoard, setRenamingBoard] = useState(false);
  const [renameDraft, setRenameDraft] = useState('');
  const [collapsedAggCols, setCollapsedAggCols] = useState<Record<string, boolean>>({});
  const [activeDrag, setActiveDrag] = useState<{ type: 'card'; item: HydratedBoardItem } | { type: 'column'; column: HydratedBoardColumn } | null>(null);

  const boardMenuRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLDivElement>(null);

  // 切换节点作用域时清空局部交互状态，避免跨节点抽屉/多选/菜单串台
  const prevScopeKeyRef = useRef(nodeScope.scopeKey);
  useEffect(() => {
    if (prevScopeKeyRef.current === nodeScope.scopeKey) return;
    prevScopeKeyRef.current = nodeScope.scopeKey;
    clearSelectedCards();
    openDrawerCard(undefined);
    setBoardMenuOpen(false);
    setRenamingBoard(false);
    setAddCardColumn(null);
    setColumnModal({ open: false, editing: null });
  }, [nodeScope.scopeKey, clearSelectedCards, openDrawerCard]);

  // 1a. 单节点模式（本机或具体远端节点）：拉取该节点的看板列表
  const boardsQuery = useQuery({
    queryKey: boardListQueryKey(effectiveNodeId),
    queryFn: () => api.boards(false, effectiveNodeId),
    enabled: !isAllMode && !nodeScope.isOffline,
    staleTime: 15_000,
    retry: isRemoteMode ? false : undefined
  });
  const boardList = boardsQuery.data?.boards ?? [];

  // 决定当前活跃看板 ID：仅当 URL routeNodeId 与当前节点一致时才采纳 routeBoardId，避免把本机自定义 boardId 带去请求远端导致 404
  const routeMatchesCurrentNode = (routeNodeId ?? LOCAL_NODE_ID) === nodeScope.scopeKey;
  const resolvedBoardId = useMemo(() => {
    if (isAllMode) return 'all';
    if (routeMatchesCurrentNode && routeBoardId && (!boardList.length || boardList.some(b => b.id === routeBoardId))) {
      return routeBoardId;
    }
    const serverDefault = boardList.find(b => b.isDefault)?.id;
    if (lastActiveBoardId && boardList.some(b => b.id === lastActiveBoardId)) return lastActiveBoardId;
    return serverDefault ?? boardList[0]?.id ?? 'default';
  }, [isAllMode, routeMatchesCurrentNode, routeBoardId, boardList, lastActiveBoardId]);

  // 1b. 单节点模式：拉取当前看板完整水合态
  const boardQuery = useQuery({
    queryKey: boardQueryKey(resolvedBoardId, effectiveNodeId),
    queryFn: () => api.board(resolvedBoardId, effectiveNodeId),
    enabled: !isAllMode && !nodeScope.isOffline,
    refetchInterval: nodeScope.isOffline ? false : 15_000,
    retry: isRemoteMode ? false : undefined
  });
  const hydrated = isAllMode ? undefined : boardQuery.data;
  const activeBoard = hydrated?.board;

  // 1c. 全部节点聚合模式：拉取 /api/nodes/boards?hydrated=1（单请求聚合本机 + 全部在线远端，离线/旧版节点优雅降级）
  const aggregatedBoardsQuery = useQuery({
    queryKey: NODES_BOARDS_QUERY_KEY,
    queryFn: () => api.nodesBoards({ hydrated: true }),
    enabled: isAllMode,
    refetchInterval: isAllMode ? 12_000 : false,
    staleTime: 6_000,
    retry: false
  });
  const mergedFederated = useMemo(
    () => (isAllMode ? mergeFederatedBoards(aggregatedBoardsQuery.data) : undefined),
    [isAllMode, aggregatedBoardsQuery.data]
  );
  const localDefaultBoardInAgg = useMemo(
    () => aggregatedBoardsQuery.data?.nodes.find(entry => entry.isLocal)?.hydrated,
    [aggregatedBoardsQuery.data]
  );

  // 1d. 远端节点模式：按需拉取远端节点的 Agent 列表与便签/小猫状态
  const remoteAgentsQuery = useQuery({
    queryKey: ['node-agents', effectiveNodeId],
    queryFn: () => api.agentsForNode(effectiveNodeId),
    enabled: isRemoteMode && !nodeScope.isOffline,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
    retry: false
  });
  const remoteAssistantQuery = useQuery({
    queryKey: ['assistant-state', effectiveNodeId],
    queryFn: () => api.assistantStateForNode(effectiveNodeId),
    enabled: isRemoteMode && !nodeScope.isOffline,
    staleTime: 15_000,
    refetchOnWindowFocus: false,
    retry: false
  });

  // 同步记住当前看板 ID 与地址栏 URL
  useEffect(() => {
    if (isAllMode) {
      if (routeBoardId !== undefined || routeNodeId !== 'all') {
        onBoardRouteChange(undefined, 'all');
      }
      return;
    }
    if (!activeBoard) return;
    if (lastActiveBoardId !== activeBoard.id) {
      setLastActiveBoardIdForNode(nodeScope.scopeKey, activeBoard.id);
    }
    const desiredRouteNode = isRemoteMode ? effectiveNodeId : undefined;
    if (routeBoardId !== activeBoard.id || routeNodeId !== desiredRouteNode) {
      onBoardRouteChange(activeBoard.id, desiredRouteNode);
    }
  }, [
    isAllMode,
    isRemoteMode,
    effectiveNodeId,
    nodeScope.scopeKey,
    activeBoard,
    lastActiveBoardId,
    routeBoardId,
    routeNodeId,
    setLastActiveBoardIdForNode,
    onBoardRouteChange
  ]);

  // 3. 启动看板单连接多路复用 SSE 实时同步（全站最多 1 条看板 SSE：远端模式走对应节点代理 SSE；全部模式保活本机 SSE）
  const streamBoardId = isAllMode
    ? (localDefaultBoardInAgg?.board.id ?? 'default')
    : (activeBoard?.id ?? resolvedBoardId);
  const streamNodeId = isAllMode ? LOCAL_NODE_ID : effectiveNodeId;
  const streamStatus = useBoardStream(streamBoardId, !nodeScope.isOffline, streamNodeId);

  const effectiveAgents = useMemo(() => {
    if (!isRemoteMode) return agents;
    if (remoteAgentsQuery.data?.length) return remoteAgentsQuery.data;
    return resolveAgentsForNode?.(effectiveNodeId) ?? agents;
  }, [isRemoteMode, agents, remoteAgentsQuery.data, resolveAgentsForNode, effectiveNodeId]);

  const effectiveTasks = useMemo(
    () => (isRemoteMode ? (remoteAssistantQuery.data?.tasks ?? []) : tasks),
    [isRemoteMode, remoteAssistantQuery.data?.tasks, tasks]
  );
  const effectiveSessions = useMemo(
    () => (isAllMode ? sessions : sessions.filter(s => matchesProjectNode(s, effectiveNodeId))),
    [isAllMode, sessions, effectiveNodeId]
  );

  const agentsById = useMemo(() => {
    const map = new Map<string, Agent>();
    for (const a of agents) map.set(a.id, a);
    if (isAllMode && nodes) {
      for (const node of nodes) {
        if (node.isLocal) continue;
        for (const a of resolveAgentsForNode?.(node.id) ?? []) {
          if (!map.has(a.id)) map.set(a.id, a);
        }
      }
    } else if (isRemoteMode) {
      for (const a of effectiveAgents) map.set(a.id, a);
    }
    return map;
  }, [agents, isAllMode, isRemoteMode, nodes, resolveAgentsForNode, effectiveAgents]);

  const sessionsById = useMemo(() => new Map(sessions.map(s => [s.id, s])), [sessions]);
  const tasksById = useMemo(() => new Map(effectiveTasks.map(t => [t.id, t])), [effectiveTasks]);
  const selectedSet = useMemo(() => new Set(selectedCardIds), [selectedCardIds]);

  const remoteCompanionAvailable = Boolean(
    isRemoteMode && !nodeScope.isOffline && remoteAssistantQuery.data?.mainSessionId && activeBoard
  );
  const kittenAvailable = isRemoteMode ? remoteCompanionAvailable : true;
  const sideChatSession = useMemo<Session | undefined>(() => {
    if (isRemoteMode) {
      const remoteMain = remoteAssistantQuery.data?.mainSession;
      if (!remoteMain || !effectiveNodeId) return undefined;
      return {
        ...remoteMain,
        nodeId: effectiveNodeId,
        nodeName: activeNodeName
      };
    }
    return companion.mainSession;
  }, [isRemoteMode, remoteAssistantQuery.data?.mainSession, effectiveNodeId, activeNodeName, companion.mainSession]);
  const sideChatCompanionName = isRemoteMode
    ? (remoteAssistantQuery.data?.companion?.name || activeNodeName)
    : companion.name;

  useEffect(() => {
    if (isRemoteMode && sideChatSession && effectiveNodeId) {
      registerSessionNode(sideChatSession.id, {
        nodeId: effectiveNodeId,
        nodeName: activeNodeName,
        nodeStatus: nodeScope.activeNode?.status ?? 'online',
        stale: nodeScope.isOffline
      });
    }
  }, [isRemoteMode, sideChatSession, effectiveNodeId, activeNodeName, nodeScope.activeNode?.status, nodeScope.isOffline]);

  const rawColumns = useMemo<HydratedBoardColumn[]>(() => {
    if (isAllMode) {
      return (mergedFederated?.columns ?? []).map(col => (
        collapsedAggCols[col.id] !== undefined
          ? { ...col, collapsed: collapsedAggCols[col.id]! }
          : col
      ));
    }
    return hydrated?.columns ?? [];
  }, [isAllMode, mergedFederated, collapsedAggCols, hydrated?.columns]);
  const filteredColumns = useMemo(() => filterBoardColumns(rawColumns, filter), [rawColumns, filter]);
  const columnIds = useMemo(() => filteredColumns.map(col => `col:${col.id}`), [filteredColumns]);
  const allItemsFlat = useMemo(() => rawColumns.flatMap(col => col.items), [rawColumns]);
  const ownerFilterOptions = useMemo(() => {
    const map = new Map<string, { id: string; label: string; isMain: boolean }>();
    const mainIdForScope = isRemoteMode ? remoteAssistantQuery.data?.mainSessionId : companion.mainId;
    for (const item of allItemsFlat) {
      const ownerId = item.live.ownerSessionId;
      if (!ownerId || map.has(ownerId)) continue;
      const isMain = Boolean(mainIdForScope && ownerId === mainIdForScope);
      map.set(ownerId, {
        id: ownerId,
        label: isMain
          ? L(`${sideChatCompanionName}（主会话）`, `${sideChatCompanionName} (Main)`)
          : `⚡ ${item.live.ownerSessionTitle || ownerId}`,
        isMain
      });
    }
    return [...map.values()].sort((a, b) => (a.isMain === b.isMain ? a.label.localeCompare(b.label) : a.isMain ? -1 : 1));
  }, [allItemsFlat, isRemoteMode, remoteAssistantQuery.data?.mainSessionId, companion.mainId, sideChatCompanionName, L]);
  const filteredItemsFlat = useMemo(
    () => filteredColumns.flatMap(col => col.items.map(item => ({ item, column: col }))),
    [filteredColumns]
  );

  const mobileColumnBoardKey = isAllMode
    ? 'all'
    : activeBoard
      ? (isRemoteMode ? `${effectiveNodeId}:${activeBoard.id}` : activeBoard.id)
      : undefined;

  // 移动端当前激活列
  const activeMobileColumnId = useMemo(() => {
    if (!mobileColumnBoardKey || !filteredColumns.length) return undefined;
    const saved = mobileColumnByBoard[mobileColumnBoardKey];
    if (saved && filteredColumns.some(c => c.id === saved)) return saved;
    return filteredColumns[0]!.id;
  }, [mobileColumnBoardKey, filteredColumns, mobileColumnByBoard]);

  // FLIP 签名：记录列与卡片归属顺序，当外部 CLI/小猫改动时触发平滑滑动动画
  const flipSignature = useMemo(
    () => filteredColumns.map(c => `${c.id}:${c.items.map(i => i.id).join(',')}`).join('|'),
    [filteredColumns]
  );
  useBoardFlip(canvasRef, flipSignature, Boolean(activeDrag));

  const resolveCardTarget = useCallback((item: HydratedBoardItem) => {
    if (isAllMode) {
      const prov = mergedFederated?.provenanceByItemId.get(item.id);
      if (!prov) return undefined;
      return {
        boardId: prov.boardId,
        rawItemId: prov.rawItemId,
        nodeId: prov.isLocal ? undefined : prov.nodeId,
        nodeScopeKey: prov.nodeId,
        nodeName: prov.nodeName,
        isLocal: prov.isLocal,
        columnId: prov.columnId,
        sourceColumns: prov.sourceColumns
      };
    }
    if (!activeBoard) return undefined;
    return {
      boardId: activeBoard.id,
      rawItemId: item.id,
      nodeId: effectiveNodeId,
      nodeScopeKey: nodeScope.scopeKey,
      nodeName: activeNodeName,
      isLocal: !isRemoteMode,
      columnId: item.columnId,
      sourceColumns: rawColumns
    };
  }, [isAllMode, mergedFederated, activeBoard, effectiveNodeId, nodeScope.scopeKey, activeNodeName, isRemoteMode, rawColumns]);

  const resolveCardNodeBadge = useCallback(
    (item: HydratedBoardItem) => {
      if (!isAllMode) return undefined;
      const prov = mergedFederated?.provenanceByItemId.get(item.id);
      if (!prov || prov.isLocal) return undefined;
      return { name: prov.nodeName, isLocal: false };
    },
    [isAllMode, mergedFederated]
  );

  const handleNodeScopeSwitch = useCallback((nextScope: string) => {
    if (!nextScope || nextScope === nodeScope.scopeKey) return;
    onNodeFilterChange?.(nextScope);
  }, [nodeScope.scopeKey, onNodeFilterChange]);

  const nodeSelectOptions = useMemo<CustomSelectOption[]>(() => {
    if (!hasRemote || !nodes?.length) return [];
    const localNode = nodes.find(n => n.isLocal || n.id === LOCAL_NODE_ID);
    const remoteNodes = nodes.filter(n => !n.isLocal && n.id !== LOCAL_NODE_ID);
    return [
      {
        value: 'all',
        label: L('全部节点', 'All Nodes'),
        icon: <Layers size={13} className="text-zinc-500"/>
      },
      {
        value: LOCAL_NODE_ID,
        label: L('本机', 'Local'),
        sublabel: localNode?.name,
        icon: <span className="h-1.5 w-1.5 rounded-full bg-emerald-500"/>
      },
      ...remoteNodes.map(node => {
        const dotClass = node.status === 'online'
          ? 'bg-emerald-500'
          : node.status === 'connecting'
            ? 'bg-amber-500'
            : node.status === 'revoked'
              ? 'bg-red-500'
              : 'bg-zinc-400';
        return {
          value: node.id,
          label: node.name,
          badge: node.status === 'online'
            ? undefined
            : node.status === 'connecting'
              ? L('重连中', 'Connecting')
              : node.status === 'revoked'
                ? L('已吊销', 'Revoked')
                : L('离线', 'Offline'),
          sublabel: node.capabilities?.platform,
          keywords: `${node.id} ${node.capabilities?.hostname ?? ''}`,
          icon: <span className={`h-1.5 w-1.5 rounded-full ${dotClass}`}/>
        };
      })
    ];
  }, [hasRemote, nodes, L]);

  // ---- Mutations ----

  const switchBoardMutation = useMutation({
    mutationFn: async (boardId: string) => {
      setLastActiveBoardIdForNode(nodeScope.scopeKey, boardId);
      onBoardRouteChange(boardId, isRemoteMode ? effectiveNodeId : undefined);
      clearSelectedCards();
      openDrawerCard(undefined);
      return api.useBoard(boardId, nextClientMutationId(), effectiveNodeId);
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: boardListQueryKey(effectiveNodeId) });
      void qc.invalidateQueries({ queryKey: NODES_BOARDS_QUERY_KEY });
    }
  });

  const createBoardMutation = useMutation({
    mutationFn: (payload: CreateBoardPayload) =>
      api.createBoard({ ...payload, clientMutationId: nextClientMutationId() }, effectiveNodeId),
    onSuccess: created => {
      setCreateBoardOpen(false);
      qc.setQueryData(boardQueryKey(created.board.id, effectiveNodeId), created);
      setLastActiveBoardIdForNode(nodeScope.scopeKey, created.board.id);
      onBoardRouteChange(created.board.id, isRemoteMode ? effectiveNodeId : undefined);
      void qc.invalidateQueries({ queryKey: boardListQueryKey(effectiveNodeId) });
      void qc.invalidateQueries({ queryKey: NODES_BOARDS_QUERY_KEY });
      useBoardStore.getState().flashKitten('happy', L(`新看板「${created.board.name}」已建好！`, `Board "${created.board.name}" is ready!`), 3_000);
      notice.show(L(`已创建看板「${created.board.name}」`, `Created board "${created.board.name}"`), 'info');
    },
    onError: err => notice.show(err instanceof Error ? err.message : String(err), 'error')
  });

  const importBoardMutation = useMutation({
    mutationFn: (input: { template: BoardTemplatePayload; name?: string; isDefault?: boolean }) =>
      api.importBoard(input, effectiveNodeId),
    onSuccess: created => {
      setCreateBoardOpen(false);
      qc.setQueryData(boardQueryKey(created.board.id, effectiveNodeId), created);
      setLastActiveBoardIdForNode(nodeScope.scopeKey, created.board.id);
      onBoardRouteChange(created.board.id, isRemoteMode ? effectiveNodeId : undefined);
      void qc.invalidateQueries({ queryKey: boardListQueryKey(effectiveNodeId) });
      void qc.invalidateQueries({ queryKey: NODES_BOARDS_QUERY_KEY });
      notice.show(L(`已导入看板「${created.board.name}」`, `Imported board "${created.board.name}"`), 'info');
    },
    onError: err => notice.show(err instanceof Error ? err.message : String(err), 'error')
  });

  const updateBoardMutation = useMutation({
    mutationFn: (patch: { name?: string; viewMode?: BoardViewMode; density?: BoardDensity; isDefault?: boolean }) => {
      if (!activeBoard) throw new Error(L("看板未就绪", "Board is not ready"));
      return api.updateBoard(activeBoard.id, { ...patch, clientMutationId: nextClientMutationId() }, effectiveNodeId);
    },
    onMutate: patch => {
      if (!activeBoard) return;
      qc.setQueryData<HydratedBoard>(boardQueryKey(activeBoard.id, effectiveNodeId), cur =>
        cur ? { ...cur, board: { ...cur.board, ...patch } } : cur
      );
    },
    onSuccess: () => {
      setRenamingBoard(false);
      void qc.invalidateQueries({ queryKey: boardListQueryKey(effectiveNodeId) });
      if (activeBoard) void qc.invalidateQueries({ queryKey: boardQueryKey(activeBoard.id, effectiveNodeId) });
      void qc.invalidateQueries({ queryKey: NODES_BOARDS_QUERY_KEY });
    },
    onError: err => notice.show(err instanceof Error ? err.message : String(err), 'error')
  });

  const deleteBoardMutation = useMutation({
    mutationFn: (boardId: string) => api.deleteBoard(boardId, false, effectiveNodeId),
    onSuccess: () => {
      setBoardMenuOpen(false);
      setLastActiveBoardIdForNode(nodeScope.scopeKey, undefined);
      void qc.invalidateQueries({ queryKey: boardListQueryKey(effectiveNodeId) });
      void qc.invalidateQueries({ queryKey: NODES_BOARDS_QUERY_KEY });
      notice.show(L("看板已删除（底层任务与会话已保留）", "Board deleted (underlying tasks & sessions preserved)"), 'info');
    },
    onError: err => notice.show(err instanceof Error ? err.message : String(err), 'error')
  });

  const saveColumnMutation = useMutation({
    mutationFn: async (input: { editing: HydratedBoardColumn | null; payload: ColumnEditorPayload }) => {
      if (!activeBoard) throw new Error(L("看板未就绪", "Board is not ready"));
      const clientMutationId = nextClientMutationId();
      if (input.editing) {
        return api.updateBoardColumn(input.editing.id, { ...input.payload, clientMutationId }, effectiveNodeId);
      }
      return api.addBoardColumn(activeBoard.id, { ...input.payload, clientMutationId }, effectiveNodeId);
    },
    onSuccess: res => {
      setColumnModal({ open: false, editing: null });
      if (res.board) qc.setQueryData(boardQueryKey(res.board.board.id, effectiveNodeId), res.board);
      void qc.invalidateQueries({ queryKey: boardListQueryKey(effectiveNodeId) });
      void qc.invalidateQueries({ queryKey: NODES_BOARDS_QUERY_KEY });
      notice.show(L("列配置已更新", "Column settings updated"), 'info');
    },
    onError: err => notice.show(err instanceof Error ? err.message : String(err), 'error')
  });

  const toggleCollapseMutation = useMutation({
    mutationFn: (column: HydratedBoardColumn) =>
      api.updateBoardColumn(column.id, { collapsed: !column.collapsed, clientMutationId: nextClientMutationId() }, effectiveNodeId),
    onSuccess: res => {
      if (res.board) qc.setQueryData(boardQueryKey(res.board.board.id, effectiveNodeId), res.board);
      void qc.invalidateQueries({ queryKey: NODES_BOARDS_QUERY_KEY });
    }
  });

  const deleteColumnMutation = useMutation({
    mutationFn: (column: HydratedBoardColumn) => {
      const fallback = rawColumns.find(c => c.id !== column.id)?.id;
      return api.deleteBoardColumn(column.id, fallback, effectiveNodeId);
    },
    onSuccess: res => {
      if (res.board) qc.setQueryData(boardQueryKey(res.board.board.id, effectiveNodeId), res.board);
      void qc.invalidateQueries({ queryKey: boardListQueryKey(effectiveNodeId) });
      void qc.invalidateQueries({ queryKey: NODES_BOARDS_QUERY_KEY });
      notice.show(L("已删除列并迁移卡片", "Column deleted and cards migrated"), 'info');
    },
    onError: err => notice.show(err instanceof Error ? err.message : String(err), 'error')
  });

  const moveColumnMutation = useMutation({
    mutationFn: (input: { colId: string; index: number }) =>
      api.moveBoardColumn(input.colId, { index: input.index, clientMutationId: nextClientMutationId() }, effectiveNodeId),
    onSuccess: res => {
      if (res.board) qc.setQueryData(boardQueryKey(res.board.board.id, effectiveNodeId), res.board);
      void qc.invalidateQueries({ queryKey: NODES_BOARDS_QUERY_KEY });
    },
    onError: err => {
      if (activeBoard) void qc.invalidateQueries({ queryKey: boardQueryKey(activeBoard.id, effectiveNodeId) });
      notice.show(err instanceof Error ? err.message : String(err), 'error');
    }
  });

  const addItemMutation = useMutation({
    mutationFn: (body: {
      columnId: string;
      entityKind: 'task' | 'session' | 'note';
      entityId?: string;
      title?: string;
      tags?: string[];
      pinned?: boolean;
    }) => {
      if (!activeBoard) throw new Error(L("看板未就绪", "Board is not ready"));
      return api.addBoardItem(activeBoard.id, { ...body, clientMutationId: nextClientMutationId() }, effectiveNodeId);
    },
    onSuccess: res => {
      setAddCardColumn(null);
      if (res.board) qc.setQueryData(boardQueryKey(res.board.board.id, effectiveNodeId), res.board);
      void qc.invalidateQueries({ queryKey: boardListQueryKey(effectiveNodeId) });
      void qc.invalidateQueries({ queryKey: NODES_BOARDS_QUERY_KEY });
      useBoardStore.getState().markCardLanded(res.item.id);
      notice.show(L("已添加到看板", "Added to board"), 'info');
    },
    onError: err => notice.show(err instanceof Error ? err.message : String(err), 'error')
  });

  const moveItemMutation = useMutation({
    mutationFn: (input: {
      boardId: string;
      itemId: string;
      landedId?: string;
      nodeId?: string;
      toColumnId: string;
      beforeItemId?: string;
      afterItemId?: string;
      placement?: 'top' | 'bottom';
    }) =>
      api.moveBoardItem(input.boardId, input.itemId, {
        toColumnId: input.toColumnId,
        ...(input.beforeItemId ? { beforeItemId: input.beforeItemId } : {}),
        ...(input.afterItemId ? { afterItemId: input.afterItemId } : {}),
        ...(input.placement ? { placement: input.placement } : {}),
        clientMutationId: nextClientMutationId()
      }, input.nodeId),
    onSuccess: (res, vars) => {
      if (res.board) qc.setQueryData(boardQueryKey(res.board.board.id, vars.nodeId), res.board);
      useBoardStore.getState().markCardLanded(vars.landedId ?? res.item.id);
      void qc.invalidateQueries({ queryKey: boardListQueryKey(vars.nodeId) });
      void qc.invalidateQueries({ queryKey: NODES_BOARDS_QUERY_KEY });
    },
    onError: (err, vars) => {
      void qc.invalidateQueries({ queryKey: boardQueryKey(vars.boardId, vars.nodeId) });
      void qc.invalidateQueries({ queryKey: NODES_BOARDS_QUERY_KEY });
      notice.show(err instanceof Error ? err.message : String(err), 'error');
    }
  });

  const batchMoveMutation = useMutation({
    mutationFn: (input: { itemIds: string[]; toColumnId: string }) => {
      if (!activeBoard) throw new Error(L("看板未就绪", "Board is not ready"));
      return api.batchMoveBoardItems(activeBoard.id, {
        itemIds: input.itemIds,
        toColumnId: input.toColumnId,
        clientMutationId: nextClientMutationId()
      }, effectiveNodeId);
    },
    onSuccess: res => {
      if (res.board) qc.setQueryData(boardQueryKey(res.board.board.id, effectiveNodeId), res.board);
      void qc.invalidateQueries({ queryKey: NODES_BOARDS_QUERY_KEY });
      clearSelectedCards();
      notice.show(L(`已批量移动 ${res.moved.length} 张卡片`, `Moved ${res.moved.length} card(s)`), 'info');
    },
    onError: err => notice.show(err instanceof Error ? err.message : String(err), 'error')
  });

  const updateItemMutation = useMutation({
    mutationFn: (input: { boardId: string; itemId: string; nodeId?: string; pinned?: boolean; resetRuleOverride?: boolean }) =>
      api.updateBoardItem(input.boardId, input.itemId, {
        ...(input.pinned !== undefined ? { pinned: input.pinned } : {}),
        ...(input.resetRuleOverride ? { manualOverride: false } : {}),
        clientMutationId: nextClientMutationId()
      }, input.nodeId),
    onSuccess: (res, vars) => {
      if (res.board) qc.setQueryData(boardQueryKey(res.board.board.id, vars.nodeId), res.board);
      void qc.invalidateQueries({ queryKey: NODES_BOARDS_QUERY_KEY });
    },
    onError: err => notice.show(err instanceof Error ? err.message : String(err), 'error')
  });

  const removeItemMutation = useMutation({
    mutationFn: (input: { boardId: string; itemId: string; uiItemId: string; nodeId?: string }) =>
      api.removeBoardItem(input.boardId, input.itemId, input.nodeId),
    onSuccess: (res, vars) => {
      if (res.board) qc.setQueryData(boardQueryKey(res.board.board.id, vars.nodeId), res.board);
      else void qc.invalidateQueries({ queryKey: boardQueryKey(vars.boardId, vars.nodeId) });
      if (drawerCardId === vars.uiItemId) openDrawerCard(undefined);
      void qc.invalidateQueries({ queryKey: boardListQueryKey(vars.nodeId) });
      void qc.invalidateQueries({ queryKey: NODES_BOARDS_QUERY_KEY });
      notice.show(L("已从看板移出（任务与会话本身已保留）", "Removed from board (underlying task/session preserved)"), 'info');
    },
    onError: err => notice.show(err instanceof Error ? err.message : String(err), 'error')
  });

  // ---- DnD 传感器与磁性小猫 Dock 碰撞检测 ----

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 180, tolerance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates })
  );

  const collisionDetection = useCallback<CollisionDetection>(args => {
    const pointerHits = pointerWithin(args);
    const dockHit = pointerHits.find(c => c.id === KITTEN_DOCK_DROPPABLE_ID);
    if (dockHit) return [dockHit];
    if (pointerHits.length > 0) return pointerHits;
    return closestCorners(args);
  }, []);

  const handleDragStart = useCallback((event: DragStartEvent) => {
    const data = event.active.data.current as
      | { type: 'card'; item: HydratedBoardItem }
      | { type: 'column'; column: HydratedBoardColumn }
      | undefined;
    if (!data) return;
    if (data.type === 'card') setActiveDrag({ type: 'card', item: data.item });
    else if (data.type === 'column') setActiveDrag({ type: 'column', column: data.column });
  }, []);

  const handleDragEnd = useCallback((event: DragEndEvent) => {
    const currentDrag = activeDrag;
    setActiveDrag(null);
    const { active, over } = event;
    if (!over || !currentDrag) return;
    if (!isAllMode && (!activeBoard || !hydrated)) return;

    // 1. 拖卡投喂给底部主小猫 Dock！
    if (currentDrag.type === 'card' && over.id === KITTEN_DOCK_DROPPABLE_ID) {
      if (!kittenAvailable) return;
      useBoardStore.getState().addDockMentionCard(toMentionedCard(currentDrag.item));
      useBoardStore.getState().flashKitten('happy', L(`接住啦！想让${sideChatCompanionName}怎么处理？`, `Caught it! How should ${sideChatCompanionName} handle this?`), 3_000);
      notice.show(L(`已投喂「${currentDrag.item.live.title}」给${sideChatCompanionName}`, `Sent "${currentDrag.item.live.title}" to ${sideChatCompanionName}`), 'info');
      return;
    }

    // 2. 拖拽调整列顺序（仅单节点模式支持）
    if (currentDrag.type === 'column') {
      if (isAllMode || !activeBoard) return;
      const fromColId = String(active.id).replace(/^col:/, '');
      const overStr = String(over.id);
      let targetColId = overStr.startsWith('col:')
        ? overStr.slice(4)
        : overStr.startsWith('lane:')
          ? overStr.slice(5)
          : (over.data.current as { columnId?: string } | undefined)?.columnId;
      if (!targetColId || targetColId === fromColId) return;
      const toIndex = rawColumns.findIndex(c => c.id === targetColId);
      if (toIndex < 0) return;

      // 乐观更新列序
      qc.setQueryData<HydratedBoard>(boardQueryKey(activeBoard.id, effectiveNodeId), cur => {
        if (!cur) return cur;
        const fromIdx = cur.columns.findIndex(c => c.id === fromColId);
        if (fromIdx < 0) return cur;
        const cols = [...cur.columns];
        const [moved] = cols.splice(fromIdx, 1);
        cols.splice(toIndex, 0, moved!);
        return { ...cur, columns: cols };
      });
      moveColumnMutation.mutate({ colId: fromColId, index: toIndex });
      return;
    }

    // 3. 卡片同列排序 / 跨列拖拽
    const draggedItem = currentDrag.item;
    const target = resolveCardTarget(draggedItem);
    if (!target) return;
    const overStr = String(over.id);
    let toColumnId: string | undefined;
    let beforeItemId: string | undefined;
    let placement: 'top' | 'bottom' | undefined;

    if (overStr.startsWith('lane:')) {
      toColumnId = overStr.slice(5);
      placement = 'bottom';
    } else if (overStr.startsWith('col:')) {
      toColumnId = overStr.slice(4);
      placement = 'top';
    } else {
      const targetItem = allItemsFlat.find(i => i.id === overStr);
      if (targetItem) {
        toColumnId = targetItem.columnId;
        if (targetItem.id !== draggedItem.id) {
          beforeItemId = targetItem.id;
        }
      }
    }

    if (!toColumnId) return;
    if (toColumnId === draggedItem.columnId && !beforeItemId) return;

    if (isAllMode) {
      const mappedCol = mergedFederated?.sourceColumnByMergedId.get(toColumnId)?.[target.nodeScopeKey];
      if (!mappedCol) {
        notice.show(
          L(
            `该列仅存在于其他节点，请先切换到「${target.nodeName}」看板再移动`,
            `This column only exists on another node; switch to "${target.nodeName}" to move this card`
          ),
          'info'
        );
        return;
      }
      if (mappedCol.columnId === target.columnId) return;
      moveItemMutation.mutate({
        boardId: mappedCol.boardId,
        itemId: target.rawItemId,
        landedId: draggedItem.id,
        nodeId: target.nodeId,
        toColumnId: mappedCol.columnId,
        placement: placement ?? 'top'
      });
      return;
    }

    if (!activeBoard) return;

    // 乐观更新卡片归属与顺序，零抖动！
    qc.setQueryData<HydratedBoard>(boardQueryKey(activeBoard.id, effectiveNodeId), cur => {
      if (!cur) return cur;
      const cols = cur.columns.map(col => ({
        ...col,
        items: col.items.filter(i => i.id !== draggedItem.id)
      }));
      const targetCol = cols.find(col => col.id === toColumnId);
      if (!targetCol) return cur;
      const updatedCard: HydratedBoardItem = {
        ...draggedItem,
        columnId: toColumnId,
        manualOverride: true
      };
      if (beforeItemId) {
        const idx = targetCol.items.findIndex(i => i.id === beforeItemId);
        if (idx >= 0) targetCol.items.splice(idx, 0, updatedCard);
        else targetCol.items.push(updatedCard);
      } else if (placement === 'top') {
        targetCol.items.unshift(updatedCard);
      } else {
        targetCol.items.push(updatedCard);
      }
      return { ...cur, columns: cols };
    });

    moveItemMutation.mutate({
      boardId: activeBoard.id,
      itemId: draggedItem.id,
      nodeId: effectiveNodeId,
      toColumnId,
      ...(beforeItemId ? { beforeItemId } : {}),
      ...(placement ? { placement } : {})
    });
  }, [
    activeDrag,
    isAllMode,
    activeBoard,
    hydrated,
    kittenAvailable,
    sideChatCompanionName,
    rawColumns,
    effectiveNodeId,
    allItemsFlat,
    mergedFederated,
    resolveCardTarget,
    qc,
    moveColumnMutation,
    moveItemMutation,
    notice,
    L
  ]);

  const cardHandlers = useMemo<BoardCardActionHandlers>(() => ({
    onOpenDrawer: item => {
      const target = resolveCardTarget(item);
      if (target?.nodeId && isRemoteNodeId(target.nodeId) && item.live.sessionId) {
        const desc = nodes?.find(n => n.id === target.nodeId);
        registerSessionNode(item.live.sessionId, {
          nodeId: target.nodeId,
          nodeName: target.nodeName,
          nodeStatus: desc?.status ?? 'online',
          stale: Boolean(desc && desc.status !== 'online')
        });
      }
      openDrawerCard(item.id);
    },
    onAskKitten: item => {
      if (!kittenAvailable) return;
      useBoardStore.getState().addDockMentionCard(toMentionedCard(item));
      useBoardStore.getState().flashKitten('happy', L(`收到「${item.live.title}」！`, `Got "${item.live.title}"!`), 2_800);
      notice.show(L(`已把「${item.live.title}」投喂给${sideChatCompanionName}`, `Sent "${item.live.title}" to ${sideChatCompanionName}`), 'info');
    },
    onTogglePin: item => {
      const target = resolveCardTarget(item);
      if (!target) return;
      updateItemMutation.mutate({ boardId: target.boardId, itemId: target.rawItemId, nodeId: target.nodeId, pinned: !item.pinned });
    },
    onToggleSelect: item => toggleCardSelected(item.id),
    onMoveToColumn: (item, columnId) => {
      const target = resolveCardTarget(item);
      if (!target) return;
      if (isAllMode) {
        const mappedCol = mergedFederated?.sourceColumnByMergedId.get(columnId)?.[target.nodeScopeKey];
        if (!mappedCol) {
          notice.show(
            L(
              `该列仅存在于其他节点，请先切换到「${target.nodeName}」看板再移动`,
              `This column only exists on another node; switch to "${target.nodeName}" to move this card`
            ),
            'info'
          );
          return;
        }
        moveItemMutation.mutate({
          boardId: mappedCol.boardId,
          itemId: target.rawItemId,
          landedId: item.id,
          nodeId: target.nodeId,
          toColumnId: mappedCol.columnId,
          placement: 'top'
        });
        return;
      }
      moveItemMutation.mutate({ boardId: target.boardId, itemId: target.rawItemId, nodeId: target.nodeId, toColumnId: columnId, placement: 'top' });
    },
    onRemove: item => {
      const target = resolveCardTarget(item);
      if (!target) return;
      removeItemMutation.mutate({ boardId: target.boardId, itemId: target.rawItemId, uiItemId: item.id, nodeId: target.nodeId });
    },
    onResetOverride: item => {
      const target = resolveCardTarget(item);
      if (!target) return;
      updateItemMutation.mutate({ boardId: target.boardId, itemId: target.rawItemId, nodeId: target.nodeId, resetRuleOverride: true });
    }
  }), [
    resolveCardTarget,
    nodes,
    openDrawerCard,
    kittenAvailable,
    sideChatCompanionName,
    notice,
    updateItemMutation,
    toggleCardSelected,
    isAllMode,
    mergedFederated,
    moveItemMutation,
    removeItemMutation,
    L
  ]);

  const handleDropSidebarSession = useCallback((columnId: string, sessionId: string) => {
    onClearSidebarDrag();
    if (isAllMode) {
      notice.show(L('请先在顶部切换到具体节点看板，再拖入会话卡片', 'Switch to a specific node board before dropping a session'), 'info');
      return;
    }
    const draggedSession = sessionsById.get(sessionId);
    if (draggedSession && !matchesProjectNode(draggedSession, effectiveNodeId)) {
      const srcLabel = isRemoteNodeId(draggedSession.nodeId)
        ? (draggedSession.nodeName || draggedSession.nodeId)
        : L('本机', 'Local');
      notice.show(
        L(
          `该会话属于「${srcLabel}」，请先切换到对应节点的看板后再拖入`,
          `This session belongs to "${srcLabel}". Switch to that node's board first.`
        ),
        'info'
      );
      return;
    }
    addItemMutation.mutate({ columnId, entityKind: 'session', entityId: sessionId });
  }, [onClearSidebarDrag, isAllMode, sessionsById, effectiveNodeId, addItemMutation, notice, L]);

  const handleExportTemplate = async () => {
    if (!activeBoard) return;
    setBoardMenuOpen(false);
    try {
      const tpl = await api.exportBoard(activeBoard.id, true, effectiveNodeId);
      const blob = new Blob([JSON.stringify(tpl, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `agentdock-board-${activeBoard.name.replace(/[^\w\u4e00-\u9fa5-]+/g, '_')}.json`;
      a.click();
      URL.revokeObjectURL(url);
      notice.show(L("已导出看板模板 JSON", "Exported board template JSON"), 'info');
    } catch (err) {
      notice.show(err instanceof Error ? err.message : String(err), 'error');
    }
  };

  const drawerItem = useMemo(
    () => (drawerCardId ? allItemsFlat.find(item => item.id === drawerCardId) : undefined),
    [drawerCardId, allItemsFlat]
  );
  const drawerTarget = useMemo(
    () => (drawerItem ? resolveCardTarget(drawerItem) : undefined),
    [drawerItem, resolveCardTarget]
  );
  // 聚合模式下打开远端卡片抽屉时，按需拉取该远端节点的 assistant-state 以获得完整任务元数据（plan / doneWhen / release）
  const drawerRemoteNodeId = isAllMode && drawerTarget?.nodeId && isRemoteNodeId(drawerTarget.nodeId)
    ? drawerTarget.nodeId
    : undefined;
  const drawerRemoteAssistantQuery = useQuery({
    queryKey: ['assistant-state', drawerRemoteNodeId],
    queryFn: () => api.assistantStateForNode(drawerRemoteNodeId),
    enabled: Boolean(drawerRemoteNodeId),
    staleTime: 15_000,
    retry: false
  });
  const drawerSession = useMemo(() => {
    if (!drawerItem?.live.sessionId || !drawerTarget) return undefined;
    const sid = drawerItem.live.sessionId;
    const known = sessionsById.get(sid);
    if (known && matchesProjectNode(known, drawerTarget.nodeId)) return known;
    if (drawerTarget.nodeId && isRemoteNodeId(drawerTarget.nodeId)) {
      return buildFallbackRemoteSession(
        drawerItem,
        drawerTarget.nodeId,
        drawerTarget.nodeName,
        isNodeOffline(drawerTarget.nodeId, nodes)
      );
    }
    return known;
  }, [drawerItem, drawerTarget, sessionsById, nodes]);

  const drawerTask = useMemo(() => {
    if (!drawerItem || drawerItem.entityKind !== 'task' || !drawerTarget) return undefined;
    if (drawerTarget.nodeId && isRemoteNodeId(drawerTarget.nodeId)) {
      const remoteTasks = isAllMode
        ? drawerRemoteAssistantQuery.data?.tasks
        : remoteAssistantQuery.data?.tasks;
      return remoteTasks?.find(t => t.id === drawerItem.entityId);
    }
    return tasksById.get(drawerItem.entityId);
  }, [drawerItem, drawerTarget, isAllMode, drawerRemoteAssistantQuery.data?.tasks, remoteAssistantQuery.data?.tasks, tasksById]);

  const viewMode: BoardViewMode = isAllMode ? allNodesViewMode : (activeBoard?.viewMode ?? 'lanes');
  const density: BoardDensity = isAllMode ? allNodesDensity : (activeBoard?.density ?? 'compact');
  const summary = isAllMode ? mergedFederated?.summary : hydrated?.summary;
  const boardReady = isAllMode
    ? Boolean(aggregatedBoardsQuery.data)
    : Boolean(hydrated);
  const boardLoading = isAllMode
    ? (aggregatedBoardsQuery.isLoading && !aggregatedBoardsQuery.data)
    : (boardQuery.isLoading && !hydrated);
  const handleToggleColumnCollapse = useCallback((col: HydratedBoardColumn) => {
    if (isAllMode) {
      setCollapsedAggCols(prev => ({ ...prev, [col.id]: !col.collapsed }));
      return;
    }
    toggleCollapseMutation.mutate(col);
  }, [isAllMode, toggleCollapseMutation]);

  return (
    <div className="ui-board-canvas relative flex h-full min-w-0 flex-1 flex-col overflow-hidden">
      {/* ---------- 看板顶栏：快速看板记忆切换 + 视图/密度/筛选 + 新建 ---------- */}
      <header
        className="relative z-30 flex shrink-0 flex-wrap items-center gap-2 border-b border-zinc-200 bg-white/95 px-3 py-2 backdrop-blur-sm md:px-4"
        style={{ paddingTop: 'max(0.5rem, env(safe-area-inset-top))' }}
      >
        {/* 移动端打开侧栏按钮 */}
        <span className="md:hidden">
          <IconButton label={L("打开会话列表", "Open session list")} onClick={onOpenSidebar}><Menu size={17}/></IconButton>
        </span>

        {viewSwitcher}

        {/* 多节点互联态：看板目标节点选择器（单机 0 远端节点完全隐藏，零 UI 噪音） */}
        {hasRemote && nodeSelectOptions.length > 0 && (
          <CustomSelect
            testId="board-node-selector"
            ariaLabel={L('切换看板所属节点', 'Switch board node')}
            value={nodeScope.scopeKey}
            onChange={handleNodeScopeSwitch}
            searchable="auto"
            popupMinWidth={224}
            className="h-8 max-w-[188px] shrink-0 rounded-xl text-body font-medium text-zinc-800"
            options={nodeSelectOptions}
          />
        )}

        {/* 多看板快速记忆切换 Tabs（单节点模式）或跨节点聚合状态栏（全部节点模式） */}
        <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto py-0.5 [scrollbar-width:none]">
          {isAllMode ? (
            <>
              <span
                data-testid="board-all-nodes-summary"
                className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-full bg-zinc-100 px-2.5 text-caption font-medium text-zinc-600"
              >
                <span className="h-1.5 w-1.5 rounded-full bg-emerald-500"/>
                <span>
                  {L(
                    `已汇总 ${mergedFederated?.onlineNodeCount ?? 0}/${mergedFederated?.totalNodeCount ?? (nodes?.length ?? 0)} 个节点`,
                    `${mergedFederated?.onlineNodeCount ?? 0}/${mergedFederated?.totalNodeCount ?? (nodes?.length ?? 0)} nodes`
                  )}
                </span>
              </span>
              {mergedFederated && mergedFederated.degradedNodes.length > 0 && (
                <HoverTooltip
                  content={mergedFederated.degradedNodes
                    .map(n => `${n.nodeName}${n.error ? `：${n.error}` : ''}`)
                    .join(' · ')}
                >
                  <span
                    data-testid="board-degraded-nodes-pill"
                    className="inline-flex h-7 shrink-0 items-center gap-1 rounded-full border border-amber-200 bg-amber-50 px-2.5 text-caption font-medium text-amber-800"
                  >
                    <AlertTriangle size={12} className="shrink-0"/>
                    <span>
                      {L(
                        `${mergedFederated.degradedNodes.length} 个节点暂不可用`,
                        `${mergedFederated.degradedNodes.length} unavailable`
                      )}
                    </span>
                  </span>
                </HoverTooltip>
              )}
              <HoverTooltip content={L('刷新全部节点看板', 'Refresh all node boards')}>
                <button
                  type="button"
                  data-testid="board-all-nodes-refresh"
                  aria-label={L('刷新全部节点看板', 'Refresh all node boards')}
                  onClick={() => void aggregatedBoardsQuery.refetch()}
                  className="ui-press grid h-7 w-7 shrink-0 place-items-center rounded-lg text-zinc-500 transition-colors hover:bg-zinc-100 hover:text-zinc-900"
                >
                  <RefreshCw size={13} className={aggregatedBoardsQuery.isFetching ? 'animate-spin' : ''}/>
                </button>
              </HoverTooltip>
            </>
          ) : (
            <>
              {boardList.map(b => {
                const active = b.id === activeBoard?.id;
                return (
                  <button
                    key={b.id}
                    type="button"
                    data-board-tab-id={b.id}
                    aria-current={active ? 'page' : undefined}
                    onClick={() => {
                      if (!active) switchBoardMutation.mutate(b.id);
                    }}
                    className={`ui-press inline-flex h-8 shrink-0 items-center gap-1.5 rounded-xl px-3 text-body font-medium transition-colors ${
                      active
                        ? 'bg-accent text-accent-fg shadow-1'
                        : 'bg-zinc-100/80 text-zinc-600 hover:bg-zinc-200/70 hover:text-zinc-900'
                    }`}
                  >
                    {b.isDefault && <Star size={11} className={active ? 'fill-amber-400 text-amber-400' : 'text-amber-500'}/>}
                    <span className="max-w-[140px] truncate">{localizeBoardName(b, locale)}</span>
                    {active && summary && summary.running > 0 && (
                      <span className="inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-blue-500 px-1 text-[10px] font-semibold tabular-nums text-white">
                        {summary.running}
                      </span>
                    )}
                  </button>
                );
              })}
              {!nodeScope.isOffline && (
                <HoverTooltip content={L("新建自定义看板或导入模板", "Create custom board or import template")}>
                  <button
                    type="button"
                    data-testid="board-new-btn"
                    aria-label={L("新建看板", "New Board")}
                    onClick={() => setCreateBoardOpen(true)}
                    className="ui-press grid h-8 w-8 shrink-0 place-items-center rounded-xl border border-dashed border-zinc-300 text-zinc-500 transition-colors hover:border-zinc-400 hover:bg-zinc-100 hover:text-zinc-800"
                  >
                    <Plus size={14} strokeWidth={1.75}/>
                  </button>
                </HoverTooltip>
              )}
            </>
          )}
        </div>

        {/* 右侧控制组 */}
        <div className="flex shrink-0 items-center gap-1.5">
          {/* 实时 SSE 呼吸指示 */}
          <HoverTooltip content={
            nodeScope.isOffline
              ? L(`节点「${activeNodeName}」当前离线`, `Node "${activeNodeName}" is offline`)
              : summary
                ? L(
                    `实时同步${streamStatus === 'live' ? '已连接' : '重连中'} · ${summary.totalItems} 张卡片${summary.running ? `，${summary.running} 个运行中` : ''}`,
                    `Live sync ${streamStatus === 'live' ? 'connected' : 'reconnecting'} · ${summary.totalItems} cards${summary.running ? `, ${summary.running} running` : ''}`
                  )
                : (streamStatus === 'live' ? L("实时同步已连接", "Live sync connected") : L("正在重连实时同步…", "Reconnecting live sync…"))
          }>
            <span className="hidden items-center gap-1.5 rounded-full bg-zinc-100 px-2 py-1 text-micro font-medium tabular-nums text-zinc-600 xl:inline-flex">
              <span className={`h-1.5 w-1.5 rounded-full ${nodeScope.isOffline ? 'bg-zinc-400' : streamStatus === 'live' ? 'bg-success ui-board-dot-pulse' : 'bg-warning'}`}/>
              <span>{summary ? summary.totalItems : '·'}</span>
              {summary && summary.running > 0 && (
                <span className="inline-flex items-center gap-0.5 text-info">
                  <Zap size={10} strokeWidth={2}/>
                  <span>{summary.running}</span>
                </span>
              )}
            </span>
          </HoverTooltip>

          {/* 视图切换：纯图标 [列视图 | 盯盘矩阵] */}
          <div className="hidden sm:block">
            <SlidingSegmented
              ariaLabel={L("看板视图模式", "Board view mode")}
              size="sm"
              value={viewMode}
              onChange={next => {
                if (next === viewMode) return;
                if (isAllMode) setAllNodesViewMode(next);
                else if (!nodeScope.isOffline) updateBoardMutation.mutate({ viewMode: next });
              }}
              itemClassName="px-2"
              options={[
                {
                  value: 'lanes' as const,
                  ariaLabel: L("列视图", "Columns"),
                  tooltip: L("列视图（按列自由拖拽编排）", "Column view (drag and organize freely across columns)"),
                  label: <Columns3 size={14} strokeWidth={1.75}/>
                },
                {
                  value: 'grid' as const,
                  ariaLabel: L("盯盘矩阵", "Matrix"),
                  tooltip: L("盯盘矩阵（一屏高密度平铺盯多任务）", "Monitoring matrix (high-density grid for tracking many tasks)"),
                  label: <LayoutGrid size={14} strokeWidth={1.75}/>
                }
              ]}
            />
          </div>

          {/* 密度切换：紧凑 | 舒适 */}
          <HoverTooltip content={density === 'compact' ? L("当前：紧凑盯盘（点击切换舒适）", "Density: Compact (click for Comfortable)") : L("当前：舒适展开（点击切换紧凑）", "Density: Comfortable (click for Compact)")}>
            <button
              type="button"
              aria-label={L("切换卡片密度", "Toggle card density")}
              onClick={() => {
                const nextDensity = density === 'compact' ? 'comfortable' : 'compact';
                if (isAllMode) setAllNodesDensity(nextDensity);
                else if (!nodeScope.isOffline) updateBoardMutation.mutate({ density: nextDensity });
              }}
              className="ui-press hidden h-8 w-8 place-items-center rounded-xl border border-zinc-200 bg-white text-zinc-600 transition-colors hover:bg-zinc-50 hover:text-zinc-900 sm:grid"
            >
              {density === 'compact' ? <Rows4 size={14}/> : <Rows3 size={14}/>}
            </button>
          </HoverTooltip>

          {/* 筛选按钮 */}
          <HoverTooltip content={L("搜索与筛选卡片", "Search & filter cards")}>
            <button
              type="button"
              aria-label={L("搜索与筛选卡片", "Search & filter cards")}
              aria-pressed={filterOpen || isFilterActive(filter)}
              onClick={() => setFilterOpen(o => !o)}
              className={`ui-press grid h-8 w-8 place-items-center rounded-xl border transition-colors ${
                filterOpen || isFilterActive(filter)
                  ? 'border-blue-500 bg-blue-50 text-blue-600'
                  : 'border-zinc-200 bg-white text-zinc-600 hover:bg-zinc-50 hover:text-zinc-900'
              }`}
            >
              <Filter size={14}/>
            </button>
          </HoverTooltip>

          {/* 新建列（仅单节点在线态展示） */}
          {!isAllMode && !nodeScope.isOffline && (
            <HoverTooltip content={L("新建列（手动列或智能规则列）", "Add column (manual or smart-rule)")}>
              <button
                type="button"
                data-testid="board-add-column-btn"
                aria-label={L("新建列", "Add Column")}
                onClick={() => setColumnModal({ open: true, editing: null })}
                className="ui-press grid h-8 w-8 place-items-center rounded-xl border border-zinc-200 bg-white text-zinc-600 transition-colors hover:bg-zinc-50 hover:text-zinc-900"
              >
                <ListPlus size={15} strokeWidth={1.75}/>
              </button>
            </HoverTooltip>
          )}

          {/* 当前看板更多设置菜单（仅单节点在线态展示） */}
          {!isAllMode && !nodeScope.isOffline && (
          <div ref={boardMenuRef} className="relative">
            <HoverTooltip content={boardMenuOpen ? undefined : L("当前看板操作", "Board actions")} hoverOnly>
              <button
                type="button"
                data-testid="board-more-menu-trigger"
                aria-label={L("当前看板操作", "Board actions")}
                aria-haspopup="menu"
                aria-expanded={boardMenuOpen}
                onClick={() => setBoardMenuOpen(o => {
                  const next = !o;
                  if (!next) setRenamingBoard(false);
                  return next;
                })}
                className={`ui-press grid h-8 w-8 place-items-center rounded-xl border transition-colors ${
                  boardMenuOpen
                    ? 'border-zinc-300 bg-zinc-100 text-zinc-900'
                    : 'border-zinc-200 bg-white text-zinc-600 hover:bg-zinc-50 hover:text-zinc-900'
                }`}
              >
                <MoreHorizontal size={15}/>
              </button>
            </HoverTooltip>
            <BoardPopoverMenu
              open={boardMenuOpen && Boolean(activeBoard)}
              anchorRef={boardMenuRef}
              width={208}
              ariaLabel={L("当前看板操作", "Board actions")}
              testId="board-more-menu"
              onClose={() => {
                setBoardMenuOpen(false);
                setRenamingBoard(false);
              }}
            >
              {activeBoard && (
                <>
                  {renamingBoard ? (
                    <div className="flex items-center gap-1 p-1">
                      <input
                        type="text"
                        autoFocus
                        value={renameDraft}
                        onChange={e => setRenameDraft(e.target.value)}
                        onKeyDown={e => {
                          if (e.key === 'Enter' && renameDraft.trim()) updateBoardMutation.mutate({ name: renameDraft.trim() });
                          if (e.key === 'Escape') setRenamingBoard(false);
                        }}
                        className="h-7 min-w-0 flex-1 rounded-md border border-zinc-300 px-2 text-[12px] text-zinc-900"
                      />
                      <button
                        type="button"
                        onClick={() => { if (renameDraft.trim()) updateBoardMutation.mutate({ name: renameDraft.trim() }); }}
                        className="ui-press h-7 rounded-md bg-accent px-2 text-caption font-medium text-accent-fg"
                      >
                        
                        {L("保存", "Save")}
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => { setRenameDraft(activeBoard.name); setRenamingBoard(true); }}
                      className="ui-press flex h-8 w-full items-center gap-2 rounded-lg px-2.5 text-left text-[12.5px] text-zinc-700 hover:bg-zinc-100"
                    >
                      
                      {L("重命名此看板", "Rename Board")}
                    </button>
                  )}
                  {!activeBoard.isDefault && (
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => { setBoardMenuOpen(false); switchBoardMutation.mutate(activeBoard.id); }}
                      className="ui-press flex h-8 w-full items-center gap-2 rounded-lg px-2.5 text-left text-[12.5px] text-zinc-700 hover:bg-zinc-100"
                    >
                      <Star size={13} className="text-amber-500"/>
                      
                      {L("设为默认记忆看板", "Set as Default Board")}
                    </button>
                  )}
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => void handleExportTemplate()}
                    className="ui-press flex h-8 w-full items-center gap-2 rounded-lg px-2.5 text-left text-[12.5px] text-zinc-700 hover:bg-zinc-100"
                  >
                    <Download size={13} className="text-zinc-400"/>
                    
                    {L("导出看板模板 JSON", "Export Template JSON")}
                  </button>
                  <div className="my-1 border-t border-zinc-100"/>
                  <button
                    type="button"
                    role="menuitem"
                    disabled={boardList.length <= 1 || deleteBoardMutation.isPending}
                    onClick={() => deleteBoardMutation.mutate(activeBoard.id)}
                    className="ui-press flex h-8 w-full items-center gap-2 rounded-lg px-2.5 text-left text-[12.5px] text-red-600 hover:bg-red-50 disabled:opacity-40"
                  >
                    <Trash2 size={13}/>
                    
                    {L("删除此看板", "Delete Board")}
                  </button>
                </>
              )}
            </BoardPopoverMenu>
          </div>
          )}
        </div>
      </header>

      {/* 可选筛选条 */}
      <Disclosure open={filterOpen}>
        <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-zinc-200 bg-white/90 px-4 py-2">
          <div className="ui-field-within flex h-8 min-w-[180px] flex-1 items-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-2.5 sm:max-w-[280px]">
            <Search size={13} className="text-zinc-400"/>
            <input
              type="text"
              value={filter.query}
              onChange={e => setFilter(f => ({ ...f, query: e.target.value }))}
              placeholder={L("搜索标题、工具步、批注、标签…", "Search title, tool steps, notes, tags…")}
              className="h-full min-w-0 flex-1 bg-transparent text-[12.5px] text-zinc-900 placeholder:text-zinc-400"
            />
            {filter.query && (
              <button type="button" aria-label={L("清空搜索词", "Clear search")} onClick={() => setFilter(f => ({ ...f, query: '' }))} className="text-zinc-400 hover:text-zinc-700">
                <X size={12}/>
              </button>
            )}
          </div>
          <CustomSelect
            ariaLabel={L("按状态筛选", "Filter by status")}
            value={filter.visualState}
            onChange={val => setFilter(f => ({ ...f, visualState: val as BoardVisualState | 'all' }))}
            options={[
              { value: 'all', label: L("全部状态", "All Statuses") },
              { value: 'running', label: L("进行中", "Running") },
              { value: 'thinking', label: L("思考中", "Thinking") },
              { value: 'needs_user', label: L("需要你", "Needs You") },
              { value: 'waiting_approval', label: L("待授权", "Approval") },
              { value: 'review', label: L("待验收", "Review") },
              { value: 'plan', label: L("计划中", "Planned") },
              { value: 'done', label: L("已完成", "Done") },
              { value: 'failed', label: L("出错", "Error") },
              { value: 'note', label: L("纯文字卡", "Text Note") }
            ]}
            searchable={false}
            className="h-8 min-w-[116px] text-[12px] text-zinc-700"
          />
          <CustomSelect
            ariaLabel={L("按 Agent 筛选", "Filter by Agent")}
            value={filter.agentId}
            onChange={val => setFilter(f => ({ ...f, agentId: val }))}
            options={[
              { value: 'all', label: L("全部 Agent", "All Agents") },
              ...Array.from(agentsById.values()).map(a => ({ value: a.id, label: a.name }))
            ]}
            className="h-8 min-w-[120px] text-[12px] text-zinc-700"
          />
          <CustomSelect
            testId="board-filter-owner"
            ariaLabel={L("按调度会话筛选", "Filter by orchestrator session")}
            searchable={ownerFilterOptions.length > 6}
            value={filter.ownerSessionId ?? 'all'}
            onChange={val => setFilter(f => ({ ...f, ownerSessionId: val }))}
            options={[
              { value: 'all', label: L("全部调度会话", "All Orchestrators") },
              ...ownerFilterOptions.map(opt => ({ value: opt.id, label: opt.label }))
            ]}
            className="h-8 min-w-[136px] max-w-[200px] text-[12px] text-zinc-700"
          />
          {isFilterActive(filter) && (
            <button
              type="button"
              onClick={() => setFilter({ query: '', agentId: 'all', visualState: 'all', ownerSessionId: 'all' })}
              className="ui-press h-8 rounded-lg px-2.5 text-[12px] font-medium text-blue-600 hover:bg-blue-50"
            >
              
              {L("重置筛选", "Reset Filters")}
            </button>
          )}
        </div>
      </Disclosure>

      {/* 批量选中工具条 */}
      <Disclosure open={selectedCardIds.length > 0}>
        <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-blue-200 bg-blue-50/80 px-4 py-1.5 text-[12.5px] text-blue-900">
          <span className="inline-flex items-center gap-1.5 font-medium">
            <CheckSquare size={14} className="text-blue-600"/>
            
            {L("已选", "Selected ")} {selectedCardIds.length}  {L("张卡片", " card(s)")}
          </span>
          {kittenAvailable && (
            <button
              type="button"
              onClick={() => {
                const picked = allItemsFlat.filter(i => selectedSet.has(i.id)).map(toMentionedCard);
                useBoardStore.getState().setDockMentionCards(picked);
                useBoardStore.getState().flashKitten('happy', L(`已接住 ${picked.length} 张卡！`, `Caught ${picked.length} card(s)!`), 3_000);
              }}
              className="ui-press inline-flex h-7 items-center gap-1 rounded-lg bg-amber-500 px-2.5 text-[12px] font-medium text-white hover:bg-amber-600"
            >
              <PawPrint size={12}/>
              
              {L("全部喂给", "Send all to ")}{sideChatCompanionName}
            </button>
          )}
          {!isAllMode && (
            <CustomSelect
              ariaLabel={L("批量移动到列", "Move selected to column")}
              value=""
              placeholder={L("批量移到列…", "Move to column…")}
              onChange={colId => {
                if (colId) batchMoveMutation.mutate({ itemIds: selectedCardIds, toColumnId: colId });
              }}
              options={rawColumns.map(c => ({ value: c.id, label: c.name }))}
              className="h-7 min-w-[132px] border-blue-200 px-2 text-[12px] text-zinc-700"
            />
          )}
          <button
            type="button"
            onClick={clearSelectedCards}
            className="ui-press ml-auto text-[12px] text-blue-700 hover:underline"
          >
            
            {L("取消全选", "Clear")}
          </button>
        </div>
      </Disclosure>

      {/* CLI / 主小猫刚刚自动整理看板的轻量浮动提示条 */}
      <ExitGate open={Boolean(tidyBanner)} ms={180}>
        {tidyBanner && (
          <div
            data-testid="board-tidy-banner"
            className="ui-board-tidy-banner pointer-events-none fixed left-1/2 top-16 z-40 inline-flex items-center gap-1.5 rounded-full border border-zinc-200 bg-elevated px-3.5 py-1.5 text-caption font-medium text-zinc-800 shadow-2"
          >
            <Sparkles size={14} strokeWidth={1.75} className="text-accent"/>
            {tidyBanner.text}
          </div>
        )}
      </ExitGate>

      {/* ---------- 主体区：看板画布 + 可选右侧并排主小猫对话面板 ---------- */}
      <DndContext
        sensors={sensors}
        collisionDetection={collisionDetection}
        onDragStart={handleDragStart}
        onDragEnd={handleDragEnd}
        onDragCancel={() => setActiveDrag(null)}
      >
        <div className="flex min-h-0 flex-1 overflow-hidden">
          <div ref={canvasRef} className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
            {isRemoteMode && nodeScope.isOffline ? (
              <div data-testid="board-remote-offline-state" className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
                <span className="grid h-10 w-10 place-items-center rounded-2xl bg-zinc-100 text-zinc-500">
                  <WifiOff size={18}/>
                </span>
                <div className="space-y-1">
                  <p className="text-[14px] font-medium text-zinc-800">
                    {L(`节点「${activeNodeName}」当前离线`, `Node "${activeNodeName}" is offline`)}
                  </p>
                  <p className="max-w-sm text-caption text-zinc-500">
                    {L('待该节点恢复在线后即可实时查看与操作其看板，本机看板不受影响。', 'Its boards will become available once back online. Your local boards remain unaffected.')}
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => handleNodeScopeSwitch(LOCAL_NODE_ID)}
                    className="ui-press h-8 rounded-lg bg-accent px-3.5 text-body font-medium text-accent-fg"
                  >
                    {L('切回本机看板', 'Switch to Local Board')}
                  </button>
                </div>
              </div>
            ) : boardLoading ? (
              <div className="flex flex-1 items-center justify-center gap-2 text-[13px] text-zinc-400">
                <LoaderCircle size={16} className="animate-spin"/>
                
                {L("正在加载看板…", "Loading board…")}
              </div>
            ) : !boardReady ? (
              <div data-testid="board-load-error-state" className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
                <p className="text-[14px] font-medium text-zinc-700">
                  {isRemoteMode
                    ? L(`无法加载节点「${activeNodeName}」的看板`, `Unable to load boards from "${activeNodeName}"`)
                    : L("看板暂时无法加载", "Unable to load board")}
                </p>
                {((isAllMode ? aggregatedBoardsQuery.error : boardQuery.error) instanceof Error) && (
                  <p className="max-w-md text-caption text-zinc-500">
                    {((isAllMode ? aggregatedBoardsQuery.error : boardQuery.error) as Error).message}
                  </p>
                )}
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => void (isAllMode ? aggregatedBoardsQuery.refetch() : boardQuery.refetch())}
                    className="h-8 rounded-lg bg-accent px-3.5 text-body font-medium text-accent-fg"
                  >
                    {L("重试", "Retry")}
                  </button>
                  {isRemoteMode && (
                    <button
                      type="button"
                      onClick={() => handleNodeScopeSwitch(LOCAL_NODE_ID)}
                      className="h-8 rounded-lg border border-zinc-200 bg-white px-3.5 text-body font-medium text-zinc-700 hover:bg-zinc-50"
                    >
                      {L('切回本机看板', 'Switch to Local Board')}
                    </button>
                  )}
                </div>
              </div>
            ) : (
              <>
                {!isDesktop ? (
                  /* 移动端（<768px）顶部分段列切换器 + 单列全宽视图，确保 390×844 零横向溢出且不重复挂载 dnd-kit ID */
                  <div className="flex min-h-0 flex-1 flex-col">
                    <div className="flex shrink-0 items-center gap-1.5 overflow-x-auto border-b border-zinc-200 bg-white/90 px-3 py-2 [scrollbar-width:none]">
                      {filteredColumns.map(col => {
                        const active = col.id === activeMobileColumnId;
                        const style = COLUMN_COLOR_STYLES[col.color] ?? COLUMN_COLOR_STYLES.zinc;
                        return (
                          <button
                            key={col.id}
                            type="button"
                            onClick={() => mobileColumnBoardKey && setMobileColumn(mobileColumnBoardKey, col.id)}
                            className={`ui-press inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full px-3 text-[12.5px] font-medium transition-colors ${
                              active
                                ? 'bg-accent text-accent-fg'
                                : 'bg-zinc-100 text-zinc-600'
                            }`}
                          >
                            <span className={`h-2 w-2 rounded-full ${style.dot}`}/>
                            <span>{localizeBoardColumnName(col.name, locale)}</span>
                            <span className={`rounded-full px-1.5 text-[10.5px] tabular-nums ${active ? 'bg-white/20 text-white' : 'bg-zinc-200/80 text-zinc-600'}`}>
                              {col.items.length}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                    <div key={`${mobileColumnBoardKey ?? ''}:${activeMobileColumnId ?? ''}`} className="ui-view-fade min-h-0 flex-1 overflow-y-auto p-3 pb-20">
                      {(() => {
                        const col = filteredColumns.find(c => c.id === activeMobileColumnId) ?? filteredColumns[0];
                        if (!col) return null;
                        return (
                          <BoardColumn
                            column={col}
                            allColumns={rawColumns}
                            density={density}
                            agentsById={agentsById}
                            mainSessionId={isRemoteMode ? remoteAssistantQuery.data?.mainSessionId ?? undefined : companion.mainId}
                            selectedIds={selectedSet}
                            drawerCardId={drawerCardId}
                            landedCardId={landedCardId}
                            draggingSidebarSessionId={draggingSidebarSessionId}
                            mobileFullWidth
                            readOnlyLayout={isAllMode}
                            kittenEnabled={kittenAvailable}
                            resolveCardNodeBadge={resolveCardNodeBadge}
                            cardHandlers={cardHandlers}
                            onAddCard={setAddCardColumn}
                            onEditColumn={c => setColumnModal({ open: true, editing: c })}
                            onToggleCollapse={handleToggleColumnCollapse}
                            onDeleteColumn={c => deleteColumnMutation.mutate(c)}
                            onDropSidebarSession={handleDropSidebarSession}
                          />
                        );
                      })()}
                    </div>
                  </div>
                ) : viewMode === 'lanes' ? (
                  /* 桌面端（>=768px）：列视图 Lanes */
                  <div key={`${nodeScope.scopeKey}:${activeBoard?.id ?? 'all'}:lanes`} className="ui-view-fade flex min-h-0 flex-1 items-start gap-2.5 overflow-x-auto overflow-y-hidden p-3.5 pb-28">
                    <SortableContext items={columnIds} strategy={horizontalListSortingStrategy}>
                      {filteredColumns.map(col => (
                        <BoardColumn
                          key={col.id}
                          column={col}
                          allColumns={rawColumns}
                          density={density}
                          agentsById={agentsById}
                          mainSessionId={isRemoteMode ? remoteAssistantQuery.data?.mainSessionId ?? undefined : companion.mainId}
                          selectedIds={selectedSet}
                          drawerCardId={drawerCardId}
                          landedCardId={landedCardId}
                          draggingSidebarSessionId={draggingSidebarSessionId}
                          readOnlyLayout={isAllMode}
                          kittenEnabled={kittenAvailable}
                          resolveCardNodeBadge={resolveCardNodeBadge}
                          cardHandlers={cardHandlers}
                          onAddCard={setAddCardColumn}
                          onEditColumn={c => setColumnModal({ open: true, editing: c })}
                          onToggleCollapse={handleToggleColumnCollapse}
                          onDeleteColumn={c => deleteColumnMutation.mutate(c)}
                          onDropSidebarSession={handleDropSidebarSession}
                        />
                      ))}
                    </SortableContext>

                    {/* 末尾轻量「+ 新建列」幽灵列（仅单节点模式展示） */}
                    {!isAllMode && (
                      <button
                        type="button"
                        onClick={() => setColumnModal({ open: true, editing: null })}
                        className="ui-press flex h-12 w-48 shrink-0 items-center justify-center gap-1.5 rounded-2xl border border-dashed border-zinc-300/90 bg-white/50 text-[12.5px] font-medium text-zinc-500 transition-colors hover:border-zinc-400 hover:bg-white hover:text-zinc-800"
                      >
                        <Plus size={14}/>
                        
                        {L("新建自定义列", "Add Custom Column")}
                      </button>
                    )}
                  </div>
                ) : (
                  /* 桌面端（>=768px）：高密度盯盘矩阵 Radar Grid */
                  <div key={`${nodeScope.scopeKey}:${activeBoard?.id ?? 'all'}:grid`} className="ui-view-fade min-h-0 flex-1 overflow-y-auto p-4 pb-28">
                    {filteredItemsFlat.length === 0 ? (
                      <div className="flex h-64 flex-col items-center justify-center rounded-2xl border border-dashed border-zinc-300 text-center">
                        <p className="text-[14px] font-medium text-zinc-700">{L("盯盘矩阵暂无卡片", "No cards in matrix view yet")}</p>
                        <p className="mt-1 text-[12.5px] text-zinc-500">{L("可以新建卡片、从左侧栏拖入会话，或切换到运行状态看板。", "Add a card, drag a session from the sidebar, or switch to the Live Status board.")}</p>
                      </div>
                    ) : (
                      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
                        {filteredItemsFlat.map(({ item, column }) => (
                          <SortableBoardCard
                            key={item.id}
                            item={item}
                            density={density}
                            agent={item.live.agentId ? agentsById.get(item.live.agentId) : undefined}
                            mainSessionId={isRemoteMode ? remoteAssistantQuery.data?.mainSessionId ?? undefined : companion.mainId}
                            columns={rawColumns}
                            selected={selectedSet.has(item.id)}
                            activeDrawer={drawerCardId === item.id}
                            landed={landedCardId === item.id}
                            columnBadge={{ name: localizeBoardColumnName(column.name, locale), color: column.color }}
                            nodeBadge={resolveCardNodeBadge(item)}
                            kittenEnabled={kittenAvailable}
                            handlers={cardHandlers}
                          />
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </>
            )}

            {/* 底部悬浮毛玻璃主小猫指令 Dock（本机/聚合模式用本机主小猫，远端模式仅在该节点已认领小猫时显示） */}
            {kittenAvailable && (isAllMode ? Boolean(localDefaultBoardInAgg) : Boolean(activeBoard)) && (
              <KittenBoardDock
                boardId={isAllMode ? localDefaultBoardInAgg!.board.id : activeBoard!.id}
                nodeId={isRemoteMode ? effectiveNodeId : undefined}
                companionNameOverride={isRemoteMode ? sideChatCompanionName : undefined}
                hydrated={isAllMode ? localDefaultBoardInAgg : hydrated}
                isDraggingCard={activeDrag?.type === 'card'}
                onNotice={(text, tone) => notice.show(text, tone ?? 'info')}
              />
            )}
          </div>

          {/* 可选右侧并排主小猫实时对话抽屉：xl 以上并排停靠，xl 以下（含 768/900/1080 立屏）叠加抽屉 + 遮罩可点关闭 */}
          <ExitGate open={Boolean(kittenChatOpen && kittenAvailable && sideChatSession)} ms={200}>
            {kittenChatOpen && kittenAvailable && sideChatSession && (
              <>
                <button
                  type="button"
                  aria-label={L("收起并排对话", "Close side chat")}
                  onClick={() => setKittenChatOpen(false)}
                  className="fixed inset-0 z-[39] bg-scrim/25 xl:hidden"
                />
                <aside className="ui-board-drawer fixed inset-y-0 right-0 z-40 flex w-full max-w-[min(420px,100vw)] flex-col overflow-hidden border-l border-zinc-200 bg-canvas shadow-[-16px_0_44px_rgba(15,23,42,.16)] xl:static xl:z-auto xl:w-[390px] xl:max-w-none xl:shrink-0 xl:shadow-none">
                  <div
                    className="flex min-h-10 shrink-0 items-center justify-between gap-2 border-b border-zinc-200 bg-white px-3"
                    style={{ paddingTop: 'env(safe-area-inset-top)' }}
                  >
                    <span className="inline-flex min-w-0 items-center gap-1.5 truncate text-[12.5px] font-semibold text-zinc-800">
                      <PawPrint size={13} className="shrink-0 text-amber-500"/>
                      <span className="truncate">{sideChatCompanionName}  {L("· 看板协作者", "· Board Collaborator")}</span>
                    </span>
                    <HoverTooltip content={L("收起并排对话", "Close side chat")}>
                      <button
                        type="button"
                        aria-label={L("收起并排对话", "Close side chat")}
                        onClick={() => setKittenChatOpen(false)}
                        className="ui-press grid h-7 w-7 shrink-0 place-items-center rounded-lg text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900"
                      >
                        <X size={14}/>
                      </button>
                    </HoverTooltip>
                  </div>
                  <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
                    <SessionPane
                      key={`board-kitten:${sideChatSession.id}`}
                      session={sideChatSession}
                      agent={agentsById.get(sideChatSession.agentId)}
                      pane="secondary"
                      onOpenSidebar={onOpenSidebar}
                    />
                  </div>
                </aside>
              </>
            )}
          </ExitGate>
        </div>

        {/* 拖拽浮起微倾卡片 / 列幽灵预览 */}
        <DragOverlay dropAnimation={{ duration: 190, easing: 'cubic-bezier(0.18, 0.89, 0.32, 1.12)' }}>
          {activeDrag?.type === 'card' ? (
            <BoardCardSurface
              item={activeDrag.item}
              density={density}
              agent={activeDrag.item.live.agentId ? agentsById.get(activeDrag.item.live.agentId) : undefined}
              mainSessionId={companion.mainId}
              columns={rawColumns}
              nodeBadge={resolveCardNodeBadge(activeDrag.item)}
              kittenEnabled={kittenAvailable}
              isOverlay
            />
          ) : activeDrag?.type === 'column' ? (
            <div className="ui-board-card-overlay w-[280px] rounded-2xl p-3">
              <div className="flex items-center gap-2 text-[13.5px] font-semibold text-zinc-900">
                <span className={`h-2.5 w-2.5 rounded-full ${(COLUMN_COLOR_STYLES[activeDrag.column.color] ?? COLUMN_COLOR_STYLES.zinc).dot}`}/>
                {localizeBoardColumnName(activeDrag.column.name, locale)}
                <span className="ml-auto text-[11px] font-normal text-zinc-400">{activeDrag.column.items.length}  {L("张卡", " cards")}</span>
              </div>
            </div>
          ) : null}
        </DragOverlay>
      </DndContext>

      {/* 单击卡片滑出的右侧详情抽屉（不跳离看板；跨节点聚合态自动路由到卡片源节点） */}
      <ExitGate open={Boolean(drawerItem && drawerTarget)} ms={200}>
        {drawerItem && drawerTarget && (
          <BoardDetailDrawer
            boardId={drawerTarget.boardId}
            nodeId={drawerTarget.nodeId}
            nodeName={drawerTarget.nodeName}
            rawItemId={drawerTarget.rawItemId}
            currentColumnId={drawerTarget.columnId}
            kittenEnabled={kittenAvailable}
            item={drawerItem}
            columns={drawerTarget.sourceColumns}
            session={drawerSession}
            task={drawerTask}
            agent={drawerItem.live.agentId ? agentsById.get(drawerItem.live.agentId) : undefined}
            onClose={() => openDrawerCard(undefined)}
            onOpenFullSession={sid => {
              const remoteTarget = drawerTarget.nodeId && isRemoteNodeId(drawerTarget.nodeId)
                ? {
                    nodeId: drawerTarget.nodeId,
                    nodeName: drawerTarget.nodeName,
                    nodeStatus: nodes?.find(n => n.id === drawerTarget.nodeId)?.status ?? 'online',
                    stale: isNodeOffline(drawerTarget.nodeId, nodes)
                  }
                : undefined;
              openDrawerCard(undefined);
              onOpenFullSession(sid, remoteTarget);
            }}
            onOpenSidebar={onOpenSidebar}
            onNotice={(text, tone) => notice.show(text, tone ?? 'info')}
          />
        )}
      </ExitGate>

      {/* 弹窗集合 */}
      <CreateBoardModal
        open={createBoardOpen}
        busy={createBoardMutation.isPending || importBoardMutation.isPending}
        onClose={() => setCreateBoardOpen(false)}
        onCreate={payload => createBoardMutation.mutate(payload)}
        onImport={(template, name, isDefault) => importBoardMutation.mutate({ template, name, isDefault })}
      />

      <ColumnEditorModal
        open={columnModal.open}
        editing={columnModal.editing}
        busy={saveColumnMutation.isPending}
        onClose={() => setColumnModal({ open: false, editing: null })}
        onSave={payload => saveColumnMutation.mutate({ editing: columnModal.editing, payload })}
      />

      <AddCardModal
        open={Boolean(addCardColumn)}
        column={addCardColumn}
        sessions={effectiveSessions}
        tasks={effectiveTasks}
        agents={effectiveAgents}
        busy={addItemMutation.isPending}
        onClose={() => setAddCardColumn(null)}
        onAddNote={input => addItemMutation.mutate({ columnId: input.columnId, entityKind: 'note', title: input.title, tags: input.tags, pinned: input.pinned })}
        onAddEntity={input => addItemMutation.mutate({ columnId: input.columnId, entityKind: input.entityKind, entityId: input.entityId })}
      />

      {notice.toast}
    </div>
  );
}
