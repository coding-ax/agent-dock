import Database from 'better-sqlite3';
import Fastify from 'fastify';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRepositories } from '@agent-dock/agent-dock-storage';
import {
  now,
  RuntimeError,
  type ChannelReplyContext,
  type LarkAvatarReplyContext,
  type LarkAvatarTurnDelivery,
  type RepositoryBundle,
  type RuntimeDispatchOptions,
  type TaskRecord,
  type Session,
  type SessionOrchestratorMode
} from '@agent-dock/agent-dock-shared';
import { AssistantService, type AssistantServiceOptions } from './service.js';
import { registerAssistantRoutes } from './routes.js';
import { sessionPeerIds } from '../session-cli.js';
import { BoardService } from '../boards/service.js';

const repositories: RepositoryBundle[] = [];
const services: AssistantService[] = [];
const directories: string[] = [];

function tempDir(prefix = 'agentdock-superagent-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  directories.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(services.splice(0).map(service => service.close()));
  for (const repos of repositories.splice(0)) repos.close();
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeSession(id: string, overrides: Partial<Session> = {}): Session {
  return {
    id,
    agentId: 'claude',
    state: 'idle',
    cwd: '/tmp/workspace',
    runId: `run_${id}`,
    createdAt: now(),
    updatedAt: now(),
    ...overrides
  };
}

function createHarness(
  overrides: Partial<Pick<AssistantServiceOptions, 'resolveActiveReplyContext' | 'onSupervisionDispatched' | 'maxConcurrentTasksPerOwner'>> & { databaseUrl?: string } = {}
) {
  const databaseUrl = overrides.databaseUrl ?? ':memory:';
  const repos = createRepositories(databaseUrl);
  repositories.push(repos);
  const listeners: Array<(event: { sessionId: string; state: string; error?: string; interruptIntent?: string }) => void> = [];
  let sideSeq = 0;

  const runtime = {
    onStatus: (listener: (event: { sessionId: string; state: string; error?: string; interruptIntent?: string }) => void) => {
      listeners.push(listener);
      return () => undefined;
    },
    getSession: vi.fn(async (id: string) => repos.sessions.get(id)),
    start: vi.fn(async (input: {
      agentId: string;
      cwd?: string;
      source?: string;
      sourceId?: string;
      orchestratorMode?: SessionOrchestratorMode;
      orchestrationDepth?: number;
      orchestratorMaxDepth?: number;
    }) => {
      const created = makeSession(`ses_side_${++sideSeq}`, {
        agentId: input.agentId,
        cwd: input.cwd ?? '/tmp',
        source: input.source,
        sourceId: input.sourceId,
        orchestratorMode: input.orchestratorMode ?? 'off',
        orchestrationDepth: input.orchestrationDepth ?? 0,
        orchestratorMaxDepth: input.orchestratorMaxDepth ?? 1
      });
      await repos.sessions.save(created);
      return created;
    }),
    setOrchestratorMode: vi.fn(async (id: string, patch: { orchestratorMode?: SessionOrchestratorMode | null; orchestratorMaxDepth?: number | null }) => {
      const existing = await repos.sessions.get(id);
      if (!existing) throw new RuntimeError('SESSION_NOT_FOUND', `Session not found: ${id}`, 404);
      const nextMode = patch.orchestratorMode === null ? 'off' : (patch.orchestratorMode ?? existing.orchestratorMode ?? 'off');
      const nextMaxDepth = patch.orchestratorMaxDepth === null ? 1 : (patch.orchestratorMaxDepth ?? existing.orchestratorMaxDepth ?? 1);
      await repos.sessions.saveOrchestratorConfig(id, { orchestratorMode: nextMode, orchestratorMaxDepth: nextMaxDepth });
      return (await repos.sessions.get(id))!;
    }),
    dispatch: vi.fn(async (id: string, prompt: string, _mode?: string, agentPrompt?: string, _risk?: unknown, origin?: string, _clientMessageId?: string, options?: RuntimeDispatchOptions) => ({
      id: `task_${runtime.dispatch.mock.calls.length}`,
      sessionId: id,
      prompt,
      sentPrompt: agentPrompt ?? prompt,
      status: 'queued',
      origin,
      ...(options?.avatarDelivery ? { avatarDelivery: options.avatarDelivery } : {}),
      createdAt: now(),
      updatedAt: now()
    })),
    getTasks: vi.fn(async (_id: string): Promise<TaskRecord[]> => []),
    updateQueued: vi.fn(async () => undefined),
    getActiveAvatarDelivery: vi.fn<(_id: string) => LarkAvatarTurnDelivery | undefined>(),
    getEvents: vi.fn(async () => []),
    stop: vi.fn(async () => undefined)
  };

  const notify = vi.fn(async () => true);
  const service = new AssistantService({
    databaseUrl,
    runtime: runtime as never,
    repos,
    notify,
    ...(overrides.resolveActiveReplyContext ? { resolveActiveReplyContext: overrides.resolveActiveReplyContext } : {}),
    ...(overrides.onSupervisionDispatched ? { onSupervisionDispatched: overrides.onSupervisionDispatched } : {}),
    ...(overrides.maxConcurrentTasksPerOwner !== undefined ? { maxConcurrentTasksPerOwner: overrides.maxConcurrentTasksPerOwner } : {})
  });
  services.push(service);
  return { repos, service, runtime, listeners, notify };
}

describe('Session-level SuperAgent Orchestration', () => {
  it('backfills legacy owner_session_id IS NULL rows to mainSessionId on initialize()', async () => {
    const dir = tempDir();
    const dbPath = join(dir, 'agentdock.db');
    const assistantDbPath = `${dbPath}.assistant.db`;
    const raw = new Database(assistantDbPath);
    raw.exec(`
      CREATE TABLE assistant_tasks (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        notes TEXT NOT NULL,
        done_when TEXT NOT NULL,
        expect_minutes INTEGER,
        state TEXT NOT NULL,
        round INTEGER NOT NULL,
        session_id TEXT,
        agent_id TEXT,
        cwd TEXT,
        plan INTEGER NOT NULL DEFAULT 0,
        outcome TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        closed_at TEXT
      );
      INSERT INTO assistant_tasks (id, title, notes, done_when, state, round, plan, created_at, updated_at)
      VALUES ('atask_legacy', '历史老便签', '老数据', '["ok"]', 'running', 0, 0, '2026-10-01T00:00:00.000Z', '2026-10-01T00:00:00.000Z');
    `);
    raw.close();

    const { repos, service } = createHarness({ databaseUrl: dbPath });
    await repos.sessions.save(makeSession('ses_main', { source: 'assistant-main' }));
    await repos.config.set('assistant.main', 'ses_main');
    await service.initialize();

    const migrated = service.getTask('atask_legacy');
    expect(migrated?.ownerSessionId).toBe('ses_main');
  });

  it('allows an ordinary session with orchestratorMode=on to dispatch, enforces two-tier auth after turning off, and blocks cross-owner access', async () => {
    const { repos, service, runtime } = createHarness();
    await service.initialize();
    await repos.sessions.save(makeSession('ses_main', { source: 'assistant-main' }));
    await service.setMainSession('ses_main');
    await repos.sessions.save(makeSession('ses_s1', { cwd: '/tmp/project-a', orchestratorMode: 'on' }));
    await repos.sessions.save(makeSession('ses_s2', { cwd: '/tmp/project-b', orchestratorMode: 'on' }));
    await repos.sessions.save(makeSession('ses_plain', { cwd: '/tmp/project-c', orchestratorMode: 'off' }));

    // Ordinary session without SuperAgent enabled cannot dispatch
    await expect(service.startTask({
      title: '未开启编排直接派活',
      doneWhen: ['done'],
      ownerSessionId: 'ses_plain'
    })).rejects.toMatchObject({ code: 'ORCHESTRATOR_REQUIRED', statusCode: 403 });

    // S1 with orchestratorMode='on' dispatches successfully; worker gets orchestrationDepth=1
    const started = await service.startTask({
      title: '审查鉴权中间件',
      doneWhen: ['输出评审意见'],
      ownerSessionId: 'ses_s1',
      agentId: 'claude'
    });
    expect(started.ownerSessionId).toBe('ses_s1');
    expect(started.cwd).toBe('/tmp/project-a'); // Non-main inherits owner cwd by default
    const worker = await repos.sessions.get(started.sessionId!);
    expect(worker?.orchestrationDepth).toBe(1);
    expect(worker?.orchestratorMode).toBe('off');

    // Turn S1 back off: Tier-1 new dispatch is blocked, but Tier-2 review/append on own task still works
    await runtime.setOrchestratorMode('ses_s1', { orchestratorMode: 'off' });
    await expect(service.startTask({
      title: '关闭后再派新任务',
      doneWhen: ['done'],
      ownerSessionId: 'ses_s1'
    })).rejects.toMatchObject({ code: 'ORCHESTRATOR_REQUIRED', statusCode: 403 });

    // Cross-owner S2 cannot touch S1's task via HTTP routes
    const app = Fastify();
    app.setErrorHandler((error, _req, reply) => {
      if (error instanceof RuntimeError) {
        return reply.code(error.statusCode).send({ error: { code: error.code, message: error.message } });
      }
      throw error;
    });
    registerAssistantRoutes(app, service);
    const crossReview = await app.inject({
      method: 'POST',
      url: `/api/assistant/tasks/${started.id}/review`,
      payload: { from: 'ses_s2', verdict: 'accepted', note: '越权验收' }
    });
    expect(crossReview.statusCode).toBe(403);
    expect(crossReview.json().error.code).toBe('TASK_OWNER_MISMATCH');

    // S1 itself (even with orchestratorMode='off') can still review & accept its own in-flight task
    const ownReview = await app.inject({
      method: 'POST',
      url: `/api/assistant/tasks/${started.id}/review`,
      payload: { from: 'ses_s1', verdict: 'accepted', note: '验收通过' }
    });
    expect(ownReview.statusCode).toBe(200);
    expect(ownReview.json().task.state).toBe('closed');
    expect(ownReview.json().task.outcome).toBe('accepted');
    await app.close();
  });

  it('enforces anti-recursion maxDepth=1, blocks enabling SuperAgent on worker sessions, enforces concurrency cap, and prevents adopting active orchestrators', async () => {
    const { repos, service } = createHarness({ maxConcurrentTasksPerOwner: 3 });
    await service.initialize();
    await repos.sessions.save(makeSession('ses_main', { source: 'assistant-main' }));
    await service.setMainSession('ses_main');
    await repos.sessions.save(makeSession('ses_s1', { orchestratorMode: 'on', orchestrationDepth: 0, orchestratorMaxDepth: 1 }));

    const task = await service.startTask({
      title: '第一层子任务',
      doneWhen: ['完成'],
      ownerSessionId: 'ses_s1',
      agentId: 'claude'
    });
    const workerId = task.sessionId!;

    // Worker session cannot enable SuperAgent (409)
    await expect(service.assertCanEnableOrchestrator(workerId, { orchestratorMode: 'on' })).rejects.toMatchObject({
      code: 'CANNOT_ENABLE_ORCHESTRATOR_ON_WORKER',
      statusCode: 409
    });

    // Even if DB manually forced orchestratorMode='on' on worker, depth >= maxDepth blocks spawning depth=2 (403)
    await repos.sessions.saveOrchestratorConfig(workerId, { orchestratorMode: 'on', orchestratorMaxDepth: 1 });
    await expect(service.startTask({
      title: '禁止套娃二层派活',
      doneWhen: ['done'],
      ownerSessionId: workerId,
      agentId: 'claude'
    })).rejects.toMatchObject({
      code: 'ORCHESTRATION_DEPTH_EXCEEDED',
      statusCode: 403
    });

    // Cannot adopt an active orchestrator session into main cat (409)
    await expect(service.adoptSession({ sessionId: 'ses_s1' })).rejects.toMatchObject({
      code: 'CANNOT_ADOPT_ORCHESTRATOR_SESSION',
      statusCode: 409
    });

    // Per-owner concurrency cap (configured to 3 for test)
    await service.startTask({ title: '并行子任务 2', doneWhen: ['ok'], ownerSessionId: 'ses_s1', agentId: 'claude' });
    await service.startTask({ title: '并行子任务 3', doneWhen: ['ok'], ownerSessionId: 'ses_s1', agentId: 'claude' });
    await expect(service.startTask({
      title: '超出并发上限的第 4 个任务',
      doneWhen: ['ok'],
      ownerSessionId: 'ses_s1',
      agentId: 'claude'
    })).rejects.toMatchObject({
      code: 'ORCHESTRATOR_CONCURRENCY_LIMIT',
      statusCode: 429
    });
  });

  it('buckets supervision signals strictly by ownerSessionId and drops archived non-main owner signals without leaking to main', async () => {
    const dispatchedSupervisions: Array<{ ownerSessionId: string; runtimeTaskId: string; replyContext?: ChannelReplyContext; taskIds: string[] }> = [];
    const replyCtx: ChannelReplyContext = {
      channel: 'lark',
      appId: 'cli_bot_x',
      chatId: 'oc_group_42',
      chatType: 'group',
      triggerMessageId: 'om_msg_42',
      replyInThread: false,
      subtaskThreadCollapse: true
    };
    const { repos, service, runtime, listeners } = createHarness({
      resolveActiveReplyContext: (sessionId) => (sessionId === 'ses_s1' ? replyCtx : undefined),
      onSupervisionDispatched: (info) => dispatchedSupervisions.push(info)
    });
    await service.initialize();
    await repos.sessions.save(makeSession('ses_main', { source: 'assistant-main' }));
    await service.setMainSession('ses_main');
    await repos.sessions.save(makeSession('ses_s1', { orchestratorMode: 'on' }));
    await repos.sessions.save(makeSession('ses_s_archived', { orchestratorMode: 'on' }));

    const tMain = await service.startTask({ title: '主会话任务', doneWhen: ['ok'], ownerSessionId: 'ses_main', agentId: 'claude' });
    const tS1 = await service.startTask({ title: '普通会话 S1 任务', doneWhen: ['ok'], ownerSessionId: 'ses_s1', agentId: 'claude' });
    const tArch = await service.startTask({ title: '已归档调度者任务', doneWhen: ['ok'], ownerSessionId: 'ses_s_archived', agentId: 'claude' });

    expect(tS1.replyContext).toEqual(replyCtx);

    // Archive ses_s_archived before its worker finishes
    await repos.sessions.save(makeSession('ses_s_archived', { orchestratorMode: 'on', archivedAt: now() }));
    runtime.dispatch.mockClear();

    await service.handleStatus({ sessionId: tMain.sessionId!, state: 'completed' });
    await service.handleStatus({ sessionId: tS1.sessionId!, state: 'completed' });
    await service.handleStatus({ sessionId: tArch.sessionId!, state: 'completed' });
    await service.flushNow();

    // Main only received main's signal; S1 only received S1's signal; archived owner was dropped cleanly
    const dispatchTargets = runtime.dispatch.mock.calls.map(call => ({ target: call[0], detail: String(call[3] ?? '') }));
    expect(dispatchTargets).toHaveLength(2);
    expect(dispatchTargets.find(d => d.target === 'ses_main')?.detail).toContain('主会话任务');
    expect(dispatchTargets.find(d => d.target === 'ses_main')?.detail).not.toContain('普通会话 S1 任务');
    expect(dispatchTargets.find(d => d.target === 'ses_main')?.detail).not.toContain('已归档调度者任务');
    expect(dispatchTargets.find(d => d.target === 'ses_s1')?.detail).toContain('普通会话 S1 任务');
    expect(dispatchTargets.find(d => d.target === 'ses_s1')?.detail).not.toContain('主会话任务');

    const s1Dispatched = dispatchedSupervisions.find(d => d.ownerSessionId === 'ses_s1');
    expect(s1Dispatched?.replyContext).toEqual(replyCtx);
    expect(s1Dispatched?.taskIds).toEqual([tS1.id]);
  });

  it('persists avatar sources from the calling turn and separates reviews for one owner', async () => {
    const { repos, service, runtime, notify } = createHarness();
    await service.initialize();
    await repos.sessions.save(makeSession('ses_main', { source: 'assistant-main' }));
    await service.setMainSession('ses_main');
    const app = Fastify();
    registerAssistantRoutes(app, service);
    const sourceFor = (chatId: string): LarkAvatarReplyContext => ({
      channel: 'lark-avatar',
      source: {
        chatId, chatType: 'group', accountRef: 'account_fixture', messageId: `om_${chatId}`,
        threadKey: `lark:${chatId}`, forwardMode: 'final_only', replyTarget: { rootId: `om_${chatId}`, quote: true }
      }
    });
    const contextA = sourceFor('oc_fixture_a');
    const contextB = sourceFor('oc_fixture_b');
    const create = async (title: string, from?: string, fromWatch?: boolean) => {
      const response = await app.inject({ method: 'POST', url: '/api/assistant/tasks', payload: { title, doneWhen: ['验证通过'], from, fromWatch } });
      expect(response.statusCode).toBe(200);
      return response.json<{ task: { id: string; sessionId: string } }>().task;
    };
    try {
      runtime.getActiveAvatarDelivery.mockReturnValue({ kind: 'request', context: contextA });
      const a = await create('事项 A', 'ses_main');
      runtime.getActiveAvatarDelivery.mockReturnValue({ kind: 'request', context: contextB });
      const b = await create('事项 B', 'ses_main');
      const web = await create('Web 新建事项');
      const watch = await create('Watch 新建事项', 'ses_main', true);
      expect(service.getTask(a.id)?.replyContext).toEqual(contextA);
      expect(service.getTask(b.id)?.replyContext).toEqual(contextB);
      expect(service.getTask(web.id)?.replyContext).toBeUndefined();
      expect(service.getTask(watch.id)?.replyContext).toBeUndefined();
      runtime.getActiveAvatarDelivery.mockReturnValue({ kind: 'review', context: contextA });
      const blockedNotify = await app.inject({
        method: 'POST', url: '/api/assistant/notify', payload: { from: 'ses_main', text: '验收结果', ask: true, urgent: true }
      });
      expect(blockedNotify.statusCode).toBe(403);
      expect(notify).not.toHaveBeenCalled();
      runtime.getActiveAvatarDelivery.mockReturnValue(undefined);
      // Even with an avatar review already queued, a later unscoped review must not reuse it.
      runtime.getTasks.mockResolvedValue([{
        id: 'task_queued_avatar', sessionId: 'ses_main', prompt: '先前的督办', status: 'queued', origin: 'injected',
        avatarDelivery: { kind: 'review', context: contextA }, createdAt: now(), updatedAt: now()
      }]);
      runtime.dispatch.mockClear();
      for (const [task, text] of [[a, '结果 A'], [b, '结果 B'], [web, 'Web 结果']] as const) {
        const response = await app.inject({ method: 'POST', url: '/api/assistant/report', payload: { from: task.sessionId, kind: 'done', text } });
        expect(response.statusCode).toBe(200);
      }
      await service.flushNow();
      expect(runtime.updateQueued).not.toHaveBeenCalled();
      const batches = runtime.dispatch.mock.calls;
      expect(batches).toHaveLength(3);
      expect(batches.every(call => call[0] === 'ses_main' && call[5] === 'injected')).toBe(true);
      const aBatch = batches.find(call => call[7]?.avatarDelivery?.kind === 'review' && call[7].avatarDelivery.context.source?.chatId === contextA.source?.chatId);
      const bBatch = batches.find(call => call[7]?.avatarDelivery?.kind === 'review' && call[7].avatarDelivery.context.source?.chatId === contextB.source?.chatId);
      expect(aBatch?.[7]?.avatarDelivery).toEqual({ kind: 'review', context: contextA });
      expect(aBatch?.[3]).toContain('结果 A');
      expect(aBatch?.[3]).not.toContain('结果 B');
      expect(bBatch?.[7]?.avatarDelivery).toEqual({ kind: 'review', context: contextB });
      expect(bBatch?.[3]).toContain('结果 B');
      expect(bBatch?.[3]).not.toContain('结果 A');
      expect(batches.find(call => !call[7])?.[3]).toContain('Web 结果');
    } finally {
      await app.close();
    }
  });

  it('captures current avatar replyContext on appendTask and startPlannedTask without cross-group leaks (Must-Fix #1)', async () => {
    const { repos, service, runtime } = createHarness();
    await service.initialize();
    await repos.sessions.save(makeSession('ses_main', { source: 'assistant-main' }));
    await service.setMainSession('ses_main');
    const app = Fastify();
    registerAssistantRoutes(app, service);
    const sourceFor = (chatId: string): LarkAvatarReplyContext => ({
      channel: 'lark-avatar',
      source: {
        chatId, chatType: 'group', accountRef: 'account_fixture', messageId: `om_${chatId}`,
        threadKey: `lark:${chatId}`, forwardMode: 'final_only', replyTarget: { rootId: `om_${chatId}`, quote: true }
      }
    });
    const contextA = sourceFor('oc_group_a');
    const contextB = sourceFor('oc_group_b');
    try {
      // 1) 群 A 创建事项 -> 群 B 续做（append）：replyContext 必须切换为群 B，督办绝不串发回群 A
      runtime.getActiveAvatarDelivery.mockReturnValue({ kind: 'request', context: contextA });
      const createdRes = await app.inject({
        method: 'POST', url: '/api/assistant/tasks',
        payload: { title: '群 A 原事项', doneWhen: ['验证通过'], from: 'ses_main' }
      });
      expect(createdRes.statusCode).toBe(200);
      const taskA = createdRes.json<{ task: { id: string; sessionId: string } }>().task;
      expect(service.getTask(taskA.id)?.replyContext).toEqual(contextA);

      // Web 按钮（无 from）或 watch（fromWatch: true）在群 B 活跃时续做，不劫持并发群 B 来源
      runtime.getActiveAvatarDelivery.mockReturnValue({ kind: 'request', context: contextB });
      const webAppend = await app.inject({
        method: 'POST', url: `/api/assistant/tasks/${taskA.id}/append`,
        payload: { text: 'Web 人工补充' }
      });
      expect(webAppend.statusCode).toBe(200);
      expect(service.getTask(taskA.id)?.replyContext).toEqual(contextA);

      const watchAppend = await app.inject({
        method: 'POST', url: `/api/assistant/tasks/${taskA.id}/append`,
        payload: { text: 'Watch 触发补充', from: 'ses_main', fromWatch: true }
      });
      expect(watchAppend.statusCode).toBe(200);
      expect(service.getTask(taskA.id)?.replyContext).toEqual(contextA);

      // 群 B 替身轮次正式续做：replyContext 立即更新为群 B
      const groupBAppend = await app.inject({
        method: 'POST', url: `/api/assistant/tasks/${taskA.id}/append`,
        payload: { text: '群 B 续做要求', from: 'ses_main' }
      });
      expect(groupBAppend.statusCode).toBe(200);
      expect(service.getTask(taskA.id)?.replyContext).toEqual(contextB);

      runtime.getActiveAvatarDelivery.mockReturnValue(undefined);
      runtime.dispatch.mockClear();
      await app.inject({
        method: 'POST', url: '/api/assistant/report',
        payload: { from: taskA.sessionId, kind: 'done', text: '群 B 续做结果' }
      });
      await service.flushNow();
      expect(runtime.dispatch).toHaveBeenCalledTimes(1);
      expect(runtime.dispatch.mock.calls[0]?.[7]?.avatarDelivery).toEqual({ kind: 'review', context: contextB });

      // 2) Web 建计划卡（replyContext 为空）-> 群 A 替身开工：必须补齐群 A 来源，不能丢来源误发绑定群
      runtime.getActiveAvatarDelivery.mockReturnValue(undefined);
      const webPlanRes = await app.inject({
        method: 'POST', url: '/api/assistant/tasks',
        payload: { title: 'Web 计划卡', doneWhen: ['完成'], plan: true }
      });
      expect(webPlanRes.statusCode).toBe(200);
      const webPlan = webPlanRes.json<{ task: { id: string } }>().task;
      expect(service.getTask(webPlan.id)?.replyContext).toBeUndefined();

      runtime.getActiveAvatarDelivery.mockReturnValue({ kind: 'request', context: contextA });
      const startFromGroupA = await app.inject({
        method: 'POST', url: `/api/assistant/tasks/${webPlan.id}/start`,
        payload: { from: 'ses_main' }
      });
      expect(startFromGroupA.statusCode).toBe(200);
      expect(service.getTask(webPlan.id)?.replyContext).toEqual(contextA);

      // 3) 群 A 建计划卡 -> 群 B 开工切换为群 B；群 A 建计划卡 -> Web 按钮开工保留群 A 来源
      runtime.getActiveAvatarDelivery.mockReturnValue({ kind: 'request', context: contextA });
      const planARes = await app.inject({
        method: 'POST', url: '/api/assistant/tasks',
        payload: { title: '群 A 计划卡 1', doneWhen: ['完成'], plan: true, from: 'ses_main' }
      });
      const planA2Res = await app.inject({
        method: 'POST', url: '/api/assistant/tasks',
        payload: { title: '群 A 计划卡 2', doneWhen: ['完成'], plan: true, from: 'ses_main' }
      });
      const planA1 = planARes.json<{ task: { id: string } }>().task;
      const planA2 = planA2Res.json<{ task: { id: string } }>().task;

      runtime.getActiveAvatarDelivery.mockReturnValue({ kind: 'request', context: contextB });
      await app.inject({
        method: 'POST', url: `/api/assistant/tasks/${planA1.id}/start`,
        payload: { from: 'ses_main' }
      });
      expect(service.getTask(planA1.id)?.replyContext).toEqual(contextB);

      // Web 无 from 点击开工时，即使群 B 恰好在运行，也保留计划卡原属的群 A 来源
      await app.inject({
        method: 'POST', url: `/api/assistant/tasks/${planA2.id}/start`,
        payload: {}
      });
      expect(service.getTask(planA2.id)?.replyContext).toEqual(contextA);
    } finally {
      await app.close();
    }
  });

  it('routes failed, needs_you, and interrupted avatar signals to review delivery, keeps local retry forwardMode intact, and blocks notify in request turns (Must-Fix #3 & Should-Fix)', async () => {
    const { repos, service, runtime, notify } = createHarness();
    await service.initialize();
    await repos.sessions.save(makeSession('ses_main', { source: 'assistant-main' }));
    await service.setMainSession('ses_main');
    const app = Fastify();
    registerAssistantRoutes(app, service);
    const contextA: LarkAvatarReplyContext = {
      channel: 'lark-avatar',
      source: {
        chatId: 'oc_group_a', chatType: 'group', accountRef: 'account_fixture', messageId: 'om_group_a',
        threadKey: 'lark:oc_group_a', forwardMode: 'final_only', replyTarget: { rootId: 'om_group_a', quote: true }
      }
    };
    try {
      // 请求轮本身也禁止调用 notify 越权外发
      runtime.getActiveAvatarDelivery.mockReturnValue({ kind: 'request', context: contextA });
      const blockedInRequest = await app.inject({
        method: 'POST', url: '/api/assistant/notify',
        payload: { from: 'ses_main', text: '请求轮越权通知', urgent: true }
      });
      expect(blockedInRequest.statusCode).toBe(403);
      expect(notify).not.toHaveBeenCalled();

      // 建三个来自群 A 的任务，分别触发 failed / needs_you(blocked) / interrupted
      const createTask = async (title: string) => {
        const res = await app.inject({
          method: 'POST', url: '/api/assistant/tasks',
          payload: { title, doneWhen: ['完成'], from: 'ses_main' }
        });
        expect(res.statusCode).toBe(200);
        return res.json<{ task: { id: string; sessionId: string } }>().task;
      };
      const tFailed = await createTask('失败任务');
      const tBlocked = await createTask('阻塞任务');
      const tInterrupted = await createTask('被动中断任务');
      const tUserStopped = await createTask('用户手动停止任务');

      runtime.getActiveAvatarDelivery.mockReturnValue(undefined);
      runtime.dispatch.mockClear();

      await service.handleStatus({ sessionId: tFailed.sessionId, state: 'failed', error: '构建失败' });
      await app.inject({
        method: 'POST', url: '/api/assistant/report',
        payload: { from: tBlocked.sessionId, kind: 'blocked', text: '需要确认发布策略' }
      });
      await service.handleStatus({ sessionId: tInterrupted.sessionId, state: 'interrupted', interruptIntent: 'agent_cancelled' });
      await service.handleStatus({ sessionId: tUserStopped.sessionId, state: 'interrupted', interruptIntent: 'user' });
      await service.flushNow();

      const reviewBatch = runtime.dispatch.mock.calls.find(call => call[7]?.avatarDelivery?.kind === 'review');
      const localBatch = runtime.dispatch.mock.calls.find(call => call[7]?.avatarDelivery?.kind === 'local');
      expect(reviewBatch).toBeDefined();
      expect(reviewBatch?.[3]).toContain('失败任务');
      expect(reviewBatch?.[3]).toContain('阻塞任务');
      expect(reviewBatch?.[3]).toContain('被动中断任务');
      expect(reviewBatch?.[3]).toContain('由系统按原会话的配置自动回传飞书');
      expect(reviewBatch?.[3]).toContain('不要输出 <agentdock-ask-user-question>');

      // user_stopped 保留 local 语义，提示词明确告知不会自动回传飞书（与真实行为一致）
      expect(localBatch).toBeDefined();
      expect(localBatch?.[3]).toContain('用户手动停止任务');
      expect(localBatch?.[3]).toContain('系统不会自动回传到飞书');

      // 在 local 督办轮中重新派发重试任务时，绝不能把新任务的 forwardMode 永久改写为 'none'
      runtime.getActiveAvatarDelivery.mockReturnValue({ kind: 'local', context: contextA });
      const retryTask = await createTask('重试任务');
      expect(service.getTask(retryTask.id)?.replyContext).toEqual(contextA);
    } finally {
      await app.close();
    }
  });

  it('runs the dynamic prompt state machine for ordinary sessions (off -> on -> off, and once auto-consumption)', async () => {
    const { repos, service, runtime } = createHarness();
    await service.initialize();
    await repos.sessions.save(makeSession('ses_main', { source: 'assistant-main' }));
    await service.setMainSession('ses_main');
    const s1 = makeSession('ses_s1', { orchestratorMode: 'off' });
    await repos.sessions.save(s1);

    // 1. Off -> zero injection
    expect(await service.composePrompt(s1, '帮我查一下日志')).toBe('帮我查一下日志');

    // 2. Enable 'on' -> Turn 1 gets role + context + superagent directive
    const s1On = await runtime.setOrchestratorMode('ses_s1', { orchestratorMode: 'on' });
    const turn1 = await service.composePrompt(s1On, '帮我查一下日志');
    expect(turn1).toContain('<agentdock-superagent-role version="v1">');
    expect(turn1).toContain('常开编排（on）');
    expect(turn1).toContain('<agentdock-context>');
    expect(turn1).toContain('<agentdock-superagent>');

    // 3. Turn 2 while still 'on' -> skips duplicate role block
    const turn2 = await service.composePrompt(s1On, '帮我再修一个单测');
    expect(turn2).not.toContain('<agentdock-superagent-role');
    expect(turn2).toContain('<agentdock-superagent>');

    // 4. Turn back 'off' -> one-shot exit block, then zero injection on next turn
    const s1Off = await runtime.setOrchestratorMode('ses_s1', { orchestratorMode: 'off' });
    const turn3 = await service.composePrompt(s1Off, '直接帮我改这行代码');
    expect(turn3).toContain('<agentdock-superagent-off>');
    expect(turn3).not.toContain('<agentdock-superagent>');

    const turn4 = await service.composePrompt(s1Off, '再看看下一行');
    expect(turn4).toBe('再看看下一行');

    // 5. 'once' mode -> injects once and consumes back to 'off'
    const s2 = makeSession('ses_s2', { orchestratorMode: 'once' });
    await repos.sessions.save(s2);
    const onceTurn = await service.composePrompt(s2, '帮我并行检查三个模块');
    expect(onceTurn).toContain('<agentdock-superagent-role version="v1">');
    expect(onceTurn).toContain('单轮编排（once');
    expect(onceTurn).toContain('<agentdock-superagent>');
    expect((await repos.sessions.get('ses_s2'))?.orchestratorMode).toBe('off');
  });

  it('isolates main-cat lifecycle metrics/handoff, session peers, and board live digest owner metadata', async () => {
    const dir = tempDir();
    const dbPath = join(dir, 'agentdock.db');
    const { repos, service } = createHarness({ databaseUrl: dbPath });
    await service.initialize();
    await repos.sessions.save(makeSession('ses_main', { source: 'assistant-main', customTitle: '小橘猫' }));
    await service.setMainSession('ses_main');
    await repos.sessions.save(makeSession('ses_s1', { orchestratorMode: 'on' }));
    await repos.sessions.saveTitles('ses_s1', { customTitle: '代码审查会话', updatedAt: now() });
    await repos.sessions.save(makeSession('ses_s2', { orchestratorMode: 'on' }));
    await repos.sessions.saveTitles('ses_s2', { customTitle: '文档撰写会话', updatedAt: now() });

    const tMain = await service.startTask({ title: '主猫任务', doneWhen: ['ok'], ownerSessionId: 'ses_main', agentId: 'claude' });
    const tS1 = await service.startTask({ title: 'S1 审查任务', doneWhen: ['ok'], ownerSessionId: 'ses_s1', agentId: 'claude' });
    const tS2 = await service.startTask({ title: 'S2 文档任务', doneWhen: ['ok'], ownerSessionId: 'ses_s2', agentId: 'claude' });

    // Lifecycle metrics count ONLY main-owned open notes (1, not 3)
    const collected = await service.lifecycle.collectMetrics(true);
    expect(collected?.metrics.openNotes).toBe(1);

    // Peer isolation: S1 only sees its own worker, NOT main's or S2's workers
    const allSessions = await repos.sessions.list();
    const links = {
      mainSessionId: 'ses_main',
      lineageSessionIds: new Set(['ses_main']),
      taskSessionIds: new Set([tMain.sessionId!, tS1.sessionId!, tS2.sessionId!]),
      tasksBySession: new Map([
        [tMain.sessionId!, tMain],
        [tS1.sessionId!, tS1],
        [tS2.sessionId!, tS2]
      ]),
      taskOwnerBySession: new Map([
        [tMain.sessionId!, 'ses_main'],
        [tS1.sessionId!, 'ses_s1'],
        [tS2.sessionId!, 'ses_s2']
      ]),
      ownedSessionsByOwner: new Map([
        ['ses_main', new Set([tMain.sessionId!])],
        ['ses_s1', new Set([tS1.sessionId!])],
        ['ses_s2', new Set([tS2.sessionId!])]
      ]),
      ownedOpenTaskSessions: new Set(['ses_main', 'ses_s1', 'ses_s2'])
    };
    expect(sessionPeerIds(allSessions, 'ses_s1', links)).toEqual([tS1.sessionId!]);
    expect(sessionPeerIds(allSessions, 'ses_s2', links)).toEqual([tS2.sessionId!]);
    expect(sessionPeerIds(allSessions, 'ses_main', links)).toEqual([tMain.sessionId!]);

    // Board hydration exposes ownerSessionId & ownerSessionTitle on task live digest
    const boardService = new BoardService({ repos, runtime: { ...service['runtime'], listAgents: async () => [], listSessions: async () => allSessions, onTurnStart: () => () => undefined, onTurnEvent: () => () => undefined, onStatus: () => () => undefined } as never, assistant: service });
    const board = boardService.ensureDefaultBoard();
    const hydrated = await boardService.getHydratedBoard(board.id);
    const allItems = hydrated.columns.flatMap(col => col.items);
    const s1Card = allItems.find(item => item.entityKind === 'task' && item.entityId === tS1.id);
    expect(s1Card?.live.ownerSessionId).toBe('ses_s1');
    expect(s1Card?.live.ownerSessionTitle).toBe('代码审查会话');
    boardService.close();
  });
});
