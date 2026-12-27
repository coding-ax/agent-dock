import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createRepositories } from '@agent-dock/agent-dock-storage';
import { createUsageBackfiller, extractModelFromTranscriptJsonl } from './usage-backfill.js';

describe('历史 acpx / herder 会话用量与模型无损回填', () => {
  it('从 .agentdock/acpx/sessions/<id>.json 幂等回填真实 request_token_usage、费用与 acpx.current_model_id', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agentdock-usage-backfill-'));
    const repos = createRepositories(':memory:');
    try {
      const acpxDir = join(dir, '.agentdock', 'acpx', 'sessions');
      mkdirSync(acpxDir, { recursive: true });
      await repos.sessions.save({
        id: 'ses_hist', agentId: 'codex', state: 'idle', cwd: dir,
        permissionMode: 'full-trust', runId: 'run_1',
        createdAt: '2026-11-20T01:00:00.000Z', updatedAt: '2026-11-20T02:00:00.000Z'
      });

      writeFileSync(join(acpxDir, 'ses_hist.json'), JSON.stringify({
        last_prompt_at: '2026-11-20T02:00:00.000Z',
        cumulative_cost: { amount: 1.5, currency: 'USD' },
        acpx: {
          current_model_id: 'workbuddy/deepseek-v4.1-flash',
          config_options: [{ id: 'model', category: 'model', currentValue: 'workbuddy/deepseek-v4.1-flash' }]
        },
        request_token_usage: {
          req_a: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 850, total_tokens: 1000 },
          req_b: { input_tokens: 200, output_tokens: 100, cache_read_input_tokens: 1700, total_tokens: 2000 }
        }
      }));

      const backfiller = createUsageBackfiller({
        listSessions: () => repos.sessions.list(),
        saveTurnUsage: record => repos.usage.save(record),
        backfillSessionModel: (sid, model) => repos.usage.backfillSessionModel(sid, model),
        listSessionIdsWithMissingModel: () => repos.usage.listSessionIdsWithMissingModel()
      });
      const first = await backfiller.sync();
      expect(first).toBe(2);

      const second = await backfiller.sync();
      expect(second).toBe(0);

      const detail = await repos.usage.getSessionUsage('ses_hist');
      expect(detail.totals.totalTokens).toBe(3000);
      expect(detail.totals.inputTokens).toBe(300);
      expect(detail.totals.outputTokens).toBe(150);
      expect(detail.totals.cacheReadTokens).toBe(2550);
      expect(detail.totals.costUsd).toBeCloseTo(1.5, 5);
      expect(detail.turns).toHaveLength(2);
      expect(detail.turns.every(t => t.model === 'workbuddy/deepseek-v4.1-flash')).toBe(true);
      expect(detail.effectiveModel).toBe('workbuddy/deepseek-v4.1-flash');
      // 严禁回写 sessions.model
      const storedSession = await repos.sessions.get('ses_hist');
      expect(storedSession?.model ?? null).toBeNull();
    } finally {
      repos.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('无损修补库内既有 NULL 模型行（解开 Claude opus 槽位与 Herder transcript），不覆盖非空模型也不猜测缺失文件', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agentdock-usage-backfill-null-'));
    const repos = createRepositories(':memory:');
    try {
      const acpxDir = join(dir, '.agentdock', 'acpx', 'sessions');
      mkdirSync(acpxDir, { recursive: true });
      const transcriptPath = join(dir, 'transcript_full.jsonl');

      // 1. Claude 会话：acpx 文件里是 opus 槽位 -> 从 options.name 解出真实模型
      await repos.sessions.save({
        id: 'ses_claude', agentId: 'claude', state: 'idle', cwd: dir,
        permissionMode: 'full-trust', runId: 'run_c',
        createdAt: '2026-12-21T01:00:00.000Z', updatedAt: '2026-12-21T02:00:00.000Z'
      });
      writeFileSync(join(acpxDir, 'ses_claude.json'), JSON.stringify({
        acpx: {
          current_model_id: 'opus',
          config_options: [
            {
              id: 'model',
              category: 'model',
              currentValue: 'opus',
              options: [{ value: 'opus', name: 'workbuddy/deepseek-v4.1-flash[1m] (opus)' }]
            }
          ]
        }
      }));
      // 已有 NULL 行 + 已有非空历史行（验证不覆盖非空）
      await repos.usage.save({
        id: 'u_c_null', sessionId: 'ses_claude', requestId: 'rc_1', agentId: 'claude', cwd: dir, model: null,
        inputTokens: 100, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0, thoughtTokens: 0, totalTokens: 150,
        source: 'acp', createdAt: '2026-12-21T01:10:00.000Z'
      });
      await repos.usage.save({
        id: 'u_c_kept', sessionId: 'ses_claude', requestId: 'rc_2', agentId: 'claude', cwd: dir, model: 'cpa/claude-opus-5-5',
        inputTokens: 100, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0, thoughtTokens: 0, totalTokens: 150,
        source: 'acp', createdAt: '2026-12-21T01:20:00.000Z'
      });

      // 2. Herder Antigravity 会话：从 transcript_full.jsonl 无损恢复
      writeFileSync(transcriptPath, [
        JSON.stringify({ type: 'USER_INPUT', content: 'hi' }),
        JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 1, model: 'gemini-4-hydrogen-medium', input_tokens: 100, output_tokens: 20 })
      ].join('\n'));
      await repos.sessions.save({
        id: 'ses_herder', agentId: 'antigravity', state: 'idle', cwd: dir, engine: 'herder',
        engineMeta: { transcriptPath },
        permissionMode: 'full-trust', runId: 'run_h',
        createdAt: '2026-12-21T01:00:00.000Z', updatedAt: '2026-12-21T02:00:00.000Z'
      });
      await repos.usage.save({
        id: 'u_h_null', sessionId: 'ses_herder', requestId: 'agy_step_1', agentId: 'antigravity', cwd: dir, model: null,
        inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0, thoughtTokens: 0, totalTokens: 120,
        source: 'herder-sidecar:antigravity-jsonl', createdAt: '2026-12-21T01:15:00.000Z'
      });

      // 3. 磁盘源文件缺失的孤儿会话：即使 agent 配置了默认模型也绝不猜测回填
      await repos.agents.save({
        id: 'codex', name: 'Codex', command: 'codex', args: [], protocol: 'acp', cwd: dir, env: {},
        model: 'gpt-5-5', permissionMode: 'full-trust', timeout: 600,
        capabilities: { pause: false, resume: true }, builtin: true
      });
      await repos.sessions.save({
        id: 'ses_orphan', agentId: 'codex', state: 'idle', cwd: dir,
        permissionMode: 'full-trust', runId: 'run_o',
        createdAt: '2026-12-21T01:00:00.000Z', updatedAt: '2026-12-21T02:00:00.000Z'
      });
      await repos.usage.save({
        id: 'u_o_null', sessionId: 'ses_orphan', requestId: 'ro_1', agentId: 'codex', cwd: dir, model: null,
        inputTokens: 50, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0, thoughtTokens: 0, totalTokens: 100,
        source: 'acp', createdAt: '2026-12-21T01:30:00.000Z'
      });

      const backfiller = createUsageBackfiller({
        listSessions: () => repos.sessions.list(),
        listAgents: () => repos.agents.list(),
        saveTurnUsage: record => repos.usage.save(record),
        backfillSessionModel: (sid, model) => repos.usage.backfillSessionModel(sid, model),
        listSessionIdsWithMissingModel: () => repos.usage.listSessionIdsWithMissingModel()
      }, { minIntervalMs: 0, homeDir: dir });

      await backfiller.sync(true);

      const claudeDetail = await repos.usage.getSessionUsage('ses_claude');
      expect(claudeDetail.turns.find(t => t.id === 'u_c_null')?.model).toBe('workbuddy/deepseek-v4.1-flash[1m]');
      expect(claudeDetail.turns.find(t => t.id === 'u_c_kept')?.model).toBe('cpa/claude-opus-5-5');

      const herderDetail = await repos.usage.getSessionUsage('ses_herder');
      expect(herderDetail.turns[0]?.model).toBe('gemini-4-hydrogen-medium');

      const orphanDetail = await repos.usage.getSessionUsage('ses_orphan');
      expect(orphanDetail.turns[0]?.model).toBeNull();
    } finally {
      repos.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('extractModelFromTranscriptJsonl 支持多种 CLI 日志格式', () => {
    expect(extractModelFromTranscriptJsonl(
      JSON.stringify({ type: 'turn_context', payload: { model: 'workbuddy/deepseek-v4.1-flash' } })
    )).toBe('workbuddy/deepseek-v4.1-flash');
    expect(extractModelFromTranscriptJsonl(
      JSON.stringify({ type: 'assistant', message: { model: 'claude-opus-5-5' } })
    )).toBe('claude-opus-5-5');
    expect(extractModelFromTranscriptJsonl(
      JSON.stringify({ type: 'model_change', provider: 'magpie', modelId: 'trae-cn/Kuka-T-max' })
    )).toBe('magpie/trae-cn/Kuka-T-max');
  });
});
