import { afterEach, describe, expect, it } from 'vitest';
import { createRepositories } from '@agent-dock/agent-dock-storage';
import { AgentDockRuntime } from '@agent-dock/agent-dock-runtime';
import type { RepositoryBundle } from '@agent-dock/agent-dock-shared';
import { buildApp } from '../app.js';
import { AssistantService } from '../assistant/service.js';
import { BoardService } from './service.js';
import {
  DEFAULT_RECENT_DONE_RULE,
  LEGACY_RECENT_DONE_RULE,
  matchesColumnRule
} from './rules.js';
import { runNotifyChannelCommandSet } from '../notifications/cli.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length) {
    await cleanups.pop()?.();
  }
});

async function setupBoardApp() {
  const repos: RepositoryBundle = createRepositories(':memory:');
  const runtime = new AgentDockRuntime(repos, { acpxCommand: 'true' });
  await runtime.initialize([{
    id: 'mock',
    name: 'Mock Agent',
    command: 'node',
    args: ['-e', 'process.exit(0)'],
    protocol: 'jsonl',
    env: {},
    permissionMode: 'full-trust',
    timeout: 60,
    capabilities: { pause: false, resume: true },
    builtin: false
  }]);
  let boards: BoardService;
  const assistant = new AssistantService({
    databaseUrl: ':memory:',
    runtime,
    repos,
    boardSnapshot: () => boards.snapshotForMainSession(),
    onTaskMutated: task => boards.hub.broadcast({ event: 'task.updated', data: { taskId: task.id, state: task.state } })
  });
  await assistant.initialize();
  boards = new BoardService({ repos, runtime, assistant, throttleMs: 20 });
  boards.start();
  const app = await buildApp(runtime, { assistant, boards });

  cleanups.push(async () => {
    boards.close();
    await assistant.close();
    await app.close();
    await runtime.shutdown();
    repos.close();
  });

  return { repos, runtime, assistant, boards, app };
}

describe('BoardService & /api/boards', () => {
  it('seeds default status board and auto-projects tasks & sessions by live state', async () => {
    const { repos, boards, assistant, app } = await setupBoardApp();
    const t = new Date().toISOString();

    const cwd = process.cwd();
    await repos.sessions.save({
      id: 'ses_main',
      agentId: 'mock',
      state: 'idle',
      cwd,
      runId: 'run_main',
      source: 'assistant-main',
      createdAt: t,
      updatedAt: t
    });
    await assistant.setMainSession('ses_main');

    const planned = assistant.planTask({
      title: '计划中的功能',
      doneWhen: ['方案通过'],
      cwd
    });

    await repos.sessions.save({
      id: 'ses_running',
      agentId: 'mock',
      state: 'running_tool',
      cwd,
      runId: 'run_1',
      createdAt: t,
      updatedAt: t
    });
    await repos.sessions.saveTitles('ses_running', { customTitle: '后台联调会话' });

    const res = await app.inject({ method: 'GET', url: '/api/boards/default' });
    expect(res.statusCode).toBe(200);
    const hydrated = res.json();
    expect(hydrated.board.name).toBe('运行状态');
    expect(hydrated.columns.map((c: { name: string }) => c.name)).toEqual(['需要你', '进行中', '待验收', '近期完成', '近期会话']);
    expect(hydrated.columns.find((c: { name: string }) => c.name === '近期会话')?.collapsed).toBe(true);

    const needsCol = hydrated.columns.find((c: { name: string }) => c.name === '需要你');
    const runningCol = hydrated.columns.find((c: { name: string }) => c.name === '进行中');
    expect(needsCol.items.some((i: { entityId: string }) => i.entityId === planned.id)).toBe(true);
    expect(runningCol.items.some((i: { entityId: string }) => i.entityId === 'ses_running')).toBe(true);
    // 主会话自身不应被自动投进规则列
    expect(hydrated.columns.flatMap((c: { items: Array<{ entityId: string }> }) => c.items).some((i: { entityId: string }) => i.entityId === 'ses_main')).toBe(false);

    // 把运行中的会话手动拖入「待验收」：应自动物化并打 manualOverride=true，防止被规则列吸回「进行中」
    const reviewCol = hydrated.columns.find((c: { name: string }) => c.name === '待验收');
    const virtualRunningItem = runningCol.items.find((i: { entityId: string }) => i.entityId === 'ses_running');
    const moveRes = await app.inject({
      method: 'POST',
      url: `/api/boards/${hydrated.board.id}/items/${encodeURIComponent(virtualRunningItem.id)}/move`,
      payload: { toColumnId: reviewCol.id, actor: 'web' }
    });
    expect(moveRes.statusCode).toBe(200);
    const movedBody = moveRes.json();
    expect(movedBody.item.manualOverride).toBe(true);
    expect(movedBody.item.columnId).toBe(reviewCol.id);

    const afterHydrated = await boards.getHydratedBoard(hydrated.board.id);
    expect(afterHydrated.columns.find(c => c.id === reviewCol.id)?.items.some(i => i.entityId === 'ses_running')).toBe(true);
    expect(afterHydrated.columns.find(c => c.id === runningCol.id)?.items.some(i => i.entityId === 'ses_running')).toBe(false);
  });

  it('supports custom boards, quick switching memory (use), column moves, notes, and export/import', async () => {
    const { app } = await setupBoardApp();

    const createRes = await app.inject({
      method: 'POST',
      url: '/api/boards',
      payload: { name: '发布冲刺', template: 'blank', viewMode: 'grid', density: 'comfortable', isDefault: true }
    });
    expect(createRes.statusCode).toBe(201);
    const created = createRes.json();
    expect(created.board.isDefault).toBe(true);
    expect(created.board.viewMode).toBe('grid');
    expect(created.columns).toHaveLength(3);

    // 切回默认看板再切回自定义看板，验证记忆切换
    const listRes = await app.inject({ method: 'GET', url: '/api/boards' });
    expect(listRes.json().defaultBoardId).toBe(created.board.id);

    // 加列与调整列序
    const addColRes = await app.inject({
      method: 'POST',
      url: `/api/boards/${created.board.id}/columns`,
      payload: { name: '高优阻塞', color: 'red', wipLimit: 3 }
    });
    expect(addColRes.statusCode).toBe(201);
    const newCol = addColRes.json().column;

    const moveColRes = await app.inject({
      method: 'POST',
      url: `/api/boards/columns/${newCol.id}/move`,
      payload: { index: 0 }
    });
    expect(moveColRes.statusCode).toBe(200);
    expect(moveColRes.json().board.columns[0].id).toBe(newCol.id);

    // 加轻量卡片与写小猫批注
    const addItemRes = await app.inject({
      method: 'POST',
      url: `/api/boards/${created.board.id}/items`,
      payload: { columnId: newCol.id, entityKind: 'note', title: '今晚 22:00 回归验证', kittenNote: '团子会提前提醒', pinned: true, tags: ['发布'] }
    });
    expect(addItemRes.statusCode).toBe(201);
    expect(addItemRes.json().item.kittenNote).toBe('团子会提前提醒');

    // 导出并导入成副本看板
    const expRes = await app.inject({ method: 'GET', url: `/api/boards/${created.board.id}/export?includeItems=1` });
    expect(expRes.statusCode).toBe(200);
    const tpl = expRes.json();
    expect(tpl.version).toBe(1);
    expect(tpl.columns[0].name).toBe('高优阻塞');

    const impRes = await app.inject({
      method: 'POST',
      url: '/api/boards/import',
      payload: { template: tpl, name: '发布冲刺-复制' }
    });
    expect(impRes.statusCode).toBe(201);
    expect(impRes.json().board.name).toBe('发布冲刺-复制');
    expect(impRes.json().columns[0].items).toHaveLength(1);
  });

  it('produces compact board snapshot for main kitten context', async () => {
    const { boards } = await setupBoardApp();
    const snap = await boards.snapshotForMainSession();
    expect(snap).toContain('运行状态');
    expect(snap).toContain('进行中');
  });

  it('serves aggregated /api/usage/quotas and streams board hub events', async () => {
    const { app, boards } = await setupBoardApp();
    const res = await app.inject({ method: 'GET', url: '/api/usage/quotas?agent=codex' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(Array.isArray(body.providers)).toBe(true);
    expect(body.providers.map((p: { id: string }) => p.id)).toEqual(['codex']);

    const seen: string[] = [];
    const off = boards.hub.subscribe(ev => seen.push(ev.event));
    await boards.createBoard({ name: '监控看板', template: 'blank' });
    off();
    expect(seen).toContain('board.mutated');
  });

  it('blocks Agent sessions from passing --trust-confirm on notify command channel', async () => {
    const prev = process.env.agentdock_session_id;
    process.env.agentdock_session_id = 'ses_agent_test';
    try {
      await expect(runNotifyChannelCommandSet({ enabled: true, cmd: 'echo test', trustConfirm: true })).rejects.toThrow(/本地终端执行/);
    } finally {
      if (prev === undefined) delete process.env.agentdock_session_id;
      else process.env.agentdock_session_id = prev;
    }
  });

  it('evaluates updatedWithinHours using documented timestamp semantics and preserves legacy behavior when omitted or 0 (#65)', () => {
    const baseNow = Date.parse('2026-12-07T12:00:00.000Z');
    const hoursAgo = (h: number) => new Date(baseNow - h * 3_600_000).toISOString();

    const oldSessionWithRecentUpdate = {
      id: 'ses_old_msg',
      agentId: 'mock',
      state: 'completed' as const,
      cwd: '/repo',
      runId: 'r1',
      lastMessageAt: hoursAgo(30),
      createdAt: hoursAgo(40),
      updatedAt: hoursAgo(1) // Ordinary session uses lastMessageAt ?? updatedAt
    };
    const recentSessionFallbackUpdated = {
      id: 'ses_recent_upd',
      agentId: 'mock',
      state: 'idle' as const,
      cwd: '/repo',
      runId: 'r2',
      createdAt: hoursAgo(40),
      updatedAt: hoursAgo(5)
    };
    const closedTaskOldClose = {
      id: 'atask_old_close',
      title: '旧完成便签',
      notes: '',
      doneWhen: ['done'],
      state: 'closed' as const,
      round: 1,
      plan: false,
      outcome: 'accepted' as const,
      createdAt: hoursAgo(50),
      closedAt: hoursAgo(48),
      updatedAt: hoursAgo(2) // Closed task uses closedAt ?? updatedAt
    };
    const activeTaskWithRecentSession = {
      id: 'atask_active',
      title: '活跃便签',
      notes: '',
      doneWhen: ['done'],
      state: 'running' as const,
      round: 1,
      plan: false,
      sessionId: 'ses_recent_upd',
      createdAt: hoursAgo(50),
      updatedAt: hoursAgo(36)
    };

    const sessionRule24h = { entityKinds: ['session' as const], sessionStates: ['completed' as const, 'idle' as const], updatedWithinHours: 24 };
    expect(matchesColumnRule(sessionRule24h, { entityKind: 'session', session: oldSessionWithRecentUpdate }, baseNow)).toBe(false);
    expect(matchesColumnRule(sessionRule24h, { entityKind: 'session', session: recentSessionFallbackUpdated }, baseNow)).toBe(true);
    // Missing or 0 preserves unbounded behavior
    expect(matchesColumnRule({ entityKinds: ['session'], sessionStates: ['completed'] }, { entityKind: 'session', session: oldSessionWithRecentUpdate }, baseNow)).toBe(true);
    expect(matchesColumnRule({ entityKinds: ['session'], sessionStates: ['completed'], updatedWithinHours: 0 }, { entityKind: 'session', session: oldSessionWithRecentUpdate }, baseNow)).toBe(true);

    const closedTaskRule24h = { entityKinds: ['task' as const], taskStates: ['closed' as const], updatedWithinHours: 24 };
    expect(matchesColumnRule(closedTaskRule24h, { entityKind: 'task', task: closedTaskOldClose }, baseNow)).toBe(false);
    expect(matchesColumnRule({ ...closedTaskRule24h, updatedWithinHours: 72 }, { entityKind: 'task', task: closedTaskOldClose }, baseNow)).toBe(true);

    // Non-closed task checks max(task.updatedAt, session.updatedAt)
    const activeTaskRule24h = { entityKinds: ['task' as const], taskStates: ['running' as const], updatedWithinHours: 24 };
    expect(matchesColumnRule(activeTaskRule24h, { entityKind: 'task', task: activeTaskWithRecentSession }, baseNow)).toBe(false);
    expect(matchesColumnRule(activeTaskRule24h, { entityKind: 'task', task: activeTaskWithRecentSession, session: recentSessionFallbackUpdated }, baseNow)).toBe(true);
  });

  it('rejects invalid updatedWithinHours values on column create, update, and board import (#65)', async () => {
    const { app } = await setupBoardApp();
    const defaultRes = await app.inject({ method: 'GET', url: '/api/boards/default' });
    const defaultBoard = defaultRes.json();
    const firstColId = defaultBoard.columns[0].id;

    for (const badVal of [-1, -0.1, '24', null, true]) {
      const addRes = await app.inject({
        method: 'POST',
        url: `/api/boards/${defaultBoard.board.id}/columns`,
        payload: { name: '非法时效列', rule: { entityKinds: ['session'], updatedWithinHours: badVal } }
      });
      expect(addRes.statusCode).toBe(400);
      expect(addRes.json().error.message).toContain('updatedWithinHours');

      const patchRes = await app.inject({
        method: 'PATCH',
        url: `/api/boards/columns/${firstColId}`,
        payload: { rule: { entityKinds: ['session'], updatedWithinHours: badVal } }
      });
      expect(patchRes.statusCode).toBe(400);
      expect(patchRes.json().error.message).toContain('updatedWithinHours');
    }

    const importRes = await app.inject({
      method: 'POST',
      url: '/api/boards/import',
      payload: {
        template: {
          version: 1,
          name: '非法导入',
          viewMode: 'lanes',
          density: 'compact',
          columns: [{ name: '列A', color: 'zinc', rule: { entityKinds: ['session'], updatedWithinHours: -5 } }]
        }
      }
    });
    expect(importRes.statusCode).toBe(400);
    expect(importRes.json().error.message).toContain('updatedWithinHours');

    // Valid values (0 and positive) are accepted
    const okRes = await app.inject({
      method: 'POST',
      url: `/api/boards/${defaultBoard.board.id}/columns`,
      payload: { name: '合法时效列', rule: { entityKinds: ['session'], updatedWithinHours: 48, maxItems: 5 } }
    });
    expect(okRes.statusCode).toBe(201);
    expect(okRes.json().column.rule.updatedWithinHours).toBe(48);
  });

  it('keeps Recent Done focused on closed tasks under crowded/old sessions and enforces mixed cap + recency (#65)', async () => {
    const { repos, assistant, app } = await setupBoardApp();
    const nowMs = Date.now();
    const isoAgo = (hours: number) => new Date(nowMs - hours * 3_600_000).toISOString();
    const cwd = process.cwd();

    await repos.sessions.save({
      id: 'ses_main_crowded',
      agentId: 'mock',
      state: 'idle',
      cwd,
      runId: 'run_main_crowded',
      source: 'assistant-main',
      createdAt: isoAgo(1),
      updatedAt: isoAgo(1)
    });
    await assistant.setMainSession('ses_main_crowded');

    // 40 old ordinary sessions spread over 3..60 days ago + 18 recent ordinary sessions within 24h
    for (let i = 0; i < 40; i += 1) {
      const ts = isoAgo(36 + i * 30);
      await repos.sessions.save({
        id: `ses_old_${i}`,
        agentId: 'mock',
        state: i % 2 === 0 ? 'completed' : 'idle',
        cwd,
        runId: `run_old_${i}`,
        lastMessageAt: ts,
        createdAt: ts,
        updatedAt: ts
      });
    }
    for (let i = 0; i < 18; i += 1) {
      const ts = isoAgo(0.5 + i);
      await repos.sessions.save({
        id: `ses_recent_${i}`,
        agentId: 'mock',
        state: 'completed',
        cwd,
        runId: `run_recent_${i}`,
        lastMessageAt: ts,
        createdAt: ts,
        updatedAt: ts
      });
    }

    // Create 3 closed assistant tasks
    const closedTaskIds: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      const task = assistant.planTask({ title: `已完成便签 ${i + 1}`, doneWhen: ['验收通过'], cwd });
      await assistant.cancelTask(task.id, '测试闭环');
      closedTaskIds.push(task.id);
    }

    const res = await app.inject({ method: 'GET', url: '/api/boards/default' });
    expect(res.statusCode).toBe(200);
    const hydrated = res.json();

    const recentDone = hydrated.columns.find((c: { name: string }) => c.name === '近期完成');
    const recentSessions = hydrated.columns.find((c: { name: string }) => c.name === '近期会话');
    expect(recentDone).toBeTruthy();
    expect(recentSessions).toBeTruthy();
    expect(recentSessions.collapsed).toBe(true);

    // Recent Done shows all 3 closed tasks and ZERO ordinary sessions
    expect(recentDone.items.every((i: { entityKind: string }) => i.entityKind === 'task')).toBe(true);
    expect(recentDone.items.map((i: { entityId: string }) => i.entityId).sort()).toEqual([...closedTaskIds].sort());

    // Recent Sessions excludes all >24h old sessions and caps at 12
    expect(recentSessions.items).toHaveLength(12);
    expect(recentSessions.items.every((i: { entityId: string }) => i.entityId.startsWith('ses_recent_'))).toBe(true);

    // Also verify a custom mixed task+session column respects both updatedWithinHours and maxItems
    const mixedBoardRes = await app.inject({
      method: 'POST',
      url: '/api/boards',
      payload: { name: '混合测试看板', template: 'blank' }
    });
    const mixedBoardId = mixedBoardRes.json().board.id;
    const mixedColRes = await app.inject({
      method: 'POST',
      url: `/api/boards/${mixedBoardId}/columns`,
      payload: {
        name: '混合近期',
        rule: {
          entityKinds: ['task', 'session'],
          taskStates: ['closed'],
          sessionStates: ['completed', 'idle'],
          updatedWithinHours: 24,
          maxItems: 5
        }
      }
    });
    expect(mixedColRes.statusCode).toBe(201);
    const mixedCol = mixedColRes.json().board.columns.find((c: { name: string }) => c.name === '混合近期');
    expect(mixedCol.items).toHaveLength(5);
    expect(mixedCol.items.every((i: { entityId: string }) => !i.entityId.startsWith('ses_old_'))).toBe(true);
  });

  it('idempotently migrates uncustomized legacy default columns while leaving customized rules and manual overrides intact (#65)', async () => {
    const repos: RepositoryBundle = createRepositories(':memory:');
    const runtime = new AgentDockRuntime(repos, { acpxCommand: 'true' });
    await runtime.initialize([{
      id: 'mock',
      name: 'Mock Agent',
      command: 'node',
      args: ['-e', 'process.exit(0)'],
      protocol: 'jsonl',
      env: {},
      permissionMode: 'full-trust',
      timeout: 60,
      capabilities: { pause: false, resume: true },
      builtin: false
    }]);
    cleanups.push(async () => {
      await runtime.shutdown();
      repos.close();
    });

    const stamp = '2026-11-01T00:00:00.000Z';
    // Seed a legacy default board with old Recent Done rule + a custom column + a manual override card
    repos.boards.saveBoard({
      id: 'brd_status_default',
      name: '运行状态',
      description: '',
      icon: 'activity',
      isDefault: true,
      viewMode: 'lanes',
      density: 'compact',
      filter: {},
      revision: 3,
      createdAt: stamp,
      updatedAt: stamp,
      archivedAt: null
    });
    repos.boards.saveColumn({
      id: 'bcol_legacy_done',
      boardId: 'brd_status_default',
      name: '近期完成',
      color: 'emerald',
      position: 'a0',
      collapsed: false,
      wipLimit: null,
      rule: { ...LEGACY_RECENT_DONE_RULE },
      onDropAction: 'none',
      createdAt: stamp,
      updatedAt: stamp
    });
    repos.boards.saveColumn({
      id: 'bcol_custom_manual',
      boardId: 'brd_status_default',
      name: '我的盯盘',
      color: 'amber',
      position: 'a1',
      collapsed: false,
      wipLimit: null,
      rule: null,
      onDropAction: 'none',
      createdAt: stamp,
      updatedAt: stamp
    });
    repos.boards.saveItem({
      id: 'bitem_manual_1',
      boardId: 'brd_status_default',
      columnId: 'bcol_legacy_done',
      entityKind: 'note',
      entityId: 'bnote_keep',
      position: 'a0',
      pinned: true,
      manualOverride: true,
      tags: ['keep'],
      userNote: '手动固定卡片不能丢',
      kittenNote: null,
      kittenNoteAt: null,
      addedBy: 'web',
      createdAt: stamp,
      updatedAt: stamp
    });

    // Seed a second board where the user customized Recent Done rule (maxItems: 50)
    repos.boards.saveBoard({
      id: 'brd_customized',
      name: '自定义状态板',
      description: '',
      icon: null,
      isDefault: false,
      viewMode: 'lanes',
      density: 'compact',
      filter: {},
      revision: 1,
      createdAt: stamp,
      updatedAt: stamp,
      archivedAt: null
    });
    const customRule = { ...LEGACY_RECENT_DONE_RULE, maxItems: 50 };
    repos.boards.saveColumn({
      id: 'bcol_custom_done',
      boardId: 'brd_customized',
      name: '近期完成',
      color: 'emerald',
      position: 'a0',
      collapsed: false,
      wipLimit: null,
      rule: customRule,
      onDropAction: 'none',
      createdAt: stamp,
      updatedAt: stamp
    });

    const boards1 = new BoardService({ repos, runtime, throttleMs: 20 });
    boards1.start();
    boards1.close();

    // Default board migrated: Recent Done rule updated, collapsed Recent Sessions inserted right after it, custom column & manual card intact
    const migratedCols = repos.boards.listColumns('brd_status_default');
    expect(migratedCols.map(c => c.name)).toEqual(['近期完成', '近期会话', '我的盯盘']);
    expect(migratedCols[0]!.id).toBe('bcol_legacy_done');
    expect(migratedCols[0]!.rule).toEqual(DEFAULT_RECENT_DONE_RULE);
    expect(migratedCols[1]!.collapsed).toBe(true);
    expect(migratedCols[1]!.rule?.updatedWithinHours).toBe(24);
    expect(migratedCols[2]!.id).toBe('bcol_custom_manual');
    expect(repos.boards.getItem('bitem_manual_1')?.manualOverride).toBe(true);

    // Customized board was NOT touched
    const customBoardCols = repos.boards.listColumns('brd_customized');
    expect(customBoardCols).toHaveLength(1);
    expect(customBoardCols[0]!.rule).toEqual(customRule);

    // Simulate user deleting Recent Sessions and restarting daemon -> migration is strictly idempotent (does NOT re-add it)
    repos.boards.deleteColumn(migratedCols[1]!.id);
    const boards2 = new BoardService({ repos, runtime, throttleMs: 20 });
    boards2.start();
    boards2.close();
    expect(repos.boards.listColumns('brd_status_default').map(c => c.name)).toEqual(['近期完成', '我的盯盘']);
  });

  it('shows identical sanitized titles across session list and board with customTitle > agentTitle > prompt precedence (#65)', async () => {
    const { repos, app } = await setupBoardApp();
    const nowIso = new Date().toISOString();
    const cwd = process.cwd();
    const noisyPrompt = [
      '[AgentDock 用户询问卡片协议]',
      '仅在需要拍板时输出 XML。',
      '<agentdock-ask-user-question id="x"><question id="q1"><prompt>选</prompt></question></agentdock-ask-user-question>',
      '',
      '修复看板卡片标题显示协议前缀的问题'
    ].join('\n');

    await repos.sessions.save({ id: 'ses_prompt_only', agentId: 'mock', state: 'completed', cwd, runId: 'r1', lastMessageAt: nowIso, createdAt: nowIso, updatedAt: nowIso });
    await repos.tasks.save({ id: 'tsk_p1', sessionId: 'ses_prompt_only', prompt: noisyPrompt, status: 'completed', createdAt: nowIso, updatedAt: nowIso });

    await repos.sessions.save({ id: 'ses_agent_title', agentId: 'mock', state: 'completed', cwd, runId: 'r2', lastMessageAt: nowIso, createdAt: nowIso, updatedAt: nowIso });
    await repos.tasks.save({ id: 'tsk_p2', sessionId: 'ses_agent_title', prompt: noisyPrompt, status: 'completed', createdAt: nowIso, updatedAt: nowIso });
    await repos.sessions.saveTitles('ses_agent_title', { agentTitle: '[AgentDock] Agent 保留原标题' });

    await repos.sessions.save({ id: 'ses_custom_title', agentId: 'mock', state: 'completed', cwd, runId: 'r3', lastMessageAt: nowIso, createdAt: nowIso, updatedAt: nowIso });
    await repos.tasks.save({ id: 'tsk_p3', sessionId: 'ses_custom_title', prompt: noisyPrompt, status: 'completed', createdAt: nowIso, updatedAt: nowIso });
    await repos.sessions.saveTitles('ses_custom_title', { customTitle: '[custom] 用户显式命名', agentTitle: 'Agent 名' });

    const sessionsRes = await app.inject({ method: 'GET', url: '/api/sessions' });
    expect(sessionsRes.statusCode).toBe(200);
    const sessionsBody = sessionsRes.json();
    const sessionsList = (Array.isArray(sessionsBody) ? sessionsBody : sessionsBody.sessions) as Array<{ id: string; title?: string }>;
    const titleBySession = new Map(sessionsList.map(s => [s.id, s.title]));

    const boardRes = await app.inject({ method: 'GET', url: '/api/boards/default' });
    const recentSessionsCol = boardRes.json().columns.find((c: { name: string }) => c.name === '近期会话');
    const titleByBoard = new Map(
      recentSessionsCol.items.map((item: { entityId: string; live: { title: string } }) => [item.entityId, item.live.title])
    );

    expect(titleBySession.get('ses_prompt_only')).toBe('修复看板卡片标题显示协议前缀的问题');
    expect(titleByBoard.get('ses_prompt_only')).toBe('修复看板卡片标题显示协议前缀的问题');

    expect(titleBySession.get('ses_agent_title')).toBe('[AgentDock] Agent 保留原标题');
    expect(titleByBoard.get('ses_agent_title')).toBe('[AgentDock] Agent 保留原标题');

    expect(titleBySession.get('ses_custom_title')).toBe('[custom] 用户显式命名');
    expect(titleByBoard.get('ses_custom_title')).toBe('[custom] 用户显式命名');
  });
});
