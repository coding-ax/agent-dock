import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { createRepositories } from '@agent-dock/agent-dock-storage';
import {
  ASSISTANT_REPLY_ORIGIN,
  now,
  type AgentEvent,
  type RepositoryBundle,
  type Session,
  type TaskRecord
} from '@agent-dock/agent-dock-shared';
import { buildApp } from '../app.js';
import { formatTask, formatTasks } from './cli.js';
import { registerAssistantRoutes } from './routes.js';
import {
  AssistantService,
  analyzeMainSessionResumeContext,
  analyzeSideSessionUserState,
  buildMainSystemPrompt,
  buildPausedTasksDirective,
  buildSuperagentDirective,
  buildTaskPrompt,
  evaluateUserPauseResumeGuard,
  hasExplicitResume,
  hasUserPauseIntent,
  isPassiveFollowUpAfterPause,
  isSideSessionDirectUserMessage,
  isUserStopped,
  isUserTextPaused
} from './service.js';

const repositories: RepositoryBundle[] = [];
const services: AssistantService[] = [];
const directories: string[] = [];

function tempDir(prefix = 'agentdock-user-pause-') {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  directories.push(directory);
  return directory;
}

afterEach(async () => {
  await Promise.all(services.splice(0).map(service => service.close()));
  for (const repos of repositories.splice(0)) repos.close();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function createHarness(options: { databaseUrl?: string } = {}) {
  const repos = createRepositories(':memory:');
  repositories.push(repos);
  const runtimeTasksBySession = new Map<string, TaskRecord[]>();
  const runtime = {
    onStatus: vi.fn(() => () => undefined),
    start: vi.fn(async (input: { agentId: string; source?: string; sourceId?: string }) => {
      const session: Session = {
        id: 'ses_side',
        agentId: input.agentId,
        state: 'idle',
        cwd: '/tmp',
        runId: 'run_side',
        source: input.source,
        sourceId: input.sourceId,
        createdAt: now(),
        updatedAt: now()
      };
      await repos.sessions.save(session);
      return session;
    }),
    dispatch: vi.fn(async (id: string, prompt: string, _mode?: string, _agentPrompt?: string, _risk?: unknown, origin?: string) => ({
      id: `task_dispatch_${runtime.dispatch.mock.calls.length}`,
      sessionId: id,
      prompt,
      status: 'queued',
      ...(origin ? { origin } : {}),
      createdAt: now(),
      updatedAt: now()
    })),
    getTasks: vi.fn(async (sessionId: string) => {
      const live = runtimeTasksBySession.get(sessionId);
      if (live) return live;
      return repos.tasks.listBySession(sessionId);
    }),
    getSession: vi.fn(async (sessionId: string) => repos.sessions.get(sessionId)),
    stop: vi.fn(async () => undefined)
  };
  const service = new AssistantService({
    databaseUrl: options.databaseUrl ?? ':memory:',
    runtime: runtime as never,
    repos,
    notify: vi.fn(async () => true)
  });
  services.push(service);
  return { repos, runtime, service, runtimeTasksBySession };
}

async function setupMain(repos: RepositoryBundle, service: AssistantService) {
  const main: Session = {
    id: 'ses_main',
    agentId: 'claude',
    state: 'idle',
    cwd: '/tmp',
    runId: 'run_main',
    source: 'assistant-main',
    createdAt: now(),
    updatedAt: now()
  };
  await repos.sessions.save(main);
  await service.initialize();
  await service.setMainSession(main.id);
  return main;
}

describe('user-pause intent & classification helpers', () => {
  it('recognizes Chinese and English pause directives while avoiding false positives', () => {
    const pauses = [
      '后台进程先暂停吧',
      '先暂停后台任务',
      '先停一下',
      '后台任务先停吧',
      '把后台进程停掉',
      '先别跑了',
      '不要继续了',
      '先暂停，等我通知再继续',
      '先暂停，等会儿再继续',
      '继续保持暂停',
      '先挂起这个任务',
      '停止后台进程',
      '暂停',
      'pause the background process',
      'please pause',
      'pause for now, resume later',
      'stop the background task',
      "don't continue",
      'hold off for now',
      'keep it paused'
    ];
    for (const sample of pauses) {
      expect(hasUserPauseIntent(sample), `expected pause: ${sample}`).toBe(true);
    }

    const nonPauses = [
      '刚才暂停的后台进程现在继续跑吧',
      '取消暂停',
      '解除暂停，继续执行',
      '不要暂停，继续跑',
      'unpause and resume from checkpoint',
      "don't pause, continue",
      '把暂停按钮颜色改成蓝色',
      '修复暂停后无法恢复的 bug',
      '支持任务暂停和断点恢复功能',
      '如果超时就自动暂停',
      'add a pause button to the card',
      '后台进程是不是暂停了？',
      '任务停了吗？',
      'is the background process paused?',
      '顺便把日志改成中文',
      '从断点继续跑'
    ];
    for (const sample of nonPauses) {
      expect(hasUserPauseIntent(sample), `expected non-pause: ${sample}`).toBe(false);
    }
  });

  it('recognizes explicit resume directives and rejects negated or deferred resumes', () => {
    expect(hasExplicitResume('继续')).toBe(true);
    expect(hasExplicitResume('从断点继续跑')).toBe(true);
    expect(hasExplicitResume('用户明确说继续，接着做')).toBe(true);
    expect(hasExplicitResume('恢复后台任务')).toBe(true);
    expect(hasExplicitResume('取消暂停')).toBe(true);
    expect(hasExplicitResume('不要暂停，继续跑')).toBe(true);
    expect(hasExplicitResume('resume from checkpoint')).toBe(true);
    expect(hasExplicitResume('unpause and continue')).toBe(true);

    expect(hasExplicitResume('不要继续')).toBe(false);
    expect(hasExplicitResume('先别继续跑了')).toBe(false);
    expect(hasExplicitResume('先暂停，等会儿再继续')).toBe(false);
    expect(hasExplicitResume('先暂停，等我确认完参数再继续')).toBe(false);
    expect(hasExplicitResume('继续保持暂停')).toBe(false);
    expect(hasExplicitResume("don't resume")).toBe(false);
    expect(hasExplicitResume('pause for now, wait until I tell you to continue')).toBe(false);
    expect(hasExplicitResume('修复暂停后无法恢复的 bug')).toBe(false);
    expect(hasExplicitResume('现在进度怎么样了？')).toBe(false);
  });

  it('distinguishes passive post-pause follow-ups from actionable instructions', () => {
    expect(isPassiveFollowUpAfterPause('好的')).toBe(true);
    expect(isPassiveFollowUpAfterPause('好的，谢谢')).toBe(true);
    expect(isPassiveFollowUpAfterPause('收到')).toBe(true);
    expect(isPassiveFollowUpAfterPause('ok thanks')).toBe(true);
    expect(isPassiveFollowUpAfterPause('现在进度停在哪一步了？')).toBe(true);
    expect(isPassiveFollowUpAfterPause('断点保存好了吗？')).toBe(true);

    expect(isPassiveFollowUpAfterPause('好了，继续跑吧')).toBe(false);
    expect(isPassiveFollowUpAfterPause('改跑第二批数据并执行一下')).toBe(false);
  });

  it('distinguishes direct user messages from main-session dispatches and system turns', () => {
    const taskPromptWithPauseWords = buildTaskPrompt({
      id: 'atask_1',
      title: '修复用户暂停任务问题',
      notes: '用户说先暂停后台任务，复现这个 bug',
      doneWhen: ['测试通过'],
      state: 'running',
      round: 0,
      plan: false,
      createdAt: now(),
      updatedAt: now()
    });
    expect(isSideSessionDirectUserMessage(taskPromptWithPauseWords)).toBe(false);
    expect(isSideSessionDirectUserMessage('从断点继续跑', ASSISTANT_REPLY_ORIGIN)).toBe(false);
    expect(isSideSessionDirectUserMessage('继续', `${ASSISTANT_REPLY_ORIGIN}:小A同学`)).toBe(false);
    expect(isSideSessionDirectUserMessage('后台进程先暂停吧', 'injected')).toBe(false);
    expect(isSideSessionDirectUserMessage('后台进程先暂停吧', 'output-plugin:confirm')).toBe(false);
    expect(isSideSessionDirectUserMessage('后台进程先暂停吧')).toBe(true);
    expect(isSideSessionDirectUserMessage('后台进程先暂停吧', 'cli')).toBe(true);
    expect(isSideSessionDirectUserMessage('后台进程先暂停吧', 'lark')).toBe(true);
  });

  it('sorts merged events and unemitted tasks accurately even when older completed tasks exist', () => {
    const tOld = '2026-12-10T01:00:00.000Z';
    const tNew = '2026-12-11T08:00:00.000Z';
    const events: AgentEvent[] = [
      { id: 'ev_new', sessionId: 'ses_main', sequence: 99, type: 'text', timestamp: tNew, data: { role: 'user', text: '现在可以继续跑了', taskId: 'task_new' } }
    ];
    const tasks: TaskRecord[] = [
      { id: 'task_old', sessionId: 'ses_main', prompt: '昨天的话题', status: 'completed', createdAt: tOld, updatedAt: tOld },
      { id: 'task_new', sessionId: 'ses_main', prompt: '现在可以继续跑了', status: 'running', createdAt: tNew, updatedAt: tNew }
    ];
    const ctx = analyzeMainSessionResumeContext({ events, tasks });
    expect(ctx.latestUserTurn?.text).toBe('现在可以继续跑了');
    expect(ctx.latestUserTurn?.timestamp).toBe(tNew);

    const sideState = analyzeSideSessionUserState({ events: [], tasks: [] });
    expect(sideState.activePause).toBeUndefined();

    const decision = evaluateUserPauseResumeGuard({
      requestText: '从断点继续跑',
      activePause: {
        text: '后台进程先暂停吧',
        summary: '后台进程先暂停吧',
        timestamp: '2026-12-11T07:59:00.000Z',
        marker: 'event:p1',
        source: 'live'
      },
      mainContext: ctx,
      fromMainSession: true
    });
    expect(decision).toEqual({ allowed: true });
  });
});

describe('Issue #81: prevent stale main-session continuation after direct user pause in side session', () => {
  it('covers full flow: old main continue -> side-session text pause -> supervision passthrough -> block stale continuation -> allow explicit user resume', async () => {
    const dir = tempDir();
    const databaseUrl = join(dir, 'dock.db');
    const { repos, runtime, service, runtimeTasksBySession } = createHarness({ databaseUrl });
    const main = await setupMain(repos, service);

    const t1 = '2026-12-11T08:00:00.000Z';
    const t2 = '2026-12-11T08:01:00.000Z';
    const t3 = '2026-12-11T08:01:15.000Z';
    const t35 = '2026-12-11T08:02:00.000Z';
    const t4 = '2026-12-11T08:03:00.000Z';
    const t5 = '2026-12-11T08:04:00.000Z';
    const t6 = '2026-12-11T08:05:00.000Z';

    // 1. 主会话此前收到旧指令：从断点继续跑后台任务
    await repos.events.append({
      id: 'm_ev_1',
      sessionId: main.id,
      sequence: 1,
      type: 'text',
      timestamp: t1,
      data: { role: 'user', text: '帮我把后台任务从断点继续跑完', taskId: 'm_task_1' }
    });
    await repos.tasks.save({
      id: 'm_task_1',
      sessionId: main.id,
      prompt: '帮我把后台任务从断点继续跑完',
      status: 'completed',
      createdAt: t1,
      updatedAt: t1
    });

    const task = await service.startTask({
      title: '后台批量抓取任务',
      notes: '可暂停、可从断点恢复',
      doneWhen: ['给出最终完成或暂停证据'],
      agentId: 'claude'
    });
    const sideId = task.sessionId!;

    // 2. 侧边会话先有主会话派发，再收到用户在侧边会话直接发的文字暂停指令
    await repos.events.append({
      id: 's_ev_1',
      sessionId: sideId,
      sequence: 1,
      type: 'text',
      timestamp: t1,
      data: { role: 'user', text: buildTaskPrompt(task), taskId: 's_task_1' }
    });
    await repos.events.append({
      id: 's_ev_2',
      sessionId: sideId,
      sequence: 2,
      type: 'text',
      timestamp: t1,
      data: { role: 'assistant', text: '已启动后台进程，当前处理到第 42 批。' }
    });
    await repos.events.append({
      id: 's_ev_3',
      sessionId: sideId,
      sequence: 3,
      type: 'text',
      timestamp: t2,
      data: { role: 'user', text: '后台进程先暂停吧', taskId: 's_task_pause' }
    });
    await repos.events.append({
      id: 's_ev_4',
      sessionId: sideId,
      sequence: 4,
      type: 'text',
      timestamp: t2,
      data: { role: 'assistant', text: '好的，后台进程已经暂停，断点保存在 checkpoint.json。' }
    });

    // 3. 侧边会话文字暂停后正常结束一轮，进入待验收督办（不破坏 lastStopReason=user_stopped 语义）
    await service.handleStatus({ sessionId: sideId, state: 'completed' });
    await service.flushNow();

    const pausedTask = service.getTask(task.id)!;
    expect(pausedTask.state).toBe('review');
    expect(pausedTask.lastStopReason).toBeUndefined();
    expect(pausedTask.stopCount).toBe(0);
    expect(isUserStopped(pausedTask)).toBe(false);
    expect(isUserTextPaused(pausedTask)).toBe(true);
    expect(pausedTask.userPausedAt).toBe(t2);
    expect(pausedTask.userPauseText).toBe('后台进程先暂停吧');
    expect(pausedTask.userPauseMarker).toBe('task:s_task_pause');

    // 验证待验收督办信号独立透传了侧边会话最新用户原话、暂停覆盖警告与助手回复摘要（单行兼容前端解析）
    const reviewDispatch = runtime.dispatch.mock.calls.at(-1)!;
    expect(reviewDispatch[0]).toBe(main.id);
    expect(reviewDispatch[5]).toBe('injected');
    const reviewFull = String(reviewDispatch[3]);
    expect(reviewFull).toContain('若看到侧边会话最新用户原话包含暂停/停止要求');
    expect(reviewFull).toContain('先用 agent-dock session show <侧边会话ID> 核对上下文');
    const reviewLine = reviewFull.split('\n').find(line => line.startsWith('- [review] '))!;
    expect(reviewLine).toBeTruthy();
    expect(reviewLine).toContain('侧边会话最新用户原话：后台进程先暂停吧');
    expect(reviewLine).toContain('禁止按旧指令自动续跑');
    expect(reviewLine).toContain('最后回复摘要：好的，后台进程已经暂停，断点保存在 checkpoint.json。');
    expect(reviewLine.endsWith(`（${task.id}）`)).toBe(true);

    // 验证快照与 CLI 展示均透出用户暂停状态
    const snapshot = await service.composePrompt(main, '现在怎么样');
    expect(snapshot).toContain('用户在侧边会话要求暂停');
    expect(formatTask(pausedTask as unknown as Record<string, unknown>)).toContain('后台进程先暂停吧');
    expect(formatTasks([pausedTask as unknown as Record<string, unknown>])).toContain('[用户已暂停]');

    // 4a. 主会话正在执行 injected 督办轮次时，即使续做文案里带「继续」（如「从断点继续跑」），也必须拦截！
    runtimeTasksBySession.set(main.id, [
      { id: 'm_task_1', sessionId: main.id, prompt: '帮我把后台任务从断点继续跑完', status: 'completed', createdAt: t1, updatedAt: t1 },
      { id: 'm_task_sup', sessionId: main.id, prompt: '📋 督办 · 1 个事项有变化', status: 'running', origin: 'injected', createdAt: t3, updatedAt: t3 }
    ]);
    const dispatchesBeforeBlocked = runtime.dispatch.mock.calls.length;

    await expect(
      service.appendTask(task.id, '从断点继续跑', 'queue', { from: main.id })
    ).rejects.toMatchObject({ code: 'TASK_USER_PAUSED', statusCode: 409 });

    // 4b. 即使 injected 轮次已结束，但主会话最新用户指令仍是早于暂停的旧指令 t1，依旧必须拦截过时续跑！
    runtimeTasksBySession.set(main.id, [
      { id: 'm_task_1', sessionId: main.id, prompt: '帮我把后台任务从断点继续跑完', status: 'completed', createdAt: t1, updatedAt: t1 },
      { id: 'm_task_sup', sessionId: main.id, prompt: '📋 督办 · 1 个事项有变化', status: 'completed', origin: 'injected', createdAt: t3, updatedAt: t3 }
    ]);
    await expect(
      service.appendTask(task.id, '从断点继续跑', 'queue', { from: main.id })
    ).rejects.toMatchObject({ code: 'TASK_USER_PAUSED', statusCode: 409 });

    // 4c. 返工、重开同名事项、非恢复追加、主会话 session send（assistant_reply）同样被拦截
    await expect(
      service.reviewTask(task.id, 'rework', [{ criterion: '给出最终完成或暂停证据', met: false }])
    ).rejects.toMatchObject({ code: 'TASK_USER_PAUSED', statusCode: 409 });
    await expect(
      service.startTask({ title: '后台批量抓取任务', doneWhen: ['完成'], agentId: 'claude' })
    ).rejects.toMatchObject({ code: 'TASK_USER_PAUSED', statusCode: 409 });
    await expect(
      service.appendTask(task.id, '顺便把日志路径整理一下', 'queue', { from: main.id })
    ).rejects.toMatchObject({ code: 'TASK_USER_PAUSED', statusCode: 409 });
    await expect(
      service.prepareAssistantSessionSend(sideId, '从断点继续跑', ASSISTANT_REPLY_ORIGIN)
    ).rejects.toMatchObject({ code: 'TASK_USER_PAUSED', statusCode: 409 });

    // 4d. 用户在主会话只问了一句进度（晚于暂停时间但不是恢复指令），仍不能放行自动续跑
    await repos.events.append({
      id: 'm_ev_status',
      sessionId: main.id,
      sequence: 2,
      type: 'text',
      timestamp: t35,
      data: { role: 'user', text: '现在进度怎么样了？', taskId: 'm_task_status' }
    });
    runtimeTasksBySession.set(main.id, [
      { id: 'm_task_status', sessionId: main.id, prompt: '现在进度怎么样了？', status: 'running', createdAt: t35, updatedAt: t35 }
    ]);
    await expect(
      service.appendTask(task.id, '从断点继续跑', 'queue', { from: main.id })
    ).rejects.toMatchObject({ code: 'TASK_USER_PAUSED', statusCode: 409 });

    // 以上全部被拦截，期间没有向侧边会话派发任何续跑
    expect(runtime.dispatch.mock.calls.length).toBe(dispatchesBeforeBlocked);

    // 标记为 needs_user 属于安全状态流转，不应被拦截，且保留暂停状态
    const needsUser = await service.reviewTask(task.id, 'needs_user', [], '等待用户确认是否恢复');
    expect(needsUser.state).toBe('needs_user');
    expect(isUserTextPaused(needsUser)).toBe(true);

    // 5. 用户随后在主会话明确要求恢复：放行续跑并清理暂停态、记录已恢复水位
    await repos.events.append({
      id: 'm_ev_resume',
      sessionId: main.id,
      sequence: 3,
      type: 'text',
      timestamp: t4,
      data: { role: 'user', text: '好了，现在从断点继续跑吧', taskId: 'm_task_resume' }
    });
    runtimeTasksBySession.set(main.id, [
      { id: 'm_task_resume', sessionId: main.id, prompt: '好了，现在从断点继续跑吧', status: 'running', createdAt: t4, updatedAt: t4 }
    ]);

    const resumed = await service.appendTask(task.id, '用户确认恢复，从断点继续跑', 'queue', { from: main.id });
    expect(resumed.state).toBe('running');
    expect(isUserTextPaused(resumed)).toBe(false);
    expect(resumed.userPausedAt).toBeUndefined();
    expect(resumed.userPauseResumedMarker).toBe('task:s_task_pause');
    expect(resumed.userPauseResumedAt).toBeTruthy();
    expect(runtime.dispatch.mock.calls.at(-1)![0]).toBe(sideId);
    expect(runtime.dispatch.mock.calls.at(-1)![5]).toBe(ASSISTANT_REPLY_ORIGIN);

    // 6. 恢复后的下一轮正常结束（由 assistant_reply 触发），不再重复报旧暂停，也不拦截后续普通续做
    await repos.events.append({
      id: 's_ev_5',
      sessionId: sideId,
      sequence: 5,
      type: 'text',
      timestamp: t5,
      data: { role: 'user', text: '用户确认恢复，从断点继续跑', origin: ASSISTANT_REPLY_ORIGIN, taskId: 's_task_resumed' }
    });
    await repos.events.append({
      id: 's_ev_6',
      sessionId: sideId,
      sequence: 6,
      type: 'text',
      timestamp: t5,
      data: { role: 'assistant', text: '已从第 42 批恢复并跑完，请问是否导出 CSV？' }
    });
    await service.handleStatus({ sessionId: sideId, state: 'completed' });
    await service.flushNow();

    const afterResumeReview = String(runtime.dispatch.mock.calls.at(-1)![3]);
    expect(afterResumeReview).not.toContain('后台进程先暂停吧');
    expect(afterResumeReview).not.toContain('禁止按旧指令自动续跑');
    expect(afterResumeReview).toContain('最后回复摘要：已从第 42 批恢复并跑完，请问是否导出 CSV？');

    // 后续不含「继续」字眼的普通续做可以正常执行
    const followUp = await service.appendTask(task.id, '帮我导出成 CSV 文件', 'queue', { from: main.id });
    expect(followUp.state).toBe('running');

    // 7. 若用户在侧边会话再次发出新的暂停指令，拦截机制应重新生效
    await repos.events.append({
      id: 's_ev_7',
      sessionId: sideId,
      sequence: 7,
      type: 'text',
      timestamp: t6,
      data: { role: 'user', text: '先停一下，别导出了', taskId: 's_task_pause_2' }
    });
    await expect(
      service.appendTask(task.id, '继续导出 CSV', 'queue', { from: main.id })
    ).rejects.toMatchObject({ code: 'TASK_USER_PAUSED', statusCode: 409 });
  });

  it('clears pause automatically when the user directly resumes in the side session, but preserves pause across passive follow-ups', async () => {
    const { repos, runtime, service } = createHarness();
    const main = await setupMain(repos, service);

    const t1 = '2026-12-11T09:00:00.000Z';
    const t2 = '2026-12-11T09:01:00.000Z';
    const t3 = '2026-12-11T09:02:00.000Z';
    const t4 = '2026-12-11T09:03:00.000Z';

    const task = await service.startTask({ title: '长耗时同步', doneWhen: ['同步完成'], agentId: 'claude' });
    const sideId = task.sessionId!;

    await repos.events.append({ id: 'e1', sessionId: sideId, sequence: 1, type: 'text', timestamp: t1, data: { role: 'user', text: buildTaskPrompt(task) } });
    await repos.events.append({ id: 'e2', sessionId: sideId, sequence: 2, type: 'text', timestamp: t2, data: { role: 'user', text: '先暂停后台任务' } });
    await repos.events.append({ id: 'e3', sessionId: sideId, sequence: 3, type: 'text', timestamp: t2, data: { role: 'assistant', text: '已暂停，停在第 10 批。' } });

    await service.handleStatus({ sessionId: sideId, state: 'completed' });
    await service.flushNow();
    expect(isUserTextPaused(service.getTask(task.id)!)).toBe(true);

    // 用户仅发了一句「好的，谢谢」（或问进度），仍应保持暂停态并在督办里同时透出最新原话与有效暂停原话
    await repos.events.append({ id: 'e4', sessionId: sideId, sequence: 4, type: 'text', timestamp: t3, data: { role: 'user', text: '现在断点保存好了吗？' } });
    await repos.events.append({ id: 'e5', sessionId: sideId, sequence: 5, type: 'text', timestamp: t3, data: { role: 'assistant', text: '已保存在 checkpoint.json。' } });
    await service.handleStatus({ sessionId: sideId, state: 'thinking' });
    await service.handleStatus({ sessionId: sideId, state: 'completed' });
    await service.flushNow();

    expect(isUserTextPaused(service.getTask(task.id)!)).toBe(true);
    const passiveReview = String(runtime.dispatch.mock.calls.at(-1)![3]);
    expect(passiveReview).toContain('侧边会话最新用户原话：现在断点保存好了吗？');
    expect(passiveReview).toContain('有效暂停原话：先暂停后台任务');
    await expect(
      service.appendTask(task.id, '从断点继续跑', 'queue', { from: main.id })
    ).rejects.toMatchObject({ code: 'TASK_USER_PAUSED', statusCode: 409 });

    // 用户直接在侧边会话里发「好了，继续跑吧」：自动解除暂停态
    await repos.events.append({ id: 'e6', sessionId: sideId, sequence: 6, type: 'text', timestamp: t4, data: { role: 'user', text: '好了，继续跑吧' } });
    await repos.events.append({ id: 'e7', sessionId: sideId, sequence: 7, type: 'text', timestamp: t4, data: { role: 'assistant', text: '已恢复并继续执行。' } });
    await service.handleStatus({ sessionId: sideId, state: 'thinking' });
    expect(isUserTextPaused(service.getTask(task.id)!)).toBe(false);

    await service.handleStatus({ sessionId: sideId, state: 'completed' });
    await service.flushNow();
    const resumedReview = String(runtime.dispatch.mock.calls.at(-1)![3]);
    expect(resumedReview).toContain('侧边会话最新用户原话：好了，继续跑吧');
    expect(resumedReview).not.toContain('禁止按旧指令自动续跑');

    const ok = await service.appendTask(task.id, '补跑一下校验脚本', 'queue', { from: main.id });
    expect(ok.state).toBe('running');
  });

  it('catches queued direct user pause before events are emitted, mid-turn steered pause, scan(), and reportTask()', async () => {
    const { repos, runtime, service } = createHarness();
    const main = await setupMain(repos, service);

    const t1 = '2026-12-11T10:00:00.000Z';
    const t2 = '2026-12-11T10:01:00.000Z';
    const task = await service.startTask({ title: '模型微调任务', doneWhen: ['产出 checkpoint'], agentId: 'claude' });
    const sideId = task.sessionId!;

    // 1. 竞态：用户在侧边会话刚发了暂停消息，还在 queued 状态、尚未写入 events
    await repos.tasks.save({
      id: 'side_queued_pause',
      sessionId: sideId,
      prompt: '后台进程先暂停吧',
      status: 'queued',
      createdAt: t2,
      updatedAt: t2
    });
    await expect(
      service.appendTask(task.id, '从断点继续跑', 'queue', { from: main.id })
    ).rejects.toMatchObject({ code: 'TASK_USER_PAUSED', statusCode: 409 });

    // 2. 侧边会话若用 task report 汇报，同样同步暂停态并透出暂停警示
    await service.reportTask(sideId, 'done', '已按用户要求暂停训练');
    await service.flushNow();
    const reportSignal = String(runtime.dispatch.mock.calls.at(-1)![3]);
    expect(reportSignal).toContain('侧边会话最新用户原话：后台进程先暂停吧');
    expect(reportSignal).toContain('禁止按旧指令自动续跑');

    // 3. scan() 路径与 mid-turn steer 场景
    await repos.tasks.save({
      id: 'side_queued_pause',
      sessionId: sideId,
      prompt: '后台进程先暂停吧',
      status: 'cancelled',
      createdAt: t2,
      updatedAt: t2
    });
    await repos.events.append({ id: 'st1', sessionId: sideId, sequence: 1, type: 'text', timestamp: t1, data: { role: 'user', text: buildTaskPrompt(task) } });
    await repos.events.append({ id: 'st2', sessionId: sideId, sequence: 2, type: 'text', timestamp: t2, data: { role: 'user', text: '先停一下，别跑了', steered: true, steeredTaskId: 'steer_pause_1' } });
    await repos.events.append({ id: 'st3', sessionId: sideId, sequence: 3, type: 'text', timestamp: t2, data: { role: 'assistant', text: '收到，已停止训练脚本。' } });

    const task2 = await service.startTask({ title: '另一项训练任务', doneWhen: ['产出日志'], agentId: 'claude' });
    await repos.sessions.save({
      id: task2.sessionId!,
      agentId: 'claude',
      state: 'idle',
      cwd: '/tmp',
      runId: 'run_side',
      createdAt: t1,
      updatedAt: t2
    });
    await service.scan();
    await service.flushNow();
    const scanSignal = String(runtime.dispatch.mock.calls.at(-1)![3]);
    expect(scanSignal).toContain('侧边会话最新用户原话：先停一下，别跑了');
    expect(scanSignal).toContain('最后回复摘要：收到，已停止训练脚本。');
  });

  it('does not falsely flag tasks whose initial prompt mentions pause words or non-pause direct user messages', async () => {
    const { repos, runtime, service } = createHarness();
    const main = await setupMain(repos, service);

    const task = await service.startTask({
      title: '修复任务暂停后无法恢复的 bug',
      notes: '复现路径：用户输入「先暂停后台任务」',
      doneWhen: ['单测通过'],
      agentId: 'claude'
    });
    const sideId = task.sessionId!;

    await repos.events.append({
      id: 'np1',
      sessionId: sideId,
      sequence: 1,
      type: 'text',
      timestamp: now(),
      data: { role: 'user', text: buildTaskPrompt(task) }
    });
    await repos.events.append({
      id: 'np2',
      sessionId: sideId,
      sequence: 2,
      type: 'text',
      timestamp: now(),
      data: { role: 'assistant', text: '已定位根因并修复，单测全部通过。' }
    });

    await service.handleStatus({ sessionId: sideId, state: 'completed' });
    await service.flushNow();

    expect(isUserTextPaused(service.getTask(task.id)!)).toBe(false);
    const reviewFull = String(runtime.dispatch.mock.calls.at(-1)![3]);
    const reviewLine = reviewFull.split('\n').find(line => line.startsWith('- [review] '))!;
    expect(reviewLine).toBeTruthy();
    expect(reviewLine).not.toContain('检测到用户在侧边会话要求暂停');
    expect(reviewLine).not.toContain('侧边会话最新用户原话');

    // 用户直接发一条非暂停指令（如修改样式）：督办应透出最新用户原话，但不误判为暂停，也不拦截续做
    await repos.events.append({
      id: 'np3',
      sessionId: sideId,
      sequence: 3,
      type: 'text',
      timestamp: now(),
      data: { role: 'user', text: '把暂停按钮颜色改成蓝色' }
    });
    await repos.events.append({
      id: 'np4',
      sessionId: sideId,
      sequence: 4,
      type: 'text',
      timestamp: now(),
      data: { role: 'assistant', text: '已把暂停按钮改成蓝色。' }
    });
    await service.handleStatus({ sessionId: sideId, state: 'thinking' });
    await service.handleStatus({ sessionId: sideId, state: 'completed' });
    await service.flushNow();

    expect(isUserTextPaused(service.getTask(task.id)!)).toBe(false);
    const nonPauseReview = String(runtime.dispatch.mock.calls.at(-1)![3]);
    expect(nonPauseReview).toContain('侧边会话最新用户原话：把暂停按钮颜色改成蓝色');
    expect(nonPauseReview).not.toContain('检测到用户在侧边会话要求暂停');

    const appended = await service.appendTask(task.id, '顺便补一下截图证据', 'queue', { from: main.id });
    expect(appended.state).toBe('running');
  });

  it('enforces pause guard over HTTP routes (/api/assistant/tasks/:id/append and /api/sessions/:id/send) without blocking direct human sends', async () => {
    const { repos, runtime, service, runtimeTasksBySession } = createHarness();
    const main = await setupMain(repos, service);

    const t1 = '2026-12-11T11:00:00.000Z';
    const t2 = '2026-12-11T11:01:00.000Z';
    const t3 = '2026-12-11T11:02:00.000Z';

    await repos.events.append({ id: 'hm1', sessionId: main.id, sequence: 1, type: 'text', timestamp: t1, data: { role: 'user', text: '从断点继续跑后台任务' } });
    const task = await service.startTask({ title: 'HTTP 路由拦截验证', doneWhen: ['完成'], agentId: 'claude' });
    const sideId = task.sessionId!;

    await repos.events.append({ id: 'hs1', sessionId: sideId, sequence: 1, type: 'text', timestamp: t2, data: { role: 'user', text: '后台进程先暂停吧' } });
    await repos.events.append({ id: 'hs2', sessionId: sideId, sequence: 2, type: 'text', timestamp: t2, data: { role: 'assistant', text: '好的，已暂停。' } });
    await service.handleStatus({ sessionId: sideId, state: 'completed' });

    const app = await buildApp(runtime as never, { assistant: service });
    try {
      // 1. 主会话通过 /api/assistant/tasks/:id/append 发过时续跑 -> 409 TASK_USER_PAUSED
      const staleAppend = await app.inject({
        method: 'POST',
        url: `/api/assistant/tasks/${task.id}/append`,
        payload: { text: '从断点继续跑', mode: 'queue', from: main.id }
      });
      expect(staleAppend.statusCode).toBe(409);
      expect(staleAppend.json().error.code).toBe('TASK_USER_PAUSED');

      // 2. 主会话通过 /api/sessions/:id/send（origin=assistant_reply）绕过 -> 同样 409 TASK_USER_PAUSED
      const staleSend = await app.inject({
        method: 'POST',
        url: `/api/sessions/${sideId}/send`,
        payload: { prompt: '从断点继续跑', mode: 'queue', origin: ASSISTANT_REPLY_ORIGIN }
      });
      expect(staleSend.statusCode).toBe(409);
      expect(staleSend.json().error.code).toBe('TASK_USER_PAUSED');

      // 3. 人类用户直接在网页端发消息（无 origin）-> 202 Accepted，绝不拦截
      const humanSend = await app.inject({
        method: 'POST',
        url: `/api/sessions/${sideId}/send`,
        payload: { prompt: '现在断点保存在哪？', mode: 'queue' }
      });
      expect(humanSend.statusCode).toBe(202);

      // 4. 用户在主会话明确要求恢复后，/api/assistant/tasks/:id/append 返回 200 并解除暂停
      await repos.events.append({ id: 'hm2', sessionId: main.id, sequence: 2, type: 'text', timestamp: t3, data: { role: 'user', text: '可以继续跑了，从断点恢复' } });
      runtimeTasksBySession.set(main.id, [
        { id: 'hm_t2', sessionId: main.id, prompt: '可以继续跑了，从断点恢复', status: 'running', createdAt: t3, updatedAt: t3 }
      ]);
      const resumed = await app.inject({
        method: 'POST',
        url: `/api/assistant/tasks/${task.id}/append`,
        payload: { text: '用户确认恢复，从断点继续跑', mode: 'queue', from: main.id }
      });
      expect(resumed.statusCode).toBe(200);
      expect(resumed.json().task.state).toBe('running');
      expect(resumed.json().task.userPausedAt).toBeUndefined();
    } finally {
      await app.close();
    }
  });

  it('preserves existing lastStopReason=user_stopped semantics and guides main prompt accurately', async () => {
    const { repos, service, runtimeTasksBySession } = createHarness();
    const main = await setupMain(repos, service);

    const task = await service.startTask({ title: '硬停止语义兼容', doneWhen: ['完成'], agentId: 'claude' });
    await service.handleStatus({ sessionId: task.sessionId!, state: 'interrupted', interruptIntent: 'user' });
    await service.flushNow();

    const stopped = service.getTask(task.id)!;
    expect(stopped).toMatchObject({ state: 'needs_user', lastStopReason: 'user_stopped', stopCount: 1 });
    expect(isUserStopped(stopped)).toBe(true);
    expect(isUserTextPaused(stopped)).toBe(false);

    // 督办系统轮次内即使带「继续」也不能擅自重启 user_stopped 事项
    runtimeTasksBySession.set(main.id, [
      { id: 'sup_1', sessionId: main.id, prompt: '⏸ 用户已停止', status: 'running', origin: 'injected', createdAt: now(), updatedAt: now() }
    ]);
    await expect(
      service.appendTask(task.id, '从断点继续跑', 'queue', { from: main.id })
    ).rejects.toMatchObject({ code: 'TASK_USER_STOPPED', statusCode: 409 });

    // 退出督办轮次后，用户明确说继续可正常恢复
    runtimeTasksBySession.set(main.id, []);
    const resumed = await service.appendTask(task.id, '用户明确说继续，接着做');
    expect(resumed.state).toBe('running');
    expect(resumed.resumedStopCount).toBe(1);
    expect(isUserStopped(resumed)).toBe(false);

    // 主会话系统提示词与 append 提示词均包含侧边会话文字暂停优先规则
    const mainPrompt = buildMainSystemPrompt();
    expect(mainPrompt).toContain('用户在侧边会话里直接发文字要求暂停/停止');
    expect(mainPrompt).toContain('侧边会话最新用户原话');
    expect(buildSuperagentDirective('继续那个事项')).toContain('userPausedAt');

    // 独立注册 assistant routes 也兼容透传 from
    const miniApp = Fastify();
    registerAssistantRoutes(miniApp, service);
    await miniApp.close();
  });

  it('persists user pause and resume watermarks across service restart and blocks answerTaskInteraction while paused', async () => {
    const dir = tempDir();
    const databaseUrl = join(dir, 'persist.db');
    const first = createHarness({ databaseUrl });
    const main = await setupMain(first.repos, first.service);

    const t1 = '2026-12-11T12:00:00.000Z';
    const t2 = '2026-12-11T12:01:00.000Z';
    const t3 = '2026-12-11T12:02:00.000Z';

    await first.repos.events.append({ id: 'pm1', sessionId: main.id, sequence: 1, type: 'text', timestamp: t1, data: { role: 'user', text: '继续跑任务' } });
    const task = await first.service.startTask({ title: '重启持久化校验', doneWhen: ['完成'], agentId: 'claude' });
    const sideId = task.sessionId!;

    await first.repos.events.append({ id: 'ps1', sessionId: sideId, sequence: 1, type: 'text', timestamp: t2, data: { role: 'user', text: '先暂停后台任务' } });
    await first.repos.events.append({
      id: 'ps2',
      sessionId: sideId,
      sequence: 2,
      type: 'text',
      timestamp: t2,
      data: {
        role: 'assistant',
        text: `已暂停，需要确认：\n\n<agentdock-confirm-action id="cfm_pause" title="确认后续操作" risk="low"><summary>是否保持暂停</summary></agentdock-confirm-action>`
      }
    });
    await first.service.handleStatus({ sessionId: sideId, state: 'completed' });
    await first.service.close();

    // 使用同一个 assistant SQLite 文件重建 AssistantService（不注入旧 events，验证持久化兜底）
    const second = createHarness({ databaseUrl });
    await setupMain(second.repos, second.service);

    const reloaded = second.service.getTask(task.id)!;
    expect(reloaded).toMatchObject({
      state: 'review',
      userPausedAt: t2,
      userPauseText: '先暂停后台任务',
      userPauseMarker: 'event:ps1'
    });
    expect(isUserTextPaused(reloaded)).toBe(true);

    // 暂停态下不能自动代答侧边交互卡重启任务
    await expect(
      second.service.answerTaskInteraction(task.id, { decision: 'confirm', widgetId: 'cfm_pause' })
    ).rejects.toMatchObject({ code: 'TASK_USER_PAUSED', statusCode: 409 });

    // 主会话收到晚于暂停时间的明确恢复指令后放行，且恢复水位被持久化
    await second.repos.events.append({ id: 'pm2', sessionId: main.id, sequence: 2, type: 'text', timestamp: t3, data: { role: 'user', text: '可以继续跑了' } });
    second.runtimeTasksBySession.set(main.id, [
      { id: 'pm_t2', sessionId: main.id, prompt: '可以继续跑了', status: 'running', createdAt: t3, updatedAt: t3 }
    ]);
    const resumed = await second.service.appendTask(task.id, '用户确认继续，恢复执行', 'queue', { from: main.id });
    expect(resumed.state).toBe('running');
    expect(resumed.userPausedAt).toBeUndefined();
    expect(resumed.userPauseResumedMarker).toBe('event:ps1');
  });

  it('injects concise live <agentdock-paused-tasks> scheduling rules only while paused tasks exist', async () => {
    const { repos, service } = createHarness();
    const main = await setupMain(repos, service);

    // 1. 零暂停事项时零注入（不浪费任何 token）
    expect(buildPausedTasksDirective([])).toBe('');
    const idlePrompt = await service.composePrompt(main, '现在任务状态怎么样？');
    expect(idlePrompt).not.toContain('<agentdock-paused-tasks>');

    // 2. 启动侧边任务并由用户在侧边会话文字暂停
    const task = await service.startTask({ title: '后台数据同步任务', doneWhen: ['同步完成'], agentId: 'claude' });
    const sideId = task.sessionId!;
    const tPause = '2026-12-11T12:10:00.000Z';
    await repos.events.append({
      id: 'lp_1',
      sessionId: sideId,
      sequence: 1,
      type: 'text',
      timestamp: tPause,
      data: { role: 'user', text: '后台进程先暂停吧', taskId: 'side_pause_live' }
    });
    await service.handleStatus({ sessionId: sideId, state: 'completed' });

    // 3. 下一轮用户消息（包括普通状态查询与续做请求）自动附带极简 3 条规则与暂停事项清单
    const statusPrompt = await service.composePrompt(main, '现在进度怎么样了？');
    expect(statusPrompt).toContain('<agentdock-paused-tasks>');
    expect(statusPrompt).toContain(task.id);
    expect(statusPrompt).toContain('后台进程先暂停吧');
    expect(statusPrompt).toContain('409 TASK_USER_PAUSED');
    expect(statusPrompt).toContain('你无需追踪时间戳，只需守住 3 条简单规则');

    // 4. 系统轮次（injected / maintenance / handoff）不重复注入 <agentdock-paused-tasks>
    const injectedPrompt = await service.composePrompt(main, '以下是 daemon 汇总的督办信号。', 'injected');
    expect(injectedPrompt).not.toContain('<agentdock-paused-tasks>');

    // 5. 系统提示词与 append 指令均给出清晰的 409 TASK_USER_PAUSED 处理指引
    const sysPrompt = buildMainSystemPrompt();
    expect(sysPrompt).toContain('TASK_USER_PAUSED');
    expect(sysPrompt).toContain('只需守住下面 3 条简单规则');
    expect(buildSuperagentDirective('继续那个事项')).toContain('TASK_USER_PAUSED');

    // 6. 恢复后下一轮立即归零（不再注入 <agentdock-paused-tasks>）
    const tResume = '2026-12-11T12:12:00.000Z';
    await repos.events.append({
      id: 'lp_m1',
      sessionId: main.id,
      sequence: 1,
      type: 'text',
      timestamp: tResume,
      data: { role: 'user', text: '现在继续跑后台同步任务吧' }
    });
    await service.appendTask(task.id, '用户确认继续，恢复执行', 'queue', { from: main.id });
    const afterResumePrompt = await service.composePrompt(main, '好的收到');
    expect(afterResumePrompt).not.toContain('<agentdock-paused-tasks>');
  });
});
