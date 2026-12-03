import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentDockRuntime } from '@agent-dock/agent-dock-runtime';
import { createRepositories } from '@agent-dock/agent-dock-storage';
import {
  ASSISTANT_REPLY_ORIGIN,
  BUILTIN_ASK_USER_QUESTION_PLUGIN_ID,
  now,
  type AgentConfig,
  type RepositoryBundle,
  type Session,
  type TaskRecord
} from '@agent-dock/agent-dock-shared';
import { buildApp } from '../app.js';
import { BoardService } from '../boards/service.js';
import { writeState } from '../daemon/daemon.js';
import { OutputPluginService } from '../output-plugins/service.js';
import { runTaskAdopt, runTaskRelease } from './cli.js';
import { AssistantService, buildMainSystemPrompt, classifyMainTurn } from './service.js';

const temporaryDirs: string[] = [];
const activeServices: AssistantService[] = [];
const activeServers: Server[] = [];

afterEach(async () => {
  for (const service of activeServices.splice(0)) {
    await service.close().catch(() => undefined);
  }
  await Promise.all(activeServers.splice(0).map(server => new Promise<void>(resolve => server.close(() => resolve()))));
  for (const dir of temporaryDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function createHarness() {
  const root = mkdtempSync(join(tmpdir(), 'agentdock-adopt-'));
  temporaryDirs.push(root);
  const databaseUrl = join(root, 'agentdock.db');
  const repos = createRepositories(databaseUrl);
  const tasksBySession = new Map<string, TaskRecord[]>();
  const statusListeners = new Set<(event: { sessionId: string; state: Session['state']; error?: string }) => void>();
  let sessionSeq = 0;

  const runtime = {
    listAgents: vi.fn(async (): Promise<AgentConfig[]> => [{
      id: 'claude', name: 'Claude Code', command: 'claude', args: [], protocol: 'acp',
      env: {}, permissionMode: 'full-trust', timeout: 600_000,
      capabilities: { pause: false, resume: true }, builtin: true
    }]),
    listSessions: vi.fn(async () => repos.sessions.list()),
    getSession: vi.fn(async (id: string) => repos.sessions.get(id)),
    getTasks: vi.fn(async (sessionId: string) => {
      const fromMem = tasksBySession.get(sessionId);
      if (fromMem) return fromMem;
      return repos.tasks.listBySession(sessionId);
    }),
    start: vi.fn(async (input: { agentId: string; cwd?: string; model?: string; reasoningEffort?: string; source?: string; sourceId?: string; systemPrompt?: string }) => {
      sessionSeq += 1;
      const stamp = now();
      const session: Session = {
        id: `${input.source === 'assistant-main' ? 'ses_main' : 'ses_side'}_${sessionSeq}`,
        agentId: input.agentId,
        state: 'idle',
        cwd: input.cwd ?? root,
        ...(input.model ? { model: input.model } : {}),
        ...(input.reasoningEffort ? { reasoningEffort: input.reasoningEffort } : {}),
        ...(input.source ? { source: input.source } : {}),
        ...(input.sourceId ? { sourceId: input.sourceId } : {}),
        ...(input.systemPrompt ? { systemPrompt: input.systemPrompt } : {}),
        runId: `run_${sessionSeq}`,
        createdAt: stamp,
        updatedAt: stamp
      };
      await repos.sessions.save(session);
      return session;
    }),
    dispatch: vi.fn(async (sessionId: string, prompt: string, _mode?: 'queue' | 'interrupt', sentPrompt?: string, _risk?: unknown, origin?: string) => {
      const stamp = now();
      const list = tasksBySession.get(sessionId) ?? [];
      const record: TaskRecord = {
        id: `rtask_${sessionId}_${list.length + 1}`,
        sessionId,
        prompt,
        ...(sentPrompt ? { sentPrompt } : {}),
        status: 'queued',
        ...(origin ? { origin } : {}),
        createdAt: stamp,
        updatedAt: stamp
      };
      list.push(record);
      tasksBySession.set(sessionId, list);
      await repos.tasks.save(record);
      return record;
    }),
    updateQueued: vi.fn(async (sessionId: string, taskId: string, prompt: string, sentPrompt?: string) => {
      const list = tasksBySession.get(sessionId) ?? [];
      const target = list.find(item => item.id === taskId);
      if (target) {
        target.prompt = prompt;
        if (sentPrompt !== undefined) target.sentPrompt = sentPrompt;
        await repos.tasks.save(target);
      }
    }),
    stop: vi.fn(async () => undefined),
    restart: vi.fn(async (sessionId: string) => {
      const session = await repos.sessions.get(sessionId);
      if (!session) throw new Error('missing');
      session.state = 'idle';
      session.updatedAt = now();
      await repos.sessions.save(session);
      return session;
    }),
    archive: vi.fn(async (sessionId: string) => {
      const session = await repos.sessions.get(sessionId);
      if (!session) throw new Error('missing');
      session.archivedAt = now();
      session.state = 'stopped';
      await repos.sessions.save(session);
      return session;
    }),
    onStatus: vi.fn((listener: (event: { sessionId: string; state: Session['state']; error?: string }) => void) => {
      statusListeners.add(listener);
      return () => { statusListeners.delete(listener); };
    }),
    onEvent: vi.fn(() => () => undefined)
  };

  const outputPlugins = new OutputPluginService({
    config: repos.config,
    channelMappings: repos.channelMappings,
    runtime: {
      getSession: id => repos.sessions.get(id),
      getTasks: id => runtime.getTasks(id),
      dispatch: (id, prompt, mode, agentPrompt, riskPolicy, origin) =>
        runtime.dispatch(id, prompt, mode, agentPrompt, riskPolicy, origin)
    },
    disableLocalPlugins: true
  });

  const mutated: Array<{ id: string; state: string }> = [];
  const released: Array<{ id: string; sessionId?: string }> = [];
  const service = new AssistantService({
    databaseUrl,
    runtime: runtime as unknown as AgentDockRuntime,
    repos,
    outputPlugins,
    onTaskMutated: task => mutated.push({ id: task.id, state: task.state }),
    onTaskReleased: task => released.push({ id: task.id, sessionId: task.sessionId })
  });
  activeServices.push(service);

  return { root, databaseUrl, repos, runtime, outputPlugins, service, mutated, released, tasksBySession };
}

async function seedSession(repos: RepositoryBundle, overrides: Partial<Session> & { id: string }): Promise<Session> {
  const stamp = now();
  const session: Session = {
    agentId: 'claude',
    state: 'idle',
    cwd: '/tmp/workspace',
    model: 'claude-sonnet',
    reasoningEffort: 'medium',
    engine: 'acpx',
    runId: `run_${overrides.id}`,
    createdAt: stamp,
    updatedAt: stamp,
    ...overrides
  };
  await repos.sessions.save(session);
  if (overrides.customTitle) {
    await repos.sessions.saveTitles(session.id, { customTitle: overrides.customTitle, updatedAt: stamp });
  }
  return (await repos.sessions.get(session.id))!;
}

describe('ordinary session adoption (小猫接管) & release', () => {
  it('losslessly adopts manual local & Lark ordinary sessions, preserving session_id, source, engine and full history', async () => {
    const { repos, service, runtime, mutated } = createHarness();
    await service.initialize();
    const main = await seedSession(repos, { id: 'ses_main', source: 'assistant-main' });
    await service.setMainSession(main.id);

    const local = await seedSession(repos, {
      id: 'ses_local_1',
      customTitle: '排查支付回调超时',
      cwd: '/tmp/pay-service',
      model: 'claude-opus',
      reasoningEffort: 'high',
      engine: 'herder',
      state: 'idle'
    });
    await repos.events.append({ id: 'ev_1', sessionId: local.id, sequence: 1, type: 'text', timestamp: now(), data: { role: 'user', text: '帮我查一下回调超时原因' } });
    await repos.events.append({ id: 'ev_2', sessionId: local.id, sequence: 2, type: 'text', timestamp: now(), data: { role: 'assistant', text: '初步定位到上游网关连接池耗尽，是否需要直接改配置？' } });

    const lark = await seedSession(repos, {
      id: 'ses_lark_grp',
      source: 'lark',
      sourceId: 'cli_bot1:oc_group_123:group:chat',
      customTitle: '发布群值班排查',
      state: 'running_tool'
    });

    // 1. Web 一键零输入接管普通本地会话（不填 title/notes/doneWhen）
    const res1 = await service.adoptSession({ sessionId: local.id });
    expect(res1.task.adopted).toBe(true);
    expect(res1.task.adoptedAt).toBeTruthy();
    expect(res1.task.sessionId).toBe(local.id);
    expect(res1.task.title).toBe('排查支付回调超时');
    expect(res1.task.state).toBe('review');
    expect(res1.task.doneWhen).toEqual([]);
    expect(res1.task.cwd).toBe('/tmp/pay-service');
    expect(res1.task.model).toBe('claude-opus');
    expect(res1.task.reasoningEffort).toBe('high');
    expect(service.isTaskSession(local.id)).toBe(true);
    expect(mutated.some(m => m.id === res1.task.id)).toBe(true);

    // 历史与原会话元数据 100% 原封不动
    const afterLocal = await repos.sessions.get(local.id);
    expect(afterLocal?.id).toBe(local.id);
    expect(afterLocal?.source ?? undefined).toBeUndefined();
    expect(afterLocal?.engine).toBe('herder');
    expect((await repos.events.list(local.id)).map(e => e.id)).toEqual(['ev_1', 'ev_2']);
    expect(runtime.start).not.toHaveBeenCalled();

    // Web 触发应自动向主会话投递 [adopted] 督办信号并带末轮摘要
    await service.flushNow();
    const mainDispatch = runtime.dispatch.mock.calls.find(call => call[0] === main.id && call[5] === 'injected');
    expect(mainDispatch).toBeTruthy();
    expect(String(mainDispatch?.[3])).toContain(`[adopted] 排查支付回调超时`);
    expect(String(mainDispatch?.[3])).toContain(`ses_local_1`);
    expect(String(mainDispatch?.[3])).toContain('上游网关连接池耗尽');

    // 2. 主会话 CLI 自主接管正在运行中的飞书群会话（from === main.id 不重复自回灌督办信号）
    const dispatchCountBeforeCliAdopt = runtime.dispatch.mock.calls.length;
    const res2 = await service.adoptSession({
      sessionId: lark.id,
      title: '跟进发布群告警',
      notes: '盯紧灰度指标，异常立即回滚',
      doneWhen: ['确认核心接口错误率归零', '群里同步复盘结论'],
      expectMinutes: 25,
      from: main.id
    });
    expect(res2.task.adopted).toBe(true);
    expect(res2.task.state).toBe('running');
    expect(res2.task.title).toBe('跟进发布群告警');
    expect(res2.task.notes).toBe('盯紧灰度指标，异常立即回滚');
    expect(res2.task.doneWhen).toEqual(['确认核心接口错误率归零', '群里同步复盘结论']);
    expect(res2.task.expectMinutes).toBe(25);
    expect((await repos.sessions.get(lark.id))?.source).toBe('lark');
    expect((await repos.sessions.get(lark.id))?.sourceId).toBe('cli_bot1:oc_group_123:group:chat');

    await service.flushNow();
    expect(runtime.dispatch.mock.calls.length).toBe(dispatchCountBeforeCliAdopt);
  });

  it('connects adopted sessions into full supervision, user direct chat, kitten answer, review, handoff, and clean release', async () => {
    const { repos, service, runtime, released } = createHarness();
    await service.initialize();
    const main = await seedSession(repos, { id: 'ses_main', source: 'assistant-main' });
    await service.setMainSession(main.id);

    const ordinary = await seedSession(repos, { id: 'ses_ord_flow', state: 'idle' });
    await repos.tasks.save({
      id: 'seed_t1', sessionId: ordinary.id, prompt: '重构订单缓存层并压测', status: 'completed', createdAt: now(), updatedAt: now()
    });
    await repos.events.append({ id: 'e_u1', sessionId: ordinary.id, sequence: 1, type: 'text', timestamp: now(), data: { role: 'user', text: '重构订单缓存层' } });
    await repos.events.append({
      id: 'e_a1',
      sessionId: ordinary.id,
      sequence: 2,
      type: 'text',
      timestamp: now(),
      data: {
        role: 'assistant',
        text: [
          '请选择缓存失效策略：',
          '<agentdock-ask-user-question id="cache_q1" title="缓存策略">',
          '  <question id="q1" multi="false" allow-other="true">',
          '    <prompt>采用哪种缓存策略？</prompt>',
          '    <option value="ttl" recommended="true">固定 TTL</option>',
          '    <option value="lru">LRU 淘汰</option>',
          '  </question>',
          '</agentdock-ask-user-question>'
        ].join('\n')
      }
    });

    // 未指定 title 时回退到首条 prompt
    const adopted = await service.adoptSession({ sessionId: ordinary.id, from: main.id });
    expect(adopted.task.title).toBe('重构订单缓存层并压测');
    expect(adopted.pendingInteraction?.widgetId).toBe('cache_q1');
    expect(adopted.pendingInteraction?.pluginId).toBe(BUILTIN_ASK_USER_QUESTION_PLUGIN_ID);

    // 1. 小猫代答交互卡：原生锁定并派发续跑，task 切回 running
    const answered = await service.answerTaskInteraction(adopted.task.id, {
      widgetId: 'cache_q1',
      quickAnswers: [{ questionId: 'q1', values: ['ttl'] }],
      responderSessionId: main.id
    });
    expect(answered.status).toBe('submitted');
    expect(service.getTask(adopted.task.id)?.state).toBe('running');

    // 2. 侧边完成一轮（先把模拟运行时任务标 completed）-> review + 督办
    for (const item of await runtime.getTasks(ordinary.id)) item.status = 'completed';
    await service.handleStatus({ sessionId: ordinary.id, state: 'completed' });
    expect(service.getTask(adopted.task.id)?.state).toBe('review');

    // 3. 用户直接在该接管会话里发言（thinking -> completed）自动切回 running 再触发新一轮 review
    await service.handleStatus({ sessionId: ordinary.id, state: 'thinking' });
    expect(service.getTask(adopted.task.id)?.state).toBe('running');
    await service.handleStatus({ sessionId: ordinary.id, state: 'completed' });
    expect(service.getTask(adopted.task.id)?.state).toBe('review');

    // 4. 主会话换代交接（handoff）自动携带已接管便签转交下一代
    const proposed = await service.lifecycle.proposeHandoff({ trigger: 'user', reason: '测试接管转交' });
    await service.lifecycle.confirmHandoff(proposed.id);
    await service.lifecycle.settle();
    const handoffView = service.lifecycle.getHandoff(proposed.id);
    expect(handoffView.state).toBe('done');
    expect(handoffView.package?.openTasks.some(t => t.id === adopted.task.id && t.sessionId === ordinary.id)).toBe(true);
    expect(handoffView.transfers.some(t => t.kind === 'task' && t.itemId === adopted.task.id && t.status === 'transferred')).toBe(true);

    // 5. 新一代主会话仍可继续 append / review，并能安全解除接管
    await service.appendTask(adopted.task.id, '补充压测报告');
    expect(runtime.dispatch.mock.calls.some(call => call[0] === ordinary.id && call[5] === ASSISTANT_REPLY_ORIGIN)).toBe(true);

    const rel = await service.releaseTask(adopted.task.id);
    expect(rel.released).toBe(true);
    expect(rel.sessionId).toBe(ordinary.id);
    expect(service.getTask(adopted.task.id)).toBeUndefined();
    expect(service.isTaskSession(ordinary.id)).toBe(false);
    expect(released).toEqual([{ id: adopted.task.id, sessionId: ordinary.id }]);

    // 解除接管不删会话、不删历史、不停止会话，且支持再次纳编
    expect((await repos.sessions.get(ordinary.id))?.archivedAt).toBeFalsy();
    expect((await repos.events.list(ordinary.id)).length).toBeGreaterThanOrEqual(2);
    const reAdopted = await service.adoptSession({ sessionId: ordinary.id, title: '二次接管', from: service.mainSessionId });
    expect(reAdopted.task.adopted).toBe(true);
    expect(reAdopted.task.title).toBe('二次接管');
  });

  it('strictly blocks invalid adoption and release attempts (main, ancestor main, archived, internal, duplicate, plan)', async () => {
    const { repos, service } = createHarness();
    await service.initialize();
    const ordinary = await seedSession(repos, { id: 'ses_normal' });

    // 未认领主会话时拦截
    await expect(service.adoptSession({ sessionId: ordinary.id })).rejects.toThrow(/主会话/);

    const main = await seedSession(repos, { id: 'ses_main', source: 'assistant-main' });
    await service.setMainSession(main.id);

    // 拦截主会话本身
    await expect(service.adoptSession({ sessionId: main.id })).rejects.toThrow(/不能接管主会话/);

    // 拦截已归档会话
    const archived = await seedSession(repos, { id: 'ses_arch', archivedAt: now() });
    await expect(service.adoptSession({ sessionId: archived.id })).rejects.toThrow(/已归档/);

    // 拦截内部会话（lark-avatar / delegated / router）
    const internal = await seedSession(repos, { id: 'ses_avatar', source: 'lark-avatar' });
    await expect(service.adoptSession({ sessionId: internal.id })).rejects.toThrow(/内部会话/);

    // 拦截不存在的会话
    await expect(service.adoptSession({ sessionId: 'ses_missing' })).rejects.toThrow(/会话不存在/);

    // 拦截非法 expectMinutes
    await expect(service.adoptSession({ sessionId: ordinary.id, expectMinutes: -5 })).rejects.toThrow(/expectMinutes/);

    // 正常接管后拦截重复接管（进行中 & 已关闭均拦截）
    const first = await service.adoptSession({ sessionId: ordinary.id, from: main.id });
    await expect(service.adoptSession({ sessionId: ordinary.id, from: main.id })).rejects.toThrow(/不能重复接管/);
    await service.reviewTask(first.task.id, 'accepted', [], 'done');
    await expect(service.adoptSession({ sessionId: ordinary.id, from: main.id })).rejects.toThrow(/已关联便签/);

    // 拦截接管已退休的前任主会话（即使它未归档，血缘也会兜底拦下）
    const proposed = await service.lifecycle.proposeHandoff({ trigger: 'user' });
    await service.lifecycle.confirmHandoff(proposed.id);
    await service.lifecycle.settle();
    await expect(service.adoptSession({ sessionId: main.id })).rejects.toThrow(/主会话/);

    // 拦截解除未开工计划卡
    const plan = service.planTask({ title: '待确认计划', doneWhen: ['确认'] });
    await expect(service.releaseTask(plan.id)).rejects.toThrow(/计划卡/);
    await expect(service.releaseTask('atask_nope')).rejects.toThrow(/事项不存在/);
  });

  it('exposes HTTP routes, updates Board hydration live, and wires CLI task adopt/release including --notes-file', async () => {
    const { root, databaseUrl, repos, runtime, service } = createHarness();
    await service.initialize();
    const main = await seedSession(repos, { id: 'ses_main', source: 'assistant-main' });
    await service.setMainSession(main.id);
    const ordinary = await seedSession(repos, { id: 'ses_web_1', customTitle: '修复移动端溢出', state: 'idle' });

    const boards = new BoardService({ repos, runtime: runtime as unknown as AgentDockRuntime, assistant: service });
    const app = await buildApp(runtime as unknown as AgentDockRuntime, { assistant: service, boards });

    // 1. 纳编前看板以普通 session 卡片呈现
    const beforeBoard = await boards.getHydratedBoard();
    const beforeItems = beforeBoard.columns.flatMap(col => col.items);
    expect(beforeItems.some(item => item.entityKind === 'session' && item.entityId === ordinary.id)).toBe(true);

    // 2. 非主会话 from 调用 HTTP 路由被 403 拦截
    const forbidden = await app.inject({
      method: 'POST',
      url: '/api/assistant/tasks/adopt',
      payload: { sessionId: ordinary.id, from: ordinary.id }
    });
    expect(forbidden.statusCode).toBe(403);

    // 3. 合法 HTTP 接管（空选填字段）
    const adoptRes = await app.inject({
      method: 'POST',
      url: '/api/assistant/tasks/adopt',
      payload: { sessionId: ordinary.id }
    });
    expect(adoptRes.statusCode).toBe(200);
    const adoptedPayload = adoptRes.json() as { task: { id: string; adopted: boolean; title: string } };
    expect(adoptedPayload.task.adopted).toBe(true);
    expect(adoptedPayload.task.title).toBe('修复移动端溢出');

    // 4. 纳编后看板升级为 task 卡片并带 adopted 标记
    const midBoard = await boards.getHydratedBoard();
    const midItems = midBoard.columns.flatMap(col => col.items);
    expect(midItems.some(item => item.entityKind === 'task' && item.entityId === adoptedPayload.task.id && item.live.adopted === true)).toBe(true);
    expect(midItems.some(item => item.entityKind === 'session' && item.entityId === ordinary.id)).toBe(false);

    // 5. HTTP 解除接管后，看板回退为普通 session 卡片
    const releaseRes = await app.inject({
      method: 'POST',
      url: `/api/assistant/tasks/${encodeURIComponent(adoptedPayload.task.id)}/release`,
      payload: {}
    });
    expect(releaseRes.statusCode).toBe(200);
    expect(releaseRes.json()).toMatchObject({ released: true, sessionId: ordinary.id });

    const afterBoard = await boards.getHydratedBoard();
    const afterItems = afterBoard.columns.flatMap(col => col.items);
    expect(afterItems.some(item => item.entityKind === 'session' && item.entityId === ordinary.id)).toBe(true);
    expect(afterItems.some(item => item.entityKind === 'task' && item.entityId === adoptedPayload.task.id)).toBe(false);

    // 6. CLI `runTaskAdopt`（含 --notes-file）与 `runTaskRelease` 真实调用本地 HTTP
    await app.listen({ host: '127.0.0.1', port: 0 });
    const address = app.server.address();
    if (!address || typeof address === 'string') throw new Error('Expected TCP port');
    const daemonDir = join(root, '.agentdock', 'daemon');
    writeState(daemonDir, {
      pid: process.pid, ready: true, startedAt: now(), cwd: root,
      database: databaseUrl, address: `http://127.0.0.1:${address.port}`
    });
    const notesPath = join(root, 'handoff-notes.txt');
    writeFileSync(notesPath, '从文件读取的交接目标说明', 'utf8');

    const prevDaemonDir = process.env.AGENTDOCK_DAEMON_DIR;
    process.env.AGENTDOCK_DAEMON_DIR = daemonDir;
    try {
      const cliAdoptOut = await runTaskAdopt(ordinary.id, {
        title: 'CLI 自主接管测试',
        notesFile: notesPath,
        doneWhen: ['标准一', '标准二'],
        expectMinutes: '15',
        from: main.id,
        json: true
      });
      const cliAdoptJson = JSON.parse(cliAdoptOut) as { task: { id: string; title: string; notes: string; doneWhen: string[]; expectMinutes: number; adopted: boolean } };
      expect(cliAdoptJson.task).toMatchObject({
        title: 'CLI 自主接管测试',
        notes: '从文件读取的交接目标说明',
        doneWhen: ['标准一', '标准二'],
        expectMinutes: 15,
        adopted: true
      });

      const cliReleaseOut = await runTaskRelease(cliAdoptJson.task.id, { from: main.id });
      expect(cliReleaseOut).toContain('已解除接管');
      expect(cliReleaseOut).toContain(ordinary.id);
    } finally {
      if (prevDaemonDir === undefined) delete process.env.AGENTDOCK_DAEMON_DIR;
      else process.env.AGENTDOCK_DAEMON_DIR = prevDaemonDir;
      await app.close();
      boards.close();
    }
  });

  it('guides the main session on task adopt/release without breaking superagent delegation classification', () => {
    const prompt = buildMainSystemPrompt();
    expect(prompt).toContain('agent-dock session list --unadopted');
    expect(prompt).toContain('agent-dock task adopt');
    expect(prompt).toContain('agent-dock task release');

    // 直接操作型接管指令不强压 task start
    expect(classifyMainTurn('帮我接管 ses_abc123 这个普通会话')).toBe('chat');
    expect(classifyMainTurn('把刚才那个普通会话纳编进便签')).toBe('chat');
    expect(classifyMainTurn('把 ses_abc123 解除接管')).toBe('chat');

    // 开发需求类指令依然走派活
    expect(classifyMainTurn('实现把普通会话小猫接管的能力')).toBe('delegate');
    expect(classifyMainTurn('帮我新增一个会话接管功能并补单测')).toBe('delegate');
  });

  it('guards concurrent adoptSession calls for the same session with 409 SESSION_ALREADY_ADOPTED and keeps 1:1 mapping (#41)', async () => {
    const { repos, runtime, service } = createHarness();
    await service.initialize();
    const main = await seedSession(repos, { id: 'ses_main', source: 'assistant-main' });
    await service.setMainSession(main.id);

    const ordinary = await seedSession(repos, { id: 'ses_race', state: 'idle' });

    // 人为拉长 getTasks 异步窗口，确保两个并发调用都在 createTask 之前交错执行
    let releaseGetTasks!: () => void;
    const gate = new Promise<void>(resolve => { releaseGetTasks = resolve; });
    const originalGetTasks = runtime.getTasks.getMockImplementation();
    runtime.getTasks.mockImplementation(async (sessionId: string) => {
      if (sessionId === ordinary.id) await gate;
      return originalGetTasks ? originalGetTasks(sessionId) : [];
    });

    const resultsPromise = Promise.allSettled([
      service.adoptSession({ sessionId: ordinary.id, from: main.id }),
      service.adoptSession({ sessionId: ordinary.id, from: main.id })
    ]);
    // 等第一个调用越过 repos.sessions.get 并卡在 sessionHasPendingWork
    await new Promise(resolve => setTimeout(resolve, 20));
    releaseGetTasks();

    const results = await resultsPromise;
    const fulfilled = results.filter((r): r is PromiseFulfilledResult<Awaited<ReturnType<AssistantService['adoptSession']>>> => r.status === 'fulfilled');
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]!.reason).toMatchObject({ code: 'SESSION_ALREADY_ADOPTED', statusCode: 409 });

    const boundTasks = service.listTasks().filter(task => task.sessionId === ordinary.id);
    expect(boundTasks).toHaveLength(1);
    expect(boundTasks[0]!.id).toBe(fulfilled[0]!.value.task.id);
  });

  it('releases the in-flight adoptSession lock in finally when an async step throws (#41)', async () => {
    const { repos, runtime, service } = createHarness();
    await service.initialize();
    const main = await seedSession(repos, { id: 'ses_main', source: 'assistant-main' });
    await service.setMainSession(main.id);

    const ordinary = await seedSession(repos, { id: 'ses_retry_adopt', state: 'idle' });
    const spy = vi.spyOn(repos.sessions, 'get').mockImplementationOnce(async () => ordinary);
    const titleSpy = vi.spyOn(repos.tasks, 'listBySession').mockRejectedValueOnce(new Error('transient db blip'));
    // resolveAdoptedSessionTitle 内部捕获 listBySession，因此用 store.createTask 抛错模拟中途失败
    titleSpy.mockRestore();
    spy.mockRestore();

    const createSpy = vi.spyOn((service as unknown as { store: { createTask: (...args: unknown[]) => unknown } }).store, 'createTask')
      .mockImplementationOnce(() => { throw new Error('disk full'); });
    await expect(service.adoptSession({ sessionId: ordinary.id, from: main.id })).rejects.toThrow('disk full');
    createSpy.mockRestore();

    // 失败后锁必须释放，重试同一会话应成功纳编
    const retried = await service.adoptSession({ sessionId: ordinary.id, from: main.id });
    expect(retried.task.sessionId).toBe(ordinary.id);
    expect(runtime.start).not.toHaveBeenCalled();
  });
});
