import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { USAGE_OTHER_MODEL_KEY, USAGE_UNRECORDED_MODEL_KEY } from '@agent-dock/agent-dock-shared';
import { computeTps, createRepositories } from './index.js';

const here = dirname(fileURLToPath(import.meta.url));

describe('turn_usage 统计仓储', () => {
  it('usage.ts 不包含硬编码字面量「默认模型」', () => {
    const source = readFileSync(join(here, 'usage.ts'), 'utf8');
    expect(source).not.toContain('默认模型');
  });

  it('按 (sessionId, requestId) 幂等写入，原 model 为空时允许安全补写，并准确计算单轮与会话级 TPS / effectiveModel', async () => {
    const repos = createRepositories(':memory:');
    try {
      await repos.sessions.save({
        id: 'ses_1', agentId: 'codex', state: 'idle', cwd: '/repo/alpha', model: 'gpt-5',
        permissionMode: 'full-trust', runId: 'run_1', createdAt: '2026-11-20T01:00:00.000Z', updatedAt: '2026-11-20T01:00:00.000Z'
      });

      const first = await repos.usage.save({
        id: 'u_1', sessionId: 'ses_1', taskId: 'task_1', requestId: 'req_1',
        agentId: 'codex', cwd: '/repo/alpha', model: 'gpt-5',
        inputTokens: 1000, outputTokens: 200, cacheReadTokens: 500, cacheWriteTokens: 0, thoughtTokens: 100, totalTokens: 1800,
        costUsd: 0.012, durationMs: 10_000, generationMs: 5_000, ttftMs: 400,
        source: 'acp', createdAt: '2026-11-20T02:00:00.000Z'
      });
      expect(first).toBe(true);

      // 已有非空 model 时重复 requestId 幂等忽略，绝不覆盖
      const dup = await repos.usage.save({
        id: 'u_1_dup', sessionId: 'ses_1', taskId: 'task_1', requestId: 'req_1',
        agentId: 'codex', cwd: '/repo/alpha', model: 'other-model',
        inputTokens: 9999, outputTokens: 9999, cacheReadTokens: 0, cacheWriteTokens: 0, thoughtTokens: 0, totalTokens: 19998,
        source: 'acpx-backfill', createdAt: '2026-11-20T02:00:00.000Z'
      });
      expect(dup).toBe(false);

      // 原 model 为 NULL 时，相同 (sessionId, requestId) 携带真实 model 允许补写
      await repos.usage.save({
        id: 'u_2', sessionId: 'ses_1', taskId: 'task_2', requestId: 'req_2',
        agentId: 'codex', cwd: '/repo/alpha', model: null,
        inputTokens: 500, outputTokens: 400, cacheReadTokens: 1000, cacheWriteTokens: 0, thoughtTokens: 0, totalTokens: 1900,
        costUsd: 0.008, durationMs: 8_000, generationMs: 4_000, ttftMs: 300,
        source: 'acp', createdAt: '2026-11-20T03:00:00.000Z'
      });
      const patched = await repos.usage.save({
        id: 'u_2_patch', sessionId: 'ses_1', taskId: 'task_2', requestId: 'req_2',
        agentId: 'codex', cwd: '/repo/alpha', model: 'gpt-5',
        inputTokens: 500, outputTokens: 400, cacheReadTokens: 1000, cacheWriteTokens: 0, thoughtTokens: 0, totalTokens: 1900,
        source: 'acpx-backfill', createdAt: '2026-11-20T03:00:00.000Z'
      });
      expect(patched).toBe(true);

      const detail = await repos.usage.getSessionUsage('ses_1');
      expect(detail.totals.totalTokens).toBe(3700);
      expect(detail.totals.inputTokens).toBe(1500);
      expect(detail.totals.outputTokens).toBe(600);
      expect(detail.totals.thoughtTokens).toBe(100);
      expect(detail.totals.cacheReadTokens).toBe(1500);
      expect(detail.totals.costUsd).toBeCloseTo(0.02, 6);
      expect(detail.totals.turnCount).toBe(2);
      expect(detail.totals.avgTps).toBe(66.7);
      expect(detail.totals.lastTps).toBe(100);
      expect(detail.effectiveModel).toBe('gpt-5');
      expect(detail.turns).toHaveLength(2);
      expect(detail.turns[0]!.model).toBe('gpt-5');
      expect(detail.turns[1]!.model).toBe('gpt-5');
      expect(detail.turns[0]!.tps).toBe(40);
      expect(detail.turns[1]!.tps).toBe(100);
    } finally {
      repos.close();
    }
  });

  it('支持时间范围筛选与按项目/Agent/会话/模型多维聚合', async () => {
    const repos = createRepositories(':memory:');
    try {
      await repos.projects.ensure('/repo/alpha');
      await repos.projects.ensure('/repo/beta');
      await repos.sessions.save({
        id: 'ses_a', agentId: 'claude', state: 'idle', cwd: '/repo/alpha', model: 'claude-opus',
        permissionMode: 'full-trust', runId: 'run_a', createdAt: '2026-11-18T10:00:00.000Z', updatedAt: '2026-11-18T10:00:00.000Z'
      });
      await repos.sessions.saveTitles('ses_a', { customTitle: '架构改造' });
      await repos.sessions.save({
        id: 'ses_b', agentId: 'antigravity', state: 'idle', cwd: '/repo/beta', model: 'gemini-4-neon',
        permissionMode: 'full-trust', runId: 'run_b', createdAt: '2026-11-23T10:00:00.000Z', updatedAt: '2026-11-23T10:00:00.000Z'
      });

      await repos.usage.save({
        id: 'u_a', sessionId: 'ses_a', requestId: 'r_a', agentId: 'claude', cwd: '/repo/alpha', model: 'claude-opus',
        inputTokens: 100, outputTokens: 200, cacheReadTokens: 700, cacheWriteTokens: 0, thoughtTokens: 0, totalTokens: 1000,
        costUsd: 0.5, generationMs: 2000, source: 'acp', createdAt: '2026-11-18T10:05:00.000Z'
      });
      await repos.usage.save({
        id: 'u_b', sessionId: 'ses_b', requestId: 'r_b', agentId: 'antigravity', cwd: '/repo/beta', model: 'gemini-4-neon',
        inputTokens: 300, outputTokens: 600, cacheReadTokens: 100, cacheWriteTokens: 0, thoughtTokens: 200, totalTokens: 1200,
        costUsd: null, generationMs: 4000, source: 'acp', createdAt: '2026-11-23T10:05:00.000Z'
      });

      const allSummary = await repos.usage.summary();
      expect(allSummary.totals.totalTokens).toBe(2200);
      expect(allSummary.totals.sessionCount).toBe(2);
      expect(allSummary.daily).toHaveLength(2);

      const recentOnly = await repos.usage.summary({ from: '2026-11-22T00:00:00.000Z' });
      expect(recentOnly.totals.totalTokens).toBe(1200);
      expect(recentOnly.totals.sessionCount).toBe(1);

      const byProject = await repos.usage.breakdown('project');
      expect(byProject.items.map(i => [i.label, i.totals.totalTokens])).toEqual([
        ['beta', 1200],
        ['alpha', 1000]
      ]);

      const byAgent = await repos.usage.breakdown('agent');
      expect(byAgent.items.map(i => [i.key, i.totals.totalTokens])).toEqual([
        ['antigravity', 1200],
        ['claude', 1000]
      ]);
      expect(byAgent.items[0]!.modelMix).toEqual([
        { key: 'gemini-4-neon', label: 'Gemini 4 Neon', totalTokens: 1200, kind: 'item' }
      ]);

      const bySession = await repos.usage.breakdown('session');
      expect(bySession.items[1]!.label).toBe('架构改造');

      const byModel = await repos.usage.breakdown('model');
      expect(byModel.items.map(i => ({ key: i.key, modelKey: i.modelKey, label: i.label, agentId: i.agentId, model: i.model }))).toEqual([
        { key: 'gemini-4-neon', modelKey: 'gemini-4-neon', label: 'Gemini 4 Neon', agentId: 'antigravity', model: 'gemini-4-neon' },
        { key: 'claude-opus', modelKey: 'claude-opus', label: 'Claude Opus', agentId: 'claude', model: 'claude-opus' }
      ]);

      expect(computeTps(0, 1000)).toBeNull();
      expect(computeTps(100, 0)).toBeNull();
      expect(computeTps(769, 6049)).toBe(127.1);
    } finally {
      repos.close();
    }
  });

  it('按单轮口径归一化计算缓存命中率（兼容分离式 ACP、包含式 Sidecar 混合聚合与无缓存降级）', async () => {
    const repos = createRepositories(':memory:');
    try {
      await repos.sessions.save({
        id: 'ses_mix', agentId: 'claude', state: 'idle', cwd: '/repo/mix', model: 'claude-opus',
        permissionMode: 'full-trust', runId: 'run_mix', createdAt: '2026-11-24T01:00:00.000Z', updatedAt: '2026-11-24T01:00:00.000Z'
      });
      await repos.sessions.save({
        id: 'ses_nocache', agentId: 'cursor', state: 'idle', cwd: '/repo/nocache', model: 'cursor-default',
        permissionMode: 'full-trust', runId: 'run_nc', createdAt: '2026-11-24T01:00:00.000Z', updatedAt: '2026-11-24T01:00:00.000Z'
      });

      await repos.usage.save({
        id: 'u_mix_1', sessionId: 'ses_mix', requestId: 'req_m1', agentId: 'claude', cwd: '/repo/mix', model: 'claude-opus',
        inputTokens: 100, outputTokens: 50, cacheReadTokens: 850, cacheWriteTokens: 50, thoughtTokens: 0, totalTokens: 1050,
        source: 'acp', createdAt: '2026-11-24T02:00:00.000Z'
      });
      await repos.usage.save({
        id: 'u_mix_2', sessionId: 'ses_mix', requestId: 'req_m2', agentId: 'codex', cwd: '/repo/mix', model: 'gpt-5',
        inputTokens: 900, outputTokens: 210, cacheReadTokens: 300, cacheWriteTokens: 0, thoughtTokens: 60, totalTokens: 1110,
        source: 'herder-sidecar:codex-jsonl', createdAt: '2026-11-24T03:00:00.000Z'
      });
      await repos.usage.save({
        id: 'u_nc_1', sessionId: 'ses_nocache', requestId: 'req_nc1', agentId: 'cursor', cwd: '/repo/nocache', model: 'cursor-default',
        inputTokens: 500, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0, thoughtTokens: 0, totalTokens: 600,
        source: 'acp', createdAt: '2026-11-24T04:00:00.000Z'
      });

      const mixDetail = await repos.usage.getSessionUsage('ses_mix');
      expect(mixDetail.totals.totalInputTokens).toBe(1900);
      expect(mixDetail.totals.cacheHitRate).toBe(60.5);
      expect(mixDetail.turns[0]!.cacheHitRate).toBe(85);
      expect(mixDetail.turns[1]!.cacheHitRate).toBe(33.3);

      const noCacheDetail = await repos.usage.getSessionUsage('ses_nocache');
      expect(noCacheDetail.totals.cacheHitRate).toBeNull();
      expect(noCacheDetail.turns[0]!.cacheHitRate).toBeNull();

      const summary = await repos.usage.summary();
      expect(summary.totals.totalInputTokens).toBe(2400);
      expect(summary.totals.cacheHitRate).toBe(47.9);
      expect(summary.daily[0]!.cacheHitRate).toBe(47.9);

      const byAgent = await repos.usage.breakdown('agent');
      const byAgentMap = new Map(byAgent.items.map(item => [item.key, item.totals]));
      expect(byAgentMap.get('claude')?.cacheHitRate).toBe(85);
      expect(byAgentMap.get('codex')?.cacheHitRate).toBe(33.3);
      expect(byAgentMap.get('cursor')?.cacheHitRate).toBeNull();
    } finally {
      repos.close();
    }
  });

  it('按模型聚合将 NULL/空串 跨 Agent 合并为单一 __unrecorded__，同款模型跨渠道/变体合并并保留 children 拆分', async () => {
    const repos = createRepositories(':memory:');
    try {
      await repos.agents.save({
        id: 'cc-ark',
        name: 'Claude Code（Ark）',
        command: 'claude',
        args: [],
        protocol: 'acp',
        cwd: '/repo/ark',
        env: {},
        permissionMode: 'full-trust',
        timeout: 600,
        capabilities: { pause: false, resume: true },
        builtin: false
      });
      await repos.agents.save({
        id: 'trae',
        name: 'Trae',
        command: 'traecli',
        args: [],
        protocol: 'acp',
        cwd: '/repo/trae',
        env: {},
        permissionMode: 'full-trust',
        timeout: 600,
        capabilities: { pause: false, resume: true },
        builtin: true
      });

      // NULL 与空白模型来自不同 Agent -> 跨 Agent 合并为 1 项 __unrecorded__，children 按 Agent 拆分
      await repos.usage.save({
        id: 'u_trae_1', sessionId: 'ses_trae', requestId: 'req_t1', agentId: 'trae', cwd: '/repo/trae', model: null,
        inputTokens: 1000, outputTokens: 200, cacheReadTokens: 0, cacheWriteTokens: 0, thoughtTokens: 0, totalTokens: 1200,
        costUsd: null, source: 'acp', createdAt: '2026-12-10T02:00:00.000Z'
      });
      await repos.usage.save({
        id: 'u_ark_1', sessionId: 'ses_ark', requestId: 'req_a1', agentId: 'cc-ark', cwd: '/repo/ark', model: '   ',
        inputTokens: 300, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0, thoughtTokens: 0, totalTokens: 400,
        costUsd: 123.24, source: 'acp', createdAt: '2026-12-10T02:05:00.000Z'
      });

      // 同款模型 3 种写法跨渠道/变体/Agent -> 合并为 1 项 claude-opus-5-5
      await repos.usage.save({
        id: 'u_opus_1', sessionId: 'ses_ark', requestId: 'req_o1', agentId: 'cc-ark', cwd: '/repo/ark', model: 'cpa/claude-opus-5-5',
        inputTokens: 500, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0, thoughtTokens: 0, totalTokens: 600,
        costUsd: 2.0, source: 'acp', createdAt: '2026-12-10T03:00:00.000Z'
      });
      await repos.usage.save({
        id: 'u_opus_2', sessionId: 'ses_ark', requestId: 'req_o2', agentId: 'cc-ark', cwd: '/repo/ark', model: 'cpa/claude-opus-5-5[1m]',
        inputTokens: 400, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0, thoughtTokens: 0, totalTokens: 500,
        costUsd: 1.5, source: 'acp', createdAt: '2026-12-10T03:05:00.000Z'
      });
      await repos.usage.save({
        id: 'u_opus_3', sessionId: 'ses_trae', requestId: 'req_o3', agentId: 'trae', cwd: '/repo/trae', model: 'claude-opus-5-5',
        inputTokens: 200, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0, thoughtTokens: 0, totalTokens: 300,
        costUsd: 0, source: 'acp', createdAt: '2026-12-10T03:10:00.000Z'
      });

      const byModel = await repos.usage.breakdown('model');
      expect(byModel.items).toHaveLength(2);

      const unrecorded = byModel.items.find(i => i.modelKey === USAGE_UNRECORDED_MODEL_KEY);
      expect(unrecorded).toBeDefined();
      expect(unrecorded!.unrecorded).toBe(true);
      expect(unrecorded!.totals.totalTokens).toBe(1600);
      expect(unrecorded!.totals.costUsd).toBeCloseTo(123.24, 5);
      expect(unrecorded!.agents?.map(a => a.agentId)).toEqual(['trae', 'cc-ark']);
      expect(unrecorded!.children).toHaveLength(2);
      expect(unrecorded!.children?.find(c => c.agentId === 'cc-ark')?.totals.costUsd).toBeCloseTo(123.24, 5);

      const opus = byModel.items.find(i => i.modelKey === 'claude-opus-5-5');
      expect(opus).toBeDefined();
      expect(opus!.label).toBe('Claude Opus 5.5');
      expect(opus!.totals.totalTokens).toBe(1400);
      expect(opus!.rawModels).toEqual(['claude-opus-5-5', 'cpa/claude-opus-5-5', 'cpa/claude-opus-5-5[1m]']);
      expect(opus!.children).toHaveLength(2);
      expect(opus!.children!.map(c => [c.route ?? 'direct', c.agentId, c.totals.totalTokens])).toEqual([
        ['cpa', 'cc-ark', 1100],
        ['direct', 'trae', 300]
      ]);

      // modelKey 过滤（规范化键与 __unrecorded__）+ 原 model 精确匹配互不干扰
      const byModelKeyOpus = await repos.usage.summary({ modelKey: 'claude-opus-5-5' });
      expect(byModelKeyOpus.totals.totalTokens).toBe(1400);
      expect(byModelKeyOpus.totals.turnCount).toBe(3);

      const byModelKeyUnrec = await repos.usage.summary({ modelKey: USAGE_UNRECORDED_MODEL_KEY });
      expect(byModelKeyUnrec.totals.totalTokens).toBe(1600);
      expect(byModelKeyUnrec.totals.turnCount).toBe(2);

      const byExactModel = await repos.usage.summary({ model: 'cpa/claude-opus-5-5' });
      expect(byExactModel.totals.totalTokens).toBe(600);
      expect(byExactModel.totals.turnCount).toBe(1);

      // backfillSessionModel 仅更新 NULL 行，绝不覆盖已有非空 model
      expect(await repos.usage.listSessionIdsWithMissingModel()).toEqual(expect.arrayContaining(['ses_trae', 'ses_ark']));
      const updatedTrae = await repos.usage.backfillSessionModel('ses_trae', 'workbuddy/deepseek-v4.1-flash');
      expect(updatedTrae).toBe(1);
      const afterBackfill = await repos.usage.summary({ model: 'claude-opus-5-5' });
      expect(afterBackfill.totals.totalTokens).toBe(300);
    } finally {
      repos.close();
    }
  });

  it('insights 接口满足 PRD 契约：连续补零分桶、环比、Cross-filter、Top N 一致性与 TTFT P50/P90', async () => {
    const repos = createRepositories(':memory:');
    try {
      // 插入 8 个不同模型 + 1 个未记录模型，跨 7 天（2026-12-21 ~ 2026-12-27 本地时间），外加前 7 天 1 条数据用于环比
      const models = [
        { raw: 'gemini-4-neon', tokens: 7000, ttfts: [1000, 2000, 3000, 4000, 10000] },
        { raw: 'cpa/claude-opus-5-5', tokens: 6000, ttfts: [500, 1500] },
        { raw: 'workbuddy/deepseek-v4.1-flash', tokens: 5000, ttfts: [] },
        { raw: 'gpt-5-2', tokens: 4000, ttfts: [800] },
        { raw: 'gemini-helium', tokens: 3000, ttfts: [900] },
        { raw: 'qwen-3-coder', tokens: 2000, ttfts: [700] },
        { raw: 'kimi-k2.5', tokens: 1000, ttfts: [600] },
        { raw: null, tokens: 2500, ttfts: [1200] }
      ];

      // 前一周期（2026-12-16）1 条数据
      await repos.usage.save({
        id: 'u_prev', sessionId: 'ses_prev', requestId: 'req_prev', agentId: 'codex', cwd: '/repo/app',
        model: 'gemini-4-neon', inputTokens: 800, outputTokens: 200, cacheReadTokens: 0, cacheWriteTokens: 0, thoughtTokens: 0,
        totalTokens: 1000, durationMs: 2000, generationMs: 1000, ttftMs: 500,
        source: 'acp', createdAt: new Date(2026, 11, 16, 10, 0, 0).toISOString()
      });

      let idx = 0;
      for (const m of models) {
        const count = Math.max(1, m.ttfts.length);
        const perTurn = Math.floor(m.tokens / count);
        for (let i = 0; i < count; i += 1) {
          idx += 1;
          const isLast = i === count - 1;
          const turnTokens = isLast ? m.tokens - perTurn * (count - 1) : perTurn;
          await repos.usage.save({
            id: `u_cur_${idx}`,
            sessionId: `ses_${m.raw ?? 'null'}`,
            requestId: `req_cur_${idx}`,
            agentId: i % 2 === 0 ? 'antigravity' : 'codex',
            cwd: '/repo/app',
            model: m.raw,
            inputTokens: Math.round(turnTokens * 0.2),
            outputTokens: Math.round(turnTokens * 0.1),
            cacheReadTokens: Math.round(turnTokens * 0.7),
            cacheWriteTokens: 0,
            thoughtTokens: 0,
            totalTokens: turnTokens,
            durationMs: m.ttfts.length ? 4000 : null,
            generationMs: m.ttfts.length ? 2000 : null,
            ttftMs: m.ttfts[i] ?? null,
            source: 'acp',
            createdAt: new Date(2026, 11, 21 + (idx % 3), 14, 0, 0).toISOString()
          });
        }
      }

      // 1) 7 天范围：7 个连续日桶、含环比、含 7×24 热力图
      const weekInsights = await repos.usage.insights({ from: '2026-12-21', to: '2026-12-27', top: 5 });
      expect(weekInsights.range.granularity).toBe('day');
      expect(weekInsights.range.buckets).toEqual([
        '2026-12-21', '2026-12-22', '2026-12-23', '2026-12-24', '2026-12-25', '2026-12-26', '2026-12-27'
      ]);
      expect(weekInsights.kpis.spark).toHaveLength(7);
      expect(weekInsights.kpis.previous).not.toBeNull();
      expect(weekInsights.kpis.previous!.totalTokens).toBe(1000);
      expect(weekInsights.activity).not.toBeNull();
      expect(weekInsights.activity!.turns).toHaveLength(7);
      expect(weekInsights.activity!.turns[0]).toHaveLength(24);

      // share 之和 = 1 (±0.001)，且 Top 5 + Other + Unrecorded 一致
      const shareSum = weekInsights.composition.model.reduce((s, item) => s + item.share, 0);
      expect(shareSum).toBeCloseTo(1, 3);
      const compOther = weekInsights.composition.model.find(s => s.kind === 'other');
      expect(compOther?.key).toBe(USAGE_OTHER_MODEL_KEY);
      expect(compOther?.members?.map(m => m.key)).toEqual(['qwen-3-coder', 'kimi-k2.5']);
      // 未记录固定在 composition.model 最后一位、在 series.byModel 第一位（堆叠最底层）
      expect(weekInsights.composition.model.at(-1)?.kind).toBe('unrecorded');
      expect(weekInsights.series.byModel[0]?.kind).toBe('unrecorded');
      expect(weekInsights.series.byModel.some(s => s.kind === 'other')).toBe(true);
      expect(weekInsights.efficiency.some(r => r.kind === 'other')).toBe(true);

      // TTFT P50 / P90 精确验证：[1000, 2000, 3000, 4000, 10000] -> floor(4*0.5)=2 -> 3000, floor(4*0.9)=3 -> 4000
      const neonEff = weekInsights.efficiency.find(r => r.key === 'gemini-4-neon');
      expect(neonEff?.latency.ttftP50Ms).toBe(3000);
      expect(neonEff?.latency.ttftP90Ms).toBe(4000);
      const dsEff = weekInsights.efficiency.find(r => r.key === 'deepseek-v4.1-flash');
      expect(dsEff?.latency.ttftP50Ms).toBeNull();
      expect(dsEff?.latency.ttftP90Ms).toBeNull();

      // 2) Cross-filter：带 modelKey 过滤时，composition.model 仍返回全部分类
      const filteredInsights = await repos.usage.insights({
        from: '2026-12-21',
        to: '2026-12-27',
        modelKey: 'gemini-4-neon',
        top: 5
      });
      expect(filteredInsights.kpis.current.totalTokens).toBe(7000);
      expect(filteredInsights.composition.model.length).toBe(weekInsights.composition.model.length);

      // 3) 今天（单日）：24 小时桶、热力图为 null
      const dayInsights = await repos.usage.insights({ from: '2026-12-22', to: '2026-12-22' });
      expect(dayInsights.range.granularity).toBe('hour');
      expect(dayInsights.range.buckets).toHaveLength(24);
      expect(dayInsights.activity).toBeNull();

      // 4) 全部时间（all）：previous 为 null
      const allInsights = await repos.usage.insights();
      expect(allInsights.kpis.previous).toBeNull();
    } finally {
      repos.close();
    }
  });
});
