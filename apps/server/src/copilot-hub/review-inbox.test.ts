import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRepositories } from '@agent-dock/agent-dock-storage';
import {
  createDeclarativeOutputPlugin,
  createDefaultOutputPluginRegistry,
  GLOBAL_DECISION_INBOX_SESSION_ID,
  STEWARD_SESSION_SOURCE,
  type TaskRecord
} from '@agent-dock/agent-dock-shared';
import type { AssistantTask } from '../assistant/types.js';
import { OutputPluginService } from '../output-plugins/index.js';
import {
  classifyReviewConclusion,
  CopilotHubService,
  CopilotHubStore,
  DecisionInboxService,
  isReviewCandidateSession,
  registerCopilotHubRoutes,
  weightedInfoLength,
  type StewardSessionRecord
} from './index.js';

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

let seq = 0;
function makeTask(
  sessionId: string,
  finalText: string,
  extra: Partial<TaskRecord> = {}
): TaskRecord {
  seq += 1;
  const at = extra.updatedAt ?? extra.createdAt ?? new Date(Date.UTC(2026, 11, 20, 10, seq)).toISOString();
  return {
    id: extra.id ?? `task_rev_${seq}`,
    sessionId,
    prompt: extra.prompt ?? `请分析第 ${seq} 项问题`,
    status: extra.status ?? 'completed',
    finalText,
    ...(extra.origin ? { origin: extra.origin } : {}),
    createdAt: extra.createdAt ?? at,
    updatedAt: at
  };
}

function makeSession(id: string, extra: Partial<StewardSessionRecord> = {}): StewardSessionRecord {
  return {
    id,
    agentId: 'codex',
    state: 'completed',
    cwd: '/tmp/project',
    runId: `run_${id}`,
    title: extra.title ?? `会话 ${id}`,
    createdAt: '2026-12-20T09:00:00.000Z',
    updatedAt: extra.updatedAt ?? '2026-12-20T10:00:00.000Z',
    ...(extra.lastMessageAt ? { lastMessageAt: extra.lastMessageAt } : {}),
    ...(extra.archivedAt ? { archivedAt: extra.archivedAt } : {}),
    ...(extra.source ? { source: extra.source } : {}),
    ...(extra.nodeId ? { nodeId: extra.nodeId } : {})
  };
}

describe('收件箱「待查看结论」双轨混合分类器 (Issue #176)', () => {
  const infoPlugin = createDeclarativeOutputPlugin({
    id: 'local:release-summary',
    name: '发版摘要卡',
    description: '非交互发版摘要',
    icon: 'file-text',
    tagName: 'agentdock-release-summary',
    version: '1.0.0',
    defaultEnabled: true,
    kind: 'info-card'
  });
  const actionPlugin = createDeclarativeOutputPlugin({
    id: 'local:deploy-gate',
    name: '发布审批卡',
    description: '交互式发布审批',
    icon: 'shield-check',
    tagName: 'agentdock-deploy-gate',
    version: '1.0.0',
    defaultEnabled: true,
    kind: 'action-card'
  });
  const registry = createDefaultOutputPluginRegistry();
  registry.register(infoPlugin);
  registry.register(actionPlugin);

  it('轨道 1：显式富文本排版块、GenUI、非交互 info-card 与侧边任务 review 交付直通收录', () => {
    const richTask = makeTask('ses_a', [
      '## 压测回归指标对比',
      '',
      '已完成 100 轮长会话压测：',
      '```metrics',
      '首屏加载: 42ms | -38%',
      '内存占用: 68MB | -15%',
      '```'
    ].join('\n'));
    const rich = classifyReviewConclusion({ task: richTask, registry, isLatestCompletedTurn: true });
    expect(rich).toMatchObject({ signal: 'rich_blocks', title: '压测回归指标对比' });
    expect(rich!.excerpt).toContain('100 轮长会话压测');

    const genUiTask = makeTask('ses_a', [
      '### 区域流量分布看板',
      '```openui',
      'Card { title: "SG Region" }',
      '```'
    ].join('\n'));
    const genUi = classifyReviewConclusion({ task: genUiTask, registry, isLatestCompletedTurn: false });
    expect(genUi).toMatchObject({ signal: 'gen_ui', title: '区域流量分布看板' });

    const infoTask = makeTask('ses_a', [
      '本次已核验通过。',
      '<agentdock-release-summary id="rel_1" title="v0.4.46 预检结论">',
      '<summary>全部 11 个包构建和单测通过，无阻塞问题。</summary>',
      '</agentdock-release-summary>'
    ].join('\n'));
    const info = classifyReviewConclusion({ task: infoTask, registry, isLatestCompletedTurn: false });
    expect(info).toMatchObject({
      signal: 'info_card',
      title: 'v0.4.46 预检结论',
      excerpt: '全部 11 个包构建和单测通过，无阻塞问题。'
    });

    const sideTask: Pick<AssistantTask, 'id' | 'title' | 'stageTitle' | 'state'> = {
      id: 'atask_1',
      title: '排查 Redis 连接池抖动',
      state: 'review'
    };
    const deliveryTask = makeTask('ses_side', '已完成排查，根因是空闲超时阈值小于网关心跳周期，现已提交修复并通过压测。');
    const delivery = classifyReviewConclusion({
      task: deliveryTask,
      registry,
      assistantTask: sideTask,
      isLatestCompletedTurn: true
    });
    expect(delivery).toMatchObject({
      signal: 'task_delivery',
      title: '排查 Redis 连接池抖动'
    });
  });

  it('轨道 2：0-Token 自动兜底收录结构化报告与长篇分析，严格过滤交互卡、短闲聊、反问与维护轮', () => {
    const structured = makeTask('ses_b', [
      '## SSE 背压丢帧根因报告',
      '',
      '- **现象**：高频输出时偶发前端跳段。',
      '- **根因**：批处理队列上限未对 replay 窗口单独隔离。',
      '- **建议**：拆分 live/replay 两个缓冲队列并补充单测覆盖。'
    ].join('\n'));
    expect(classifyReviewConclusion({ task: structured, registry, isLatestCompletedTurn: true }))
      .toMatchObject({ signal: 'structured_report', title: 'SSE 背压丢帧根因报告' });

    const longEnglish = makeTask(
      'ses_b',
      'After profiling the full SQLite query path across forty concurrent sessions, we confirmed that the latency spike originates from repeated full-table JSON parsing during turn preview hydration rather than disk contention. Introducing a memoized per-session index eliminates 94% of redundant reads and brings p95 response time below 18ms under heavy replay traffic without any schema breaking change or migration downtime.'
    );
    expect(weightedInfoLength(longEnglish.finalText!)).toBeGreaterThanOrEqual(350);
    expect(classifyReviewConclusion({ task: longEnglish, registry, isLatestCompletedTurn: true }))
      .toMatchObject({ signal: 'long_conclusion' });

    // 交互拍板卡（ask / confirm / action-card）严禁重复进待查看
    const askTask = makeTask('ses_b', [
      '## 请选择数据库方案',
      '- 选项 A：SQLite WAL 轻量化零部署',
      '- 选项 B：PostgreSQL 支持多实例水平扩展',
      '- 选项 C：混合冷热分层',
      '',
      '<agentdock-ask-user-question id="q1" title="数据库选型"><question id="db"><prompt>选哪个？</prompt><option value="sqlite">SQLite</option></question></agentdock-ask-user-question>'
    ].join('\n'));
    expect(classifyReviewConclusion({ task: askTask, registry, isLatestCompletedTurn: true })).toBeNull();

    const confirmTask = makeTask('ses_b', '已准备好发版。\n<agentdock-confirm-action id="c1" title="发布"><summary>执行发版</summary></agentdock-confirm-action>');
    expect(classifyReviewConclusion({ task: confirmTask, registry, isLatestCompletedTurn: true })).toBeNull();

    const actionCardTask = makeTask('ses_b', '请审批：\n<agentdock-deploy-gate id="d1" title="审批"><action value="ok">同意</action></agentdock-deploy-gate>');
    expect(classifyReviewConclusion({ task: actionCardTask, registry, isLatestCompletedTurn: true })).toBeNull();

    // 短回复、纯确认、反问、系统维护轮、未完成轮均过滤
    expect(classifyReviewConclusion({ task: makeTask('ses_b', '好的，收到！'), registry, isLatestCompletedTurn: true })).toBeNull();
    expect(classifyReviewConclusion({ task: makeTask('ses_b', '明白了，接下来你要先看哪一个文件？'), registry, isLatestCompletedTurn: true })).toBeNull();
    expect(classifyReviewConclusion({ task: makeTask('ses_b', structured.finalText!, { origin: 'maintenance' }), registry, isLatestCompletedTurn: true })).toBeNull();
    expect(classifyReviewConclusion({ task: makeTask('ses_b', structured.finalText!, { origin: 'handoff' }), registry, isLatestCompletedTurn: true })).toBeNull();
    expect(classifyReviewConclusion({ task: makeTask('ses_b', structured.finalText!, { status: 'running' }), registry, isLatestCompletedTurn: true })).toBeNull();
  });

  it('会话候选过滤排除归档、管家、远端节点与内部替身会话', () => {
    expect(isReviewCandidateSession({ id: 'ses_normal' })).toBe(true);
    expect(isReviewCandidateSession({ id: 'ses_arch', archivedAt: '2026-12-20T00:00:00.000Z' })).toBe(false);
    expect(isReviewCandidateSession({ id: 'ses_steward', source: STEWARD_SESSION_SOURCE })).toBe(false);
    expect(isReviewCandidateSession({ id: 'ses_remote', nodeId: 'node_sg' })).toBe(false);
    expect(isReviewCandidateSession({ id: 'ses_avatar', source: 'lark-avatar:bot1' })).toBe(false);
  });
});

describe('DecisionInboxService & HTTP 路由：跨会话聚合、显式查收、恢复与零读放大 (Issue #176)', () => {
  it('跨活跃会话聚合待查看结论，支持 opened 不移除、显式已查收、恢复、会话级令牌隔离与 GET 零写入', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agentdock-review-inbox-'));
    const repos = createRepositories(join(dir, 'dock.db'));
    const tasksBySession = new Map<string, TaskRecord[]>([
      ['ses_main', [
        makeTask('ses_main', '好的，先这样。', { id: 't_main_1', updatedAt: '2026-12-20T10:01:00.000Z' }),
        makeTask('ses_main', [
          '## 架构调研结论',
          '- 收件箱复用双分段布局降低认知成本',
          '- 采用双轨混合防噪规则保障高信噪比',
          '- 紧迫度分层避免稀释待拍板注意力'
        ].join('\n'), { id: 't_main_2', updatedAt: '2026-12-20T10:05:00.000Z' })
      ]],
      ['ses_worker', [
        makeTask('ses_worker', '已完成性能优化验证，核心列表渲染耗时由 140ms 降至 19ms，所有单测全绿。', {
          id: 't_worker_1',
          updatedAt: '2026-12-20T10:08:00.000Z'
        })
      ]],
      ['ses_archived', [
        makeTask('ses_archived', '## 归档会话结论\n- 不应进入收件箱\n- 第二条说明\n- 第三条说明\n补充更多内容确保超过阈值。', {
          id: 't_arch_1',
          updatedAt: '2026-12-20T10:09:00.000Z'
        })
      ]],
      ['ses_steward', [
        makeTask('ses_steward', '## 管家内部输出\n- 严禁泄露到待查看\n- 仅内部推理\n- 补充长度确保验证过滤器有效。', {
          id: 't_steward_1',
          updatedAt: '2026-12-20T10:10:00.000Z'
        })
      ]]
    ]);

    const sessions: StewardSessionRecord[] = [
      makeSession('ses_main', { title: '主会话小猫', lastMessageAt: '2026-12-20T10:05:00.000Z' }),
      makeSession('ses_worker', { title: '性能优化排查', lastMessageAt: '2026-12-20T10:08:00.000Z' }),
      makeSession('ses_archived', { title: '已归档会话', archivedAt: '2026-12-20T10:09:30.000Z' }),
      makeSession('ses_steward', { title: '看板管家', source: STEWARD_SESSION_SOURCE })
    ];

    const assistantTasks: AssistantTask[] = [{
      id: 'atask_perf',
      title: '列表渲染性能优化',
      notes: '',
      doneWhen: [],
      state: 'review',
      round: 1,
      sessionId: 'ses_worker',
      plan: false,
      createdAt: '2026-12-20T10:00:00.000Z',
      updatedAt: '2026-12-20T10:08:00.000Z'
    }];

    const runtime = {
      getSession: vi.fn(async () => undefined),
      getTasks: vi.fn(async (sid: string) => tasksBySession.get(sid) ?? []),
      dispatch: vi.fn()
    };
    const outputPlugins = new OutputPluginService({
      config: repos.config,
      channelMappings: repos.channelMappings,
      runtime,
      disableLocalPlugins: true
    });

    const hub = new CopilotHubService({
      databaseUrl: ':memory:',
      outputPlugins,
      listSessionTasks: async sid => tasksBySession.get(sid) ?? [],
      listAssistantTasks: () => assistantTasks,
      listLocalSessions: () => sessions,
      mainSessionId: () => 'ses_main'
    });
    const app = Fastify();
    registerCopilotHubRoutes(app, hub);
    cleanups.push(() => {
      void app.close();
      hub.stop();
      repos.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const writeOpenedSpy = vi.spyOn(hub.store, 'markInboxReviewOpened');
    const writeAckSpy = vi.spyOn(hub.store, 'markInboxReviewsReviewed');

    // 1. 跨会话聚合：包含 ses_worker (task_delivery) 与 ses_main (structured_report)，排除归档与管家
    const snap1 = await hub.inbox.snapshot('ses_main');
    expect(snap1.reviewItems?.map(i => `${i.sessionId}:${i.taskId}:${i.signal}`)).toEqual([
      'ses_worker:t_worker_1:task_delivery',
      'ses_main:t_main_2:structured_report'
    ]);
    expect(snap1.reviewItems?.[0]).toMatchObject({
      sessionTitle: '性能优化排查',
      turnId: 'turn-t_worker_1',
      turnIndex: 1,
      state: 'pending'
    });
    expect(snap1.reviewItems?.[1]).toMatchObject({
      sessionTitle: '主会话小猫',
      turnId: 'turn-t_main_2',
      turnIndex: 2,
      state: 'pending'
    });
    expect(snap1.recentlyReviewed).toEqual([]);
    // 只读 snapshot 绝不对 hub_inbox_reviews 产生任何写放大
    expect(writeOpenedSpy).not.toHaveBeenCalled();
    expect(writeAckSpy).not.toHaveBeenCalled();

    // 2. 会话级分享隔离（includeCrossSessionReviews: false）仅返回当前会话结论
    const scopedSnap = await hub.inbox.snapshot('ses_main', { includeCrossSessionReviews: false });
    expect(scopedSnap.reviewItems?.map(i => i.sessionId)).toEqual(['ses_main']);

    // 3. 全局路由 GET /api/copilot-hub/decision-inbox 同样能聚合全部待查看结论
    const globalRes = await app.inject({ method: 'GET', url: '/api/copilot-hub/decision-inbox' });
    expect(globalRes.statusCode).toBe(200);
    const globalBody = globalRes.json() as { sessionId: string; reviewItems: Array<{ taskId: string }> };
    expect(globalBody.sessionId).toBe(GLOBAL_DECISION_INBOX_SESSION_ID);
    expect(globalBody.reviewItems.map(i => i.taskId)).toEqual(['t_worker_1', 't_main_2']);

    // 4. 点击直达轮次 -> 标为 opened 但绝不从待查看列表移除
    const openRes = await app.inject({
      method: 'POST',
      url: '/api/copilot-hub/decision-inbox/reviews/open',
      payload: { sessionId: 'ses_worker', taskId: 't_worker_1' }
    });
    expect(openRes.statusCode).toBe(200);
    const afterOpen = await hub.inbox.snapshot('ses_main');
    expect(afterOpen.reviewItems).toHaveLength(2);
    expect(afterOpen.reviewItems?.[0]).toMatchObject({ taskId: 't_worker_1', state: 'opened' });
    expect(afterOpen.reviewItems?.[0]?.openedAt).toBeTruthy();

    // 5. 显式标为已查收 -> 移入 recentlyReviewed，刷新后持久化生效
    const ackRes = await app.inject({
      method: 'POST',
      url: '/api/copilot-hub/decision-inbox/reviews/ack',
      payload: { items: [{ sessionId: 'ses_worker', taskId: 't_worker_1' }] }
    });
    expect(ackRes.statusCode).toBe(200);
    expect(ackRes.json()).toEqual({ reviewedCount: 1 });

    const afterAck = await hub.inbox.snapshot('ses_main');
    expect(afterAck.reviewItems?.map(i => i.taskId)).toEqual(['t_main_2']);
    expect(afterAck.recentlyReviewed?.map(i => i.taskId)).toEqual(['t_worker_1']);
    expect(afterAck.recentlyReviewed?.[0]?.state).toBe('reviewed');

    // 6. 撤销/恢复已查收 -> 回到 reviewItems，且保留原先的 opened 态
    const restoreRes = await app.inject({
      method: 'POST',
      url: '/api/copilot-hub/decision-inbox/reviews/restore',
      payload: { items: [{ sessionId: 'ses_worker', taskId: 't_worker_1' }] }
    });
    expect(restoreRes.statusCode).toBe(200);
    expect(restoreRes.json()).toEqual({ restoredCount: 1 });

    const afterRestore = await hub.inbox.snapshot('ses_main');
    expect(afterRestore.reviewItems?.map(i => i.taskId)).toEqual(['t_worker_1', 't_main_2']);
    expect(afterRestore.reviewItems?.[0]?.state).toBe('opened');
    expect(afterRestore.recentlyReviewed).toEqual([]);

    // 7. 批量全部已查收
    const ackAllRes = await app.inject({
      method: 'POST',
      url: '/api/copilot-hub/decision-inbox/reviews/ack',
      payload: {
        items: [
          { sessionId: 'ses_worker', taskId: 't_worker_1' },
          { sessionId: 'ses_main', taskId: 't_main_2' }
        ]
      }
    });
    expect(ackAllRes.statusCode).toBe(200);
    expect(ackAllRes.json()).toEqual({ reviewedCount: 2 });
    const afterAll = await hub.inbox.snapshot('ses_main');
    expect(afterAll.reviewItems).toEqual([]);
    expect(afterAll.recentlyReviewed).toHaveLength(2);
  });

  it('轻量单元测试场景下仅传 listTasks 也能自动扫描当前会话待查看结论且不重复调 listTasks', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agentdock-review-single-'));
    const repos = createRepositories(join(dir, 'dock.db'));
    const store = new CopilotHubStore(':memory:');
    const outputPlugins = new OutputPluginService({
      config: repos.config,
      channelMappings: repos.channelMappings,
      runtime: { getSession: async () => undefined, getTasks: async () => [], dispatch: vi.fn() },
      disableLocalPlugins: true
    });
    const listTasks = vi.fn(async () => [
      makeTask('ses_only', '## 验收结论\n- 单测全绿\n- 构建无告警\n- 性能无回退\n已确认可以提交。', { id: 't_only_1' })
    ]);
    const inbox = new DecisionInboxService({ store, outputPlugins, listTasks });
    cleanups.push(() => {
      store.close();
      repos.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const snap = await inbox.snapshot('ses_only');
    expect(listTasks).toHaveBeenCalledTimes(1);
    expect(snap.reviewItems).toHaveLength(1);
    expect(snap.reviewItems?.[0]).toMatchObject({ sessionId: 'ses_only', taskId: 't_only_1', signal: 'structured_report' });
  });

  it('超长历史会话点击单条与批量「已查收」后计数直接归零，绝不递补更早的历史轮次（复现最后 5 条关不掉 Bug）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agentdock-review-long-session-'));
    const repos = createRepositories(join(dir, 'dock.db'));
    const longTasks: TaskRecord[] = Array.from({ length: 12 }, (_, idx) => {
      const n = idx + 1;
      const minute = String(n).padStart(2, '0');
      return makeTask(
        'ses_main_long',
        `## 历史阶段报告 #${n}\n- 指标汇总：完成第 ${n} 轮排查\n- 验证结果：全部单测通过\n- 下一步：继续保持稳定性监控。`,
        {
          id: `t_hist_${n}`,
          createdAt: `2026-12-25T10:${minute}:00.000Z`,
          updatedAt: `2026-12-25T10:${minute}:30.000Z`
        }
      );
    });
    const sessions: StewardSessionRecord[] = [
      makeSession('ses_main_long', { title: '小A同学', lastMessageAt: '2026-12-25T10:12:30.000Z' })
    ];
    const outputPlugins = new OutputPluginService({
      config: repos.config,
      channelMappings: repos.channelMappings,
      runtime: { getSession: async () => undefined, getTasks: async () => longTasks, dispatch: vi.fn() },
      disableLocalPlugins: true
    });
    const hub = new CopilotHubService({
      databaseUrl: ':memory:',
      outputPlugins,
      listSessionTasks: async () => longTasks,
      listAssistantTasks: () => [],
      listLocalSessions: () => sessions,
      mainSessionId: () => 'ses_main_long'
    });
    const app = Fastify();
    registerCopilotHubRoutes(app, hub);
    cleanups.push(() => {
      void app.close();
      hub.stop();
      repos.close();
      rmSync(dir, { recursive: true, force: true });
    });

    // 1. 初始仅展示该会话最近 5 条结论（#12..#8），不涌入更早的 #1..#7
    const snap0 = await hub.inbox.snapshot('ses_main_long');
    expect(snap0.reviewItems?.map(i => i.taskId)).toEqual([
      't_hist_12', 't_hist_11', 't_hist_10', 't_hist_9', 't_hist_8'
    ]);

    // 2. 单条点「已查收」：5 -> 4，绝不把 #7 递补上来
    const ackOne = await app.inject({
      method: 'POST',
      url: '/api/copilot-hub/decision-inbox/reviews/ack',
      payload: { items: [{ sessionId: 'ses_main_long', taskId: 't_hist_12' }] }
    });
    expect(ackOne.statusCode).toBe(200);
    const snap1 = await hub.inbox.snapshot('ses_main_long');
    expect(snap1.reviewItems?.map(i => i.taskId)).toEqual([
      't_hist_11', 't_hist_10', 't_hist_9', 't_hist_8'
    ]);

    // 3. 批量点「全部已查收」剩余 4 条：4 -> 0，刷新后保持 0，不递补 #7..#1
    const ackRest = await app.inject({
      method: 'POST',
      url: '/api/copilot-hub/decision-inbox/reviews/ack',
      payload: {
        items: snap1.reviewItems!.map(item => ({ sessionId: item.sessionId, taskId: item.taskId }))
      }
    });
    expect(ackRest.statusCode).toBe(200);
    expect(ackRest.json()).toEqual({ reviewedCount: 4 });
    const snap2 = await hub.inbox.snapshot('ses_main_long');
    expect(snap2.reviewItems).toEqual([]);
    expect(snap2.recentlyReviewed?.map(i => i.taskId)).toEqual([
      't_hist_11', 't_hist_10', 't_hist_9', 't_hist_8', 't_hist_12'
    ]);

    // 4. 若更早轮次此前被显式打开过（opened 态，如真实库中点开排障的旧轮次），仍可见且点击已查收后可彻底关闭
    hub.store.markInboxReviewOpened('ses_main_long', 't_hist_3');
    const snapWithOpened = await hub.inbox.snapshot('ses_main_long');
    expect(snapWithOpened.reviewItems?.map(i => `${i.taskId}:${i.state}`)).toEqual(['t_hist_3:opened']);
    const ackOpened = await app.inject({
      method: 'POST',
      url: '/api/copilot-hub/decision-inbox/reviews/ack',
      payload: { items: [{ sessionId: 'ses_main_long', taskId: 't_hist_3' }] }
    });
    expect(ackOpened.statusCode).toBe(200);
    expect((await hub.inbox.snapshot('ses_main_long')).reviewItems).toEqual([]);

    // 5. 后续产出第 13 条新结论时，仅新增第 13 条，且从「最近已查收」手动恢复窗口外旧结论（#8）后仍可正常展示并再次查收
    longTasks.push(makeTask(
      'ses_main_long',
      '## 历史阶段报告 #13\n- 新增结论：最新验证完成\n- 覆盖回归：无递补回弹\n- 状态：待用户查收。',
      {
        id: 't_hist_13',
        createdAt: '2026-12-25T10:13:00.000Z',
        updatedAt: '2026-12-25T10:13:30.000Z'
      }
    ));
    const snapNew = await hub.inbox.snapshot('ses_main_long');
    expect(snapNew.reviewItems?.map(i => i.taskId)).toEqual(['t_hist_13']);

    const restoreOlder = await app.inject({
      method: 'POST',
      url: '/api/copilot-hub/decision-inbox/reviews/restore',
      payload: { items: [{ sessionId: 'ses_main_long', taskId: 't_hist_8' }] }
    });
    expect(restoreOlder.statusCode).toBe(200);
    const snapRestored = await hub.inbox.snapshot('ses_main_long');
    expect(snapRestored.reviewItems?.map(i => i.taskId)).toEqual(['t_hist_13', 't_hist_8']);

    await app.inject({
      method: 'POST',
      url: '/api/copilot-hub/decision-inbox/reviews/ack',
      payload: {
        items: [
          { sessionId: 'ses_main_long', taskId: 't_hist_13' },
          { sessionId: 'ses_main_long', taskId: 't_hist_8' }
        ]
      }
    });
    expect((await hub.inbox.snapshot('ses_main_long')).reviewItems).toEqual([]);
  });

  it('跨多会话总数超过全局上限 50 条时，单条与「全部已查收」同样不递补第 51+ 条旧结论', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agentdock-review-global-cap-'));
    const repos = createRepositories(join(dir, 'dock.db'));
    const tasksBySession = new Map<string, TaskRecord[]>();
    const sessions: StewardSessionRecord[] = [];
    // 12 个活跃会话 × 5 条结论 = 60 条（超过 MAX_PENDING_REVIEW_ITEMS = 50）
    let tsCounter = 0;
    for (let s = 1; s <= 12; s++) {
      const sid = `ses_cap_${String(s).padStart(2, '0')}`;
      const list: TaskRecord[] = [];
      for (let t = 1; t <= 5; t++) {
        tsCounter += 1;
        const at = new Date(Date.UTC(2026, 11, 25, 10, tsCounter, 0)).toISOString();
        list.push(makeTask(
          sid,
          `## 会话 ${s} 结论 ${t}\n- 要点一：完成第 ${t} 轮核验\n- 要点二：无阻塞项\n- 要点三：产出结构化总结。`,
          { id: `t_cap_${s}_${t}`, createdAt: at, updatedAt: at }
        ));
      }
      tasksBySession.set(sid, list);
      sessions.push(makeSession(sid, {
        title: `并发会话 ${s}`,
        lastMessageAt: list[list.length - 1]!.updatedAt
      }));
    }
    const outputPlugins = new OutputPluginService({
      config: repos.config,
      channelMappings: repos.channelMappings,
      runtime: { getSession: async () => undefined, getTasks: async sid => tasksBySession.get(sid) ?? [], dispatch: vi.fn() },
      disableLocalPlugins: true
    });
    const hub = new CopilotHubService({
      databaseUrl: ':memory:',
      outputPlugins,
      listSessionTasks: async sid => tasksBySession.get(sid) ?? [],
      listAssistantTasks: () => [],
      listLocalSessions: () => sessions,
      mainSessionId: () => 'ses_cap_12'
    });
    const app = Fastify();
    registerCopilotHubRoutes(app, hub);
    cleanups.push(() => {
      void app.close();
      hub.stop();
      repos.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const snap0 = await hub.inbox.snapshot(GLOBAL_DECISION_INBOX_SESSION_ID);
    expect(snap0.reviewItems).toHaveLength(50);

    // 单条已查收：50 -> 49，不递补第 51 条
    const first = snap0.reviewItems![0]!;
    await app.inject({
      method: 'POST',
      url: '/api/copilot-hub/decision-inbox/reviews/ack',
      payload: { items: [{ sessionId: first.sessionId, taskId: first.taskId }] }
    });
    const snap1 = await hub.inbox.snapshot(GLOBAL_DECISION_INBOX_SESSION_ID);
    expect(snap1.reviewItems).toHaveLength(49);

    // 全部已查收剩余 49 条：49 -> 0，不递补第 51..60 条
    const ackAll = await app.inject({
      method: 'POST',
      url: '/api/copilot-hub/decision-inbox/reviews/ack',
      payload: {
        items: snap1.reviewItems!.map(item => ({ sessionId: item.sessionId, taskId: item.taskId }))
      }
    });
    expect(ackAll.statusCode).toBe(200);
    expect(ackAll.json()).toEqual({ reviewedCount: 49 });
    const snap2 = await hub.inbox.snapshot(GLOBAL_DECISION_INBOX_SESSION_ID);
    expect(snap2.reviewItems).toEqual([]);
  });
});
