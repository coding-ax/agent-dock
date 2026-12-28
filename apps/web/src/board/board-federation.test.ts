import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AggregatedBoardsResponse, HydratedBoard, HydratedBoardItem, NodeDescriptor } from '../api';
import { api } from '../api';
import { buildBoardStreamUrl, LOCAL_NODE_ID } from '../nodes/node-routing';
import { appRouteUrl, boardUrl, parseBoardNodeParam } from '../session-url';
import {
  boardListQueryKey,
  boardQueryKey,
  buildFallbackRemoteSession,
  mergeFederatedBoards,
  normalizeColumnMergeKey,
  resolveBoardNodeScope
} from './board-federation';

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

function mockFetchOk(payload: unknown = {}) {
  const spy = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => (
    new Response(JSON.stringify(payload), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    })
  ));
  globalThis.fetch = spy as unknown as typeof fetch;
  return spy;
}

function makeItem(overrides: Partial<HydratedBoardItem> & { id: string; title: string }): HydratedBoardItem {
  const { id, title, ...rest } = overrides;
  return {
    id,
    boardId: 'brd_status_default',
    columnId: 'col_1',
    entityKind: 'session',
    entityId: `ses_${id}`,
    position: 'a0',
    pinned: false,
    manualOverride: false,
    tags: [],
    addedBy: 'rule',
    createdAt: '2026-12-28T01:00:00.000Z',
    updatedAt: '2026-12-28T02:00:00.000Z',
    live: {
      title,
      visualState: 'running',
      sessionId: `ses_${id}`,
      agentId: 'codex',
      updatedAt: '2026-12-28T02:00:00.000Z'
    },
    ...rest
  };
}

function makeBoard(boardId: string, columns: HydratedBoard['columns']): HydratedBoard {
  return {
    board: {
      id: boardId,
      name: '运行状态',
      description: '',
      isDefault: true,
      viewMode: 'lanes',
      density: 'compact',
      filter: {},
      revision: 1,
      createdAt: '2026-12-28T00:00:00.000Z',
      updatedAt: '2026-12-28T00:00:00.000Z'
    },
    columns,
    summary: { totalItems: 0, running: 0, needsAttention: 0, review: 0, done: 0 }
  };
}

describe('federated board API & SSE URL routing (#214)', () => {
  it('routes remote board CRUD and task actions through /api/nodes/:nodeId/proxy', async () => {
    const fetchSpy = mockFetchOk({ ok: true, boards: [], nodes: [], columns: [], board: { id: 'b1' }, item: { id: 'i1' }, moved: [] });

    await api.nodesBoards({ hydrated: true });
    await api.boards(false, 'node_linux');
    await api.board('default', 'node_linux');
    await api.createBoard({ name: 'Remote Sprint', template: 'blank' }, 'node_linux');
    await api.updateBoard('brd_1', { name: 'Renamed' }, 'node_linux');
    await api.useBoard('brd_1', 'mut_1', 'node_linux');
    await api.deleteBoard('brd_1', false, 'node_linux');
    await api.addBoardColumn('brd_1', { name: 'QA' }, 'node_linux');
    await api.updateBoardColumn('bcol_1', { collapsed: true }, 'node_linux');
    await api.moveBoardColumn('bcol_1', { index: 1 }, 'node_linux');
    await api.deleteBoardColumn('bcol_1', 'bcol_2', 'node_linux');
    await api.addBoardItem('brd_1', { columnId: 'bcol_1', entityKind: 'note', title: 'Hi' }, 'node_linux');
    await api.moveBoardItem('brd_1', 'bitem_1', { toColumnId: 'bcol_2' }, 'node_linux');
    await api.batchMoveBoardItems('brd_1', { itemIds: ['bitem_1'], toColumnId: 'bcol_2' }, 'node_linux');
    await api.updateBoardItem('brd_1', 'bitem_1', { pinned: true }, 'node_linux');
    await api.removeBoardItem('brd_1', 'bitem_1', 'node_linux');
    await api.askBoardKitten('brd_1', { prompt: '整理一下' }, 'node_linux');
    await api.exportBoard('brd_1', true, 'node_linux');
    await api.importBoard({ template: { version: 1, name: 'T', viewMode: 'lanes', density: 'compact', columns: [] } }, 'node_linux');
    await api.assistantStateForNode('node_linux');
    await api.assistantStartPlanned('atask_1', undefined, 'node_linux');
    await api.assistantReviewTask('atask_1', { verdict: 'accepted' }, 'node_linux');
    await api.assistantReleaseTask('atask_1', 'node_linux');

    const calls = fetchSpy.mock.calls.map(([url, init]) => [String(url), init?.method ?? 'GET']);
    expect(calls).toEqual([
      ['/api/nodes/boards', 'GET'],
      ['/api/nodes/node_linux/proxy/api/boards', 'GET'],
      ['/api/nodes/node_linux/proxy/api/boards/default', 'GET'],
      ['/api/nodes/node_linux/proxy/api/boards', 'POST'],
      ['/api/nodes/node_linux/proxy/api/boards/brd_1', 'PATCH'],
      ['/api/nodes/node_linux/proxy/api/boards/brd_1/use', 'POST'],
      ['/api/nodes/node_linux/proxy/api/boards/brd_1', 'DELETE'],
      ['/api/nodes/node_linux/proxy/api/boards/brd_1/columns', 'POST'],
      ['/api/nodes/node_linux/proxy/api/boards/columns/bcol_1', 'PATCH'],
      ['/api/nodes/node_linux/proxy/api/boards/columns/bcol_1/move', 'POST'],
      ['/api/nodes/node_linux/proxy/api/boards/columns/bcol_1?moveCardsTo=bcol_2', 'DELETE'],
      ['/api/nodes/node_linux/proxy/api/boards/brd_1/items', 'POST'],
      ['/api/nodes/node_linux/proxy/api/boards/brd_1/items/bitem_1/move', 'POST'],
      ['/api/nodes/node_linux/proxy/api/boards/brd_1/items/batch', 'POST'],
      ['/api/nodes/node_linux/proxy/api/boards/brd_1/items/bitem_1', 'PATCH'],
      ['/api/nodes/node_linux/proxy/api/boards/brd_1/items/bitem_1', 'DELETE'],
      ['/api/nodes/node_linux/proxy/api/boards/brd_1/ask-kitten', 'POST'],
      ['/api/nodes/node_linux/proxy/api/boards/brd_1/export?includeItems=1', 'GET'],
      ['/api/nodes/node_linux/proxy/api/boards/import', 'POST'],
      ['/api/nodes/node_linux/proxy/api/assistant/state?view=slim', 'GET'],
      ['/api/nodes/node_linux/proxy/api/assistant/tasks/atask_1/start', 'POST'],
      ['/api/nodes/node_linux/proxy/api/assistant/tasks/atask_1/review', 'POST'],
      ['/api/nodes/node_linux/proxy/api/assistant/tasks/atask_1/release', 'POST']
    ]);
  });

  it('keeps local board requests direct and uses quietDenied=true on remote 403/401 errors', async () => {
    const fetchSpy = mockFetchOk({ boards: [] });
    await api.boards(false);
    await api.boards(false, LOCAL_NODE_ID);
    await api.board('brd_1', LOCAL_NODE_ID);
    expect(fetchSpy.mock.calls.map(([u]) => String(u))).toEqual([
      '/api/boards',
      '/api/boards',
      '/api/boards/brd_1'
    ]);

    const events: Event[] = [];
    const prevWindow = (globalThis as { window?: unknown }).window;
    (globalThis as { window?: unknown }).window = { dispatchEvent: (e: Event) => { events.push(e); return true; } };
    globalThis.fetch = vi.fn(async () => (
      new Response(JSON.stringify({ error: { message: 'legacy node denied' } }), {
        status: 403,
        headers: { 'content-type': 'application/json' }
      })
    )) as unknown as typeof fetch;

    try {
      await expect(api.boards(false, 'node_old')).rejects.toThrow('legacy node denied');
      await expect(api.moveBoardItem('brd_1', 'item_1', { toColumnId: 'col_2' }, 'node_old')).rejects.toThrow('legacy node denied');
      expect(events).toHaveLength(0);
    } finally {
      (globalThis as { window?: unknown }).window = prevWindow;
    }
  });

  it('builds local and proxied board SSE stream URLs and preserves board route URLs', () => {
    expect(buildBoardStreamUrl()).toBe('/api/boards/stream');
    expect(buildBoardStreamUrl({ nodeId: LOCAL_NODE_ID, after: '9' })).toBe('/api/boards/stream?after=9');
    expect(buildBoardStreamUrl({ nodeId: 'node_linux', boardId: 'brd_1', after: '15' })).toBe(
      '/api/nodes/node_linux/proxy/api/boards/stream?boardId=brd_1&after=15'
    );

    expect(boardListQueryKey()).toEqual(['boards']);
    expect(boardListQueryKey(LOCAL_NODE_ID)).toEqual(['boards']);
    expect(boardListQueryKey('node_linux')).toEqual(['boards', 'node_linux']);
    expect(boardQueryKey('brd_1')).toEqual(['board', 'brd_1']);
    expect(boardQueryKey('brd_1', 'node_linux')).toEqual(['board', 'node_linux', 'brd_1']);

    expect(boardUrl('brd_1')).toBe('/boards/brd_1');
    expect(boardUrl('brd_1', LOCAL_NODE_ID)).toBe('/boards/brd_1');
    expect(boardUrl('brd_1', 'node_linux')).toBe('/boards/brd_1?node=node_linux');
    expect(boardUrl(undefined, 'all')).toBe('/boards?node=all');
    expect(parseBoardNodeParam('?node=node_linux')).toBe('node_linux');
    expect(parseBoardNodeParam('')).toBeUndefined();
    expect(appRouteUrl({ kind: 'board', boardId: 'brd_1', nodeId: 'node_linux' })).toBe('/boards/brd_1?node=node_linux');
  });
});

describe('federated board scope resolution and multi-node aggregation (#214)', () => {
  const nodes: NodeDescriptor[] = [
    { id: LOCAL_NODE_ID, name: 'MacBook-Hub', isLocal: true, transport: 'local', status: 'online', tags: [], cachedSessionCount: 0, createdAt: '', updatedAt: '' },
    { id: 'node_linux', name: 'Linux-Dev', isLocal: false, transport: 'direct', status: 'online', tags: [], cachedSessionCount: 0, createdAt: '', updatedAt: '' },
    { id: 'node_nas', name: 'NAS-Q4', isLocal: false, transport: 'tunnel', status: 'offline', tags: [], cachedSessionCount: 0, createdAt: '', updatedAt: '' }
  ];

  it('resolves local on single-node machines and all/local/remote/offline on multi-node machines', () => {
    expect(resolveBoardNodeScope({ hasRemote: false, nodeFilter: 'all', nodes: [nodes[0]!] })).toMatchObject({
      mode: 'local',
      scopeKey: LOCAL_NODE_ID,
      effectiveNodeId: undefined,
      isOffline: false
    });
    expect(resolveBoardNodeScope({ hasRemote: true, nodeFilter: 'all', nodes })).toMatchObject({
      mode: 'all',
      scopeKey: 'all',
      effectiveNodeId: undefined,
      isOffline: false
    });
    expect(resolveBoardNodeScope({ hasRemote: true, nodeFilter: LOCAL_NODE_ID, nodes })).toMatchObject({
      mode: 'local',
      scopeKey: LOCAL_NODE_ID,
      effectiveNodeId: undefined,
      isOffline: false
    });
    expect(resolveBoardNodeScope({ hasRemote: true, nodeFilter: 'node_linux', nodes })).toMatchObject({
      mode: 'remote',
      scopeKey: 'node_linux',
      effectiveNodeId: 'node_linux',
      isOffline: false
    });
    expect(resolveBoardNodeScope({ hasRemote: true, nodeFilter: 'node_nas', nodes })).toMatchObject({
      mode: 'remote',
      scopeKey: 'node_nas',
      effectiveNodeId: 'node_nas',
      isOffline: true
    });
  });

  it('merges bilingual canonical columns across local and remote nodes, isolates collisions, and records degraded nodes', () => {
    expect(normalizeColumnMergeKey('需要你')).toBe('needs_you');
    expect(normalizeColumnMergeKey('Needs You')).toBe('needs_you');
    expect(normalizeColumnMergeKey('进行中')).toBe('running');
    expect(normalizeColumnMergeKey('Running')).toBe('running');

    const localRunning = makeItem({
      id: 'v:brd_status_default:session:ses_shared_name',
      title: 'Hub 进行中任务',
      live: { title: 'Hub 进行中任务', visualState: 'running', sessionId: 'ses_hub_1', updatedAt: '2026-12-28T03:00:00.000Z' }
    });
    const remoteRunning = makeItem({
      id: 'v:brd_status_default:session:ses_shared_name',
      title: 'Linux 构建任务',
      live: { title: 'Linux 构建任务', visualState: 'needs_user', sessionId: 'ses_linux_1', updatedAt: '2026-12-28T04:00:00.000Z' }
    });
    const remoteCustomCard = makeItem({
      id: 'bitem_custom_1',
      columnId: 'col_gpu',
      entityKind: 'note',
      entityId: 'bnote_1',
      title: 'GPU 队列卡',
      live: { title: 'GPU 队列卡', visualState: 'note', updatedAt: '2026-12-28T05:00:00.000Z' }
    });

    const aggregated: AggregatedBoardsResponse = {
      generatedAt: '2026-12-28T05:00:00.000Z',
      degradedNodeIds: ['node_nas'],
      nodes: [
        {
          nodeId: 'node_linux',
          nodeName: 'Linux-Dev',
          isLocal: false,
          status: 'online',
          transport: 'direct',
          boards: [],
          defaultBoardId: 'brd_status_default',
          hydrated: makeBoard('brd_status_default', [
            {
              id: 'bcol_linux_run',
              boardId: 'brd_status_default',
              name: 'Running',
              color: 'blue',
              position: 'a0',
              collapsed: false,
              onDropAction: 'none',
              createdAt: '',
              updatedAt: '',
              items: [remoteRunning]
            },
            {
              id: 'col_gpu',
              boardId: 'brd_status_default',
              name: 'GPU 队列',
              color: 'amber',
              position: 'a1',
              collapsed: false,
              onDropAction: 'none',
              createdAt: '',
              updatedAt: '',
              items: [remoteCustomCard]
            }
          ])
        },
        {
          nodeId: LOCAL_NODE_ID,
          nodeName: 'MacBook-Hub',
          isLocal: true,
          status: 'online',
          transport: 'local',
          boards: [],
          defaultBoardId: 'brd_status_default',
          hydrated: makeBoard('brd_status_default', [
            {
              id: 'bcol_local_run',
              boardId: 'brd_status_default',
              name: '进行中',
              color: 'blue',
              position: 'a0',
              collapsed: false,
              onDropAction: 'none',
              createdAt: '',
              updatedAt: '',
              items: [localRunning]
            }
          ])
        },
        {
          nodeId: 'node_nas',
          nodeName: 'NAS-Q4',
          isLocal: false,
          status: 'offline',
          transport: 'tunnel',
          boards: [],
          defaultBoardId: null,
          degraded: true,
          error: '节点当前离线'
        }
      ]
    };

    const merged = mergeFederatedBoards(aggregated);
    expect(merged.onlineNodeCount).toBe(2);
    expect(merged.totalNodeCount).toBe(3);
    expect(merged.degradedNodes).toEqual([
      { nodeId: 'node_nas', nodeName: 'NAS-Q4', status: 'offline', error: '节点当前离线' }
    ]);
    // Local column order first ('进行中' merged with remote 'Running'), remote-only custom column appended
    expect(merged.columns.map(c => c.name)).toEqual(['进行中', 'GPU 队列']);
    expect(merged.columns[0]!.items).toHaveLength(2);
    // Identical raw virtual IDs from two machines must produce distinct federated IDs
    expect(new Set(merged.columns[0]!.items.map(i => i.id)).size).toBe(2);
    expect(merged.columns[0]!.items[0]!.live.title).toBe('Linux 构建任务'); // newer updatedAt sorted first
    expect(merged.columns[0]!.items[1]!.live.title).toBe('Hub 进行中任务');

    const remoteProv = merged.provenanceByItemId.get('node_linux::v:brd_status_default:session:ses_shared_name');
    expect(remoteProv).toMatchObject({
      nodeId: 'node_linux',
      nodeName: 'Linux-Dev',
      isLocal: false,
      boardId: 'brd_status_default',
      columnId: 'bcol_linux_run',
      rawItemId: 'v:brd_status_default:session:ses_shared_name'
    });
    expect(merged.sourceColumnByMergedId.get('agg:running')).toEqual({
      local: { boardId: 'brd_status_default', columnId: 'bcol_local_run' },
      node_linux: { boardId: 'brd_status_default', columnId: 'bcol_linux_run' }
    });
    expect(merged.summary).toEqual({
      totalItems: 3,
      running: 1,
      needsAttention: 1,
      review: 0,
      done: 0
    });

    const fallback = buildFallbackRemoteSession(remoteRunning, 'node_linux', 'Linux-Dev', false);
    expect(fallback).toMatchObject({
      id: 'ses_linux_1',
      nodeId: 'node_linux',
      nodeName: 'Linux-Dev',
      nodeOffline: false
    });
  });
});
