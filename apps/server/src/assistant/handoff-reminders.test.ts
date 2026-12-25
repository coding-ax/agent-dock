import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { createRepositories, type RepositoryBundle } from '@agent-dock/agent-dock-storage';
import { makeId, now, type Session, type TaskRecord } from '@agent-dock/agent-dock-shared';
import { AssistantService } from './service.js';
import {
  computeAgeScore,
  computeLevels,
  countOwnerTurns,
  countRounds,
  countTotalTurns,
  DEFAULT_ELDER_NAG_SNOOZE_TURNS,
  DEFAULT_LIFECYCLE_CONFIG,
  evaluateElderNag,
  isOwnerInitiatedTurn,
  normalizeLifecycleConfig,
  parseThresholdAssignments,
  STAGE_POLICY,
  type LifecycleMetrics
} from './lifecycle.js';
import {
  authorizeLifecycleHandoffCardOperator,
  buildLifecycleElderNagCard,
  buildLifecycleElderNagResolvedCard,
  buildLifecycleHandoffConfirmCard,
  buildLifecycleHandoffResolvedCard,
  LARK_LIFECYCLE_HANDOFF_ACTION,
  parseLifecycleHandoffCardAction
} from './handoff-lark-card.js';
import { registerLifecycleRoutes } from './lifecycle-routes.js';
import { NotificationService } from '../notifications/service.js';
import { larkBotsConfigKey, saveLarkConfig, type StoredLarkConfig } from '../lark/config.js';
import { larkHandoverChannel } from '../lark/handover-binding.js';
import { registerLarkRoutes } from '../lark/routes.js';
import { setActiveServerLocaleForTest } from '../locale-service.js';

const CJK_RE = /[\u4e00-\u9fff]/;

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function createMockRuntime(repos: RepositoryBundle) {
  const statusListeners = new Set<(event: { sessionId: string; state: Session['state'] }) => void>();
  const turnListeners = new Set<(event: any) => void>();
  const start = vi.fn(async (input: { agentId: string; cwd: string; model?: string; reasoningEffort?: string; source?: string; systemPrompt?: string }) => {
    const stamp = now();
    const session: Session = {
      id: makeId('ses'),
      agentId: input.agentId,
      cwd: input.cwd,
      ...(input.model ? { model: input.model } : {}),
      ...(input.reasoningEffort ? { reasoningEffort: input.reasoningEffort } : {}),
      ...(input.source ? { source: input.source } : {}),
      ...(input.systemPrompt ? { systemPrompt: input.systemPrompt } : {}),
      state: 'idle',
      runId: makeId('run'),
      createdAt: stamp,
      updatedAt: stamp
    };
    await repos.sessions.save(session);
    return session;
  });
  const dispatch = vi.fn(async (sessionId: string, prompt: string, _mode?: string, agentPrompt?: string, _risk?: unknown, origin?: string) => {
    const stamp = now();
    const task: TaskRecord = {
      id: makeId('task'),
      sessionId,
      prompt,
      ...(agentPrompt ? { sentPrompt: agentPrompt } : {}),
      ...(origin ? { origin } : {}),
      status: 'completed',
      createdAt: stamp,
      updatedAt: stamp
    };
    await repos.tasks.save(task);
    for (const listener of statusListeners) listener({ sessionId, state: 'idle' });
    return task;
  });
  const archive = vi.fn(async (sessionId: string) => {
    const session = await repos.sessions.get(sessionId);
    if (session) {
      session.archivedAt = now();
      session.state = 'stopped';
      await repos.sessions.save(session);
    }
    return session;
  });
  return {
    start,
    dispatch,
    archive,
    restart: vi.fn(async () => undefined),
    getSession: (id: string) => repos.sessions.get(id),
    getSessionWithTitle: (id: string) => repos.sessions.get(id),
    getTasks: (id: string) => repos.tasks.listBySession(id),
    listAgents: vi.fn(async () => [{ id: 'codex', name: 'Codex', command: 'codex', args: [], model: 'gpt-5' }]),
    setSessionTitle: vi.fn(async (id: string, title: string) => {
      const s = await repos.sessions.get(id);
      if (s) {
        s.customTitle = title;
        await repos.sessions.save(s);
      }
    }),
    onStatus: (listener: (event: { sessionId: string; state: Session['state'] }) => void) => {
      statusListeners.add(listener);
      return () => { statusListeners.delete(listener); };
    },
    onTurnEvent: (listener: (event: any) => void) => {
      turnListeners.add(listener);
      return () => { turnListeners.delete(listener); };
    }
  };
}

function makeBotConfig(patch: Partial<StoredLarkConfig> = {}): StoredLarkConfig {
  return {
    appId: 'cli_test_handoff',
    appSecret: 'sec_test_handoff',
    name: 'TestBot',
    defaultAgentId: 'codex',
    listening: true,
    groupToolsEnabled: true,
    groupToolsAllowSend: true,
    pushIntervalMs: 1000,
    traceLimit: 50,
    hideTraceOnComplete: true,
    allowedUsers: [],
    allowedEmails: [],
    allowedBots: [],
    peerBotsAllowed: true,
    gateEnabled: false,
    softGateEnabled: false,
    hardGateEnabled: false,
    highRiskAllowedUsers: [],
    highRiskAllowedEmails: [],
    hookTrustConfirmed: false,
    revision: 1,
    ...patch
  } as StoredLarkConfig;
}

describe('Issue #194: cumulative usage & system-turn thresholds, multi-channel reminders, idempotency, and Lark auth', () => {
  const dirs: string[] = [];
  const cleanupFns: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    setActiveServerLocaleForTest(undefined);
    while (cleanupFns.length) {
      const fn = cleanupFns.pop()!;
      await fn();
    }
    while (dirs.length) {
      rmSync(dirs.pop()!, { recursive: true, force: true });
    }
  });

  it('tracks totalTokens and totalTurns independently from rounds without regressing legacy thresholds', () => {
    const tasks = [
      ...Array.from({ length: 50 }, (_, idx) => ({ status: 'completed', origin: undefined, createdAt: `2026-12-01T00:${String(idx % 60).padStart(2, '0')}:00Z`, prompt: `user-${idx}` })),
      ...Array.from({ length: 960 }, (_, idx) => ({ status: 'completed', origin: 'maintenance', createdAt: `2026-12-02T00:${String(idx % 60).padStart(2, '0')}:00Z`, prompt: `sys-${idx}` })),
      { status: 'cancelled', origin: undefined, createdAt: '2026-12-03T00:00:00Z', prompt: 'cancelled' },
      { status: 'queued', origin: undefined, createdAt: '2026-12-03T00:01:00Z', prompt: 'queued' }
    ];
    // rounds 仍严格排除 maintenance/handoff；totalTurns 覆盖所有已执行轮次（含系统轮次）
    expect(countRounds(tasks)).toBe(50);
    expect(countTotalTurns(tasks)).toBe(1010);

    // 模拟现场案例：4507.0m 累计 Token，窗口压缩后仅 12%，主轮次仅 50
    const heavyTokenMetrics: LifecycleMetrics = {
      rounds: 50,
      totalTurns: 50,
      compactions: 2,
      events: 4213,
      contextPercent: 12,
      totalTokens: 4_507_000_000,
      totalCostUsd: 42.5,
      openNotes: 2,
      closedNotes: 3,
      archivedNotes: 10,
      uptimeDays: 8,
      computedAt: now()
    };
    const tokenLevels = computeLevels(heavyTokenMetrics, DEFAULT_LIFECYCLE_CONFIG);
    expect(tokenLevels.totalTokens).toBe('handoff');
    expect(tokenLevels.rounds).toBe('ok');
    expect(tokenLevels.contextPercent).toBe('ok');
    expect(computeAgeScore(heavyTokenMetrics, DEFAULT_LIFECYCLE_CONFIG)).toBeGreaterThanOrEqual(0.8);

    // 高系统总轮次（1010 >= 1000）即便 rounds=50 仍进入 handoff 与 elder
    const heavySystemMetrics: LifecycleMetrics = {
      ...heavyTokenMetrics,
      totalTokens: 5_000_000,
      totalTurns: 1010
    };
    expect(computeLevels(heavySystemMetrics, DEFAULT_LIFECYCLE_CONFIG).totalTurns).toBe('handoff');
    expect(computeAgeScore(heavySystemMetrics, DEFAULT_LIFECYCLE_CONFIG)).toBeGreaterThanOrEqual(0.8);

    // 解析 k/m/b 后缀并保持旧配置缺失新字段时的幂等归一化
    expect(parseThresholdAssignments(['totalTokens.tidy=200m', 'totalTokens.handoff=1b', 'totalTurns.handoff=1_200'])).toEqual({
      'totalTokens.tidy': 200_000_000,
      'totalTokens.handoff': 1_000_000_000,
      'totalTurns.handoff': 1200
    });
    const normalized = normalizeLifecycleConfig({
      thresholds: {
        rounds: { tidy: 180, handoff: 500 },
        totalTokens: { tidy: 100_000_000, handoff: null }
      }
    });
    expect(normalized.thresholds.rounds).toEqual({ tidy: 180, handoff: 500 });
    expect(normalized.thresholds.totalTokens).toEqual({ tidy: 100_000_000 });
    expect(normalized.thresholds.totalTurns).toEqual(DEFAULT_LIFECYCLE_CONFIG.thresholds.totalTurns);
  });

  it('delivers Lark interactive card + Web SSE desktop notification on high cumulative usage, deduplicates across scans & restarts, and supports Lark cancel -> re-remind -> confirm -> reset', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agentdock-issue194-'));
    dirs.push(dir);
    const dbPath = join(dir, 'agentdock.db');
    const repos = createRepositories(':memory:');
    cleanupFns.push(() => repos.close());
    const runtime = createMockRuntime(repos);

    const notifications = new NotificationService({ runtime: runtime as never, repos });
    cleanupFns.push(() => notifications.close());
    const sseEvents: any[] = [];
    const unsubscribeSse = notifications.subscribe(payload => sseEvents.push(payload));
    cleanupFns.push(unsubscribeSse);

    const sentCards: Array<{ handoffId: string; remind: boolean; cardId: string; reasons: string[] }> = [];
    const updatedCards: Array<{ messageId: string; state: string; source: string; actor?: string }> = [];
    const larkPort = {
      sendHandoffCard: vi.fn(async ({ handoff, remind, cardId }: any) => {
        sentCards.push({
          handoffId: handoff.id,
          remind: Boolean(remind),
          cardId,
          reasons: handoff.reasons.map((r: any) => r.metric)
        });
        return { appId: 'cli_test_handoff', chatId: 'oc_handover_main', messageId: `om_card_${sentCards.length}`, cardId };
      }),
      updateHandoffCard: vi.fn(async ({ messageId, handoff, source, actor }: any) => {
        updatedCards.push({ messageId, state: handoff.state, source, actor });
      })
    };

    const createAssistant = () => new AssistantService({
      databaseUrl: dbPath,
      runtime: runtime as never,
      repos,
      lifecycleLarkPort: larkPort,
      lifecycleNotifications: {
        isHandoffReminderEnabled: async () => {
          const cfg = await notifications.getEffectiveConfig();
          return cfg.enabled && cfg.events.lifecycleHandoff;
        },
        emitLifecycleHandoff: input => notifications.emitLifecycleHandoff(input),
        emitLifecycleTidy: input => notifications.emitLifecycleTidy(input)
      }
    });

    const assistant1 = createAssistant();
    cleanupFns.push(() => assistant1.close());
    await assistant1.initialize();
    const main = await assistant1.createMainSession({ agentId: 'codex', cwd: dir, name: '橘座' });

    // 写入 4507m 累计 Token（当前窗口占用极低 10%，轮次极少 3 轮）
    await repos.usage.save({
      id: makeId('tu'),
      sessionId: main.id,
      agentId: 'codex',
      cwd: dir,
      inputTokens: 4_000_000_000,
      outputTokens: 507_000_000,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      thoughtTokens: 0,
      totalTokens: 4_507_000_000,
      costUsd: 55.2,
      source: 'acp',
      createdAt: now()
    });

    const baseTime = Date.parse('2026-12-20T08:00:00.000Z');
    await assistant1.lifecycle.scan(baseTime);
    await assistant1.lifecycle.settle();

    // 1) 飞书交互卡与 Web SSE 均收到一次提醒
    expect(sentCards).toHaveLength(1);
    expect(sentCards[0]!.reasons).toContain('totalTokens');
    expect(sentCards[0]!.remind).toBe(false);
    expect(sseEvents.filter(e => e.kind === 'lifecycle_handoff')).toHaveLength(1);
    expect(sseEvents[0]).toMatchObject({
      kind: 'lifecycle_handoff',
      sessionId: main.id,
      handoffId: sentCards[0]!.handoffId
    });

    // 2) 连续 30s 扫描绝不重复推送
    await assistant1.lifecycle.scan(baseTime + 30_000);
    await assistant1.lifecycle.scan(baseTime + 60_000);
    await assistant1.lifecycle.settle();
    expect(sentCards).toHaveLength(1);
    expect(sseEvents.filter(e => e.kind === 'lifecycle_handoff')).toHaveLength(1);

    // 3) 模拟 daemon 重启（同 SQLite 文件新实例）+ 再次扫描 → 依然严格幂等不重复发群消息
    await assistant1.close();
    const assistant2 = createAssistant();
    cleanupFns.push(() => assistant2.close());
    await assistant2.initialize();
    assistant2.start();
    await assistant2.lifecycle.scan(baseTime + 90_000);
    await assistant2.lifecycle.settle();
    expect(sentCards).toHaveLength(1);
    expect(sseEvents.filter(e => e.kind === 'lifecycle_handoff')).toHaveLength(1);

    // 4) 飞书卡片点击「再陪一阵」→ 状态变为 cancelled，返回锁定卡片并调度兜底 PATCH
    const firstHandoffId = sentCards[0]!.handoffId;
    const cancelRes = await assistant2.lifecycle.handleLarkCardAction({
      value: { action: LARK_LIFECYCLE_HANDOFF_ACTION, handoff_id: firstHandoffId, decision: 'cancel' },
      operatorOpenId: 'ou_owner_1',
      operatorName: 'AX'
    });
    expect(cancelRes?.type).toBe('info');
    expect(cancelRes?.card).toBeDefined();
    expect(assistant2.lifecycle.getHandoff(firstHandoffId).state).toBe('cancelled');

    // 重复点击已取消的卡片 → 幂等返回 alreadyHandled 且不报错
    const repeatCancel = await assistant2.lifecycle.handleLarkCardAction({
      value: { action: LARK_LIFECYCLE_HANDOFF_ACTION, handoff_id: firstHandoffId, decision: 'cancel' },
      operatorOpenId: 'ou_owner_1',
      operatorName: 'AX'
    });
    expect(repeatCancel?.type).toBe('info');
    expect(repeatCancel?.card).toBeDefined();

    // 5) 未到 elder 72h 冷却前扫描不重发；满 72h 后生成新提议并推送一次再次提醒
    const dismissedAt = Date.parse((await assistant2.lifecycle.overview()).alerts.lastDismissedAt!);
    const remindMs = STAGE_POLICY.elder.handoffRemindHours! * 3_600_000;
    await assistant2.lifecycle.scan(dismissedAt + remindMs - 60_000);
    await assistant2.lifecycle.settle();
    expect(sentCards).toHaveLength(1);

    await assistant2.lifecycle.scan(dismissedAt + remindMs + 60_000);
    await assistant2.lifecycle.settle();
    expect(sentCards).toHaveLength(2);
    expect(sentCards[1]!.handoffId).not.toBe(firstHandoffId);
    expect(sentCards[1]!.remind).toBe(true);
    expect(sseEvents.filter(e => e.kind === 'lifecycle_handoff')).toHaveLength(2);

    // 6) 飞书卡片点击「立即交接」→ 执行换代，新猫变为第 2 代幼猫、用量重置且不再误触发
    const secondHandoffId = sentCards[1]!.handoffId;
    const confirmRes = await assistant2.lifecycle.handleLarkCardAction({
      value: { action: LARK_LIFECYCLE_HANDOFF_ACTION, handoff_id: secondHandoffId, decision: 'confirm' },
      operatorOpenId: 'ou_owner_1',
      operatorName: 'AX'
    });
    expect(confirmRes?.type).toBe('success');
    expect(confirmRes?.card).toBeDefined();
    await assistant2.lifecycle.settle();

    const finalHandoff = assistant2.lifecycle.getHandoff(secondHandoffId);
    expect(finalHandoff.state).toBe('done');
    expect(updatedCards.some(item => item.state === 'done')).toBe(true);

    const afterOverview = await assistant2.lifecycle.overview();
    expect(afterOverview.cat?.generation).toBe(2);
    expect(afterOverview.cat?.lifeStage).toBe('kitten');
    expect(afterOverview.metrics?.totalTokens).toBe(0);
    expect(afterOverview.handoff).toBeNull();

    // 换代后继续扫描不再触发旧提醒
    await assistant2.lifecycle.scan(dismissedAt + remindMs + 120_000);
    await assistant2.lifecycle.settle();
    expect(sentCards).toHaveLength(2);
  });

  it('respects notification mute switches, supports opt-in lifecycle_tidy notices, and isolates push failures from state machine', async () => {
    const repos = createRepositories(':memory:');
    cleanupFns.push(() => repos.close());
    const runtime = createMockRuntime(repos);
    const notifications = new NotificationService({ runtime: runtime as never, repos });
    cleanupFns.push(() => notifications.close());
    const sseEvents: any[] = [];
    cleanupFns.push(notifications.subscribe(payload => sseEvents.push(payload)));

    const larkPort = {
      sendHandoffCard: vi.fn(async () => { throw new Error('Simulated Lark 502'); }),
      updateHandoffCard: vi.fn(async () => undefined)
    };
    const warn = vi.fn();
    const assistant = new AssistantService({
      databaseUrl: ':memory:',
      runtime: runtime as never,
      repos,
      log: { info: () => undefined, warn },
      lifecycleLarkPort: larkPort,
      lifecycleNotifications: {
        isHandoffReminderEnabled: async () => {
          const cfg = await notifications.getEffectiveConfig();
          return cfg.enabled && cfg.events.lifecycleHandoff;
        },
        emitLifecycleHandoff: input => notifications.emitLifecycleHandoff(input),
        emitLifecycleTidy: input => notifications.emitLifecycleTidy(input)
      }
    });
    cleanupFns.push(() => assistant.close());
    await assistant.initialize();
    const main = await assistant.createMainSession({ agentId: 'codex', cwd: '/tmp', name: '小橘' });

    // 1) 关闭 lifecycleHandoff 开关 → 触发交接提议时静默不推送
    const currentCfg = (await notifications.getPublicState()).config;
    await notifications.saveConfig({ ...currentCfg, events: { ...currentCfg.events, lifecycleHandoff: false } });
    assistant.lifecycle.updateConfig({ set: { 'totalTokens.tidy': 500, 'totalTokens.handoff': 1000 } });
    await repos.usage.save({
      id: makeId('tu'),
      sessionId: main.id,
      agentId: 'codex',
      cwd: '/tmp',
      inputTokens: 1500,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      thoughtTokens: 0,
      totalTokens: 1500,
      source: 'acp',
      createdAt: now()
    });

    await assistant.lifecycle.scan();
    await assistant.lifecycle.settle();
    const proposal = (await assistant.lifecycle.overview()).handoff!;
    expect(proposal.state).toBe('proposed');
    expect(larkPort.sendHandoffCard).not.toHaveBeenCalled();
    expect(sseEvents.filter(e => e.kind === 'lifecycle_handoff')).toHaveLength(0);

    // 2) 重新开启开关后补推：即使飞书推送抛错，也不阻断交接提议且 Web SSE 正常送达并记录告警
    await notifications.saveConfig({ ...currentCfg, events: { ...currentCfg.events, lifecycleHandoff: true, lifecycleTidy: false } });
    await assistant.lifecycle.scan();
    await assistant.lifecycle.settle();
    expect(larkPort.sendHandoffCard).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('发送飞书退休交接提醒卡片失败'));
    expect(sseEvents.filter(e => e.kind === 'lifecycle_handoff')).toHaveLength(1);
    // 状态机完好，可正常取消
    expect(assistant.lifecycle.cancelHandoff(proposal.id).state).toBe('cancelled');

    // 3) tidy 轻提示默认关闭；开启后自动整理轮次触发一次轻提示
    await assistant.lifecycle.runMaintenance({ trigger: 'auto' });
    await assistant.lifecycle.settle();
    expect(sseEvents.filter(e => e.kind === 'lifecycle_tidy')).toHaveLength(0);

    await notifications.saveConfig({ ...currentCfg, events: { ...currentCfg.events, lifecycleHandoff: true, lifecycleTidy: true } });
    await assistant.lifecycle.checkMaintenanceCompletion();
    await assistant.lifecycle.runMaintenance({ trigger: 'auto' });
    await assistant.lifecycle.settle();
    expect(sseEvents.filter(e => e.kind === 'lifecycle_tidy')).toHaveLength(1);
  });

  it('enforces strict fail-closed operator authorization for Lark handover card actions', async () => {
    const makeService = (opts: { appOwnerOpenId?: string; emails?: Record<string, string[]>; failOwner?: boolean } = {}) => ({
      getAppOwner: vi.fn(async () => {
        if (opts.failOwner) throw new Error('no scope');
        return { openId: opts.appOwnerOpenId, name: 'AppOwner' };
      }),
      getUserEmails: vi.fn(async (openId: string) => opts.emails?.[openId] ?? []),
      resolveChatUsersByNames: vi.fn(async () => [])
    });

    // 1) 缺失或非法 operatorOpenId -> 拒绝
    expect(await authorizeLifecycleHandoffCardOperator({
      config: makeBotConfig(),
      operatorOpenId: undefined,
      service: makeService({ appOwnerOpenId: 'ou_owner' })
    })).toMatchObject({ allowed: false, reason: 'missing_operator' });

    // 2) 配置了高权限白名单：仅高权限白名单放行，普通 allowedUsers 明确拒绝
    const hrConfig = makeBotConfig({
      allowedUsers: [{ openId: 'ou_member', name: 'Member' }, { openId: 'ou_admin', name: 'Admin' }],
      highRiskAllowedUsers: [{ openId: 'ou_admin', name: 'Admin' }]
    });
    expect(await authorizeLifecycleHandoffCardOperator({
      config: hrConfig,
      operatorOpenId: 'ou_member',
      handoverOwnerOpenId: 'ou_member',
      service: makeService({ appOwnerOpenId: 'ou_member' })
    })).toMatchObject({ allowed: false, reason: 'not_high_risk_member' });
    expect(await authorizeLifecycleHandoffCardOperator({
      config: hrConfig,
      operatorOpenId: 'ou_admin',
      service: makeService()
    })).toMatchObject({ allowed: true, reason: 'high_risk_allowlist', operatorName: 'Admin' });

    // 3) 高权限邮箱白名单命中放行、未命中拒绝
    const emailHrConfig = makeBotConfig({ highRiskAllowedEmails: ['owner@corp.com'] });
    expect(await authorizeLifecycleHandoffCardOperator({
      config: emailHrConfig,
      operatorOpenId: 'ou_sec',
      service: makeService({ emails: { ou_sec: ['owner@corp.com'] } })
    })).toMatchObject({ allowed: true, reason: 'high_risk_allowlist' });
    expect(await authorizeLifecycleHandoffCardOperator({
      config: emailHrConfig,
      operatorOpenId: 'ou_guest',
      service: makeService({ emails: { ou_guest: ['guest@corp.com'] } })
    })).toMatchObject({ allowed: false, reason: 'not_high_risk_member' });

    // 4) 未配高权限白名单：托管群 owner 或应用创建者放行，群内其他成员严格拒绝
    expect(await authorizeLifecycleHandoffCardOperator({
      config: makeBotConfig(),
      operatorOpenId: 'ou_group_owner',
      handoverOwnerOpenId: 'ou_group_owner',
      service: makeService({ appOwnerOpenId: 'ou_app_owner' })
    })).toMatchObject({ allowed: true, reason: 'handover_owner' });
    expect(await authorizeLifecycleHandoffCardOperator({
      config: makeBotConfig(),
      operatorOpenId: 'ou_app_owner',
      handoverOwnerOpenId: 'ou_group_owner',
      service: makeService({ appOwnerOpenId: 'ou_app_owner' })
    })).toMatchObject({ allowed: true, reason: 'app_owner' });
    expect(await authorizeLifecycleHandoffCardOperator({
      config: makeBotConfig(),
      operatorOpenId: 'ou_random_member',
      handoverOwnerOpenId: 'ou_group_owner',
      service: makeService({ appOwnerOpenId: 'ou_app_owner' })
    })).toMatchObject({ allowed: false, reason: 'not_owner' });

    // 5) 既无高权限名单又查不到 owner -> 严格 fail-closed 拒绝
    expect(await authorizeLifecycleHandoffCardOperator({
      config: makeBotConfig(),
      operatorOpenId: 'ou_anyone',
      service: makeService({ failOwner: true })
    })).toMatchObject({ allowed: false, reason: 'not_owner' });
  });

  it('wires registerLarkRoutes end-to-end: sends Lark Schema 2.0 handover card to bound handover group and avoids duplicate generic Lark alert', async () => {
    const repos = createRepositories(':memory:');
    cleanupFns.push(() => repos.close());
    const runtime = createMockRuntime(repos);
    const app = Fastify();
    cleanupFns.push(() => app.close());

    await saveLarkConfig(repos.config, repos.agents, {
      appId: 'cli_e2e_retire',
      appSecret: 'sec_e2e_retire',
      name: 'RetireBot',
      listening: false,
      webBaseUrl: 'http://127.0.0.1:4310'
    });

    const sentPayloads: Array<{ url: string; body: any }> = [];
    const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/auth/v3/tenant_access_token/internal')) {
        return jsonResponse({ code: 0, tenant_access_token: 'tok_e2e', expire: 7200 });
      }
      if (url.includes('/open-apis/im/v1/messages')) {
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        sentPayloads.push({ url, body });
        return jsonResponse({ code: 0, data: { message_id: `om_e2e_${sentPayloads.length}`, chat_id: 'oc_e2e_group' } });
      }
      return jsonResponse({ code: 0, data: {} });
    });

    const notifications = new NotificationService({
      runtime: runtime as never,
      repos,
      fetcher: fetcher as typeof fetch
    });
    cleanupFns.push(() => notifications.close());
    // 故意同时开启全局飞书通知（指向同一托管群），验证去重不会发两遍卡片
    const baseCfg = (await notifications.getPublicState()).config;
    await notifications.saveConfig({
      ...baseCfg,
      lark: { ...baseCfg.lark, enabled: true, mode: 'auto_handover_then_fallback', appId: 'cli_e2e_retire' }
    });

    const assistant = new AssistantService({
      databaseUrl: ':memory:',
      runtime: runtime as never,
      repos,
      lifecycleNotifications: {
        isHandoffReminderEnabled: async () => {
          const cfg = await notifications.getEffectiveConfig();
          return cfg.enabled && cfg.events.lifecycleHandoff;
        },
        emitLifecycleHandoff: input => notifications.emitLifecycleHandoff(input)
      }
    });
    cleanupFns.push(() => assistant.close());
    await assistant.initialize();
    const main = await assistant.createMainSession({ agentId: 'codex', cwd: '/tmp', name: '雪球' });

    await repos.channelMappings.save({
      id: 'map_e2e_handover',
      channel: larkHandoverChannel('cli_e2e_retire'),
      externalId: 'oc_e2e_group',
      sessionId: main.id,
      extra: JSON.stringify({
        appId: 'cli_e2e_retire',
        chatId: 'oc_e2e_group',
        sessionId: main.id,
        name: '小猫托管群',
        ownerOpenId: 'ou_e2e_owner'
      }),
      createdAt: now()
    });

    await registerLarkRoutes(app, {
      config: repos.config,
      agents: repos.agents,
      cardMappings: repos.channelMappings,
      runtime: runtime as never,
      assistant,
      fetcher: fetcher as typeof fetch
    });

    // 调小总轮次阈值并注入系统轮次触发退休提醒
    assistant.lifecycle.updateConfig({ set: { 'totalTurns.tidy': 2, 'totalTurns.handoff': 4 } });
    for (let i = 0; i < 4; i++) {
      await runtime.dispatch(main.id, `[定时任务 #${i}] 巡检`, 'queue', undefined, undefined, 'maintenance');
    }

    await assistant.lifecycle.scan();
    await assistant.lifecycle.settle();

    // 恰好只发了 1 张交互卡片到托管群（未因 notifications.lark.enabled 重复发送第二张）
    expect(sentPayloads).toHaveLength(1);
    expect(sentPayloads[0]!.body.receive_id).toBe('oc_e2e_group');
    const card = JSON.parse(sentPayloads[0]!.body.content);
    expect(card.schema).toBe('2.0');
    const cardJson = JSON.stringify(card);
    expect(cardJson).toContain('lifecycle_handoff_action');
    expect(cardJson).toContain('立即交接');
    expect(cardJson).toContain('再陪一阵');
    expect(cardJson).toContain('查看详情');
    expect(cardJson).toContain('open_url');
    expect(cardJson).toContain('ou_e2e_owner');
    // 校验已写入 config 键存在
    expect(await repos.config.get(larkBotsConfigKey)).toBeTruthy();

    // 验证主会话忙时（MAIN_BUSY）点击「立即交接」友好拦截且保留提议待确认
    const currentHandoff = (await assistant.lifecycle.overview()).handoff!;
    const mainSession = (await repos.sessions.get(main.id))!;
    mainSession.state = 'thinking';
    await repos.sessions.save(mainSession);
    const busyRes = await assistant.lifecycle.handleLarkCardAction({
      value: { action: LARK_LIFECYCLE_HANDOFF_ACTION, handoff_id: currentHandoff.id, decision: 'confirm' },
      operatorOpenId: 'ou_e2e_owner',
      operatorName: 'Owner'
    });
    expect(busyRes?.type).toBe('warning');
    expect(busyRes?.card).toBeUndefined();
    expect(assistant.lifecycle.getHandoff(currentHandoff.id).state).toBe('proposed');

    // 验证 Web 端取消交接后反向异步 PATCH 锁定飞书卡片
    mainSession.state = 'idle';
    await repos.sessions.save(mainSession);
    assistant.lifecycle.cancelHandoff(currentHandoff.id, { source: 'web', actor: 'WebUser' });
    await assistant.lifecycle.settle();
    expect(fetcher.mock.calls.some(([url, init]) =>
      String(url).includes('/open-apis/im/v1/messages/om_e2e_1') && init?.method === 'PATCH'
    )).toBe(true);
  });

  it('renders bilingual lifecycle handover confirm & resolved cards with valid source badge and zero CJK leak in en-US', () => {
    const sampleHandoff = {
      id: 'ahand_bilingual',
      state: 'proposed' as const,
      trigger: 'threshold' as const,
      fromCatId: 'acat_1',
      fromSessionId: 'ses_main',
      successorName: 'Milo',
      metrics: {
        rounds: 120,
        totalTurns: 1250,
        compactions: 4,
        events: 4213,
        contextPercent: 18,
        totalTokens: 4_507_000_000,
        totalCostUsd: 38.4,
        openNotes: 2,
        closedNotes: 5,
        archivedNotes: 10,
        uptimeDays: 14.5,
        computedAt: '2026-12-20T08:00:00.000Z'
      },
      reasons: [
        { metric: 'totalTokens' as const, level: 'handoff' as const, value: 4_507_000_000, threshold: 1_000_000_000 },
        { metric: 'totalTurns' as const, level: 'handoff' as const, value: 1250, threshold: 1000 }
      ],
      steps: [],
      createdAt: '2026-12-20T08:00:00.000Z',
      updatedAt: '2026-12-20T08:00:00.000Z'
    };
    const cat = { name: 'Milo', generation: 2, lifeStage: 'elder' as const };

    const enConfirm = buildLifecycleHandoffConfirmCard({
      handoff: sampleHandoff,
      cat,
      cardId: 'hcard_en',
      webBaseUrl: 'http://127.0.0.1:4310',
      locale: 'en-US'
    });
    const enConfirmJson = JSON.stringify(enConfirm);
    expect(enConfirmJson).toContain('task_source_badge');
    expect(enConfirmJson).toContain('Hand Over Now');
    expect(enConfirmJson).toContain('4507.0m');
    expect(CJK_RE.test(enConfirmJson)).toBe(false);

    const enResolved = buildLifecycleHandoffResolvedCard({
      handoff: { ...sampleHandoff, state: 'done', toSessionId: 'ses_next', completedAt: '2026-12-20T08:10:00.000Z' },
      cat,
      toCat: { name: 'Milo', generation: 3 },
      source: 'lark',
      actor: 'Alice',
      webBaseUrl: 'http://127.0.0.1:4310',
      locale: 'en-US'
    });
    const enResolvedJson = JSON.stringify(enResolved);
    expect(enResolvedJson).toContain('task_source_badge');
    expect(enResolvedJson).toContain('Main Session Handover Completed');
    expect(CJK_RE.test(enResolvedJson)).toBe(false);

    const zhConfirmJson = JSON.stringify(buildLifecycleHandoffConfirmCard({
      handoff: sampleHandoff,
      cat: { name: '橘座', generation: 2, lifeStage: 'elder' },
      cardId: 'hcard_zh',
      remind: true,
      locale: 'zh-CN'
    }));
    expect(zhConfirmJson).toContain('再次提醒');
    expect(zhConfirmJson).toContain('立即交接');
    expect(zhConfirmJson).toContain('这次跳过');
    expect(zhConfirmJson).toContain('最近 10 轮不再提醒');
    expect(zhConfirmJson).toContain('不会丢失记忆');
    expect(zhConfirmJson).toContain('4507.0m');

    // Elder per-turn card + resolved (skipped/snoozed) bilingual check & zero CJK in en-US
    const enElderCard = buildLifecycleElderNagCard({
      cat: { id: 'acat_1', sessionId: 'ses_main', name: 'Milo', generation: 2, lifeStage: 'elder', peakAgeScore: 0.92 },
      metrics: sampleHandoff.metrics,
      reasons: sampleHandoff.reasons,
      cardId: 'hcard_elder_en',
      webBaseUrl: 'http://127.0.0.1:4310',
      locale: 'en-US'
    });
    const enElderJson = JSON.stringify(enElderCard);
    expect(enElderJson).toContain('Hand Over Now');
    expect(enElderJson).toContain('Skip This Turn');
    expect(enElderJson).toContain('Snooze 10 Owner Turns');
    expect(enElderJson).toContain('No memory lost');
    expect(CJK_RE.test(enElderJson)).toBe(false);

    const enSnoozedJson = JSON.stringify(buildLifecycleElderNagResolvedCard({
      outcome: 'snoozed',
      sessionId: 'ses_main',
      windowTurns: 10,
      source: 'lark',
      actor: 'Alice',
      reasons: sampleHandoff.reasons,
      webBaseUrl: 'http://127.0.0.1:4310',
      locale: 'en-US'
    }));
    expect(enSnoozedJson).toContain('Snoozed for 10 Owner Turns');
    expect(CJK_RE.test(enSnoozedJson)).toBe(false);
  });

  it('classifies owner-initiated vs system/automatic turns accurately with configurable emoji & regex options', () => {
    // Owner-initiated turns
    expect(isOwnerInitiatedTurn(undefined)).toBe(true);
    expect(isOwnerInitiatedTurn(null)).toBe(true);
    expect(isOwnerInitiatedTurn('')).toBe(true);
    expect(isOwnerInitiatedTurn('web')).toBe(true);
    expect(isOwnerInitiatedTurn('cli')).toBe(true);
    expect(isOwnerInitiatedTurn('api')).toBe(true);
    expect(isOwnerInitiatedTurn('lark')).toBe(true);
    expect(isOwnerInitiatedTurn('feishu')).toBe(true);
    expect(isOwnerInitiatedTurn('explicit')).toBe(true);
    expect(isOwnerInitiatedTurn('board-mention')).toBe(true);
    expect(isOwnerInitiatedTurn('lark-avatar')).toBe(true);
    expect(isOwnerInitiatedTurn('lark-avatar:wake_01')).toBe(true);

    // Pure system / automatic turns excluded
    for (const origin of [
      'injected',
      'schedule',
      'maintenance',
      'handoff',
      'assistant_reply',
      'assistant_reply:cat',
      'assistant_answer',
      'assistant_answer:cat',
      'assistant-supervision',
      'recovery',
      'system',
      'webhook',
      'sources-router',
      'watch',
      'ask_user_question_answer',
      'confirm_action_interaction',
      'output_plugin_interaction:confirm_action',
      'output-plugin:custom',
      'unknown_future_system_origin'
    ]) {
      expect(isOwnerInitiatedTurn(origin), `Expected ${origin} to be excluded`).toBe(false);
    }

    // Default & configurable emoji / regex origins
    expect(isOwnerInitiatedTurn('emoji')).toBe(true);
    expect(isOwnerInitiatedTurn('emoji', { countEmojiTurns: false })).toBe(false);
    expect(isOwnerInitiatedTurn('regex')).toBe(false);
    expect(isOwnerInitiatedTurn('regex', { countRegexTurns: true })).toBe(true);

    const mixedTasks = [
      { status: 'completed', origin: undefined, createdAt: '2026-12-20T00:00:00Z', prompt: 'web 1' },
      { status: 'completed', origin: 'explicit', createdAt: '2026-12-20T00:01:00Z', prompt: 'lark @' },
      { status: 'completed', origin: 'lark-avatar:wake_1', createdAt: '2026-12-20T00:02:00Z', prompt: 'avatar wake' },
      { status: 'completed', origin: 'emoji', createdAt: '2026-12-20T00:03:00Z', prompt: 'reaction' },
      { status: 'completed', origin: 'regex', createdAt: '2026-12-20T00:04:00Z', prompt: 'regex auto' },
      { status: 'completed', origin: 'injected', createdAt: '2026-12-20T00:05:00Z', prompt: 'supervision' },
      { status: 'completed', origin: 'schedule', createdAt: '2026-12-20T00:06:00Z', prompt: 'cron' },
      { status: 'completed', origin: 'maintenance', createdAt: '2026-12-20T00:07:00Z', prompt: 'tidy' },
      { status: 'completed', origin: 'handoff', createdAt: '2026-12-20T00:08:00Z', prompt: 'briefing' },
      { status: 'completed', origin: 'assistant_reply', createdAt: '2026-12-20T00:09:00Z', prompt: 'rework' },
      { status: 'queued', origin: undefined, createdAt: '2026-12-20T00:10:00Z', prompt: 'not executed yet' },
      { status: 'cancelled', origin: undefined, createdAt: '2026-12-20T00:11:00Z', prompt: 'cancelled' }
    ];
    expect(countOwnerTurns(mixedTasks)).toBe(4);
    expect(countOwnerTurns(mixedTasks, { countEmojiTurns: false, countRegexTurns: true })).toBe(4);
    expect(countOwnerTurns(mixedTasks, { countEmojiTurns: false, countRegexTurns: false })).toBe(3);

    // Pure system tasks yield 0 owner turns
    const pureSystemTasks = mixedTasks.filter(t => ['injected', 'schedule', 'maintenance', 'handoff', 'assistant_reply', 'regex'].includes(t.origin ?? ''));
    expect(countOwnerTurns(pureSystemTasks)).toBe(0);

    // Non-elder stage never prompts
    const adultNag = evaluateElderNag({
      cat: { id: 'acat_adult', lifeStage: 'adult', peakAgeScore: 0.3 },
      ownerTurns: 50,
      reasons: []
    });
    expect(adultNag.active).toBe(false);
    expect(adultNag.shouldPrompt).toBe(false);
  });

  it('enforces exact 10-owner-turn snooze window (system turns excluded, 11th owner turn resumes), persists across restart, and isolates per cat after handover', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agentdock-elder-nag-'));
    cleanupFns.push(() => rmSync(dir, { recursive: true, force: true }));
    const mainDbPath = join(dir, 'main.db');
    const assistantDbPath = join(dir, 'assistant.db');

    const repos = createRepositories(mainDbPath);
    cleanupFns.push(() => repos.close());
    const runtime = createMockRuntime(repos);

    const assistant1 = new AssistantService({
      databaseUrl: assistantDbPath,
      runtime: runtime as never,
      repos
    });
    await assistant1.initialize();
    assistant1.start();
    const main = await assistant1.createMainSession({ agentId: 'codex', cwd: '/tmp', name: '雪球' });

    // 1) Non-elder session: shouldPrompt is false
    expect((await assistant1.lifecycle.light()).elderNag?.shouldPrompt).toBe(false);

    // 2) Push cat into elder stage via totalTokens threshold (1000m)
    await repos.usage.save({
      id: makeId('tu'),
      sessionId: main.id,
      agentId: 'codex',
      cwd: '/tmp',
      inputTokens: 1_200_000_000,
      outputTokens: 100_000_000,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      thoughtTokens: 0,
      totalTokens: 1_300_000_000,
      source: 'acp',
      createdAt: now()
    });
    // Seed 5 initial owner turns
    for (let i = 0; i < 5; i++) {
      await runtime.dispatch(main.id, `owner init ${i}`, 'queue');
    }
    const elderOverview = await assistant1.lifecycle.overview();
    expect(elderOverview.cat?.lifeStage).toBe('elder');
    expect(elderOverview.elderNag).toMatchObject({
      active: true,
      shouldPrompt: true,
      snoozed: false,
      remainingSnoozeTurns: 0,
      ownerTurns: 5,
      windowTurns: DEFAULT_ELDER_NAG_SNOOZE_TURNS
    });

    // 3) User checks "最近 10 轮主人消息不再提醒" right before sending owner turn #6 (baseOwnerTurn = 5)
    const snoozed = await assistant1.lifecycle.snoozeElderNag({ turns: 10, source: 'web' });
    expect(snoozed.snooze.baseOwnerTurn).toBe(5);
    expect(snoozed.snooze.windowTurns).toBe(10);
    expect(snoozed.elderNag).toMatchObject({
      shouldPrompt: false,
      snoozed: true,
      remainingSnoozeTurns: 10
    });

    // Send turn #1 of 10 (the skipped turn) through turn #5 of 10
    for (let i = 1; i <= 5; i++) {
      await runtime.dispatch(main.id, `owner silent ${i}`, 'queue', undefined, undefined, i % 2 === 0 ? 'explicit' : undefined);
    }
    // Interleave 20 system/automated turns (injected, schedule, maintenance, handoff, assistant_reply, regex) -> MUST NOT consume budget!
    for (const origin of ['injected', 'schedule', 'maintenance', 'handoff', 'assistant_reply', 'regex', 'schedule', 'injected']) {
      await runtime.dispatch(main.id, `sys ${origin}`, 'queue', undefined, undefined, origin);
    }
    const midLight = await assistant1.lifecycle.light();
    expect(midLight.elderNag).toMatchObject({
      shouldPrompt: false,
      snoozed: true,
      remainingSnoozeTurns: 5,
      ownerTurns: 10
    });

    // 4) Restart AssistantService on the SAME SQLite database -> remaining snooze turns MUST survive restart!
    assistant1.close();
    const assistant2 = new AssistantService({
      databaseUrl: assistantDbPath,
      runtime: runtime as never,
      repos
    });
    cleanupFns.push(() => assistant2.close());
    await assistant2.initialize();
    assistant2.start();

    const afterRestart = await assistant2.lifecycle.overview();
    expect(afterRestart.elderNag).toMatchObject({
      shouldPrompt: false,
      snoozed: true,
      remainingSnoozeTurns: 5,
      ownerTurns: 10
    });

    // Send owner turns #6..#9 of 10 -> still silent before #10!
    for (let i = 6; i <= 9; i++) {
      await runtime.dispatch(main.id, `owner silent ${i}`, 'queue', undefined, undefined, i === 8 ? 'emoji' : 'lark-avatar:wake_9');
      const state = (await assistant2.lifecycle.light()).elderNag!;
      expect(state.snoozed).toBe(true);
      expect(state.shouldPrompt).toBe(false);
      expect(state.remainingSnoozeTurns).toBe(10 - i);
    }

    // Send owner turn #10 of 10 -> after turn #10 executes, ownerTurns = 15 = base(5) + 10 -> BEFORE turn #11 shouldPrompt RESTORES!
    await runtime.dispatch(main.id, 'owner silent 10', 'queue');
    const beforeTurn11 = (await assistant2.lifecycle.overview()).elderNag!;
    expect(beforeTurn11).toMatchObject({
      active: true,
      shouldPrompt: true,
      snoozed: false,
      remainingSnoozeTurns: 0,
      ownerTurns: 15
    });

    // 5) Re-snooze and then perform full handover -> Gen 2 cat is isolated & fresh (not elder, not snoozed)
    await assistant2.lifecycle.snoozeElderNag({ turns: 10, source: 'web' });
    const prop = await assistant2.lifecycle.proposeHandoff({ trigger: 'user' });
    await assistant2.lifecycle.confirmHandoff(prop.id);
    await assistant2.lifecycle.settle();

    const gen2 = await assistant2.lifecycle.overview();
    expect(gen2.cat?.generation).toBe(2);
    expect(gen2.cat?.lifeStage).toBe('kitten');
    expect(gen2.elderNag).toMatchObject({
      active: false,
      shouldPrompt: false,
      snoozed: false,
      remainingSnoozeTurns: 0
    });
  });

  it('handles Lark elder per-turn nag, skip (without touching lastDismissedAt), 10-turn snooze suppression across Web & Lark, concurrent idempotency, and API auth', async () => {
    const repos = createRepositories(':memory:');
    cleanupFns.push(() => repos.close());
    const runtime = createMockRuntime(repos);
    const assistant = new AssistantService({
      databaseUrl: ':memory:',
      runtime: runtime as never,
      repos
    });
    cleanupFns.push(() => assistant.close());
    await assistant.initialize();
    const main = await assistant.createMainSession({ agentId: 'codex', cwd: '/tmp', name: '麻薯' });

    const sentHandoffCards: any[] = [];
    const sentElderCards: any[] = [];
    assistant.lifecycle.setLarkPort({
      sendHandoffCard: vi.fn(async input => {
        sentHandoffCards.push(input);
        return { appId: 'cli_a', chatId: 'oc_1', messageId: `om_h_${sentHandoffCards.length}`, cardId: input.cardId };
      }),
      updateHandoffCard: vi.fn(async () => undefined),
      sendElderNagCard: vi.fn(async input => {
        sentElderCards.push(input);
        return { appId: 'cli_a', chatId: 'oc_1', messageId: `om_e_${sentElderCards.length}`, cardId: input.cardId };
      })
    });

    // Push into elder stage
    await repos.usage.save({
      id: makeId('tu'),
      sessionId: main.id,
      agentId: 'codex',
      cwd: '/tmp',
      inputTokens: 1_100_000_000,
      outputTokens: 50_000_000,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      thoughtTokens: 0,
      totalTokens: 1_150_000_000,
      source: 'acp',
      createdAt: now()
    });
    const cat = (await assistant.lifecycle.overview()).cat!;
    expect(cat.lifeStage).toBe('elder');

    // 1) System / schedule / regex turns NEVER trigger Lark elder nag card
    for (const origin of ['injected', 'schedule', 'maintenance', 'handoff', 'regex']) {
      const task = await runtime.dispatch(main.id, `sys ${origin}`, 'queue', undefined, undefined, origin);
      const res = await assistant.lifecycle.notifyLarkElderTurn({ sessionId: main.id, taskId: task.id, origin });
      expect(res).toEqual({ sent: false, reason: 'non_owner_turn' });
    }
    expect(sentElderCards).toHaveLength(0);

    // 2) Owner turn triggers Lark elder nag card once (duplicate taskId call is idempotent!)
    const ownerTurn1 = await runtime.dispatch(main.id, 'owner lark msg 1', 'queue', undefined, undefined, 'explicit');
    expect(await assistant.lifecycle.notifyLarkElderTurn({ sessionId: main.id, taskId: ownerTurn1.id, origin: 'explicit' })).toEqual({ sent: true });
    expect(await assistant.lifecycle.notifyLarkElderTurn({ sessionId: main.id, taskId: ownerTurn1.id, origin: 'explicit' })).toEqual({ sent: false, reason: 'duplicate' });
    expect(sentElderCards).toHaveLength(1);

    // 3) Create open proposed handoff -> Lark "skip" does NOT cancel handoff or write lastDismissedAt!
    const proposal = await assistant.lifecycle.proposeHandoff({ trigger: 'threshold' });
    await assistant.lifecycle.settle();
    expect(sentHandoffCards).toHaveLength(1);

    const skipRes = await assistant.lifecycle.handleLarkCardAction({
      value: { action: LARK_LIFECYCLE_HANDOFF_ACTION, handoff_id: proposal.id, cat_id: cat.id, decision: 'skip' },
      operatorOpenId: 'ou_owner',
      operatorName: 'Owner'
    });
    expect(skipRes?.type).toBe('info');
    expect(skipRes?.card).toBeTruthy();
    expect(assistant.lifecycle.getHandoff(proposal.id).state).toBe('proposed');
    expect((await assistant.lifecycle.overview()).alerts.lastDismissedAt).toBeUndefined();

    // 4) Concurrent/repeat "snooze_10" callbacks on Lark are idempotent & monotonic
    const [sn1, sn2] = await Promise.all([
      assistant.lifecycle.handleLarkCardAction({
        value: { action: LARK_LIFECYCLE_HANDOFF_ACTION, cat_id: cat.id, decision: 'snooze_10' },
        operatorOpenId: 'ou_owner',
        operatorName: 'Owner'
      }),
      assistant.lifecycle.handleLarkCardAction({
        value: { action: LARK_LIFECYCLE_HANDOFF_ACTION, cat_id: cat.id, decision: 'snooze_10' },
        operatorOpenId: 'ou_owner',
        operatorName: 'Owner'
      })
    ]);
    expect(sn1?.type).toBe('info');
    expect(sn2?.type).toBe('info');
    expect(JSON.stringify(sn1?.card)).toContain('免打扰');

    // Web AND Lark both see snoozed=true, remaining=10
    expect((await assistant.lifecycle.light()).elderNag).toMatchObject({
      snoozed: true,
      shouldPrompt: false,
      remainingSnoozeTurns: 10
    });

    // Next 10 owner turns in Lark stay COMPLETELY SILENT (no elder cards sent!), 11th resumes!
    for (let i = 1; i <= 10; i++) {
      const t = await runtime.dispatch(main.id, `snoozed lark ${i}`, 'queue', undefined, undefined, 'explicit');
      const res = await assistant.lifecycle.notifyLarkElderTurn({ sessionId: main.id, taskId: t.id, origin: 'explicit' });
      expect(res, `Turn ${i} of 10 should stay snoozed`).toEqual({ sent: false, reason: 'snoozed' });
    }
    expect(sentElderCards).toHaveLength(1);

    // 11th owner turn restores Lark elder nag card!
    const ownerTurn11 = await runtime.dispatch(main.id, 'lark turn 11 resumes', 'queue', undefined, undefined, 'explicit');
    expect(await assistant.lifecycle.notifyLarkElderTurn({ sessionId: main.id, taskId: ownerTurn11.id, origin: 'explicit' })).toEqual({ sent: true });
    expect(sentElderCards).toHaveLength(2);

    // 5) Route auth: POST /api/assistant/lifecycle/nag/snooze rejects agent calls (`from`) with 403 and accepts user calls
    const app = Fastify();
    cleanupFns.push(() => app.close());
    registerLifecycleRoutes(app, assistant);

    const agentRes = await app.inject({
      method: 'POST',
      url: '/api/assistant/lifecycle/nag/snooze',
      payload: { turns: 10, from: main.id }
    });
    expect(agentRes.statusCode).toBe(403);

    const userRes = await app.inject({
      method: 'POST',
      url: '/api/assistant/lifecycle/nag/snooze',
      payload: { turns: 10 }
    });
    expect(userRes.statusCode).toBe(200);
    expect(userRes.json().elderNag).toMatchObject({ snoozed: true, remainingSnoozeTurns: 10, shouldPrompt: false });

    // Also verify parseLifecycleHandoffCardAction parses standalone cat_id cards with skip/snooze_10/confirm
    expect(parseLifecycleHandoffCardAction({
      action: LARK_LIFECYCLE_HANDOFF_ACTION,
      cat_id: cat.id,
      decision: 'snooze_10'
    })).toEqual({ catId: cat.id, decision: 'snooze_10' });

    // Proactive Lark proposal reminder is ALSO suppressed while snoozed!
    assistant.lifecycle.cancelHandoff(proposal.id);
    const secondProposal = await assistant.lifecycle.proposeHandoff({ trigger: 'threshold' });
    await assistant.lifecycle.settle();
    expect(secondProposal.state).toBe('proposed');
    expect(sentHandoffCards).toHaveLength(1); // still 1, suppressed while snoozed!
  });
});
